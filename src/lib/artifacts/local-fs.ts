// Safe local file & folder operations for Artifact Manager.
// Uses argument-array execFile (never shell concatenation), validates real paths, and blocks direct execution of high-risk files.
import { spawn } from 'node:child_process'
import { lstat, mkdir, realpath, stat } from 'node:fs/promises'
import { dirname, extname, isAbsolute, resolve } from 'node:path'
import { verifyDownloadDirWritable } from './downloader.ts'

/**
 * Safe file extensions allowed for direct "Open file" with OS default viewer.
 * Unknown, script, executable, or active-content extensions (including .exe, .ps1, .bat, .js, .sh, .html, .svg)
 * are NOT directly launched and can only be inspected via "所在目录".
 */
export const SAFE_OPEN_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
  '.ico',
  '.tif',
  '.tiff',
  '.avif',
  '.pdf',
  '.txt',
  '.md',
  '.markdown',
  '.csv',
  '.tsv',
  '.json',
  '.yaml',
  '.yml',
  '.xml',
  '.log',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.rtf',
  '.mp3',
  '.wav',
  '.ogg',
  '.m4a',
  '.mp4',
  '.webm',
  '.mov'
])

/**
 * Legacy export kept for test/caller compatibility: returns `blocked: true` whenever a file
 * is NOT in the safe-open allowlist (defense-in-depth allowlist model).
 */
export function isHighRiskLocalFile(filePath: string): { blocked: boolean; ext: string } {
  const ext = extname(filePath.trim()).toLowerCase()
  return { blocked: !ext || !SAFE_OPEN_EXTENSIONS.has(ext), ext }
}

export interface LocalFsActionResult {
  ok: boolean
  path?: string
  missing?: boolean
  canCreate?: boolean
  blocked?: boolean
  errorCode?: string
  message: string
}

function validateSafeAbsolutePath(rawPath: string): { ok: true; resolved: string } | { ok: false; message: string } {
  const trimmed = rawPath.trim()
  if (!trimmed || /[\u0000-\u001f]/.test(trimmed)) {
    return { ok: false, message: '本地路径无效。' }
  }
  if (!isAbsolute(trimmed)) {
    return { ok: false, message: '仅允许操作有效的本地绝对路径。' }
  }
  return { ok: true, resolved: resolve(trimmed) }
}

async function runNativeOpen(command: string, args: string[]): Promise<void> {
  await new Promise<void>((resolvePromise, rejectPromise) => {
    let settled = false
    const finish = (err?: Error) => {
      if (settled) return
      settled = true
      if (err) rejectPromise(err)
      else resolvePromise()
    }
    try {
      const child = spawn(command, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: false
      })
      child.once('error', (err) => finish(err))
      child.once('spawn', () => {
        child.unref()
        // Allow immediate startup errors to surface briefly, then return cleanly
        setTimeout(() => finish(), 120)
      })
    } catch (err) {
      finish(err instanceof Error ? err : new Error(String(err)))
    }
  })
}

/**
 * Opens an existing local directory (or creates it ONLY when `createIfMissing` is explicitly true).
 * When missing and `allowCreatePrompt` is true, returns `missing: true, canCreate: true` so the UI can ask the user.
 */
export async function openLocalDirectory(
  rawDir: string,
  options: { createIfMissing?: boolean; allowCreatePrompt?: boolean } = {}
): Promise<LocalFsActionResult> {
  const checked = validateSafeAbsolutePath(rawDir)
  if (!checked.ok) {
    return { ok: false, errorCode: 'invalid_path', message: checked.message }
  }

  let targetDir = checked.resolved
  try {
    const st = await stat(targetDir)
    if (!st.isDirectory()) {
      return { ok: false, errorCode: 'not_directory', message: '目标路径不是有效的文件夹。' }
    }
    targetDir = await realpath(targetDir)
  } catch {
    if (!options.createIfMissing) {
      if (options.allowCreatePrompt) {
        return {
          ok: false,
          missing: true,
          canCreate: true,
          path: targetDir,
          errorCode: 'dir_missing',
          message: '默认下载目录尚未创建。'
        }
      }
      return {
        ok: false,
        missing: true,
        canCreate: false,
        path: targetDir,
        errorCode: 'dir_missing',
        message: '下载目录不存在或无法访问，请检查路径或重新选择。'
      }
    }
    const writable = await verifyDownloadDirWritable(targetDir)
    if (!writable.ok) {
      return { ok: false, path: targetDir, errorCode: 'dir_not_writable', message: writable.message }
    }
    await mkdir(targetDir, { recursive: true })
    targetDir = await realpath(targetDir)
  }

  try {
    if (process.platform === 'win32') {
      await runNativeOpen('explorer.exe', [targetDir])
    } else if (process.platform === 'darwin') {
      await runNativeOpen('open', [targetDir])
    } else {
      await runNativeOpen('xdg-open', [targetDir])
    }
    return { ok: true, path: targetDir, message: '已打开文件夹' }
  } catch (err) {
    return {
      ok: false,
      path: targetDir,
      errorCode: 'open_dir_failed',
      message: `打开文件夹失败：${err instanceof Error ? err.message : String(err)}`
    }
  }
}

/**
 * Opens a downloaded local artifact file using the OS default application.
 * Blocks direct execution of high-risk executable/script files.
 */
export async function openLocalFile(rawFilePath: string): Promise<LocalFsActionResult> {
  const checked = validateSafeAbsolutePath(rawFilePath)
  if (!checked.ok) {
    return { ok: false, errorCode: 'invalid_path', message: checked.message }
  }

  let targetFile: string
  try {
    const lst = await lstat(checked.resolved)
    if (lst.isSymbolicLink()) {
      return {
        ok: false,
        blocked: true,
        errorCode: 'symlink_blocked',
        message: '安全限制：不支持直接打开符号链接文件，请通过「所在目录」查看。'
      }
    }
    const st = await stat(checked.resolved)
    if (!st.isFile()) {
      return { ok: false, missing: true, errorCode: 'not_file', message: '目标路径不是有效文件。' }
    }
    targetFile = await realpath(checked.resolved)
  } catch {
    return {
      ok: false,
      missing: true,
      errorCode: 'file_missing',
      message: '本地文件不存在或已被移动，可点击「重新下载」获取。'
    }
  }

  const risk = isHighRiskLocalFile(targetFile)
  if (risk.blocked) {
    return {
      ok: false,
      path: targetFile,
      blocked: true,
      errorCode: 'high_risk_file_blocked',
      message: `安全限制：不支持直接打开 ${risk.ext || '未知类型'} 文件，请通过「所在目录」查看。`
    }
  }

  try {
    if (process.platform === 'win32') {
      // rundll32 url.dll,FileProtocolHandler opens the file with its registered Windows app without shell parsing
      await runNativeOpen('rundll32.exe', ['url.dll,FileProtocolHandler', targetFile])
    } else if (process.platform === 'darwin') {
      await runNativeOpen('open', [targetFile])
    } else {
      await runNativeOpen('xdg-open', [targetFile])
    }
    return { ok: true, path: targetFile, message: '已打开文件' }
  } catch (err) {
    return {
      ok: false,
      path: targetFile,
      errorCode: 'open_file_failed',
      message: `打开文件失败：${err instanceof Error ? err.message : String(err)}`
    }
  }
}

/**
 * Opens the containing folder of a downloaded artifact and highlights/selects the file when supported.
 */
export async function revealLocalFileInFolder(rawFilePath: string): Promise<LocalFsActionResult> {
  const checked = validateSafeAbsolutePath(rawFilePath)
  if (!checked.ok) {
    return { ok: false, errorCode: 'invalid_path', message: checked.message }
  }

  let fileExists = false
  let targetFile = checked.resolved
  try {
    const st = await stat(checked.resolved)
    if (st.isFile()) {
      fileExists = true
      targetFile = await realpath(checked.resolved)
    }
  } catch {
    fileExists = false
  }

  if (!fileExists) {
    const parentDir = dirname(checked.resolved)
    try {
      const pst = await stat(parentDir)
      if (pst.isDirectory()) {
        return {
          ok: false,
          missing: true,
          path: checked.resolved,
          errorCode: 'file_missing',
          message: '原文件已不存在或被移动，可点击「重新下载」获取。'
        }
      }
    } catch {
      // fall through
    }
    return {
      ok: false,
      missing: true,
      path: checked.resolved,
      errorCode: 'file_missing',
      message: '本地文件及所在目录不存在，可点击「重新下载」获取。'
    }
  }

  try {
    if (process.platform === 'win32') {
      await runNativeOpen('explorer.exe', [`/select,${targetFile}`])
    } else if (process.platform === 'darwin') {
      await runNativeOpen('open', ['-R', targetFile])
    } else {
      await runNativeOpen('xdg-open', [dirname(targetFile)])
    }
    return { ok: true, path: targetFile, message: '已打开所在目录' }
  } catch (err) {
    return {
      ok: false,
      path: targetFile,
      errorCode: 'reveal_failed',
      message: `打开所在目录失败：${err instanceof Error ? err.message : String(err)}`
    }
  }
}
