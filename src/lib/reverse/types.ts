// P06 reverse Agent invocation domain types (Scene A & Scene B).
import type {
  AwpDeliveryFormat,
  AwpDeliveryMode,
  AwpReverseRequestType,
  PendingReverseAction,
  ReverseSessionBinding,
  ReverseTaskRecord
} from '../../protocol.ts'

export type {
  AwpReverseRequestType,
  PendingReverseAction,
  ReverseSessionBinding,
  ReverseTaskRecord
}

export const READ_ONLY_REVERSE_REQUEST_TYPES: readonly AwpReverseRequestType[] = [
  'inspect_structure',
  'inspect_tech_stack',
  'find_implementation',
  'analyze_code',
  'gather_context',
  'provide_artifact'
] as const

export const GENERAL_TASK_REQUEST_TYPE: AwpReverseRequestType = 'general_task'

export const ALLOWED_REVERSE_REQUEST_TYPES: readonly AwpReverseRequestType[] = [
  ...READ_ONLY_REVERSE_REQUEST_TYPES,
  GENERAL_TASK_REQUEST_TYPE
] as const

export function isReadOnlyReverseRequestType(value: string): boolean {
  return (READ_ONLY_REVERSE_REQUEST_TYPES as readonly string[]).includes(value)
}

export function isAllowedReverseRequestType(value: string): value is AwpReverseRequestType {
  return (ALLOWED_REVERSE_REQUEST_TYPES as readonly string[]).includes(value)
}

export const DEFAULT_MAX_REVERSE_ROUNDS = 3
export const HARD_MAX_REVERSE_ROUNDS = 5
export const DEFAULT_COLLAB_TOTAL_TIMEOUT_MS = 10 * 60 * 1000 // 10 minutes shared across chain

export interface ParsedReverseRequest {
  ok: boolean
  found: boolean
  request?: {
    agentRequestId: string
    parentRequestId: string
    type: AwpReverseRequestType
    format: AwpDeliveryFormat
    task: string
    contextNeeded: string[]
    constraints: string[]
  }
  errorCode?: 'reverse_request_invalid' | 'reverse_request_action_denied' | 'reverse_request_multiple_blocks'
  message?: string
}

export interface PendingSceneBTask {
  agentRequestId: string
  parentRequestId: string
  workspaceId: string
  callerKey: string
  browserPageId: string
  sessionUrl: string
  conversationId?: string
  sessionMode: 'new' | 'reuse'
  expectedLastTurnKey: string
  deliveryMode: AwpDeliveryMode
  format: AwpDeliveryFormat
  round: number
  maxRounds: number
  chainStartedAt: number
  chainDeadlineAt: number
  allowReverseRequest: boolean
  pendingAction: PendingReverseAction
  lockToken: string
  status: 'pending' | 'completing' | 'completed' | 'cancelled' | 'expired'
}
