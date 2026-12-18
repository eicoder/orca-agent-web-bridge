// Shared ChatGPT-side /awb explicit trigger gate for Scene A (monitored ChatGPT conversations).
import { parseAwpReverseRequest } from '../awp/parser.ts'
import type { ParsedReverseRequest } from './types.ts'

export const AWB_TRIGGER_COMMAND = '/awb'

/**
 * Only a latest user message that starts (after leading whitespace) with `/awb` followed by
 * whitespace and a non-empty task description is a valid explicit trigger.
 */
export function hasExplicitAwbTrigger(userText: string): boolean {
  const trimmed = String(userText || '').replace(/^\s+/, '')
  return /^\/awb\s+\S/.test(trimmed)
}

export interface SceneATriggerEvaluation {
  hasTrigger: boolean
  /** True only when the explicit /awb trigger exists AND a raw (non-fenced) AWP_AGENT_REQUEST block was parsed. */
  matched: boolean
  parsed: ParsedReverseRequest
}

export function evaluateSceneATrigger(options: {
  userText: string
  answerText: string
  expectedParentRequestId?: string
}): SceneATriggerEvaluation {
  const hasTrigger = hasExplicitAwbTrigger(options.userText)
  if (!hasTrigger) {
    return { hasTrigger: false, matched: false, parsed: { ok: true, found: false } }
  }
  const parsed = parseAwpReverseRequest({
    answerText: options.answerText,
    ...(options.expectedParentRequestId ? { expectedParentRequestId: options.expectedParentRequestId } : {})
  })
  return { hasTrigger: true, matched: parsed.found, parsed }
}
