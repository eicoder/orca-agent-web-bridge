// Agent discovery, launch, send, read and completion-status operations through the public Orca CLI.
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  AgentModelsResult,
  AgentReadResult,
  AgentStatusResult,
  BotChatInfo,
  BotInfo,
  CompletionInfo,
  DispatchRecord,
  InstalledAgent,
  InstalledAgentsResult,
  LaunchAgentResult,
  SelectedBotChat,
  SendAgentResult
} from '../protocol.ts'
import { cliErrorInfo, cliErrorMessage, errorInfo, jsonSafe, parseCliJson, runOrca } from './cli.ts'
import {
  botChatAgentState,
  extractReplyMessages,
  isBotChatBusy,
  normalizeSelectedBotChat
} from './bot-chat-model.ts'
import { verifyBotChatSelection } from './bot-chats.ts'
import { bareSessionId, validSessionId } from './chat-session.ts'
import { loadStoredInstance, saveInstancePatch } from './instances.ts'
import {
  checkActiveWorkspace,
  listCliAgents,
  normalizeAgentKind,
  resolveWorkspaceMapping,
  sameWorkspaceRef,
  type ResolvedWorkspaceMapping
} from './workspace.ts'

export { validSessionId }

export const MAX_SEND_TEXT_CHARS = 20000
const MAX_REPLY_MESSAGE_CHARS = 400000

interface AgentLookup {
  ok: true
  mapping: ResolvedWorkspaceMapping
  agent: NonNullable<Awaited<ReturnType<typeof listCliAgents>>['agents'][number]>
}

interface AgentLookupError {
  ok: false
  code: string
  message: string
}

async function lookupChatAgent(orca: OrcaWorkerApi, workspaceId: string, rawSessionId: unknown): Promise<AgentLookup | AgentLookupError> {
  const sessionId = validSessionId(rawSessionId)
  if (!sessionId) return { ok: false, code: 'invalid_params', message: 'agentSessionId 格式无效。' }
  const mapped = await resolveWorkspaceMapping(orca, workspaceId)
  if (!mapped.ok) return { ok: false, code: mapped.code, message: mapped.message }
  const agents = await listCliAgents(mapped.value)
  if (!agents.ok) return { ok: false, code: 'agent_list_failed', message: agents.error ?? 'agent list 失败。' }
  const agent = agents.agents.find((item) => bareSessionId(item.orcaSessionId) === sessionId)
  if (!agent) {
    return { ok: false, code: 'agent_not_in_workspace', message: '目标 Agent 不在当前工作区的 Agent 列表中。' }
  }
  if (normalizeAgentKind(agent.kind) !== 'chat') {
    return { ok: false, code: 'terminal_agent_unsupported', message: 'V0.1 仅支持 Chat Agent，暂不支持 Terminal Agent。' }
  }
  return { ok: true, mapping: mapped.value, agent }
}

type ChatTargetResolution =
  | {
      ok: true
      kind: 'workspace-agent'
      mapping: ResolvedWorkspaceMapping
      agent: NonNullable<Awaited<ReturnType<typeof listCliAgents>>['agents'][number]>
      sessionId: string
    }
  | {
      ok: true
      kind: 'bot-chat'
      bot: BotInfo
      chat: BotChatInfo
      selection: SelectedBotChat
      sessionId: string
    }
  | AgentLookupError

async function resolveChatTarget(
  orca: OrcaWorkerApi,
  workspaceId: string,
  rawSessionId: unknown,
  rawBotChat: unknown,
  action: 'read' | 'send'
): Promise<ChatTargetResolution> {
  const sessionId = validSessionId(rawSessionId)
  if (!sessionId) return { ok: false, code: 'invalid_params', message: 'agentSessionId 格式无效。' }
  if (rawBotChat !== undefined && rawBotChat !== null) {
    const selection = normalizeSelectedBotChat(rawBotChat)
    if (!selection) return { ok: false, code: 'invalid_params', message: 'botChat 格式无效。' }
    if (selection.sessionId !== sessionId) {
      return { ok: false, code: 'session_mismatch', message: 'Bot 聊天选择的会话 ID 与 agentSessionId 不一致。' }
    }
    const mapped = await resolveWorkspaceMapping(orca, workspaceId)
    if (!mapped.ok) return { ok: false, code: mapped.code, message: mapped.message }
    const verified = await verifyBotChatSelection(selection, action)
    if (!verified.ok) return verified
    return {
      ok: true,
      kind: 'bot-chat',
      bot: verified.bot,
      chat: verified.chat,
      selection: verified.selection,
      sessionId: verified.chat.id
    }
  }
  const lookup = await lookupChatAgent(orca, workspaceId, rawSessionId)
  if (!lookup.ok) return lookup
  return {
    ok: true,
    kind: 'workspace-agent',
    mapping: lookup.mapping,
    agent: lookup.agent,
    sessionId: bareSessionId(lookup.agent.orcaSessionId)
  }
}

function targetSourceFields(target: Extract<ChatTargetResolution, { ok: true }>) {
  return target.kind === 'bot-chat'
    ? {
        sourceKind: 'bot-chat' as const,
        botChat: target.selection,
        chatClosed: target.chat.closed,
        botPaused: target.bot.paused
      }
    : { sourceKind: 'workspace-agent' as const }
}

export async function installedAgents(
  orca: OrcaWorkerApi,
  input: { workspaceId?: unknown } | undefined
): Promise<InstalledAgentsResult> {
  const startedAt = Date.now()
  const workspaceId = typeof input?.workspaceId === 'string' ? input.workspaceId.trim() : ''
  if (!workspaceId) {
    return jsonSafe({ ok: false, workspaceId: '', agents: [], errorCode: 'invalid_params', message: 'workspaceId 不能为空。', durationMs: 0 })
  }
  const mapped = await resolveWorkspaceMapping(orca, workspaceId)
  if (!mapped.ok) {
    return jsonSafe({
      ok: false,
      workspaceId,
      agents: [],
      errorCode: mapped.code,
      message: mapped.message,
      durationMs: Date.now() - startedAt
    })
  }
  const run = await runOrca(['agent', 'installed', '--worktree', mapped.value.selector, '--json'], {
    timeoutMs: 15000,
    maxOutputChars: 64 * 1024
  })
  const { parsed, parseError } = parseCliJson(run.stdout)
  if (!run.ok || parseError || parsed?.ok === false) {
    return jsonSafe({
      ok: false,
      workspaceId,
      agents: [],
      errorCode: run.errorCode ?? (parseError ? 'invalid_json' : 'cli_failed'),
      message: cliErrorMessage(parsed, run.stderr.trim() || run.errorMessage || parseError || 'agent installed 失败'),
      durationMs: Date.now() - startedAt
    })
  }
  const result = parsed?.result && typeof parsed.result === 'object' ? (parsed.result as Record<string, unknown>) : {}
  const rows = Array.isArray(result.agents) ? result.agents : []
  const agents: InstalledAgent[] = rows
    .filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object' && typeof (row as { id?: unknown }).id === 'string')
    .map((row) => ({
      id: String(row.id),
      name: typeof row.name === 'string' ? row.name : String(row.id),
      default: row.default === true
    }))
  return jsonSafe({ ok: true, workspaceId, agents, durationMs: Date.now() - startedAt })
}

export async function listAgentModels(agentId: string): Promise<AgentModelsResult> {
  const id = agentId.trim()
  if (!id) return jsonSafe({ ok: false, agentId: '', models: [], message: 'agentId 不能为空。' })
  const run = await runOrca(['agent', 'models', '--agent', id, '--json'], {
    timeoutMs: 15000,
    maxOutputChars: 256 * 1024
  })
  const { parsed, parseError } = parseCliJson(run.stdout)
  if (!run.ok || parseError || parsed?.ok === false) {
    return jsonSafe({
      ok: false,
      agentId: id,
      models: [],
      message: cliErrorMessage(parsed, run.stderr.trim() || run.errorMessage || parseError || 'agent models 查询失败')
    })
  }
  const result = parsed?.result && typeof parsed.result === 'object' ? (parsed.result as Record<string, unknown>) : {}
  const rows = Array.isArray(result.models) ? result.models : []
  const models = rows
    .filter((r): r is Record<string, unknown> => Boolean(r) && typeof r === 'object' && typeof (r as { id?: unknown }).id === 'string')
    .map((r) => {
      const mid = String(r.id)
      const resolved = typeof r.resolvedModel === 'string' && r.resolvedModel && r.resolvedModel !== mid ? ` (${r.resolvedModel})` : ''
      const baseLabel = typeof r.label === 'string' && r.label ? r.label : mid
      return {
        id: mid,
        label: `${baseLabel}${resolved}`,
        ...(typeof r.resolvedModel === 'string' ? { provider: r.resolvedModel } : {})
      }
    })
  return jsonSafe({ ok: true, agentId: id, models })
}

function extractOperationId(parsed: Record<string, unknown> | null, text: string): string | undefined {
  const info = cliErrorInfo(parsed)
  const data = info.data
  if (data && typeof data.operationId === 'string' && data.operationId) return data.operationId
  if (info.code === 'agent_session_operation_unknown') {
    const match = /--retry-launch\s+(\S+)/.exec(info.message ?? '')
    if (match) return match[1]
  }
  const match = /--retry-launch\s+(\S+)/.exec(text)
  return match ? match[1] : undefined
}

function extractRetryRequestId(parsed: Record<string, unknown> | null, text: string): string | undefined {
  const info = cliErrorInfo(parsed)
  const data = info.data
  if (data && typeof data.orchestrationRequestId === 'string' && data.orchestrationRequestId) {
    return data.orchestrationRequestId
  }
  const match = /--retry-request\s+(\S+)/.exec(info.message ?? text)
  return match ? match[1] : undefined
}

export async function launchAgent(
  orca: OrcaWorkerApi,
  input:
    | {
        workspaceId?: unknown
        agentId?: unknown
        prompt?: unknown
        model?: unknown
        persistInstance?: boolean
        scopeMode?: 'active_ui' | 'bound_worktree'
      }
    | undefined
): Promise<LaunchAgentResult> {
  const workspaceId = typeof input?.workspaceId === 'string' ? input.workspaceId.trim() : ''
  const agentId = typeof input?.agentId === 'string' ? input.agentId.trim() : ''
  const prompt = typeof input?.prompt === 'string' ? input.prompt : ''
  const model = typeof input?.model === 'string' && input.model.trim() ? input.model.trim() : ''
  const persistInstance = input?.persistInstance !== false
  const scopeMode = input?.scopeMode === 'bound_worktree' ? 'bound_worktree' : 'active_ui'
  const existingInstance = workspaceId && persistInstance ? await loadStoredInstance(orca, workspaceId) : null
  const fail = (code: string, message: string, extra: Partial<LaunchAgentResult> = {}): LaunchAgentResult =>
    jsonSafe({
      workspaceId,
      status: 'failed',
      message,
      agentId,
      errorCode: code,
      instance: existingInstance,
      ...extra
    })

  if (!workspaceId) return fail('invalid_params', 'workspaceId 不能为空。')
  if (!agentId) return fail('invalid_params', 'agentId 不能为空。')
  if (prompt.trim().length === 0) return fail('invalid_params', '初始提示词不能为空。')
  if (prompt.length > MAX_SEND_TEXT_CHARS) {
    return fail('prompt_too_long', `初始提示词超过 ${MAX_SEND_TEXT_CHARS} 字符的 CLI 参数安全上限，未创建 Agent；草稿已保留，请拆分或缩短后再试。`)
  }
  if (scopeMode !== 'bound_worktree') {
    const active = await checkActiveWorkspace(orca, workspaceId)
    if (!active.ok) return fail(active.code ?? 'workspace_context_mismatch', active.message ?? '工作区上下文不一致。')
  }

  const installed = await installedAgents(orca, { workspaceId })
  if (!installed.ok) return fail(installed.errorCode ?? 'agent_installed_failed', installed.message ?? '查询可用 Agent 失败。')
  if (!installed.agents.some((agent) => agent.id === agentId)) {
    return fail('unknown_agent_id', `Agent 类型不在本机可用列表中：${agentId}`)
  }
  const mapped = await resolveWorkspaceMapping(orca, workspaceId)
  if (!mapped.ok) return fail(mapped.code, mapped.message)
  const mapping = mapped.value

  const args = [
    'agent',
    'launch',
    '--agent',
    agentId,
    ...(model ? ['--model', model] : []),
    '--worktree',
    mapping.selector,
    '--surface',
    'chat',
    '--prompt',
    prompt,
    '--json'
  ]
  const run = await runOrca(args, { timeoutMs: 90000, maxOutputChars: 256 * 1024 })
  const { parsed, parseError } = parseCliJson(run.stdout)
  const sentAt = Date.now()

  if (run.timedOut) {
    const operationId = extractOperationId(parsed, `${run.stderr}\n${run.stdout}`)
    return jsonSafe({
      workspaceId,
      status: 'unknown',
      message: '创建 Agent 的请求超时，结果未知。未自动重试；请先检查当前工作区是否已出现新 Agent' + (operationId ? `，必要时用同一 operationId 恢复。` : '。'),
      agentId,
      ...(operationId ? { operationId } : {}),
      errorCode: 'timeout',
      timedOut: true,
      instance: existingInstance
    })
  }
  if (run.errorCode) {
    return fail(run.errorCode, run.errorMessage ?? '启动 orca agent launch 失败。')
  }
  if (parseError || !parsed) {
    return fail('invalid_cli_output', `无法解析 agent launch 输出：${parseError ?? 'empty'} ${run.stderr.trim()}`.trim())
  }
  if (parsed.ok === false || parsed.error) {
    const info = cliErrorInfo(parsed)
    const operationId = extractOperationId(parsed, `${run.stderr}\n${run.stdout}`)
    const code = info.code ?? 'launch_failed'
    const unknown = code === 'agent_session_operation_unknown' || code === 'runtime_timeout' || code === 'operation_unknown'
    return jsonSafe({
      workspaceId,
      status: unknown ? 'unknown' : 'failed',
      message: info.message ?? '创建 Agent 失败。',
      agentId,
      ...(operationId ? { operationId } : {}),
      errorCode: code,
      exitCode: run.exitCode,
      instance: existingInstance
    })
  }

  const result = parsed.result && typeof parsed.result === 'object' ? (parsed.result as Record<string, unknown>) : {}
  const outcome = result.outcome && typeof result.outcome === 'object' ? (result.outcome as Record<string, unknown>) : null
  const outcomeKind = outcome && typeof outcome.kind === 'string' ? outcome.kind : undefined
  const sessionRaw = outcome && typeof outcome.sessionId === 'string' ? outcome.sessionId : undefined
  const sessionId = sessionRaw ? bareSessionId(sessionRaw) : undefined
  const operationId =
    typeof result.operationId === 'string'
      ? result.operationId
      : extractOperationId(parsed, `${run.stderr}\n${run.stdout}`)
  const worktreeId = typeof result.worktreeId === 'string' ? result.worktreeId : undefined
  if (outcomeKind !== 'structured' || !sessionId) {
    return jsonSafe({
      workspaceId,
      status: 'failed',
      message:
        outcomeKind === 'terminal'
          ? 'Orca 将启动结果回退为 Terminal Agent，V0.1 仅支持 Chat Agent。'
          : '创建 Agent 的结果未返回有效的 Chat 会话 ID。',
      agentId,
      ...(outcomeKind ? { outcomeKind } : {}),
      ...(operationId ? { operationId } : {}),
      ...(worktreeId ? { worktreeId } : {}),
      errorCode: outcomeKind === 'terminal' ? 'terminal_agent_unsupported' : 'missing_session_id',
      instance: existingInstance
    })
  }
  if (worktreeId && !sameWorkspaceRef(worktreeId, mapping.cliWorktreeId)) {
    return jsonSafe({
      workspaceId,
      status: 'failed',
      message: `新 Agent 的 worktreeId 与请求工作区不一致（${worktreeId}）。`,
      agentId,
      sessionId,
      ...(operationId ? { operationId } : {}),
      worktreeId,
      errorCode: 'worktree_mismatch',
      instance: existingInstance
    })
  }

  const promptField = result.prompt && typeof result.prompt === 'object' ? (result.prompt as Record<string, unknown>) : null
  const promptOutcome =
    promptField && typeof promptField.outcome === 'string'
      ? promptField.outcome
      : promptField && typeof promptField.delivery === 'string'
        ? promptField.delivery
        : undefined
  const promptRequestId = promptField && typeof promptField.requestId === 'string' ? promptField.requestId : undefined
  const promptFailed = promptOutcome !== undefined && /fail|refus|error|denied/i.test(promptOutcome)
  const promptUnknown = promptOutcome !== undefined && /unconfirm|unknown/i.test(promptOutcome)
  const dispatchStatus: DispatchRecord['status'] = promptFailed ? 'failed' : promptUnknown ? 'unknown' : 'launched'
  const dispatch: DispatchRecord = {
    kind: 'launch',
    status: dispatchStatus,
    agentSessionId: sessionId,
    requestId: promptRequestId ?? null,
    operationId: operationId ?? null,
    delivery: promptOutcome ?? null,
    message:
      promptOutcome !== undefined
        ? `新 Agent 已创建；初始提示词结果：${promptOutcome}`
        : '新 Agent 已创建。',
    sentAt,
    ...(promptFailed ? { errorCode: 'initial_prompt_failed' } : {})
  }

  let agentsAfter
  try {
    agentsAfter = await listCliAgents(mapping)
  } catch {
    agentsAfter = { ok: false, agents: [] as never[], error: 'agent list failed' }
  }
  const found =
    agentsAfter.ok && agentsAfter.agents.find((agent) => bareSessionId(agent.orcaSessionId) === sessionId && normalizeAgentKind(agent.kind) === 'chat')
  if (!found && !agentsAfter.ok) {
    // Listing failed after launch; keep the session id from the launch receipt but report the warning.
  }
  const updated = persistInstance
    ? await saveInstancePatch(orca, workspaceId, {
        selectedAgentSessionId: sessionId,
        lastDispatch: dispatch
      })
    : null
  const status: LaunchAgentResult['status'] = promptFailed || promptUnknown ? 'partial' : 'launched'
  return jsonSafe({
    workspaceId,
    status,
    message:
      status === 'launched'
        ? `已创建 Chat Agent（${agentId}），Orca 会话 ID：${sessionId}${promptOutcome ? `；初始提示词：${promptOutcome}` : ''}。`
        : `已创建 Chat Agent（${sessionId}），但初始提示词状态为 ${promptOutcome}，请检查后再决定是否重发。`,
    agentId,
    sessionId,
    ...(worktreeId ? { worktreeId } : {}),
    ...(operationId ? { operationId } : {}),
    ...(promptOutcome ? { promptOutcome } : {}),
    ...(promptRequestId ? { promptRequestId } : {}),
    ...(outcomeKind ? { outcomeKind } : {}),
    exitCode: run.exitCode,
    instance: updated
  })
}

export async function sendAgent(
  orca: OrcaWorkerApi,
  input:
    | {
        workspaceId?: unknown
        agentSessionId?: unknown
        botChat?: unknown
        text?: unknown
        retryRequestId?: unknown
        scopeMode?: unknown
      }
    | undefined
): Promise<SendAgentResult> {
  const workspaceId = typeof input?.workspaceId === 'string' ? input.workspaceId.trim() : ''
  const scopeMode = input?.scopeMode === 'bound_worktree' ? 'bound_worktree' : 'active_ui'
  const existingInstance = workspaceId ? await loadStoredInstance(orca, workspaceId) : null
  const fail = (
    status: SendAgentResult['status'],
    code: string,
    message: string,
    extra: Partial<SendAgentResult> = {}
  ): SendAgentResult =>
    jsonSafe({ workspaceId, status, message, errorCode: code, instance: existingInstance, ...extra })

  if (!workspaceId) return fail('failed', 'invalid_params', 'workspaceId 不能为空。')
  if (typeof input?.text !== 'string' || input.text.trim().length === 0) {
    return fail('failed', 'invalid_params', '提示词不能为空。')
  }
  const text = input.text
  if (text.length > MAX_SEND_TEXT_CHARS) {
    return fail(
      'failed',
      'prompt_too_long',
      `提示词超过 ${MAX_SEND_TEXT_CHARS} 字符的 CLI 参数安全上限，未发送；草稿已保留，请缩短或拆分后再试。`
    )
  }
  let retryRequestId: string | undefined
  if (input?.retryRequestId !== undefined && input.retryRequestId !== null && input.retryRequestId !== '') {
    if (
      typeof input.retryRequestId !== 'string' ||
      !/^[A-Za-z0-9_-]{8,128}$/.test(input.retryRequestId.trim())
    ) {
      return fail('failed', 'invalid_params', 'retryRequestId 格式无效。')
    }
    retryRequestId = input.retryRequestId.trim()
  }
  if (scopeMode !== 'bound_worktree') {
    const active = await checkActiveWorkspace(orca, workspaceId)
    if (!active.ok) return fail('failed', active.code ?? 'workspace_context_mismatch', active.message ?? '工作区上下文不一致。')
  }
  const target = await resolveChatTarget(orca, workspaceId, input?.agentSessionId, input?.botChat, 'send')
  if (!target.ok) return fail('failed', target.code, target.message)
  const sessionId = target.sessionId
  const wasBusy =
    target.kind === 'bot-chat'
      ? isBotChatBusy(target.chat)
      : target.agent.state === 'working' || target.agent.state === 'blocked' || target.agent.state === 'waiting'
  const displayState = target.kind === 'bot-chat' ? (wasBusy ? 'working' : '') : target.agent.state

  const args = [
    'agent',
    'send',
    '--id',
    `orca_session_id:${sessionId}`,
    '--text',
    text,
    ...(retryRequestId ? ['--retry-request', retryRequestId] : []),
    '--json'
  ]
  const run = await runOrca(args, { timeoutMs: 30000, maxOutputChars: 64 * 1024 })
  const { parsed, parseError } = parseCliJson(run.stdout)
  const sentAt = Date.now()

  const persist = async (record: DispatchRecord): Promise<SendAgentResult['instance']> =>
    saveInstancePatch(orca, workspaceId, { lastDispatch: record })

  if (run.timedOut) {
    const retry = retryRequestId ?? extractRetryRequestId(parsed, `${run.stderr}\n${run.stdout}`)
    const record: DispatchRecord = {
      kind: 'send',
      status: 'unknown',
      agentSessionId: sessionId,
      requestId: retry ?? null,
      operationId: null,
      delivery: null,
      message: '发送超时，结果未知；未自动重发。',
      sentAt,
      errorCode: 'timeout'
    }
    return fail('unknown', 'timeout', '发送请求超时，结果未知；未自动重发。请先检查 Agent 状态/会话记录；如返回了请求 ID，可显式重放同一请求。', {
      retryRequestId: retry,
      timedOut: true,
      instance: await persist(record)
    })
  }
  if (run.errorCode) {
    return fail('unknown', run.errorCode, run.errorMessage ?? '无法启动 orca agent send。')
  }
  if (parseError || !parsed) {
    return fail('unknown', 'invalid_cli_output', `无法解析 agent send 输出，结果未知：${parseError ?? 'empty'} ${run.stderr.trim()}`.trim())
  }
  if (parsed.ok === false || parsed.error) {
    const info = cliErrorInfo(parsed)
    const code = info.code ?? 'send_failed'
    const retry = retryRequestId ?? extractRetryRequestId(parsed, `${run.stderr}\n${run.stdout}`)
    const unknown = code === 'runtime_timeout' || code === 'runtime_unavailable' || code === 'operation_unknown' || Boolean(retry)
    const message = info.message ?? '发送失败。'
    const record: DispatchRecord = {
      kind: 'send',
      status: unknown ? 'unknown' : 'failed',
      agentSessionId: sessionId,
      requestId: retry ?? null,
      operationId: null,
      delivery: null,
      message,
      sentAt,
      errorCode: code
    }
    return jsonSafe({
      workspaceId,
      status: unknown ? 'unknown' : 'failed',
      message: unknown && retry ? `${message} 消息可能已被接受；未自动重发。可用同一请求 ID 重放。` : message,
      ...(retry ? { retryRequestId: retry } : {}),
      errorCode: code,
      exitCode: run.exitCode,
      instance: await persist(record)
    })
  }

  const result = parsed.result && typeof parsed.result === 'object' ? (parsed.result as Record<string, unknown>) : {}
  if (result.status === 'accepted') {
    const receiptRaw = result.receipt && typeof result.receipt === 'object' ? (result.receipt as Record<string, unknown>) : {}
    const requestId = typeof receiptRaw.requestId === 'string' ? receiptRaw.requestId : undefined
    const delivery = typeof receiptRaw.delivery === 'string' ? receiptRaw.delivery : undefined
    const receiptSessionRaw = typeof receiptRaw.orcaSessionId === 'string' ? receiptRaw.orcaSessionId : sessionId
    const receiptSession = bareSessionId(receiptSessionRaw)
    const queued = delivery === 'admitted_queued' || (wasBusy && delivery !== 'handed_to_agent')
    const status: SendAgentResult['status'] = queued ? 'queued' : 'accepted'
    const message = queued
      ? `请求已被接受并排队（Agent 当前${displayState === 'working' ? '正在执行' : '忙碌'}；未中断当前任务，也未传入 --now）。`
      : '请求已被 Agent 接受（不代表已开始或完成）。'
    const record: DispatchRecord = {
      kind: 'send',
      status,
      agentSessionId: receiptSession,
      requestId: requestId ?? null,
      operationId: null,
      delivery: delivery ?? null,
      message,
      sentAt
    }
    return jsonSafe({
      workspaceId,
      status,
      message,
      ...(requestId ? { requestId } : {}),
      receipt: {
        orcaSessionId: receiptSession,
        requestId: requestId ?? '',
        ...(delivery ? { delivery } : {})
      },
      exitCode: run.exitCode,
      instance: await persist(record)
    })
  }
  if (result.status === 'refused') {
    const code = typeof result.code === 'string' ? result.code : 'refused'
    const message = typeof result.message === 'string' ? result.message : 'Agent 拒绝了该消息，未发送。'
    const record: DispatchRecord = {
      kind: 'send',
      status: 'failed',
      agentSessionId: sessionId,
      requestId: null,
      operationId: null,
      delivery: null,
      message,
      sentAt,
      errorCode: code
    }
    return jsonSafe({
      workspaceId,
      status: 'failed',
      message,
      errorCode: code,
      exitCode: run.exitCode,
      instance: await persist(record)
    })
  }
  const record: DispatchRecord = {
    kind: 'send',
    status: 'unknown',
    agentSessionId: sessionId,
    requestId: null,
    operationId: null,
    delivery: null,
    message: 'orca agent send 返回了未识别的结果。',
    sentAt,
    errorCode: 'unrecognized_result'
  }
  return fail('unknown', 'unrecognized_result', 'orca agent send 返回了未识别的结果，未自动重发，请检查会话记录。', {
    instance: await persist(record)
  })
}

export async function readAgent(
  orca: OrcaWorkerApi,
  input:
    | { workspaceId?: unknown; agentSessionId?: unknown; botChat?: unknown; limit?: unknown; scopeMode?: unknown }
    | undefined
): Promise<AgentReadResult> {
  const workspaceId = typeof input?.workspaceId === 'string' ? input.workspaceId.trim() : ''
  const scopeMode = input?.scopeMode === 'bound_worktree' ? 'bound_worktree' : 'active_ui'
  const rawSessionId = input?.agentSessionId
  const fallbackSessionId = typeof rawSessionId === 'string' ? bareSessionId(rawSessionId) : ''
  const fail = (code: string, message: string): AgentReadResult =>
    jsonSafe({ ok: false, workspaceId, agentSessionId: fallbackSessionId, messages: [], errorCode: code, message })
  if (!workspaceId) return fail('invalid_params', 'workspaceId 不能为空。')
  let limit = 50
  if (input?.limit !== undefined) {
    if (typeof input.limit !== 'number' || !Number.isInteger(input.limit)) return fail('invalid_params', 'limit 必须是整数。')
    limit = Math.min(100, Math.max(1, input.limit))
  }
  if (scopeMode !== 'bound_worktree') {
    const active = await checkActiveWorkspace(orca, workspaceId)
    if (!active.ok) return fail(active.code ?? 'workspace_context_mismatch', active.message ?? '工作区上下文不一致。')
  }
  const target = await resolveChatTarget(orca, workspaceId, rawSessionId, input?.botChat, 'read')
  if (!target.ok) return fail(target.code, target.message)
  const sessionId = target.sessionId
  const run = await runOrca(['agent', 'read', `orca_session_id:${sessionId}`, '--limit', String(limit), '--json'], {
    timeoutMs: 30000,
    maxOutputChars: 768 * 1024
  })
  const { parsed, parseError } = parseCliJson(run.stdout)
  if (!run.ok || parseError || !parsed || parsed.ok === false) {
    const info = cliErrorInfo(parsed)
    return fail(
      run.errorCode ?? info.code ?? (parseError ? 'invalid_json' : 'cli_failed'),
      info.message ?? run.errorMessage ?? parseError ?? run.stderr.trim() ?? 'orca agent read 失败。'
    )
  }
  const result = parsed.result && typeof parsed.result === 'object' ? (parsed.result as Record<string, unknown>) : {}
  const entries = Array.isArray(result.entries) ? (result.entries as Array<Record<string, unknown>>) : []
  const messages = extractReplyMessages(entries, MAX_REPLY_MESSAGE_CHARS)
  return jsonSafe({
    ok: true,
    workspaceId,
    agentSessionId: sessionId,
    ...targetSourceFields(target),
    state: typeof result.state === 'string' ? result.state : undefined,
    agentState: target.kind === 'bot-chat' ? botChatAgentState(target.chat) : target.agent.state,
    limited: typeof result.limited === 'boolean' ? result.limited : undefined,
    entryCount: entries.length,
    messages
  })
}

export function mapWaitOutcome(kind: string, outcome: string | undefined, message: string): CompletionInfo {
  if (kind === 'done') {
    switch (outcome) {
      case 'success':
        return { kind: 'done_success', label: '已完成（成功）', outcome, message: message || '任务已完成并返回成功。' }
      case 'failure':
        return { kind: 'failed', label: '失败', outcome, message: message || '任务已结束，结果为失败。' }
      case 'cancellation':
        return { kind: 'cancelled', label: '已取消', outcome, message: message || '任务已取消。' }
      case 'superseded':
      case 'interruption':
        return { kind: 'cancelled', label: '已中断/被替代', outcome, message: message || `任务结束，结果为 ${outcome}。` }
      case 'unconfirmed':
        return { kind: 'unknown', label: '未知（结果未确认）', outcome, message: message || '任务已结束，但结果未确认。' }
      default:
        return { kind: 'unknown', label: '已结束（结果未确认）', ...(outcome ? { outcome } : {}), message: message || '任务已结束，但缺少可验证的成功/失败结果。' }
    }
  }
  if (kind === 'timed_out') {
    return {
      kind: 'running',
      label: '仍在执行/等待',
      ...(outcome ? { outcome } : {}),
      message: message || '任务在等待时间内尚未结束。'
    }
  }
  if (kind === 'refused') {
    return { kind: 'failed', label: '已拒绝/失败', ...(outcome ? { outcome } : {}), message: message || 'Agent 在开始 turn 前拒绝了消息。' }
  }
  return { kind: 'unknown', label: '未知', ...(outcome ? { outcome } : {}), message: message || '无法确认任务完成状态。' }
}

export async function agentStatus(
  orca: OrcaWorkerApi,
  input:
    | {
        workspaceId?: unknown
        agentSessionId?: unknown
        botChat?: unknown
        requestId?: unknown
        timeoutSeconds?: unknown
        scopeMode?: unknown
      }
    | undefined
): Promise<AgentStatusResult> {
  const workspaceId = typeof input?.workspaceId === 'string' ? input.workspaceId.trim() : ''
  const scopeMode = input?.scopeMode === 'bound_worktree' ? 'bound_worktree' : 'active_ui'
  const fallbackSessionId = typeof input?.agentSessionId === 'string' ? bareSessionId(input.agentSessionId) : ''
  const fail = (code: string, message: string): AgentStatusResult =>
    jsonSafe({
      ok: false,
      workspaceId,
      agentSessionId: fallbackSessionId,
      completion: { kind: 'unknown', label: '未知', message },
      errorCode: code,
      message
    })
  if (!workspaceId) return fail('invalid_params', 'workspaceId 不能为空。')
  if (scopeMode !== 'bound_worktree') {
    const active = await checkActiveWorkspace(orca, workspaceId)
    if (!active.ok) return fail(active.code ?? 'workspace_context_mismatch', active.message ?? '工作区上下文不一致。')
  }
  const target = await resolveChatTarget(orca, workspaceId, input?.agentSessionId, input?.botChat, 'read')
  if (!target.ok) return fail(target.code, target.message)
  const sessionId = target.sessionId
  const sourceFields = targetSourceFields(target)
  const agentState = target.kind === 'bot-chat' ? botChatAgentState(target.chat) : target.agent.state

  let requestId: string | undefined
  if (input?.requestId !== undefined && input.requestId !== null && input.requestId !== '') {
    if (typeof input.requestId !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(input.requestId.trim())) {
      return fail('invalid_params', 'requestId 格式无效。')
    }
    requestId = input.requestId.trim()
  }
  let timeoutSeconds = 1
  if (input?.timeoutSeconds !== undefined) {
    if (typeof input.timeoutSeconds !== 'number' || !Number.isInteger(input.timeoutSeconds)) {
      return fail('invalid_params', 'timeoutSeconds 必须是整数。')
    }
    timeoutSeconds = Math.min(4, Math.max(1, input.timeoutSeconds))
  }

  if (!requestId) {
    if (agentState === 'working') {
      return jsonSafe({
        ok: true,
        workspaceId,
        agentSessionId: sessionId,
        ...sourceFields,
        agentState,
        completion: { kind: 'running', label: '执行中', stage: 'working', message: 'Agent 当前状态为 working（执行中）。' }
      })
    }
    if (agentState === 'blocked' || agentState === 'waiting') {
      return jsonSafe({
        ok: true,
        workspaceId,
        agentSessionId: sessionId,
        ...sourceFields,
        agentState,
        completion: { kind: 'blocked', label: '等待用户处理', blockedOn: agentState, message: `Agent 当前状态为 ${agentState}（等待用户处理）。` }
      })
    }
    if (agentState === 'done') {
      return jsonSafe({
        ok: true,
        workspaceId,
        agentSessionId: sessionId,
        ...sourceFields,
        agentState,
        completion: {
          kind: 'ended',
          label: '已结束（结果未确认）',
          stage: 'done',
          message: 'Agent 状态为 done（已结束），但没有可验证的 turn 结果；不能直接视为成功。请读取会话内容确认。'
        }
      })
    }
    return jsonSafe({
      ok: true,
      workspaceId,
      agentSessionId: sessionId,
      ...sourceFields,
      agentState,
      completion: { kind: 'unknown', label: '未知', message: `Agent 当前状态为 ${agentState || '未知'}。` }
    })
  }

  const run = await runOrca(['agent', 'wait', requestId, '--timeout', String(timeoutSeconds), '--json'], {
    timeoutMs: (timeoutSeconds + 15) * 1000,
    maxOutputChars: 64 * 1024
  })
  const { parsed, parseError } = parseCliJson(run.stdout)
  if (!parsed || parseError) {
    return jsonSafe({
      ok: false,
      workspaceId,
      agentSessionId: sessionId,
      agentState,
      completion: { kind: 'unknown', label: '未知', message: `无法解析 agent wait 结果：${parseError ?? run.stderr.trim()}` },
      requestId,
      errorCode: run.errorCode ?? 'invalid_cli_output',
      message: run.errorMessage ?? parseError ?? 'agent wait 失败。'
    })
  }
  if (parsed.ok === false || parsed.error) {
    const info = cliErrorInfo(parsed)
    const message = info.message ?? run.stderr.trim() ?? 'agent wait 失败。'
    return jsonSafe({
      ok: false,
      workspaceId,
      agentSessionId: sessionId,
      agentState,
      completion: { kind: 'unknown', label: '未知', message },
      requestId,
      errorCode: info.code ?? run.errorCode ?? 'agent_wait_failed',
      message
    })
  }
  const result = parsed.result && typeof parsed.result === 'object' ? (parsed.result as Record<string, unknown>) : {}
  const rawStatus = typeof result.status === 'string' ? result.status : 'unknown'
  const outcome = typeof result.outcome === 'string' ? result.outcome : undefined
  const outcomeSession = typeof result.orcaSessionId === 'string' ? bareSessionId(result.orcaSessionId) : undefined
  if (outcomeSession && outcomeSession !== sessionId) {
    return jsonSafe({
      ok: false,
      workspaceId,
      agentSessionId: sessionId,
      agentState,
      completion: { kind: 'unknown', label: '未知', message: `agent wait 返回的会话 ID (${outcomeSession}) 与选中 Agent 不一致。` },
      requestId,
      rawStatus,
      errorCode: 'session_mismatch',
      message: 'agent wait 返回的会话身份不一致。'
    })
  }
  const stage = typeof result.stage === 'string' ? result.stage : undefined
  const blockedOn = typeof result.blockedOn === 'string' ? result.blockedOn : undefined
  const reason = typeof result.reason === 'string' ? result.reason : undefined

  if (rawStatus === 'done') {
    const completion = mapWaitOutcome('done', outcome, '')
    return jsonSafe({ ok: true, workspaceId, agentSessionId: sessionId, agentState, completion, requestId, rawStatus })
  }
  if (rawStatus === 'timed_out') {
    if (blockedOn) {
      return jsonSafe({
        ok: true,
        workspaceId,
        agentSessionId: sessionId,
        agentState,
        completion: {
          kind: 'blocked',
          label: '等待用户处理',
          stage,
          blockedOn,
          message: `任务仍在进行，等待用户处理${blockedOn === 'permission' ? '权限请求' : blockedOn === 'question' ? '问题' : blockedOn}。`
        },
        requestId,
        rawStatus
      })
    }
    if (stage === 'queued') {
      return jsonSafe({
        ok: true,
        workspaceId,
        agentSessionId: sessionId,
        agentState,
        completion: { kind: 'queued', label: '正在排队', stage, message: '消息仍在排队，尚未开始执行。' },
        requestId,
        rawStatus
      })
    }
    if (stage === 'submitted') {
      return jsonSafe({
        ok: true,
        workspaceId,
        agentSessionId: sessionId,
        agentState,
        completion: { kind: 'submitted', label: '已提交（尚未开始）', stage, message: '消息已提交，Agent 尚未开始该 turn。' },
        requestId,
        rawStatus
      })
    }
    return jsonSafe({
      ok: true,
      workspaceId,
      agentSessionId: sessionId,
      agentState,
      completion: { kind: 'running', label: '执行中', ...(stage ? { stage } : {}), message: 'Agent turn 仍在执行中。' },
      requestId,
      rawStatus
    })
  }
  if (rawStatus === 'refused') {
    return jsonSafe({
      ok: true,
      workspaceId,
      agentSessionId: sessionId,
      agentState,
      completion: { kind: 'failed', label: '已拒绝/失败', ...(reason ? { message: reason } : { message: 'Agent 拒绝了该消息，未执行。' }), ...(reason ? { blockedOn: reason } : {}) },
      requestId,
      rawStatus
    })
  }
  if (rawStatus === 'unproven' || rawStatus === 'fenced') {
    return jsonSafe({
      ok: true,
      workspaceId,
      agentSessionId: sessionId,
      agentState,
      completion: {
        kind: 'unknown',
        label: '未知',
        ...(reason ? { outcome: reason } : {}),
        message: rawStatus === 'fenced' ? '会话在接收消息后被替换，无法跟踪该 turn。' : 'Orca 无法确认该消息对应的 turn 是否结束，请读取会话检查。'
      },
      requestId,
      rawStatus
    })
  }
  const completion = mapWaitOutcome(rawStatus, outcome, `agent wait 返回状态：${rawStatus}`)
  return jsonSafe({ ok: true, workspaceId, agentSessionId: sessionId, ...sourceFields, agentState, completion, requestId, rawStatus })
}
