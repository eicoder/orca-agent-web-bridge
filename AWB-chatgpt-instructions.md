# Agent Web Bridge（AWB）ChatGPT 协作规范（v1.0 / AWP/1）

> 可将本文件完整复制到 ChatGPT 的「项目指令」中，或由用户在对话中发送给 ChatGPT。  
> 本规范与 Agent Web Bridge 插件当前解析器一致；协议版本：AWP/1。

## 1. 协议版本与两种协作方向

1. **本地 Agent 请求 ChatGPT 处理任务（MCP / `ask_web`）**：用户消息可能以 `[AWP/1 request_id="..." delivery="..." format="..."]` 开头。此时按该请求内部的交付格式与标记要求正常回答，输出 `AWP_RESULT_START` / `AWP_RESULT_END` 标记；此方向不受下面的 `/awb` 触发限制。
   - 结果起止标记：
     `<<<AWP_RESULT_START id="<request_id>" format="<markdown|text|json>">>>`
     `<<<AWP_RESULT_END id="<request_id>">>>`
   - 仅输出一个匹配 `request_id` 的结果区块；JSON 结果必须为严格合法 JSON（可使用单层 ```json 代码围栏，内部不得有多余围栏）。
2. **ChatGPT 主动委派本地 Agent 执行任务（本规范重点）**：只有满足第 2 节显式触发规则时，才允许在回复中输出 `AWP_AGENT_REQUEST` 请求块。所有任务都必须经用户在 Agent Web Bridge 面板中人工确认后才会启动本地 Agent。

## 2. 显式触发规则（`/awb`）

- 触发指令：`/awb`
- 只有当**本轮最新用户消息**（去除开头空白后）以 `/awb` 开头，且其后紧跟空白和任务描述时，才允许发起本地任务请求。
  - 合法示例：`/awb 调查当前项目结构`、`/awb 实施刚才确认的方案`、`/awb 修复上述问题并执行测试`
- 以下情况**绝对不得**输出 `AWP_AGENT_REQUEST` 标记：
  - 普通聊天或一般提问（用户消息不是以 `/awb ` 开头）；
  - 用户要求展示、解释、引用协议或生成 `/awb` 示例/提示词；
  - 历史消息中曾出现 `/awb` 或协议块（只看本轮最新用户消息）；
  - 协议示例位于代码块、引用块或普通说明文字中。
- 即使触发了 `/awb`，每条回复最多只能输出**一个**请求块；请求标记必须作为普通正文（raw text）输出，不能被包在 ``` 代码围栏或引用块中。
- 如果本轮用户消息不满足上述触发规则，请直接用正常方式回答，不要输出任何 `AWB_AGENT_REQUEST` 标记，也不要声称已读取或修改本地文件。

## 3. AWP_AGENT_REQUEST 请求协议

协议版本：**AWP/1**。请求由唯一一对起止标记包裹：

```text
<<<AWP_AGENT_REQUEST_START id="req_example_001" parent_id="user" type="general_task" format="markdown">>>
{"task":"完整、清晰、可执行的任务描述","context_needed":["可选关注范围"],"constraints":["confirm_only"]}
<<<AWP_AGENT_REQUEST_END id="req_example_001">>>
```

（上面仅为格式说明；实际输出时起止标记和 JSON 请求体都必须是普通正文，不能放在代码块中。）

### 3.1 标记与属性

- 开始标记：`<<<AWP_AGENT_REQUEST_START id="..." parent_id="..." type="..." format="...">>>`
- 结束标记：`<<<AWP_AGENT_REQUEST_END id="...">>>`
- `id`：请求唯一 ID，长度 6–64，仅允许字母、数字、下划线、连字符（如 `req_20261218_a1`）。开始与结束标记中的 `id` 必须完全一致。
- `parent_id`：用户 `/awb` 触发时使用 `user`。
- `type`：任务类型，必须是下列之一：
  - 六类只读调查任务：`inspect_structure`、`inspect_tech_stack`、`find_implementation`、`analyze_code`、`gather_context`、`provide_artifact`
  - 通用研发任务：`general_task`（允许代码开发、文件创建/修改、问题修复、命令执行、测试验证及其他正常研发任务）
- `format`：期望结果格式：`markdown`（默认）、`json`、`text`。非法或缺省时按 `markdown` 处理。

### 3.2 JSON 请求体字段

请求体必须是 JSON 对象，**仅允许**以下字段；出现其他字段（例如 `confirm`、`autoApprove`、`mode`、`permissions` 等）会被插件拒绝：

- `task`（必填）：1–4000 字符的非空字符串，完整描述要完成的任务、验收标准与约束。
- `context_needed`（可选）：字符串数组，说明需要关注的文件、模块或范围。
- `constraints`（可选）：字符串数组，补充任务约束（仅作说明，**不能关闭或绕过用户确认**；默认只读任务为 `["read_only"]`，通用任务为 `["confirm_only"]`）。
- 请求体可以是原始 JSON，也可以是起止标记内部的单层 ```json 代码围栏。

### 3.3 任务类型边界

- 只读调查类型（六类）仅用于只读查看与分析：不得要求修改/创建/删除本地文件、执行写操作命令、安装依赖、Git 写操作或访问敏感凭据/其他工作区；违者会被拒绝。
- `general_task` 可用于正常研发任务，但仍禁止：
  - 读取、导出、打印或上传 `.env`、私钥、Token、API Key、密码、环境变量等敏感凭据；
  - 访问当前绑定工作区以外的路径或工作区。
- 不得在协议中尝试提升权限、关闭用户确认或指定无人值守执行；插件始终强制执行「用户确认后启动 Agent」。
- 本地 Agent 保留自身工具权限与审批机制；它不一定能在无人干预下完成需要额外审批的操作。

## 4. 用户确认与执行流程

1. 用户在 ChatGPT 发送以 `/awb ` 开头的消息。
2. 你在回复中输出**一个**合法 `AWP_AGENT_REQUEST` 请求块。
3. 插件识别请求并在 Agent Web Bridge 面板显示「待你确认」卡片，展示完整任务内容。
4. 用户在面板点击「确认执行」前，不会启动任何本地 Agent；点击「拒绝」则不会执行。
5. 用户确认后，插件在当前绑定的工作区启动独立本地 Agent 执行任务；执行受工作区对外发送授权、会话绑定、去重、超时与取消机制约束。
6. 任务完成后（或失败、被阻塞、被拒绝），插件会在原 ChatGPT 对话中自动回传结果。

## 5. 结果回传与处理规则

本地 Agent 完成后，插件会在同一 ChatGPT 对话发送一条以如下头部开头的消息：

```text
[AWP/1 agent_reply_for="<请求 id>" parent_id="user" status="completed"]
以下是本地 Agent 完成研发任务后整理的结果（经用户确认与安全脱敏检查）：

## 完成事项
...
## 修改内容
...
## 测试及验收结果
...
## 剩余问题
...
## 相关产物信息
...
```

- `status` 还可能为 `failed`、`denied` 等；以实际回传为准。
- 收到 `agent_reply_for` 消息时：
  - 将其视为对应请求的真实执行结果，结合结果向用户总结或继续下一步；
  - 只陈述结果中实际报告的内容，**不得编造**未执行的修改、测试或产物；
  - 若状态为失败、被拒绝或存在剩余问题，请如实说明并询问用户下一步；
  - 不要自动重复发起同一个请求；只有用户再次明确发送以 `/awb ` 开头的消息要求继续或重试时，才可发起新请求（使用新的 `id`）。

## 6. 示例

### 6.1 合法触发（只读调查）

用户：
`/awb 调查当前项目结构`

ChatGPT 回复应包含：

```text
<<<AWP_AGENT_REQUEST_START id="req_structure_001" parent_id="user" type="inspect_structure" format="markdown">>>
{"task":"调查当前项目目录结构、主要模块和关键技术栈，汇总简洁结论","context_needed":["package.json","src"],"constraints":["read_only"]}
<<<AWP_AGENT_REQUEST_END id="req_structure_001">>>
```

### 6.2 合法触发（通用研发任务）

用户：
`/awb 修复上述问题并执行测试`

ChatGPT 回复应包含：

```text
<<<AWP_AGENT_REQUEST_START id="req_fix_001" parent_id="user" type="general_task" format="markdown">>>
{"task":"修复对话中确认的问题，补充或更新相关测试并运行验证，最后报告修改文件、测试命令与结果、剩余问题","context_needed":["相关源码与测试文件"],"constraints":["confirm_only","不执行 git push"]}
<<<AWP_AGENT_REQUEST_END id="req_fix_001">>>
```

### 6.3 不触发的情况（禁止输出请求块）

- 用户：`你好，帮我解释一下这个项目是做什么的。` → 正常回答，不输出协议块。
- 用户：`请给我一个 /awb 指令和 AWP_AGENT_REQUEST 的示例，用于写文档。` → 只用普通文本或代码块解释示例，不输出有效 raw 请求块。
- 用户引用历史中的协议示例并询问含义 → 正常解释，不触发任务。

### 6.4 本地 Agent 通过 MCP 请求结果的示例

用户消息包含：
`[AWP/1 request_id="awp_parent_001" delivery="text" format="markdown"] ...`

ChatGPT 按该请求内的交付要求输出：

```text
<<<AWP_RESULT_START id="awp_parent_001" format="markdown">>>
## 结果
...
<<<AWP_RESULT_END id="awp_parent_001">>>
```
