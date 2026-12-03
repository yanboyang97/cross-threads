import fs from 'node:fs';
import path from 'node:path';
import { getHomeDir, normalizeFsPath, pathKey, safeTimeMs } from './paths.mjs';
import { querySqliteReadOnly } from './sqliteCompat.mjs';

function getCodexDir(options = {}) {
  if (options.codexDir) return options.codexDir;
  if (process.env.CODEX_HOME) return process.env.CODEX_HOME;
  return path.join(options.homeDir || getHomeDir(), '.codex');
}

export function readCodexProjects(options = {}) {
  const codexDir = getCodexDir(options);
  const dbPath = path.join(codexDir, 'state_5.sqlite');
  const projects = [];
  if (!fs.existsSync(dbPath)) return projects;

  try {
    const projRows = querySqliteReadOnly(dbPath, 'SELECT id, name FROM projects ORDER BY position ASC');
    const rootRows = querySqliteReadOnly(dbPath, 'SELECT project_id, path FROM project_roots ORDER BY position ASC');
    const rootsByProj = new Map();
    for (const r of rootRows) {
      const norm = normalizeFsPath(r.path);
      if (!norm) continue;
      if (!rootsByProj.has(r.project_id)) rootsByProj.set(r.project_id, []);
      rootsByProj.get(r.project_id).push(norm);
    }

    for (const p of projRows) {
      projects.push({
        source: 'codex',
        id: p.id,
        name: p.name || '',
        roots: rootsByProj.get(p.id) || [],
      });
    }
  } catch {
    // tables may differ on older Codex builds; fail gracefully
  }
  return projects;
}

function readCodexMemorySummaries(codexDir) {
  const map = new Map();
  const dbPath = path.join(codexDir, 'memories_1.sqlite');
  if (!fs.existsSync(dbPath)) return map;
  try {
    const rows = querySqliteReadOnly(dbPath, 'SELECT thread_id, rollout_summary FROM stage1_outputs');
    for (const r of rows) {
      if (r.thread_id && r.rollout_summary) {
        map.set(r.thread_id, String(r.rollout_summary).trim());
      }
    }
  } catch {
    // optional table
  }
  return map;
}

function isCodexSubagentSource(source) {
  if (!source) return false;
  const s = String(source).trim();
  return s.startsWith('{"subagent"') || s.includes('"subagent"');
}

export function readCodexThreads(options = {}) {
  const codexDir = getCodexDir(options);
  const dbPath = path.join(codexDir, 'state_5.sqlite');
  const threads = [];
  if (!fs.existsSync(dbPath)) return threads;

  const memorySummaries = readCodexMemorySummaries(codexDir);

  const rows = querySqliteReadOnly(
    dbPath,
    `
      SELECT
        id,
        rollout_path,
        created_at,
        updated_at,
        source,
        cwd,
        title,
        tokens_used,
        has_user_event,
        archived
      FROM threads
      ORDER BY updated_at DESC
    `
  );

  for (const row of rows) {
    const isSubagent = isCodexSubagentSource(row.source);
    if (isSubagent && !options.includeSubagents) continue;
    if (Number(row.archived || 0) && !options.includeArchived) continue;

    const normCwd = normalizeFsPath(row.cwd || '');
    const normRollout = normalizeFsPath(row.rollout_path || '');
    const rawTitle = cleanCodexUserText(row.title || '').replace(/\s+/g, ' ').trim();
    const title = rawTitle
      ? (rawTitle.length > 90 ? rawTitle.slice(0, 90) + '…' : rawTitle)
      : `Codex ${row.id.slice(0, 8)}`;

    const memSummary = memorySummaries.get(row.id) || '';
    const previewSource = memSummary || rawTitle;
    const preview = previewSource.length > 160 ? previewSource.slice(0, 160) + '…' : previewSource;

    threads.push({
      source: 'codex',
      id: row.id,
      title,
      preview,
      memorySummary: memSummary,
      projectPath: normCwd,
      workspacePaths: normCwd ? [normCwd] : [],
      rolloutPath: normRollout,
      updatedAt: safeTimeMs(row.updated_at),
      createdAt: safeTimeMs(row.created_at),
      tokensUsed: Number(row.tokens_used || 0),
      archived: Boolean(row.archived),
      isSubagent,
      hasTranscript: Boolean(normRollout && fs.existsSync(normRollout)),
      codexSource: row.source || '',
    });
  }

  return threads;
}

/**
 * Format Codex interactive question reply XML into natural readable text
 * and strip injected system/IDE/guardian harness blocks.
 */
export function cleanCodexUserText(text) {
  if (!text || typeof text !== 'string') return '';
  let s = text.trim();
  if (!s) return '';

  // Skip internal Guardian approval audit transcripts
  if (
    s.startsWith('The following is the Codex agent history added since your last approval assessment') ||
    s.includes('>>> TRANSCRIPT DELTA START') ||
    s.includes('>>> SENDER USER MESSAGES START')
  ) {
    return '';
  }

  // Convert `<send_user_message_question_reply>[...]</send_user_message_question_reply>` JSON into clean Q&A
  s = s.replace(
    /<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>/g,
    (_, inner) => {
      try {
        const arr = JSON.parse(inner);
        if (Array.isArray(arr)) {
          return arr
            .map((item) => {
              const q = item?.question ? `> 问题：${item.question}\n` : '';
              const a = item?.answer ?? '';
              return `${q}${a}`.trim();
            })
            .filter(Boolean)
            .join('\n\n');
        }
      } catch {
        // fallback strip tags
      }
      return inner.trim();
    }
  );

  // Strip AGENTS.md instruction header when wrapping <INSTRUCTIONS>...</INSTRUCTIONS>
  if (/<INSTRUCTIONS\b/i.test(s)) {
    s = s.replace(/^\s*#\s*AGENTS\.md instructions for [^\r\n]*\r?\n*/i, '');
  }

  // Strip known harness / IDE / system wrapper blocks
  const blockTags = [
    'environment_context',
    'app-context',
    'INSTRUCTIONS',
    'user_instructions',
    'permissions',
    'collaboration_mode',
    'turn_aborted',
    'skill',
    'skills_instructions',
    'system-reminder',
    'attached_files',
    'ide_context',
    'context',
  ];
  for (const tag of blockTags) {
    const re = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}(?:\\s+[^>]*)?>`, 'gi');
    s = s.replace(re, '');
  }

  // Strip OpenAI internal citation tokens if ever present
  s = s.replace(/\ue200[^\ue201]*\ue201/g, '');

  return s.replace(/\n{3,}/g, '\n\n').trim();
}

function cleanCodexAgentText(text) {
  if (!text || typeof text !== 'string') return '';
  return text
    .replace(/\ue200[^\ue201]*\ue201/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function normalizeCodexPhase(phase) {
  const p = String(phase || '').trim().toLowerCase();
  if (p === 'commentary') return 'commentary';
  if (p === 'plan') return 'plan';
  return 'final';
}

function formatImageAttachment(imgPath) {
  if (typeof imgPath === 'string' && imgPath.trim()) {
    const clean = normalizeFsPath(imgPath.trim());
    const name = path.basename(clean) || '图片附件';
    return `[图片附件: ${name}](<${clean}>)`;
  }
  return '[图片附件]';
}

function extractUserContentBlocks(content) {
  if (typeof content === 'string') return cleanCodexUserText(content);
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block) continue;
    if (typeof block === 'string') {
      const t = cleanCodexUserText(block);
      if (t) parts.push(t);
    } else if (
      (block.type === 'text' || block.type === 'Text' || block.type === 'input_text') &&
      typeof block.text === 'string'
    ) {
      const t = cleanCodexUserText(block.text);
      if (t) parts.push(t);
    } else if (
      block.type === 'localImage' ||
      block.type === 'LocalImage' ||
      block.type === 'local_image' ||
      block.type === 'input_image' ||
      block.type === 'image'
    ) {
      const imgPath = block.path || block.file_path || block.image_path || '';
      parts.push(formatImageAttachment(imgPath));
    }
  }
  return parts.join('\n').trim();
}

function extractUserMessageEventText(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const parts = [];
  if (typeof payload.message === 'string') {
    const t = cleanCodexUserText(payload.message);
    if (t) parts.push(t);
  } else if (payload.content !== undefined) {
    const t = extractUserContentBlocks(payload.content);
    if (t) parts.push(t);
  }

  const localImages = Array.isArray(payload.local_images)
    ? payload.local_images
    : Array.isArray(payload.localImages)
      ? payload.localImages
      : [];
  for (const img of localImages) {
    parts.push(formatImageAttachment(typeof img === 'string' ? img : img?.path || ''));
  }

  if (localImages.length === 0 && Array.isArray(payload.images) && payload.images.length > 0) {
    for (const img of payload.images) {
      parts.push(formatImageAttachment(typeof img === 'string' && !img.startsWith('data:') && !img.startsWith('http') ? img : ''));
    }
  }

  return parts.join('\n').trim();
}

function extractAgentMessageText(obj) {
  if (!obj || typeof obj !== 'object') return '';
  if (typeof obj.message === 'string') return cleanCodexAgentText(obj.message);
  if (typeof obj.text === 'string') return cleanCodexAgentText(obj.text);
  if (Array.isArray(obj.content)) {
    const parts = [];
    for (const block of obj.content) {
      if (!block) continue;
      if (typeof block === 'string') {
        const t = cleanCodexAgentText(block);
        if (t) parts.push(t);
      } else if (
        (block.type === 'output_text' || block.type === 'text' || block.type === 'Text') &&
        typeof block.text === 'string'
      ) {
        const t = cleanCodexAgentText(block.text);
        if (t) parts.push(t);
      }
    }
    return parts.join('\n').trim();
  }
  return '';
}

function filterCanonicalTurns(canonicalTurns, includeCommentary) {
  if (includeCommentary) return canonicalTurns;
  const visible = [];
  let carriedTools = new Map();
  for (const turn of canonicalTurns) {
    if (turn.role === 'user') {
      carriedTools = new Map();
      visible.push(turn);
    } else if (turn.phase === 'commentary') {
      for (const tool of turn.toolsUsed || []) {
        carriedTools.set(tool.name, (carriedTools.get(tool.name) || 0) + (tool.count || 1));
      }
    } else if (carriedTools.size > 0) {
      const merged = new Map(carriedTools);
      for (const tool of turn.toolsUsed || []) {
        merged.set(tool.name, (merged.get(tool.name) || 0) + (tool.count || 1));
      }
      carriedTools = new Map();
      visible.push({
        ...turn,
        toolsUsed: Array.from(merged.entries()).map(([name, count]) => ({ name, count })),
      });
    } else {
      visible.push(turn);
    }
  }
  return visible;
}

function isHistoryDbCompleteForRollout(dbPath, threadId, rolloutPath) {
  if (!rolloutPath || !fs.existsSync(rolloutPath)) return true;
  let fileSize = 0;
  try {
    fileSize = fs.statSync(rolloutPath).size;
  } catch {
    return true;
  }
  if (fileSize === 0) return true;
  if (!fs.existsSync(dbPath)) return false;

  try {
    const tables = querySqliteReadOnly(
      dbPath,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
    );
    const tableNames = tables.map((r) => String(r.name || ''));
    const candidateTables = [
      ...tableNames.filter((n) => n === 'thread_history_projection_state'),
      ...tableNames.filter((n) => n !== 'thread_history_projection_state' && /projection|cursor|state/i.test(n)),
    ];

    for (const table of candidateTables) {
      if (!/^[A-Za-z0-9_]+$/.test(table)) continue;
      const cols = querySqliteReadOnly(dbPath, `PRAGMA table_info(${table})`).map((c) => String(c.name || ''));
      const colSet = new Set(cols);
      const threadCol = colSet.has('thread_id') ? 'thread_id' : null;
      const offsetCol =
        ['next_rollout_byte_offset', 'rollout_byte_offset', 'byte_offset', 'projected_byte_offset'].find((c) =>
          colSet.has(c)
        ) || null;
      if (!threadCol || !offsetCol) continue;

      const selectCols = [offsetCol];
      const pathCol = ['rollout_path', 'source_rollout_path'].find((c) => colSet.has(c)) || null;
      const statusCol = ['status', 'state'].find((c) => colSet.has(c)) || null;
      const errorCol = ['error', 'last_error', 'projection_error'].find((c) => colSet.has(c)) || null;
      if (pathCol) selectCols.push(pathCol);
      if (statusCol) selectCols.push(statusCol);
      if (errorCol) selectCols.push(errorCol);

      const rows = querySqliteReadOnly(
        dbPath,
        `SELECT ${selectCols.join(', ')} FROM ${table} WHERE ${threadCol} = ?`,
        [threadId]
      );
      if (!rows.length) return false;

      const row = rows[0];
      const offset = Number(row[offsetCol]);
      if (!Number.isFinite(offset) || offset !== fileSize) return false;
      if (pathCol && row[pathCol]) {
        const dbPathKey = pathKey(normalizeFsPath(String(row[pathCol])));
        const fsPathKey = pathKey(normalizeFsPath(rolloutPath));
        if (dbPathKey && fsPathKey && dbPathKey !== fsPathKey) return false;
      }
      if (statusCol && row[statusCol]) {
        const st = String(row[statusCol]).trim().toLowerCase();
        if (['error', 'failed', 'stalled', 'corrupt', 'incomplete'].includes(st)) return false;
      }
      if (errorCol && row[errorCol] && String(row[errorCol]).trim()) return false;
      return true;
    }

    // No verifiable projection cursor table exists while a non-empty rollout JSONL exists on disk
    return false;
  } catch {
    return false;
  }
}

function readCodexTurnsFromHistoryDb(codexDir, threadId) {
  const dbPath = path.join(codexDir, 'thread_history_1.sqlite');
  if (!fs.existsSync(dbPath)) return null;

  try {
    const rows = querySqliteReadOnly(
      dbPath,
      `
        SELECT item_type, item_json, created_at_ms
        FROM thread_items
        WHERE thread_id = ?
        ORDER BY rollout_ordinal ASC
      `,
      [threadId]
    );

    if (!rows.length) return null;

    const canonicalTurns = [];
    let pendingTools = new Map();

    const bumpTool = (name) => {
      pendingTools.set(name, (pendingTools.get(name) || 0) + 1);
    };

    for (const row of rows) {
      let item;
      try {
        item = JSON.parse(row.item_json);
      } catch {
        continue;
      }
      const ts = safeTimeMs(row.created_at_ms);

      if (row.item_type === 'userMessage') {
        const text = extractUserContentBlocks(item.content);
        if (text) {
          pendingTools = new Map();
          canonicalTurns.push({
            index: canonicalTurns.length,
            role: 'user',
            timestamp: ts,
            text,
          });
        }
      } else if (row.item_type === 'agentMessage') {
        const text = extractAgentMessageText(item);
        const phase = normalizeCodexPhase(item.phase);
        if (!text) continue;

        const toolsUsed = Array.from(pendingTools.entries()).map(([name, count]) => ({ name, count }));
        pendingTools = new Map();
        canonicalTurns.push({
          index: canonicalTurns.length,
          role: 'assistant',
          phase,
          timestamp: ts,
          text,
          toolsUsed,
        });
      } else if (row.item_type === 'plan') {
        const text = extractAgentMessageText(item);
        if (text) {
          canonicalTurns.push({
            index: canonicalTurns.length,
            role: 'assistant',
            phase: 'plan',
            timestamp: ts,
            text,
            toolsUsed: [],
          });
        }
      } else if (row.item_type === 'commandExecution') {
        bumpTool('shell');
      } else if (row.item_type === 'fileChange') {
        bumpTool('file_edit');
      } else if (row.item_type === 'webSearch') {
        bumpTool('web_search');
      } else if (row.item_type === 'mcpToolCall') {
        bumpTool(item.tool || item.name || 'mcp');
      } else if (row.item_type === 'imageView') {
        bumpTool('view_image');
      }
    }

    return canonicalTurns;
  } catch {
    return null;
  }
}

function readCodexTurnsFromRollout(rolloutPath) {
  const norm = normalizeFsPath(rolloutPath);
  if (!norm || !fs.existsSync(norm)) return { canonicalTurns: [], sawRollback: false };

  const raw = fs.readFileSync(norm, 'utf8');
  const lines = raw.split(/\r?\n/);
  const records = [];
  let hasEventUserMsg = false;

  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      records.push(obj);
      if (obj.type === 'event_msg') {
        const pt = obj.payload?.type;
        const itemType = obj.payload?.item?.type;
        if (pt === 'user_message' || (pt === 'item_completed' && (itemType === 'UserMessage' || itemType === 'userMessage'))) {
          hasEventUserMsg = true;
        }
      }
    } catch {
      continue;
    }
  }

  const turnGroups = [];
  let currentGroup = null;
  let pendingTools = new Map();
  let sawRollback = false;

  const flushGroup = () => {
    if (currentGroup && currentGroup.messages.length > 0) {
      turnGroups.push(currentGroup);
    }
    currentGroup = null;
  };

  const ensureGroup = () => {
    if (!currentGroup) {
      currentGroup = { started: false, completed: false, messages: [] };
    }
    return currentGroup;
  };

  const mergeToolsInto = (targetList, toolMap) => {
    if (toolMap.size === 0) return targetList;
    const merged = new Map();
    for (const t of targetList || []) {
      merged.set(t.name, (merged.get(t.name) || 0) + (t.count || 1));
    }
    for (const [name, count] of toolMap.entries()) {
      merged.set(name, (merged.get(name) || 0) + count);
    }
    return Array.from(merged.entries()).map(([name, count]) => ({ name, count }));
  };

  const addUserMessage = (ts, text) => {
    if (!text) return;
    if (currentGroup && currentGroup.messages.length > 0) {
      const last = currentGroup.messages[currentGroup.messages.length - 1];
      if (last.role === 'user' && last.text === text) return;
    }
    if (
      currentGroup &&
      (currentGroup.completed ||
        currentGroup.messages.some((m) => m.role === 'assistant') ||
        (!currentGroup.started && currentGroup.messages.length > 0))
    ) {
      flushGroup();
    }
    const g = ensureGroup();
    pendingTools = new Map();
    g.messages.push({ role: 'user', timestamp: ts, text });
  };

  const addAssistantMessage = (ts, text, rawPhase, { fromTaskComplete = false } = {}) => {
    if (!text) return;
    const phase = normalizeCodexPhase(rawPhase);
    if (currentGroup?.completed) flushGroup();
    const g = ensureGroup();
    const last = g.messages[g.messages.length - 1];
    if (last && last.role === 'assistant' && last.text === text) {
      if (fromTaskComplete && last.phase === 'commentary') {
        last.phase = 'final';
      } else if (!fromTaskComplete && phase === 'commentary' && last.phase === 'final') {
        last.phase = 'commentary';
      }
      if (pendingTools.size > 0) {
        last.toolsUsed = mergeToolsInto(last.toolsUsed, pendingTools);
        pendingTools = new Map();
      }
      return;
    }
    const toolsUsed = Array.from(pendingTools.entries()).map(([name, count]) => ({ name, count }));
    pendingTools = new Map();
    g.messages.push({ role: 'assistant', phase, timestamp: ts, text, toolsUsed });
  };

  const handleTurnStart = () => {
    if (
      currentGroup &&
      (currentGroup.completed ||
        currentGroup.started ||
        currentGroup.messages.some((m) => m.role === 'assistant'))
    ) {
      flushGroup();
    }
    const g = ensureGroup();
    g.started = true;
  };

  const handleTurnEnd = () => {
    if (currentGroup) {
      currentGroup.completed = true;
      flushGroup();
    }
    pendingTools = new Map();
  };

  const handleRollback = (numTurns) => {
    sawRollback = true;
    flushGroup();
    pendingTools = new Map();
    const n = Math.max(0, Math.floor(Number(numTurns) || 0));
    if (n > 0 && turnGroups.length > 0) {
      turnGroups.splice(Math.max(0, turnGroups.length - n));
    }
  };

  for (const obj of records) {
    const ts = safeTimeMs(obj.timestamp);
    const pl = obj.payload || {};

    if (obj.type === 'event_msg') {
      const pt = pl.type;
      if (pt === 'task_started' || pt === 'turn_started') {
        handleTurnStart();
      } else if (pt === 'user_message') {
        addUserMessage(ts, extractUserMessageEventText(pl));
      } else if (pt === 'agent_message') {
        addAssistantMessage(ts, extractAgentMessageText(pl), pl.phase);
      } else if (pt === 'item_completed') {
        const item = pl.item || {};
        const it = item.type;
        if (it === 'UserMessage' || it === 'userMessage') {
          addUserMessage(ts, extractUserContentBlocks(item.content));
        } else if (it === 'AgentMessage' || it === 'agentMessage') {
          addAssistantMessage(ts, extractAgentMessageText(item), item.phase);
        } else if (it === 'Plan' || it === 'plan') {
          addAssistantMessage(ts, extractAgentMessageText(item), 'plan');
        }
      } else if (pt === 'task_complete' || pt === 'turn_complete') {
        if (pl.last_agent_message) {
          addAssistantMessage(ts, cleanCodexAgentText(String(pl.last_agent_message)), 'final', {
            fromTaskComplete: true,
          });
        }
        handleTurnEnd();
      } else if (pt === 'turn_aborted') {
        handleTurnEnd();
      } else if (pt === 'thread_rolled_back') {
        handleRollback(pl.num_turns ?? pl.numTurns ?? 0);
      }
    } else if (obj.type === 'response_item') {
      const pt = pl.type;
      if (pt === 'message') {
        if (pl.role === 'user' && !hasEventUserMsg) {
          addUserMessage(ts, extractUserContentBlocks(pl.content));
        } else if (pl.role === 'assistant') {
          addAssistantMessage(ts, extractAgentMessageText(pl), pl.phase);
        }
      } else if (pt === 'function_call' || pt === 'custom_tool_call') {
        const name = pl.name || 'tool';
        pendingTools.set(name, (pendingTools.get(name) || 0) + 1);
      } else if (pt === 'web_search_call') {
        pendingTools.set('web_search', (pendingTools.get('web_search') || 0) + 1);
      }
    }
  }

  flushGroup();

  const canonicalTurns = [];
  for (const g of turnGroups) {
    for (const msg of g.messages) {
      canonicalTurns.push({ ...msg, index: canonicalTurns.length });
    }
  }

  return { canonicalTurns, sawRollback };
}

export function readCodexTranscript(threadId, options = {}) {
  const codexDir = getCodexDir(options);
  const includeCommentary = options.includeCommentary !== false;
  const historyDbPath = path.join(codexDir, 'thread_history_1.sqlite');

  // 1. Resolve rollout_path from options or state_5.sqlite first so we can verify SQLite completeness
  let rolloutPath = options.rolloutPath || '';
  if (!rolloutPath) {
    const dbPath = path.join(codexDir, 'state_5.sqlite');
    if (fs.existsSync(dbPath)) {
      try {
        const rows = querySqliteReadOnly(dbPath, 'SELECT rollout_path FROM threads WHERE id = ?', [threadId]);
        if (rows[0]?.rollout_path) rolloutPath = rows[0].rollout_path;
      } catch {
        // ignore
      }
    }
  }
  const normRollout = normalizeFsPath(rolloutPath);
  const hasRolloutFile = Boolean(normRollout && fs.existsSync(normRollout));

  // 2. Fast path: pre-indexed thread_history_1.sqlite ONLY when no rollout exists or index is verified complete
  if (!hasRolloutFile || isHistoryDbCompleteForRollout(historyDbPath, threadId, normRollout)) {
    const dbCanonical = readCodexTurnsFromHistoryDb(codexDir, threadId);
    if (dbCanonical && dbCanonical.length > 0) {
      return {
        turns: filterCanonicalTurns(dbCanonical, includeCommentary),
        canonicalTotalTurns: dbCanonical.length,
        filePath: normalizeFsPath(historyDbPath),
        backend: 'thread_history_1.sqlite',
      };
    }
  }

  // 3. Canonical source of truth: rollout JSONL with upstream event & rollback semantics
  if (hasRolloutFile) {
    const { canonicalTurns, sawRollback } = readCodexTurnsFromRollout(normRollout);
    if (canonicalTurns.length > 0 || sawRollback) {
      return {
        turns: filterCanonicalTurns(canonicalTurns, includeCommentary),
        canonicalTotalTurns: canonicalTurns.length,
        filePath: normRollout,
        backend: 'rollout_jsonl',
      };
    }
  }

  // 4. Last-resort fallback to history DB if rollout was empty/unreadable without rollbacks
  const fallbackDb = readCodexTurnsFromHistoryDb(codexDir, threadId);
  if (fallbackDb && fallbackDb.length > 0) {
    return {
      turns: filterCanonicalTurns(fallbackDb, includeCommentary),
      canonicalTotalTurns: fallbackDb.length,
      filePath: normalizeFsPath(historyDbPath),
      backend: 'thread_history_1.sqlite',
    };
  }

  return {
    turns: [],
    canonicalTotalTurns: 0,
    filePath: normRollout,
    backend: 'rollout_jsonl',
  };
}
