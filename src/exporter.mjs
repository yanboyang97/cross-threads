import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { extractThreadLinks, localPathToFileUri } from './links.mjs';
import { getHomeDir, isPathInside, normalizeFsPath } from './paths.mjs';
import { escapeHtml, renderMarkdown } from './ui/markdown.js';

const FORMAT_META = {
  markdown: { canonical: 'markdown', ext: '.md', mimeType: 'text/markdown' },
  md: { canonical: 'markdown', ext: '.md', mimeType: 'text/markdown' },
  html: { canonical: 'html', ext: '.html', mimeType: 'text/html' },
  htm: { canonical: 'html', ext: '.html', mimeType: 'text/html' },
  pdf: { canonical: 'pdf', ext: '.pdf', mimeType: 'application/pdf' },
};

const BLOCKED_EXPORT_SEGMENTS = new Set([
  '.ssh',
  '.gnupg',
  '.aws',
  '.kube',
  '.git',
  '.gemini',
  '.codex',
  '.claude',
  '.agents',
  '.cursor',
]);

const BLOCKED_EXPORT_FILENAMES = new Set([
  'agents.md',
  'gemini.md',
  'claude.md',
  'skill.md',
  'copilot-instructions.md',
  '.cursorrules',
  'cursorrules.md',
]);

const RESERVED_WIN_NAMES = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]);

let cachedOfflineKatexCss = null;

export function normalizeExportFormat(raw) {
  const key = String(raw || '').trim().toLowerCase();
  const meta = FORMAT_META[key];
  if (!meta) {
    throw new Error(`不支持的导出格式: ${raw}（仅支持 markdown、html、pdf）`);
  }
  return meta;
}

function formatDateTime(ms) {
  if (!ms || !Number.isFinite(Number(ms))) return '未知时间';
  const d = new Date(Number(ms));
  if (Number.isNaN(d.getTime())) return '未知时间';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatDateStamp(ms = Date.now()) {
  const d = new Date(Number(ms) || Date.now());
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function sanitizeExportFilename(raw, fallback = 'conversation') {
  let s = String(raw || '')
    .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[.\-\s]+|[.\-\s]+$/g, '');
  if (!s) s = fallback;
  const chars = Array.from(s);
  if (chars.length > 64) {
    s = chars.slice(0, 64).join('').replace(/[.\-\s]+$/g, '') || fallback;
  }
  if (RESERVED_WIN_NAMES.has(s.toLowerCase())) {
    s = `${s}-export`;
  }
  return s;
}

export function getDefaultExportDir(options = {}) {
  if (options.exportDir) {
    return path.resolve(expandLeadingTilde(options.exportDir, options.homeDir || ''));
  }
  const home = options.homeDir || getHomeDir();
  const downloads = path.join(home, 'Downloads');
  if (fs.existsSync(downloads)) {
    try {
      if (fs.statSync(downloads).isDirectory()) {
        return path.join(downloads, 'cross-threads-exports');
      }
    } catch {
      // fall through
    }
  }
  return path.join(home, 'cross-threads-exports');
}

function realpathNative(p) {
  if (process.platform === 'win32' && typeof fs.realpathSync.native === 'function') {
    return fs.realpathSync.native(p);
  }
  return fs.realpathSync(p);
}

function resolveRealAncestorPath(targetPath) {
  const resolved = path.resolve(targetPath);
  const tail = [];
  let cur = resolved;
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  try {
    const realBase = realpathNative(cur);
    return tail.length ? path.join(realBase, ...tail) : realBase;
  } catch {
    return resolved;
  }
}

function assertPathNotSensitiveDir(resolved, realResolved) {
  for (const checkPath of [resolved, realResolved]) {
    const segments = checkPath.split(/[\\/]+/).filter(Boolean).map((s) => s.toLowerCase());
    for (const seg of segments) {
      if (BLOCKED_EXPORT_SEGMENTS.has(seg)) {
        throw new Error(`出于安全策略，禁止导出到敏感目录: ${resolved}`);
      }
    }

    const normSlash = checkPath.replace(/\\/g, '/').toLowerCase();
    if (
      /^\/(etc|usr|bin|sbin|boot|dev|proc|sys)(\/|$)/.test(normSlash) ||
      /^[a-z]:\/windows(\/|$)/.test(normSlash)
    ) {
      throw new Error(`出于安全策略，禁止导出到系统目录: ${resolved}`);
    }
  }
}

export function assertSafeExportDir(dirPath, { homeDir = '' } = {}) {
  const raw = String(dirPath || '').trim();
  if (!raw || raw.includes('\u0000')) {
    throw new Error('无效的导出目录路径');
  }
  const expanded = expandLeadingTilde(raw, homeDir);
  const resolved = path.resolve(expanded);
  const realResolved = resolveRealAncestorPath(resolved);
  assertPathNotSensitiveDir(resolved, realResolved);

  if (fs.existsSync(resolved)) {
    try {
      if (!fs.statSync(resolved).isDirectory()) {
        throw new Error(`导出目录路径已存在且不是文件夹: ${resolved}`);
      }
    } catch (err) {
      if (String(err?.message || '').includes('不是文件夹')) throw err;
    }
  }

  return normalizeFsPath(resolved);
}

export function assertSafeExportPath(filePath, formatMeta, { confineToDir = '' } = {}) {
  const raw = String(filePath || '').trim();
  if (!raw || raw.includes('\u0000')) {
    throw new Error('无效的导出路径');
  }
  const resolved = path.resolve(raw);

  // Refuse overwriting or following an existing symlink at the destination path
  try {
    const lst = fs.lstatSync(resolved);
    if (lst.isSymbolicLink()) {
      throw new Error(`出于安全策略，禁止导出到符号链接目标: ${resolved}`);
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      if (String(err?.message || '').includes('符号链接')) throw err;
    }
  }

  const realResolved = resolveRealAncestorPath(resolved);

  for (const checkPath of [resolved, realResolved]) {
    const ext = path.extname(checkPath).toLowerCase();
    if (ext !== formatMeta.ext) {
      throw new Error(`导出文件扩展名必须为 ${formatMeta.ext}，收到: ${ext || '(无)'}`);
    }
    const baseLower = path.basename(checkPath).toLowerCase();
    if (baseLower.startsWith('.env') || baseLower.startsWith('id_') || BLOCKED_EXPORT_FILENAMES.has(baseLower)) {
      throw new Error(`出于安全策略，禁止导出到敏感文件名: ${resolved}`);
    }
  }
  assertPathNotSensitiveDir(resolved, realResolved);

  if (confineToDir) {
    const resolvedConfine = path.resolve(confineToDir);
    const realConfine = resolveRealAncestorPath(resolvedConfine);
    if (!isPathInside(resolved, resolvedConfine) || !isPathInside(realResolved, realConfine)) {
      throw new Error(`出于安全策略，模型调用导出时目标路径必须位于导出目录 (${resolvedConfine}) 内部: ${resolved}`);
    }
  }

  return resolved;
}

function expandLeadingTilde(p, homeDir = '') {
  const s = String(p || '').trim();
  if (!s.startsWith('~')) return s;
  const home = homeDir || getHomeDir();
  if (s === '~') return home;
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return path.join(home, s.slice(2));
  }
  return s;
}

export function resolveExportOutputPath({
  format,
  thread = {},
  outputPath = '',
  exportDir = '',
  homeDir = '',
  overwrite = false,
  confineToDir = '',
  nowMs = Date.now(),
}) {
  const formatMeta = normalizeExportFormat(format);
  const srcPrefix = thread.source === 'codex' ? 'Codex' : 'AGY';
  const titleSlug = sanitizeExportFilename(thread.title || thread.id || 'thread', 'thread');
  const defaultFilename = `${formatDateStamp(thread.updatedAt || nowMs)}_${srcPrefix}_${titleSlug}${formatMeta.ext}`;
  const baseDir = getDefaultExportDir({ exportDir, homeDir });

  let candidate = '';
  const trimmedOut = expandLeadingTilde(outputPath, homeDir);

  if (trimmedOut) {
    // Resolve relative paths against the export directory rather than an arbitrary server process.cwd()
    const resolvedInput = path.isAbsolute(trimmedOut)
      ? path.resolve(trimmedOut)
      : path.resolve(baseDir, trimmedOut);
    const looksLikeDir =
      /[\\/]$/.test(trimmedOut) ||
      (fs.existsSync(resolvedInput) && (() => {
        try { return fs.statSync(resolvedInput).isDirectory(); } catch { return false; }
      })());

    if (looksLikeDir) {
      candidate = path.join(resolvedInput, defaultFilename);
    } else {
      const ext = path.extname(resolvedInput).toLowerCase();
      if (!ext) {
        candidate = `${resolvedInput}${formatMeta.ext}`;
      } else {
        candidate = resolvedInput;
      }
    }
  } else {
    candidate = path.join(baseDir, defaultFilename);
  }

  let safePath = assertSafeExportPath(candidate, formatMeta, { confineToDir });

  if (!overwrite && fs.existsSync(safePath)) {
    const dir = path.dirname(safePath);
    const stem = path.basename(safePath, formatMeta.ext);
    let foundUnique = false;
    let idx = 2;
    while (idx < 1000) {
      const next = path.join(dir, `${stem}-${idx}${formatMeta.ext}`);
      if (!fs.existsSync(next)) {
        safePath = next;
        foundUnique = true;
        break;
      }
      idx++;
    }
    if (!foundUnique) {
      safePath = path.join(dir, `${stem}-${Date.now()}-${Math.floor(Math.random() * 10000)}${formatMeta.ext}`);
    }
  }

  return {
    outputPath: safePath,
    filename: path.basename(safePath),
    formatMeta,
  };
}

/**
 * Extract the offline WOFF2 KaTeX stylesheet embedded in dist/app.html (zero duplicate bundle bloat),
 * with dev fallback to node_modules/katex/dist/katex.min.css.
 */
export function extractOfflineKatexCss({ appHtml = '', searchRoots = [] } = {}) {
  if (appHtml) {
    const tagged = appHtml.match(/<style\s+id=["']katex-offline-css["'][^>]*>([\s\S]*?)<\/style>/i);
    if (tagged && tagged[1] && tagged[1].includes('.katex')) {
      return tagged[1].replace(/<\\\/style>/gi, '</style>');
    }
    const firstStyle = appHtml.match(/<style>([\s\S]*?)<\/style>/i);
    if (firstStyle && firstStyle[1] && firstStyle[1].includes('.katex')) {
      return firstStyle[1].replace(/<\\\/style>/gi, '</style>');
    }
  }

  if (cachedOfflineKatexCss !== null) return cachedOfflineKatexCss;

  const candidates = [];
  for (const root of searchRoots) {
    if (!root) continue;
    candidates.push(path.join(root, 'dist', 'app.html'));
    candidates.push(path.join(root, 'app.html'));
    candidates.push(path.join(root, 'node_modules', 'katex', 'dist', 'katex.min.css'));
  }

  for (const cand of candidates) {
    try {
      if (!fs.existsSync(cand)) continue;
      const raw = fs.readFileSync(cand, 'utf8');
      if (cand.endsWith('.html')) {
        const css = extractOfflineKatexCss({ appHtml: raw });
        if (css) {
          cachedOfflineKatexCss = css;
          return css;
        }
      } else if (raw.includes('.katex')) {
        cachedOfflineKatexCss = raw;
        return raw;
      }
    } catch {
      // try next
    }
  }

  return '';
}

function formatToolsSummary(toolsUsed) {
  if (!Array.isArray(toolsUsed) || toolsUsed.length === 0) return '';
  return toolsUsed.map((x) => `${x.name}×${x.count || 1}`).join(', ');
}

/**
 * Format a conversation thread into clean, Obsidian/GitHub-friendly Markdown.
 */
export function formatThreadMarkdown(thread, turns, options = {}) {
  const sourceLabel = thread.source === 'agy' ? 'Antigravity (AGY)' : 'Codex Desktop';
  const hostSuffix = thread.hostId && thread.hostId !== 'local' ? ` @ ${thread.hostLabel || thread.hostId}` : '';
  const totalTurns = options.totalTurns ?? turns.length;
  const exportedAt = formatDateTime(options.exportedAt || Date.now());
  const updatedAt = formatDateTime(thread.updatedAt);
  const links = options.links || extractThreadLinks(turns, thread);
  const uid = thread.uid || `${thread.source}:${thread.id}`;

  const lines = [
    `# ${thread.title || uid}`,
    '',
    `- **来源**: ${sourceLabel}${hostSuffix}`,
    `- **项目**: ${thread.projectName || '未归属项目'}${thread.projectPath ? ` (\`${thread.projectPath}\`)` : ''}`,
    `- **会话 ID**: \`${uid}\``,
    `- **更新时间**: ${updatedAt}`,
    `- **导出时间**: ${exportedAt}`,
    `- **消息范围**: ${turns.length < totalTurns ? `已选 ${turns.length} 条（共 ${totalTurns} 条）` : `共 ${turns.length} 条消息`}${options.includeCommentary ? ' · 含过程说明' : ''}`,
    '',
    '---',
    '',
  ];

  if (turns.length === 0) {
    if (options.memorySummary || thread.memorySummary) {
      lines.push('## 摘要', '', options.memorySummary || thread.memorySummary, '');
    } else {
      lines.push('*该对话暂无可导出的纯文本消息。*', '');
    }
  } else {
    for (let i = 0; i < turns.length; i++) {
      const turn = turns[i];
      const num = Number.isInteger(turn.index) ? turn.index + 1 : i + 1;
      const who =
        turn.role === 'user'
          ? '用户'
          : `${thread.source === 'agy' ? 'Antigravity' : 'Codex'}${turn.phase === 'commentary' ? ' (过程说明)' : turn.phase === 'plan' ? ' (计划)' : ''}`;
      const tsStr = turn.timestamp ? ` · ${formatDateTime(turn.timestamp)}` : '';
      lines.push(`## #${num} ${who}${tsStr}`);

      const toolNote = formatToolsSummary(turn.toolsUsed);
      if (toolNote) {
        lines.push('', `> 调用工具: ${toolNote}`);
      }

      lines.push('', (turn.text || '').trim(), '');
      if (i < turns.length - 1) {
        lines.push('---', '');
      }
    }
  }

  const fileLinks = links?.files || [];
  const threadLinks = links?.threads || [];
  const webLinks = links?.urls || [];
  if (fileLinks.length || threadLinks.length || webLinks.length) {
    lines.push('---', '', '## 附带链接索引', '');
    if (fileLinks.length) {
      lines.push('### 文件 / 目录', '');
      for (const f of fileLinks) {
        const anchor = f.startLine
          ? ` (L${f.startLine}${f.endLine && f.endLine !== f.startLine ? `-L${f.endLine}` : ''})`
          : '';
        lines.push(`- **${f.label || f.basename}**: \`${f.path}\`${anchor}`);
      }
      lines.push('');
    }
    if (threadLinks.length) {
      lines.push('### 关联对话', '');
      for (const tl of threadLinks) {
        lines.push(`- [${tl.source === 'codex' ? 'Codex' : 'AGY'}] ${tl.label || tl.threadId} (\`${tl.source}:${tl.threadId}\`)`);
      }
      lines.push('');
    }
    if (webLinks.length) {
      lines.push('### 外部网页', '');
      for (const u of webLinks) {
        const label = u.label && u.label !== u.url ? u.label : u.url;
        lines.push(`- [${label}](${u.url})`);
      }
      lines.push('');
    }
  }

  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

const EXPORT_HTML_CSS = `
:root {
  --bg-page: #f8f9fb;
  --bg-card: #ffffff;
  --bg-user: #f1f5f9;
  --bg-code: #f5f7fa;
  --bg-code-head: #eef1f6;
  --fg-1: #141821;
  --fg-2: #475569;
  --fg-3: #64748b;
  --bd-1: #e2e8f0;
  --bd-2: #eef2f6;
  --accent: #2563eb;
  --accent-soft: rgba(37, 99, 235, 0.1);
  --agy: #2563eb;
  --agy-soft: rgba(37, 99, 235, 0.12);
  --codex: #059669;
  --codex-soft: rgba(5, 150, 105, 0.12);
  --font: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Noto Sans CJK SC", sans-serif;
  --mono: ui-monospace, SFMono-Regular, "Cascadia Code", "JetBrains Mono", Consolas, monospace;
}

@media (prefers-color-scheme: dark) {
  :root {
    --bg-page: #0f1218;
    --bg-card: #161a23;
    --bg-user: #1e2431;
    --bg-code: #121620;
    --bg-code-head: #1b2130;
    --fg-1: #edf1f7;
    --fg-2: #b2bccd;
    --fg-3: #838fa4;
    --bd-1: #2a3242;
    --bd-2: #212836;
    --accent: #60a5fa;
    --accent-soft: rgba(96, 165, 250, 0.15);
    --agy: #60a5fa;
    --agy-soft: rgba(96, 165, 250, 0.16);
    --codex: #34d399;
    --codex-soft: rgba(52, 211, 153, 0.16);
  }
}

* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: var(--bg-page);
  color: var(--fg-1);
  font-family: var(--font);
  font-size: 14px;
  line-height: 1.68;
  -webkit-font-smoothing: antialiased;
}

.doc-wrap {
  max-width: 860px;
  margin: 28px auto 48px;
  padding: 0 20px;
}

.doc-header {
  background: var(--bg-card);
  border: 1px solid var(--bd-1);
  border-radius: 14px;
  padding: 20px 24px;
  margin-bottom: 22px;
}

.doc-badges {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
}

.badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 10px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
}
.badge-agy { background: var(--agy-soft); color: var(--agy); }
.badge-codex { background: var(--codex-soft); color: var(--codex); }
.badge-neutral { background: var(--bg-user); color: var(--fg-2); font-weight: 500; }

.doc-title {
  margin: 0 0 12px;
  font-size: 22px;
  font-weight: 700;
  line-height: 1.35;
  color: var(--fg-1);
  word-break: break-word;
}

.doc-meta-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 6px 16px;
  font-size: 12px;
  color: var(--fg-2);
}
.doc-meta-item code {
  font-family: var(--mono);
  font-size: 11.5px;
  background: var(--bg-user);
  padding: 1px 5px;
  border-radius: 4px;
  word-break: break-all;
}

.turns-list {
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.turn-card {
  background: var(--bg-card);
  border: 1px solid var(--bd-1);
  border-radius: 14px;
  padding: 16px 20px;
}

.turn-card.is-user {
  background: var(--bg-user);
}

.turn-card.is-commentary {
  border-left: 3px solid var(--bd-1);
  opacity: 0.92;
}

.turn-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
  font-size: 12px;
  color: var(--fg-3);
}

.turn-num {
  font-family: var(--mono);
  font-size: 11px;
  background: var(--bg-code-head);
  color: var(--fg-2);
  padding: 1px 6px;
  border-radius: 5px;
}

.turn-role {
  font-weight: 650;
  color: var(--fg-1);
}

.turn-tools {
  margin-top: 10px;
  padding-top: 8px;
  border-top: 1px dashed var(--bd-1);
  font-size: 11.5px;
  color: var(--fg-3);
}

.turn-body {
  color: var(--fg-1);
  word-break: break-word;
}

.md-p { margin: 0 0 10px; }
.md-p:last-child { margin-bottom: 0; }
.md-h { margin: 16px 0 8px; font-weight: 650; line-height: 1.35; color: var(--fg-1); }
.md-h:first-child { margin-top: 0; }
.md-h1 { font-size: 18px; }
.md-h2 { font-size: 16px; }
.md-h3 { font-size: 14.5px; }
.md-h4 { font-size: 13.5px; color: var(--fg-2); }
.md-list { margin: 0 0 10px; padding-left: 22px; }
.md-list:last-child { margin-bottom: 0; }
.md-list li { margin: 4px 0; }
.md-hr { border: none; border-top: 1px solid var(--bd-1); margin: 14px 0; }
.md-quote { margin: 8px 0 10px; padding: 4px 12px; border-left: 3px solid var(--bd-1); color: var(--fg-2); }
.md-code {
  font-family: var(--mono);
  font-size: 0.88em;
  background: var(--bg-code-head);
  padding: 1px 5px;
  border-radius: 4px;
  word-break: break-all;
}
.md-pre-wrap {
  margin: 10px 0 12px;
  border: 1px solid var(--bd-1);
  border-radius: 9px;
  overflow: hidden;
  background: var(--bg-code);
}
.md-pre-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 5px 11px;
  background: var(--bg-code-head);
  border-bottom: 1px solid var(--bd-2);
  font-size: 11px;
  color: var(--fg-3);
}
.md-pre-lang { font-family: var(--mono); text-transform: lowercase; }
.md-pre {
  margin: 0;
  padding: 11px 13px;
  overflow-x: auto;
  font-family: var(--mono);
  font-size: 12px;
  line-height: 1.52;
  color: var(--fg-1);
}
.md-table-wrap { overflow-x: auto; margin: 10px 0 12px; }
.md-table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
.md-table th, .md-table td { border: 1px solid var(--bd-1); padding: 6px 9px; text-align: left; }
.md-table th { background: var(--bg-code-head); font-weight: 600; }

.md-math-block { margin: 10px 0; overflow-x: auto; text-align: center; padding: 2px 0; }
.md-math-inline { display: inline-block; vertical-align: baseline; }

.md-link { color: var(--accent); text-decoration: none; word-break: break-all; }
.md-link:hover { text-decoration: underline; }
.md-ext-arrow { font-size: 10px; opacity: 0.7; margin-left: 2px; }
.md-link-pill, .md-thread-card {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  margin: 1px 2px;
  border-radius: 6px;
  background: var(--bg-code-head);
  border: 1px solid var(--bd-1);
  color: var(--fg-1);
  font-family: inherit;
  font-size: 12px;
  line-height: 1.45;
  vertical-align: baseline;
}
.md-thread-card { display: flex; margin: 8px 0; padding: 8px 12px; width: 100%; text-align: left; }
.md-thread-card-body { display: flex; flex-direction: column; flex: 1; min-width: 0; }
.md-thread-card-kicker { font-size: 10.5px; color: var(--fg-3); }
.md-thread-card-title { font-weight: 600; }
.md-thread-card-go { display: none; }
.md-line-badge {
  font-family: var(--mono);
  font-size: 10px;
  color: var(--fg-3);
  background: var(--bg-card);
  padding: 0 4px;
  border-radius: 4px;
}
.md-anno-badge {
  display: inline-block;
  font-size: 10.5px;
  font-weight: 600;
  color: var(--accent);
  background: var(--accent-soft);
  padding: 0 5px;
  border-radius: 99px;
}

.links-section {
  margin-top: 22px;
  background: var(--bg-card);
  border: 1px solid var(--bd-1);
  border-radius: 14px;
  padding: 16px 20px;
}
.links-section h2 { margin: 0 0 10px; font-size: 15px; }
.links-section ul { margin: 0 0 10px; padding-left: 20px; font-size: 12.5px; }
.links-section li { margin: 4px 0; word-break: break-all; }

.doc-footer {
  margin-top: 20px;
  text-align: center;
  font-size: 11.5px;
  color: var(--fg-3);
}

@page {
  size: A4;
  margin: 15mm 13mm;
}

@media print {
  :root {
    --bg-page: #ffffff;
    --bg-card: #ffffff;
    --bg-user: #f4f6f9;
    --bg-code: #f6f8fa;
    --bg-code-head: #edf0f5;
    --fg-1: #111827;
    --fg-2: #374151;
    --fg-3: #6b7280;
    --bd-1: #d8dee6;
    --bd-2: #e5e7eb;
    --accent: #1d4ed8;
    --agy: #1d4ed8;
    --agy-soft: #e8f0fe;
    --codex: #047857;
    --codex-soft: #e6f6ef;
  }
  html, body {
    background: #ffffff;
    font-size: 12.5px;
    line-height: 1.6;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  .doc-wrap {
    max-width: none;
    margin: 0;
    padding: 0;
  }
  .doc-header, .turn-card, .links-section {
    border-radius: 8px;
    box-shadow: none;
  }
  .doc-header, .turn-head, .md-math-block {
    break-inside: avoid;
    page-break-inside: avoid;
  }
  .md-pre {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    word-break: break-word;
    font-size: 11px;
  }
  .md-table-wrap { overflow: visible; }
  .md-table { table-layout: auto; font-size: 11.5px; }
  .md-table tr { break-inside: avoid; }
}
`;

/**
 * Format a conversation thread into a self-contained, XSS-safe, offline HTML5 document
 * with embedded KaTeX math styles and print-ready A4 PDF CSS.
 */
export function formatThreadHtml(thread, turns, options = {}) {
  const isAgy = thread.source === 'agy';
  const sourceLabel = isAgy ? 'Antigravity (AGY)' : 'Codex Desktop';
  const isRemote = Boolean(thread.hostId && thread.hostId !== 'local');
  const hostLabel = thread.hostLabel || thread.hostId || '';
  const totalTurns = options.totalTurns ?? turns.length;
  const exportedAt = formatDateTime(options.exportedAt || Date.now());
  const updatedAt = formatDateTime(thread.updatedAt);
  const uid = thread.uid || `${thread.source}:${thread.id}`;
  const title = thread.title || uid;
  const links = options.links || extractThreadLinks(turns, thread);
  const katexCss = options.katexCss !== undefined ? options.katexCss : extractOfflineKatexCss(options);

  const mdOptions = {
    projectPath: thread.projectPath || '',
    threadCwd: thread.threadCwd || thread.projectPath || '',
    staticExport: true,
  };

  let turnsHtml = '';
  if (turns.length === 0) {
    const summary = options.memorySummary || thread.memorySummary || '';
    turnsHtml = summary
      ? `<article class="turn-card"><div class="turn-head"><span class="turn-role">摘要</span></div><div class="turn-body">${renderMarkdown(summary, mdOptions)}</div></article>`
      : `<article class="turn-card"><div class="turn-body"><p class="md-p">该对话暂无可导出的纯文本消息。</p></div></article>`;
  } else {
    turnsHtml = turns
      .map((turn, i) => {
        const num = Number.isInteger(turn.index) ? turn.index + 1 : i + 1;
        const isUser = turn.role === 'user';
        const isComm = turn.phase === 'commentary';
        const roleLabel = isUser
          ? '用户'
          : `${isAgy ? 'Antigravity' : 'Codex'}${isComm ? ' · 过程说明' : turn.phase === 'plan' ? ' · 计划' : ''}`;
        const tsHtml = turn.timestamp ? `<span>${escapeHtml(formatDateTime(turn.timestamp))}</span>` : '';
        const toolSummary = formatToolsSummary(turn.toolsUsed);
        const toolsHtml = toolSummary
          ? `<div class="turn-tools">调用工具：${escapeHtml(toolSummary)}</div>`
          : '';
        const cls = `turn-card${isUser ? ' is-user' : ''}${isComm ? ' is-commentary' : ''}`;
        return `<article class="${cls}">
          <div class="turn-head">
            <span class="turn-num">#${num}</span>
            <span class="turn-role">${escapeHtml(roleLabel)}</span>
            ${tsHtml}
          </div>
          <div class="turn-body">${renderMarkdown(turn.text || '', mdOptions)}</div>
          ${toolsHtml}
        </article>`;
      })
      .join('\n');
  }

  let linksHtml = '';
  const fileLinks = links?.files || [];
  const threadLinks = links?.threads || [];
  const webLinks = links?.urls || [];
  if (fileLinks.length || threadLinks.length || webLinks.length) {
    const groups = [];
    if (fileLinks.length) {
      groups.push(
        `<ul>${fileLinks
          .map((f) => {
            const anchor = f.startLine
              ? ` (L${f.startLine}${f.endLine && f.endLine !== f.startLine ? `-L${f.endLine}` : ''})`
              : '';
            return `<li><strong>${escapeHtml(f.label || f.basename)}</strong>: <code class="md-code">${escapeHtml(f.path)}</code>${escapeHtml(anchor)}</li>`;
          })
          .join('')}</ul>`
      );
    }
    if (threadLinks.length) {
      groups.push(
        `<ul>${threadLinks
          .map(
            (tl) =>
              `<li>[${tl.source === 'codex' ? 'Codex' : 'AGY'}] ${escapeHtml(tl.label || tl.threadId)} (<code class="md-code">${escapeHtml(`${tl.source}:${tl.threadId}`)}</code>)</li>`
          )
          .join('')}</ul>`
      );
    }
    if (webLinks.length) {
      groups.push(
        `<ul>${webLinks
          .map((u) => {
            const lbl = u.label && u.label !== u.url ? u.label : u.url;
            return `<li><a class="md-link" href="${escapeHtml(u.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(lbl)}</a></li>`;
          })
          .join('')}</ul>`
      );
    }
    linksHtml = `<section class="links-section"><h2>附带链接索引</h2>${groups.join('\n')}</section>`;
  }

  const scopeText =
    turns.length < totalTurns
      ? `已选 ${turns.length} 条（共 ${totalTurns} 条）`
      : `共 ${turns.length} 条消息`;

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:;" />
  <title>${escapeHtml(title)} — Cross Threads</title>
  ${katexCss ? `<style>${katexCss.replace(/<\/style>/gi, '<\\/style>')}</style>` : ''}
  <style>${EXPORT_HTML_CSS}</style>
</head>
<body>
  <main class="doc-wrap">
    <header class="doc-header">
      <div class="doc-badges">
        <span class="badge ${isAgy ? 'badge-agy' : 'badge-codex'}">${escapeHtml(sourceLabel)}</span>
        ${isRemote ? `<span class="badge badge-neutral">SSH · ${escapeHtml(hostLabel)}</span>` : ''}
        <span class="badge badge-neutral">${escapeHtml(scopeText)}${options.includeCommentary ? ' · 含过程说明' : ''}</span>
      </div>
      <h1 class="doc-title">${escapeHtml(title)}</h1>
      <div class="doc-meta-grid">
        <div class="doc-meta-item"><strong>项目：</strong>${escapeHtml(thread.projectName || '未归属项目')}${thread.projectPath ? ` <code>${escapeHtml(thread.projectPath)}</code>` : ''}</div>
        <div class="doc-meta-item"><strong>会话 ID：</strong><code>${escapeHtml(uid)}</code></div>
        <div class="doc-meta-item"><strong>更新时间：</strong>${escapeHtml(updatedAt)}</div>
        <div class="doc-meta-item"><strong>导出时间：</strong>${escapeHtml(exportedAt)}</div>
      </div>
    </header>
    <section class="turns-list">
      ${turnsHtml}
    </section>
    ${linksHtml}
    <footer class="doc-footer">Exported by Cross Threads · Read-Only Conversation Archive</footer>
  </main>
</body>
</html>
`;
}

function whichBinary(names) {
  const finder = process.platform === 'win32' ? 'where.exe' : 'which';
  for (const name of names) {
    try {
      const out = execFileSync(finder, [name], {
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
      const first = out.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
      if (first && fs.existsSync(first)) return first;
    } catch {
      // try next
    }
  }
  return '';
}

export function findPdfBrowserBinary() {
  const custom = String(process.env.CROSS_THREADS_PDF_BROWSER || '').trim();
  if (custom && fs.existsSync(custom)) return custom;

  const fixedCandidates = [];
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localApp = process.env.LOCALAPPDATA || '';
    fixedCandidates.push(
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      localApp ? path.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')
    );
  } else if (process.platform === 'darwin') {
    fixedCandidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Chromium.app/Contents/MacOS/Chromium'
    );
  } else {
    fixedCandidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/lib64/chromium-browser/chromium-browser',
      '/usr/bin/microsoft-edge',
      '/usr/bin/microsoft-edge-stable'
    );
    const pwCache = path.join(getHomeDir(), '.cache', 'ms-playwright');
    try {
      if (fs.existsSync(pwCache)) {
        const dirs = fs.readdirSync(pwCache).sort().reverse();
        for (const d of dirs) {
          if (d.startsWith('chromium-')) {
            fixedCandidates.push(path.join(pwCache, d, 'chrome-linux', 'chrome'));
          } else if (d.startsWith('chromium_headless_shell-')) {
            fixedCandidates.push(path.join(pwCache, d, 'chrome-linux', 'headless_shell'));
          }
        }
      }
    } catch {
      // ignore
    }
  }

  for (const cand of fixedCandidates) {
    if (cand && fs.existsSync(cand)) return cand;
  }

  const pathNames =
    process.platform === 'win32'
      ? ['chrome.exe', 'msedge.exe']
      : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'brave-browser'];
  return whichBinary(pathNames);
}

function killProcessTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      const k = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      k.on('error', () => {});
      k.unref();
    } catch {}
  } else {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
}

function spawnAsync(bin, args, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(bin, args, {
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      reject(err);
      return;
    }
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killProcessTree(child.pid);
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`PDF 渲染超时 (${Math.round(timeoutMs / 1000)}s)`));
    }, timeoutMs);

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 4000) stderr += chunk;
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stderr });
    });
  });
}

function isValidPdfFile(pdfPath) {
  try {
    if (!fs.existsSync(pdfPath)) return false;
    const st = fs.statSync(pdfPath);
    if (!st.isFile() || st.size < 100) return false;
    const fd = fs.openSync(pdfPath, 'r');
    const head = Buffer.alloc(5);
    fs.readSync(fd, head, 0, 5, 0);
    fs.closeSync(fd);
    return head.toString('ascii') === '%PDF-';
  } catch {
    return false;
  }
}

function writeExportFileAtomic(finalPath, content, { overwrite = false } = {}) {
  const dir = path.dirname(finalPath);
  const tmpPath = path.join(
    dir,
    `.${path.basename(finalPath)}.tmp-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  );
  if (!overwrite) {
    fs.writeFileSync(finalPath, content, { encoding: 'utf8', flag: 'wx' });
    return;
  }
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(tmpPath, finalPath);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  }
}

export async function renderHtmlToPdf(htmlContent, pdfPath, options = {}) {
  const outDir = path.dirname(pdfPath);
  fs.mkdirSync(outDir, { recursive: true });

  // Render into a dedicated temp directory next to the target PDF so:
  //  1. Existing stale PDFs on overwrite:true can never produce false-positive validation,
  //  2. Snap-confined Chromium on Ubuntu can always read temp HTML under $HOME/outDir,
  //  3. Final PDF moves atomically into place only after validation succeeds.
  const tmpDir = fs.mkdtempSync(path.join(outDir, '.cross-threads-pdf-'));
  const tmpHtml = path.join(tmpDir, 'export.html');
  const tmpPdf = path.join(tmpDir, 'output.pdf');
  const commitPdf = () => {
    if (!isValidPdfFile(tmpPdf)) return false;
    fs.renameSync(tmpPdf, pdfPath);
    return true;
  };

  try {
    if (typeof options.pdfRenderer === 'function') {
      const engine = await options.pdfRenderer(htmlContent, tmpPdf);
      if (!commitPdf()) {
        throw new Error('自定义 PDF 渲染器未生成有效 PDF 文件');
      }
      return { engine: engine || 'custom' };
    }

    fs.writeFileSync(tmpHtml, htmlContent, 'utf8');

    const errors = [];
    const browserBin = options.browserBin || findPdfBrowserBinary();
    if (browserBin) {
      const fileUrl = pathToFileURL(tmpHtml).href;
      const baseFlags = [
        '--disable-gpu',
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--disable-extensions',
        '--disable-sync',
        '--disable-component-update',
        '--disable-background-networking',
        '--disable-crash-reporter',
        '--no-first-run',
        '--no-default-browser-check',
        '--no-pdf-header-footer',
        `--print-to-pdf=${tmpPdf}`,
        fileUrl,
      ];

      let lastErr = '';
      const modes = ['--headless=new', '--headless'];
      for (let idx = 0; idx < modes.length; idx++) {
        const headlessFlag = modes[idx];
        const tmpProfile = path.join(tmpDir, `profile-${idx}`);
        try {
          try { fs.rmSync(tmpPdf, { force: true }); } catch {}
          const { code, stderr } = await spawnAsync(
            browserBin,
            [headlessFlag, `--user-data-dir=${tmpProfile}`, ...baseFlags],
            options.timeoutMs || 25000
          );
          if (code === 0 && commitPdf()) {
            return { engine: path.basename(browserBin) };
          }
          lastErr = stderr || `exit ${code}`;
        } catch (err) {
          lastErr = String(err?.message || err);
        }
      }
      errors.push(`无头浏览器导出 PDF 失败 (${path.basename(browserBin)}): ${lastErr.slice(0, 260)}`);
    }

    const home = getHomeDir();
    const weasy =
      whichBinary(['weasyprint']) ||
      [
        path.join(home, '.local', 'bin', 'weasyprint'),
        path.join(home, 'miniconda3', 'bin', 'weasyprint'),
        path.join(home, 'anaconda3', 'bin', 'weasyprint'),
      ].find((p) => fs.existsSync(p)) ||
      '';
    if (weasy) {
      try {
        try { fs.rmSync(tmpPdf, { force: true }); } catch {}
        const { code, stderr } = await spawnAsync(weasy, [tmpHtml, tmpPdf], options.timeoutMs || 25000);
        if (code === 0 && commitPdf()) {
          return { engine: 'weasyprint' };
        }
        errors.push(`weasyprint 导出 PDF 失败: ${(stderr || `exit ${code}`).slice(0, 260)}`);
      } catch (err) {
        errors.push(`weasyprint 导出 PDF 失败: ${String(err?.message || err).slice(0, 260)}`);
      }
    }

    const wk = whichBinary(['wkhtmltopdf']);
    if (wk) {
      try {
        try { fs.rmSync(tmpPdf, { force: true }); } catch {}
        const { code, stderr } = await spawnAsync(wk, ['--encoding', 'utf-8', '--quiet', tmpHtml, tmpPdf], options.timeoutMs || 25000);
        if (code === 0 && commitPdf()) {
          return { engine: 'wkhtmltopdf' };
        }
        errors.push(`wkhtmltopdf 导出 PDF 失败: ${(stderr || `exit ${code}`).slice(0, 260)}`);
      } catch (err) {
        errors.push(`wkhtmltopdf 导出 PDF 失败: ${String(err?.message || err).slice(0, 260)}`);
      }
    }

    if (errors.length) {
      throw new Error(errors.join('；'));
    }

    throw new Error(
      '当前主机未检测到可用的 PDF 渲染引擎（Chrome / Edge / Chromium / weasyprint / wkhtmltopdf）。可改导出独立 HTML，或在本机侧边栏直接导出该远端对话为 PDF。'
    );
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup failure on Windows file-lock lag
    }
  }
}

function spawnCapture(bin, args, { timeoutMs = 120000, env = process.env, windowsHide = true } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
      windowsHide,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      reject(new Error('文件夹选择已超时'));
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (stdout.length < 8192) stdout += chunk;
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 4000) stderr += chunk;
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/**
 * Open a native OS directory picker dialog (Windows / macOS / Linux desktop)
 * and validate the selected folder with `assertSafeExportDir`.
 * Strictly app-only (never exposed to models).
 */
export async function pickExportDirectoryDialog({ initialDir = '', homeDir = '' } = {}) {
  const initCandidate = initialDir ? expandLeadingTilde(initialDir, homeDir) : getDefaultExportDir({ homeDir });
  let existingInit = '';
  try {
    let cur = path.resolve(initCandidate);
    while (cur && !fs.existsSync(cur)) {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    if (cur && fs.existsSync(cur) && fs.statSync(cur).isDirectory()) {
      existingInit = cur;
    }
  } catch {
    existingInit = '';
  }

  const env = { ...process.env, CROSS_THREADS_INIT_DIR: existingInit };

  if (process.platform === 'win32') {
    const psScript = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      'Add-Type -AssemblyName System.Windows.Forms',
      '$owner = New-Object System.Windows.Forms.Form',
      '$owner.TopMost = $true',
      '$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen',
      '$owner.Width = 0; $owner.Height = 0; $owner.ShowInTaskbar = $false',
      '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
      '$dlg.Description = "选择 Cross Threads 导出目录"',
      '$dlg.ShowNewFolderButton = $true',
      'if ($env:CROSS_THREADS_INIT_DIR -and (Test-Path -LiteralPath $env:CROSS_THREADS_INIT_DIR -PathType Container)) { $dlg.SelectedPath = $env:CROSS_THREADS_INIT_DIR }',
      '$res = $dlg.ShowDialog($owner)',
      '$owner.Dispose()',
      'if ($res -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.SelectedPath) { [Console]::Out.Write($dlg.SelectedPath) }',
    ].join('\n');
    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
    const { code, stdout, stderr } = await spawnCapture(
      'powershell.exe',
      ['-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
      { timeoutMs: 120000, env, windowsHide: true }
    );
    const chosen = stdout.trim();
    if (!chosen) {
      if (code !== 0 && stderr.trim()) {
        return { ok: false, cancelled: false, path: '', error: `无法打开目录选择框: ${stderr.trim().slice(0, 160)}` };
      }
      return { ok: true, cancelled: true, path: '' };
    }
    const safeDir = assertSafeExportDir(chosen, { homeDir });
    return { ok: true, cancelled: false, path: safeDir };
  }

  if (process.platform === 'darwin') {
    const script = [
      'set initDir to system attribute "CROSS_THREADS_INIT_DIR"',
      'try',
      '  if initDir is not "" then',
      '    set f to choose folder with prompt "选择 Cross Threads 导出目录" default location (POSIX file initDir)',
      '  else',
      '    set f to choose folder with prompt "选择 Cross Threads 导出目录"',
      '  end if',
      '  return POSIX path of f',
      'on error number -128',
      '  return ""',
      'end try',
    ].join('\n');
    const { stdout } = await spawnCapture('osascript', ['-e', script], { timeoutMs: 120000, env });
    const chosen = stdout.trim();
    if (!chosen) return { ok: true, cancelled: true, path: '' };
    const safeDir = assertSafeExportDir(chosen, { homeDir });
    return { ok: true, cancelled: false, path: safeDir };
  }

  // Linux desktop (only when DISPLAY or WAYLAND_DISPLAY is available)
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    return {
      ok: false,
      unsupported: true,
      cancelled: false,
      path: '',
      error: '当前无图形桌面环境，请在下方输入框直接填写目标目录路径。',
    };
  }

  const zenity = whichBinary(['zenity']);
  if (zenity) {
    const args = ['--file-selection', '--directory', '--title=选择 Cross Threads 导出目录'];
    if (existingInit) args.push(`--filename=${existingInit.endsWith('/') ? existingInit : `${existingInit}/`}`);
    const { code, stdout } = await spawnCapture(zenity, args, { timeoutMs: 120000, env });
    const chosen = stdout.trim();
    if (code !== 0 || !chosen) return { ok: true, cancelled: true, path: '' };
    const safeDir = assertSafeExportDir(chosen, { homeDir });
    return { ok: true, cancelled: false, path: safeDir };
  }

  const kdialog = whichBinary(['kdialog']);
  if (kdialog) {
    const args = ['--getexistingdirectory', existingInit || getHomeDir(), '--title', '选择 Cross Threads 导出目录'];
    const { code, stdout } = await spawnCapture(kdialog, args, { timeoutMs: 120000, env });
    const chosen = stdout.trim();
    if (code !== 0 || !chosen) return { ok: true, cancelled: true, path: '' };
    const safeDir = assertSafeExportDir(chosen, { homeDir });
    return { ok: true, cancelled: false, path: safeDir };
  }

  return {
    ok: false,
    unsupported: true,
    cancelled: false,
    path: '',
    error: '未检测到图形目录选择工具（zenity / kdialog），请在输入框直接填写导出目录路径。',
  };
}

export async function exportThreadDocument({
  thread,
  turns = [],
  memorySummary = '',
  links = null,
  format = 'markdown',
  outputPath = '',
  exportDir = '',
  homeDir = '',
  overwrite = false,
  confineToDir = '',
  includeCommentary = false,
  totalTurns = undefined,
  appHtml = '',
  katexCss = undefined,
  searchRoots = [],
  pdfRenderer = undefined,
  browserBin = undefined,
}) {
  const { outputPath: finalPath, filename, formatMeta } = resolveExportOutputPath({
    format,
    thread,
    outputPath,
    exportDir,
    homeDir,
    overwrite,
    confineToDir,
  });

  fs.mkdirSync(path.dirname(finalPath), { recursive: true });

  const resolvedLinks = links || extractThreadLinks(turns, thread);
  const commonOpts = {
    totalTurns: totalTurns ?? turns.length,
    includeCommentary: Boolean(includeCommentary),
    memorySummary,
    links: resolvedLinks,
  };

  let engine = 'builtin';

  if (formatMeta.canonical === 'markdown') {
    const md = formatThreadMarkdown(thread, turns, commonOpts);
    writeExportFileAtomic(finalPath, md, { overwrite });
  } else if (formatMeta.canonical === 'html') {
    const html = formatThreadHtml(thread, turns, {
      ...commonOpts,
      appHtml,
      katexCss,
      searchRoots,
    });
    writeExportFileAtomic(finalPath, html, { overwrite });
  } else if (formatMeta.canonical === 'pdf') {
    const html = formatThreadHtml(thread, turns, {
      ...commonOpts,
      appHtml,
      katexCss,
      searchRoots,
    });
    const pdfRes = await renderHtmlToPdf(html, finalPath, { pdfRenderer, browserBin });
    engine = pdfRes.engine;
  }

  const size = fs.statSync(finalPath).size;
  const normPath = normalizeFsPath(finalPath);
  return {
    ok: true,
    format: formatMeta.canonical,
    mimeType: formatMeta.mimeType,
    path: normPath,
    fileUri: localPathToFileUri(normPath),
    filename,
    size,
    engine,
    turnCount: turns.length,
    totalTurns: commonOpts.totalTurns,
    threadUid: thread.uid || `${thread.source}:${thread.id}`,
    threadTitle: thread.title || '',
  };
}
