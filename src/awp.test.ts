// Unit tests for P02 AWP/1: prompt template, strict parser, JSON single-fence compat, URL migration,
// turn-scoped artifact attribution, session mutex, duplicate requestId & attachment security guards.
import { fileURLToPath } from 'node:url'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker.ts'
import { parseAwpResponse } from './lib/awp/parser.ts'
import { awpEndMarker, awpStartMarker, buildAwpPrompt, generateAwpRequestId } from './lib/awp/protocol-template.ts'
import { filterArtifactsForTurn, resetAwpRunnerStateForTest } from './lib/awp/runner.ts'
import { isAllowedSessionUrlTransition } from './lib/awp/watcher.ts'
import { parseAiTargetUrl } from './lib/platforms.ts'
import {
  acquireSessionLock,
  releaseSessionLock,
  resetSessionLocksForTest,
  updateSessionLockUrl
} from './lib/session-lock.ts'
import type { ArtifactRecord, AwpTaskOutput } from './protocol.ts'

const fixtureWorkspace = fileURLToPath(new URL('../test-fixtures/workspace', import.meta.url))
const outsideFile = fileURLToPath(new URL('../test-fixtures/outside.txt', import.meta.url))

test('AWP/1 prompt template embeds unique requestId and delivery format rules', () => {
  const id1 = generateAwpRequestId()
  const id2 = generateAwpRequestId()
  assert.notEqual(id1, id2)

  const mdPrompt = buildAwpPrompt({
    requestId: id1,
    businessPrompt: '总结当前文档',
    deliveryMode: 'text',
    format: 'markdown'
  })
  assert.ok(mdPrompt.includes(awpStartMarker(id1, 'markdown')))
  assert.ok(mdPrompt.includes(awpEndMarker(id1)))
  assert.ok(mdPrompt.includes('总结当前文档'))

  const artPrompt = buildAwpPrompt({
    requestId: id2,
    businessPrompt: '生成一张蓝色图标',
    deliveryMode: 'artifact',
    format: 'markdown'
  })
  assert.ok(artPrompt.includes('不强制输出文本协议标记'))
})

test('AWP/1 strict parser: extracts Markdown/JSON, supports single outer JSON fence, rejects malformed blocks without fallback', () => {
  const reqId = 'awp_test_001'
  const mdBody = [
    '## 结论',
    '',
    '- 要点一',
    '- 要点二',
    '',
    '| 指标 | 数值 |',
    '| --- | --- |',
    '| 延迟 | 12ms |',
    '',
    '```ts',
    'const x = 1',
    '```',
    '',
    '参考：[Orca](https://example.com)'
  ].join('\n')

  const fullPage = `前置寒暄内容不应被返回\n\n${awpStartMarker(reqId, 'markdown')}\n${mdBody}\n${awpEndMarker(reqId)}\n\n尾部说明不应被返回`
  const mdRes = parseAwpResponse({
    answerText: fullPage,
    requestId: reqId,
    deliveryMode: 'text',
    expectedFormat: 'markdown',
    hasTaskArtifacts: false
  })
  assert.equal(mdRes.ok, true)
  assert.equal(mdRes.protocolMatched, true)
  assert.equal(mdRes.content, mdBody)
  assert.equal(mdRes.content?.includes('前置寒暄'), false)

  // JSON with single outer ```json ... ``` fence
  const fencedJson = `${awpStartMarker(reqId, 'json')}\n\`\`\`json\n{"ok": true, "items": [1, 2]}\n\`\`\`\n${awpEndMarker(reqId)}`
  const jsonRes = parseAwpResponse({
    answerText: fencedJson,
    requestId: reqId,
    deliveryMode: 'text',
    expectedFormat: 'json',
    hasTaskArtifacts: false
  })
  assert.equal(jsonRes.ok, true)
  assert.deepEqual(jsonRes.json, { ok: true, items: [1, 2] })

  // Missing markers -> MUST fail, never return full text
  const missing = parseAwpResponse({
    answerText: '这里是一段没有标记的完整回答',
    requestId: reqId,
    deliveryMode: 'text',
    expectedFormat: 'markdown',
    hasTaskArtifacts: false
  })
  assert.equal(missing.ok, false)
  assert.equal(missing.errorCode, 'protocol_marker_missing')
  assert.equal(missing.content, undefined)

  // Multiple result blocks -> reject
  const multi = `${awpStartMarker(reqId, 'text')}\nA\n${awpEndMarker(reqId)}\n${awpStartMarker(reqId, 'text')}\nB\n${awpEndMarker(reqId)}`
  const multiRes = parseAwpResponse({
    answerText: multi,
    requestId: reqId,
    deliveryMode: 'text',
    expectedFormat: 'text',
    hasTaskArtifacts: false
  })
  assert.equal(multiRes.ok, false)
  assert.equal(multiRes.errorCode, 'protocol_multiple_blocks')

  // Incomplete marker -> reject
  const incomplete = `${awpStartMarker(reqId, 'text')}\n未闭合`
  const incRes = parseAwpResponse({
    answerText: incomplete,
    requestId: reqId,
    deliveryMode: 'text',
    expectedFormat: 'text',
    hasTaskArtifacts: false
  })
  assert.equal(incRes.ok, false)
  assert.equal(incRes.errorCode, 'protocol_result_incomplete')

  // Format mismatch -> reject
  const mismatch = `${awpStartMarker(reqId, 'markdown')}\nhello\n${awpEndMarker(reqId)}`
  const misRes = parseAwpResponse({
    answerText: mismatch,
    requestId: reqId,
    deliveryMode: 'text',
    expectedFormat: 'json',
    hasTaskArtifacts: false
  })
  assert.equal(misRes.ok, false)
  assert.equal(misRes.errorCode, 'protocol_format_mismatch')

  // Artifact mode without markers succeeds ONLY when hasTaskArtifacts is true
  const artOk = parseAwpResponse({
    answerText: '已为你生成图片。',
    requestId: reqId,
    deliveryMode: 'artifact',
    expectedFormat: 'markdown',
    hasTaskArtifacts: true
  })
  assert.equal(artOk.ok, true)
  assert.equal(artOk.protocolMatched, false)
})

test('new-session URL migration allows blank -> local-chatgpt -> final uuid and rejects drift', () => {
  const localParsed = parseAiTargetUrl('https://chatgpt.com/c/local-chatgpt%3Aabc123')
  assert.equal(localParsed?.platform, 'chatgpt')
  assert.equal(localParsed?.kind, 'conversation')

  const s1 = isAllowedSessionUrlTransition({
    sessionMode: 'new',
    initialUrl: 'https://chatgpt.com/',
    stableConversationId: null,
    currentUrl: 'https://chatgpt.com/c/local-chatgpt%3Aabc123'
  })
  assert.equal(s1.ok, true)
  assert.equal(s1.nextStableConversationId, null)

  const s2 = isAllowedSessionUrlTransition({
    sessionMode: 'new',
    initialUrl: 'https://chatgpt.com/',
    stableConversationId: null,
    currentUrl: 'https://chatgpt.com/c/6b224abe-2e00-83e9-baa7-76866bec60b7'
  })
  assert.equal(s2.ok, true)
  assert.equal(s2.nextStableConversationId, '6b224abe-2e00-83e9-baa7-76866bec60b7')

  const drift = isAllowedSessionUrlTransition({
    sessionMode: 'new',
    initialUrl: 'https://chatgpt.com/',
    stableConversationId: s2.nextStableConversationId,
    currentUrl: 'https://chatgpt.com/c/other-conversation-id'
  })
  assert.equal(drift.ok, false)
})

test('turn-scoped artifact attribution filters strictly by turnKey and omits signed URLs', () => {
  const mk = (id: string, turnKey: string): ArtifactRecord => ({
    id,
    schemaVersion: 1,
    platform: 'chatgpt',
    sessionUrl: 'https://chatgpt.com/c/conv1',
    sessionTitle: '测试',
    conversationId: 'conv1',
    kind: 'image',
    name: `${id}.png`,
    downloadUrl: 'https://files.oaiusercontent.com/secret?sig=TOPSECRET',
    urlStatus: 'direct',
    imageQuality: 'original',
    locator: { strategy: 'chatgpt-dom-v1', turnKey, elementRole: 'image', occurrenceIndex: 0 },
    discoveredAt: 1000,
    lastSeenAt: 1000
  })

  const filtered = filterArtifactsForTurn([mk('art_old', 'turn-old'), mk('art_new', 'turn-new')], 'turn-new')
  assert.equal(filtered.ok, true)
  if (filtered.ok) {
    assert.equal(filtered.artifacts.length, 1)
    assert.equal(filtered.artifacts[0]?.id, 'art_new')
    assert.equal('downloadUrl' in filtered.artifacts[0]!, false)
  }

  const uncertain = filterArtifactsForTurn([mk('art_new', 'turn-new')], undefined)
  assert.equal(uncertain.ok, false)
  if (!uncertain.ok) assert.equal(uncertain.errorCode, 'artifact_attribution_uncertain')
})

test('shared session mutex blocks concurrent AWP and workbench sends across pageId and normalized URL', () => {
  resetSessionLocksForTest()
  const l1 = acquireSessionLock({ owner: 'awp', pageId: 'page-1', url: 'https://chatgpt.com/' })
  assert.equal(l1.ok, true)
  if (!l1.ok) return

  // Same pageId from workbench is blocked
  const conflictByPage = acquireSessionLock({ owner: 'workbench', pageId: 'page-1', url: 'https://chatgpt.com/' })
  assert.equal(conflictByPage.ok, false)

  // After URL migration, a different pageId pointing to the same normalized session URL is ALSO blocked
  updateSessionLockUrl(l1.handle.token, 'https://chatgpt.com/c/conv-xyz?foo=1')
  const conflictByUrl = acquireSessionLock({
    owner: 'awp',
    pageId: 'page-2',
    url: 'https://chatgpt.com/c/conv-xyz#bar'
  })
  assert.equal(conflictByUrl.ok, false)

  releaseSessionLock(l1.handle.token)
  const afterRelease = acquireSessionLock({ owner: 'workbench', pageId: 'page-2', url: 'https://chatgpt.com/c/conv-xyz' })
  assert.equal(afterRelease.ok, true)
  if (afterRelease.ok) releaseSessionLock(afterRelease.handle.token)
})

test('bridge.awp.run blocks duplicate requestId and outside-workspace attachments without bypassing authorization', async () => {
  resetAwpRunnerStateForTest()
  const wsId = 'fixture::v01-workspace'
  const host = mockHost({
    capabilities: ['workspace:read', 'agent:read', 'storage:own'],
    results: {
      'workspace.list': {
        workspaces: [
          { id: wsId, kind: 'folder', name: 'Fixture', project: 'fixture', projectId: 'fixture', path: fixtureWorkspace, branch: null, hostId: null }
        ],
        truncated: false
      }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const outRes = (await worker.request('bridge.awp.run', {
      workspaceId: wsId,
      prompt: '分析外部文件',
      session: { mode: 'new' },
      attachments: [{ path: outsideFile }],
      requestId: 'awp_dup_guard_01'
    })) as AwpTaskOutput
    assert.equal(outRes.ok, false)
    assert.equal(outRes.errorCode, 'attachment_outside_workspace_blocked')

    // Reusing the same requestId is immediately rejected as duplicate_request_id
    const dupRes = (await worker.request('bridge.awp.run', {
      workspaceId: wsId,
      prompt: '再次提交同一请求',
      session: { mode: 'new' },
      requestId: 'awp_dup_guard_01'
    })) as AwpTaskOutput
    assert.equal(dupRes.ok, false)
    assert.equal(dupRes.errorCode, 'duplicate_request_id')
  } finally {
    await worker.deactivate()
  }
})
