// AI Bridge V0.1 panel: workspace-scoped GPT <-> Agent handoff shell.
import {
  atom,
  Box,
  Button,
  Callout,
  Checkbox,
  CodeView,
  Collapsible,
  EmptyState,
  IconButton,
  KeyValue,
  Markdown,
  on,
  plugin,
  read,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Text,
  Textarea,
  update,
  type PanelContext
} from 'orca'
import type {
  AgentReadResult,
  BackfillResult,
  FileCandidate,
  FilePreviewResult,
  InstalledAgent,
  InstanceUpdatePatch,
  MigrationStatus,
  OperationMode,
  ScopeResult,
  SelectedAttachment,
  SendAgentResult,
  LaunchAgentResult,
  WorkspaceContext,
  WorkspaceInstance
} from './protocol.ts'

type WorkspaceState = {
  phase: 'loading' | 'ready' | 'error'
  context: WorkspaceContext | null
  error?: string
}

type InstanceView = {
  workspaceId: string
  phase: 'loading' | 'ready' | 'error'
  instance: WorkspaceInstance | null
  error?: string
  creating?: boolean
}

type ScopeView = {
  workspaceId: string
  phase: 'loading' | 'ready' | 'error'
  result?: ScopeResult
  error?: string
}

type InstalledView = {
  workspaceId: string
  loading: boolean
  agents: InstalledAgent[]
  error?: string
}

type ReplyView = {
  workspaceId: string
  loading: boolean
  result?: AgentReadResult
  error?: string
}

type FilesView = {
  workspaceId: string
  loading: boolean
  candidates: FileCandidate[]
  skipped: string[]
  error?: string
  message?: string
  preview?: { path: string; result: FilePreviewResult } | null
}

type BackfillView = {
  workspaceId: string
  loading: boolean
  error?: string
  result?: BackfillResult
  revision?: number
}

type ReplySource = {
  workspaceId: string
  agentSessionId: string
  agentLabel: string
  edited?: boolean
}

type DispatchFeedback = {
  workspaceId: string
  kind: 'send' | 'launch'
  tone: 'success' | 'warning' | 'danger'
  title: string
  message: string
  detail?: string
  errorCode?: string
  retryRequestId?: string
  operationId?: string
}

type ConfirmState =
  | {
      kind: 'send'
      workspaceId: string
      workspaceLabel: string
      agentSessionId: string
      agentLabel: string
      text: string
    }
  | {
      kind: 'launch'
      workspaceId: string
      workspaceLabel: string
      agentId: string
      agentName: string
      text: string
    }

type PendingOutsideItem = { path: string; source: 'manual' | 'auto' }

type PendingOutside = {
  workspaceId: string
  items: PendingOutsideItem[]
  message: string
}

type BusyState = { kind: string; workspaceId: string }
type ScopeRefreshing = { workspaceId: string; source: 'auto' | 'manual' | 'open' }

const workspaceState = atom<WorkspaceState>({ phase: 'loading', context: null })
const instanceState = atom<InstanceView | null>(null)
const scopeState = atom<ScopeView | null>(null)
const scopeRefreshing = atom<ScopeRefreshing | null>(null)
const installedState = atom<InstalledView | null>(null)
const replyState = atom<ReplyView | null>(null)
const filesState = atom<FilesView | null>(null)
const backfillState = atom<BackfillView | null>(null)
const dispatchFeedback = atom<DispatchFeedback | null>(null)
const confirmState = atom<ConfirmState | null>(null)
const pendingOutside = atom<PendingOutside | null>(null)
const busyState = atom<BusyState | null>(null)
const migrationState = atom<MigrationStatus | null>(null)
const agentLiveStatus = atom<Record<string, { state: string; outcome?: string }>>({})
const activeMode = atom<OperationMode>('collect')
const replySourceState = atom<ReplySource | null>(null)
const newAgentTypeInput = atom('v01.newAgentType', '', { persist: 'plugin' })
const manualFilePathInput = atom('v01.manualFilePath', '', { persist: 'plugin' })
const newAgentOpen = atom(false)
const manualFileOpen = atom(false)

let runCounter = 0
let activeRun = 0
let contextToken = 0
let contextRequestSeq = 0
let currentWorkspaceId: string | null = null
let activeInstance: WorkspaceInstance | null = null
let scopeSeq = 0
let targetRefreshTimer: ReturnType<typeof setInterval> | null = null
let panelVisibleProbe: (() => boolean) | null = null
let writeChain: Promise<void> = Promise.resolve()
let contextRequestInFlight = false
let pendingContextRefresh = false
let pendingContextHint: string | null = null
let backfillRevision = 0
let backfillRevisionWorkspaceId: string | null = null
const agentEventSignatures = new Map<string, string>()
let replyExtractTimer: ReturnType<typeof setTimeout> | null = null
let lastExtractedReplyText = ''
let lastExtractedReplyWorkspace: string | null = null
let filesExtractSeq = 0

function errorText(err: unknown): string {
  if (err && typeof err === 'object') {
    const record = err as { message?: unknown; code?: unknown }
    if (typeof record.message === 'string') return record.message
  }
  return String(err)
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max - 1)}…`
}

function excerpt(text: string, max: number): string {
  return truncate(text.replace(/\s+/g, ' ').trim(), max)
}

function formatBytes(bytes: number | null): string {
  if (bytes === null) return '-'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function formatTime(ms: number | null): string {
  if (ms === null) return '-'
  try {
    return new Date(ms).toLocaleString()
  } catch {
    return String(ms)
  }
}

function normalizeAgentKind(kind: string): string {
  const lower = kind.toLowerCase()
  if (lower === 'chat') return 'chat'
  if (lower.includes('terminal')) return 'terminal'
  return lower || 'unknown'
}

function agentDisplayName(agentId: string): string {
  const lower = agentId.toLowerCase()
  if (lower === 'claude') return 'Claude'
  if (lower === 'codex') return 'Codex'
  if (lower === 'gemini') return 'Gemini'
  if (!agentId) return 'Agent'
  return agentId.charAt(0).toUpperCase() + agentId.slice(1)
}

function agentStateLabel(state: string): string {
  switch (state) {
    case 'working':
      return '执行中'
    case 'blocked':
      return '等待处理'
    case 'waiting':
      return '等待中'
    case 'done':
      return '已完成'
    case 'idle':
      return '空闲'
    case '':
      return '状态未知'
    default:
      return '进行中'
  }
}

function agentDisplayStatus(state: string, outcome?: string): string {
  if (state === 'done') {
    if (outcome === 'failure') return '失败'
    if (outcome === 'cancellation' || outcome === 'superseded') return '已取消'
    if (outcome === 'interruption') return '已中断'
    if (outcome === 'unconfirmed') return '结果未知'
    return '已完成'
  }
  return agentStateLabel(state)
}

function agentOptionLabel(
  agent: { agent: string; title?: string; state: string; orcaSessionId: string },
  workspaceId: string,
  liveStatus: Record<string, { state: string; outcome?: string }>
): string {
  const live = liveStatus[`${workspaceId}|${agent.orcaSessionId}`]
  const state = live?.state ?? agent.state
  const outcome = live?.state === state || !live ? live?.outcome : undefined
  return `${agentDisplayName(agent.agent)} · ${truncate(agent.title || '当前会话', 28)} · ${agentDisplayStatus(state, outcome)}`
}

function agentShortLabel(agent: { agent: string; title?: string }): string {
  return `${agentDisplayName(agent.agent)} · ${truncate(agent.title || '当前会话', 26)}`
}

function contextMetaKey(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return ''
  const record = raw as Record<string, unknown>
  const branch = typeof record.branch === 'string' ? record.branch : ''
  const displayName = typeof record.displayName === 'string' ? record.displayName : ''
  const terminals = Array.isArray(record.terminals)
    ? record.terminals
        .map((item) => {
          const t = item && typeof item === 'object' ? (item as Record<string, unknown>) : {}
          return typeof t.id === 'string' ? t.id : ''
        })
        .filter(Boolean)
        .sort()
        .join(',')
    : ''
  if (!branch && !displayName && !terminals) return ''
  return `${branch}\u0001${displayName}\u0001${terminals}`
}

function clearAgentLiveStatusForWorkspace(workspaceId: string): void {
  update(agentLiveStatus, (prev) => {
    const next: Record<string, { state: string; outcome?: string }> = {}
    for (const [key, value] of Object.entries(prev)) {
      if (!key.startsWith(`${workspaceId}|`)) next[key] = value
    }
    return next
  })
  for (const key of Array.from(agentEventSignatures.keys())) {
    if (key.startsWith(`${workspaceId}|`)) agentEventSignatures.delete(key)
  }
}

function clearReplyExtractTimer(): void {
  if (replyExtractTimer !== null) {
    clearTimeout(replyExtractTimer)
    replyExtractTimer = null
  }
}

function fileKindLabel(kind: string): string {
  switch (kind) {
    case 'markdown':
      return 'Markdown'
    case 'json':
      return 'JSON'
    case 'text':
      return '文本'
    case 'code':
      return '代码'
    case 'log':
      return '日志'
    case 'image':
      return '图片'
    case 'pdf':
      return 'PDF'
    case 'archive':
      return '压缩包'
    case 'document':
      return '文档'
    case 'directory':
      return '目录'
    case 'missing':
      return '不存在'
    case 'blocked':
      return '安全拒绝'
    default:
      return '其他'
  }
}

function pathKey(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+/g, '/').toLowerCase()
}

function parentDirectory(filePath: string): string {
  const normalized = filePath.replace(/[\\/]+$/, '')
  const index = Math.max(normalized.lastIndexOf('\\'), normalized.lastIndexOf('/'))
  if (index <= 2) return normalized.slice(0, index + 1)
  return normalized.slice(0, index)
}

function mergePatch(instance: WorkspaceInstance, patch: InstanceUpdatePatch): WorkspaceInstance {
  return {
    ...instance,
    ...(patch.selectedChatGpt !== undefined ? { selectedChatGpt: patch.selectedChatGpt } : {}),
    ...(patch.selectedAgentSessionId !== undefined ? { selectedAgentSessionId: patch.selectedAgentSessionId } : {}),
    ...(patch.promptDraft !== undefined ? { promptDraft: patch.promptDraft } : {}),
    ...(patch.replyDraft !== undefined ? { replyDraft: patch.replyDraft } : {}),
    ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
    ...(patch.attachments !== undefined ? { attachments: patch.attachments } : {}),
    ...(patch.lastDispatch !== undefined ? { lastDispatch: patch.lastDispatch } : {}),
    ...(patch.lastBackfill !== undefined ? { lastBackfill: patch.lastBackfill } : {})
  }
}

export function reconcileInstanceSelection(
  instance: WorkspaceInstance,
  scope: ScopeResult
): {
  instance: WorkspaceInstance
  patch: InstanceUpdatePatch
  changed: boolean
  chatgptInvalid: boolean
  agentInvalid: boolean
} {
  const tabs = scope.chatgptTabs ?? []
  const selectableAgents = (scope.cliAgents ?? []).filter(
    (agent) => normalizeAgentKind(agent.kind) === 'chat' && agent.orcaSessionId.length > 0
  )
  let next = { ...instance }
  const patch: InstanceUpdatePatch = {}
  let changed = false
  let chatgptInvalid = false
  let agentInvalid = false

  if (instance.selectedChatGpt) {
    const match = tabs.find(
      (tab) =>
        tab.browserPageId === instance.selectedChatGpt!.browserPageId && tab.url === instance.selectedChatGpt!.url
    )
    if (!match) chatgptInvalid = true
  } else if (tabs.length === 1) {
    next = { ...next, selectedChatGpt: { browserPageId: tabs[0].browserPageId, url: tabs[0].url } }
    patch.selectedChatGpt = next.selectedChatGpt
    changed = true
  }

  if (instance.selectedAgentSessionId) {
    if (!selectableAgents.some((agent) => agent.orcaSessionId === instance.selectedAgentSessionId)) {
      agentInvalid = true
    }
  } else if (selectableAgents.length === 1) {
    next = { ...next, selectedAgentSessionId: selectableAgents[0].orcaSessionId }
    patch.selectedAgentSessionId = next.selectedAgentSessionId
    changed = true
  }

  return { instance: next, patch, changed, chatgptInvalid, agentInvalid }
}

function mergeCandidates(existing: FileCandidate[], incoming: FileCandidate[]): FileCandidate[] {
  const map = new Map<string, FileCandidate>()
  for (const item of existing) {
    map.set(pathKey(item.realPath ?? item.path), item)
  }
  for (const item of incoming) {
    const key = pathKey(item.realPath ?? item.path)
    const previous = map.get(key)
    if (!previous) {
      map.set(key, item)
      continue
    }
    map.set(key, {
      ...item,
      ...(previous.label && !item.label ? { label: previous.label } : {}),
      ...(previous.source && !item.source ? { source: previous.source } : {})
    })
  }
  return Array.from(map.values()).slice(0, 300)
}

function withExistingAttachmentCandidates(workspaceId: string, base: FileCandidate[]): FileCandidate[] {
  const map = new Map<string, FileCandidate>()
  for (const candidate of base) map.set(pathKey(candidate.realPath ?? candidate.path), candidate)
  if (activeInstance && activeInstance.workspaceId === workspaceId) {
    for (const attachment of activeInstance.attachments) {
      const key = pathKey(attachment.realPath)
      if (!map.has(key)) map.set(key, candidateFromAttachment(attachment))
    }
  }
  return Array.from(map.values())
}

function setActiveInstance(workspaceId: string, instance: WorkspaceInstance | null): void {
  if (currentWorkspaceId !== workspaceId) return
  activeInstance = instance
  update(instanceState, (prev) =>
    prev && prev.workspaceId === workspaceId ? { ...prev, instance, phase: 'ready' as const, creating: false, error: undefined } : prev
  )
}

function enqueueUpdate(workspaceId: string, patch: InstanceUpdatePatch): void {
  const runAt = activeRun
  writeChain = writeChain
    .then(async () => {
      try {
        await plugin.request('bridge.instance.update', { workspaceId, patch })
      } catch (err) {
        if (runAt === activeRun) {
          update(instanceState, (prev) =>
            prev && prev.workspaceId === workspaceId ? { ...prev, error: errorText(err) } : prev
          )
        }
      }
    })
    .catch(() => undefined)
}

function applyLocalPatch(workspaceId: string, patch: InstanceUpdatePatch): void {
  if (!activeInstance || activeInstance.workspaceId !== workspaceId) return
  if (currentWorkspaceId !== workspaceId) return
  if (
    backfillRevisionWorkspaceId === workspaceId &&
    (patch.replyDraft !== undefined || patch.attachments !== undefined || patch.selectedChatGpt !== undefined)
  ) {
    backfillRevision++
  }
  const next = mergePatch(activeInstance, patch)
  activeInstance = next
  update(instanceState, (prev) =>
    prev && prev.workspaceId === workspaceId ? { ...prev, instance: next } : prev
  )
  enqueueUpdate(workspaceId, patch)
}

function applyOperationInstance(workspaceId: string, updated: WorkspaceInstance | null): void {
  if (!updated || !activeInstance) return
  if (currentWorkspaceId !== workspaceId || activeInstance.workspaceId !== workspaceId) return
  if (updated.workspaceId !== workspaceId) return
  const next: WorkspaceInstance = {
    ...activeInstance,
    selectedAgentSessionId: updated.selectedAgentSessionId,
    lastDispatch: updated.lastDispatch,
    lastBackfill: updated.lastBackfill
  }
  activeInstance = next
  update(instanceState, (prev) =>
    prev && prev.workspaceId === workspaceId ? { ...prev, instance: next } : prev
  )
}

function clearTransientForWorkspace(workspaceId: string | null): void {
  set(installedState, null)
  set(replyState, null)
  set(filesState, null)
  set(backfillState, null)
  set(dispatchFeedback, null)
  set(confirmState, null)
  set(pendingOutside, null)
  set(scopeRefreshing, null)
  if (workspaceId === null || currentWorkspaceId !== workspaceId) {
    // values already cleared above
  }
}

function loadInstalledAgents(workspaceId: string, ctxToken: number, runAt: number): void {
  set(installedState, { workspaceId, loading: true, agents: [] })
  void plugin
    .request('bridge.agent.installed', { workspaceId })
    .then((result) => {
      if (runAt !== activeRun || ctxToken !== contextToken || currentWorkspaceId !== workspaceId) return
      if (!result.ok) {
        set(installedState, {
          workspaceId,
          loading: false,
          agents: [],
          error: result.message ?? result.errorCode ?? '查询可用 Agent 失败。'
        })
        return
      }
      set(installedState, { workspaceId, loading: false, agents: result.agents })
      const current = read(newAgentTypeInput)
      if (result.agents.length > 0 && !result.agents.some((agent) => agent.id === current)) {
        const preferred = result.agents.find((agent) => agent.default) ?? result.agents[0]
        set(newAgentTypeInput, preferred.id)
      }
    })
    .catch((err) => {
      if (runAt !== activeRun || ctxToken !== contextToken || currentWorkspaceId !== workspaceId) return
      set(installedState, { workspaceId, loading: false, agents: [], error: errorText(err) })
    })
}

const TARGET_REFRESH_INTERVAL_MS = 5000

function clearTargetRefreshTimer(): void {
  if (targetRefreshTimer !== null) {
    clearInterval(targetRefreshTimer)
    targetRefreshTimer = null
  }
}

function scopeSnapshotKey(result: ScopeResult): string {
  const tabs = [...(result.chatgptTabs ?? [])]
    .map((tab) => ({ id: tab.browserPageId, url: tab.url, title: tab.title }))
    .sort((a, b) => a.id.localeCompare(b.id))
  const agents = [...(result.cliAgents ?? [])]
    .filter((agent) => normalizeAgentKind(agent.kind) === 'chat')
    .map((agent) => ({
      id: agent.orcaSessionId,
      kind: agent.kind,
      agent: agent.agent,
      paneKey: agent.paneKey ?? '',
      worktreeId: agent.worktreeId ?? ''
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
  const hostAgents = [...(result.hostAgents ?? [])]
    .map((agent) => ({
      sessionId: agent.sessionId ?? '',
      kind: agent.kind,
      agent: agent.agent ?? '',
      terminalId: agent.terminalId ?? ''
    }))
    .sort((a, b) => a.sessionId.localeCompare(b.sessionId))
  const mapping = result.mapping
    ? {
        hostWorkspaceId: result.mapping.hostWorkspaceId,
        workspacePath: result.mapping.workspacePath,
        cliSelector: result.mapping.cliSelector,
        cliWorktreeId: result.mapping.cliWorktreeId
      }
    : null
  return JSON.stringify({ tabs, agents, hostAgents, mapping })
}

function loadScope(
  workspaceId: string,
  ctxToken: number,
  runAt: number,
  options: { preserve?: boolean; light?: boolean; source?: 'auto' | 'manual' | 'open' } = {}
): Promise<ScopeResult | null> {
  const seq = ++scopeSeq
  const preserve = options.preserve === true
  const before = read(scopeState)
  const hasCurrentResult = Boolean(
    preserve && before && before.workspaceId === workspaceId && before.result?.ok === true
  )
  if (hasCurrentResult) {
    set(scopeRefreshing, { workspaceId, source: options.source ?? 'manual' })
  } else {
    set(scopeState, { workspaceId, phase: 'loading' })
  }
  return plugin
    .request('bridge.scope.targets', { workspaceId, ...(options.light ? { light: true } : {}) })
    .then((result) => {
      if (runAt !== activeRun || ctxToken !== contextToken || currentWorkspaceId !== workspaceId || seq !== scopeSeq) {
        return null
      }
      if (!result.ok) {
        if (hasCurrentResult) return result
        set(scopeState, {
          workspaceId,
          phase: 'ready',
          result,
          error: result.message ?? result.code ?? '读取当前工作区目标失败'
        })
        return result
      }
      const current = read(scopeState)
      if (
        preserve &&
        current &&
        current.workspaceId === workspaceId &&
        current.result?.ok === true &&
        scopeSnapshotKey(current.result) === scopeSnapshotKey(result)
      ) {
        return result
      }
      set(scopeState, { workspaceId, phase: 'ready', result })
      if (activeInstance && activeInstance.workspaceId === workspaceId) {
        const reconciled = reconcileInstanceSelection(activeInstance, result)
        if (reconciled.changed) applyLocalPatch(workspaceId, reconciled.patch)
      }
      return result
    })
    .catch((err) => {
      if (runAt !== activeRun || ctxToken !== contextToken || currentWorkspaceId !== workspaceId || seq !== scopeSeq) {
        return null
      }
      if (hasCurrentResult) return null
      set(scopeState, { workspaceId, phase: 'error', error: errorText(err) })
      return null
    })
    .finally(() => {
      if (runAt === activeRun && ctxToken === contextToken && seq === scopeSeq) {
        const refreshing = read(scopeRefreshing)
        if (refreshing && refreshing.workspaceId === workspaceId) set(scopeRefreshing, null)
      }
    })
}

function applyContext(context: WorkspaceContext | null): void {
  const nextId =
    context && typeof context.workspaceId === 'string' && context.workspaceId.length > 0 ? context.workspaceId : null
  if (nextId === currentWorkspaceId) {
    const previous = read(workspaceState)
    if (previous.context && !previous.error && contextMetaKey(previous.context) === contextMetaKey(context)) return
    set(workspaceState, { phase: 'ready', context })
    return
  }
  set(workspaceState, { phase: 'ready', context })
  contextToken++
  const token = contextToken
  currentWorkspaceId = nextId
  scopeSeq++
  activeInstance = null
  clearReplyExtractTimer()
  lastExtractedReplyText = ''
  lastExtractedReplyWorkspace = null
  backfillRevision = 0
  backfillRevisionWorkspaceId = nextId
  set(activeMode, 'collect')
  set(replySourceState, null)
  set(scopeRefreshing, null)
  if (nextId) clearAgentLiveStatusForWorkspace(nextId)
  set(scopeState, null)
  set(newAgentOpen, false)
  set(manualFileOpen, false)
  clearTransientForWorkspace(nextId)
  if (!nextId) {
    set(instanceState, null)
    return
  }
  const runAt = activeRun
  set(instanceState, { workspaceId: nextId, phase: 'loading', instance: null })
  void plugin
    .request('bridge.instance.get', { workspaceId: nextId })
    .then((res) => {
      if (runAt !== activeRun || token !== contextToken || currentWorkspaceId !== nextId) return
      activeInstance = res.instance
      set(instanceState, { workspaceId: nextId, phase: 'ready', instance: res.instance })
      if (res.instance) {
        loadScope(nextId, token, runAt)
        loadInstalledAgents(nextId, token, runAt)
      }
    })
    .catch((err) => {
      if (runAt !== activeRun || token !== contextToken || currentWorkspaceId !== nextId) return
      activeInstance = null
      set(instanceState, { workspaceId: nextId, phase: 'error', instance: null, error: errorText(err) })
    })
}

function requestWorkspaceContext(
  myRun: number,
  options: { initial?: boolean; fromEvent?: boolean; hint?: string } = {}
): void {
  if (myRun !== activeRun) return
  if (contextRequestInFlight) {
    if (options.initial) return
    pendingContextRefresh = true
    pendingContextHint = options.hint ?? null
    return
  }
  contextRequestInFlight = true
  pendingContextRefresh = false
  pendingContextHint = null
  const seq = ++contextRequestSeq
  let completedContext: WorkspaceContext | null | undefined
  void plugin
    .request('bridge.workspace.context')
    .then((result) => {
      if (myRun !== activeRun || seq !== contextRequestSeq) return
      completedContext = result.context
      applyContext(result.context)
    })
    .catch((err) => {
      if (myRun !== activeRun || seq !== contextRequestSeq) return
      update(workspaceState, (prev) =>
        prev.context
          ? { ...prev, error: errorText(err) }
          : { phase: 'error' as const, context: null, error: errorText(err) }
      )
    })
    .finally(() => {
      contextRequestInFlight = false
      const shouldRecheck = pendingContextRefresh
      const hint = pendingContextHint
      pendingContextRefresh = false
      pendingContextHint = null
      if (myRun !== activeRun || !shouldRecheck) return
      if (hint && completedContext && hint === contextMetaKey(completedContext)) return
      requestWorkspaceContext(myRun)
    })
}

async function createInstance(): Promise<void> {
  const workspaceId = currentWorkspaceId
  if (!workspaceId || busyState && read(busyState) !== null) return
  const runAt = activeRun
  const token = contextToken
  update(instanceState, (prev) =>
    prev && prev.workspaceId === workspaceId ? { ...prev, creating: true, error: undefined } : prev
  )
  try {
    const res = await plugin.request('bridge.instance.create', { workspaceId })
    if (runAt !== activeRun || token !== contextToken || currentWorkspaceId !== workspaceId) return
    activeInstance = res.instance
    set(instanceState, { workspaceId, phase: 'ready', instance: res.instance })
    loadScope(workspaceId, token, runAt)
    loadInstalledAgents(workspaceId, token, runAt)
  } catch (err) {
    if (runAt !== activeRun || token !== contextToken || currentWorkspaceId !== workspaceId) return
    update(instanceState, (prev) =>
      prev && prev.workspaceId === workspaceId
        ? { ...prev, creating: false, phase: prev.instance ? prev.phase : ('error' as const), error: errorText(err) }
        : prev
    )
  }
}

function refreshTargets(
  options: { preserve?: boolean; light?: boolean; source?: 'auto' | 'manual' | 'open' } = {
    preserve: true,
    light: false,
    source: 'manual'
  }
): void {
  const workspaceId = currentWorkspaceId
  if (!workspaceId || !activeInstance || activeInstance.workspaceId !== workspaceId) return
  void loadScope(workspaceId, contextToken, activeRun, options)
  if (!options.light) loadInstalledAgents(workspaceId, contextToken, activeRun)
}

function refreshTargetsNow(source: 'manual' | 'open' = 'manual'): void {
  const workspaceId = currentWorkspaceId
  if (!workspaceId || !activeInstance || activeInstance.workspaceId !== workspaceId) return
  if (read(busyState) !== null) return
  if (read(scopeRefreshing) !== null) return
  void loadScope(workspaceId, contextToken, activeRun, { preserve: true, light: true, source })
}

function autoRefreshTargets(): void {
  if (panelVisibleProbe && !panelVisibleProbe()) return
  if (read(busyState) !== null) return
  if (read(scopeRefreshing) !== null) return
  const workspaceId = currentWorkspaceId
  if (!workspaceId || !activeInstance || activeInstance.workspaceId !== workspaceId) return
  const scope = read(scopeState)
  if (!scope || scope.workspaceId !== workspaceId || scope.phase !== 'ready' || !scope.result?.ok) return
  void loadScope(workspaceId, contextToken, activeRun, { preserve: true, light: true, source: 'auto' })
}

function selectChatGpt(value: string): void {
  const workspaceId = currentWorkspaceId
  if (!workspaceId) return
  const scope = read(scopeState)
  if (!scope || scope.workspaceId !== workspaceId || !scope.result) return
  const tab = (scope.result.chatgptTabs ?? []).find((item) => item.browserPageId === value)
  if (!tab) return
  set(backfillState, null)
  set(confirmState, null)
  applyLocalPatch(workspaceId, { selectedChatGpt: { browserPageId: tab.browserPageId, url: tab.url } })
}

function selectAgent(value: string): void {
  const workspaceId = currentWorkspaceId
  if (!workspaceId) return
  set(replyState, null)
  set(filesState, null)
  set(confirmState, null)
  applyLocalPatch(workspaceId, { selectedAgentSessionId: value || null })
}

function changeMode(value: string): void {
  const workspaceId = currentWorkspaceId
  if (!workspaceId) return
  if (value !== 'dispatch' && value !== 'collect') return
  set(confirmState, null)
  set(activeMode, value as OperationMode)
  applyLocalPatch(workspaceId, { mode: value as OperationMode })
}

function scheduleReplyExtract(workspaceId: string, text: string): void {
  clearReplyExtractTimer()
  if (text.trim().length === 0) return
  if (lastExtractedReplyWorkspace === workspaceId && lastExtractedReplyText === text) return
  replyExtractTimer = setTimeout(() => {
    replyExtractTimer = null
    if (currentWorkspaceId !== workspaceId) return
    if (!activeInstance || activeInstance.workspaceId !== workspaceId) return
    if (activeInstance.replyDraft !== text) return
    lastExtractedReplyWorkspace = workspaceId
    lastExtractedReplyText = text
    extractFilesFromText(text)
  }, 600)
}

function updateDraft(field: 'promptDraft' | 'replyDraft', value: string): void {
  const workspaceId = currentWorkspaceId
  if (!workspaceId) return
  applyLocalPatch(workspaceId, { [field]: value })
  if (field === 'replyDraft') {
    const source = read(replySourceState)
    if (source && source.workspaceId === workspaceId && !source.edited) {
      set(replySourceState, { ...source, edited: true })
    }
    scheduleReplyExtract(workspaceId, value)
  }
}

function addAttachmentsToInstance(workspaceId: string, additions: SelectedAttachment[]): void {
  if (!activeInstance || activeInstance.workspaceId !== workspaceId) return
  const current = activeInstance.attachments
  const map = new Map<string, SelectedAttachment>()
  for (const item of current) map.set(pathKey(item.realPath), item)
  for (const item of additions) map.set(pathKey(item.realPath), item)
  applyLocalPatch(workspaceId, { attachments: Array.from(map.values()).slice(0, 50) })
}

function removeAttachment(workspaceId: string, realPath: string): void {
  if (!activeInstance || activeInstance.workspaceId !== workspaceId) return
  applyLocalPatch(workspaceId, {
    attachments: activeInstance.attachments.filter((item) => pathKey(item.realPath) !== pathKey(realPath))
  })
  const files = read(filesState)
  if (files && files.preview && pathKey(files.preview.path) === pathKey(realPath)) {
    set(filesState, { ...files, preview: null })
  }
}

function hasPathLikeText(text: string): boolean {
  if (/file:\/\/|[A-Za-z]:[\\/]|\/[A-Za-z]:[\\/]/.test(text)) return true
  if (/\]\([^)\n]*(?:[\\/]|\.(?:md|markdown|txt|json|zip|pdf|docx?|xlsx?|pptx?|csv|log|png|jpe?g|gif|svg|webp|tar|gz|7z|rar|ts|tsx|js|jsx|py|html|css|ya?ml))[^)\n]*\)/i.test(text)) return true
  return /(?:^|[\s(（"'`])(?:\.\.?[\\/])[^\s)`"'<>]+/m.test(text)
}

function conciseFileError(code: string | undefined, fallback: string): string {
  switch (code) {
    case 'file_not_found':
    case 'broken_link_or_inaccessible':
      return '文件不存在或无法访问。'
    case 'symlink_escape':
    case 'blocked':
      return '路径不可用或被安全策略拒绝。'
    case 'not_regular_file':
      return '目标不是可上传文件。'
    case 'invalid_params':
      return fallback || '文件路径无效。'
    default:
      return fallback && fallback.length <= 80 ? fallback : '文件添加失败。'
  }
}

function extractFilesFromText(text: string, mode: 'refresh' | 'merge' = 'merge'): void {
  const workspaceId = currentWorkspaceId
  if (!workspaceId) return
  const runAt = activeRun
  const token = contextToken
  const extractSeq = filesExtractSeq
  const previous = read(filesState)
  const previousCandidates = previous && previous.workspaceId === workspaceId ? previous.candidates : []
  const currentInstance = activeInstance && activeInstance.workspaceId === workspaceId ? activeInstance : null
  const attachmentsNow = currentInstance ? currentInstance.attachments : []
  const manualCandidates = previousCandidates.filter((candidate) => candidate.source === 'manual')
  const manualAttachments = attachmentsNow.filter((attachment) => attachment.source === 'manual')
  const attachedKeys = new Set(attachmentsNow.map((item) => pathKey(item.realPath)))
  const baseCandidates =
    mode === 'refresh'
      ? mergeCandidates(manualCandidates, manualAttachments.map(candidateFromAttachment))
      : withExistingAttachmentCandidates(
          workspaceId,
          previousCandidates.filter(
            (candidate) => candidate.source === 'manual' || attachedKeys.has(pathKey(candidate.realPath ?? candidate.path))
          )
        )
  set(filesState, {
    workspaceId,
    loading: true,
    candidates: previous && previous.workspaceId === workspaceId ? previous.candidates : baseCandidates,
    skipped: [],
    preview: previous && previous.workspaceId === workspaceId ? previous.preview : null
  })
  void plugin
    .request('bridge.files.extract', { workspaceId, text })
    .then((result) => {
      if (
        runAt !== activeRun ||
        token !== contextToken ||
        currentWorkspaceId !== workspaceId ||
        extractSeq !== filesExtractSeq
      ) {
        return
      }
      if (!result.ok) {
        set(filesState, {
          workspaceId,
          loading: false,
          candidates: mode === 'refresh' && previous?.workspaceId === workspaceId ? previous.candidates : baseCandidates,
          skipped: [],
          error: result.message ?? '识别文件失败。'
        })
        return
      }
      const merged = mergeCandidates(baseCandidates, result.candidates)
      let removedAutoCount = 0
      const instanceNow = activeInstance
      if (mode === 'refresh' && instanceNow && instanceNow.workspaceId === workspaceId) {
        const newSelectableKeys = new Set(
          result.candidates
            .filter((candidate) => isSelectableCandidate(candidate))
            .map((candidate) => candidateKey(candidate))
        )
        const previousAttachments = instanceNow.attachments
        const keptAttachments = previousAttachments
          .filter((attachment) => attachment.source === 'manual' || newSelectableKeys.has(pathKey(attachment.realPath)))
          .map((attachment) =>
            attachment.source === 'manual' ? attachment : { ...attachment, source: 'auto' as const }
          )
        removedAutoCount = previousAttachments.length - keptAttachments.length
        const changed =
          removedAutoCount !== 0 || keptAttachments.some((item, index) => item !== previousAttachments[index])
        if (changed) applyLocalPatch(workspaceId, { attachments: keptAttachments })
      }
      const baseMessage =
        result.candidates.length > 0
          ? `已识别 ${result.candidates.length} 个文件。`
          : hasPathLikeText(text)
            ? '检测到可能的文件路径，但未能解析为有效本地文件。'
            : '回复中未发现文件路径。'
      const message =
        mode === 'refresh' && removedAutoCount > 0
          ? `${baseMessage}已移除 ${removedAutoCount} 个旧自动附件。`
          : baseMessage
      set(filesState, {
        workspaceId,
        loading: false,
        candidates: merged,
        skipped: [],
        message
      })
    })
    .catch((err) => {
      if (
        runAt !== activeRun ||
        token !== contextToken ||
        currentWorkspaceId !== workspaceId ||
        extractSeq !== filesExtractSeq
      ) {
        return
      }
      set(filesState, {
        workspaceId,
        loading: false,
        candidates: mode === 'refresh' && previous?.workspaceId === workspaceId ? previous.candidates : baseCandidates,
        skipped: [],
        error: errorText(err)
      })
    })
}

function addManualFile(): void {
  const workspaceId = currentWorkspaceId
  const path = read(manualFilePathInput).trim()
  if (!workspaceId || !path) return
  const runAt = activeRun
  const token = contextToken
  set(pendingOutside, null)
  void plugin
    .request('bridge.files.authorize', { workspaceId, path, source: 'manual' })
    .then((result) => {
      if (runAt !== activeRun || token !== contextToken || currentWorkspaceId !== workspaceId) return
      const files = read(filesState)
      const baseCandidates = withExistingAttachmentCandidates(
        workspaceId,
        files && files.workspaceId === workspaceId ? files.candidates : []
      )
      if (result.status === 'ok' && result.candidate) {
        const merged = mergeCandidates(baseCandidates, [result.candidate])
        set(filesState, {
          workspaceId,
          loading: false,
          candidates: merged,
          skipped: files?.skipped ?? [],
          preview: files?.preview ?? null,
          message: result.attachment ? `已添加文件：${result.attachment.name}` : `已添加：${result.candidate.name}`
        })
        if (result.attachment) addAttachmentsToInstance(workspaceId, [result.attachment])
        set(manualFilePathInput, '')
        return
      }
      if (result.status === 'confirmation_required' && result.candidate) {
        const merged = mergeCandidates(baseCandidates, [result.candidate])
        set(filesState, {
          workspaceId,
          loading: false,
          candidates: merged,
          skipped: files?.skipped ?? [],
          preview: files?.preview ?? null
        })
        set(pendingOutside, { workspaceId, items: [{ path: result.candidate.path, source: 'manual' }], message: result.message })
        return
      }
      if (result.status === 'error') {
        set(filesState, {
          workspaceId,
          loading: false,
          candidates: baseCandidates,
          skipped: files?.skipped ?? [],
          preview: files?.preview ?? null,
          error: conciseFileError(result.code, result.message)
        })
      }
    })
    .catch((err) => {
      if (runAt !== activeRun || token !== contextToken || currentWorkspaceId !== workspaceId) return
      const files = read(filesState)
      set(filesState, {
        workspaceId,
        loading: false,
        candidates: files && files.workspaceId === workspaceId ? files.candidates : [],
        skipped: files?.skipped ?? [],
        preview: files?.preview ?? null,
        error: errorText(err)
      })
    })
}

function authorizePathsAndAdd(items: PendingOutsideItem[], confirmOutside: boolean): void {
  const workspaceId = currentWorkspaceId
  if (!workspaceId || items.length === 0) return
  const runAt = activeRun
  const token = contextToken
  const collectedAttachments: SelectedAttachment[] = []
  const collectedCandidates: FileCandidate[] = []
  const needsConfirm: PendingOutsideItem[] = []
  let errorMessage: string | undefined
  const sequential = async (): Promise<void> => {
    for (const item of items) {
      const result = await plugin.request('bridge.files.authorize', {
        workspaceId,
        path: item.path,
        confirmOutside,
        source: item.source === 'manual' ? 'manual' : 'candidate'
      })
      if (result.status === 'ok' && result.candidate) {
        collectedCandidates.push(result.candidate)
        if (result.attachment) collectedAttachments.push(result.attachment)
      } else if (result.status === 'confirmation_required' && result.candidate) {
        collectedCandidates.push(result.candidate)
        needsConfirm.push({ path: result.candidate.path, source: item.source })
      } else if (result.status === 'error') {
        errorMessage = conciseFileError(result.code, result.message)
      }
    }
  }
  void sequential()
    .then(() => {
      if (runAt !== activeRun || token !== contextToken || currentWorkspaceId !== workspaceId) return
      const files = read(filesState)
      const merged = mergeCandidates(
        withExistingAttachmentCandidates(workspaceId, files && files.workspaceId === workspaceId ? files.candidates : []),
        collectedCandidates
      )
      set(filesState, {
        workspaceId,
        loading: false,
        candidates: merged,
        skipped: files?.skipped ?? [],
        preview: files?.preview ?? null,
        ...(errorMessage ? { error: errorMessage } : { message: collectedAttachments.length > 0 ? `已添加 ${collectedAttachments.length} 个附件。` : undefined })
      })
      if (collectedAttachments.length > 0) addAttachmentsToInstance(workspaceId, collectedAttachments)
      if (needsConfirm.length > 0) {
        set(pendingOutside, {
          workspaceId,
          items: needsConfirm,
          message: '以下文件位于工作区外，确认后才能添加：'
        })
      } else {
        set(pendingOutside, null)
      }
    })
    .catch((err) => {
      if (runAt !== activeRun || token !== contextToken || currentWorkspaceId !== workspaceId) return
      const files = read(filesState)
      set(filesState, {
        workspaceId,
        loading: false,
        candidates: files && files.workspaceId === workspaceId ? files.candidates : [],
        skipped: files?.skipped ?? [],
        preview: files?.preview ?? null,
        error: errorText(err)
      })
    })
}

function toggleCandidate(candidate: FileCandidate): void {
  const workspaceId = currentWorkspaceId
  if (!workspaceId || !activeInstance) return
  const existing = activeInstance.attachments.find((item) => pathKey(item.realPath) === pathKey(candidate.realPath ?? candidate.path))
  if (existing) {
    removeAttachment(workspaceId, existing.realPath)
    return
  }
  if (!candidate.exists || !candidate.isRegularFile || !candidate.uploadable) return
  authorizePathsAndAdd([{ path: candidate.path, source: candidate.source === 'manual' ? 'manual' : 'auto' }], false)
}

function candidateKey(candidate: FileCandidate): string {
  return pathKey(candidate.realPath ?? candidate.path)
}

function isSelectableCandidate(candidate: FileCandidate): boolean {
  return candidate.exists && candidate.isRegularFile && candidate.uploadable
}

function toggleAllCandidates(): void {
  const workspaceId = currentWorkspaceId
  if (!workspaceId || !activeInstance) return
  if (read(busyState) !== null) return
  const files = read(filesState)
  if (files && files.workspaceId === workspaceId && files.loading) return
  const candidates = withExistingAttachmentCandidates(
    workspaceId,
    files && files.workspaceId === workspaceId ? files.candidates : []
  )
  const eligible = candidates.filter(isSelectableCandidate)
  if (eligible.length === 0) return
  const selectedKeys = new Set(activeInstance.attachments.map((item) => pathKey(item.realPath)))
  const allSelected = eligible.every((candidate) => selectedKeys.has(candidateKey(candidate)))
  if (allSelected) {
    const eligibleKeys = new Set(eligible.map(candidateKey))
    applyLocalPatch(workspaceId, {
      attachments: activeInstance.attachments.filter((item) => !eligibleKeys.has(pathKey(item.realPath)))
    })
    set(pendingOutside, null)
    return
  }
  const unselected = eligible.filter((candidate) => !selectedKeys.has(candidateKey(candidate)))
  authorizePathsAndAdd(
    unselected.map((candidate) => ({ path: candidate.path, source: candidate.source === 'manual' ? 'manual' : 'auto' as const })),
    false
  )
}

function confirmOutsidePaths(): void {
  const pending = read(pendingOutside)
  const workspaceId = currentWorkspaceId
  if (!pending || !workspaceId || pending.workspaceId !== workspaceId) return
  authorizePathsAndAdd(pending.items, true)
}

function previewCandidate(candidate: FileCandidate): void {
  const workspaceId = currentWorkspaceId
  if (!workspaceId || !activeInstance) return
  const attachment = activeInstance.attachments.find((item) => pathKey(item.realPath) === pathKey(candidate.realPath ?? candidate.path))
  if (!attachment) return
  const runAt = activeRun
  const token = contextToken
  const files = read(filesState)
  if (files && files.workspaceId === workspaceId) {
    set(filesState, { ...files, loading: true, error: undefined })
  }
  void plugin
    .request('bridge.files.preview', {
      workspaceId,
      path: attachment.realPath,
      confirmOutside: attachment.confirmedOutside
    })
    .then((result) => {
      if (runAt !== activeRun || token !== contextToken || currentWorkspaceId !== workspaceId) return
      const currentFiles = read(filesState)
      const skipped = currentFiles?.skipped ?? []
      const candidates = currentFiles?.workspaceId === workspaceId ? currentFiles.candidates : [candidate]
      if (result.status === 'ok') {
        set(filesState, {
          workspaceId,
          loading: false,
          candidates,
          skipped,
          preview: { path: attachment.realPath, result }
        })
      } else if (result.status === 'confirmation_required') {
        set(filesState, {
          workspaceId,
          loading: false,
          candidates,
          skipped,
          preview: { path: attachment.realPath, result }
        })
        set(pendingOutside, { workspaceId, items: [{ path: attachment.path, source: attachment.source === 'manual' ? 'manual' : 'auto' }], message: result.message })
      } else {
        set(filesState, {
          workspaceId,
          loading: false,
          candidates,
          skipped,
          preview: { path: attachment.realPath, result }
        })
      }
    })
    .catch((err) => {
      if (runAt !== activeRun || token !== contextToken || currentWorkspaceId !== workspaceId) return
      const currentFiles = read(filesState)
      set(filesState, {
        workspaceId,
        loading: false,
        candidates: currentFiles?.workspaceId === workspaceId ? currentFiles.candidates : [candidate],
        skipped: currentFiles?.skipped ?? [],
        error: errorText(err)
      })
    })
}

function requestSendConfirm(): void {
  const workspaceId = currentWorkspaceId
  const instance = activeInstance
  if (!workspaceId || !instance || instance.workspaceId !== workspaceId) return
  const ws = read(workspaceState).context
  const prompt = instance.promptDraft
  if (prompt.trim().length === 0) {
    set(dispatchFeedback, {
      workspaceId,
      kind: 'send',
      tone: 'danger',
      title: '无法发送',
      message: '请先粘贴提示词。'
    })
    return
  }
  if (prompt.length > 20000) {
    set(dispatchFeedback, {
      workspaceId,
      kind: 'send',
      tone: 'danger',
      title: '提示词过长',
      message: '提示词超过 20000 字，草稿已保留，请缩短或拆分后再发送。'
    })
    return
  }
  const scope = read(scopeState)
  const agent = scope?.result?.cliAgents?.find(
    (item) => item.orcaSessionId === instance.selectedAgentSessionId && normalizeAgentKind(item.kind) === 'chat'
  )
  if (!agent) {
    set(dispatchFeedback, {
      workspaceId,
      kind: 'send',
      tone: 'danger',
      title: '无法发送',
      message: '请先选择有效的目标 Agent。'
    })
    return
  }
  set(dispatchFeedback, null)
  set(confirmState, {
    kind: 'send',
    workspaceId,
    workspaceLabel: ws?.displayName || '当前工作区',
    agentSessionId: agent.orcaSessionId,
    agentLabel: `${agentDisplayName(agent.agent)} · ${truncate(agent.title || '当前会话', 28)}`,
    text: prompt
  })
}

function requestLaunchConfirm(): void {
  const workspaceId = currentWorkspaceId
  const instance = activeInstance
  if (!workspaceId || !instance || instance.workspaceId !== workspaceId) return
  const ws = read(workspaceState).context
  const installed = read(installedState)
  const agentId = read(newAgentTypeInput)
  if (!agentId) {
    set(dispatchFeedback, {
      workspaceId,
      kind: 'launch',
      tone: 'danger',
      title: '无法创建',
      message: '请先选择 Agent 类型。'
    })
    return
  }
  const agentInfo = installed?.workspaceId === workspaceId ? installed.agents.find((item) => item.id === agentId) : undefined
  const prompt = instance.promptDraft
  if (prompt.trim().length === 0) {
    set(dispatchFeedback, {
      workspaceId,
      kind: 'launch',
      tone: 'danger',
      title: '无法创建',
      message: '请先粘贴提示词。'
    })
    return
  }
  if (prompt.length > 20000) {
    set(dispatchFeedback, {
      workspaceId,
      kind: 'launch',
      tone: 'danger',
      title: '提示词过长',
      message: '提示词超过 20000 字，草稿已保留，请缩短后再试。'
    })
    return
  }
  set(dispatchFeedback, null)
  set(confirmState, {
    kind: 'launch',
    workspaceId,
    workspaceLabel: ws?.displayName || '当前工作区',
    agentId,
    agentName: agentInfo?.name ?? agentDisplayName(agentId),
    text: prompt
  })
}

function requestBackfillConfirm(): void {
  const workspaceId = currentWorkspaceId
  const instance = activeInstance
  if (!workspaceId || !instance || instance.workspaceId !== workspaceId) return
  const target = instance.selectedChatGpt
  if (!target) {
    set(backfillState, {
      workspaceId,
      loading: false,
      error: '请先选择目标 GPT 对话。'
    })
    return
  }
  if (instance.replyDraft.trim().length === 0) {
    set(backfillState, { workspaceId, loading: false, error: '交接正文不能为空。' })
    return
  }
  if (instance.attachments.length > 0 && instance.attachments.some((item) => item.outsideWorkspace && !item.confirmedOutside)) {
    set(backfillState, { workspaceId, loading: false, error: '存在未确认的工作区外附件，请先确认授权。' })
    return
  }
  if (read(busyState) !== null) return
  executeBackfill(workspaceId, { browserPageId: target.browserPageId, url: target.url }, instance.replyDraft, instance.attachments)
}

function executeSend(workspaceId: string, agentSessionId: string, text: string): void {
  if (read(busyState) !== null) return
  const runAt = activeRun
  const token = contextToken
  set(busyState, { kind: 'send', workspaceId })
  set(dispatchFeedback, null)
  void plugin
    .request('bridge.agent.send', { workspaceId, agentSessionId, text }, { timeoutMs: 35000 })
    .then((result: SendAgentResult) => {
      if (runAt === activeRun && token === contextToken && currentWorkspaceId === workspaceId) {
        applyOperationInstance(workspaceId, result.instance)
        const scope = read(scopeState)
        const agent = scope?.result?.cliAgents?.find((item) => item.orcaSessionId === agentSessionId)
        const targetLabel = agent ? `${agentDisplayName(agent.agent)} · ${agent.title || '当前会话'}` : '目标 Agent'
        const tone: DispatchFeedback['tone'] =
          result.status === 'accepted' || result.status === 'queued' ? 'success' : result.status === 'unknown' ? 'warning' : 'danger'
        const title =
          result.status === 'accepted'
            ? '已发送'
            : result.status === 'queued'
              ? '已发送 · 排队中'
              : result.status === 'unknown'
                ? '发送结果未知'
                : '发送失败'
        const message =
          result.status === 'accepted'
            ? `已发送给 ${targetLabel}。`
            : result.status === 'queued'
              ? `已发送给 ${targetLabel}，将在当前任务完成后处理。`
              : result.status === 'unknown'
                ? '发送结果未知，未自动重发，请先检查 Agent 会话。'
                : result.message || '发送失败。'
        const detail = [
          `状态：${result.status}`,
          result.message,
          result.errorCode ? `错误码：${result.errorCode}` : '',
          result.requestId ? `请求 ID：${result.requestId}` : '',
          result.retryRequestId ? `重试请求 ID：${result.retryRequestId}` : ''
        ]
          .filter(Boolean)
          .join('\n')
        set(dispatchFeedback, {
          workspaceId,
          kind: 'send',
          tone,
          title,
          message,
          detail,
          ...(result.errorCode ? { errorCode: result.errorCode } : {}),
          ...(result.retryRequestId ? { retryRequestId: result.retryRequestId } : {})
        })
      }
    })
    .catch((err) => {
      if (runAt === activeRun && token === contextToken && currentWorkspaceId === workspaceId) {
        set(dispatchFeedback, {
          workspaceId,
          kind: 'send',
          tone: 'danger',
          title: '发送失败',
          message: errorText(err)
        })
      }
    })
    .finally(() => {
      if (runAt === activeRun) set(busyState, null)
      else set(busyState, null)
    })
}

function executeLaunch(workspaceId: string, agentId: string, prompt: string): void {
  if (read(busyState) !== null) return
  const runAt = activeRun
  const token = contextToken
  set(busyState, { kind: 'launch', workspaceId })
  set(dispatchFeedback, null)
  void plugin
    .request('bridge.agent.launch', { workspaceId, agentId, prompt }, { timeoutMs: 100000 })
    .then((result: LaunchAgentResult) => {
      if (runAt === activeRun && token === contextToken && currentWorkspaceId === workspaceId) {
        applyOperationInstance(workspaceId, result.instance)
        const name = agentDisplayName(agentId)
        const tone: DispatchFeedback['tone'] =
          result.status === 'launched' ? 'success' : result.status === 'failed' ? 'danger' : 'warning'
        const title =
          result.status === 'launched'
            ? '已创建并发送'
            : result.status === 'partial'
              ? '已创建，请检查任务状态'
              : result.status === 'unknown'
                ? '创建结果未知'
                : '创建失败'
        const message =
          result.status === 'launched'
            ? `已创建 ${name} 并发送任务。`
            : result.status === 'partial'
              ? `已创建 ${name}，但初始任务状态需确认。`
              : result.status === 'unknown'
                ? '创建结果未知，未自动重试，请先检查当前工作区的 Agent。'
                : result.message || '创建失败。'
        const detail = [
          `状态：${result.status}`,
          result.message,
          result.errorCode ? `错误码：${result.errorCode}` : '',
          result.sessionId ? `会话 ID：${result.sessionId}` : '',
          result.operationId ? `操作 ID：${result.operationId}` : '',
          result.promptOutcome ? `提示词结果：${result.promptOutcome}` : '',
          result.promptRequestId ? `请求 ID：${result.promptRequestId}` : ''
        ]
          .filter(Boolean)
          .join('\n')
        set(dispatchFeedback, {
          workspaceId,
          kind: 'launch',
          tone,
          title,
          message,
          detail,
          ...(result.errorCode ? { errorCode: result.errorCode } : {}),
          ...(result.operationId ? { operationId: result.operationId } : {})
        })
        if (result.sessionId) {
          refreshTargets()
        }
      }
    })
    .catch((err) => {
      if (runAt === activeRun && token === contextToken && currentWorkspaceId === workspaceId) {
        set(dispatchFeedback, {
          workspaceId,
          kind: 'launch',
          tone: 'danger',
          title: '创建失败',
          message: errorText(err)
        })
      }
    })
    .finally(() => set(busyState, null))
}

function isConfirmedBackfillSuccess(result: BackfillResult, requested: SelectedAttachment[]): boolean {
  if (!result.ok || result.status !== 'success') return false
  if (result.body.status !== 'filled' || !result.body.verified) return false
  if (result.attachments.length !== requested.length) return false
  if (result.attachments.some((item) => item.status !== 'uploaded')) return false
  const uploadedKeys = new Set(result.attachments.map((item) => pathKey(item.path)))
  return requested.every((item) => uploadedKeys.has(pathKey(item.path)))
}

function clearHandoffAfterBackfill(workspaceId: string): void {
  clearReplyExtractTimer()
  lastExtractedReplyText = ''
  lastExtractedReplyWorkspace = null
  filesExtractSeq++
  if (activeInstance && activeInstance.workspaceId === workspaceId && currentWorkspaceId === workspaceId) {
    applyLocalPatch(workspaceId, { replyDraft: '', attachments: [] })
  }
  set(replySourceState, null)
  set(filesState, { workspaceId, loading: false, candidates: [], skipped: [], preview: null })
  const pending = read(pendingOutside)
  if (pending && pending.workspaceId === workspaceId) set(pendingOutside, null)
}

function executeBackfill(
  workspaceId: string,
  target: { browserPageId: string; url: string },
  text: string,
  attachments: SelectedAttachment[]
): void {
  if (read(busyState) !== null) return
  const runAt = activeRun
  const token = contextToken
  const revision = backfillRevision
  set(busyState, { kind: 'backfill', workspaceId })
  set(backfillState, { workspaceId, loading: true })
  void plugin
    .request(
      'bridge.browser.backfill',
      { workspaceId, target, text, attachments },
      { timeoutMs: 120000 }
    )
    .then((result: BackfillResult) => {
      if (runAt === activeRun && token === contextToken && currentWorkspaceId === workspaceId) {
        applyOperationInstance(workspaceId, result.instance)
        if (isConfirmedBackfillSuccess(result, attachments)) {
          clearHandoffAfterBackfill(workspaceId)
          set(backfillState, { workspaceId, loading: false, result, revision: backfillRevision })
        } else {
          set(backfillState, { workspaceId, loading: false, result, revision })
        }
      }
    })
    .catch((err) => {
      if (runAt === activeRun && token === contextToken && currentWorkspaceId === workspaceId) {
        set(backfillState, { workspaceId, loading: false, error: errorText(err) })
      }
    })
    .finally(() => set(busyState, null))
}

function readReplyInternal(
  workspaceId: string,
  agentSessionId: string,
  autoSelectLatest: boolean,
  stateUpdater: (result: AgentReadResult) => void
): Promise<AgentReadResult | null> {
  const runAt = activeRun
  const token = contextToken
  return plugin
    .request('bridge.agent.read', { workspaceId, agentSessionId, limit: 50 }, { timeoutMs: 35000 })
    .then((result) => {
      if (runAt !== activeRun || token !== contextToken || currentWorkspaceId !== workspaceId) return null
      if (!result.ok) {
        stateUpdater(result)
        return result
      }
      const latest = result.messages[0]
      if (autoSelectLatest && latest) {
        // The user may have switched Agent while the read request was in flight.
        if (
          !activeInstance ||
          activeInstance.workspaceId !== workspaceId ||
          activeInstance.selectedAgentSessionId !== agentSessionId
        ) {
          return null
        }
        applyLocalPatch(workspaceId, { replyDraft: latest.text })
        const scope = read(scopeState)
        const agent = scope?.result?.cliAgents?.find((item) => item.orcaSessionId === agentSessionId)
        set(replySourceState, {
          workspaceId,
          agentSessionId,
          agentLabel: agent ? agentShortLabel(agent) : agentSessionId
        })
        stateUpdater(result)
        extractFilesFromText(latest.text, 'refresh')
      } else {
        stateUpdater(result)
      }
      return result
    })
}

function fetchReplyAndFiles(): void {
  const workspaceId = currentWorkspaceId
  const instance = activeInstance
  if (!workspaceId || !instance || instance.workspaceId !== workspaceId) return
  if (!instance.selectedAgentSessionId) {
    set(replyState, { workspaceId, loading: false, error: '请先选择来源 Agent。' })
    return
  }
  if (read(busyState) !== null) return
  const runAt = activeRun
  const token = contextToken
  set(busyState, { kind: 'read', workspaceId })
  set(replyState, { workspaceId, loading: true })
  void readReplyInternal(workspaceId, instance.selectedAgentSessionId, true, (result) => {
    set(replyState, {
      workspaceId,
      loading: false,
      result,
      ...(result.ok
        ? result.messages.length === 0
          ? { error: '未读取到 Agent 回复。' }
          : {}
        : { error: result.message ?? '获取回复失败。' })
    })
  })
    .catch((err) => {
      if (runAt === activeRun && token === contextToken && currentWorkspaceId === workspaceId) {
        set(replyState, { workspaceId, loading: false, error: errorText(err) })
      }
    })
    .finally(() => set(busyState, null))
}

function confirmAndExecute(): void {
  const confirm = read(confirmState)
  if (!confirm) return
  if (currentWorkspaceId !== confirm.workspaceId || activeInstance?.workspaceId !== confirm.workspaceId) {
    set(confirmState, null)
    set(dispatchFeedback, {
      workspaceId: currentWorkspaceId ?? confirm.workspaceId,
      kind: confirm.kind,
      tone: 'danger',
      title: '确认已失效',
      message: '当前工作区已切换，原确认已失效，请重新发起操作。'
    })
    return
  }
  if (read(busyState) !== null) return
  set(confirmState, null)
  if (confirm.kind === 'send') {
    executeSend(confirm.workspaceId, confirm.agentSessionId, confirm.text)
  } else {
    executeLaunch(confirm.workspaceId, confirm.agentId, confirm.text)
  }
}

function cancelConfirm(): void {
  set(confirmState, null)
}

function matchAgentSessionFromPaneKey(scope: ScopeResult, paneKey: string): string | null {
  const chatAgents = (scope.cliAgents ?? []).filter((agent) => normalizeAgentKind(agent.kind) === 'chat')
  if (!paneKey) return null
  const exact = chatAgents.find((agent) => agent.paneKey && agent.paneKey === paneKey)
  if (exact) return exact.orcaSessionId
  const structured = /^structured-agent-session-([^:]+)(?::|$)/.exec(paneKey)
  if (structured) {
    const hit = chatAgents.find((agent) => agent.orcaSessionId === structured[1])
    if (hit) return hit.orcaSessionId
  }
  const contained = chatAgents.find((agent) => agent.orcaSessionId && paneKey.includes(agent.orcaSessionId))
  return contained?.orcaSessionId ?? null
}

function handleAgentStatusEvent(payload: unknown): void {
  const workspaceId = currentWorkspaceId
  if (!workspaceId || !activeInstance || activeInstance.workspaceId !== workspaceId) return
  const record = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
  const scope = read(scopeState)
  if (!scope || scope.workspaceId !== workspaceId || !scope.result) return
  const eventWorkspaceListId = typeof record.workspaceListId === 'string' ? record.workspaceListId : undefined
  const eventWorkspaceId = typeof record.workspaceId === 'string' ? record.workspaceId : undefined
  const mapping = scope.result.mapping
  const aliases = new Set<string>([workspaceId])
  if (mapping?.cliWorktreeId) aliases.add(mapping.cliWorktreeId)
  if (mapping?.cliIdentityKey) aliases.add(`identity:${mapping.cliIdentityKey}`)
  if (mapping?.cliInstanceId) aliases.add(`identity:wt2:local:${mapping.cliInstanceId}`)
  const matches =
    (typeof eventWorkspaceListId === 'string' && aliases.has(eventWorkspaceListId)) ||
    (typeof eventWorkspaceId === 'string' && aliases.has(eventWorkspaceId))
  if (!matches) return
  const state = typeof record.state === 'string' ? record.state : ''
  if (!state) return
  const mainAgent =
    record.mainAgent && typeof record.mainAgent === 'object' ? (record.mainAgent as Record<string, unknown>) : null
  const outcome = typeof mainAgent?.outcome === 'string' ? mainAgent.outcome : undefined
  const paneKey = typeof record.paneKey === 'string' ? record.paneKey : ''
  const agentSessionId = matchAgentSessionFromPaneKey(scope.result, paneKey)
  if (!agentSessionId) return
  const key = `${workspaceId}|${agentSessionId}`
  const signature = `${state}|${outcome ?? ''}`
  if (agentEventSignatures.get(key) === signature) return
  agentEventSignatures.set(key, signature)
  const nextValue = { state, ...(outcome ? { outcome } : {}) }
  update(agentLiveStatus, (prev) => {
    const existing = prev[key]
    if (existing && existing.state === nextValue.state && existing.outcome === nextValue.outcome) return prev
    return { ...prev, [key]: nextValue }
  })
}

export function setup(ctx: PanelContext): (() => void) | void {
  const myRun = ++runCounter
  activeRun = myRun
  contextToken++
  currentWorkspaceId = null
  activeInstance = null
  scopeSeq = 0
  contextRequestSeq = 0
  writeChain = Promise.resolve()
  contextRequestInFlight = false
  pendingContextRefresh = false
  pendingContextHint = null
  backfillRevision = 0
  backfillRevisionWorkspaceId = null
  agentEventSignatures.clear()
  clearReplyExtractTimer()
  lastExtractedReplyText = ''
  lastExtractedReplyWorkspace = null
  set(newAgentOpen, false)
  set(manualFileOpen, false)
  set(workspaceState, { phase: 'loading', context: null })
  set(instanceState, null)
  set(scopeState, null)
  set(installedState, null)
  set(replyState, null)
  set(filesState, null)
  set(agentLiveStatus, {})
  set(activeMode, 'collect')
  set(replySourceState, null)
  set(scopeRefreshing, null)
  clearTargetRefreshTimer()
  panelVisibleProbe = () => read(ctx.visible)
  set(backfillState, null)
  set(dispatchFeedback, null)
  set(confirmState, null)
  set(pendingOutside, null)
  set(busyState, null)
  set(migrationState, null)

  ctx.subscriptions.push(
    on('workspace.changed', (payload) => {
      if (myRun !== activeRun) return
      const rawContext =
        payload && typeof payload === 'object' && 'context' in payload
          ? (payload as { context?: unknown }).context
          : undefined
      requestWorkspaceContext(myRun, { fromEvent: true, hint: contextMetaKey(rawContext) })
    })
  )
  ctx.subscriptions.push(
    on('agent.status.changed', (payload) => {
      if (myRun !== activeRun) return
      handleAgentStatusEvent(payload)
    })
  )
  requestWorkspaceContext(myRun, { initial: true })
  void plugin
    .request('bridge.migration.status')
    .then((status) => {
      if (myRun !== activeRun) return
      set(migrationState, status)
    })
    .catch(() => undefined)
  const timer = setInterval(() => {
    if (myRun === activeRun) autoRefreshTargets()
  }, TARGET_REFRESH_INTERVAL_MS)
  targetRefreshTimer = timer
  return () => {
    clearInterval(timer)
    if (targetRefreshTimer === timer) targetRefreshTimer = null
    if (myRun === activeRun) panelVisibleProbe = null
  }
}

function LoadingView({ label }: { label: string }) {
  return (
    <Box height="100%" padding="md">
      <Spinner label={label} />
    </Box>
  )
}

function dispatchStatusLabel(status: string): string {
  switch (status) {
    case 'accepted':
      return '已接受'
    case 'queued':
      return '已排队'
    case 'launched':
      return '已创建'
    case 'failed':
      return '失败'
    case 'unknown':
      return '未知'
    default:
      return status
  }
}

function backfillStatusLabel(status: string): string {
  switch (status) {
    case 'success':
      return '全部成功'
    case 'partial':
      return '部分成功'
    case 'failed':
      return '失败'
    case 'blocked':
      return '已阻止（未写入）'
    case 'interrupted':
      return '已中断'
    default:
      return status
  }
}

function candidateFromAttachment(attachment: SelectedAttachment): FileCandidate {
  const kind = attachment.fileType
  const previewable = kind === 'markdown' || kind === 'json' || kind === 'text' || kind === 'code' || kind === 'log'
  const extMatch = /\.[^./\\]+$/.exec(attachment.name)
  return {
    path: attachment.path,
    realPath: attachment.realPath,
    name: attachment.name,
    exists: true,
    kind,
    ext: extMatch ? extMatch[0].toLowerCase() : '',
    size: attachment.size,
    mtimeMs: attachment.mtimeMs,
    isDirectory: false,
    isRegularFile: true,
    symlink: false,
    previewable,
    uploadable: true,
    outsideWorkspace: attachment.outsideWorkspace,
    requiresConfirmation: attachment.outsideWorkspace,
    source: attachment.source === 'manual' ? 'manual' : 'auto'
  }
}

function WorkspaceInstanceView({
  context,
  workspaceId
}: {
  context: WorkspaceContext
  workspaceId: string
}) {
  const wsState = read(workspaceState)
  const iv = read(instanceState)
  const sv = read(scopeState)
  const rv = read(replyState)
  const fv = read(filesState)
  const bv = read(backfillState)
  const pending = read(pendingOutside)
  const busy = read(busyState)
  const migration = read(migrationState)
  const liveStatus = read(agentLiveStatus)
  const replySource = read(replySourceState)
  const refreshing = read(scopeRefreshing)
  const targetsRefreshing = Boolean(refreshing && refreshing.workspaceId === workspaceId)

  const instance = iv && iv.workspaceId === workspaceId ? iv.instance : null
  const scopeLoading = Boolean(sv && sv.workspaceId === workspaceId && sv.phase === 'loading')
  const scopeError = sv && sv.workspaceId === workspaceId && sv.phase === 'error' ? sv.error ?? '未知错误' : null
  const scopeReady = Boolean(
    sv && sv.workspaceId === workspaceId && sv.phase === 'ready' && sv.result?.ok === true && sv.result.workspaceId === workspaceId
  )
  const scopeResult = scopeReady ? sv!.result! : undefined
  const scopeFailedMessage =
    sv && sv.workspaceId === workspaceId && sv.phase === 'ready' && sv.result && !sv.result.ok
      ? sv.error ?? sv.result.message ?? '未知错误'
      : null
  const tabs = scopeResult?.chatgptTabs ?? []
  const hostAgents = scopeResult?.hostAgents ?? []
  const cliAgents = scopeResult?.cliAgents ?? []
  const chatAgents = cliAgents.filter((agent) => normalizeAgentKind(agent.kind) === 'chat')

  const selTab = instance?.selectedChatGpt ?? null
  const selectedTabMatch =
    scopeResult && selTab ? tabs.find((tab) => tab.browserPageId === selTab.browserPageId && tab.url === selTab.url) : undefined
  const tabInvalid = Boolean(scopeResult && selTab && !selectedTabMatch)
  const tabValue = selTab && (!scopeResult || selectedTabMatch) ? selTab.browserPageId : ''
  const tabPlaceholder = !scopeResult
    ? scopeLoading
      ? '读取中…'
      : '暂时无法读取'
    : tabs.length === 0
      ? '当前工作区没有 ChatGPT 对话'
      : tabInvalid
        ? '请重新选择目标对话'
        : selTab
          ? undefined
          : tabs.length > 1
            ? '请选择目标 GPT 对话'
            : '自动选择中…'

  const selAgentId = instance?.selectedAgentSessionId ?? null
  const selectedAgentMatch =
    scopeResult && selAgentId ? chatAgents.find((agent) => agent.orcaSessionId === selAgentId) : undefined
  const agentInvalid = Boolean(scopeResult && selAgentId && !selectedAgentMatch)
  const agentValue = selAgentId && (!scopeResult || selectedAgentMatch) ? selAgentId : ''
  const agentPlaceholder = !scopeResult
    ? scopeLoading
      ? '读取中…'
      : '暂时无法读取'
    : chatAgents.length === 0
      ? '当前工作区没有可用 Agent'
      : agentInvalid
        ? '请重新选择 Agent'
        : selAgentId
          ? undefined
          : chatAgents.length > 1
            ? '请选择目标 Agent'
            : '自动选择中…'

  const tabOptions = tabs.map((tab, index) => ({
    value: tab.browserPageId,
    label: truncate(tab.title || `GPT 对话 ${index + 1}`, 36)
  }))
  const agentOptions = chatAgents.map((agent) => ({
    value: agent.orcaSessionId,
    label: truncate(agentOptionLabel(agent, workspaceId, liveStatus), 44)
  }))

  const filesView = fv && fv.workspaceId === workspaceId ? fv : null
  const filesLoading = filesView?.loading === true
  const candidates = filesView ? filesView.candidates : (instance?.attachments ?? []).map(candidateFromAttachment)
  const labelCounts = new Map<string, number>()
  for (const candidate of candidates) {
    const displayLabel = (candidate.label || candidate.name || candidate.path).trim()
    labelCounts.set(displayLabel, (labelCounts.get(displayLabel) ?? 0) + 1)
  }
  const replyView = rv && rv.workspaceId === workspaceId ? rv : null
  const backfillView = bv && bv.workspaceId === workspaceId ? bv : null
  const pendingView = pending && pending.workspaceId === workspaceId ? pending : null

  const attachedKeys = new Set((instance?.attachments ?? []).map((item) => pathKey(item.realPath)))
  const isBusy = busy !== null
  const busyHere = busy && busy.workspaceId === workspaceId
  const readLoading = Boolean(busyHere && busy?.kind === 'read')
  const backfillLoading = Boolean(busyHere && busy?.kind === 'backfill')
  const selectedAgentLive = selectedAgentMatch
    ? liveStatus[`${workspaceId}|${selectedAgentMatch.orcaSessionId}`]
    : undefined
  const selectedAgentState = selectedAgentMatch ? selectedAgentLive?.state ?? selectedAgentMatch.state : ''
  const selectedAgentOutcome = selectedAgentLive?.outcome
  const replyText = instance?.replyDraft ?? ''
  const replySourceView = replySource && replySource.workspaceId === workspaceId ? replySource : null
  const replySourceMismatch = Boolean(replySourceView && selAgentId && replySourceView.agentSessionId !== selAgentId)
  const freshBackfillResult =
    backfillView?.result && backfillView.revision === backfillRevision ? backfillView.result : null
  const workspaceName = context.displayName || '(未命名工作区)'
  const projectName = scopeResult?.workspace?.project?.trim() ?? ''
  const showProject = projectName.length > 0 && projectName.toLowerCase() !== workspaceName.trim().toLowerCase()
  const showDiagnostics = Boolean(
    wsState.error ||
      iv?.error ||
      scopeError ||
      scopeFailedMessage ||
      (scopeResult?.mismatches?.length ?? 0) > 0 ||
      scopeResult?.tabsError ||
      scopeResult?.hostAgentsError ||
      scopeResult?.cliAgentsError ||
      (migration && (migration.errors.length > 0 || migration.invalid > 0))
  )

  const eligibleCandidates = candidates.filter(isSelectableCandidate)
  const selectedEligibleCount = eligibleCandidates.filter((candidate) => attachedKeys.has(candidateKey(candidate))).length
  const allSelectableSelected = eligibleCandidates.length > 0 && selectedEligibleCount === eligibleCandidates.length
  const partlySelected = selectedEligibleCount > 0 && selectedEligibleCount < eligibleCandidates.length
  const selectAllDescription =
    eligibleCandidates.length === 0
      ? candidates.length > 0
        ? '没有可添加的文件'
        : undefined
      : partlySelected
        ? `已选 ${selectedEligibleCount} / ${eligibleCandidates.length} 个`
        : undefined

  const candidateDetailsText = candidates
    .map((candidate) => {
      const displayName = (candidate.label || candidate.name || candidate.path).trim()
      const status = !candidate.exists
        ? candidate.kind === 'blocked'
          ? '路径不可用'
          : `文件不存在或无法访问${candidate.reason ? ` (${candidate.reason})` : ''}`
        : !isSelectableCandidate(candidate)
          ? candidate.isDirectory
            ? '目录'
            : candidate.reason ?? '不可上传'
          : attachedKeys.has(candidateKey(candidate))
            ? '已勾选'
            : '可添加'
      return [
        `${displayName}${candidate.label && candidate.label !== candidate.name ? `（文件：${candidate.name}）` : ''}`,
        `  路径：${candidate.realPath ?? candidate.path}`,
        `  状态：${status} · ${formatBytes(candidate.size)}${candidate.outsideWorkspace ? ' · 工作区外' : ''}`
      ].join('\n')
    })
    .join('\n')

  const diagnostics = scopeResult
    ? {
        mapping: scopeResult.mapping,
        durationMs: scopeResult.durationMs,
        tabs: (scopeResult.tabs ?? []).map((tab) => ({
          browserPageId: tab.browserPageId,
          title: tab.title,
          url: tab.url,
          worktreeId: tab.worktreeId ?? null
        })),
        hostAgents: hostAgents.map((agent) => ({
          sessionId: agent.sessionId ?? null,
          kind: agent.kind,
          agent: agent.agent,
          state: agent.state,
          terminalId: agent.terminalId
        })),
        cliAgents: cliAgents.map((agent) => ({
          orcaSessionId: agent.orcaSessionId,
          kind: agent.kind,
          agent: agent.agent,
          state: agent.state,
          live: liveStatus[`${workspaceId}|${agent.orcaSessionId}`] ?? null,
          worktreeId: agent.worktreeId ?? null
        })),
        mismatches: scopeResult.mismatches ?? [],
        agentSessionIdNote: scopeResult.agentSessionIdNote ?? null,
        tabsError: scopeResult.tabsError ?? null,
        hostAgentsError: scopeResult.hostAgentsError ?? null,
        cliAgentsError: scopeResult.cliAgentsError ?? null,
        backfillRevision,
        migration
      }
    : null

  return (
    <Box direction="column" height="100%">
      <Box direction="column" gap="sm" paddingX="md" paddingY="sm" shrink={false}>
        <Stack gap="none">
          <Text tone="accent" weight="semibold">
            {workspaceName}
          </Text>
          {showProject ? (
            <Text muted size="xs">
              {projectName}
            </Text>
          ) : null}
        </Stack>

        {wsState.error ? (
          <Callout tone="warning" title="工作区信息更新失败">
            {wsState.error}
          </Callout>
        ) : null}

        {iv && iv.workspaceId === workspaceId && iv.phase === 'error' ? (
          <Callout tone="danger" title="读取实例失败">
            {iv.error ?? '未知错误'}
          </Callout>
        ) : null}

        {iv && iv.workspaceId === workspaceId && iv.phase === 'ready' && !instance ? (
          <Stack gap="sm">
            <Text>当前工作区尚未创建实例。</Text>
            {iv.error ? (
              <Callout tone="danger" title="创建失败">
                {iv.error}
              </Callout>
            ) : null}
            <Button onPress={() => void createInstance()} disabled={Boolean(iv.creating) || isBusy}>
              创建实例
            </Button>
          </Stack>
        ) : null}

        {instance ? (
          <Stack gap="xs">
            <Text size="sm" weight="semibold" muted>
              获取
            </Text>
            <Row gap="xs" align="end">
              <Box grow>
                <Select
                  label="来源 Agent"
                  value={agentValue}
                  {...(agentPlaceholder ? { placeholder: agentPlaceholder } : {})}
                  options={agentOptions}
                  disabled={!scopeResult || isBusy}
                  onChange={(value) => selectAgent(value)}
                />
              </Box>
              <IconButton
                icon="refresh"
                label="刷新 Agent 列表"
                tooltip="刷新 Agent 列表"
                variant="ghost"
                size="sm"
                disabled={!scopeResult || isBusy || targetsRefreshing}
                onPress={() => refreshTargetsNow('manual')}
              />
            </Row>
            {agentInvalid && selAgentId ? (
              <Callout tone="warning" title="来源已失效">
                已选来源 Agent 已失效，请重新选择。
              </Callout>
            ) : null}
            <Button
              variant="outline"
              icon={readLoading ? 'refresh' : 'download'}
              {...(readLoading ? { tooltip: '正在获取回复及文件…' } : {})}
              onPress={fetchReplyAndFiles}
              disabled={isBusy || !selectedAgentMatch}
            >
              获取回复及文件
            </Button>
            {replyView?.error ? (
              <Callout tone="danger" title="获取回复失败">
                {replyView.error}
              </Callout>
            ) : null}
            {replyView?.result?.ok && replyView.result.state === 'working' ? (
              <Text muted size="xs">
                Agent 仍在执行，当前回复可能不完整。
              </Text>
            ) : null}
          </Stack>
        ) : null}
      </Box>

      {instance ? (
        <>
          <Separator />
          <Box grow scroll="y" paddingX="md" paddingY="sm" minHeight={0}>
            <Stack gap="sm">
              <Text size="sm" weight="semibold" muted>
                内容编辑
              </Text>
              <Textarea
                label="回复内容"
                placeholder="Agent 回复"
                value={replyText}
                rows={8}
                onChange={(value) => updateDraft('replyDraft', value)}
              />
              {replySourceMismatch && replySourceView ? (
                <Callout tone="warning" title="回复来源与当前 Agent 不同">
                  {`文本框中的回复来自 ${replySourceView.agentLabel}，不是当前选择的来源 Agent。请确认是否需要重新获取回复。`}
                </Callout>
              ) : null}

              <Row justify="between" align="center" gap="xs" wrap>
                <Text size="sm" weight="medium">
                  关联文件
                </Text>
                <Button
                  variant="ghost"
                  size="sm"
                  onPress={() => set(manualFileOpen, !read(manualFileOpen))}
                  disabled={isBusy || filesLoading}
                >
                  ＋ 添加文件
                </Button>
              </Row>
              {read(manualFileOpen) ? (
                <Stack gap="xs">
                  <Textarea
                    label="文件路径"
                    placeholder="输入文件完整路径"
                    value={read(manualFilePathInput)}
                    rows={2}
                    onChange={(value) => set(manualFilePathInput, value)}
                  />
                  <Row gap="xs">
                    <Button
                      variant="outline"
                      onPress={addManualFile}
                      disabled={isBusy || filesLoading || read(manualFilePathInput).trim().length === 0}
                    >
                      添加
                    </Button>
                  </Row>
                </Stack>
              ) : null}
              {filesView?.error ? (
                <Callout tone="danger" title="文件处理失败">
                  {filesView.error}
                </Callout>
              ) : null}
              {filesView?.message && !filesView.error ? (
                <Text muted size="xs">
                  {filesView.message}
                </Text>
              ) : null}
              {filesLoading ? (
                <Text muted size="xs">
                  正在识别文件…
                </Text>
              ) : null}
              {pendingView ? (
                <Stack gap="xs">
                  <Callout tone="warning" title="需要确认">
                    {`${pendingView.message}${pendingView.items.map((item) => item.path).join('、')}`}
                  </Callout>
                  <Row gap="xs">
                    <Button tone="warning" onPress={confirmOutsidePaths} disabled={isBusy}>
                      确认添加
                    </Button>
                    <Button variant="outline" onPress={() => set(pendingOutside, null)} disabled={isBusy}>
                      取消
                    </Button>
                  </Row>
                </Stack>
              ) : null}
              {candidates.length > 0 ? (
                <Stack gap="xs">
                  <Checkbox
                    label={`全选（共 ${candidates.length} 个文件）`}
                    {...(selectAllDescription ? { description: selectAllDescription } : {})}
                    checked={allSelectableSelected}
                    disabled={isBusy || filesLoading || eligibleCandidates.length === 0}
                    onChange={toggleAllCandidates}
                  />
                  {candidates.map((candidate) => {
                    const key = candidateKey(candidate)
                    const selected = attachedKeys.has(key)
                    const canSelect = isSelectableCandidate(candidate)
                    const displayName = (candidate.label || candidate.name || candidate.path).trim()
                    const duplicate = (labelCounts.get(displayName) ?? 0) > 1
                    const descriptionParts: string[] = []
                    if (!candidate.exists) {
                      descriptionParts.push(candidate.kind === 'blocked' ? '路径不可用，不能添加' : '文件不存在或无法访问')
                    } else if (!canSelect) {
                      descriptionParts.push(candidate.isDirectory ? '目录，不可添加' : candidate.reason ?? '无法添加')
                    } else if (candidate.outsideWorkspace) {
                      descriptionParts.push(selected ? '工作区外已确认' : '工作区外，选择后需确认')
                    }
                    if (duplicate) descriptionParts.push(parentDirectory(candidate.realPath ?? candidate.path))
                    const previewable = candidate.previewable || (candidate.kind === 'other' && candidate.exists)
                    return (
                      <Row justify="between" align="center" gap="xs" wrap key={key}>
                        <Checkbox
                          label={displayName}
                          {...(descriptionParts.length > 0 ? { description: descriptionParts.join(' · ') } : {})}
                          checked={selected}
                          disabled={isBusy || filesLoading || (!selected && !canSelect)}
                          onChange={() => toggleCandidate(candidate)}
                        />
                        {selected && previewable ? (
                          <Button
                            variant="ghost"
                            size="xs"
                            onPress={() => previewCandidate(candidate)}
                            disabled={isBusy || filesLoading}
                          >
                            预览
                          </Button>
                        ) : null}
                      </Row>
                    )
                  })}
                  <Collapsible title="文件详情">
                    <CodeView code={candidateDetailsText.slice(0, 6000)} language="text" wrap maxHeight="sm" />
                  </Collapsible>
                </Stack>
              ) : !filesLoading && !filesView?.error ? (
                <Text muted size="xs">
                  暂无关联文件。
                </Text>
              ) : null}
              {filesView?.preview ? (
                <Box background="muted" radius="md" padding="sm">
                  <Stack gap="xs">
                    <Text size="sm" weight="medium">
                      {`预览：${
                        filesView.preview.result.status === 'ok'
                          ? filesView.preview.result.file.name
                          : filesView.preview.path.split(/[\\/]/).pop() || '文件'
                      }`}
                    </Text>
                    {filesView.preview.result.status === 'ok' ? (
                      <Stack gap="sm">
                        <Text muted size="xs">
                          {`${fileKindLabel(filesView.preview.result.file.kind)} · ${formatBytes(filesView.preview.result.file.size)}${
                            filesView.preview.result.truncated ? ' · 已截断显示' : ''
                          }`}
                        </Text>
                        {filesView.preview.result.previewKind === 'markdown' ? (
                          <Markdown content={filesView.preview.result.content} />
                        ) : filesView.preview.result.previewKind === 'json' ? (
                          <CodeView
                            code={(() => {
                              try {
                                const preview = filesView.preview!.result
                                return JSON.stringify(JSON.parse(preview.status === 'ok' ? preview.content : ''), null, 2)
                              } catch {
                                const preview = filesView.preview!.result
                                return preview.status === 'ok' ? preview.content : ''
                              }
                            })()}
                            language="json"
                            lineNumbers
                            maxHeight="md"
                          />
                        ) : (
                          <CodeView
                            code={filesView.preview.result.content}
                            language={filesView.preview.result.previewKind === 'code' ? 'typescript' : 'text'}
                            lineNumbers
                            wrap
                            maxHeight="md"
                          />
                        )}
                      </Stack>
                    ) : filesView.preview.result.status === 'confirmation_required' ? (
                      <Callout tone="warning" title="需要确认">
                        {filesView.preview.result.message}
                      </Callout>
                    ) : (
                      <Callout tone="danger" title="无法预览">
                        {filesView.preview.result.message}
                      </Callout>
                    )}
                  </Stack>
                </Box>
              ) : null}

              {showDiagnostics ? (
                <Collapsible title="诊断详情" description="技术信息与状态">
                  <Stack gap="sm">
                    <Text muted size="xs">
                      回填不会点击发送按钮；输入框已有草稿或附件时会停止操作。
                    </Text>
                    <KeyValue
                      items={[
                        { label: 'workspaceId', value: workspaceId, code: true },
                        { label: '分支', value: context.branch || '(无)' },
                        { label: '终端数量', value: context.terminals.length },
                        { label: '实例创建时间', value: new Date(instance.createdAt).toLocaleString() },
                        { label: '模式', value: instance.mode === 'dispatch' ? '发送任务' : '返回结果' },
                        {
                          label: 'ChatGPT pageId',
                          value: selTab?.browserPageId ?? '(未选择)',
                          code: true
                        },
                        { label: 'ChatGPT URL', value: selTab?.url ?? '(未选择)', code: true },
                        { label: 'Agent 会话 ID', value: selAgentId ?? '(未选择)', code: true },
                        { label: 'Host workspaceId', value: scopeResult?.mapping?.hostWorkspaceId ?? '(未读取)', code: true },
                        { label: '工作区 path', value: scopeResult?.mapping?.workspacePath ?? '(未读取)', code: true },
                        { label: 'CLI selector', value: scopeResult?.mapping?.cliSelector ?? '(未读取)', code: true },
                        { label: 'CLI worktreeId', value: scopeResult?.mapping?.cliWorktreeId ?? '(未读取)', code: true },
                        { label: 'scope 耗时', value: scopeResult ? `${scopeResult.durationMs} ms` : '(未读取)' },
                        { label: 'ChatGPT 对话数', value: tabs.length },
                        { label: 'CLI agents（Chat）', value: chatAgents.length },
                        { label: '选中 Agent 完整标题', value: selectedAgentMatch?.title || '(无)' },
                        { label: '目标 GPT 完整标题', value: selectedTabMatch?.title || '(无)' },
                        {
                          label: '选中 Agent 状态',
                          value: selectedAgentMatch
                            ? `${agentDisplayStatus(selectedAgentState, selectedAgentOutcome)}${
                                selectedAgentOutcome ? `（${selectedAgentOutcome}）` : ''
                              }`
                            : '(未选择)'
                        }
                      ]}
                    />
                    {instance.lastDispatch ? (
                      <KeyValue
                        label="最近发送记录"
                        items={[
                          {
                            label: '类型',
                            value: instance.lastDispatch.kind === 'send' ? '发送到已有 Agent' : '创建新 Agent'
                          },
                          { label: '状态', value: dispatchStatusLabel(instance.lastDispatch.status) },
                          { label: 'Orca 会话 ID', value: instance.lastDispatch.agentSessionId ?? '(无)', code: true },
                          { label: '请求 ID', value: instance.lastDispatch.requestId ?? '(无)', code: true },
                          { label: 'operationId', value: instance.lastDispatch.operationId ?? '(无)', code: true },
                          { label: 'delivery', value: instance.lastDispatch.delivery ?? '(无)' },
                          { label: '时间', value: new Date(instance.lastDispatch.sentAt).toLocaleString() },
                          { label: '消息', value: instance.lastDispatch.message }
                        ]}
                      />
                    ) : null}
                    {scopeResult?.agentSessionIdNote ? (
                      <Callout tone="neutral" title="Agent 会话 ID 说明">
                        {scopeResult.agentSessionIdNote}
                      </Callout>
                    ) : null}
                    {(scopeResult?.mismatches?.length ?? 0) > 0 ? (
                      <Callout tone="warning" title="Host/CLI Agent 差异">
                        {(scopeResult?.mismatches ?? []).join('\n')}
                      </Callout>
                    ) : null}
                    {migration ? (
                      <Callout
                        tone={migration.errors.length > 0 ? 'warning' : 'neutral'}
                        title="旧版本实例迁移状态"
                      >
                        {`旧插件：${migration.legacyPluginKey}\n来源：${migration.legacySourcePath ?? '(未找到旧存储)'}\n已迁移：${migration.migrated}；已存在跳过：${migration.skippedExisting}；无效保留：${migration.invalid}\n${
                          migration.errors.length > 0 ? `说明：\n${migration.errors.join('\n')}` : '无错误'
                        }`}
                      </Callout>
                    ) : null}
                    {filesView && filesView.skipped.length > 0 ? (
                      <Collapsible title={`已跳过的目录项（${filesView.skipped.length}）`}>
                        <CodeView code={filesView.skipped.join('\n')} language="text" wrap maxHeight="sm" />
                      </Collapsible>
                    ) : null}
                    {diagnostics ? (
                      <CodeView
                        code={JSON.stringify(diagnostics, null, 2).slice(0, 6000)}
                        language="json"
                        wrap
                        maxHeight="md"
                        lineNumbers
                      />
                    ) : (
                      <Text muted size="xs">
                        尚未获取当前工作区的范围验证结果。
                      </Text>
                    )}
                  </Stack>
                </Collapsible>
              ) : null}
            </Stack>
          </Box>
          <Separator />
          <Box direction="column" gap="xs" paddingX="md" paddingY="sm" shrink={false}>
            <Text size="sm" weight="semibold" muted>
              回填
            </Text>
            <Row gap="xs" align="end">
              <Box grow>
                <Select
                  label="目标 GPT 对话"
                  value={tabValue}
                  {...(tabPlaceholder ? { placeholder: tabPlaceholder } : {})}
                  options={tabOptions}
                  disabled={!scopeResult || isBusy}
                  onChange={(value) => selectChatGpt(value)}
                />
              </Box>
              <IconButton
                icon="refresh"
                label="刷新 GPT 对话列表"
                tooltip="刷新 GPT 对话列表"
                variant="ghost"
                size="sm"
                disabled={!scopeResult || isBusy || targetsRefreshing}
                onPress={() => refreshTargetsNow('manual')}
              />
            </Row>
            {tabInvalid && selTab ? (
              <Callout tone="warning" title="目标已失效">
                原目标对话已失效，请重新选择。
              </Callout>
            ) : null}
            <Button
              variant="solid"
              tone="accent"
              icon={backfillLoading ? 'refresh' : 'upload'}
              {...(backfillLoading ? { tooltip: '正在回填到 GPT…' } : {})}
              onPress={requestBackfillConfirm}
              disabled={
                isBusy ||
                filesLoading ||
                !selTab ||
                tabInvalid ||
                replyText.trim().length === 0 ||
                instance.attachments.some((item) => item.outsideWorkspace && !item.confirmedOutside)
              }
            >
              {`回填到 GPT（${instance.attachments.length} 个附件）`}
            </Button>
            {backfillView?.error ? (
              <Callout tone="danger" title="回填失败">
                {backfillView.error}
              </Callout>
            ) : null}
            {!backfillView?.error && freshBackfillResult ? (
              <Callout
                tone={
                  freshBackfillResult.status === 'success'
                    ? 'success'
                    : freshBackfillResult.status === 'partial' ||
                        freshBackfillResult.status === 'interrupted'
                      ? 'warning'
                      : 'danger'
                }
                title={
                  freshBackfillResult.status === 'success'
                    ? '回填成功'
                    : `回填结果：${backfillStatusLabel(freshBackfillResult.status)}`
                }
              >
                {freshBackfillResult.status === 'success'
                  ? (() => {
                      const uploaded = freshBackfillResult.attachments.filter(
                        (item) => item.status === 'uploaded'
                      ).length
                      return uploaded > 0
                        ? `已回填正文和 ${uploaded} 个附件并验证，已清空当前交接内容；请在 ChatGPT 中手动发送。`
                        : '已回填正文并验证，已清空当前交接内容；请在 ChatGPT 中手动发送。'
                    })()
                  : excerpt(freshBackfillResult.message, 160)}
              </Callout>
            ) : null}
          </Box>
        </>
      ) : null}
    </Box>
  )
}

export default function Panel() {
  const ws = read(workspaceState)
  if (ws.phase === 'loading') return <LoadingView label="读取当前工作区…" />
  if (ws.phase === 'error') {
    return (
      <Box padding="md">
        <Callout tone="danger" title="读取当前工作区失败">
          {ws.error ?? '未知错误'}
        </Callout>
      </Box>
    )
  }
  const context = ws.context
  if (!context) {
    return (
      <Box padding="md">
        <EmptyState
          title="请先打开一个工作区"
          description="AI Bridge 按工作区启用协作实例，只展示当前激活工作区的实例。"
          icon="folder"
        />
      </Box>
    )
  }
  if (!context.workspaceId) {
    return (
      <Box padding="md">
        <Callout tone="warning" title="无法获取工作区唯一标识">
          workspace.readContext 未返回 workspaceId，拒绝按名称或路径推断实例归属。
        </Callout>
      </Box>
    )
  }
  return <WorkspaceInstanceView context={context} workspaceId={context.workspaceId} />
}

// Test hook: lets tests drive context transitions while a request is pending.
export const __test = { applyContext, refreshTargets, autoRefreshTargets, reconcileInstanceSelection }
