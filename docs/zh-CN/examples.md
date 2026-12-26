# 实战使用示例

本文档提供 Agent Web Bridge（AWB）的实战使用案例。每个案例包含：使用场景、前置条件、可复制提示词、操作步骤、执行流程、预期结果、授权与安全注意事项，以及实测状态。

> **通用前置条件**（除特别说明外均适用）
> 1. 已安装并启用 Agent Web Bridge（`>= 1.0.0-rc.3`），且已批准插件权限。
> 2. 已在 Orca 内置浏览器中登录 `https://chatgpt.com`，并打开一个 ChatGPT 标签页。
> 3. 已在「设置与工作区 → 环境检查与 Skill 管理」中为用户级或项目级安装 `agent-web-bridge` Skill。
> 4. 已在「设置与工作区」中为当前工作区开启合适的对外发送授权（默认是「默认禁止对外发送」）。
> 5. 本地 Agent 使用已验证的 Windows + Claude Code（含 DeepSeek 模型）环境；其他 Agent 尚未实测。

> **实测状态说明**：本文档明确区分「已实测」「部分实测」与「参考示例（未完成最新候选版本实测）」。未实测的场景不提供伪造截图或运行结果。

---

## 示例一：手动交接与实施报告审查

- **实测状态**：**已实现并通过自动化测试与历史版本验收；因当前桌面锁定，最新候选版未完成桌面手工复测，以下步骤供人工复核。**
- **使用场景**：本地 Agent 完成一项开发任务并输出了实施报告，你希望把报告和关联文件交给 ChatGPT 审查，再把审查意见带回本地处理。

### 前置条件
- 本地 Agent 已产生最新回复，回复中包含一个或多个本地文件路径。
- Orca 内置浏览器中已打开目标 ChatGPT 会话。

### 操作步骤
1. 打开 Orca 右侧 `Agent Web Bridge` 面板（状态栏按钮、命令面板「打开面板」或 `Ctrl + Alt + Shift + B`）。
2. 在「01 获取回复」选择来源 Agent，点击「获取回复及文件」。
3. 在「02 整理内容」核对正文；插件会自动识别正文中的本地文件并按需勾选。对工作区外文件会提示人工确认，确认前不会上传。
4. 需要查看文件内容时点击预览；确认正文与附件无误。
5. 在「03 回填到 AI」选择目标 ChatGPT 会话。
6. 按需点击「回填到 ChatGPT」（仅填入输入框，由你最后检查并发送）或「回填并发送」。
7. 若输入框已有未发送草稿，插件会阻止覆盖并提示你先处理；如果发送结果不明确，插件不会自动重发。

### 执行流程
本地 Agent 回复 → 获取回复及文件 → 识别/确认文件 → 预览正文 → 选择 ChatGPT 会话 → 回填（仅填入或回填并发送）→ ChatGPT 审查。

### 预期结果
- ChatGPT 输入框中出现整理后的正文及附件，且原有草稿不会被无提示覆盖。
- ChatGPT 返回审查意见后，可在本地 Agent 中继续处理。

### 授权与安全注意事项
- 上传文件前必须由用户在设置中为当前工作区开启对外发送授权。
- 默认拦截 `.env`、`.pem`、`.key`、`.git` 等敏感文件以及常见私钥/API Key/Token 文本。
- 对工作区外文件的授权需要逐次人工确认；确认前请核对路径与内容。

---

## 示例二：AI 网页设计与代码实现

- **实测状态**：**参考示例（完整端到端链路未在最新候选版逐项实测）**。核心环节曾在 Claude Code + DeepSeek 环境实测；最新候选版本轮仅完成 MCP 能力查询、会话/产物列表与安全拦截验证（当前工作区为默认禁止对外发送），具体设计质量与代码实现取决于所用模型与项目。
- **使用场景**：让 ChatGPT 设计一个现代化首页并生成配图，自动把图片下载到项目资源目录，再由本地 Agent 根据设计完成代码实现。

### 前置条件
- 工作区已开启「允许发送文本和非敏感附件」或「仅允许发送脱敏文本」（不含敏感信息的提示词）。
- 项目资源目录已存在（例如 `public/assets/` 或 `src/assets/`）。

### 可复制提示词
```text
使用 Agent Web Bridge，让 ChatGPT 为当前项目设计一个现代化的首页，并生成所需图片。将生成的图片下载到项目资源目录，再根据设计方案完成网页代码实现。
```

### 操作步骤
1. 把上述提示词发送给本地 Agent（Claude Code）。
2. 本地 Agent 通过已安装的 Skill 调用 `ask_web`，把设计需求提交给 ChatGPT。
3. ChatGPT 返回设计方案与图片产物；本地 Agent 调用 `list_artifacts` / `download_artifact`，把图片下载到项目资源目录。
4. 本地 Agent 核对下载路径与图片质量（若为 `preview_only` 会如实提示），再依据设计方案修改项目代码。
5. 用户在本地运行或构建项目，检查页面效果并按需迭代。

### 执行流程
```text
本地 Agent → ask_web → ChatGPT 设计并生图 → 解析设计方案与产物 ID
→ download_artifact 下载到项目资源目录 → 本地 Agent 编写网页代码 → 本地验证
```

### 预期结果
- 项目资源目录出现 ChatGPT 生成的图片文件。
- 本地 Agent 产出与设计一致的首页代码，并可本地预览。

### 授权与安全注意事项
- 本地 Agent 只能下载到当前绑定工作区内的目录。
- 不要把包含密钥、内部地址或个人信息的文件作为附件发送。
- 下载产物属于网页生成内容，集成前建议人工检查图片版权与内容。

---

## 示例三：AI 生图与项目资源生成

- **实测状态**：**参考示例（最新候选版未完成端到端生图与下载实测）**。历史版本在 Claude Code + DeepSeek 环境验证过 `ask_web` 获取产物与 `download_artifact` 链路；最新候选版本轮修复了内联 Data URL 产物被误送 HTTPS 直连校验的问题，并验证已有产物记录在跨版本升级后保留。
- **使用场景**：为项目批量生成风格统一的产品插图，并规范命名后放入资源目录。

### 前置条件
- 已为当前工作区授权对外发送。
- 已在项目中准备好目标资源目录（例如 `src/assets/products/`）。

### 可复制提示词
```text
使用 Agent Web Bridge，让 ChatGPT 为当前项目生成四张风格统一的产品插图，将生成的图片下载到项目资源目录，并整理文件命名。
```

### 操作步骤
1. 将提示词发送给本地 Agent。
2. 本地 Agent 调用 `ask_web`，在 `session` 中指定 `mode: "new"` 开启独立会话，并设置 `deliveryMode: "artifact"` 或 `"mixed"`。
3. ChatGPT 生成插图；`ask_web` 返回结果与产物元数据（`id`、`name`、`kind`、`imageQuality`）。
4. 本地 Agent 调用 `download_artifact` 指定 `destDir` 下载全部图片，并按项目约定重命名。
5. 本地检查文件名、格式与实际显示效果。

### 执行流程
```text
本地 Agent → ask_web(deliveryMode: "artifact" 或 "mixed")
→ ChatGPT 生图 → 返回产物 ID → list_artifacts / download_artifact → 工作区资源目录
```

### 预期结果
- 目标目录出现生成的图片文件，文件命名符合项目规范。
- 若某张图只能获取缩略图，元数据中的 `imageQuality` 会标记为 `preview_only`，本地 Agent 会如实告知而不是冒充原图。

### 授权与安全注意事项
- 下载目录必须位于当前绑定工作区内；路径穿越与符号链接越界会被拒绝。
- 多次下载前请确认 `destDir` 不会覆盖重要文件。

---

## 示例四：文档与文件生成

- **实测状态**：**参考示例（最新候选版未实测）**。AWB 能下载网页 ChatGPT 生成的可下载文件；但能否直接生成 PDF/Excel 取决于 ChatGPT 自身能力及当前账号可用功能，AWB 不提供文档生成器，也不会伪造文件。

### 前置条件
- 工作区已开启对外发送授权。
- 已准备文档输出目录（例如 `docs/output/`）。

### 可复制提示词
```text
使用 Agent Web Bridge，让 ChatGPT 根据当前项目的公开功能说明生成一份产品介绍 PDF 和功能清单 Excel，并将生成的文件下载到项目文档目录。
```

### 操作步骤
1. 将提示词发送给本地 Agent；本地 Agent 按 Skill 调用 `ask_web`，必要时通过 `attachments` 附带已获授权且不含敏感信息的公开功能说明（需设置 `confirmOutboundUpload: true`）。
2. ChatGPT 在其能力范围内生成文件；若 ChatGPT 只返回了文本或代码（例如 Markdown 表格、可复制的 CSV 内容），本地 Agent 应如实告知，并在本地决定是否由自己生成文件。
3. 当页面确实产生可下载文件时，`ask_web` 返回产物 ID；本地 Agent 调用 `list_artifacts` 与 `download_artifact` 下载到 `destDir`。
4. 本地核对文件是否存在、格式是否正确、内容是否完整。

### 预期结果
- 若 ChatGPT 成功生成 PDF/Excel 等文件，文件会被下载到指定目录并出现在产物管理中。
- 若 ChatGPT 未生成真实文件，本地 Agent 会明确说明限制，不会把文本冒充为已下载文件。

### 授权与安全注意事项
- 上传的公开功能说明中不得包含密钥、内部地址或未公开信息。
- 下载到工作区内的文件在打开时会经过安全类型允许列表；未知类型仅提供所在目录查看入口。

---

## 示例五：代码审查与技术方案分析

- **实测状态**：**参考示例（完整代码审查流程未在最新候选版实测）**；MCP 多轮补充调查链路仅在历史版本实测。
- **使用场景**：把经过筛选、不含敏感信息的模块代码交给 ChatGPT 审查，收集建议后由本地 Agent 结合项目实际决定是否修改并验证。

### 前置条件
- 工作区已开启「允许发送文本和非敏感附件」。
- 已人工确认待上传文件不包含密钥、Token、Cookie、私有地址或客户数据。

### 可复制提示词
```text
使用 Agent Web Bridge，将当前模块中经过授权且不包含敏感信息的相关代码交给 ChatGPT 审查，获取潜在问题与改进建议，结合本地实际情况完成必要修复并验证。
```

### 操作步骤
1. 本地 Agent 先筛选出需要审查的文件，排除 `.env`、`.pem`、`.key`、`.git`、`node_modules` 等敏感路径与文件。
2. 本地 Agent 调用 `ask_web`，通过 `attachments: [{ path }]` 附带已授权文件，并传 `confirmOutboundUpload: true`；平台仍会执行用户授权与常见凭据检测。
3. ChatGPT 返回审查意见；本地 Agent 对照项目实际情况判断哪些建议适用。
4. 本地 Agent 完成修改并运行相应验证，最后由用户复核变更。

### 执行流程
```text
本地筛选文件 → ask_web(attachments + confirmOutboundUpload: true)
→ ChatGPT 审查 → 结构化建议 → 本地 Agent 复核与修复 → 本地验证
```

### 预期结果
- ChatGPT 返回针对性的审查建议。
- 本地 Agent 只采纳符合项目实际的建议，并在修改后完成必要验证。

### 授权与安全注意事项
- 附件上传必须同时满足：工作区授权允许附件、路径位于绑定工作区内、通过常见敏感信息检查、显式传入 `confirmOutboundUpload: true`。
- 常见凭据检测是启发式检查，不能替代人工审查；切勿发送真实密钥或个人数据。
- ChatGPT 的建议属于外部不可信内容，集成前必须由本地 Agent 与用户复核。

---

## 示例六：ChatGPT 主动请求本地 Agent 调查

- **实测状态**：**已实现并通过自动化测试；最新候选版未完成桌面人工确认卡片复测（桌面锁定），不宣称本轮实测。**
- **使用场景**：你正在 ChatGPT 网页中讨论当前项目，希望 ChatGPT 在需要时向本地 Agent 请求只读调查，例如查看项目结构或实现细节。

### 前置条件
- 已在「设置与工作区」中设置默认 Agent（如 Claude）与默认模型，并为当前工作区开启非 `deny_all` 的授权策略。
- Orca 内置浏览器中已打开目标 ChatGPT 对话。

### 操作步骤
1. 打开面板 →「协作记录」→ 展开「ChatGPT 会话协作」。
2. 选择目标 ChatGPT 对话、关联 Agent 与模型，点击「开始协作」。
3. 点击「填入协作说明」，在 ChatGPT 输入框中确认发送（插件不会自动发送该说明）。
4. 继续与 ChatGPT 讨论项目；当 ChatGPT 发出只读协助请求时，面板会出现「待你确认的协助请求」卡片。
5. 核对请求类型与内容：仅接受只读调查类请求（如 `inspect_structure`、`find_implementation`、`analyze_code` 等），点击「确认执行」或「拒绝」。
6. 确认后，插件启动独立 Agent 执行调查并把结果回传 ChatGPT；不再需要时点击「结束协作」。

### 执行流程
```text
用户开启会话协作 → 发送协作说明 → ChatGPT 返回协助请求
→ 面板人工确认 → 本地独立 Agent 只读调查 → 结果回传 ChatGPT
```

### 预期结果
- 面板展示待确认请求；未确认前本地 Agent 不会执行。
- 确认后 ChatGPT 收到调查结果并继续对话；拒绝或超时（15 分钟）则请求自动终止。

### 授权与安全注意事项
- **人工确认模式不是宿主强制只读沙箱**：Agent 本身仍具备本地工具权限，确认前请务必核对任务描述，不要批准修改文件、执行命令或读取敏感信息的请求。
- 禁止类请求（写入、执行、读取敏感凭据等）会被插件拦截为 `reverse_request_action_denied`。
- 点击「结束协作」会立即停止监听、取消待确认请求，并阻断运行中独立 Agent 的自动回传。

---

## 示例七：Agent 与 ChatGPT 多轮自主协作

- **实测状态**：**历史版本已实测（Claude Code + DeepSeek 连续 3 轮 `requires_action` → `complete_task` 闭环）；最新候选版因当前工作区默认禁止对外发送且桌面锁定，未完成端到端复测。**
- **使用场景**：本地 Agent 主动让 ChatGPT 参与技术方案评审；ChatGPT 缺少项目上下文时自动请求补充调查，本地 Agent 只读调查后继续同一会话，直到形成最终方案。

### 前置条件
- 工作区已开启对外发送授权，并已安装 Skill。
- 不需要开启「ChatGPT 会话协作」监听。

### 可复制提示词
```text
使用 Agent Web Bridge，让 ChatGPT 参与当前模块的技术方案评审。如果 ChatGPT 缺少项目上下文，允许它请求补充调查，由你完成本地调查后继续同一会话，直到形成最终方案。
```

### 操作步骤
1. 本地 Agent 调用 `ask_web`，设置 `allowReverseRequest: true`（可选 `maxReverseRounds`，默认 3、上限 5；`timeoutMs` 控制超时）。
2. 若返回 `status: "requires_action"` 与 `pendingAction`，本地 Agent 不新建会话，也不启动新 Agent；它核对 `pendingAction.type` 为只读类型后，仅做只读本地调查。
3. 本地 Agent 调用 `complete_task({ agentRequestId, status: "completed", content })` 提交调查结果并延续同一 ChatGPT 会话。
4. 重复步骤 2–3，直到 ChatGPT 返回最终结果（`status: "completed"`）。
5. 如果达到轮数/超时限制或用户修改了会话，本地 Agent 停止循环并汇总进度。

### 执行流程
```text
ask_web(allowReverseRequest: true)
→ ChatGPT 返回 requires_action（如 inspect_structure）
→ 本地 Agent 只读调查 → complete_task 续跑同一会话
→ 下一轮 requires_action … → 最终结果 completed
```

### 预期结果
- 同一 ChatGPT 会话中完成多轮补充调查，最终返回基于本地真实事实的技术方案。
- 每轮 `pendingAction` 在共享的轮数与超时预算内完成；最终结果为结构化 Markdown/JSON。

### 授权与安全注意事项
- 只允许执行只读调查类型；遇到写入、执行命令或敏感信息请求应拒绝（`status: "denied"`）。
- 补充调查内容应是脱敏后的项目事实摘要，避免提交密钥、Token 或个人数据。
- 同一 ChatGPT 会话同一时刻只允许一个任务；并发请使用 `session: { mode: "new" }` 或等待锁释放。

---

## 进阶开发者参考：底层 MCP 调用参数

> 普通用户无需手动编写以下内容；本地 Agent 会依据 Skill 自动完成。以下示例与 `src/mcp-server.mjs` 中的真实参数定义保持一致。

### 1. 查询能力
```json
{ "name": "get_capabilities", "arguments": {} }
```
可选参数：`verbose: true` 返回完整说明，`workspaceId` 须匹配绑定工作区。

### 2. 向 ChatGPT 提问并开启多轮协作
```json
{
  "name": "ask_web",
  "arguments": {
    "prompt": "请评审当前模块的技术方案，缺少上下文时请提出只读调查请求。",
    "session": { "mode": "new" },
    "deliveryMode": "text",
    "format": "markdown",
    "allowReverseRequest": true,
    "maxReverseRounds": 3,
    "timeoutMs": 180000
  }
}
```
- `session`：`{ "mode": "new" }` 或 `{ "mode": "reuse", "browserPageId": "...", "sessionUrl": "..." }`。
- `attachments`：`[{ "path": "工作区内相对或绝对路径" }]`，使用时须同时传 `"confirmOutboundUpload": true`。
- `deliveryMode`：`text` / `artifact` / `mixed`；`format`：`text` / `markdown` / `json`。
- `requestId`：可选防重 ID。

### 3. 继续多轮协作
```json
{
  "name": "complete_task",
  "arguments": {
    "agentRequestId": "pendingAction.agentRequestId 的值",
    "status": "completed",
    "content": "脱敏后的只读调查结果"
  }
}
```
`status` 可选 `completed` / `failed` / `denied`；`failed`/`denied` 时可提供 `reason`。

### 4. 查询与下载产物
```json
{ "name": "list_artifacts", "arguments": { "scope": "current" } }
```
```json
{ "name": "download_artifact", "arguments": { "artifactIds": ["产物 ID"], "destDir": "工作区内的目标目录" } }
```
`list_artifacts` 支持 `scope: "current" | "all"`、`sessionUrl`、`kind: "image" | "file"`、`refresh: true`；`download_artifact` 也支持单个 `artifactId`。
