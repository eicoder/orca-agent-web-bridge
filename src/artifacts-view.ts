// Compact File-Manager Artifact View controller for Agent Web Bridge.
// Backed by the Worker-level download queue & safe local-fs actions (never blocks unrelated downloads).
import type {
  AiTabInfo,
  ArtifactDeleteResult,
  ArtifactDownloadDirResult,
  ArtifactDownloadQueueSnapshot,
  ArtifactDownloadTaskState,
  ArtifactEnqueueDownloadResult,
  ArtifactListResult,
  ArtifactLocalActionResult,
  ArtifactOpenSourceResult,
  ArtifactPickDownloadDirResult,
  ArtifactPreviewResult,
  ArtifactRecord,
  ArtifactScanResult,
  ArtifactSessionGroup
} from './protocol.ts'
import { bindMiddleEllipsisPaths } from './lib/path-display.ts'

export interface ArtifactsViewHost {
  request<T>(name: string, input?: object, timeoutMs?: number): Promise<T>
  getWorkspaceId(): string | undefined
  getChatGptTabs(): AiTabInfo[]
  refreshScope(): Promise<void>
  showDetail(title: string, kind: string, html: string, actions?: { label: string; primary?: boolean; onClick: () => void }[]): void
  closeDetail(): void
}

const escapeHtml = (value: unknown) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!))

const sanitizeDisplayError = (raw: unknown, maxLen = 96): string => {
  const s = String(raw ?? '')
    .replace(/data:[a-z0-9.+-]+\/[a-z0-9.+-]+(?:;[a-z0-9=.+-]+)*,[A-Za-z0-9+/=%\s_-]+/gi, '[已脱敏图片数据]')
    .replace(/[A-Za-z0-9+/=]{80,}/g, '[已脱敏数据]')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (!s) return '操作失败，请稍后重试'
  return s.length > maxLen ? `${s.slice(0, maxLen - 1).trimEnd()}…` : s
}

const formatBytes = (n?: number) => {
  if (n === undefined || n === null || !Number.isFinite(n)) return ''
  if (n < 1024) return `${n} B`
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1048576).toFixed(2)} MB`
}

const formatTime = (ts?: number) => {
  if (!ts) return ''
  try {
    const d = new Date(ts)
    const mm = String(d.getMonth() + 1).padStart(2, '0')
    const dd = String(d.getDate()).padStart(2, '0')
    const hh = String(d.getHours()).padStart(2, '0')
    const mi = String(d.getMinutes()).padStart(2, '0')
    return `${mm}/${dd} ${hh}:${mi}`
  } catch {
    return ''
  }
}

/**
 * Splits filename into stem + extension so CSS truncation preserves the extension cleanly.
 */
function splitDisplayName(rawName: string): { stem: string; ext: string } {
  const name = rawName.trim() || 'artifact'
  const dot = name.lastIndexOf('.')
  if (dot > 0 && dot < name.length - 1 && name.length - dot <= 10) {
    return { stem: name.slice(0, dot), ext: name.slice(dot) }
  }
  return { stem: name, ext: '' }
}

const ICON_REFRESH =
  '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.65"/><path d="M13.5 2.5v2.8h-2.8"/></svg>'
const ICON_FOLDER =
  '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.8 4.2a1.2 1.2 0 0 1 1.2-1.2h3.1l1.4 1.5h5.5a1.2 1.2 0 0 1 1.2 1.2v6.1a1.2 1.2 0 0 1-1.2 1.2H3a1.2 1.2 0 0 1-1.2-1.2V4.2Z"/></svg>'
const ICON_EXTERNAL =
  '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.5 2.5h4v4"/><path d="M6.5 9.5l7-7"/><path d="M12.5 9.2v3.3a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1h3.3"/></svg>'
const ICON_DOWNLOAD =
  '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.5v7.5"/><path d="M5 7.5 8 10.5 11 7.5"/><path d="M2.5 12.8h11"/></svg>'
const ICON_TRASH =
  '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 4.2h11"/><path d="M6 4.2V2.8h4v1.4"/><path d="M4 4.2l.7 9a1 1 0 0 0 1 .9h4.6a1 1 0 0 0 1-.9l.7-9"/></svg>'

export function createArtifactsView(container: HTMLElement, host: ArtifactsViewHost) {
  let scope: 'current' | 'all' = 'current'
  let groups: ArtifactSessionGroup[] = []
  let selectedTabPageId: string | null = null
  let downloadDir = ''
  let customDownloadDir: string | null = null
  let selectedIds = new Set<string>()
  let collapsedSessions = new Set<string>()
  let scanning = false
  let dirBusy = false
  let previewingIds = new Set<string>()
  let openMenuId: string | null = null
  let missingLocalIds = new Set<string>()
  let taskStates = new Map<string, ArtifactDownloadTaskState>()
  let active = false
  let editingDir = false
  let lastAutoScannedUrl: string | null = null
  let pollTimer: number | null = null
  let trackedBatchIds = new Set<string>()

  // Ephemeral auto-dismiss toast (never occupies permanent layout space)
  let toastText = ''
  let toastTone: '' | 'success' | 'error' | 'warning' = ''
  let toastTimer: number | null = null

  const allRecords = (): ArtifactRecord[] => groups.flatMap((g) => g.artifacts)
  const chatgptConversationTabs = () =>
    host.getChatGptTabs().filter((t) => t.platform === 'chatgpt' && t.kind === 'conversation')

  const activeSelectedTab = (): AiTabInfo | undefined => {
    const tabs = chatgptConversationTabs()
    if (selectedTabPageId) {
      const exact = tabs.find((t) => t.browserPageId === selectedTabPageId)
      if (exact) return exact
    }
    const activeTab = tabs.find((t) => t.active) ?? tabs[0]
    if (activeTab) selectedTabPageId = activeTab.browserPageId
    return activeTab
  }

  function showToast(text: string, tone: '' | 'success' | 'error' | 'warning' = '', durationMs = 2600) {
    toastText = text
    toastTone = tone
    if (toastTimer !== null) {
      window.clearTimeout(toastTimer)
      toastTimer = null
    }
    updateToastDom()
    if (text && durationMs > 0) {
      toastTimer = window.setTimeout(() => {
        toastText = ''
        toastTone = ''
        toastTimer = null
        updateToastDom()
      }, durationMs)
    }
  }

  function updateToastDom() {
    const el = container.querySelector<HTMLElement>('#art-toast')
    if (!el) return
    if (!toastText) {
      el.hidden = true
      el.textContent = ''
      el.className = 'art-toast'
      return
    }
    el.hidden = false
    el.className = `art-toast ${toastTone}`
    el.textContent = toastText
  }

  function stopQueuePolling() {
    if (pollTimer !== null) {
      window.clearInterval(pollTimer)
      pollTimer = null
    }
  }

  function applyQueueSnapshot(snapshot: ArtifactDownloadQueueSnapshot): { newlyFinished: ArtifactDownloadTaskState[] } {
    const newlyFinished: ArtifactDownloadTaskState[] = []
    const nextMap = new Map<string, ArtifactDownloadTaskState>()
    for (const t of snapshot.tasks) {
      const prev = taskStates.get(t.artifactId)
      nextMap.set(t.artifactId, t)
      if (
        (prev?.status === 'queued' || prev?.status === 'downloading') &&
        (t.status === 'downloaded' || t.status === 'failed')
      ) {
        newlyFinished.push(t)
        if (t.status === 'downloaded') missingLocalIds.delete(t.artifactId)
      }
    }
    taskStates = nextMap
    return { newlyFinished }
  }

  async function pollDownloadQueueOnce() {
    try {
      const snapshot = await host.request<ArtifactDownloadQueueSnapshot>('bridge.artifact.downloadStatus', undefined, 8000)
      const { newlyFinished } = applyQueueSnapshot(snapshot)
      if (newlyFinished.length > 0) {
        await loadList()
        if (snapshot.activeCount === 0 && trackedBatchIds.size > 0) {
          const tracked = [...trackedBatchIds].map((id) => taskStates.get(id)).filter(Boolean) as ArtifactDownloadTaskState[]
          const okCount = tracked.filter((t) => t.status === 'downloaded').length
          const failCount = tracked.filter((t) => t.status === 'failed').length
          if (tracked.length === 1) {
            if (okCount === 1) showToast('下载成功', 'success')
            else if (failCount === 1) showToast('下载失败', 'error', 3200)
          } else if (tracked.length > 1) {
            showToast(
              failCount === 0 ? `已完成 ${okCount}/${tracked.length} 项下载` : `已完成 ${okCount}/${tracked.length} 项（失败 ${failCount}）`,
              failCount === 0 ? 'success' : okCount > 0 ? 'warning' : 'error',
              3200
            )
          }
          trackedBatchIds.clear()
        } else if (newlyFinished.length === 1 && trackedBatchIds.size === 0) {
          const one = newlyFinished[0]!
          showToast(one.status === 'downloaded' ? '下载成功' : '下载失败', one.status === 'downloaded' ? 'success' : 'error')
        }
      } else if (active) {
        render()
      }
      if (snapshot.activeCount === 0) {
        stopQueuePolling()
      }
    } catch {
      stopQueuePolling()
    }
  }

  function ensureQueuePolling() {
    if (pollTimer !== null) return
    pollTimer = window.setInterval(() => {
      void pollDownloadQueueOnce()
    }, 450)
  }

  async function syncQueueStatus() {
    try {
      const snapshot = await host.request<ArtifactDownloadQueueSnapshot>('bridge.artifact.downloadStatus', undefined, 8000)
      applyQueueSnapshot(snapshot)
      if (snapshot.activeCount > 0) ensureQueuePolling()
      else stopQueuePolling()
    } catch {
      // ignore transient status errors
    }
  }

  async function loadList() {
    const tab = activeSelectedTab()
    const res = await host.request<ArtifactListResult>('bridge.artifact.list', {
      scope,
      ...(host.getWorkspaceId() ? { workspaceId: host.getWorkspaceId() } : {}),
      ...(scope === 'current' && tab ? { sessionUrl: tab.url } : {})
    })
    groups = res.groups || []
    downloadDir = res.downloadDir || ''
    customDownloadDir = res.customDownloadDir ?? null
    const validIds = new Set(allRecords().map((r) => r.id))
    selectedIds = new Set([...selectedIds].filter((id) => validIds.has(id)))
    render()
  }

  async function runScan(mode: 'auto' | 'manual') {
    if (scanning) return
    scanning = true
    render()
    try {
      if (mode === 'manual') await host.refreshScope()
      const tab = activeSelectedTab()
      if (!tab) {
        await loadList()
        if (mode === 'manual') showToast('未检测到打开的 ChatGPT 对话页', 'warning')
        return
      }
      const res = await host.request<ArtifactScanResult>(
        'bridge.artifact.scan',
        {
          ...(host.getWorkspaceId() ? { workspaceId: host.getWorkspaceId() } : {}),
          browserPageId: tab.browserPageId,
          url: tab.url,
          mode
        },
        30000
      )
      if (res.ok && res.sessionUrl) lastAutoScannedUrl = res.sessionUrl
      await loadList()
      if (!res.ok) {
        if (mode === 'manual') showToast(res.message || '刷新失败', 'error', 3200)
      } else {
        const discovered = res.added + res.restored
        if (discovered > 0) showToast(`已发现 ${discovered} 项产物`, 'success')
        else if (mode === 'manual') showToast(res.totalInSession > 0 ? '已是最新' : '未发现新产物')
      }
    } catch (err) {
      if (mode === 'manual') showToast(`刷新失败：${err instanceof Error ? err.message : String(err)}`, 'error', 3200)
    } finally {
      scanning = false
      render()
    }
  }

  async function previewImage(record: ArtifactRecord) {
    if (previewingIds.has(record.id)) return
    previewingIds.add(record.id)
    render()
    try {
      const res = await host.request<ArtifactPreviewResult>(
        'bridge.artifact.preview',
        {
          artifactId: record.id,
          ...(host.getWorkspaceId() ? { workspaceId: host.getWorkspaceId() } : {})
        },
        45000
      )
      if (!res.ok || !res.dataUrl) {
        showToast(sanitizeDisplayError(res.message || '无法加载图片预览'), 'error', 3600)
        return
      }
      const qualityBadge =
        res.imageQuality === 'preview_only'
          ? `<div class="art-preview-warn">${escapeHtml(res.imageQualityNote || '当前仅能获取预览图分辨率，非原图。')}</div>`
          : res.imageQuality === 'original'
            ? '<span>画质：原图分辨率</span>'
            : ''
      const dims = res.width && res.height ? `<span>尺寸：${res.width} × ${res.height}</span>` : ''
      const srcNote =
        res.source === 'local_file'
          ? '<span>来源：本地已下载文件</span>'
          : '<span>来源：来源网页实时预览</span>'
      const alreadySaved = Boolean(record.lastSavedPath && !missingLocalIds.has(record.id))
      host.showDetail(
        record.name,
        'IMAGE PREVIEW',
        `<div class="art-preview-box">
          <img class="art-preview-img" src="${escapeHtml(res.dataUrl)}" alt="${escapeHtml(record.name)}">
          <div class="art-preview-meta">${dims}${qualityBadge}${srcNote}</div>
        </div>`,
        [
          {
            label: alreadySaved ? '重新下载' : '下载到本地',
            primary: true,
            onClick: () => {
              host.closeDetail()
              void enqueueDownloads([record.id], alreadySaved)
            }
          }
        ]
      )
    } catch (err) {
      showToast(`预览失败：${sanitizeDisplayError(err instanceof Error ? err.message : String(err))}`, 'error', 3600)
    } finally {
      previewingIds.delete(record.id)
      render()
    }
  }

  async function enqueueDownloads(ids: string[], forceRedownload = false) {
    if (ids.length === 0) return
    try {
      const res = await host.request<ArtifactEnqueueDownloadResult>(
        'bridge.artifact.enqueueDownload',
        {
          artifactIds: ids,
          forceRedownload,
          ...(host.getWorkspaceId() ? { workspaceId: host.getWorkspaceId() } : {})
        },
        15000
      )
      for (const id of res.acceptedIds) {
        trackedBatchIds.add(id)
        missingLocalIds.delete(id)
      }
      applyQueueSnapshot(res.queue)
      if (res.queue.activeCount > 0) ensureQueuePolling()
      render()
      if (res.acceptedIds.length === 0 && res.alreadyDownloadedIds.length > 0) {
        showToast(res.alreadyDownloadedIds.length === 1 ? '文件已下载，可在菜单中重新下载' : `${res.alreadyDownloadedIds.length} 项已存在本地`)
      } else if (res.acceptedIds.length === 0 && res.alreadyActiveIds.length > 0) {
        showToast('已在下载队列中')
      }
    } catch (err) {
      showToast(`提交下载失败：${err instanceof Error ? err.message : String(err)}`, 'error', 3200)
    }
  }

  async function deleteIds(ids: string[]) {
    if (ids.length === 0) return
    const ok = window.confirm(`确认删除选中的 ${ids.length} 条产物记录？\n仅删除插件内记录，不会删除本地文件或网页内容。`)
    if (!ok) return
    try {
      await host.request<ArtifactDeleteResult>('bridge.artifact.delete', { artifactIds: ids })
      for (const id of ids) {
        selectedIds.delete(id)
        missingLocalIds.delete(id)
        taskStates.delete(id)
      }
      openMenuId = null
      await loadList()
      showToast('已删除记录', 'success')
    } catch (err) {
      showToast(`删除失败：${err instanceof Error ? err.message : String(err)}`, 'error', 3200)
    }
  }

  async function openSource(sessionUrl: string) {
    try {
      const res = await host.request<ArtifactOpenSourceResult>('bridge.artifact.openSource', {
        sessionUrl,
        ...(host.getWorkspaceId() ? { workspaceId: host.getWorkspaceId() } : {})
      })
      if (!res.ok) showToast(res.message || '打开来源网页失败', 'error', 3200)
    } catch (err) {
      showToast(`打开来源网页失败：${err instanceof Error ? err.message : String(err)}`, 'error', 3200)
    }
  }

  async function openDownloadFolder() {
    try {
      const wsId = host.getWorkspaceId()
      let res = await host.request<ArtifactLocalActionResult>('bridge.artifact.openDownloadDir', {
        ...(wsId ? { workspaceId: wsId } : {})
      })
      if (!res.ok && res.missing && res.canCreate) {
        const targetHint = res.path || downloadDir
        const confirmed = window.confirm(`默认下载目录尚未创建：\n${targetHint}\n\n是否立即创建并打开？`)
        if (!confirmed) return
        res = await host.request<ArtifactLocalActionResult>('bridge.artifact.openDownloadDir', {
          ...(wsId ? { workspaceId: wsId } : {}),
          createIfMissing: true
        })
      }
      if (!res.ok) {
        showToast(sanitizeDisplayError(res.message || '打开下载目录失败'), 'error', 3600)
        return
      }
      showToast('已打开下载目录', 'success', 2000)
    } catch (err) {
      showToast(`打开目录失败：${sanitizeDisplayError(err instanceof Error ? err.message : String(err))}`, 'error', 3600)
    }
  }

  async function openLocalArtifact(record: ArtifactRecord) {
    try {
      const res = await host.request<ArtifactLocalActionResult>('bridge.artifact.openLocalFile', { artifactId: record.id })
      if (!res.ok) {
        if (res.missing) {
          missingLocalIds.add(record.id)
          render()
        }
        showToast(res.message || '打开文件失败', res.blocked ? 'warning' : 'error', 3600)
      }
    } catch (err) {
      showToast(`打开文件失败：${err instanceof Error ? err.message : String(err)}`, 'error', 3200)
    }
  }

  async function revealLocalArtifact(record: ArtifactRecord) {
    try {
      const res = await host.request<ArtifactLocalActionResult>('bridge.artifact.revealLocalFile', { artifactId: record.id })
      if (!res.ok) {
        if (res.missing) {
          missingLocalIds.add(record.id)
          render()
        }
        showToast(res.message || '打开所在目录失败', 'error', 3400)
      }
    } catch (err) {
      showToast(`打开所在目录失败：${err instanceof Error ? err.message : String(err)}`, 'error', 3200)
    }
  }

  async function copyPathText(targetPath: string) {
    if (!targetPath) return
    try {
      await navigator.clipboard?.writeText(targetPath)
      showToast('已复制路径', 'success')
    } catch {
      showToast('复制失败', 'error')
    }
  }

  async function saveDownloadDir(nextDir: string | null) {
    if (dirBusy) return
    dirBusy = true
    render()
    try {
      const res = await host.request<ArtifactDownloadDirResult>('bridge.artifact.setDownloadDir', {
        downloadDir: nextDir,
        ...(host.getWorkspaceId() ? { workspaceId: host.getWorkspaceId() } : {})
      })
      downloadDir = res.downloadDir
      customDownloadDir = res.customDownloadDir
      editingDir = false
      showToast(nextDir ? '下载目录已更新' : '已恢复默认目录', 'success')
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error', 3400)
    } finally {
      dirBusy = false
      render()
    }
  }

  async function pickDownloadDir() {
    if (dirBusy) return
    dirBusy = true
    render()
    try {
      const res = await host.request<ArtifactPickDownloadDirResult>(
        'bridge.artifact.pickDownloadDir',
        {
          ...(host.getWorkspaceId() ? { workspaceId: host.getWorkspaceId() } : {}),
          ...(downloadDir ? { initialDir: downloadDir } : {}),
          save: true
        },
        190_000
      )
      if (!res.ok) {
        showToast(res.message || '选择目录失败', 'error', 3400)
        return
      }
      if (res.cancelled) return
      if (res.downloadDir) {
        downloadDir = res.downloadDir
        customDownloadDir = res.customDownloadDir ?? null
        editingDir = false
        showToast('下载目录已更新', 'success')
      }
    } catch (err) {
      showToast(`打开目录选择器失败：${err instanceof Error ? err.message : String(err)}`, 'error', 3400)
    } finally {
      dirBusy = false
      render()
    }
  }

  function resolveItemState(rec: ArtifactRecord): {
    status: 'idle' | 'queued' | 'downloading' | 'downloaded' | 'failed'
    task?: ArtifactDownloadTaskState
    isSaved: boolean
    isMissing: boolean
  } {
    const task = taskStates.get(rec.id)
    const isMissing = missingLocalIds.has(rec.id)
    if (task && (task.status === 'queued' || task.status === 'downloading' || task.status === 'failed')) {
      return { status: task.status, task, isSaved: Boolean(rec.lastSavedPath && !isMissing), isMissing }
    }
    const isSaved = Boolean(rec.lastSavedPath && !isMissing)
    return { status: isSaved ? 'downloaded' : 'idle', task, isSaved, isMissing }
  }

  function renderFileRow(rec: ArtifactRecord): string {
    const st = resolveItemState(rec)
    const { stem, ext } = splitDisplayName(rec.name)
    const kindLabel = rec.kind === 'image' ? '图片' : '文件'
    const dims = rec.width && rec.height ? `${rec.width}×${rec.height}` : ''
    const sz = formatBytes(rec.sizeBytes)
    const tm = formatTime(rec.lastSeenAt)
    const metaParts = [kindLabel, dims || sz, tm].filter(Boolean).join(' · ')
    const isPreviewing = previewingIds.has(rec.id)
    const isMenuOpen = openMenuId === rec.id
    const isQueuedOrBusy = st.status === 'queued' || st.status === 'downloading'

    let statusPill = ''
    if (st.status === 'queued') {
      statusPill = '<span class="art-row-state queued">排队中</span>'
    } else if (st.status === 'downloading') {
      statusPill = '<span class="art-row-state downloading">下载中…</span>'
    } else if (st.status === 'failed') {
      statusPill = '<span class="art-row-state failed">失败</span>'
    } else if (st.isMissing) {
      statusPill = '<span class="art-row-state warning" title="本地文件不存在或已被移动">已丢失</span>'
    } else if (st.isSaved) {
      statusPill = `<span class="art-row-state saved" title="已保存：${escapeHtml(rec.lastSavedPath || '')}">✓</span>`
    }

    let primaryActionHtml = ''
    if (isQueuedOrBusy) {
      // Status is already shown once in the top-right status pill; avoid duplicate "下载中/排队中" button
      primaryActionHtml = ''
    } else if (st.status === 'failed') {
      primaryActionHtml = `<button class="art-act-btn primary" type="button" data-action="retry" data-id="${escapeHtml(rec.id)}">重试</button>`
    } else if (st.isMissing) {
      primaryActionHtml = `<button class="art-act-btn primary" type="button" data-action="redownload" data-id="${escapeHtml(rec.id)}">重下</button>`
    } else if (st.isSaved) {
      primaryActionHtml = `<button class="art-act-btn" type="button" data-action="open-local" data-id="${escapeHtml(rec.id)}">打开</button>`
    } else {
      primaryActionHtml = `<button class="art-act-btn" type="button" data-action="download" data-id="${escapeHtml(rec.id)}">下载</button>`
    }

    const menuItemsHtml = st.isSaved
      ? `<button type="button" class="art-menu-item" data-action="reveal-local" data-id="${escapeHtml(rec.id)}">所在目录</button>
         <button type="button" class="art-menu-item" data-action="copy-path" data-id="${escapeHtml(rec.id)}">复制路径</button>
         <button type="button" class="art-menu-item" data-action="redownload" data-id="${escapeHtml(rec.id)}">重新下载</button>
         <div class="art-menu-sep"></div>
         <button type="button" class="art-menu-item danger" data-action="delete" data-id="${escapeHtml(rec.id)}">删除记录</button>`
      : `${st.isMissing ? `<button type="button" class="art-menu-item" data-action="redownload" data-id="${escapeHtml(rec.id)}">重新下载</button>` : ''}
         <button type="button" class="art-menu-item danger" data-action="delete" data-id="${escapeHtml(rec.id)}">删除记录</button>`

    const safeErrSummary = st.task?.errorMessage ? sanitizeDisplayError(st.task.errorMessage, 64) : ''
    const safeErrDetail = st.task?.errorCode ? sanitizeDisplayError(`${st.task.errorCode}: ${st.task.errorMessage || ''}`, 120) : ''
    const errorRowHtml =
      st.status === 'failed' && safeErrSummary
        ? `<div class="art-row-error">
            <span class="art-row-error-text" title="${escapeHtml(safeErrSummary)}">${escapeHtml(safeErrSummary)}</span>
            ${
              safeErrDetail
                ? `<details class="art-row-err-detail"><summary>详情</summary><code>${escapeHtml(safeErrDetail)}</code></details>`
                : ''
            }
          </div>`
        : ''

    return `<div class="art-row ${isMenuOpen ? 'menu-open' : ''}" data-artifact-id="${escapeHtml(rec.id)}">
      <div class="art-row-top">
        <input type="checkbox" class="art-item-check" data-id="${escapeHtml(rec.id)}" ${selectedIds.has(rec.id) ? 'checked' : ''}>
        <div class="art-row-name" title="${escapeHtml(rec.name)}">
          <span class="art-name-stem">${escapeHtml(stem)}</span>${ext ? `<span class="art-name-ext">${escapeHtml(ext)}</span>` : ''}
        </div>
        ${statusPill}
      </div>
      <div class="art-row-sub">
        <div class="art-row-meta">
          <span>${escapeHtml(metaParts)}</span>
          ${rec.imageQuality === 'preview_only' ? `<span class="art-quality-tag" title="${escapeHtml(rec.imageQualityNote || '当前仅能获取预览图，非原图')}">仅预览图</span>` : ''}
        </div>
        <div class="art-row-actions">
          ${rec.kind === 'image' ? `<button class="art-act-btn" type="button" data-action="preview" data-id="${escapeHtml(rec.id)}" ${isPreviewing ? 'disabled' : ''}>${isPreviewing ? '…' : '预览'}</button>` : ''}
          ${primaryActionHtml}
          <div class="art-menu-wrap">
            <button class="art-act-btn art-more-btn" type="button" data-action="toggle-menu" data-id="${escapeHtml(rec.id)}" title="更多操作" aria-expanded="${isMenuOpen}">⋯</button>
            ${isMenuOpen ? `<div class="art-menu" role="menu">${menuItemsHtml}</div>` : ''}
          </div>
        </div>
      </div>
      ${errorRowHtml}
    </div>`
  }

  function render() {
    const records = allRecords()
    const tabs = chatgptConversationTabs()
    const currentTab = activeSelectedTab()
    const allChecked = records.length > 0 && records.every((r) => selectedIds.has(r.id))
    const selectedCount = selectedIds.size
    let activeQueueCount = 0
    for (const t of taskStates.values()) {
      if (t.status === 'queued' || t.status === 'downloading') activeQueueCount++
    }

    const sessionOptions = tabs
      .map(
        (t) =>
          `<option value="${escapeHtml(t.browserPageId)}" ${currentTab?.browserPageId === t.browserPageId ? 'selected' : ''}>${escapeHtml(t.conversationTitle)}${t.active ? '（当前）' : ''}</option>`
      )
      .join('')

    const groupsHtml =
      groups.length === 0
        ? `<div class="art-empty-compact">${scope === 'current' ? '当前会话暂无产物，点击右上角刷新可扫描已渲染内容。' : '暂无历史产物记录。'}</div>`
        : groups
            .map((group) => {
              const collapsed = collapsedSessions.has(group.sessionUrl)
              const groupChecked = group.artifacts.length > 0 && group.artifacts.every((a) => selectedIds.has(a.id))
              const itemsHtml = collapsed
                ? ''
                : `<div class="art-list">${group.artifacts.map((rec) => renderFileRow(rec)).join('')}</div>`
              return `<section class="art-section">
                <div class="art-section-head">
                  <input type="checkbox" class="art-group-check" data-session="${escapeHtml(group.sessionUrl)}" ${groupChecked ? 'checked' : ''} title="选中该会话全部产物">
                  <button type="button" class="art-collapse-btn" data-action="toggle-group" data-session="${escapeHtml(group.sessionUrl)}" title="${collapsed ? '展开分组' : '折叠分组'}">${collapsed ? '▸' : '▾'}</button>
                  <span class="art-section-title" title="${escapeHtml(group.sessionTitle)}">${escapeHtml(group.sessionTitle)}</span>
                  <span class="art-section-count">${group.artifactCount}</span>
                  <button type="button" class="art-icon-btn" data-action="open-source" data-session="${escapeHtml(group.sessionUrl)}" title="打开来源网页：${escapeHtml(group.sessionTitle)}">${ICON_EXTERNAL}</button>
                </div>
                ${itemsHtml}
              </section>`
            })
            .join('')

    container.innerHTML = `
      <div class="art-top-row">
        <div class="art-scope-tabs" role="group" aria-label="产物范围">
          <button type="button" class="art-scope-btn" data-scope="current" aria-pressed="${scope === 'current'}">当前会话</button>
          <button type="button" class="art-scope-btn" data-scope="all" aria-pressed="${scope === 'all'}">全部历史</button>
        </div>
        <button type="button" class="art-icon-btn ${scanning ? 'is-spinning' : ''}" id="art-refresh-btn" ${scanning ? 'disabled' : ''} title="刷新 / 重新发现当前会话产物（可恢复已删除记录）">${ICON_REFRESH}</button>
      </div>

      ${
        scope === 'current'
          ? `<div class="art-session-bar">
              <select id="art-session-select" class="art-session-select" ${tabs.length === 0 ? 'disabled' : ''}>
                ${tabs.length > 0 ? sessionOptions : '<option value="">未检测到已打开的 ChatGPT 对话页</option>'}
              </select>
            </div>`
          : ''
      }

      <div class="art-dir-compact">
        <div class="art-dir-head">
          <span class="art-dir-label">下载目录</span>
          <div class="art-dir-head-actions">
            <button type="button" class="art-icon-btn" id="art-open-dir-btn" title="打开下载目录" ${!downloadDir ? 'disabled' : ''}>${ICON_FOLDER}</button>
            <button type="button" class="art-link-btn" id="art-edit-dir-btn" ${dirBusy ? 'disabled' : ''}>${editingDir ? '收起' : '更改'}</button>
          </div>
        </div>
        <div class="art-dir-path path-middle" id="art-dir-path-copy" data-middle-path="${escapeHtml(downloadDir)}" title="${escapeHtml(downloadDir ? `${downloadDir}（点击复制）` : '')}">${escapeHtml(downloadDir || '加载中…')}</div>
      </div>

      <form id="art-dir-form" class="art-dir-form" ${editingDir ? '' : 'hidden'}>
        <input id="art-dir-input" class="ui-input" type="text" value="${escapeHtml(customDownloadDir || downloadDir)}" placeholder="输入完整目录路径" autocomplete="off">
        <div class="art-dir-actions">
          <button type="button" class="art-act-btn" id="art-pick-dir-btn" ${dirBusy ? 'disabled' : ''}>选择</button>
          <button type="button" class="art-act-btn" id="art-copy-dir-btn" ${!downloadDir ? 'disabled' : ''}>复制</button>
          ${customDownloadDir ? '<button type="button" class="art-act-btn" id="art-dir-reset">默认</button>' : ''}
          <button type="submit" class="art-act-btn primary" ${dirBusy ? 'disabled' : ''}>保存</button>
        </div>
      </form>

      <div class="art-batch-bar">
        <div class="art-batch-left">
          <label class="art-check-all"><input type="checkbox" id="art-select-all" ${allChecked ? 'checked' : ''} ${records.length === 0 ? 'disabled' : ''}><span>全选</span></label>
          <span class="art-batch-meta">· ${records.length} 项${selectedCount > 0 ? `（已选 ${selectedCount}）` : ''}${activeQueueCount > 0 ? ` · 下载中 ${activeQueueCount}` : ''}</span>
        </div>
        <div class="art-batch-right">
          <button type="button" class="art-batch-btn" id="art-batch-download" ${selectedCount === 0 ? 'disabled' : ''} title="将已选产物加入下载队列">${ICON_DOWNLOAD}<span>下载</span></button>
          <button type="button" class="art-batch-btn danger" id="art-batch-delete" ${selectedCount === 0 ? 'disabled' : ''} title="仅删除已选产物记录，不删除本地文件">${ICON_TRASH}<span>删除</span></button>
        </div>
      </div>

      <div class="art-groups-compact">${groupsHtml}</div>
      <div id="art-toast" class="art-toast ${toastTone}" ${toastText ? '' : 'hidden'}>${escapeHtml(toastText)}</div>
    `

    bindMiddleEllipsisPaths(container)

    container.querySelectorAll<HTMLButtonElement>('[data-scope]').forEach((btn) => {
      btn.onclick = () => {
        const next = btn.dataset.scope === 'all' ? 'all' : 'current'
        if (next === scope) return
        scope = next
        openMenuId = null
        void loadList()
      }
    })

    const refreshBtn = container.querySelector<HTMLButtonElement>('#art-refresh-btn')
    if (refreshBtn) refreshBtn.onclick = () => void runScan('manual')

    const sessionSel = container.querySelector<HTMLSelectElement>('#art-session-select')
    if (sessionSel) {
      sessionSel.onchange = () => {
        selectedTabPageId = sessionSel.value || null
        openMenuId = null
        void runScan('auto')
      }
    }

    const openDirBtn = container.querySelector<HTMLButtonElement>('#art-open-dir-btn')
    if (openDirBtn) openDirBtn.onclick = () => void openDownloadFolder()

    const dirPathEl = container.querySelector<HTMLElement>('#art-dir-path-copy')
    if (dirPathEl) {
      dirPathEl.onclick = () => {
        if (downloadDir) void copyPathText(downloadDir)
      }
    }

    const editDirBtn = container.querySelector<HTMLButtonElement>('#art-edit-dir-btn')
    if (editDirBtn) {
      editDirBtn.onclick = () => {
        editingDir = !editingDir
        render()
        if (editingDir) {
          const inp = container.querySelector<HTMLInputElement>('#art-dir-input')
          inp?.focus()
          inp?.select()
        }
      }
    }

    const pickDirBtn = container.querySelector<HTMLButtonElement>('#art-pick-dir-btn')
    if (pickDirBtn) pickDirBtn.onclick = () => void pickDownloadDir()

    const copyDirBtn = container.querySelector<HTMLButtonElement>('#art-copy-dir-btn')
    if (copyDirBtn) copyDirBtn.onclick = () => void copyPathText(downloadDir)

    const dirForm = container.querySelector<HTMLFormElement>('#art-dir-form')
    if (dirForm) {
      dirForm.onsubmit = (e) => {
        e.preventDefault()
        const input = container.querySelector<HTMLInputElement>('#art-dir-input')
        if (input) void saveDownloadDir(input.value)
      }
    }
    const dirReset = container.querySelector<HTMLButtonElement>('#art-dir-reset')
    if (dirReset) dirReset.onclick = () => void saveDownloadDir(null)

    const selectAll = container.querySelector<HTMLInputElement>('#art-select-all')
    if (selectAll) {
      selectAll.onchange = () => {
        if (selectAll.checked) records.forEach((r) => selectedIds.add(r.id))
        else selectedIds.clear()
        render()
      }
    }

    const batchDl = container.querySelector<HTMLButtonElement>('#art-batch-download')
    if (batchDl) batchDl.onclick = () => void enqueueDownloads([...selectedIds], false)

    const batchDel = container.querySelector<HTMLButtonElement>('#art-batch-delete')
    if (batchDel) batchDel.onclick = () => void deleteIds([...selectedIds])

    container.querySelectorAll<HTMLInputElement>('.art-item-check').forEach((chk) => {
      chk.onchange = () => {
        const id = chk.dataset.id!
        if (chk.checked) selectedIds.add(id)
        else selectedIds.delete(id)
        render()
      }
    })

    container.querySelectorAll<HTMLInputElement>('.art-group-check').forEach((chk) => {
      chk.onchange = () => {
        const session = chk.dataset.session!
        const grp = groups.find((g) => g.sessionUrl === session)
        if (!grp) return
        if (chk.checked) grp.artifacts.forEach((a) => selectedIds.add(a.id))
        else grp.artifacts.forEach((a) => selectedIds.delete(a.id))
        render()
      }
    })

    container.querySelectorAll<HTMLButtonElement>('[data-action]').forEach((btn) => {
      const action = btn.dataset.action
      btn.onclick = (e) => {
        e.stopPropagation()
        const id = btn.dataset.id
        const rec = id ? records.find((r) => r.id === id) : undefined
        if (action === 'toggle-menu' && id) {
          openMenuId = openMenuId === id ? null : id
          render()
          return
        }
        if (action === 'toggle-group' && btn.dataset.session) {
          const s = btn.dataset.session
          if (collapsedSessions.has(s)) collapsedSessions.delete(s)
          else collapsedSessions.add(s)
          render()
          return
        }
        if (action === 'open-source' && btn.dataset.session) {
          void openSource(btn.dataset.session)
          return
        }
        openMenuId = null
        if (!rec) return
        if (action === 'preview') void previewImage(rec)
        else if (action === 'download') void enqueueDownloads([rec.id], false)
        else if (action === 'retry' || action === 'redownload') void enqueueDownloads([rec.id], true)
        else if (action === 'open-local') void openLocalArtifact(rec)
        else if (action === 'reveal-local') void revealLocalArtifact(rec)
        else if (action === 'copy-path' && rec.lastSavedPath) void copyPathText(rec.lastSavedPath)
        else if (action === 'delete') void deleteIds([rec.id])
      }
    })
  }

  // Close open "..." menu when clicking outside
  const onDocClick = () => {
    if (openMenuId !== null) {
      openMenuId = null
      render()
    }
  }
  document.addEventListener('click', onDocClick)

  return {
    async activate() {
      active = true
      render()
      await host.refreshScope()
      await syncQueueStatus()
      await loadList()
      const tab = activeSelectedTab()
      if (tab && tab.url !== lastAutoScannedUrl) {
        await runScan('auto')
      }
    },
    deactivate() {
      active = false
      openMenuId = null
      stopQueuePolling()
    },
    async onTabsUpdated() {
      if (!active) return
      const tab = activeSelectedTab()
      if (scope === 'current' && tab && tab.url !== lastAutoScannedUrl) {
        await runScan('auto')
      } else {
        await loadList()
      }
    },
    async onWorkspaceChanged() {
      lastAutoScannedUrl = null
      selectedTabPageId = null
      openMenuId = null
      if (active) {
        await syncQueueStatus()
        await loadList()
      }
    },
    syncDownloadDir(nextDownloadDir: string, nextCustomDownloadDir: string | null) {
      downloadDir = nextDownloadDir
      customDownloadDir = nextCustomDownloadDir
      if (active) render()
    }
  }
}
