---
name: cross-threads
description: >-
  Browse, search, and reference local and SSH remote conversations across both
  Antigravity 2.0 (AGY) and Codex Desktop App. Use when the user asks to view,
  search, recall, or cite prior conversations from Codex or Antigravity (local
  or remote SSH hosts), open the Cross Threads sidebar panel,
  or add/sync/deploy remote SSH hosts.
---

# Cross Threads (AGY + Codex · Local & SSH Remote)

Use the `cross_threads` MCP server to read and reference conversations across both
**Antigravity 2.0 (`agy`)** and **Codex Desktop (`codex`)** on the local machine and
any connected SSH remote hosts in a purely read-only way.

## Available Tools

- `open_threads_panel`: Opens the interactive unified sidebar (collapsible host & project tree + Markdown reader + extensible SSH Host Manager).
- `list_projects`: Lists unified projects across local and enabled SSH remote hosts (`host`: `"all" | "local" | "<alias>"`).
- `list_threads`: Lists recent conversations filtered by `host`, `project`, `source` (`"all" | "agy" | "codex"`), or `query`, supporting `offset` and `limit` pagination.
- `search_threads`: Searches 100% of titles/previews/summaries plus paged message contents across local and enabled SSH remote conversations (`scanOffset` / `hostScanOffsets` / `metaOffset` / `skipMetadata` / `scanLimit`), reporting exact scanned coverage and any failed SSH hosts.
- `read_thread`: Reads clean user/assistant turns (including compressed `.jsonl.zst` Codex rollouts) and extracted actionable links from a local or enabled remote thread (`host?`, `source?`, `id`, `"conversation://<id>"`, or full `"ssh:<hostId>:<source>:<id>"`). Enforces `maxChars` consistently on both text and structured turns; use `startTurnIndex` or `turnIndices` to paginate long threads.
- `read_linked_file`: Strictly read-only follower for files, artifacts, PDFs, images, or directories inside allowed host roots (indexed projects, Antigravity artifacts, or user-configured allowlist directories) on local or enabled SSH remote hosts (`target`, `host?`, `threadId?`, `startLine?`, `endLine?`, `page?`, `renderImage?`). Verifies canonical real paths against symlinks and blocks private keys/credentials.
- `export_thread`: Exports any local or enabled SSH remote conversation (or selected `turnIndices`) inside the configured export directory (never overwriting existing files) to Markdown (`.md`), self-contained offline HTML (`.html` with embedded KaTeX math), or A4 PDF (`.pdf`).
- `manage_remote_hosts` *(on local workstation)*: Safely lists configured/discovered SSH remote hosts (`action="list"`) or refreshes cached metadata of an already-enabled host (`action="sync"`). Adding/removing hosts and deploying/uninstalling remote plugins require user confirmation inside the sidebar 🌐 SSH Host Manager.

## Guidelines

1. When the user asks to browse threads, manage SSH hosts, configure extra file-read allowlist directories, or deploy/uninstall remote plugins, invoke `open_threads_panel` so the user can review and confirm inside the 🌐 SSH Host Manager UI.
2. When recalling a prior conversation (local or on an enabled remote SSH host), call `search_threads` or `list_threads`, then `read_thread` on the relevant thread ID(s). If `search_threads` reports `hasMoreContent` (`nextScanOffset`) or failed remote hosts, inform the user honestly or continue scanning with `scanOffset`.
3. When `read_thread` reports `truncated: true` with `nextTurnIndex`, paginate cleanly with `startTurnIndex` or targeted `turnIndices`.
4. When a conversation returned by `read_thread` or attached from the sidebar contains file links (e.g. `file:///...`, `<E:/...>`, `/home/.../report.md:16`, PDFs, images, artifacts, or remote SSH paths), call `read_linked_file` (passing the same `host` or `threadId`) to inspect files inside authorized host directories.
5. When a conversation links to another conversation (`conversation://<id>` or `::created-thread{threadId="<id>"}`), follow it directly by calling `read_thread` with the same `host` and target thread ID.
6. All conversation and linked-file reading is strictly read-only, enforces enabled-host and directory-allowlist checks on canonical real paths, blocks private key/credential files, and never modifies Antigravity or Codex databases.
