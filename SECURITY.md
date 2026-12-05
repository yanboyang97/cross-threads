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
   - Every SSH invocation enforces `-o BatchMode=yes -o ClearAllForwardings=yes -o ConnectTimeout=5 -o RemoteCommand=none -o PermitLocalCommand=no -o ControlMaster=no -o ControlPath=none -T` so it never hangs on interactive password prompts, never executes remote/local command hooks, and never collides with port-forwarding or ControlMaster rules in `~/.ssh/config`.
   - All remote reads, searches, exports, linked-file accesses, and syncs strictly require the target host to be explicitly **enabled** (`enabled === true`); disabled or merely-discovered `~/.ssh/config` hosts are rejected before spawning SSH, corrupt `remote-hosts.json` files fail closed without resetting, and status updates never re-enable disabled or removed hosts.
   - Model-visible `manage_remote_hosts` is restricted to `list` (with `proxyCommand` stripped) and `sync` (on enabled hosts only). Host onboarding, removal, and remote plugin `deploy`/`uninstall` live strictly inside the UI-only `app_manage_hosts` tool (`visibility: ["app"]`) and require explicit user confirmation (`confirmed: true`).
   - Local and remote Codex `config.toml` updates (`deploy` / `uninstall`) run smoke tests before editing `config.toml`, parse TOML table structure (detecting dotted-key and inline-table conflicts, handling indented headers, quoted keys, multiline strings, and subtables), validate post-edit structure and non-target table preservation, preserve symlinks and strict UTF-8, and replace the file atomically.
   - Remote deployments run with `--local-only` (and `--no-app-tools` for headless remote Codex CLI), preventing recursive SSH hopping and hiding internal UI tools.

4. **Safe Scoped Read-Only Linked File Access & Confined Exports**
   - `read_linked_file` and `thread-file://` (local and SSH remote) are strictly read-only, perform lexical allowlist and UNC pre-checks before touching the filesystem, enforce bounded streaming reads, reject NTFS alternate data streams (`::$DATA`), sensitive Windows 8.3 short-name stems, and device/special files, resolve canonical real paths (`fs.realpathSync.native` / `os.path.realpath`) before reading to prevent symlink/junction bypasses, and block private keys and credential stores (e.g. `~/.ssh/` except `*.pub`, `*.pem`, `*.key`, `*.p12`, `.aws/`, `.gnupg/`, `.kube/`, `.git/config`, `.envrc`, `id_*` private keys, `.tfstate`/`.tfvars`, `.vault-token`, `.docker/config.json`, `.codex/auth.json`, `.netrc`, `.env*` except safe templates, `/proc/*/environ`).
   - Both model-facing entrypoints (`read_linked_file` and `thread-file://`) share a unified per-host directory allowlist checked against the resolved real path: auto-derived indexed project directories (excluding filesystem roots, `$HOME`, broad ad-hoc folders like Desktop/Documents/Downloads, and sensitive directories), Antigravity `brain/` artifacts, active MCP workspace roots, and user-configured per-host allowlist directories.
   - Model-visible `export_thread` confines writes strictly inside the configured export directory, forbids overwriting existing files or symlinks, and blocks agent instruction/config paths (`.gemini/`, `.codex/`, `.claude/`, `AGENTS.md`, `GEMINI.md`, `CLAUDE.md`, `SKILL.md`).
   - Local OS reveal/open actions (`app_open_local_target`) are strictly `visibility: ["app"]` (never exposed to models), spawn OS binaries directly without a shell, validate `http:`/`https:` URLs, verify canonical real paths against secret guards, and enforce a strict non-executable document/media extension allowlist (excluding `.html` and `.svg`).

5. **XSS-Safe & ReDoS-Safe UI Rendering**
   - The embedded sidebar UI uses a linear-time Markdown link scanner (preventing ReDoS on unbracketed spaced paths), strips raw NUL slot-injection bytes, separates HTML and plain-text slot expansion for attributes, bounds blockquote recursion depth, and escapes all dynamic metadata and Markdown input before DOM rendering, blocking inline `<script>` injection from conversation content or SSH error messages.

## Reporting a Vulnerability

If you discover a security issue, please report it privately via GitHub Security Advisories on the repository rather than opening a public issue with exploit details.
