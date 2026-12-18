// P06 reverse Agent invocation service: Scene B pending-task lifecycle, complete_task continuation,
// emergency stop, and shared status queries.
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  AwpErrorCode,
  AwpTaskOutput,
  ReverseStatusResult,
  ReverseTaskRecord,
  SelectedAttachment
} from '../../protocol.ts'
import { discoverSessionArtifacts, queryArtifacts } from '../artifacts/service.ts'
import { extractTurnAnswerMarkdown } from '../awp/extractor.ts'
import { parseAwpResponse, parseAwpReverseRequest } from '../awp/parser.ts'
import { buildAwpReverseReplyPrompt } from '../awp/protocol-template.ts'
import { filterArtifactsForTurn } from '../awp/runner.ts'
import { inspectChatGptPreflight } from '../awp/session-guard.ts'
import type { AwpRuntimeContext } from '../awp/types.ts'
import { waitForChatGptTurnCompletion } from '../awp/watcher.ts'
import { backfillToAi } from '../browser.ts'
import { jsonSafe } from '../cli.ts'
import { authorizeFile } from '../files.ts'
import { enforceWorkspaceOutboundPolicy, getWorkspaceOutboundPolicy } from '../outbound-policy.ts'
import { isSessionLockValid, releaseSessionLock } from '../session-lock.ts'
import { listCliTabs, resolveWorkspaceMapping, workspaceSwitchSeq } from '../workspace.ts'
import { collabStatusText, isTerminalCollabStatus, listCollabRecords, patchCollabRecord, sanitizeCollabSummary } from '../collab/store.ts'
import {
  isReverseRequestProcessed,
  listReverseBindings,
  listReverseTasks,
  markReverseRequestProcessed,
  upsertReverseTask
} from './store.ts'
import {
  DEFAULT_COLLAB_TOTAL_TIMEOUT_MS,
  DEFAULT_MAX_REVERSE_ROUNDS,
  HARD_MAX_REVERSE_ROUNDS,
  isReadOnlyReverseRequestType,
  type PendingSceneBTask
} from './types.ts'

const MIN_TIMEOUT_MS = 1_000
const MAX_TIMEOUT_MS = DEFAULT_COLLAB_TOTAL_TIMEOUT_MS

const pendingSceneBTasks = new Map<string, PendingSceneBTask>()
const pendingExpiryTimers = new Map<string, ReturnType<typeof setTimeout>>()
const stoppedWorkspaces = new Set<string>()
let sceneBHealthTimer: ReturnType<typeof setInterval> | null = null
let sceneBHealthInFlight = false
const SCENE_B_HEALTH_INTERVAL_MS = 5000

// Track active Scene A running agents (populated in P06.3)
export interface ActiveSceneAAgent {
  agentRequestId: string
  workspaceId: string
  sessionUrl: string
  sessionId: string
  agentId: string
  startedAt: number
  stopped?: boolean
}
const activeSceneAAgents = new Map<string, ActiveSceneAAgent>()

export function isSceneATaskStopped(agentRequestId: string): boolean {
  return activeSceneAAgents.get(agentRequestId)?.stopped === true
}

export function stopActiveSceneAAgentsForSession(workspaceId: string, sessionUrl: string): ActiveSceneAAgent[] {
  const affected: ActiveSceneAAgent[] = []
  for (const agent of activeSceneAAgents.values()) {
    if (agent.workspaceId === workspaceId && agent.sessionUrl === sessionUrl) {
      agent.stopped = true
      affected.push(agent)
    }
  }
  return affected
}

// Read-only enforcement capability flag (verified empirically in P06.3)
let readOnlyEnforcementSupported = false
let readOnlyEnforcementNote =
  '尚未验证对独立 Agent 的硬性只读权限拦截，场景 A 默认仅以“请求识别 + 用户确认”模式运行，不开放无人值守自动执行。'

export function setReadOnlyEnforcementStatus(supported: boolean, note: string): void {
  readOnlyEnforcementSupported = supported
  readOnlyEnforcementNote = note
}

export function getReadOnlyEnforcementStatus(): { supported: boolean; note: string } {
  return { supported: readOnlyEnforcementSupported, note: readOnlyEnforcementNote }
}

export function registerActiveSceneAAgent(entry: ActiveSceneAAgent): void {
  activeSceneAAgents.set(entry.agentRequestId, entry)
}

export function unregisterActiveSceneAAgent(agentRequestId: string): void {
  activeSceneAAgents.delete(agentRequestId)
}

export function isWorkspaceReverseStopped(workspaceId: string): boolean {
  return stoppedWorkspaces.has(workspaceId)
}

export function clearWorkspaceReverseStopped(workspaceId: string): void {
  stoppedWorkspaces.delete(workspaceId)
}

export function stopSceneBHealthWatcher(): void {
  if (sceneBHealthTimer) {
    clearInterval(sceneBHealthTimer)
    sceneBHealthTimer = null
  }
  sceneBHealthInFlight = false
}

export async function checkSceneBPendingTabsAlive(orca: OrcaWorkerApi): Promise<number> {
  if (pendingSceneBTasks.size === 0) {
    stopSceneBHealthWatcher()
    return 0
  }
  let closedCount = 0
  const byWs = new Map<string, PendingSceneBTask[]>()
  for (const task of pendingSceneBTasks.values()) {
    if (task.status !== 'pending') continue
    const arr = byWs.get(task.workspaceId) ?? []
    arr.push(task)
    byWs.set(task.workspaceId, arr)
  }
  for (const [wsId, tasks] of byWs.entries()) {
    const mapped = await resolveWorkspaceMapping(orca, wsId).catch(() => ({ ok: false as const }))
    if (!mapped.ok || !('value' in mapped)) continue
    const listed = await listCliTabs(mapped.value).catch(() => ({ ok: false as const, tabs: [] }))
    if (!listed.ok) continue // Transient CLI error: do NOT falsely treat tab as closed!
    const openPageIds = new Set(listed.tabs.map((t) => t.browserPageId))
    const now = Date.now()
    for (const task of tasks) {
      if (!openPageIds.has(task.browserPageId)) {
        task.status = 'cancelled'
        clearExpiryTimer(task.agentRequestId)
        pendingSceneBTasks.delete(task.agentRequestId)
        releaseSessionLock(task.lockToken)
        closedCount += 1
        await upsertReverseTask(orca, {
          agentRequestId: task.agentRequestId,
          parentRequestId: task.parentRequestId,
          scene: 'B',
          workspaceId: task.workspaceId,
          sessionUrl: task.sessionUrl,
          browserPageId: task.browserPageId,
          turnKey: task.expectedLastTurnKey,
          type: task.pendingAction.type,
          task: task.pendingAction.task,
          contextNeeded: task.pendingAction.contextNeeded,
          expectedFormat: task.pendingAction.expectedFormat,
          constraints: task.pendingAction.constraints,
          status: 'failed',
          round: task.round,
          maxRounds: task.maxRounds,
          message: '等待补充信息期间目标 ChatGPT 标签页已关闭，已自动释放会话锁。',
          createdAt: task.chainStartedAt,
          updatedAt: now
        }).catch(() => undefined)
        await patchCollabRecord(orca, task.workspaceId, task.parentRequestId, (prev) => ({
          ...prev,
          status: 'failed',
          statusText: collabStatusText('failed'),
          updatedAt: now,
          endedAt: now,
          durationMs: Math.max(0, now - prev.startedAt),
          steps: [...prev.steps, { at: now, label: '目标 ChatGPT 标签页已关闭，协作中止' }],
          debug: { ...prev.debug, errorCode: 'session_tab_closed' }
        })).catch(() => undefined)
        orca.log(`reverse.sceneB.tab_closed id=${task.agentRequestId} pageId=${task.browserPageId}`)
      }
    }
  }
  if (pendingSceneBTasks.size === 0) stopSceneBHealthWatcher()
  return closedCount
}

function ensureSceneBHealthWatcher(orca: OrcaWorkerApi): void {
  if (process.env.ORCA_PLUGIN_TEST || process.env.NODE_TEST_CONTEXT !== undefined) return
  if (sceneBHealthTimer) return
  sceneBHealthTimer = setInterval(() => {
    if (sceneBHealthInFlight) return
    sceneBHealthInFlight = true
    void checkSceneBPendingTabsAlive(orca)
      .catch(() => undefined)
      .finally(() => {
        sceneBHealthInFlight = false
      })
  }, SCENE_B_HEALTH_INTERVAL_MS)
  if (typeof sceneBHealthTimer.unref === 'function') sceneBHealthTimer.unref()
}

export function resetReverseServiceForTest(): void {
  stopSceneBHealthWatcher()
  for (const timer of pendingExpiryTimers.values()) clearTimeout(timer)
  pendingExpiryTimers.clear()
  for (const task of pendingSceneBTasks.values()) {
    releaseSessionLock(task.lockToken)
  }
  pendingSceneBTasks.clear()
  activeSceneAAgents.clear()
  stoppedWorkspaces.clear()
}

export function clampMaxReverseRounds(raw?: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_MAX_REVERSE_ROUNDS
  return Math.max(1, Math.min(HARD_MAX_REVERSE_ROUNDS, Math.floor(raw)))
}

function clearExpiryTimer(agentRequestId: string): void {
  const t = pendingExpiryTimers.get(agentRequestId)
  if (t) {
    clearTimeout(t)
    pendingExpiryTimers.delete(agentRequestId)
  }
}

function scopedSceneBKey(parentRequestId: string, agentRequestId: string): string {
  return `b:${parentRequestId}:${agentRequestId}`
}

export async function registerPendingSceneBTask(
  orca: OrcaWorkerApi,
  task: PendingSceneBTask
): Promise<{ ok: true } | { ok: false; errorCode: AwpErrorCode; message: string }> {
  if (!isReadOnlyReverseRequestType(task.pendingAction.type)) {
    return {
      ok: false,
      errorCode: 'reverse_request_action_denied',
      message: 'AWP/1 双向协作仅允许六类只读调查；通用研发任务需由用户在 ChatGPT 中通过 /awb 显式触发并在面板确认后执行。'
    }
  }
  if (pendingSceneBTasks.has(task.agentRequestId)) {
    return {
      ok: false,
      errorCode: 'reverse_request_already_completed',
      message: `反向请求 id="${task.agentRequestId}" 已存在，拒绝重复注册。`
    }
  }
  const already = await isReverseRequestProcessed(
    orca,
    scopedSceneBKey(task.parentRequestId, task.agentRequestId),
    task.expectedLastTurnKey
  )
  if (already) {
    return {
      ok: false,
      errorCode: 'reverse_request_already_completed',
      message: `反向请求 id="${task.agentRequestId}" 已在当前任务中处理过，拒绝重复执行。`
    }
  }

  pendingSceneBTasks.set(task.agentRequestId, task)
  clearWorkspaceReverseStopped(task.workspaceId)

  const record: ReverseTaskRecord = {
    agentRequestId: task.agentRequestId,
    parentRequestId: task.parentRequestId,
    scene: 'B',
    workspaceId: task.workspaceId,
    sessionUrl: task.sessionUrl,
    browserPageId: task.browserPageId,
    turnKey: task.expectedLastTurnKey,
    type: task.pendingAction.type,
    task: task.pendingAction.task,
    contextNeeded: task.pendingAction.contextNeeded,
    expectedFormat: task.pendingAction.expectedFormat,
    constraints: task.pendingAction.constraints,
    status: 'awaiting_completion',
    round: task.round,
    maxRounds: task.maxRounds,
    message: `等待原 Agent 完成只读调查并调用 complete_task（第 ${task.round}/${task.maxRounds} 轮）。`,
    createdAt: Date.now(),
    updatedAt: Date.now()
  }
  await upsertReverseTask(orca, record)

  const ttlMs = Math.max(1000, task.chainDeadlineAt - Date.now())
  const timer = setTimeout(() => {
    const cur = pendingSceneBTasks.get(task.agentRequestId)
    if (cur && cur.status === 'pending') {
      cur.status = 'expired'
      pendingSceneBTasks.delete(task.agentRequestId)
      pendingExpiryTimers.delete(task.agentRequestId)
      releaseSessionLock(cur.lockToken)
      const nowExp = Date.now()
      void upsertReverseTask(orca, {
        ...record,
        status: 'stopped',
        message: '反向协作链超过总时限，已自动释放会话锁。',
        updatedAt: nowExp
      }).catch(() => undefined)
      void patchCollabRecord(orca, task.workspaceId, task.parentRequestId, (prev) => ({
        ...prev,
        status: 'stopped',
        statusText: collabStatusText('stopped'),
        updatedAt: nowExp,
        endedAt: nowExp,
        durationMs: Math.max(0, nowExp - prev.startedAt),
        steps: [...prev.steps, { at: nowExp, label: '协作总时限已到，已自动释放会话锁' }]
      })).catch(() => undefined)
      orca.log(`reverse.sceneB.expired id=${task.agentRequestId}`)
    }
  }, ttlMs)
  if (typeof timer.unref === 'function') timer.unref()
  pendingExpiryTimers.set(task.agentRequestId, timer)
  ensureSceneBHealthWatcher(orca)

  orca.log(`reverse.sceneB.registered id=${task.agentRequestId} parent=${task.parentRequestId} round=${task.round}/${task.maxRounds}`)
  return { ok: true }
}

export function getPendingSceneBTask(agentRequestId: string): PendingSceneBTask | undefined {
  return pendingSceneBTasks.get(agentRequestId)
}

export async function stopReverseCollaboration(
  orca: OrcaWorkerApi,
  options: { workspaceId?: string; sessionUrl?: string } = {}
): Promise<{
  ok: true
  stoppedSceneB: number
  stoppedSceneA: number
  stillRunningAgents: { agentRequestId: string; sessionId: string; agentId: string }[]
  message: string
}> {
  const { workspaceId, sessionUrl } = options
  if (workspaceId) stoppedWorkspaces.add(workspaceId)

  let stoppedSceneB = 0
  const now = Date.now()
  for (const [id, task] of [...pendingSceneBTasks.entries()]) {
    if (workspaceId && task.workspaceId !== workspaceId) continue
    if (sessionUrl && task.sessionUrl !== sessionUrl) continue
    task.status = 'cancelled'
    clearExpiryTimer(id)
    pendingSceneBTasks.delete(id)
    releaseSessionLock(task.lockToken)
    stoppedSceneB += 1
    await upsertReverseTask(orca, {
      agentRequestId: task.agentRequestId,
      parentRequestId: task.parentRequestId,
      scene: 'B',
      workspaceId: task.workspaceId,
      sessionUrl: task.sessionUrl,
      browserPageId: task.browserPageId,
      turnKey: task.expectedLastTurnKey,
      type: task.pendingAction.type,
      task: task.pendingAction.task,
      contextNeeded: task.pendingAction.contextNeeded,
      expectedFormat: task.pendingAction.expectedFormat,
      constraints: task.pendingAction.constraints,
      status: 'stopped',
      round: task.round,
      maxRounds: task.maxRounds,
      message: '用户已触发停止协作，会话锁已释放。',
      createdAt: task.chainStartedAt,
      updatedAt: now
    })
    await patchCollabRecord(orca, task.workspaceId, task.parentRequestId, (prev) => ({
      ...prev,
      status: 'stopped',
      statusText: collabStatusText('stopped'),
      updatedAt: now,
      endedAt: now,
      durationMs: Math.max(0, now - prev.startedAt),
      steps: [...prev.steps, { at: now, label: '用户已停止本次协作' }]
    })).catch(() => undefined)
  }

  let stoppedSceneA = 0
  const stillRunningAgents: { agentRequestId: string; sessionId: string; agentId: string }[] = []
  const allTasks = await listReverseTasks(orca, workspaceId)
  for (const rec of allTasks) {
    if (sessionUrl && rec.sessionUrl !== sessionUrl) continue
    if (rec.status === 'pending_confirmation') {
      stoppedSceneA += 1
      await upsertReverseTask(orca, {
        ...rec,
        status: 'stopped',
        message: '用户已停止协作，待确认请求已取消。',
        updatedAt: now
      })
    } else if (rec.status === 'running_agent') {
      const active = activeSceneAAgents.get(rec.agentRequestId)
      if (active) {
        stillRunningAgents.push({
          agentRequestId: active.agentRequestId,
          sessionId: active.sessionId,
          agentId: active.agentId
        })
        // Honestly report agent_still_running because Orca CLI cannot force-kill a running chat agent turn
        await upsertReverseTask(orca, {
          ...rec,
          status: 'agent_still_running',
          message: '已停止后续调度与自动回传，但独立 Agent 仍在后台运行中（无法强制中断，结果不会自动回传）。',
          updatedAt: now
        })
      } else {
        stoppedSceneA += 1
        await upsertReverseTask(orca, {
          ...rec,
          status: 'stopped',
          message: '用户已停止协作。',
          updatedAt: now
        })
      }
    }
  }

  const msg =
    stillRunningAgents.length > 0
      ? `已停止后续调度与自动回传（释放 ${stoppedSceneB} 个等待中的双向会话）；另有 ${stillRunningAgents.length} 个独立 Agent 仍在运行中，已如实标记为 agent_still_running。`
      : `已停止双向协作（释放 ${stoppedSceneB} 个等待会话，取消 ${stoppedSceneA} 个待处理请求）。`

  orca.log(`reverse.stop ws=${workspaceId ?? '*'} sceneB=${stoppedSceneB} sceneA=${stoppedSceneA} stillRunning=${stillRunningAgents.length}`)
  return jsonSafe({
    ok: true,
    stoppedSceneB,
    stoppedSceneA,
    stillRunningAgents,
    message: msg
  })
}

/**
 * Stops ONLY one explicitly targeted task without closing session collaboration authorization
 * and without affecting other sessions or workspaces. Never guesses when multiple active tasks exist.
 */
export async function stopSingleReverseTask(
  orca: OrcaWorkerApi,
  options: { workspaceId: string; taskId?: string }
): Promise<{
  ok: boolean
  errorCode?: string
  stoppedTaskId?: string
  stillRunningAgent?: { agentRequestId: string; sessionId: string; agentId: string }
  candidates?: { id: string; label: string; statusText: string }[]
  message: string
}> {
  const workspaceId = options.workspaceId.trim()
  const requestedId = options.taskId?.trim() || ''
  if (!workspaceId) {
    return jsonSafe({ ok: false, errorCode: 'invalid_params', message: 'workspaceId 不能为空。' })
  }

  // Collect active tasks in this workspace
  const activeCandidates: { id: string; label: string; statusText: string; scene: 'A' | 'B'; pendingB?: PendingSceneBTask }[] = []
  for (const task of pendingSceneBTasks.values()) {
    if (task.workspaceId === workspaceId && (task.status === 'pending' || task.status === 'completing')) {
      activeCandidates.push({
        id: task.parentRequestId,
        label: sanitizeCollabSummary(task.pendingAction.task),
        statusText: '等待原 Agent 补充信息',
        scene: 'B',
        pendingB: task
      })
    }
  }
  const allTasks = await listReverseTasks(orca, workspaceId)
  for (const rec of allTasks) {
    if (rec.scene === 'A' && (rec.status === 'pending_confirmation' || rec.status === 'running_agent')) {
      activeCandidates.push({
        id: rec.agentRequestId,
        label: sanitizeCollabSummary(rec.task),
        statusText: rec.status === 'running_agent' ? '独立 Agent 正在调查' : '等待用户确认',
        scene: 'A'
      })
    }
  }

  let target = requestedId
    ? activeCandidates.find((c) => c.id === requestedId || c.pendingB?.agentRequestId === requestedId)
    : undefined

  if (!requestedId) {
    if (activeCandidates.length === 0) {
      // Check if there is any non-terminal CollabRecord (e.g. waiting_chatgpt)
      const records = await listCollabRecords(orca, workspaceId)
      const activeRecs = records.filter((r) => !isTerminalCollabStatus(r.status))
      if (activeRecs.length === 0) {
        return jsonSafe({ ok: false, errorCode: 'no_active_task', message: '当前工作区没有正在进行的协作任务。' })
      }
      return jsonSafe({
        ok: false,
        errorCode: 'ambiguous_target',
        candidates: activeRecs.map((r) => ({ id: r.id, label: r.summary, statusText: r.statusText })),
        message: '当前存在进行中的任务，请在协作记录中明确指定要停止的任务。'
      })
    }
    if (activeCandidates.length > 1) {
      return jsonSafe({
        ok: false,
        errorCode: 'ambiguous_target',
        candidates: activeCandidates.map((c) => ({ id: c.id, label: c.label, statusText: c.statusText })),
        message: `当前工作区有 ${activeCandidates.length} 个进行中的协作任务，请明确选择要停止的任务（不会默认停止全部任务）。`
      })
    }
    target = activeCandidates[0]
  }

  if (!target) {
    return jsonSafe({ ok: false, errorCode: 'task_not_found', message: `未找到可停止的活跃任务：${requestedId}` })
  }

  const now = Date.now()
  if (target.scene === 'B' && target.pendingB) {
    const task = target.pendingB
    task.status = 'cancelled'
    clearExpiryTimer(task.agentRequestId)
    pendingSceneBTasks.delete(task.agentRequestId)
    releaseSessionLock(task.lockToken)
    await upsertReverseTask(orca, {
      agentRequestId: task.agentRequestId,
      parentRequestId: task.parentRequestId,
      scene: 'B',
      workspaceId: task.workspaceId,
      sessionUrl: task.sessionUrl,
      browserPageId: task.browserPageId,
      turnKey: task.expectedLastTurnKey,
      type: task.pendingAction.type,
      task: task.pendingAction.task,
      contextNeeded: task.pendingAction.contextNeeded,
      expectedFormat: task.pendingAction.expectedFormat,
      constraints: task.pendingAction.constraints,
      status: 'stopped',
      round: task.round,
      maxRounds: task.maxRounds,
      message: '已停止当前任务并释放会话锁（未关闭会话协作授权）。',
      createdAt: task.chainStartedAt,
      updatedAt: now
    })
    await patchCollabRecord(orca, workspaceId, task.parentRequestId, (prev) => ({
      ...prev,
      status: 'stopped',
      statusText: collabStatusText('stopped'),
      updatedAt: now,
      endedAt: now,
      durationMs: Math.max(0, now - prev.startedAt),
      steps: [...prev.steps, { at: now, label: '已停止当前任务（未更改会话授权）' }]
    })).catch(() => undefined)
    return jsonSafe({
      ok: true,
      stoppedTaskId: task.parentRequestId,
      message: '已停止当前协作任务并释放会话锁（会话协作授权保持不变）。'
    })
  }

  // Scene A single task stop (does NOT set stoppedWorkspaces globally and does NOT disable binding!)
  const rec = allTasks.find((t) => t.agentRequestId === target!.id)
  if (!rec) return jsonSafe({ ok: false, errorCode: 'task_not_found', message: '未找到目标任务记录。' })

  const activeAgent = activeSceneAAgents.get(rec.agentRequestId)
  if (activeAgent) {
    // Mark stopped for this single task via a per-task flag in activeSceneAAgents
    activeAgent.stopped = true
    await upsertReverseTask(orca, {
      ...rec,
      status: 'agent_still_running',
      message: '已停止当前任务的后续回传，但独立 Agent 仍在后台运行中（无法强制中断，未关闭会话协作授权）。',
      updatedAt: now
    })
    await patchCollabRecord(orca, workspaceId, rec.agentRequestId, (prev) => ({
      ...prev,
      status: 'agent_still_running',
      statusText: collabStatusText('agent_still_running'),
      updatedAt: now,
      endedAt: now,
      durationMs: Math.max(0, now - prev.startedAt),
      steps: [...prev.steps, { at: now, label: '已停止回传，但独立 Agent 仍在运行' }]
    })).catch(() => undefined)
    return jsonSafe({
      ok: true,
      stoppedTaskId: rec.agentRequestId,
      stillRunningAgent: {
        agentRequestId: activeAgent.agentRequestId,
        sessionId: activeAgent.sessionId,
        agentId: activeAgent.agentId
      },
      message: '已停止该任务的后续回传；独立 Agent 仍在后台运行中，已如实标记为运行状态（未关闭会话协作授权）。'
    })
  }

  await upsertReverseTask(orca, {
    ...rec,
    status: 'stopped',
    message: '已取消该待确认任务（未关闭会话协作授权）。',
    updatedAt: now
  })
  await patchCollabRecord(orca, workspaceId, rec.agentRequestId, (prev) => ({
    ...prev,
    status: 'stopped',
    statusText: collabStatusText('stopped'),
    updatedAt: now,
    endedAt: now,
    durationMs: Math.max(0, now - prev.startedAt),
    steps: [...prev.steps, { at: now, label: '已取消该任务（未更改会话授权）' }]
  })).catch(() => undefined)
  return jsonSafe({
    ok: true,
    stoppedTaskId: rec.agentRequestId,
    message: '已停止该任务（会话协作授权保持不变）。'
  })
}

export async function getReverseStatus(orca: OrcaWorkerApi, workspaceId: string): Promise<ReverseStatusResult> {
  const [policy, bindings, tasks] = await Promise.all([
    getWorkspaceOutboundPolicy(orca, workspaceId),
    listReverseBindings(orca, workspaceId),
    listReverseTasks(orca, workspaceId)
  ])
  let activeSceneBCount = 0
  for (const t of pendingSceneBTasks.values()) {
    if (t.workspaceId === workspaceId && (t.status === 'pending' || t.status === 'completing')) {
      activeSceneBCount += 1
    }
  }
  return jsonSafe({
    ok: true,
    workspaceId,
    policy,
    readOnlyEnforcementSupported,
    readOnlyEnforcementNote,
    bindings,
    tasks,
    activeSceneBCount,
    stopped: stoppedWorkspaces.has(workspaceId)
  })
}

export async function completeReverseTask(
  ctx: AwpRuntimeContext,
  rawInput: unknown,
  callerKey: string
): Promise<AwpTaskOutput> {
  const startedAt = Date.now()
  const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {}
  const workspaceId = typeof input.workspaceId === 'string' ? input.workspaceId.trim() : ''
  const agentRequestId = typeof input.agentRequestId === 'string' ? input.agentRequestId.trim() : ''
  const taskStatus =
    input.status === 'completed' || input.status === 'failed' || input.status === 'denied' ? input.status : null
  const content = typeof input.content === 'string' ? input.content : ''
  const reason = typeof input.reason === 'string' ? input.reason : ''

  const fail = (
    requestId: string,
    status: AwpTaskOutput['status'],
    errorCode: AwpErrorCode,
    message: string,
    extra: Partial<AwpTaskOutput> = {}
  ): AwpTaskOutput =>
    jsonSafe({
      ok: false,
      status,
      requestId,
      platform: 'chatgpt',
      artifacts: [],
      ...extra,
      errorCode,
      message,
      durationMs: Date.now() - startedAt
    })

  if (!workspaceId) return fail(agentRequestId || 'unknown', 'failed', 'invalid_params', 'workspaceId 不能为空。')
  if (!agentRequestId) return fail('unknown', 'failed', 'invalid_params', 'agentRequestId 不能为空。')
  if (!taskStatus) {
    return fail(agentRequestId, 'failed', 'invalid_params', 'status 必须是 completed、failed 或 denied。')
  }

  const pending = pendingSceneBTasks.get(agentRequestId)
  if (!pending) {
    const processed = await isReverseRequestProcessed(ctx.orca, agentRequestId)
    if (processed) {
      return fail(
        agentRequestId,
        'failed',
        'reverse_request_already_completed',
        `反向请求 id="${agentRequestId}" 已完成或已处理，拒绝重复提交。`
      )
    }
    return fail(
      agentRequestId,
      'failed',
      'reverse_request_not_found',
      `未找到待处理的反向请求 id="${agentRequestId}"（可能已超时、已停止或插件已重启）。`
    )
  }

  const parentRequestId = pending.parentRequestId

  // Verify strict binding to original workspace and caller
  if (pending.workspaceId !== workspaceId || pending.callerKey !== callerKey) {
    return fail(
      parentRequestId,
      'failed',
      'reverse_caller_mismatch',
      `complete_task 必须由原发起请求的绑定工作区与调用方提交（已拒绝跨工作区或非原调用方提交）。`
    )
  }

  if (pending.status === 'completing') {
    return fail(parentRequestId, 'failed', 'session_busy', `反向请求 id="${agentRequestId}" 正在提交中，请勿重复调用。`)
  }
  if (pending.status === 'completed') {
    return fail(parentRequestId, 'failed', 'reverse_request_already_completed', `反向请求 id="${agentRequestId}" 已完成。`)
  }
  if (pending.status === 'cancelled' || isWorkspaceReverseStopped(workspaceId)) {
    clearExpiryTimer(agentRequestId)
    pendingSceneBTasks.delete(agentRequestId)
    releaseSessionLock(pending.lockToken)
    return fail(parentRequestId, 'interrupted', 'reverse_collab_stopped', '反向协作已被用户停止。')
  }
  if (pending.status === 'expired' || Date.now() >= pending.chainDeadlineAt || !isSessionLockValid(pending.lockToken)) {
    clearExpiryTimer(agentRequestId)
    pendingSceneBTasks.delete(agentRequestId)
    releaseSessionLock(pending.lockToken)
    return fail(parentRequestId, 'timeout', 'reverse_chain_timeout', '整条双向协作链已超过总时限或会话锁租约已过期，任务已中止。')
  }

  // Enforce workspace outbound policy on reply content + attachments BEFORE locking into completing state
  const rawAttachments = Array.isArray(input.attachments) ? input.attachments : []
  const attachmentPaths: string[] = []
  for (const item of rawAttachments) {
    const p =
      item && typeof item === 'object' && typeof (item as { path?: unknown }).path === 'string'
        ? (item as { path: string }).path.trim()
        : ''
    if (!p) return fail(parentRequestId, 'failed', 'invalid_params', '附件路径不能为空。')
    attachmentPaths.push(p)
  }

  const outboundCheck = await enforceWorkspaceOutboundPolicy(ctx.orca, {
    workspaceId,
    text: `${content}\n${reason}`,
    attachmentPaths
  })
  if (!outboundCheck.ok) {
    return fail(
      parentRequestId,
      'failed',
      outboundCheck.errorCode ?? 'outbound_policy_denied',
      outboundCheck.message ?? '工作区对外传输策略拒绝发送该回传内容。'
    )
  }

  const authorizedAttachments: SelectedAttachment[] = []
  for (const filePath of attachmentPaths) {
    const authRes = await authorizeFile(ctx.orca, {
      workspaceId,
      path: filePath,
      confirmOutside: false,
      source: 'manual'
    })
    if (authRes.status === 'confirmation_required') {
      return fail(parentRequestId, 'failed', 'attachment_outside_workspace_blocked', `拒绝上传工作区外文件：${filePath}`)
    }
    if (authRes.status === 'error' || !authRes.attachment) {
      return fail(parentRequestId, 'failed', 'attachment_failed', authRes.status === 'error' ? authRes.message : `附件不可用：${filePath}`)
    }
    authorizedAttachments.push(authRes.attachment)
  }

  pending.status = 'completing'
  let keepLockForNextRound = false

  const updateRecord = async (status: ReverseTaskRecord['status'], message: string) => {
    await upsertReverseTask(ctx.orca, {
      agentRequestId: pending.agentRequestId,
      parentRequestId: pending.parentRequestId,
      scene: 'B',
      workspaceId: pending.workspaceId,
      sessionUrl: pending.sessionUrl,
      browserPageId: pending.browserPageId,
      turnKey: pending.expectedLastTurnKey,
      type: pending.pendingAction.type,
      task: pending.pendingAction.task,
      contextNeeded: pending.pendingAction.contextNeeded,
      expectedFormat: pending.pendingAction.expectedFormat,
      constraints: pending.pendingAction.constraints,
      status,
      round: pending.round,
      maxRounds: pending.maxRounds,
      message,
      createdAt: pending.chainStartedAt,
      updatedAt: Date.now()
    })
  }

  try {
    // Verify session is still logged in, idle, AND unmodified by user while waiting
    const preflight = await inspectChatGptPreflight(pending.browserPageId, pending.sessionUrl)
    if (!preflight) {
      await updateRecord('failed', '无法定位原 ChatGPT 会话页面。')
      return fail(parentRequestId, 'failed', 'session_not_found', '无法定位原 ChatGPT 会话页面。')
    }
    if (!preflight.loggedIn) {
      await updateRecord('failed', 'ChatGPT 未登录。')
      return fail(parentRequestId, 'failed', 'not_logged_in', preflight.loginReason || 'ChatGPT 未登录。')
    }
    if (preflight.isGenerating) {
      await updateRecord('failed', '目标会话正在生成中。')
      return fail(parentRequestId, 'failed', 'still_generating', '目标会话仍在生成中，无法继续回传。')
    }

    const lastObservedTurnKey =
      preflight.baselineTurnKeys.length > 0 ? preflight.baselineTurnKeys[preflight.baselineTurnKeys.length - 1] : undefined
    if (lastObservedTurnKey && lastObservedTurnKey !== pending.expectedLastTurnKey) {
      await updateRecord('stopped', '等待补充信息期间检测到用户手动修改了会话上下文，已中止自动继续。')
      return fail(
        parentRequestId,
        'interrupted',
        'session_context_modified_by_user',
        `检测到等待期间 ChatGPT 会话被手动新增了消息（期望最后回合 ${pending.expectedLastTurnKey}，实际 ${lastObservedTurnKey}），已中止自动继续以防串台。`,
        {
          session: {
            browserPageId: pending.browserPageId,
            sessionUrl: preflight.url,
            ...(pending.conversationId ? { conversationId: pending.conversationId } : {}),
            mode: pending.sessionMode
          }
        }
      )
    }

    const remainingRounds = Math.max(0, pending.maxRounds - pending.round)
    const replyPrompt = buildAwpReverseReplyPrompt({
      parentRequestId,
      agentRequestId,
      status: taskStatus,
      content,
      reason,
      deliveryMode: pending.deliveryMode,
      format: pending.format,
      allowReverseRequest: pending.allowReverseRequest,
      remainingReverseRounds: remainingRounds
    })

    const baselineSwitchSeq = workspaceSwitchSeq()
    const sendRes = await backfillToAi(ctx.orca, {
      workspaceId,
      target: { browserPageId: pending.browserPageId, url: preflight.url },
      text: replyPrompt,
      attachments: authorizedAttachments,
      send: true,
      persistInstance: false,
      lockOwnerToken: pending.lockToken,
      scopeMode: 'bound_worktree'
    })

    const attachmentSummaries = sendRes.attachments.map((a) => ({
      path: a.path,
      name: a.name,
      status: a.status,
      ...(a.message ? { message: a.message } : {})
    }))

    if (sendRes.status === 'blocked') {
      const code: AwpErrorCode =
        sendRes.errorCode === 'existing_content'
          ? 'composer_not_empty'
          : sendRes.errorCode === 'session_busy'
            ? 'session_busy'
            : 'send_failed'
      await updateRecord('failed', sendRes.message)
      return fail(parentRequestId, 'failed', code, sendRes.message, { attachments: attachmentSummaries })
    }
    if (sendRes.status === 'interrupted') {
      await updateRecord('stopped', sendRes.message)
      return fail(parentRequestId, 'interrupted', 'page_switched_or_drifted', sendRes.message, { attachments: attachmentSummaries })
    }
    if (sendRes.send?.status === 'unknown') {
      await updateRecord('failed', sendRes.send.message || sendRes.message)
      return fail(parentRequestId, 'failed', 'send_unknown', sendRes.send.message || sendRes.message, { attachments: attachmentSummaries })
    }
    if (sendRes.status !== 'success' || sendRes.send?.status !== 'sent') {
      await updateRecord('failed', sendRes.message)
      return fail(parentRequestId, 'failed', 'send_failed', sendRes.message, { attachments: attachmentSummaries })
    }

    // Mark this (parentRequestId, agentRequestId) pair as processed right after confirmed send to prevent duplicate sends
    await markReverseRequestProcessed(ctx.orca, scopedSceneBKey(parentRequestId, agentRequestId), pending.expectedLastTurnKey)
    const sentAt = Date.now()
    await patchCollabRecord(ctx.orca, workspaceId, parentRequestId, (prev) => ({
      ...prev,
      status: 'sending_back',
      statusText: collabStatusText('sending_back'),
      updatedAt: sentAt,
      steps: [...prev.steps, { at: sentAt, label: taskStatus === 'completed' ? '本地 Agent 已补充信息，等待 ChatGPT 继续回答' : '本地 Agent 已反馈调查状态' }]
    })).catch(() => undefined)

    const postSendUrl = sendRes.send.finalUrl || preflight.url
    const reqTimeout =
      typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs)
        ? Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.floor(input.timeoutMs)))
        : 180_000
    const remainingChainMs = Math.max(MIN_TIMEOUT_MS, pending.chainDeadlineAt - Date.now())
    const effectiveTimeoutMs = Math.min(reqTimeout, remainingChainMs)

    const waitRes = await waitForChatGptTurnCompletion({
      ctx,
      workspaceId,
      pageId: pending.browserPageId,
      sessionMode: 'reuse',
      initialUrl: postSendUrl,
      requestId: agentRequestId, // Anchors on agent_reply_for="<agentRequestId>"
      baselineTurnKeys: preflight.baselineTurnKeys,
      baselineSwitchSeq,
      lockToken: pending.lockToken,
      timeoutMs: effectiveTimeoutMs,
      scopeMode: 'bound_worktree'
    })

    const sessionMeta = {
      browserPageId: pending.browserPageId,
      sessionUrl: waitRes.finalUrl,
      ...(waitRes.conversationId || pending.conversationId
        ? { conversationId: waitRes.conversationId || pending.conversationId }
        : {}),
      mode: pending.sessionMode,
      ...(waitRes.turnKey ? { turnKey: waitRes.turnKey } : {})
    }

    if (!waitRes.ok || !waitRes.turnKey) {
      await updateRecord('failed', waitRes.message)
      return fail(
        parentRequestId,
        waitRes.status === 'completed' ? 'failed' : waitRes.status,
        Date.now() >= pending.chainDeadlineAt ? 'reverse_chain_timeout' : (waitRes.errorCode ?? 'task_timeout'),
        waitRes.message,
        { session: sessionMeta, attachments: attachmentSummaries }
      )
    }

    const extracted = await extractTurnAnswerMarkdown(pending.browserPageId, waitRes.turnKey, waitRes.finalUrl)
    if (!extracted.ok) {
      await updateRecord('failed', extracted.message || '提取继续回答失败。')
      return fail(parentRequestId, 'failed', 'turn_not_matched', extracted.message || '提取目标回合回复失败。', {
        session: sessionMeta,
        attachments: attachmentSummaries
      })
    }

    // Check if ChatGPT issued another reverse request in this continuation turn
    const revParsed = parseAwpReverseRequest({
      answerText: extracted.markdown,
      expectedParentRequestId: parentRequestId
    })
    if (revParsed.found) {
      if (!revParsed.ok || !revParsed.request) {
        await updateRecord('failed', revParsed.message ?? '反向请求格式无效或越权。')
        return fail(parentRequestId, 'failed', revParsed.errorCode ?? 'reverse_request_invalid', revParsed.message ?? '反向请求无效。', {
          session: sessionMeta,
          attachments: attachmentSummaries
        })
      }
      if (!isReadOnlyReverseRequestType(revParsed.request.type)) {
        const msg = 'AWP/1 双向协作仅允许六类只读调查；通用研发任务需由用户在 ChatGPT 中通过 /awb 显式触发并在面板确认后执行。'
        await updateRecord('failed', msg)
        return fail(parentRequestId, 'failed', 'reverse_request_action_denied', msg, {
          session: sessionMeta,
          attachments: attachmentSummaries
        })
      }
      if (!pending.allowReverseRequest || pending.round >= pending.maxRounds) {
        await updateRecord('stopped', `已达到最大双向协作轮数上限（${pending.maxRounds} 轮），停止继续。`)
        return fail(
          parentRequestId,
          'failed',
          'reverse_round_limit_exceeded',
          `ChatGPT 再次发起反向请求，但已达到最大协作轮数上限（${pending.maxRounds} 轮），已停止协作。`,
          { session: sessionMeta, attachments: attachmentSummaries }
        )
      }
      if (Date.now() >= pending.chainDeadlineAt) {
        await updateRecord('stopped', '整条双向协作链已超时（10 分钟上限）。')
        return fail(parentRequestId, 'timeout', 'reverse_chain_timeout', '整条双向协作链已超过 10 分钟总时限。', {
          session: sessionMeta,
          attachments: attachmentSummaries
        })
      }

      const nextRound = pending.round + 1
      const nextAction = {
        agentRequestId: revParsed.request.agentRequestId,
        parentRequestId,
        type: revParsed.request.type,
        task: revParsed.request.task,
        contextNeeded: revParsed.request.contextNeeded,
        expectedFormat: revParsed.request.format,
        constraints: revParsed.request.constraints,
        round: nextRound,
        maxRounds: pending.maxRounds,
        chainDeadlineAt: pending.chainDeadlineAt,
        sessionUrl: waitRes.finalUrl,
        browserPageId: pending.browserPageId
      }

      const regNext = await registerPendingSceneBTask(ctx.orca, {
        ...pending,
        agentRequestId: revParsed.request.agentRequestId,
        sessionUrl: waitRes.finalUrl,
        ...(waitRes.conversationId ? { conversationId: waitRes.conversationId } : {}),
        expectedLastTurnKey: waitRes.turnKey,
        round: nextRound,
        pendingAction: nextAction,
        status: 'pending'
      })
      if (!regNext.ok) {
        await updateRecord('failed', regNext.message)
        return fail(parentRequestId, 'failed', regNext.errorCode, regNext.message, {
          session: sessionMeta,
          attachments: attachmentSummaries
        })
      }

      keepLockForNextRound = true
      const nextAt = Date.now()
      await patchCollabRecord(ctx.orca, workspaceId, parentRequestId, (prev) => ({
        ...prev,
        sessionUrl: waitRes.finalUrl,
        status: 'agent_investigating',
        statusText: collabStatusText('agent_investigating'),
        updatedAt: nextAt,
        steps: [...prev.steps, { at: nextAt, label: `ChatGPT 发起第 ${nextRound} 轮补充请求：${sanitizeCollabSummary(nextAction.task)}` }]
      })).catch(() => undefined)
      await updateRecord('completed', `第 ${pending.round} 轮已回传；ChatGPT 发起第 ${nextRound} 轮调查请求。`)
      return jsonSafe({
        ok: true,
        status: 'requires_action',
        requestId: parentRequestId,
        platform: 'chatgpt',
        session: sessionMeta,
        pendingAction: nextAction,
        artifacts: [],
        ...(attachmentSummaries.length > 0 ? { attachments: attachmentSummaries } : {}),
        message: `ChatGPT 需要进一步本地只读调查（第 ${nextRound}/${pending.maxRounds} 轮）：${nextAction.task}`,
        durationMs: Date.now() - startedAt
      })
    }

    // Discover & associate P01 artifacts for the final continuation turn
    await discoverSessionArtifacts(
      { orca: ctx.orca },
      { workspaceId, browserPageId: pending.browserPageId, url: waitRes.finalUrl, mode: 'auto' }
    )
    const listed = await queryArtifacts(
      { orca: ctx.orca },
      { scope: 'current', workspaceId, sessionUrl: waitRes.finalUrl }
    )
    const sessionRecords = listed.groups.flatMap((g) => g.artifacts)
    const filtered = filterArtifactsForTurn(sessionRecords, waitRes.turnKey)
    if (!filtered.ok) {
      await updateRecord('failed', filtered.message)
      return fail(parentRequestId, 'failed', filtered.errorCode, filtered.message, {
        session: sessionMeta,
        attachments: attachmentSummaries
      })
    }
    const taskArtifacts = filtered.artifacts

    const parsed = parseAwpResponse({
      answerText: extracted.markdown,
      requestId: parentRequestId,
      deliveryMode: pending.deliveryMode,
      expectedFormat: pending.format,
      hasTaskArtifacts: taskArtifacts.length > 0
    })

    if (pending.deliveryMode === 'artifact') {
      if (taskArtifacts.length === 0) {
        await updateRecord('failed', '纯产物任务未发现新产物。')
        return fail(parentRequestId, 'failed', 'no_result_produced', '纯产物任务未在当前回合发现新生成的图片或可下载文件。', {
          session: sessionMeta,
          attachments: attachmentSummaries
        })
      }
      await updateRecord('completed', `双向协作完成，发现 ${taskArtifacts.length} 项产物。`)
      return jsonSafe({
        ok: true,
        status: 'completed',
        requestId: parentRequestId,
        platform: 'chatgpt',
        session: sessionMeta,
        ...(parsed.ok && parsed.protocolMatched
          ? {
              result: {
                ...(parsed.format ? { format: parsed.format } : {}),
                ...(parsed.content !== undefined ? { content: parsed.content } : {}),
                ...(parsed.json !== undefined ? { json: parsed.json } : {}),
                protocolMatched: true
              }
            }
          : { result: { protocolMatched: false } }),
        artifacts: taskArtifacts,
        ...(attachmentSummaries.length > 0 ? { attachments: attachmentSummaries } : {}),
        message: `双向协作完成：发现 ${taskArtifacts.length} 项本次任务产物。`,
        durationMs: Date.now() - startedAt
      })
    }

    if (!parsed.ok || !parsed.protocolMatched) {
      await updateRecord('failed', parsed.message ?? '协议解析失败。')
      return fail(parentRequestId, 'failed', parsed.errorCode ?? 'protocol_marker_missing', parsed.message ?? '协议解析失败。', {
        session: sessionMeta,
        artifacts: taskArtifacts,
        attachments: attachmentSummaries
      })
    }

    if (pending.deliveryMode === 'mixed' && taskArtifacts.length === 0) {
      await updateRecord('failed', '混合交付任务未发现新产物。')
      return fail(parentRequestId, 'failed', 'no_result_produced', '混合交付任务已提取协议文本，但未在当前回合发现新生成的产物。', {
        session: sessionMeta,
        result: {
          ...(parsed.format ? { format: parsed.format } : {}),
          ...(parsed.content !== undefined ? { content: parsed.content } : {}),
          ...(parsed.json !== undefined ? { json: parsed.json } : {}),
          protocolMatched: true
        },
        artifacts: [],
        attachments: attachmentSummaries
      })
    }

    await updateRecord('completed', '双向协作完成，已提取最终有效协议结果。')
    const doneAt = Date.now()
    await patchCollabRecord(ctx.orca, workspaceId, parentRequestId, (prev) => ({
      ...prev,
      sessionUrl: waitRes.finalUrl,
      status: 'completed',
      statusText: collabStatusText('completed'),
      artifactCount: taskArtifacts.length,
      updatedAt: doneAt,
      endedAt: doneAt,
      durationMs: Math.max(0, doneAt - prev.startedAt),
      steps: [
        ...prev.steps,
        { at: doneAt, label: taskArtifacts.length > 0 ? `ChatGPT 返回最终结果（含 ${taskArtifacts.length} 项产物）` : 'ChatGPT 返回最终结果' }
      ],
      debug: { ...prev.debug, turnKey: waitRes.turnKey }
    })).catch(() => undefined)
    return jsonSafe({
      ok: true,
      status: 'completed',
      requestId: parentRequestId,
      platform: 'chatgpt',
      session: sessionMeta,
      result: {
        ...(parsed.format ? { format: parsed.format } : {}),
        ...(parsed.content !== undefined ? { content: parsed.content } : {}),
        ...(parsed.json !== undefined ? { json: parsed.json } : {}),
        protocolMatched: true
      },
      artifacts: taskArtifacts,
      ...(attachmentSummaries.length > 0 ? { attachments: attachmentSummaries } : {}),
      message:
        taskArtifacts.length > 0
          ? `双向协作完成：已提取最终有效结果并关联 ${taskArtifacts.length} 项产物。`
          : '双向协作完成：已提取最终有效协议结果。',
      durationMs: Date.now() - startedAt
    })
  } finally {
    clearExpiryTimer(agentRequestId)
    pendingSceneBTasks.delete(agentRequestId)
    if (!keepLockForNextRound) {
      releaseSessionLock(pending.lockToken)
    }
  }
}
