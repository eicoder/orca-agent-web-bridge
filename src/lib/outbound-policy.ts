// User-authoritative workspace outbound transfer policy (stored in orca.storage).
// MCP tools and web content CANNOT modify this policy; only explicit user UI/command actions can.
import { basename } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { OutboundPolicyMode, WorkspaceOutboundPolicy } from '../protocol.ts'
import { asJson, invalidParams, jsonSafe } from './cli.ts'

export const OUTBOUND_POLICY_PREFIX = 'bridge.policy.v1:outbound:'
export const DEFAULT_MAX_OUTBOUND_CHARS = 30_000
export const MAX_OUTBOUND_CHARS_LIMIT = 100_000

const BLOCKED_OUTBOUND_BASENAME_RE =
  /^(?:\.env(?:\..+)?|id_rsa(?:\.pub)?|id_ed25519(?:\.pub)?|.*\.pem|.*\.key|.*\.p12|.*\.pfx|.*\.jks|.*secret.*|.*credential.*|.*token.*|.*\.exe|.*\.dll)$/i
const BLOCKED_OUTBOUND_SEGMENT_RE = /(?:^|[\\/])(?:\.git|node_modules|\.ssh|\.aws)(?:[\\/]|$)/i

const SECRET_TEXT_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: 'Private Key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { label: 'OpenAI/Anthropic API Key', re: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/ },
  { label: 'GitHub Token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { label: 'AWS Access Key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: 'Bearer Token', re: /\bAuthorization\s*:\s*Bearer\s+[A-Za-z0-9._-]{20,}/i },
  { label: 'Secret Assignment', re: /\b(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|PRIVATE_KEY|PASSWORD)\s*[:=]\s*["']?[A-Za-z0-9._\-/+]{16,}["']?/i }
]

export function outboundPolicyKey(workspaceId: string): string {
  return `${OUTBOUND_POLICY_PREFIX}${encodeURIComponent(workspaceId)}`
}

export function defaultOutboundPolicy(workspaceId: string): WorkspaceOutboundPolicy {
  return {
    schemaVersion: 1,
    workspaceId,
    mode: 'deny_all',
    maxOutboundChars: DEFAULT_MAX_OUTBOUND_CHARS,
    redactCheck: true,
    updatedAt: 0
  }
}

export function normalizeOutboundPolicy(raw: unknown, workspaceId: string): WorkspaceOutboundPolicy {
  if (!raw || typeof raw !== 'object') return defaultOutboundPolicy(workspaceId)
  const r = raw as Record<string, unknown>
  const mode: OutboundPolicyMode =
    r.mode === 'text_only' || r.mode === 'allow_attachments' ? r.mode : 'deny_all'
  const rawMax = typeof r.maxOutboundChars === 'number' && Number.isFinite(r.maxOutboundChars)
    ? Math.floor(r.maxOutboundChars)
    : DEFAULT_MAX_OUTBOUND_CHARS
  const maxOutboundChars = Math.max(1000, Math.min(MAX_OUTBOUND_CHARS_LIMIT, rawMax))
  return {
    schemaVersion: 1,
    workspaceId,
    mode,
    maxOutboundChars,
    redactCheck: r.redactCheck !== false,
    updatedAt: typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : 0
  }
}

export async function getWorkspaceOutboundPolicy(
  orca: OrcaWorkerApi,
  workspaceId: string
): Promise<WorkspaceOutboundPolicy> {
  if (!workspaceId.trim()) return defaultOutboundPolicy('')
  const raw = await orca.storage.get(outboundPolicyKey(workspaceId))
  return normalizeOutboundPolicy(raw, workspaceId)
}

/**
 * Only exposed to trusted panel/user command handlers — NEVER exposed to MCP or web callers.
 */
export async function setWorkspaceOutboundPolicy(
  orca: OrcaWorkerApi,
  rawInput: unknown
): Promise<WorkspaceOutboundPolicy> {
  const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {}
  const workspaceId = typeof input.workspaceId === 'string' ? input.workspaceId.trim() : ''
  if (!workspaceId) invalidParams('workspaceId 不能为空。')
  const mode = input.mode
  if (mode !== 'deny_all' && mode !== 'text_only' && mode !== 'allow_attachments') {
    invalidParams('mode 必须是 deny_all、text_only 或 allow_attachments。')
  }
  const prev = await getWorkspaceOutboundPolicy(orca, workspaceId)
  const rawMax = typeof input.maxOutboundChars === 'number' && Number.isFinite(input.maxOutboundChars)
    ? Math.floor(input.maxOutboundChars)
    : prev.maxOutboundChars
  const next: WorkspaceOutboundPolicy = {
    schemaVersion: 1,
    workspaceId,
    mode,
    maxOutboundChars: Math.max(1000, Math.min(MAX_OUTBOUND_CHARS_LIMIT, rawMax)),
    redactCheck: typeof input.redactCheck === 'boolean' ? input.redactCheck : prev.redactCheck,
    updatedAt: Date.now()
  }
  await orca.storage.set(outboundPolicyKey(workspaceId), asJson(next))
  orca.log(`policy.outbound.updated ws=${workspaceId} mode=${next.mode} maxChars=${next.maxOutboundChars}`)
  return jsonSafe(next)
}

export function scanOutboundTextForSecrets(text: string): { ok: true } | { ok: false; matchedLabel: string } {
  for (const rule of SECRET_TEXT_PATTERNS) {
    if (rule.re.test(text)) {
      return { ok: false, matchedLabel: rule.label }
    }
  }
  return { ok: true }
}

export function isBlockedOutboundFile(filePath: string): { blocked: boolean; reason?: string } {
  const name = basename(filePath)
  if (BLOCKED_OUTBOUND_BASENAME_RE.test(name)) {
    return { blocked: true, reason: `安全策略禁止对外上传敏感或可执行文件：${name}` }
  }
  if (BLOCKED_OUTBOUND_SEGMENT_RE.test(filePath)) {
    return { blocked: true, reason: `安全策略禁止对外上传敏感目录中的文件：${name}` }
  }
  return { blocked: false }
}

export interface OutboundCheckResult {
  ok: boolean
  errorCode?: 'outbound_policy_denied' | 'outbound_attachments_denied' | 'outbound_text_too_long' | 'outbound_secret_detected' | 'outbound_upload_blocked'
  message?: string
}

/**
 * Enforces user-configured workspace outbound policy across prompt/reply text AND attachments.
 * Agent-supplied confirmOutboundUpload NEVER overrides a stricter user policy.
 */
export async function enforceWorkspaceOutboundPolicy(
  orca: OrcaWorkerApi,
  options: {
    workspaceId: string
    text: string
    attachmentPaths?: string[]
  }
): Promise<OutboundCheckResult> {
  const policy = await getWorkspaceOutboundPolicy(orca, options.workspaceId)
  const attachments = options.attachmentPaths ?? []

  if (policy.mode === 'deny_all') {
    return {
      ok: false,
      errorCode: 'outbound_policy_denied',
      message: '当前工作区对外传输授权为默认禁止对外发送。请用户在 Agent Web Bridge 设置中显式开启授权。'
    }
  }

  if (attachments.length > 0) {
    if (policy.mode !== 'allow_attachments') {
      return {
        ok: false,
        errorCode: 'outbound_attachments_denied',
        message: '当前工作区对外传输授权仅允许发送脱敏文本，禁止上传本地附件（需在 Agent Web Bridge 设置中开启附件授权）。'
      }
    }
    for (const p of attachments) {
      const blocked = isBlockedOutboundFile(p)
      if (blocked.blocked) {
        return {
          ok: false,
          errorCode: 'outbound_upload_blocked',
          message: blocked.reason ?? '禁止上传敏感文件。'
        }
      }
    }
  }

  if (options.text.length > policy.maxOutboundChars) {
    return {
      ok: false,
      errorCode: 'outbound_text_too_long',
      message: `对外发送文本长度（${options.text.length} 字符）超过工作区策略上限（${policy.maxOutboundChars} 字符）。`
    }
  }

  if (policy.redactCheck) {
    const scan = scanOutboundTextForSecrets(options.text)
    if (!scan.ok) {
      return {
        ok: false,
        errorCode: 'outbound_secret_detected',
        message: `检测到疑似敏感凭据（${scan.matchedLabel}），已阻止对外发送。请先脱敏后再重试。`
      }
    }
  }

  return { ok: true }
}
