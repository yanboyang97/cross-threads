import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildReadThreadPointerCall,
  buildReadThreadPointerPrompt,
  buildReloadMcpCommand,
  buildReloadMcpPrompt,
  createLatestRequestGuard,
  isServerVersionStale,
  runGuardedThreadOpen,
} from '../src/ui/controller.js';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('runGuardedThreadOpen discards stale out-of-order responses and late errors', async () => {
  const state = {
    selectedUid: '',
    detail: null,
    threadHistory: [],
    linksDrawerOpen: false,
    selectMode: false,
    checkedTurns: new Set(),
    includeCommentary: false,
    loadingDetail: false,
  };
  const guard = createLatestRequestGuard();

  const reqA = deferred();
  const reqB = deferred();
  const errors = [];

  const callReadThread = (args) => {
    if (args.id === 'thread-a') return reqA.promise;
    if (args.id === 'thread-b') return reqB.promise;
    throw new Error(`unexpected id ${args.id}`);
  };

  // User clicks A, then clicks B before A responds
  const pA = runGuardedThreadOpen({
    state,
    guard,
    thread: { source: 'codex', id: 'thread-a', uid: 'codex:thread-a' },
    callReadThread,
    onError: (e) => errors.push(e),
  });
  const pB = runGuardedThreadOpen({
    state,
    guard,
    thread: { source: 'codex', id: 'thread-b', uid: 'codex:thread-b' },
    callReadThread,
    onError: (e) => errors.push(e),
  });

  // B resolves first
  reqB.resolve({
    structuredContent: {
      thread: { uid: 'codex:thread-b', source: 'codex', id: 'thread-b', title: 'Thread B' },
      turns: [{ index: 0, role: 'user', text: 'B prompt' }],
    },
  });
  const resB = await pB;
  assert.equal(resB.applied, true);
  assert.equal(state.selectedUid, 'codex:thread-b');
  assert.equal(state.detail.thread.id, 'thread-b');

  // A resolves late -> MUST be discarded so B remains displayed
  reqA.resolve({
    structuredContent: {
      thread: { uid: 'codex:thread-a', source: 'codex', id: 'thread-a', title: 'Thread A' },
      turns: [{ index: 0, role: 'user', text: 'A prompt' }],
    },
  });
  const resA = await pA;
  assert.equal(resA.applied, false);
  assert.equal(resA.stale, true);
  assert.equal(state.selectedUid, 'codex:thread-b');
  assert.equal(state.detail.thread.id, 'thread-b');
  assert.equal(errors.length, 0);

  // Start C, then close detail (invalidate) before C fails -> late error must be ignored
  const reqC = deferred();
  const pC = runGuardedThreadOpen({
    state,
    guard,
    thread: { source: 'agy', id: 'thread-c', uid: 'agy:thread-c' },
    callReadThread: () => reqC.promise,
    onError: (e) => errors.push(e),
  });
  guard.invalidate();
  state.selectedUid = '';
  state.detail = null;
  state.loadingDetail = false;
  reqC.reject(new Error('network timeout'));
  const resC = await pC;
  assert.equal(resC.stale, true);
  assert.equal(errors.length, 0);
  assert.equal(state.selectedUid, '');
  assert.equal(state.detail, null);
});

test('buildReadThreadPointerCall preserves canonical turn indices and commentary flag accurately', () => {
  const detail = {
    thread: {
      source: 'agy',
      id: 'conv-123',
      title: '调试记录',
      hostId: 'local',
    },
    turns: [
      { index: 0, role: 'user', text: 'Q1' },
      { index: 1, role: 'assistant', phase: 'commentary', text: 'Step 1' },
      { index: 2, role: 'assistant', phase: 'final', text: 'Answer 1' },
      { index: 3, role: 'user', text: 'Q2' },
    ],
  };

  // Final answer selected while commentary view is ON -> canonical turn index 2
  const callFinal = buildReadThreadPointerCall(detail, new Set([2]), { includeCommentary: true });
  assert.equal(callFinal, 'read_thread(source="agy", id="conv-123", turnIndices=[2])');

  // Commentary turn selected -> includes includeCommentary=true and canonical index 1
  const callComm = buildReadThreadPointerCall(detail, new Set([1]), { includeCommentary: true });
  assert.equal(callComm, 'read_thread(source="agy", id="conv-123", includeCommentary=true, turnIndices=[1])');

  // Full-thread pointer with commentary ON -> preserves includeCommentary=true
  const promptAll = buildReadThreadPointerPrompt(detail, new Set(), { includeCommentary: true });
  assert.match(promptAll, /read_thread\(source="agy", id="conv-123", includeCommentary=true\)/);
});

test('isServerVersionStale and buildReloadMcpPrompt build official RefreshMcpServers instructions', () => {
  assert.equal(isServerVersionStale('0.4.2', '0.5.2'), true);
  assert.equal(isServerVersionStale('0.5.2', '0.5.2'), false);
  assert.equal(isServerVersionStale('', '0.5.2'), false);

  const linuxCmd = buildReloadMcpCommand({ localOnly: true, isWindows: true });
  assert.match(linuxCmd, /curl -sf/);
  assert.match(linuxCmd, /RefreshMcpServers/);
  assert.match(linuxCmd, /cross-threads_cross_threads/);

  const winCmd = buildReloadMcpCommand({ localOnly: false, isWindows: true });
  assert.match(winCmd, /Invoke-RestMethod/);
  assert.match(winCmd, /RefreshMcpServers/);

  const prompt = buildReloadMcpPrompt({
    localOnly: true,
    isWindows: true,
    serverVersion: '0.4.2',
    uiVersion: '0.5.2',
    hostname: 'gpu-box',
  });
  assert.match(prompt, /gpu-box/);
  assert.match(prompt, /v0\.4\.2/);
  assert.match(prompt, /v0\.5\.2/);
  assert.match(prompt, /```bash/);
});

test('runGuardedThreadOpen clears loading state, records detailError, and invokes onStateChange on error', async () => {
  const state = {
    selectedUid: '',
    selectedThreadArgs: null,
    detail: null,
    detailError: '',
    threadHistory: [],
    linksDrawerOpen: false,
    selectMode: false,
    checkedTurns: new Set(),
    includeCommentary: false,
    loadingDetail: false,
  };
  const guard = createLatestRequestGuard();
  let stateChanges = 0;
  let capturedErr = null;

  const res = await runGuardedThreadOpen({
    state,
    guard,
    thread: { source: 'agy', id: 'broken-1', uid: 'agy:broken-1' },
    callReadThread: async () => {
      assert.equal(state.selectedThreadArgs?.id, 'broken-1');
      throw new Error('remote connection refused');
    },
    onStateChange: () => {
      stateChanges += 1;
    },
    onError: (err) => {
      capturedErr = err;
    },
  });

  assert.equal(res.applied, false);
  assert.equal(res.stale, false);
  assert.equal(state.loadingDetail, false);
  assert.match(state.detailError, /remote connection refused/);
  assert.equal(stateChanges, 2, 'onStateChange must fire both on loading start and on error recovery');
  assert.match(String(capturedErr?.message || ''), /remote connection refused/);
});
