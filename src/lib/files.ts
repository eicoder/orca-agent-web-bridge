// File candidate extraction, explicit directory scanning, preview and upload-safety validation.
import { lstat, readFile, readdir, realpath, stat } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, parse, relative, resolve } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  ExtractFilesResult,
  FileAuthorizeResult,
  FileCandidate,
  FileKindLabel,
  FilePreviewResult,
  ScanDirectoryResult,
  SelectedAttachment,
  WorkspaceSummary
} from '../protocol.ts'
import { errorInfo, jsonSafe } from './cli.ts'
import { listWorkspaces } from './workspace.ts'
import { botPathConfig } from './bot-path.ts'

export const MAX_PREVIEW_BYTES = 256 * 1024
export const MAX_PREVIEW_CHARS = 120000
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024
export const MAX_TOTAL_UPLOAD_BYTES = 100 * 1024 * 1024
export const MAX_SCAN_FILES = 500
export const MAX_SCAN_SKIPPED = 100
export const MAX_EXTRACTED_CANDIDATES = 200

const PREVIEW_EXTENSIONS: Record<string, FileKindLabel> = {
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.json': 'json',
  '.txt': 'text',
  '.log': 'log',
  '.ts': 'code',
  '.tsx': 'code',
  '.mts': 'code',
  '.cts': 'code',
  '.js': 'code',
  '.jsx': 'code',
  '.mjs': 'code',
  '.cjs': 'code',
  '.py': 'code',
  '.sh': 'code',
  '.ps1': 'code',
  '.sql': 'code',
  '.yaml': 'text',
  '.yml': 'text',
  '.toml': 'text',
  '.ini': 'text',
  '.csv': 'text',
  '.tsv': 'text',
  '.xml': 'text',
  '.html': 'text',
  '.css': 'text',
  '.env': 'text'
}

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg'])
const PDF_EXTENSIONS = new Set(['.pdf'])
const ARCHIVE_EXTENSIONS = new Set(['.zip', '.7z', '.rar', '.tar', '.gz', '.tgz', '.bz2', '.xz'])
const DOCUMENT_EXTENSIONS = new Set([
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.odt',
  '.ods',
  '.odp',
  '.rtf',
  '.epub'
])

interface WorkspaceRoots {
  workspace: WorkspaceSummary
  lexicalRoot: string
  realRoot: string
}

function comparablePath(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value
}

export function isWithinOrEqual(root: string, candidate: string): boolean {
  const rel = relative(comparablePath(resolve(root)), comparablePath(resolve(candidate)))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

export function classifyFileKind(name: string): { fileType: FileKindLabel; ext: string } {
  const ext = extname(name).toLowerCase()
  const preview = PREVIEW_EXTENSIONS[ext]
  if (preview) return { fileType: preview, ext }
  if (IMAGE_EXTENSIONS.has(ext)) return { fileType: 'image', ext }
  if (PDF_EXTENSIONS.has(ext)) return { fileType: 'pdf', ext }
  if (ARCHIVE_EXTENSIONS.has(ext)) return { fileType: 'archive', ext }
  if (DOCUMENT_EXTENSIONS.has(ext)) return { fileType: 'document', ext }
  return { fileType: 'other', ext }
}

export function isPreviewableType(name: string): boolean {
  return PREVIEW_EXTENSIONS[extname(name).toLowerCase()] !== undefined
}

async function resolveWorkspaceRoots(orca: OrcaWorkerApi, workspaceId: string): Promise<WorkspaceRoots | null> {
  const workspaces = await listWorkspaces(orca)
  const workspace = workspaces.find((row) => row.id === workspaceId)
  if (!workspace) return null
  const lexicalRoot = resolve(workspace.path)
  let realRoot = lexicalRoot
  try {
    realRoot = await realpath(lexicalRoot)
  } catch {
    // workspace path may be unavailable; lexical root still defines the boundary
  }
  return { workspace, lexicalRoot, realRoot }
}

function missingCandidate(path: string, roots: WorkspaceRoots, reason: string, source?: string, label?: string): FileCandidate {
  const name = basename(path)
  const { fileType, ext } = classifyFileKind(name)
  const outsideWorkspace = !isWithinOrEqual(roots.lexicalRoot, path)
  return {
    path,
    realPath: null,
    name,
    exists: false,
    kind: 'missing',
    ext,
    size: null,
    mtimeMs: null,
    isDirectory: false,
    isRegularFile: false,
    symlink: false,
    previewable: false,
    uploadable: false,
    reason,
    outsideWorkspace,
    requiresConfirmation: outsideWorkspace,
    ...(source ? { source } : {}),
    ...(label ? { label } : {}),
    ...(fileType === 'other' && !ext ? {} : {})
  }
}

async function inspectPath(
  roots: WorkspaceRoots,
  rawPath: string,
  options: { source?: string; label?: string; allowRelative?: boolean } = {}
): Promise<FileCandidate> {
  const trimmed = normalizeLocalPathInput(rawPath)
  const candidatePath = isAbsolute(trimmed) ? resolve(trimmed) : resolve(roots.lexicalRoot, trimmed)
  const name = basename(candidatePath)
  const { fileType, ext } = classifyFileKind(name)
  const lexicalInside = isWithinOrEqual(roots.lexicalRoot, candidatePath)

  let lst
  try {
    lst = await lstat(candidatePath)
  } catch {
    return missingCandidate(candidatePath, roots, 'file_not_found', options.source, options.label)
  }

  let realCandidate: string
  try {
    realCandidate = await realpath(candidatePath)
  } catch {
    return missingCandidate(candidatePath, roots, 'broken_link_or_inaccessible', options.source, options.label)
  }

  const realInside = isWithinOrEqual(roots.realRoot, realCandidate)
  const symlink = lst.isSymbolicLink()
  const symlinkEscape = lexicalInside && !realInside
  let info
  try {
    info = await stat(realCandidate)
  } catch {
    return missingCandidate(candidatePath, roots, 'stat_failed', options.source, options.label)
  }
  const isDirectory = info.isDirectory()
  const isRegularFile = info.isFile()
  const outsideWorkspace = !lexicalInside || !realInside
  const blocked = symlinkEscape || (!isDirectory && !isRegularFile)

  if (symlinkEscape) {
    return {
      path: candidatePath,
      realPath: realCandidate,
      name,
      exists: true,
      kind: 'blocked',
      ext,
      size: isRegularFile ? info.size : null,
      mtimeMs: info.mtimeMs,
      isDirectory,
      isRegularFile,
      symlink,
      previewable: false,
      uploadable: false,
      reason: 'symlink_escape',
      outsideWorkspace: true,
      requiresConfirmation: false,
      ...(options.source ? { source: options.source } : {}),
      ...(options.label ? { label: options.label } : {})
    }
  }

  const previewType = isPreviewableType(name)
  const previewable = isRegularFile && previewType && info.size <= MAX_PREVIEW_BYTES
  const uploadable = isRegularFile && info.size <= MAX_UPLOAD_BYTES
  const kind: FileKindLabel = isDirectory ? 'directory' : fileType
  let reason: string | undefined
  if (!isDirectory && !isRegularFile) reason = 'not_regular_file'
  else if (isRegularFile && !previewable) {
    if (!previewType) reason = 'not_text_previewable'
    else if (info.size > MAX_PREVIEW_BYTES) reason = 'too_large_for_preview'
  }
  if (isRegularFile && !uploadable) reason = 'too_large_for_upload'

  return {
    path: candidatePath,
    realPath: realCandidate,
    name,
    exists: true,
    kind,
    ext,
    size: isRegularFile ? info.size : null,
    mtimeMs: info.mtimeMs,
    isDirectory,
    isRegularFile,
    symlink,
    previewable,
    uploadable,
    ...(reason ? { reason } : {}),
    outsideWorkspace,
    requiresConfirmation: outsideWorkspace && !blocked,
    ...(options.source ? { source: options.source } : {}),
    ...(options.label ? { label: options.label } : {})
  }
}

export interface PathMention {
  rawPath: string
  source: string
  label?: string
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function fileUrlToPath(value: string): string | null {
  let text = value.replace(/^file:\/\//i, '')
  if (/^localhost\//i.test(text)) text = text.slice('localhost'.length)
  text = safeDecodeURIComponent(text)
  if (/^\/[A-Za-z]:[\\/]/.test(text)) return text.slice(1).replace(/\//g, '\\')
  if (/^[A-Za-z]:[\\/]/.test(text)) return text.replace(/\//g, '\\')
  if (text.startsWith('/')) return text
  // UNC path: file://server/share -> //server/share
  return text ? `//${text}` : null
}

/**
 * Normalizes local path spellings seen in agent replies and manual input:
 * E:/a, /E:/a, E:\a, file:///E:/a, URL-encoded paths.
 */
export function normalizeLocalPathInput(raw: string): string {
  let text = raw.trim()
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    text = text.slice(1, -1).trim()
  }
  if (/^file:\/\//i.test(text)) {
    const converted = fileUrlToPath(text)
    if (converted) text = converted
  }
  if (/^\/[A-Za-z]:[\\/]/.test(text)) text = text.slice(1)
  return text
}

/**
 * Whether a reply mention is definitely an absolute local path without needing a base directory.
 * Relative mentions in a Bot Chat reply are not resolved against the project workspace because the
 * Bot's own workspace differs and the base would be ambiguous.
 */
export function isDefiniteAbsoluteLocalPath(raw: string): boolean {
  const normalized = normalizeLocalPathInput(raw)
  if (/^[A-Za-z]:[\\/]/.test(normalized)) return true
  if (/^[\\/]{2}/.test(normalized)) return true
  return process.platform !== 'win32' && normalized.startsWith('/')
}

function cleanPathText(raw: string): string {
  let text = raw.trim().replace(/^<|>$/g, '')
  text = text.replace(/[.,;:，。；：、]+$/, '')
  while (text.endsWith(')')) {
    const opens = (text.match(/\(/g) ?? []).length
    const closes = (text.match(/\)/g) ?? []).length
    if (closes <= opens) break
    text = text.slice(0, -1).replace(/[.,;:，。；：、]+$/, '')
  }
  return text
}

function looksLikeAbsoluteLocalPath(value: string): boolean {
  return (
    /^[A-Za-z]:[\\/]/.test(value) ||
    /^\\\\/.test(value) ||
    /^\/[A-Za-z]:[\\/]/.test(value) ||
    /^file:\/\//i.test(value)
  )
}

function looksLikeRelativePath(value: string): boolean {
  if (!value || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value) || value.startsWith('//')) return false
  if (value.startsWith('./') || value.startsWith('../') || value.startsWith('.\\') || value.startsWith('..\\')) return true
  if (/[\\/]/.test(value) && !value.startsWith('/')) return true
  if (/^[\w一-鿿 .-]+\.[A-Za-z0-9]{1,8}$/.test(value) && !/\s/.test(value)) return true
  return false
}

export function extractPathMentions(text: string): PathMention[] {
  const mentions: PathMention[] = []
  const push = (rawPath: string, source: string, label?: string) => {
    const cleaned = cleanPathText(rawPath)
    if (!cleaned) return
    mentions.push({ rawPath: cleaned, source, ...(label ? { label } : {}) })
  }

  let match: RegExpExecArray | null
  // 1. Markdown links: [label](target), [label](<target with spaces>), balanced parentheses in target
  const linkStarts: Array<{ labelStart: number; labelEnd: number; target: string; targetEnd: number }> = []
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '[') continue
    if (i > 0 && text[i - 1] === '\\') continue
    const labelEnd = text.indexOf(']', i + 1)
    if (labelEnd < 0) break
    if (text[labelEnd + 1] !== '(') continue
    let j = labelEnd + 2
    while (j < text.length && /\s/.test(text[j])) j++
    let target = ''
    let targetEnd = j
    if (text[j] === '<') {
      const close = text.indexOf('>', j + 1)
      if (close < 0) continue
      target = text.slice(j + 1, close).trim()
      targetEnd = close + 1
    } else {
      const targetStart = j
      let depth = 0
      let closed = false
      for (; j < text.length; j++) {
        const ch = text[j]
        if (ch === '\\' && j + 1 < text.length) {
          j++
          continue
        }
        if (ch === '\n') break
        if (ch === '(') depth++
        else if (ch === ')') {
          if (depth === 0) {
            closed = true
            break
          }
          depth--
        }
      }
      if (!closed) continue
      target = text.slice(targetStart, j).trim()
      const titleMatch = target.match(/^(.*?)\s+(?:"[^"]*"|'[^']*')\s*$/)
      if (titleMatch) target = titleMatch[1].trim()
      targetEnd = j
    }
    while (targetEnd < text.length && /\s/.test(text[targetEnd])) targetEnd++
    if (text[targetEnd] === '"' || text[targetEnd] === "'") {
      const quote = text[targetEnd]
      const quoteEnd = text.indexOf(quote, targetEnd + 1)
      if (quoteEnd < 0) continue
      targetEnd = quoteEnd + 1
      while (targetEnd < text.length && /\s/.test(text[targetEnd])) targetEnd++
    }
    if (text[targetEnd] !== ')') continue
    linkStarts.push({ labelStart: i + 1, labelEnd, target, targetEnd: targetEnd + 1 })
    i = targetEnd
  }
  for (const link of linkStarts) {
    const label = text.slice(link.labelStart, link.labelEnd)
    let target = link.target
    if (!target || target.startsWith('#')) continue
    if (/^(https?:|mailto:|data:|javascript:|tel:)/i.test(target)) continue
    if (/^file:\/\//i.test(target)) {
      const filePath = fileUrlToPath(target)
      if (filePath) push(filePath, 'file-url', label)
      continue
    }
    if (target.startsWith('//')) continue
    target = safeDecodeURIComponent(target)
    if (looksLikeAbsoluteLocalPath(target)) {
      push(target, 'markdown-link', label)
      continue
    }
    if (looksLikeRelativePath(target)) push(target, 'relative-link', label)
  }

  // 2. Bare file:// URLs
  const fileUrl = /file:\/\/\/[^\s)\]"'<>]+/gi
  while ((match = fileUrl.exec(text)) !== null) {
    const filePath = fileUrlToPath(match[0])
    if (filePath) push(filePath, 'file-url')
  }

  // 3. Inline code spans
  const codeSpan = /`([^`\n]+)`/g
  while ((match = codeSpan.exec(text)) !== null) {
    const inner = match[1].trim()
    if (!inner) continue
    if (/^file:\/\//i.test(inner)) {
      const filePath = fileUrlToPath(inner)
      if (filePath) push(filePath, 'file-url')
      continue
    }
    const decoded = safeDecodeURIComponent(inner)
    if (looksLikeAbsoluteLocalPath(decoded)) push(decoded, 'windows-path')
    else if (looksLikeRelativePath(decoded)) push(decoded, 'relative-bare')
  }

  // 4. Quoted paths (ASCII and Chinese quotation marks)
  const quoted = /"([^"\n]+)"|'([^'\n]+)'|“([^”\n]+)”|‘([^’\n]+)’/g
  while ((match = quoted.exec(text)) !== null) {
    const inner = (match[1] || match[2] || match[3] || match[4] || '').trim()
    if (!inner) continue
    if (/^file:\/\//i.test(inner)) {
      const filePath = fileUrlToPath(inner)
      if (filePath) push(filePath, 'file-url')
      continue
    }
    if (/^(https?:|mailto:|data:|javascript:)/i.test(inner)) continue
    const decoded = safeDecodeURIComponent(inner)
    if (looksLikeAbsoluteLocalPath(decoded)) push(decoded, 'windows-path')
    else if (looksLikeRelativePath(decoded)) push(decoded, 'relative-link')
  }

  // 5. Bare Windows absolute paths (spaces allowed; resolved later against the filesystem)
  const bareWindows = /(?:^|[\s(（\[{<'"`，。；：])([A-Za-z]:[\\/][^\n`'"<>|?*，。；：）】\]]+)/g
  while ((match = bareWindows.exec(text)) !== null) {
    push(match[1], 'windows-path')
  }

  // 5b. Bare Windows absolute paths with a leading slash (e.g. /E:/project/report.zip)
  const bareWindowsSlash = /(?:^|[\s(（\[{<'"`，。；：])(\/[A-Za-z]:[\\/][^\n`'"<>|?*，。；：）】\]]+)/g
  while ((match = bareWindowsSlash.exec(text)) !== null) {
    push(match[1], 'windows-path')
  }

  // 6. Bare relative paths with a separator or a leading ./ ../
  const bareRelative = /(?:^|[\s(（\[{<'"`，。；：])((?:\.{1,2}[\\/])[^\s)`'"<>|?*，。；：）】\]]+)/g
  while ((match = bareRelative.exec(text)) !== null) {
    push(match[1], 'relative-bare')
  }

  return mentions
}

async function pathExistsQuick(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

async function resolveBareWindowsWithSpaces(
  roots: WorkspaceRoots,
  mention: PathMention
): Promise<{ candidate: FileCandidate; mention: PathMention }> {
  const normalized = normalizeLocalPathInput(mention.rawPath)
  if (!/\s/.test(normalized) || !/^[A-Za-z]:[\\/]/.test(normalized)) {
    return { candidate: await inspectPath(roots, mention.rawPath, { source: mention.source, label: mention.label }), mention }
  }
  const tokens = normalized.split(/\s+/).filter(Boolean)
  for (let end = tokens.length; end >= 1; end--) {
    const attempt = tokens.slice(0, end).join(' ')
    const resolvedPath = resolve(attempt)
    if (await pathExistsQuick(resolvedPath)) {
      const candidate = await inspectPath(roots, attempt, { source: mention.source, label: mention.label })
      return { candidate, mention: { ...mention, rawPath: attempt } }
    }
  }
  return { candidate: await inspectPath(roots, mention.rawPath, { source: mention.source, label: mention.label }), mention }
}

function ambiguousRelativeCandidate(mention: PathMention): FileCandidate {
  const normalized = normalizeLocalPathInput(mention.rawPath)
  const name = basename(normalized)
  const { fileType, ext } = classifyFileKind(name)
  return {
    path: normalized,
    realPath: null,
    name,
    exists: false,
    kind: 'missing',
    ext,
    size: null,
    mtimeMs: null,
    isDirectory: false,
    isRegularFile: false,
    symlink: false,
    previewable: false,
    uploadable: false,
    reason: 'relative_base_ambiguous',
    outsideWorkspace: false,
    requiresConfirmation: false,
    source: mention.source,
    ...(mention.label ? { label: mention.label } : {}),
    ...(fileType === 'other' && !ext ? {} : {})
  }
}

export async function extractFilesFromText(
  orca: OrcaWorkerApi,
  input: { workspaceId?: unknown; text?: unknown; sourceKind?: unknown; botChat?: unknown } | undefined
): Promise<ExtractFilesResult> {
  const startedAt = Date.now()
  const workspaceId = typeof input?.workspaceId === 'string' ? input.workspaceId.trim() : ''
  if (!workspaceId) {
    return jsonSafe({ ok: false, code: 'invalid_params', message: 'workspaceId 不能为空。', workspaceId: '', candidates: [], durationMs: 0 })
  }
  if (typeof input?.text !== 'string') {
    return jsonSafe({ ok: false, code: 'invalid_params', message: 'text 必须是字符串。', workspaceId, candidates: [], durationMs: Date.now() - startedAt })
  }
  const sourceKind: 'workspace-agent' | 'bot-chat' = input?.sourceKind === 'bot-chat' ? 'bot-chat' : 'workspace-agent'
  const roots = await resolveWorkspaceRoots(orca, workspaceId)
  if (!roots) {
    return jsonSafe({ ok: false, code: 'workspace_not_found', message: '工作区不在 workspace.list 中。', workspaceId, candidates: [], durationMs: Date.now() - startedAt })
  }
  const mentions = extractPathMentions(input.text)
  const config = sourceKind === 'bot-chat' && input.botChat ? await botPathConfig(orca, { botChat: input.botChat }) : null
  const base = config?.valid && config.path ? config.path : null
  const candidates: FileCandidate[] = []
  const warnings: string[] = []
  const seen = new Set<string>()
  for (const mention of mentions) {
    if (candidates.length >= MAX_EXTRACTED_CANDIDATES) break
    const normalizedMention = normalizeLocalPathInput(mention.rawPath)
    const absolute = isDefiniteAbsoluteLocalPath(mention.rawPath)
    // Globs and implementation directories are references, never automatic attachments.
    if (/[*?]|\{[^{}]*,[^{}]*\}/.test(normalizedMention) || /(?:^|[\\/])(?:node_modules|\.git|\.orca)(?:[\\/]|$)/i.test(normalizedMention)) continue
    const line = input.text.split(/\r?\n/).find(line => line.includes(mention.rawPath)) || ''
    const context = line.split(/[；;。]/).find(part => part.includes(mention.rawPath)) || line
    const fileContext = /文件|附件|报告|路径|配置|file|attachment|report|config|path/i.test(context) || mention.source.includes('link')
    const methodContext = /方法|调用|函数|method|call|function/i.test(context)
    const pathFeature = /[\\/]/.test(normalizedMention)
    if (!absolute && !pathFeature && (methodContext && !fileContext || !fileContext && !base && sourceKind === 'bot-chat')) continue
    if (sourceKind === 'bot-chat' && !absolute && !base) {
      const candidate = ambiguousRelativeCandidate(mention)
      const dedupeKey = `relative:${comparablePath(resolve(candidate.path))}`
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey)
        candidates.push(candidate)
      }
      continue
    }
    const resolved =
      /^[A-Za-z]:[\\/]/.test(normalizedMention) && /\s/.test(normalizedMention)
        ? await resolveBareWindowsWithSpaces(roots, mention)
        : {
            candidate: await inspectPath(roots, base && !absolute ? resolve(base, normalizedMention) : mention.rawPath, { source: mention.source, label: mention.label }),
            mention
          }
    const candidate = resolved.candidate
    if (base && !absolute && candidate.realPath) {
      const realBase = await realpath(base)
      if (isWithinOrEqual(base, candidate.path) && !isWithinOrEqual(realBase, candidate.realPath)) {
        candidate.kind = 'blocked'
        candidate.reason = 'symlink_escape'
        candidate.uploadable = false
        candidate.previewable = false
        candidate.requiresConfirmation = false
      }
    }
    if (!candidate.exists && !fileContext && mention.source === 'relative-bare' && !/^\.\.?[\\/]/.test(mention.rawPath)) continue
    const dedupeKey = comparablePath(candidate.exists && candidate.realPath ? candidate.realPath : resolve(candidate.path))
    if (seen.has(dedupeKey)) {
      const existing = candidates.find(
        (item) => comparablePath(item.exists && item.realPath ? item.realPath : resolve(item.path)) === dedupeKey
      )
      if (existing && !existing.label && mention.label) existing.label = mention.label
      continue
    }
    seen.add(dedupeKey)
    candidate.source = mention.source
    if (mention.label && !candidate.label) candidate.label = mention.label
    candidates.push(candidate)
  }
  const ambiguousCount = candidates.filter(file => file.reason === 'relative_base_ambiguous').length
  if (ambiguousCount) warnings.push(`部分相对路径解析基准不明确（${ambiguousCount} 项）`)
  return jsonSafe({
    ok: true,
    workspaceId,
    sourceKind,
    relativeBase: sourceKind === 'bot-chat' ? base ? 'manual' : 'ambiguous' : 'workspace',
    resolution: config,
    ...(warnings.length ? { warnings } : {}),
    candidates,
    durationMs: Date.now() - startedAt
  })
}

export async function scanDirectory(
  orca: OrcaWorkerApi,
  input: { workspaceId?: unknown; dir?: unknown } | undefined
): Promise<ScanDirectoryResult> {
  const startedAt = Date.now()
  const workspaceId = typeof input?.workspaceId === 'string' ? input.workspaceId.trim() : ''
  if (!workspaceId) {
    return jsonSafe({ ok: false, code: 'invalid_params', message: 'workspaceId 不能为空。', workspaceId: '', files: [], skipped: [], durationMs: 0 })
  }
  const roots = await resolveWorkspaceRoots(orca, workspaceId)
  if (!roots) {
    return jsonSafe({ ok: false, code: 'workspace_not_found', message: '工作区不在 workspace.list 中。', workspaceId, files: [], skipped: [], durationMs: Date.now() - startedAt })
  }
  if (typeof input?.dir !== 'string' || input.dir.trim() === '') {
    return jsonSafe({ ok: false, code: 'invalid_directory', message: '请输入要查看的目录路径。', workspaceId, files: [], skipped: [], durationMs: Date.now() - startedAt })
  }
  const trimmed = input.dir.trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1')
  if (!isAbsolute(trimmed)) {
    return jsonSafe({ ok: false, code: 'directory_not_absolute', message: '目录路径必须是绝对路径。', workspaceId, files: [], skipped: [], durationMs: Date.now() - startedAt })
  }
  const resolvedDir = resolve(trimmed)
  if (parse(resolvedDir).root === resolvedDir) {
    return jsonSafe({ ok: false, code: 'directory_root_refused', message: '拒绝扫描磁盘根目录或文件系统根目录。', workspaceId, files: [], skipped: [], durationMs: Date.now() - startedAt })
  }
  let realDir: string
  try {
    realDir = await realpath(resolvedDir)
  } catch {
    return jsonSafe({ ok: false, code: 'directory_not_found', message: `目录不存在或无法解析真实路径：${resolvedDir}`, workspaceId, files: [], skipped: [], durationMs: Date.now() - startedAt })
  }
  try {
    const dirInfo = await stat(realDir)
    if (!dirInfo.isDirectory()) {
      return jsonSafe({ ok: false, code: 'not_a_directory', message: `指定路径不是目录：${realDir}`, workspaceId, files: [], skipped: [], durationMs: Date.now() - startedAt })
    }
  } catch (err) {
    return jsonSafe({ ok: false, code: 'directory_not_found', message: `无法读取目录信息：${errorInfo(err).message}`, workspaceId, files: [], skipped: [], durationMs: Date.now() - startedAt })
  }
  let entries
  try {
    entries = await readdir(realDir, { withFileTypes: true })
  } catch (err) {
    return jsonSafe({ ok: false, code: 'scan_failed', message: `readdir 失败：${errorInfo(err).message}`, workspaceId, files: [], skipped: [], durationMs: Date.now() - startedAt })
  }
  const files: FileCandidate[] = []
  const skipped: { name: string; reason: string }[] = []
  const skip = (name: string, reason: string) => {
    if (skipped.length < MAX_SCAN_SKIPPED) skipped.push({ name, reason })
  }
  for (const entry of entries) {
    if (files.length >= MAX_SCAN_FILES) {
      skip(entry.name, 'list_limit_reached')
      continue
    }
    const fullPath = join(resolvedDir, entry.name)
    let entryReal: string
    try {
      entryReal = await realpath(fullPath)
    } catch {
      skip(entry.name, 'broken_or_inaccessible')
      continue
    }
    if (!isWithinOrEqual(realDir, entryReal)) {
      skip(entry.name, 'symlink_escape')
      continue
    }
    if (entry.isDirectory()) {
      skip(entry.name, 'directory_not_scanned')
      continue
    }
    if (!entry.isFile() && !entry.isSymbolicLink()) {
      skip(entry.name, 'not_regular_file')
      continue
    }
    const candidate = await inspectPath(roots, fullPath, { source: 'scan' })
    if (!candidate.exists || candidate.kind === 'blocked' || !candidate.isRegularFile) {
      skip(entry.name, candidate.reason ?? 'not_regular_file')
      continue
    }
    files.push(candidate)
  }
  files.sort((a, b) => a.name.localeCompare(b.name))
  return jsonSafe({ ok: true, workspaceId, dir: resolvedDir, realDir, files, skipped, durationMs: Date.now() - startedAt })
}

export async function authorizeFile(
  orca: OrcaWorkerApi,
  input: { workspaceId?: unknown; path?: unknown; confirmOutside?: unknown; source?: unknown; label?: unknown } | undefined
): Promise<FileAuthorizeResult> {
  const workspaceId = typeof input?.workspaceId === 'string' ? input.workspaceId.trim() : ''
  if (!workspaceId) return { status: 'error', code: 'invalid_params', message: 'workspaceId 不能为空。' }
  if (typeof input?.path !== 'string' || input.path.trim() === '') {
    return { status: 'error', code: 'invalid_params', message: '文件路径不能为空。' }
  }
  const roots = await resolveWorkspaceRoots(orca, workspaceId)
  if (!roots) return { status: 'error', code: 'workspace_not_found', message: '工作区不在 workspace.list 中。' }
  const candidate = await inspectPath(roots, input.path, {
    source: typeof input.source === 'string' ? input.source : 'manual',
    label: typeof input.label === 'string' ? input.label : undefined
  })
  if (!candidate.exists || candidate.kind === 'blocked' || !candidate.isRegularFile) {
    return {
      status: 'error',
      code: candidate.reason ?? 'not_regular_file',
      message: candidate.kind === 'missing' ? `文件不存在：${candidate.path}` : candidate.kind === 'blocked' ? `路径被安全策略拒绝：${candidate.reason ?? 'blocked'}` : `目标不是常规文件：${candidate.path}`,
      candidate
    }
  }
  if (candidate.outsideWorkspace && input?.confirmOutside !== true) {
    return {
      status: 'confirmation_required',
      candidate,
      message: '该文件位于当前工作区之外，必须由用户明确确认后才能添加为附件或读取。'
    }
  }
  if (!candidate.realPath) {
    return { status: 'error', code: 'missing_real_path', message: '无法解析文件真实路径。', candidate }
  }
  const attachment: SelectedAttachment = {
    path: candidate.path,
    realPath: candidate.realPath,
    name: candidate.name,
    size: candidate.size ?? 0,
    mtimeMs: candidate.mtimeMs ?? 0,
    outsideWorkspace: candidate.outsideWorkspace,
    confirmedOutside: candidate.outsideWorkspace ? true : false,
    fileType: candidate.isDirectory ? 'other' : (candidate.kind as SelectedAttachment['fileType']),
    addedAt: Date.now(),
    source: input.source === 'manual' ? 'manual' : 'auto'
  }
  return jsonSafe({ status: 'ok', candidate, attachment })
}

export async function previewFile(
  orca: OrcaWorkerApi,
  input: { workspaceId?: unknown; path?: unknown; confirmOutside?: unknown } | undefined
): Promise<FilePreviewResult> {
  const workspaceId = typeof input?.workspaceId === 'string' ? input.workspaceId.trim() : ''
  if (!workspaceId) return { status: 'error', code: 'invalid_params', message: 'workspaceId 不能为空。' }
  if (typeof input?.path !== 'string' || input.path.trim() === '') {
    return { status: 'error', code: 'invalid_params', message: '文件路径不能为空。' }
  }
  const roots = await resolveWorkspaceRoots(orca, workspaceId)
  if (!roots) return { status: 'error', code: 'workspace_not_found', message: '工作区不在 workspace.list 中。' }
  const candidate = await inspectPath(roots, input.path, {})
  if (!candidate.exists || candidate.kind === 'blocked' || !candidate.isRegularFile) {
    return {
      status: 'error',
      code: candidate.reason ?? 'not_regular_file',
      message: candidate.kind === 'missing' ? `文件不存在：${candidate.path}` : candidate.kind === 'blocked' ? `拒绝读取路径逃逸文件：${candidate.reason ?? 'blocked'}` : `目标不是常规文件：${candidate.path}`,
      file: candidate
    }
  }
  if (candidate.outsideWorkspace && input?.confirmOutside !== true) {
    return {
      status: 'confirmation_required',
      file: candidate,
      message: '该文件位于当前工作区之外，必须由用户明确确认后才能读取。'
    }
  }
  if (!candidate.realPath) return { status: 'error', code: 'missing_real_path', message: '无法解析文件真实路径。', file: candidate }
  if (!isPreviewableType(candidate.name)) {
    return { status: 'error', code: 'not_previewable', message: '该文件类型不支持文本预览，但仍可作为附件上传（如大小允许）。', file: candidate }
  }
  if (!candidate.previewable || (candidate.size ?? 0) > MAX_PREVIEW_BYTES) {
    return { status: 'error', code: 'too_large_for_preview', message: `文件超过预览大小限制（${MAX_PREVIEW_BYTES} 字节），无法文本预览；仍可作为附件上传（如大小允许）。`, file: candidate }
  }
  let content: string
  try {
    content = await readFile(candidate.realPath, 'utf8')
  } catch (err) {
    return { status: 'error', code: 'read_failed', message: `读取失败：${errorInfo(err).message}`, file: candidate }
  }
  if (content.includes('\u0000')) {
    return { status: 'error', code: 'not_text_previewable', message: '文件内容看起来是二进制，不支持文本预览。', file: candidate }
  }
  const truncated = content.length > MAX_PREVIEW_CHARS
  const kind = PREVIEW_EXTENSIONS[candidate.ext] ?? 'text'
  const previewKind: 'markdown' | 'json' | 'text' | 'code' =
    kind === 'markdown' ? 'markdown' : kind === 'json' ? 'json' : kind === 'code' ? 'code' : 'text'
  return jsonSafe({
    status: 'ok',
    file: candidate,
    previewKind,
    content: truncated ? content.slice(0, MAX_PREVIEW_CHARS) : content,
    truncated
  })
}

export interface AttachmentValidation {
  ok: boolean
  code?: string
  message?: string
  candidate?: FileCandidate
  attachment?: SelectedAttachment
}

export async function validateAttachmentForUpload(
  roots: WorkspaceRoots,
  attachment: SelectedAttachment
): Promise<AttachmentValidation> {
  const candidate = await inspectPath(roots, attachment.realPath, {})
  if (!candidate.exists) {
    return { ok: false, code: 'attachment_missing', message: `附件不存在：${attachment.path}`, candidate }
  }
  if (candidate.kind === 'blocked') {
    return { ok: false, code: candidate.reason ?? 'symlink_escape', message: `附件路径被安全策略拒绝：${attachment.path}`, candidate }
  }
  if (!candidate.isRegularFile) {
    return { ok: false, code: 'not_a_file', message: `附件不是常规文件：${attachment.path}`, candidate }
  }
  if (!candidate.realPath) {
    return { ok: false, code: 'missing_real_path', message: `无法解析附件真实路径：${attachment.path}`, candidate }
  }
  if (comparablePath(candidate.realPath) !== comparablePath(attachment.realPath)) {
    return { ok: false, code: 'attachment_path_changed', message: `附件真实路径已变化，请重新添加：${attachment.name}`, candidate }
  }
  if (candidate.outsideWorkspace && !attachment.confirmedOutside) {
    return { ok: false, code: 'outside_confirmation_required', message: `目录外附件缺少明确授权：${attachment.name}`, candidate }
  }
  if ((candidate.size ?? 0) !== attachment.size || (candidate.mtimeMs ?? 0) !== attachment.mtimeMs) {
    return { ok: false, code: 'attachment_changed', message: `附件在选中后发生变化（大小或修改时间不一致），请重新添加确认：${attachment.name}`, candidate }
  }
  if ((candidate.size ?? 0) > MAX_UPLOAD_BYTES) {
    return { ok: false, code: 'attachment_too_large', message: `附件超过 ${MAX_UPLOAD_BYTES} 字节限制：${attachment.name}`, candidate }
  }
  if (!candidate.uploadable) {
    return { ok: false, code: 'attachment_not_uploadable', message: `附件不可上传：${attachment.name} (${candidate.reason ?? 'unsupported'})`, candidate }
  }
  return { ok: true, candidate, attachment: { ...attachment, path: candidate.path, realPath: candidate.realPath, name: candidate.name, size: candidate.size ?? 0, mtimeMs: candidate.mtimeMs ?? 0 } }
}

export async function validateAttachmentsForUpload(
  orca: OrcaWorkerApi,
  workspaceId: string,
  attachments: SelectedAttachment[]
): Promise<
  | { ok: true; roots: WorkspaceRoots; attachments: SelectedAttachment[]; totalBytes: number }
  | { ok: false; code: string; message: string; failures: { path: string; name: string; message: string }[] }
> {
  const roots = await resolveWorkspaceRoots(orca, workspaceId)
  if (!roots) return { ok: false, code: 'workspace_not_found', message: '工作区不在 workspace.list 中。', failures: [] }
  if (!Array.isArray(attachments) || attachments.length > 50) {
    return { ok: false, code: 'invalid_params', message: '附件列表无效或超过 50 项。', failures: [] }
  }
  const failures: { path: string; name: string; message: string }[] = []
  const valid: SelectedAttachment[] = []
  let totalBytes = 0
  const seen = new Set<string>()
  for (const raw of attachments) {
    const attachment = normalizeAttachmentForUpload(raw)
    if (!attachment) {
      failures.push({ path: String((raw as { path?: unknown })?.path ?? ''), name: String((raw as { name?: unknown })?.name ?? ''), message: '附件记录格式无效' })
      continue
    }
    const key = comparablePath(attachment.realPath)
    if (seen.has(key)) continue
    seen.add(key)
    const check = await validateAttachmentForUpload(roots, attachment)
    if (!check.ok) {
      failures.push({ path: attachment.path, name: attachment.name, message: check.message ?? '附件无效' })
      continue
    }
    totalBytes += attachment.size
    valid.push(check.attachment ?? attachment)
  }
  if (failures.length > 0) {
    return { ok: false, code: 'attachments_invalid', message: failures.map((f) => f.message).join('；'), failures }
  }
  if (totalBytes > MAX_TOTAL_UPLOAD_BYTES) {
    return { ok: false, code: 'attachments_total_too_large', message: `附件总大小超过 ${MAX_TOTAL_UPLOAD_BYTES} 字节限制。`, failures: [] }
  }
  return { ok: true, roots, attachments: valid, totalBytes }
}

function normalizeAttachmentForUpload(raw: unknown): SelectedAttachment | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  if (typeof record.path !== 'string' || !record.path.trim()) return null
  if (typeof record.realPath !== 'string' || !record.realPath.trim()) return null
  if (typeof record.name !== 'string' || !record.name.trim()) return null
  if (typeof record.size !== 'number' || !Number.isFinite(record.size)) return null
  if (typeof record.mtimeMs !== 'number' || !Number.isFinite(record.mtimeMs)) return null
  if (typeof record.outsideWorkspace !== 'boolean' || typeof record.confirmedOutside !== 'boolean') return null
  if (typeof record.addedAt !== 'number') return null
  const kind = record.fileType
  if (typeof kind !== 'string' || !['markdown', 'json', 'text', 'code', 'log', 'image', 'pdf', 'archive', 'document', 'other'].includes(kind)) {
    return null
  }
  return {
    path: record.path,
    realPath: record.realPath,
    name: record.name,
    size: record.size,
    mtimeMs: record.mtimeMs,
    outsideWorkspace: record.outsideWorkspace,
    confirmedOutside: record.confirmedOutside,
    fileType: kind as SelectedAttachment['fileType'],
    addedAt: record.addedAt,
    source: record.source === 'manual' ? 'manual' : 'auto'
  }
}

export async function getWorkspaceRoots(orca: OrcaWorkerApi, workspaceId: string): Promise<WorkspaceRoots | null> {
  return resolveWorkspaceRoots(orca, workspaceId)
}
