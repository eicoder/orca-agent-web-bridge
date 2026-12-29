// Orca official CLI adapter for Bot discovery and Bot Chat ownership re-verification.
import type {
  BotChatCatalogError,
  BotChatCatalogResult,
  BotChatInfo,
  BotInfo,
  SelectedBotChat
} from '../protocol.ts'
import {
  checkBotChatAction,
  isUnsupportedBotCliError,
  normalizeSelectedBotChat,
  parseBotChatsPayload,
  parseBotListPayload,
  validateBotChatOwnership
} from './bot-chat-model.ts'
import { cliErrorInfo, jsonSafe, parseCliJson, runOrca } from './cli.ts'

const BOT_LIST_TIMEOUT_MS = 15000
const BOT_CHATS_TIMEOUT_MS = 12000
const BOT_OUTPUT_LIMIT = 256 * 1024
const MAX_BOTS = 50

interface BotListFetchResult {
  ok: boolean
  supported: boolean
  bots?: BotInfo[]
  code?: string
  message?: string
}

interface BotChatsFetchResult {
  ok: boolean
  supported: boolean
  chats?: BotChatInfo[]
  code?: string
  message?: string
}

function failedFetch(errorCode: string, message: string, unsupported = false) {
  return { ok: false, supported: !unsupported, code: errorCode, message }
}

async function fetchBotList(): Promise<BotListFetchResult> {
  const run = await runOrca(['bot', 'list', '--json'], {
    timeoutMs: BOT_LIST_TIMEOUT_MS,
    maxOutputChars: BOT_OUTPUT_LIMIT
  })
  const { parsed, parseError } = parseCliJson(run.stdout)
  if (run.timedOut) {
    return failedFetch('timeout', 'orca bot list 超时，未能读取 Bot 列表。')
  }
  if (run.errorCode) {
    return failedFetch(run.errorCode, run.errorMessage ?? '无法启动 orca bot list。')
  }
  if (!parsed || parseError) {
    const info = cliErrorInfo(parsed)
    const message = info.message ?? run.stderr.trim() ?? parseError ?? '无法解析 orca bot list 输出。'
    const unsupported = isUnsupportedBotCliError({ code: info.code, message })
    return failedFetch(unsupported ? 'bot_cli_unsupported' : 'invalid_cli_output', message, unsupported)
  }
  const parsedRes = parseBotListPayload(parsed)
  if (!parsedRes.ok || !parsedRes.value) {
    return failedFetch(
      parsedRes.unsupported ? 'bot_cli_unsupported' : parsedRes.code ?? 'bot_list_failed',
      parsedRes.message ?? 'orca bot list 失败。',
      parsedRes.unsupported === true
    )
  }
  return { ok: true, supported: true, bots: parsedRes.value }
}

async function fetchBotChats(bot: { id: string; name: string; paused?: boolean }): Promise<BotChatsFetchResult> {
  const run = await runOrca(['bot', 'chats', '--bot', bot.name, '--all', '--json'], {
    timeoutMs: BOT_CHATS_TIMEOUT_MS,
    maxOutputChars: BOT_OUTPUT_LIMIT
  })
  const { parsed, parseError } = parseCliJson(run.stdout)
  if (run.timedOut) {
    return failedFetch('timeout', `读取 Bot「${bot.name}」聊天列表超时。`)
  }
  if (run.errorCode) {
    return failedFetch(run.errorCode, run.errorMessage ?? `无法启动 orca bot chats --bot ${bot.name}。`)
  }
  if (!parsed || parseError) {
    const info = cliErrorInfo(parsed)
    const message = info.message ?? run.stderr.trim() ?? parseError ?? '无法解析 orca bot chats 输出。'
    const unsupported = isUnsupportedBotCliError({ code: info.code, message })
    return failedFetch(unsupported ? 'bot_cli_unsupported' : 'invalid_cli_output', message, unsupported)
  }
  const parsedRes = parseBotChatsPayload(parsed, bot)
  if (!parsedRes.ok || !parsedRes.value) {
    return failedFetch(
      parsedRes.unsupported ? 'bot_cli_unsupported' : parsedRes.code ?? 'bot_chats_failed',
      parsedRes.message ?? 'orca bot chats 失败。',
      parsedRes.unsupported === true
    )
  }
  return { ok: true, supported: true, chats: parsedRes.value }
}

export async function listBotChatsCatalog(): Promise<BotChatCatalogResult> {
  const startedAt = Date.now()
  const list = await fetchBotList()
  if (!list.ok) {
    return jsonSafe({
      ok: false,
      supported: list.supported,
      bots: [],
      chats: [],
      errors: [],
      ...(list.code ? { errorCode: list.code } : {}),
      message: list.message ?? 'Bot 列表读取失败。',
      durationMs: Date.now() - startedAt
    })
  }
  const bots = (list.bots ?? []).slice(0, MAX_BOTS)
  const results = await Promise.all(bots.map((bot) => fetchBotChats(bot).then((res) => ({ bot, res }))))
  const errors: BotChatCatalogError[] = []
  const chats: BotChatInfo[] = []
  const seen = new Set<string>()
  for (const { bot, res } of results) {
    if (!res.ok) {
      errors.push({
        botId: bot.id,
        botName: bot.name,
        ...(res.code ? { code: res.code } : {}),
        message: res.message ?? '读取 Bot 聊天列表失败。'
      })
      continue
    }
    for (const chat of res.chats ?? []) {
      const key = `${chat.botId}:${chat.id}`
      if (seen.has(key)) continue
      seen.add(key)
      chats.push(chat)
    }
  }
  return jsonSafe({
    ok: true,
    supported: true,
    bots,
    chats,
    errors,
    durationMs: Date.now() - startedAt
  })
}

export interface BotChatVerificationOk {
  ok: true
  bot: BotInfo
  chat: BotChatInfo
  selection: SelectedBotChat
}

export interface BotChatVerificationError {
  ok: false
  code: string
  message: string
}

/**
 * Re-verifies a stored Bot Chat selection against live Orca state before any read or send.
 * A chat is accepted only when the selected Bot ID exists and Orca lists that Session ID under it.
 */
export async function verifyBotChatSelection(
  rawSelection: unknown,
  action: 'read' | 'send'
): Promise<BotChatVerificationOk | BotChatVerificationError> {
  const selection = normalizeSelectedBotChat(rawSelection)
  if (!selection) {
    return { ok: false, code: 'invalid_params', message: 'Bot 聊天选择信息无效。' }
  }
  const list = await fetchBotList()
  if (!list.ok) {
    return {
      ok: false,
      code: list.supported ? list.code ?? 'bot_list_failed' : 'bot_cli_unsupported',
      message: list.message ?? 'Bot 列表读取失败。'
    }
  }
  const bot = (list.bots ?? []).find((item) => item.id === selection.botId)
  if (!bot) {
    return { ok: false, code: 'bot_not_found', message: `未找到所选 Bot（可能已被删除或当前不可访问）：${selection.botName}` }
  }
  const chatsRes = await fetchBotChats(bot)
  if (!chatsRes.ok) {
    return {
      ok: false,
      code: chatsRes.supported ? chatsRes.code ?? 'bot_chats_failed' : 'bot_cli_unsupported',
      message: chatsRes.message ?? 'Bot 聊天列表读取失败。'
    }
  }
  const ownership = validateBotChatOwnership(selection, [bot], chatsRes.chats ?? [])
  if (!ownership.ok) return ownership
  const usable = checkBotChatAction(ownership.bot, ownership.chat, action)
  if (!usable.ok) return usable
  return {
    ok: true,
    bot: ownership.bot,
    chat: ownership.chat,
    selection: {
      botId: ownership.bot.id,
      botName: ownership.bot.name,
      sessionId: ownership.chat.id,
      home: ownership.chat.home,
      homeOf: ownership.chat.homeOf,
      title: ownership.chat.title
    }
  }
}
