import { readAgyProjects, readAgyThreads, readAgyTranscript } from './agyReader.mjs';
import { readCodexProjects, readCodexThreads, readCodexTranscript } from './codexReader.mjs';
import { extractThreadLinks, formatThreadLinksSection } from './links.mjs';
import {
  basenamePretty,
  isCodexQuickChatPath,
  isPathInside,
  normalizeFsPath,
  pathKey,
} from './paths.mjs';

export const GENERAL_PROJECT_KEY = '__general__';

/**
 * Build a unified index of projects and threads across Antigravity 2.0 and Codex Desktop.
 * Supports targeted `options.source` ("agy" | "codex" | "all") and isolates reader failures
 * so an error in one database never blocks the other healthy data source.
 */
export function buildUnifiedIndex(options = {}) {
  const requestedSource =
    options.source === 'agy' || options.source === 'codex' ? options.source : 'all';
  const includeAgy = requestedSource === 'all' || requestedSource === 'agy';
  const includeCodex = requestedSource === 'all' || requestedSource === 'codex';

  const errors = {};
  let agyProjects = [];
  let agyThreads = [];
  let codexProjects = [];
  let codexThreads = [];

  if (includeAgy) {
    try {
      agyProjects = readAgyProjects(options);
    } catch (err) {
      errors.agy = String(err?.message || err);
    }
    try {
      agyThreads = readAgyThreads(options);
    } catch (err) {
      const msg = String(err?.message || err);
      errors.agy = errors.agy ? `${errors.agy}; ${msg}` : msg;
    }
  }

  if (includeCodex) {
    try {
      codexProjects = readCodexProjects(options);
    } catch (err) {
      errors.codex = String(err?.message || err);
    }
    try {
      codexThreads = readCodexThreads(options);
    } catch (err) {
      const msg = String(err?.message || err);
      errors.codex = errors.codex ? `${errors.codex}; ${msg}` : msg;
    }
  }

  // Map normalized root pathKey -> unified project object
  const projectMap = new Map();

  const upsertProject = (rootPath, name, source) => {
    const norm = normalizeFsPath(rootPath);
    const key = pathKey(norm);
    if (!key) return null;
    let entry = projectMap.get(key);
    if (!entry) {
      entry = {
        key,
        name: name || basenamePretty(norm),
        aliases: [],
        path: norm,
        sources: [],
        agyCount: 0,
        codexCount: 0,
        totalCount: 0,
        latestUpdatedAt: 0,
      };
      projectMap.set(key, entry);
    } else if (name && name !== entry.name && !entry.aliases.includes(name)) {
      // Prefer AGY name or shorter human-friendly name, keep others as alias
      entry.aliases.push(name);
    }
    if (!entry.sources.includes(source)) {
      entry.sources.push(source);
    }
    return entry;
  };

  for (const p of agyProjects) {
    if (p.isSidecar) continue;
    for (const r of p.roots) {
      upsertProject(r, p.name, 'agy');
    }
  }
  for (const p of codexProjects) {
    for (const r of p.roots) {
      upsertProject(r, p.name, 'codex');
    }
  }

  // Sort known roots longest-first so nested folders match the deepest registered project
  const sortedRoots = () =>
    Array.from(projectMap.values()).sort((a, b) => b.key.length - a.key.length);

  let rootsList = sortedRoots();

  const generalProject = {
    key: GENERAL_PROJECT_KEY,
    name: '未归属项目 / 临时对话',
    aliases: ['outside-of-project', 'General'],
    path: '',
    sources: [],
    agyCount: 0,
    codexCount: 0,
    totalCount: 0,
    latestUpdatedAt: 0,
  };

  const assignThreadProject = (thread) => {
    const candidatePath = thread.projectPath || '';
    if (!candidatePath || (thread.source === 'codex' && isCodexQuickChatPath(candidatePath))) {
      return generalProject;
    }

    for (const proj of rootsList) {
      if (isPathInside(candidatePath, proj.path)) {
        return proj;
      }
    }

    // Ad-hoc real project directory not explicitly listed in config/projects
    const created = upsertProject(candidatePath, thread.sourceProjectName || basenamePretty(candidatePath), thread.source);
    rootsList = sortedRoots();
    return created || generalProject;
  };

  const allThreads = [];
  for (const t of [...agyThreads, ...codexThreads]) {
    const proj = assignThreadProject(t);
    if (t.source === 'agy') proj.agyCount++;
    else proj.codexCount++;
    proj.totalCount++;
    if (!proj.sources.includes(t.source)) proj.sources.push(t.source);
    if (t.updatedAt > proj.latestUpdatedAt) proj.latestUpdatedAt = t.updatedAt;

    allThreads.push({
      uid: `${t.source}:${t.id}`,
      source: t.source,
      id: t.id,
      title: t.title,
      preview: t.preview || '',
      memorySummary: t.memorySummary || '',
      projectKey: proj.key,
      projectName: proj.name,
      projectPath: proj.path || t.projectPath || '',
      threadCwd: t.projectPath || '',
      updatedAt: t.updatedAt,
      createdAt: t.createdAt,
      archived: Boolean(t.archived),
      isSubagent: Boolean(t.isSubagent),
      hasTranscript: Boolean(t.hasTranscript),
      stepCount: t.stepCount || 0,
      tokensUsed: t.tokensUsed || 0,
    });
  }

  allThreads.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  const projects = Array.from(projectMap.values()).filter((p) => p.totalCount > 0 || p.sources.length > 0);
  // Sort: dual-source shared projects first? Or most recently active first!
  // Most recently active first, with dual-source clearly flagged (`isShared: agyCount > 0 && codexCount > 0`).
  projects.sort((a, b) => (b.latestUpdatedAt || 0) - (a.latestUpdatedAt || 0));
  for (const p of projects) {
    p.isShared = p.agyCount > 0 && p.codexCount > 0;
  }
  if (generalProject.totalCount > 0) {
    generalProject.isShared = generalProject.agyCount > 0 && generalProject.codexCount > 0;
    projects.push(generalProject);
  }

  return {
    projects,
    threads: allThreads,
    errors,
    stats: {
      totalProjects: projects.length,
      sharedProjects: projects.filter((p) => p.key !== GENERAL_PROJECT_KEY && p.isShared).length,
      totalThreads: allThreads.length,
      agyThreads: agyThreads.length,
      codexThreads: codexThreads.length,
    },
  };
}

/**
 * Resolve a user-supplied `project` filter (exact key, folder path, project name, or substring).
 */
export function matchProjectKey(projects, projectFilter) {
  if (!projectFilter || projectFilter === 'all' || projectFilter === '*') return '';
  const raw = String(projectFilter).trim();
  if (!raw) return '';
  if (raw === GENERAL_PROJECT_KEY) return GENERAL_PROJECT_KEY;

  const fk = pathKey(raw);
  const lower = raw.toLowerCase();

  // 1. Exact key or path match
  for (const p of projects) {
    if (p.key === lower || (fk && p.key === fk)) return p.key;
  }
  // 2. Path containment match (e.g. caller passed a subfolder inside a project)
  if (fk) {
    const sorted = [...projects]
      .filter((p) => p.path)
      .sort((a, b) => b.key.length - a.key.length);
    for (const p of sorted) {
      if (isPathInside(raw, p.path)) return p.key;
    }
  }
  // 3. Exact name or alias match
  for (const p of projects) {
    if (p.name.toLowerCase() === lower || p.aliases.some((a) => a.toLowerCase() === lower)) {
      return p.key;
    }
  }
  // 4. Substring match on name, alias, or path
  for (const p of projects) {
    if (
      p.name.toLowerCase().includes(lower) ||
      p.path.toLowerCase().includes(lower) ||
      p.aliases.some((a) => a.toLowerCase().includes(lower))
    ) {
      return p.key;
    }
  }
  return '';
}

export function listUnifiedThreads(params = {}, options = {}) {
  const source = params.source === 'agy' || params.source === 'codex' ? params.source : 'all';
  const index = buildUnifiedIndex({
    ...options,
    source,
    includeArchived: Boolean(params.includeArchived),
    includeSubagents: Boolean(params.includeSubagents),
  });

  const resolvedProjectKey = params.project ? matchProjectKey(index.projects, params.project) : '';
  const query = (params.query || '').trim().toLowerCase();
  const limit = Math.min(Math.max(Number(params.limit) || 60, 1), 200);

  let filtered = index.threads;
  if (params.project && params.project !== 'all') {
    if (resolvedProjectKey) {
      filtered = filtered.filter((t) => t.projectKey === resolvedProjectKey);
    } else {
      // Unrecognized project filter -> try path/name substring on thread directly
      const q = String(params.project).toLowerCase();
      filtered = filtered.filter(
        (t) => t.projectName.toLowerCase().includes(q) || t.projectPath.toLowerCase().includes(q)
      );
    }
  }
  if (source !== 'all') {
    filtered = filtered.filter((t) => t.source === source);
  }
  if (query) {
    filtered = filtered.filter(
      (t) =>
        t.title.toLowerCase().includes(query) ||
        t.preview.toLowerCase().includes(query) ||
        t.projectName.toLowerCase().includes(query) ||
        t.id.toLowerCase().includes(query)
    );
  }

  return {
    projects: index.projects,
    activeProjectKey: resolvedProjectKey,
    threads: filtered.slice(0, limit),
    totalMatching: filtered.length,
    errors: index.errors,
    stats: index.stats,
  };
}

export function readUnifiedThread(params = {}, options = {}) {
  let { source, id } = params;
  if (typeof id === 'string') {
    const trimmed = id.trim();
    const convMatch = trimmed.match(/^conversation:\/\/([A-Za-z0-9._-]+)$/i);
    const threadUriMatch = trimmed.match(/^thread:\/\/(agy|codex)\/([A-Za-z0-9._-]+)$/i);
    if (convMatch) {
      source = source || 'agy';
      id = convMatch[1];
    } else if (threadUriMatch) {
      source = source || threadUriMatch[1].toLowerCase();
      id = threadUriMatch[2];
    } else if (!source && trimmed.includes(':')) {
      const idx = trimmed.indexOf(':');
      const maybe = trimmed.slice(0, idx);
      if (maybe === 'agy' || maybe === 'codex') {
        source = maybe;
        id = trimmed.slice(idx + 1);
      }
    } else {
      id = trimmed;
    }
  }

  const index = buildUnifiedIndex({
    ...options,
    source: source === 'agy' || source === 'codex' ? source : 'all',
    includeArchived: true,
    includeSubagents: true,
  });

  const thread = index.threads.find(
    (t) => (source ? t.source === source && t.id === id : t.id === id)
  );
  const resolvedSource = thread?.source || source;
  if (!resolvedSource || !id) {
    throw new Error('Missing required parameters: source ("agy" | "codex") and id');
  }

  const hasExplicitTurnIndices = Array.isArray(params.turnIndices) && params.turnIndices.length > 0;
  const includeCommentary =
    params.includeCommentary !== undefined ? Boolean(params.includeCommentary) : true;
  const transcript =
    resolvedSource === 'agy'
      ? readAgyTranscript(id, { ...options, includeCommentary })
      : readCodexTranscript(id, { ...options, includeCommentary });

  const allTurns = transcript.turns || [];
  const mode = params.mode || 'full'; // 'digest' | 'recent' | 'full'
  const maxChars = Math.min(Math.max(Number(params.maxChars) || 32000, 1000), 120000);

  let selectedTurns = allTurns;
  if (hasExplicitTurnIndices) {
    const set = new Set(params.turnIndices.map((n) => Number(n)));
    selectedTurns = allTurns.filter((t) => set.has(t.index));
  } else if (mode === 'recent') {
    selectedTurns = allTurns.slice(-10);
  } else if (mode === 'digest') {
    // First 2 turns + last 6 turns (or all if <= 8)
    if (allTurns.length > 8) {
      selectedTurns = [...allTurns.slice(0, 2), ...allTurns.slice(-6)];
    }
  }

  const threadMeta = thread || {
    uid: `${resolvedSource}:${id}`,
    source: resolvedSource,
    id,
    title: `${resolvedSource.toUpperCase()} ${id.slice(0, 8)}`,
    preview: '',
    projectKey: GENERAL_PROJECT_KEY,
    projectName: '未知项目',
    projectPath: '',
    threadCwd: '',
    updatedAt: 0,
    createdAt: 0,
  };

  const links = extractThreadLinks(selectedTurns, threadMeta);
  const formattedCitation = formatThreadCitation(threadMeta, selectedTurns, {
    mode,
    maxChars,
    totalTurns: allTurns.length,
    links,
  });

  return {
    thread: threadMeta,
    totalTurns: allTurns.length,
    turns: selectedTurns,
    filePath: transcript.filePath || '',
    links,
    formattedCitation,
  };
}

export function formatThreadCitation(thread, turns, options = {}) {
  const sourceLabel = thread.source === 'agy' ? 'Antigravity (AGY)' : 'Codex Desktop';
  const hostSuffix = thread.hostId && thread.hostId !== 'local' ? ` @ ${thread.hostLabel}` : '';
  const maxChars = options.maxChars || 16000;
  const dateStr = thread.updatedAt ? new Date(thread.updatedAt).toLocaleString('zh-CN', { hour12: false }) : '未知时间';

  const links = options.links || extractThreadLinks(turns, thread);
  const linksSection = formatThreadLinksSection(links, thread);
  const footerReserve = linksSection ? Math.min(linksSection.length + 20, Math.floor(maxChars * 0.35)) : 0;
  const bodyBudget = Math.max(800, maxChars - footerReserve);

  const headerLines = [
    `[跨工具对话引用 | ${sourceLabel}${hostSuffix}]`,
    `标题: ${thread.title}`,
    `项目: ${thread.projectName}${thread.projectPath ? ` (${thread.projectPath})` : ''}`,
    `会话ID: ${thread.uid || `${thread.source}:${thread.id}`}`,
    `更新时间: ${dateStr}`,
  ];
  if (options.totalTurns && turns.length < options.totalTurns) {
    headerLines.push(`摘选范围: 共 ${options.totalTurns} 条消息，当前引用 ${turns.length} 条`);
  }
  if (thread.memorySummary && turns.length === 0) {
    headerLines.push('', '--- 摘要 ---', thread.memorySummary);
  }

  const parts = [headerLines.join('\n'), ''];
  let used = parts[0].length;

  for (const t of turns) {
    const roleLabel =
      t.role === 'user'
        ? `### [Turn #${t.index + 1}] 用户`
        : `### [Turn #${t.index + 1}] ${thread.source === 'agy' ? 'AGY' : 'Codex'}${t.phase === 'commentary' ? ' (过程说明)' : ''}`;
    const toolNote =
      Array.isArray(t.toolsUsed) && t.toolsUsed.length
        ? `\n> 调用工具: ${t.toolsUsed.map((x) => `${x.name}×${x.count}`).join(', ')}`
        : '';

    const blockHeader = `${roleLabel}${toolNote}\n`;
    const remaining = bodyBudget - used - blockHeader.length - 60;
    if (remaining <= 120) {
      parts.push(`\n...(已达到 ${maxChars} 字符引用上限，可按需使用 read_thread 指定 turnIndices 读取更多轮次)`);
      break;
    }

    let body = t.text || '';
    if (body.length > remaining) {
      body = body.slice(0, remaining) + '\n...(单条内容已截断)';
    }
    const block = `${blockHeader}${body}\n`;
    parts.push(block);
    used += block.length;
  }

  if (linksSection) {
    parts.push('', linksSection);
  }

  return parts.join('\n').trim();
}

export function searchUnifiedThreads(params = {}, options = {}) {
  const query = (params.query || '').trim();
  if (!query) {
    return listUnifiedThreads(params, options);
  }
  const qLower = query.toLowerCase();
  const limit = Math.min(Math.max(Number(params.limit) || 20, 1), 60);
  const scanContentLimit = Math.min(Math.max(Number(params.scanLimit) || 35, 5), 80);

  const base = listUnifiedThreads(
    {
      project: params.project,
      source: params.source,
      includeArchived: params.includeArchived,
      includeSubagents: params.includeSubagents,
      limit: 200,
    },
    options
  );

  const matches = [];
  const seen = new Set();

  // Pass 1: metadata / title / preview / memorySummary matches
  for (const t of base.threads) {
    const haystack = `${t.title}\n${t.preview}\n${t.memorySummary || ''}`.toLowerCase();
    if (haystack.includes(qLower)) {
      seen.add(t.uid);
      matches.push({
        ...t,
        matchType: 'metadata',
        snippet: t.preview || t.title,
      });
    }
  }

  // Pass 2: content scan across top recent candidate threads
  let scanned = 0;
  for (const t of base.threads) {
    if (matches.length >= limit || scanned >= scanContentLimit) break;
    if (seen.has(t.uid)) continue;
    scanned++;
    try {
      const tr =
        t.source === 'agy'
          ? readAgyTranscript(t.id, options)
          : readCodexTranscript(t.id, { ...options, includeCommentary: false });
      for (const turn of tr.turns || []) {
        const idx = (turn.text || '').toLowerCase().indexOf(qLower);
        if (idx >= 0) {
          const start = Math.max(0, idx - 60);
          const end = Math.min(turn.text.length, idx + query.length + 120);
          const snippet = (start > 0 ? '…' : '') + turn.text.slice(start, end).replace(/\s+/g, ' ') + (end < turn.text.length ? '…' : '');
          seen.add(t.uid);
          matches.push({
            ...t,
            matchType: 'content',
            matchedTurnIndex: turn.index,
            snippet,
          });
          break;
        }
      }
    } catch {
      // skip unreadable transcript
    }
  }

  return {
    projects: base.projects,
    activeProjectKey: base.activeProjectKey,
    threads: matches.slice(0, limit),
    totalMatching: matches.length,
    scannedContentCount: scanned,
    stats: base.stats,
  };
}
