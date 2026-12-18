// P06.6 Redesigned "协作记录" view:
// - User-friendly ChatGPT session association ("允许请求本地 Agent 协助") with automatic listener lifecycle.
// - Explicit user-triggered protocol hint fill (never overwrites drafts or auto-sends).
// - Clear pending confirmation cards (confirm_only, concise safety note without technical Hook/CLI jargon).
// - Aggregated collaboration records showing who collaborated with whom, steps, status, duration,
//   source webpage open, Agent session reference, delete/clear, and collapsible debug details.
import type {
  AgentModelsResult,
  AiTabInfo,
  BridgeSettingsResult,
  CollabListResult,
  CollabRecord,
  InstalledAgent,
  InstalledAgentsResult,
  OutboundPolicyMode
} from './protocol.ts'
import { bindMiddleEllipsisPaths } from './lib/path-display.ts'

export interface ReverseViewHost {
  request<T>(name: string, input?: object, timeoutMs?: number): Promise<T>
  getWorkspaceId(): string | undefined
  getWorkspaceName(): string
  getChatGptTabs(): AiTabInfo[]
  refreshScope(): Promise<void>
  openSettings(): void
  showDetail(
    title: string,
    kind: string,
    html: string,
    actions?: { label: string; primary?: boolean; onClick: () => void }[]
  ): void
  closeDetail(): void
}

export interface ReverseViewController {
  activate(): Promise<void>
  deactivate(): void
  onWorkspaceChanged(): Promise<void>
  onTabsUpdated(): Promise<void>
}

const esc = (v: unknown) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!))

const POLICY_LABELS: Record<OutboundPolicyMode, string> = {
  deny_all: '默认禁止对外发送',
  text_only: '仅允许发送脱敏文本',
  allow_attachments: '允许发送文本和非敏感附件'
}

const TASK_TYPE_LABELS: Record<string, string> = {
  inspect_structure: '只读调查：项目结构',
  inspect_tech_stack: '只读调查：技术栈',
  find_implementation: '只读调查：实现定位',
  analyze_code: '只读调查：代码分析',
  gather_context: '只读调查：补充上下文',
  provide_artifact: '只读调查：提供产物信息',
  general_task: '通用研发任务（可修改文件/执行命令/运行测试）'
}

function taskTypeLabel(type: string): string {
  return TASK_TYPE_LABELS[type] || type || '未知任务'
}

function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
  } catch {
    return ''
  }
}

function formatDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms)) return ''
  if (ms < 1000) return `${ms}ms`
  const sec = Math.round(ms / 1000)
  if (sec < 60) return `${sec}s`
  return `${Math.floor(sec / 60)}m ${sec % 60}s`
}

function badgeTone(status: CollabRecord['status']): string {
  if (status === 'completed') return 'success'
  if (status === 'waiting_confirmation' || status === 'agent_still_running') return 'warning'
  if (status === 'failed' || status === 'rejected') return 'danger'
  if (status === 'waiting_chatgpt' || status === 'agent_investigating' || status === 'sending_back') return 'running'
  return ''
}

function copyViaExecCommand(text: string): boolean {
  // Run synchronously inside the click handler so user activation is still valid in Orca's plugin frame.
  try {
    const active = document.activeElement as HTMLElement | null
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;'
    document.body.appendChild(ta)
    ta.focus()
    ta.select()
    ta.setSelectionRange(0, text.length)
    let ok = false
    try {
      ok = document.execCommand('copy')
    } catch {
      ok = false
    }
    document.body.removeChild(ta)
    if (active && typeof active.focus === 'function') {
      try {
        active.focus()
      } catch {
        // ignore
      }
    }
    return ok
  } catch {
    return false
  }
}

async function copyTextBestEffort(text: string): Promise<boolean> {
  if (copyViaExecCommand(text)) return true
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Clipboard API may be denied in the plugin frame; execCommand was already attempted above.
  }
  return false
}

function isTerminal(status: CollabRecord['status']): boolean {
  return (
    status === 'completed' ||
    status === 'failed' ||
    status === 'rejected' ||
    status === 'stopped' ||
    status === 'agent_still_running' ||
    status === 'interrupted'
  )
}

export function createReverseView(root: HTMLElement, host: ReverseViewHost): ReverseViewController {
  let active = false
  let loading = false
  let data: CollabListResult | null = null
  let installedAgents: InstalledAgent[] = []
  let modelsByAgent = new Map<string, { id: string; label: string }[]>()
  let selectedAgentId = 'claude'
  let selectedModel = ''
  let selectedSessionUrl = ''
  let configExpanded = false
  let feedback = ''
  let feedbackTone: '' | 'error' | 'success' | 'warning' = ''
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let cachedInstructions: string | null = null

  function setFeedback(text: string, tone: '' | 'error' | 'success' | 'warning' = '') {
    feedback = text
    feedbackTone = tone
  }

  function currentChatGptTabs(): AiTabInfo[] {
    return host.getChatGptTabs().filter((t) => t.platform === 'chatgpt' && t.kind === 'conversation')
  }

  async function fetchInstructions(): Promise<string> {
    if (cachedInstructions) return cachedInstructions
    const res = await host.request<{
      ok: boolean
      protocolVersion: string
      instructions: string
      message?: string
    }>('bridge.reverse.getInstructions', { workspaceId: host.getWorkspaceId() })
    if (!res.ok || !res.instructions) throw new Error(res.message || '读取完整协作说明失败。')
    cachedInstructions = res.instructions
    return res.instructions
  }

  async function loadModels(agentId: string) {
    if (!agentId) return
    try {
      const res = await host.request<AgentModelsResult>('bridge.agent.models', { agentId }, 15000)
      if (res.ok) {
        modelsByAgent.set(agentId, res.models.map((m) => ({ id: m.id, label: m.label })))
      }
    } catch {
      // ignore model probe errors
    }
  }

  async function loadAll(silent = false) {
    const wsId = host.getWorkspaceId()
    if (!wsId) {
      data = null
      render()
      return
    }
    if (!silent) {
      loading = true
      render()
    }
    try {
      const [collab, agentsRes, settingsRes] = await Promise.all([
        host.request<CollabListResult>('bridge.collab.list', { workspaceId: wsId }),
        installedAgents.length === 0
          ? host.request<InstalledAgentsResult>('bridge.agent.installed', { workspaceId: wsId })
          : Promise.resolve(null),
        !selectedModel && installedAgents.length === 0
          ? host.request<BridgeSettingsResult>('bridge.settings.get', { workspaceId: wsId }).catch(() => null)
          : Promise.resolve(null)
      ])
      data = collab
      if (settingsRes?.ok) {
        selectedAgentId = settingsRes.settings.defaultAgentId || selectedAgentId
        selectedModel = settingsRes.settings.defaultModel || selectedModel
      }
      if (agentsRes?.ok && agentsRes.agents.length > 0) {
        installedAgents = agentsRes.agents
        if (!installedAgents.some((a) => a.id === selectedAgentId)) {
          selectedAgentId = installedAgents.find((a) => a.id === 'claude')?.id || installedAgents[0]!.id
        }
        await loadModels(selectedAgentId)
      }
      const tabs = currentChatGptTabs()
      if (!selectedSessionUrl && tabs.length > 0) {
        selectedSessionUrl = (tabs.find((t) => t.active) || tabs[0])!.url
      }
      const normUrl = selectedSessionUrl.replace(/\/+$/, '')
      const existingBinding = data?.bindings.find((b) => b.sessionUrl === normUrl)
      if (existingBinding) {
        selectedAgentId = existingBinding.targetAgentId
        selectedModel = existingBinding.targetModel || ''
        if (!modelsByAgent.has(selectedAgentId)) {
          await loadModels(selectedAgentId)
        }
      }
    } catch (err) {
      setFeedback(`读取协作记录失败：${err instanceof Error ? err.message : String(err)}`, 'error')
    } finally {
      loading = false
      render()
    }
  }

  function render() {
    const wsId = host.getWorkspaceId()
    if (!wsId) {
      root.innerHTML = `<div class="art-empty"><p>请先打开一个工作区，即可查看 AI 协作记录与会话授权。</p></div>`
      return
    }

    const tabs = currentChatGptTabs()
    const activeTab = tabs.find((t) => t.url === selectedSessionUrl) || tabs[0] || null
    if (activeTab && selectedSessionUrl !== activeTab.url) selectedSessionUrl = activeTab.url
    const binding = activeTab
      ? data?.bindings.find((b) => b.sessionUrl === activeTab.url.replace(/\/+$/, ''))
      : undefined
    const models = modelsByAgent.get(selectedAgentId) ?? []
    const records = data?.records ?? []
    const pending = data?.pendingConfirmations ?? []
    const activeCount = data?.activeCount ?? 0
    const policyMode = data?.policy?.mode ?? 'deny_all'
    const hasFinished = records.some((r) => isTerminal(r.status))

    const summaryBadge =
      pending.length > 0
        ? `<span class="collab-badge warning">待确认 ${pending.length}</span>`
        : binding?.enabled
          ? `<span class="collab-badge success">已开启</span>`
          : `<span class="collab-badge">未开启</span>`

    root.innerHTML = `
      ${feedback ? `<div class="art-feedback ${esc(feedbackTone)}" role="status">${esc(feedback)}</div>` : ''}

      <details id="rev-config-details" class="collab-config-details" ${configExpanded ? 'open' : ''}>
        <summary class="collab-config-summary">
          <span class="collab-config-summary-left">
            <span class="collab-config-caret">▸</span>
            <span class="collab-title">ChatGPT 会话协作</span>
          </span>
          ${summaryBadge}
        </summary>
        <div class="collab-config-body">
          <div class="collab-card-head">
            <span class="settings-hint">工作区对外授权</span>
            <button id="rev-open-settings" class="art-btn" type="button" title="前往设置修改对外发送授权与默认模型">${esc(POLICY_LABELS[policyMode])}</button>
          </div>

          <label class="collab-field">当前 ChatGPT 会话
            <select id="rev-session-select" class="ui-select">
              ${
                tabs.length === 0
                  ? '<option value="">当前工作区暂无已打开的 ChatGPT 对话</option>'
                  : tabs
                      .map(
                        (t) =>
                          `<option value="${esc(t.url)}" ${t.url === activeTab?.url ? 'selected' : ''}>${esc(t.conversationTitle || t.label)}</option>`
                      )
                      .join('')
              }
            </select>
          </label>

          <div class="collab-row">
            <label class="collab-field">关联 Agent
              <select id="rev-agent-select" class="ui-select">
                ${
                  installedAgents.length === 0
                    ? '<option value="claude">Claude</option>'
                    : installedAgents
                        .map(
                          (a) =>
                            `<option value="${esc(a.id)}" ${a.id === selectedAgentId ? 'selected' : ''}>${esc(a.name)}</option>`
                        )
                        .join('')
                }
              </select>
            </label>
            <label class="collab-field">使用模型
              <select id="rev-model-select" class="ui-select">
                <option value="">默认模型</option>
                ${models
                  .map((m) => `<option value="${esc(m.id)}" ${m.id === selectedModel ? 'selected' : ''}>${esc(m.label)}</option>`)
                  .join('')}
              </select>
            </label>
          </div>

          <div class="collab-actions">
            <button id="rev-toggle-bind" class="art-btn ${binding?.enabled ? '' : 'primary'}" type="button" ${!activeTab ? 'disabled' : ''}>
              ${binding?.enabled ? '结束协作' : '开始协作'}
            </button>
            ${
              binding?.enabled
                ? `<button id="rev-fill-hint" class="art-btn" type="button" title="将协助格式说明填入 ChatGPT 输入框（不自动发送）">${binding.protocolInitializedAt ? '重新填入说明' : '填入协作说明'}</button>
                   <button id="rev-unbind" class="art-btn" type="button">解除关联</button>`
                : binding
                  ? `<button id="rev-fill-end" class="art-btn" type="button" title="可选：将结束提示填入 ChatGPT 输入框（不自动发送）">填入结束提示</button>
                     <button id="rev-unbind" class="art-btn" type="button">解除关联</button>`
                  : ''
            }
          </div>
          <div class="collab-actions">
            <button id="rev-view-instructions" class="art-btn" type="button" title="查看与插件解析器一致的完整协作规范与协议">查看完整协作说明</button>
            <button id="rev-copy-instructions" class="art-btn" type="button" title="复制完整协作说明，可粘贴到 ChatGPT 项目指令或对话中">复制完整协作说明</button>
          </div>
          ${binding?.pausedReason ? `<div class="art-feedback warning">${esc(binding.pausedReason)}</div>` : ''}
          ${
            binding?.enabled
              ? binding.protocolInitializedAt
                ? '<div class="settings-hint">协作状态：监听已开启 · 已填入完整协作说明（长对话若失效可重新填入，或复制到 ChatGPT 项目指令中并通过 `/awb <任务>` 触发）。</div>'
                : '<div class="art-feedback warning">监听已开启，但尚未向 ChatGPT 提供协作说明。请点击上方「填入协作说明」，或复制完整说明到 ChatGPT 项目指令/对话中；之后使用 `/awb <任务>` 显式触发。</div>'
              : '<div class="settings-hint">开启后，ChatGPT 使用 `/awb <任务>` 显式触发本地任务请求时会先弹出确认卡片；普通聊天与协议示例不会触发。Agent 主动调用 ChatGPT 时无需开启此项。</div>'
          }
        </div>
      </details>

      ${
        pending.length > 0
          ? pending
              .map(
                (t) => `
          <section class="collab-card confirm-card">
            <div class="collab-card-head">
              <span class="collab-title">待你确认的本地任务</span>
              <span class="collab-badge warning">等待确认</span>
            </div>
            <div class="collab-meta">
              <span>类型：${esc(taskTypeLabel(t.type))}</span>
              <span>发起方：ChatGPT（/awb 显式触发）</span>
              <span>执行：${esc(t.targetAgentId || selectedAgentId)}${t.targetModel ? ` · ${esc(t.targetModel)}` : ''}</span>
              <span>工作区：${esc(host.getWorkspaceName())}</span>
            </div>
            <div class="collab-confirm-task" aria-label="完整任务内容">${esc(t.task)}</div>
            ${
              (t.contextNeeded && t.contextNeeded.length > 0) || (t.constraints && t.constraints.length > 0)
                ? `<div class="collab-meta">
                    ${t.contextNeeded && t.contextNeeded.length > 0 ? `<span>关注范围：${esc(t.contextNeeded.join('、'))}</span>` : ''}
                    ${t.constraints && t.constraints.length > 0 ? `<span>约束：${esc(t.constraints.join('、'))}</span>` : ''}
                  </div>`
                : ''
            }
            <div class="settings-hint">确认前请核对以上完整任务内容。确认后才会启动独立 Agent；该 Agent 保留自身工具权限与审批机制，请勿批准不需要或不确定的操作。</div>
            <div class="collab-actions">
              <button class="art-btn primary" data-rev-approve="${esc(t.agentRequestId)}" type="button">确认执行</button>
              <button class="art-btn danger" data-rev-reject="${esc(t.agentRequestId)}" type="button">拒绝</button>
            </div>
          </section>`
              )
              .join('')
          : ''
      }

      <div class="art-toolbar">
        <div class="art-toolbar-left">
          <span class="collab-title">协作记录（${records.length}）</span>
          ${activeCount > 0 ? `<span class="collab-badge running">${activeCount} 项进行中</span>` : ''}
        </div>
        <div class="art-toolbar-right">
          ${activeCount > 0 ? `<button id="rev-stop" class="art-btn danger" type="button" title="停止正在进行的协作任务并释放会话锁（不更改会话授权）">停止当前任务</button>` : ''}
          <button id="rev-refresh" class="art-btn" type="button" ${loading ? 'disabled' : ''}>刷新</button>
          ${hasFinished ? `<button id="rev-clear" class="art-btn" type="button">清理历史</button>` : ''}
        </div>
      </div>

      ${
        records.length === 0
          ? `<div class="art-empty"><p>暂无协作记录。当本地 Agent 调用 ChatGPT 或你在 ChatGPT 中请求本地协助时，这里会展示完整协作过程。</p></div>`
          : records
              .map(
                (r) => `
          <article class="collab-card">
            <div class="collab-card-head">
              <span class="collab-title" title="${esc(r.initiatorLabel)} → ${esc(r.participantLabel)}">${esc(r.initiatorLabel)} → ${esc(r.participantLabel)}</span>
              <span class="collab-badge ${badgeTone(r.status)}">${esc(r.statusText)}</span>
            </div>
            <div class="collab-summary">${esc(r.summary)}</div>
            <div class="collab-meta">
              <span>会话：${esc(r.sessionTitle || 'ChatGPT 对话')}</span>
              <span>开始：${esc(formatTime(r.startedAt))}</span>
              ${r.durationMs !== undefined ? `<span>耗时：${esc(formatDuration(r.durationMs))}</span>` : ''}
              ${r.artifactCount > 0 ? `<span>产物：${r.artifactCount} 项</span>` : ''}
            </div>
            ${
              r.steps.length > 0
                ? `<ul class="collab-steps">
                    ${r.steps.map((s) => `<li><span class="collab-step-dot">•</span><span>${esc(s.label)}</span></li>`).join('')}
                  </ul>`
                : ''
            }
            <div class="collab-actions">
              ${!isTerminal(r.status) ? `<button class="art-btn danger" data-collab-stop="${esc(r.id)}" type="button" title="仅停止此任务，不关闭会话协作授权">停止此任务</button>` : ''}
              ${r.sessionUrl ? `<button class="art-btn" data-collab-open="${esc(r.sessionUrl)}" type="button">查看来源网页</button>` : ''}
              ${r.agentSessionId ? `<button class="art-btn" data-collab-agent="${esc(r.agentSessionId)}" type="button" title="复制关联 Agent 会话 ID">Agent 会话 ${esc(r.agentSessionId.slice(0, 8))}</button>` : ''}
              ${isTerminal(r.status) ? `<button class="art-btn" data-collab-del="${esc(r.id)}" type="button">删除</button>` : ''}
            </div>
            ${
              r.debug
                ? `<details class="collab-debug">
                    <summary>调试详情</summary>
                    <pre>${esc(JSON.stringify(r.debug, null, 2))}</pre>
                  </details>`
                : ''
            }
          </article>`
              )
              .join('')
      }
    `

    bindMiddleEllipsisPaths(root)
    root.querySelector<HTMLDetailsElement>('#rev-config-details')?.addEventListener('toggle', (e) => {
      configExpanded = (e.target as HTMLDetailsElement).open
    })
    root.querySelector<HTMLButtonElement>('#rev-open-settings')?.addEventListener('click', () => host.openSettings())
    root.querySelector<HTMLButtonElement>('#rev-refresh')?.addEventListener('click', () => {
      void host.refreshScope().then(() => loadAll())
    })
    root.querySelector<HTMLSelectElement>('#rev-session-select')?.addEventListener('change', (e) => {
      selectedSessionUrl = (e.target as HTMLSelectElement).value
      render()
    })
    root.querySelector<HTMLSelectElement>('#rev-agent-select')?.addEventListener('change', async (e) => {
      selectedAgentId = (e.target as HTMLSelectElement).value
      selectedModel = ''
      await loadModels(selectedAgentId)
      render()
    })
    root.querySelector<HTMLSelectElement>('#rev-model-select')?.addEventListener('change', (e) => {
      selectedModel = (e.target as HTMLSelectElement).value
    })
    root.querySelector<HTMLButtonElement>('#rev-toggle-bind')?.addEventListener('click', async () => {
      if (!activeTab) return
      const nextEnabled = !(binding?.enabled === true)
      try {
        if (!nextEnabled) {
          const res = await host.request<{ ok: boolean; message: string }>('bridge.reverse.endSession', {
            workspaceId: wsId,
            sessionUrl: activeTab.url
          })
          setFeedback(res.message, res.ok ? 'success' : 'error')
          await loadAll(true)
          return
        }
        const res = await host.request<{ ok: boolean; message: string }>('bridge.reverse.bindSession', {
          workspaceId: wsId,
          browserPageId: activeTab.browserPageId,
          sessionUrl: activeTab.url,
          sessionTitle: activeTab.conversationTitle,
          targetAgentId: selectedAgentId,
          ...(selectedModel ? { targetModel: selectedModel } : {}),
          enabled: true
        })
        setFeedback(
          res.ok ? '已开始当前 ChatGPT 会话协作（旧消息不会触发）。' : res.message,
          res.ok ? 'success' : 'error'
        )
        await loadAll(true)
      } catch (err) {
        setFeedback(`更新协作状态失败：${err instanceof Error ? err.message : String(err)}`, 'error')
        render()
      }
    })
    root.querySelector<HTMLButtonElement>('#rev-fill-end')?.addEventListener('click', async () => {
      if (!activeTab) return
      try {
        const res = await host.request<{ ok: boolean; message: string }>('bridge.reverse.fillEndHint', {
          workspaceId: wsId,
          browserPageId: activeTab.browserPageId,
          sessionUrl: activeTab.url
        })
        setFeedback(res.message, res.ok ? 'success' : 'warning')
        render()
      } catch (err) {
        setFeedback(`填入结束提示失败：${err instanceof Error ? err.message : String(err)}`, 'error')
        render()
      }
    })
    root.querySelector<HTMLButtonElement>('#rev-fill-hint')?.addEventListener('click', async () => {
      if (!activeTab) return
      try {
        const res = await host.request<{ ok: boolean; message: string }>('bridge.reverse.fillProtocolHint', {
          workspaceId: wsId,
          browserPageId: activeTab.browserPageId,
          sessionUrl: activeTab.url
        })
        setFeedback(res.message, res.ok ? 'success' : 'warning')
        render()
      } catch (err) {
        setFeedback(`填入协作说明失败：${err instanceof Error ? err.message : String(err)}`, 'error')
        render()
      }
    })
    root.querySelector<HTMLButtonElement>('#rev-view-instructions')?.addEventListener('click', async () => {
      try {
        const text = await fetchInstructions()
        host.showDetail(
          '完整协作说明',
          'AWB CHATGPT INSTRUCTIONS',
          `<p class="settings-hint">协议版本 AWP/1，与插件实际解析器一致。可直接复制到 ChatGPT 项目指令中，或发送给 ChatGPT；开启协作不会自动发送说明。</p><pre class="awb-instructions-pre">${esc(text)}</pre>`,
          [
            {
              label: '复制完整说明',
              primary: true,
              onClick: () => {
                void (async () => {
                  const ok = await copyTextBestEffort(text)
                  setFeedback(ok ? '已复制完整协作说明。' : '复制失败，请手动选择说明文本复制。', ok ? 'success' : 'error')
                  host.closeDetail()
                  render()
                })()
              }
            }
          ]
        )
      } catch (err) {
        setFeedback(`读取完整协作说明失败：${err instanceof Error ? err.message : String(err)}`, 'error')
        render()
      }
    })
    root.querySelector<HTMLButtonElement>('#rev-copy-instructions')?.addEventListener('click', async () => {
      try {
        const text = await fetchInstructions()
        const ok = await copyTextBestEffort(text)
        if (ok) {
          setFeedback('已复制完整协作说明，可粘贴到 ChatGPT 项目指令或对话中。', 'success')
          render()
        } else {
          host.showDetail(
            '完整协作说明',
            'AWB CHATGPT INSTRUCTIONS',
            `<p class="settings-hint">浏览器剪贴板不可用，请手动选择以下文本复制。</p><pre class="awb-instructions-pre">${esc(text)}</pre>`
          )
          setFeedback('复制失败，已打开完整说明，请手动选择文本复制。', 'warning')
          render()
        }
      } catch (err) {
        setFeedback(`读取完整协作说明失败：${err instanceof Error ? err.message : String(err)}`, 'error')
        render()
      }
    })
    root.querySelector<HTMLButtonElement>('#rev-unbind')?.addEventListener('click', async () => {
      if (!activeTab) return
      try {
        const res = await host.request<{ ok: boolean; message: string }>('bridge.reverse.unbindSession', {
          workspaceId: wsId,
          sessionUrl: activeTab.url
        })
        setFeedback(res.ok ? '已解除当前 ChatGPT 会话的协作关联。' : res.message, res.ok ? 'success' : 'error')
        await loadAll(true)
      } catch (err) {
        setFeedback(`解除关联失败：${err instanceof Error ? err.message : String(err)}`, 'error')
        render()
      }
    })
    root.querySelector<HTMLButtonElement>('#rev-stop')?.addEventListener('click', async () => {
      try {
        const res = await host.request<{ ok: boolean; message: string; stillRunningAgent?: unknown }>('bridge.reverse.stopTask', {
          workspaceId: wsId
        })
        setFeedback(res.message, res.stillRunningAgent ? 'warning' : res.ok ? 'success' : 'warning')
        await loadAll(true)
      } catch (err) {
        setFeedback(`停止当前任务失败：${err instanceof Error ? err.message : String(err)}`, 'error')
        render()
      }
    })
    root.querySelectorAll<HTMLButtonElement>('[data-collab-stop]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.collabStop || ''
        try {
          const res = await host.request<{ ok: boolean; message: string; stillRunningAgent?: unknown }>('bridge.reverse.stopTask', {
            workspaceId: wsId,
            taskId: id
          })
          setFeedback(res.message, res.stillRunningAgent ? 'warning' : res.ok ? 'success' : 'error')
          await loadAll(true)
        } catch (err) {
          setFeedback(`停止任务失败：${err instanceof Error ? err.message : String(err)}`, 'error')
          render()
        }
      })
    })
    root.querySelector<HTMLButtonElement>('#rev-clear')?.addEventListener('click', async () => {
      try {
        const res = await host.request<{ ok: boolean; message: string }>('bridge.collab.clear', { workspaceId: wsId })
        setFeedback(res.message, 'success')
        await loadAll(true)
      } catch (err) {
        setFeedback(`清理失败：${err instanceof Error ? err.message : String(err)}`, 'error')
        render()
      }
    })
    root.querySelectorAll<HTMLButtonElement>('[data-rev-approve]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.revApprove || ''
        btn.disabled = true
        setFeedback('已确认，正在启动独立 Agent 执行任务…', '')
        render()
        try {
          const res = await host.request<{ ok: boolean; message: string }>(
            'bridge.reverse.approvePending',
            { workspaceId: wsId, agentRequestId: id },
            330_000
          )
          setFeedback(res.message, res.ok ? 'success' : 'error')
          await loadAll(true)
        } catch (err) {
          setFeedback(`执行失败：${err instanceof Error ? err.message : String(err)}`, 'error')
          await loadAll(true)
        }
      })
    })
    root.querySelectorAll<HTMLButtonElement>('[data-rev-reject]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.revReject || ''
        try {
          const res = await host.request<{ ok: boolean; message: string }>('bridge.reverse.rejectPending', {
            workspaceId: wsId,
            agentRequestId: id
          })
          setFeedback(res.message, res.ok ? 'success' : 'error')
          await loadAll(true)
        } catch (err) {
          setFeedback(`拒绝失败：${err instanceof Error ? err.message : String(err)}`, 'error')
          render()
        }
      })
    })
    root.querySelectorAll<HTMLButtonElement>('[data-collab-open]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const url = btn.dataset.collabOpen || ''
        try {
          const res = await host.request<{ ok: boolean; message: string }>('bridge.artifact.openSource', {
            sessionUrl: url,
            workspaceId: wsId
          })
          setFeedback(res.message, res.ok ? 'success' : 'error')
          render()
        } catch (err) {
          setFeedback(`打开来源网页失败：${err instanceof Error ? err.message : String(err)}`, 'error')
          render()
        }
      })
    })
    root.querySelectorAll<HTMLButtonElement>('[data-collab-agent]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const sid = btn.dataset.collabAgent || ''
        try {
          await navigator.clipboard?.writeText(sid)
          setFeedback(`已复制关联 Agent 会话 ID：${sid}`, 'success')
        } catch {
          setFeedback(`关联 Agent 会话 ID：${sid}`, '')
        }
        render()
      })
    })
    root.querySelectorAll<HTMLButtonElement>('[data-collab-del]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.collabDel || ''
        try {
          const res = await host.request<{ ok: boolean; message: string }>('bridge.collab.delete', {
            workspaceId: wsId,
            recordIds: [id]
          })
          setFeedback(res.message, 'success')
          await loadAll(true)
        } catch (err) {
          setFeedback(`删除失败：${err instanceof Error ? err.message : String(err)}`, 'error')
          render()
        }
      })
    })
  }

  return {
    async activate() {
      active = true
      await host.refreshScope()
      await loadAll()
      if (!pollTimer) {
        pollTimer = setInterval(() => {
          if (active) void loadAll(true)
        }, 4000)
      }
    },
    deactivate() {
      active = false
      if (pollTimer) {
        clearInterval(pollTimer)
        pollTimer = null
      }
    },
    async onWorkspaceChanged() {
      selectedSessionUrl = ''
      if (active) await loadAll(true)
    },
    async onTabsUpdated() {
      if (active) await loadAll(true)
    }
  }
}
