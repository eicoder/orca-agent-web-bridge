# 安全说明

Agent Web Bridge（AWB）是面向 Orca 的第三方插件，不是 Orca 官方产品。插件会在本机以独立 Node.js 工作进程运行，并通过 Orca 提供的宿主接口读写当前工作区文件、管理下载目录，以及通过本机环回地址提供 MCP 服务。

## 安全边界

- **默认禁止对外发送**：未授权工作区默认为 `deny_all`，本地 Agent 与网页 AI 均无法自行提升授权；授权只能由用户在插件设置中修改。
- **授权需用户批准**：首次安装或权限变化时，Orca 会展示所需权限并要求显式批准。
- **工作区隔离**：上传附件仅允许来自已绑定工作区且通过安全检查的文件；下载目录必须位于已绑定工作区内，并校验真实路径与符号链接。
- **人工确认模式**：当 ChatGPT 主动请求本地 Agent 调查时，必须由用户点击确认后才会执行。该模式不等于宿主强制只读沙箱，确认前请核对请求内容。
- **不读取登录凭证**：插件不导出浏览器 Cookie/Token，不调用 ChatGPT 私有 API，不依赖或修改 Orca 源码。
- **常见敏感信息拦截**：对外发送前会检测常见私钥、API Key、Token 等模式并拦截 `.env`、`.pem`、`.key`、`.git` 等路径，但这是启发式检查，不能替代用户自行审查。
- **MCP 服务隔离**：MCP 服务仅监听 `127.0.0.1` 随机端口，使用每次启动生成的随机 Bearer Token，并通过环境变量绑定工作区。

## 漏洞报告方式

请通过本项目的 [GitHub Issues](https://github.com/eicoder/orca-agent-web-bridge/issues) 报告安全问题。提交前请先删除真实 API Key、Token、Cookie、私人路径、项目源码或其他敏感信息，仅提供受影响版本、复现条件与影响范围。若仓库已启用 GitHub 私密漏洞报告（Security Advisories），也可通过该渠道私下提交。

请勿在公开 Issue 中粘贴可直接利用的敏感细节或任何真实凭据。

---

## Security Policy (English Summary)

Agent Web Bridge (AWB) is a third-party Orca plugin that runs a local Node.js worker and exposes a loopback-only MCP server. Outbound sending is denied by default per workspace and can only be changed by the user; uploads and downloads are restricted to the bound workspace with path and symlink validation; ChatGPT-initiated agent requests always require explicit user confirmation.

Report vulnerabilities via [GitHub Issues](https://github.com/eicoder/orca-agent-web-bridge/issues) without real credentials, tokens, cookies, private paths, or sensitive project data. If GitHub private vulnerability reporting is enabled for this repository, you may also use it.
