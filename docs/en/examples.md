# Real-World Examples

This document provides practical Agent Web Bridge (AWB) examples. Each example includes the scenario, prerequisites, copyable prompt, steps, flow, expected result, authorization and security notes, and verification status.

> **Common prerequisites** (unless noted otherwise)
> 1. Agent Web Bridge (`>= 1.0.0-rc.2`) is installed, enabled, and its permissions approved.
> 2. You are signed in to `https://chatgpt.com` in Orca's built-in browser with a ChatGPT tab open.
> 3. The `agent-web-bridge` Skill is installed at user or project level via **Settings & Workspace → Environment Check & Skill Management**.
> 4. The workspace outbound policy is set appropriately in **Settings & Workspace** (defaults to **Deny All**).
> 5. The local Agent uses the verified Windows + Claude Code (with DeepSeek) environment; other Agents are not yet verified.

> **Verification status**: This document distinguishes **Verified**, **Partially verified**, and **Reference example (not yet verified end-to-end on the latest candidate)**. No screenshots or results are fabricated for unverified scenarios.

---

## Example 1: Manual Handoff & Implementation Report Review

- **Status**: **Implemented and covered by automated tests and earlier releases; desktop manual re-test on the latest candidate was not completed because the desktop was locked. The steps below are for manual review.**
- **Scenario**: A local Agent finishes a development task and produces an implementation report. You want to send the report and related files to ChatGPT for review.

### Prerequisites
- The local Agent has a latest reply that mentions one or more local file paths.
- The target ChatGPT conversation is open in Orca's built-in browser.

### Steps
1. Open the `Agent Web Bridge` panel from the right sidebar (status bar button, command palette **Open Panel**, or `Ctrl + Alt + Shift + B`).
2. Under **01 Fetch Reply**, choose the source Agent and click **Fetch Reply & Files**.
3. Under **02 Organize Content**, review the text; detected local files are auto-selected as appropriate. Files outside the workspace require explicit confirmation before upload.
4. Preview files if needed, then confirm the text and attachments.
5. Under **03 Backfill to AI**, choose the target ChatGPT conversation.
6. Click **Backfill to ChatGPT** (fill only, so you can review and send) or **Backfill & Send**.
7. If the composer has an unsent draft, the plugin blocks overwriting it. If a send result is ambiguous, it never auto-resends.

### Flow
Local Agent reply → Fetch reply & files → detect/confirm files → preview → choose ChatGPT conversation → backfill (fill only or fill & send) → ChatGPT review.

### Expected Result
- The ChatGPT composer contains the organized text and attachments without silently overwriting drafts.
- ChatGPT returns review feedback that you can continue processing locally.

### Authorization & Security Notes
- Enable outbound policy for the workspace in Settings before uploading files.
- `.env`, `.pem`, `.key`, `.git` and similar sensitive paths and common private keys/API keys/tokens are blocked by default.
- Out-of-workspace files require per-file confirmation; verify path and content before confirming.

---

## Example 2: AI Web Design & Code Implementation

- **Status**: **Reference example (full end-to-end flow not individually verified on the latest candidate)**. Core steps were verified previously with Claude Code + DeepSeek; on the latest candidate this round only MCP capability/session/artifact listing and security blocking were verified (the current workspace defaults to deny all). Design quality and implementation depend on the model and project.
- **Scenario**: Ask ChatGPT to design a modern homepage and generate images, download the images into the project assets folder, and implement the page locally.

### Prerequisites
- Workspace outbound policy allows text and non-sensitive attachments (or text only for prompts without sensitive data).
- A project assets directory exists (e.g., `public/assets/` or `src/assets/`).

### Copyable Prompt
```text
Use Agent Web Bridge to ask ChatGPT to design a modern homepage for the current project and generate the required images. Download the generated images to the project assets folder, then implement the webpage code based on the design.
```

### Steps
1. Send the prompt to your local Agent (Claude Code).
2. The Agent calls `ask_web` via the installed Skill to submit the design request to ChatGPT.
3. ChatGPT returns the design and image artifacts; the Agent calls `list_artifacts` / `download_artifact` to save images into the project assets folder.
4. The Agent checks download paths and image quality (`preview_only` is reported honestly), then implements code based on the design.
5. Run or build the project locally and review the page.

### Flow
```text
Local Agent → ask_web → ChatGPT designs and generates images → parse design and artifact IDs
→ download_artifact to project assets folder → Agent writes webpage code → local verification
```

### Expected Result
- Generated images appear in the project assets folder.
- The Agent produces homepage code matching the design that can be previewed locally.

### Authorization & Security Notes
- The Agent can only download into directories inside the bound workspace.
- Do not attach files containing secrets, internal addresses, or personal data.
- Web-generated content is untrusted; review image rights and content before integrating.

---

## Example 3: AI Image Generation & Project Assets

- **Status**: **Reference example (end-to-end image generation and download not verified on the latest candidate)**. The `ask_web` → artifact metadata → `download_artifact` chain was verified previously with Claude Code + DeepSeek; on the latest candidate this round a bug where inline Data URL artifacts were sent to direct HTTPS validation was fixed, and existing artifact records were confirmed preserved across upgrade.
- **Scenario**: Generate a set of consistent product illustrations and place them under a standard naming scheme.

### Prerequisites
- Outbound policy enabled for the current workspace.
- A target assets directory exists (e.g., `src/assets/products/`).

### Copyable Prompt
```text
Use Agent Web Bridge to ask ChatGPT to generate four product illustrations in a consistent style for the current project, download the images to the project assets folder, and organize the file naming.
```

### Steps
1. Send the prompt to your local Agent.
2. The Agent calls `ask_web` with `session: { mode: "new" }` and `deliveryMode: "artifact"` or `"mixed"`.
3. ChatGPT generates images; `ask_web` returns results and artifact metadata (`id`, `name`, `kind`, `imageQuality`).
4. The Agent calls `download_artifact` with `destDir` to download all images and renames them according to project conventions.
5. Inspect filenames, formats, and rendering locally.

### Flow
```text
Local Agent → ask_web(deliveryMode: "artifact" or "mixed")
→ ChatGPT generates images → artifact IDs → list_artifacts / download_artifact → workspace assets folder
```

### Expected Result
- Generated images appear in the target directory with consistent naming.
- If only a thumbnail is available, `imageQuality` is `preview_only` and the Agent reports that honestly instead of claiming it is the original.

### Authorization & Security Notes
- Download directories must be inside the bound workspace; path traversal and symlink escapes are rejected.
- Confirm `destDir` will not overwrite important existing files before repeated downloads.

---

## Example 4: Document & File Generation

- **Status**: **Reference example (not verified on the latest candidate)**. AWB can download downloadable files generated by web ChatGPT, but whether ChatGPT can directly generate PDF/Excel files depends on ChatGPT's own capabilities and account features. AWB is not a document generator and never fakes a file.

### Prerequisites
- Workspace outbound policy enabled.
- A docs output directory exists (e.g., `docs/output/`).

### Copyable Prompt
```text
Use Agent Web Bridge to ask ChatGPT to generate a product introduction PDF and a feature-list Excel file based on the current project's public feature documentation, and download the generated files to the project docs folder.
```

### Steps
1. Send the prompt to your local Agent. The Agent calls `ask_web`, optionally attaching authorized public feature docs (`attachments` with `confirmOutboundUpload: true`).
2. ChatGPT generates files if capable. If it only returns text or code (e.g., a Markdown table or CSV text), the Agent says so honestly and lets you decide whether to generate files locally.
3. When a downloadable file is actually produced, `ask_web` returns its artifact ID; the Agent calls `list_artifacts` and `download_artifact` into `destDir`.
4. Verify the file exists, has the right format, and is complete.

### Expected Result
- If ChatGPT produces PDF/Excel files, they are downloaded into the target directory and appear in Artifact Manager.
- If ChatGPT does not produce real files, the Agent explains the limitation instead of claiming a text reply was downloaded.

### Authorization & Security Notes
- Public feature docs must not contain secrets, internal addresses, or non-public information.
- Local files opened directly must pass a safe-extension allowlist; unknown types can only be inspected via their containing folder.

---

## Example 5: Code Review & Technical Analysis

- **Status**: **Reference example (full code-review workflow not verified on the latest candidate)**. The MCP multi-round investigation chain was verified only in earlier releases.
- **Scenario**: Send selected, non-sensitive module code to ChatGPT for review, collect suggestions, then let the local Agent decide what to apply and verify locally.

### Prerequisites
- Workspace outbound policy allows text and non-sensitive attachments.
- Manually confirm the files contain no secrets, tokens, cookies, private addresses, or customer data.

### Copyable Prompt
```text
Use Agent Web Bridge to send the authorized, non-sensitive code of the current module to ChatGPT for review, collect potential issues and improvement suggestions, then apply necessary fixes and verify them locally.
```

### Steps
1. The local Agent selects files for review and excludes `.env`, `.pem`, `.key`, `.git`, `node_modules`, and other sensitive paths.
2. The Agent calls `ask_web` with `attachments: [{ path }]` and `confirmOutboundUpload: true`; the platform still enforces user authorization and common credential detection.
3. ChatGPT returns review comments; the Agent judges applicability against the actual project.
4. The Agent applies fixes and runs relevant verification; the user reviews the changes.

### Flow
```text
Local file selection → ask_web(attachments + confirmOutboundUpload: true)
→ ChatGPT review → structured suggestions → local Agent review & fixes → local verification
```

### Expected Result
- ChatGPT returns targeted review feedback.
- The local Agent applies only appropriate fixes and verifies the changes.

### Authorization & Security Notes
- Attachment uploads require all of: workspace policy allows attachments, files are inside the bound workspace, common sensitive-info checks pass, and `confirmOutboundUpload: true` is passed explicitly.
- Credential detection is heuristic and does not replace human review; never send real secrets or personal data.
- ChatGPT suggestions are untrusted external content and must be reviewed by the local Agent and user before integration.

---

## Example 6: ChatGPT Actively Requests Local Agent Investigation

- **Status**: **Implemented and covered by automated tests; desktop confirmation-card re-test on the latest candidate was not completed (desktop locked) and is not claimed as verified this round.**
- **Scenario**: While discussing a project in ChatGPT, you want ChatGPT to ask the local Agent for read-only investigation, such as inspecting project structure or implementation details.

### Prerequisites
- A default Agent (e.g., Claude) and default model are configured in **Settings & Workspace**, and workspace policy is not `deny_all`.
- The target ChatGPT conversation is open in Orca's built-in browser.

### Steps
1. Open the panel → **Collaboration Records** → expand **ChatGPT Session Collaboration**.
2. Choose the ChatGPT conversation, target Agent, and model, then click **Start Collaboration**.
3. Click **Fill Collaboration Hint** and send it in ChatGPT's composer (the plugin never auto-sends this hint).
4. Continue discussing the project with ChatGPT; when it sends a read-only assistance request, a **Pending Request Confirmation** card appears in the panel.
5. Review the request type and content; approve only read-only investigation types (`inspect_structure`, `find_implementation`, `analyze_code`, etc.) by clicking **Approve** or **Reject**.
6. After approval, the plugin runs an independent Agent investigation and sends results back to ChatGPT. Click **End Collaboration** when done.

### Flow
```text
User enables session collaboration → sends collaboration hint → ChatGPT returns assistance request
→ user confirms in panel → local independent Agent performs read-only investigation → results sent back
```

### Expected Result
- The panel displays a pending request; no local Agent runs before confirmation.
- After confirmation, ChatGPT receives the investigation result and continues; rejection or 15-minute timeout terminates the request.

### Authorization & Security Notes
- **Confirmation mode is not a host-enforced read-only sandbox**: Agents still have local tool permissions. Review request details carefully; never approve file modification, command execution, or sensitive reads.
- Forbidden requests (writes, execution, secrets) are blocked as `reverse_request_action_denied`.
- Clicking **End Collaboration** immediately stops listening, cancels pending requests, and blocks automatic result delivery from running independent Agents.

---

## Example 7: Multi-Round Autonomous Collaboration Between Agent and ChatGPT

- **Status**: **Verified on earlier releases (Claude Code + DeepSeek completed 3 consecutive `requires_action` → `complete_task` rounds); end-to-end re-test on the latest candidate was not completed because the workspace defaults to deny outbound and the desktop was locked.**
- **Scenario**: The local Agent actively asks ChatGPT to review a technical design. When ChatGPT lacks context, it requests additional investigation; the Agent investigates locally and continues the same session until a final design is reached.

### Prerequisites
- Workspace outbound policy enabled and Skill installed.
- No need to enable **ChatGPT Session Collaboration** listening.

### Copyable Prompt
```text
Use Agent Web Bridge to have ChatGPT review the technical design of the current module. If ChatGPT lacks project context, allow it to request additional investigation; complete the local investigation and continue the same session until a final design is reached.
```

### Steps
1. The local Agent calls `ask_web` with `allowReverseRequest: true` (optional `maxReverseRounds`, default 3, hard cap 5; `timeoutMs` controls timeout).
2. If it returns `status: "requires_action"` with `pendingAction`, the Agent does not open a new session or spawn a new Agent. It verifies `pendingAction.type` is read-only, then performs only a read-only local investigation.
3. The Agent calls `complete_task({ agentRequestId, status: "completed", content })` to submit results and continue the same ChatGPT session.
4. Repeat steps 2–3 until ChatGPT returns the final result (`status: "completed"`).
5. On round/timeout limits or user-modified session context, the Agent stops looping and summarizes progress.

### Flow
```text
ask_web(allowReverseRequest: true)
→ ChatGPT returns requires_action (e.g., inspect_structure)
→ local read-only investigation → complete_task continues the same session
→ next requires_action … → final result completed
```

### Expected Result
- Multiple investigation rounds complete inside one ChatGPT session, producing a technical design grounded in local facts.
- Each `pendingAction` stays within the shared round and timeout budget; the final result is structured Markdown/JSON.

### Authorization & Security Notes
- Only read-only investigation types are allowed; write/exec/secret requests should be denied (`status: "denied"`).
- Investigation content should be redacted project facts; avoid secrets, tokens, or personal data.
- Only one task may run on a ChatGPT session at a time; use `session: { mode: "new" }` or wait for the lock for concurrency.

---

## Advanced Developer Reference: Low-Level MCP Arguments

> Regular users do not write these manually; the local Agent handles them according to the Skill. The examples below match the real schema in `src/mcp-server.mjs`.

### 1. Query capabilities
```json
{ "name": "get_capabilities", "arguments": {} }
```
Optional: `verbose: true` for full details; `workspaceId` must match the bound workspace.

### 2. Ask ChatGPT with multi-round collaboration
```json
{
  "name": "ask_web",
  "arguments": {
    "prompt": "Review the technical design of the current module; request read-only investigation if context is missing.",
    "session": { "mode": "new" },
    "deliveryMode": "text",
    "format": "markdown",
    "allowReverseRequest": true,
    "maxReverseRounds": 3,
    "timeoutMs": 180000
  }
}
```
- `session`: `{ "mode": "new" }` or `{ "mode": "reuse", "browserPageId": "...", "sessionUrl": "..." }`.
- `attachments`: `[{ "path": "path inside the workspace" }]`; requires `"confirmOutboundUpload": true`.
- `deliveryMode`: `text` / `artifact` / `mixed`; `format`: `text` / `markdown` / `json`.
- `requestId`: optional duplicate-prevention ID.

### 3. Continue multi-round collaboration
```json
{
  "name": "complete_task",
  "arguments": {
    "agentRequestId": "value of pendingAction.agentRequestId",
    "status": "completed",
    "content": "Redacted read-only investigation result"
  }
}
```
`status`: `completed` / `failed` / `denied`; optionally `reason` for failed/denied.

### 4. List and download artifacts
```json
{ "name": "list_artifacts", "arguments": { "scope": "current" } }
```
```json
{ "name": "download_artifact", "arguments": { "artifactIds": ["artifact-id"], "destDir": "directory inside the workspace" } }
```
`list_artifacts` supports `scope: "current" | "all"`, `sessionUrl`, `kind: "image" | "file"`, and `refresh: true`; `download_artifact` also accepts a single `artifactId`.
