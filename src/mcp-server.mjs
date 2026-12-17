#!/usr/bin/env node
// Thin zero-dependency MCP stdio server for Agent Web Bridge (P04).
// Uses standard newline-delimited JSON-RPC 2.0 over stdio; NEVER writes non-JSON logs to stdout.
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const PROTOCOL_VERSION = '2024-11-05'
const SERVER_INFO = { name: 'agent-web-bridge', version: '1.0.0-rc.2' }
const CLIENT_CWD = process.cwd()
const CLIENT_ID = randomBytes(8).toString('hex')
const ENV_WORKSPACE_ID = process.env.ORCA_WORKSPACE_ID || ''
const ENV_AGENT_SESSION_ID = process.env.ORCA_AGENT_SESSION_ID || ''
const ENV_AGENT_ID = process.env.ORCA_AGENT_ID || ''
const RUNTIME_KEY = String(process.env.ORCA_RUNTIME_ID || 'local').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'local'
const DESCRIPTOR_PATH = process.env.AI_BRIDGE_MCP_DESCRIPTOR || join(homedir(), '.orca-agent-bridge', `mcp-rpc-${RUNTIME_KEY}.json`)

const TOOLS = [
  {
    name: 'get_capabilities',
    description: '查询 ChatGPT 桥接能力、上传限制与会话状态。',
    inputSchema: {
      type: 'object',
      properties: {
        verbose: { type: 'boolean', description: 'true 返回完整说明；默认精简视图。' },
        workspaceId: { type: 'string', description: '可选，须匹配绑定工作区。' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'list_sessions',
    description: '列出绑定工作区已打开的 ChatGPT 会话及忙碌状态。',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'ask_web',
    description: '向 ChatGPT 提交任务（自动注入 AWP/1），可选传工作区附件，返回提取结果与产物 ID（不自动下载）。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '业务提示词。' },
        session: {
          type: 'object',
          description: 'mode="new" 新建，或 mode="reuse" 指定 browserPageId/sessionUrl。',
          properties: {
            mode: { type: 'string', enum: ['new', 'reuse'] },
            browserPageId: { type: 'string' },
            sessionUrl: { type: 'string' }
          },
          required: ['mode'],
          additionalProperties: false
        },
        attachments: {
          type: 'array',
          description: '绑定工作区非敏感文件，须同时传 confirmOutboundUpload: true。',
          items: {
            type: 'object',
            properties: { path: { type: 'string' } },
            required: ['path'],
            additionalProperties: false
          }
        },
        confirmOutboundUpload: { type: 'boolean', description: '有附件时须传 true（不能替代用户工作区授权）。' },
        deliveryMode: { type: 'string', enum: ['text', 'artifact', 'mixed'], default: 'text' },
        format: { type: 'string', enum: ['text', 'markdown', 'json'], default: 'markdown' },
        allowReverseRequest: { type: 'boolean', description: '允许 ChatGPT 返回 requires_action 只读调查请求。' },
        maxReverseRounds: { type: 'number', description: '最大协作轮数（默认3，上限5）。' },
        timeoutMs: { type: 'number', description: '超时毫秒（默认180000，最大600000）。' },
        requestId: { type: 'string', description: '可选防重 ID。' },
        workspaceId: { type: 'string' }
      },
      required: ['prompt', 'session'],
      additionalProperties: false
    }
  },
  {
    name: 'complete_task',
    description: 'ask_web 返回 requires_action 后，原 Agent 提交只读调查结果并继续原 ChatGPT 会话。',
    inputSchema: {
      type: 'object',
      properties: {
        agentRequestId: { type: 'string', description: 'pendingAction.agentRequestId。' },
        status: { type: 'string', enum: ['completed', 'failed', 'denied'] },
        content: { type: 'string', description: '脱敏后的只读调查结果。' },
        attachments: {
          type: 'array',
          items: {
            type: 'object',
            properties: { path: { type: 'string' } },
            required: ['path'],
            additionalProperties: false
          }
        },
        reason: { type: 'string', description: 'failed/denied 原因。' },
        timeoutMs: { type: 'number' },
        workspaceId: { type: 'string' }
      },
      required: ['agentRequestId', 'status'],
      additionalProperties: false
    }
  },
  {
    name: 'list_artifacts',
    description: '查询绑定工作区 ChatGPT 产物记录（不含完整签名地址）。',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['current', 'all'], default: 'current' },
        sessionUrl: { type: 'string' },
        kind: { type: 'string', enum: ['image', 'file'] },
        refresh: { type: 'boolean' },
        workspaceId: { type: 'string' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'download_artifact',
    description: '按产物 ID 下载图片或文件到绑定工作区内目录。',
    inputSchema: {
      type: 'object',
      properties: {
        artifactIds: { type: 'array', items: { type: 'string' } },
        artifactId: { type: 'string' },
        destDir: { type: 'string', description: '目标目录（须在绑定工作区内）。' },
        workspaceId: { type: 'string' }
      },
      additionalProperties: false
    }
  }
]

function writeMessage(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`)
}

function writeResult(id, result) {
  writeMessage({ jsonrpc: '2.0', id, result })
}

function writeError(id, code, message, data) {
  writeMessage({
    jsonrpc: '2.0',
    id,
    error: { code, message, ...(data !== undefined ? { data } : {}) }
  })
}

async function readDescriptor() {
  const text = await readFile(DESCRIPTOR_PATH, 'utf8')
  const parsed = JSON.parse(text)
  if (!parsed || typeof parsed.port !== 'number' || typeof parsed.token !== 'string') {
    throw new Error('Invalid AI Bridge MCP runtime descriptor')
  }
  return parsed
}

async function callWorkerRpc(method, args) {
  const timeoutMs =
    method === 'ask_web' || method === 'complete_task'
      ? Math.min(615_000, Math.max(30_000, Number(args?.timeoutMs || 180_000) + 15_000))
      : method === 'download_artifact'
        ? 135_000
        : 35_000

  // Retry descriptor reload up to 4 times ONLY when worker is restarting / connection fails before delivery.
  // Never retry ask_web after an HTTP response or request delivery to prevent duplicate sends!
  const retryDelays = [500, 1000, 2000, 3000, 4000, 5000]
  for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
    let desc
    try {
      desc = await readDescriptor()
    } catch {
      if (attempt < retryDelays.length) {
        await new Promise((r) => setTimeout(r, retryDelays[attempt]))
        continue
      }
      return {
        ok: false,
        errorCode: 'worker_unavailable',
        message: '未找到 Agent Web Bridge 插件运行描述文件，请确认 Orca 正在运行且 Agent Web Bridge 插件已启用。'
      }
    }

    try {
      const resp = await fetch(`http://127.0.0.1:${desc.port}/rpc`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${desc.token}`
        },
        body: JSON.stringify({
          method,
          args: args || {},
          clientContext: {
            cwd: CLIENT_CWD,
            envWorkspaceId: ENV_WORKSPACE_ID,
            clientId: CLIENT_ID,
            ...(ENV_AGENT_SESSION_ID ? { envAgentSessionId: ENV_AGENT_SESSION_ID } : {}),
            ...(ENV_AGENT_ID ? { envAgentId: ENV_AGENT_ID } : {})
          }
        }),
        signal: AbortSignal.timeout(timeoutMs)
      })

      // If worker restarted and rotated token before accepting our call, reload descriptor and retry
      if (resp.status === 401 && attempt < retryDelays.length) {
        await new Promise((r) => setTimeout(r, retryDelays[attempt]))
        continue
      }

      const payload = await resp.json().catch(() => null)
      if (!resp.ok || !payload || payload.ok === false) {
        return {
          ok: false,
          errorCode: payload?.errorCode || `http_${resp.status}`,
          message: payload?.message || `Worker RPC 调用失败 (HTTP ${resp.status})`
        }
      }
      return payload.result
    } catch (err) {
      const code = err && typeof err === 'object' ? (err.cause?.code || err.code || err.name) : ''
      if (attempt < retryDelays.length && (code === 'ECONNREFUSED' || code === 'ECONNRESET')) {
        await new Promise((r) => setTimeout(r, retryDelays[attempt]))
        continue
      }
      return {
        ok: false,
        errorCode: code === 'TimeoutError' ? 'mcp_timeout' : 'worker_unreachable',
        message: `调用 Agent Web Bridge Worker 失败：${err instanceof Error ? err.message : String(err)}`
      }
    }
  }

  return { ok: false, errorCode: 'worker_unavailable', message: '无法连接 Agent Web Bridge Worker。' }
}

async function handleRequest(msg) {
  const { id, method, params } = msg
  if (method === 'initialize') {
    writeResult(id, {
      protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO
    })
    return
  }
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return
  }
  if (method === 'ping') {
    writeResult(id, {})
    return
  }
  if (method === 'tools/list') {
    writeResult(id, { tools: TOOLS })
    return
  }
  if (method === 'tools/call') {
    const toolName = params?.name
    const toolArgs = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {}
    if (!TOOLS.some((t) => t.name === toolName)) {
      writeError(id, -32602, `Unknown tool: ${String(toolName)}`)
      return
    }
    const result = await callWorkerRpc(toolName, toolArgs)
    const isError = Boolean(result && typeof result === 'object' && result.ok === false)
    writeResult(id, {
      content: [{ type: 'text', text: JSON.stringify(result) }],
      isError
    })
    return
  }
  if (id !== undefined) {
    writeError(id, -32601, `Method not found: ${String(method)}`)
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg
  try {
    msg = JSON.parse(trimmed)
  } catch {
    process.stderr.write('[agent-web-bridge-mcp] Invalid JSON-RPC line received\n')
    return
  }
  void handleRequest(msg).catch((err) => {
    process.stderr.write(`[agent-web-bridge-mcp] Unhandled error: ${err instanceof Error ? err.message : String(err)}\n`)
    if (msg && msg.id !== undefined) {
      writeError(msg.id, -32603, err instanceof Error ? err.message : String(err))
    }
  })
})
