// P06.3 Scene A watcher & user-confirmation executor.
// Because Orca CLI/hooks cannot reliably enforce hard read-only restrictions on structured chat Agents
// (and agent.tool.before only blocks Claude Code in terminal mode), Scene A strictly runs in
// 'confirm_only' mode: recognizes new AWP_AGENT_REQUEST turns in explicitly bound ChatGPT sessions
// (ignoring pre-existing baseline turns) and awaits explicit user approval before launching an
// independent background investigation Agent.
import type { OrcaWorkerApi } from 'orca/worker'
import type { ReverseSessionBinding, ReverseTaskRecord } from '../../protocol.ts'
import { launchAgent, readAgent } from '../agents.ts'
import { normalizeChatGptSessionUrl } from '../artifacts/adapters/chatgpt.ts'
import { extractTurnAnswerMarkdown } from '../awp/extractor.ts'
import { inspectChatGptPreflight } from '../awp/session-guard.ts'
import { backfillToAi } from '../browser.ts'
import { jsonSafe } from '../cli.ts'
import { enforceWorkspaceOutboundPolicy } from '../outbound-policy.ts'
import { acquireSessionLock, findConflictingSessionLock, releaseSessionLock } from '../session-lock.ts'
import {
  clampMaxReverseRounds,
  clearWorkspaceReverseStopped,
  isSceneATaskStopped,
  isWorkspaceReverseStopped,
  registerActiveSceneAAgent,
  setReadOnlyEnforcementStatus,
  stopActiveSceneAAgentsForSession,
  unregisterActiveSceneAAgent
} from './service.ts'
import { listCliTabs, resolveWorkspaceMapping } from '../workspace.ts'
import {
  isReverseRequestProcessed,
  listReverseBindings,
  listReverseTasks,
  markReverseRequestProcessed,
  removeReverseBinding,
  upsertReverseBinding,
  upsertReverseTask
} from './store.ts'
import {
  collabStatusText,
  formatAgentDisplay,
  getWorkspaceSettings,
  patchCollabRecord,
  sanitizeCollabSummary,
  upsertCollabRecord
} from '../collab/store.ts'
import { loadAwbChatGPTInstructions } from './instructions.ts'
import { evaluateSceneATrigger } from './trigger.ts'

const POLL_INTERVAL_MS = 3500
const AGENT_WAIT_POLL_MS = 2500
const AGENT_WAIT_TIMEOUT_MS = 5 * 60 * 1000
export const PENDING_CONFIRMATION_TTL_MS = 15 * 60 * 1000 // 15 min TTL for pending confirmations

export const WEB_COLLAB_END_PROMPT =
  '本次本地项目协助已结束，后续请直接基于已有上下文回答，不再发起 AWP_AGENT_REQUEST。'

/**
 * Expires any pending_confirmation task older than TTL (default 15 min),
 * marks its turnKey processed so it never replays, and syncs CollabRecord.
 */
export async function expireStalePendingConfirmations(
  orca: OrcaWorkerApi,
  workspaceId?: string,
  now = Date.now(),
  ttlMs = PENDING_CONFIRMATION_TTL_MS
): Promise<number> {
  const tasks = await listReverseTasks(orca, workspaceId)
  let expired = 0
  for (const t of tasks) {
    if (t.scene !== 'A' || t.status !== 'pending_confirmation') continue
    const deadline = t.expiresAt ?? (t.createdAt + ttlMs)
    if (now >= deadline) {
      await markReverseRequestProcessed(orca, t.agentRequestId, t.turnKey)
      await upsertReverseTask(orca, {
        ...t,
        status: 'stopped',
        message: '等待用户确认超过 15 分钟，已自动过期取消。',
        updatedAt: now
      })
      await patchCollabRecord(orca, t.workspaceId, t.agentRequestId, (prev) => ({
        ...prev,
        status: 'stopped',
        statusText: collabStatusText('stopped'),
        updatedAt: now,
        endedAt: now,
        durationMs: Math.max(0, now - prev.startedAt),
        steps: [...prev.steps, { at: now, label: '等待确认超时（15 分钟），已自动取消' }]
      })).catch(() => undefined)
      expired += 1
      orca.log(`reverse.sceneA.pending_expired id=${t.agentRequestId}`)
    }
  }
  return expired
}

/**
 * Verifies whether a bound ChatGPT browserPageId is genuinely closed vs a transient probe failure.
 * Returns true ONLY when listCliTabs succeeds and confirms the pageId is absent.
 */
export async function isBoundTabConfirmedClosed(
  orca: OrcaWorkerApi,
  workspaceId: string,
  browserPageId: string
): Promise<boolean> {
  const mapped = await resolveWorkspaceMapping(orca, workspaceId).catch(() => ({ ok: false as const }))
  if (!mapped.ok || !('value' in mapped)) return false
  const listed = await listCliTabs(mapped.value).catch(() => ({ ok: false as const, tabs: [] }))
  if (!listed.ok) return false // Transient error — do NOT falsely pause listening!
  return !listed.tabs.some((t) => t.browserPageId === browserPageId)
}

// Record empirical P06.3 verification finding right away
setReadOnlyEnforcementStatus(
  false,
  '已实测核实：orca agent launch 无只读沙箱参数；agent.tool.before Hook 仅在终端模式对 Claude Code 生效，结构化 Chat 会话仍具备 Bash/写文件权限。因此场景 A 严格运行于“/awb 显式触发 + 用户确认”模式，不开放免确认自动执行；通用研发任务保留 Agent 自身工具权限与审批机制。'
)

let watcherTimer: ReturnType<typeof setInterval> | null = null
let pollInFlight = false
let watcherOrca: OrcaWorkerApi | null = null

export function stopSceneAWatcher(): void {
  if (watcherTimer) {
    clearInterval(watcherTimer)
    watcherTimer = null
  }
  pollInFlight = false
  watcherOrca = null
}

function normalizeUrl(raw: string): string {
  const norm = normalizeChatGptSessionUrl(raw)
  return norm ? norm.sessionUrl : raw.trim().replace(/\/+$/, '')
}

async function pollBoundSessionsOnce(orca: OrcaWorkerApi): Promise<void> {
  if (pollInFlight) return
  pollInFlight = true
  try {
    const bindings = await listReverseBindings(orca)
    const enabled = bindings.filter((b) => b.enabled)
    if (enabled.length === 0) {
      stopSceneAWatcher()
      return
    }

    await expireStalePendingConfirmations(orca).catch(() => undefined)

    for (const binding of enabled) {
      if (isWorkspaceReverseStopped(binding.workspaceId)) continue
      if (findConflictingSessionLock(binding.browserPageId, binding.sessionUrl)) continue

      const preflight = await inspectChatGptPreflight(binding.browserPageId, binding.sessionUrl).catch(() => null)
      if (!preflight) {
        // Distinguish real tab closure from transient probe failure!
        const closed = await isBoundTabConfirmedClosed(orca, binding.workspaceId, binding.browserPageId)
        if (closed) {
          binding.enabled = false
          binding.pausedReason = '目标 ChatGPT 标签页已关闭，已自动暂停协作（关联配置已保留）。'
          binding.updatedAt = Date.now()
          await upsertReverseBinding(orca, binding)
          orca.log(`reverse.sceneA.tab_closed_paused ws=${binding.workspaceId} pageId=${binding.browserPageId}`)
        }
        continue
      }
      if (!preflight.loggedIn || preflight.isGenerating) continue

      const baselineSet = new Set(binding.baselineTurnKeys)
      const newTurnKeys = preflight.baselineTurnKeys.filter((k) => !baselineSet.has(k))
      if (newTurnKeys.length === 0) continue

      // Update baseline immediately so we don't re-scan the same completed turn repeatedly
      let bindingDirty = false
      for (const turnKey of newTurnKeys) {
        const already = await isReverseRequestProcessed(orca, '', turnKey)
        if (already) {
          binding.baselineTurnKeys.push(turnKey)
          bindingDirty = true
          continue
        }

        const extracted = await extractTurnAnswerMarkdown(binding.browserPageId, turnKey, preflight.url).catch(() => null)
        if (!extracted || !extracted.ok) continue

        binding.baselineTurnKeys.push(turnKey)
        bindingDirty = true

        // Explicit /awb trigger gate: only the latest user message starting with `/awb <task>` may trigger a task,
        // and only raw (non-fenced) AWP_AGENT_REQUEST blocks in the same AI reply are accepted.
        const gate = evaluateSceneATrigger({ userText: extracted.userText, answerText: extracted.markdown })
        if (!gate.hasTrigger) {
          orca.log(`reverse.sceneA.ignored_no_trigger turnKey=${turnKey}`)
          continue
        }
        const parsed = gate.parsed
        if (!parsed.found) {
          orca.log(`reverse.sceneA.ignored_no_request turnKey=${turnKey}`)
          continue
        }

        if (!parsed.ok || !parsed.request) {
          // Record rejected high-risk or malformed reverse request; never execute
          const rejectedId = `rejected_${turnKey.slice(0, 12)}`
          await markReverseRequestProcessed(orca, rejectedId, turnKey)
          await upsertReverseTask(orca, {
            agentRequestId: rejectedId,
            parentRequestId: 'user',
            scene: 'A',
            workspaceId: binding.workspaceId,
            sessionUrl: binding.sessionUrl,
            browserPageId: binding.browserPageId,
            turnKey,
            type: 'general_task',
            task: parsed.message ?? '检测到非法或越权反向请求，已自动拦截。',
            contextNeeded: [],
            expectedFormat: 'markdown',
            constraints: ['confirm_only'],
            status: 'rejected',
            targetAgentId: binding.targetAgentId,
            ...(binding.targetModel ? { targetModel: binding.targetModel } : {}),
            round: 1,
            maxRounds: binding.maxRounds,
            message: parsed.message ?? '高风险或无效反向请求已自动拒绝。',
            createdAt: Date.now(),
            updatedAt: Date.now()
          })
          orca.log(`reverse.sceneA.rejected turnKey=${turnKey} code=${parsed.errorCode ?? 'invalid'}`)
          continue
        }

        const req = parsed.request
        const dup = await isReverseRequestProcessed(orca, `a:${binding.sessionUrl}:${req.agentRequestId}`, turnKey)
        if (dup) continue

        // Scene A ALWAYS enters pending_confirmation (no unattended auto-execution)
        const isGeneralTask = req.type === 'general_task'
        const taskLabel = isGeneralTask ? '研发任务' : '只读调查'
        const now = Date.now()
        const rec: ReverseTaskRecord = {
          agentRequestId: req.agentRequestId,
          parentRequestId: req.parentRequestId,
          scene: 'A',
          workspaceId: binding.workspaceId,
          sessionUrl: binding.sessionUrl,
          browserPageId: binding.browserPageId,
          turnKey,
          type: req.type,
          task: req.task,
          contextNeeded: req.contextNeeded,
          expectedFormat: req.format,
          constraints: req.constraints,
          status: 'pending_confirmation',
          targetAgentId: binding.targetAgentId,
          ...(binding.targetModel ? { targetModel: binding.targetModel } : {}),
          round: 1,
          maxRounds: binding.maxRounds,
          expiresAt: now + PENDING_CONFIRMATION_TTL_MS,
          message: isGeneralTask
            ? '已识别到 ChatGPT 的本地研发任务请求（/awb 显式触发），等待用户在面板中确认后启动独立 Agent 执行（15 分钟内有效）。'
            : '已识别到 ChatGPT 的只读调查请求（/awb 显式触发），等待用户在面板中确认后启动独立 Agent 执行（15 分钟内有效）。',
          createdAt: now,
          updatedAt: now
        }
        await upsertReverseTask(orca, rec)
        const participant = formatAgentDisplay(binding.targetAgentId, binding.targetModel)
        await upsertCollabRecord(orca, {
          id: req.agentRequestId,
          schemaVersion: 1,
          workspaceId: binding.workspaceId,
          initiator: 'chatgpt',
          initiatorLabel: 'ChatGPT',
          participantLabel: participant,
          agentId: binding.targetAgentId,
          ...(binding.targetModel ? { agentModel: binding.targetModel } : {}),
          sessionUrl: binding.sessionUrl,
          sessionTitle: binding.sessionTitle || 'ChatGPT 对话',
          browserPageId: binding.browserPageId,
          summary: sanitizeCollabSummary(req.task),
          status: 'waiting_confirmation',
          statusText: collabStatusText('waiting_confirmation', participant),
          steps: [{ at: now, label: isGeneralTask ? 'ChatGPT 发起本地研发任务（/awb 显式触发），等待用户确认' : 'ChatGPT 请求本地 Agent 协助调查（/awb 显式触发），等待用户确认' }],
          artifactCount: 0,
          startedAt: now,
          updatedAt: now,
          debug: { agentRequestId: req.agentRequestId, turnKey, taskType: req.type }
        }).catch(() => undefined)
        orca.log(`reverse.sceneA.pending_confirmation id=${req.agentRequestId} type=${req.type} turnKey=${turnKey}`)
      }

      if (bindingDirty) {
        binding.baselineTurnKeys = binding.baselineTurnKeys.slice(-200)
        binding.updatedAt = Date.now()
        await upsertReverseBinding(orca, binding)
      }
    }
  } finally {
    pollInFlight = false
  }
}

export function ensureSceneAWatcherRunning(orca: OrcaWorkerApi): void {
  if (process.env.ORCA_PLUGIN_TEST || process.env.NODE_TEST_CONTEXT !== undefined) return
  watcherOrca = orca
  if (watcherTimer) return
  watcherTimer = setInterval(() => {
    if (watcherOrca) void pollBoundSessionsOnce(watcherOrca).catch(() => undefined)
  }, POLL_INTERVAL_MS)
  if (typeof watcherTimer.unref === 'function') watcherTimer.unref()
}

export async function bindReverseSession(
  orca: OrcaWorkerApi,
  rawInput: unknown
): Promise<{ ok: boolean; binding?: ReverseSessionBinding; message: string }> {
  const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {}
  const workspaceId = typeof input.workspaceId === 'string' ? input.workspaceId.trim() : ''
  const browserPageId = typeof input.browserPageId === 'string' ? input.browserPageId.trim() : ''
  const rawUrl = typeof input.sessionUrl === 'string' ? input.sessionUrl.trim() : ''
  const targetAgentId = typeof input.targetAgentId === 'string' ? input.targetAgentId.trim() : ''
  const targetModel = typeof input.targetModel === 'string' && input.targetModel.trim() ? input.targetModel.trim() : undefined
  const sessionTitle = typeof input.sessionTitle === 'string' && input.sessionTitle.trim() ? input.sessionTitle.trim() : undefined
  const enabled = input.enabled === true
  const wsSettings = await getWorkspaceSettings(orca, workspaceId).catch(() => null)
  const maxRounds = clampMaxReverseRounds(input.maxRounds ?? wsSettings?.maxReverseRounds)

  if (!workspaceId || !browserPageId || !rawUrl || !targetAgentId) {
    return jsonSafe({ ok: false, message: 'workspaceId、browserPageId、sessionUrl 与 targetAgentId 均不能为空。' })
  }

  const sessionUrl = normalizeUrl(rawUrl)
  const norm = normalizeChatGptSessionUrl(rawUrl)

  // Capture baseline turnKeys when enabling so historical requests in this ChatGPT session NEVER run!
  let baselineTurnKeys: string[] = []
  if (enabled) {
    clearWorkspaceReverseStopped(workspaceId)
    const preflight = await inspectChatGptPreflight(browserPageId, rawUrl).catch(() => null)
    if (preflight) {
      baselineTurnKeys = [...preflight.baselineTurnKeys]
    }
  }

  const existingBindings = await listReverseBindings(orca, workspaceId)
  const existing = existingBindings.find((b) => b.sessionUrl === sessionUrl)

  const now = Date.now()
  const binding: ReverseSessionBinding = {
    schemaVersion: 1,
    workspaceId,
    sessionUrl,
    browserPageId,
    ...(norm?.conversationId ? { conversationId: norm.conversationId } : {}),
    ...(sessionTitle ? { sessionTitle } : existing?.sessionTitle ? { sessionTitle: existing.sessionTitle } : {}),
    targetAgentId,
    ...(targetModel ? { targetModel } : {}),
    enabled,
    executionMode: 'confirm_only', // Always confirm_only until hard read-only enforcement is available
    maxRounds,
    baselineTurnKeys,
    ...(existing?.protocolInitializedAt ? { protocolInitializedAt: existing.protocolInitializedAt } : {}),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now
  }

  await upsertReverseBinding(orca, binding)
  if (enabled) {
    ensureSceneAWatcherRunning(orca)
  }
  orca.log(`reverse.bind ws=${workspaceId} url=${sessionUrl} agent=${targetAgentId} enabled=${enabled} baseline=${baselineTurnKeys.length}`)
  return jsonSafe({
    ok: true,
    binding,
    message: enabled
      ? `已开启当前会话反向协作监听（确认模式，已建立 ${baselineTurnKeys.length} 条历史基线，不会触发历史请求）。`
      : '已关闭当前会话反向协作监听。'
  })
}

export async function unbindReverseSession(
  orca: OrcaWorkerApi,
  rawInput: unknown
): Promise<{ ok: boolean; removed: boolean; message: string }> {
  const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {}
  const workspaceId = typeof input.workspaceId === 'string' ? input.workspaceId.trim() : ''
  const rawUrl = typeof input.sessionUrl === 'string' ? input.sessionUrl.trim() : ''
  if (!workspaceId || !rawUrl) {
    return jsonSafe({ ok: false, removed: false, message: 'workspaceId 和 sessionUrl 不能为空。' })
  }
  const removed = await removeReverseBinding(orca, workspaceId, normalizeUrl(rawUrl))
  return jsonSafe({ ok: true, removed, message: removed ? '已解除会话绑定。' : '未找到对应会话绑定。' })
}

function buildSceneAInvestigationPrompt(task: ReverseTaskRecord): string {
  if (task.type === 'general_task') {
    return [
      '你正在执行一次来自 ChatGPT 的本地研发任务（由用户在 Agent Web Bridge 面板确认后启动）。',
      '执行约束：',
      '1. 仅在当前绑定的工作区内完成任务，并保留你自身的工具权限与审批机制；不要尝试绕过需要用户批准的操作。',
      '2. 严禁读取或输出 .env、私钥、Token、API Key、密码等敏感凭据，严禁访问当前工作区以外的文件。',
      '3. 不要调用 agent-web-bridge 的 MCP 工具（插件会自动将你的最终回复回传给 ChatGPT，避免重复发送）。',
      '4. 除非任务明确要求且符合你的权限审批，不要执行 git push、强制重置或破坏性删除等高风险操作。',
      '',
      `任务类型：${task.type}（通用研发任务）`,
      `任务内容：${task.task}`,
      ...(task.contextNeeded.length > 0 ? [`关注范围：${task.contextNeeded.join(', ')}`] : []),
      ...(task.constraints.length > 0 ? [`任务约束（仅供参考）：${task.constraints.join(', ')}`] : []),
      '',
      `期望输出格式：${task.expectedFormat}。完成后请只输出一段简洁的 Markdown 执行报告，必须如实包含以下小节：`,
      '## 完成事项',
      '## 修改内容',
      '## 测试及验收结果',
      '## 剩余问题',
      '## 相关产物信息',
      '没有内容的小节请写“无”；不要伪造修改或测试结果。'
    ].join('\n')
  }
  return [
    '你正在执行一次来自 ChatGPT 的只读本地项目调查任务（由用户在 AI Bridge 面板确认后启动）。',
    '严格约束：',
    '1. 仅执行只读调查，严禁修改/创建/删除任何文件，严禁执行写操作命令、安装依赖或 Git 提交/推送。',
    '2. 严禁读取或输出 .env、私钥、Token、API Key 等敏感凭据，严禁访问当前工作区以外的文件。',
    '3. 不要调用 agent-web-bridge 的 MCP 工具（插件会自动将你的最终回复回传给 ChatGPT，避免重复发送）。',
    '',
    `请求类型：${task.type}`,
    `调查任务：${task.task}`,
    ...(task.contextNeeded.length > 0 ? [`关注范围：${task.contextNeeded.join(', ')}`] : []),
    `期望输出格式：${task.expectedFormat}（请直接输出整理好的简洁结果，包含必要依据）。`
  ].join('\n')
}

async function waitForSceneAAgentCompletion(
  orca: OrcaWorkerApi,
  workspaceId: string,
  sessionId: string,
  agentRequestId: string,
  generalTask: boolean
): Promise<{ ok: true; text: string } | { ok: false; stopped?: boolean; blocked?: boolean; message: string }> {
  const wsSettings = await getWorkspaceSettings(orca, workspaceId).catch(() => null)
  const timeoutMs = wsSettings ? Math.max(60_000, Math.min(15 * 60_000, wsSettings.collabTimeoutMinutes * 60_000)) : AGENT_WAIT_TIMEOUT_MS
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (isWorkspaceReverseStopped(workspaceId) || isSceneATaskStopped(agentRequestId)) {
      return { ok: false, stopped: true, message: '用户已触发停止协作。' }
    }
    await new Promise((r) => setTimeout(r, AGENT_WAIT_POLL_MS))
    if (isWorkspaceReverseStopped(workspaceId) || isSceneATaskStopped(agentRequestId)) {
      return { ok: false, stopped: true, message: '用户已触发停止协作。' }
    }
    const read = await readAgent(orca, { workspaceId, agentSessionId: sessionId, limit: 20 }).catch(() => null)
    if (!read || !read.ok) continue
    const state = (read.agentState || read.state || '').toLowerCase()
    if (generalTask) {
      // For write-capable R&D tasks, a permission/approval wait must NEVER be reported as success.
      if ((state === 'blocked' || state === 'waiting') && read.messages.length > 0) {
        return {
          ok: false,
          blocked: true,
          message: '独立 Agent 正在等待用户审批或权限受阻，未判定完成；结果不会自动回传，也不会自动重新执行任务。'
        }
      }
      if (state === 'done' && read.messages.length > 0) {
        const latest = read.messages[read.messages.length - 1]
        if (latest && latest.text.trim()) return { ok: true, text: latest.text.trim() }
      }
      continue
    }
    if ((state === 'done' || state === 'waiting' || state === 'idle') && read.messages.length > 0) {
      const latest = read.messages[read.messages.length - 1]
      if (latest && latest.text.trim()) {
        return { ok: true, text: latest.text.trim() }
      }
    }
  }
  return { ok: false, message: '等待独立 Agent 完成超时。' }
}

export async function approvePendingReverseTask(
  orca: OrcaWorkerApi,
  rawInput: unknown
): Promise<{ ok: boolean; task?: ReverseTaskRecord; message: string }> {
  const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {}
  const workspaceId = typeof input.workspaceId === 'string' ? input.workspaceId.trim() : ''
  const agentRequestId = typeof input.agentRequestId === 'string' ? input.agentRequestId.trim() : ''
  if (!workspaceId || !agentRequestId) {
    return jsonSafe({ ok: false, message: 'workspaceId 和 agentRequestId 不能为空。' })
  }

  const tasks = await listReverseTasks(orca, workspaceId)
  const task = tasks.find((t) => t.agentRequestId === agentRequestId && t.scene === 'A')
  if (!task) return jsonSafe({ ok: false, message: `未找到待确认请求：${agentRequestId}` })
  if (task.status !== 'pending_confirmation') {
    return jsonSafe({ ok: false, task, message: `该请求当前状态为 ${task.status}，无法重复确认执行。` })
  }

  const already = await isReverseRequestProcessed(orca, `a:${task.sessionUrl}:${agentRequestId}`, task.turnKey)
  if (already) {
    return jsonSafe({ ok: false, task, message: '该请求已处理过，拒绝重复执行。' })
  }

  // Check outbound policy upfront before launching Agent
  const policyPrecheck = await enforceWorkspaceOutboundPolicy(orca, { workspaceId, text: 'precheck' })
  if (!policyPrecheck.ok) {
    const msg = policyPrecheck.message ?? '工作区对外传输授权未开启，无法回传结果。'
    const blockedAt = Date.now()
    await patchCollabRecord(orca, workspaceId, agentRequestId, (prev) => ({
      ...prev,
      updatedAt: blockedAt,
      steps: [...prev.steps, { at: blockedAt, label: `对外发送授权检查未通过，未启动 Agent：${sanitizeCollabSummary(msg)}` }],
      debug: { ...prev.debug, errorCode: policyPrecheck.errorCode ?? 'outbound_policy_denied', detail: msg }
    })).catch(() => undefined)
    return jsonSafe({ ok: false, task, message: msg })
  }

  const bindings = await listReverseBindings(orca, workspaceId)
  const binding = bindings.find((b) => b.sessionUrl === task.sessionUrl)
  const targetAgentId = task.targetAgentId || binding?.targetAgentId || 'claude'
  const targetModel = task.targetModel || binding?.targetModel
  const isGeneralTask = task.type === 'general_task'
  const taskLabel = isGeneralTask ? '研发任务' : '只读调查'
  const participant = formatAgentDisplay(targetAgentId, targetModel)

  const lock = acquireSessionLock({ owner: 'reverse', pageId: task.browserPageId, url: task.sessionUrl })
  if (!lock.ok) {
    return jsonSafe({ ok: false, task, message: '目标 ChatGPT 会话当前忙碌，请稍后再确认执行。' })
  }

  try {
    clearWorkspaceReverseStopped(workspaceId)
    await markReverseRequestProcessed(orca, `a:${task.sessionUrl}:${agentRequestId}`, task.turnKey)

    const launchRes = await launchAgent(orca, {
      workspaceId,
      agentId: targetAgentId,
      ...(targetModel ? { model: targetModel } : {}),
      prompt: buildSceneAInvestigationPrompt(task),
      persistInstance: false,
      scopeMode: 'bound_worktree'
    })

    if ((launchRes.status !== 'launched' && launchRes.status !== 'partial') || !launchRes.sessionId) {
      const failedAt = Date.now()
      const failed: ReverseTaskRecord = {
        ...task,
        status: 'failed',
        message: `启动独立${taskLabel} Agent 失败：${launchRes.message}`,
        updatedAt: failedAt
      }
      await upsertReverseTask(orca, failed)
      await patchCollabRecord(orca, workspaceId, agentRequestId, (prev) => ({
        ...prev,
        status: 'failed',
        statusText: collabStatusText('failed', participant),
        updatedAt: failedAt,
        endedAt: failedAt,
        durationMs: Math.max(0, failedAt - prev.startedAt),
        steps: [...prev.steps, { at: failedAt, label: `启动独立 Agent 失败：${sanitizeCollabSummary(launchRes.message || '未知错误')}` }],
        debug: { ...prev.debug, errorCode: launchRes.errorCode ?? 'agent_launch_failed', detail: launchRes.message }
      })).catch(() => undefined)
      return jsonSafe({ ok: false, task: failed, message: failed.message! })
    }

    const sessionId = launchRes.sessionId
    const running: ReverseTaskRecord = {
      ...task,
      status: 'running_agent',
      targetAgentId,
      ...(targetModel ? { targetModel } : {}),
      launchedSessionId: sessionId,
      message: `已启动独立${taskLabel} Agent（${targetAgentId}${targetModel ? ` / ${targetModel}` : ''}，会话 ${sessionId.slice(0, 8)}），等待完成中...`,
      updatedAt: Date.now()
    }
    await upsertReverseTask(orca, running)
    await patchCollabRecord(orca, workspaceId, agentRequestId, (prev) => ({
      ...prev,
      participantLabel: participant,
      agentId: targetAgentId,
      ...(targetModel ? { agentModel: targetModel } : {}),
      agentSessionId: sessionId,
      status: 'agent_investigating',
      statusText: collabStatusText('agent_investigating', participant),
      updatedAt: Date.now(),
      steps: [...prev.steps, { at: Date.now(), label: `用户已确认，${participant} 开始${isGeneralTask ? '执行研发任务' : '只读调查'}` }]
    })).catch(() => undefined)
    registerActiveSceneAAgent({
      agentRequestId,
      workspaceId,
      sessionUrl: task.sessionUrl,
      sessionId,
      agentId: targetAgentId,
      startedAt: Date.now()
    })

    try {
      const wait = await waitForSceneAAgentCompletion(orca, workspaceId, sessionId, agentRequestId, isGeneralTask)
      if (!wait.ok) {
        const finalStatus: ReverseTaskRecord['status'] = wait.stopped ? 'agent_still_running' : 'failed'
        const updated: ReverseTaskRecord = {
          ...running,
          status: finalStatus,
          message: wait.stopped
            ? '已停止后续回传；独立 Agent 仍在后台运行，结果不会自动发送给 ChatGPT。'
            : wait.message,
          updatedAt: Date.now()
        }
        await upsertReverseTask(orca, updated)
        const now = Date.now()
        const cStatus = wait.stopped ? 'agent_still_running' : 'failed'
        await patchCollabRecord(orca, workspaceId, agentRequestId, (prev) => ({
          ...prev,
          status: cStatus,
          statusText: collabStatusText(cStatus, participant),
          updatedAt: now,
          endedAt: now,
          durationMs: Math.max(0, now - prev.startedAt),
          steps: [
            ...prev.steps,
            {
              at: now,
              label: wait.stopped
                ? '已停止回传，但独立 Agent 仍在运行'
                : wait.blocked
                  ? '独立 Agent 等待用户审批或权限受阻，未判定完成'
                  : `${taskLabel}未完成`
            }
          ],
          debug: { ...prev.debug, ...(wait.blocked ? { errorCode: 'agent_approval_blocked' } : {}), detail: updated.message }
        })).catch(() => undefined)
        return jsonSafe({ ok: false, task: updated, message: updated.message! })
      }

      // Enforce outbound policy on the Agent's reply before sending to ChatGPT
      const outCheck = await enforceWorkspaceOutboundPolicy(orca, { workspaceId, text: wait.text })
      if (!outCheck.ok) {
        const blockedAt = Date.now()
        const blocked: ReverseTaskRecord = {
          ...running,
          status: 'rejected',
          message: `Agent ${taskLabel}完成，但结果未通过对外传输安全校验：${outCheck.message}`,
          updatedAt: blockedAt
        }
        await upsertReverseTask(orca, blocked)
        await patchCollabRecord(orca, workspaceId, agentRequestId, (prev) => ({
          ...prev,
          status: 'rejected',
          statusText: '回传未通过安全校验',
          updatedAt: blockedAt,
          endedAt: blockedAt,
          durationMs: Math.max(0, blockedAt - prev.startedAt),
          steps: [...prev.steps, { at: blockedAt, label: '结果未通过对外传输安全校验，未自动回传' }],
          debug: { ...prev.debug, errorCode: outCheck.errorCode ?? 'outbound_policy_denied', detail: outCheck.message }
        })).catch(() => undefined)
        return jsonSafe({ ok: false, task: blocked, message: blocked.message! })
      }

      const replyToChatGpt = [
        `[AWP/1 agent_reply_for="${agentRequestId}" parent_id="${task.parentRequestId}" status="completed"]`,
        `以下是本地 Agent 完成${taskLabel}后整理的结果（经用户确认与安全脱敏检查）：`,
        '',
        wait.text
      ].join('\n')

      const sendRes = await backfillToAi(orca, {
        workspaceId,
        target: { browserPageId: task.browserPageId, url: task.sessionUrl },
        text: replyToChatGpt,
        attachments: [],
        send: true,
        persistInstance: false,
        lockOwnerToken: lock.handle.token,
        scopeMode: 'bound_worktree'
      })

      if (sendRes.status !== 'success' || sendRes.send?.status !== 'sent') {
        const failedAt = Date.now()
        const sendFailed: ReverseTaskRecord = {
          ...running,
          status: 'failed',
          message: `Agent ${taskLabel}完成，但回传 ChatGPT 失败：${sendRes.message}`,
          updatedAt: failedAt
        }
        await upsertReverseTask(orca, sendFailed)
        await patchCollabRecord(orca, workspaceId, agentRequestId, (prev) => ({
          ...prev,
          status: 'failed',
          statusText: collabStatusText('failed', participant),
          updatedAt: failedAt,
          endedAt: failedAt,
          durationMs: Math.max(0, failedAt - prev.startedAt),
          steps: [...prev.steps, { at: failedAt, label: `结果回传 ChatGPT 失败：${sanitizeCollabSummary(sendRes.message || '未知错误')}` }],
          debug: { ...prev.debug, errorCode: sendRes.errorCode ?? 'send_failed', detail: sendRes.message }
        })).catch(() => undefined)
        return jsonSafe({ ok: false, task: sendFailed, message: sendFailed.message! })
      }

      const completed: ReverseTaskRecord = {
        ...running,
        status: 'completed',
        message: `独立 Agent 已完成${taskLabel}，结果已安全回传至 ChatGPT。`,
        updatedAt: Date.now()
      }
      await upsertReverseTask(orca, completed)
      const doneAt = Date.now()
      await patchCollabRecord(orca, workspaceId, agentRequestId, (prev) => ({
        ...prev,
        status: 'completed',
        statusText: collabStatusText('completed', participant),
        updatedAt: doneAt,
        endedAt: doneAt,
        durationMs: Math.max(0, doneAt - prev.startedAt),
        steps: [...prev.steps, { at: doneAt, label: `${participant} 已完成${taskLabel}并将结果回传至 ChatGPT` }]
      })).catch(() => undefined)
      return jsonSafe({ ok: true, task: completed, message: completed.message! })
    } finally {
      unregisterActiveSceneAAgent(agentRequestId)
    }
  } finally {
    releaseSessionLock(lock.handle.token)
  }
}

export async function rejectPendingReverseTask(
  orca: OrcaWorkerApi,
  rawInput: unknown
): Promise<{ ok: boolean; task?: ReverseTaskRecord; message: string }> {
  const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {}
  const workspaceId = typeof input.workspaceId === 'string' ? input.workspaceId.trim() : ''
  const agentRequestId = typeof input.agentRequestId === 'string' ? input.agentRequestId.trim() : ''
  const reason = typeof input.reason === 'string' && input.reason.trim() ? input.reason.trim() : '用户手动拒绝执行'
  if (!workspaceId || !agentRequestId) {
    return jsonSafe({ ok: false, message: 'workspaceId 和 agentRequestId 不能为空。' })
  }
  const tasks = await listReverseTasks(orca, workspaceId)
  const task = tasks.find((t) => t.agentRequestId === agentRequestId && t.scene === 'A')
  if (!task) return jsonSafe({ ok: false, message: `未找到待确认请求：${agentRequestId}` })

  await markReverseRequestProcessed(orca, agentRequestId, task.turnKey)
  const rejected: ReverseTaskRecord = {
    ...task,
    status: 'rejected',
    message: reason,
    updatedAt: Date.now()
  }
  await upsertReverseTask(orca, rejected)
  const now = Date.now()
  await patchCollabRecord(orca, workspaceId, agentRequestId, (prev) => ({
    ...prev,
    status: 'rejected',
    statusText: collabStatusText('rejected'),
    updatedAt: now,
    endedAt: now,
    durationMs: Math.max(0, now - prev.startedAt),
    steps: [...prev.steps, { at: now, label: '用户已拒绝本次协作请求' }]
  })).catch(() => undefined)
  return jsonSafe({ ok: true, task: rejected, message: '已拒绝该反向任务请求。' })
}

/**
 * Explicit user-triggered helper: fills the reverse-request protocol instruction into the
 * ChatGPT composer with send: false. NEVER overwrites existing drafts and NEVER auto-sends.
 */
export async function fillReverseProtocolHint(
  orca: OrcaWorkerApi,
  rawInput: unknown
): Promise<{ ok: boolean; errorCode?: string; message: string }> {
  const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {}
  const workspaceId = typeof input.workspaceId === 'string' ? input.workspaceId.trim() : ''
  const browserPageId = typeof input.browserPageId === 'string' ? input.browserPageId.trim() : ''
  const sessionUrl = typeof input.sessionUrl === 'string' ? input.sessionUrl.trim() : ''
  if (!workspaceId || !browserPageId || !sessionUrl) {
    return jsonSafe({ ok: false, errorCode: 'invalid_params', message: '请先选择有效的 ChatGPT 对话。' })
  }
  let hint: string
  try {
    hint = await loadAwbChatGPTInstructions()
  } catch (err) {
    return jsonSafe({
      ok: false,
      errorCode: 'instructions_unavailable',
      message: `读取完整协作说明失败：${err instanceof Error ? err.message : String(err)}`
    })
  }
  const res = await backfillToAi(orca, {
    workspaceId,
    target: { browserPageId, url: sessionUrl },
    text: hint,
    attachments: [],
    send: false,
    persistInstance: false,
    scopeMode: 'bound_worktree'
  })
  if (res.status === 'blocked' && res.errorCode === 'existing_content') {
    return jsonSafe({
      ok: false,
      errorCode: 'composer_not_empty',
      message: 'ChatGPT 输入框中已有未发送内容，未覆盖草稿。请先清空或发送后再试。'
    })
  }
  if (res.status !== 'success') {
    return jsonSafe({ ok: false, errorCode: res.errorCode, message: res.message || '填入协作说明失败。' })
  }
  const normUrl = normalizeUrl(sessionUrl)
  const bindings = await listReverseBindings(orca, workspaceId)
  const existing = bindings.find((b) => b.sessionUrl === normUrl)
  if (existing) {
    await upsertReverseBinding(orca, { ...existing, protocolInitializedAt: Date.now(), updatedAt: Date.now() })
  }
  return jsonSafe({ ok: true, message: '已将完整协作说明填入 ChatGPT 输入框（未自动发送），请确认后手动发送。' })
}

/**
 * Ends collaboration on a specific ChatGPT session:
 * - Immediately disables listening and blocks new reverse requests
 * - Cancels unexecuted pending_confirmation requests for this session
 * - Preserves targetAgentId & targetModel association config
 * - Returns an optional short endPrompt (ending does NOT depend on ChatGPT receiving it)
 */
export async function endReverseSession(
  orca: OrcaWorkerApi,
  rawInput: unknown
): Promise<{ ok: boolean; binding?: ReverseSessionBinding; cancelledPending: number; endPrompt: string; message: string }> {
  const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {}
  const workspaceId = typeof input.workspaceId === 'string' ? input.workspaceId.trim() : ''
  const rawUrl = typeof input.sessionUrl === 'string' ? input.sessionUrl.trim() : ''
  if (!workspaceId || !rawUrl) {
    return jsonSafe({ ok: false, cancelledPending: 0, endPrompt: WEB_COLLAB_END_PROMPT, message: 'workspaceId 和 sessionUrl 不能为空。' })
  }
  const sessionUrl = normalizeUrl(rawUrl)
  const bindings = await listReverseBindings(orca, workspaceId)
  const existing = bindings.find((b) => b.sessionUrl === sessionUrl)
  if (!existing) {
    return jsonSafe({ ok: false, cancelledPending: 0, endPrompt: WEB_COLLAB_END_PROMPT, message: '未找到该 ChatGPT 会话的协作关联。' })
  }

  const now = Date.now()
  const updatedBinding: ReverseSessionBinding = {
    ...existing,
    enabled: false,
    updatedAt: now
  }
  delete updatedBinding.pausedReason
  await upsertReverseBinding(orca, updatedBinding)

  // Cancel unexecuted pending_confirmation tasks for this session
  let cancelledPending = 0
  const tasks = await listReverseTasks(orca, workspaceId)
  for (const t of tasks) {
    if (t.scene === 'A' && t.sessionUrl === sessionUrl && t.status === 'pending_confirmation') {
      await markReverseRequestProcessed(orca, t.agentRequestId, t.turnKey)
      await upsertReverseTask(orca, {
        ...t,
        status: 'stopped',
        message: '用户已结束该会话协作，待确认请求已取消。',
        updatedAt: now
      })
      await patchCollabRecord(orca, workspaceId, t.agentRequestId, (prev) => ({
        ...prev,
        status: 'stopped',
        statusText: collabStatusText('stopped'),
        updatedAt: now,
        endedAt: now,
        durationMs: Math.max(0, now - prev.startedAt),
        steps: [...prev.steps, { at: now, label: '已结束会话协作，待确认请求已取消' }]
      })).catch(() => undefined)
      cancelledPending += 1
    }
  }

  // Also block auto-reply for any currently running independent Agent in this session!
  const runningAgents = stopActiveSceneAAgentsForSession(workspaceId, sessionUrl)
  for (const ag of runningAgents) {
    const rec = tasks.find((t) => t.agentRequestId === ag.agentRequestId)
    if (rec) {
      await upsertReverseTask(orca, {
        ...rec,
        status: 'agent_still_running',
        message: '已结束会话协作并阻断自动回传；独立 Agent 仍在后台运行中。',
        updatedAt: now
      })
      await patchCollabRecord(orca, workspaceId, ag.agentRequestId, (prev) => ({
        ...prev,
        status: 'agent_still_running',
        statusText: collabStatusText('agent_still_running'),
        updatedAt: now,
        endedAt: now,
        durationMs: Math.max(0, now - prev.startedAt),
        steps: [...prev.steps, { at: now, label: '已结束会话协作，阻断运行中 Agent 自动回传' }]
      })).catch(() => undefined)
    }
  }

  orca.log(`reverse.end ws=${workspaceId} url=${sessionUrl} cancelledPending=${cancelledPending} blockedRunning=${runningAgents.length}`)
  return jsonSafe({
    ok: true,
    binding: updatedBinding,
    cancelledPending,
    endPrompt: WEB_COLLAB_END_PROMPT,
    message:
      runningAgents.length > 0
        ? `已结束当前会话协作并阻断运行中 Agent 自动回传（关联 Agent 与模型配置已保留）。`
        : cancelledPending > 0
          ? `已结束当前会话协作（已取消 ${cancelledPending} 个待确认请求，关联 Agent 与模型配置已保留）。`
          : '已结束当前会话协作（关联 Agent 与模型配置已保留）。'
  })
}

export async function fillReverseEndHint(
  orca: OrcaWorkerApi,
  rawInput: unknown
): Promise<{ ok: boolean; errorCode?: string; message: string }> {
  const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {}
  const workspaceId = typeof input.workspaceId === 'string' ? input.workspaceId.trim() : ''
  const browserPageId = typeof input.browserPageId === 'string' ? input.browserPageId.trim() : ''
  const sessionUrl = typeof input.sessionUrl === 'string' ? input.sessionUrl.trim() : ''
  if (!workspaceId || !browserPageId || !sessionUrl) {
    return jsonSafe({ ok: false, errorCode: 'invalid_params', message: '请先选择有效的 ChatGPT 对话。' })
  }
  const res = await backfillToAi(orca, {
    workspaceId,
    target: { browserPageId, url: sessionUrl },
    text: WEB_COLLAB_END_PROMPT,
    attachments: [],
    send: false,
    persistInstance: false,
    scopeMode: 'bound_worktree'
  })
  if (res.status === 'blocked' && res.errorCode === 'existing_content') {
    return jsonSafe({
      ok: false,
      errorCode: 'composer_not_empty',
      message: 'ChatGPT 输入框中已有未发送内容，未覆盖草稿（协作已结束，是否发送结束提示不影响停止）。'
    })
  }
  if (res.status !== 'success') {
    return jsonSafe({ ok: false, errorCode: res.errorCode, message: res.message || '填入结束提示失败。' })
  }
  return jsonSafe({ ok: true, message: '已将结束提示填入 ChatGPT 输入框（未自动发送），你可按需发送。' })
}
