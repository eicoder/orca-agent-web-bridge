// Standalone artifact management service: discovery, query, preview, download, URL refresh, delete & open source.
// Designed with pure JSON-serializable inputs/outputs so future MCP tools can invoke it directly without UI coupling.
import { readFile, stat } from 'node:fs/promises'
import { extname } from 'node:path'
import type {
  ArtifactDeleteResult,
  ArtifactDownloadDirResult,
  ArtifactDownloadItemResult,
  ArtifactDownloadQueueSnapshot,
  ArtifactDownloadResult,
  ArtifactDownloadTimings,
  ArtifactEnqueueDownloadResult,
  ArtifactKind,
  ArtifactListResult,
  ArtifactLocalActionResult,
  ArtifactOpenSourceResult,
  ArtifactPickDownloadDirResult,
  ArtifactPreviewResult,
  ArtifactRecord,
  ArtifactRefreshResult,
  ArtifactScanResult,
  BrowserTabInfo
} from '../../protocol.ts'
import { cliErrorInfo, errorInfo, invalidParams, jsonSafe, parseCliJson, runOrca } from '../cli.ts'
import { evalOnBrowserPage } from '../page-eval.ts'
import { listCliTabs, listWorkspaces, resolveWorkspaceMapping } from '../workspace.ts'
import { artifactAdapterForPlatform, resolveArtifactAdapterForUrl } from './adapters/index.ts'
import {
  clearDownloadTaskState,
  enqueueDownloadJob,
  getDownloadQueueSnapshot,
  withSessionPageLock,
  type DownloadExecutionLane
} from './download-queue.ts'
import {
  allocateUniqueSavePath,
  downloadViaOrcaClick,
  fetchDirectWithValidation,
  fetchInPageChunked,
  fetchInPagePreviewDataUrl,
  isAllowedPageBlobUrl,
  isCookieGatedAssetUrl,
  isImageDataUrl,
  MAX_ARTIFACT_PREVIEW_BYTES,
  parseAndValidateImageDataUrl,
  pickDownloadDirNative,
  resolveBaseDownloadRoot,
  saveBufferToAllocatedPath,
  validateCustomDownloadDir,
  verifyDownloadDirWritable
} from './downloader.ts'
import { openLocalDirectory, openLocalFile, revealLocalFileInFolder } from './local-fs.ts'
import {
  deleteArtifactRecordsFromStore,
  findArtifactById,
  findArtifactsByIds,
  listArtifactGroups,
  loadArtifactPrefs,
  mergeDiscoveredArtifacts,
  saveArtifactPrefs,
  updateArtifactRecord
} from './store.ts'
import { redactSignedUrl, sanitizeUserErrorMessage, type ArtifactRuntimeContext } from './types.ts'

const MAX_REFRESH_ATTEMPTS = 1
const TAB_CACHE_TTL_MS = 4000
const tabListCache = new Map<string, { fetchedAt: number; tabs: BrowserTabInfo[]; worktreeSelector?: string }>()

export function resetArtifactTabCacheForTest(): void {
  tabListCache.clear()
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function guessImageMime(filePath: string): string {
  const ext = extname(filePath).toLowerCase()
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg'
  if (ext === '.webp') return 'image/webp'
  if (ext === '.gif') return 'image/gif'
  if (ext === '.svg') return 'image/svg+xml'
  return 'image/png'
}

async function resolveWorkspacePath(ctx: ArtifactRuntimeContext, workspaceId?: string): Promise<string | null> {
  if (!workspaceId) return null
  try {
    const workspaces = await listWorkspaces(ctx.orca)
    return workspaces.find((w) => w.id === workspaceId)?.path ?? null
  } catch {
    return null
  }
}

async function listWorkspaceTabsSafe(
  ctx: ArtifactRuntimeContext,
  workspaceId?: string,
  options: { bypassCache?: boolean } = {}
): Promise<{ tabs: BrowserTabInfo[]; worktreeSelector?: string }> {
  const cacheKey = workspaceId || '__global__'
  if (!options.bypassCache) {
    const cached = tabListCache.get(cacheKey)
    if (cached && Date.now() - cached.fetchedAt < TAB_CACHE_TTL_MS) {
      return { tabs: cached.tabs, ...(cached.worktreeSelector ? { worktreeSelector: cached.worktreeSelector } : {}) }
    }
  }
  if (workspaceId) {
    const mapped = await resolveWorkspaceMapping(ctx.orca, workspaceId)
    if (mapped.ok && mapped.value) {
      const listed = await listCliTabs(mapped.value)
      if (listed.ok) {
        tabListCache.set(cacheKey, { fetchedAt: Date.now(), tabs: listed.tabs, worktreeSelector: mapped.value.selector })
        return { tabs: listed.tabs, worktreeSelector: mapped.value.selector }
      }
    }
  }
  const run = await runOrca(['tab', 'list', '--json'], { timeoutMs: 10000, maxOutputChars: 128 * 1024 })
  const { parsed } = parseCliJson(run.stdout)
  const result = parsed?.result && typeof parsed.result === 'object' ? (parsed.result as Record<string, unknown>) : {}
  const rawTabs = Array.isArray(result.tabs) ? (result.tabs as Array<Record<string, unknown>>) : []
  const tabs: BrowserTabInfo[] = rawTabs
    .filter((t) => typeof t.browserPageId === 'string' && typeof t.url === 'string')
    .map((t) => ({
      browserPageId: String(t.browserPageId),
      url: String(t.url),
      title: typeof t.title === 'string' ? t.title : '',
      ...(typeof t.worktreeId === 'string' ? { worktreeId: t.worktreeId } : {}),
      ...(typeof t.active === 'boolean' ? { active: t.active } : {}),
      ...(typeof t.loaded === 'boolean' ? { loaded: t.loaded } : {})
    }))
  tabListCache.set(cacheKey, { fetchedAt: Date.now(), tabs })
  return { tabs }
}

async function findOrOpenSessionTab(
  ctx: ArtifactRuntimeContext,
  sessionUrl: string,
  workspaceId: string | undefined,
  options: { openIfMissing: boolean; focus?: boolean }
): Promise<{ ok: true; tab: BrowserTabInfo; action: 'existing' | 'created'; worktreeSelector?: string } | { ok: false; errorCode: string; message: string }> {
  const { tabs, worktreeSelector } = await listWorkspaceTabsSafe(ctx, workspaceId)
  const matched = tabs.find((tab) => {
    const resolved = resolveArtifactAdapterForUrl(tab.url)
    return resolved?.target.sessionUrl === sessionUrl
  })
  if (matched) {
    return { ok: true, tab: matched, action: 'existing', ...(worktreeSelector ? { worktreeSelector } : {}) }
  }
  if (!options.openIfMissing) {
    return {
      ok: false,
      errorCode: 'session_tab_not_open',
      message: '未找到已打开的来源会话标签页，请先打开来源网页。'
    }
  }
  const args = ['tab', 'create', '--url', sessionUrl]
  if (worktreeSelector) args.push('--worktree', worktreeSelector)
  if (options.focus) args.push('--focus')
  args.push('--json')
  const createRun = await runOrca(args, { timeoutMs: 20000, maxOutputChars: 64 * 1024 })
  const { parsed, parseError } = parseCliJson(createRun.stdout)
  if (!createRun.ok || parseError || !parsed || parsed.ok === false) {
    const info = cliErrorInfo(parsed)
    return {
      ok: false,
      errorCode: createRun.errorCode ?? info.code ?? 'tab_create_failed',
      message: info.message ?? createRun.errorMessage ?? '打开来源会话标签页失败。'
    }
  }
  // Invalidate cached tab list since we created a new tab
  tabListCache.delete(workspaceId || '__global__')
  const result = parsed.result && typeof parsed.result === 'object' ? (parsed.result as Record<string, unknown>) : {}
  const pageId = typeof result.browserPageId === 'string' ? result.browserPageId : ''
  if (!pageId) {
    return { ok: false, errorCode: 'tab_create_failed', message: '未获取到新打开标签页 ID。' }
  }
  // Wait briefly for the page DOM to settle
  for (let i = 0; i < 12; i++) {
    await delay(600)
    const probe = await evalOnBrowserPage(
      pageId,
      '(() => ({ ready: document.readyState === "complete", hasMain: Boolean(document.querySelector("main")), url: location.href }))()',
      { timeoutMs: 8000 }
    )
    if (probe.ok && probe.value && typeof probe.value === 'object') {
      const p = probe.value as Record<string, unknown>
      if (p.ready === true && p.hasMain === true) {
        return {
          ok: true,
          action: 'created',
          tab: {
            browserPageId: pageId,
            url: typeof p.url === 'string' ? p.url : sessionUrl,
            title: ''
          },
          ...(worktreeSelector ? { worktreeSelector } : {})
        }
      }
    }
  }
  return {
    ok: true,
    action: 'created',
    tab: { browserPageId: pageId, url: sessionUrl, title: '' },
    ...(worktreeSelector ? { worktreeSelector } : {})
  }
}

export async function discoverSessionArtifacts(
  ctx: ArtifactRuntimeContext,
  rawInput: unknown
): Promise<ArtifactScanResult> {
  const startedAt = Date.now()
  const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {}
  const workspaceId = typeof input.workspaceId === 'string' && input.workspaceId.trim() ? input.workspaceId.trim() : undefined
  const requestedPageId = typeof input.browserPageId === 'string' && input.browserPageId.trim() ? input.browserPageId.trim() : undefined
  const requestedUrl = typeof input.url === 'string' && input.url.trim() ? input.url.trim() : undefined
  const mode: 'auto' | 'manual' = input.mode === 'manual' ? 'manual' : 'auto'

  const { tabs } = await listWorkspaceTabsSafe(ctx, workspaceId, { bypassCache: mode === 'manual' })
  let targetTab: BrowserTabInfo | undefined
  if (requestedPageId) {
    targetTab = tabs.find((t) => t.browserPageId === requestedPageId)
  }
  if (!targetTab && requestedUrl) {
    const resolvedReq = resolveArtifactAdapterForUrl(requestedUrl)
    targetTab = tabs.find((t) => {
      if (t.url === requestedUrl) return true
      const r = resolveArtifactAdapterForUrl(t.url)
      return Boolean(resolvedReq && r && r.target.sessionUrl === resolvedReq.target.sessionUrl)
    })
  }
  if (!targetTab) {
    const supportedTabs = tabs.filter((t) => resolveArtifactAdapterForUrl(t.url) !== null)
    targetTab = supportedTabs.find((t) => t.active) ?? supportedTabs[0]
  }

  if (!targetTab) {
    return jsonSafe({
      ok: false,
      mode,
      added: 0,
      updated: 0,
      restored: 0,
      skippedSuppressed: 0,
      totalInSession: 0,
      errorCode: 'no_chatgpt_tab',
      message: '当前工作区未打开可扫描的 ChatGPT 对话标签页。',
      durationMs: Date.now() - startedAt
    })
  }

  const resolved = resolveArtifactAdapterForUrl(targetTab.url)
  if (!resolved) {
    return jsonSafe({
      ok: false,
      mode,
      added: 0,
      updated: 0,
      restored: 0,
      skippedSuppressed: 0,
      totalInSession: 0,
      errorCode: 'unsupported_url',
      message: '当前标签页不是受支持的 ChatGPT 对话页（仅支持具体对话页 /c/...）。',
      durationMs: Date.now() - startedAt
    })
  }

  const scan = await resolved.adapter.scanPage(targetTab.browserPageId, targetTab.url, targetTab.title)
  if (!scan.ok) {
    return jsonSafe({
      ok: false,
      mode,
      sessionUrl: scan.sessionUrl,
      sessionTitle: scan.sessionTitle,
      conversationId: scan.conversationId,
      added: 0,
      updated: 0,
      restored: 0,
      skippedSuppressed: 0,
      totalInSession: 0,
      errorCode: scan.errorCode ?? 'scan_failed',
      message: scan.message ?? '扫描页面产物失败。',
      durationMs: Date.now() - startedAt
    })
  }

  const merged = await mergeDiscoveredArtifacts(ctx.orca, {
    platform: resolved.adapter.platform,
    sessionUrl: scan.sessionUrl,
    sessionTitle: scan.sessionTitle,
    conversationId: scan.conversationId,
    ...(workspaceId ? { workspaceId } : {}),
    mode,
    candidates: scan.candidates
  })

  ctx.orca.log(
    `artifact.scan mode=${mode} session=${scan.conversationId} candidates=${scan.candidates.length} added=${merged.added} updated=${merged.updated} restored=${merged.restored} skipped=${merged.skippedSuppressed}`
  )

  const parts: string[] = []
  if (merged.added > 0) parts.push(`新增 ${merged.added} 项`)
  if (merged.restored > 0) parts.push(`恢复 ${merged.restored} 项`)
  if (merged.updated > 0) parts.push(`更新 ${merged.updated} 项`)
  if (parts.length === 0) parts.push(merged.totalInSession > 0 ? '无新增产物' : '当前已渲染内容中未发现产物')
  if (scan.virtualizedHint) parts.push('长会话仅扫描已渲染区域')

  return jsonSafe({
    ok: true,
    mode,
    sessionUrl: scan.sessionUrl,
    sessionTitle: scan.sessionTitle,
    conversationId: scan.conversationId,
    added: merged.added,
    updated: merged.updated,
    restored: merged.restored,
    skippedSuppressed: merged.skippedSuppressed,
    totalInSession: merged.totalInSession,
    ...(scan.virtualizedHint ? { virtualizedHint: true } : {}),
    message: parts.join(' · '),
    durationMs: Date.now() - startedAt
  })
}

export async function queryArtifacts(ctx: ArtifactRuntimeContext, rawInput: unknown): Promise<ArtifactListResult> {
  const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {}
  const scope: 'current' | 'all' = input.scope === 'current' ? 'current' : 'all'
  const workspaceId = typeof input.workspaceId === 'string' && input.workspaceId.trim() ? input.workspaceId.trim() : undefined
  const kind: ArtifactKind | undefined = input.kind === 'image' || input.kind === 'file' ? input.kind : undefined

  let currentSessionUrl: string | null = null
  if (typeof input.sessionUrl === 'string' && input.sessionUrl.trim()) {
    const normalized = resolveArtifactAdapterForUrl(input.sessionUrl.trim())
    currentSessionUrl = normalized ? normalized.target.sessionUrl : input.sessionUrl.trim()
  } else if (scope === 'current') {
    const { tabs } = await listWorkspaceTabsSafe(ctx, workspaceId)
    const supported = tabs
      .map((tab) => ({ tab, resolved: resolveArtifactAdapterForUrl(tab.url) }))
      .filter((x): x is { tab: BrowserTabInfo; resolved: NonNullable<ReturnType<typeof resolveArtifactAdapterForUrl>> } => x.resolved !== null)
    const active = supported.find((x) => x.tab.active) ?? supported[0]
    currentSessionUrl = active ? active.resolved.target.sessionUrl : null
  }

  const groups =
    scope === 'current' && !currentSessionUrl
      ? []
      : await listArtifactGroups(ctx.orca, {
          ...(scope === 'current' && currentSessionUrl ? { sessionUrl: currentSessionUrl } : {}),
          ...(kind ? { kind } : {})
        })

  const prefs = await loadArtifactPrefs(ctx.orca)
  const workspacePath = await resolveWorkspacePath(ctx, workspaceId)
  const downloadDir = resolveBaseDownloadRoot(workspacePath, prefs.customDownloadDir)
  const totalArtifacts = groups.reduce((sum, g) => sum + g.artifactCount, 0)

  return jsonSafe({
    ok: true,
    scope,
    currentSessionUrl,
    groups,
    totalArtifacts,
    totalSessions: groups.length,
    downloadDir,
    customDownloadDir: prefs.customDownloadDir
  })
}

export async function getArtifactPreview(ctx: ArtifactRuntimeContext, rawInput: unknown): Promise<ArtifactPreviewResult> {
  const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {}
  const artifactId = typeof input.artifactId === 'string' ? input.artifactId.trim() : ''
  const workspaceId = typeof input.workspaceId === 'string' && input.workspaceId.trim() ? input.workspaceId.trim() : undefined
  if (!artifactId) invalidParams('artifactId 不能为空。')

  const record = await findArtifactById(ctx.orca, artifactId)
  if (!record) {
    return jsonSafe({ ok: false, artifactId, errorCode: 'not_found', message: '未找到该产物记录。' })
  }
  if (record.kind !== 'image') {
    return jsonSafe({ ok: false, artifactId, errorCode: 'not_image', message: '仅图片产物支持预览。' })
  }

  // 1. If already downloaded locally and compact enough for IPC, read locally (fastest, zero network).
  if (record.lastSavedPath) {
    try {
      const info = await stat(record.lastSavedPath)
      if (info.isFile() && info.size > 0 && info.size <= 2 * 1024 * 1024) {
        const buf = await readFile(record.lastSavedPath)
        const mime = record.mimeType || guessImageMime(record.lastSavedPath)
        return jsonSafe({
          ok: true,
          artifactId,
          dataUrl: `data:${mime};base64,${buf.toString('base64')}`,
          mimeType: mime,
          ...(record.width ? { width: record.width } : {}),
          ...(record.height ? { height: record.height } : {}),
          ...(record.imageQuality ? { imageQuality: record.imageQuality } : {}),
          ...(record.imageQualityNote ? { imageQualityNote: record.imageQualityNote } : {}),
          source: 'local_file'
        })
      }
    } catch {
      // Local file moved/deleted; fall back to remote/page preview.
    }
  }

  const adapter = artifactAdapterForPlatform(record.platform)
  if (!adapter) {
    return jsonSafe({ ok: false, artifactId, errorCode: 'unsupported_platform', message: '不支持的平台。' })
  }

  // 2. Try direct HTTPS downloadUrl if present and not cookie-gated/data URL
  if (record.downloadUrl && !isCookieGatedAssetUrl(record.downloadUrl) && !/^data:/i.test(record.downloadUrl)) {
    const direct = await fetchDirectWithValidation(
      record.downloadUrl,
      adapter,
      'image',
      record.name,
      MAX_ARTIFACT_PREVIEW_BYTES
    )
    if (direct.ok && direct.buffer) {
      const mime = direct.mimeType || 'image/png'
      return jsonSafe({
        ok: true,
        artifactId,
        dataUrl: `data:${mime};base64,${direct.buffer.toString('base64')}`,
        mimeType: mime,
        ...(record.width ? { width: record.width } : {}),
        ...(record.height ? { height: record.height } : {}),
        ...(record.imageQuality ? { imageQuality: record.imageQuality } : {}),
        ...(record.imageQualityNote ? { imageQualityNote: record.imageQualityNote } : {}),
        source: 'direct_url'
      })
    }
    if (!direct.expired) {
      return jsonSafe({
        ok: false,
        artifactId,
        errorCode: direct.errorCode ?? 'preview_failed',
        message: sanitizeUserErrorMessage(direct.message ?? '获取图片预览失败。')
      })
    }
    await updateArtifactRecord(ctx.orca, record.id, (prev) => ({ ...prev, urlStatus: 'expired' }))
  }

  // 3. Re-locate on live page (limited to 1 attempt) and read via Data URL, direct URL, or page-context fetch
  const tabRes = await findOrOpenSessionTab(ctx, record.sessionUrl, workspaceId, { openIfMissing: true, focus: false })
  if (!tabRes.ok) {
    return jsonSafe({ ok: false, artifactId, errorCode: tabRes.errorCode, message: sanitizeUserErrorMessage(tabRes.message) })
  }
  const prep = await adapter.preparePageDownload(tabRes.tab.browserPageId, tabRes.tab.url, record)
  if (!prep.ok || !prep.downloadUrl) {
    return jsonSafe({
      ok: false,
      artifactId,
      errorCode: prep.errorCode ?? 'preview_locate_failed',
      message: sanitizeUserErrorMessage(prep.message ?? '未能在来源网页中定位到该图片。')
    })
  }

  const refreshedUrl = prep.downloadUrl
  // 3a. Safe image Data URL validation & decode (never persist Base64 into record.downloadUrl)
  if (/^data:/i.test(refreshedUrl)) {
    const parsedData = parseAndValidateImageDataUrl(refreshedUrl, MAX_ARTIFACT_PREVIEW_BYTES)
    if (!parsedData.ok || !parsedData.buffer) {
      return jsonSafe({
        ok: false,
        artifactId,
        errorCode: parsedData.errorCode ?? 'invalid_data_url',
        message: sanitizeUserErrorMessage(parsedData.message ?? '图片数据无效，无法预览。')
      })
    }
    const mime = parsedData.mimeType || 'image/png'
    return jsonSafe({
      ok: true,
      artifactId,
      dataUrl: `data:${mime};base64,${parsedData.buffer.toString('base64')}`,
      mimeType: mime,
      ...(record.width ? { width: record.width } : {}),
      ...(record.height ? { height: record.height } : {}),
      ...(prep.imageQuality ?? record.imageQuality ? { imageQuality: prep.imageQuality ?? record.imageQuality } : {}),
      ...(prep.imageQualityNote ?? record.imageQualityNote ? { imageQualityNote: prep.imageQualityNote ?? record.imageQualityNote } : {}),
      source: 'page_context'
    })
  }

  if (!isAllowedPageBlobUrl(refreshedUrl)) {
    const now = Date.now()
    await updateArtifactRecord(ctx.orca, record.id, (prev) => ({
      ...prev,
      downloadUrl: refreshedUrl,
      urlStatus: 'direct',
      urlObservedAt: now,
      ...(prep.imageQuality ? { imageQuality: prep.imageQuality } : {}),
      ...(prep.imageQualityNote ? { imageQualityNote: prep.imageQualityNote } : {})
    }))
    if (!isCookieGatedAssetUrl(refreshedUrl)) {
      const directRetry = await fetchDirectWithValidation(refreshedUrl, adapter, 'image', record.name, MAX_ARTIFACT_PREVIEW_BYTES)
      if (directRetry.ok && directRetry.buffer) {
        const mime = directRetry.mimeType || 'image/png'
        return jsonSafe({
          ok: true,
          artifactId,
          dataUrl: `data:${mime};base64,${directRetry.buffer.toString('base64')}`,
          mimeType: mime,
          ...(record.width ? { width: record.width } : {}),
          ...(record.height ? { height: record.height } : {}),
          ...(prep.imageQuality ?? record.imageQuality ? { imageQuality: prep.imageQuality ?? record.imageQuality } : {}),
          ...(prep.imageQualityNote ?? record.imageQualityNote ? { imageQualityNote: prep.imageQualityNote ?? record.imageQualityNote } : {}),
          refreshed: true,
          source: 'direct_url'
        })
      }
    }
  }

  const compactPreview = await fetchInPagePreviewDataUrl({
    pageId: tabRes.tab.browserPageId,
    expectUrl: tabRes.tab.url,
    resourceUrl: refreshedUrl,
    adapter
  })
  if (compactPreview.ok && compactPreview.dataUrl) {
    return jsonSafe({
      ok: true,
      artifactId,
      dataUrl: compactPreview.dataUrl,
      mimeType: compactPreview.mimeType || 'image/jpeg',
      ...(compactPreview.width ?? record.width ? { width: compactPreview.width ?? record.width } : {}),
      ...(compactPreview.height ?? record.height ? { height: compactPreview.height ?? record.height } : {}),
      ...(prep.imageQuality ?? record.imageQuality ? { imageQuality: prep.imageQuality ?? record.imageQuality } : {}),
      ...(prep.imageQualityNote ?? record.imageQualityNote ? { imageQualityNote: prep.imageQualityNote ?? record.imageQualityNote } : {}),
      refreshed: Boolean(record.downloadUrl),
      source: 'page_context'
    })
  }

  const pageFetch = await fetchInPageChunked({
    pageId: tabRes.tab.browserPageId,
    expectUrl: tabRes.tab.url,
    resourceUrl: refreshedUrl,
    adapter,
    kind: 'image',
    fileName: record.name,
    maxBytes: MAX_ARTIFACT_PREVIEW_BYTES
  })
  if (!pageFetch.ok || !pageFetch.buffer) {
    return jsonSafe({
      ok: false,
      artifactId,
      errorCode: pageFetch.errorCode ?? 'preview_failed',
      message: pageFetch.message ?? '页内读取图片预览失败。'
    })
  }
  const mime = pageFetch.mimeType || 'image/png'
  return jsonSafe({
    ok: true,
    artifactId,
    dataUrl: `data:${mime};base64,${pageFetch.buffer.toString('base64')}`,
    mimeType: mime,
    ...(record.width ? { width: record.width } : {}),
    ...(record.height ? { height: record.height } : {}),
    ...(prep.imageQuality ?? record.imageQuality ? { imageQuality: prep.imageQuality ?? record.imageQuality } : {}),
    ...(prep.imageQualityNote ?? record.imageQualityNote ? { imageQualityNote: prep.imageQualityNote ?? record.imageQualityNote } : {}),
    refreshed: Boolean(record.downloadUrl),
    source: 'page_context'
  })
}

async function downloadSingleArtifact(
  ctx: ArtifactRuntimeContext,
  record: ArtifactRecord,
  baseRoot: string,
  workspaceId: string | undefined
): Promise<ArtifactDownloadItemResult> {
  const totalStart = Date.now()
  let localMs = 0
  let pageMs = 0
  let networkMs = 0
  let confirmMs = 0
  const buildTimings = (): ArtifactDownloadTimings => ({
    localMs,
    pageMs,
    networkMs,
    confirmMs,
    totalMs: Math.max(0, Date.now() - totalStart)
  })

  const adapter = artifactAdapterForPlatform(record.platform)
  if (!adapter) {
    return {
      artifactId: record.id,
      name: record.name,
      ok: false,
      timings: buildTimings(),
      errorCode: 'unsupported_platform',
      message: '不支持的产物来源平台。'
    }
  }

  let refreshedUrl = false

  // Step 1: Try direct HTTPS downloadUrl ONLY when it is not cookie-gated or an inline data URL
  if (record.downloadUrl && !isCookieGatedAssetUrl(record.downloadUrl) && !/^data:/i.test(record.downloadUrl)) {
    const netStart = Date.now()
    const direct = await fetchDirectWithValidation(record.downloadUrl, adapter, record.kind, record.name)
    networkMs += Date.now() - netStart
    if (direct.ok && direct.buffer) {
      const saveStart = Date.now()
      const saved = await saveBufferToAllocatedPath(
        baseRoot,
        record.conversationId,
        direct.suggestedName || record.name,
        direct.mimeType || record.mimeType,
        direct.buffer
      )
      localMs += Date.now() - saveStart
      if (!saved.ok) {
        return { artifactId: record.id, name: record.name, ok: false, timings: buildTimings(), errorCode: 'save_failed', message: saved.message }
      }
      const confirmStart = Date.now()
      const now = Date.now()
      await updateArtifactRecord(ctx.orca, record.id, (prev) => ({
        ...prev,
        urlStatus: 'direct',
        sizeBytes: saved.sizeBytes,
        ...(direct.mimeType ? { mimeType: direct.mimeType } : {}),
        lastDownloadedAt: now,
        lastSavedPath: saved.savedPath
      }))
      confirmMs += Date.now() - confirmStart
      ctx.orca.log(`artifact.download id=${record.id} method=direct_fetch bytes=${saved.sizeBytes} totalMs=${Date.now() - totalStart} url=${redactSignedUrl(record.downloadUrl)}`)
      return {
        artifactId: record.id,
        name: record.name,
        ok: true,
        savedPath: saved.savedPath,
        sizeBytes: saved.sizeBytes,
        ...(direct.mimeType ? { mimeType: direct.mimeType } : {}),
        ...(record.imageQuality ? { imageQuality: record.imageQuality } : {}),
        ...(record.imageQualityNote ? { imageQualityNote: record.imageQualityNote } : {}),
        method: 'direct_fetch',
        timings: buildTimings(),
        message: '下载成功'
      }
    }
    if (!direct.expired) {
      return {
        artifactId: record.id,
        name: record.name,
        ok: false,
        timings: buildTimings(),
        errorCode: direct.errorCode ?? 'download_failed',
        message: direct.message ?? '下载失败。'
      }
    }
    await updateArtifactRecord(ctx.orca, record.id, (prev) => ({ ...prev, urlStatus: 'expired' }))
    refreshedUrl = true
  }

  // Step 2: Page-assisted path (at most MAX_REFRESH_ATTEMPTS = 1), always protected by per-session page lock!
  return await withSessionPageLock(record.sessionUrl, async () => {
    for (let attempt = 0; attempt < MAX_REFRESH_ATTEMPTS; attempt++) {
    const tabStart = Date.now()
    const tabRes = await findOrOpenSessionTab(ctx, record.sessionUrl, workspaceId, { openIfMissing: true, focus: false })
    pageMs += Date.now() - tabStart
    if (!tabRes.ok) {
      return {
        artifactId: record.id,
        name: record.name,
        ok: false,
        timings: buildTimings(),
        errorCode: tabRes.errorCode,
        message: tabRes.message
      }
    }

    // Fast path for known cookie-gated HTTPS URLs: fetch directly in page context without an extra DOM locate eval!
    if (record.downloadUrl && isCookieGatedAssetUrl(record.downloadUrl)) {
      const fetchStart = Date.now()
      const fastPageRes = await fetchInPageChunked({
        pageId: tabRes.tab.browserPageId,
        expectUrl: tabRes.tab.url,
        resourceUrl: record.downloadUrl,
        adapter,
        kind: record.kind,
        fileName: record.name
      })
      networkMs += Date.now() - fetchStart
      if (fastPageRes.ok && fastPageRes.buffer) {
        const saveStart = Date.now()
        const saved = await saveBufferToAllocatedPath(
          baseRoot,
          record.conversationId,
          record.name,
          fastPageRes.mimeType || record.mimeType,
          fastPageRes.buffer
        )
        localMs += Date.now() - saveStart
        if (!saved.ok) {
          return { artifactId: record.id, name: record.name, ok: false, timings: buildTimings(), errorCode: 'save_failed', message: saved.message }
        }
        const confirmStart = Date.now()
        await updateArtifactRecord(ctx.orca, record.id, (prev) => ({
          ...prev,
          sizeBytes: saved.sizeBytes,
          ...(fastPageRes.mimeType ? { mimeType: fastPageRes.mimeType } : {}),
          lastDownloadedAt: Date.now(),
          lastSavedPath: saved.savedPath
        }))
        confirmMs += Date.now() - confirmStart
        ctx.orca.log(`artifact.download id=${record.id} method=page_fetch_fast bytes=${saved.sizeBytes} totalMs=${Date.now() - totalStart}`)
        return {
          artifactId: record.id,
          name: record.name,
          ok: true,
          savedPath: saved.savedPath,
          sizeBytes: saved.sizeBytes,
          ...(fastPageRes.mimeType ? { mimeType: fastPageRes.mimeType } : {}),
          ...(record.imageQuality ? { imageQuality: record.imageQuality } : {}),
          ...(record.imageQualityNote ? { imageQualityNote: record.imageQualityNote } : {}),
          method: 'page_fetch',
          timings: buildTimings(),
          message: record.imageQuality === 'preview_only' ? '已下载（仅预览图）' : '下载成功'
        }
      }
      if (!fastPageRes.expired) {
        return {
          artifactId: record.id,
          name: record.name,
          ok: false,
          timings: buildTimings(),
          errorCode: fastPageRes.errorCode ?? 'page_fetch_failed',
          message: fastPageRes.message ?? '页内读取产物失败。'
        }
      }
      refreshedUrl = true
    }

    const prepStart = Date.now()
    const prep = await adapter.preparePageDownload(tabRes.tab.browserPageId, tabRes.tab.url, record)
    pageMs += Date.now() - prepStart
    if (!prep.ok) {
      return {
        artifactId: record.id,
        name: record.name,
        ok: false,
        timings: buildTimings(),
        errorCode: prep.errorCode ?? 'locate_failed',
        message: prep.message ?? '未能在来源网页中重新定位该产物。'
      }
    }

    const effectiveQuality = prep.imageQuality ?? record.imageQuality
    const effectiveQualityNote = prep.imageQualityNote ?? record.imageQualityNote

    // 2a. Prefer native `orca download` when adapter provides a clickable download selector
    if (prep.clickSelector) {
      const allocStart = Date.now()
      const alloc = await allocateUniqueSavePath(baseRoot, record.conversationId, prep.suggestedName || record.name)
      localMs += Date.now() - allocStart
      if (!alloc.ok) {
        return { artifactId: record.id, name: record.name, ok: false, timings: buildTimings(), errorCode: 'save_failed', message: alloc.message }
      }
      const dlStart = Date.now()
      const clickRes = await downloadViaOrcaClick({
        pageId: tabRes.tab.browserPageId,
        expectUrl: tabRes.tab.url,
        selector: prep.clickSelector,
        ...(prep.cleanupExpression ? { cleanupExpression: prep.cleanupExpression } : {}),
        targetPath: alloc.filePath,
        ...(tabRes.worktreeSelector ? { worktreeSelector: tabRes.worktreeSelector } : {})
      })
      networkMs += Date.now() - dlStart
      if (!clickRes.ok || !clickRes.savedPath) {
        return {
          artifactId: record.id,
          name: record.name,
          ok: false,
          timings: buildTimings(),
          errorCode: clickRes.errorCode ?? 'orca_download_failed',
          message: clickRes.message ?? '通过浏览器下载按钮下载失败。'
        }
      }
      const confirmStart = Date.now()
      const now = Date.now()
      await updateArtifactRecord(ctx.orca, record.id, (prev) => ({
        ...prev,
        ...(clickRes.sizeBytes !== undefined ? { sizeBytes: clickRes.sizeBytes } : {}),
        lastDownloadedAt: now,
        lastSavedPath: clickRes.savedPath
      }))
      confirmMs += Date.now() - confirmStart
      ctx.orca.log(`artifact.download id=${record.id} method=orca_download bytes=${clickRes.sizeBytes ?? 0} totalMs=${Date.now() - totalStart}`)
      return {
        artifactId: record.id,
        name: record.name,
        ok: true,
        savedPath: clickRes.savedPath,
        ...(clickRes.sizeBytes !== undefined ? { sizeBytes: clickRes.sizeBytes } : {}),
        ...(effectiveQuality ? { imageQuality: effectiveQuality } : {}),
        ...(effectiveQualityNote ? { imageQualityNote: effectiveQualityNote } : {}),
        refreshedUrl,
        method: 'orca_download',
        timings: buildTimings(),
        message: '下载成功'
      }
    }

    // 2b. Fresh URL returned: handle Data URL safely, direct HTTPS fetch if not cookie-gated, then page-context fetch
    if (prep.downloadUrl) {
      if (/^data:/i.test(prep.downloadUrl)) {
        const decodeStart = Date.now()
        const parsedData = isImageDataUrl(prep.downloadUrl)
          ? parseAndValidateImageDataUrl(prep.downloadUrl)
          : { ok: false as const, errorCode: 'unsupported_data_url', message: '不支持该类型的内联数据资源。' }
        if (!parsedData.ok || !parsedData.buffer) {
          return {
            artifactId: record.id,
            name: record.name,
            ok: false,
            timings: buildTimings(),
            errorCode: parsedData.errorCode ?? 'invalid_data_url',
            message: sanitizeUserErrorMessage(parsedData.message ?? '图片数据解析失败。')
          }
        }
        const saved = await saveBufferToAllocatedPath(
          baseRoot,
          record.conversationId,
          prep.suggestedName || record.name,
          parsedData.mimeType || record.mimeType,
          parsedData.buffer
        )
        localMs += Date.now() - decodeStart
        if (!saved.ok) {
          return { artifactId: record.id, name: record.name, ok: false, timings: buildTimings(), errorCode: 'save_failed', message: sanitizeUserErrorMessage(saved.message) }
        }
        const confirmStart = Date.now()
        await updateArtifactRecord(ctx.orca, record.id, (prev) => ({
          ...prev,
          sizeBytes: saved.sizeBytes,
          ...(parsedData.mimeType ? { mimeType: parsedData.mimeType } : {}),
          ...(effectiveQuality ? { imageQuality: effectiveQuality } : {}),
          ...(effectiveQualityNote ? { imageQualityNote: effectiveQualityNote } : {}),
          lastDownloadedAt: Date.now(),
          lastSavedPath: saved.savedPath
        }))
        confirmMs += Date.now() - confirmStart
        ctx.orca.log(`artifact.download id=${record.id} method=data_url bytes=${saved.sizeBytes} totalMs=${Date.now() - totalStart}`)
        return {
          artifactId: record.id,
          name: record.name,
          ok: true,
          savedPath: saved.savedPath,
          sizeBytes: saved.sizeBytes,
          ...(parsedData.mimeType ? { mimeType: parsedData.mimeType } : {}),
          ...(effectiveQuality ? { imageQuality: effectiveQuality } : {}),
          ...(effectiveQualityNote ? { imageQualityNote: effectiveQualityNote } : {}),
          method: 'data_url',
          timings: buildTimings(),
          message: effectiveQuality === 'preview_only' ? '已下载（仅预览图）' : '下载成功'
        }
      }

      const isBlob = isAllowedPageBlobUrl(prep.downloadUrl)
      if (!isBlob) {
        const now = Date.now()
        await updateArtifactRecord(ctx.orca, record.id, (prev) => ({
          ...prev,
          downloadUrl: prep.downloadUrl!,
          urlStatus: 'direct',
          urlObservedAt: now,
          ...(effectiveQuality ? { imageQuality: effectiveQuality } : {}),
          ...(effectiveQualityNote ? { imageQualityNote: effectiveQualityNote } : {})
        }))
        if (!isCookieGatedAssetUrl(prep.downloadUrl)) {
          const netStart = Date.now()
          const retryDirect = await fetchDirectWithValidation(prep.downloadUrl, adapter, record.kind, record.name)
          networkMs += Date.now() - netStart
          if (retryDirect.ok && retryDirect.buffer) {
            const saveStart = Date.now()
            const saved = await saveBufferToAllocatedPath(
              baseRoot,
              record.conversationId,
              retryDirect.suggestedName || prep.suggestedName || record.name,
              retryDirect.mimeType || record.mimeType,
              retryDirect.buffer
            )
            localMs += Date.now() - saveStart
            if (!saved.ok) {
              return { artifactId: record.id, name: record.name, ok: false, timings: buildTimings(), errorCode: 'save_failed', message: saved.message }
            }
            const confirmStart = Date.now()
            await updateArtifactRecord(ctx.orca, record.id, (prev) => ({
              ...prev,
              sizeBytes: saved.sizeBytes,
              ...(retryDirect.mimeType ? { mimeType: retryDirect.mimeType } : {}),
              lastDownloadedAt: Date.now(),
              lastSavedPath: saved.savedPath
            }))
            confirmMs += Date.now() - confirmStart
            ctx.orca.log(
              `artifact.download id=${record.id} method=direct_fetch refreshed=true bytes=${saved.sizeBytes} totalMs=${Date.now() - totalStart} url=${redactSignedUrl(prep.downloadUrl)}`
            )
            return {
              artifactId: record.id,
              name: record.name,
              ok: true,
              savedPath: saved.savedPath,
              sizeBytes: saved.sizeBytes,
              ...(retryDirect.mimeType ? { mimeType: retryDirect.mimeType } : {}),
              ...(effectiveQuality ? { imageQuality: effectiveQuality } : {}),
              ...(effectiveQualityNote ? { imageQualityNote: effectiveQualityNote } : {}),
              refreshedUrl: true,
              method: 'direct_fetch',
              timings: buildTimings(),
              message: '下载成功'
            }
          }
        }
      }

      // 2c. Page-context fetch (handles blob: URLs and cookie-authenticated URLs without exporting credentials)
      const fetchStart = Date.now()
      const pageRes = await fetchInPageChunked({
        pageId: tabRes.tab.browserPageId,
        expectUrl: tabRes.tab.url,
        resourceUrl: prep.downloadUrl,
        adapter,
        kind: record.kind,
        fileName: prep.suggestedName || record.name
      })
      networkMs += Date.now() - fetchStart
      if (!pageRes.ok || !pageRes.buffer) {
        return {
          artifactId: record.id,
          name: record.name,
          ok: false,
          timings: buildTimings(),
          errorCode: pageRes.errorCode ?? 'page_fetch_failed',
          message: pageRes.message ?? '页内读取产物失败。'
        }
      }
      const saveStart = Date.now()
      const saved = await saveBufferToAllocatedPath(
        baseRoot,
        record.conversationId,
        prep.suggestedName || record.name,
        pageRes.mimeType || record.mimeType,
        pageRes.buffer
      )
      localMs += Date.now() - saveStart
      if (!saved.ok) {
        return { artifactId: record.id, name: record.name, ok: false, timings: buildTimings(), errorCode: 'save_failed', message: saved.message }
      }
      const confirmStart = Date.now()
      await updateArtifactRecord(ctx.orca, record.id, (prev) => ({
        ...prev,
        sizeBytes: saved.sizeBytes,
        ...(pageRes.mimeType ? { mimeType: pageRes.mimeType } : {}),
        ...(effectiveQuality ? { imageQuality: effectiveQuality } : {}),
        ...(effectiveQualityNote ? { imageQualityNote: effectiveQualityNote } : {}),
        lastDownloadedAt: Date.now(),
        lastSavedPath: saved.savedPath
      }))
      confirmMs += Date.now() - confirmStart
      ctx.orca.log(`artifact.download id=${record.id} method=page_fetch bytes=${saved.sizeBytes} totalMs=${Date.now() - totalStart}`)
      return {
        artifactId: record.id,
        name: record.name,
        ok: true,
        savedPath: saved.savedPath,
        sizeBytes: saved.sizeBytes,
        ...(pageRes.mimeType ? { mimeType: pageRes.mimeType } : {}),
        ...(effectiveQuality ? { imageQuality: effectiveQuality } : {}),
        ...(effectiveQualityNote ? { imageQualityNote: effectiveQualityNote } : {}),
        refreshedUrl,
        method: 'page_fetch',
        timings: buildTimings(),
        message: effectiveQuality === 'preview_only' ? '已下载（仅预览图）' : '下载成功'
      }
    }
  }

    return {
      artifactId: record.id,
      name: record.name,
      ok: false,
      timings: buildTimings(),
      errorCode: 'download_exhausted',
      message: '未能获取可用的产物下载源，请打开来源网页检查。'
    }
  })
}

function resolveDownloadLane(record: ArtifactRecord): DownloadExecutionLane {
  if (record.downloadUrl && !isCookieGatedAssetUrl(record.downloadUrl) && !isAllowedPageBlobUrl(record.downloadUrl) && !/^data:/i.test(record.downloadUrl)) {
    return 'direct'
  }
  return 'page'
}

async function resolveDownloadBaseRoot(
  ctx: ArtifactRuntimeContext,
  workspaceId: string | undefined,
  explicitDest: string | null
): Promise<string> {
  if (explicitDest) {
    const validated = validateCustomDownloadDir(explicitDest)
    if (!validated.ok) invalidParams(validated.message)
    return validated.dir
  }
  const prefs = await loadArtifactPrefs(ctx.orca)
  const workspacePath = await resolveWorkspacePath(ctx, workspaceId)
  return resolveBaseDownloadRoot(workspacePath, prefs.customDownloadDir)
}

async function hasExistingSavedFile(record: ArtifactRecord): Promise<boolean> {
  if (!record.lastSavedPath) return false
  try {
    const st = await stat(record.lastSavedPath)
    return st.isFile() && st.size > 0
  } catch {
    return false
  }
}

/**
 * Non-blocking download enqueue for the Artifact Manager UI.
 * Returns immediately with queue snapshot so users can submit multiple downloads concurrently without blocking the panel.
 */
export async function enqueueArtifactDownloads(
  ctx: ArtifactRuntimeContext,
  rawInput: unknown
): Promise<ArtifactEnqueueDownloadResult> {
  const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {}
  const rawIds = Array.isArray(input.artifactIds) ? input.artifactIds : []
  const artifactIds = [...new Set(rawIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0))]
  if (artifactIds.length === 0) invalidParams('请至少选择一个产物进行下载。')
  const workspaceId = typeof input.workspaceId === 'string' && input.workspaceId.trim() ? input.workspaceId.trim() : undefined
  const forceRedownload = input.forceRedownload === true
  const explicitDest = typeof input.destDir === 'string' && input.destDir.trim() ? input.destDir.trim() : null
  const baseRoot = await resolveDownloadBaseRoot(ctx, workspaceId, explicitDest)

  const found = await findArtifactsByIds(ctx.orca, artifactIds)
  const acceptedIds: string[] = []
  const alreadyActiveIds: string[] = []
  const alreadyDownloadedIds: string[] = []
  const missingIds: string[] = []

  for (const id of artifactIds) {
    const record = found.get(id)
    if (!record) {
      missingIds.push(id)
      continue
    }
    if (!forceRedownload && !explicitDest && (await hasExistingSavedFile(record))) {
      alreadyDownloadedIds.push(id)
      continue
    }
    const enq = enqueueDownloadJob({
      artifactId: record.id,
      name: record.name,
      sessionUrl: record.sessionUrl,
      lane: resolveDownloadLane(record),
      dedupScope: `${workspaceId || ''}|${baseRoot}`,
      execute: () => downloadSingleArtifact(ctx, record, baseRoot, workspaceId)
    })
    if (enq.alreadyActive) alreadyActiveIds.push(id)
    else acceptedIds.push(id)
  }

  const parts: string[] = []
  if (acceptedIds.length > 0) parts.push(`已加入下载队列（${acceptedIds.length}）`)
  if (alreadyActiveIds.length > 0) parts.push(`${alreadyActiveIds.length} 项正在下载`)
  if (alreadyDownloadedIds.length > 0) parts.push(`${alreadyDownloadedIds.length} 项已存在本地`)
  if (missingIds.length > 0) parts.push(`${missingIds.length} 项未找到`)

  return jsonSafe({
    ok: acceptedIds.length > 0 || alreadyActiveIds.length > 0 || alreadyDownloadedIds.length > 0,
    destDir: baseRoot,
    acceptedIds,
    alreadyActiveIds,
    alreadyDownloadedIds,
    missingIds,
    queue: getDownloadQueueSnapshot(),
    message: parts.join(' · ') || '无需下载'
  })
}

export function getArtifactDownloadStatus(): ArtifactDownloadQueueSnapshot {
  return jsonSafe(getDownloadQueueSnapshot())
}

export async function downloadArtifacts(ctx: ArtifactRuntimeContext, rawInput: unknown): Promise<ArtifactDownloadResult> {
  const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {}
  const rawIds = Array.isArray(input.artifactIds) ? input.artifactIds : []
  const artifactIds = [...new Set(rawIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0))]
  if (artifactIds.length === 0) invalidParams('请至少选择一个产物进行下载。')
  const workspaceId = typeof input.workspaceId === 'string' && input.workspaceId.trim() ? input.workspaceId.trim() : undefined
  const explicitDest = typeof input.destDir === 'string' && input.destDir.trim() ? input.destDir.trim() : null
  const baseRoot = await resolveDownloadBaseRoot(ctx, workspaceId, explicitDest)

  const found = await findArtifactsByIds(ctx.orca, artifactIds)
  const promises: Promise<ArtifactDownloadItemResult>[] = artifactIds.map((id) => {
    const record = found.get(id)
    if (!record) {
      return Promise.resolve({
        artifactId: id,
        name: id,
        ok: false,
        errorCode: 'not_found',
        message: '未找到该产物记录。'
      })
    }
    const enq = enqueueDownloadJob({
      artifactId: record.id,
      name: record.name,
      sessionUrl: record.sessionUrl,
      lane: resolveDownloadLane(record),
      dedupScope: `${workspaceId || ''}|${baseRoot}`,
      execute: () => downloadSingleArtifact(ctx, record, baseRoot, workspaceId)
    })
    return enq.promise
  })

  const items = await Promise.all(promises)
  const succeeded = items.filter((i) => i.ok).length
  const failed = items.length - succeeded
  const message =
    failed === 0
      ? `已完成 ${succeeded} 项下载`
      : succeeded === 0
        ? `下载失败（${failed}/${items.length}）`
        : `已完成 ${succeeded}/${items.length} 项下载`

  return jsonSafe({
    ok: failed === 0,
    destDir: baseRoot,
    total: items.length,
    succeeded,
    failed,
    items,
    message
  })
}

export async function refreshArtifactSources(ctx: ArtifactRuntimeContext, rawInput: unknown): Promise<ArtifactRefreshResult> {
  const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {}
  const rawIds = Array.isArray(input.artifactIds) ? input.artifactIds : []
  const artifactIds = [...new Set(rawIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0))]
  if (artifactIds.length === 0) invalidParams('artifactIds 不能为空。')
  const workspaceId = typeof input.workspaceId === 'string' && input.workspaceId.trim() ? input.workspaceId.trim() : undefined

  const found = await findArtifactsByIds(ctx.orca, artifactIds)
  const items: ArtifactRefreshResult['items'] = []
  for (const id of artifactIds) {
    const record = found.get(id)
    if (!record) {
      items.push({ artifactId: id, ok: false, message: '未找到记录' })
      continue
    }
    const adapter = artifactAdapterForPlatform(record.platform)
    if (!adapter) {
      items.push({ artifactId: id, ok: false, message: '不支持的平台' })
      continue
    }
    const tabRes = await findOrOpenSessionTab(ctx, record.sessionUrl, workspaceId, { openIfMissing: true, focus: false })
    if (!tabRes.ok) {
      items.push({ artifactId: id, ok: false, message: tabRes.message })
      continue
    }
    const prep = await adapter.preparePageDownload(tabRes.tab.browserPageId, tabRes.tab.url, record)
    if (!prep.ok) {
      items.push({ artifactId: id, ok: false, message: prep.message ?? '重新定位失败' })
      continue
    }
    const now = Date.now()
    if (prep.downloadUrl && !isAllowedPageBlobUrl(prep.downloadUrl)) {
      await updateArtifactRecord(ctx.orca, record.id, (prev) => ({
        ...prev,
        downloadUrl: prep.downloadUrl!,
        urlStatus: 'direct',
        urlObservedAt: now
      }))
      items.push({ artifactId: id, ok: true, urlStatus: 'direct', message: '已刷新下载地址' })
    } else {
      await updateArtifactRecord(ctx.orca, record.id, (prev) => ({
        ...prev,
        urlStatus: 'locator_only',
        lastSeenAt: now
      }))
      items.push({ artifactId: id, ok: true, urlStatus: 'locator_only', message: '已在来源页重新定位' })
    }
  }
  const refreshed = items.filter((i) => i.ok).length
  const failed = items.length - refreshed
  return jsonSafe({
    ok: failed === 0,
    refreshed,
    failed,
    items,
    message: failed === 0 ? `已刷新 ${refreshed} 项来源` : `刷新完成：成功 ${refreshed}，失败 ${failed}`
  })
}

export async function deleteArtifactRecords(ctx: ArtifactRuntimeContext, rawInput: unknown): Promise<ArtifactDeleteResult> {
  const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {}
  const rawIds = Array.isArray(input.artifactIds) ? input.artifactIds : []
  const artifactIds = [...new Set(rawIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0))]
  if (artifactIds.length === 0) invalidParams('请至少选择一条要删除的记录。')

  const { deletedCount } = await deleteArtifactRecordsFromStore(ctx.orca, artifactIds)
  for (const id of artifactIds) clearDownloadTaskState(id)
  ctx.orca.log(`artifact.delete count=${deletedCount}`)
  return jsonSafe({
    ok: true,
    deletedCount,
    message: deletedCount > 0 ? `已删除 ${deletedCount} 条记录` : '未找到需要删除的记录'
  })
}

export async function openArtifactSourcePage(
  ctx: ArtifactRuntimeContext,
  rawInput: unknown
): Promise<ArtifactOpenSourceResult> {
  const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {}
  const rawUrl = typeof input.sessionUrl === 'string' ? input.sessionUrl.trim() : ''
  const workspaceId = typeof input.workspaceId === 'string' && input.workspaceId.trim() ? input.workspaceId.trim() : undefined
  const resolved = resolveArtifactAdapterForUrl(rawUrl)
  if (!resolved) invalidParams('仅支持打开已识别的 ChatGPT 来源会话网页。')

  const { tabs, worktreeSelector } = await listWorkspaceTabsSafe(ctx, workspaceId)
  const existing = tabs.find((t) => resolveArtifactAdapterForUrl(t.url)?.target.sessionUrl === resolved.target.sessionUrl)
  if (existing) {
    const args = ['tab', 'switch', '--page', existing.browserPageId, '--focus']
    if (worktreeSelector) args.push('--worktree', worktreeSelector)
    args.push('--json')
    const sw = await runOrca(args, { timeoutMs: 10000 })
    if (sw.ok) {
      return jsonSafe({
        ok: true,
        sessionUrl: resolved.target.sessionUrl,
        action: 'switched',
        browserPageId: existing.browserPageId,
        message: '已切换到来源会话标签页'
      })
    }
  }

  const args = ['tab', 'create', '--url', resolved.target.sessionUrl, '--focus']
  if (worktreeSelector) args.push('--worktree', worktreeSelector)
  args.push('--json')
  const created = await runOrca(args, { timeoutMs: 15000 })
  const { parsed } = parseCliJson(created.stdout)
  if (!created.ok || !parsed || parsed.ok === false) {
    const info = cliErrorInfo(parsed)
    return jsonSafe({
      ok: false,
      sessionUrl: resolved.target.sessionUrl,
      errorCode: created.errorCode ?? info.code ?? 'open_failed',
      message: info.message ?? created.errorMessage ?? '打开来源网页失败。'
    })
  }
  // Invalidate cached tab list since we created a new tab
  tabListCache.delete(workspaceId || '__global__')
  const result = parsed.result && typeof parsed.result === 'object' ? (parsed.result as Record<string, unknown>) : {}
  return jsonSafe({
    ok: true,
    sessionUrl: resolved.target.sessionUrl,
    action: 'created',
    ...(typeof result.browserPageId === 'string' ? { browserPageId: result.browserPageId } : {}),
    message: '已打开来源会话网页'
  })
}

export async function setArtifactDownloadDir(
  ctx: ArtifactRuntimeContext,
  rawInput: unknown
): Promise<ArtifactDownloadDirResult> {
  const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {}
  const workspaceId = typeof input.workspaceId === 'string' && input.workspaceId.trim() ? input.workspaceId.trim() : undefined
  let nextCustom: string | null = null
  if (input.downloadDir !== null && input.downloadDir !== undefined && String(input.downloadDir).trim() !== '') {
    const validated = await verifyDownloadDirWritable(String(input.downloadDir))
    if (!validated.ok) invalidParams(validated.message)
    nextCustom = validated.dir
  }
  const saved = await saveArtifactPrefs(ctx.orca, { schemaVersion: 1, customDownloadDir: nextCustom })
  const workspacePath = await resolveWorkspacePath(ctx, workspaceId)
  const effective = resolveBaseDownloadRoot(workspacePath, saved.customDownloadDir)
  return jsonSafe({
    ok: true,
    downloadDir: effective,
    customDownloadDir: saved.customDownloadDir,
    message: saved.customDownloadDir ? '已更新自定义下载目录（已有产物文件保持原位）' : '已恢复默认下载目录'
  })
}

export async function pickArtifactDownloadDir(
  ctx: ArtifactRuntimeContext,
  rawInput: unknown
): Promise<ArtifactPickDownloadDirResult> {
  const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {}
  const workspaceId = typeof input.workspaceId === 'string' && input.workspaceId.trim() ? input.workspaceId.trim() : undefined
  const initialDir = typeof input.initialDir === 'string' && input.initialDir.trim() ? input.initialDir.trim() : undefined
  const shouldSave = input.save === true

  const prefs = await loadArtifactPrefs(ctx.orca)
  const workspacePath = await resolveWorkspacePath(ctx, workspaceId)
  const currentEffective = resolveBaseDownloadRoot(workspacePath, prefs.customDownloadDir)

  const picked = await pickDownloadDirNative(initialDir || currentEffective)
  if (!picked.ok) {
    return jsonSafe({
      ok: false,
      cancelled: false,
      errorCode: picked.errorCode,
      message: picked.message
    })
  }
  if (picked.cancelled || !picked.selectedPath) {
    return jsonSafe({
      ok: true,
      cancelled: true,
      downloadDir: currentEffective,
      customDownloadDir: prefs.customDownloadDir,
      message: '已取消选择目录，原有下载目录配置未修改。'
    })
  }

  const check = await verifyDownloadDirWritable(picked.selectedPath)
  if (!check.ok) {
    return jsonSafe({
      ok: false,
      cancelled: false,
      selectedPath: picked.selectedPath,
      errorCode: 'dir_not_writable',
      message: check.message
    })
  }

  if (shouldSave) {
    const saved = await saveArtifactPrefs(ctx.orca, { schemaVersion: 1, customDownloadDir: check.dir })
    const effective = resolveBaseDownloadRoot(workspacePath, saved.customDownloadDir)
    return jsonSafe({
      ok: true,
      cancelled: false,
      selectedPath: check.dir,
      downloadDir: effective,
      customDownloadDir: saved.customDownloadDir,
      message: '已更新下载目录（已有产物文件保持原位）'
    })
  }

  return jsonSafe({
    ok: true,
    cancelled: false,
    selectedPath: check.dir,
    downloadDir: check.dir,
    customDownloadDir: check.dir,
    message: '已选择目标目录，点击保存即可生效。'
  })
}

export async function openArtifactDownloadDir(
  ctx: ArtifactRuntimeContext,
  rawInput: unknown
): Promise<ArtifactLocalActionResult> {
  const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {}
  const workspaceId = typeof input.workspaceId === 'string' && input.workspaceId.trim() ? input.workspaceId.trim() : undefined
  const explicitDir = typeof input.dir === 'string' && input.dir.trim() ? input.dir.trim() : null
  const createIfMissing = input.createIfMissing === true
  const prefs = await loadArtifactPrefs(ctx.orca)
  const workspacePath = await resolveWorkspacePath(ctx, workspaceId)
  const defaultRoot = resolveBaseDownloadRoot(workspacePath, null)
  const targetDir = explicitDir ? explicitDir : resolveBaseDownloadRoot(workspacePath, prefs.customDownloadDir)
  const isDefaultDir = !prefs.customDownloadDir && (!explicitDir || explicitDir === defaultRoot)
  const res = await openLocalDirectory(targetDir, {
    createIfMissing,
    allowCreatePrompt: isDefaultDir
  })
  return jsonSafe(res)
}

export async function openArtifactLocalFile(
  ctx: ArtifactRuntimeContext,
  rawInput: unknown
): Promise<ArtifactLocalActionResult> {
  const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {}
  const artifactId = typeof input.artifactId === 'string' ? input.artifactId.trim() : ''
  if (!artifactId) invalidParams('artifactId 不能为空。')
  const record = await findArtifactById(ctx.orca, artifactId)
  if (!record) {
    return jsonSafe({ ok: false, artifactId, errorCode: 'not_found', message: '未找到该产物记录。' })
  }
  if (!record.lastSavedPath) {
    return jsonSafe({ ok: false, artifactId, missing: true, errorCode: 'not_downloaded', message: '该产物尚未下载到本地。' })
  }
  const res = await openLocalFile(record.lastSavedPath)
  return jsonSafe({ ...res, artifactId })
}

export async function revealArtifactLocalFile(
  ctx: ArtifactRuntimeContext,
  rawInput: unknown
): Promise<ArtifactLocalActionResult> {
  const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {}
  const artifactId = typeof input.artifactId === 'string' ? input.artifactId.trim() : ''
  if (!artifactId) invalidParams('artifactId 不能为空。')
  const record = await findArtifactById(ctx.orca, artifactId)
  if (!record) {
    return jsonSafe({ ok: false, artifactId, errorCode: 'not_found', message: '未找到该产物记录。' })
  }
  if (!record.lastSavedPath) {
    return jsonSafe({ ok: false, artifactId, missing: true, errorCode: 'not_downloaded', message: '该产物尚未下载到本地。' })
  }
  const res = await revealLocalFileInFolder(record.lastSavedPath)
  return jsonSafe({ ...res, artifactId })
}
