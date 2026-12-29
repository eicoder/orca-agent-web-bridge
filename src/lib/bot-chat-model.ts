// Pure Bot / Bot Chat models, parsers, ownership checks and labels shared by worker and panel.
// No Node or Orca host imports so this module can also be loaded in the HTML workbench frame.
import type {
  BotChatCatalogResult,
  BotChatInfo,
  BotChatTurn,
  BotInfo,
  ReplyMessage,
  SelectedBotChat
} from '../protocol.ts'
import { bareSessionId, validSessionId } from './chat-session.ts'

const UNSAFE_TEXT = /[\u0000-\u001f\u007f]/

export function normalizeBotChatSessionId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().replace(/^chat:/i, '')
  return validSessionId(trimmed)
}

export function normalizeHomeOf(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed && trimmed.length <= 256 && !UNSAFE_TEXT.test(trimmed) ? trimmed : null
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const accountId = typeof record.accountId === 'string' ? record.accountId.trim() : ''
    if (accountId && accountId.length <= 128 && !UNSAFE_TEXT.test(accountId)) return `account:${accountId}`
  }
  return null
}

function cleanShortText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > max || UNSAFE_TEXT.test(trimmed)) return null
  return trimmed
}

function cleanOptionalText(value: unknown, max: number): string | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, max) : null
}

export function normalizeSelectedBotChat(raw: unknown): SelectedBotChat | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  const botId = cleanShortText(record.botId, 256)
  const botName = cleanShortText(record.botName, 512)
  const sessionId = normalizeBotChatSessionId(record.sessionId)
  if (!botId || !botName || !sessionId) return null
  if (typeof record.home !== 'boolean') return null
  const homeOf = record.homeOf === undefined || record.homeOf === null ? null : normalizeHomeOf(record.homeOf)
  if (record.homeOf !== undefined && record.homeOf !== null && homeOf === null) return null
  const title = record.title === undefined || record.title === null ? null : cleanOptionalText(record.title, 512)
  return {
    botId,
    botName,
    sessionId,
    home: record.home,
    homeOf,
    title
  }
}

export function botChatSelectionKey(selection: { botId: string; sessionId: string }): string {
  return `${selection.botId}:${selection.sessionId}`
}

export function botChatLabel(chat: { home?: boolean; homeOf?: string | null; title?: string | null }): string {
  if (chat.home) {
    const homeOf = typeof chat.homeOf === 'string' ? chat.homeOf.trim() : ''
    if (!homeOf || homeOf === 'owner') return 'Home Chat（主聊天）'
    return `Home Chat（${homeOf}）`
  }
  const title = typeof chat.title === 'string' ? chat.title.trim() : ''
  return title || '未命名聊天'
}

export function selectedBotChatFromLive(bot: BotInfo | { id: string; name: string }, chat: BotChatInfo): SelectedBotChat {
  return {
    botId: bot.id,
    botName: bot.name,
    sessionId: chat.id,
    home: chat.home,
    homeOf: chat.homeOf,
    title: chat.title
  }
}

export function isBotChatBusy(chat: BotChatInfo | null | undefined): boolean {
  const state = chat?.lastTurn?.state?.toLowerCase() || ''
  return state === 'working' || state === 'running' || state === 'queued' || state === 'streaming'
}

export function botChatAgentState(chat: BotChatInfo | null | undefined): string {
  if (!chat) return ''
  if (isBotChatBusy(chat)) return 'working'
  const state = chat.lastTurn?.state?.toLowerCase() || ''
  if (state === 'settled' || state === 'done' || state === 'idle') return 'done'
  if (state === 'blocked' || state === 'waiting') return state
  return ''
}

export function isUnsupportedBotCliError(info: { code?: unknown; message?: unknown } | null | undefined): boolean {
  if (!info) return false
  const code = typeof info.code === 'string' ? info.code.toLowerCase() : ''
  if (code === 'method_not_found' || code === 'incompatible_runtime' || code === 'unknown_command' || code === 'command_not_found') {
    return true
  }
  const message = typeof info.message === 'string' ? info.message : ''
  return /unknown command|unrecognized command|no such command|not a command|unsupported command|method_not_found|incompatible_runtime|bot commands? (?:is|are) not available/i.test(message)
}

export interface ParsedBotCliResult<T> {
  ok: boolean
  value?: T
  code?: string
  message?: string
  unsupported?: boolean
}

function cliErrorFromPayload(parsed: Record<string, unknown> | null, fallback: string): { code?: string; message: string } {
  const error = parsed?.error
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>
    return {
      ...(typeof record.code === 'string' ? { code: record.code } : {}),
      message: typeof record.message === 'string' && record.message ? record.message : fallback
    }
  }
  return { message: fallback }
}

export function parseBotListPayload(parsed: Record<string, unknown> | null): ParsedBotCliResult<BotInfo[]> {
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, code: 'invalid_json', message: '无法解析 orca bot list 输出。' }
  }
  if (parsed.ok === false || parsed.error) {
    const info = cliErrorFromPayload(parsed, 'orca bot list 失败。')
    const unsupported = isUnsupportedBotCliError(info)
    return { ok: false, code: unsupported ? 'bot_cli_unsupported' : info.code ?? 'bot_list_failed', message: info.message, unsupported }
  }
  if (parsed.ok !== true) {
    return { ok: false, code: 'invalid_cli_output', message: 'orca bot list 输出缺少 ok 标记。' }
  }
  const result = parsed.result && typeof parsed.result === 'object' ? (parsed.result as Record<string, unknown>) : {}
  const rows = Array.isArray(result.bots) ? result.bots : []
  const bots: BotInfo[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const record = row as Record<string, unknown>
    const id = cleanShortText(record.id, 256)
    const name = cleanShortText(record.name, 512)
    if (!id || !name || seen.has(id)) continue
    seen.add(id)
    const chats = record.chats && typeof record.chats === 'object' ? (record.chats as Record<string, unknown>) : null
    bots.push({
      id,
      name,
      agent: typeof record.agent === 'string' ? record.agent.slice(0, 128) : '',
      paused: record.paused === true,
      chatCount: chats && typeof chats.count === 'number' && Number.isFinite(chats.count) ? Math.max(0, Math.floor(chats.count)) : 0,
      hasHome: chats?.home === true
    })
  }
  return { ok: true, value: bots }
}

function parseTurn(raw: unknown): BotChatTurn | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  const state = typeof record.state === 'string' ? record.state.slice(0, 64) : undefined
  const outcome = typeof record.outcome === 'string' ? record.outcome.slice(0, 128) : undefined
  const at = typeof record.at === 'number' && Number.isFinite(record.at) ? record.at : undefined
  if (!state && !outcome && at === undefined) return null
  return {
    ...(state ? { state } : {}),
    ...(outcome !== undefined ? { outcome } : {}),
    ...(at !== undefined ? { at } : {})
  }
}

export function parseBotChatsPayload(
  parsed: Record<string, unknown> | null,
  bot: { id: string; name: string; paused?: boolean }
): ParsedBotCliResult<BotChatInfo[]> {
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, code: 'invalid_json', message: '无法解析 orca bot chats 输出。' }
  }
  if (parsed.ok === false || parsed.error) {
    const info = cliErrorFromPayload(parsed, 'orca bot chats 失败。')
    const unsupported = isUnsupportedBotCliError(info)
    return { ok: false, code: unsupported ? 'bot_cli_unsupported' : info.code ?? 'bot_chats_failed', message: info.message, unsupported }
  }
  if (parsed.ok !== true) {
    return { ok: false, code: 'invalid_cli_output', message: 'orca bot chats 输出缺少 ok 标记。' }
  }
  const result = parsed.result && typeof parsed.result === 'object' ? (parsed.result as Record<string, unknown>) : {}
  const rows = Array.isArray(result.chats) ? result.chats : []
  const chats: BotChatInfo[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const record = row as Record<string, unknown>
    const id = normalizeBotChatSessionId(record.id)
    if (!id || seen.has(id)) continue
    seen.add(id)
    const title = cleanOptionalText(record.title, 512)
    const homeOf = normalizeHomeOf(record.homeOf)
    const lastActivityAt =
      typeof record.lastActivityAt === 'number' && Number.isFinite(record.lastActivityAt) ? record.lastActivityAt : null
    const lastAsked = cleanOptionalText(record.lastAsked, 4000)
    const lastSaid = cleanOptionalText(record.lastSaid, 4000)
    chats.push({
      id,
      botId: bot.id,
      botName: bot.name,
      title,
      home: record.home === true,
      homeOf,
      self: record.self === true,
      closed: record.closed === true,
      paused: bot.paused === true,
      lastActivityAt,
      lastAsked,
      lastSaid,
      lastTurn: parseTurn(record.lastTurn)
    })
  }
  return { ok: true, value: chats }
}

export function validateBotChatOwnership(
  selection: SelectedBotChat,
  bots: BotInfo[],
  chats: BotChatInfo[]
): { ok: true; bot: BotInfo; chat: BotChatInfo } | { ok: false; code: string; message: string } {
  const bot = bots.find((item) => item.id === selection.botId)
  if (!bot) {
    return { ok: false, code: 'bot_not_found', message: `未找到所选 Bot（可能已被删除或当前不可访问）：${selection.botName}` }
  }
  const chat = chats.find((item) => item.id === selection.sessionId && item.botId === bot.id)
  if (!chat) {
    return { ok: false, code: 'bot_chat_not_found', message: '所选 Bot 聊天不属于该 Bot 或已不可访问，请重新选择。' }
  }
  return { ok: true, bot, chat }
}

export function checkBotChatAction(
  bot: BotInfo,
  chat: BotChatInfo,
  action: 'read' | 'send'
): { ok: true } | { ok: false; code: string; message: string } {
  if (action === 'read') return { ok: true }
  if (bot.paused || chat.paused) {
    return { ok: false, code: 'bot_paused', message: `Bot「${bot.name}」当前已暂停，未发送消息；请先在 Orca 中恢复 Bot。` }
  }
  if (chat.closed) {
    return { ok: false, code: 'bot_chat_closed', message: '目标 Bot 聊天当前已关闭，未发送消息；请重新选择有效聊天（不会自动重开）。' }
  }
  return { ok: true }
}

export function dedupeBotChatsBySessionId(chats: BotChatInfo[]): BotChatInfo[] {
  const seen = new Set<string>()
  const result: BotChatInfo[] = []
  for (const chat of chats) {
    if (seen.has(chat.id)) continue
    seen.add(chat.id)
    result.push(chat)
  }
  return result
}

export function extractReplyMessages(entries: Array<Record<string, unknown>>, maxChars: number): ReplyMessage[] {
  const messages: ReplyMessage[] = []
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]
    if (entry.kind === 'message' && entry.role === 'assistant' && typeof entry.text === 'string') {
      const full = entry.text
      const truncated = full.length > maxChars
      const text = truncated ? full.slice(0, maxChars) : full
      messages.push({
        entryIndex: i,
        text,
        charCount: full.length,
        preview: full.replace(/\s+/g, ' ').trim().slice(0, 180),
        ...(truncated ? { truncated: true } : {})
      })
      break
    }
  }
  return messages
}

export function normalizeBotCatalogResult(raw: unknown): BotChatCatalogResult {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, supported: true, bots: [], chats: [], errors: [], errorCode: 'invalid_response', message: 'Bot 聊天列表响应无效。' }
  }
  const record = raw as Record<string, unknown>
  const bots = Array.isArray(record.bots) ? record.bots.filter((b): b is BotInfo => Boolean(b) && typeof b === 'object') : []
  const chats = Array.isArray(record.chats) ? record.chats.filter((c): c is BotChatInfo => Boolean(c) && typeof c === 'object') : []
  const errors = Array.isArray(record.errors)
    ? record.errors.filter((e): e is { botId: string; botName: string; code?: string; message: string } => Boolean(e) && typeof e === 'object')
    : []
  return {
    ok: record.ok === true,
    supported: record.supported !== false,
    bots,
    chats,
    errors,
    ...(typeof record.errorCode === 'string' ? { errorCode: record.errorCode } : {}),
    ...(typeof record.message === 'string' ? { message: record.message } : {}),
    ...(typeof record.durationMs === 'number' && Number.isFinite(record.durationMs) ? { durationMs: record.durationMs } : {})
  }
}

export { bareSessionId, validSessionId }
