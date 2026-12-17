// Workspace context, host/CLI workspace identity mapping, and workspace-scoped browser/agent scope.
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  BrowserTabInfo,
  CliAgentInfo,
  HostAgentInfo,
  ScopeResult,
  SelectorMapping,
  WorkspaceContext,
  WorkspaceContextResult,
  WorkspaceEventInfo,
  WorkspaceListResult,
  WorkspaceSummary
} from '../protocol.ts'
import { cliErrorMessage, DEFAULT_CLI_TIMEOUT_MS, errorInfo, jsonSafe, parseCliJson, runOrca } from './cli.ts'
import { aiTabsFromTabs } from './platforms.ts'

let workspaceEventCount = 0
let workspaceSwitchCount = 0
let lastWorkspaceEventWorkspaceId: string | null | undefined = undefined
let lastWorkspaceEvent: { receivedAt: number; context: WorkspaceContext | null } | null = null

export function recordWorkspaceEvent(context: WorkspaceContext | null): void {
  workspaceEventCount++
  const nextId = context?.workspaceId ?? null
  if (lastWorkspaceEventWorkspaceId !== undefined && lastWorkspaceEventWorkspaceId !== nextId) {
    workspaceSwitchCount++
  } else if (lastWorkspaceEventWorkspaceId === undefined) {
    // First event is the subscriber's initial context, not a switch.
  }
  lastWorkspaceEventWorkspaceId = nextId
  lastWorkspaceEvent = { receivedAt: Date.now(), context }
}

export function workspaceChangeSeq(): number {
  return workspaceEventCount
}

export function workspaceSwitchSeq(): number {
  return workspaceSwitchCount
}

export function workspaceEventInfo(): WorkspaceEventInfo {
  return jsonSafe({
    count: workspaceEventCount,
    receivedAt: lastWorkspaceEvent?.receivedAt ?? null,
    workspaceId: lastWorkspaceEvent?.context?.workspaceId ?? null,
    lastContext: lastWorkspaceEvent?.context ?? null
  })
}

export function resetWorkspaceEventsForTest(): void {
  workspaceEventCount = 0
  workspaceSwitchCount = 0
  lastWorkspaceEventWorkspaceId = undefined
  lastWorkspaceEvent = null
}

export async function workspaceContext(orca: OrcaWorkerApi): Promise<WorkspaceContextResult> {
  const raw = await orca.host.call('workspace.readContext', {})
  if (!raw || typeof raw !== 'object') return { workspaceId: null, context: null }
  const record = raw as Record<string, unknown>
  const workspaceId = typeof record.workspaceId === 'string' ? record.workspaceId : null
  const terminals = Array.isArray(record.terminals)
    ? (record.terminals as Array<Record<string, unknown>>)
        .filter((term) => typeof term?.id === 'string')
        .map((term) => ({
          id: String(term.id),
          ...(typeof term.title === 'string' ? { title: term.title } : {})
        }))
    : []
  const context: WorkspaceContext = {
    ...(workspaceId ? { workspaceId } : {}),
    branch: typeof record.branch === 'string' ? record.branch : '',
    displayName: typeof record.displayName === 'string' ? record.displayName : '',
    terminals
  }
  return jsonSafe({ workspaceId, context })
}

export async function workspaceListResult(orca: OrcaWorkerApi): Promise<WorkspaceListResult> {
  const raw = await orca.host.call('workspace.list', {})
  const record = raw && typeof raw === 'object' ? (raw as { workspaces?: unknown; truncated?: unknown }) : {}
  const rows = Array.isArray(record.workspaces) ? record.workspaces : []
  const workspaces = rows.map(normalizeWorkspaceSummary).filter((row): row is WorkspaceSummary => row !== null)
  return jsonSafe({ workspaces, truncated: record.truncated === true })
}

export async function listWorkspaces(orca: OrcaWorkerApi): Promise<WorkspaceSummary[]> {
  return (await workspaceListResult(orca)).workspaces
}

export function normalizeWorkspaceSummary(raw: unknown): WorkspaceSummary | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  if (typeof record.id !== 'string' || typeof record.path !== 'string') return null
  return {
    id: record.id,
    kind: record.kind === 'folder' ? 'folder' : 'worktree',
    name: typeof record.name === 'string' ? record.name : '',
    project: typeof record.project === 'string' ? record.project : null,
    projectId: typeof record.projectId === 'string' ? record.projectId : null,
    path: record.path,
    branch: typeof record.branch === 'string' ? record.branch : null,
    hostId: typeof record.hostId === 'string' ? record.hostId : null
  }
}

export function normalizeWorkspaceRef(value: string): string {
  const unified = value.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '')
  return process.platform === 'win32' ? unified.toLowerCase() : unified
}

export function sameWorkspaceRef(a: string | undefined, b: string): boolean {
  if (!a) return false
  return normalizeWorkspaceRef(a) === normalizeWorkspaceRef(b)
}

export function normalizeTab(raw: unknown): BrowserTabInfo | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  if (typeof record.browserPageId !== 'string' || typeof record.url !== 'string') return null
  const tab: BrowserTabInfo = {
    browserPageId: record.browserPageId,
    url: record.url,
    title: typeof record.title === 'string' ? record.title : ''
  }
  if (typeof record.worktreeId === 'string') tab.worktreeId = record.worktreeId
  if (typeof record.active === 'boolean') tab.active = record.active
  if (typeof record.loaded === 'boolean') tab.loaded = record.loaded
  return tab
}

export function normalizeHostAgent(raw: unknown): HostAgentInfo | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  const state = record.state
  if (state !== 'working' && state !== 'blocked' && state !== 'waiting' && state !== 'done') return null
  const terminalId = typeof record.terminalId === 'string' ? record.terminalId : null
  return {
    terminalId,
    title: typeof record.title === 'string' ? record.title : null,
    agent: typeof record.agent === 'string' ? record.agent : null,
    state,
    stateStartedAt: typeof record.stateStartedAt === 'number' ? record.stateStartedAt : 0,
    sessionId: typeof record.sessionId === 'string' ? record.sessionId : null,
    task:
      record.task && typeof record.task === 'object' && typeof (record.task as { title?: unknown }).title === 'string'
        ? { title: String((record.task as { title: string }).title) }
        : null,
    kind: terminalId ? 'terminal' : 'chat'
  }
}

export function normalizeCliAgent(raw: unknown): CliAgentInfo | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  if (typeof record.orcaSessionId !== 'string' || record.orcaSessionId.length === 0) return null
  const info: CliAgentInfo = {
    orcaSessionId: record.orcaSessionId,
    kind: typeof record.kind === 'string' ? record.kind : '',
    agent: typeof record.agent === 'string' ? record.agent : '',
    state: typeof record.state === 'string' ? record.state : ''
  }
  if (typeof record.worktreeId === 'string') info.worktreeId = record.worktreeId
  if (typeof record.workspace === 'string') info.workspace = record.workspace
  if (typeof record.repo === 'string') info.repo = record.repo
  if (typeof record.hostId === 'string') info.hostId = record.hostId
  if (typeof record.paneKey === 'string') info.paneKey = record.paneKey
  if (typeof record.title === 'string') info.title = record.title
  if (typeof record.updatedAt === 'number') info.updatedAt = record.updatedAt
  return info
}

export function normalizeAgentKind(kind: string): string {
  const lower = kind.toLowerCase()
  if (lower === 'chat') return 'chat'
  if (lower.includes('terminal')) return 'terminal'
  return lower
}

type SelectorKind = 'identity' | 'id' | 'path'

export interface SelectorCandidate {
  kind: SelectorKind
  selector: string
}

export function selectorCandidates(workspace: WorkspaceSummary): SelectorCandidate[] {
  const candidates: SelectorCandidate[] = []
  if (workspace.kind === 'worktree') {
    candidates.push({
      kind: 'identity',
      selector: workspace.id.startsWith('identity:') ? workspace.id : `identity:${workspace.id}`
    })
  } else {
    candidates.push({ kind: 'id', selector: `id:${workspace.id}` })
  }
  candidates.push({ kind: 'path', selector: `path:${workspace.path}` })
  const seen = new Set<string>()
  return candidates.filter((candidate) => {
    const key = `${candidate.kind}|${candidate.selector}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export interface ResolvedWorkspaceMapping {
  workspace: WorkspaceSummary
  selectorKind: SelectorKind
  selector: string
  cliWorktreeId: string
  cliInstanceId?: string
  cliIdentityKey?: string
  selectorVerified: boolean
  attempts: string[]
}

export type MappingResult =
  | { ok: true; value: ResolvedWorkspaceMapping }
  | { ok: false; code: string; message: string; workspace?: WorkspaceSummary; attempts?: string[] }

interface CandidateVerification {
  selectorKind: SelectorKind
  selector: string
  cliWorktreeId: string
  cliInstanceId?: string
  cliIdentityKey?: string
}

async function verifyCandidate(
  workspace: WorkspaceSummary,
  candidate: SelectorCandidate,
  onCli?: (durationMs: number) => void
): Promise<{ ok: true; value: CandidateVerification } | { ok: false; reason: string }> {
  const showRun = await runOrca(['worktree', 'show', '--worktree', candidate.selector, '--json'], {
    timeoutMs: DEFAULT_CLI_TIMEOUT_MS,
    maxOutputChars: 64 * 1024
  })
  onCli?.(showRun.durationMs)
  const showParsed = parseCliJson(showRun.stdout)
  if (!showRun.ok || showParsed.parseError || showParsed.parsed?.ok === false) {
    return {
      ok: false,
      reason: `worktree show failed (${showRun.errorCode ?? (showParsed.parseError ? 'invalid_json' : `exit ${showRun.exitCode}`)}): ${cliErrorMessage(showParsed.parsed, showRun.stderr.trim() || showRun.errorMessage || showParsed.parseError || '')}`.trim()
    }
  }
  const showResult = showParsed.parsed?.result && typeof showParsed.parsed.result === 'object'
    ? (showParsed.parsed.result as Record<string, unknown>)
    : {}
  const worktree = showResult.worktree && typeof showResult.worktree === 'object'
    ? (showResult.worktree as Record<string, unknown>)
    : null
  const cliWorktreeId = worktree && typeof worktree.id === 'string' ? worktree.id : null
  if (!cliWorktreeId) return { ok: false, reason: 'worktree show returned no worktree id' }
  const identity = worktree?.identity && typeof worktree.identity === 'object'
    ? (worktree.identity as Record<string, unknown>)
    : null
  const identityKey = identity && typeof identity.key === 'string' ? identity.key : null
  const instanceId = worktree && typeof worktree.instanceId === 'string' ? worktree.instanceId : undefined
  const hostMatch =
    workspace.kind === 'worktree'
      ? identityKey !== null && workspace.id === `identity:${identityKey}`
      : cliWorktreeId === workspace.id
  if (!hostMatch) {
    return {
      ok: false,
      reason: `selector resolved to CLI worktree ${cliWorktreeId} (identity ${identityKey ?? 'none'}), not host workspace ${workspace.id}`
    }
  }
  return {
    ok: true,
    value: {
      selectorKind: candidate.kind,
      selector: candidate.selector,
      cliWorktreeId,
      ...(instanceId ? { cliInstanceId: instanceId } : {}),
      ...(identityKey ? { cliIdentityKey: identityKey } : {})
    }
  }
}

const scopeMappingCache = new Map<string, ResolvedWorkspaceMapping>()

export function resetScopeMappingCache(): void {
  scopeMappingCache.clear()
}

export async function resolveWorkspaceMapping(
  orca: OrcaWorkerApi,
  workspaceId: string,
  onCli?: (durationMs: number) => void
): Promise<MappingResult> {
  let workspaces: WorkspaceSummary[]
  try {
    workspaces = await listWorkspaces(orca)
  } catch (err) {
    const info = errorInfo(err)
    return { ok: false, code: info.code ?? 'workspace_list_failed', message: `workspace.list 失败：${info.message}` }
  }
  const workspace = workspaces.find((row) => row.id === workspaceId)
  if (!workspace) {
    return {
      ok: false,
      code: 'workspace_not_found',
      message: '工作区不在 workspace.list 的精确 ID 列表中，拒绝按名称或路径推断。'
    }
  }
  const attempts: string[] = []
  let lastError = ''
  for (const candidate of selectorCandidates(workspace)) {
    attempts.push(`${candidate.kind}:${candidate.selector}`)
    const check = await verifyCandidate(workspace, candidate, onCli)
    if (check.ok) {
      return {
        ok: true,
        value: {
          workspace,
          selectorKind: check.value.selectorKind,
          selector: check.value.selector,
          cliWorktreeId: check.value.cliWorktreeId,
          selectorVerified: true,
          attempts
        }
      }
    }
    lastError = check.reason
  }
  return {
    ok: false,
    code: 'selector_unverified',
    message: lastError || '未能验证当前工作区的 CLI 选择器。',
    workspace,
    attempts
  }
}

export interface CliTabsResult {
  ok: boolean
  tabs: BrowserTabInfo[]
  error?: string
}

export async function listCliTabs(
  mapping: ResolvedWorkspaceMapping,
  onCli?: (durationMs: number) => void
): Promise<CliTabsResult> {
  const run = await runOrca(['tab', 'list', '--worktree', mapping.selector, '--json'], {
    timeoutMs: DEFAULT_CLI_TIMEOUT_MS,
    maxOutputChars: 128 * 1024
  })
  onCli?.(run.durationMs)
  const { parsed, parseError } = parseCliJson(run.stdout)
  if (!run.ok || parseError || parsed?.ok === false) {
    return {
      ok: false,
      tabs: [],
      error: `tab list failed (${run.errorCode ?? (parseError ? 'invalid_json' : `exit ${run.exitCode}`)}): ${cliErrorMessage(parsed, run.stderr.trim() || run.errorMessage || parseError || '')}`.trim()
    }
  }
  const result = parsed?.result && typeof parsed.result === 'object' ? (parsed.result as Record<string, unknown>) : {}
  const rawTabs = Array.isArray(result.tabs) ? result.tabs : []
  const tabs = rawTabs.map(normalizeTab).filter((tab): tab is BrowserTabInfo => tab !== null)
  const outsideTabs = tabs.filter((tab) => !sameWorkspaceRef(tab.worktreeId, mapping.cliWorktreeId))
  if (outsideTabs.length > 0) {
    return {
      ok: false,
      tabs: [],
      error: `tab list returned ${outsideTabs.length} tab(s) without worktreeId matching CLI worktree ${mapping.cliWorktreeId}`
    }
  }
  return { ok: true, tabs }
}

export interface CliAgentsResult {
  ok: boolean
  agents: CliAgentInfo[]
  error?: string
}

export async function listCliAgents(mapping: ResolvedWorkspaceMapping): Promise<CliAgentsResult> {
  const run = await runOrca(['agent', 'list', '--worktree', mapping.selector, '--json'], {
    timeoutMs: DEFAULT_CLI_TIMEOUT_MS,
    maxOutputChars: 256 * 1024
  })
  const { parsed, parseError } = parseCliJson(run.stdout)
  if (!run.ok || parseError || parsed?.ok === false) {
    return {
      ok: false,
      agents: [],
      error: `agent list failed (${run.errorCode ?? (parseError ? 'invalid_json' : `exit ${run.exitCode}`)}): ${cliErrorMessage(parsed, run.stderr.trim() || run.errorMessage || parseError || '')}`.trim()
    }
  }
  const result = parsed?.result && typeof parsed.result === 'object' ? (parsed.result as Record<string, unknown>) : {}
  const rawAgents = Array.isArray(result.agents) ? result.agents : []
  const agents = rawAgents.map(normalizeCliAgent).filter((agent): agent is CliAgentInfo => agent !== null)
  const outside = agents.filter((agent) => !sameWorkspaceRef(agent.worktreeId, mapping.cliWorktreeId))
  if (outside.length > 0) {
    return {
      ok: false,
      agents: [],
      error: `agent list returned ${outside.length} agent(s) without worktreeId matching CLI worktree ${mapping.cliWorktreeId}`
    }
  }
  return { ok: true, agents }
}

export async function scopeTargets(
  orca: OrcaWorkerApi,
  input: { workspaceId?: unknown; light?: unknown } | undefined
): Promise<ScopeResult> {
  const startedAt = Date.now()
  const workspaceId = typeof input?.workspaceId === 'string' ? input.workspaceId.trim() : ''
  if (!workspaceId) {
    return jsonSafe({
      ok: false,
      code: 'invalid_params',
      message: 'workspaceId 不能为空。',
      workspaceId: '',
      durationMs: Date.now() - startedAt
    })
  }
  const light = input?.light === true
  let mapping: ResolvedWorkspaceMapping | null = light ? (scopeMappingCache.get(workspaceId) ?? null) : null
  if (!mapping) {
    const mapped = await resolveWorkspaceMapping(orca, workspaceId)
    if (!mapped.ok) {
      return jsonSafe({
        ok: false,
        code: mapped.code,
        message: mapped.message,
        workspaceId,
        durationMs: Date.now() - startedAt
      })
    }
    mapping = mapped.value
    scopeMappingCache.set(workspaceId, mapping)
  }
  let tabsResult = await listCliTabs(mapping)
  let agentsResult = await listCliAgents(mapping)
  if (
    light &&
    ((!tabsResult.ok && /worktreeId matching/.test(tabsResult.error ?? '')) ||
      (!agentsResult.ok && /worktreeId matching/.test(agentsResult.error ?? '')))
  ) {
    // Cached selector no longer matches the live worktree; drop it and re-resolve authoritatively.
    scopeMappingCache.delete(workspaceId)
    const refreshed = await resolveWorkspaceMapping(orca, workspaceId)
    if (refreshed.ok) {
      mapping = refreshed.value
      scopeMappingCache.set(workspaceId, mapping)
      tabsResult = await listCliTabs(mapping)
      agentsResult = await listCliAgents(mapping)
    }
  }

  let hostAgents: HostAgentInfo[] = []
  let hostAgentsError: string | undefined
  try {
    const raw = await orca.host.call('agents.list', { workspaceId: mapping.workspace.id })
    const rows = raw && typeof raw === 'object' && Array.isArray((raw as { agents?: unknown }).agents)
      ? ((raw as { agents: unknown[] }).agents)
      : []
    hostAgents = rows.map(normalizeHostAgent).filter((agent): agent is HostAgentInfo => agent !== null)
  } catch (err) {
    const info = errorInfo(err)
    hostAgentsError = `agents.list 失败：${info.message}`
  }

  const tabs = tabsResult.ok ? tabsResult.tabs : []
  const aiTabs = aiTabsFromTabs(tabs)
  const chatgptTabs = tabs.filter((tab) => /^https?:\/\/(chatgpt\.com|chat\.openai\.com)\//i.test(tab.url))
  const cliAgents = agentsResult.ok ? agentsResult.agents : []

  const mismatches: string[] = []
  if (!hostAgentsError && agentsResult.ok) {
    const hostTuples = hostAgents.map((agent) => `${agent.agent ?? ''}|${agent.kind}|${agent.state}`).sort()
    const cliTuples = cliAgents.map((agent) => `${agent.agent}|${normalizeAgentKind(agent.kind)}|${agent.state}`).sort()
    if (hostTuples.length !== cliTuples.length) {
      mismatches.push(`Host agents 数量(${hostTuples.length}) 与 CLI agents 数量(${cliTuples.length}) 不一致`)
    } else {
      for (let i = 0; i < hostTuples.length; i++) {
        if (hostTuples[i] !== cliTuples[i]) {
          mismatches.push(`Host/CLI agent 元数据不一致：Host=${hostTuples[i]} / CLI=${cliTuples[i]}`)
        }
      }
    }
  }
  const agentSessionIdNote =
    hostAgents.length > 0 && cliAgents.length > 0
      ? 'Host agents.list.sessionId 是 Agent 自身 conversation id；CLI orca agent list.orcaSessionId 是 Orca 会话 ID。本插件实例选择与后续操作使用 CLI orcaSessionId。'
      : undefined

  const selectorMapping: SelectorMapping = {
    hostWorkspaceId: mapping.workspace.id,
    workspaceKind: mapping.workspace.kind,
    workspacePath: mapping.workspace.path,
    cliSelectorKind: mapping.selectorKind,
    cliSelector: mapping.selector,
    cliWorktreeId: mapping.cliWorktreeId,
    ...(mapping.cliInstanceId ? { cliInstanceId: mapping.cliInstanceId } : {}),
    ...(mapping.cliIdentityKey ? { cliIdentityKey: mapping.cliIdentityKey } : {}),
    selectorVerified: mapping.selectorVerified,
    tabsWorktreeIdsVerified: tabsResult.ok,
    agentsWorktreeIdsVerified: agentsResult.ok,
    attempts: mapping.attempts
  }

  const result: ScopeResult = {
    ok: true,
    workspaceId,
    durationMs: Date.now() - startedAt,
    workspace: mapping.workspace,
    mapping: selectorMapping,
    tabs,
    aiTabs,
    chatgptTabs,
    hostAgents,
    cliAgents,
    mismatches,
    ...(agentSessionIdNote ? { agentSessionIdNote } : {})
  }
  if (!tabsResult.ok) result.tabsError = tabsResult.error ?? 'tab list failed'
  if (!agentsResult.ok) result.cliAgentsError = agentsResult.error ?? 'agent list failed'
  if (hostAgentsError) result.hostAgentsError = hostAgentsError
  return jsonSafe(result)
}

export interface ActiveWorkspaceCheck {
  ok: boolean
  code?: string
  message?: string
  context?: WorkspaceContext | null
}

export async function checkActiveWorkspace(orca: OrcaWorkerApi, workspaceId: string): Promise<ActiveWorkspaceCheck> {
  const current = await workspaceContext(orca)
  if (!current.context) {
    return { ok: false, code: 'no_active_workspace', message: '当前没有激活工作区。', context: null }
  }
  if (current.workspaceId !== workspaceId) {
    return {
      ok: false,
      code: 'workspace_context_mismatch',
      message: '当前激活工作区与请求绑定的工作区不一致，已停止操作。',
      context: current.context
    }
  }
  return { ok: true, context: current.context }
}
