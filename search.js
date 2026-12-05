// Global search across all storage sources: filename, extension, file type, folder name, date, size.
import { h, icon, fmtSize, fmtDate, $, kindOf } from './util.js';
import { buildIndex, getFS, roots } from './storage-manager.js';
import { thumbBox, openViewer } from './media-preview.js';

const DATES = [['any', 'Any time', 0], ['day', 'Last 24 hours', 864e5], ['week', 'Last 7 days', 7 * 864e5], ['month', 'Last 30 days', 30 * 864e5], ['year', 'Last year', 365 * 864e5]];
const SIZES = [['any', 'Any size', 0, 1e18], ['s', 'Under 1 MB', 0, 1e6], ['m', '1 - 50 MB', 1e6, 5e7], ['l', '50 - 500 MB', 5e7, 5e8], ['xl', 'Over 500 MB', 5e8, 1e18]];
const TYPES = [['all', 'All types'], ['folder', 'Folders'], ['image', 'Images'], ['video', 'Videos'], ['audio', 'Audio'], ['doc', 'Documents'], ['pdf', 'PDF'], ['archive', 'Archives'], ['apk', 'APK']];

export function searchMatch(items, { q, type, date, size }) {
  const query = q.trim().toLowerCase(), now = Date.now(), d = DATES.find(x => x[0] === date)[2], sz = SIZES.find(x => x[0] === size);
  const ext = query.replace(/^(ext:|\.)/, ''); const out = [];
  for (const e of items) {
    if (type !== 'all' && e.kind !== type) continue; if (d && now - e.mtime > d) continue; if (!e.isDir && size !== 'any' && (e.size < sz[2] || e.size >= sz[3])) continue; if (e.isDir && size !== 'any') continue;
    let score = 0;
    if (query) {
      const n = e.name.toLowerCase(); if (n.startsWith(query)) score = 4; else if (n.includes(query)) score = 3; else if (!e.isDir && e.ext === ext) score = 2;
      else { const dir = e.path.toLowerCase().slice(0, e.path.length - e.name.length); if (dir.includes('/' + query) || dir.includes(query)) score = 1; }
      if (!score) continue;
    }
    out.push([score, e]);
  }
  return out.sort((a, b) => b[0] - a[0] || a[1].name.localeCompare(b[1].name)).map(x => x[1]);
}

export function renderSearch(host, { reveal, initial = '' }) {
  host.replaceChildren(); const st = { q: initial, type: 'all', date: 'any', size: 'any', shown: 120 };
  const qin = h('input', { class: 'input big', placeholder: 'Search files, folders, extensions (jpg, ext:pdf)...', value: st.q, 'aria-label': 'Search everything' }), status = h('div', { class: 'muted small' }), grid = h('div', { class: 'sr-grid' }), more = h('div');
  const sel = (key, opts) => h('select', { class: 'input sm', 'aria-label': key, onchange: e => { st[key] = e.target.value; run(); } }, opts.map(o => h('option', { value: o[0], selected: st[key] === o[0] }, o[1])));
  const box = h('div', { class: 'search-view' }, h('div', { class: 'sr-bar' }, h('span', { html: icon('search', 18) }), qin), h('div', { class: 'sr-filters' }, sel('type', TYPES), sel('date', DATES), sel('size', SIZES)), status, grid, more);
  host.append(box); let t; qin.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => { st.q = qin.value; st.shown = 120; run(); }, 200); }); setTimeout(() => qin.focus(), 50);
  async function run() {
    status.textContent = 'Indexing storage...'; const ix = await buildIndex(n => status.textContent = `Indexing storage... ${n.toLocaleString()} items`);
    const res = searchMatch(ix.items, st); status.textContent = `${res.length.toLocaleString()} result${res.length === 1 ? '' : 's'} in ${roots.length} storage source${roots.length === 1 ? '' : 's'}` + (ix.truncated ? ' (index limit reached)' : '');
    grid.replaceChildren(); more.replaceChildren(); const media = res.filter(e => !e.isDir);
    res.slice(0, st.shown).forEach(e => grid.append(h('div', { class: 'sr-item glass k-' + e.kind, role: 'button', tabindex: 0, title: 'Open location', onclick: () => reveal(e) },
      e.isDir ? h('div', { class: 'thumb k-folder' }, h('span', { class: 'ticon', html: icon('folder', 34) })) : thumbBox(e, 200),
      h('div', { class: 'cap' }, h('div', { class: 'nm', title: e.name }, e.name), h('div', { class: 'm1', title: e.path }, (getFS(e.root)?.name || '') + e.path.slice(0, e.path.length - e.name.length)), h('div', { class: 'm2' }, e.isDir ? 'Folder' : `${fmtSize(e.size)} \u00B7 ${fmtDate(e.mtime)}`)),
      !e.isDir && (e.kind === 'image' || e.kind === 'video') && h('button', { class: 'ib sm prev', title: 'Preview', 'aria-label': 'Preview', html: icon('zoomin', 14), onclick: ev => { ev.stopPropagation(); openViewer(media, media.indexOf(e)); } }))));
    if (res.length > st.shown) more.append(h('button', { class: 'btn', onclick: () => { st.shown += 200; run(); } }, `Show more (${res.length - st.shown} left)`));
  }
  run();
}
