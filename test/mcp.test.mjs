import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createCrossThreadsServer } from '../src/server.mjs';
import { ensureSqliteReady } from '../src/sqliteCompat.mjs';
import { buildReadThreadPointerCall } from '../src/ui/controller.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(__dirname, '..', 'dist', 'server.mjs');

test('bundled dist/server.mjs exposes v0.5.5 MCP tools, read_linked_file, export_thread, SSH manager, MCP App entrypoints, and ui:// HTML resource', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-threads-mcp-'));
  const allowedDir = path.join(tmpData, 'allowed-project');
  const outsideDir = path.join(tmpData, 'outside-dir');
  fs.mkdirSync(allowedDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, `--data_dir=${tmpData}`, `--allowed_dir=${allowedDir}`],
    stderr: 'pipe',
  });
  const client = new Client({ name: 'test-client', version: '1.0.0' }, {});
  await client.connect(transport);

  try {
    const toolsRes = await client.listTools();
    const byName = new Map(toolsRes.tools.map((t) => [t.name, t]));

    for (const expected of [
      'open_threads_panel',
      'list_projects',
      'list_threads',
      'search_threads',
      'read_thread',
      'read_linked_file',
      'export_thread',
      'manage_remote_hosts',
      'app_list_threads',
      'app_read_thread',
      'app_read_linked_file',
      'app_export_thread',
      'app_pick_export_dir',
      'app_open_local_target',
      'app_sync_host',
      'app_manage_hosts',
      'app_save_prefs',
    ]) {
      assert.ok(byName.has(expected), `Missing tool: ${expected}`);
    }

    const panel = byName.get('open_threads_panel');
    assert.equal(panel._meta?.ui?.resourceUri, 'ui://cross-threads/app.html');
    assert.deepEqual(panel._meta?.['com.google.antigravity/ui']?.entrypoints, [
      { type: 'aux_pane', title: 'Cross Threads' },
      { type: 'global', title: 'Cross Threads' },
    ]);
    assert.deepEqual(panel._meta?.['openai/ui']?.entrypoints, [
      { type: 'global' },
      { type: 'thread' },
    ]);

    for (const appTool of [
      'app_list_threads',
      'app_read_thread',
      'app_read_linked_file',
      'app_export_thread',
      'app_pick_export_dir',
      'app_open_local_target',
      'app_sync_host',
      'app_manage_hosts',
      'app_save_prefs',
    ]) {
      assert.deepEqual(byName.get(appTool)._meta?.ui?.visibility, ['app']);
    }

    const resourcesRes = await client.listResources();
    const uiRes = resourcesRes.resources.find((r) => r.uri === 'ui://cross-threads/app.html');
    assert.ok(uiRes, 'Missing ui://cross-threads/app.html resource');
    assert.equal(uiRes.mimeType, 'text/html;profile=mcp-app');

    const readUi = await client.readResource({ uri: 'ui://cross-threads/app.html' });
    assert.equal(readUi.contents.length, 1);
    assert.equal(readUi.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.ok(readUi.contents[0].text.includes('<!doctype html>'));
    assert.ok(readUi.contents[0].text.includes('Cross Threads'));
    assert.ok(!readUi.contents[0].text.includes('/* __KATEX_CSS__ */'), 'KaTeX CSS placeholder must be replaced');
    assert.ok(readUi.contents[0].text.includes('data:font/woff2;base64,'), 'Offline WOFF2 KaTeX fonts must be embedded');
    assert.ok(!readUi.contents[0].text.includes('/* __APP_JS_BUNDLE__ */'), 'JS bundle placeholder must be replaced');

    // Verify entrypoint empty-args call succeeds cleanly even in sandbox
    const callRes = await client.callTool({ name: 'open_threads_panel', arguments: {} });
    assert.ok(!callRes.isError, 'open_threads_panel({}) should not error');
    assert.ok(callRes.structuredContent, 'structuredContent must be returned');
    assert.equal(callRes.structuredContent.version, '0.5.5');
    assert.equal(callRes.structuredContent.localOnly, false);
    assert.ok(Array.isArray(callRes.structuredContent.projects));
    assert.ok(Array.isArray(callRes.structuredContent.threads));
    assert.ok(Array.isArray(callRes.structuredContent.remoteGroups));

    // Verify manage_remote_hosts only exposes safe model actions (list/sync), never deploy/uninstall/add/remove
    const manageTool = byName.get('manage_remote_hosts');
    const manageActions = manageTool?.inputSchema?.properties?.action?.enum || [];
    assert.deepEqual([...manageActions].sort(), ['list', 'sync']);

    // Verify read_linked_file & thread-file:// enforce per-host allowlist + realpath symlink & secret protection
    const sampleFile = path.join(allowedDir, 'demo.md');
    const outsideFile = path.join(outsideDir, 'secret-outside.md');
    fs.writeFileSync(sampleFile, 'alpha\nbeta\ngamma\n', 'utf8');
    fs.writeFileSync(outsideFile, 'do not leak outside\n', 'utf8');

    const fileRes = await client.callTool({
      name: 'read_linked_file',
      arguments: { target: `${sampleFile}#L2-L3` },
    });
    assert.ok(!fileRes.isError, 'read_linked_file should succeed inside allowed directory');
    assert.match(fileRes.content[0].text, /2: beta/);
    assert.equal(fileRes.structuredContent.highlightStartLine, 2);
    assert.equal(fileRes.structuredContent.highlightEndLine, 3);

    // Verify thread-file:// succeeds inside allowed directory
    const resRead = await client.readResource({
      uri: `thread-file://local/${encodeURIComponent(sampleFile)}`,
    });
    assert.match(resRead.contents[0].text, /2: beta/);

    // Verify files outside allowed directory are BLOCKED by BOTH read_linked_file and thread-file://
    const blockedOutside = await client.callTool({
      name: 'read_linked_file',
      arguments: { target: outsideFile },
    });
    assert.equal(blockedOutside.isError, true);
    await assert.rejects(
      () => client.readResource({ uri: `thread-file://local/${encodeURIComponent(outsideFile)}` }),
      /不在允许范围内/
    );

    // Verify parent traversal (`..`) out of allowed directory is BLOCKED by BOTH entrypoints
    const traversalTarget = path.join(allowedDir, '..', 'outside-dir', 'secret-outside.md');
    const blockedTraversal = await client.callTool({
      name: 'read_linked_file',
      arguments: { target: traversalTarget },
    });
    assert.equal(blockedTraversal.isError, true);
    await assert.rejects(
      () => client.readResource({ uri: `thread-file://local/${encodeURIComponent(traversalTarget)}` }),
      /不在允许范围内/
    );

    // Verify symlink/junction escaping allowed directory is BLOCKED by BOTH entrypoints (when OS allows creating symlinks)
    const escapeJunction = path.join(allowedDir, 'jump-outside');
    let createdEscapeLink = false;
    try {
      fs.symlinkSync(outsideDir, escapeJunction, process.platform === 'win32' ? 'junction' : 'dir');
      createdEscapeLink = true;
    } catch (err) {
      if (err?.code !== 'EPERM') throw err;
    }
    if (createdEscapeLink) {
      const escapedTarget = path.join(escapeJunction, 'secret-outside.md');
      const blockedEscape = await client.callTool({
        name: 'read_linked_file',
        arguments: { target: escapedTarget },
      });
      assert.equal(blockedEscape.isError, true);
      await assert.rejects(
        () => client.readResource({ uri: `thread-file://local/${encodeURIComponent(escapedTarget)}` }),
        /不在允许范围内/
      );
    }

    // Verify secret path inside allowed directory is STILL rejected via MCP tool
    const blockedRes = await client.callTool({
      name: 'read_linked_file',
      arguments: { target: path.join(allowedDir, '.env') },
    });
    assert.equal(blockedRes.isError, true);

    // Verify SVG file returns kind=image WITHOUT unsupported inline image/svg+xml block
    const svgFile = path.join(allowedDir, 'diagram.svg');
    fs.writeFileSync(svgFile, '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>', 'utf8');
    const svgRes = await client.callTool({
      name: 'read_linked_file',
      arguments: { target: svgFile },
    });
    assert.ok(!svgRes.isError);
    assert.equal(svgRes.structuredContent.kind, 'image');
    assert.equal(svgRes.structuredContent.hasInlineImage, false);
    assert.ok(!svgRes.content.some((c) => c.type === 'image'), 'SVG must not be emitted as inline model image block');
  } finally {
    await client.close();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('bundled dist/server.mjs supports --local-only mode and --smoke-test for remote deployments', async () => {
  const smokeRaw = execFileSync(process.execPath, [serverPath, '--smoke-test', '--local-only'], {
    encoding: 'utf8',
  });
  const smoke = JSON.parse(smokeRaw.trim());
  assert.equal(smoke.ok, true);
  assert.equal(smoke.version, '0.5.5');

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, '--local-only'],
    stderr: 'pipe',
  });
  const client = new Client({ name: 'test-client-local', version: '1.0.0' }, {});
  await client.connect(transport);
  try {
    const toolsRes = await client.listTools();
    const names = new Set(toolsRes.tools.map((t) => t.name));
    assert.ok(names.has('open_threads_panel'));
    assert.ok(!names.has('manage_remote_hosts'), '--local-only must omit manage_remote_hosts to avoid SSH recursion');

    const callRes = await client.callTool({ name: 'open_threads_panel', arguments: {} });
    assert.equal(callRes.structuredContent.localOnly, true);
    assert.deepEqual(callRes.structuredContent.remoteGroups, []);
  } finally {
    await client.close();
  }

  // Verify --no-app-tools omits app_* internal tools for non-UI CLI clients
  const noAppTransport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, '--local-only', '--no-app-tools'],
    stderr: 'pipe',
  });
  const noAppClient = new Client({ name: 'test-client-noapp', version: '1.0.0' }, {});
  await noAppClient.connect(noAppTransport);
  try {
    const toolsRes = await noAppClient.listTools();
    const names = toolsRes.tools.map((t) => t.name);
    assert.ok(names.includes('list_threads'));
    assert.ok(names.includes('read_thread'));
    assert.ok(!names.some((n) => n.startsWith('app_')), '--no-app-tools must omit all app_* tools');
  } finally {
    await noAppClient.close();
  }
});

let NodeDatabaseSync = null;
try {
  const mod = await import('node:sqlite');
  NodeDatabaseSync = mod?.DatabaseSync || null;
} catch {
  NodeDatabaseSync = null;
}

function initFixtureDb(dbPath, statements) {
  if (NodeDatabaseSync) {
    const db = new NodeDatabaseSync(dbPath);
    try {
      for (const item of statements) {
        if (typeof item === 'string') db.exec(item);
        else db.prepare(item.sql).run(...(item.params || []));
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
    '    if isinstance(item, str): conn.executescript(item)',
    '    else: conn.execute(item["sql"], item.get("params", []))',
    'conn.commit()',
    'conn.close()',
  ].join('\n');
  execFileSync('python3', ['-c', pyScript, dbPath, JSON.stringify(statements)], { stdio: 'inherit' });
}

test('in-memory MCP isolates corrupt/missing-column Antigravity DB from Codex reads and preserves canonical turnIndices across commentary filtering', async () => {
  await ensureSqliteReady();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-threads-inmem-mcp-'));
  try {
    const agyAppDir = path.join(tmpRoot, 'agy_app');
    const agyConfigDir = path.join(tmpRoot, 'agy_cfg');
    const codexDir = path.join(tmpRoot, 'codex');
    const dataDir = path.join(tmpRoot, 'data');
    fs.mkdirSync(path.join(agyAppDir, 'brain', 'agy-comm', '.system_generated', 'logs'), { recursive: true });
    fs.mkdirSync(agyConfigDir, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });

    // Create a broken Antigravity DB missing columns (simulating schema drift / corrupt DB)
    initFixtureDb(path.join(agyAppDir, 'conversation_summaries.db'), [
      'CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY);',
    ]);

    // Create an AGY transcript with commentary + final + follow-up user turn (for stable turnIndices test)
    fs.writeFileSync(
      path.join(agyAppDir, 'brain', 'agy-comm', '.system_generated', 'logs', 'transcript_full.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', created_at: '2026-12-01T09:00:00Z', content: '<USER_REQUEST>第一条用户提问</USER_REQUEST>' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-01T09:00:05Z',
          tool_calls: [{ name: 'read_file' }],
          content: '中间过程说明：正在检查文件',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-01T09:00:10Z',
          content: '第一段正式回答',
        }),
        JSON.stringify({ type: 'USER_INPUT', created_at: '2026-12-01T09:01:00Z', content: '<USER_REQUEST>第二条用户提问</USER_REQUEST>' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-01T09:01:05Z',
          content: '第二段正式回答',
        }),
      ].join('\n'),
      'utf8'
    );

    // Create a valid Codex DB + rollout JSONL
    const rolloutPath = path.join(codexDir, 'rollout-ok.jsonl');
    fs.writeFileSync(
      rolloutPath,
      [
        JSON.stringify({ timestamp: '2026-12-01T10:00:00Z', type: 'event_msg', payload: { type: 'user_message', message: 'Codex 正常提问' } }),
        JSON.stringify({ timestamp: '2026-12-01T10:00:05Z', type: 'event_msg', payload: { type: 'agent_message', message: 'Codex 正常回答', phase: 'final_answer' } }),
      ].join('\n') + '\n',
      'utf8'
    );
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
        sql: "INSERT INTO threads VALUES ('codex-ok', ?, 1796100000, 1796100010, 'vscode', ?, 'Codex 健康对话', 50, 1, 0)",
        params: [rolloutPath, tmpRoot],
      },
    ]);

    const server = createCrossThreadsServer({
      dataDir,
      localOnly: true,
      indexOptions: { agyAppDir, agyConfigDir, codexDir, homeDir: tmpRoot },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'inmem-test', version: '1.0.0' }, {});
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // 1. Targeted Codex list_threads MUST succeed despite broken AGY DB
      const listCodex = await client.callTool({ name: 'list_threads', arguments: { source: 'codex' } });
      assert.ok(!listCodex.isError, 'list_threads(source=codex) must not fail due to broken AGY DB');
      assert.equal(listCodex.structuredContent.threads.length, 1);
      assert.equal(listCodex.structuredContent.threads[0].id, 'codex-ok');

      // 2. Targeted Codex read_thread MUST succeed despite broken AGY DB
      const readCodex = await client.callTool({ name: 'read_thread', arguments: { source: 'codex', id: 'codex-ok' } });
      assert.ok(!readCodex.isError, 'read_thread(source=codex) must not fail due to broken AGY DB');
      assert.deepEqual(
        readCodex.structuredContent.turns.map((t) => [t.role, t.text]),
        [
          ['user', 'Codex 正常提问'],
          ['assistant', 'Codex 正常回答'],
        ]
      );

      // 3. Combined source='all' list_threads isolates AGY failure and still returns Codex threads
      const listAll = await client.callTool({ name: 'list_threads', arguments: { source: 'all' } });
      assert.ok(!listAll.isError, 'list_threads(source=all) must isolate AGY DB failure');
      assert.equal(listAll.structuredContent.threads.length, 1);
      assert.equal(listAll.structuredContent.threads[0].id, 'codex-ok');

      // 4. Commentary citation round-trip:
      // Sidebar opens thread with includeCommentary=true, user checks the first final answer (index 2)
      const uiView = await client.callTool({
        name: 'app_read_thread',
        arguments: { source: 'agy', id: 'agy-comm', includeCommentary: true },
      });
      assert.ok(!uiView.isError);
      const firstFinal = uiView.structuredContent.turns.find((t) => t.text === '第一段正式回答');
      const commentaryTurn = uiView.structuredContent.turns.find((t) => t.phase === 'commentary');
      assert.equal(firstFinal.index, 2);
      assert.equal(commentaryTurn.index, 1);

      // Copy citation pointer for first final answer and call read_thread with default & false includeCommentary
      const ptrFinal = buildReadThreadPointerCall(uiView.structuredContent, new Set([firstFinal.index]), {
        includeCommentary: true,
      });
      assert.match(ptrFinal, /turnIndices=\[2\]/);

      const citedDefault = await client.callTool({
        name: 'read_thread',
        arguments: { source: 'agy', id: 'agy-comm', turnIndices: [firstFinal.index] },
      });
      assert.equal(citedDefault.structuredContent.turns.length, 1);
      assert.equal(citedDefault.structuredContent.turns[0].text, '第一段正式回答');

      const citedNoComm = await client.callTool({
        name: 'read_thread',
        arguments: { source: 'agy', id: 'agy-comm', includeCommentary: false, turnIndices: [firstFinal.index] },
      });
      assert.equal(citedNoComm.structuredContent.turns.length, 1);
      assert.equal(citedNoComm.structuredContent.turns[0].text, '第一段正式回答');

      // Copy citation pointer for the commentary turn itself -> includes includeCommentary=true AND resolves accurately
      const ptrComm = buildReadThreadPointerCall(uiView.structuredContent, new Set([commentaryTurn.index]), {
        includeCommentary: true,
      });
      assert.match(ptrComm, /includeCommentary=true/);
      assert.match(ptrComm, /turnIndices=\[1\]/);

      const citedComm = await client.callTool({
        name: 'read_thread',
        arguments: { source: 'agy', id: 'agy-comm', turnIndices: [commentaryTurn.index] },
      });
      assert.equal(citedComm.structuredContent.turns.length, 1);
      assert.equal(citedComm.structuredContent.turns[0].text, '中间过程说明：正在检查文件');
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('in-memory MCP enforces enabled-host checks, confirmed UI deploy/uninstall, failed-host search reporting, and unified read_thread maxChars budget', async () => {
  await ensureSqliteReady();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-threads-sec-mcp-'));
  try {
    const agyAppDir = path.join(tmpRoot, 'agy_app');
    const agyConfigDir = path.join(tmpRoot, 'agy_cfg');
    const codexDir = path.join(tmpRoot, 'codex');
    const dataDir = path.join(tmpRoot, 'data');
    const sshConfigPath = path.join(tmpRoot, 'ssh_config');
    fs.mkdirSync(path.join(agyAppDir, 'brain', 'agy-big', '.system_generated', 'logs'), { recursive: true });
    fs.mkdirSync(agyConfigDir, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    // Create a 50,017-char turn to verify unified maxChars budget across content + structuredContent.turns
    const hugeBody = 'X'.repeat(50017);
    fs.writeFileSync(
      path.join(agyAppDir, 'brain', 'agy-big', '.system_generated', 'logs', 'transcript_full.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: `<USER_REQUEST>${hugeBody}</USER_REQUEST>` }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:05Z', content: 'Follow-up turn 2' }),
      ].join('\n'),
      'utf8'
    );

    // Three SSH hosts: enabled-box (enabled), disabled-box (managed but disabled), unapproved-box (available only)
    fs.writeFileSync(
      sshConfigPath,
      [
        'Host enabled-box',
        '  HostName 198.51.100.11',
        '  User alice',
        '',
        'Host disabled-box',
        '  HostName 198.51.100.12',
        '  User alice',
        '',
        'Host unapproved-box',
        '  HostName 198.51.100.13',
        '  User ops',
      ].join('\n'),
      'utf8'
    );

    fs.writeFileSync(
      path.join(dataDir, 'remote-hosts.json'),
      JSON.stringify({
        version: 1,
        hosts: [
          {
            id: 'alice@198.51.100.11:22',
            label: 'enabled-box',
            sshAlias: 'enabled-box',
            hostName: '198.51.100.11',
            user: 'alice',
            port: 22,
            aliases: ['enabled-box'],
            enabled: true,
          },
          {
            id: 'alice@198.51.100.12:22',
            label: 'disabled-box',
            sshAlias: 'disabled-box',
            hostName: '198.51.100.12',
            user: 'alice',
            port: 22,
            aliases: ['disabled-box'],
            enabled: false,
          },
        ],
      }),
      'utf8'
    );

    const invokedHosts = [];
    const server = createCrossThreadsServer({
      dataDir,
      localOnly: false,
      indexOptions: {
        agyAppDir,
        agyConfigDir,
        codexDir,
        sshConfigPath,
        homeDir: tmpRoot,
        syncRemoteHost: async (h) => {
          invokedHosts.push(`sync:${h.sshAlias}`);
          return { ok: true, data: { projects: [], threads: [] } };
        },
        readRemoteThread: async (h) => {
          invokedHosts.push(`read:${h.sshAlias}`);
          throw new Error('should not be called for disabled/available host');
        },
        readRemoteLinkedFile: async (h) => {
          invokedHosts.push(`file:${h.sshAlias}`);
          throw new Error('should not be called for disabled/available host');
        },
        searchRemoteHost: async (h) => {
          invokedHosts.push(`search:${h.sshAlias}`);
          throw new Error('SSH timeout (20s)');
        },
        deployRemoteHost: async (h) => {
          invokedHosts.push(`deploy:${h.sshAlias}`);
          return { ok: true, version: '0.5.5' };
        },
        uninstallRemoteHost: async (h) => {
          invokedHosts.push(`uninstall:${h.sshAlias}`);
          return { ok: true, removed: ['plugin'] };
        },
      },
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'sec-test', version: '1.0.0' }, {});
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // 1. Disabled and merely-discovered (available) hosts MUST be rejected by ALL targeted remote operations
      for (const blockedHost of ['disabled-box', 'unapproved-box']) {
        const lt = await client.callTool({ name: 'list_threads', arguments: { host: blockedHost } });
        assert.equal(lt.isError, true, `list_threads must reject ${blockedHost}`);

        const st = await client.callTool({ name: 'search_threads', arguments: { query: 'test', host: blockedHost } });
        assert.equal(st.isError, true, `search_threads must reject ${blockedHost}`);

        const rt = await client.callTool({ name: 'read_thread', arguments: { host: blockedHost, source: 'agy', id: 'abc' } });
        assert.equal(rt.isError, true, `read_thread must reject ${blockedHost}`);

        const rf = await client.callTool({ name: 'read_linked_file', arguments: { host: blockedHost, target: '/home/ops/a.txt' } });
        assert.equal(rf.isError, true, `read_linked_file must reject ${blockedHost}`);

        await assert.rejects(
          () => client.readResource({ uri: `thread-file://${encodeURIComponent(blockedHost)}/${encodeURIComponent('/home/ops/a.txt')}` }),
          /禁用|尚未接入/
        );

        const ex = await client.callTool({ name: 'export_thread', arguments: { host: blockedHost, source: 'agy', id: 'abc', format: 'markdown' } });
        assert.equal(ex.isError, true, `export_thread must reject ${blockedHost}`);

        const sy = await client.callTool({ name: 'manage_remote_hosts', arguments: { action: 'sync', host: blockedHost } });
        assert.equal(sy.isError, true, `manage_remote_hosts(sync) must reject ${blockedHost}`);
      }
      assert.deepEqual(invokedHosts, [], 'No SSH operation may execute against disabled or unapproved hosts');

      // Verify unapproved-box was NOT silently promoted into remote-hosts.json
      const storedReg = JSON.parse(fs.readFileSync(path.join(dataDir, 'remote-hosts.json'), 'utf8'));
      assert.ok(!storedReg.hosts.some((h) => h.sshAlias === 'unapproved-box'), 'Unapproved host must never be auto-enabled');

      // 2. app_manage_hosts requires explicit confirmed=true for deploy/uninstall/remove AND requires enabled host
      const unconfirmedDeploy = await client.callTool({
        name: 'app_manage_hosts',
        arguments: { action: 'deploy', hostId: 'alice@198.51.100.11:22' },
      });
      assert.equal(unconfirmedDeploy.isError, true);

      const unconfirmedUninstall = await client.callTool({
        name: 'app_manage_hosts',
        arguments: { action: 'uninstall', hostId: 'alice@198.51.100.11:22' },
      });
      assert.equal(unconfirmedUninstall.isError, true);

      const disabledConfirmedDeploy = await client.callTool({
        name: 'app_manage_hosts',
        arguments: { action: 'deploy', hostId: 'alice@198.51.100.12:22', confirmed: true },
      });
      assert.equal(disabledConfirmedDeploy.isError, true);

      const okDeploy = await client.callTool({
        name: 'app_manage_hosts',
        arguments: { action: 'deploy', hostId: 'alice@198.51.100.11:22', confirmed: true },
      });
      assert.ok(!okDeploy.isError);
      assert.ok(invokedHosts.includes('deploy:enabled-box'));

      // 3. search_threads(host="all") MUST surface failed SSH host instead of swallowing into "未找到"
      const searchRes = await client.callTool({
        name: 'search_threads',
        arguments: { query: 'nonexistent-needle', host: 'all' },
      });
      assert.ok(!searchRes.isError);
      assert.equal(searchRes.structuredContent.searchScope.failedHosts.length, 1);
      assert.equal(searchRes.structuredContent.searchScope.failedHosts[0].hostLabel, 'enabled-box');
      assert.match(searchRes.content[0].text, /远端主机搜索失败/);
      assert.match(searchRes.content[0].text, /enabled-box/);
      assert.match(searchRes.content[0].text, /SSH timeout/);
      assert.doesNotMatch(searchRes.content[0].text, /未找到包含「nonexistent-needle」的本地或远端对话/);

      // 4. read_thread enforces maxChars=1000 across BOTH content and structuredContent.turns (and omits duplicate formattedCitation)
      const readRes = await client.callTool({
        name: 'read_thread',
        arguments: { source: 'agy', id: 'agy-big', maxChars: 1000 },
      });
      assert.ok(!readRes.isError);
      assert.ok(readRes.content[0].text.length <= 1000, `content exceeded maxChars: ${readRes.content[0].text.length}`);
      assert.equal(readRes.structuredContent.truncated, true);
      assert.equal(readRes.structuredContent.turns.length, 1);
      assert.ok(readRes.structuredContent.turns[0].text.length <= 1000, `structuredContent.turns exceeded maxChars: ${readRes.structuredContent.turns[0].text.length}`);
      assert.equal(readRes.structuredContent.turns[0].originalCharLength, 50017);
      assert.equal(readRes.structuredContent.nextTurnIndex, 1);
      assert.equal(readRes.structuredContent.formattedCitation, undefined);

      // UI app_read_thread still returns full untruncated turns for human viewing
      const uiReadRes = await client.callTool({
        name: 'app_read_thread',
        arguments: { source: 'agy', id: 'agy-big', maxChars: 1000 },
      });
      assert.equal(uiReadRes.structuredContent.turns[0].text.length, 50017);

      // 5. app_save_prefs rejects sensitive allowlist dirs (like ~/.ssh or homeDir)
      const badPref = await client.callTool({
        name: 'app_save_prefs',
        arguments: { allowedReadDirs: { local: [path.join(tmpRoot, '.ssh')] } },
      });
      assert.equal(badPref.isError, true);

      // 6. manage_remote_hosts(action=list) strips proxyCommand from model-visible output
      const hostList = await client.callTool({
        name: 'manage_remote_hosts',
        arguments: { action: 'list' },
      });
      assert.ok(!hostList.isError);
      for (const h of [...(hostList.structuredContent.managed || []), ...(hostList.structuredContent.available || [])]) {
        assert.equal('proxyCommand' in h, false, 'proxyCommand must not be exposed to model');
      }
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
