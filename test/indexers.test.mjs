import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import {
  normalizeFsPath,
  pathKey,
  uriToLocalPath,
  isPathInside,
  isCodexQuickChatPath,
  safeTimeMs,
} from '../src/paths.mjs';
import { readCodexTranscript } from '../src/codexReader.mjs';
import { REMOTE_AGENT_PY } from '../src/remoteAgentPy.mjs';
import { ensureSqliteReady } from '../src/sqliteCompat.mjs';
import { buildUnifiedIndex, listUnifiedThreads, readUnifiedThread, searchUnifiedThreads } from '../src/unifiedIndex.mjs';

let NodeDatabaseSync = null;
try {
  const mod = await import('node:sqlite');
  NodeDatabaseSync = mod?.DatabaseSync || null;
} catch {
  NodeDatabaseSync = null;
}

/**
 * Helper to create temporary SQLite fixtures on both Node 22.5+ (`node:sqlite`)
 * and Node 18/20 (Python 3 stdlib `sqlite3`).
 */
function initFixtureDb(dbPath, statements) {
  if (NodeDatabaseSync) {
    const db = new NodeDatabaseSync(dbPath);
    try {
      for (const item of statements) {
        if (typeof item === 'string') {
          db.exec(item);
        } else {
          db.prepare(item.sql).run(...(item.params || []));
        }
      }
    } finally {
      db.close();
    }
    return;
  }

  const pyScript = [
    'import json, sqlite3, sys',
    'db_path, payload = sys.argv[1], json.loads(sys.argv[2])',
    'conn = sqlite3.connect(db_path)',
    'for item in payload:',
    '    if isinstance(item, str):',
    '        conn.executescript(item)',
    '    else:',
    '        conn.execute(item["sql"], item.get("params", []))',
    'conn.commit()',
    'conn.close()',
  ].join('\n');

  execFileSync('python3', ['-c', pyScript, dbPath, JSON.stringify(statements)], { stdio: 'inherit' });
}

test('path normalization unifies AGY file URIs and Codex Windows extended paths', () => {
  const agyPath = uriToLocalPath('file:///d%3A/projects/Demo%20App');
  const codexPath = normalizeFsPath('\\\\?\\D:\\projects\\Demo App\\');
  assert.equal(agyPath, 'D:\\projects\\Demo App');
  assert.equal(codexPath, 'D:\\projects\\Demo App');
  assert.equal(pathKey(agyPath), pathKey(codexPath));
  assert.equal(isPathInside('D:\\projects\\Demo App\\src', agyPath), true);
  assert.equal(isCodexQuickChatPath('C:\\Users\\alice\\Documents\\Codex\\2026-11-19\\b'), true);
  assert.equal(isCodexQuickChatPath('D:\\projects\\Demo App'), false);
});

test('path normalization preserves Linux POSIX paths and case sensitivity on Windows', () => {
  const posixUri = uriToLocalPath('file:///home/alice/projects/demo-app/');
  assert.equal(posixUri, '/home/alice/projects/demo-app');
  assert.equal(pathKey(posixUri), '/home/alice/projects/demo-app');
  assert.notEqual(pathKey('/home/alice/projects/DemoApp'), pathKey('/home/alice/projects/demoapp'));
  assert.equal(isPathInside('/home/alice/projects/demo-app/src/main.py', posixUri), true);
  assert.equal(isPathInside('/home/alice/projects/demo-app2', posixUri), false);
});

test('unified index merges shared project threads across AGY and Codex and reads transcripts cleanly', async () => {
  await ensureSqliteReady();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-threads-test-'));
  try {
    const agyAppDir = path.join(tmpRoot, 'agy_app');
    const agyConfigDir = path.join(tmpRoot, 'agy_cfg');
    const codexDir = path.join(tmpRoot, 'codex');

    fs.mkdirSync(path.join(agyConfigDir, 'projects'), { recursive: true });
    fs.mkdirSync(path.join(agyAppDir, 'annotations'), { recursive: true });
    fs.mkdirSync(path.join(agyAppDir, 'brain', 'agy-1', '.system_generated', 'logs'), { recursive: true });
    fs.mkdirSync(path.join(codexDir, 'sessions', '2026', '11', '30'), { recursive: true });

    // AGY project config
    fs.writeFileSync(
      path.join(agyConfigDir, 'projects', 'p-agy-1.json'),
      JSON.stringify({
        id: 'p-agy-1',
        name: 'Demo App',
        projectResources: { resources: [{ folderUri: 'file:///d%3A/projects/Demo%20App' }] },
      })
    );

    // AGY annotation fallback title
    fs.writeFileSync(
      path.join(agyAppDir, 'annotations', 'agy-1.pbtxt'),
      'title:"AGY 架构方案讨论"\n'
    );

    // AGY conversation_summaries.db
    initFixtureDb(path.join(agyAppDir, 'conversation_summaries.db'), [
      `
        CREATE TABLE conversation_summaries (
          conversation_id text PRIMARY KEY,
          title text NOT NULL DEFAULT "",
          preview text NOT NULL DEFAULT "",
          step_count integer NOT NULL DEFAULT 0,
          last_modified_time datetime NOT NULL,
          workspace_uris text NOT NULL,
          status text NOT NULL DEFAULT "",
          project_id text NOT NULL DEFAULT "",
          parent_conversation_id text NOT NULL DEFAULT "",
          nesting_depth integer NOT NULL DEFAULT 0,
          killed numeric NOT NULL DEFAULT false,
          last_user_input_time datetime NOT NULL
        );
      `,
      `
        INSERT INTO conversation_summaries VALUES
        ('agy-1', '', '请分析当前模块的边界条件', 4, '2026-11-30 10:00:00+00:00', '["file:///d%3A/projects/Demo%20App"]', 'IDLE', 'p-agy-1', '', 0, 0, '2026-11-30 09:50:00+00:00'),
        ('agy-sub', 'Subagent', 'sub', 2, '2026-11-30 10:05:00+00:00', '["file:///d%3A/projects/Demo%20App"]', 'IDLE', 'p-agy-1', 'agy-1', 1, 0, '2026-11-30 10:05:00+00:00');
      `,
    ]);

    // AGY transcript_full.jsonl
    fs.writeFileSync(
      path.join(agyAppDir, 'brain', 'agy-1', '.system_generated', 'logs', 'transcript_full.jsonl'),
      [
        JSON.stringify({
          type: 'USER_INPUT',
          created_at: '2026-11-30T09:50:00Z',
          content: '<USER_REQUEST>\n请分析当前模块的边界条件\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-11-30T09:50:05Z',
          tool_calls: [{ name: 'read_file' }],
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-11-30T09:51:00Z',
          model: 'gemini',
          content: '核心边界条件在于并发请求超过阈值时的背压策略。',
        }),
      ].join('\n')
    );

    // Codex state_5.sqlite
    initFixtureDb(path.join(codexDir, 'state_5.sqlite'), [
      `
        CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, position INTEGER NOT NULL);
        CREATE TABLE project_roots (project_id TEXT NOT NULL, position INTEGER NOT NULL, path TEXT NOT NULL);
        CREATE TABLE threads (
          id TEXT PRIMARY KEY,
          rollout_path TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          source TEXT NOT NULL,
          cwd TEXT NOT NULL,
          title TEXT NOT NULL,
          tokens_used INTEGER NOT NULL DEFAULT 0,
          has_user_event INTEGER NOT NULL DEFAULT 1,
          archived INTEGER NOT NULL DEFAULT 0
        );
      `,
      "INSERT INTO projects VALUES ('c-proj-1', 'demo-app', 0);",
      "INSERT INTO project_roots VALUES ('c-proj-1', 0, 'D:\\projects\\Demo App');",
      `
        INSERT INTO threads VALUES
        ('codex-1', '\\\\?\\C:\\missing.jsonl', 1796000000, 1796050000, 'vscode', '\\\\?\\D:\\projects\\Demo App', 'Codex 性能基准测试', 1200, 1, 0),
        ('codex-guard', '\\\\?\\C:\\g.jsonl', 1796000000, 1796051000, '{"subagent":{"other":"guardian"}}', '\\\\?\\D:\\projects\\Demo App', 'Guardian review', 100, 1, 0);
      `,
    ]);

    // Codex thread_history_1.sqlite
    initFixtureDb(path.join(codexDir, 'thread_history_1.sqlite'), [
      `
        CREATE TABLE thread_items (
          thread_id TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          item_id TEXT NOT NULL,
          rollout_ordinal INTEGER NOT NULL,
          created_at_ms INTEGER NOT NULL,
          item_json TEXT NOT NULL,
          item_type TEXT NOT NULL
        );
      `,
      {
        sql: "INSERT INTO thread_items VALUES ('codex-1', 't1', 'i1', 1, 1796050000000, ?, 'userMessage')",
        params: [JSON.stringify({ type: 'userMessage', content: [{ type: 'text', text: '跑一下并发基准测试' }] })],
      },
      {
        sql: "INSERT INTO thread_items VALUES ('codex-1', 't1', 'i2', 2, 1796050005000, ?, 'commandExecution')",
        params: [JSON.stringify({ type: 'commandExecution', command: 'python bench.py' })],
      },
      {
        sql: "INSERT INTO thread_items VALUES ('codex-1', 't1', 'i3', 3, 1796050010000, ?, 'agentMessage')",
        params: [JSON.stringify({ type: 'agentMessage', text: '基准测试已完成，P99 延迟为 12ms。', phase: 'final' })],
      },
    ]);

    const opts = { agyAppDir, agyConfigDir, codexDir };
    const idx = buildUnifiedIndex(opts);
    assert.equal(idx.projects.length, 1);
    assert.equal(idx.projects[0].name, 'Demo App');
    assert.deepEqual(idx.projects[0].aliases, ['demo-app']);
    assert.equal(idx.projects[0].agyCount, 1);
    assert.equal(idx.projects[0].codexCount, 1);
    assert.equal(idx.projects[0].isShared, true);

    // Subagents excluded by default
    assert.equal(idx.threads.length, 2);

    const listed = listUnifiedThreads({ project: 'demo-app' }, opts);
    assert.equal(listed.threads.length, 2);

    const agyRead = readUnifiedThread({ source: 'agy', id: 'agy-1' }, opts);
    assert.equal(agyRead.turns.length, 2);
    assert.equal(agyRead.turns[0].text, '请分析当前模块的边界条件');
    assert.equal(agyRead.turns[1].toolsUsed[0].name, 'read_file');
    assert.match(agyRead.formattedCitation, /AGY 架构方案讨论/);

    const codexRead = readUnifiedThread({ source: 'codex', id: 'codex-1' }, opts);
    assert.equal(codexRead.turns.length, 2);
    assert.equal(codexRead.turns[1].text, '基准测试已完成，P99 延迟为 12ms。');

    const searched = searchUnifiedThreads({ query: '背压策略' }, opts);
    assert.equal(searched.threads.length, 1);
    assert.equal(searched.threads[0].uid, 'agy:agy-1');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Codex reader preserves upstream user_message events, applies thread_rolled_back, and rejects incomplete SQLite history projections', async () => {
  await ensureSqliteReady();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-threads-codex-rollout-'));
  try {
    const codexDir = path.join(tmpRoot, 'codex');
    const sessionsDir = path.join(codexDir, 'sessions', '2026', '12', '01');
    fs.mkdirSync(sessionsDir, { recursive: true });

    // Fixture 1: Official Codex rollout JSONL with `event_msg.user_message` + `thread_rolled_back`
    const rolloutRollback = path.join(sessionsDir, 'rollout-rollback.jsonl');
    const rolloutLines = [
      JSON.stringify({
        timestamp: '2026-12-01T10:00:00Z',
        type: 'session_meta',
        payload: { id: 'codex-rb', cwd: '/repo/app' },
      }),
      JSON.stringify({
        timestamp: '2026-12-01T10:00:01Z',
        type: 'event_msg',
        payload: {
          type: 'user_message',
          message: '第一个问题：请检查缓存失效逻辑',
          images: [],
          local_images: [],
          text_elements: [],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-01T10:00:05Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          phase: 'commentary',
          content: [{ type: 'output_text', text: '正在检查缓存代码…' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-01T10:00:08Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          phase: 'final_answer',
          content: [{ type: 'output_text', text: '第一个回答：TTL 配置有竞态。' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-01T10:00:09Z',
        type: 'event_msg',
        payload: { type: 'task_complete', last_agent_message: '第一个回答：TTL 配置有竞态。' },
      }),
      // Turn 2: will be rolled back!
      JSON.stringify({
        timestamp: '2026-12-01T10:01:00Z',
        type: 'event_msg',
        payload: {
          type: 'user_message',
          message: '第二个错误提问（应被回滚）',
          images: [],
          local_images: [],
          text_elements: [],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-01T10:01:05Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          phase: 'final_answer',
          content: [{ type: 'output_text', text: '已回滚的错误回答，不应出现' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-01T10:01:06Z',
        type: 'event_msg',
        payload: { type: 'task_complete', last_agent_message: '已回滚的错误回答，不应出现' },
      }),
      JSON.stringify({
        timestamp: '2026-12-01T10:01:10Z',
        type: 'event_msg',
        payload: { type: 'thread_rolled_back', num_turns: 1 },
      }),
      // Turn 3: replacement turn after rollback
      JSON.stringify({
        timestamp: '2026-12-01T10:02:00Z',
        type: 'event_msg',
        payload: {
          type: 'user_message',
          message: '修正后的第二个提问',
          images: [],
          local_images: [],
          text_elements: [],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-01T10:02:05Z',
        type: 'event_msg',
        payload: {
          type: 'agent_message',
          message: '修正后的最终回答',
          phase: 'final_answer',
        },
      }),
    ];
    fs.writeFileSync(rolloutRollback, rolloutLines.join('\n') + '\n', 'utf8');

    // Fixture 2: Partial SQLite history index covering only the opening turn while JSONL has subsequent turns
    const rolloutPartial = path.join(sessionsDir, 'rollout-partial.jsonl');
    const partialLines = [
      JSON.stringify({
        timestamp: '2026-12-01T11:00:00Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: '开场问题' },
      }),
      JSON.stringify({
        timestamp: '2026-12-01T11:00:02Z',
        type: 'event_msg',
        payload: { type: 'agent_message', message: '开场回答', phase: 'final_answer' },
      }),
      JSON.stringify({
        timestamp: '2026-12-01T11:01:00Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: '后续追问（SQLite 漏索引）' },
      }),
      JSON.stringify({
        timestamp: '2026-12-01T11:01:05Z',
        type: 'event_msg',
        payload: { type: 'agent_message', message: '后续完整结论（必须读到）', phase: 'final_answer' },
      }),
    ];
    fs.writeFileSync(rolloutPartial, partialLines.join('\n') + '\n', 'utf8');
    const partialSize = fs.statSync(rolloutPartial).size;

    // Fixture 3: Complete SQLite history index whose byte offset matches rollout EOF
    const rolloutComplete = path.join(sessionsDir, 'rollout-complete.jsonl');
    fs.writeFileSync(
      rolloutComplete,
      JSON.stringify({ timestamp: '2026-12-01T12:00:00Z', type: 'session_meta', payload: { id: 'codex-full' } }) + '\n',
      'utf8'
    );
    const completeSize = fs.statSync(rolloutComplete).size;

    initFixtureDb(path.join(codexDir, 'state_5.sqlite'), [
      `
        CREATE TABLE threads (
          id TEXT PRIMARY KEY,
          rollout_path TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          source TEXT NOT NULL,
          cwd TEXT NOT NULL,
          title TEXT NOT NULL,
          tokens_used INTEGER NOT NULL DEFAULT 0,
          has_user_event INTEGER NOT NULL DEFAULT 1,
          archived INTEGER NOT NULL DEFAULT 0
        );
      `,
      {
        sql: "INSERT INTO threads VALUES ('codex-rb', ?, 1796100000, 1796100200, 'vscode', '/repo/app', 'Rollback Test', 100, 1, 0)",
        params: [rolloutRollback],
      },
      {
        sql: "INSERT INTO threads VALUES ('codex-partial', ?, 1796100300, 1796100400, 'vscode', '/repo/app', 'Partial DB Test', 100, 1, 0)",
        params: [rolloutPartial],
      },
      {
        sql: "INSERT INTO threads VALUES ('codex-full', ?, 1796100500, 1796100600, 'vscode', '/repo/app', 'Complete DB Test', 100, 1, 0)",
        params: [rolloutComplete],
      },
    ]);

    initFixtureDb(path.join(codexDir, 'thread_history_1.sqlite'), [
      `
        CREATE TABLE thread_items (
          thread_id TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          item_id TEXT NOT NULL,
          rollout_ordinal INTEGER NOT NULL,
          created_at_ms INTEGER NOT NULL,
          item_json TEXT NOT NULL,
          item_type TEXT NOT NULL
        );
        CREATE TABLE thread_history_projection_state (
          thread_id TEXT PRIMARY KEY,
          next_rollout_byte_offset INTEGER NOT NULL,
          next_rollout_ordinal INTEGER NOT NULL
        );
      `,
      // Partial thread: SQLite only indexed first 80 bytes (< partialSize)
      {
        sql: "INSERT INTO thread_items VALUES ('codex-partial', 't1', 'i1', 1, 1796100300000, ?, 'userMessage')",
        params: [JSON.stringify({ type: 'userMessage', content: [{ type: 'text', text: '开场问题' }] })],
      },
      {
        sql: "INSERT INTO thread_items VALUES ('codex-partial', 't1', 'i2', 2, 1796100302000, ?, 'agentMessage')",
        params: [JSON.stringify({ type: 'agentMessage', text: '开场回答', phase: 'final_answer' })],
      },
      {
        sql: "INSERT INTO thread_history_projection_state VALUES ('codex-partial', ?, 2)",
        params: [Math.min(80, partialSize - 1)],
      },
      // Complete thread: SQLite offset equals exact file size
      {
        sql: "INSERT INTO thread_items VALUES ('codex-full', 't1', 'i1', 1, 1796100500000, ?, 'userMessage')",
        params: [JSON.stringify({ type: 'userMessage', content: [{ type: 'text', text: '完整索引问题' }] })],
      },
      {
        sql: "INSERT INTO thread_items VALUES ('codex-full', 't1', 'i2', 2, 1796100505000, ?, 'agentMessage')",
        params: [JSON.stringify({ type: 'agentMessage', text: '完整索引回答', phase: 'final_answer' })],
      },
      {
        sql: "INSERT INTO thread_history_projection_state VALUES ('codex-full', ?, 2)",
        params: [completeSize],
      },
    ]);

    // Verify 1: User messages preserved, commentary tracked, rolled-back turn discarded
    const rbFull = readCodexTranscript('codex-rb', { codexDir, includeCommentary: true });
    assert.equal(rbFull.backend, 'rollout_jsonl');
    assert.deepEqual(
      rbFull.turns.map((t) => [t.index, t.role, t.phase || '', t.text]),
      [
        [0, 'user', '', '第一个问题：请检查缓存失效逻辑'],
        [1, 'assistant', 'commentary', '正在检查缓存代码…'],
        [2, 'assistant', 'final', '第一个回答：TTL 配置有竞态。'],
        [3, 'user', '', '修正后的第二个提问'],
        [4, 'assistant', 'final', '修正后的最终回答'],
      ]
    );
    assert.ok(!rbFull.turns.some((t) => t.text.includes('回滚')), 'Rolled-back turn must not remain');

    // Verify 2: Filtering commentary keeps canonical indices unchanged!
    const rbNoComm = readCodexTranscript('codex-rb', { codexDir, includeCommentary: false });
    assert.deepEqual(
      rbNoComm.turns.map((t) => [t.index, t.role, t.text]),
      [
        [0, 'user', '第一个问题：请检查缓存失效逻辑'],
        [2, 'assistant', '第一个回答：TTL 配置有竞态。'],
        [3, 'user', '修正后的第二个提问'],
        [4, 'assistant', '修正后的最终回答'],
      ]
    );

    // Verify 3: Partial SQLite index is rejected and full rollout JSONL is read instead
    const partialRes = readCodexTranscript('codex-partial', { codexDir, includeCommentary: false });
    assert.equal(partialRes.backend, 'rollout_jsonl');
    assert.deepEqual(
      partialRes.turns.map((t) => t.text),
      ['开场问题', '开场回答', '后续追问（SQLite 漏索引）', '后续完整结论（必须读到）']
    );

    // Verify 4: Complete SQLite index still uses fast path
    const fullRes = readCodexTranscript('codex-full', { codexDir, includeCommentary: false });
    assert.equal(fullRes.backend, 'thread_history_1.sqlite');
    assert.deepEqual(fullRes.turns.map((t) => t.text), ['完整索引问题', '完整索引回答']);

    // Verify 4b: Response-item-only rollout (without event_msg.user_message) also preserves user messages
    const rolloutRespOnly = path.join(sessionsDir, 'rollout-resp-only.jsonl');
    fs.writeFileSync(
      rolloutRespOnly,
      [
        JSON.stringify({
          timestamp: '2026-12-01T13:00:00Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: '<environment_context><cwd>/repo</cwd></environment_context>' }],
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-01T13:00:01Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: '仅 response_item 格式提问' }],
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-01T13:00:05Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: '仅 response_item 格式回答' }],
          },
        }),
      ].join('\n') + '\n',
      'utf8'
    );
    const respOnlyRes = readCodexTranscript('codex-resp-only', { codexDir, rolloutPath: rolloutRespOnly });
    assert.deepEqual(
      respOnlyRes.turns.map((t) => [t.role, t.text]),
      [
        ['user', '仅 response_item 格式提问'],
        ['assistant', '仅 response_item 格式回答'],
      ]
    );

    // Verify 5: Remote Python agent handles the exact same rollout, rollback, and partial SQLite fixtures
    let pyBin = '';
    for (const cand of ['python3', 'python']) {
      try {
        execFileSync(cand, ['-c', 'import sqlite3, json'], { stdio: 'ignore', timeout: 2000 });
        pyBin = cand;
        break;
      } catch {}
    }
    if (pyBin) {
      const runPyRead = (id, includeCommentary) => {
        const b64 = Buffer.from(JSON.stringify({ source: 'codex', id, includeCommentary }), 'utf8').toString('base64');
        const out = execFileSync(pyBin, ['-', 'read', b64], {
          input: REMOTE_AGENT_PY,
          encoding: 'utf8',
          env: {
            ...process.env,
            HOME: tmpRoot,
            USERPROFILE: tmpRoot,
            CODEX_HOME: codexDir,
            PYTHONIOENCODING: 'ascii',
          },
          timeout: 8000,
        });
        return JSON.parse(out.trim());
      };

      const pyRb = runPyRead('codex-rb', false);
      assert.deepEqual(
        pyRb.turns.map((t) => [t.index, t.role, t.text]),
        [
          [0, 'user', '第一个问题：请检查缓存失效逻辑'],
          [2, 'assistant', '第一个回答：TTL 配置有竞态。'],
          [3, 'user', '修正后的第二个提问'],
          [4, 'assistant', '修正后的最终回答'],
        ]
      );

      const pyPartial = runPyRead('codex-partial', false);
      assert.deepEqual(
        pyPartial.turns.map((t) => t.text),
        ['开场问题', '开场回答', '后续追问（SQLite 漏索引）', '后续完整结论（必须读到）']
      );
    } else {
      assert.match(REMOTE_AGENT_PY, /thread_rolled_back/);
      assert.match(REMOTE_AGENT_PY, /is_history_db_complete_for_rollout/);
      assert.match(REMOTE_AGENT_PY, /user_message/);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('searchUnifiedThreads scans 100% of titles beyond 200 threads and paginates older body scans with explicit coverage', async () => {
  await ensureSqliteReady();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-threads-search-scale-'));
  try {
    const agyAppDir = path.join(tmpRoot, 'agy_app');
    const agyConfigDir = path.join(tmpRoot, 'agy_cfg');
    const codexDir = path.join(tmpRoot, 'codex');
    fs.mkdirSync(agyAppDir, { recursive: true });
    fs.mkdirSync(agyConfigDir, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });

    const statements = [
      `
        CREATE TABLE conversation_summaries (
          conversation_id text PRIMARY KEY,
          title text NOT NULL DEFAULT "",
          preview text NOT NULL DEFAULT "",
          step_count integer NOT NULL DEFAULT 0,
          last_modified_time datetime NOT NULL,
          workspace_uris text NOT NULL,
          status text NOT NULL DEFAULT "",
          project_id text NOT NULL DEFAULT "",
          parent_conversation_id text NOT NULL DEFAULT "",
          nesting_depth integer NOT NULL DEFAULT 0,
          killed numeric NOT NULL DEFAULT false,
          last_user_input_time datetime NOT NULL
        );
      `,
    ];

    // Create 205 threads ordered from newest (i=0) to oldest (i=204)
    // - Thread #205 (i=204, oldest, beyond 200!) has the keyword in its title
    // - Thread #42 (i=41, beyond a 35-thread body window!) has the keyword ONLY inside its transcript body
    const baseSec = 1796000000;
    for (let i = 0; i < 205; i++) {
      const id = `agy-t-${String(i).padStart(3, '0')}`;
      const ts = new Date((baseSec - i * 60) * 1000).toISOString().replace('T', ' ').replace('Z', '+00:00');
      const title = i === 204 ? 'Historical Architecture TITLE_NEEDLE_205' : `Routine Session #${i}`;
      statements.push({
        sql: "INSERT INTO conversation_summaries VALUES (?, ?, ?, 2, ?, ?, 'IDLE', '', '', 0, 0, ?)",
        params: [id, title, `Preview ${i}`, ts, `["file:///repo/demo"]`, ts],
      });
      if (i < 55) {
        const logDir = path.join(agyAppDir, 'brain', id, '.system_generated', 'logs');
        fs.mkdirSync(logDir, { recursive: true });
        const body = i === 41 ? 'Deep historical body match: BODY_NEEDLE_42 found here.' : `Standard log ${i}`;
        fs.writeFileSync(
          path.join(logDir, 'transcript_full.jsonl'),
          JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:00Z', content: body }) + '\n',
          'utf8'
        );
      }
    }

    initFixtureDb(path.join(agyAppDir, 'conversation_summaries.db'), statements);
    const opts = { agyAppDir, agyConfigDir, codexDir, homeDir: tmpRoot };

    // 1. Thread #205's title MUST be found immediately on first search (no 200-thread truncation!)
    const titleHit = searchUnifiedThreads({ query: 'TITLE_NEEDLE_205', scanLimit: 35 }, opts);
    assert.equal(titleHit.threads.length, 1);
    assert.equal(titleHit.threads[0].id, 'agy-t-204');
    assert.equal(titleHit.coverage.totalCandidates, 205);
    assert.equal(titleHit.coverage.metadataScanned, 205);

    // 2. Thread #42's body is outside the first 35-thread body window, so coverage MUST report hasMoreContent + nextScanOffset=35
    const page1 = searchUnifiedThreads({ query: 'BODY_NEEDLE_42', scanLimit: 35, scanOffset: 0 }, opts);
    assert.equal(page1.threads.length, 0);
    assert.equal(page1.coverage.contentScanned, 35);
    assert.equal(page1.coverage.hasMoreContent, true);
    assert.equal(page1.coverage.nextScanOffset, 35);

    // 3. Continuing with scanOffset=35 MUST locate Thread #42's body cleanly
    const page2 = searchUnifiedThreads({ query: 'BODY_NEEDLE_42', scanLimit: 35, scanOffset: 35 }, opts);
    assert.equal(page2.threads.length, 1);
    assert.equal(page2.threads[0].id, 'agy-t-041');
    assert.equal(page2.threads[0].matchType, 'content');
    assert.equal(page2.coverage.contentScanOffset, 35);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('readUnifiedThread enforces unified maxChars budget across both formattedCitation and turns when applyBudgetToTurns=true', async () => {
  await ensureSqliteReady();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-threads-budget-'));
  try {
    const agyAppDir = path.join(tmpRoot, 'agy_app');
    const agyConfigDir = path.join(tmpRoot, 'agy_cfg');
    const codexDir = path.join(tmpRoot, 'codex');
    const logDir = path.join(agyAppDir, 'brain', 'agy-huge', '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    fs.mkdirSync(agyConfigDir, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });

    const giantText = 'A'.repeat(50017);
    fs.writeFileSync(
      path.join(logDir, 'transcript_full.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: `<USER_REQUEST>${giantText}</USER_REQUEST>` }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:05Z', content: 'Second turn reply' }),
      ].join('\n'),
      'utf8'
    );

    const opts = { agyAppDir, agyConfigDir, codexDir, homeDir: tmpRoot };

    // Model path (applyBudgetToTurns=true): BOTH citation AND turns strictly obey maxChars=1000
    const budgeted = readUnifiedThread(
      { source: 'agy', id: 'agy-huge', maxChars: 1000, applyBudgetToTurns: true },
      opts
    );
    assert.ok(budgeted.formattedCitation.length <= 1000, `Citation exceeded 1000 chars: ${budgeted.formattedCitation.length}`);
    assert.equal(budgeted.truncated, true);
    assert.equal(budgeted.turns.length, 1);
    assert.ok(budgeted.turns[0].text.length <= 1000, `Turn text exceeded 1000 chars: ${budgeted.turns[0].text.length}`);
    assert.equal(budgeted.turns[0].truncated, true);
    assert.equal(budgeted.turns[0].originalCharLength, 50017);
    assert.equal(budgeted.nextTurnIndex, 1);

    // Pagination via startTurnIndex reaches Turn #2 cleanly
    const page2 = readUnifiedThread(
      { source: 'agy', id: 'agy-huge', maxChars: 1000, startTurnIndex: budgeted.nextTurnIndex, applyBudgetToTurns: true },
      opts
    );
    assert.equal(page2.turns.length, 1);
    assert.equal(page2.turns[0].text, 'Second turn reply');

    // UI viewer / export path (applyBudgetToTurns=false) retains full untruncated turns
    const fullView = readUnifiedThread(
      { source: 'agy', id: 'agy-huge', maxChars: 1000, applyBudgetToTurns: false },
      opts
    );
    assert.equal(fullView.turns[0].text.length, 50017);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('paths, safeTimeMs, zstd Codex rollouts, AGY subagent finish, ad-hoc grouping, mid-page budget, and search pagination regressions', async () => {
  await ensureSqliteReady();

  // 1. UNC URIs, non-file schemes, Windows .. collapse, and Go/SQLite/microsecond timestamps
  assert.equal(uriToLocalPath('file://filesrv/share/docs/a.md'), '\\\\filesrv\\share\\docs\\a.md');
  assert.equal(uriToLocalPath('vscode-remote://ssh-remote+box/home/u/app'), '');
  assert.equal(normalizeFsPath('C:\\proj\\..\\Windows\\System32'), 'C:\\Windows\\System32');
  assert.equal(isPathInside('C:\\proj\\..\\Windows\\System32', 'C:\\proj'), false);
  assert.equal(safeTimeMs('2026-12-04 10:00:00'), Date.UTC(2026, 11, 4, 10, 0, 0));
  assert.equal(safeTimeMs('2026-12-04 18:00:00.25 +0800 CST m=+12.34'), Date.UTC(2026, 11, 4, 10, 0, 0, 250));
  assert.equal(safeTimeMs(1796378400000000), 1796378400000); // microseconds -> ms
  assert.equal(safeTimeMs(1796378400000000000), 1796378400000); // nanoseconds -> ms

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-threads-idx-reg-'));
  try {
    const agyAppDir = path.join(tmpRoot, 'agy_app');
    const agyConfigDir = path.join(tmpRoot, 'agy_cfg');
    const codexDir = path.join(tmpRoot, 'codex');
    fs.mkdirSync(path.join(agyAppDir, 'brain', 'agy-sub-fin', '.system_generated', 'logs'), { recursive: true });
    fs.mkdirSync(path.join(agyAppDir, 'brain', 'agy-midpage', '.system_generated', 'logs'), { recursive: true });
    fs.mkdirSync(agyConfigDir, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });

    // AGY subagent finish tool-call transcript
    fs.writeFileSync(
      path.join(agyAppDir, 'brain', 'agy-sub-fin', '.system_generated', 'logs', 'transcript_full.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', created_at: '2026-12-04T09:00:00Z', content: '<USER_REQUEST>检查模块</USER_REQUEST>' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-04T09:00:10Z',
          tool_calls: [{ name: 'finish', args: { result: '子代理最终结论：发现 2 处竞态' } }],
        }),
      ].join('\n'),
      'utf8'
    );

    // Mid-page budget fixture: Turn 0 (300 chars) + Turn 1 (900 chars) + Turn 2 (50 chars)
    fs.writeFileSync(
      path.join(agyAppDir, 'brain', 'agy-midpage', '.system_generated', 'logs', 'transcript_full.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', created_at: '2026-12-04T08:00:00Z', content: '<USER_REQUEST>' + 'U'.repeat(300) + '</USER_REQUEST>' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-04T08:00:05Z', content: 'M'.repeat(900) + 'TAIL_SENTINEL' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-04T08:00:10Z', content: 'Final short reply' }),
      ].join('\n'),
      'utf8'
    );

    // Ad-hoc parent/child cwds must NOT merge regardless of order; also seed metadata pagination
    initFixtureDb(path.join(agyAppDir, 'conversation_summaries.db'), [
      `
        CREATE TABLE conversation_summaries (
          conversation_id text PRIMARY KEY,
          title text NOT NULL DEFAULT "",
          preview text NOT NULL DEFAULT "",
          last_modified_time datetime NOT NULL,
          workspace_uris text NOT NULL
        );
      `,
      `
        INSERT INTO conversation_summaries VALUES
        ('agy-sub-fin', 'Sub Finish', 'p', '2026-12-04 09:00:00+00:00', '["file:///adhoc/root"]'),
        ('agy-midpage', 'Midpage TokenMatch', 'p', '2026-12-04 08:00:00+00:00', '["file:///adhoc/root/child"]'),
        ('agy-meta-1', 'Meta TokenMatch 1', 'p', '2026-12-04 07:00:00+00:00', '["file:///adhoc/root"]'),
        ('agy-meta-2', 'Meta TokenMatch 2', 'p', '2026-12-04 06:00:00+00:00', '["file:///adhoc/root"]');
      `,
    ]);

    // Codex .jsonl.zst rollout with rollback after trailing assistant-only group
    if (typeof zlib.zstdCompressSync === 'function') {
      const zstPath = path.join(codexDir, 'rollout-zst.jsonl.zst');
      const zstLines = [
        JSON.stringify({ timestamp: '2026-12-04T10:00:00Z', type: 'event_msg', payload: { type: 'user_message', message: '保留第一轮' } }),
        JSON.stringify({ timestamp: '2026-12-04T10:00:05Z', type: 'event_msg', payload: { type: 'agent_message', message: '第一轮回答', phase: 'final_answer' } }),
        JSON.stringify({ timestamp: '2026-12-04T10:00:06Z', type: 'event_msg', payload: { type: 'task_complete' } }),
        JSON.stringify({ timestamp: '2026-12-04T10:01:00Z', type: 'event_msg', payload: { type: 'user_message', message: '要回滚的第二轮' } }),
        JSON.stringify({ timestamp: '2026-12-04T10:01:05Z', type: 'event_msg', payload: { type: 'agent_message', message: '第二轮回答', phase: 'final_answer' } }),
        JSON.stringify({ timestamp: '2026-12-04T10:01:06Z', type: 'event_msg', payload: { type: 'task_complete' } }),
        // Trailing assistant-only group before rollback
        JSON.stringify({ timestamp: '2026-12-04T10:01:07Z', type: 'event_msg', payload: { type: 'agent_message', message: '尾部状态通知', phase: 'final_answer' } }),
        JSON.stringify({ timestamp: '2026-12-04T10:01:08Z', type: 'event_msg', payload: { type: 'thread_rolled_back', num_turns: 1 } }),
      ].join('\n') + '\n';
      fs.writeFileSync(zstPath, zlib.zstdCompressSync(Buffer.from(zstLines, 'utf8')));

      initFixtureDb(path.join(codexDir, 'state_5.sqlite'), [
        `
          CREATE TABLE threads (
            id TEXT PRIMARY KEY,
            rollout_path TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            source TEXT NOT NULL,
            cwd TEXT NOT NULL,
            title TEXT NOT NULL,
            archived INTEGER NOT NULL DEFAULT 0
          );
        `,
        {
          // Point DB at non-zst path so sibling .jsonl.zst resolution is verified too!
          sql: "INSERT INTO threads VALUES ('codex-zst-1', ?, 1796370000, 1796371000, 'vscode', '/adhoc/root', 'Zstd Thread', 0)",
          params: [path.join(codexDir, 'rollout-zst.jsonl')],
        },
      ]);
    }

    const opts = { agyAppDir, agyConfigDir, codexDir, homeDir: tmpRoot };

    // Verify ad-hoc /adhoc/root and /adhoc/root/child stay separate projects
    const idx = buildUnifiedIndex(opts);
    const projPaths = idx.projects.map((p) => p.path).sort();
    assert.ok(projPaths.includes('/adhoc/root'));
    assert.ok(projPaths.includes('/adhoc/root/child'));

    // Verify listUnifiedThreads('*', offset, limit)
    const pageList = listUnifiedThreads({ project: '*', offset: 1, limit: 2 }, opts);
    assert.equal(pageList.offset, 1);
    assert.equal(pageList.threads.length, 2);
    assert.equal(pageList.hasMore, true);

    // Verify AGY subagent finish capture & prefixed ID stripping
    const subRead = readUnifiedThread({ source: 'agy', id: 'agy:agy-sub-fin' }, opts);
    assert.equal(subRead.turns.length, 2);
    assert.match(subRead.turns[1].text, /子代理最终结论/);

    // Verify unknown thread ID throws instead of fabricating an empty thread
    assert.throws(() => readUnifiedThread({ source: 'agy', id: 'does-not-exist-404' }, opts), /未找到对话/);

    // Verify mid-page budget stops BEFORE Turn 1 instead of silently truncating & skipping Turn 1's tail
    const midP1 = readUnifiedThread({ source: 'agy', id: 'agy-midpage', maxChars: 900, applyBudgetToTurns: true }, opts);
    assert.equal(midP1.turns.length, 1);
    assert.equal(midP1.nextTurnIndex, 1);
    const midP2 = readUnifiedThread(
      { source: 'agy', id: 'agy-midpage', startTurnIndex: midP1.nextTurnIndex, maxChars: 1500, applyBudgetToTurns: true },
      opts
    );
    assert.ok(midP2.turns.some((t) => t.text.includes('TAIL_SENTINEL')), 'Next page must include Turn 1 tail intact');

    // Verify metadata-fills-limit search sets hasMoreMetadata + nextScanRequiresSkipMetadata instead of looping at 0
    const metaFilled = searchUnifiedThreads({ query: 'TokenMatch', limit: 2 }, opts);
    assert.equal(metaFilled.threads.length, 2);
    assert.equal(metaFilled.coverage.hasMoreMetadata, true);
    assert.equal(metaFilled.coverage.nextMetaOffset, 2);
    assert.equal(metaFilled.coverage.nextScanRequiresSkipMetadata, true);
    const metaPage2 = searchUnifiedThreads({ query: 'TokenMatch', limit: 2, metaOffset: metaFilled.coverage.nextMetaOffset }, opts);
    assert.equal(metaPage2.threads.length, 1);
    const bodyOnly = searchUnifiedThreads({ query: 'TokenMatch', limit: 2, skipMetadata: true }, opts);
    assert.equal(bodyOnly.coverage.contentScanned > 0, true);

    // Verify .jsonl.zst Codex rollout reading and user-group rollback
    if (typeof zlib.zstdCompressSync === 'function') {
      const zstThread = idx.threads.find((t) => t.id === 'codex-zst-1');
      assert.equal(zstThread?.hasTranscript, true);
      const zstRes = readCodexTranscript('codex-zst-1', { codexDir });
      assert.equal(zstRes.backend, 'rollout_zst');
      assert.deepEqual(
        zstRes.turns.map((t) => t.text),
        ['保留第一轮', '第一轮回答']
      );
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
