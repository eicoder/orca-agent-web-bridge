// Lightweight platform adapters: URL/title recognition and per-platform browser selectors/limits.
import type { AiPlatform, AiTabInfo, BrowserTabInfo } from '../protocol.ts'

export type AiTargetKind = 'conversation' | 'blank'

export interface AiUrlTarget {
  platform: AiPlatform
  kind: AiTargetKind
  conversationId?: string
}

export interface AiPlatformAdapter {
  id: AiPlatform
  name: string
  composerSelector: string
  fileInputSelector: string
  /** ChatGPT keeps the legacy snapshot/form-based inspector; other platforms use the parameterized inspector. */
  inspectMode: 'chatgpt' | 'platform'
  fillMode: 'chatgpt-ref' | 'fill-selector' | 'kimi-lines'
  supportsZip: boolean
  maxFileBytes?: number
  titleSuffix: RegExp
}

export const AI_PLATFORMS: Record<AiPlatform, AiPlatformAdapter> = {
  chatgpt: {
    id: 'chatgpt',
    name: 'ChatGPT',
    composerSelector: '[data-chatgpt-composer] [contenteditable="true"][role="textbox"]',
    fileInputSelector: '[data-chatgpt-composer] input[type="file"][aria-label="附加文件"]',
    inspectMode: 'chatgpt',
    fillMode: 'chatgpt-ref',
    supportsZip: true,
    titleSuffix: /\s*[-–|]\s*ChatGPT\s*$/i
  },
  deepseek: {
    id: 'deepseek',
    name: 'DeepSeek',
    composerSelector: 'textarea[name="search"]',
    fileInputSelector: 'input[type="file"]',
    inspectMode: 'platform',
    fillMode: 'fill-selector',
    supportsZip: false,
    titleSuffix: /\s*[-–|]\s*DeepSeek\s*$/i
  },
  kimi: {
    id: 'kimi',
    name: 'Kimi',
    composerSelector: '.chat-input-editor[contenteditable="true"]',
    fileInputSelector: '[data-testid="chat-editor"] input[type="file"]',
    inspectMode: 'platform',
    fillMode: 'kimi-lines',
    supportsZip: true,
    maxFileBytes: 10 * 1024 * 1024,
    titleSuffix: /\s*[-–|]\s*Kimi\s*$/i
  },
  doubao: {
    id: 'doubao',
    name: '豆包',
    composerSelector: '#input-engine-container textarea[data-testid="chat_input_input"], #input-engine-container .tiptap.ProseMirror[contenteditable="true"]',
    fileInputSelector: '#input-engine-container input[type="file"][data-testid=""]',
    inspectMode: 'platform',
    fillMode: 'fill-selector',
    supportsZip: false,
    titleSuffix: /\s*[-–|]\s*豆包\s*$/i
  },
  gemini: {
    id: 'gemini',
    name: 'Gemini',
    composerSelector: 'rich-textarea .ql-editor[contenteditable="true"][role="textbox"]',
    fileInputSelector: 'images-files-uploader input.hidden-file-input',
    inspectMode: 'platform',
    fillMode: 'fill-selector',
    supportsZip: true,
    titleSuffix: /\s*[-–|]\s*(?:Google\s+)?Gemini\s*$/i
  }
}

const DEFAULT_TITLES = new Set([
  '',
  'ChatGPT',
  'Google Gemini',
  'Gemini',
  'DeepSeek - 探索未至之境',
  'Kimi AI 官网：K3.1 Pro 上线，编程与智能体任务全面升级',
  '豆包 - 字节跳动旗下 AI 智能助手'
])

export function parseAiTargetUrl(rawUrl: string): AiUrlTarget | null {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  const host = url.hostname.toLowerCase()
  const path = url.pathname.replace(/\/+$/, '') || '/'

  if (host === 'chatgpt.com' || host === 'chat.openai.com') {
    if (path === '/') return { platform: 'chatgpt', kind: 'blank' }
    const match = path.match(/\/c\/([A-Za-z0-9_%:-]+)(?:\/|$)/)
    return match ? { platform: 'chatgpt', kind: 'conversation', conversationId: match[1] } : null
  }
  if (host === 'chat.deepseek.com') {
    if (path === '/') return { platform: 'deepseek', kind: 'blank' }
    const match = path.match(/^\/a\/chat\/s\/([0-9a-f-]{8,})$/i)
    return match ? { platform: 'deepseek', kind: 'conversation', conversationId: match[1] } : null
  }
  if (host === 'kimi.com' || host === 'www.kimi.com') {
    if (path === '/') return { platform: 'kimi', kind: 'blank' }
    const match = path.match(/^\/chat\/([0-9a-f-]{16,})$/i)
    return match ? { platform: 'kimi', kind: 'conversation', conversationId: match[1] } : null
  }
  if (host === 'doubao.com' || host === 'www.doubao.com') {
    if (path === '/chat') return { platform: 'doubao', kind: 'blank' }
    const match = path.match(/^\/chat\/(\d+)$/)
    return match ? { platform: 'doubao', kind: 'conversation', conversationId: match[1] } : null
  }
  if (host === 'gemini.google.com') {
    if (/^\/(?:u\/\d+\/)?app$/i.test(path)) return { platform: 'gemini', kind: 'blank' }
    const match = path.match(/^\/(?:u\/\d+\/)?app\/([A-Za-z0-9_-]{8,})$/i)
    return match ? { platform: 'gemini', kind: 'conversation', conversationId: match[1] } : null
  }
  return null
}

export function adapterForPlatform(platform: AiPlatform): AiPlatformAdapter {
  return AI_PLATFORMS[platform]
}

export function adapterForUrl(url: string): AiPlatformAdapter | null {
  const target = parseAiTargetUrl(url)
  return target ? AI_PLATFORMS[target.platform] : null
}

export function displayTitleForTab(tab: BrowserTabInfo): { title: string; blank: boolean } | null {
  const target = parseAiTargetUrl(tab.url)
  if (!target) return null
  if (target.kind === 'blank') return { title: '新对话', blank: true }
  const adapter = AI_PLATFORMS[target.platform]
  const stripped = String(tab.title || '').replace(adapter.titleSuffix, '').trim()
  return { title: !stripped || DEFAULT_TITLES.has(stripped) ? '未命名对话' : stripped, blank: false }
}

export function toAiTabInfo(tab: BrowserTabInfo): AiTabInfo | null {
  const target = parseAiTargetUrl(tab.url)
  const display = displayTitleForTab(tab)
  if (!target || !display) return null
  const adapter = AI_PLATFORMS[target.platform]
  return {
    ...tab,
    platform: target.platform,
    platformName: adapter.name,
    kind: target.kind,
    conversationTitle: display.title,
    label: `${adapter.name} · ${display.title}`,
    blank: display.blank
  }
}

export function aiTabsFromTabs(tabs: BrowserTabInfo[]): AiTabInfo[] {
  return tabs.map(toAiTabInfo).filter((tab): tab is AiTabInfo => tab !== null)
}
