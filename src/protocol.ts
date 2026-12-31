// Shared panel <-> worker contract for AI Bridge V0.1.
export {}

export interface WorkspaceContext {
  workspaceId?: string
  branch: string
  displayName: string
  terminals: { id: string; title?: string }[]
}

export interface WorkspaceSummary {
  id: string
  kind: 'worktree' | 'folder'
  name: string
  project: string | null
  projectId: string | null
  path: string
  branch: string | null
  hostId: string | null
}

export interface WorkspaceContextResult {
  workspaceId: string | null
  context: WorkspaceContext | null
}

export interface WorkspaceListResult {
  workspaces: WorkspaceSummary[]
  truncated: boolean
}

export interface BrowserTabInfo {
  browserPageId: string
  url: string
  title: string
  worktreeId?: string
  active?: boolean
  loaded?: boolean
}

export type AiPlatform = 'chatgpt' | 'deepseek' | 'kimi' | 'doubao' | 'gemini'

export interface AiTabInfo extends BrowserTabInfo {
  platform: AiPlatform
  platformName: string
  kind: 'conversation' | 'blank'
  conversationTitle: string
  label: string
  blank: boolean
}

export interface HostAgentInfo {
  terminalId: string | null
  title: string | null
  agent: string | null
  state: 'working' | 'blocked' | 'waiting' | 'done'
  stateStartedAt: number
  sessionId?: string | null
  task?: { title: string } | null
  kind: 'chat' | 'terminal'
}

export interface CliAgentInfo {
  orcaSessionId: string
  kind: string
  agent: string
  state: string
  worktreeId?: string
  workspace?: string
  repo?: string
  hostId?: string
  paneKey?: string
  title?: string
  updatedAt?: number
}

export interface BotInfo {
  id: string
  name: string
  agent: string
  paused: boolean
  chatCount: number
  hasHome: boolean
}

export interface BotChatTurn {
  state?: string
  outcome?: string
  at?: number
}

export interface BotChatInfo {
  id: string
  botId: string
  botName: string
  title: string | null
  home: boolean
  homeOf: string | null
  self: boolean
  closed: boolean
  paused: boolean
  lastActivityAt: number | null
  lastAsked: string | null
  lastSaid: string | null
  lastTurn: BotChatTurn | null
}

export interface BotChatCatalogError {
  botId: string
  botName: string
  code?: string
  message: string
}

export interface BotChatCatalogResult {
  ok: boolean
  supported: boolean
  bots: BotInfo[]
  chats: BotChatInfo[]
  errors: BotChatCatalogError[]
  errorCode?: string
  message?: string
  durationMs?: number
}

export interface SelectedBotChat {
  botId: string
  botName: string
  sessionId: string
  home: boolean
  homeOf: string | null
  title?: string | null
}

export interface SelectorMapping {
  hostWorkspaceId: string
  workspaceKind: string
  workspacePath: string
  cliSelectorKind: 'identity' | 'id' | 'path'
  cliSelector: string
  cliWorktreeId: string
  cliInstanceId?: string
  cliIdentityKey?: string
  selectorVerified: boolean
  tabsWorktreeIdsVerified: boolean
  agentsWorktreeIdsVerified: boolean
  attempts: string[]
}

export interface ScopeResult {
  ok: boolean
  code?: string
  message?: string
  workspaceId: string
  durationMs: number
  workspace?: WorkspaceSummary
  mapping?: SelectorMapping
  tabs?: BrowserTabInfo[]
  aiTabs?: AiTabInfo[]
  /** Legacy field kept for existing consumers; contains only ChatGPT tabs. */
  chatgptTabs?: BrowserTabInfo[]
  hostAgents?: HostAgentInfo[]
  cliAgents?: CliAgentInfo[]
  mismatches?: string[]
  agentSessionIdNote?: string
  tabsError?: string
  hostAgentsError?: string
  cliAgentsError?: string
}

export interface InstalledAgent {
  id: string
  name: string
  default: boolean
}

export interface InstalledAgentsResult {
  ok: boolean
  workspaceId: string
  agents: InstalledAgent[]
  errorCode?: string
  message?: string
  durationMs: number
}

export type OperationMode = 'dispatch' | 'collect'

export interface SelectedChatGpt {
  browserPageId: string
  url: string
}

export type FileKindLabel =
  | 'markdown'
  | 'json'
  | 'text'
  | 'code'
  | 'log'
  | 'image'
  | 'pdf'
  | 'archive'
  | 'document'
  | 'other'
  | 'directory'
  | 'missing'
  | 'blocked'

export interface FileCandidate {
  path: string
  realPath: string | null
  name: string
  exists: boolean
  kind: FileKindLabel
  ext: string
  size: number | null
  mtimeMs: number | null
  isDirectory: boolean
  isRegularFile: boolean
  symlink: boolean
  previewable: boolean
  uploadable: boolean
  reason?: string
  outsideWorkspace: boolean
  requiresConfirmation: boolean
  source?: string
  label?: string
}

export interface SelectedAttachment {
  path: string
  realPath: string
  name: string
  size: number
  mtimeMs: number
  outsideWorkspace: boolean
  confirmedOutside: boolean
  fileType: FileKindLabel
  addedAt: number
  /** manual = added by the user; auto = selected from reply-extracted files (legacy records treated as auto). */
  source?: 'manual' | 'auto'
}

export interface DispatchRecord {
  kind: 'send' | 'launch'
  status: 'accepted' | 'queued' | 'launched' | 'failed' | 'unknown'
  agentSessionId: string | null
  requestId: string | null
  operationId: string | null
  delivery: string | null
  message: string
  sentAt: number
  errorCode?: string
}

export interface BackfillAttachmentRecord {
  path: string
  name: string
  size: number
  status: 'uploaded' | 'failed' | 'not_attempted' | 'unknown'
  message?: string
}

export interface BackfillAttachmentTiming {
  name: string
  status: BackfillAttachmentResult['status']
  uploadMs: number
  confirmMs: number
  totalMs: number
}

export interface BackfillDiagnostics {
  workspaceTargetValidationMs: number
  inputInspectionMs: number
  bodyFillMs: number
  attachmentTotalMs: number
  attachments: BackfillAttachmentTiming[]
  sendReadyWaitMs: number
  sendActionMs: number
  sendConfirmMs: number
  totalMs: number
  cliCalls: number
  cliTotalMs: number
  notes?: string[]
}

export interface BackfillRecord {
  completedAt: number
  status: 'success' | 'partial' | 'failed' | 'blocked' | 'interrupted' | 'cancelled'
  bodyStatus: 'not_attempted' | 'filled' | 'failed' | 'unknown'
  bodyVerified: boolean
  attachments: BackfillAttachmentRecord[]
  interrupted: boolean
  message: string
  diagnostics?: BackfillDiagnostics
}

export interface BackfillProgress {
  current: number
  total: number
}

export interface BackfillCancelResult {
  ok: boolean
  status: 'cancelling' | 'not_found' | 'operation_id_mismatch' | 'invalid_params'
  operationId?: string
  activeOperationId?: string
  message?: string
}

export interface BackfillOperationStatusResult {
  status: 'running' | 'cancelling' | 'not_found' | 'operation_id_mismatch' | 'invalid_params'
  operationId?: string
  activeOperationId?: string
  progress?: BackfillProgress
  phase?: string
  cancelRequested?: boolean
  startedAt?: number
  message?: string
}

export interface WorkspaceInstance {
  schemaVersion: 1
  workspaceId: string
  createdAt: number
  selectedChatGpt: SelectedChatGpt | null
  selectedAgentSessionId: string | null
  /** Selected Bot Chat source (separate from workspace Agent selection for backward compatibility). */
  selectedBotChat?: SelectedBotChat | null
  /** Optional local Bot Chat used as the backfill target instead of a web AI tab. */
  selectedBackfillBotChat?: SelectedBotChat | null
  promptDraft: string
  replyDraft: string
  mode: OperationMode
  /** Auto-select valid files recognized from a fetched reply; persisted per workspace instance (default true). */
  autoSelectFiles?: boolean
  attachments: SelectedAttachment[]
  lastDispatch: DispatchRecord | null
  lastBackfill: BackfillRecord | null
}

export interface InstanceGetResult {
  workspaceId: string
  instance: WorkspaceInstance | null
}

export interface InstanceCreateResult {
  workspaceId: string
  created: boolean
  instance: WorkspaceInstance
}

export interface InstanceUpdatePatch {
  selectedChatGpt?: SelectedChatGpt | null
  selectedAgentSessionId?: string | null
  selectedBotChat?: SelectedBotChat | null
  selectedBackfillBotChat?: SelectedBotChat | null
  promptDraft?: string
  replyDraft?: string
  mode?: OperationMode
  autoSelectFiles?: boolean
  attachments?: SelectedAttachment[]
  lastDispatch?: DispatchRecord | null
  lastBackfill?: BackfillRecord | null
}

export interface InstanceUpdateResult {
  workspaceId: string
  instance: WorkspaceInstance
}

export interface ExtractFilesResult {
  ok: boolean
  code?: string
  message?: string
  workspaceId: string
  sourceKind?: 'workspace-agent' | 'bot-chat'
  relativeBase?: 'workspace' | 'ambiguous' | 'manual'
  resolution?: { mode: string; path: string | null; valid: boolean; source: string } | null
  warnings?: string[]
  candidates: FileCandidate[]
  durationMs: number
}

export interface ScanDirectoryResult {
  ok: boolean
  code?: string
  message?: string
  workspaceId: string
  dir?: string
  realDir?: string
  files: FileCandidate[]
  skipped: { name: string; reason: string }[]
  durationMs: number
}

export type FileAuthorizeResult =
  | { status: 'ok'; candidate: FileCandidate; attachment: SelectedAttachment | null }
  | { status: 'confirmation_required'; candidate: FileCandidate; message: string }
  | { status: 'error'; code: string; message: string; candidate?: FileCandidate }

export type FilePreviewResult =
  | { status: 'ok'; file: FileCandidate; previewKind: 'markdown' | 'json' | 'text' | 'code'; content: string; truncated: boolean }
  | { status: 'confirmation_required'; file: FileCandidate; message: string }
  | { status: 'error'; code: string; message: string; file?: FileCandidate }

export interface SendAgentResult {
  workspaceId: string
  status: 'accepted' | 'queued' | 'failed' | 'unknown'
  message: string
  requestId?: string
  retryRequestId?: string
  receipt?: { orcaSessionId: string; requestId: string; delivery?: string }
  errorCode?: string
  exitCode?: number | null
  timedOut?: boolean
  instance: WorkspaceInstance | null
}

export interface LaunchAgentResult {
  workspaceId: string
  status: 'launched' | 'partial' | 'failed' | 'unknown'
  message: string
  agentId: string
  sessionId?: string
  worktreeId?: string
  operationId?: string
  promptOutcome?: string
  promptRequestId?: string
  errorCode?: string
  exitCode?: number | null
  timedOut?: boolean
  outcomeKind?: string
  instance: WorkspaceInstance | null
}

export interface ReplyMessage {
  entryIndex: number
  text: string
  charCount: number
  preview: string
  truncated?: boolean
}

export interface AgentReadResult {
  ok: boolean
  workspaceId: string
  agentSessionId: string
  sourceKind?: 'workspace-agent' | 'bot-chat'
  botChat?: SelectedBotChat
  chatClosed?: boolean
  botPaused?: boolean
  state?: string
  agentState?: string
  limited?: boolean
  entryCount?: number
  messages: ReplyMessage[]
  errorCode?: string
  message?: string
}

export type CompletionKind =
  | 'running'
  | 'queued'
  | 'submitted'
  | 'blocked'
  | 'done_success'
  | 'failed'
  | 'cancelled'
  | 'ended'
  | 'unknown'

export interface CompletionInfo {
  kind: CompletionKind
  label: string
  outcome?: string
  stage?: string
  blockedOn?: string
  message: string
}

export interface AgentStatusResult {
  ok: boolean
  workspaceId: string
  agentSessionId: string
  sourceKind?: 'workspace-agent' | 'bot-chat'
  botChat?: SelectedBotChat
  chatClosed?: boolean
  botPaused?: boolean
  agentState?: string
  completion: CompletionInfo
  requestId?: string
  rawStatus?: string
  errorCode?: string
  message?: string
}

export interface BackfillAttachmentResult {
  path: string
  name: string
  size: number
  status: 'uploaded' | 'failed' | 'not_attempted' | 'unknown'
  message?: string
}

export interface BackfillSendResult {
  status: 'not_requested' | 'not_attempted' | 'sent' | 'failed' | 'unknown'
  message?: string
  finalUrl?: string
}

export interface BackfillResult {
  ok: boolean
  workspaceId: string
  status: 'success' | 'partial' | 'failed' | 'blocked' | 'interrupted' | 'cancelled'
  target: { browserPageId: string; url: string; title?: string }
  body: { status: 'not_attempted' | 'filled' | 'failed' | 'unknown'; verified: boolean; message?: string }
  attachments: BackfillAttachmentResult[]
  send?: BackfillSendResult
  interrupted: boolean
  interruptedReason?: string
  existingContent?: { hasDraft: boolean; hasAttachments: boolean; message: string }
  errorCode?: string
  message: string
  diagnostics?: BackfillDiagnostics
  instance: WorkspaceInstance | null
  durationMs: number
}

export interface MigrationStatus {
  schemaVersion: number
  legacyPluginKey: string
  legacySourcePath: string | null
  migrated: number
  skippedExisting: number
  invalid: number
  errors: string[]
  completedAt: number | null
  pending?: boolean
}

export interface WorkspaceEventInfo {
  count: number
  receivedAt: number | null
  workspaceId: string | null
  lastContext: WorkspaceContext | null
}

export interface OpenPanelResult {
  ok: boolean
  exitCode?: number | null
  stdout: string
  stderr: string
  errorCode?: string
  errorMessage?: string
}

export type ArtifactPlatform = 'chatgpt'
export type ArtifactKind = 'image' | 'file'
export type ArtifactUrlStatus = 'direct' | 'locator_only' | 'expired' | 'unknown'
export type ArtifactImageQuality = 'original' | 'preview_only' | 'unknown'

export interface ArtifactLocator {
  strategy: 'chatgpt-dom-v1'
  turnKey?: string
  turnIndex?: number
  messageKey?: string
  elementRole: 'image' | 'link' | 'button' | 'card'
  label?: string
  hrefHint?: string
  assetIdHint?: string
  occurrenceIndex: number
}

export interface ArtifactRecord {
  id: string
  schemaVersion: 1
  platform: ArtifactPlatform
  sessionUrl: string
  sessionTitle: string
  conversationId: string
  workspaceId?: string
  kind: ArtifactKind
  name: string
  mimeType?: string
  ext?: string
  width?: number
  height?: number
  sizeBytes?: number
  downloadUrl: string | null
  previewUrl?: string | null
  urlStatus: ArtifactUrlStatus
  urlObservedAt?: number
  imageQuality?: ArtifactImageQuality
  imageQualityNote?: string
  locator: ArtifactLocator
  discoveredAt: number
  lastSeenAt: number
  lastDownloadedAt?: number
  lastSavedPath?: string
}

export interface ArtifactSessionGroup {
  sessionUrl: string
  sessionTitle: string
  platform: ArtifactPlatform
  conversationId: string
  lastSeenAt: number
  artifactCount: number
  imageCount: number
  fileCount: number
  suppressedCount: number
  artifacts: ArtifactRecord[]
}

export interface ArtifactScanResult {
  ok: boolean
  mode: 'auto' | 'manual'
  sessionUrl?: string
  sessionTitle?: string
  conversationId?: string
  added: number
  updated: number
  restored: number
  skippedSuppressed: number
  totalInSession: number
  virtualizedHint?: boolean
  errorCode?: string
  message: string
  durationMs: number
}

export interface ArtifactListResult {
  ok: boolean
  scope: 'current' | 'all'
  currentSessionUrl?: string | null
  groups: ArtifactSessionGroup[]
  totalArtifacts: number
  totalSessions: number
  downloadDir: string
  customDownloadDir: string | null
  message?: string
}

export interface ArtifactPreviewResult {
  ok: boolean
  artifactId: string
  dataUrl?: string
  mimeType?: string
  width?: number
  height?: number
  imageQuality?: ArtifactImageQuality
  imageQualityNote?: string
  refreshed?: boolean
  source?: 'local_file' | 'direct_url' | 'page_context'
  errorCode?: string
  message?: string
}

export interface ArtifactDownloadTimings {
  localMs: number
  pageMs: number
  networkMs: number
  confirmMs: number
  totalMs: number
}

export type ArtifactDownloadStatus = 'idle' | 'queued' | 'downloading' | 'downloaded' | 'failed'

export interface ArtifactDownloadTaskState {
  artifactId: string
  name: string
  sessionUrl: string
  status: ArtifactDownloadStatus
  queuedAt?: number
  startedAt?: number
  finishedAt?: number
  savedPath?: string
  sizeBytes?: number
  method?: 'direct_fetch' | 'orca_download' | 'page_fetch' | 'data_url'
  errorCode?: string
  errorMessage?: string
  timings?: ArtifactDownloadTimings
}

export interface ArtifactDownloadQueueSnapshot {
  activeCount: number
  queuedCount: number
  downloadingCount: number
  directActive: number
  pageActive: number
  tasks: ArtifactDownloadTaskState[]
}

export interface ArtifactEnqueueDownloadResult {
  ok: boolean
  destDir: string
  acceptedIds: string[]
  alreadyActiveIds: string[]
  alreadyDownloadedIds: string[]
  missingIds: string[]
  queue: ArtifactDownloadQueueSnapshot
  message: string
}

export interface ArtifactLocalActionResult {
  ok: boolean
  artifactId?: string
  path?: string
  missing?: boolean
  canCreate?: boolean
  blocked?: boolean
  errorCode?: string
  message: string
}

export interface ArtifactDownloadItemResult {
  artifactId: string
  name: string
  ok: boolean
  savedPath?: string
  sizeBytes?: number
  mimeType?: string
  imageQuality?: ArtifactImageQuality
  imageQualityNote?: string
  refreshedUrl?: boolean
  reusedExisting?: boolean
  method?: 'direct_fetch' | 'orca_download' | 'page_fetch' | 'data_url'
  timings?: ArtifactDownloadTimings
  errorCode?: string
  message: string
}

export interface ArtifactDownloadResult {
  ok: boolean
  destDir: string
  total: number
  succeeded: number
  failed: number
  items: ArtifactDownloadItemResult[]
  message: string
}

export interface ArtifactRefreshResult {
  ok: boolean
  refreshed: number
  failed: number
  items: { artifactId: string; ok: boolean; urlStatus?: ArtifactUrlStatus; message: string }[]
  message: string
}

export interface ArtifactDeleteResult {
  ok: boolean
  deletedCount: number
  message: string
}

export interface ArtifactOpenSourceResult {
  ok: boolean
  sessionUrl: string
  action?: 'switched' | 'created'
  browserPageId?: string
  errorCode?: string
  message: string
}

export interface ArtifactDownloadDirResult {
  ok: boolean
  downloadDir: string
  customDownloadDir: string | null
  message?: string
}

export interface ArtifactPickDownloadDirResult {
  ok: boolean
  cancelled: boolean
  selectedPath?: string
  downloadDir?: string
  customDownloadDir?: string | null
  errorCode?: string
  message: string
}

export type AwpDeliveryFormat = 'text' | 'markdown' | 'json'
export type AwpDeliveryMode = 'text' | 'artifact' | 'mixed'
export type AwpTaskStatus = 'completed' | 'requires_action' | 'failed' | 'timeout' | 'interrupted' | 'ambiguous'

export type OutboundPolicyMode = 'deny_all' | 'text_only' | 'allow_attachments'

export interface WorkspaceOutboundPolicy {
  schemaVersion: 1
  workspaceId: string
  mode: OutboundPolicyMode
  maxOutboundChars: number
  redactCheck: boolean
  updatedAt: number
}

export type AwpReverseRequestType =
  | 'inspect_structure'
  | 'inspect_tech_stack'
  | 'find_implementation'
  | 'analyze_code'
  | 'gather_context'
  | 'provide_artifact'
  | 'general_task'

export interface PendingReverseAction {
  agentRequestId: string
  parentRequestId: string
  type: AwpReverseRequestType
  task: string
  contextNeeded: string[]
  expectedFormat: AwpDeliveryFormat
  constraints: string[]
  round: number
  maxRounds: number
  chainDeadlineAt: number
  sessionUrl: string
  browserPageId: string
}

export type ReverseExecutionMode = 'confirm_only' | 'auto_readonly'

export interface ReverseSessionBinding {
  schemaVersion: 1
  workspaceId: string
  sessionUrl: string
  browserPageId: string
  conversationId?: string
  sessionTitle?: string
  targetAgentId: string
  targetModel?: string
  enabled: boolean
  executionMode: ReverseExecutionMode
  maxRounds: number
  baselineTurnKeys: string[]
  protocolInitializedAt?: number
  pausedReason?: string
  createdAt: number
  updatedAt: number
}

export type ReverseTaskStatus =
  | 'pending_confirmation'
  | 'awaiting_completion'
  | 'running_agent'
  | 'agent_still_running'
  | 'completed'
  | 'rejected'
  | 'failed'
  | 'stopped'
  | 'interrupted_by_restart'

export interface ReverseTaskRecord {
  agentRequestId: string
  parentRequestId: string
  scene: 'A' | 'B'
  workspaceId: string
  sessionUrl: string
  browserPageId: string
  turnKey?: string
  type: AwpReverseRequestType
  task: string
  contextNeeded: string[]
  expectedFormat: AwpDeliveryFormat
  constraints: string[]
  status: ReverseTaskStatus
  targetAgentId?: string
  targetModel?: string
  launchedSessionId?: string
  round: number
  maxRounds: number
  expiresAt?: number
  message?: string
  createdAt: number
  updatedAt: number
}

export interface ReverseStatusResult {
  ok: boolean
  workspaceId: string
  policy: WorkspaceOutboundPolicy
  readOnlyEnforcementSupported: boolean
  readOnlyEnforcementNote: string
  bindings: ReverseSessionBinding[]
  tasks: ReverseTaskRecord[]
  activeSceneBCount: number
  stopped: boolean
}

export interface AgentModelsResult {
  ok: boolean
  agentId: string
  models: { id: string; label: string; provider?: string }[]
  message?: string
}

export type CollabStatus =
  | 'waiting_chatgpt'
  | 'waiting_confirmation'
  | 'agent_investigating'
  | 'sending_back'
  | 'completed'
  | 'failed'
  | 'rejected'
  | 'stopped'
  | 'agent_still_running'
  | 'interrupted'

export interface CollabStep {
  at: number
  label: string
}

export interface CollabRecord {
  id: string
  schemaVersion: 1
  workspaceId: string
  initiator: 'agent' | 'chatgpt'
  initiatorLabel: string
  participantLabel: string
  agentId?: string
  agentModel?: string
  agentSessionId?: string
  sessionUrl: string
  sessionTitle: string
  browserPageId?: string
  summary: string
  status: CollabStatus
  statusText: string
  steps: CollabStep[]
  artifactCount: number
  startedAt: number
  updatedAt: number
  endedAt?: number
  durationMs?: number
  debug?: {
    requestId?: string
    agentRequestId?: string
    turnKey?: string
    taskType?: string
    errorCode?: string
    detail?: string
  }
}

export interface CollabListResult {
  ok: boolean
  workspaceId: string
  records: CollabRecord[]
  pendingConfirmations: ReverseTaskRecord[]
  bindings: ReverseSessionBinding[]
  activeCount: number
  policy: WorkspaceOutboundPolicy
}

export interface WorkspaceBridgeSettings {
  schemaVersion: 1
  workspaceId: string
  defaultAgentId: string
  defaultModel: string
  maxReverseRounds: number
  collabTimeoutMinutes: number
  updatedAt: number
}

export interface BridgeSettingsResult {
  ok: boolean
  workspaceId: string
  policy: WorkspaceOutboundPolicy
  settings: WorkspaceBridgeSettings
  downloadDir: string
  customDownloadDir: string | null
}

export type SkillInstallScope = 'user' | 'project'
export type SkillInstallStatus = 'not_installed' | 'up_to_date' | 'update_available' | 'user_modified'

export interface SkillScopeState {
  scope: SkillInstallScope
  path: string
  status: SkillInstallStatus
  installedVersion?: string
}

export interface SkillStatusResult {
  ok: boolean
  bundledVersion: string
  user: SkillScopeState
  project: SkillScopeState
  compatibilityNote: string
  message?: string
}

export interface SkillActionResult {
  ok: boolean
  requiresConfirmation?: boolean
  path?: string
  status?: SkillStatusResult
  message: string
}

export interface EnvHealthCheckResult {
  ok: boolean
  workspaceId: string
  chatgpt: { status: 'logged_in' | 'not_logged_in' | 'no_tab'; detail: string }
  mcp: { status: 'ready' | 'unavailable'; detail: string }
  skill: SkillStatusResult
  policy: WorkspaceOutboundPolicy
}

export type AwpErrorCode =
  | 'invalid_params'
  | 'duplicate_request_id'
  | 'not_logged_in'
  | 'session_busy'
  | 'session_not_found'
  | 'composer_not_empty'
  | 'attachment_outside_workspace_blocked'
  | 'attachment_failed'
  | 'send_failed'
  | 'send_unknown'
  | 'turn_not_matched'
  | 'still_generating'
  | 'task_timeout'
  | 'page_switched_or_drifted'
  | 'concurrent_user_message'
  | 'protocol_marker_missing'
  | 'protocol_format_mismatch'
  | 'protocol_result_incomplete'
  | 'protocol_multiple_blocks'
  | 'protocol_empty_result'
  | 'protocol_invalid_json'
  | 'artifact_attribution_uncertain'
  | 'artifact_not_ready'
  | 'no_result_produced'
  | 'outbound_policy_denied'
  | 'outbound_attachments_denied'
  | 'outbound_text_too_long'
  | 'outbound_secret_detected'
  | 'outbound_upload_blocked'
  | 'reverse_request_invalid'
  | 'reverse_request_action_denied'
  | 'reverse_request_multiple_blocks'
  | 'reverse_round_limit_exceeded'
  | 'reverse_chain_timeout'
  | 'reverse_request_not_found'
  | 'reverse_request_already_completed'
  | 'reverse_caller_mismatch'
  | 'session_context_modified_by_user'
  | 'reverse_collab_stopped'

export interface AwpAttachmentInput {
  path: string
}

export type AwpSessionTarget =
  | { mode: 'new' }
  | { mode: 'reuse'; browserPageId?: string; sessionUrl?: string }

export interface AwpTaskInput {
  workspaceId: string
  prompt: string
  session: AwpSessionTarget
  attachments?: AwpAttachmentInput[]
  deliveryMode?: AwpDeliveryMode
  format?: AwpDeliveryFormat
  timeoutMs?: number
  requestId?: string
  allowReverseRequest?: boolean
  maxReverseRounds?: number
}

export interface CompleteTaskInput {
  workspaceId: string
  agentRequestId: string
  status: 'completed' | 'failed' | 'denied'
  content?: string
  attachments?: AwpAttachmentInput[]
  reason?: string
  timeoutMs?: number
}

export interface AwpArtifactSummary {
  id: string
  name: string
  kind: ArtifactKind
  mimeType?: string
  ext?: string
  width?: number
  height?: number
  urlStatus: ArtifactUrlStatus
  imageQuality?: ArtifactImageQuality
  imageQualityNote?: string
}

export interface AwpTaskOutput {
  ok: boolean
  status: AwpTaskStatus
  requestId: string
  platform: 'chatgpt'
  session?: {
    browserPageId: string
    sessionUrl: string
    conversationId?: string
    mode: 'new' | 'reuse'
    turnKey?: string
  }
  result?: {
    format?: AwpDeliveryFormat
    content?: string
    json?: unknown
    protocolMatched: boolean
  }
  pendingAction?: PendingReverseAction
  artifacts: AwpArtifactSummary[]
  attachments?: { path: string; name: string; status: string; message?: string }[]
  errorCode?: AwpErrorCode
  message: string
  durationMs: number
}

export type PlatformSupportStatus = 'supported' | 'unsupported' | 'unknown'
export type PluginVerifiedStatus = 'verified' | 'unverified' | 'unsupported'
export type SessionAvailability = 'available' | 'unavailable' | 'unknown'

export interface CapabilityItem {
  id: string
  name: string
  platformSupport: PlatformSupportStatus
  pluginVerified: PluginVerifiedStatus
  sessionAvailable: SessionAvailability
  summary: string
  constraints?: string[]
}

export interface PlatformCapabilities {
  platform: 'chatgpt'
  displayName: string
  protocolVersion: 'AWP/1'
  deliveryModes: AwpDeliveryMode[]
  formats: AwpDeliveryFormat[]
  uploadLimits: {
    pluginMaxFileBytes: number
    pluginMaxTotalBytes: number
    pluginMaxAttachments: number
    supportsZip: boolean
    workspaceBoundaryOnly: boolean
    supportedExtensions: string[]
    verifiedExtensions: string[]
    formatVerificationNote: string
    platformLimitsNote: string
  }
  capabilities: CapabilityItem[]
  runtime: {
    workspaceBound: boolean
    openChatGptSessions: number
    openBlankTabs: number
    defaultDownloadDir: string
  }
}

export interface CapabilitiesResult {
  ok: true
  schemaVersion: 1
  platforms: PlatformCapabilities[]
}

declare module 'orca' {
  interface PluginRequests {
    'bridge.workspace.context': { output: WorkspaceContextResult }
    'bridge.workspace.list': { output: WorkspaceListResult }
    'bridge.workspace.eventInfo': { output: WorkspaceEventInfo }
    'bridge.migration.status': { output: MigrationStatus }
    'bridge.scope.targets': { input: { workspaceId: string; light?: boolean }; output: ScopeResult }
    'bridge.instance.get': { input: { workspaceId: string }; output: InstanceGetResult }
    'bridge.instance.create': { input: { workspaceId: string }; output: InstanceCreateResult }
    'bridge.instance.update': {
      input: { workspaceId: string; patch: InstanceUpdatePatch }
      output: InstanceUpdateResult
    }
    'bridge.agent.installed': { input: { workspaceId: string }; output: InstalledAgentsResult }
    'bridge.agent.launch': {
      input: { workspaceId: string; agentId: string; prompt: string; scopeMode?: 'active_ui' | 'bound_worktree' }
      output: LaunchAgentResult
    }
    'bridge.agent.send': {
      input: {
        workspaceId: string
        agentSessionId: string
        text: string
        botChat?: SelectedBotChat
        retryRequestId?: string
        scopeMode?: 'active_ui' | 'bound_worktree'
      }
      output: SendAgentResult
    }
    'bridge.agent.read': {
      input: {
        workspaceId: string
        agentSessionId: string
        botChat?: SelectedBotChat
        limit?: number
        scopeMode?: 'active_ui' | 'bound_worktree'
      }
      output: AgentReadResult
    }
    'bridge.agent.status': {
      input: {
        workspaceId: string
        agentSessionId: string
        botChat?: SelectedBotChat
        requestId?: string
        timeoutSeconds?: number
        scopeMode?: 'active_ui' | 'bound_worktree'
      }
      output: AgentStatusResult
    }
    'bridge.botChats.list': {
      input?: Record<string, never>
      output: BotChatCatalogResult
    }
    'bridge.files.extract': {
      input: { workspaceId: string; text: string; sourceKind?: 'workspace-agent' | 'bot-chat' }
      output: ExtractFilesResult
    }
    'bridge.files.scan': {
      input: { workspaceId: string; dir: string }
      output: ScanDirectoryResult
    }
    'bridge.files.authorize': {
      input: { workspaceId: string; path: string; confirmOutside?: boolean; source?: string; label?: string }
      output: FileAuthorizeResult
    }
    'bridge.files.preview': {
      input: { workspaceId: string; path: string; confirmOutside?: boolean }
      output: FilePreviewResult
    }
    'bridge.browser.backfill': {
      input: {
        workspaceId: string
        target: SelectedChatGpt
        text: string
        attachments: SelectedAttachment[]
        send?: boolean
        operationId?: string
        scopeMode?: 'active_ui' | 'bound_worktree'
      }
      output: BackfillResult
    }
    'bridge.browser.cancel': {
      input: { workspaceId?: string; operationId?: string }
      output: BackfillCancelResult
    }
    'bridge.browser.status': {
      input: { workspaceId?: string; operationId?: string }
      output: BackfillOperationStatusResult
    }
    'bridge.panel.open': { output: OpenPanelResult }
    'bridge.artifact.scan': {
      input: { workspaceId?: string; browserPageId?: string; url?: string; mode?: 'auto' | 'manual' }
      output: ArtifactScanResult
    }
    'bridge.artifact.list': {
      input: { scope: 'current' | 'all'; workspaceId?: string; sessionUrl?: string; kind?: ArtifactKind }
      output: ArtifactListResult
    }
    'bridge.artifact.preview': {
      input: { artifactId: string; workspaceId?: string }
      output: ArtifactPreviewResult
    }
    'bridge.artifact.download': {
      input: { artifactIds: string[]; workspaceId?: string; destDir?: string }
      output: ArtifactDownloadResult
    }
    'bridge.artifact.refresh': {
      input: { artifactIds: string[]; workspaceId?: string }
      output: ArtifactRefreshResult
    }
    'bridge.artifact.delete': {
      input: { artifactIds: string[] }
      output: ArtifactDeleteResult
    }
    'bridge.artifact.openSource': {
      input: { sessionUrl: string; workspaceId?: string }
      output: ArtifactOpenSourceResult
    }
    'bridge.artifact.setDownloadDir': {
      input: { downloadDir: string | null; workspaceId?: string }
      output: ArtifactDownloadDirResult
    }
    'bridge.artifact.pickDownloadDir': {
      input: { workspaceId?: string; initialDir?: string; save?: boolean }
      output: ArtifactPickDownloadDirResult
    }
    'bridge.awp.run': {
      input: AwpTaskInput
      output: AwpTaskOutput
    }
    'bridge.capabilities.get': {
      input: { workspaceId?: string }
      output: CapabilitiesResult
    }
    'bridge.policy.getOutbound': {
      input: { workspaceId: string }
      output: WorkspaceOutboundPolicy
    }
    'bridge.policy.setOutbound': {
      input: { workspaceId: string; mode: OutboundPolicyMode; maxOutboundChars?: number; redactCheck?: boolean }
      output: WorkspaceOutboundPolicy
    }
    'bridge.agent.models': {
      input: { agentId: string }
      output: AgentModelsResult
    }
    'bridge.reverse.getStatus': {
      input: { workspaceId: string }
      output: ReverseStatusResult
    }
    'bridge.reverse.bindSession': {
      input: {
        workspaceId: string
        browserPageId: string
        sessionUrl: string
        sessionTitle?: string
        targetAgentId: string
        targetModel?: string
        enabled: boolean
        maxRounds?: number
      }
      output: { ok: boolean; binding?: ReverseSessionBinding; message: string }
    }
    'bridge.reverse.unbindSession': {
      input: { workspaceId: string; sessionUrl: string }
      output: { ok: boolean; removed: boolean; message: string }
    }
    'bridge.reverse.stop': {
      input: { workspaceId?: string; sessionUrl?: string }
      output: {
        ok: boolean
        stoppedSceneB: number
        stoppedSceneA: number
        stillRunningAgents: { agentRequestId: string; sessionId: string; agentId: string }[]
        message: string
      }
    }
    'bridge.reverse.approvePending': {
      input: { workspaceId: string; agentRequestId: string }
      output: { ok: boolean; task?: ReverseTaskRecord; message: string }
    }
    'bridge.reverse.rejectPending': {
      input: { workspaceId: string; agentRequestId: string; reason?: string }
      output: { ok: boolean; task?: ReverseTaskRecord; message: string }
    }
    'bridge.reverse.getInstructions': {
      input: { workspaceId?: string }
      output: { ok: boolean; protocolVersion: string; instructions: string; message?: string }
    }
    'bridge.reverse.fillProtocolHint': {
      input: { workspaceId: string; browserPageId: string; sessionUrl: string }
      output: { ok: boolean; errorCode?: string; message: string }
    }
    'bridge.reverse.endSession': {
      input: { workspaceId: string; sessionUrl: string }
      output: { ok: boolean; binding?: ReverseSessionBinding; cancelledPending: number; endPrompt: string; message: string }
    }
    'bridge.reverse.fillEndHint': {
      input: { workspaceId: string; browserPageId: string; sessionUrl: string }
      output: { ok: boolean; errorCode?: string; message: string }
    }
    'bridge.reverse.stopTask': {
      input: { workspaceId: string; taskId?: string }
      output: {
        ok: boolean
        errorCode?: string
        stoppedTaskId?: string
        stillRunningAgent?: { agentRequestId: string; sessionId: string; agentId: string }
        candidates?: { id: string; label: string; statusText: string }[]
        message: string
      }
    }
    'bridge.collab.list': {
      input: { workspaceId: string }
      output: CollabListResult
    }
    'bridge.collab.delete': {
      input: { workspaceId: string; recordIds: string[] }
      output: { ok: boolean; deletedCount: number; message: string }
    }
    'bridge.collab.clear': {
      input: { workspaceId: string }
      output: { ok: boolean; deletedCount: number; message: string }
    }
    'bridge.settings.get': {
      input: { workspaceId: string }
      output: BridgeSettingsResult
    }
    'bridge.settings.update': {
      input: {
        workspaceId: string
        mode?: OutboundPolicyMode
        maxOutboundChars?: number
        defaultAgentId?: string
        defaultModel?: string
        maxReverseRounds?: number
        collabTimeoutMinutes?: number
        downloadDir?: string | null
      }
      output: BridgeSettingsResult
    }
    'bridge.skill.status': {
      input: { workspaceId?: string }
      output: SkillStatusResult
    }
    'bridge.skill.install': {
      input: { scope: SkillInstallScope; workspaceId?: string; forceOverwrite?: boolean }
      output: SkillActionResult
    }
    'bridge.skill.uninstall': {
      input: { scope: SkillInstallScope; workspaceId?: string }
      output: SkillActionResult
    }
    'bridge.env.check': {
      input: { workspaceId?: string }
      output: EnvHealthCheckResult
    }
  }
}
