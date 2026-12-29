// Pure Bot / Bot Chat model tests: CLI payload parsing, home identification, ownership and labels.
import { assert, test } from 'orca/testing'
import {
  botChatAgentState,
  botChatLabel,
  botChatSelectionKey,
  checkBotChatAction,
  dedupeBotChatsBySessionId,
  extractReplyMessages,
  isBotChatBusy,
  isUnsupportedBotCliError,
  normalizeSelectedBotChat,
  parseBotChatsPayload,
  parseBotListPayload,
  selectedBotChatFromLive,
  validateBotChatOwnership
} from './lib/bot-chat-model.ts'
import type { BotChatInfo, BotInfo } from './protocol.ts'

const botA: BotInfo = { id: 'bot-a', name: '研发总管', agent: 'claude', paused: false, chatCount: 3, hasHome: true }
const botB: BotInfo = { id: 'bot-b', name: '审核员', agent: 'codex', paused: true, chatCount: 1, hasHome: true }
const homeChat: BotChatInfo = {
  id: 'sess-home-1111',
  botId: 'bot-a',
  botName: '研发总管',
  title: 'Home',
  home: true,
  homeOf: 'owner',
  self: false,
  closed: false,
  paused: false,
  lastActivityAt: 100,
  lastAsked: 'hello',
  lastSaid: 'hi',
  lastTurn: { state: 'settled', outcome: 'success', at: 100 }
}
const normalChat: BotChatInfo = {
  ...homeChat,
  id: 'sess-task-2222',
  title: '普通任务',
  home: false,
  homeOf: null,
  lastTurn: { state: 'working', at: 200 }
}
const closedChat: BotChatInfo = {
  ...homeChat,
  id: 'sess-closed-3333',
  title: '已关闭任务',
  home: false,
  homeOf: null,
  closed: true
}

test('parses Bot list payload and preserves paused / home metadata', () => {
  const parsed = parseBotListPayload({
    ok: true,
    result: {
      bots: [
        { id: 'bot-a', name: '研发总管', agent: 'claude', paused: false, chats: { count: 3, home: true } },
        { id: 'bot-b', name: '审核员', agent: 'codex', paused: true, chats: { count: 1, home: true } },
        { id: 'bot-a', name: '重复 Bot' },
        { id: '', name: '无效' },
        null
      ]
    }
  })
  assert.equal(parsed.ok, true)
  assert.equal(parsed.value?.length, 2)
  assert.deepEqual(parsed.value?.[0], botA)
  assert.deepEqual(parsed.value?.[1], botB)

  const unsupported = parseBotListPayload({
    ok: false,
    error: { code: 'invalid_argument', message: 'Unknown command: bot list' }
  })
  assert.equal(unsupported.ok, false)
  assert.equal(unsupported.unsupported, true)
  assert.equal(unsupported.code, 'bot_cli_unsupported')
})

test('detects unsupported Bot CLI errors for graceful degradation', () => {
  assert.equal(isUnsupportedBotCliError({ code: 'method_not_found', message: 'x' }), true)
  assert.equal(isUnsupportedBotCliError({ code: 'incompatible_runtime', message: 'x' }), true)
  assert.equal(isUnsupportedBotCliError({ code: 'invalid_argument', message: 'Unknown command: bot chats' }), true)
  assert.equal(isUnsupportedBotCliError({ code: 'invalid_argument', message: 'No bot named X' }), false)
  assert.equal(isUnsupportedBotCliError({ code: 'runtime_timeout', message: 'timeout' }), false)
  assert.equal(isUnsupportedBotCliError(null), false)
})

test('parses Bot chats payload: home chat, ordinary chat, closed chat and multiple home chats', () => {
  const payload = {
    ok: true,
    result: {
      chats: [
        { id: 'sess-home-1111', title: 'Home', home: true, homeOf: 'owner', self: false, closed: false, lastActivityAt: 100, lastAsked: 'hello', lastSaid: 'hi', lastTurn: { state: 'settled', outcome: 'success', at: 100 } },
        { id: 'sess-task-2222', title: '普通任务', home: false, self: false, closed: false, lastTurn: { state: 'working', at: 200 } },
        { id: 'chat:sess-closed-3333', title: '已关闭任务', home: false, closed: true },
        { id: 'sess-home-4444', title: 'Home', home: true, homeOf: { accountId: 'acc-1' }, closed: false },
        { id: 'sess-home-1111', title: '重复' },
        { id: 'bad', title: '无效 ID' },
        { id: 'orca_session_id:sess-task-5555', title: '带前缀', home: false }
      ]
    }
  }
  const parsed = parseBotChatsPayload(payload, botA)
  assert.equal(parsed.ok, true)
  const chats = parsed.value!
  assert.equal(chats.length, 5)
  assert.equal(chats[0].home, true)
  assert.equal(chats[0].homeOf, 'owner')
  assert.equal(chats[1].id, 'sess-task-2222')
  assert.equal(botChatLabel(chats[1]), '普通任务')
  assert.equal(chats[2].id, 'sess-closed-3333')
  assert.equal(chats[2].closed, true)
  assert.equal(chats[3].homeOf, 'account:acc-1')
  assert.equal(chats[4].id, 'sess-task-5555')
  assert.equal(chats.every((chat) => chat.botId === 'bot-a' && chat.botName === '研发总管' && chat.paused === false), true)

  const parsedPaused = parseBotChatsPayload({ ok: true, result: { chats: [{ id: 'sess-home-1111', home: true }] } }, botB)
  assert.equal(parsedPaused.value?.[0].paused, true)
})

test('normalizes and rejects invalid Bot Chat selections', () => {
  const valid = normalizeSelectedBotChat({
    botId: 'bot-a',
    botName: '研发总管',
    sessionId: 'sess-home-1111',
    home: true,
    homeOf: 'owner',
    title: 'Home'
  })
  assert.deepEqual(valid, {
    botId: 'bot-a',
    botName: '研发总管',
    sessionId: 'sess-home-1111',
    home: true,
    homeOf: 'owner',
    title: 'Home'
  })
  assert.equal(normalizeSelectedBotChat({ botId: 'bot-a', botName: '研发总管', sessionId: 'bad', home: true, homeOf: null }), null)
  assert.equal(normalizeSelectedBotChat({ botId: '', botName: '研发总管', sessionId: 'sess-home-1111', home: true, homeOf: null }), null)
  assert.equal(normalizeSelectedBotChat({ botId: 'bot-a', botName: '研发总管', sessionId: 'sess-home-1111', home: 'yes', homeOf: null }), null)
  assert.equal(normalizeSelectedBotChat(null), null)
})

test('validates Bot and Chat ownership and read/send lifecycle states', () => {
  const selection = selectedBotChatFromLive(botA, homeChat)
  assert.equal(botChatSelectionKey(selection), 'bot-a:sess-home-1111')
  const ok = validateBotChatOwnership(selection, [botA, botB], [homeChat, normalChat])
  assert.equal(ok.ok, true)
  if (ok.ok) assert.equal(ok.chat.id, 'sess-home-1111')

  const wrongBot = validateBotChatOwnership({ ...selection, botId: 'bot-b' }, [botA, botB], [homeChat])
  assert.equal(wrongBot.ok, false)
  if (!wrongBot.ok) assert.equal(wrongBot.code, 'bot_chat_not_found')
  const missingBot = validateBotChatOwnership({ ...selection, botId: 'bot-missing' }, [botA, botB], [homeChat])
  assert.equal(missingBot.ok, false)
  if (!missingBot.ok) assert.equal(missingBot.code, 'bot_not_found')
  const wrongChat = validateBotChatOwnership({ ...selection, sessionId: 'sess-other-9999' }, [botA], [homeChat])
  assert.equal(wrongChat.ok, false)
  if (!wrongChat.ok) assert.equal(wrongChat.code, 'bot_chat_not_found')

  assert.equal(checkBotChatAction(botA, closedChat, 'read').ok, true)
  assert.equal(checkBotChatAction(botB, homeChat, 'read').ok, true)
  const closedSend = checkBotChatAction(botA, closedChat, 'send')
  assert.equal(closedSend.ok, false)
  if (!closedSend.ok) assert.equal(closedSend.code, 'bot_chat_closed')
  const pausedSend = checkBotChatAction(botB, homeChat, 'send')
  assert.equal(pausedSend.ok, false)
  if (!pausedSend.ok) assert.equal(pausedSend.code, 'bot_paused')
  assert.equal(checkBotChatAction(botA, homeChat, 'send').ok, true)
})

test('labels home chats, ordinary chats and deduplicates chats by session id', () => {
  assert.equal(botChatLabel(homeChat), 'Home Chat（主聊天）')
  assert.equal(botChatLabel({ home: true, homeOf: null }), 'Home Chat（主聊天）')
  assert.equal(botChatLabel({ home: true, homeOf: 'account:acc-1' }), 'Home Chat（account:acc-1）')
  assert.equal(botChatLabel(normalChat), '普通任务')
  assert.equal(botChatLabel({ home: false, title: '' }), '未命名聊天')

  const deduped = dedupeBotChatsBySessionId([homeChat, normalChat, { ...normalChat, botId: 'bot-b', botName: '审核员' }])
  assert.deepEqual(deduped.map((chat) => chat.id), ['sess-home-1111', 'sess-task-2222'])
  assert.equal(isBotChatBusy(normalChat), true)
  assert.equal(isBotChatBusy(homeChat), false)
  assert.equal(botChatAgentState(normalChat), 'working')
  assert.equal(botChatAgentState(homeChat), 'done')
})

test('extracts the latest assistant reply only and flags truncation', () => {
  const entries = [
    { kind: 'message', role: 'user', text: 'first question' },
    { kind: 'message', role: 'assistant', text: 'first answer' },
    { kind: 'tool', name: 'read' },
    { kind: 'message', role: 'user', text: 'second question' },
    { kind: 'message', role: 'assistant', text: 'second answer' }
  ]
  const messages = extractReplyMessages(entries, 1000)
  assert.equal(messages.length, 1)
  assert.equal(messages[0].text, 'second answer')
  assert.equal(messages[0].entryIndex, 4)

  const truncated = extractReplyMessages([{ kind: 'message', role: 'assistant', text: 'x'.repeat(20) }], 5)
  assert.equal(truncated[0].text, 'xxxxx')
  assert.equal(truncated[0].truncated, true)
  assert.equal(truncated[0].charCount, 20)
  assert.deepEqual(extractReplyMessages([{ kind: 'message', role: 'user', text: 'only user' }], 1000), [])
})
