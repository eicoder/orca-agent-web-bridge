// AI Bridge V0.1 trusted worker: workspace-scoped GPT <-> Agent handoff.
import type { OrcaWorkerApi } from 'orca/worker'
import type { OpenPanelResult, WorkspaceContext, WorkspaceContextResult, WorkspaceEventInfo } from './protocol.ts'
import {
  errorInfo,
  invalidParams,
  jsonSafe,
  parseCliJson,
  runOrca
} from './lib/cli.ts'
import {
  agentStatus,
  installedAgents,
  launchAgent,
  listAgentModels,
  readAgent,
  sendAgent
} from './lib/agents.ts'
import { executeBackfillOperation } from './lib/browser.ts'
import { listBotChatsCatalog } from './lib/bot-chats.ts'
import { botPathConfig } from './lib/bot-path.ts'
import { pickDownloadDirNative } from './lib/artifacts/downloader.ts'
import {
  cancelBackfillOperation,
  getBackfillOperationStatus,
  resetBackfillOperationsForTest
} from './lib/operations.ts'
import {
  deleteArtifactRecords,
  discoverSessionArtifacts,
  downloadArtifacts,
  enqueueArtifactDownloads,
  getArtifactDownloadStatus,
  getArtifactPreview,
  openArtifactDownloadDir,
  openArtifactLocalFile,
  openArtifactSourcePage,
  pickArtifactDownloadDir,
  queryArtifacts,
  refreshArtifactSources,
  resetArtifactTabCacheForTest,
  revealArtifactLocalFile,
  setArtifactDownloadDir
} from './lib/artifacts/service.ts'
import { resetDownloadQueueForTest } from './lib/artifacts/download-queue.ts'
import { resetArtifactStoreQueueForTest } from './lib/artifacts/store.ts'
import { resetAwpRunnerStateForTest, runAwpTask } from './lib/awp/runner.ts'
import { getCapabilities } from './lib/capabilities/service.ts'
import { startMcpBridge, stopMcpBridge } from './lib/mcp-bridge.ts'
import { getWorkspaceOutboundPolicy, setWorkspaceOutboundPolicy } from './lib/outbound-policy.ts'
import {
  getReverseStatus,
  resetReverseServiceForTest,
  stopReverseCollaboration,
  stopSceneBHealthWatcher,
  stopSingleReverseTask
} from './lib/reverse/service.ts'
import { markUnfinishedReverseTasksOnRestart, resetReverseStoreQueueForTest } from './lib/reverse/store.ts'
import {
  approvePendingReverseTask,
  bindReverseSession,
  endReverseSession,
  ensureSceneAWatcherRunning,
  expireStalePendingConfirmations,
  fillReverseEndHint,
  fillReverseProtocolHint,
  rejectPendingReverseTask,
  stopSceneAWatcher,
  unbindReverseSession
} from './lib/reverse/watcher.ts'
import {
  clearFinishedCollabRecords,
  deleteCollabRecords,
  getBridgeSettings,
  getWorkspaceSettings,
  isTerminalCollabStatus,
  listCollabRecords,
  markUnfinishedCollabRecordsOnRestart,
  resetCollabStoreForTest,
  updateBridgeSettings
} from './lib/collab/store.ts'
import { listReverseBindings, listReverseTasks } from './lib/reverse/store.ts'
import { checkEnvironmentHealth, getSkillStatus, installOrUpdateSkill, uninstallSkill } from './lib/skill-manager.ts'
import { ensureWorkspaceAliases, resetWorkspaceAliasCache } from './lib/workspace-alias.ts'
import { AWB_INSTRUCTIONS_VERSION, loadAwbChatGPTInstructions } from './lib/reverse/instructions.ts'
import { resetSessionLocksForTest } from './lib/session-lock.ts'
import {
  authorizeFile,
  extractFilesFromText,
  previewFile,
  scanDirectory
} from './lib/files.ts'
import {
  ensureMigration,
  instanceCreate,
  instanceGet,
  instanceUpdate,
  migrationStatus,
  resetMigrationCache
} from './lib/instances.ts'
import {
  recordWorkspaceEvent,
  resetScopeMappingCache,
  resetWorkspaceEventsForTest,
  scopeTargets,
  workspaceContext,
  workspaceEventInfo,
  workspaceListResult
} from './lib/workspace.ts'

const ORCA_PLUGIN_KEY = 'local.agent-bridge'
const PANEL_ID = 'agent-bridge'

async function openBridgePanel(): Promise<OpenPanelResult> {
  const run = await runOrca(['plugin', 'open', ORCA_PLUGIN_KEY, '--panel', PANEL_ID, '--json'], {
    timeoutMs: 10000,
    maxOutputChars: 16 * 1024
  })
  const result: OpenPanelResult = {
    ok: run.ok,
    exitCode: run.exitCode,
    stdout: run.stdout,
    stderr: run.stderr
  }
  if (run.errorCode) result.errorCode = run.errorCode
  if (run.errorMessage) result.errorMessage = run.errorMessage
  return jsonSafe(result)
}

async function activeWorkspaceContext(orca: OrcaWorkerApi): Promise<WorkspaceContextResult> {
  const result = await workspaceContext(orca)
  if (result.workspaceId) {
    await ensureWorkspaceAliases(orca, result.workspaceId).catch(() => undefined)
  }
  return result
}

async function ensureWorkspaceAliasesForInput(orca: OrcaWorkerApi, input: unknown): Promise<void> {
  const wsId = input && typeof input === 'object' ? (input as Record<string, unknown>).workspaceId : undefined
  if (typeof wsId !== 'string' || !wsId.trim()) return
  await ensureWorkspaceAliases(orca, wsId.trim()).catch(() => undefined)
}

function parseContext(raw: unknown): WorkspaceContext | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  const workspaceId = typeof record.workspaceId === 'string' ? record.workspaceId : undefined
  const terminals = Array.isArray(record.terminals)
    ? (record.terminals as Array<Record<string, unknown>>)
        .filter((item) => typeof item?.id === 'string')
        .map((item) => ({ id: String(item.id), ...(typeof item.title === 'string' ? { title: item.title } : {}) }))
    : []
  return {
    ...(workspaceId ? { workspaceId } : {}),
    branch: typeof record.branch === 'string' ? record.branch : '',
    displayName: typeof record.displayName === 'string' ? record.displayName : '',
    terminals
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  resetMigrationCache()
  resetScopeMappingCache()
  resetWorkspaceEventsForTest()
  resetArtifactStoreQueueForTest()
  resetDownloadQueueForTest()
  resetArtifactTabCacheForTest()
  resetAwpRunnerStateForTest()
  resetSessionLocksForTest()
  resetBackfillOperationsForTest()
  resetReverseStoreQueueForTest()
  resetReverseServiceForTest()
  resetCollabStoreForTest()
  resetWorkspaceAliasCache()

  // Resume Scene A listening for already-enabled ChatGPT collaboration bindings after worker restart.
  void listReverseBindings(orca)
    .then((bindings) => {
      if (bindings.some((b) => b.enabled)) {
        ensureSceneAWatcherRunning(orca)
        orca.log(`reverse.sceneA.watcher_resumed bindings=${bindings.filter((b) => b.enabled).length}`)
      }
    })
    .catch(() => undefined)
  // Restart safety: never auto-rerun unfinished P06 reverse tasks after plugin restart
  void markUnfinishedReverseTasksOnRestart(orca)
    .then((count) => {
      if (count > 0) orca.log(`reverse.restart_marked_interrupted count=${count}`)
    })
    .catch(() => undefined)
  void markUnfinishedCollabRecordsOnRestart(orca).catch(() => undefined)

  orca.panels.handle('bridge.workspace.context', async () => activeWorkspaceContext(orca))
  orca.panels.handle('bridge.workspace.list', async () => workspaceListResult(orca))
  orca.panels.handle('bridge.workspace.eventInfo', async (): Promise<WorkspaceEventInfo> => workspaceEventInfo())
  orca.panels.handle('bridge.migration.status', async () => migrationStatus(orca))

  orca.panels.handle('bridge.scope.targets', async (input) => {
    await ensureWorkspaceAliasesForInput(orca, input)
    return scopeTargets(orca, input)
  })

  orca.panels.handle('bridge.instance.get', async (input) => {
    await ensureWorkspaceAliasesForInput(orca, input)
    await ensureMigration(orca)
    return instanceGet(orca, input)
  })
  orca.panels.handle('bridge.instance.create', async (input) => {
    await ensureWorkspaceAliasesForInput(orca, input)
    await ensureMigration(orca)
    return instanceCreate(orca, input)
  })
  orca.panels.handle('bridge.instance.update', async (input) => {
    await ensureWorkspaceAliasesForInput(orca, input)
    await ensureMigration(orca)
    return instanceUpdate(orca, input)
  })

  orca.panels.handle('bridge.agent.installed', async (input) => installedAgents(orca, input))
  orca.panels.handle('bridge.agent.models', async (input) => {
    const id = typeof input?.agentId === 'string' ? input.agentId : ''
    return listAgentModels(id)
  })
  orca.panels.handle('bridge.agent.launch', async (input) => launchAgent(orca, input))
  orca.panels.handle('bridge.agent.send', async (input) => sendAgent(orca, input))
  orca.panels.handle('bridge.agent.read', async (input) => readAgent(orca, input))
  orca.panels.handle('bridge.agent.status', async (input) => agentStatus(orca, input))
  orca.panels.handle('bridge.botChats.list', async () => listBotChatsCatalog())

  orca.panels.handle('bridge.files.extract', async (input) => extractFilesFromText(orca, input))
  orca.panels.handle('bridge.files.resolution', async (input: any) => {
    if (input.action === 'pick') {
      const picked = await pickDownloadDirNative(undefined, 'resolution')
      if (!picked.ok || picked.cancelled) return picked
      return botPathConfig(orca, { ...input, action: 'set', path: picked.selectedPath })
    }
    return botPathConfig(orca, input)
  })
  orca.panels.handle('bridge.files.scan', async (input) => scanDirectory(orca, input))
  orca.panels.handle('bridge.files.authorize', async (input) => authorizeFile(orca, input))
  orca.panels.handle('bridge.files.preview', async (input) => previewFile(orca, input))

  orca.panels.handle('bridge.browser.backfill', async (input) => executeBackfillOperation(orca, input))
  orca.panels.handle('bridge.browser.cancel', async (input) => cancelBackfillOperation(input))
  orca.panels.handle('bridge.browser.status', async (input) => getBackfillOperationStatus(input))
  orca.panels.handle('bridge.panel.open', async () => openBridgePanel())

  const artifactCtx = { orca }
  orca.panels.handle('bridge.artifact.scan', async (input) => discoverSessionArtifacts(artifactCtx, input))
  orca.panels.handle('bridge.artifact.list', async (input) => queryArtifacts(artifactCtx, input))
  orca.panels.handle('bridge.artifact.preview', async (input) => getArtifactPreview(artifactCtx, input))
  orca.panels.handle('bridge.artifact.download', async (input) => downloadArtifacts(artifactCtx, input))
  orca.panels.handle('bridge.artifact.enqueueDownload', async (input) => enqueueArtifactDownloads(artifactCtx, input))
  orca.panels.handle('bridge.artifact.downloadStatus', async () => getArtifactDownloadStatus())
  orca.panels.handle('bridge.artifact.openDownloadDir', async (input) => openArtifactDownloadDir(artifactCtx, input))
  orca.panels.handle('bridge.artifact.openLocalFile', async (input) => openArtifactLocalFile(artifactCtx, input))
  orca.panels.handle('bridge.artifact.revealLocalFile', async (input) => revealArtifactLocalFile(artifactCtx, input))
  orca.panels.handle('bridge.artifact.refresh', async (input) => refreshArtifactSources(artifactCtx, input))
  orca.panels.handle('bridge.artifact.delete', async (input) => deleteArtifactRecords(artifactCtx, input))
  orca.panels.handle('bridge.artifact.openSource', async (input) => openArtifactSourcePage(artifactCtx, input))
  orca.panels.handle('bridge.artifact.setDownloadDir', async (input) => {
    const res = await setArtifactDownloadDir(artifactCtx, input)
    if (res.ok) {
      orca.panels.post('bridge.ui.downloadDirChanged', {
        downloadDir: res.downloadDir,
        customDownloadDir: res.customDownloadDir
      })
    }
    return res
  })
  orca.panels.handle('bridge.artifact.pickDownloadDir', async (input) => {
    const res = await pickArtifactDownloadDir(artifactCtx, input)
    if (res.ok && !res.cancelled && input?.save === true && res.downloadDir) {
      orca.panels.post('bridge.ui.downloadDirChanged', {
        downloadDir: res.downloadDir,
        customDownloadDir: res.customDownloadDir ?? null
      })
    }
    return res
  })
  orca.panels.handle('bridge.awp.run', async (input) => runAwpTask(artifactCtx, input))
  orca.panels.handle('bridge.capabilities.get', async (input) => getCapabilities(artifactCtx, input))
  orca.panels.handle('bridge.policy.getOutbound', async (input) => {
    await ensureWorkspaceAliasesForInput(orca, input)
    const wsId = typeof input?.workspaceId === 'string' ? input.workspaceId.trim() : ''
    return getWorkspaceOutboundPolicy(orca, wsId)
  })
  orca.panels.handle('bridge.policy.setOutbound', async (input) => {
    await ensureWorkspaceAliasesForInput(orca, input)
    return setWorkspaceOutboundPolicy(orca, input)
  })
  orca.panels.handle('bridge.reverse.getStatus', async (input) => {
    await ensureWorkspaceAliasesForInput(orca, input)
    const wsId = typeof input?.workspaceId === 'string' ? input.workspaceId.trim() : ''
    await expireStalePendingConfirmations(orca, wsId || undefined).catch(() => undefined)
    return getReverseStatus(orca, wsId)
  })
  orca.panels.handle('bridge.reverse.bindSession', async (input) => bindReverseSession(orca, input))
  orca.panels.handle('bridge.reverse.endSession', async (input) => endReverseSession(orca, input))
  orca.panels.handle('bridge.reverse.unbindSession', async (input) => unbindReverseSession(orca, input))
  orca.panels.handle('bridge.reverse.approvePending', async (input) => approvePendingReverseTask(orca, input))
  orca.panels.handle('bridge.reverse.rejectPending', async (input) => rejectPendingReverseTask(orca, input))
  orca.panels.handle('bridge.reverse.getInstructions', async (input) => {
    await ensureWorkspaceAliasesForInput(orca, input)
    try {
      const instructions = await loadAwbChatGPTInstructions()
      return jsonSafe({ ok: true, protocolVersion: AWB_INSTRUCTIONS_VERSION, instructions })
    } catch (err) {
      return jsonSafe({
        ok: false,
        protocolVersion: AWB_INSTRUCTIONS_VERSION,
        instructions: '',
        message: `读取完整协作说明失败：${errorInfo(err).message}`
      })
    }
  })
  orca.panels.handle('bridge.reverse.fillProtocolHint', async (input) => fillReverseProtocolHint(orca, input))
  orca.panels.handle('bridge.reverse.fillEndHint', async (input) => fillReverseEndHint(orca, input))
  orca.panels.handle('bridge.reverse.stopTask', async (input) =>
    stopSingleReverseTask(orca, {
      workspaceId: typeof input?.workspaceId === 'string' ? input.workspaceId : '',
      ...(typeof input?.taskId === 'string' ? { taskId: input.taskId } : {})
    })
  )
  orca.panels.handle('bridge.reverse.stop', async (input) => stopReverseCollaboration(orca, input ?? {}))

  orca.panels.handle('bridge.collab.list', async (input) => {
    await ensureWorkspaceAliasesForInput(orca, input)
    const wsId = typeof input?.workspaceId === 'string' ? input.workspaceId.trim() : ''
    await expireStalePendingConfirmations(orca, wsId || undefined).catch(() => undefined)
    const [records, tasks, bindings, policy] = await Promise.all([
      listCollabRecords(orca, wsId),
      listReverseTasks(orca, wsId),
      listReverseBindings(orca, wsId),
      getWorkspaceOutboundPolicy(orca, wsId)
    ])
    const pendingConfirmations = tasks.filter((t) => t.scene === 'A' && t.status === 'pending_confirmation')
    const activeCount = records.filter((r) => !isTerminalCollabStatus(r.status)).length
    return jsonSafe({ ok: true, workspaceId: wsId, records, pendingConfirmations, bindings, activeCount, policy })
  })
  orca.panels.handle('bridge.collab.delete', async (input) => {
    const wsId = typeof input?.workspaceId === 'string' ? input.workspaceId.trim() : ''
    const ids = Array.isArray(input?.recordIds) ? input.recordIds.filter((x): x is string => typeof x === 'string') : []
    return deleteCollabRecords(orca, wsId, ids)
  })
  orca.panels.handle('bridge.collab.clear', async (input) => {
    const wsId = typeof input?.workspaceId === 'string' ? input.workspaceId.trim() : ''
    return clearFinishedCollabRecords(orca, wsId)
  })
  orca.panels.handle('bridge.settings.get', async (input) => {
    await ensureWorkspaceAliasesForInput(orca, input)
    const wsId = typeof input?.workspaceId === 'string' ? input.workspaceId.trim() : ''
    return getBridgeSettings(orca, wsId)
  })
  orca.panels.handle('bridge.settings.update', async (input) => {
    await ensureWorkspaceAliasesForInput(orca, input)
    const res = await updateBridgeSettings(orca, input)
    if (input && 'downloadDir' in input) {
      orca.panels.post('bridge.ui.downloadDirChanged', {
        downloadDir: res.downloadDir,
        customDownloadDir: res.customDownloadDir
      })
    }
    return res
  })
  orca.panels.handle('bridge.panel.navigate', async (input) => {
    const rec = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {}
    const view = typeof rec.view === 'string' ? rec.view : 'handoff'
    orca.panels.post('bridge.ui.navigate', { view })
    return { ok: true, view }
  })
  orca.panels.handle('bridge.skill.status', async (input) => {
    const wsId = typeof input?.workspaceId === 'string' ? input.workspaceId.trim() : undefined
    return getSkillStatus(orca, wsId)
  })
  orca.panels.handle('bridge.skill.install', async (input) => installOrUpdateSkill(orca, input))
  orca.panels.handle('bridge.skill.uninstall', async (input) => uninstallSkill(orca, input))
  orca.panels.handle('bridge.env.check', async (input) => {
    const wsId = typeof input?.workspaceId === 'string' ? input.workspaceId.trim() : undefined
    return checkEnvironmentHealth(orca, wsId)
  })

  // Start worker-local loopback RPC server for MCP stdio server (skip under unit-test mockHost unless explicitly tested)
  if (!process.env.ORCA_PLUGIN_TEST && process.env.NODE_TEST_CONTEXT === undefined) {
    void startMcpBridge(orca).catch((err) => {
      orca.log(`mcp.bridge.start_failed ${errorInfo(err).message}`)
    })
  }

  const openAndNavigate = async (view: 'handoff' | 'artifacts' | 'reverse' | 'settings', label: string) => {
    const result = await openBridgePanel()
    if (!result.ok) {
      return `打开面板失败：${result.errorMessage ?? result.stderr.trim() ?? `exit ${result.exitCode ?? 'null'}`}`
    }
    setTimeout(() => orca.panels.post('bridge.ui.navigate', { view }), 250)
    orca.panels.post('bridge.ui.navigate', { view })
    return `已打开 Agent Web Bridge：${label}`
  }

  orca.commands.register('open-panel', async () => openAndNavigate('handoff', '交接工作台'))
  orca.commands.register('open-artifacts', async () => openAndNavigate('artifacts', '产物管理'))
  orca.commands.register('open-collab', async () => openAndNavigate('reverse', '协作记录'))
  orca.commands.register('open-settings', async () => openAndNavigate('settings', '设置与工作区'))

  orca.commands.register('start-collab', async () => {
    const ctx = await activeWorkspaceContext(orca)
    const wsId = ctx.workspaceId
    if (!wsId) return '请先打开一个目标工作区，再执行「开始协作」。'
    const policy = await getWorkspaceOutboundPolicy(orca, wsId)
    if (policy.mode === 'deny_all') {
      await openAndNavigate('settings', '设置与工作区')
      return '当前工作区对外发送授权为「默认禁止对外发送」，请先在设置中开启授权后再开始协作。'
    }
    const [scope, bindings, wsSettings] = await Promise.all([
      scopeTargets(orca, { workspaceId: wsId, light: false }),
      listReverseBindings(orca, wsId),
      getWorkspaceSettings(orca, wsId)
    ])
    const chatTabs = (scope.aiTabs ?? []).filter((t) => t.platform === 'chatgpt' && t.kind === 'conversation')
    if (chatTabs.length === 0) {
      return '当前工作区未检测到已打开的 ChatGPT 对话页，请先打开目标对话。'
    }
    // Prefer an already-saved binding whose tab is open, else active tab if unique, else ask user (never guess!)
    const openByUrl = new Map(chatTabs.map((t) => [t.url.replace(/\/+$/, ''), t]))
    const matchedBindings = bindings.filter((b) => openByUrl.has(b.sessionUrl))
    let chosenTab = matchedBindings.length === 1 ? openByUrl.get(matchedBindings[0]!.sessionUrl) : undefined
    let chosenBinding = matchedBindings.length === 1 ? matchedBindings[0] : undefined
    if (!chosenTab && chatTabs.length === 1) {
      chosenTab = chatTabs[0]
      chosenBinding = bindings.find((b) => b.sessionUrl === chosenTab!.url.replace(/\/+$/, ''))
    } else if (!chosenTab) {
      const activeTabs = chatTabs.filter((t) => t.active)
      if (activeTabs.length === 1) {
        chosenTab = activeTabs[0]
        chosenBinding = bindings.find((b) => b.sessionUrl === chosenTab!.url.replace(/\/+$/, ''))
      }
    }
    if (!chosenTab) {
      await openAndNavigate('reverse', '协作记录')
      return `当前工作区有 ${chatTabs.length} 个 ChatGPT 对话，目标不明确，请在「协作记录」面板中明确选择要开启协作的会话。`
    }
    if (chosenBinding?.enabled) {
      return `会话「${chosenTab.conversationTitle || chosenTab.title}」已处于协作开启状态，无需重复开启。`
    }
    const res = await bindReverseSession(orca, {
      workspaceId: wsId,
      browserPageId: chosenTab.browserPageId,
      sessionUrl: chosenTab.url,
      sessionTitle: chosenTab.conversationTitle,
      targetAgentId: chosenBinding?.targetAgentId || wsSettings.defaultAgentId || 'claude',
      ...(chosenBinding?.targetModel || wsSettings.defaultModel
        ? { targetModel: chosenBinding?.targetModel || wsSettings.defaultModel }
        : {}),
      enabled: true
    })
    return res.message
  })

  orca.commands.register('end-collab', async () => {
    const ctx = await activeWorkspaceContext(orca)
    const wsId = ctx.workspaceId
    if (!wsId) return '请先打开目标工作区。'
    const bindings = (await listReverseBindings(orca, wsId)).filter((b) => b.enabled)
    if (bindings.length === 0) return '当前工作区没有已开启的 ChatGPT 会话协作。'
    if (bindings.length > 1) {
      await openAndNavigate('reverse', '协作记录')
      return `当前工作区有 ${bindings.length} 个已开启协作的会话，请在「协作记录」面板中选择要结束的会话。`
    }
    const res = await endReverseSession(orca, { workspaceId: wsId, sessionUrl: bindings[0]!.sessionUrl })
    return res.message
  })

  orca.commands.register('stop-task', async () => {
    const ctx = await activeWorkspaceContext(orca)
    const wsId = ctx.workspaceId
    if (!wsId) return '请先打开目标工作区。'
    const res = await stopSingleReverseTask(orca, { workspaceId: wsId })
    if (!res.ok && res.errorCode === 'ambiguous_target') {
      await openAndNavigate('reverse', '协作记录')
    }
    return res.message
  })

  orca.commands.register('collab-status', async () => {
    const ctx = await activeWorkspaceContext(orca)
    const wsId = ctx.workspaceId
    if (!wsId) return '当前未连接活动工作区。'
    await expireStalePendingConfirmations(orca, wsId).catch(() => undefined)
    const [policy, bindings, records, tasks] = await Promise.all([
      getWorkspaceOutboundPolicy(orca, wsId),
      listReverseBindings(orca, wsId),
      listCollabRecords(orca, wsId),
      listReverseTasks(orca, wsId)
    ])
    const enabledCount = bindings.filter((b) => b.enabled).length
    const pendingCount = tasks.filter((t) => t.scene === 'A' && t.status === 'pending_confirmation').length
    const activeCount = records.filter((r) => !isTerminalCollabStatus(r.status)).length
    const policyLabel =
      policy.mode === 'allow_attachments'
        ? '允许发送文本和非敏感附件'
        : policy.mode === 'text_only'
          ? '仅允许发送脱敏文本'
          : '默认禁止对外发送'
    return `工作区「${ctx.context?.displayName || wsId}」：授权=${policyLabel}，已开启会话协作=${enabledCount}，待确认请求=${pendingCount}，进行中任务=${activeCount}。`
  })

  orca.events.on('workspace.changed', (payload) => {
    const context = parseContext(payload?.context)
    recordWorkspaceEvent(context)
    orca.log(`workspace.changed workspaceId=${context?.workspaceId ?? 'none'}`)
  })

  orca.events.on('agent.status.changed', (payload) => {
    const record = (payload ?? {}) as Record<string, unknown>
    const mainAgent =
      record.mainAgent && typeof record.mainAgent === 'object'
        ? (record.mainAgent as Record<string, unknown>)
        : null
    orca.log(
      `agent.status.changed workspaceListId=${String(record.workspaceListId ?? '')} state=${String(record.state ?? '')} outcome=${String(mainAgent?.outcome ?? '')} sessionId=${String(record.sessionId ?? '')}`
    )
  })
}

export async function deactivate(): Promise<void> {
  stopSceneAWatcher()
  stopSceneBHealthWatcher()
  await stopMcpBridge().catch(() => undefined)
  resetMigrationCache()
  resetScopeMappingCache()
  resetWorkspaceEventsForTest()
  resetArtifactStoreQueueForTest()
  resetDownloadQueueForTest()
  resetArtifactTabCacheForTest()
  resetBackfillOperationsForTest()
  resetAwpRunnerStateForTest()
  resetSessionLocksForTest()
  resetReverseStoreQueueForTest()
  resetReverseServiceForTest()
}

// Export for migration/unit tests and error inspection.
export const __internals = {
  errorInfo,
  invalidParams,
  parseCliJson
}
