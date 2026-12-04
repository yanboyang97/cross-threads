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
import { formatLinkedFileForAgent, openLocalTarget, readLocalLinkedFile } from './fileReader.mjs';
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
  readRemoteLinkedFile,
  readRemoteThread,
  resolveHost,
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
const VERSION = '0.5.3';

function parseCliArgs(argv) {
  const args = { dataDir: '', localOnly: false, smokeTest: false };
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
    }
  }
  return args;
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

function loadPrefs(dataDir) {
  const p = getPrefsPath(dataDir);
  const defaults = {
    source: 'all',
    includeCommentary: false,
    expandedProjects: null,
    collapsedHosts: [],
    exportDir: '',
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
    };
  } catch {
    return defaults;
  }
}

function savePrefs(dataDir, patch, options = {}) {
  const current = loadPrefs(dataDir);
  let nextExportDir = current.exportDir;
  if (typeof patch.exportDir === 'string') {
    const trimmed = patch.exportDir.trim();
    nextExportDir = trimmed ? assertSafeExportDir(trimmed, { homeDir: options.homeDir || '' }) : '';
  }
  const next = {
    source: patch.source === 'agy' || patch.source === 'codex' || patch.source === 'all' ? patch.source : current.source,
    includeCommentary: typeof patch.includeCommentary === 'boolean' ? patch.includeCommentary : current.includeCommentary,
    expandedProjects: Array.isArray(patch.expandedProjects) ? patch.expandedProjects : current.expandedProjects,
    collapsedHosts: Array.isArray(patch.collapsedHosts) ? patch.collapsedHosts : current.collapsedHosts,
    exportDir: nextExportDir,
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
    const prefs = loadPrefs(dataDir);
    const effectiveSource = args.source || prefs.source || 'all';
    const query = (args.query || '').trim();
    const limit = args.limit || 200;

    const localResult = query && args.deepSearch
      ? searchUnifiedThreads({ project: args.project || undefined, source: effectiveSource, query, limit }, indexOptions)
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
      local: {
        projects: localProjects,
        threads: localThreads,
        stats: localResult.stats,
      },
      remoteGroups,
      managedHosts,
      availableHosts,
      // Flat compatibility fields
      projects: localProjects,
      threads: localThreads,
      totalMatching: localThreads.length + remoteGroups.reduce((s, g) => s + g.threads.length, 0),
    };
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

  async function resolveAndReadLinkedFile(args = {}) {
    let host = (args.host || args.hostId || '').trim();
    let baseDir = (args.baseDir || '').trim();

    if (args.threadId) {
      const parsed = parseThreadIdentifier({ id: args.threadId, host });
      if (!host && parsed.host) host = parsed.host;
      if (!baseDir && parsed.id) {
        if (!localOnly && host && host !== 'local') {
          const hostObj = resolveHost(dataDir, host, indexOptions);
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
    };

    if (!localOnly && host && host !== 'local') {
      const hostObj = resolveHost(dataDir, host, indexOptions);
      if (!hostObj) {
        throw new Error(`未找到远端主机: ${host}`);
      }
      return await readRemoteLinkedFile(hostObj, commonParams);
    }

    return readLocalLinkedFile(commonParams);
  }

  async function resolveAndExportThread(args = {}) {
    const parsed = parseThreadIdentifier(args);
    const hasExplicitTurns = Array.isArray(args.turnIndices) && args.turnIndices.length > 0;
    const effectiveIncludeCommentary =
      args.includeCommentary !== undefined ? args.includeCommentary : hasExplicitTurns;

    let data;
    let exportThreadMeta;
    if (!localOnly && parsed.host && parsed.host !== 'local') {
      const hostObj = resolveHost(dataDir, parsed.host, indexOptions);
      if (!hostObj) {
        throw new Error(`未找到远端主机: ${parsed.host}`);
      }
      data = await readRemoteThread(hostObj, {
        source: parsed.source || undefined,
        id: parsed.id,
        turnIndices: args.turnIndices,
        includeCommentary: effectiveIncludeCommentary,
        mode: 'full',
        maxChars: 120000,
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
        },
        indexOptions
      );
      exportThreadMeta = data.thread;
    }

    const prefs = loadPrefs(dataDir);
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
      const data = await resolveAndReadLinkedFile({ host, target, maxChars: 48000 });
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
        // If caller explicitly targeted a specific remote host with no cache yet, sync on demand
        if (hostFilter !== 'all') {
          const h = resolveHost(dataDir, hostFilter, indexOptions);
          if (h && !loadHostCache(dataDir, h.id)) {
            await syncRemoteHost(h, { dataDir, includeArchived: Boolean(args.includeArchived), indexOptions });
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
        'Search titles, previews, and message contents across Antigravity 2.0 and Codex Desktop conversations (local and SSH remote hosts).',
      inputSchema: {
        query: z.string().min(1).describe('Search keyword or phrase.'),
        host: z.string().optional().describe('Optional host scope: "all" (default), "local", or SSH host alias/label (e.g. "gpu-server").'),
        project: z.string().optional().describe('Optional project name or folder path.'),
        source: z.enum(['all', 'agy', 'codex']).optional(),
        limit: z.number().int().min(1).max(60).optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      const hostFilter = (args.host || 'all').trim();
      const limit = args.limit || 20;
      const matches = [];

      if (hostFilter === 'all' || hostFilter === 'local') {
        const localRes = searchUnifiedThreads(args, indexOptions);
        matches.push(...localRes.threads.map((t) => compactThreadForTree(t, 'local', '本机')));
      }

      if (!localOnly && hostFilter !== 'local') {
        const reg = loadHostRegistry(dataDir, indexOptions);
        const targets = hostFilter === 'all'
          ? reg.hosts.filter((h) => h.enabled)
          : [resolveHost(dataDir, hostFilter, indexOptions)].filter(Boolean);

        const remoteResults = await Promise.all(
          targets.map((h) =>
            searchRemoteHost(h, { query: args.query, source: args.source || 'all', limit: 15 }).catch(() => [])
          )
        );
        for (const arr of remoteResults) {
          matches.push(...arr);
        }
      }

      const sliced = matches.slice(0, limit);
      const lines = sliced.map((t) => {
        const src = t.source === 'agy' ? 'AGY' : 'Codex';
        const where = t.hostId && t.hostId !== 'local' ? `@${t.hostLabel}` : '';
        return `- [${src}${where}] ${t.title} (${t.projectName}) | ID: ${t.uid || `${t.source}:${t.id}`}\n  命中: ${t.snippet || t.title}`;
      });
      const text = lines.length
        ? `搜索「${args.query}」共命中 ${matches.length} 条对话：\n${lines.join('\n')}`
        : `未找到包含「${args.query}」的本地或远端对话。`;

      return {
        content: [{ type: 'text', text }],
        structuredContent: {
          query: args.query,
          totalMatching: matches.length,
          threads: sliced,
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
        'Read clean user/assistant turns and extracted actionable links from a specific Antigravity or Codex conversation (local or SSH remote host). Accepts thread IDs, "agy:<id>", "codex:<id>", "conversation://<id>", or "ssh:<hostId>:<source>:<id>".',
      inputSchema: {
        host: z.string().optional().describe('Optional SSH host alias/id/label (omit or "local" for local machine). Automatically parsed if id uses "ssh:<hostId>:<source>:<id>".'),
        source: z.enum(['agy', 'codex']).optional().describe('Source app ("agy" or "codex"). Auto-detected if omitted.'),
        id: z.string().min(1).describe('Conversation/thread ID, "conversation://<id>", "agy:<id>", "codex:<id>", or "ssh:<hostId>:<source>:<id>".'),
        mode: z.enum(['digest', 'recent', 'full']).optional(),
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

      if (!localOnly && parsed.host && parsed.host !== 'local') {
        const hostObj = resolveHost(dataDir, parsed.host, indexOptions);
        if (!hostObj) {
          throw new Error(`未找到远端主机: ${parsed.host}`);
        }
        const data = await readRemoteThread(hostObj, {
          ...args,
          source: parsed.source || undefined,
          id: parsed.id,
          includeCommentary: effectiveIncludeCommentary,
          maxChars: args.maxChars || 24000,
        });
        return {
          content: [{ type: 'text', text: data.formattedCitation }],
          structuredContent: {
            thread: compactThreadForTree(data.thread, hostObj.id, hostObj.label),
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
          maxChars: args.maxChars || 24000,
        },
        indexOptions
      );
      return {
        content: [{ type: 'text', text: data.formattedCitation }],
        structuredContent: {
          thread: compactThreadForTree(data.thread, 'local', '本机'),
          totalTurns: data.totalTurns,
          turns: data.turns,
          links: data.links,
          formattedCitation: data.formattedCitation,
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
        'Follow and inspect a file, artifact, PDF, image, or directory linked inside a local or SSH remote conversation from Cross Threads. Supports file:/// URIs, Codex <path with spaces>, POSIX/Windows paths, :line / #Lstart-Lend anchors, and relative paths (when threadId or baseDir is provided). Strictly read-only with secret/private-key protection.',
      inputSchema: {
        target: z.string().min(1).describe('File path or link target as seen in the conversation (e.g. "file:///home/user/report.json", "<E:/dir/summary.pdf>", "/home/user/note.md:16", or relative path).'),
        host: z.string().optional().describe('Optional host scope: "local" (default) or SSH host alias/id/label. Auto-inferred if threadId uses "ssh:<hostId>:...".'),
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
      const data = await resolveAndReadLinkedFile(args);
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

  // 6. manage_remote_hosts (model tool for extensible SSH host management + 1-click Scheme B deploy)
  if (!localOnly) {
    server.registerTool(
      'manage_remote_hosts',
      {
        title: 'Manage SSH Remote Hosts',
        description:
          'Discover, add, remove, sync, or deploy the Cross Threads plugin onto SSH remote hosts (reads ~/.ssh/config, AGY, and Codex remote hosts).',
        inputSchema: {
          action: z.enum(['list', 'add', 'remove', 'sync', 'deploy', 'uninstall']).describe('Operation to perform.'),
          host: z.string().optional().describe('SSH alias, user@host, or hostId (required for add/remove/sync/deploy/uninstall).'),
          label: z.string().optional().describe('Optional friendly display name when adding a host.'),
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
              ? reg.hosts.map((h) => `- ${h.label} (${h.sshAlias} -> ${h.id}) | 远端插件: ${h.remotePluginVersion || '未部署'} | 状态: ${h.lastError || (h.lastSyncedAt ? '已同步' : '待同步')}`)
              : ['(无)']),
            '\n【从 ~/.ssh/config 发现的可接入主机】',
            ...(reg.available.length
              ? reg.available.map((h) => `- ${h.label} (${h.sshAlias} -> ${h.id})`)
              : ['(无)']),
          ];
          return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: reg };
        }

        if (!args.host) throw new Error(`action="${action}" 需要指定 host 参数`);

        if (action === 'add') {
          const reg = upsertManagedHost(dataDir, { sshAlias: args.host, label: args.label, enabled: true }, indexOptions);
          const added = resolveHost(dataDir, args.host, indexOptions);
          const syncRes = added ? await syncRemoteHost(added, { dataDir, indexOptions }) : null;
          return {
            content: [{ type: 'text', text: `已接入远端主机 ${args.host}。${syncRes?.ok ? `已同步 ${syncRes.data.threads.length} 条对话。` : `首次同步提示: ${syncRes?.error || '待同步'}`}` }],
            structuredContent: { registry: reg, sync: syncRes },
          };
        }

        if (action === 'remove') {
          const h = resolveHost(dataDir, args.host, indexOptions);
          const reg = removeManagedHost(dataDir, h?.id || args.host, indexOptions);
          return { content: [{ type: 'text', text: `已从侧边栏移除远端主机 ${args.host}。` }], structuredContent: reg };
        }

        const hostObj = resolveHost(dataDir, args.host, indexOptions);
        if (!hostObj) throw new Error(`未找到 SSH 主机: ${args.host}（请先用 action="add" 添加或检查 ~/.ssh/config）`);

        if (action === 'sync') {
          const syncRes = await syncRemoteHost(hostObj, { dataDir, indexOptions });
          return {
            content: [{ type: 'text', text: syncRes.ok ? `已同步 ${hostObj.label}：${syncRes.data.projects.length} 个项目，${syncRes.data.threads.length} 条对话。` : `同步失败 (${hostObj.label})：${syncRes.error}` }],
            structuredContent: syncRes,
          };
        }

        if (action === 'deploy') {
          const res = await deployRemoteHost(hostObj, { pluginRootDir, dataDir, indexOptions });
          return {
            content: [{ type: 'text', text: res.ok ? `已在远端 ${hostObj.label} 部署 Cross Threads v${res.version}（Node ${res.nodeVersion}，Codex MCP: ${res.codexConfigured ? '已接入' : '未检测到 ~/.codex'}）。` : `远端部署失败 (${hostObj.label})：${res.error || res.smokeOutput}` }],
            structuredContent: res,
          };
        }

        if (action === 'uninstall') {
          const res = await uninstallRemoteHost(hostObj, { dataDir, indexOptions });
          return {
            content: [{ type: 'text', text: `已从远端 ${hostObj.label} 卸载 Cross Threads：${(res.removed || []).join(', ') || '无残留'}。` }],
            structuredContent: res,
          };
        }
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
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args = {}) => {
      const payload = buildPanelStatePayload(args);
      if (args.query && args.deepSearch && !localOnly) {
        // Run live deep search across enabled remote hosts too
        const targets = payload.managedHosts.filter((h) => h.enabled);
        const remoteSearches = await Promise.all(
          targets.map(async (h) => ({
            hostId: h.id,
            threads: await searchRemoteHost(h, { query: args.query, source: args.source || 'all', limit: 25 }).catch(() => []),
          }))
        );
        const byHost = new Map(remoteSearches.map((x) => [x.hostId, x.threads]));
        for (const rg of payload.remoteGroups) {
          if (byHost.has(rg.host.id)) {
            rg.threads = byHost.get(rg.host.id);
          }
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
        const hostObj = resolveHost(dataDir, parsed.host, indexOptions);
        if (!hostObj) throw new Error(`未找到远端主机: ${parsed.host}`);
        const data = await readRemoteThread(hostObj, {
          ...args,
          source: parsed.source || undefined,
          id: parsed.id,
          includeCommentary: effectiveIncludeCommentary,
          maxChars: args.maxChars || 36000,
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
      const data = await resolveAndReadLinkedFile(args);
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
      description: 'Sync a single SSH remote host over SSH and refresh its local metadata cache.',
      inputSchema: {
        hostId: z.string().min(1),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args) => {
      if (localOnly) {
        return { content: [{ type: 'text', text: 'Local-only mode.' }], structuredContent: { ok: false, error: 'local-only mode' } };
      }
      const hostObj = resolveHost(dataDir, args.hostId, indexOptions);
      if (!hostObj) throw new Error(`未找到主机: ${args.hostId}`);
      const syncRes = await syncRemoteHost(hostObj, { dataDir, indexOptions });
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
      description: 'UI tool to add, update, remove, deploy, or uninstall SSH remote hosts.',
      inputSchema: {
        action: z.enum(['list', 'add', 'update', 'remove', 'deploy', 'uninstall']),
        hostId: z.string().optional(),
        sshAlias: z.string().optional(),
        label: z.string().optional(),
        enabled: z.boolean().optional(),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args) => {
      if (localOnly) {
        return { content: [{ type: 'text', text: 'Local-only mode.' }], structuredContent: { ok: false, error: '当前运行在远端本机模式' } };
      }
      let actionResult = { ok: true };
      if (args.action === 'add' || args.action === 'update') {
        upsertManagedHost(
          dataDir,
          { id: args.hostId, sshAlias: args.sshAlias || undefined, label: args.label, enabled: args.enabled !== false },
          indexOptions
        );
        const h = resolveHost(dataDir, args.hostId || args.sshAlias, indexOptions);
        if (h && args.action === 'add') {
          actionResult = await syncRemoteHost(h, { dataDir, indexOptions });
        }
      } else if (args.action === 'remove') {
        removeManagedHost(dataDir, args.hostId || args.sshAlias, indexOptions);
      } else if (args.action === 'deploy') {
        const h = resolveHost(dataDir, args.hostId || args.sshAlias, indexOptions);
        if (!h) throw new Error('未找到目标主机');
        actionResult = await deployRemoteHost(h, { pluginRootDir, dataDir, indexOptions });
      } else if (args.action === 'uninstall') {
        const h = resolveHost(dataDir, args.hostId || args.sshAlias, indexOptions);
        if (!h) throw new Error('未找到目标主机');
        actionResult = await uninstallRemoteHost(h, { dataDir, indexOptions });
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
      description: 'Persist sidebar folder expansion, collapsed hosts, export directory, and filter preferences.',
      inputSchema: {
        source: z.enum(['all', 'agy', 'codex']).optional(),
        includeCommentary: z.boolean().optional(),
        expandedProjects: z.array(z.string()).optional(),
        collapsedHosts: z.array(z.string()).optional(),
        exportDir: z.string().optional(),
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
  const server = createCrossThreadsServer({ dataDir: cli.dataDir, localOnly: cli.localOnly });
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
