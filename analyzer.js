// Storage analyzer: treemap, pie, bar charts; largest files, duplicates, empty folders, old files, large videos.
import { h, icon, fmtSize, fmtDate, KIND_COLOR, toast } from './util.js';
import { buildIndex, getFS, roots, TRASH_DIR } from './storage-manager.js';
import { thumbBox, openViewer } from './media-preview.js';
import { parentPath } from './fs.js';

const NS = 'http://www.w3.org/2000/svg';
const sv = (t, a = {}, txt) => { const e = document.createElementNS(NS, t); for (const [k, v] of Object.entries(a)) e.setAttribute(k, v); if (txt != null) e.textContent = txt; return e; };
const CATS = ['image', 'video', 'audio', 'doc', 'pdf', 'archive', 'apk', 'other'];
const CAT_NAMES = { image: 'Images', video: 'Videos', audio: 'Audio', doc: 'Documents', pdf: 'PDF', archive: 'Archives', apk: 'Apps (APK)', other: 'Other' };

export function analyze(items, scope) {
  const files = items.filter(e => !e.isDir && (scope === 'all' || e.root === scope)), dirs = items.filter(e => e.isDir && (scope === 'all' || e.root === scope));
  const cat = {}; CATS.forEach(c => cat[c] = { size: 0, count: 0 }); files.forEach(f => { const c = CATS.includes(f.kind) ? f.kind : 'other'; cat[c].size += f.size; cat[c].count++; });
  const folderSize = new Map(), folderFiles = new Map(); const hasChild = new Set();
  for (const f of files) { let p = parentPath(f.path); const key = r => f.root + '::' + r; while (true) { const k = key(p); folderSize.set(k, (folderSize.get(k) || 0) + f.size); folderFiles.set(k, (folderFiles.get(k) || 0) + 1); if (p === '/') break; p = parentPath(p); } }
  for (const e of [...files, ...dirs]) hasChild.add(e.root + '::' + parentPath(e.path));
  const folders = dirs.map(d => ({ ...d, total: folderSize.get(d.root + '::' + d.path) || 0, count: folderFiles.get(d.root + '::' + d.path) || 0 }));
  const dupMap = new Map(); for (const f of files) if (f.size > 0) { const k = f.name + '|' + f.size; (dupMap.get(k) || dupMap.set(k, []).get(k)).push(f); }
  const dups = [...dupMap.values()].filter(g => g.length > 1).sort((a, b) => b[0].size * b.length - a[0].size * a.length);
  const now = Date.now();
  return { files, folders, cat, total: files.reduce((a, f) => a + f.size, 0), largest: [...files].sort((a, b) => b.size - a.size).slice(0, 25),
    ranking: [...folders].sort((a, b) => b.total - a.total).slice(0, 15), dups, empty: dirs.filter(d => !hasChild.has(d.root + '::' + d.path)), old: files.filter(f => now - f.mtime > 365 * 864e5).sort((a, b) => b.size - a.size).slice(0, 60),
    bigVideos: files.filter(f => f.kind === 'video' && f.size > 100e6).sort((a, b) => b.size - a.size).slice(0, 40), topFolders: folders.filter(f => f.path.split('/').filter(Boolean).length === 1).sort((a, b) => b.total - a.total) };
}

function squarify(data, x, y, w, hh) { // data: [{value}] sorted desc; slice-and-dice with aspect balancing
  const out = []; let rest = data.slice(), total = rest.reduce((a, d) => a + d.value, 0);
  while (rest.length) {
    const horizontal = w >= hh, side = horizontal ? hh : w; let row = [], rowSum = 0, best = Infinity;
    for (let i = 0; i < rest.length; i++) {
      const t = [...row, rest[i]], s = rowSum + rest[i].value, len = s / total * (horizontal ? w : hh) , worst = Math.max(...t.map(d => { const th = d.value / s * side; return Math.max(len / th, th / len); }));
      if (worst <= best || !row.length) { row = t; rowSum = s; best = worst; } else break;
    }
    const len = rowSum / total * (horizontal ? w : hh); let off = 0;
    for (const d of row) { const th = d.value / rowSum * side; out.push({ ...d, x: horizontal ? x : x + off, y: horizontal ? y + off : y, w: horizontal ? len : th, h: horizontal ? th : len }); off += th; }
    rest = rest.slice(row.length); total -= rowSum; if (horizontal) { x += len; w -= len; } else { y += len; hh -= len; }
  }
  return out;
}

export function renderAnalyzer(host, { reveal, openFolder }) {
  host.replaceChildren(); let scope = 'all', chart = 'treemap', data, ix; const status = h('div', { class: 'muted small' }, 'Scanning storage...');
  const head = h('div', { class: 'an-head' }), chartBox = h('div', { class: 'chart glass' }), panel = h('div', { class: 'an-panel glass' }), lists = h('div', { class: 'an-lists' });
  host.append(h('div', { class: 'analyzer' }, head, status, chartBox, panel, lists));
  function showList(title, entries, folder) {
    panel.replaceChildren(h('div', { class: 'ph' }, h('b', {}, title), folder && h('button', { class: 'btn sm', onclick: () => openFolder(folder) }, 'Open folder'), h('span', { class: 'muted small' }, `${entries.length.toLocaleString()} item(s)`)),
      ...entries.slice(0, 80).map(e => h('div', { class: 'an-row', role: 'button', tabindex: 0, onclick: () => e.isDir ? openFolder(e) : reveal(e) }, e.isDir ? h('div', { class: 'thumb sm k-folder' }, h('span', { class: 'ticon', html: icon('folder', 18) })) : thumbBox(e, 64, { play: false }), h('div', { class: 'ar-n' }, h('div', { class: 'nm' }, e.name), h('div', { class: 'muted small' }, (getFS(e.root)?.name || '') + e.path.slice(0, e.path.length - e.name.length))), h('div', { class: 'ar-s' }, e.isDir ? fmtSize(e.total ?? 0) : fmtSize(e.size)))));
    panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
  function draw() {
    const W = Math.max(300, chartBox.clientWidth - 20), H = 320; chartBox.replaceChildren(); const s = sv('svg', { viewBox: `0 0 ${W} ${H}`, width: '100%', height: H, role: 'img', 'aria-label': chart + ' chart' }); chartBox.append(s);
    if (!data.total) return chartBox.append(h('div', { class: 'empty' }, 'No files to analyze.'));
    const tip = h('div', { class: 'tip glass', hidden: true }); chartBox.append(tip); const tipOn = (ev, t) => { tip.hidden = false; tip.textContent = t; const r = chartBox.getBoundingClientRect(); tip.style.left = Math.min(r.width - 150, ev.clientX - r.left + 10) + 'px'; tip.style.top = ev.clientY - r.top + 10 + 'px'; };
    if (chart === 'treemap') {
      const tops = data.topFolders.filter(f => f.total > 0); const filesTop = data.files.filter(f => parentPath(f.path) === '/'); const rootFiles = filesTop.reduce((a, f) => a + f.size, 0);
      const arr = tops.map(f => ({ value: f.total, label: f.name, sub: fmtSize(f.total), color: undefined, f })); if (rootFiles > 0) arr.push({ value: rootFiles, label: '(files in root)', sub: fmtSize(rootFiles), root: true });
      arr.sort((a, b) => b.value - a.value).slice(0, 40); const rects = squarify(arr.slice(0, 40), 0, 0, W, H);
      rects.forEach((r, i) => { const g = sv('g', { class: 'tm', tabindex: 0, role: 'button' }); const hue = (i * 47) % 360; g.append(sv('rect', { x: r.x + 1, y: r.y + 1, width: Math.max(0, r.w - 2), height: Math.max(0, r.h - 2), rx: 6, fill: `hsl(${hue},55%,38%)` }));
        if (r.w > 60 && r.h > 34) { g.append(sv('text', { x: r.x + 8, y: r.y + 20, class: 'tm-t' }, r.label.slice(0, Math.floor(r.w / 8)))); g.append(sv('text', { x: r.x + 8, y: r.y + 36, class: 'tm-s' }, r.sub)); }
        g.addEventListener('click', () => r.f ? showList(r.label, data.files.filter(f => f.root === r.f.root && f.path.startsWith(r.f.path + '/')).sort((a, b) => b.size - a.size), r.f) : showList('Files in root', filesTop.sort((a, b) => b.size - a.size)));
        g.addEventListener('pointermove', ev => tipOn(ev, `${r.label}: ${r.sub}`)); g.addEventListener('pointerleave', () => tip.hidden = true); s.append(g); });
    } else if (chart === 'pie') {
      const cx = Math.min(W / 2 - 100, 150) + 20, cy = H / 2, R = 125; let a = -Math.PI / 2; const cats = CATS.filter(c => data.cat[c].size > 0);
      cats.forEach((c, i) => { const frac = data.cat[c].size / data.total, a2 = a + frac * Math.PI * 2, large = frac > .5 ? 1 : 0; const p = frac > .9999 ? `M${cx - R} ${cy}a${R} ${R} 0 1 0 ${2 * R} 0a${R} ${R} 0 1 0 ${-2 * R} 0` : `M${cx} ${cy}L${cx + R * Math.cos(a)} ${cy + R * Math.sin(a)}A${R} ${R} 0 ${large} 1 ${cx + R * Math.cos(a2)} ${cy + R * Math.sin(a2)}Z`;
        const seg = sv('path', { d: p, fill: KIND_COLOR[c] || '#9AA5B5', class: 'seg', tabindex: 0, role: 'button', 'aria-label': CAT_NAMES[c] }); seg.addEventListener('click', () => showList(CAT_NAMES[c], data.files.filter(f => (CATS.includes(f.kind) ? f.kind : 'other') === c).sort((x, y) => y.size - x.size)));
        seg.addEventListener('pointermove', ev => tipOn(ev, `${CAT_NAMES[c]}: ${fmtSize(data.cat[c].size)} (${Math.round(frac * 100)}%)`)); seg.addEventListener('pointerleave', () => tip.hidden = true); s.append(seg); a = a2; });
      s.append(sv('circle', { cx, cy, r: 62, fill: 'var(--panel)' }), sv('text', { x: cx, y: cy - 2, 'text-anchor': 'middle', class: 'pie-n' }, fmtSize(data.total)), sv('text', { x: cx, y: cy + 16, 'text-anchor': 'middle', class: 'tm-s' }, 'analyzed'));
      cats.forEach((c, i) => { const y = 30 + i * 30, lx = cx + R + 40; if (lx + 150 > W) return; const g = sv('g', { class: 'lg' }); g.append(sv('rect', { x: lx, y: y - 11, width: 14, height: 14, rx: 4, fill: KIND_COLOR[c] }), sv('text', { x: lx + 22, y, class: 'lg-t' }, `${CAT_NAMES[c]}  ${fmtSize(data.cat[c].size)}`)); s.append(g); });
    } else {
      const rk = data.ranking.filter(f => f.total > 0).slice(0, 10), max = rk[0]?.total || 1, bh = 24, lw = Math.min(150, W * .33);
      rk.forEach((f, i) => { const y = 14 + i * 30, w = Math.max(3, (W - lw - 90) * f.total / max); const g = sv('g', { class: 'bar-g', tabindex: 0, role: 'button' }); g.append(sv('text', { x: lw - 8, y: y + 17, 'text-anchor': 'end', class: 'lg-t' }, f.name.slice(0, 20)), sv('rect', { x: lw, y, width: w, height: bh, rx: 6, fill: 'var(--accent)' }), sv('text', { x: lw + w + 8, y: y + 17, class: 'tm-s' }, fmtSize(f.total)));
        g.addEventListener('click', () => showList(f.name, data.files.filter(x => x.root === f.root && x.path.startsWith(f.path + '/')).sort((a, b) => b.size - a.size), f)); s.append(g); });
    }
  }
  function drawLists() {
    lists.replaceChildren(); const sec = (title, n, entries, sub) => h('button', { class: 'lcard glass', onclick: () => showList(title, entries) }, h('div', { class: 'lc-n' }, title), h('div', { class: 'lc-v' }, n), h('div', { class: 'muted small' }, sub));
    const dupWaste = data.dups.reduce((a, g) => a + g[0].size * (g.length - 1), 0);
    lists.append(sec('Largest files', fmtSize(data.largest[0]?.size || 0), data.largest, 'top 25 by size'), sec('Folder size ranking', data.ranking.length + ' folders', data.ranking.map(f => ({ ...f, size: f.total })), 'click to open one'),
      sec('Duplicate files', data.dups.length + ' sets', data.dups.flat(), `same name and size \u00B7 ${fmtSize(dupWaste)} reclaimable`), sec('Empty folders', String(data.empty.length), data.empty, 'safe to review'),
      sec('Old files', String(data.old.length), data.old, 'not modified in a year'), sec('Large videos', String(data.bigVideos.length), data.bigVideos, 'over 100 MB'));
  }
  function build() {
    const fresh = analyze(ix.items, scope); data = fresh; status.textContent = `${data.files.length.toLocaleString()} files analyzed \u00B7 ${fmtSize(data.total)}` + (ix.truncated ? ' (index limit reached)' : '');
    head.replaceChildren(h('select', { class: 'input sm', 'aria-label': 'Storage scope', onchange: e => { scope = e.target.value; build(); } }, h('option', { value: 'all', selected: scope === 'all' }, 'All storage'), ...roots.map(r => h('option', { value: r.id, selected: scope === r.id }, r.name))),
      h('div', { class: 'seg-btns' }, ...[['treemap', 'Treemap'], ['pie', 'Pie'], ['bar', 'Bars']].map(([k, n]) => h('button', { class: 'chip' + (chart === k ? ' on' : ''), onclick: () => { chart = k; build(); } }, n))));
    draw(); drawLists();
  }
  buildIndex(n => status.textContent = `Scanning storage... ${n.toLocaleString()}`).then(r => { ix = r; build(); }).catch(e => status.textContent = 'Could not analyze: ' + e.message);
}
