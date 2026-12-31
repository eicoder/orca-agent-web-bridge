import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { normalizeSelectedBotChat } from './bot-chat-model.ts'
import { normalizeLocalPathInput } from './files.ts'

export function botPathKey(raw: unknown): string {
  const chat = normalizeSelectedBotChat(raw)
  if (!chat) throw new Error('Bot Chat 会话标识无效')
  return `bridge.botPath.v1:${encodeURIComponent(chat.botId)}:${encodeURIComponent(chat.sessionId)}`
}

export async function botPathConfig(orca: OrcaWorkerApi, input: { botChat?: unknown; action?: unknown; path?: unknown; source?: unknown }) {
  const key = botPathKey(input.botChat)
  if (input.action === 'reset') await orca.storage.set(key, null)
  if (input.action === 'set') {
    const path = typeof input.path === 'string' ? normalizeLocalPathInput(input.path) : ''
    if (!isAbsolute(path) || !(await stat(path)).isDirectory()) throw new Error('解析目录必须是存在的绝对目录')
    await orca.storage.set(key, { path: resolve(path), realPath: await realpath(path), source: input.source === 'project' ? 'project' : 'manual' })
  }
  const saved = await orca.storage.get(key) as { path?: string; realPath?: string; source?: string } | null
  if (!saved?.path) return { mode: 'auto', path: null, valid: true, source: 'auto' }
  let valid = false
  try { valid = (await stat(saved.path)).isDirectory() && await realpath(saved.path) === saved.realPath } catch { /* unavailable */ }
  return { mode: 'manual', path: saved.path, valid, source: saved.source || 'manual' }
}
