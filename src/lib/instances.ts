// Workspace-scoped instance storage, schema validation and P0.3 legacy storage migration.
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  BackfillDiagnostics,
  BackfillRecord,
  DispatchRecord,
  InstanceCreateResult,
  InstanceGetResult,
  InstanceUpdatePatch,
  InstanceUpdateResult,
  MigrationStatus,
  OperationMode,
  SelectedAttachment,
  SelectedBotChat,
  SelectedChatGpt,
  WorkspaceInstance
} from '../protocol.ts'
import { asJson, errorInfo, invalidParams, jsonSafe } from './cli.ts'
import { normalizeSelectedBotChat } from './bot-chat-model.ts'
import { listWorkspaces } from './workspace.ts'

export const STORAGE_SCHEMA_VERSION = 1
export const INSTANCE_KEY_PREFIX = 'bridge.v01.instance.v1:'
export const MIGRATION_KEY = 'bridge.v01.migration.p03'
export const LEGACY_PLUGIN_KEY = 'local.agent-bridge-p03'
export const LEGACY_INSTANCE_PREFIX = 'p03.instance.v1:'
export const MAX_DRAFT_CHARS = 200000
export const MAX_ATTACHMENTS = 50

let migrationPromise: Promise<MigrationStatus> | null = null

export function resetMigrationCache(): void {
  migrationPromise = null
}

export function instanceKey(workspaceId: string): string {
  return `${INSTANCE_KEY_PREFIX}${encodeURIComponent(workspaceId)}`
}

export function validWorkspaceId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 1024 || /[\u0000-\u001f\u007f]/.test(trimmed)) return null
  return trimmed
}

export function normalizeSelectedChatGpt(raw: unknown): SelectedChatGpt | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as { browserPageId?: unknown; url?: unknown }
  if (typeof record.browserPageId !== 'string' || typeof record.url !== 'string') return null
  const browserPageId = record.browserPageId.trim()
  const url = record.url.trim()
  if (!browserPageId || browserPageId.length > 256 || url.length > 4096 || /[\u0000-\u001f]/.test(browserPageId)) return null
  return { browserPageId, url }
}

function validFileKind(value: unknown): value is SelectedAttachment['fileType'] {
  return (
    typeof value === 'string' &&
    ['markdown', 'json', 'text', 'code', 'log', 'image', 'pdf', 'archive', 'document', 'other'].includes(value)
  )
}

export function normalizeAttachment(raw: unknown): SelectedAttachment | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  if (typeof record.path !== 'string' || !record.path.trim() || record.path.length > 4096) return null
  if (typeof record.realPath !== 'string' || !record.realPath.trim() || record.realPath.length > 4096) return null
  if (typeof record.name !== 'string' || !record.name.trim() || record.name.length > 512) return null
  if (typeof record.size !== 'number' || !Number.isFinite(record.size) || record.size < 0) return null
  if (typeof record.mtimeMs !== 'number' || !Number.isFinite(record.mtimeMs)) return null
  if (typeof record.outsideWorkspace !== 'boolean' || typeof record.confirmedOutside !== 'boolean') return null
  if (!validFileKind(record.fileType)) return null
  if (typeof record.addedAt !== 'number' || !Number.isFinite(record.addedAt)) return null
  if (record.outsideWorkspace && !record.confirmedOutside) return null
  return {
    path: record.path,
    realPath: record.realPath,
    name: record.name,
    size: record.size,
    mtimeMs: record.mtimeMs,
    outsideWorkspace: record.outsideWorkspace,
    confirmedOutside: record.confirmedOutside,
    fileType: record.fileType,
    addedAt: record.addedAt,
    source: record.source === 'manual' ? 'manual' : 'auto'
  }
}

function normalizeDispatchRecord(raw: unknown): DispatchRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  if (record.kind !== 'send' && record.kind !== 'launch') return null
  if (
    record.status !== 'accepted' &&
    record.status !== 'queued' &&
    record.status !== 'launched' &&
    record.status !== 'failed' &&
    record.status !== 'unknown'
  ) {
    return null
  }
  if (typeof record.sentAt !== 'number' || !Number.isFinite(record.sentAt)) return null
  return {
    kind: record.kind,
    status: record.status,
    agentSessionId: typeof record.agentSessionId === 'string' ? record.agentSessionId : null,
    requestId: typeof record.requestId === 'string' ? record.requestId : null,
    operationId: typeof record.operationId === 'string' ? record.operationId : null,
    delivery: typeof record.delivery === 'string' ? record.delivery : null,
    message: typeof record.message === 'string' ? record.message.slice(0, 2000) : '',
    sentAt: record.sentAt,
    ...(typeof record.errorCode === 'string' ? { errorCode: record.errorCode } : {})
  }
}

function normalizeBackfillDiagnostics(raw: unknown): BackfillDiagnostics | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const record = raw as Record<string, unknown>
  const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0)
  const attachments = Array.isArray(record.attachments)
    ? (record.attachments as Array<Record<string, unknown>>)
        .filter((item) => item && typeof item === 'object')
        .map((item) => ({
          name: typeof item.name === 'string' ? item.name.slice(0, 512) : '',
          status:
            item.status === 'uploaded' || item.status === 'failed' || item.status === 'unknown'
              ? (item.status as 'uploaded' | 'failed' | 'unknown')
              : ('not_attempted' as const),
          uploadMs: num(item.uploadMs),
          confirmMs: num(item.confirmMs),
          totalMs: num(item.totalMs)
        }))
        .slice(0, MAX_ATTACHMENTS)
    : []
  return {
    workspaceTargetValidationMs: num(record.workspaceTargetValidationMs),
    inputInspectionMs: num(record.inputInspectionMs),
    bodyFillMs: num(record.bodyFillMs),
    attachmentTotalMs: num(record.attachmentTotalMs),
    attachments,
    sendReadyWaitMs: num(record.sendReadyWaitMs),
    sendActionMs: num(record.sendActionMs),
    sendConfirmMs: num(record.sendConfirmMs),
    totalMs: num(record.totalMs),
    cliCalls: num(record.cliCalls),
    cliTotalMs: num(record.cliTotalMs),
    ...(Array.isArray(record.notes)
      ? { notes: (record.notes as unknown[]).filter((item): item is string => typeof item === 'string').slice(0, 20).map((item) => item.slice(0, 1000)) }
      : {})
  }
}

function normalizeBackfillRecord(raw: unknown): BackfillRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  const statuses = ['success', 'partial', 'failed', 'blocked', 'interrupted', 'cancelled']
  if (typeof record.status !== 'string' || !statuses.includes(record.status)) return null
  if (typeof record.completedAt !== 'number' || !Number.isFinite(record.completedAt)) return null
  if (
    record.bodyStatus !== 'not_attempted' &&
    record.bodyStatus !== 'filled' &&
    record.bodyStatus !== 'failed' &&
    record.bodyStatus !== 'unknown'
  ) {
    return null
  }
  const attachments = Array.isArray(record.attachments)
    ? (record.attachments as Array<Record<string, unknown>>)
        .filter((item) => item && typeof item === 'object' && typeof item.path === 'string' && typeof item.name === 'string')
        .map((item) => ({
          path: String(item.path),
          name: String(item.name),
          size: typeof item.size === 'number' ? item.size : 0,
          status:
            item.status === 'uploaded' || item.status === 'failed' || item.status === 'unknown'
              ? (item.status as 'uploaded' | 'failed' | 'unknown')
              : ('not_attempted' as const),
          ...(typeof item.message === 'string' ? { message: item.message.slice(0, 1000) } : {})
        }))
        .slice(0, MAX_ATTACHMENTS)
    : []
  const diagnostics = normalizeBackfillDiagnostics(record.diagnostics)
  return {
    completedAt: record.completedAt,
    status: record.status as BackfillRecord['status'],
    bodyStatus: record.bodyStatus,
    bodyVerified: record.bodyVerified === true,
    attachments,
    interrupted: record.interrupted === true,
    message: typeof record.message === 'string' ? record.message.slice(0, 4000) : '',
    ...(diagnostics ? { diagnostics } : {})
  }
}

export function normalizeInstance(raw: unknown, workspaceId: string): WorkspaceInstance | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  if (record.workspaceId !== workspaceId) return null
  if (typeof record.createdAt !== 'number' || !Number.isFinite(record.createdAt)) return null
  const attachments = Array.isArray(record.attachments)
    ? (record.attachments as unknown[])
        .map(normalizeAttachment)
        .filter((item): item is SelectedAttachment => item !== null)
        .slice(0, MAX_ATTACHMENTS)
    : []
  return {
    schemaVersion: 1,
    workspaceId,
    createdAt: record.createdAt,
    selectedChatGpt: normalizeSelectedChatGpt(record.selectedChatGpt),
    selectedAgentSessionId:
      typeof record.selectedAgentSessionId === 'string' && record.selectedAgentSessionId.length > 0
        ? record.selectedAgentSessionId.slice(0, 256)
        : null,
    selectedBotChat: normalizeSelectedBotChat(record.selectedBotChat),
    selectedBackfillBotChat: normalizeSelectedBotChat(record.selectedBackfillBotChat),
    promptDraft: typeof record.promptDraft === 'string' ? record.promptDraft.slice(0, MAX_DRAFT_CHARS) : '',
    replyDraft: typeof record.replyDraft === 'string' ? record.replyDraft.slice(0, MAX_DRAFT_CHARS) : '',
    mode: record.mode === 'collect' ? 'collect' : 'dispatch',
    autoSelectFiles: record.autoSelectFiles !== false,
    attachments,
    lastDispatch: normalizeDispatchRecord(record.lastDispatch),
    lastBackfill: normalizeBackfillRecord(record.lastBackfill)
  }
}

export async function loadStoredInstance(orca: OrcaWorkerApi, workspaceId: string): Promise<WorkspaceInstance | null> {
  const raw = await orca.storage.get(instanceKey(workspaceId))
  return normalizeInstance(raw, workspaceId)
}

export async function saveInstance(orca: OrcaWorkerApi, instance: WorkspaceInstance): Promise<void> {
  await orca.storage.set(instanceKey(instance.workspaceId), asJson(instance))
}

export async function saveInstancePatch(
  orca: OrcaWorkerApi,
  workspaceId: string,
  patch: InstanceUpdatePatch
): Promise<WorkspaceInstance | null> {
  const existing = await loadStoredInstance(orca, workspaceId)
  if (!existing) return null
  const next = applyInstancePatch(existing, patch)
  await saveInstance(orca, next)
  return next
}

function validatePatch(patch: unknown): InstanceUpdatePatch {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) invalidParams('patch 必须是对象。')
  const record = patch as Record<string, unknown>
  const allowed = [
    'selectedChatGpt',
    'selectedAgentSessionId',
    'selectedBotChat',
    'selectedBackfillBotChat',
    'promptDraft',
    'replyDraft',
    'mode',
    'autoSelectFiles',
    'attachments',
    'lastDispatch',
    'lastBackfill'
  ]
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) invalidParams(`patch 不支持字段：${key}`)
  }
  const result: InstanceUpdatePatch = {}
  if ('selectedChatGpt' in record) {
    if (record.selectedChatGpt === null) result.selectedChatGpt = null
    else {
      const selected = normalizeSelectedChatGpt(record.selectedChatGpt)
      if (!selected) invalidParams('selectedChatGpt 格式无效。')
      result.selectedChatGpt = selected
    }
  }
  if ('selectedAgentSessionId' in record) {
    if (record.selectedAgentSessionId === null) result.selectedAgentSessionId = null
    else if (
      typeof record.selectedAgentSessionId === 'string' &&
      record.selectedAgentSessionId.trim().length > 0 &&
      record.selectedAgentSessionId.length <= 256 &&
      !/[\u0000-\u001f]/.test(record.selectedAgentSessionId)
    ) {
      result.selectedAgentSessionId = record.selectedAgentSessionId.trim()
    } else invalidParams('selectedAgentSessionId 格式无效。')
  }
  for (const key of ['selectedBotChat', 'selectedBackfillBotChat'] as const) {
    if (key in record) {
      if (record[key] === null) result[key] = null
      else {
        const selected: SelectedBotChat | null = normalizeSelectedBotChat(record[key])
        if (!selected) invalidParams(`${key} 格式无效。`)
        result[key] = selected
      }
    }
  }
  if ('promptDraft' in record) {
    if (typeof record.promptDraft !== 'string' || record.promptDraft.length > MAX_DRAFT_CHARS) {
      invalidParams(`promptDraft 必须是长度不超过 ${MAX_DRAFT_CHARS} 的字符串。`)
    }
    result.promptDraft = record.promptDraft
  }
  if ('replyDraft' in record) {
    if (typeof record.replyDraft !== 'string' || record.replyDraft.length > MAX_DRAFT_CHARS) {
      invalidParams(`replyDraft 必须是长度不超过 ${MAX_DRAFT_CHARS} 的字符串。`)
    }
    result.replyDraft = record.replyDraft
  }
  if ('mode' in record) {
    if (record.mode !== 'dispatch' && record.mode !== 'collect') invalidParams('mode 必须是 dispatch 或 collect。')
    result.mode = record.mode as OperationMode
  }
  if ('autoSelectFiles' in record) {
    if (typeof record.autoSelectFiles !== 'boolean') invalidParams('autoSelectFiles 必须是布尔值。')
    result.autoSelectFiles = record.autoSelectFiles
  }
  if ('attachments' in record) {
    if (!Array.isArray(record.attachments) || record.attachments.length > MAX_ATTACHMENTS) {
      invalidParams(`attachments 必须是最多 ${MAX_ATTACHMENTS} 项的数组。`)
    }
    const normalized: SelectedAttachment[] = []
    for (const item of record.attachments) {
      const attachment = normalizeAttachment(item)
      if (!attachment) invalidParams('attachments 包含无效项。')
      normalized.push(attachment)
    }
    result.attachments = normalized
  }
  if ('lastDispatch' in record) {
    if (record.lastDispatch === null) result.lastDispatch = null
    else {
      const dispatch = normalizeDispatchRecord(record.lastDispatch)
      if (!dispatch) invalidParams('lastDispatch 格式无效。')
      result.lastDispatch = dispatch
    }
  }
  if ('lastBackfill' in record) {
    if (record.lastBackfill === null) result.lastBackfill = null
    else {
      const backfill = normalizeBackfillRecord(record.lastBackfill)
      if (!backfill) invalidParams('lastBackfill 格式无效。')
      result.lastBackfill = backfill
    }
  }
  return result
}

export function applyInstancePatch(instance: WorkspaceInstance, patch: InstanceUpdatePatch): WorkspaceInstance {
  const next: WorkspaceInstance = { ...instance }
  if (patch.selectedChatGpt !== undefined) next.selectedChatGpt = patch.selectedChatGpt
  if (patch.selectedAgentSessionId !== undefined) next.selectedAgentSessionId = patch.selectedAgentSessionId
  if (patch.selectedBotChat !== undefined) next.selectedBotChat = patch.selectedBotChat
  if (patch.selectedBackfillBotChat !== undefined) next.selectedBackfillBotChat = patch.selectedBackfillBotChat
  if (patch.promptDraft !== undefined) next.promptDraft = patch.promptDraft
  if (patch.replyDraft !== undefined) next.replyDraft = patch.replyDraft
  if (patch.mode !== undefined) next.mode = patch.mode
  if (patch.autoSelectFiles !== undefined) next.autoSelectFiles = patch.autoSelectFiles
  if (patch.attachments !== undefined) next.attachments = patch.attachments
  if (patch.lastDispatch !== undefined) next.lastDispatch = patch.lastDispatch
  if (patch.lastBackfill !== undefined) next.lastBackfill = patch.lastBackfill
  return next
}

export async function instanceGet(orca: OrcaWorkerApi, input: { workspaceId?: unknown } | undefined): Promise<InstanceGetResult> {
  const workspaceId = validWorkspaceId(input?.workspaceId)
  if (!workspaceId) invalidParams('workspaceId 不能为空。')
  return jsonSafe({ workspaceId, instance: await loadStoredInstance(orca, workspaceId) })
}

export async function instanceCreate(
  orca: OrcaWorkerApi,
  input: { workspaceId?: unknown } | undefined
): Promise<InstanceCreateResult> {
  const workspaceId = validWorkspaceId(input?.workspaceId)
  if (!workspaceId) invalidParams('workspaceId 不能为空。')
  const workspaces = await listWorkspaces(orca)
  if (!workspaces.some((row) => row.id === workspaceId)) {
    throw Object.assign(new Error('当前工作区不在 workspace.list 的精确 ID 列表中，无法创建实例。'), {
      code: 'workspace_not_found'
    })
  }
  const existing = await loadStoredInstance(orca, workspaceId)
  if (existing) return jsonSafe({ workspaceId, created: false, instance: existing })
  const instance: WorkspaceInstance = {
    schemaVersion: 1,
    workspaceId,
    createdAt: Date.now(),
    selectedChatGpt: null,
    selectedAgentSessionId: null,
    selectedBotChat: null,
    selectedBackfillBotChat: null,
    promptDraft: '',
    replyDraft: '',
    mode: 'dispatch',
    autoSelectFiles: true,
    attachments: [],
    lastDispatch: null,
    lastBackfill: null
  }
  await saveInstance(orca, instance)
  return jsonSafe({ workspaceId, created: true, instance })
}

export async function instanceUpdate(
  orca: OrcaWorkerApi,
  input: { workspaceId?: unknown; patch?: unknown } | undefined
): Promise<InstanceUpdateResult> {
  const workspaceId = validWorkspaceId(input?.workspaceId)
  if (!workspaceId) invalidParams('workspaceId 不能为空。')
  const patch = validatePatch(input?.patch)
  const existing = await loadStoredInstance(orca, workspaceId)
  if (!existing) throw Object.assign(new Error('当前工作区还没有协作实例。'), { code: 'instance_not_found' })
  const next = applyInstancePatch(existing, patch)
  await saveInstance(orca, next)
  return jsonSafe({ workspaceId, instance: next })
}

function legacyStorageCandidates(): string[] {
  const candidates: string[] = []
  const suffix = join('orca', 'plugins-data', LEGACY_PLUGIN_KEY, 'storage.json')
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA
    if (appData) candidates.push(join(appData, suffix))
  } else if (process.platform === 'darwin') {
    const home = process.env.HOME
    if (home) candidates.push(join(home, 'Library', 'Application Support', suffix))
  } else {
    const config = process.env.XDG_CONFIG_HOME || (process.env.HOME ? join(process.env.HOME, '.config') : '')
    if (config) candidates.push(join(config, suffix))
  }
  return candidates
}

function normalizeLegacyInstance(raw: unknown, encodedKeyWorkspaceId: string): WorkspaceInstance | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  const workspaceId =
    typeof record.workspaceId === 'string' && record.workspaceId.length > 0
      ? record.workspaceId
      : encodedKeyWorkspaceId
  if (!workspaceId) return null
  if (typeof record.createdAt !== 'number' || !Number.isFinite(record.createdAt)) return null
  const selectedChatGpt = record.selectedChatGpt === null ? null : normalizeSelectedChatGpt(record.selectedChatGpt)
  if (record.selectedChatGpt !== null && record.selectedChatGpt !== undefined && !selectedChatGpt) return null
  const legacyAgentId = record.selectedAgentSessionId
  const selectedAgentSessionId =
    typeof legacyAgentId === 'string' && legacyAgentId.length > 0 ? legacyAgentId.slice(0, 256) : null
  if (record.selectedAgentSessionId !== null && record.selectedAgentSessionId !== undefined && !selectedAgentSessionId) {
    return null
  }
  return {
    schemaVersion: 1,
    workspaceId,
    createdAt: record.createdAt,
    selectedChatGpt: selectedChatGpt ?? null,
    selectedAgentSessionId,
    selectedBotChat: null,
    selectedBackfillBotChat: null,
    promptDraft: typeof record.promptDraft === 'string' ? record.promptDraft.slice(0, MAX_DRAFT_CHARS) : '',
    replyDraft: typeof record.replyDraft === 'string' ? record.replyDraft.slice(0, MAX_DRAFT_CHARS) : '',
    mode: record.mode === 'collect' ? 'collect' : 'dispatch',
    autoSelectFiles: true,
    attachments: [],
    lastDispatch: null,
    lastBackfill: null
  }
}

async function readMigrationStatus(orca: OrcaWorkerApi): Promise<MigrationStatus | null> {
  const raw = await orca.storage.get(MIGRATION_KEY)
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Partial<MigrationStatus>
  if (record.schemaVersion !== STORAGE_SCHEMA_VERSION) return null
  return {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    legacyPluginKey: LEGACY_PLUGIN_KEY,
    legacySourcePath: typeof record.legacySourcePath === 'string' ? record.legacySourcePath : null,
    migrated: typeof record.migrated === 'number' ? record.migrated : 0,
    skippedExisting: typeof record.skippedExisting === 'number' ? record.skippedExisting : 0,
    invalid: typeof record.invalid === 'number' ? record.invalid : 0,
    errors: Array.isArray(record.errors) ? (record.errors as unknown[]).filter((e): e is string => typeof e === 'string') : [],
    completedAt: typeof record.completedAt === 'number' ? record.completedAt : null
  }
}

async function migrateLegacyStorage(orca: OrcaWorkerApi, sourcePathOverride?: string): Promise<MigrationStatus> {
  const oldStatus = await readMigrationStatus(orca)
  if (oldStatus && oldStatus.completedAt !== null) return oldStatus

  const status: MigrationStatus = {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    legacyPluginKey: LEGACY_PLUGIN_KEY,
    legacySourcePath: null,
    migrated: 0,
    skippedExisting: 0,
    invalid: 0,
    errors: [],
    completedAt: null
  }

  const candidates = sourcePathOverride ? [sourcePathOverride] : legacyStorageCandidates()
  let sourcePath: string | null = null
  let parsed: unknown = null
  let notFound = true
  for (const candidate of candidates) {
    try {
      const text = await readFile(candidate, 'utf8')
      sourcePath = candidate
      notFound = false
      try {
        parsed = JSON.parse(text)
      } catch (err) {
        status.legacySourcePath = candidate
        status.errors.push(`旧存储 JSON 解析失败：${errorInfo(err).message}`)
        status.completedAt = Date.now()
        await orca.storage.set(MIGRATION_KEY, asJson(status))
        return status
      }
      break
    } catch (err) {
      const info = errorInfo(err) as { code?: string; message: string }
      if (info.code !== 'ENOENT') {
        status.errors.push(`读取旧存储失败：${info.message}`)
        status.legacySourcePath = candidate
        await orca.storage.set(MIGRATION_KEY, asJson(status))
        return status
      }
    }
  }
  if (notFound || !sourcePath) {
    status.completedAt = Date.now()
    await orca.storage.set(MIGRATION_KEY, asJson(status))
    return status
  }
  status.legacySourcePath = sourcePath
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    status.errors.push('旧存储根节点不是 JSON 对象，未迁移。')
    status.completedAt = Date.now()
    await orca.storage.set(MIGRATION_KEY, asJson(status))
    return status
  }
  const legacyMap = parsed as Record<string, unknown>
  for (const [key, value] of Object.entries(legacyMap)) {
    if (!key.startsWith(LEGACY_INSTANCE_PREFIX)) continue
    let encodedId = key.slice(LEGACY_INSTANCE_PREFIX.length)
    try {
      encodedId = decodeURIComponent(encodedId)
    } catch {
      // keep raw key suffix
    }
    const instance = normalizeLegacyInstance(value, encodedId)
    if (!instance) {
      status.invalid++
      status.errors.push(`旧实例无法解析，已保留原数据未删除：${key}`)
      continue
    }
    const existing = await loadStoredInstance(orca, instance.workspaceId)
    if (existing) {
      status.skippedExisting++
      continue
    }
    await saveInstance(orca, instance)
    status.migrated++
  }
  status.completedAt = Date.now()
  await orca.storage.set(MIGRATION_KEY, asJson(status))
  return status
}

export function ensureMigration(orca: OrcaWorkerApi, sourcePathOverride?: string): Promise<MigrationStatus> {
  if (sourcePathOverride) return migrateLegacyStorage(orca, sourcePathOverride)
  if (!migrationPromise) migrationPromise = migrateLegacyStorage(orca)
  return migrationPromise
}

export async function migrationStatus(orca: OrcaWorkerApi): Promise<MigrationStatus> {
  return jsonSafe(await ensureMigration(orca))
}
