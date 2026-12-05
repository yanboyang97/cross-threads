import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getHomeDir } from './paths.mjs';

const sshGCache = new Map();

export function buildSshEnv() {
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

export function atomicWriteJsonFile(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`
  );
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
    } catch {}
    throw err;
  }
}

function globToRegExp(pattern, caseInsensitive = false) {
  const escaped = String(pattern || '').replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const regexStr = '^' + escaped.replace(/\*/g, '.*').replace(/\?/g, '.') + '$';
  return new RegExp(regexStr, caseInsensitive ? 'i' : '');
}

function matchPatternList(value, patterns, caseInsensitive = false) {
  let matchedPositive = false;
  for (const rawPat of patterns) {
    if (!rawPat) continue;
    const negated = rawPat.startsWith('!');
    const pat = negated ? rawPat.slice(1) : rawPat;
    if (!pat) continue;
    const hit = globToRegExp(pat, caseInsensitive).test(value);
    if (hit) {
      if (negated) return false;
      matchedPositive = true;
    }
  }
  return matchedPositive;
}

function splitSshTokens(str) {
  const tokens = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === quote) quote = '';
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function stripSshComment(rawLine) {
  let quote = '';
  for (let i = 0; i < rawLine.length; i++) {
    const ch = rawLine[i];
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return rawLine.slice(0, i).trim();
    }
  }
  return rawLine.trim();
}

function unquoteSshValue(val) {
  const s = String(val || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function expandIncludePattern(pattern, currentDir, sshDir, home) {
  const expanded = pattern.startsWith('~/') || pattern === '~'
    ? path.join(home, pattern.slice(1))
    : pattern.startsWith('~\\')
      ? path.join(home, pattern.slice(2))
      : pattern;

  const candidates = path.isAbsolute(expanded)
    ? [expanded]
    : Array.from(new Set([path.join(currentDir, expanded), path.join(sshDir, expanded)]));

  const results = [];
  for (const cand of candidates) {
    if (!cand.includes('*') && !cand.includes('?')) {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        results.push(cand);
        break;
      }
      continue;
    }
    const dir = path.dirname(cand);
    const basePat = path.basename(cand);
    if (!fs.existsSync(dir)) continue;
    try {
      const re = globToRegExp(basePat, process.platform === 'win32');
      const matched = fs
        .readdirSync(dir)
        .filter((name) => re.test(name))
        .sort()
        .map((name) => path.join(dir, name))
        .filter((full) => {
          try {
            return fs.statSync(full).isFile();
          } catch {
            return false;
          }
        });
      if (matched.length > 0) {
        results.push(...matched);
        break;
      }
    } catch {
      // ignore unreadable include dir
    }
  }
  return results;
}

function parseMatchClause(val) {
  const tokens = splitSshTokens(val);
  if (tokens.length === 0) return { kind: 'match', dynamic: true };
  if (tokens.length === 1 && tokens[0].toLowerCase() === 'all') {
    return { kind: 'match', matchAll: true, dynamic: false };
  }
  const criteria = [];
  let i = 0;
  while (i < tokens.length) {
    let tok = tokens[i];
    let negated = false;
    if (tok === '!') {
      negated = true;
      i++;
      tok = tokens[i] || '';
    } else if (tok.startsWith('!')) {
      negated = true;
      tok = tok.slice(1);
    }
    const lower = tok.toLowerCase();
    if ((lower === 'host' || lower === 'originalhost') && i + 1 < tokens.length) {
      const arg = tokens[i + 1];
      criteria.push({
        type: lower,
        negated,
        patterns: arg.split(',').filter(Boolean),
      });
      i += 2;
      continue;
    }
    return { kind: 'match', dynamic: true };
  }
  return { kind: 'match', criteria, dynamic: false };
}

function blockMatchesAlias(block, alias, currentHostName) {
  if (block.kind === 'top') return true;
  if (block.kind === 'host') {
    return matchPatternList(alias, block.patterns || [], false);
  }
  if (block.kind === 'match') {
    if (block.dynamic) return false;
    if (block.matchAll) return true;
    for (const c of block.criteria || []) {
      const target = c.type === 'originalhost' ? alias : (currentHostName || alias);
      const hit = matchPatternList(target, c.patterns, true);
      if (c.negated ? hit : !hit) return false;
    }
    return true;
  }
  return false;
}

function parseSshConfigBlocks(cfgPath, home) {
  const blocks = [];
  const concreteAliases = [];
  const seenAliases = new Set();
  const visitedFiles = [];
  const sshDir = path.join(home, '.ssh');
  let hasDynamicMatch = false;

  function readConfigFile(filePath, stack, parentCondition) {
    const resolved = path.resolve(filePath);
    if (stack.has(resolved) || !fs.existsSync(resolved)) return;
    const nextStack = new Set(stack);
    nextStack.add(resolved);

    let raw = '';
    try {
      const st = fs.statSync(resolved);
      visitedFiles.push(`${resolved}:${st.mtimeMs}:${st.size}`);
      raw = fs.readFileSync(resolved, 'utf8');
    } catch {
      return;
    }

    let currentBlock = {
      kind: 'top',
      parentCondition: parentCondition || null,
      options: [],
    };
    blocks.push(currentBlock);

    for (const rawLine of raw.split(/\r?\n/)) {
      const line = stripSshComment(rawLine);
      if (!line) continue;

      const m = line.match(/^(\S+)(?:\s*=\s*|\s+)(.+)$/);
      if (!m) continue;
      const key = m[1].toLowerCase();
      const rawVal = m[2].trim();
      const val = unquoteSshValue(rawVal);

      if (key === 'include') {
        const incDir = path.dirname(resolved);
        const cond = currentBlock.kind === 'top' ? parentCondition : currentBlock;
        for (const pat of splitSshTokens(rawVal)) {
          for (const target of expandIncludePattern(pat, incDir, sshDir, home)) {
            readConfigFile(target, nextStack, cond);
          }
        }
        continue;
      }

      if (key === 'host') {
        const patterns = splitSshTokens(rawVal);
        for (const p of patterns) {
          if (p && !p.includes('*') && !p.includes('?') && !p.startsWith('!') && !seenAliases.has(p)) {
            seenAliases.add(p);
            concreteAliases.push(p);
          }
        }
        currentBlock = {
          kind: 'host',
          patterns,
          parentCondition: parentCondition || null,
          options: [],
        };
        blocks.push(currentBlock);
        continue;
      }

      if (key === 'match') {
        const parsedMatch = parseMatchClause(rawVal);
        if (parsedMatch.dynamic) hasDynamicMatch = true;
        currentBlock = {
          ...parsedMatch,
          parentCondition: parentCondition || null,
          options: [],
        };
        blocks.push(currentBlock);
        continue;
      }

      currentBlock.options.push({ key, val, rawVal });
    }
  }

  readConfigFile(cfgPath, new Set(), null);
  const configFingerprint = visitedFiles.join('|');
  return { blocks, concreteAliases, hasDynamicMatch, configFingerprint };
}

function expandSshPercentTokens(str, { alias, hostName, port, user }) {
  if (!str) return '';
  return String(str).replace(/%%|%[hprn]/g, (tok) => {
    switch (tok) {
      case '%%': return '%';
      case '%h': return hostName || alias || '';
      case '%n': return alias || '';
      case '%p': return String(port || 22);
      case '%r': return user || '';
      default: return tok;
    }
  });
}

function normalizeSshNone(val) {
  const s = String(val || '').trim();
  if (!s || s.toLowerCase() === 'none') return '';
  return s;
}

function normalizeProxyCommand(rawCmd, ctx) {
  const clean = normalizeSshNone(rawCmd);
  if (!clean) return '';
  return expandSshPercentTokens(clean, ctx).replace(/\s+/g, ' ').trim();
}

function querySshG(cfgPath, alias, configFingerprint = '') {
  if (!cfgPath || !alias || alias.startsWith('-')) return null;
  let fp = configFingerprint;
  if (!fp) {
    try {
      const st = fs.statSync(cfgPath);
      fp = `${path.resolve(cfgPath)}:${st.mtimeMs}:${st.size}`;
    } catch {
      return null;
    }
  }
  const cacheKey = `${fp}|${alias}`;
  const cached = sshGCache.get(cacheKey);
  if (cached) {
    // Re-try transient failures after 30s; keep valid results cached until config fingerprint changes
    if (cached.ok || Date.now() - cached.at < 30000) {
      return cached.value;
    }
  }

  try {
    const out = execFileSync('ssh', ['-G', '-F', cfgPath, '--', alias], {
      encoding: 'utf8',
      timeout: 1500,
      windowsHide: true,
      env: buildSshEnv(),
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const map = {};
    for (const ln of out.split(/\r?\n/)) {
      const idx = ln.indexOf(' ');
      if (idx <= 0) continue;
      const k = ln.slice(0, idx).toLowerCase();
      const v = ln.slice(idx + 1).trim();
      if (!(k in map)) map[k] = v;
    }
    sshGCache.set(cacheKey, { ok: true, value: map, at: Date.now() });
    return map;
  } catch {
    sshGCache.set(cacheKey, { ok: false, value: null, at: Date.now() });
    return null;
  }
}

function parseJumpHopSpec(rawHop) {
  let hop = String(rawHop || '').trim();
  if (!hop) return null;
  if (hop.toLowerCase().startsWith('ssh://')) {
    hop = hop.slice(6);
  }
  let user = '';
  const atIdx = hop.lastIndexOf('@');
  if (atIdx > 0) {
    user = hop.slice(0, atIdx).trim();
    hop = hop.slice(atIdx + 1).trim();
  }
  let host = hop;
  let port = 0;
  const bracketMatch = hop.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (bracketMatch) {
    host = bracketMatch[1];
    port = bracketMatch[2] ? Number(bracketMatch[2]) : 0;
  } else {
    const colonIdx = hop.lastIndexOf(':');
    if (colonIdx > 0 && hop.indexOf(':') === colonIdx && /^\d+$/.test(hop.slice(colonIdx + 1))) {
      host = hop.slice(0, colonIdx);
      port = Number(hop.slice(colonIdx + 1));
    }
  }
  return { user, host, port };
}

function evaluateAliasFromBlocks(alias, parsedConfig, options = {}) {
  const { blocks, hasDynamicMatch } = parsedConfig;
  const fields = {
    hostName: undefined,
    user: undefined,
    port: undefined,
    proxyJump: undefined,
    proxyCommand: undefined,
    hostKeyAlias: undefined,
    bindAddress: undefined,
    bindInterface: undefined,
  };

  function conditionApplies(block) {
    if (block.parentCondition && !conditionApplies(block.parentCondition)) return false;
    return blockMatchesAlias(block, alias, fields.hostName || alias);
  }

  for (const block of blocks) {
    if (!conditionApplies(block)) continue;
    for (const { key, val } of block.options) {
      if (key === 'hostname' && fields.hostName === undefined) fields.hostName = val;
      else if (key === 'user' && fields.user === undefined) fields.user = val;
      else if (key === 'port' && fields.port === undefined) fields.port = Number(val) || 22;
      else if (key === 'proxyjump' && fields.proxyJump === undefined) fields.proxyJump = val;
      else if (key === 'proxycommand' && fields.proxyCommand === undefined) fields.proxyCommand = val;
      else if (key === 'hostkeyalias' && fields.hostKeyAlias === undefined) fields.hostKeyAlias = val;
      else if (key === 'bindaddress' && fields.bindAddress === undefined) fields.bindAddress = val;
      else if (key === 'bindinterface' && fields.bindInterface === undefined) fields.bindInterface = val;
    }
  }

  let opaqueRoute = false;
  if (hasDynamicMatch) {
    const sshG =
      options.useSshG === false
        ? null
        : querySshG(options.resolvedConfigPath, alias, parsedConfig.configFingerprint || '');
    if (sshG) {
      if (sshG.hostname) fields.hostName = sshG.hostname;
      let localUser = '';
      try {
        localUser = os.userInfo().username || '';
      } catch {
        localUser = '';
      }
      if (sshG.user && fields.user === undefined && sshG.user !== localUser) {
        fields.user = sshG.user;
      } else if (sshG.user && fields.user !== undefined) {
        fields.user = sshG.user;
      }
      if (sshG.port) fields.port = Number(sshG.port) || 22;
      fields.proxyJump = sshG.proxyjump;
      fields.proxyCommand = sshG.proxycommand;
      fields.hostKeyAlias = sshG.hostkeyalias;
      fields.bindAddress = sshG.bindaddress;
      fields.bindInterface = sshG.bindinterface;
    } else {
      opaqueRoute = true;
    }
  }

  const hostName = fields.hostName
    ? expandSshPercentTokens(fields.hostName, { alias, hostName: alias, port: fields.port || 22, user: fields.user || '' })
    : alias;
  const user = fields.user || '';
  const port = Number(fields.port) || 22;
  const proxyJump = normalizeSshNone(fields.proxyJump);
  const proxyCommand = normalizeProxyCommand(fields.proxyCommand, { alias, hostName, port, user });
  const hostKeyAlias = normalizeSshNone(fields.hostKeyAlias);
  const bindAddress = normalizeSshNone(fields.bindAddress);
  const bindInterface = normalizeSshNone(fields.bindInterface);

  return {
    alias,
    hostName,
    user,
    port,
    proxyJump,
    proxyCommand,
    hostKeyAlias,
    bindAddress,
    bindInterface,
    opaqueRoute,
  };
}

function resolveProxyJumpChain(proxyJump, parsedConfig, options, visited = new Set()) {
  const clean = normalizeSshNone(proxyJump);
  if (!clean) return [];
  const hops = clean.split(',').map((s) => s.trim()).filter(Boolean);
  const resolvedHops = [];

  for (const rawHop of hops) {
    const spec = parseJumpHopSpec(rawHop);
    if (!spec || !spec.host) continue;
    const hopKey = spec.host.toLowerCase();
    if (visited.has(hopKey)) {
      resolvedHops.push({ host: hopKey, user: spec.user.toLowerCase(), port: spec.port || 22, cycle: true });
      continue;
    }
    const nextVisited = new Set(visited);
    nextVisited.add(hopKey);

    const cfg = parsedConfig
      ? evaluateAliasFromBlocks(spec.host, parsedConfig, options)
      : null;

    const effUser = (spec.user || cfg?.user || '').toLowerCase();
    const effHost = (cfg?.hostName || spec.host).toLowerCase();
    const effPort = spec.port || cfg?.port || 22;
    const hopObj = {
      target: `${effUser ? effUser + '@' : ''}${effHost}:${effPort}`,
    };
    if (cfg?.proxyJump) {
      hopObj.proxyJump = resolveProxyJumpChain(cfg.proxyJump, parsedConfig, options, nextVisited);
    }
    if (cfg?.proxyCommand) hopObj.proxyCommand = cfg.proxyCommand;
    if (cfg?.hostKeyAlias) hopObj.hostKeyAlias = cfg.hostKeyAlias.toLowerCase();
    if (cfg?.bindAddress) hopObj.bindAddress = cfg.bindAddress.toLowerCase();
    if (cfg?.bindInterface) hopObj.bindInterface = cfg.bindInterface.toLowerCase();
    if (cfg?.opaqueRoute) hopObj.opaqueAlias = spec.host;
    resolvedHops.push(hopObj);
  }

  return resolvedHops;
}

function buildRouteDescriptor(entry, parsedConfig, options) {
  const route = {};
  const proxyJumpHops = entry.proxyJump
    ? resolveProxyJumpChain(entry.proxyJump, parsedConfig, options, new Set([entry.alias.toLowerCase()]))
    : [];
  if (proxyJumpHops.length > 0) route.proxyJump = proxyJumpHops;
  if (entry.proxyCommand) route.proxyCommand = entry.proxyCommand;
  if (entry.hostKeyAlias) route.hostKeyAlias = entry.hostKeyAlias.toLowerCase();
  if (entry.bindAddress) route.bindAddress = entry.bindAddress.toLowerCase();
  if (entry.bindInterface) route.bindInterface = entry.bindInterface.toLowerCase();
  if (entry.opaqueRoute) route.opaqueAlias = entry.alias;

  const keys = Object.keys(route);
  if (keys.length === 0) {
    return { isDirect: true, route: null, slug: '', hash: '', summary: '' };
  }

  const hash = crypto.createHash('sha256').update(JSON.stringify(route)).digest('hex').slice(0, 8);
  let rawSlug = 'proxy';
  let summary = '';
  if (entry.proxyJump) {
    rawSlug = entry.proxyJump.split(',')[0].trim();
    summary = `ProxyJump ${entry.proxyJump}`;
  } else if (entry.proxyCommand) {
    rawSlug = 'proxycmd';
    summary = `ProxyCommand ${entry.proxyCommand}`;
  } else if (entry.hostKeyAlias) {
    rawSlug = entry.hostKeyAlias;
    summary = `HostKeyAlias ${entry.hostKeyAlias}`;
  } else if (entry.bindInterface || entry.bindAddress) {
    rawSlug = entry.bindInterface || entry.bindAddress;
    summary = `Bind ${rawSlug}`;
  } else if (entry.opaqueRoute) {
    rawSlug = entry.alias;
    summary = `Match ${entry.alias}`;
  }
  const slug = rawSlug.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'route';
  return { isDirect: false, route, slug, hash, summary };
}

/**
 * Parse ~/.ssh/config into concrete host definitions (evaluating wildcard Host/Match
 * rules, Include globs, ProxyJump, ProxyCommand, and routing directives with OpenSSH
 * first-match-wins semantics).
 */
export function parseSshConfig(options = {}) {
  const home = options.homeDir || getHomeDir();
  const cfgPath = options.sshConfigPath || path.join(home, '.ssh', 'config');
  if (!fs.existsSync(cfgPath)) return [];

  const parsed = parseSshConfigBlocks(cfgPath, home);
  const evalOpts = { ...options, resolvedConfigPath: cfgPath };
  return parsed.concreteAliases.map((alias) => {
    const entry = evaluateAliasFromBlocks(alias, parsed, evalOpts);
    const routeDesc = buildRouteDescriptor(entry, parsed, evalOpts);
    return {
      ...entry,
      routeKey: routeDesc.isDirect ? '' : `${routeDesc.slug}-${routeDesc.hash}`,
      routeSummary: routeDesc.summary,
    };
  });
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
  const base = `${user ? user + '@' : ''}${hostName}:${port}`;
  if (entry.routeKey) {
    return `${base}--via-${entry.routeKey}`;
  }
  return base;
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
 * deduplicating ONLY aliases whose effective connection endpoint AND route match.
 */
export function discoverSshHosts(options = {}) {
  const home = options.homeDir || getHomeDir();
  const cfgPath = options.sshConfigPath || path.join(home, '.ssh', 'config');
  const hasCfg = fs.existsSync(cfgPath);
  const parsedConfig = hasCfg ? parseSshConfigBlocks(cfgPath, home) : null;
  const evalOpts = { ...options, resolvedConfigPath: hasCfg ? cfgPath : '' };

  const resolveEntry = (alias) => {
    if (parsedConfig) {
      const entry = evaluateAliasFromBlocks(alias, parsedConfig, evalOpts);
      const routeDesc = buildRouteDescriptor(entry, parsedConfig, evalOpts);
      return {
        ...entry,
        routeKey: routeDesc.isDirect ? '' : `${routeDesc.slug}-${routeDesc.hash}`,
        routeSummary: routeDesc.summary,
      };
    }
    const m = alias.match(/^([^@]+)@([^:]+)(?::(\d+))?$/);
    return {
      alias,
      user: m ? m[1] : '',
      hostName: m ? m[2] : alias,
      port: m && m[3] ? Number(m[3]) : 22,
      proxyJump: '',
      proxyCommand: '',
      hostKeyAlias: '',
      bindAddress: '',
      bindInterface: '',
      routeKey: '',
      routeSummary: '',
    };
  };

  const sshEntries = parsedConfig
    ? parsedConfig.concreteAliases.map((alias) => resolveEntry(alias))
    : [];
  const agyRecent = new Set(readAgyRecentSshHosts(options));
  const { connections: codexConns, projectLabelsByAlias } = readCodexRemoteState(options);
  const codexAliases = new Set(codexConns.map((c) => c.alias));

  const byAlias = new Map(sshEntries.map((e) => [e.alias, e]));

  // Ensure any AGY / Codex alias not explicitly listed as a concrete Host still resolves against wildcard rules
  for (const a of [...agyRecent, ...codexAliases]) {
    if (!byAlias.has(a)) {
      const m = a.match(/^([^@]+)@([^:]+)(?::(\d+))?$/);
      const baseAlias = m ? m[2] : a;
      const entry = resolveEntry(baseAlias);
      entry.alias = a;
      if (m && m[1]) entry.user = m[1];
      if (m && m[3]) entry.port = Number(m[3]);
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
        proxyJump: e.proxyJump || '',
        proxyCommand: e.proxyCommand || '',
        hostKeyAlias: e.hostKeyAlias || '',
        routeSummary: e.routeSummary || '',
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
      proxyJump: g.proxyJump,
      proxyCommand: g.proxyCommand,
      hostKeyAlias: g.hostKeyAlias,
      routeSummary: g.routeSummary,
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
  const discByAlias = new Map();
  for (const d of discovered) {
    for (const al of d.aliases || [d.sshAlias]) {
      if (al) discByAlias.set(al.toLowerCase(), d);
    }
  }
  const regPath = getRegistryPath(dataDir);

  let stored = null;
  let registryExists = false;
  let registryCorrupt = false;
  if (fs.existsSync(regPath)) {
    registryExists = true;
    try {
      const parsed = JSON.parse(fs.readFileSync(regPath, 'utf8'));
      if (parsed && Array.isArray(parsed.hosts)) {
        stored = parsed;
      } else {
        registryCorrupt = true;
      }
    } catch {
      registryCorrupt = true;
    }
  }

  // NEVER silently overwrite or auto-enable hosts when an existing registry file is corrupt/truncated!
  if (registryCorrupt) {
    try {
      process.stderr.write(`[cross-threads] Warning: failed to parse ${regPath}; refusing to reset host registry.\n`);
    } catch {}
    return {
      hosts: [],
      available: discovered,
      registryError: `主机注册表文件损坏或无法解析，已拒绝自动重置以保护禁用/自定义配置: ${regPath}`,
    };
  }

  // First-time initialization (strictly when remote-hosts.json does not exist yet):
  // auto-enable hosts already connected in AGY or Codex
  if (!registryExists || !stored) {
    const initialEnabled = discovered
      .filter((h) => h.discoveredBy.includes('agy') || h.discoveredBy.includes('codex'))
      .map((h) => ({
        id: h.id,
        label: h.label,
        sshAlias: h.sshAlias,
        hostName: h.hostName,
        user: h.user,
        port: h.port,
        proxyJump: h.proxyJump || '',
        proxyCommand: h.proxyCommand || '',
        hostKeyAlias: h.hostKeyAlias || '',
        routeSummary: h.routeSummary || '',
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

  // Merge fresh discovery metadata (new aliases, route metadata, projectLabelHints) into stored hosts
  // while pruning any stale alias that now belongs to a different discovered route/host.
  const storedById = new Map();
  const mergedHosts = [];
  for (const sh of stored.hosts) {
    let d = discById.get(sh.id);
    let resolvedId = sh.id;
    if (!d && sh.sshAlias) {
      const byAlias = discByAlias.get(String(sh.sshAlias).toLowerCase());
      if (byAlias && !storedById.has(byAlias.id)) {
        d = byAlias;
        resolvedId = byAlias.id;
      }
    }

    const safeStoredAliases = (sh.aliases || []).filter((al) => {
      if (!al) return false;
      const owner = discByAlias.get(String(al).toLowerCase());
      return !owner || owner.id === resolvedId;
    });

    const aliases = Array.from(
      new Set([...safeStoredAliases, ...(d?.aliases || []), sh.sshAlias].filter(Boolean))
    );
    const item = {
      ...sh,
      id: resolvedId,
      aliases,
      hostName: d?.hostName || sh.hostName || sh.sshAlias,
      user: d?.user ?? sh.user ?? '',
      port: d?.port || sh.port || 22,
      proxyJump: d?.proxyJump ?? sh.proxyJump ?? '',
      proxyCommand: d?.proxyCommand ?? sh.proxyCommand ?? '',
      hostKeyAlias: d?.hostKeyAlias ?? sh.hostKeyAlias ?? '',
      routeSummary: d?.routeSummary ?? sh.routeSummary ?? '',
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
    // Don't bloat registry file with dynamic projectLabelHints
    const clean = {
      version: 1,
      hosts: (registryObj.hosts || []).map(({ projectLabelHints, discoveredBy, ...rest }) => rest),
    };
    atomicWriteJsonFile(regPath, JSON.stringify(clean, null, 2));
  } catch {
    // non-fatal
  }
}

/**
 * Patch status-only fields (lastSyncedAt, lastError, remotePluginVersion, remoteCodexConfigured)
 * for an existing managed host without EVER re-adding a removed host or re-enabling a disabled host.
 */
export function updateManagedHostStatus(dataDir, hostId, patch = {}, { requireEnabled = false, options = {} } = {}) {
  const reg = loadHostRegistry(dataDir, options);
  if (reg.registryError) return { updated: false, host: null };
  const idx = reg.hosts.findIndex((h) => h.id === hostId);
  if (idx < 0) return { updated: false, host: null };
  const existing = reg.hosts[idx];
  if (requireEnabled && existing.enabled !== true) {
    return { updated: false, host: existing };
  }
  const allowedStatusFields = ['lastSyncedAt', 'lastError', 'remotePluginVersion', 'remoteCodexConfigured'];
  const next = { ...existing };
  for (const field of allowedStatusFields) {
    if (patch[field] !== undefined) {
      next[field] = patch[field];
    }
  }
  reg.hosts[idx] = next;
  saveHostRegistry(dataDir, reg);
  return { updated: true, host: next };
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
  const allKnown = [...reg.hosts, ...reg.available];
  const rawId = String(hostInput.id || '').trim();
  const rawAlias = String(hostInput.sshAlias || '').trim();

  // Match in strict specificity order: exact id -> exact sshAlias -> alias membership
  let matched =
    (rawId && allKnown.find((h) => h.id === rawId)) ||
    (rawAlias && allKnown.find((h) => h.id === rawAlias)) ||
    (rawAlias && allKnown.find((h) => h.sshAlias === rawAlias)) ||
    (rawAlias && allKnown.find((h) => (h.aliases || []).includes(rawAlias))) ||
    (rawId && allKnown.find((h) => h.sshAlias === rawId)) ||
    (rawId && allKnown.find((h) => (h.aliases || []).includes(rawId))) ||
    null;

  const target = assertValidSshTarget(rawAlias || matched?.sshAlias || rawId);

  let hostRecord;
  if (matched) {
    const resolvedAlias = rawAlias || matched.sshAlias || target;
    hostRecord = {
      id: matched.id,
      label: (hostInput.label || matched.label || resolvedAlias).trim(),
      sshAlias: resolvedAlias.trim(),
      hostName: matched.hostName || resolvedAlias,
      user: matched.user || '',
      port: matched.port || 22,
      proxyJump: matched.proxyJump || '',
      proxyCommand: matched.proxyCommand || '',
      hostKeyAlias: matched.hostKeyAlias || '',
      routeSummary: matched.routeSummary || '',
      aliases: Array.from(new Set([...(matched.aliases || []), resolvedAlias])),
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
      proxyJump: '',
      proxyCommand: '',
      hostKeyAlias: '',
      routeSummary: '',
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
  const removedIds = new Set([hostId]);
  // Match strictly by exact `id` first; only fall back to exact `sshAlias` when no exact `id` exists.
  // Never delete multiple hosts sharing a display `label`.
  const hasExactId = reg.hosts.some((h) => h.id === hostId);
  reg.hosts = reg.hosts.filter((h) => {
    const hit = hasExactId ? h.id === hostId : h.sshAlias === hostId;
    if (hit) removedIds.add(h.id);
    return !hit;
  });
  saveHostRegistry(dataDir, reg);
  // Also remove cached index
  for (const rid of removedIds) {
    try {
      const cp = path.join(getCacheDir(dataDir), safeHostFilename(rid));
      if (fs.existsSync(cp)) fs.rmSync(cp, { force: true });
    } catch {}
  }
  return loadHostRegistry(dataDir, options);
}

export function saveHostCache(dataDir, hostId, payload) {
  const dir = getCacheDir(dataDir);
  try {
    atomicWriteJsonFile(path.join(dir, safeHostFilename(hostId)), JSON.stringify(payload));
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
