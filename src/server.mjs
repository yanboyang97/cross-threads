import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';

import {
  assertSafeExportDir,
  exportThreadDocument,
  getDefaultExportDir,
  pickExportDirectoryDialog,
} from './exporter.mjs';
import {
  formatLinkedFileForAgent,
  isSafeAllowedReadRoot,
  openLocalTarget,
  readLocalLinkedFile,
} from './fileReader.mjs';
import { normalizeFsPath, pathKey, uriToLocalPath } from './paths.mjs';
import { ensureSqliteReady } from './sqliteCompat.mjs';
import {
  loadHostCache,
  loadHostRegistry,
  removeManagedHost,
  upsertManagedHost,
} from './sshHosts.mjs';
import {
  deployRemoteHost,
  explainHostAccessError,
  readRemoteLinkedFile,
  readRemoteThread,
  resolveEnabledHost,
  searchRemoteHost,
  syncRemoteHost,
  uninstallRemoteHost,
} from './sshRemote.mjs';
import {
  buildUnifiedIndex,
  listUnifiedThreads,
  matchProjectKey,
  readUnifiedThread,
  searchUnifiedThreads,
} from './unifiedIndex.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const APP_URI = 'ui://cross-threads/app.html';
const VERSION = '0.5.4';

function parseCliArgs(argv) {
  const args = { dataDir: '', localOnly: false, smokeTest: false, allowedDirs: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--local-only') {
      args.localOnly = true;
    } else if (a === '--smoke-test') {
      args.smokeTest = true;
    } else if (a.startsWith('--data_dir=')) {
      args.dataDir = a.slice('--data_dir='.length);
    } else if (a === '--data_dir' && argv[i + 1]) {
      args.dataDir = argv[++i];
    } else if (a.startsWith('--allowed_dir=')) {
      const v = a.slice('--allowed_dir='.length).trim();
      if (v) args.allowedDirs.push(v);
    } else if (a === '--allowed_dir' && argv[i + 1]) {
      const v = String(argv[++i] || '').trim();
      if (v) args.allowedDirs.push(v);
    }
  }
  return args;
}

function sanitizeAllowedReadDirsMap(raw, options = {}) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [hostKey, dirs] of Object.entries(raw)) {
    const hk = String(hostKey || '').trim();
    if (!hk || !Array.isArray(dirs)) continue;
    const seen = new Set();
    const cleaned = [];
    for (const d of dirs) {
      const s = String(d || '').trim();
      if (!s) continue;
      if (hk === 'local') {
        if (!isSafeAllowedReadRoot(s, { homeDir: options.homeDir || '', allowGeminiBrain: true })) {
          if (options.strict) {
            throw new Error(`出于安全策略，禁止将敏感或根目录加入允许读取白名单: ${s}`);
          }
          continue;
        }
      } else {
        // Remote POSIX root basic safety check (remote Python also re-checks realpath)
        const slash = s.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
        const lower = slash.toLowerCase();
        const segs = lower.split('/').filter(Boolean);
        const badSeg = segs.some((seg) => ['.ssh', '.aws', '.gnupg', '.kube', '.docker', '.azure', '.codex', '.git'].includes(seg));
        if (lower === '/' || lower === '~' || /^\/(?:etc|dev|proc|sys|boot|root)(?:\/|$)/.test(lower) || badSeg) {
          if (options.strict) {
            throw new Error(`出于安全策略，禁止将敏感或根目录加入远端允许读取白名单: ${s}`);
          }
          continue;
        }
      }
      const dedupKey = hk === 'local' ? pathKey(s) : s;
      if (dedupKey && !seen.has(dedupKey)) {
        seen.add(dedupKey);
        cleaned.push(s);
      }
    }
    if (cleaned.length) out[hk] = cleaned;
  }
  return out;
}

function resolvePluginRootDir() {
  // When running from `<pluginRoot>/dist/server.mjs`, parent is `<pluginRoot>`
  const parent = path.resolve(__dirname, '..');
  if (fs.existsSync(path.join(parent, 'plugin.json'))) return parent;
  const userPlugin = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'cross-threads');
  if (fs.existsSync(path.join(userPlugin, 'plugin.json'))) return userPlugin;
  return parent;
}

function getPrefsPath(dataDir) {
  const base = dataDir || path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'cross-threads');
  return path.join(base, 'prefs.json');
}

function loadPrefs(dataDir, options = {}) {
  const p = getPrefsPath(dataDir);
  const defaults = {
    source: 'all',
    includeCommentary: false,
    expandedProjects: null,
    collapsedHosts: [],
    exportDir: '',
    allowedReadDirs: {},
  };
  if (!p || !fs.existsSync(p)) return defaults;
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    return {
      source: parsed.source === 'agy' || parsed.source === 'codex' ? parsed.source : 'all',
      includeCommentary: Boolean(parsed.includeCommentary),
      expandedProjects: Array.isArray(parsed.expandedProjects) ? parsed.expandedProjects : null,
      collapsedHosts: Array.isArray(parsed.collapsedHosts) ? parsed.collapsedHosts : [],
      exportDir: typeof parsed.exportDir === 'string' ? parsed.exportDir.trim() : '',
      allowedReadDirs: sanitizeAllowedReadDirsMap(parsed.allowedReadDirs, options),
    };
  } catch {
    return defaults;
  }
}

function savePrefs(dataDir, patch, options = {}) {
  const current = loadPrefs(dataDir, options);
  let nextExportDir = current.exportDir;
  if (typeof patch.exportDir === 'string') {
    const trimmed = patch.exportDir.trim();
    nextExportDir = trimmed ? assertSafeExportDir(trimmed, { homeDir: options.homeDir || '' }) : '';
  }
  let nextAllowedReadDirs = current.allowedReadDirs;
  if (patch.allowedReadDirs && typeof patch.allowedReadDirs === 'object' && !Array.isArray(patch.allowedReadDirs)) {
    nextAllowedReadDirs = sanitizeAllowedReadDirsMap(patch.allowedReadDirs, { ...options, strict: true });
  }
  const next = {
    source: patch.source === 'agy' || patch.source === 'codex' || patch.source === 'all' ? patch.source : current.source,
    includeCommentary: typeof patch.includeCommentary === 'boolean' ? patch.includeCommentary : current.includeCommentary,
    expandedProjects: Array.isArray(patch.expandedProjects) ? patch.expandedProjects : current.expandedProjects,
    collapsedHosts: Array.isArray(patch.collapsedHosts) ? patch.collapsedHosts : current.collapsedHosts,
    exportDir: nextExportDir,
    allowedReadDirs: nextAllowedReadDirs,
  };
  const p = getPrefsPath(dataDir);
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(next, null, 2), 'utf8');
  } catch {
    // non-fatal
  }
  return next;
}

function loadAppHtml() {
  const envPath = process.env.CROSS_THREADS_APP_HTML;
  const candidates = [
    envPath,
    path.join(__dirname, 'app.html'),
    path.join(__dirname, '..', 'dist', 'app.html'),
  ].filter(Boolean);

  for (const c of candidates) {
    if (fs.existsSync(c)) {
      return fs.readFileSync(c, 'utf8');
    }
  }
  return '<!doctype html><html><body><h3>cross-threads UI bundle missing. Run npm run build.</h3></body></html>';
}

function compactThreadForTree(t, hostId = 'local', hostLabel = '本机') {
  return {
    uid: t.uid,
    hostId: t.hostId || hostId,
    hostLabel: t.hostLabel || hostLabel,
    source: t.source,
    id: t.id,
    title: t.title,
    projectKey: t.projectKey,
    projectName: t.projectName,
    projectPath: t.projectPath,
    threadCwd: t.threadCwd || t.projectPath || '',
    updatedAt: t.updatedAt,
    createdAt: t.createdAt,
    archived: Boolean(t.archived),
    hasTranscript: Boolean(t.hasTranscript),
    matchType: t.matchType || '',
    snippet: t.snippet ? t.snippet.slice(0, 180) : '',
  };
}

function decorateLocalProjects(projects) {
  return projects.map((p) => ({
    ...p,
    hostId: 'local',
    hostLabel: '本机',
  }));
}

function parseThreadIdentifier(args = {}) {
  let host = args.host || args.hostId || '';
  let source = args.source || '';
  let id = String(args.id || '').trim();

  // Support `conversation://<id>` (AGY native) and `thread://<source>/<id>`
  const convMatch = id.match(/^conversation:\/\/([A-Za-z0-9._-]+)$/i);
  if (convMatch) {
    source = source || 'agy';
    id = convMatch[1];
    return { host, source, id };
  }
  const threadUriMatch = id.match(/^thread:\/\/(agy|codex)\/([A-Za-z0-9._-]+)$/i);
  if (threadUriMatch) {
    source = source || threadUriMatch[1].toLowerCase();
    id = threadUriMatch[2];
    return { host, source, id };
  }

  // Support `ssh:<hostId>:<source>:<threadId>`
  if (id.startsWith('ssh:')) {
    const rest = id.slice(4);
    const agyIdx = rest.lastIndexOf(':agy:');
    const codexIdx = rest.lastIndexOf(':codex:');
    const splitIdx = Math.max(agyIdx, codexIdx);
    if (splitIdx > 0) {
      host = host || rest.slice(0, splitIdx);
      const after = rest.slice(splitIdx + 1);
      const colon = after.indexOf(':');
      source = source || after.slice(0, colon);
      id = after.slice(colon + 1);
    }
  } else if (!source && id.includes(':')) {
    const colon = id.indexOf(':');
    const maybeSrc = id.slice(0, colon);
    if (maybeSrc === 'agy' || maybeSrc === 'codex') {
      source = maybeSrc;
      id = id.slice(colon + 1);
    }
  }

  return { host, source, id };
}

function collectCachedRemoteData(dataDir, { source = 'all', query = '', hostFilter = '' } = {}, options = {}) {
  const reg = loadHostRegistry(dataDir, options);
  const enabledHosts = reg.hosts.filter((h) => h.enabled);
  const remoteGroups = [];
  const qLower = (query || '').trim().toLowerCase();

  for (const h of enabledHosts) {
    if (hostFilter && hostFilter !== 'all') {
      const hf = hostFilter.toLowerCase();
      const hit =
        h.id.toLowerCase() === hf ||
        h.sshAlias.toLowerCase() === hf ||
        h.label.toLowerCase() === hf ||
        (h.aliases || []).some((a) => a.toLowerCase() === hf);
      if (!hit) continue;
    }

    const cached = loadHostCache(dataDir, h.id);
    let threads = cached?.threads || [];
    if (source !== 'all') {
      threads = threads.filter((t) => t.source === source);
    }
    if (qLower) {
      threads = threads.filter(
        (t) =>
          (t.title || '').toLowerCase().includes(qLower) ||
          (t.preview || '').toLowerCase().includes(qLower) ||
          (t.projectName || '').toLowerCase().includes(qLower) ||
          (t.id || '').toLowerCase().includes(qLower)
      );
    }
    remoteGroups.push({
      host: {
        id: h.id,
        label: h.label,
        sshAlias: h.sshAlias,
        hostName: h.hostName,
        user: h.user,
        port: h.port,
        aliases: h.aliases,
        enabled: h.enabled,
        discoveredBy: h.discoveredBy,
        remotePluginVersion: h.remotePluginVersion || '',
        remoteCodexConfigured: Boolean(h.remoteCodexConfigured),
        lastSyncedAt: cached?.syncedAt || h.lastSyncedAt || 0,
        lastError: h.lastError || '',
        hasCache: Boolean(cached),
      },
      projects: cached?.projects || [],
      threads: threads.slice(0, 80).map((t) => compactThreadForTree(t, h.id, h.label)),
      stats: cached?.stats || null,
    });
  }

  return {
    registry: reg,
    remoteGroups,
  };
}

function summarizeProjectsText(localProjects, remoteGroups) {
  const lines = [];
  if (localProjects.length) {
    lines.push('【本机 Local】');
    for (const p of localProjects) {
      const tag = p.isShared ? ' [双端共有]' : '';
      const alias = p.aliases?.length ? ` (别名: ${p.aliases.join(', ')})` : '';
      lines.push(`- ${p.name}${alias}${tag}: AGY ${p.agyCount} 条, Codex ${p.codexCount} 条${p.path ? ` | ${p.path}` : ''}`);
    }
  }
  for (const rg of remoteGroups) {
    lines.push(`\n【远端 ${rg.host.label} (${rg.host.sshAlias})】${rg.host.hasCache ? '' : ' (尚未同步，可调用 manage_remote_hosts sync)'}`);
    for (const p of rg.projects) {
      const tag = p.isShared ? ' [双端共有]' : '';
      lines.push(`- ${p.name}${tag}: AGY ${p.agyCount} 条, Codex ${p.codexCount} 条${p.path ? ` | ${p.path}` : ''}`);
    }
  }
  return lines.length ? lines.join('\n') : '未检测到任何 AGY 或 Codex 项目。';
}

function summarizeThreadsText(threads, label = '') {
  const header = label ? `${label}（共 ${threads.length} 条）：` : `共匹配 ${threads.length} 条对话：`;
  if (!threads.length) return `${header}\n(无匹配记录)`;
  const lines = threads.slice(0, 45).map((t) => {
    const dt = t.updatedAt ? new Date(t.updatedAt).toISOString().slice(0, 16).replace('T', ' ') : '未知时间';
    const src = t.source === 'agy' ? 'AGY' : 'Codex';
    const where = t.hostId && t.hostId !== 'local' ? `@${t.hostLabel}` : '';
    const refId = t.uid || `${t.source}:${t.id}`;
    return `- [${src}${where}] ${t.title} | 项目: ${t.projectName} | 更新: ${dt} | ID: ${refId}`;
  });
  return `${header}\n${lines.join('\n')}`;
}

export function createCrossThreadsServer({ dataDir = '', localOnly = false, indexOptions = {} } = {}) {
  const server = new McpServer(
    {
      name: 'cross-threads',
      version: VERSION,
    },
    {
      capabilities: {
        resources: {},
        tools: {},
      },
    }
  );

  const localHostname = os.hostname();
  const pluginRootDir = resolvePluginRootDir();
  const sessionExportedHtmlPaths = new Set();

  async function detectWorkspaceProjectKey(projects) {
    try {
      const caps = server.server.getClientCapabilities?.();
      if (caps?.roots) {
        const res = await server.server.listRoots();
        for (const r of res?.roots || []) {
          const lp = uriToLocalPath(r.uri || '');
          const matched = matchProjectKey(projects, lp);
          if (matched) return matched;
        }
      }
    } catch {
      // ignore
    }
    return '';
  }

  function buildPanelStatePayload(args = {}) {
    const prefs = loadPrefs(dataDir, indexOptions);
    const effectiveSource = args.source || prefs.source || 'all';
    const query = (args.query || '').trim();
    const limit = args.limit || 200;

    const localResult = query && args.deepSearch
      ? searchUnifiedThreads(
          {
            project: args.project || undefined,
            source: effectiveSource,
            query,
            limit,
            scanOffset: args.scanOffset || 0,
            scanLimit: args.scanLimit || 50,
          },
          indexOptions
        )
      : listUnifiedThreads({ project: undefined, source: effectiveSource, query: query || undefined, limit }, indexOptions);

    const localProjects = decorateLocalProjects(localResult.projects);
    const localThreads = localResult.threads.map((t) => compactThreadForTree(t, 'local', '本机'));

    let remoteGroups = [];
    let availableHosts = [];
    let managedHosts = [];

    if (!localOnly) {
      const { registry, remoteGroups: rgs } = collectCachedRemoteData(
        dataDir,
        { source: effectiveSource, query },
        indexOptions
      );
      remoteGroups = rgs;
      managedHosts = registry.hosts;
      availableHosts = registry.available;
    }

    const defaultExportDir = normalizeFsPath(
      getDefaultExportDir({
        exportDir: indexOptions.exportDir || '',
        homeDir: indexOptions.homeDir || '',
      })
    );

    const searchMeta = query
      ? {
          query,
          deepSearch: Boolean(args.deepSearch),
          localCoverage: localResult.coverage || null,
          remoteCoverage: [],
          failedHosts: [],
          hasMoreContent: Boolean(localResult.coverage?.hasMoreContent),
          nextScanOffset: localResult.coverage?.nextScanOffset ?? null,
        }
      : null;

    return {
      version: VERSION,
      localOnly,
      localHostname,
      source: effectiveSource,
      query,
      includeCommentary: prefs.includeCommentary,
      expandedProjects: prefs.expandedProjects,
      collapsedHosts: prefs.collapsedHosts,
      exportDir: prefs.exportDir || '',
      defaultExportDir,
      allowedReadDirs: prefs.allowedReadDirs || {},
      local: {
        projects: localProjects,
        threads: localThreads,
        stats: localResult.stats,
      },
      remoteGroups,
      managedHosts,
      availableHosts,
      searchMeta,
      // Flat compatibility fields
      projects: localProjects,
      threads: localThreads,
      totalMatching: localThreads.length + remoteGroups.reduce((s, g) => s + g.threads.length, 0),
    };
  }

  async function buildAllowedReadRootsForHost(hostObj = null) {
    const prefs = loadPrefs(dataDir, indexOptions);
    const homeDir = indexOptions.homeDir || os.homedir();
    const roots = [];
    const seen = new Set();

    const addRoot = (raw) => {
      if (!raw || typeof raw !== 'string') return;
      const trimmed = raw.trim();
      if (!trimmed) return;
      const key = hostObj ? trimmed : pathKey(trimmed);
      if (!key || seen.has(key)) return;
      seen.add(key);
      roots.push(trimmed);
    };

    if (hostObj) {
      for (const d of prefs.allowedReadDirs?.[hostObj.id] || []) addRoot(d);
      for (const d of prefs.allowedReadDirs?.[hostObj.sshAlias] || []) addRoot(d);
      for (const d of indexOptions.allowedReadDirs?.[hostObj.id] || []) addRoot(d);
      for (const d of indexOptions.allowedReadDirs?.[hostObj.sshAlias] || []) addRoot(d);
      const cached = loadHostCache(dataDir, hostObj.id);
      for (const p of cached?.projects || []) {
        if (p?.path) addRoot(p.path);
      }
      addRoot('~/.gemini/antigravity/brain');
      return roots;
    }

    for (const d of prefs.allowedReadDirs?.local || []) addRoot(d);
    for (const d of indexOptions.allowedReadDirs?.local || []) addRoot(d);
    if (Array.isArray(indexOptions.allowedDirs)) {
      for (const d of indexOptions.allowedDirs) addRoot(d);
    }

    // Active MCP client workspace roots
    try {
      const caps = server.server.getClientCapabilities?.();
      if (caps?.roots) {
        const res = await server.server.listRoots();
        for (const r of res?.roots || []) {
          const lp = uriToLocalPath(r.uri || '');
          if (lp && isSafeAllowedReadRoot(lp, { homeDir, allowGeminiBrain: true })) {
            addRoot(lp);
          }
        }
      }
    } catch {
      // ignore
    }

    // Indexed local AGY + Codex project directories
    try {
      const idx = buildUnifiedIndex({
        ...indexOptions,
        includeArchived: true,
        includeSubagents: true,
      });
      for (const p of idx.projects || []) {
        if (p?.path && isSafeAllowedReadRoot(p.path, { homeDir, allowGeminiBrain: true })) {
          addRoot(p.path);
        }
      }
    } catch {
      // ignore
    }

    // Antigravity artifact brain directory (for plans, walkthroughs, screenshots)
    const agyAppDir = indexOptions.agyAppDir || path.join(homeDir, '.gemini', 'antigravity');
    const brainDir = path.join(agyAppDir, 'brain');
    if (isSafeAllowedReadRoot(brainDir, { homeDir, allowGeminiBrain: true })) {
      addRoot(brainDir);
    }

    return roots;
  }

  // Register MCP App UI HTML resource
  registerAppResource(
    server,
    'Cross Threads Sidebar',
    APP_URI,
    {
      description: 'Unified read-only Antigravity + Codex local & SSH remote conversation browser and reference panel.',
      mimeType: RESOURCE_MIME_TYPE,
      _meta: { ui: { prefersBorder: false } },
    },
    async () => ({
      contents: [
        {
          uri: APP_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: loadAppHtml(),
          _meta: { ui: { prefersBorder: false } },
        },
      ],
    })
  );

  async function resolveAndReadLinkedFile(args = {}, { enforceAllowedRoots = true } = {}) {
    let host = (args.host || args.hostId || '').trim();
    let baseDir = (args.baseDir || '').trim();

    if (args.threadId) {
      const parsed = parseThreadIdentifier({ id: args.threadId, host });
      if (!host && parsed.host) host = parsed.host;
      if (!baseDir && parsed.id) {
        if (!localOnly && host && host !== 'local') {
          const hostObj = resolveEnabledHost(dataDir, host, indexOptions);
          if (hostObj) {
            const cached = loadHostCache(dataDir, hostObj.id);
            const found = (cached?.threads || []).find(
              (t) => t.id === parsed.id && (!parsed.source || t.source === parsed.source)
            );
            if (found) baseDir = found.threadCwd || found.projectPath || '';
          }
        } else {
          try {
            const idx = buildUnifiedIndex({
              ...indexOptions,
              source: parsed.source || 'all',
              includeArchived: true,
              includeSubagents: true,
            });
            const found = idx.threads.find(
              (t) => t.id === parsed.id && (!parsed.source || t.source === parsed.source)
            );
            if (found) baseDir = found.threadCwd || found.projectPath || '';
          } catch {
            // ignore
          }
        }
      }
    }

    const commonParams = {
      target: args.target || args.path || '',
      baseDir,
      startLine: args.startLine,
      endLine: args.endLine,
      page: args.page,
      renderImage: Boolean(args.renderImage),
      maxChars: args.maxChars || 24000,
      enforceAllowedRoots,
    };

    if (!localOnly && host && host !== 'local') {
      const hostObj = resolveEnabledHost(dataDir, host, indexOptions);
      if (!hostObj) {
        throw new Error(explainHostAccessError(dataDir, host, indexOptions));
      }
      const allowedRoots = enforceAllowedRoots ? await buildAllowedReadRootsForHost(hostObj) : [];
      const readRemoteFileFn = indexOptions.readRemoteLinkedFile || readRemoteLinkedFile;
      return await readRemoteFileFn(hostObj, { ...commonParams, allowedRoots });
    }

    const allowedRoots = enforceAllowedRoots ? await buildAllowedReadRootsForHost(null) : [];
    return readLocalLinkedFile({
      ...commonParams,
      allowedRoots,
      homeDir: indexOptions.homeDir || '',
    });
  }

  async function resolveAndExportThread(args = {}) {
    const parsed = parseThreadIdentifier(args);
    const hasExplicitTurns = Array.isArray(args.turnIndices) && args.turnIndices.length > 0;
    const effectiveIncludeCommentary =
      args.includeCommentary !== undefined ? args.includeCommentary : hasExplicitTurns;

    let data;
    let exportThreadMeta;
    if (!localOnly && parsed.host && parsed.host !== 'local') {
      const hostObj = resolveEnabledHost(dataDir, parsed.host, indexOptions);
      if (!hostObj) {
        throw new Error(explainHostAccessError(dataDir, parsed.host, indexOptions));
      }
      const readRemoteThreadFn = indexOptions.readRemoteThread || readRemoteThread;
      data = await readRemoteThreadFn(hostObj, {
        source: parsed.source || undefined,
        id: parsed.id,
        turnIndices: args.turnIndices,
        includeCommentary: effectiveIncludeCommentary,
        mode: 'full',
        maxChars: 120000,
        applyBudgetToTurns: false,
      });
      exportThreadMeta = {
        ...data.thread,
        hostId: hostObj.id,
        hostLabel: hostObj.label,
        uid: data.thread?.uid?.startsWith('ssh:')
          ? data.thread.uid
          : `ssh:${hostObj.id}:${data.thread?.source || parsed.source}:${data.thread?.id || parsed.id}`,
      };
    } else {
      data = readUnifiedThread(
        {
          source: parsed.source || undefined,
          id: parsed.id,
          turnIndices: args.turnIndices,
          includeCommentary: effectiveIncludeCommentary,
          mode: 'full',
          maxChars: 120000,
          applyBudgetToTurns: false,
        },
        indexOptions
      );
      exportThreadMeta = data.thread;
    }

    const prefs = loadPrefs(dataDir, indexOptions);
    const effectiveExportDir = prefs.exportDir || indexOptions.exportDir || '';

    const result = await exportThreadDocument({
      thread: exportThreadMeta,
      turns: data.turns || [],
      memorySummary: data.memorySummary || data.thread?.memorySummary || '',
      links: data.links,
      format: args.format || 'markdown',
      outputPath: args.outputPath || '',
      exportDir: effectiveExportDir,
      homeDir: indexOptions.homeDir || '',
      overwrite: Boolean(args.overwrite),
      includeCommentary: Boolean(effectiveIncludeCommentary),
      totalTurns: data.totalTurns,
      appHtml: loadAppHtml(),
      searchRoots: [pluginRootDir, path.resolve(__dirname, '..'), __dirname],
      pdfRenderer: indexOptions.pdfRenderer,
      browserBin: indexOptions.browserBin,
    });

    if (result.format === 'html' && result.path) {
      sessionExportedHtmlPaths.add(pathKey(result.path));
    }

    return result;
  }

  // Register dynamic thread:// resource template
  server.registerResource(
    'thread-citation',
    new ResourceTemplate('thread://{source}/{id}', { list: undefined }),
    {
      title: 'Local Conversation Thread',
      description: 'Read a local Antigravity or Codex conversation as clean reference markdown.',
      mimeType: 'text/markdown',
    },
    async (uri, variables) => {
      const source = String(variables.source || '');
      const id = String(variables.id || '');
      const data = readUnifiedThread({ source, id, mode: 'full', includeCommentary: false, maxChars: 48000 }, indexOptions);
      return {
        contents: [{ uri: uri.href, mimeType: 'text/markdown', text: data.formattedCitation }],
      };
    }
  );

  // Register dynamic thread-file:// resource template (local or SSH linked files)
  server.registerResource(
    'thread-linked-file',
    new ResourceTemplate('thread-file://{host}/{encodedPath}', { list: undefined }),
    {
      title: 'Conversation Linked File',
      description: 'Read-only access to a local or SSH remote file referenced in a conversation.',
      mimeType: 'text/plain',
    },
    async (uri, variables) => {
      const host = decodeURIComponent(String(variables.host || 'local'));
      const target = decodeURIComponent(String(variables.encodedPath || ''));
      const data = await resolveAndReadLinkedFile({ host, target, maxChars: 48000 }, { enforceAllowedRoots: true });
      return {
        contents: [{ uri: uri.href, mimeType: 'text/markdown', text: formatLinkedFileForAgent(data) }],
      };
    }
  );

  // 1. UI Entrypoint Tool (AGY aux_pane/global + Codex Desktop global/thread)
  registerAppTool(
    server,
    'open_threads_panel',
    {
      title: 'Cross Threads',
      description:
        'Open the unified Antigravity + Codex collapsible project conversation sidebar (local and SSH remote hosts) to browse, search, and reference threads. All arguments are optional.',
      inputSchema: {
        project: z.string().optional().describe('Optional project name, alias, or folder path to highlight.'),
        source: z.enum(['all', 'agy', 'codex']).optional().describe('Filter by tool source: all, agy, or codex.'),
        query: z.string().optional().describe('Optional keyword to filter conversations.'),
        limit: z.number().int().min(1).max(200).optional().describe('Maximum local threads to include (default 200).'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: {
        ui: { resourceUri: APP_URI, visibility: ['app', 'model'] },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Cross Threads' },
            { type: 'global', title: 'Cross Threads' },
          ],
        },
        'openai/ui': {
          entrypoints: [{ type: 'global' }, { type: 'thread' }],
        },
      },
    },
    async (args = {}) => {
      const payload = buildPanelStatePayload(args);
      const detectedRootKey = await detectWorkspaceProjectKey(payload.local.projects);
      let focusKey = detectedRootKey;
      if (args.project) {
        focusKey = matchProjectKey(payload.local.projects, args.project);
        if (!focusKey && payload.remoteGroups.length > 0) {
          const allRemoteProjs = payload.remoteGroups.flatMap((g) => g.projects);
          focusKey = matchProjectKey(allRemoteProjs, args.project);
        }
      }
      payload.focusProjectKey = focusKey;

      const allThreads = [
        ...payload.local.threads,
        ...payload.remoteGroups.flatMap((g) => g.threads),
      ];
      return {
        content: [{ type: 'text', text: summarizeThreadsText(allThreads) }],
        structuredContent: payload,
      };
    }
  );

  // 2. list_projects (local + cached remote SSH hosts)
  server.registerTool(
    'list_projects',
    {
      title: 'List Unified Projects',
      description:
        'List all local and enabled SSH remote projects across Antigravity 2.0 and Codex Desktop with normalized paths and conversation counts.',
      inputSchema: {
        host: z.string().optional().describe('Optional host filter: "all" (default), "local", or SSH host alias/label (e.g. "gpu-server", "dev-box").'),
        includeArchived: z.boolean().optional().describe('Include archived/killed conversations in counts.'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args = {}) => {
      const hostFilter = (args.host || 'all').trim();
      const includeLocal = hostFilter === 'all' || hostFilter === 'local';
      const localIndex = includeLocal
        ? buildUnifiedIndex({ ...indexOptions, includeArchived: Boolean(args.includeArchived) })
        : { projects: [], stats: {} };
      const localProjects = decorateLocalProjects(localIndex.projects);

      const remoteGroups = !localOnly && hostFilter !== 'local'
        ? collectCachedRemoteData(dataDir, { hostFilter }, indexOptions).remoteGroups
        : [];

      return {
        content: [{ type: 'text', text: summarizeProjectsText(localProjects, remoteGroups) }],
        structuredContent: {
          localProjects,
          remoteGroups: remoteGroups.map((g) => ({ host: g.host, projects: g.projects })),
          projects: [...localProjects, ...remoteGroups.flatMap((g) => g.projects)],
        },
      };
    }
  );

  // 3. list_threads (local + remote SSH hosts)
  server.registerTool(
    'list_threads',
    {
      title: 'List Cross-Tool Conversations',
      description:
        'List conversations from both Antigravity 2.0 (agy) and Codex Desktop (codex), across local and enabled SSH remote hosts.',
      inputSchema: {
        host: z.string().optional().describe('Optional host filter: "all" (default), "local", or SSH alias/label (e.g. "gpu-server", "dev-box").'),
        project: z.string().optional().describe('Project name, alias, or folder path.'),
        source: z.enum(['all', 'agy', 'codex']).optional().describe('Filter by tool: all (default), agy, or codex.'),
        query: z.string().optional().describe('Keyword to filter titles and previews.'),
        includeArchived: z.boolean().optional(),
        includeSubagents: z.boolean().optional(),
        limit: z.number().int().min(1).max(150).optional().describe('Max number of threads to return (default 40).'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args = {}) => {
      const hostFilter = (args.host || 'all').trim();
      const limit = args.limit || 40;
      const combined = [];

      if (hostFilter === 'all' || hostFilter === 'local') {
        const localRes = listUnifiedThreads({ ...args, limit }, indexOptions);
        combined.push(...localRes.threads.map((t) => compactThreadForTree(t, 'local', '本机')));
      }

      if (!localOnly && hostFilter !== 'local') {
        // If caller explicitly targeted a specific remote host, require it to be enabled
        if (hostFilter !== 'all') {
          const h = resolveEnabledHost(dataDir, hostFilter, indexOptions);
          if (!h) {
            throw new Error(explainHostAccessError(dataDir, hostFilter, indexOptions));
          }
          if (!loadHostCache(dataDir, h.id)) {
            const syncFn = indexOptions.syncRemoteHost || syncRemoteHost;
            await syncFn(h, { dataDir, includeArchived: Boolean(args.includeArchived), indexOptions });
          }
        }
        const { remoteGroups } = collectCachedRemoteData(
          dataDir,
          { source: args.source || 'all', query: args.query || '', hostFilter },
          indexOptions
        );
        const projLower = (args.project || '').trim().toLowerCase();
        for (const g of remoteGroups) {
          for (const t of g.threads) {
            if (projLower) {
              const hit =
                (t.projectName || '').toLowerCase().includes(projLower) ||
                (t.projectPath || '').toLowerCase().includes(projLower);
              if (!hit) continue;
            }
            combined.push(t);
          }
        }
      }

      combined.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      const sliced = combined.slice(0, limit);
      return {
        content: [{ type: 'text', text: summarizeThreadsText(sliced) }],
        structuredContent: {
          totalMatching: combined.length,
          threads: sliced,
        },
      };
    }
  );

  // 4. search_threads (local + remote SSH hosts)
  server.registerTool(
    'search_threads',
    {
      title: 'Search Cross-Tool Conversations',
      description:
        'Search 100% of titles/previews/summaries plus paged message contents across Antigravity 2.0 and Codex Desktop conversations (local and enabled SSH remote hosts). Reports exact scanned coverage, any failed SSH hosts, and nextScanOffset to continue scanning older conversation bodies.',
      inputSchema: {
        query: z.string().min(1).describe('Search keyword or phrase.'),
        host: z.string().optional().describe('Optional host scope: "all" (default), "local", or enabled SSH host alias/label (e.g. "gpu-server").'),
        project: z.string().optional().describe('Optional project name or folder path.'),
        source: z.enum(['all', 'agy', 'codex']).optional(),
        includeArchived: z.boolean().optional().describe('Include archived conversations in search.'),
        limit: z.number().int().min(1).max(60).optional(),
        scanOffset: z.number().int().min(0).optional().describe('Body-scan pagination offset into older non-title-matched threads (default 0).'),
        scanLimit: z.number().int().min(5).max(200).optional().describe('Max conversation bodies to scan per host in this call (default 50 local / 35 remote).'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      const hostFilter = (args.host || 'all').trim();
      const limit = args.limit || 20;
      const scanOffset = Math.max(0, Number(args.scanOffset) || 0);
      const matches = [];
      const hostCoverage = [];
      const failedHosts = [];

      if (hostFilter === 'all' || hostFilter === 'local') {
        const localRes = searchUnifiedThreads(
          {
            ...args,
            scanOffset,
            scanLimit: args.scanLimit || 50,
          },
          indexOptions
        );
        matches.push(...localRes.threads.map((t) => compactThreadForTree(t, 'local', '本机')));
        hostCoverage.push({
          hostId: 'local',
          hostLabel: '本机',
          ok: true,
          matches: localRes.threads.length,
          ...(localRes.coverage || {}),
        });
      }

      if (!localOnly && hostFilter !== 'local') {
        const reg = loadHostRegistry(dataDir, indexOptions);
        let targets = [];
        if (hostFilter === 'all') {
          targets = reg.hosts.filter((h) => h.enabled === true);
        } else {
          const h = resolveEnabledHost(dataDir, hostFilter, indexOptions);
          if (!h) {
            throw new Error(explainHostAccessError(dataDir, hostFilter, indexOptions));
          }
          targets = [h];
        }

        const searchRemoteFn = indexOptions.searchRemoteHost || searchRemoteHost;
        const remoteOutcomes = await Promise.all(
          targets.map(async (h) => {
            try {
              const res = await searchRemoteFn(h, {
                query: args.query,
                project: args.project || '',
                source: args.source || 'all',
                includeArchived: Boolean(args.includeArchived),
                limit: Math.min(limit, 30),
                scanOffset,
                scanLimit: args.scanLimit ? Math.min(args.scanLimit, 150) : 35,
              });
              const threads = Array.isArray(res) ? res : (res?.threads || []);
              const cov = Array.isArray(res) ? null : (res?.coverage || null);
              return { ok: true, host: h, threads, coverage: cov };
            } catch (err) {
              return {
                ok: false,
                host: h,
                error: String(err?.message || err).slice(0, 220),
              };
            }
          })
        );

        for (const out of remoteOutcomes) {
          if (out.ok) {
            matches.push(...out.threads);
            hostCoverage.push({
              hostId: out.host.id,
              hostLabel: out.host.label || out.host.sshAlias,
              ok: true,
              matches: out.threads.length,
              ...(out.coverage || {}),
            });
          } else {
            const failInfo = {
              hostId: out.host.id,
              hostLabel: out.host.label || out.host.sshAlias,
              sshAlias: out.host.sshAlias,
              error: out.error,
            };
            failedHosts.push(failInfo);
            hostCoverage.push({
              hostId: out.host.id,
              hostLabel: out.host.label || out.host.sshAlias,
              ok: false,
              error: out.error,
            });
          }
        }
      }

      const sliced = matches.slice(0, limit);
      const hasMoreContent = hostCoverage.some((c) => c.ok && c.hasMoreContent);
      const nextOffsets = hostCoverage
        .filter((c) => c.ok && c.hasMoreContent && Number.isInteger(c.nextScanOffset))
        .map((c) => c.nextScanOffset);
      const nextScanOffset = nextOffsets.length ? Math.min(...nextOffsets) : null;

      const scopeLines = hostCoverage.map((c) => {
        if (!c.ok) {
          return `- [失败] ${c.hostLabel}: ${c.error}`;
        }
        const metaTxt = `标题/摘要 ${c.metadataScanned ?? 0}/${c.totalCandidates ?? 0}`;
        const bodyTxt =
          c.contentEligible > 0
            ? (c.contentScanned > 0
                ? `正文已扫描第 ${c.contentScanOffset + 1}–${c.contentScannedThrough}/${c.contentEligible} 条`
                : `正文已扫描 ${c.contentScannedThrough}/${c.contentEligible} 条`)
            : '无需额外扫描正文';
        const moreTxt = c.hasMoreContent ? `（尚有 ${c.contentEligible - c.contentScannedThrough} 条更早对话正文未扫描）` : '（正文已全量扫描）';
        return `- ${c.hostLabel}: ${metaTxt}，${bodyTxt}${moreTxt}`;
      });

      const resultLines = sliced.map((t) => {
        const src = t.source === 'agy' ? 'AGY' : 'Codex';
        const where = t.hostId && t.hostId !== 'local' ? `@${t.hostLabel}` : '';
        return `- [${src}${where}] ${t.title} (${t.projectName}) | ID: ${t.uid || `${t.source}:${t.id}`}\n  命中: ${t.snippet || t.title}`;
      });

      const sections = [];
      if (resultLines.length) {
        sections.push(`搜索「${args.query}」在当前范围内命中 ${matches.length} 条对话：\n${resultLines.join('\n')}`);
      } else if (hasMoreContent || failedHosts.length > 0) {
        sections.push(`在当前扫描范围内未命中包含「${args.query}」的对话（注意：搜索尚未覆盖全部历史正文或存在失败主机，不代表更早/离线主机中不存在）。`);
      } else {
        sections.push(`已全量扫描所选范围，未找到包含「${args.query}」的对话。`);
      }

      if (scopeLines.length) {
        sections.push(`【实际搜索范围】\n${scopeLines.join('\n')}`);
      }
      if (failedHosts.length) {
        sections.push(
          `⚠ 以下 ${failedHosts.length} 台远端主机搜索失败（未纳入结果）：${failedHosts.map((f) => `${f.hostLabel} (${f.error})`).join('；')}`
        );
      }
      if (hasMoreContent && nextScanOffset !== null) {
        sections.push(`提示：如需继续扫描更早的对话正文，请再次调用 search_threads(query=${JSON.stringify(args.query)}, scanOffset=${nextScanOffset})。`);
      }

      return {
        content: [{ type: 'text', text: sections.join('\n\n') }],
        structuredContent: {
          query: args.query,
          totalMatching: matches.length,
          threads: sliced,
          searchScope: {
            scanOffset,
            hasMoreContent,
            nextScanOffset,
            hosts: hostCoverage,
            failedHosts,
          },
        },
      };
    }
  );

  // 5. read_thread (supports local AND remote SSH threads, plus conversation:// & thread:// URIs)
  server.registerTool(
    'read_thread',
    {
      title: 'Read Cross-Tool Conversation',
      description:
        'Read clean user/assistant turns and extracted actionable links from a specific Antigravity or Codex conversation (local or enabled SSH remote host). Enforces the same maxChars budget across both text content and structuredContent.turns; use startTurnIndex or turnIndices to paginate long threads.',
      inputSchema: {
        host: z.string().optional().describe('Optional enabled SSH host alias/id/label (omit or "local" for local machine). Automatically parsed if id uses "ssh:<hostId>:<source>:<id>".'),
        source: z.enum(['agy', 'codex']).optional().describe('Source app ("agy" or "codex"). Auto-detected if omitted.'),
        id: z.string().min(1).describe('Conversation/thread ID, "conversation://<id>", "agy:<id>", "codex:<id>", or "ssh:<hostId>:<source>:<id>".'),
        mode: z.enum(['digest', 'recent', 'full']).optional(),
        startTurnIndex: z.number().int().min(0).optional().describe('Optional canonical turn index to start reading from (for pagination after truncation).'),
        turnIndices: z.array(z.number().int().min(0)).optional(),
        includeCommentary: z.boolean().optional(),
        maxChars: z.number().int().min(1000).max(120000).optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      const parsed = parseThreadIdentifier(args);
      const hasExplicitTurns = Array.isArray(args.turnIndices) && args.turnIndices.length > 0;
      const effectiveIncludeCommentary =
        args.includeCommentary !== undefined ? args.includeCommentary : hasExplicitTurns;
      const effectiveMaxChars = args.maxChars || 24000;

      if (!localOnly && parsed.host && parsed.host !== 'local') {
        const hostObj = resolveEnabledHost(dataDir, parsed.host, indexOptions);
        if (!hostObj) {
          throw new Error(explainHostAccessError(dataDir, parsed.host, indexOptions));
        }
        const readRemoteThreadFn = indexOptions.readRemoteThread || readRemoteThread;
        const data = await readRemoteThreadFn(hostObj, {
          ...args,
          source: parsed.source || undefined,
          id: parsed.id,
          includeCommentary: effectiveIncludeCommentary,
          maxChars: effectiveMaxChars,
          applyBudgetToTurns: true,
        });
        return {
          content: [{ type: 'text', text: data.formattedCitation }],
          structuredContent: {
            thread: compactThreadForTree(data.thread, hostObj.id, hostObj.label),
            totalTurns: data.totalTurns,
            returnedTurns: data.returnedTurns ?? data.turns.length,
            truncated: Boolean(data.truncated),
            maxChars: data.maxChars ?? effectiveMaxChars,
            nextTurnIndex: data.nextTurnIndex ?? null,
            turns: data.turns,
            links: data.links,
          },
        };
      }

      const data = readUnifiedThread(
        {
          ...args,
          source: parsed.source || undefined,
          id: parsed.id,
          includeCommentary: effectiveIncludeCommentary,
          maxChars: effectiveMaxChars,
          applyBudgetToTurns: true,
        },
        indexOptions
      );
      return {
        content: [{ type: 'text', text: data.formattedCitation }],
        structuredContent: {
          thread: compactThreadForTree(data.thread, 'local', '本机'),
          totalTurns: data.totalTurns,
          returnedTurns: data.returnedTurns ?? data.turns.length,
          truncated: Boolean(data.truncated),
          maxChars: data.maxChars ?? effectiveMaxChars,
          nextTurnIndex: data.nextTurnIndex ?? null,
          turns: data.turns,
          links: data.links,
        },
      };
    }
  );

  // 5b. read_linked_file (model-visible read-only follower for local & SSH remote file/PDF/image/dir links)
  server.registerTool(
    'read_linked_file',
    {
      title: 'Read File Linked in Conversation',
      description:
        'Follow and inspect a file, artifact, PDF, image, or directory inside allowed roots on local or enabled SSH remote hosts (indexed project directories, Antigravity artifacts, or user-configured per-host allowlist directories). Strictly read-only with realpath symlink verification and private-key/credential blocking.',
      inputSchema: {
        target: z.string().min(1).describe('File path or link target as seen in the conversation (e.g. "file:///home/user/report.json", "<E:/dir/summary.pdf>", "/home/user/note.md:16", or relative path).'),
        host: z.string().optional().describe('Optional host scope: "local" (default) or enabled SSH host alias/id/label. Auto-inferred if threadId uses "ssh:<hostId>:...".'),
        threadId: z.string().optional().describe('Optional originating thread ID (e.g. "ssh:<hostId>:codex:<id>" or "agy:<id>") to auto-infer host and resolve relative paths.'),
        baseDir: z.string().optional().describe('Optional base directory to resolve relative links (e.g. when following links inside another markdown file).'),
        startLine: z.number().int().min(1).optional().describe('Optional 1-based start line for text/code files.'),
        endLine: z.number().int().min(1).optional().describe('Optional 1-based end line for text/code files.'),
        page: z.number().int().min(1).optional().describe('Optional 1-based page number for PDF files.'),
        renderImage: z.boolean().optional().describe('For PDF files, also render the target page as a PNG image when supported.'),
        maxChars: z.number().int().min(1000).max(100000).optional().describe('Maximum characters to return (default 24000).'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      const data = await resolveAndReadLinkedFile(args, { enforceAllowedRoots: true });
      const text = formatLinkedFileForAgent(data);
      const content = [{ type: 'text', text }];

      if (data.imageBase64 && Buffer.byteLength(data.imageBase64, 'base64') <= 1_500_000) {
        content.push({
          type: 'image',
          data: data.imageBase64,
          mimeType: data.kind === 'pdf' ? 'image/png' : (data.mimeType || 'image/png'),
        });
      }

      // Omit duplicate raw base64/dataUrl from model structuredContent to keep trajectory well under 1 MiB
      const { imageBase64, imageDataUrl, ...compactMeta } = data;
      return {
        content,
        structuredContent: {
          ...compactMeta,
          hasInlineImage: Boolean(imageBase64),
        },
      };
    }
  );

  // 5c. export_thread (export any local or SSH remote conversation to Markdown, standalone offline HTML, or PDF)
  server.registerTool(
    'export_thread',
    {
      title: 'Export Conversation to Markdown, HTML, or PDF',
      description:
        'Export an Antigravity or Codex conversation (local or SSH remote) to a clean Markdown (.md), self-contained offline HTML (.html with embedded KaTeX math), or A4 PDF (.pdf) file. Never modifies source conversation databases.',
      inputSchema: {
        format: z.enum(['markdown', 'html', 'pdf']).describe('Target export format: "markdown", "html", or "pdf".'),
        host: z.string().optional().describe('Optional SSH host alias/id/label (omit or "local" for local machine).'),
        source: z.enum(['agy', 'codex']).optional().describe('Source app ("agy" or "codex"). Auto-detected if omitted.'),
        id: z.string().min(1).describe('Conversation/thread ID, "conversation://<id>", "agy:<id>", "codex:<id>", or "ssh:<hostId>:<source>:<id>".'),
        turnIndices: z.array(z.number().int().min(0)).optional().describe('Optional canonical turn indices to export a specific subset.'),
        includeCommentary: z.boolean().optional().describe('Include intermediate commentary turns and tool usage details (default false).'),
        outputPath: z.string().optional().describe('Optional target file path or directory. Defaults to ~/Downloads/cross-threads-exports/.'),
        overwrite: z.boolean().optional().describe('Overwrite existing file at outputPath instead of auto-suffixing (default false).'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args) => {
      const res = await resolveAndExportThread(args);
      const kb = (res.size / 1024).toFixed(1);
      const summary = [
        `已导出对话「${res.threadTitle || res.threadUid}」为 ${res.format.toUpperCase()}：`,
        `- 文件路径: ${res.path}`,
        `- 大小: ${kb} KB | 消息数: ${res.turnCount}/${res.totalTurns}${res.format === 'pdf' ? ` | 引擎: ${res.engine}` : ''}`,
      ].join('\n');
      return {
        content: [{ type: 'text', text: summary }],
        structuredContent: res,
      };
    }
  );

  // 6. manage_remote_hosts (model-safe read/sync tool; host onboarding, removal, deploy & uninstall live strictly in the confirmed UI drawer)
  if (!localOnly) {
    server.registerTool(
      'manage_remote_hosts',
      {
        title: 'Inspect & Sync SSH Remote Hosts',
        description:
          'List configured and discovered SSH remote hosts or refresh the metadata cache of an already-enabled host. Adding/removing hosts and deploying/uninstalling the remote plugin require explicit user confirmation inside the Cross Threads sidebar 🌐 SSH Host Manager (call open_threads_panel).',
        inputSchema: {
          action: z.enum(['list', 'sync']).describe('Safe operation to perform: "list" configured/discovered hosts or "sync" an already-enabled host.'),
          host: z.string().optional().describe('Enabled SSH alias, label, or hostId (required for action="sync").'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      async (args) => {
        const action = args.action;
        if (action === 'list') {
          const reg = loadHostRegistry(dataDir, indexOptions);
          const lines = [
            '【已接入远端主机】',
            ...(reg.hosts.length
              ? reg.hosts.map((h) => `- ${h.label} (${h.sshAlias} -> ${h.id}) | ${h.enabled ? '已启用' : '已禁用'} | 远端插件: ${h.remotePluginVersion || '未部署'} | 状态: ${h.lastError || (h.lastSyncedAt ? '已同步' : '待同步')}`)
              : ['(无)']),
            '\n【从 ~/.ssh/config 发现的可接入主机（未启用）】',
            ...(reg.available.length
              ? reg.available.map((h) => `- ${h.label} (${h.sshAlias} -> ${h.id})`)
              : ['(无)']),
            '\n提示：接入/移除主机、启用/禁用主机，以及远端插件的部署/卸载，请在 Cross Threads 侧边栏「🌐 远端主机管理」界面中确认执行。',
          ];
          return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: reg };
        }

        if (!args.host) throw new Error(`action="${action}" 需要指定 host 参数`);

        const hostObj = resolveEnabledHost(dataDir, args.host, indexOptions);
        if (!hostObj) {
          throw new Error(explainHostAccessError(dataDir, args.host, indexOptions));
        }

        const syncFn = indexOptions.syncRemoteHost || syncRemoteHost;
        const syncRes = await syncFn(hostObj, { dataDir, indexOptions });
        return {
          content: [{ type: 'text', text: syncRes.ok ? `已同步 ${hostObj.label}：${syncRes.data.projects.length} 个项目，${syncRes.data.threads.length} 条对话。` : `同步失败 (${hostObj.label})：${syncRes.error}` }],
          structuredContent: syncRes,
        };
      }
    );
  }

  // 7. App-only UI tools
  server.registerTool(
    'app_list_threads',
    {
      title: 'App List Threads',
      description: 'Internal UI tool to load local and cached remote threads.',
      inputSchema: {
        source: z.enum(['all', 'agy', 'codex']).optional(),
        query: z.string().optional(),
        deepSearch: z.boolean().optional(),
        limit: z.number().int().min(1).max(200).optional(),
        scanOffset: z.number().int().min(0).optional(),
        scanLimit: z.number().int().min(5).max(200).optional(),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args = {}) => {
      const payload = buildPanelStatePayload(args);
      if (args.query && args.deepSearch && !localOnly) {
        // Run live deep search across enabled remote hosts too (never swallowing errors)
        const targets = payload.managedHosts.filter((h) => h.enabled === true);
        const searchRemoteFn = indexOptions.searchRemoteHost || searchRemoteHost;
        const remoteSearches = await Promise.all(
          targets.map(async (h) => {
            try {
              const res = await searchRemoteFn(h, {
                query: args.query,
                source: args.source || 'all',
                limit: 25,
                scanOffset: args.scanOffset || 0,
                scanLimit: args.scanLimit ? Math.min(args.scanLimit, 150) : 35,
              });
              const threads = Array.isArray(res) ? res : (res?.threads || []);
              const coverage = Array.isArray(res) ? null : (res?.coverage || null);
              return { host: h, ok: true, threads, coverage };
            } catch (err) {
              return { host: h, ok: false, threads: [], error: String(err?.message || err).slice(0, 220) };
            }
          })
        );
        const byHost = new Map(remoteSearches.map((x) => [x.host.id, x]));
        const remoteCoverage = [];
        const failedHosts = [];
        for (const rg of payload.remoteGroups) {
          const outcome = byHost.get(rg.host.id);
          if (!outcome) continue;
          if (outcome.ok) {
            rg.threads = outcome.threads;
            if (outcome.coverage) {
              remoteCoverage.push({
                hostId: rg.host.id,
                hostLabel: rg.host.label || rg.host.sshAlias,
                ok: true,
                ...outcome.coverage,
              });
            }
          } else {
            rg.threads = [];
            rg.searchError = outcome.error;
            failedHosts.push({
              hostId: rg.host.id,
              hostLabel: rg.host.label || rg.host.sshAlias,
              error: outcome.error,
            });
          }
        }
        payload.totalMatching =
          payload.local.threads.length + payload.remoteGroups.reduce((s, g) => s + g.threads.length, 0);
        if (payload.searchMeta) {
          payload.searchMeta.remoteCoverage = remoteCoverage;
          payload.searchMeta.failedHosts = failedHosts;
          const allMore = [
            ...(payload.searchMeta.localCoverage?.hasMoreContent ? [payload.searchMeta.localCoverage.nextScanOffset] : []),
            ...remoteCoverage.filter((c) => c.hasMoreContent && Number.isInteger(c.nextScanOffset)).map((c) => c.nextScanOffset),
          ];
          payload.searchMeta.hasMoreContent = allMore.length > 0;
          payload.searchMeta.nextScanOffset = allMore.length ? Math.min(...allMore) : null;
        }
      }
      return {
        content: [{ type: 'text', text: `Loaded ${payload.totalMatching} threads.` }],
        structuredContent: payload,
      };
    }
  );

  server.registerTool(
    'app_read_thread',
    {
      title: 'App Read Thread',
      description: 'Internal UI tool to inspect turns of a selected local or remote conversation.',
      inputSchema: {
        hostId: z.string().optional(),
        source: z.enum(['agy', 'codex']).optional(),
        id: z.string().min(1),
        includeCommentary: z.boolean().optional(),
        turnIndices: z.array(z.number().int().min(0)).optional(),
        mode: z.enum(['digest', 'recent', 'full']).optional(),
        maxChars: z.number().int().min(1000).max(120000).optional(),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args) => {
      const parsed = parseThreadIdentifier(args);
      const hasExplicitTurns = Array.isArray(args.turnIndices) && args.turnIndices.length > 0;
      const effectiveIncludeCommentary =
        args.includeCommentary !== undefined ? args.includeCommentary : hasExplicitTurns;

      if (!localOnly && parsed.host && parsed.host !== 'local') {
        const hostObj = resolveEnabledHost(dataDir, parsed.host, indexOptions);
        if (!hostObj) throw new Error(explainHostAccessError(dataDir, parsed.host, indexOptions));
        const readRemoteThreadFn = indexOptions.readRemoteThread || readRemoteThread;
        const data = await readRemoteThreadFn(hostObj, {
          ...args,
          source: parsed.source || undefined,
          id: parsed.id,
          includeCommentary: effectiveIncludeCommentary,
          maxChars: args.maxChars || 36000,
          applyBudgetToTurns: false,
        });
        return {
          content: [{ type: 'text', text: `Loaded ${data.turns.length} remote turns.` }],
          structuredContent: {
            thread: compactThreadForTree(data.thread, hostObj.id, hostObj.label),
            memorySummary: data.memorySummary || '',
            totalTurns: data.totalTurns,
            turns: data.turns,
            links: data.links,
            formattedCitation: data.formattedCitation,
          },
        };
      }

      const data = readUnifiedThread(
        {
          ...args,
          source: parsed.source || undefined,
          id: parsed.id,
          includeCommentary: effectiveIncludeCommentary,
          maxChars: args.maxChars || 36000,
          applyBudgetToTurns: false,
        },
        indexOptions
      );
      return {
        content: [{ type: 'text', text: `Loaded ${data.turns.length} turns.` }],
        structuredContent: {
          thread: compactThreadForTree(data.thread, 'local', '本机'),
          memorySummary: data.thread.memorySummary || '',
          totalTurns: data.totalTurns,
          turns: data.turns,
          links: data.links,
          formattedCitation: data.formattedCitation,
        },
      };
    }
  );

  server.registerTool(
    'app_read_linked_file',
    {
      title: 'App Read Linked File',
      description: 'Internal UI tool to preview a local or SSH remote file/directory/PDF/image linked in a conversation.',
      inputSchema: {
        hostId: z.string().optional(),
        threadId: z.string().optional(),
        target: z.string().min(1),
        baseDir: z.string().optional(),
        startLine: z.number().int().min(1).optional(),
        endLine: z.number().int().min(1).optional(),
        page: z.number().int().min(1).optional(),
        renderImage: z.boolean().optional(),
        maxChars: z.number().int().min(1000).max(100000).optional(),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args) => {
      // Explicit UI user click still enforces enabled-host, realpath symlink checks, and secret/credential blocking
      const data = await resolveAndReadLinkedFile(args, { enforceAllowedRoots: false });
      return {
        content: [{ type: 'text', text: `Loaded linked ${data.kind}: ${data.path}` }],
        structuredContent: {
          ...data,
          formattedForAgent: formatLinkedFileForAgent(data),
        },
      };
    }
  );

  server.registerTool(
    'app_export_thread',
    {
      title: 'App Export Thread',
      description: 'Internal UI tool to export the currently viewed local or SSH remote conversation to Markdown, offline HTML, or PDF.',
      inputSchema: {
        hostId: z.string().optional(),
        source: z.enum(['agy', 'codex']).optional(),
        id: z.string().min(1),
        format: z.enum(['markdown', 'html', 'pdf']),
        turnIndices: z.array(z.number().int().min(0)).optional(),
        includeCommentary: z.boolean().optional(),
        outputPath: z.string().optional(),
        overwrite: z.boolean().optional(),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args) => {
      const res = await resolveAndExportThread(args);
      return {
        content: [{ type: 'text', text: `Exported ${res.format}: ${res.path}` }],
        structuredContent: res,
      };
    }
  );

  server.registerTool(
    'app_open_local_target',
    {
      title: 'App Open Local Target',
      description: 'Internal UI tool to open an http(s) URL, reveal a local file in Explorer/Finder, or open a safe non-executable local document on explicit user click.',
      inputSchema: {
        mode: z.enum(['url', 'open', 'reveal']),
        target: z.string().min(1),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args) => {
      const allowHtml = args.mode === 'open' && sessionExportedHtmlPaths.has(pathKey(args.target));
      const res = openLocalTarget(args, { allowHtml });
      return {
        content: [{ type: 'text', text: `Opened (${res.mode}): ${res.target}` }],
        structuredContent: res,
      };
    }
  );

  server.registerTool(
    'app_sync_host',
    {
      title: 'App Sync Remote Host',
      description: 'Sync a single enabled SSH remote host over SSH and refresh its local metadata cache.',
      inputSchema: {
        hostId: z.string().min(1),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args) => {
      if (localOnly) {
        return { content: [{ type: 'text', text: 'Local-only mode.' }], structuredContent: { ok: false, error: 'local-only mode' } };
      }
      const hostObj = resolveEnabledHost(dataDir, args.hostId, indexOptions);
      if (!hostObj) throw new Error(explainHostAccessError(dataDir, args.hostId, indexOptions));
      const syncFn = indexOptions.syncRemoteHost || syncRemoteHost;
      const syncRes = await syncFn(hostObj, { dataDir, indexOptions });
      const payload = buildPanelStatePayload({});
      return {
        content: [{ type: 'text', text: syncRes.ok ? `Synced ${hostObj.label}` : `Sync failed: ${syncRes.error}` }],
        structuredContent: {
          ok: syncRes.ok,
          hostId: hostObj.id,
          hostLabel: hostObj.label,
          error: syncRes.error || '',
          panel: payload,
        },
      };
    }
  );

  server.registerTool(
    'app_manage_hosts',
    {
      title: 'App Manage SSH Hosts',
      description: 'UI tool to add, update, remove, deploy, or uninstall SSH remote hosts (deploy/uninstall/remove require confirmed=true).',
      inputSchema: {
        action: z.enum(['list', 'add', 'update', 'remove', 'deploy', 'uninstall']),
        hostId: z.string().optional(),
        sshAlias: z.string().optional(),
        label: z.string().optional(),
        enabled: z.boolean().optional(),
        confirmed: z.boolean().optional(),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args) => {
      if (localOnly) {
        return { content: [{ type: 'text', text: 'Local-only mode.' }], structuredContent: { ok: false, error: '当前运行在远端本机模式' } };
      }
      let actionResult = { ok: true };
      if (args.action === 'add' || args.action === 'update') {
        const nextEnabled = args.enabled !== false;
        upsertManagedHost(
          dataDir,
          { id: args.hostId, sshAlias: args.sshAlias || undefined, label: args.label, enabled: nextEnabled },
          indexOptions
        );
        const h = nextEnabled ? resolveEnabledHost(dataDir, args.hostId || args.sshAlias, indexOptions) : null;
        if (h && args.action === 'add') {
          const syncFn = indexOptions.syncRemoteHost || syncRemoteHost;
          actionResult = await syncFn(h, { dataDir, indexOptions });
        }
      } else if (args.action === 'remove') {
        if (args.confirmed !== true) {
          throw new Error('移除远端主机需要用户显式确认 (confirmed=true)');
        }
        removeManagedHost(dataDir, args.hostId || args.sshAlias, indexOptions);
      } else if (args.action === 'deploy') {
        if (args.confirmed !== true) {
          throw new Error('部署远端插件会写入远端 ~/.gemini 与 ~/.codex/config.toml，需要用户显式确认 (confirmed=true)');
        }
        const targetKey = args.hostId || args.sshAlias;
        const h = resolveEnabledHost(dataDir, targetKey, indexOptions);
        if (!h) throw new Error(explainHostAccessError(dataDir, targetKey, indexOptions));
        const deployFn = indexOptions.deployRemoteHost || deployRemoteHost;
        actionResult = await deployFn(h, { pluginRootDir, dataDir, indexOptions });
      } else if (args.action === 'uninstall') {
        if (args.confirmed !== true) {
          throw new Error('卸载远端插件会删除远端插件文件并修改 ~/.codex/config.toml，需要用户显式确认 (confirmed=true)');
        }
        const targetKey = args.hostId || args.sshAlias;
        const h = resolveEnabledHost(dataDir, targetKey, indexOptions);
        if (!h) throw new Error(explainHostAccessError(dataDir, targetKey, indexOptions));
        const uninstallFn = indexOptions.uninstallRemoteHost || uninstallRemoteHost;
        actionResult = await uninstallFn(h, { dataDir, indexOptions });
      }

      const panel = buildPanelStatePayload({});
      return {
        content: [{ type: 'text', text: actionResult.ok ? 'Done' : String(actionResult.error || 'Failed') }],
        structuredContent: {
          ok: actionResult.ok !== false,
          error: actionResult.error || '',
          detail: actionResult,
          panel,
        },
      };
    }
  );

  server.registerTool(
    'app_pick_export_dir',
    {
      title: 'App Pick Export Directory',
      description: 'Internal UI tool to open the native OS folder picker dialog and optionally persist the chosen export directory.',
      inputSchema: {
        initialDir: z.string().optional(),
        save: z.boolean().optional(),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args = {}) => {
      if (localOnly && process.platform !== 'win32' && process.platform !== 'darwin' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
        return {
          content: [{ type: 'text', text: 'Headless remote environment: enter export directory manually.' }],
          structuredContent: {
            ok: false,
            unsupported: true,
            cancelled: false,
            path: '',
            error: '当前远端服务器无图形桌面环境，请直接在输入框中填写导出目录路径。',
          },
        };
      }
      const prefs = loadPrefs(dataDir);
      const initialDir = (args.initialDir || prefs.exportDir || indexOptions.exportDir || '').trim();
      const picker = typeof indexOptions.pickExportDir === 'function'
        ? indexOptions.pickExportDir
        : pickExportDirectoryDialog;
      const picked = await picker({ initialDir, homeDir: indexOptions.homeDir || '' });
      if (picked?.ok && !picked.cancelled && picked.path) {
        const safeDir = assertSafeExportDir(picked.path, { homeDir: indexOptions.homeDir || '' });
        if (args.save !== false) {
          savePrefs(dataDir, { exportDir: safeDir }, indexOptions);
        }
        return {
          content: [{ type: 'text', text: `Selected export directory: ${safeDir}` }],
          structuredContent: { ok: true, cancelled: false, path: safeDir, exportDir: safeDir },
        };
      }
      return {
        content: [{ type: 'text', text: picked?.cancelled ? 'Cancelled.' : String(picked?.error || 'Not selected') }],
        structuredContent: {
          ok: Boolean(picked?.ok),
          cancelled: Boolean(picked?.cancelled),
          unsupported: Boolean(picked?.unsupported),
          path: '',
          error: picked?.error || '',
        },
      };
    }
  );

  server.registerTool(
    'app_save_prefs',
    {
      title: 'App Save Prefs',
      description: 'Persist sidebar folder expansion, collapsed hosts, export directory, per-host allowed read directories, and filter preferences.',
      inputSchema: {
        source: z.enum(['all', 'agy', 'codex']).optional(),
        includeCommentary: z.boolean().optional(),
        expandedProjects: z.array(z.string()).optional(),
        collapsedHosts: z.array(z.string()).optional(),
        exportDir: z.string().optional(),
        allowedReadDirs: z.record(z.array(z.string())).optional(),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args = {}) => {
      const saved = savePrefs(dataDir, args, indexOptions);
      return { content: [{ type: 'text', text: 'Saved.' }], structuredContent: saved };
    }
  );

  return server;
}

async function main() {
  await ensureSqliteReady();
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.smokeTest) {
    const idx = buildUnifiedIndex({});
    console.log(JSON.stringify({
      ok: true,
      version: VERSION,
      hostname: os.hostname(),
      projects: idx.projects.length,
      agyThreads: idx.stats.agyThreads,
      codexThreads: idx.stats.codexThreads,
    }));
    return;
  }
  const server = createCrossThreadsServer({
    dataDir: cli.dataDir,
    localOnly: cli.localOnly,
    indexOptions: cli.allowedDirs.length ? { allowedDirs: cli.allowedDirs } : {},
  });
  const transport = new StdioServerTransport();
  await server.connect(transport);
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
  main().catch((err) => {
    console.error('[cross-threads] Fatal error:', err);
    process.exit(1);
  });
}
