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
- `list_threads`: Lists recent conversations filtered by `host`, `project`, `source` (`"all" | "agy" | "codex"`), or `query`.
- `search_threads`: Searches titles, previews, and message contents across local and SSH remote conversations.
- `read_thread`: Reads clean user/assistant turns and extracted actionable links from a local or remote thread (`host?`, `source?`, `id`, `"conversation://<id>"`, or full `"ssh:<hostId>:<source>:<id>"`).
- `read_linked_file`: Strictly read-only follower for files, artifacts, PDFs, images, or directories linked inside a local or SSH remote conversation (`target`, `host?`, `threadId?`, `startLine?`, `endLine?`, `page?`, `renderImage?`). Supports `file:///...`, Codex `<path with spaces>`, `:line` / `#Lstart-Lend` anchors, and relative paths.
- `export_thread`: Exports any local or SSH remote conversation (or selected `turnIndices`) to Markdown (`.md`), self-contained offline HTML (`.html` with embedded KaTeX math), or A4 PDF (`.pdf`).
- `manage_remote_hosts` *(on local workstation)*: Discovers, adds, removes, syncs, or 1-click deploys/uninstalls the Cross Threads plugin on any SSH remote host.

## Guidelines

1. When the user asks to browse threads or manage SSH hosts, invoke `open_threads_panel`.
2. When recalling a prior conversation (local or on a remote SSH host), call `search_threads` or `list_threads`, then `read_thread` on the relevant thread ID(s).
3. When a conversation returned by `read_thread` or attached from the sidebar contains file links (e.g. `file:///...`, `<E:/...>`, `/home/.../report.md:16`, PDFs, images, artifacts, or remote SSH paths), call `read_linked_file` (passing the same `host` or `threadId`) to inspect them directly instead of failing on workspace or SSH boundaries.
4. When a conversation links to another conversation (`conversation://<id>` or `::created-thread{threadId="<id>"}`), follow it directly by calling `read_thread` with the same `host` and target thread ID.
5. When the user wants to add a new remote server or deploy the remote plugin onto an SSH host, use `manage_remote_hosts`.
6. All conversation and linked-file reading is strictly read-only, blocks private key/credential files, and never modifies Antigravity or Codex databases.
