# Security Policy

## Security Model & Guarantees

**Cross Threads** is built as a **strictly read-only, local-first** MCP App bridge:

1. **Zero Database Mutation**
   - All Antigravity (`conversation_summaries.db`, `brain/*/transcript*.jsonl`, `annotations/*.pbtxt`) and Codex (`state_5.sqlite`, `thread_history_1.sqlite`, `memories_1.sqlite`) reads open SQLite databases in strict read-only mode (`{ readOnly: true }` / URI `?mode=ro`).
   - It never modifies, patches, or injects records into Antigravity or Codex conversation databases.

2. **No Telemetry or External Network Calls**
   - The plugin runs 100% locally over stdio MCP. It makes no external HTTP requests, sends no telemetry, and never uploads transcripts to third-party servers.

3. **Hardened SSH Remote Execution & Host Authorization**
   - Every SSH target is validated (`assertValidSshTarget`) to reject leading dashes (`-`), whitespace, and shell metacharacters, and is passed after `--` to `ssh` via `child_process.spawn` with `shell: false` (preventing option/argument injection).
   - Every SSH invocation enforces `-o BatchMode=yes -o ClearAllForwardings=yes -o ConnectTimeout=5 -T` so it never hangs on interactive password prompts and never collides with port-forwarding rules in `~/.ssh/config`.
   - All remote reads, searches, exports, linked-file accesses, and syncs strictly require the target host to be explicitly **enabled** (`enabled === true`); disabled or merely-discovered `~/.ssh/config` hosts are rejected before spawning SSH.
   - Model-visible `manage_remote_hosts` is restricted to `list` and `sync` (on enabled hosts only). Host onboarding, removal, and remote plugin `deploy`/`uninstall` live strictly inside the UI-only `app_manage_hosts` tool (`visibility: ["app"]`) and require explicit user confirmation (`confirmed: true`).
   - Local and remote Codex `config.toml` updates (`deploy` / `uninstall`) parse TOML table structure (handling indented headers, quoted keys, multiline strings, and subtables), validate post-edit structure and non-target table preservation, and replace the file atomically.
   - Remote deployments run with `--local-only`, preventing recursive SSH hopping.

4. **Safe Scoped Read-Only Linked File Access**
   - `read_linked_file` and `thread-file://` (local and SSH remote) are strictly read-only, enforce bounded reads (never loading huge binaries into memory), reject device/special files, resolve canonical real paths (`fs.realpathSync` / `os.path.realpath`) before reading to prevent symlink/junction bypasses, and block private keys and credential stores (e.g. `~/.ssh/` except `*.pub`, `*.pem`, `*.key`, `*.p12`, `.aws/`, `.gnupg/`, `.kube/`, `.docker/config.json`, `.codex/auth.json`, `.netrc`, `.env*` except safe templates).
   - Both model-facing entrypoints (`read_linked_file` and `thread-file://`) share a unified per-host directory allowlist checked against the resolved real path: auto-derived indexed project directories (excluding filesystem roots, `$HOME`, and sensitive directories), Antigravity `brain/` artifacts, active MCP workspace roots, and user-configured per-host allowlist directories.
   - Local OS reveal/open actions (`app_open_local_target`) are strictly `visibility: ["app"]` (never exposed to models), spawn OS binaries directly without a shell, validate `http:`/`https:` URLs, verify canonical real paths against secret guards, and enforce a strict non-executable document/media extension allowlist.

5. **XSS-Safe UI Rendering**
   - The embedded sidebar UI escapes all dynamic metadata and Markdown input before DOM rendering, blocking inline `<script>` injection from conversation content or SSH error messages.

## Reporting a Vulnerability

If you discover a security issue, please report it privately via GitHub Security Advisories on the repository rather than opening a public issue with exploit details.
