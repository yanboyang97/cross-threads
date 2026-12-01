import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { escapeHtml, renderMarkdown } from './markdown.js';

const GENERAL_KEY = '__general__';
const INITIAL_SHOW_PER_PROJECT = 10;

const mcpApp = new App({ name: 'Cross Threads', version: '0.3.0' }, {}, { autoResize: false });

const state = {
  version: '0.3.0',
  localOnly: false,
  localHostname: '',
  local: { projects: [], threads: [], stats: null },
  remoteGroups: [], // [{ host, projects, threads, stats }]
  managedHosts: [],
  availableHosts: [],
  focusProjectKey: '',
  source: 'all',
  query: '',
  includeCommentary: false,
  expandedProjects: new Set(),
  collapsedHosts: new Set(),
  prefsLoaded: false,
  expandedShowAll: new Set(),
  syncingHosts: new Set(),
  deployingHosts: new Set(),
  autoSyncTriggered: new Set(),
  hostsModalOpen: false,
  selectedUid: '',
  detail: null,
  selectMode: false,
  checkedTurns: new Set(),
  attached: [],
  capabilities: {
    updateModelContext: false,
    message: false,
    openLinks: false,
  },
  loadingList: false,
  loadingDetail: false,
};

const $ = (id) => document.getElementById(id);
const elWorkspace = $('workspace');
const elSidebar = $('sidebar');
const elBrandHostChip = $('brandHostChip');
const elSourceFilter = $('sourceFilter');
const elHostsBtn = $('hostsBtn');
const elHostsBadge = $('hostsBadge');
const elRefreshBtn = $('refreshBtn');
const elSearchInput = $('searchInput');
const elSearchClear = $('searchClear');
const elTreeScroll = $('treeScroll');
const elDetailEmpty = $('detailEmpty');
const elDetailContent = $('detailContent');
const elBackBtn = $('backBtn');
const elCloseDetailBtn = $('closeDetailBtn');
const elDetailSourceTag = $('detailSourceTag');
const elDetailTitle = $('detailTitle');
const elDetailMeta = $('detailMeta');
const elAttachBtn = $('attachBtn');
const elSendRefBtn = $('sendRefBtn');
const elSelectModeBtn = $('selectModeBtn');
const elCopyTextBtn = $('copyTextBtn');
const elCopyPtrBtn = $('copyPtrBtn');
const elCommentaryToggle = $('commentaryToggle');
const elChatScroll = $('chatScroll');
const elChatInner = $('chatInner');
const elTray = $('attachedTray');
const elTrayChips = $('trayChips');
const elClearTrayBtn = $('clearTrayBtn');
const elHostsOverlay = $('hostsOverlay');
const elCloseHostsBtn = $('closeHostsBtn');
const elHostsDialogBody = $('hostsDialogBody');
const elToast = $('toast');

let toastTimer = null;
function showToast(msg) {
  elToast.textContent = msg;
  elToast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => elToast.classList.remove('show'), 2400);
}

function formatRelativeTime(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const now = new Date();
  const diffMs = now.getTime() - ms;
  const pad = (n) => String(n).padStart(2, '0');
  if (diffMs >= 0 && diffMs < 60_000) return '刚刚';
  if (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  ) {
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate()
  ) {
    return '昨天';
  }
  if (d.getFullYear() === now.getFullYear()) {
    return `${d.getMonth() + 1}/${d.getDate()}`;
  }
  return `${d.getFullYear()}/${d.getMonth() + 1}`;
}

function formatFullTime(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

async function copyToClipboard(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

async function callTool(name, args = {}) {
  const result = await mcpApp.callServerTool({ name, arguments: args });
  if (result?.isError) {
    throw new Error(result.content?.[0]?.text || 'Tool call failed');
  }
  return result;
}

function persistPrefs() {
  callTool('app_save_prefs', {
    expandedProjects: Array.from(state.expandedProjects),
    collapsedHosts: Array.from(state.collapsedHosts),
    source: state.source,
    includeCommentary: state.includeCommentary,
  }).catch(() => {});
}

function initPrefsOnce(payload) {
  if (state.prefsLoaded) return;
  if (Array.isArray(payload.collapsedHosts)) {
    state.collapsedHosts = new Set(payload.collapsedHosts);
  }
  if (Array.isArray(payload.expandedProjects)) {
    state.expandedProjects = new Set(payload.expandedProjects);
    if (payload.focusProjectKey) state.expandedProjects.add(payload.focusProjectKey);
    state.prefsLoaded = true;
    return;
  }
  const defaults = new Set();
  if (payload.focusProjectKey) defaults.add(payload.focusProjectKey);
  let recentAdded = 0;
  for (const p of payload.local?.projects || []) {
    if (p.key === GENERAL_KEY) continue;
    if (p.isShared) defaults.add(p.key);
    else if (recentAdded < 2) {
      defaults.add(p.key);
      recentAdded++;
    }
  }
  state.expandedProjects = defaults;
  state.prefsLoaded = true;
}

function buildSelectedCitation(detail, checkedSet) {
  if (!detail) return { text: '', turnsLabel: '' };
  const t = detail.thread;
  const allTurns = detail.turns || [];
  if (!checkedSet || checkedSet.size === 0) {
    return { text: detail.formattedCitation || '', turnsLabel: `全部 ${allTurns.length} 条` };
  }
  const chosen = allTurns.filter((turn) => checkedSet.has(turn.index));
  const srcLabel = t.source === 'agy' ? 'Antigravity (AGY)' : 'Codex Desktop';
  const hostSuffix = t.hostId && t.hostId !== 'local' ? ` @ ${t.hostLabel}` : '';
  const lines = [
    `[跨工具对话引用 | ${srcLabel}${hostSuffix}]`,
    `标题: ${t.title}`,
    `项目: ${t.projectName}${t.projectPath ? ` (${t.projectPath})` : ''}`,
    `会话ID: ${t.uid || `${t.source}:${t.id}`}`,
    `已勾选轮次: ${chosen.map((x) => `#${x.index + 1}`).join(', ')} (共 ${allTurns.length} 条)`,
    '',
  ];
  for (const turn of chosen) {
    const who = turn.role === 'user' ? '用户' : (t.source === 'agy' ? 'AGY' : 'Codex');
    lines.push(`### [Turn #${turn.index + 1}] ${who}`);
    lines.push(turn.text || '');
    lines.push('');
  }
  return { text: lines.join('\n').trim(), turnsLabel: `已选 ${chosen.length} 条` };
}

async function syncModelContext() {
  if (!state.capabilities.updateModelContext) return;
  if (state.attached.length === 0) {
    await mcpApp.updateModelContext({ content: [] });
    return;
  }
  await mcpApp.updateModelContext({
    content: state.attached.map((item) => ({ type: 'text', text: item.citationText })),
  });
}

async function quickAttachThread(thread) {
  try {
    const res = await callTool('app_read_thread', {
      hostId: thread.hostId || 'local',
      source: thread.source,
      id: thread.id,
      includeCommentary: false,
      mode: 'digest',
      maxChars: 24000,
    });
    const d = res.structuredContent;
    const item = {
      uid: thread.uid,
      source: thread.source,
      id: thread.id,
      title: thread.title,
      turnsLabel: '摘要',
      citationText: d.formattedCitation,
    };
    const idx = state.attached.findIndex((x) => x.uid === thread.uid);
    if (idx >= 0) state.attached[idx] = item;
    else state.attached.push(item);

    await syncModelContext();
    renderTray();
    renderTree();
    updateDetailButtons();
    showToast(`已挂载「${thread.title.slice(0, 18)}」`);
  } catch (err) {
    showToast('挂载失败: ' + (err?.message || err));
  }
}

function makeSvg(pathHtml, size = 14) {
  const span = document.createElement('span');
  span.innerHTML = `<svg width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${pathHtml}</svg>`;
  return span.firstElementChild;
}

function renderTopHeader() {
  for (const btn of elSourceFilter.querySelectorAll('.seg-pill')) {
    btn.classList.toggle('active', btn.dataset.source === state.source);
  }
  if (state.localOnly) {
    elHostsBtn.style.display = 'none';
    if (state.localHostname) {
      elBrandHostChip.textContent = state.localHostname;
      elBrandHostChip.style.display = 'inline-block';
    }
  } else {
    elHostsBtn.style.display = '';
    elBrandHostChip.style.display = 'none';
    const cnt = state.managedHosts.filter((h) => h.enabled).length;
    elHostsBadge.textContent = cnt > 0 ? String(cnt) : '';
    elHostsBadge.classList.toggle('show', cnt > 0);
  }
}

function renderProjectGroupsInto(container, projects, threads, { hasQuery, attachedSet }) {
  const byProj = new Map();
  for (const t of threads) {
    if (!byProj.has(t.projectKey)) byProj.set(t.projectKey, []);
    byProj.get(t.projectKey).push(t);
  }

  const visibleProjects = projects.filter((p) => (byProj.get(p.key) || []).length > 0);
  if (visibleProjects.length === 0) return 0;

  for (const proj of visibleProjects) {
    const items = byProj.get(proj.key) || [];
    const agyCnt = items.filter((x) => x.source === 'agy').length;
    const codexCnt = items.filter((x) => x.source === 'codex').length;
    const isGeneral = proj.key === GENERAL_KEY || proj.rawProjectKey === GENERAL_KEY;
    const isExpanded = hasQuery || state.expandedProjects.has(proj.key);

    const group = document.createElement('div');
    group.className = 'proj-group' + (isExpanded ? ' expanded' : '') + (isGeneral ? ' is-general' : '');

    const header = document.createElement('button');
    header.type = 'button';
    header.className = 'proj-header';
    header.title = proj.path || proj.name;

    const chevron = document.createElement('span');
    chevron.className = 'proj-chevron';
    chevron.appendChild(makeSvg('<path d="M6 4l4 4-4 4"/>', 12));

    const folderIcon = document.createElement('span');
    folderIcon.className = 'proj-folder-icon';
    folderIcon.appendChild(
      isGeneral
        ? makeSvg('<path d="M2.5 3.5h11v7.5H6.5L3.5 13.5V11H2.5z"/>', 13)
        : makeSvg('<path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.5 1.5h4.5A1.5 1.5 0 0 1 14 6v6a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 12V4.5z"/>', 13)
    );

    const nameEl = document.createElement('span');
    nameEl.className = 'proj-name';
    nameEl.textContent = proj.name;

    const counts = document.createElement('span');
    counts.className = 'proj-counts';
    if (agyCnt > 0) {
      const c = document.createElement('span');
      c.className = 'proj-count-item';
      c.title = `Antigravity: ${agyCnt} 条`;
      c.innerHTML = `<span class="dot dot-agy"></span>${agyCnt}`;
      counts.appendChild(c);
    }
    if (codexCnt > 0) {
      const c = document.createElement('span');
      c.className = 'proj-count-item';
      c.title = `Codex: ${codexCnt} 条`;
      c.innerHTML = `<span class="dot dot-codex"></span>${codexCnt}`;
      counts.appendChild(c);
    }

    header.appendChild(chevron);
    header.appendChild(folderIcon);
    header.appendChild(nameEl);
    header.appendChild(counts);

    header.addEventListener('click', () => {
      if (state.expandedProjects.has(proj.key)) state.expandedProjects.delete(proj.key);
      else state.expandedProjects.add(proj.key);
      group.classList.toggle('expanded', state.expandedProjects.has(proj.key));
      persistPrefs();
    });

    const children = document.createElement('div');
    children.className = 'proj-children';

    const showAll = hasQuery || state.expandedShowAll.has(proj.key);
    const slice = showAll ? items : items.slice(0, INITIAL_SHOW_PER_PROJECT);

    for (const t of slice) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'thread-row' + (t.uid === state.selectedUid ? ' selected' : '');
      row.title = `${t.source === 'agy' ? '[AGY]' : '[Codex]'} ${t.title}`;

      const main = document.createElement('div');
      main.className = 'thread-row-main';

      const dot = document.createElement('span');
      dot.className = 'dot ' + (t.source === 'agy' ? 'dot-agy' : 'dot-codex');
      main.appendChild(dot);

      const title = document.createElement('span');
      title.className = 'thread-row-title';
      title.textContent = t.title;
      main.appendChild(title);

      if (attachedSet.has(t.uid)) {
        const att = document.createElement('span');
        att.className = 'thread-row-attached';
        att.textContent = '已引';
        main.appendChild(att);
      }

      const time = document.createElement('span');
      time.className = 'thread-row-time';
      time.textContent = formatRelativeTime(t.updatedAt);
      main.appendChild(time);

      if (state.capabilities.updateModelContext) {
        const quickAdd = document.createElement('span');
        quickAdd.className = 'thread-row-quick-add';
        quickAdd.textContent = '+';
        quickAdd.title = '一键挂载摘要到当前对话';
        quickAdd.addEventListener('click', (ev) => {
          ev.stopPropagation();
          quickAttachThread(t);
        });
        main.appendChild(quickAdd);
      }

      row.appendChild(main);
      if (hasQuery && t.snippet) {
        const snip = document.createElement('div');
        snip.className = 'thread-row-snippet';
        snip.textContent = t.snippet;
        row.appendChild(snip);
      }

      row.addEventListener('click', () => openThread(t));
      children.appendChild(row);
    }

    if (!showAll && items.length > INITIAL_SHOW_PER_PROJECT) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'show-more-btn';
      more.textContent = `展开其余 ${items.length - INITIAL_SHOW_PER_PROJECT} 条对话…`;
      more.addEventListener('click', () => {
        state.expandedShowAll.add(proj.key);
        renderTree();
      });
      children.appendChild(more);
    }

    group.appendChild(header);
    group.appendChild(children);
    container.appendChild(group);
  }
  return visibleProjects.length;
}

function renderTree() {
  elSidebar.classList.toggle('can-quick-attach', state.capabilities.updateModelContext);
  elTreeScroll.innerHTML = '';

  const attachedSet = new Set(state.attached.map((a) => a.uid));
  const hasQuery = Boolean(state.query.trim());
  const showHostSections = !state.localOnly && state.remoteGroups.length > 0;

  if (!showHostSections) {
    const rendered = renderProjectGroupsInto(elTreeScroll, state.local.projects, state.local.threads, {
      hasQuery,
      attachedSet,
    });
    if (rendered === 0) {
      elTreeScroll.innerHTML = hasQuery
        ? '<div class="empty-state"><div class="empty-title">没有找到匹配对话</div><div class="empty-sub">按 Enter 可执行全正文深度搜索</div></div>'
        : '<div class="empty-state"><div class="empty-title">暂无本地对话</div></div>';
    }
    return;
  }

  let totalRenderedSections = 0;

  // 1. Local host section
  {
    const collapsed = !hasQuery && state.collapsedHosts.has('local');
    const sec = document.createElement('div');
    sec.className = 'host-section' + (collapsed ? ' collapsed' : '');

    const bar = document.createElement('div');
    bar.className = 'host-bar';

    const chev = document.createElement('span');
    chev.className = 'host-chevron';
    chev.appendChild(makeSvg('<path d="M6 4l4 4-4 4"/>', 11));

    const ico = document.createElement('span');
    ico.className = 'host-icon';
    ico.appendChild(makeSvg('<rect x="2" y="3" width="12" height="8" rx="1.5"/><path d="M5.5 13.5h5M8 11v2.5"/>', 13));

    const lbl = document.createElement('span');
    lbl.className = 'host-label';
    lbl.textContent = '本机 (Local)';

    const stat = document.createElement('span');
    stat.className = 'host-status-text';
    stat.textContent = `${state.local.threads.length} 条`;

    bar.appendChild(chev);
    bar.appendChild(ico);
    bar.appendChild(lbl);
    bar.appendChild(stat);
    bar.addEventListener('click', () => {
      if (state.collapsedHosts.has('local')) state.collapsedHosts.delete('local');
      else state.collapsedHosts.add('local');
      sec.classList.toggle('collapsed', state.collapsedHosts.has('local'));
      persistPrefs();
    });

    const body = document.createElement('div');
    body.className = 'host-body';
    const count = renderProjectGroupsInto(body, state.local.projects, state.local.threads, {
      hasQuery,
      attachedSet,
    });
    if (count > 0 || !hasQuery) {
      if (count === 0) {
        body.innerHTML = '<div class="host-empty-hint">暂无对话</div>';
      }
      sec.appendChild(bar);
      sec.appendChild(body);
      elTreeScroll.appendChild(sec);
      totalRenderedSections++;
    }
  }

  // 2. Enabled SSH remote host sections
  for (const rg of state.remoteGroups) {
    const h = rg.host;
    const isSyncing = state.syncingHosts.has(h.id);
    const collapsed = !hasQuery && state.collapsedHosts.has(h.id);
    const sec = document.createElement('div');
    sec.className = 'host-section' + (collapsed ? ' collapsed' : '');

    const bar = document.createElement('div');
    bar.className = 'host-bar';
    bar.title = `${h.sshAlias} (${h.id})`;

    const chev = document.createElement('span');
    chev.className = 'host-chevron';
    chev.appendChild(makeSvg('<path d="M6 4l4 4-4 4"/>', 11));

    const ico = document.createElement('span');
    ico.className = 'host-icon';
    ico.appendChild(makeSvg('<circle cx="8" cy="8" r="5.5"/><path d="M2.6 8h10.8M8 2.5a8 8 0 0 1 0 11M8 2.5a8 8 0 0 0 0 11"/>', 13));

    const lbl = document.createElement('span');
    lbl.className = 'host-label';
    lbl.textContent = h.label || h.sshAlias;

    const statusDot = document.createElement('span');
    statusDot.className = 'dot ' + (h.lastError ? 'dot-warn' : (h.hasCache ? 'dot-ok' : 'dot-idle'));
    statusDot.title = h.lastError ? `上次同步失败: ${h.lastError}` : (h.lastSyncedAt ? `已同步: ${formatFullTime(h.lastSyncedAt)}` : '待同步');

    const stat = document.createElement('span');
    stat.className = 'host-status-text' + (h.lastError && !h.hasCache ? ' err' : '');
    stat.textContent = isSyncing
      ? '同步中…'
      : h.hasCache
        ? `${rg.threads.length} 条`
        : (h.lastError ? '离线' : '未同步');

    const syncBtn = document.createElement('button');
    syncBtn.type = 'button';
    syncBtn.className = 'host-sync-btn' + (isSyncing ? ' spinning' : '');
    syncBtn.title = `通过 SSH 刷新 ${h.label}`;
    syncBtn.appendChild(makeSvg('<path d="M13.5 8a5.5 5.5 0 1 1-1.3-3.55"/><path d="M13.5 2.5v2.7h-2.7"/>', 12));
    syncBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      syncSingleHost(h.id, h.label);
    });

    bar.appendChild(chev);
    bar.appendChild(ico);
    bar.appendChild(lbl);
    bar.appendChild(statusDot);
    bar.appendChild(stat);
    bar.appendChild(syncBtn);

    bar.addEventListener('click', () => {
      if (state.collapsedHosts.has(h.id)) state.collapsedHosts.delete(h.id);
      else state.collapsedHosts.add(h.id);
      sec.classList.toggle('collapsed', state.collapsedHosts.has(h.id));
      persistPrefs();
    });

    const body = document.createElement('div');
    body.className = 'host-body';
    const count = renderProjectGroupsInto(body, rg.projects, rg.threads, {
      hasQuery,
      attachedSet,
    });

    if (hasQuery && count === 0) continue;

    if (count === 0) {
      const hint = document.createElement('div');
      hint.className = 'host-empty-hint';
      if (isSyncing) {
        hint.textContent = '正在通过 SSH 读取远端索引…';
      } else if (h.lastError) {
        hint.textContent = `连接失败：${h.lastError.slice(0, 60)}`;
      } else if (!h.hasCache) {
        hint.textContent = '尚未拉取远端索引，点击右侧 ↻ 同步';
      } else {
        hint.textContent = '该远端主机暂无匹配对话';
      }
      body.appendChild(hint);
    }

    sec.appendChild(bar);
    sec.appendChild(body);
    elTreeScroll.appendChild(sec);
    totalRenderedSections++;
  }

  if (totalRenderedSections === 0 && hasQuery) {
    elTreeScroll.innerHTML = '<div class="empty-state"><div class="empty-title">本机与远端均无匹配对话</div><div class="empty-sub">按 Enter 可跨本机与远端执行全正文深度搜索</div></div>';
  }
}

function renderHostsModal() {
  elHostsOverlay.classList.toggle('open', state.hostsModalOpen);
  if (!state.hostsModalOpen) return;

  elHostsDialogBody.innerHTML = '';

  // Section 1: Managed (enabled) remote hosts
  const sec1 = document.createElement('div');
  sec1.innerHTML = `<div class="hosts-sec-title"><span>已接入的 SSH 远端主机 (${state.managedHosts.length})</span><span style="font-weight:400;color:var(--fg-3)">支持同步索引与一键部署远端插件</span></div>`;

  if (state.managedHosts.length === 0) {
    const p = document.createElement('div');
    p.style.cssText = 'font-size:12px;color:var(--fg-3);padding:4px 0 8px;';
    p.textContent = '尚未接入任何远端主机，可从下方 ~/.ssh/config 列表一键接入。';
    sec1.appendChild(p);
  }

  for (const h of state.managedHosts) {
    const isSyncing = state.syncingHosts.has(h.id);
    const isDeploying = state.deployingHosts.has(h.id);
    const card = document.createElement('div');
    card.className = 'host-card';

    const top = document.createElement('div');
    top.className = 'host-card-top';
    top.innerHTML = `
      <span class="host-card-name">${escapeHtml(h.label)}</span>
      <span class="host-card-sub">${escapeHtml(h.id)}</span>
      ${
        h.remotePluginVersion
          ? `<span class="pill-mini pill-deployed">✓ 远端插件 v${escapeHtml(h.remotePluginVersion)}${h.remoteCodexConfigured ? ' (AGY+Codex)' : ''}</span>`
          : '<span class="pill-mini pill-local-only">仅本地聚合</span>'
      }
      ${h.lastError ? `<span class="pill-mini pill-err" title="${escapeHtml(h.lastError)}">连接异常</span>` : ''}
    `;

    const row = document.createElement('div');
    row.className = 'host-card-row';

    if ((h.aliases || []).length > 1) {
      const lbl = document.createElement('span');
      lbl.textContent = 'SSH 别名:';
      const sel = document.createElement('select');
      sel.className = 'host-alias-select';
      for (const al of h.aliases) {
        const opt = document.createElement('option');
        opt.value = al;
        opt.textContent = al;
        if (al === h.sshAlias) opt.selected = true;
        sel.appendChild(opt);
      }
      sel.addEventListener('change', async () => {
        try {
          const res = await callTool('app_manage_hosts', {
            action: 'update',
            hostId: h.id,
            sshAlias: sel.value,
            label: h.label,
            enabled: true,
          });
          if (res.structuredContent?.panel) applyPanelPayload(res.structuredContent.panel);
          showToast(`已切换 ${h.label} 的连接别名为 ${sel.value}`);
        } catch (err) {
          showToast('切换失败: ' + (err?.message || err));
        }
      });
      row.appendChild(lbl);
      row.appendChild(sel);
    }

    const syncBtn = document.createElement('button');
    syncBtn.type = 'button';
    syncBtn.className = 'btn';
    syncBtn.disabled = isSyncing;
    syncBtn.textContent = isSyncing ? '同步中…' : '同步索引';
    syncBtn.addEventListener('click', () => syncSingleHost(h.id, h.label));
    row.appendChild(syncBtn);

    const deployBtn = document.createElement('button');
    deployBtn.type = 'button';
    deployBtn.className = 'btn btn-primary';
    deployBtn.disabled = isDeploying;
    deployBtn.textContent = isDeploying
      ? '部署中…'
      : (h.remotePluginVersion ? '更新远端插件' : '一键部署远端插件');
    deployBtn.title = '将该插件部署到远端主机的 ~/.gemini/config/plugins/ 与 ~/.codex/config.toml（方案 B）';
    deployBtn.addEventListener('click', () => deployHost(h));
    row.appendChild(deployBtn);

    if (h.remotePluginVersion) {
      const unBtn = document.createElement('button');
      unBtn.type = 'button';
      unBtn.className = 'btn btn-danger-ghost';
      unBtn.disabled = isDeploying;
      unBtn.textContent = '卸载远端';
      unBtn.addEventListener('click', () => uninstallHost(h));
      row.appendChild(unBtn);
    }

    const rmBtn = document.createElement('button');
    rmBtn.type = 'button';
    rmBtn.className = 'btn btn-danger-ghost';
    rmBtn.style.marginLeft = 'auto';
    rmBtn.textContent = '移除';
    rmBtn.addEventListener('click', async () => {
      try {
        const res = await callTool('app_manage_hosts', { action: 'remove', hostId: h.id });
        if (res.structuredContent?.panel) applyPanelPayload(res.structuredContent.panel);
        showToast(`已移除 ${h.label}`);
      } catch (err) {
        showToast('移除失败: ' + (err?.message || err));
      }
    });
    row.appendChild(rmBtn);

    card.appendChild(top);
    card.appendChild(row);
    sec1.appendChild(card);
  }
  elHostsDialogBody.appendChild(sec1);

  // Section 2: Discovered from ~/.ssh/config
  const sec2 = document.createElement('div');
  sec2.innerHTML = `<div class="hosts-sec-title"><span>从 ~/.ssh/config 发现的可接入主机 (${state.availableHosts.length})</span></div>`;

  if (state.availableHosts.length === 0) {
    const p = document.createElement('div');
    p.style.cssText = 'font-size:12px;color:var(--fg-3);';
    p.textContent = '~/.ssh/config 中的所有主机均已接入。';
    sec2.appendChild(p);
  } else {
    for (const av of state.availableHosts) {
      const row = document.createElement('div');
      row.className = 'avail-row';
      row.innerHTML = `<div><div style="font-weight:550;font-size:12.5px">${escapeHtml(av.label)}</div><div class="host-card-sub">${escapeHtml(av.id)}</div></div>`;
      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'btn';
      addBtn.textContent = '+ 接入';
      addBtn.addEventListener('click', async () => {
        addBtn.disabled = true;
        addBtn.textContent = '接入中…';
        try {
          const res = await callTool('app_manage_hosts', {
            action: 'add',
            hostId: av.id,
            sshAlias: av.sshAlias,
            label: av.label,
          });
          if (res.structuredContent?.panel) applyPanelPayload(res.structuredContent.panel);
          showToast(res.structuredContent?.ok ? `已接入并同步 ${av.label}` : `已接入 ${av.label}（待同步）`);
        } catch (err) {
          showToast('接入失败: ' + (err?.message || err));
          renderHostsModal();
        }
      });
      row.appendChild(addBtn);
      sec2.appendChild(row);
    }
  }
  elHostsDialogBody.appendChild(sec2);

  // Section 3: Add custom SSH target
  const sec3 = document.createElement('div');
  sec3.innerHTML = '<div class="hosts-sec-title"><span>手动添加新的 SSH 主机</span></div>';
  const form = document.createElement('form');
  form.className = 'custom-host-form';
  form.innerHTML = `
    <input type="text" class="host-text-input" id="customTargetInput" placeholder="SSH 别名或 user@host" style="flex:1.4;min-width:160px" required />
    <input type="text" class="host-text-input" id="customLabelInput" placeholder="显示名（可选）" style="flex:1;min-width:110px" />
    <button type="submit" class="btn btn-primary">+ 添加并同步</button>
  `;
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const target = form.querySelector('#customTargetInput').value.trim();
    const label = form.querySelector('#customLabelInput').value.trim();
    if (!target) return;
    const subBtn = form.querySelector('button[type="submit"]');
    subBtn.disabled = true;
    subBtn.textContent = '连接中…';
    try {
      const res = await callTool('app_manage_hosts', {
        action: 'add',
        sshAlias: target,
        label: label || target,
      });
      if (res.structuredContent?.panel) applyPanelPayload(res.structuredContent.panel);
      showToast(res.structuredContent?.ok ? `已添加并同步 ${label || target}` : `已添加 ${label || target}（${res.structuredContent?.error || '待同步'}）`);
    } catch (err) {
      showToast('添加失败: ' + (err?.message || err));
      renderHostsModal();
    }
  });
  sec3.appendChild(form);
  elHostsDialogBody.appendChild(sec3);
}

async function syncSingleHost(hostId, hostLabel) {
  if (state.syncingHosts.has(hostId)) return;
  state.syncingHosts.add(hostId);
  renderTree();
  renderHostsModal();
  try {
    const res = await callTool('app_sync_host', { hostId });
    state.syncingHosts.delete(hostId);
    const sc = res.structuredContent;
    if (sc?.panel) applyPanelPayload(sc.panel);
    if (sc?.ok) showToast(`已同步 ${hostLabel || hostId}`);
    else showToast(`${hostLabel || hostId} 同步失败: ${(sc?.error || '').slice(0, 60)}`);
  } catch (err) {
    state.syncingHosts.delete(hostId);
    renderTree();
    renderHostsModal();
    showToast('同步失败: ' + (err?.message || err));
  }
}

async function deployHost(host) {
  if (state.deployingHosts.has(host.id)) return;
  state.deployingHosts.add(host.id);
  renderHostsModal();
  showToast(`正在部署插件到 ${host.label}…`);
  try {
    const res = await callTool('app_manage_hosts', { action: 'deploy', hostId: host.id });
    state.deployingHosts.delete(host.id);
    const sc = res.structuredContent;
    if (sc?.panel) applyPanelPayload(sc.panel);
    if (sc?.ok) showToast(`✓ 已在 ${host.label} 完成远端插件部署与自检`);
    else showToast(`部署失败: ${(sc?.error || sc?.detail?.smokeOutput || '').slice(0, 80)}`);
  } catch (err) {
    state.deployingHosts.delete(host.id);
    renderHostsModal();
    showToast('部署失败: ' + (err?.message || err));
  }
}

async function uninstallHost(host) {
  if (state.deployingHosts.has(host.id)) return;
  state.deployingHosts.add(host.id);
  renderHostsModal();
  try {
    const res = await callTool('app_manage_hosts', { action: 'uninstall', hostId: host.id });
    state.deployingHosts.delete(host.id);
    if (res.structuredContent?.panel) applyPanelPayload(res.structuredContent.panel);
    showToast(`已从 ${host.label} 卸载远端插件`);
  } catch (err) {
    state.deployingHosts.delete(host.id);
    renderHostsModal();
    showToast('卸载失败: ' + (err?.message || err));
  }
}

function renderTray() {
  elTray.classList.toggle('visible', state.attached.length > 0 && state.capabilities.updateModelContext);
  elTrayChips.innerHTML = '';
  for (const item of state.attached) {
    const chip = document.createElement('span');
    chip.className = 'tray-chip';
    const dot = document.createElement('span');
    dot.className = 'dot ' + (item.source === 'agy' ? 'dot-agy' : 'dot-codex');
    const label = document.createElement('span');
    label.textContent = `${item.title} (${item.turnsLabel})`;
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.textContent = '×';
    rm.title = '移除引用';
    rm.addEventListener('click', async () => {
      state.attached = state.attached.filter((x) => x.uid !== item.uid);
      await syncModelContext();
      renderTray();
      renderTree();
      updateDetailButtons();
      showToast('已移除引用');
    });
    chip.appendChild(dot);
    chip.appendChild(label);
    chip.appendChild(rm);
    elTrayChips.appendChild(chip);
  }
}

function updateDetailButtons() {
  const hasDetail = Boolean(state.detail);
  const count = state.checkedTurns.size;
  const canSend = state.capabilities.message || Boolean(window.openai?.sendFollowupMessage);

  elAttachBtn.style.display = state.capabilities.updateModelContext ? '' : 'none';
  elSendRefBtn.style.display = canSend ? '' : 'none';

  elAttachBtn.disabled = !hasDetail;
  elSendRefBtn.disabled = !hasDetail;
  elSelectModeBtn.disabled = !hasDetail;
  elCopyTextBtn.disabled = !hasDetail;
  elCopyPtrBtn.disabled = !hasDetail;

  elSelectModeBtn.classList.toggle('btn-active', state.selectMode);
  elSelectModeBtn.textContent = state.selectMode
    ? (count > 0 ? `已选 ${count} 条 · 完成` : '退出勾选')
    : '勾选轮次';

  if (hasDetail) {
    const already = state.attached.some((a) => a.uid === state.detail.thread.uid);
    if (count > 0) {
      elAttachBtn.textContent = already ? `更新引用 (已选 ${count} 条)` : `+ 引用已选 ${count} 条`;
      elCopyTextBtn.textContent = `复制已选 (${count})`;
    } else {
      elAttachBtn.textContent = already ? '已挂载 (点击更新)' : '+ 引用到当前对话';
      elCopyTextBtn.textContent = '复制内容';
    }
  }
}

function closeDetail() {
  state.selectedUid = '';
  state.detail = null;
  state.selectMode = false;
  state.checkedTurns.clear();
  renderDetail();
  renderTree();
}

function renderDetail() {
  if (!state.selectedUid) {
    elWorkspace.classList.remove('viewing-detail');
    elDetailEmpty.style.display = 'flex';
    elDetailContent.style.display = 'none';
    return;
  }

  elWorkspace.classList.add('viewing-detail');
  elDetailEmpty.style.display = 'none';
  elDetailContent.style.display = 'flex';
  elChatInner.classList.toggle('select-mode', state.selectMode);

  if (state.loadingDetail || !state.detail) {
    elDetailSourceTag.textContent = '';
    elDetailTitle.textContent = '正在读取对话…';
    elDetailMeta.textContent = '';
    elChatInner.innerHTML = '<div class="empty-state"><div class="empty-sub">正在加载对话记录…</div></div>';
    updateDetailButtons();
    return;
  }

  const { thread, turns, memorySummary } = state.detail;
  const isAgy = thread.source === 'agy';
  const isRemote = thread.hostId && thread.hostId !== 'local';
  elDetailSourceTag.className = 'source-tag ' + (isAgy ? 'agy' : 'codex');
  elDetailSourceTag.innerHTML = `<span class="dot ${isAgy ? 'dot-agy' : 'dot-codex'}"></span>${isAgy ? 'Antigravity' : 'Codex'}${isRemote ? ` · ${escapeHtml(thread.hostLabel)}` : ''}`;
  elDetailTitle.textContent = thread.title;
  elDetailTitle.title = thread.title;
  elDetailMeta.textContent = [
    thread.projectName || '未归属项目',
    formatFullTime(thread.updatedAt),
    `${turns.length} 条对话`,
  ].filter(Boolean).join(' · ');

  elCommentaryToggle.checked = state.includeCommentary;
  elChatInner.innerHTML = '';

  if (!turns || turns.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.innerHTML = memorySummary
      ? `<div class="empty-title">仅有摘要记录</div><div class="empty-sub">${escapeHtml(memorySummary)}</div>`
      : '<div class="empty-title">暂无可展示的纯文本对话</div><div class="empty-sub">可尝试勾选右上角「显示过程」查看中间步骤。</div>';
    elChatInner.appendChild(empty);
    updateDetailButtons();
    return;
  }

  for (const turn of turns) {
    const isChecked = state.checkedTurns.has(turn.index);
    const block = document.createElement('article');
    block.className =
      'msg-block' +
      (turn.phase === 'commentary' ? ' is-commentary' : '') +
      (isChecked ? ' is-selected' : '');

    const meta = document.createElement('div');
    meta.className = 'msg-meta-line';

    const selBadge = document.createElement('span');
    selBadge.className = 'msg-select-badge';
    selBadge.textContent = isChecked ? '✓ 已选' : '○ 点击勾选';
    meta.appendChild(selBadge);

    const roleLabel = document.createElement('span');
    roleLabel.className = 'msg-role-label';
    if (turn.role === 'user') {
      roleLabel.textContent = '你';
    } else {
      roleLabel.innerHTML = `<span class="dot ${isAgy ? 'dot-agy' : 'dot-codex'}"></span>${isAgy ? 'Antigravity' : 'Codex'}${turn.phase === 'commentary' ? ' · 过程' : ''}`;
    }
    meta.appendChild(roleLabel);

    if (turn.timestamp) {
      const ts = document.createElement('span');
      ts.textContent = formatRelativeTime(turn.timestamp);
      ts.title = formatFullTime(turn.timestamp);
      meta.appendChild(ts);
    }

    block.appendChild(meta);

    if (turn.role === 'user') {
      const bubble = document.createElement('div');
      bubble.className = 'msg-user-bubble';
      bubble.innerHTML = renderMarkdown(turn.text || '');
      block.appendChild(bubble);
    } else {
      const body = document.createElement('div');
      body.className = 'msg-assistant-body';
      body.innerHTML = renderMarkdown(turn.text || '');
      block.appendChild(body);

      if (state.includeCommentary && Array.isArray(turn.toolsUsed) && turn.toolsUsed.length > 0) {
        const note = document.createElement('div');
        note.className = 'msg-tools-note';
        note.textContent = '工具调用：' + turn.toolsUsed.map((x) => `${x.name}×${x.count}`).join(' · ');
        block.appendChild(note);
      }
    }

    block.addEventListener('click', (ev) => {
      if (!state.selectMode) return;
      if (ev.target.closest('a, button, summary')) return;
      if (state.checkedTurns.has(turn.index)) state.checkedTurns.delete(turn.index);
      else state.checkedTurns.add(turn.index);
      const nowSelected = state.checkedTurns.has(turn.index);
      block.classList.toggle('is-selected', nowSelected);
      selBadge.textContent = nowSelected ? '✓ 已选' : '○ 点击勾选';
      updateDetailButtons();
    });

    elChatInner.appendChild(block);
  }

  elChatScroll.scrollTop = 0;
  updateDetailButtons();
}

function applyPanelPayload(payload) {
  if (!payload) return;
  if (typeof payload.localOnly === 'boolean') state.localOnly = payload.localOnly;
  if (typeof payload.localHostname === 'string') state.localHostname = payload.localHostname;
  if (payload.local) state.local = payload.local;
  else if (Array.isArray(payload.projects)) {
    state.local = { projects: payload.projects, threads: payload.threads || [], stats: payload.stats };
  }
  if (Array.isArray(payload.remoteGroups)) state.remoteGroups = payload.remoteGroups;
  if (Array.isArray(payload.managedHosts)) state.managedHosts = payload.managedHosts;
  if (Array.isArray(payload.availableHosts)) state.availableHosts = payload.availableHosts;
  if (typeof payload.focusProjectKey === 'string') state.focusProjectKey = payload.focusProjectKey;
  if (payload.source) state.source = payload.source;
  if (typeof payload.query === 'string') {
    state.query = payload.query;
    elSearchInput.value = payload.query;
    elSearchClear.classList.toggle('show', Boolean(payload.query));
  }
  if (typeof payload.includeCommentary === 'boolean') state.includeCommentary = payload.includeCommentary;

  initPrefsOnce(payload);
  renderTopHeader();
  renderTree();
  renderHostsModal();

  // Auto-sync never-synced enabled remote hosts cleanly in background (non-blocking)
  if (!state.localOnly) {
    for (const rg of state.remoteGroups) {
      const h = rg.host;
      if (!h.hasCache && !h.lastError && !state.autoSyncTriggered.has(h.id)) {
        state.autoSyncTriggered.add(h.id);
        syncSingleHost(h.id, h.label);
      }
    }
  }
}

async function fetchList({ deepSearch = false, persist = false } = {}) {
  state.loadingList = true;
  if (persist) persistPrefs();
  try {
    const res = await callTool('app_list_threads', {
      source: state.source,
      query: state.query.trim() || undefined,
      deepSearch,
      limit: 200,
    });
    state.loadingList = false;
    applyPanelPayload(res.structuredContent);
  } catch (err) {
    state.loadingList = false;
    showToast('读取失败: ' + (err?.message || err));
  }
}

async function openThread(thread) {
  state.selectedUid = thread.uid;
  state.checkedTurns.clear();
  state.selectMode = false;
  state.loadingDetail = true;
  state.detail = null;
  renderTree();
  renderDetail();

  try {
    const res = await callTool('app_read_thread', {
      hostId: thread.hostId || 'local',
      source: thread.source,
      id: thread.id,
      includeCommentary: state.includeCommentary,
      mode: 'full',
      maxChars: 36000,
    });
    state.loadingDetail = false;
    state.detail = res.structuredContent;
    renderDetail();
  } catch (err) {
    state.loadingDetail = false;
    elChatInner.innerHTML = `<div class="empty-state"><div class="empty-title">读取失败</div><div class="empty-sub">${escapeHtml(err?.message || err)}</div></div>`;
  }
}

// Delegated clicks inside rendered Markdown
elChatInner.addEventListener('click', async (ev) => {
  const copyBtn = ev.target.closest('.md-copy-code');
  if (copyBtn) {
    ev.stopPropagation();
    const ok = await copyToClipboard(copyBtn.dataset.code || '');
    showToast(ok ? '已复制代码' : '复制失败');
    return;
  }
  const link = ev.target.closest('a[data-external-url]');
  if (link && state.capabilities.openLinks) {
    ev.preventDefault();
    ev.stopPropagation();
    mcpApp.openLink({ url: link.dataset.externalUrl }).catch(() => {});
  }
});

// Keyboard shortcuts
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') {
    if (state.hostsModalOpen) {
      state.hostsModalOpen = false;
      renderHostsModal();
    } else if (state.selectedUid) {
      closeDetail();
    }
  }
});

// Controls
elSourceFilter.addEventListener('click', (ev) => {
  const btn = ev.target.closest('.seg-pill');
  if (!btn) return;
  state.source = btn.dataset.source;
  renderTopHeader();
  fetchList({ deepSearch: false, persist: true });
});

elHostsBtn.addEventListener('click', () => {
  state.hostsModalOpen = true;
  renderHostsModal();
});

elCloseHostsBtn.addEventListener('click', () => {
  state.hostsModalOpen = false;
  renderHostsModal();
});

elHostsOverlay.addEventListener('click', (ev) => {
  if (ev.target === elHostsOverlay) {
    state.hostsModalOpen = false;
    renderHostsModal();
  }
});

let searchTimer = null;
elSearchInput.addEventListener('input', () => {
  state.query = elSearchInput.value;
  elSearchClear.classList.toggle('show', Boolean(state.query));
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => fetchList({ deepSearch: false }), 220);
});

elSearchInput.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') {
    clearTimeout(searchTimer);
    state.query = elSearchInput.value;
    if (state.query.trim()) {
      fetchList({ deepSearch: true });
      showToast('正在跨本机与远端搜索正文…');
    }
  }
});

elSearchClear.addEventListener('click', () => {
  elSearchInput.value = '';
  state.query = '';
  elSearchClear.classList.remove('show');
  fetchList({ deepSearch: false });
});

elRefreshBtn.addEventListener('click', async () => {
  await fetchList({ deepSearch: false });
  if (!state.localOnly) {
    for (const rg of state.remoteGroups) {
      syncSingleHost(rg.host.id, rg.host.label);
    }
  }
  showToast('已刷新');
});

elBackBtn.addEventListener('click', closeDetail);
elCloseDetailBtn.addEventListener('click', closeDetail);

elSelectModeBtn.addEventListener('click', () => {
  state.selectMode = !state.selectMode;
  elChatInner.classList.toggle('select-mode', state.selectMode);
  updateDetailButtons();
});

elCommentaryToggle.addEventListener('change', () => {
  state.includeCommentary = elCommentaryToggle.checked;
  persistPrefs();
  if (state.detail?.thread) openThread(state.detail.thread);
});

elAttachBtn.addEventListener('click', async () => {
  if (!state.detail) return;
  const t = state.detail.thread;
  const { text, turnsLabel } = buildSelectedCitation(state.detail, state.checkedTurns);
  const idx = state.attached.findIndex((x) => x.uid === t.uid);
  const item = { uid: t.uid, source: t.source, id: t.id, title: t.title, turnsLabel, citationText: text };
  if (idx >= 0) state.attached[idx] = item;
  else state.attached.push(item);

  try {
    await syncModelContext();
    renderTray();
    renderTree();
    updateDetailButtons();
    showToast('已挂载到下一条消息上下文');
  } catch (err) {
    showToast('挂载失败: ' + (err?.message || err));
  }
});

elSendRefBtn.addEventListener('click', async () => {
  if (!state.detail) return;
  const t = state.detail.thread;
  const { text } = buildSelectedCitation(state.detail, state.checkedTurns);
  const srcLabel = t.source === 'agy' ? 'AGY' : 'Codex';
  const hostArg = t.hostId && t.hostId !== 'local' ? `host="${t.hostLabel}", ` : '';

  try {
    if (state.capabilities.message) {
      if (state.capabilities.updateModelContext) {
        await mcpApp.updateModelContext({ content: [{ type: 'text', text }] });
      }
      const promptText = state.capabilities.updateModelContext
        ? `请参考我挂载的 ${srcLabel} 历史对话「${t.title}」(${t.uid || `${t.source}:${t.id}`})，简要对齐核心结论并等待我下一步指令。`
        : `请参考以下 ${srcLabel} 历史对话内容，简要对齐核心结论并等待我下一步指令：\n\n${text}`;
      const res = await mcpApp.sendMessage({
        role: 'user',
        content: [{ type: 'text', text: promptText }],
      });
      showToast(res?.isError ? '宿主拒绝了发送消息' : '已发送到当前对话');
    } else if (window.openai?.sendFollowupMessage) {
      await window.openai.sendFollowupMessage({
        prompt: `请先调用 cross_threads 的 read_thread(${hostArg}source="${t.source}", id="${t.id}") 读取我在 ${srcLabel} 的历史对话「${t.title}」，简要对齐核心结论并等待我下一步指令。`,
      });
      showToast('已发送到 Codex 对话');
    }
  } catch (err) {
    showToast('发送失败: ' + (err?.message || err));
  }
});

elCopyTextBtn.addEventListener('click', async () => {
  if (!state.detail) return;
  const { text } = buildSelectedCitation(state.detail, state.checkedTurns);
  const ok = await copyToClipboard(text);
  showToast(ok ? '已复制引用内容' : '复制失败');
});

elCopyPtrBtn.addEventListener('click', async () => {
  if (!state.detail) return;
  const t = state.detail.thread;
  const srcLabel = t.source === 'agy' ? 'AGY' : 'Codex';
  const hostArg = t.hostId && t.hostId !== 'local' ? `host="${t.hostLabel}", ` : '';
  const turnsArg =
    state.checkedTurns.size > 0
      ? `, turnIndices=[${Array.from(state.checkedTurns).sort((a, b) => a - b).join(', ')}]`
      : '';
  const ptr = `请先调用 cross_threads 的 read_thread(${hostArg}source="${t.source}", id="${t.id}"${turnsArg}) 读取我在 ${srcLabel} 的历史对话「${t.title}」，然后结合其中结论继续：`;
  const ok = await copyToClipboard(ptr);
  showToast(ok ? '已复制单行 MCP 引用指令' : '复制失败');
});

elClearTrayBtn.addEventListener('click', async () => {
  state.attached = [];
  await syncModelContext();
  renderTray();
  renderTree();
  updateDetailButtons();
  showToast('已清空挂载引用');
});

async function boot() {
  let receivedInitialResult = false;

  mcpApp.ontoolinput = () => {
    state.loadingList = true;
  };

  mcpApp.ontoolresult = (result) => {
    receivedInitialResult = true;
    state.loadingList = false;
    if (result?.structuredContent) {
      applyPanelPayload(result.structuredContent);
    } else {
      fetchList({ deepSearch: false });
    }
  };

  mcpApp.onhostcontextchanged = (ctx) => {
    if (ctx?.theme) {
      applyDocumentTheme(ctx.theme);
      document.documentElement.setAttribute('data-theme', ctx.theme);
    }
    if (ctx?.styles?.variables) {
      applyHostStyleVariables(ctx.styles.variables);
    }
  };

  await mcpApp.connect();

  const ctx = mcpApp.getHostContext();
  if (ctx?.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.setAttribute('data-theme', ctx.theme);
  }
  if (ctx?.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }

  const caps = mcpApp.getHostCapabilities();
  state.capabilities.updateModelContext = Boolean(caps?.updateModelContext);
  state.capabilities.message = Boolean(caps?.message);
  state.capabilities.openLinks = Boolean(caps?.openLinks);
  updateDetailButtons();
  renderTray();
  renderTree();

  setTimeout(() => {
    if (!receivedInitialResult && state.local.threads.length === 0) {
      fetchList({ deepSearch: false });
    }
  }, 400);
}

boot().catch((err) => {
  elTreeScroll.innerHTML = `<div class="empty-state"><div class="empty-title">初始化失败</div><div class="empty-sub">${escapeHtml(err?.message || err)}</div></div>`;
});
