// Shared Orca browser page evaluation and download CLI helpers (no shell, URL-guarded).
import { cliErrorInfo, parseCliJson, runOrca, type RunOrcaOptions } from './cli.ts'

export interface PageEvalResult {
  ok: boolean
  value?: unknown
  origin?: string
  errorCode?: string
  message?: string
}

export interface PageDownloadResult {
  ok: boolean
  path?: string
  checkedUrl?: string
  browserPageId?: string
  downloadedFilename?: string
  errorCode?: string
  message?: string
}

export function parseEvalValue(raw: unknown): unknown {
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw)
    } catch {
      return raw
    }
  }
  return raw
}

export async function evalOnBrowserPage(
  pageId: string,
  expression: string,
  options: {
    expectUrl?: string
    timeoutMs?: number
    maxOutputChars?: number
  } = {}
): Promise<PageEvalResult> {
  const args = ['eval', '--page', pageId, '--expression', expression]
  if (options.expectUrl) args.push('--expect-url', options.expectUrl)
  args.push('--json')
  const runOptions: RunOrcaOptions = {
    timeoutMs: options.timeoutMs ?? 20000,
    maxOutputChars: options.maxOutputChars ?? 256 * 1024
  }
  const run = await runOrca(args, runOptions)
  const { parsed, parseError } = parseCliJson(run.stdout)
  if (!run.ok || parseError || !parsed || parsed.ok === false) {
    const info = cliErrorInfo(parsed)
    return {
      ok: false,
      errorCode: run.errorCode ?? info.code ?? (parseError ? 'invalid_json' : 'cli_failed'),
      message: info.message ?? run.errorMessage ?? run.stderr.trim() ?? parseError ?? 'orca eval 执行失败。'
    }
  }
  const result = parsed.result && typeof parsed.result === 'object' ? (parsed.result as Record<string, unknown>) : {}
  return {
    ok: true,
    value: parseEvalValue(result.result),
    ...(typeof result.origin === 'string' ? { origin: result.origin } : {})
  }
}

export async function runOrcaDownload(options: {
  pageId: string
  selector: string
  path: string
  expectUrl?: string
  worktreeSelector?: string
  timeoutMs?: number
}): Promise<PageDownloadResult> {
  const args = ['download', '--page', options.pageId, '--selector', options.selector, '--path', options.path]
  if (options.expectUrl) args.push('--expect-url', options.expectUrl)
  if (options.worktreeSelector) args.push('--worktree', options.worktreeSelector)
  args.push('--json')
  const run = await runOrca(args, {
    timeoutMs: options.timeoutMs ?? 45000,
    maxOutputChars: 128 * 1024
  })
  const { parsed, parseError } = parseCliJson(run.stdout)
  if (!run.ok || parseError || !parsed || parsed.ok === false) {
    const info = cliErrorInfo(parsed)
    return {
      ok: false,
      errorCode: run.errorCode ?? info.code ?? (parseError ? 'invalid_json' : 'download_failed'),
      message: info.message ?? run.errorMessage ?? run.stderr.trim() ?? parseError ?? 'orca download 执行失败。'
    }
  }
  const result = parsed.result && typeof parsed.result === 'object' ? (parsed.result as Record<string, unknown>) : {}
  const effects = result.effects && typeof result.effects === 'object' ? (result.effects as Record<string, unknown>) : {}
  const downloads = Array.isArray(effects.downloads) ? (effects.downloads as Array<Record<string, unknown>>) : []
  const firstDownload = downloads[0]
  return {
    ok: true,
    ...(typeof result.path === 'string' ? { path: result.path } : { path: options.path }),
    ...(typeof result.checkedUrl === 'string' ? { checkedUrl: result.checkedUrl } : {}),
    ...(typeof result.browserPageId === 'string' ? { browserPageId: result.browserPageId } : {}),
    ...(typeof firstDownload?.filename === 'string' ? { downloadedFilename: firstDownload.filename } : {})
  }
}
