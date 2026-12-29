// Worker/lib tests for AI Bridge V0.1: workspace mapping, instance migration/isolation, file safety and agent guards.
import { lstat, symlink, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker.ts'
import { extractPathMentions, normalizeLocalPathInput, validateAttachmentsForUpload } from './lib/files.ts'
import { ensureMigration, MIGRATION_KEY, instanceKey, loadStoredInstance, STORAGE_SCHEMA_VERSION } from './lib/instances.ts'
import { mapWaitOutcome } from './lib/agents.ts'
import { attachmentPrecheck, bodyTextPresent, chooseFileInput, evaluateComposerContent, filenameMatchesLabel, hasExistingAttachmentLabels, pickTextboxRef, platformCardMatches } from './lib/browser.ts'
import { AI_PLATFORMS, aiTabsFromTabs, parseAiTargetUrl } from './lib/platforms.ts'
import { reconcileExtractedFiles } from './lib/selection.ts'
import {
  cancelBackfillOperation,
  finishBackfillOperation,
  getBackfillOperationStatus,
  resetBackfillOperationsForTest,
  startBackfillOperation
} from './lib/operations.ts'
import { normalizeWorkspaceRef, selectorCandidates } from './lib/workspace.ts'
import type { SelectedAttachment, WorkspaceInstance } from './protocol.ts'

const projectDir = fileURLToPath(new URL('../', import.meta.url))
const fixtureWorkspace = fileURLToPath(new URL('../test-fixtures/workspace', import.meta.url))
const legacyStoragePath = fileURLToPath(new URL('../test-fixtures/legacy-p03-storage.json', import.meta.url))
const wsA = 'repo-a::E:/project/a'
const wsB = 'repo-b::E:/project/b'
const wsFixture = 'fixture::v01-workspace'
const fixtureWorkspaceDisplay = fixtureWorkspace.replace(/\\/g, '/')

function migrationDoneStorage(): Record<string, unknown> {
  return {
    [MIGRATION_KEY]: {
      schemaVersion: STORAGE_SCHEMA_VERSION,
      legacyPluginKey: 'local.agent-bridge-p03',
      legacySourcePath: null,
      migrated: 0,
      skippedExisting: 0,
      invalid: 0,
      errors: [],
      completedAt: 1
    }
  }
}

function workspaceListResult() {
  return {
    workspaces: [
      {
        id: wsA,
        kind: 'folder',
        name: 'Workspace A',
        project: 'project-a',
        projectId: 'repo-a',
        path: 'E:/project/a',
        branch: null,
        hostId: 'local'
      },
      {
        id: wsB,
        kind: 'worktree',
        name: 'Workspace B',
        project: 'project-b',
        projectId: 'repo-b',
        path: 'E:/project/b',
        branch: 'feature',
        hostId: 'local'
      },
      {
        id: wsFixture,
        kind: 'folder',
        name: 'Fixture Workspace',
        project: 'fixture',
        projectId: 'fixture',
        path: fixtureWorkspace,
        branch: null,
        hostId: 'local'
      }
    ],
    truncated: false
  }
}

function hostFor(overrides: { activeWorkspaceId?: string; storage?: Record<string, unknown> } = {}) {
  return mockHost({
    capabilities: ['workspace:read', 'agent:read', 'storage:own'],
    storage: (overrides.storage ?? migrationDoneStorage()) as never,
    results: {
      'workspace.list': workspaceListResult(),
      'workspace.readContext': {
        workspaceId: overrides.activeWorkspaceId ?? wsA,
        branch: 'main',
        displayName: 'Workspace A',
        terminals: []
      }
    }
  })
}

function fakeOrcaWithStorage(store: Map<string, unknown>): OrcaWorkerApi {
  return {
    storage: {
      get: async (key: string) => (store.has(key) ? store.get(key) : null),
      set: async (key: string, value: unknown) => {
        store.set(key, JSON.parse(JSON.stringify(value)) as unknown)
      },
      delete: async (key: string) => {
        store.delete(key)
      },
      keys: async () => Array.from(store.keys()),
      onDidChange: () => ({ dispose: () => undefined })
    }
  } as unknown as OrcaWorkerApi
}

test('builds exact CLI selector candidates from host workspace IDs, not names', () => {
  const worktree = selectorCandidates({
    id: 'identity:wt2:local:abc',
    kind: 'worktree',
    name: 'Display Name',
    project: null,
    projectId: null,
    path: 'E:/project/a',
    branch: 'main',
    hostId: 'local'
  })
  assert.deepEqual(worktree.map((item) => item.selector), ['identity:wt2:local:abc', 'path:E:/project/a'])
  const folder = selectorCandidates({
    id: wsA,
    kind: 'folder',
    name: 'Workspace A',
    project: null,
    projectId: null,
    path: 'E:/project/a',
    branch: null,
    hostId: 'local'
  })
  assert.deepEqual(folder.map((item) => item.selector), [`id:${wsA}`, 'path:E:/project/a'])
  assert.equal(normalizeWorkspaceRef('Repo-A::E:\\Project\\A'), 'repo-a::e:/project/a')
})

test('creates one instance per workspace and isolates drafts, mode, attachments and operation records', async () => {
  const host = hostFor()
  const worker = await mountWorker(main, { host })
  const createdA = await worker.request('bridge.instance.create', { workspaceId: wsA })
  assert.equal(createdA.instance.schemaVersion, 1)
  assert.deepEqual(createdA.instance.attachments, [])
  assert.equal(createdA.instance.lastDispatch, null)
  assert.equal(createdA.instance.lastBackfill, null)
  const duplicateA = await worker.request('bridge.instance.create', { workspaceId: wsA })
  assert.equal(duplicateA.created, false)
  const createdB = await worker.request('bridge.instance.create', { workspaceId: wsB })
  assert.equal(createdB.instance.workspaceId, wsB)

  const longDraft = '多行提示词\n'.repeat(10) + '保留原文   空格'
  const attachment: SelectedAttachment = {
    path: 'E:/project/a/report.md',
    realPath: 'E:\\project\\a\\report.md',
    name: 'report.md',
    size: 10,
    mtimeMs: 100,
    outsideWorkspace: false,
    confirmedOutside: false,
    fileType: 'markdown',
    addedAt: 123
  }
  const updatedA = await worker.request('bridge.instance.update', {
    workspaceId: wsA,
    patch: {
      promptDraft: longDraft,
      replyDraft: 'A reply',
      mode: 'collect',
      attachments: [attachment],
      selectedChatGpt: { browserPageId: 'page-a', url: 'https://chatgpt.com/c/a' },
      selectedAgentSessionId: 'session-a',
      lastDispatch: {
        kind: 'send',
        status: 'queued',
        agentSessionId: 'session-a',
        requestId: 'req-1',
        operationId: null,
        delivery: 'admitted_queued',
        message: 'queued',
        sentAt: 1
      }
    }
  })
  assert.equal(updatedA.instance.promptDraft, longDraft)
  assert.equal(updatedA.instance.mode, 'collect')
  assert.equal(updatedA.instance.attachments.length, 1)
  assert.equal(updatedA.instance.lastDispatch?.requestId, 'req-1')

  await worker.request('bridge.instance.update', {
    workspaceId: wsB,
    patch: { promptDraft: 'B draft', mode: 'dispatch' }
  })
  const gotA = await worker.request('bridge.instance.get', { workspaceId: wsA })
  const gotB = await worker.request('bridge.instance.get', { workspaceId: wsB })
  assert.equal(gotA.instance?.promptDraft, longDraft)
  assert.equal(gotA.instance?.replyDraft, 'A reply')
  assert.equal(gotA.instance?.attachments[0].name, 'report.md')
  assert.equal(gotA.instance?.selectedChatGpt?.browserPageId, 'page-a')
  assert.equal(gotB.instance?.promptDraft, 'B draft')
  assert.equal(gotB.instance?.attachments.length, 0)
  assert.equal(gotB.instance?.selectedAgentSessionId, null)
  assert.equal(Object.keys(host.data().storage).filter((key) => key.includes('bridge.v01.instance')).length, 2)
  assert.notEqual(instanceKey(wsA), instanceKey(wsB))
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('rejects invalid patch fields and attachments referencing outside without confirmation', async () => {
  const host = hostFor()
  const worker = await mountWorker(main, { host })
  await worker.request('bridge.instance.create', { workspaceId: wsA })
  let failed = false
  try {
    await worker.request('bridge.instance.update', {
      workspaceId: wsA,
      patch: { unexpectedField: 1 } as never
    })
  } catch (err) {
    failed = true
    assert.match(String(err), /不支持字段/)
  }
  assert.equal(failed, true)
  failed = false
  try {
    await worker.request('bridge.instance.update', {
      workspaceId: wsA,
      patch: {
        attachments: [
          {
            path: 'E:/outside.txt',
            realPath: 'E:\\outside.txt',
            name: 'outside.txt',
            size: 1,
            mtimeMs: 1,
            outsideWorkspace: true,
            confirmedOutside: false,
            fileType: 'text',
            addedAt: 1
          }
        ]
      }
    })
  } catch (err) {
    failed = true
  }
  assert.equal(failed, true)
  await worker.deactivate()
})

test('migrates P0.3 instances into V0.1 storage without silently dropping invalid records', async () => {
  const store = new Map<string, unknown>()
  const orca = fakeOrcaWithStorage(store)
  const status = await ensureMigration(orca, legacyStoragePath)
  assert.equal(status.migrated, 1)
  assert.equal(status.invalid, 1)
  assert.equal(status.skippedExisting, 0)
  assert.equal(status.errors.length, 1)
  assert.equal(status.legacySourcePath, legacyStoragePath)
  const instance = await loadStoredInstance(orca, 'identity:wt2:local:legacy-a')
  assert.equal(instance?.schemaVersion, 1)
  assert.equal(instance?.promptDraft, 'legacy prompt draft')
  assert.equal(instance?.replyDraft, 'legacy reply draft')
  assert.equal(instance?.mode, 'collect')
  assert.equal(instance?.selectedChatGpt?.browserPageId, 'page-legacy')
  assert.equal(instance?.selectedAgentSessionId, 'session-legacy')
  assert.deepEqual(instance?.attachments, [])
  assert.equal(instance?.lastDispatch, null)
  assert.equal(instance?.lastBackfill, null)

  // Existing new-schema instance is not overwritten, and legacy file is left intact.
  const store2 = new Map<string, unknown>()
  const orca2 = fakeOrcaWithStorage(store2)
  const preexisting: WorkspaceInstance = {
    schemaVersion: 1,
    workspaceId: 'identity:wt2:local:legacy-a',
    createdAt: 42,
    selectedChatGpt: null,
    selectedAgentSessionId: null,
    promptDraft: 'newer local draft',
    replyDraft: '',
    mode: 'dispatch',
    attachments: [],
    lastDispatch: null,
    lastBackfill: null
  }
  store2.set(instanceKey(preexisting.workspaceId), preexisting)
  const status2 = await ensureMigration(orca2, legacyStoragePath)
  assert.equal(status2.migrated, 0)
  assert.equal(status2.skippedExisting, 1)
  assert.equal(status2.invalid, 1)
  const kept = await loadStoredInstance(orca2, preexisting.workspaceId)
  assert.equal(kept?.promptDraft, 'newer local draft')
})

test('worker extracts leading-slash Windows links with labels and keeps zip/pdf uploadable', async () => {
  const host = hostFor({ activeWorkspaceId: wsFixture })
  const worker = await mountWorker(main, { host })
  const slashPath = fixtureWorkspace.replace(/\\/g, '/')
  const leadingSlashPath = `/${slashPath}`
  const extracted = await worker.request('bridge.files.extract', {
    workspaceId: wsFixture,
    text: [
      `[评审包](${leadingSlashPath}/archive.zip)`,
      `[完整报告](${leadingSlashPath}/${encodeURIComponent('中文 报告.md')})`,
      `[PDF 报告](${leadingSlashPath}/report.pdf)`,
      `[不存在](${leadingSlashPath}/missing.zip)`,
      `[中文括号](<${slashPath}/review (v6).zip>)`
    ].join('\n')
  })
  assert.equal(extracted.ok, true)
  const zip = extracted.candidates.find((item) => item.name === 'archive.zip')
  assert.equal(zip?.exists, true)
  assert.equal(zip?.label, '评审包')
  assert.equal(zip?.uploadable, true)
  assert.equal(zip?.previewable, false)
  const zh = extracted.candidates.find((item) => item.name === '中文 报告.md')
  assert.equal(zh?.exists, true)
  assert.equal(zh?.label, '完整报告')
  const pdf = extracted.candidates.find((item) => item.name === 'report.pdf')
  assert.equal(pdf?.exists, true)
  assert.equal(pdf?.uploadable, true)
  assert.equal(pdf?.previewable, false)
  const missing = extracted.candidates.find((item) => item.name === 'missing.zip')
  assert.equal(missing?.exists, false)
  assert.equal(missing?.uploadable, false)
  assert.ok(extracted.candidates.some((item) => item.label === '中文括号' && item.path.includes('review (v6).zip')))
  // Markdown link paths followed by prose punctuation must not produce duplicate trailing-")" candidates.
  const deduped = await worker.request('bridge.files.extract', {
    workspaceId: wsFixture,
    text: `已交付 [评审包](${leadingSlashPath}/archive.zip)，内容如下：[完整报告](${slashPath}/中文 报告.md)。`
  })
  assert.equal(deduped.ok, true)
  assert.equal(deduped.candidates.length, 2)
  assert.deepEqual(
    deduped.candidates.map((item) => ({ name: item.name, exists: item.exists, label: item.label })).sort((a, b) => a.name.localeCompare(b.name)),
    [
      { name: 'archive.zip', exists: true, label: '评审包' },
      { name: '中文 报告.md', exists: true, label: '完整报告' }
    ].sort((a, b) => a.name.localeCompare(b.name))
  )
  await worker.deactivate()
})

test('extracts markdown, file URL, quoted, relative, Windows and Chinese/space paths', () => {
  const text = [
    `报告：[中文 报告](<${fixtureWorkspaceDisplay}/中文 报告.md>)`,
    `编码链接：file:///${fixtureWorkspaceDisplay}/%E4%B8%AD%E6%96%87%20%E6%8A%A5%E5%91%8A.md`,
    `JSON：\`${fixtureWorkspaceDisplay}/summary.json\``,
    '相对链接：[summary](./summary.json)',
    `引号路径："${fixtureWorkspaceDisplay}/子目录"`,
    `网页：[docs](https://example.com/a.md)`,
    `裸路径：${fixtureWorkspaceDisplay}\\summary.json 请查看`
  ].join('\n')
  const mentions = extractPathMentions(text)
  const paths = mentions.map((item) => item.rawPath)
  assert.ok(paths.some((p) => p.includes('中文 报告.md')))
  assert.ok(paths.some((p) => p.includes('summary.json')))
  assert.ok(paths.some((p) => p === './summary.json' || p === 'summary.json'))
  assert.ok(paths.some((p) => p.includes('子目录')))
  assert.equal(paths.some((p) => p.startsWith('https:')), false)
})

test('normalizes Orca-style Windows paths and preserves markdown display labels', () => {
  assert.equal(normalizeLocalPathInput('/E:/project/report.zip'), 'E:/project/report.zip')
  assert.equal(normalizeLocalPathInput('E:\\project\\report.zip'), 'E:\\project\\report.zip')
  assert.equal(normalizeLocalPathInput('file:///E:/project/report.zip'), 'E:\\project\\report.zip')
  assert.equal(normalizeLocalPathInput('file://localhost/E:/project/report.zip'), 'E:\\project\\report.zip')

  const slashPath = fixtureWorkspace.replace(/\\/g, '/')
  const leadingSlashPath = `/${slashPath}`
  const encodedChinese = encodeURIComponent('中文 报告.md')
  const text = [
    `[评审包](${leadingSlashPath}/archive.zip)`,
    `[完整报告](${slashPath}/中文 报告.md)`,
    `[编码文件](${leadingSlashPath}/${encodedChinese})`,
    `[file链接](file:///${slashPath}/archive.zip)`,
    `[带括号](<${slashPath}/report (1).md>)`,
    `裸链接 ${leadingSlashPath}/summary.json 请查看`
  ].join('\n')
  const mentions = extractPathMentions(text)
  const find = (rawPart: string) => mentions.find((item) => item.rawPath.includes(rawPart))
  assert.equal(find('archive.zip')?.rawPath.startsWith('/'), true)
  assert.equal(find('archive.zip')?.label, '评审包')
  assert.ok(mentions.some((item) => item.label === '完整报告' && item.rawPath.includes('中文 报告.md')))
  assert.ok(mentions.some((item) => item.label === '编码文件' && item.rawPath.includes('中文 报告.md')))
  assert.ok(mentions.some((item) => item.label === '带括号' && item.rawPath.includes('report (1).md')))
  assert.ok(mentions.some((item) => item.rawPath.includes('summary.json')))
})

test('worker file handlers: extract, authorize outside confirmation, symlink escape, preview and first-layer scan', async () => {
  // Create the escape junction at runtime so the fixture is portable across machines.
  const escapeLink = join(fixtureWorkspace, 'escape-junction')
  try {
    await lstat(escapeLink)
  } catch {
    await symlink(resolve(fixtureWorkspace, '..', 'outside-dir'), escapeLink, process.platform === 'win32' ? 'junction' : 'dir')
  }
  const host = hostFor({ activeWorkspaceId: wsFixture })
  const worker = await mountWorker(main, { host })
  const extracted = await worker.request('bridge.files.extract', {
    workspaceId: wsFixture,
    text: [
      `[中文报告](<${fixtureWorkspaceDisplay}\\中文 报告.md>)`,
      `[summary](${fixtureWorkspaceDisplay}/summary.json)`,
      `[subdir](<${fixtureWorkspaceDisplay}\\子目录>)`,
      `[missing](${fixtureWorkspaceDisplay}/missing.md)`,
      '[web](https://example.com/x.md)',
      `[outside](<${fixtureWorkspaceDisplay}/../outside.txt>)`
    ].join('\n')
  })
  assert.equal(extracted.ok, true)
  const names = extracted.candidates.map((item) => item.name)
  assert.ok(names.includes('中文 报告.md'))
  assert.ok(names.includes('summary.json'))
  assert.ok(names.includes('子目录'))
  assert.ok(names.includes('missing.md'))
  assert.equal(extracted.candidates.some((item) => item.path.includes('example.com')), false)
  const missing = extracted.candidates.find((item) => item.name === 'missing.md')
  assert.equal(missing?.exists, false)
  const directory = extracted.candidates.find((item) => item.name === '子目录')
  assert.equal(directory?.isDirectory, true)
  assert.equal(directory?.uploadable, false)
  const outsideCandidate = extracted.candidates.find((item) => item.name === 'outside.txt')
  assert.equal(outsideCandidate?.outsideWorkspace, true)
  assert.equal(outsideCandidate?.requiresConfirmation, true)

  const inside = await worker.request('bridge.files.authorize', {
    workspaceId: wsFixture,
    path: `${fixtureWorkspaceDisplay}/summary.json`,
    source: 'manual'
  })
  assert.equal(inside.status, 'ok')
  if (inside.status === 'ok') {
    assert.equal(inside.attachment?.name, 'summary.json')
    assert.equal(inside.attachment?.outsideWorkspace, false)
  }

  const outsideBlocked = await worker.request('bridge.files.authorize', {
    workspaceId: wsFixture,
    path: `${fixtureWorkspaceDisplay}/../outside.txt`
  })
  assert.equal(outsideBlocked.status, 'confirmation_required')
  const outsideConfirmed = await worker.request('bridge.files.authorize', {
    workspaceId: wsFixture,
    path: `${fixtureWorkspaceDisplay}/../outside.txt`,
    confirmOutside: true
  })
  assert.equal(outsideConfirmed.status, 'ok')
  if (outsideConfirmed.status === 'ok') assert.equal(outsideConfirmed.attachment?.confirmedOutside, true)

  const symlinkEscape = await worker.request('bridge.files.authorize', {
    workspaceId: wsFixture,
    path: `${fixtureWorkspaceDisplay}/escape-junction/secret.md`,
    confirmOutside: true
  })
  assert.equal(symlinkEscape.status, 'error')
  if (symlinkEscape.status === 'error') assert.equal(symlinkEscape.code, 'symlink_escape')

  const previewJson = await worker.request('bridge.files.preview', {
    workspaceId: wsFixture,
    path: 'summary.json'
  })
  assert.equal(previewJson.status, 'ok')
  if (previewJson.status === 'ok') {
    assert.equal(previewJson.previewKind, 'json')
    assert.match(previewJson.content, /"status":"ok"/)
  }
  const previewMd = await worker.request('bridge.files.preview', {
    workspaceId: wsFixture,
    path: '中文 报告.md'
  })
  assert.equal(previewMd.status, 'ok')
  if (previewMd.status === 'ok') assert.match(previewMd.content, /V0\.1 测试报告/)

  const previewPdf = await worker.request('bridge.files.preview', { workspaceId: wsFixture, path: 'report.pdf' })
  assert.equal(previewPdf.status, 'error')
  if (previewPdf.status === 'error') assert.equal(previewPdf.code, 'not_previewable')
  const authPdf = await worker.request('bridge.files.authorize', { workspaceId: wsFixture, path: 'report.pdf' })
  assert.equal(authPdf.status, 'ok')
  if (authPdf.status === 'ok') assert.equal(authPdf.attachment?.fileType, 'pdf')
  const authZip = await worker.request('bridge.files.authorize', { workspaceId: wsFixture, path: 'archive.zip' })
  assert.equal(authZip.status, 'ok')
  if (authZip.status === 'ok') assert.equal(authZip.attachment?.fileType, 'archive')

  const previewOutside = await worker.request('bridge.files.preview', {
    workspaceId: wsFixture,
    path: `${fixtureWorkspaceDisplay}/../outside.txt`
  })
  assert.equal(previewOutside.status, 'confirmation_required')
  const previewOutsideConfirmed = await worker.request('bridge.files.preview', {
    workspaceId: wsFixture,
    path: `${fixtureWorkspaceDisplay}/../outside.txt`,
    confirmOutside: true
  })
  assert.equal(previewOutsideConfirmed.status, 'ok')
  const previewEscape = await worker.request('bridge.files.preview', {
    workspaceId: wsFixture,
    path: `${fixtureWorkspaceDisplay}/escape-junction/secret.md`,
    confirmOutside: true
  })
  assert.equal(previewEscape.status, 'error')
  if (previewEscape.status === 'error') assert.equal(previewEscape.code, 'symlink_escape')

  const scan = await worker.request('bridge.files.scan', { workspaceId: wsFixture, dir: fixtureWorkspace })
  assert.equal(scan.ok, true)
  const scannedNames = scan.files.map((item) => item.name).sort()
  assert.deepEqual(scannedNames, ['archive.zip', 'report.pdf', 'summary.json', '中文 报告.md'].sort())
  assert.equal(scan.files.some((item) => item.name === 'notes.txt'), false)
  assert.ok(scan.skipped.some((item) => item.name === 'escape-junction' && item.reason === 'symlink_escape'))
  assert.ok(scan.skipped.some((item) => item.name === '子目录' && item.reason === 'directory_not_scanned'))

  const scanRelative = await worker.request('bridge.files.scan', { workspaceId: wsFixture, dir: 'test-fixtures' })
  assert.equal(scanRelative.ok, false)
  assert.equal(scanRelative.code, 'directory_not_absolute')
  const rootDir = process.platform === 'win32' ? 'E:\\' : '/'
  const scanRoot = await worker.request('bridge.files.scan', { workspaceId: wsFixture, dir: rootDir })
  assert.equal(scanRoot.ok, false)
  assert.equal(scanRoot.code, 'directory_root_refused')

  const outsideDir = fileURLToPath(new URL('../test-fixtures/outside-dir', import.meta.url))
  const scanOutside = await worker.request('bridge.files.scan', { workspaceId: wsFixture, dir: outsideDir })
  assert.equal(scanOutside.ok, true)
  const outsideFile = scanOutside.files.find((item) => item.name === 'secret.md')
  assert.equal(outsideFile?.outsideWorkspace, true)
  assert.equal(outsideFile?.requiresConfirmation, true)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('upload attachment validation detects changed files and missing confirmations', async () => {
  const host = hostFor({ activeWorkspaceId: wsFixture })
  const worker = await mountWorker(main, { host })
  const tmpPath = `${fixtureWorkspace}\\tmp-upload-check.txt`
  await writeFile(tmpPath, 'v1', 'utf8')
  const authorized = await worker.request('bridge.files.authorize', { workspaceId: wsFixture, path: tmpPath })
  assert.equal(authorized.status, 'ok')
  if (authorized.status !== 'ok' || !authorized.attachment) throw new Error('authorize failed')
  const valid = await validateAttachmentsForUpload(
    { host: { call: async () => workspaceListResult() } } as unknown as OrcaWorkerApi,
    wsFixture,
    [authorized.attachment]
  )
  assert.equal(valid.ok, true)
  await writeFile(tmpPath, 'version-two-changed', 'utf8')
  const changed = await validateAttachmentsForUpload(
    { host: { call: async () => workspaceListResult() } } as unknown as OrcaWorkerApi,
    wsFixture,
    [authorized.attachment]
  )
  assert.equal(changed.ok, false)
  assert.equal(changed.failures[0].message.includes('变化'), true)
  await unlink(tmpPath)
  const missing = await validateAttachmentsForUpload(
    { host: { call: async () => workspaceListResult() } } as unknown as OrcaWorkerApi,
    wsFixture,
    [authorized.attachment]
  )
  assert.equal(missing.ok, false)
  await worker.deactivate()
})

test('agent and backfill guards reject invalid inputs and workspace context mismatch before external calls', async () => {
  const host = hostFor({ activeWorkspaceId: wsB })
  const worker = await mountWorker(main, { host })
  const tooLongSend = await worker.request('bridge.agent.send', {
    workspaceId: wsA,
    agentSessionId: 'session-a-1234',
    text: 'x'.repeat(20001)
  })
  assert.equal(tooLongSend.status, 'failed')
  assert.equal(tooLongSend.errorCode, 'prompt_too_long')
  const mismatchSend = await worker.request('bridge.agent.send', {
    workspaceId: wsA,
    agentSessionId: 'session-a-1234',
    text: 'hello'
  })
  assert.equal(mismatchSend.status, 'failed')
  assert.equal(mismatchSend.errorCode, 'workspace_context_mismatch')
  const mismatchRead = await worker.request('bridge.agent.read', {
    workspaceId: wsA,
    agentSessionId: 'session-a-1234'
  })
  assert.equal(mismatchRead.ok, false)
  assert.equal(mismatchRead.errorCode, 'workspace_context_mismatch')
  const tooLongLaunch = await worker.request('bridge.agent.launch', {
    workspaceId: wsA,
    agentId: 'codex',
    prompt: 'y'.repeat(20001)
  })
  assert.equal(tooLongLaunch.status, 'failed')
  assert.equal(tooLongLaunch.errorCode, 'prompt_too_long')
  const badTarget = await worker.request('bridge.browser.backfill', {
    workspaceId: wsA,
    target: { browserPageId: 'page-1', url: 'https://example.com/' },
    text: 'hello',
    attachments: [],
    send: true
  })
  assert.equal(badTarget.status, 'blocked')
  assert.equal(badTarget.errorCode, 'invalid_target')
  assert.equal(badTarget.send?.status, 'not_attempted')
  const emptyText = await worker.request('bridge.browser.backfill', {
    workspaceId: wsA,
    target: { browserPageId: 'page-1', url: 'https://chatgpt.com/' },
    text: '   ',
    attachments: [],
    send: false
  })
  assert.equal(emptyText.status, 'failed')
  assert.equal(emptyText.errorCode, 'invalid_params')
  assert.equal(emptyText.send, undefined)
  await worker.deactivate()
})

test('maps wait outcomes to verifiable completion kinds', () => {
  assert.equal(mapWaitOutcome('done', 'success', '').kind, 'done_success')
  assert.equal(mapWaitOutcome('done', 'failure', '').kind, 'failed')
  assert.equal(mapWaitOutcome('done', 'cancellation', '').kind, 'cancelled')
  assert.equal(mapWaitOutcome('done', 'unconfirmed', '').kind, 'unknown')
  assert.equal(mapWaitOutcome('done', undefined, '').kind, 'unknown')
  assert.equal(mapWaitOutcome('timed_out', undefined, 'running').kind, 'running')
  assert.equal(mapWaitOutcome('unproven', undefined, 'unknown').kind, 'unknown')
  assert.equal(mapWaitOutcome('refused', undefined, 'refused').kind, 'failed')
})

test('browser pure helpers pick input controls and detect existing content', () => {
  const snapshot = {
    ok: true,
    refs: [
      { key: 'e18', name: '添加文件等内容', role: 'button' },
      { key: 'e19', name: '询问 ChatGPT', role: 'textbox' },
      { key: 'e84', name: '开始写作', role: 'textbox' }
    ],
    text: '- button "移除 report.md" [ref=e50]\n- textbox "询问 ChatGPT" [ref=e19]:'
  }
  const picked = pickTextboxRef(snapshot)
  assert.equal(picked?.ref, '@e19')
  assert.equal(picked?.key, 'e19')
  assert.equal(pickTextboxRef({ ok: true, refs: [{ key: 'e84', name: '开始写作', role: 'textbox' }], text: '' }), null)
  const selected = chooseFileInput([
    { id: 'photos', aria: '添加照片', accept: 'image/*', hasAccept: true, multiple: true, disabled: false, selector: 'input#photos' },
    {
      id: 'files',
      aria: '附加文件',
      accept: '',
      hasAccept: false,
      multiple: true,
      disabled: false,
      selector: 'input#files'
    }
  ])
  assert.equal(selected?.selector, 'input#files')
  assert.equal(hasExistingAttachmentLabels(['移除 report.md', '发送']), true)
  assert.equal(hasExistingAttachmentLabels(['添加文件等内容', '发送']), false)
  assert.equal(filenameMatchesLabel('report.md', '移除 report.md'), true)
  assert.equal(filenameMatchesLabel('report.md', '移除 report(1).md'), true)
  assert.equal(filenameMatchesLabel('report.md', '移除 report(20261216-082517).md'), true)
  assert.equal(filenameMatchesLabel('report.md', '移除 summary.md'), false)
  // ChatGPT converts uploaded image attachments (observed PNG -> webp) and quotes remove labels.
  assert.equal(filenameMatchesLabel('v013-panel-return.png', 'v013-panel-return.webp'), true)
  assert.equal(filenameMatchesLabel('v013-panel-return.png', '移除“v013-panel-return.webp”'), true)
  assert.equal(filenameMatchesLabel('v013-panel-return.png', 'v013-panel-return(1).webp'), true)
  assert.equal(filenameMatchesLabel('photo.JPG', 'photo.webp'), true)
  assert.equal(filenameMatchesLabel('report.md', 'report.webp'), false)
  assert.equal(filenameMatchesLabel('archive.zip', 'archive(2).zip'), true)
  assert.equal(filenameMatchesLabel('a.png', 'another.webp'), false)
  const inspect = {
    composerFound: true,
    fields: [{ tag: 'DIV', text: 'Hello\n  World', hasText: true }],
    attachmentIndicators: [],
    attachmentLabels: [],
    uploadBusy: false,
    uploadErrors: [],
    fileInputs: [],
    buttonLabels: ['移除 report.md'],
    progressbars: []
  }
  assert.equal(bodyTextPresent(inspect, 'Hello World'), true)
  assert.equal(bodyTextPresent(inspect, 'Different'), false)
  assert.equal(bodyTextPresent({ ...inspect, fields: [] }, 'Hello'), false)
  assert.equal(
    bodyTextPresent({ ...inspect, fields: [{ tag: 'DIV', text: '第一段。第二段。', hasText: true }] }, `第一段。\n第二段。`),
    true
  )
  const emptyComposer = { ...inspect, fields: [{ tag: 'DIV', text: '', hasText: false }], buttonLabels: ['发送'] }
  assert.deepEqual(evaluateComposerContent(emptyComposer), { ok: true, uncertain: false, hasDraft: false, hasAttachments: false })
  assert.equal(evaluateComposerContent({ ...emptyComposer, fields: [{ tag: 'DIV', text: '真实草稿', hasText: true }] }).hasDraft, true)
  assert.equal(evaluateComposerContent({ ...emptyComposer, buttonLabels: ['移除 report.md', '发送'] }).hasAttachments, true)
  assert.equal(evaluateComposerContent({ ...emptyComposer, attachmentIndicators: ['composer-attachments:present'] }).hasAttachments, true)
  assert.equal(evaluateComposerContent({ ...emptyComposer, attachmentLabels: ['report(1).md'] }).hasAttachments, true)
  assert.equal(evaluateComposerContent({ ...emptyComposer, uploadBusy: true }).hasAttachments, true)
  assert.equal(evaluateComposerContent({ ...emptyComposer, uploadErrors: ['上传失败'] }).hasAttachments, true)
  assert.equal(evaluateComposerContent({ ...emptyComposer, composerFound: false }).ok, false)
  assert.equal(evaluateComposerContent({ ...emptyComposer, uncertain: 'multiple_composer_forms' }).ok, false)
  assert.equal(evaluateComposerContent({ ...emptyComposer, fields: [] }).ok, false)
  // History writing-block content and page-wide remove buttons are not part of the composer inspection result.
  const historyOnly = { ...emptyComposer, buttonLabels: ['添加文件等内容', '发送'] }
  assert.equal(evaluateComposerContent(historyOnly).hasAttachments, false)
  assert.equal(evaluateComposerContent(historyOnly).hasDraft, false)
  // Zero-width characters and placeholder-only text in the composer count as empty.
  assert.equal(
    evaluateComposerContent({ ...emptyComposer, fields: [{ tag: 'DIV', text: '\n​﻿', hasText: false }] }).hasDraft,
    false
  )
})

test('platform adapters recognize AI tabs, blank chats, titles and per-platform limits', () => {
  assert.deepEqual(parseAiTargetUrl('https://chatgpt.com/'), { platform: 'chatgpt', kind: 'blank' })
  assert.equal(parseAiTargetUrl('https://chatgpt.com/g/g-p-demo/c/abc-123')?.conversationId, 'abc-123')
  assert.equal(parseAiTargetUrl('https://chatgpt.com/gpts'), null)
  assert.deepEqual(parseAiTargetUrl('https://chat.deepseek.com/'), { platform: 'deepseek', kind: 'blank' })
  assert.equal(parseAiTargetUrl('https://chat.deepseek.com/a/chat/s/11111111-2222-3333-4444-555555555555')?.conversationId, '11111111-2222-3333-4444-555555555555')
  assert.equal(parseAiTargetUrl('https://chat.deepseek.com/a/chat'), null)
  assert.deepEqual(parseAiTargetUrl('https://www.kimi.com/?utm_source=x'), { platform: 'kimi', kind: 'blank' })
  assert.equal(parseAiTargetUrl('https://www.kimi.com/chat/19db81d4-5542-88d9-8000-0987ab548a8b')?.platform, 'kimi')
  assert.equal(parseAiTargetUrl('https://www.kimi.com/chat/history'), null)
  assert.deepEqual(parseAiTargetUrl('https://www.doubao.com/chat/?from_login=1'), { platform: 'doubao', kind: 'blank' })
  assert.equal(parseAiTargetUrl('https://www.doubao.com/chat/12538317472770')?.conversationId, '12538317472770')
  assert.equal(parseAiTargetUrl('https://www.doubao.com/chat/workbench'), null)

  const tabs = aiTabsFromTabs([
    { browserPageId: 'p1', url: 'https://chat.deepseek.com/', title: 'DeepSeek - 探索未至之境' },
    { browserPageId: 'p2', url: 'https://www.kimi.com/chat/19db81d4-5542-88d9-8000-0987ab548a8b', title: '提示词 - Kimi' },
    { browserPageId: 'p3', url: 'https://www.doubao.com/chat/12538317472770', title: '主对话 - 豆包' },
    { browserPageId: 'p4', url: 'https://www.kimi.com/chat/history', title: '历史' }
  ])
  assert.deepEqual(tabs.map((tab) => tab.label), ['DeepSeek · 新对话', 'Kimi · 提示词', '豆包 · 主对话'])
  assert.equal(tabs[0].blank, true)
  assert.equal(tabs[1].platformName, 'Kimi')

  assert.equal(attachmentPrecheck(AI_PLATFORMS.deepseek, { name: 'archive.zip', size: 10 })?.includes('不支持 ZIP'), true)
  assert.equal(attachmentPrecheck(AI_PLATFORMS.doubao, { name: 'ARCHIVE.ZIP', size: 10 })?.includes('不支持 ZIP'), true)
  assert.equal(attachmentPrecheck(AI_PLATFORMS.kimi, { name: 'archive.zip', size: 10 }), null)
  assert.equal(attachmentPrecheck(AI_PLATFORMS.kimi, { name: 'big.md', size: 10 * 1024 * 1024 }), null)
  assert.equal(attachmentPrecheck(AI_PLATFORMS.kimi, { name: 'big.md', size: 10 * 1024 * 1024 + 1 })?.includes('10 MB'), true)

  const kimiCard = { state: 'ready' as const, text: 'report MD 332 Bytes', name: 'report', ext: 'MD', status: 'MD 332 Bytes' }
  assert.equal(platformCardMatches(AI_PLATFORMS.kimi, kimiCard, 'report.md'), true)
  assert.equal(platformCardMatches(AI_PLATFORMS.kimi, kimiCard, 'report.json'), false)
  assert.equal(platformCardMatches(AI_PLATFORMS.kimi, { ...kimiCard, name: 'report (1)' }, 'report.md'), true)
  assert.equal(platformCardMatches(AI_PLATFORMS.deepseek, { state: 'ready', text: 'report.md MD 332B' }, 'report.md'), true)
  assert.equal(platformCardMatches(AI_PLATFORMS.doubao, { state: 'ready', text: 'statistics.json File · 176B', name: 'statistics.json' }, 'statistics.json'), true)
})

test('auto-select reconciliation preserves manual files and respects the autoSelect parameter', () => {
  const candidate = (path: string, name: string, overrides: Record<string, unknown> = {}) => ({
    path,
    realPath: path,
    name,
    exists: true,
    kind: 'markdown' as const,
    ext: '.md',
    size: 10,
    mtimeMs: 1,
    isDirectory: false,
    isRegularFile: true,
    symlink: false,
    previewable: true,
    uploadable: true,
    outsideWorkspace: false,
    requiresConfirmation: false,
    source: 'auto',
    ...overrides
  })
  const attachment = (path: string, name: string, source: 'manual' | 'auto') => ({
    path,
    realPath: path,
    name,
    size: 10,
    mtimeMs: 1,
    outsideWorkspace: false,
    confirmedOutside: false,
    fileType: 'markdown' as const,
    addedAt: 1,
    source
  })
  const manual = attachment('E:/w/manual.md', 'manual.md', 'manual')
  const keptAuto = attachment('E:/w/kept.md', 'kept.md', 'auto')
  const staleAuto = attachment('E:/w/stale.md', 'stale.md', 'auto')
  const detected = [
    candidate('E:/w/kept.md', 'kept.md'),
    candidate('E:/w/new.md', 'new.md'),
    candidate('E:/w/manual.md', 'manual.md'),
    candidate('E:/w/missing.md', 'missing.md', { exists: false }),
    candidate('E:/w/blocked.md', 'blocked.md', { kind: 'blocked' }),
    candidate('E:/w/new.pdf', 'new.pdf', { kind: 'pdf', ext: '.pdf' })
  ]
  const autoOn = reconcileExtractedFiles({ detected, currentAttachments: [manual, keptAuto, staleAuto], autoSelect: true, mode: 'refresh' })
  assert.deepEqual(autoOn.attachments.map((a) => a.name), ['manual.md', 'kept.md'])
  assert.equal(autoOn.attachments[0].source, 'manual')
  assert.deepEqual(autoOn.autoSelectCandidates.map((c) => c.name), ['new.md', 'new.pdf'])
  assert.equal(autoOn.autoSelectCandidates.some((c) => c.name === 'manual.md'), false)

  const autoOff = reconcileExtractedFiles({ detected, currentAttachments: [manual, keptAuto, staleAuto], autoSelect: false, mode: 'refresh' })
  assert.deepEqual(autoOff.attachments.map((a) => a.name), ['manual.md', 'kept.md'])
  assert.deepEqual(autoOff.autoSelectCandidates, [])

  const merge = reconcileExtractedFiles({ detected, currentAttachments: [manual, staleAuto], autoSelect: true, mode: 'merge' })
  assert.deepEqual(merge.attachments.map((a) => a.name), ['manual.md', 'stale.md'])
  assert.deepEqual(merge.autoSelectCandidates, [])
})

test('autoSelectFiles defaults to true and persists independently per workspace instance', async () => {
  const host = hostFor()
  const worker = await mountWorker(main, { host })
  const createdA = await worker.request('bridge.instance.create', { workspaceId: wsA })
  const createdB = await worker.request('bridge.instance.create', { workspaceId: wsB })
  assert.equal(createdA.instance.autoSelectFiles, true)
  assert.equal(createdB.instance.autoSelectFiles, true)
  const updatedA = await worker.request('bridge.instance.update', {
    workspaceId: wsA,
    patch: { autoSelectFiles: false }
  })
  assert.equal(updatedA.instance.autoSelectFiles, false)
  const gotA = await worker.request('bridge.instance.get', { workspaceId: wsA })
  const gotB = await worker.request('bridge.instance.get', { workspaceId: wsB })
  assert.equal(gotA.instance?.autoSelectFiles, false)
  assert.equal(gotB.instance?.autoSelectFiles, true)
  await assert.rejects(
    () => worker.request('bridge.instance.update', { workspaceId: wsB, patch: { autoSelectFiles: 'yes' as unknown as boolean } }),
    /autoSelectFiles/
  )
  await worker.deactivate()
})

test('backfill operations are workspace-isolated, cancel-friendly and reject concurrent starts', () => {
  resetBackfillOperationsForTest()
  const a = startBackfillOperation('ws-a', 'op-a')
  assert.equal(a.ok, true)
  assert.equal(a.control?.isCancelled(), false)
  const b = startBackfillOperation('ws-b', 'op-b')
  assert.equal(b.ok, true)
  const duplicate = startBackfillOperation('ws-a', 'op-a2')
  assert.equal(duplicate.ok, false)
  assert.equal(duplicate.code, 'operation_in_progress')
  assert.equal(duplicate.activeOperationId, 'op-a')

  a.control?.reportProgress(2, 8)
  a.control?.reportPhase('attachments')
  const statusA = getBackfillOperationStatus({ workspaceId: 'ws-a', operationId: 'op-a' })
  assert.equal(statusA.status, 'running')
  assert.deepEqual(statusA.progress, { current: 2, total: 8 })
  assert.equal(statusA.phase, 'attachments')

  assert.equal(getBackfillOperationStatus({ workspaceId: 'ws-a', operationId: 'op-other' }).status, 'operation_id_mismatch')
  assert.equal(getBackfillOperationStatus({ workspaceId: 'ws-x', operationId: 'op-a' }).status, 'not_found')
  assert.equal(cancelBackfillOperation({ workspaceId: 'ws-a', operationId: 'op-other' }).status, 'operation_id_mismatch')
  const cancelled = cancelBackfillOperation({ workspaceId: 'ws-a', operationId: 'op-a' })
  assert.equal(cancelled.ok, true)
  assert.equal(cancelled.status, 'cancelling')
  assert.equal(a.control?.isCancelled(), true)
  assert.equal(b.control?.isCancelled(), false)
  assert.equal(getBackfillOperationStatus({ workspaceId: 'ws-a', operationId: 'op-a' }).status, 'cancelling')
  assert.equal(getBackfillOperationStatus({ workspaceId: 'ws-b', operationId: 'op-b' }).status, 'running')

  finishBackfillOperation('ws-b', 'op-b')
  assert.equal(getBackfillOperationStatus({ workspaceId: 'ws-b', operationId: 'op-b' }).status, 'not_found')
  assert.equal(getBackfillOperationStatus({ workspaceId: 'ws-a', operationId: 'op-a' }).status, 'cancelling')
  finishBackfillOperation('ws-a', 'op-a')
  const next = startBackfillOperation('ws-a', 'op-a3')
  assert.equal(next.ok, true)
  finishBackfillOperation('ws-a', 'op-a3')
  resetBackfillOperationsForTest()
})

test('workspace.changed and agent.status.changed events are logged and workspace switches tracked', async () => {
  const host = hostFor()
  const worker = await mountWorker(main, { host })
  const before = await worker.request('bridge.workspace.eventInfo')
  await worker.emit('workspace.changed', {
    context: { workspaceId: wsA, branch: 'main', displayName: 'Workspace A', terminals: [] }
  })
  const afterA = await worker.request('bridge.workspace.eventInfo')
  assert.equal(afterA.count, before.count + 1)
  assert.equal(afterA.workspaceId, wsA)
  await worker.emit('workspace.changed', {
    context: { workspaceId: wsB, branch: 'feature', displayName: 'Workspace B', terminals: [] }
  })
  const afterB = await worker.request('bridge.workspace.eventInfo')
  assert.equal(afterB.workspaceId, wsB)
  await worker.emit('agent.status.changed', {
    workspaceId: wsA,
    workspaceListId: wsA,
    paneKey: 'pane-1',
    state: 'done',
    receivedAt: 1,
    mainAgent: { state: 'done', outcome: 'success', stateStartedAt: 1 }
  })
  assert.ok(worker.logs.some((line) => line.includes('agent.status.changed')))
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

// Keep projectDir referenced for fixture documentation and platform sanity.
void projectDir

test('P07.3B.1 restores workbench and workspace-scoped data across Orca workspace ID format changes', async () => {
  const legacyId = 'repo-legacy::E:/project/a'
  const currentId = 'identity:wt2:local:new-instance'
  const otherLegacyId = 'repo-other::E:/project/other'
  const legacyInstance: WorkspaceInstance = {
    schemaVersion: 1,
    workspaceId: legacyId,
    createdAt: 100,
    selectedChatGpt: { browserPageId: 'page-legacy', url: 'https://chatgpt.com/c/legacy' },
    selectedAgentSessionId: 'agent-legacy',
    promptDraft: 'legacy prompt',
    replyDraft: 'legacy draft must survive migration',
    mode: 'collect',
    autoSelectFiles: true,
    attachments: [
      {
        path: 'E:/project/a/report.md',
        realPath: 'E:\project\a\report.md',
        name: 'report.md',
        size: 12,
        mtimeMs: 1,
        outsideWorkspace: false,
        confirmedOutside: false,
        fileType: 'markdown',
        addedAt: 1
      }
    ],
    lastDispatch: null,
    lastBackfill: null
  }
  const otherInstance: WorkspaceInstance = {
    ...legacyInstance,
    workspaceId: otherLegacyId,
    replyDraft: 'other workspace draft'
  }
  const legacySettingsKey = `bridge.settings.v1:${encodeURIComponent(legacyId)}`
  const legacyPolicyKey = `bridge.policy.v1:outbound:${encodeURIComponent(legacyId)}`
  const storage: Record<string, unknown> = {
    ...migrationDoneStorage(),
    [instanceKey(legacyId)]: legacyInstance,
    [instanceKey(otherLegacyId)]: otherInstance,
    [legacySettingsKey]: {
      schemaVersion: 1,
      workspaceId: legacyId,
      defaultAgentId: 'claude',
      defaultModel: 'legacy-model',
      maxReverseRounds: 4,
      collabTimeoutMinutes: 12,
      updatedAt: 10
    },
    [legacyPolicyKey]: {
      schemaVersion: 1,
      workspaceId: legacyId,
      mode: 'text_only',
      maxOutboundChars: 12000,
      redactCheck: true,
      updatedAt: 11
    },
    'bridge.collab.v1:records': [{ id: 'legacy-record', workspaceId: legacyId, status: 'completed', steps: [] }],
    'bridge.reverse.v1:bindings': [
      {
        schemaVersion: 1,
        workspaceId: legacyId,
        sessionUrl: 'https://chatgpt.com/c/legacy',
        browserPageId: 'page-legacy',
        targetAgentId: 'claude',
        enabled: false,
        executionMode: 'confirm_only',
        maxRounds: 3,
        baselineTurnKeys: [],
        createdAt: 1,
        updatedAt: 2
      }
    ],
    'bridge.reverse.v1:tasks': [
      {
        agentRequestId: 'req-legacy',
        parentRequestId: 'parent-legacy',
        scene: 'A',
        workspaceId: legacyId,
        sessionUrl: 'https://chatgpt.com/c/legacy',
        browserPageId: 'page-legacy',
        type: 'inspect_structure',
        task: 'inspect',
        contextNeeded: [],
        expectedFormat: 'markdown',
        constraints: [],
        status: 'completed',
        round: 1,
        maxRounds: 3,
        createdAt: 1,
        updatedAt: 2
      }
    ]
  }
  const host = mockHost({
    capabilities: ['workspace:read', 'agent:read', 'storage:own'],
    storage: storage as never,
    results: {
      'workspace.list': {
        workspaces: [
          {
            id: currentId,
            kind: 'worktree',
            name: 'Workspace A',
            project: 'project-a',
            projectId: 'repo:repo-legacy',
            path: 'E:/project/a',
            branch: 'main',
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'workspace.readContext': {
        workspaceId: currentId,
        branch: 'main',
        displayName: 'Workspace A',
        terminals: []
      }
    }
  })
  const worker = await mountWorker(main, { host })
  const ctx = await worker.request('bridge.workspace.context')
  assert.equal(ctx.workspaceId, currentId)

  // Restored workbench keeps draft, attachments and saved selections under the canonical ID.
  const got = await worker.request('bridge.instance.get', { workspaceId: currentId })
  assert.equal(got.instance?.workspaceId, currentId)
  assert.equal(got.instance?.replyDraft, 'legacy draft must survive migration')
  assert.equal(got.instance?.selectedAgentSessionId, 'agent-legacy')
  assert.equal(got.instance?.selectedChatGpt?.browserPageId, 'page-legacy')
  assert.equal(got.instance?.attachments.length, 1)
  assert.equal(got.instance?.mode, 'collect')

  const data = host.data().storage as Record<string, any>
  // Copy-forward migration: legacy keys remain intact for rollback.
  assert.equal(data[instanceKey(legacyId)].replyDraft, legacyInstance.replyDraft)
  assert.equal(data[instanceKey(otherLegacyId)].workspaceId, otherLegacyId)
  assert.equal(data[instanceKey(currentId)].workspaceId, currentId)
  assert.equal(data[`bridge.settings.v1:${encodeURIComponent(currentId)}`].defaultModel, 'legacy-model')
  assert.equal(data[`bridge.settings.v1:${encodeURIComponent(currentId)}`].workspaceId, currentId)
  assert.equal(data[`bridge.policy.v1:outbound:${encodeURIComponent(currentId)}`].mode, 'text_only')
  assert.equal(data[`bridge.policy.v1:outbound:${encodeURIComponent(currentId)}`].workspaceId, currentId)
  assert.equal(data['bridge.collab.v1:records'][0].workspaceId, currentId)
  assert.equal(data['bridge.reverse.v1:bindings'][0].workspaceId, currentId)
  assert.equal(data['bridge.reverse.v1:tasks'][0].workspaceId, currentId)
  // Other workspace records are not touched.
  assert.equal(data['bridge.collab.v1:records'].length, 1)
  assert.equal(data[instanceKey(otherLegacyId)].replyDraft, 'other workspace draft')
  await worker.deactivate()
})

test('P07.4A.0 workspace alias migration refuses ambiguous/mismatched identities (no wrong authorization inheritance)', async () => {
  const legacyId = 'repo-legacy::E:/project/a'
  const currentId = 'identity:wt2:local:new-instance'
  const legacyPolicyKey = `bridge.policy.v1:outbound:${encodeURIComponent(legacyId)}`
  const legacySettingsKey = `bridge.settings.v1:${encodeURIComponent(legacyId)}`
  const makeStorage = () => ({
    ...migrationDoneStorage(),
    [instanceKey(legacyId)]: {
      schemaVersion: 1,
      workspaceId: legacyId,
      createdAt: 10,
      selectedChatGpt: null,
      selectedAgentSessionId: null,
      promptDraft: '',
      replyDraft: 'legacy draft',
      mode: 'dispatch',
      attachments: [],
      lastDispatch: null,
      lastBackfill: null
    },
    [legacyPolicyKey]: {
      schemaVersion: 1,
      workspaceId: legacyId,
      mode: 'allow_attachments',
      maxOutboundChars: 30000,
      redactCheck: true,
      updatedAt: 11
    },
    [legacySettingsKey]: {
      schemaVersion: 1,
      workspaceId: legacyId,
      defaultAgentId: 'claude',
      defaultModel: 'legacy-model',
      maxReverseRounds: 3,
      collabTimeoutMinutes: 10,
      updatedAt: 12
    },
    'bridge.collab.v1:records': [{ id: 'legacy-rec', workspaceId: legacyId, status: 'completed', steps: [] }],
    'bridge.reverse.v1:bindings': [
      {
        schemaVersion: 1,
        workspaceId: legacyId,
        sessionUrl: 'https://chatgpt.com/c/legacy',
        browserPageId: 'page-legacy',
        targetAgentId: 'claude',
        enabled: true,
        executionMode: 'confirm_only',
        maxRounds: 3,
        baselineTurnKeys: [],
        createdAt: 1,
        updatedAt: 2
      }
    ]
  })

  // Case 1: two workspaces share the same normalized path -> ambiguous identity, inherit nothing
  const hostAmbiguous = mockHost({
    capabilities: ['workspace:read', 'agent:read', 'storage:own'],
    storage: makeStorage() as never,
    results: {
      'workspace.list': {
        workspaces: [
          { id: currentId, kind: 'worktree', name: 'A', project: 'a', projectId: 'repo:repo-legacy', path: 'E:/project/a', branch: 'main', hostId: 'local' },
          { id: 'identity:wt2:remote:other', kind: 'worktree', name: 'A2', project: 'a', projectId: 'repo:repo-legacy', path: 'E:/project/a', branch: 'main', hostId: 'ssh:remote' }
        ],
        truncated: false
      },
      'workspace.readContext': { workspaceId: currentId, branch: 'main', displayName: 'A', terminals: [] }
    }
  })
  const workerAmbiguous = await mountWorker(main, { host: hostAmbiguous })
  await workerAmbiguous.request('bridge.workspace.context')
  assert.equal((await workerAmbiguous.request('bridge.instance.get', { workspaceId: currentId })).instance, null)
  const ambData = hostAmbiguous.data().storage as Record<string, any>
  assert.equal(ambData[`bridge.policy.v1:outbound:${encodeURIComponent(currentId)}`], undefined)
  assert.equal(ambData[`bridge.settings.v1:${encodeURIComponent(currentId)}`], undefined)
  assert.equal(ambData['bridge.reverse.v1:bindings'][0].workspaceId, legacyId)
  await workerAmbiguous.deactivate()

  // Case 2: repoId mismatch -> cannot confirm identity, do not inherit legacy outbound authorization
  const hostMismatch = mockHost({
    capabilities: ['workspace:read', 'agent:read', 'storage:own'],
    storage: makeStorage() as never,
    results: {
      'workspace.list': {
        workspaces: [
          { id: currentId, kind: 'worktree', name: 'A', project: 'a', projectId: 'repo:different-repo', path: 'E:/project/a', branch: 'main', hostId: 'local' }
        ],
        truncated: false
      },
      'workspace.readContext': { workspaceId: currentId, branch: 'main', displayName: 'A', terminals: [] }
    }
  })
  const workerMismatch = await mountWorker(main, { host: hostMismatch })
  await workerMismatch.request('bridge.workspace.context')
  const mismData = hostMismatch.data().storage as Record<string, any>
  assert.equal(mismData[`bridge.policy.v1:outbound:${encodeURIComponent(currentId)}`], undefined)
  assert.equal(mismData['bridge.collab.v1:records'][0].workspaceId, legacyId)
  await workerMismatch.deactivate()
})

test('P07.4A.0 exposes full collaboration instructions via panel handler', async () => {
  const host = hostFor()
  const worker = await mountWorker(main, { host })
  const res = await worker.request('bridge.reverse.getInstructions', { workspaceId: wsA })
  assert.equal(res.ok, true)
  assert.equal(res.protocolVersion, 'AWP/1')
  assert.equal(res.instructions.includes('/awb'), true)
  assert.equal(res.instructions.includes('AWP_AGENT_REQUEST_START'), true)
  assert.equal(res.instructions.includes('general_task'), true)
  await worker.deactivate()
})


test('bound_worktree scopeMode bypasses main-window active check while still enforcing workspace allowlist', async () => {
  const host = hostFor({ activeWorkspaceId: wsB })
  const worker = await mountWorker(main, { host })
  const readRes = await worker.request('bridge.agent.read', {
    workspaceId: 'identity:missing-workspace',
    agentSessionId: 'session-a-1234',
    scopeMode: 'bound_worktree'
  })
  assert.equal(readRes.ok, false)
  assert.equal(readRes.errorCode, 'workspace_not_found')

  const sendRes = await worker.request('bridge.agent.send', {
    workspaceId: 'identity:missing-workspace',
    agentSessionId: 'session-a-1234',
    text: 'hello',
    scopeMode: 'bound_worktree'
  })
  assert.equal(sendRes.status, 'failed')
  assert.equal(sendRes.errorCode, 'workspace_not_found')

  const statusRes = await worker.request('bridge.agent.status', {
    workspaceId: 'identity:missing-workspace',
    agentSessionId: 'session-a-1234',
    scopeMode: 'bound_worktree'
  })
  assert.equal(statusRes.ok, false)
  assert.equal(statusRes.errorCode, 'workspace_not_found')

  const backfillRes = await worker.request('bridge.browser.backfill', {
    workspaceId: 'identity:missing-workspace',
    target: { browserPageId: 'page-1', url: 'https://chatgpt.com/' },
    text: 'hello',
    attachments: [],
    scopeMode: 'bound_worktree'
  })
  assert.equal(backfillRes.status, 'failed')
  assert.equal(backfillRes.errorCode, 'workspace_not_found')
  await worker.deactivate()
})

test('gemini platform adapter recognizes app/multi-account URLs, titles, zip precheck and preview cards', () => {
  assert.deepEqual(parseAiTargetUrl('https://gemini.google.com/app'), { platform: 'gemini', kind: 'blank' })
  assert.deepEqual(parseAiTargetUrl('https://gemini.google.com/u/1/app?pli=1'), { platform: 'gemini', kind: 'blank' })
  assert.equal(parseAiTargetUrl('https://gemini.google.com/app/69d0afd3c1d54ad1')?.conversationId, '69d0afd3c1d54ad1')
  assert.equal(parseAiTargetUrl('https://gemini.google.com/u/1/app/69d0afd3c1d54ad1?pli=1')?.conversationId, '69d0afd3c1d54ad1')
  assert.equal(parseAiTargetUrl('https://gemini.google.com/gems/view'), null)

  const tabs = aiTabsFromTabs([
    { browserPageId: 'g1', url: 'https://gemini.google.com/u/1/app?pli=1', title: 'Google Gemini' },
    { browserPageId: 'g2', url: 'https://gemini.google.com/u/1/app/69d0afd3c1d54ad1?pli=1', title: '语音交互功能 - Google Gemini' },
    { browserPageId: 'g3', url: 'https://gemini.google.com/u/1/app/12345678abcd', title: 'Google Gemini' }
  ])
  assert.deepEqual(tabs.map((tab) => tab.label), ['Gemini · 新对话', 'Gemini · 语音交互功能', 'Gemini · 未命名对话'])
  assert.equal(tabs[0].platformName, 'Gemini')
  assert.equal(attachmentPrecheck(AI_PLATFORMS.gemini, { name: 'archive.zip', size: 10 }), null)

  assert.equal(platformCardMatches(AI_PLATFORMS.gemini, { state: 'ready', text: 'README', name: 'README' }, 'README.md'), true)
  assert.equal(platformCardMatches(AI_PLATFORMS.gemini, { state: 'ready', text: 'report.md', name: 'report.md' }, 'report.md'), true)
  assert.equal(platformCardMatches(AI_PLATFORMS.gemini, { state: 'ready', text: 'image', name: '', ext: 'IMAGE' }, 'shot.png'), true)
  assert.equal(platformCardMatches(AI_PLATFORMS.gemini, { state: 'ready', text: 'other', name: 'other' }, 'README.md'), false)
})

test('Bot Chat source file extraction keeps project workspace authorization and rejects ambiguous relative paths', async () => {
  const host = hostFor({ activeWorkspaceId: wsFixture })
  const worker = await mountWorker(main, { host })
  const extracted = await worker.request('bridge.files.extract', {
    workspaceId: wsFixture,
    sourceKind: 'bot-chat',
    text: [
      `[完整报告](<${fixtureWorkspaceDisplay}/中文 报告.md>)`,
      '[相对文件](./summary.json)',
      `[工作区外](${fixtureWorkspaceDisplay}/../outside.txt)`
    ].join('\n')
  })
  assert.equal(extracted.ok, true)
  assert.equal(extracted.sourceKind, 'bot-chat')
  assert.equal(extracted.relativeBase, 'ambiguous')
  assert.equal(Array.isArray(extracted.warnings) && extracted.warnings!.length > 0, true)
  const absolute = extracted.candidates.find((item) => item.name === '中文 报告.md')
  assert.equal(absolute?.exists, true)
  assert.equal(absolute?.uploadable, true)
  assert.equal(absolute?.outsideWorkspace, false)
  const relative = extracted.candidates.find((item) => item.name === 'summary.json')
  assert.equal(relative?.exists, false)
  assert.equal(relative?.uploadable, false)
  assert.equal(relative?.reason, 'relative_base_ambiguous')
  const outside = extracted.candidates.find((item) => item.name === 'outside.txt')
  assert.equal(outside?.outsideWorkspace, true)
  assert.equal(outside?.requiresConfirmation, true)
  assert.ok(extracted.warnings!.some((item) => item.includes('解析基准不明确')))

  const authorizeOutside = await worker.request('bridge.files.authorize', {
    workspaceId: wsFixture,
    path: `${fixtureWorkspaceDisplay}/../outside.txt`
  })
  assert.equal(authorizeOutside.status, 'confirmation_required')

  // Ordinary workspace Agent extraction still resolves relative paths against the authorized workspace.
  const workspaceExtracted = await worker.request('bridge.files.extract', {
    workspaceId: wsFixture,
    text: '[相对文件](./summary.json)'
  })
  assert.equal(workspaceExtracted.ok, true)
  assert.equal(workspaceExtracted.sourceKind, 'workspace-agent')
  assert.equal(workspaceExtracted.candidates.find((item) => item.name === 'summary.json')?.exists, true)
  await worker.deactivate()
})

test('Bot Chat selection fields persist backward-compatibly and invalid selections are rejected', async () => {
  const host = hostFor()
  const worker = await mountWorker(main, { host })
  await worker.request('bridge.instance.create', { workspaceId: wsA })
  const botSelection = {
    botId: 'bot-a',
    botName: '研发总管',
    sessionId: 'sess-home-1111',
    home: true,
    homeOf: 'owner',
    title: 'Home'
  }
  const targetSelection = {
    botId: 'bot-a',
    botName: '研发总管',
    sessionId: 'sess-task-2222',
    home: false,
    homeOf: null,
    title: '普通任务'
  }
  const updated = await worker.request('bridge.instance.update', {
    workspaceId: wsA,
    patch: { selectedBotChat: botSelection, selectedBackfillBotChat: targetSelection, selectedAgentSessionId: null }
  })
  assert.equal(updated.instance.selectedBotChat?.sessionId, 'sess-home-1111')
  assert.equal(updated.instance.selectedBotChat?.botId, 'bot-a')
  assert.equal(updated.instance.selectedBackfillBotChat?.sessionId, 'sess-task-2222')
  const got = await worker.request('bridge.instance.get', { workspaceId: wsA })
  assert.equal(got.instance?.selectedBotChat?.sessionId, 'sess-home-1111')
  assert.equal(got.instance?.selectedBackfillBotChat?.home, false)

  let rejected = false
  try {
    await worker.request('bridge.instance.update', {
      workspaceId: wsA,
      patch: { selectedBotChat: { botId: 'bot-a', botName: '研发总管', sessionId: 'bad', home: true, homeOf: null } }
    })
  } catch {
    rejected = true
  }
  assert.equal(rejected, true)

  // Instances saved before Bot Chat support have no such fields and still load cleanly.
  const hostLegacy = hostFor({
    storage: {
      ...migrationDoneStorage(),
      [instanceKey(wsA)]: {
        schemaVersion: 1,
        workspaceId: wsA,
        createdAt: 1,
        selectedChatGpt: null,
        selectedAgentSessionId: 'session-a-1234',
        promptDraft: '',
        replyDraft: '',
        mode: 'dispatch',
        attachments: [],
        lastDispatch: null,
        lastBackfill: null
      }
    }
  })
  const legacyWorker = await mountWorker(main, { host: hostLegacy })
  const legacy = await legacyWorker.request('bridge.instance.get', { workspaceId: wsA })
  assert.equal(legacy.instance?.selectedAgentSessionId, 'session-a-1234')
  assert.equal(legacy.instance?.selectedBotChat, null)
  assert.equal(legacy.instance?.selectedBackfillBotChat, null)
  await legacyWorker.deactivate()
  await worker.deactivate()
})

test('Bot Chat agent read/send/status reject forged or mismatched selections before touching the CLI', async () => {
  const host = hostFor({ activeWorkspaceId: wsA })
  const worker = await mountWorker(main, { host })
  const selection = {
    botId: 'bot-a',
    botName: '研发总管',
    sessionId: 'sess-home-1111',
    home: true,
    homeOf: 'owner',
    title: 'Home'
  }
  const mismatchRead = await worker.request('bridge.agent.read', {
    workspaceId: wsA,
    agentSessionId: 'sess-task-2222',
    botChat: selection
  })
  assert.equal(mismatchRead.ok, false)
  assert.equal(mismatchRead.errorCode, 'session_mismatch')
  const mismatchSend = await worker.request('bridge.agent.send', {
    workspaceId: wsA,
    agentSessionId: 'sess-task-2222',
    botChat: selection,
    text: 'hello'
  })
  assert.equal(mismatchSend.status, 'failed')
  assert.equal(mismatchSend.errorCode, 'session_mismatch')
  const mismatchStatus = await worker.request('bridge.agent.status', {
    workspaceId: wsA,
    agentSessionId: 'sess-task-2222',
    botChat: selection,
    requestId: 'request-1234'
  })
  assert.equal(mismatchStatus.ok, false)
  assert.equal(mismatchStatus.errorCode, 'session_mismatch')
  const invalidRead = await worker.request('bridge.agent.read', {
    workspaceId: wsA,
    agentSessionId: 'sess-home-1111',
    botChat: { botId: 'bot-a', botName: '研发总管', sessionId: 'bad', home: true, homeOf: null }
  })
  assert.equal(invalidRead.ok, false)
  assert.equal(invalidRead.errorCode, 'invalid_params')
  await worker.deactivate()
})
