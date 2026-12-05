/**
 * Pure UI state/request helpers shared by src/ui/app.js and unit tests.
 */

/**
 * Monotonic request-sequence guard to discard stale out-of-order async responses
 * (e.g., rapid thread switching, closing detail mid-load, or rapid search/file changes).
 */
export function createLatestRequestGuard() {
  let seq = 0;
  return {
    next() {
      seq += 1;
      return seq;
    },
    invalidate() {
      seq += 1;
      return seq;
    },
    isCurrent(token) {
      return token === seq;
    },
  };
}

/**
 * Build the 1-line `read_thread(...)` MCP citation command using stable canonical turn indices
 * and preserving `includeCommentary=true` whenever commentary turns are targeted or active.
 */
export function buildReadThreadPointerCall(detail, checkedTurns, options = {}) {
  const t = detail?.thread;
  if (!t) return '';
  const hostArg = t.hostId && t.hostId !== 'local' ? `host=${JSON.stringify(t.hostLabel || t.hostId)}, ` : '';
  const checkedSet = checkedTurns instanceof Set ? checkedTurns : new Set(checkedTurns || []);
  const selectedIndices = Array.from(checkedSet)
    .map((n) => Number(n))
    .filter((n) => Number.isInteger(n) && n >= 0)
    .sort((a, b) => a - b);

  const selectedTurnObjs =
    selectedIndices.length > 0
      ? (detail.turns || []).filter((turn) => checkedSet.has(turn.index))
      : [];

  const needsCommentary =
    selectedIndices.length > 0
      ? selectedTurnObjs.some((turn) => turn.phase === 'commentary')
      : Boolean(options.includeCommentary);

  const commentaryArg = needsCommentary ? ', includeCommentary=true' : '';
  const turnsArg = selectedIndices.length > 0 ? `, turnIndices=[${selectedIndices.join(', ')}]` : '';

  return `read_thread(${hostArg}source=${JSON.stringify(t.source)}, id=${JSON.stringify(t.id)}${commentaryArg}${turnsArg})`;
}

export function buildReadThreadPointerPrompt(detail, checkedTurns, options = {}) {
  const t = detail?.thread;
  if (!t) return '';
  const srcLabel = t.source === 'agy' ? 'AGY' : 'Codex';
  const callStr = buildReadThreadPointerCall(detail, checkedTurns, options);
  const suffix = options.suffix || '然后结合其中结论继续：';
  return `请先调用 cross_threads 的 ${callStr} 读取我在 ${srcLabel} 的历史对话「${t.title}」，${suffix}`;
}

/**
 * Execute an `openThread`-style async selection flow guarded against out-of-order responses.
 */
export async function runGuardedThreadOpen({
  state,
  guard,
  thread,
  preserveHistory = false,
  callReadThread,
  onStateChange,
  onError,
}) {
  const reqToken = guard.next();
  if (!preserveHistory) {
    state.threadHistory = [];
  }
  const hostId = thread.hostId || 'local';
  const uid =
    thread.uid ||
    (hostId !== 'local'
      ? `ssh:${hostId}:${thread.source || 'agy'}:${thread.id}`
      : `${thread.source || 'agy'}:${thread.id}`);

  state.selectedUid = uid;
  state.selectedThreadArgs = {
    hostId,
    source: thread.source || undefined,
    id: thread.id,
    uid,
  };
  state.checkedTurns.clear();
  state.selectMode = false;
  state.linksDrawerOpen = false;
  state.loadingDetail = true;
  state.detailError = '';
  state.detail = null;
  onStateChange?.();

  try {
    const res = await callReadThread({
      hostId,
      source: thread.source || undefined,
      id: thread.id,
      includeCommentary: state.includeCommentary,
      mode: 'full',
      maxChars: 36000,
    });
    if (!guard.isCurrent(reqToken)) return { applied: false, stale: true };
    state.loadingDetail = false;
    state.detailError = '';
    state.detail = res?.structuredContent ?? res;
    if (state.detail?.thread?.uid) {
      state.selectedUid = state.detail.thread.uid;
    }
    onStateChange?.();
    return { applied: true, stale: false };
  } catch (err) {
    if (!guard.isCurrent(reqToken)) return { applied: false, stale: true };
    state.loadingDetail = false;
    state.detailError = String(err?.message || err || '未知错误');
    onStateChange?.();
    onError?.(err);
    return { applied: false, stale: false, error: err };
  }
}

/**
 * Detect when the running MCP server process is on a different version than the loaded UI bundle.
 */
export function isServerVersionStale(serverVersion, uiVersion) {
  const s = String(serverVersion || '').trim();
  const u = String(uiVersion || '').trim();
  return Boolean(s && u && s !== u);
}

/**
 * Build the official Antigravity RefreshMcpServers command and 1-click agent prompt
 * for reloading `cross-threads_cross_threads` on the current host (local or SSH remote).
 */
export function buildReloadMcpCommand({ localOnly = false, isWindows = false } = {}) {
  if (!localOnly && isWindows) {
    return `Invoke-RestMethod -Method Post -Uri "http://$env:ANTIGRAVITY_LS_ADDRESS/exa.language_server_pb.LanguageServerService/RefreshMcpServers" -Headers @{'Content-Type'='application/json'; 'x-codeium-csrf-token'=$env:ANTIGRAVITY_CSRF_TOKEN} -Body '{"serverName":"cross-threads_cross_threads"}'`;
  }
  return `curl -sf -H "Content-Type: application/json" -H "x-codeium-csrf-token: \${ANTIGRAVITY_CSRF_TOKEN}" -d '{"serverName":"cross-threads_cross_threads"}' "http://\${ANTIGRAVITY_LS_ADDRESS:-localhost:5387}/exa.language_server_pb.LanguageServerService/RefreshMcpServers"`;
}

export function buildReloadMcpPrompt({
  localOnly = false,
  isWindows = false,
  serverVersion = '',
  uiVersion = '',
  hostname = '',
} = {}) {
  const cmd = buildReloadMcpCommand({ localOnly, isWindows });
  const lang = !localOnly && isWindows ? 'powershell' : 'bash';
  const verHint =
    serverVersion && uiVersion && serverVersion !== uiVersion
      ? `（当前运行中为 v${serverVersion}，磁盘已更新到 v${uiVersion}）`
      : '';
  const where = localOnly && hostname ? `远端主机 ${hostname} 的` : '当前窗口的';
  return [
    `请在${where} Antigravity 终端中执行以下命令，调用官方 RefreshMcpServers 接口热重载 \`cross-threads_cross_threads\` MCP 服务${verHint}：`,
    '',
    `\`\`\`${lang}`,
    cmd,
    '```',
    '',
    '（命令使用当前环境自带的 `ANTIGRAVITY_LS_ADDRESS` 和 `ANTIGRAVITY_CSRF_TOKEN`，执行成功后通知我即可。）',
  ].join('\n');
}
