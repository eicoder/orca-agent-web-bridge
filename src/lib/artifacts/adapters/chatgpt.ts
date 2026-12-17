// ChatGPT-specific artifact adapter: URL normalization, DOM discovery, image/file classification and page-download preparation.
// Never relies on private ChatGPT REST APIs; only inspects rendered DOM and interacts via Orca browser primitives.
import { extname } from 'node:path'
import { evalOnBrowserPage } from '../../page-eval.ts'
import { parseAiTargetUrl } from '../../platforms.ts'
import {
  stripVolatileUrlParams,
  type AdapterPrepareDownloadResult,
  type AdapterScanOutput,
  type ArtifactAdapter,
  type ArtifactRecord,
  type DiscoveredArtifactCandidate,
  type NormalizedSessionTarget
} from '../types.ts'

const CHATGPT_ALLOWED_ASSET_HOSTS = [
  /^chatgpt\.com$/i,
  /^chat\.openai\.com$/i,
  /(^|\.)oaiusercontent\.com$/i,
  /(^|\.)openai\.com$/i,
  /\.blob\.core\.windows\.net$/i
]

const FILE_EXT_RE = /\.(csv|tsv|xlsx|xls|pdf|docx?|pptx?|zip|tar|gz|tgz|7z|rar|json|ya?ml|xml|txt|md|markdown|html?|py|js|ts|sql|log|png|jpe?g|webp|gif|svg|mp3|wav|mp4|webm)$/i

export function normalizeChatGptSessionUrl(rawUrl: string): NormalizedSessionTarget | null {
  const parsedTarget = parseAiTargetUrl(rawUrl)
  if (!parsedTarget || parsedTarget.platform !== 'chatgpt' || parsedTarget.kind !== 'conversation' || !parsedTarget.conversationId) {
    return null
  }
  try {
    const url = new URL(rawUrl)
    const cleanPath = url.pathname.replace(/\/+$/, '')
    return {
      platform: 'chatgpt',
      sessionUrl: `${url.origin}${cleanPath}`,
      conversationId: parsedTarget.conversationId
    }
  } catch {
    return null
  }
}

export function isAllowedChatGptAssetUrl(rawUrl: string): { ok: boolean; reason?: string } {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return { ok: false, reason: '无效的资源地址格式。' }
  }
  if (url.protocol !== 'https:') {
    return { ok: false, reason: `仅允许 HTTPS 资源地址（收到 ${url.protocol}）。` }
  }
  const host = url.hostname.toLowerCase()
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    host.startsWith('169.254.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
  ) {
    return { ok: false, reason: '拒绝访问本地或内网地址。' }
  }
  const matched = CHATGPT_ALLOWED_ASSET_HOSTS.some((re) => re.test(host))
  if (!matched) {
    return { ok: false, reason: `资源域名不在 ChatGPT 授权白名单内：${host}` }
  }
  return { ok: true }
}

interface RawDomArtifactItem {
  kind: 'image' | 'file'
  name: string
  src?: string | null
  href?: string | null
  width?: number
  height?: number
  alt?: string
  turnKey?: string
  turnIndex?: number
  messageKey?: string
  elementRole: 'image' | 'link' | 'button' | 'card'
  label?: string
  occurrenceIndex: number
  hasDownloadButton?: boolean
  isBlob?: boolean
}

interface RawDomScanPayload {
  url: string
  title: string
  virtualized: boolean
  items: RawDomArtifactItem[]
}

const CHATGPT_SCAN_EXPR = String.raw`(() => {
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const main = document.querySelector('main') || document.body;
  const virtualized = Boolean(main.querySelector('[data-virtualized-turn]'));
  const inComposerOrUser = (el) => Boolean(
    el.closest(
      'form, [data-chatgpt-composer], [data-conversation-role="user"], [data-user-message-bubble], [data-message-author-role="user"], [data-turn="user"], [data-transcript-key^="user-message-"], [data-chatgpt-search-unit-key$=":user"], [data-accepted-prompt-id]'
    )
  );
  const getTurnInfo = (el) => {
    const turn = el.closest('[data-turn-key], [data-virtualized-turn], article[data-testid^="conversation-turn"], [data-message-author-role="assistant"]');
    const msg = el.closest('[data-transcript-key], [data-message-id], [data-chatgpt-selection-message-id]');
    const allTurns = [...main.querySelectorAll('[data-turn-key], article[data-testid^="conversation-turn"], [data-message-author-role="assistant"]')];
    const turnIndex = turn ? Math.max(0, allTurns.indexOf(turn)) : 0;
    const turnKey = turn?.getAttribute('data-turn-key') || turn?.getAttribute('data-testid') || '';
    const messageKey = msg?.getAttribute('data-transcript-key') || msg?.getAttribute('data-message-id') || msg?.getAttribute('data-chatgpt-selection-message-id') || '';
    return { turnKey, turnIndex, messageKey };
  };

  const items = [];
  const seenKeyCounts = new Map();
  const nextOcc = (prefix) => {
    const n = seenKeyCounts.get(prefix) || 0;
    seenKeyCounts.set(prefix, n + 1);
    return n;
  };

  // 1. Discover generated images inside assistant areas
  const imgs = [...main.querySelectorAll('img')];
  for (const img of imgs) {
    if (inComposerOrUser(img)) continue;
    const src = img.currentSrc || img.src || '';
    if (!src || src.startsWith('data:image/svg+xml')) continue;
    const nw = Number(img.naturalWidth || 0);
    const nh = Number(img.naturalHeight || 0);
    const rect = img.getBoundingClientRect();
    // Skip tiny UI icons / avatars
    if ((nw > 0 && nw < 64 && nh > 0 && nh < 64) || (rect.width < 48 && rect.height < 48)) continue;
    if (/avatar|profile|favicon|icon/i.test((img.alt || '') + ' ' + (img.className || ''))) continue;

    // Prefer higher-res href if wrapped in an explicit download/image link
    let bestUrl = src;
    const parentLink = img.closest('a[href]');
    if (parentLink && parentLink.href && /^https:\/\//i.test(parentLink.href)) {
      bestUrl = parentLink.href;
    }
    const info = getTurnInfo(img);
    const occ = nextOcc((info.turnKey || info.turnIndex) + ':image');
    const alt = norm(img.alt || '');
    const name = alt ? alt : ('chatgpt-image-' + (occ + 1));
    items.push({
      kind: 'image',
      name,
      src: bestUrl,
      isBlob: bestUrl.startsWith('blob:'),
      width: nw || Math.round(rect.width) || undefined,
      height: nh || Math.round(rect.height) || undefined,
      alt,
      turnKey: info.turnKey || undefined,
      turnIndex: info.turnIndex,
      messageKey: info.messageKey || undefined,
      elementRole: 'image',
      label: alt || undefined,
      occurrenceIndex: occ
    });
  }

  // 2. Discover ChatGPT file cards with download button (modern ChatGPT UI: button[aria-label="下载文件" | "Download file"])
  const seenFileNodes = new Set();
  const dlButtons = [...main.querySelectorAll('button[aria-label="下载文件"], button[aria-label="Download file"], button[aria-label="Download" i]')];
  for (const btn of dlButtons) {
    if (inComposerOrUser(btn)) continue;
    // Skip viewer header button in complementary side panel; prefer the in-message card button
    if (btn.closest('aside, [role="complementary"]')) continue;
    let card = btn.parentElement;
    let fileName = '';
    for (let i = 0; i < 6 && card; i++) {
      const previewBtn = card.querySelector('button[aria-label*="预览"], button[aria-label*="preview" i]');
      if (previewBtn) {
        const aria = previewBtn.getAttribute('aria-label') || '';
        const mZh = aria.match(/打开\s+(.+?)\s+的预览/);
        const mEn = aria.match(/open\s+(.+?)\s+preview/i);
        if (mZh && mZh[1]) { fileName = norm(mZh[1]); break; }
        if (mEn && mEn[1]) { fileName = norm(mEn[1]); break; }
      }
      const lines = (card.innerText || '').split(/\r?\n/).map(norm).filter(Boolean);
      const fileLine = lines.find((l) => /\.[a-z0-9]{1,8}$/i.test(l) && l.length <= 160);
      if (fileLine) { fileName = fileLine; break; }
      card = card.parentElement;
    }
    if (!fileName) continue;
    if (card && seenFileNodes.has(card)) continue;
    if (card) seenFileNodes.add(card);
    const info = getTurnInfo(btn);
    const occ = nextOcc((info.turnKey || info.turnIndex) + ':file-btn:' + fileName.toLowerCase());
    items.push({
      kind: 'file',
      name: fileName,
      href: null,
      turnKey: info.turnKey || undefined,
      turnIndex: info.turnIndex,
      messageKey: info.messageKey || undefined,
      elementRole: 'button',
      label: fileName,
      occurrenceIndex: occ,
      hasDownloadButton: true
    });
  }

  // 3. Discover direct downloadable <a href> links inside assistant messages
  const links = [...main.querySelectorAll('a[href]')];
  for (const a of links) {
    if (inComposerOrUser(a)) continue;
    if (a.closest('nav, header, footer, aside, [role="complementary"]')) continue;
    const href = a.href || '';
    if (!/^https?:\/\//i.test(href)) continue;
    const downloadAttr = a.getAttribute('download');
    const text = norm(a.textContent || '');
    const isAssetHost = /oaiusercontent\.com|blob\.core\.windows\.net|\/backend-api\/estuary\/content|\/files\//i.test(href);
    const hasFileExt = /\.(csv|tsv|xlsx|xls|pdf|docx?|pptx?|zip|tar|gz|tgz|7z|rar|json|ya?ml|xml|txt|md|py|js|ts|sql|png|jpe?g|webp|gif|svg)(\?|$)/i.test(href)
      || /\.(csv|tsv|xlsx|xls|pdf|docx?|pptx?|zip|tar|gz|tgz|7z|rar|json|ya?ml|xml|txt|md|py|js|ts|sql)$/i.test(text);
    if (!downloadAttr && !isAssetHost && !hasFileExt) continue;
    // Skip if this link merely wraps an already-captured generated image
    if (a.querySelector('img')) continue;
    const info = getTurnInfo(a);
    let fileName = norm(downloadAttr || '');
    if (!fileName && /\.[a-z0-9]{1,8}$/i.test(text) && text.length <= 160) fileName = text;
    if (!fileName) {
      try {
        const u = new URL(href);
        const seg = decodeURIComponent(u.pathname.split('/').pop() || '');
        fileName = seg || text || 'chatgpt-file';
      } catch {
        fileName = text || 'chatgpt-file';
      }
    }
    const occ = nextOcc((info.turnKey || info.turnIndex) + ':file-link:' + fileName.toLowerCase());
    items.push({
      kind: 'file',
      name: fileName,
      href,
      turnKey: info.turnKey || undefined,
      turnIndex: info.turnIndex,
      messageKey: info.messageKey || undefined,
      elementRole: 'link',
      label: text || fileName,
      occurrenceIndex: occ
    });
  }

  return {
    url: location.href,
    title: document.title || '',
    virtualized,
    items
  };
})()`

function inferImageName(raw: RawDomArtifactItem, index: number): string {
  const base = (raw.name || raw.alt || `chatgpt-image-${index + 1}`)
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 80)
  if (/\.(png|jpe?g|webp|gif)$/i.test(base)) return base
  return `${base || `chatgpt-image-${index + 1}`}.png`
}

function classifyImageQuality(raw: RawDomArtifactItem): { quality: 'original' | 'preview_only' | 'unknown'; note?: string } {
  const w = raw.width ?? 0
  const h = raw.height ?? 0
  if (w >= 512 || h >= 512) {
    return { quality: 'original' }
  }
  if (w > 0 && h > 0 && w < 512 && h < 512) {
    return {
      quality: 'preview_only',
      note: `页面当前仅渲染了低分辨率预览图（${w}×${h}），未检测到更高分辨率原图地址。`
    }
  }
  return {
    quality: 'unknown',
    note: '未获取到图片原始像素尺寸，下载后将按实际返回文件为准。'
  }
}

export function buildChatGptCandidates(items: RawDomArtifactItem[]): DiscoveredArtifactCandidate[] {
  const candidates: DiscoveredArtifactCandidate[] = []
  for (let i = 0; i < items.length; i++) {
    const raw = items[i]!
    const turnPart = raw.turnKey || `turn-${raw.turnIndex ?? 0}`
    if (raw.kind === 'image') {
      const isDirectHttps = Boolean(raw.src && /^https:\/\//i.test(raw.src) && !raw.isBlob)
      const directUrl = isDirectHttps ? raw.src! : null
      const stableUrlHint = directUrl ? stripVolatileUrlParams(directUrl) : undefined
      const { quality, note } = classifyImageQuality(raw)
      const name = inferImageName(raw, i)
      const ext = extname(name).toLowerCase() || '.png'
      // For blob: URLs (which regenerate UUIDs on reload), use turnKey + alt/occurrenceIndex for stable dedupe!
      const fingerprint = stableUrlHint
        ? `image:url:${stableUrlHint}`
        : `image:dom:${turnPart}:${raw.messageKey || ''}:${(raw.alt || '').toLowerCase()}:${raw.occurrenceIndex}`
      candidates.push({
        kind: 'image',
        name,
        ext,
        ...(raw.width ? { width: raw.width } : {}),
        ...(raw.height ? { height: raw.height } : {}),
        downloadUrl: directUrl,
        ...(raw.isBlob && raw.src ? { previewUrl: raw.src } : {}),
        urlStatus: directUrl ? 'direct' : 'locator_only',
        imageQuality: quality,
        ...(note ? { imageQualityNote: note } : {}),
        locator: {
          strategy: 'chatgpt-dom-v1',
          ...(raw.turnKey ? { turnKey: raw.turnKey } : {}),
          ...(raw.turnIndex !== undefined ? { turnIndex: raw.turnIndex } : {}),
          ...(raw.messageKey ? { messageKey: raw.messageKey } : {}),
          elementRole: 'image',
          ...(raw.label ? { label: raw.label } : {}),
          ...(stableUrlHint ? { hrefHint: stableUrlHint } : {}),
          occurrenceIndex: raw.occurrenceIndex
        },
        fingerprint
      })
    } else {
      const directUrl = raw.href && /^https:\/\//i.test(raw.href) ? raw.href : null
      const stableUrlHint = directUrl ? stripVolatileUrlParams(directUrl) : undefined
      const name = (raw.name || 'chatgpt-file').trim()
      const extMatch = name.match(FILE_EXT_RE)
      const ext = extMatch ? `.${extMatch[1]!.toLowerCase()}` : extname(name).toLowerCase() || undefined
      const fingerprint = stableUrlHint
        ? `file:url:${stableUrlHint}`
        : `file:dom:${turnPart}:${raw.messageKey || ''}:${name.toLowerCase()}:${raw.occurrenceIndex}`
      candidates.push({
        kind: 'file',
        name,
        ...(ext ? { ext } : {}),
        downloadUrl: directUrl,
        urlStatus: directUrl ? 'direct' : 'locator_only',
        locator: {
          strategy: 'chatgpt-dom-v1',
          ...(raw.turnKey ? { turnKey: raw.turnKey } : {}),
          ...(raw.turnIndex !== undefined ? { turnIndex: raw.turnIndex } : {}),
          ...(raw.messageKey ? { messageKey: raw.messageKey } : {}),
          elementRole: raw.elementRole,
          ...(raw.label ? { label: raw.label } : {}),
          ...(stableUrlHint ? { hrefHint: stableUrlHint } : {}),
          occurrenceIndex: raw.occurrenceIndex
        },
        fingerprint
      })
    }
  }
  return candidates
}

function cleanChatGptTitle(rawTitle: string, fallback?: string): string {
  const cleaned = (rawTitle || fallback || '').replace(/\s*[-–|]\s*ChatGPT\s*$/i, '').trim()
  return cleaned && cleaned !== 'ChatGPT' ? cleaned : '未命名对话'
}

export const chatGptArtifactAdapter: ArtifactAdapter = {
  platform: 'chatgpt',
  displayName: 'ChatGPT',

  normalizeSessionUrl: normalizeChatGptSessionUrl,
  isAllowedAssetUrl: isAllowedChatGptAssetUrl,

  async scanPage(pageId: string, expectedUrl: string, fallbackTitle?: string): Promise<AdapterScanOutput> {
    const normalized = normalizeChatGptSessionUrl(expectedUrl)
    if (!normalized) {
      return {
        ok: false,
        sessionUrl: expectedUrl,
        sessionTitle: fallbackTitle || '未命名对话',
        conversationId: '',
        candidates: [],
        errorCode: 'unsupported_url',
        message: '当前页面不是可分组的 ChatGPT 对话页。'
      }
    }
    const evalRes = await evalOnBrowserPage(pageId, CHATGPT_SCAN_EXPR, {
      expectUrl: expectedUrl,
      timeoutMs: 20000,
      maxOutputChars: 512 * 1024
    })
    if (!evalRes.ok || !evalRes.value || typeof evalRes.value !== 'object') {
      return {
        ok: false,
        sessionUrl: normalized.sessionUrl,
        sessionTitle: cleanChatGptTitle('', fallbackTitle),
        conversationId: normalized.conversationId,
        candidates: [],
        errorCode: evalRes.errorCode ?? 'scan_failed',
        message: evalRes.message ?? '扫描 ChatGPT 页面失败。'
      }
    }
    const payload = evalRes.value as RawDomScanPayload
    const rawItems = Array.isArray(payload.items) ? payload.items : []
    return {
      ok: true,
      sessionUrl: normalized.sessionUrl,
      sessionTitle: cleanChatGptTitle(payload.title, fallbackTitle),
      conversationId: normalized.conversationId,
      candidates: buildChatGptCandidates(rawItems),
      virtualizedHint: payload.virtualized === true
    }
  },

  async preparePageDownload(
    pageId: string,
    expectedUrl: string,
    record: ArtifactRecord
  ): Promise<AdapterPrepareDownloadResult> {
    const marker = `dl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    const spec = JSON.stringify({
      marker,
      kind: record.kind,
      name: record.name,
      locator: record.locator
    })
    const expr = String.raw`(async () => {
      const spec = ${spec};
      const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const main = document.querySelector('main') || document.body;
      const inComposerOrUser = (el) => Boolean(
        el.closest(
          'form, [data-chatgpt-composer], [data-conversation-role="user"], [data-user-message-bubble], [data-message-author-role="user"], [data-turn="user"], [data-transcript-key^="user-message-"], [data-chatgpt-search-unit-key$=":user"], [data-accepted-prompt-id]'
        )
      );
      const isUncovered = (el) => {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const topEl = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return Boolean(topEl && (topEl === el || el.contains(topEl)));
      };
      // Clear any previous marker
      for (const old of document.querySelectorAll('[data-ai-bridge-dl]')) old.removeAttribute('data-ai-bridge-dl');

      // Find turn scope if turnKey is available
      let scope = main;
      if (spec.locator.turnKey) {
        const turn = main.querySelector('[data-turn-key="' + CSS.escape(spec.locator.turnKey) + '"], [data-testid="' + CSS.escape(spec.locator.turnKey) + '"]');
        if (turn) scope = turn;
      }

      if (spec.kind === 'image') {
        const imgs = [...scope.querySelectorAll('img')].filter((img) => {
          if (inComposerOrUser(img)) return false;
          const src = img.currentSrc || img.src || '';
          if (!src || src.startsWith('data:image/svg+xml')) return false;
          const nw = Number(img.naturalWidth || 0);
          const nh = Number(img.naturalHeight || 0);
          const rect = img.getBoundingClientRect();
          if ((nw > 0 && nw < 64 && nh > 0 && nh < 64) || (rect.width < 48 && rect.height < 48)) return false;
          return true;
        });
        let img = imgs.find((i) => spec.locator.label && norm(i.alt) === norm(spec.locator.label));
        if (!img) img = imgs[spec.locator.occurrenceIndex] || imgs[0];
        if (!img) return { ok: false, errorCode: 'element_not_found', message: '当前页面未找到该图片元素（可能位于未渲染的历史消息中）。' };
        const parentLink = img.closest('a[href]');
        const src = (parentLink && /^https:\/\//i.test(parentLink.href)) ? parentLink.href : (img.currentSrc || img.src || '');
        const nw = Number(img.naturalWidth || 0);
        const nh = Number(img.naturalHeight || 0);
        return {
          ok: true,
          downloadUrl: src || null,
          width: nw || undefined,
          height: nh || undefined
        };
      }

      // File artifact: first try direct link, otherwise locate the download button and ensure it is unobstructed
      if (spec.locator.elementRole === 'link') {
        const links = [...scope.querySelectorAll('a[href]')].filter((a) => !inComposerOrUser(a));
        const matched = links.find((a) => {
          const text = norm(a.textContent || '');
          const dl = norm(a.getAttribute('download') || '');
          return (spec.locator.label && (text === norm(spec.locator.label) || dl === norm(spec.locator.label)))
            || text === norm(spec.name)
            || dl === norm(spec.name);
        }) || links[spec.locator.occurrenceIndex];
        if (matched && /^https:\/\//i.test(matched.href)) {
          return { ok: true, downloadUrl: matched.href, suggestedName: spec.name };
        }
      }

      // Check if ChatGPT's side file viewer is already open for this file
      const findViewerDownloadBtn = () => {
        const panels = [...document.querySelectorAll('aside [role="tabpanel"], [role="complementary"] [role="tabpanel"], [role="tabpanel"]')];
        const targetLower = norm(spec.name).toLowerCase();
        const panel = panels.find((p) => {
          const label = norm(p.getAttribute('aria-label') || '').toLowerCase();
          return label && (label === targetLower || label.includes(targetLower));
        }) || panels[0];
        if (!panel) return null;
        return panel.querySelector('button[aria-label="下载"], button[aria-label="Download" i]');
      };
      const existingViewerBtn = findViewerDownloadBtn();
      if (existingViewerBtn && isUncovered(existingViewerBtn)) {
        existingViewerBtn.setAttribute('data-ai-bridge-dl', spec.marker);
        return { ok: true, clickSelector: '[data-ai-bridge-dl="' + spec.marker + '"]', suggestedName: spec.name, openedViewer: false };
      }

      // Close covering viewer if it belongs to another file
      const closeViewer = document.querySelector('button[aria-label="关闭查看器"], button[aria-label="Close viewer" i]');
      if (closeViewer) {
        closeViewer.click();
        await sleep(120);
      }

      const buttons = [...scope.querySelectorAll('button[aria-label="下载文件"], button[aria-label="Download file"], button[aria-label="Download" i]')].filter(
        (b) => !inComposerOrUser(b) && !b.closest('aside, [role="complementary"]')
      );
      const findCardForBtn = (btn) => {
        let node = btn.parentElement;
        const target = norm(spec.locator.label || spec.name).toLowerCase();
        for (let i = 0; i < 6 && node; i++) {
          const txt = norm(node.innerText || '').toLowerCase();
          const pBtn = node.querySelector('button[aria-label*="预览"], button[aria-label*="preview" i]');
          const pAria = norm(pBtn?.getAttribute('aria-label') || '').toLowerCase();
          if ((target && txt.includes(target)) || (target && pAria.includes(target))) return { card: node, previewBtn: pBtn };
          node = node.parentElement;
        }
        return null;
      };
      const matchedEntries = buttons.map((btn) => ({ btn, match: findCardForBtn(btn) })).filter((e) => e.match !== null);
      const chosen = matchedEntries[spec.locator.occurrenceIndex] || matchedEntries[0];
      const targetBtn = chosen?.btn || buttons[spec.locator.occurrenceIndex];
      if (!targetBtn) {
        return { ok: false, errorCode: 'element_not_found', message: '当前页面未找到该文件的下载按钮（可能位于未渲染的历史消息中）。' };
      }
      targetBtn.scrollIntoView({ block: 'center', inline: 'center' });
      await sleep(50);
      if (isUncovered(targetBtn)) {
        targetBtn.setAttribute('data-ai-bridge-dl', spec.marker);
        return { ok: true, clickSelector: '[data-ai-bridge-dl="' + spec.marker + '"]', suggestedName: spec.name, openedViewer: false };
      }

      // If the in-card download button is covered by the card's preview overlay button, open the viewer and use its unobstructed header download button
      const previewBtn = chosen?.match?.previewBtn
        || [...scope.querySelectorAll('button[aria-label*="预览"], button[aria-label*="preview" i]')].find((b) =>
          norm(b.getAttribute('aria-label') || '').toLowerCase().includes(norm(spec.locator.label || spec.name).toLowerCase())
        );
      if (previewBtn) {
        previewBtn.click();
        for (let i = 0; i < 25; i++) {
          await sleep(100);
          const vBtn = findViewerDownloadBtn();
          if (vBtn && isUncovered(vBtn)) {
            vBtn.setAttribute('data-ai-bridge-dl', spec.marker);
            return { ok: true, clickSelector: '[data-ai-bridge-dl="' + spec.marker + '"]', suggestedName: spec.name, openedViewer: true };
          }
        }
      }

      return { ok: false, errorCode: 'element_covered', message: '文件下载按钮被遮挡且未能通过预览面板定位下载入口。' };
    })()`

    const evalRes = await evalOnBrowserPage(pageId, expr, { expectUrl: expectedUrl, timeoutMs: 15000 })
    if (!evalRes.ok || !evalRes.value || typeof evalRes.value !== 'object') {
      return {
        ok: false,
        errorCode: evalRes.errorCode ?? 'locate_failed',
        message: evalRes.message ?? '无法在页面中定位目标产物。'
      }
    }
    const res = evalRes.value as Record<string, unknown>
    if (res.ok !== true) {
      return {
        ok: false,
        errorCode: typeof res.errorCode === 'string' ? res.errorCode : 'element_not_found',
        message: typeof res.message === 'string' ? res.message : '页面未找到该产物。'
      }
    }
    const width = typeof res.width === 'number' ? res.width : undefined
    const height = typeof res.height === 'number' ? res.height : undefined
    const qualityInfo =
      record.kind === 'image' && (width || height)
        ? classifyImageQuality({
            kind: 'image',
            name: record.name,
            width,
            height,
            elementRole: 'image',
            occurrenceIndex: record.locator.occurrenceIndex
          })
        : null
    const openedViewer = res.openedViewer === true
    return {
      ok: true,
      ...(typeof res.downloadUrl === 'string' ? { downloadUrl: res.downloadUrl } : {}),
      ...(typeof res.clickSelector === 'string'
        ? {
            clickSelector: res.clickSelector,
            ...(openedViewer
              ? {
                  cleanupExpression:
                    '(() => { const c = document.querySelector(\'button[aria-label="关闭查看器"], button[aria-label="Close viewer" i]\'); if (c) c.click(); return true; })()'
                }
              : {})
          }
        : {}),
      ...(qualityInfo ? { imageQuality: qualityInfo.quality, imageQualityNote: qualityInfo.note } : {}),
      ...(typeof res.suggestedName === 'string' ? { suggestedName: res.suggestedName } : {})
    }
  }
}
