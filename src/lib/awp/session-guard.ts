// ChatGPT session resolution, login/idle preflight checks and pre-send baseline snapshot for AWP/1.
import type { BrowserTabInfo } from '../../protocol.ts'
import { cliErrorInfo, parseCliJson, runOrca } from '../cli.ts'
import { evalOnBrowserPage } from '../page-eval.ts'
import { parseAiTargetUrl } from '../platforms.ts'
import { normalizeChatGptSessionUrl } from '../artifacts/adapters/chatgpt.ts'
import { checkActiveWorkspace, listCliTabs, resolveWorkspaceMapping, type ResolvedWorkspaceMapping } from '../workspace.ts'
import type { AwpErrorCode, AwpRuntimeContext, AwpSessionTarget } from './types.ts'

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export interface PreflightState {
  ok: boolean
  url: string
  loggedIn: boolean
  loginReason?: string
  composerFound: boolean
  isGenerating: boolean
  generatingReason?: string
  baselineTurnKeys: string[]
}

const PREFLIGHT_EXPR = String.raw`(async () => {
  // Close any open ChatGPT side file viewer (e.g. from a previous Python file output) so the chat composer is unobstructed
  const closeViewer = document.querySelector('button[aria-label="关闭查看器"], button[aria-label="Close viewer" i]');
  if (closeViewer) {
    closeViewer.click();
    await new Promise((r) => setTimeout(r, 250));
  }
  const url = location.href;
  const isAuthUrl = /\/auth\/|auth\.openai\.com|auth0\.openai\.com/i.test(url);
  const loginBtn = document.querySelector('[data-testid="login-button"], a[href*="/auth/login"], button[data-testid="welcome-login-button"]');
  const composer = document.querySelector('[data-chatgpt-composer] [contenteditable="true"][role="textbox"], form [contenteditable="true"][role="textbox"], #prompt-textarea');
  const loggedIn = !isAuthUrl && !loginBtn && Boolean(composer);
  const loginReason = isAuthUrl
    ? '页面已跳转到登录页'
    : loginBtn
      ? '页面显示未登录状态（存在登录按钮）'
      : !composer
        ? '未检测到可用的 ChatGPT 输入框（可能未登录或页面未加载完成）'
        : '';

  const stopBtn = document.querySelector('button[aria-label="停止"], button[aria-label*="Stop" i], [data-testid="stop-button"]');
  const statusEls = [...document.querySelectorAll('main [role="status"]')];
  const respondingStatus = statusEls
    .map((el) => (el.textContent || '').trim())
    .find((t) => /正在回应|responding|generating|正在生成|正在创建图像|creating image/i.test(t));

  const turns = [...document.querySelectorAll('[data-turn-key]')];
  const streamingTurn = turns.find((t) => {
    const st = t.getAttribute('data-talvt-turn-state') || t.querySelector('[data-talvt-turn-state]')?.getAttribute('data-talvt-turn-state') || '';
    return st && st !== 'complete';
  });

  const isGenerating = Boolean(stopBtn || respondingStatus || streamingTurn);
  const generatingReason = stopBtn
    ? '页面存在停止生成按钮'
    : respondingStatus
      ? ('页面状态提示：' + respondingStatus)
      : streamingTurn
        ? '目标会话仍有未完成的回复回合'
        : '';

  const baselineTurnKeys = turns
    .map((t) => t.getAttribute('data-turn-key') || '')
    .filter(Boolean);

  return {
    ok: true,
    url,
    loggedIn,
    ...(loginReason ? { loginReason } : {}),
    composerFound: Boolean(composer),
    isGenerating,
    ...(generatingReason ? { generatingReason } : {}),
    baselineTurnKeys
  };
})()`

export async function inspectChatGptPreflight(pageId: string, expectUrl?: string): Promise<PreflightState | null> {
  const res = await evalOnBrowserPage(pageId, PREFLIGHT_EXPR, {
    ...(expectUrl ? { expectUrl } : {}),
    timeoutMs: 15000,
    maxOutputChars: 128 * 1024
  })
  if (!res.ok || !res.value || typeof res.value !== 'object') return null
  const r = res.value as Record<string, unknown>
  return {
    ok: r.ok === true,
    url: typeof r.url === 'string' ? r.url : expectUrl || '',
    loggedIn: r.loggedIn === true,
    ...(typeof r.loginReason === 'string' ? { loginReason: r.loginReason } : {}),
    composerFound: r.composerFound === true,
    isGenerating: r.isGenerating === true,
    ...(typeof r.generatingReason === 'string' ? { generatingReason: r.generatingReason } : {}),
    baselineTurnKeys: Array.isArray(r.baselineTurnKeys)
      ? r.baselineTurnKeys.filter((k): k is string => typeof k === 'string' && k.length > 0)
      : []
  }
}

export async function resolveOrCreateChatGptSession(
  ctx: AwpRuntimeContext,
  workspaceId: string,
  target: AwpSessionTarget,
  scopeMode: 'active_ui' | 'bound_worktree' = 'active_ui'
): Promise<
  | {
      ok: true
      mapping: ResolvedWorkspaceMapping
      tab: BrowserTabInfo
      mode: 'new' | 'reuse'
    }
  | {
      ok: false
      errorCode: AwpErrorCode
      message: string
    }
> {
  if (scopeMode === 'active_ui') {
    const active = await checkActiveWorkspace(ctx.orca, workspaceId)
    if (!active.ok) {
      return {
        ok: false,
        errorCode: 'page_switched_or_drifted',
        message: active.message ?? '当前工作区上下文与请求不一致。'
      }
    }
  }
  const mapped = await resolveWorkspaceMapping(ctx.orca, workspaceId)
  if (!mapped.ok) {
    return {
      ok: false,
      errorCode: 'session_not_found',
      message: mapped.message ?? '无法解析当前工作区映射。'
    }
  }

  if (target.mode === 'new') {
    const createRun = await runOrca(
      ['tab', 'create', '--url', 'https://chatgpt.com/', '--worktree', mapped.value.selector, '--json'],
      { timeoutMs: 20000, maxOutputChars: 64 * 1024 }
    )
    const { parsed, parseError } = parseCliJson(createRun.stdout)
    if (!createRun.ok || parseError || !parsed || parsed.ok === false) {
      const info = cliErrorInfo(parsed)
      return {
        ok: false,
        errorCode: 'session_not_found',
        message: info.message ?? createRun.errorMessage ?? '创建新 ChatGPT 标签页失败。'
      }
    }
    const result = parsed.result && typeof parsed.result === 'object' ? (parsed.result as Record<string, unknown>) : {}
    const pageId = typeof result.browserPageId === 'string' ? result.browserPageId : ''
    if (!pageId) {
      return { ok: false, errorCode: 'session_not_found', message: '新建 ChatGPT 标签页未返回有效 pageId。' }
    }

    // Wait up to 15s for the blank ChatGPT page to load and expose the composer or auth redirect
    for (let i = 0; i < 20; i++) {
      await delay(600)
      const pre = await inspectChatGptPreflight(pageId)
      if (!pre) continue
      if (pre.loggedIn && pre.composerFound) {
        return {
          ok: true,
          mapping: mapped.value,
          tab: { browserPageId: pageId, url: pre.url, title: 'ChatGPT' },
          mode: 'new'
        }
      }
      if (/\/auth\/|auth\.openai\.com/i.test(pre.url)) {
        return {
          ok: false,
          errorCode: 'not_logged_in',
          message: 'ChatGPT 未登录（已跳转到登录页），请先在 Orca 浏览器中完成登录。'
        }
      }
    }
    const lastPre = await inspectChatGptPreflight(pageId)
    if (lastPre && !lastPre.loggedIn) {
      return {
        ok: false,
        errorCode: 'not_logged_in',
        message: lastPre.loginReason || 'ChatGPT 未登录或输入框未就绪，请先在 Orca 浏览器中确认登录态。'
      }
    }
    return {
      ok: false,
      errorCode: 'session_not_found',
      message: '新建 ChatGPT 标签页加载超时，未检测到可用输入框。'
    }
  }

  // Reuse existing ChatGPT session in current workspace
  const listed = await listCliTabs(mapped.value)
  if (!listed.ok) {
    return {
      ok: false,
      errorCode: 'session_not_found',
      message: listed.error ?? '无法读取当前工作区浏览器标签页。'
    }
  }

  let matchedTab: BrowserTabInfo | undefined
  if (target.browserPageId) {
    matchedTab = listed.tabs.find((t) => t.browserPageId === target.browserPageId)
  }
  if (!matchedTab && target.sessionUrl) {
    const reqNorm = normalizeChatGptSessionUrl(target.sessionUrl)
    matchedTab = listed.tabs.find((t) => {
      if (t.url === target.sessionUrl) return true
      const tabNorm = normalizeChatGptSessionUrl(t.url)
      return Boolean(reqNorm && tabNorm && tabNorm.sessionUrl === reqNorm.sessionUrl)
    })
  }
  if (!matchedTab) {
    return {
      ok: false,
      errorCode: 'session_not_found',
      message: '未在当前工作区找到指定的 ChatGPT 会话标签页。'
    }
  }

  const parsedTarget = parseAiTargetUrl(matchedTab.url)
  if (!parsedTarget || parsedTarget.platform !== 'chatgpt') {
    return {
      ok: false,
      errorCode: 'session_not_found',
      message: '指定标签页不是受支持的 ChatGPT 页面。'
    }
  }

  return {
    ok: true,
    mapping: mapped.value,
    tab: matchedTab,
    mode: 'reuse'
  }
}
