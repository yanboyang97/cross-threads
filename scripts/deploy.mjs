import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const defaultRootDir = path.resolve(__dirname, '..');

function parseTomlBasicString(line, startIdx) {
  let i = startIdx + 1; // skip opening "
  let out = '';
  while (i < line.length) {
    const ch = line[i];
    if (ch === '\\') {
      if (i + 1 >= line.length) throw new Error('Unterminated escape in TOML basic string');
      const next = line[i + 1];
      switch (next) {
        case 'b': out += '\b'; i += 2; break;
        case 't': out += '\t'; i += 2; break;
        case 'n': out += '\n'; i += 2; break;
        case 'f': out += '\f'; i += 2; break;
        case 'r': out += '\r'; i += 2; break;
        case '"': out += '"'; i += 2; break;
        case '\\': out += '\\'; i += 2; break;
        case 'u': {
          const hex = line.slice(i + 2, i + 6);
          if (!/^[0-9A-Fa-f]{4}$/.test(hex)) throw new Error('Invalid \\u escape in TOML string');
          out += String.fromCodePoint(parseInt(hex, 16));
          i += 6;
          break;
        }
        case 'U': {
          const hex = line.slice(i + 2, i + 10);
          if (!/^[0-9A-Fa-f]{8}$/.test(hex)) throw new Error('Invalid \\U escape in TOML string');
          out += String.fromCodePoint(parseInt(hex, 16));
          i += 10;
          break;
        }
        default:
          throw new Error(`Invalid escape \\${next} in TOML basic string`);
      }
      continue;
    }
    if (ch === '"') {
      return { value: out, nextIdx: i + 1 };
    }
    out += ch;
    i++;
  }
  throw new Error('Unterminated TOML basic string');
}

function parseTomlLiteralString(line, startIdx) {
  const endIdx = line.indexOf("'", startIdx + 1);
  if (endIdx < 0) throw new Error('Unterminated TOML literal string');
  return { value: line.slice(startIdx + 1, endIdx), nextIdx: endIdx + 1 };
}

function parseTomlHeaderLine(line) {
  let i = 0;
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i++;
  if (i >= line.length || line[i] !== '[') return null;

  const isArrayTable = line[i + 1] === '[';
  i += isArrayTable ? 2 : 1;

  const segments = [];
  while (true) {
    while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i++;
    if (i >= line.length) throw new Error(`Invalid TOML table header: ${line}`);

    const ch = line[i];
    if (ch === '"') {
      const parsed = parseTomlBasicString(line, i);
      segments.push(parsed.value);
      i = parsed.nextIdx;
    } else if (ch === "'") {
      const parsed = parseTomlLiteralString(line, i);
      segments.push(parsed.value);
      i = parsed.nextIdx;
    } else {
      const rest = line.slice(i);
      const m = rest.match(/^[A-Za-z0-9_-]+/);
      if (!m) throw new Error(`Invalid key in TOML table header: ${line}`);
      segments.push(m[0]);
      i += m[0].length;
    }

    while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i++;
    if (i < line.length && line[i] === '.') {
      i++;
      continue;
    }
    break;
  }

  const closeToken = isArrayTable ? ']]' : ']';
  if (line.slice(i, i + closeToken.length) !== closeToken) {
    throw new Error(`Unclosed TOML table header: ${line}`);
  }
  i += closeToken.length;

  const trailing = line.slice(i).trim();
  if (trailing && !trailing.startsWith('#')) {
    throw new Error(`Unexpected trailing tokens after TOML table header: ${line}`);
  }

  return { segments, isArrayTable };
}

function scanTomlLineState(line, state, lineNo) {
  let i = 0;
  let sawTopLevelEquals = false;

  while (i < line.length) {
    if (state.multilineDelim) {
      const delim = state.multilineDelim;
      if (delim === '"""' && line[i] === '\\') {
        i += 2;
        continue;
      }
      if (line.startsWith(delim, i)) {
        i += 3;
        // TOML allows 1 or 2 quotes of the same type immediately before the closing delimiter
        const q = delim[0];
        let extra = 0;
        while (extra < 2 && i < line.length && line[i] === q) {
          i++;
          extra++;
        }
        state.multilineDelim = null;
        continue;
      }
      i++;
      continue;
    }

    const ch = line[i];
    if (ch === '#') {
      break;
    }
    if (ch === '"' && line.startsWith('"""', i)) {
      state.multilineDelim = '"""';
      i += 3;
      continue;
    }
    if (ch === "'" && line.startsWith("'''", i)) {
      state.multilineDelim = "'''";
      i += 3;
      continue;
    }
    if (ch === '"') {
      const parsed = parseTomlBasicString(line, i);
      i = parsed.nextIdx;
      continue;
    }
    if (ch === "'") {
      const parsed = parseTomlLiteralString(line, i);
      i = parsed.nextIdx;
      continue;
    }
    if (ch === '[') {
      state.bracketDepth++;
    } else if (ch === ']') {
      state.bracketDepth--;
      if (state.bracketDepth < 0) {
        throw new Error(`Unmatched ']' on TOML line ${lineNo}`);
      }
    } else if (ch === '{') {
      state.braceDepth++;
    } else if (ch === '}') {
      state.braceDepth--;
      if (state.braceDepth < 0) {
        throw new Error(`Unmatched '}' on TOML line ${lineNo}`);
      }
    } else if (ch === '=' && state.bracketDepth === 0 && state.braceDepth === 0) {
      sawTopLevelEquals = true;
    }
    i++;
  }

  return { sawTopLevelEquals };
}

export function scanTomlStructure(rawContent) {
  const hasBom = rawContent.startsWith('\uFEFF');
  const body = hasBom ? rawContent.slice(1) : rawContent;
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const lines = body.split(/\r?\n/);
  const state = { multilineDelim: null, bracketDepth: 0, braceDepth: 0 };
  const tables = [];

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const lineNo = idx + 1;
    const atTopLevel = state.multilineDelim === null && state.bracketDepth === 0 && state.braceDepth === 0;

    if (atTopLevel) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) {
        continue;
      }
      if (trimmed.startsWith('[')) {
        const header = parseTomlHeaderLine(line);
        tables.push({
          lineIndex: idx,
          segments: header.segments,
          isArrayTable: header.isArrayTable,
        });
        continue;
      }
      const res = scanTomlLineState(line, state, lineNo);
      if (!res.sawTopLevelEquals) {
        throw new Error(`Invalid TOML statement on line ${lineNo}: ${trimmed}`);
      }
      continue;
    }

    scanTomlLineState(line, state, lineNo);
  }

  if (state.multilineDelim !== null) {
    throw new Error(`Unterminated TOML multiline string (${state.multilineDelim})`);
  }
  if (state.bracketDepth !== 0) {
    throw new Error('Unterminated TOML array ([)');
  }
  if (state.braceDepth !== 0) {
    throw new Error('Unterminated TOML inline table ({)');
  }

  return { hasBom, eol, lines, tables };
}

function tableMatchesTarget(segments, targetSegments, includeSubtables = false) {
  if (!Array.isArray(segments) || !Array.isArray(targetSegments)) return false;
  if (includeSubtables) {
    if (segments.length < targetSegments.length) return false;
  } else if (segments.length !== targetSegments.length) {
    return false;
  }
  for (let i = 0; i < targetSegments.length; i++) {
    if (segments[i] !== targetSegments[i]) return false;
  }
  return true;
}

function tableSignature(t) {
  return `${t.isArrayTable ? '[[' : '['}${t.segments.map((s) => JSON.stringify(s)).join('.')}${t.isArrayTable ? ']]' : ']'}`;
}

export function hasTomlTable(rawContent, targetSegments, { includeSubtables = false } = {}) {
  const { tables } = scanTomlStructure(rawContent);
  return tables.some((t) => tableMatchesTarget(t.segments, targetSegments, includeSubtables));
}

function computeTableSpanEnd(lines, tables, tableIdx) {
  const hasNext = tableIdx + 1 < tables.length;
  let end = hasNext ? tables[tableIdx + 1].lineIndex : lines.length;
  if (!hasNext) return end;

  // Preserve leading comment lines immediately attached to the next table when separated by a blank line
  let cursor = end - 1;
  while (cursor > tables[tableIdx].lineIndex && lines[cursor].trim().startsWith('#')) {
    cursor--;
  }
  if (cursor < end - 1 && lines[cursor].trim() === '') {
    end = cursor + 1;
  }
  return end;
}

function finalizeTomlLines(lines, { hasBom, eol }) {
  // Trim trailing empty lines and collapse excessive blank lines (>2) left around splices
  const trimmed = [...lines];
  while (trimmed.length > 0 && trimmed[trimmed.length - 1].trim() === '') {
    trimmed.pop();
  }
  while (trimmed.length > 0 && trimmed[0].trim() === '') {
    trimmed.shift();
  }
  const text = trimmed.length ? trimmed.join(eol) + eol : '';
  return (hasBom ? '\uFEFF' : '') + text;
}

export function removeTomlTableBlock(rawContent, targetSegments, { includeSubtables = true } = {}) {
  const before = scanTomlStructure(rawContent);
  const matchedIndices = [];
  for (let i = 0; i < before.tables.length; i++) {
    if (tableMatchesTarget(before.tables[i].segments, targetSegments, includeSubtables)) {
      matchedIndices.push(i);
    }
  }
  if (matchedIndices.length === 0) {
    return { changed: false, content: rawContent, removedTables: 0 };
  }

  const removeSet = new Set();
  for (const idx of matchedIndices) {
    const start = before.tables[idx].lineIndex;
    const end = computeTableSpanEnd(before.lines, before.tables, idx);
    for (let ln = start; ln < end; ln++) {
      removeSet.add(ln);
    }
    // Remove one redundant blank line immediately preceding the removed header
    if (start > 0 && before.lines[start - 1].trim() === '') {
      removeSet.add(start - 1);
    }
  }

  const keptLines = before.lines.filter((_, idx) => !removeSet.has(idx));
  const updated = finalizeTomlLines(keptLines, before);

  // Validate post-edit TOML syntax and ensure zero non-target tables were lost or altered
  const after = scanTomlStructure(updated);
  const expectedNonTarget = before.tables
    .filter((t) => !tableMatchesTarget(t.segments, targetSegments, includeSubtables))
    .map(tableSignature);
  const actualNonTarget = after.tables
    .filter((t) => !tableMatchesTarget(t.segments, targetSegments, includeSubtables))
    .map(tableSignature);

  if (
    expectedNonTarget.length !== actualNonTarget.length ||
    expectedNonTarget.some((sig, idx) => sig !== actualNonTarget[idx])
  ) {
    throw new Error('TOML safety check failed: non-target tables changed during removal; aborting write');
  }

  return { changed: true, content: updated, removedTables: matchedIndices.length };
}

function detectConflictingTomlKeyDef(before, targetSegments) {
  if (!Array.isArray(targetSegments) || targetSegments.length < 2) return;
  const tableByLine = new Map();
  for (let i = 0; i < before.tables.length; i++) {
    const start = before.tables[i].lineIndex;
    const end = computeTableSpanEnd(before.lines, before.tables, i);
    for (let ln = start + 1; ln < end; ln++) {
      tableByLine.set(ln, before.tables[i].segments);
    }
  }
  const dottedFull = targetSegments.join('.');
  const parentSegs = targetSegments.slice(0, -1);
  const leaf = targetSegments[targetSegments.length - 1];

  const sameSegs = (a, b) => a.length === b.length && a.every((v, idx) => v === b[idx]);
  for (let ln = 0; ln < before.lines.length; ln++) {
    const stripped = before.lines[ln].trim();
    if (!stripped || stripped.startsWith('#') || stripped.startsWith('[')) continue;
    const eqIdx = stripped.indexOf('=');
    if (eqIdx <= 0) continue;
    const lhs = stripped.slice(0, eqIdx).trim().replace(/[\s"']/g, '');
    const curTable = tableByLine.get(ln) || [];
    if (sameSegs(curTable, parentSegs) && (lhs === leaf || lhs.startsWith(`${leaf}.`))) {
      throw new Error(`TOML already defines ${dottedFull} via inline table or dotted key; aborting to avoid duplicate keys`);
    }
    if (curTable.length === 0 && (lhs === dottedFull || lhs.startsWith(`${dottedFull}.`))) {
      throw new Error(`TOML already defines ${dottedFull} via top-level dotted key; aborting to avoid duplicate keys`);
    }
  }
}

export function upsertTomlTableBlock(rawContent, targetSegments, blockText) {
  const before = scanTomlStructure(rawContent);
  const blockLines = String(blockText || '').trim().split(/\r?\n/);
  // Validate replacement block by itself first
  scanTomlStructure(blockLines.join('\n') + '\n');

  const exactIndices = [];
  for (let i = 0; i < before.tables.length; i++) {
    if (tableMatchesTarget(before.tables[i].segments, targetSegments, false)) {
      exactIndices.push(i);
    }
  }

  let nextLines;
  if (exactIndices.length === 0) {
    detectConflictingTomlKeyDef(before, targetSegments);
    const base = [...before.lines];
    while (base.length > 0 && base[base.length - 1].trim() === '') base.pop();
    nextLines = base.length > 0 ? [...base, '', ...blockLines] : [...blockLines];
  } else {
    const firstIdx = exactIndices[0];
    const removeSet = new Set();
    const firstStart = before.tables[firstIdx].lineIndex;
    for (const idx of exactIndices) {
      const start = before.tables[idx].lineIndex;
      const end = computeTableSpanEnd(before.lines, before.tables, idx);
      for (let ln = start; ln < end; ln++) removeSet.add(ln);
    }
    nextLines = [];
    for (let ln = 0; ln < before.lines.length; ln++) {
      if (ln === firstStart) {
        if (nextLines.length > 0 && nextLines[nextLines.length - 1].trim() !== '') {
          nextLines.push('');
        }
        nextLines.push(...blockLines, '');
      }
      if (!removeSet.has(ln)) {
        nextLines.push(before.lines[ln]);
      }
    }
  }

  const updated = finalizeTomlLines(nextLines, before);
  const after = scanTomlStructure(updated);
  const expectedNonTarget = before.tables
    .filter((t) => !tableMatchesTarget(t.segments, targetSegments, false))
    .map(tableSignature);
  const actualNonTarget = after.tables
    .filter((t) => !tableMatchesTarget(t.segments, targetSegments, false))
    .map(tableSignature);

  if (
    expectedNonTarget.length !== actualNonTarget.length ||
    expectedNonTarget.some((sig, idx) => sig !== actualNonTarget[idx])
  ) {
    throw new Error('TOML safety check failed: non-target tables changed during upsert; aborting write');
  }

  return { changed: updated !== rawContent, content: updated };
}

function readUtf8Strict(filePath) {
  const buf = fs.readFileSync(filePath);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  try {
    return decoder.decode(buf);
  } catch {
    throw new Error(`Refusing to rewrite non-UTF-8 config file: ${filePath}`);
  }
}

export function atomicWriteTextFile(filePath, content) {
  // Preserve symlinked dotfiles (e.g. stow/chezmoi) by resolving symlink target before atomic replace
  let targetPath = filePath;
  try {
    if (fs.lstatSync(filePath).isSymbolicLink()) {
      targetPath = fs.realpathSync(filePath);
    }
  } catch {
    // target does not exist yet
  }
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  let mode;
  try {
    mode = fs.statSync(targetPath).mode & 0o777;
  } catch {
    mode = undefined;
  }
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`
  );
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', ...(mode !== undefined ? { mode } : {}) });
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function resolveDeployPaths(options = {}) {
  const rootDir = options.rootDir || defaultRootDir;
  const home = options.homeDir || os.homedir();
  const targetPluginDir = options.targetPluginDir || path.join(home, '.gemini', 'config', 'plugins', 'cross-threads');
  const codexDir = options.codexDir || process.env.CODEX_HOME || path.join(home, '.codex');
  const codexConfigPath = path.join(codexDir, 'config.toml');
  const codexSkillDir = path.join(codexDir, 'skills', 'cross-threads');
  return { rootDir, home, targetPluginDir, codexDir, codexConfigPath, codexSkillDir };
}

function copyRecursive(src, dst) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const ent of fs.readdirSync(src)) {
      copyRecursive(path.join(src, ent), path.join(dst, ent));
    }
  } else {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}

export function installServerArtifacts(options = {}) {
  const { rootDir, targetPluginDir } = resolveDeployPaths(options);
  const srcServer = path.join(rootDir, 'dist', 'server.mjs');
  const srcHtml = path.join(rootDir, 'dist', 'app.html');
  if (!fs.existsSync(srcServer) || !fs.existsSync(srcHtml)) {
    throw new Error('Missing build artifacts in dist/. Run "npm run build" first.');
  }

  const targetDistDir = path.join(targetPluginDir, 'dist');
  copyRecursive(path.join(rootDir, 'dist'), targetDistDir);

  const serverScript = path.join(targetDistDir, 'server.mjs');
  const appHtml = path.join(targetDistDir, 'app.html');
  if (!fs.existsSync(serverScript) || fs.statSync(serverScript).size === 0) {
    throw new Error(`Failed to install MCP server script at: ${serverScript}`);
  }
  if (!fs.existsSync(appHtml) || fs.statSync(appHtml).size === 0) {
    throw new Error(`Failed to install MCP app bundle at: ${appHtml}`);
  }

  if (options.verify !== false) {
    const smokeEnv = options.homeDir
      ? {
          ...process.env,
          HOME: options.homeDir,
          USERPROFILE: options.homeDir,
          CODEX_HOME: options.codexDir || path.join(options.homeDir, '.codex'),
        }
      : process.env;
    const out = execFileSync(process.execPath, [serverScript, '--smoke-test', '--local-only'], {
      encoding: 'utf8',
      timeout: 15000,
      env: smokeEnv,
    });
    const lastLine = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .pop();
    let parsed;
    try {
      parsed = lastLine ? JSON.parse(lastLine) : null;
    } catch {
      parsed = null;
    }
    if (!parsed?.ok) {
      throw new Error(`Installed MCP server smoke test failed: ${out.trim() || 'empty output'}`);
    }
  }

  return { serverScript, appHtml, targetDistDir };
}

export function deployAgyPlugin(options = {}) {
  const { rootDir, targetPluginDir } = resolveDeployPaths(options);
  installServerArtifacts({ ...options, rootDir, targetPluginDir });

  fs.mkdirSync(targetPluginDir, { recursive: true });
  copyRecursive(path.join(rootDir, 'plugin'), targetPluginDir);

  // Stamp the active Node executable path into the local deployed mcp_config.json
  // so GUI hosts work reliably even when nvm/custom PATH is not inherited.
  const deployedMcpCfgPath = path.join(targetPluginDir, 'mcp_config.json');
  const mcpCfg = JSON.parse(fs.readFileSync(deployedMcpCfgPath, 'utf8'));
  if (mcpCfg?.mcpServers?.cross_threads) {
    mcpCfg.mcpServers.cross_threads.command = process.execPath;
  }
  fs.writeFileSync(deployedMcpCfgPath, JSON.stringify(mcpCfg, null, 2) + '\n', 'utf8');

  // Validate JSON manifests
  JSON.parse(fs.readFileSync(path.join(targetPluginDir, 'plugin.json'), 'utf8'));
  JSON.parse(fs.readFileSync(deployedMcpCfgPath, 'utf8'));
  console.log('[OK] Deployed Antigravity plugin to:', targetPluginDir);
}

export function deployCodexConfig(options = {}) {
  const { rootDir, targetPluginDir, codexDir, codexConfigPath, codexSkillDir } = resolveDeployPaths(options);
  if (!fs.existsSync(codexDir)) {
    console.log('[SKIP] Codex directory not found:', codexDir);
    return;
  }

  // 1. Install and verify the MCP server bundle BEFORE writing Codex config
  const { serverScript } = installServerArtifacts({ ...options, rootDir, targetPluginDir });
  console.log('[OK] Installed and verified MCP server at:', serverScript);

  // 2. Install matching read-only skill for Codex Desktop
  fs.mkdirSync(codexSkillDir, { recursive: true });
  fs.copyFileSync(
    path.join(rootDir, 'plugin', 'skills', 'cross-threads', 'SKILL.md'),
    path.join(codexSkillDir, 'SKILL.md')
  );
  console.log('[OK] Installed Codex skill to:', path.join(codexSkillDir, 'SKILL.md'));

  // 3. Register / update [mcp_servers.cross_threads] in ~/.codex/config.toml (idempotent upsert)
  if (!fs.existsSync(codexConfigPath)) {
    console.log('[SKIP] Codex config.toml not found:', codexConfigPath);
    return;
  }

  const existing = readUtf8Strict(codexConfigPath);
  const hadExisting = hasTomlTable(existing, ['mcp_servers', 'cross_threads']);

  const nodeExe = process.execPath;
  const argsList = options.noAppTools ? [serverScript, '--no-app-tools'] : [serverScript];
  const block = [
    '[mcp_servers.cross_threads]',
    `command = ${JSON.stringify(nodeExe)}`,
    `args = [${argsList.map((a) => JSON.stringify(a)).join(', ')}]`,
    'startup_timeout_sec = 30',
  ].join('\n');

  const { changed, content: nextConfig } = upsertTomlTableBlock(existing, ['mcp_servers', 'cross_threads'], block);
  if (!changed) {
    console.log('[OK] [mcp_servers.cross_threads] already up to date in:', codexConfigPath);
    return;
  }

  const backupPath = `${codexConfigPath}.bak.cross-threads`;
  atomicWriteTextFile(backupPath, existing);
  console.log('[OK] Backed up Codex config to:', backupPath);

  atomicWriteTextFile(codexConfigPath, nextConfig);
  console.log(
    hadExisting ? '[OK] Updated [mcp_servers.cross_threads] in:' : '[OK] Appended [mcp_servers.cross_threads] to:',
    codexConfigPath
  );
}

export function uninstallLocal(options = {}) {
  const { targetPluginDir, codexConfigPath, codexSkillDir } = resolveDeployPaths(options);
  // Update config.toml FIRST so if TOML parsing aborts we do not leave Codex pointing at a deleted server.mjs
  if (fs.existsSync(codexConfigPath)) {
    const existing = readUtf8Strict(codexConfigPath);
    const res = removeTomlTableBlock(existing, ['mcp_servers', 'cross_threads'], { includeSubtables: true });
    if (res.changed) {
      const backupPath = `${codexConfigPath}.bak.cross-threads`;
      atomicWriteTextFile(backupPath, existing);
      atomicWriteTextFile(codexConfigPath, res.content);
      console.log('[OK] Removed [mcp_servers.cross_threads] from:', codexConfigPath);
    }
  }
  if (fs.existsSync(targetPluginDir)) {
    fs.rmSync(targetPluginDir, { recursive: true, force: true });
    console.log('[OK] Removed Antigravity plugin:', targetPluginDir);
  }
  if (fs.existsSync(codexSkillDir)) {
    fs.rmSync(codexSkillDir, { recursive: true, force: true });
    console.log('[OK] Removed Codex skill:', codexSkillDir);
  }
}

export function runDeploy(mode = '--all', options = {}) {
  if (mode === '--agy-only') {
    deployAgyPlugin(options);
  } else if (mode === '--codex-only') {
    deployCodexConfig(options);
  } else if (mode === '--uninstall') {
    uninstallLocal(options);
  } else if (mode === '--all') {
    deployAgyPlugin(options);
    deployCodexConfig({ ...options, verify: false });
  } else {
    throw new Error(`Unknown deploy mode: ${mode}. Expected one of: --all, --agy-only, --codex-only, --uninstall`);
  }
}

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  safeRealpath(process.argv[1]).toLowerCase() === safeRealpath(__filename).toLowerCase();

if (isDirectRun) {
  runDeploy(process.argv[2] || '--all');
}
