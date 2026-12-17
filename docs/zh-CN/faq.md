# 常见问题

### 1. 提示「当前工作区对外传输授权为默认禁止对外发送」怎么办？
打开面板右上角齿轮「设置与工作区」，将「工作区对外发送授权」调整为「仅允许发送脱敏文本」或「允许发送文本和非敏感附件」并保存。MCP 与网页均无法自行修改授权。

### 2. Agent 调用 ChatGPT 时需要手动开启「开始协作」吗？
不需要。Agent 通过 MCP 主动调用 ChatGPT（含多轮自动补充本地上下文）无需开启 Web 会话监听。只有当你在 ChatGPT 网页里直接对话、希望 ChatGPT 主动向本地 Agent 发请求时，才需要开启「开始协作」并发送协作说明。

### 3. 为什么 `Ctrl + Shift + J` 没有反应？如何打开命令面板？
Orca 1.4.311 的命令面板是「跳转到… / Search everything」，使用 `Ctrl + K`（macOS 为 `Cmd + K`）或点击左侧边栏搜索按钮打开，输入 `Agent Web Bridge` 即可检索 8 条插件命令。`Ctrl + Shift + J` 不是当前版本的命令面板快捷键，AWB 未注册该快捷键；AWB 默认快捷键为 `Ctrl + Alt + Shift + B`（打开面板）。其他 7 条命令可在 Orca 设置 → 键盘快捷键中自定义绑定。

### 4. 提示「输入框已有未发送内容（composer_not_empty）」或「发送失败（send_failed）」？
为防止覆盖你的草稿或重复发送消息，插件不会自动清空输入框或重发结果不明确的消息。请切到对应 ChatGPT 标签页检查输入框，清空或手动处理后再发起新任务。

### 5. 删除产物记录或协作记录会删除我的本地文件或网页对话吗？
不会。删除记录仅清理插件内的历史元数据，不会删除本地已下载文件、网页对话或 Agent 会话。

### 6. 为什么截图中的工作区名和路径是演示内容？
公开仓库中的截图已做脱敏处理，示例工作区名、会话名称和路径均为占位内容，不代表真实用户数据。

### 7. 支持 macOS、Linux 或 Codex 吗？
当前仅在 **Windows + Claude Code（含 DeepSeek 模型）** 完成全流程实测验证。macOS、Linux 与 Codex 保留为待验证兼容目标，未实测前不宣称已兼容。

### 8. 安装时为什么要 `--approve <fingerprint>`？
Agent Web Bridge 以本地独立工作进程运行，并请求 `trusted-worker`、`workspace:read`、`agent:read`、`storage:own` 权限。Orca 要求用户核对权限清单与发布者后显式批准；权限或来源发生变化时会重新要求审批。

### 9. 从 GitHub 安装后插件键是什么？
按 Orca 规则，Git 安装的插件键由发布者与插件 ID 组成，预计为 `eicoder.agent-bridge`（以安装结果为准）；本地目录安装已实测为 `local.agent-bridge`。卸载或更新时请使用对应插件键。
