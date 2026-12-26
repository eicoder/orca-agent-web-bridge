// Shared Orca CLI bridge: PATH resolution, argument-array spawn (no shell), timeout and output bounds.
import { spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { JsonValue } from 'orca/worker'

export interface CliRunResult {
  ok: boolean
  executable?: string
  args: string[]
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  outputTruncated: boolean
  durationMs: number
  errorCode?: string
  errorMessage?: string
}

export interface RunOrcaOptions {
  timeoutMs?: number
  maxOutputChars?: number
  inputText?: string
}

export const DEFAULT_CLI_TIMEOUT_MS = 15000

export function jsonSafe<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

export function asJson(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue
}

export function errorInfo(err: unknown): { code?: string; message: string } {
  if (err && typeof err === 'object') {
    const record = err as { code?: unknown; message?: unknown }
    return {
      ...(typeof record.code === 'string' ? { code: record.code } : {}),
      message: typeof record.message === 'string' ? record.message : String(err)
    }
  }
  return { message: String(err) }
}

export function invalidParams(message: string): never {
  throw Object.assign(new Error(message), { code: 'invalid_params' })
}

function existingFile(candidate: string): string | null {
  try {
    return existsSync(candidate) && statSync(candidate).isFile() ? candidate : null
  } catch {
    return null
  }
}

export function resolveOrcaCli(): { executable: string; source: string } | null {
  // Env override provided by Orca sessions.
  const envCommand = process.env.ORCA_CLI_COMMAND?.trim().replace(/^"|"$/g, '')
  if (envCommand) {
    const found = existingFile(envCommand)
    if (found) return { executable: found, source: 'ORCA_CLI_COMMAND' }
  }

  const pathValue = process.env.PATH ?? process.env.Path ?? ''
  const separator = process.platform === 'win32' ? ';' : ':'
  const dirs = pathValue
    .split(separator)
    .map((part) => part.trim().replace(/^"|"$/g, ''))
    .filter(Boolean)
  const names = process.platform === 'win32' ? ['orca.exe'] : ['orca']
  for (const dir of dirs) {
    for (const name of names) {
      const found = existingFile(join(dir, name))
      if (found) return { executable: found, source: 'PATH' }
    }
  }

  const relativeCandidate = process.platform === 'win32'
    ? ['resources', 'bin', 'orca.exe']
    : ['Resources', 'bin', 'orca']
  // Orca plugin workers may not inherit an interactive PATH (especially on Windows).
  let cursor = dirname(process.execPath)
  for (let depth = 0; depth < 6; depth += 1) {
    const found = existingFile(join(cursor, ...relativeCandidate))
    if (found) return { executable: found, source: 'execPath' }
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }

  const fallbackDirs = process.platform === 'win32'
    ? [
        process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs', 'orca') : '',
        process.env.ProgramFiles ? join(process.env.ProgramFiles, 'Orca') : '',
        process.env['ProgramFiles(x86)'] ? join(process.env['ProgramFiles(x86)'], 'Orca') : ''
      ]
    : ['/Applications/Orca.app/Contents', '/opt/Orca', '/usr/lib/orca']
  for (const root of fallbackDirs) {
    if (!root) continue
    const found = existingFile(join(root, ...relativeCandidate))
    if (found) return { executable: found, source: 'install_dir' }
  }

  return null
}

export function runOrca(args: string[], options: RunOrcaOptions = {}): Promise<CliRunResult> {
  const startedAt = Date.now()
  const resolved = resolveOrcaCli()
  if (!resolved) {
    return Promise.resolve({
      ok: false,
      args,
      exitCode: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      outputTruncated: false,
      durationMs: Date.now() - startedAt,
      errorCode: 'orca_not_found_in_path',
      errorMessage: process.platform === 'win32'
        ? 'orca.exe 未找到（已检查 ORCA_CLI_COMMAND、PATH 与 Orca 安装目录）；未修改全局 PATH。'
        : 'orca 未找到（已检查 ORCA_CLI_COMMAND、PATH 与 Orca 安装目录）；未修改全局 PATH。'
    })
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS
  const maxOutputChars = options.maxOutputChars ?? 64 * 1024

  return new Promise<CliRunResult>((resolvePromise) => {
    let settled = false
    let timedOut = false
    let outputTruncated = false
    let stdout = ''
    let stderr = ''
    let child
    try {
      child = spawn(resolved.executable, args, {
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: process.env
      })
    } catch (err) {
      resolvePromise({
        ok: false,
        executable: resolved.executable,
        args,
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        outputTruncated: false,
        durationMs: Date.now() - startedAt,
        errorCode: 'spawn_failed',
        errorMessage: errorInfo(err).message
      })
      return
    }

    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill()
      } catch {
        // ignore kill errors
      }
    }, timeoutMs)

    const collect = (chunk: string, stream: 'stdout' | 'stderr') => {
      if (stream === 'stdout') {
        const remaining = maxOutputChars - stdout.length
        if (remaining <= 0) {
          outputTruncated = true
          return
        }
        if (chunk.length > remaining) {
          stdout += chunk.slice(0, remaining)
          outputTruncated = true
        } else {
          stdout += chunk
        }
      } else if (stderr.length < 16 * 1024) {
        const remaining = 16 * 1024 - stderr.length
        stderr += chunk.length > remaining ? chunk.slice(0, remaining) : chunk
      }
    }
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => collect(chunk, 'stdout'))
    child.stderr?.on('data', (chunk: string) => collect(chunk, 'stderr'))
    child.stdin?.on('error', () => undefined)
    try {
      if (options.inputText !== undefined) child.stdin?.end(options.inputText)
      else child.stdin?.end()
    } catch {
      // stdin may already be closed
    }

    const finish = (result: CliRunResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise(result)
    }

    child.on('error', (err) => {
      finish({
        ok: false,
        executable: resolved.executable,
        args,
        exitCode: null,
        stdout,
        stderr,
        timedOut,
        outputTruncated,
        durationMs: Date.now() - startedAt,
        errorCode: 'spawn_error',
        errorMessage: errorInfo(err).message
      })
    })

    child.on('close', (code, signal) => {
      finish({
        ok: code === 0 && !timedOut,
        executable: resolved.executable,
        args,
        exitCode: code,
        stdout,
        stderr,
        timedOut,
        outputTruncated,
        durationMs: Date.now() - startedAt,
        ...(timedOut
          ? { errorCode: 'timeout', errorMessage: `orca CLI 超过 ${timeoutMs}ms 未结束 (${signal ?? 'killed'})` }
          : {})
      })
    })
  })
}

export function parseCliJson(stdout: string): { parsed: Record<string, unknown> | null; parseError?: string } {
  const trimmed = stdout.trim()
  if (!trimmed) return { parsed: null, parseError: 'empty stdout' }
  try {
    const value = JSON.parse(trimmed)
    return { parsed: value && typeof value === 'object' ? (value as Record<string, unknown>) : null }
  } catch (firstErr) {
    const start = trimmed.indexOf('{')
    const end = trimmed.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try {
        const value = JSON.parse(trimmed.slice(start, end + 1))
        return { parsed: value && typeof value === 'object' ? (value as Record<string, unknown>) : null }
      } catch {
        // fall through
      }
    }
    return { parsed: null, parseError: firstErr instanceof Error ? firstErr.message : String(firstErr) }
  }
}

export function cliErrorMessage(parsed: Record<string, unknown> | null, fallback: string): string {
  const error = parsed?.error
  if (error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string') {
    return String((error as { message: string }).message)
  }
  return fallback
}

export function cliErrorInfo(parsed: Record<string, unknown> | null): {
  code?: string
  message?: string
  data?: Record<string, unknown>
} {
  const error = parsed?.error
  if (!error || typeof error !== 'object') return {}
  const record = error as { code?: unknown; message?: unknown; data?: unknown }
  return {
    ...(typeof record.code === 'string' ? { code: record.code } : {}),
    ...(typeof record.message === 'string' ? { message: record.message } : {}),
    ...(record.data && typeof record.data === 'object' ? { data: record.data as Record<string, unknown> } : {})
  }
}
