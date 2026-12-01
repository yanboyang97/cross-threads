import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getHomeDir } from './paths.mjs';

/**
 * Parse ~/.ssh/config into concrete host definitions (skipping wildcards).
 */
export function parseSshConfig(options = {}) {
  const home = options.homeDir || getHomeDir();
  const cfgPath = options.sshConfigPath || path.join(home, '.ssh', 'config');
  if (!fs.existsSync(cfgPath)) return [];

  const entries = [];
  const visitedFiles = new Set();

  function readConfigFile(filePath) {
    const resolved = path.resolve(filePath);
    if (visitedFiles.has(resolved) || !fs.existsSync(resolved)) return;
    visitedFiles.add(resolved);

    let raw = '';
    try {
      raw = fs.readFileSync(resolved, 'utf8');
    } catch {
      return;
    }

    let current = null;
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.replace(/#.*$/, '').trim();
      if (!line) continue;

      const m = line.match(/^(\S+)[\s=]+(.+)$/);
      if (!m) continue;
      const key = m[1].toLowerCase();
      const val = m[2].trim().replace(/^["']|["']$/g, '');

      if (key === 'include') {
        const incDir = path.dirname(resolved);
        for (const pattern of val.split(/\s+/)) {
          const target = pattern.startsWith('~')
            ? path.join(home, pattern.slice(1))
            : path.isAbsolute(pattern)
              ? pattern
              : path.join(incDir, pattern);
          if (!target.includes('*') && fs.existsSync(target) && fs.statSync(target).isFile()) {
            readConfigFile(target);
          }
        }
        continue;
      }

      if (key === 'host') {
        const aliases = val.split(/\s+/).filter((a) => a && !a.includes('*') && !a.includes('?') && !a.startsWith('!'));
        current = aliases.length
          ? aliases.map((alias) => ({ alias, hostName: '', user: '', port: 22 }))
          : null;
        if (current) entries.push(...current);
        continue;
      }

      if (!current) continue;
      for (const item of current) {
        if (key === 'hostname' && !item.hostName) item.hostName = val;
        else if (key === 'user' && !item.user) item.user = val;
        else if (key === 'port' && item.port === 22) item.port = Number(val) || 22;
      }
    }
  }

  readConfigFile(cfgPath);
  return entries;
}

function readAgyRecentSshHosts(options = {}) {
  const home = options.homeDir || getHomeDir();
  const candidates = [
    process.env.APPDATA ? path.join(process.env.APPDATA, 'Antigravity', 'app_storage.json') : '',
    path.join(home, '.config', 'Antigravity', 'app_storage.json'),
    path.join(home, 'Library', 'Application Support', 'Antigravity', 'app_storage.json'),
  ].filter(Boolean);

  for (const p of candidates) {
    if (!fs.existsSync(p)) continue;
    try {
      const data = JSON.parse(fs.readFileSync(p, 'utf8'));
      const raw = data['ssh.recentHosts'];
      if (typeof raw === 'string') {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) return arr.filter((x) => typeof x === 'string' && x.trim());
      } else if (Array.isArray(raw)) {
        return raw.filter((x) => typeof x === 'string' && x.trim());
      }
    } catch {
      // ignore
    }
  }
  return [];
}

function readCodexRemoteState(options = {}) {
  const home = options.homeDir || getHomeDir();
  const codexDir = options.codexDir || process.env.CODEX_HOME || path.join(home, '.codex');
  const gsPath = path.join(codexDir, '.codex-global-state.json');
  const connections = [];
  const projectLabelsByAlias = new Map();

  if (!fs.existsSync(gsPath)) {
    return { connections, projectLabelsByAlias };
  }

  try {
    const gs = JSON.parse(fs.readFileSync(gsPath, 'utf8'));
    for (const c of gs['codex-managed-remote-connections'] || []) {
      const alias = c?.alias || c?.displayName || '';
      if (alias) {
        connections.push({
          alias,
          displayName: c.displayName || alias,
          hostId: c.hostId || '',
        });
      }
    }
    for (const rp of gs['remote-projects'] || []) {
      const hostId = String(rp?.hostId || '');
      const alias = hostId.replace(/^remote-ssh-discovered:/, '').trim();
      const remotePath = String(rp?.remotePath || '').trim();
      const label = String(rp?.label || '').trim();
      if (alias && remotePath && label) {
        if (!projectLabelsByAlias.has(alias)) projectLabelsByAlias.set(alias, {});
        projectLabelsByAlias.get(alias)[remotePath] = label;
      }
    }
  } catch {
    // ignore
  }

  return { connections, projectLabelsByAlias };
}

function canonicalHostId(entry) {
  const hostName = (entry.hostName || entry.alias || '').toLowerCase();
  const user = (entry.user || '').toLowerCase();
  const port = Number(entry.port) || 22;
  return `${user ? user + '@' : ''}${hostName}:${port}`;
}

function pickPreferredAlias(aliases, codexAliases) {
  // Prefer an alias used by Codex or the shortest non-_agy / non-_noproxy alias
  const sorted = [...aliases].sort((a, b) => {
    const score = (s) => {
      let sc = 0;
      if (codexAliases.has(s)) sc -= 10;
      if (/_agy$/i.test(s)) sc += 5;
      if (/_noproxy$/i.test(s)) sc += 3;
      return sc * 100 + s.length;
    };
    return score(a) - score(b);
  });
  return sorted[0] || '';
}

/**
 * Discover all SSH hosts from ~/.ssh/config + AGY recentHosts + Codex remote connections,
 * deduplicated by physical `user@hostName:port`.
 */
export function discoverSshHosts(options = {}) {
  const sshEntries = parseSshConfig(options);
  const agyRecent = new Set(readAgyRecentSshHosts(options));
  const { connections: codexConns, projectLabelsByAlias } = readCodexRemoteState(options);
  const codexAliases = new Set(codexConns.map((c) => c.alias));

  const byAlias = new Map(sshEntries.map((e) => [e.alias, e]));

  // Ensure any AGY / Codex alias not in ~/.ssh/config still gets an entry
  for (const a of [...agyRecent, ...codexAliases]) {
    if (!byAlias.has(a)) {
      const m = a.match(/^([^@]+)@(.+)$/);
      const entry = { alias: a, user: m ? m[1] : '', hostName: m ? m[2] : a, port: 22 };
      byAlias.set(a, entry);
      sshEntries.push(entry);
    }
  }

  const grouped = new Map();
  for (const e of sshEntries) {
    const id = canonicalHostId(e);
    let g = grouped.get(id);
    if (!g) {
      g = {
        id,
        hostName: e.hostName || e.alias,
        user: e.user || '',
        port: e.port || 22,
        aliases: [],
        discoveredBy: [],
        projectLabelHints: {},
      };
      grouped.set(id, g);
    }
    if (!g.aliases.includes(e.alias)) g.aliases.push(e.alias);
    if (agyRecent.has(e.alias) && !g.discoveredBy.includes('agy')) g.discoveredBy.push('agy');
    if (codexAliases.has(e.alias) && !g.discoveredBy.includes('codex')) g.discoveredBy.push('codex');
    if (projectLabelsByAlias.has(e.alias)) {
      Object.assign(g.projectLabelHints, projectLabelsByAlias.get(e.alias));
    }
  }

  const results = [];
  for (const g of grouped.values()) {
    if (g.discoveredBy.length === 0) g.discoveredBy.push('ssh_config');
    const preferred = pickPreferredAlias(g.aliases, codexAliases);
    results.push({
      id: g.id,
      label: preferred,
      sshAlias: preferred,
      hostName: g.hostName,
      user: g.user,
      port: g.port,
      aliases: g.aliases,
      discoveredBy: g.discoveredBy,
      projectLabelHints: g.projectLabelHints,
    });
  }

  // Sort: hosts used by AGY/Codex first, then alphabetically
  results.sort((a, b) => {
    const aUsed = a.discoveredBy.includes('agy') || a.discoveredBy.includes('codex') ? 0 : 1;
    const bUsed = b.discoveredBy.includes('agy') || b.discoveredBy.includes('codex') ? 0 : 1;
    if (aUsed !== bUsed) return aUsed - bUsed;
    return a.label.localeCompare(b.label);
  });

  return results;
}

function getRegistryPath(dataDir) {
  if (!dataDir) {
    return path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'cross-threads', 'remote-hosts.json');
  }
  return path.join(dataDir, 'remote-hosts.json');
}

function getCacheDir(dataDir) {
  if (!dataDir) {
    return path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'cross-threads', 'remote-cache');
  }
  return path.join(dataDir, 'remote-cache');
}

export function safeHostFilename(hostId) {
  return String(hostId || 'host').replace(/[^a-zA-Z0-9._-]/g, '_') + '.json';
}

export function loadHostRegistry(dataDir, options = {}) {
  const discovered = discoverSshHosts(options);
  const discById = new Map(discovered.map((h) => [h.id, h]));
  const regPath = getRegistryPath(dataDir);

  let stored = null;
  if (fs.existsSync(regPath)) {
    try {
      stored = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    } catch {
      stored = null;
    }
  }

  // First-time initialization: auto-enable hosts already connected in AGY or Codex
  if (!stored || !Array.isArray(stored.hosts)) {
    const initialEnabled = discovered
      .filter((h) => h.discoveredBy.includes('agy') || h.discoveredBy.includes('codex'))
      .map((h) => ({
        id: h.id,
        label: h.label,
        sshAlias: h.sshAlias,
        hostName: h.hostName,
        user: h.user,
        port: h.port,
        aliases: h.aliases,
        enabled: true,
        custom: false,
        remotePluginVersion: '',
        remoteCodexConfigured: false,
        lastSyncedAt: 0,
        lastError: '',
      }));
    stored = { version: 1, hosts: initialEnabled };
    if (initialEnabled.length > 0) {
      saveHostRegistry(dataDir, stored);
    }
  }

  // Merge fresh discovery metadata (new aliases, projectLabelHints) into stored hosts
  const storedById = new Map();
  const mergedHosts = [];
  for (const sh of stored.hosts) {
    const d = discById.get(sh.id);
    const aliases = Array.from(new Set([...(sh.aliases || []), ...(d?.aliases || []), sh.sshAlias].filter(Boolean)));
    const item = {
      ...sh,
      aliases,
      hostName: d?.hostName || sh.hostName || sh.sshAlias,
      user: d?.user || sh.user || '',
      port: d?.port || sh.port || 22,
      discoveredBy: d?.discoveredBy || (sh.custom ? ['custom'] : ['ssh_config']),
      projectLabelHints: d?.projectLabelHints || sh.projectLabelHints || {},
    };
    storedById.set(item.id, item);
    mergedHosts.push(item);
  }

  const available = discovered.filter((d) => !storedById.has(d.id));
  return {
    hosts: mergedHosts,
    available,
  };
}

export function saveHostRegistry(dataDir, registryObj) {
  const regPath = getRegistryPath(dataDir);
  try {
    fs.mkdirSync(path.dirname(regPath), { recursive: true });
    // Don't bloat registry file with dynamic projectLabelHints
    const clean = {
      version: 1,
      hosts: (registryObj.hosts || []).map(({ projectLabelHints, discoveredBy, ...rest }) => rest),
    };
    fs.writeFileSync(regPath, JSON.stringify(clean, null, 2), 'utf8');
  } catch {
    // non-fatal
  }
}

/**
 * Validate an SSH host alias or user@host[:port] target to prevent option/argument injection.
 */
export function assertValidSshTarget(target) {
  const s = String(target || '').trim();
  if (!s) throw new Error('SSH target must not be empty');
  if (s.startsWith('-')) {
    throw new Error(`Invalid SSH target (must not start with "-"): ${s}`);
  }
  if (!/^[A-Za-z0-9._@:[\]-]+$/.test(s)) {
    throw new Error(`Invalid SSH target characters: ${s}`);
  }
  return s;
}

export function upsertManagedHost(dataDir, hostInput, options = {}) {
  const reg = loadHostRegistry(dataDir, options);
  const target = assertValidSshTarget(hostInput.sshAlias || hostInput.id || '');

  // Check if target matches an already-discovered host
  const allKnown = [...reg.hosts, ...reg.available];
  let matched = allKnown.find(
    (h) => h.id === hostInput.id || h.id === target || h.sshAlias === target || (h.aliases || []).includes(target)
  );

  let hostRecord;
  if (matched) {
    hostRecord = {
      id: matched.id,
      label: (hostInput.label || matched.label || target).trim(),
      sshAlias: (hostInput.sshAlias || matched.sshAlias || target).trim(),
      hostName: matched.hostName || target,
      user: matched.user || '',
      port: matched.port || 22,
      aliases: Array.from(new Set([...(matched.aliases || []), target])),
      enabled: hostInput.enabled !== false,
      custom: Boolean(matched.custom),
      remotePluginVersion: hostInput.remotePluginVersion ?? matched.remotePluginVersion ?? '',
      remoteCodexConfigured: hostInput.remoteCodexConfigured ?? matched.remoteCodexConfigured ?? false,
      lastSyncedAt: hostInput.lastSyncedAt ?? matched.lastSyncedAt ?? 0,
      lastError: hostInput.lastError ?? matched.lastError ?? '',
    };
  } else {
    const m = target.match(/^([^@]+)@([^:]+)(?::(\d+))?$/);
    const user = m ? m[1] : '';
    const hostName = m ? m[2] : target;
    const port = m && m[3] ? Number(m[3]) : 22;
    const id = `${user ? user + '@' : ''}${hostName.toLowerCase()}:${port}`;
    hostRecord = {
      id,
      label: (hostInput.label || target).trim(),
      sshAlias: target,
      hostName,
      user,
      port,
      aliases: [target],
      enabled: hostInput.enabled !== false,
      custom: true,
      remotePluginVersion: '',
      remoteCodexConfigured: false,
      lastSyncedAt: 0,
      lastError: '',
    };
  }

  const idx = reg.hosts.findIndex((h) => h.id === hostRecord.id);
  if (idx >= 0) reg.hosts[idx] = { ...reg.hosts[idx], ...hostRecord };
  else reg.hosts.push(hostRecord);

  saveHostRegistry(dataDir, reg);
  return loadHostRegistry(dataDir, options);
}

export function removeManagedHost(dataDir, hostId, options = {}) {
  const reg = loadHostRegistry(dataDir, options);
  reg.hosts = reg.hosts.filter((h) => h.id !== hostId && h.sshAlias !== hostId && h.label !== hostId);
  saveHostRegistry(dataDir, reg);
  // Also remove cached index
  try {
    const cp = path.join(getCacheDir(dataDir), safeHostFilename(hostId));
    if (fs.existsSync(cp)) fs.rmSync(cp, { force: true });
  } catch {}
  return loadHostRegistry(dataDir, options);
}

export function saveHostCache(dataDir, hostId, payload) {
  const dir = getCacheDir(dataDir);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, safeHostFilename(hostId)), JSON.stringify(payload), 'utf8');
  } catch {
    // ignore
  }
}

export function loadHostCache(dataDir, hostId) {
  const p = path.join(getCacheDir(dataDir), safeHostFilename(hostId));
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}
