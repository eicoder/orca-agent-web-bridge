// Capability description service: combines static declarations with lightweight runtime session status.
import type { OrcaWorkerApi } from 'orca/worker'
import type { CapabilitiesResult, CapabilityItem, SessionAvailability } from '../../protocol.ts'
import { jsonSafe } from '../cli.ts'
import { resolveBaseDownloadRoot } from '../artifacts/downloader.ts'
import { loadArtifactPrefs } from '../artifacts/store.ts'
import { aiTabsFromTabs } from '../platforms.ts'
import { listCliTabs, listWorkspaces, resolveWorkspaceMapping } from '../workspace.ts'
import { buildChatGptStaticPlatformDescriptor, CHATGPT_STATIC_CAPABILITIES } from './chatgpt.ts'

export interface CapabilitiesRuntimeContext {
  orca: OrcaWorkerApi
}

export async function getCapabilities(
  ctx: CapabilitiesRuntimeContext,
  rawInput?: unknown
): Promise<CapabilitiesResult> {
  const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {}
  const workspaceId = typeof input.workspaceId === 'string' && input.workspaceId.trim() ? input.workspaceId.trim() : undefined

  let workspaceBound = false
  let workspacePath: string | null = null
  let openChatGptSessions = 0
  let openBlankTabs = 0

  if (workspaceId) {
    try {
      const workspaces = await listWorkspaces(ctx.orca)
      const ws = workspaces.find((w) => w.id === workspaceId)
      if (ws) {
        workspaceBound = true
        workspacePath = ws.path
      }
      const mapped = await resolveWorkspaceMapping(ctx.orca, workspaceId)
      if (mapped.ok) {
        const listed = await listCliTabs(mapped.value)
        if (listed.ok) {
          const chatgptTabs = aiTabsFromTabs(listed.tabs).filter((t) => t.platform === 'chatgpt')
          openChatGptSessions = chatgptTabs.filter((t) => t.kind === 'conversation').length
          openBlankTabs = chatgptTabs.filter((t) => t.kind === 'blank').length
        }
      }
    } catch {
      // Runtime probe is best-effort; static capabilities still remain accurate.
    }
  }

  const prefs = await loadArtifactPrefs(ctx.orca).catch(() => ({ schemaVersion: 1 as const, customDownloadDir: null }))
  const defaultDownloadDir = resolveBaseDownloadRoot(workspacePath, prefs.customDownloadDir)

  const hasAnyChatGptTab = openChatGptSessions > 0 || openBlankTabs > 0
  const capabilities: CapabilityItem[] = CHATGPT_STATIC_CAPABILITIES.map((item) => {
    let sessionAvailable: SessionAvailability
    if (item.platformSupport === 'unsupported' || item.pluginVerified === 'unsupported') {
      sessionAvailable = 'unavailable'
    } else if (!workspaceBound) {
      sessionAvailable = 'unknown'
    } else if (item.pluginVerified === 'verified') {
      // New sessions can always be created in a bound workspace; existing tabs make reuse immediately available.
      sessionAvailable = hasAnyChatGptTab ? 'available' : 'unknown'
    } else {
      sessionAvailable = 'unknown'
    }
    return { ...item, sessionAvailable }
  })

  const base = buildChatGptStaticPlatformDescriptor()

  return jsonSafe({
    ok: true,
    schemaVersion: 1,
    platforms: [
      {
        ...base,
        capabilities,
        runtime: {
          workspaceBound,
          openChatGptSessions,
          openBlankTabs,
          defaultDownloadDir
        }
      }
    ]
  })
}
