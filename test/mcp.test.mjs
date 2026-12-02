import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(__dirname, '..', 'dist', 'server.mjs');

test('bundled dist/server.mjs exposes v0.4.1 MCP tools, read_linked_file, SSH manager, MCP App entrypoints, and ui:// HTML resource', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-threads-mcp-'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, `--data_dir=${tmpData}`],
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
      'manage_remote_hosts',
      'app_list_threads',
      'app_read_thread',
      'app_read_linked_file',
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
    assert.equal(callRes.structuredContent.version, '0.4.1');
    assert.equal(callRes.structuredContent.localOnly, false);
    assert.ok(Array.isArray(callRes.structuredContent.projects));
    assert.ok(Array.isArray(callRes.structuredContent.threads));
    assert.ok(Array.isArray(callRes.structuredContent.remoteGroups));

    // Verify read_linked_file end-to-end (text file with line anchor + directory + secret block)
    const sampleFile = path.join(tmpData, 'demo.md');
    fs.writeFileSync(sampleFile, 'alpha\nbeta\ngamma\n', 'utf8');
    const fileRes = await client.callTool({
      name: 'read_linked_file',
      arguments: { target: `${sampleFile}#L2-L3` },
    });
    assert.ok(!fileRes.isError, 'read_linked_file should succeed on regular local file');
    assert.match(fileRes.content[0].text, /2: beta/);
    assert.equal(fileRes.structuredContent.highlightStartLine, 2);
    assert.equal(fileRes.structuredContent.highlightEndLine, 3);

    // Verify thread-file:// resource template works
    const resRead = await client.readResource({
      uri: `thread-file://local/${encodeURIComponent(sampleFile)}`,
    });
    assert.match(resRead.contents[0].text, /2: beta/);

    // Verify secret path is rejected via MCP tool
    const blockedRes = await client.callTool({
      name: 'read_linked_file',
      arguments: { target: path.join(tmpData, '.env') },
    });
    assert.equal(blockedRes.isError, true);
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
  assert.equal(smoke.version, '0.4.1');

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
});
