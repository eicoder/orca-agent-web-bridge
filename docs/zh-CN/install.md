# 安装、更新与卸载指南

## 前置条件
- 已安装桌面版 Orca（版本 `>= 1.4.291`；当前实测 `1.4.311`）。
- 已实测平台：**Windows**（macOS / Linux 待验证）。
- 已在 Orca 内置浏览器中可正常访问并登录 ChatGPT（`https://chatgpt.com`）。

## 正式安装方式

### 1. 从 GitHub 安装

> **当前状态**：仓库与 `v1.0.0-rc.3` 标签已推送至 GitHub；以下命令已实测可解析到最新提交并进入权限确认流程，首次安装需按提示执行 `--approve <fingerprint>` 才会写入本地。

仓库根目录即包含 `orca-plugin.json`，可直接通过 Orca 的 Git 安装机制安装，无需手动下载或整理文件：

```bash
orca plugin install eicoder/orca-agent-web-bridge@v1.0.0-rc.3
```

也可以使用完整 Git 地址指定标签：

```bash
orca plugin install https://github.com/eicoder/orca-agent-web-bridge.git --ref v1.0.0-rc.3
# 或使用 SSH：
orca plugin install git@github.com:eicoder/orca-agent-web-bridge.git --ref v1.0.0-rc.3
```

- 首次安装时 Orca 会展示所需权限（`trusted-worker`、`workspace:read`、`agent:read`、`storage:own`）与发布者 `eicoder`，并提示 `--approve <fingerprint>`；核对后按提示重新执行即可完成安装，并自动注册 `agent-web-bridge` MCP 服务。
- 安装结果会显示版本、解析到的提交哈希、发布者与来源仓库。
- Git 安装的插件键预计为 `eicoder.agent-bridge`（由发布者与插件 ID 组成），请以实际安装结果为准。

### 2. 从本地发布目录安装（当前已实测）
在仓库中运行 `node scripts/build-release.mjs` 生成干净的独立发布包 `dist/orca-agent-web-bridge/`（仅含正式插件文件，不含测试与开发文件），然后执行：

```bash
orca plugin install /path/to/dist/orca-agent-web-bridge
```

> 该目录必须包含 `orca-plugin.json`。仓库根目录本身也包含 `orca-plugin.json`，同样可以作为本地目录直接安装。

### 3. Gitee 镜像
Gitee 镜像为后续分发预留方案，当前尚未发布与实测，不宣称已支持。

## 安装 Skill
1. 打开右侧 `Agent Web Bridge` 面板，点击右上角齿轮「设置与工作区」。
2. 展开「环境检查与 Skill 管理」。
3. 点击「用户级安装」（写入 `~/.agents/skills/agent-web-bridge/SKILL.md`，Claude Code 已实测验证）或「项目级安装」（写入 `<当前工作区>/.agents/skills/agent-web-bridge/SKILL.md`）。

## 开发版与正式版切换
若此前使用过 `orca plugin dev load` 加载开发目录，请先卸载开发版再执行正式安装，避免同一插件 ID 冲突。当前仓库根目录已可直接开发与校验：

```bash
# 在仓库根目录
orca plugin validate .
orca plugin test .
orca plugin dev load .
orca plugin dev unload .
```

## 更新与卸载
```bash
# 更新（Git 安装从当前标签更新到最新版本标签）
orca plugin update eicoder.agent-bridge

# 停用 / 重新启用
orca plugin disable eicoder.agent-bridge
orca plugin enable eicoder.agent-bridge

# 卸载
orca plugin uninstall eicoder.agent-bridge
```

> 本地目录安装的插件键为 `local.agent-bridge`。卸载插件会自动注销 MCP 服务，但**不会删除**你已下载到本地工作区的产物文件。
> 通过 CLI 停用后重新启用若涉及代码/权限审批，会按提示要求 `--approve <fingerprint>`。
