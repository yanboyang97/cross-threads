# Security Policy

## Security Model & Guarantees

**Cross Threads** is built as a **strictly read-only, local-first** MCP App bridge:

1. **Zero Database Mutation**
   - All Antigravity (`conversation_summaries.db`, `brain/*/transcript*.jsonl`, `annotations/*.pbtxt`) and Codex (`state_5.sqlite`, `thread_history_1.sqlite`, `memories_1.sqlite`) reads open SQLite databases in strict read-only mode (`{ readOnly: true }` / URI `?mode=ro`).
   - It never modifies, patches, or injects records into Antigravity or Codex conversation databases.

2. **No Telemetry or External Network Calls**
   - The plugin runs 100% locally over stdio MCP. It makes no external HTTP requests, sends no telemetry, and never uploads transcripts to third-party servers.

3. **Hardened SSH Remote Execution**
   - Every SSH target is validated (`assertValidSshTarget`) to reject leading dashes (`-`), whitespace, and shell metacharacters, and is passed after `--` to `ssh` via `child_process.spawn` with `shell: false` (preventing option/argument injection).
   - Every SSH invocation enforces `-o BatchMode=yes -o ClearAllForwardings=yes -o ConnectTimeout=5 -T` so it never hangs on interactive password prompts and never collides with port-forwarding rules in `~/.ssh/config`.
   - Remote deployments run with `--local-only`, preventing recursive SSH hopping.

4. **Safe Read-Only Linked File Access**
   - `read_linked_file` (local and SSH remote) is strictly read-only, enforces bounded reads (never loading huge binaries into memory), rejects device/special files, and blocks private keys and credential stores (e.g. `~/.ssh/id_*`, `*.pem`, `*.p12`, `.aws/credentials`, `.netrc`, `.env`).
   - Local OS reveal/open actions (`app_open_local_target`) are strictly `visibility: ["app"]` (never exposed to models), spawn OS binaries directly without a shell, validate `http:`/`https:` URLs, and enforce a strict non-executable document/media extension allowlist.

5. **XSS-Safe UI Rendering**
   - The embedded sidebar UI escapes all dynamic metadata and Markdown input before DOM rendering, blocking inline `<script>` injection from conversation content or SSH error messages.

## Reporting a Vulnerability

If you discover a security issue, please report it privately via GitHub Security Advisories on the repository rather than opening a public issue with exploit details.
