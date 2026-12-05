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

  const upsertProject = (rootPath, name, source, { isAdHoc = false } = {}) => {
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
        isAdHoc,
      };
      projectMap.set(key, entry);
    } else {
      if (!isAdHoc) entry.isAdHoc = false;
      if (name && name !== entry.name && !entry.aliases.includes(name)) {
        // Prefer AGY name or shorter human-friendly name, keep others as alias
        entry.aliases.push(name);
      }
    }
    if (!entry.sources.includes(source)) {
      entry.sources.push(source);
    }
    return entry;
  };

  for (const p of agyProjects) {
    if (p.isSidecar) continue;
    for (const r of p.roots) {
      upsertProject(r, p.name, 'agy', { isAdHoc: false });
    }
  }
  for (const p of codexProjects) {
    for (const r of p.roots) {
      upsertProject(r, p.name, 'codex', { isAdHoc: false });
    }
  }

  // Only explicitly registered projects participate in containment matching (longest-first).
  // Ad-hoc thread cwds match strictly by exact pathKey so grouping is order-independent
  // and broad directories (e.g. Desktop, /home/user/work) never swallow unrelated subfolders.
  const registeredRoots = Array.from(projectMap.values()).sort((a, b) => b.key.length - a.key.length);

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
    isAdHoc: false,
  };

  const assignThreadProject = (thread) => {
    const candidatePath = thread.projectPath || '';
    if (!candidatePath || (thread.source === 'codex' && isCodexQuickChatPath(candidatePath))) {
      return generalProject;
    }

    for (const proj of registeredRoots) {
      if (isPathInside(candidatePath, proj.path)) {
        return proj;
      }
    }

    // Ad-hoc real project directory not explicitly listed in config/projects (matched by exact pathKey only)
    const exactKey = pathKey(candidatePath);
    const existingAdHoc = exactKey ? projectMap.get(exactKey) : null;
    if (existingAdHoc) return existingAdHoc;
    const created = upsertProject(
      candidatePath,
      thread.sourceProjectName || basenamePretty(candidatePath),
      thread.source,
      { isAdHoc: true }
    );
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
  const limit = Math.min(Math.max(Number(params.limit) || 60, 1), 500);
  const offset = Math.max(0, Math.floor(Number(params.offset) || 0));

  let filtered = index.threads;
  if (params.project && params.project !== 'all' && params.project !== '*') {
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

  const sliced = filtered.slice(offset, offset + limit);
  return {
    projects: index.projects,
    activeProjectKey: resolvedProjectKey,
    threads: sliced,
    totalMatching: filtered.length,
    offset,
    hasMore: offset + sliced.length < filtered.length,
    errors: index.errors,
    stats: index.stats,
  };
}

function isSafeThreadId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9._-]+$/.test(id) && !id.includes('..');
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
    } else if (trimmed.includes(':')) {
      const idx = trimmed.indexOf(':');
      const maybe = trimmed.slice(0, idx).toLowerCase();
      if (maybe === 'agy' || maybe === 'codex') {
        // Always strip matching `agy:` / `codex:` prefix even when `source` is explicitly provided
        source = source || maybe;
        id = trimmed.slice(idx + 1);
      } else {
        id = trimmed;
      }
    } else {
      id = trimmed;
    }
  }

  if (!id) {
    throw new Error('Missing required parameter: id');
  }
  if (!isSafeThreadId(id)) {
    throw new Error(`无效的对话 ID 格式: ${id}`);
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
  if (!resolvedSource) {
    throw new Error(`未找到对话: ${id}（若为未索引对话，请指定 source="agy" 或 "codex"）`);
  }

  const hasExplicitTurnIndices = Array.isArray(params.turnIndices) && params.turnIndices.length > 0;
  const includeCommentary =
    params.includeCommentary !== undefined ? Boolean(params.includeCommentary) : true;
  const transcript =
    resolvedSource === 'agy'
      ? readAgyTranscript(id, { ...options, includeCommentary })
      : readCodexTranscript(id, { ...options, includeCommentary });

  const allTurns = transcript.turns || [];
  const canonicalTotalTurns = transcript.canonicalTotalTurns ?? allTurns.length;
  if (!thread && allTurns.length === 0 && canonicalTotalTurns === 0) {
    throw new Error(`未找到对话: ${resolvedSource}:${id}`);
  }

  const mode = params.mode || 'full'; // 'digest' | 'recent' | 'full'
  const maxChars = Math.min(Math.max(Number(params.maxChars) || 32000, 1000), 120000);
  const startTurnIndex =
    params.startTurnIndex !== undefined && params.startTurnIndex !== null && params.startTurnIndex !== ''
      ? Math.max(0, Number(params.startTurnIndex) || 0)
      : null;

  let selectedTurns = allTurns;
  if (hasExplicitTurnIndices) {
    const set = new Set(params.turnIndices.map((n) => Number(n)));
    selectedTurns = allTurns.filter((t) => set.has(t.index));
  } else if (startTurnIndex !== null) {
    selectedTurns = allTurns.filter((t) => t.index >= startTurnIndex);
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

  const applyBudgetToTurns = params.applyBudgetToTurns === true;
  const budgeted = budgetThreadTurnsAndCitation(threadMeta, selectedTurns, {
    mode,
    maxChars,
    totalTurns: allTurns.length,
    canonicalTotalTurns,
    includeCommentary,
    applyBudgetToTurns,
  });

  return {
    thread: threadMeta,
    totalTurns: allTurns.length,
    canonicalTotalTurns,
    turns: applyBudgetToTurns ? budgeted.turns : selectedTurns,
    returnedTurns: applyBudgetToTurns ? budgeted.turns.length : selectedTurns.length,
    truncated: budgeted.truncated,
    maxChars,
    nextTurnIndex: budgeted.nextTurnIndex,
    filePath: transcript.filePath || '',
    links: budgeted.links,
    formattedCitation: budgeted.formattedCitation,
  };
}

function trimLinesToBudget(text, maxLen) {
  if (!text || maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  const lines = text.split('\n');
  const out = [];
  let used = 0;
  for (const ln of lines) {
    const add = (out.length ? 1 : 0) + ln.length;
    if (used + add > maxLen) break;
    out.push(ln);
    used += add;
  }
  return out.join('\n').trim();
}

function capExtractedLinks(links) {
  if (!links) return { files: [], threads: [], urls: [] };
  return {
    files: (links.files || []).slice(0, 30),
    threads: (links.threads || []).slice(0, 20),
    urls: (links.urls || []).slice(0, 20),
  };
}

export function budgetThreadTurnsAndCitation(thread, selectedTurns, options = {}) {
  const sourceLabel = thread.source === 'agy' ? 'Antigravity (AGY)' : 'Codex Desktop';
  const hostSuffix = thread.hostId && thread.hostId !== 'local' ? ` @ ${thread.hostLabel}` : '';
  const maxChars = Math.min(Math.max(Number(options.maxChars) || 16000, 200), 120000);
  const dateStr = thread.updatedAt ? new Date(thread.updatedAt).toLocaleString('zh-CN', { hour12: false }) : '未知时间';

  const safeTitle = String(thread.title || '').slice(0, 160);
  const safeProjPath = thread.projectPath ? String(thread.projectPath).slice(0, 140) : '';
  const headerLines = [
    `[跨工具对话引用 | ${sourceLabel}${hostSuffix}]`,
    `标题: ${safeTitle}`,
    `项目: ${thread.projectName}${safeProjPath ? ` (${safeProjPath})` : ''}`,
    `会话ID: ${thread.uid || `${thread.source}:${thread.id}`}`,
    `更新时间: ${dateStr}`,
  ];
  if (options.totalTurns && selectedTurns.length < options.totalTurns) {
    headerLines.push(`摘选范围: 共 ${options.totalTurns} 条消息，当前范围 ${selectedTurns.length} 条`);
  }
  if (
    options.includeCommentary === false &&
    options.canonicalTotalTurns &&
    options.canonicalTotalTurns > (options.totalTurns ?? selectedTurns.length)
  ) {
    const hidden = options.canonicalTotalTurns - (options.totalTurns ?? selectedTurns.length);
    headerLines.push(`过程说明: 已折叠 ${hidden} 条中间过程消息（传入 includeCommentary=true 可查看完整 ${options.canonicalTotalTurns} 轮）`);
  }
  if (thread.memorySummary && selectedTurns.length === 0) {
    const sumBudget = Math.max(120, maxChars - headerLines.join('\n').length - 40);
    headerLines.push('', '--- 摘要 ---', String(thread.memorySummary).slice(0, sumBudget));
  }

  let headerText = headerLines.join('\n');
  if (headerText.length > Math.floor(maxChars * 0.45)) {
    headerText = trimLinesToBudget(headerText, Math.floor(maxChars * 0.45)) || headerText.slice(0, Math.floor(maxChars * 0.45));
  }

  const rawLinks = options.links || extractThreadLinks(selectedTurns, thread);
  const rawLinksSection = formatThreadLinksSection(rawLinks, thread);
  const footerReserve = rawLinksSection
    ? Math.min(rawLinksSection.length + 2, Math.floor(maxChars * 0.25))
    : 0;
  const bodyBudget = Math.max(160, maxChars - headerText.length - footerReserve - 20);

  const parts = [headerText, ''];
  const budgetedTurns = [];
  let usedBody = 0;
  let usedTurnText = 0;
  let truncated = false;
  let nextTurnIndex = null;

  for (let i = 0; i < selectedTurns.length; i++) {
    const t = selectedTurns[i];
    const roleLabel =
      t.role === 'user'
        ? `### [Turn #${t.index + 1}] 用户`
        : `### [Turn #${t.index + 1}] ${thread.source === 'agy' ? 'AGY' : 'Codex'}${t.phase === 'commentary' ? ' (过程说明)' : ''}`;
    const toolNote =
      Array.isArray(t.toolsUsed) && t.toolsUsed.length
        ? `\n> 调用工具: ${t.toolsUsed.map((x) => `${x.name}×${x.count}`).join(', ')}`
        : '';

    const blockHeader = `${roleLabel}${toolNote}\n`;
    const hasMoreAfter = i + 1 < selectedTurns.length;
    const pageHint = `\n...(已达到 ${maxChars} 字符引用上限，可传入 startTurnIndex=${t.index} 或 turnIndices 读取后续轮次)`;
    const remainingForTurn = bodyBudget - usedBody - blockHeader.length - (hasMoreAfter ? 72 : 12);

    if (budgetedTurns.length > 0 && remainingForTurn < 80) {
      truncated = true;
      nextTurnIndex = t.index;
      if (usedBody + pageHint.length <= bodyBudget + 40) {
        parts.push(pageHint);
      }
      break;
    }

    const rawText = String(t.text || '');
    const maxTurnText = Math.max(
      40,
      Math.min(
        Math.max(40, bodyBudget - usedBody - blockHeader.length - 20),
        Math.max(40, maxChars - usedTurnText)
      )
    );

    if (rawText.length > maxTurnText) {
      // If we already placed at least one turn on this page, stop BEFORE this turn and point nextTurnIndex
      // to it so its remaining content is never silently dropped during pagination.
      if (budgetedTurns.length > 0) {
        truncated = true;
        nextTurnIndex = t.index;
        if (usedBody + pageHint.length <= bodyBudget + 40) {
          parts.push(pageHint);
        }
        break;
      }
      const suffix = '\n...(单条内容已截断)';
      const cutLen = Math.max(16, maxTurnText - suffix.length);
      const trimmedText = rawText.slice(0, cutLen) + suffix;
      budgetedTurns.push({
        ...t,
        text: trimmedText,
        truncated: true,
        originalCharLength: rawText.length,
      });
      const block = `${blockHeader}${trimmedText}\n`;
      parts.push(block);
      usedBody += block.length;
      usedTurnText += trimmedText.length;
      truncated = true;
      if (hasMoreAfter) {
        nextTurnIndex = selectedTurns[i + 1].index;
        const contHint = `\n...(已达到 ${maxChars} 字符引用上限，可传入 startTurnIndex=${nextTurnIndex} 读取后续轮次)`;
        if (headerText.length + usedBody + contHint.length + footerReserve <= maxChars) {
          parts.push(contHint);
        }
        break;
      }
    } else {
      budgetedTurns.push({ ...t });
      const block = `${blockHeader}${rawText}\n`;
      parts.push(block);
      usedBody += block.length;
      usedTurnText += rawText.length;
    }
  }

  const effectiveLinks = options.applyBudgetToTurns
    ? capExtractedLinks(extractThreadLinks(budgetedTurns, thread))
    : rawLinks;
  const effectiveLinksSection = options.applyBudgetToTurns
    ? formatThreadLinksSection(effectiveLinks, thread)
    : rawLinksSection;

  let formattedCitation = parts.join('\n').trim();
  if (effectiveLinksSection) {
    const availForLinks = maxChars - formattedCitation.length - 2;
    if (availForLinks >= 60) {
      const clippedLinks = trimLinesToBudget(effectiveLinksSection, availForLinks);
      if (clippedLinks) {
        formattedCitation = `${formattedCitation}\n\n${clippedLinks}`.trim();
      }
    }
  }

  if (formattedCitation.length > maxChars) {
    const ell = '\n…';
    formattedCitation = formattedCitation.slice(0, Math.max(0, maxChars - ell.length)).trimEnd() + ell;
    truncated = true;
  }

  return {
    turns: budgetedTurns,
    links: effectiveLinks,
    formattedCitation,
    truncated,
    nextTurnIndex,
  };
}

export function formatThreadCitation(thread, turns, options = {}) {
  return budgetThreadTurnsAndCitation(thread, turns, { ...options, applyBudgetToTurns: false }).formattedCitation;
}

function findCaseInsensitiveMatchIndex(original, query) {
  if (!original || !query) return -1;
  const origLower = original.toLowerCase();
  const qLower = query.toLowerCase();
  const idx = origLower.indexOf(qLower);
  if (idx < 0) return -1;
  if (origLower.length === original.length) return idx;
  // Fallback for Unicode characters whose lowercase length differs (e.g. Turkish İ)
  try {
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = original.match(new RegExp(escaped, 'i'));
    if (m && typeof m.index === 'number') return m.index;
  } catch {}
  return Math.min(idx, Math.max(0, original.length - 1));
}

export function searchUnifiedThreads(params = {}, options = {}) {
  const query = (params.query || '').trim();
  if (!query) {
    return listUnifiedThreads(params, options);
  }
  const qLower = query.toLowerCase();
  const limit = Math.min(Math.max(Number(params.limit) || 20, 1), 60);
  const scanOffset = Math.max(0, Number(params.scanOffset) || 0);
  const metaOffset = Math.max(0, Number(params.metaOffset) || 0);
  const skipMetadata = params.skipMetadata === true || scanOffset > 0;
  const scanContentLimit = Math.min(Math.max(Number(params.scanLimit) || 50, 5), 200);
  const source = params.source === 'agy' || params.source === 'codex' ? params.source : 'all';

  // Build full index WITHOUT artificial 200-thread truncation so title/preview/summary search covers 100% of threads
  const index = buildUnifiedIndex({
    ...options,
    source,
    includeArchived: Boolean(params.includeArchived),
    includeSubagents: Boolean(params.includeSubagents),
  });

  const resolvedProjectKey = params.project ? matchProjectKey(index.projects, params.project) : '';
  let candidates = index.threads;
  if (params.project && params.project !== 'all' && params.project !== '*') {
    if (resolvedProjectKey) {
      candidates = candidates.filter((t) => t.projectKey === resolvedProjectKey);
    } else {
      const qProj = String(params.project).toLowerCase();
      candidates = candidates.filter(
        (t) => t.projectName.toLowerCase().includes(qProj) || t.projectPath.toLowerCase().includes(qProj)
      );
    }
  }
  if (source !== 'all') {
    candidates = candidates.filter((t) => t.source === source);
  }

  const allMetaMatches = [];
  const metaSeen = new Set();

  // Pass 1: full metadata / title / preview / memorySummary / id scan (100% of candidates)
  for (const t of candidates) {
    const haystack = `${t.title}\n${t.preview}\n${t.memorySummary || ''}\n${t.id}`.toLowerCase();
    if (haystack.includes(qLower)) {
      metaSeen.add(t.uid);
      allMetaMatches.push({
        ...t,
        matchType: 'metadata',
        snippet: t.preview || t.title,
      });
    }
  }

  const matches = [];
  let hasMoreMetadata = false;
  let nextMetaOffset = null;
  if (!skipMetadata) {
    const metaPage = allMetaMatches.slice(metaOffset, metaOffset + limit);
    matches.push(...metaPage);
    if (metaOffset + metaPage.length < allMetaMatches.length) {
      hasMoreMetadata = true;
      nextMetaOffset = metaOffset + metaPage.length;
    }
  }

  // Pass 2: paged content scan across non-metadata-matched candidates
  const bodyCandidates = candidates.filter((t) => !metaSeen.has(t.uid));
  const windowCandidates = bodyCandidates.slice(scanOffset, scanOffset + scanContentLimit);
  let scanned = 0;
  let stoppedEarlyByLimit = false;
  for (const t of windowCandidates) {
    if (matches.length >= limit) {
      stoppedEarlyByLimit = true;
      break;
    }
    scanned++;
    try {
      const tr =
        t.source === 'agy'
          ? readAgyTranscript(t.id, { ...options, includeCommentary: false })
          : readCodexTranscript(t.id, { ...options, includeCommentary: false });
      for (const turn of tr.turns || []) {
        const text = turn.text || '';
        const idx = findCaseInsensitiveMatchIndex(text, query);
        if (idx >= 0) {
          const start = Math.max(0, idx - 60);
          const end = Math.min(text.length, idx + query.length + 120);
          const snippet = (start > 0 ? '…' : '') + text.slice(start, end).replace(/\s+/g, ' ') + (end < text.length ? '…' : '');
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

  const contentScannedThrough = Math.min(scanOffset + scanned, bodyCandidates.length);
  const hasMoreContent = contentScannedThrough < bodyCandidates.length;
  // When metadata filled `limit` on offset 0 (`scanned === 0`), callers must pass `skipMetadata: true`
  // to scan body candidates starting at 0 without looping endlessly on the same metadata page.
  const nextScanRequiresSkipMetadata = hasMoreContent && contentScannedThrough === scanOffset;

  return {
    projects: index.projects,
    activeProjectKey: resolvedProjectKey,
    threads: matches.slice(0, limit),
    totalMatching: matches.length,
    scannedContentCount: scanned,
    coverage: {
      totalCandidates: candidates.length,
      metadataScanned: candidates.length,
      metadataMatches: metaSeen.size,
      metadataOffset: skipMetadata ? metaSeen.size : metaOffset,
      hasMoreMetadata,
      nextMetaOffset,
      contentEligible: bodyCandidates.length,
      contentScanOffset: scanOffset,
      contentScanned: scanned,
      contentScannedThrough,
      hasMoreContent,
      nextScanOffset: hasMoreContent ? contentScannedThrough : null,
      nextScanRequiresSkipMetadata,
      stoppedEarlyByLimit,
    },
    stats: index.stats,
  };
}
