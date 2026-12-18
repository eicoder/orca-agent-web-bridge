// Reconciles workspace-scoped plugin storage when Orca changes a workspace's ID format
// (e.g. legacy "<repoId>::<path>" -> "identity:wt2:<host>:<instanceId>") for the same worktree path.
// Migration is copy-forward and non-destructive: legacy keys are kept for rollback.
import type { OrcaWorkerApi } from 'orca/worker'
import type { WorkspaceSummary } from '../protocol.ts'
import { asJson } from './cli.ts'
import { listWorkspaces, normalizeWorkspaceRef } from './workspace.ts'
import { INSTANCE_KEY_PREFIX, instanceKey, loadStoredInstance, saveInstance } from './instances.ts'
import { SETTINGS_PREFIX, migrateCollabWorkspaceAlias, migrateWorkspaceSettingsAlias } from './collab/store.ts'
import { OUTBOUND_POLICY_PREFIX, outboundPolicyKey } from './outbound-policy.ts'
import { migrateReverseWorkspaceAlias } from './reverse/store.ts'

export interface WorkspaceAliasMigrationResult {
  workspaceId: string
  aliases: string[]
  migrated: {
    instance: boolean
    settings: boolean
    policy: boolean
    collabRecords: number
    reverseBindings: number
    reverseTasks: number
  }
}

const aliasCache = new Map<string, Promise<WorkspaceAliasMigrationResult>>()

export function resetWorkspaceAliasCache(): void {
  aliasCache.clear()
}

function decodeAliasFromStorageKey(key: string): string | null {
  const prefix = key.startsWith(INSTANCE_KEY_PREFIX)
    ? INSTANCE_KEY_PREFIX
    : key.startsWith(SETTINGS_PREFIX)
      ? SETTINGS_PREFIX
      : key.startsWith(OUTBOUND_POLICY_PREFIX)
        ? OUTBOUND_POLICY_PREFIX
        : null
  if (!prefix) return null
  try {
    return decodeURIComponent(key.slice(prefix.length))
  } catch {
    return null
  }
}

function findLegacyPathAliases(
  current: WorkspaceSummary,
  workspaces: WorkspaceSummary[],
  storageKeys: string[]
): string[] {
  // Authorization-bearing storage is only inherited when workspace identity is unambiguous:
  // local host, unique normalized path, and repoId match when Orca exposes one.
  if (current.hostId && current.hostId !== 'local') return []
  const pathRef = normalizeWorkspaceRef(current.path)
  const samePath = workspaces.filter((row) => normalizeWorkspaceRef(row.path) === pathRef)
  if (samePath.length !== 1) return []
  const liveWorkspaceIds = new Set(workspaces.map((row) => row.id))
  const expectedRepoId = current.projectId && current.projectId.startsWith('repo:') ? current.projectId.slice('repo:'.length) : null
  const aliases = new Set<string>()
  const consider = (candidate: string): void => {
    if (!candidate || candidate === current.id || liveWorkspaceIds.has(candidate)) return
    if (candidate.startsWith('identity:')) return
    const sep = candidate.indexOf('::')
    if (sep < 0) return
    const repoId = candidate.slice(0, sep)
    const candidatePath = candidate.slice(sep + 2)
    if (normalizeWorkspaceRef(candidatePath) !== pathRef) return
    if (expectedRepoId && repoId !== expectedRepoId) return
    aliases.add(candidate)
  }
  for (const key of storageKeys) {
    const decoded = decodeAliasFromStorageKey(key)
    if (decoded) consider(decoded)
  }
  if (expectedRepoId) {
    consider(`${expectedRepoId}::${current.path}`)
  }
  // Multiple legacy identities for the same path are ambiguous: inherit nothing.
  return aliases.size === 1 ? [...aliases] : []
}

async function migrateAlias(orca: OrcaWorkerApi, workspaceId: string, aliases: string[]): Promise<WorkspaceAliasMigrationResult> {
  const result: WorkspaceAliasMigrationResult = {
    workspaceId,
    aliases,
    migrated: { instance: false, settings: false, policy: false, collabRecords: 0, reverseBindings: 0, reverseTasks: 0 }
  }
  if (aliases.length === 0) return result

  // Instance: restore newest legacy instance if the canonical workspace has none yet.
  if (!(await loadStoredInstance(orca, workspaceId))) {
    let best: { alias: string; createdAt: number } | null = null
    for (const alias of aliases) {
      const legacy = await loadStoredInstance(orca, alias)
      if (!legacy) continue
      if (!best || legacy.createdAt > best.createdAt) {
        best = { alias, createdAt: legacy.createdAt }
      }
    }
    if (best) {
      const legacy = await loadStoredInstance(orca, best.alias)
      if (legacy) {
        await saveInstance(orca, { ...legacy, workspaceId })
        result.migrated.instance = true
      }
    }
  }

  // Settings & outbound policy: copy when canonical key is absent.
  for (const alias of aliases) {
    if (!result.migrated.settings) {
      const ok = await migrateWorkspaceSettingsAlias(orca, alias, workspaceId).catch(() => false)
      if (ok) result.migrated.settings = true
    }
    if (!result.migrated.policy) {
      const current = await orca.storage.get(outboundPolicyKey(workspaceId)).catch(() => null)
      if (!current || typeof current !== 'object') {
        const legacyRaw = await orca.storage.get(outboundPolicyKey(alias)).catch(() => null)
        if (legacyRaw && typeof legacyRaw === 'object' && (legacyRaw as Record<string, unknown>).workspaceId === alias) {
          await orca.storage.set(outboundPolicyKey(workspaceId), asJson({ ...(legacyRaw as Record<string, unknown>), workspaceId }))
          result.migrated.policy = true
        }
      }
    }
  }

  // Collaboration records, reverse bindings and tasks keep their content; only workspaceId is re-pointed.
  for (const alias of aliases) {
    try {
      result.migrated.collabRecords += await migrateCollabWorkspaceAlias(orca, alias, workspaceId)
    } catch {
      // Keep refresh/load resilient; migration retries on next worker start.
    }
    try {
      const moved = await migrateReverseWorkspaceAlias(orca, alias, workspaceId)
      result.migrated.reverseBindings += moved.bindings
      result.migrated.reverseTasks += moved.tasks
    } catch {
      // Keep refresh/load resilient; migration retries on next worker start.
    }
  }
  return result
}

export async function ensureWorkspaceAliases(orca: OrcaWorkerApi, workspaceId: string): Promise<WorkspaceAliasMigrationResult> {
  const id = workspaceId.trim()
  if (!id) {
    return {
      workspaceId: '',
      aliases: [],
      migrated: { instance: false, settings: false, policy: false, collabRecords: 0, reverseBindings: 0, reverseTasks: 0 }
    }
  }
  const cached = aliasCache.get(id)
  if (cached) return cached
  const pending = (async (): Promise<WorkspaceAliasMigrationResult> => {
    const empty: WorkspaceAliasMigrationResult = {
      workspaceId: id,
      aliases: [],
      migrated: { instance: false, settings: false, policy: false, collabRecords: 0, reverseBindings: 0, reverseTasks: 0 }
    }
    if (!id.startsWith('identity:') || !orca.host?.call || !orca.storage?.keys) return empty
    const workspaces = await listWorkspaces(orca)
    const current = workspaces.find((row) => row.id === id)
    if (!current || current.kind !== 'worktree') return empty
    let storageKeys: string[] = []
    try {
      storageKeys = await orca.storage.keys()
    } catch {
      storageKeys = []
    }
    const aliases = findLegacyPathAliases(current, workspaces, storageKeys)
    return migrateAlias(orca, id, aliases)
  })()
  aliasCache.set(id, pending)
  try {
    return await pending
  } catch (error) {
    aliasCache.delete(id)
    throw error
  }
}
