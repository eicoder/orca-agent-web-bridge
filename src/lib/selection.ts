// Pure extracted-file selection rules shared by the workbench and future agent-facing callers.
import type { FileCandidate, SelectedAttachment } from '../protocol.ts'

export type ExtractMode = 'refresh' | 'merge'

export function fileCandidateKey(file: { path: string; realPath?: string | null }): string {
  return String(file.realPath || file.path || '')
    .replace(/\\/g, '/')
    .replace(/\/$/, '')
    .toLowerCase()
}

export function isSelectableCandidate(candidate: FileCandidate): boolean {
  return (
    candidate.exists &&
    candidate.isRegularFile &&
    candidate.uploadable &&
    !candidate.isDirectory &&
    candidate.kind !== 'blocked'
  )
}

export interface ReconcileExtractedFilesInput {
  detected: FileCandidate[]
  currentAttachments: SelectedAttachment[]
  autoSelect: boolean
  mode: ExtractMode
}

export interface ReconcileExtractedFilesResult {
  attachments: SelectedAttachment[]
  autoSelectCandidates: FileCandidate[]
}

/**
 * Reconciles file candidates recognized from reply text with current selections.
 * Manual attachments and their selection state are never changed or replaced.
 * In refresh mode, stale auto-selected attachments are dropped; when autoSelect is true,
 * every valid recognized candidate not already attached is returned for selection.
 */
export function reconcileExtractedFiles(input: ReconcileExtractedFilesInput): ReconcileExtractedFilesResult {
  if (input.mode === 'merge') {
    return { attachments: input.currentAttachments, autoSelectCandidates: [] }
  }
  const validDetected = input.detected.filter(isSelectableCandidate)
  const validKeys = new Set(validDetected.map(fileCandidateKey))
  const kept = input.currentAttachments.filter(
    (attachment) => attachment.source === 'manual' || validKeys.has(fileCandidateKey(attachment))
  )
  if (!input.autoSelect) {
    return { attachments: kept, autoSelectCandidates: [] }
  }
  const keptKeys = new Set(kept.map(fileCandidateKey))
  return {
    attachments: kept,
    autoSelectCandidates: validDetected.filter((candidate) => !keptKeys.has(fileCandidateKey(candidate)))
  }
}
