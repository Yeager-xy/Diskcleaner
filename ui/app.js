// app.js — DiskCleaner 前端主模块（原生 ES module，无构建步骤，无外部依赖）。
//
// 所有后端调用统一走 api()；失败时用 toast 显示契约里的 error.message。
//
// ── Mock 模式（保留，便于离线调试与视觉验收）──────────────────────────────
// 在地址后加 ?mock=1 即可完全不启动 C# 后端地运行：
//   http://127.0.0.1:<port>/index.html?mock=1
// 打开后直接呈现一份完整的模拟扫描结果；点「扫描」会播放约 8 秒的 MFT/遍历进度，
// 建议清理 / 生成计划 / 执行 / 报告全流程都走模拟数据。
// 额外调试参数：
//   ?mock=1&mockfail=treemap   让 /api/treemap 返回错误，用于验证 toast 错误路径。
// Mock 数据全部在文件末尾手工构造，与 ARCH.md 的 JSON 形状一致，不会访问网络。
//
// ── 说明 ─────────────────────────────────────────────────────────────────
// /api/treemap 的 items 只有 depth 没有 parent，层级由 treemap.js 的
// nestFlatItems() 按 DFS 前序 + value 守恒推断，失败时退化为只画第一层。

import {
  nestFlatItems,
  capForest,
  TreemapView,
  tierLabel,
  TIER_ORDER,
} from './treemap.js';

const QUERY = new URLSearchParams(location.search);
const MOCK = QUERY.get('mock') === '1';
const MOCK_FAIL = QUERY.get('mockfail') || '';

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];
const ROW_HEIGHT = 30;
const MAX_RENDER_ROWS = 200;
const MAX_TREEMAP_NODES = 5000;
const PAGE_SIZE = 200;

// ═════════════════════════════ 基础工具 ═════════════════════════════

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function div(className) {
  return el('div', className);
}

function clearNode(node) {
  if (!node) return;
  while (node.firstChild) node.removeChild(node.firstChild);
}

function button(text, className, onClick) {
  const b = el('button', className || 'btn', text);
  b.type = 'button';
  if (onClick) b.addEventListener('click', onClick);
  return b;
}

function debounce(fn, ms) {
  let timer = null;
  return function () {
    const args = arguments;
    clearTimeout(timer);
    timer = setTimeout(function () { fn.apply(null, args); }, ms);
  };
}

/** 中文单位字节格式化：B/KB/MB/GB/TB，两位小数，不使用 Intl 区域格式。 */
function formatBytes(value) {
  const n = Number(value);
  if (!isFinite(n)) return '—';
  const sign = n < 0 ? '-' : '';
  let v = Math.abs(n);
  let unit = 0;
  while (v >= 1024 && unit < BYTE_UNITS.length - 1) {
    v /= 1024;
    unit++;
  }
  return sign + v.toFixed(2) + ' ' + BYTE_UNITS[unit];
}

function formatInt(value) {
  const n = Math.round(Number(value) || 0);
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function formatCompact(value) {
  const n = Number(value) || 0;
  if (n >= 100000000) return (n / 100000000).toFixed(1) + ' 亿';
  if (n >= 10000) return (n / 10000).toFixed(1) + ' 万';
  return formatInt(n);
}

function formatDuration(ms) {
  const n = Number(ms) || 0;
  if (n <= 0) return '0.0 秒';
  if (n < 60000) return (n / 1000).toFixed(1) + ' 秒';
  const total = Math.floor(n / 1000);
  return Math.floor(total / 60) + ' 分 ' + (total % 60) + ' 秒';
}

function formatDateTime(ms) {
  const n = Number(ms) || 0;
  if (!n) return '—';
  const d = new Date(n);
  if (isNaN(d.getTime())) return '—';
  const pad = function (x) { return String(x).padStart(2, '0'); };
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
    ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

function gbOf(bytes) {
  return (Number(bytes) || 0) / (1024 * 1024 * 1024);
}

function tierBadge(tier) {
  const t = tier || 'unknown';
  return el('span', 'tier-badge ' + t, tierLabel(t));
}

function sortLabel(sort, order) {
  const names = { size: '大小', name: '名称', mtime: '修改时间', files: '文件数' };
  return '按' + (names[sort] || '大小') + (order === 'asc' ? '升序' : '降序');
}

function loadingBlock(text) {
  const wrap = div('modal-loading');
  wrap.appendChild(div('spinner'));
  wrap.appendChild(el('span', null, text || '加载中…'));
  return wrap;
}

// ═════════════════════════════ API 与错误提示 ═════════════════════════════

class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code || '';
    this.status = status || 0;
  }
}

async function api(path, options) {
  const opts = options || {};
  // 已请求提权重启：后端会在 1.5 秒后退出，覆盖层展示后不再发任何请求。
  if (state.elevation && state.elevation.restarting) {
    return new Promise(function () { /* 保持挂起，等待窗口被关闭 */ });
  }
  if (MOCK) return mockApi(path, opts);

  const fetchOptions = {
    method: opts.method || 'GET',
    headers: { 'Accept': 'application/json' },
  };
  if (opts.body !== undefined) {
    fetchOptions.headers['Content-Type'] = 'application/json; charset=utf-8';
    fetchOptions.body = JSON.stringify(opts.body);
  }
  if (opts.signal) fetchOptions.signal = opts.signal;

  let response;
  try {
    response = await fetch(path, fetchOptions);
  } catch (err) {
    throw new ApiError('无法连接本地服务（DiskCleaner 进程可能已退出）', 'NETWORK', 0);
  }

  let data = null;
  try {
    data = await response.json();
  } catch (err) {
    data = null;
  }

  if (!response.ok) {
    let message = '请求失败（HTTP ' + response.status + '）';
    let code = 'HTTP_' + response.status;
    if (data && data.error) {
      if (data.error.message) message = data.error.message;
      if (data.error.code) code = data.error.code;
    }
    throw new ApiError(message, code, response.status);
  }
  if (data === null) throw new ApiError('服务返回了无法解析的数据', 'BAD_JSON', response.status);
  return data;
}

function toast(message, kind) {
  const stack = els.toasts;
  if (!stack) return;
  const type = kind || 'error';
  const item = div('toast ' + type);
  item.appendChild(el('span', 'toast-dot'));
  item.appendChild(el('div', 'toast-text', String(message || '操作失败')));
  const close = button('×', 'toast-close', function () { dismissToast(item); });
  close.setAttribute('aria-label', '关闭提示');
  item.appendChild(close);
  stack.appendChild(item);
  while (stack.children.length > 4) stack.removeChild(stack.firstChild);
  item._timer = setTimeout(function () { dismissToast(item); }, type === 'error' ? 6500 : 4200);
}

function dismissToast(item) {
  if (!item || !item.parentNode) return;
  clearTimeout(item._timer);
  item.classList.add('hide');
  setTimeout(function () { if (item.parentNode) item.parentNode.removeChild(item); }, 220);
}

function toastError(err) {
  if (!err) {
    toast('操作失败', 'error');
    return;
  }
  if (err.name === 'AbortError') return;
  toast(err.message || '操作失败', 'error');
}

// ═════════════════════════════ 状态与 DOM ═════════════════════════════

const state = {
  volumes: [],
  volume: null,
  scanned: false,
  scan: {
    running: false,
    scanId: null,
    timer: null,
    status: null,
    lastPath: '',
  },
  view: { anchor: 0, crumbs: [] },
  list: {
    id: 0,
    total: 0,
    items: [],
    sort: 'size',
    order: 'desc',
    filter: '',
    loading: false,
    seq: 0,
    cursor: -1,
    scrollRaf: 0,
  },
  treemap: { seq: 0, loading: false, hasData: false },
  detail: { node: null, seq: 0 },
  selection: new Map(),
  plan: null,
  exec: { jobId: null, timer: null, running: false, context: 'modal' },
  modal: null,
  mode: 'browse',
  elevation: {
    isAdmin: null,
    loading: false,
    requesting: false,
    restarting: false,
    probeTimer: null,
    probeDeadlineTimer: null,
    probeAbort: null,
    probeAttempts: 0,
    probeStartedAt: 0,
    probeStopped: false,
  },
  advice: { data: null, loading: false, seq: 0, error: null },
  checkup: {
    data: null,
    loading: false,
    seq: 0,
    stage: 'report',
    selection: new Map(),
    expanded: new Set(),
    keepOpen: false,
    plan: null,
    report: null,
    exec: null,
    error: null,
    stale: false,
    itemModes: new Map(),
    _renderedStage: null,
  },
  move: {
    stage: 'candidates',
    data: null,
    loading: false,
    seq: 0,
    selection: new Map(),
    target: null,
    targetPath: '',
    check: null,
    checkLoading: false,
    checkSeq: 0,
    error: null,
    jobId: null,
    timer: null,
    progress: null,
    report: null,
    prevMode: 'checkup',
    _renderedStage: null,
  },
};

const els = {};

let treemapView = null;

function cacheDom() {
  const ids = [
    'app', 'volumeSelect', 'volumeBar', 'volumeMeta', 'volumePct', 'scanBtn', 'scanLive',
    'scanPhase', 'scanElapsed', 'scanNodes', 'scanPathWrap', 'scanPath', 'scanCancelBtn',
    'unreadableChip', 'unreadableCount', 'scanSummary', 'listMeta', 'breadcrumb',
    'filterInput', 'sortSelect', 'childrenScroll', 'childrenSpacer', 'childrenRows',
    'listEmpty', 'listLoaded', 'treemapWrap', 'treemapCanvas', 'treemapEmpty',
    'treemapMeta', 'treemapHint', 'detailMeta', 'detailBody', 'selInfo', 'suggestBtn',
    'planBtn', 'modalRoot', 'toasts', 'hoverTip', 'modeChip', 'modeSwitchBtn', 'moveBtn',
    'elevationBanner', 'elevateBtn', 'elevateOverlay',
    'elevationCard', 'elevationSpinner', 'elevationTitle', 'elevationBody', 'elevationRefreshBtn',
    'checkupView', 'checkupScroll', 'checkupContent', 'checkupFoot',
    'moveView', 'moveScroll', 'moveContent', 'moveFoot',
  ];
  for (const id of ids) els[id] = document.getElementById(id);
}

// ═════════════════════════════ 顶栏：磁盘与扫描 ═════════════════════════════

async function loadVolumes(silent) {
  try {
    const volumes = await api('/api/volumes');
    state.volumes = Array.isArray(volumes) ? volumes : [];
    renderVolumes();
    return state.volumes;
  } catch (err) {
    if (!state.volumes.length) renderVolumes();
    if (!silent) toastError(err);
    throw err;
  }
}

function renderVolumes() {
  const select = els.volumeSelect;
  clearNode(select);
  if (!state.volumes.length) {
    const option = el('option', null, '未检测到磁盘');
    option.value = '';
    select.appendChild(option);
    select.disabled = true;
    state.volume = null;
    renderVolumeMeter(null);
    els.scanBtn.disabled = true;
    return;
  }
  select.disabled = state.scan.running;
  const matched = state.volume
    ? state.volumes.find(function (v) { return v.letter === state.volume.letter; })
    : null;
  state.volume = matched || state.volumes.find(function (v) { return v.isNtfs; }) || state.volumes[0];
  for (const volume of state.volumes) {
    const option = el('option', null, volume.letter + ': · ' + (volume.label || '本地磁盘'));
    option.value = volume.letter;
    select.appendChild(option);
  }
  select.value = state.volume.letter;
  els.scanBtn.disabled = state.scan.running;
  renderVolumeMeter(state.volume);
}

function renderVolumeMeter(volume) {
  if (!volume) {
    els.volumeBar.style.width = '0%';
    els.volumeBar.classList.remove('warn');
    els.volumeMeta.textContent = '—';
    els.volumePct.textContent = '—';
    els.volumeSelect.title = '';
    return;
  }
  const pct = Math.max(0, Math.min(100, Number(volume.usedPct) || 0));
  els.volumeBar.style.width = pct.toFixed(1) + '%';
  els.volumeBar.classList.toggle('warn', pct >= 90);
  els.volumeMeta.textContent = gbOf(volume.used).toFixed(2) + ' / ' + gbOf(volume.total).toFixed(2) + ' GB';
  els.volumePct.textContent = pct.toFixed(1) + '%';
  els.volumeSelect.title = volume.letter + ': ' +
    '已用 ' + formatBytes(volume.used) + ' / 共 ' + formatBytes(volume.total) +
    ' · 可用 ' + formatBytes(volume.free) + ' · ' + (volume.fs || '') +
    (volume.isNtfs ? '' : '（非 NTFS，MFT 直读不可用）');
}

function rootPathForVolume() {
  return state.volume ? state.volume.letter + ':\\' : 'C:\\';
}

// ═════════════════════════════ 管理员权限提示 ═════════════════════════════

async function loadElevation() {
  state.elevation.loading = true;
  try {
    const data = await api('/api/elevation');
    state.elevation.isAdmin = !!(data && data.isAdmin);
  } catch (err) {
    state.elevation.isAdmin = null;
  } finally {
    state.elevation.loading = false;
    renderElevation();
  }
}

function renderElevation() {
  const elevation = state.elevation;
  const show = !elevation.restarting && elevation.isAdmin === false;
  if (els.elevationBanner) els.elevationBanner.hidden = !show;
  if (els.app) els.app.classList.toggle('has-elevation-banner', show);
  if (show && els.elevateBtn) {
    els.elevateBtn.disabled = elevation.requesting;
    els.elevateBtn.textContent = elevation.requesting
      ? '正在请求管理员权限…'
      : '以管理员身份重启';
  }
}

function stopBackgroundWorkForRestart() {
  clearTimeout(state.scan.timer);
  state.scan.timer = null;
  state.scan.running = false;
  clearTimeout(state.exec.timer);
  state.exec.timer = null;
  state.exec.running = false;
  clearTimeout(state.move.timer);
  state.move.timer = null;
}

function resetElevationOverlay() {
  if (els.elevationCard) els.elevationCard.classList.remove('success');
  if (els.elevationSpinner) els.elevationSpinner.hidden = false;
  if (els.elevationTitle) els.elevationTitle.textContent = '正在切换到管理员权限…';
  if (els.elevationBody) {
    els.elevationBody.textContent = '窗口会自动刷新，无需关闭。如果系统弹出授权提示，请点「是」。';
  }
  if (els.elevationRefreshBtn) els.elevationRefreshBtn.hidden = true;
}

function stopElevationProbe() {
  const elevation = state.elevation;
  clearTimeout(elevation.probeTimer);
  elevation.probeTimer = null;
  clearTimeout(elevation.probeDeadlineTimer);
  elevation.probeDeadlineTimer = null;
  if (elevation.probeAbort) {
    try { elevation.probeAbort.abort(); } catch (err) { /* 忽略 */ }
    elevation.probeAbort = null;
  }
}

function showElevationProbeTimeout() {
  const elevation = state.elevation;
  if (elevation.probeStopped || !elevation.restarting) return;
  elevation.probeStopped = true;
  stopElevationProbe();
  if (els.elevationCard) els.elevationCard.classList.remove('success');
  if (els.elevationSpinner) els.elevationSpinner.hidden = true;
  if (els.elevationTitle) els.elevationTitle.textContent = '没有自动刷新。';
  if (els.elevationBody) {
    els.elevationBody.textContent = '请按 F5 刷新；如果页面仍无响应，请查看新打开的程序窗口。';
  }
  if (els.elevationRefreshBtn) els.elevationRefreshBtn.hidden = false;
}

function handleElevationReconnect() {
  const elevation = state.elevation;
  if (elevation.probeStopped || !elevation.restarting) return;
  elevation.probeStopped = true;
  stopElevationProbe();
  if (MOCK) {
    // mock 不真的 reload，否则会重置 mock 状态；真实环境下面会直接刷新页面。
    elevation.isAdmin = true;
    renderElevation();
    if (els.elevationCard) els.elevationCard.classList.add('success');
    if (els.elevationSpinner) els.elevationSpinner.hidden = true;
    if (els.elevationTitle) els.elevationTitle.textContent = '已切换为管理员权限';
    if (els.elevationBody) {
      els.elevationBody.textContent = '顶栏权限提示已隐藏。真实环境到这里会自动刷新页面。';
    }
    if (els.elevationRefreshBtn) els.elevationRefreshBtn.hidden = true;
    return;
  }
  location.reload();
}

async function probeElevationOnce() {
  if (MOCK) {
    // mock：前两次故意失败，模拟旧服务已退出、新服务尚未接管的空窗。
    state.elevation.probeAttempts++;
    return state.elevation.probeAttempts >= 3;
  }
  const controller = new AbortController();
  state.elevation.probeAbort = controller;
  const timer = setTimeout(function () {
    try { controller.abort(); } catch (err) { /* 忽略 */ }
  }, 2000);
  try {
    // 裸 fetch：api() 在 restarting 后会挂起，必须在这里豁免。
    const response = await fetch('/api/elevation', {
      method: 'GET',
      headers: { 'Accept': 'application/json' },
      cache: 'no-store',
      signal: controller.signal,
    });
    return response.ok;
  } catch (err) {
    return false;
  } finally {
    clearTimeout(timer);
    if (state.elevation.probeAbort === controller) state.elevation.probeAbort = null;
  }
}

async function probeElevationLoop() {
  const elevation = state.elevation;
  if (elevation.probeStopped || !elevation.restarting) return;
  const ok = await probeElevationOnce();
  if (elevation.probeStopped || !elevation.restarting) return;
  if (ok) {
    handleElevationReconnect();
    return;
  }
  if (Date.now() - elevation.probeStartedAt >= 25000) {
    showElevationProbeTimeout();
    return;
  }
  elevation.probeTimer = setTimeout(probeElevationLoop, 600);
}

function enterElevationRestart() {
  const elevation = state.elevation;
  elevation.requesting = false;
  elevation.restarting = true;
  elevation.probeAttempts = 0;
  elevation.probeStartedAt = Date.now();
  elevation.probeStopped = false;
  stopBackgroundWorkForRestart();
  stopElevationProbe();
  resetElevationOverlay();
  if (els.elevateOverlay) els.elevateOverlay.hidden = false;
  document.body.classList.add('is-elevating');
  if (els.app) {
    els.app.classList.remove('has-elevation-banner');
    els.app.setAttribute('aria-hidden', 'true');
  }
  renderElevation();
  elevation.probeDeadlineTimer = setTimeout(showElevationProbeTimeout, 25000);
  probeElevationLoop();
}

async function requestElevation() {
  if (state.elevation.requesting || state.elevation.restarting) return;
  state.elevation.requesting = true;
  renderElevation();
  try {
    const result = await api('/api/elevate', { method: 'POST', body: {} });
    if (result && result.restarting) {
      enterElevationRestart();
      return;
    }
    if (result && result.already) {
      state.elevation.isAdmin = true;
      state.elevation.requesting = false;
      renderElevation();
      toast('当前已经是管理员权限', 'success');
      return;
    }
    throw new ApiError('提权请求没有返回预期结果', 'ELEVATE_FAILED', 0);
  } catch (err) {
    state.elevation.requesting = false;
    renderElevation();
    toastError(err);
  }
}


async function startScan() {
  if (state.scan.running) return;
  if (!state.volume) {
    toast('请先选择磁盘', 'info');
    return;
  }
  try {
    const response = await api('/api/scan', {
      method: 'POST',
      body: { root: rootPathForVolume(), preferMft: state.volume.isNtfs !== false },
    });
    state.scan.scanId = response && response.scanId ? response.scanId : null;
    state.scan.running = true;
    state.scan.status = { state: 'scanning', phase: 'mft' };
    state.scan.lastPath = '';
    setScanningUI(true);
    updateEmptyTexts();
    if (state.mode === 'checkup' && state.checkup.data) {
      state.checkup.stage = 'scanning';
      renderCheckup();
    }
    scheduleScanPoll(0);
  } catch (err) {
    toastError(err);
  }
}

function handleScanAborted(message) {
  clearMoveState();
  clearCheckupState();
  state.scanned = false;
  state.scan.status = null;
  setMode('browse');
  resetView(message || null);
  updateEmptyTexts();
}

function scheduleScanPoll(delay) {
  clearTimeout(state.scan.timer);
  state.scan.timer = setTimeout(async function () {
    const scanId = state.scan.scanId;
    try {
      const queryString = scanId ? ('?scanId=' + encodeURIComponent(scanId)) : '';
      const status = await api('/api/scan/status' + queryString);
      state.scan.status = status || {};
      applyScanStatus(status || {});
      if (status && status.state === 'scanning') {
        scheduleScanPoll(400);
        return;
      }
      state.scan.running = false;
      setScanningUI(false);
      if (status && status.state === 'done') {
        await finishScan(status);
      } else if (status && status.state === 'cancelled') {
        handleScanAborted('扫描已取消，统计数据已重置，请重新扫描');
      } else if (status && status.state === 'error') {
        toast(status.error || '扫描失败', 'error');
        handleScanAborted(null);
      } else {
        handleScanAborted(null);
      }
    } catch (err) {
      state.scan.running = false;
      setScanningUI(false);
      toastError(err);
      if (state.mode === 'checkup' && state.checkup.stage === 'scanning') {
        state.checkup.stage = 'report';
        renderCheckup();
      }
      updateListMeta();
      updateEmptyTexts();
    }
  }, delay);
}

async function cancelScan() {
  if (!state.scan.running) return;
  try {
    await api('/api/scan/cancel', {
      method: 'POST',
      body: { scanId: state.scan.scanId || '' },
    });
    toast('正在取消扫描…', 'info');
  } catch (err) {
    toastError(err);
  }
}

function setScanningUI(on) {
  els.scanBtn.disabled = !!on || !state.volume;
  els.scanBtn.textContent = on ? '扫描中…' : '扫描';
  els.scanLive.hidden = !on;
  els.volumeSelect.disabled = !!on || !state.volumes.length;
  if (on) {
    els.scanSummary.hidden = true;
    els.scanLive.hidden = false;
  } else {
    state.scan.lastPath = '';
    clearNode(els.scanPath);
    els.scanPath.style.animation = 'none';
  }
}

function applyScanStatus(status) {
  if (!status) return;
  if (status.unreadable !== undefined && status.unreadable !== null) {
    els.unreadableChip.hidden = false;
    els.unreadableCount.textContent = formatInt(status.unreadable);
  }
  if (status.state === 'scanning') {
    els.scanLive.hidden = false;
    if (status.phase === 'mft') els.scanPhase.textContent = 'MFT 直读';
    else if (status.phase === 'walk') els.scanPhase.textContent = '目录遍历';
    else els.scanPhase.textContent = '扫描中';
    els.scanElapsed.textContent = formatDuration(status.elapsedMs || 0);
    els.scanNodes.textContent = formatInt(status.nodes || 0);
    setScanPath(status.currentPath || '');
  } else if (status.state === 'done') {
    els.scanSummary.hidden = false;
    els.scanSummary.textContent = '扫描完成 · ' + formatInt(status.nodes || 0) + ' 节点 · ' +
      formatDuration(status.elapsedMs || 0);
    els.scanSummary.title = '文件 ' + formatInt(status.files || 0) +
      ' · 目录 ' + formatInt(status.dirs || 0) +
      ' · 逻辑大小 ' + formatBytes(status.bytes) +
      ' · 磁盘占用 ' + formatBytes(status.allocBytes) +
      ' · 硬链接去重 ' + formatInt(status.hardlinksDeduped || 0) + ' 个（少算 ' +
      formatBytes(status.dedupedBytes || 0) + '）';
  }
}

function setScanPath(path) {
  const inner = els.scanPath;
  const wrap = els.scanPathWrap;
  if (!inner || !wrap) return;
  if (!path) {
    clearNode(inner);
    inner.style.animation = 'none';
    wrap.title = '';
    return;
  }
  if (path === state.scan.lastPath) return;
  state.scan.lastPath = path;
  clearNode(inner);
  inner.style.animation = 'none';
  inner.appendChild(el('span', null, path));
  wrap.title = path;
  requestAnimationFrame(function () {
    if (!inner.isConnected || state.scan.lastPath !== path) return;
    if (inner.scrollWidth <= wrap.clientWidth + 4) return;
    clearNode(inner);
    const suffix = '\u00A0\u00A0\u00A0\u00A0\u00A0';
    inner.appendChild(el('span', null, path + suffix));
    inner.appendChild(el('span', null, path + suffix));
    const duration = Math.max(6, Math.min(30, path.length / 7));
    inner.style.animation = 'scan-marquee ' + duration.toFixed(1) + 's linear infinite';
  });
}

async function finishScan(status, silent) {
  state.scanned = true;
  const rootPath = (status && status.root) || rootPathForVolume();
  state.view.anchor = 0;
  state.view.crumbs = [{ id: 0, name: rootPath, path: rootPath }];
  state.list.cursor = -1;
  state.list.filter = '';
  if (els.filterInput) els.filterInput.value = '';
  clearSelection();
  renderBreadcrumb();
  updateEmptyTexts();
  try {
    await loadVolumes(true);
  } catch (err) { /* 忽略：扫描结果仍可用 */ }
  await Promise.allSettled([
    loadDetail(0),
    loadChildren(0, true),
    loadTreemap(0),
  ]);
  if (state.modal) closeModal();
  if (!silent) toast('扫描完成 · 共 ' + formatInt((status && status.nodes) || 0) + ' 个节点', 'success');
  await openCheckupAfterScan();
}

async function tryRestoreScanStatus() {
  try {
    const status = await api('/api/scan/status');
    if (!status || !status.state) return;
    if (status.state === 'scanning') {
      state.scan.scanId = status.scanId || null;
      state.scan.running = true;
      setScanningUI(true);
      applyScanStatus(status);
      scheduleScanPoll(400);
    } else if (status.state === 'done') {
      applyScanStatus(status);
      state.checkup.loading = true;
      setMode('checkup');
      renderCheckup();
      await finishScan(status, true);
    }
  } catch (err) {
    // 契约要求 scanId；页面首次加载时无参探测若被拒绝，属于正常情况，静默忽略。
  }
}

// ═════════════════════════════ 面包屑与目录树 ═════════════════════════════

function renderBreadcrumb() {
  const box = els.breadcrumb;
  clearNode(box);
  const crumbs = state.view.crumbs;
  if (!crumbs.length) {
    box.appendChild(el('span', 'crumb static', state.scanned ? '根目录' : '尚未扫描'));
    return;
  }
  crumbs.forEach(function (crumb, index) {
    if (index > 0) box.appendChild(el('span', 'crumb-sep', '›'));
    if (crumb.id === null || crumb.id === undefined) {
      const span = el('span', 'crumb static', crumb.name || '…');
      span.title = crumb.path || crumb.name || '';
      box.appendChild(span);
    } else {
      const btn = el('button', 'crumb' + (index === crumbs.length - 1 ? ' current' : ''), crumb.name || '');
      btn.type = 'button';
      btn.title = crumb.path || crumb.name || '';
      btn.addEventListener('click', function () { goCrumb(index); });
      box.appendChild(btn);
    }
  });
  box.scrollLeft = box.scrollWidth;
}

function updateCrumbFromNode(node) {
  if (!node) return;
  const crumbs = state.view.crumbs;
  for (let i = crumbs.length - 1; i >= 0; i--) {
    if (crumbs[i].id === node.id) {
      if (node.name) crumbs[i].name = node.name;
      if (node.path) crumbs[i].path = node.path;
      renderBreadcrumb();
      return;
    }
  }
}

function pushCrumb(id, node, fallbackName) {
  const crumbs = state.view.crumbs;
  const existing = crumbs.findIndex(function (c) { return c.id === id; });
  if (existing >= 0) {
    crumbs.length = existing + 1;
    return;
  }
  const current = crumbs[crumbs.length - 1];
  const path = node && node.path ? node.path : null;
  const name = (node && node.name) || fallbackName || String(id);
  if (current && current.path && path && path !== current.path) {
    const base = current.path.replace(/\\+$/, '');
    if (path.indexOf(base + '\\') === 0) {
      const rest = path.slice(base.length + 1).split('\\').filter(Boolean);
      for (let i = 0; i < rest.length - 1; i++) {
        crumbs.push({
          id: null,
          name: rest[i],
          path: base + '\\' + rest.slice(0, i + 1).join('\\'),
        });
      }
    }
  }
  crumbs.push({ id: id, name: name, path: path });
}

async function drillTo(id, name) {
  if (!state.scanned) return;
  if (id === state.view.anchor) return;
  hideTreemapTip();
  const node = await loadDetail(id);
  if (!node) return;
  pushCrumb(id, node, name);
  state.view.anchor = id;
  state.list.filter = '';
  if (els.filterInput) els.filterInput.value = '';
  renderBreadcrumb();
  await Promise.allSettled([loadChildren(id, true), loadTreemap(id)]);
  updateEmptyTexts();
}

async function goCrumb(index) {
  const crumbs = state.view.crumbs;
  const crumb = crumbs[index];
  if (!crumb || crumb.id === null || crumb.id === undefined) return;
  if (index === crumbs.length - 1) return;
  crumbs.length = index + 1;
  state.view.anchor = crumb.id;
  state.list.filter = '';
  if (els.filterInput) els.filterInput.value = '';
  renderBreadcrumb();
  await Promise.allSettled([loadChildren(crumb.id, true), loadTreemap(crumb.id), loadDetail(crumb.id)]);
}

function resetView(message) {
  state.scanned = false;
  state.view = { anchor: 0, crumbs: [] };
  state.detail.seq++;
  state.treemap.seq++;
  state.list.seq++;
  state.list.id = 0;
  state.list.items = [];
  state.list.total = 0;
  state.list.cursor = -1;
  state.list.loading = false;
  state.selection.clear();
  state.plan = null;
  updateSelectionBar();
  if (treemapView) treemapView.clear();
  state.treemap.hasData = false;
  els.treemapMeta.textContent = '—';
  els.scanSummary.hidden = true;
  els.unreadableChip.hidden = true;
  renderBreadcrumb();
  renderList();
  renderDetailEmpty();
  updateListMeta();
  updateEmptyTexts();
  if (message) toast(message, 'info');
}

async function loadChildren(id, reset) {
  const list = state.list;
  if (reset) {
    list.seq++;
    list.id = id;
    list.items = [];
    list.total = 0;
    list.loading = false;
    list.cursor = -1;
    if (els.childrenScroll) els.childrenScroll.scrollTop = 0;
    renderList();
    updateListMeta();
    updateEmptyTexts();
  }
  await loadChildrenPage();
}

async function loadChildrenPage() {
  const list = state.list;
  if (list.loading) return;
  const seq = list.seq;
  list.loading = true;
  updateListMeta();
  try {
    const params = new URLSearchParams();
    params.set('id', String(list.id));
    params.set('offset', String(list.items.length));
    params.set('limit', String(PAGE_SIZE));
    params.set('sort', list.sort);
    params.set('order', list.order);
    if (list.filter) params.set('filter', list.filter);
    const response = await api('/api/children?' + params.toString());
    if (seq !== list.seq) return;
    const items = response && Array.isArray(response.items) ? response.items : [];
    list.items = list.items.concat(items);
    list.total = response && typeof response.total === 'number' ? response.total : list.items.length;
    renderList();
    updateListMeta();
    updateEmptyTexts();
    const scroller = els.childrenScroll;
    if (list.items.length < list.total && scroller && scroller.scrollHeight <= scroller.clientHeight + 1) {
      list.loading = false;
      await loadChildrenPage();
      return;
    }
  } catch (err) {
    if (seq === list.seq) {
      toastError(err);
      updateEmptyTexts();
    }
  } finally {
    if (seq === list.seq) {
      list.loading = false;
      updateListMeta();
      updateEmptyTexts();
    }
  }
}

function updateListMeta() {
  const list = state.list;
  let text;
  if (!state.scanned) {
    text = state.scan.running ? '扫描中…' : '尚未扫描';
  } else if (list.loading && !list.items.length) {
    text = '加载中…';
  } else if (list.total === 0) {
    text = list.filter ? '无匹配项' : '空目录';
  } else {
    text = '共 ' + formatInt(list.total) + ' 项 · ' + sortLabel(list.sort, list.order);
  }
  els.listMeta.textContent = text;
  els.listLoaded.textContent = state.scanned && list.total
    ? '已加载 ' + formatInt(list.items.length) + ' / ' + formatInt(list.total)
    : '';
}

function buildRow(item, index) {
  const row = div('row');
  row.style.top = (index * ROW_HEIGHT) + 'px';
  row.dataset.index = String(index);
  row.dataset.id = String(item.id);
  row.setAttribute('role', 'option');
  if (index === state.list.cursor) row.classList.add('cursor');
  if (state.selection.has(item.id)) row.classList.add('selected');
  row.classList.add(item.isDir ? 'dir' : 'file');

  const bar = div('row-bar');
  const pct = Math.max(0, Math.min(100, Number(item.pct) || 0));
  bar.style.width = pct.toFixed(2) + '%';
  row.appendChild(bar);

  const inner = div('row-inner');
  const caret = el('span', 'row-caret' + (item.isDir ? '' : ' file'));
  const name = el('span', 'row-name ' + (item.isDir ? 'is-dir' : 'is-file'), item.name || '');
  name.title = item.name || '';
  const tier = el('span', 'row-tier ' + (item.tier || 'unknown'));
  tier.title = '安全分级：' + tierLabel(item.tier);
  const size = el('span', 'row-size mono', formatBytes(item.size));
  const files = el('span', 'row-files mono',
    item.isDir ? formatCompact(item.files) + ' 文件' : '');
  files.title = item.isDir ? formatInt(item.files) + ' 个文件' : '';
  inner.append(caret, name, tier, size, files);
  row.appendChild(inner);
  return row;
}

function renderList() {
  const list = state.list;
  const scroller = els.childrenScroll;
  const rowsEl = els.childrenRows;
  if (!scroller || !rowsEl) return;

  const rowCount = Math.max(list.total, list.items.length);
  els.childrenSpacer.style.height = (rowCount * ROW_HEIGHT) + 'px';

  if (!list.items.length) {
    clearNode(rowsEl);
    updateEmptyTexts();
    return;
  }

  const viewHeight = scroller.clientHeight || 0;
  const scrollTop = scroller.scrollTop;
  let start = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - 6);
  let end = Math.min(list.items.length, Math.ceil((scrollTop + viewHeight) / ROW_HEIGHT) + 7);
  if (end <= start) end = Math.min(list.items.length, start + 1);
  if (end - start > MAX_RENDER_ROWS) end = start + MAX_RENDER_ROWS;

  clearNode(rowsEl);
  const fragment = document.createDocumentFragment();
  for (let i = start; i < end; i++) {
    fragment.appendChild(buildRow(list.items[i], i));
  }
  rowsEl.appendChild(fragment);
  updateEmptyTexts();
}

function maybeLoadMore() {
  const list = state.list;
  if (list.loading || list.items.length >= list.total) return;
  const scroller = els.childrenScroll;
  if (!scroller) return;
  if (scroller.scrollTop + scroller.clientHeight >= (list.items.length - 8) * ROW_HEIGHT) {
    loadChildrenPage();
  }
}

function ensureRowVisible(index) {
  const scroller = els.childrenScroll;
  if (!scroller) return;
  const top = index * ROW_HEIGHT;
  const view = scroller.clientHeight;
  if (top < scroller.scrollTop) scroller.scrollTop = top;
  else if (top + ROW_HEIGHT > scroller.scrollTop + view) scroller.scrollTop = top + ROW_HEIGHT - view;
  maybeLoadMore();
}

function handleRowActivate(item, index) {
  if (!item) return;
  state.list.cursor = index;
  renderList();
  if (item.isDir) drillTo(item.id, item.name);
  else selectNode(item.id);
}

function moveCursor(delta) {
  const items = state.list.items;
  if (!items.length) return;
  let index = state.list.cursor;
  if (index < 0) index = delta > 0 ? 0 : items.length - 1;
  else index = Math.max(0, Math.min(items.length - 1, index + delta));
  state.list.cursor = index;
  ensureRowVisible(index);
  renderList();
  const item = items[index];
  if (item) selectNode(item.id);
}

function updateEmptyTexts() {
  // 左栏
  const list = state.list;
  let showList = false;
  let listTitle = '';
  let listSub = '';
  if (!state.scanned) {
    showList = true;
    if (state.scan.running) {
      listTitle = '扫描中…';
      listSub = '正在读取磁盘结构';
    } else {
      listTitle = '尚未扫描';
      listSub = '选择磁盘后点击「扫描」';
    }
  } else if (!list.items.length) {
    showList = true;
    if (list.loading) {
      listTitle = '加载中…';
      listSub = '';
    } else if (list.filter) {
      listTitle = '无匹配项';
      listSub = '试试修改筛选条件';
    } else {
      listTitle = '空目录';
      listSub = '此目录没有可显示的子项';
    }
  }
  setEmptyState(els.listEmpty, showList, listTitle, listSub);

  // 中栏
  let showMap = false;
  let mapTitle = '';
  let mapSub = '';
  if (!state.scanned) {
    showMap = true;
    if (state.scan.running) {
      mapTitle = '扫描中…';
      mapSub = '完成后将显示空间分布';
    } else {
      mapTitle = '尚未扫描';
      mapSub = '扫描后在此查看空间分布';
    }
  } else if (!state.treemap.hasData) {
    showMap = true;
    if (state.treemap.loading) {
      mapTitle = '加载中…';
      mapSub = '';
    } else {
      mapTitle = '无可视化数据';
      mapSub = '此目录没有可显示的子项';
    }
  }
  setEmptyState(els.treemapEmpty, showMap, mapTitle, mapSub);
  if (els.treemapHint) els.treemapHint.hidden = !(state.scanned && state.treemap.hasData);
}

function setEmptyState(node, show, title, sub) {
  if (!node) return;
  node.hidden = !show;
  if (!show) return;
  const titleEl = node.querySelector('.empty-title');
  const subEl = node.querySelector('.empty-sub');
  if (titleEl) titleEl.textContent = title;
  if (subEl) {
    subEl.textContent = sub || '';
    subEl.hidden = !sub;
  }
}

// ═════════════════════════════ 树图 ═════════════════════════════

function setupTreemap() {
  treemapView = new TreemapView(els.treemapCanvas, {
    formatBytes: formatBytes,
    onHover: showTreemapTip,
    onLeave: hideTreemapTip,
    onDrill: function (node) {
      hideTreemapTip();
      drillTo(node.id, node.name);
    },
    onSelect: function (node) {
      hideTreemapTip();
      selectTreemapNode(node);
    },
  });
}

function showTreemapTip(node, clientX, clientY) {
  if (!node || !els.hoverTip) return;
  const tip = els.hoverTip;
  clearNode(tip);
  tip.appendChild(el('div', 'ht-name', node.name || ''));
  const sizeRow = div('ht-row');
  sizeRow.appendChild(el('span', 'k', '大小'));
  sizeRow.appendChild(el('span', 'mono', formatBytes(node.value)));
  tip.appendChild(sizeRow);
  const tierRow = div('ht-row');
  tierRow.appendChild(el('span', 'k', '安全分级'));
  tierRow.appendChild(el('span', 'ht-tier ' + (node.tier || 'unknown'), tierLabel(node.tier)));
  tip.appendChild(tierRow);
  tip.appendChild(el('div', 'ht-note',
    node.synthetic ? '聚合项，不可点击' : node.isDir ? '点击进入此目录' : '点击查看详情'));
  tip.hidden = false;
  const tooltipRect = tip.getBoundingClientRect();
  const gap = 14;
  let left = clientX + gap;
  let top = clientY + gap;
  if (left + tooltipRect.width > window.innerWidth - 8) left = clientX - tooltipRect.width - gap;
  if (top + tooltipRect.height > window.innerHeight - 8) top = clientY - tooltipRect.height - gap;
  tip.style.left = Math.max(4, left) + 'px';
  tip.style.top = Math.max(4, top) + 'px';
}

function hideTreemapTip() {
  if (els.hoverTip) els.hoverTip.hidden = true;
}

function selectTreemapNode(node) {
  const index = state.list.items.findIndex(function (item) { return item.id === node.id; });
  if (index >= 0) {
    state.list.cursor = index;
    ensureRowVisible(index);
    renderList();
  }
  selectNode(node.id);
}

async function loadTreemap(anchor) {
  const seq = ++state.treemap.seq;
  state.treemap.loading = true;
  updateEmptyTexts();
  try {
    const params = new URLSearchParams();
    params.set('anchor', String(anchor));
    params.set('depth', '2');
    params.set('topPerLevel', '24');
    const data = await api('/api/treemap?' + params.toString());
    if (seq !== state.treemap.seq) return;
    const nested = nestFlatItems(data && data.items, data && data.total);
    const capped = capForest(nested.roots, MAX_TREEMAP_NODES);
    state.treemap.hasData = capped.roots.length > 0;
    if (treemapView) {
      treemapView.setData({
        name: (data && data.anchorName) || '',
        total: (data && data.total) || 0,
        roots: capped.roots,
      });
    }
    let meta = (data && data.anchorName ? data.anchorName + ' · ' : '') + formatBytes(data && data.total);
    if (capped.aggregated > 0) meta += ' · 聚合 ' + formatInt(capped.aggregated) + ' 项';
    els.treemapMeta.textContent = meta;
    els.treemapMeta.title = meta;
  } catch (err) {
    if (seq === state.treemap.seq) {
      toastError(err);
      if (treemapView) treemapView.clear();
      state.treemap.hasData = false;
      els.treemapMeta.textContent = '—';
    }
  } finally {
    if (seq === state.treemap.seq) {
      state.treemap.loading = false;
      updateEmptyTexts();
    }
  }
}

// ═════════════════════════════ 右侧详情与清理选择 ═════════════════════════════

async function loadDetail(id) {
  const seq = ++state.detail.seq;
  try {
    const node = await api('/api/node?id=' + encodeURIComponent(id));
    if (seq !== state.detail.seq) return null;
    state.detail.node = node;
    renderDetail(node);
    updateCrumbFromNode(node);
    return node;
  } catch (err) {
    if (seq === state.detail.seq) toastError(err);
    return null;
  }
}

function selectNode(id) {
  loadDetail(id);
}

function renderDetailEmpty() {
  const body = els.detailBody;
  clearNode(body);
  const empty = div('empty-state empty-static');
  empty.appendChild(el('div', 'empty-title', '未选择节点'));
  empty.appendChild(el('div', 'empty-sub', '在左侧列表或树图中选择一个节点'));
  body.appendChild(empty);
  els.detailMeta.textContent = '';
}

function addDetailField(grid, label, value, extraClass) {
  grid.appendChild(el('div', 'detail-k', label));
  grid.appendChild(el('div', 'detail-v' + (extraClass ? ' ' + extraClass : ''), value));
}

function renderDetail(node) {
  if (!node) {
    renderDetailEmpty();
    return;
  }
  const body = els.detailBody;
  clearNode(body);
  els.detailMeta.textContent = tierLabel(node.tier) + ' · ' + (node.isDir ? '目录' : '文件');

  const wrap = div('detail');

  const head = div('detail-head');
  head.appendChild(el('div', 'detail-name', node.name || node.path || String(node.id)));
  head.appendChild(tierBadge(node.tier));
  wrap.appendChild(head);

  if (node.path) wrap.appendChild(el('div', 'detail-path', node.path));

  const grid = div('detail-grid');
  addDetailField(grid, '大小', formatBytes(node.size), 'mono');
  addDetailField(grid, '占用', formatBytes(node.alloc), 'mono');
  addDetailField(grid, '文件数', formatInt(node.files));
  addDetailField(grid, '目录数', formatInt(node.dirs));
  addDetailField(grid, '修改时间', formatDateTime(node.mtime));
  addDetailField(grid, '类型', node.isDir ? '目录' : '文件');
  if (node.ruleId) addDetailField(grid, '规则', node.ruleId, 'mono');
  addDetailField(grid, '管理员权限', node.requiresAdmin ? '需要' : '不需要');
  wrap.appendChild(grid);

  const reasonSection = div('detail-section');
  reasonSection.appendChild(el('div', 'detail-section-title', '清理原因'));
  reasonSection.appendChild(el('div', 'detail-text' + (node.tier === 'forbidden' ? ' warn' : ''),
    node.reason || '—'));
  wrap.appendChild(reasonSection);

  const regenSection = div('detail-section');
  regenSection.appendChild(el('div', 'detail-section-title', '删除后重建'));
  regenSection.appendChild(el('div', 'detail-text', node.regen || '—'));
  wrap.appendChild(regenSection);

  const canDelete = node.deletable !== false;
  const checkWrap = div('detail-check' + (canDelete ? '' : ' disabled'));
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.id = 'detailDeleteCheckbox';
  checkbox.disabled = !canDelete;
  checkbox.checked = state.selection.has(node.id);
  checkbox.addEventListener('change', function () {
    if (checkbox.checked) addSelection(node);
    else removeSelection(node.id);
  });
  const label = document.createElement('label');
  label.htmlFor = 'detailDeleteCheckbox';
  label.textContent = '删除';
  checkWrap.appendChild(checkbox);
  const checkText = div('detail-check-text');
  checkText.appendChild(label);
  const hint = div('detail-check-hint');
  if (canDelete) {
    hint.textContent = '勾选后该项目加入下方清理清单；实际删除需生成计划并确认。';
  } else {
    hint.textContent = '该项目被规则保护，禁止删除' + (node.reason ? '：' + node.reason : '。');
  }
  checkText.appendChild(hint);
  checkWrap.appendChild(checkText);
  wrap.appendChild(checkWrap);

  body.appendChild(wrap);
}

function addSelection(node) {
  if (!node || node.id === undefined || node.id === null) return;
  state.selection.set(node.id, {
    id: node.id,
    name: node.name || node.path || String(node.id),
    path: node.path || '',
    bytes: Number(node.size) || 0,
    tier: node.tier || 'unknown',
    isDir: !!node.isDir,
  });
  updateSelectionBar();
  renderList();
}

function removeSelection(id) {
  state.selection.delete(id);
  updateSelectionBar();
  renderList();
  refreshDetailCheckbox();
}

function clearSelection() {
  state.selection.clear();
  updateSelectionBar();
  refreshDetailCheckbox();
  if (state.list.items.length) renderList();
}

function refreshDetailCheckbox() {
  const checkbox = document.getElementById('detailDeleteCheckbox');
  if (checkbox && state.detail.node) checkbox.checked = state.selection.has(state.detail.node.id);
}

function updateSelectionBar() {
  const count = state.selection.size;
  let bytes = 0;
  state.selection.forEach(function (entry) { bytes += entry.bytes; });
  els.selInfo.textContent = count === 0 ? '未选择清理项' : '已选 ' + count + ' 项 · ' + formatBytes(bytes);
  els.selInfo.classList.toggle('has', count > 0);
  els.planBtn.disabled = count === 0;
}

// ═════════════════════════════ 弹窗基础设施 ═════════════════════════════

function openModal(options) {
  const opts = options || {};
  const root = els.modalRoot;
  root.hidden = false;
  clearNode(root);

  const backdrop = div('modal-backdrop');
  backdrop.addEventListener('click', function () {
    if (opts.dismissible !== false) closeModal();
  });

  const modal = div('modal' + (opts.wide ? ' wide' : ''));
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', opts.title || '对话框');

  const head = div('modal-head');
  const titleBox = div('modal-title-box');
  const titleEl = el('h2', null, opts.title || '');
  titleBox.appendChild(titleEl);
  if (opts.sub) titleBox.appendChild(el('span', 'modal-sub', opts.sub));
  head.appendChild(titleBox);
  const closeBtn = el('button', 'modal-close', '×');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', '关闭');
  closeBtn.addEventListener('click', closeModal);
  head.appendChild(closeBtn);
  modal.appendChild(head);

  const body = div('modal-body');
  if (opts.body) {
    if (Array.isArray(opts.body)) {
      for (const child of opts.body) if (child) body.appendChild(child);
    } else {
      body.appendChild(opts.body);
    }
  }
  modal.appendChild(body);

  const foot = div('modal-foot');
  if (opts.footer) {
    if (Array.isArray(opts.footer)) {
      for (const child of opts.footer) if (child) foot.appendChild(child);
    } else {
      foot.appendChild(opts.footer);
    }
  } else {
    foot.hidden = true;
  }
  modal.appendChild(foot);

  root.appendChild(backdrop);
  root.appendChild(modal);

  const record = {
    root: root,
    modal: modal,
    titleEl: titleEl,
    body: body,
    foot: foot,
    opts: opts,
  };
  state.modal = record;
  closeBtn.focus();
  return record;
}

function closeModal() {
  const record = state.modal;
  if (!record) return;
  state.modal = null;
  els.modalRoot.hidden = true;
  clearNode(els.modalRoot);
  if (record.opts && typeof record.opts.onClose === 'function') record.opts.onClose();
}

// ═════════════════════════════ 模式切换与「清理建议」主流程 ═════════════════════════════

function setMode(mode) {
  const next = (mode === 'checkup' || mode === 'move') ? mode : 'browse';
  state.mode = next;
  if (els.app) {
    els.app.classList.toggle('mode-checkup', next === 'checkup');
    els.app.classList.toggle('mode-move', next === 'move');
  }
  if (els.checkupView) els.checkupView.hidden = next !== 'checkup';
  if (els.moveView) els.moveView.hidden = next !== 'move';
  if (els.modeChip) {
    els.modeChip.textContent = next === 'checkup' ? '清理建议'
      : next === 'move' ? '搬到其他盘' : '浏览磁盘';
  }
  if (els.modeSwitchBtn) {
    els.modeSwitchBtn.textContent = next === 'checkup' ? '浏览磁盘'
      : next === 'move' ? '返回' : '清理建议';
    els.modeSwitchBtn.disabled = next === 'browse' && !state.scanned;
    els.modeSwitchBtn.title = next === 'checkup'
      ? '回到目录浏览，自己挑文件'
      : next === 'move'
        ? '返回之前的页面'
        : (state.scanned ? '查看程序生成的清理建议' : '扫描完成后才能查看清理建议');
  }
  if (els.moveBtn) {
    els.moveBtn.hidden = next === 'move';
    els.moveBtn.disabled = !state.scanned || next === 'move';
    els.moveBtn.title = state.scanned
      ? '把 C 盘的个人文件搬到其他盘'
      : '扫描完成后才能搬家';
  }
  if (next === 'checkup') hideTreemapTip();
}

function switchToBrowse() {
  setMode('browse');
  // 切回时列表与树图可能是在隐藏状态下渲染的（clientHeight 为 0），需要按可见尺寸补渲染。
  renderList();
  if (treemapView) treemapView.layout();
  requestAnimationFrame(function () {
    renderList();
    if (treemapView) treemapView.layout();
  });
  if (state.scanned && !state.list.items.length && !state.list.loading) {
    loadChildren(state.view.anchor, true);
    loadTreemap(state.view.anchor);
  }
}

function clearAdviceState() {
  state.advice.seq++;
  state.advice.data = null;
  state.advice.loading = false;
  state.advice.error = null;
}

function clearCheckupState() {
  state.checkup.seq++;
  state.checkup.data = null;
  state.checkup.loading = false;
  state.checkup.stage = 'report';
  state.checkup.selection.clear();
  state.checkup.expanded.clear();
  state.checkup.keepOpen = false;
  state.checkup.plan = null;
  state.checkup.report = null;
  state.checkup.exec = null;
  state.checkup.error = null;
  state.checkup.stale = false;
  state.checkup.itemModes.clear();
  state.checkup._renderedStage = null;
  clearAdviceState();
  if (els.checkupContent) clearNode(els.checkupContent);
  if (els.checkupFoot) {
    clearNode(els.checkupFoot);
    els.checkupFoot.hidden = true;
  }
}

async function openCheckupFromBrowse(preserveCurrent) {
  if (!state.scanned) {
    toast('请先扫描磁盘，生成清理建议', 'info');
    return;
  }
  if (state.checkup.loading) {
    setMode('checkup');
    return;
  }
  if (state.checkup.stage === 'scanning') {
    setMode('checkup');
    renderCheckup();
    return;
  }
  if (preserveCurrent && (state.checkup.stage === 'exec' || state.checkup.stage === 'result' ||
      state.checkup.stage === 'plan')) {
    setMode('checkup');
    renderCheckup();
    return;
  }
  if (!preserveCurrent && (state.checkup.stage === 'result' || state.checkup.stage === 'exec' ||
      state.checkup.stage === 'plan' || state.checkup.stale)) {
    setMode('checkup');
    await loadCheckup();
    return;
  }
  if (state.checkup.data && !state.checkup.stale) {
    setMode('checkup');
    renderCheckup();
    if (!state.advice.data && !state.advice.loading) loadAdvice();
    return;
  }
  setMode('checkup');
  await loadCheckup();
}

async function openCheckupAfterScan() {
  clearCheckupState();
  setMode('checkup');
  await loadCheckup();
}

async function loadCheckup() {
  const seq = ++state.checkup.seq;
  state.checkup.loading = true;
  state.checkup.data = null;
  state.checkup.stage = 'report';
  state.checkup.plan = null;
  state.checkup.report = null;
  state.checkup.exec = null;
  state.checkup.error = null;
  state.checkup.stale = false;
  state.checkup.itemModes.clear();
  state.checkup.selection.clear();
  state.checkup.expanded.clear();
  state.checkup.keepOpen = false;
  clearAdviceState();
  renderCheckup();
  loadAdvice();
  try {
    const data = await api('/api/checkup');
    if (seq !== state.checkup.seq) return;
    state.checkup.loading = false;
    state.checkup.data = data || { groups: [] };
    state.checkup.stage = 'report';
    applyCheckupDefaults();
    renderCheckup();
  } catch (err) {
    if (seq !== state.checkup.seq) return;
    state.checkup.loading = false;
    if (err && err.code === 'NO_SCAN') {
      toast('尚未完成扫描，无法生成清理建议', 'info');
      clearCheckupState();
      setMode('browse');
      return;
    }
    state.checkup.error = (err && err.message) || '无法生成清理建议';
    state.checkup.stage = 'error';
    toastError(err);
    renderCheckup();
  }
}

async function loadAdvice() {
  const seq = ++state.advice.seq;
  state.advice.loading = true;
  state.advice.error = null;
  try {
    const data = await api('/api/advice');
    if (seq !== state.advice.seq) return;
    state.advice.data = data || null;
    state.advice.loading = false;
  } catch (err) {
    if (seq !== state.advice.seq) return;
    state.advice.data = null;
    state.advice.loading = false;
    state.advice.error = (err && err.message) || '无法生成建议';
  }
  if (state.mode === 'checkup' && state.checkup.stage === 'report' && state.checkup.data) {
    renderCheckup();
  }
}

function buildAdviceSide() {
  const advice = state.advice;
  const data = advice.data;
  const items = data && Array.isArray(data.items) ? data.items : [];
  if (!items.length && !advice.loading) return null;

  const aside = document.createElement('aside');
  aside.className = 'checkup-side';
  const head = div('checkup-side-head');
  head.appendChild(el('h2', null, '后续管理建议'));
  head.appendChild(el('div', 'checkup-side-sub',
    data && Number(data.freePct) >= 0
      ? '按当前磁盘情况生成 · 剩余 ' + (Number(data.freePct) || 0).toFixed(1) + '%'
      : '按当前磁盘情况生成'));
  aside.appendChild(head);

  if (!items.length) {
    const loading = div('advice-loading');
    loading.appendChild(div('spinner'));
    loading.appendChild(el('span', null, '正在分析磁盘…'));
    aside.appendChild(loading);
    return aside;
  }

  for (const item of items) {
    const severity = item && (item.severity === 'critical' || item.severity === 'warn')
      ? item.severity : 'info';
    const card = div('advice-card ' + severity);
    card.appendChild(el('div', 'advice-title', (item && item.title) || ''));
    if (item && item.detail) card.appendChild(el('div', 'advice-detail', item.detail));
    const foot = div('advice-foot');
    if (item && Number(item.savingBytes) > 0) {
      foot.appendChild(el('span', 'advice-saving', '预计可省 ' + formatBytes(item.savingBytes)));
    }
    if (item && item.action === 'move') {
      foot.appendChild(button('搬到其他盘', 'btn btn-accent btn-mini', function () {
        enterMoveFlow();
      }));
    }
    if (foot.children.length) card.appendChild(foot);
    aside.appendChild(card);
  }
  return aside;
}

function checkupGroups() {
  const data = state.checkup.data;
  if (!data || !Array.isArray(data.groups)) return [];
  return data.groups;
}

function checkupFindGroup(kind) {
  const groups = checkupGroups();
  for (const group of groups) {
    if (group && group.kind === kind) return group;
  }
  return null;
}

function checkupDefaultItemMode(group) {
  return group && group.kind === 'recommended' ? 'permanent' : 'recycle';
}

function applyCheckupDefaults() {
  state.checkup.selection.clear();
  state.checkup.itemModes.clear();
  for (const group of checkupGroups()) {
    const items = Array.isArray(group && group.items) ? group.items : [];
    const defaultMode = checkupDefaultItemMode(group);
    for (const item of items) {
      if (!item || item.nodeId === undefined || item.nodeId === null) continue;
      const nodeId = Number(item.nodeId);
      state.checkup.itemModes.set(nodeId, defaultMode);
      if (group.defaultChecked) state.checkup.selection.set(nodeId, item);
    }
  }
}

function checkupItemMode(nodeId) {
  return state.checkup.itemModes.get(Number(nodeId)) === 'recycle' ? 'recycle' : 'permanent';
}

function checkupSelectionStats() {
  const stats = {
    permanentCount: 0,
    permanentBytes: 0,
    recycleCount: 0,
    recycleBytes: 0,
    totalCount: 0,
    totalBytes: 0,
  };
  state.checkup.selection.forEach(function (item, nodeId) {
    const bytes = Number(item.bytes) || 0;
    stats.totalCount++;
    stats.totalBytes += bytes;
    if (checkupItemMode(nodeId) === 'recycle') {
      stats.recycleCount++;
      stats.recycleBytes += bytes;
    } else {
      stats.permanentCount++;
      stats.permanentBytes += bytes;
    }
  });
  return stats;
}

function checkupVolumeLabel(root) {
  const text = String(root || '');
  const match = /^[A-Za-z]:/.exec(text);
  if (match) return match[0];
  return text || '磁盘';
}

function splitBytes(value) {
  const n = Math.max(0, Number(value) || 0);
  let v = n;
  let unit = 0;
  while (v >= 1024 && unit < BYTE_UNITS.length - 1) {
    v /= 1024;
    unit++;
  }
  return { value: v.toFixed(2), unit: BYTE_UNITS[unit] };
}

function gbText(bytes) {
  return gbOf(bytes).toFixed(2) + ' GB';
}

function sumItemBytes(items) {
  let bytes = 0;
  for (const item of items || []) bytes += Number(item.bytes) || 0;
  return bytes;
}

function renderCheckup() {
  const content = els.checkupContent;
  if (!content) return;
  const foot = els.checkupFoot;
  const stage = state.checkup.loading ? 'loading' : state.checkup.stage;
  if (state.checkup._renderedStage !== stage) {
    state.checkup._renderedStage = stage;
    if (els.checkupScroll) els.checkupScroll.scrollTop = 0;
  }
  clearNode(content);
  if (foot) {
    clearNode(foot);
    foot.hidden = true;
  }

  if (state.checkup.loading) {
    content.appendChild(buildCheckupLoading('正在生成清理建议…'));
    return;
  }
  if (state.checkup.stage === 'scanning') {
    content.appendChild(buildCheckupLoading('正在扫描磁盘…',
      '扫描完成后会重新生成清理建议，当前页面先暂停操作。'));
    return;
  }
  if (state.checkup.stage === 'error') {
    content.appendChild(buildCheckupError());
    return;
  }
  if (state.checkup.stage === 'plan-loading') {
    content.appendChild(buildCheckupLoading('正在生成清理计划…'));
    return;
  }
  if (state.checkup.stage === 'plan') {
    renderCheckupConfirm(content, foot);
    return;
  }
  if (state.checkup.stage === 'exec') {
    renderCheckupExec(content);
    return;
  }
  if (state.checkup.stage === 'result') {
    renderCheckupResult(content, foot);
    return;
  }
  renderCheckupReport(content, foot);
}

function buildCheckupLoading(text, hint) {
  const wrap = div('checkup-state');
  wrap.appendChild(div('spinner'));
  wrap.appendChild(el('div', null, text || '正在生成清理建议…'));
  wrap.appendChild(el('div', 'state-hint',
    hint || '程序正在整理可以安全删除的缓存、临时文件和大文件。'));
  return wrap;
}

function buildCheckupError() {
  const wrap = div('checkup-state');
  wrap.appendChild(el('div', null, state.checkup.error || '无法生成清理建议'));
  wrap.appendChild(el('div', 'state-hint', '可以重试，或者进入「浏览磁盘」自己挑文件。'));
  const actions = div('state-actions');
  actions.appendChild(button('重试', 'btn btn-accent', function () {
    setMode('checkup');
    loadCheckup();
  }));
  actions.appendChild(button('浏览磁盘', 'btn btn-ghost', switchToBrowse));
  wrap.appendChild(actions);
  return wrap;
}

function buildCheckupHero(data) {
  const hero = div('checkup-hero');
  const recBytes = Number(data && data.recommendedBytes) || 0;
  const recommended = checkupFindGroup('recommended');
  const recommendedItems = recommended && Array.isArray(recommended.items) ? recommended.items : [];
  // 用实际列出了的行数，避免「底部已选」和「只能看见」的数量对不上。
  const recCount = recommendedItems.length;

  hero.appendChild(el('div', 'hero-kicker', '建议清理，可释放'));
  const big = div('hero-bytes');
  const split = splitBytes(recBytes);
  big.appendChild(document.createTextNode(split.value));
  big.appendChild(el('span', 'hero-unit', split.unit));
  hero.appendChild(big);
  hero.appendChild(el('div', 'hero-sub',
    recCount > 0
      ? '程序已替你选好 ' + formatInt(recCount) + ' 项，不想删的取消勾选即可。'
      : '没有发现可以自动勾选的缓存或临时文件。'));

  const optionalBytes = Number(data && data.optionalBytes) || 0;
  if (optionalBytes > 0) {
    const optionalHint = div('hero-optional');
    optionalHint.appendChild(document.createTextNode('另有 '));
    optionalHint.appendChild(el('span', 'mono', formatBytes(optionalBytes)));
    optionalHint.appendChild(document.createTextNode(' 在下方「可以清理」里，默认不勾选，可自行挑选。'));
    hero.appendChild(optionalHint);
  }

  const volumeTotal = Number(data && data.volumeTotal) || 0;
  const volumeFree = Number(data && data.volumeFree) || 0;
  if (volumeTotal > 0) {
    const ratio = volumeFree / volumeTotal;
    const cap = div('hero-capacity');
    cap.appendChild(document.createTextNode(
      '清理后 ' + checkupVolumeLabel(data && data.root) + ' 剩余约 '));
    cap.appendChild(el('span', 'mono', gbText(volumeFree + recBytes)));
    cap.appendChild(document.createTextNode(' / 共 '));
    cap.appendChild(el('span', 'mono', gbText(volumeTotal)));
    if (ratio > 0.25) cap.classList.add('is-weak');
    else if (ratio < 0.10) cap.classList.add('is-low');
    cap.title = '当前剩余 ' + gbText(volumeFree) + ' · 已用 ' +
      gbOf(volumeTotal - volumeFree).toFixed(2) + ' GB';
    hero.appendChild(cap);
  }
  return hero;
}

function buildCheckupGroup(group) {
  const kind = group && group.kind === 'optional' ? 'optional' : 'recommended';
  const items = group && Array.isArray(group.items) ? group.items : [];
  const count = Number(group && group.count) || items.length;
  const section = div('checkup-group ' + kind);

  const head = div('checkup-group-head');
  const title = div('checkup-group-title');
  title.appendChild(el('h2', null, (group && group.label) || '清理建议'));
  title.appendChild(el('span',
    'group-default-tag' + (group && group.defaultChecked ? ' recommended' : ''),
    group && group.defaultChecked ? '已默认勾选' : '默认不勾选'));
  const countClass = count > items.length ? 'group-count partial' : 'group-count';
  const countText = count > items.length
    ? '共 ' + formatInt(count) + ' 项 · 仅列出前 ' + formatInt(items.length) + ' 项'
    : '共 ' + formatInt(count) + ' 项 · 已全部列出';
  title.appendChild(el('span', countClass, countText));
  const groupBytes = group && group.bytes !== undefined && group.bytes !== null
    ? Number(group.bytes) || 0 : sumItemBytes(items);
  title.appendChild(el('span', 'group-bytes', formatBytes(groupBytes)));
  head.appendChild(title);
  if (group && group.description) head.appendChild(el('div', 'checkup-group-desc', group.description));
  section.appendChild(head);

  const list = div('checkup-items');
  for (const item of items) list.appendChild(buildCheckupItem(item, group));
  section.appendChild(list);

  if (count > items.length) {
    section.appendChild(el('div', 'checkup-truncated',
      '接口只返回了前 ' + formatInt(items.length) + ' 项（共 ' + formatInt(count) +
      ' 项）；未返回的项目无法在这里取消，也不会加入本次清理。'));
  }
  return section;
}

function buildCheckupItem(item, group) {
  const nodeId = Number(item && item.nodeId);
  const row = div('checkup-item');
  row.dataset.nodeId = String(nodeId);

  const labelText = (item && item.label) || '';
  const nameText = (item && item.name) || '';
  const primaryText = labelText || nameText || '未命名项目';
  const secondaryName = nameText && nameText !== primaryText ? nameText : '';

  const main = div('checkup-item-main');
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.className = 'checkup-item-check';
  checkbox.checked = state.checkup.selection.has(nodeId);
  checkbox.setAttribute('aria-label', '选择 ' + primaryText);
  checkbox.addEventListener('change', function () {
    setCheckupItemSelected(nodeId, item, checkbox.checked);
  });
  main.appendChild(checkbox);

  const body = div('checkup-item-body');
  const nameLine = div('checkup-item-name-line');
  nameLine.appendChild(el('span', 'checkup-item-name', primaryText));
  if (secondaryName) nameLine.appendChild(el('span', 'checkup-item-filename', secondaryName));
  if (item && item.requiresAdmin) nameLine.appendChild(el('span', 'item-tag-admin', '需要管理员'));
  body.appendChild(nameLine);
  if (item && item.note) body.appendChild(el('div', 'checkup-item-note', item.note));
  main.appendChild(body);

  const pathEl = el('span', 'checkup-item-path', (item && item.path) || '路径不可用');
  pathEl.title = (item && item.path) || '';
  main.appendChild(pathEl);

  main.appendChild(el('span', 'checkup-item-size', formatBytes(item && item.bytes)));

  const mode = checkupItemMode(nodeId);
  const modeSelect = document.createElement('select');
  modeSelect.className = 'checkup-item-mode ' + mode;
  modeSelect.setAttribute('aria-label', '处理方式：' + primaryText);
  modeSelect.title = '直接删除更快；送回收站可以还原。';
  const permanentOption = document.createElement('option');
  permanentOption.value = 'permanent';
  permanentOption.textContent = '直接删除';
  const recycleOption = document.createElement('option');
  recycleOption.value = 'recycle';
  recycleOption.textContent = '送回收站';
  modeSelect.appendChild(permanentOption);
  modeSelect.appendChild(recycleOption);
  modeSelect.value = mode;
  modeSelect.addEventListener('change', function () {
    setCheckupItemMode(nodeId, modeSelect.value, modeSelect);
  });
  main.appendChild(modeSelect);

  const toggle = el('button', 'item-path-toggle', '全路径');
  toggle.type = 'button';
  main.appendChild(toggle);
  row.appendChild(main);

  const expandedKey = nodeId;
  const expanded = div('checkup-item-expanded');
  expanded.hidden = !state.checkup.expanded.has(expandedKey);
  expanded.appendChild(el('div', null, (item && item.path) || '路径不可用'));
  const metaParts = [];
  if (item && item.regen) metaParts.push('删除后：' + item.regen);
  if (metaParts.length) expanded.appendChild(el('div', 'item-meta', metaParts.join(' · ')));
  if (!expanded.hidden) toggle.textContent = '收起';
  toggle.addEventListener('click', function () {
    const open = expanded.hidden;
    expanded.hidden = !open;
    toggle.textContent = open ? '收起' : '全路径';
    if (open) state.checkup.expanded.add(expandedKey);
    else state.checkup.expanded.delete(expandedKey);
  });
  row.appendChild(expanded);
  return row;
}

function setCheckupItemSelected(nodeId, item, checked) {
  if (checked) state.checkup.selection.set(nodeId, item);
  else state.checkup.selection.delete(nodeId);
  updateCheckupFoot();
}

function setCheckupItemMode(nodeId, mode, selectEl) {
  const next = mode === 'recycle' ? 'recycle' : 'permanent';
  state.checkup.itemModes.set(Number(nodeId), next);
  if (selectEl) {
    selectEl.classList.toggle('recycle', next === 'recycle');
    selectEl.classList.toggle('permanent', next === 'permanent');
  }
  updateCheckupFoot();
}

function appendCheckupFootStat(info, label, count, bytes, cls) {
  const line = div('foot-stat ' + cls);
  line.appendChild(el('span', 'foot-stat-label', label));
  line.appendChild(document.createTextNode(' '));
  line.appendChild(el('b', 'mono', formatInt(count) + ' 项'));
  line.appendChild(document.createTextNode(' · '));
  line.appendChild(el('span', 'mono', formatBytes(bytes)));
  info.appendChild(line);
}

function updateCheckupFoot() {
  const foot = els.checkupFoot;
  if (!foot || foot.hidden) return;
  const planBtn = foot.querySelector('[data-role="checkup-plan"]');
  const info = foot.querySelector('.checkup-foot-info');
  if (!planBtn) return;
  const stats = checkupSelectionStats();
  if (info) {
    clearNode(info);
    appendCheckupFootStat(info, '直接删除', stats.permanentCount, stats.permanentBytes, 'permanent');
    appendCheckupFootStat(info, '送回收站', stats.recycleCount, stats.recycleBytes, 'recycle');
  }
  planBtn.disabled = stats.totalCount === 0;
  planBtn.textContent = '清理选中项（' + formatBytes(stats.totalBytes) + '）';
}

function buildKeepFold(data) {
  const wrap = div('keep-fold-wrap');
  const foldBtn = el('button', 'keep-fold');
  foldBtn.type = 'button';
  const text = el('span', 'keep-fold-text');
  text.appendChild(document.createTextNode('另有 '));
  text.appendChild(el('strong', 'mono', formatBytes(data.keepBytes)));
  text.appendChild(document.createTextNode(' 属于系统与程序文件，程序已排除，不会动它们'));
  if (Number(data.keepCount) > 0) {
    text.appendChild(document.createTextNode('（共 ' + formatInt(data.keepCount) + ' 处）'));
  }
  foldBtn.appendChild(text);
  const hint = el('span', 'keep-fold-hint', state.checkup.keepOpen ? '收起说明' : '展开说明');
  foldBtn.appendChild(hint);

  const explain = div('keep-explain');
  explain.hidden = !state.checkup.keepOpen;
  const lead = document.createElement('div');
  lead.textContent = '这些内容被安全规则排除，不会出现在清理清单里，也无法勾选：';
  explain.appendChild(lead);
  const ul = document.createElement('ul');
  const reasons = [
    '系统目录与系统核心文件（如 Windows、System32）',
    '已安装的程序与程序数据',
    '页面文件、休眠文件、系统还原数据',
    '被系统或程序占用的文件',
    '位于受保护目录下的项目',
  ];
  for (const reason of reasons) ul.appendChild(el('li', null, reason));
  explain.appendChild(ul);
  const tail = document.createElement('div');
  tail.textContent = '删除它们可能导致系统无法启动、程序损坏或数据丢失，所以由程序直接挡住。';
  explain.appendChild(tail);

  foldBtn.addEventListener('click', function () {
    state.checkup.keepOpen = !state.checkup.keepOpen;
    explain.hidden = !state.checkup.keepOpen;
    hint.textContent = state.checkup.keepOpen ? '收起说明' : '展开说明';
  });

  wrap.appendChild(foldBtn);
  wrap.appendChild(explain);
  return wrap;
}

function renderCheckupReport(content, foot) {
  const data = state.checkup.data;
  if (!data) {
    content.appendChild(buildCheckupError());
    return;
  }
  content.appendChild(buildCheckupHero(data));

  const columns = div('checkup-columns');
  const mainCol = div('checkup-main');
  const groups = checkupGroups();
  const ordered = [];
  const recommended = checkupFindGroup('recommended');
  const optional = checkupFindGroup('optional');
  if (recommended) ordered.push(recommended);
  if (optional) ordered.push(optional);
  for (const group of groups) {
    if (group !== recommended && group !== optional) ordered.push(group);
  }

  let itemCount = 0;
  for (const group of ordered) {
    const items = Array.isArray(group.items) ? group.items : [];
    itemCount += items.length;
    mainCol.appendChild(buildCheckupGroup(group));
  }

  if (!itemCount) {
    const empty = div('checkup-state');
    empty.appendChild(el('div', null, '没有发现可清理的项目'));
    empty.appendChild(el('div', 'state-hint',
      '系统与程序文件都已由程序排除。可以点「自己挑文件」手动查看磁盘。'));
    mainCol.appendChild(empty);
  }

  const keepBytes = Number(data.keepBytes) || 0;
  const keepCount = Number(data.keepCount) || 0;
  if (keepBytes > 0 || keepCount > 0) mainCol.appendChild(buildKeepFold(data));
  columns.appendChild(mainCol);

  const adviceSide = buildAdviceSide();
  if (adviceSide) {
    columns.classList.add('with-advice');
    columns.appendChild(adviceSide);
  }
  content.appendChild(columns);

  if (foot) {
    foot.hidden = false;
    const info = el('div', 'checkup-foot-info checkup-foot-stats');
    const actions = div('checkup-foot-actions');
    actions.appendChild(button('重新扫描', 'btn btn-ghost', startScan));
    actions.appendChild(button('自己挑文件', 'btn btn-ghost', switchToBrowse));
    const planBtn = button('清理选中项（0.00 B）', 'btn btn-accent', startCheckupPlan);
    planBtn.dataset.role = 'checkup-plan';
    actions.appendChild(planBtn);
    foot.appendChild(info);
    foot.appendChild(actions);
    updateCheckupFoot();
  }
}

async function startCheckupPlan() {
  const nodeIds = Array.from(state.checkup.selection.keys());
  if (!nodeIds.length) {
    toast('请先勾选要清理的项目', 'info');
    return;
  }
  const recycle = nodeIds.filter(function (nodeId) {
    return checkupItemMode(nodeId) === 'recycle';
  });
  state.checkup.stage = 'plan-loading';
  renderCheckup();
  try {
    const plan = await api('/api/plan', {
      method: 'POST',
      body: { nodeIds: nodeIds, recycle: recycle },
    });
    if (!plan || !plan.planId) throw new ApiError('清理计划无效', 'BAD_PLAN', 0);
    state.checkup.plan = plan;
    state.checkup.stage = 'plan';
    renderCheckup();
  } catch (err) {
    toastError(err);
    state.checkup.stage = 'report';
    renderCheckup();
  }
}

function checkupBackToReport() {
  if (state.modal) closeModal();
  state.checkup.stage = 'report';
  state.checkup.plan = null;
  renderCheckup();
}

function confirmStat(label, value, danger) {
  const item = div('');
  item.appendChild(el('div', 'confirm-stat-k', label));
  item.appendChild(el('div', 'confirm-stat-v' + (danger ? ' danger' : ''), value));
  return item;
}

function checkupPlanModes(plan) {
  const items = plan && Array.isArray(plan.items) ? plan.items : [];
  let permanent = 0;
  let recycle = 0;
  let permanentBytes = 0;
  let recycleBytes = 0;
  for (const item of items) {
    const mode = item.mode === 'permanent' ? 'permanent' : 'recycle';
    const bytes = Number(item.bytes) || 0;
    if (mode === 'permanent') {
      permanent++;
      permanentBytes += bytes;
    } else {
      recycle++;
      recycleBytes += bytes;
    }
  }
  return { permanent, recycle, permanentBytes, recycleBytes, total: items.length };
}

function renderCheckupConfirm(content, foot) {
  const plan = state.checkup.plan || {};
  const items = Array.isArray(plan.items) ? plan.items : [];
  const blocked = Array.isArray(plan.blocked) ? plan.blocked : [];
  const totalBytes = Number(plan.totalBytes) || 0;
  const permanentBytes = Number(plan.permanentBytes) || 0;
  const modes = checkupPlanModes(plan);

  const wrap = div('checkup-confirm');
  wrap.appendChild(el('div', 'confirm-kicker', '最后确认'));
  wrap.appendChild(el('div', 'confirm-title',
    items.length ? '即将清理 ' + formatInt(items.length) + ' 项' : '没有可以执行的项目'));

  const grid = div('confirm-grid');
  grid.appendChild(confirmStat('将删除', formatInt(items.length) + ' 项'));
  grid.appendChild(confirmStat('可释放空间', formatBytes(totalBytes)));
  wrap.appendChild(grid);

  const modesBox = div('confirm-mode-lines');
  const permanentLine = div('confirm-mode-line permanent');
  permanentLine.appendChild(document.createTextNode('将直接删除 '));
  permanentLine.appendChild(el('b', 'mono', formatInt(modes.permanent) + ' 项'));
  permanentLine.appendChild(document.createTextNode(' · '));
  permanentLine.appendChild(el('span', 'mono', formatBytes(modes.permanentBytes)));
  permanentLine.appendChild(el('span', 'mode-note', '（缓存，可重建）'));
  modesBox.appendChild(permanentLine);

  const recycleLine = div('confirm-mode-line recycle');
  recycleLine.appendChild(document.createTextNode('送回收站 '));
  recycleLine.appendChild(el('b', 'mono', formatInt(modes.recycle) + ' 项'));
  recycleLine.appendChild(document.createTextNode(' · '));
  recycleLine.appendChild(el('span', 'mono', formatBytes(modes.recycleBytes)));
  recycleLine.appendChild(el('span', 'mode-note', '（可还原）'));
  modesBox.appendChild(recycleLine);
  wrap.appendChild(modesBox);

  if (permanentBytes > 0) {
    wrap.appendChild(el('div', 'confirm-warn',
      '其中 ' + formatBytes(permanentBytes) + ' 将被永久删除且无法恢复'));
  } else {
    wrap.appendChild(el('div', 'confirm-note', '所有项目都会送回收站，可以从回收站还原。'));
  }

  if (blocked.length) {
    const section = div('confirm-blocked');
    section.appendChild(el('h3', null, '程序挡住了 ' + formatInt(blocked.length) + ' 项'));
    const maxBlocked = 100;
    blocked.slice(0, maxBlocked).forEach(function (entry) {
      const row = div('blocked-row');
      const code = el('span', 'blocked-code', entry.reason || 'BLOCKED');
      code.title = '节点 #' + entry.nodeId + (entry.reason ? ' · ' + entry.reason : '');
      row.appendChild(code);
      const info = div('');
      info.appendChild(el('div', null, entry.message || '被安全闸门拒绝'));
      if (entry.path) info.appendChild(el('div', 'blocked-path', entry.path));
      row.appendChild(info);
      section.appendChild(row);
    });
    if (blocked.length > maxBlocked) {
      section.appendChild(el('div', 'checkup-truncated',
        '仅显示前 ' + maxBlocked + ' 条，共 ' + formatInt(blocked.length) + ' 条。'));
    }
    wrap.appendChild(section);
  } else if (items.length) {
    wrap.appendChild(el('div', 'confirm-note', '全部项目均已通过安全检查，将按计划清理。'));
  }

  if (!items.length) {
    wrap.appendChild(el('div', 'confirm-note',
      '选中的项目都被安全闸门挡住了，请返回调整勾选。'));
  }

  content.appendChild(wrap);

  if (foot) {
    foot.hidden = false;
    const info = el('div', 'checkup-foot-info',
      permanentBytes > 0 ? '含直接删除，请确认' : '计划已生成，请确认');
    const actions = div('checkup-foot-actions');
    actions.appendChild(button('返回', 'btn btn-ghost', checkupBackToReport));
    const confirmBtn = button('确认清理', 'btn btn-danger', confirmCheckupExecute);
    confirmBtn.disabled = items.length === 0;
    actions.appendChild(confirmBtn);
    foot.appendChild(info);
    foot.appendChild(actions);
  }
}

async function confirmCheckupExecute() {
  const plan = state.checkup.plan;
  if (!plan || !plan.planId) return;
  state.exec.context = 'checkup';
  state.checkup.stage = 'exec';
  state.checkup.exec = {
    state: 'running',
    done: 0,
    total: (plan.items || []).length,
    freedBytes: 0,
    current: '',
  };
  renderCheckup();
  try {
    const response = await api('/api/execute', {
      method: 'POST',
      body: { planId: plan.planId, confirmToken: plan.planId },
    });
    if (!response || !response.jobId) throw new ApiError('执行任务启动失败', 'NO_JOB', 0);
    state.exec.jobId = response.jobId;
    state.exec.running = true;
    scheduleExecutePoll(0);
  } catch (err) {
    toastError(err);
    state.checkup.stage = 'plan';
    renderCheckup();
  }
}

function renderCheckupExec(content) {
  const wrap = div('checkup-exec');
  wrap.appendChild(buildExecPanel(state.checkup.exec || {}, state.checkup.plan));
  content.appendChild(wrap);
}

function renderCheckupResult(content, foot) {
  const report = state.checkup.report || {};
  const wrap = div('checkup-result');
  wrap.appendChild(buildReportContent(report, '本次释放'));
  content.appendChild(wrap);

  if (foot) {
    foot.hidden = false;
    const info = el('div', 'checkup-foot-info',
      '清理完成 · 用时 ' + formatDuration(report.elapsedMs));
    const actions = div('checkup-foot-actions');
    const exportLink = document.createElement('a');
    exportLink.className = 'btn btn-ghost';
    exportLink.href = '/api/export?format=json';
    exportLink.textContent = '导出报告';
    exportLink.title = '导出最近一次清理报告（JSON）';
    if (MOCK) {
      exportLink.addEventListener('click', function (event) {
        event.preventDefault();
        downloadMockReport(report);
      });
    }
    actions.appendChild(exportLink);
    actions.appendChild(button('重新扫描', 'btn btn-primary', startScan));
    foot.appendChild(info);
    foot.appendChild(actions);
  }
}


// ═════════════════════════════ C 盘搬家 ═════════════════════════════

const MOVE_KIND_LABELS = {
  video: '视频',
  image: '照片',
  audio: '音乐',
  archive: '压缩包',
};

const MOVE_KIND_CATEGORIES = [
  { key: 'video', bytesKey: 'videoBytes', label: '视频' },
  { key: 'image', bytesKey: 'imageBytes', label: '照片' },
  { key: 'audio', bytesKey: 'audioBytes', label: '音乐' },
  { key: 'archive', bytesKey: 'archiveBytes', label: '压缩包' },
];

function moveItems() {
  const data = state.move.data;
  return data && Array.isArray(data.items) ? data.items : [];
}

function moveDrives() {
  const data = state.move.data;
  return data && Array.isArray(data.drives) ? data.drives : [];
}

function moveTargetDrive() {
  const target = state.move.target;
  for (const drive of moveDrives()) {
    if (drive && String(drive.letter).toUpperCase() === String(target).toUpperCase()) return drive;
  }
  return null;
}

function moveSelectionBytes() {
  let bytes = 0;
  state.move.selection.forEach(function (item) {
    bytes += Number(item.bytes) || 0;
  });
  return bytes;
}

function moveKindCounts() {
  const counts = { video: 0, image: 0, audio: 0, archive: 0 };
  for (const item of moveItems()) {
    if (item && counts[item.kind] !== undefined) counts[item.kind]++;
  }
  return counts;
}

function clearMoveState() {
  state.move.seq++;
  state.move.checkSeq++;
  clearTimeout(state.move.timer);
  state.move.timer = null;
  state.move.stage = 'candidates';
  state.move.data = null;
  state.move.loading = false;
  state.move.selection.clear();
  state.move.target = null;
  state.move.targetPath = '';
  state.move.check = null;
  state.move.checkLoading = false;
  state.move.error = null;
  state.move.jobId = null;
  state.move.progress = null;
  state.move.report = null;
  state.move._renderedStage = null;
  if (els.moveContent) clearNode(els.moveContent);
  if (els.moveFoot) {
    clearNode(els.moveFoot);
    els.moveFoot.hidden = true;
  }
}

function enterMoveFlow() {
  if (!state.scanned) {
    toast('请先扫描磁盘，再挑选要搬的文件', 'info');
    return;
  }
  state.move.prevMode = state.mode === 'browse' ? 'browse' : 'checkup';
  clearMoveState();
  setMode('move');
  loadMoveCandidates();
}

function exitMoveFlow() {
  if (state.move.stage === 'exec') {
    toast('搬家进行中，请等待完成', 'info');
    return;
  }
  clearTimeout(state.move.timer);
  state.move.timer = null;
  const prev = state.move.prevMode === 'browse' ? 'browse' : 'checkup';
  if (prev === 'checkup') {
    if (state.checkup.stale || !state.checkup.data) {
      setMode('checkup');
      loadCheckup();
    } else {
      setMode('checkup');
      renderCheckup();
      if (!state.advice.data && !state.advice.loading) loadAdvice();
    }
  } else {
    switchToBrowse();
  }
}

async function loadMoveCandidates() {
  const seq = ++state.move.seq;
  state.move.stage = 'candidates';
  state.move.loading = true;
  state.move.data = null;
  state.move.selection.clear();
  state.move.target = null;
  state.move.targetPath = '';
  state.move.check = null;
  state.move.checkLoading = false;
  state.move.error = null;
  state.move.jobId = null;
  state.move.progress = null;
  state.move.report = null;
  renderMove();
  try {
    const data = await api('/api/move/candidates?top=200');
    if (seq !== state.move.seq) return;
    state.move.loading = false;
    state.move.data = data || { items: [], drives: [] };
    for (const item of moveItems()) {
      if (!item || item.nodeId === undefined || item.nodeId === null) continue;
      state.move.selection.set(Number(item.nodeId), item);
    }
    const drives = moveDrives();
    state.move.target = drives.length ? String(drives[0].letter) : null;
    state.move.targetPath = moveDefaultTargetPath(state.move.target);
    renderMove();
    if (state.move.target) await loadMoveCheck(state.move.target);
  } catch (err) {
    if (seq !== state.move.seq) return;
    state.move.loading = false;
    state.move.data = null;
    state.move.error = (err && err.message) || '无法获取可以搬家的文件';
    toastError(err);
    renderMove();
  }
}

async function loadMoveCheck(letter) {
  const target = String(letter || '');
  if (!target) return;
  const seq = ++state.move.checkSeq;
  state.move.checkLoading = true;
  state.move.check = null;
  renderMove();
  try {
    const check = await api('/api/move/check?target=' + encodeURIComponent(target));
    if (seq !== state.move.checkSeq) return;
    state.move.check = check || null;
    state.move.checkLoading = false;
  } catch (err) {
    if (seq !== state.move.checkSeq) return;
    state.move.check = { ok: false, message: (err && err.message) || '无法检查目标盘' };
    state.move.checkLoading = false;
  }
  if (state.mode === 'move' && state.move.stage === 'candidates') renderMove();
}

function setMoveTarget(letter) {
  state.move.target = String(letter || '');
  state.move.targetPath = moveDefaultTargetPath(state.move.target);
  state.move.error = null;
  loadMoveCheck(state.move.target);
}

function moveCanConfirm() {
  const check = state.move.check;
  if (!state.move.selection.size) return false;
  if (!state.move.target) return false;
  if (!validateMoveTargetPath().ok) return false;
  if (state.move.checkLoading || !check) return false;
  if (check.ok === false) return false;
  if (moveSelectionBytes() > (Number(check.free) || 0)) return false;
  return true;
}

function moveDefaultTargetPath(letter) {
  const drive = String(letter || '').toUpperCase();
  return drive ? drive + ':\\DiskCleaner' : '';
}

function validateMoveTargetPath() {
  const raw = String(state.move.targetPath || '').trim();
  const drive = String(state.move.target || '').toUpperCase();
  if (!raw) return { ok: false, message: '请填写保存路径', path: raw };
  if (raw.indexOf('"') >= 0) return { ok: false, message: '路径不能包含引号', path: raw };
  const match = /^([A-Za-z]):[\\/]/.exec(raw);
  if (!match) {
    return {
      ok: false,
      message: '必须是绝对路径，例如 ' + (drive || 'D') + ':\\DiskCleaner',
      path: raw,
    };
  }
  if (match[1].toUpperCase() !== drive) {
    return { ok: false, message: '路径必须位于 ' + (drive || '目标') + ': 盘', path: raw };
  }
  return { ok: true, message: '', path: raw };
}

function moveTargetPreviewPath() {
  const validation = validateMoveTargetPath();
  const fallback = moveDefaultTargetPath(state.move.target);
  const root = String(validation.path || fallback || '').trim().replace(/[\\/]+$/, '');
  // 固定占位，不读取任何扫描结果或真实用户名/文件名。
  return root + '\\Users\\用户\\Videos\\';
}

function updateMovePathUI() {
  const status = document.querySelector('.move-path-status');
  const validation = validateMoveTargetPath();
  if (status) {
    status.textContent = validation.ok ? '' : validation.message;
    status.classList.toggle('show', !validation.ok);
  }
  const input = document.querySelector('.move-path-input');
  if (input) input.classList.toggle('invalid', !validation.ok);
  const rootPreview = document.querySelector('.move-target-root');
  if (rootPreview) {
    rootPreview.textContent = String(validation.path || state.move.targetPath || '').trim();
  }
  const example = document.querySelector('.move-target-example');
  if (example) example.textContent = moveTargetPreviewPath();
  updateMoveFoot();
}

function updateMoveSelectAll() {
  const box = document.querySelector('.move-select-all');
  if (!box) return;
  const items = moveItems();
  const total = items.length;
  const selected = state.move.selection.size;
  box.disabled = total === 0;
  box.checked = total > 0 && selected === total;
  box.indeterminate = selected > 0 && selected < total;
}

function applyMoveSelectionToDom() {
  const rows = document.querySelectorAll('.move-item');
  for (const row of rows) {
    const checkbox = row.querySelector('.move-item-check');
    if (checkbox) checkbox.checked = state.move.selection.has(Number(row.dataset.nodeId));
  }
}

function refreshMoveSelectionUi() {
  applyMoveSelectionToDom();
  updateMoveSelectAll();
  updateMoveFoot();
  updateMoveSpaceStatus();
  updateMovePathUI();
}

function setAllMoveItems(checked) {
  state.move.selection.clear();
  if (checked) {
    for (const item of moveItems()) {
      if (!item || item.nodeId === undefined || item.nodeId === null) continue;
      state.move.selection.set(Number(item.nodeId), item);
    }
  }
  refreshMoveSelectionUi();
}

function invertMoveSelection() {
  for (const item of moveItems()) {
    if (!item || item.nodeId === undefined || item.nodeId === null) continue;
    const nodeId = Number(item.nodeId);
    if (state.move.selection.has(nodeId)) state.move.selection.delete(nodeId);
    else state.move.selection.set(nodeId, item);
  }
  refreshMoveSelectionUi();
}

function setMoveItemSelected(nodeId, item, checked) {
  if (checked) state.move.selection.set(nodeId, item);
  else state.move.selection.delete(nodeId);
  updateMoveSelectAll();
  updateMoveFoot();
  updateMoveSpaceStatus();
  updateMovePathUI();
}

function updateMoveFoot() {
  const foot = els.moveFoot;
  if (!foot || foot.hidden) return;
  const info = foot.querySelector('.move-foot-info');
  const goBtn = foot.querySelector('[data-role="move-go"]');
  const bytes = moveSelectionBytes();
  const count = state.move.selection.size;
  if (info) {
    clearNode(info);
    info.appendChild(document.createTextNode('已选 ' + formatInt(count) + ' 个 · '));
    info.appendChild(el('b', 'mono', formatBytes(bytes)));
  }
  if (goBtn) {
    goBtn.disabled = !moveCanConfirm();
    goBtn.textContent = '搬过去';
  }
}

function updateMoveSpaceStatus() {
  const node = document.querySelector('.move-space-status');
  if (!node) return;
  const check = state.move.check;
  clearNode(node);
  const bytes = moveSelectionBytes();
  if (state.move.checkLoading) {
    node.appendChild(el('span', 'move-space-checking', '正在检查目标盘…'));
    return;
  }
  if (!state.move.target) {
    node.appendChild(el('span', 'move-space-error', '没有可用的目标盘'));
    return;
  }
  if (!check) {
    node.appendChild(el('span', 'move-space-checking', '正在检查目标盘…'));
    return;
  }
  if (check.ok === false) {
    node.appendChild(el('span', 'move-space-error', check.message || '目标盘不可用'));
    return;
  }
  const free = Number(check.free) || 0;
  node.appendChild(el('span', 'move-space-ok',
    '目标盘可用空间 ' + formatBytes(free)));
  if (bytes > free) {
    node.appendChild(el('span', 'move-space-error',
      '已选 ' + formatBytes(bytes) + '，超过目标盘可用空间'));
  }
  updateMoveFoot();
}

function buildMoveHero(data) {
  const totalBytes = Number(data && data.totalBytes) || 0;
  const itemCount = Number(data && data.itemCount) || 0;
  const items = moveItems();
  const hero = div('move-hero');
  hero.appendChild(el('div', 'move-kicker', '可搬总量 · 从当前 C 盘搬走'));
  const big = div('move-big');
  const split = splitBytes(totalBytes);
  big.appendChild(document.createTextNode(split.value));
  big.appendChild(el('span', 'move-unit', split.unit));
  hero.appendChild(big);
  hero.appendChild(el('div', 'move-sub',
    '视频、照片、音乐和压缩包都放在哪个盘都能正常打开，搬完 C 盘立刻多出这部分空间。'));
  const counts = moveKindCounts();
  const cats = div('move-cats');
  for (const cat of MOVE_KIND_CATEGORIES) {
    const card = div('move-cat ' + cat.key);
    card.appendChild(el('div', 'move-cat-label', cat.label));
    card.appendChild(el('div', 'move-cat-bytes', formatBytes(Number(data && data[cat.bytesKey]) || 0)));
    card.appendChild(el('div', 'move-cat-count', formatInt(counts[cat.key]) + ' 个文件'));
    cats.appendChild(card);
  }
  hero.appendChild(cats);
  hero.appendChild(el('div', 'move-list-note',
    '共 ' + formatInt(itemCount) + ' 个文件，此处列出最大的 ' + formatInt(items.length) +
    ' 个；分类文件数按已列出的文件统计。'));
  return hero;
}

function buildMoveRow(item) {
  const nodeId = Number(item && item.nodeId);
  const row = div('move-item');
  row.dataset.nodeId = String(nodeId);
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.className = 'move-item-check';
  checkbox.checked = state.move.selection.has(nodeId);
  checkbox.setAttribute('aria-label', '选择 ' + ((item && item.name) || '文件'));
  checkbox.addEventListener('change', function () {
    setMoveItemSelected(nodeId, item, checkbox.checked);
  });
  row.appendChild(checkbox);

  const name = el('span', 'move-item-name', (item && item.name) || '未命名文件');
  name.title = (item && item.name) || '';
  row.appendChild(name);

  const kind = (item && item.kind) || 'video';
  row.appendChild(el('span', 'move-kind ' + kind, MOVE_KIND_LABELS[kind] || '文件'));
  row.appendChild(el('span', 'move-item-size', formatBytes(item && item.bytes)));

  const pathEl = el('span', 'move-item-path', (item && item.path) || '路径不可用');
  pathEl.title = (item && item.path) || '';
  row.appendChild(pathEl);
  return row;
}

function renderMoveCandidates(content, foot) {
  if (state.move.loading) {
    const loading = div('move-state');
    loading.appendChild(div('spinner'));
    loading.appendChild(el('div', null, '正在挑选可以搬走的个人文件…'));
    loading.appendChild(el('div', 'state-hint', '只会在视频、照片、音乐和压缩包里找，不会碰系统文件。'));
    content.appendChild(loading);
    return;
  }
  if (!state.move.data) {
    const err = div('move-state');
    err.appendChild(el('div', null, state.move.error || '无法获取可以搬家的文件'));
    const actions = div('state-actions');
    actions.appendChild(button('重试', 'btn btn-accent', loadMoveCandidates));
    actions.appendChild(button('返回', 'btn btn-ghost', exitMoveFlow));
    err.appendChild(actions);
    content.appendChild(err);
    return;
  }

  const data = state.move.data;
  const items = moveItems();
  const drives = moveDrives();
  const wrap = div('move-candidates');
  wrap.appendChild(buildMoveHero(data));

  wrap.appendChild(el('div', 'move-notice',
    '只搬个人文件。应用、系统文件和程序配置不能搬——搬了会导致软件无法运行。'));

  if (state.move.error) {
    wrap.appendChild(el('div', 'move-error', state.move.error));
  }

  const targetSec = div('move-target');
  const targetHead = div('move-target-head');
  targetHead.appendChild(el('h2', null, '搬到哪个盘'));
  targetSec.appendChild(targetHead);

  if (!drives.length) {
    targetSec.appendChild(el('div', 'move-space-error', '没有检测到其他可用的固定磁盘，暂时不能搬家。'));
  } else {
    const select = document.createElement('select');
    select.className = 'move-select';
    select.setAttribute('aria-label', '选择目标盘');
    for (const drive of drives) {
      const option = document.createElement('option');
      option.value = drive.letter;
      option.textContent = drive.letter + ': ' + (drive.label || '') +
        ' · 可用 ' + formatBytes(drive.free) + ' / 共 ' + formatBytes(drive.total) +
        (drive.fs ? ' · ' + drive.fs : '');
      if (String(drive.letter) === String(state.move.target)) option.selected = true;
      select.appendChild(option);
    }
    select.addEventListener('change', function () {
      setMoveTarget(select.value);
    });
    targetSec.appendChild(select);
    const targetDrive = moveTargetDrive();
    if (targetDrive) {
      targetSec.appendChild(el('div', 'move-target-meta',
        '目标：' + targetDrive.letter + ': ' + (targetDrive.label || '') +
        '（' + (targetDrive.fs || '未知格式') + '）'));
    }

    const pathField = div('move-path-field');
    const pathLabel = el('label', 'move-path-label', '保存到');
    pathLabel.htmlFor = 'movePathInput';
    pathField.appendChild(pathLabel);
    const pathInput = document.createElement('input');
    pathInput.type = 'text';
    pathInput.id = 'movePathInput';
    pathInput.className = 'move-path-input';
    pathInput.value = state.move.targetPath || moveDefaultTargetPath(state.move.target);
    pathInput.setAttribute('spellcheck', 'false');
    pathInput.setAttribute('autocomplete', 'off');
    pathInput.addEventListener('input', function () {
      state.move.targetPath = pathInput.value;
      updateMovePathUI();
    });
    pathField.appendChild(pathInput);
    const pathStatus = div('move-path-status');
    pathField.appendChild(pathStatus);
    const pathHint = div('move-path-hint');
    pathHint.appendChild(document.createTextNode('将保存到 '));
    const rootPreview = el('span', 'mono move-target-root', state.move.targetPath || '');
    pathHint.appendChild(rootPreview);
    pathHint.appendChild(document.createTextNode('，并保留原目录结构。例如视频会被放到 '));
    pathHint.appendChild(el('span', 'mono move-target-example', moveTargetPreviewPath()));
    pathHint.appendChild(document.createTextNode('。'));
    pathField.appendChild(pathHint);
    targetSec.appendChild(pathField);

    const space = div('move-space-status');
    targetSec.appendChild(space);
  }
  wrap.appendChild(targetSec);

  const listHead = div('move-list-head');
  listHead.appendChild(el('h2', null, '可搬文件'));
  const selectAllWrap = el('label', 'move-select-all-wrap');
  const selectAll = document.createElement('input');
  selectAll.type = 'checkbox';
  selectAll.className = 'move-select-all';
  selectAll.setAttribute('aria-label', '全选或全不选文件');
  selectAll.addEventListener('change', function () {
    setAllMoveItems(selectAll.checked);
  });
  selectAllWrap.appendChild(selectAll);
  selectAllWrap.appendChild(el('span', null, '全选'));
  listHead.appendChild(selectAllWrap);
  listHead.appendChild(el('span', 'move-list-count',
    formatInt(items.length) + ' 个已列出'));
  listHead.appendChild(button('反选', 'btn btn-mini btn-ghost move-invert', invertMoveSelection));
  wrap.appendChild(listHead);

  if (!items.length) {
    const empty = div('move-state');
    empty.appendChild(el('div', null, '没有找到可以搬家的个人文件'));
    empty.appendChild(el('div', 'state-hint', '只会搬视频、照片、音乐和压缩包；系统与程序文件不会出现在这里。'));
    wrap.appendChild(empty);
  } else {
    const list = div('move-items');
    for (const item of items) list.appendChild(buildMoveRow(item));
    wrap.appendChild(list);
  }
  content.appendChild(wrap);
  updateMoveSpaceStatus();
  updateMoveSelectAll();

  if (foot) {
    foot.hidden = false;
    const info = el('div', 'move-foot-info');
    const actions = div('move-foot-actions');
    actions.appendChild(button('返回', 'btn btn-ghost', exitMoveFlow));
    const goBtn = button('搬过去', 'btn btn-accent', startMoveExecute);
    goBtn.dataset.role = 'move-go';
    actions.appendChild(goBtn);
    foot.appendChild(info);
    foot.appendChild(actions);
    updateMoveFoot();
    updateMovePathUI();
  }
}

async function startMoveExecute() {
  if (!moveCanConfirm()) {
    toast('当前选择或目标盘不可用，请先检查', 'info');
    return;
  }
  const nodeIds = Array.from(state.move.selection.keys());
  if (!nodeIds.length) return;
  const target = state.move.target;
  const totalBytes = moveSelectionBytes();
  state.move.error = null;
  state.move.stage = 'exec';
  state.move.progress = {
    state: 'running',
    done: 0,
    total: nodeIds.length,
    copiedBytes: 0,
    totalBytes: totalBytes,
    current: '',
  };
  renderMove();
  try {
    const response = await api('/api/move/execute', {
      method: 'POST',
      body: {
        target: target,
        nodeIds: nodeIds,
        deleteSource: true,
        targetPath: String(state.move.targetPath || '').trim(),
      },
    });
    if (!response || !response.jobId) throw new ApiError('搬家任务启动失败', 'NO_JOB', 0);
    state.move.jobId = response.jobId;
    state.move.progress.total = Number(response.total) || nodeIds.length;
    state.move.progress.totalBytes = Number(response.totalBytes) || totalBytes;
    state.move.progress.targetRoot = response.targetRoot || '';
    scheduleMovePoll(0);
  } catch (err) {
    state.move.stage = 'candidates';
    state.move.error = (err && err.message) || '搬家失败';
    toastError(err);
    renderMove();
  }
}

function scheduleMovePoll(delay) {
  clearTimeout(state.move.timer);
  state.move.timer = setTimeout(async function () {
    const jobId = state.move.jobId;
    if (!jobId) return;
    try {
      const status = await api('/api/move/status?jobId=' + encodeURIComponent(jobId));
      if (!status || !status.state) throw new ApiError('搬家状态无效', 'BAD_STATUS', 0);
      if (status.state === 'running') {
        const targetRoot = state.move.progress && state.move.progress.targetRoot;
        state.move.progress = status;
        if (targetRoot) state.move.progress.targetRoot = targetRoot;
        if (state.move.stage === 'exec') renderMove();
        scheduleMovePoll(400);
        return;
      }
      if (status.state === 'done') {
        if (!status.reportId) {
          toast('搬家完成，但服务未返回报告 ID', 'error');
          state.move.stage = 'candidates';
          state.move.error = '搬家完成，但没有拿到结果报告';
          renderMove();
          return;
        }
        const report = await api('/api/move/report?reportId=' + encodeURIComponent(status.reportId));
        state.move.report = report || {};
        state.move.stage = 'result';
        state.move.progress = status;
        state.checkup.stale = true;
        clearAdviceState();
        renderMove();
        loadVolumes(true).catch(function () { /* 静默 */ });
        return;
      }
      state.move.stage = 'candidates';
      state.move.error = status.error || '搬家失败';
      toast('搬家失败' + (status.error ? '：' + status.error : ''), 'error');
      renderMove();
    } catch (err) {
      state.move.stage = 'candidates';
      state.move.error = (err && err.message) || '搬家失败';
      toastError(err);
      renderMove();
    }
  }, delay);
}

function moveCopiedRow(entry) {
  const row = div('move-copy-row');
  const from = el('span', 'move-copy-from', (entry && entry.from) || '');
  from.title = (entry && entry.from) || '';
  row.appendChild(from);
  row.appendChild(el('span', 'move-copy-arrow', '→'));
  const to = el('span', 'move-copy-to', (entry && entry.to) || '');
  to.title = (entry && entry.to) || '';
  row.appendChild(to);
  row.appendChild(el('span', 'move-copy-bytes', formatBytes(entry && entry.bytes)));
  return row;
}

async function openTargetFolder(root) {
  const path = String(root || '').trim();
  if (!path) {
    toast('没有可打开的目标路径', 'info');
    return;
  }
  try {
    const result = await api('/api/open', { method: 'POST', body: { path: path } });
    toast('已在资源管理器中打开：' + ((result && result.path) || path), 'success');
  } catch (err) {
    toastError(err);
  }
}

function renderMoveResult(content, foot) {
  const report = state.move.report || {};
  const copied = Array.isArray(report.copied) ? report.copied : [];
  const failed = Array.isArray(report.failed) ? report.failed : [];
  const skipped = Array.isArray(report.skipped) ? report.skipped : [];
  const copiedBytes = Number(report.copiedBytes) || 0;
  const targetRoot = report.targetRoot || state.move.progress && state.move.progress.targetRoot || '';

  const wrap = div('move-result');
  const hero = div('move-result-hero');
  hero.appendChild(el('div', 'move-result-kicker', '本次搬家'));
  const title = div('move-result-title');
  title.appendChild(document.createTextNode('已搬走 '));
  const split = splitBytes(copiedBytes);
  title.appendChild(el('span', 'move-result-big', split.value + ' ' + split.unit));
  title.appendChild(document.createTextNode(' 到 ' + targetRoot));
  hero.appendChild(title);
  const stats = div('report-stats');
  stats.appendChild(el('span', 'stat-ok', '已搬走 ' + formatInt(copied.length) + ' 项'));
  stats.appendChild(el('span', 'stat-bad', '失败 ' + formatInt(failed.length) + ' 项'));
  stats.appendChild(el('span', 'stat-warn', '跳过 ' + formatInt(skipped.length) + ' 项'));
  stats.appendChild(el('span', null, '用时 ' + formatDuration(report.elapsedMs)));
  hero.appendChild(stats);
  wrap.appendChild(hero);

  const maxRows = 50;
  const copiedSection = div('report-section');
  const copiedHead = el('h3', null, '已搬走');
  copiedHead.appendChild(el('span', 'report-count', formatInt(copied.length) + ' 项'));
  copiedHead.appendChild(el('span', 'report-sec-bytes', formatBytes(copiedBytes)));
  copiedSection.appendChild(copiedHead);
  const copiedRows = div('move-copy-rows');
  if (!copied.length) copiedRows.appendChild(el('div', 'report-empty', '无'));
  else {
    for (const entry of copied.slice(0, maxRows)) copiedRows.appendChild(moveCopiedRow(entry));
  }
  copiedSection.appendChild(copiedRows);
  if (copied.length > maxRows) {
    copiedSection.appendChild(el('div', 'report-truncated',
      '仅显示前 ' + maxRows + ' 条，共 ' + formatInt(copied.length) + ' 条。'));
  }
  wrap.appendChild(copiedSection);

  const failedSection = div('report-section');
  const failedHead = el('h3', null, '失败');
  failedHead.appendChild(el('span', 'report-count', formatInt(failed.length) + ' 项'));
  failedSection.appendChild(failedHead);
  const failedRows = div('report-rows');
  if (!failed.length) failedRows.appendChild(el('div', 'report-empty', '无'));
  else {
    for (const entry of failed.slice(0, maxRows)) {
      failedRows.appendChild(reportRow(
        entry.path, entry.code !== undefined ? '#' + entry.code : 'FAILED',
        'report-mode', entry.message || entry.reason || '失败', 'report-msg'
      ));
    }
  }
  failedSection.appendChild(failedRows);
  if (failed.length > maxRows) {
    failedSection.appendChild(el('div', 'report-truncated',
      '仅显示前 ' + maxRows + ' 条，共 ' + formatInt(failed.length) + ' 条。'));
  }
  wrap.appendChild(failedSection);

  const skippedSection = div('report-section');
  const skippedHead = el('h3', null, '跳过');
  skippedHead.appendChild(el('span', 'report-count', formatInt(skipped.length) + ' 项'));
  skippedSection.appendChild(skippedHead);
  const skippedRows = div('report-rows');
  if (!skipped.length) skippedRows.appendChild(el('div', 'report-empty', '无'));
  else {
    for (const entry of skipped.slice(0, maxRows)) {
      skippedRows.appendChild(reportRow(
        entry.path, entry.reason || 'SKIPPED', 'report-mode',
        entry.message || '已跳过', 'report-msg'
      ));
    }
  }
  skippedSection.appendChild(skippedRows);
  if (skipped.length > maxRows) {
    skippedSection.appendChild(el('div', 'report-truncated',
      '仅显示前 ' + maxRows + ' 条，共 ' + formatInt(skipped.length) + ' 条。'));
  }
  wrap.appendChild(skippedSection);

  const note = div('move-result-note');
  note.appendChild(document.createTextNode('原文件已从 C 盘删除，新位置：'));
  note.appendChild(el('span', 'mono', targetRoot));
  wrap.appendChild(note);
  const openRow = div('move-result-actions');
  openRow.appendChild(button('打开目标文件夹', 'btn btn-ghost', function () {
    openTargetFolder(targetRoot);
  }));
  openRow.appendChild(el('span', 'move-result-hint', '可在资源管理器中打开目标文件夹查看这些文件。'));
  wrap.appendChild(openRow);
  content.appendChild(wrap);

  if (foot) {
    foot.hidden = false;
    const info = el('div', 'move-foot-info',
      '搬家完成 · 用时 ' + formatDuration(report.elapsedMs));
    const actions = div('move-foot-actions');
    actions.appendChild(button('返回', 'btn btn-ghost', exitMoveFlow));
    actions.appendChild(button('重新扫描', 'btn btn-primary', startScan));
    foot.appendChild(info);
    foot.appendChild(actions);
  }
}

function renderMoveProgress(content) {
  const progress = state.move.progress || {};
  const totalBytes = Number(progress.totalBytes) || 0;
  const copiedBytes = Number(progress.copiedBytes) || 0;
  const total = Number(progress.total) || 0;
  const done = Number(progress.done) || 0;
  const panel = div('move-exec');
  panel.appendChild(el('div', 'move-exec-title',
    total ? '正在搬到 ' + (state.move.target || '') + ' 盘（' + done + ' / ' + total + '）'
      : '正在搬家…'));
  const track = div('exec-track');
  const fill = div('exec-fill');
  const percent = totalBytes > 0 ? Math.min(100, (copiedBytes / totalBytes) * 100)
    : (total > 0 ? (done / total) * 100 : 0);
  fill.style.width = percent.toFixed(1) + '%';
  track.appendChild(fill);
  panel.appendChild(track);
  const stats = div('exec-stats');
  stats.appendChild(el('span', null, '已复制 ' + formatBytes(copiedBytes) + ' / ' + formatBytes(totalBytes)));
  stats.appendChild(el('span', null, '处理进度 ' + Math.floor(percent) + '%'));
  panel.appendChild(stats);
  if (progress.current) {
    const current = el('div', 'exec-current', progress.current);
    current.title = progress.current;
    panel.appendChild(current);
  }
  panel.appendChild(el('div', 'exec-hint', '复制过程中请勿关闭 DiskCleaner 进程。'));
  content.appendChild(panel);
}

function renderMove() {
  const content = els.moveContent;
  if (!content) return;
  const foot = els.moveFoot;
  const stage = state.move.loading ? 'loading' : state.move.stage;
  if (state.move._renderedStage !== stage) {
    state.move._renderedStage = stage;
    if (els.moveScroll) els.moveScroll.scrollTop = 0;
  }
  clearNode(content);
  if (foot) {
    clearNode(foot);
    foot.hidden = true;
  }
  if (state.move.loading) {
    const loading = div('move-state');
    loading.appendChild(div('spinner'));
    loading.appendChild(el('div', null, '正在挑选可以搬走的个人文件…'));
    content.appendChild(loading);
    return;
  }
  if (state.move.stage === 'exec') {
    renderMoveProgress(content);
    return;
  }
  if (state.move.stage === 'result') {
    renderMoveResult(content, foot);
    return;
  }
  renderMoveCandidates(content, foot);
}


// ═════════════════════════════ 「浏览磁盘」手选项目：计划确认弹窗（保留原有功能） ═════════════════════════════

async function requestPlan(nodeIds) {
  const ids = Array.from(new Set((nodeIds || [])
    .map(function (x) { return Number(x); })
    .filter(function (x) { return Number.isFinite(x); })));
  if (!ids.length) {
    toast('请先选择要清理的项目', 'info');
    return;
  }
  openModal({
    title: '清理计划',
    sub: '确认后才会执行删除',
    wide: true,
    body: loadingBlock('正在生成清理计划…'),
  });
  try {
    const plan = await api('/api/plan', { method: 'POST', body: { nodeIds: ids } });
    state.plan = plan;
    renderPlan(plan);
  } catch (err) {
    toastError(err);
    closeModal();
  }
}

function renderPlan(plan) {
  const record = openModal({
    title: '清理计划',
    sub: '确认后才会执行删除',
    wide: true,
    body: div('plan-body'),
  });
  const body = record.body;
  const foot = record.foot;
  foot.hidden = false;
  clearNode(body);
  clearNode(foot);
  foot.classList.add('split');

  const items = plan && Array.isArray(plan.items) ? plan.items : [];
  const blocked = plan && Array.isArray(plan.blocked) ? plan.blocked : [];
  const totalBytes = Number(plan && plan.totalBytes) || 0;
  const permanentBytes = Number(plan && plan.permanentBytes) || 0;

  const summary = div('plan-summary');
  summary.appendChild(el('span', null, '计划清理 ' + items.length + ' 项'));
  summary.appendChild(el('span', null, '共 ' + formatBytes(totalBytes)));
  if (permanentBytes > 0) {
    const permanentSpan = el('span', null, '永久删除 ');
    const permanentValue = el('span', 'plan-perm', formatBytes(permanentBytes));
    permanentSpan.appendChild(permanentValue);
    summary.appendChild(permanentSpan);
  }
  if (blocked.length) {
    summary.appendChild(el('span', null, '被拒绝 ' + blocked.length + ' 项'));
  }
  body.appendChild(summary);

  if (permanentBytes > 0) {
    body.appendChild(el('div', 'plan-warn',
      '以下文件超过回收站配额，将被永久删除且无法恢复'));
  }

  if (blocked.length) {
    const section = div('plan-blocked');
    section.appendChild(el('h3', null, '被拒绝的项目（' + blocked.length + '）'));
    const maxBlocked = 100;
    blocked.slice(0, maxBlocked).forEach(function (entry) {
      const row = div('blocked-row');
      const code = el('span', 'blocked-code', entry.reason || 'BLOCKED');
      code.title = '节点 #' + entry.nodeId + (entry.reason ? ' · ' + entry.reason : '');
      row.appendChild(code);
      row.appendChild(el('span', null,
        (entry.message || '被安全闸门拒绝') + '（节点 #' + entry.nodeId + '）'));
      section.appendChild(row);
    });
    if (blocked.length > maxBlocked) {
      section.appendChild(el('div', 'plan-note', '仅显示前 ' + maxBlocked + ' 条，共 ' + blocked.length + ' 条。'));
    }
    body.appendChild(section);
  }

  const groups = new Map();
  for (const item of items) {
    const tier = item.tier || 'unknown';
    if (!groups.has(tier)) groups.set(tier, []);
    groups.get(tier).push(item);
  }

  let rendered = 0;
  let truncated = 0;
  for (const tier of TIER_ORDER) {
    const list = groups.get(tier);
    if (!list || !list.length) continue;
    groups.delete(tier);
    if (rendered >= 200) {
      truncated += list.length;
      continue;
    }
    const groupEl = div('plan-group');
    let groupBytes = 0;
    for (const item of list) groupBytes += Number(item.bytes) || 0;
    const heading = el('h3', null, '');
    heading.appendChild(tierBadge(tier));
    heading.appendChild(el('span', null, '（' + list.length + ' 项）'));
    heading.appendChild(el('span', 'plan-group-bytes', formatBytes(groupBytes)));
    groupEl.appendChild(heading);

    for (const item of list) {
      if (rendered >= 200) {
        truncated++;
        continue;
      }
      rendered++;
      const row = div('plan-item');
      const pathEl = el('div', 'plan-path', item.path || '');
      pathEl.title = item.path || '';
      row.appendChild(pathEl);
      const tierWrap = div('plan-tier');
      tierWrap.appendChild(tierBadge(tier));
      row.appendChild(tierWrap);
      const mode = item.mode === 'permanent' ? 'permanent' : 'recycle';
      row.appendChild(el('span', 'plan-mode ' + mode, mode === 'permanent' ? '永久删除' : '回收站'));
      row.appendChild(el('div', 'plan-bytes', formatBytes(item.bytes)));
      groupEl.appendChild(row);
    }
    body.appendChild(groupEl);
  }

  if (groups.size) {
    for (const [tier, list] of groups) {
      truncated += list.length;
    }
  }

  if (truncated > 0) {
    body.appendChild(el('div', 'plan-truncated',
      '仅显示前 ' + rendered + ' 项，共 ' + items.length + ' 项。'));
  }

  if (!items.length) {
    body.appendChild(el('div', 'plan-note', '没有可执行的项目，请返回修改选择。'));
  }

  const info = el('div', 'foot-info', '计划 ID：' + (plan && plan.planId ? plan.planId : '—'));
  const cancelBtn = button('取消', 'btn btn-ghost', closeModal);
  const confirmBtn = button('确认执行', 'btn btn-danger', confirmExecute);
  confirmBtn.disabled = items.length === 0;
  foot.appendChild(info);
  const btns = div('foot-btns');
  btns.appendChild(cancelBtn);
  btns.appendChild(confirmBtn);
  foot.appendChild(btns);
}

async function confirmExecute() {
  const plan = state.plan;
  if (!plan || !plan.planId) return;
  state.exec.context = 'modal';
  openModal({
    title: '正在清理',
    sub: '请等待执行完成',
    wide: true,
    body: loadingBlock('正在启动执行…'),
  });
  try {
    const response = await api('/api/execute', {
      method: 'POST',
      body: { planId: plan.planId, confirmToken: plan.planId },
    });
    if (!response || !response.jobId) {
      throw new ApiError('执行任务启动失败', 'NO_JOB', 0);
    }
    state.exec.jobId = response.jobId;
    state.exec.running = true;
    state.exec.timer = null;
    renderExecProgress({
      state: 'running',
      done: 0,
      total: (plan.items || []).length,
      freedBytes: 0,
      current: '',
    });
    scheduleExecutePoll(0);
  } catch (err) {
    toastError(err);
    renderPlan(plan);
  }
}

function buildExecPanel(status, plan) {
  const total = Number(status && status.total) || 0;
  const done = Math.min(Number(status && status.done) || 0, total || Number.MAX_SAFE_INTEGER);
  const items = plan && Array.isArray(plan.items) ? plan.items : [];
  const modes = checkupPlanModes(plan);
  const panel = div('exec-panel');
  panel.appendChild(el('div', 'exec-title',
    total ? '正在清理文件（' + done + ' / ' + total + '）' : '正在清理文件…'));

  if (items.length) {
    const modeLine = div('exec-mode-line');
    modeLine.appendChild(el('span', 'exec-mode-tag',
      '直接删除 ' + formatInt(modes.permanent) + ' 项（缓存）'));
    modeLine.appendChild(el('span', 'exec-mode-tag recycle',
      '送回收站 ' + formatInt(modes.recycle) + ' 项（可还原）'));
    panel.appendChild(modeLine);
  }

  const track = div('exec-track');
  const fill = div('exec-fill');
  fill.style.width = (total > 0 ? (done / total) * 100 : 0).toFixed(1) + '%';
  track.appendChild(fill);
  panel.appendChild(track);

  const stats = div('exec-stats');
  stats.appendChild(el('span', null, '已释放 ' + formatBytes((status && status.freedBytes) || 0)));
  stats.appendChild(el('span', null, '处理进度 ' + (total ? Math.floor((done / total) * 100) : 0) + '%'));
  panel.appendChild(stats);

  if (items.length && done < total) {
    // 后端先并行直接删除缓存，再分批送回收站；没有 phase 字段，用已完成数推断当前阶段。
    const currentMode = done < modes.permanent ? 'permanent' : 'recycle';
    panel.appendChild(el('div', 'exec-phase',
      '当前：' + (currentMode === 'permanent'
        ? '直接删除缓存（可重建）'
        : '送回收站（可还原）')));
  }

  if (status && status.current) {
    const current = el('div', 'exec-current', status.current);
    current.title = status.current;
    panel.appendChild(current);
  }
  panel.appendChild(el('div', 'exec-hint', '删除进行中，请勿关闭 DiskCleaner 进程。'));
  return panel;
}

function renderExecProgress(status) {
  const record = state.modal;
  if (!record) return;
  if (record.titleEl) record.titleEl.textContent = '正在清理';
  clearNode(record.body);
  clearNode(record.foot);
  record.foot.hidden = true;
  record.body.appendChild(buildExecPanel(status));
}

function scheduleExecutePoll(delay) {
  clearTimeout(state.exec.timer);
  state.exec.timer = setTimeout(async function () {
    const jobId = state.exec.jobId;
    if (!jobId) return;
    try {
      const status = await api('/api/execute/status?jobId=' + encodeURIComponent(jobId));
      if (!status || !status.state) throw new ApiError('执行状态无效', 'BAD_STATUS', 0);
      if (status.state === 'running') {
        if (state.exec.context === 'checkup') {
          state.checkup.exec = status;
          if (state.checkup.stage === 'exec') renderCheckup();
        } else {
          renderExecProgress(status);
        }
        scheduleExecutePoll(400);
        return;
      }
      if (status.state === 'done') {
        state.exec.running = false;
        if (!status.reportId) {
          toast('执行完成，但服务未返回报告 ID', 'error');
          if (state.exec.context === 'checkup') {
            state.checkup.stage = 'report';
            renderCheckup();
          }
          return;
        }
        const report = await api('/api/report?reportId=' + encodeURIComponent(status.reportId));
        if (state.exec.context === 'checkup') {
          state.checkup.report = report;
          state.checkup.stale = true;
          state.checkup.stage = 'result';
          state.checkup.plan = null;
          state.checkup.exec = null;
          state.checkup.selection.clear();
          renderCheckup();
        } else {
          renderReport(report);
        }
        afterCleanup();
        return;
      }
      state.exec.running = false;
      toast('清理执行失败' + (status.error ? '：' + status.error : ''), 'error');
      if (state.exec.context === 'checkup') {
        state.checkup.stage = 'report';
        renderCheckup();
      }
    } catch (err) {
      state.exec.running = false;
      toastError(err);
      if (state.exec.context === 'checkup' && state.checkup.stage === 'exec') {
        state.checkup.stage = 'report';
        renderCheckup();
      }
    }
  }, delay);
}

async function afterCleanup() {
  state.selection.clear();
  state.plan = null;
  updateSelectionBar();
  refreshDetailCheckbox();
  try {
    await loadVolumes(true);
  } catch (err) { /* 静默 */ }
  if (state.scanned) {
    await Promise.allSettled([
      loadChildren(state.view.anchor, true),
      loadTreemap(state.view.anchor),
      state.detail.node ? loadDetail(state.detail.node.id) : Promise.resolve(null),
    ]);
  }
}

function reportRow(path, tag, tagClass, thirdText, thirdClass) {
  const row = div('report-row');
  const pathEl = el('span', 'report-path', path || '');
  pathEl.title = path || '';
  row.appendChild(pathEl);
  const tagEl = el('span', tagClass || 'report-mode', tag || '');
  if (tag) tagEl.title = tag;
  row.appendChild(tagEl);
  const third = el('span', thirdClass || 'report-bytes', thirdText || '');
  third.title = thirdText || '';
  row.appendChild(third);
  return row;
}

function buildReportContent(report, heroLabel) {
  const wrap = div('report-body');
  const deleted = Array.isArray(report && report.deleted) ? report.deleted : [];
  const skipped = Array.isArray(report && report.skipped) ? report.skipped : [];
  const failed = Array.isArray(report && report.failed) ? report.failed : [];
  const freed = Number(report && report.freedBytes) || 0;
  let deletedBytes = 0;
  for (const entry of deleted) deletedBytes += Number(entry.bytes) || 0;

  const hero = div('report-hero');
  hero.appendChild(el('div', 'report-freed-label', heroLabel || '已释放空间'));
  hero.appendChild(el('div', 'report-freed', formatBytes(freed)));
  const stats = div('report-stats');
  stats.appendChild(el('span', 'stat-ok', '已删除 ' + formatInt(deleted.length) + ' 项'));
  stats.appendChild(el('span', 'stat-warn', '已跳过 ' + formatInt(skipped.length) + ' 项'));
  stats.appendChild(el('span', 'stat-bad', '失败 ' + formatInt(failed.length) + ' 项'));
  stats.appendChild(el('span', null, '用时 ' + formatDuration(report && report.elapsedMs)));
  hero.appendChild(stats);
  wrap.appendChild(hero);

  const maxRows = 50;

  // 已删除
  const deletedSection = div('report-section');
  const deletedHead = el('h3', null, '已删除');
  deletedHead.appendChild(el('span', 'report-count', formatInt(deleted.length) + ' 项'));
  deletedHead.appendChild(el('span', 'report-sec-bytes', formatBytes(deletedBytes)));
  deletedSection.appendChild(deletedHead);
  const deletedRows = div('report-rows');
  if (!deleted.length) {
    deletedRows.appendChild(el('div', 'report-empty', '无'));
  } else {
    for (const entry of deleted.slice(0, maxRows)) {
      deletedRows.appendChild(reportRow(
        entry.path,
        entry.mode === 'permanent' ? '永久删除' : '回收站',
        entry.mode === 'permanent' ? 'report-mode permanent' : 'report-mode',
        formatBytes(entry.bytes),
        'report-bytes'
      ));
    }
  }
  deletedSection.appendChild(deletedRows);
  if (deleted.length > maxRows) {
    deletedSection.appendChild(el('div', 'report-truncated',
      '仅显示前 ' + maxRows + ' 条，共 ' + formatInt(deleted.length) + ' 条。'));
  }
  wrap.appendChild(deletedSection);

  // 已跳过
  const skippedSection = div('report-section');
  const skippedHead = el('h3', null, '已跳过');
  skippedHead.appendChild(el('span', 'report-count', formatInt(skipped.length) + ' 项'));
  skippedSection.appendChild(skippedHead);
  const skippedRows = div('report-rows');
  if (!skipped.length) {
    skippedRows.appendChild(el('div', 'report-empty', '无'));
  } else {
    for (const entry of skipped.slice(0, maxRows)) {
      skippedRows.appendChild(reportRow(
        entry.path,
        entry.reason || 'SKIPPED',
        'report-mode',
        entry.message || '已跳过',
        'report-msg'
      ));
    }
  }
  skippedSection.appendChild(skippedRows);
  if (skipped.length > maxRows) {
    skippedSection.appendChild(el('div', 'report-truncated',
      '仅显示前 ' + maxRows + ' 条，共 ' + formatInt(skipped.length) + ' 条。'));
  }
  wrap.appendChild(skippedSection);

  // 失败
  const failedSection = div('report-section');
  const failedHead = el('h3', null, '失败');
  failedHead.appendChild(el('span', 'report-count', formatInt(failed.length) + ' 项'));
  failedSection.appendChild(failedHead);
  const failedRows = div('report-rows');
  if (!failed.length) {
    failedRows.appendChild(el('div', 'report-empty', '无'));
  } else {
    for (const entry of failed.slice(0, maxRows)) {
      failedRows.appendChild(reportRow(
        entry.path,
        entry.code !== undefined ? '#' + entry.code : 'FAILED',
        'report-mode',
        entry.message || '失败',
        'report-msg'
      ));
    }
  }
  failedSection.appendChild(failedRows);
  if (failed.length > maxRows) {
    failedSection.appendChild(el('div', 'report-truncated',
      '仅显示前 ' + maxRows + ' 条，共 ' + formatInt(failed.length) + ' 条。'));
  }
  wrap.appendChild(failedSection);

  return wrap;
}

function renderReport(report) {
  const record = openModal({
    title: '清理完成',
    sub: '清理结果报告',
    wide: true,
    body: div('report-body'),
  });
  const foot = record.foot;
  clearNode(record.body);
  clearNode(foot);
  record.body.appendChild(buildReportContent(report, '已释放空间'));
  foot.hidden = false;
  foot.classList.add('split');

  const left = div('foot-btns');
  const exportLink = document.createElement('a');
  exportLink.className = 'btn btn-ghost';
  exportLink.href = '/api/export?format=json';
  exportLink.textContent = '导出报告';
  exportLink.title = '导出最近一次清理报告（JSON）';
  if (MOCK) {
    exportLink.addEventListener('click', function (event) {
      event.preventDefault();
      downloadMockReport(report);
    });
  }
  left.appendChild(exportLink);
  left.appendChild(button('重新扫描', 'btn btn-primary', function () {
    closeModal();
    startScan();
  }));
  const right = div('foot-btns');
  right.appendChild(button('关闭', 'btn btn-ghost', closeModal));
  foot.appendChild(left);
  foot.appendChild(right);
}

// ═════════════════════════════ 事件绑定 ═════════════════════════════

function bindEvents() {
  els.volumeSelect.addEventListener('change', function () {
    const letter = els.volumeSelect.value;
    const volume = state.volumes.find(function (v) { return v.letter === letter; });
    if (!volume) return;
    const changed = !state.volume || state.volume.letter !== volume.letter;
    state.volume = volume;
    renderVolumeMeter(volume);
    if (changed && state.scanned) {
      clearMoveState();
      clearCheckupState();
      setMode('browse');
      resetView('已切换磁盘，请重新扫描');
    }
  });

  els.scanBtn.addEventListener('click', startScan);
  els.scanCancelBtn.addEventListener('click', cancelScan);

  els.modeSwitchBtn.addEventListener('click', function () {
    if (state.mode === 'move') {
      exitMoveFlow();
    } else if (state.mode === 'checkup') {
      switchToBrowse();
    } else {
      openCheckupFromBrowse(true);
    }
  });

  els.moveBtn.addEventListener('click', enterMoveFlow);
  els.elevateBtn.addEventListener('click', requestElevation);
  els.elevationRefreshBtn.addEventListener('click', function () {
    location.reload();
  });

  els.sortSelect.addEventListener('change', function () {
    state.list.sort = els.sortSelect.value;
    state.list.order = els.sortSelect.value === 'name' ? 'asc' : 'desc';
    if (state.scanned) loadChildren(state.view.anchor, true);
  });

  const applyFilter = debounce(function () {
    state.list.filter = els.filterInput.value.trim();
    if (state.scanned) loadChildren(state.view.anchor, true);
  }, 240);
  els.filterInput.addEventListener('input', applyFilter);
  els.filterInput.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') {
      els.filterInput.value = '';
      state.list.filter = '';
      if (state.scanned) loadChildren(state.view.anchor, true);
      els.filterInput.blur();
    }
  });

  els.childrenRows.addEventListener('click', function (event) {
    const row = event.target.closest ? event.target.closest('.row') : null;
    if (!row) return;
    const index = Number(row.dataset.index);
    const item = state.list.items[index];
    if (!item) return;
    handleRowActivate(item, index);
  });

  els.childrenScroll.addEventListener('scroll', function () {
    if (state.list.scrollRaf) return;
    state.list.scrollRaf = requestAnimationFrame(function () {
      state.list.scrollRaf = 0;
      renderList();
      maybeLoadMore();
    });
  }, { passive: true });

  els.planBtn.addEventListener('click', function () {
    const nodeIds = Array.from(state.selection.keys());
    if (!nodeIds.length) {
      toast('请先选择要清理的项目', 'info');
      return;
    }
    requestPlan(nodeIds);
  });

  els.suggestBtn.addEventListener('click', function () {
    openCheckupFromBrowse(false);
  });

  document.addEventListener('keydown', onKeyDown);

  window.addEventListener('resize', function () {
    hideTreemapTip();
    renderList();
  });
}

function onKeyDown(event) {
  if (state.modal) {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeModal();
    }
    return;
  }
  const target = event.target;
  const tag = target && target.tagName ? target.tagName.toUpperCase() : '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    if (event.key === 'Escape') target.blur();
    return;
  }
  if (event.key === 'Escape') {
    hideTreemapTip();
    if (state.mode === 'move') {
      event.preventDefault();
      exitMoveFlow();
    } else if (state.mode === 'checkup') {
      if (state.checkup.stage === 'plan') {
        event.preventDefault();
        checkupBackToReport();
      } else if (state.checkup.stage === 'report' && state.checkup.data) {
        // 报告页按 Esc 不做破坏性动作
      }
    }
    return;
  }
  if (state.mode === 'checkup' || state.mode === 'move') return;
  if (!state.scanned) return;

  const items = state.list.items;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    if (!items.length) return;
    event.preventDefault();
    moveCursor(event.key === 'ArrowDown' ? 1 : -1);
  } else if (event.key === 'Enter') {
    const item = items[state.list.cursor];
    if (item) {
      event.preventDefault();
      handleRowActivate(item, state.list.cursor);
    }
  } else if (event.key === 'ArrowLeft') {
    if (state.view.crumbs.length > 1) {
      event.preventDefault();
      goCrumb(state.view.crumbs.length - 2);
    }
  } else if (event.key === 'ArrowRight') {
    const item = items[state.list.cursor];
    if (item && item.isDir) {
      event.preventDefault();
      handleRowActivate(item, state.list.cursor);
    }
  } else if (event.key === ' ' || event.key === 'Spacebar') {
    const node = state.detail.node;
    if (node) {
      event.preventDefault();
      if (node.deletable === false) return;
      if (state.selection.has(node.id)) removeSelection(node.id);
      else addSelection(node);
    }
  }
}

// ═════════════════════════════ 初始化 ═════════════════════════════

async function init() {
  cacheDom();
  setupTreemap();
  bindEvents();
  setMode('browse');
  updateSelectionBar();
  renderBreadcrumb();
  updateListMeta();
  updateEmptyTexts();
  loadElevation();
  try {
    await loadVolumes();
  } catch (err) {
    // loadVolumes 已负责提示与空状态渲染
  }
  tryRestoreScanStatus();
}

// ═════════════════════════════════════════════════════════════════════════
// Mock 后端（仅在 ?mock=1 时启用；保留下来用于离线调试 / 视觉验收）
// ═════════════════════════════════════════════════════════════════════════

const MOCK_GB = 1024 * 1024 * 1024;
const MOCK_NOW_BASE = 1765000000000;

const mockState = {
  root: 'C:\\',
  volumes: [],
  scan: { state: 'done', scanId: 'mock-scan-0', startedAt: Date.now() - 12400, elapsedMs: 12400 },
  planSeq: 0,
  jobSeq: 0,
  moveSeq: 0,
  lastPlan: null,
  job: null,
  report: null,
  moveJob: null,
  moveReport: null,
};

const mockNodesById = new Map();

function mockExt(name, isDir) {
  if (isDir) return 'dir';
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : 'other';
}

function mockDef(id, parent, name, isDir, sizeGB, tier, ruleId, reason, regen, requiresAdmin, deletable) {
  const size = Math.max(1, Math.round(sizeGB * MOCK_GB));
  const files = isDir ? Math.max(12, Math.round(sizeGB * 2600)) : 1;
  const dirs = isDir ? Math.max(2, Math.round(sizeGB * 32)) : 0;
  return {
    id: id,
    parent: parent,
    name: name,
    isDir: !!isDir,
    size: size,
    alloc: Math.round(size * 1.01),
    files: files,
    dirs: dirs,
    mtime: MOCK_NOW_BASE - id * 1234567,
    tier: tier || 'unknown',
    ruleId: ruleId || '',
    reason: reason || '',
    regen: regen || '',
    requiresAdmin: !!requiresAdmin,
    deletable: deletable !== 0,
    ext: mockExt(name, !!isDir),
  };
}

function buildMockTree() {
  mockNodesById.clear();
  const defs = [
    // 根目录的子项
    [1, 0, 'Windows', 1, 41.2, 'forbidden', 'sys.windows', '系统目录，删除会导致系统无法启动', '不会重建', 1, 0],
    [2, 0, 'Users', 1, 68.5, 'unknown', '', '', '', 0, 1],
    [3, 0, 'Program Files', 1, 24.1, 'forbidden', 'sys.programfiles', '程序安装目录，删除会破坏已安装软件', '不会重建', 1, 0],
    [4, 0, 'Program Files (x86)', 1, 12.3, 'forbidden', 'sys.programfiles', '程序安装目录，删除会破坏已安装软件', '不会重建', 1, 0],
    [5, 0, 'ProgramData', 1, 8.4, 'optional', 'data.programdata', '部分软件缓存可清理，删除可能影响软件', '部分自动重建', 1, 1],
    [6, 0, '$Recycle.Bin', 1, 1.8, 'safe', 'recycle.bin', '回收站中的已删除文件', '不会重建', 0, 1],
    [7, 0, 'Recovery', 1, 0.7, 'forbidden', 'sys.recovery', '系统恢复分区数据', '不会重建', 1, 0],
    [8, 0, 'System Volume Information', 1, 0.2, 'forbidden', 'sys.vss', '系统还原点与卷影副本', '不会重建', 1, 0],
    [9, 0, 'pagefile.sys', 0, 8.0, 'forbidden', 'sys.pagefile', '虚拟内存页面文件，删除会导致系统不稳定', '重启后重建', 1, 0],
    [10, 0, 'hiberfil.sys', 0, 6.4, 'optional', 'sys.hiberfil', '休眠文件，删除后无法使用休眠', '开启休眠后重建', 1, 1],
    [11, 0, 'swapfile.sys', 0, 0.25, 'optional', '', '', '', 1, 1],
    [12, 0, 'Windows.old', 1, 23.0, 'optional', 'upgrade.windowsold', '旧版 Windows 备份，回滚与重置会用到', '不会重建', 1, 1],
    [13, 0, 'Config.Msi', 1, 0.9, 'unknown', '', '', '', 1, 1],
    [14, 0, 'Temp', 1, 0.08, 'safe', 'temp.root', '系统临时文件', '使用中自动重建', 0, 1],
    [15, 0, 'PerfLogs', 1, 0.002, 'safe', 'logs.perf', '系统性能日志', '自动重建', 0, 1],
    [16, 0, 'autoexec.bat', 0, 0.0001, 'unknown', '', '', '', 0, 1],
    [17, 0, 'bootmgr', 0, 0.0005, 'forbidden', 'sys.boot', '引导管理器', '不会重建', 1, 0],
    [18, 0, 'dump.dmp', 0, 1.2, 'safe', 'dump.memory', '系统内存转储文件', '不会重建', 0, 1],
    [19, 0, 'DumpStack.log.tmp', 0, 0.8, 'unknown', '', '', '', 0, 1],
    [20, 0, 'DumpStack.log', 0, 0.6, 'unknown', '', '', '', 0, 1],
    [21, 0, 'BOOTSECT.BAK', 0, 0.4, 'forbidden', 'sys.boot', '引导扇区备份', '不会重建', 1, 0],
    [22, 0, 'NTUSER.DAT', 0, 0.3, 'forbidden', 'sys.registry', '用户注册表配置单元', '不会重建', 1, 0],
    [23, 0, 'NTUSER.DAT.LOG', 0, 0.25, 'unknown', '', '', '', 1, 1],
    [24, 0, 'msdia80.dll', 0, 0.2, 'unknown', '', '', '', 0, 1],
    [25, 0, 'GDIPFONTCACHEV1.DAT', 0, 0.15, 'safe', 'cache.font', '字体缓存文件', '自动重建', 0, 1],
    [26, 0, 'ehthumbs.db', 0, 0.1, 'safe', 'cache.thumb', '缩略图缓存数据库', '自动重建', 0, 1],
    [27, 0, 'Thumbs.db', 0, 0.05, 'safe', 'cache.thumb', '缩略图缓存数据库', '自动重建', 0, 1],

    // Windows
    [101, 1, 'System32', 1, 12.1, 'forbidden', 'sys.system32', '系统核心文件', '不会重建', 1, 0],
    [102, 1, 'WinSxS', 1, 9.8, 'forbidden', 'sys.winsxs', '组件存储，删除会破坏系统更新', '不会重建', 1, 0],
    [103, 1, 'SoftwareDistribution', 1, 3.2, 'safe', 'update.cache', 'Windows 更新下载缓存', '再次更新时重建', 1, 1],
    [104, 1, 'Temp', 1, 1.9, 'safe', 'temp.windows', 'Windows 临时文件', '使用中自动重建', 0, 1],
    [105, 1, 'SysWOW64', 1, 2.4, 'forbidden', 'sys.syswow64', '32 位兼容系统文件', '不会重建', 1, 0],
    [106, 1, 'Fonts', 1, 0.9, 'optional', 'sys.fonts', '系统字体', '不会自动重建', 1, 1],
    [107, 1, 'Logs', 1, 0.4, 'optional', 'logs.old', 'Windows 日志文件', '自动重建', 0, 1],
    [108, 1, 'INF', 1, 0.2, 'unknown', '', '', '', 1, 1],
    [109, 1, 'assembly', 1, 1.1, 'forbidden', 'sys.assembly', '.NET 全局程序集缓存', '不会重建', 1, 0],

    // Users
    [201, 2, '示例用户', 1, 67.9, 'unknown', '', '', '', 0, 1],
    [202, 2, 'Public', 1, 0.4, 'unknown', '', '', '', 0, 1],
    [203, 2, 'Default', 1, 0.02, 'unknown', '', '', '', 0, 1],

    // 示例用户
    [210, 201, 'AppData', 1, 23.4, 'unknown', '', '', '', 0, 1],
    [211, 201, 'Downloads', 1, 9.8, 'optional', 'downloads.folder', '下载文件夹中的内容', '不会重建', 0, 1],
    [212, 201, 'Documents', 1, 2.4, 'unknown', '', '', '', 0, 1],
    [213, 201, 'Desktop', 1, 1.2, 'unknown', '', '', '', 0, 1],
    [214, 201, 'Pictures', 1, 4.6, 'unknown', '', '', '', 0, 1],
    [215, 201, 'Videos', 1, 12.0, 'unknown', '', '', '', 0, 1],
    [216, 201, 'Music', 1, 3.1, 'unknown', '', '', '', 0, 1],
    [217, 201, '.cache', 1, 1.2, 'safe', 'cache.user', '用户缓存目录', '自动重建', 0, 1],
    [218, 201, '.ssh', 1, 0.01, 'unknown', '', '可能包含私钥，不建议删除', '', 0, 0],

    // AppData
    [220, 210, 'Local', 1, 15.2, 'unknown', '', '', '', 0, 1],
    [221, 210, 'Roaming', 1, 4.2, 'unknown', '', '', '', 0, 1],
    [222, 210, 'LocalLow', 1, 0.4, 'unknown', '', '', '', 0, 1],

    // Local
    [230, 220, 'Temp', 1, 4.9, 'safe', 'temp.user', '用户临时文件', '使用中自动重建', 0, 1],
    [231, 220, 'Microsoft', 1, 4.1, 'unknown', '', '', '', 0, 1],
    [232, 220, 'Packages', 1, 2.4, 'optional', 'app.cache', '应用缓存数据', '按需重建', 0, 1],
    [233, 220, 'Google', 1, 2.2, 'optional', 'app.cache', '浏览器缓存数据', '按需重建', 0, 1],
    [234, 220, 'CrashDumps', 1, 0.8, 'safe', 'crash.dump', '应用崩溃转储', '不会重建', 0, 1],
    [235, 220, 'npm-cache', 1, 0.7, 'safe', 'npm.cache', 'npm 包缓存', '再次安装时重建', 0, 1],

    // Program Files
    [240, 3, 'Common Files', 1, 2.1, 'forbidden', 'sys.programfiles', '共享程序组件', '不会重建', 1, 0],
    [241, 3, 'WindowsApps', 1, 8.4, 'forbidden', 'sys.windowsapps', '应用商店应用', '不会重建', 1, 0],
    [242, 3, 'Microsoft Office', 1, 3.1, 'forbidden', 'sys.programfiles', '已安装程序', '不会重建', 1, 0],
    [243, 3, 'Google', 1, 1.5, 'unknown', '', '', '', 0, 1],
    [244, 3, 'nodejs', 1, 0.3, 'unknown', '', '', '', 0, 1],

    // ProgramData
    [250, 5, 'Microsoft', 1, 3.1, 'optional', 'data.microsoft', '微软程序数据', '按需重建', 1, 1],
    [251, 5, 'Package Cache', 1, 3.4, 'safe', 'pkg.cache', '安装包缓存', '再次安装时重建', 1, 1],
    [252, 5, 'Docker', 1, 1.2, 'optional', 'data.docker', 'Docker 数据', '不会重建', 1, 1],
  ];
  for (const definition of defs) {
    const node = mockDef.apply(null, definition);
    mockNodesById.set(node.id, node);
  }
  let rootSize = 0;
  let rootFiles = 0;
  let rootDirs = 0;
  for (const node of mockNodesById.values()) {
    if (node.parent === 0) {
      rootSize += node.size;
      rootFiles += node.files;
      rootDirs += node.dirs + 1;
    }
  }
  const root = {
    id: 0,
    parent: -1,
    name: mockState.root,
    isDir: true,
    size: rootSize,
    alloc: Math.round(rootSize * 1.008),
    files: rootFiles,
    dirs: rootDirs,
    mtime: MOCK_NOW_BASE,
    tier: 'unknown',
    ruleId: 'sys.root',
    reason: '扫描根目录，不可删除',
    regen: '不会重建',
    requiresAdmin: true,
    deletable: false,
    ext: 'dir',
  };
  mockNodesById.set(0, root);
}

function mockVolumeDefs() {
  const cTotal = 240276492288;
  const cUsed = 197244669952;
  const dTotal = 1000204886016;
  const dUsed = 448000000000;
  return [
    {
      letter: 'C', label: 'Windows-SSD', fs: 'NTFS',
      total: cTotal, free: cTotal - cUsed, used: cUsed,
      usedPct: Math.round((cUsed / cTotal) * 1000) / 10, isNtfs: true,
    },
    {
      letter: 'D', label: '数据盘', fs: 'NTFS',
      total: dTotal, free: dTotal - dUsed, used: dUsed,
      usedPct: Math.round((dUsed / dTotal) * 1000) / 10, isNtfs: true,
    },
  ];
}

function mockPathOf(node) {
  if (!node) return '';
  if (node.id === 0) return mockState.root;
  const parts = [];
  let current = node;
  let guard = 0;
  while (current && current.id !== 0 && guard++ < 64) {
    parts.unshift(current.name);
    current = mockNodesById.get(current.parent);
  }
  return mockState.root + parts.join('\\');
}

function mockChildrenOf(id) {
  const out = [];
  for (const node of mockNodesById.values()) {
    if (node.parent === id) out.push(node);
  }
  return out;
}

function mockSortNodes(list, sort, desc) {
  const copy = list.slice();
  copy.sort(function (a, b) {
    let result = 0;
    if (sort === 'name') result = a.name.localeCompare(b.name, 'zh-Hans-CN');
    else if (sort === 'mtime') result = a.mtime - b.mtime;
    else if (sort === 'files') result = a.files - b.files;
    else if (sort === 'alloc') result = a.alloc - b.alloc;
    else result = a.size - b.size;
    return desc ? -result : result;
  });
  return copy;
}

function mockChildrenQuery(query) {
  const id = Number(query.get('id') || 0);
  const parent = mockNodesById.get(id);
  if (!parent) throw new ApiError('节点不存在或已失效', 'NODE_NOT_FOUND', 404);
  let list = mockChildrenOf(id);
  const filter = (query.get('filter') || '').trim().toLowerCase();
  if (filter) list = list.filter(function (node) { return node.name.toLowerCase().indexOf(filter) >= 0; });
  const sort = query.get('sort') || 'size';
  const desc = query.get('order') !== 'asc';
  list = mockSortNodes(list, sort, desc);
  const offset = Math.max(0, Number(query.get('offset')) || 0);
  const limit = Math.min(2000, Math.max(1, Number(query.get('limit')) || 200));
  const page = list.slice(offset, offset + limit);
  const parentSize = parent.size || 0;
  return {
    id: id,
    total: list.length,
    offset: offset,
    limit: limit,
    items: page.map(function (node) {
      return {
        id: node.id,
        name: node.name,
        isDir: node.isDir,
        size: node.size,
        alloc: node.alloc,
        files: node.files,
        dirs: node.dirs,
        mtime: node.mtime,
        pct: parentSize > 0 ? Math.round((node.size / parentSize) * 10000) / 100 : 0,
        tier: node.tier,
        hasChildren: mockChildrenOf(node.id).length > 0,
      };
    }),
  };
}

function mockNodePayload(id) {
  const node = mockNodesById.get(id);
  if (!node) throw new ApiError('节点不存在或已失效', 'NODE_NOT_FOUND', 404);
  return {
    id: node.id,
    path: mockPathOf(node),
    name: node.name,
    isDir: node.isDir,
    size: node.size,
    alloc: node.alloc,
    files: node.files,
    dirs: node.dirs,
    mtime: node.mtime,
    tier: node.tier,
    ruleId: node.ruleId,
    reason: node.reason,
    regen: node.regen,
    requiresAdmin: node.requiresAdmin,
    deletable: node.deletable,
  };
}

function mockTreemapQuery(query) {
  const anchor = Number(query.get('anchor') || 0);
  const depth = Math.min(4, Math.max(1, Number(query.get('depth')) || 2));
  const topPerLevel = Math.min(200, Math.max(1, Number(query.get('topPerLevel')) || 24));
  const node = mockNodesById.get(anchor);
  if (!node) throw new ApiError('锚点不存在', 'ANCHOR_NOT_FOUND', 404);
  const kids = mockSortNodes(mockChildrenOf(anchor), 'size', true);
  const top = kids.slice(0, topPerLevel);
  const tail = kids.slice(topPerLevel);
  const items = [];
  const pushNode = function (n, d) {
    items.push({
      id: n.id, name: n.name, value: n.size, tier: n.tier,
      isDir: n.isDir, depth: d, ext: n.ext,
    });
  };
  const pushOther = function (list, d) {
    let sum = 0;
    for (const n of list) sum += n.size;
    items.push({
      id: -1, name: '其他 (' + list.length + ' 项)', value: sum,
      tier: 'other', isDir: false, depth: d, ext: 'other',
    });
  };
  for (const kid of top) {
    pushNode(kid, 1);
    if (depth >= 2 && kid.isDir) {
      const grandAll = mockSortNodes(mockChildrenOf(kid.id), 'size', true);
      const grandTop = grandAll.slice(0, topPerLevel);
      const grandTail = grandAll.slice(topPerLevel);
      for (const g of grandTop) pushNode(g, 2);
      if (grandTail.length) pushOther(grandTail, 2);
    }
  }
  if (tail.length) pushOther(tail, 1);
  return {
    anchor: anchor,
    anchorName: mockPathOf(node),
    total: node.size,
    items: items,
  };
}

const MOCK_SUGGESTION_DEFS = [
  {
    tier: 'safe',
    label: '建议删除',
    items: [
      { ruleId: 'temp.user', label: '用户临时文件', nodeId: 230, warn: '正在被占用的文件会跳过' },
      { ruleId: 'temp.windows', label: 'Windows 临时文件', nodeId: 104, warn: '正在被占用的文件会跳过' },
      { ruleId: 'update.cache', label: 'Windows 更新缓存', nodeId: 103 },
      { ruleId: 'recycle.bin', label: '回收站', nodeId: 6 },
      { ruleId: 'crash.dump', label: '崩溃转储文件', nodeId: 234 },
      { ruleId: 'npm.cache', label: 'npm 缓存', nodeId: 235 },
      { ruleId: 'log.perf', label: '性能日志', nodeId: 15 },
      { ruleId: 'cache.thumb', label: '缩略图缓存', nodeId: 25 },
    ],
  },
  {
    tier: 'optional',
    label: '可选删除',
    items: [
      { ruleId: 'downloads.folder', label: '下载文件夹', nodeId: 211, warn: '下载内容可能仍需要，请确认' },
      { ruleId: 'upgrade.windowsold', label: '旧版 Windows', nodeId: 12, warn: '删除后无法回滚系统' },
      { ruleId: 'sys.hiberfil', label: '休眠文件', nodeId: 10, warn: '删除后将关闭休眠功能' },
      { ruleId: 'pkg.cache', label: '安装包缓存', nodeId: 251 },
      { ruleId: 'app.cache', label: '应用缓存', nodeId: 232 },
      { ruleId: 'logs.old', label: '旧日志文件', nodeId: 107 },
    ],
  },
  {
    tier: 'unknown',
    label: '可手动清理',
    items: [
      { ruleId: 'unknown.configmsi', label: '安装器临时目录', nodeId: 13 },
      { ruleId: 'unknown.inf', label: '驱动信息目录', nodeId: 108 },
    ],
  },
  {
    tier: 'forbidden',
    label: '禁止删除',
    items: [
      { ruleId: 'sys.windows', label: 'Windows 系统目录', nodeId: 1, warn: '系统目录，删除会导致系统无法启动' },
      { ruleId: 'sys.programfiles', label: '程序安装目录', nodeId: 3, warn: '删除会破坏已安装软件' },
      { ruleId: 'sys.pagefile', label: '虚拟内存页面文件', nodeId: 9, warn: '删除会导致系统不稳定' },
      { ruleId: 'sys.vss', label: '系统还原数据', nodeId: 8, warn: '删除会丢失系统还原点' },
      { ruleId: 'sys.boot', label: '引导管理器', nodeId: 17, warn: '删除后系统无法启动' },
    ],
  },
];

function mockSuggestions() {
  const groups = [];
  for (const definition of MOCK_SUGGESTION_DEFS) {
    const items = [];
    for (const item of definition.items) {
      const node = mockNodesById.get(item.nodeId);
      if (!node) continue;
      items.push({
        ruleId: item.ruleId,
        label: item.label,
        path: mockPathOf(node),
        nodeId: node.id,
        bytes: node.size,
        files: node.files,
        regen: node.regen || '',
        warn: item.warn || node.reason || '',
      });
    }
    if (!items.length) continue;
    let bytes = 0;
    for (const item of items) bytes += item.bytes;
    groups.push({ tier: definition.tier, label: definition.label, bytes: bytes, items: items });
  }
  let totalBytes = 0;
  for (const group of groups) totalBytes += group.bytes;
  return { totalBytes: totalBytes, groups: groups };
}

function mockPlan(nodeIds, recycleNodeIds) {
  const items = [];
  const blocked = [];
  const seen = new Set();
  const forcedRecycle = new Set();
  for (const raw of recycleNodeIds || []) {
    const id = Number(raw);
    if (Number.isFinite(id)) forcedRecycle.add(id);
  }
  for (const raw of nodeIds || []) {
    const id = Number(raw);
    if (seen.has(id)) continue;
    seen.add(id);
    const node = mockNodesById.get(id);
    if (!node) {
      blocked.push({ nodeId: id, reason: 'NOT_FOUND', message: '节点不存在或已失效' });
      continue;
    }
    if (id === 0) {
      blocked.push({ nodeId: id, reason: 'ROOT', message: '不能删除扫描根目录' });
      continue;
    }
    if (!node.deletable) {
      blocked.push({ nodeId: id, reason: 'PROTECTED', message: node.reason || '受保护节点，禁止删除' });
      continue;
    }
    if (id === 6) {
      // mock：模拟扫描后被修改 / 身份复核失败的情况，用于演示 blocked 展示。
      blocked.push({ nodeId: id, reason: 'IDENTITY_CHANGED', message: '文件在扫描后被修改，已跳过' });
      continue;
    }
    const permanent = !forcedRecycle.has(id) && (node.tier === 'safe' || node.size > 1.5 * MOCK_GB);
    items.push({
      nodeId: id,
      path: mockPathOf(node),
      bytes: node.size,
      mode: permanent ? 'permanent' : 'recycle',
      tier: node.tier,
    });
  }
  let totalBytes = 0;
  let permanentBytes = 0;
  for (const item of items) {
    totalBytes += item.bytes;
    if (item.mode === 'permanent') permanentBytes += item.bytes;
  }
  const plan = {
    planId: 'p-mock-' + (++mockState.planSeq),
    totalBytes: totalBytes,
    permanentBytes: permanentBytes,
    blocked: blocked,
    items: items,
  };
  mockState.lastPlan = plan;
  return plan;
}

function mockStartExecute(planId) {
  const plan = mockState.lastPlan;
  if (!plan || plan.planId !== planId) {
    throw new ApiError('清理计划已失效，请重新生成', 'PLAN_NOT_FOUND', 404);
  }
  mockState.report = null;
  mockState.job = {
    jobId: 'j-mock-' + (++mockState.jobSeq),
    plan: plan,
    startedAt: Date.now(),
    total: plan.items.length,
  };
  return { jobId: mockState.job.jobId };
}

function mockClassifyItems(plan) {
  return plan.items.map(function (item, index) {
    if (index % 9 === 4) return { kind: 'failed', item: item };
    if (index % 7 === 3) return { kind: 'skipped', item: item };
    return { kind: 'deleted', item: item };
  });
}

function mockBuildReport(job) {
  const classified = mockClassifyItems(job.plan);
  const deleted = [];
  const skipped = [];
  const failed = [];
  let freedBytes = 0;
  for (const entry of classified) {
    if (entry.kind === 'deleted') {
      deleted.push({ path: entry.item.path, bytes: entry.item.bytes, mode: entry.item.mode });
      freedBytes += entry.item.bytes;
    } else if (entry.kind === 'skipped') {
      skipped.push({ path: entry.item.path, reason: 'IN_USE', message: '被 explorer.exe 占用' });
    } else {
      failed.push({ path: entry.item.path, code: 5, message: '拒绝访问' });
    }
  }
  const report = {
    reportId: 'r-mock-1',
    freedBytes: freedBytes,
    elapsedMs: Date.now() - job.startedAt,
    deleted: deleted,
    skipped: skipped,
    failed: failed,
  };
  mockApplyCleanup(report);
  return report;
}

function mockApplyCleanup(report) {
  const letter = (mockState.root || 'C').charAt(0).toUpperCase();
  for (const volume of mockState.volumes) {
    if (volume.letter !== letter) continue;
    volume.used = Math.max(0, volume.used - report.freedBytes);
    volume.free = volume.total - volume.used;
    volume.usedPct = volume.total > 0 ? Math.round((volume.used / volume.total) * 1000) / 10 : 0;
  }
}

function mockExecuteStatus() {
  const job = mockState.job;
  if (!job) throw new ApiError('执行任务不存在', 'JOB_NOT_FOUND', 404);
  const elapsed = Date.now() - job.startedAt;
  const total = job.total;
  const done = Math.min(total, Math.floor(elapsed / 320));
  const stateNow = done >= total ? 'done' : 'running';
  if (stateNow === 'done' && !mockState.report) {
    mockState.report = mockBuildReport(job);
  }
  const classified = mockClassifyItems(job.plan);
  let freed = 0;
  let current = '';
  for (let i = 0; i < done; i++) {
    if (classified[i] && classified[i].kind === 'deleted') freed += classified[i].item.bytes;
  }
  if (job.plan.items.length) {
    current = job.plan.items[Math.min(done, job.plan.items.length - 1)].path;
  }
  return {
    state: stateNow,
    done: done,
    total: total,
    freedBytes: freed,
    currentBytes: 0,
    current: current,
    reportId: stateNow === 'done' && mockState.report ? mockState.report.reportId : null,
  };
}

const MOCK_SCAN_PATHS = [
  'Windows\\System32\\config',
  'Users\\示例用户\\AppData\\Local\\Temp',
  'Program Files\\Common Files\\microsoft shared',
  'Windows\\WinSxS\\amd64_microsoft-windows-servicingstack',
  'Users\\示例用户\\Downloads',
  'ProgramData\\Package Cache',
  'Windows\\Prefetch',
  '$Recycle.Bin\\S-1-5-21-3141592653',
];

function mockScanStatus() {
  const scan = mockState.scan;
  const finalStatus = {
    state: 'done',
    scanId: scan.scanId,
    root: mockState.root,
    phase: 'walk',
    nodes: 523410,
    files: 498322,
    dirs: 25088,
    unreadable: 12,
    hardlinksDeduped: 169563,
    dedupedBytes: 19000000000,
    bytes: 197244669952,
    allocBytes: 198000000000,
    elapsedMs: 12400,
    currentPath: '',
    error: null,
  };
  if (scan.state === 'done') return finalStatus;
  if (scan.state === 'cancelled') {
    const elapsed = Math.max(0, Date.now() - scan.startedAt);
    return {
      state: 'cancelled', scanId: scan.scanId, root: mockState.root, phase: 'walk',
      nodes: Math.round(523410 * Math.min(1, elapsed / 8000)),
      files: 0, dirs: 0, unreadable: 0, hardlinksDeduped: 0, dedupedBytes: 0,
      bytes: 0, allocBytes: 0, elapsedMs: elapsed, currentPath: '', error: null,
    };
  }
  const elapsed = Math.max(0, Date.now() - scan.startedAt);
  const duration = 8000;
  const progress = Math.min(1, elapsed / duration);
  if (progress >= 1) {
    scan.state = 'done';
    scan.elapsedMs = elapsed;
    finalStatus.elapsedMs = elapsed;
    return finalStatus;
  }
  const phase = progress < 0.34 ? 'mft' : 'walk';
  const currentPath = mockState.root + MOCK_SCAN_PATHS[Math.floor(elapsed / 620) % MOCK_SCAN_PATHS.length];
  return {
    state: 'scanning',
    scanId: scan.scanId,
    root: mockState.root,
    phase: phase,
    nodes: Math.round(523410 * progress),
    files: Math.round(498322 * progress),
    dirs: Math.round(25088 * progress),
    unreadable: Math.round(12 * progress),
    hardlinksDeduped: Math.round(169563 * progress),
    dedupedBytes: Math.round(19000000000 * progress),
    bytes: Math.round(197244669952 * progress),
    allocBytes: Math.round(198000000000 * progress),
    elapsedMs: elapsed,
    currentPath: currentPath,
    error: null,
  };
}

function mockStartScan(body) {
  const root = (body && body.root) || rootPathForVolume();
  mockState.root = root;
  buildMockTree();
  mockState.scan = {
    state: 'scanning',
    scanId: 'mock-scan-' + Date.now(),
    startedAt: Date.now(),
    elapsedMs: 0,
  };
  mockState.lastPlan = null;
  mockState.job = null;
  mockState.report = null;
}

function mockCancelScan() {
  if (mockState.scan.state === 'scanning') mockState.scan.state = 'cancelled';
}

function downloadMockReport(report) {
  const payload = report || mockState.report || {};
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = 'diskcleaner-report.json';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
}

function mockCheckupVolume() {
  const letter = (mockState.root || 'C').charAt(0).toUpperCase();
  let volume = null;
  for (const v of mockState.volumes) {
    if (v.letter === letter) { volume = v; break; }
  }
  return {
    total: volume ? volume.total : 0,
    free: volume ? volume.free : 0,
  };
}

function mockCheckItem(nodeId, label, note) {
  const node = mockNodesById.get(Number(nodeId));
  if (!node) return null;
  return {
    nodeId: node.id,
    name: node.name,
    label: label || node.name,
    note: note || node.reason || '可安全清理',
    path: mockPathOf(node),
    bytes: node.size,
    requiresAdmin: !!node.requiresAdmin,
    regen: node.regen || '',
  };
}

function mockCheckup() {
  if (!mockState.scan || mockState.scan.state !== 'done') {
    throw new ApiError('尚未完成扫描', 'NO_SCAN', 409);
  }
  const recommendedDefs = [
    [230, '用户临时文件', '网页与安装程序产生的临时文件，正在使用中的会被跳过'],
    [103, 'Windows 更新缓存', '更新完成后不再需要的安装包与临时文件'],
    [104, 'Windows 临时文件', '系统临时目录，使用中自动重建'],
    [6, '回收站', '回收站中的已删除文件'],
    [234, '崩溃转储', '程序崩溃时留下的内存转储，可安全删除'],
    [235, 'npm 缓存', 'npm 包缓存，下次安装时重新下载'],
    [25, '字体缓存', 'Windows 字体缓存，自动重建'],
    [217, '用户缓存', '用户级缓存目录'],
    [15, '性能日志', '系统性能日志'],
    [14, '系统临时目录', '系统级临时文件'],
  ];
  const optionalDefs = [
    [12, '旧系统备份', '升级后留下的旧版 Windows，确认不再回滚后可删'],
    [10, '休眠文件', '关闭休眠后可以删除以释放空间'],
    [211, '下载文件夹', '下载内容可能仍需要，请确认后再勾选'],
    [233, '浏览器缓存', '浏览器缓存数据，可重新生成'],
    [232, '应用缓存', '应用缓存数据，可重新生成'],
    [19, '大文件', '程序无法判断它是否有用，请确认后再勾选'],
  ];
  const recommendedItems = [];
  for (const def of recommendedDefs) {
    const item = mockCheckItem(def[0], def[1], def[2]);
    if (item) recommendedItems.push(item);
  }
  const optionalItems = [];
  for (const def of optionalDefs) {
    const item = mockCheckItem(def[0], def[1], def[2]);
    if (item) optionalItems.push(item);
  }
  let recommendedBytes = 0;
  for (const item of recommendedItems) recommendedBytes += item.bytes;
  let optionalBytes = 0;
  for (const item of optionalItems) optionalBytes += item.bytes;
  const volume = mockCheckupVolume();

  return {
    root: mockState.root,
    recommendedBytes: recommendedBytes,
    optionalBytes: optionalBytes,
    keepBytes: 145700000000,
    keepCount: 6,
    volumeTotal: volume.total,
    volumeFree: volume.free,
    groups: [
      {
        kind: 'recommended',
        label: '建议清理',
        description: '缓存和临时文件，删掉系统会自己重建。已替你勾好，不想删的取消勾选即可。',
        bytes: recommendedBytes,
        count: recommendedItems.length,
        defaultChecked: true,
        items: recommendedItems,
      },
      {
        kind: 'optional',
        label: '可以清理',
        description: '删了不会坏，但可能还有用。默认不勾选，需要你挑。',
        bytes: optionalBytes,
        count: optionalItems.length,
        defaultChecked: false,
        items: optionalItems,
      },
    ],
  };
}

function mockAdvice() {
  if (!mockState.scan || mockState.scan.state !== 'done') {
    throw new ApiError('尚未完成扫描', 'NO_SCAN', 409);
  }
  const volume = mockCheckupVolume();
  const freePct = volume.total > 0 ? (volume.free * 100) / volume.total : 0;
  return {
    volumeTotal: volume.total,
    volumeFree: volume.free,
    freePct: Math.round(freePct * 10) / 10,
    items: [
      {
        id: 'space',
        severity: freePct < 10 ? 'critical' : (freePct < 20 ? 'warn' : 'info'),
        title: '系统盘剩余 ' + (Math.round(freePct * 10) / 10) + '%',
        detail: freePct < 20
          ? '剩余空间偏少。C 盘长期保持在 20% 以上，系统会比较稳；可以先清理缓存，再考虑把个人文件搬走。'
          : '剩余空间还算宽裕，保持现在的习惯即可。',
        savingBytes: 0,
        action: 'none',
      },
      {
        id: 'apps',
        severity: 'info',
        title: '已安装程序占了 36.4 GB，共 137 个',
        detail: '装软件时把安装路径改到其他盘，这部分体积就不会长在 C 盘上。已经装好的程序别直接剪切，' +
          '会导致快捷方式失效、卸载信息丢失，要用卸载重装的方式迁移。',
        savingBytes: 29400000000,
        action: 'none',
      },
      {
        id: 'media',
        severity: 'warn',
        title: '照片视频音乐合计 ' + formatBytes(8230000000),
        detail: '视频 ' + formatBytes(597000000) + '、照片 ' + formatBytes(4100000000) +
          '、音乐 ' + formatBytes(760000000) + '、压缩包 ' + formatBytes(2770000000) +
          '。这些文件放在哪个盘都能正常打开，程序可以帮你搬到其他盘，搬完 C 盘立刻多出这部分空间。',
        savingBytes: 8230000000,
        action: 'move',
      },
      {
        id: 'hiberfil',
        severity: 'info',
        title: '休眠文件占了 6.4 GB',
        detail: '如果你从不用「休眠」和「快速启动」，可以在管理员命令行执行 powercfg /h off 直接释放这部分。' +
          '不要手动删 C:\\hiberfil.sys，删不掉也会破坏系统配置。',
        savingBytes: 6400000000,
        action: 'none',
      },
      {
        id: 'pagefile',
        severity: 'info',
        title: '虚拟内存文件占了 8.0 GB',
        detail: '可以把它挪到其他盘：系统属性 → 高级 → 性能设置 → 高级 → 虚拟内存。不要直接删 C:\\pagefile.sys。',
        savingBytes: 8000000000,
        action: 'none',
      },
      {
        id: 'habit',
        severity: 'info',
        title: '三个能长期守住 C 盘的习惯',
        detail: '一、软件默认装到 D 盘；二、视频照片放专门的数据盘；三、开启「存储感知」让系统自动清临时文件。',
        savingBytes: 0,
        action: 'none',
      },
    ],
  };
}

function mockMoveCandidateItems() {
  return [
    {
      nodeId: 8001,
      name: 'VID_20211128_141259.mp4',
      path: 'C:\\Users\\示例用户\\Videos\\VID_20211128_141259.mp4',
      bytes: 339738624,
      kind: 'video',
    },
    {
      nodeId: 8002,
      name: '旅行Vlog_2024.mp4',
      path: 'C:\\Users\\示例用户\\Videos\\旅行Vlog_2024.mp4',
      bytes: 257261376,
      kind: 'video',
    },
    {
      nodeId: 8003,
      name: '全家福_2023.png',
      path: 'C:\\Users\\示例用户\\Pictures\\全家福_2023.png',
      bytes: 2100000000,
      kind: 'image',
    },
    {
      nodeId: 8004,
      name: 'IMG_20240312_101500.jpg',
      path: 'C:\\Users\\示例用户\\Pictures\\IMG_20240312_101500.jpg',
      bytes: 2000000000,
      kind: 'image',
    },
    {
      nodeId: 8005,
      name: '现场录音.flac',
      path: 'C:\\Users\\示例用户\\Music\\现场录音.flac',
      bytes: 760000000,
      kind: 'audio',
    },
    {
      nodeId: 8006,
      name: '项目备份_2025.zip',
      path: 'C:\\Users\\示例用户\\Downloads\\项目备份_2025.zip',
      bytes: 2770000000,
      kind: 'archive',
    },
  ];
}

function mockExtraMoveDrives() {
  return [
    { letter: 'E', label: '备份盘', fs: 'NTFS', total: 500 * MOCK_GB, free: 120 * MOCK_GB },
  ];
}

function mockMoveCandidates() {
  if (!mockState.scan || mockState.scan.state !== 'done') {
    throw new ApiError('尚未完成扫描', 'NO_SCAN', 409);
  }
  const items = mockMoveCandidateItems();
  let totalBytes = 0;
  for (const item of items) totalBytes += item.bytes;
  const drives = [];
  for (const volume of mockState.volumes) {
    if (volume.letter === 'C') continue;
    drives.push({
      letter: volume.letter,
      label: volume.label,
      fs: volume.fs,
      total: volume.total,
      free: volume.free,
    });
  }
  for (const extra of mockExtraMoveDrives()) {
    if (!drives.some(function (d) { return d.letter === extra.letter; })) drives.push(extra);
  }
  return {
    totalBytes: totalBytes,
    videoBytes: 597000000,
    imageBytes: 4100000000,
    audioBytes: 760000000,
    archiveBytes: 2770000000,
    itemCount: 56080,
    items: items,
    drives: drives,
  };
}

function mockMoveCheck(query) {
  const letter = String(query.get('target') || '').toUpperCase();
  if (!letter) throw new ApiError('缺少目标盘', 'BAD_TARGET', 400);
  if (letter === 'C') {
    return { letter: letter, ok: false, message: '目标盘就是源盘，搬家没有意义', fs: 'NTFS', total: 0, free: 0 };
  }
  let volume = null;
  for (const item of mockState.volumes) {
    if (item.letter === letter) { volume = item; break; }
  }
  if (!volume) {
    for (const extra of mockExtraMoveDrives()) {
      if (extra.letter === letter) { volume = extra; break; }
    }
  }
  if (!volume) {
    return { letter: letter, ok: false, message: '目标盘不可用', fs: '', total: 0, free: 0 };
  }
  return {
    letter: letter,
    ok: true,
    fs: volume.fs,
    total: volume.total,
    free: volume.free,
    isNtfs: volume.fs === 'NTFS',
    message: '目标盘可用',
  };
}

function mockMoveExecute(body) {
  const target = String((body && body.target) || '').toUpperCase();
  const nodeIds = (body && Array.isArray(body.nodeIds)) ? body.nodeIds.map(Number) : [];
  if (!target) throw new ApiError('缺少目标盘', 'BAD_TARGET', 400);
  if (!nodeIds.length) throw new ApiError('没有选择要搬的文件', 'EMPTY', 400);
  if (target === 'C') throw new ApiError('目标盘就是源盘，搬家没有意义', 'SAME_DRIVE', 400);
  const check = mockMoveCheck({ get: function () { return target; } });
  if (!check.ok) throw new ApiError(check.message || '目标盘不可用', 'BAD_TARGET', 400);
  const all = mockMoveCandidateItems();
  const selected = all.filter(function (item) { return nodeIds.indexOf(item.nodeId) >= 0; });
  if (!selected.length) throw new ApiError('选中的文件不在可搬清单里', 'BAD_KIND', 400);
  let totalBytes = 0;
  for (const item of selected) totalBytes += item.bytes;
  if (totalBytes > check.free) {
    throw new ApiError('目标盘空间不足：需要 ' + formatBytes(totalBytes) +
      '，可用 ' + formatBytes(check.free), 'NO_SPACE', 409);
  }
  const jobId = 'mv-mock-' + (++mockState.moveSeq);
  let targetRoot = target + ':\\DiskCleaner';
  const targetPath = body && body.targetPath ? String(body.targetPath).trim() : '';
  if (targetPath) {
    if (targetPath.indexOf('"') >= 0 || !/^[A-Za-z]:[\\/]/.test(targetPath)) {
      throw new ApiError('目标路径必须是绝对路径，例如 ' + target + ':\\我的文件', 'BAD_TARGET_PATH', 400);
    }
    if (targetPath.charAt(0).toUpperCase() !== target) {
      throw new ApiError('目标路径必须位于 ' + target + ': 盘上', 'BAD_TARGET_PATH', 400);
    }
    targetRoot = targetPath;
  }
  mockState.moveJob = {
    jobId: jobId,
    targetRoot: targetRoot,
    items: selected,
    totalBytes: totalBytes,
    startedAt: Date.now(),
    durationMs: 2200,
    report: null,
  };
  mockState.moveReport = null;
  return {
    jobId: jobId,
    total: selected.length,
    totalBytes: totalBytes,
    targetRoot: targetRoot,
  };
}

function mockBuildMoveReport(job) {
  const root = String(job.targetRoot || '').replace(/[\\/]+$/, '');
  const copied = job.items.map(function (item) {
    const relative = String(item.path || '').replace(/^[A-Za-z]:[\\/]?/, '');
    return {
      from: item.path,
      to: root + '\\' + relative,
      bytes: item.bytes,
    };
  });
  return {
    reportId: 'mv-report-' + job.jobId,
    copiedBytes: job.totalBytes,
    elapsedMs: Date.now() - job.startedAt,
    targetRoot: job.targetRoot,
    copied: copied,
    failed: [],
    skipped: [],
  };
}

function mockMoveStatus() {
  const job = mockState.moveJob;
  if (!job) throw new ApiError('搬家任务不存在', 'NO_JOB', 404);
  const elapsed = Date.now() - job.startedAt;
  const ratio = Math.min(1, elapsed / job.durationMs);
  const total = job.items.length;
  const done = Math.min(total, Math.floor(ratio * total));
  const copiedBytes = Math.round(job.totalBytes * ratio);
  const stateNow = ratio >= 1 ? 'done' : 'running';
  if (stateNow === 'done' && !job.report) {
    job.report = mockBuildMoveReport(job);
    mockState.moveReport = job.report;
    const letter = (mockState.root || 'C').charAt(0).toUpperCase();
    for (const volume of mockState.volumes) {
      if (volume.letter !== letter) continue;
      volume.used = Math.max(0, volume.used - job.totalBytes);
      volume.free = volume.total - volume.used;
      volume.usedPct = volume.total > 0 ? Math.round((volume.used / volume.total) * 1000) / 10 : 0;
    }
  }
  return {
    state: stateNow,
    done: done,
    total: total,
    current: ratio < 1 ? job.items[Math.min(done, total - 1)].path : '',
    copiedBytes: copiedBytes,
    totalBytes: job.totalBytes,
    reportId: stateNow === 'done' ? job.report.reportId : null,
    error: null,
  };
}

function mockMoveReport(query) {
  const report = mockState.moveReport;
  const id = query.get('reportId');
  if (report && (!id || id === report.reportId)) return report;
  throw new ApiError('还没有搬家记录', 'NO_REPORT', 404);
}

function mockOpenPath(body) {
  const path = String((body && body.path) || '').trim();
  if (!path) throw new ApiError('缺少 path', 'BAD_REQUEST', 400);
  return {
    ok: true,
    path: path,
    kind: /\.[^\\/]+$/.test(path) ? 'file' : 'dir',
  };
}

function mockRoute(pathname, query, method, body) {
  if (MOCK_FAIL === 'treemap' && pathname === '/api/treemap') {
    throw new ApiError('模拟错误：树图接口不可用', 'MOCK_TREEMAP_FAIL', 500);
  }
  if (pathname === '/api/volumes' && method === 'GET') {
    return mockState.volumes.map(function (volume) {
      return {
        letter: volume.letter, label: volume.label, fs: volume.fs,
        total: volume.total, free: volume.free, used: volume.used,
        usedPct: volume.usedPct, isNtfs: volume.isNtfs,
      };
    });
  }
  if (pathname === '/api/elevation' && method === 'GET') {
    return { isAdmin: QUERY.get('admin') === '1' };
  }
  if (pathname === '/api/elevate' && method === 'POST') {
    if (QUERY.get('admin') === '1') return { ok: true, already: true };
    if (QUERY.get('elevatefail') === '1') {
      throw new ApiError('你取消了管理员授权，程序仍以普通权限运行', 'ELEVATE_DENIED', 403);
    }
    return { ok: true, restarting: true };
  }
  if (pathname === '/api/scan' && method === 'POST') {
    mockStartScan(body || {});
    return { scanId: mockState.scan.scanId };
  }
  if (pathname === '/api/scan/status' && method === 'GET') {
    return mockScanStatus();
  }
  if (pathname === '/api/scan/cancel' && method === 'POST') {
    mockCancelScan();
    return { ok: true };
  }
  if (pathname === '/api/children' && method === 'GET') return mockChildrenQuery(query);
  if (pathname === '/api/checkup' && method === 'GET') return mockCheckup();
  if (pathname === '/api/advice' && method === 'GET') return mockAdvice();
  if (pathname === '/api/move/candidates' && method === 'GET') return mockMoveCandidates();
  if (pathname === '/api/move/check' && method === 'GET') return mockMoveCheck(query);
  if (pathname === '/api/move/execute' && method === 'POST') return mockMoveExecute(body || {});
  if (pathname === '/api/move/status' && method === 'GET') return mockMoveStatus();
  if (pathname === '/api/move/report' && method === 'GET') return mockMoveReport(query);
  if (pathname === '/api/open' && method === 'POST') return mockOpenPath(body || {});
  if (pathname === '/api/treemap' && method === 'GET') return mockTreemapQuery(query);
  if (pathname === '/api/node' && method === 'GET') {
    return mockNodePayload(Number(query.get('id')));
  }
  if (pathname === '/api/rules' && method === 'GET') return [];
  if (pathname === '/api/suggestions' && method === 'GET') return mockSuggestions();
  if (pathname === '/api/plan' && method === 'POST') {
    return mockPlan((body && body.nodeIds) || [], (body && body.recycle) || []);
  }
  if (pathname === '/api/execute' && method === 'POST') {
    return mockStartExecute(body && body.planId);
  }
  if (pathname === '/api/execute/status' && method === 'GET') return mockExecuteStatus();
  if (pathname === '/api/report' && method === 'GET') {
    const reportId = query.get('reportId');
    if (mockState.report && (!reportId || reportId === mockState.report.reportId)) {
      return mockState.report;
    }
    throw new ApiError('报告不存在或已过期', 'REPORT_NOT_FOUND', 404);
  }
  if (pathname === '/api/export' && method === 'GET') {
    throw new ApiError('mock 模式下请使用报告弹窗内的「导出报告」按钮', 'MOCK_EXPORT', 404);
  }
  throw new ApiError('模拟接口未实现：' + pathname, 'MOCK_NOT_FOUND', 404);
}

function mockApi(path, options) {
  const opts = options || {};
  const method = opts.method || 'GET';
  return new Promise(function (resolve, reject) {
    const url = new URL(path, 'http://mock.local');
    setTimeout(function () {
      try {
        resolve(mockRoute(url.pathname, url.searchParams, method, opts.body));
      } catch (err) {
        reject(err);
      }
    }, 55);
  });
}

// Mock 数据初始化：默认就是已完成扫描的状态，打开页面立刻能看到完整界面。
mockState.volumes = mockVolumeDefs();
buildMockTree();

init();
