# 更新日志

**Orca Agent Web Bridge（AWB）** 的所有重要变更均记录于此文件。

## [1.0.0-rc.6] - 2026-12-29

### 新增
- **交接工作台支持 Bot 聊天（Home Chat 与普通 Bot Chat）**：通过 Orca 官方 CLI 发现 Bot 与 Bot 聊天，在本地会话选择器中按 Bot 分组展示 Home Chat、普通聊天、关闭状态与暂停状态，支持多个 Bot 与多 Home Chat；支持从 Bot 聊天获取最新回复及文件，并可将正文回填至所选本地 Bot 聊天（带确认、requestId、等待状态与幂等重放）。
- **Bot 聊天安全边界**：Bot 聊天使用独立的 Bot ID + Session ID 归属校验，保留普通工作区 Agent 的既有白名单校验；Bot 回复中的相对路径不按当前项目工作区猜测解析，改为明确提示并要求完整路径；文件仍以当前项目工作区为授权范围，不自动获得 Bot 文件夹或其他项目访问权限。
- **旧版 Orca 降级**：Bot CLI 不可用时自动降级，不影响原有普通 Agent 会话、草稿与回填功能。

## [1.0.0-rc.5] - 2026-12-26

### 新增
- **交接工作台支持 Gemini**：支持识别 `gemini.google.com`（含多账号 `/u/<n>/app` 与对话页）、正文回填、附件上传（图片与文档分流及卡片校验）与回填并发送确认。

## [1.0.0-rc.4] - 2026-12-26

### 修复
- **多窗口工作区串台**：顶部工作区栏支持点击切换与锁定目标工作区（按面板独立 `sessionStorage` 隔离，锁定后忽略主窗口 `workspace.changed` 事件）；后端 `sendAgent`、`readAgent`、`agentStatus` 补齐 `bound_worktree` 锁定模式支持，在保留工作区白名单与归属校验的前提下避免被主窗口上下文拦截。
- **空白 Agent 会话引导**：Agent 会话空列表提示补充说明新建空白 Agent 需先发送首条消息激活后才会显示。

## [1.0.0-rc.3] - 2026-12-26

### 修复
- **Orca 插件 Worker 无法定位或调用 CLI**：`resolveOrcaCli` 在 PATH 之外增加 `ORCA_CLI_COMMAND`、从 `process.execPath` 推导 Orca 安装目录与常见安装路径（Windows `%LOCALAPPDATA%\Programs\orca` 等）的回退逻辑，修复 Worker 未继承交互式 PATH 时刷新工作区提示 `orca_not_found_in_path` 的问题。

## [1.0.0-rc.2] - 2026-12-17

### 新增
- **ChatGPT 主动研发任务委派（P07.4A.0）**：保留六类只读调查任务，新增通用任务类型 `general_task`（代码开发、文件修改、问题修复、命令执行、测试验证等）；仅当 ChatGPT 本轮最新用户消息以 `/awb <任务>` 显式触发且回复包含合法 `AWP_AGENT_REQUEST` 时识别请求，经用户查看完整任务内容并确认后启动独立 Agent，完成后自动回传结果；Scene B 仍仅允许六类只读调查。
- **完整协作说明**：协作配置区域新增「查看完整协作说明」「复制完整协作说明」，并保留「填入协作说明」；新增 `AWB-chatgpt-instructions.md`（AWP/1 实际协议与 `/awb` 触发规则）。
- **暗色主题 Logo**：新增 `assets/icon/agent-web-bridge-dark.svg`，保持正式品牌 Logo 的图形、比例、节点位置与渐变方向，仅提高深蓝色部分在暗色背景下的亮度；面板根据 Orca 当前主题自动切换，并支持运行时切换无需重启。
- **中文品牌封面**：新增中文版 GitHub Social Preview（`assets/brand/social-preview.png`，1280×640），原英文封面保留为 `assets/brand/social-preview.en.png`。
- **MIT 开源许可证**：根目录新增标准 `LICENSE`（`Copyright (c) 2026 eicoder`），Manifest 增加 `license: "MIT"`，发布包同步包含许可证；新增 `SECURITY.md` 说明安全边界与漏洞报告方式。
- **实战使用示例**：新增 `docs/zh-CN/examples.md` 与 `docs/en/examples.md`，覆盖手动交接、AI 网页设计与代码实现、AI 生图与项目资源、文档与文件生成、代码审查、ChatGPT 主动请求调查、多轮自主协作 7 个场景。
- **命令面板与快捷键说明**：补充 Orca 命令面板的实际调用方式、8 条快捷命令逐条说明，以及用户自定义快捷键的官方配置方式。

### 变更
- **仓库与分发结构规范化**：仓库根目录即为可直接由 Orca 通过 Git URL 安装的插件目录（含 `orca-plugin.json`），源码位于 `src/`；`scripts/build-release.mjs` 继续生成干净的独立发布包 `dist/orca-agent-web-bridge/`，仅维护一套业务源码。
- **手动刷新与会话状态同步（P07.3B.1）**：面板右上角新增全局刷新按钮（设置按钮左侧），可重新确认当前工作区、刷新 Agent 与 ChatGPT 会话列表并同步交接工作台；刷新保留草稿、附件及仍有效的会话选择，失效会话明确提示重新选择；刷新期间按钮禁用并旋转，带竞态与工作区切换保护。
- **中英文 README 重构**：按产品介绍、核心价值、功能、截图、安装、快速开始、示例、协作原理、MCP 工具、快捷命令、安全、兼容性、常见问题、更新卸载与许可证重新组织，突出产品价值与快速上手。
- **文档同步**：安装、使用、安全、常见问题文档同步更新至最新候选版与真实远端安装方式。

### 修复
- **工作区迁移授权安全（P07.4A.0）**：工作区别名迁移仅在本地主机、路径唯一且 repoId 匹配时执行；存在同名路径或无法确认身份时不继承旧授权策略/协作关联。
- **研发任务失败如实记录（P07.4A.0）**：启动失败、权限阻塞/等待审批、对外授权拒绝、回传失败均更新任务与协作记录，不误判成功，不自动重新执行。
- **工作区标识变化恢复（P07.3B.1）**：修复 Orca 工作区 ID 从历史 `repoId::路径` 形式变为 `identity:...` 形式后，既有交接工作台实例与工作区设置/授权/协作记录无法被识别而误显示「建立你的第一份交接」的问题；新增非破坏性工作区别名迁移，旧存储键保留，新键恢复草稿、附件与会话选择。
- **内联 Data URL 产物下载**：修复产物记录的下载地址为 `data:image/...` 时被误送入 HTTPS 直连校验并返回 `url_not_allowed` 的问题；改为跳过直连校验并由页面辅助流程执行安全解码与校验。
- 测试夹具改为在运行时创建跨平台目录链接，移除对特定开发机绝对路径的依赖。

## [1.0.0-rc.1] - 2026-12-17

### 新增
- **交接工作台**：支持从 Orca 内置 Chat Agent 读取最新回复、自动识别正文中的本地文件、人工确认工作区外文件、预览正文及一键回填或回填并发送至 ChatGPT。
- **正式品牌标识**：接入正式矢量 Logo（`assets/icon/agent-web-bridge.svg`）至插件面板左上角、中英文文档及 GitHub Social Preview。
- **产物管理（紧凑文件管理器）**：按规范化 ChatGPT 会话 URL 分组记录网页生成的图片与可下载文件，排除用户上传图片误识别；支持图片预览（含本地直读、HTTPS/Cookie 鉴权、Blob 与合法 Data URL）、原图/预览图诚实标注、后台并发下载队列（工作区与目标目录隔离、网页串行锁保护）、单条及批量下载、失效链接重获、来源网页直达、安全类型允许列表打开本地文件、打开下载目录与系统原生目录选择（Windows 已实测），以及业务层错误信息脱敏清洗。
- **MCP 接入与 Skill 管理**：通过 Orca 官方 `contributes.mcpServers` 自动注册 `agent-web-bridge`（`get_capabilities`、`list_sessions`、`ask_web`、`complete_task`、`list_artifacts`、`download_artifact`）；设置弹窗内置用户级/项目级 `agent-web-bridge` Skill 检测、安装、更新与卸载。
- **双向 AI 协作**：支持 Agent 主动调用 ChatGPT 并在多轮 `requires_action` 中补充本地只读调查（无需开启 Web 监听），以及 ChatGPT 主动请求本地 Agent 的人工确认模式（`confirm_only`）。
- **安全与权限控制**：未授权工作区默认禁止对外发送（`deny_all`），仅用户可通过设置修改；自动检测常见敏感凭据；严格工作区路径与符号链接隔离；会话互斥锁与 16 分钟租约隔离；待确认请求 15 分钟自动过期；插件重启自动中止未完成任务。
- **8 条 Orca 快捷命令**：统一 `Agent Web Bridge:` 前缀，支持直达各视图、开始/结束协作、停止单个任务与查看协作状态。
- **统一设置与环境检查**：右上角齿轮统一收口对外授权、默认 Agent/模型、默认下载目录（`<工作区>/agent-web-bridge-artifacts`）、高级参数与 ChatGPT/MCP/Skill 实时环境检查。
