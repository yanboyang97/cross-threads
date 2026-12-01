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
- `read_thread`: Reads clean user/assistant turns from a local or remote thread (`host?`, `source`, `id`, or full `ssh:<hostId>:<source>:<id>`).
- `manage_remote_hosts` *(on local workstation)*: Discovers, adds, removes, syncs, or 1-click deploys/uninstalls the Cross Threads plugin on any SSH remote host.

## Guidelines

1. When the user asks to browse threads or manage SSH hosts, invoke `open_threads_panel`.
2. When recalling a prior conversation (local or on a remote SSH host), call `search_threads` or `list_threads`, then `read_thread` on the relevant thread ID(s).
3. When the user wants to add a new remote server or deploy the remote plugin onto an SSH host, use `manage_remote_hosts`.
4. All conversation reading is strictly read-only and never modifies Antigravity or Codex databases.
