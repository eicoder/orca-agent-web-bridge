// Unified Worker-level artifact download queue & concurrency scheduler.
// Shared by UI and MCP with workspace+destDir isolation, per-session page serialization, and deleted-record guards.
import type {
  ArtifactDownloadItemResult,
  ArtifactDownloadQueueSnapshot,
  ArtifactDownloadTaskState
} from '../../protocol.ts'
import { sanitizeUserErrorMessage } from './types.ts'

export const MAX_DIRECT_CONCURRENCY = 3
export const MAX_PAGE_CONCURRENCY = 2

export type DownloadExecutionLane = 'direct' | 'page'

export interface QueuedDownloadJob {
  artifactId: string
  name: string
  sessionUrl: string
  lane: DownloadExecutionLane
  /** Optional scope key (workspaceId + destDir) so different workspaces/destinations never share results wrongly. */
  dedupScope?: string
  execute: () => Promise<ArtifactDownloadItemResult>
}

interface InternalJobEntry {
  dedupKey: string
  job: QueuedDownloadJob
  promise: Promise<ArtifactDownloadItemResult>
  resolve: (value: ArtifactDownloadItemResult) => void
}

const taskStates = new Map<string, ArtifactDownloadTaskState>()
const activePromises = new Map<string, Promise<ArtifactDownloadItemResult>>()
const deletedArtifactIds = new Set<string>()
const pendingQueue: InternalJobEntry[] = []
const activeSessionLocks = new Set<string>()
const sessionPageChains = new Map<string, Promise<void>>()
let activeDirectCount = 0
let activePageCount = 0

function cloneState(state: ArtifactDownloadTaskState): ArtifactDownloadTaskState {
  return {
    ...state,
    ...(state.timings ? { timings: { ...state.timings } } : {})
  }
}

/**
 * Serializes any browser-page operation for a given ChatGPT sessionUrl.
 * Also protects direct-lane downloads that fall back to page-assisted refresh/fetch!
 */
export async function withSessionPageLock<T>(sessionUrl: string, fn: () => Promise<T>): Promise<T> {
  const key = sessionUrl || '__default__'
  const prev = sessionPageChains.get(key) ?? Promise.resolve()
  let release!: () => void
  const next = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = prev.then(() => next)
  sessionPageChains.set(key, tail)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (sessionPageChains.get(key) === tail) {
      sessionPageChains.delete(key)
    }
  }
}

function drainQueue(): void {
  let i = 0
  while (i < pendingQueue.length) {
    const entry = pendingQueue[i]!
    const { lane, sessionUrl } = entry.job
    const canRunDirect = lane === 'direct' && activeDirectCount < MAX_DIRECT_CONCURRENCY
    const canRunPage = lane === 'page' && activePageCount < MAX_PAGE_CONCURRENCY && !activeSessionLocks.has(sessionUrl)
    if (!canRunDirect && !canRunPage) {
      i++
      continue
    }

    pendingQueue.splice(i, 1)
    if (lane === 'direct') {
      activeDirectCount++
    } else {
      activePageCount++
      activeSessionLocks.add(sessionUrl)
    }

    const prev = taskStates.get(entry.job.artifactId)
    if (!deletedArtifactIds.has(entry.job.artifactId)) {
      taskStates.set(entry.job.artifactId, {
        artifactId: entry.job.artifactId,
        name: entry.job.name,
        sessionUrl: entry.job.sessionUrl,
        status: 'downloading',
        queuedAt: prev?.queuedAt ?? Date.now(),
        startedAt: Date.now()
      })
    }

    void entry.job
      .execute()
      .then((res) => {
        const sanitizedRes = res.ok ? res : { ...res, message: sanitizeUserErrorMessage(res.message || '下载失败', 140) }
        if (!deletedArtifactIds.has(entry.job.artifactId)) {
          const current = taskStates.get(entry.job.artifactId)
          taskStates.set(entry.job.artifactId, {
            artifactId: entry.job.artifactId,
            name: sanitizedRes.name || entry.job.name,
            sessionUrl: entry.job.sessionUrl,
            status: sanitizedRes.ok ? 'downloaded' : 'failed',
            ...(current?.queuedAt ? { queuedAt: current.queuedAt } : {}),
            ...(current?.startedAt ? { startedAt: current.startedAt } : {}),
            finishedAt: Date.now(),
            ...(sanitizedRes.savedPath ? { savedPath: sanitizedRes.savedPath } : {}),
            ...(sanitizedRes.sizeBytes !== undefined ? { sizeBytes: sanitizedRes.sizeBytes } : {}),
            ...(sanitizedRes.method ? { method: sanitizedRes.method } : {}),
            ...(sanitizedRes.errorCode ? { errorCode: sanitizedRes.errorCode } : {}),
            ...(sanitizedRes.ok ? {} : { errorMessage: sanitizeUserErrorMessage(sanitizedRes.message || '下载失败', 100) }),
            ...(sanitizedRes.timings ? { timings: sanitizedRes.timings } : {})
          })
        }
        entry.resolve(sanitizedRes)
      })
      .catch((err) => {
        const message = sanitizeUserErrorMessage(err, 100)
        const failedResult: ArtifactDownloadItemResult = {
          artifactId: entry.job.artifactId,
          name: entry.job.name,
          ok: false,
          errorCode: 'unexpected_error',
          message
        }
        if (!deletedArtifactIds.has(entry.job.artifactId)) {
          const current = taskStates.get(entry.job.artifactId)
          taskStates.set(entry.job.artifactId, {
            artifactId: entry.job.artifactId,
            name: entry.job.name,
            sessionUrl: entry.job.sessionUrl,
            status: 'failed',
            ...(current?.queuedAt ? { queuedAt: current.queuedAt } : {}),
            ...(current?.startedAt ? { startedAt: current.startedAt } : {}),
            finishedAt: Date.now(),
            errorCode: 'unexpected_error',
            errorMessage: message
          })
        }
        entry.resolve(failedResult)
      })
      .finally(() => {
        activePromises.delete(entry.dedupKey)
        if (lane === 'direct') {
          activeDirectCount = Math.max(0, activeDirectCount - 1)
        } else {
          activePageCount = Math.max(0, activePageCount - 1)
          activeSessionLocks.delete(sessionUrl)
        }
        drainQueue()
      })
  }
}

/**
 * Enqueues a download job into the shared Worker queue.
 * Deduplicates only when `(dedupScope, artifactId)` match, so different workspaces/destDirs never share wrong paths.
 */
export function enqueueDownloadJob(job: QueuedDownloadJob): {
  accepted: boolean
  alreadyActive: boolean
  promise: Promise<ArtifactDownloadItemResult>
  state: ArtifactDownloadTaskState
} {
  deletedArtifactIds.delete(job.artifactId)
  const dedupKey = `${job.dedupScope || 'default'}::${job.artifactId}`
  const existing = activePromises.get(dedupKey)
  if (existing) {
    const state = taskStates.get(job.artifactId) ?? {
      artifactId: job.artifactId,
      name: job.name,
      sessionUrl: job.sessionUrl,
      status: 'downloading'
    }
    return { accepted: false, alreadyActive: true, promise: existing, state: cloneState(state) }
  }

  let resolveFn!: (value: ArtifactDownloadItemResult) => void
  const promise = new Promise<ArtifactDownloadItemResult>((resolve) => {
    resolveFn = resolve
  })

  const state: ArtifactDownloadTaskState = {
    artifactId: job.artifactId,
    name: job.name,
    sessionUrl: job.sessionUrl,
    status: 'queued',
    queuedAt: Date.now()
  }
  taskStates.set(job.artifactId, state)
  activePromises.set(dedupKey, promise)
  pendingQueue.push({ dedupKey, job, promise, resolve: resolveFn })
  drainQueue()

  const latest = taskStates.get(job.artifactId) ?? state
  return { accepted: true, alreadyActive: false, promise, state: cloneState(latest) }
}

export function getDownloadTaskState(artifactId: string): ArtifactDownloadTaskState | null {
  const st = taskStates.get(artifactId)
  return st ? cloneState(st) : null
}

/**
 * Marks an artifact record as deleted so an in-flight download cannot restore stale UI state.
 */
export function clearDownloadTaskState(artifactId: string): void {
  deletedArtifactIds.add(artifactId)
  taskStates.delete(artifactId)
}

export function getDownloadQueueSnapshot(): ArtifactDownloadQueueSnapshot {
  const tasks: ArtifactDownloadTaskState[] = []
  let queuedCount = 0
  let downloadingCount = 0
  for (const st of taskStates.values()) {
    if (st.status === 'queued') queuedCount++
    else if (st.status === 'downloading') downloadingCount++
    tasks.push(cloneState(st))
  }
  return {
    activeCount: queuedCount + downloadingCount,
    queuedCount,
    downloadingCount,
    directActive: activeDirectCount,
    pageActive: activePageCount,
    tasks
  }
}

export function resetDownloadQueueForTest(): void {
  taskStates.clear()
  activePromises.clear()
  deletedArtifactIds.clear()
  pendingQueue.length = 0
  activeSessionLocks.clear()
  sessionPageChains.clear()
  activeDirectCount = 0
  activePageCount = 0
}
