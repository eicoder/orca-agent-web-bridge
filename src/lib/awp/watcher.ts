// ChatGPT turn anchoring (requestId -> data-turn-key), multi-signal completion detection and concurrent-user-message guard.
import { evalOnBrowserPage } from '../page-eval.ts'
import { parseAiTargetUrl } from '../platforms.ts'
import { normalizeChatGptSessionUrl } from '../artifacts/adapters/chatgpt.ts'
import { updateSessionLockUrl } from '../session-lock.ts'
import { checkActiveWorkspace, workspaceSwitchSeq } from '../workspace.ts'
import type { AwpErrorCode, AwpRuntimeContext, AwpTurnSnapshot } from './types.ts'

const STABILITY_WINDOW_MS = 1200
const TURN_MATCH_TIMEOUT_MS = 20000

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function buildWatchExpression(spec: {
  requestId: string
  baselineTurnKeys: string[]
  lockedTurnKey: string | null
}): string {
  const cfg = JSON.stringify(spec)
  return String.raw`(() => {
    const cfg = ${cfg};
    const url = location.href;
    const isAuthUrl = /\/auth\/|auth\.openai\.com|auth0\.openai\.com/i.test(url);
    const loginBtn = document.querySelector('[data-testid="login-button"], a[href*="/auth/login"]');
    const loggedIn = !isAuthUrl && !loginBtn;

    const stopBtn = document.querySelector('button[aria-label="停止"], button[aria-label*="Stop" i], [data-testid="stop-button"]');
    const statusTexts = [...document.querySelectorAll('main [role="status"]')]
      .map((el) => (el.textContent || '').trim())
      .filter(Boolean);
    const respondingStatus = statusTexts.some((t) =>
      /正在回应|responding|generating|正在生成|正在创建图像|creating image/i.test(t)
    );

    const turns = [...document.querySelectorAll('[data-turn-key]')];
    const turnKeys = turns.map((t) => t.getAttribute('data-turn-key') || '').filter(Boolean);
    const baselineSet = new Set(cfg.baselineTurnKeys || []);

    let matchedEl = null;
    let matchedKey = cfg.lockedTurnKey || '';

    if (matchedKey) {
      matchedEl = turns.find((t) => t.getAttribute('data-turn-key') === matchedKey) || null;
      // If a ChatGPT side file/spreadsheet viewer opened and squeezed/unmounted our anchored turn, close it so the turn re-mounts
      if (!matchedEl) {
        const closeViewer = document.querySelector('button[aria-label="关闭查看器"], button[aria-label="Close viewer" i]');
        if (closeViewer) closeViewer.click();
      }
    } else {
      // Find the newly added turn whose user prompt contains our unique requestId
      const candidates = turns.filter((t) => {
        const k = t.getAttribute('data-turn-key') || '';
        return k && !baselineSet.has(k);
      });
      for (const t of candidates) {
        const userParts = [...t.querySelectorAll('[data-user-message-bubble], [data-conversation-role="user"], [data-transcript-key^="user-message-"]')];
        const userText = userParts.map((el) => el.innerText || el.textContent || '').join('\n');
        if (userText.includes(cfg.requestId)) {
          matchedEl = t;
          matchedKey = t.getAttribute('data-turn-key') || '';
          break;
        }
      }
      // Fallback: check all turns in case ChatGPT updated an optimistic turn key
      if (!matchedEl) {
        for (let i = turns.length - 1; i >= 0; i--) {
          const t = turns[i];
          const k = t.getAttribute('data-turn-key') || '';
          if (baselineSet.has(k)) continue;
          if ((t.innerText || '').includes(cfg.requestId)) {
            matchedEl = t;
            matchedKey = k;
            break;
          }
        }
      }
    }

    // Only turns appearing AFTER matchedEl in DOM order can be concurrent new user messages.
    // Older historical turns re-mounting above matchedEl due to virtualized scrolling must NOT trigger false positives.
    const matchedIdx = matchedKey ? turnKeys.indexOf(matchedKey) : -1;
    const concurrentNewTurns = matchedIdx >= 0
      ? turnKeys.slice(matchedIdx + 1).filter((k) => !baselineSet.has(k) && k !== matchedKey)
      : [];

    let matchedTurnState = null;
    let matchedHasAnswerNode = false;
    let matchedHasActionButtons = false;
    let matchedHasBusyIndicator = false;
    let matchedPendingImages = 0;
    let matchedAnswerLength = 0;
    let matchedMediaCount = 0;

    if (matchedEl) {
      const stateEl = matchedEl.hasAttribute('data-talvt-turn-state')
        ? matchedEl
        : matchedEl.querySelector('[data-talvt-turn-state]');
      matchedTurnState = stateEl ? stateEl.getAttribute('data-talvt-turn-state') : null;

      const ansNode = matchedEl.querySelector('[data-turn-response="answer"], [data-transcript-key^="assistant-message-"], [data-message-author-role="assistant"]');
      matchedHasAnswerNode = Boolean(ansNode);
      if (ansNode) {
        matchedAnswerLength = (ansNode.innerText || '').trim().length;
      }

      const buttons = [...matchedEl.querySelectorAll('button')];
      matchedHasActionButtons = buttons.some((b) => {
        const aria = (b.getAttribute('aria-label') || '').trim();
        return /^(复制|Copy|反馈|Good response|Bad response|分享|Share|重试|Regenerate)$/i.test(aria);
      });

      const busyEls = [...matchedEl.querySelectorAll('[aria-busy="true"], [role="progressbar"]')];
      matchedHasBusyIndicator = busyEls.length > 0;

      const imgs = [...matchedEl.querySelectorAll('img')].filter((img) => {
        if (img.closest('[data-conversation-role="user"], [data-user-message-bubble]')) return false;
        const src = img.currentSrc || img.src || '';
        return !src.startsWith('data:image/svg+xml');
      });
      matchedPendingImages = imgs.filter((img) => !img.complete || img.naturalWidth === 0).length;
      const dlButtons = [...matchedEl.querySelectorAll('button[aria-label="下载文件"], button[aria-label="Download file"], button[aria-label="Download" i]')];
      matchedMediaCount = imgs.filter((img) => img.complete && img.naturalWidth >= 64).length + dlButtons.length;
    }

    const isGeneratingGlobal = Boolean(stopBtn || respondingStatus);

    return {
      url,
      loggedIn,
      isGeneratingGlobal,
      statusTexts,
      turnKeys,
      matchedTurnFound: Boolean(matchedEl),
      ...(matchedKey ? { matchedTurnKey: matchedKey } : {}),
      matchedTurnState,
      matchedHasAnswerNode,
      matchedHasActionButtons,
      matchedHasBusyIndicator,
      matchedPendingImages,
      matchedAnswerLength,
      matchedMediaCount,
      concurrentNewTurns
    };
  })()`
}

export function isAllowedSessionUrlTransition(options: {
  sessionMode: 'new' | 'reuse'
  initialUrl: string
  stableConversationId: string | null
  currentUrl: string
}): { ok: boolean; nextStableConversationId: string | null } {
  // ChatGPT new sessions temporarily transition through `/c/local-chatgpt%3A<uuid>` before settling on `/c/<uuid>`
  let isTempLocalChatGpt = false
  try {
    const u = new URL(options.currentUrl)
    const host = u.hostname.toLowerCase()
    if ((host === 'chatgpt.com' || host === 'chat.openai.com') && /\/c\/local-chatgpt(?:%3A|:)[A-Za-z0-9_-]+/i.test(u.pathname)) {
      isTempLocalChatGpt = true
    }
  } catch {
    return { ok: false, nextStableConversationId: options.stableConversationId }
  }
  if (isTempLocalChatGpt) {
    return {
      ok: options.sessionMode === 'new' && options.stableConversationId === null,
      nextStableConversationId: null
    }
  }

  const parsed = parseAiTargetUrl(options.currentUrl)
  if (!parsed || parsed.platform !== 'chatgpt') {
    return { ok: false, nextStableConversationId: options.stableConversationId }
  }
  if (options.sessionMode === 'reuse') {
    const initialParsed = parseAiTargetUrl(options.initialUrl)
    if (initialParsed?.kind === 'conversation' && initialParsed.conversationId) {
      const ok = parsed.kind === 'conversation' && parsed.conversationId === initialParsed.conversationId
      return { ok, nextStableConversationId: initialParsed.conversationId }
    }
  }
  // New session (or reused blank tab): allow `/` -> `/c/local-chatgpt:...` -> `/c/<uuid>`
  if (parsed.kind === 'blank') {
    return { ok: options.stableConversationId === null, nextStableConversationId: null }
  }
  const convId = parsed.conversationId || ''
  if (!options.stableConversationId) {
    return { ok: true, nextStableConversationId: convId }
  }
  return { ok: convId === options.stableConversationId, nextStableConversationId: options.stableConversationId }
}

export interface WaitTurnCompletionResult {
  ok: boolean
  status: 'completed' | 'timeout' | 'interrupted' | 'ambiguous' | 'failed'
  turnKey?: string
  finalUrl: string
  conversationId?: string
  stillGenerating?: boolean
  errorCode?: AwpErrorCode
  message: string
}

export async function waitForChatGptTurnCompletion(options: {
  ctx: AwpRuntimeContext
  workspaceId: string
  pageId: string
  sessionMode: 'new' | 'reuse'
  initialUrl: string
  requestId: string
  baselineTurnKeys: string[]
  baselineSwitchSeq: number
  lockToken: string
  timeoutMs: number
  scopeMode?: 'active_ui' | 'bound_worktree'
}): Promise<WaitTurnCompletionResult> {
  const startedAt = Date.now()
  const deadline = startedAt + options.timeoutMs
  let lockedTurnKey: string | null = null
  let stableConversationId: string | null =
    options.sessionMode === 'reuse' ? parseAiTargetUrl(options.initialUrl)?.conversationId ?? null : null
  let latestUrl = options.initialUrl

  let stableSince: number | null = null
  let stablePolls = 0
  let lastAnswerLen = -1
  let lastMediaCount = -1
  let lastGenerating = false

  while (Date.now() < deadline) {
    // In interactive UI mode, abort if user switches workspace; in bound_worktree mode (MCP), stay bound to target worktree without stealing focus
    if (options.scopeMode !== 'bound_worktree') {
      if (workspaceSwitchSeq() !== options.baselineSwitchSeq) {
        return {
          ok: false,
          status: 'interrupted',
          finalUrl: latestUrl,
          ...(lockedTurnKey ? { turnKey: lockedTurnKey } : {}),
          errorCode: 'page_switched_or_drifted',
          message: '检测到工作区已切换，已中止任务等待。'
        }
      }
      const wsActive = await checkActiveWorkspace(options.ctx.orca, options.workspaceId)
      if (!wsActive.ok) {
        return {
          ok: false,
          status: 'interrupted',
          finalUrl: latestUrl,
          ...(lockedTurnKey ? { turnKey: lockedTurnKey } : {}),
          errorCode: 'page_switched_or_drifted',
          message: wsActive.message ?? '当前工作区上下文已变化，已中止任务等待。'
        }
      }
    }

    const expr = buildWatchExpression({
      requestId: options.requestId,
      baselineTurnKeys: options.baselineTurnKeys,
      lockedTurnKey
    })
    const evalRes = await evalOnBrowserPage(options.pageId, expr, { timeoutMs: 12000, maxOutputChars: 128 * 1024 })
    if (!evalRes.ok || !evalRes.value || typeof evalRes.value !== 'object') {
      if (evalRes.errorCode === 'browser_tab_not_found') {
        return {
          ok: false,
          status: 'interrupted',
          finalUrl: latestUrl,
          ...(lockedTurnKey ? { turnKey: lockedTurnKey } : {}),
          errorCode: 'page_switched_or_drifted',
          message: '目标 ChatGPT 标签页已关闭或不可访问。'
        }
      }
      await delay(900)
      continue
    }

    const snap = evalRes.value as AwpTurnSnapshot
    latestUrl = snap.url || latestUrl
    lastGenerating = snap.isGeneratingGlobal

    if (!snap.loggedIn) {
      return {
        ok: false,
        status: 'failed',
        finalUrl: latestUrl,
        errorCode: 'not_logged_in',
        message: 'ChatGPT 会话已退出登录。'
      }
    }

    // Validate URL transition (supports new session `/` -> `/c/local-chatgpt:...` -> `/c/<uuid>`)
    const urlCheck = isAllowedSessionUrlTransition({
      sessionMode: options.sessionMode,
      initialUrl: options.initialUrl,
      stableConversationId,
      currentUrl: latestUrl
    })
    if (!urlCheck.ok) {
      return {
        ok: false,
        status: 'interrupted',
        finalUrl: latestUrl,
        ...(lockedTurnKey ? { turnKey: lockedTurnKey } : {}),
        errorCode: 'page_switched_or_drifted',
        message: '目标标签页已跳转到其他页面或会话，已中止任务提取。'
      }
    }
    if (urlCheck.nextStableConversationId && urlCheck.nextStableConversationId !== stableConversationId) {
      stableConversationId = urlCheck.nextStableConversationId
      updateSessionLockUrl(options.lockToken, latestUrl)
    }

    // Lock onto matched turnKey
    if (!lockedTurnKey && snap.matchedTurnFound && snap.matchedTurnKey) {
      lockedTurnKey = snap.matchedTurnKey
    }

    // If turn was not anchored within TURN_MATCH_TIMEOUT_MS, fail clearly rather than reading stale history
    if (!lockedTurnKey && Date.now() - startedAt > TURN_MATCH_TIMEOUT_MS) {
      return {
        ok: false,
        status: 'failed',
        finalUrl: latestUrl,
        errorCode: 'turn_not_matched',
        message: '未能在页面中锚定与本次 requestId 对应的新增回合，拒绝读取历史回复。'
      }
    }

    // Detect concurrent user messages sent in the same conversation
    if (snap.concurrentNewTurns.length > 0 && (!lockedTurnKey || snap.matchedTurnState !== 'complete')) {
      return {
        ok: false,
        status: 'ambiguous',
        finalUrl: latestUrl,
        ...(lockedTurnKey ? { turnKey: lockedTurnKey } : {}),
        errorCode: 'concurrent_user_message',
        message: '检测到目标会话同时出现了其他新消息，为防止结果串台已中止任务。'
      }
    }

    // Multi-signal completion check (never relies on AWP_RESULT_END text alone!)
    if (lockedTurnKey && snap.matchedTurnFound) {
      const turnDone =
        snap.matchedTurnState === 'complete' ||
        (snap.matchedTurnState === null && snap.matchedHasActionButtons && (snap.matchedHasAnswerNode || snap.matchedMediaCount > 0))
      const noBusy = !snap.isGeneratingGlobal && !snap.matchedHasBusyIndicator && snap.matchedPendingImages === 0
      const hasOutput = snap.matchedAnswerLength > 0 || snap.matchedMediaCount > 0
      const urlSettled = !/\/c\/local-chatgpt/i.test(latestUrl) && parseAiTargetUrl(latestUrl)?.kind === 'conversation'

      if (turnDone && noBusy && hasOutput && urlSettled) {
        const unchanged = snap.matchedAnswerLength === lastAnswerLen && snap.matchedMediaCount === lastMediaCount
        if (unchanged && stableSince !== null) {
          stablePolls += 1
          if (Date.now() - stableSince >= STABILITY_WINDOW_MS && stablePolls >= 2) {
            const norm = normalizeChatGptSessionUrl(latestUrl)
            return {
              ok: true,
              status: 'completed',
              turnKey: lockedTurnKey,
              finalUrl: norm?.sessionUrl ?? latestUrl,
              ...(norm?.conversationId ? { conversationId: norm.conversationId } : {}),
              message: '回答生成完成。'
            }
          }
        } else {
          stableSince = Date.now()
          stablePolls = 1
          lastAnswerLen = snap.matchedAnswerLength
          lastMediaCount = snap.matchedMediaCount
        }
      } else {
        stableSince = null
        stablePolls = 0
        lastAnswerLen = snap.matchedAnswerLength
        lastMediaCount = snap.matchedMediaCount
      }
    }

    const elapsed = Date.now() - startedAt
    await delay(elapsed < 10000 ? 800 : 1400)
  }

  return {
    ok: false,
    status: 'timeout',
    finalUrl: latestUrl,
    ...(lockedTurnKey ? { turnKey: lockedTurnKey } : {}),
    stillGenerating: lastGenerating,
    errorCode: lastGenerating ? 'still_generating' : 'task_timeout',
    message: lastGenerating
      ? '任务等待超时，且网页仍在生成中；页面恢复空闲前将阻止向该会话提交新任务。'
      : '任务等待回复完成超时。'
  }
}
