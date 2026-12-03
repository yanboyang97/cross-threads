import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { deployCodexConfig } from '../scripts/deploy.mjs';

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
