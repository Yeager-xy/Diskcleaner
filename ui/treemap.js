// treemap.js — Canvas 2D squarified treemap（无任何外部依赖）。
//
// 职责：
//   1. squarify()          手写 Bruls et al. squarified 布局，把带 value 的项铺满矩形；
//   2. nestFlatItems()     把 /api/treemap 的扁平 items（带 depth，DFS 前序）还原成层级；
//   3. capForest()         超过 5000 个节点时把同级最小的若干项聚合成「其他」（id=-1）；
//   4. TreemapView         处理 devicePixelRatio、颜色、分级边框、悬停、点击、resize 重排。
//
// 颜色约定：按扩展名着色（稳定映射：常见扩展名占用固定 HSL 槽位，长尾用字符串哈希），
// 分级安全色只用于 2px 边框：safe 绿 / optional 黄 / forbidden 灰 / unknown 中性。

export const TIER_LABELS = {
  safe: '安全',
  optional: '可选',
  forbidden: '禁止',
  unknown: '未知',
  other: '其他',
};

export const TIER_ORDER = ['safe', 'optional', 'unknown', 'forbidden', 'other'];

export const TIER_COLORS = {
  safe: '#4fb477',
  optional: '#d7a13f',
  forbidden: '#8d97a6',
  unknown: '#5e6c80',
  other: '#4b5563',
};

export function tierLabel(tier) {
  return TIER_LABELS[tier] || TIER_LABELS.unknown;
}

export function tierColor(tier) {
  return TIER_COLORS[tier] || TIER_COLORS.unknown;
}

// ---------- 扩展名 → 颜色 ----------

// 避开明显属于安全分级的绿/黄，整体去饱和，适配深色底。
const HUE_POOL = [
  202, 212, 222, 232, 242, 252, 262, 272, 282, 292,
  302, 312, 322, 332, 342, 352, 2, 12, 22, 178,
  188, 198, 208, 218,
];

const extColorMap = new Map();
let extSlotCursor = 0;

function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function makeExtColor(hue, salt) {
  const s = 27 + (salt % 9); // 27%–35%
  const l = 36 + (salt % 5); // 36%–40%
  return 'hsl(' + hue + ', ' + s + '%, ' + l + '%)';
}

function collectExtCounts(nodes, counts) {
  for (const node of nodes) {
    const ext = String(node.ext || (node.isDir ? 'dir' : 'other')).toLowerCase();
    if (ext !== 'dir' && ext !== 'other' && !node.synthetic) {
      counts.set(ext, (counts.get(ext) || 0) + 1);
    }
    if (node.children && node.children.length) collectExtCounts(node.children, counts);
  }
}

function ensureExtColors(nodes) {
  const counts = new Map();
  collectExtCounts(nodes, counts);
  const ordered = Array.from(counts.entries()).sort(function (a, b) {
    if (b[1] !== a[1]) return b[1] - a[1];
    return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
  });
  for (const entry of ordered) {
    const ext = entry[0];
    if (extColorMap.has(ext)) continue;
    let hue;
    let salt;
    if (extSlotCursor < HUE_POOL.length) {
      hue = HUE_POOL[extSlotCursor];
      salt = extSlotCursor;
      extSlotCursor++;
    } else {
      const h = hashString(ext);
      hue = HUE_POOL[h % HUE_POOL.length];
      salt = (h >>> 8);
    }
    extColorMap.set(ext, makeExtColor(hue, salt));
  }
}

function extFill(ext) {
  if (!ext || ext === 'dir') return '#2a3340';
  if (ext === 'other') return '#222932';
  const key = String(ext).toLowerCase();
  const cached = extColorMap.get(key);
  if (cached) return cached;
  const h = hashString(key);
  return makeExtColor(HUE_POOL[h % HUE_POOL.length], h >>> 8);
}

// ---------- Squarified 布局 ----------

function worstRatio(areas, areaSum, side) {
  let min = Infinity;
  let max = 0;
  for (let i = 0; i < areas.length; i++) {
    const a = areas[i];
    if (a < min) min = a;
    if (a > max) max = a;
  }
  if (!(min > 0) || !(areaSum > 0) || !(side > 0)) return Infinity;
  const side2 = side * side;
  const sum2 = areaSum * areaSum;
  return Math.max((side2 * max) / sum2, sum2 / (side2 * min));
}

/**
 * 把 items（[{value, ...}]）按 squarified 算法铺满矩形。
 * @returns {Array<{item:object,x:number,y:number,w:number,h:number}>}
 */
export function squarify(items, x, y, w, h) {
  const out = [];
  if (!Array.isArray(items) || !items.length) return out;
  if (!(w > 0) || !(h > 0)) return out;

  const valid = [];
  for (const item of items) {
    const v = Number(item && item.value);
    if (v > 0) valid.push({ item: item, value: v });
  }
  if (!valid.length) return out;
  valid.sort(function (a, b) { return b.value - a.value; });

  let total = 0;
  for (const d of valid) total += d.value;
  const scale = (w * h) / total;
  const areas = valid.map(function (d) { return d.value * scale; });

  let i = 0;
  let rx = x;
  let ry = y;
  let rw = w;
  let rh = h;

  while (i < valid.length) {
    const side = Math.min(rw, rh);
    if (!(side > 0)) break;

    const row = [i];
    const rowAreas = [areas[i]];
    let rowSum = areas[i];
    i++;

    while (i < valid.length) {
      const current = worstRatio(rowAreas, rowSum, side);
      const nextAreas = rowAreas.concat([areas[i]]);
      const next = worstRatio(nextAreas, rowSum + areas[i], side);
      if (next <= current) {
        row.push(i);
        rowAreas.push(areas[i]);
        rowSum += areas[i];
        i++;
      } else {
        break;
      }
    }

    if (rw >= rh) {
      // 竖向条带：宽 rowSum/rh，项从上往下排。
      const stripW = Math.min(rw, rowSum / rh);
      let oy = ry;
      for (let r = 0; r < row.length; r++) {
        const k = row[r];
        const ih = areas[k] / stripW;
        const isLast = r === row.length - 1;
        const hh = isLast ? (ry + rh - oy) : ih;
        out.push({
          item: valid[k].item,
          x: rx,
          y: oy,
          w: stripW,
          h: Math.max(0, hh),
        });
        oy += ih;
      }
      rx += stripW;
      rw -= stripW;
    } else {
      // 横向条带：高 rowSum/rw，项从左往右排。
      const stripH = Math.min(rh, rowSum / rw);
      let ox = rx;
      for (let r = 0; r < row.length; r++) {
        const k = row[r];
        const iw = areas[k] / stripH;
        const isLast = r === row.length - 1;
        const ww = isLast ? (rx + rw - ox) : iw;
        out.push({
          item: valid[k].item,
          x: ox,
          y: ry,
          w: Math.max(0, ww),
          h: stripH,
        });
        ox += iw;
      }
      ry += stripH;
      rh -= stripH;
    }
  }
  return out;
}

// ---------- /api/treemap 扁平数据 → 层级 ----------

function makeNode(it) {
  const id = typeof it.id === 'number' ? it.id : Number(it.id);
  const tier = it.tier || 'unknown';
  return {
    id: id,
    name: it.name || '',
    value: Number(it.value) || 0,
    tier: tier,
    ext: it.ext || (it.isDir ? 'dir' : 'other'),
    isDir: !!it.isDir,
    depth: Number(it.depth) || 1,
    synthetic: id === -1 || tier === 'other',
    children: [],
  };
}

/**
 * 契约里 items 只有 depth 没有 parent。按 DFS 先序 + value 守恒做层级推断：
 * 深度 d 的项挂到最近的深度 d-1 项下；若子项 value 之和明显超过父项，说明推断不成立，
 * 回退成只画第一层（宁可不画嵌套，也不重复计数）。
 */
export function nestFlatItems(flatItems, declaredTotal) {
  const roots = [];
  const items = Array.isArray(flatItems) ? flatItems : [];
  if (!items.length) return { roots: roots, inferred: false, invalid: 0 };

  const nodes = items.map(makeNode);
  let maxDepth = 1;
  for (const n of nodes) if (n.depth > maxDepth) maxDepth = n.depth;
  if (maxDepth <= 1) {
    for (const n of nodes) roots.push(n);
    return { roots: roots, inferred: false, invalid: 0 };
  }

  const lastByDepth = [];
  for (const node of nodes) {
    const d = Math.max(1, Math.min(node.depth, maxDepth));
    node.depth = d;
    if (d === 1) {
      roots.push(node);
      lastByDepth.length = 0;
      lastByDepth[1] = node;
      continue;
    }
    let parent = null;
    for (let pd = d - 1; pd >= 1; pd--) {
      if (lastByDepth[pd]) { parent = lastByDepth[pd]; break; }
    }
    if (parent && parent.isDir && !parent.synthetic) {
      parent.children.push(node);
      lastByDepth.length = d;
      lastByDepth[d] = node;
    } else {
      roots.push(node);
      lastByDepth.length = d;
      lastByDepth[d] = node;
    }
  }

  let invalid = 0;
  const stack = roots.slice();
  while (stack.length) {
    const n = stack.pop();
    if (n.children && n.children.length) {
      let sum = 0;
      for (const c of n.children) sum += c.value;
      if (n.value > 0 && sum > n.value * 1.06) invalid++;
      else for (const c of n.children) stack.push(c);
    }
  }

  let rootSum = 0;
  for (const n of roots) rootSum += n.value;
  const declared = Number(declaredTotal) || 0;
  const totalMismatch = declared > 0 && rootSum > declared * 1.06;

  if (invalid > 0 || totalMismatch) {
    // 前序/数值关系不支持嵌套：退化为单层，忽略 depth>1 的项。
    const flatRoots = [];
    for (const n of nodes) {
      if (n.depth <= 1) {
        flatRoots.push({
          id: n.id,
          name: n.name,
          value: n.value,
          tier: n.tier,
          ext: n.ext,
          isDir: n.isDir,
          depth: 1,
          synthetic: n.synthetic,
          children: [],
        });
      }
    }
    return { roots: flatRoots, inferred: false, invalid: invalid };
  }

  return { roots: roots, inferred: true, invalid: 0 };
}

// ---------- 超过 5000 节点时聚合 ----------

function collectForest(roots) {
  const entries = [];
  let total = 0;
  const walk = function (list, depth) {
    for (const node of list) {
      total++;
      entries.push({ node: node, depth: depth });
      if (node.children && node.children.length) walk(node.children, depth + 1);
    }
  };
  walk(roots, 1);
  return { entries: entries, total: total };
}

function makeOtherNode(items, depth) {
  let sum = 0;
  for (const n of items) sum += Number(n.value) || 0;
  return {
    id: -1,
    name: '其他 (' + items.length + ' 项)',
    value: sum,
    tier: 'other',
    ext: 'other',
    isDir: false,
    depth: depth,
    synthetic: true,
    children: [],
  };
}

/**
 * 保证参与布局的节点数不超过 maxNodes。超出时反复把最深层某父节点的最小若干子项
 * 合并成一条 id=-1 的「其他」项（不可点击、斜纹底）。
 * @returns {{roots:Array, aggregated:number, total:number}}
 */
export function capForest(roots, maxNodes) {
  const limit = Math.max(1, Number(maxNodes) || 5000);
  let forest = collectForest(roots);
  let total = forest.total;
  let aggregated = 0;
  let guard = 0;

  while (total > limit && guard++ < 4096) {
    let best = null;
    for (const entry of forest.entries) {
      const kids = entry.node.children;
      if (!kids || kids.length < 2) continue;
      if (!best) { best = entry; continue; }
      if (entry.depth > best.depth) best = entry;
      else if (entry.depth === best.depth && kids.length > best.node.children.length) best = entry;
    }
    if (!best) break;

    const kids = best.node.children.slice().sort(function (a, b) {
      return (Number(b.value) || 0) - (Number(a.value) || 0);
    });
    const need = total - limit;
    const mergeCount = Math.max(2, Math.min(kids.length, need + 1));
    const keep = kids.slice(0, kids.length - mergeCount);
    const tail = kids.slice(kids.length - mergeCount);
    const other = makeOtherNode(tail, best.depth + 1);
    best.node.children = keep.concat([other]);
    aggregated += tail.length;
    total -= (tail.length - 1);
    forest = collectForest(roots);
    total = forest.total;
  }

  // 兜底：整棵树根级就超过上限（例如 API 返回超宽的一层）。
  if (total > limit && roots.length > limit) {
    const sorted = roots.slice().sort(function (a, b) {
      return (Number(b.value) || 0) - (Number(a.value) || 0);
    });
    const keep = sorted.slice(0, limit - 1);
    const tail = sorted.slice(limit - 1);
    roots.length = 0;
    for (const n of keep) roots.push(n);
    roots.push(makeOtherNode(tail, 1));
    aggregated += tail.length;
    total = limit;
  }

  return { roots: roots, aggregated: aggregated, total: total };
}

// ---------- 默认字节格式化（app.js 会传入同款实现，保持一致） ----------

function defaultFormatBytes(n) {
  const v = Number(n);
  if (!isFinite(v) || v <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = v;
  let u = 0;
  while (value >= 1024 && u < units.length - 1) { value /= 1024; u++; }
  return value.toFixed(2) + ' ' + units[u];
}

function fitText(ctx, text, maxWidth) {
  if (!text) return '';
  if (ctx.measureText(text).width <= maxWidth) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = text.slice(0, mid) + '…';
    if (ctx.measureText(candidate).width <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  if (lo <= 0) return '';
  return text.slice(0, lo) + '…';
}

// ---------- Canvas 视图 ----------

const LABEL_FONT = '12px "Segoe UI", "Microsoft YaHei", system-ui, sans-serif';
const HEADER_FONT = '600 11px "Segoe UI", "Microsoft YaHei", system-ui, sans-serif';
const MONO_FONT = '10px ui-monospace, "Cascadia Mono", "Consolas", monospace';

export class TreemapView {
  constructor(canvas, options) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.opts = options || {};
    this.formatBytes = this.opts.formatBytes || defaultFormatBytes;
    this.data = null;
    this.nodes = [];
    this.rects = [];
    this.hoverNode = null;
    this.hoverRecord = null;
    this.width = 0;
    this.height = 0;
    this.dpr = 1;
    this._resizeTimer = null;
    this._hatchPattern = null;
    this._boundResize = this._onResize.bind(this);
    this._bindEvents();
  }

  _bindEvents() {
    this._winResize = this._boundResize;
    window.addEventListener('resize', this._winResize);
    if (typeof ResizeObserver === 'function') {
      const parent = this.canvas.parentElement || this.canvas;
      this._ro = new ResizeObserver(this._boundResize);
      this._ro.observe(parent);
    }
    this._onMove = this._handleMove.bind(this);
    this._onLeave = this._handleLeave.bind(this);
    this._onClick = this._handleClick.bind(this);
    this.canvas.addEventListener('mousemove', this._onMove);
    this.canvas.addEventListener('mouseleave', this._onLeave);
    this.canvas.addEventListener('click', this._onClick);
  }

  destroy() {
    window.removeEventListener('resize', this._winResize);
    if (this._ro) this._ro.disconnect();
    this.canvas.removeEventListener('mousemove', this._onMove);
    this.canvas.removeEventListener('mouseleave', this._onLeave);
    this.canvas.removeEventListener('click', this._onClick);
    clearTimeout(this._resizeTimer);
  }

  _onResize() {
    if (this._resizeTimer) clearTimeout(this._resizeTimer);
    const self = this;
    this._resizeTimer = setTimeout(function () {
      self._resizeTimer = null;
      self.layout();
    }, 110);
  }

  setData(data) {
    this.data = data || null;
    this.nodes = data && Array.isArray(data.roots) ? data.roots : [];
    this.hoverNode = null;
    this.hoverRecord = null;
    ensureExtColors(this.nodes);
    this.layout();
  }

  clear() {
    this.setData(null);
  }

  layout() {
    const parent = this.canvas.parentElement;
    const w = parent ? Math.max(0, Math.floor(parent.clientWidth)) : 0;
    const h = parent ? Math.max(0, Math.floor(parent.clientHeight)) : 0;
    this.width = w;
    this.height = h;
    const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
    this.dpr = dpr;
    this.canvas.width = Math.max(1, Math.round(w * dpr));
    this.canvas.height = Math.max(1, Math.round(h * dpr));
    if (this.ctx && typeof this.ctx.setTransform === 'function') {
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    this._compute();
    this._redraw();
  }

  _compute() {
    this.rects = [];
    if (!this.data || !this.nodes.length || !this.width || !this.height) return;
    const rect = { x: 2, y: 2, w: Math.max(0, this.width - 4), h: Math.max(0, this.height - 4) };
    this._layoutLevel(this.nodes, rect);
  }

  _layoutLevel(nodes, rect) {
    const placed = squarify(nodes, rect.x, rect.y, rect.w, rect.h);
    for (const p of placed) this._layoutNode(p.item, p);
  }

  _layoutNode(node, r) {
    if (!(r.w > 2) || !(r.h > 2)) return;
    const inner = { x: r.x + 1, y: r.y + 1, w: r.w - 2, h: r.h - 2 };
    if (!(inner.w > 2) || !(inner.h > 2)) return;

    const hasChildren = !!(node.children && node.children.length);
    const canNest = hasChildren && inner.w > 24 && inner.h > 24;
    let headerH = 0;
    if (canNest && inner.w >= 54 && inner.h >= 34) headerH = 15;
    const childRect = {
      x: inner.x + 2,
      y: inner.y + 2 + headerH,
      w: inner.w - 4,
      h: inner.h - 4 - headerH,
    };
    const nested = canNest && !node.synthetic && childRect.w > 6 && childRect.h > 6;

    const record = {
      node: node,
      x: inner.x,
      y: inner.y,
      w: inner.w,
      h: inner.h,
      header: nested && headerH > 0,
      headerH: headerH,
      nested: nested,
    };
    this.rects.push(record);

    if (nested) {
      this._layoutLevel(node.children, childRect);
    }
  }

  _redraw() {
    const ctx = this.ctx;
    if (!ctx || !this.width || !this.height) return;
    ctx.clearRect(0, 0, this.width, this.height);
    ctx.fillStyle = '#10151b';
    ctx.fillRect(0, 0, this.width, this.height);
    for (const record of this.rects) this._drawRecord(record);
    if (this.hoverNode) {
      const rec = this._findRecord(this.hoverNode);
      if (rec) {
        ctx.strokeStyle = 'rgba(240, 246, 255, .78)';
        ctx.lineWidth = 1;
        ctx.strokeRect(rec.x + 2, rec.y + 2, Math.max(0, rec.w - 4), Math.max(0, rec.h - 4));
      }
    }
  }

  _findRecord(node) {
    for (let i = this.rects.length - 1; i >= 0; i--) {
      if (this.rects[i].node === node) return this.rects[i];
    }
    return null;
  }

  _drawRecord(record) {
    const ctx = this.ctx;
    const node = record.node;
    if (!(record.w > 0) || !(record.h > 0)) return;
    const isOther = node.synthetic || node.tier === 'other' || node.id === -1;

    if (isOther) {
      ctx.fillStyle = '#212832';
      ctx.fillRect(record.x, record.y, record.w, record.h);
      this._drawHatch(record);
    } else {
      ctx.fillStyle = extFill(node.ext);
      ctx.fillRect(record.x, record.y, record.w, record.h);
    }

    // 2px 分级边框（安全级别一眼可见）
    ctx.lineWidth = 2;
    ctx.strokeStyle = tierColor(node.tier);
    ctx.strokeRect(
      record.x + 1,
      record.y + 1,
      Math.max(0, record.w - 2),
      Math.max(0, record.h - 2)
    );

    if (record.nested) {
      if (record.header) this._drawHeader(node, record);
    } else {
      this._drawLeafLabel(node, record, isOther);
    }
  }

  _drawHatch(record) {
    const ctx = this.ctx;
    if (!this._hatchPattern) {
      const tile = document.createElement('canvas');
      tile.width = 10;
      tile.height = 10;
      const tctx = tile.getContext('2d');
      tctx.fillStyle = '#212832';
      tctx.fillRect(0, 0, 10, 10);
      tctx.strokeStyle = 'rgba(165, 180, 200, .16)';
      tctx.lineWidth = 1.5;
      tctx.beginPath();
      tctx.moveTo(-2, 12); tctx.lineTo(12, -2);
      tctx.moveTo(2, 16); tctx.lineTo(16, 2);
      tctx.moveTo(-8, 4); tctx.lineTo(4, -8);
      tctx.stroke();
      this._hatchPattern = ctx.createPattern(tile, 'repeat');
    }
    if (this._hatchPattern) {
      ctx.fillStyle = this._hatchPattern;
      ctx.fillRect(record.x + 1, record.y + 1, Math.max(0, record.w - 2), Math.max(0, record.h - 2));
    }
  }

  _drawHeader(node, record) {
    const ctx = this.ctx;
    const pad = 6;
    const maxW = record.w - pad * 2;
    if (maxW < 14) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(record.x + 2, record.y + 2, record.w - 4, record.headerH - 3);
    ctx.clip();
    ctx.font = HEADER_FONT;
    ctx.textBaseline = 'middle';
    let sizeText = '';
    if (record.w >= 170) sizeText = this.formatBytes(node.value);
    const sizeW = sizeText ? Math.min(74, ctx.measureText(sizeText).width + 8) : 0;
    const nameText = fitText(ctx, node.name || '', Math.max(0, maxW - sizeW - 4));
    if (nameText) {
      ctx.fillStyle = 'rgba(232, 239, 247, .92)';
      ctx.fillText(nameText, record.x + pad, record.y + 8);
    }
    if (sizeText) {
      ctx.font = MONO_FONT;
      ctx.textAlign = 'right';
      ctx.fillStyle = 'rgba(210, 221, 234, .58)';
      ctx.fillText(sizeText, record.x + record.w - pad, record.y + 8.5);
      ctx.textAlign = 'left';
    }
    ctx.restore();
  }

  _drawLeafLabel(node, record, isOther) {
    if (record.w < 28 || record.h < 14) return;
    const ctx = this.ctx;
    const pad = 5;
    const maxW = record.w - pad * 2;
    if (maxW < 12) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(record.x + 1, record.y + 1, record.w - 2, record.h - 2);
    ctx.clip();
    ctx.textBaseline = 'top';
    ctx.font = LABEL_FONT;
    const nameText = fitText(ctx, node.name || '', maxW);
    if (nameText) {
      const lineH = 14;
      const top = record.y + Math.min(pad, Math.max(2, Math.floor((record.h - lineH) / 2)));
      ctx.fillStyle = isOther ? 'rgba(184, 195, 209, .78)' : 'rgba(240, 244, 250, .95)';
      ctx.fillText(nameText, record.x + pad, top);
    }
    if (record.h >= 32 && record.w >= 58) {
      ctx.font = MONO_FONT;
      const sizeText = this.formatBytes(node.value);
      const fitted = fitText(ctx, sizeText, maxW);
      if (fitted) {
        ctx.fillStyle = isOther ? 'rgba(170, 183, 200, .55)' : 'rgba(222, 230, 240, .62)';
        ctx.fillText(fitted, record.x + pad, record.y + Math.min(pad, Math.max(2, Math.floor((record.h - 28) / 2))) + 14);
      }
    }
    ctx.restore();
  }

  _clientPoint(evt) {
    const rect = this.canvas.getBoundingClientRect();
    return { x: evt.clientX - rect.left, y: evt.clientY - rect.top };
  }

  _hitTest(x, y) {
    for (let i = this.rects.length - 1; i >= 0; i--) {
      const r = this.rects[i];
      if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) return r;
    }
    return null;
  }

  _handleMove(evt) {
    const point = this._clientPoint(evt);
    const record = this._hitTest(point.x, point.y);
    const node = record ? record.node : null;
    if (node !== this.hoverNode) {
      this.hoverNode = node;
      this.hoverRecord = record;
      this._redraw();
      this.canvas.style.cursor = node && !node.synthetic
        ? (node.isDir ? 'pointer' : 'default')
        : 'default';
    }
    if (node && this.opts.onHover) {
      this.opts.onHover(node, evt.clientX, evt.clientY);
    } else if (!node && this.opts.onLeave) {
      this.opts.onLeave();
    }
  }

  _handleLeave() {
    this.hoverNode = null;
    this.hoverRecord = null;
    this.canvas.style.cursor = 'default';
    this._redraw();
    if (this.opts.onLeave) this.opts.onLeave();
  }

  _handleClick(evt) {
    const point = this._clientPoint(evt);
    const record = this._hitTest(point.x, point.y);
    if (!record) return; // 点击空白不做任何事
    const node = record.node;
    if (!node || node.synthetic || node.id === -1) return; // 「其他」不可点击
    if (node.isDir) {
      if (this.opts.onDrill) this.opts.onDrill(node);
    } else if (this.opts.onSelect) {
      this.opts.onSelect(node);
    }
  }
}
