# Permissions & Security

## 1. Why Approval Is Needed
Agent Web Bridge runs a local worker process to read authorized workspace files, manage artifact downloads, interact with Orca's built-in browser, and host a loopback-only MCP RPC bridge. Orca requires your explicit `--approve` consent on first install.

## 2. Security Controls
- **Deny-by-Default Outbound Policy**: Unconfigured workspaces block all outbound transfers by default. MCP tools and web content can never modify this policy.
- **Common Credential Detection**: Scans outbound text for common private keys, API keys, and tokens, and blocks sensitive files/directories (`.env`, `.pem`, `.key`, `.git`, `node_modules`).
- **Workspace Isolation**: Enforces realpath and symlink checks on all uploads and downloads to prevent cross-workspace access.
- **Human Confirmation Mode (`confirm_only`)**: ChatGPT-initiated Agent runs always require manual user approval. Because the Agent retains local tool permissions, always review the task before approving.
- **Draft & Concurrency Protection**: Enforces per-session mutex locks, never overwrites existing user drafts, and never auto-resends ambiguous web sends.
- **Zero Credential Export**: Never reads/exports ChatGPT cookies or tokens, never calls private ChatGPT APIs, and never modifies Orca source code.
