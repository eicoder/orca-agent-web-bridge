// Platform adapter registry for artifact management (V1: ChatGPT only; extensible to other platforms).
import type { ArtifactAdapter, ArtifactPlatform, NormalizedSessionTarget } from '../types.ts'
import { chatGptArtifactAdapter } from './chatgpt.ts'

const ADAPTERS: Record<ArtifactPlatform, ArtifactAdapter> = {
  chatgpt: chatGptArtifactAdapter
}

export function artifactAdapterForPlatform(platform: ArtifactPlatform): ArtifactAdapter | null {
  return ADAPTERS[platform] ?? null
}

export function resolveArtifactAdapterForUrl(
  rawUrl: string
): { adapter: ArtifactAdapter; target: NormalizedSessionTarget } | null {
  for (const adapter of Object.values(ADAPTERS)) {
    const target = adapter.normalizeSessionUrl(rawUrl)
    if (target) return { adapter, target }
  }
  return null
}
