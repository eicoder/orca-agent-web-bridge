// `orca plugin check` renders the panel once per scenario on a stand-in host.
import { defineCheck } from 'orca/testing'
import type { InstalledAgentsResult, MigrationStatus, ScopeResult, SendAgentResult, WorkspaceInstance } from './protocol.ts'

const wsA = 'repo-a::E:/project/a'

const contextA = {
  workspaceId: wsA,
  branch: 'main',
  displayName: 'Demo Workspace A',
  terminals: [{ id: 'term-1', title: 'Terminal' }]
}

const migrationOk: MigrationStatus = {
  schemaVersion: 1,
  legacyPluginKey: 'local.agent-bridge-p03',
  legacySourcePath: 'C:/demo/orca/plugins-data/local.agent-bridge-p03/storage.json',
  migrated: 2,
  skippedExisting: 0,
  invalid: 0,
  errors: [],
  completedAt: 1
}

const scopeA: ScopeResult = {
  ok: true,
  workspaceId: wsA,
  durationMs: 42,
  workspace: {
    id: wsA,
    kind: 'folder',
    name: 'Demo Workspace A',
    project: 'demo',
    projectId: 'repo-a',
    path: 'E:/project/a',
    branch: null,
    hostId: 'local'
  },
  mapping: {
    hostWorkspaceId: wsA,
    workspaceKind: 'folder',
    workspacePath: 'E:/project/a',
    cliSelectorKind: 'id',
    cliSelector: `id:${wsA}`,
    cliWorktreeId: wsA,
    selectorVerified: true,
    tabsWorktreeIdsVerified: true,
    agentsWorktreeIdsVerified: true,
    attempts: [`id:${wsA}`]
  },
  tabs: [
    {
      browserPageId: 'page-a-1',
      url: 'https://chatgpt.com/c/a1',
      title: 'ChatGPT A1',
      worktreeId: wsA,
      loaded: true
    },
    {
      browserPageId: 'page-a-2',
      url: 'https://chatgpt.com/c/a2',
      title: 'ChatGPT A2',
      worktreeId: wsA,
      loaded: false
    }
  ],
  chatgptTabs: [
    {
      browserPageId: 'page-a-1',
      url: 'https://chatgpt.com/c/a1',
      title: 'ChatGPT A1',
      worktreeId: wsA,
      loaded: true
    },
    {
      browserPageId: 'page-a-2',
      url: 'https://chatgpt.com/c/a2',
      title: 'ChatGPT A2',
      worktreeId: wsA,
      loaded: false
    }
  ],
  hostAgents: [
    {
      terminalId: null,
      title: null,
      agent: 'claude',
      state: 'working',
      stateStartedAt: 1000,
      sessionId: 'provider-a-chat',
      task: null,
      kind: 'chat'
    },
    {
      terminalId: 'term-a',
      title: null,
      agent: 'codex',
      state: 'done',
      stateStartedAt: 2000,
      sessionId: 'provider-a-terminal',
      task: null,
      kind: 'terminal'
    }
  ],
  cliAgents: [
    {
      orcaSessionId: 'session-a-chat',
      kind: 'chat',
      agent: 'claude',
      state: 'working',
      worktreeId: wsA,
      title: 'Chat agent A'
    },
    {
      orcaSessionId: 'session-a-chat-2',
      kind: 'chat',
      agent: 'codex',
      state: 'done',
      worktreeId: wsA,
      title: 'Chat agent A2'
    },
    {
      orcaSessionId: 'session-a-terminal',
      kind: 'terminal',
      agent: 'codex',
      state: 'done',
      worktreeId: wsA,
      title: 'Terminal agent A'
    }
  ],
  mismatches: [],
  agentSessionIdNote: 'Host agents.list.sessionId 是 Agent 自身 conversation id；CLI orca agent list.orcaSessionId 是 Orca 会话 ID。'
}

const installedAgents: InstalledAgentsResult = {
  ok: true,
  workspaceId: wsA,
  durationMs: 10,
  agents: [
    { id: 'claude', name: 'Claude', default: false },
    { id: 'codex', name: 'Codex', default: true }
  ]
}

function instance(overrides: Partial<WorkspaceInstance> = {}): WorkspaceInstance {
  return {
    schemaVersion: 1,
    workspaceId: wsA,
    createdAt: 1797320000000,
    selectedChatGpt: { browserPageId: 'page-a-1', url: 'https://chatgpt.com/c/a1' },
    selectedAgentSessionId: 'session-a-chat',
    promptDraft: 'A workspace test prompt draft\n第二行原文',
    replyDraft: 'A workspace handoff reply draft',
    mode: 'dispatch',
    attachments: [],
    lastDispatch: null,
    lastBackfill: null,
    ...overrides
  }
}

export default defineCheck({
  noWorkspace: {
    requests: {
      'bridge.workspace.context': () => ({ workspaceId: null, context: null }),
      'bridge.migration.status': () => migrationOk
    }
  },
  noInstance: {
    requests: {
      'bridge.workspace.context': () => ({ workspaceId: wsA, context: contextA }),
      'bridge.migration.status': () => migrationOk,
      'bridge.instance.get': () => ({ workspaceId: wsA, instance: null })
    }
  },
  dispatch: {
    requests: {
      'bridge.workspace.context': () => ({ workspaceId: wsA, context: contextA }),
      'bridge.migration.status': () => migrationOk,
      'bridge.instance.get': () => ({ workspaceId: wsA, instance: instance() }),
      'bridge.scope.targets': (): ScopeResult => scopeA,
      'bridge.agent.installed': () => installedAgents
    }
  },
  dispatchQueued: {
    requests: {
      'bridge.workspace.context': () => ({ workspaceId: wsA, context: contextA }),
      'bridge.migration.status': () => migrationOk,
      'bridge.instance.get': () => ({
        workspaceId: wsA,
        instance: instance({
          lastDispatch: {
            kind: 'send',
            status: 'queued',
            agentSessionId: 'session-a-chat',
            requestId: 'request-1234',
            operationId: null,
            delivery: 'admitted_queued',
            message: '请求已被接受并排队',
            sentAt: 1797320001000
          }
        })
      }),
      'bridge.scope.targets': (): ScopeResult => scopeA,
      'bridge.agent.installed': () => installedAgents
    }
  },
  collect: {
    requests: {
      'bridge.workspace.context': () => ({ workspaceId: wsA, context: contextA }),
      'bridge.migration.status': () => migrationOk,
      'bridge.instance.get': () => ({
        workspaceId: wsA,
        instance: instance({
          mode: 'collect',
          attachments: [
            {
              path: 'E:/project/a/report.md',
              realPath: 'E:\\project\\a\\report.md',
              name: 'report.md',
              size: 1234,
              mtimeMs: 1700000000000,
              outsideWorkspace: false,
              confirmedOutside: false,
              fileType: 'markdown',
              addedAt: 1
            }
          ],
          lastBackfill: {
            completedAt: 1797320002000,
            status: 'success',
            bodyStatus: 'filled',
            bodyVerified: true,
            attachments: [{ path: 'E:\\project\\a\\report.md', name: 'report.md', size: 1234, status: 'uploaded' }],
            interrupted: false,
            message: '交接正文与 1 个附件均已回填并验证出现在 ChatGPT 输入区域；未点击发送按钮。'
          }
        })
      }),
      'bridge.scope.targets': (): ScopeResult => scopeA,
      'bridge.agent.installed': () => installedAgents
    }
  },
  staleSelection: {
    requests: {
      'bridge.workspace.context': () => ({ workspaceId: wsA, context: contextA }),
      'bridge.migration.status': () => migrationOk,
      'bridge.instance.get': () => ({
        workspaceId: wsA,
        instance: instance({
          selectedChatGpt: { browserPageId: 'page-old', url: 'https://chatgpt.com/c/old' },
          selectedAgentSessionId: 'session-old'
        })
      }),
      'bridge.scope.targets': (): ScopeResult => scopeA,
      'bridge.agent.installed': () => installedAgents
    }
  },
  manyFiles: {
    requests: {
      'bridge.workspace.context': () => ({ workspaceId: wsA, context: contextA }),
      'bridge.migration.status': () => migrationOk,
      'bridge.instance.get': () => ({
        workspaceId: wsA,
        instance: instance({
          mode: 'collect',
          replyDraft:
            '这是较长的交接正文，用于验证内容编辑区滚动时顶部获取区与底部回填区保持固定。\n\n' +
            '1. 汇总本周评审结论\n2. 核对全部关联文件\n3. 回填后在 ChatGPT 中手动发送',
          attachments: Array.from({ length: 12 }, (_, index) => {
            const name = `交付文件-${String(index + 1).padStart(2, '0')}.md`
            return {
              path: `E:/project/a/${name}`,
              realPath: `E:\\project\\a\\${name}`,
              name,
              size: 1024 * (index + 1),
              mtimeMs: 1700000000000,
              outsideWorkspace: false,
              confirmedOutside: false,
              fileType: 'markdown' as const,
              addedAt: 1,
              source: index < 2 ? ('manual' as const) : ('auto' as const)
            }
          })
        })
      }),
      'bridge.scope.targets': (): ScopeResult => scopeA,
      'bridge.agent.installed': () => installedAgents
    }
  }
})
