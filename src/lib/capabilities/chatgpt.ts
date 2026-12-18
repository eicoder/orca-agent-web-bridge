// Static ChatGPT capability declarations (single source of truth).
// Reuses plugin upload limit constants directly from files.ts and instances.ts — never duplicates them.
import type { CapabilityItem, PlatformCapabilities } from '../../protocol.ts'
import { MAX_TOTAL_UPLOAD_BYTES, MAX_UPLOAD_BYTES } from '../files.ts'
import { MAX_ATTACHMENTS } from '../instances.ts'
import { AI_PLATFORMS } from '../platforms.ts'

export const CHATGPT_SUPPORTED_UPLOAD_EXTENSIONS = [
  '.md',
  '.txt',
  '.json',
  '.csv',
  '.tsv',
  '.yaml',
  '.yml',
  '.xml',
  '.html',
  '.css',
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.py',
  '.sh',
  '.ps1',
  '.sql',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.zip'
] as const

export const CHATGPT_E2E_VERIFIED_UPLOAD_EXTENSIONS = ['.md', '.csv', '.json', '.txt', '.zip'] as const

export const CHATGPT_STATIC_CAPABILITIES: readonly Omit<CapabilityItem, 'sessionAvailable'>[] = [
  {
    id: 'text_reasoning',
    name: '文本与 Markdown 生成',
    platformSupport: 'supported',
    pluginVerified: 'verified',
    summary: '通过 AWP/1 协议提取结构化文本或 Markdown 结果（保留标题、列表、表格、代码块与链接），不返回网页全文与内部推理。'
  },
  {
    id: 'structured_json',
    name: '结构化 JSON 输出',
    platformSupport: 'supported',
    pluginVerified: 'verified',
    summary: '严格校验合法 JSON，仅兼容最外层单层 Markdown JSON 代码围栏，解析失败不回退全文。'
  },
  {
    id: 'file_analysis',
    name: '本地附件上传与分析',
    platformSupport: 'supported',
    pluginVerified: 'verified',
    summary: '支持上传绑定工作区内的文档、代码与数据文件供 ChatGPT 分析；并非所有支持扩展名均已完成端到端实测。',
    constraints: ['仅允许绑定工作区内非敏感常规文件，拒绝符号链接逃逸与工作区外文件']
  },
  {
    id: 'image_generation',
    name: '网页生成图片并返回产物 ID',
    platformSupport: 'supported',
    pluginVerified: 'verified',
    summary: '通过 P01 产物管理返回本次任务生成的图片产物 ID 与分辨率，不自动下载；低分辨率图诚实标注 preview_only。'
  },
  {
    id: 'file_generation',
    name: '生成可下载文件并返回产物 ID',
    platformSupport: 'supported',
    pluginVerified: 'verified',
    summary: '支持 Python 生成 JSON/TXT/CSV 等可下载文件并通过 P01 下载；复杂结构化数据优先请求 JSON/TXT。'
  },
  {
    id: 'mixed_delivery',
    name: '文本与产物混合交付',
    platformSupport: 'supported',
    pluginVerified: 'verified',
    summary: '同一任务同时返回 AWP/1 协议文本与本次回合新生成的图片或文件产物 ID。'
  },
  {
    id: 'reverse_agent_collab_scene_b',
    name: '双向协作：Agent 主导补充调查（场景 B）',
    platformSupport: 'supported',
    pluginVerified: 'verified',
    summary: '在 ask_web 传入 allowReverseRequest=true 后，ChatGPT 缺少本地上下文时可返回 requires_action，由原 Agent 只读调查后调用 complete_task 继续原会话（默认最多 3 轮、上限 5 轮，整条链共享 10 分钟时限）。',
    constraints: ['需用户在 AI Bridge 面板开启当前工作区对外传输授权（text_only 或 allow_attachments）', '仅允许只读项目调查类型，拒绝文件修改/命令执行/敏感凭据请求']
  },
  {
    id: 'reverse_agent_collab_scene_a',
    name: '双向协作：ChatGPT 主导任务委派与确认（场景 A）',
    platformSupport: 'supported',
    pluginVerified: 'verified',
    summary: '针对用户显式绑定并开启监听的 ChatGPT 会话，插件自动建立历史基线；仅当本轮最新用户消息以 `/awb <任务>` 显式触发时，才识别回复中合法的 AWP_AGENT_REQUEST（六类只读调查或 general_task 通用研发任务）。所有任务必须经用户在面板中确认完整内容后才会启动独立 Agent 执行，完成后自动回传结果；不开放免确认自动执行。',
    constraints: ['必须由用户显式绑定工作区、ChatGPT 会话与目标 Agent', '必须由本轮最新用户消息以 /awb 开头显式触发；普通聊天、历史消息与协议示例不会触发', '所有任务（含文件修改/命令执行/测试验证）必须经用户在面板确认；Agent 保留自身工具权限与审批机制，仍禁止敏感凭据与跨工作区访问']
  },
  {
    id: 'image_analysis',
    name: '图片内容分析',
    platformSupport: 'supported',
    pluginVerified: 'unverified',
    summary: 'ChatGPT 平台支持上传图片进行视觉分析，但本插件尚未完成图片上传分析的端到端自动化验收。'
  },
  {
    id: 'web_research',
    name: '联网调研与检索',
    platformSupport: 'supported',
    pluginVerified: 'unverified',
    summary: 'ChatGPT 平台支持联网搜索与资料调研，但当前会话是否开启联网取决于账号与模型配置，插件尚未完成端到端验收。'
  },
  {
    id: 'multi_image_batch',
    name: '单轮多张图片同时生成',
    platformSupport: 'supported',
    pluginVerified: 'unverified',
    summary: '单元测试已覆盖多图去重与回合归属，真实单轮多图生成待回归实测。'
  },
  {
    id: 'long_history_recall',
    name: '超长会话历史回合产物补扫',
    platformSupport: 'unknown',
    pluginVerified: 'unverified',
    summary: '受 ChatGPT 虚拟化 DOM 限制，默认仅扫描当前已渲染内容，不自动滚动加载全部历史。'
  },
  {
    id: 'local_project_access',
    name: '直接读取或修改本地项目文件',
    platformSupport: 'unsupported',
    pluginVerified: 'unsupported',
    summary: 'ChatGPT 运行在浏览器中，无法直接读写本地磁盘或执行本地命令，必须由本地 Agent 准备上下文/附件并落盘代码。'
  },
  {
    id: 'parallel_same_session',
    name: '同一会话并行执行多个任务',
    platformSupport: 'unsupported',
    pluginVerified: 'unsupported',
    summary: '同一 ChatGPT 会话强制互斥，并行任务请新建独立会话或串行执行。'
  },
  {
    id: 'auto_download_on_ask',
    name: '提问时自动下载产物',
    platformSupport: 'unsupported',
    pluginVerified: 'unsupported',
    summary: 'ask_web 默认仅返回产物摘要与 ID，下载须显式调用 download_artifact。'
  },
  {
    id: 'private_api_access',
    name: '调用 ChatGPT 私有 API',
    platformSupport: 'unsupported',
    pluginVerified: 'unsupported',
    summary: '仅通过 Orca 内置浏览器 DOM 交互，不依赖私有 REST API，不读取或导出登录凭证。'
  }
]

export function buildChatGptStaticPlatformDescriptor(): Omit<PlatformCapabilities, 'capabilities' | 'runtime'> {
  return {
    platform: 'chatgpt',
    displayName: AI_PLATFORMS.chatgpt.name,
    protocolVersion: 'AWP/1',
    deliveryModes: ['text', 'artifact', 'mixed'],
    formats: ['text', 'markdown', 'json'],
    uploadLimits: {
      pluginMaxFileBytes: MAX_UPLOAD_BYTES,
      pluginMaxTotalBytes: MAX_TOTAL_UPLOAD_BYTES,
      pluginMaxAttachments: MAX_ATTACHMENTS,
      supportsZip: AI_PLATFORMS.chatgpt.supportsZip,
      workspaceBoundaryOnly: true,
      supportedExtensions: [...CHATGPT_SUPPORTED_UPLOAD_EXTENSIONS],
      verifiedExtensions: [...CHATGPT_E2E_VERIFIED_UPLOAD_EXTENSIONS],
      formatVerificationNote: 'supportedExtensions 表示插件允许上传的扩展名集合，不代表全部格式均已完成端到端实测；已完成实测的格式见 verifiedExtensions。',
      platformLimitsNote: '以上数值为插件自身安全上限；ChatGPT 平台实际单文件大小、频率与模型配额受账号套餐与网页当前策略约束。'
    }
  }
}
