// Interactive SVG mind-map of all storage: connected branches, expand/collapse, zoom, pan, pinch, minimap,
// vertical / horizontal / radial auto-layout, search with path highlighting.
import { h, $, icon, iconInner, fmtSize, toast, KIND_COLOR, kindOf, sleep } from './util.js';
import { settings, setSetting, on } from './state.js';
import { roots, getFS, rootStats, isHiddenName, buildIndex, ensurePermission } from './storage-manager.js';
import { openViewer, getThumb } from './media-preview.js';
import * as OPS from './file-operations.js';

const NS = 'http://www.w3.org/2000/svg';
const sv = (tag, attrs = {}) => { const e = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); return e; };
const MAX_FILES = 12, DW = 178, DH = 48, FW = 178, FH = 62;
const clip = (s, n) => s.length > n ? s.slice(0, n - 1) + '\u2026' : s;

export function createMindMap(container, { onOpenFolder }) {
  const nodes = new Map(); // id -> node
  const ALL = { id: 'ALL', name: 'All Storage', isDir: true, kind: 'all', expanded: true, kids: [], depth: 0 };
  nodes.set('ALL', ALL);
  let view = { x: 0, y: 0, k: 1 }, selected = null, hl = new Set(), target = null, layoutMode = settings.mmLayout, selSet = new Set();
  const svg = sv('svg', { class: 'mm-svg', tabindex: '0', role: 'application', 'aria-label': 'Storage mind-map' });
  const vp = sv('g'), linkG = sv('g', { class: 'links' }), nodeG = sv('g', { class: 'nodes' }); vp.append(linkG, nodeG); svg.append(vp);
  const dom = new Map(), linkDom = new Map();
  const mini = h('canvas', { class: 'minimap glass', width: 180, height: 120, 'aria-label': 'Minimap' });
  const info = h('div', { class: 'mm-info glass', hidden: true });
  const searchIn = h('input', { class: 'input sm', placeholder: 'Find folder...', 'aria-label': 'Search folders' }), results = h('div', { class: 'mm-results glass', hidden: true });
  const ctl = (ic, label, fn) => h('button', { class: 'ib', title: label, 'aria-label': label, html: icon(ic, 18), onclick: fn });
  const layBtn = (m, ic, label) => { const b = ctl(ic, label, () => { layoutMode = m; setSetting('mmLayout', m); layBtns.forEach(([mm, bb]) => bb.classList.toggle('on', mm === m)); relayout(true); fit(); }); b.classList.toggle('on', m === layoutMode); return b; };
  const layBtns = [['horizontal', layBtn('horizontal', 'layout', 'Horizontal layout')], ['vertical', layBtn('vertical', 'split', 'Vertical layout')], ['radial', layBtn('radial', 'radial', 'Radial layout')]];
  const menu = h('div', { class: 'mm-results glass', hidden: true });
  const menuBtn = ctl('more', 'Menu', () => {
    if (!menu.hidden) { menu.hidden = true; return; }
    menu.replaceChildren(
      h('button', { class: 'pick-item', onclick: () => { menu.hidden = true; document.querySelector('.searchbtn')?.click(); } }, h('span', { html: icon('search', 16) }), h('span', { class: 'rn' }, 'Search all storage')),
      h('button', { class: 'pick-item', onclick: () => { menu.hidden = true; document.getElementById('themeBtn')?.click(); } }, h('span', { html: icon('sun', 16) }), h('span', { class: 'rn' }, 'Switch theme')),
      h('button', { class: 'pick-item', onclick: () => { menu.hidden = true; document.getElementById('xferBtn')?.click(); } }, h('span', { html: icon('download', 16) }), h('span', { class: 'rn' }, 'Transfers')));
    menu.hidden = false;
  });
  const bar = h('div', { class: 'mm-bar glass' }, h('div', { class: 'mm-search' }, h('span', { html: icon('search', 16) }), searchIn), results, menu,
    ctl('zoomin', 'Zoom in', () => zoomBy(1.25)), ctl('zoomout', 'Zoom out', () => zoomBy(.8)), ctl('max', 'Fit to screen', () => fit()), ...layBtns.map(x => x[1]),
    ctl('min', 'Collapse all', () => { ALL.kids.forEach(collapseRec); relayout(); fit(); }), menuBtn);
  const acts = h('div', { class: 'mm-actions glass', hidden: true, role: 'toolbar', 'aria-label': 'Folder actions' });
  const dock = h('div', { class: 'mm-dock' }, acts, bar);
  const wrap = h('div', { class: 'mm-wrap' }, svg, dock, mini, info, h('div', { class: 'mm-hint muted' }, 'Tap a node to expand. Drag to pan, pinch or scroll to zoom.'));
  container.replaceChildren(wrap);

  // ---------- data ----------
  const nid = (root, path) => root + '::' + path;
  function mkNode(e, parent) {
    const id = nid(e.root, e.path); let n = nodes.get(id);
    if (!n) { n = { id, root: e.root, path: e.path, name: e.name, isDir: e.isDir, kind: e.kind, size: e.isDir ? null : e.size, entry: e, expanded: false, kids: null, parent: parent.id, depth: parent.depth + 1, showAll: false }; nodes.set(id, n); } else n.entry = e;
    return n;
  }
  function syncRoots() {
    ALL.kids = roots.map(fs => { const id = nid(fs.id, '/'); let n = nodes.get(id); if (!n) { n = { id, root: fs.id, path: '/', name: fs.name, isDir: true, kind: 'root', rootKind: fs.kind, expanded: false, kids: null, parent: 'ALL', depth: 1, size: null, entry: { root: fs.id, path: '/', name: fs.name, isDir: true, kind: 'folder', ref: fs.id + ':/', fs } }; nodes.set(id, n); rootStats(fs).then(s => { n.stats = s; if (!s.error) { n.counts = { files: s.files, folders: s.folders }; n.size = s.used; } n.err = s.error; draw(); }); } n.name = fs.name; return n; });
    for (const [id, n] of nodes) if (n.root && !getFS(n.root)) nodes.delete(id);
  }
  async function loadKids(n) {
    if (n.kids || n.loading) return; n.loading = true; draw();
    try {
      const fs = getFS(n.root); await ensurePermission(fs); const items = (await fs.list(n.path)).filter(e => !isHiddenName(e.name));
      items.sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name, undefined, { numeric: true })));
      n.kids = items.map(e => mkNode(e, n)); n.counts = { files: items.filter(e => !e.isDir).length, folders: items.filter(e => e.isDir).length }; n.err = null;
      computeSize(n);
    } catch (e) { n.kids = []; n.err = e.message; toast(`Cannot open ${n.name}: ${e.message}`, 'err'); }
    n.loading = false;
  }
  async function computeSize(n) { // lazy folder size (bounded)
    if (n.size != null && n.root !== undefined && n.sizeDone) return; n.sizeDone = true; let s = 0, c = 0; const fs = getFS(n.root);
    try { await fs.walk(n.path, e => { if (!e.isDir) s += e.size; if (++c > 6000) return false; }); } catch {} n.size = s; n.sizePartial = c > 6000; draw();
  }
  async function toggle(n) {
    if (!n.isDir) return; if (n.expanded) { n.expanded = false; relayout(); return; }
    n.expanded = true; await loadKids(n); relayout();
  }
  function collapseRec(n) { n.expanded = false; (n.kids || []).forEach(k => k.isDir && collapseRec(k)); }
  const visibleKids = n => {
    if (!n.expanded || !n.kids) return []; if (n.id === 'ALL') return n.kids;
    let k = n.kids.filter(c => c.isDir || settings.mmFiles); if (!n.showAll) { const dirs = k.filter(c => c.isDir), files = k.filter(c => !c.isDir), room = Math.max(0, MAX_FILES - Math.min(dirs.length, 0)); const fshow = files.slice(0, MAX_FILES); k = [...dirs, ...fshow]; if (files.length > fshow.length) { const mn = { id: n.id + '::more', more: true, count: files.length - fshow.length, parentNode: n, name: `+${files.length - fshow.length} more files`, isDir: false, kind: 'more', depth: n.depth + 1 }; moreNodes.set(mn.id, mn); k.push(mn); } }
    return k;
  };

  // ---------- layout ----------
  let tree, order = []; const moreNodes = new Map(); const getN = id => nodes.get(id) || moreNodes.get(id); const ROWS = 12;
  function build(n, depth) { const v = { n, depth, kids: [] }; for (const c of visibleKids(n)) v.kids.push(build(c, depth + 1)); return v; }
  const sizeOf = n => n.id === 'ALL' || n.kind === 'root' || n.isDir ? [DW, DH] : [FW, FH];
  function layout() {
    tree = build(ALL, 0); order = [];
    const walk = v => { order.push(v); v.kids.forEach(walk); }; walk(tree);
    const mode = layoutMode;
    if (mode === 'radial') {
      const leaves = v => v.leaves = v.kids.length ? v.kids.reduce((a, k) => a + leaves(k), 0) : 1; leaves(tree);
      const perDepth = {}; order.forEach(v => perDepth[v.depth] = (perDepth[v.depth] || 0) + 1);
      const R = [0]; for (let d = 1; d <= Math.max(...order.map(v => v.depth)); d++) R[d] = Math.max(R[d - 1] + 200, (perDepth[d] || 1) * 62 / (2 * Math.PI));
      const place = (v, a0, a1) => { const a = (a0 + a1) / 2; v.ang = a; v.cx = Math.cos(a) * R[v.depth]; v.cy = Math.sin(a) * R[v.depth]; let acc = a0; for (const k of v.kids) { const span = (a1 - a0) * k.leaves / v.leaves; place(k, acc, acc + span); acc += span; } };
      place(tree, -Math.PI / 2, Math.PI * 1.5);
    } else {
      const horiz = mode === 'horizontal', slot = horiz ? 70 : 190, step = horiz ? 270 : 120;
      const isF = k => !k.kids.length && !k.n.isDir; const span = v => { if (!v.kids.length) return v.span = slot; const nf = v.kids.filter(isF); const rest = v.kids.filter(k => !isF(k)).reduce((a, k) => a + span(k), 0); nf.forEach(k => k.span = slot); return v.span = rest + (horiz ? Math.min(nf.length, ROWS) * slot : nf.length * slot); }; span(tree);
      const place = (v, off) => { let o = off, fi = 0, fs = 0; v.kids.forEach(k => { if (horiz && isF(k)) { if (!fi) fs = o; k.col = Math.floor(fi / ROWS); k.pos = fs + (fi % ROWS) * slot + slot / 2; k.cx = k.depth * step + k.col * (FW + 22); k.cy = k.pos; fi++; if (fi <= ROWS) o = fs + fi * slot; } else { place(k, o); o += k.span; } }); const ps = v.kids.map(k => k.pos); const pos = v.kids.length ? (Math.min(...ps) + Math.max(...ps)) / 2 : off + slot / 2; v.pos = pos; if (v.col == null) { if (horiz) { v.cx = v.depth * step; v.cy = pos; } else { v.cx = pos; v.cy = v.depth * step; } } };
      place(tree, 0);
    }
  }
  function relayout(animate) { syncRoots(); layout(); draw(); drawMini(); }

  // ---------- drawing ----------
  function nodeEl(v) {
    const n = v.n, [w, hh] = sizeOf(n), g = sv('g', { class: 'mn', 'data-id': n.id }); g.style.transform = `translate(${v.cx}px,${v.cy}px)`;
    const col = n.id === 'ALL' ? '#5688FF' : n.more ? '#9AA5B5' : n.kind === 'root' ? ({ usb: '#F59E0B', sd: '#F59E0B', network: '#A78BFA' }[n.rootKind] || '#5688FF') : (KIND_COLOR[n.kind] || KIND_COLOR.other);
    const rect = sv('rect', { x: -w / 2, y: -hh / 2, width: w, height: hh, rx: n.isDir ? 14 : 10, class: 'mn-r' }); rect.style.setProperty('--nc', col);
    const bar = sv('rect', { x: -w / 2, y: -hh / 2 + 6, width: 4, height: hh - 12, rx: 2, fill: col });
    const ic = sv('svg', { x: -w / 2 + 12, y: -9, width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: col, 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
    ic.innerHTML = iconInner(n.id === 'ALL' ? 'mindmap' : n.kind === 'root' ? (n.rootKind === 'usb' ? 'usb' : n.rootKind === 'sd' ? 'sd' : n.rootKind === 'network' ? 'network' : 'hdd') : n.more ? 'more' : n.kind === 'folder' ? 'folder' : n.kind);
    const t = sv('text', { x: -w / 2 + 36, y: n.isDir ? -3 : 4, class: 'mn-t' }), sub = sv('text', { x: -w / 2 + 36, y: 12, class: 'mn-s' });
    if (n.isDir) g.append(rect, bar, ic, t, sub);
    else if (n.more) { t.setAttribute('y', 4); g.append(rect, bar, ic, t); }
    else {
      g.append(rect, bar); t.setAttribute('x', -w / 2 + 66); t.setAttribute('y', -4); sub.setAttribute('x', -w / 2 + 66); sub.setAttribute('y', 13);
      const T = 48, tx = -w / 2 + 10, ty = -T / 2, tile = sv('rect', { x: tx, y: ty, width: T, height: T, rx: 9, fill: col, 'fill-opacity': .16, stroke: col, 'stroke-opacity': .5 });
      const ext = sv('text', { x: tx + T / 2, y: 5, class: 'mn-ext', 'text-anchor': 'middle', fill: col }); ext.textContent = (n.entry.ext || n.kind || '').slice(0, 4).toUpperCase();
      g.append(tile, ext, t, sub);
      if (n.kind === 'image' || n.kind === 'video' || n.kind === 'apk') {
        getThumb(n.entry, 128).then(th => { if (!th) return;
          const im = sv('image', { x: tx, y: ty, width: T, height: T, preserveAspectRatio: 'xMidYMid slice', href: th.url }); im.setAttribute('clip-path', 'inset(0 round 9px)'); im.style.clipPath = 'inset(0 round 9px)'; g.insertBefore(im, t); ext.setAttribute('visibility', 'hidden');
          if (n.kind === 'video') { const pb = sv('path', { d: `M${tx + T / 2 - 5} ${-7}l12 7l-12 7z`, fill: '#fff', 'fill-opacity': .9 }); g.insertBefore(pb, t); } }).catch(() => {});
      }
    }
    g._p = { t, sub, rect, w, hh }; if (n.isDir) { const b = sv('g', { class: 'mn-x' }); b.append(sv('circle', { cx: w / 2, cy: 0, r: 9 }), sv('path', { class: 'mn-xp', d: '' })); g.append(b); g._p.x = b; }
    g.addEventListener('click', ev => { ev.stopPropagation(); if (moved || Date.now() - handledAt < 500) return; onNode(n, ev); });
    g.addEventListener('dblclick', ev => { ev.stopPropagation(); if (n.isDir && n.id !== 'ALL') onOpenFolder(n.entry); });
    g.addEventListener('contextmenu', ev => { ev.preventDefault(); select(n); });
    return g;
  }
  function paintNode(g, v) {
    const n = v.n, p = g._p; p.t.textContent = clip(n.name, n.isDir ? 17 : 19);
    if (n.isDir) {
      const c = n.counts; const parts = [];
      if (n.err) parts.push('error'); else if (n.loading) parts.push('loading...'); else { if (c) parts.push(`${c.folders} dir \u00B7 ${c.files} files`); if (n.size != null) parts.push(fmtSize(n.size)); }
      p.sub.textContent = clip(parts.join(' \u00B7 ') || (n.kind === 'root' ? 'tap to open' : 'tap to expand'), 26);
      const open = n.expanded; p.x.querySelector('.mn-xp').setAttribute('d', open ? `M${p.w / 2 - 4} 0h8` : `M${p.w / 2 - 4} 0h8M${p.w / 2} -4v8`);
    } else if (!n.more) { p.t.textContent = clip(n.name, 22); p.sub.textContent = [n.size != null ? fmtSize(n.size) : '', (n.entry.ext || '').toUpperCase()].filter(Boolean).join(' \u00B7 '); }
    g.classList.toggle('sel', selected === n.id); g.classList.toggle('msel', selSet.has(n.id)); g.classList.toggle('hl', hl.has(n.id)); g.classList.toggle('tg', target === n.id); g.classList.toggle('expanded', !!n.expanded); g.classList.toggle('loading', !!n.loading);
  }
  function linkPath(a, b) {
    const [aw, ah] = sizeOf(a.n), [bw, bh] = sizeOf(b.n);
    if (layoutMode === 'horizontal') { const x1 = a.cx + aw / 2, y1 = a.cy, x2 = b.cx - bw / 2, y2 = b.cy, mx = (x1 + x2) / 2; return `M${x1} ${y1}C${mx} ${y1},${mx} ${y2},${x2} ${y2}`; }
    if (layoutMode === 'vertical') { const x1 = a.cx, y1 = a.cy + ah / 2, x2 = b.cx, y2 = b.cy - bh / 2, my = (y1 + y2) / 2; return `M${x1} ${y1}C${x1} ${my},${x2} ${my},${x2} ${y2}`; }
    const cxp = Math.cos(b.ang) * Math.hypot(a.cx, a.cy), cyp = Math.sin(b.ang) * Math.hypot(a.cx, a.cy); return `M${a.cx} ${a.cy}Q${cxp} ${cyp},${b.cx} ${b.cy}`;
  }
  function draw() {
    if (!tree) return; const live = new Set(), liveL = new Set(); const byId = new Map(order.map(v => [v.n.id, v]));
    for (const v of order) {
      const id = v.n.id; live.add(id); let g = dom.get(id);
      if (!g) { g = nodeEl(v); const pv = v.n.parent != null ? byId.get(v.n.parent) || (v.n.parentNode && byId.get(v.n.parentNode.id)) : null; if (pv) g.style.transform = `translate(${pv.cx}px,${pv.cy}px)`; g.style.opacity = 0; dom.set(id, g); nodeG.append(g); requestAnimationFrame(() => requestAnimationFrame(() => { g.style.opacity = 1; g.style.transform = `translate(${v.cx}px,${v.cy}px)`; })); }
      else { g.style.transform = `translate(${v.cx}px,${v.cy}px)`; g.style.opacity = 1; }
      paintNode(g, v);
    }
    for (const [id, g] of dom) if (!live.has(id)) { dom.delete(id); g.style.opacity = 0; setTimeout(() => g.remove(), 250); }
    const addLinks = v => v.kids.forEach(k => { const id = k.n.id; liveL.add(id); let l = linkDom.get(id); if (!l) { l = sv('path', { class: 'ml' }); linkDom.set(id, l); linkG.append(l); l.setAttribute('d', linkPath(v, v)); requestAnimationFrame(() => requestAnimationFrame(() => l.setAttribute('d', linkPath(v, k)))); } else l.setAttribute('d', linkPath(v, k)); l.style.setProperty('--lc', KIND_COLOR[k.n.kind] || '#5688FF'); l.classList.toggle('hl', hl.has(id) || target === id); addLinks(k); });
    addLinks(tree);
    for (const [id, l] of linkDom) if (!liveL.has(id)) { linkDom.delete(id); l.remove(); }
    drawMini();
  }
  function applyView() { vp.style.transform = `translate(${view.x}px,${view.y}px) scale(${view.k})`; drawMini(); }
  function bounds() { let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9; for (const v of order) { const [w, hh] = sizeOf(v.n); x0 = Math.min(x0, v.cx - w / 2); x1 = Math.max(x1, v.cx + w / 2); y0 = Math.min(y0, v.cy - hh / 2); y1 = Math.max(y1, v.cy + hh / 2); } return { x0, y0, x1, y1 }; }
  function fit() { const r = svg.getBoundingClientRect(), b = bounds(), pad = 50; r.height -= 150; if (!isFinite(b.x0)) return; const k = Math.min(1.1, Math.max(.08, Math.min((r.width - pad * 2) / (b.x1 - b.x0), (r.height - pad * 2) / (b.y1 - b.y0)))); view.k = k; view.x = r.width / 2 - ((b.x0 + b.x1) / 2) * k; view.y = r.height / 2 + 10 - ((b.y0 + b.y1) / 2) * k; vp.style.transition = settings.animations ? 'transform .35s ease' : 'none'; applyView(); setTimeout(() => vp.style.transition = 'none', 400); }
  function centerOn(id, k) { const v = order.find(x => x.n.id === id); if (!v) return; const r = svg.getBoundingClientRect(); view.k = k || Math.max(view.k, .9); view.x = r.width / 2 - v.cx * view.k; view.y = r.height / 2 - v.cy * view.k; vp.style.transition = settings.animations ? 'transform .45s ease' : 'none'; applyView(); setTimeout(() => vp.style.transition = 'none', 500); }
  function zoomBy(f, cx, cy) { const r = svg.getBoundingClientRect(); cx ??= r.width / 2; cy ??= r.height / 2; const nk = Math.max(.05, Math.min(3, view.k * f)); view.x = cx - (cx - view.x) * (nk / view.k); view.y = cy - (cy - view.y) * (nk / view.k); view.k = nk; applyView(); }

  // ---------- interaction ----------
  let moved = false, handledAt = 0, gest = null; const pts = new Map(); let pinch = 0, panStart = null, cancelLp = null;
  svg.addEventListener('pointerdown', ev => { const gn = ev.target.closest && ev.target.closest('.mn'); if (gest && gest.timer) clearTimeout(gest.timer); gest = null;
    if (gn && pts.size === 0) { const id = gn.getAttribute('data-id'); gest = { id, lp: false, timer: setTimeout(() => { if (!gest || moved) return; gest.lp = true; handledAt = Date.now(); const n = getN(id); n && toggleSel(n); }, 400) }; cancelLp = () => { if (gest && gest.timer) clearTimeout(gest.timer); }; }
    svg.setPointerCapture(ev.pointerId); pts.set(ev.pointerId, { x: ev.clientX, y: ev.clientY }); moved = false; panStart = { x: ev.clientX - view.x, y: ev.clientY - view.y, sx: ev.clientX, sy: ev.clientY }; if (pts.size === 2) { const [a, b] = [...pts.values()]; pinch = Math.hypot(a.x - b.x, a.y - b.y); } });
  svg.addEventListener('pointermove', ev => {
    if (!pts.has(ev.pointerId)) return; pts.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    if (moved && cancelLp) cancelLp();
    if (pts.size === 2) { const [a, b] = [...pts.values()], d = Math.hypot(a.x - b.x, a.y - b.y), r = svg.getBoundingClientRect(); zoomBy(d / pinch, (a.x + b.x) / 2 - r.left, (a.y + b.y) / 2 - r.top); pinch = d; moved = true; }
    else if (panStart) { if (Math.hypot(ev.clientX - panStart.sx, ev.clientY - panStart.sy) > 5) moved = true; if (moved) { view.x = ev.clientX - panStart.x; view.y = ev.clientY - panStart.y; applyView(); } }
  });
  const end = ev => { if (gest && pts.size === 1) { clearTimeout(gest.timer); const gg = gest; gest = null; if (ev.type === 'pointerup' && !gg.lp && !moved) { handledAt = Date.now(); const n = getN(gg.id); n && onNode(n, ev); } } pts.delete(ev.pointerId); if (!pts.size) { panStart = null; setTimeout(() => moved = false, 0); } else { const [p] = [...pts.values()]; panStart = { x: p.x - view.x, y: p.y - view.y, sx: p.x, sy: p.y }; } };
  svg.addEventListener('pointerup', end); svg.addEventListener('pointercancel', end);
  svg.addEventListener('wheel', ev => { ev.preventDefault(); const r = svg.getBoundingClientRect(); zoomBy(ev.deltaY < 0 ? 1.12 : 1 / 1.12, ev.clientX - r.left, ev.clientY - r.top); }, { passive: false });
  svg.addEventListener('click', () => { if (!moved && Date.now() - handledAt > 500) { selected = null; selSet.clear(); hl = new Set(); target = null; info.hidden = true; acts.hidden = true; draw(); } });

  function toggleSel(n) {
    if (n.more || n.id === 'ALL') return;
    if (selSet.has(n.id)) selSet.delete(n.id); else selSet.add(n.id);
    if (selSet.size) { selected = null; info.hidden = true; } else selected = n.id;
    draw(); renderActs(selSet.size ? null : n); if (navigator.vibrate) try { navigator.vibrate(15); } catch {}
  }
  function onNode(n, ev) {
    if (n.more) { n.parentNode.showAll = true; relayout(); return; }
    if (ev && (ev.ctrlKey || ev.metaKey || ev.shiftKey)) { toggleSel(n); return; }
    if (selSet.size && !n.isDir) { toggleSel(n); return; } // extending a selection
    selSet.clear();
    select(n); if (n.isDir && n.id !== 'ALL') toggle(n); else if (!n.isDir) { const sib = (n.parent && nodes.get(n.parent)?.kids || []).filter(k => !k.isDir).map(k => k.entry); openViewer(sib, sib.indexOf(n.entry)); }
  }

  // ---------- top actions bar for the selected node ----------
  function selNode() { return selected && nodes.get(selected); }
  function renderActs(n) {
    const multi = selSet.size > 0;
    const mns = multi ? [...selSet].map(id => nodes.get(id)).filter(x => x && x.entry && !x.more && x.id !== 'ALL') : [];
    if (!multi && (!n || n.more || n.id === 'ALL')) { acts.hidden = true; return; }
    const es = multi ? mns.map(x => x.entry) : [n.entry];
    if (!es.length) { acts.hidden = true; return; }
    const one = es.length === 1, e = es[0], n1 = multi ? mns[0] : n, isRoot = one && !!n1 && n1.kind === 'root', oneDir = one && e.isDir, cb = OPS.clipboard;
    const canPaste = oneDir && cb.items.length > 0;
    const fs1 = getFS(e.root);
    const arch2 = one && !e.isDir && /\.(zip|7z|rar|tar|tar\.gz|tgz|tar\.bz2|tbz2|tar\.xz|txz|gz|bz2|xz|jar|war|ear|xpi|part0*1\.rar|7z\.001|z01)$/i.test(e.name);
    const b = (ic, label, fn, dis, cls = '') => h('button', { class: 'act-b ' + cls, disabled: !!dis, title: label, 'aria-label': label, onclick: async ev => { ev.stopPropagation(); try { await fn(); } catch (err) { toast(err.message || String(err), 'err'); } } }, h('span', { html: icon(ic, 18) }), h('span', { class: 'al' }, label));
    const sel = h('span', { class: 'act-name', title: multi ? '' : e.path }, h('span', { html: icon(multi ? 'select' : (e.isDir ? (isRoot ? 'hdd' : 'folder') : (e.kind || 'other')), 16) }), h('span', { class: multi ? 'act-count' : 'act-t' }, multi ? es.length + ' selected' : e.name));
    const cbTag = cb.items.length ? h('span', { class: 'act-clip' }, (cb.mode === 'cut' ? 'CUT ' : 'COPY ') + cb.items.length) : null;
    const doSel = (mode) => { OPS.setClipboard(mode, es); toast((mode === 'cut' ? 'Cut ' : 'Copied ') + es.length + (es.length > 1 ? ' items' : ' item') + (mode === 'cut' ? '. Open a folder and Paste.' : '.'), mode === 'cut' ? 'info' : 'ok'); };
    acts.replaceChildren(...[sel,
      one && e.kind === 'apk' && fs1.openWith ? b('apk', 'Install', () => fs1.openWith(e), false, 'primary') : null,
      one && !e.isDir && e.kind !== 'apk' && fs1.openWith ? b('share', 'Open with', () => fs1.openWith(e)) : null,
      b('cut', 'Cut', () => doSel('cut'), isRoot),
      b('copy', 'Copy', () => doSel('copy'), isRoot),
      b('paste', 'Paste', () => OPS.pasteInto(e.root, e.path), !canPaste, canPaste ? 'primary' : ''),
      b('edit', 'Rename', () => OPS.renameEntry(e), !one || isRoot),
      b('plus', 'New folder', () => OPS.createFolder(e.root, e.path), !oneDir),
      b('zip', es.length > 1 ? 'Zip ' + es.length : 'Zip', async () => { const A = await import('./archive.js'); A.createDialog(es, e.root, e.isDir ? e.path : e.path.slice(0, e.path.lastIndexOf('/')) || '/'); }),
      arch2 ? b('archive', 'Open arch', async () => { const A = await import('./archive.js'); A.openArchive(e); }) : null,
      arch2 ? b('download', 'Extract', async () => { const A = await import('./archive.js'); A.extractFlow(e, 'here'); }) : null,
      b('share', 'Share', () => OPS.shareEntries(es), es.some(x => x.isDir)),
      b('trash', 'Delete', () => OPS.deleteEntries(es), isRoot, 'danger'),
      b('info', 'Details', () => OPS.showProperties(es)),
      oneDir ? b('folder', 'Open', () => onOpenFolder(e)) : null,
      multi ? b('x', 'Clear', () => { selSet.clear(); acts.hidden = true; draw(); }) : null, cbTag].filter(Boolean));
    acts.hidden = false;
  }
  on('clipboard', () => { const n = selNode(); if (n) renderActs(n); });
  function select(n) {
    selSet.clear();
    selected = n.id; hl = new Set(); target = null; draw(); if (n.more || n.id === 'ALL') { info.hidden = true; acts.hidden = true; return; }
    renderActs(n);
    info.hidden = false; info.replaceChildren(h('div', { class: 'mi-t' }, h('span', { html: icon(n.kind === 'root' ? 'hdd' : n.kind, 16) }), n.name),
      h('div', { class: 'muted small' }, n.path === '/' ? getFS(n.root)?.name : n.path), h('div', { class: 'muted small' }, [n.counts ? `${n.counts.folders} folders, ${n.counts.files} files` : '', n.size != null ? fmtSize(n.size) + (n.sizePartial ? '+' : '') : ''].filter(Boolean).join(' \u00B7 ')),
      n.isDir ? h('div', { class: 'row-btns' }, h('button', { class: 'btn sm primary', onclick: () => onOpenFolder(n.entry) }, 'Open in window'), n.expanded && n.kids && n.kids.some(k => k.isDir) && h('button', { class: 'btn sm', onclick: async () => { for (const k of n.kids.filter(k => k.isDir).slice(0, 30)) { k.expanded = true; await loadKids(k); } relayout(); fit(); } }, 'Expand subfolders')) : null);
  }

  // ---------- minimap ----------
  function drawMini() {
    const c = mini.getContext('2d'), W = mini.width, H = mini.height; c.clearRect(0, 0, W, H); if (!order.length) return;
    const b = bounds(), bw = b.x1 - b.x0 || 1, bh = b.y1 - b.y0 || 1, s = Math.min((W - 12) / bw, (H - 12) / bh), ox = (W - bw * s) / 2 - b.x0 * s, oy = (H - bh * s) / 2 - b.y0 * s; mini._m = { s, ox, oy };
    c.strokeStyle = 'rgba(150,170,255,.35)'; c.lineWidth = 1;
    for (const v of order) for (const k of v.kids) { c.beginPath(); c.moveTo(v.cx * s + ox, v.cy * s + oy); c.lineTo(k.cx * s + ox, k.cy * s + oy); c.stroke(); }
    for (const v of order) { c.fillStyle = hl.has(v.n.id) || selected === v.n.id ? '#fff' : (KIND_COLOR[v.n.kind] || '#5688FF'); c.fillRect(v.cx * s + ox - 2, v.cy * s + oy - 1.5, 4, 3); }
    const r = svg.getBoundingClientRect(); const vx = (-view.x / view.k) * s + ox, vy = (-view.y / view.k) * s + oy, vw = (r.width / view.k) * s, vh = (r.height / view.k) * s;
    c.strokeStyle = getComputedStyle(document.documentElement).getPropertyValue('--accent') || '#5688FF'; c.lineWidth = 1.5; c.strokeRect(vx, vy, vw, vh);
  }
  const miniGo = ev => { if (!mini._m) return; const r = mini.getBoundingClientRect(), { s, ox, oy } = mini._m, x = ((ev.clientX - r.left) * mini.width / r.width - ox) / s, y = ((ev.clientY - r.top) * mini.height / r.height - oy) / s, sr = svg.getBoundingClientRect(); view.x = sr.width / 2 - x * view.k; view.y = sr.height / 2 - y * view.k; applyView(); };
  mini.addEventListener('pointerdown', ev => { mini.setPointerCapture(ev.pointerId); miniGo(ev); mini.onpointermove = miniGo; }); mini.addEventListener('pointerup', () => mini.onpointermove = null);

  // ---------- search ----------
  let st; searchIn.addEventListener('input', () => { clearTimeout(st); st = setTimeout(runSearch, 200); });
  searchIn.addEventListener('keydown', ev => { if (ev.key === 'Enter') { const b = results.querySelector('button'); b && b.click(); } });
  async function runSearch() {
    const q = searchIn.value.trim().toLowerCase(); if (q.length < 2) { results.hidden = true; return; }
    results.hidden = false; results.replaceChildren(h('div', { class: 'muted pad' }, 'Searching...')); const ix = await buildIndex();
    const m = ix.items.filter(e => e.isDir && e.name.toLowerCase().includes(q)).slice(0, 25);
    results.replaceChildren(...(m.length ? m.map(e => h('button', { class: 'pick-item', onclick: () => { results.hidden = true; locate(e); } }, h('span', { html: icon('folder', 16) }), h('span', { class: 'rn' }, e.name), h('span', { class: 'muted small' }, getFS(e.root)?.name + e.path.replace(/^.*?(\/.*)$/, '$1').slice(0, 40)))) : [h('div', { class: 'muted pad' }, 'No folder found')]));
  }
  async function locate(e) { // expand every ancestor and highlight the path
    const fs = getFS(e.root); const root = nodes.get(nid(e.root, '/')); if (!root) return; const chain = [root]; root.expanded = true; await loadKids(root);
    let cur = root; const tr = await fs.trail(e.path);
    for (const c of tr.slice(1)) { const nx = (cur.kids || []).find(k => k.path === c.path); if (!nx) break; chain.push(nx); if (nx.path !== e.path) { nx.expanded = true; await loadKids(nx); } cur = nx; }
    const tid = chain[chain.length - 1].id, ids = new Set(chain.map(c => c.id)); ids.add('ALL');
    relayout(); select(chain[chain.length - 1]); hl = ids; target = tid; selected = tid; draw(); setTimeout(() => centerOn(tid, 1), 80);
  }

  // ---------- lifecycle ----------
  if (window.innerWidth <= 900) document.body.classList.add('mm-full');
  syncRoots(); layout(); draw();
  const known = new Set(roots.map(r => r.id));
  const off = [on('roots', async () => {
    relayout();
    // a newly attached USB / SD card becomes a new branch (appended last = lower side) and opens in the same mind-map style
    for (const fs of roots) if (!known.has(fs.id)) { known.add(fs.id); if (fs.kind === 'usb' || fs.kind === 'sd' || fs.removable) {
      const n = nodes.get(nid(fs.id, '/')); if (n) { n.expanded = true; await loadKids(n); relayout(); select(n); setTimeout(() => centerOn(n.id, 1), 120); } } }
    for (const id of [...known]) if (!roots.some(r => r.id === id)) known.delete(id);
  }), on('changed', async ev => { // refresh loaded branches after file operations
    for (const n of nodes.values()) if (n.isDir && n.kids && n.root && (ev.detail.roots || []).includes(n.root)) { n.kids = null; n.sizeDone = false; if (n.expanded) await loadKids(n); }
    relayout(); const sn = selNode(); if (sn && nodes.has(sn.id)) renderActs(sn); else { acts.hidden = true; } }), on('settings', e => { if (e.detail.key === 'mmFiles') relayout(); })];
  const ro = new ResizeObserver(() => drawMini()); ro.observe(svg);
  requestAnimationFrame(() => { fit(); });
  return { fit, relayout, locate, destroy: () => { document.body.classList.remove('mm-full'); off.forEach(f => f()); ro.disconnect(); }, nodeCount: () => order.length, expandAllFirstLevel: async () => { for (const k of ALL.kids) { k.expanded = true; await loadKids(k); } relayout(); fit(); }, _nodes: nodes, _toggle: toggle };
}
