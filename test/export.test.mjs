import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import {
  assertSafeExportDir,
  assertSafeExportPath,
  exportThreadDocument,
  findPdfBrowserBinary,
  formatThreadHtml,
  formatThreadMarkdown,
  resolveExportOutputPath,
  sanitizeExportFilename,
} from '../src/exporter.mjs';
import { createCrossThreadsServer } from '../src/server.mjs';
import { buildWindowsOpenSpec, openLocalTarget } from '../src/fileReader.mjs';
import { ensureSqliteReady } from '../src/sqliteCompat.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const sampleThread = {
  uid: 'agy:conv-export-1',
  source: 'agy',
  id: 'conv-export-1',
  title: '收敛性分析: <script>alert(1)</script> / 方案 A',
  projectName: 'Demo Solver',
  projectPath: '/home/alice/projects/demo-solver',
  updatedAt: Date.UTC(2026, 11, 4, 8, 30, 0),
};

const sampleTurns = [
  {
    index: 0,
    role: 'user',
    timestamp: Date.UTC(2026, 11, 4, 8, 10, 0),
    text: '请推导 $E = mc^2$ 并分析 [report.md](file:///home/alice/projects/demo-solver/report.md)。',
  },
  {
    index: 1,
    role: 'assistant',
    phase: 'commentary',
    timestamp: Date.UTC(2026, 11, 4, 8, 11, 0),
    text: '正在读取 report.md 并核对公式。',
    toolsUsed: [{ name: 'read_file', count: 2 }],
  },
  {
    index: 2,
    role: 'assistant',
    phase: 'final',
    timestamp: Date.UTC(2026, 11, 4, 8, 12, 0),
    text: [
      '### 推导结论',
      '',
      '$$',
      '\\frac{dx}{dt} = -\\lambda x',
      '$$',
      '',
      '```python',
      ...Array.from({ length: 22 }, (_, i) => `print("line ${i + 1}")`),
      '```',
      '',
      '参考链接：https://example.com/paper',
    ].join('\n'),
    toolsUsed: [{ name: 'run_command', count: 1 }],
  },
];

test('sanitizeExportFilename and assertSafeExportPath block unsafe targets and deduplicate collisions', () => {
  assert.equal(sanitizeExportFilename('a/b:c*?"<>|d'), 'a-b-c-d');
  assert.equal(sanitizeExportFilename('CON'), 'CON-export');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-threads-export-path-'));
  try {
    assert.throws(
      () => assertSafeExportPath(path.join(tmpRoot, '.ssh', 'evil.md'), { ext: '.md' }),
      /敏感目录/
    );
    assert.throws(
      () => assertSafeExportPath(path.join(tmpRoot, '.env.md'), { ext: '.md' }),
      /敏感文件名/
    );
    assert.throws(
      () => assertSafeExportPath(path.join(tmpRoot, 'notes.exe'), { ext: '.md' }),
      /扩展名必须为 \.md/
    );
    // Block AI instruction files and agent config dirs (.codex/.gemini/.claude/AGENTS.md/GEMINI.md/SKILL.md)
    assert.throws(
      () => assertSafeExportPath(path.join(tmpRoot, '.codex', 'notes.md'), { ext: '.md' }),
      /敏感目录/
    );
    assert.throws(
      () => assertSafeExportPath(path.join(tmpRoot, '.gemini', 'antigravity', 'brain', 'x', 'task.md'), { ext: '.md' }),
      /敏感目录/
    );
    assert.throws(
      () => assertSafeExportPath(path.join(tmpRoot, 'AGENTS.md'), { ext: '.md' }),
      /敏感文件名/
    );
    assert.throws(
      () => assertSafeExportPath(path.join(tmpRoot, 'GEMINI.md'), { ext: '.md' }),
      /敏感文件名/
    );
    assert.throws(
      () => assertSafeExportPath(path.join(tmpRoot, 'SKILL.md'), { ext: '.md' }),
      /敏感文件名/
    );
    // confineToDir blocks escaping the configured export directory
    const confinedDir = path.join(tmpRoot, 'exports');
    fs.mkdirSync(confinedDir, { recursive: true });
    assert.throws(
      () => assertSafeExportPath(path.join(tmpRoot, 'escape.md'), { ext: '.md' }, { confineToDir: confinedDir }),
      /导出目录/
    );

    const safeDir = assertSafeExportDir('~/my-exports', { homeDir: tmpRoot });
    assert.equal(safeDir, path.join(tmpRoot, 'my-exports'));
    assert.throws(
      () => assertSafeExportDir(path.join(tmpRoot, '.ssh'), { homeDir: tmpRoot }),
      /敏感目录/
    );
    const dummyFile = path.join(tmpRoot, 'not-a-dir.txt');
    fs.writeFileSync(dummyFile, 'x', 'utf8');
    assert.throws(
      () => assertSafeExportDir(dummyFile, { homeDir: tmpRoot }),
      /不是文件夹/
    );

    const tildeOut = resolveExportOutputPath({
      format: 'html',
      thread: sampleThread,
      outputPath: '~/custom-exports/note.html',
      homeDir: tmpRoot,
    });
    assert.equal(tildeOut.outputPath, path.join(tmpRoot, 'custom-exports', 'note.html'));

    const first = resolveExportOutputPath({
      format: 'markdown',
      thread: sampleThread,
      exportDir: tmpRoot,
    });
    fs.writeFileSync(first.outputPath, 'v1', 'utf8');

    const second = resolveExportOutputPath({
      format: 'markdown',
      thread: sampleThread,
      exportDir: tmpRoot,
    });
    assert.notEqual(second.outputPath, first.outputPath);
    assert.match(second.filename, /-2\.md$/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('formatThreadMarkdown and formatThreadHtml produce clean, XSS-safe, offline KaTeX documents', () => {
  const md = formatThreadMarkdown(sampleThread, sampleTurns, {
    includeCommentary: true,
    totalTurns: 3,
  });
  assert.match(md, /^# 收敛性分析:/);
  assert.match(md, /## #1 用户/);
  assert.match(md, /## #2 Antigravity \(过程说明\)/);
  assert.match(md, /> 调用工具: read_file×2/);
  assert.match(md, /\\frac\{dx\}\{dt\} = -\\lambda x/);
  assert.match(md, /## 附带链接索引/);
  assert.match(md, /https:\/\/example\.com\/paper/);

  const html = formatThreadHtml(sampleThread, sampleTurns, {
    includeCommentary: true,
    totalTurns: 3,
    searchRoots: [rootDir],
  });
  assert.match(html, /^<!doctype html>/i);
  assert.match(html, /Content-Security-Policy/);
  assert.match(html, /script-src 'none'/);
  assert.ok(!html.includes('<script>alert(1)</script>'), 'Raw <script> in title must be escaped');
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /class="katex"/, 'Offline KaTeX math must be rendered');
  assert.match(html, /class="katex-display"/, 'Display math must be rendered');
  assert.ok(!html.includes('<details class="md-pre-wrap md-pre-collapsible"'), 'Long code blocks must expand in static export');
  assert.ok(!html.includes('<button type="button" class="md-link-pill'), 'Static HTML export should render non-interactive spans instead of buttons');
  assert.match(html, /<span class="md-link-pill md-file-pill"/);
  assert.match(html, /print\(&quot;line 22&quot;\)/);
  assert.match(html, /@media print/);
});

test('buildWindowsOpenSpec keeps Explorer visible and quotes /select target verbatim', () => {
  const revealFile = buildWindowsOpenSpec('reveal', 'C:\\Users\\demo\\a, b\\report.pdf', false);
  assert.equal(revealFile.command, 'explorer.exe');
  assert.deepEqual(revealFile.args, ['/select,"C:\\Users\\demo\\a, b\\report.pdf"']);
  assert.equal(revealFile.options.windowsHide, false);
  assert.equal(revealFile.options.windowsVerbatimArguments, true);

  const revealDir = buildWindowsOpenSpec('reveal', 'C:\\Users\\demo\\cross-threads-exports', true);
  assert.deepEqual(revealDir.args, ['"C:\\Users\\demo\\cross-threads-exports"']);
  assert.equal(revealDir.options.windowsHide, false);

  const openFile = buildWindowsOpenSpec('open', 'C:\\Users\\demo\\report.pdf', false);
  assert.equal(openFile.options.windowsHide, false);
});

test('openLocalTarget blocks untrusted .html files unless explicitly permitted', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-threads-open-html-'));
  try {
    const htmlFile = path.join(tmpRoot, 'untrusted.html');
    fs.writeFileSync(htmlFile, '<html><body>hi</body></html>', 'utf8');
    assert.throws(
      () => openLocalTarget({ mode: 'open', target: htmlFile }),
      /不支持直接调用系统程序打开 \.html/
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('exportThreadDocument writes Markdown, standalone HTML, and valid PDF (with real headless browser when available)', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-threads-export-doc-'));
  try {
    const mdRes = await exportThreadDocument({
      thread: sampleThread,
      turns: sampleTurns,
      format: 'markdown',
      exportDir: tmpRoot,
      includeCommentary: true,
    });
    assert.equal(mdRes.ok, true);
    assert.equal(mdRes.format, 'markdown');
    assert.ok(fs.existsSync(mdRes.path));
    assert.match(fs.readFileSync(mdRes.path, 'utf8'), /推导结论/);

    const htmlRes = await exportThreadDocument({
      thread: sampleThread,
      turns: sampleTurns,
      format: 'html',
      exportDir: tmpRoot,
      searchRoots: [rootDir],
      includeCommentary: true,
    });
    assert.equal(htmlRes.ok, true);
    assert.equal(htmlRes.format, 'html');
    const htmlDisk = fs.readFileSync(htmlRes.path, 'utf8');
    assert.match(htmlDisk, /class="katex"/);
    assert.match(htmlDisk, /data:font\/woff2;base64,/, 'Standalone HTML should inline offline WOFF2 KaTeX fonts from dist/app.html');

    // PDF export via custom renderer hook (always verified on every environment)
    const mockPdfRes = await exportThreadDocument({
      thread: sampleThread,
      turns: sampleTurns,
      format: 'pdf',
      outputPath: path.join(tmpRoot, 'mock-out.pdf'),
      searchRoots: [rootDir],
      pdfRenderer: async (htmlContent, pdfPath) => {
        assert.match(htmlContent, /class="katex"/);
        fs.writeFileSync(pdfPath, '%PDF-1.4\n' + '0'.repeat(160) + '\n%%EOF\n', 'ascii');
        return 'mock-pdf';
      },
    });
    assert.equal(mockPdfRes.ok, true);
    assert.equal(mockPdfRes.engine, 'mock-pdf');
    assert.ok(fs.readFileSync(mockPdfRes.path).subarray(0, 5).toString('ascii') === '%PDF-');

    // Real headless browser PDF rendering when Chrome/Edge/Chromium is installed
    const browserBin = findPdfBrowserBinary();
    if (browserBin) {
      const realPdfRes = await exportThreadDocument({
        thread: sampleThread,
        turns: sampleTurns,
        format: 'pdf',
        outputPath: path.join(tmpRoot, 'real-out.pdf'),
        searchRoots: [rootDir],
        browserBin,
      });
      assert.equal(realPdfRes.ok, true);
      assert.equal(realPdfRes.format, 'pdf');
      const buf = fs.readFileSync(realPdfRes.path);
      assert.equal(buf.subarray(0, 5).toString('ascii'), '%PDF-');
      assert.ok(buf.length > 5000, `Expected real rendered PDF > 5KB, got ${buf.length}`);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('in-memory MCP export_thread and app_export_thread export selected turns cleanly', async () => {
  await ensureSqliteReady();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-threads-mcp-export-'));
  try {
    const agyAppDir = path.join(tmpRoot, 'agy_app');
    const agyConfigDir = path.join(tmpRoot, 'agy_cfg');
    const codexDir = path.join(tmpRoot, 'codex');
    const exportDir = path.join(tmpRoot, 'exports');
    const dataDir = path.join(tmpRoot, 'data');

    fs.mkdirSync(path.join(agyAppDir, 'brain', 'agy-exp', '.system_generated', 'logs'), { recursive: true });
    fs.mkdirSync(agyConfigDir, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });

    fs.writeFileSync(
      path.join(agyAppDir, 'brain', 'agy-exp', '.system_generated', 'logs', 'transcript_full.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', created_at: '2026-12-04T09:00:00Z', content: '<USER_REQUEST>测试导出提问</USER_REQUEST>' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-04T09:00:05Z', tool_calls: [{ name: 'read_file' }], content: '中间过程说明' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-04T09:00:10Z', content: '最终结论：$a^2 + b^2 = c^2$' }),
      ].join('\n'),
      'utf8'
    );

    const customExportDir = path.join(tmpRoot, 'custom-dir');
    const pickedExportDir = path.join(tmpRoot, 'picked-dir');

    const server = createCrossThreadsServer({
      dataDir,
      localOnly: false,
      indexOptions: {
        agyAppDir,
        agyConfigDir,
        codexDir,
        homeDir: tmpRoot,
        exportDir,
        pickExportDir: async () => ({ ok: true, cancelled: false, path: pickedExportDir }),
        pdfRenderer: async (_html, pdfPath) => {
          fs.writeFileSync(pdfPath, '%PDF-1.4\n' + '1'.repeat(160) + '\n%%EOF\n', 'ascii');
          return 'test-pdf';
        },
      },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'export-test-client', version: '1.0.0' }, {});
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const mdCall = await client.callTool({
        name: 'export_thread',
        arguments: { source: 'agy', id: 'agy-exp', format: 'markdown', turnIndices: [2] },
      });
      assert.ok(!mdCall.isError);
      assert.equal(mdCall.structuredContent.format, 'markdown');
      assert.equal(mdCall.structuredContent.turnCount, 1);
      const mdText = fs.readFileSync(mdCall.structuredContent.path, 'utf8');
      assert.match(mdText, /最终结论：\$a\^2 \+ b\^2 = c\^2\$/);
      assert.ok(!mdText.includes('测试导出提问'), 'Subset export must include only selected turnIndices');

      const htmlCall = await client.callTool({
        name: 'app_export_thread',
        arguments: { source: 'agy', id: 'agy-exp', format: 'html', includeCommentary: true },
      });
      assert.ok(!htmlCall.isError);
      assert.equal(htmlCall.structuredContent.format, 'html');
      assert.equal(htmlCall.structuredContent.turnCount, 3);
      const htmlText = fs.readFileSync(htmlCall.structuredContent.path, 'utf8');
      assert.match(htmlText, /中间过程说明/);
      assert.match(htmlText, /class="katex"/);

      const pdfCall = await client.callTool({
        name: 'export_thread',
        arguments: { source: 'agy', id: 'agy-exp', format: 'pdf' },
      });
      assert.ok(!pdfCall.isError);
      assert.equal(pdfCall.structuredContent.format, 'pdf');
      assert.equal(pdfCall.structuredContent.engine, 'test-pdf');
      assert.ok(fs.existsSync(pdfCall.structuredContent.path));

      // Persisted custom exportDir via app_save_prefs redirects subsequent exports
      const saveRes = await client.callTool({
        name: 'app_save_prefs',
        arguments: { exportDir: customExportDir },
      });
      assert.ok(!saveRes.isError);
      assert.equal(saveRes.structuredContent.exportDir, customExportDir);

      const panelRes = await client.callTool({ name: 'open_threads_panel', arguments: {} });
      assert.equal(panelRes.structuredContent.exportDir, customExportDir);
      assert.ok(panelRes.structuredContent.defaultExportDir);

      const customExport = await client.callTool({
        name: 'app_export_thread',
        arguments: { source: 'agy', id: 'agy-exp', format: 'markdown' },
      });
      assert.ok(!customExport.isError);
      assert.equal(path.dirname(customExport.structuredContent.path), customExportDir);

      // Native directory picker tool validates and persists selected directory
      const pickRes = await client.callTool({
        name: 'app_pick_export_dir',
        arguments: { save: true },
      });
      assert.ok(!pickRes.isError);
      assert.equal(pickRes.structuredContent.ok, true);
      assert.equal(pickRes.structuredContent.path, pickedExportDir);

      const pickedExport = await client.callTool({
        name: 'app_export_thread',
        arguments: { source: 'agy', id: 'agy-exp', format: 'markdown' },
      });
      assert.ok(!pickedExport.isError);
      assert.equal(path.dirname(pickedExport.structuredContent.path), pickedExportDir);

      // Clearing exportDir resets to default exportDir
      const resetRes = await client.callTool({
        name: 'app_save_prefs',
        arguments: { exportDir: '' },
      });
      assert.equal(resetRes.structuredContent.exportDir, '');
      const defaultExport = await client.callTool({
        name: 'app_export_thread',
        arguments: { source: 'agy', id: 'agy-exp', format: 'markdown' },
      });
      assert.equal(path.dirname(defaultExport.structuredContent.path), exportDir);

      // Security boundary: model-visible export_thread confines outputPath inside exportDir and never overwrites
      const escapedModelExport = await client.callTool({
        name: 'export_thread',
        arguments: {
          source: 'agy',
          id: 'agy-exp',
          format: 'markdown',
          outputPath: path.join(tmpRoot, 'outside-model.md'),
        },
      });
      assert.equal(escapedModelExport.isError, true);

      const relModelExport1 = await client.callTool({
        name: 'export_thread',
        arguments: {
          source: 'agy',
          id: 'agy-exp',
          format: 'markdown',
          outputPath: 'nested/model-note.md',
        },
      });
      assert.ok(!relModelExport1.isError);
      assert.equal(relModelExport1.structuredContent.path, path.join(exportDir, 'nested', 'model-note.md'));

      // Re-exporting to the same path via model export_thread must NOT overwrite (creates -2 suffix)
      fs.writeFileSync(relModelExport1.structuredContent.path, 'SENTINEL_ORIGINAL', 'utf8');
      const relModelExport2 = await client.callTool({
        name: 'export_thread',
        arguments: {
          source: 'agy',
          id: 'agy-exp',
          format: 'markdown',
          outputPath: 'nested/model-note.md',
        },
      });
      assert.ok(!relModelExport2.isError);
      assert.notEqual(relModelExport2.structuredContent.path, relModelExport1.structuredContent.path);
      assert.equal(fs.readFileSync(relModelExport1.structuredContent.path, 'utf8'), 'SENTINEL_ORIGINAL');
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
