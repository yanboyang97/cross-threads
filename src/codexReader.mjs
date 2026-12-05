import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { getHomeDir, normalizeFsPath, pathKey, safeTimeMs } from './paths.mjs';
import { querySqliteReadOnly } from './sqliteCompat.mjs';

const HAS_ZSTD = typeof zlib.zstdDecompressSync === 'function';
const MAX_ZSTD_COMPRESSED_BYTES = 128 * 1024 * 1024;

function resolveReadableRollout(rolloutPath) {
  const norm = normalizeFsPath(rolloutPath || '');
  if (!norm) return null;
  if (fs.existsSync(norm)) {
    const compressed = norm.toLowerCase().endsWith('.zst');
    return { path: norm, compressed };
  }
  if (!norm.toLowerCase().endsWith('.zst') && fs.existsSync(`${norm}.zst`)) {
    return { path: `${norm}.zst`, compressed: true };
  }
  return null;
}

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

  // Introspect columns via querySqliteReadOnly so EPERM/EACCES propagates and schema drift degrades gracefully
  const colRows = querySqliteReadOnly(dbPath, 'PRAGMA table_info(threads)');
  if (!colRows.length) return threads;
  const colSet = new Set(colRows.map((c) => String(c.name || '')));
  if (!colSet.has('id')) {
    throw new Error('Codex threads table is missing required id column');
  }

  const memorySummaries = readCodexMemorySummaries(codexDir);
  const colExpr = (name, fallback) => (colSet.has(name) ? name : `${fallback} AS ${name}`);
  const orderCol = colSet.has('updated_at') ? 'updated_at' : (colSet.has('created_at') ? 'created_at' : 'id');

  const rows = querySqliteReadOnly(
    dbPath,
    `
      SELECT
        id,
        ${colExpr('rollout_path', "''")},
        ${colExpr('created_at', '0')},
        ${colExpr('updated_at', '0')},
        ${colExpr('source', "''")},
        ${colExpr('cwd', "''")},
        ${colExpr('title', "''")},
        ${colExpr('tokens_used', '0')},
        ${colExpr('archived', '0')}
      FROM threads
      ORDER BY ${orderCol} DESC
    `
  );

  for (const row of rows) {
    const isSubagent = isCodexSubagentSource(row.source);
    if (isSubagent && !options.includeSubagents) continue;
    if (Number(row.archived || 0) && !options.includeArchived) continue;

    const normCwd = normalizeFsPath(row.cwd || '');
    const normRollout = normalizeFsPath(row.rollout_path || '');
    const readableRollout = resolveReadableRollout(normRollout);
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
      rolloutPath: readableRollout ? readableRollout.path : normRollout,
      updatedAt: safeTimeMs(row.updated_at),
      createdAt: safeTimeMs(row.created_at),
      tokensUsed: Number(row.tokens_used || 0),
      archived: Boolean(row.archived),
      isSubagent,
      hasTranscript: Boolean(readableRollout),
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

  // Strip known harness / IDE / system wrapper blocks (avoid stripping generic user <context>/<skill> prose)
  const blockTags = [
    'environment_context',
    'app-context',
    'INSTRUCTIONS',
    'user_instructions',
    'permissions',
    'collaboration_mode',
    'turn_aborted',
    'skills_instructions',
    'system-reminder',
    'attached_files',
    'ide_context',
  ];
  for (const tag of blockTags) {
    const re = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}(?:\\s+[^>]*)?>`, 'gi');
    s = s.replace(re, '');
  }
  // Only strip Codex harness <skill> injections containing <name> and <path>
  s = s.replace(/<skill\b[^>]*>[\s\S]*?<name>[\s\S]*?<path>[\s\S]*?<\/skill>/gi, '');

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
    // Only project item_json for item types we actually parse (avoids loading massive commandExecution stdout blobs)
    const rows = querySqliteReadOnly(
      dbPath,
      `
        SELECT
          item_type,
          CASE
            WHEN item_type IN ('userMessage', 'agentMessage', 'plan', 'mcpToolCall') THEN item_json
            ELSE ''
          END AS item_json,
          created_at_ms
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
      const ts = safeTimeMs(row.created_at_ms);

      if (row.item_type === 'commandExecution') {
        bumpTool('shell');
        continue;
      }
      if (row.item_type === 'fileChange') {
        bumpTool('file_edit');
        continue;
      }
      if (row.item_type === 'webSearch') {
        bumpTool('web_search');
        continue;
      }
      if (row.item_type === 'imageView') {
        bumpTool('view_image');
        continue;
      }

      let item;
      try {
        item = row.item_json ? JSON.parse(row.item_json) : null;
      } catch {
        continue;
      }
      if (!item) continue;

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

        const prev = canonicalTurns[canonicalTurns.length - 1];
        if (prev && prev.role === 'assistant' && prev.text === text) {
          if (pendingTools.size > 0) {
            const merged = new Map((prev.toolsUsed || []).map((t) => [t.name, t.count || 1]));
            for (const [n, c] of pendingTools.entries()) merged.set(n, (merged.get(n) || 0) + c);
            prev.toolsUsed = Array.from(merged.entries()).map(([name, count]) => ({ name, count }));
            pendingTools = new Map();
          }
          continue;
        }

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
      } else if (row.item_type === 'mcpToolCall') {
        bumpTool(item.tool || item.name || 'mcp');
      }
    }

    return canonicalTurns;
  } catch {
    return null;
  }
}

function iteratePlainFileLines(filePath, onLine) {
  const fd = fs.openSync(filePath, 'r');
  const CHUNK_SIZE = 256 * 1024;
  const buf = Buffer.allocUnsafe(CHUNK_SIZE);
  let carry = '';
  try {
    while (true) {
      const n = fs.readSync(fd, buf, 0, CHUNK_SIZE, null);
      if (n <= 0) break;
      carry += buf.subarray(0, n).toString('utf8');
      let pos = 0;
      let nl;
      while ((nl = carry.indexOf('\n', pos)) >= 0) {
        const line = nl > pos && carry[nl - 1] === '\r' ? carry.slice(pos, nl - 1) : carry.slice(pos, nl);
        onLine(line);
        pos = nl + 1;
      }
      carry = carry.slice(pos);
    }
    if (carry.length > 0) {
      onLine(carry.endsWith('\r') ? carry.slice(0, -1) : carry);
    }
  } finally {
    fs.closeSync(fd);
  }
}

function iterateBufferLines(buf, onLine) {
  let start = 0;
  const len = buf.length;
  while (start < len) {
    let nl = buf.indexOf(10, start);
    if (nl < 0) nl = len;
    let end = nl;
    if (end > start && buf[end - 1] === 13) end--;
    if (end > start) {
      onLine(buf.subarray(start, end).toString('utf8'));
    }
    start = nl + 1;
  }
}

function iterateRolloutLines(rolloutInfo, onLine) {
  if (!rolloutInfo || !rolloutInfo.path || !fs.existsSync(rolloutInfo.path)) return false;
  if (rolloutInfo.compressed) {
    if (!HAS_ZSTD) return false;
    const st = fs.statSync(rolloutInfo.path);
    if (st.size <= 0 || st.size > MAX_ZSTD_COMPRESSED_BYTES) return false;
    const compressed = fs.readFileSync(rolloutInfo.path);
    const decompressed = zlib.zstdDecompressSync(compressed);
    iterateBufferLines(decompressed, onLine);
    return true;
  }
  iteratePlainFileLines(rolloutInfo.path, onLine);
  return true;
}

function readCodexTurnsFromRollout(rolloutPath) {
  const rolloutInfo =
    typeof rolloutPath === 'object' && rolloutPath?.path
      ? rolloutPath
      : resolveReadableRollout(rolloutPath);
  if (!rolloutInfo) return { canonicalTurns: [], sawRollback: false, readable: false };

  // Stream & pre-filter so massive tool-output / reasoning / token-usage lines are never parsed or retained
  const compactEvents = [];
  let hasEventUserMsg = false;

  const ok = iterateRolloutLines(rolloutInfo, (line) => {
    if (!line || (!line.includes('"event_msg"') && !line.includes('"response_item"'))) return;
    // Skip massive function_call_output / custom_tool_call_output / reasoning lines without JSON.parse
    if (
      line.includes('"function_call_output"') ||
      line.includes('"custom_tool_call_output"') ||
      line.includes('"token_count"') ||
      line.includes('"reasoning"')
    ) {
      if (
        !line.includes('"user_message"') &&
        !line.includes('"agent_message"') &&
        !line.includes('"thread_rolled_back"') &&
        !line.includes('"task_complete"') &&
        !line.includes('"turn_complete"') &&
        !line.includes('"type":"message"') &&
        !line.includes('"type": "message"')
      ) {
        return;
      }
    }
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      return;
    }
    const ts = safeTimeMs(obj.timestamp);
    const pl = obj.payload || {};

    if (obj.type === 'event_msg') {
      const pt = pl.type;
      if (pt === 'task_started' || pt === 'turn_started' || pt === 'turn_aborted') {
        compactEvents.push({ kind: pt, ts });
      } else if (pt === 'user_message') {
        hasEventUserMsg = true;
        compactEvents.push({ kind: 'user', ts, text: extractUserMessageEventText(pl) });
      } else if (pt === 'agent_message') {
        compactEvents.push({ kind: 'assistant', ts, text: extractAgentMessageText(pl), phase: pl.phase });
      } else if (pt === 'item_completed') {
        const item = pl.item || {};
        const it = item.type;
        if (it === 'UserMessage' || it === 'userMessage') {
          hasEventUserMsg = true;
          compactEvents.push({ kind: 'user', ts, text: extractUserContentBlocks(item.content) });
        } else if (it === 'AgentMessage' || it === 'agentMessage') {
          compactEvents.push({ kind: 'assistant', ts, text: extractAgentMessageText(item), phase: item.phase });
        } else if (it === 'Plan' || it === 'plan') {
          compactEvents.push({ kind: 'assistant', ts, text: extractAgentMessageText(item), phase: 'plan' });
        }
      } else if (pt === 'task_complete' || pt === 'turn_complete') {
        compactEvents.push({
          kind: 'turn_complete',
          ts,
          lastMsg: pl.last_agent_message ? cleanCodexAgentText(String(pl.last_agent_message)) : '',
        });
      } else if (pt === 'thread_rolled_back') {
        compactEvents.push({ kind: 'rollback', ts, numTurns: pl.num_turns ?? pl.numTurns ?? 0 });
      }
    } else if (obj.type === 'response_item') {
      const pt = pl.type;
      if (pt === 'message') {
        if (pl.role === 'user') {
          compactEvents.push({ kind: 'resp_user', ts, text: extractUserContentBlocks(pl.content) });
        } else if (pl.role === 'assistant') {
          compactEvents.push({ kind: 'assistant', ts, text: extractAgentMessageText(pl), phase: pl.phase });
        }
      } else if (pt === 'function_call' || pt === 'custom_tool_call') {
        compactEvents.push({ kind: 'tool', name: pl.name || 'tool' });
      } else if (pt === 'web_search_call') {
        compactEvents.push({ kind: 'tool', name: 'web_search' });
      }
    }
  });

  if (!ok) {
    return { canonicalTurns: [], sawRollback: false, readable: false };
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
    if (n <= 0 || turnGroups.length === 0) return;

    // Match upstream Codex `drop_last_n_user_turns`: count groups containing a user message
    // and drop from the Nth-last user group onward (ignoring trailing assistant-only groups).
    const userGroupIndices = [];
    for (let idx = 0; idx < turnGroups.length; idx++) {
      if (turnGroups[idx].messages.some((m) => m.role === 'user')) {
        userGroupIndices.push(idx);
      }
    }
    if (userGroupIndices.length > 0) {
      const dropFrom =
        n >= userGroupIndices.length
          ? userGroupIndices[0]
          : userGroupIndices[userGroupIndices.length - n];
      turnGroups.splice(dropFrom);
    } else {
      turnGroups.splice(Math.max(0, turnGroups.length - n));
    }
  };

  for (const ev of compactEvents) {
    if (ev.kind === 'task_started' || ev.kind === 'turn_started') {
      handleTurnStart();
    } else if (ev.kind === 'user') {
      addUserMessage(ev.ts, ev.text);
    } else if (ev.kind === 'resp_user') {
      if (!hasEventUserMsg) addUserMessage(ev.ts, ev.text);
    } else if (ev.kind === 'assistant') {
      addAssistantMessage(ev.ts, ev.text, ev.phase);
    } else if (ev.kind === 'turn_complete') {
      if (ev.lastMsg) {
        addAssistantMessage(ev.ts, ev.lastMsg, 'final', { fromTaskComplete: true });
      }
      handleTurnEnd();
    } else if (ev.kind === 'turn_aborted') {
      handleTurnEnd();
    } else if (ev.kind === 'rollback') {
      handleRollback(ev.numTurns);
    } else if (ev.kind === 'tool') {
      pendingTools.set(ev.name, (pendingTools.get(ev.name) || 0) + 1);
    }
  }

  flushGroup();

  const canonicalTurns = [];
  for (const g of turnGroups) {
    for (const msg of g.messages) {
      canonicalTurns.push({ ...msg, index: canonicalTurns.length });
    }
  }

  return { canonicalTurns, sawRollback, readable: true };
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
  const readableRollout = resolveReadableRollout(rolloutPath);
  const canParseRollout = Boolean(readableRollout && (!readableRollout.compressed || HAS_ZSTD));

  // 2. Fast path: pre-indexed thread_history_1.sqlite when no parsable rollout exists or plain-JSONL cursor matches EOF
  const dbIsComplete =
    !canParseRollout ||
    (!readableRollout.compressed && isHistoryDbCompleteForRollout(historyDbPath, threadId, readableRollout.path));

  if (dbIsComplete) {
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

  // 3. Canonical source of truth: rollout JSONL (or .jsonl.zst) with upstream event & rollback semantics
  if (canParseRollout) {
    try {
      const { canonicalTurns, sawRollback } = readCodexTurnsFromRollout(readableRollout);
      if (canonicalTurns.length > 0 || sawRollback) {
        return {
          turns: filterCanonicalTurns(canonicalTurns, includeCommentary),
          canonicalTotalTurns: canonicalTurns.length,
          filePath: readableRollout.path,
          backend: readableRollout.compressed ? 'rollout_zst' : 'rollout_jsonl',
        };
      }
    } catch {
      // Fall through cleanly to thread_history_1.sqlite if rollout decompression/read fails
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
    filePath: readableRollout ? readableRollout.path : normalizeFsPath(rolloutPath),
    backend: 'rollout_jsonl',
  };
}
