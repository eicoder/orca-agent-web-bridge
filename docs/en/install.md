# Installation, Update & Uninstall Guide

## Prerequisites
- Desktop Orca (`>= 1.4.291`; verified on `1.4.311`).
- Verified OS: **Windows** (macOS / Linux pending verification).
- Signed in to ChatGPT (`https://chatgpt.com`) inside Orca's built-in browser.

## Formal Installation

### 1. Install from GitHub

> **Current status**: The repository and `v1.0.0-rc.2` tag have been pushed to GitHub. The command below has been verified to resolve the latest commit and reach the approval prompt; nothing is written locally until you re-run with `--approve <fingerprint>` as prompted.

The repository root contains `orca-plugin.json`, so Orca can install it directly through its Git install mechanism—no manual download or packaging required:

```bash
orca plugin install eicoder/orca-agent-web-bridge@v1.0.0-rc.2
```

You can also use a full Git URL with an explicit tag:

```bash
orca plugin install https://github.com/eicoder/orca-agent-web-bridge.git --ref v1.0.0-rc.2
# Or via SSH:
orca plugin install git@github.com:eicoder/orca-agent-web-bridge.git --ref v1.0.0-rc.2
```

- On first install, Orca displays the requested capabilities (`trusted-worker`, `workspace:read`, `agent:read`, `storage:own`), the publisher `eicoder`, and an `--approve <fingerprint>` command. Re-run with `--approve` after reviewing to finish installation and automatically register the `agent-web-bridge` MCP server.
- The result reports the version, resolved commit, publisher, and source repository.
- A Git-installed plugin key is expected to be `eicoder.agent-bridge` (publisher + plugin id); confirm from the actual install result.

### 2. Install from a Local Release Folder (Verified)
Run `node scripts/build-release.mjs` in the repository to generate a clean standalone package at `dist/orca-agent-web-bridge/` (production plugin files only; no tests or development files), then:

```bash
orca plugin install /path/to/dist/orca-agent-web-bridge
```

> The folder must contain `orca-plugin.json`. The repository root itself also contains `orca-plugin.json` and can be installed directly as a local folder.

### 3. Gitee Mirror
A Gitee mirror is reserved as a future distribution option. It has not been published or verified yet and is not claimed as supported.

## Install the Skill
1. Open the `Agent Web Bridge` panel and click the top-right gear (**Settings & Workspace**).
2. Expand **Environment Check & Skill Management**.
3. Click **User Install** (`~/.agents/skills/agent-web-bridge/SKILL.md`, verified with Claude Code) or **Project Install** (`<workspace>/.agents/skills/agent-web-bridge/SKILL.md`).

## Switching Between Dev Mode and Formal Installation
If you previously loaded a development folder via `orca plugin dev load`, unload it before formal installation to avoid plugin ID conflicts. The repository root is now directly usable for development and validation:

```bash
# In the repository root
orca plugin validate .
orca plugin test .
orca plugin dev load .
orca plugin dev unload .
```

## Update & Uninstall
```bash
# Update (Git installs move from the current tag to the newest version tag)
orca plugin update eicoder.agent-bridge

# Disable / re-enable
orca plugin disable eicoder.agent-bridge
orca plugin enable eicoder.agent-bridge

# Uninstall
orca plugin uninstall eicoder.agent-bridge
```

> A local-folder install uses the plugin key `local.agent-bridge`. Uninstalling automatically unregisters the MCP server and **never deletes** artifacts you already downloaded locally.
> Re-enabling a disabled plugin via CLI may require `--approve <fingerprint>` if code/permission approval is involved.
