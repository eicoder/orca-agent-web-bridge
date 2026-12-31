// Secure artifact downloader: URL/redirect/size/type/path validation, Node direct fetch, orca download and page-context chunked fetch.
import { execFile } from 'node:child_process'
import { access, mkdir, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, extname, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { isWithinOrEqual } from '../files.ts'
import { evalOnBrowserPage, runOrcaDownload } from '../page-eval.ts'
import { redactSignedUrl, sanitizeUserErrorMessage, type ArtifactAdapter, type ArtifactKind } from './types.ts'

export const MAX_ARTIFACT_DOWNLOAD_BYTES = 100 * 1024 * 1024 // 100 MiB
export const MAX_ARTIFACT_PREVIEW_BYTES = 12 * 1024 * 1024 // 12 MiB
const MAX_REDIRECT_HOPS = 5
const INLINE_MAX_B64_CHARS = 1536 * 1024 // 1.5 MB base64 (~1.12 MB raw) returned inline in a single eval
const PAGE_CHUNK_CHARS = 1024 * 1024 // 1 MB base64 per chunk for larger files
const FETCH_TIMEOUT_MS = 30000

const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i

const MIME_TO_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/svg+xml': '.svg',
  'application/pdf': '.pdf',
  'text/csv': '.csv',
  'application/json': '.json',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'application/zip': '.zip',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx'
}

export function sanitizeSegment(value: string, fallback: string): string {
  const cleaned = value
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')
    .slice(0, 80)
  if (!cleaned || WINDOWS_RESERVED_RE.test(cleaned)) return fallback
  return cleaned
}

export function sanitizeFileName(rawName: string, mimeType?: string, fallbackBase = 'artifact'): string {
  const baseOnly = rawName.split(/[\\/]/).pop() || fallbackBase
  let cleaned = baseOnly
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')
    .slice(0, 140)
  if (!cleaned || WINDOWS_RESERVED_RE.test(cleaned)) cleaned = fallbackBase
  const existingExt = extname(cleaned).toLowerCase()
  if (!existingExt && mimeType) {
    const cleanMime = mimeType.split(';')[0]!.trim().toLowerCase()
    const inferred = MIME_TO_EXT[cleanMime]
    if (inferred) cleaned = `${cleaned}${inferred}`
  }
  return cleaned
}

export const DEFAULT_DOWNLOAD_DIR_NAME = 'agent-web-bridge-artifacts'

export function resolveBaseDownloadRoot(workspacePath: string | null, customDownloadDir: string | null): string {
  if (customDownloadDir && customDownloadDir.trim()) {
    return resolve(customDownloadDir.trim())
  }
  if (workspacePath && workspacePath.trim()) {
    return resolve(join(workspacePath.trim(), DEFAULT_DOWNLOAD_DIR_NAME))
  }
  return resolve(join(homedir(), 'Downloads', DEFAULT_DOWNLOAD_DIR_NAME))
}

const execFileAsync = promisify(execFile)

export function validateCustomDownloadDir(rawDir: string): { ok: true; dir: string } | { ok: false; message: string } {
  const trimmed = rawDir.trim().replace(/^"(.*)"$/, '$1')
  if (!trimmed || /[\u0000-\u001f]/.test(trimmed)) {
    return { ok: false, message: '下载目录路径无效。' }
  }
  if (!isAbsolute(trimmed)) {
    return { ok: false, message: '请填写绝对路径作为下载目录。' }
  }
  return { ok: true, dir: resolve(trimmed) }
}

/**
 * Verifies that `targetDir` is either an existing writable directory or has an existing writable ancestor.
 * Never moves or deletes existing artifacts; cleans up its own tiny probe file immediately.
 */
export async function verifyDownloadDirWritable(targetDir: string): Promise<{ ok: true; dir: string } | { ok: false; message: string }> {
  const validated = validateCustomDownloadDir(targetDir)
  if (!validated.ok) return validated
  const resolved = validated.dir

  let probeDir = resolved
  while (true) {
    try {
      const st = await stat(probeDir)
      if (!st.isDirectory()) {
        return {
          ok: false,
          message:
            probeDir === resolved
              ? '目标路径是一个文件而非文件夹，请选择有效的目录。'
              : `路径中的父级不是有效目录：${probeDir}`
        }
      }
      break
    } catch (err) {
      const code = err && typeof err === 'object' ? (err as { code?: string }).code : ''
      if (code === 'EACCES' || code === 'EPERM') {
        return { ok: false, message: `无权访问目标目录：${probeDir}` }
      }
      const parent = dirname(probeDir)
      if (parent === probeDir) {
        return { ok: false, message: '目标盘符或父目录不存在，请检查路径是否正确。' }
      }
      probeDir = parent
    }
  }

  const probeFile = join(probeDir, `.agent-web-bridge-write-check-${process.pid}-${Date.now().toString(36)}.tmp`)
  try {
    await writeFile(probeFile, 'ok', { encoding: 'utf8', flag: 'wx' })
    await unlink(probeFile).catch(() => undefined)
    return { ok: true, dir: resolved }
  } catch (err) {
    const code = err && typeof err === 'object' ? (err as { code?: string }).code : ''
    if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
      return { ok: false, message: `目标目录没有写入权限，请选择其他可写目录：${probeDir}` }
    }
    return {
      ok: false,
      message: `无法写入目标目录（${err instanceof Error ? err.message : String(err)}）。`
    }
  }
}

/**
 * Opens the OS native directory picker dialog from the trusted worker.
 * Returns `{ ok: true, cancelled: true }` when the user cancels (never modifies config).
 */
export async function pickDownloadDirNative(
  initialDir?: string,
  purpose: 'download' | 'resolution' = 'download'
): Promise<{ ok: true; cancelled: boolean; selectedPath?: string } | { ok: false; errorCode: string; message: string }> {
  const safeInit = initialDir && initialDir.trim() ? resolve(initialDir.trim()) : ''
  let validInit = ''
  if (safeInit) {
    try {
      const st = await stat(safeInit)
      if (st.isDirectory()) validInit = safeInit
    } catch {
      // ignore non-existent initialDir
    }
  }

  try {
    if (process.platform === 'win32') {
      const escapedInit = validInit.replace(/'/g, "''")
      const psScript = [
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
        'Add-Type -AssemblyName System.Windows.Forms',
        '$owner = New-Object System.Windows.Forms.Form',
        '$owner.TopMost = $true',
        '$owner.StartPosition = "Manual"',
        '$owner.Location = New-Object System.Drawing.Point(-32000, -32000)',
        '$owner.Size = New-Object System.Drawing.Size(1, 1)',
        '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
        purpose === 'resolution' ? '$dlg.Description = "选择路径解析目录"' : '$dlg.Description = "选择默认产物下载目录"',
        '$dlg.UseDescriptionForTitle = $true',
        '$dlg.ShowNewFolderButton = $true',
        '$dlg.AutoUpgradeEnabled = $true',
        ...(escapedInit ? [`$dlg.SelectedPath = '${escapedInit}'`] : []),
        '$res = $dlg.ShowDialog($owner)',
        '$owner.Dispose()',
        'if ($res -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.SelectedPath) { [Console]::Write($dlg.SelectedPath) }'
      ].join('; ')
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-STA', '-Command', psScript],
        { timeout: 180_000, encoding: 'utf8', windowsHide: true }
      )
      const picked = stdout.trim()
      if (!picked) return { ok: true, cancelled: true }
      return { ok: true, cancelled: false, selectedPath: resolve(picked) }
    }

    if (process.platform === 'darwin') {
      const title = purpose === 'resolution' ? '选择路径解析目录' : '选择默认产物下载目录'
      const script = validInit
        ? `POSIX path of (choose folder with prompt "${title}" default location POSIX file "${validInit.replace(/"/g, '\\"')}")`
        : `POSIX path of (choose folder with prompt "${title}")`
      try {
        const { stdout } = await execFileAsync('osascript', ['-e', script], { timeout: 180_000, encoding: 'utf8' })
        const picked = stdout.trim()
        if (!picked) return { ok: true, cancelled: true }
        return { ok: true, cancelled: false, selectedPath: resolve(picked) }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (/User canceled|-128/i.test(msg)) return { ok: true, cancelled: true }
        throw err
      }
    }

    // Linux fallback: zenity
    try {
      const args = ['--file-selection', '--directory', purpose === 'resolution' ? '--title=选择路径解析目录' : '--title=选择默认产物下载目录']
      if (validInit) args.push(`--filename=${validInit}/`)
      const { stdout } = await execFileAsync('zenity', args, { timeout: 180_000, encoding: 'utf8' })
      const picked = stdout.trim()
      if (!picked) return { ok: true, cancelled: true }
      return { ok: true, cancelled: false, selectedPath: resolve(picked) }
    } catch (err) {
      const code = err && typeof err === 'object' ? (err as { code?: number | string }).code : ''
      if (code === 1) return { ok: true, cancelled: true }
      return {
        ok: false,
        errorCode: 'picker_unavailable',
        message: '当前系统未检测到可用的原生目录选择器，请直接手动输入完整目录路径。'
      }
    }
  } catch (err) {
    return {
      ok: false,
      errorCode: 'picker_failed',
      message: `打开系统目录选择窗口失败：${err instanceof Error ? err.message : String(err)}`
    }
  }
}

export async function allocateUniqueSavePath(
  baseRoot: string,
  conversationId: string,
  fileName: string
): Promise<{ ok: true; sessionDir: string; filePath: string } | { ok: false; message: string }> {
  const resolvedRoot = resolve(baseRoot)
  const sessionFolder = sanitizeSegment(conversationId || 'session', 'session')
  const sessionDir = resolve(join(resolvedRoot, sessionFolder))
  if (!isWithinOrEqual(resolvedRoot, sessionDir)) {
    return { ok: false, message: '目标会话目录越界，已拒绝写入。' }
  }
  await mkdir(sessionDir, { recursive: true })

  const safeName = sanitizeFileName(fileName)
  const ext = extname(safeName)
  const stem = ext ? safeName.slice(0, -ext.length) : safeName

  for (let i = 0; i < 1000; i++) {
    const candidateName = i === 0 ? safeName : `${stem} (${i})${ext}`
    const candidatePath = resolve(join(sessionDir, candidateName))
    if (!isWithinOrEqual(sessionDir, candidatePath)) {
      return { ok: false, message: '目标文件路径越界，已拒绝写入。' }
    }
    try {
      await access(candidatePath)
      // Exists, try next numeric suffix
    } catch {
      return { ok: true, sessionDir, filePath: candidatePath }
    }
  }
  return { ok: false, message: '同名文件过多，无法分配新文件名。' }
}

export function isUnexpectedContentType(kind: ArtifactKind, contentType: string | null, fileName: string): boolean {
  if (!contentType) return false
  const mime = contentType.split(';')[0]!.trim().toLowerCase()
  if (kind === 'image') {
    if (mime === 'text/html' || mime === 'application/json' || mime === 'text/plain') return true
    if (mime && !mime.startsWith('image/') && mime !== 'application/octet-stream') return true
  } else {
    // Unless the artifact itself is an HTML file, an HTML response usually means a login/error page
    const isHtmlFile = /\.(html?|xhtml)$/i.test(fileName)
    if (!isHtmlFile && mime === 'text/html') return true
  }
  return false
}

function parseContentDispositionName(header: string | null): string | null {
  if (!header) return null
  const utf8Match = header.match(/filename\*\s*=\s*UTF-8''([^;\r\n]+)/i)
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim().replace(/^"|"$/g, ''))
    } catch {
      // fall through
    }
  }
  const plainMatch = header.match(/filename\s*=\s*"?([^";\r\n]+)"?/i)
  return plainMatch?.[1] ? plainMatch[1].trim() : null
}

export interface DirectFetchResult {
  ok: boolean
  buffer?: Buffer
  mimeType?: string
  suggestedName?: string
  sizeBytes?: number
  expired?: boolean
  errorCode?: string
  message?: string
}

export async function fetchDirectWithValidation(
  url: string,
  adapter: ArtifactAdapter,
  kind: ArtifactKind,
  fileName: string,
  maxBytes = MAX_ARTIFACT_DOWNLOAD_BYTES
): Promise<DirectFetchResult> {
  let currentUrl = url
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    const allowed = adapter.isAllowedAssetUrl(currentUrl)
    if (!allowed.ok) {
      return {
        ok: false,
        errorCode: 'url_not_allowed',
        message: sanitizeUserErrorMessage(`${allowed.reason ?? '资源地址未获授权'} (${redactSignedUrl(currentUrl)})`)
      }
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
    let response: Response
    try {
      response = await fetch(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal
      })
    } catch (err) {
      clearTimeout(timer)
      const msg = err instanceof Error ? err.message : String(err)
      return { ok: false, errorCode: 'fetch_failed', message: `下载请求失败：${msg}` }
    }
    clearTimeout(timer)

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      if (!location) {
        return { ok: false, errorCode: 'invalid_redirect', message: '重定向响应缺少目标地址。' }
      }
      try {
        currentUrl = new URL(location, currentUrl).toString()
      } catch {
        return { ok: false, errorCode: 'invalid_redirect', message: '重定向目标地址格式无效。' }
      }
      continue
    }

    if (response.status === 401 || response.status === 403 || response.status === 404 || response.status === 410) {
      return {
        ok: false,
        expired: true,
        errorCode: 'url_expired',
        message: `资源地址已失效或需要重新授权（HTTP ${response.status}）。`
      }
    }

    if (!response.ok) {
      return {
        ok: false,
        errorCode: `http_${response.status}`,
        message: `下载失败（HTTP ${response.status}）。`
      }
    }

    const contentType = response.headers.get('content-type')
    if (isUnexpectedContentType(kind, contentType, fileName)) {
      return {
        ok: false,
        expired: true,
        errorCode: 'unexpected_content_type',
        message: `响应类型异常（${contentType ?? 'unknown'}），可能已失效或重定向至登录页。`
      }
    }

    const lengthHeader = response.headers.get('content-length')
    if (lengthHeader) {
      const declared = Number(lengthHeader)
      if (Number.isFinite(declared) && declared > maxBytes) {
        return {
          ok: false,
          errorCode: 'file_too_large',
          message: `文件大小超过上限（${Math.round(maxBytes / (1024 * 1024))} MB）。`
        }
      }
    }

    const chunks: Buffer[] = []
    let total = 0
    if (response.body) {
      const reader = response.body.getReader()
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (!value) continue
          total += value.byteLength
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined)
            return {
              ok: false,
              errorCode: 'file_too_large',
              message: `文件大小超过上限（${Math.round(maxBytes / (1024 * 1024))} MB）。`
            }
          }
          chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
        }
      } catch (err) {
        return {
          ok: false,
          errorCode: 'stream_failed',
          message: `读取下载流失败：${err instanceof Error ? err.message : String(err)}`
        }
      }
    } else {
      const ab = await response.arrayBuffer()
      if (ab.byteLength > maxBytes) {
        return {
          ok: false,
          errorCode: 'file_too_large',
          message: `文件大小超过上限（${Math.round(maxBytes / (1024 * 1024))} MB）。`
        }
      }
      chunks.push(Buffer.from(ab))
      total = ab.byteLength
    }

    const buffer = Buffer.concat(chunks, total)
    const mimeType = contentType ? contentType.split(';')[0]!.trim().toLowerCase() : undefined
    const suggestedName = parseContentDispositionName(response.headers.get('content-disposition')) ?? undefined
    return {
      ok: true,
      buffer,
      ...(mimeType ? { mimeType } : {}),
      ...(suggestedName ? { suggestedName } : {}),
      sizeBytes: buffer.byteLength
    }
  }

  return { ok: false, errorCode: 'too_many_redirects', message: `重定向次数超过上限（${MAX_REDIRECT_HOPS}）。` }
}

export function isAllowedPageBlobUrl(rawUrl: string): boolean {
  return /^blob:https:\/\/(chatgpt\.com|chat\.openai\.com)\//i.test(rawUrl)
}

export function isImageDataUrl(rawUrl: string): boolean {
  return /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(rawUrl.trim())
}

const ALLOWED_DATA_URL_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif'])

function matchesImageMagicBytes(mime: string, buf: Buffer): boolean {
  if (buf.byteLength < 8) return false
  if (mime === 'image/png') {
    return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
  }
  if (mime === 'image/jpeg' || mime === 'image/jpg') {
    return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
  }
  if (mime === 'image/webp') {
    return (
      buf.byteLength >= 12 &&
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    )
  }
  if (mime === 'image/gif') {
    const head = buf.subarray(0, 6).toString('ascii')
    return head === 'GIF87a' || head === 'GIF89a'
  }
  return false
}

/**
 * Safely parses, validates MIME & binary magic bytes, enforces size limits, and decodes an image Data URL.
 * Rejects SVG/HTML/non-image Data URLs and never leaks Base64 data in error messages.
 */
export function parseAndValidateImageDataUrl(
  rawUrl: string,
  maxBytes = MAX_ARTIFACT_DOWNLOAD_BYTES
): DirectFetchResult {
  const trimmed = rawUrl.trim()
  if (!/^data:/i.test(trimmed)) {
    return { ok: false, errorCode: 'invalid_data_url', message: '图片资源格式无效。' }
  }
  const match = trimmed.match(/^data:([a-z0-9.+-]+\/[a-z0-9.+-]+)(?:;charset=[^;,]+)?;base64,([\s\S]+)$/i)
  if (!match) {
    return { ok: false, errorCode: 'unsupported_data_url', message: '仅支持标准 Base64 图片数据。' }
  }
  const rawMime = match[1]!.toLowerCase()
  const mimeType = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime
  if (!ALLOWED_DATA_URL_IMAGE_MIMES.has(rawMime)) {
    return { ok: false, errorCode: 'unsupported_image_mime', message: `不支持的图片格式（${rawMime}）。` }
  }
  const payload = match[2]!.replace(/\s+/g, '')
  if (!payload || !/^[A-Za-z0-9+/]+={0,2}$/.test(payload) || payload.length % 4 === 1) {
    return { ok: false, errorCode: 'invalid_base64', message: '图片编码数据无效，无法解码保存。' }
  }
  const estimatedBytes = Math.floor((payload.length * 3) / 4)
  if (estimatedBytes > maxBytes) {
    return {
      ok: false,
      errorCode: 'file_too_large',
      message: `图片大小超过上限（${Math.round(maxBytes / (1024 * 1024))} MB）。`
    }
  }
  const buffer = Buffer.from(payload, 'base64')
  if (buffer.byteLength === 0 || buffer.byteLength > maxBytes) {
    return { ok: false, errorCode: 'invalid_image_size', message: '图片数据为空或超过大小上限。' }
  }
  if (!matchesImageMagicBytes(mimeType, buffer)) {
    return { ok: false, errorCode: 'invalid_image_format', message: '图片文件内容与声明格式不匹配，已拒绝保存。' }
  }
  return {
    ok: true,
    buffer,
    mimeType,
    sizeBytes: buffer.byteLength
  }
}

/**
 * Returns true for ChatGPT endpoints that always require browser session cookies.
 * Skipping blind Node fetch() avoids a guaranteed 401/403 round-trip before page-context fetch.
 */
export function isCookieGatedAssetUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl)
    const host = u.hostname.toLowerCase()
    if (host === 'chatgpt.com' || host === 'chat.openai.com') {
      return /^\/backend-api\//i.test(u.pathname)
    }
    return false
  } catch {
    return false
  }
}

export async function fetchInPageChunked(options: {
  pageId: string
  expectUrl: string
  resourceUrl: string
  adapter: ArtifactAdapter
  kind: ArtifactKind
  fileName: string
  maxBytes?: number
}): Promise<DirectFetchResult> {
  const maxBytes = options.maxBytes ?? MAX_ARTIFACT_DOWNLOAD_BYTES
  const isBlob = isAllowedPageBlobUrl(options.resourceUrl)
  if (!isBlob) {
    const allowed = options.adapter.isAllowedAssetUrl(options.resourceUrl)
    if (!allowed.ok) {
      return {
        ok: false,
        errorCode: 'url_not_allowed',
        message: sanitizeUserErrorMessage(`${allowed.reason ?? '资源地址未获授权'} (${redactSignedUrl(options.resourceUrl)})`)
      }
    }
  }

  const token = `tr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  const initSpec = JSON.stringify({ url: options.resourceUrl, token, maxBytes, inlineMaxChars: INLINE_MAX_B64_CHARS })
  const initExpr = String.raw`(async () => {
    const spec = ${initSpec};
    try {
      const resp = await fetch(spec.url, { credentials: 'include' });
      if (resp.status === 401 || resp.status === 403 || resp.status === 404 || resp.status === 410) {
        return { ok: false, expired: true, errorCode: 'url_expired', message: '页内资源已失效 (HTTP ' + resp.status + ')' };
      }
      if (!resp.ok) {
        return { ok: false, errorCode: 'http_' + resp.status, message: '页内获取失败 (HTTP ' + resp.status + ')' };
      }
      const blob = await resp.blob();
      if (blob.size > spec.maxBytes) {
        return { ok: false, errorCode: 'file_too_large', message: '资源超过大小上限' };
      }
      const b64 = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const s = String(reader.result || '');
          const comma = s.indexOf(',');
          resolve(comma >= 0 ? s.slice(comma + 1) : s);
        };
        reader.onerror = () => reject(new Error('FileReader failed'));
        reader.readAsDataURL(blob);
      });
      const mimeType = blob.type || resp.headers.get('content-type') || '';
      if (b64.length <= spec.inlineMaxChars) {
        return {
          ok: true,
          inlineData: b64,
          totalChars: b64.length,
          sizeBytes: blob.size,
          mimeType
        };
      }
      const store = (window.__aiBridgeArtifactTransfers = window.__aiBridgeArtifactTransfers || {});
      store[spec.token] = b64;
      return {
        ok: true,
        token: spec.token,
        totalChars: b64.length,
        sizeBytes: blob.size,
        mimeType
      };
    } catch (err) {
      return { ok: false, errorCode: 'page_fetch_failed', message: String(err && err.message ? err.message : err) };
    }
  })()`

  const initRes = await evalOnBrowserPage(options.pageId, initExpr, {
    expectUrl: options.expectUrl,
    timeoutMs: 35000,
    maxOutputChars: INLINE_MAX_B64_CHARS + 128 * 1024
  })
  if (!initRes.ok || !initRes.value || typeof initRes.value !== 'object') {
    return {
      ok: false,
      errorCode: initRes.errorCode ?? 'page_eval_failed',
      message: initRes.message ?? '页内资源读取失败。'
    }
  }
  const initData = initRes.value as Record<string, unknown>
  if (initData.ok !== true) {
    return {
      ok: false,
      expired: initData.expired === true,
      errorCode: typeof initData.errorCode === 'string' ? initData.errorCode : 'page_fetch_failed',
      message: typeof initData.message === 'string' ? initData.message : '页内资源读取失败。'
    }
  }

  const mimeType = typeof initData.mimeType === 'string' ? initData.mimeType.split(';')[0]!.trim().toLowerCase() : undefined
  const totalChars = typeof initData.totalChars === 'number' ? initData.totalChars : 0

  if (isUnexpectedContentType(options.kind, mimeType ?? null, options.fileName)) {
    if (typeof initData.inlineData !== 'string') {
      const cleanExpr = `(() => { if (window.__aiBridgeArtifactTransfers) delete window.__aiBridgeArtifactTransfers[${JSON.stringify(token)}]; return true; })()`
      await evalOnBrowserPage(options.pageId, cleanExpr, { expectUrl: options.expectUrl, timeoutMs: 8000 }).catch(() => undefined)
    }
    return {
      ok: false,
      expired: true,
      errorCode: 'unexpected_content_type',
      message: `页内响应类型异常（${mimeType ?? 'unknown'}）。`
    }
  }

  // Fast path: inline payload returned in a single eval call (zero extra CLI spawns!)
  if (typeof initData.inlineData === 'string') {
    const buffer = Buffer.from(initData.inlineData, 'base64')
    if (buffer.byteLength > maxBytes) {
      return { ok: false, errorCode: 'file_too_large', message: '资源超过大小上限。' }
    }
    return {
      ok: true,
      buffer,
      ...(mimeType ? { mimeType } : {}),
      sizeBytes: buffer.byteLength
    }
  }

  let cleanedInline = false
  const cleanup = async () => {
    if (cleanedInline) return
    const cleanExpr = `(() => { if (window.__aiBridgeArtifactTransfers) delete window.__aiBridgeArtifactTransfers[${JSON.stringify(token)}]; return true; })()`
    await evalOnBrowserPage(options.pageId, cleanExpr, { expectUrl: options.expectUrl, timeoutMs: 8000 }).catch(() => undefined)
  }

  try {
    const parts: string[] = []
    for (let offset = 0; offset < totalChars; offset += PAGE_CHUNK_CHARS) {
      const end = Math.min(totalChars, offset + PAGE_CHUNK_CHARS)
      const isLast = end >= totalChars
      const chunkExpr = isLast
        ? `(() => { const m = window.__aiBridgeArtifactTransfers; const s = m && m[${JSON.stringify(token)}]; if (m) delete m[${JSON.stringify(token)}]; return typeof s === 'string' ? s.slice(${offset}, ${end}) : null; })()`
        : `(() => { const s = window.__aiBridgeArtifactTransfers && window.__aiBridgeArtifactTransfers[${JSON.stringify(token)}]; return typeof s === 'string' ? s.slice(${offset}, ${end}) : null; })()`
      const chunkRes = await evalOnBrowserPage(options.pageId, chunkExpr, {
        expectUrl: options.expectUrl,
        timeoutMs: 25000,
        maxOutputChars: PAGE_CHUNK_CHARS + 64 * 1024
      })
      if (isLast && chunkRes.ok) cleanedInline = true
      if (!chunkRes.ok || typeof chunkRes.value !== 'string') {
        return {
          ok: false,
          errorCode: 'chunk_read_failed',
          message: chunkRes.message ?? '页内分片读取失败。'
        }
      }
      parts.push(chunkRes.value)
    }
    const buffer = Buffer.from(parts.join(''), 'base64')
    if (buffer.byteLength > maxBytes) {
      return { ok: false, errorCode: 'file_too_large', message: '资源超过大小上限。' }
    }
    return {
      ok: true,
      buffer,
      ...(mimeType ? { mimeType } : {}),
      sizeBytes: buffer.byteLength
    }
  } finally {
    await cleanup()
  }
}

export async function downloadViaOrcaClick(options: {
  pageId: string
  expectUrl: string
  selector: string
  cleanupExpression?: string
  targetPath: string
  worktreeSelector?: string
  maxBytes?: number
}): Promise<{ ok: boolean; savedPath?: string; sizeBytes?: number; errorCode?: string; message?: string }> {
  const maxBytes = options.maxBytes ?? MAX_ARTIFACT_DOWNLOAD_BYTES
  try {
    const dl = await runOrcaDownload({
      pageId: options.pageId,
      selector: options.selector,
      path: options.targetPath,
      expectUrl: options.expectUrl,
      ...(options.worktreeSelector ? { worktreeSelector: options.worktreeSelector } : {})
    })
    if (!dl.ok) {
      return { ok: false, errorCode: dl.errorCode ?? 'orca_download_failed', message: dl.message ?? '浏览器下载失败。' }
    }
    const finalPath = dl.path || options.targetPath
    const info = await stat(finalPath)
    if (info.size > maxBytes) {
      await unlink(finalPath).catch(() => undefined)
      return { ok: false, errorCode: 'file_too_large', message: '下载文件超过大小上限，已移除。' }
    }
    return { ok: true, savedPath: finalPath, sizeBytes: info.size }
  } catch (err) {
    return {
      ok: false,
      errorCode: 'orca_download_error',
      message: err instanceof Error ? err.message : String(err)
    }
  } finally {
    if (options.cleanupExpression) {
      await evalOnBrowserPage(options.pageId, options.cleanupExpression, {
        expectUrl: options.expectUrl,
        timeoutMs: 8000
      }).catch(() => undefined)
    }
  }
}

export async function saveBufferToAllocatedPath(
  baseRoot: string,
  conversationId: string,
  fileName: string,
  mimeType: string | undefined,
  buffer: Buffer
): Promise<{ ok: true; savedPath: string; sizeBytes: number } | { ok: false; message: string }> {
  const safeName = sanitizeFileName(fileName, mimeType)
  const alloc = await allocateUniqueSavePath(baseRoot, conversationId, safeName)
  if (!alloc.ok) return alloc
  await writeFile(alloc.filePath, buffer)
  return { ok: true, savedPath: alloc.filePath, sizeBytes: buffer.byteLength }
}

/**
 * Renders a compact, IPC-safe preview data URL inside the browser page using an offscreen canvas.
 * Never alters the underlying original image used by downloadArtifacts.
 */
export async function fetchInPagePreviewDataUrl(options: {
  pageId: string
  expectUrl: string
  resourceUrl: string
  adapter: ArtifactAdapter
  maxEdge?: number
}): Promise<{ ok: boolean; dataUrl?: string; mimeType?: string; width?: number; height?: number; errorCode?: string; message?: string }> {
  const isBlob = isAllowedPageBlobUrl(options.resourceUrl)
  if (!isBlob) {
    const allowed = options.adapter.isAllowedAssetUrl(options.resourceUrl)
    if (!allowed.ok) {
      return { ok: false, errorCode: 'url_not_allowed', message: allowed.reason ?? '资源地址未获授权' }
    }
  }
  const spec = JSON.stringify({ url: options.resourceUrl, maxEdge: options.maxEdge ?? 800 })
  const expr = String.raw`(async () => {
    const spec = ${spec};
    try {
      const resp = await fetch(spec.url, { credentials: 'include' });
      if (!resp.ok) return { ok: false, errorCode: 'http_' + resp.status, message: '加载预览失败 (HTTP ' + resp.status + ')' };
      const blob = await resp.blob();
      if (!blob.type.startsWith('image/')) return { ok: false, errorCode: 'unexpected_content_type', message: '预览响应非图片类型' };
      const bmp = await createImageBitmap(blob);
      const scale = Math.min(1, spec.maxEdge / Math.max(bmp.width, bmp.height, 1));
      const w = Math.max(1, Math.round(bmp.width * scale));
      const h = Math.max(1, Math.round(bmp.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) return { ok: false, errorCode: 'canvas_failed', message: '无法创建预览画布' };
      ctx.drawImage(bmp, 0, 0, w, h);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.82);
      bmp.close();
      return { ok: true, dataUrl, mimeType: 'image/jpeg', width: bmp.width, height: bmp.height };
    } catch (err) {
      return { ok: false, errorCode: 'preview_failed', message: String(err && err.message ? err.message : err) };
    }
  })()`
  const res = await evalOnBrowserPage(options.pageId, expr, {
    expectUrl: options.expectUrl,
    timeoutMs: 25000,
    maxOutputChars: 512 * 1024
  })
  if (!res.ok || !res.value || typeof res.value !== 'object') {
    return { ok: false, errorCode: res.errorCode ?? 'preview_failed', message: res.message ?? '生成图片预览失败。' }
  }
  const data = res.value as Record<string, unknown>
  if (data.ok !== true || typeof data.dataUrl !== 'string') {
    return {
      ok: false,
      errorCode: typeof data.errorCode === 'string' ? data.errorCode : 'preview_failed',
      message: typeof data.message === 'string' ? data.message : '生成图片预览失败。'
    }
  }
  return {
    ok: true,
    dataUrl: data.dataUrl,
    mimeType: typeof data.mimeType === 'string' ? data.mimeType : 'image/jpeg',
    ...(typeof data.width === 'number' ? { width: data.width } : {}),
    ...(typeof data.height === 'number' ? { height: data.height } : {})
  }
}
