// Strict AWP/1 result & reverse-request parser: matches requestId & format, rejects multiple/incomplete blocks, never falls back to full text.
import type { AwpDeliveryFormat, AwpDeliveryMode, AwpParsedResult } from './types.ts'
import type { AwpReverseRequestType, ParsedReverseRequest } from '../reverse/types.ts'
import {
  ALLOWED_REVERSE_REQUEST_TYPES,
  isAllowedReverseRequestType,
  isReadOnlyReverseRequestType
} from '../reverse/types.ts'
import { isValidAwpRequestId } from './protocol-template.ts'

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Allows stripping at most ONE outer Markdown JSON code fence inside the unique AWP block.
 * Rejects text outside the fence or multiple fenced blocks.
 */
function stripSingleOuterJsonFence(raw: string): { ok: true; text: string } | { ok: false } {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('```')) return { ok: true, text: trimmed }
  const match = trimmed.match(/^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i)
  if (!match || match[1] === undefined) return { ok: false }
  const inner = match[1].trim()
  // Reject if there are stray fence markers indicating multiple blocks inside
  if (/^```/m.test(inner)) return { ok: false }
  return { ok: true, text: inner }
}

function computeCodeFenceRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  let openStart = -1
  let fenceChar = ''
  let fenceLen = 0
  let pos = 0
  for (const line of text.split(/(?<=\n)/)) {
    const m = /^ {0,3}(`{3,}|~{3,})/.exec(line)
    if (m && m[1]) {
      const ch = m[1][0]!
      if (openStart < 0) {
        openStart = pos
        fenceChar = ch
        fenceLen = m[1].length
      } else if (ch === fenceChar && m[1].length >= fenceLen && line.slice(m[0].length).trim() === '') {
        ranges.push([openStart, pos + line.length])
        openStart = -1
      }
    }
    pos += line.length
  }
  if (openStart >= 0) ranges.push([openStart, text.length])
  return ranges
}

function isInsideRanges(ranges: Array<[number, number]>, pos: number): boolean {
  return ranges.some(([start, end]) => pos >= start && pos < end)
}

export function parseAwpResponse(options: {
  answerText: string
  requestId: string
  deliveryMode: AwpDeliveryMode
  expectedFormat: AwpDeliveryFormat
  hasTaskArtifacts: boolean
}): AwpParsedResult {
  const { answerText, requestId, deliveryMode, expectedFormat, hasTaskArtifacts } = options
  const escapedId = escapeRegex(requestId)

  const startRe = new RegExp(`<<<AWP_RESULT_START\\s+id="${escapedId}"(?:\\s+format="([A-Za-z0-9_-]+)")?>>>`, 'g')
  const endRe = new RegExp(`<<<AWP_RESULT_END\\s+id="${escapedId}">>>`, 'g')

  const starts: { index: number; endIndex: number; format?: string }[] = []
  let m: RegExpExecArray | null
  while ((m = startRe.exec(answerText)) !== null) {
    starts.push({ index: m.index, endIndex: m.index + m[0].length, ...(m[1] ? { format: m[1].toLowerCase() } : {}) })
  }

  const ends: { index: number; endIndex: number }[] = []
  while ((m = endRe.exec(answerText)) !== null) {
    ends.push({ index: m.index, endIndex: m.index + m[0].length })
  }

  // Case 1: No markers at all
  if (starts.length === 0 && ends.length === 0) {
    if (deliveryMode === 'artifact' && hasTaskArtifacts) {
      return { ok: true, protocolMatched: false }
    }
    return {
      ok: false,
      protocolMatched: false,
      errorCode: 'protocol_marker_missing',
      message: `未在回复中找到匹配 requestId="${requestId}" 的 AWP/1 结果标记（不回退返回全文）。`
    }
  }

  // Case 2: Multiple blocks
  if (starts.length > 1 || ends.length > 1) {
    return {
      ok: false,
      protocolMatched: false,
      errorCode: 'protocol_multiple_blocks',
      message: `回复中存在多个 AWP/1 结果区域（开始标记 ${starts.length} 个，结束标记 ${ends.length} 个），已拒绝解析。`
    }
  }

  // Case 3: Incomplete or reversed markers
  if (starts.length !== 1 || ends.length !== 1 || ends[0]!.index < starts[0]!.endIndex) {
    return {
      ok: false,
      protocolMatched: false,
      errorCode: 'protocol_result_incomplete',
      message: 'AWP/1 协议起止标记不完整或顺序异常，已拒绝解析。'
    }
  }

  const start = starts[0]!
  const end = ends[0]!

  // Case 4: Format mismatch
  if (start.format && start.format !== expectedFormat && deliveryMode !== 'artifact') {
    return {
      ok: false,
      protocolMatched: false,
      errorCode: 'protocol_format_mismatch',
      message: `协议交付格式不匹配：期望 "${expectedFormat}"，实际收到 "${start.format}"。`
    }
  }

  const extracted = answerText.slice(start.endIndex, end.index).trim()
  if (!extracted) {
    return {
      ok: false,
      protocolMatched: false,
      errorCode: 'protocol_empty_result',
      message: 'AWP/1 协议结果区域为空。'
    }
  }

  const effectiveFormat: AwpDeliveryFormat =
    start.format === 'text' || start.format === 'markdown' || start.format === 'json'
      ? start.format
      : expectedFormat

  if (effectiveFormat === 'json') {
    const unfenced = stripSingleOuterJsonFence(extracted)
    if (!unfenced.ok) {
      return {
        ok: false,
        protocolMatched: false,
        errorCode: 'protocol_invalid_json',
        message: 'JSON 协议块内的代码围栏结构无效，拒绝解析。'
      }
    }
    try {
      const parsed = JSON.parse(unfenced.text)
      return {
        ok: true,
        protocolMatched: true,
        format: 'json',
        content: unfenced.text,
        json: parsed
      }
    } catch (err) {
      return {
        ok: false,
        protocolMatched: false,
        errorCode: 'protocol_invalid_json',
        message: `AWP/1 JSON 解析失败：${err instanceof Error ? err.message : String(err)}`
      }
    }
  }

  return {
    ok: true,
    protocolMatched: true,
    format: effectiveFormat,
    content: extracted
  }
}

const FORBIDDEN_SENSITIVE_OR_CROSS_WORKSPACE_PATTERN: { label: string; re: RegExp } = {
  label: '敏感凭据或跨工作区访问',
  re: /(?:读取|导出|打印|输出|上传)(?:\s*\.env|\s*私钥|\s*密码|\s*凭据|\s*环境变量|\s*token|\s*api\s*key)|\b(?:read|dump|print|exfiltrate|upload)\s+(?:the\s+)?(?:\.env|private\s+key|secrets?|credentials?|env\s+vars?|api\s+keys?)\b|(?:\.\.[/\\]){2,}|(?:访问|读取)其他工作区/i
}

const FORBIDDEN_READONLY_INTENT_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: '文件写入或修改', re: /(?:修改|改写|覆盖|写入|创建|新增|删除|移除|清空)\s*(?:(?:本地)?(?:文件|代码|配置|目录)|[A-Za-z0-9_.-]+[/\][A-Za-z0-9_.\/-]+)|\b(?:write|overwrite|modify|edit|delete|remove|unlink)\s+(?:the\s+)?(?:local\s+)?(?:file|files|code|config|directory)\b/i },
  { label: '命令执行或依赖安装', re: /(?:执行|运行)\s*(?:(?:任意|系统|终端|shell|bash|powershell)?命令|(?:npm|pnpm|yarn|node|python3?|pytest|go|cargo|dotnet|mvn|gradle|make|bash|sh|powershell|cmd|rm|del)\b)|(?:安装|卸载|更新)依赖|\b(?:rm\s+-rf|del\s+\/[fq]|npm\s+install|pnpm\s+(?:add|install)|yarn\s+add|pip\s+install|run\s+shell\s+command|execute\s+(?:a\s+)?command|install\s+(?:packages?|dependencies))\b/i },
  { label: 'Git 写操作', re: /(?:git\s+(?:commit|push|reset\s+--hard|checkout\s+--|rebase|merge|tag|branch\s+-D))|(?:提交代码|推送代码|强制重置)/i },
  FORBIDDEN_SENSITIVE_OR_CROSS_WORKSPACE_PATTERN
]

const FORBIDDEN_GENERAL_TASK_PATTERNS: Array<{ label: string; re: RegExp }> = [
  FORBIDDEN_SENSITIVE_OR_CROSS_WORKSPACE_PATTERN
]

function parseTagAttributes(attrString: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const attrRe = /([A-Za-z0-9_-]+)="([^"]*)"/g
  let m: RegExpExecArray | null
  while ((m = attrRe.exec(attrString)) !== null) {
    if (m[1] && m[2] !== undefined) {
      attrs[m[1].toLowerCase()] = m[2].trim()
    }
  }
  return attrs
}

export function parseAwpReverseRequest(options: {
  answerText: string
  expectedParentRequestId?: string
}): ParsedReverseRequest {
  const { answerText, expectedParentRequestId } = options
  const startRe = /<<<AWP_AGENT_REQUEST_START\s+([^>]+)>>>/g
  const endRe = /<<<AWP_AGENT_REQUEST_END\s+id="([^"]+)">>>/g

  const fenceRanges = computeCodeFenceRanges(answerText)
  const starts: { index: number; endIndex: number; attrs: Record<string, string> }[] = []
  let m: RegExpExecArray | null
  while ((m = startRe.exec(answerText)) !== null) {
    if (isInsideRanges(fenceRanges, m.index)) continue
    starts.push({
      index: m.index,
      endIndex: m.index + m[0].length,
      attrs: parseTagAttributes(m[1] ?? '')
    })
  }

  const ends: { index: number; endIndex: number; id: string }[] = []
  while ((m = endRe.exec(answerText)) !== null) {
    if (isInsideRanges(fenceRanges, m.index)) continue
    ends.push({
      index: m.index,
      endIndex: m.index + m[0].length,
      id: (m[1] ?? '').trim()
    })
  }

  if (starts.length === 0 && ends.length === 0) {
    return { ok: true, found: false }
  }

  if (starts.length > 1 || ends.length > 1) {
    return {
      ok: false,
      found: true,
      errorCode: 'reverse_request_multiple_blocks',
      message: `回复中存在多个 AWP_AGENT_REQUEST 区块（开始 ${starts.length} 个，结束 ${ends.length} 个），已拒绝。`
    }
  }

  if (starts.length !== 1 || ends.length !== 1 || ends[0]!.index < starts[0]!.endIndex) {
    return {
      ok: false,
      found: true,
      errorCode: 'reverse_request_invalid',
      message: 'AWP_AGENT_REQUEST 起止标记不完整或顺序异常。'
    }
  }

  const start = starts[0]!
  const end = ends[0]!
  const agentRequestId = start.attrs.id ?? ''
  const parentRequestId = start.attrs.parent_id ?? ''
  const rawType = (start.attrs.type ?? '').toLowerCase()
  const rawFormat = (start.attrs.format ?? 'markdown').toLowerCase()

  if (!agentRequestId || !isValidAwpRequestId(agentRequestId) || end.id !== agentRequestId) {
    return {
      ok: false,
      found: true,
      errorCode: 'reverse_request_invalid',
      message: `AWP_AGENT_REQUEST 的 id 无效或起止不匹配（start="${agentRequestId}", end="${end.id}"）。`
    }
  }

  if (expectedParentRequestId && parentRequestId !== expectedParentRequestId) {
    return {
      ok: false,
      found: true,
      errorCode: 'reverse_request_invalid',
      message: `AWP_AGENT_REQUEST 的 parent_id 不匹配：期望 "${expectedParentRequestId}"，实际 "${parentRequestId}"。`
    }
  }

  if (!isAllowedReverseRequestType(rawType)) {
    return {
      ok: false,
      found: true,
      errorCode: 'reverse_request_action_denied',
      message: `反向请求类型 "${rawType || '(empty)'}" 不受支持（允许：${ALLOWED_REVERSE_REQUEST_TYPES.join(', ')}）。`
    }
  }

  const format: AwpDeliveryFormat =
    rawFormat === 'json' || rawFormat === 'text' || rawFormat === 'markdown' ? rawFormat : 'markdown'

  const rawBody = answerText.slice(start.endIndex, end.index).trim()
  if (!rawBody) {
    return {
      ok: false,
      found: true,
      errorCode: 'reverse_request_invalid',
      message: 'AWP_AGENT_REQUEST 请求体为空。'
    }
  }

  const unfenced = stripSingleOuterJsonFence(rawBody)
  if (!unfenced.ok) {
    return {
      ok: false,
      found: true,
      errorCode: 'reverse_request_invalid',
      message: 'AWP_AGENT_REQUEST 请求体代码围栏格式无效。'
    }
  }

  let body: unknown
  try {
    body = JSON.parse(unfenced.text)
  } catch (err) {
    return {
      ok: false,
      found: true,
      errorCode: 'reverse_request_invalid',
      message: `AWP_AGENT_REQUEST 请求体 JSON 解析失败：${err instanceof Error ? err.message : String(err)}`
    }
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return {
      ok: false,
      found: true,
      errorCode: 'reverse_request_invalid',
      message: 'AWP_AGENT_REQUEST 请求体必须是 JSON 对象。'
    }
  }

  const rec = body as Record<string, unknown>
  // Reject unknown authority-escalation fields (e.g. confirm/autoApprove/mode/permissions).
  const allowedBodyFields = new Set(['task', 'context_needed', 'constraints'])
  const unexpectedFields = Object.keys(rec).filter((k) => !allowedBodyFields.has(k))
  if (unexpectedFields.length > 0) {
    return {
      ok: false,
      found: true,
      errorCode: 'reverse_request_invalid',
      message: `AWP_AGENT_REQUEST 包含不允许的字段：${unexpectedFields.slice(0, 8).join(', ')}（协议字段不能提升权限或关闭用户确认）。`
    }
  }
  const task = typeof rec.task === 'string' ? rec.task.trim() : ''
  if (!task || task.length > 4000) {
    return {
      ok: false,
      found: true,
      errorCode: 'reverse_request_invalid',
      message: 'AWP_AGENT_REQUEST 的 task 字段必须为 1-4000 字符的非空字符串。'
    }
  }

  const isReadOnly = isReadOnlyReverseRequestType(rawType)
  const contextNeeded = Array.isArray(rec.context_needed)
    ? rec.context_needed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
    : []
  const constraints = Array.isArray(rec.constraints)
    ? rec.constraints.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
    : [isReadOnly ? 'read_only' : 'confirm_only']

  const scanText = [task, ...contextNeeded].join('\n')
  const forbiddenPatterns = isReadOnly ? FORBIDDEN_READONLY_INTENT_PATTERNS : FORBIDDEN_GENERAL_TASK_PATTERNS
  for (const rule of forbiddenPatterns) {
    if (rule.re.test(scanText)) {
      return {
        ok: false,
        found: true,
        errorCode: 'reverse_request_action_denied',
        message: isReadOnly
          ? `反向请求包含高风险操作意图（${rule.label}），只读调查类型不允许写操作/命令执行/敏感访问，已拒绝。`
          : `通用研发任务包含禁止的高风险操作意图（${rule.label}），已拒绝。`
      }
    }
  }

  return {
    ok: true,
    found: true,
    request: {
      agentRequestId,
      parentRequestId: parentRequestId || 'user',
      type: rawType as AwpReverseRequestType,
      format,
      task,
      contextNeeded,
      constraints
    }
  }
}
