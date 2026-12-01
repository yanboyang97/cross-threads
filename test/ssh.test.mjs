import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  assertValidSshTarget,
  discoverSshHosts,
  loadHostRegistry,
  parseSshConfig,
  removeManagedHost,
  upsertManagedHost,
} from '../src/sshHosts.mjs';

test('assertValidSshTarget blocks option injection and unsafe characters', () => {
  assert.equal(assertValidSshTarget('gpu-box'), 'gpu-box');
  assert.equal(assertValidSshTarget('alice@198.51.100.10:2222'), 'alice@198.51.100.10:2222');
  assert.throws(() => assertValidSshTarget('-oProxyCommand=calc'), /must not start with "-"/);
  assert.throws(() => assertValidSshTarget('host; rm -rf /'), /Invalid SSH target/);
  assert.throws(() => assertValidSshTarget('host$(whoami)'), /Invalid SSH target/);
  assert.throws(() => assertValidSshTarget('   '), /must not be empty/);
});

test('parseSshConfig and discoverSshHosts deduplicate physical hosts across ~/.ssh/config, AGY, and Codex', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-threads-ssh-test-'));
  try {
    const sshConfigPath = path.join(tmpRoot, 'ssh_config');
    const codexDir = path.join(tmpRoot, 'codex');
    const dataDir = path.join(tmpRoot, 'data');
    fs.mkdirSync(codexDir, { recursive: true });

    fs.writeFileSync(
      sshConfigPath,
      [
        'Host *',
        '  ServerAliveInterval 60',
        '',
        'Host gpu-box',
        '  HostName 198.51.100.10',
        '  User alice',
        '  LocalForward 8080 127.0.0.1:8080',
        '',
        'Host gpu-box_agy',
        '  HostName 198.51.100.10',
        '  User alice',
        '',
        'Host dev-box',
        '  HostName 198.51.100.20',
        '  User alice',
        '',
        'Host cloud-worker',
        '  HostName 203.0.113.30',
        '  User ops',
        '  Port 2222',
      ].join('\n'),
      'utf8'
    );

    fs.writeFileSync(
      path.join(codexDir, '.codex-global-state.json'),
      JSON.stringify({
        'codex-managed-remote-connections': [
          { alias: 'gpu-box', displayName: 'gpu-box' },
          { alias: 'dev-box', displayName: 'dev-box' },
        ],
        'remote-projects': [
          {
            hostId: 'remote-ssh-discovered:gpu-box',
            remotePath: '/home/alice/projects/demo-solver',
            label: 'Demo Solver',
          },
        ],
      }),
      'utf8'
    );

    const opts = { sshConfigPath, codexDir, homeDir: tmpRoot };
    const parsed = parseSshConfig(opts);
    assert.equal(parsed.length, 4);

    const discovered = discoverSshHosts(opts);
    const gpuHost = discovered.find((h) => h.id === 'alice@198.51.100.10:22');
    assert.ok(gpuHost, 'Should deduplicate gpu-box and gpu-box_agy into one physical host');
    assert.equal(gpuHost.sshAlias, 'gpu-box');
    assert.deepEqual(gpuHost.aliases.sort(), ['gpu-box', 'gpu-box_agy']);
    assert.equal(gpuHost.projectLabelHints['/home/alice/projects/demo-solver'], 'Demo Solver');

    const reg = loadHostRegistry(dataDir, opts);
    assert.ok(reg.hosts.some((h) => h.id === 'alice@198.51.100.10:22' && h.enabled));
    assert.ok(reg.hosts.some((h) => h.id === 'alice@198.51.100.20:22' && h.enabled));
    assert.ok(reg.available.some((h) => h.id === 'ops@203.0.113.30:2222'));

    // Add an available host + a custom host, then remove
    const reg2 = upsertManagedHost(dataDir, { sshAlias: 'cloud-worker' }, opts);
    assert.ok(reg2.hosts.some((h) => h.id === 'ops@203.0.113.30:2222'));
    assert.ok(!reg2.available.some((h) => h.id === 'ops@203.0.113.30:2222'));

    const reg3 = upsertManagedHost(dataDir, { sshAlias: 'dev@203.0.113.40:2200', label: 'Lab Box' }, opts);
    const custom = reg3.hosts.find((h) => h.id === 'dev@203.0.113.40:2200');
    assert.ok(custom && custom.custom === true && custom.label === 'Lab Box');

    const reg4 = removeManagedHost(dataDir, 'dev@203.0.113.40:2200', opts);
    assert.ok(!reg4.hosts.some((h) => h.id === 'dev@203.0.113.40:2200'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
