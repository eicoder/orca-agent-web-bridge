# Usage Guide

Version 1.1.0 adds a separate file resolution directory for each Bot Chat. Choose “Use current project directory” or select a directory when relative paths need a base. The directory menu lets you change it or return to automatic mode. A directory selection does not grant blanket access or permission to send its files; outside-workspace attachments still require confirmation. Clearing the reply clears old detection results while preserving manually added attachments.

## 1. First-Time Flow
Install and approve the plugin → sign in to ChatGPT in Orca's built-in browser → install the Skill in Settings & Workspace → enable workspace outbound policy → start using AWB.

## 2. Handoff Workbench

> **Global refresh**: The refresh button left of the settings gear refreshes the focused workspace, Agent sessions, Bot chats, ChatGPT sessions, and workbench state. Drafts, attachments, and still-valid selections are preserved; closed or stale selections are reported explicitly instead of being switched silently. The button spins and is disabled while a refresh is running.
1. Choose **Handoff Workbench**.
2. Select a source Agent session in the current workspace, or expand **Bot chats** to pick a Bot's Home Chat / ordinary chat, then click **Fetch Reply & Files**.
3. Review the text and auto-detected files; preview or add files manually if needed. Files outside the workspace require per-file confirmation. Relative paths in Bot Chat replies are not guessed and are reported explicitly; use full paths instead.
4. Choose the target ChatGPT conversation (or expand **Bot chats** to pick a local Bot chat as target) and click **Backfill to ChatGPT**, **Backfill & Send**, or **Send to Bot Chat**.
5. Unsent drafts in the composer are protected; ambiguous send results are never auto-resent. Sending to a local Bot chat is text-only and requires confirmation; closed chats or paused Bots are never reopened or resumed automatically.

## 3. Artifact Manager
- Automatically discovers ChatGPT-generated images and downloadable files grouped by conversation URL, excluding user-uploaded images from misdetection.
- Supports image preview, honest original vs. preview-only labeling, single/batch downloads, deleting metadata records (without deleting local files or web content), and opening the source page.
- Default download directory: `<workspace>/agent-web-bridge-artifacts/<session-id>/`. Click **Change** to open the native OS folder picker (verified on Windows) or edit/copy/reset the path.
- Changing the download directory never moves or deletes existing files; deleting artifact records never deletes downloaded local files.
- Opening local files directly uses a safe-extension allowlist (images, PDF, documents, plain text/data, common media); unknown or executable/script types can only be inspected via **Reveal in folder**.

## 4. Agent-Driven ChatGPT Calls
- Enable outbound policy for the workspace and install the Skill, then describe your goal to the local Agent (e.g., Claude Code).
- No **ChatGPT Session Collaboration** listening is required. When local context is needed, the Agent uses `requires_action` / `complete_task` for multi-round read-only investigations and downloads artifacts as needed.
- Tool schemas are defined in [src/mcp-server.mjs](../../src/mcp-server.mjs); prompts and flows are in [Real-World Examples](examples.md).

### MCP Tool Call Examples (Advanced Developers)
Regular users do not write these manually; the local Agent calls them according to the Skill.

```json
{ "name": "get_capabilities", "arguments": {} }
```

```json
{
  "name": "ask_web",
  "arguments": {
    "prompt": "Design a homepage for the current project and generate images.",
    "session": { "mode": "new" },
    "deliveryMode": "mixed",
    "format": "markdown"
  }
}
```

```json
{
  "name": "download_artifact",
  "arguments": { "artifactIds": ["artifact-id"], "destDir": "directory inside the workspace" }
}
```

More parameters (`attachments`, `confirmOutboundUpload`, `allowReverseRequest`, `complete_task`, `list_artifacts`) are documented in [Real-World Examples · Advanced Developer Reference](examples.md#advanced-developer-reference-low-level-mcp-arguments).

## 5. ChatGPT-Initiated Task Delegation (`confirm_only`)
1. Open **Collaboration Records** and expand **ChatGPT Session Collaboration**.
2. Choose the ChatGPT conversation, target Agent, and model, then click **Start Collaboration**.
3. Prepare the collaboration instructions (never auto-sent): click **View Full Instructions** or **Copy Full Instructions** to paste the full spec into ChatGPT project instructions, or click **Fill Collaboration Hint** and send it manually. The same spec is in [AWB-chatgpt-instructions.md](../../AWB-chatgpt-instructions.md).
4. Send a user message starting with `/awb ` in ChatGPT (e.g., `/awb 调查当前项目结构` or `/awb 修复上述问题并执行测试`). A task is recognized only when the latest user message has this explicit trigger and the reply contains a valid `AWP_AGENT_REQUEST`; ordinary chat and protocol examples never trigger.
5. The panel shows a **Pending Local Task** card with the full task content. No Agent starts before confirmation; click **Approve** or **Reject**. Pending tasks expire after 15 minutes.
6. After approval, the plugin launches an independent Agent for the task (six read-only investigation types or `general_task` R&D work) and automatically returns the real result to the original ChatGPT conversation (completed work, changes, tests/acceptance, remaining issues, related artifacts). Failures, permission blocks, cancellations, and return failures are recorded honestly and never auto-re-run.
7. Click **End Collaboration** to stop listening immediately, cancel pending requests, and preserve your Agent/model association.

> Confirmation mode is not a host-enforced read-only sandbox. For R&D tasks the Agent keeps its own tool permissions and approval flow; review the full task carefully before approving.

## 6. Commands & Shortcuts
Orca 1.4.311's command palette is the **Jump to… / Search everything** palette:

- Press `Ctrl + K` (Windows/Linux) or `Cmd + K` (macOS), or click the sidebar search button.
- Type `Agent Web Bridge` and choose a command under **Actions & Settings**.

| Command | Default shortcut | Behavior |
|---|---|---|
| `Agent Web Bridge: 打开面板` | `Ctrl + Alt + Shift + B` | Open panel on Handoff Workbench |
| `Agent Web Bridge: 打开产物管理` | None | Open panel on Artifact Manager |
| `Agent Web Bridge: 打开协作记录` | None | Open panel on Collaboration Records |
| `Agent Web Bridge: 打开设置` | None | Open panel and show Settings & Workspace |
| `Agent Web Bridge: 开始协作` | None | Start session collaboration with saved associations |
| `Agent Web Bridge: 结束协作` | None | End the single enabled session collaboration |
| `Agent Web Bridge: 停止当前任务` | None | Stop one explicitly selected task |
| `Agent Web Bridge: 查看协作状态` | None | Show collaboration and policy status |

- `Ctrl + Shift + J` is not the command palette shortcut in this Orca version; AWB does not register it.
- The other 7 commands have no default shortcuts. Assign custom bindings in Orca Settings → Keyboard Shortcuts, or manage them via `~/.orca/keybindings.json` (format and UI follow the current Orca version).
- Clicking the `Agent Web Bridge` status bar item is equivalent to **Open Panel**.

## 7. Settings & Workspace
Click the top-right gear in the panel:
- **Workspace outbound policy**: Defaults to deny all; switch to **Text Only (Redacted)** or **Text & Non-Sensitive Attachments**.
- **Default collaboration Agent & model**: Used by collaboration and commands.
- **Default artifact download folder**: Defaults to `<workspace>/agent-web-bridge-artifacts`; supports folder picker, copy path, and reset.
- **Advanced settings**: Collaboration rounds, timeout, and length limits.
- **Environment check & Skill management**: Checks ChatGPT connection, MCP status, and Skill status; install, update, or uninstall user/project Skill. User-modified Skills are never silently overwritten.
