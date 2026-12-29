# AWB Bot Chat 核心功能适配实施报告

- 日期：2026-12-29
- 版本：`1.0.0-rc.6`（基于 `1.0.0-rc.5` 增量）
- 实施对象：`agent-web-bridge`（AWB）
- 本轮范围：Bot Chat 发现、选择、回复/文件获取、网页 AI 回填、本地 Bot Chat 回填、刷新与状态管理；**未实现**自动调度、任务聊天创建/关闭/重置、完整历史、消息监听、多任务编排、ChatRef 大规模重构或独立 Bot 页面。

---

## 1. 完成事项

1. **Bot 与聊天发现**
   - 新增 Orca 官方 CLI 适配：`orca bot list --json`、`orca bot chats --bot <name> --all --json`。
   - 解析并保留 Bot ID、名称、Agent、暂停状态、聊天数量、`hasHome`；解析聊天 `id`、`title`、`home`、`homeOf`、`closed`、`self`、`lastTurn` 等。
   - 支持多个 Bot、多 Home Chat（`homeOf: "owner"` 或成员账号）、普通 Bot Chat 与已关闭聊天。
   - 增加 CLI 能力探测与旧版 Orca 降级：Bot 命令缺失时返回 `supported: false`，不阻塞原有工作区 Agent 功能。

2. **本地会话选择器与分组展示**
   - 来源选择器新增「当前工作区」与「Bot 聊天」分组；Bot 组按 Bot 分组展示，明确标识 `Home Chat（主聊天）`、普通聊天、已关闭聊天、Bot 已暂停。
   - 目标选择器同时支持「AI 对话」与「Bot 聊天」两组，可选择本地 Bot Chat 作为回填目标。
   - 同一 Session ID 在分组间去重；支持搜索 Bot 名称/聊天标题。
   - 选择保存到实例并可恢复；失效、关闭、暂停状态均有明确提示，不自动切换到其他聊天、不改变当前项目工作区。

3. **会话来源模型与安全寻址**
   - 新增轻量 `SelectedBotChat` 模型（`botId`、`botName`、`sessionId`、`home`、`homeOf`、`title`），实例字段 `selectedBotChat`（来源）与 `selectedBackfillBotChat`（本地回填目标），均向后兼容旧实例。
   - 保留 `lookupChatAgent` 原有工作区白名单校验；Bot Chat 使用独立归属校验：按 Bot ID 精确匹配，再实时执行 `orca bot chats --bot <canonicalName> --all` 确认 Session ID 属于该 Bot。
   - 拒绝伪造/不匹配/非法 Session ID、已关闭聊天发送、暂停 Bot 发送；不自动创建、重开或重置聊天。

4. **获取 Bot 聊天回复**
   - 复用 `orca agent read` 与原有回复提取逻辑，`readAgent` 支持 `botChat` 参数并返回统一 `AgentReadResult`（附带 `sourceKind`、`botChat`、`chatClosed`、`botPaused`）。
   - 仅提取最新有效 assistant 回复；区分空聊天、无回复、仍在生成、关闭聊天（可读历史）、读取失败等情况。
   - 前端校验返回 Session 与当前选择一致，并用选择序号/请求序号防止迟到结果覆盖新选择。

5. **获取文件与路径授权**
   - `extractFilesFromText` 增加 `sourceKind: 'workspace-agent' | 'bot-chat'`。
   - Bot 回复中的绝对路径仍以当前项目工作区为授权根进行校验、预览、确认与上传；工作区外绝对路径仍需逐次用户确认。
   - Bot 回复中的相对路径不按当前项目工作区猜测解析，生成带 `relative_base_ambiguous` 原因的不可选候选并显示明确警告，要求改用完整路径。
   - 原有符号链接检查、敏感文件限制、大小限制、出站授权策略全部保持不变。

6. **回填网页 AI**
   - 来源选择 Bot Chat 后，正文与文件可复用现有 `backfillToAi` 流程回填到 ChatGPT/Gemini 等网页 AI（正文写入、附件上传、状态确认、发送确认、取消、草稿保护、出站策略均未改动）。

7. **回填本地 Bot Chat**
   - 在现有目标选择器中增加 Bot 聊天；选中后底部按钮切换为「发送到 Bot Chat」。
   - 发送前通过确认弹窗展示目标 Bot/聊天和正文预览；调用现有 `bridge.agent.send`（服务端重新验证 Bot + Chat 归属），保留 `requestId`、幂等 `retry-request` 处理与 `bridge.agent.status`（`orca agent wait`）单次状态查询。
   - 已关闭聊天、暂停 Bot、附件存在（本地 Bot Chat 仅发送正文）、发送失败、结果未知均明确提示，不自动切换目标或重复发送，失败时保留草稿。

8. **刷新与状态管理**
   - `refreshScope` 并行刷新 `bridge.scope.targets` 与 `bridge.botChats.list`，纳入全局刷新与选择器刷新按钮。
   - 刷新保留草稿、附件及仍有效的来源/目标选择；失效 Bot 聊天明确提示；无持续高频轮询（仅发送确认后一次 `agent wait` 查询）。

---

## 2. 修改文件及主要实现

### 新增文件

| 文件 | 主要实现 |
|---|---|
| `src/lib/chat-session.ts` | 无 Node 依赖的 `bareSessionId` / `validSessionId`，供 Worker 与面板共用。 |
| `src/lib/bot-chat-model.ts` | 纯模型与解析：`parseBotListPayload`、`parseBotChatsPayload`、`normalizeSelectedBotChat`、`validateBotChatOwnership`、`checkBotChatAction`、`botChatLabel`、`dedupeBotChatsBySessionId`、`extractReplyMessages`、`isUnsupportedBotCliError`、`normalizeBotCatalogResult` 等。 |
| `src/lib/bot-chats.ts` | CLI 适配：`listBotChatsCatalog()`（`orca bot list` + 并发 `orca bot chats --bot <name> --all`）、`verifyBotChatSelection(raw, 'read' | 'send')`（实时归属与生命周期校验）；旧版命令缺失识别与降级。 |
| `src/bot-chats.test.ts` | Bot 列表/聊天解析、多 Bot/多 Home Chat、归属校验、关闭/暂停、标签/去重、回复提取、旧版能力降级等纯逻辑测试。 |
| `docs/reports/implementation/assets/bot-chat-source-picker.png` | 来源会话选择器 Bot 聊天分组 UI 截图（模拟宿主渲染）。 |
| `docs/reports/implementation/assets/bot-chat-target-picker.png` | 目标对话选择器 AI/Bot 聊天分组 UI 截图（模拟宿主渲染）。 |

### 修改文件

| 文件 | 主要改动 |
|---|---|
| `src/protocol.ts` | 新增 `BotInfo`、`BotChatInfo`、`BotChatCatalogResult`、`SelectedBotChat`；`WorkspaceInstance` / `InstanceUpdatePatch` 增加 `selectedBotChat`、`selectedBackfillBotChat`；`AgentReadResult` / `AgentStatusResult` 增加可选来源字段；`ExtractFilesResult` 增加 `sourceKind` / `relativeBase` / `warnings`；`PluginRequests` 扩展 `bridge.botChats.list` 及 `agent read/send/status` 的 `botChat` 入参、`files.extract` 的 `sourceKind`。 |
| `src/lib/instances.ts` | 规范化/校验/持久化 `selectedBotChat`、`selectedBackfillBotChat`，默认值与迁移值为 `null`，旧数据原样兼容。 |
| `src/lib/agents.ts` | 新增 `resolveChatTarget` 统一解析工作区 Agent 与 Bot Chat；`readAgent` / `sendAgent` / `agentStatus` 复用原实现并支持 `botChat`；保留 `lookupChatAgent` 工作区校验；Bot 分支额外校验项目工作区映射、实时 Bot/Chat 归属；`extractReplyMessages` 提取最新 assistant 回复。 |
| `src/lib/files.ts` | 新增 `isDefiniteAbsoluteLocalPath`、Bot Chat 相对路径歧义候选与警告；引用来源 `sourceKind`/`relativeBase`/`warnings` 返回值；原有授权/预览/扫描/上传校验逻辑未放宽。 |
| `src/worker.ts` | 注册 `bridge.botChats.list` 处理器；原有 agent 接口继续复用。 |
| `src/workbench.ts` | Bot 目录刷新、来源/目标分组选择器、选择持久化与恢复、Bot Chat 获取回复、文件提取来源、本地 Bot Chat 回填确认/发送/状态、全局刷新与失效提示、竞态隔离。 |
| `src/workbench.html` | 来源按钮文案改为「来源会话 / 选择本地会话」，会话对话框脚注更新。 |
| `src/workbench.css` | 会话分组标题、Bot 分组/缩进行、主聊天/已暂停徽标、提示样式。 |
| `src/worker.test.ts` | 新增 3 个测试：Bot 来源文件提取与相对路径歧义/授权、Bot 选择字段持久化与旧数据兼容、非法/不匹配 botChat 请求拒绝。 |
| `orca-plugin.json` | 版本升级为 `1.0.0-rc.6`。 |
| `CHANGELOG.md` | 新增 `1.0.0-rc.6` 变更记录。 |
| `README.md` / `README.en.md` / `docs/zh-CN/usage.md` / `docs/en/usage.md` | 同步 Bot 聊天交接能力与使用说明（中英文文档保持同步）。 |

---

## 3. 会话发现与寻址方案

### 3.1 发现链路

```
bridge.botChats.list
  → listBotChatsCatalog()
      → orca bot list --json
      → 对每个 Bot 并发执行 orca bot chats --bot <name> --all --json
      → 解析为 BotInfo[] + BotChatInfo[] + per-bot errors
  → 面板缓存 botCatalog，纳入 refreshScope / 全局刷新 / 选择器刷新
```

- `--all` 用于同时展示已关闭聊天，便于识别关闭状态及恢复失效选择提示；JSON 中的 `id` 统一规范化为裸 `orcaSessionId`（兼容 `chat:` / `orca_session_id:` 前缀）。
- 不依赖固定 Bot 名称、Session ID 或标题；Home Chat 以 `home === true` 判定，`homeOf` 区分 owner 与成员 Home Chat。
- CLI 不支持 Bot 命令（`Unknown command` / `method_not_found` / `incompatible_runtime`）时返回 `supported: false` 与明确提示，不抛出到旧有工作区功能。

### 3.2 会话来源与寻址

- 普通 Agent 来源：继续使用 `selectedAgentSessionId` 与 `lookupChatAgent` 的当前工作区白名单校验。
- Bot Chat 来源：保存 `SelectedBotChat { botId, botName, sessionId, home, homeOf, title? }` 到 `selectedBotChat`；回填目标保存到 `selectedBackfillBotChat`。
- 所有 `bridge.agent.read/send/status` 请求在带 `botChat` 时：
  1. 严格规范化选中的 Bot Chat（含 Session ID 格式）；
  2. 校验 `botChat.sessionId === agentSessionId`；
  3. 校验当前项目工作区映射（`resolveWorkspaceMapping`，不改变绑定工作区）；
  4. 调用 `verifyBotChatSelection`：实时执行 `orca bot list` 按 `botId` 找到 Bot，再执行 `orca bot chats --bot <canonicalName> --all` 确认 Session ID 确实属于该 Bot；
  5. 发送操作额外拒绝暂停 Bot（`bot_paused`）与已关闭聊天（`bot_chat_closed`）；读取允许已关闭聊天读取历史。
- `lookupChatAgent` 未删除、未放宽；Bot 路径不接受任意 Session ID 绕过归属校验。

---

## 4. 文件路径解析及授权方案

### 4.1 对象区分

| 概念 | 本轮处理 |
|---|---|
| 聊天所属工作区 | Bot Chat 属于 Bot 文件夹工作区；文件提取**不**把 Bot 文件夹作为授权根。 |
| 当前项目工作区 | `workspaceId` 对应的实例工作区，是 `extractFilesFromText` / `authorizeFile` / `previewFile` / `validateAttachmentsForUpload` 的授权范围根。 |
| 文件实际所在路径 | 通过 `lstat` / `realpath` 解析后的 `candidate.path` / `realPath`。 |
| 文件授权范围 | 以当前项目工作区 `lexicalRoot` / `realRoot` 判断 `outsideWorkspace`；工作区外文件仍必须用户逐次确认。 |

### 4.2 路径处理规则

- **绝对路径**（Windows 盘符、UNC、file://、类 Unix 绝对路径）：沿用现有解析与安全检查；中文、空格路径、Markdown 链接/代码块/引用路径继续由现有 `extractPathMentions` + `resolveBareWindowsWithSpaces` 处理。
- **Bot 回复中的相对路径**：`sourceKind === 'bot-chat'` 时不再按当前项目工作区根解析，生成 `exists: false`、`reason: 'relative_base_ambiguous'` 的不可选候选，并在文件列表、文件详情与反馈条中明确提示「解析基准不明确，请使用完整路径或手动添加」，同时返回 `relativeBase: 'ambiguous'` 与 `warnings`。
- **工作区 Agent 回复**：保持原有行为，相对路径按当前工作区根解析（回归测试覆盖）。
- **安全校验未放宽**：符号链接逃逸（`symlink_escape`）、敏感文件限制、大小限制、出站授权策略（`deny_all` / `text_only` / `allow_attachments`、凭据扫描）均未修改。

---

## 5. UI 修改及截图

### 5.1 UI 修改

- 来源选择器标题改为「选择本地会话」，分组为「当前工作区」与「Bot 聊天」；Bot 聊天按 Bot 分组缩进展示，Home Chat 显示「Home Chat（主聊天）」，普通聊天显示标题/未命名聊天，并附带 `主聊天 / 普通聊天 / 已关闭 / Bot 已暂停 / 当前聊天` 状态。
- 目标选择器改为「选择目标对话」，分组为「AI 对话」与「Bot 聊天」；选中本地 Bot 聊天后，底部主按钮变为「发送到 Bot Chat」，隐藏「回填并发送」；确认弹窗展示目标与正文预览。
- 失效/关闭/暂停提示：
  - 来源失效时：`来源 Bot 聊天已失效 · 重新选择`，并在来源提示区显示 `origin-warning`；不自动切换。
  - 来源聊天已关闭：提示可读历史但不可发送；暂停 Bot：提示可读历史但发送会被拒绝。
  - 目标 Bot 聊天关闭/暂停/失效/存在附件：就绪区明确原因并禁用发送按钮。
- 文件列表对 `relative_base_ambiguous` 显示「相对路径无法确定基准，请改用完整路径」，不可勾选自动添加。
- 选择器脚注显示当前工作区会话数、Bot 聊天数；刷新按钮与全局刷新同步更新 Bot 列表与聊天列表。

### 5.2 截图（模拟宿主渲染）

> 以下截图由临时本地静态渲染脚本使用模拟 `orca` 宿主数据生成，仅用于确认布局与文案；**不是真实 Orca 插件环境验收截图**，真实环境截图需用户授权加载开发插件后补充。

![来源会话选择器：当前工作区与 Bot 聊天分组](./assets/bot-chat-source-picker.png)

![目标对话选择器：AI 对话与 Bot 聊天分组](./assets/bot-chat-target-picker.png)

真实插件面板（加载本地开发插件后通过 `orca plugin shot` 捕获，当前工作区尚无交接实例，显示创建入口）：

![真实插件面板](./assets/real-plugin-panel.png)

---

## 6. 自动化测试结果

| 检查项 | 命令 | 结果 |
|---|---|---|
| 单元测试 | `orca plugin test . --json` | **86 / 86 通过**（8 个测试文件；新增 10 个 Bot 相关用例：`src/bot-chats.test.ts` 7 个 + `src/worker.test.ts` 3 个） |
| 插件清单校验 | `orca plugin validate . --json` | **valid，0 errors**（版本 `1.0.0-rc.6`） |
| 面板检查 | `orca plugin check .` | 通过（`orca-plugin.json: ok`；当前插件为 HTML 面板，Orca 提示“无 components panels 或 custom editors 需要检查”） |
| 发布构建 | `node scripts/build-release.mjs` | **成功**（生成 `dist/orca-agent-web-bridge/`；审计提示沿用既有研究报告中含本机主目录路径，不影响构建成功） |
| TypeScript 类型检查 | 缓存 TypeScript 5.9.3 执行 `tsc -p . --noEmit` | 本次修改/新增文件 **0 错误**；项目原有未修改文件 `src/lib/artifacts/downloader.ts`、`src/lib/mcp-bridge.ts` 存在 4 处与本轮无关的 `Buffer` / `ArrayBufferLike` 类型兼容错误（与当前 TS/@types/node 组合有关）。项目未安装 `typescript`，`npx tsc` 不可用，因此使用本机缓存编译器执行并如实记录。 |

新增测试覆盖：
- Bot / 聊天列表解析、Home Chat 与普通聊天识别、多 Bot、多 Home Chat（成员账号 `homeOf`）。
- 非法 Session ID / 非法 botChat 选择拒绝；Bot 与 Chat 归属不匹配拒绝。
- 已关闭聊天读取允许、发送拒绝；暂停 Bot 发送拒绝。
- 回复读取仅取最新 assistant 回复及截断标记。
- Bot 回复文件提取：绝对路径在当前项目工作区可授权、工作区外需确认、相对路径标记 `relative_base_ambiguous` 并提示；普通 Agent 相对路径行为回归。
- 选择字段持久化与旧实例向后兼容。
- 旧版 Orca Bot CLI 不支持时返回 `bot_cli_unsupported` / `unsupported: true` 降级。

---

## 7. 真实环境验收结果

### 7.1 已完成（严格只读）

| 验收项 | 方式 | 结果 |
|---|---|---|
| Bot 发现 | 真实 Orca CLI `orca bot list --json` / 调用 `listBotChatsCatalog()` | 通过：发现本机 Bot「小东西-研发总管」（`paused: false`，`hasHome: true`），并读取其 2 个聊天（Home Chat `c9d77147-...` + 普通聊天 `fe686d2e-...`）。 |
| Bot 聊天识别 | 真实 `orca bot chats --bot ... --all --json` | 通过：Home Chat `home: true, homeOf: "owner", closed: false`；普通聊天 `home: false, closed: false`。 |
| 归属校验 | 真实调用 `verifyBotChatSelection`（只读） | 通过：有效 Home Chat 选择 `action: "read"` 校验成功；伪造 Bot ID 返回 `bot_not_found`。 |
| 获取回复 | 通过 `readAgent` + 真实 `orca agent read` 读取 Home Chat | 通过：返回 `ok: true`、`sourceKind: "bot-chat"`、`agentSessionId` 匹配、`entryCount: 3`，成功提取最新 assistant 回复（仅记录长度与预览元数据，未写入报告正文）。 |
| 状态查询 | 通过 `agentStatus` 读取 Home Chat 状态 | 通过：返回 `ok: true` 与 `agentState: "done"`。 |
| 真实插件加载 | 卸载旧 GitHub 版本 `eicoder.agent-bridge` 后，批准并加载 `local.agent-bridge 1.0.0-rc.6`（开发文件夹，来源 `dist/orca-agent-web-bridge`） | 通过：插件状态 `running`，无加载错误；已打开真实面板（见 `assets/real-plugin-panel.png`）。 |
| 真实 Worker `bridge.botChats.list` | 通过 `orca plugin dev request local.agent-bridge bridge.botChats.list` | 通过：实时返回 Bot 列表与 2 条聊天（Home Chat + 普通聊天），无错误。 |
| 真实 Worker 工作区范围 | 通过 `bridge.scope.targets` / `bridge.workspace.list` | 通过：正常返回当前工作区 Agent 与 AI 标签页。 |
| 真实 Worker `bridge.agent.read` | 通过 `bridge.agent.read` 带 Home Chat 的 `botChat` 读取 | 通过：`sourceKind: "bot-chat"`，`chatClosed: false`，返回最新 assistant 回复。 |
| 真实 Worker `bridge.files.extract` | 通过 `bridge.files.extract` 传入 `sourceKind: "bot-chat"` 与绝对/相对/工作区外路径 | 通过：项目内绝对路径可识别并可上传；相对路径返回 `relative_base_ambiguous` 警告且不可上传；工作区外路径 `outsideWorkspace: true`、`requiresConfirmation: true`。 |

### 7.2 未执行（需用户明确授权）

以下验收项**未执行，不得视为已通过**：

| 验收项目 | 状态 | 原因 |
|---|---|---|
| 真实面板中点击创建交接实例、选择 Home Chat / 普通 Bot Chat、获取回复/文件、切换与刷新 | 未执行 | 已打开真实面板，需用户或明确授权后再进行点击交互；避免改动真实工作台数据。 |
| 回填 ChatGPT（正文/附件） | 未执行 | 会写入网页 AI 内容，需用户授权。 |
| 回填 Home Chat / 普通 Bot Chat（真实发送） | 未执行 | `orca agent send` 属写操作；按要求未发送。 |

---

## 8. 原有功能回归结果

- `orca plugin test .` **86/86 通过**，覆盖原有：工作区映射与别名迁移、实例存储/迁移、文件提取/授权/预览/符号链接拦截、AWP/1 协议与双向协作、产物管理、MCP、能力描述、旧版 panel UI 测试等。
- 普通工作区 Agent 读取/发送/状态路径仍先调用 `lookupChatAgent`，既有 `workspace_context_mismatch`、`workspace_not_found`、`agent_not_in_workspace`、`prompt_too_long` 等守卫用例全部通过。
- 原有 `selectedAgentSessionId`、`selectedChatGpt`、草稿、附件、出站授权、Skill、协作记录数据结构保持不变；新增字段均可选且旧实例加载为 `null`。
- 原有网页回填 `backfillToAi` 未修改；选择 Bot Chat 作为来源时沿用同一回填与安全流程。

---

## 9. 安全检查结果

- **未降低既有安全限制**：
  - `lookupChatAgent` 原工作区白名单保留；
  - Bot Chat 读取/发送/状态请求均实时执行 Bot 列表 + Bot 聊天列表归属校验，拒绝不匹配/伪造 Session ID；
  - 发送额外拒绝已关闭聊天与暂停 Bot，不自动重开、创建或重置聊天；
  - 文件提取仍以当前项目工作区为授权根，Bot 文件夹/项目外文件不自动授权，仍需逐次确认；
  - Bot 回复相对路径不猜测解析，明确提示；
  - 符号链接逃逸、敏感文件、凭据扫描、上传大小、出站授权策略未改动。
- **不依赖私有存储**：Bot 信息全部通过官方 CLI JSON 获取，未读取 `profile-state.db` 或会话数据库。
- **无持久化轮询**：未新增后台定时器或高频轮询；仅在用户触发发送后执行一次 `agent wait` 状态查询。
- **旧版降级**：Bot CLI 不可用时 `supported: false`，原有工作区 Agent 功能不受影响。

---

## 10. 剩余问题及未验证事项

1. **真实环境 UI/写入验收未执行**：需用户授权后加载开发插件并批准权限，再进行真实面板选择、获取回复/文件、回填 ChatGPT 与向 Home Chat / 普通 Bot Chat 发送低风险测试内容（例如“AWB Bot Chat 交接测试，无需执行任务”）的验收。
2. **本地 Bot Chat 附件**：`orca agent send` 只发送文本；当前 UI 在选择本地 Bot Chat 目标且存在已选附件时会明确阻止发送并提示先移除附件，不静默丢弃附件。未实现文件上传到 Bot Chat（超出本轮范围）。
3. **“网页 AI 回复”来源**：当前工作台沿用既有「来源本地会话 → 编辑正文 → 目标回填」流程；回填本地 Bot Chat 时发送的是用户在编辑区中的当前正文（可手动粘贴网页 AI 回复）。本轮未新增“自动抓取 ChatGPT 回复作为来源”的功能（不在要求清单内）。
4. **多 Home Chat 展示**：成员 Home Chat 以 `Home Chat（account:...）` 展示；真实团队共享环境的 UI 未验收。
5. **TypeScript 全量类型检查**：本次改动文件 0 错误；项目原有 `downloader.ts` / `mcp-bridge.ts` 存在 4 处 `Buffer` 与 `ArrayBufferLike` 兼容类型错误，与当前 TS/@types/node 版本组合有关，未在本轮做无关修改。
6. **发布构建审计提示**：`scripts/build-release.mjs` 报告历史研究报告 `docs/reports/research/orca-home-chat-investigation.md` 含本机主目录路径（非本轮新文件；不影响构建成功）。本实施报告未写入本机主目录路径。
7. **旧版 Orca 版本边界**：未在低于本机 `1.4.324` 的真实 Orca 上验证；通过模拟 `Unknown command` / `method_not_found` / `incompatible_runtime` 测试降级逻辑。

---

## 11. 相关产物信息

- 插件版本：`1.0.0-rc.6`（`orca-plugin.json`）
- 发布构建目录：`dist/orca-agent-web-bridge/`（由 `scripts/build-release.mjs` 生成）
- 测试入口：`orca plugin test . --json` → 86/86 通过
- 清单校验：`orca plugin validate . --json` → valid
- 类型检查：缓存 TypeScript 5.9.3 → 修改/新增文件 0 错误（原有 2 个未修改文件 4 处既有类型兼容错误已如实记录）
- UI 预览截图：
  - `docs/reports/implementation/assets/bot-chat-source-picker.png`
  - `docs/reports/implementation/assets/bot-chat-target-picker.png`
  - `docs/reports/implementation/assets/real-plugin-panel.png`（真实插件面板）
- 本机 Orca 插件状态：旧 `eicoder.agent-bridge`（GitHub `1.0.0-rc.5`）已卸载；开发插件 `local.agent-bridge 1.0.0-rc.6` 已批准并处于 `running`，来源目录 `dist/orca-agent-web-bridge`。
- 未执行 Git 提交、推送或标签操作；现有历史标签与远端未改动。
