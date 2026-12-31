import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { botPathConfig, botPathKey } from './lib/bot-path.ts'
import { authorizeFile, extractFilesFromText } from './lib/files.ts'

test('Bot resolution persists independently, resolves outside authorization root and resets safely', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'awb-path-'))
  const project = join(dir, 'project'), task = join(dir, 'task')
  await mkdir(project); await mkdir(task)
  for (const name of ['report.md', 'history.close', 'orca-plugin.json']) await writeFile(join(task, name), 'test')
  await mkdir(join(task, 'evidence'))
  const store = new Map<string, unknown>()
  const orca = { host: { call: async () => ({ workspaces: [{ id: 'test', path: project }] }) }, storage: { get: async (key: string) => store.get(key), set: async (key: string, value: unknown) => { store.set(key, value) } } } as unknown as OrcaWorkerApi
  const chat = { botId: 'bot', botName: 'Bot', sessionId: '12345678-abcd-1234-abcd-123456789012', home: false }
  const input = { workspaceId: 'test', sourceKind: 'bot-chat', botChat: chat, text: '报告 `report.md`\n方法调用 `history.close`\n配置文件 `orca-plugin.json`\n目录 `evidence/`\n`prototype/**`\n`node_modules/.orca`' }
  try {
    let result = await extractFilesFromText(orca, input)
    assert.equal(result.candidates.length, 3)
    assert.ok(result.candidates.every(file => file.reason === 'relative_base_ambiguous'))
    await botPathConfig(orca, { botChat: chat, action: 'set', path: task })
    result = await extractFilesFromText(orca, input)
    assert.equal(result.relativeBase, 'manual')
    assert.ok(result.candidates.every(file => file.exists && file.outsideWorkspace))
    assert.equal((await authorizeFile(orca, { workspaceId: 'test', path: join(task, 'report.md') })).status, 'confirmation_required')
    const otherSession = { ...chat, sessionId: '87654321-abcd-1234-abcd-123456789012' }
    assert.equal((await botPathConfig(orca, { botChat: otherSession })).path, null)
    await symlink(project, join(task, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
    await writeFile(join(project, 'same.md'), 'other')
    const escaped = await extractFilesFromText(orca, { ...input, text: '文件 `escape/same.md`' })
    assert.equal(escaped.candidates[0]?.reason, 'symlink_escape')
    assert.equal(escaped.candidates[0]?.uploadable, false)
    const ordinary = await extractFilesFromText(orca, { workspaceId: 'test', text: '文件 `same.md`' })
    assert.equal(ordinary.candidates[0]?.exists, true)
    const absolute = await extractFilesFromText(orca, { ...input, text: `文件 ${String.fromCharCode(96)}${join(project, 'same.md')}${String.fromCharCode(96)}` })
    assert.equal(absolute.candidates[0]?.outsideWorkspace, false)
    assert.ok(result.candidates.find(file => file.name === 'evidence')?.isDirectory)
    const realMethodFile = await extractFilesFromText(orca, { ...input, text: '文件 `history.close`' })
    assert.equal(realMethodFile.candidates[0]?.exists, true)
    assert.notEqual(botPathKey(chat), botPathKey({ ...chat, botId: 'other' }))
    assert.equal((await botPathConfig(orca, { botChat: { ...chat, botId: 'other' } })).path, null)
    await rm(task, { recursive: true })
    assert.equal((await botPathConfig(orca, { botChat: chat })).valid, false)
    assert.equal((await extractFilesFromText(orca, input)).relativeBase, 'ambiguous')
    await botPathConfig(orca, { botChat: chat, action: 'reset' })
    assert.equal((await botPathConfig(orca, { botChat: chat })).mode, 'auto')
  } finally { await rm(dir, { recursive: true, force: true }) }
})
