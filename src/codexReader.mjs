import fs from 'node:fs';
import path from 'node:path';
import { getHomeDir, normalizeFsPath, safeTimeMs } from './paths.mjs';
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
    const re = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, 'gi');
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

function extractUserContentBlocks(content) {
  if (typeof content === 'string') return cleanCodexUserText(content);
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block) continue;
    if (typeof block === 'string') {
      const t = cleanCodexUserText(block);
      if (t) parts.push(t);
    } else if ((block.type === 'text' || block.type === 'input_text') && typeof block.text === 'string') {
      const t = cleanCodexUserText(block.text);
      if (t) parts.push(t);
    } else if (block.type === 'localImage' || block.type === 'input_image') {
      const imgPath = block.path || block.file_path || block.image_path || '';
      if (typeof imgPath === 'string' && imgPath.trim()) {
        const clean = normalizeFsPath(imgPath.trim());
        const name = path.basename(clean) || '图片附件';
        parts.push(`[图片附件: ${name}](<${clean}>)`);
      } else {
        parts.push('[图片附件]');
      }
    }
  }
  return parts.join('\n').trim();
}

function readCodexTurnsFromHistoryDb(codexDir, threadId, includeCommentary = true) {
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

    const turns = [];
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
          turns.push({
            index: turns.length,
            role: 'user',
            timestamp: ts,
            text,
          });
        }
      } else if (row.item_type === 'agentMessage') {
        const text = cleanCodexAgentText(typeof item.text === 'string' ? item.text : '');
        const phase = item.phase || 'final';
        if (!text) continue;
        if (!includeCommentary && phase === 'commentary') continue;

        const toolsUsed = Array.from(pendingTools.entries()).map(([name, count]) => ({ name, count }));
        pendingTools = new Map();
        turns.push({
          index: turns.length,
          role: 'assistant',
          phase,
          timestamp: ts,
          text,
          toolsUsed,
        });
      } else if (row.item_type === 'plan') {
        const text = cleanCodexAgentText(typeof item.text === 'string' ? item.text : '');
        if (text) {
          turns.push({
            index: turns.length,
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

    return turns;
  } catch {
    return null;
  }
}

function readCodexTurnsFromRollout(rolloutPath, includeCommentary = true) {
  const norm = normalizeFsPath(rolloutPath);
  if (!norm || !fs.existsSync(norm)) return [];

  const raw = fs.readFileSync(norm, 'utf8');
  const lines = raw.split(/\r?\n/);
  const turns = [];
  let pendingTools = new Map();

  const pushUnique = (turn) => {
    const prev = turns[turns.length - 1];
    if (prev && prev.role === turn.role && prev.text === turn.text) return;
    turns.push({ ...turn, index: turns.length });
  };

  for (const line of lines) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    const ts = safeTimeMs(obj.timestamp);
    if (obj.type === 'event_msg' && obj.payload?.type === 'item_completed' && obj.payload?.item?.type === 'UserMessage') {
      const text = extractUserContentBlocks(obj.payload.item.content);
      if (text) {
        pendingTools = new Map();
        pushUnique({ role: 'user', timestamp: ts, text });
      }
    } else if (obj.type === 'response_item' && obj.payload?.type === 'message') {
      const role = obj.payload.role;
      if (role === 'assistant') {
        const phase = obj.payload.phase || 'final';
        if (!includeCommentary && phase === 'commentary') continue;
        const parts = (obj.payload.content || [])
          .filter((c) => c?.type === 'output_text' && typeof c.text === 'string')
          .map((c) => cleanCodexAgentText(c.text))
          .filter(Boolean);
        const text = parts.join('\n').trim();
        if (text) {
          const toolsUsed = Array.from(pendingTools.entries()).map(([name, count]) => ({ name, count }));
          pendingTools = new Map();
          pushUnique({ role: 'assistant', phase, timestamp: ts, text, toolsUsed });
        }
      }
    } else if (obj.type === 'response_item' && (obj.payload?.type === 'function_call' || obj.payload?.type === 'custom_tool_call')) {
      const name = obj.payload.name || 'tool';
      pendingTools.set(name, (pendingTools.get(name) || 0) + 1);
    } else if (obj.type === 'response_item' && obj.payload?.type === 'web_search_call') {
      pendingTools.set('web_search', (pendingTools.get('web_search') || 0) + 1);
    } else if (obj.type === 'event_msg' && obj.payload?.type === 'task_complete' && obj.payload?.last_agent_message) {
      const text = cleanCodexAgentText(String(obj.payload.last_agent_message));
      if (text) {
        const toolsUsed = Array.from(pendingTools.entries()).map(([name, count]) => ({ name, count }));
        pendingTools = new Map();
        pushUnique({ role: 'assistant', phase: 'final', timestamp: ts, text, toolsUsed });
      }
    }
  }

  return turns;
}

export function readCodexTranscript(threadId, options = {}) {
  const codexDir = getCodexDir(options);
  const includeCommentary = options.includeCommentary !== false;

  // 1. Fast path: pre-indexed thread_history_1.sqlite
  const dbTurns = readCodexTurnsFromHistoryDb(codexDir, threadId, includeCommentary);
  if (dbTurns && dbTurns.length > 0) {
    return {
      turns: dbTurns,
      filePath: normalizeFsPath(path.join(codexDir, 'thread_history_1.sqlite')),
      backend: 'thread_history_1.sqlite',
    };
  }

  // 2. Fallback: look up rollout_path in state_5.sqlite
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

  const turns = readCodexTurnsFromRollout(rolloutPath, includeCommentary);
  return {
    turns,
    filePath: normalizeFsPath(rolloutPath),
    backend: 'rollout_jsonl',
  };
}
