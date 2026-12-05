import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  assertValidSshTarget,
  discoverSshHosts,
  loadHostRegistry,
  parseSshConfig,
  removeManagedHost,
  saveHostRegistry,
  updateManagedHostStatus,
  upsertManagedHost,
} from '../src/sshHosts.mjs';
import { resolveEnabledHost, resolveHost, resolveKnownHost } from '../src/sshRemote.mjs';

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

test('discoverSshHosts and resolveHost keep aliases with different jump hosts or proxy routes strictly separate', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-threads-ssh-route-'));
  try {
    const sshDir = path.join(tmpRoot, '.ssh');
    const confD = path.join(sshDir, 'conf.d');
    const sshConfigPath = path.join(sshDir, 'config');
    const dataDir = path.join(tmpRoot, 'data');
    fs.mkdirSync(confD, { recursive: true });

    fs.writeFileSync(
      path.join(confD, '10-bastions.conf'),
      [
        'Host bastion-prod',
        '  HostName 203.0.113.10',
        '  User ops',
        '',
        'Host bastion-staging',
        '  HostName 203.0.113.20',
        '  User ops',
      ].join('\n'),
      'utf8'
    );

    fs.writeFileSync(
      sshConfigPath,
      [
        'Include conf.d/*.conf',
        '',
        'Host prod-app',
        '  HostName 10.0.0.10',
        '  User deploy',
        '  Port 22',
        '  ProxyJump bastion-prod',
        '',
        'Host staging-app',
        '  HostName 10.0.0.10',
        '  User deploy',
        '  Port 22',
        '  ProxyJump bastion-staging',
        '',
        'Host staging-app_agy',
        '  HostName 10.0.0.10',
        '  User deploy',
        '  Port 22',
        '  ProxyJump bastion-staging',
        '',
        'Host direct-app',
        '  HostName 10.0.0.10',
        '  User deploy',
        '  Port 22',
        '',
        'Host cmd-prod',
        '  HostName 10.0.0.20',
        '  User deploy',
        '  ProxyCommand ssh -W %h:%p bastion-prod',
        '',
        'Host cmd-staging',
        '  HostName 10.0.0.20',
        '  User deploy',
        '  ProxyCommand ssh -W %h:%p bastion-staging',
        '',
        'Host wild-staging-1',
        '  HostName 10.0.0.30',
        '  User deploy',
        '',
        'Host wild-prod-1',
        '  HostName 10.0.0.30',
        '  User deploy',
        '',
        'Host wild-staging-*',
        '  ProxyJump bastion-staging',
        '',
        'Host wild-prod-*',
        '  ProxyJump bastion-prod',
      ].join('\n'),
      'utf8'
    );

    const opts = { sshConfigPath, homeDir: tmpRoot };
    const discovered = discoverSshHosts(opts);

    // Confirm with real OpenSSH (`ssh -G`) when installed that prod-app and staging-app use different jump hosts
    try {
      const prodOut = execFileSync('ssh', ['-G', '-F', sshConfigPath, '--', 'prod-app'], {
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const stgOut = execFileSync('ssh', ['-G', '-F', sshConfigPath, '--', 'staging-app'], {
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      assert.match(prodOut, /^proxyjump bastion-prod$/m);
      assert.match(stgOut, /^proxyjump bastion-staging$/m);
    } catch {
      // ssh binary unavailable in environment
    }

    const prodHost = discovered.find((h) => h.aliases.includes('prod-app'));
    const stagingHost = discovered.find((h) => h.aliases.includes('staging-app'));
    const directHost = discovered.find((h) => h.aliases.includes('direct-app'));
    assert.ok(prodHost && stagingHost && directHost);

    // Distinct routes MUST NOT merge into the same host ID
    assert.notEqual(prodHost.id, stagingHost.id);
    assert.notEqual(prodHost.id, directHost.id);
    assert.notEqual(stagingHost.id, directHost.id);
    assert.equal(prodHost.sshAlias, 'prod-app');
    assert.equal(stagingHost.sshAlias, 'staging-app');
    assert.deepEqual(stagingHost.aliases.sort(), ['staging-app', 'staging-app_agy']);

    // ProxyCommand and wildcard-inherited ProxyJump routes must also stay distinct
    const cmdProd = discovered.find((h) => h.aliases.includes('cmd-prod'));
    const cmdStaging = discovered.find((h) => h.aliases.includes('cmd-staging'));
    assert.ok(cmdProd && cmdStaging);
    assert.notEqual(cmdProd.id, cmdStaging.id);

    const wildProd = discovered.find((h) => h.aliases.includes('wild-prod-1'));
    const wildStaging = discovered.find((h) => h.aliases.includes('wild-staging-1'));
    assert.ok(wildProd && wildStaging);
    assert.notEqual(wildProd.id, wildStaging.id);

    // Safe-by-default resolveHost / resolveEnabledHost MUST reject merely-discovered (not yet enabled) hosts
    assert.equal(resolveHost(dataDir, 'staging-app', opts), null);
    assert.equal(resolveEnabledHost(dataDir, 'staging-app', opts), null);

    // Discovery lookup (resolveKnownHost / enabledOnly: false) MUST keep distinct routes separate
    assert.equal(resolveKnownHost(dataDir, 'staging-app', opts)?.sshAlias, 'staging-app');
    assert.equal(resolveKnownHost(dataDir, 'prod-app', opts)?.sshAlias, 'prod-app');
    assert.equal(resolveKnownHost(dataDir, 'direct-app', opts)?.sshAlias, 'direct-app');
    assert.equal(resolveHost(dataDir, 'staging-app', { ...opts, enabledOnly: false })?.sshAlias, 'staging-app');

    // Simulate legacy remote-hosts.json where prod-app & staging-app were previously merged under deploy@10.0.0.10:22
    saveHostRegistry(dataDir, {
      version: 1,
      hosts: [
        {
          id: 'deploy@10.0.0.10:22',
          label: 'prod-app',
          sshAlias: 'prod-app',
          hostName: '10.0.0.10',
          user: 'deploy',
          port: 22,
          aliases: ['prod-app', 'staging-app'],
          enabled: true,
          custom: false,
        },
      ],
    });

    const migratedStaging = resolveKnownHost(dataDir, 'staging-app', opts);
    const migratedProd = resolveEnabledHost(dataDir, 'prod-app', opts);
    assert.equal(migratedStaging?.sshAlias, 'staging-app', 'Legacy merged registry must not redirect staging-app to prod-app');
    assert.equal(migratedProd?.sshAlias, 'prod-app');
    assert.notEqual(migratedStaging?.id, migratedProd?.id);
    // staging-app is NOT enabled, so resolveEnabledHost must return null
    assert.equal(resolveEnabledHost(dataDir, 'staging-app', opts), null);

    // Explicitly disabling prod-app MUST block resolveHost / resolveEnabledHost immediately
    upsertManagedHost(dataDir, { id: migratedProd.id, sshAlias: 'prod-app', enabled: false }, opts);
    assert.equal(resolveHost(dataDir, 'prod-app', opts), null);
    assert.equal(resolveEnabledHost(dataDir, 'prod-app', opts), null);
    assert.equal(resolveKnownHost(dataDir, 'prod-app', opts)?.enabled, false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('host registry prevents status races, corrupt-file resets, and duplicate-label deletions', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-threads-ssh-reg-'));
  try {
    const sshConfigPath = path.join(tmpRoot, 'ssh_config');
    const dataDir = path.join(tmpRoot, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(sshConfigPath, '', 'utf8');
    const opts = { sshConfigPath, homeDir: tmpRoot };

    // Seed two hosts sharing the exact same display label
    saveHostRegistry(dataDir, {
      version: 1,
      hosts: [
        {
          id: 'alice@198.51.100.1:22',
          label: 'GPU Server',
          sshAlias: 'gpu-a',
          hostName: '198.51.100.1',
          user: 'alice',
          port: 22,
          aliases: ['gpu-a'],
          enabled: false,
          custom: true,
        },
        {
          id: 'alice@198.51.100.2:22',
          label: 'GPU Server',
          sshAlias: 'gpu-b',
          hostName: '198.51.100.2',
          user: 'alice',
          port: 22,
          aliases: ['gpu-b'],
          enabled: true,
          custom: true,
        },
      ],
    });

    // 1. updateManagedHostStatus with requireEnabled=true MUST NOT re-enable a disabled host
    const disabledAttempt = updateManagedHostStatus(
      dataDir,
      'alice@198.51.100.1:22',
      { lastSyncedAt: 123456, lastError: '' },
      { requireEnabled: true, options: opts }
    );
    assert.equal(disabledAttempt.updated, false);
    const afterDisabledAttempt = loadHostRegistry(dataDir, opts);
    assert.equal(afterDisabledAttempt.hosts.find((h) => h.id === 'alice@198.51.100.1:22')?.enabled, false);

    // 2. updateManagedHostStatus MUST NOT re-add a removed host
    const removedAttempt = updateManagedHostStatus(
      dataDir,
      'ghost@198.51.100.99:22',
      { lastSyncedAt: 123456 },
      { requireEnabled: false, options: opts }
    );
    assert.equal(removedAttempt.updated, false);
    assert.equal(loadHostRegistry(dataDir, opts).hosts.some((h) => h.id === 'ghost@198.51.100.99:22'), false);

    // 3. removeManagedHost deletes ONLY the matching id (never another host sharing the same label)
    const afterRm = removeManagedHost(dataDir, 'alice@198.51.100.1:22', opts);
    assert.equal(afterRm.hosts.length, 1);
    assert.equal(afterRm.hosts[0].id, 'alice@198.51.100.2:22');
    // Removing by a shared label string must NOT wipe unrelated hosts
    const afterLabelRm = removeManagedHost(dataDir, 'GPU Server', opts);
    assert.equal(afterLabelRm.hosts.length, 1);

    // 4. Corrupt remote-hosts.json MUST fail closed (no auto-re-enable) and MUST NOT overwrite the corrupt file
    const corruptPath = path.join(dataDir, 'remote-hosts.json');
    fs.writeFileSync(corruptPath, '{not valid json', 'utf8');
    const corruptReg = loadHostRegistry(dataDir, opts);
    assert.deepEqual(corruptReg.hosts, [], 'Corrupt registry must fail closed with zero enabled hosts');
    assert.equal(fs.readFileSync(corruptPath, 'utf8'), '{not valid json', 'Corrupt registry file must not be overwritten');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
