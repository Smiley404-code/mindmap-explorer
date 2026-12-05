// Media gallery built as virtual collections over the file index (originals are never duplicated).
import { h, icon, fmtSize, toast, fmtDur } from './util.js';
import { buildIndex, mediaSections } from './storage-manager.js';
import { thumbBox, openViewer } from './media-preview.js';
import { pickFolder } from './file-browser.js';
import { transferEntries } from './file-operations.js';

let current = 'photos';
export function renderGallery(host) {
  host.replaceChildren(); const sel = new Set(); let sections = [], selMode = false, shown = 150;
  const tabs = h('div', { class: 'g-tabs' }), grid = h('div', { class: 'g-grid' }), bar = h('div', { class: 'g-bar glass', hidden: true }), sentinel = h('div', { class: 'g-sent' }), status = h('div', { class: 'muted small' });
  host.append(h('div', { class: 'gallery' }, tabs, status, grid, sentinel, bar));
  const items = () => (sections.find(s => s.id === current) || sections[0]).items;
  function paintBar() {
    bar.hidden = !sel.size; bar.replaceChildren(h('button', { class: 'ib sm', 'aria-label': 'Clear', html: icon('x', 16), onclick: () => { sel.clear(); selMode = false; paintBar(); paint(true); } }), h('b', {}, sel.size + ' selected'),
      h('button', { class: 'btn sm', onclick: () => { items().forEach(e => sel.add(e.ref)); paintBar(); paint(true); } }, 'Select all'),
      h('button', { class: 'btn sm primary', onclick: () => go('copy') }, h('span', { html: icon('copy', 14) }), 'Copy to...'), h('button', { class: 'btn sm', onclick: () => go('move') }, h('span', { html: icon('fwd', 14) }), 'Move to...'));
  }
  async function go(mode) { const d = await pickFolder(mode === 'move' ? 'Move media to...' : 'Copy media to... (internal storage, SD or USB)'); if (!d) return; const list = items().filter(e => sel.has(e.ref)); await transferEntries(list, mode, d.root, d.path); sel.clear(); selMode = false; paintBar(); paint(true); }
  function paint(keep) {
    const list = items(); if (!keep) shown = 150; grid.replaceChildren(); status.textContent = `${list.length.toLocaleString()} item${list.length === 1 ? '' : 's'}`;
    list.slice(0, shown).forEach((e, i) => {
      const c = h('div', { class: 'g-item' + (sel.has(e.ref) ? ' sel' : ''), role: 'button', tabindex: 0, 'aria-label': e.name }, thumbBox(e, 256), h('span', { class: 'chkbox', html: icon('check', 14) }), e.kind === 'video' && e.dur != null ? h('span', { class: 'g-dur' }, fmtDur(e.dur)) : null);
      let t, long = false; c.addEventListener('pointerdown', ev => { long = false; if (ev.pointerType === 'touch') t = setTimeout(() => { long = true; tog(e, c); }, 450); }); ['pointerup', 'pointerleave', 'pointercancel'].forEach(n => c.addEventListener(n, () => clearTimeout(t)));
      c.addEventListener('click', ev => { if (long) return; if (ev.target.closest('.chkbox') || sel.size) return tog(e, c); openViewer(list, i); }); grid.append(c);
    });
    if (!list.length) grid.append(h('div', { class: 'empty' }, h('span', { html: icon('gallery', 44) }), 'No media in this section.'));
  }
  function tog(e, c) { sel.has(e.ref) ? sel.delete(e.ref) : sel.add(e.ref); c.classList.toggle('sel', sel.has(e.ref)); paintBar(); }
  new IntersectionObserver(es => { if (es[0].isIntersecting && items().length > shown) { shown += 150; paint(true); } }, { root: null, rootMargin: '600px' }).observe(sentinel);
  function paintTabs() { tabs.replaceChildren(...sections.map(s => h('button', { class: 'chip' + (s.id === current ? ' on' : ''), onclick: () => { current = s.id; sel.clear(); paintBar(); paintTabs(); paint(); } }, s.name, h('span', { class: 'cnt' }, s.items.length)))); }
  status.textContent = 'Scanning media...'; buildIndex(n => status.textContent = `Scanning media... ${n.toLocaleString()}`).then(ix => { sections = mediaSections(ix.items.filter(e => !e.isDir)); paintTabs(); paint(); });
}
