// AWP/1 (Agent Web Protocol) domain types and error codes — UI-agnostic and MCP-ready.
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  AwpArtifactSummary,
  AwpAttachmentInput,
  AwpDeliveryFormat,
  AwpDeliveryMode,
  AwpErrorCode,
  AwpSessionTarget,
  AwpTaskInput,
  AwpTaskOutput,
  AwpTaskStatus
} from '../../protocol.ts'

export type {
  AwpArtifactSummary,
  AwpAttachmentInput,
  AwpDeliveryFormat,
  AwpDeliveryMode,
  AwpErrorCode,
  AwpSessionTarget,
  AwpTaskInput,
  AwpTaskOutput,
  AwpTaskStatus
}

export interface AwpRuntimeContext {
  orca: OrcaWorkerApi
}

export interface AwpParsedResult {
  ok: boolean
  protocolMatched: boolean
  format?: AwpDeliveryFormat
  content?: string
  json?: unknown
  errorCode?: AwpErrorCode
  message?: string
}

export interface AwpTurnSnapshot {
  url: string
  loggedIn: boolean
  loginReason?: string
  isGeneratingGlobal: boolean
  statusTexts: string[]
  turnKeys: string[]
  matchedTurnFound: boolean
  matchedTurnKey?: string
  matchedTurnState?: string | null
  matchedHasAnswerNode: boolean
  matchedHasActionButtons: boolean
  matchedHasBusyIndicator: boolean
  matchedPendingImages: number
  matchedAnswerLength: number
  matchedMediaCount: number
  concurrentNewTurns: string[]
}
