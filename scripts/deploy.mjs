import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const home = os.homedir();

const targetPluginDir = path.join(home, '.gemini', 'config', 'plugins', 'cross-threads');
const codexDir = process.env.CODEX_HOME || path.join(home, '.codex');
const codexConfigPath = path.join(codexDir, 'config.toml');
const codexSkillDir = path.join(codexDir, 'skills', 'cross-threads');

const mode = process.argv[2] || '--all';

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

function deployAgyPlugin() {
  const distServer = path.join(rootDir, 'dist', 'server.mjs');
  const distHtml = path.join(rootDir, 'dist', 'app.html');
  if (!fs.existsSync(distServer) || !fs.existsSync(distHtml)) {
    throw new Error('Missing build artifacts in dist/. Run "npm run build" first.');
  }

  fs.mkdirSync(targetPluginDir, { recursive: true });
  copyRecursive(path.join(rootDir, 'plugin'), targetPluginDir);
  copyRecursive(path.join(rootDir, 'dist'), path.join(targetPluginDir, 'dist'));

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

function deployCodexConfig() {
  if (!fs.existsSync(codexDir)) {
    console.log('[SKIP] Codex directory not found:', codexDir);
    return;
  }

  // 1. Install matching read-only skill for Codex Desktop
  fs.mkdirSync(codexSkillDir, { recursive: true });
  fs.copyFileSync(
    path.join(rootDir, 'plugin', 'skills', 'cross-threads', 'SKILL.md'),
    path.join(codexSkillDir, 'SKILL.md')
  );
  console.log('[OK] Installed Codex skill to:', path.join(codexSkillDir, 'SKILL.md'));

  // 2. Register [mcp_servers.cross_threads] in ~/.codex/config.toml (idempotent)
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

  const serverScript = path.join(targetPluginDir, 'dist', 'server.mjs');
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

function uninstallLocal() {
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

if (mode === '--agy-only') {
  deployAgyPlugin();
} else if (mode === '--codex-only') {
  deployCodexConfig();
} else if (mode === '--uninstall') {
  uninstallLocal();
} else {
  deployAgyPlugin();
  deployCodexConfig();
}
