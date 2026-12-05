// Dashboard: storage cards with usage bars, collections, recent files.
import { h, icon, fmtSize, fmtDate, toast, KIND_COLOR } from './util.js';
import { settings, on } from './state.js';
import { roots, rootStats, COLLECTIONS, collectionItems, buildIndex, getFS } from './storage-manager.js';
import { thumbBox, openViewer } from './media-preview.js';
import { nativePlugin } from './fs.js';
import { demoPlug, demoUnplug } from './usb-manager.js';
import { usbConnected } from './usb-manager.js';

export function renderDashboard(host, { openRoot, openCollection, reveal, grant }) {
  host.replaceChildren(); const wrap = h('div', { class: 'dash' }); host.append(wrap);
  const demo = settings.mode === 'demo', native = !!nativePlugin();
  wrap.append(h('div', { class: 'dash-head' }, h('div', {}, h('h2', {}, 'Storage'), h('div', { class: 'muted' }, demo ? 'Demo mode: sample files stored in memory. Switch to real storage in Settings.' : native ? 'Showing real Android storage.' : 'Showing folders you opened in this browser.')),
    demo && h('div', { class: 'row-btns' },
      h('button', { class: 'btn sm', onclick: () => usbConnected() ? demoUnplug('usb') : demoPlug('usb') }, h('span', { html: icon('usb', 14) }), usbConnected() ? 'Unplug USB (demo)' : 'Plug in USB (demo)'),
      h('button', { class: 'btn sm', onclick: () => getFS('sd') ? demoUnplug('sd') : demoPlug('sd') }, h('span', { html: icon('sd', 14) }), getFS('sd') ? 'Remove SD (demo)' : 'Insert SD (demo)'))));
  const cards = h('div', { class: 'storage-grid' }); wrap.append(cards);
  const known = new Set();
  for (const fs of roots) {
    const bar = h('div', { class: 'bar' }, h('i')), stat = h('div', { class: 'sc-stats muted' }, 'Reading storage...');
    const card = h('div', { class: 'scard glass', role: 'button', tabindex: 0, onclick: () => openRoot(fs.id), onkeydown: e => e.key === 'Enter' && openRoot(fs.id) },
      h('div', { class: 'sc-top' }, h('span', { class: 'sc-ic ' + fs.kind, html: icon(fs.kind === 'usb' ? 'usb' : fs.kind === 'sd' ? 'sd' : fs.kind === 'network' ? 'network' : fs.kind === 'folder' ? 'folder' : 'hdd', 22) }), h('div', {}, h('div', { class: 'sc-n' }, fs.name), h('div', { class: 'muted small' }, fs.kind === 'usb' ? 'USB OTG' : fs.kind === 'sd' ? 'Removable' : fs.kind === 'network' ? 'Network' : fs.kind === 'folder' ? 'Browser folder' : 'Device'))), bar, stat);
    cards.append(card);
    rootStats(fs).then(s => {
      if (s.error) { stat.textContent = s.error; card.classList.add('err'); return; }
      const pct = s.total ? Math.round(s.used / s.total * 100) : null; bar.firstChild.style.width = (pct ?? 100) + '%'; if (pct > 90) bar.classList.add('warn');
      stat.replaceChildren(h('div', { class: 'sc-line' }, h('b', {}, fmtSize(s.used)), s.total ? ` of ${fmtSize(s.total)} used (${pct}%)` : ' used (folder total)'), h('div', {}, s.free != null ? `Free: ${fmtSize(s.free)}  \u00B7  ` : '', `${s.files.toLocaleString()} files \u00B7 ${s.folders.toLocaleString()} folders`));
    });
  }
  if (native) {
    const nonGranted = roots.filter(r => r.granted === false);
    for (const r of nonGranted) cards.append(h('div', { class: 'scard glass dashed' }, h('div', { class: 'sc-n' }, r.name + ' needs access'), h('div', { class: 'muted small' }, 'Android requires you to grant access before this storage can be browsed.'), h('button', { class: 'btn sm primary', onclick: () => grant(r) }, 'Grant access')));
  }
  if (!demo && !native && !roots.some(r => r.kind === 'network')) cards.append(h('div', { class: 'scard glass dashed' }, h('div', { class: 'sc-top' }, h('span', { class: 'sc-ic network', html: icon('network', 22) }), h('div', {}, h('div', { class: 'sc-n' }, 'Network Storage'), h('div', { class: 'muted small' }, 'Not connected'))), h('div', { class: 'muted small' }, 'SMB / WebDAV shares need a network plugin that is not part of this version. Demo mode shows how it will look.')));
  if (!roots.length) cards.append(h('div', { class: 'empty' }, h('span', { html: icon('hdd', 44) }), 'No storage connected yet.', h('button', { class: 'btn primary', onclick: () => grant(null) }, native ? 'Grant storage access' : 'Open a folder')));
  // collections
  wrap.append(h('h3', { class: 'sec' }, 'Quick access'));
  const cg = h('div', { class: 'col-grid' }); wrap.append(cg);
  for (const c of COLLECTIONS) { if (c.id === 'network' && !roots.some(r => r.kind === 'network')) continue;
    const cnt = h('div', { class: 'muted small' }, '...');
    cg.append(h('button', { class: 'ccard glass', onclick: () => c.id === 'network' ? (roots.find(r => r.kind === 'network') ? openRoot(roots.find(r => r.kind === 'network').id) : toast('Network storage is not connected.', 'info')) : openCollection(c.id) }, h('span', { class: 'cc-ic', style: { color: c.color, background: c.color + '22' }, html: icon(c.icon, 20) }), h('div', {}, h('div', { class: 'cc-n' }, c.name), cnt)));
    if (c.id === 'network') cnt.textContent = roots.find(r => r.kind === 'network') ? 'Connected' : 'Not connected';
    else collectionItems(c.id).then(it => cnt.textContent = c.id === 'recent' ? 'Latest ' + it.length : it.length.toLocaleString() + ' items').catch(() => cnt.textContent = '');
  }
  // recent files strip
  const rec = h('div', { class: 'recent-strip' }); wrap.append(h('h3', { class: 'sec' }, 'Recent files'), rec);
  collectionItems('recent').then(items => {
    items.slice(0, 14).forEach((e, i) => rec.append(h('div', { class: 'rcard', role: 'button', tabindex: 0, onclick: () => openViewer(items.slice(0, 14), i), title: e.name }, thumbBox(e, 160), h('div', { class: 'nm' }, e.name), h('div', { class: 'muted small' }, fmtSize(e.size)))));
    if (!items.length) rec.append(h('div', { class: 'muted' }, 'No files yet.'));
  }).catch(() => {});
}
