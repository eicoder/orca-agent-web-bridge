// Multi-platform browser backfill: workspace/target revalidation, draft protection, body fill, uploads, send and cancellation.
import { randomUUID } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  BackfillAttachmentResult,
  BackfillDiagnostics,
  BackfillRecord,
  BackfillResult,
  BackfillSendResult,
  SelectedAttachment
} from '../protocol.ts'
import type { RunOrcaOptions, CliRunResult } from './cli.ts'
import { cliErrorInfo, cliErrorMessage, errorInfo, jsonSafe, parseCliJson, runOrca } from './cli.ts'
import { validateAttachmentsForUpload, getWorkspaceRoots } from './files.ts'
import { loadStoredInstance, saveInstancePatch } from './instances.ts'
import { acquireSessionLock, releaseSessionLock } from './session-lock.ts'
import {
  finishBackfillOperation,
  startBackfillOperation,
  type BackfillControl
} from './operations.ts'
import { AI_PLATFORMS, adapterForUrl, parseAiTargetUrl, type AiPlatformAdapter, type AiUrlTarget } from './platforms.ts'
import {
  checkActiveWorkspace,
  listCliTabs,
  resolveWorkspaceMapping,
  workspaceSwitchSeq,
  type ResolvedWorkspaceMapping
} from './workspace.ts'

const CHATGPT_URL_RE = /^https?:\/\/(chatgpt\.com|chat\.openai\.com)\//i
const UPLOAD_WAIT_TIMEOUT_MS = 30000
const UPLOAD_POLL_INTERVAL_MS = 400
const BACKFILL_DEADLINE_MS = 110000
const MAX_TEXT_CHARS = 200000

interface RefInfo {
  key: string
  name: string
  role: string
}

export interface SnapshotInfo {
  ok: boolean
  code?: string
  message?: string
  url?: string
  title?: string
  refs: RefInfo[]
  text: string
}

export interface FileInputInfo {
  id: string
  aria: string
  accept: string
  hasAccept: boolean
  multiple: boolean
  disabled: boolean
  selector: string
}

export interface PlatformCardInfo {
  state: 'uploading' | 'ready' | 'failed' | 'other'
  text: string
  name?: string
  ext?: string
  status?: string
}

export interface PageInspect {
  composerFound: boolean
  uncertain?: string
  fields: { tag: string; text: string; hasText: boolean }[]
  attachmentIndicators: string[]
  attachmentLabels: string[]
  uploadBusy: boolean
  uploadErrors: string[]
  fileInputs: FileInputInfo[]
  buttonLabels: string[]
  progressbars: string[]
  cards?: PlatformCardInfo[]
  fileInputCount?: number
  composerVariant?: 'textarea' | 'contenteditable'
  pageUrl?: string
  bodyHasSnippet?: boolean
  userMessageHashes?: string[]
  newUserMessageMatched?: boolean
  newUserMessageCount?: number
  newUserMessageMatchLevel?: 'full' | 'prefix' | 'none'
  waitStatus?: string
  sendButtonSelector?: string
  sendButtonEnabled?: boolean
  sendButtonReason?: string
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function normalizeWhitespace(value: string): string {
  return value
    .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, '')
    .replace(/\u00A0/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/\s+/g, ' ')
    .trim()
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const USER_MESSAGE_SELECTORS: Record<AiPlatformAdapter['id'], string> = {
  chatgpt: '[class*="group/user-message"],[data-message-author-role="user"]',
  deepseek: '.ds-message',
  kimi: '.chat-content-item-user',
  doubao: '[data-testid="send_message"]',
  gemini: 'user-query .query-text, user-query'
}

// Shared in-page user-message collector; used for before-send baselines and post-send delta checks.
function userMessageCollectorSnippet(selector: string): string {
  return String.raw`
    const userMessageSelector = ${JSON.stringify(selector)};
    const collectUserMessages = () => {
      const all = [...document.querySelectorAll(userMessageSelector)];
      const top = all.filter((el) => !all.some((other) => other !== el && other.contains(el)));
      return top.map((el) => norm(String(el.innerText || el.textContent || ''))).filter(Boolean);
    };
    const hashUserText = (value) => {
      let h = 2166136261;
      for (let i = 0; i < value.length; i++) { h ^= value.charCodeAt(i); h = Math.imul(h, 16777619); }
      return (h >>> 0).toString(36);
    };
    const userMessageHashes = collectUserMessages().map(hashUserText);
  `
}

const PAGE_INSPECT_EXPR = String.raw`(() => {
  const visible = (el) => {
    if (!el || !(el instanceof Element)) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const s = getComputedStyle(el);
    return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0';
  };
  const stripInvisible = (value) => String(value || '').replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, '').replace(/\u00A0/g, ' ');
  const norm = (value) => stripInvisible(value).replace(/\s+/g, ' ').trim();
  const inHistory = (el) => Boolean(el.closest('[data-testid="chatgpt-writing-block"], article, [data-message-author-role], [data-testid^="conversation-turn"]'));
  const editorSelector = '[contenteditable="true"], textarea';
  const isCandidateField = (el) => visible(el) && !inHistory(el);
  const forms = [...document.querySelectorAll('form')].filter((form) => {
    if (!visible(form)) return false;
    return [...form.querySelectorAll(editorSelector)].some(isCandidateField);
  });
  const markedForms = forms.filter((form) => form.matches('[data-chatgpt-composer], [data-composer-placement]'));
  let composerRoot = null;
  let uncertain = '';
  if (markedForms.length === 1) {
    composerRoot = markedForms[0];
  } else if (markedForms.length > 1) {
    uncertain = 'multiple_composer_forms';
  } else if (forms.length === 1) {
    composerRoot = forms[0];
  } else if (forms.length > 1) {
    const preferredForms = [...new Set(
      forms
        .flatMap((form) => [...form.querySelectorAll(editorSelector)].filter(isCandidateField))
        .filter((el) => /ask|message|prompt|chatgpt|询问|输入|发送消息/i.test(el.getAttribute('aria-label') || ''))
        .map((el) => el.closest('form'))
        .filter(Boolean)
    )];
    if (preferredForms.length === 1) composerRoot = preferredForms[0];
    else uncertain = 'composer_not_identified';
  } else {
    const looseFields = [...document.querySelectorAll(editorSelector)].filter(isCandidateField);
    if (looseFields.length === 1) {
      const field = looseFields[0];
      composerRoot = field.closest('[data-composer-body]') || field.closest('form');
      if (!composerRoot) uncertain = 'composer_not_identified';
    } else {
      uncertain = 'composer_not_identified';
    }
  }
  const fields = composerRoot
    ? [...composerRoot.querySelectorAll(editorSelector)].filter((el) => visible(el) && !inHistory(el))
    : [];
  if (composerRoot && fields.length === 0) uncertain = 'composer_input_missing';
  const placeholderHints = new Set();
  if (composerRoot) {
    for (const el of [composerRoot, ...composerRoot.querySelectorAll('[data-placeholder], [aria-placeholder], [placeholder], [data-placeholder-is-label]')]) {
      for (const attr of ['data-placeholder', 'aria-placeholder', 'placeholder', 'aria-label']) {
        if (attr === 'aria-label' && !el.hasAttribute('data-placeholder-is-label')) continue;
        const value = el.getAttribute(attr);
        if (value) placeholderHints.add(norm(value));
      }
    }
  }
  const readFieldText = (el) => {
    let output = '';
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === 3) {
        output += node.nodeValue || '';
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = node.tagName;
      if (tag === 'BR') {
        output += '\n';
        return;
      }
      if (tag === 'SCRIPT' || tag === 'STYLE') return;
      if (node.getAttribute('aria-hidden') === 'true') return;
      const cls = typeof node.className === 'string' ? node.className : '';
      if (/(^|\s)placeholder(\s|$)/.test(cls) && placeholderHints.has(norm(node.textContent))) return;
      if (node.hasAttribute('data-placeholder') && placeholderHints.has(norm(node.textContent))) return;
      for (const child of node.childNodes) walk(child);
      if (/^(P|DIV|LI|UL|OL|H[1-6]|BLOCKQUOTE|PRE|TR)$/.test(tag)) output += '\n';
    };
    walk(el);
    return stripInvisible(output).replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  };
  const inspectedFields = fields.map((el) => {
    const text = el.tagName === 'TEXTAREA' ? stripInvisible(el.value || '').trim() : readFieldText(el);
    return { tag: el.tagName, text, hasText: text.length > 0 && !placeholderHints.has(norm(text)) };
  });
  const attachmentIndicators = [];
  const attachmentLabels = [];
  let uploadBusy = false;
  const uploadErrors = [];
  if (composerRoot) {
    const attachmentRoot = composerRoot.querySelector('[data-composer-attachments]');
    if (attachmentRoot && visible(attachmentRoot)) {
      const labels = [...attachmentRoot.querySelectorAll('button, [role="button"]')]
        .filter(visible)
        .map((el) => String(el.getAttribute('aria-label') || el.innerText || '').trim())
        .filter(Boolean);
      const text = norm(attachmentRoot.innerText || attachmentRoot.textContent || '');
      if (attachmentRoot.children.length > 0 || labels.length > 0 || text.length > 0) {
        attachmentIndicators.push('composer-attachments:' + (labels.join('|') || text || 'present').slice(0, 300));
        attachmentLabels.push(...labels);
      }
      if (attachmentRoot.getAttribute('aria-busy') === 'true' || [...attachmentRoot.querySelectorAll('[aria-busy="true"]')].some(visible)) {
        uploadBusy = true;
      }
    }
    if ([...composerRoot.querySelectorAll('[role="progressbar"], [aria-busy="true"]')].some(visible)) uploadBusy = true;
    const alertLabels = [...composerRoot.querySelectorAll('[role="alert"], [role="button"], button')]
      .filter(visible)
      .map((el) => String(el.getAttribute('aria-label') || el.innerText || '').trim())
      .filter((label) => /上传失败|upload failed|上传出错|无法上传|failed to upload|^重试$|^retry$/i.test(label));
    uploadErrors.push(...alertLabels);
  }
  const scopeRoot = composerRoot || document;
  const fileInputs = [...scopeRoot.querySelectorAll('input[type="file"]')].map((el) => {
    const id = el.id || '';
    const aria = el.getAttribute('aria-label') || '';
    const accept = el.getAttribute('accept') || '';
    const hasAccept = el.hasAttribute('accept');
    let selector = '';
    if (id) selector = 'input#' + (typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id);
    else if (aria) selector = 'input[type="file"][aria-label=' + JSON.stringify(aria) + ']';
    else if (!hasAccept) selector = 'input[type="file"]:not([accept])';
    else selector = 'input[type="file"][accept=' + JSON.stringify(accept) + ']';
    return {
      id,
      aria,
      accept,
      hasAccept,
      multiple: el.multiple === true,
      disabled: el.disabled === true,
      selector
    };
  });
  const buttonLabels = [...scopeRoot.querySelectorAll('button,[role="button"]')]
    .filter(visible)
    .map((el) => String(el.getAttribute('aria-label') || el.innerText || '').trim())
    .filter(Boolean);
  const progressbars = [...document.querySelectorAll('[role="progressbar"]')]
    .filter(visible)
    .map((el) => String(el.getAttribute('aria-label') || el.innerText || '').trim());
  ${userMessageCollectorSnippet(USER_MESSAGE_SELECTORS.chatgpt)}
  let sendButtonSelector = '';
  let sendButtonEnabled = false;
  let sendButtonReason = '未找到发送按钮';
  for (const sel of ['form button[aria-label="发送"]', 'form button[data-testid="send-button"]', 'form button[type="submit"]']) {
    const matches = [...document.querySelectorAll(sel)].filter(visible);
    if (matches.length !== 1) continue;
    const button = matches[0];
    sendButtonSelector = sel;
    const disabled = button.disabled === true || button.getAttribute('aria-disabled') === 'true' || button.classList.contains('disabled');
    sendButtonEnabled = !disabled;
    sendButtonReason = disabled ? '发送按钮不可用' : '';
    break;
  }
  return JSON.stringify({
    url: location.href,
    composerFound: Boolean(composerRoot),
    ...(uncertain ? { uncertain } : {}),
    fields: inspectedFields,
    attachmentIndicators,
    attachmentLabels,
    uploadBusy,
    uploadErrors,
    fileInputs,
    buttonLabels,
    progressbars,
    userMessageHashes,
    sendButtonSelector,
    sendButtonEnabled,
    sendButtonReason
  });
})()`

function parseEvalValue(raw: unknown): unknown {
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw)
    } catch {
      return raw
    }
  }
  return raw
}

async function runOrcaTimed(
  args: string[],
  options: RunOrcaOptions,
  diag?: BackfillDiagnostics
): Promise<CliRunResult> {
  const run = await runOrca(args, options)
  if (diag) {
    diag.cliCalls += 1
    diag.cliTotalMs += run.durationMs
  }
  return run
}

async function evalOnPage(
  pageId: string,
  url: string,
  expression: string,
  diag?: BackfillDiagnostics
): Promise<{ ok: boolean; value?: unknown; errorCode?: string; message?: string }> {
  const run = await runOrcaTimed(
    ['eval', '--page', pageId, '--expression', expression, '--expect-url', url, '--json'],
    { timeoutMs: 15000, maxOutputChars: 64 * 1024 },
    diag
  )
  const { parsed, parseError } = parseCliJson(run.stdout)
  if (!run.ok || parseError || !parsed || parsed.ok === false) {
    const info = cliErrorInfo(parsed)
    return {
      ok: false,
      errorCode: run.errorCode ?? info.code ?? (parseError ? 'invalid_json' : 'cli_failed'),
      message: info.message ?? run.errorMessage ?? run.stderr.trim() ?? parseError ?? 'orca eval 失败。'
    }
  }
  const result = parsed.result && typeof parsed.result === 'object' ? (parsed.result as Record<string, unknown>) : {}
  return { ok: true, value: parseEvalValue(result.result) }
}

async function evalOnPageRaw(
  pageId: string,
  expression: string,
  diag?: BackfillDiagnostics
): Promise<{ ok: boolean; value?: unknown; errorCode?: string; message?: string }> {
  const run = await runOrcaTimed(
    ['eval', '--page', pageId, '--expression', expression, '--json'],
    { timeoutMs: 15000, maxOutputChars: 64 * 1024 },
    diag
  )
  const { parsed, parseError } = parseCliJson(run.stdout)
  if (!run.ok || parseError || !parsed || parsed.ok === false) {
    const info = cliErrorInfo(parsed)
    return {
      ok: false,
      errorCode: run.errorCode ?? info.code ?? (parseError ? 'invalid_json' : 'cli_failed'),
      message: info.message ?? run.errorMessage ?? run.stderr.trim() ?? parseError ?? 'orca eval 失败。'
    }
  }
  const result = parsed.result && typeof parsed.result === 'object' ? (parsed.result as Record<string, unknown>) : {}
  return { ok: true, value: parseEvalValue(result.result) }
}

async function inspectPageState(
  pageId: string,
  url: string,
  diag?: BackfillDiagnostics
): Promise<{ ok: true; inspect: PageInspect } | { ok: false; code: string; message: string }> {
  const evalResult = await evalOnPage(pageId, url, PAGE_INSPECT_EXPR, diag)
  if (!evalResult.ok) {
    return {
      ok: false,
      code: evalResult.errorCode ?? 'eval_failed',
      message: evalResult.message ?? '无法读取页面输入区域。'
    }
  }
  const raw = evalResult.value
  if (!raw || typeof raw !== 'object') {
    return { ok: false, code: 'inspect_failed', message: '页面检查结果格式无效。' }
  }
  return { ok: true, inspect: parseInspectRecord(raw as Record<string, unknown>) }
}
function platformInspectExpr(adapter: AiPlatformAdapter): string {
  const cfg = JSON.stringify({
    platform: adapter.id,
    composerSelector: adapter.composerSelector,
    fileInputSelector: adapter.fileInputSelector
  })
  return String.raw`(() => {
    const cfg = ${cfg};
    const visible = (el) => {
      if (!el || !(el instanceof Element)) return false;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const s = getComputedStyle(el);
      return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0';
    };
    const stripInvisible = (value) => String(value || '').replace(/[​-‍⁠﻿­]/g, '').replace(/ /g, ' ');
    const norm = (value) => stripInvisible(value).replace(/\s+/g, ' ').trim();
    const allEditors = [...document.querySelectorAll(cfg.composerSelector)];
    const visibleEditors = allEditors.filter(visible);
    const editor = visibleEditors.length === 1 ? visibleEditors[0] : null;
    const composerFound = Boolean(editor);
    const uncertain = visibleEditors.length > 1 ? 'multiple_composer_fields' : visibleEditors.length === 0 ? (allEditors.length ? 'composer_not_visible' : 'composer_not_identified') : '';
    const placeholderHints = new Set();
    if (editor) {
      for (const el of [editor, ...editor.querySelectorAll('[data-placeholder], [aria-placeholder], [placeholder]')]) {
        for (const attr of ['data-placeholder', 'aria-placeholder', 'placeholder']) {
          const value = el.getAttribute(attr);
          if (value) placeholderHints.add(norm(value));
        }
      }
    }
    const readFieldText = (el) => {
      let output = '';
      const walk = (node) => {
        if (!node) return;
        if (node.nodeType === 3) { output += node.nodeValue || ''; return; }
        if (node.nodeType !== 1) return;
        const tag = node.tagName;
        if (tag === 'BR') { output += '\n'; return; }
        if (tag === 'SCRIPT' || tag === 'STYLE') return;
        if (node.getAttribute('aria-hidden') === 'true') return;
        const cls = typeof node.className === 'string' ? node.className : '';
        if (/(^|\s)placeholder(\s|$)/.test(cls) && placeholderHints.has(norm(node.textContent))) return;
        if (node.hasAttribute('data-placeholder') && placeholderHints.has(norm(node.textContent))) return;
        for (const child of node.childNodes) walk(child);
        if (/^(P|DIV|LI|UL|OL|H[1-6]|BLOCKQUOTE|PRE|TR)$/.test(tag)) output += '\n';
      };
      walk(el);
      return stripInvisible(output).replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    };
    let text = '';
    if (editor) text = editor.tagName === 'TEXTAREA' ? stripInvisible(editor.value || '').trim() : readFieldText(editor);
    const hasText = text.length > 0 && !placeholderHints.has(norm(text));
    const fields = composerFound ? [{ tag: editor.tagName, text, hasText }] : [];
    const cards = [];
    const uploadErrors = [];
    let uploadBusy = false;

    if (cfg.platform === 'deepseek' && editor) {
      let scope = editor;
      for (let i = 0; i < 6 && scope.parentElement && scope.parentElement !== document.body; i++) {
        scope = scope.parentElement;
        if (scope.querySelector('.ds-animated-size-item')) break;
      }
      for (const el of scope.querySelectorAll('.ds-animated-size-item')) {
        if (!visible(el)) continue;
        const value = norm(el.innerText || el.textContent);
        if (!value) continue;
        const busy = /上传中|解析中|等待解析|处理中/.test(value);
        const failed = /上传失败|失败|不支持|重试/.test(value);
        cards.push({ state: failed ? 'failed' : busy ? 'uploading' : 'ready', text: value });
      }
      uploadBusy = cards.some((card) => card.state === 'uploading') || [...scope.querySelectorAll('[role="progressbar"], [aria-busy="true"]')].some(visible);
      for (const el of document.querySelectorAll('.ds-toast--error .ds-toast__content, .ds-toast--error')) {
        if (!visible(el)) continue;
        const value = norm(el.innerText || el.textContent);
        if (value && !uploadErrors.includes(value)) uploadErrors.push(value);
      }
    } else if (cfg.platform === 'kimi') {
      const area = document.querySelector('[data-testid="input-attachment-list"]');
      const cardEls = area ? [...area.querySelectorAll('.file-card-container')].filter(visible) : [];
      for (const el of cardEls) {
        const name = norm((el.querySelector('.file-card-info-name') || {}).textContent || '');
        const ext = norm((el.querySelector('.file-ext') || {}).textContent || '');
        const statusEl = el.querySelector('.file-card-info-status');
        const status = norm(statusEl ? (statusEl.textContent || '') : '');
        const cls = typeof el.className === 'string' ? el.className : '';
        const state = /parsing|loading/i.test(cls) || /等待解析|解析中|上传中/.test(status)
          ? 'uploading'
          : /error|fail/i.test(cls) || /失败|不支持|超限/.test(status)
            ? 'failed'
            : /success/.test(cls)
              ? 'ready'
              : 'other';
        cards.push({ state, text: [name, status].filter(Boolean).join(' '), name, ext, status });
      }
      uploadBusy = cards.some((card) => card.state === 'uploading');
      for (const el of document.querySelectorAll('.file-size-limit-upgrade-message, .message-container .message-content')) {
        if (!visible(el)) continue;
        const value = norm(el.innerText || el.textContent);
        if (value && /单文件不可超|上传失败|文件过大|解析失败|暂不支持|请调整重试/.test(value) && !uploadErrors.includes(value)) uploadErrors.push(value);
      }
    } else if (cfg.platform === 'doubao') {
      const root = (editor && editor.closest('#input-engine-container')) || document;
      const area = root.querySelector('[data-testid="attachment_area"]');
      const cardEls = area ? [...area.querySelectorAll('[data-testid="attachment_file_item"]')].filter(visible) : [];
      for (const el of cardEls) {
        const name = norm((el.querySelector('[data-testid="message_nested_content_file_name"]') || {}).textContent || '');
        const status = norm((el.querySelector('[data-testid="message_nested_content_file_subtitle"]') || {}).textContent || '');
        const available = el.getAttribute('data-available');
        const whole = norm(el.innerText || el.textContent);
        const cls = typeof el.className === 'string' ? el.className : '';
        const state = /失败|不支持/.test(status) || /error|fail/i.test(cls)
          ? 'failed'
          : available === 'false' || /上传中|解析中|等待解析/.test(status) || /上传中|解析中|等待解析/.test(whole)
            ? 'uploading'
            : available === 'true'
              ? 'ready'
              : 'other';
        cards.push({ state, text: [name, status || whole].filter(Boolean).join(' '), name, status });
      }
      uploadBusy = cards.some((card) => card.state === 'uploading');
      for (const el of document.querySelectorAll('.semi-toast-error, [role="alert"][class*="toast"]')) {
        if (!visible(el)) continue
        const value = norm(el.innerText || el.textContent);
        if (value && !uploadErrors.includes(value)) uploadErrors.push(value);
      }
    } else if (cfg.platform === 'gemini') {
      const chipEls = [...document.querySelectorAll('uploader-file-preview')].filter(visible);
      for (const el of chipEls) {
        const whole = norm(el.innerText || el.textContent);
        const closeBtn = el.querySelector('button[aria-label]');
        const closeAria = norm(closeBtn ? (closeBtn.getAttribute('aria-label') || '') : '');
        const fromAria = closeAria.replace(/^(?:close|remove|delete|移除|删除)\s+/i, '').trim();
        const name = whole || fromAria;
        const hasImg = Boolean(el.querySelector('img'));
        const busy = Boolean(el.querySelector('[role="progressbar"], mat-progress-spinner, mat-spinner, [aria-busy="true"], .loading, .uploading'))
          || /正在上传|上传中|uploading/i.test(whole);
        const failed = /上传失败|无法上传|不支持|超限|failed|error|too large/i.test(whole);
        const state = failed ? 'failed' : busy ? 'uploading' : 'ready';
        cards.push({
          state,
          text: name || (hasImg ? 'image' : 'attachment'),
          name,
          ...(hasImg ? { ext: 'IMAGE' } : {})
        });
      }
      uploadBusy = cards.some((card) => card.state === 'uploading');
      for (const el of document.querySelectorAll('simple-snack-bar, .mat-mdc-snack-bar-label, [role="alert"]')) {
        if (!visible(el)) continue;
        const value = norm(el.innerText || el.textContent);
        if (value && /上传失败|无法上传|不支持|文件过大|超限|couldn't upload|failed to upload|unsupported|too large/i.test(value) && !uploadErrors.includes(value)) {
          uploadErrors.push(value);
        }
      }
    }

    const fileInputEls = [...document.querySelectorAll(cfg.fileInputSelector)];
    const fileInputs = fileInputEls.map((el) => ({
      id: el.id || '',
      aria: el.getAttribute('aria-label') || '',
      accept: el.getAttribute('accept') || '',
      hasAccept: el.hasAttribute('accept'),
      multiple: el.multiple === true,
      disabled: el.disabled === true,
      selector: cfg.fileInputSelector
    }));
    const attachmentLabels = cards.map((card) => card.text).slice(0, 20);
    const attachmentIndicators = cards.length > 0 || uploadBusy
      ? ['composer-attachments:' + (attachmentLabels.join('|') || 'busy').slice(0, 300)]
      : [];
    ${userMessageCollectorSnippet(USER_MESSAGE_SELECTORS[adapter.id])}
    let sendButtonSelector = '';
    let sendButtonEnabled = false;
    let sendButtonReason = '未找到发送按钮';
    if (cfg.platform === 'deepseek') {
      for (const sel of ['.ds-button--primary.ds-button--circle', '.ds-button--primary']) {
        const matches = [...document.querySelectorAll(sel)].filter(visible);
        if (matches.length !== 1) continue;
        const el = matches[0];
        const disabled = el.classList.contains('ds-button--disabled') || el.getAttribute('aria-disabled') === 'true';
        sendButtonSelector = sel;
        sendButtonEnabled = !disabled;
        sendButtonReason = disabled ? '发送按钮不可用' : '';
        break;
      }
    } else if (cfg.platform === 'kimi') {
      const sel = '.send-button-container';
      const matches = [...document.querySelectorAll(sel)].filter(visible);
      if (matches.length === 1) {
        const el = matches[0];
        const hasSend = Boolean(el.querySelector('.send-icon')) || /send/i.test(String(el.className));
        const disabled = el.getAttribute('aria-disabled') === 'true' || /disabled/i.test(String(el.className));
        sendButtonSelector = sel;
        sendButtonEnabled = hasSend && !disabled;
        sendButtonReason = sendButtonEnabled ? '' : '发送按钮不可用';
      }
    } else if (cfg.platform === 'doubao') {
      const sel = '[data-testid="chat_input_send_button"]';
      const matches = [...document.querySelectorAll(sel)].filter(visible);
      if (matches.length === 1) {
        const el = matches[0];
        const disabled = el.disabled === true || el.getAttribute('aria-disabled') === 'true';
        sendButtonSelector = sel;
        sendButtonEnabled = !disabled;
        sendButtonReason = disabled ? '发送按钮不可用' : '';
      }
    } else if (cfg.platform === 'gemini') {
      for (const sel of ['button.send-button', 'gem-icon-button.send-button button', '.send-button-container button']) {
        const matches = [...document.querySelectorAll(sel)].filter(visible);
        if (matches.length !== 1) continue;
        const el = matches[0];
        const aria = norm(el.getAttribute('aria-label') || '');
        const isStop = /停止|stop/i.test(aria);
        const disabled = el.disabled === true
          || el.getAttribute('aria-disabled') === 'true'
          || Boolean(el.closest('.send-button.disabled, .send-button-container.disabled'));
        sendButtonSelector = sel;
        sendButtonEnabled = !disabled && !isStop;
        sendButtonReason = isStop ? 'Gemini 正在生成回复' : disabled ? '发送按钮不可用' : '';
        break;
      }
    }
    return JSON.stringify({
      url: location.href,
      sendButtonSelector,
      sendButtonEnabled,
      sendButtonReason,
      userMessageHashes,
      composerFound,
      ...(uncertain ? { uncertain } : {}),
      fields,
      attachmentIndicators,
      attachmentLabels,
      uploadBusy,
      uploadErrors,
      fileInputs,
      buttonLabels: [],
      progressbars: [],
      cards,
      fileInputCount: fileInputs.length,
      composerVariant: editor ? (editor.tagName === 'TEXTAREA' ? 'textarea' : 'contenteditable') : ''
    });
  })()`
}

function parseInspectRecord(record: Record<string, unknown>): PageInspect {
  const fields = Array.isArray(record.fields)
    ? (record.fields as Array<Record<string, unknown>>).map((item) => ({
        tag: typeof item.tag === 'string' ? item.tag : '',
        text: typeof item.text === 'string' ? item.text : '',
        hasText: item.hasText === true
      }))
    : []
  const attachmentIndicators = Array.isArray(record.attachmentIndicators)
    ? (record.attachmentIndicators as unknown[]).filter((item): item is string => typeof item === 'string')
    : []
  const attachmentLabels = Array.isArray(record.attachmentLabels)
    ? (record.attachmentLabels as unknown[]).filter((item): item is string => typeof item === 'string')
    : []
  const uploadErrors = Array.isArray(record.uploadErrors)
    ? (record.uploadErrors as unknown[]).filter((item): item is string => typeof item === 'string')
    : []
  const fileInputs = Array.isArray(record.fileInputs)
    ? (record.fileInputs as Array<Record<string, unknown>>).map((item) => ({
        id: typeof item.id === 'string' ? item.id : '',
        aria: typeof item.aria === 'string' ? item.aria : '',
        accept: typeof item.accept === 'string' ? item.accept : '',
        hasAccept: item.hasAccept === true,
        multiple: item.multiple === true,
        disabled: item.disabled === true,
        selector: typeof item.selector === 'string' ? item.selector : ''
      }))
    : []
  const buttonLabels = Array.isArray(record.buttonLabels)
    ? (record.buttonLabels as unknown[]).filter((item): item is string => typeof item === 'string')
    : []
  const progressbars = Array.isArray(record.progressbars)
    ? (record.progressbars as unknown[]).filter((item): item is string => typeof item === 'string')
    : []
  const cards: PlatformCardInfo[] = Array.isArray(record.cards)
    ? (record.cards as Array<Record<string, unknown>>)
        .filter((item) => item && typeof item === 'object')
        .map((item) => ({
          state:
            item.state === 'uploading' || item.state === 'ready' || item.state === 'failed'
              ? (item.state as PlatformCardInfo['state'])
              : ('other' as const),
          text: typeof item.text === 'string' ? item.text : '',
          ...(typeof item.name === 'string' ? { name: item.name } : {}),
          ...(typeof item.ext === 'string' ? { ext: item.ext } : {}),
          ...(typeof item.status === 'string' ? { status: item.status } : {})
        }))
    : []
  const result: PageInspect = {
    composerFound: record.composerFound === true,
    ...(typeof record.uncertain === 'string' && record.uncertain ? { uncertain: record.uncertain } : {}),
    fields,
    attachmentIndicators,
    attachmentLabels,
    uploadBusy: record.uploadBusy === true,
    uploadErrors,
    fileInputs,
    buttonLabels,
    progressbars
  }
  if (cards.length > 0) result.cards = cards
  if (typeof record.fileInputCount === 'number') result.fileInputCount = record.fileInputCount
  if (record.composerVariant === 'textarea' || record.composerVariant === 'contenteditable') {
    result.composerVariant = record.composerVariant
  }
  if (typeof record.url === 'string') result.pageUrl = record.url
  if (typeof record.bodyHasSnippet === 'boolean') result.bodyHasSnippet = record.bodyHasSnippet
  if (Array.isArray(record.userMessageHashes)) {
    result.userMessageHashes = (record.userMessageHashes as unknown[])
      .filter((item): item is string => typeof item === 'string')
      .slice(-300)
  }
  if (typeof record.newUserMessageMatched === 'boolean') result.newUserMessageMatched = record.newUserMessageMatched
  if (typeof record.newUserMessageCount === 'number') result.newUserMessageCount = record.newUserMessageCount
  if (record.newUserMessageMatchLevel === 'full' || record.newUserMessageMatchLevel === 'prefix' || record.newUserMessageMatchLevel === 'none') {
    result.newUserMessageMatchLevel = record.newUserMessageMatchLevel
  }
  if (typeof record.waitStatus === 'string') result.waitStatus = record.waitStatus
  if (typeof record.sendButtonSelector === 'string' && record.sendButtonSelector) result.sendButtonSelector = record.sendButtonSelector
  if (typeof record.sendButtonEnabled === 'boolean') result.sendButtonEnabled = record.sendButtonEnabled
  if (typeof record.sendButtonReason === 'string' && record.sendButtonReason) result.sendButtonReason = record.sendButtonReason
  return result
}

async function inspectPlatformPage(
  pageId: string,
  url: string,
  adapter: AiPlatformAdapter,
  diag?: BackfillDiagnostics
): Promise<{ ok: true; inspect: PageInspect } | { ok: false; code: string; message: string }> {
  const evalResult = await evalOnPage(pageId, url, platformInspectExpr(adapter), diag)
  if (!evalResult.ok) {
    return {
      ok: false,
      code: evalResult.errorCode ?? 'eval_failed',
      message: evalResult.message ?? '无法读取页面输入区域。'
    }
  }
  const raw = evalResult.value
  if (!raw || typeof raw !== 'object') {
    return { ok: false, code: 'inspect_failed', message: '页面检查结果格式无效。' }
  }
  return { ok: true, inspect: parseInspectRecord(raw as Record<string, unknown>) }
}

async function inspectTargetPage(
  adapter: AiPlatformAdapter,
  pageId: string,
  url: string,
  diag?: BackfillDiagnostics
): Promise<{ ok: true; inspect: PageInspect } | { ok: false; code: string; message: string }> {
  return adapter.inspectMode === 'chatgpt'
    ? await inspectPageState(pageId, url, diag)
    : await inspectPlatformPage(pageId, url, adapter, diag)
}

function uploadWaitExpr(
  adapter: AiPlatformAdapter,
  baselineErrors: string[],
  baselineSignatures: string[]
): string {
  const base = adapter.inspectMode === 'chatgpt' ? PAGE_INSPECT_EXPR : platformInspectExpr(adapter)
  return `(async () => {
    const baselineErrors = ${JSON.stringify(baselineErrors)};
    const baselineSignatures = ${JSON.stringify(baselineSignatures)};
    const extractSignatures = (data) => Array.isArray(data.cards) ? data.cards.map((card) => card.text || '') : (data.attachmentLabels || []);
    const countOf = (values) => {
      const map = {};
      for (const value of values) map[value] = (map[value] || 0) + 1;
      return map;
    };
    const baseCounts = countOf(baselineSignatures);
    const deadline = Date.now() + 1200;
    let stableSince = 0;
    while (true) {
      const data = JSON.parse(${base});
      const errors = data.uploadErrors || [];
      const newErrors = errors.filter((item) => !baselineErrors.includes(item));
      const cards = data.cards || [];
      const failedCard = cards.find((card) => card.state === 'failed');
      if (newErrors.length > 0 || failedCard) return JSON.stringify({ ...data, waitStatus: 'failed' });
      const sigs = extractSignatures(data);
      const counts = countOf(sigs);
      const hasNewCard = Object.keys(counts).some((key) => counts[key] > (baseCounts[key] || 0));
      const busy = Boolean(data.uploadBusy) || cards.some((card) => card.state === 'uploading');
      const legacy = !Array.isArray(data.cards);
      const ready = !busy && errors.length === 0 && hasNewCard && (legacy ? (data.progressbars || []).length === 0 : cards.some((card) => card.state === 'ready'));
      if (ready) {
        if (!stableSince) stableSince = Date.now();
        if (Date.now() - stableSince >= 250) return JSON.stringify({ ...data, waitStatus: 'ready' });
      } else {
        stableSince = 0;
      }
      if (Date.now() >= deadline) return JSON.stringify({ ...data, waitStatus: 'timeout' });
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  })()`
}

async function waitUploadChunk(
  adapter: AiPlatformAdapter,
  pageId: string,
  url: string,
  baselineErrors: string[],
  baselineSignatures: string[],
  diag?: BackfillDiagnostics
): Promise<{ ok: true; inspect: PageInspect; waitStatus: string } | { ok: false; code: string; message: string }> {
  const evalResult = await evalOnPage(pageId, url, uploadWaitExpr(adapter, baselineErrors, baselineSignatures), diag)
  if (!evalResult.ok) {
    return { ok: false, code: evalResult.errorCode ?? 'eval_failed', message: evalResult.message ?? '无法读取页面上传状态。' }
  }
  const raw = evalResult.value
  if (!raw || typeof raw !== 'object') return { ok: false, code: 'inspect_failed', message: '页面上传状态格式无效。' }
  const record = raw as Record<string, unknown>
  const inspect = parseInspectRecord(record)
  const waitStatus = typeof record.waitStatus === 'string' ? record.waitStatus : 'timeout'
  return { ok: true, inspect, waitStatus }
}

async function snapshotPage(pageId: string, diag?: BackfillDiagnostics): Promise<SnapshotInfo> {
  const run = await runOrcaTimed(['snapshot', '--page', pageId, '--interactive', '--json'], {
    timeoutMs: 30000,
    maxOutputChars: 512 * 1024
  }, diag)
  const { parsed, parseError } = parseCliJson(run.stdout)
  if (!run.ok || parseError || !parsed || parsed.ok === false) {
    const info = cliErrorInfo(parsed)
    return {
      ok: false,
      code: run.errorCode ?? info.code ?? (parseError ? 'invalid_json' : 'cli_failed'),
      message: cliErrorMessage(parsed, run.stderr.trim() || run.errorMessage || parseError || 'orca snapshot 失败。'),
      refs: [],
      text: ''
    }
  }
  const result = parsed.result && typeof parsed.result === 'object' ? (parsed.result as Record<string, unknown>) : {}
  const rawRefs = result.refs && typeof result.refs === 'object' ? (result.refs as Record<string, unknown>) : {}
  const refs: RefInfo[] = []
  for (const [key, value] of Object.entries(rawRefs)) {
    if (!value || typeof value !== 'object') continue
    const record = value as Record<string, unknown>
    refs.push({
      key,
      name: typeof record.name === 'string' ? record.name : '',
      role: typeof record.role === 'string' ? record.role : ''
    })
  }
  const text = typeof result.snapshot === 'string' ? result.snapshot : JSON.stringify(result.snapshot ?? '')
  return {
    ok: true,
    url: typeof result.url === 'string' ? result.url : undefined,
    title: typeof result.title === 'string' ? result.title : undefined,
    refs,
    text
  }
}

const WRITING_BLOCK_NAME_RE = /开始写作|start writing|writing block|canvas/i

export function pickTextboxRef(snapshot: SnapshotInfo): { ref: string; key: string; name: string } | null {
  const textboxes = snapshot.refs.filter((item) => item.role === 'textbox' && !WRITING_BLOCK_NAME_RE.test(item.name))
  if (textboxes.length === 0) return null
  const preferred =
    textboxes.find((item) => /询问|ask|message|prompt|chatgpt|输入|发送消息/i.test(item.name)) ??
    (textboxes.length === 1 ? textboxes[0] : null)
  if (!preferred) return null
  const key = preferred.key.replace(/^@/, '')
  return { ref: `@${key}`, key, name: preferred.name }
}

const REMOVE_BUTTON_RE = /^(移除|Remove|Delete|删除)(\s|$)/i

export function hasExistingAttachmentLabels(labels: string[]): boolean {
  return labels.some((label) => REMOVE_BUTTON_RE.test(label.trim()))
}

export function chooseFileInput(inputs: FileInputInfo[]): FileInputInfo | null {
  const candidates = inputs.filter((item) => !item.disabled && item.selector)
  if (candidates.length === 0) return null
  const scored = candidates
    .map((item) => {
      let score = 0
      if (!item.hasAccept || item.accept.trim() === '') score += 10
      if (/文件|附加|file|attach|upload|文档/i.test(item.aria)) score += 6
      if (item.multiple) score += 2
      if (item.id) score += 1
      if (item.hasAccept && /^(image|video)\//i.test(item.accept.trim())) score -= 4
      return { item, score }
    })
    .sort((a, b) => b.score - a.score)
  return scored[0].item
}

const IMAGE_FILE_EXT_RE = /^\.(?:png|jpe?g|gif|webp|bmp|tiff?|avif|heic)$/i
const IMAGE_UPLOAD_EXT_PATTERN = '(?:webp|png|jpe?g|gif|bmp|tiff?|avif|heic)'

export function filenameMatchesLabel(filename: string, label: string): boolean {
  if (!label) return false
  const cleaned = label.replace(/[“”"']/g, '')
  if (cleaned.includes(filename)) return true
  const dot = filename.lastIndexOf('.')
  const base = dot > 0 ? filename.slice(0, dot) : filename
  const ext = dot > 0 ? filename.slice(dot) : ''
  if (!base) return false
  const escapedBase = escapeRegex(base)
  // ChatGPT may append (n) or a timestamp suffix such as (20261216-082517) when a name repeats.
  const renamed = new RegExp(`${escapedBase}\\s*\\(\\d+(?:[-_]\\d+)*\\)${escapeRegex(ext)}`, 'i')
  if (renamed.test(cleaned)) return true
  // ChatGPT converts uploaded image attachments to another image format (observed PNG -> webp).
  if (IMAGE_FILE_EXT_RE.test(ext)) {
    const imagePattern = new RegExp(`${escapedBase}\\s*(?:\\(\\d+(?:[-_]\\d+)*\\))?\\.${IMAGE_UPLOAD_EXT_PATTERN}(?![a-z0-9])`, 'i')
    if (imagePattern.test(cleaned)) return true
  }
  return false
}

function attachmentChipVisible(inspect: PageInspect, filename: string): boolean {
  const labels = [...inspect.attachmentLabels, ...inspect.buttonLabels]
  return labels.some((label) => filenameMatchesLabel(filename, label.trim()))
}

function attachmentUploadReady(inspect: PageInspect, filename: string): boolean {
  return (
    inspect.uploadErrors.length === 0 &&
    !inspect.uploadBusy &&
    inspect.progressbars.length === 0 &&
    attachmentChipVisible(inspect, filename)
  )
}

export function bodyTextPresent(inspect: PageInspect, expected: string): boolean {
  const expectedNorm = normalizeWhitespace(expected)
  if (!expectedNorm) return false
  const combined = normalizeWhitespace(inspect.fields.map((field) => field.text).join('\n'))
  if (!combined) return false
  if (combined.includes(expectedNorm)) return true
  // Rich-text editors may join paragraphs without whitespace; compare compact text as a fallback.
  if (combined.replace(/\s+/g, '').includes(expectedNorm.replace(/\s+/g, ''))) return true
  // Long text may be normalized differently by the editor; check a robust prefix and suffix.
  if (expectedNorm.length > 600) {
    const prefix = expectedNorm.slice(0, 240)
    const suffix = expectedNorm.slice(-160)
    return combined.includes(prefix) && combined.includes(suffix)
  }
  return false
}

export function evaluateComposerContent(inspect: PageInspect): {
  ok: boolean
  uncertain: boolean
  hasDraft: boolean
  hasAttachments: boolean
  reason?: string
} {
  if (!inspect.composerFound || inspect.uncertain || inspect.fields.length === 0) {
    return {
      ok: false,
      uncertain: true,
      hasDraft: false,
      hasAttachments: false,
      reason: inspect.uncertain || (!inspect.composerFound ? 'composer_not_found' : 'composer_input_missing')
    }
  }
  const hasDraft = inspect.fields.some((field) => field.hasText || normalizeWhitespace(field.text).length > 0)
  const hasAttachments =
    inspect.attachmentIndicators.length > 0 ||
    inspect.attachmentLabels.length > 0 ||
    inspect.uploadBusy ||
    inspect.uploadErrors.length > 0 ||
    hasExistingAttachmentLabels(inspect.buttonLabels)
  return { ok: true, uncertain: false, hasDraft, hasAttachments }
}

const KIMI_INSERT_CHUNK_CHARS = 4000
const KIMI_FAST_FILL_MAX_CHARS = 10000

function kimiFastFillExpr(selector: string, lines: string[]): string {
  return `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return JSON.stringify({ ok: false, reason: 'editor_not_found' });
    el.focus();
    const paste = (value) => {
      const dt = new DataTransfer();
      dt.setData('text/plain', value);
      el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
    };
    const newline = () => {
      const init = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, shiftKey: true, bubbles: true, cancelable: true };
      el.dispatchEvent(new KeyboardEvent('keydown', init));
      el.dispatchEvent(new KeyboardEvent('keypress', init));
      el.dispatchEvent(new KeyboardEvent('keyup', init));
    };
    const lines = ${JSON.stringify(lines)};
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].length > 0) paste(lines[i]);
      if (i < lines.length - 1) newline();
    }
    return JSON.stringify({ ok: true, textLen: String(el.innerText || el.textContent || '').length });
  })()`
}

function fileBaseName(filename: string): string {
  const dot = filename.lastIndexOf('.')
  return dot > 0 ? filename.slice(0, dot) : filename
}

function fileExtensionUpper(filename: string): string {
  const dot = filename.lastIndexOf('.')
  return dot > 0 ? filename.slice(dot + 1).toUpperCase() : ''
}

export function platformCardMatches(
  adapter: AiPlatformAdapter,
  card: PlatformCardInfo,
  filename: string
): boolean {
  if (adapter.id === 'kimi') {
    const base = fileBaseName(filename).replace(/\s+/g, ' ').trim().toLowerCase()
    const cardBase = String(card.name || '').replace(/\s+/g, ' ').trim().replace(/\s*\(\d+\)$/, '').toLowerCase()
    const ext = fileExtensionUpper(filename)
    const cardExt = String(card.ext || '').trim().toUpperCase()
    if (cardBase !== base) return false
    return !ext || cardExt === ext
  }
  if (adapter.id === 'gemini') {
    if (filenameMatchesLabel(filename, card.name || '') || filenameMatchesLabel(filename, card.text || '')) return true
    const base = fileBaseName(filename).replace(/\s+/g, ' ').trim().toLowerCase()
    const cardBase = String(card.name || card.text || '').replace(/\s+/g, ' ').trim().replace(/\s*\(\d+\)$/, '').toLowerCase()
    if (base && cardBase && cardBase === base) return true
    const dot = filename.lastIndexOf('.')
    const ext = dot > 0 ? filename.slice(dot) : ''
    if (IMAGE_FILE_EXT_RE.test(ext) && card.ext === 'IMAGE') return true
    return false
  }
  return filenameMatchesLabel(filename, card.name || '') || filenameMatchesLabel(filename, card.text || '')
}

function platformAttachmentReady(
  adapter: AiPlatformAdapter,
  inspect: PageInspect,
  filename: string
): boolean {
  if (adapter.id === 'chatgpt') return attachmentUploadReady(inspect, filename)
  if (inspect.uploadBusy || inspect.uploadErrors.length > 0) return false
  const cards = inspect.cards || []
  return cards.some((card) => card.state === 'ready' && platformCardMatches(adapter, card, filename))
}

function platformAttachmentFailed(
  adapter: AiPlatformAdapter,
  inspect: PageInspect,
  filename: string
): PlatformCardInfo | null {
  if (adapter.id === 'chatgpt') return null
  return (inspect.cards || []).find((card) => card.state === 'failed' && platformCardMatches(adapter, card, filename)) ?? null
}

export function attachmentPrecheck(
  adapter: AiPlatformAdapter,
  attachment: { name: string; size: number }
): string | null {
  const lower = attachment.name.toLowerCase()
  if (lower.endsWith('.zip') && !adapter.supportsZip) {
    return `${adapter.name} 不支持 ZIP 文件`
  }
  if (adapter.maxFileBytes && attachment.size > adapter.maxFileBytes) {
    const mb = Math.round(adapter.maxFileBytes / (1024 * 1024))
    return `${adapter.name} 单文件不能超过 ${mb} MB`
  }
  return null
}

interface FillOutcome {
  ok: boolean
  timedOut?: boolean
  code?: string
  message?: string
  cancelled?: boolean
  wrote?: boolean
}

function cliFailure(run: Awaited<ReturnType<typeof runOrca>>, parsed: ReturnType<typeof parseCliJson>['parsed'], fallback: string): FillOutcome {
  const info = cliErrorInfo(parsed)
  return {
    ok: false,
    ...(run.timedOut ? { timedOut: true } : {}),
    code: run.errorCode ?? info.code ?? (parsed ? 'cli_failed' : 'invalid_json'),
    message: info.message ?? run.errorMessage ?? run.stderr.trim() ?? fallback
  }
}

async function fillComposer(
  adapter: AiPlatformAdapter,
  pageId: string,
  url: string,
  text: string,
  deadline: number,
  composerVariant?: PageInspect['composerVariant'],
  diag?: BackfillDiagnostics,
  isCancelled?: () => boolean
): Promise<FillOutcome> {
  const stdinText = text.endsWith('\n') ? `${text}\n` : text
  const cancelledOutcome = (wrote: boolean): FillOutcome => ({
    ok: false,
    code: 'cancelled',
    cancelled: true,
    wrote,
    message: '操作已取消。'
  })
  if (isCancelled?.()) return cancelledOutcome(false)

  if (adapter.fillMode === 'chatgpt-ref') {
    const snapshot = await snapshotPage(pageId, diag)
    if (isCancelled?.()) return cancelledOutcome(false)
    if (!snapshot.ok) {
      return { ok: false, code: snapshot.code, message: snapshot.message ?? '读取页面失败。' }
    }
    if (snapshot.url !== url) {
      return { ok: false, code: 'target_url_changed', message: '页面 URL 在填写前发生变化，已停止操作。' }
    }
    const textbox = pickTextboxRef(snapshot)
    if (!textbox) {
      return { ok: false, code: 'input_not_found', message: '未能识别 ChatGPT 消息输入框，已停止操作。' }
    }
    if (isCancelled?.()) return cancelledOutcome(false)
    const run = await runOrcaTimed(
      ['fill', '--page', pageId, '--element', textbox.ref, '--value-stdin', '--expect-url', url, '--json'],
      { timeoutMs: 30000, maxOutputChars: 64 * 1024, inputText: stdinText },
      diag
    )
    const parsed = parseCliJson(run.stdout)
    if (!run.ok || parsed.parseError || !parsed.parsed || parsed.parsed.ok === false) {
      const failure = cliFailure(run, parsed.parsed, '回填正文失败。')
      return { ...failure, message: failure.message ?? cliErrorMessage(parsed.parsed, run.stderr.trim() || run.errorMessage || '回填正文失败。') }
    }
    if (isCancelled?.()) return cancelledOutcome(true)
    return { ok: true }
  }

  if (adapter.fillMode === 'fill-selector') {
    const selector = adapter.id === 'doubao' && composerVariant === 'textarea'
      ? '#input-engine-container textarea[data-testid="chat_input_input"]'
      : adapter.composerSelector
    if (isCancelled?.()) return cancelledOutcome(false)
    const run = await runOrcaTimed(
      ['fill', '--page', pageId, '--selector', selector, '--value-stdin', '--expect-url', url, '--json'],
      { timeoutMs: 30000, maxOutputChars: 64 * 1024, inputText: stdinText },
      diag
    )
    const parsed = parseCliJson(run.stdout)
    if (!run.ok || parsed.parseError || !parsed.parsed || parsed.parsed.ok === false) {
      const failure = cliFailure(run, parsed.parsed, '回填正文失败。')
      return { ...failure, message: failure.message ?? cliErrorMessage(parsed.parsed, run.stderr.trim() || run.errorMessage || '回填正文失败。') }
    }
    if (isCancelled?.()) return cancelledOutcome(true)
    return { ok: true }
  }

  // Kimi (Lexical): fill/inserttext collapse newlines into one line.
  // Prefer one in-page paste/newline batch for moderate bodies, verified by readback; fall back to per-line CLI input.
  const body = text.endsWith('\n') ? text.slice(0, -1) : text
  const lines = body.replace(/\r\n?/g, '\n').split('\n')
  if (lines.length === 1) {
    if (isCancelled?.()) return cancelledOutcome(false)
    const run = await runOrcaTimed(
      ['fill', '--page', pageId, '--selector', adapter.composerSelector, '--value-stdin', '--expect-url', url, '--json'],
      { timeoutMs: 30000, maxOutputChars: 64 * 1024, inputText: stdinText },
      diag
    )
    const parsed = parseCliJson(run.stdout)
    if (!run.ok || parsed.parseError || !parsed.parsed || parsed.parsed.ok === false) {
      const failure = cliFailure(run, parsed.parsed, '回填正文失败。')
      return { ...failure, message: failure.message ?? cliErrorMessage(parsed.parsed, run.stderr.trim() || run.errorMessage || '回填正文失败。') }
    }
    if (isCancelled?.()) return cancelledOutcome(true)
    return { ok: true }
  }

  let fastFillFailed = false
  if (body.length <= KIMI_FAST_FILL_MAX_CHARS) {
    if (isCancelled?.()) return cancelledOutcome(false)
    const fastEval = await evalOnPage(pageId, url, kimiFastFillExpr(adapter.composerSelector, lines), diag)
    if (isCancelled?.()) return cancelledOutcome(true)
    if (!fastEval.ok) {
      if (isTargetUrlMismatchCode(fastEval.errorCode)) {
        return { ok: false, code: fastEval.errorCode, message: fastEval.message ?? '页面 URL 已变化。' }
      }
      fastFillFailed = true
    } else {
      const value = fastEval.value && typeof fastEval.value === 'object' ? (fastEval.value as Record<string, unknown>) : {}
      if (value.ok === true) {
        const verify = await inspectTargetPage(adapter, pageId, url, diag)
        if (isCancelled?.()) return cancelledOutcome(true)
        if (verify.ok && bodyTextPresent(verify.inspect, text)) return { ok: true }
      }
      fastFillFailed = true
    }
    if (fastFillFailed) {
      // Remove any partial batch insert before using the conservative per-line path.
      for (const args of [
        ['focus', '--page', pageId, '--selector', adapter.composerSelector, '--expect-url', url, '--json'],
        ['select-all', '--page', pageId, '--selector', adapter.composerSelector, '--expect-url', url, '--json'],
        ['keypress', '--page', pageId, '--key', 'Backspace', '--expect-url', url, '--json']
      ]) {
        if (isCancelled?.()) return cancelledOutcome(true)
        const clearRun = await runOrcaTimed(args, { timeoutMs: 15000, maxOutputChars: 32 * 1024 }, diag)
        if (clearRun.errorCode && isTargetUrlMismatchCode(clearRun.errorCode)) {
          return { ok: false, code: clearRun.errorCode, message: '页面 URL 已变化，停止写入正文。' }
        }
      }
      if (isCancelled?.()) return cancelledOutcome(true)
    }
  }

  if (isCancelled?.()) return cancelledOutcome(false)
  const focusRun = await runOrcaTimed(
    ['focus', '--page', pageId, '--selector', adapter.composerSelector, '--expect-url', url, '--json'],
    { timeoutMs: 15000, maxOutputChars: 32 * 1024 },
    diag
  )
  const focusParsed = parseCliJson(focusRun.stdout)
  if (!focusRun.ok || focusParsed.parseError || !focusParsed.parsed || focusParsed.parsed.ok === false) {
    return cliFailure(focusRun, focusParsed.parsed, '无法聚焦 Kimi 输入框。')
  }
  if (isCancelled?.()) return cancelledOutcome(false)

  let wroteAny = false
  for (let i = 0; i < lines.length; i++) {
    if (isCancelled?.()) return cancelledOutcome(wroteAny)
    if (Date.now() > deadline - 2000) {
      return { ok: false, timedOut: true, code: 'fill_timeout', message: '正文写入超时，内容是否完整未知。' }
    }
    const line = lines[i]
    for (let offset = 0; offset < line.length; offset += KIMI_INSERT_CHUNK_CHARS) {
      if (isCancelled?.()) return cancelledOutcome(wroteAny)
      if (Date.now() > deadline - 2000) {
        return { ok: false, timedOut: true, code: 'fill_timeout', message: '正文写入超时，内容是否完整未知。' }
      }
      const run = await runOrcaTimed(
        ['inserttext', '--page', pageId, '--text', line.slice(offset, offset + KIMI_INSERT_CHUNK_CHARS), '--expect-url', url, '--json'],
        { timeoutMs: 15000, maxOutputChars: 32 * 1024 },
        diag
      )
      const parsed = parseCliJson(run.stdout)
      if (!run.ok || parsed.parseError || !parsed.parsed || parsed.parsed.ok === false) {
        const failure = cliFailure(run, parsed.parsed, '写入 Kimi 正文失败。')
        return { ...failure, message: failure.message ?? '写入 Kimi 正文失败。' }
      }
      wroteAny = true
      if (isCancelled?.()) return cancelledOutcome(true)
    }
    if (i < lines.length - 1) {
      if (isCancelled?.()) return cancelledOutcome(wroteAny)
      const run = await runOrcaTimed(
        ['keypress', '--page', pageId, '--key', 'Shift+Enter', '--expect-url', url, '--json'],
        { timeoutMs: 15000, maxOutputChars: 32 * 1024 },
        diag
      )
      const parsed = parseCliJson(run.stdout)
      if (!run.ok || parsed.parseError || !parsed.parsed || parsed.parsed.ok === false) {
        const failure = cliFailure(run, parsed.parsed, '写入 Kimi 换行失败。')
        return { ...failure, message: failure.message ?? '写入 Kimi 换行失败。' }
      }
      wroteAny = true
      if (isCancelled?.()) return cancelledOutcome(true)
    }
  }
  return { ok: true }
}

async function waitForUploadErrorsClear(
  adapter: AiPlatformAdapter,
  pageId: string,
  url: string,
  baseline: string[],
  diag?: BackfillDiagnostics,
  isCancelled?: () => boolean
): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < 4500) {
    if (isCancelled?.()) return
    const inspected = await inspectTargetPage(adapter, pageId, url, diag)
    if (isCancelled?.()) return
    if (!inspected.ok) return
    const remaining = inspected.inspect.uploadErrors.filter((item) => !baseline.includes(item))
    if (remaining.length === 0) return
    await delay(300)
  }
}

const SEND_READY_TIMEOUT_MS = 15000
const SEND_CONFIRM_TIMEOUT_MS = 25000
const SEND_POLL_INTERVAL_MS = 500

interface SendOutcome {
  status: 'sent' | 'failed' | 'unknown' | 'not_attempted' | 'cancelled'
  message: string
  interrupted?: boolean
  sendStatus?: 'not_attempted' | 'unknown' | 'failed' | 'sent'
  finalUrl?: string
}

function sendConfirmExpr(adapter: AiPlatformAdapter, rawText: string, baselineHashes: string[]): string {
  const base = adapter.inspectMode === 'chatgpt' ? PAGE_INSPECT_EXPR : platformInspectExpr(adapter)
  return `(() => {
    const data = JSON.parse(${base});
    const baseline = ${JSON.stringify(baselineHashes)};
    const norm = (value) => String(value || '').replace(/[\\u200B-\\u200D\\u2060\\uFEFF\\u00AD]/g, '').replace(/\\u00A0/g, ' ').replace(/\\s+/g, ' ').trim();
    ${userMessageCollectorSnippet(USER_MESSAGE_SELECTORS[adapter.id])}
    const canonical = (value) => String(value || '').normalize('NFKC').toLowerCase().replace(/[^\\p{L}\\p{N}]+/gu, '');
    const raw = canonical(${JSON.stringify(rawText)});
    const segments = [];
    if (raw) {
      if (raw.length <= 200) segments.push(raw);
      else {
        segments.push(raw.slice(0, 80));
        const midStart = Math.floor(raw.length / 2) - 40;
        if (midStart > 80 && midStart + 80 < raw.length - 80) segments.push(raw.slice(midStart, midStart + 80));
        segments.push(raw.slice(-80));
      }
    }
    const currentTexts = collectUserMessages();
    const currentHashes = currentTexts.map(hashUserText);
    const remaining = [...baseline];
    const newTexts = [];
    for (let i = 0; i < currentTexts.length; i++) {
      const idx = remaining.indexOf(currentHashes[i]);
      if (idx >= 0) remaining.splice(idx, 1);
      else newTexts.push(currentTexts[i]);
    }
    let level = 'none';
    for (const messageText of newTexts) {
      const c = canonical(messageText);
      if (segments.length && segments.every((seg) => c.includes(seg))) { level = 'full'; break; }
      if (level === 'none' && segments.length > 0 && segments[0].length >= 24 && c.includes(segments[0])) {
        const truncatedHint = /展开|收起|显示更多|show more|read more|全文/i.test(messageText) || c.length < Math.floor(raw.length * 0.85);
        if (segments.length === 1 || truncatedHint) level = 'prefix';
      }
    }
    data.url = location.href;
    data.userMessageHashes = currentHashes;
    data.newUserMessageMatched = level !== 'none';
    data.newUserMessageMatchLevel = level;
    data.newUserMessageCount = newTexts.length;
    return JSON.stringify(data);
  })()`
}

async function inspectAfterSend(
  adapter: AiPlatformAdapter,
  pageId: string,
  rawText: string,
  baselineHashes: string[],
  diag?: BackfillDiagnostics
): Promise<{ ok: true; inspect: PageInspect } | { ok: false; code: string; message: string }> {
  const inner = sendConfirmExpr(adapter, rawText, baselineHashes)
  const waitExpr = `(async () => {
    const deadline = Date.now() + 1200;
    let stableSince = 0;
    while (true) {
      const data = JSON.parse(${inner});
      const hasDraft = (data.fields || []).some((field) => field.hasText === true || String(field.text || '').trim().length > 0);
      const attachmentsPresent = Boolean(data.uploadBusy) || (data.attachmentIndicators || []).length > 0 || (Array.isArray(data.cards) && data.cards.length > 0);
      const candidate = Boolean(data.composerFound) && !hasDraft && !attachmentsPresent && data.newUserMessageMatched === true && (data.uploadErrors || []).length === 0;
      if (candidate) {
        if (!stableSince) stableSince = Date.now();
        if (Date.now() - stableSince >= 300) return JSON.stringify({ ...data, waitStatus: 'candidate' });
      } else {
        stableSince = 0;
      }
      if (Date.now() >= deadline) return JSON.stringify({ ...data, waitStatus: 'timeout' });
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  })()`
  const evalResult = await evalOnPageRaw(pageId, waitExpr, diag)
  if (!evalResult.ok) {
    return {
      ok: false,
      code: evalResult.errorCode ?? 'eval_failed',
      message: evalResult.message ?? '无法读取页面状态。'
    }
  }
  const raw = evalResult.value
  if (!raw || typeof raw !== 'object') {
    return { ok: false, code: 'inspect_failed', message: '页面检查结果格式无效。' }
  }
  return { ok: true, inspect: parseInspectRecord(raw as Record<string, unknown>) }
}

async function performSend(
  orca: OrcaWorkerApi,
  adapter: AiPlatformAdapter,
  targetInfo: AiUrlTarget,
  target: { browserPageId: string; url: string },
  workspaceId: string,
  baselineSwitchSeq: number,
  mapping: ResolvedWorkspaceMapping,
  text: string,
  validAttachments: SelectedAttachment[],
  diag: BackfillDiagnostics,
  isCancelled: () => boolean,
  reportPhase: (phase: string) => void,
  scopeMode: 'active_ui' | 'bound_worktree' = 'active_ui'
): Promise<SendOutcome> {
  reportPhase('send-ready')
  const recordReady = (startedAt: number) => {
    diag.sendReadyWaitMs = Math.round(performance.now() - startedAt)
  }
  const readyStarted = performance.now()
  const recordCli = (durationMs: number) => {
    diag.cliCalls += 1
    diag.cliTotalMs += durationMs
  }
  const cancelledBeforeSend = (): SendOutcome => {
    recordReady(readyStarted)
    return { status: 'cancelled', sendStatus: 'not_attempted', message: '已取消，未发送。' }
  }
  if (isCancelled()) return cancelledBeforeSend()
  const stableBefore = await workspaceStable(orca, workspaceId, baselineSwitchSeq, scopeMode)
  if (isCancelled()) return cancelledBeforeSend()
  if (!stableBefore.ok) {
    recordReady(readyStarted)
    return {
      status: 'not_attempted',
      interrupted: true,
      message: stableBefore.message ?? '工作区已切换，未执行发送。'
    }
  }
  const tabsResult = await listCliTabs(mapping, recordCli)
  if (isCancelled()) return cancelledBeforeSend()
  if (!tabsResult.ok) {
    recordReady(readyStarted)
    return { status: 'not_attempted', message: tabsResult.error ?? '发送前无法读取当前工作区标签页，未执行发送。' }
  }
  const tab = tabsResult.tabs.find((item) => item.browserPageId === target.browserPageId)
  if (!tab || tab.url !== target.url) {
    recordReady(readyStarted)
    return { status: 'not_attempted', interrupted: true, message: '发送前目标对话已变化，未执行发送。' }
  }
  let sendButtonSelector = ''
  let baselineHashes: string[] = []
  let readyReason = '发送前页面状态未就绪，未执行发送。'
  while (performance.now() - readyStarted < SEND_READY_TIMEOUT_MS) {
    if (isCancelled()) return cancelledBeforeSend()
    const stableReady = await workspaceStable(orca, workspaceId, baselineSwitchSeq, scopeMode)
    if (isCancelled()) return cancelledBeforeSend()
    if (!stableReady.ok) {
      return {
        status: 'not_attempted',
        interrupted: true,
        message: stableReady.message ?? '工作区已切换，未执行发送。'
      }
    }
    const preInspect = await inspectTargetPage(adapter, target.browserPageId, target.url, diag)
    if (isCancelled()) return cancelledBeforeSend()
    if (!preInspect.ok) {
      if (isTargetUrlMismatchCode(preInspect.code)) {
        recordReady(readyStarted)
        return {
          status: 'not_attempted',
          interrupted: true,
          message: preInspect.message ?? '发送前目标页面已变化，未执行发送。'
        }
      }
      readyReason = preInspect.message ?? '发送前无法检查目标页面，未执行发送。'
      await delay(SEND_POLL_INTERVAL_MS)
      continue
    }
    const preState = evaluateComposerContent(preInspect.inspect)
    if (!preState.ok || !preState.hasDraft || !bodyTextPresent(preInspect.inspect, text)) {
      readyReason = '发送前正文校验失败或正文已变化，未执行发送。'
      await delay(SEND_POLL_INTERVAL_MS)
      continue
    }
    if (validAttachments.length > 0) {
      const allReady = validAttachments.every((attachment) =>
        adapter.id === 'chatgpt'
          ? attachmentUploadReady(preInspect.inspect, attachment.name)
          : platformAttachmentReady(adapter, preInspect.inspect, attachment.name)
      )
      if (!allReady) {
        readyReason = '发送前附件状态异常，未执行发送。'
        await delay(SEND_POLL_INTERVAL_MS)
        continue
      }
    }
    if (!preInspect.inspect.sendButtonEnabled || !preInspect.inspect.sendButtonSelector) {
      readyReason = preInspect.inspect.sendButtonReason ?? '发送按钮不可用，未执行发送。'
      await delay(SEND_POLL_INTERVAL_MS)
      continue
    }
    sendButtonSelector = preInspect.inspect.sendButtonSelector
    baselineHashes = [...(preInspect.inspect.userMessageHashes || [])]
    break
  }
  if (!sendButtonSelector) {
    recordReady(readyStarted)
    return { status: 'not_attempted', message: readyReason }
  }
  if (isCancelled()) return cancelledBeforeSend()
  recordReady(readyStarted)

  const actionStarted = performance.now()
  reportPhase('send-action')
  const clickRun = await runOrcaTimed(
    [
      'click',
      '--page',
      target.browserPageId,
      '--selector',
      sendButtonSelector,
      '--expect-url',
      target.url,
      '--json'
    ],
    { timeoutMs: 30000, maxOutputChars: 64 * 1024 },
    diag
  )
  diag.sendActionMs = Math.round(performance.now() - actionStarted)
  const clickParsed = parseCliJson(clickRun.stdout)
  const clickFailed = !clickRun.ok || clickParsed.parseError || !clickParsed.parsed || clickParsed.parsed.ok === false
  if (clickFailed) {
    if (isCancelled()) {
      return {
        status: 'cancelled',
        sendStatus: clickRun.timedOut ? 'unknown' : 'failed',
        message: '发送操作已执行，取消后未确认发送结果。'
      }
    }
    if (clickRun.timedOut) {
      return { status: 'unknown', message: '发送点击命令超时，发送状态未知；未自动重试。' }
    }
    const info = cliErrorInfo(clickParsed.parsed)
    const code = clickRun.errorCode ?? info.code ?? 'send_click_failed'
    return {
      status: 'failed',
      ...(isTargetUrlMismatchCode(code) ? { interrupted: true } : {}),
      message: `发送点击失败：${info.message ?? clickRun.errorMessage ?? clickRun.stderr.trim() ?? '未知错误'}`
    }
  }
  if (isCancelled()) {
    return {
      status: 'cancelled',
      sendStatus: 'unknown',
      message: '已触发发送，取消后未确认发送结果。'
    }
  }

  const confirmStarted = performance.now()
  reportPhase('send-confirm')
  const recordConfirm = () => {
    diag.sendConfirmMs = Math.round(performance.now() - confirmStarted)
  }
  const started = Date.now()
  let lastReason = ''
  while (Date.now() - started < SEND_CONFIRM_TIMEOUT_MS) {
    if (isCancelled()) {
      recordConfirm()
      return {
        status: 'cancelled',
        sendStatus: 'unknown',
        message: '已触发发送，取消后未确认发送结果。'
      }
    }
    const stablePoll = await workspaceStable(orca, workspaceId, baselineSwitchSeq, scopeMode)
    if (!stablePoll.ok) {
      recordConfirm()
      return {
        status: 'unknown',
        interrupted: true,
        message: stablePoll.message ?? '发送后工作区已切换，发送结果未知。'
      }
    }
    const inspected = await inspectAfterSend(adapter, target.browserPageId, text, baselineHashes, diag)
    if (inspected.ok) {
      const inspect = inspected.inspect
      const currentUrl = inspect.pageUrl ?? ''
      const currentInfo = parseAiTargetUrl(currentUrl)
      let urlOk = false
      if (currentInfo && currentInfo.platform === adapter.id) {
        if (targetInfo.kind === 'conversation') {
          urlOk = currentInfo.kind === 'conversation' && currentInfo.conversationId === targetInfo.conversationId
        } else {
          urlOk = currentInfo.kind === 'conversation' || (currentInfo.kind === 'blank' && currentUrl === target.url)
        }
      }
      const composer = evaluateComposerContent(inspect)
      const cleared = composer.ok && !composer.hasDraft && !composer.hasAttachments && !inspect.uploadBusy
      const noErrors = inspect.uploadErrors.length === 0
      if (urlOk && cleared && inspect.newUserMessageMatched === true && noErrors) {
        recordConfirm()
        return { status: 'sent', message: '发送成功。', ...(currentUrl ? { finalUrl: currentUrl } : {}) }
      }
      if (isCancelled()) {
        recordConfirm()
        return {
          status: 'cancelled',
          sendStatus: 'unknown',
          message: '已触发发送，取消后未确认发送结果。'
        }
      }
      lastReason = !urlOk
        ? '页面 URL 尚未确认'
        : !cleared
          ? '输入区域尚未清空'
          : inspect.newUserMessageMatched !== true
            ? (inspect.newUserMessageCount && inspect.newUserMessageCount > 0 ? '新增用户消息内容与正文不一致' : '未检测到新增用户消息')
            : '页面仍有错误提示'
    }
  }
  recordConfirm()
  return {
    status: 'unknown',
    message: `等待发送结果确认超时（${lastReason || '页面未返回可确认状态'}），发送状态未知；未自动重试。`
  }
}

interface StabilityCheck {
  ok: boolean
  code?: string
  message?: string
}

async function workspaceStable(
  orca: OrcaWorkerApi,
  workspaceId: string,
  baselineSwitchSeq: number,
  scopeMode: 'active_ui' | 'bound_worktree' = 'active_ui'
): Promise<StabilityCheck> {
  if (scopeMode === 'bound_worktree') return { ok: true }
  if (workspaceSwitchSeq() !== baselineSwitchSeq) {
    return { ok: false, code: 'workspace_switched', message: '检测到工作区切换事件，已停止尚未开始的后续步骤。' }
  }
  const active = await checkActiveWorkspace(orca, workspaceId)
  if (!active.ok) {
    return { ok: false, code: active.code ?? 'workspace_context_mismatch', message: active.message ?? '当前工作区上下文与请求不一致。' }
  }
  return { ok: true }
}

function isTargetUrlMismatchCode(code: string | undefined): boolean {
  return code === 'browser_expected_url_mismatch' || code === 'target_url_changed'
}

export async function backfillToAi(
  orca: OrcaWorkerApi,
  input:
    | {
        workspaceId?: unknown
        target?: unknown
        text?: unknown
        attachments?: unknown
        send?: unknown
        operationId?: unknown
        persistInstance?: unknown
        lockOwnerToken?: unknown
        scopeMode?: unknown
      }
    | undefined,
  control?: BackfillControl
): Promise<BackfillResult> {
  const startedAt = Date.now()
  const phaseStart = performance.now()
  const deadline = startedAt + BACKFILL_DEADLINE_MS
  const isCancelled = () => control?.isCancelled() === true
  const reportProgress = (current: number, total: number) => control?.reportProgress(current, total)
  const reportPhase = (phase: string) => control?.reportPhase(phase)
  reportPhase('preflight')
  const diagnostics: BackfillDiagnostics = {
    workspaceTargetValidationMs: 0,
    inputInspectionMs: 0,
    bodyFillMs: 0,
    attachmentTotalMs: 0,
    attachments: [],
    sendReadyWaitMs: 0,
    sendActionMs: 0,
    sendConfirmMs: 0,
    totalMs: 0,
    cliCalls: 0,
    cliTotalMs: 0,
    notes: []
  }
  const recordCli = (durationMs: number) => {
    diagnostics.cliCalls += 1
    diagnostics.cliTotalMs += durationMs
  }
  const workspaceId = typeof input?.workspaceId === 'string' ? input.workspaceId.trim() : ''
  const sendRequested = input?.send === true
  const persistInstance = input?.persistInstance !== false
  const scopeMode: 'active_ui' | 'bound_worktree' = input?.scopeMode === 'bound_worktree' ? 'bound_worktree' : 'active_ui'
  const lockOwnerToken = typeof input?.lockOwnerToken === 'string' && input.lockOwnerToken.trim() ? input.lockOwnerToken.trim() : undefined
  const targetRaw = input?.target && typeof input.target === 'object' ? (input.target as Record<string, unknown>) : {}
  const target = {
    browserPageId: typeof targetRaw.browserPageId === 'string' ? targetRaw.browserPageId.trim() : '',
    url: typeof targetRaw.url === 'string' ? targetRaw.url.trim() : ''
  }
  const text = typeof input?.text === 'string' ? input.text : ''
  const rawAttachments = Array.isArray(input?.attachments) ? (input.attachments as SelectedAttachment[]) : []
  const existingInstance = workspaceId && persistInstance ? await loadStoredInstance(orca, workspaceId) : null
  let acquiredLockToken: string | null = null
  const targetUrlInfo = target.url ? parseAiTargetUrl(target.url) : null
  const adapter = targetUrlInfo ? AI_PLATFORMS[targetUrlInfo.platform] : null
  const platformName = adapter?.name ?? 'AI'

  const attachmentResults: BackfillAttachmentResult[] = rawAttachments.map((item) => ({
    path: typeof item?.path === 'string' ? item.path : '',
    name: typeof item?.name === 'string' ? item.name : '',
    size: typeof item?.size === 'number' ? item.size : 0,
    status: 'not_attempted'
  }))

  const finish = async (
    result: Omit<BackfillResult, 'ok' | 'workspaceId' | 'target' | 'body' | 'attachments' | 'interrupted' | 'instance' | 'durationMs'> & {
      body: BackfillResult['body']
      interrupted?: boolean
      attachments?: BackfillAttachmentResult[]
    }
  ): Promise<BackfillResult> => {
    diagnostics.totalMs = Math.round(performance.now() - phaseStart)
    diagnostics.workspaceTargetValidationMs = Math.round(diagnostics.workspaceTargetValidationMs)
    diagnostics.inputInspectionMs = Math.round(diagnostics.inputInspectionMs)
    diagnostics.bodyFillMs = Math.round(diagnostics.bodyFillMs)
    diagnostics.attachmentTotalMs = Math.round(diagnostics.attachmentTotalMs)
    diagnostics.sendReadyWaitMs = Math.round(diagnostics.sendReadyWaitMs)
    diagnostics.sendActionMs = Math.round(diagnostics.sendActionMs)
    diagnostics.sendConfirmMs = Math.round(diagnostics.sendConfirmMs)
    diagnostics.cliTotalMs = Math.round(diagnostics.cliTotalMs)
    const finalAttachments = result.attachments ?? attachmentResults
    const record: BackfillRecord = {
      completedAt: Date.now(),
      status: result.status,
      bodyStatus: result.body.status,
      bodyVerified: result.body.verified,
      attachments: finalAttachments.map((item) => ({
        path: item.path,
        name: item.name,
        size: item.size,
        status: item.status,
        ...(item.message ? { message: item.message } : {})
      })),
      interrupted: result.interrupted === true,
      message: result.message,
      diagnostics
    }
    let updated = existingInstance
    if (workspaceId && persistInstance) {
      try {
        updated = await saveInstancePatch(orca, workspaceId, { lastBackfill: record })
      } catch {
        updated = existingInstance
      }
    }
    if (acquiredLockToken) {
      releaseSessionLock(acquiredLockToken)
      acquiredLockToken = null
    }
    const sendResult: BackfillSendResult | undefined =
      result.send ?? (sendRequested ? { status: 'not_attempted', message: '回填未全部成功，未执行发送。' } : undefined)
    return jsonSafe({
      workspaceId,
      status: result.status,
      target: { browserPageId: target.browserPageId, url: target.url },
      body: result.body,
      attachments: finalAttachments,
      ...(sendResult ? { send: sendResult } : {}),
      interrupted: result.interrupted === true,
      ...(result.interruptedReason ? { interruptedReason: result.interruptedReason } : {}),
      ...(result.existingContent ? { existingContent: result.existingContent } : {}),
      ...(result.errorCode ? { errorCode: result.errorCode } : {}),
      message: result.message,
      diagnostics,
      ok: result.status === 'success',
      instance: updated,
      durationMs: Date.now() - startedAt
    })
  }

  const cancelledSummary = (
    bodyStatus: BackfillResult['body']['status'],
    bodyVerified: boolean,
    uploaded: number,
    total: number,
    sendStatus: BackfillSendResult['status']
  ): string => {
    const bodyPart =
      bodyStatus === 'filled' && bodyVerified
        ? '正文已回填'
        : bodyStatus === 'unknown'
          ? '正文写入状态未知'
          : bodyStatus === 'failed'
            ? '正文回填失败'
            : '正文未回填'
    const attachmentPart = total > 0 ? `，附件 ${uploaded}/${total} 上传成功` : ''
    let sendPart = '，未发送'
    if (sendStatus === 'unknown') sendPart = '；已触发发送，发送结果未知'
    else if (sendStatus === 'failed') sendPart = '；发送未成功'
    else if (sendStatus === 'sent') sendPart = '；发送成功'
    return `已取消：${bodyPart}${attachmentPart}${sendPart}。当前内容已保留。`
  }

  const finishCancelled = async (params: {
    bodyStatus: BackfillResult['body']['status']
    bodyVerified?: boolean
    total: number
    uploaded?: number
    sendStatus?: BackfillSendResult['status']
    sendMessage?: string
  }): Promise<BackfillResult> => {
    const uploaded = params.uploaded ?? attachmentResults.filter((item) => item.status === 'uploaded').length
    const sendStatus = params.sendStatus ?? 'not_attempted'
    const message = cancelledSummary(params.bodyStatus, params.bodyVerified === true, uploaded, params.total, sendStatus)
    if (sendRequested) diagnostics.notes?.push(`取消详情：${params.sendMessage ?? message}`)
    return finish({
      status: 'cancelled',
      body: { status: params.bodyStatus, verified: params.bodyVerified === true },
      attachments: attachmentResults,
      ...(sendRequested
        ? {
            send: {
              status: sendStatus,
              message: params.sendMessage ?? (sendStatus === 'unknown' ? '已触发发送，取消后未确认发送结果。' : '已取消，未发送。')
            }
          }
        : {}),
      interrupted: false,
      message
    })
  }

  if (!workspaceId) {
    return finish({ status: 'failed', body: { status: 'not_attempted', verified: false }, errorCode: 'invalid_params', message: 'workspaceId 不能为空。' })
  }
  if (!target.browserPageId || !target.url) {
    return finish({ status: 'failed', body: { status: 'not_attempted', verified: false }, errorCode: 'invalid_params', message: '未绑定有效的 AI 页面目标（browserPageId 与完整 URL）。' })
  }
  if (!adapter || !targetUrlInfo) {
    return finish({ status: 'blocked', body: { status: 'not_attempted', verified: false }, errorCode: 'invalid_target', message: '目标页面不是受支持的 AI 聊天页面，拒绝操作。' })
  }
  if (text.trim().length === 0) {
    return finish({ status: 'failed', body: { status: 'not_attempted', verified: false }, errorCode: 'invalid_params', message: '交接正文不能为空。' })
  }
  if (text.length > MAX_TEXT_CHARS) {
    return finish({ status: 'failed', body: { status: 'not_attempted', verified: false }, errorCode: 'text_too_long', message: `交接正文超过 ${MAX_TEXT_CHARS} 字符上限，未回填。` })
  }
  if (isCancelled()) {
    return finishCancelled({ bodyStatus: 'not_attempted', total: rawAttachments.length })
  }

  if (scopeMode === 'active_ui') {
    const active = await checkActiveWorkspace(orca, workspaceId)
    if (isCancelled()) {
      return finishCancelled({ bodyStatus: 'not_attempted', total: rawAttachments.length })
    }
    if (!active.ok) {
      return finish({ status: 'blocked', body: { status: 'not_attempted', verified: false }, errorCode: active.code ?? 'workspace_context_mismatch', message: active.message ?? '工作区上下文不一致。' })
    }
  }
  const mapped = await resolveWorkspaceMapping(orca, workspaceId, recordCli)
  if (!mapped.ok) {
    return finish({ status: 'failed', body: { status: 'not_attempted', verified: false }, errorCode: mapped.code, message: mapped.message })
  }
  const tabsResult = await listCliTabs(mapped.value, recordCli)
  if (!tabsResult.ok) {
    return finish({ status: 'failed', body: { status: 'not_attempted', verified: false }, errorCode: 'tab_list_failed', message: tabsResult.error ?? '无法获取当前工作区标签页。' })
  }
  const targetTab = tabsResult.tabs.find((tab) => tab.browserPageId === target.browserPageId)
  if (!targetTab) {
    return finish({ status: 'failed', body: { status: 'not_attempted', verified: false }, errorCode: 'target_invalid', message: `目标 ${platformName} 标签页不在当前工作区可用标签页中（可能已关闭或不属于当前工作区），已停止操作。` })
  }
  if (targetTab.url !== target.url) {
    return finish({ status: 'failed', body: { status: 'not_attempted', verified: false }, errorCode: 'target_url_changed', message: '目标页面 URL 已变化，已停止操作；请重新确认 AI 对话目标。' })
  }
  const lock = acquireSessionLock({
    owner: lockOwnerToken ? 'awp' : 'workbench',
    pageId: target.browserPageId,
    url: target.url,
    ...(lockOwnerToken ? { existingToken: lockOwnerToken } : {})
  })
  if (!lock.ok) {
    return finish({
      status: 'blocked',
      body: { status: 'not_attempted', verified: false },
      errorCode: lock.reason === 'lease_expired' ? 'lock_lease_expired' : 'session_busy',
      message:
        lock.reason === 'lease_expired'
          ? '原任务的会话锁租约已到期，已拒绝继续回填或发送，避免与新任务冲突。'
          : '目标会话正在执行另一项任务，请等待其完成后再发送。'
    })
  }
  if (!lock.reused) acquiredLockToken = lock.handle.token

  const attachmentsValidation = await validateAttachmentsForUpload(orca, workspaceId, rawAttachments)
  if (!attachmentsValidation.ok) {
    return finish({
      status: 'blocked',
      body: { status: 'not_attempted', verified: false },
      errorCode: attachmentsValidation.code,
      message: `附件校验失败，未执行回填：${attachmentsValidation.message}`
    })
  }
  for (const attachment of attachmentsValidation.attachments) {
    if (attachment.realPath.includes(',')) {
      return finish({
        status: 'blocked',
        body: { status: 'not_attempted', verified: false },
        errorCode: 'unsupported_path_character',
        message: `附件路径包含逗号，Orca upload --files 使用逗号分隔，暂不支持：${attachment.name}`
      })
    }
  }
  diagnostics.workspaceTargetValidationMs = performance.now() - phaseStart
  const validAttachments = attachmentsValidation.attachments
  for (let i = 0; i < validAttachments.length; i++) {
    attachmentResults[i] = {
      path: validAttachments[i].path,
      name: validAttachments[i].name,
      size: validAttachments[i].size,
      status: 'not_attempted'
    }
  }
  attachmentResults.splice(validAttachments.length)
  if (isCancelled()) {
    return finishCancelled({ bodyStatus: 'not_attempted', total: validAttachments.length })
  }

  const baselineSwitchSeq = workspaceSwitchSeq()
  const stableBeforePreflight = await workspaceStable(orca, workspaceId, baselineSwitchSeq, scopeMode)
  if (isCancelled()) {
    return finishCancelled({ bodyStatus: 'not_attempted', total: validAttachments.length })
  }
  if (!stableBeforePreflight.ok) {
    return finish({
      status: 'blocked',
      body: { status: 'not_attempted', verified: false },
      errorCode: stableBeforePreflight.code,
      message: stableBeforePreflight.message ?? '工作区上下文发生变化。'
    })
  }

  reportPhase('inspect')
  const inspectionStarted = performance.now()
  const inspectBefore = await inspectTargetPage(adapter, target.browserPageId, target.url, diagnostics)
  if (isCancelled()) {
    diagnostics.inputInspectionMs = performance.now() - inspectionStarted
    return finishCancelled({ bodyStatus: 'not_attempted', total: validAttachments.length })
  }
  if (!inspectBefore.ok) {
    const code = inspectBefore.code
    return finish({
      status: 'failed',
      body: { status: 'not_attempted', verified: false },
      errorCode: isTargetUrlMismatchCode(code) ? 'target_invalid' : code,
      message: inspectBefore.message
    })
  }
  const composerState = evaluateComposerContent(inspectBefore.inspect)
  if (!composerState.ok) {
    return finish({
      status: 'blocked',
      body: { status: 'not_attempted', verified: false },
      errorCode: 'input_state_uncertain',
      message: `无法确认 ${platformName} 输入框状态，已停止回填；请等待页面加载完成后重试。`
    })
  }
  const { hasDraft, hasAttachments } = composerState
  if (hasDraft || hasAttachments) {
    const parts: string[] = []
    if (hasDraft) parts.push('输入框已有草稿')
    if (hasAttachments) parts.push('输入区域已有附件')
    const existingMessage = `${parts.join('，')}。为避免覆盖或清除用户已有内容，已停止回填；请先在 ${platformName} 页面手动处理。`
    return finish({
      status: 'blocked',
      body: { status: 'not_attempted', verified: false },
      existingContent: { hasDraft, hasAttachments, message: existingMessage },
      errorCode: 'existing_content',
      message: existingMessage
    })
  }

  diagnostics.inputInspectionMs = performance.now() - inspectionStarted
  if (isCancelled()) {
    return finishCancelled({ bodyStatus: 'not_attempted', total: validAttachments.length })
  }
  const bodyFillStarted = performance.now()
  reportPhase('body')
  const stableBeforeFill = await workspaceStable(orca, workspaceId, baselineSwitchSeq, scopeMode)
  if (isCancelled()) {
    return finishCancelled({ bodyStatus: 'not_attempted', total: validAttachments.length })
  }
  if (!stableBeforeFill.ok) {
    return finish({
      status: 'interrupted',
      interrupted: true,
      interruptedReason: stableBeforeFill.code,
      body: { status: 'not_attempted', verified: false },
      errorCode: stableBeforeFill.code,
      message: stableBeforeFill.message ?? '工作区已切换，未开始回填。'
    })
  }
  const fillOutcome = await fillComposer(adapter, target.browserPageId, target.url, text, deadline, inspectBefore.inspect.composerVariant, diagnostics, isCancelled)
  if (fillOutcome.cancelled) {
    let bodyStatus: BackfillResult['body']['status'] = 'not_attempted'
    let bodyVerified = false
    if (fillOutcome.wrote) {
      bodyStatus = 'unknown'
      const verifyAfterCancel = await inspectTargetPage(adapter, target.browserPageId, target.url, diagnostics)
      if (verifyAfterCancel.ok && bodyTextPresent(verifyAfterCancel.inspect, text)) {
        bodyStatus = 'filled'
        bodyVerified = true
      }
    }
    diagnostics.bodyFillMs = performance.now() - bodyFillStarted
    return finishCancelled({ bodyStatus, bodyVerified, total: validAttachments.length })
  }
  if (!fillOutcome.ok) {
    const timedOut = fillOutcome.timedOut === true
    const code = fillOutcome.code ?? 'fill_failed'
    return finish({
      status: 'failed',
      body: {
        status: timedOut ? 'unknown' : 'failed',
        verified: false,
        message: timedOut ? '回填正文命令超时，正文是否写入未知；未继续上传附件。' : fillOutcome.message ?? '回填正文失败。'
      },
      errorCode: isTargetUrlMismatchCode(code) ? 'target_url_changed' : code,
      message: timedOut ? '回填正文命令超时，未继续上传附件，请检查页面状态。' : `回填正文失败：${fillOutcome.message ?? '未知错误'}`
    })
  }

  const inspectAfterFill = await inspectTargetPage(adapter, target.browserPageId, target.url, diagnostics)
  if (!inspectAfterFill.ok) {
    return finish({
      status: 'failed',
      body: { status: 'unknown', verified: false, message: '正文填充命令已返回成功，但无法验证输入框内容。' },
      errorCode: isTargetUrlMismatchCode(inspectAfterFill.code) ? 'target_url_changed' : inspectAfterFill.code,
      message: `正文填充后验证失败：${inspectAfterFill.message}`
    })
  }
  if (!bodyTextPresent(inspectAfterFill.inspect, text)) {
    return finish({
      status: 'failed',
      body: { status: 'unknown', verified: false, message: `正文未能在 ${platformName} 输入框中确认出现。` },
      errorCode: 'body_verification_failed',
      message: `正文填充命令返回成功，但检查输入区域未能确认正文出现；已停止上传附件。`
    })
  }

  diagnostics.bodyFillMs = performance.now() - bodyFillStarted
  const bodyInfo = { status: 'filled' as const, verified: true }
  if (isCancelled()) {
    return finishCancelled({ bodyStatus: 'filled', bodyVerified: true, total: validAttachments.length })
  }
  reportPhase('attachments')
  reportProgress(0, validAttachments.length)
  if (validAttachments.length === 0 && !sendRequested) {
    return finish({
      status: 'success',
      body: bodyInfo,
      message: `回填成功：已在 ${platformName} 填入正文，未发送。`
    })
  }

  let interrupted = false
  let interruptedReason: string | undefined
  let stopRemaining = false
  let cancelled = false
  let currentInspect: PageInspect | null = inspectAfterFill.inspect
  const attachmentPhaseStart = performance.now()
  const attachmentTimings: Array<{ uploadMs: number; confirmMs: number; totalMs: number }> = []
  for (let i = 0; i < validAttachments.length; i++) {
    const attachment = validAttachments[i]
    if (isCancelled()) {
      cancelled = true
      break
    }
    const itemStart = performance.now()
    let uploadMs = 0
    let confirmStart = 0
    try {
    if (stopRemaining) {
      attachmentResults[i] = { path: attachment.path, name: attachment.name, size: attachment.size, status: 'not_attempted' }
      continue
    }
    if (Date.now() > deadline - 2000) {
      attachmentResults[i] = { path: attachment.path, name: attachment.name, size: attachment.size, status: 'not_attempted' }
      stopRemaining = true
      interrupted = true
      interruptedReason = 'timeout_budget'
      continue
    }
    const stable = await workspaceStable(orca, workspaceId, baselineSwitchSeq, scopeMode)
    if (isCancelled()) {
      cancelled = true
      break
    }
    if (!stable.ok) {
      attachmentResults[i] = {
        path: attachment.path,
        name: attachment.name,
        size: attachment.size,
        status: 'not_attempted',
        message: '工作区切换/上下文变化，未开始上传'
      }
      stopRemaining = true
      interrupted = true
      interruptedReason = stable.code
      continue
    }

    const precheckReason = attachmentPrecheck(adapter, attachment)
    if (precheckReason) {
      attachmentResults[i] = { path: attachment.path, name: attachment.name, size: attachment.size, status: 'failed', message: precheckReason }
      continue
    }

    const inspectForUpload = currentInspect
      ? { ok: true as const, inspect: currentInspect }
      : await inspectTargetPage(adapter, target.browserPageId, target.url, diagnostics)
    if (isCancelled()) {
      cancelled = true
      break
    }
    if (!inspectForUpload.ok) {
      attachmentResults[i] = {
        path: attachment.path,
        name: attachment.name,
        size: attachment.size,
        status: inspectForUpload.code && isTargetUrlMismatchCode(inspectForUpload.code) ? 'failed' : 'unknown',
        message: inspectForUpload.message
      }
      stopRemaining = true
      if (isTargetUrlMismatchCode(inspectForUpload.code)) {
        interrupted = true
        interruptedReason = 'target_url_changed'
      }
      continue
    }

    let inputSelector: string | null = null
    if (adapter.inspectMode === 'chatgpt') {
      const fileInput = chooseFileInput(inspectForUpload.inspect.fileInputs)
      if (!fileInput) {
        attachmentResults[i] = {
          path: attachment.path,
          name: attachment.name,
          size: attachment.size,
          status: 'failed',
          message: '未找到文件上传输入框'
        }
        stopRemaining = true
        continue
      }
      inputSelector = fileInput.selector
    } else {
      const count = inspectForUpload.inspect.fileInputCount
      if (count !== 1) {
        attachmentResults[i] = {
          path: attachment.path,
          name: attachment.name,
          size: attachment.size,
          status: 'failed',
          message: `未找到唯一的文件上传输入框（匹配 ${count ?? '未知'} 个）`
        }
        stopRemaining = true
        continue
      }
      inputSelector = adapter.fileInputSelector
      if (adapter.id === 'gemini') {
        const dot = attachment.name.lastIndexOf('.')
        const ext = dot > 0 ? attachment.name.slice(dot) : ''
        if (IMAGE_FILE_EXT_RE.test(ext)) {
          inputSelector = 'uploader input.hidden-file-input[accept*="image"]'
        }
      }
    }

    const baselineErrors = [...inspectForUpload.inspect.uploadErrors]
    if (isCancelled()) {
      cancelled = true
      break
    }
    const remaining = Math.max(5000, deadline - Date.now() - 5000)
    const uploadStarted = performance.now()
    reportPhase('attachment-upload')
    const uploadRun = await runOrcaTimed(
      [
        'upload',
        '--page',
        target.browserPageId,
        '--element',
        inputSelector,
        '--files',
        attachment.realPath,
        '--expect-url',
        target.url,
        '--json'
      ],
      { timeoutMs: Math.min(90000, remaining), maxOutputChars: 128 * 1024 },
      diagnostics
    )
    uploadMs = performance.now() - uploadStarted
    const uploadParsed = parseCliJson(uploadRun.stdout)
    if (!uploadRun.ok || uploadParsed.parseError || !uploadParsed.parsed || uploadParsed.parsed.ok === false) {
      const info = cliErrorInfo(uploadParsed.parsed)
      const code = uploadRun.errorCode ?? info.code ?? (uploadParsed.parseError ? 'invalid_json' : 'upload_failed')
      const timedOut = uploadRun.timedOut === true
      const message = timedOut
        ? '上传命令超时，附件状态未知；未自动重新上传。'
        : info.message ?? uploadRun.errorMessage ?? cliErrorMessage(uploadParsed.parsed, uploadRun.stderr.trim() || '上传失败')
      attachmentResults[i] = {
        path: attachment.path,
        name: attachment.name,
        size: attachment.size,
        status: timedOut ? 'unknown' : 'failed',
        message
      }
      currentInspect = null
      if (isCancelled()) {
        cancelled = true
        break
      }
      if (isTargetUrlMismatchCode(code) || /workspace/i.test(code)) {
        stopRemaining = true
        interrupted = true
        interruptedReason = code
      } else if (timedOut) {
        stopRemaining = true
      }
      continue
    }
    if (isCancelled()) {
      attachmentResults[i] = {
        path: attachment.path,
        name: attachment.name,
        size: attachment.size,
        status: 'unknown',
        message: '操作取消：上传命令已完成，结果未确认'
      }
      currentInspect = null
      cancelled = true
      break
    }

    const baselineSignatures = adapter.inspectMode === 'chatgpt'
      ? [...inspectForUpload.inspect.attachmentLabels]
      : (inspectForUpload.inspect.cards || []).map((card) => card.text)
    const waitStarted = Date.now()
    confirmStart = performance.now()
    reportPhase('attachment-confirm')
    let uploadOutcome: 'uploaded' | 'failed' | 'unknown' | 'interrupted' | 'target_changed' = 'unknown'
    let uploadMessage = '等待附件上传完成超时，状态未知；未自动重新上传。'
    while (Date.now() - waitStarted < UPLOAD_WAIT_TIMEOUT_MS && Date.now() < deadline - 1000) {
      if (isCancelled()) {
        uploadOutcome = 'unknown'
        uploadMessage = '操作取消：附件状态未确认。'
        cancelled = true
        break
      }
      const stablePoll = await workspaceStable(orca, workspaceId, baselineSwitchSeq, scopeMode)
      if (isCancelled()) {
        uploadOutcome = 'unknown'
        uploadMessage = '操作取消：附件状态未确认。'
        cancelled = true
        break
      }
      if (!stablePoll.ok) {
        uploadOutcome = 'interrupted'
        uploadMessage = stablePoll.message ?? '工作区切换，上传结果未确认。'
        interrupted = true
        interruptedReason = stablePoll.code
        break
      }
      const chunk = await waitUploadChunk(
        adapter,
        target.browserPageId,
        target.url,
        baselineErrors,
        baselineSignatures,
        diagnostics
      )
      if (!chunk.ok) {
        if (isTargetUrlMismatchCode(chunk.code)) {
          uploadOutcome = 'target_changed'
          uploadMessage = '页面 URL 变化，上传状态未确认。'
        } else {
          uploadOutcome = 'unknown'
          uploadMessage = chunk.message
        }
        break
      }
      const inspectPoll = { inspect: chunk.inspect }
      const errors = inspectPoll.inspect.uploadErrors
      const newErrors = adapter.id === 'chatgpt' ? errors : errors.filter((item) => !baselineErrors.includes(item))
      if (newErrors.length > 0) {
        uploadOutcome = 'failed'
        uploadMessage = `${platformName} 显示上传失败：${newErrors.join('、')}`
        break
      }
      const failedCard = platformAttachmentFailed(adapter, inspectPoll.inspect, attachment.name)
      if (failedCard) {
        uploadOutcome = 'failed'
        uploadMessage = `${platformName} 显示上传失败：${failedCard.status || failedCard.text}`
        break
      }
      if (chunk.waitStatus === 'ready') {
        if (platformAttachmentReady(adapter, inspectPoll.inspect, attachment.name)) {
          uploadOutcome = 'uploaded'
          uploadMessage = ''
          currentInspect = inspectPoll.inspect
          break
        }
        uploadOutcome = 'unknown'
        uploadMessage = '附件已出现但无法确认文件名，状态未知；未自动重新上传。'
        break
      }
      if (isCancelled()) {
        uploadOutcome = 'unknown'
        uploadMessage = '操作取消：附件状态未确认。'
        cancelled = true
        break
      }
    }
    if (uploadOutcome === 'uploaded') {
      attachmentResults[i] = { path: attachment.path, name: attachment.name, size: attachment.size, status: 'uploaded' }
    } else if (uploadOutcome === 'failed') {
      attachmentResults[i] = { path: attachment.path, name: attachment.name, size: attachment.size, status: 'failed', message: uploadMessage }
      currentInspect = null
      if (adapter.id !== 'chatgpt') await waitForUploadErrorsClear(adapter, target.browserPageId, target.url, baselineErrors, diagnostics, isCancelled)
    } else {
      attachmentResults[i] = {
        path: attachment.path,
        name: attachment.name,
        size: attachment.size,
        status: uploadOutcome === 'target_changed' ? 'failed' : 'unknown',
        message: uploadMessage
      }
      stopRemaining = true
      if (uploadOutcome === 'interrupted') interrupted = true
      if (uploadOutcome === 'target_changed') {
        interrupted = true
        interruptedReason = 'target_url_changed'
      }
    }
    } finally {
      attachmentTimings[i] = {
        uploadMs: Math.round(uploadMs),
        confirmMs: confirmStart ? Math.round(performance.now() - confirmStart) : 0,
        totalMs: Math.round(performance.now() - itemStart)
      }
      const completedCount = attachmentResults.filter((item) => item.status !== 'not_attempted').length
      reportProgress(completedCount, validAttachments.length)
    }
  }
  diagnostics.attachmentTotalMs = performance.now() - attachmentPhaseStart
  diagnostics.attachments = validAttachments.map((attachment, index) => ({
    name: attachment.name,
    status: attachmentResults[index]?.status ?? 'not_attempted',
    uploadMs: attachmentTimings[index]?.uploadMs ?? 0,
    confirmMs: attachmentTimings[index]?.confirmMs ?? 0,
    totalMs: attachmentTimings[index]?.totalMs ?? 0
  }))
  if (cancelled || isCancelled()) {
    return finishCancelled({ bodyStatus: 'filled', bodyVerified: true, total: validAttachments.length })
  }

  const uploadedCount = attachmentResults.filter((item) => item.status === 'uploaded').length
  const allUploaded = uploadedCount === validAttachments.length
  const attachmentSummary = validAttachments.length
    ? `正文与 ${validAttachments.length} 个附件`
    : '正文'
  let status: BackfillResult['status']
  let message: string
  let send: BackfillSendResult | undefined
  if (interrupted) {
    status = 'interrupted'
    message = `回填中断：已上传 ${uploadedCount}/${validAttachments.length} 个附件${sendRequested ? '，未发送' : ''}。`
    if (sendRequested) send = { status: 'not_attempted', message: '回填中断，未发送。' }
  } else if (allUploaded) {
    if (!sendRequested) {
      status = 'success'
      message = `回填成功：已在 ${platformName} 填入${attachmentSummary}，未发送。`
    } else {
      const sendOutcome = await performSend(
        orca,
        adapter,
        targetUrlInfo,
        target,
        workspaceId,
        baselineSwitchSeq,
        mapped.value,
        text,
        validAttachments,
        diagnostics,
        isCancelled,
        reportPhase,
        scopeMode
      )
      if (sendOutcome.status === 'sent') {
        status = 'success'
        message = `发送成功：已在 ${platformName} 回填并发送。`
        send = { status: 'sent', message: sendOutcome.message, ...(sendOutcome.finalUrl ? { finalUrl: sendOutcome.finalUrl } : {}) }
      } else if (sendOutcome.status === 'cancelled') {
        const sendStatus = sendOutcome.sendStatus ?? 'not_attempted'
        diagnostics.notes?.push(`发送详情：${sendOutcome.message}`)
        return finish({
          status: 'cancelled',
          body: bodyInfo,
          attachments: attachmentResults,
          send: { status: sendStatus, message: sendOutcome.message },
          interrupted: false,
          message: cancelledSummary('filled', true, uploadedCount, validAttachments.length, sendStatus)
        })
      } else {
        status = sendOutcome.interrupted ? 'interrupted' : 'partial'
        if (sendOutcome.interrupted) {
          interrupted = true
          interruptedReason = 'send_precheck_changed'
        }
        if (sendOutcome.status === 'failed') {
          message = '发送失败：回填已完成，内容已保留。'
        } else if (sendOutcome.status === 'unknown') {
          message = '发送结果未知：回填已完成，内容已保留。'
        } else {
          message = '未发送：回填已完成，内容已保留。'
        }
        diagnostics.notes?.push(`发送详情：${sendOutcome.message}`)
        send = { status: sendOutcome.status, message: sendOutcome.message }
      }
    }
  } else {
    status = 'partial'
    message = `部分成功：正文已回填，附件 ${uploadedCount}/${validAttachments.length} 上传成功${sendRequested ? '，未发送' : ''}。`
    if (sendRequested) send = { status: 'not_attempted', message: '存在未成功上传的附件，未发送。' }
  }
  return finish({
    status,
    body: bodyInfo,
    attachments: attachmentResults,
    interrupted,
    ...(interruptedReason ? { interruptedReason } : {}),
    ...(send ? { send } : {}),
    message
  })
}

export async function executeBackfillOperation(
  orca: OrcaWorkerApi,
  input:
    | {
        workspaceId?: unknown
        target?: unknown
        text?: unknown
        attachments?: unknown
        send?: unknown
        operationId?: unknown
        scopeMode?: unknown
      }
    | undefined
): Promise<BackfillResult> {
  const workspaceId = typeof input?.workspaceId === 'string' ? input.workspaceId.trim() : ''
  if (!workspaceId) return backfillToAi(orca, input)
  const rawOp = typeof input?.operationId === 'string' ? input.operationId.trim() : ''
  const operationId =
    rawOp && rawOp.length <= 256 && !/[\u0000-\u001f\u007f]/.test(rawOp) ? rawOp : randomUUID()
  const started = startBackfillOperation(workspaceId, operationId)
  if (!started.ok || !started.control) {
    const targetRaw = input?.target && typeof input.target === 'object' ? (input.target as Record<string, unknown>) : {}
    const rawAttachments = Array.isArray(input?.attachments) ? (input.attachments as SelectedAttachment[]) : []
    return jsonSafe({
      ok: false,
      workspaceId,
      status: 'blocked' as const,
      target: {
        browserPageId: typeof targetRaw.browserPageId === 'string' ? targetRaw.browserPageId : '',
        url: typeof targetRaw.url === 'string' ? targetRaw.url : ''
      },
      body: { status: 'not_attempted' as const, verified: false },
      attachments: rawAttachments.map((item) => ({
        path: typeof item?.path === 'string' ? item.path : '',
        name: typeof item?.name === 'string' ? item.name : '',
        size: typeof item?.size === 'number' ? item.size : 0,
        status: 'not_attempted' as const
      })),
      ...(input?.send === true ? { send: { status: 'not_attempted' as const, message: '操作未开始。' } } : {}),
      interrupted: false,
      errorCode: started.code ?? 'operation_in_progress',
      message: started.message ?? '当前工作区已有回填操作进行中，请等待完成或取消。',
      instance: null,
      durationMs: 0
    })
  }
  try {
    return await backfillToAi(orca, { ...input, operationId }, started.control)
  } finally {
    finishBackfillOperation(workspaceId, operationId)
  }
}

// Backward-compatible export for existing callers/tests.
export async function backfillToChatGpt(
  orca: OrcaWorkerApi,
  input:
    | {
        workspaceId?: unknown
        target?: unknown
        text?: unknown
        attachments?: unknown
        send?: unknown
        operationId?: unknown
        scopeMode?: unknown
      }
    | undefined
): Promise<BackfillResult> {
  return backfillToAi(orca, input)
}
