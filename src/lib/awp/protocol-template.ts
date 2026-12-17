// AWP/1 protocol prompt template management and requestId generation.
import { randomBytes } from 'node:crypto'
import type { AwpDeliveryFormat, AwpDeliveryMode } from './types.ts'

export const AWP_PROTOCOL_VERSION = 'AWP/1'

export function generateAwpRequestId(): string {
  const ts = Date.now().toString(36)
  const rand = randomBytes(4).toString('hex')
  return `awp_${ts}_${rand}`
}

export function isValidAwpRequestId(value: string): boolean {
  return /^[A-Za-z0-9_-]{6,64}$/.test(value)
}

export function awpStartMarker(requestId: string, format: AwpDeliveryFormat): string {
  return `<<<AWP_RESULT_START id="${requestId}" format="${format}">>>`
}

export function awpEndMarker(requestId: string): string {
  return `<<<AWP_RESULT_END id="${requestId}">>>`
}

export function buildReverseRequestProtocolBlock(parentRequestId: string, remainingRounds: number, nextRoundHint = 1): string {
  const sampleId = `req_${parentRequestId.replace(/[^A-Za-z0-9]/g, '').slice(-6) || 'chat'}_r${nextRoundHint}`
  return [
    '',
    `[只读协助协议 · 剩余 ${remainingRounds} 轮]`,
    '缺少本地上下文时可发起只读调查（type 仅限 inspect_structure|inspect_tech_stack|find_implementation|analyze_code|gather_context|provide_artifact；禁写/删/命令/凭据；每轮使用唯一 id；勿与 AWP_RESULT 同出）：',
    `<<<AWP_AGENT_REQUEST_START id="${sampleId}" parent_id="${parentRequestId}" type="inspect_structure" format="markdown">>>`,
    '{"task":"调查问题","context_needed":["范围"],"constraints":["read_only"]}',
    `<<<AWP_AGENT_REQUEST_END id="${sampleId}">>>`
  ].join('\n')
}

export function buildAwpPrompt(options: {
  requestId: string
  businessPrompt: string
  deliveryMode: AwpDeliveryMode
  format: AwpDeliveryFormat
  allowReverseRequest?: boolean
  remainingReverseRounds?: number
}): string {
  const { requestId, deliveryMode, format, allowReverseRequest, remainingReverseRounds } = options
  const business = options.businessPrompt.trim()
  const startTag = awpStartMarker(requestId, format)
  const endTag = awpEndMarker(requestId)
  const reverseBlock =
    allowReverseRequest && (remainingReverseRounds ?? 1) > 0
      ? buildReverseRequestProtocolBlock(requestId, remainingReverseRounds ?? 1)
      : ''

  const header = `[${AWP_PROTOCOL_VERSION} request_id="${requestId}" delivery="${deliveryMode}" format="${format}"]`

  if (deliveryMode === 'artifact') {
    return [
      header,
      business,
      '',
      '[交付] 直接生成目标图片/文件，不强制输出文本协议标记；可选说明放唯一标记内：',
      startTag,
      '<可选说明>',
      endTag,
      ...(reverseBlock ? [reverseBlock] : [])
    ].join('\n')
  }

  const fmtRule =
    format === 'json'
      ? '内部须为严格合法 JSON（双引号、无注释/尾随逗号）。'
      : format === 'markdown'
        ? '内部用标准 Markdown。'
        : '内部用简洁纯文本。'

  const lines = [
    header,
    business,
    '',
    `[AWP/1 交付] 仅输出最终结果与简明依据，无寒暄/内部推理；严格包裹在唯一标记内（${fmtRule}${deliveryMode === 'mixed' ? '同时生成所需产物。' : ''}）：`,
    startTag,
    `<${format} 结果>`,
    endTag
  ]

  if (reverseBlock) {
    lines.push(reverseBlock)
  }

  return lines.join('\n')
}

export function buildAwpReverseReplyPrompt(options: {
  parentRequestId: string
  agentRequestId: string
  status: 'completed' | 'failed' | 'denied'
  content?: string
  reason?: string
  deliveryMode: AwpDeliveryMode
  format: AwpDeliveryFormat
  allowReverseRequest: boolean
  remainingReverseRounds: number
}): string {
  const { parentRequestId, agentRequestId, status, content, reason, deliveryMode, format, allowReverseRequest, remainingReverseRounds } = options
  const startTag = awpStartMarker(parentRequestId, format)
  const endTag = awpEndMarker(parentRequestId)

  const body =
    status === 'completed'
      ? (content ?? '').trim() || '（无文本正文，请参考附件。）'
      : status === 'denied'
        ? `请求被拒绝（${reason?.trim() || '超出只读策略或未授权'}），请基于已有信息继续。`
        : `调查失败（${reason?.trim() || '未知错误'}），请基于已有信息继续。`

  const lines = [
    `[${AWP_PROTOCOL_VERSION} agent_reply_for="${agentRequestId}" parent_id="${parentRequestId}" status="${status}"]`,
    body,
    ''
  ]

  if (deliveryMode === 'artifact') {
    lines.push(`[继续交付] 生成目标产物；可选说明放 ${startTag} ... ${endTag} 内。`)
  } else {
    lines.push(`[继续交付] 用唯一标记输出最终 ${format} 结果${deliveryMode === 'mixed' ? '并生成产物' : ''}：`)
    lines.push(startTag)
    lines.push(`<${format} 结果>`)
    lines.push(endTag)
  }

  if (allowReverseRequest && remainingReverseRounds > 0) {
    lines.push(buildReverseRequestProtocolBlock(parentRequestId, remainingReverseRounds, Math.max(2, 6 - remainingReverseRounds)))
  } else {
    lines.push('已达协作轮数上限，请勿再发起 AWP_AGENT_REQUEST，直接交付最终结果。')
  }

  return lines.join('\n')
}
