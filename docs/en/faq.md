# FAQ

### 1. What if the plugin says the workspace outbound policy is "Deny All"?
Open the top-right gear (**Settings & Workspace**) and change **Workspace Outbound Policy** to **Text Only (Redacted)** or **Text & Non-Sensitive Attachments**, then save. Neither MCP nor web content can change this policy.

### 2. Do I need to enable "Start Collaboration" when an Agent calls ChatGPT through MCP?
No. Agent-initiated MCP calls (including multi-round local context investigations) do not require web session listening. Enable **Start Collaboration** only when you are chatting in the ChatGPT web UI and want ChatGPT to ask the local Agent for help.

### 3. Why does `Ctrl + Shift + J` do nothing? How do I open the command palette?
In Orca 1.4.311, the command palette is **Jump to… / Search everything**, opened with `Ctrl + K` (`Cmd + K` on macOS) or the sidebar search button. Type `Agent Web Bridge` to find all 8 plugin commands. `Ctrl + Shift + J` is not the palette shortcut in this version and AWB does not register it. AWB's default shortcut is `Ctrl + Alt + Shift + B` (Open Panel). Assign custom shortcuts to the other 7 commands in Orca Settings → Keyboard Shortcuts.

### 4. What about "composer_not_empty" or "send_failed"?
To protect your drafts and avoid duplicate sends, the plugin never clears the composer or resends messages with ambiguous results. Check the ChatGPT tab, clear or handle the composer manually, then start a new task.

### 5. Does deleting artifact or collaboration records delete local files or web conversations?
No. Deleting records only removes plugin metadata; downloaded local files, web conversations, and Agent sessions are untouched.

### 6. Why do screenshots show demo workspace names and paths?
Screenshots in the public repository are sanitized. Workspace names, session titles, and paths shown are generic placeholders, not real user data.

### 7. Are macOS, Linux, or Codex supported?
End-to-end verification has been completed only on **Windows + Claude Code (with DeepSeek)**. macOS, Linux, and Codex remain pending verification and are not claimed as supported.

### 8. Why does installation require `--approve <fingerprint>`?
Agent Web Bridge runs a local trusted worker and requests `trusted-worker`, `workspace:read`, `agent:read`, and `storage:own`. Orca requires you to review the grants and publisher and approve explicitly; changes in access or source trigger re-approval.

### 9. What is the plugin key after installing from GitHub?
By Orca's rule, Git-installed plugins use publisher + plugin id, expected to be `eicoder.agent-bridge` (confirm from the install result). Local-folder installs use `local.agent-bridge`. Use the matching key for update or uninstall.
