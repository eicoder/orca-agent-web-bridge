// Unit & stdio protocol tests for P04 MCP integration: loopback auth, method allowlist,
// bound-workspace isolation, outbound upload policy, destDir realpath/symlink safety & restart recovery.
import { spawn } from 'node:child_process'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import { assert, test } from 'orca/testing'
import {
  dispatchMcpMethod,
  isBlockedOutboundUploadPath,
  startMcpBridge,
  validateSafeWorkspaceDestDir
} from './lib/mcp-bridge.ts'
import { setWorkspaceOutboundPolicy } from './lib/outbound-policy.ts'

const mcpServerScript = fileURLToPath(new URL('./mcp-server.mjs', import.meta.url))
const fixtureWsPath = fileURLToPath(new URL('../test-fixtures/workspace', import.meta.url))

function createMockOrca(workspaces: Array<{ id: string; name: string; path: string }>): OrcaWorkerApi {
  const storage = new Map<string, unknown>()
  return {
    log: () => undefined,
    host: {
      async call(method: string) {
        if (method === 'workspace.list') {
          return {
            workspaces: workspaces.map((w) => ({
              id: w.id,
              kind: 'folder',
              name: w.name,
              project: w.name,
              projectId: w.id,
              path: w.path,
              branch: null,
              hostId: null
            })),
            truncated: false
          }
        }
        return null
      }
    },
    storage: {
      async get(key: string) {
        return (storage.get(key) ?? null) as never
      },
      async set(key: string, value: unknown) {
        storage.set(key, value)
      },
      async delete(key: string) {
        storage.delete(key)
      },
      async keys() {
        return [...storage.keys()]
      }
    }
  } as unknown as OrcaWorkerApi
}

test('outbound upload policy blocks sensitive files and directories while allowing normal project files', () => {
  assert.equal(isBlockedOutboundUploadPath('E:/proj/.env').blocked, true)
  assert.equal(isBlockedOutboundUploadPath('E:/proj/.env.production').blocked, true)
  assert.equal(isBlockedOutboundUploadPath('E:/proj/keys/id_rsa').blocked, true)
  assert.equal(isBlockedOutboundUploadPath('E:/proj/cert.pem').blocked, true)
  assert.equal(isBlockedOutboundUploadPath('E:/proj/api-secret.json').blocked, true)
  assert.equal(isBlockedOutboundUploadPath('E:/proj/.git/config').blocked, true)
  assert.equal(isBlockedOutboundUploadPath('E:/proj/node_modules/pkg/index.js').blocked, true)
  assert.equal(isBlockedOutboundUploadPath('E:/proj/docs/requirements.md').blocked, false)
  assert.equal(isBlockedOutboundUploadPath('E:/proj/data/metrics.csv').blocked, false)
})

test('validateSafeWorkspaceDestDir allows workspace subdirs and rejects traversal or symlink escape', async () => {
  const root = await mkdtemp(join(tmpdir(), 'p04-ws-root-'))
  const outside = await mkdtemp(join(tmpdir(), 'p04-outside-'))
  try {
    const okRel = await validateSafeWorkspaceDestDir(root, 'assets/images')
    assert.equal(okRel.ok, true)

    const badTraversal = await validateSafeWorkspaceDestDir(root, '../escape-dir')
    assert.equal(badTraversal.ok, false)

    const badOutside = await validateSafeWorkspaceDestDir(root, outside)
    assert.equal(badOutside.ok, false)

    const linkPath = join(root, 'bad-link')
    await symlink(outside, linkPath, 'junction')
    const badSymlink = await validateSafeWorkspaceDestDir(root, join(linkPath, 'sub'))
    assert.equal(badSymlink.ok, false)
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('dispatchMcpMethod enforces bound workspace isolation and explicit outbound upload authorization', async () => {
  const wsA = 'ws-a::fixture'
  const wsB = 'ws-b::other'
  const orca = createMockOrca([
    { id: wsA, name: 'Workspace A', path: fixtureWsPath },
    { id: wsB, name: 'Workspace B', path: tmpdir() }
  ])

  // Switching to workspace B from client bound to workspace A MUST be denied
  const switchRes = (await dispatchMcpMethod(
    orca,
    'get_capabilities',
    { workspaceId: wsB },
    { cwd: fixtureWsPath }
  )) as { ok: boolean; errorCode?: string }
  assert.equal(switchRes.ok, false)
  assert.equal(switchRes.errorCode, 'workspace_switch_denied')

  // Default workspace outbound policy is deny_all — even with confirmOutboundUpload: true, ask_web MUST be denied!
  const defaultDenied = (await dispatchMcpMethod(
    orca,
    'ask_web',
    {
      prompt: '分析项目',
      session: { mode: 'new' },
      confirmOutboundUpload: true
    },
    { cwd: fixtureWsPath }
  )) as { ok: boolean; errorCode?: string }
  assert.equal(defaultDenied.ok, false)
  assert.equal(defaultDenied.errorCode, 'outbound_policy_denied')

  // User authorizes text_only: attachments MUST still be denied even with confirmOutboundUpload: true
  await setWorkspaceOutboundPolicy(orca, { workspaceId: wsA, mode: 'text_only' })
  const textOnlyAttach = (await dispatchMcpMethod(
    orca,
    'ask_web',
    {
      prompt: '分析',
      session: { mode: 'new' },
      attachments: [{ path: join(fixtureWsPath, 'summary.json') }],
      confirmOutboundUpload: true
    },
    { cwd: fixtureWsPath }
  )) as { ok: boolean; errorCode?: string }
  assert.equal(textOnlyAttach.ok, false)
  assert.equal(textOnlyAttach.errorCode, 'outbound_attachments_denied')

  // User authorizes allow_attachments: missing confirmOutboundUpload MUST still be denied, and sensitive files blocked
  await setWorkspaceOutboundPolicy(orca, { workspaceId: wsA, mode: 'allow_attachments' })
  const unauthUpload = (await dispatchMcpMethod(
    orca,
    'ask_web',
    {
      prompt: '分析',
      session: { mode: 'new' },
      attachments: [{ path: join(fixtureWsPath, 'summary.json') }]
    },
    { cwd: fixtureWsPath }
  )) as { ok: boolean; errorCode?: string }
  assert.equal(unauthUpload.ok, false)
  assert.equal(unauthUpload.errorCode, 'outbound_upload_not_authorized')

  // ask_web with sensitive file even with confirmOutboundUpload: true MUST be blocked
  const sensitiveUpload = (await dispatchMcpMethod(
    orca,
    'ask_web',
    {
      prompt: '分析',
      session: { mode: 'new' },
      attachments: [{ path: join(fixtureWsPath, '.env') }],
      confirmOutboundUpload: true
    },
    { cwd: fixtureWsPath }
  )) as { ok: boolean; errorCode?: string }
  assert.equal(sensitiveUpload.ok, false)
  assert.equal(sensitiveUpload.errorCode, 'outbound_upload_blocked')
})

test('loopback RPC enforces Bearer auth, method allowlist & stdio mcp-server recovers after worker restart', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'p04-rpc-test-'))
  const descPath = join(tempDir, 'rpc-test.json')
  const orca = createMockOrca([{ id: 'ws-a::fixture', name: 'Fixture', path: fixtureWsPath }])

  let bridge1 = await startMcpBridge(orca, { descriptorPath: descPath, runtimeKey: 'test1' })
  try {
    // 1. Unauthorized request -> 401
    const unauth = await fetch(`http://127.0.0.1:${bridge1.port}/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong-token' },
      body: JSON.stringify({ method: 'get_capabilities', args: {} })
    })
    assert.equal(unauth.status, 401)

    // 2. Disallowed method -> 403
    const forbidden = await fetch(`http://127.0.0.1:${bridge1.port}/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridge1.token}` },
      body: JSON.stringify({ method: 'bridge.panel.open', args: {} })
    })
    assert.equal(forbidden.status, 403)

    // 3. Real stdio MCP server handshake, tools/list (5 tools), tools/call & restart recovery
    const child = spawn(process.execPath, [mcpServerScript], {
      cwd: fixtureWsPath,
      env: { ...process.env, AI_BRIDGE_MCP_DESCRIPTOR: descPath },
      stdio: ['pipe', 'pipe', 'pipe']
    })

    const responses: Record<number, Record<string, unknown>> = {}
    let buf = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      buf += chunk
      const lines = buf.split('\n')
      buf = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.trim()) continue
        const msg = JSON.parse(line) as Record<string, unknown>
        if (typeof msg.id === 'number') responses[msg.id] = msg
      }
    })

    const waitId = async (id: number) => {
      const deadline = Date.now() + 20000
      while (Date.now() < deadline) {
        if (responses[id]) return responses[id]!
        await new Promise((r) => setTimeout(r, 40))
      }
      throw new Error(`Timeout waiting for JSON-RPC response id=${id}`)
    }

    try {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } })}\n`)
      const initRes = await waitId(1)
      assert.equal((initRes.result as { serverInfo?: { name?: string } })?.serverInfo?.name, 'agent-web-bridge')

      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`)
      const listRes = await waitId(2)
      const tools = ((listRes.result as { tools?: Array<{ name: string }> })?.tools ?? []).map((t) => t.name)
      assert.deepEqual(tools, ['get_capabilities', 'list_sessions', 'ask_web', 'complete_task', 'list_artifacts', 'download_artifact'])

      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_capabilities', arguments: {} } })}\n`)
      const call1 = await waitId(3)
      const text1 = (call1.result as { content?: Array<{ text: string }> })?.content?.[0]?.text ?? ''
      assert.equal(JSON.parse(text1).ok, true)

      // Simulate plugin worker restart (close old bridge, start brand-new bridge on new port + new token)
      await bridge1.close()
      bridge1 = await startMcpBridge(orca, { descriptorPath: descPath, runtimeKey: 'test1' })

      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_capabilities', arguments: {} } })}\n`)
      const call2 = await waitId(4)
      const text2 = (call2.result as { content?: Array<{ text: string }> })?.content?.[0]?.text ?? ''
      assert.equal(JSON.parse(text2).ok, true)
    } finally {
      child.kill()
    }
  } finally {
    await bridge1.close().catch(() => undefined)
    await rm(tempDir, { recursive: true, force: true })
  }
})
