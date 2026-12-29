# Orca 插件聊天读取能力调查：Home Chat 与普通 Chat

- 调查日期：2026-12-29
- 调查对象：本项目插件 `agent-web-bridge`（`E:\project-ohter\ai\orca-agent-bridge-poc`，版本 `1.0.0-rc.5`）
- 本机 Orca：`1.4.324`（`orca --version`）
- 调查性质：**严格只读**。未修改任何源码、插件配置、依赖、Bot 或聊天；仅执行只读 CLI、读取本机安装目录源码/类型定义，并写入本报告。

---

## 0. 结论摘要

- **Orca 官方能力支持读取 Home Chat。** Home Chat 在底层就是一个普通 `kind: "chat"` 的结构化 Agent 会话，拥有独立的 `orcaSessionId`，归属 Bot 的文件夹工作区（`folder:<id>`，路径 `~/.orca/bots/<folder>`）。官方 CLI 的 `orca bot chats`、`orca agent show/read/send` 可以直接识别和访问它。
- **当前插件无法读取 Home Chat 的根因是插件按“当前项目工作区”强隔离，且完全没有接入 Bot 聊天发现接口。** 插件列出会话时调用 `orca agent list --worktree <当前工作区选择器>`，并校验每个返回会话的 `worktreeId` 必须等于当前工作区；Home Chat 属于 Bot 文件夹工作区，因此被排除。即使知道 Home Chat 的 Session ID，插件的 `lookupChatAgent` 也会因“不在当前工作区列表”而返回 `agent_not_in_workspace`，阻止读取、发送和状态查询。
- **不涉及 Orca API 限制，也不涉及权限限制。** Bot 聊天 RPC（`bots.list` / `bots.chats` 等）在 Orca 运行时已存在，CLI 本地调用可用；插件缺少的是“Bot 聊天”这一层发现、寻址与生命周期适配。
- **不需要重构整个插件即可支持。** 现有 CLI 调用层（`src/lib/cli.ts`）、读取/发送/等待原语（`readAgent` / `sendAgent` / `agentStatus`）和面板协议都可以复用，主要缺口是：Bot 与聊天发现、会话寻址从“工作区绑定”解耦、全量历史读取、消息变更监听与任务聊天创建流程。
- **推荐方案：** 先以低成本方案直接补充 Bot Chat 适配（复用官方 CLI），同时引入统一的 `ChatRef` 抽象作为后续演进方向；不需要采用“主聊天纯人工、普通聊天调度”的退让方案，除非短期不想改动插件。

---

## 1. 调查结论（逐项回答）

### 1.1 为什么当前插件只能读取新建聊天？

当前插件读取的是**当前工作区内的 Chat Agent 会话**，而不是“Orca 全局聊天”。完整链路如下：

1. 面板通过 `bridge.scope.targets` 请求当前工作区（或工作区切换器中手动锁定的工作区）的会话范围。
2. `scopeTargets`（`src/lib/workspace.ts:409-528`）先通过 `resolveWorkspaceMapping` 把宿主 `workspace.list` 中的工作区 ID 映射为 CLI 选择器（`identity:` / `id:` / `path:`）。
3. `listCliAgents`（`src/lib/workspace.ts:382-407`）执行 `orca agent list --worktree <selector> --json`。
4. 为防止越界，`listCliAgents` 还会校验返回的每个会话：
   ```ts
   const outside = agents.filter((agent) => !sameWorkspaceRef(agent.worktreeId, mapping.cliWorktreeId))
   if (outside.length > 0) return { ok: false, agents: [], error: ... }
   ```
   即任何 `worktreeId` 不属于当前工作区的会话都会被整批拒绝。
5. 面板的 `agents()`（`src/workbench.ts:171`）只从 `scope.cliAgents` 中筛选 `chat` / `structured` / `structured-chat` 类型，来源列表因此只显示当前工作区会话。
6. 读取、发送、状态查询都先经过 `lookupChatAgent`（`src/lib/agents.ts:52-67`）。即使手动传入 Home Chat 的 Session ID，它也会：
   - 解析 `workspaceId` 的映射；
   - 重新执行当前工作区的 `orca agent list`；
   - 如果会话不在当前工作区列表中，返回 `agent_not_in_workspace`（“目标 Agent 不在当前工作区的 Agent 列表中。”）。

Home Chat 属于 Bot 的文件夹工作区（本机实测为 `folder:962335a3-0b1f-4478-a2e3-a02f4eed6432`，路径 `<用户主目录>\.orca\bots\bot`），不是用户的项目工作区。因此，只要工作台绑定在项目工作区，Home Chat 就被第 3、4、6 步共同排除。

此外，插件代码中没有出现任何 `orca bot ...` 调用（`grep` 结果为空），没有 Bot 概念、`homeOf` 识别或 Bot 文件夹工作区处理逻辑。

### 1.2 Home Chat 与普通 Chat 在底层是否属于相同会话类型？

**是，属于同一套结构化 Chat Agent 会话。**

本机实测（只读）：

- `orca bot chats --bot "小东西-研发总管" --json` 返回的 Home Chat `id` 为 `c9d77147-8fe0-48c4-8e79-7f5c72ef28e5`，字段 `home: true`、`homeOf: "owner"`、`title: "Home"`、`closed: false`。
- `orca agent show orca_session_id:c9d77147-... --json` 返回 `kind: "chat"`，`places[0]` 的 `worktreeId` 为 `folder:962335a3-0b1f-4478-a2e3-a02f4eed6432`，`agent: "claude"`，`state: "done"`。
- `orca agent read orca_session_id:c9d77147-... --limit 2 --json` 返回标准会话条目：
  - `{ kind: "message", role: "user", text: "Orca: you were just created. Start your first-run setup." }`
  - `{ kind: "message", role: "assistant", text: "你好！我是你的研发调度助手..." }`
- `orca agent list --worktree folder:962335a3-... --json` 返回同一个会话对象，字段与普通 Chat Agent 一致（`orcaSessionId` / `kind: "chat"` / `agent` / `state` / `worktreeId` / `workspace` / `paneKey` / `title` ...）。

区别不在会话类型，而在**归属与元数据**：

| 维度 | 普通 Chat Agent 会话 | Bot Home Chat |
|---|---|---|
| 会话类型 | `kind: "chat"` | 相同 |
| 存储 | 结构化 Agent 会话库 | 相同 |
| 所属工作区 | 项目 Worktree 或 Folder 工作区 | Bot 专用 Folder 工作区（`~/.orca/bots/<folder>`） |
| 工作区 kind | `worktree` / `folder` | `folder` |
| Bot 关联 | 无 | Bot 记录中的 `chatSessionId` / `folderWorkspaceId` |
| CLI 寻址 | `orca_session_id:<uuid>` | 相同；`orca bot chats` 文本输出会加 `chat:` 前缀，JSON 的 `id` 为裸 UUID |
| 识别方式 | `worktreeId` 为普通工作区 | `orca bot chats` 返回 `home: true`、`homeOf: "owner"` |

Orca 安装目录源码（`out/shared/bots/chats/bot-home-of.js`）也印证这一点：

- `botHome(bot, 'owner')` 直接返回 `bot.chatSessionId`；
- `botHomes(bot)` 把 `bot.chatSessionId` 映射为 `{ of: 'owner', sessionId }`；
- 团队共享时每个成员账号还可以有各自的 `homeSessionId`，对应 `homeOf: { accountId }`；
- Bot 记录字段（本机 `profile-state` 的 `bots` 域，仅只读核对，未作为插件依赖）：`id`、`name`、`agent`、`folder`、`folderWorkspaceId`、`chatSessionId`（本机为 `c9d77147-...`）、`chatAgent`、`paused` 等。

### 1.3 Home Chat 是否具有独立 Session ID？

**有。** 它是一个独立的 Orca 结构化会话，拥有自己的 UUID `orcaSessionId`，与普通聊天同构。每次 `orca bot new-chat` 会启动新的 Home Chat（旧会话留在历史中），团队共享下不同成员还可以有不同 Home Chat。

### 1.4 是否能通过 Orca 官方接口获取 Home Chat？

**能，而且有多条官方途径（本轮均已只读验证或从 CLI/源码确认）：**

1. **`orca bot list --json`**
   返回 Bot 列表，含 `id`、`name`、`agent`、`paused`、`linked`、`specialty`、`chats: { count, home }`。本机输出：
   ```json
   {
     "id": "6ab3d8a7-d628-4ed4-a015-6b239449c0b5",
     "name": "小东西-研发总管",
     "agent": "claude",
     "paused": false,
     "chats": { "count": 2, "home": true }
   }
   ```
2. **`orca bot chats --bot <name> --json`**（或 `--all` 包含已关闭聊天）
   返回每个聊天的 `id`、`title`、`lastActivityAt`、`lastAsked`、`lastSaid`、`lastTurn`、`home`、`homeOf`、`self`、`closed`。本机实际返回：
   ```json
   {
     "id": "c9d77147-8fe0-48c4-8e79-7f5c72ef28e5",
     "title": "Home",
     "home": true,
     "homeOf": "owner",
     "self": false,
     "closed": false,
     ...
   }
   ```
3. **`orca agent list --worktree folder:<folderWorkspaceId> --json`**
   直接列出 Bot 文件夹工作区内的聊天（Home Chat 在其内）。
4. **`orca worktree show --worktree folder:<folderWorkspaceId> --json`**
   返回 Bot 文件夹工作区信息，并带 `botOwned: true`（本机实测）。
5. **`orca agent show / read`** 直接按 `orca_session_id:<id>` 访问。
6. 运行时内部还存在 `bots.chats`、`bots.list`、`bots.roster` 等 RPC（`out/main/chunks/packed-backend-lazy-misc-*.js` 等），权限为 `workspace`，本地 CLI 的 execution-host 身份可用；但**插件宿主 API（`orca.host.call`）的可用方法清单中没有 Bot/Chat 方法**（见 `resources/plugins/types/orca-host.d.ts`），所以插件侧应通过官方 CLI 适配，而不是调用运行时私有 RPC。

另外，本机 `orca worktree show --worktree id:folder:962335a3-... --json` 也能解析到同一个 Folder 工作区。也就是说，插件现有 `selectorCandidates` 对 folder 工作区生成的 `id:folder:<uuid>` 选择器在 CLI 层是可用的。

### 1.5 是否能直接读取 Home Chat 的历史消息？

**能。** 实测：

```bash
orca agent read orca_session_id:c9d77147-8fe0-48c4-8e79-7f5c72ef28e5 --limit 2 --json
```

返回 `orcaSessionId`、`kind: "chat"`、`agent: "claude"`、`source: "chat"`、`entries`、`limited`、`state`。`entries` 含 `message`（`role: user/assistant`）等条目。`orca agent read` 不要求当前激活工作区匹配，也不要求工作区内 `agent list` 包含该会话；它按会话记录直接读取。

**但当前插件做不到**，原因：

- `readAgent`（`src/lib/agents.ts:578-642`）的入口强制要求 `workspaceId`，先做 `checkActiveWorkspace`（未锁定时），再走 `lookupChatAgent` 工作区白名单校验，会在真正调用 CLI 之前拒绝。
- 即便绕过白名单，当前 `readAgent` 只从末尾截取**最新一条 assistant 消息**（循环从后往前，遇到第一条 `role === 'assistant'` 就 `break`），并非完整历史上下文；`limit` 最多用 50（CLI 实际上限 100）。
- 返回结构 `ReplyMessage`（`src/protocol.ts:368-381`）只包含 `entryIndex/text/charCount/preview/truncated`，没有角色、完整条目列表或工具调用信息。

### 1.6 是否能向 Home Chat 发送消息？

**官方 CLI 支持发送，当前插件因工作区校验而拒绝。**

- 官方接口：
  ```bash
  orca agent send --id orca_session_id:<id> --text <text> [--now] [--retry-request <id>] --json
  ```
  CLI 帮助明确说明：按 `orca_session_id` 向 chat 发送；`Terminal Agent` 会被拒绝，`Bot group` 会话会被拒绝，`/clear` 类控制命令会被拒绝。源码中 `agent.send` 的拒绝条件只包含 terminal、`bot-group-` 前缀、非可写记录、`/clear` 等，**没有针对 Bot Home Chat 的额外拒绝分支**。
- 也可用 Bot 邮件通道：
  ```bash
  orca orchestration send --to bot:<name> --chat <id|new> --type handoff|question --subject <text> --body <text>
  ```
  不传 `--chat` 时默认落入 Home Chat；`--chat <id>` 落到指定聊天；`--chat new` 新建一个聊天。官方帮助说明：发送者所在的聊天自身不能被作为目标；Bot group 有额外限制。
- **本轮严格只读，未实际执行任何发送操作**，因此“发送到 Home Chat 是否被运行时完全接受”属于基于 CLI 文档与实现的判断，需在允许写入的验证轮次确认。
- 当前插件 `sendAgent`（`src/lib/agents.ts:379-576`）在调用 CLI 之前同样要求 `lookupChatAgent` 通过，故必然先失败；它也没有提供“直接按会话 ID 发送”的入口。
- 生命周期注意：`orca bot chats` 中 `closed: true` 的聊天“take no mail”，发送可能被拒绝；需要先 `orca bot chats open <chat-id> --bot <name>` 重新打开（写操作，本项目前未执行）。Bot 处于 `paused` 状态时的行为也未在本轮验证。

### 1.7 是否能监听 Home Chat 的新消息？

**官方插件 API 没有聊天消息级事件；只能通过轮询或基于请求 ID 的 `agent wait` 跟踪。**

- 插件清单 `orca-plugin.json` 订阅的事件只有 `workspace.changed`、`agent.status.changed`。
- 宿主 API 允许的事件只有 `workspace.created` / `workspace.removed` / `agent.status.changed` / `workspace.changed` / `editor.typography.changed`；没有 `chat.message` / `agent.message` 事件。`agent.status.changed` 的文档描述是终端 pane 中的 Agent 状态变化（并带 `workspaceListId`、`sessionId` 等），不能作为聊天消息内容的可靠推送源。
- 当前插件监听 `agent.status.changed`（`src/worker.ts:501-510`）只做日志记录；面板刷新依靠手动刷新/定时与 `bridge.scope.targets` 重新拉取当前工作区列表。
- 可通过以下方式近似监听/跟踪（均来自官方 CLI 能力，插件尚未实现）：
  1. 定时 `orca bot chats --bot <name> --json` 比较 `lastActivityAt`、`lastAsked`、`lastSaid`、`lastTurn`；
  2. 定时 `orca agent read orca_session_id:<homeId> --limit N --json` 比较 `entries` 数量/状态；
  3. 插件自己发送时，用 `orca agent send` 返回的 `requestId` 调用 `orca agent wait <requestId>` 等待该轮结束；
  4. 对 Bot 自身：Bot 在聊天内可调用 `orca bot reply` / `orca orchestration send` 等官方能力，由 Bot 侧完成汇总回传，这属于 Bot 自身工具链而非插件监听。

结论：**能“轮询式监听”，不能“推送式监听”**；轮询频率、去重与游标持久化需要插件自行实现。

### 1.8 插件当前缺少哪些能力？

见第 4 节能力差距表。核心缺口：

1. Bot 发现（`orca bot list`）与 Bot 聊天发现（`orca bot chats`）；
2. Home Chat / 普通 Bot 聊天的识别（`home` / `homeOf` / `closed` / `self`）；
3. 按会话 ID 跨工作区读取/发送/等待，不再强绑定当前工作区；
4. 完整历史消息读取（当前只取最新 assistant 一条）；
5. 新消息/变化的轮询监听与游标；
6. 创建 Bot 任务聊天（`orca orchestration send --to bot:<name> --chat new ...`）；
7. 已关闭聊天的打开/关闭管理（`orca bot chats open/close`）。

### 1.9 能否通过补充接口适配解决，而不需要重构整个插件？

**可以。** 现有分层适合增量适配：

- `src/lib/cli.ts` 的 `runOrca` 已经支持任意 Orca CLI 子命令、JSON 解析、超时与输出上限；
- `src/lib/agents.ts` 的 `readAgent` / `sendAgent` / `agentStatus` / `launchAgent` 已经封装了 `agent read/send/wait/launch` 的核心语义；
- `src/worker.ts` 以 `orca.panels.handle('bridge.*')` 注册接口，新增 Bot 聊天接口不需要改变注册机制；
- 面板工作台只需要新增“Bot 来源”选择或分组入口，不需要替换现有布局与工作区工作台。

需要改动的主要是**会话寻址与作用域模型**：从“会话必须属于当前工作区”改为“会话可以属于当前工作区，也可以属于 Bot 聊天（按 Bot + Chat 校验）”。文件授权、文件提取、浏览器回填等仍应保持工作区隔离，不应对 Bot 文件夹放开。

### 1.10 是否存在权限、生命周期或 API 版本限制？

- **权限**
  - 插件宿主 API 不提供 Bot 聊天方法；通过 `orca` CLI 子进程调用，继承本机 Orca 用户身份。本地 CLI 被运行时识别为 execution-host，`bots.chats` 的 `callers` 配置允许 `phone: "execution-host"`、`teammate: scoped`，`bots.chats.close/open` 则是 `phone/teammate: refused`（本地终端/owner 可用）。插件当前就是通过 CLI 调用 `agent list/read/send`，新增 Bot CLI 调用同理。
  - Bot 命令文档明确：`bot chats` / `bot new-chat` 等要求本地 Bot 所在计算机，或指定 `--bot`；不能从手机/受限 teammate 直接操作。插件面板属于本机 Orca，不受此限制。
  - `orca agent send` 拒绝 `bot-group-*` 群聊会话、终端 Agent 与 `/clear` 类命令；Bot 普通聊天与 Home Chat 不是群聊会话，不受该条拒绝规则影响（发送行为仍待写操作验证）。
  - 插件当前 manifest 声明能力为 `workspace:read`、`agent:read`、`storage:own`；因为走本地 CLI，这几个能力并不覆盖 Bot RPC，但 CLI 子进程不受插件 Host API 的 capability 限制。若后续改为宿主 API，需要新的能力/方法支持（当前版本没有）。
- **生命周期**
  - Home Chat 是 Bot 的主聊天，`bot new-chat` 会新建 Home Chat，旧会话留在历史中（CLI 帮助与源码 `bot new-chat` handler）。
  - Orca 中受管 Agent 的 Home Chat 不可删除（`out/shared/agent-session/chat-deletion/orca-chat-delete.js`）。
  - `orca bot chats close` 明确拒绝关闭 Home Chat，也会拒绝关闭正在工作、等待回答、有未完成事项或正在被查看的聊天；已关闭聊天“takes no mail”，但仍可用 `orca bot chats open <chat-id>` 带历史重新打开，也可用 `orca agent read` 读取历史（本机对空聊天 `fe686d2e-...` 实测 `agent read` 返回 `entries: []`，`agent show` 返回 `places: []`，说明不在任何打开的面板中也可读）。
  - 团队共享开启时，每个人可能各自有一个 Home Chat（`homeOf` 为成员账号）；`self` 标记标识“当前调用所在聊天”。插件如需面向单人 owner，优先取 `home === true && (homeOf === 'owner' || homeOf === undefined)` 的那一条，并处理多条 home 的情况。
  - Bot 可被 `paused`；本轮只读，未验证 paused 状态下发送与任务聊天的行为。
- **API 版本**
  - 本机 Orca `1.4.324` 已具备本文所述 Bot CLI 与运行时能力；
  - 插件当前 `engines.orca` 声明 `>=1.4.291`；较旧的 Orca 是否包含 `orca bot ...` 命令未验证。源码中的 `bots.chats`、`bots.chats.close` 等对旧运行时会给出 `method_not_found` / `incompatible_runtime` 提示，插件接入前应做能力探测（如执行 `orca bot list --json`，失败时降级并提示升级），而不是假设命令一定存在。
  - 官方文档可能有更新；本文结论以本机 `1.4.324` 的实际 CLI 输出与安装目录源码为准。

---

## 2. 实现现状

### 2.1 插件侧总体链路

```
面板 workbench.ts
  ├─ bridge.workspace.list         → workspaceListResult()      → orca.host.call('workspace.list')
  ├─ bridge.workspace.context      → workspaceContext()         → orca.host.call('workspace.readContext')
  ├─ bridge.scope.targets          → scopeTargets()
  │     ├─ resolveWorkspaceMapping() → workspace.list + orca worktree show --worktree <selector>
  │     ├─ listCliTabs()             → orca tab list --worktree <selector>
  │     ├─ listCliAgents()           → orca agent list --worktree <selector>
  │     └─ orca.host.call('agents.list', { workspaceId })
  ├─ bridge.agent.read             → readAgent()
  │     ├─ checkActiveWorkspace()
  │     ├─ lookupChatAgent()         → listCliAgents() 白名单校验
  │     └─ orca agent read orca_session_id:<id> --limit N --json
  ├─ bridge.agent.send             → sendAgent()
  │     ├─ checkActiveWorkspace()
  │     ├─ lookupChatAgent()
  │     └─ orca agent send --id orca_session_id:<id> --text <text> --json
  ├─ bridge.agent.status           → agentStatus()
  │     ├─ lookupChatAgent()
  │     └─ orca agent wait <requestId> --timeout <s> --json
  └─ bridge.agent.launch           → launchAgent()
        └─ orca agent launch --agent <id> --worktree <selector> --surface chat --prompt <p> --json
```

### 2.2 涉及的文件、函数与数据结构

| 文件 | 关键位置 | 作用 / 现状 |
|---|---|---|
| `src/lib/workspace.ts` | `workspaceListResult` (81) | 调用 `orca.host.call('workspace.list', {})`，规范化 `WorkspaceSummary`（支持 `kind: 'folder'`）。 |
| `src/lib/workspace.ts` | `selectorCandidates` (189) | 对 `worktree` 生成 `identity:<id>`，对 `folder` 生成 `id:<workspace.id>`，并补充 `path:<path>`。 |
| `src/lib/workspace.ts` | `resolveWorkspaceMapping` (290) | 通过 `orca worktree show --worktree <selector>` 校验宿主工作区与 CLI worktree 一致；folder 工作区要求 `cliWorktreeId === workspace.id`。 |
| `src/lib/workspace.ts` | `listCliAgents` (382) | 执行 `orca agent list --worktree <selector> --json`，并把 `worktreeId` 与当前工作区不一致的会话视为越界，整批失败。 |
| `src/lib/workspace.ts` | `scopeTargets` (409) | 组装当前工作区 tabs、AI tabs、Host Agents 与 CLI Agents；比较 Host/CLI 元数据一致性。 |
| `src/lib/workspace.ts` | `checkActiveWorkspace` (537) | 默认要求当前激活工作区等于请求的 `workspaceId`；面板锁定工作区时使用 `bound_worktree` 跳过。 |
| `src/lib/agents.ts` | `lookupChatAgent` (52) | 所有 agent 操作的公共校验：`resolveWorkspaceMapping` → `listCliAgents` → 精确匹配 `orcaSessionId`；不在列表返回 `agent_not_in_workspace`，非 `chat` 返回 `terminal_agent_unsupported`。 |
| `src/lib/agents.ts` | `readAgent` (578) | 读取会话；调用 `orca agent read --limit N`；只返回最后一条 assistant 文本（`ReplyMessage`）。 |
| `src/lib/agents.ts` | `sendAgent` (379) | 发送消息；支持 `retryRequestId` 幂等重放；返回 `requestId` 供 `agent wait` 使用；请求前进行 `lookupChatAgent`。 |
| `src/lib/agents.ts` | `agentStatus` (676) | 无 `requestId` 时根据 `agent list` 状态推断；有 `requestId` 时调用 `orca agent wait`；最大等待 4 秒。 |
| `src/lib/agents.ts` | `launchAgent` (171) | 在当前工作区启动 `--surface chat` Agent；不涉及 Bot 聊天。 |
| `src/cli.ts` | `runOrca` | 参数数组方式启动 `orca`（无 shell），解析 JSON、超时与输出上限。 |
| `src/workbench.ts` | `agents()` (171) | 来源列表 = `scope.cliAgents` 中 `chat` / `structured` / `structured-chat`；只显示当前工作区。 |
| `src/workbench.ts` | `openPicker` / `renderSessions` (501-572) | 来源选择器支持 `agent` / `gpt` / `workspace` 三种；`agent` 只渲染 `agents()` 并提示“仅显示当前工作区”。 |
| `src/workbench.ts` | `resolveDesiredWorkspaceContext` (807-827) | 支持工作区锁定（sessionStorage `awb.pinnedWorkspaceId`），锁定后从 `bridge.workspace.list` 取工作区并伪造 `WorkspaceContext`。 |
| `src/worker.ts` | `orca.panels.handle('bridge.*')` (191-224) | 暴露 workspace / agent / files / browser 等接口；`bridge.agent.send/read/status` 直接绑定 agents.ts。 |
| `src/worker.ts` | 事件订阅 (495-510) | 仅监听 `workspace.changed` 与 `agent.status.changed`；后者只写日志。 |
| `src/protocol.ts` | `WorkspaceSummary` (11-19)、`CliAgentInfo` (63-71)、`ScopeResult` (92-111)、`AgentReadResult` (376-385)、`SendAgentResult` (338-348)、`AgentStatusResult` (409-420) | 面板与 worker 的协议类型；当前所有 Agent 操作都以 `workspaceId` + `agentSessionId` 为主键，无 Bot/Chat 归属字段。 |
| `orca-plugin.json` | manifest | 能力：`workspace:read`、`agent:read`、`storage:own`；事件：`workspace.changed`、`agent.status.changed`；入口 `src/worker.ts`。 |

### 2.3 Orca 侧已核实的对象与接口

| 对象/接口 | 证据（本机只读） |
|---|---|
| Bot 记录 | `orca bot list --json`：`id=6ab3d8a7-...`、`name=小东西-研发总管`、`agent=claude`、`paused=false`、`chats={count:2, home:true}`。`profile-state` 的 `bots` 域记录包含 `chatSessionId=c9d77147-...`、`folder=bot`、`folderWorkspaceId=962335a3-...`、`projectId=git:gitee.com/eicoder/xiaodong-sys`。 |
| 聊天列表 | `orca bot chats --bot "小东西-研发总管" --json` 返回两条：`fe686d2e-...`（`home:false`）与 `c9d77147-...`（`home:true, homeOf:"owner", title:"Home"`）。`--all` 可包含已关闭聊天。 |
| Bot 文件夹工作区 | `orca worktree show --worktree folder:962335a3-... --json`：`id=folder:962335a3-...`、`displayName=小东西-研发总管`、`path=<用户主目录>\.orca\bots\bot`、`repoId=folder-workspace:736b7ee3-...`，响应带 `botOwned: true`；`profile-state` 中属于 `projectGroups` 的 `Bots` 组。 |
| 工作区列表 | `orca worktree list` 只列出 Git worktree（14 条），不包含该 Bot folder；但插件使用的宿主 API `workspace.list` 在 `out/main/chunks/main-lazy-plugins-*.js` 中由 `worktree.list + repo.list + folderWorkspace.list` 拼合，`folderWorkspace.list` 返回 `listVisibleFolderWorkspaces()`，其可见性过滤只按用户隐藏状态（`repoIds` / `folderWorkspaceIds`），源码中未见按 Bot 排除。插件的工作区切换器因此*可能*能列出 Bot 文件夹工作区（本轮未直接调用宿主 API 验证实际返回值）。 |
| 会话寻址 | `orca agent show / read` 接受 `orca_session_id:<uuid>`；`orca bot chats` 文本输出 ID 会带 `chat:` 前缀，`orca bot chats open` 接受 `chat:` 或裸 ID；JSON 中 `id` 是裸 UUID。 |
| 会话读取 | `orca agent read orca_session_id:<id> --limit N --json`，`N` 最大 100；返回 `entries`（`kind: message` + `role` + `text`，可有 `tool`/`error` 等）与 `limited`、`state`。 |
| 发送与等待 | `orca agent send --id orca_session_id:<id> --text <text> [--now] [--retry-request <id>] --json`；`orca agent wait <requestId> --timeout <s> --json`（CLI 最长 60s，当前插件限制 4s）。 |
| Bot 聊天 RPC | 安装目录源码 `packed-backend-lazy-misc-*.js` 中注册了 `bots.chats`、`bots.chats.open`、`bots.chats.close`、`bots.chat.reset` 等；`bots.chats` 为 `permission: workspace`、`callers.phone: execution-host`。宿主 API 类型 `orca-host.d.ts` 没有这些方法，插件不可通过 `orca.host.call` 调用。 |
| Bot 任务聊天创建 | `orca orchestration send --to bot:<name> --chat <id|new>`：`--chat new` 需 `--type handoff|question`，以 `--subject` 作为新聊天标题；不传 `--chat` 默认投递 Home Chat。本轮仅阅读 CLI 帮助与源码，未实际发送。 |

---

## 3. 根因分析

按“插件实现缺失 / API 限制 / 权限限制 / 版本差异”分类：

### 3.1 插件实现缺失（主因）

1. **没有 Bot 聊天发现层**：插件从不调用 `orca bot list` / `orca bot chats`，没有 `home`、`homeOf`、`closed`、`self` 等概念，无法知道哪些会话属于 Bot、哪一条是 Home Chat。
2. **会话作用域被写死为“当前工作区”**：
   - `listCliAgents` 只按当前工作区查询，并拒绝任何 `worktreeId` 不匹配的返回项；
   - `lookupChatAgent` 把“在工作区列表中”当作所有操作的前置条件；
   - 面板来源选择器只展示 `scope.cliAgents`。
   Home Chat 不在项目工作区，因此必然被排除。
3. **读取能力本身有限**：`readAgent` 只返回最新 assistant 消息，且入口绑定 `workspaceId`，无法作为“读取主聊天历史上下文”的通用读取器。
4. **无监听机制**：仅有状态事件记录，没有聊天消息轮询、游标或增量追踪。
5. **无任务聊天创建/关闭/重开能力**：未封装 `orca orchestration send --to bot:... --chat new`、`orca bot chats open/close`。

### 3.2 API 限制（次要，不阻塞）

- 插件宿主 API（`orca.host.*`）没有 Bot / Chat 方法；但这不构成阻塞，因为插件已经通过 `orca` CLI 子进程访问 Orca，而 Bot 聊天 CLI 已可用。
- 宿主事件接口没有聊天消息级事件，因此“监听”只能靠轮询或请求 ID 的 `agent wait`；这是官方接口边界，需要插件适配层实现轮询。
- `agent read --limit` 上限 100，且可能 `limited: true`（Orca 省略部分内容）——读取长历史需要分页/截断策略（当前 CLI 只提供“最新 N 条”，没有游标分页；插件需保存自身游标或按条目匹配增量）。

### 3.3 权限限制（非主因）

- 插件自身无权限问题：Bot CLI 在本机 Orca 的本地 CLI（execution-host）身份下可调用；本轮只读命令均成功。
- 但存在**边界设计**需要保留：插件目前对工作区文件、附件、浏览器回填等有严格工作区校验；支持 Bot 聊天时应只放开“聊天会话读写”，不要把 Bot 文件夹纳入文件授权范围。
- 运行时限制：`agent send` 拒绝 terminal、`bot-group-*` 与 `/clear`；Bot group 聊天不能通过 CLI 发送；已关闭聊天不接收邮件；这些属于需要处理的正常业务约束，不是插件无法读取 Home Chat 的原因。

### 3.4 版本差异（需兼容）

- 本机 Orca `1.4.324` 已完整支持 Bot CLI。插件的 `engines.orca` 为 `>=1.4.291`，未验证 1.4.291 是否带 `orca bot` 命令；实现时应先检测 `orca bot list` / `orca bot chats` 的可用性，不支持时返回明确错误并保留原工作区功能。
- 宿主 API 版本 1.10 仍无 Bot 方法；文档与补丁版本可能变化，需以运行时能力探测与 CLI `--json` 结果兼容优先。

---

## 4. 能力差距

| 当前能力 | 目标能力 | 缺失部分 |
|---|---|---|
| 列出当前工作区内的 Chat Agent 会话（`orca agent list --worktree`） | 列出目标 Bot 的全部聊天（Home Chat + 任务聊天 + 已关闭聊天） | 缺少 `orca bot list` / `orca bot chats --all` 适配；无 `home/homeOf/closed/self` 字段模型 |
| 工作区会话选择器只显示当前工作区 | 选择 Bot 主聊天 / 任务聊天 / Agent 会话并清晰分组 | `agents()` 数据源单一；无 Bot 分组、主聊天标识与已关闭状态展示 |
| `readAgent` 读取当前工作区指定会话的最新一条 assistant 回复 | 读取 Home Chat / 任务聊天完整历史上下文（用户/助手/工具条目） | 入口强制 `workspaceId` + `lookupChatAgent`；只取最后一条 assistant；无条目级模型与游标 |
| `sendAgent` 向当前工作区会话发送并支持 requestId 幂等重放 | 向 Home Chat / 指定任务聊天发送后续指令 | 入口强制当前工作区校验；无按 Bot/Chat 选择发送目标与关闭状态处理 |
| `agentStatus` / `orca agent wait` 轮询单次 turn | 跟踪 Home Chat 与多个任务聊天的进行中/完成状态 | 无跨聊天跟踪器与持久化记录；`wait` 时间上限小（4s） |
| 仅监听 `workspace.changed` / `agent.status.changed`（仅日志） | 感知 Home Chat / 任务聊天的新消息或完成 | 无消息轮询、增量去重、游标存储；无消息级事件可用 |
| `launchAgent` 在当前工作区新建并读取独立 Chat Agent | 创建独立开发/审核任务聊天（Bot 聊天或 Agent 会话） | 无 `orca orchestration send --to bot:<name> --chat new` 封装；需明确区分 Bot 任务聊天与独立 Agent 会话 |
| 无 Bot 聊天生命周期操作 | 处理已关闭聊天、重开、重置 Home Chat | 无 `orca bot chats open/close`、`orca bot new-chat` 封装与限制提示 |
| 无 Bot 对象识别 | 在 UI/存储/审计中区分 Bot 主聊天、Bot 普通聊天、Agent 会话、Terminal Worker、Worktree | 协议与实例存储无 `chatKind` / `botId` / `homeOf` / `closed` 字段；无可视化对象说明 |

---

## 5. Bot 调度需求评估

面向“研发总管 Bot”的场景，逐项判断（注意对象边界）：

| 需求 | 能否实现 | 依据 / 差距 |
|---|---|---|
| 识别指定 Bot 的主聊天 | **可以** | `orca bot list --json` 按名称/ID 找到 Bot；`orca bot chats --bot <name> --json` 取 `home: true`（owner 主聊天 `homeOf: "owner"` 或缺失）且 `closed: false` 的聊天；本机实测得到 `c9d77147-...`。注意团队共享可能存在多个 home。插件需新增 Bot 发现封装。 |
| 读取主聊天历史上下文 | **可以** | `orca agent read orca_session_id:<id> --limit N --json` 实测可读；插件需解除 `lookupChatAgent` 工作区限制并扩展为返回完整条目/游标。 |
| 接收主聊天中的任务指令 | **有限制，可轮询实现** | 无消息推送事件；需轮询 `orca agent read`/`orca bot chats` 的 `lastAsked` 等并做增量判定。插件目前无法做到，因为 Home Chat 不在当前工作区列表中。 |
| 创建独立开发任务聊天 | **可以（官方 CLI 存在，写入未验证）** | `orca orchestration send --to bot:<name> --chat new --type handoff\|question --subject <标题> --body <指令> --json`。需明确这是“Bot 的任务聊天”（归属 Bot，位于 Bot 文件夹工作区），与“Agent 会话”不同。 |
| 创建独立审核任务聊天 | **可以（同上，写入未验证）** | 同一条机制以不同标题/收件 Bot 或不同任务参数创建；也可启动独立审核 Agent 会话（`orca agent launch --surface chat`，插件已有能力，但属于 Agent 会话而非 Bot 聊天）。 |
| 读取已有任务聊天的进度 | **可以** | `orca bot chats --all --json` 获取任务聊天 ID、`lastTurn`、`lastActivityAt`；`orca agent read` 读取该聊天条目与 `state`。任务聊天即使未在面板打开也可读（本机 `fe686d2e-...` 实测 `agent show.places=[]` 但 `agent read` 返回成功）。 |
| 向指定任务聊天发送后续指令 | **可以（写入未验证）** | `orca agent send --id orca_session_id:<任务聊天ID> --text ...` 或 `orca orchestration send --to bot:<name> --chat <id> ...`。需处理 `closed`（需先重新打开）与运行中排队/抢占。 |
| 获取任务完成结果 | **可以** | 自己发送时用返回的 `requestId` 调 `orca agent wait`；被动跟踪可轮询 `orca bot chats` 的 `lastTurn` 与 `orca agent read` 的 `state`/最新 assistant 内容。 |
| 将结果返回主聊天 | **可以（写入未验证）** | 对 Home Chat 的 `orca agent send` 或 `orca orchestration send --to bot:<name>`（不传 `--chat` 默认 Home Chat）；需避免把插件自身当成 Bot 的聊天来源导致身份混淆。 |

### 5.1 对象边界（不可混用）

| 对象 | 底层身份 | 归属 | 现有插件支持 | 建议定位 |
|---|---|---|---|---|
| Bot 主聊天（Home Chat） | `kind: chat` 的 `orcaSessionId` | Bot 的 Folder 工作区（`~/.orca/bots/<folder>`） | 不支持（被工作区隔离排除） | 长期沟通入口、任务接收与结果汇总 |
| Bot 普通聊天 / 任务聊天 | 同为 `kind: chat` 的 `orcaSessionId`，`home: false` | 同上，Bot 文件夹工作区；可被关闭/重开 | 不支持 | 可选的 Bot 侧任务会话；通过 `--chat new` 或 Bot 工具创建 |
| Agent 会话 | `kind: chat` 的 `orcaSessionId` | 项目 worktree 或 folder 工作区 | 支持（当前工作区） | 开发/审核执行会话，插件现有工作台主场景 |
| Agent Terminal Worker | `kind: terminal`（终端 handle/pane） | 工作区终端面板 | 只读列表可见，发送/读取拒绝（`terminal_agent_unsupported`） | 终端型 Worker，走 `orca orchestration` worker-start/dispatch 体系 |
| Worktree | Git worktree 工作区（`worktreeId` 形如 `<repoId>::<path>`） | 仓库 | 支持（核心工作区模型） | 代码工作隔离单元 |
| Bot 文件夹工作区 | Folder 工作区（`folder:<uuid>`，带 `botOwned: true`） | `~/.orca/bots/<folder>` | 仅能通过工作区切换器间接列出（未直接验证 host API）；无 Bot 语义 | 只作为聊天宿主，不应作为项目文件工作区使用 |

---

## 6. 推荐方案比较

### 方案 A：直接补充 Home Chat 读取支持

- **做法**：在现有 `agents.ts` / `workspace.ts` 基础上新增 Bot 适配模块：
  - `listBots()`：`orca bot list --json`；
  - `listBotChats(bot)`：`orca bot chats --bot <name> --all --json`；
  - 新增 Bot 聊天专用读取/发送/状态函数，直接以 `orca agent read/send/wait` 的 `orca_session_id` 为目标，不再走当前工作区白名单 `lookupChatAgent`；
  - 面板新增“Bot 聊天”来源分组，工作区工作台行为保持不变。
- **成本**：低到中（主要是新接口 + UI 选择器 + 测试；不改现有工作台工作流）。
- **风险**：中低。需要避免把“放开 Bot 聊天读写”误扩展成“放开 Bot 文件夹文件权限”；需处理 Bot 版本探测、已关闭聊天、多 Home Chat 与身份校验（Bot 名与聊天 ID 归属校验）。
- **维护难度**：中。若只做 Bot 专用分支，后续任务聊天/跟踪需求增加时会与现有 workspace-agent 分支形成两套逻辑，应尽早抽公共模型。

### 方案 B：统一聊天发现与读取接口（推荐的目标形态）

- **做法**：引入统一 `ChatRef` 模型（例如 `{ kind: 'workspace-agent' | 'bot-chat', sessionId, workspaceId?, botId?, home?, homeOf?, closed? }`）和统一的 `ChatDiscovery` / `ChatReader` / `ChatSender` / `ChatTracker` 接口；CLI 作为后端适配器；现有工作区会话与 Bot 聊天走同一套读、写、跟踪、轮询逻辑；UI 只按来源分组。
- **成本**：中到高（协议、worker、面板存储与既有调用方都要适配 `ChatRef`；需要迁移现有实例中的 `selectedAgentSessionId` 语义或兼容旧字段）。
- **风险**：中。改动面较大，需要回归现有工作台、反向协作和 MCP 调用方；但可以分阶段实施，先新增 `ChatRef` 与 Bot 适配器，现有接口保留兼容层。
- **维护难度**：低到中长期更优；消除“类型/寻址/状态跟踪”在两条会话来源上的重复实现。

### 方案 C：通过 Orca 官方 CLI 适配

- **做法**：不依赖私有 RPC/数据库，所有 Bot 能力通过 `orca bot list/chats`、`orca agent show/read/send/wait`、`orca orchestration send --chat new` 实现，并增加 CLI 能力探测与 JSON 输出解析。
- **成本**：低（项目已在使用 `src/lib/cli.ts` 的 `runOrca`）。
- **风险**：低到中。依赖 CLI 输出字段稳定性；需要兼容旧 Orca 缺少 Bot 命令的情况；写操作仍需 `retry-request` 幂等与错误归类。
- **维护难度**：中。它是**实现通道**，不是独立架构；建议作为方案 A/B 的统一后端，而不是与它们互斥。

### 方案 D：保留主聊天人工交互、普通聊天承担任务调度

- **做法**：不改造插件读取 Home Chat；主聊天只由人手动使用，任务调度继续走当前工作区普通聊天/Agent 会话。
- **成本**：最低（零改动）。
- **风险**：低技术风险，但不满足“Bot 主聊天作为长期沟通入口、任务结果汇总回主聊天”的核心目标，后续仍需返工。
- **维护难度**：低，但产品能力缺口保留。
- **适用性**：仅适合作为短期退让或过渡方案，不建议作为最终方案。

### 方案对比表

| 方案 | 成本 | 风险 | 维护难度 | 是否满足 Bot 调度目标 |
|---|---|---|---|---|
| A. 直接补充 Home Chat 读取 | 低-中 | 中低 | 中 | 部分满足：可读/发 Home Chat，但后续多任务聊天需扩展 |
| B. 统一聊天发现与读取接口 | 中-高 | 中 | 低-中（长期最优） | 完整满足 |
| C. Orca CLI 适配 | 低 | 低-中 | 中 | 作为 A/B 的统一实现手段，本身不是独立产品方案 |
| D. 主聊天人工 + 普通聊天调度 | 最低 | 低（技术） | 低 | 不满足核心目标 |

---

## 7. 最终建议

1. **明确支持 Home Chat，不建议采用方案 D 作为最终形态。** Orca 1.4.324 已提供完整的 Bot 聊天 CLI 与正常 Chat 会话模型，当前问题不是平台能力缺失，而是插件作用域模型与 Bot 发现层缺失。
2. **推荐采用“方案 A 先行 + 方案 C 作为统一 CLI 适配层 + 按方案 B 的方向做增量抽象”**：
   - 第一阶段（低风险、可独立交付）：
     - 新增 Bot 发现与 Bot 聊天发现接口（`orca bot list` / `orca bot chats`）；
     - 新增按 Bot 聊天 ID 的读取/发送/等待接口，明确不经过当前工作区白名单，但必须校验该聊天属于目标 Bot（或来自 `orca bot chats` 结果）且处理 `closed` 状态；
     - 面板新增“Bot 聊天”来源分组，展示 Home Chat、任务聊天、已关闭状态；发送前保留用户确认（沿用现有出站策略）；
     - 扩展读取结果，至少返回完整条目列表（可先限定最新 100 条并标注 `limited`），不再只取最后一条 assistant 文本；
     - 增加 Orca 版本/CLI 能力探测与降级提示。
   - 第二阶段（避免后续两套逻辑）：
     - 抽出统一 `ChatRef` / `ChatDescriptor` 与统一的读取、发送、状态跟踪服务，兼容现有 `selectedAgentSessionId`；
     - 增加轮询式聊天监听与游标持久化（支持 Home Chat 接收任务指令、任务聊天进度汇总）。
   - 第三阶段（Bot 任务调度闭环）：
     - 封装 `orca orchestration send --to bot:<name> --chat new --type handoff|question` 创建任务聊天，封装 `orca bot chats open/close` 管理生命周期；
     - 明确区分“Bot 任务聊天”与“独立 Agent 会话”，按任务类型选择；将结果回传 Home Chat 时保留幂等 requestId 与出站确认。
3. **不需要重构整个插件架构。** 现有 CLI 适配、worker 面板接口和工作台 UI 可以继续使用；关键是新增 Bot 适配层与会话寻址抽象，不要破坏现有工作区文件隔离。
4. **安全与边界**：
   - 聊天权限放开仅限 Bot 聊天会话；项目文件授权、附件提取、浏览器操作仍绑定当前工作区；
   - 不直接读取 `profile-state.db` / `agent-session-domain.db` 等私有存储获取 Bot 信息，统一走官方 CLI JSON；
   - 写操作（`agent send`、`orchestration send --chat new`、`bot chats open/close`）需幂等、错误分类与用户确认；注意 closed/paused 状态与多 Home Chat（团队共享）场景。
5. **需在允许写入的后续验证轮次补测**：
   - `orca agent send` 向 Home Chat / 任务聊天的实际行为与返回；
   - `orca orchestration send --to bot:<name> --chat new` 从本地 CLI（无注入聊天上下文）创建任务聊天的权限与结果；
   - `orca bot chats open/close` 对任务聊天的生命周期影响；
   - `orca bot new-chat` 后旧 Home Chat 的 `home/homeOf/closed` 字段变化；
   - `workspace.list` 是否确实返回 Bot 文件夹工作区（本轮仅根据安装目录源码推断）。

---

## 8. 只读验证记录与未验证事项

### 8.1 已执行的只读验证

| 验证项 | 命令 / 操作 | 结果 |
|---|---|---|
| Orca 版本 | `orca --version` | `1.4.324` |
| 插件版本 | `orca-plugin.json` / `src/lib/*` | `1.0.0-rc.5` |
| Bot 列表 | `orca bot list --json` | 1 个 Bot：`小东西-研发总管`（claude），`chats.count=2, chats.home=true` |
| Bot 聊天列表 | `orca bot chats --bot "小东西-研发总管" --json`（及 `--all`） | 2 条：Home Chat `c9d77147-...`（`home=true, homeOf=owner`）；另一条 `fe686d2e-...`（`home=false`） |
| Home Chat 会话信息 | `orca agent show orca_session_id:c9d77147-... --json` | `kind=chat`，所属 `folder:962335a3-...`（工作区名 `小东西-研发总管`） |
| Home Chat 历史读取 | `orca agent read orca_session_id:c9d77147-... --limit 2 --json` | 成功返回 user/assistant 消息条目 |
| 非 Home Chat 读取 | `orca agent read orca_session_id:fe686d2e-... --limit 5 --json` | 成功返回空 `entries`（`places: []`，未打开也可读） |
| Bot 文件夹工作区 | `orca worktree show --worktree folder:962335a3-... --json`；`orca agent list --worktree folder:962335a3-... --json` | 工作区路径 `~/.orca/bots/bot`，响应 `botOwned: true`；列出 Home Chat |
| Folder 选择器 | `orca worktree show --worktree id:folder:962335a3-... --json`；`orca agent list --worktree id:folder:962335a3-... --json` | 均可解析，说明插件现有 `id:<workspace.id>` 规则对 folder 工作区在 CLI 层有效 |
| 插件源码检查 | 读取 `src/lib/workspace.ts`、`src/lib/agents.ts`、`src/workbench.ts`、`src/worker.ts`、`src/protocol.ts`、`src/cli.ts`、`orca-plugin.json` | 确认无 `orca bot` 调用，会话操作强制 `workspaceId` 校验 |
| Orca 安装源码检查 | `resources/app.asar.unpacked/out/cli/**`、`resources/plugins/types/orca-host.d.ts`、解包只读查看 `packed-backend-*.js` | 确认 Bot 聊天 RPC/CLI 存在，宿主 API 无 Bot 方法，Bot 聊天与普通聊天同构 |

### 8.2 本轮未验证（受只读约束）

- 未执行任何发送/创建/关闭/重开/重置聊天操作，因此 `agent send`、`orchestration send --chat new`、`bot chats open/close`、`bot new-chat` 的实际写行为与错误码未实测。
- 未直接调用插件宿主 API `workspace.list` 获取实际返回列表，Bot 文件夹工作区是否出现在插件工作区切换器仅基于源码推断。
- 未测试旧版 Orca（低于 1.4.324）上的 Bot CLI 行为与兼容错误。
- 未测试团队共享开启时多 Home Chat 的 UI 与发送行为。
- 未实际验证 `agent.status.changed` 是否会因 Bot Home Chat 的状态变化而触发，以及其 payload 是否包含 Home Chat 的 `sessionId`。

### 8.3 调查涉及的实际路径

- 插件源码：`E:\project-ohter\ai\orca-agent-bridge-poc`
- Orca 安装目录：`<用户主目录>\AppData\Local\Programs\orca\resources`
- 本机 Bot 数据目录（只读观察，未由插件依赖）：`<用户主目录>\.orca\bots\bot`
- 本报告：`docs/reports/research/orca-home-chat-investigation.md`
