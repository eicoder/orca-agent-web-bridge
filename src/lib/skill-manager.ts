// P07.2 Skill installation manager & real-time environment health check.
// Single source of truth: reads bundled skills/agent-web-bridge/SKILL.md.
// Never silently overwrites user-customized Skill files and never modifies other Agents' global configs.
import { createHash } from 'node:crypto'
import { access, lstat, mkdir, readFile, realpath, rmdir, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  EnvHealthCheckResult,
  SkillActionResult,
  SkillInstallScope,
  SkillScopeState,
  SkillStatusResult
} from '../protocol.ts'
import { inspectChatGptPreflight } from './awp/session-guard.ts'
import { jsonSafe } from './cli.ts'
import { isWithinOrEqual } from './files.ts'
import { getMcpBridgeStatus } from './mcp-bridge.ts'
import { getWorkspaceOutboundPolicy } from './outbound-policy.ts'
import { aiTabsFromTabs } from './platforms.ts'
import { listCliTabs, listWorkspaces, resolveWorkspaceMapping } from './workspace.ts'

const SKILL_DIR_NAME = 'agent-web-bridge'
const SKILL_FILE_NAME = 'SKILL.md'

function sha256(text: string): string {
  return createHash('sha256').update(text.replace(/\r\n/g, '\n'), 'utf8').digest('hex')
}

export function extractSkillVersion(content: string): string | null {
  const fm = content.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (!fm || !fm[1]) return null
  const m = fm[1].match(/^\s*version\s*:\s*["']?([^"'\r\n]+)["']?\s*$/m)
  return m && m[1] ? m[1].trim() : null
}

async function resolveBundledSkillFile(): Promise<{ path: string; content: string; version: string; hash: string } | null> {
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    resolve(here, '../../skills', SKILL_DIR_NAME, SKILL_FILE_NAME), // formal release: <root>/skills/...
    resolve(here, '../../../skills', SKILL_DIR_NAME, SKILL_FILE_NAME) // dev repo: <repo>/skills/...
  ]
  for (const p of candidates) {
    try {
      const content = await readFile(p, 'utf8')
      const version = extractSkillVersion(content) || '1.0.0-rc.2'
      return { path: p, content, version, hash: sha256(content) }
    } catch {
      // try next candidate
    }
  }
  return null
}

async function verifySkillTargetSafe(
  rootReal: string,
  targetFile: string,
  scopeLabel: string
): Promise<{ ok: true; filePath: string } | { ok: false; message: string }> {
  const resolvedTarget = resolve(targetFile)
  if (!isWithinOrEqual(rootReal, resolvedTarget)) {
    return { ok: false, message: `${scopeLabel} Skill 路径超出允许边界，已拒绝。` }
  }
  // Reject if SKILL.md itself already exists as a symlink/junction
  try {
    const fileStat = await lstat(resolvedTarget)
    if (fileStat.isSymbolicLink()) {
      return { ok: false, message: `检测到目标 Skill 文件为符号链接，已拒绝覆盖或删除。` }
    }
    if (!fileStat.isFile()) {
      return { ok: false, message: `目标 Skill 路径不是普通文件，已拒绝操作。` }
    }
  } catch {
    // Target does not exist yet
  }
  // Check EVERY existing parent directory up to rootReal for symlink / Windows junction escapes
  let probe = dirname(resolvedTarget)
  while (probe !== rootReal && isWithinOrEqual(rootReal, probe)) {
    try {
      const st = await lstat(probe)
      if (st.isSymbolicLink()) {
        const real = await realpath(probe)
        if (!isWithinOrEqual(rootReal, real)) {
          return { ok: false, message: `检测到指向允许目录外的符号链接或目录联接，已拒绝写入。` }
        }
      } else {
        const real = await realpath(probe)
        if (!isWithinOrEqual(rootReal, real)) {
          return { ok: false, message: `检测到目录真实路径越界，已拒绝写入。` }
        }
      }
    } catch {
      // Directory does not exist yet; continue checking parent
    }
    const next = dirname(probe)
    if (next === probe) break
    probe = next
  }
  return { ok: true, filePath: resolvedTarget }
}

async function resolveTargetSkillPath(
  orca: OrcaWorkerApi,
  scope: SkillInstallScope,
  workspaceId?: string
): Promise<{ ok: true; filePath: string } | { ok: false; message: string }> {
  if (scope === 'user') {
    let homeReal = resolve(homedir())
    try {
      homeReal = await realpath(homeReal)
    } catch {
      // keep lexical
    }
    const target = resolve(homeReal, '.agents', 'skills', SKILL_DIR_NAME, SKILL_FILE_NAME)
    return await verifySkillTargetSafe(homeReal, target, '用户级')
  }
  if (!workspaceId || !workspaceId.trim()) {
    return { ok: false, message: '项目级安装需要有效的当前工作区。' }
  }
  const workspaces = await listWorkspaces(orca)
  const ws = workspaces.find((w) => w.id === workspaceId.trim())
  if (!ws) return { ok: false, message: '未找到目标工作区。' }
  let wsReal = resolve(ws.path)
  try {
    wsReal = await realpath(wsReal)
  } catch {
    // keep lexical
  }
  const target = resolve(wsReal, '.agents', 'skills', SKILL_DIR_NAME, SKILL_FILE_NAME)
  return await verifySkillTargetSafe(wsReal, target, '项目级')
}

async function inspectScope(
  scope: SkillInstallScope,
  filePath: string | null,
  bundled: { version: string; hash: string } | null
): Promise<SkillScopeState> {
  if (!filePath) {
    return { scope, path: '', status: 'not_installed' }
  }
  try {
    const existing = await readFile(filePath, 'utf8')
    const installedVersion = extractSkillVersion(existing)
    const existingHash = sha256(existing)
    if (!bundled) {
      return {
        scope,
        path: filePath,
        status: 'up_to_date',
        ...(installedVersion ? { installedVersion } : {})
      }
    }
    if (existingHash === bundled.hash) {
      return {
        scope,
        path: filePath,
        status: 'up_to_date',
        installedVersion: installedVersion || bundled.version
      }
    }
    // If version differs or is absent from an earlier release, distinguish update_available vs user_modified
    if (!installedVersion || installedVersion !== bundled.version) {
      const looksStandard = existing.includes('# Agent Web Bridge (`agent-web-bridge` MCP)')
      return {
        scope,
        path: filePath,
        status: looksStandard ? 'update_available' : 'user_modified',
        ...(installedVersion ? { installedVersion } : {})
      }
    }
    return {
      scope,
      path: filePath,
      status: 'user_modified',
      installedVersion
    }
  } catch {
    return { scope, path: filePath, status: 'not_installed' }
  }
}

export async function getSkillStatus(orca: OrcaWorkerApi, workspaceId?: string): Promise<SkillStatusResult> {
  const bundled = await resolveBundledSkillFile()
  const userTarget = await resolveTargetSkillPath(orca, 'user')
  const projectTarget = workspaceId ? await resolveTargetSkillPath(orca, 'project', workspaceId) : null

  const [user, project] = await Promise.all([
    inspectScope('user', userTarget.ok ? userTarget.filePath : null, bundled),
    inspectScope('project', projectTarget && projectTarget.ok ? projectTarget.filePath : null, bundled)
  ])

  return jsonSafe({
    ok: Boolean(bundled),
    bundledVersion: bundled?.version ?? 'unknown',
    user,
    project,
    compatibilityNote: '已实测验证：Claude Code（~/.agents/skills/）；Codex 及其他 Agent 待验证。',
    ...(!bundled ? { message: '未找到内置 Skill 源文件。' } : {})
  })
}

export async function installOrUpdateSkill(
  orca: OrcaWorkerApi,
  rawInput: unknown
): Promise<SkillActionResult> {
  const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {}
  const scope: SkillInstallScope = input.scope === 'project' ? 'project' : 'user'
  const workspaceId = typeof input.workspaceId === 'string' ? input.workspaceId.trim() : undefined
  const forceOverwrite = input.forceOverwrite === true

  const bundled = await resolveBundledSkillFile()
  if (!bundled) {
    return jsonSafe({ ok: false, message: '未找到内置 Skill 源文件，无法安装。' })
  }
  const target = await resolveTargetSkillPath(orca, scope, workspaceId)
  if (!target.ok) {
    return jsonSafe({ ok: false, message: target.message })
  }

  const current = await inspectScope(scope, target.filePath, bundled)
  if (current.status === 'user_modified' && !forceOverwrite) {
    return jsonSafe({
      ok: false,
      requiresConfirmation: true,
      path: target.filePath,
      message: '检测到目标 Skill 文件已被手动修改，请确认是否覆盖更新。'
    })
  }

  await mkdir(dirname(target.filePath), { recursive: true })
  await writeFile(target.filePath, bundled.content, 'utf8')
  const status = await getSkillStatus(orca, workspaceId)
  orca.log(`skill.installed scope=${scope} version=${bundled.version}`)
  return jsonSafe({
    ok: true,
    path: target.filePath,
    status,
    message:
      current.status === 'not_installed'
        ? `已安装 ${scope === 'user' ? '用户级' : '项目级'} Skill（v${bundled.version}）。`
        : `已更新 ${scope === 'user' ? '用户级' : '项目级'} Skill 至 v${bundled.version}。`
  })
}

export async function uninstallSkill(orca: OrcaWorkerApi, rawInput: unknown): Promise<SkillActionResult> {
  const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {}
  const scope: SkillInstallScope = input.scope === 'project' ? 'project' : 'user'
  const workspaceId = typeof input.workspaceId === 'string' ? input.workspaceId.trim() : undefined

  const target = await resolveTargetSkillPath(orca, scope, workspaceId)
  if (!target.ok) return jsonSafe({ ok: false, message: target.message })

  try {
    await unlink(target.filePath)
    await rmdir(dirname(target.filePath)).catch(() => undefined)
  } catch (err) {
    const code = err && typeof err === 'object' ? (err as { code?: string }).code : ''
    if (code !== 'ENOENT') {
      return jsonSafe({ ok: false, message: `卸载 Skill 失败：${err instanceof Error ? err.message : String(err)}` })
    }
  }
  const status = await getSkillStatus(orca, workspaceId)
  orca.log(`skill.uninstalled scope=${scope}`)
  return jsonSafe({
    ok: true,
    path: target.filePath,
    status,
    message: `已卸载 ${scope === 'user' ? '用户级' : '项目级'} agent-web-bridge Skill。`
  })
}

export async function checkEnvironmentHealth(orca: OrcaWorkerApi, workspaceId?: string): Promise<EnvHealthCheckResult> {
  const wsId = workspaceId?.trim() || ''
  const [policy, skill] = await Promise.all([
    getWorkspaceOutboundPolicy(orca, wsId),
    getSkillStatus(orca, wsId || undefined)
  ])

  // 1. MCP status
  const mcp = getMcpBridgeStatus()
  let descriptorExists = false
  if (mcp.descriptorPath) {
    try {
      await access(mcp.descriptorPath)
      descriptorExists = true
    } catch {
      descriptorExists = false
    }
  }
  const mcpReady = mcp.running && descriptorExists

  // 2. ChatGPT connection & login status (real check)
  let chatgptState: 'logged_in' | 'not_logged_in' | 'no_tab' = 'no_tab'
  let chatgptDetail = '当前工作区未打开 ChatGPT 标签页，请在 Orca 内置浏览器中打开并登录。'
  if (wsId) {
    const mapped = await resolveWorkspaceMapping(orca, wsId).catch(() => ({ ok: false as const }))
    if (mapped.ok && 'value' in mapped) {
      const listed = await listCliTabs(mapped.value).catch(() => ({ ok: false as const, tabs: [] }))
      if (listed.ok) {
        const tabs = aiTabsFromTabs(listed.tabs).filter((t) => t.platform === 'chatgpt')
        const targetTab = tabs.find((t) => t.active) || tabs[0]
        if (targetTab) {
          const pre = await inspectChatGptPreflight(targetTab.browserPageId, targetTab.url).catch(() => null)
          if (pre?.loggedIn) {
            chatgptState = 'logged_in'
            chatgptDetail = `已连接 ChatGPT（共 ${tabs.length} 个标签页，已登录）。`
          } else {
            chatgptState = 'not_logged_in'
            chatgptDetail = pre?.loginReason || '检测到 ChatGPT 标签页，但尚未登录，请先完成登录。'
          }
        }
      }
    }
  }

  return jsonSafe({
    ok: true,
    workspaceId: wsId,
    chatgpt: { status: chatgptState, detail: chatgptDetail },
    mcp: {
      status: mcpReady ? 'ready' : 'unavailable',
      detail: mcpReady ? `MCP 服务运行正常（agent-web-bridge，端口 ${mcp.port}）。` : 'MCP 服务尚未就绪，请尝试重载或重启插件。'
    },
    skill,
    policy
  })
}
