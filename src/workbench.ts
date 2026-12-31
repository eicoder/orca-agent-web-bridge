/// <reference types="orca-frame" />
import type {
  WorkspaceContext, WorkspaceInstance, ScopeResult, InstanceUpdatePatch, FileCandidate,
  SelectedAttachment, FilePreviewResult, BackfillResult, AgentReadResult, FileAuthorizeResult,
  ExtractFilesResult, WorkspaceContextResult, WorkspaceListResult, WorkspaceSummary,
  InstanceGetResult, InstanceCreateResult, AiTabInfo,
  BackfillProgress, BackfillCancelResult, BackfillOperationStatusResult,
  BridgeSettingsResult, InstalledAgentsResult, AgentModelsResult, OutboundPolicyMode,
  ArtifactPickDownloadDirResult, EnvHealthCheckResult, SkillActionResult, SkillInstallScope,
  AgentStatusResult, BotChatCatalogResult, BotChatInfo, BotInfo, SelectedBotChat, SendAgentResult
} from './protocol.ts'
import { reconcileExtractedFiles } from './lib/selection.ts'
import { botChatLabel, botChatSelectionKey, dedupeBotChatsBySessionId, normalizeBotCatalogResult, normalizeSelectedBotChat } from './lib/bot-chat-model.ts'
import { createArtifactsView } from './artifacts-view.ts'
import { createReverseView } from './reverse-view.ts'
import { bindMiddleEllipsisPaths } from './lib/path-display.ts'

// The worker remains authoritative for workspace scoping, file access and AI composer writes.
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const icons: Record<string, string> = {
  bridge: '<path d="M4 8h12m-9-3L4 8l3 3m10 2 3 3-3 3M8 16h12"/>',
  agent: '<rect x="4" y="6" width="16" height="14" rx="4"/><path d="M12 3v3M8 11v3m8-3v3M9 17h6M1 11v4m22-4v4"/>',
  settings: '<path d="m9 3-.7 2-2 .8-2-.4-2 3 1.4 1.7v2L2.3 14l2 3 2-.4 2 .8.7 2h4l.7-2 2-.8 2 .4 2-3-1.4-1.9v-2L20.7 8l-2-3-2 .4-2-.8L14 3Z"/><circle cx="11.5" cy="11.2" r="3"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  download: '<path d="M12 3v12m-4-4 4 4 4-4M4 16v4h16v-4"/>',
  upload: '<path d="M12 16V4m-4 4 4-4 4 4M4 16v4h16v-4"/>',
  eye: '<path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
  expand: '<path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5"/>',
  paperclip: '<path d="m9 13 6-6a3 3 0 0 1 4 4l-9 9a5 5 0 0 1-7-7l9-9a4 4 0 0 1 6 6l-9 9a2 2 0 0 1-3-3l8-8"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  close: '<path d="m6 6 12 12M6 18 18 6"/>',
  file: '<path d="M13 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V10Zm0 0v7h7M8 14h8m-8 3h5"/>',
  chat: '<path d="M21 11a9 9 0 0 1-9 9H4l-3 2 2-6a9 9 0 1 1 18-5Z"/><path d="M8 10h8m-8 4h5"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/>',
  refresh: '<path d="M20 8a8 8 0 0 0-14-3L3 8m0-5v5h5m-4 8a8 8 0 0 0 14 3l3-3m0 5v-5h-5"/>',
  check: '<path d="m5 12 4 4L19 6"/>'
}
const svg = (name: string) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name] || icons.file}</svg>`
document.querySelectorAll<HTMLElement>('[data-icon]').forEach(el => { el.innerHTML = svg(el.dataset.icon!) })
const escape = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!))
const pathKey = (path: string) => path.replace(/\\/g, '/').replace(/\/$/, '').toLowerCase()
const key = (file: FileCandidate) => pathKey(file.realPath || file.path)
const bytes = (n: number | null) => n == null ? '大小未知' : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)
const saveHelp = '草稿与文件选择自动保存在当前工作区；不代表已回填。保存失败时可点击重试。'
const selectable = (c: FileCandidate) => c.exists && c.isRegularFile && c.uploadable && !c.isDirectory && c.kind !== 'blocked'
const dialog = (id: string) => $<HTMLDialogElement>(id)

const PINNED_WORKSPACE_STORAGE_KEY = 'awb.pinnedWorkspaceId'
function readPinnedWorkspaceId(): string | null {
  try {
    const value = window.sessionStorage.getItem(PINNED_WORKSPACE_STORAGE_KEY)
    return value && value.trim() ? value.trim() : null
  } catch {
    return null
  }
}
function writePinnedWorkspaceId(id: string | null) {
  try {
    if (id) window.sessionStorage.setItem(PINNED_WORKSPACE_STORAGE_KEY, id)
    else window.sessionStorage.removeItem(PINNED_WORKSPACE_STORAGE_KEY)
  } catch {
    // Ignore storage errors in restricted frames.
  }
}

let context: WorkspaceContext | null = null
let pinnedWorkspaceId: string | null = readPinnedWorkspaceId()
let workspaceList: WorkspaceSummary[] = []
let workspaceListLoading = false
let instance: WorkspaceInstance | null = null
let scope: ScopeResult | null = null
let candidates: FileCandidate[] = []
let epoch = 0
let contextSeq = 0
let scopeSeq = 0
let extractSeq = 0
let detailSeq = 0
let draftRevision = 0
let busy = ''
let backfillSendRequested = false
let activeOperationId: string | null = null
let backfillCancelling = false
let backfillProgress: BackfillProgress | null = null
let backfillRequestStarted = false
let pendingLocalCancel = false
let progressTimer: ReturnType<typeof setTimeout> | undefined
let filesBusy = false
let resolutionLoadingKey = ''
let resolutionConfig: ExtractFilesResult['resolution'] = null
let resolutionOwner = ''

function invalidateExtraction() {
  clearTimeout(extractTimer)
  extractSeq++
  filesBusy = false
  candidates = candidates.filter(candidate => candidate.source === 'manual')
  const owner = `${epoch}:${sourceSelectionKey(selectedSource())}`
  const changedSource = owner !== resolutionOwner
  if (changedSource) { resolutionConfig = null; resolutionLoadingKey = '' }
  resolutionOwner = owner
  renderResolution({ ok: true, workspaceId: instance?.workspaceId || '', candidates: [], durationMs: 0, resolution: resolutionConfig })
  if (changedSource) $('path-resolution').dataset.selection = ''
}
let refreshing = false
let globalRefreshing = false
let globalRefreshSeq = 0
let globalFeedbackTimer: ReturnType<typeof setTimeout> | undefined
let focusRefreshTimer: ReturnType<typeof setTimeout> | undefined
let source: { id: string; title: string; edited: boolean; kind?: 'workspace-agent' | 'bot-chat' } | null = null
let picker: 'agent' | 'gpt' | 'workspace' = 'agent'
let botCatalog: BotChatCatalogResult | null = null
let botCatalogLoading = false
let sourceSelectionSeq = 0
let pendingBotSendRetry: { targetKey: string; text: string; retryRequestId: string } | null = null
let saveTimer: ReturnType<typeof setTimeout> | undefined
let extractTimer: ReturnType<typeof setTimeout> | undefined
let saveQueue: Promise<void> = Promise.resolve()
let pendingPatch: InstanceUpdatePatch = {}
let saveError = false
let previewing = false
let destroyed = false
let activeView: 'handoff' | 'artifacts' | 'reverse' = 'handoff'
const disposables: { dispose(): void }[] = []
// Keep unacknowledged edits if the host switches workspace before storage replies.
const unsavedDrafts = new Map<string, InstanceUpdatePatch>()

// Capturing workspace + generation prevents late responses from contaminating another draft.
const ticket = () => ({ epoch, id: instance!.workspaceId })
const current = (t: ReturnType<typeof ticket>) => !destroyed && epoch === t.epoch && instance?.workspaceId === t.id
async function request<T>(name: string, input?: object, timeoutMs = 35000): Promise<T> {
  return await orca.plugin.request(name, input as never, { timeoutMs }) as T
}
function notice(id: string, text = '', tone = '') {
  const el = $(id)
  el.hidden = !text
  el.textContent = text
  if (id !== 'source-feedback') el.className = `inline-notice ${tone}`
}
function attachmentCandidate(a: SelectedAttachment): FileCandidate {
  return { path: a.path, realPath: a.realPath, name: a.name, exists: true, kind: a.fileType,
    ext: a.name.includes('.') ? `.${a.name.split('.').pop()}` : '', size: a.size, mtimeMs: a.mtimeMs,
    isDirectory: false, isRegularFile: true, symlink: false, previewable: ['markdown', 'json', 'text', 'code', 'log'].includes(a.fileType),
    uploadable: true, outsideWorkspace: a.outsideWorkspace, requiresConfirmation: a.outsideWorkspace, source: a.source || 'auto' }
}
function mergeFiles(...groups: FileCandidate[][]) {
  const map = new Map<string, FileCandidate>()
  for (const group of groups) for (const c of group) map.set(key(c), c)
  return [...map.values()]
}
function patch(changes: InstanceUpdatePatch) {
  if (!instance) return
  instance = { ...instance, ...changes }
  pendingPatch = { ...pendingPatch, ...changes }
  unsavedDrafts.set(instance.workspaceId, { ...unsavedDrafts.get(instance.workspaceId), ...changes })
  clearTimeout(saveTimer)
  $('save-state').textContent = '保存中…'
  saveTimer = setTimeout(() => void flushSave(), 280)
  render()
}
function flushSave(): Promise<void> {
  clearTimeout(saveTimer)
  if (!instance || !Object.keys(pendingPatch).length) return saveQueue
  const t = ticket()
  const changes = pendingPatch
  pendingPatch = {}
  saveQueue = saveQueue.then(async () => {
    try {
      await request('bridge.instance.update', { workspaceId: t.id, patch: changes })
      const cached = { ...unsavedDrafts.get(t.id) }
      for (const k of Object.keys(changes) as (keyof InstanceUpdatePatch)[]) {
        if (cached[k] === changes[k]) delete cached[k]
      }
      if (Object.keys(cached).length) unsavedDrafts.set(t.id, cached)
      else unsavedDrafts.delete(t.id)
      if (!current(t)) return
      saveError = false
      $('save-state').classList.remove('error')
      $('save-state').textContent = Object.keys(pendingPatch).length ? '保存中…' : '已保存'
      $('save-state').title = saveHelp
    } catch (error) {
      if (!current(t)) return
      // Newer local edits win over a failed earlier save.
      pendingPatch = { ...changes, ...pendingPatch }
      saveError = true
      $('save-state').classList.add('error')
      $('save-state').textContent = '保存失败 · 重试'
      $('save-state').title = errorText(error)
    }
  })
  return saveQueue
}
const agents = () => (scope?.cliAgents || []).filter(a => ['chat', 'structured', 'structured-chat'].includes(a.kind))
const legacyAiTab = (t: { browserPageId: string; url: string; title: string; worktreeId?: string; active?: boolean; loaded?: boolean }): AiTabInfo => ({
  ...t, platform: 'chatgpt', platformName: 'ChatGPT', kind: 'conversation',
  conversationTitle: t.title || '未命名对话', label: `ChatGPT · ${t.title || '未命名对话'}`, blank: false
})
const aiTabs = (): AiTabInfo[] => scope?.aiTabs || (scope?.chatgptTabs || []).map(legacyAiTab)
const botCatalogChats = (): BotChatInfo[] => (botCatalog?.ok ? dedupeBotChatsBySessionId(botCatalog.chats) : [])
const botCatalogBots = (): BotInfo[] => (botCatalog?.ok ? botCatalog.bots : [])
function findCatalogChat(selection: SelectedBotChat | null | undefined): BotChatInfo | undefined {
  if (!selection || !botCatalog?.ok) return undefined
  return botCatalog.chats.find(chat => chat.id === selection.sessionId && chat.botId === selection.botId)
}
function findCatalogBot(botId: string): BotInfo | undefined {
  if (!botCatalog?.ok) return undefined
  return botCatalog.bots.find(bot => bot.id === botId)
}
type SourceSelection =
  | { kind: 'workspace-agent'; sessionId: string; agent: (ReturnType<typeof agents>[number]) | undefined; stale: boolean }
  | { kind: 'bot-chat'; sessionId: string; selection: SelectedBotChat; live: BotChatInfo | undefined; bot: BotInfo | undefined; stale: boolean }
function selectedSource(): SourceSelection | null {
  if (!instance) return null
  const botSelection = instance.selectedBotChat ? normalizeSelectedBotChat(instance.selectedBotChat) : null
  if (botSelection) {
    const live = findCatalogChat(botSelection)
    const bot = findCatalogBot(botSelection.botId)
    return {
      kind: 'bot-chat',
      sessionId: botSelection.sessionId,
      selection: botSelection,
      live,
      bot,
      stale: Boolean(botCatalog?.ok && !live)
    }
  }
  if (instance.selectedAgentSessionId) {
    const agent = agents().find(a => a.orcaSessionId === instance!.selectedAgentSessionId)
    return { kind: 'workspace-agent', sessionId: instance.selectedAgentSessionId, agent, stale: !agent }
  }
  return null
}
function agentDisplayName(agent: { agent: string; title?: string } | undefined): string {
  return agent ? `${agent.agent === 'codex' ? 'Codex' : agent.agent} · ${agent.title || '未命名会话'}` : ''
}
function botChatDisplayName(botName: string, chat: { home?: boolean; homeOf?: string | null; title?: string | null }): string {
  return `${botName} · ${botChatLabel(chat)}`
}
function sourceDisplayName(src = selectedSource()): string {
  if (!src) return ''
  if (src.kind === 'workspace-agent') return agentDisplayName(src.agent)
  return botChatDisplayName(src.bot?.name || src.live?.botName || src.selection.botName, src.live ?? src.selection)
}
function sourceSelectionKey(src: SourceSelection | null): string {
  if (!src) return ''
  return src.kind === 'workspace-agent' ? `workspace:${src.sessionId}` : `bot:${src.selection.botId}:${src.sessionId}`
}
type TargetSelection =
  | { kind: 'web-ai'; tab: AiTabInfo }
  | { kind: 'bot-chat'; selection: SelectedBotChat; live: BotChatInfo | undefined; bot: BotInfo | undefined; stale: boolean }
function selectedTarget(): TargetSelection | null {
  if (!instance) return null
  const botSelection = instance.selectedBackfillBotChat ? normalizeSelectedBotChat(instance.selectedBackfillBotChat) : null
  if (botSelection) {
    const live = findCatalogChat(botSelection)
    const bot = findCatalogBot(botSelection.botId)
    return { kind: 'bot-chat', selection: botSelection, live, bot, stale: Boolean(botCatalog?.ok && !live) }
  }
  const tab = aiTabs().find(t => t.browserPageId === instance!.selectedChatGpt?.browserPageId && t.url === instance!.selectedChatGpt?.url)
  return tab ? { kind: 'web-ai', tab } : null
}
function targetBotDisplayName(target: Extract<TargetSelection, { kind: 'bot-chat' }>): string {
  return botChatDisplayName(target.bot?.name || target.live?.botName || target.selection.botName, target.live ?? target.selection)
}
function sourceSelectionWarning(): string {
  if (!instance) return ''
  if (instance.selectedBotChat) {
    const src = selectedSource()
    if (!src || src.kind !== 'bot-chat') return '来源 Bot 聊天选择无效，请重新选择。'
    if (src.stale) return '所选 Bot 聊天已失效或不可访问，请重新选择；草稿与附件已保留。'
    if (src.live?.closed) return '所选 Bot 聊天已关闭：可读取历史回复，但无法向其发送消息。'
    if (src.live?.paused || src.bot?.paused) return '所选 Bot 已暂停：仍可读取历史回复，但发送消息将被拒绝。'
    return ''
  }
  if (instance.selectedAgentSessionId) {
    const src = selectedSource()
    if (!src || src.kind !== 'workspace-agent' || !src.agent) return '来源会话已失效，请重新选择；草稿与附件已保留。'
  }
  return ''
}
function botTargetUnavailableReason(): string {
  if (!instance?.selectedBackfillBotChat) return ''
  const target = selectedTarget()
  if (!target || target.kind !== 'bot-chat') return '目标 Bot 聊天选择无效，请重新选择。'
  if (target.stale) return '目标 Bot 聊天已失效或不可访问，请重新选择；草稿与附件已保留。'
  if (target.live?.closed) return '目标 Bot 聊天已关闭，无法发送；请重新选择有效聊天（不会自动重开）。'
  if (target.live?.paused || target.bot?.paused) return '目标 Bot 已暂停，无法发送；请先在 Orca 中恢复 Bot。'
  if (instance.attachments.length > 0) return `本地 Bot 聊天仅支持发送正文，请先移除已选的 ${instance.attachments.length} 个附件后再发送。`
  return ''
}
const selectedTab = () => aiTabs().find(t => t.browserPageId === instance?.selectedChatGpt?.browserPageId && t.url === instance.selectedChatGpt.url)
const targetPlatformName = (tab = selectedTab()) => tab?.platformName || 'AI'
function syncViewVisibility() {
  const isHandoff = activeView === 'handoff'
  const isArtifacts = activeView === 'artifacts'
  const isReverse = activeView === 'reverse'
  $('tab-handoff').setAttribute('aria-selected', String(isHandoff))
  $('tab-artifacts').setAttribute('aria-selected', String(isArtifacts))
  const tabRev = document.getElementById('tab-reverse')
  if (tabRev) tabRev.setAttribute('aria-selected', String(isReverse))
  $('artifacts-view').hidden = !isArtifacts
  const revView = document.getElementById('reverse-view')
  if (revView) revView.hidden = !isReverse
  if (!isHandoff) {
    $('workspace').hidden = true
    $('handoff-footer').hidden = true
    $('initial-state').hidden = true
  } else if (instance) {
    $('workspace').hidden = false
    $('handoff-footer').hidden = false
    $('initial-state').hidden = true
  } else {
    $('workspace').hidden = true
    $('handoff-footer').hidden = true
    $('initial-state').hidden = false
  }
}
function render() {
  renderRefreshButtons()
  if (!instance) { syncViewVisibility(); return }
  const src = selectedSource()
  const target = selectedTarget()
  const resolutionKey = `${epoch}:${sourceSelectionKey(src)}`
  if ($('path-resolution').dataset.selection !== resolutionKey) {
    $('path-resolution').hidden = true
    if (src?.kind === 'bot-chat' && resolutionLoadingKey !== resolutionKey) {
      resolutionLoadingKey = resolutionKey
      const t = ticket()
      const seq = extractSeq
      void request<NonNullable<ExtractFilesResult['resolution']>>('bridge.files.resolution', { botChat: src.selection }).then(resolution => {
        if (current(t) && seq === extractSeq && resolutionKey === `${epoch}:${sourceSelectionKey(selectedSource())}`) renderResolution({ ok: true, workspaceId: t.id, candidates: [], durationMs: 0, resolution })
      }).catch(() => { if (resolutionLoadingKey === resolutionKey) resolutionLoadingKey = '' })
    }
  }
  const tab = target?.kind === 'web-ai' ? target.tab : undefined
  const botTarget = instance.selectedBackfillBotChat ? target?.kind === 'bot-chat' ? target : null : null
  const isBotTarget = Boolean(instance.selectedBackfillBotChat)
  const valid = scope?.ok === true
  const sourceStale = Boolean(instance.selectedBotChat)
    ? Boolean(src?.kind === 'bot-chat' && src.stale)
    : Boolean(instance.selectedAgentSessionId) && !(src?.kind === 'workspace-agent' && src.agent)
  $('app').setAttribute('aria-busy', String(Boolean(busy)))
  syncViewVisibility()
  const workspace = context?.displayName || scope?.workspace?.name || '当前工作区'
  const project = scope?.workspace?.project || workspace
  $('workspace-name').textContent = project
  $('workspace-name').title = [project, workspace !== project ? workspace : '', scope?.workspace?.path].filter(Boolean).join('\n')
  $('workspace-context').textContent = workspace
  $('workspace-context').title = [workspace, scope?.workspace?.path].filter(Boolean).join('\n')
  syncWorkspacePinIndicator()
  $<HTMLButtonElement>('workspace-switcher').disabled = Boolean(busy)
  document.title = `${project} · 交接工作台`
  const sourceName = sourceDisplayName(src)
  $('source-name').textContent = sourceName || (sourceStale ? (instance.selectedBotChat ? '来源 Bot 聊天已失效 · 重新选择' : '来源会话已失效 · 重新选择') : '选择本地会话')
  $('source-button').title = sourceName || '选择当前工作区或 Bot 聊天会话'
  const targetName = botTarget
    ? (botTarget.stale ? '目标 Bot 聊天已失效 · 重新选择' : targetBotDisplayName(botTarget))
    : tab ? tab.label : (instance.selectedChatGpt ? '目标 AI 对话已失效 · 重新选择' : '选择 AI 对话或 Bot 聊天')
  $('target-name').textContent = targetName
  $('target-button').title = botTarget
    ? (botTarget.stale ? '目标 Bot 聊天已失效' : `${targetBotDisplayName(botTarget)}\n本地 Bot Chat`)
    : tab ? `${tab.label}\n${tab.url}` : '选择当前工作区内的 AI 对话或本地 Bot 聊天'
  $<HTMLButtonElement>('source-button').disabled = Boolean(busy)
  $<HTMLButtonElement>('target-button').disabled = Boolean(busy)
  const sourceReadable = Boolean(src) && !sourceStale && (src?.kind === 'bot-chat' || Boolean(src?.kind === 'workspace-agent' && src.agent))
  $<HTMLButtonElement>('fetch-button').disabled = Boolean(busy) || !sourceReadable || !valid
  $('fetch-label').textContent = busy === 'fetch' ? '正在获取…' : '获取回复及文件'
  const autoSelect = $<HTMLInputElement>('auto-select-files')
  autoSelect.checked = instance.autoSelectFiles !== false
  autoSelect.disabled = Boolean(busy)
  const editor = $<HTMLTextAreaElement>('reply-editor')
  if (editor.value !== instance.replyDraft) editor.value = instance.replyDraft
  editor.readOnly = Boolean(busy)
  $('char-count').textContent = `${instance.replyDraft.length.toLocaleString()} 字符`
  $('draft-origin').textContent = source ? `${source.edited ? '已编辑 · ' : '来自 '}${source.title}` : '交接草稿'
  $('draft-origin').title = $('draft-origin').textContent || ''
  const selectedSourceId = src?.sessionId || ''
  const originMessages: string[] = []
  if (source && source.id !== selectedSourceId) originMessages.push('正文来自另一会话；切换来源不会替换草稿，点击获取后才会更新。')
  const selectionWarning = sourceSelectionWarning()
  if (selectionWarning) originMessages.push(selectionWarning)
  notice('origin-warning', originMessages.join(' '), 'warning')
  $('attachment-count').textContent = String(instance.attachments.length)
  const blocked = instance.attachments.some(a => a.outsideWorkspace && !a.confirmedOutside)
  const botUnavailable = botTargetUnavailableReason()
  const botReady = valid && Boolean(instance.replyDraft.trim()) && !blocked && !busy && !filesBusy && !botUnavailable && Boolean(botTarget)
  const ready = valid && tab && instance.replyDraft.trim() && !blocked && !busy && !filesBusy
  const backfilling = busy === 'backfill'
  const botSending = backfilling && isBotTarget
  $<HTMLButtonElement>('backfill-button').disabled = backfilling ? true : isBotTarget ? !botReady : !ready
  const sendButton = $<HTMLButtonElement>('backfill-send-button')
  sendButton.hidden = isBotTarget
  sendButton.disabled = backfilling ? (!activeOperationId || backfillCancelling) : !ready
  $('backfill-label').textContent = backfilling
    ? (botSending ? '正在发送到 Bot Chat…' : backfillProgress && backfillProgress.total > 0 ? `正在回填 ${backfillProgress.current}/${backfillProgress.total}…` : '正在回填…')
    : isBotTarget ? '发送到 Bot Chat' : (tab ? `回填到 ${tab.platformName}` : '回填到 AI')
  $('backfill-send-label').textContent = backfilling
    ? (backfillCancelling ? '正在取消…' : '取消操作')
    : '回填并发送'
  $('handoff-summary').textContent = instance.attachments.length ? `${instance.attachments.length} 个附件` : ''
  $('readiness').textContent = backfilling
    ? (botSending
        ? '正在发送正文到所选本地 Bot 聊天…'
        : backfillCancelling
          ? '正在取消，等待后台操作终止…'
          : (backfillSendRequested ? '正在回填正文并上传附件，成功后自动发送，请勿切换目标对话' : '正在填入正文并依次上传附件，请勿切换目标对话'))
    : busy ? '正在获取来源内容…' : filesBusy ? '正在处理关联文件…' : !valid ? '正在确认工作区范围，请在会话选择器中刷新重试' : blocked ? '请先确认工作区外附件' : isBotTarget
      ? (!botTarget ? '目标 Bot 聊天已失效或选择无效，请重新选择' : botUnavailable ? botUnavailable : !instance.replyDraft.trim() ? '获取 Bot 回复，或直接编写正文' : `已就绪 · 将正文发送到 ${botTarget ? targetBotDisplayName(botTarget) : 'Bot 聊天'}`)
      : !instance.replyDraft.trim() ? '获取 Agent 回复，或直接编写正文' : !tab ? '请选择一个可用的 AI 目标对话' : `已就绪 · 回填后请在 ${tab.platformName} 中检查并发送`
  $<HTMLButtonElement>('add-file-button').disabled = Boolean(busy) || filesBusy
  $<HTMLButtonElement>('confirm-file').disabled = Boolean(busy) || filesBusy
  $<HTMLButtonElement>('clear-draft').disabled = Boolean(busy) || filesBusy || !(instance.replyDraft || instance.attachments.length || candidates.length)
  renderFiles()
  if (previewing) renderPreview()
}
function renderFiles() {
  if (!instance) return
  const files = mergeFiles(candidates, instance.attachments.filter(a => !candidates.some(c => key(c) === pathKey(a.realPath))).map(attachmentCandidate)).filter(file => file.exists || file.source === 'manual')
  const attached = new Set(instance.attachments.map(a => pathKey(a.realPath)))
  $('files-empty').hidden = Boolean(files.length) || filesBusy
  $('files-toolbar').hidden = !files.length
  const eligible = files.filter(selectable)
  const n = eligible.filter(c => attached.has(key(c))).length
  const all = $<HTMLInputElement>('select-all')
  all.checked = eligible.length > 0 && n === eligible.length
  all.indeterminate = n > 0 && n < eligible.length
  all.disabled = Boolean(busy) || filesBusy || !eligible.length
  $('file-selection-summary').textContent = `已选 ${instance.attachments.length} / ${files.length}`
  $('file-list').innerHTML = files.map((c, index) => {
    const checked = attached.has(key(c))
    const meta = [bytes(c.size), !c.exists ? (c.reason === 'relative_base_ambiguous' ? '相对路径无法确定基准，请改用完整路径' : '文件不存在') : !selectable(c) ? c.reason || '不可上传' : c.outsideWorkspace ? checked ? '工作区外 · 已确认' : '工作区外 · 需确认' : c.source === 'manual' ? '手动添加' : '来自回复'].join(' · ')
    return `<div class="file-row ${selectable(c) ? '' : 'invalid'}"><input type="checkbox" aria-label="选择 ${escape(c.name)}" data-file-index="${index}" ${checked ? 'checked' : ''} ${busy || filesBusy || !selectable(c) && !checked ? 'disabled' : ''}><span class="file-symbol">${escape((c.ext || c.kind).replace('.', '').slice(0, 4))}</span><div class="file-copy"><span class="file-name" title="${escape(c.path)}">${escape(c.label || c.name)}</span><span class="file-meta" title="${escape(c.path)}">${escape(meta)}</span></div>${checked && c.previewable ? `<button class="icon-button preview-file" data-preview-index="${index}" aria-label="预览 ${escape(c.name)}" title="预览文件" ${busy || filesBusy ? 'disabled' : ''}>${svg('eye')}</button>` : `<button class="icon-button file-info" data-info-index="${index}" title="文件详情" aria-label="查看 ${escape(c.name)} 详情">${svg('file')}</button>`}</div>`
  }).join('')
  $('file-list').querySelectorAll<HTMLInputElement>('[data-file-index]').forEach(el => el.onchange = () => void toggleFile(files[Number(el.dataset.fileIndex)]))
  $('file-list').querySelectorAll<HTMLElement>('[data-preview-index]').forEach(el => el.onclick = () => void previewFile(files[Number(el.dataset.previewIndex)]))
  $('file-list').querySelectorAll<HTMLElement>('[data-info-index]').forEach(el => el.onclick = () => showFileInfo(files[Number(el.dataset.infoIndex)]))
}
function showDetail(title: string, kind: string, html: string) {
  detailSeq++
  $('detail-title').textContent = title
  $('detail-kind').textContent = kind
  $('detail-content').innerHTML = html
  bindMiddleEllipsisPaths($('detail-content'))
  $('detail-actions').hidden = true
  if (!dialog('detail-dialog').open) dialog('detail-dialog').showModal()
}
function showFileInfo(c: FileCandidate) {
  const status = c.reason === 'relative_base_ambiguous'
    ? '相对路径无法确定解析基准（Bot 聊天所属工作区与当前项目工作区不同），未自动解析；请使用完整路径或手动添加。'
    : c.reason || (selectable(c) ? '可上传' : '不可上传')
  showDetail(c.name, 'FILE DETAILS', `<dl><dt>完整路径</dt><dd><span class="path-middle" data-middle-path="${escape(c.path)}" title="${escape(c.path)}">${escape(c.path)}</span></dd><dt>文件类型</dt><dd>${escape(c.kind)}</dd><dt>大小</dt><dd>${bytes(c.size)}</dd><dt>状态</dt><dd>${escape(status)}</dd></dl>`)
}
async function previewFile(c: FileCandidate) {
  if (!instance || busy || filesBusy) return
  const a = instance.attachments.find(a => pathKey(a.realPath) === key(c))
  if (!a) return
  const t = ticket()
  showDetail(c.name, 'FILE PREVIEW', '<p class="subtle">正在读取文件…</p>')
  const sequence = detailSeq
  try {
    const result = await request<FilePreviewResult>('bridge.files.preview', { workspaceId: t.id, path: a.realPath, confirmOutside: a.confirmedOutside })
    if (!current(t) || sequence !== detailSeq || !dialog('detail-dialog').open) return
    if (result.status === 'ok') {
      const body = result.previewKind === 'markdown' ? markdown(result.content) : `<pre>${escape(result.previewKind === 'json' ? prettyJson(result.content) : result.content)}</pre>`
      $('detail-content').innerHTML = `<p class="subtle">${bytes(result.file.size)} · ${escape(result.file.path)}${result.truncated ? ' · 已截断显示' : ''}</p><div class="prose">${body}</div>`
    } else $('detail-content').textContent = result.message
  } catch (error) { if (current(t) && sequence === detailSeq && dialog('detail-dialog').open) $('detail-content').textContent = errorText(error) }
}
function prettyJson(text: string) { try { return JSON.stringify(JSON.parse(text), null, 2) } catch { return text } }
// Preview never executes HTML or embeds remote content from an Agent reply.
function markdown(text: string): string {
  return text.split(/(```[^\n]*\n[\s\S]*?```)/g).map(part => part.startsWith('```')
    ? `<pre>${escape(part.replace(/^```[^\n]*\n/, '').replace(/```$/, ''))}</pre>`
    : part.split(/\n\s*\n/).map(p => /^#{1,6} /.test(p) ? `<h3>${escape(p.replace(/^#{1,6} /, ''))}</h3>` : `<p>${escape(p)}</p>`).join('')).join('')
}
function renderPreview() { $('reply-preview').innerHTML = instance?.replyDraft ? markdown(instance.replyDraft) : '<p class="subtle">暂无正文可预览</p>' }

function currentWorkspaceId(): string {
  return instance?.workspaceId || context?.workspaceId || ''
}
function activeScopeMode(): { scopeMode: 'bound_worktree' } | Record<string, never> {
  return pinnedWorkspaceId ? { scopeMode: 'bound_worktree' } : {}
}
function syncWorkspacePinIndicator() {
  const pinned = Boolean(pinnedWorkspaceId)
  const badge = document.getElementById('workspace-pin-badge')
  if (badge) badge.hidden = !pinned
  const dot = document.getElementById('workspace-dot')
  if (dot) dot.classList.toggle('is-pinned', pinned)
}
async function refreshWorkspaceList(): Promise<WorkspaceSummary[]> {
  if (workspaceListLoading) return workspaceList
  workspaceListLoading = true
  renderRefreshButtons()
  try {
    const res = await request<WorkspaceListResult>('bridge.workspace.list')
    workspaceList = Array.isArray(res?.workspaces) ? res.workspaces : []
    if (dialog('session-dialog').open && picker === 'workspace') renderSessions()
    return workspaceList
  } catch (error) {
    if (dialog('session-dialog').open && picker === 'workspace') {
      $('session-footnote').textContent = `工作区列表读取失败：${sanitizeRefreshError(error)}`
    }
    return workspaceList
  } finally {
    workspaceListLoading = false
    renderRefreshButtons()
  }
}
function sanitizeRefreshError(error: unknown): string {
  let text = errorText(error)
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer <已脱敏>')
    .replace(/(?:[A-Za-z]:\\|\/Users\/|\/home\/)[^\s"'`,;)]+/g, '<本地路径>')
    .replace(/\s+/g, ' ')
    .trim()
  if (text.length > 160) text = `${text.slice(0, 157)}…`
  return text || '未知错误'
}
function hideGlobalFeedback() {
  clearTimeout(globalFeedbackTimer)
  globalFeedbackTimer = undefined
  const el = document.getElementById('global-refresh-feedback')
  if (el) { el.hidden = true; el.textContent = ''; el.className = 'global-refresh-feedback' }
}
function showGlobalFeedback(text: string, tone: 'success' | 'warning' | 'error' = 'success', durationMs = 2600) {
  const el = document.getElementById('global-refresh-feedback')
  if (!el) return
  clearTimeout(globalFeedbackTimer)
  el.hidden = false
  el.textContent = text
  el.className = `global-refresh-feedback ${tone}`
  globalFeedbackTimer = setTimeout(() => { if (el.textContent === text) hideGlobalFeedback() }, durationMs)
}
function renderRefreshButtons() {
  const refreshBusy = refreshing || globalRefreshing
  for (const id of ['refresh-source', 'refresh-target', 'refresh-sessions']) {
    const el = document.getElementById(id) as HTMLButtonElement | null
    if (!el) continue
    const isWorkspacePicker = id === 'refresh-sessions' && dialog('session-dialog').open && picker === 'workspace'
    el.disabled = isWorkspacePicker ? workspaceListLoading || Boolean(busy) : (refreshBusy || Boolean(busy) || !instance)
    const innerSpin = isWorkspacePicker ? workspaceListLoading : (refreshing && !globalRefreshing)
    el.classList.toggle('is-refreshing', innerSpin)
    el.setAttribute('aria-busy', String(innerSpin))
  }
  const globalBtn = document.getElementById('refresh-all-button') as HTMLButtonElement | null
  if (globalBtn) {
    globalBtn.disabled = globalRefreshing || refreshing
    globalBtn.classList.toggle('is-refreshing', globalRefreshing)
    globalBtn.setAttribute('aria-busy', String(globalRefreshing))
    globalBtn.title = globalRefreshing ? '正在刷新会话与状态' : '刷新会话与状态'
  }
}
interface ScopeRefreshOutcome { ok: boolean; cancelled?: boolean; skipped?: boolean; error?: string }
function botCatalogFailure(error: unknown): BotChatCatalogResult {
  return {
    ok: false,
    supported: true,
    bots: [],
    chats: [],
    errors: [],
    errorCode: 'bot_catalog_failed',
    message: sanitizeRefreshError(error)
  }
}
async function refreshBotCatalog(): Promise<BotChatCatalogResult> {
  try {
    return normalizeBotCatalogResult(await request<BotChatCatalogResult>('bridge.botChats.list', {}, 20000))
  } catch (error) {
    return botCatalogFailure(error)
  }
}
async function refreshScope(light = true, options: { lockHeld?: boolean } = {}): Promise<ScopeRefreshOutcome> {
  if (!options.lockHeld) {
    if (refreshing) return { ok: false, skipped: true }
    refreshing = true
  }
  const seq = ++scopeSeq
  const epochAtStart = epoch
  const wsId = currentWorkspaceId()
  botCatalogLoading = true
  renderRefreshButtons()
  if (dialog('session-dialog').open) renderSessions()
  try {
    if (!wsId) throw new Error('当前未连接工作区')
    const [result, nextBotCatalog] = await Promise.all([
      request<ScopeResult>('bridge.scope.targets', { workspaceId: wsId, light }, 45000),
      refreshBotCatalog()
    ])
    if (destroyed || seq !== scopeSeq || epoch !== epochAtStart || currentWorkspaceId() !== wsId) {
      return { ok: false, cancelled: true }
    }
    botCatalog = nextBotCatalog
    if (!result.ok) throw new Error(result.message || '无法读取当前工作区的会话')
    scope = result
    // Match the old panel's single-candidate defaults; keep stale saved selections visible.
    if (instance) {
      const defaults: InstanceUpdatePatch = {}
      if (!instance.selectedBotChat && !instance.selectedAgentSessionId && agents().length === 1) {
        defaults.selectedAgentSessionId = agents()[0].orcaSessionId
      }
      if (!instance.selectedBackfillBotChat && !instance.selectedChatGpt && aiTabs().length === 1) {
        const tab = aiTabs()[0]
        defaults.selectedChatGpt = { browserPageId: tab.browserPageId, url: tab.url }
      }
      if (Object.keys(defaults).length) patch(defaults)
    }
    notice('source-feedback', result.cliAgentsError || result.tabsError || '')
    render()
    if (dialog('session-dialog').open) renderSessions()
    void artifactsView.onTabsUpdated()
    if (reverseView) void reverseView.onTabsUpdated()
    return { ok: true }
  } catch (error) {
    if (!destroyed && seq === scopeSeq && epoch === epochAtStart && currentWorkspaceId() === wsId) {
      const message = sanitizeRefreshError(error)
      notice('source-feedback', `会话列表更新失败：${message}。可在选择器中刷新重试。`)
      if (dialog('session-dialog').open) $('session-footnote').textContent = message
      return { ok: false, error: message }
    }
    return { ok: false, cancelled: true }
  } finally {
    botCatalogLoading = false
    if (!options.lockHeld && seq === scopeSeq) {
      refreshing = false
      renderRefreshButtons()
    }
    if (dialog('session-dialog').open) renderSessions()
  }
}
async function refreshAll() {
  clearTimeout(focusRefreshTimer)
  focusRefreshTimer = undefined
  if (globalRefreshing || refreshing) return
  const runId = ++globalRefreshSeq
  globalRefreshing = true
  refreshing = true
  hideGlobalFeedback()
  renderRefreshButtons()
  try {
    // Persist pending draft edits before replaying workspace state; never discard on failure.
    if (instance && !busy) await flushSave()
    if (destroyed || runId !== globalRefreshSeq) return
    // Re-confirm the focused workspace and restore its workbench instance when needed.
    await loadWorkspace({ skipScopeRefresh: true, preserveRefreshLock: true })
    if (destroyed || runId !== globalRefreshSeq) return
    const wsId = currentWorkspaceId()
    if (!wsId) {
      showGlobalFeedback('刷新失败：当前未连接工作区。', 'error', 3600)
      return
    }
    // Fresh mapping + fresh Agent/ChatGPT session lists, updating handoff and active views.
    const outcome = await refreshScope(false, { lockHeld: true })
    if (destroyed || runId !== globalRefreshSeq) return
    if (outcome.cancelled) return
    if (!outcome.ok) {
      showGlobalFeedback(`刷新失败：${sanitizeRefreshError(outcome.error || '无法读取当前工作区的会话')}`, 'error', 3600)
      return
    }
    const src = selectedSource()
    const target = selectedTarget()
    const staleAgent = Boolean(instance?.selectedBotChat)
      ? Boolean(botCatalog?.ok && src?.kind === 'bot-chat' && src.stale)
      : Boolean(instance?.selectedAgentSessionId) && !(src?.kind === 'workspace-agent' && src.agent)
    const staleBotTarget = Boolean(instance?.selectedBackfillBotChat) && Boolean(botCatalog?.ok && target?.kind === 'bot-chat' && target.stale)
    const staleChat = !instance?.selectedBackfillBotChat && Boolean(instance?.selectedChatGpt) && !selectedTab()
    const partialParts: string[] = []
    if (scope?.cliAgentsError) partialParts.push(scope.cliAgentsError)
    if (scope?.tabsError) partialParts.push(scope.tabsError)
    if (botCatalog && botCatalog.supported && (!botCatalog.ok || botCatalog.errors.length > 0)) {
      partialParts.push(botCatalog.message || (botCatalog.errors[0]?.message ?? 'Bot 聊天列表读取不完整'))
    }
    const partialError = partialParts.join('；')
    if (staleAgent || staleChat || staleBotTarget) {
      const parts: string[] = []
      if (staleAgent) parts.push(instance?.selectedBotChat ? '原选择的 Bot 聊天已失效' : '原选择的 Agent 会话已失效')
      if (staleChat) parts.push('原选择的 AI 对话已失效')
      if (staleBotTarget) parts.push('原选择的 Bot 回填目标已失效')
      showGlobalFeedback(`${parts.join('，')}，请重新选择；草稿与附件已保留。`, 'warning', 4200)
    } else if (partialError) {
      showGlobalFeedback(`已刷新，但部分会话读取失败：${sanitizeRefreshError(partialError)}`, 'warning', 3600)
    } else {
      const botCount = botCatalogChats().length
      showGlobalFeedback(`已刷新：${agents().length} 个 Agent 会话，${botCount} 个 Bot 聊天，${aiTabs().length} 个 AI 对话`, 'success', 2400)
    }
  } catch (error) {
    if (runId === globalRefreshSeq && !destroyed) {
      showGlobalFeedback(`刷新失败：${sanitizeRefreshError(error)}`, 'error', 3600)
    }
  } finally {
    if (runId === globalRefreshSeq) {
      globalRefreshing = false
      refreshing = false
      renderRefreshButtons()
    }
  }
}
function openPicker(kind: 'agent' | 'gpt' | 'workspace') {
  picker = kind
  if (kind === 'workspace') {
    $('session-kind').textContent = 'WORKSPACES'
    $('session-title').textContent = '切换 / 锁定面板工作区'
    $<HTMLInputElement>('session-search').placeholder = '搜索项目名或路径…'
  } else {
    $('session-kind').textContent = kind === 'agent' ? 'LOCAL SESSIONS' : 'DESTINATION'
    $('session-title').textContent = kind === 'agent' ? '选择本地会话' : '选择目标对话'
    $<HTMLInputElement>('session-search').placeholder = kind === 'agent' ? '搜索当前工作区会话或 Bot 聊天…' : '搜索 AI 对话或 Bot 聊天…'
  }
  $<HTMLInputElement>('session-search').value = ''
  renderSessions()
  dialog('session-dialog').showModal()
  $<HTMLInputElement>('session-search').focus()
  if (kind === 'workspace') void refreshWorkspaceList()
  else void refreshScope()
}
function selectionFromBotChat(chat: BotChatInfo): SelectedBotChat {
  return {
    botId: chat.botId,
    botName: chat.botName,
    sessionId: chat.id,
    home: chat.home,
    homeOf: chat.homeOf,
    title: chat.title
  }
}
function botChatGroupHtml(pickerKind: 'agent' | 'gpt', query: string): { html: string; count: number } {
  const title = '<div class="session-section-title">Bot 聊天</div>'
  if (botCatalogLoading && !botCatalog) {
    return { html: `${title}<div class="session-group-hint">正在读取 Bot 与聊天列表…</div>`, count: 0 }
  }
  if (!botCatalog) {
    return { html: `${title}<div class="session-group-hint">尚未读取 Bot 聊天列表，点击刷新重试。</div>`, count: 0 }
  }
  if (!botCatalog.supported) {
    return { html: `${title}<div class="session-group-hint">当前 Orca 版本暂不支持 Bot 聊天接口，已保留原有会话列表。</div>`, count: 0 }
  }
  if (!botCatalog.ok) {
    return { html: `${title}<div class="session-group-hint warning">Bot 聊天列表读取失败：${escape(sanitizeRefreshError(botCatalog.message || '未知错误'))}</div>`, count: 0 }
  }
  const bots = botCatalogBots()
  const chats = botCatalogChats()
  const sourceBot = pickerKind === 'agent' && instance?.selectedBotChat ? normalizeSelectedBotChat(instance.selectedBotChat) : null
  const targetBot = pickerKind === 'gpt' && instance?.selectedBackfillBotChat ? normalizeSelectedBotChat(instance.selectedBackfillBotChat) : null
  let count = 0
  const parts: string[] = []
  for (const bot of bots) {
    const botChats = chats.filter((chat) => chat.botId === bot.id)
    const botMatches = !query || `${bot.name} ${bot.agent}`.toLocaleLowerCase().includes(query)
    const matchedChats = botChats.filter((chat) => botMatches || `${botChatLabel(chat)} ${chat.title || ''}`.toLocaleLowerCase().includes(query))
    if (query && !botMatches && matchedChats.length === 0) continue
    if (query && matchedChats.length === 0 && !botMatches) continue
    const chatsToShow = botMatches ? botChats : matchedChats
    if (query && chatsToShow.length === 0) continue
    count += chatsToShow.length
    const rows = chatsToShow.map((chat) => {
      const selected = pickerKind === 'agent'
        ? Boolean(sourceBot && sourceBot.botId === chat.botId && sourceBot.sessionId === chat.id)
        : Boolean(targetBot && targetBot.botId === chat.botId && targetBot.sessionId === chat.id)
      const label = botChatLabel(chat)
      const metaParts = [chat.home ? '主聊天' : '普通聊天']
      if (chat.closed) metaParts.push('已关闭')
      if (chat.paused) metaParts.push('Bot 已暂停')
      if (chat.self) metaParts.push('当前聊天')
      const meta = metaParts.join(' · ')
      return `<button class="session-option bot-chat-option" title="${escape(`${bot.name} · ${label}\n${meta}`)}" aria-current="${selected}" data-session="${escape(chat.id)}" data-session-kind="bot" data-bot-id="${escape(chat.botId)}"><span class="session-symbol bot">${svg('agent')}</span><span class="option-copy"><span class="option-title" title="${escape(label)}">${escape(label)}</span><span class="option-meta">${escape(meta)}</span></span>${selected ? svg('check') : ''}</button>`
    }).join('')
    parts.push(`<div class="session-bot-group"><div class="session-bot-name"><span>${escape(bot.name)}</span>${bot.paused ? '<span class="bot-state-badge">已暂停</span>' : ''}</div>${rows || '<div class="session-group-hint">暂无聊天。</div>'}</div>`)
  }
  const body = parts.join('') || '<div class="session-group-hint">未发现 Bot 聊天。</div>'
  const errors = botCatalog.errors.length
    ? `<div class="session-group-hint warning">${escape(botCatalog.errors.map((item) => `${item.botName}：${item.message}`).join('；'))}</div>`
    : ''
  return { html: `${title}${body}${errors}`, count }
}
function renderSessions() {
  const query = $<HTMLInputElement>('session-search').value.toLocaleLowerCase().trim()
  if (picker === 'workspace') {
    const followRow = {
      id: '__follow_active__',
      title: '跟随主窗口当前工作区（默认）',
      meta: '单窗口使用时推荐；独立新窗口请手动选择下方具体项目',
      selected: !pinnedWorkspaceId
    }
    const wsRows = workspaceList.map(w => ({
      id: w.id,
      title: w.project ? (w.name && w.name !== w.project ? `${w.project} · ${w.name}` : w.project) : (w.name || w.path),
      meta: [w.branch ? `[${w.branch}]` : '', w.path].filter(Boolean).join(' '),
      selected: pinnedWorkspaceId === w.id
    }))
    const filtered = [followRow, ...wsRows].filter(row => `${row.title} ${row.meta}`.toLocaleLowerCase().includes(query))
    $('session-list').innerHTML = filtered.map(row => `<button class="session-option" title="${escape(`${row.title}\n${row.meta}`)}" aria-current="${row.selected}" data-session="${escape(row.id)}"><span class="session-symbol">${svg('bridge')}</span><span class="option-copy"><span class="option-title" title="${escape(row.title)}">${escape(row.title)}</span><span class="option-meta" title="${escape(row.meta)}">${escape(row.meta)}</span></span>${row.selected ? svg('check') : ''}</button>`).join('') || '<div class="list-empty">没有匹配的工作区，试试其他关键词。</div>'
    $('session-footnote').textContent = workspaceListLoading
      ? '正在加载工作区列表…'
      : `${workspaceList.length} 个工作区 · 锁定仅对当前窗口面板生效`
    $('session-list').querySelectorAll<HTMLElement>('[data-session]').forEach(el => el.onclick = () => {
      if (busy) return
      const chosen = el.dataset.session!
      const nextPinned = chosen === '__follow_active__' ? null : chosen
      const changed = pinnedWorkspaceId !== nextPinned
      pinnedWorkspaceId = nextPinned
      writePinnedWorkspaceId(nextPinned)
      syncWorkspacePinIndicator()
      dialog('session-dialog').close()
      if (changed) {
        void loadWorkspace().then(() => {
          void artifactsView.onWorkspaceChanged()
          void reverseView?.onWorkspaceChanged()
        })
      }
    })
    return
  }
  const botSelection = instance?.selectedBotChat ? normalizeSelectedBotChat(instance.selectedBotChat) : null
  const targetBotSelection = instance?.selectedBackfillBotChat ? normalizeSelectedBotChat(instance.selectedBackfillBotChat) : null
  const botChats = botCatalogChats()
  const botSessionIds = new Set(botChats.map((chat) => chat.id))
  const botGroup = botChatGroupHtml(picker, query)
  const groupTitle = picker === 'agent' ? '当前工作区' : 'AI 对话'
  const workspaceRows = picker === 'agent'
    ? agents().filter((a) => !botSessionIds.has(a.orcaSessionId)).map((a) => {
        const rowKey = `workspace:${a.orcaSessionId}`
        const title = a.title || '未命名会话'
        const meta = a.agent
        const haystack = `${title} ${meta}`.toLocaleLowerCase()
        return { rowKey, id: a.orcaSessionId, kind: 'workspace' as const, title, meta, status: a.state, icon: 'agent' as const,
          selected: !botSelection && a.orcaSessionId === instance?.selectedAgentSessionId, haystack }
      })
    : aiTabs().map((t) => {
        const rowKey = `ai:${t.browserPageId}:${t.url}`
        const haystack = `${t.label} ${t.url}`.toLocaleLowerCase()
        return { rowKey, id: t.browserPageId, kind: 'ai' as const, title: t.label, meta: t.url, status: '', icon: 'chat' as const,
          selected: !targetBotSelection && t.browserPageId === instance?.selectedChatGpt?.browserPageId && t.url === instance?.selectedChatGpt?.url, haystack }
      })
  const visibleRows = workspaceRows.filter((row) => !query || row.haystack.includes(query))
  const statusLabel = (status: string) => ({ working: '执行中', done: '已结束', waiting: '等待中', blocked: '需处理' } as Record<string, string>)[status] || status
  const rowHtml = (row: typeof visibleRows[number]) => `<button class="session-option" title="${escape(`${row.title}\n${row.meta}`)}" aria-current="${row.selected}" data-session="${escape(row.id)}" data-session-kind="${row.kind}"><span class="session-symbol ${row.icon === 'chat' ? 'gpt' : ''}">${svg(row.icon)}</span><span class="option-copy"><span class="option-title" title="${escape(row.title)}">${escape(row.title)}</span><span class="option-meta">${row.status ? `<span class="status-dot ${escape(row.status)}"></span>${escape(statusLabel(row.status))} · ` : ''}${escape(row.meta)}</span></span>${row.selected ? svg('check') : ''}</button>`
  const emptyWorkspace = query
    ? '<div class="session-group-hint">没有匹配的会话。</div>'
    : picker === 'agent'
      ? '<div class="session-empty-hint">当前工作区暂无 Chat Agent 会话。<br>先在 Orca 中打开 Agent（新建的空白 Agent 需先发送一条消息激活），再刷新列表。</div>'
      : '<div class="session-empty-hint">当前工作区暂无 AI 对话。<br>先在 Orca 浏览器打开 ChatGPT、Gemini、DeepSeek、Kimi 或豆包的聊天页面，再刷新列表。</div>'
  $('session-list').innerHTML = `<div class="session-section-title">${groupTitle}</div>${visibleRows.map(rowHtml).join('') || emptyWorkspace}${botGroup.html}`
  $('session-footnote').textContent = picker === 'agent'
    ? `${visibleRows.length} 个当前工作区会话 · ${botGroup.count} 个 Bot 聊天 · 仅显示当前工作区与 Bot 聊天`
    : `${visibleRows.length} 个 AI 对话 · ${botGroup.count} 个 Bot 聊天`
  $('session-list').querySelectorAll<HTMLElement>('[data-session-kind]').forEach(el => el.onclick = () => {
    if (!instance || busy) return
    const kind = el.dataset.sessionKind
    const id = el.dataset.session || ''
    const previousSourceKey = sourceSelectionKey(selectedSource())
    if (picker === 'agent') {
      if (kind === 'bot') {
        const botId = el.dataset.botId || ''
        const chat = botCatalogChats().find((item) => item.id === id && item.botId === botId)
        if (chat) {
          sourceSelectionSeq++
          patch({ selectedBotChat: selectionFromBotChat(chat), selectedAgentSessionId: null })
        }
      } else {
        sourceSelectionSeq++
        patch({ selectedAgentSessionId: id, selectedBotChat: null })
      }
      notice('source-feedback')
      if (previousSourceKey !== sourceSelectionKey(selectedSource())) {
        invalidateExtraction()
        candidates = candidates.filter(candidate => candidate.source === 'manual')
        patch({ attachments: instance.attachments.filter(attachment => attachment.source === 'manual') })
      }
    } else {
      pendingBotSendRetry = null
      if (kind === 'bot') {
        const botId = el.dataset.botId || ''
        const chat = botCatalogChats().find((item) => item.id === id && item.botId === botId)
        if (chat) patch({ selectedBackfillBotChat: selectionFromBotChat(chat), selectedChatGpt: null })
      } else {
        const tab = aiTabs().find((item) => item.browserPageId === id)
        if (tab) patch({ selectedChatGpt: { browserPageId: tab.browserPageId, url: tab.url }, selectedBackfillBotChat: null })
      }
      notice('backfill-feedback')
    }
    dialog('session-dialog').close()
  })
}

function renderResolution(result: ExtractFilesResult) {
  const box = $('path-resolution')
  const src = selectedSource()
  resolutionOwner = `${epoch}:${sourceSelectionKey(src)}`
  resolutionConfig = result.resolution
  box.dataset.selection = resolutionOwner
  box.hidden = false
  const groups = new Map<string, FileCandidate[]>()
  for (const file of result.candidates) {
    if (!file.reason || file.uploadable || file.isDirectory) continue
    const group = groups.get(file.reason) || []
    group.push(file); groups.set(file.reason, group)
  }
  const labels: Record<string, string> = { relative_base_ambiguous: '相对路径待解析', file_not_found: '文件不存在', broken_link_or_inaccessible: '路径不可访问', symlink_escape: '路径越界' }
  const pending = groups.has('relative_base_ambiguous')
  const config = result.resolution
  const button = (id: string, label: string) => `<button type="button" class="resolution-action" id="${id}">${label}</button>`
  const menu = `<details class="resolution-menu"><summary title="解析目录设置" aria-label="解析目录设置">···</summary><div>${button('resolve-other', config?.path ? '更改目录' : '选择目录')}${config?.path ? button('resolve-reset', '恢复自动模式') : button('resolve-project', '使用当前项目目录')}</div></details>`
  const name = config?.path?.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || config?.path
  const directory = src?.kind === 'bot-chat' ? config?.path
    ? `<div class="resolution-directory"><span title="${escape(`${config.path} · ${config.source === 'project' ? '用户指定当前项目' : '用户选择'}`)}">${svg('file')} ${escape(name)}</span>${menu}</div>${config.valid ? '' : '<div class="resolution-invalid">解析目录已失效，请更改目录。</div>'}`
    : !pending ? `<div class="resolution-idle">${menu}</div>` : '' : ''
  const issues = [...groups].map(([reason, files]) => `<details class="resolution-issue"><summary><span>${files.length} 项${escape(labels[reason] || reason)}</span><span>查看详情</span></summary>${files.map(file => `<p>${escape(file.path)}：${escape(labels[reason] || reason)}</p>`).join('')}</details>`).join('')
  box.innerHTML = directory + issues + (src?.kind === 'bot-chat' && pending && !config?.path ? `<div class="resolution-actions">${button('resolve-project', '使用当前项目目录')}${button('resolve-other', '选择目录')}</div>` : '')
  box.hidden = !box.innerHTML
  if (src?.kind !== 'bot-chat') return
  const t = ticket(), selectionKey = sourceSelectionKey(src)
  const change = async (action: string) => {
    try {
      invalidateExtraction()
      const result = await request<{ cancelled?: boolean; ok?: boolean; message?: string }>('bridge.files.resolution', { botChat: src.selection, action, ...(action === 'set' ? { path: scope?.workspace?.path, source: 'project' } : {}) }, 190000)
      if (!current(t) || selectionKey !== sourceSelectionKey(selectedSource())) return
      if (result.ok === false) throw new Error(result.message || '目录选择失败')
      await extractFiles(instance!.replyDraft, 'refresh')
    } catch (error) { if (current(t)) notice('file-feedback', errorText(error), 'error') }
  }
  for (const [id, action] of [['resolve-project', 'set'], ['resolve-other', 'pick'], ['resolve-reset', 'reset']]) {
    const control = document.getElementById(id)
    if (control) control.onclick = () => void change(action)
  }
}
async function extractFiles(text: string, mode: 'refresh' | 'merge' = 'merge') {
  if (!instance) return
  const t = ticket(), seq = ++extractSeq
  const previous = candidates
  const selectionKey = sourceSelectionKey(selectedSource())
  let autoSelectItems: { path: string; source: 'auto' }[] = []
  const sourceKind = selectedSource()?.kind === 'bot-chat' ? 'bot-chat' : source?.kind === 'bot-chat' ? 'bot-chat' : 'workspace-agent'
  filesBusy = true
  render()
  try {
    const src = selectedSource()
    const result = await request<ExtractFilesResult>('bridge.files.extract', { workspaceId: t.id, text, sourceKind, ...(src?.kind === 'bot-chat' ? { botChat: src.selection } : {}) })
    if (!current(t) || seq !== extractSeq || selectionKey !== sourceSelectionKey(selectedSource())) return
    if (!result.ok) throw new Error(result.message || '识别文件失败')
    const selected = new Set(instance!.attachments.map(a => pathKey(a.realPath)))
    const base = mode === 'refresh' ? previous.filter(c => c.source === 'manual') : previous.filter(c => c.source === 'manual' || selected.has(key(c)))
    const manual = instance!.attachments.filter(a => a.source === 'manual').map(attachmentCandidate)
    candidates = mergeFiles(base, manual, result.candidates)
    if (mode === 'refresh') {
      const reconciled = reconcileExtractedFiles({
        detected: result.candidates,
        currentAttachments: instance!.attachments,
        autoSelect: instance!.autoSelectFiles !== false,
        mode
      })
      autoSelectItems = reconciled.autoSelectCandidates.map(candidate => ({ path: candidate.path, source: 'auto' as const }))
      patch({ attachments: reconciled.attachments })
    }
    renderResolution(result)
    notice('file-feedback', '')
  } catch (error) { if (current(t) && seq === extractSeq) notice('file-feedback', `文件识别失败：${errorText(error)}`, 'error') }
  finally {
    if (current(t) && seq === extractSeq) {
      filesBusy = false
      render()
      if (autoSelectItems.length) await authorizeFiles(autoSelectItems)
    }
  }
}
async function fetchReply() {
  const src = selectedSource()
  if (!instance || !src || busy) return
  if (src.stale || (src.kind === 'workspace-agent' && !src.agent)) {
    notice('source-feedback', sourceSelectionWarning() || '来源会话已失效，请重新选择。', 'error')
    return
  }
  // Draft replacement is reviewable; never discard user edits on an accidental fetch.
  if (instance.replyDraft.trim() && (source?.edited || !source)) {
    confirmAction('替换当前正文？', '获取最新回复将替换当前正文。手动添加的附件会保留。', '获取并替换', () => void performFetch())
  } else await performFetch()
}
async function performFetch() {
  const src = selectedSource()
  if (!instance || !src || busy) return
  if (src.stale || (src.kind === 'workspace-agent' && !src.agent)) {
    notice('source-feedback', sourceSelectionWarning() || '来源会话已失效，请重新选择。', 'error')
    return
  }
  const t = ticket()
  const selectionSeq = sourceSelectionSeq
  const selectionKey = sourceSelectionKey(src)
  const sessionId = src.kind === 'workspace-agent' ? src.agent!.orcaSessionId : src.selection.sessionId
  const selectedLabel = sourceDisplayName(src)
  busy = 'fetch'; render(); notice('source-feedback')
  clearTimeout(extractTimer); extractSeq++
  invalidateExtraction()
  try {
    const result = src.kind === 'bot-chat'
      ? await request<AgentReadResult>('bridge.agent.read', {
          workspaceId: t.id,
          agentSessionId: sessionId,
          botChat: src.selection,
          limit: 50,
          ...activeScopeMode()
        })
      : await request<AgentReadResult>('bridge.agent.read', { workspaceId: t.id, agentSessionId: sessionId, limit: 50, ...activeScopeMode() })
    if (!current(t) || selectionSeq !== sourceSelectionSeq || sourceSelectionKey(selectedSource()) !== selectionKey) return
    if (!result.ok) throw new Error(result.message || '获取回复失败')
    if (result.agentSessionId && result.agentSessionId !== sessionId) throw new Error('返回的会话与当前选择不一致，已忽略。')
    const latest = result.messages[0]
    if (!latest) {
      if (src.kind === 'bot-chat' && result.chatClosed) throw new Error('该 Bot 聊天已关闭且没有可读取的回复。')
      if (result.state === 'working' || result.agentState === 'working') throw new Error('该会话仍在生成回复，尚未产生可读取的回复，请稍后重试。')
      throw new Error('该会话尚无可读取的回复，稍后可重试。')
    }
    source = { id: sessionId, title: selectedLabel, edited: false, kind: src.kind }
    draftRevision++
    patch({ replyDraft: latest.text })
    notice('backfill-feedback')
    const workingHint = result.state === 'working' || result.agentState === 'working' ? 'Agent 仍在执行，当前回复可能不完整。' : ''
    const closedHint = result.chatClosed ? '该 Bot 聊天已关闭，已读取历史回复。' : ''
    notice('source-feedback', [closedHint, workingHint].filter(Boolean).join(' ') || `已获取最新回复 · ${latest.text.length.toLocaleString()} 字符${latest.truncated || result.limited ? ' · 来源内容已截断' : ''}`)
    await extractFiles(latest.text, 'refresh')
  } catch (error) { if (current(t) && selectionSeq === sourceSelectionSeq) notice('source-feedback', errorText(error)) }
  finally { if (current(t)) { busy = ''; render() } }
}
function confirmAction(title: string, message: string, label: string, onConfirm: () => void) {
  showDetail(title, 'PLEASE CONFIRM', `<p>${escape(message)}</p>`)
  $('detail-actions').hidden = false
  $('detail-actions').innerHTML = `<button class="button secondary" id="dialog-cancel">取消</button><button class="button primary" id="dialog-confirm">${escape(label)}</button>`
  $('dialog-cancel').onclick = () => dialog('detail-dialog').close()
  const t = instance ? ticket() : null
  $('dialog-confirm').onclick = () => { dialog('detail-dialog').close(); if (!t || current(t)) onConfirm() }
}
function clearDraft() {
  if (!instance || busy || filesBusy) return
  confirmAction('清空正文与识别文件？', '将清空正文和自动识别结果，保留手动添加的附件，不会删除本地文件。来源和目标会话保留。', '确认清空', () => {
    clearTimeout(extractTimer)
    extractSeq++; draftRevision++
    invalidateExtraction(); source = null
    $('file-form').hidden = true
    $<HTMLInputElement>('file-path').value = ''
    for (const id of ['source-feedback', 'file-feedback', 'backfill-feedback', 'origin-warning']) notice(id)
    patch({ replyDraft: '', attachments: instance!.attachments.filter(attachment => attachment.source === 'manual') })
    void flushSave()
  })
}
async function authorizeFiles(items: { path: string; source: 'manual' | 'auto' }[], confirmOutside = false) {
  if (!instance || (busy && busy !== 'fetch') || filesBusy) return
  const t = ticket()
  const selectionKey = sourceSelectionKey(selectedSource())
  const revision = draftRevision, sequence = extractSeq
  const valid = () => current(t) && selectionKey === sourceSelectionKey(selectedSource()) && revision === draftRevision && sequence === extractSeq
  const outside: typeof items = []
  const errors: string[] = []
  filesBusy = true; render(); notice('file-feedback')
  try {
    for (const item of items) {
      const result = await request<FileAuthorizeResult>('bridge.files.authorize', { workspaceId: t.id, ...item, confirmOutside })
      if (!valid()) return
      if (result.status === 'error') { errors.push(result.message); continue }
      candidates = mergeFiles(candidates, [result.candidate])
      if (result.status === 'confirmation_required') { outside.push(item); continue }
      if (result.attachment) {
        const map = new Map(instance!.attachments.map(a => [pathKey(a.realPath), a]))
        map.set(pathKey(result.attachment.realPath), result.attachment)
        if (map.size > 50) { errors.push('最多可选择 50 个附件。'); break }
        patch({ attachments: [...map.values()] })
      }
    }
    if (outside.length) confirmAction('添加工作区外文件？', `以下文件位于当前工作区之外，确认后允许读取并用于回填：\n${outside.map(item => item.path).join('\n')}`, '确认添加', () => { if (valid()) void authorizeFiles(outside, true) })
    if (errors.length) notice('file-feedback', errors.join('；'), 'error')
    else if (!outside.length) { $<HTMLInputElement>('file-path').value = ''; $('file-form').hidden = true }
  } catch (error) { if (valid()) notice('file-feedback', errorText(error), 'error') }
  finally { if (valid()) { filesBusy = false; render() } }
}
async function toggleFile(c: FileCandidate) {
  if (!instance || busy || filesBusy) return
  if (instance.attachments.some(a => pathKey(a.realPath) === key(c))) patch({ attachments: instance.attachments.filter(a => pathKey(a.realPath) !== key(c)) })
  else await authorizeFiles([{ path: c.path, source: c.source === 'manual' ? 'manual' : 'auto' }])
}
function stopProgressPolling() {
  if (progressTimer !== undefined) {
    clearTimeout(progressTimer)
    progressTimer = undefined
  }
}
function newOperationId(): string {
  const cryptoObj = globalThis.crypto as Crypto | undefined
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') return cryptoObj.randomUUID()
  return `op-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}
function resetBackfillOperationState() {
  stopProgressPolling()
  activeOperationId = null
  backfillCancelling = false
  backfillProgress = null
  backfillRequestStarted = false
  pendingLocalCancel = false
}
function startProgressPolling(workspaceId: string, operationId: string) {
  stopProgressPolling()
  const poll = async () => {
    if (activeOperationId !== operationId) return
    try {
      const status = await request<BackfillOperationStatusResult>('bridge.browser.status', { workspaceId, operationId }, 5000)
      if (activeOperationId !== operationId) return
      if (status.status === 'running' || status.status === 'cancelling') {
        if (status.progress) backfillProgress = status.progress
        if (status.cancelRequested) backfillCancelling = true
        render()
      }
    } catch {
      // Status polling is best-effort; the backfill request itself carries the final result.
    }
    if (activeOperationId === operationId) {
      progressTimer = setTimeout(() => { void poll() }, 350)
    }
  }
  progressTimer = setTimeout(() => { void poll() }, 250)
}
async function cancelActiveOperation() {
  if (!instance || busy !== 'backfill' || !activeOperationId || backfillCancelling) return
  const workspaceId = instance.workspaceId
  const operationId = activeOperationId
  backfillCancelling = true
  render()
  if (!backfillRequestStarted) {
    pendingLocalCancel = true
    return
  }
  try {
    let result: BackfillCancelResult | null = null
    for (let attempt = 0; attempt < 5; attempt++) {
      result = await request<BackfillCancelResult>('bridge.browser.cancel', { workspaceId, operationId }, 10000)
      if (activeOperationId !== operationId) return
      if (result.ok || result.status !== 'not_found') break
      await new Promise(resolve => setTimeout(resolve, 120))
      if (activeOperationId !== operationId) return
    }
    if (result && !result.ok) notice('backfill-feedback', result.message || '取消请求未生效。', 'error')
  } catch (error) {
    if (activeOperationId === operationId) notice('backfill-feedback', `取消请求失败：${errorText(error)}`, 'error')
  }
}
async function backfill(sendAfter = false) {
  const tab = selectedTab()
  if (!instance || !tab || busy || filesBusy || !instance.replyDraft.trim()) return
  const t = ticket(), revision = draftRevision
  const text = instance.replyDraft
  const attachments = [...instance.attachments]
  const target = { browserPageId: tab.browserPageId, url: tab.url }
  const sendRequested = sendAfter === true
  const operationId = newOperationId()
  backfillSendRequested = sendRequested
  activeOperationId = operationId
  backfillCancelling = false
  backfillProgress = null
  backfillRequestStarted = false
  pendingLocalCancel = false
  busy = 'backfill'; render(); notice('backfill-feedback')
  clearTimeout(extractTimer); extractSeq++
  await flushSave()
  if (!current(t)) return
  if (pendingLocalCancel) {
    resetBackfillOperationState(); busy = ''; backfillSendRequested = false; render()
    notice('backfill-feedback', '已取消：未执行回填。当前内容已保留。', 'warning')
    return
  }
  if (saveError) {
    resetBackfillOperationState(); busy = ''; backfillSendRequested = false
    notice('backfill-feedback', '草稿尚未保存成功，请点击“保存失败 · 重试”后再回填。', 'error')
    render()
    return
  }
  backfillRequestStarted = true
  startProgressPolling(t.id, operationId)
  try {
    const result = await request<BackfillResult>('bridge.browser.backfill', { workspaceId: t.id, target, text, attachments, send: sendRequested, operationId, ...activeScopeMode() }, 180000)
    if (!current(t)) return
    const uploaded = new Set(result.attachments.filter(a => a.status === 'uploaded').map(a => pathKey(a.path)))
    const sendConfirmed = !sendRequested || result.send?.status === 'sent'
    const confirmed = result.ok && result.status === 'success' && result.body.status === 'filled' && result.body.verified && result.attachments.length === attachments.length && result.attachments.every(a => a.status === 'uploaded') && attachments.every(a => uploaded.has(pathKey(a.path))) && sendConfirmed
    if (confirmed && draftRevision === revision) {
      candidates = []; source = null
      invalidateExtraction()
      patch({ replyDraft: '', attachments: [], lastBackfill: result.instance?.lastBackfill || instance!.lastBackfill })
      notice('file-feedback'); notice('source-feedback')
      notice('backfill-feedback', `${result.message} 本次交接内容已清空。`, 'success')
    } else if (result.status === 'cancelled') {
      notice('backfill-feedback', result.message, 'warning')
    } else {
      const failures = result.attachments.filter(a => a.status !== 'uploaded').map(a => `${a.name}：${a.message || ({ failed: '上传失败', not_attempted: '未上传', unknown: '结果未知' } as Record<string, string>)[a.status] || a.status}`)
      notice('backfill-feedback', [result.message, ...failures].join('\n'), result.status === 'failed' ? 'error' : 'warning')
    }
  } catch (error) { if (current(t)) notice('backfill-feedback', `回填失败：${errorText(error)}。当前内容已保留。`, 'error') }
  finally { if (current(t)) { resetBackfillOperationState(); busy = ''; backfillSendRequested = false; render() } }
}

function requestBotChatSend() {
  if (!instance || busy || filesBusy) return
  if (!instance.replyDraft.trim()) {
    notice('backfill-feedback', '交接正文不能为空。', 'error')
    return
  }
  if (instance.attachments.some((a) => a.outsideWorkspace && !a.confirmedOutside)) {
    notice('backfill-feedback', '存在未确认的工作区外附件，请先确认授权。', 'error')
    return
  }
  const reason = botTargetUnavailableReason()
  if (reason) {
    notice('backfill-feedback', reason, 'error')
    return
  }
  const target = selectedTarget()
  if (!target || target.kind !== 'bot-chat') {
    notice('backfill-feedback', '请先选择有效的本地 Bot 聊天。', 'error')
    return
  }
  const label = targetBotDisplayName(target)
  const text = instance.replyDraft
  const preview = text.length > 280 ? `${text.slice(0, 280)}…` : text
  const requestId = pendingBotSendRetry && pendingBotSendRetry.targetKey === botChatSelectionKey(target.selection) && pendingBotSendRetry.text === text
    ? `\n\n上次发送结果未知，本次将以同一请求 ID（${pendingBotSendRetry.retryRequestId}）重放，不会重复发送。`
    : ''
  confirmAction(
    '发送到本地 Bot 聊天？',
    `目标：${label}\n\n将发送以下正文（${text.length} 字符）：\n${preview}${requestId}\n\n不会自动创建、重开或重置聊天；发送失败不会自动重试或切换目标。`,
    '确认发送',
    () => void performBotChatSend(target.selection)
  )
}
async function performBotChatSend(selection: SelectedBotChat) {
  if (!instance || busy || filesBusy) return
  const currentTarget = selectedTarget()
  if (!currentTarget || currentTarget.kind !== 'bot-chat' || currentTarget.selection.botId !== selection.botId || currentTarget.selection.sessionId !== selection.sessionId) return
  const t = ticket(), revision = draftRevision
  const text = instance.replyDraft
  const targetKey = botChatSelectionKey(selection)
  const retryRequestId =
    pendingBotSendRetry && pendingBotSendRetry.targetKey === targetKey && pendingBotSendRetry.text === text
      ? pendingBotSendRetry.retryRequestId
      : undefined
  busy = 'backfill'; backfillSendRequested = true; render(); notice('backfill-feedback')
  clearTimeout(extractTimer); extractSeq++
  await flushSave()
  if (!current(t)) return
  if (saveError) {
    busy = ''; backfillSendRequested = false
    notice('backfill-feedback', '草稿尚未保存成功，请点击“保存失败 · 重试”后再发送。', 'error')
    render()
    return
  }
  try {
    const result = await request<SendAgentResult>('bridge.agent.send', {
      workspaceId: t.id,
      agentSessionId: selection.sessionId,
      botChat: selection,
      text,
      ...(retryRequestId ? { retryRequestId } : {}),
      ...activeScopeMode()
    }, 45000)
    if (!current(t)) return
    if (result.instance) instance = { ...instance, lastDispatch: result.instance.lastDispatch }
    const currentTarget = selectedTarget()
    const sameTarget = currentTarget?.kind === 'bot-chat'
      && currentTarget.selection.botId === selection.botId
      && currentTarget.selection.sessionId === selection.sessionId
    if (!sameTarget) return
    if (result.status === 'accepted' || result.status === 'queued') {
      pendingBotSendRetry = null
      const requestId = result.requestId || result.receipt?.requestId || ''
      let statusText = ''
      if (requestId) {
        try {
          const status = await request<AgentStatusResult>('bridge.agent.status', {
            workspaceId: t.id,
            agentSessionId: selection.sessionId,
            botChat: selection,
            requestId,
            timeoutSeconds: 1,
            ...activeScopeMode()
          }, 12000)
          if (current(t) && status.ok) statusText = `当前状态：${status.completion?.label || status.rawStatus || status.agentState || '未知'}`
        } catch {
          // Status check is best-effort; the send request itself already succeeded.
        }
      }
      if (!current(t)) return
      if (draftRevision === revision) {
        candidates = []; source = null
        invalidateExtraction()
        patch({ replyDraft: '', attachments: [] })
        notice('file-feedback'); notice('source-feedback')
      }
      const queuedText = result.status === 'queued' ? '消息已进入队列，将在当前任务完成后处理。' : ''
      notice('backfill-feedback', `${result.message || queuedText || '已发送到 Bot 聊天。'}${requestId ? ` 请求 ID：${requestId}` : ''}${statusText ? ` · ${statusText}` : ''}`, 'success')
    } else if (result.status === 'unknown') {
      if (result.retryRequestId) pendingBotSendRetry = { targetKey, text, retryRequestId: result.retryRequestId }
      notice('backfill-feedback', `${result.message || '发送结果未知，未自动重发。'}${result.retryRequestId ? ` 重试请求 ID：${result.retryRequestId}（再次确认发送将使用同一请求 ID 重放，不会重复发送）` : ''}`, 'warning')
    } else {
      if (result.retryRequestId) pendingBotSendRetry = { targetKey, text, retryRequestId: result.retryRequestId }
      notice('backfill-feedback', result.message || '发送失败。', 'error')
    }
  } catch (error) { if (current(t)) notice('backfill-feedback', `发送失败：${errorText(error)}。当前内容已保留。`, 'error') }
  finally { if (current(t)) { backfillSendRequested = false; busy = ''; render() } }
}

async function resolveDesiredWorkspaceContext(): Promise<WorkspaceContext | null> {
  if (pinnedWorkspaceId) {
    const listRes = await request<WorkspaceListResult>('bridge.workspace.list')
    workspaceList = Array.isArray(listRes?.workspaces) ? listRes.workspaces : []
    const pinned = workspaceList.find(w => w.id === pinnedWorkspaceId)
    if (pinned) {
      return {
        workspaceId: pinned.id,
        branch: pinned.branch || '',
        displayName: pinned.project || pinned.name || pinned.path,
        terminals: []
      }
    }
    // Pinned workspace no longer exists; fall back to the host active workspace.
    pinnedWorkspaceId = null
    writePinnedWorkspaceId(null)
    syncWorkspacePinIndicator()
  }
  const result = await request<WorkspaceContextResult>('bridge.workspace.context')
  return result.context
}

async function loadWorkspace(options: { skipScopeRefresh?: boolean; preserveRefreshLock?: boolean } = {}) {
  const seq = ++contextSeq
  try {
    const resolvedContext = await resolveDesiredWorkspaceContext()
    if (destroyed || seq !== contextSeq) return
    if (resolvedContext?.workspaceId && resolvedContext.workspaceId === context?.workspaceId && instance) {
      context = resolvedContext; render(); return
    }
    // Queue the old workspace's pending patch before replacing its identity.
    void flushSave()
    epoch++; scopeSeq++; extractSeq++; draftRevision++; sourceSelectionSeq++
    context = resolvedContext; instance = null; scope = null; candidates = []; source = null
    botCatalog = null; botCatalogLoading = false; pendingBotSendRetry = null
    resetBackfillOperationState()
    busy = ''; backfillSendRequested = false; filesBusy = false; pendingPatch = {}; saveError = false
    if (!options.preserveRefreshLock) {
      refreshing = false
      globalRefreshing = false
      globalRefreshSeq++
      hideGlobalFeedback()
    }
    clearTimeout(extractTimer)
    for (const id of ['session-dialog', 'detail-dialog']) if (dialog(id).open) dialog(id).close()
    for (const id of ['source-feedback', 'file-feedback', 'backfill-feedback', 'origin-warning']) notice(id)
    $('workspace').hidden = true; $('handoff-footer').hidden = true
    $('file-form').hidden = true
    $<HTMLInputElement>('file-path').value = ''
    $('app').classList.remove('focus-editor')
    syncViewVisibility()
    const id = context?.workspaceId
    if (!id) { renderRefreshButtons(); initialState('请先打开工作区', 'Agent Web Bridge 只访问当前工作区的 Agent、AI 对话与草稿。'); return }
    const e = epoch
    const res = await request<InstanceGetResult>('bridge.instance.get', { workspaceId: id })
    if (destroyed || e !== epoch) return
    instance = res.instance
    if (!instance) {
      renderRefreshButtons()
      initialState('建立你的第一份交接', '获取本地 Agent 或 Bot 聊天的回复，整理正文与文件，再回填到 AI 对话或本地 Bot 聊天。', '创建交接工作台', () => void createWorkspaceInstance(id, e))
      return
    }
    const cached = unsavedDrafts.get(id)
    if (cached) { instance = { ...instance, ...cached }; pendingPatch = { ...cached } }
    await finishLoad(options.skipScopeRefresh === true)
    if (cached && e === epoch) void flushSave()
  } catch (error) {
    if (seq === contextSeq) {
      if (instance) notice('source-feedback', `工作区信息更新失败，已保留草稿：${errorText(error)}`)
      else initialState('工作台连接失败', errorText(error), '重新连接', () => void loadWorkspace())
    }
  }
}
function initialState(title: string, description: string, action?: string, onPress?: () => void) {
  $('app').setAttribute('aria-busy', 'false')
  $('workspace-name').textContent = scope?.workspace?.project || context?.displayName || '未连接项目'
  $('workspace-context').textContent = context?.displayName || '未连接工作区'
  syncWorkspacePinIndicator()
  $('initial-state').innerHTML = `<span class="brand-mark">${svg('bridge')}</span><h2>${escape(title)}</h2><p>${escape(description)}</p>${action ? `<button class="button secondary" id="initial-action">${escape(action)}</button>` : ''}`
  if (action) $('initial-action').onclick = () => { $<HTMLButtonElement>('initial-action').disabled = true; onPress?.() }
  syncViewVisibility()
}
async function createWorkspaceInstance(id: string, e: number) {
  try {
    const res = await request<InstanceCreateResult>('bridge.instance.create', { workspaceId: id })
    if (destroyed || e !== epoch) return
    instance = res.instance; await finishLoad()
  } catch (error) { if (e === epoch) initialState('创建失败', errorText(error), '重试', () => void createWorkspaceInstance(id, e)) }
}
async function finishLoad(skipScopeRefresh = false) {
  if (!instance) return
  candidates = instance.attachments.map(attachmentCandidate)
  $('save-state').textContent = '已保存'; $('save-state').classList.remove('error')
  $('save-state').title = saveHelp
  render()
  if (instance) await extractFiles(instance.replyDraft)
  if (!skipScopeRefresh) await refreshScope(false)
}
async function openSettingsDialog() {
  const wsId = context?.workspaceId || instance?.workspaceId || ''
  if (!wsId) {
    showDetail('设置与工作区', 'SETTINGS', '<p class="settings-hint">请先打开一个 Orca 工作区后再修改设置。</p>')
    return
  }
  showDetail('设置与工作区', 'SETTINGS', '<p class="settings-hint">正在读取当前工作区设置…</p>')
  try {
    const settingsRes = await request<BridgeSettingsResult>('bridge.settings.get', { workspaceId: wsId })
    let installed: { id: string; name: string }[] = []
    let models: { id: string; label: string }[] = []
    let draftDownloadDir = settingsRes.customDownloadDir || settingsRes.downloadDir
    let editingDownloadDir = false
    let envCheck: EnvHealthCheckResult | null = null
    let envLoading = true

    const skillBadge = (s: { status: string; installedVersion?: string }) => {
      if (s.status === 'up_to_date') return `<span class="collab-badge success">已安装${s.installedVersion ? ` v${escape(s.installedVersion)}` : ''}</span>`
      if (s.status === 'update_available') return `<span class="collab-badge warning">可更新${s.installedVersion ? ` (当前 v${escape(s.installedVersion)})` : ''}</span>`
      if (s.status === 'user_modified') return `<span class="collab-badge warning">本地已修改</span>`
      return `<span class="collab-badge">未安装</span>`
    }

    const renderForm = (noticeText = '', noticeTone = '') => {
      const p = settingsRes.policy
      const s = settingsRes.settings
      const html = `
        <form id="bridge-settings-form" class="settings-form">
          ${noticeText ? `<div class="art-feedback ${escape(noticeTone)}" role="status">${escape(noticeText)}</div>` : ''}
          <div class="settings-group">
            <label class="settings-label" for="set-policy">工作区对外发送授权</label>
            <select id="set-policy" class="ui-select">
              <option value="deny_all" ${p.mode === 'deny_all' ? 'selected' : ''}>默认禁止对外发送（推荐，最安全）</option>
              <option value="text_only" ${p.mode === 'text_only' ? 'selected' : ''}>仅允许发送脱敏文本</option>
              <option value="allow_attachments" ${p.mode === 'allow_attachments' ? 'selected' : ''}>允许发送文本和非敏感附件</option>
            </select>
            <span class="settings-hint">仅你可在此处修改授权；Agent 与网页均无法自行提权，对外发送时自动检测常见敏感凭据。</span>
          </div>

          <div class="settings-group">
            <span class="settings-label">默认协作 Agent 与模型</span>
            <div class="collab-row">
              <label class="collab-field">默认 Agent
                <select id="set-agent" class="ui-select">
                  ${
                    installed.length === 0
                      ? `<option value="${escape(s.defaultAgentId)}">${escape(s.defaultAgentId)}</option>`
                      : installed.map((a) => `<option value="${escape(a.id)}" ${a.id === s.defaultAgentId ? 'selected' : ''}>${escape(a.name)}</option>`).join('')
                  }
                </select>
              </label>
              <label class="collab-field">默认模型
                <select id="set-model" class="ui-select">
                  <option value="">跟随 Agent 默认</option>
                  ${models.map((m) => `<option value="${escape(m.id)}" ${m.id === s.defaultModel ? 'selected' : ''}>${escape(m.label)}</option>`).join('')}
                </select>
              </label>
            </div>
          </div>

          <div class="settings-group">
            <div class="art-dir-head">
              <label class="settings-label" for="set-download-dir">默认产物下载目录</label>
              <button id="set-open-dir-btn" class="art-icon-btn" type="button" title="打开下载目录" aria-label="打开下载目录"><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.8 4.2a1.2 1.2 0 0 1 1.2-1.2h3.1l1.4 1.5h5.5a1.2 1.2 0 0 1 1.2 1.2v6.1a1.2 1.2 0 0 1-1.2 1.2H3a1.2 1.2 0 0 1-1.2-1.2V4.2Z"/></svg></button>
            </div>
            ${
              editingDownloadDir
                ? `<input id="set-download-dir" class="ui-input" type="text" value="${escape(draftDownloadDir)}" placeholder="输入完整目录路径" autocomplete="off">`
                : `<div id="set-download-dir-box" class="ui-input path-middle" tabindex="0" role="textbox" aria-label="默认产物下载目录（点击编辑完整路径）" data-middle-path="${escape(draftDownloadDir)}" title="${escape(draftDownloadDir)}" style="display:flex;align-items:center;cursor:text;">${escape(draftDownloadDir)}</div>`
            }
            <div class="collab-actions">
              <button id="set-pick-dir-btn" class="art-btn" type="button">选择目录</button>
              <button id="set-copy-dir-btn" class="art-btn" type="button">复制路径</button>
              <button id="set-reset-dir-btn" class="art-btn" type="button" ${settingsRes.customDownloadDir || draftDownloadDir !== settingsRes.downloadDir ? '' : 'disabled'}>恢复默认</button>
            </div>
            <span class="settings-hint">点击路径可直接编辑完整地址；修改目录不会移动或删除已有产物。</span>
          </div>

          <details class="settings-advanced" id="set-env-details">
            <summary>环境检查与 Skill 管理</summary>
            <div class="settings-advanced-body">
              ${
                envLoading && !envCheck
                  ? '<span class="settings-hint">正在检测 ChatGPT、MCP 与 Skill 状态…</span>'
                  : envCheck
                    ? `
                      <div class="collab-card-head">
                        <span class="settings-hint">ChatGPT 连接</span>
                        <span class="collab-badge ${envCheck.chatgpt.status === 'logged_in' ? 'success' : 'warning'}">${envCheck.chatgpt.status === 'logged_in' ? '已登录' : envCheck.chatgpt.status === 'not_logged_in' ? '未登录' : '未打开'}</span>
                      </div>
                      <span class="settings-hint">${escape(envCheck.chatgpt.detail)}</span>

                      <div class="collab-card-head">
                        <span class="settings-hint">MCP 服务</span>
                        <span class="collab-badge ${envCheck.mcp.status === 'ready' ? 'success' : 'danger'}">${envCheck.mcp.status === 'ready' ? '就绪' : '未就绪'}</span>
                      </div>
                      <span class="settings-hint">${escape(envCheck.mcp.detail)}</span>

                      <div class="collab-card-head">
                        <span class="settings-hint">用户级 Skill (v${escape(envCheck.skill.bundledVersion)})</span>
                        ${skillBadge(envCheck.skill.user)}
                      </div>
                      <div class="collab-actions">
                        <button class="art-btn" data-skill-install="user" type="button">${envCheck.skill.user.status === 'not_installed' ? '用户级安装' : '更新/重装'}</button>
                        ${envCheck.skill.user.status !== 'not_installed' ? '<button class="art-btn danger" data-skill-uninstall="user" type="button">卸载</button>' : ''}
                      </div>

                      <div class="collab-card-head">
                        <span class="settings-hint">项目级 Skill</span>
                        ${skillBadge(envCheck.skill.project)}
                      </div>
                      <div class="collab-actions">
                        <button class="art-btn" data-skill-install="project" type="button">${envCheck.skill.project.status === 'not_installed' ? '项目级安装' : '更新/重装'}</button>
                        ${envCheck.skill.project.status !== 'not_installed' ? '<button class="art-btn danger" data-skill-uninstall="project" type="button">卸载</button>' : ''}
                      </div>
                      <span class="settings-hint">${escape(envCheck.skill.compatibilityNote)}</span>
                    `
                    : '<span class="settings-hint">环境检查暂不可用。</span>'
              }
            </div>
          </details>

          <details class="settings-advanced">
            <summary>高级设置（轮数、超时与长度上限）</summary>
            <div class="settings-advanced-body">
              <div class="collab-row">
                <label class="collab-field">最大协作轮数（1–5）
                  <input id="set-max-rounds" class="ui-input" type="number" min="1" max="5" value="${s.maxReverseRounds}">
                </label>
                <label class="collab-field">总超时（分钟，1–15）
                  <input id="set-timeout-min" class="ui-input" type="number" min="1" max="15" value="${s.collabTimeoutMinutes}">
                </label>
              </div>
              <label class="collab-field">单次对外文本上限（字符）
                <input id="set-max-chars" class="ui-input" type="number" min="1000" max="100000" step="1000" value="${p.maxOutboundChars}">
              </label>
            </div>
          </details>

          <details class="settings-advanced">
            <summary>工作区与诊断信息</summary>
            <div class="settings-advanced-body">
              <dl>
                <dt>工作区</dt><dd>${escape(context?.displayName || '未连接')}</dd>
                <dt>路径</dt><dd>${scope?.workspace?.path ? `<span class="path-middle" data-middle-path="${escape(scope.workspace.path)}" title="${escape(scope.workspace.path)}">${escape(scope.workspace.path)}</span>` : '—'}</dd>
                <dt>当前分支</dt><dd>${escape(context?.branch || '—')}</dd>
                <dt>范围校验</dt><dd>${scope?.ok ? '已验证 · 仅当前工作区' : '尚未完成'}</dd>
                <dt>Agent / AI</dt><dd>${agents().length} / ${aiTabs().length}</dd>
              </dl>
              <details class="collab-debug">
                <summary>技术详情</summary>
                <pre>${escape(JSON.stringify({ workspaceId: wsId, mapping: scope?.mapping, mismatches: scope?.mismatches, lastBackfill: instance?.lastBackfill }, null, 2))}</pre>
              </details>
            </div>
          </details>
        </form>
      `
      showDetail('设置与工作区', 'SETTINGS', html)
      bindMiddleEllipsisPaths($('detail-content'))
      $('detail-actions').hidden = false
      $('detail-actions').innerHTML = `<button class="button primary" id="set-save-btn" type="button">保存设置</button><button class="button secondary" id="set-close-btn" type="button">关闭</button>`
      $('set-close-btn').onclick = () => dialog('detail-dialog').close()
      const dirBox = document.getElementById('set-download-dir-box')
      if (dirBox) {
        const enterEdit = () => {
          editingDownloadDir = true
          renderForm()
          const inp = document.getElementById('set-download-dir') as HTMLInputElement | null
          inp?.focus()
          inp?.select()
        }
        dirBox.onclick = enterEdit
        dirBox.onkeydown = (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            enterEdit()
          }
        }
      }
      const dirInp = document.getElementById('set-download-dir') as HTMLInputElement | null
      if (dirInp) {
        dirInp.oninput = () => {
          draftDownloadDir = dirInp.value
        }
        dirInp.onblur = () => {
          draftDownloadDir = dirInp.value.trim() || settingsRes.downloadDir
          editingDownloadDir = false
          renderForm()
        }
      }
      $('set-open-dir-btn').onclick = async () => {
        const target = draftDownloadDir.trim() || settingsRes.downloadDir
        try {
          let res = await request<{ ok: boolean; missing?: boolean; canCreate?: boolean; path?: string; message?: string }>(
            'bridge.artifact.openDownloadDir',
            { workspaceId: wsId, ...(target ? { dir: target } : {}) }
          )
          if (!res.ok && res.missing && res.canCreate) {
            const confirmed = window.confirm(`默认下载目录尚未创建：\n${res.path || target}\n\n是否立即创建并打开？`)
            if (!confirmed) return
            res = await request<{ ok: boolean; message?: string }>('bridge.artifact.openDownloadDir', {
              workspaceId: wsId,
              ...(target ? { dir: target } : {}),
              createIfMissing: true
            })
          }
          if (!res.ok) {
            renderForm(res.message || '打开下载目录失败。', 'error')
            return
          }
          renderForm('已打开下载目录。', 'success')
        } catch (err) {
          renderForm(`打开下载目录失败：${errorText(err)}`, 'error')
        }
      }
      $('set-pick-dir-btn').onclick = async () => {
        const pickBtn = $<HTMLButtonElement>('set-pick-dir-btn')
        pickBtn.disabled = true
        try {
          const picked = await request<ArtifactPickDownloadDirResult>(
            'bridge.artifact.pickDownloadDir',
            { workspaceId: wsId, initialDir: draftDownloadDir || settingsRes.downloadDir, save: false },
            190_000
          )
          if (!picked.ok) {
            renderForm(picked.message || '选择目录失败。', 'error')
            return
          }
          if (picked.cancelled || !picked.selectedPath) {
            return
          }
          draftDownloadDir = picked.selectedPath
          editingDownloadDir = false
          renderForm('已选择目录，点击「保存设置」生效。', 'success')
        } catch (err) {
          renderForm(`打开目录选择窗口失败：${errorText(err)}`, 'error')
        } finally {
          const b = document.getElementById('set-pick-dir-btn') as HTMLButtonElement | null
          if (b) b.disabled = false
        }
      }
      $('set-copy-dir-btn').onclick = async () => {
        const full = draftDownloadDir.trim() || settingsRes.downloadDir
        try {
          await navigator.clipboard?.writeText(full)
          renderForm('已复制完整下载目录路径。', 'success')
        } catch {
          renderForm(`完整路径：${full}`, '')
        }
      }
      $('set-reset-dir-btn').onclick = async () => {
        try {
          const updated = await request<BridgeSettingsResult>('bridge.settings.update', {
            workspaceId: wsId,
            downloadDir: null
          })
          Object.assign(settingsRes, updated)
          draftDownloadDir = updated.downloadDir
          editingDownloadDir = false
          renderForm('已恢复默认下载目录。', 'success')
        } catch (err) {
          renderForm(`恢复默认目录失败：${errorText(err)}`, 'error')
        }
      }
      $('detail-content').querySelectorAll<HTMLButtonElement>('[data-skill-install]').forEach((btn) => {
        btn.onclick = async () => {
          const scope = (btn.dataset.skillInstall === 'project' ? 'project' : 'user') as SkillInstallScope
          btn.disabled = true
          try {
            let res = await request<SkillActionResult>('bridge.skill.install', { scope, workspaceId: wsId })
            if (!res.ok && res.requiresConfirmation) {
              const confirmed = window.confirm(`${res.message}\n路径：${res.path || ''}`)
              if (!confirmed) {
                renderForm('已取消覆盖自定义 Skill。', '')
                return
              }
              res = await request<SkillActionResult>('bridge.skill.install', { scope, workspaceId: wsId, forceOverwrite: true })
            }
            if (res.status && envCheck) envCheck.skill = res.status
            renderForm(res.message, res.ok ? 'success' : 'error')
          } catch (err) {
            renderForm(`Skill 操作失败：${errorText(err)}`, 'error')
          }
        }
      })
      $('detail-content').querySelectorAll<HTMLButtonElement>('[data-skill-uninstall]').forEach((btn) => {
        btn.onclick = async () => {
          const scope = (btn.dataset.skillUninstall === 'project' ? 'project' : 'user') as SkillInstallScope
          btn.disabled = true
          try {
            const res = await request<SkillActionResult>('bridge.skill.uninstall', { scope, workspaceId: wsId })
            if (res.status && envCheck) envCheck.skill = res.status
            renderForm(res.message, res.ok ? 'success' : 'error')
          } catch (err) {
            renderForm(`卸载 Skill 失败：${errorText(err)}`, 'error')
          }
        }
      })
      $('set-agent').onchange = async () => {
        const nextAgent = $<HTMLSelectElement>('set-agent').value
        settingsRes.settings.defaultAgentId = nextAgent
        settingsRes.settings.defaultModel = ''
        const nextModels = await request<AgentModelsResult>('bridge.agent.models', { agentId: nextAgent }, 15000).catch(() => null)
        models = nextModels?.ok ? nextModels.models : []
        renderForm()
    // Run real environment health check asynchronously
    void request<EnvHealthCheckResult>('bridge.env.check', { workspaceId: wsId }, 15000)
      .then((res) => {
        envCheck = res
        envLoading = false
        if (dialog('detail-dialog').open) {
          const wasOpen = (document.getElementById('set-env-details') as HTMLDetailsElement | null)?.open === true
          renderForm()
          const el = document.getElementById('set-env-details') as HTMLDetailsElement | null
          if (el && wasOpen) el.open = true
        }
      })
      .catch(() => {
        envLoading = false
      })
    // Populate installed agents & models asynchronously so settings open instantaneously
    void (async () => {
      const installedRes = await request<InstalledAgentsResult>('bridge.agent.installed', { workspaceId: wsId }).catch(() => null)
      if (!dialog('detail-dialog').open) return
      if (installedRes?.ok && installedRes.agents.length > 0) installed = installedRes.agents
      const curAgent = settingsRes.settings.defaultAgentId || installed[0]?.id || 'claude'
      const modelsRes = await request<AgentModelsResult>('bridge.agent.models', { agentId: curAgent }, 15000).catch(() => null)
      if (!dialog('detail-dialog').open) return
      if (modelsRes?.ok) models = modelsRes.models
      const agentSel = document.getElementById('set-agent') as HTMLSelectElement | null
      const modelSel = document.getElementById('set-model') as HTMLSelectElement | null
      if (agentSel && installed.length > 0) {
        agentSel.innerHTML = installed
          .map((a) => `<option value="${escape(a.id)}" ${a.id === settingsRes.settings.defaultAgentId ? 'selected' : ''}>${escape(a.name)}</option>`)
          .join('')
      }
      if (modelSel) {
        modelSel.innerHTML = `<option value="">跟随 Agent 默认</option>${models
          .map((m) => `<option value="${escape(m.id)}" ${m.id === settingsRes.settings.defaultModel ? 'selected' : ''}>${escape(m.label)}</option>`)
          .join('')}`
      }
    })()
      }
      $('set-save-btn').onclick = async () => {
        const btn = $<HTMLButtonElement>('set-save-btn')
        btn.disabled = true
        try {
          const mode = $<HTMLSelectElement>('set-policy').value as OutboundPolicyMode
          const defaultAgentId = $<HTMLSelectElement>('set-agent').value
          const defaultModel = $<HTMLSelectElement>('set-model').value
          const liveInp = document.getElementById('set-download-dir') as HTMLInputElement | null
          const rawDir = (liveInp ? liveInp.value : draftDownloadDir).trim()
          const defaultWorkspaceDir = settingsRes.customDownloadDir ? null : settingsRes.downloadDir
          const nextDownloadDir = !rawDir || (defaultWorkspaceDir && rawDir === defaultWorkspaceDir) ? null : rawDir
          const maxReverseRounds = Number($<HTMLInputElement>('set-max-rounds').value) || 3
          const collabTimeoutMinutes = Number($<HTMLInputElement>('set-timeout-min').value) || 10
          const maxOutboundChars = Number($<HTMLInputElement>('set-max-chars').value) || 30000
          const updated = await request<BridgeSettingsResult>('bridge.settings.update', {
            workspaceId: wsId,
            mode,
            defaultAgentId,
            defaultModel,
            downloadDir: nextDownloadDir,
            maxReverseRounds,
            collabTimeoutMinutes,
            maxOutboundChars
          })
          Object.assign(settingsRes, updated)
          draftDownloadDir = updated.customDownloadDir || updated.downloadDir
          editingDownloadDir = false
          renderForm('设置已保存。', 'success')
          if (activeView === 'reverse') void reverseView?.activate()
        } catch (err) {
          renderForm(`保存失败：${errorText(err)}`, 'error')
        }
      }
    }

    renderForm()
    // Run real environment health check asynchronously
    void request<EnvHealthCheckResult>('bridge.env.check', { workspaceId: wsId }, 15000)
      .then((res) => {
        envCheck = res
        envLoading = false
        if (dialog('detail-dialog').open) {
          const wasOpen = (document.getElementById('set-env-details') as HTMLDetailsElement | null)?.open === true
          renderForm()
          const el = document.getElementById('set-env-details') as HTMLDetailsElement | null
          if (el && wasOpen) el.open = true
        }
      })
      .catch(() => {
        envLoading = false
      })
    // Populate installed agents & models asynchronously so settings open instantaneously
    void (async () => {
      const installedRes = await request<InstalledAgentsResult>('bridge.agent.installed', { workspaceId: wsId }).catch(() => null)
      if (!dialog('detail-dialog').open) return
      if (installedRes?.ok && installedRes.agents.length > 0) installed = installedRes.agents
      const curAgent = settingsRes.settings.defaultAgentId || installed[0]?.id || 'claude'
      const modelsRes = await request<AgentModelsResult>('bridge.agent.models', { agentId: curAgent }, 15000).catch(() => null)
      if (!dialog('detail-dialog').open) return
      if (modelsRes?.ok) models = modelsRes.models
      const agentSel = document.getElementById('set-agent') as HTMLSelectElement | null
      const modelSel = document.getElementById('set-model') as HTMLSelectElement | null
      if (agentSel && installed.length > 0) {
        agentSel.innerHTML = installed
          .map((a) => `<option value="${escape(a.id)}" ${a.id === settingsRes.settings.defaultAgentId ? 'selected' : ''}>${escape(a.name)}</option>`)
          .join('')
      }
      if (modelSel) {
        modelSel.innerHTML = `<option value="">跟随 Agent 默认</option>${models
          .map((m) => `<option value="${escape(m.id)}" ${m.id === settingsRes.settings.defaultModel ? 'selected' : ''}>${escape(m.label)}</option>`)
          .join('')}`
      }
    })()
  } catch (err) {
    showDetail('设置与工作区', 'SETTINGS', `<div class="art-feedback error">读取设置失败：${escape(errorText(err))}</div>`)
  }
}

$('workspace-switcher').onclick = () => { if (!busy) openPicker('workspace') }
$('source-button').onclick = () => openPicker('agent')
$('target-button').onclick = () => openPicker('gpt')
$('session-search').oninput = renderSessions
$('refresh-all-button').onclick = () => void refreshAll()
$('refresh-sessions').onclick = () => {
  if (picker === 'workspace') void refreshWorkspaceList()
  else void refreshScope()
}
$('refresh-source').onclick = () => void refreshScope(false)
$('refresh-target').onclick = () => void refreshScope(false)
$('fetch-button').onclick = () => void fetchReply()
$('backfill-button').onclick = () => {
  if (instance?.selectedBackfillBotChat) requestBotChatSend()
  else void backfill(false)
}
$('backfill-send-button').onclick = () => {
  if (busy === 'backfill') { void cancelActiveOperation(); return }
  if (instance?.selectedBackfillBotChat) requestBotChatSend()
  else void backfill(true)
}
$<HTMLInputElement>('auto-select-files').onchange = event => {
  if (!instance || busy) return
  patch({ autoSelectFiles: (event.target as HTMLInputElement).checked })
}
$('clear-draft').onclick = clearDraft
$('diagnostics-button').onclick = () => void openSettingsDialog()
$('save-state').onclick = () => { if (saveError) void flushSave() }
$('save-state').setAttribute('role', 'button')
$('save-state').tabIndex = 0
$('save-state').onkeydown = event => { if (event.key === 'Enter' && saveError) void flushSave() }
$('reply-editor').oninput = () => {
  const text = $<HTMLTextAreaElement>('reply-editor').value
  if (source) source.edited = true
  draftRevision++; extractSeq++; filesBusy = false
  invalidateExtraction()
  patch({ replyDraft: text, ...(!text.trim() ? { attachments: instance!.attachments.filter(attachment => attachment.source === 'manual') } : {}) }); notice('backfill-feedback')
  clearTimeout(extractTimer)
  const e = epoch
  if (text.trim()) extractTimer = setTimeout(() => { if (e === epoch) void extractFiles(text) }, 600)
}
$('preview-toggle').onclick = () => {
  previewing = !previewing
  $('reply-editor').hidden = previewing; $('reply-preview').hidden = !previewing
  $('preview-toggle').setAttribute('aria-pressed', String(previewing))
  $('preview-toggle').title = previewing ? '继续编辑正文' : '预览正文'
  $('preview-label').textContent = previewing ? '编辑' : '预览'
  $('preview-toggle').setAttribute('aria-label', $('preview-toggle').title)
  if (previewing) renderPreview(); else $<HTMLTextAreaElement>('reply-editor').focus()
}
$('expand-editor').onclick = () => {
  const focus = $('app').classList.toggle('focus-editor')
  $('expand-editor').setAttribute('aria-pressed', String(focus))
  $('expand-editor').title = focus ? '退出专注编辑 · Esc' : '专注编辑'
  $('expand-editor').setAttribute('aria-label', $('expand-editor').title)
}
$('add-file-button').onclick = () => { $('file-form').hidden = !$('file-form').hidden; if (!$('file-form').hidden) $('file-path').focus() }
$('cancel-file').onclick = () => { $('file-form').hidden = true }
$('file-form').onsubmit = event => {
  event.preventDefault()
  const path = $<HTMLInputElement>('file-path').value.trim().replace(/^"(.*)"$/, '$1')
  if (path) void authorizeFiles([{ path, source: 'manual' }])
}
$('select-all').onchange = () => {
  if (!instance || busy || filesBusy) return
  const files = mergeFiles(candidates, instance.attachments.map(attachmentCandidate)).filter(selectable)
  const selected = new Set(instance.attachments.map(a => pathKey(a.realPath)))
  if (!$<HTMLInputElement>('select-all').checked) patch({ attachments: instance.attachments.filter(a => !files.some(c => key(c) === pathKey(a.realPath))) })
  else void authorizeFiles(files.filter(c => !selected.has(key(c))).map(c => ({ path: c.path, source: c.source === 'manual' ? 'manual' : 'auto' })))
}
document.querySelectorAll<HTMLElement>('.close-dialog').forEach(el => el.onclick = () => el.closest('dialog')?.close())
document.querySelectorAll<HTMLDialogElement>('dialog').forEach(el => el.onclick = event => {
  if (event.target !== el) return
  const r = el.getBoundingClientRect()
  if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) el.close()
})
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !document.querySelector('dialog[open]')) {
    $('app').classList.remove('focus-editor')
    $('expand-editor').setAttribute('aria-pressed', 'false')
    $('expand-editor').title = '专注编辑'
    $('expand-editor').setAttribute('aria-label', '专注编辑')
  }
  if ((event.ctrlKey || event.metaKey) && event.key === 's') { event.preventDefault(); void flushSave() }
})
const artifactsView = createArtifactsView($('artifacts-view'), {
  request,
  getWorkspaceId: () => context?.workspaceId || instance?.workspaceId || undefined,
  getChatGptTabs: () => aiTabs(),
  refreshScope: async () => { await refreshScope(false) },
  showDetail: (title, kind, html, actions) => {
    showDetail(title, kind, html)
    if (actions && actions.length > 0) {
      $('detail-actions').hidden = false
      $('detail-actions').innerHTML = actions
        .map((a, idx) => `<button class="button ${a.primary ? 'primary' : 'secondary'}" data-art-modal-act="${idx}">${escape(a.label)}</button>`)
        .join('')
      actions.forEach((a, idx) => {
        const btn = $('detail-actions').querySelector<HTMLButtonElement>(`[data-art-modal-act="${idx}"]`)
        if (btn) btn.onclick = a.onClick
      })
    }
  },
  closeDetail: () => {
    if (dialog('detail-dialog').open) dialog('detail-dialog').close()
  }
})
const reverseView = document.getElementById('reverse-view')
  ? createReverseView($('reverse-view'), {
      request,
      getWorkspaceId: () => context?.workspaceId || instance?.workspaceId || undefined,
      getWorkspaceName: () => context?.displayName || scope?.workspace?.name || '当前工作区',
      getChatGptTabs: () => aiTabs(),
      openSettings: () => void openSettingsDialog(),
      refreshScope: async () => { await refreshScope(false) },
      showDetail: (title, kind, html, actions) => {
        showDetail(title, kind, html)
        if (actions && actions.length > 0) {
          $('detail-actions').hidden = false
          $('detail-actions').innerHTML = actions
            .map((a, idx) => `<button class="button ${a.primary ? 'primary' : 'secondary'}" data-rev-modal-act="${idx}">${escape(a.label)}</button>`)
            .join('')
          actions.forEach((a, idx) => {
            const btn = $('detail-actions').querySelector<HTMLButtonElement>(`[data-rev-modal-act="${idx}"]`)
            if (btn) btn.onclick = a.onClick
          })
        }
      },
      closeDetail: () => {
        if (dialog('detail-dialog').open) dialog('detail-dialog').close()
      }
    })
  : null
$('tab-handoff').onclick = () => {
  if (activeView === 'handoff') return
  activeView = 'handoff'
  artifactsView.deactivate()
  reverseView?.deactivate()
  syncViewVisibility()
}
$('tab-artifacts').onclick = () => {
  if (activeView === 'artifacts') return
  activeView = 'artifacts'
  reverseView?.deactivate()
  syncViewVisibility()
  void artifactsView.activate()
}
const tabReverseEl = document.getElementById('tab-reverse')
if (tabReverseEl && reverseView) {
  tabReverseEl.onclick = () => {
    if (activeView === 'reverse') return
    activeView = 'reverse'
    artifactsView.deactivate()
    syncViewVisibility()
    void reverseView.activate()
  }
}
window.addEventListener('focus', () => {
  void loadWorkspace()
  // Debounce automatic focus refresh so clicking the manual refresh button (which focuses the frame first)
  // never collides with an in-flight automatic refresh; the manual click cancels this pending timer.
  clearTimeout(focusRefreshTimer)
  focusRefreshTimer = setTimeout(() => {
    if (!destroyed && !busy && !globalRefreshing && !refreshing) void refreshScope()
  }, 350)
})
window.addEventListener('pagehide', () => { void flushSave() })
disposables.push(orca.on('workspace.changed', () => {
  if (pinnedWorkspaceId) return
  void loadWorkspace()
  void artifactsView.onWorkspaceChanged()
  void reverseView?.onWorkspaceChanged()
}))
disposables.push(orca.on('theme', (theme) => {
  const isLight = theme?.colorScheme === 'light'
  document.documentElement.classList.toggle('light', isLight)
  document.documentElement.classList.toggle('dark', !isLight)
}))
disposables.push(orca.plugin.on('bridge.ui.downloadDirChanged', (payload) => {
  const p = payload as { downloadDir?: string; customDownloadDir?: string | null } | null
  if (p && typeof p.downloadDir === 'string') {
    artifactsView.syncDownloadDir(p.downloadDir, p.customDownloadDir ?? null)
  }
}))
disposables.push(orca.plugin.on('bridge.ui.navigate', (payload) => {
  const view = (payload as { view?: string } | null)?.view
  if (view === 'handoff') $('tab-handoff').click()
  else if (view === 'artifacts') $('tab-artifacts').click()
  else if (view === 'reverse') document.getElementById('tab-reverse')?.click()
  else if (view === 'settings') void openSettingsDialog()
  else if (view === 'close-dialog') {
    for (const id of ['session-dialog', 'detail-dialog']) if (dialog(id).open) dialog(id).close()
  }
}))
disposables.push(orca.on('agent.status.changed', payload => {
  // Status events are frequent while an Agent streams; never query the CLI on each event.
  const event = payload as unknown as { sessionId?: string; orcaSessionId?: string; state?: string }
  const id = event.orcaSessionId || event.sessionId
  const agent = scope?.cliAgents?.find(a => a.orcaSessionId === id)
  if (agent && event.state) { agent.state = event.state; if (dialog('session-dialog').open) renderSessions() }
}))
window.addEventListener('unload', () => { destroyed = true; disposables.forEach(d => d.dispose()) })
void loadWorkspace()
