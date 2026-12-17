// Persistent artifact metadata store backed by orca.storage (sharded per normalized session URL).
import { createHash } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import { asJson } from '../cli.ts'
import type {
  ArtifactImageQuality,
  ArtifactKind,
  ArtifactLocator,
  ArtifactPlatform,
  ArtifactRecord,
  ArtifactSessionGroup,
  ArtifactUrlStatus,
  DiscoveredArtifactCandidate
} from './types.ts'

export const ARTIFACT_SCHEMA_VERSION = 1
export const ARTIFACT_INDEX_KEY = 'bridge.artifact.v1:index'
export const ARTIFACT_SESSION_PREFIX = 'bridge.artifact.v1:session:'
export const ARTIFACT_PREFS_KEY = 'bridge.artifact.v1:prefs'
const MAX_SESSIONS = 200
const MAX_ARTIFACTS_PER_SESSION = 300
const MAX_SUPPRESSED_PER_SESSION = 500

export interface SessionIndexEntry {
  sessionUrl: string
  sessionTitle: string
  platform: ArtifactPlatform
  conversationId: string
  storageKey: string
  lastSeenAt: number
  artifactCount: number
  suppressedCount: number
}

interface StoredIndex {
  schemaVersion: 1
  sessions: SessionIndexEntry[]
}

interface StoredSessionShard {
  schemaVersion: 1
  sessionUrl: string
  sessionTitle: string
  platform: ArtifactPlatform
  conversationId: string
  lastSeenAt: number
  artifacts: ArtifactRecord[]
  suppressedIds: string[]
}

export interface ArtifactPrefs {
  schemaVersion: 1
  customDownloadDir: string | null
}

let writeChain: Promise<unknown> = Promise.resolve()

export function resetArtifactStoreQueueForTest(): void {
  writeChain = Promise.resolve()
}

function enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
  const next = writeChain.then(task, task)
  writeChain = next.then(
    () => undefined,
    () => undefined
  )
  return next
}

export function sessionStorageKey(sessionUrl: string): string {
  const digest = createHash('sha256').update(sessionUrl).digest('hex').slice(0, 16)
  return `${ARTIFACT_SESSION_PREFIX}${digest}`
}

export function makeArtifactId(platform: ArtifactPlatform, sessionUrl: string, fingerprint: string): string {
  const digest = createHash('sha256')
    .update(`${platform}\0${sessionUrl}\0${fingerprint}`)
    .digest('hex')
    .slice(0, 20)
  return `art_${digest}`
}

function normalizeLocator(raw: unknown): ArtifactLocator | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (r.strategy !== 'chatgpt-dom-v1') return null
  const role = r.elementRole
  if (role !== 'image' && role !== 'link' && role !== 'button' && role !== 'card') return null
  const occurrenceIndex =
    typeof r.occurrenceIndex === 'number' && Number.isFinite(r.occurrenceIndex) && r.occurrenceIndex >= 0
      ? Math.floor(r.occurrenceIndex)
      : 0
  return {
    strategy: 'chatgpt-dom-v1',
    ...(typeof r.turnKey === 'string' && r.turnKey ? { turnKey: r.turnKey.slice(0, 256) } : {}),
    ...(typeof r.turnIndex === 'number' && Number.isFinite(r.turnIndex) ? { turnIndex: Math.floor(r.turnIndex) } : {}),
    ...(typeof r.messageKey === 'string' && r.messageKey ? { messageKey: r.messageKey.slice(0, 256) } : {}),
    elementRole: role,
    ...(typeof r.label === 'string' && r.label ? { label: r.label.slice(0, 512) } : {}),
    ...(typeof r.hrefHint === 'string' && r.hrefHint ? { hrefHint: r.hrefHint.slice(0, 1024) } : {}),
    ...(typeof r.assetIdHint === 'string' && r.assetIdHint ? { assetIdHint: r.assetIdHint.slice(0, 256) } : {}),
    occurrenceIndex
  }
}

function normalizeUrlStatus(value: unknown): ArtifactUrlStatus {
  return value === 'direct' || value === 'locator_only' || value === 'expired' ? value : 'unknown'
}

function normalizeImageQuality(value: unknown): ArtifactImageQuality | undefined {
  return value === 'original' || value === 'preview_only' || value === 'unknown' ? value : undefined
}

export function normalizeArtifactRecord(raw: unknown): ArtifactRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (typeof r.id !== 'string' || !r.id.trim()) return null
  if (r.platform !== 'chatgpt') return null
  if (typeof r.sessionUrl !== 'string' || !r.sessionUrl.trim()) return null
  if (typeof r.conversationId !== 'string' || !r.conversationId.trim()) return null
  if (r.kind !== 'image' && r.kind !== 'file') return null
  if (typeof r.name !== 'string' || !r.name.trim()) return null
  const locator = normalizeLocator(r.locator)
  if (!locator) return null
  if (typeof r.discoveredAt !== 'number' || !Number.isFinite(r.discoveredAt)) return null
  if (typeof r.lastSeenAt !== 'number' || !Number.isFinite(r.lastSeenAt)) return null
  const imageQuality = normalizeImageQuality(r.imageQuality)
  return {
    id: r.id.slice(0, 64),
    schemaVersion: 1,
    platform: 'chatgpt',
    sessionUrl: r.sessionUrl.slice(0, 2048),
    sessionTitle: typeof r.sessionTitle === 'string' && r.sessionTitle.trim() ? r.sessionTitle.slice(0, 256) : '未命名对话',
    conversationId: r.conversationId.slice(0, 256),
    ...(typeof r.workspaceId === 'string' && r.workspaceId ? { workspaceId: r.workspaceId.slice(0, 1024) } : {}),
    kind: r.kind,
    name: r.name.slice(0, 512),
    ...(typeof r.mimeType === 'string' && r.mimeType ? { mimeType: r.mimeType.slice(0, 128) } : {}),
    ...(typeof r.ext === 'string' && r.ext ? { ext: r.ext.slice(0, 32) } : {}),
    ...(typeof r.width === 'number' && Number.isFinite(r.width) && r.width > 0 ? { width: Math.floor(r.width) } : {}),
    ...(typeof r.height === 'number' && Number.isFinite(r.height) && r.height > 0 ? { height: Math.floor(r.height) } : {}),
    ...(typeof r.sizeBytes === 'number' && Number.isFinite(r.sizeBytes) && r.sizeBytes >= 0
      ? { sizeBytes: Math.floor(r.sizeBytes) }
      : {}),
    downloadUrl: typeof r.downloadUrl === 'string' && r.downloadUrl.trim() ? r.downloadUrl.slice(0, 4096) : null,
    ...(typeof r.previewUrl === 'string' && r.previewUrl.trim() ? { previewUrl: r.previewUrl.slice(0, 4096) } : {}),
    urlStatus: normalizeUrlStatus(r.urlStatus),
    ...(typeof r.urlObservedAt === 'number' && Number.isFinite(r.urlObservedAt) ? { urlObservedAt: r.urlObservedAt } : {}),
    ...(imageQuality ? { imageQuality } : {}),
    ...(typeof r.imageQualityNote === 'string' && r.imageQualityNote
      ? { imageQualityNote: r.imageQualityNote.slice(0, 512) }
      : {}),
    locator,
    discoveredAt: r.discoveredAt,
    lastSeenAt: r.lastSeenAt,
    ...(typeof r.lastDownloadedAt === 'number' && Number.isFinite(r.lastDownloadedAt)
      ? { lastDownloadedAt: r.lastDownloadedAt }
      : {}),
    ...(typeof r.lastSavedPath === 'string' && r.lastSavedPath ? { lastSavedPath: r.lastSavedPath.slice(0, 4096) } : {})
  }
}

async function loadIndex(orca: OrcaWorkerApi): Promise<StoredIndex> {
  const raw = await orca.storage.get(ARTIFACT_INDEX_KEY)
  if (!raw || typeof raw !== 'object') return { schemaVersion: 1, sessions: [] }
  const r = raw as Record<string, unknown>
  const rows = Array.isArray(r.sessions) ? r.sessions : []
  const sessions: SessionIndexEntry[] = []
  const seen = new Set<string>()
  for (const item of rows) {
    if (!item || typeof item !== 'object') continue
    const e = item as Record<string, unknown>
    if (typeof e.sessionUrl !== 'string' || !e.sessionUrl.trim() || seen.has(e.sessionUrl)) continue
    if (e.platform !== 'chatgpt') continue
    if (typeof e.conversationId !== 'string' || !e.conversationId.trim()) continue
    seen.add(e.sessionUrl)
    sessions.push({
      sessionUrl: e.sessionUrl,
      sessionTitle: typeof e.sessionTitle === 'string' && e.sessionTitle.trim() ? e.sessionTitle : '未命名对话',
      platform: 'chatgpt',
      conversationId: e.conversationId,
      storageKey: typeof e.storageKey === 'string' && e.storageKey ? e.storageKey : sessionStorageKey(e.sessionUrl),
      lastSeenAt: typeof e.lastSeenAt === 'number' && Number.isFinite(e.lastSeenAt) ? e.lastSeenAt : 0,
      artifactCount: typeof e.artifactCount === 'number' && Number.isFinite(e.artifactCount) ? Math.max(0, Math.floor(e.artifactCount)) : 0,
      suppressedCount:
        typeof e.suppressedCount === 'number' && Number.isFinite(e.suppressedCount) ? Math.max(0, Math.floor(e.suppressedCount)) : 0
    })
  }
  return { schemaVersion: 1, sessions: sessions.slice(0, MAX_SESSIONS) }
}

async function saveIndex(orca: OrcaWorkerApi, index: StoredIndex): Promise<void> {
  const trimmed: StoredIndex = {
    schemaVersion: 1,
    sessions: index.sessions
      .slice()
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
      .slice(0, MAX_SESSIONS)
  }
  await orca.storage.set(ARTIFACT_INDEX_KEY, asJson(trimmed))
}

async function loadSessionShard(orca: OrcaWorkerApi, sessionUrl: string): Promise<StoredSessionShard | null> {
  const raw = await orca.storage.get(sessionStorageKey(sessionUrl))
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (typeof r.sessionUrl !== 'string' || r.sessionUrl !== sessionUrl) return null
  if (r.platform !== 'chatgpt') return null
  const artifacts = Array.isArray(r.artifacts)
    ? r.artifacts.map(normalizeArtifactRecord).filter((a): a is ArtifactRecord => a !== null).slice(0, MAX_ARTIFACTS_PER_SESSION)
    : []
  const suppressedIds = Array.isArray(r.suppressedIds)
    ? [...new Set(r.suppressedIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0))].slice(
        0,
        MAX_SUPPRESSED_PER_SESSION
      )
    : []
  return {
    schemaVersion: 1,
    sessionUrl,
    sessionTitle: typeof r.sessionTitle === 'string' && r.sessionTitle.trim() ? r.sessionTitle : '未命名对话',
    platform: 'chatgpt',
    conversationId: typeof r.conversationId === 'string' && r.conversationId.trim() ? r.conversationId : 'session',
    lastSeenAt: typeof r.lastSeenAt === 'number' && Number.isFinite(r.lastSeenAt) ? r.lastSeenAt : 0,
    artifacts,
    suppressedIds
  }
}

async function saveSessionShard(orca: OrcaWorkerApi, shard: StoredSessionShard): Promise<void> {
  await orca.storage.set(sessionStorageKey(shard.sessionUrl), asJson(shard))
}

export async function loadArtifactPrefs(orca: OrcaWorkerApi): Promise<ArtifactPrefs> {
  const raw = await orca.storage.get(ARTIFACT_PREFS_KEY)
  if (!raw || typeof raw !== 'object') return { schemaVersion: 1, customDownloadDir: null }
  const r = raw as Record<string, unknown>
  const customDownloadDir =
    typeof r.customDownloadDir === 'string' && r.customDownloadDir.trim().length > 0 && r.customDownloadDir.length <= 2048
      ? r.customDownloadDir.trim()
      : null
  return { schemaVersion: 1, customDownloadDir }
}

export async function saveArtifactPrefs(orca: OrcaWorkerApi, prefs: ArtifactPrefs): Promise<ArtifactPrefs> {
  return enqueueWrite(async () => {
    const clean: ArtifactPrefs = {
      schemaVersion: 1,
      customDownloadDir: prefs.customDownloadDir ? prefs.customDownloadDir.trim().slice(0, 2048) : null
    }
    await orca.storage.set(ARTIFACT_PREFS_KEY, asJson(clean))
    return clean
  })
}

export interface MergeDiscoveredInput {
  platform: ArtifactPlatform
  sessionUrl: string
  sessionTitle: string
  conversationId: string
  workspaceId?: string
  mode: 'auto' | 'manual'
  candidates: DiscoveredArtifactCandidate[]
}

export interface MergeDiscoveredOutput {
  added: number
  updated: number
  restored: number
  skippedSuppressed: number
  totalInSession: number
  artifacts: ArtifactRecord[]
}

export async function mergeDiscoveredArtifacts(
  orca: OrcaWorkerApi,
  input: MergeDiscoveredInput
): Promise<MergeDiscoveredOutput> {
  return enqueueWrite(async () => {
    const now = Date.now()
    const index = await loadIndex(orca)
    const existingShard = await loadSessionShard(orca, input.sessionUrl)
    const shard: StoredSessionShard = existingShard ?? {
      schemaVersion: 1,
      sessionUrl: input.sessionUrl,
      sessionTitle: input.sessionTitle || '未命名对话',
      platform: input.platform,
      conversationId: input.conversationId,
      lastSeenAt: now,
      artifacts: [],
      suppressedIds: []
    }
    shard.sessionTitle = input.sessionTitle || shard.sessionTitle
    shard.conversationId = input.conversationId || shard.conversationId
    shard.lastSeenAt = now

    const byId = new Map<string, ArtifactRecord>(shard.artifacts.map((a) => [a.id, a]))
    const suppressed = new Set<string>(shard.suppressedIds)

    let added = 0
    let updated = 0
    let restored = 0
    let skippedSuppressed = 0

    for (const candidate of input.candidates) {
      const id = makeArtifactId(input.platform, input.sessionUrl, candidate.fingerprint)
      if (suppressed.has(id)) {
        if (input.mode === 'auto') {
          skippedSuppressed += 1
          continue
        }
        // Manual rediscovery explicitly restores previously deleted records.
        suppressed.delete(id)
        restored += 1
      }

      const prev = byId.get(id)
      if (prev) {
        const next: ArtifactRecord = {
          ...prev,
          sessionTitle: shard.sessionTitle,
          conversationId: shard.conversationId,
          ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
          name: candidate.name || prev.name,
          ...(candidate.mimeType ? { mimeType: candidate.mimeType } : {}),
          ...(candidate.ext ? { ext: candidate.ext } : {}),
          ...(candidate.width ? { width: candidate.width } : {}),
          ...(candidate.height ? { height: candidate.height } : {}),
          ...(candidate.sizeBytes !== undefined ? { sizeBytes: candidate.sizeBytes } : {}),
          downloadUrl: candidate.downloadUrl ?? prev.downloadUrl,
          ...(candidate.previewUrl !== undefined ? { previewUrl: candidate.previewUrl } : {}),
          urlStatus: candidate.downloadUrl ? 'direct' : candidate.urlStatus,
          ...(candidate.downloadUrl ? { urlObservedAt: now } : {}),
          ...(candidate.imageQuality ? { imageQuality: candidate.imageQuality } : {}),
          ...(candidate.imageQualityNote !== undefined ? { imageQualityNote: candidate.imageQualityNote } : {}),
          locator: candidate.locator,
          lastSeenAt: now
        }
        byId.set(id, next)
        updated += 1
      } else {
        const record: ArtifactRecord = {
          id,
          schemaVersion: 1,
          platform: input.platform,
          sessionUrl: input.sessionUrl,
          sessionTitle: shard.sessionTitle,
          conversationId: shard.conversationId,
          ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
          kind: candidate.kind,
          name: candidate.name,
          ...(candidate.mimeType ? { mimeType: candidate.mimeType } : {}),
          ...(candidate.ext ? { ext: candidate.ext } : {}),
          ...(candidate.width ? { width: candidate.width } : {}),
          ...(candidate.height ? { height: candidate.height } : {}),
          ...(candidate.sizeBytes !== undefined ? { sizeBytes: candidate.sizeBytes } : {}),
          downloadUrl: candidate.downloadUrl,
          ...(candidate.previewUrl ? { previewUrl: candidate.previewUrl } : {}),
          urlStatus: candidate.downloadUrl ? 'direct' : candidate.urlStatus,
          ...(candidate.downloadUrl ? { urlObservedAt: now } : {}),
          ...(candidate.imageQuality ? { imageQuality: candidate.imageQuality } : {}),
          ...(candidate.imageQualityNote ? { imageQualityNote: candidate.imageQualityNote } : {}),
          locator: candidate.locator,
          discoveredAt: now,
          lastSeenAt: now
        }
        byId.set(id, record)
        if (restored === 0 || !existingShard?.suppressedIds.includes(id)) {
          added += 1
        }
      }
    }

    shard.artifacts = [...byId.values()].slice(0, MAX_ARTIFACTS_PER_SESSION)
    shard.suppressedIds = [...suppressed].slice(0, MAX_SUPPRESSED_PER_SESSION)

    const shouldPersist = shard.artifacts.length > 0 || shard.suppressedIds.length > 0
    if (shouldPersist) {
      await saveSessionShard(orca, shard)
      const entry: SessionIndexEntry = {
        sessionUrl: shard.sessionUrl,
        sessionTitle: shard.sessionTitle,
        platform: shard.platform,
        conversationId: shard.conversationId,
        storageKey: sessionStorageKey(shard.sessionUrl),
        lastSeenAt: shard.lastSeenAt,
        artifactCount: shard.artifacts.length,
        suppressedCount: shard.suppressedIds.length
      }
      const existingIdx = index.sessions.findIndex((s) => s.sessionUrl === shard.sessionUrl)
      if (existingIdx >= 0) index.sessions[existingIdx] = entry
      else index.sessions.unshift(entry)
      await saveIndex(orca, index)
    }

    return {
      added,
      updated,
      restored,
      skippedSuppressed,
      totalInSession: shard.artifacts.length,
      artifacts: shard.artifacts
    }
  })
}

export async function listArtifactGroups(
  orca: OrcaWorkerApi,
  filter: { sessionUrl?: string; kind?: ArtifactKind } = {}
): Promise<ArtifactSessionGroup[]> {
  const index = await loadIndex(orca)
  const targetEntries = filter.sessionUrl
    ? index.sessions.filter((entry) => entry.sessionUrl === filter.sessionUrl)
    : index.sessions

  const groups: ArtifactSessionGroup[] = []
  for (const entry of targetEntries) {
    const shard = await loadSessionShard(orca, entry.sessionUrl)
    if (!shard) continue
    const artifacts = filter.kind
      ? shard.artifacts.filter((a) => a.kind === filter.kind)
      : shard.artifacts.slice()
    if (artifacts.length === 0) continue
    groups.push({
      sessionUrl: shard.sessionUrl,
      sessionTitle: shard.sessionTitle,
      platform: shard.platform,
      conversationId: shard.conversationId,
      lastSeenAt: shard.lastSeenAt,
      artifactCount: artifacts.length,
      imageCount: artifacts.filter((a) => a.kind === 'image').length,
      fileCount: artifacts.filter((a) => a.kind === 'file').length,
      suppressedCount: shard.suppressedIds.length,
      artifacts
    })
  }
  groups.sort((a, b) => b.lastSeenAt - a.lastSeenAt)
  return groups
}

export async function findArtifactById(orca: OrcaWorkerApi, artifactId: string): Promise<ArtifactRecord | null> {
  const index = await loadIndex(orca)
  for (const entry of index.sessions) {
    const shard = await loadSessionShard(orca, entry.sessionUrl)
    if (!shard) continue
    const found = shard.artifacts.find((a) => a.id === artifactId)
    if (found) return found
  }
  return null
}

export async function findArtifactsByIds(orca: OrcaWorkerApi, artifactIds: string[]): Promise<Map<string, ArtifactRecord>> {
  const wanted = new Set(artifactIds)
  const found = new Map<string, ArtifactRecord>()
  if (wanted.size === 0) return found
  const index = await loadIndex(orca)
  for (const entry of index.sessions) {
    if (found.size === wanted.size) break
    const shard = await loadSessionShard(orca, entry.sessionUrl)
    if (!shard) continue
    for (const art of shard.artifacts) {
      if (wanted.has(art.id)) found.set(art.id, art)
    }
  }
  return found
}

export async function updateArtifactRecord(
  orca: OrcaWorkerApi,
  artifactId: string,
  updater: (prev: ArtifactRecord) => ArtifactRecord
): Promise<ArtifactRecord | null> {
  return enqueueWrite(async () => {
    const index = await loadIndex(orca)
    for (const entry of index.sessions) {
      const shard = await loadSessionShard(orca, entry.sessionUrl)
      if (!shard) continue
      const idx = shard.artifacts.findIndex((a) => a.id === artifactId)
      if (idx < 0) continue
      const next = updater(shard.artifacts[idx]!)
      shard.artifacts[idx] = next
      await saveSessionShard(orca, shard)
      return next
    }
    return null
  })
}

export async function deleteArtifactRecordsFromStore(
  orca: OrcaWorkerApi,
  artifactIds: string[]
): Promise<{ deletedCount: number }> {
  return enqueueWrite(async () => {
    const target = new Set(artifactIds.filter((id) => typeof id === 'string' && id.trim().length > 0))
    if (target.size === 0) return { deletedCount: 0 }
    const index = await loadIndex(orca)
    let deletedCount = 0
    let indexChanged = false

    for (let i = 0; i < index.sessions.length; i++) {
      const entry = index.sessions[i]!
      const shard = await loadSessionShard(orca, entry.sessionUrl)
      if (!shard) continue
      const before = shard.artifacts.length
      const removed: string[] = []
      shard.artifacts = shard.artifacts.filter((a) => {
        if (target.has(a.id)) {
          removed.push(a.id)
          return false
        }
        return true
      })
      if (removed.length > 0) {
        deletedCount += before - shard.artifacts.length
        const suppressed = new Set(shard.suppressedIds)
        for (const id of removed) suppressed.add(id)
        shard.suppressedIds = [...suppressed].slice(0, MAX_SUPPRESSED_PER_SESSION)
        await saveSessionShard(orca, shard)
        index.sessions[i] = {
          ...entry,
          artifactCount: shard.artifacts.length,
          suppressedCount: shard.suppressedIds.length
        }
        indexChanged = true
      }
    }

    if (indexChanged) await saveIndex(orca, index)
    return { deletedCount }
  })
}
