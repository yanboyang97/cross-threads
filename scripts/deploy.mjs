import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const defaultRootDir = path.resolve(__dirname, '..');

function resolveDeployPaths(options = {}) {
  const rootDir = options.rootDir || defaultRootDir;
  const home = options.homeDir || os.homedir();
  const targetPluginDir = options.targetPluginDir || path.join(home, '.gemini', 'config', 'plugins', 'cross-threads');
  const codexDir = options.codexDir || process.env.CODEX_HOME || path.join(home, '.codex');
  const codexConfigPath = path.join(codexDir, 'config.toml');
  const codexSkillDir = path.join(codexDir, 'skills', 'cross-threads');
  return { rootDir, home, targetPluginDir, codexDir, codexConfigPath, codexSkillDir };
}

function copyRecursive(src, dst) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const ent of fs.readdirSync(src)) {
      copyRecursive(path.join(src, ent), path.join(dst, ent));
    }
  } else {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}

export function installServerArtifacts(options = {}) {
  const { rootDir, targetPluginDir } = resolveDeployPaths(options);
  const srcServer = path.join(rootDir, 'dist', 'server.mjs');
  const srcHtml = path.join(rootDir, 'dist', 'app.html');
  if (!fs.existsSync(srcServer) || !fs.existsSync(srcHtml)) {
    throw new Error('Missing build artifacts in dist/. Run "npm run build" first.');
  }

  const targetDistDir = path.join(targetPluginDir, 'dist');
  copyRecursive(path.join(rootDir, 'dist'), targetDistDir);

  const serverScript = path.join(targetDistDir, 'server.mjs');
  const appHtml = path.join(targetDistDir, 'app.html');
  if (!fs.existsSync(serverScript) || fs.statSync(serverScript).size === 0) {
    throw new Error(`Failed to install MCP server script at: ${serverScript}`);
  }
  if (!fs.existsSync(appHtml) || fs.statSync(appHtml).size === 0) {
    throw new Error(`Failed to install MCP app bundle at: ${appHtml}`);
  }

  if (options.verify !== false) {
    const smokeEnv = options.homeDir
      ? {
          ...process.env,
          HOME: options.homeDir,
          USERPROFILE: options.homeDir,
          CODEX_HOME: options.codexDir || path.join(options.homeDir, '.codex'),
        }
      : process.env;
    const out = execFileSync(process.execPath, [serverScript, '--smoke-test', '--local-only'], {
      encoding: 'utf8',
      timeout: 15000,
      env: smokeEnv,
    });
    const lastLine = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .pop();
    let parsed;
    try {
      parsed = lastLine ? JSON.parse(lastLine) : null;
    } catch {
      parsed = null;
    }
    if (!parsed?.ok) {
      throw new Error(`Installed MCP server smoke test failed: ${out.trim() || 'empty output'}`);
    }
  }

  return { serverScript, appHtml, targetDistDir };
}

export function deployAgyPlugin(options = {}) {
  const { rootDir, targetPluginDir } = resolveDeployPaths(options);
  installServerArtifacts({ ...options, rootDir, targetPluginDir });

  fs.mkdirSync(targetPluginDir, { recursive: true });
  copyRecursive(path.join(rootDir, 'plugin'), targetPluginDir);

  // Stamp the active Node executable path into the local deployed mcp_config.json
  // so GUI hosts work reliably even when nvm/custom PATH is not inherited.
  const deployedMcpCfgPath = path.join(targetPluginDir, 'mcp_config.json');
  const mcpCfg = JSON.parse(fs.readFileSync(deployedMcpCfgPath, 'utf8'));
  if (mcpCfg?.mcpServers?.cross_threads) {
    mcpCfg.mcpServers.cross_threads.command = process.execPath;
  }
  fs.writeFileSync(deployedMcpCfgPath, JSON.stringify(mcpCfg, null, 2) + '\n', 'utf8');

  // Validate JSON manifests
  JSON.parse(fs.readFileSync(path.join(targetPluginDir, 'plugin.json'), 'utf8'));
  JSON.parse(fs.readFileSync(deployedMcpCfgPath, 'utf8'));
  console.log('[OK] Deployed Antigravity plugin to:', targetPluginDir);
}

export function deployCodexConfig(options = {}) {
  const { rootDir, targetPluginDir, codexDir, codexConfigPath, codexSkillDir } = resolveDeployPaths(options);
  if (!fs.existsSync(codexDir)) {
    console.log('[SKIP] Codex directory not found:', codexDir);
    return;
  }

  // 1. Install and verify the MCP server bundle BEFORE writing Codex config
  const { serverScript } = installServerArtifacts({ ...options, rootDir, targetPluginDir });
  console.log('[OK] Installed and verified MCP server at:', serverScript);

  // 2. Install matching read-only skill for Codex Desktop
  fs.mkdirSync(codexSkillDir, { recursive: true });
  fs.copyFileSync(
    path.join(rootDir, 'plugin', 'skills', 'cross-threads', 'SKILL.md'),
    path.join(codexSkillDir, 'SKILL.md')
  );
  console.log('[OK] Installed Codex skill to:', path.join(codexSkillDir, 'SKILL.md'));

  // 3. Register [mcp_servers.cross_threads] in ~/.codex/config.toml (idempotent)
  if (!fs.existsSync(codexConfigPath)) {
    console.log('[SKIP] Codex config.toml not found:', codexConfigPath);
    return;
  }

  const existing = fs.readFileSync(codexConfigPath, 'utf8');
  if (/^\s*\[mcp_servers\.cross_threads\]/m.test(existing)) {
    console.log('[OK] [mcp_servers.cross_threads] already configured in:', codexConfigPath);
    return;
  }

  const backupPath = `${codexConfigPath}.bak.cross-threads`;
  if (!fs.existsSync(backupPath)) {
    fs.writeFileSync(backupPath, existing, 'utf8');
    console.log('[OK] Backed up Codex config to:', backupPath);
  }

  const nodeExe = process.execPath;
  const block = [
    '',
    '[mcp_servers.cross_threads]',
    `command = ${JSON.stringify(nodeExe)}`,
    `args = [${JSON.stringify(serverScript)}]`,
    'startup_timeout_sec = 30',
    '',
  ].join('\n');

  const sep = existing.endsWith('\n') ? '' : '\n';
  fs.writeFileSync(codexConfigPath, existing + sep + block, 'utf8');
  console.log('[OK] Appended [mcp_servers.cross_threads] to:', codexConfigPath);
}

export function uninstallLocal(options = {}) {
  const { targetPluginDir, codexConfigPath, codexSkillDir } = resolveDeployPaths(options);
  if (fs.existsSync(targetPluginDir)) {
    fs.rmSync(targetPluginDir, { recursive: true, force: true });
    console.log('[OK] Removed Antigravity plugin:', targetPluginDir);
  }
  if (fs.existsSync(codexSkillDir)) {
    fs.rmSync(codexSkillDir, { recursive: true, force: true });
    console.log('[OK] Removed Codex skill:', codexSkillDir);
  }
  if (fs.existsSync(codexConfigPath)) {
    const existing = fs.readFileSync(codexConfigPath, 'utf8');
    const updated = existing.replace(/\r?\n?\[mcp_servers\.cross_threads\][\s\S]*?(?=\r?\n\[|$)/, '');
    if (updated !== existing) {
      fs.writeFileSync(codexConfigPath, updated.trimEnd() + '\n', 'utf8');
      console.log('[OK] Removed [mcp_servers.cross_threads] from:', codexConfigPath);
    }
  }
}

export function runDeploy(mode = '--all', options = {}) {
  if (mode === '--agy-only') {
    deployAgyPlugin(options);
  } else if (mode === '--codex-only') {
    deployCodexConfig(options);
  } else if (mode === '--uninstall') {
    uninstallLocal(options);
  } else {
    deployAgyPlugin(options);
    deployCodexConfig({ ...options, verify: false });
  }
}

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  safeRealpath(process.argv[1]).toLowerCase() === safeRealpath(__filename).toLowerCase();

if (isDirectRun) {
  runDeploy(process.argv[2] || '--all');
}
