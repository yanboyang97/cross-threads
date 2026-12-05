import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveTargetFilePath } from './fileReader.mjs';
import { extractThreadLinks } from './links.mjs';
import { REMOTE_AGENT_PY } from './remoteAgentPy.mjs';
import {
  assertValidSshTarget,
  buildSshEnv,
  loadHostCache,
  loadHostRegistry,
  saveHostCache,
  updateManagedHostStatus,
} from './sshHosts.mjs';
import { budgetThreadTurnsAndCitation } from './unifiedIndex.mjs';

const SSH_BASE_ARGS = [
  '-o', 'BatchMode=yes',
  '-o', 'ClearAllForwardings=yes',
  '-o', 'ConnectTimeout=5',
  '-o', 'StrictHostKeyChecking=accept-new',
  '-o', 'RemoteCommand=none',
  '-o', 'PermitLocalCommand=no',
  '-o', 'ControlMaster=no',
  '-o', 'ControlPath=none',
  '-T',
];

const JSON_SENTINEL = '@@CT_JSON@@';

function parseRemoteJsonOutput(stdout) {
  const raw = String(stdout || '');
  const idx = raw.lastIndexOf(JSON_SENTINEL);
  const candidate = idx >= 0 ? raw.slice(idx + JSON_SENTINEL.length).trim() : raw.trim();
  if (!candidate) {
    throw new Error('远端未返回有效 JSON 输出');
  }
  try {
    return JSON.parse(candidate);
  } catch (err) {
    throw new Error(`远端返回了非预期输出（非 JSON）: ${candidate.slice(0, 160)}`);
  }
}

function buildSshTargetArgs(rawTarget) {
  const safe = assertValidSshTarget(rawTarget);
  // Support custom `user@host:port` targets cleanly via `-p <port> user@host`
  const portMatch = safe.match(/^((?:[^@]+@)?[^:]+):(\d+)$/);
  if (portMatch) {
    return ['-p', portMatch[2], '--', portMatch[1]];
  }
  return ['--', safe];
}

function runSshWithStdin(sshAlias, remoteCommand, stdinText, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let targetArgs;
    try {
      targetArgs = buildSshTargetArgs(sshAlias);
    } catch (err) {
      reject(err);
      return;
    }

    const child = spawn('ssh', [...SSH_BASE_ARGS, ...targetArgs, remoteCommand], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: buildSshEnv(),
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      reject(new Error(`SSH 超时 (${Math.round(timeoutMs / 1000)}s): ${sshAlias}`));
    }, timeoutMs);

    child.stdin.on('error', () => {
      // Ignore EPIPE/EOF if ssh exits before consuming all stdin
    });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });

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
      if (code !== 0) {
        reject(new Error((stderr || stdout || `SSH exit ${code}`).trim()));
      } else {
        resolve({ stdout, stderr });
      }
    });

    try {
      child.stdin.write(stdinText || '');
      child.stdin.end();
    } catch {
      // handled by close/error
    }
  });
}

async function runRemotePy(sshAlias, cmd, argsObj = {}, timeoutMs = 15000) {
  const b64 = Buffer.from(JSON.stringify(argsObj), 'utf8').toString('base64');
  // Keep PEP 263 coding cookie on line 1 (safe even under Python 3.6 LC_ALL=C),
  // pass args via stdin preamble instead of the SSH command line, and frame output with @@CT_JSON@@.
  const scriptWithArgs = `# -*- coding: utf-8 -*-\n_INLINE_ARGS_B64 = ${JSON.stringify(b64)}\n_EMIT_SENTINEL = True\n${REMOTE_AGENT_PY}`;
  const { stdout } = await runSshWithStdin(
    sshAlias,
    `python3 - ${cmd}`,
    scriptWithArgs,
    timeoutMs
  );
  return parseRemoteJsonOutput(stdout);
}

export async function probeRemoteHost(host) {
  const info = await runRemotePy(host.sshAlias, 'probe', {}, 10000);
  return info;
}

function decorateRemoteIndex(host, rawData, syncedAt) {
  const hostId = host.id;
  const hostLabel = host.label || host.sshAlias;
  const projects = (rawData.projects || []).map((p) => ({
    ...p,
    hostId,
    hostLabel,
    key: `ssh:${hostId}:${p.key}`,
    rawProjectKey: p.key,
  }));
  const threads = (rawData.threads || []).map((t) => ({
    ...t,
    hostId,
    hostLabel,
    uid: `ssh:${hostId}:${t.source}:${t.id}`,
    projectKey: `ssh:${hostId}:${t.projectKey}`,
    rawProjectKey: t.projectKey,
  }));
  return {
    hostId,
    hostLabel,
    sshAlias: host.sshAlias,
    syncedAt,
    projects,
    threads,
    stats: rawData.stats || {
      totalProjects: projects.length,
      sharedProjects: 0,
      totalThreads: threads.length,
      agyThreads: threads.filter((x) => x.source === 'agy').length,
      codexThreads: threads.filter((x) => x.source === 'codex').length,
    },
  };
}

function assertHostEnabled(host, action = '访问远端主机') {
  if (!host || !host.sshAlias) {
    throw new Error(`无法${action}：未提供有效的远端主机配置`);
  }
  if (host.enabled !== true) {
    throw new Error(
      `出于安全策略，禁止${action}：远端主机「${host.label || host.sshAlias}」尚未启用，请先在侧边栏「🌐 远端主机管理」中启用。`
    );
  }
}

export async function syncRemoteHost(host, { dataDir = '', includeArchived = false, limit = 500, indexOptions = {} } = {}) {
  assertHostEnabled(host, '同步远端主机');
  try {
    const [rawIndex, probeInfo] = await Promise.all([
      runRemotePy(
        host.sshAlias,
        'index',
        {
          includeArchived,
          limit,
          projectLabelHints: host.projectLabelHints || {},
        },
        20000
      ),
      runRemotePy(host.sshAlias, 'probe', {}, 10000).catch(() => null),
    ]);

    const syncedAt = Date.now();
    const decorated = decorateRemoteIndex(host, rawIndex, syncedAt);

    // Reload registry before committing: if user disabled or removed the host while SSH was in flight,
    // discard the result so we NEVER silently re-enable or re-add a disabled/removed host.
    const statusRes = updateManagedHostStatus(
      dataDir,
      host.id,
      {
        lastSyncedAt: syncedAt,
        lastError: '',
        remotePluginVersion: probeInfo?.remotePluginVersion ?? host.remotePluginVersion ?? '',
        remoteCodexConfigured: probeInfo?.remoteCodexConfigured ?? host.remoteCodexConfigured ?? false,
      },
      { requireEnabled: true, options: indexOptions }
    );
    if (!statusRes.updated) {
      return { ok: false, abortedByStateChange: true, error: '主机在同步期间已被禁用或移除，已忽略本次同步结果', cached: null };
    }

    saveHostCache(dataDir, host.id, decorated);
    return { ok: true, data: decorated, probe: probeInfo };
  } catch (err) {
    const msg = String(err?.message || err).slice(0, 220);
    updateManagedHostStatus(
      dataDir,
      host.id,
      { lastError: msg },
      { requireEnabled: true, options: indexOptions }
    );
    const cached = loadHostCache(dataDir, host.id);
    return { ok: false, error: msg, cached };
  }
}

export async function readRemoteThread(host, params = {}) {
  assertHostEnabled(host, '读取远端对话');
  const hasExplicitTurnIndices = Array.isArray(params.turnIndices) && params.turnIndices.length > 0;
  const includeCommentary =
    params.includeCommentary !== undefined
      ? Boolean(params.includeCommentary)
      : hasExplicitTurnIndices;

  const raw = await runRemotePy(
    host.sshAlias,
    'read',
    {
      source: params.source,
      id: params.id,
      includeCommentary: hasExplicitTurnIndices ? true : includeCommentary,
      projectLabelHints: host.projectLabelHints || {},
    },
    18000
  );

  if (raw?.error) {
    throw new Error(String(raw.error));
  }

  const canonicalTurns = raw.turns || [];
  const visibleTurns = includeCommentary
    ? canonicalTurns
    : canonicalTurns.filter((t) => t.phase !== 'commentary');
  const canonicalTotalTurns = Number(raw.canonicalTotalTurns) || canonicalTurns.length;
  const mode = params.mode || 'full';
  const maxChars = Math.min(Math.max(Number(params.maxChars) || 32000, 1000), 120000);
  const startTurnIndex =
    params.startTurnIndex !== undefined && params.startTurnIndex !== null && params.startTurnIndex !== ''
      ? Math.max(0, Number(params.startTurnIndex) || 0)
      : null;

  let selectedTurns = visibleTurns;
  let totalTurns = visibleTurns.length;
  if (hasExplicitTurnIndices) {
    const set = new Set(params.turnIndices.map((n) => Number(n)));
    const pool = params.includeCommentary === false ? visibleTurns : canonicalTurns;
    selectedTurns = pool.filter((t) => set.has(t.index));
    totalTurns = pool.length;
  } else if (startTurnIndex !== null) {
    selectedTurns = visibleTurns.filter((t) => t.index >= startTurnIndex);
  } else if (mode === 'recent') {
    selectedTurns = visibleTurns.slice(-10);
  } else if (mode === 'digest' && visibleTurns.length > 8) {
    selectedTurns = [...visibleTurns.slice(0, 2), ...visibleTurns.slice(-6)];
  }

  const hostLabel = host.label || host.sshAlias;
  const resolvedSource = raw.thread?.source || params.source || 'agy';
  const threadMeta = {
    ...(raw.thread || {}),
    source: resolvedSource,
    hostId: host.id,
    hostLabel,
    uid: `ssh:${host.id}:${resolvedSource}:${params.id}`,
    projectKey: `ssh:${host.id}:${raw.thread?.projectKey || '__general__'}`,
    projectName: raw.thread?.projectName || '未归属项目',
    threadCwd: raw.thread?.threadCwd || raw.thread?.projectPath || '',
  };

  const applyBudgetToTurns = params.applyBudgetToTurns === true;
  const budgeted = budgetThreadTurnsAndCitation(threadMeta, selectedTurns, {
    mode,
    maxChars,
    totalTurns,
    canonicalTotalTurns,
    includeCommentary,
    applyBudgetToTurns,
  });

  return {
    thread: threadMeta,
    memorySummary: raw.thread?.memorySummary || '',
    totalTurns,
    canonicalTotalTurns,
    turns: applyBudgetToTurns ? budgeted.turns : selectedTurns,
    returnedTurns: applyBudgetToTurns ? budgeted.turns.length : selectedTurns.length,
    truncated: budgeted.truncated,
    maxChars,
    nextTurnIndex: budgeted.nextTurnIndex,
    links: budgeted.links,
    formattedCitation: budgeted.formattedCitation,
  };
}

function safeNullableInt(val, fallback = null) {
  if (val === null || val === undefined || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

export async function readRemoteLinkedFile(host, params = {}) {
  assertHostEnabled(host, '读取远端文件');
  // IMPORTANT: pass expandTilde: false so remote `~/...` is expanded by the remote Linux host,
  // NOT against the local Windows os.homedir()!
  const resolvedInfo = resolveTargetFilePath(params.target || params.path || '', {
    baseDir: params.baseDir || '',
    expandTilde: false,
  });
  const raw = await runRemotePy(
    host.sshAlias,
    'read_file',
    {
      path: resolvedInfo.path,
      baseDir: params.baseDir || '',
      startLine: params.startLine || 0,
      endLine: params.endLine || 0,
      anchorStartLine: resolvedInfo.startLine,
      anchorEndLine: resolvedInfo.endLine,
      page: params.page || resolvedInfo.page || 0,
      maxChars: params.maxChars || 24000,
      renderImage: Boolean(params.renderImage),
      allowedRoots: Array.isArray(params.allowedRoots) ? params.allowedRoots : [],
      enforceAllowedRoots: Boolean(params.enforceAllowedRoots),
    },
    22000
  );

  if (!raw || raw.ok === false) {
    throw new Error(raw?.error || `无法读取远端文件: ${resolvedInfo.path}`);
  }

  const hostLabel = host.label || host.sshAlias;
  const links = raw.kind === 'markdown'
    ? extractThreadLinks([{ index: 0, text: raw.content || '' }], {
        projectPath: raw.dirPath || '',
        threadCwd: raw.dirPath || '',
        hostId: host.id,
        hostLabel,
      })
    : { files: [], threads: [], urls: [] };

  // Coerce numeric fields from remote JSON strictly to finite integers to prevent UI injection
  return {
    ...raw,
    size: safeNullableInt(raw.size, 0),
    mtimeMs: safeNullableInt(raw.mtimeMs, 0),
    totalLines: safeNullableInt(raw.totalLines, null),
    startLine: safeNullableInt(raw.startLine, null),
    endLine: safeNullableInt(raw.endLine, null),
    highlightStartLine: safeNullableInt(raw.highlightStartLine, null),
    highlightEndLine: safeNullableInt(raw.highlightEndLine, null),
    nextStartLine: safeNullableInt(raw.nextStartLine, null),
    page: safeNullableInt(raw.page, null),
    totalPages: safeNullableInt(raw.totalPages, null),
    totalEntries: safeNullableInt(raw.totalEntries, null),
    hostId: host.id,
    hostLabel,
    fileUri: '',
    links,
  };
}

export async function searchRemoteHost(host, params = {}) {
  assertHostEnabled(host, '搜索远端对话');
  const raw = await runRemotePy(
    host.sshAlias,
    'search',
    {
      query: params.query,
      project: params.project || '',
      source: params.source || 'all',
      includeArchived: Boolean(params.includeArchived),
      limit: params.limit || 20,
      scanOffset: Math.max(0, Number(params.scanOffset) || 0),
      metaOffset: Math.max(0, Number(params.metaOffset) || 0),
      skipMetadata: Boolean(params.skipMetadata),
      scanLimit: params.scanLimit ? Math.min(Math.max(Number(params.scanLimit), 5), 150) : 35,
      projectLabelHints: host.projectLabelHints || {},
    },
    20000
  );
  const hostLabel = host.label || host.sshAlias;
  const threads = (raw.threads || []).map((t) => ({
    ...t,
    hostId: host.id,
    hostLabel,
    uid: `ssh:${host.id}:${t.source}:${t.id}`,
    projectKey: `ssh:${host.id}:${t.projectKey}`,
  }));
  return {
    hostId: host.id,
    hostLabel,
    threads,
    totalMatching: raw.totalMatching ?? threads.length,
    coverage: raw.coverage || null,
  };
}

function matchHostInList(list, hostQuery) {
  const q = String(hostQuery || '').trim().toLowerCase();
  if (!q) return null;
  // Check exact id -> sshAlias -> aliases membership BEFORE display label so a label never shadows another host's alias
  return (
    list.find((h) => h.id.toLowerCase() === q) ||
    list.find((h) => h.sshAlias.toLowerCase() === q) ||
    list.find((h) => (h.aliases || []).some((a) => a.toLowerCase() === q)) ||
    list.find((h) => h.label.toLowerCase() === q) ||
    null
  );
}

/**
 * Resolve ONLY an explicitly enabled managed host.
 * All remote read/search/sync/export/file-read/deploy/uninstall operations MUST use this.
 */
export function resolveEnabledHost(dataDir, hostQuery, options = {}) {
  if (!hostQuery || hostQuery === 'local') return null;
  const reg = loadHostRegistry(dataDir, options);
  const enabledHosts = reg.hosts.filter((h) => h.enabled === true);
  return matchHostInList(enabledHosts, hostQuery);
}

/**
 * Resolve across all known hosts (managed + disabled + discovered `~/.ssh/config`),
 * strictly for discovery/onboarding metadata lookup (NEVER for executing remote reads).
 */
export function resolveKnownHost(dataDir, hostQuery, options = {}) {
  if (!hostQuery || hostQuery === 'local') return null;
  const reg = loadHostRegistry(dataDir, options);
  return matchHostInList([...reg.hosts, ...reg.available], hostQuery);
}

/**
 * Safe-by-default host resolver: returns ONLY enabled managed hosts unless
 * `{ enabledOnly: false }` is explicitly requested for discovery metadata lookup.
 */
export function resolveHost(dataDir, hostQuery, options = {}) {
  if (options && options.enabledOnly === false) {
    return resolveKnownHost(dataDir, hostQuery, options);
  }
  return resolveEnabledHost(dataDir, hostQuery, options);
}

export function explainHostAccessError(dataDir, hostQuery, options = {}) {
  const reg = loadHostRegistry(dataDir, options);
  const disabled = matchHostInList(
    reg.hosts.filter((h) => h.enabled !== true),
    hostQuery
  );
  if (disabled) {
    return `远端主机「${disabled.label || hostQuery}」已被禁用，禁止读取或连接；请先在 Cross Threads 侧边栏「🌐 远端主机管理」中启用。`;
  }
  const available = matchHostInList(reg.available, hostQuery);
  if (available) {
    return `远端主机「${available.label || hostQuery}」尚未接入 Cross Threads（仅在 ~/.ssh/config 中发现），禁止直接读取或连接；请先在侧边栏「🌐 远端主机管理」中手动接入。`;
  }
  return `未找到已启用的远端主机: ${hostQuery}`;
}

export const REMOTE_INSTALL_PY = String.raw`# -*- coding: utf-8 -*-
import base64, json, os, re, shutil, subprocess, sys, tempfile

HOME = os.path.expanduser("~")
PLUGIN_DIR = os.path.join(HOME, ".gemini", "config", "plugins", "cross-threads")
CODEX_DIR = os.environ.get("CODEX_HOME") or os.path.join(HOME, ".codex")

try:
    import tomllib as _tomllib
except Exception:
    _tomllib = None


def _parse_toml_basic_string(line, start_idx):
    i = start_idx + 1
    out = []
    n = len(line)
    while i < n:
        ch = line[i]
        if ch == "\\":
            if i + 1 >= n:
                raise ValueError("Unterminated escape in TOML basic string")
            nxt = line[i + 1]
            esc = {"b": "\b", "t": "\t", "n": "\n", "f": "\f", "r": "\r", '"': '"', "\\": "\\"}
            if nxt in esc:
                out.append(esc[nxt])
                i += 2
            elif nxt == "u":
                hx = line[i + 2 : i + 6]
                if not re.match(r"^[0-9A-Fa-f]{4}$", hx):
                    raise ValueError("Invalid \\u escape in TOML string")
                out.append(chr(int(hx, 16)))
                i += 6
            elif nxt == "U":
                hx = line[i + 2 : i + 10]
                if not re.match(r"^[0-9A-Fa-f]{8}$", hx):
                    raise ValueError("Invalid \\U escape in TOML string")
                out.append(chr(int(hx, 16)))
                i += 10
            else:
                raise ValueError("Invalid escape \\" + nxt + " in TOML basic string")
            continue
        if ch == '"':
            return "".join(out), i + 1
        out.append(ch)
        i += 1
    raise ValueError("Unterminated TOML basic string")


def _parse_toml_literal_string(line, start_idx):
    end_idx = line.find("'", start_idx + 1)
    if end_idx < 0:
        raise ValueError("Unterminated TOML literal string")
    return line[start_idx + 1 : end_idx], end_idx + 1


def _parse_toml_header_line(line):
    i = 0
    n = len(line)
    while i < n and line[i] in (" ", "\t"):
        i += 1
    if i >= n or line[i] != "[":
        return None
    is_array = (i + 1 < n and line[i + 1] == "[")
    i += 2 if is_array else 1

    segments = []
    while True:
        while i < n and line[i] in (" ", "\t"):
            i += 1
        if i >= n:
            raise ValueError("Invalid TOML table header: " + line)
        ch = line[i]
        if ch == '"':
            val, i = _parse_toml_basic_string(line, i)
            segments.append(val)
        elif ch == "'":
            val, i = _parse_toml_literal_string(line, i)
            segments.append(val)
        else:
            m = re.match(r"[A-Za-z0-9_-]+", line[i:])
            if not m:
                raise ValueError("Invalid key in TOML table header: " + line)
            segments.append(m.group(0))
            i += len(m.group(0))
        while i < n and line[i] in (" ", "\t"):
            i += 1
        if i < n and line[i] == ".":
            i += 1
            continue
        break

    close_tok = "]]" if is_array else "]"
    if line[i : i + len(close_tok)] != close_tok:
        raise ValueError("Unclosed TOML table header: " + line)
    i += len(close_tok)
    trailing = line[i:].strip()
    if trailing and not trailing.startswith("#"):
        raise ValueError("Unexpected trailing tokens after TOML table header: " + line)
    return {"segments": segments, "isArrayTable": is_array}


def _scan_toml_line_state(line, state, line_no):
    i = 0
    n = len(line)
    saw_eq = False
    while i < n:
        if state["multiline"]:
            delim = state["multiline"]
            if delim == '"""' and line[i] == "\\":
                i += 2
                continue
            if line.startswith(delim, i):
                i += 3
                q = delim[0]
                extra = 0
                while extra < 2 and i < n and line[i] == q:
                    i += 1
                    extra += 1
                state["multiline"] = None
                continue
            i += 1
            continue
        ch = line[i]
        if ch == "#":
            break
        if ch == '"' and line.startswith('"""', i):
            state["multiline"] = '"""'
            i += 3
            continue
        if ch == "'" and line.startswith("'''", i):
            state["multiline"] = "'''"
            i += 3
            continue
        if ch == '"':
            _, i = _parse_toml_basic_string(line, i)
            continue
        if ch == "'":
            _, i = _parse_toml_literal_string(line, i)
            continue
        if ch == "[":
            state["brackets"] += 1
        elif ch == "]":
            state["brackets"] -= 1
            if state["brackets"] < 0:
                raise ValueError("Unmatched ']' on TOML line " + str(line_no))
        elif ch == "{":
            state["braces"] += 1
        elif ch == "}":
            state["braces"] -= 1
            if state["braces"] < 0:
                raise ValueError("Unmatched '}' on TOML line " + str(line_no))
        elif ch == "=" and state["brackets"] == 0 and state["braces"] == 0:
            saw_eq = True
        i += 1
    return saw_eq


def scan_toml_structure(raw_content):
    has_bom = raw_content.startswith("\ufeff")
    body = raw_content[1:] if has_bom else raw_content
    eol = "\r\n" if "\r\n" in body else "\n"
    lines = re.split(r"\r?\n", body)
    state = {"multiline": None, "brackets": 0, "braces": 0}
    tables = []
    for idx, line in enumerate(lines):
        line_no = idx + 1
        at_top = state["multiline"] is None and state["brackets"] == 0 and state["braces"] == 0
        if at_top:
            trimmed = line.strip()
            if not trimmed or trimmed.startswith("#"):
                continue
            if trimmed.startswith("["):
                hdr = _parse_toml_header_line(line)
                tables.append({"lineIndex": idx, "segments": hdr["segments"], "isArrayTable": hdr["isArrayTable"]})
                continue
            if not _scan_toml_line_state(line, state, line_no):
                raise ValueError("Invalid TOML statement on line " + str(line_no))
            continue
        _scan_toml_line_state(line, state, line_no)

    if state["multiline"] is not None:
        raise ValueError("Unterminated TOML multiline string")
    if state["brackets"] != 0:
        raise ValueError("Unterminated TOML array")
    if state["braces"] != 0:
        raise ValueError("Unterminated TOML inline table")
    if _tomllib is not None:
        _tomllib.loads(body)
    return {"hasBom": has_bom, "eol": eol, "lines": lines, "tables": tables}


def _table_matches(segs, target, include_subtables=False):
    if include_subtables:
        if len(segs) < len(target):
            return False
    elif len(segs) != len(target):
        return False
    return segs[: len(target)] == target


def _table_sig(t):
    pfx = "[[" if t["isArrayTable"] else "["
    sfx = "]]" if t["isArrayTable"] else "]"
    return pfx + ".".join([json.dumps(s) for s in t["segments"]]) + sfx


def _span_end(lines, tables, idx):
    has_next = (idx + 1) < len(tables)
    end = tables[idx + 1]["lineIndex"] if has_next else len(lines)
    if not has_next:
        return end
    cur = end - 1
    while cur > tables[idx]["lineIndex"] and lines[cur].strip().startswith("#"):
        cur -= 1
    if cur < end - 1 and lines[cur].strip() == "":
        end = cur + 1
    return end


def _finalize_toml(lines, meta):
    out = list(lines)
    while out and out[-1].strip() == "":
        out.pop()
    while out and out[0].strip() == "":
        out.pop(0)
    txt = (meta["eol"].join(out) + meta["eol"]) if out else ""
    return ("\ufeff" if meta["hasBom"] else "") + txt


def remove_toml_table_block(raw_content, target_segs, include_subtables=True):
    before = scan_toml_structure(raw_content)
    matched = [i for i, t in enumerate(before["tables"]) if _table_matches(t["segments"], target_segs, include_subtables)]
    if not matched:
        return False, raw_content
    rm = set()
    for idx in matched:
        start = before["tables"][idx]["lineIndex"]
        end = _span_end(before["lines"], before["tables"], idx)
        for ln in range(start, end):
            rm.add(ln)
        if start > 0 and before["lines"][start - 1].strip() == "":
            rm.add(start - 1)
    kept = [ln for i, ln in enumerate(before["lines"]) if i not in rm]
    updated = _finalize_toml(kept, before)
    after = scan_toml_structure(updated)
    exp_non = [_table_sig(t) for t in before["tables"] if not _table_matches(t["segments"], target_segs, include_subtables)]
    act_non = [_table_sig(t) for t in after["tables"] if not _table_matches(t["segments"], target_segs, include_subtables)]
    if exp_non != act_non:
        raise ValueError("TOML safety check failed: non-target tables changed during removal")
    return True, updated


def _detect_conflicting_key_def(raw_content, target_segs):
    # Guard against duplicate-key TOML when target is already defined via dotted keys or inline tables
    # e.g. 'mcp_servers.cross_threads.command = ...' or '[mcp_servers] / cross_threads = { ... }'
    before = scan_toml_structure(raw_content)
    if len(target_segs) < 2:
        return
    table_by_line = {}
    for idx, t in enumerate(before["tables"]):
        end = _span_end(before["lines"], before["tables"], idx)
        for ln in range(t["lineIndex"] + 1, end):
            table_by_line[ln] = t["segments"]
    dotted_full = ".".join(target_segs)
    parent_segs = target_segs[:-1]
    leaf = target_segs[-1]
    for ln, raw_line in enumerate(before["lines"]):
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#") or stripped.startswith("["):
            continue
        if "=" not in stripped:
            continue
        lhs = stripped.split("=", 1)[0].strip()
        norm_lhs = re.sub(r"[\s\"']", "", lhs)
        cur_table = table_by_line.get(ln, [])
        if cur_table == parent_segs and (norm_lhs == leaf or norm_lhs.startswith(leaf + ".")):
            raise ValueError("TOML 已通过行内表或点分键定义了 " + dotted_full + "，为避免重复键冲突已安全中止")
        if not cur_table and (norm_lhs == dotted_full or norm_lhs.startswith(dotted_full + ".")):
            raise ValueError("TOML 顶层已通过点分键定义了 " + dotted_full + "，为避免重复键冲突已安全中止")


def upsert_toml_table_block(raw_content, target_segs, block_text):
    before = scan_toml_structure(raw_content)
    block_lines = re.split(r"\r?\n", block_text.strip())
    scan_toml_structure("\n".join(block_lines) + "\n")
    exact = [i for i, t in enumerate(before["tables"]) if _table_matches(t["segments"], target_segs, False)]
    if not exact:
        _detect_conflicting_key_def(raw_content, target_segs)
        base = list(before["lines"])
        while base and base[-1].strip() == "":
            base.pop()
        next_lines = (base + [""] + block_lines) if base else block_lines
    else:
        first_start = before["tables"][exact[0]]["lineIndex"]
        rm = set()
        for idx in exact:
            start = before["tables"][idx]["lineIndex"]
            end = _span_end(before["lines"], before["tables"], idx)
            for ln in range(start, end):
                rm.add(ln)
        next_lines = []
        for ln, text_line in enumerate(before["lines"]):
            if ln == first_start:
                if next_lines and next_lines[-1].strip() != "":
                    next_lines.append("")
                next_lines.extend(block_lines)
                next_lines.append("")
            if ln not in rm:
                next_lines.append(text_line)
    updated = _finalize_toml(next_lines, before)
    after = scan_toml_structure(updated)
    exp_non = [_table_sig(t) for t in before["tables"] if not _table_matches(t["segments"], target_segs, False)]
    act_non = [_table_sig(t) for t in after["tables"] if not _table_matches(t["segments"], target_segs, False)]
    if exp_non != act_non:
        raise ValueError("TOML safety check failed: non-target tables changed during upsert")
    return updated != raw_content, updated


def atomic_write_bytes(file_path, data_bytes):
    if os.path.islink(file_path):
        file_path = os.path.realpath(file_path)
    parent = os.path.dirname(file_path) or "."
    os.makedirs(parent, exist_ok=True)
    mode = None
    if os.path.exists(file_path):
        try:
            mode = os.stat(file_path).st_mode & 0o777
        except Exception:
            mode = None
    fd, tmp_path = tempfile.mkstemp(prefix="." + os.path.basename(file_path) + ".tmp.", dir=parent)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data_bytes)
            f.flush()
            try:
                os.fsync(f.fileno())
            except Exception:
                pass
        if mode is not None:
            try:
                os.chmod(tmp_path, mode)
            except Exception:
                pass
        os.replace(tmp_path, file_path)
    except Exception:
        try:
            if os.path.exists(tmp_path):
                os.unlink(tmp_path)
        except Exception:
            pass
        raise


def atomic_write_text(file_path, content):
    atomic_write_bytes(file_path, content.encode("utf-8"))


def _emit_json(obj):
    out_s = json.dumps(obj, ensure_ascii=True)
    if globals().get("_EMIT_SENTINEL"):
        sys.stdout.write("\n@@CT_JSON@@" + out_s + "\n")
    else:
        sys.stdout.write(out_s)


payload = globals()["_PAYLOAD"] if "_PAYLOAD" in globals() else json.loads(sys.stdin.read())
mode = payload.get("mode", "install")

if mode == "uninstall":
    removed = []
    cfg = os.path.join(CODEX_DIR, "config.toml")
    # Update config.toml FIRST so if TOML parsing aborts we do not leave Codex pointing at a deleted server.mjs
    if os.path.isfile(cfg):
        try:
            with open(cfg, "r", encoding="utf-8", newline="") as f:
                txt = f.read()
        except UnicodeDecodeError:
            _emit_json({"ok": False, "error": "安全中止卸载：远端 config.toml 包含非 UTF-8 字节，拒绝改写", "removed": removed})
            sys.exit(0)
        try:
            changed, new_txt = remove_toml_table_block(txt, ["mcp_servers", "cross_threads"], include_subtables=True)
        except Exception as e:
            _emit_json({"ok": False, "error": "安全中止卸载 config.toml 更新: " + str(e), "removed": removed})
            sys.exit(0)
        if changed:
            bak = cfg + ".bak.cross-threads"
            atomic_write_text(bak, txt)
            atomic_write_text(cfg, new_txt)
            removed.append("config.toml:[mcp_servers.cross_threads]")
    if os.path.isdir(PLUGIN_DIR):
        shutil.rmtree(PLUGIN_DIR, ignore_errors=True)
        removed.append(PLUGIN_DIR)
    skill_dir = os.path.join(CODEX_DIR, "skills", "cross-threads")
    if os.path.isdir(skill_dir):
        shutil.rmtree(skill_dir, ignore_errors=True)
        removed.append(skill_dir)
    _emit_json({"ok": True, "removed": removed})
    sys.exit(0)

# Find Node >= 18 binary on remote
cands = []
w = shutil.which("node")
if w:
    cands.append(w)
cands.extend(["/usr/local/bin/node", "/usr/bin/node", os.path.join(HOME, ".local", "bin", "node")])
nvm_dir = os.path.join(HOME, ".nvm", "versions", "node")
if os.path.isdir(nvm_dir):
    for v in sorted(os.listdir(nvm_dir), reverse=True):
        cands.append(os.path.join(nvm_dir, v, "bin", "node"))

node_path, node_ver = "", ""
for c in cands:
    if c and os.path.isfile(c) and os.access(c, os.X_OK):
        try:
            ver = subprocess.check_output([c, "-v"], stderr=subprocess.STDOUT, timeout=3).decode("utf-8", "replace").strip()
            m = re.match(r"v(\d+)\.", ver)
            if m and int(m.group(1)) >= 18:
                node_path, node_ver = c, ver
                break
        except Exception:
            pass

if not node_path:
    _emit_json({"ok": False, "error": "远端未找到 Node.js >= 18，无法部署远端 MCP Server"})
    sys.exit(0)

# Write plugin files atomically
for rel, b64 in (payload.get("files") or {}).items():
    dest = os.path.join(PLUGIN_DIR, rel)
    atomic_write_bytes(dest, base64.b64decode(b64))

# Write remote mcp_config.json with detected node_path + --local-only
mcp_cfg = {
    "mcpServers": {
        "cross_threads": {
            "command": node_path,
            "args": [
                "$" + "{PLUGIN_ROOT}/dist/server.mjs",
                "--local-only",
                "--data_dir=$" + "{PLUGIN_DATA}",
            ],
        }
    }
}
atomic_write_text(os.path.join(PLUGIN_DIR, "mcp_config.json"), json.dumps(mcp_cfg, indent=2, ensure_ascii=False) + "\n")

# Run smoke test BEFORE touching remote ~/.codex/config.toml so broken builds never corrupt Codex config
smoke_ok = False
smoke_out = ""
smoke_data = None
proc = None
try:
    proc = subprocess.Popen(
        [node_path, os.path.join(PLUGIN_DIR, "dist", "server.mjs"), "--smoke-test", "--local-only"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    out_b, err_b = proc.communicate(timeout=15)
    out_s = (out_b or b"").decode("utf-8", "replace").strip()
    err_s = (err_b or b"").decode("utf-8", "replace").strip()
    if proc.returncode == 0 and out_s:
        last_line = [ln.strip() for ln in out_s.splitlines() if ln.strip()][-1]
        smoke_data = json.loads(last_line)
        smoke_ok = bool(smoke_data.get("ok"))
        smoke_out = last_line
    else:
        smoke_out = (err_s or out_s or ("exit code " + str(proc.returncode)))[:400]
except subprocess.TimeoutExpired:
    if proc is not None:
        try:
            proc.kill()
        except Exception:
            pass
        try:
            proc.communicate(timeout=2)
        except Exception:
            pass
    smoke_out = "远端冒烟测试超时 (15s)"
except Exception as e:
    smoke_out = str(e)

# Configure remote Codex ONLY after smoke test passes (with --local-only and --no-app-tools for headless remote CLI)
codex_configured = False
codex_error = ""
if smoke_ok and os.path.isdir(CODEX_DIR):
    skill_src = os.path.join(PLUGIN_DIR, "skills", "cross-threads", "SKILL.md")
    skill_dst = os.path.join(CODEX_DIR, "skills", "cross-threads", "SKILL.md")
    if os.path.isfile(skill_src):
        os.makedirs(os.path.dirname(skill_dst), exist_ok=True)
        shutil.copy2(skill_src, skill_dst)
    cfg = os.path.join(CODEX_DIR, "config.toml")
    server_js = os.path.join(PLUGIN_DIR, "dist", "server.mjs")
    block = (
        "[mcp_servers.cross_threads]\n"
        + "command = " + json.dumps(node_path) + "\n"
        + "args = [" + json.dumps(server_js) + ', "--local-only", "--no-app-tools"]\n'
        + "startup_timeout_sec = 30"
    )
    existing = ""
    utf8_ok = True
    if os.path.isfile(cfg):
        try:
            with open(cfg, "r", encoding="utf-8", newline="") as f:
                existing = f.read()
        except UnicodeDecodeError:
            utf8_ok = False
            codex_error = "远端 config.toml 包含非 UTF-8 字节，已安全跳过自动更新"
    if utf8_ok:
        try:
            changed, updated = upsert_toml_table_block(existing, ["mcp_servers", "cross_threads"], block)
            if changed or not os.path.isfile(cfg):
                bak = cfg + ".bak.cross-threads"
                if existing:
                    atomic_write_text(bak, existing)
                atomic_write_text(cfg, updated)
            codex_configured = True
        except Exception as e:
            codex_error = "安全中止更新远端 config.toml: " + str(e)

_emit_json({
    "ok": smoke_ok and (not codex_error),
    "error": codex_error or ("" if smoke_ok else ("远端冒烟测试失败: " + smoke_out)),
    "nodePath": node_path,
    "nodeVersion": node_ver,
    "pluginDir": PLUGIN_DIR,
    "codexConfigured": codex_configured,
    "smokeOutput": smoke_out,
    "smokeData": smoke_data,
})
`;

const REMOTE_INSTALL_BOOTSTRAP =
  `python3 -c "import json,sys; d=json.loads(sys.stdin.buffer.read().decode('utf-8')); exec(compile(d['script'].encode('utf-8'),'<ct-install>','exec'),{'_PAYLOAD':d['payload'],'_EMIT_SENTINEL':True})"`;

function assertNotLocalLoopbackTarget(host, action) {
  if (process.platform === 'win32') return; // Remote target is Linux; local is Windows
  const h = String(host?.hostName || host?.sshAlias || '').trim().toLowerCase();
  const isLoopback = h === 'localhost' || h === '127.0.0.1' || h === '::1';
  if (isLoopback) {
    throw new Error(`出于安全策略，禁止对本机回环地址 (${h}) 执行远端${action}，以免误删或覆盖本机插件安装。`);
  }
}

/**
 * Scheme B: 1-click deploy self-contained `cross-threads` plugin + Codex MCP
 * to any SSH remote host cleanly and idempotently.
 */
export async function deployRemoteHost(host, { pluginRootDir, dataDir = '', indexOptions = {} }) {
  assertHostEnabled(host, '部署远端插件');
  assertNotLocalLoopbackTarget(host, '部署');
  const requiredFiles = [
    'dist/server.mjs',
    'dist/app.html',
    'plugin.json',
    'assets/logo.svg',
    'skills/cross-threads/SKILL.md',
    'README.md',
  ];

  const files = {};
  for (const rel of requiredFiles) {
    const abs = path.join(pluginRootDir, rel);
    if (!fs.existsSync(abs)) {
      throw new Error(`本地插件缺少必要文件: ${rel}`);
    }
    files[rel] = fs.readFileSync(abs).toString('base64');
  }

  let version = '0.5.5';
  try {
    version = JSON.parse(fs.readFileSync(path.join(pluginRootDir, 'plugin.json'), 'utf8')).version || version;
  } catch {}

  const envelopeJson = JSON.stringify({ script: REMOTE_INSTALL_PY, payload: { mode: 'install', files } });
  // Scale timeout generously for 4MB+ upload over slow SSH links + remote Node smoke test
  const { stdout } = await runSshWithStdin(host.sshAlias, REMOTE_INSTALL_BOOTSTRAP, envelopeJson, 120000);
  const result = parseRemoteJsonOutput(stdout);

  if (result.ok) {
    updateManagedHostStatus(
      dataDir,
      host.id,
      {
        remotePluginVersion: version,
        remoteCodexConfigured: Boolean(result.codexConfigured),
        lastError: '',
      },
      { requireEnabled: true, options: indexOptions }
    );
  }
  return { ...result, version };
}

export async function uninstallRemoteHost(host, { dataDir = '', indexOptions = {} } = {}) {
  assertHostEnabled(host, '卸载远端插件');
  assertNotLocalLoopbackTarget(host, '卸载');
  const envelopeJson = JSON.stringify({ script: REMOTE_INSTALL_PY, payload: { mode: 'uninstall' } });
  const { stdout } = await runSshWithStdin(host.sshAlias, REMOTE_INSTALL_BOOTSTRAP, envelopeJson, 30000);
  const result = parseRemoteJsonOutput(stdout);

  if (result.ok) {
    updateManagedHostStatus(
      dataDir,
      host.id,
      {
        remotePluginVersion: '',
        remoteCodexConfigured: false,
      },
      { requireEnabled: false, options: indexOptions }
    );
  }
  return result;
}
