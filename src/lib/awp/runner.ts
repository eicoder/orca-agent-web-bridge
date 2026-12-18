// Unified AWP/1 task runner: orchestrates session guard, attachment auth, backfillToAi send, turn watch,
// Markdown extraction, strict protocol parsing and P01 turn-scoped artifact association.
import type { ArtifactRecord, SelectedAttachment } from '../../protocol.ts'
import { discoverSessionArtifacts, queryArtifacts } from '../artifacts/service.ts'
import { backfillToAi } from '../browser.ts'
import { jsonSafe } from '../cli.ts'
import { authorizeFile } from '../files.ts'
import { acquireSessionLock, releaseSessionLock } from '../session-lock.ts'
import { workspaceSwitchSeq } from '../workspace.ts'
import { extractTurnAnswerMarkdown } from './extractor.ts'
import { parseAwpResponse, parseAwpReverseRequest } from './parser.ts'
import { buildAwpPrompt, generateAwpRequestId, isValidAwpRequestId } from './protocol-template.ts'
import { inspectChatGptPreflight, resolveOrCreateChatGptSession } from './session-guard.ts'
import { clampMaxReverseRounds, registerPendingSceneBTask } from '../reverse/service.ts'
import { DEFAULT_COLLAB_TOTAL_TIMEOUT_MS, isReadOnlyReverseRequestType } from '../reverse/types.ts'
import {
  collabStatusText,
  formatAgentDisplay,
  getWorkspaceSettings,
  patchCollabRecord,
  sanitizeCollabSummary,
  upsertCollabRecord
} from '../collab/store.ts'
import type {
  AwpArtifactSummary,
  AwpDeliveryFormat,
  AwpDeliveryMode,
  AwpErrorCode,
  AwpRuntimeContext,
  AwpSessionTarget,
  AwpTaskOutput
} from './types.ts'
import { waitForChatGptTurnCompletion } from './watcher.ts'

const DEFAULT_TIMEOUT_MS = 180_000
const MIN_TIMEOUT_MS = 1_000
const MAX_TIMEOUT_MS = 600_000
const MAX_SEEN_REQUEST_IDS = 1000

const seenRequestIds: string[] = []
const seenRequestIdSet = new Set<string>()

export function resetAwpRunnerStateForTest(): void {
  seenRequestIds.length = 0
  seenRequestIdSet.clear()
}

function registerRequestId(requestId: string): boolean {
  if (seenRequestIdSet.has(requestId)) return false
  seenRequestIdSet.add(requestId)
  seenRequestIds.push(requestId)
  if (seenRequestIds.length > MAX_SEEN_REQUEST_IDS) {
    const oldest = seenRequestIds.shift()
    if (oldest) seenRequestIdSet.delete(oldest)
  }
  return true
}

/**
 * Strictly filters P01 artifacts belonging to the exact matched turnKey of this AWP task.
 * Never guesses attribution by timestamp or ID diff alone.
 */
export function filterArtifactsForTurn(
  records: ArtifactRecord[],
  matchedTurnKey: string | undefined
): { ok: true; artifacts: AwpArtifactSummary[] } | { ok: false; errorCode: AwpErrorCode; message: string } {
  if (!matchedTurnKey || !matchedTurnKey.trim()) {
    return {
      ok: false,
      errorCode: 'artifact_attribution_uncertain',
      message: '未能获取本次任务的回合标识（turnKey），无法可靠确认产物归属。'
    }
  }
  const matched = records.filter((rec) => rec.locator?.turnKey === matchedTurnKey)
  const summaries: AwpArtifactSummary[] = matched.map((rec) => ({
    id: rec.id,
    name: rec.name,
    kind: rec.kind,
    ...(rec.mimeType ? { mimeType: rec.mimeType } : {}),
    ...(rec.ext ? { ext: rec.ext } : {}),
    ...(rec.width ? { width: rec.width } : {}),
    ...(rec.height ? { height: rec.height } : {}),
    urlStatus: rec.urlStatus,
    ...(rec.imageQuality ? { imageQuality: rec.imageQuality } : {}),
    ...(rec.imageQualityNote ? { imageQualityNote: rec.imageQualityNote } : {})
  }))
  return { ok: true, artifacts: summaries }
}

function parseSessionTarget(raw: unknown): AwpSessionTarget | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (r.mode === 'new') return { mode: 'new' }
  if (r.mode === 'reuse') {
    const browserPageId = typeof r.browserPageId === 'string' && r.browserPageId.trim() ? r.browserPageId.trim() : undefined
    const sessionUrl = typeof r.sessionUrl === 'string' && r.sessionUrl.trim() ? r.sessionUrl.trim() : undefined
    if (!browserPageId && !sessionUrl) return null
    return { mode: 'reuse', ...(browserPageId ? { browserPageId } : {}), ...(sessionUrl ? { sessionUrl } : {}) }
  }
  return null
}

export async function runAwpTask(ctx: AwpRuntimeContext, rawInput: unknown): Promise<AwpTaskOutput> {
  const startedAt = Date.now()
  const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {}

  const rawRequestId = typeof input.requestId === 'string' && input.requestId.trim() ? input.requestId.trim() : ''
  const requestId = rawRequestId || generateAwpRequestId()

  const fail = (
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

  if (rawRequestId && !isValidAwpRequestId(rawRequestId)) {
    return fail('failed', 'invalid_params', 'requestId 格式无效（仅允许 6-64 位字母、数字、下划线或短横线）。')
  }

  // Prevent duplicate submission of the same requestId
  if (!registerRequestId(requestId)) {
    return fail('failed', 'duplicate_request_id', `检测到重复的 requestId="${requestId}"，已拒绝重复发送。`)
  }

  const workspaceId = typeof input.workspaceId === 'string' ? input.workspaceId.trim() : ''
  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : ''
  const sessionTarget = parseSessionTarget(input.session)
  if (!workspaceId) return fail('failed', 'invalid_params', 'workspaceId 不能为空。')
  if (!prompt) return fail('failed', 'invalid_params', 'prompt 不能为空。')
  if (!sessionTarget) return fail('failed', 'invalid_params', 'session 参数无效（须指定 mode="new" 或 mode="reuse" 及目标标识）。')

  const deliveryMode: AwpDeliveryMode =
    input.deliveryMode === 'artifact' || input.deliveryMode === 'mixed' ? input.deliveryMode : 'text'
  const format: AwpDeliveryFormat =
    input.format === 'text' || input.format === 'json' || input.format === 'markdown' ? input.format : 'markdown'
  const scopeMode: 'active_ui' | 'bound_worktree' = input.scopeMode === 'bound_worktree' ? 'bound_worktree' : 'active_ui'
  const wsSettings = await getWorkspaceSettings(ctx.orca, workspaceId).catch(() => null)
  const allowReverseRequest = input.allowReverseRequest === true
  const maxReverseRounds = clampMaxReverseRounds(input.maxReverseRounds ?? wsSettings?.maxReverseRounds)
  const collabTotalTimeoutMs = wsSettings
    ? Math.max(60_000, Math.min(15 * 60_000, wsSettings.collabTimeoutMinutes * 60_000))
    : DEFAULT_COLLAB_TOTAL_TIMEOUT_MS
  const callerKey = typeof input.callerKey === 'string' && input.callerKey.trim() ? input.callerKey.trim() : `ws:${workspaceId}`
  const callerAgentId = typeof input.callerAgentId === 'string' && input.callerAgentId.trim() ? input.callerAgentId.trim() : undefined
  const callerAgentSessionId = typeof input.callerAgentSessionId === 'string' && input.callerAgentSessionId.trim() ? input.callerAgentSessionId.trim() : undefined
  const rawTimeout = typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) ? input.timeoutMs : DEFAULT_TIMEOUT_MS
  const timeoutMs = Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.floor(rawTimeout)))

  // 1. Validate & authorize attachments strictly within workspace boundaries (never allow caller to bypass user confirmation)
  const rawAttachments = Array.isArray(input.attachments) ? input.attachments : []
  const authorizedAttachments: SelectedAttachment[] = []
  for (const item of rawAttachments) {
    const filePath = item && typeof item === 'object' && typeof (item as { path?: unknown }).path === 'string'
      ? (item as { path: string }).path.trim()
      : ''
    if (!filePath) return fail('failed', 'invalid_params', '附件路径不能为空。')
    const authRes = await authorizeFile(ctx.orca, {
      workspaceId,
      path: filePath,
      confirmOutside: false,
      source: 'manual'
    })
    if (authRes.status === 'confirmation_required') {
      return fail(
        'failed',
        'attachment_outside_workspace_blocked',
        `拒绝上传工作区外文件（AWP 不允许绕过用户授权）：${filePath}`
      )
    }
    if (authRes.status === 'error' || !authRes.attachment) {
      return fail('failed', 'attachment_failed', authRes.status === 'error' ? authRes.message : `附件不可用：${filePath}`)
    }
    authorizedAttachments.push(authRes.attachment)
  }

  // 2. Resolve or create ChatGPT session tab
  const resolvedSession = await resolveOrCreateChatGptSession(ctx, workspaceId, sessionTarget, scopeMode)
  if (!resolvedSession.ok) {
    return fail('failed', resolvedSession.errorCode, resolvedSession.message)
  }
  const { tab, mode: sessionMode } = resolvedSession

  // 3. Acquire unified per-session mutex (blocks both concurrent AWP tasks and concurrent workbench sends)
  const lock = acquireSessionLock({
    owner: 'awp',
    pageId: tab.browserPageId,
    url: tab.url
  })
  if (!lock.ok) {
    return fail('failed', 'session_busy', '目标 ChatGPT 会话已有任务或发送操作正在进行，请等待完成后再提交。', {
      session: { browserPageId: tab.browserPageId, sessionUrl: tab.url, mode: sessionMode }
    })
  }

  let keepLockForPendingReverse = false
  try {
    // 4. Preflight: verify logged in, verify page is idle (not still generating), and capture baseline turn keys
    const preflight = await inspectChatGptPreflight(tab.browserPageId, tab.url)
    if (!preflight) {
      return fail('failed', 'session_not_found', '无法检查目标 ChatGPT 页面状态。', {
        session: { browserPageId: tab.browserPageId, sessionUrl: tab.url, mode: sessionMode }
      })
    }
    if (!preflight.loggedIn) {
      return fail('failed', 'not_logged_in', preflight.loginReason || 'ChatGPT 未登录，请先在 Orca 浏览器中完成登录。', {
        session: { browserPageId: tab.browserPageId, sessionUrl: preflight.url, mode: sessionMode }
      })
    }
    if (preflight.isGenerating) {
      return fail(
        'failed',
        'still_generating',
        `目标会话仍在生成中（${preflight.generatingReason || '请等待完成或手动停止'}），已阻止提交新任务。`,
        { session: { browserPageId: tab.browserPageId, sessionUrl: preflight.url, mode: sessionMode } }
      )
    }

    const baselineTurnKeys = preflight.baselineTurnKeys
    const baselineSwitchSeq = workspaceSwitchSeq()

    // Record unified collaboration task entry (sanitized summary, never full prompt or secrets)
    const recordCollabFailure = async (errorCode: string, message: string, url?: string) => {
      const now = Date.now()
      await patchCollabRecord(ctx.orca, workspaceId, requestId, (prev) => ({
        ...prev,
        ...(url ? { sessionUrl: url } : {}),
        status: 'failed',
        statusText: collabStatusText('failed'),
        updatedAt: now,
        endedAt: now,
        durationMs: Math.max(0, now - prev.startedAt),
        steps: [...prev.steps, { at: now, label: '协作未完成' }],
        debug: { ...prev.debug, errorCode, detail: message }
      })).catch(() => undefined)
    }

    await upsertCollabRecord(ctx.orca, {
      id: requestId,
      schemaVersion: 1,
      workspaceId,
      initiator: 'agent',
      initiatorLabel: formatAgentDisplay(callerAgentId, undefined),
      participantLabel: 'ChatGPT',
      ...(callerAgentId ? { agentId: callerAgentId } : {}),
      ...(callerAgentSessionId ? { agentSessionId: callerAgentSessionId } : {}),
      sessionUrl: preflight.url,
      sessionTitle: tab.title || 'ChatGPT 对话',
      browserPageId: tab.browserPageId,
      summary: sanitizeCollabSummary(prompt),
      status: 'waiting_chatgpt',
      statusText: collabStatusText('waiting_chatgpt'),
      steps: [{ at: startedAt, label: '本地 Agent 向 ChatGPT 发起协作任务' }],
      artifactCount: 0,
      startedAt,
      updatedAt: startedAt,
      debug: { requestId }
    }).catch(() => undefined)

    // 5. Build AWP/1 prompt and send via reused backfillToAi (persistInstance: false keeps handoff workbench untouched!)
    const awpPrompt = buildAwpPrompt({
      requestId,
      businessPrompt: prompt,
      deliveryMode,
      format,
      allowReverseRequest,
      remainingReverseRounds: maxReverseRounds
    })

    const sendRes = await backfillToAi(ctx.orca, {
      workspaceId,
      target: { browserPageId: tab.browserPageId, url: preflight.url },
      text: awpPrompt,
      attachments: authorizedAttachments,
      send: true,
      persistInstance: false,
      lockOwnerToken: lock.handle.token,
      scopeMode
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
      return fail('failed', code, sendRes.message, {
        session: { browserPageId: tab.browserPageId, sessionUrl: preflight.url, mode: sessionMode },
        attachments: attachmentSummaries
      })
    }

    if (sendRes.status === 'interrupted') {
      return fail('interrupted', 'page_switched_or_drifted', sendRes.message, {
        session: { browserPageId: tab.browserPageId, sessionUrl: preflight.url, mode: sessionMode },
        attachments: attachmentSummaries
      })
    }

    if (sendRes.send?.status === 'unknown') {
      return fail('failed', 'send_unknown', sendRes.send.message || sendRes.message, {
        session: { browserPageId: tab.browserPageId, sessionUrl: preflight.url, mode: sessionMode },
        attachments: attachmentSummaries
      })
    }

    if (sendRes.status !== 'success' || sendRes.send?.status !== 'sent') {
      const hasAttachmentFailure = sendRes.attachments.some((a) => a.status === 'failed' || a.status === 'unknown')
      return fail('failed', hasAttachmentFailure ? 'attachment_failed' : 'send_failed', sendRes.message, {
        session: { browserPageId: tab.browserPageId, sessionUrl: preflight.url, mode: sessionMode },
        attachments: attachmentSummaries
      })
    }

    // 6. Wait for turn anchoring (requestId -> data-turn-key) and multi-signal completion
    const postSendUrl = sendRes.send.finalUrl || preflight.url
    const remainingMs = Math.max(MIN_TIMEOUT_MS, timeoutMs - (Date.now() - startedAt))
    const waitRes = await waitForChatGptTurnCompletion({
      ctx,
      workspaceId,
      pageId: tab.browserPageId,
      sessionMode,
      initialUrl: postSendUrl,
      requestId,
      baselineTurnKeys,
      baselineSwitchSeq,
      lockToken: lock.handle.token,
      timeoutMs: remainingMs,
      scopeMode
    })

    const sessionMeta = {
      browserPageId: tab.browserPageId,
      sessionUrl: waitRes.finalUrl,
      ...(waitRes.conversationId ? { conversationId: waitRes.conversationId } : {}),
      mode: sessionMode,
      ...(waitRes.turnKey ? { turnKey: waitRes.turnKey } : {})
    }

    if (!waitRes.ok || !waitRes.turnKey) {
      await recordCollabFailure(waitRes.errorCode ?? 'task_timeout', waitRes.message, waitRes.finalUrl)
      return fail(waitRes.status === 'completed' ? 'failed' : waitRes.status, waitRes.errorCode ?? 'task_timeout', waitRes.message, {
        session: sessionMeta,
        attachments: attachmentSummaries
      })
    }

    // 7. Extract clean Markdown/text strictly from matched turnKey (excluding internal reasoning)
    const extracted = await extractTurnAnswerMarkdown(tab.browserPageId, waitRes.turnKey, waitRes.finalUrl)
    if (!extracted.ok) {
      return fail('failed', 'turn_not_matched', extracted.message || '提取目标回合回复失败。', {
        session: sessionMeta,
        attachments: attachmentSummaries
      })
    }

    // 7b. P06 Scene B: check if ChatGPT issued a reverse Agent request when allowReverseRequest is enabled
    if (allowReverseRequest) {
      const revParsed = parseAwpReverseRequest({
        answerText: extracted.markdown,
        expectedParentRequestId: requestId
      })
      if (revParsed.found) {
        if (!revParsed.ok || !revParsed.request) {
          return fail('failed', revParsed.errorCode ?? 'reverse_request_invalid', revParsed.message ?? '反向请求格式无效或越权。', {
            session: sessionMeta,
            attachments: attachmentSummaries
          })
        }
        if (!isReadOnlyReverseRequestType(revParsed.request.type)) {
          return fail(
            'failed',
            'reverse_request_action_denied',
            'AWP/1 双向协作仅允许六类只读调查；通用研发任务需由用户在 ChatGPT 中通过 /awb 显式触发并在面板确认后执行。',
            { session: sessionMeta, attachments: attachmentSummaries }
          )
        }
        const chainDeadlineAt = startedAt + collabTotalTimeoutMs
        const pendingAction = {
          agentRequestId: revParsed.request.agentRequestId,
          parentRequestId: requestId,
          type: revParsed.request.type,
          task: revParsed.request.task,
          contextNeeded: revParsed.request.contextNeeded,
          expectedFormat: revParsed.request.format,
          constraints: revParsed.request.constraints,
          round: 1,
          maxRounds: maxReverseRounds,
          chainDeadlineAt,
          sessionUrl: waitRes.finalUrl,
          browserPageId: tab.browserPageId
        }
        const reg = await registerPendingSceneBTask(ctx.orca, {
          agentRequestId: revParsed.request.agentRequestId,
          parentRequestId: requestId,
          workspaceId,
          callerKey,
          browserPageId: tab.browserPageId,
          sessionUrl: waitRes.finalUrl,
          ...(waitRes.conversationId ? { conversationId: waitRes.conversationId } : {}),
          sessionMode,
          expectedLastTurnKey: waitRes.turnKey,
          deliveryMode,
          format,
          round: 1,
          maxRounds: maxReverseRounds,
          chainStartedAt: startedAt,
          chainDeadlineAt,
          allowReverseRequest: true,
          pendingAction,
          lockToken: lock.handle.token,
          status: 'pending'
        })
        if (!reg.ok) {
          return fail('failed', reg.errorCode, reg.message, {
            session: sessionMeta,
            attachments: attachmentSummaries
          })
        }
        keepLockForPendingReverse = true
        const now = Date.now()
        await patchCollabRecord(ctx.orca, workspaceId, requestId, (prev) => ({
          ...prev,
          sessionUrl: waitRes.finalUrl,
          status: 'agent_investigating',
          statusText: collabStatusText('agent_investigating'),
          updatedAt: now,
          steps: [...prev.steps, { at: now, label: `ChatGPT 请求补充本地信息：${sanitizeCollabSummary(pendingAction.task)}` }],
          debug: { ...prev.debug, agentRequestId: pendingAction.agentRequestId, turnKey: waitRes.turnKey }
        })).catch(() => undefined)
        ctx.orca.log(`awp.run requires_action requestId=${requestId} agentRequestId=${pendingAction.agentRequestId} type=${pendingAction.type}`)
        return jsonSafe({
          ok: true,
          status: 'requires_action',
          requestId,
          platform: 'chatgpt',
          session: sessionMeta,
          pendingAction,
          artifacts: [],
          ...(attachmentSummaries.length > 0 ? { attachments: attachmentSummaries } : {}),
          message: `ChatGPT 请求本地 Agent 协助完成只读调查（第 1/${maxReverseRounds} 轮）：${pendingAction.task}`,
          durationMs: Date.now() - startedAt
        })
      }
    }

    // 8. Reuse P01 artifact discovery & strictly attribute artifacts to matched turnKey (no auto-download)
    await discoverSessionArtifacts(
      { orca: ctx.orca },
      { workspaceId, browserPageId: tab.browserPageId, url: waitRes.finalUrl, mode: 'auto' }
    )
    const listed = await queryArtifacts(
      { orca: ctx.orca },
      { scope: 'current', workspaceId, sessionUrl: waitRes.finalUrl }
    )
    const sessionRecords = listed.groups.flatMap((g) => g.artifacts)
    const filtered = filterArtifactsForTurn(sessionRecords, waitRes.turnKey)
    if (!filtered.ok) {
      return fail('failed', filtered.errorCode, filtered.message, {
        session: sessionMeta,
        attachments: attachmentSummaries
      })
    }
    const taskArtifacts = filtered.artifacts

    // 9. Strict AWP/1 protocol parsing (never falls back to full answer text)
    const parsed = parseAwpResponse({
      answerText: extracted.markdown,
      requestId,
      deliveryMode,
      expectedFormat: format,
      hasTaskArtifacts: taskArtifacts.length > 0
    })

    if (deliveryMode === 'artifact') {
      if (taskArtifacts.length === 0) {
        await recordCollabFailure('no_result_produced', '纯产物任务未在当前回合发现新生成的图片或可下载文件。', waitRes.finalUrl)
        return fail('failed', 'no_result_produced', '纯产物任务未在当前回合发现新生成的图片或可下载文件。', {
          session: sessionMeta,
          attachments: attachmentSummaries
        })
      }
      const doneAt = Date.now()
      await patchCollabRecord(ctx.orca, workspaceId, requestId, (prev) => ({
        ...prev,
        sessionUrl: waitRes.finalUrl,
        status: 'completed',
        statusText: collabStatusText('completed'),
        artifactCount: taskArtifacts.length,
        updatedAt: doneAt,
        endedAt: doneAt,
        durationMs: Math.max(0, doneAt - prev.startedAt),
        steps: [...prev.steps, { at: doneAt, label: `ChatGPT 已生成 ${taskArtifacts.length} 项产物` }],
        debug: { ...prev.debug, turnKey: waitRes.turnKey }
      })).catch(() => undefined)
      ctx.orca.log(`awp.run ok=true mode=artifact requestId=${requestId} turnKey=${waitRes.turnKey} artifacts=${taskArtifacts.length}`)
      return jsonSafe({
        ok: true,
        status: 'completed',
        requestId,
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
        message: `任务完成：发现 ${taskArtifacts.length} 项本次任务产物。`,
        durationMs: Date.now() - startedAt
      })
    }

    if (!parsed.ok || !parsed.protocolMatched) {
      await recordCollabFailure(parsed.errorCode ?? 'protocol_marker_missing', parsed.message ?? '协议解析失败。', waitRes.finalUrl)
      return fail('failed', parsed.errorCode ?? 'protocol_marker_missing', parsed.message ?? '协议解析失败。', {
        session: sessionMeta,
        artifacts: taskArtifacts,
        attachments: attachmentSummaries
      })
    }

    if (deliveryMode === 'mixed' && taskArtifacts.length === 0) {
      await recordCollabFailure('no_result_produced', '混合交付任务已提取协议文本，但未在当前回合发现新生成的产物。', waitRes.finalUrl)
      return fail('failed', 'no_result_produced', '混合交付任务已提取协议文本，但未在当前回合发现新生成的产物。', {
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

    const doneAt = Date.now()
    await patchCollabRecord(ctx.orca, workspaceId, requestId, (prev) => ({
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
    ctx.orca.log(
      `awp.run ok=true mode=${deliveryMode} format=${parsed.format ?? format} requestId=${requestId} turnKey=${waitRes.turnKey} artifacts=${taskArtifacts.length}`
    )
    return jsonSafe({
      ok: true,
      status: 'completed',
      requestId,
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
          ? `任务完成：已提取有效结果并关联 ${taskArtifacts.length} 项产物。`
          : '任务完成：已提取有效协议结果。',
      durationMs: Date.now() - startedAt
    })
  } finally {
    if (!keepLockForPendingReverse) {
      releaseSessionLock(lock.handle.token)
    }
  }
}
