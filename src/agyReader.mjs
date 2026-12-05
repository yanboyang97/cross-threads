import fs from 'node:fs';
import path from 'node:path';
import { getHomeDir, normalizeFsPath, safeTimeMs, uriToLocalPath } from './paths.mjs';
import { querySqliteReadOnly } from './sqliteCompat.mjs';

function getAgyDirs(options = {}) {
  const home = options.homeDir || getHomeDir();
  return {
    appDir: options.agyAppDir || path.join(home, '.gemini', 'antigravity'),
    configDir: options.agyConfigDir || path.join(home, '.gemini', 'config'),
  };
}

/**
 * Unescape protobuf text-format string literals (supports octal UTF-8 bytes & standard escapes).
 */
function unescapePbtxtString(raw) {
  const bytes = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (/[0-7]/.test(next)) {
        const oct = raw.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)[0];
        bytes.push(parseInt(oct, 8));
        i += oct.length;
        continue;
      }
      i++;
      switch (next) {
        case 'n': bytes.push(10); break;
        case 'r': bytes.push(13); break;
        case 't': bytes.push(9); break;
        case '"': bytes.push(34); break;
        case "'": bytes.push(39); break;
        case '\\': bytes.push(92); break;
        default:
          for (const b of Buffer.from(next, 'utf8')) bytes.push(b);
      }
    } else {
      for (const b of Buffer.from(ch, 'utf8')) bytes.push(b);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function isSafeConversationId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9._-]+$/.test(id) && !id.includes('..');
}

function readAnnotationTitle(appDir, conversationId) {
  if (!isSafeConversationId(conversationId)) return '';
  const p = path.join(appDir, 'annotations', `${conversationId}.pbtxt`);
  try {
    if (!fs.existsSync(p)) return '';
    const text = fs.readFileSync(p, 'utf8');
    const m = text.match(/\btitle\s*:\s*"((?:[^"\\]|\\.)*)"/);
    return m ? unescapePbtxtString(m[1]).trim() : '';
  } catch {
    return '';
  }
}

export function readAgyProjects(options = {}) {
  const { configDir } = getAgyDirs(options);
  const projectsDir = path.join(configDir, 'projects');
  const projects = [];
  if (!fs.existsSync(projectsDir)) return projects;

  for (const file of fs.readdirSync(projectsDir)) {
    if (!file.endsWith('.json')) continue;
    try {
      const data = JSON.parse(fs.readFileSync(path.join(projectsDir, file), 'utf8'));
      const resources = data?.projectResources?.resources || [];
      const roots = [];
      for (const r of resources) {
        if (r?.folderUri) {
          const lp = uriToLocalPath(r.folderUri);
          if (lp) roots.push(lp);
        }
      }
      projects.push({
        source: 'agy',
        id: data.id || file.replace(/\.json$/, ''),
        name: data.name || '',
        roots,
        isSidecar: Boolean(data.sidecar),
      });
    } catch {
      // skip malformed project json
    }
  }
  return projects;
}

function extractAgyContentString(raw) {
  if (typeof raw === 'string') return raw;
  if (!Array.isArray(raw)) return '';
  const parts = [];
  for (const item of raw) {
    if (!item) continue;
    if (typeof item === 'string') parts.push(item);
    else if (typeof item.text === 'string') parts.push(item.text);
    else if (typeof item.content === 'string') parts.push(item.content);
  }
  return parts.join('\n');
}

export function cleanAgyUserPrompt(raw) {
  const str = extractAgyContentString(raw);
  if (!str) return '';

  // Skip pure system / harness notifications that are not human prompts
  const trimmed = str.trim();
  if (/^The following is a <SYSTEM_MESSAGE>/i.test(trimmed)) return '';
  if (/^<SYSTEM_MESSAGE>[\s\S]*<\/SYSTEM_MESSAGE>$/i.test(trimmed)) return '';

  // Extract and join ALL <USER_REQUEST> blocks when present
  const reqMatches = [...str.matchAll(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/g)];
  let text = reqMatches.length ? reqMatches.map((m) => m[1]).join('\n\n') : str;

  text = text
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
    .replace(/<EPHEMERAL_MESSAGE>[\s\S]*?<\/EPHEMERAL_MESSAGE>/g, '')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, '')
    .replace(/\n\s*The following is a <SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '')
    .replace(/<\/?USER_REQUEST>/g, '')
    .trim();

  return text;
}

function cleanAgyAssistantText(raw) {
  if (!raw || typeof raw !== 'string') return '';
  return raw
    .replace(/<EPHEMERAL_MESSAGE>[\s\S]*?<\/EPHEMERAL_MESSAGE>/g, '')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, '')
    .trim();
}

function cleanPreview(preview) {
  const cleaned = cleanAgyUserPrompt(preview || '');
  const singleLine = cleaned.replace(/\s+/g, ' ').trim();
  return singleLine.length > 140 ? singleLine.slice(0, 140) + '…' : singleLine;
}

export function readAgyThreads(options = {}) {
  const { appDir } = getAgyDirs(options);
  const dbPath = path.join(appDir, 'conversation_summaries.db');
  const agyProjects = readAgyProjects(options);
  const projectById = new Map(agyProjects.map((p) => [p.id, p]));

  const threads = [];
  // Introspect columns via querySqliteReadOnly so EPERM/EACCES propagates and optional columns degrade gracefully
  const colRows = querySqliteReadOnly(dbPath, 'PRAGMA table_info(conversation_summaries)');
  if (!colRows.length) return threads;
  const colSet = new Set(colRows.map((c) => String(c.name || '')));
  if (!colSet.has('conversation_id') || !colSet.has('last_modified_time')) {
    throw new Error('conversation_summaries table is missing required columns');
  }

  const colExpr = (name, fallback) => (colSet.has(name) ? name : `${fallback} AS ${name}`);
  const rows = querySqliteReadOnly(
    dbPath,
    `
      SELECT
        conversation_id,
        ${colExpr('title', "''")},
        ${colExpr('preview', "''")},
        ${colExpr('step_count', '0')},
        last_modified_time,
        ${colExpr('workspace_uris', "''")},
        ${colExpr('status', "''")},
        ${colExpr('project_id', "''")},
        ${colExpr('parent_conversation_id', "''")},
        ${colExpr('nesting_depth', '0')},
        ${colExpr('killed', '0')},
        ${colExpr('last_user_input_time', "''")}
      FROM conversation_summaries
      ORDER BY last_modified_time DESC
    `
  );

  for (const row of rows) {
    const isSubagent = Boolean(row.parent_conversation_id) || Number(row.nesting_depth || 0) > 0;
    if (isSubagent && !options.includeSubagents) continue;
    if (Number(row.killed || 0) && !options.includeArchived) continue;

    let wsPaths = [];
    if (row.workspace_uris) {
      try {
        const arr = JSON.parse(row.workspace_uris);
        if (Array.isArray(arr)) {
          wsPaths = arr.map((u) => uriToLocalPath(u)).filter(Boolean);
        }
      } catch {
        const single = uriToLocalPath(row.workspace_uris);
        if (single) wsPaths = [single];
      }
    }

    const proj = row.project_id ? projectById.get(row.project_id) : null;
    if (!wsPaths.length && proj?.roots?.length) {
      wsPaths = [...proj.roots];
    }

    let title = (row.title || '').trim();
    if (!title) {
      title = readAnnotationTitle(appDir, row.conversation_id);
    }
    const preview = cleanPreview(row.preview || '');
    if (!title) {
      title = preview ? (preview.length > 60 ? preview.slice(0, 60) + '…' : preview) : `AGY ${row.conversation_id.slice(0, 8)}`;
    }

    const transcriptFull = path.join(appDir, 'brain', row.conversation_id, '.system_generated', 'logs', 'transcript_full.jsonl');
    const transcriptCompact = path.join(appDir, 'brain', row.conversation_id, '.system_generated', 'logs', 'transcript.jsonl');
    const hasTranscript = fs.existsSync(transcriptFull) || fs.existsSync(transcriptCompact);

    const updatedAt = safeTimeMs(row.last_modified_time) || safeTimeMs(row.last_user_input_time);

    threads.push({
      source: 'agy',
      id: row.conversation_id,
      title,
      preview,
      projectPath: wsPaths[0] || '',
      workspacePaths: wsPaths,
      sourceProjectId: row.project_id || '',
      sourceProjectName: proj?.name || '',
      updatedAt,
      createdAt: safeTimeMs(row.last_user_input_time) || updatedAt,
      stepCount: Number(row.step_count || 0),
      archived: Boolean(row.killed),
      isSubagent,
      hasTranscript,
    });
  }

  return threads;
}

function iterateFileLines(filePath, onLine) {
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

function extractSubagentToolResultText(toolCalls) {
  if (!Array.isArray(toolCalls)) return '';
  const parts = [];
  for (const tc of toolCalls) {
    const name = String(tc?.name || '').toLowerCase();
    const args = tc?.args || tc?.arguments;
    if (!args || typeof args !== 'object') continue;
    if (name === 'finish') {
      const val = args.result ?? args.output ?? args.answer;
      if (typeof val === 'string' && val.trim()) parts.push(val.trim());
      else if (val !== undefined && val !== null) {
        try { parts.push(JSON.stringify(val, null, 2)); } catch {}
      }
    } else if (name === 'send_message') {
      const msg = args.Message ?? args.message;
      if (typeof msg === 'string' && msg.trim()) parts.push(msg.trim());
    }
  }
  return parts.join('\n\n').trim();
}

export function readAgyTranscript(conversationId, options = {}) {
  if (!isSafeConversationId(conversationId)) {
    return { turns: [], canonicalTotalTurns: 0, filePath: '' };
  }
  const { appDir } = getAgyDirs(options);
  const includeCommentary = options.includeCommentary !== false;
  const fullPath = path.join(appDir, 'brain', conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
  const compactPath = path.join(appDir, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');

  const chosenPath = fs.existsSync(fullPath) ? fullPath : (fs.existsSync(compactPath) ? compactPath : '');
  if (!chosenPath) {
    return { turns: [], canonicalTotalTurns: 0, filePath: '' };
  }

  const canonicalTurns = [];
  let pendingTools = new Map();

  iterateFileLines(chosenPath, (line) => {
    if (!line.trim()) return;
    if (!line.includes('"USER_INPUT"') && !line.includes('"PLANNER_RESPONSE"')) return;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      return;
    }

    const ts = safeTimeMs(obj.created_at);
    if (obj.type === 'USER_INPUT') {
      const text = cleanAgyUserPrompt(obj.content || '');
      if (text) {
        pendingTools = new Map();
        canonicalTurns.push({
          index: canonicalTurns.length,
          role: 'user',
          timestamp: ts,
          text,
        });
      }
    } else if (obj.type === 'PLANNER_RESPONSE') {
      const hasTools = Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0;
      if (hasTools) {
        for (const tc of obj.tool_calls) {
          const name = tc?.name || 'tool';
          pendingTools.set(name, (pendingTools.get(name) || 0) + 1);
        }
      }
      let text = cleanAgyAssistantText(extractAgyContentString(obj.content));
      let phase = hasTools ? 'commentary' : 'final';
      if (!text && hasTools) {
        const subResult = cleanAgyAssistantText(extractSubagentToolResultText(obj.tool_calls));
        if (subResult) {
          text = subResult;
          phase = 'final';
        }
      }
      if (text) {
        const toolsUsed = Array.from(pendingTools.entries()).map(([name, count]) => ({ name, count }));
        pendingTools = new Map();
        canonicalTurns.push({
          index: canonicalTurns.length,
          role: 'assistant',
          phase,
          timestamp: ts,
          text,
          model: obj.model || '',
          toolsUsed,
        });
      }
    }
  });

  let turns = canonicalTurns;
  if (!includeCommentary) {
    turns = [];
    let carriedTools = new Map();
    for (const turn of canonicalTurns) {
      if (turn.role === 'user') {
        carriedTools = new Map();
        turns.push(turn);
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
        turns.push({
          ...turn,
          toolsUsed: Array.from(merged.entries()).map(([name, count]) => ({ name, count })),
        });
      } else {
        turns.push(turn);
      }
    }
  }

  return {
    turns,
    canonicalTotalTurns: canonicalTurns.length,
    filePath: normalizeFsPath(chosenPath),
  };
}
