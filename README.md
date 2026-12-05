# Cross Threads

[![CI](https://github.com/yanboyang97/cross-threads/actions/workflows/ci.yml/badge.svg)](https://github.com/yanboyang97/cross-threads/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/yanboyang97/cross-threads)](https://github.com/yanboyang97/cross-threads/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

**A strictly read-only, native MCP App sidebar and cross-reference bridge for [Antigravity 2.0](https://antigravity.google) and Codex Desktop — spanning your local workstation and extensible SSH remote hosts.**

> **中文简介**：专为交替使用 **Antigravity 2.0 (AGY)** 与 **Codex 桌面端** 的开发者打造的**纯只读、非侵入式**跨工具对话侧边栏与互相引用插件。自动按项目目录聚合双端本地与 SSH 远端主机对话，原生嵌入 AGY 辅助侧边栏和 Codex 桌面端 `...` 菜单，不修改任何原生对话数据库。

---

## Why Cross Threads?

When switching between **Antigravity 2.0** and **Codex Desktop** on the same codebase (locally or over SSH), conversation histories live in completely isolated silos. Cross Threads solves this cleanly via the standard **MCP Apps (`ui://`)** protocol:

- **Native Sidebar in Both Apps**: Renders natively inside Antigravity's `aux_pane` / `global` sidebar (`com.google.antigravity/ui`) **and** Codex Desktop's `...` sidebar menu (`openai/ui`) — no external web server or browser tabs required.
- **Unified Project Tree**: Normalizes Windows (`file:///d%3A/...`, `\\?\D:\...`) and Linux POSIX (`/home/...`) paths to merge conversations from both tools under collapsible project folders, with dual-source counts.
- **Clean Human-Readable Transcripts & Offline KaTeX Math**: Strips system/harness XML wrappers, Guardian approval noise, and intermediate tool-call chatter by default (with an optional toggle to inspect intermediate steps), rendered with an XSS-safe Markdown + offline KaTeX math viewer (`$...$`, `$$...$$`, `\(...\)`, `\[...\]` with embedded WOFF2 fonts and zero CDN requests).
- **Clickable Links & Agent Link-Following (Local + SSH)**:
  - Every link in AGY and Codex transcripts is clickable inside the sidebar: `file:///` URIs, Codex angle-bracketed paths (`<E:/dir with spaces/file.pdf>`), bare POSIX/Windows paths with `:line` / `#Lstart-Lend` anchors, `conversation://` & `::created-thread` conversation jumps (with back history), and `http(s)` web links.
  - Built-in read-only **File Preview Modal** displays local and SSH remote text/code (with line-number highlighting), Markdown (with nested clickable links), images, directories, and PDFs (text extraction + page rendering), plus 1-click **Open in AGY Side Pane** (`toggle-aux-pane`), **Reveal / Open Locally**, and **Attach File to Context**.
  - Agents can seamlessly follow links across workspaces and SSH hosts via `read_linked_file`, `read_thread`, and the automatic actionable link index appended to every citation.
- **1-Click Cross-Referencing & Export (Markdown / HTML / PDF)**:
  - Mount full threads, digests, or cherry-picked turns directly into the current model context (`updateModelContext`) in Antigravity.
  - Copy formatted citations or 1-line `read_thread(...)` MCP prompts to seamlessly hand off context into Codex Desktop (or let either model query the other's history automatically via MCP tools).
  - Export any local or SSH remote conversation (full thread or cherry-picked turns, with or without intermediate commentary) to **Markdown (`.md`)**, **self-contained offline HTML (`.html` with embedded WOFF2 KaTeX math and strict CSP)**, or **A4 PDF (`.pdf`)** via the sidebar **导出 ▾** menu or the `export_thread` MCP tool.
  - Choose and persist a custom **Export Directory** directly inside the **导出 ▾** dropdown (native OS folder picker via **浏览…**, 1-click **当前项目** / **默认**, or manual path input with `~/` expansion and sensitive-directory protection).
  - Automatic stale-server version detection banner & **1-click MCP Reload (⚡)** button to hot-reload Antigravity MCP servers (especially helpful for persistent Remote-SSH hubs after updating remote plugins).
- **Extensible SSH Remote Hosts (Scheme A + Scheme B)**:
  - **Scheme A (Local Unified Aggregation)**: Automatically discovers SSH hosts from `~/.ssh/config`, Antigravity, and Codex; deduplicates aliases pointing to the same physical machine (`user@host:port`); syncs remote indexes via a zero-dependency Python 3.6+ stdlib read-only agent piped over SSH; caches metadata locally for instant startup.
  - **Scheme B (Confirmed Remote Native Deployment)**: Deploy or uninstall the self-contained plugin on any enabled Linux SSH host (`~/.gemini/config/plugins/cross-threads/` and `~/.codex/config.toml`) directly from the **🌐 SSH Host Manager** drawer with explicit confirmation and atomic structural TOML editing. Remote instances run with `--local-only` to prevent SSH recursion and support both Node 22.5+ (`node:sqlite`) and Node 18/20 (transparent Python `sqlite3` fallback).

---

## Architecture

```mermaid
flowchart LR
  subgraph Local["Local Workstation (Windows / macOS / Linux)"]
    AGY["Antigravity 2.0<br/>(aux_pane + global)"] <--> MCP["cross-threads MCP App<br/>dist/server.mjs + dist/app.html"]
    Codex["Codex Desktop<br/>(... menu / openai/ui)"] <--> MCP
    MCP -->|Read-Only SQLite + JSONL| LocalDB["~/.gemini & ~/.codex"]
    MCP <--> Cache["Local Metadata Cache<br/>remote-hosts.json"]
  end

  subgraph Remote["Any SSH Remote Host (Linux)"]
    MCP -->|Scheme A: SSH BatchMode + Python 3.6+ stdlib| RemoteDB["Remote ~/.gemini & ~/.codex"]
    MCP -->|Scheme B: 1-Click Deploy --local-only| RemoteMCP["Remote cross-threads<br/>(AGY SSH + Remote Codex)"]
    RemoteMCP -->|Read-Only| RemoteDB
  end
```

---

## Quick Start

### Prerequisites

- **Node.js >= 18** (Node 22.5+ uses built-in `node:sqlite`; Node 18/20 automatically falls back to `python3` stdlib `sqlite3`).
- *(Optional, for SSH remote hosts)* Key-based passwordless SSH (`BatchMode=yes`) and `python3` (>= 3.6) on the remote Linux host.

### Install & Deploy Locally

```bash
git clone https://github.com/yanboyang97/cross-threads.git
cd cross-threads
npm ci
npm run build
npm test
npm run deploy
```

> **Prebuilt Release**: You can also download the prebuilt `cross-threads-vX.Y.Z.zip` / `.tar.gz` from [GitHub Releases](https://github.com/yanboyang97/cross-threads/releases), extract it, and run `node scripts/deploy.mjs --all` directly without installing `node_modules`.

`npm run deploy` performs two safe, idempotent steps:
1. Installs the self-contained plugin into `~/.gemini/config/plugins/cross-threads/` (stamping your active `node` executable path into the local copy of `mcp_config.json`).
2. Installs the companion skill to `~/.codex/skills/cross-threads/SKILL.md` and appends `[mcp_servers.cross_threads]` to `~/.codex/config.toml` (creating a one-time backup at `config.toml.bak.cross-threads`).

After deploying:
- **Antigravity 2.0**: Open the **Cross Threads** icon in the side pane (or refresh MCP servers if already running).
- **Codex Desktop**: Fully quit Codex Desktop, wait 3–5 seconds, and reopen it — **Cross Threads** will appear inside the `...` sidebar menu.

### Uninstall Locally

```bash
npm run uninstall:local
```

---

## Managing SSH Remote Hosts

Click the **🌐** button in the top-right corner of the Cross Threads sidebar to open the **SSH Remote Host Manager**:

1. **Auto-Discovery**: Hosts already used by Antigravity or Codex are auto-discovered and deduplicated by `user@host:port`. Remaining entries from `~/.ssh/config` appear under **Available Hosts** for 1-click onboarding.
2. **Add Any Host**: Add a host from `~/.ssh/config` or type any custom `alias` / `user@host[:port]` target.
3. **Switch Aliases**: If multiple `~/.ssh/config` aliases point to the same machine (e.g. `gpu-server` and `gpu-server_agy`), pick your preferred connection alias from the dropdown.
4. **1-Click Remote Deploy (Scheme B)**: Click **Deploy Remote Plugin** on any host card to upload the self-contained bundle to the server, configure remote AGY & Codex (`--local-only`), and run an automatic `--smoke-test`.

---

## Available MCP Tools

| Tool | Visibility | Description |
| :--- | :--- | :--- |
| `open_threads_panel` | App + Model | Opens the unified Antigravity + Codex sidebar (`ui://cross-threads/app.html`). |
| `list_projects` | Model | Lists unified projects across local and enabled SSH remote hosts. |
| `list_threads` | Model | Lists conversations filtered by `host`, `project`, `source`, or `query`, with `offset` / `limit` pagination. |
| `search_threads` | Model | Searches 100% of titles/summaries plus paged message contents across local and enabled SSH remote hosts, reporting actual scan coverage, failed hosts, `metaOffset`, and per-host `hostScanOffsets`. |
| `read_thread` | Model | Reads clean user/assistant turns (including compressed `.jsonl.zst` Codex rollouts), extracted link indexes, and formatted citations with unified `maxChars` budgeting and `startTurnIndex` / `turnIndices` pagination. |
| `read_linked_file` | Model | Strictly read-only follower for local & enabled SSH remote files, directories, images, and PDFs within per-host allowed roots, with lexical UNC/root pre-checks, realpath symlink & credential protection. |
| `export_thread` | Model | Exports any local or enabled SSH remote conversation (or selected turns) inside the configured export directory without overwriting existing files to Markdown (`.md`), offline HTML (`.html`), or A4 PDF (`.pdf`). |
| `manage_remote_hosts` | Model *(local only)* | Lists configured/discovered SSH hosts or syncs an already-enabled host (host onboarding, removal, deploy, and uninstall require confirmation in the 🌐 sidebar UI). |

---

## Security & Privacy

Cross Threads is designed to be safe for personal and enterprise codebases:

- **Strictly read-only**: Opens all SQLite databases with `{ readOnly: true }` / `?mode=ro` and never mutates Antigravity or Codex state databases.
- **100% local execution**: Runs over stdio MCP with zero cloud sync or telemetry.
- **Hardened SSH**: Validates all SSH targets against option/shell injection, passes `--` before host targets, disables interactive prompts (`BatchMode=yes`), and clears conflicting port forwardings (`ClearAllForwardings=yes`).

See [SECURITY.md](./SECURITY.md) for the complete security model.

---

## Project Structure

```text
cross-threads/
├── plugin/                     # Antigravity plugin manifest, icon, skill & MCP config template
├── scripts/
│   ├── build.mjs               # Bundles browser UI (dist/app.html) and MCP server (dist/server.mjs)
│   └── deploy.mjs              # Cross-platform local installer/uninstaller for AGY & Codex
├── src/
│   ├── agyReader.mjs           # Read-only Antigravity project/thread/transcript indexer
│   ├── codexReader.mjs         # Read-only Codex Desktop project/thread/history/rollout (.jsonl & .jsonl.zst) indexer
│   ├── exporter.mjs            # Safe Markdown, offline HTML (KaTeX) & A4 PDF conversation exporter
│   ├── links.mjs               # Linear-time browser + Node link parser, normalizer & thread link extractor
│   ├── fileReader.mjs          # Safe read-only local file/PDF/image/dir reader & local opener
│   ├── paths.mjs               # Windows + POSIX path & file:/// URI normalizer
│   ├── sqliteCompat.mjs        # Node 22.5+ node:sqlite / Python 3 sqlite3 read-only fallback
│   ├── sshHosts.mjs            # ~/.ssh/config + AGY + Codex host discovery & deduplication
│   ├── sshRemote.mjs           # Hardened SSH runner, remote sync/read/search & Scheme B deployer
│   ├── remoteAgentPy.mjs       # Embedded pure Python 3.6+ stdlib remote read-only agent
│   ├── unifiedIndex.mjs        # Cross-tool project merger & citation formatter
│   ├── server.mjs              # MCP App server entry point
│   └── ui/                     # Zero-framework sidebar UI & XSS-safe Markdown renderer
└── test/                       # Unit, SSH security, and end-to-end stdio MCP integration tests
```

## License

[MIT](./LICENSE)
