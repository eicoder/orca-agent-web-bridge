// Platform-agnostic artifact management types, adapter contract and URL redaction helpers.
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  ArtifactDownloadItemResult,
  ArtifactImageQuality,
  ArtifactKind,
  ArtifactLocator,
  ArtifactPlatform,
  ArtifactRecord,
  ArtifactSessionGroup,
  ArtifactUrlStatus
} from '../../protocol.ts'

export type {
  ArtifactDownloadItemResult,
  ArtifactImageQuality,
  ArtifactKind,
  ArtifactLocator,
  ArtifactPlatform,
  ArtifactRecord,
  ArtifactSessionGroup,
  ArtifactUrlStatus
}

export interface NormalizedSessionTarget {
  platform: ArtifactPlatform
  sessionUrl: string
  conversationId: string
}

export interface DiscoveredArtifactCandidate {
  kind: ArtifactKind
  name: string
  mimeType?: string
  ext?: string
  width?: number
  height?: number
  sizeBytes?: number
  downloadUrl: string | null
  previewUrl?: string | null
  urlStatus: ArtifactUrlStatus
  imageQuality?: ArtifactImageQuality
  imageQualityNote?: string
  locator: ArtifactLocator
  /** Stable fingerprint input (excluding expiring query signatures) for deduplication. */
  fingerprint: string
}

export interface AdapterScanOutput {
  ok: boolean
  sessionUrl: string
  sessionTitle: string
  conversationId: string
  candidates: DiscoveredArtifactCandidate[]
  virtualizedHint?: boolean
  errorCode?: string
  message?: string
}

export interface AdapterPrepareDownloadResult {
  ok: boolean
  /** If a fresh direct URL was found on the page, return it so the downloader can validate & fetch. */
  downloadUrl?: string | null
  /** If download should be triggered via `orca download --selector <selector>`, return a unique selector. */
  clickSelector?: string
  /** Optional cleanup expression to run on the page after `orca download` completes. */
  cleanupExpression?: string
  imageQuality?: ArtifactImageQuality
  imageQualityNote?: string
  suggestedName?: string
  errorCode?: string
  message?: string
}

export interface ArtifactAdapter {
  readonly platform: ArtifactPlatform
  readonly displayName: string
  /** Normalize a supported conversation URL into a stable grouping key; returns null if unsupported. */
  normalizeSessionUrl(rawUrl: string): NormalizedSessionTarget | null
  /** Validate whether a download or redirect target URL is allowed for this platform's artifacts. */
  isAllowedAssetUrl(rawUrl: string): { ok: boolean; reason?: string }
  /** Scan currently rendered DOM of a live browser tab without scrolling full history. */
  scanPage(pageId: string, expectedUrl: string, fallbackTitle?: string): Promise<AdapterScanOutput>
  /** Re-locate an artifact on a live page to refresh an expired URL or prepare a click-based download. */
  preparePageDownload(
    pageId: string,
    expectedUrl: string,
    record: ArtifactRecord
  ): Promise<AdapterPrepareDownloadResult>
}

export interface ArtifactRuntimeContext {
  orca: OrcaWorkerApi
}

/**
 * Redacts query strings, fragments, and Data/Blob payloads before logging or returning diagnostics.
 * Never leaks full Base64 data or signed query tokens.
 */
export function redactSignedUrl(rawUrl: string | null | undefined): string {
  if (!rawUrl) return ''
  const trimmed = rawUrl.trim()
  if (/^data:/i.test(trimmed)) {
    const comma = trimmed.indexOf(',')
    const header = (comma >= 0 ? trimmed.slice(0, comma) : trimmed.slice(0, 48)).replace(/\s+/g, '')
    return `${header.slice(0, 48)},<redacted>`
  }
  if (/^blob:/i.test(trimmed)) {
    const inner = trimmed.slice(5)
    try {
      const parsed = new URL(inner)
      return `blob:${parsed.origin}/<redacted>`
    } catch {
      return 'blob:<redacted>'
    }
  }
  try {
    const parsed = new URL(trimmed)
    const redactedQuery = parsed.search ? '?<redacted>' : ''
    const out = `${parsed.origin}${parsed.pathname}${redactedQuery}`
    return out.length > 140 ? `${out.slice(0, 120)}…<redacted>` : out
  } catch {
    return '<invalid-url>'
  }
}

/**
 * Sanitizes any error message in the business layer so Data URLs, Base64 blobs, signed tokens,
 * and oversized diagnostic payloads can never leak into UI or logs.
 */
export function sanitizeUserErrorMessage(raw: unknown, maxLen = 140): string {
  const text = raw instanceof Error ? raw.message : String(raw ?? '')
  let cleaned = text
    .replace(/data:[a-z0-9.+-]+\/[a-z0-9.+-]+(?:;[a-z0-9=.+-]+)*,[A-Za-z0-9+/=%\s_-]+/gi, '[已脱敏图片数据]')
    .replace(/null[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=%\s_-]+/gi, '[已脱敏图片数据]')
    .replace(/https?:\/\/[^\s"'()<>]+/gi, (match) => redactSignedUrl(match))
    .replace(/[A-Za-z0-9+/=]{80,}/g, '[已脱敏数据]')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (!cleaned) return '操作失败，请稍后重试。'
  if (cleaned.length > maxLen) {
    cleaned = `${cleaned.slice(0, Math.max(20, maxLen - 1)).trimEnd()}…`
  }
  return cleaned
}

/**
 * Strips expiring query/signature parameters to derive a stable URL-based fingerprint when available.
 */
export function stripVolatileUrlParams(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    const kept = new URLSearchParams()
    const stableKeys = ['id', 'file_id', 'asset_id', 'p']
    for (const key of stableKeys) {
      const value = parsed.searchParams.get(key)
      if (value) kept.set(key, value)
    }
    const qs = kept.toString()
    return `${parsed.origin}${parsed.pathname}${qs ? `?${qs}` : ''}`
  } catch {
    return rawUrl.split('?')[0] || rawUrl
  }
}
