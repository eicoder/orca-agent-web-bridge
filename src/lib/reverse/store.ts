// Persistent store for P06 reverse collaboration bindings, deduplication & restart-safe task state.
import type { OrcaWorkerApi } from 'orca/worker'
import type { ReverseSessionBinding, ReverseTaskRecord } from '../../protocol.ts'
import { asJson, jsonSafe } from '../cli.ts'

export const REVERSE_BINDINGS_KEY = 'bridge.reverse.v1:bindings'
export const REVERSE_PROCESSED_KEY = 'bridge.reverse.v1:processed'
export const REVERSE_TASKS_KEY = 'bridge.reverse.v1:tasks'

const MAX_PROCESSED_IDS = 500
const MAX_TASK_HISTORY = 100

interface StoredProcessed {
  schemaVersion: 1
  requestIds: string[]
  turnKeys: string[]
}

let writeQueue: Promise<unknown> = Promise.resolve()

export function resetReverseStoreQueueForTest(): void {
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

export async function listReverseBindings(orca: OrcaWorkerApi, workspaceId?: string): Promise<ReverseSessionBinding[]> {
  const raw = await orca.storage.get(REVERSE_BINDINGS_KEY)
  const list = Array.isArray(raw) ? (raw as unknown as ReverseSessionBinding[]) : []
  const valid = list.filter(
    (b) => b && typeof b === 'object' && typeof b.workspaceId === 'string' && typeof b.sessionUrl === 'string'
  )
  return jsonSafe(workspaceId ? valid.filter((b) => b.workspaceId === workspaceId) : valid)
}

export async function upsertReverseBinding(
  orca: OrcaWorkerApi,
  binding: ReverseSessionBinding
): Promise<ReverseSessionBinding> {
  return enqueue(async () => {
    const all = await listReverseBindings(orca)
    const idx = all.findIndex((b) => b.workspaceId === binding.workspaceId && b.sessionUrl === binding.sessionUrl)
    if (idx >= 0) all[idx] = binding
    else all.unshift(binding)
    await orca.storage.set(REVERSE_BINDINGS_KEY, asJson(all.slice(0, 50)))
    return jsonSafe(binding)
  })
}

export async function removeReverseBinding(
  orca: OrcaWorkerApi,
  workspaceId: string,
  sessionUrl: string
): Promise<boolean> {
  return enqueue(async () => {
    const all = await listReverseBindings(orca)
    const next = all.filter((b) => !(b.workspaceId === workspaceId && b.sessionUrl === sessionUrl))
    if (next.length === all.length) return false
    await orca.storage.set(REVERSE_BINDINGS_KEY, asJson(next))
    return true
  })
}

async function loadProcessed(orca: OrcaWorkerApi): Promise<StoredProcessed> {
  const raw = await orca.storage.get(REVERSE_PROCESSED_KEY)
  if (!raw || typeof raw !== 'object') return { schemaVersion: 1, requestIds: [], turnKeys: [] }
  const r = raw as Record<string, unknown>
  return {
    schemaVersion: 1,
    requestIds: Array.isArray(r.requestIds) ? r.requestIds.filter((x): x is string => typeof x === 'string') : [],
    turnKeys: Array.isArray(r.turnKeys) ? r.turnKeys.filter((x): x is string => typeof x === 'string') : []
  }
}

export async function isReverseRequestProcessed(
  orca: OrcaWorkerApi,
  agentRequestId: string,
  turnKey?: string
): Promise<boolean> {
  const proc = await loadProcessed(orca)
  if (proc.requestIds.includes(agentRequestId)) return true
  if (turnKey && proc.turnKeys.includes(turnKey)) return true
  return false
}

export async function markReverseRequestProcessed(
  orca: OrcaWorkerApi,
  agentRequestId: string,
  turnKey?: string
): Promise<void> {
  await enqueue(async () => {
    const proc = await loadProcessed(orca)
    if (!proc.requestIds.includes(agentRequestId)) proc.requestIds.push(agentRequestId)
    if (turnKey && !proc.turnKeys.includes(turnKey)) proc.turnKeys.push(turnKey)
    proc.requestIds = proc.requestIds.slice(-MAX_PROCESSED_IDS)
    proc.turnKeys = proc.turnKeys.slice(-MAX_PROCESSED_IDS)
    await orca.storage.set(REVERSE_PROCESSED_KEY, asJson(proc))
  })
}

export async function listReverseTasks(orca: OrcaWorkerApi, workspaceId?: string): Promise<ReverseTaskRecord[]> {
  const raw = await orca.storage.get(REVERSE_TASKS_KEY)
  const list = Array.isArray(raw) ? (raw as unknown as ReverseTaskRecord[]) : []
  const valid = list.filter((t) => t && typeof t === 'object' && typeof t.agentRequestId === 'string')
  return jsonSafe(workspaceId ? valid.filter((t) => t.workspaceId === workspaceId) : valid)
}

export async function upsertReverseTask(orca: OrcaWorkerApi, task: ReverseTaskRecord): Promise<ReverseTaskRecord> {
  return enqueue(async () => {
    const all = await listReverseTasks(orca)
    const idx = all.findIndex((t) => t.agentRequestId === task.agentRequestId)
    if (idx >= 0) all[idx] = task
    else all.unshift(task)
    await orca.storage.set(REVERSE_TASKS_KEY, asJson(all.slice(0, MAX_TASK_HISTORY)))
    return jsonSafe(task)
  })
}

/**
 * Called on worker activate(): marks any pre-restart in-flight reverse tasks as interrupted_by_restart
 * so restarting the plugin NEVER auto-reruns unfinished tasks.
 */
export async function markUnfinishedReverseTasksOnRestart(orca: OrcaWorkerApi): Promise<number> {
  return enqueue(async () => {
    const all = await listReverseTasks(orca)
    let changed = 0
    const now = Date.now()
    for (let i = 0; i < all.length; i++) {
      const t = all[i]!
      if (t.status === 'pending_confirmation' || t.status === 'running_agent' || t.status === 'awaiting_completion') {
        all[i] = {
          ...t,
          status: 'interrupted_by_restart',
          message: '插件重启，未完成的反向协作任务已中止（不会自动重跑）。',
          updatedAt: now
        }
        changed += 1
      }
    }
    if (changed > 0) {
      await orca.storage.set(REVERSE_TASKS_KEY, asJson(all))
    }
    return changed
  })
}

export async function migrateReverseWorkspaceAlias(
  orca: OrcaWorkerApi,
  fromWorkspaceId: string,
  toWorkspaceId: string
): Promise<{ bindings: number; tasks: number }> {
  if (!fromWorkspaceId || !toWorkspaceId || fromWorkspaceId === toWorkspaceId) return { bindings: 0, tasks: 0 }
  return enqueue(async () => {
    let bindings = 0
    let tasks = 0
    const rawBindings = await orca.storage.get(REVERSE_BINDINGS_KEY)
    if (Array.isArray(rawBindings)) {
      const existingUrls = new Set<string>()
      for (const item of rawBindings) {
        const rec = item as unknown as Record<string, unknown> | null
        if (rec && typeof rec === 'object' && rec.workspaceId === toWorkspaceId && typeof rec.sessionUrl === 'string') {
          existingUrls.add(rec.sessionUrl)
        }
      }
      const next = rawBindings.map((item) => {
        const binding = item as unknown as ReverseSessionBinding | null
        if (!binding || typeof binding !== 'object' || binding.workspaceId !== fromWorkspaceId) return item
        if (existingUrls.has(binding.sessionUrl)) return item
        bindings += 1
        return { ...binding, workspaceId: toWorkspaceId }
      })
      if (bindings > 0) await orca.storage.set(REVERSE_BINDINGS_KEY, asJson(next))
    }
    const rawTasks = await orca.storage.get(REVERSE_TASKS_KEY)
    if (Array.isArray(rawTasks)) {
      const next = rawTasks.map((item) => {
        const task = item as unknown as ReverseTaskRecord | null
        if (!task || typeof task !== 'object' || task.workspaceId !== fromWorkspaceId) return item
        tasks += 1
        return { ...task, workspaceId: toWorkspaceId }
      })
      if (tasks > 0) await orca.storage.set(REVERSE_TASKS_KEY, asJson(next))
    }
    return { bindings, tasks }
  })
}
