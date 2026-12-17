// Panel tests for AI Bridge V0.1: states, confirmations, dispatch, collect, files and backfill flows.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type {
  AgentReadResult,
  AgentStatusResult,
  BackfillResult,
  FileAuthorizeResult,
  FileCandidate,
  FilePreviewResult,
  InstanceUpdatePatch,
  ScopeResult,
  SelectedAttachment,
  SendAgentResult,
  LaunchAgentResult,
  WorkspaceInstance
} from './protocol.ts'

const wsA = 'repo-a::E:/project/a'
const wsB = 'repo-b::E:/project/b'
const capabilities = ['workspace:read', 'agent:read', 'storage:own']
const migration = {
  schemaVersion: 1,
  legacyPluginKey: 'local.agent-bridge-p03',
  legacySourcePath: null,
  migrated: 0,
  skippedExisting: 0,
  invalid: 0,
  errors: [],
  completedAt: 1
}

function context(workspaceId: string, displayName: string) {
  return { workspaceId, branch: 'main', displayName, terminals: [] }
}

function scopeFor(workspaceId: string, pageId: string, sessionId: string): ScopeResult {
  const tab = {
    browserPageId: pageId,
    url: `https://chatgpt.com/c/${pageId}`,
    title: '研发对话',
    worktreeId: workspaceId,
    loaded: true
  }
  return {
    ok: true,
    workspaceId,
    durationMs: 12,
    workspace: {
      id: workspaceId,
      kind: 'folder',
      name: workspaceId === wsA ? 'Workspace A' : 'Workspace B',
      project: null,
      projectId: null,
      path: `E:/project/${workspaceId === wsA ? 'a' : 'b'}`,
      branch: null,
      hostId: 'local'
    },
    mapping: {
      hostWorkspaceId: workspaceId,
      workspaceKind: 'folder',
      workspacePath: `E:/project/${workspaceId === wsA ? 'a' : 'b'}`,
      cliSelectorKind: 'id',
      cliSelector: `id:${workspaceId}`,
      cliWorktreeId: workspaceId,
      selectorVerified: true,
      tabsWorktreeIdsVerified: true,
      agentsWorktreeIdsVerified: true,
      attempts: [`id:${workspaceId}`]
    },
    tabs: [tab],
    chatgptTabs: [tab],
    hostAgents: [
      {
        terminalId: null,
        title: null,
        agent: 'claude',
        state: 'working',
        stateStartedAt: 1000,
        sessionId: 'provider-session',
        task: null,
        kind: 'chat'
      }
    ],
    cliAgents: [
      {
        orcaSessionId: sessionId,
        kind: 'chat',
        agent: 'claude',
        state: 'working',
        worktreeId: workspaceId,
        paneKey: `structured-agent-session-${sessionId}:pane-test`,
        title: '研发会话'
      }
    ],
    mismatches: []
  }
}

function instanceFor(workspaceId: string, promptDraft: string): WorkspaceInstance {
  return {
    schemaVersion: 1,
    workspaceId,
    createdAt: 1797320000000,
    selectedChatGpt: null,
    selectedAgentSessionId: null,
    promptDraft,
    replyDraft: '',
    mode: 'dispatch',
    attachments: [],
    lastDispatch: null,
    lastBackfill: null
  }
}

function patchInstance(instance: WorkspaceInstance, patch: InstanceUpdatePatch): WorkspaceInstance {
  return {
    ...instance,
    ...(patch.selectedChatGpt !== undefined ? { selectedChatGpt: patch.selectedChatGpt } : {}),
    ...(patch.selectedAgentSessionId !== undefined ? { selectedAgentSessionId: patch.selectedAgentSessionId } : {}),
    ...(patch.promptDraft !== undefined ? { promptDraft: patch.promptDraft } : {}),
    ...(patch.replyDraft !== undefined ? { replyDraft: patch.replyDraft } : {}),
    ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
    ...(patch.attachments !== undefined ? { attachments: patch.attachments } : {}),
    ...(patch.lastDispatch !== undefined ? { lastDispatch: patch.lastDispatch } : {}),
    ...(patch.lastBackfill !== undefined ? { lastBackfill: patch.lastBackfill } : {})
  }
}

const installedStub = () => ({
  ok: true,
  workspaceId: wsA,
  durationMs: 5,
  agents: [
    { id: 'claude', name: 'Claude', default: false },
    { id: 'codex', name: 'Codex', default: true }
  ]
})

test('renders no-workspace/no-instance states, creates an instance and saves reply draft', async () => {
  const emptyHost = mockHost({
    capabilities,
    requests: {
      'bridge.workspace.context': () => ({ workspaceId: null, context: null }),
      'bridge.migration.status': () => migration
    }
  })
  let view = await mount(panel, { host: emptyHost })
  await view.settled()
  assert.ok(view.find({ label: '请先打开一个工作区' }))
  await view.unmount()

  const store: Record<string, WorkspaceInstance> = {}
  const updateCalls: Array<{ workspaceId: string; patch: InstanceUpdatePatch }> = []
  const host = mockHost({
    capabilities,
    requests: {
      'bridge.workspace.context': () => ({ workspaceId: wsA, context: context(wsA, 'Workspace A') }),
      'bridge.migration.status': () => migration,
      'bridge.instance.get': ({ workspaceId }: { workspaceId: string }) => ({
        workspaceId,
        instance: store[workspaceId] ?? null
      }),
      'bridge.instance.create': ({ workspaceId }: { workspaceId: string }) => {
        if (!store[workspaceId]) store[workspaceId] = instanceFor(workspaceId, '')
        return { workspaceId, created: true, instance: store[workspaceId] }
      },
      'bridge.instance.update': ({ workspaceId, patch }: { workspaceId: string; patch: InstanceUpdatePatch }) => {
        updateCalls.push({ workspaceId, patch })
        store[workspaceId] = patchInstance(store[workspaceId], patch)
        return { workspaceId, instance: store[workspaceId] }
      },
      'bridge.scope.targets': ({ workspaceId }: { workspaceId: string }): ScopeResult =>
        scopeFor(workspaceId, 'page-a-1', 'session-a-1'),
      'bridge.agent.installed': installedStub
    }
  })
  view = await mount(panel, { host })
  await view.settled()
  assert.ok(JSON.stringify(view.tree()).includes('Workspace A'))
  assert.ok(JSON.stringify(view.tree()).includes('创建实例'))
  await view.press({ text: '创建实例' })
  await view.settled()
  // 单页交接界面：不再展示操作模式页签、发送任务入口或历史回复等旧功能
  const tree = JSON.stringify(view.tree())
  assert.ok(tree.includes('Workspace A'))
  assert.ok(view.find({ text: '获取回复及文件' }))
  assert.equal(view.find({ label: '操作模式' }), null)
  assert.equal(view.find({ label: '提示词' }), null)
  assert.equal(tree.includes('发送任务'), false)
  assert.equal(tree.includes('返回结果'), false)
  assert.equal(tree.includes('AI Bridge'), false)
  assert.equal(tree.includes('当前工作区：'), false)
  const reply = '第一行原文\n  保留前导空格\t尾随空格  \n第三行'
  await view.type({ label: '回复内容' }, reply)
  await view.settled()
  assert.equal(store[wsA].replyDraft, reply)
  assert.equal(store[wsA].selectedChatGpt?.browserPageId, 'page-a-1')
  assert.equal(store[wsA].selectedAgentSessionId, 'session-a-1')
  assert.equal(store[wsA].mode, 'dispatch')
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('keeps stale selections and does not auto-switch ChatGPT or Agent targets', async () => {
  const updateCalls: InstanceUpdatePatch[] = []
  const stale: WorkspaceInstance = {
    ...instanceFor(wsA, 'draft'),
    selectedChatGpt: { browserPageId: 'page-old', url: 'https://chatgpt.com/c/old' },
    selectedAgentSessionId: 'session-old'
  }
  const host = mockHost({
    capabilities,
    requests: {
      'bridge.workspace.context': () => ({ workspaceId: wsA, context: context(wsA, 'Workspace A') }),
      'bridge.migration.status': () => migration,
      'bridge.instance.get': () => ({ workspaceId: wsA, instance: stale }),
      'bridge.instance.update': ({ patch }: { workspaceId: string; patch: InstanceUpdatePatch }) => {
        updateCalls.push(patch)
        return { workspaceId: wsA, instance: patchInstance(stale, patch) }
      },
      'bridge.scope.targets': (): ScopeResult => scopeFor(wsA, 'page-new', 'session-new'),
      'bridge.agent.installed': installedStub
    }
  })
  const view = await mount(panel, { host })
  await view.settled()
  const tree = JSON.stringify(view.tree())
  assert.ok(tree.includes('原目标对话已失效，请重新选择'))
  assert.ok(tree.includes('已选来源 Agent 已失效，请重新选择'))
  const oldPage = view.find({ text: /page-old/ })
  const oldSession = view.find({ text: /session-old/ })
  assert.ok(oldPage === null || oldPage.type === 'Collapsible')
  assert.ok(oldSession === null || oldSession.type === 'Collapsible')
  assert.equal(
    updateCalls.some((patch) => patch.selectedChatGpt !== undefined || patch.selectedAgentSessionId !== undefined),
    false
  )
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('collect flow: read reply, recognize files, authorize outside file, preview and backfill with attachments', async () => {
  const store: Record<string, WorkspaceInstance> = {
    [wsA]: {
      ...instanceFor(wsA, 'prompt'),
      mode: 'collect',
      selectedChatGpt: { browserPageId: 'page-a-1', url: 'https://chatgpt.com/c/page-a-1' },
      selectedAgentSessionId: 'session-a-1'
    }
  }
  const reportPath = 'E:\\project\\a\\report.md'
  const outsidePath = 'E:\\project\\outside.txt'
  const candidates: FileCandidate[] = [
    {
      path: reportPath,
      realPath: reportPath,
      name: 'report.md',
      exists: true,
      kind: 'markdown',
      ext: '.md',
      size: 100,
      mtimeMs: 1000,
      isDirectory: false,
      isRegularFile: true,
      symlink: false,
      previewable: true,
      uploadable: true,
      outsideWorkspace: false,
      requiresConfirmation: false,
      source: 'markdown-link'
    },
    {
      path: outsidePath,
      realPath: outsidePath,
      name: 'outside.txt',
      exists: true,
      kind: 'text',
      ext: '.txt',
      size: 50,
      mtimeMs: 1000,
      isDirectory: false,
      isRegularFile: true,
      symlink: false,
      previewable: true,
      uploadable: true,
      outsideWorkspace: true,
      requiresConfirmation: true,
      source: 'windows-path'
    }
  ]
  const attachmentFor = (candidate: FileCandidate, confirmed: boolean): SelectedAttachment => ({
    path: candidate.path,
    realPath: candidate.realPath!,
    name: candidate.name,
    size: candidate.size ?? 0,
    mtimeMs: candidate.mtimeMs ?? 0,
    outsideWorkspace: candidate.outsideWorkspace,
    confirmedOutside: confirmed,
    fileType: candidate.kind === 'markdown' ? 'markdown' : 'text',
    addedAt: 1
  })
  const readCalls: unknown[] = []
  const extractCalls: Array<{ workspaceId: string; text: string }> = []
  const authorizeCalls: Array<{ path: string; confirmOutside?: boolean }> = []
  const previewCalls: string[] = []
  const backfillCalls: Array<Record<string, unknown>> = []
  const host = mockHost({
    capabilities,
    requests: {
      'bridge.workspace.context': () => ({ workspaceId: wsA, context: context(wsA, 'Workspace A') }),
      'bridge.migration.status': () => migration,
      'bridge.instance.get': () => ({ workspaceId: wsA, instance: store[wsA] }),
      'bridge.instance.update': ({ workspaceId, patch }: { workspaceId: string; patch: InstanceUpdatePatch }) => {
        store[workspaceId] = patchInstance(store[workspaceId], patch)
        return { workspaceId, instance: store[workspaceId] }
      },
      'bridge.scope.targets': (): ScopeResult => scopeFor(wsA, 'page-a-1', 'session-a-1'),
      'bridge.agent.installed': installedStub,
      'bridge.agent.read': (input: unknown): AgentReadResult => {
        readCalls.push(input)
        return {
          ok: true,
          workspaceId: wsA,
          agentSessionId: 'session-a-1',
          state: 'done',
          agentState: 'done',
          entryCount: 2,
          messages: [
            {
              entryIndex: 1,
              text: '报告：[报告](<E:/project/a/report.md>)\n外部："E:\\project\\outside.txt"',
              charCount: 60,
              preview: '报告...'
            }
          ]
        }
      },
      'bridge.files.extract': (input: { workspaceId: string; text: string }) => {
        extractCalls.push(input)
        return { ok: true, workspaceId: wsA, candidates, durationMs: 1 }
      },
      'bridge.files.authorize': (input: { path: string; confirmOutside?: boolean }): FileAuthorizeResult => {
        authorizeCalls.push({ path: input.path, confirmOutside: input.confirmOutside })
        const candidate = candidates.find((item) => item.path === input.path)
        if (!candidate) return { status: 'error', code: 'file_not_found', message: 'missing' }
        if (candidate.outsideWorkspace && input.confirmOutside !== true) {
          return { status: 'confirmation_required', candidate, message: '目录外需要明确授权' }
        }
        return { status: 'ok', candidate, attachment: attachmentFor(candidate, candidate.outsideWorkspace) }
      },
      'bridge.files.preview': (input: { path: string }): FilePreviewResult => {
        previewCalls.push(input.path)
        const candidate = candidates.find((item) => item.realPath === input.path) ?? candidates[0]
        return { status: 'ok', file: candidate, previewKind: 'markdown', content: '# Report Preview', truncated: false }
      },
      'bridge.browser.backfill': (input: Record<string, unknown>): BackfillResult => {
        backfillCalls.push(input)
        const updated = patchInstance(store[wsA], {
          lastBackfill: {
            completedAt: 1,
            status: 'success',
            bodyStatus: 'filled',
            bodyVerified: true,
            attachments: [
              { path: reportPath, name: 'report.md', size: 100, status: 'uploaded' },
              { path: outsidePath, name: 'outside.txt', size: 50, status: 'uploaded' }
            ],
            interrupted: false,
            message: '交接正文与 2 个附件均已回填并验证'
          }
        })
        store[wsA] = updated
        const attachments = (input.attachments as SelectedAttachment[]) ?? []
        return {
          ok: true,
          workspaceId: wsA,
          status: 'success',
          target: input.target as { browserPageId: string; url: string },
          body: { status: 'filled', verified: true },
          attachments: attachments.map((item) => ({ path: item.path, name: item.name, size: item.size, status: 'uploaded' as const })),
          interrupted: false,
          message: '交接正文与 2 个附件均已回填并验证出现在 ChatGPT 输入区域；未点击发送按钮。',
          instance: updated,
          durationMs: 1
        }
      }
    }
  })
  const view = await mount(panel, { host })
  await view.settled()
  assert.ok(JSON.stringify(view.tree()).includes('获取回复及文件'))
  await view.press({ text: '获取回复及文件' })
  await view.settled()
  assert.equal(readCalls.length, 1)
  assert.ok(extractCalls.length >= 1)
  assert.ok(store[wsA].replyDraft.includes('report.md'))
  const treeAfterRead = JSON.stringify(view.tree())
  assert.ok(treeAfterRead.includes('report.md'))
  assert.ok(treeAfterRead.includes('outside.txt'))

  await view.toggle({ label: 'report.md' })
  await view.settled()
  assert.equal(store[wsA].attachments.length, 1)
  assert.equal(store[wsA].attachments[0].name, 'report.md')

  const previewButtons = view.findAll({ text: '预览' })
  assert.ok(previewButtons.length > 0)
  await view.press(previewButtons[0])
  await view.settled()
  assert.ok(previewCalls.length >= 1)
  assert.ok(JSON.stringify(view.tree()).includes('# Report Preview'))

  await view.toggle({ label: 'outside.txt' })
  await view.settled()
  assert.ok(JSON.stringify(view.tree()).includes('以下文件位于工作区外'))
  await view.press({ text: '确认添加' })
  await view.settled()
  assert.equal(authorizeCalls.some((call) => call.path === outsidePath && call.confirmOutside === true), true)
  assert.equal(store[wsA].attachments.length, 2)

  await view.press({ text: '回填到 GPT（2 个附件）' })
  await view.settled()
  assert.equal(view.find({ text: /确认回填/ }), null)
  assert.equal(backfillCalls.length, 1)
  assert.equal(backfillCalls[0].workspaceId, wsA)
  assert.equal((backfillCalls[0].attachments as SelectedAttachment[]).length, 2)
  assert.equal((backfillCalls[0].target as { browserPageId: string }).browserPageId, 'page-a-1')
  assert.ok(String(backfillCalls[0].text).includes('report.md'))
  assert.ok(JSON.stringify(view.tree()).includes('回填成功'))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('agent.status.changed only updates concise status without queries or overwriting user reply/files', async () => {
  const store: Record<string, WorkspaceInstance> = {
    [wsA]: {
      ...instanceFor(wsA, 'prompt'),
      mode: 'collect',
      selectedChatGpt: { browserPageId: 'page-a-1', url: 'https://chatgpt.com/c/page-a-1' },
      selectedAgentSessionId: 'session-a-1',
      replyDraft: '用户正在编辑的回复'
    }
  }
  const scopeCalls: unknown[] = []
  const statusCalls: unknown[] = []
  const readCalls: unknown[] = []
  const extractCalls: unknown[] = []
  const scope = scopeFor(wsA, 'page-a-1', 'session-a-1')
  if (scope.mapping) scope.mapping.cliInstanceId = 'instance-a'
  const host = mockHost({
    capabilities,
    requests: {
      'bridge.workspace.context': () => ({ workspaceId: wsA, context: context(wsA, 'Workspace A') }),
      'bridge.migration.status': () => migration,
      'bridge.instance.get': () => ({ workspaceId: wsA, instance: store[wsA] }),
      'bridge.instance.update': ({ workspaceId, patch }: { workspaceId: string; patch: InstanceUpdatePatch }) => {
        store[workspaceId] = patchInstance(store[workspaceId], patch)
        return { workspaceId, instance: store[workspaceId] }
      },
      'bridge.scope.targets': (input: unknown): ScopeResult => {
        scopeCalls.push(input)
        return scope
      },
      'bridge.agent.installed': installedStub,
      'bridge.agent.status': (input: unknown): AgentStatusResult => {
        statusCalls.push(input)
        return {
          ok: true,
          workspaceId: wsA,
          agentSessionId: 'session-a-1',
          agentState: 'done',
          completion: { kind: 'done_success', label: '已完成（成功）', outcome: 'success', message: '成功' }
        }
      },
      'bridge.agent.read': (input: unknown): AgentReadResult => {
        readCalls.push(input)
        return {
          ok: true,
          workspaceId: wsA,
          agentSessionId: 'session-a-1',
          state: 'done',
          agentState: 'done',
          entryCount: 1,
          messages: [{ entryIndex: 0, text: '自动回复不应覆盖', charCount: 8, preview: '自动回复不应覆盖' }]
        }
      },
      'bridge.files.extract': (input: unknown) => {
        extractCalls.push(input)
        return { ok: true, workspaceId: wsA, candidates: [], durationMs: 1 }
      }
    }
  })
  const view = await mount(panel, { host })
  await view.settled()
  assert.equal(scopeCalls.length, 1)
  const baseEvent = {
    workspaceId: wsA,
    workspaceListId: 'identity:wt2:local:instance-a',
    paneKey: 'structured-agent-session-session-a-1:pane-test',
    sessionId: 'provider-session',
    state: 'working' as const,
    receivedAt: 1,
    mainAgent: { state: 'working' as const, stateStartedAt: 1 }
  }
  await view.emit('agent.status.changed', baseEvent)
  await view.settled()
  assert.ok(JSON.stringify(view.tree()).includes('执行中'))
  assert.equal(scopeCalls.length, 1)
  assert.equal(statusCalls.length, 0)
  assert.equal(readCalls.length, 0)
  assert.equal(extractCalls.length, 0)
  // 同一状态重复通知不触发额外查询或状态变化
  const treeAfterWorking = JSON.stringify(view.tree())
  await view.emit('agent.status.changed', baseEvent)
  await view.settled()
  assert.equal(JSON.stringify(view.tree()), treeAfterWorking)
  assert.equal(scopeCalls.length, 1)
  // 完成后只更新状态，不自动读取回复或覆盖用户编辑内容
  await view.emit('agent.status.changed', {
    ...baseEvent,
    state: 'done' as const,
    mainAgent: { state: 'done' as const, outcome: 'failure' as const, stateStartedAt: 1 }
  })
  await view.settled()
  const doneTree = JSON.stringify(view.tree())
  assert.ok(doneTree.includes('失败'))
  assert.equal(scopeCalls.length, 1)
  assert.equal(statusCalls.length, 0)
  assert.equal(readCalls.length, 0)
  assert.equal(extractCalls.length, 0)
  assert.equal(store[wsA].replyDraft, '用户正在编辑的回复')
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('discards an old workspace scope response after switching workspaces', async () => {
  let scopeACalls = 0
  let resolveA: ((value: ScopeResult) => void) | undefined
  const pendingA = new Promise<ScopeResult>((resolve) => {
    resolveA = resolve
  })
  const instanceA: WorkspaceInstance = { ...instanceFor(wsA, ''), replyDraft: 'A prompt draft' }
  const instanceB: WorkspaceInstance = {
    ...instanceFor(wsB, ''),
    replyDraft: 'B prompt draft',
    selectedChatGpt: { browserPageId: 'page-b-1', url: 'https://chatgpt.com/c/page-b-1' },
    selectedAgentSessionId: 'session-b-1'
  }
  const host = mockHost({
    capabilities,
    requests: {
      'bridge.workspace.context': () => ({ workspaceId: wsA, context: context(wsA, 'Workspace A') }),
      'bridge.migration.status': () => migration,
      'bridge.instance.get': ({ workspaceId }: { workspaceId: string }) => ({
        workspaceId,
        instance: workspaceId === wsA ? instanceA : instanceB
      }),
      'bridge.scope.targets': ({ workspaceId }: { workspaceId: string }): ScopeResult | Promise<ScopeResult> => {
        if (workspaceId !== wsA) return scopeFor(wsB, 'page-b-1', 'session-b-1')
        scopeACalls++
        return scopeACalls === 1 ? scopeFor(wsA, 'page-a-1', 'session-a-1') : pendingA
      },
      'bridge.agent.installed': installedStub
    }
  })
  const view = await mount(panel, { host })
  await view.settled()
  assert.ok(JSON.stringify(view.tree()).includes('A prompt draft'))
  panel.__test.refreshTargets()
  panel.__test.applyContext(context(wsB, 'Workspace B'))
  resolveA?.(scopeFor(wsA, 'page-a-late', 'session-a-late'))
  await view.settled()
  const tree = JSON.stringify(view.tree())
  assert.ok(tree.includes('Workspace B'))
  assert.ok(tree.includes('B prompt draft'))
  assert.equal(tree.includes('A prompt draft'), false)
  assert.equal(tree.includes('page-a-late'), false)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('workspace.changed with incomplete panel context uses worker authoritative workspaceId', async () => {
  const instanceA: WorkspaceInstance = { ...instanceFor(wsA, ''), replyDraft: 'A workspace draft' }
  const instanceB: WorkspaceInstance = {
    ...instanceFor(wsB, ''),
    replyDraft: 'B workspace draft',
    mode: 'collect',
    selectedChatGpt: { browserPageId: 'page-b-1', url: 'https://chatgpt.com/c/page-b-1' },
    selectedAgentSessionId: 'session-b-1'
  }
  let activeWorkspaceId = wsA
  const contextCalls: unknown[] = []
  const host = mockHost({
    capabilities,
    requests: {
      'bridge.workspace.context': () => {
        contextCalls.push(activeWorkspaceId)
        return activeWorkspaceId === wsA
          ? { workspaceId: wsA, context: context(wsA, 'Workspace A') }
          : { workspaceId: wsB, context: context(wsB, 'Workspace B') }
      },
      'bridge.migration.status': () => migration,
      'bridge.instance.get': ({ workspaceId }: { workspaceId: string }) => ({
        workspaceId,
        instance: workspaceId === wsA ? instanceA : instanceB
      }),
      'bridge.scope.targets': ({ workspaceId }: { workspaceId: string }): ScopeResult =>
        scopeFor(workspaceId, workspaceId === wsA ? 'page-a-1' : 'page-b-1', workspaceId === wsA ? 'session-a-1' : 'session-b-1'),
      'bridge.agent.installed': installedStub
    }
  })
  const view = await mount(panel, { host })
  await view.settled()
  assert.ok(JSON.stringify(view.tree()).includes('A workspace draft'))
  activeWorkspaceId = wsB
  // 模拟 Panel Frame 事件缺少 workspaceId：必须重新向 Worker 读取权威上下文
  await view.emit('workspace.changed', {
    context: { branch: 'feature', displayName: 'Workspace B', terminals: [] }
  })
  await view.settled()
  assert.ok(contextCalls.length >= 2)
  const tree = JSON.stringify(view.tree())
  assert.ok(tree.includes('Workspace B'))
  assert.ok(tree.includes('B workspace draft'))
  assert.equal(tree.includes('A workspace draft'), false)
  assert.equal(tree.includes('无法获取工作区唯一标识'), false)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('manual reply edit re-extracts explicit files while preserving manual files, selections, and no uploads', async () => {
  const reportPath = 'E:\\project\\a\\report.md'
  const notesPath = 'E:\\project\\a\\notes.txt'
  const manualPath = 'E:\\project\\a\\manual.zip'
  const mkCandidate = (path: string, name: string, overrides: Partial<FileCandidate> = {}): FileCandidate => ({
    path,
    realPath: path,
    name,
    exists: true,
    kind: 'markdown',
    ext: '.md',
    size: 100,
    mtimeMs: 1000,
    isDirectory: false,
    isRegularFile: true,
    symlink: false,
    previewable: true,
    uploadable: true,
    outsideWorkspace: false,
    requiresConfirmation: false,
    source: 'markdown-link',
    ...overrides
  })
  const reportCandidate = mkCandidate(reportPath, 'report.md', { label: '完整报告' })
  const notesCandidate = mkCandidate(notesPath, 'notes.txt', { kind: 'text', ext: '.txt', source: 'windows-path' })
  const manualCandidate = mkCandidate(manualPath, 'manual.zip', {
    kind: 'archive',
    ext: '.zip',
    previewable: false,
    source: 'manual'
  })
  const store: Record<string, WorkspaceInstance> = {
    [wsA]: {
      ...instanceFor(wsA, ''),
      mode: 'collect',
      selectedChatGpt: { browserPageId: 'page-a-1', url: 'https://chatgpt.com/c/page-a-1' },
      selectedAgentSessionId: 'session-a-1',
      attachments: [
        {
          path: reportPath,
          realPath: reportPath,
          name: 'report.md',
          size: 100,
          mtimeMs: 1000,
          outsideWorkspace: false,
          confirmedOutside: false,
          fileType: 'markdown',
          addedAt: 1
        }
      ]
    }
  }
  const extractCalls: Array<{ text: string }> = []
  const scanCalls: unknown[] = []
  const uploadCalls: unknown[] = []
  const authorizeCalls: string[] = []
  const host = mockHost({
    capabilities,
    requests: {
      'bridge.workspace.context': () => ({ workspaceId: wsA, context: context(wsA, 'Workspace A') }),
      'bridge.migration.status': () => migration,
      'bridge.instance.get': () => ({ workspaceId: wsA, instance: store[wsA] }),
      'bridge.instance.update': ({ workspaceId, patch }: { workspaceId: string; patch: InstanceUpdatePatch }) => {
        store[workspaceId] = patchInstance(store[workspaceId], patch)
        return { workspaceId, instance: store[workspaceId] }
      },
      'bridge.scope.targets': (): ScopeResult => scopeFor(wsA, 'page-a-1', 'session-a-1'),
      'bridge.agent.installed': installedStub,
      'bridge.files.extract': (input: { text: string }) => {
        extractCalls.push(input)
        return {
          ok: true,
          workspaceId: wsA,
          candidates: input.text.includes('notes') ? [reportCandidate, notesCandidate] : [reportCandidate],
          durationMs: 1
        }
      },
      'bridge.files.authorize': (input: { path: string }) => {
        authorizeCalls.push(input.path)
        return {
          status: 'ok' as const,
          candidate: manualCandidate,
          attachment: {
            path: manualCandidate.path,
            realPath: manualCandidate.realPath!,
            name: manualCandidate.name,
            size: manualCandidate.size ?? 0,
            mtimeMs: manualCandidate.mtimeMs ?? 0,
            outsideWorkspace: false,
            confirmedOutside: false,
            fileType: 'archive' as const,
            addedAt: 1
          }
        }
      },
      'bridge.files.scan': (input: unknown) => {
        scanCalls.push(input)
        return { ok: true, workspaceId: wsA, files: [], skipped: [], durationMs: 1 }
      },
      'bridge.browser.backfill': (input: unknown) => {
        uploadCalls.push(input)
        return { ok: true, workspaceId: wsA, status: 'success', target: { browserPageId: '', url: '' }, body: { status: 'filled', verified: true }, attachments: [], interrupted: false, message: 'ok', instance: store[wsA], durationMs: 1 } as BackfillResult
      }
    }
  })
  const view = await mount(panel, { host })
  await view.settled()
  const restoredTree = JSON.stringify(view.tree())
  assert.ok(restoredTree.includes('report.md'))
  assert.ok(restoredTree.includes('全选（共 1 个文件）'))
  await view.type({ label: '回复内容' }, '报告位于 E:\\project\\a\\report.md')
  await view.settled()
  await new Promise((resolve) => setTimeout(resolve, 700))
  await view.settled()
  assert.equal(extractCalls.length, 1)
  assert.ok(extractCalls[0].text.includes('report.md'))
  const afterPaste = JSON.stringify(view.tree())
  assert.ok(afterPaste.includes('完整报告'))
  assert.equal(scanCalls.length, 0)
  assert.equal(uploadCalls.length, 0)
  // 原有已选附件状态保留（report.md 仍勾选）
  assert.equal(store[wsA].attachments.length, 1)

  // 手动添加文件
  await view.press({ text: '＋ 添加文件' })
  await view.settled()
  await view.type({ label: '文件路径' }, manualPath)
  await view.press({ text: '添加' })
  await view.settled()
  assert.equal(authorizeCalls.length, 1)
  assert.equal(store[wsA].attachments.length, 2)
  assert.ok(JSON.stringify(view.tree()).includes('manual.zip'))

  // 手动修改正文后重新识别：保留手动添加文件和已有勾选，不触发扫描/上传
  await view.type({ label: '回复内容' }, '\\n另见 notes.txt', { replace: false })
  await view.settled()
  await new Promise((resolve) => setTimeout(resolve, 700))
  await view.settled()
  assert.ok(extractCalls.length >= 2)
  const afterEdit = JSON.stringify(view.tree())
  assert.ok(afterEdit.includes('manual.zip'))
  assert.ok(afterEdit.includes('完整报告'))
  assert.equal(store[wsA].attachments.length, 2)
  assert.equal(scanCalls.length, 0)
  assert.equal(uploadCalls.length, 0)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('file list select-all, partial state, outside confirmation, missing/zip/pdf display and no uploads', async () => {
  const zipPath = 'E:\\project\\a\\review.zip'
  const pdfPath = 'E:\\project\\a\\report.pdf'
  const missingPath = 'E:\\project\\a\\missing.zip'
  const outsidePath = 'E:\\project\\outside\\bundle.zip'
  const base = {
    exists: true,
    size: 2048,
    mtimeMs: 1000,
    isDirectory: false,
    isRegularFile: true,
    symlink: false,
    outsideWorkspace: false,
    requiresConfirmation: false,
    source: 'markdown-link'
  }
  const candidates: FileCandidate[] = [
    {
      ...base,
      path: zipPath,
      realPath: zipPath,
      name: 'review.zip',
      kind: 'archive',
      ext: '.zip',
      previewable: false,
      uploadable: true,
      label: '评审包'
    },
    {
      ...base,
      path: pdfPath,
      realPath: pdfPath,
      name: 'report.pdf',
      kind: 'pdf',
      ext: '.pdf',
      previewable: false,
      uploadable: true,
      label: 'PDF报告'
    },
    {
      ...base,
      path: missingPath,
      realPath: null,
      name: 'missing.zip',
      kind: 'missing',
      ext: '.zip',
      exists: false,
      size: null,
      mtimeMs: null,
      isRegularFile: false,
      previewable: false,
      uploadable: false,
      reason: 'file_not_found',
      source: 'markdown-link'
    },
    {
      ...base,
      path: outsidePath,
      realPath: outsidePath,
      name: 'bundle.zip',
      kind: 'archive',
      ext: '.zip',
      previewable: false,
      uploadable: true,
      outsideWorkspace: true,
      requiresConfirmation: true,
      label: '外部包'
    }
  ]
  const store: Record<string, WorkspaceInstance> = {
    [wsA]: {
      ...instanceFor(wsA, ''),
      mode: 'collect',
      selectedChatGpt: { browserPageId: 'page-a-1', url: 'https://chatgpt.com/c/page-a-1' },
      selectedAgentSessionId: 'session-a-1'
    }
  }
  const uploadCalls: unknown[] = []
  const scanCalls: unknown[] = []
  const authorizeCalls: Array<{ path: string; confirmOutside?: boolean }> = []
  const host = mockHost({
    capabilities,
    requests: {
      'bridge.workspace.context': () => ({ workspaceId: wsA, context: context(wsA, 'Workspace A') }),
      'bridge.migration.status': () => migration,
      'bridge.instance.get': () => ({ workspaceId: wsA, instance: store[wsA] }),
      'bridge.instance.update': ({ workspaceId, patch }: { workspaceId: string; patch: InstanceUpdatePatch }) => {
        store[workspaceId] = patchInstance(store[workspaceId], patch)
        return { workspaceId, instance: store[workspaceId] }
      },
      'bridge.scope.targets': (): ScopeResult => scopeFor(wsA, 'page-a-1', 'session-a-1'),
      'bridge.agent.installed': installedStub,
      'bridge.agent.read': (): AgentReadResult => ({
        ok: true,
        workspaceId: wsA,
        agentSessionId: 'session-a-1',
        state: 'done',
        agentState: 'done',
        entryCount: 1,
        messages: [{ entryIndex: 0, text: '交付文件见回复链接', charCount: 9, preview: '交付文件' }]
      }),
      'bridge.files.extract': () => ({ ok: true, workspaceId: wsA, candidates, durationMs: 1 }),
      'bridge.files.authorize': (input: { path: string; confirmOutside?: boolean }) => {
        authorizeCalls.push({ path: input.path, confirmOutside: input.confirmOutside })
        const candidate = candidates.find((item) => item.path === input.path)!
        if (!candidate.exists) return { status: 'error' as const, code: 'file_not_found', message: 'missing', candidate }
        if (candidate.outsideWorkspace && input.confirmOutside !== true) {
          return { status: 'confirmation_required' as const, candidate, message: '目录外需要明确授权' }
        }
        return {
          status: 'ok' as const,
          candidate,
          attachment: {
            path: candidate.path,
            realPath: candidate.realPath!,
            name: candidate.name,
            size: candidate.size ?? 0,
            mtimeMs: candidate.mtimeMs ?? 0,
            outsideWorkspace: candidate.outsideWorkspace,
            confirmedOutside: candidate.outsideWorkspace,
            fileType: candidate.kind === 'archive' ? 'archive' : 'pdf',
            addedAt: 1
          } as SelectedAttachment
        }
      },
      'bridge.files.scan': (input: unknown) => {
        scanCalls.push(input)
        return { ok: true, workspaceId: wsA, files: [], skipped: [], durationMs: 1 }
      },
      'bridge.browser.backfill': (input: unknown) => {
        uploadCalls.push(input)
        return { ok: true, workspaceId: wsA, status: 'success', target: { browserPageId: '', url: '' }, body: { status: 'filled', verified: true }, attachments: [], interrupted: false, message: 'ok', instance: store[wsA], durationMs: 1 } as BackfillResult
      }
    }
  })
  const view = await mount(panel, { host })
  await view.settled()
  await view.press({ text: '获取回复及文件' })
  await view.settled()
  const treeAfterFetch = JSON.stringify(view.tree())
  assert.ok(treeAfterFetch.includes('评审包'))
  assert.ok(treeAfterFetch.includes('PDF报告'))
  assert.ok(treeAfterFetch.includes('外部包'))
  assert.ok(treeAfterFetch.includes('文件不存在或无法访问'))
  assert.ok(treeAfterFetch.includes('全选（共 4 个文件）'))
  assert.equal(store[wsA].attachments.length, 0)
  assert.equal(scanCalls.length, 0)
  assert.equal(uploadCalls.length, 0)

  await view.toggle({ label: '全选（共 4 个文件）' })
  await view.settled()
  assert.ok(JSON.stringify(view.tree()).includes('以下文件位于工作区外'))
  assert.equal(store[wsA].attachments.length, 2)
  assert.equal(authorizeCalls.some((call) => call.path === missingPath), false)
  await view.press({ text: '确认添加' })
  await view.settled()
  assert.equal(store[wsA].attachments.length, 3)

  await view.toggle({ label: '评审包' })
  await view.settled()
  assert.equal(store[wsA].attachments.length, 2)
  assert.ok(JSON.stringify(view.tree()).includes('已选 2 / 3 个'))

  await view.toggle({ label: '全选（共 4 个文件）' })
  await view.settled()
  assert.equal(store[wsA].attachments.length, 3)
  await view.toggle({ label: '全选（共 4 个文件）' })
  await view.settled()
  assert.equal(store[wsA].attachments.length, 0)
  assert.equal(uploadCalls.length, 0)
  assert.equal(scanCalls.length, 0)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('transient workspace context read failure keeps existing instance and does not offer creation', async () => {
  const store: Record<string, WorkspaceInstance> = {
    [wsA]: {
      ...instanceFor(wsA, 'keep my prompt'),
      mode: 'collect',
      replyDraft: 'keep my draft',
      selectedChatGpt: { browserPageId: 'page-a-1', url: 'https://chatgpt.com/c/page-a-1' },
      selectedAgentSessionId: 'session-a-1'
    }
  }
  let failContext = false
  const host = mockHost({
    capabilities,
    requests: {
      'bridge.workspace.context': () => {
        if (failContext) throw new Error('temporary read failure')
        return { workspaceId: wsA, context: context(wsA, 'Workspace A') }
      },
      'bridge.migration.status': () => migration,
      'bridge.instance.get': () => ({ workspaceId: wsA, instance: store[wsA] }),
      'bridge.scope.targets': (): ScopeResult => scopeFor(wsA, 'page-a-1', 'session-a-1'),
      'bridge.agent.installed': installedStub
    }
  })
  const view = await mount(panel, { host })
  await view.settled()
  assert.ok(JSON.stringify(view.tree()).includes('keep my draft'))
  failContext = true
  await view.emit('workspace.changed', { context: { branch: 'main', displayName: 'Workspace A', terminals: [] } })
  await view.settled()
  const tree = JSON.stringify(view.tree())
  assert.ok(tree.includes('keep my draft'))
  assert.equal(tree.includes('创建实例'), false)
  assert.ok(tree.includes('工作区信息更新失败'))
  assert.equal(store[wsA].promptDraft, 'keep my prompt')
  assert.equal(store[wsA].replyDraft, 'keep my draft')
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('shows single handoff page without mode tabs and keeps workspace content across status events/switch', async () => {
  const store: Record<string, WorkspaceInstance> = {
    [wsA]: {
      ...instanceFor(wsA, 'prompt A'),
      mode: 'dispatch',
      selectedChatGpt: { browserPageId: 'page-a-1', url: 'https://chatgpt.com/c/page-a-1' },
      selectedAgentSessionId: 'session-a-1'
    },
    [wsB]: {
      ...instanceFor(wsB, 'prompt B'),
      mode: 'dispatch',
      selectedChatGpt: { browserPageId: 'page-b-1', url: 'https://chatgpt.com/c/page-b-1' },
      selectedAgentSessionId: 'session-b-1'
    }
  }
  let activeWorkspace = wsA
  const host = mockHost({
    capabilities,
    requests: {
      'bridge.workspace.context': () => ({
        workspaceId: activeWorkspace,
        context: context(activeWorkspace, activeWorkspace === wsA ? 'Workspace A' : 'Workspace B')
      }),
      'bridge.migration.status': () => migration,
      'bridge.instance.get': ({ workspaceId }: { workspaceId: string }) => ({
        workspaceId,
        instance: store[workspaceId]
      }),
      'bridge.instance.update': ({ workspaceId, patch }: { workspaceId: string; patch: InstanceUpdatePatch }) => {
        store[workspaceId] = patchInstance(store[workspaceId], patch)
        return { workspaceId, instance: store[workspaceId] }
      },
      'bridge.scope.targets': ({ workspaceId }: { workspaceId: string }): ScopeResult =>
        scopeFor(workspaceId, workspaceId === wsA ? 'page-a-1' : 'page-b-1', workspaceId === wsA ? 'session-a-1' : 'session-b-1'),
      'bridge.agent.installed': installedStub
    }
  })
  const view = await mount(panel, { host })
  await view.settled()
  assert.ok(view.find({ text: '获取回复及文件' }))
  assert.equal(view.find({ label: '提示词' }), null)
  assert.equal(view.find({ label: '操作模式' }), null)
  const tree = JSON.stringify(view.tree())
  assert.equal(tree.includes('发送任务'), false)
  assert.equal(tree.includes('返回结果'), false)
  assert.equal(tree.includes('AI Bridge'), false)
  assert.ok(tree.includes('Workspace A'))
  // 后台 agent 状态事件不改变当前界面与草稿
  await view.emit('agent.status.changed', {
    workspaceId: wsA,
    workspaceListId: 'identity:wt2:local:instance-a',
    paneKey: 'structured-agent-session-session-a-1:pane-test',
    sessionId: 'provider-a',
    state: 'working',
    receivedAt: 1,
    mainAgent: { state: 'working', stateStartedAt: 1 }
  })
  await view.settled()
  assert.ok(view.find({ text: '获取回复及文件' }))
  // 切换工作区后展示新工作区名称，并保留原存储模式/提示词数据
  activeWorkspace = wsB
  await view.emit('workspace.changed', { context: { branch: '', displayName: 'Workspace B', terminals: [] } })
  await view.settled()
  assert.ok(view.find({ text: '获取回复及文件' }))
  const switchedTree = JSON.stringify(view.tree())
  assert.ok(switchedTree.includes('Workspace B'))
  assert.equal(switchedTree.includes('Workspace A'), false)
  assert.equal(store[wsB].mode, 'dispatch')
  assert.equal(store[wsB].promptDraft, 'prompt B')
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('handoff UI shows workspace header, three regions, native controls and on-demand diagnostics', async () => {
  const store: Record<string, WorkspaceInstance> = {
    [wsA]: {
      ...instanceFor(wsA, ''),
      mode: 'collect',
      replyDraft: '待回填正文',
      selectedChatGpt: { browserPageId: 'page-a-1', url: 'https://chatgpt.com/c/page-a-1' },
      selectedAgentSessionId: 'session-a-1'
    }
  }
  const scopeWithProject = (): ScopeResult => {
    const scope = scopeFor(wsA, 'page-a-1', 'session-a-1')
    return {
      ...scope,
      workspace: scope.workspace ? { ...scope.workspace, project: 'demo-project' } : scope.workspace
    }
  }
  const host = mockHost({
    capabilities,
    requests: {
      'bridge.workspace.context': () => ({ workspaceId: wsA, context: context(wsA, 'Workspace A') }),
      'bridge.migration.status': () => migration,
      'bridge.instance.get': () => ({ workspaceId: wsA, instance: store[wsA] }),
      'bridge.instance.update': ({ workspaceId, patch }: { workspaceId: string; patch: InstanceUpdatePatch }) => {
        store[workspaceId] = patchInstance(store[workspaceId], patch)
        return { workspaceId, instance: store[workspaceId] }
      },
      'bridge.scope.targets': (): ScopeResult => scopeWithProject(),
      'bridge.agent.installed': installedStub
    }
  })
  const view = await mount(panel, { host })
  await view.settled()
  const tree = JSON.stringify(view.tree())
  assert.ok(tree.includes('Workspace A'))
  assert.ok(tree.includes('demo-project'))
  assert.ok(tree.includes('获取'))
  assert.ok(tree.includes('内容编辑'))
  assert.ok(tree.includes('回填'))
  for (const legacy of ['AI Bridge', '当前工作区：', '操作模式', '发送任务', '返回结果', '历史回复', '上次回填记录', '诊断详情', '回复来源']) {
    assert.equal(tree.includes(legacy), false)
  }
  const agentSelect = view.find({ label: '来源 Agent' })
  assert.ok(agentSelect)
  assert.equal(agentSelect?.type, 'Select')
  assert.equal(agentSelect?.props.value, 'session-a-1')
  const gptSelect = view.find({ label: '目标 GPT 对话' })
  assert.ok(gptSelect)
  assert.equal(gptSelect?.type, 'Select')
  assert.equal(gptSelect?.props.value, 'page-a-1')
  assert.equal(view.find({ label: '刷新 Agent 列表' })?.props.variant, 'ghost')
  assert.equal(view.find({ label: '刷新 GPT 对话列表' })?.props.variant, 'ghost')
  assert.equal(view.find({ text: '获取回复及文件' })?.props.variant, 'outline')
  assert.equal(view.find({ text: '＋ 添加文件' })?.props.variant, 'ghost')
  const backfillButton = view.find({ text: /回填到 GPT（0 个附件）/ })
  assert.equal(backfillButton?.props.variant, 'solid')
  assert.equal(backfillButton?.props.tone, 'accent')
  // 顶部获取区与底部回填区固定，内容编辑区独立滚动
  const snapshot = JSON.stringify(view.tree())
  assert.ok(snapshot.includes('"height":"100%"'))
  assert.ok(snapshot.includes('"scroll":"y"') && snapshot.includes('"grow":true'))
  assert.ok(snapshot.includes('"shrink":false'))
  assert.equal(view.find({ text: /诊断详情/ }), null)
  assert.deepEqual(view.errors, [])
  await view.unmount()

  // 项目名与工作区名相同时不重复展示；异常时按需展示诊断详情
  const duplicateHost = mockHost({
    capabilities,
    requests: {
      'bridge.workspace.context': () => ({ workspaceId: wsA, context: context(wsA, 'Workspace A') }),
      'bridge.migration.status': () => migration,
      'bridge.instance.get': () => ({ workspaceId: wsA, instance: store[wsA] }),
      'bridge.scope.targets': (): ScopeResult => {
        const scope = scopeFor(wsA, 'page-a-1', 'session-a-1')
        return {
          ...scope,
          workspace: scope.workspace ? { ...scope.workspace, project: 'Workspace A' } : scope.workspace,
          mismatches: ['Host/CLI agent 映射不一致']
        }
      },
      'bridge.agent.installed': installedStub
    }
  })
  const duplicateView = await mount(panel, { host: duplicateHost })
  await duplicateView.settled()
  const nameNodes = duplicateView.findAll({ type: 'Text' }).filter((node) => node.text === 'Workspace A')
  assert.equal(nameNodes.length, 1)
  assert.ok(duplicateView.find({ text: /诊断详情/ }))
  assert.deepEqual(duplicateView.errors, [])
  await duplicateView.unmount()
})

test('read and backfill loading stay inside buttons and keep existing content', async () => {
  const store: Record<string, WorkspaceInstance> = {
    [wsA]: {
      ...instanceFor(wsA, ''),
      mode: 'collect',
      replyDraft: '保留的旧回复',
      selectedChatGpt: { browserPageId: 'page-a-1', url: 'https://chatgpt.com/c/page-a-1' },
      selectedAgentSessionId: 'session-a-1'
    }
  }
  let resolveRead: ((value: AgentReadResult) => void) | undefined
  const readPromise = new Promise<AgentReadResult>((resolve) => {
    resolveRead = resolve
  })
  let resolveBackfill: ((value: BackfillResult) => void) | undefined
  const backfillPromise = new Promise<BackfillResult>((resolve) => {
    resolveBackfill = resolve
  })
  const host = mockHost({
    capabilities,
    requests: {
      'bridge.workspace.context': () => ({ workspaceId: wsA, context: context(wsA, 'Workspace A') }),
      'bridge.migration.status': () => migration,
      'bridge.instance.get': () => ({ workspaceId: wsA, instance: store[wsA] }),
      'bridge.instance.update': ({ workspaceId, patch }: { workspaceId: string; patch: InstanceUpdatePatch }) => {
        store[workspaceId] = patchInstance(store[workspaceId], patch)
        return { workspaceId, instance: store[workspaceId] }
      },
      'bridge.scope.targets': (): ScopeResult => scopeFor(wsA, 'page-a-1', 'session-a-1'),
      'bridge.agent.installed': installedStub,
      'bridge.agent.read': () => readPromise,
      'bridge.files.extract': () => ({ ok: true, workspaceId: wsA, candidates: [], durationMs: 1 }),
      'bridge.browser.backfill': () => backfillPromise
    }
  })
  const view = await mount(panel, { host })
  await view.settled()
  const readPress = view.press({ text: '获取回复及文件' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  const readingTree = JSON.stringify(view.tree())
  assert.ok(readingTree.includes('保留的旧回复'))
  const readingButton = view.find({ text: '获取回复及文件' })
  assert.ok(readingButton)
  assert.equal(readingButton?.text, '获取回复及文件')
  assert.equal(readingButton?.props.icon, 'refresh')
  assert.equal(readingButton?.disabled, true)
  assert.equal(view.find({ type: 'Spinner' }), null)
  resolveRead?.({
    ok: true,
    workspaceId: wsA,
    agentSessionId: 'session-a-1',
    state: 'done',
    agentState: 'done',
    entryCount: 1,
    messages: [{ entryIndex: 0, text: '最新回复', charCount: 4, preview: '最新回复' }]
  })
  await readPress
  await view.settled()
  assert.equal(store[wsA].replyDraft, '最新回复')
  assert.equal(view.find({ text: '获取回复及文件' })?.props.icon, 'download')

  const backfillPress = view.press({ text: '回填到 GPT（0 个附件）' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  const backfillingTree = JSON.stringify(view.tree())
  assert.ok(backfillingTree.includes('最新回复'))
  const backfillingButton = view.find({ text: '回填到 GPT（0 个附件）' })
  assert.ok(backfillingButton)
  assert.equal(backfillingButton?.text, '回填到 GPT（0 个附件）')
  assert.equal(backfillingButton?.props.icon, 'refresh')
  assert.equal(backfillingButton?.disabled, true)
  assert.equal(view.find({ type: 'Spinner' }), null)
  resolveBackfill?.({
    ok: false,
    workspaceId: wsA,
    status: 'partial',
    target: { browserPageId: 'page-a-1', url: 'https://chatgpt.com/c/page-a-1' },
    body: { status: 'filled', verified: true },
    attachments: [],
    interrupted: false,
    message: '部分完成：正文已回填，附件未处理。',
    instance: store[wsA],
    durationMs: 1
  })
  await backfillPress
  await view.settled()
  assert.ok(JSON.stringify(view.tree()).includes('回填结果：部分成功'))
  assert.equal(store[wsA].replyDraft, '最新回复')
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('switching source Agent keeps draft and clearly shows reply source mismatch; new fetch updates source', async () => {
  const store: Record<string, WorkspaceInstance> = {
    [wsA]: {
      ...instanceFor(wsA, ''),
      mode: 'collect',
      selectedChatGpt: { browserPageId: 'page-a-1', url: 'https://chatgpt.com/c/page-a-1' },
      selectedAgentSessionId: 'session-a-1'
    }
  }
  const baseScope = scopeFor(wsA, 'page-a-1', 'session-a-1')
  const scope: ScopeResult = {
    ...baseScope,
    cliAgents: [
      ...(baseScope.cliAgents ?? []),
      {
        orcaSessionId: 'session-a-2',
        kind: 'chat',
        agent: 'codex',
        state: 'done',
        worktreeId: wsA,
        paneKey: 'structured-agent-session-session-a-2:pane-test-2',
        title: '第二会话'
      }
    ]
  }
  const host = mockHost({
    capabilities,
    requests: {
      'bridge.workspace.context': () => ({ workspaceId: wsA, context: context(wsA, 'Workspace A') }),
      'bridge.migration.status': () => migration,
      'bridge.instance.get': () => ({ workspaceId: wsA, instance: store[wsA] }),
      'bridge.instance.update': ({ workspaceId, patch }: { workspaceId: string; patch: InstanceUpdatePatch }) => {
        store[workspaceId] = patchInstance(store[workspaceId], patch)
        return { workspaceId, instance: store[workspaceId] }
      },
      'bridge.scope.targets': (): ScopeResult => scope,
      'bridge.agent.installed': installedStub,
      'bridge.agent.read': ({ agentSessionId }: { agentSessionId: string }): AgentReadResult => ({
        ok: true,
        workspaceId: wsA,
        agentSessionId,
        state: 'done',
        agentState: 'done',
        entryCount: 1,
        messages: [
          {
            entryIndex: 0,
            text: agentSessionId === 'session-a-1' ? '来自 Claude 的回复' : '来自 Codex 的回复',
            charCount: 10,
            preview: agentSessionId === 'session-a-1' ? '来自 Claude' : '来自 Codex'
          }
        ]
      }),
      'bridge.files.extract': () => ({ ok: true, workspaceId: wsA, candidates: [], durationMs: 1 })
    }
  })
  const view = await mount(panel, { host })
  await view.settled()
  await view.press({ text: '获取回复及文件' })
  await view.settled()
  assert.equal(store[wsA].replyDraft, '来自 Claude 的回复')
  assert.equal(JSON.stringify(view.tree()).includes('回复来源'), false)
  // 切换来源 Agent 不清空草稿，但明确提示回复来源不同
  await view.select({ label: '来源 Agent' }, 'session-a-2')
  await view.settled()
  assert.equal(store[wsA].replyDraft, '来自 Claude 的回复')
  const mismatchTree = JSON.stringify(view.tree())
  assert.ok(mismatchTree.includes('回复来源与当前 Agent 不同'))
  assert.ok(mismatchTree.includes('来自 Claude 的回复'))
  // 重新获取后来源更新为当前 Agent，正常情况下不显示回复来源
  await view.press({ text: '获取回复及文件' })
  await view.settled()
  assert.equal(store[wsA].replyDraft, '来自 Codex 的回复')
  const updatedTree = JSON.stringify(view.tree())
  assert.equal(updatedTree.includes('回复来源'), false)
  assert.equal(view.find({ text: /回复来源与当前 Agent 不同/ }), null)
  // 手动编辑不清空内容，也不展示常驻来源标记
  await view.type({ label: '回复内容' }, '（已核对）', { replace: false })
  await view.settled()
  assert.equal(JSON.stringify(view.tree()).includes('已手动编辑'), false)
  assert.equal(store[wsA].replyDraft, '来自 Codex 的回复（已核对）')
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('reply fetch uses only the latest reply and shows no history reply UI', async () => {
  const store: Record<string, WorkspaceInstance> = {
    [wsA]: {
      ...instanceFor(wsA, ''),
      mode: 'collect',
      selectedChatGpt: { browserPageId: 'page-a-1', url: 'https://chatgpt.com/c/page-a-1' },
      selectedAgentSessionId: 'session-a-1'
    }
  }
  const host = mockHost({
    capabilities,
    requests: {
      'bridge.workspace.context': () => ({ workspaceId: wsA, context: context(wsA, 'Workspace A') }),
      'bridge.migration.status': () => migration,
      'bridge.instance.get': () => ({ workspaceId: wsA, instance: store[wsA] }),
      'bridge.instance.update': ({ workspaceId, patch }: { workspaceId: string; patch: InstanceUpdatePatch }) => {
        store[workspaceId] = patchInstance(store[workspaceId], patch)
        return { workspaceId, instance: store[workspaceId] }
      },
      'bridge.scope.targets': (): ScopeResult => scopeFor(wsA, 'page-a-1', 'session-a-1'),
      'bridge.agent.installed': installedStub,
      'bridge.agent.read': (): AgentReadResult => ({
        ok: true,
        workspaceId: wsA,
        agentSessionId: 'session-a-1',
        state: 'done',
        agentState: 'done',
        entryCount: 2,
        messages: [
          { entryIndex: 1, text: '最新回复内容', charCount: 6, preview: '最新回复' },
          { entryIndex: 0, text: '旧回复内容', charCount: 5, preview: '旧回复' }
        ]
      }),
      'bridge.files.extract': () => ({ ok: true, workspaceId: wsA, candidates: [], durationMs: 1 })
    }
  })
  const view = await mount(panel, { host })
  await view.settled()
  await view.press({ text: '获取回复及文件' })
  await view.settled()
  assert.equal(store[wsA].replyDraft, '最新回复内容')
  const tree = JSON.stringify(view.tree())
  assert.ok(tree.includes('最新回复内容'))
  assert.equal(tree.includes('旧回复内容'), false)
  assert.equal(tree.includes('历史回复'), false)
  assert.equal(view.find({ label: '选择历史回复' }), null)
  // 仍可手动编辑回复内容
  await view.type({ label: '回复内容' }, '（手动补充）', { replace: false })
  await view.settled()
  assert.equal(store[wsA].replyDraft, '最新回复内容（手动补充）')
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('restored backfill results are not shown; fresh success hint disappears after reply changes', async () => {
  const store: Record<string, WorkspaceInstance> = {
    [wsA]: {
      ...instanceFor(wsA, ''),
      mode: 'collect',
      selectedChatGpt: { browserPageId: 'page-a-1', url: 'https://chatgpt.com/c/page-a-1' },
      selectedAgentSessionId: 'session-a-1',
      replyDraft: '当前待回填正文',
      lastBackfill: {
        completedAt: 1797320001000,
        status: 'success',
        bodyStatus: 'filled',
        bodyVerified: true,
        attachments: [],
        interrupted: false,
        message: '旧的交接正文已回填并验证'
      }
    }
  }
  const backfillCalls: unknown[] = []
  const host = mockHost({
    capabilities,
    requests: {
      'bridge.workspace.context': () => ({ workspaceId: wsA, context: context(wsA, 'Workspace A') }),
      'bridge.migration.status': () => migration,
      'bridge.instance.get': () => ({ workspaceId: wsA, instance: store[wsA] }),
      'bridge.instance.update': ({ workspaceId, patch }: { workspaceId: string; patch: InstanceUpdatePatch }) => {
        store[workspaceId] = patchInstance(store[workspaceId], patch)
        return { workspaceId, instance: store[workspaceId] }
      },
      'bridge.scope.targets': (): ScopeResult => scopeFor(wsA, 'page-a-1', 'session-a-1'),
      'bridge.agent.installed': installedStub,
      'bridge.browser.backfill': (input: Record<string, unknown>): BackfillResult => {
        backfillCalls.push(input)
        const updated = patchInstance(store[wsA], {
          lastBackfill: {
            completedAt: 1797320002000,
            status: 'success',
            bodyStatus: 'filled',
            bodyVerified: true,
            attachments: [],
            interrupted: false,
            message: '交接正文已回填并验证'
          }
        })
        store[wsA] = updated
        return {
          ok: true,
          workspaceId: wsA,
          status: 'success',
          target: input.target as { browserPageId: string; url: string },
          body: { status: 'filled', verified: true },
          attachments: [],
          interrupted: false,
          message: '交接正文已回填并验证',
          instance: updated,
          durationMs: 1
        }
      }
    }
  })
  const view = await mount(panel, { host })
  await view.settled()
  // 历史回填记录界面已移除，恢复实例时不展示旧结果
  assert.equal(view.find({ text: /上次回填记录/ }), null)
  assert.equal(view.find({ text: /回填成功/ }), null)
  assert.equal(JSON.stringify(view.tree()).includes('旧的交接正文已回填并验证'), false)
  // 本次主动回填显示简洁成功提示
  await view.press({ text: '回填到 GPT（0 个附件）' })
  await view.settled()
  assert.equal(backfillCalls.length, 1)
  const freshTree = JSON.stringify(view.tree())
  assert.ok(freshTree.includes('回填成功'))
  assert.ok(freshTree.includes('请在 ChatGPT 中手动发送'))
  // 修改正文后本次结果提示隐藏，仍不出现历史回填记录界面
  await view.type({ label: '回复内容' }, '（修改）', { replace: false })
  await view.settled()
  assert.equal(view.find({ text: /上次回填记录/ }), null)
  assert.equal(view.find({ text: /回填成功/ }), null)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('refreshing reply files replaces old auto attachments and keeps manual files and valid selections', async () => {
  const oldAutoPath = 'E:\\project\\a\\old-auto.md'
  const samePath = 'E:\\project\\a\\same.md'
  const newPath = 'E:\\project\\a\\new.md'
  const manualPath = 'E:\\project\\a\\manual.zip'
  const mkAttach = (path: string, name: string, source: 'manual' | 'auto', fileType: SelectedAttachment['fileType']): SelectedAttachment => ({
    path,
    realPath: path,
    name,
    size: 100,
    mtimeMs: 1000,
    outsideWorkspace: false,
    confirmedOutside: false,
    fileType,
    addedAt: 1,
    source
  })
  const mkCandidate = (path: string, name: string, label?: string): FileCandidate => ({
    path,
    realPath: path,
    name,
    exists: true,
    kind: 'markdown',
    ext: '.md',
    size: 100,
    mtimeMs: 1000,
    isDirectory: false,
    isRegularFile: true,
    symlink: false,
    previewable: true,
    uploadable: true,
    outsideWorkspace: false,
    requiresConfirmation: false,
    source: 'markdown-link',
    ...(label ? { label } : {})
  })
  const store: Record<string, WorkspaceInstance> = {
    [wsA]: {
      ...instanceFor(wsA, ''),
      mode: 'collect',
      selectedChatGpt: { browserPageId: 'page-a-1', url: 'https://chatgpt.com/c/page-a-1' },
      selectedAgentSessionId: 'session-a-1',
      attachments: [
        mkAttach(oldAutoPath, 'old-auto.md', 'auto', 'markdown'),
        mkAttach(samePath, 'same.md', 'auto', 'markdown'),
        mkAttach(manualPath, 'manual.zip', 'manual', 'archive')
      ]
    }
  }
  const uploadCalls: unknown[] = []
  const host = mockHost({
    capabilities,
    requests: {
      'bridge.workspace.context': () => ({ workspaceId: wsA, context: context(wsA, 'Workspace A') }),
      'bridge.migration.status': () => migration,
      'bridge.instance.get': () => ({ workspaceId: wsA, instance: store[wsA] }),
      'bridge.instance.update': ({ workspaceId, patch }: { workspaceId: string; patch: InstanceUpdatePatch }) => {
        store[workspaceId] = patchInstance(store[workspaceId], patch)
        return { workspaceId, instance: store[workspaceId] }
      },
      'bridge.scope.targets': (): ScopeResult => scopeFor(wsA, 'page-a-1', 'session-a-1'),
      'bridge.agent.installed': installedStub,
      'bridge.agent.read': (): AgentReadResult => ({
        ok: true,
        workspaceId: wsA,
        agentSessionId: 'session-a-1',
        state: 'done',
        agentState: 'done',
        entryCount: 1,
        messages: [{ entryIndex: 0, text: '新回复：same.md 与 new.md', charCount: 16, preview: '新回复' }]
      }),
      'bridge.files.extract': () => ({
        ok: true,
        workspaceId: wsA,
        candidates: [mkCandidate(samePath, 'same.md', '保留文件'), mkCandidate(newPath, 'new.md', '新文件')],
        durationMs: 1
      }),
      'bridge.browser.backfill': (input: unknown) => {
        uploadCalls.push(input)
        return {
          ok: true,
          workspaceId: wsA,
          status: 'success',
          target: { browserPageId: '', url: '' },
          body: { status: 'filled', verified: true },
          attachments: [],
          interrupted: false,
          message: 'ok',
          instance: store[wsA],
          durationMs: 1
        } as BackfillResult
      }
    }
  })
  const view = await mount(panel, { host })
  await view.settled()
  await view.press({ text: '获取回复及文件' })
  await view.settled()
  const names = store[wsA].attachments.map((item) => item.name).sort()
  assert.deepEqual(names, ['manual.zip', 'same.md'])
  assert.equal(store[wsA].attachments.find((item) => item.name === 'manual.zip')?.source, 'manual')
  assert.equal(store[wsA].attachments.find((item) => item.name === 'same.md')?.source, 'auto')
  assert.equal(store[wsA].attachments.some((item) => item.name === 'old-auto.md'), false)
  const tree = JSON.stringify(view.tree())
  assert.ok(tree.includes('新文件'))
  assert.ok(tree.includes('保留文件'))
  assert.ok(tree.includes('manual.zip'))
  assert.equal(view.find({ text: /old-auto\.md/ }), null)
  assert.equal(uploadCalls.length, 0)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('target refresh keeps valid selections/drafts while updating new Agent and GPT tabs; status events do not refresh lists', async () => {
  const manual = 'E:\\project\\a\\manual.zip'
  const store: Record<string, WorkspaceInstance> = {
    [wsA]: {
      ...instanceFor(wsA, ''),
      mode: 'collect',
      selectedChatGpt: { browserPageId: 'page-a-1', url: 'https://chatgpt.com/c/page-a-1' },
      selectedAgentSessionId: 'session-a-1',
      replyDraft: '保留回复草稿',
      attachments: [
        {
          path: manual,
          realPath: manual,
          name: 'manual.zip',
          size: 100,
          mtimeMs: 1000,
          outsideWorkspace: false,
          confirmedOutside: false,
          fileType: 'archive',
          addedAt: 1,
          source: 'manual'
        }
      ]
    }
  }
  let phase = 1
  const scopeCalls: Array<{ workspaceId?: string; light?: boolean }> = []
  const buildScope = (): ScopeResult => {
    const base = scopeFor(wsA, 'page-a-1', 'session-a-1')
    const extraAgents =
      phase >= 2
        ? [
            {
              orcaSessionId: 'session-a-2',
              kind: 'chat',
              agent: 'codex',
              state: 'done',
              worktreeId: wsA,
              paneKey: 'structured-agent-session-session-a-2:pane-2',
              title: '新 Agent'
            }
          ]
        : []
    const extraTabs =
      phase >= 2
        ? [
            {
              browserPageId: 'page-b-2',
              url: 'https://chatgpt.com/c/page-b-2',
              title: '新对话',
              worktreeId: wsA,
              loaded: true
            }
          ]
        : []
    return {
      ...base,
      cliAgents: [...(base.cliAgents ?? []), ...extraAgents],
      tabs: [...(base.tabs ?? []), ...extraTabs],
      chatgptTabs: [...(base.chatgptTabs ?? []), ...extraTabs]
    }
  }
  const uploadCalls: unknown[] = []
  const host = mockHost({
    capabilities,
    requests: {
      'bridge.workspace.context': () => ({ workspaceId: wsA, context: context(wsA, 'Workspace A') }),
      'bridge.migration.status': () => migration,
      'bridge.instance.get': () => ({ workspaceId: wsA, instance: store[wsA] }),
      'bridge.instance.update': ({ workspaceId, patch }: { workspaceId: string; patch: InstanceUpdatePatch }) => {
        store[workspaceId] = patchInstance(store[workspaceId], patch)
        return { workspaceId, instance: store[workspaceId] }
      },
      'bridge.scope.targets': (input: { workspaceId?: string; light?: boolean }): ScopeResult => {
        scopeCalls.push({ workspaceId: input.workspaceId, light: input.light })
        return buildScope()
      },
      'bridge.agent.installed': installedStub,
      'bridge.browser.backfill': (input: unknown) => {
        uploadCalls.push(input)
        return { ok: true, workspaceId: wsA, status: 'success', target: { browserPageId: '', url: '' }, body: { status: 'filled', verified: true }, attachments: [], interrupted: false, message: 'ok', instance: store[wsA], durationMs: 1 } as BackfillResult
      }
    }
  })
  const view = await mount(panel, { host })
  await view.settled()
  assert.equal(scopeCalls.length, 1)
  // 后台状态事件不触发列表刷新
  await view.emit('agent.status.changed', {
    workspaceId: wsA,
    workspaceListId: 'identity:wt2:local:instance-a',
    paneKey: 'structured-agent-session-session-a-1:pane-test',
    sessionId: 'provider-a',
    state: 'working',
    receivedAt: 1,
    mainAgent: { state: 'working', stateStartedAt: 1 }
  })
  await view.settled()
  assert.equal(scopeCalls.length, 1)

  phase = 2
  // 自动轻量刷新发现新 Agent 与新 GPT 对话，同时不改变仍然有效的已选目标和草稿/附件
  panel.__test.autoRefreshTargets()
  await view.settled()
  assert.equal(scopeCalls.length, 2)
  assert.equal(scopeCalls[1].light, true)
  assert.equal(store[wsA].selectedAgentSessionId, 'session-a-1')
  assert.equal(store[wsA].selectedChatGpt?.browserPageId, 'page-a-1')
  assert.equal(store[wsA].replyDraft, '保留回复草稿')
  assert.deepEqual(store[wsA].attachments.map((item) => item.name), ['manual.zip'])
  // 刷新后下拉选项更新为新列表，已选目标仍保持原值
  await view.press({ label: '刷新 Agent 列表' })
  await view.settled()
  const beforeGptOpen = scopeCalls.length
  assert.equal(scopeCalls[scopeCalls.length - 1].light, true)
  await view.press({ label: '刷新 GPT 对话列表' })
  await view.settled()
  assert.ok(scopeCalls.length > beforeGptOpen)
  assert.equal(scopeCalls[scopeCalls.length - 1].light, true)
  assert.equal(store[wsA].selectedChatGpt?.browserPageId, 'page-a-1')
  assert.equal(store[wsA].selectedAgentSessionId, 'session-a-1')
  assert.equal(store[wsA].replyDraft, '保留回复草稿')
  assert.deepEqual(store[wsA].attachments.map((item) => item.name), ['manual.zip'])
  assert.equal(uploadCalls.length, 0)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('partial backfill result reports per-attachment status and does not auto-retry', async () => {
  const mk = (name: string): SelectedAttachment => ({
    path: `E:\\project\\a\\${name}`,
    realPath: `E:\\project\\a\\${name}`,
    name,
    size: 100,
    mtimeMs: 1000,
    outsideWorkspace: false,
    confirmedOutside: false,
    fileType: 'archive',
    addedAt: 1,
    source: 'manual'
  })
  const attachments = [mk('a.zip'), mk('b.zip'), mk('c.zip')]
  const store: Record<string, WorkspaceInstance> = {
    [wsA]: {
      ...instanceFor(wsA, ''),
      mode: 'collect',
      selectedChatGpt: { browserPageId: 'page-a-1', url: 'https://chatgpt.com/c/page-a-1' },
      selectedAgentSessionId: 'session-a-1',
      replyDraft: '待回填正文',
      attachments
    }
  }
  const backfillCalls: unknown[] = []
  const host = mockHost({
    capabilities,
    requests: {
      'bridge.workspace.context': () => ({ workspaceId: wsA, context: context(wsA, 'Workspace A') }),
      'bridge.migration.status': () => migration,
      'bridge.instance.get': () => ({ workspaceId: wsA, instance: store[wsA] }),
      'bridge.instance.update': ({ workspaceId, patch }: { workspaceId: string; patch: InstanceUpdatePatch }) => {
        store[workspaceId] = patchInstance(store[workspaceId], patch)
        return { workspaceId, instance: store[workspaceId] }
      },
      'bridge.scope.targets': (): ScopeResult => scopeFor(wsA, 'page-a-1', 'session-a-1'),
      'bridge.agent.installed': installedStub,
      'bridge.browser.backfill': (input: Record<string, unknown>): BackfillResult => {
        backfillCalls.push(input)
        return {
          ok: false,
          workspaceId: wsA,
          status: 'partial',
          target: input.target as { browserPageId: string; url: string },
          body: { status: 'filled', verified: true },
          attachments: [
            { path: attachments[0].path, name: 'a.zip', size: 100, status: 'uploaded' },
            { path: attachments[1].path, name: 'b.zip', size: 100, status: 'unknown', message: '等待上传完成超时' },
            { path: attachments[2].path, name: 'c.zip', size: 100, status: 'not_attempted' }
          ],
          interrupted: false,
          message: '部分完成：正文已回填，已上传 1/3 个附件；未自动重传。',
          instance: store[wsA],
          durationMs: 1
        }
      }
    }
  })
  const view = await mount(panel, { host })
  await view.settled()
  await view.press({ text: '回填到 GPT（3 个附件）' })
  await view.settled()
  assert.equal(backfillCalls.length, 1)
  const tree = JSON.stringify(view.tree())
  assert.ok(tree.includes('回填结果：部分成功'))
  assert.ok(tree.includes('部分完成'))
  assert.ok(tree.includes('未自动重传'))
  // 只展示简短结果提示，不展示逐项附件状态或技术详情
  assert.equal(tree.includes('a.zip：已上传并验证'), false)
  // 部分成功时保留原回复内容与附件，便于用户处理
  assert.equal(store[wsA].replyDraft, '待回填正文')
  assert.equal(store[wsA].attachments.length, 3)
  // 等待一段时间后仍只有一次回填请求，不存在自动重试
  await new Promise((resolve) => setTimeout(resolve, 100))
  await view.settled()
  assert.equal(backfillCalls.length, 1)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('successful backfill clears reply, file list, selections and persisted handoff data while keeping targets', async () => {
  const reportPath = 'E:\\project\\a\\report.md'
  const manualPath = 'E:\\project\\a\\manual.zip'
  const replyText = '唯一旧回复内容：报告见 report.md'
  const reportCandidate: FileCandidate = {
    path: reportPath,
    realPath: reportPath,
    name: 'report.md',
    exists: true,
    kind: 'markdown',
    ext: '.md',
    size: 100,
    mtimeMs: 1000,
    isDirectory: false,
    isRegularFile: true,
    symlink: false,
    previewable: true,
    uploadable: true,
    outsideWorkspace: false,
    requiresConfirmation: false,
    source: 'markdown-link'
  }
  const manualCandidate: FileCandidate = {
    path: manualPath,
    realPath: manualPath,
    name: 'manual.zip',
    exists: true,
    kind: 'archive',
    ext: '.zip',
    size: 200,
    mtimeMs: 1000,
    isDirectory: false,
    isRegularFile: true,
    symlink: false,
    previewable: false,
    uploadable: true,
    outsideWorkspace: false,
    requiresConfirmation: false,
    source: 'manual'
  }
  const attachmentFor = (candidate: FileCandidate, source: 'auto' | 'manual'): SelectedAttachment => ({
    path: candidate.path,
    realPath: candidate.realPath!,
    name: candidate.name,
    size: candidate.size ?? 0,
    mtimeMs: candidate.mtimeMs ?? 0,
    outsideWorkspace: false,
    confirmedOutside: false,
    fileType: candidate.kind === 'markdown' ? 'markdown' : 'archive',
    addedAt: 1,
    source
  })
  const store: Record<string, WorkspaceInstance> = {
    [wsA]: {
      ...instanceFor(wsA, '保留的提示词'),
      mode: 'collect',
      selectedChatGpt: { browserPageId: 'page-a-1', url: 'https://chatgpt.com/c/page-a-1' },
      selectedAgentSessionId: 'session-a-1'
    }
  }
  const backfillCalls: Array<Record<string, unknown>> = []
  const host = mockHost({
    capabilities,
    requests: {
      'bridge.workspace.context': () => ({ workspaceId: wsA, context: context(wsA, 'Workspace A') }),
      'bridge.migration.status': () => migration,
      'bridge.instance.get': () => ({ workspaceId: wsA, instance: store[wsA] }),
      'bridge.instance.update': ({ workspaceId, patch }: { workspaceId: string; patch: InstanceUpdatePatch }) => {
        store[workspaceId] = patchInstance(store[workspaceId], patch)
        return { workspaceId, instance: store[workspaceId] }
      },
      'bridge.scope.targets': (): ScopeResult => scopeFor(wsA, 'page-a-1', 'session-a-1'),
      'bridge.agent.installed': installedStub,
      'bridge.agent.read': (): AgentReadResult => ({
        ok: true,
        workspaceId: wsA,
        agentSessionId: 'session-a-1',
        state: 'done',
        agentState: 'done',
        entryCount: 1,
        messages: [{ entryIndex: 0, text: replyText, charCount: replyText.length, preview: '预览' }]
      }),
      'bridge.files.extract': () => ({ ok: true, workspaceId: wsA, candidates: [reportCandidate], durationMs: 1 }),
      'bridge.files.authorize': (input: { path: string; source?: string }) => {
        const candidate = input.path === manualPath ? manualCandidate : reportCandidate
        return {
          status: 'ok' as const,
          candidate,
          attachment: attachmentFor(candidate, input.source === 'manual' ? 'manual' : 'auto')
        }
      },
      'bridge.browser.backfill': (input: Record<string, unknown>): BackfillResult => {
        backfillCalls.push(input)
        const updated = patchInstance(store[wsA], {
          lastBackfill: {
            completedAt: 1,
            status: 'success',
            bodyStatus: 'filled',
            bodyVerified: true,
            attachments: (input.attachments as SelectedAttachment[]).map((item) => ({
              path: item.path,
              name: item.name,
              size: item.size,
              status: 'uploaded' as const
            })),
            interrupted: false,
            message: '交接正文与 2 个附件均已回填并验证'
          }
        })
        store[wsA] = updated
        return {
          ok: true,
          workspaceId: wsA,
          status: 'success',
          target: input.target as { browserPageId: string; url: string },
          body: { status: 'filled', verified: true },
          attachments: (input.attachments as SelectedAttachment[]).map((item) => ({
            path: item.path,
            name: item.name,
            size: item.size,
            status: 'uploaded' as const
          })),
          interrupted: false,
          message: '交接正文与 2 个附件均已回填并验证；未点击发送按钮。',
          instance: updated,
          durationMs: 1
        }
      }
    }
  })
  const view = await mount(panel, { host })
  await view.settled()
  await view.press({ text: '获取回复及文件' })
  await view.settled()
  assert.equal(store[wsA].replyDraft, replyText)
  assert.equal(JSON.stringify(view.tree()).includes('回复来源'), false)
  await view.toggle({ label: 'report.md' })
  await view.settled()
  await view.press({ text: '＋ 添加文件' })
  await view.type({ label: '文件路径' }, manualPath)
  await view.press({ text: '添加' })
  await view.settled()
  assert.deepEqual(store[wsA].attachments.map((item) => item.name).sort(), ['manual.zip', 'report.md'])

  await view.press({ text: '回填到 GPT（2 个附件）' })
  await view.settled()
  assert.equal(backfillCalls.length, 1)
  // 持久化数据同步清空，只保留来源 Agent、目标 GPT 与页签/模式
  assert.equal(store[wsA].replyDraft, '')
  assert.equal(store[wsA].attachments.length, 0)
  assert.equal(store[wsA].selectedAgentSessionId, 'session-a-1')
  assert.deepEqual(store[wsA].selectedChatGpt, { browserPageId: 'page-a-1', url: 'https://chatgpt.com/c/page-a-1' })
  assert.equal(store[wsA].promptDraft, '保留的提示词')
  assert.equal(store[wsA].mode, 'collect')
  assert.equal(store[wsA].lastBackfill?.status, 'success')
  const tree = JSON.stringify(view.tree())
  assert.ok(tree.includes('回填成功'))
  assert.ok(tree.includes('请在 ChatGPT 中手动发送'))
  assert.ok(tree.includes('暂无关联文件'))
  assert.equal(tree.includes(replyText), false)
  assert.equal(view.find({ label: 'report.md' }), null)
  assert.equal(view.find({ label: 'manual.zip' }), null)
  assert.equal(tree.includes('回复来源'), false)
  assert.deepEqual(view.errors, [])
  await view.unmount()

  // 重新打开面板不会恢复已回填的旧内容
  const reopened = await mount(panel, { host })
  await reopened.settled()
  assert.equal(JSON.stringify(reopened.tree()).includes(replyText), false)
  assert.ok(JSON.stringify(reopened.tree()).includes('暂无关联文件'))
  assert.equal(reopened.find({ label: 'report.md' }), null)
  assert.equal(store[wsA].replyDraft, '')
  assert.equal(store[wsA].attachments.length, 0)
  assert.deepEqual(reopened.errors, [])
  await reopened.unmount()
})
