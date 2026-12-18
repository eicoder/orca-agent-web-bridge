# 使用指南

## 1. 首次使用流程
安装插件并批准权限 → 在 Orca 内置浏览器登录 ChatGPT → 在「设置与工作区」安装 Skill → 为当前工作区开启对外发送授权 → 开始使用。

## 2. 交接工作台

> **全局刷新**：面板右上角设置按钮左侧提供「刷新会话与状态」按钮。点击后会重新确认当前工作区、刷新 Agent 与 ChatGPT 会话列表并同步交接工作台；草稿、附件及仍然有效的会话选择会保留，已关闭或失效的会话会明确提示重新选择。刷新过程中按钮旋转且不可重复点击。
1. 在顶部选择「交接工作台」。
2. 选择来源 Agent，点击「获取回复及文件」。
3. 核对正文与自动识别的文件，必要时手动添加或预览文件；工作区外文件需要逐次确认。
4. 选择目标 ChatGPT 对话，点击「回填到 ChatGPT」（仅填入输入框）或「回填并发送」。
5. 若目标输入框已有未发送草稿，插件会阻止覆盖；发送结果不明确时不会自动重发。

## 3. 产物管理
- 自动发现当前会话中 ChatGPT 生成的图片与可下载文件，按会话 URL 分组展示，并排除用户上传图片的误识别。
- 支持图片预览、原图/预览图诚实标注、单个/批量下载、删除记录（不删本地文件与网页内容）及打开来源网页。
- 默认下载目录为 `<当前工作区>/agent-web-bridge-artifacts/<会话ID>/`；点击下载目录右侧「更改」可打开系统目录选择窗口（Windows 已实测）或手动输入路径、复制完整路径、恢复默认目录。
- 修改下载目录不会移动或删除已有文件；删除产物记录也不会删除本地已下载文件。
- 直接打开本地文件时使用安全类型允许列表（图片、PDF、文档、文本与常见音视频）；未知或可执行/脚本类型仅提供「所在目录」查看入口。

## 4. Agent 主动调用 ChatGPT
- 为工作区开启对外发送授权并安装 Skill 后，直接向本地 Agent（如 Claude Code）描述需求即可。
- 无需开启「ChatGPT 会话协作」监听；任务需要补充本地项目信息时，Agent 会通过 `requires_action` / `complete_task` 完成多轮只读补充调查，并按需下载产物到项目目录。
- 本地 Agent 使用的工具与参数定义见 [src/mcp-server.mjs](../../src/mcp-server.mjs)；实战提示词与流程见 [实战使用示例](examples.md)。

### MCP 工具调用示例（进阶开发者）
普通用户无需手动编写以下参数，本地 Agent 会按 Skill 自动调用。

```json
{ "name": "get_capabilities", "arguments": {} }
```

```json
{
  "name": "ask_web",
  "arguments": {
    "prompt": "请为当前项目设计一个首页并生成配图。",
    "session": { "mode": "new" },
    "deliveryMode": "mixed",
    "format": "markdown"
  }
}
```

```json
{
  "name": "download_artifact",
  "arguments": { "artifactIds": ["产物 ID"], "destDir": "工作区内的目标目录" }
}
```

更多参数（`attachments`、`confirmOutboundUpload`、`allowReverseRequest`、`complete_task`、`list_artifacts`）见 [实战使用示例 · 进阶开发者参考](examples.md#进阶开发者参考底层-mcp-调用参数)。

## 5. ChatGPT 主动请求本地 Agent（人工确认模式）
1. 切换到「协作记录」，展开「ChatGPT 会话协作」。
2. 选择目标 ChatGPT 对话、关联 Agent 与模型，点击「开始协作」。
3. 点击「填入协作说明」并在 ChatGPT 输入框确认发送（插件不会自动发送）。
4. 当 ChatGPT 发出本地调查请求时，面板会显示「待你确认的协助请求」卡片，核对后点击「确认执行」或「拒绝」；15 分钟未处理会自动过期。
5. 不再需要时点击「结束协作」，插件会立即停止监听、取消待确认请求并保留你的关联 Agent/模型配置。

> 人工确认模式不等于宿主强制只读沙箱。Agent 仍具备本地工具权限，确认前请务必核对请求内容。

## 6. 快捷命令与快捷键
Orca 1.4.311 的命令面板是「跳转到… / Search everything」面板：

- 按 `Ctrl + K`（Windows/Linux）或 `Cmd + K`（macOS）打开；或点击左侧边栏搜索按钮。
- 输入 `Agent Web Bridge`，在「操作与设置」下选择命令并回车执行。

| 命令 | 默认快捷键 | 作用 |
|---|---|---|
| `Agent Web Bridge: 打开面板` | `Ctrl + Alt + Shift + B` | 打开面板并进入交接工作台 |
| `Agent Web Bridge: 打开产物管理` | 无 | 打开面板并切换到产物管理 |
| `Agent Web Bridge: 打开协作记录` | 无 | 打开面板并切换到协作记录 |
| `Agent Web Bridge: 打开设置` | 无 | 打开面板并弹出设置与工作区 |
| `Agent Web Bridge: 开始协作` | 无 | 使用已保存关联配置开启会话协作 |
| `Agent Web Bridge: 结束协作` | 无 | 结束当前唯一开启的会话协作 |
| `Agent Web Bridge: 停止当前任务` | 无 | 停止明确选定的单个任务 |
| `Agent Web Bridge: 查看协作状态` | 无 | 显示当前协作与授权状态 |

- `Ctrl + Shift + J` 不是 Orca 当前版本的命令面板快捷键，AWB 未注册该快捷键。
- 其他 7 条命令未设置默认快捷键；可在 Orca 设置 → 键盘快捷键中自定义，或通过 `~/.orca/keybindings.json` 管理（格式与入口以当前 Orca 版本为准）。
- 状态栏的 `Agent Web Bridge` 按钮等同于「打开面板」。

## 7. 统一设置与工作区
点击面板右上角齿轮打开设置：
- **工作区对外发送授权**：默认禁止对外发送；可切换为「仅允许发送脱敏文本」或「允许发送文本和非敏感附件」。
- **默认协作 Agent 与模型**：供协作与命令使用。
- **默认产物下载目录**：默认 `<当前工作区>/agent-web-bridge-artifacts`，支持系统目录选择、复制路径、恢复默认。
- **高级设置**：协作轮数、超时与长度上限。
- **环境检查与 Skill 管理**：检测 ChatGPT 连接、MCP 状态、Skill 状态，并支持用户级/项目级 Skill 安装、更新与卸载；用户自定义修改的 Skill 不会被静默覆盖。
