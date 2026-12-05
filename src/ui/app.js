import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';
import { extractThreadLinks, formatThreadLinksSection, getPathDirname } from '../links.mjs';
import {
  buildReadThreadPointerPrompt,
  buildReloadMcpCommand,
  buildReloadMcpPrompt,
  createLatestRequestGuard,
  isServerVersionStale,
  runGuardedThreadOpen,
} from './controller.js';
import { escapeHtml, renderMarkdown } from './markdown.js';

const GENERAL_KEY = '__general__';
const INITIAL_SHOW_PER_PROJECT = 10;
const ToggleAuxPaneResultSchema = z.object({ isError: z.boolean().optional() }).passthrough();

const mcpApp = new App({ name: 'Cross Threads', version: '0.5.5' }, {}, { autoResize: false });
const detailReqGuard = createLatestRequestGuard();
const listReqGuard = createLatestRequestGuard();
const fileReqGuard = createLatestRequestGuard();

const state = {
  version: '0.5.5',
  serverVersion: '',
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
  pendingHostConfirm: null,
  allowedReadDirs: {},
  searchMeta: null,
  scanningMore: false,
  isComposing: false,
  selectedUid: '',
  selectedThreadArgs: null,
  detail: null,
  detailError: '',
  detailRenderSeq: 0,
  threadHistory: [],
  linksDrawerOpen: false,
  fileModal: {
    open: false,
    loading: false,
    error: '',
    data: null,
    mdAsSource: false,
    hostId: 'local',
    hostLabel: '本机',
    threadId: '',
    history: [],
  },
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
  exportMenuOpen: false,
  exportingFormat: '',
  pickingExportDir: false,
  exportDir: '',
  defaultExportDir: '',
  lastExport: null,
};

const $ = (id) => document.getElementById(id);
const elWorkspace = $('workspace');
const elSidebar = $('sidebar');
const elBrandHostChip = $('brandHostChip');
const elSourceFilter = $('sourceFilter');
const elHostsBtn = $('hostsBtn');
const elHostsBadge = $('hostsBadge');
const elReloadMcpBtn = $('reloadMcpBtn');
const elRefreshBtn = $('refreshBtn');
const elStaleServerBanner = $('staleServerBanner');
const elStaleServerText = $('staleServerText');
const elStaleReloadBtn = $('staleReloadBtn');
const elSearchInput = $('searchInput');
const elSearchClear = $('searchClear');
const elTreeScroll = $('treeScroll');
const elDetailEmpty = $('detailEmpty');
const elDetailContent = $('detailContent');
const elBackBtn = $('backBtn');
const elThreadNavBackBtn = $('threadNavBackBtn');
const elCloseDetailBtn = $('closeDetailBtn');
const elDetailSourceTag = $('detailSourceTag');
const elDetailTitle = $('detailTitle');
const elDetailMeta = $('detailMeta');
const elAttachBtn = $('attachBtn');
const elSendRefBtn = $('sendRefBtn');
const elSelectModeBtn = $('selectModeBtn');
const elLinksToggleBtn = $('linksToggleBtn');
const elThreadLinksPanel = $('threadLinksPanel');
const elCopyTextBtn = $('copyTextBtn');
const elCopyPtrBtn = $('copyPtrBtn');
const elExportMenuWrap = $('exportMenuWrap');
const elExportBtn = $('exportBtn');
const elExportMenu = $('exportMenu');
const elExportMenuScope = $('exportMenuScope');
const elExportDirBox = $('exportDirBox');
const elExportBrowseDirBtn = $('exportBrowseDirBtn');
const elExportProjectDirBtn = $('exportProjectDirBtn');
const elExportResetDirBtn = $('exportResetDirBtn');
const elExportDirInput = $('exportDirInput');
const elExportDirSaveBtn = $('exportDirSaveBtn');
const elExportResultBar = $('exportResultBar');
const elCommentaryToggle = $('commentaryToggle');
const elChatScroll = $('chatScroll');
const elChatInner = $('chatInner');
const elTray = $('attachedTray');
const elTrayChips = $('trayChips');
const elClearTrayBtn = $('clearTrayBtn');
const elHostsOverlay = $('hostsOverlay');
const elCloseHostsBtn = $('closeHostsBtn');
const elHostsDialogBody = $('hostsDialogBody');
const elFileOverlay = $('fileOverlay');
const elFileBackBtn = $('fileBackBtn');
const elFileHostPill = $('fileHostPill');
const elFileName = $('fileName');
const elFilePath = $('filePath');
const elFileActions = $('fileActions');
const elFileBody = $('fileBody');
const elCloseFileBtn = $('closeFileBtn');
const elToast = $('toast');

let toastTimer = null;
function showToast(msg, durationMs = 2400) {
  elToast.textContent = msg;
  elToast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => elToast.classList.remove('show'), durationMs);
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
  const selLinks = extractThreadLinks(chosen, t);
  const linksSection = formatThreadLinksSection(selLinks, t);
  if (linksSection) {
    lines.push(linksSection);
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
  const stale = isServerVersionStale(state.serverVersion, state.version);
  elReloadMcpBtn.classList.toggle('is-attention', stale);
  elStaleServerBanner.classList.toggle('open', stale);
  if (stale) {
    elStaleServerText.textContent = `服务端仍在运行 v${state.serverVersion}（已更新到 v${state.version}），需重载 MCP 后新功能生效`;
  }
}

async function triggerMcpReload() {
  const isWindows = /win/i.test(navigator.platform || navigator.userAgent || '');
  const opts = {
    localOnly: state.localOnly,
    isWindows,
    serverVersion: state.serverVersion,
    uiVersion: state.version,
    hostname: state.localHostname,
  };
  const cmd = buildReloadMcpCommand(opts);
  const prompt = buildReloadMcpPrompt(opts);

  if (state.capabilities.message) {
    try {
      const res = await mcpApp.sendMessage({
        role: 'user',
        content: [{ type: 'text', text: prompt }],
      });
      if (!res?.isError) {
        showToast('已发送一键重载 MCP 指令给当前窗口 Agent，执行完重开侧边栏即可生效', 4800);
        return;
      }
    } catch {
      // fall through to clipboard fallback
    }
  }

  const copied = await copyToClipboard(cmd);
  showToast(
    copied
      ? '已复制官方 MCP 重载命令（粘贴到 Antigravity 终端执行）；或在左侧 Customizations → Cross Threads 关闭再重新打开开关'
      : '请前往左侧 Skills & Customizations → Cross Threads 将插件关闭再重新打开即可重载 MCP',
    5500
  );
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

function renderSearchMetaBanner() {
  const hasQuery = Boolean(state.query.trim());
  if (!hasQuery || !state.searchMeta) return;
  const sm = state.searchMeta;
  const failed = sm.failedHosts || [];
  const bar = document.createElement('div');
  bar.className = 'search-meta-bar' + (failed.length ? ' has-warn' : '');

  if (sm.deepSearch) {
    const parts = [];
    if (sm.localCoverage) {
      const lc = sm.localCoverage;
      parts.push(
        `本机: 标题 ${lc.metadataScanned}/${lc.totalCandidates}，正文 ${lc.contentScannedThrough}/${lc.contentEligible}`
      );
    }
    for (const rc of sm.remoteCoverage || []) {
      parts.push(
        `${rc.hostLabel}: 标题 ${rc.metadataScanned}/${rc.totalCandidates}，正文 ${rc.contentScannedThrough}/${rc.contentEligible}`
      );
    }
    if (parts.length) {
      const scope = document.createElement('div');
      scope.textContent = `深度搜索范围 · ${parts.join(' ｜ ')}`;
      bar.appendChild(scope);
    }
    if (failed.length) {
      const warn = document.createElement('div');
      warn.className = 'search-meta-warn';
      warn.textContent = `⚠ 远端搜索失败（未纳入结果）：${failed.map((f) => `${f.hostLabel} (${f.error})`).join('；')}`;
      bar.appendChild(warn);
    }
    const hasMoreMetaBtn = Boolean(sm.hasMoreMetadata && Number.isInteger(sm.nextMetaOffset));
    const hasMoreBodyBtn = Boolean(
      sm.hasMoreContent &&
      (Number.isInteger(sm.nextScanOffset) ||
        (sm.nextHostScanOffsets && Object.keys(sm.nextHostScanOffsets).length > 0))
    );
    if (hasMoreMetaBtn || hasMoreBodyBtn) {
      const acts = document.createElement('div');
      acts.className = 'search-meta-actions';
      if (hasMoreMetaBtn) {
        const metaBtn = document.createElement('button');
        metaBtn.type = 'button';
        metaBtn.className = 'btn';
        metaBtn.disabled = state.scanningMore;
        metaBtn.textContent = state.scanningMore ? '正在加载更多命中…' : '加载更多标题命中';
        metaBtn.addEventListener('click', () => {
          fetchList({
            deepSearch: true,
            metaOffset: sm.nextMetaOffset,
            append: true,
          });
        });
        acts.appendChild(metaBtn);
      }
      if (hasMoreBodyBtn) {
        const moreBtn = document.createElement('button');
        moreBtn.type = 'button';
        moreBtn.className = 'btn';
        moreBtn.disabled = state.scanningMore;
        moreBtn.textContent = state.scanningMore ? '正在扫描更早对话…' : '继续扫描更早正文';
        moreBtn.addEventListener('click', () => {
          fetchList({
            deepSearch: true,
            scanOffset: Number.isInteger(sm.nextScanOffset) ? sm.nextScanOffset : 0,
            hostScanOffsets: sm.nextHostScanOffsets || null,
            skipMetadata: Boolean(sm.nextScanRequiresSkipMetadata),
            append: true,
          });
        });
        acts.appendChild(moreBtn);
      }
      bar.appendChild(acts);
    }
  } else {
    const row = document.createElement('div');
    row.className = 'search-meta-actions';
    const hint = document.createElement('span');
    hint.textContent = '当前仅匹配标题与摘要，按 Enter 可扫描正文。';
    const deepBtn = document.createElement('button');
    deepBtn.type = 'button';
    deepBtn.className = 'btn';
    deepBtn.textContent = '深度搜索正文';
    deepBtn.addEventListener('click', () => fetchList({ deepSearch: true }));
    row.appendChild(hint);
    row.appendChild(deepBtn);
    bar.appendChild(row);
  }

  elTreeScroll.appendChild(bar);
}

function renderTree() {
  elSidebar.classList.toggle('can-quick-attach', state.capabilities.updateModelContext);
  elTreeScroll.innerHTML = '';

  const attachedSet = new Set(state.attached.map((a) => a.uid));
  const hasQuery = Boolean(state.query.trim());
  const showHostSections = !state.localOnly && state.remoteGroups.length > 0;

  renderSearchMetaBanner();

  if (!showHostSections) {
    const rendered = renderProjectGroupsInto(elTreeScroll, state.local.projects, state.local.threads, {
      hasQuery,
      attachedSet,
    });
    if (rendered === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      const hasMore = Boolean(state.searchMeta?.hasMoreContent || state.searchMeta?.hasMoreMetadata);
      empty.innerHTML = hasQuery
        ? `<div class="empty-title">${hasMore ? '当前已扫范围内未命中' : '没有找到匹配对话'}</div><div class="empty-sub">${state.searchMeta?.deepSearch ? (hasMore ? '可点击上方按钮继续加载或向历史深处搜索' : '已完成全量标题与正文扫描') : '按 Enter 可执行全正文深度搜索'}</div>`
        : '<div class="empty-title">暂无本地对话</div>';
      elTreeScroll.appendChild(empty);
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
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const hasWarnOrMore = Boolean(
      state.searchMeta?.hasMoreContent ||
      state.searchMeta?.hasMoreMetadata ||
      (state.searchMeta?.failedHosts || []).length > 0
    );
    empty.innerHTML = `<div class="empty-title">${hasWarnOrMore ? '当前已扫范围内未命中' : '本机与远端均无匹配对话'}</div><div class="empty-sub">${state.searchMeta?.deepSearch ? (hasWarnOrMore ? '请注意上方未扫描范围或失败主机提示' : '已完成全量标题与正文扫描') : '按 Enter 可跨本机与远端执行全正文深度搜索'}</div>`;
    elTreeScroll.appendChild(empty);
  }
}

function renderHostsModal() {
  elHostsOverlay.classList.toggle('open', state.hostsModalOpen);
  if (!state.hostsModalOpen) {
    state.pendingHostConfirm = null;
    return;
  }

  // Snapshot in-progress modal form drafts & focus so background host syncs never wipe user input
  const prevActive = document.activeElement;
  const draft = {
    customTarget: elHostsDialogBody.querySelector('#customTargetInput')?.value ?? '',
    customLabel: elHostsDialogBody.querySelector('#customLabelInput')?.value ?? '',
    allowHost: elHostsDialogBody.querySelector('#allowHostSelect')?.value ?? '',
    allowDir: elHostsDialogBody.querySelector('#allowDirInput')?.value ?? '',
    focusId:
      prevActive && elHostsDialogBody.contains(prevActive) && prevActive.id
        ? prevActive.id
        : '',
    selStart: typeof prevActive?.selectionStart === 'number' ? prevActive.selectionStart : null,
    selEnd: typeof prevActive?.selectionEnd === 'number' ? prevActive.selectionEnd : null,
  };

  elHostsDialogBody.innerHTML = '';

  // Section 1: Managed remote hosts (enabled & disabled)
  const sec1 = document.createElement('div');
  sec1.innerHTML = `<div class="hosts-sec-title"><span>已管理的 SSH 远端主机 (${state.managedHosts.length})</span><span style="font-weight:400;color:var(--fg-3)">部署/卸载与移除均需二次确认</span></div>`;

  if (state.managedHosts.length === 0) {
    const p = document.createElement('div');
    p.style.cssText = 'font-size:12px;color:var(--fg-3);padding:4px 0 8px;';
    p.textContent = '尚未接入任何远端主机，可从下方 ~/.ssh/config 列表一键接入。';
    sec1.appendChild(p);
  }

  for (const h of state.managedHosts) {
    const isEnabled = h.enabled !== false;
    const isSyncing = state.syncingHosts.has(h.id);
    const isDeploying = state.deployingHosts.has(h.id);
    const card = document.createElement('div');
    card.className = 'host-card' + (isEnabled ? '' : ' is-disabled');

    const top = document.createElement('div');
    top.className = 'host-card-top';
    top.innerHTML = `
      <span class="host-card-name">${escapeHtml(h.label)}</span>
      <span class="host-card-sub">${escapeHtml(h.id)}</span>
      ${!isEnabled ? '<span class="pill-mini pill-disabled">已禁用（禁止读取/连接）</span>' : ''}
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
            enabled: isEnabled,
          });
          if (res.structuredContent?.panel) applyHostActionPanel(res.structuredContent.panel);
          showToast(`已切换 ${h.label} 的连接别名为 ${sel.value}`);
        } catch (err) {
          showToast('切换失败: ' + (err?.message || err));
        }
      });
      row.appendChild(lbl);
      row.appendChild(sel);
    }

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'btn';
    toggleBtn.disabled = isSyncing || isDeploying;
    toggleBtn.textContent = isEnabled ? '禁用' : '启用';
    toggleBtn.title = isEnabled ? '禁用后所有读取、搜索与文件访问都会拒绝此主机' : '重新启用此远端主机';
    toggleBtn.addEventListener('click', async () => {
      try {
        state.pendingHostConfirm = null;
        const res = await callTool('app_manage_hosts', {
          action: 'update',
          hostId: h.id,
          sshAlias: h.sshAlias,
          label: h.label,
          enabled: !isEnabled,
        });
        if (res.structuredContent?.panel) applyHostActionPanel(res.structuredContent.panel);
        showToast(isEnabled ? `已禁用远端主机 ${h.label}` : `已启用远端主机 ${h.label}`);
      } catch (err) {
        showToast('更新状态失败: ' + (err?.message || err));
      }
    });
    row.appendChild(toggleBtn);

    const syncBtn = document.createElement('button');
    syncBtn.type = 'button';
    syncBtn.className = 'btn';
    syncBtn.disabled = isSyncing || !isEnabled;
    syncBtn.textContent = isSyncing ? '同步中…' : '同步索引';
    syncBtn.addEventListener('click', () => syncSingleHost(h.id, h.label));
    row.appendChild(syncBtn);

    const deployBtn = document.createElement('button');
    deployBtn.type = 'button';
    deployBtn.className = 'btn btn-primary';
    deployBtn.disabled = isDeploying || !isEnabled;
    deployBtn.textContent = isDeploying
      ? '部署中…'
      : (h.remotePluginVersion ? '更新远端插件' : '一键部署远端插件');
    deployBtn.title = '将该插件部署到远端主机的 ~/.gemini/config/plugins/ 与 ~/.codex/config.toml（需确认）';
    deployBtn.addEventListener('click', () => {
      state.pendingHostConfirm = { action: 'deploy', host: h };
      renderHostsModal();
    });
    row.appendChild(deployBtn);

    if (h.remotePluginVersion) {
      const unBtn = document.createElement('button');
      unBtn.type = 'button';
      unBtn.className = 'btn btn-danger-ghost';
      unBtn.disabled = isDeploying || !isEnabled;
      unBtn.textContent = '卸载远端';
      unBtn.addEventListener('click', () => {
        state.pendingHostConfirm = { action: 'uninstall', host: h };
        renderHostsModal();
      });
      row.appendChild(unBtn);
    }

    const rmBtn = document.createElement('button');
    rmBtn.type = 'button';
    rmBtn.className = 'btn btn-danger-ghost';
    rmBtn.style.marginLeft = 'auto';
    rmBtn.textContent = '移除';
    rmBtn.addEventListener('click', () => {
      state.pendingHostConfirm = { action: 'remove', host: h };
      renderHostsModal();
    });
    row.appendChild(rmBtn);

    card.appendChild(top);
    card.appendChild(row);

    // Inline confirmation bar for sensitive/destructive host actions
    if (state.pendingHostConfirm && state.pendingHostConfirm.host?.id === h.id) {
      const act = state.pendingHostConfirm.action;
      const box = document.createElement('div');
      box.className = 'host-confirm-box';
      const desc = document.createElement('div');
      if (act === 'deploy') {
        desc.textContent = `确认在远端「${h.label}」(${h.sshAlias}) 部署/更新 Cross Threads 插件？该操作会通过 SSH 写入远端 ~/.gemini/config/plugins/cross-threads/、~/.codex/skills/cross-threads/，并更新 ~/.codex/config.toml 中的 [mcp_servers.cross_threads] 配置块。`;
      } else if (act === 'uninstall') {
        desc.textContent = `确认从远端「${h.label}」(${h.sshAlias}) 卸载 Cross Threads 插件？该操作会删除远端 ~/.gemini/config/plugins/cross-threads/、~/.codex/skills/cross-threads/，并安全移除 ~/.codex/config.toml 中的 [mcp_servers.cross_threads] 配置块（其他 MCP 配置保持不变）。`;
      } else {
        desc.textContent = `确认从本地侧边栏移除远端主机「${h.label}」(${h.sshAlias}) 并清除本地缓存？（不会删除远端服务器上的数据或插件）`;
      }
      const actions = document.createElement('div');
      actions.className = 'host-confirm-actions';
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'btn';
      cancelBtn.textContent = '取消';
      cancelBtn.addEventListener('click', () => {
        state.pendingHostConfirm = null;
        renderHostsModal();
      });
      const okBtn = document.createElement('button');
      okBtn.type = 'button';
      okBtn.className = act === 'deploy' ? 'btn btn-primary' : 'btn btn-danger';
      okBtn.textContent = act === 'deploy' ? '确认部署' : (act === 'uninstall' ? '确认卸载' : '确认移除');
      okBtn.addEventListener('click', async () => {
        state.pendingHostConfirm = null;
        if (act === 'deploy') await deployHost(h);
        else if (act === 'uninstall') await uninstallHost(h);
        else await removeHostConfirmed(h);
      });
      actions.appendChild(cancelBtn);
      actions.appendChild(okBtn);
      box.appendChild(desc);
      box.appendChild(actions);
      card.appendChild(box);
    }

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
          if (res.structuredContent?.panel) applyHostActionPanel(res.structuredContent.panel);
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
      form.querySelector('#customTargetInput').value = '';
      form.querySelector('#customLabelInput').value = '';
      if (res.structuredContent?.panel) applyHostActionPanel(res.structuredContent.panel);
      showToast(res.structuredContent?.ok ? `已添加并同步 ${label || target}` : `已添加 ${label || target}（${res.structuredContent?.error || '待同步'}）`);
    } catch (err) {
      showToast('添加失败: ' + (err?.message || err));
      renderHostsModal();
    }
  });
  sec3.appendChild(form);
  elHostsDialogBody.appendChild(sec3);

  // Section 4: Per-host model file-read directory allowlist
  const sec4 = document.createElement('div');
  sec4.className = 'allowlist-sec';
  sec4.innerHTML = `<div class="hosts-sec-title"><span>模型允许读取的额外目录白名单</span><span style="font-weight:400;color:var(--fg-3)">已索引项目目录与 Artifact 目录默认放行</span></div>`;
  const hostChoices = [
    { id: 'local', label: '本机 (local)' },
    ...state.managedHosts.filter((h) => h.enabled !== false).map((h) => ({ id: h.id, label: `${h.label} (${h.sshAlias})` })),
  ];
  const allowMap = state.allowedReadDirs || {};
  const chipsWrap = document.createElement('div');
  chipsWrap.className = 'allowlist-chips';
  let chipCount = 0;
  for (const hc of hostChoices) {
    for (const dir of allowMap[hc.id] || []) {
      chipCount++;
      const chip = document.createElement('span');
      chip.className = 'allowlist-chip';
      const txt = document.createElement('span');
      txt.textContent = `${hc.id === 'local' ? '本机' : hc.label.split(' ')[0]}: ${dir}`;
      txt.title = `${hc.label} → ${dir}`;
      const del = document.createElement('button');
      del.type = 'button';
      del.textContent = '×';
      del.title = '从白名单移除';
      del.addEventListener('click', async () => {
        const nextMap = { ...allowMap };
        nextMap[hc.id] = (nextMap[hc.id] || []).filter((d) => d !== dir);
        if (!nextMap[hc.id].length) delete nextMap[hc.id];
        try {
          const saved = await callTool('app_save_prefs', { allowedReadDirs: nextMap });
          state.allowedReadDirs = saved.structuredContent?.allowedReadDirs || nextMap;
          renderHostsModal();
          showToast('已更新允许读取目录白名单');
        } catch (err) {
          showToast('更新白名单失败: ' + (err?.message || err));
        }
      });
      chip.appendChild(txt);
      chip.appendChild(del);
      chipsWrap.appendChild(chip);
    }
  }
  if (chipCount === 0) {
    const hint = document.createElement('div');
    hint.style.cssText = 'font-size:11.5px;color:var(--fg-3);';
    hint.textContent = '暂无额外白名单目录（如需让模型读取项目目录之外的论文/报告目录，可在此添加）。';
    sec4.appendChild(hint);
  } else {
    sec4.appendChild(chipsWrap);
  }

  const allowForm = document.createElement('form');
  allowForm.className = 'custom-host-form';
  const hostSel = document.createElement('select');
  hostSel.id = 'allowHostSelect';
  hostSel.className = 'host-alias-select';
  for (const hc of hostChoices) {
    const opt = document.createElement('option');
    opt.value = hc.id;
    opt.textContent = hc.label;
    hostSel.appendChild(opt);
  }
  const dirInput = document.createElement('input');
  dirInput.id = 'allowDirInput';
  dirInput.type = 'text';
  dirInput.className = 'host-text-input';
  dirInput.placeholder = '输入目录路径，如 E:\\papers 或 /data/reports';
  dirInput.style.cssText = 'flex:1.5;min-width:170px';
  const addDirBtn = document.createElement('button');
  addDirBtn.type = 'submit';
  addDirBtn.className = 'btn';
  addDirBtn.textContent = '+ 添加目录';
  allowForm.appendChild(hostSel);
  allowForm.appendChild(dirInput);
  allowForm.appendChild(addDirBtn);
  allowForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const targetHostId = hostSel.value || 'local';
    const rawDir = dirInput.value.trim();
    if (!rawDir) return;
    const nextMap = { ...allowMap };
    nextMap[targetHostId] = Array.from(new Set([...(nextMap[targetHostId] || []), rawDir]));
    try {
      const saved = await callTool('app_save_prefs', { allowedReadDirs: nextMap });
      state.allowedReadDirs = saved.structuredContent?.allowedReadDirs || nextMap;
      dirInput.value = '';
      renderHostsModal();
      showToast(`已将目录加入 ${targetHostId === 'local' ? '本机' : targetHostId} 读取白名单`);
    } catch (err) {
      showToast('添加白名单失败: ' + (err?.message || err));
    }
  });
  sec4.appendChild(allowForm);
  elHostsDialogBody.appendChild(sec4);

  // Restore any in-progress form values & focus captured before re-render
  const restoredTarget = elHostsDialogBody.querySelector('#customTargetInput');
  const restoredLabel = elHostsDialogBody.querySelector('#customLabelInput');
  if (restoredTarget && draft.customTarget) restoredTarget.value = draft.customTarget;
  if (restoredLabel && draft.customLabel) restoredLabel.value = draft.customLabel;
  if (draft.allowHost && Array.from(hostSel.options).some((o) => o.value === draft.allowHost)) {
    hostSel.value = draft.allowHost;
  }
  if (draft.allowDir) dirInput.value = draft.allowDir;
  if (draft.focusId) {
    const toFocus = elHostsDialogBody.querySelector(`#${draft.focusId}`);
    if (toFocus) {
      toFocus.focus();
      if (draft.selStart !== null && typeof toFocus.setSelectionRange === 'function') {
        try {
          toFocus.setSelectionRange(draft.selStart, draft.selEnd ?? draft.selStart);
        } catch {}
      }
    }
  }
}

async function removeHostConfirmed(host) {
  try {
    const res = await callTool('app_manage_hosts', { action: 'remove', hostId: host.id, confirmed: true });
    if (res.structuredContent?.panel) applyHostActionPanel(res.structuredContent.panel);
    showToast(`已移除 ${host.label}`);
  } catch (err) {
    showToast('移除失败: ' + (err?.message || err));
  }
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
    if (sc?.panel) applyHostActionPanel(sc.panel);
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
    const res = await callTool('app_manage_hosts', { action: 'deploy', hostId: host.id, confirmed: true });
    state.deployingHosts.delete(host.id);
    const sc = res.structuredContent;
    if (sc?.panel) applyHostActionPanel(sc.panel);
    if (sc?.ok) showToast(`✓ 已部署到 ${host.label}；若远端窗口已打开，请在远端刷新 MCP 服务后生效`, 4200);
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
    const res = await callTool('app_manage_hosts', { action: 'uninstall', hostId: host.id, confirmed: true });
    state.deployingHosts.delete(host.id);
    if (res.structuredContent?.panel) applyHostActionPanel(res.structuredContent.panel);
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
    dot.className = 'dot ' + (item.source === 'agy' ? 'dot-agy' : (item.source === 'codex' ? 'dot-codex' : 'dot-warn'));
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
  elExportBtn.disabled = !hasDetail || Boolean(state.exportingFormat);

  elSelectModeBtn.classList.toggle('btn-active', state.selectMode);
  elSelectModeBtn.textContent = state.selectMode
    ? (count > 0 ? `已选 ${count} 条 · 完成` : '退出勾选')
    : '勾选轮次';

  elExportBtn.classList.toggle('btn-active', state.exportMenuOpen && hasDetail);
  if (state.exportingFormat) {
    const labelMap = { markdown: 'Markdown', html: 'HTML', pdf: 'PDF' };
    elExportBtn.textContent = `导出 ${labelMap[state.exportingFormat] || ''} 中…`;
  } else {
    elExportBtn.textContent = count > 0 ? `导出已选 (${count}) ▾` : '导出 ▾';
  }

  if (hasDetail) {
    const totalCount = (state.detail.turns || []).length;
    const commSuffix = state.includeCommentary ? ' · 含过程说明' : '';
    elExportMenuScope.textContent =
      count > 0
        ? `将导出已勾选的 ${count} 条消息${commSuffix}`
        : `将导出全部 ${totalCount} 条消息${commSuffix}`;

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

function syncExportDirControls({ syncInput = true } = {}) {
  const effectiveDir = state.exportDir || state.defaultExportDir || '';
  elExportDirInput.placeholder = state.defaultExportDir || '默认导出目录';
  elExportDirInput.title = effectiveDir || '默认导出目录';
  if (syncInput && document.activeElement !== elExportDirInput) {
    elExportDirInput.value = state.exportDir || '';
  }
  elExportBrowseDirBtn.style.display = state.localOnly ? 'none' : '';
  elExportBrowseDirBtn.disabled = state.pickingExportDir;
  elExportBrowseDirBtn.textContent = state.pickingExportDir ? '选择中…' : '浏览…';
  elExportResetDirBtn.style.display = state.exportDir ? '' : 'none';

  const curThread = state.detail?.thread;
  const isSameHostProject = Boolean(
    curThread?.projectPath && (!curThread.hostId || curThread.hostId === 'local')
  );
  elExportProjectDirBtn.style.display = isSameHostProject ? '' : 'none';
  if (isSameHostProject) {
    elExportProjectDirBtn.title = `设为当前项目目录: ${curThread.projectPath}`;
  }
}

async function saveExportDir(rawDir, { silent = false } = {}) {
  const trimmed = String(rawDir ?? '').trim();
  const res = await callTool('app_save_prefs', { exportDir: trimmed });
  const saved = res?.structuredContent;
  state.exportDir = typeof saved?.exportDir === 'string' ? saved.exportDir : trimmed;
  syncExportDirControls({ syncInput: true });
  if (!silent) {
    showToast(
      state.exportDir ? `导出目录已设为: ${state.exportDir}` : '已恢复默认导出目录',
      3000
    );
  }
  return state.exportDir;
}

async function pickExportDirNative() {
  if (state.pickingExportDir) return;
  state.pickingExportDir = true;
  syncExportDirControls({ syncInput: false });
  try {
    const initialDir = elExportDirInput.value.trim() || state.exportDir || state.defaultExportDir || '';
    const res = await callTool('app_pick_export_dir', { initialDir, save: true });
    const sc = res?.structuredContent;
    if (sc?.ok && !sc.cancelled && sc.path) {
      state.exportDir = sc.path;
      syncExportDirControls({ syncInput: true });
      showToast(`导出目录已设为: ${sc.path}`, 3200);
    } else if (sc?.error) {
      showToast(sc.error, 4000);
    }
  } catch (err) {
    const info = classifyExportError(err);
    showToast(info.isStaleMcp ? info.message : String(err?.message || err), 4500);
  } finally {
    state.pickingExportDir = false;
    syncExportDirControls({ syncInput: false });
  }
}

function setExportMenuOpen(open) {
  state.exportMenuOpen = Boolean(open && state.detail && !state.exportingFormat);
  elExportMenu.classList.toggle('open', state.exportMenuOpen);
  if (state.exportMenuOpen) {
    syncExportDirControls({ syncInput: true });
    const rect = elExportBtn.getBoundingClientRect();
    const spaceRight = window.innerWidth - rect.left;
    elExportMenu.classList.toggle('align-right', spaceRight < 300 && rect.right > 260);
  }
  updateDetailButtons();
}

function classifyExportError(err) {
  const raw = String(err?.message || err || '未知错误');
  if (/MCP error 7\b|PERMISSION_DENIED|Unknown tool|Tool\s+app_\w+\s+not found|MCP error -32601/i.test(raw)) {
    return {
      isStaleMcp: true,
      message: '当前窗口仍在运行旧版 MCP 服务进程（未加载导出工具），点击右侧「一键重载 MCP」或在左侧 Customizations → Cross Threads 关闭再打开即可生效。',
    };
  }
  return { isStaleMcp: false, message: raw };
}

function renderExportResultBar() {
  const exp = state.lastExport;
  const activeUid = state.detail?.thread?.uid || '';
  if (!exp || !activeUid || exp.threadUid !== activeUid) {
    elExportResultBar.classList.remove('open', 'is-error');
    elExportResultBar.innerHTML = '';
    return;
  }

  elExportResultBar.classList.add('open');
  elExportResultBar.classList.toggle('is-error', Boolean(exp.error));
  elExportResultBar.innerHTML = '';

  const info = document.createElement('div');
  info.className = 'export-result-info';

  const actions = document.createElement('div');
  actions.className = 'export-result-actions';

  if (exp.error) {
    info.textContent = `导出失败：${exp.error}`;
    info.title = exp.error;
    elExportResultBar.appendChild(info);

    if (exp.isStaleMcp) {
      const reloadBtn = document.createElement('button');
      reloadBtn.type = 'button';
      reloadBtn.className = 'btn btn-primary';
      reloadBtn.textContent = '一键重载 MCP';
      reloadBtn.addEventListener('click', () => triggerMcpReload());
      actions.appendChild(reloadBtn);
    }

    if (exp.format === 'pdf' && /未检测到可用的 PDF 渲染引擎/.test(exp.error)) {
      const htmlFallbackBtn = document.createElement('button');
      htmlFallbackBtn.type = 'button';
      htmlFallbackBtn.className = 'btn btn-primary';
      htmlFallbackBtn.textContent = '改导出独立 HTML';
      htmlFallbackBtn.addEventListener('click', () => exportCurrentThread('html'));
      actions.appendChild(htmlFallbackBtn);
    }

    const dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.className = 'btn btn-ghost';
    dismissBtn.textContent = '×';
    dismissBtn.title = '关闭提示';
    dismissBtn.addEventListener('click', () => {
      state.lastExport = null;
      renderExportResultBar();
    });
    actions.appendChild(dismissBtn);
    elExportResultBar.appendChild(actions);
    return;
  }

  info.title = exp.path;
  const fmtLabel = exp.format === 'markdown' ? 'Markdown' : exp.format.toUpperCase();
  info.textContent = `✓ 已导出 ${fmtLabel}：${exp.filename} (${formatFileSize(exp.size)})`;
  elExportResultBar.appendChild(info);

  if (exp.fileUri && exp.format !== 'html') {
    const agyOpenBtn = document.createElement('button');
    agyOpenBtn.type = 'button';
    agyOpenBtn.className = state.localOnly ? 'btn btn-primary' : 'btn';
    agyOpenBtn.textContent = '在 AGY 打开';
    agyOpenBtn.title = '在 Antigravity 侧边栏独立标签页中打开';
    agyOpenBtn.addEventListener('click', () => openFileInAgySidePane(exp.fileUri));
    actions.appendChild(agyOpenBtn);
  }

  if (!state.localOnly) {
    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'btn btn-primary';
    openBtn.textContent = '打开';
    openBtn.addEventListener('click', async () => {
      try {
        await callTool('app_open_local_target', { mode: 'open', target: exp.path });
        showToast('已调用系统默认程序打开');
      } catch (err) {
        showToast(String(err?.message || err), 3600);
      }
    });
    actions.appendChild(openBtn);

    const revealBtn = document.createElement('button');
    revealBtn.type = 'button';
    revealBtn.className = 'btn';
    revealBtn.textContent = '显示位置';
    revealBtn.addEventListener('click', async () => {
      try {
        await callTool('app_open_local_target', { mode: 'reveal', target: exp.path });
        showToast('已在文件资源管理器中定位');
      } catch (err) {
        showToast(String(err?.message || err), 3600);
      }
    });
    actions.appendChild(revealBtn);
  }

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'btn';
  copyBtn.textContent = '复制路径';
  copyBtn.addEventListener('click', async () => {
    const ok = await copyToClipboard(exp.path);
    showToast(ok ? '已复制导出路径' : '复制失败');
  });
  actions.appendChild(copyBtn);

  const dismissBtn = document.createElement('button');
  dismissBtn.type = 'button';
  dismissBtn.className = 'btn btn-ghost';
  dismissBtn.textContent = '×';
  dismissBtn.title = '关闭提示';
  dismissBtn.addEventListener('click', () => {
    state.lastExport = null;
    renderExportResultBar();
  });
  actions.appendChild(dismissBtn);

  elExportResultBar.appendChild(actions);
}

async function exportCurrentThread(format) {
  if (!state.detail?.thread || state.exportingFormat) return;
  const t = state.detail.thread;
  const turnIndices =
    state.checkedTurns.size > 0
      ? Array.from(state.checkedTurns).sort((a, b) => a - b)
      : undefined;

  // If user typed a custom export directory in the dropdown without clicking Apply, persist it first
  const draftDir = elExportDirInput.value.trim();
  if (draftDir !== (state.exportDir || '')) {
    try {
      await saveExportDir(draftDir, { silent: true });
    } catch (err) {
      showToast(`导出目录无效: ${err?.message || err}`, 4000);
      return;
    }
  }

  state.exportMenuOpen = false;
  elExportMenu.classList.remove('open');
  state.exportingFormat = format;
  updateDetailButtons();
  if (format === 'pdf') {
    showToast('正在排版并生成 PDF…');
  }

  try {
    const res = await callTool('app_export_thread', {
      hostId: t.hostId || 'local',
      source: t.source,
      id: t.id,
      format,
      turnIndices,
      includeCommentary: state.includeCommentary,
    });
    state.exportingFormat = '';
    const exported = res.structuredContent;
    if (exported?.ok) {
      state.lastExport = { ...exported, threadUid: t.uid };
      renderExportResultBar();
      showToast(`已导出 ${exported.filename}`);
    }
    updateDetailButtons();
  } catch (err) {
    state.exportingFormat = '';
    const info = classifyExportError(err);
    state.lastExport = { ok: false, format, error: info.message, isStaleMcp: info.isStaleMcp, threadUid: t.uid };
    renderExportResultBar();
    updateDetailButtons();
    showToast('导出失败: ' + info.message, 4500);
  }
}

function resolveCachedThread(source, threadId, hostId = 'local') {
  if (!threadId) return null;
  const pool = (!hostId || hostId === 'local')
    ? (state.local?.threads || [])
    : ((state.remoteGroups || []).find((g) => g.host?.id === hostId)?.threads || []);
  return pool.find((t) => t.id === threadId && (!source || t.source === source)) || null;
}

function formatFileSize(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function closeDetail() {
  detailReqGuard.invalidate();
  state.detailRenderSeq += 1;
  state.loadingDetail = false;
  state.selectedUid = '';
  state.selectedThreadArgs = null;
  state.detail = null;
  state.detailError = '';
  state.threadHistory = [];
  state.linksDrawerOpen = false;
  state.exportMenuOpen = false;
  state.lastExport = null;
  state.selectMode = false;
  state.checkedTurns.clear();
  elExportMenu.classList.remove('open');
  renderExportResultBar();
  renderDetail();
  renderTree();
}

function renderThreadLinksPanel() {
  const links = state.detail?.links;
  const files = links?.files || [];
  const threads = links?.threads || [];
  const urls = links?.urls || [];
  const total = files.length + threads.length + urls.length;

  elLinksToggleBtn.style.display = total > 0 ? '' : 'none';
  elLinksToggleBtn.textContent = `🔗 链接 (${total})`;
  elLinksToggleBtn.classList.toggle('btn-active', state.linksDrawerOpen && total > 0);
  elThreadLinksPanel.classList.toggle('open', state.linksDrawerOpen && total > 0);

  if (!state.linksDrawerOpen || total === 0) {
    elThreadLinksPanel.innerHTML = '';
    return;
  }

  const hostId = state.detail?.thread?.hostId || 'local';
  const html = [];

  if (threads.length > 0) {
    const chips = threads.map((t) => {
      const cached = resolveCachedThread(t.source, t.threadId, hostId);
      const label = cached?.title || t.label || t.threadId.slice(0, 8);
      return `<button type="button" class="md-link-pill md-thread-pill" data-link-kind="thread" data-thread-source="${escapeHtml(t.source)}" data-thread-id="${escapeHtml(t.threadId)}" title="跳转到关联对话: ${escapeHtml(label)}">${escapeHtml(label)}</button>`;
    });
    html.push(`<div><div class="links-group-title">关联对话 (${threads.length})</div><div class="links-chip-wrap">${chips.join('')}</div></div>`);
  }

  if (files.length > 0) {
    const chips = files.map((f) => {
      const lineText = f.startLine
        ? (f.endLine && f.endLine !== f.startLine ? `L${f.startLine}-${f.endLine}` : `L${f.startLine}`)
        : (f.page ? `P.${f.page}` : '');
      const badge = lineText ? `<span class="md-line-badge">${escapeHtml(lineText)}</span>` : '';
      const targetWithAnchor = f.startLine
        ? `${f.path}#L${f.startLine}${f.endLine && f.endLine !== f.startLine ? `-L${f.endLine}` : ''}`
        : (f.page ? `${f.path}#page=${f.page}` : f.path);
      return `<button type="button" class="md-link-pill md-file-pill" data-link-kind="file" data-link-target="${escapeHtml(targetWithAnchor)}" data-link-path="${escapeHtml(f.path)}" data-link-uri="${escapeHtml(f.fileUri || '')}" data-link-line="${f.startLine || ''}" data-link-end-line="${f.endLine || ''}" data-link-page="${f.page || ''}" title="${escapeHtml(f.path)}"><span class="md-pill-label">${escapeHtml(f.label || f.basename)}</span>${badge}</button>`;
    });
    html.push(`<div><div class="links-group-title">附带文件 / 目录 (${files.length})</div><div class="links-chip-wrap">${chips.join('')}</div></div>`);
  }

  if (urls.length > 0) {
    const chips = urls.map((u) => {
      const shortLabel = u.label && u.label !== u.url ? u.label : u.url.replace(/^https?:\/\//i, '').slice(0, 48);
      return `<a class="md-link-pill" href="${escapeHtml(u.url)}" data-link-kind="web" data-external-url="${escapeHtml(u.url)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(u.url)}" style="text-decoration:none"><span class="md-pill-label">${escapeHtml(shortLabel)}</span><span class="md-ext-arrow">↗</span></a>`;
    });
    html.push(`<div><div class="links-group-title">外部网页 (${urls.length})</div><div class="links-chip-wrap">${chips.join('')}</div></div>`);
  }

  elThreadLinksPanel.innerHTML = html.join('');
}

function buildTurnBlockElement(turn, { isAgy, mdOptions }) {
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
    bubble.innerHTML = renderMarkdown(turn.text || '', mdOptions);
    block.appendChild(bubble);
  } else {
    const body = document.createElement('div');
    body.className = 'msg-assistant-body';
    body.innerHTML = renderMarkdown(turn.text || '', mdOptions);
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

  return block;
}

function renderDetail() {
  state.detailRenderSeq += 1;
  const renderSeq = state.detailRenderSeq;

  if (!state.selectedUid) {
    elWorkspace.classList.remove('viewing-detail');
    elDetailEmpty.style.display = 'flex';
    elDetailContent.style.display = 'none';
    elThreadNavBackBtn.classList.remove('show');
    elLinksToggleBtn.style.display = 'none';
    elThreadLinksPanel.classList.remove('open');
    return;
  }

  elWorkspace.classList.add('viewing-detail');
  elDetailEmpty.style.display = 'none';
  elDetailContent.style.display = 'flex';
  elChatInner.classList.toggle('select-mode', state.selectMode);
  elThreadNavBackBtn.classList.toggle('show', state.threadHistory.length > 0);
  if (state.threadHistory.length > 0) {
    const prev = state.threadHistory[state.threadHistory.length - 1];
    elThreadNavBackBtn.title = `返回上一条对话：${prev.title || prev.id}`;
  }

  if (state.loadingDetail) {
    elDetailSourceTag.textContent = '';
    elDetailTitle.textContent = '正在读取对话…';
    elDetailMeta.textContent = '';
    elLinksToggleBtn.style.display = 'none';
    elThreadLinksPanel.classList.remove('open');
    elExportMenu.classList.remove('open');
    state.exportMenuOpen = false;
    renderExportResultBar();
    elChatInner.innerHTML = '<div class="empty-state"><div class="empty-sub">正在加载对话记录…</div></div>';
    updateDetailButtons();
    return;
  }

  if (state.detailError || !state.detail) {
    elDetailSourceTag.textContent = '';
    elDetailTitle.textContent = '读取失败';
    elDetailMeta.textContent = '';
    elLinksToggleBtn.style.display = 'none';
    elThreadLinksPanel.classList.remove('open');
    elExportMenu.classList.remove('open');
    state.exportMenuOpen = false;
    renderExportResultBar();
    elChatInner.innerHTML = `<div class="empty-state"><div class="empty-title">读取失败</div><div class="empty-sub">${escapeHtml(state.detailError || '未知错误')}</div></div>`;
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
  renderExportResultBar();
  renderThreadLinksPanel();
  elChatInner.innerHTML = '';

  const mdOptions = {
    projectPath: thread.projectPath || '',
    threadCwd: thread.threadCwd || thread.projectPath || '',
    resolveThreadTitle: (src, tid) => resolveCachedThread(src, tid, thread.hostId || 'local')?.title || '',
  };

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

  const CHUNK_SIZE = 25;
  const firstFrag = document.createDocumentFragment();
  const initialEnd = Math.min(turns.length, CHUNK_SIZE);
  for (let i = 0; i < initialEnd; i++) {
    firstFrag.appendChild(buildTurnBlockElement(turns[i], { isAgy, mdOptions }));
  }
  elChatInner.appendChild(firstFrag);
  elChatScroll.scrollTop = 0;
  updateDetailButtons();

  if (turns.length > CHUNK_SIZE) {
    let cursor = CHUNK_SIZE;
    const appendChunk = () => {
      if (state.detailRenderSeq !== renderSeq) return;
      const frag = document.createDocumentFragment();
      const end = Math.min(turns.length, cursor + CHUNK_SIZE);
      for (let i = cursor; i < end; i++) {
        frag.appendChild(buildTurnBlockElement(turns[i], { isAgy, mdOptions }));
      }
      elChatInner.appendChild(frag);
      cursor = end;
      if (cursor < turns.length) {
        requestAnimationFrame(appendChunk);
      }
    };
    requestAnimationFrame(appendChunk);
  }
}

function applyHostActionPanel(payload) {
  if (!payload) return;
  if (typeof payload.version === 'string') state.serverVersion = payload.version;
  if (typeof payload.localOnly === 'boolean') state.localOnly = payload.localOnly;
  if (typeof payload.localHostname === 'string') state.localHostname = payload.localHostname;
  if (Array.isArray(payload.managedHosts)) state.managedHosts = payload.managedHosts;
  if (Array.isArray(payload.availableHosts)) state.availableHosts = payload.availableHosts;
  if (typeof payload.exportDir === 'string') state.exportDir = payload.exportDir;
  if (typeof payload.defaultExportDir === 'string') state.defaultExportDir = payload.defaultExportDir;
  if (payload.allowedReadDirs && typeof payload.allowedReadDirs === 'object') {
    state.allowedReadDirs = payload.allowedReadDirs;
  }

  const hasActiveQuery = Boolean(state.query.trim());
  if (!hasActiveQuery) {
    if (payload.local) state.local = payload.local;
    if (Array.isArray(payload.remoteGroups)) state.remoteGroups = payload.remoteGroups;
  } else if (Array.isArray(payload.remoteGroups)) {
    // Preserve active search hits while updating host status/metadata & reflecting added/removed/disabled hosts
    const prevByHost = new Map((state.remoteGroups || []).map((g) => [g.host.id, g]));
    state.remoteGroups = payload.remoteGroups.map((rg) => {
      const prev = prevByHost.get(rg.host.id);
      return prev
        ? { ...rg, threads: prev.threads || [] }
        : { ...rg, threads: [] };
    });
  }

  syncExportDirControls({ syncInput: true });
  renderTopHeader();
  renderTree();
  renderHostsModal();
}

function applyPanelPayload(payload, { syncSearchInput = false } = {}) {
  if (!payload) return;
  if (typeof payload.version === 'string') state.serverVersion = payload.version;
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
  if (
    syncSearchInput &&
    typeof payload.query === 'string' &&
    document.activeElement !== elSearchInput &&
    !state.isComposing
  ) {
    state.query = payload.query;
    elSearchInput.value = payload.query;
    elSearchClear.classList.toggle('show', Boolean(payload.query));
  }
  if (typeof payload.includeCommentary === 'boolean') state.includeCommentary = payload.includeCommentary;
  if (typeof payload.exportDir === 'string') state.exportDir = payload.exportDir;
  if (typeof payload.defaultExportDir === 'string') state.defaultExportDir = payload.defaultExportDir;
  if (payload.allowedReadDirs && typeof payload.allowedReadDirs === 'object') {
    state.allowedReadDirs = payload.allowedReadDirs;
  }
  state.searchMeta = payload.searchMeta || null;

  initPrefsOnce(payload);
  syncExportDirControls({ syncInput: true });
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

function mergeUniqueThreads(prev = [], next = []) {
  const seen = new Set(prev.map((t) => t.uid));
  const out = [...prev];
  for (const t of next) {
    if (!seen.has(t.uid)) {
      seen.add(t.uid);
      out.push(t);
    }
  }
  return out;
}

async function fetchList({
  deepSearch = false,
  persist = false,
  scanOffset = 0,
  hostScanOffsets = null,
  metaOffset = 0,
  skipMetadata = false,
  append = false,
} = {}) {
  const reqToken = listReqGuard.next();
  state.loadingList = true;
  if (append) {
    state.scanningMore = true;
    renderTree();
  }
  if (persist) persistPrefs();
  try {
    const callArgs = {
      ...(state.prefsLoaded ? { source: state.source } : {}),
      query: state.query.trim() || undefined,
      deepSearch,
      limit: 200,
      ...(scanOffset > 0 ? { scanOffset } : {}),
      ...(hostScanOffsets && Object.keys(hostScanOffsets).length > 0 ? { hostScanOffsets } : {}),
      ...(metaOffset > 0 ? { metaOffset } : {}),
      ...(skipMetadata ? { skipMetadata: true } : {}),
    };
    const res = await callTool('app_list_threads', callArgs);
    if (!listReqGuard.isCurrent(reqToken)) return;
    state.loadingList = false;
    state.scanningMore = false;
    const sc = res.structuredContent;
    if (append && sc) {
      const mergedLocal = mergeUniqueThreads(state.local?.threads || [], sc.local?.threads || []);
      sc.local = { ...(sc.local || state.local), threads: mergedLocal };
      const prevByHost = new Map((state.remoteGroups || []).map((g) => [g.host.id, g.threads || []]));
      for (const rg of sc.remoteGroups || []) {
        rg.threads = mergeUniqueThreads(prevByHost.get(rg.host.id) || [], rg.threads || []);
      }
    }
    applyPanelPayload(sc);
  } catch (err) {
    if (!listReqGuard.isCurrent(reqToken)) return;
    state.loadingList = false;
    state.scanningMore = false;
    renderTree();
    showToast('读取失败: ' + (err?.message || err));
  }
}

async function openThread(thread, { preserveHistory = false } = {}) {
  await runGuardedThreadOpen({
    state,
    guard: detailReqGuard,
    thread,
    preserveHistory,
    callReadThread: (args) => callTool('app_read_thread', args),
    onStateChange: () => {
      renderTree();
      renderDetail();
    },
    onError: (err) => {
      elChatInner.innerHTML = `<div class="empty-state"><div class="empty-title">读取失败</div><div class="empty-sub">${escapeHtml(err?.message || err)}</div></div>`;
    },
  });
}

async function openLinkedThread(source, threadId) {
  const curThread = state.detail?.thread;
  const hostId = curThread?.hostId || 'local';
  const hostLabel = curThread?.hostLabel || '本机';
  if (curThread && (curThread.id !== threadId || (source && curThread.source !== source))) {
    state.threadHistory.push({
      uid: curThread.uid,
      hostId,
      hostLabel,
      source: curThread.source,
      id: curThread.id,
      title: curThread.title,
    });
    if (state.threadHistory.length > 20) state.threadHistory.shift();
  }
  const cached = resolveCachedThread(source, threadId, hostId);
  await openThread(
    cached || {
      hostId,
      hostLabel,
      source: source || undefined,
      id: threadId,
    },
    { preserveHistory: true }
  );
}

async function navigateBackThread() {
  if (!state.threadHistory.length) return;
  const prev = state.threadHistory.pop();
  await openThread(prev, { preserveHistory: true });
}

async function openExternalUrl(url) {
  if (!url) return;
  // 1. Standard MCP Apps openLink (works in AGY aux_pane & global, and spec-compliant hosts)
  if (state.capabilities.openLinks) {
    try {
      const res = await mcpApp.openLink({ url });
      if (!res?.isError) return;
    } catch {
      // fall through
    }
  }
  // 2. Codex Desktop host API
  if (window.openai?.openExternal) {
    try {
      await window.openai.openExternal({ href: url });
      return;
    } catch {
      // fall through
    }
  }
  // 3. Local workstation OS browser opener (never run on headless remote --local-only servers)
  if (!state.localOnly) {
    try {
      await callTool('app_open_local_target', { mode: 'url', target: url });
      showToast('已在默认浏览器打开链接');
      return;
    } catch {
      // fall through
    }
  }
  // 4. Fallback: try window.open and copy URL so the user is never stuck
  try {
    window.open(url, '_blank', 'noopener,noreferrer');
  } catch {}
  const ok = await copyToClipboard(url);
  showToast(ok ? '已复制链接到剪贴板' : '当前宿主不支持直接跳转该链接');
}

async function openFileInAgySidePane(fileUri) {
  if (!fileUri) return false;
  try {
    const res = await mcpApp.request(
      {
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'fileView', uri: fileUri },
      },
      ToggleAuxPaneResultSchema
    );
    if (res?.isError) {
      showToast('当前视图无 AGY 侧栏，已保留内置预览');
      return false;
    }
    showToast('已在 AGY 侧边栏打开');
    return true;
  } catch {
    showToast('当前宿主不支持 AGY 侧栏打开，请使用内置预览或系统打开');
    return false;
  }
}

function closeFileModal() {
  fileReqGuard.invalidate();
  state.fileModal.open = false;
  state.fileModal.loading = false;
  state.fileModal.error = '';
  state.fileModal.data = null;
  state.fileModal.history = [];
  renderFileModal();
}

async function openLinkedFile(opts = {}) {
  const reqToken = fileReqGuard.next();
  const fm = state.fileModal;
  const curThread = state.detail?.thread;
  const hostId = opts.hostId || (fm.open ? fm.hostId : curThread?.hostId) || 'local';
  const hostLabel = opts.hostLabel || (fm.open ? fm.hostLabel : curThread?.hostLabel) || '本机';
  const threadId = opts.threadId ?? (fm.open ? fm.threadId : curThread?.uid) ?? '';

  if (opts.pushHistory !== false && fm.open && fm.data?.path && fm.data.path !== opts.target) {
    fm.history.push({
      target: fm.data.path,
      hostId: fm.hostId,
      hostLabel: fm.hostLabel,
      threadId: fm.threadId,
      baseDir: fm.data.dirPath || '',
      startLine: fm.data.startLine || undefined,
      page: fm.data.page || undefined,
    });
    if (fm.history.length > 20) fm.history.shift();
  } else if (!fm.open) {
    fm.history = [];
  }

  fm.open = true;
  fm.loading = true;
  fm.error = '';
  fm.hostId = hostId;
  fm.hostLabel = hostLabel;
  fm.threadId = threadId;
  fm.mdAsSource = typeof opts.mdAsSource === 'boolean' ? opts.mdAsSource : false;
  renderFileModal();

  try {
    const res = await callTool('app_read_linked_file', {
      hostId,
      threadId: threadId || undefined,
      target: opts.target,
      baseDir: opts.baseDir || undefined,
      startLine: opts.startLine || undefined,
      endLine: opts.endLine || undefined,
      page: opts.page || undefined,
      renderImage: Boolean(opts.renderImage),
      maxChars: opts.maxChars || 32000,
    });
    if (!fileReqGuard.isCurrent(reqToken) || !fm.open) return;
    fm.loading = false;
    fm.data = res.structuredContent;
    if (typeof opts.mdAsSource !== 'boolean' && fm.data?.kind === 'markdown' && fm.data?.highlightStartLine) {
      fm.mdAsSource = true;
    }
    fm.error = '';
    renderFileModal();
  } catch (err) {
    if (!fileReqGuard.isCurrent(reqToken) || !fm.open) return;
    fm.loading = false;
    fm.data = null;
    fm.error = String(err?.message || err);
    renderFileModal();
  }
}

async function navigateBackFile() {
  const fm = state.fileModal;
  if (!fm.history.length) return;
  const prev = fm.history.pop();
  await openLinkedFile({ ...prev, pushHistory: false });
}

async function attachLinkedFileToContext(fileData) {
  if (!fileData || !state.capabilities.updateModelContext) return;
  const uid = `file:${fileData.hostId || 'local'}:${fileData.path}`;
  const item = {
    uid,
    source: 'file',
    id: fileData.path,
    title: fileData.basename || fileData.path,
    turnsLabel: fileData.hostId && fileData.hostId !== 'local' ? fileData.hostLabel : '文件',
    citationText: fileData.formattedForAgent || `[跨对话附带文件]\n路径: ${fileData.path}\n\n${fileData.content || ''}`,
  };
  const idx = state.attached.findIndex((x) => x.uid === uid);
  if (idx >= 0) state.attached[idx] = item;
  else state.attached.push(item);

  try {
    await syncModelContext();
    renderTray();
    showToast(`已挂载文件「${item.title}」到当前对话`);
  } catch (err) {
    showToast('挂载失败: ' + (err?.message || err));
  }
}

function renderFileModal() {
  const fm = state.fileModal;
  elFileOverlay.classList.toggle('open', fm.open);
  if (!fm.open) return;

  elFileBackBtn.classList.toggle('show', fm.history.length > 0);
  const isRemote = fm.hostId && fm.hostId !== 'local';
  elFileHostPill.textContent = isRemote ? `🌐 ${fm.hostLabel}` : '本机';
  elFileHostPill.classList.toggle('remote', Boolean(isRemote));

  if (fm.loading) {
    elFileName.textContent = '正在读取附带文件…';
    elFilePath.textContent = '';
    elFileActions.innerHTML = '';
    elFileBody.innerHTML = '<div class="empty-state"><div class="empty-sub">正在只读拉取文件内容…</div></div>';
    return;
  }

  if (fm.error || !fm.data) {
    elFileName.textContent = '无法读取文件';
    elFilePath.textContent = '';
    elFileActions.innerHTML = '';
    elFileBody.innerHTML = `<div class="empty-state"><div class="empty-title">读取失败</div><div class="empty-sub">${escapeHtml(fm.error || '未知错误')}</div></div>`;
    return;
  }

  const d = fm.data;
  const isLocalFile = !d.hostId || d.hostId === 'local';
  const hostArg = !isLocalFile ? `host="${d.hostLabel || d.hostId}", ` : '';
  elFileName.textContent = d.basename || d.path;
  elFilePath.textContent = [
    d.path,
    d.size ? formatFileSize(d.size) : '',
    d.totalLines ? `共 ${d.totalLines} 行` : '',
    d.totalPages ? `共 ${d.totalPages} 页` : '',
  ].filter(Boolean).join(' · ');
  elFilePath.title = d.path;

  // Build action toolbar
  elFileActions.innerHTML = '';
  const addBtn = (label, cls, onClick, title = '') => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn ' + cls;
    b.textContent = label;
    if (title) b.title = title;
    b.addEventListener('click', onClick);
    elFileActions.appendChild(b);
    return b;
  };

  if (isLocalFile && d.fileUri && d.kind !== 'directory') {
    addBtn('在 AGY 侧栏打开', 'btn-primary', () => openFileInAgySidePane(d.fileUri), '通过 AGY fileView 在侧边栏独立标签页打开');
  }

  if (!state.localOnly && isLocalFile && d.kind !== 'directory') {
    addBtn('系统打开', '', async () => {
      try {
        await callTool('app_open_local_target', { mode: 'open', target: d.path });
        showToast('已调用系统默认程序打开');
      } catch (err) {
        showToast(String(err?.message || err));
      }
    }, '使用系统默认阅读器打开文档/PDF/图片');
  }

  if (!state.localOnly && isLocalFile) {
    addBtn('显示位置', '', async () => {
      try {
        await callTool('app_open_local_target', { mode: 'reveal', target: d.path });
      } catch (err) {
        showToast(String(err?.message || err));
      }
    }, '在文件资源管理器中定位');
  }

  if (state.capabilities.updateModelContext) {
    addBtn('+ 引用到对话', isLocalFile ? '' : 'btn-primary', () => attachLinkedFileToContext(d), '将此文件内容挂载到下一条消息上下文');
  }

  addBtn('复制路径', '', async () => {
    const ok = await copyToClipboard(d.path);
    showToast(ok ? '已复制路径' : '复制失败');
  });

  addBtn('复制读取指令', '', async () => {
    const lineArg = d.highlightStartLine ? `, startLine=${d.highlightStartLine}` : '';
    const cmd = `请调用 cross_threads 的 read_linked_file(${hostArg}target=${JSON.stringify(d.path)}${lineArg}) 读取该附带文件并结合上下文分析：`;
    const ok = await copyToClipboard(cmd);
    showToast(ok ? '已复制 Agent 文件读取指令' : '复制失败');
  }, '复制单行 read_linked_file MCP 指令供 Agent 追踪访问');

  if (d.kind === 'markdown') {
    const toggleBtn = addBtn(fm.mdAsSource ? '切换渲染视图' : '查看源码', '', () => {
      fm.mdAsSource = !fm.mdAsSource;
      renderFileModal();
    });
    toggleBtn.style.marginLeft = 'auto';
  }

  // Render body by file kind
  elFileBody.innerHTML = '';

  if (d.kind === 'directory') {
    const list = document.createElement('div');
    list.className = 'dir-list';
    const parent = getPathDirname(d.path);
    if (parent && parent !== d.path) {
      const up = document.createElement('button');
      up.type = 'button';
      up.className = 'dir-row';
      up.innerHTML = `<span>⬆️</span><span class="dir-row-name">.. (上级目录)</span><span class="dir-row-size">${escapeHtml(parent)}</span>`;
      up.addEventListener('click', () => openLinkedFile({ target: parent, hostId: fm.hostId, hostLabel: fm.hostLabel }));
      list.appendChild(up);
    }
    for (const ent of d.entries || []) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'dir-row';
      const icon = ent.kind === 'dir' ? '📁' : (ent.ext === '.pdf' ? '📕' : '📄');
      row.innerHTML = `<span>${icon}</span><span class="dir-row-name">${escapeHtml(ent.name)}</span><span class="dir-row-size">${ent.kind === 'dir' ? '目录' : formatFileSize(ent.size)}</span>`;
      row.addEventListener('click', () => openLinkedFile({ target: ent.path, hostId: fm.hostId, hostLabel: fm.hostLabel }));
      list.appendChild(row);
    }
    elFileBody.appendChild(list);
    return;
  }

  if (d.kind === 'image') {
    if (d.imageDataUrl) {
      elFileBody.innerHTML = `<div class="file-img-wrap"><img src="${escapeHtml(d.imageDataUrl)}" alt="${escapeHtml(d.basename)}" /></div>`;
    } else {
      elFileBody.innerHTML = `<div class="empty-state"><div class="empty-title">图片体积较大 (${formatFileSize(d.size)})</div><div class="empty-sub">超出内联预览上限（2 MB），请点击上方「在 AGY 侧栏打开」或「系统打开」查看原图。</div></div>`;
    }
    return;
  }

  if (d.kind === 'pdf') {
    const curPage = Math.max(1, Number(d.page) | 0);
    const totalPages = Number.isInteger(Number(d.totalPages)) && Number(d.totalPages) > 0 ? Number(d.totalPages) : null;
    const pager = document.createElement('div');
    pager.className = 'file-pager';
    pager.style.paddingTop = '0';
    pager.style.paddingBottom = '10px';

    if (curPage > 1) {
      const prevBtn = document.createElement('button');
      prevBtn.type = 'button';
      prevBtn.className = 'btn';
      prevBtn.textContent = '← 上一页';
      prevBtn.addEventListener('click', () =>
        openLinkedFile({ target: d.path, hostId: fm.hostId, hostLabel: fm.hostLabel, page: curPage - 1, renderImage: Boolean(d.imageDataUrl), pushHistory: false })
      );
      pager.appendChild(prevBtn);
    }

    const pageInfo = document.createElement('span');
    pageInfo.textContent = totalPages ? `第 ${curPage} / ${totalPages} 页` : `第 ${curPage} 页`;
    pager.appendChild(pageInfo);

    if (!totalPages || curPage < totalPages) {
      const nextBtn = document.createElement('button');
      nextBtn.type = 'button';
      nextBtn.className = 'btn';
      nextBtn.textContent = '下一页 →';
      nextBtn.addEventListener('click', () =>
        openLinkedFile({ target: d.path, hostId: fm.hostId, hostLabel: fm.hostLabel, page: curPage + 1, renderImage: Boolean(d.imageDataUrl), pushHistory: false })
      );
      pager.appendChild(nextBtn);
    }

    if (!d.imageDataUrl) {
      const renderBtn = document.createElement('button');
      renderBtn.type = 'button';
      renderBtn.className = 'btn';
      renderBtn.textContent = '🖼️ 渲染页面图像';
      renderBtn.addEventListener('click', () =>
        openLinkedFile({ target: d.path, hostId: fm.hostId, hostLabel: fm.hostLabel, page: curPage, renderImage: true, pushHistory: false })
      );
      pager.appendChild(renderBtn);
    }
    elFileBody.appendChild(pager);

    if (d.imageDataUrl) {
      const imgWrap = document.createElement('div');
      imgWrap.className = 'file-img-wrap';
      imgWrap.innerHTML = `<img src="${escapeHtml(d.imageDataUrl)}" alt="Page ${curPage}" />`;
      elFileBody.appendChild(imgWrap);
    }

    if (d.content) {
      const pre = document.createElement('pre');
      pre.className = 'pdf-text-pre';
      pre.textContent = d.content;
      elFileBody.appendChild(pre);
    } else if (!d.imageDataUrl) {
      const note = document.createElement('div');
      note.className = 'empty-state';
      note.innerHTML = '<div class="empty-title">未提取到 PDF 文本</div><div class="empty-sub">当前主机未安装 PDF 解析器（PyMuPDF / pypdf / pdftotext），或该 PDF 为纯图像。本地 PDF 可直接点击上方「在 AGY 侧栏打开」或「系统打开」。</div>';
      elFileBody.appendChild(note);
    }
    return;
  }

  if (d.kind === 'binary') {
    elFileBody.innerHTML = `<div class="empty-state"><div class="empty-title">二进制文件 (${escapeHtml(d.ext || 'binary')} · ${formatFileSize(d.size)})</div><div class="empty-sub">无法以纯文本预览。本机文件可点击上方「显示位置」或「复制路径」。</div></div>`;
    return;
  }

  // Markdown rendered mode
  if (d.kind === 'markdown' && !fm.mdAsSource) {
    const mdDiv = document.createElement('div');
    mdDiv.className = 'file-md-body';
    mdDiv.innerHTML = renderMarkdown(d.content || '', {
      baseDir: d.dirPath || '',
      projectPath: d.dirPath || '',
      resolveThreadTitle: (src, tid) => resolveCachedThread(src, tid, fm.hostId || 'local')?.title || '',
    });
    elFileBody.appendChild(mdDiv);
  } else {
    // Line-numbered text / code view
    const lines = String(d.content || '').split('\n');
    const startLn = Math.max(1, Number(d.startLine) | 0);
    const hlStart = Math.max(0, Number(d.highlightStartLine) | 0);
    const hlEnd = Math.max(0, Number(d.highlightEndLine) | 0) || hlStart;
    const rowsHtml = lines.map((lineText, idx) => {
      const ln = startLn + idx;
      const isHl = hlStart > 0 && ln >= hlStart && ln <= hlEnd;
      return `<tr class="code-row${isHl ? ' is-highlight' : ''}" data-ln="${ln}"><td class="code-ln">${ln}</td><td class="code-txt">${escapeHtml(lineText)}</td></tr>`;
    }).join('');
    const table = document.createElement('table');
    table.className = 'code-table';
    table.innerHTML = `<tbody>${rowsHtml}</tbody>`;
    elFileBody.appendChild(table);

    if (hlStart > 0) {
      const targetRow = table.querySelector(`tr[data-ln="${hlStart}"]`);
      if (targetRow) {
        requestAnimationFrame(() => targetRow.scrollIntoView({ block: 'center' }));
      }
    }
  }

  // Pagination controls for long text/markdown files
  if ((d.startLine && d.startLine > 1) || (d.truncated && d.nextStartLine)) {
    const pager = document.createElement('div');
    pager.className = 'file-pager';
    if (d.startLine > 1) {
      const prevStart = Math.max(1, d.startLine - 200);
      const prevBtn = document.createElement('button');
      prevBtn.type = 'button';
      prevBtn.className = 'btn';
      prevBtn.textContent = `↑ 查看前文 (从 L${prevStart})`;
      prevBtn.addEventListener('click', () =>
        openLinkedFile({ target: d.path, hostId: fm.hostId, hostLabel: fm.hostLabel, startLine: prevStart, mdAsSource: fm.mdAsSource, pushHistory: false })
      );
      pager.appendChild(prevBtn);
    }
    const info = document.createElement('span');
    info.textContent = `当前显示 L${d.startLine}-L${d.endLine} / 共 ${d.totalLines} 行`;
    pager.appendChild(info);
    if (d.truncated && d.nextStartLine) {
      const nextBtn = document.createElement('button');
      nextBtn.type = 'button';
      nextBtn.className = 'btn';
      nextBtn.textContent = `↓ 加载后续 (从 L${d.nextStartLine})`;
      nextBtn.addEventListener('click', () =>
        openLinkedFile({ target: d.path, hostId: fm.hostId, hostLabel: fm.hostLabel, startLine: d.nextStartLine, mdAsSource: fm.mdAsSource, pushHistory: false })
      );
      pager.appendChild(nextBtn);
    }
    elFileBody.appendChild(pager);
  }
}

async function handleRichLinkClick(ev, { baseDir = '' } = {}) {
  const copyBtn = ev.target.closest('.md-copy-code');
  if (copyBtn) {
    ev.stopPropagation();
    const ok = await copyToClipboard(copyBtn.dataset.code || '');
    showToast(ok ? '已复制代码' : '复制失败');
    return;
  }

  const copyPill = ev.target.closest('[data-link-kind="copy"]');
  if (copyPill) {
    ev.preventDefault();
    ev.stopPropagation();
    const txt = copyPill.dataset.copyText || '';
    const ok = await copyToClipboard(txt);
    showToast(ok ? `已复制 ${txt}` : '复制失败');
    return;
  }

  const threadBtn = ev.target.closest('[data-link-kind="thread"]');
  if (threadBtn) {
    ev.preventDefault();
    ev.stopPropagation();
    if (state.fileModal.open) closeFileModal();
    await openLinkedThread(threadBtn.dataset.threadSource || '', threadBtn.dataset.threadId || '');
    return;
  }

  const fileBtn = ev.target.closest('[data-link-kind="file"]');
  if (fileBtn) {
    ev.preventDefault();
    ev.stopPropagation();
    const target = fileBtn.dataset.linkTarget || fileBtn.dataset.linkPath || '';
    const page = Math.max(0, Number(fileBtn.dataset.linkPage) | 0);
    await openLinkedFile({
      target,
      ...(page > 0 ? { page } : {}),
      baseDir: baseDir || state.detail?.thread?.threadCwd || state.detail?.thread?.projectPath || '',
    });
    return;
  }

  const webLink = ev.target.closest('a[data-external-url]');
  if (webLink) {
    ev.preventDefault();
    ev.stopPropagation();
    await openExternalUrl(webLink.dataset.externalUrl);
  }
}

// Delegated clicks inside rendered Markdown, Links Drawer, and File Preview Modal
elChatInner.addEventListener('click', (ev) => handleRichLinkClick(ev));
elThreadLinksPanel.addEventListener('click', (ev) => handleRichLinkClick(ev));
elFileBody.addEventListener('click', (ev) =>
  handleRichLinkClick(ev, { baseDir: state.fileModal.data?.dirPath || '' })
);

document.addEventListener('click', (ev) => {
  if (state.exportMenuOpen && elExportMenuWrap && !elExportMenuWrap.contains(ev.target)) {
    setExportMenuOpen(false);
  }
});

// Keyboard shortcuts
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') {
    if (state.exportMenuOpen) {
      setExportMenuOpen(false);
    } else if (state.fileModal.open) {
      closeFileModal();
    } else if (state.hostsModalOpen) {
      state.hostsModalOpen = false;
      renderHostsModal();
    } else if (state.selectedUid) {
      closeDetail();
    }
  }
});

// Controls
elThreadNavBackBtn.addEventListener('click', navigateBackThread);
elLinksToggleBtn.addEventListener('click', () => {
  state.linksDrawerOpen = !state.linksDrawerOpen;
  renderThreadLinksPanel();
});
elFileBackBtn.addEventListener('click', navigateBackFile);
elCloseFileBtn.addEventListener('click', closeFileModal);
elFileOverlay.addEventListener('click', (ev) => {
  if (ev.target === elFileOverlay) closeFileModal();
});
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
elSearchInput.addEventListener('compositionstart', () => {
  state.isComposing = true;
  clearTimeout(searchTimer);
});

elSearchInput.addEventListener('compositionend', () => {
  state.isComposing = false;
  state.query = elSearchInput.value;
  elSearchClear.classList.toggle('show', Boolean(state.query));
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => fetchList({ deepSearch: false }), 220);
});

elSearchInput.addEventListener('input', (ev) => {
  if (ev.isComposing || state.isComposing) return;
  state.query = elSearchInput.value;
  elSearchClear.classList.toggle('show', Boolean(state.query));
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => fetchList({ deepSearch: false }), 220);
});

elSearchInput.addEventListener('keydown', (ev) => {
  if (ev.isComposing || state.isComposing || ev.keyCode === 229) return;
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

elReloadMcpBtn.addEventListener('click', () => triggerMcpReload());
elStaleReloadBtn.addEventListener('click', () => triggerMcpReload());

elRefreshBtn.addEventListener('click', async () => {
  const keepDeep = Boolean(state.query.trim() && state.searchMeta?.deepSearch);
  await fetchList({ deepSearch: keepDeep });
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
  const targetThread = state.detail?.thread || (state.loadingDetail ? state.selectedThreadArgs : null);
  if (targetThread) openThread(targetThread, { preserveHistory: true });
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
  const { text, turnsLabel } = buildSelectedCitation(state.detail, state.checkedTurns);
  const srcLabel = t.source === 'agy' ? 'AGY' : 'Codex';

  try {
    if (state.capabilities.message) {
      if (state.capabilities.updateModelContext) {
        // Preserve previously mounted tray items instead of overwriting the host model context
        const idx = state.attached.findIndex((x) => x.uid === t.uid);
        const item = { uid: t.uid, source: t.source, id: t.id, title: t.title, turnsLabel, citationText: text };
        if (idx >= 0) state.attached[idx] = item;
        else state.attached.push(item);
        await syncModelContext();
        renderTray();
        renderTree();
        updateDetailButtons();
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
        prompt: buildReadThreadPointerPrompt(state.detail, state.checkedTurns, {
          includeCommentary: state.includeCommentary,
          suffix: '简要对齐核心结论并等待我下一步指令。',
        }),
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
  const ptr = buildReadThreadPointerPrompt(state.detail, state.checkedTurns, {
    includeCommentary: state.includeCommentary,
  });
  const ok = await copyToClipboard(ptr);
  showToast(ok ? '已复制单行 MCP 引用指令' : '复制失败');
});

elExportBtn.addEventListener('click', (ev) => {
  ev.stopPropagation();
  if (!state.detail || state.exportingFormat) return;
  setExportMenuOpen(!state.exportMenuOpen);
});

elExportMenu.addEventListener('click', (ev) => {
  ev.stopPropagation();
  const item = ev.target.closest('[data-export-format]');
  if (!item) return;
  exportCurrentThread(item.dataset.exportFormat);
});

elExportBrowseDirBtn.addEventListener('click', (ev) => {
  ev.stopPropagation();
  pickExportDirNative();
});

elExportProjectDirBtn.addEventListener('click', async (ev) => {
  ev.stopPropagation();
  const projPath = state.detail?.thread?.projectPath || '';
  if (!projPath) return;
  try {
    await saveExportDir(projPath);
  } catch (err) {
    showToast('设置失败: ' + (err?.message || err), 3800);
  }
});

elExportResetDirBtn.addEventListener('click', async (ev) => {
  ev.stopPropagation();
  try {
    await saveExportDir('');
  } catch (err) {
    showToast('恢复默认失败: ' + (err?.message || err), 3800);
  }
});

elExportDirSaveBtn.addEventListener('click', async (ev) => {
  ev.stopPropagation();
  try {
    await saveExportDir(elExportDirInput.value);
  } catch (err) {
    showToast('导出目录无效: ' + (err?.message || err), 4000);
  }
});

elExportDirInput.addEventListener('keydown', async (ev) => {
  if (ev.key === 'Enter') {
    ev.preventDefault();
    try {
      await saveExportDir(elExportDirInput.value);
    } catch (err) {
      showToast('导出目录无效: ' + (err?.message || err), 4000);
    }
  }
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
    listReqGuard.invalidate();
    state.loadingList = false;
    if (result?.structuredContent) {
      applyPanelPayload(result.structuredContent, { syncSearchInput: true });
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
