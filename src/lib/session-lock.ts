// Shared per-session mutex preventing concurrent sends across AWP tasks, reverse collab and handoff workbench.
// Includes max-lease safety, strict existingToken fencing (expired tasks lose send/backfill permission),
// and exact-token release so an old task's finally can NEVER release a new task's lock.
import { normalizeChatGptSessionUrl } from './artifacts/adapters/chatgpt.ts'

export const DEFAULT_SESSION_LOCK_LEASE_MS = 16 * 60 * 1000 // 16 min safety lease (> max 15 min collab timeout)

export interface SessionLockHandle {
  token: string
  owner: 'awp' | 'workbench' | 'reverse'
  pageId: string
  sessionKey: string | null
  startedAt: number
  expiresAt: number
}

const activeLocks = new Map<string, SessionLockHandle>()

function normalizeSessionKey(rawUrl?: string | null): string | null {
  if (!rawUrl) return null
  const normalized = normalizeChatGptSessionUrl(rawUrl)
  if (normalized) return `url:${normalized.sessionUrl}`
  try {
    const u = new URL(rawUrl)
    const path = u.pathname.replace(/\/+$/, '') || '/'
    if (path === '/') return null // Blank tabs are uniquely identified by pageId until they get a conversation URL
    return `url:${u.origin}${path}`
  } catch {
    return null
  }
}

export function resetSessionLocksForTest(): void {
  activeLocks.clear()
}

export function evictExpiredSessionLocks(now = Date.now()): number {
  let evicted = 0
  for (const [token, lock] of activeLocks.entries()) {
    if (now >= lock.expiresAt) {
      activeLocks.delete(token)
      evicted += 1
    }
  }
  return evicted
}

export function isSessionLockValid(token: string | undefined | null, now = Date.now()): boolean {
  if (!token) return false
  const lock = activeLocks.get(token)
  if (!lock) return false
  if (now >= lock.expiresAt) {
    activeLocks.delete(token)
    return false
  }
  return true
}

export function findConflictingSessionLock(
  pageId?: string | null,
  rawUrl?: string | null,
  ignoreToken?: string,
  now = Date.now()
): SessionLockHandle | null {
  evictExpiredSessionLocks(now)
  const urlKey = normalizeSessionKey(rawUrl)
  for (const lock of activeLocks.values()) {
    if (ignoreToken && lock.token === ignoreToken) continue
    if (pageId && lock.pageId && lock.pageId === pageId) return lock
    if (urlKey && lock.sessionKey && lock.sessionKey === urlKey) return lock
  }
  return null
}

export function acquireSessionLock(options: {
  owner: 'awp' | 'workbench' | 'reverse'
  pageId: string
  url?: string | null
  existingToken?: string
  leaseMs?: number
  now?: number
}):
  | { ok: true; handle: SessionLockHandle; reused: boolean }
  | { ok: false; holder?: SessionLockHandle; reason: 'conflict' | 'lease_expired' } {
  const now = options.now ?? Date.now()
  evictExpiredSessionLocks(now)

  // Strict fencing: if caller claims an existingToken, it MUST still be live & unexpired.
  // Never fall through to acquire a fresh lock — expired old tasks lose send/backfill permission!
  if (options.existingToken) {
    const owned = activeLocks.get(options.existingToken)
    if (!owned || now >= owned.expiresAt) {
      if (owned) activeLocks.delete(options.existingToken)
      return { ok: false, reason: 'lease_expired' }
    }
    const nextUrlKey = normalizeSessionKey(options.url)
    if (nextUrlKey) owned.sessionKey = nextUrlKey
    if (options.pageId) owned.pageId = options.pageId
    return { ok: true, handle: owned, reused: true }
  }

  const conflict = findConflictingSessionLock(options.pageId, options.url, undefined, now)
  if (conflict) return { ok: false, holder: conflict, reason: 'conflict' }

  const leaseMs =
    typeof options.leaseMs === 'number' && Number.isFinite(options.leaseMs) && options.leaseMs > 0
      ? options.leaseMs
      : DEFAULT_SESSION_LOCK_LEASE_MS
  const token = `lock_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`
  const handle: SessionLockHandle = {
    token,
    owner: options.owner,
    pageId: options.pageId,
    sessionKey: normalizeSessionKey(options.url),
    startedAt: now,
    expiresAt: now + leaseMs
  }
  activeLocks.set(token, handle)
  return { ok: true, handle, reused: false }
}

export function updateSessionLockUrl(token: string, rawUrl: string): void {
  const lock = activeLocks.get(token)
  if (!lock) return
  if (Date.now() >= lock.expiresAt) {
    activeLocks.delete(token)
    return
  }
  const nextKey = normalizeSessionKey(rawUrl)
  if (nextKey) lock.sessionKey = nextKey
}

/**
 * Releases ONLY the exact lock matching `token`.
 * An old expired/released task's finally block can NEVER delete a newer task's lock.
 */
export function releaseSessionLock(token: string): void {
  activeLocks.delete(token)
}
