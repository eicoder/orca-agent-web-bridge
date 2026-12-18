// P06.6 Unified collaboration record store & workspace user settings.
// Aggregates each end-to-end AI collaboration (MCP ask_web, reverse requests, complete_task, artifacts)
// into a single user-readable record without storing full prompts, source code, replies or secrets.
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  BridgeSettingsResult,
  CollabRecord,
  CollabStatus,
  OutboundPolicyMode,
  WorkspaceBridgeSettings
} from '../../protocol.ts'
import { queryArtifacts, setArtifactDownloadDir } from '../artifacts/service.ts'
import { asJson, jsonSafe } from '../cli.ts'
import { getWorkspaceOutboundPolicy, scanOutboundTextForSecrets, setWorkspaceOutboundPolicy } from '../outbound-policy.ts'
import { clampMaxReverseRounds } from '../reverse/service.ts'

export const COLLAB_RECORDS_KEY = 'bridge.collab.v1:records'
export const SETTINGS_PREFIX = 'bridge.settings.v1:'
const MAX_COLLAB_RECORDS = 100

let writeQueue: Promise<unknown> = Promise.resolve()

export function resetCollabStoreForTest(): void {
  writeQueue = Promise.resolve()
}

function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  const next = writeQueue.then(fn, fn)
  writeQueue = next.then(
    () => undefined,
    () => undefined
  )
  return next
}

export function sanitizeCollabSummary(raw: string, fallback = 'AI 协作任务'): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim()
  if (!cleaned) return fallback
  const scan = scanOutboundTextForSecrets(cleaned)
  if (!scan.ok) return '（任务摘要包含敏感凭据，已脱敏省略）'
  return cleaned.length > 96 ? `${cleaned.slice(0, 95)}…` : cleaned
}

export function formatAgentDisplay(agentId?: string, model?: string): string {
  const nameMap: Record<string, string> = {
    claude: 'Claude',
    codex: 'Codex',
    antigravity: 'Antigravity',
    dsh: 'DeepSeek Harness'
  }
  const base = agentId ? nameMap[agentId.toLowerCase()] || agentId : '本地 Agent'
  if (!model || !model.trim()) return `${base}（未知模型）`
  return `${base} · ${model.trim()}`
}

export function collabStatusText(status: CollabStatus, agentDisplay?: string): string {
  switch (status) {
    case 'waiting_chatgpt':
      return '等待 ChatGPT 回复'
    case 'waiting_confirmation':
      return '等待用户确认'
    case 'agent_investigating':
      return `${agentDisplay ? agentDisplay.split(' · ')[0] : '本地 Agent'} 正在执行本地任务`
    case 'sending_back':
      return '正在回传结果'
    case 'completed':
      return '协作完成'
    case 'failed':
      return '协作失败'
    case 'rejected':
      return '已拒绝'
    case 'stopped':
      return '已停止'
    case 'agent_still_running':
      return '已停止回传（Agent 仍在运行）'
    case 'interrupted':
      return '插件重启已中止'
  }
}

export function isTerminalCollabStatus(status: CollabStatus): boolean {
  return (
    status === 'completed' ||
    status === 'failed' ||
    status === 'rejected' ||
    status === 'stopped' ||
    status === 'agent_still_running' ||
    status === 'interrupted'
  )
}

export async function listCollabRecords(orca: OrcaWorkerApi, workspaceId?: string): Promise<CollabRecord[]> {
  const raw = await orca.storage.get(COLLAB_RECORDS_KEY)
  const list = Array.isArray(raw) ? (raw as unknown as CollabRecord[]) : []
  const valid = list.filter((r) => r && typeof r === 'object' && typeof r.id === 'string' && typeof r.workspaceId === 'string')
  const scoped = workspaceId ? valid.filter((r) => r.workspaceId === workspaceId) : valid
  scoped.sort((a, b) => b.startedAt - a.startedAt)
  return jsonSafe(scoped)
}

export async function upsertCollabRecord(
  orca: OrcaWorkerApi,
  record: CollabRecord
): Promise<CollabRecord> {
  return enqueue(async () => {
    const all = await listCollabRecords(orca)
    const idx = all.findIndex((r) => r.id === record.id && r.workspaceId === record.workspaceId)
    if (idx >= 0) all[idx] = record
    else all.unshift(record)
    await orca.storage.set(COLLAB_RECORDS_KEY, asJson(all.slice(0, MAX_COLLAB_RECORDS)))
    return jsonSafe(record)
  })
}

export async function patchCollabRecord(
  orca: OrcaWorkerApi,
  workspaceId: string,
  id: string,
  updater: (prev: CollabRecord) => CollabRecord
): Promise<CollabRecord | null> {
  return enqueue(async () => {
    const all = await listCollabRecords(orca)
    const idx = all.findIndex((r) => r.id === id && r.workspaceId === workspaceId)
    if (idx < 0) return null
    const next = updater(all[idx]!)
    all[idx] = next
    await orca.storage.set(COLLAB_RECORDS_KEY, asJson(all.slice(0, MAX_COLLAB_RECORDS)))
    return jsonSafe(next)
  })
}

export async function deleteCollabRecords(
  orca: OrcaWorkerApi,
  workspaceId: string,
  recordIds: string[]
): Promise<{ ok: true; deletedCount: number; message: string }> {
  return enqueue(async () => {
    const idSet = new Set(recordIds)
    const all = await listCollabRecords(orca)
    let deletedCount = 0
    const next = all.filter((r) => {
      if (r.workspaceId === workspaceId && idSet.has(r.id) && isTerminalCollabStatus(r.status)) {
        deletedCount += 1
        return false
      }
      return true
    })
    if (deletedCount > 0) {
      await orca.storage.set(COLLAB_RECORDS_KEY, asJson(next))
    }
    return jsonSafe({
      ok: true,
      deletedCount,
      message: deletedCount > 0 ? `已删除 ${deletedCount} 条已结束的协作记录（不影响网页会话与本地文件）。` : '未找到可删除的已结束记录。'
    })
  })
}

export async function clearFinishedCollabRecords(
  orca: OrcaWorkerApi,
  workspaceId: string
): Promise<{ ok: true; deletedCount: number; message: string }> {
  return enqueue(async () => {
    const all = await listCollabRecords(orca)
    let deletedCount = 0
    const next = all.filter((r) => {
      if (r.workspaceId === workspaceId && isTerminalCollabStatus(r.status)) {
        deletedCount += 1
        return false
      }
      return true
    })
    if (deletedCount > 0) {
      await orca.storage.set(COLLAB_RECORDS_KEY, asJson(next))
    }
    return jsonSafe({
      ok: true,
      deletedCount,
      message: deletedCount > 0 ? `已清理 ${deletedCount} 条历史协作记录。` : '当前没有可清理的历史记录。'
    })
  })
}

export async function markUnfinishedCollabRecordsOnRestart(orca: OrcaWorkerApi): Promise<number> {
  return enqueue(async () => {
    const all = await listCollabRecords(orca)
    let changed = 0
    const now = Date.now()
    for (let i = 0; i < all.length; i++) {
      const r = all[i]!
      if (!isTerminalCollabStatus(r.status)) {
        all[i] = {
          ...r,
          status: 'interrupted',
          statusText: collabStatusText('interrupted'),
          updatedAt: now,
          endedAt: now,
          durationMs: Math.max(0, now - r.startedAt),
          steps: [...r.steps, { at: now, label: '插件重启，未完成任务已中止' }]
        }
        changed += 1
      }
    }
    if (changed > 0) {
      await orca.storage.set(COLLAB_RECORDS_KEY, asJson(all))
    }
    return changed
  })
}

// Non-destructive copy-forward for workspace ID changes (legacy path-based ID -> identity ID).
export async function migrateWorkspaceSettingsAlias(
  orca: OrcaWorkerApi,
  fromWorkspaceId: string,
  toWorkspaceId: string
): Promise<boolean> {
  if (!fromWorkspaceId || !toWorkspaceId || fromWorkspaceId === toWorkspaceId) return false
  const targetKey = settingsKey(toWorkspaceId)
  const existing = await orca.storage.get(targetKey)
  if (existing && typeof existing === 'object') return false
  const legacy = await orca.storage.get(settingsKey(fromWorkspaceId))
  if (!legacy || typeof legacy !== 'object' || (legacy as Record<string, unknown>).workspaceId !== fromWorkspaceId) return false
  await orca.storage.set(targetKey, asJson({ ...(legacy as Record<string, unknown>), workspaceId: toWorkspaceId }))
  return true
}

export async function migrateCollabWorkspaceAlias(
  orca: OrcaWorkerApi,
  fromWorkspaceId: string,
  toWorkspaceId: string
): Promise<number> {
  if (!fromWorkspaceId || !toWorkspaceId || fromWorkspaceId === toWorkspaceId) return 0
  return enqueue(async () => {
    const all = await listCollabRecords(orca)
    const existingIds = new Set(all.filter((r) => r.workspaceId === toWorkspaceId).map((r) => r.id))
    let moved = 0
    const next = all.map((record) => {
      if (record.workspaceId !== fromWorkspaceId || existingIds.has(record.id)) return record
      moved += 1
      return { ...record, workspaceId: toWorkspaceId }
    })
    if (moved > 0) await orca.storage.set(COLLAB_RECORDS_KEY, asJson(next))
    return moved
  })
}

// --- Workspace Bridge Settings ---

function settingsKey(workspaceId: string): string {
  return `${SETTINGS_PREFIX}${encodeURIComponent(workspaceId)}`
}

function defaultSettings(workspaceId: string): WorkspaceBridgeSettings {
  return {
    schemaVersion: 1,
    workspaceId,
    defaultAgentId: 'claude',
    defaultModel: '',
    maxReverseRounds: 3,
    collabTimeoutMinutes: 10,
    updatedAt: 0
  }
}

export async function getWorkspaceSettings(orca: OrcaWorkerApi, workspaceId: string): Promise<WorkspaceBridgeSettings> {
  if (!workspaceId.trim()) return defaultSettings('')
  const raw = await orca.storage.get(settingsKey(workspaceId))
  if (!raw || typeof raw !== 'object') return defaultSettings(workspaceId)
  const r = raw as Record<string, unknown>
  return {
    schemaVersion: 1,
    workspaceId,
    defaultAgentId: typeof r.defaultAgentId === 'string' && r.defaultAgentId.trim() ? r.defaultAgentId.trim() : 'claude',
    defaultModel: typeof r.defaultModel === 'string' ? r.defaultModel.trim() : '',
    maxReverseRounds: clampMaxReverseRounds(r.maxReverseRounds),
    collabTimeoutMinutes:
      typeof r.collabTimeoutMinutes === 'number' && Number.isFinite(r.collabTimeoutMinutes)
        ? Math.max(1, Math.min(15, Math.floor(r.collabTimeoutMinutes)))
        : 10,
    updatedAt: typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : 0
  }
}

export async function getBridgeSettings(orca: OrcaWorkerApi, workspaceId: string): Promise<BridgeSettingsResult> {
  const [policy, settings, art] = await Promise.all([
    getWorkspaceOutboundPolicy(orca, workspaceId),
    getWorkspaceSettings(orca, workspaceId),
    queryArtifacts({ orca }, { scope: 'current', workspaceId })
  ])
  return jsonSafe({
    ok: true,
    workspaceId,
    policy,
    settings,
    downloadDir: art.downloadDir,
    customDownloadDir: art.customDownloadDir
  })
}

export async function updateBridgeSettings(
  orca: OrcaWorkerApi,
  rawInput: unknown
): Promise<BridgeSettingsResult> {
  const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {}
  const workspaceId = typeof input.workspaceId === 'string' ? input.workspaceId.trim() : ''
  if (!workspaceId) {
    return getBridgeSettings(orca, '')
  }

  if (input.mode !== undefined || input.maxOutboundChars !== undefined) {
    const prevPolicy = await getWorkspaceOutboundPolicy(orca, workspaceId)
    const nextMode: OutboundPolicyMode =
      input.mode === 'deny_all' || input.mode === 'text_only' || input.mode === 'allow_attachments'
        ? input.mode
        : prevPolicy.mode
    await setWorkspaceOutboundPolicy(orca, {
      workspaceId,
      mode: nextMode,
      ...(typeof input.maxOutboundChars === 'number' ? { maxOutboundChars: input.maxOutboundChars } : {})
    })
  }

  if (input.downloadDir !== undefined) {
    const dir = input.downloadDir === null ? null : typeof input.downloadDir === 'string' ? input.downloadDir.trim() || null : null
    await setArtifactDownloadDir({ orca }, { workspaceId, downloadDir: dir })
  }

  const prev = await getWorkspaceSettings(orca, workspaceId)
  const next: WorkspaceBridgeSettings = {
    schemaVersion: 1,
    workspaceId,
    defaultAgentId:
      typeof input.defaultAgentId === 'string' && input.defaultAgentId.trim()
        ? input.defaultAgentId.trim()
        : prev.defaultAgentId,
    defaultModel: typeof input.defaultModel === 'string' ? input.defaultModel.trim() : prev.defaultModel,
    maxReverseRounds:
      input.maxReverseRounds !== undefined ? clampMaxReverseRounds(input.maxReverseRounds) : prev.maxReverseRounds,
    collabTimeoutMinutes:
      typeof input.collabTimeoutMinutes === 'number' && Number.isFinite(input.collabTimeoutMinutes)
        ? Math.max(1, Math.min(15, Math.floor(input.collabTimeoutMinutes)))
        : prev.collabTimeoutMinutes,
    updatedAt: Date.now()
  }
  await orca.storage.set(settingsKey(workspaceId), asJson(next))
  return getBridgeSettings(orca, workspaceId)
}
