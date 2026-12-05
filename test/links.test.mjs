import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  assertSafeReadablePath,
  formatLinkedFileForAgent,
  openLocalTarget,
  readLocalLinkedFile,
  resolveTargetFilePath,
} from '../src/fileReader.mjs';
import {
  classifyLinkTarget,
  extractThreadLinks,
  formatThreadLinksSection,
} from '../src/links.mjs';
import { pathKey } from '../src/paths.mjs';
import { renderMarkdown } from '../src/ui/markdown.js';

test('classifyLinkTarget handles AGY file:///, Codex angle-bracketed paths, POSIX :line, conversation://, and web URLs', () => {
  const winFile = classifyLinkTarget('file:///D:/projects/Demo%20App/src/app.js#L25-L48');
  assert.equal(winFile.kind, 'file');
  assert.equal(winFile.path, 'D:\\projects\\Demo App\\src\\app.js');
  assert.equal(winFile.startLine, 25);
  assert.equal(winFile.endLine, 48);
  assert.equal(winFile.fileUri, 'file:///D:/projects/Demo%20App/src/app.js');

  const angleWin = classifyLinkTarget('<E:/work/My Project/summary_report.pdf>');
  assert.equal(angleWin.kind, 'file');
  assert.equal(angleWin.path, 'E:\\work\\My Project\\summary_report.pdf');
  assert.equal(angleWin.ext, '.pdf');

  const posixLine = classifyLinkTarget('/home/alice/demo-project/notes/analysis.md:16');
  assert.equal(posixLine.kind, 'file');
  assert.equal(posixLine.path, '/home/alice/demo-project/notes/analysis.md');
  assert.equal(posixLine.startLine, 16);
  assert.equal(posixLine.endLine, 16);

  const relFile = classifyLinkTarget('./docs/design.md#L10', { projectPath: '/home/alice/demo-project' });
  assert.equal(relFile.kind, 'file');
  assert.equal(relFile.path, '/home/alice/demo-project/docs/design.md');
  assert.equal(relFile.startLine, 10);

  const conv = classifyLinkTarget('conversation://abc-123-def');
  assert.equal(conv.kind, 'thread');
  assert.equal(conv.source, 'agy');
  assert.equal(conv.threadId, 'abc-123-def');

  const web = classifyLinkTarget('https://example.org/docs/spec_(v2).pdf');
  assert.equal(web.kind, 'web');
  assert.equal(web.url, 'https://example.org/docs/spec_(v2).pdf');

  // Dangerous schemes must be rejected
  assert.equal(classifyLinkTarget('javascript:alert(1)'), null);
  assert.equal(classifyLinkTarget('data:text/html,<script>alert(1)</script>'), null);
});

test('extractThreadLinks & formatThreadLinksSection capture all link types while ignoring fenced code blocks', () => {
  const turns = [
    {
      index: 0,
      role: 'user',
      text: [
        '# Files mentioned by the user:',
        '## SPEC.md: /home/alice/proj/SPEC.md',
        '参考 https://example.org/paper.pdf。',
      ].join('\n'),
    },
    {
      index: 1,
      role: 'assistant',
      text: [
        '已更新 [摘要报告](<E:/work/Demo Dir/report.pdf>) 与 [逐行复算](/home/alice/proj/note.md:12)。',
        '另见 [前序讨论](conversation://agy-prev-01) 与 [官网](https://example.com/guide)。',
        '```md',
        '[code-fake](/home/alice/should-ignore.txt)',
        '```',
        '::created-thread{threadId="codex-child-99"}',
      ].join('\n'),
    },
  ];

  const meta = {
    source: 'codex',
    id: 'codex-root',
    uid: 'ssh:alice@198.51.100.10:22:codex:codex-root',
    hostId: 'alice@198.51.100.10:22',
    hostLabel: 'gpu-box',
    projectPath: '/home/alice/proj',
  };

  const links = extractThreadLinks(turns, meta);
  assert.equal(links.files.length, 3);
  assert.ok(links.files.some((f) => f.path === '/home/alice/proj/SPEC.md'));
  assert.ok(links.files.some((f) => f.path === 'E:\\work\\Demo Dir\\report.pdf'));
  assert.ok(links.files.some((f) => f.path === '/home/alice/proj/note.md' && f.startLine === 12));
  assert.ok(!links.files.some((f) => f.path.includes('should-ignore')));

  assert.equal(links.threads.length, 2);
  assert.ok(links.threads.some((t) => t.source === 'agy' && t.threadId === 'agy-prev-01'));
  assert.ok(links.threads.some((t) => t.source === 'codex' && t.threadId === 'codex-child-99'));

  assert.equal(links.urls.length, 2);
  assert.ok(links.urls.some((u) => u.url === 'https://example.org/paper.pdf'));
  assert.ok(links.urls.some((u) => u.url === 'https://example.com/guide'));

  const section = formatThreadLinksSection(links, meta);
  assert.match(section, /read_linked_file\(host="gpu-box"/);
  assert.match(section, /read_thread\(host="gpu-box", source="codex", id="codex-child-99"\)/);
});

test('renderMarkdown emits clickable buttons/cards for files, threads, bare URLs, and stays XSS-safe', () => {
  const md = [
    '## SPEC.md: /home/alice/proj/SPEC.md',
    '',
    '见 [阶段总结](<E:/work/Demo Project/summary.pdf>)、[节点复算](/home/alice/proj/note.md:5) 与 [前序对话](conversation://conv-42)。',
    '外部资料：https://example.org/ref_(1) 。',
    '危险注入：[x](javascript:alert(1)) <img src=x onerror=alert(1)>',
    '',
    '::created-thread{threadId="child-77"}',
  ].join('\n');

  const html = renderMarkdown(md, {
    resolveThreadTitle: (src, id) => (id === 'child-77' ? '后续验证对话' : ''),
  });

  assert.match(html, /<button[^>]+data-link-kind="file"[^>]+data-link-path="E:\\work\\Demo Project\\summary\.pdf"/);
  assert.match(html, /data-link-line="5"/);
  assert.match(html, /<button[^>]+data-link-kind="thread"[^>]+data-thread-id="conv-42"/);
  assert.match(html, /class="md-thread-card"[^>]+data-thread-id="child-77"/);
  assert.match(html, /后续验证对话/);
  assert.match(html, /<a class="md-link" href="https:\/\/example\.org\/ref_\(1\)"/);
  assert.ok(!html.includes('javascript:alert'));
  assert.ok(!html.includes('<img src=x'));
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test('readLocalLinkedFile reads text with line anchors, directories, PNG images, and blocks secret/credential files', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-threads-files-'));
  try {
    const notePath = path.join(tmpDir, 'notes.md');
    fs.writeFileSync(
      notePath,
      ['# Title', 'Line 2', 'Line 3 see [sub](./sub.txt)', 'Line 4', 'Line 5'].join('\n'),
      'utf8'
    );
    fs.writeFileSync(path.join(tmpDir, 'sub.txt'), 'hello world\nsecond line\n', 'utf8');

    // Minimal valid 1x1 PNG
    const pngPath = path.join(tmpDir, 'dot.png');
    fs.writeFileSync(
      pngPath,
      Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
    );

    const mdRead = readLocalLinkedFile({ target: `${notePath}:3` });
    assert.equal(mdRead.kind, 'markdown');
    assert.equal(mdRead.highlightStartLine, 3);
    assert.equal(mdRead.totalLines, 5);
    assert.equal(mdRead.links.files.length, 1);
    assert.ok(mdRead.links.files[0].path.endsWith('sub.txt'));

    const agentText = formatLinkedFileForAgent(mdRead);
    assert.match(agentText, /3: Line 3 see/);
    assert.match(agentText, /sub\.txt/);

    const dirRead = readLocalLinkedFile({ target: tmpDir });
    assert.equal(dirRead.kind, 'directory');
    assert.ok(dirRead.entries.some((e) => e.name === 'notes.md'));

    const imgRead = readLocalLinkedFile({ target: pngPath });
    assert.equal(imgRead.kind, 'image');
    assert.equal(imgRead.mimeType, 'image/png');
    assert.ok(imgRead.imageDataUrl.startsWith('data:image/png;base64,'));

    // Secret / credential blocking (expanded blocklist)
    assert.throws(() => assertSafeReadablePath('/home/alice/.ssh/id_ed25519'), /安全策略/);
    assert.throws(() => assertSafeReadablePath('/home/alice/.ssh'), /安全策略/);
    assert.throws(() => assertSafeReadablePath('/home/alice/.ssh/config'), /安全策略/);
    assert.throws(() => assertSafeReadablePath('C:\\Users\\alice\\.aws\\credentials'), /安全策略/);
    assert.throws(() => assertSafeReadablePath('/home/alice/.kube/config'), /安全策略/);
    assert.throws(() => assertSafeReadablePath('/home/alice/.codex/auth.json'), /安全策略/);
    assert.throws(() => assertSafeReadablePath('/home/alice/project/.env'), /安全策略/);
    assert.throws(() => assertSafeReadablePath('/home/alice/project/.env.staging'), /安全策略/);
    assert.throws(() => assertSafeReadablePath('/home/alice/cert.pem'), /安全策略/);
    assert.throws(() => assertSafeReadablePath('/home/alice/server.key'), /安全策略/);
    // Public keys & .env.example remain allowed
    assert.doesNotThrow(() => assertSafeReadablePath('/home/alice/.ssh/id_ed25519.pub'));
    assert.doesNotThrow(() => assertSafeReadablePath('/home/alice/project/.env.example'));

    // Realpath symlink/junction escape & per-host allowedRoots enforcement
    const allowedDir = path.join(tmpDir, 'allowed-project');
    const outsideDir = path.join(tmpDir, 'outside-secret-dir');
    fs.mkdirSync(allowedDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(allowedDir, 'ok.txt'), 'inside allowed root\n', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'private.txt'), 'outside content\n', 'utf8');
    fs.writeFileSync(path.join(outsideDir, '.env'), 'API_SECRET=123\n', 'utf8');

    // Allowed read succeeds; direct out-of-root read is blocked
    const insideRead = readLocalLinkedFile({
      target: path.join(allowedDir, 'ok.txt'),
      enforceAllowedRoots: true,
      allowedRoots: [allowedDir],
    });
    assert.match(insideRead.content, /inside allowed root/);
    assert.throws(
      () =>
        readLocalLinkedFile({
          target: path.join(outsideDir, 'private.txt'),
          enforceAllowedRoots: true,
          allowedRoots: [allowedDir],
        }),
      /不在允许范围内/
    );

    // Parent traversal (`..`) out of allowedDir MUST be blocked
    assert.throws(
      () =>
        readLocalLinkedFile({
          target: '../outside-secret-dir/private.txt',
          baseDir: allowedDir,
          enforceAllowedRoots: true,
          allowedRoots: [allowedDir],
        }),
      /不在允许范围内/
    );

    // Deterministic realpath symlink-escape tests (always runs across macOS /var -> /private/var and Windows sandboxes)
    const decoyFile = path.join(allowedDir, 'decoy.md');
    fs.writeFileSync(decoyFile, 'placeholder\n', 'utf8');
    const realDecoyFile = fs.realpathSync(decoyFile);
    const realOutsidePrivate = fs.realpathSync(path.join(outsideDir, 'private.txt'));
    const realOutsideEnv = fs.realpathSync(path.join(outsideDir, '.env'));
    const isDecoyPath = (p) => pathKey(p) === pathKey(decoyFile) || pathKey(p) === pathKey(realDecoyFile);

    assert.throws(
      () =>
        readLocalLinkedFile({
          target: decoyFile,
          enforceAllowedRoots: true,
          allowedRoots: [allowedDir],
          _realpathSync: (p) => (isDecoyPath(p) ? realOutsidePrivate : fs.realpathSync(p)),
        }),
      /不在允许范围内/
    );
    assert.throws(
      () =>
        readLocalLinkedFile({
          target: decoyFile,
          enforceAllowedRoots: false,
          _realpathSync: (p) => (isDecoyPath(p) ? realOutsideEnv : fs.realpathSync(p)),
        }),
      /安全策略/
    );
    const listedWithSimulatedEscape = readLocalLinkedFile({
      target: allowedDir,
      enforceAllowedRoots: true,
      allowedRoots: [allowedDir],
      _realpathSync: (p) => (isDecoyPath(p) ? realOutsidePrivate : fs.realpathSync(p)),
    });
    assert.ok(listedWithSimulatedEscape.entries.some((e) => e.name === 'ok.txt'));
    assert.ok(!listedWithSimulatedEscape.entries.some((e) => e.name === 'decoy.md'));

    // Real OS symlink/junction escape test (runs on Linux, macOS, and Windows when symlink/junction creation is permitted)
    const linkDir = path.join(allowedDir, 'escape-link');
    let createdDirLink = false;
    try {
      fs.symlinkSync(outsideDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
      createdDirLink = true;
    } catch (err) {
      if (err?.code !== 'EPERM') throw err;
    }
    if (createdDirLink) {
      assert.throws(
        () =>
          readLocalLinkedFile({
            target: path.join(linkDir, 'private.txt'),
            enforceAllowedRoots: true,
            allowedRoots: [allowedDir],
          }),
        /不在允许范围内/
      );
      assert.throws(
        () =>
          readLocalLinkedFile({
            target: path.join(linkDir, '.env'),
            enforceAllowedRoots: false,
          }),
        /安全策略/
      );
      const listedAllowed = readLocalLinkedFile({
        target: allowedDir,
        enforceAllowedRoots: true,
        allowedRoots: [allowedDir],
      });
      assert.ok(listedAllowed.entries.some((e) => e.name === 'ok.txt'));
      assert.ok(!listedAllowed.entries.some((e) => e.name === 'escape-link'));
    }

    // Also test direct file symlink to .env whenever OS permissions allow file symlinks
    const fileLinkPath = path.join(allowedDir, 'innocent.md');
    let createdFileLink = false;
    try {
      fs.symlinkSync(path.join(outsideDir, '.env'), fileLinkPath, 'file');
      createdFileLink = true;
    } catch (err) {
      if (err?.code !== 'EPERM') throw err;
    }
    if (createdFileLink) {
      assert.throws(
        () => readLocalLinkedFile({ target: fileLinkPath, enforceAllowedRoots: false }),
        /安全策略/
      );
      assert.throws(
        () =>
          readLocalLinkedFile({
            target: fileLinkPath,
            enforceAllowedRoots: true,
            allowedRoots: [allowedDir],
          }),
        /安全策略/
      );
    }

    // openLocalTarget rejects unsafe schemes and executables
    assert.throws(() => openLocalTarget({ mode: 'url', target: 'file:///C:/Windows/calc.exe' }), /仅允许打开 http\/https/);
    const fakePs1 = path.join(tmpDir, 'run.ps1');
    fs.writeFileSync(fakePs1, 'echo hi', 'utf8');
    assert.throws(() => openLocalTarget({ mode: 'open', target: fakePs1 }), /不支持直接调用系统程序打开/);
    const fakeSvg = path.join(tmpDir, 'xss.svg');
    fs.writeFileSync(fakeSvg, '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8');
    assert.throws(() => openLocalTarget({ mode: 'open', target: fakeSvg }), /不支持直接调用系统程序打开/);
    assert.throws(() => openLocalTarget({ mode: 'open', target: 'relative.txt' }), /需要绝对路径/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('links & fileReader handle PDF #page, markdown #heading, remote ~/, NTFS ADS, 8.3 short names, UTF-16LE BOM, and explicit endLine', () => {
  // 1. PDF #page=N anchor & markdown #heading anchor without breaking C# or file#1.txt
  const pdfLink = classifyLinkTarget('/docs/paper.pdf#page=4');
  assert.equal(pdfLink.kind, 'file');
  assert.equal(pdfLink.path, '/docs/paper.pdf');
  assert.equal(pdfLink.page, 4);

  const mdHeading = classifyLinkTarget('/docs/guide.md#getting-started');
  assert.equal(mdHeading.kind, 'file');
  assert.equal(mdHeading.path, '/docs/guide.md');

  const csharp = classifyLinkTarget('/repo/C#/main.cs:10');
  assert.equal(csharp.kind, 'file');
  assert.equal(csharp.path, '/repo/C#/main.cs');
  assert.equal(csharp.startLine, 10);

  const pdfHtml = renderMarkdown('[paper](/docs/paper.pdf#page=4)');
  assert.match(pdfHtml, /data-link-page="4"/);

  // 2. Remote tilde expansion must stay deferred when expandTilde: false
  const remoteTilde = resolveTargetFilePath('~/notes/todo.md#L5', { expandTilde: false });
  assert.equal(remoteTilde.path, '~/notes/todo.md');
  assert.equal(remoteTilde.startLine, 5);

  // 3. Expanded secret, ADS, 8.3 short name, and UNC pre-check protections
  assert.throws(() => assertSafeReadablePath('C:\\proj\\notes.txt::$DATA'), /备用数据流/);
  assert.throws(() => assertSafeReadablePath('C:\\proj\\notes.txt:secret'), /备用数据流/);
  assert.throws(() => assertSafeReadablePath('C:\\Users\\alice\\SSH~1\\config'), /短路径名/);
  assert.throws(() => assertSafeReadablePath('C:\\proj\\ENV~1'), /短路径名/);
  assert.doesNotThrow(() => assertSafeReadablePath('C:\\Users\\RUNNER~1\\proj\\ok.txt'));
  assert.throws(() => assertSafeReadablePath('/repo/.git/config'), /安全策略/);
  assert.throws(() => assertSafeReadablePath('/repo/.envrc'), /安全策略/);
  assert.throws(() => assertSafeReadablePath('/home/alice/id_ed25519_work'), /安全策略/);
  assert.throws(() => assertSafeReadablePath('/repo/terraform.tfstate'), /安全策略/);
  assert.throws(() => assertSafeReadablePath('/proc/self/environ'), /安全策略/);

  // 4. Lexical UNC & out-of-root pre-check rejects before touching filesystem/SMB
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-threads-reader-reg-'));
  try {
    assert.throws(
      () =>
        readLocalLinkedFile({
          target: '\\\\evil.example.invalid\\share\\leak.txt',
          enforceAllowedRoots: true,
          allowedRoots: [tmpDir],
        }),
      /UNC|不在允许范围内/
    );

    // Nonexistent path outside allowedRoots gets allowlist error (not existence oracle)
    assert.throws(
      () =>
        readLocalLinkedFile({
          target: path.join(path.dirname(tmpDir), 'definitely-not-allowed-nonexistent-999.txt'),
          enforceAllowedRoots: true,
          allowedRoots: [tmpDir],
        }),
      /不在允许范围内/
    );

    // UTF-16LE BOM file (e.g. PowerShell redirection) must decode as text, not binary
    const utf16Path = path.join(tmpDir, 'ps-log.txt');
    const bomUtf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('第一行\r\n第二行\r\n第三行', 'utf16le')]);
    fs.writeFileSync(utf16Path, bomUtf16);
    const read16 = readLocalLinkedFile({ target: utf16Path });
    assert.equal(read16.kind, 'text');
    assert.match(read16.content, /第一行/);
    assert.match(read16.content, /第三行/);

    // Explicit endLine inside budget sets truncated=false and nextStartLine=null
    const multiLine = path.join(tmpDir, 'lines.txt');
    fs.writeFileSync(multiLine, Array.from({ length: 20 }, (_, i) => `row-${i + 1}`).join('\n'), 'utf8');
    const ranged = readLocalLinkedFile({ target: multiLine, startLine: 2, endLine: 4 });
    assert.equal(ranged.truncated, false);
    assert.equal(ranged.nextStartLine, null);
    assert.equal(ranged.startLine, 2);
    assert.equal(ranged.endLine, 4);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
