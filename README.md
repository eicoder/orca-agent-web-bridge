<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/icon/agent-web-bridge-dark.svg" />
    <img src="assets/icon/agent-web-bridge.svg" width="72" height="72" alt="Agent Web Bridge" />
  </picture>
</p>

<h1 align="center">Agent Web Bridge（AWB）</h1>
<p align="center"><strong>Orca Agent Web Bridge</strong> · 连接本地 Agent 与网页 AI</p>

<p align="center">
  <strong>简体中文</strong> | <a href="./README.en.md">English</a>
</p>

<p align="center">
  面向 Orca 的开源第三方插件：把本地编码 Agent（如 Claude Code）与网页 ChatGPT 连接起来，让网页 AI 的设计、生图、分析与文档生成真正落到本地项目里。
</p>

> **声明**：本项目是面向 Orca 的**第三方开源插件**，并非 Orca 官方产品，不依赖 ChatGPT 私有 API，不读取或导出浏览器登录凭证。

---

## 1. 产品简介

**Agent Web Bridge（AWB）** 在 Orca 内置浏览器与本地编码 Agent 之间架起一座安全可控的桥：

- 在 Orca 内置浏览器中使用网页 ChatGPT 完成设计、生图、分析和文档生成；
- 用 MCP 让本地 Agent 自动向 ChatGPT 提问、附上已授权文件、取回结构化结果；
- 自动发现并下载 ChatGPT 生成的图片与文件到本地项目目录；
- 支持本地 Agent 与 ChatGPT 双向多轮协作，减少人工复制粘贴和反复传输文件；
- 所有对外发送、附件上传和本地目录访问都由用户显式授权与控制。

---

## 2. AWB 能解决什么问题

| 痛点 | AWB 的做法 |
|---|---|
| 在 ChatGPT 里做设计、生图后，要手动逐个保存图片再拖进项目 | 产物管理自动记录生成结果，一键下载到项目资源目录 |
| 每次都要手动复制 Agent 回复、找到相关文件、粘贴到 ChatGPT | 交接工作台读取 Agent 最新回复、识别正文中的本地文件，一键回填或回填并发送 |
| 想让 ChatGPT 参与项目讨论，却要反复把代码和结构贴过去 | MCP 让本地 Agent 直接调用 ChatGPT；缺少上下文时自动触发只读调查并续跑同一会话 |
| 担心把敏感文件或密钥误发给网页 AI | 工作区默认禁止对外发送，发送前检测常见凭据，附件与下载目录严格限定在工作区内 |
| 担心网页 AI 越过用户直接操作本地项目 | ChatGPT 主动请求本地 Agent 时始终需要人工确认，且默认拦截高风险请求 |

---

## 3. 核心功能

- **交接工作台**：读取本地 Agent 或 Orca Bot 聊天（Home Chat / 普通 Bot Chat）的最新回复，自动识别正文中的本地文件，支持预览与人工确认后回填到 ChatGPT（仅填入或回填并发送）或所选本地 Bot 聊天，并保护未发送草稿不被覆盖。Bot 聊天列表通过官方 CLI 发现，旧版 Orca 不支持 Bot 接口时自动降级。
- **产物管理**：按 ChatGPT 会话分组记录生成的图片与可下载文件，支持图片预览、原图/预览图诚实标注、单个/批量后台下载、失效链接重获、打开下载目录与安全打开本地文件；默认目录为 `<当前工作区>/agent-web-bridge-artifacts/<会话ID>/`。
- **MCP 自动调用**：安装插件后自动注册 `agent-web-bridge` MCP 服务，本地 Agent 可调用 `get_capabilities`、`list_sessions`、`ask_web`、`complete_task`、`list_artifacts`、`download_artifact`。
- **双向 AI 协作**：
  - **Agent 主导多轮调查**：`ask_web(allowReverseRequest: true)` 后，ChatGPT 可返回只读调查请求，原 Agent 通过 `complete_task` 延续同一会话。
  - **ChatGPT 主动委派本地任务（`/awb` 显式触发）**：在用户显式开启协作的会话中，仅当本轮最新用户消息以 `/awb <任务>` 开头时才识别 `AWP_AGENT_REQUEST`（保留六类只读调查，并新增 `general_task` 通用研发任务：代码开发、文件修改、问题修复、命令执行、测试验证等）；所有任务必须经用户查看完整内容并确认后才启动独立 Agent，完成后自动回传执行结果。普通聊天与协议示例不会触发。
  - **完整协作说明**：协作配置区域提供「查看完整协作说明」「复制完整协作说明」及「填入协作说明」；完整规范同时提供为 [AWB-chatgpt-instructions.md](AWB-chatgpt-instructions.md)，可复制到 ChatGPT 项目指令中。
- **统一设置与安全控制**：集中管理对外授权、默认 Agent/模型、默认下载目录、Skill 安装与环境检查。
- **主题自适应品牌 Logo**：面板根据 Orca 当前主题自动切换正式 Logo 的明色/暗色版本，运行时切换主题无需重启。

---

## 4. 产品截图

| 交接工作台 | 产物管理 | 统一设置与工作区 |
|---|---|---|
| ![交接工作台](assets/screenshots/handoff-workbench.png) | ![产物管理](assets/screenshots/artifact-manager.png) | ![统一设置](assets/screenshots/settings-dialog.png) |

> 截图已做脱敏处理：示例工作区名、路径与会话名称均为演示占位内容。

![Agent Web Bridge 品牌封面](assets/brand/social-preview.png)

---

## 5. 安装方式

### 方式一：从 GitHub 安装

> **当前状态**：仓库与 `v1.0.0-rc.6` 标签已推送至 GitHub；`orca plugin install eicoder/orca-agent-web-bridge@v1.0.0-rc.6` 已实测可解析到最新提交并正确进入权限确认流程。首次安装需按提示执行 `--approve <fingerprint>` 才会写入本地。

前置条件：Orca 桌面版 `>= 1.4.291`（当前实测版本 `1.4.311`），Windows 已实测。

```bash
orca plugin install eicoder/orca-agent-web-bridge@v1.0.0-rc.6
```

也可以使用完整 Git 地址并指定版本标签：

```bash
orca plugin install https://github.com/eicoder/orca-agent-web-bridge.git --ref v1.0.0-rc.6
# 或使用 SSH：
orca plugin install git@github.com:eicoder/orca-agent-web-bridge.git --ref v1.0.0-rc.6
```

> 仓库根目录即包含 `orca-plugin.json`，Orca 安装 Git 仓库时直接读取根目录插件清单，无需手动整理安装文件。

首次安装时，Orca 会展示所需权限与发布者信息（Git 安装发布者为仓库所有者 `eicoder`），并提示 `--approve <fingerprint>`。核对后按提示重新执行即可完成安装，并自动注册 `agent-web-bridge` MCP 服务。Git 安装后的插件键预计为 `eicoder.agent-bridge`，以实际安装结果为准。

### 方式二：从本地发布目录安装（开发与离线）

```bash
# 在仓库中生成干净的独立发布包（不含测试与开发文件）
node scripts/build-release.mjs

# 安装发布目录（必须包含 orca-plugin.json）
orca plugin install /path/to/dist/orca-agent-web-bridge
```

### 方式三：从源码克隆

```bash
git clone https://github.com/eicoder/orca-agent-web-bridge.git
cd orca-agent-web-bridge
orca plugin validate .
orca plugin install .
```

> Gitee 镜像为后续分发预留方案，当前尚未发布与实测，不宣称已支持。

---

## 6. 快速开始

1. **安装并批准插件**：按上方命令安装，右侧边栏与状态栏会出现 `Agent Web Bridge`。
2. **登录 ChatGPT**：在 Orca 内置浏览器中打开并登录 `https://chatgpt.com`。
3. **安装 Skill**：打开面板右上角齿轮「设置与工作区」→ 展开「环境检查与 Skill 管理」→ 点击「用户级安装」（推荐）或「项目级安装」。
4. **授予工作区对外发送权限**：在「设置与工作区」中为当前工作区选择「仅允许发送脱敏文本」或「允许发送文本和非敏感附件」（默认「默认禁止对外发送」）。
5. **开始使用**：在交接工作台手动交接，或直接让本地 Agent（如 Claude Code）调用 AWB 与 ChatGPT 协作。

---

## 7. 实战使用示例

完整操作步骤、前置条件、安全提示与实测状态见 [docs/zh-CN/examples.md](docs/zh-CN/examples.md)。以下提示词可直接复制给本地 Agent：

**示例一：AI 网页设计与代码实现**

> 使用 Agent Web Bridge，让 ChatGPT 为当前项目设计一个现代化的首页，并生成所需图片。将生成的图片下载到项目资源目录，再根据设计方案完成网页代码实现。

**示例二：AI 生图与项目资源生成**

> 使用 Agent Web Bridge，让 ChatGPT 为当前项目生成四张风格统一的产品插图，将生成的图片下载到项目资源目录，并整理文件命名。

**示例三：文档与文件生成**

> 使用 Agent Web Bridge，让 ChatGPT 根据当前项目的公开功能说明生成一份产品介绍 PDF 和功能清单 Excel，并将生成的文件下载到项目文档目录。

**示例四：代码审查与技术方案分析**

> 使用 Agent Web Bridge，将当前模块中经过授权且不包含敏感信息的相关代码交给 ChatGPT 审查，获取潜在问题与改进建议，结合本地实际情况完成必要修复并验证。

**示例五：Agent 与 ChatGPT 多轮自主协作**

> 使用 Agent Web Bridge，让 ChatGPT 参与当前模块的技术方案评审。如果 ChatGPT 缺少项目上下文，允许它请求补充调查，由你完成本地调查后继续同一会话，直到形成最终方案。

手动交接与 ChatGPT 主动请求本地 Agent 调查的完整步骤同样收录在实战示例文档中。

---

## 8. 双向 AI 协作原理

AWB 通过轻量文本协议 **AWP/1**（Agent-Web Protocol）在 ChatGPT 回复中携带严格起止标记与唯一 `requestId`，工作进程只解析与当前任务匹配的结构化结果：

1. **本地 Agent 发起**：本地 Agent 调用 `ask_web`，插件将业务提示词包装为 AWP/1 协议提交到指定 ChatGPT 会话。
2. **ChatGPT 处理**：ChatGPT 生成结果；若缺少本地上下文，可返回 `requires_action` 只读调查请求（仅在 `allowReverseRequest: true` 时）。
3. **本地 Agent 补充调查**：原 Agent 完成只读调查后调用 `complete_task`，插件把结果续写回同一 ChatGPT 会话（默认最多 3 轮，上限 5 轮，共享总超时）。
4. **结果与产物回传**：最终回复被解析为 Markdown/JSON/文本，并关联本轮生成的图片或文件元数据；需要落盘时由 Agent 调用 `download_artifact` 下载到工作区内指定目录。
5. **ChatGPT 主动委派（另一方向）**：用户在「协作记录」中开启会话协作并让 ChatGPT 获得协作规范后，仅当最新用户消息以 `/awb <任务>` 显式触发且回复包含合法 `AWP_AGENT_REQUEST` 时，请求会进入待确认卡片；用户查看完整任务内容并点击确认后，插件才启动独立 Agent 执行（只读调查或 `general_task` 研发任务），完成后自动回传「完成事项 / 修改内容 / 测试及验收结果 / 剩余问题 / 相关产物信息」，失败、拒绝、权限阻塞或回传失败均如实记录且不会自动重跑。

> 说明：`confirm_only` 模式依赖用户人工确认，并不代表对结构化 Chat Agent 施加了跨平台强制只读沙箱；执行研发任务时 Agent 保留自身工具权限与审批机制，确认前请核对完整任务内容。完整协议与示例见 [AWB-chatgpt-instructions.md](AWB-chatgpt-instructions.md)。

---

## 9. MCP 工具说明

安装插件后自动注册 `agent-web-bridge` MCP 服务，共 6 个工具（参数保持英文技术命名，完整定义见 [src/mcp-server.mjs](src/mcp-server.mjs) 与 [使用指南](docs/zh-CN/usage.md)）：

| 工具 | 作用 |
|---|---|
| `get_capabilities` | 查询桥接能力、上传限制与会话状态（默认精简视图，`verbose: true` 返回完整说明） |
| `list_sessions` | 列出绑定工作区已打开的 ChatGPT 会话及忙碌状态 |
| `ask_web` | 向 ChatGPT 提交任务（`prompt`、`session`，可选 `attachments`、`deliveryMode`、`format`、`allowReverseRequest` 等），返回结果与产物 ID，不自动下载 |
| `complete_task` | `ask_web` 返回 `requires_action` 后，提交只读调查结果（`agentRequestId`、`status`、`content`）并继续原会话 |
| `list_artifacts` | 查询绑定工作区 ChatGPT 产物记录（可按 `scope`、`sessionUrl`、`kind`、`refresh` 筛选） |
| `download_artifact` | 按 `artifactIds` / `artifactId` 下载图片或文件到工作区内目录 `destDir` |

> 普通用户无需手动编写协议标记、请求 ID 或 MCP JSON 参数；本地 Agent 会按照已安装的 Skill 自动完成调用。底层参数示例仅作为进阶开发者参考放在使用指南中。

---

## 10. 快捷命令

### 打开方式（Orca 1.4.311 已实测）

Orca 的命令面板为「跳转到… / Search everything」面板：

- **Windows / Linux**：按 `Ctrl + K`；**macOS**：按 `Cmd + K`；
- 或点击 Orca 左侧边栏的搜索按钮「搜索 bots、工作区和浏览器标签页」；
- 输入 `Agent Web Bridge`，在「操作与设置」下选择对应插件命令并回车执行。

> `Ctrl + Shift + J` 不是 Orca 当前版本的命令面板快捷键，AWB 未注册该快捷键，也不会使用未经验证的快捷键。

### 8 条命令

| 命令 | 默认快捷键 | 说明 |
|---|---|---|
| `Agent Web Bridge: 打开面板` | `Ctrl + Alt + Shift + B`（macOS 为 `Cmd + Alt + Shift + B`） | 打开面板并进入交接工作台 |
| `Agent Web Bridge: 打开产物管理` | 无 | 打开面板并切换到产物管理 |
| `Agent Web Bridge: 打开协作记录` | 无 | 打开面板并切换到协作记录 |
| `Agent Web Bridge: 打开设置` | 无 | 打开面板并弹出设置与工作区 |
| `Agent Web Bridge: 开始协作` | 无 | 按已保存关联配置开启会话协作；目标不明确时引导用户选择，不猜测 |
| `Agent Web Bridge: 结束协作` | 无 | 结束当前唯一开启的会话协作并取消待确认请求，保留关联配置 |
| `Agent Web Bridge: 停止当前任务` | 无 | 仅停止明确选定的单个任务；多任务并存时引导选择 |
| `Agent Web Bridge: 查看协作状态` | 无 | 显示当前工作区授权、已开启会话协作数、待确认请求数与进行中任务数 |

状态栏的 `Agent Web Bridge` 按钮等同于「打开面板」。AWB 未擅自注册其余 7 组默认快捷键，也不修改 Orca 全局快捷键。

### 自定义快捷键

Orca 支持用户自定义命令快捷键：可在 Orca 设置 → 键盘快捷键（Keyboard Shortcuts）中为命令配置绑定；也支持通过用户目录下的 `~/.orca/keybindings.json` 管理（具体格式与界面入口以当前 Orca 版本为准）。插件声明的默认绑定仅在未冲突时生效。

---

## 11. 权限与安全

- **默认禁止对外发送**：每个未授权工作区默认为 `deny_all`，本地 Agent 与网页均无权自行修改授权，`confirmOutboundUpload: true` 也不能绕过用户授权。
- **常见敏感凭据检测**：对外发送正文与回传内容前自动检测常见私钥、API Key、Token 等模式，并拦截 `.env`、`.pem`、`.key`、`.git` 等敏感路径；该检测为启发式规则，不能替代用户自行审查。
- **工作区边界隔离**：上传与下载均严格校验真实路径与符号链接，禁止越界访问其他工作区。
- **人工确认模式（`confirm_only`）**：ChatGPT 主动委派本地任务（包括可修改文件/执行命令的 `general_task`）必须由 `/awb` 显式触发，且始终需要用户在面板查看完整任务内容后确认；确认前不会启动 Agent，Agent 保留自身工具权限与审批机制。
- **本机 MCP 安全**：MCP 服务仅监听 `127.0.0.1` 随机端口，每次启动生成随机 Bearer Token，并绑定到当前工作区。
- **隐私与零侵入**：不读取或导出浏览器 Cookie/Token，不调用 ChatGPT 私有 API，不修改 Orca 源码。

更多说明见 [docs/zh-CN/security.md](docs/zh-CN/security.md) 与 [SECURITY.md](SECURITY.md)。

---

## 12. 兼容性说明

| 项目 | 状态 | 说明 |
|---|---|---|
| **Windows + Orca >= 1.4.291** | **已验证（本地目录正式安装；GitHub 安装可解析至权限确认）** | 当前实测 Orca `1.4.311`；GitHub 远端安装已确认可解析到 `v1.0.0-rc.6` 对应提交并进入审批流程 |
| **macOS / Linux** | **待验证** | 尚未在真机完成全流程测试，不宣称已兼容 |
| **Claude Code（含 DeepSeek 模型）** | **已验证** | 已完成 MCP 闭环、产物下载与多轮双向协作实测 |
| **Codex 及其他 Agent** | **待验证** | 架构与 Agent/模型解耦，暂保留为待验证目标 |
| **网页 AI 平台** | **仅 ChatGPT** | 产物管理、MCP 与双向协作当前仅支持 ChatGPT |
| **Orca 命令面板** | **已验证** | Orca 1.4.311 使用 `Ctrl/Cmd + K` 打开「跳转到…」面板检索插件命令 |

---

## 13. 常见问题

见 [docs/zh-CN/faq.md](docs/zh-CN/faq.md)。常见问题包括：

- 提示「当前工作区对外传输授权为默认禁止对外发送」怎么办？
- Agent 调用 ChatGPT 时需要手动开启「开始协作」吗？
- 为什么 `Ctrl + Shift + J` 没有反应？命令面板如何打开？
- 删除产物记录或协作记录会删除本地文件或网页对话吗？
- 支持 macOS、Linux 或 Codex 吗？

---

## 14. 更新与卸载

```bash
# 更新插件（Git 安装会从当前版本标签更新到最新版本标签）
orca plugin update local.agent-bridge

# 停用 / 重新启用
orca plugin disable local.agent-bridge
orca plugin enable local.agent-bridge

# 卸载插件（自动注销 MCP 服务，不删除已下载到本地的产物文件）
orca plugin uninstall local.agent-bridge
```

> 卸载插件前如需移除已安装的 Skill，可在「设置与工作区 → 环境检查与 Skill 管理」中一键卸载。

---

## 15. 开源许可证与文档

本项目采用 **MIT License** 开源，版权归属：

```text
Copyright (c) 2026 eicoder
```

详见 [LICENSE](LICENSE)。

- **主仓库**：https://github.com/eicoder/orca-agent-web-bridge
- **中文文档**：[安装指南](docs/zh-CN/install.md) · [使用指南](docs/zh-CN/usage.md) · [实战示例](docs/zh-CN/examples.md) · [权限与安全](docs/zh-CN/security.md) · [常见问题](docs/zh-CN/faq.md)
- **English Docs**: [Install](docs/en/install.md) · [Usage](docs/en/usage.md) · [Examples](docs/en/examples.md) · [Security](docs/en/security.md) · [FAQ](docs/en/faq.md)
- **ChatGPT 协作规范**：[AWB-chatgpt-instructions.md](AWB-chatgpt-instructions.md)
- **更新日志**：[CHANGELOG.md](CHANGELOG.md)
- **安全说明**：[SECURITY.md](SECURITY.md)
