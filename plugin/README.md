# Cross Threads (Antigravity 2.0 + Codex Desktop · Local & SSH Remote)

纯只读、零数据库侵入的跨工具 & 跨主机对话统一侧边栏与引用插件。

## 核心能力
- **双端项目自动聚合**：自动合并同一目录（本地 Windows 或远端 Linux）下的 Antigravity 2.0 与 Codex Desktop 对话，呈现为 AGY 风格的可折叠树状侧边栏。
- **可拓展 SSH 远端主机管理（方案 A + B）**：
  - 自动从 `~/.ssh/config`、Antigravity 与 Codex 发现 SSH 主机，并按物理主机（`user@hostname:port`）智能去重（自动合并如 `gpu-server` 与 `gpu-server_agy` 等同机别名）；
  - 点击面板右上角 **🌐** 随时启用/移除 `~/.ssh/config` 主机、切换连接别名或手动添加新主机；
  - 支持对任意已接入主机 **「一键部署远端插件」**（同步安装至远端 `~/.gemini/config/plugins/cross-threads/` 与 `~/.codex/config.toml`，并启用 `--local-only` 零延迟读取本机数据，兼容 Node 18+/20/24 与 Python 3.6+）。
- **干净排版、离线公式与跨端引用**：自动清洗系统/审批/过程噪音，以原生 Markdown + 离线 KaTeX 渲染行内与块级数学公式（`$...$`、`$$...$$`、`\(...\)`、`\[...\]`，内嵌 WOFF2 字体，零外网依赖），支持在 AGY 辅助栏一键挂载上下文（或一键复制单行 MCP 引用指令用于 Codex）。
- **全类型可点击链接与 Agent 追踪访问**：支持点击与内建预览本机及 SSH 远端的 `file:///`、Codex 尖括号/裸路径（含 `:行号` 与 `#L` 高亮定位）、PDF（文本提取/页面渲染）、图片、目录、`conversation://` / `::created-thread` 关联对话跳转与外部 `http(s)` 网页；同时通过只读 `read_linked_file` 工具与附带链接索引，让 Agent 也能顺着对话链接跨目录、跨主机直接读取文件与关联对话。
