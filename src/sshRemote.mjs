import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveTargetFilePath } from './fileReader.mjs';
import { extractThreadLinks } from './links.mjs';
import { REMOTE_AGENT_PY } from './remoteAgentPy.mjs';
import { assertValidSshTarget, loadHostCache, loadHostRegistry, saveHostCache, upsertManagedHost } from './sshHosts.mjs';
import { formatThreadCitation } from './unifiedIndex.mjs';

const SSH_BASE_ARGS = [
  '-o', 'BatchMode=yes',
  '-o', 'ClearAllForwardings=yes',
  '-o', 'ConnectTimeout=5',
  '-o', 'StrictHostKeyChecking=accept-new',
  '-T',
];

function buildSshEnv() {
  const env = { ...process.env };
  if (process.platform === 'win32') {
    // OpenSSH_for_Windows requires %ProgramData% (for ProgramData\ssh\ssh_config) and exits 255
    // silently when MCP hosts strip it from the child environment.
    const sysDrive = env.SYSTEMDRIVE || env.SystemDrive || 'C:';
    if (!env.ProgramData && !env.PROGRAMDATA) {
      env.ProgramData = `${sysDrive}\\ProgramData`;
    }
    if (!env.SystemRoot && env.SYSTEMROOT) {
      env.SystemRoot = env.SYSTEMROOT;
    }
    if (!env.windir) {
      env.windir = env.SystemRoot || `${sysDrive}\\Windows`;
    }
  }
  return env;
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
  const { stdout } = await runSshWithStdin(
    sshAlias,
    `python3 - ${cmd} ${b64}`,
    REMOTE_AGENT_PY,
    timeoutMs
  );
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new Error('远端未返回有效 JSON 输出');
  }
  return JSON.parse(trimmed);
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

export async function syncRemoteHost(host, { dataDir = '', includeArchived = false, limit = 160, indexOptions = {} } = {}) {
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
        15000
      ),
      runRemotePy(host.sshAlias, 'probe', {}, 10000).catch(() => null),
    ]);

    const syncedAt = Date.now();
    const decorated = decorateRemoteIndex(host, rawIndex, syncedAt);
    saveHostCache(dataDir, host.id, decorated);

    upsertManagedHost(
      dataDir,
      {
        id: host.id,
        sshAlias: host.sshAlias,
        label: host.label,
        enabled: host.enabled,
        lastSyncedAt: syncedAt,
        lastError: '',
        remotePluginVersion: probeInfo?.remotePluginVersion ?? host.remotePluginVersion ?? '',
        remoteCodexConfigured: probeInfo?.remoteCodexConfigured ?? host.remoteCodexConfigured ?? false,
      },
      indexOptions
    );

    return { ok: true, data: decorated, probe: probeInfo };
  } catch (err) {
    const msg = String(err?.message || err).slice(0, 220);
    upsertManagedHost(
      dataDir,
      {
        id: host.id,
        sshAlias: host.sshAlias,
        label: host.label,
        enabled: host.enabled,
        lastError: msg,
      },
      indexOptions
    );
    const cached = loadHostCache(dataDir, host.id);
    return { ok: false, error: msg, cached };
  }
}

export async function readRemoteThread(host, params = {}) {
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

  const canonicalTurns = raw.turns || [];
  const visibleTurns = includeCommentary
    ? canonicalTurns
    : canonicalTurns.filter((t) => t.phase !== 'commentary');
  const mode = params.mode || 'full';
  const maxChars = Math.min(Math.max(Number(params.maxChars) || 32000, 1000), 120000);

  let selectedTurns = visibleTurns;
  let totalTurns = visibleTurns.length;
  if (hasExplicitTurnIndices) {
    const set = new Set(params.turnIndices.map((n) => Number(n)));
    const pool = params.includeCommentary === false ? visibleTurns : canonicalTurns;
    selectedTurns = pool.filter((t) => set.has(t.index));
    totalTurns = pool.length;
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
  };

  const links = extractThreadLinks(selectedTurns, threadMeta);
  const formattedCitation = formatThreadCitation(threadMeta, selectedTurns, {
    mode,
    maxChars,
    totalTurns,
    links,
  });

  return {
    thread: threadMeta,
    memorySummary: raw.thread?.memorySummary || '',
    totalTurns,
    turns: selectedTurns,
    links,
    formattedCitation,
  };
}

export async function readRemoteLinkedFile(host, params = {}) {
  const resolvedInfo = resolveTargetFilePath(params.target || params.path || '', {
    baseDir: params.baseDir || '',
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
      page: params.page || 0,
      maxChars: params.maxChars || 24000,
      renderImage: Boolean(params.renderImage),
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

  return {
    ...raw,
    hostId: host.id,
    hostLabel,
    fileUri: '',
    links,
  };
}

export async function searchRemoteHost(host, params = {}) {
  const raw = await runRemotePy(
    host.sshAlias,
    'search',
    {
      query: params.query,
      source: params.source || 'all',
      limit: params.limit || 20,
      projectLabelHints: host.projectLabelHints || {},
    },
    20000
  );
  const hostLabel = host.label || host.sshAlias;
  return (raw.threads || []).map((t) => ({
    ...t,
    hostId: host.id,
    hostLabel,
    uid: `ssh:${host.id}:${t.source}:${t.id}`,
    projectKey: `ssh:${host.id}:${t.projectKey}`,
  }));
}

/**
 * Resolve host object from flexible user identifier (hostId, sshAlias, label, or alias),
 * matching in strict specificity order so distinct routes never cross-match.
 */
export function resolveHost(dataDir, hostQuery, options = {}) {
  if (!hostQuery || hostQuery === 'local') return null;
  const reg = loadHostRegistry(dataDir, options);
  const q = String(hostQuery).trim().toLowerCase();
  const all = [...reg.hosts, ...reg.available];
  return (
    all.find((h) => h.id.toLowerCase() === q) ||
    all.find((h) => h.sshAlias.toLowerCase() === q) ||
    all.find((h) => h.label.toLowerCase() === q) ||
    all.find((h) => (h.aliases || []).some((a) => a.toLowerCase() === q)) ||
    null
  );
}

const REMOTE_INSTALL_PY = String.raw`# -*- coding: utf-8 -*-
import base64, json, os, re, shutil, subprocess, sys

HOME = os.path.expanduser("~")
PLUGIN_DIR = os.path.join(HOME, ".gemini", "config", "plugins", "cross-threads")
CODEX_DIR = os.environ.get("CODEX_HOME") or os.path.join(HOME, ".codex")

payload = json.loads(sys.stdin.read())
mode = payload.get("mode", "install")

if mode == "uninstall":
    removed = []
    if os.path.isdir(PLUGIN_DIR):
        shutil.rmtree(PLUGIN_DIR, ignore_errors=True)
        removed.append(PLUGIN_DIR)
    skill_dir = os.path.join(CODEX_DIR, "skills", "cross-threads")
    if os.path.isdir(skill_dir):
        shutil.rmtree(skill_dir, ignore_errors=True)
        removed.append(skill_dir)
    cfg = os.path.join(CODEX_DIR, "config.toml")
    if os.path.isfile(cfg):
        with open(cfg, "r", encoding="utf-8", errors="replace") as f:
            txt = f.read()
        new_txt = re.sub(r"\n?\[mcp_servers\.cross_threads\][\s\S]*?(?=\n\[|\Z)", "", txt)
        if new_txt != txt:
            with open(cfg, "w", encoding="utf-8") as f:
                f.write(new_txt.rstrip() + "\n")
            removed.append("config.toml:[mcp_servers.cross_threads]")
    sys.stdout.write(json.dumps({"ok": True, "removed": removed}, ensure_ascii=False))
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
    sys.stdout.write(json.dumps({"ok": False, "error": "远端未找到 Node.js >= 18，无法部署远端 MCP Server"}, ensure_ascii=False))
    sys.exit(0)

# Write plugin files
for rel, b64 in (payload.get("files") or {}).items():
    dest = os.path.join(PLUGIN_DIR, rel)
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    with open(dest, "wb") as f:
        f.write(base64.b64decode(b64))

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
with open(os.path.join(PLUGIN_DIR, "mcp_config.json"), "w", encoding="utf-8") as f:
    json.dump(mcp_cfg, f, indent=2, ensure_ascii=False)
    f.write("\n")

# Configure remote Codex if ~/.codex exists
codex_configured = False
if os.path.isdir(CODEX_DIR):
    skill_src = os.path.join(PLUGIN_DIR, "skills", "cross-threads", "SKILL.md")
    skill_dst = os.path.join(CODEX_DIR, "skills", "cross-threads", "SKILL.md")
    if os.path.isfile(skill_src):
        os.makedirs(os.path.dirname(skill_dst), exist_ok=True)
        shutil.copy2(skill_src, skill_dst)
    cfg = os.path.join(CODEX_DIR, "config.toml")
    server_js = os.path.join(PLUGIN_DIR, "dist", "server.mjs")
    block = (
        "\n[mcp_servers.cross_threads]\n"
        + "command = " + json.dumps(node_path) + "\n"
        + "args = [" + json.dumps(server_js) + ', "--local-only"]\n'
        + "startup_timeout_sec = 30\n"
    )
    existing = ""
    if os.path.isfile(cfg):
        with open(cfg, "r", encoding="utf-8", errors="replace") as f:
            existing = f.read()
    if "[mcp_servers.cross_threads]" in existing:
        updated = re.sub(r"\n?\[mcp_servers\.cross_threads\][\s\S]*?(?=\n\[|\Z)", "\n" + block.strip(), existing)
        with open(cfg, "w", encoding="utf-8") as f:
            f.write(updated.strip() + "\n")
    else:
        sep = "" if (not existing or existing.endswith("\n")) else "\n"
        with open(cfg, "w", encoding="utf-8") as f:
            f.write(existing + sep + block)
    codex_configured = True

# Run smoke test on deployed remote server (keep stdout/stderr separate so Node ExperimentalWarning doesn't corrupt JSON)
smoke_ok = False
smoke_out = ""
smoke_data = None
try:
    proc = subprocess.Popen(
        [node_path, os.path.join(PLUGIN_DIR, "dist", "server.mjs"), "--smoke-test", "--local-only"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    out_b, err_b = proc.communicate(timeout=12)
    out_s = (out_b or b"").decode("utf-8", "replace").strip()
    err_s = (err_b or b"").decode("utf-8", "replace").strip()
    if proc.returncode == 0 and out_s:
        last_line = [ln.strip() for ln in out_s.splitlines() if ln.strip()][-1]
        smoke_data = json.loads(last_line)
        smoke_ok = bool(smoke_data.get("ok"))
        smoke_out = last_line
    else:
        smoke_out = (err_s or out_s or ("exit code " + str(proc.returncode)))[:400]
except Exception as e:
    smoke_out = str(e)

sys.stdout.write(json.dumps({
    "ok": smoke_ok,
    "nodePath": node_path,
    "nodeVersion": node_ver,
    "pluginDir": PLUGIN_DIR,
    "codexConfigured": codex_configured,
    "smokeOutput": smoke_out,
    "smokeData": smoke_data,
}, ensure_ascii=False))
`;

/**
 * Scheme B: 1-click deploy self-contained `cross-threads` plugin + Codex MCP
 * to any SSH remote host cleanly and idempotently.
 */
export async function deployRemoteHost(host, { pluginRootDir, dataDir = '', indexOptions = {} }) {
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

  let version = '0.4.1';
  try {
    version = JSON.parse(fs.readFileSync(path.join(pluginRootDir, 'plugin.json'), 'utf8')).version || version;
  } catch {}

  const payloadJson = JSON.stringify({ mode: 'install', files });
  const pyB64 = Buffer.from(REMOTE_INSTALL_PY, 'utf8').toString('base64');
  const remoteCmd = `python3 -c "import base64; exec(base64.b64decode('${pyB64}').decode('utf-8'))"`;

  const { stdout } = await runSshWithStdin(host.sshAlias, remoteCmd, payloadJson, 30000);
  const result = JSON.parse(stdout.trim());

  if (result.ok) {
    upsertManagedHost(
      dataDir,
      {
        id: host.id,
        sshAlias: host.sshAlias,
        label: host.label,
        enabled: true,
        remotePluginVersion: version,
        remoteCodexConfigured: Boolean(result.codexConfigured),
        lastError: '',
      },
      indexOptions
    );
  }
  return { ...result, version };
}

export async function uninstallRemoteHost(host, { dataDir = '', indexOptions = {} } = {}) {
  const payloadJson = JSON.stringify({ mode: 'uninstall' });
  const pyB64 = Buffer.from(REMOTE_INSTALL_PY, 'utf8').toString('base64');
  const remoteCmd = `python3 -c "import base64; exec(base64.b64decode('${pyB64}').decode('utf-8'))"`;
  const { stdout } = await runSshWithStdin(host.sshAlias, remoteCmd, payloadJson, 15000);
  const result = JSON.parse(stdout.trim());

  if (result.ok) {
    upsertManagedHost(
      dataDir,
      {
        id: host.id,
        sshAlias: host.sshAlias,
        label: host.label,
        enabled: host.enabled,
        remotePluginVersion: '',
        remoteCodexConfigured: false,
      },
      indexOptions
    );
  }
  return result;
}
