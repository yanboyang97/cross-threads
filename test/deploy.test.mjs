import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  deployCodexConfig,
  hasTomlTable,
  removeTomlTableBlock,
  uninstallLocal,
  upsertTomlTableBlock,
} from '../scripts/deploy.mjs';
import { REMOTE_INSTALL_PY } from '../src/sshRemote.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const deployScriptPath = path.join(rootDir, 'scripts', 'deploy.mjs');

test('deploy --codex-only installs and verifies dist/server.mjs before writing Codex config.toml', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-threads-deploy-codex-'));
  try {
    const fakeHome = path.join(tmpRoot, 'home');
    const codexDir = path.join(fakeHome, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const configPath = path.join(codexDir, 'config.toml');
    fs.writeFileSync(configPath, 'model = "gpt-5"\n', 'utf8');

    const stdout = execFileSync(process.execPath, [deployScriptPath, '--codex-only'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        CODEX_HOME: codexDir,
      },
      timeout: 20000,
    });
    assert.match(stdout, /Installed and verified MCP server/);
    assert.match(stdout, /Appended \[mcp_servers\.cross_threads\]/);

    const updatedConfig = fs.readFileSync(configPath, 'utf8');
    const cmdMatch = updatedConfig.match(/command = ("(?:[^"\\]|\\.)*")/);
    const argsMatch = updatedConfig.match(/args = \[("(?:[^"\\]|\\.)*")\]/);
    assert.ok(cmdMatch && argsMatch, 'config.toml must contain valid command and args');

    const configuredNode = JSON.parse(cmdMatch[1]);
    const configuredServer = JSON.parse(argsMatch[1]);
    assert.ok(fs.existsSync(configuredServer), `Configured server script must exist on disk: ${configuredServer}`);
    assert.ok(
      fs.existsSync(path.join(path.dirname(configuredServer), 'app.html')),
      'Configured dist/app.html must also be copied alongside dist/server.mjs'
    );

    // Launch the exact command + args written into config.toml with --smoke-test
    const smokeOut = execFileSync(configuredNode, [configuredServer, '--smoke-test', '--local-only'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, CODEX_HOME: codexDir },
      timeout: 15000,
    });
    const smoke = JSON.parse(smokeOut.trim());
    assert.equal(smoke.ok, true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('deployCodexConfig fails without touching config.toml if build artifacts are missing', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-threads-deploy-missing-'));
  try {
    const fakeRepo = path.join(tmpRoot, 'repo');
    const fakeHome = path.join(tmpRoot, 'home');
    const codexDir = path.join(fakeHome, '.codex');
    fs.mkdirSync(fakeRepo, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });
    const configPath = path.join(codexDir, 'config.toml');
    const initialConfig = 'model = "gpt-5"\n';
    fs.writeFileSync(configPath, initialConfig, 'utf8');

    assert.throws(
      () => deployCodexConfig({ rootDir: fakeRepo, homeDir: fakeHome, codexDir }),
      /Missing build artifacts/
    );
    assert.equal(fs.readFileSync(configPath, 'utf8'), initialConfig, 'config.toml must remain untouched on failure');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('uninstallLocal and structural TOML editor preserve indented sibling MCP tables, comments, multiline strings, and subtables safely', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-threads-toml-uninstall-'));
  try {
    const fakeHome = path.join(tmpRoot, 'home');
    const codexDir = path.join(fakeHome, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const configPath = path.join(codexDir, 'config.toml');

    const complexToml = [
      'model = "gpt-5"',
      '# Example commented header: [mcp_servers.cross_threads]',
      '',
      '[notes]',
      'doc = """',
      '[mcp_servers.cross_threads]',
      'not_a_real_table = true',
      '"""',
      '',
      '[mcp_servers.cross_threads]',
      'command = "/usr/bin/node"',
      'args = [',
      '  "/home/alice/.gemini/config/plugins/cross-threads/dist/server.mjs",',
      '  "--local-only"',
      ']',
      'startup_timeout_sec = 30',
      '',
      '[mcp_servers.cross_threads.env]',
      'DEBUG = "1"',
      '',
      '# Keep this sibling MCP server intact even with indented header!',
      '  [mcp_servers.other_server]',
      '  command = "npx"',
      '  args = ["-y", "other-mcp"]',
      '',
      '\t[mcp_servers.third_server]',
      '\tcommand = "uvx"',
      '',
    ].join('\n');

    fs.writeFileSync(configPath, complexToml, 'utf8');

    // 1. Upsert replaces ONLY [mcp_servers.cross_threads], preserving indented siblings & .env subtable
    const upserted = upsertTomlTableBlock(
      complexToml,
      ['mcp_servers', 'cross_threads'],
      '[mcp_servers.cross_threads]\ncommand = "/opt/node"\nargs = ["/opt/server.mjs"]\nstartup_timeout_sec = 30'
    );
    assert.equal(upserted.changed, true);
    assert.match(upserted.content, /command = "\/opt\/node"/);
    assert.match(upserted.content, /\[mcp_servers\.cross_threads\.env\]/);
    assert.match(upserted.content, /  \[mcp_servers\.other_server\]/);
    assert.match(upserted.content, /other-mcp/);
    assert.match(upserted.content, /\t\[mcp_servers\.third_server\]/);
    assert.match(upserted.content, /not_a_real_table = true/);

    // 2. Local uninstall removes [mcp_servers.cross_threads] + its .env subtable, preserving indented sibling tables & multiline strings
    uninstallLocal({ homeDir: fakeHome, codexDir });
    const afterUninstall = fs.readFileSync(configPath, 'utf8');
    assert.equal(hasTomlTable(afterUninstall, ['mcp_servers', 'cross_threads'], { includeSubtables: true }), false);
    assert.equal(hasTomlTable(afterUninstall, ['mcp_servers', 'other_server']), true);
    assert.equal(hasTomlTable(afterUninstall, ['mcp_servers', 'third_server']), true);
    assert.equal(hasTomlTable(afterUninstall, ['notes']), true);
    assert.match(afterUninstall, /# Example commented header: \[mcp_servers\.cross_threads\]/);
    assert.match(afterUninstall, /not_a_real_table = true/);
    assert.match(afterUninstall, /# Keep this sibling MCP server intact even with indented header!/);
    assert.match(afterUninstall, /args = \["-y", "other-mcp"\]/);
    assert.match(afterUninstall, /command = "uvx"/);

    // 3. Quoted header variant `[mcp_servers."cross_threads"]` is also removed cleanly without harming indented siblings
    const quotedToml = [
      '  [mcp_servers."cross_threads"]',
      '  command = "node"',
      '',
      '    [mcp_servers.keep_me]',
      '    command = "python3"',
      '',
    ].join('\n');
    const removedQuoted = removeTomlTableBlock(quotedToml, ['mcp_servers', 'cross_threads'], { includeSubtables: true });
    assert.equal(removedQuoted.changed, true);
    assert.equal(hasTomlTable(removedQuoted.content, ['mcp_servers', 'cross_threads']), false);
    assert.equal(hasTomlTable(removedQuoted.content, ['mcp_servers', 'keep_me']), true);
    assert.match(removedQuoted.content, /command = "python3"/);

    // 4. Corrupt TOML aborts safely without modifying the file
    assert.throws(
      () => removeTomlTableBlock('[mcp_servers.cross_threads]\nargs = ["unclosed\n', ['mcp_servers', 'cross_threads']),
      /Unterminated/
    );

    // 5. Remote Python uninstall path (executed live whenever Python 3 is installed; verified structurally otherwise)
    let pyBin = '';
    for (const cand of ['python3', 'python']) {
      try {
        execFileSync(cand, ['-c', 'import json, os, tempfile'], { stdio: 'ignore', timeout: 2000 });
        pyBin = cand;
        break;
      } catch {}
    }
    if (pyBin) {
      fs.writeFileSync(configPath, complexToml, 'utf8');
      const pyOut = execFileSync(pyBin, ['-c', REMOTE_INSTALL_PY], {
        input: JSON.stringify({ mode: 'uninstall' }),
        encoding: 'utf8',
        env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, CODEX_HOME: codexDir },
        timeout: 10000,
      });
      const res = JSON.parse(pyOut.trim());
      assert.equal(res.ok, true);
      const afterRemoteUninstall = fs.readFileSync(configPath, 'utf8');
      assert.equal(hasTomlTable(afterRemoteUninstall, ['mcp_servers', 'cross_threads'], { includeSubtables: true }), false);
      assert.equal(hasTomlTable(afterRemoteUninstall, ['mcp_servers', 'other_server']), true);
      assert.equal(hasTomlTable(afterRemoteUninstall, ['mcp_servers', 'third_server']), true);
      assert.match(afterRemoteUninstall, /args = \["-y", "other-mcp"\]/);
      assert.match(afterRemoteUninstall, /not_a_real_table = true/);
    } else {
      assert.match(REMOTE_INSTALL_PY, /def remove_toml_table_block/);
      assert.match(REMOTE_INSTALL_PY, /def upsert_toml_table_block/);
      assert.match(REMOTE_INSTALL_PY, /os\.replace\(tmp_path, file_path\)/);
      assert.match(REMOTE_INSTALL_PY, /_tomllib\.loads/);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('deploy TOML safety rejects dotted-key/inline-table conflicts and rejects unknown CLI flags', () => {
  // Dotted-key conflict at top level
  assert.throws(
    () =>
      upsertTomlTableBlock(
        'mcp_servers.cross_threads.command = "node"\n',
        ['mcp_servers', 'cross_threads'],
        '[mcp_servers.cross_threads]\ncommand = "node"\n'
      ),
    /duplicate keys/i
  );

  // Inline-table conflict inside [mcp_servers]
  assert.throws(
    () =>
      upsertTomlTableBlock(
        '[mcp_servers]\ncross_threads = { command = "node" }\n',
        ['mcp_servers', 'cross_threads'],
        '[mcp_servers.cross_threads]\ncommand = "node"\n'
      ),
    /duplicate keys/i
  );

  // Unknown CLI flag must exit non-zero rather than silently deploying --all
  assert.throws(() => {
    execFileSync(process.execPath, [deployScriptPath, '--unknown-flag-xyz'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    });
  });

  // Remote installer runs smoke test before Codex config.toml and passes --no-app-tools
  assert.match(REMOTE_INSTALL_PY, /--no-app-tools/);
  assert.match(REMOTE_INSTALL_PY, /def _detect_conflicting_key_def/);
  assert.ok(
    REMOTE_INSTALL_PY.indexOf('--smoke-test') < REMOTE_INSTALL_PY.lastIndexOf('upsert_toml_table_block('),
    'Remote installer must verify smoke test BEFORE editing ~/.codex/config.toml'
  );
});
