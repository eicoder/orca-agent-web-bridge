// Worker-side loopback RPC server for P04 MCP integration.
// Strictly binds to 127.0.0.1:0, enforces random Bearer token auth, request size cap, 5-method allowlist,
// bound-workspace isolation, outbound upload authorization policy and realpath/symlink download path safety.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import type { WorkspaceSummary } from '../protocol.ts'
import { discoverSessionArtifacts, downloadArtifacts, queryArtifacts } from './artifacts/service.ts'
import { DEFAULT_DOWNLOAD_DIR_NAME } from './artifacts/downloader.ts'
import { findArtifactById } from './artifacts/store.ts'
import { redactSignedUrl } from './artifacts/types.ts'
import { runAwpTask } from './awp/runner.ts'
import { getCapabilities } from './capabilities/service.ts'
import { errorInfo, jsonSafe } from './cli.ts'
import { isWithinOrEqual } from './files.ts'
import { enforceWorkspaceOutboundPolicy, isBlockedOutboundFile } from './outbound-policy.ts'
import { aiTabsFromTabs } from './platforms.ts'
import { completeReverseTask } from './reverse/service.ts'
import { findConflictingSessionLock } from './session-lock.ts'
import { listCliTabs, listWorkspaces, resolveWorkspaceMapping } from './workspace.ts'

const MAX_RPC_BODY_BYTES = 256 * 1024 // 256 KiB
const ALLOWED_METHODS = new Set([
  'get_capabilities',
  'list_sessions',
  'ask_web',
  'complete_task',
  'list_artifacts',
  'download_artifact'
])

export interface McpRuntimeDescriptor {
  port: number
  token: string
  pid: number
  runtimeKey: string
  pluginKey: string
  mcpServerPath: string
  startedAt: number
}

export interface McpClientContext {
  cwd?: string
  envWorkspaceId?: string
  clientId?: string
  envAgentSessionId?: string
  envAgentId?: string
}

export interface McpBridgeInstance {
  port: number
  token: string
  descriptorPath: string
  close(): Promise<void>
}

let activeBridge: McpBridgeInstance | null = null

export function getMcpBridgeStatus(): { running: boolean; port?: number; descriptorPath?: string } {
  if (!activeBridge) return { running: false }
  return { running: true, port: activeBridge.port, descriptorPath: activeBridge.descriptorPath }
}

export function mcpDescriptorDir(): string {
  return join(homedir(), '.orca-agent-bridge')
}

export function sanitizeRuntimeKey(raw?: string): string {
  const cleaned = String(raw || 'local').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64)
  return cleaned || 'local'
}

export function mcpDescriptorPath(runtimeKey?: string): string {
  const key = sanitizeRuntimeKey(runtimeKey ?? process.env.ORCA_RUNTIME_ID ?? 'local')
  return join(mcpDescriptorDir(), `mcp-rpc-${key}.json`)
}

export function isBlockedOutboundUploadPath(filePath: string): { blocked: boolean; reason?: string } {
  return isBlockedOutboundFile(filePath)
}

/**
 * Resolves a target download directory using realpath on the nearest existing ancestor
 * and verifies that both lexical and real paths remain strictly inside workspaceRealRoot.
 */
export async function validateSafeWorkspaceDestDir(
  workspaceRealRoot: string,
  requestedDir: string
): Promise<{ ok: true; resolvedDir: string } | { ok: false; message: string }> {
  const trimmed = requestedDir.trim().replace(/^"(.*)"$/, '$1')
  if (!trimmed || /[\u0000-\u001f]/.test(trimmed)) {
    return { ok: false, message: 'destDir 路径无效。' }
  }
  const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(workspaceRealRoot, trimmed)
  if (!isWithinOrEqual(workspaceRealRoot, candidate)) {
    return { ok: false, message: 'destDir 必须位于当前绑定工作区目录内，已拒绝越界写入。' }
  }
  // Walk up to nearest existing ancestor and verify realpath does not escape via symlink
  let probe = candidate
  const tailSegments: string[] = []
  while (true) {
    try {
      const st = await lstat(probe)
      if (st.isSymbolicLink()) {
        const real = await realpath(probe)
        if (!isWithinOrEqual(workspaceRealRoot, real)) {
          return { ok: false, message: 'destDir 包含指向工作区外的符号链接，已拒绝写入。' }
        }
      }
      const realAnchor = await realpath(probe)
      if (!isWithinOrEqual(workspaceRealRoot, realAnchor)) {
        return { ok: false, message: 'destDir 真实路径超出绑定工作区范围，已拒绝写入。' }
      }
      const finalResolved = resolve(realAnchor, ...tailSegments.reverse())
      if (!isWithinOrEqual(workspaceRealRoot, finalResolved)) {
        return { ok: false, message: 'destDir 解析路径超出绑定工作区范围，已拒绝写入。' }
      }
      return { ok: true, resolvedDir: finalResolved }
    } catch {
      const parent = dirname(probe)
      if (parent === probe) {
        return { ok: false, message: '无法解析 destDir 的有效父目录。' }
      }
      tailSegments.push(basename(probe))
      probe = parent
    }
  }
}

async function resolveBoundWorkspace(
  orca: OrcaWorkerApi,
  clientContext: McpClientContext,
  requestedWorkspaceId?: string
): Promise<
  | { ok: true; workspace: WorkspaceSummary; realRoot: string }
  | { ok: false; code: string; message: string }
> {
  const workspaces = await listWorkspaces(orca)
  if (workspaces.length === 0) {
    return { ok: false, code: 'workspace_not_bound', message: 'Orca 中未发现可用工作区。' }
  }

  let bound: WorkspaceSummary | undefined
  let boundRealRoot = ''

  if (clientContext.envWorkspaceId) {
    bound = workspaces.find((w) => w.id === clientContext.envWorkspaceId)
  }
  if (!bound && clientContext.cwd) {
    let cwdReal = resolve(clientContext.cwd)
    try {
      cwdReal = await realpath(cwdReal)
    } catch {
      // fall back to lexical resolve
    }
    // Prefer the most specific (longest path) workspace containing clientContext.cwd
    let bestLen = -1
    for (const ws of workspaces) {
      let wsReal = resolve(ws.path)
      try {
        wsReal = await realpath(wsReal)
      } catch {
        // keep lexical
      }
      if (isWithinOrEqual(wsReal, cwdReal) && wsReal.length > bestLen) {
        bound = ws
        boundRealRoot = wsReal
        bestLen = wsReal.length
      }
    }
  }

  if (!bound) {
    return {
      ok: false,
      code: 'workspace_not_bound',
      message: '无法从当前 MCP 客户端上下文确定已授权的绑定工作区（请确保在目标 Orca 工作区内启动 Agent）。'
    }
  }

  if (!boundRealRoot) {
    boundRealRoot = resolve(bound.path)
    try {
      boundRealRoot = await realpath(boundRealRoot)
    } catch {
      // keep lexical
    }
  }

  // Strictly forbid switching to another workspace via tool argument
  if (requestedWorkspaceId && requestedWorkspaceId.trim() && requestedWorkspaceId.trim() !== bound.id) {
    return {
      ok: false,
      code: 'workspace_switch_denied',
      message: `MCP 已绑定工作区 "${bound.name || bound.id}"，不允许通过 workspaceId 切换到其他工作区。`
    }
  }

  return { ok: true, workspace: bound, realRoot: boundRealRoot }
}

async function listBoundChatGptTabs(orca: OrcaWorkerApi, workspaceId: string) {
  const mapped = await resolveWorkspaceMapping(orca, workspaceId)
  if (!mapped.ok) return { ok: false as const, message: mapped.message, tabs: [] }
  const listed = await listCliTabs(mapped.value)
  if (!listed.ok) return { ok: false as const, message: listed.error ?? '读取标签页失败', tabs: [] }
  const chatgptTabs = aiTabsFromTabs(listed.tabs).filter((t) => t.platform === 'chatgpt')
  return { ok: true as const, tabs: chatgptTabs }
}

export async function dispatchMcpMethod(
  orca: OrcaWorkerApi,
  method: string,
  args: Record<string, unknown>,
  clientContext: McpClientContext
): Promise<unknown> {
  if (!ALLOWED_METHODS.has(method)) {
    throw Object.assign(new Error(`不允许调用的 MCP 方法：${method}`), { code: 'method_not_allowed' })
  }

  const reqWsId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined
  const bound = await resolveBoundWorkspace(orca, clientContext, reqWsId)
  if (!bound.ok) {
    return jsonSafe({ ok: false, errorCode: bound.code, message: bound.message })
  }
  const { workspace, realRoot } = bound

  if (method === 'get_capabilities') {
    const full = await getCapabilities({ orca }, { workspaceId: workspace.id })
    if (args.verbose === true) return full
    // Compact view: preserves all 3D statuses, limits & runtime; omits verbose prose unless verbose: true
    return jsonSafe({
      ok: true,
      schemaVersion: full.schemaVersion,
      platforms: full.platforms.map((p) => ({
        platform: p.platform,
        displayName: p.displayName,
        protocolVersion: p.protocolVersion,
        deliveryModes: p.deliveryModes,
        formats: p.formats,
        uploadLimits: {
          pluginMaxFileBytes: p.uploadLimits.pluginMaxFileBytes,
          pluginMaxTotalBytes: p.uploadLimits.pluginMaxTotalBytes,
          pluginMaxAttachments: p.uploadLimits.pluginMaxAttachments,
          supportsZip: p.uploadLimits.supportsZip,
          workspaceBoundaryOnly: p.uploadLimits.workspaceBoundaryOnly,
          verifiedExtensions: p.uploadLimits.verifiedExtensions
        },
        capabilities: p.capabilities.map((c) => ({
          id: c.id,
          name: c.name,
          platformSupport: c.platformSupport,
          pluginVerified: c.pluginVerified,
          sessionAvailable: c.sessionAvailable
        })),
        runtime: p.runtime
      }))
    })
  }

  if (method === 'list_sessions') {
    const tabRes = await listBoundChatGptTabs(orca, workspace.id)
    if (!tabRes.ok) {
      return jsonSafe({ ok: false, errorCode: 'session_list_failed', message: tabRes.message, sessions: [] })
    }
    const sessions = tabRes.tabs.map((t) => {
      const lock = findConflictingSessionLock(t.browserPageId, t.url)
      return {
        browserPageId: t.browserPageId,
        sessionUrl: t.url,
        title: t.conversationTitle,
        kind: t.kind,
        active: t.active === true,
        busy: Boolean(lock),
        ...(lock ? { busyOwner: lock.owner } : {})
      }
    })
    return jsonSafe({
      ok: true,
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      platform: 'chatgpt',
      sessions
    })
  }

  if (method === 'ask_web') {
    const promptText = typeof args.prompt === 'string' ? args.prompt : ''
    const rawAttachments = Array.isArray(args.attachments) ? args.attachments : []
    const attachmentPaths: string[] = []
    for (const item of rawAttachments) {
      const p =
        item && typeof item === 'object' && typeof (item as { path?: unknown }).path === 'string'
          ? (item as { path: string }).path.trim()
          : ''
      if (!p) {
        return jsonSafe({ ok: false, status: 'failed', errorCode: 'invalid_params', message: '附件路径不能为空。', artifacts: [] })
      }
      attachmentPaths.push(p)
    }

    // Authoritative user-configured workspace outbound policy (confirmOutboundUpload NEVER overrides this!)
    const policyCheck = await enforceWorkspaceOutboundPolicy(orca, {
      workspaceId: workspace.id,
      text: promptText,
      attachmentPaths
    })
    if (!policyCheck.ok) {
      return jsonSafe({
        ok: false,
        status: 'failed',
        errorCode: policyCheck.errorCode ?? 'outbound_policy_denied',
        message: policyCheck.message ?? '当前工作区对外传输授权策略拒绝本次发送。',
        artifacts: []
      })
    }

    if (attachmentPaths.length > 0 && args.confirmOutboundUpload !== true) {
      return jsonSafe({
        ok: false,
        status: 'failed',
        errorCode: 'outbound_upload_not_authorized',
        message: '上传工作区文件到外部网页需要显式传入 confirmOutboundUpload: true，工作区内文件不会自动获得对外上传授权。',
        artifacts: []
      })
    }

    const callerKey =
      typeof clientContext.clientId === 'string' && clientContext.clientId.trim()
        ? `client:${clientContext.clientId.trim()}`
        : `ws:${workspace.id}`

    return await runAwpTask(
      { orca },
      {
        ...args,
        workspaceId: workspace.id,
        scopeMode: 'bound_worktree',
        callerKey,
        ...(clientContext.envAgentId ? { callerAgentId: clientContext.envAgentId } : {}),
        ...(clientContext.envAgentSessionId ? { callerAgentSessionId: clientContext.envAgentSessionId } : {})
      }
    )
  }

  if (method === 'complete_task') {
    const callerKey =
      typeof clientContext.clientId === 'string' && clientContext.clientId.trim()
        ? `client:${clientContext.clientId.trim()}`
        : `ws:${workspace.id}`
    return await completeReverseTask(
      { orca },
      {
        ...args,
        workspaceId: workspace.id
      },
      callerKey
    )
  }

  if (method === 'list_artifacts') {
    const scope = args.scope === 'all' ? 'all' : 'current'
    const tabRes = await listBoundChatGptTabs(orca, workspace.id)
    const openSessionUrls = new Set(
      (tabRes.ok ? tabRes.tabs : []).map((t) => {
        try {
          const u = new URL(t.url)
          return `${u.origin}${u.pathname.replace(/\/+$/, '')}`
        } catch {
          return t.url
        }
      })
    )

    if (args.refresh === true && tabRes.ok && tabRes.tabs.length > 0) {
      const targetUrl = typeof args.sessionUrl === 'string' ? args.sessionUrl.trim() : ''
      const targetTab =
        (targetUrl ? tabRes.tabs.find((t) => t.url === targetUrl || t.url.startsWith(targetUrl)) : undefined) ??
        tabRes.tabs.find((t) => t.kind === 'conversation' && t.active) ??
        tabRes.tabs.find((t) => t.kind === 'conversation')
      if (targetTab) {
        await discoverSessionArtifacts(
          { orca },
          { workspaceId: workspace.id, browserPageId: targetTab.browserPageId, url: targetTab.url, mode: 'auto' }
        )
      }
    }

    const rawList = await queryArtifacts(
      { orca },
      {
        scope,
        workspaceId: workspace.id,
        ...(typeof args.sessionUrl === 'string' && args.sessionUrl.trim() ? { sessionUrl: args.sessionUrl.trim() } : {}),
        ...(args.kind === 'image' || args.kind === 'file' ? { kind: args.kind } : {})
      }
    )

    // Strictly enforce bound-workspace ownership & redact any signed URLs
    const scopedGroups = rawList.groups
      .map((g) => {
        const ownedArtifacts = g.artifacts
          .filter((a) => a.workspaceId === workspace.id || openSessionUrls.has(g.sessionUrl))
          .map((a) => ({
            id: a.id,
            name: a.name,
            kind: a.kind,
            ...(a.mimeType ? { mimeType: a.mimeType } : {}),
            ...(a.ext ? { ext: a.ext } : {}),
            ...(a.width ? { width: a.width } : {}),
            ...(a.height ? { height: a.height } : {}),
            ...(a.sizeBytes !== undefined ? { sizeBytes: a.sizeBytes } : {}),
            urlStatus: a.urlStatus,
            ...(a.imageQuality ? { imageQuality: a.imageQuality } : {}),
            ...(a.imageQualityNote ? { imageQualityNote: a.imageQualityNote } : {}),
            discoveredAt: a.discoveredAt,
            lastSeenAt: a.lastSeenAt,
            ...(a.lastSavedPath ? { lastSavedPath: a.lastSavedPath } : {})
          }))
        return {
          sessionUrl: g.sessionUrl,
          sessionTitle: g.sessionTitle,
          platform: g.platform,
          conversationId: g.conversationId,
          lastSeenAt: g.lastSeenAt,
          artifactCount: ownedArtifacts.length,
          imageCount: ownedArtifacts.filter((a) => a.kind === 'image').length,
          fileCount: ownedArtifacts.filter((a) => a.kind === 'file').length,
          artifacts: ownedArtifacts
        }
      })
      .filter((g) => g.artifactCount > 0)

    return jsonSafe({
      ok: true,
      workspaceId: workspace.id,
      scope,
      groups: scopedGroups,
      totalArtifacts: scopedGroups.reduce((s, g) => s + g.artifactCount, 0),
      totalSessions: scopedGroups.length,
      defaultDownloadDir: join(realRoot, DEFAULT_DOWNLOAD_DIR_NAME)
    })
  }

  if (method === 'download_artifact') {
    const rawIds = Array.isArray(args.artifactIds)
      ? args.artifactIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      : []
    const singleId = typeof args.artifactId === 'string' && args.artifactId.trim() ? [args.artifactId.trim()] : []
    const artifactIds = [...new Set([...rawIds, ...singleId])]
    if (artifactIds.length === 0) {
      return jsonSafe({ ok: false, errorCode: 'invalid_params', message: '请提供要下载的 artifactIds（或 artifactId）。', items: [] })
    }

    // Verify bound-workspace ownership for every requested artifact
    const tabRes = await listBoundChatGptTabs(orca, workspace.id)
    const openSessionUrls = new Set(
      (tabRes.ok ? tabRes.tabs : []).map((t) => {
        try {
          const u = new URL(t.url)
          return `${u.origin}${u.pathname.replace(/\/+$/, '')}`
        } catch {
          return t.url
        }
      })
    )
    for (const id of artifactIds) {
      const rec = await findArtifactById(orca, id)
      if (!rec) {
        return jsonSafe({ ok: false, errorCode: 'artifact_not_found', message: `未找到产物记录：${id}`, items: [] })
      }
      const belongsToWorkspace = rec.workspaceId === workspace.id || openSessionUrls.has(rec.sessionUrl)
      if (!belongsToWorkspace) {
        return jsonSafe({
          ok: false,
          errorCode: 'artifact_not_in_workspace',
          message: `产物 ${id} 不属于当前绑定工作区，已拒绝下载。`,
          items: []
        })
      }
    }

    // Validate destDir strictly within bound workspace realRoot (realpath + symlink escape protection)
    const rawDestDir = typeof args.destDir === 'string' && args.destDir.trim() ? args.destDir.trim() : join(realRoot, DEFAULT_DOWNLOAD_DIR_NAME)
    const validatedDest = await validateSafeWorkspaceDestDir(realRoot, rawDestDir)
    if (!validatedDest.ok) {
      return jsonSafe({ ok: false, errorCode: 'dest_dir_not_allowed', message: validatedDest.message, items: [] })
    }

    const dlRes = await downloadArtifacts(
      { orca },
      {
        artifactIds,
        workspaceId: workspace.id,
        destDir: validatedDest.resolvedDir
      }
    )
    orca.log(`mcp.download_artifact ws=${workspace.id} total=${dlRes.total} ok=${dlRes.succeeded} failed=${dlRes.failed}`)
    return dlRes
  }

  return jsonSafe({ ok: false, errorCode: 'unknown_method', message: `未知方法：${method}` })
}

function timingSafeBearerMatch(headerValue: string | undefined, expectedToken: string): boolean {
  if (!headerValue || !headerValue.startsWith('Bearer ')) return false
  const received = Buffer.from(headerValue.slice('Bearer '.length).trim(), 'utf8')
  const expected = Buffer.from(expectedToken, 'utf8')
  if (received.length !== expected.length) return false
  return timingSafeEqual(received, expected)
}

function readJsonBody(req: IncomingMessage): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; status: number; message: string }> {
  return new Promise((resolvePromise) => {
    let total = 0
    const chunks: Buffer[] = []
    let done = false
    const finish = (res: { ok: true; body: Record<string, unknown> } | { ok: false; status: number; message: string }) => {
      if (done) return
      done = true
      resolvePromise(res)
    }
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength
      if (total > MAX_RPC_BODY_BYTES) {
        req.destroy()
        finish({ ok: false, status: 413, message: '请求体超过 256 KiB 上限。' })
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks, total).toString('utf8')
        const parsed = JSON.parse(text)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          finish({ ok: false, status: 400, message: '请求体必须是 JSON 对象。' })
          return
        }
        finish({ ok: true, body: parsed as Record<string, unknown> })
      } catch {
        finish({ ok: false, status: 400, message: '请求体 JSON 解析失败。' })
      }
    })
    req.on('error', () => finish({ ok: false, status: 400, message: '读取请求体失败。' }))
  })
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  })
  res.end(body)
}

export function trackHttpClientDisconnect(
  req: IncomingMessage,
  res: ServerResponse,
  onAbnormalDisconnect: () => void
): () => boolean {
  let disconnected = false
  const markIfAbnormal = () => {
    if (!disconnected && !res.writableEnded) {
      disconnected = true
      onAbnormalDisconnect()
    }
  }
  // Note: req.on('close') ALWAYS fires once the request body finishes reading normally.
  // Only treat it as abnormal when req.complete is false OR res closes before writableEnded!
  req.on('aborted', markIfAbnormal)
  req.on('close', () => {
    if (!req.complete) markIfAbnormal()
  })
  res.on('close', markIfAbnormal)
  return () => disconnected
}

export async function startMcpBridge(
  orca: OrcaWorkerApi,
  options: { descriptorPath?: string; runtimeKey?: string } = {}
): Promise<McpBridgeInstance> {
  if (activeBridge) await activeBridge.close().catch(() => undefined)

  const token = randomBytes(32).toString('hex')
  const runtimeKey = sanitizeRuntimeKey(options.runtimeKey ?? process.env.ORCA_RUNTIME_ID ?? 'local')
  const descPath = options.descriptorPath ?? mcpDescriptorPath(runtimeKey)

  const server: Server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/rpc') {
      sendJson(res, 404, { ok: false, errorCode: 'not_found', message: 'Not Found' })
      return
    }
    if (!timingSafeBearerMatch(req.headers.authorization, token)) {
      sendJson(res, 401, { ok: false, errorCode: 'unauthorized', message: '无效或缺失的鉴权令牌。' })
      return
    }
    const parsed = await readJsonBody(req)
    if (!parsed.ok) {
      sendJson(res, parsed.status, { ok: false, errorCode: 'bad_request', message: parsed.message })
      return
    }
    const method = typeof parsed.body.method === 'string' ? parsed.body.method : ''
    const args =
      parsed.body.args && typeof parsed.body.args === 'object' && !Array.isArray(parsed.body.args)
        ? (parsed.body.args as Record<string, unknown>)
        : {}
    const clientContext =
      parsed.body.clientContext && typeof parsed.body.clientContext === 'object' && !Array.isArray(parsed.body.clientContext)
        ? (parsed.body.clientContext as McpClientContext)
        : {}

    try {
      const isDisconnected = trackHttpClientDisconnect(req, res, () => {
        orca.log(`mcp.rpc.client_disconnected method=${method} (not aborting in-flight web send to avoid duplicates)`)
      })
      const result = await dispatchMcpMethod(orca, method, args, clientContext)
      if (!isDisconnected() && !res.writableEnded) {
        sendJson(res, 200, { ok: true, result })
      }
    } catch (err) {
      const info = errorInfo(err)
      orca.log(`mcp.rpc.error method=${method} code=${info.code ?? 'error'} msg=${redactSignedUrl(info.message) || info.message}`)
      if (!res.writableEnded) {
        sendJson(res, info.code === 'method_not_allowed' ? 403 : 500, {
          ok: false,
          errorCode: info.code ?? 'rpc_failed',
          message: info.message
        })
      }
    }
  })

  // Allow long-running ChatGPT tasks (up to 10 min) without premature HTTP socket timeout
  server.requestTimeout = 0
  server.headersTimeout = 30_000

  const port = await new Promise<number>((resolvePort, rejectPort) => {
    server.once('error', rejectPort)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      if (addr && typeof addr === 'object') resolvePort(addr.port)
      else rejectPort(new Error('Failed to bind 127.0.0.1 ephemeral port'))
    })
  })

  await mkdir(dirname(descPath), { recursive: true, mode: 0o700 })
  const descriptor: McpRuntimeDescriptor = {
    port,
    token,
    pid: process.pid,
    runtimeKey,
    pluginKey: 'local.agent-bridge',
    mcpServerPath: fileURLToPath(new URL('../mcp-server.mjs', import.meta.url)),
    startedAt: Date.now()
  }
  const tmpPath = `${descPath}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmpPath, JSON.stringify(descriptor, null, 2), { encoding: 'utf8', mode: 0o600 })
  await rename(tmpPath, descPath)

  const instance: McpBridgeInstance = {
    port,
    token,
    descriptorPath: descPath,
    async close() {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      try {
        const current = JSON.parse(await readFile(descPath, 'utf8')) as Partial<McpRuntimeDescriptor>
        if (current.pid === process.pid && current.token === token) {
          await unlink(descPath).catch(() => undefined)
        }
      } catch {
        // descriptor already removed or replaced by a newer worker
      }
      if (activeBridge === instance) activeBridge = null
    }
  }
  activeBridge = instance
  orca.log(`mcp.bridge.started host=127.0.0.1 port=${port} runtimeKey=${runtimeKey}`)
  return instance
}

export async function stopMcpBridge(): Promise<void> {
  if (activeBridge) {
    await activeBridge.close().catch(() => undefined)
  }
}
