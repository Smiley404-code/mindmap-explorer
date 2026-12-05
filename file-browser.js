// Multi-window workspace: panes (1 / 2 / 2x2), tabs, per-window history, grid + list views with virtual scrolling,
// selection, floating action toolbar, drag and drop between windows, folder picker.
import { h, $, $$, icon, ico, fmtSize, fmtDate, fmtDur, toast, uid, menu, modal, confirmDialog, kindOf, KIND_COLOR, extOf, promptDialog } from './util.js';
import { settings, setSetting, on, emit } from './state.js';
import { roots, getFS, collectionItems, COLLECTIONS, isHiddenName, ensurePermission, isFavorite, toggleFavorite, buildIndex, invalidateIndex, rootStats } from './storage-manager.js';
import { clipboard, setClipboard, pasteInto, createFolder, createFile, renameEntry, duplicate, deleteEntries, restoreEntries, zipEntries, extractZip, shareEntries, transferEntries, clearClipboard, undoLast, undoStack, batchRename, showProperties, folderSize, invertSelection, selectByKind, selectByExt } from './file-operations.js';
import { thumbBox, openViewer } from './media-preview.js';
import { parentPath, joinPath, nativePlugin } from './fs.js';

let dragPayload = null;
const KIND_FILTERS = [['all', 'All'], ['folder', 'Folders'], ['image', 'Images'], ['video', 'Videos'], ['audio', 'Audio'], ['doc', 'Documents'], ['pdf', 'PDF'], ['archive', 'Archives'], ['apk', 'APK']];
const SORTS = [['name', 'Name'], ['mtime', 'Date modified'], ['size', 'Size'], ['kind', 'Type']];
const GRID = { large: { w: 164, h: 214, th: 164 }, medium: { w: 108, h: 150, th: 108 } };
const LIST_H = 52;

export function createWorkspace(container) {
  const ws = { panes: [], active: 0, layout: settings.windows || 1, maxPane: null };
  const toolbarHost = h('div', { class: 'fab-bar-host' });
  const grid = h('div', { class: 'ws-grid' });
  container.replaceChildren(grid, toolbarHost);

  const newTab = loc => ({ id: uid(), loc: loc || { type: 'home' }, hist: [loc || { type: 'home' }], hi: 0, sel: new Set(), last: null, view: settings.viewMode, kind: 'all', q: '', items: [], loading: false, error: null, scroll: 0 });
  const mkPane = loc => ({ id: uid(), tabs: [newTab(loc)], at: 0, min: false });
  const defaultLoc = () => {
    if (settings.defaultRoot && settings.defaultRoot !== 'dashboard' && getFS(settings.defaultRoot)) return { type: 'dir', root: settings.defaultRoot, path: '/' };
    return { type: 'home' };
  };
  const paneCount = () => ws.layout;
  const ensurePanes = () => { while (ws.panes.length < paneCount()) ws.panes.push(mkPane(ws.panes.length === 0 ? defaultLoc() : { type: 'home' })); };
  const visiblePanes = () => ws.maxPane != null ? [ws.panes[ws.maxPane]] : ws.panes.slice(0, paneCount());
  const curTab = p => p.tabs[p.at];
  ws.activeTab = () => { const p = ws.panes[ws.active] || ws.panes[0]; return p && curTab(p); };
  ws.activePane = () => ws.panes[ws.active] || ws.panes[0];

  // ---------- loading ----------
  async function load(tab, keepScroll) {
    tab.loading = true; tab.error = null; paneRender(tab);
    try {
      let items;
      if (tab.loc.type === 'dir') {
        const fs = getFS(tab.loc.root); if (!fs) throw Object.assign(new Error('This storage is not available (disconnected or removed).'), { code: 'GONE' });
        await ensurePermission(fs); items = await fs.list(tab.loc.path);
      } else if (tab.loc.type === 'col') items = await collectionItems(tab.loc.id);
      else items = [];
      tab.raw = items.filter(e => !isHiddenName(e.name));
    } catch (e) { tab.raw = []; tab.error = e; }
    tab.loading = false; tab.sel = new Set([...tab.sel].filter(r => tab.raw.some(e => e.ref === r))); applyView(tab); if (!keepScroll) tab.scroll = 0; paneRender(tab);
  }
  function applyView(tab) {
    let it = tab.raw || []; if (tab.kind !== 'all') it = it.filter(e => e.kind === tab.kind);
    if (tab.q) { const q = tab.q.toLowerCase(); it = it.filter(e => e.name.toLowerCase().includes(q)); }
    const by = settings.sortBy, dir = settings.sortDir, cmp = (a, b) => {
      if (settings.foldersFirst && a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      let r = by === 'name' ? a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) : by === 'kind' ? (a.kind + a.ext).localeCompare(b.kind + b.ext) || a.name.localeCompare(b.name) : (a[by] - b[by]) || a.name.localeCompare(b.name);
      return r * dir;
    };
    tab.items = [...it].sort(tab.loc.type === 'col' && tab.loc.id === 'recent' && by === 'name' ? (a, b) => b.mtime - a.mtime : cmp);
  }
  ws.navigate = (tab, loc, push = true) => {
    if (push) { tab.hist = tab.hist.slice(0, tab.hi + 1); tab.hist.push(loc); tab.hi++; } tab.loc = loc; tab.sel = new Set(); tab.q = ''; tab.kind = 'all'; return load(tab);
  };
  ws.openLocation = (loc, { newTab: nt = false, pane } = {}) => {
    const p = pane != null ? ws.panes[pane] : ws.activePane(); if (!p) return;
    if (nt) { p.tabs.push(newTab(loc)); p.at = p.tabs.length - 1; return load(curTab(p)).then(() => fullRender()); }
    return ws.navigate(curTab(p), loc).then(() => fullRender());
  };
  ws.reveal = async e => { // open the actual folder location of an entry and select it
    const loc = { type: 'dir', root: e.root, path: parentPath(e.path) }; const p = ws.activePane(), tab = curTab(p);
    tab.sel = new Set([e.ref]); await ws.navigate(tab, loc); tab.sel = new Set([e.ref]); const i = tab.items.findIndex(x => x.ref === e.ref); if (i >= 0) tab.scroll = 'idx:' + i; fullRender();
  };
  ws.setLayout = n => { ws.layout = n; ws.maxPane = null; ensurePanes(); if (ws.active >= n) ws.active = 0; setSetting('windows', n); fullRender(); ws.panes.slice(0, n).forEach(p => { if (!curTab(p).raw) load(curTab(p)); }); };
  ws.goBack = () => { // returns true if handled
    const t = ws.activeTab(); if (!t) return false;
    if (t.sel.size) { t.sel.clear(); fullRender(); return true; }
    if (t.hi > 0) { t.hi--; t.loc = t.hist[t.hi]; t.sel = new Set(); load(t).then(fullRender); return true; }
    return false;
  };
  ws.refresh = () => ws.panes.slice(0, paneCount()).forEach(p => p.tabs.forEach(t => { if (t === curTab(p) && t.raw) load(t, true); else t.raw = null; }));
  ws.init = () => { ensurePanes(); fullRender(); ws.panes.slice(0, paneCount()).forEach(p => load(curTab(p))); };
  on('changed', () => ws.refresh());
  on('roots', () => { ws.panes.forEach(p => p.tabs.forEach(t => { if (t.loc.type === 'dir' && !getFS(t.loc.root)) { t.loc = { type: 'home' }; t.hist = [t.loc]; t.hi = 0; t.raw = []; t.sel.clear(); t.notice = 'The storage you were viewing was disconnected.'; } })); fullRender(); });
  on('settings', e => { if (['sortBy', 'sortDir', 'foldersFirst', 'viewMode', 'showHidden'].includes(e.detail.key)) { ws.panes.forEach(p => p.tabs.forEach(t => { if (e.detail.key === 'viewMode') t.view = settings.viewMode; if (e.detail.key === 'showHidden') t.raw && load(t, true); else t.raw && applyView(t); })); fullRender(); } });
  on('clipboard', () => { fullRender(); });
  on('undo', () => { ws.render && ws.render(); });

  // ---------- rendering ----------
  function paneRender(tab) {
    const p = ws.panes.find(q => curTab(q) === tab); if (!p) return; const i = visiblePanes().indexOf(p); if (i < 0) return;
    const old = grid.children[i]; if (old) old.replaceWith(paneEl(p)); renderFab();
  }
  function fullRender() {
    ensurePanes(); const vis = visiblePanes();
    grid.className = 'ws-grid n' + (ws.maxPane != null ? 1 : paneCount()) + (settings.animations ? '' : '');
    grid.replaceChildren(...vis.map((p, i) => paneEl(p)));
    renderFab();
  }
  const elOf = new Map();
  function paneEl(p) {
    const idx = ws.panes.indexOf(p), tab = curTab(p);
    const root = h('section', { class: 'pane glass' + (idx === ws.active ? ' active' : '') + (p.min ? ' min' : ''), 'data-pane': idx,
      onpointerdown: () => { if (ws.active !== idx) { ws.active = idx; $$('.pane', grid).forEach(x => x.classList.toggle('active', +x.dataset.pane === idx)); renderFab(); } } });
    // tabs
    const tabs = h('div', { class: 'tabs', ondragover: e => { if (dragPayload && dragPayload.tab) e.preventDefault(); },
      ondrop: e => { if (dragPayload && dragPayload.tab) { e.preventDefault(); moveTab(dragPayload.tab, dragPayload.pane, idx); } } });
    p.tabs.forEach((t, ti) => tabs.append(h('div', { class: 'tab' + (ti === p.at ? ' on' : ''), draggable: 'true', title: tabTitle(t),
      onclick: () => { p.at = ti; if (!t.raw) load(t); fullRender(); }, ondragstart: e => { dragPayload = { tab: t, pane: idx }; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', 'tab'); }, ondragend: () => dragPayload = null,
      oncontextmenu: e => { e.preventDefault(); tabMenu(e, p, ti); } },
      h('span', { class: 'tab-t' }, tabTitle(t)), h('button', { class: 'tab-x', 'aria-label': 'Close tab', html: icon('x', 13), onclick: e => { e.stopPropagation(); closeTab(p, ti); } }))));
    tabs.append(h('button', { class: 'ib sm', 'aria-label': 'New tab', html: icon('plus', 16), onclick: () => { p.tabs.push(newTab({ type: 'home' })); p.at = p.tabs.length - 1; fullRender(); } }));
    const wbtn = h('div', { class: 'winbtns' },
      h('button', { class: 'ib sm', title: 'Tab options', 'aria-label': 'Tab options', html: icon('more', 16), onclick: e => tabMenu(e, p, p.at, true) }),
      h('button', { class: 'ib sm', title: p.min ? 'Restore' : 'Minimize', 'aria-label': 'Minimize', html: icon('min', 16), onclick: () => { p.min = !p.min; fullRender(); } }),
      h('button', { class: 'ib sm', title: ws.maxPane === idx ? 'Restore layout' : 'Maximize', 'aria-label': 'Maximize', html: icon('max', 16), onclick: () => { ws.maxPane = ws.maxPane === idx ? null : idx; p.min = false; fullRender(); } }));
    root.append(h('div', { class: 'pane-head' }, tabs, wbtn));
    if (p.min) return root;
    // toolbar
    root.append(toolbar(p, tab));
    // content
    const body = h('div', { class: 'pane-body' });
    root.append(body); fillBody(body, p, tab);
    root.append(statusBar(tab));
    // drop zone
    body.addEventListener('dragover', e => { if (dragPayload && dragPayload.entries && tab.loc.type === 'dir') { e.preventDefault(); e.dataTransfer.dropEffect = e.shiftKey ? 'move' : 'copy'; body.classList.add('drop'); } });
    body.addEventListener('dragleave', e => { if (e.target === body) body.classList.remove('drop'); });
    body.addEventListener('drop', e => { body.classList.remove('drop'); if (e.defaultPrevented && e.target.closest('.card.dir,.row.dir')) return; if (dragPayload && dragPayload.entries && tab.loc.type === 'dir') { e.preventDefault(); dropInto(dragPayload.entries, tab.loc.root, tab.loc.path, e.shiftKey); } });
    return root;
  }
  const tabTitle = t => t.loc.type === 'home' ? 'Start' : t.loc.type === 'col' ? COLLECTIONS.find(c => c.id === t.loc.id)?.name || 'Collection' : (t.loc.path === '/' ? (getFS(t.loc.root)?.name || 'Storage') : t.loc.path.replace(/\/+$/, '').split('/').pop().replace(/^content:.*%2F/, '') || 'Folder');
  function dropInto(entries, root, path, move) { dragPayload = null; transferEntries(entries, move ? 'move' : 'copy', root, path); }
  function moveTab(tab, from, to) {
    const src = ws.panes[from], dst = ws.panes[to]; if (!src || !dst) return; const i = src.tabs.indexOf(tab); if (i < 0) return;
    if (src === dst) return; src.tabs.splice(i, 1); if (!src.tabs.length) src.tabs.push(newTab({ type: 'home' })); src.at = Math.min(src.at, src.tabs.length - 1); dst.tabs.push(tab); dst.at = dst.tabs.length - 1; dragPayload = null; fullRender();
  }
  function closeTab(p, i) { if (p.tabs.length === 1) { p.tabs[0] = newTab({ type: 'home' }); } else { p.tabs.splice(i, 1); p.at = Math.min(p.at, p.tabs.length - 1); } fullRender(); }
  function tabMenu(ev, p, i, anchor) {
    const t = p.tabs[i], idx = ws.panes.indexOf(p);
    menu(anchor ? ev.currentTarget : { x: ev.clientX, y: ev.clientY }, [
      { label: 'Duplicate tab', icon: 'dup', run: () => { const c = newTab(t.loc); c.hist = [...t.hist]; c.hi = t.hi; c.view = t.view; p.tabs.splice(i + 1, 0, c); p.at = i + 1; load(c).then(fullRender); } },
      ...ws.panes.slice(0, paneCount()).map((q, qi) => qi === idx ? null : { label: 'Move to window ' + (qi + 1), icon: 'fwd', run: () => moveTab(t, idx, qi) }),
      '-', { label: 'Close tab', icon: 'x', run: () => closeTab(p, i) }, p.tabs.length > 1 && { label: 'Close other tabs', icon: 'x', run: () => { p.tabs = [t]; p.at = 0; fullRender(); } }]);
  }

  function toolbar(p, tab) {
    const loc = tab.loc, crumbs = h('div', { class: 'crumbs' });
    const bk = h('button', { class: 'ib sm', 'aria-label': 'Back', disabled: tab.hi <= 0, html: icon('back', 16), onclick: () => { tab.hi--; tab.loc = tab.hist[tab.hi]; tab.sel = new Set(); load(tab).then(fullRender); } });
    const fw = h('button', { class: 'ib sm', 'aria-label': 'Forward', disabled: tab.hi >= tab.hist.length - 1, html: icon('fwd', 16), onclick: () => { tab.hi++; tab.loc = tab.hist[tab.hi]; tab.sel = new Set(); load(tab).then(fullRender); } });
    const upd = loc.type === 'dir' && loc.path !== '/';
    const up = h('button', { class: 'ib sm', 'aria-label': 'Up one level', disabled: !upd, html: icon('up', 16), onclick: async () => { const fs = getFS(loc.root); const tr = await fs.trail(loc.path); const par = tr[tr.length - 2]; ws.navigate(tab, { type: 'dir', root: loc.root, path: par ? par.path : '/' }).then(fullRender); } });
    // breadcrumbs
    crumbs.append(h('button', { class: 'crumb', onclick: () => ws.navigate(tab, { type: 'home' }).then(fullRender) }, h('span', { html: icon('home', 14) })));
    if (loc.type === 'col') crumbs.append(h('span', { class: 'crumb-sep' }, '/'), h('span', { class: 'crumb cur' }, COLLECTIONS.find(c => c.id === loc.id)?.name));
    if (loc.type === 'dir') { const fs = getFS(loc.root); fs && fs.trail(loc.path).then(tr => { tr.forEach((c, i) => { crumbs.append(h('span', { class: 'crumb-sep' }, '/'), i === tr.length - 1 ? h('span', { class: 'crumb cur' }, c.name) : h('button', { class: 'crumb', onclick: () => ws.navigate(tab, { type: 'dir', root: loc.root, path: c.path }).then(fullRender) }, c.name)); }); crumbs.scrollLeft = 1e5; }).catch(() => {}); }
    const vbtn = (v, ic, label) => h('button', { class: 'ib sm' + (tab.view === v ? ' on' : ''), title: label, 'aria-label': label, html: icon(ic, 16), onclick: () => { tab.view = v; fullRender(); } });
    const canWrite = loc.type === 'dir';
    const pasteN = clipboard.items.length;
    return h('div', { class: 'toolbar' }, h('div', { class: 'tb-nav' }, bk, fw, up), crumbs,
      h('div', { class: 'tb-actions' },
        h('input', { class: 'input sm filter', placeholder: 'Filter', 'aria-label': 'Filter files', value: tab.q, oninput: e => { tab.q = e.target.value; applyView(tab); clearTimeout(tab._ft); tab._ft = setTimeout(() => { const body = $$('.pane', grid)[visiblePanes().indexOf(p)]?.querySelector('.pane-body'); body && (body.replaceChildren(), fillBody(body, p, tab)); }, 120); } }),
        h('button', { class: 'ib sm', title: 'Filter by type', 'aria-label': 'Filter by type', html: icon('filter', 16) + (tab.kind !== 'all' ? '<i class="dot"></i>' : ''), onclick: e => menu(e.currentTarget, KIND_FILTERS.map(([k, n]) => ({ label: (tab.kind === k ? '\u2713 ' : '') + n, run: () => { tab.kind = k; applyView(tab); fullRender(); } }))) }),
        h('button', { class: 'ib sm', title: 'Sort', 'aria-label': 'Sort', html: icon('sort', 16), onclick: e => menu(e.currentTarget, [...SORTS.map(([k, n]) => ({ label: (settings.sortBy === k ? '\u2713 ' : '') + n, run: () => setSetting('sortBy', k) })), '-', { label: settings.sortDir === 1 ? 'Ascending \u2713' : 'Ascending', run: () => setSetting('sortDir', 1) }, { label: settings.sortDir === -1 ? 'Descending \u2713' : 'Descending', run: () => setSetting('sortDir', -1) }, { label: (settings.foldersFirst ? '\u2713 ' : '') + 'Folders first', run: () => setSetting('foldersFirst', !settings.foldersFirst) }]) }),
        vbtn('large', 'grid2', 'Large thumbnails'), vbtn('medium', 'grid', 'Medium thumbnails'), vbtn('list', 'list', 'Detailed list'),
        canWrite && h('button', { class: 'ib sm', title: 'New', 'aria-label': 'New folder or file', html: icon('plus', 16), onclick: e => menu(e.currentTarget, [{ label: 'New folder', icon: 'folder_plus', run: () => createFolder(loc.root, loc.path) }, { label: 'New file', icon: 'file_plus', run: () => createFile(loc.root, loc.path) }]) }),
        undoStack.length > 0 && h('button', { class: 'ib sm', title: 'Undo: ' + undoStack[undoStack.length - 1].label + ' (Ctrl+Z)', 'aria-label': 'Undo', html: icon('back', 16), onclick: () => undoLast() }),
        pasteN > 0 && h('span', { class: 'clip-ind ' + clipboard.mode, title: pasteN + ' item(s) waiting to be pasted' }, h('b', {}, clipboard.mode === 'cut' ? 'CUT' : 'COPY'), ' ' + pasteN, h('button', { class: 'ib xs', 'aria-label': 'Clear clipboard', html: icon('x', 12), onclick: () => { clearClipboard(); toast('Clipboard cleared', 'info', 1200); } })),
        canWrite && pasteN > 0 && h('button', { class: 'btn sm primary', title: (clipboard.mode === 'cut' ? 'Move' : 'Copy') + ' ' + pasteN + ' item(s) here', onclick: () => pasteInto(loc.root, loc.path) }, h('span', { html: icon('paste', 14) }), 'Paste ' + pasteN)));
  }
  function statusBar(tab) {
    const n = tab.items.length, s = tab.sel.size;
    return h('div', { class: 'statusbar' }, tab.loading ? 'Loading...' : `${n} item${n === 1 ? '' : 's'}${tab.raw && tab.raw.length !== n ? ` (of ${tab.raw.length})` : ''}`, s ? h('span', { class: 'sel-count' }, `${s} selected`) : null);
  }

  // ---------- body ----------
  function fillBody(body, p, tab) {
    body.replaceChildren();
    if (tab.loc.type === 'home') return body.append(homeView(p, tab));
    if (tab.loading && !tab.items.length) return body.append(h('div', { class: 'empty' }, h('div', { class: 'spinner' }), 'Loading...'));
    if (tab.error) {
      const gone = tab.error.code === 'GONE', denied = /permission|denied|EACCES|SecurityException/i.test(tab.error.message);
      return body.append(h('div', { class: 'empty err' }, h('span', { html: icon('alert', 44) }), h('div', { class: 'et' }, gone ? 'Storage not available' : denied ? 'Access denied' : 'Could not open this location'),
        h('div', { class: 'muted' }, denied ? 'Android did not allow access to this folder. Grant access in Settings > Storage permissions, then try again.' : tab.error.message),
        h('div', { class: 'row-btns' }, h('button', { class: 'btn', onclick: () => load(tab) }, 'Try again'), h('button', { class: 'btn', onclick: () => ws.navigate(tab, { type: 'home' }).then(fullRender) }, 'Go to start'))));
    }
    if (!tab.items.length) return body.append(h('div', { class: 'empty' }, h('span', { html: icon(tab.loc.type === 'col' ? 'search' : 'folder', 44) }), tab.q || tab.kind !== 'all' ? 'No files match the filter.' : tab.loc.type === 'col' ? 'Nothing here yet.' : 'This folder is empty.'));
    virtualList(body, p, tab);
  }
  function homeView(p, tab) {
    const box = h('div', { class: 'home' }, tab.notice ? h('div', { class: 'notice' }, tab.notice) : null, h('div', { class: 'home-t' }, 'Open a storage'));
    const g = h('div', { class: 'home-grid' });
    for (const fs of roots) g.append(h('button', { class: 'home-card', onclick: () => ws.navigate(tab, { type: 'dir', root: fs.id, path: '/' }).then(fullRender) }, h('span', { class: 'hc-ic', html: icon(fs.kind === 'usb' ? 'usb' : fs.kind === 'sd' ? 'sd' : fs.kind === 'network' ? 'network' : fs.kind === 'folder' ? 'folder' : 'hdd', 22) }), h('span', {}, fs.name)));
    for (const c of COLLECTIONS.filter(c => c.id !== 'network')) g.append(h('button', { class: 'home-card', onclick: () => ws.navigate(tab, { type: 'col', id: c.id }).then(fullRender) }, h('span', { class: 'hc-ic', style: { color: c.color }, html: icon(c.icon, 22) }), h('span', {}, c.name)));
    box.append(g); return box;
  }

  function virtualList(body, p, tab) {
    const vs = h('div', { class: 'vs', tabindex: '0' }), spacer = h('div', { class: 'vs-sp' }), pool = new Map(); vs.append(spacer); body.append(vs);
    const list = tab.view === 'list', cfg = GRID[tab.view] || GRID.large, gap = 10;
    let cols = 1, rowH = list ? LIST_H : cfg.h + gap, cw = 0;
    function layout() {
      cw = vs.clientWidth || 300; cols = list ? 1 : Math.max(1, Math.floor((cw - gap) / (cfg.w + gap)));
      spacer.style.height = Math.ceil(tab.items.length / cols) * rowH + gap + 'px'; render();
    }
    function render() {
      const top = vs.scrollTop, hgt = vs.clientHeight || 400, r0 = Math.max(0, Math.floor(top / rowH) - 2), r1 = Math.min(Math.ceil(tab.items.length / cols), Math.ceil((top + hgt) / rowH) + 2);
      const want = new Set(); const colW = list ? cw : (cw - gap) / cols;
      for (let r = r0; r < r1; r++) for (let c = 0; c < cols; c++) {
        const i = r * cols + c; if (i >= tab.items.length) break; const e = tab.items[i]; want.add(e.ref);
        let node = pool.get(e.ref); if (!node) { node = list ? rowEl(e, tab, p) : cardEl(e, tab, p, cfg); pool.set(e.ref, node); vs.append(node); }
        node.style.transform = `translate(${list ? 0 : gap + c * colW}px,${list ? r * rowH : gap + r * rowH}px)`; if (!list) node.style.width = colW - gap + 'px'; node.style.height = (list ? LIST_H - 4 : cfg.h) + 'px';
        node.classList.toggle('sel', tab.sel.has(e.ref)); node.classList.toggle('cut', clipboard.mode === 'cut' && clipboard.items.some(x => x.ref === e.ref));
      }
      for (const [k, n] of pool) if (!want.has(k)) { n.remove(); pool.delete(k); }
      tab.scroll = vs.scrollTop;
    }
    let raf; vs.addEventListener('scroll', () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(render); });
    new ResizeObserver(() => layout()).observe(vs);
    tab._refresh = () => render();
    layout();
    if (typeof tab.scroll === 'string' && tab.scroll.startsWith('idx:')) { const i = +tab.scroll.slice(4); vs.scrollTop = Math.max(0, Math.floor(i / cols) * rowH - 60); tab.scroll = vs.scrollTop; } else vs.scrollTop = tab.scroll || 0;
    vs.addEventListener('keydown', e => { if ((e.ctrlKey || e.metaKey) && e.key === 'a') { e.preventDefault(); selectAll(tab); } else if (e.key === 'Delete' && tab.sel.size) doDelete(tab); else if (e.key === 'F2' && tab.sel.size) doRename(tab); else if ((e.ctrlKey || e.metaKey) && e.key === 'c') doCopy(tab, 'copy'); else if ((e.ctrlKey || e.metaKey) && e.key === 'x') doCopy(tab, 'cut'); else if ((e.ctrlKey || e.metaKey) && e.key === 'v' && tab.loc.type === 'dir') pasteInto(tab.loc.root, tab.loc.path); });
    vs.addEventListener('pointerdown', ev => { // desktop drag-selection rectangle on empty space
      if (ev.pointerType !== 'mouse' || ev.button !== 0 || (ev.target !== vs && ev.target !== spacer)) return;
      const vr = vs.getBoundingClientRect(), x0 = ev.clientX - vr.left + vs.scrollLeft, y0 = ev.clientY - vr.top + vs.scrollTop, base = (ev.ctrlKey || ev.metaKey) ? new Set(tab.sel) : new Set(); let box = null, moved = false;
      const mv = e2 => { const x1 = e2.clientX - vr.left + vs.scrollLeft, y1 = e2.clientY - vr.top + vs.scrollTop; if (!moved && Math.hypot(x1 - x0, y1 - y0) < 5) return; moved = true;
        if (!box) { box = h('div', { class: 'rubber' }); vs.append(box); } const L = Math.min(x0, x1), T = Math.min(y0, y1), W = Math.abs(x1 - x0), H = Math.abs(y1 - y0); Object.assign(box.style, { left: L + 'px', top: T + 'px', width: W + 'px', height: H + 'px' });
        const sel = new Set(base); tab.items.forEach((it, i) => { const c = list ? 0 : i % cols, r = list ? i : Math.floor(i / cols), ix = list ? 0 : gap + c * ((cw - gap) / cols), iy = list ? r * rowH : gap + r * rowH, iw = list ? cw : (cw - gap) / cols - gap, ih = list ? LIST_H - 4 : cfg.h; if (ix < L + W && ix + iw > L && iy < T + H && iy + ih > T) sel.add(it.ref); });
        tab.sel = sel; render(); };
      const up = () => { removeEventListener('pointermove', mv); removeEventListener('pointerup', up); box && box.remove(); if (moved) { refreshSel(tab); fullRenderStatus(); } else if (!ev.ctrlKey && tab.sel.size) { tab.sel.clear(); refreshSel(tab); fullRenderStatus(); } };
      addEventListener('pointermove', mv); addEventListener('pointerup', up);
    });
    vs.addEventListener('contextmenu', e => { if (e.target === vs || e.target === spacer) { e.preventDefault(); if (tab.loc.type === 'dir') menu({ x: e.clientX, y: e.clientY }, [{ label: 'New folder', icon: 'folder_plus', run: () => createFolder(tab.loc.root, tab.loc.path) }, { label: 'New file', icon: 'file_plus', run: () => createFile(tab.loc.root, tab.loc.path) }, clipboard.items.length && { label: 'Paste', icon: 'paste', run: () => pasteInto(tab.loc.root, tab.loc.path) }, { label: 'Select all', icon: 'select', run: () => selectAll(tab) }]); } });
  }

  // ---------- items ----------
  function meta1(e) { // second line for cards
    const parts = []; if (e.kind === 'video' && e.dur != null) parts.push(fmtDur(e.dur)); if (e.w) parts.push(`${e.w}\u00D7${e.h}`); if (!e.isDir && e.ext) parts.push(e.ext.toUpperCase()); return parts.join(' \u00B7 ');
  }
  function bind(node, e, tab, p) {
    let pressT, long = false, sx, sy;
    node.addEventListener('pointerdown', ev => { if (ev.button > 0) return; long = false; sx = ev.clientX; sy = ev.clientY; if (ev.pointerType === 'touch') pressT = setTimeout(() => { long = true; toggleSel(tab, e, false); navigator.vibrate && navigator.vibrate(15); }, 480); });
    node.addEventListener('pointermove', ev => { if (pressT && Math.hypot(ev.clientX - sx, ev.clientY - sy) > 8) clearTimeout(pressT); });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach(t => node.addEventListener(t, () => clearTimeout(pressT)));
    node.addEventListener('click', ev => {
      if (long) { long = false; return; } if (ev.target.closest('.chkbox')) { ev.stopPropagation(); return toggleSel(tab, e, ev.shiftKey); }
      if (ev.ctrlKey || ev.metaKey || ev.shiftKey || tab.sel.size) return toggleSel(tab, e, ev.shiftKey);
      openEntry(tab, e);
    });
    node.addEventListener('contextmenu', ev => { ev.preventDefault(); if (!tab.sel.has(e.ref)) { tab.sel = new Set([e.ref]); refreshSel(tab); } ctxMenu({ x: ev.clientX, y: ev.clientY }, tab); });
    node.draggable = true;
    node.addEventListener('dragstart', ev => { if (!tab.sel.has(e.ref)) { tab.sel = new Set([e.ref]); refreshSel(tab); } dragPayload = { entries: selected(tab) }; ev.dataTransfer.effectAllowed = 'copyMove'; ev.dataTransfer.setData('text/plain', dragPayload.entries.map(x => x.name).join('\n')); const g = h('div', { class: 'drag-ghost' }, dragPayload.entries.length + ' item(s)'); document.body.append(g); ev.dataTransfer.setDragImage(g, 10, 10); setTimeout(() => g.remove(), 0); });
    node.addEventListener('dragend', () => dragPayload = null);
    if (e.isDir) {
      node.addEventListener('dragover', ev => { if (dragPayload && dragPayload.entries && !dragPayload.entries.some(x => x.ref === e.ref)) { ev.preventDefault(); ev.stopPropagation(); node.classList.add('dropt'); } });
      node.addEventListener('dragleave', () => node.classList.remove('dropt'));
      node.addEventListener('drop', ev => { node.classList.remove('dropt'); if (dragPayload && dragPayload.entries) { ev.preventDefault(); ev.stopPropagation(); dropInto(dragPayload.entries, e.root, e.path, ev.shiftKey); } });
    }
    return node;
  }
  function cardEl(e, tab, p, cfg) {
    const cap = h('div', { class: 'cap' }, h('div', { class: 'nm', title: e.name }, e.name), tab.view === 'large' && h('div', { class: 'm1' }, meta1(e) || (e.isDir ? 'Folder' : '')), tab.view === 'large' && h('div', { class: 'm2' }, e.isDir ? '' : fmtSize(e.size)));
    const th = e.isDir ? h('div', { class: 'thumb k-folder' }, h('span', { class: 'ticon', html: icon('folder', cfg.th / 3.2) })) : thumbBox(e, cfg.th > 130 ? 256 : 160, { onMeta: () => { const m = cap.querySelector('.m1'); if (m) m.textContent = meta1(e); } });
    th.style.height = (tab.view === 'large' ? 118 : 76) + 'px';
    const n = h('div', { class: 'card ' + (e.isDir ? 'dir' : 'file') + ' k-' + e.kind, role: 'button', 'aria-label': e.name }, h('span', { class: 'chkbox', html: icon('check', 14) }), th, cap);
    return bind(n, e, tab, p);
  }
  function rowEl(e, tab, p) {
    const sub = e.kind === 'video' ? [e.dur != null ? fmtDur(e.dur) : '', e.w ? `${e.w}\u00D7${e.h}` : ''].filter(Boolean).join(' \u00B7 ') : e.w ? `${e.w}\u00D7${e.h}` : '';
    const th = e.isDir ? h('div', { class: 'thumb k-folder sm' }, h('span', { class: 'ticon', html: icon('folder', 20) })) : thumbBox(e, 96, { play: false }); th.classList.add('sm');
    const n = h('div', { class: 'row ' + (e.isDir ? 'dir' : 'file') + ' k-' + e.kind, role: 'button' }, h('span', { class: 'chkbox', html: icon('check', 14) }), th,
      h('div', { class: 'r-nm' }, h('div', { class: 'nm', title: e.name }, e.name), h('div', { class: 'm1' }, sub)),
      h('div', { class: 'r-ty' }, e.isDir ? 'Folder' : (e.ext || 'file').toUpperCase()), h('div', { class: 'r-sz' }, e.isDir ? '--' : fmtSize(e.size)), h('div', { class: 'r-dt' }, fmtDate(e.mtime)));
    return bind(n, e, tab, p);
  }
  const selected = tab => tab.items.filter(e => tab.sel.has(e.ref));
  function refreshSel(tab) { tab._refresh && tab._refresh(); renderFab(); $$('.pane', grid).forEach(pn => { }); const sc = $$('.statusbar'); }
  function toggleSel(tab, e, range) {
    const pi = ws.panes.findIndex(p => curTab(p) === tab); if (pi >= 0 && ws.active !== pi) { ws.active = pi; $$('.pane', grid).forEach(x => x.classList.toggle('active', +x.dataset.pane === pi)); }
    if (range && tab.last) { const a = tab.items.findIndex(x => x.ref === tab.last), b = tab.items.findIndex(x => x.ref === e.ref); if (a >= 0 && b >= 0) { const [s, t] = a < b ? [a, b] : [b, a]; for (let i = s; i <= t; i++) tab.sel.add(tab.items[i].ref); } }
    else { tab.sel.has(e.ref) ? tab.sel.delete(e.ref) : tab.sel.add(e.ref); tab.last = e.ref; }
    refreshSel(tab); fullRenderStatus();
  }
  function fullRenderStatus() { $$('.pane', grid).forEach(pn => { const i = +pn.dataset.pane, t = curTab(ws.panes[i]); const sb = pn.querySelector('.statusbar'); if (sb) sb.replaceWith(statusBar(t)); }); }
  function selectAll(tab) { tab.sel = new Set(tab.items.map(e => e.ref)); refreshSel(tab); fullRenderStatus(); }
  async function openEntry(tab, e) {
    if (e.isDir) return ws.navigate(tab, { type: 'dir', root: e.root, path: e.path }).then(fullRender);
    openViewer(tab.items, tab.items.indexOf(e));
  }

  // ---------- actions ----------
  function doCopy(tab, mode) { const s = selected(tab); if (!s.length) return; setClipboard(mode, s); toast(`${s.length} item(s) ${mode === 'cut' ? 'cut' : 'copied'}`, 'ok', 1500); }
  async function doDelete(tab) {
    const inTrash = tab.loc.type === 'col' && tab.loc.id === 'trash';
    const ok = await deleteEntries(selected(tab), { inTrash }); if (ok) { tab.sel.clear(); }
  }
  async function doRename(tab) { const s = selected(tab); if (!s.length) return; if (s.length > 1 ? await batchRename(s) : await renameEntry(s[0])) { tab.sel.clear(); refreshSel(tab); fullRenderStatus(); } }
  function otherPanes() { return ws.panes.slice(0, paneCount()).map((p, i) => ({ p, i })).filter(x => x.i !== ws.active); }
  function dest(tab) { return tab.loc.type === 'dir' ? { root: tab.loc.root, path: tab.loc.path } : null; }
  async function copyToOther(tab, i, mode) {
    const t2 = curTab(ws.panes[i]); if (t2.loc.type !== 'dir') return toast(`Window ${i + 1} is not showing a folder. Open a folder there first.`, 'info');
    transferEntries(selected(tab), mode, t2.loc.root, t2.loc.path); tab.sel.clear(); refreshSel(tab);
  }
  async function toFolder(tab, mode) {
    const d = await pickFolder(mode === 'move' ? 'Move to...' : 'Copy to...'); if (!d) return; transferEntries(selected(tab), mode, d.root, d.path); tab.sel.clear(); refreshSel(tab);
  }
  function ctxMenu(anchor, tab) { menu(anchor, actionItems(tab, true)); }
  async function doCompress(tab, s) {
    let m; const fmt = h('select', { class: 'input' }, h('option', { value: 'zip' }, 'ZIP'), h('option', { value: 'tar' }, 'TAR'), h('option', { value: 'tar.gz' }, 'TAR.GZ')), lvl = h('select', { class: 'input' }, h('option', { value: '0' }, 'Store (no compression)'), h('option', { value: '1' }, 'Fast'), h('option', { value: '6', selected: true }, 'Normal'), h('option', { value: '9' }, 'Maximum'));
    const d = { root: s[0].root, path: parentPath(s[0].path) }; const destL = h('div', { class: 'muted small' }, 'Save in: same folder');
    const go = await new Promise(res => { m = modal([h('h3', {}, 'Compress ' + (s.length === 1 ? s[0].name : s.length + ' items')), h('label', { class: 'muted small' }, 'Format'), fmt, h('label', { class: 'muted small' }, 'Compression level (ZIP)'), lvl, destL,
      h('div', { class: 'modal-actions' }, h('button', { class: 'btn', onclick: async () => { const p = await pickFolder('Save archive in...'); if (p) { d.root = p.root; d.path = p.path; destL.textContent = 'Save in: ' + (getFS(p.root)?.name || '') + p.path; } } }, 'Choose folder'), h('button', { class: 'btn', onclick: () => { m.close(); res(false); } }, 'Cancel'), h('button', { class: 'btn primary', onclick: () => { m.close(); res(true); } }, 'Compress'))], { onClose: v => v === null && res(false) }); });
    if (go) zipEntries(s, d.root, d.path, { level: +lvl.value, format: fmt.value });
  }
  async function newWindow(one) { const o = otherPanes(); if (paneCount() < 2) ws.setLayout(2); const i = ws.panes.findIndex((p, k) => k !== ws.active && k < paneCount()); ws.openLocation({ type: 'dir', root: one.root, path: one.path }, { pane: i < 0 ? 1 : i }); }
  function actionItems(tab, full) {
    const s = selected(tab); if (!s.length) return []; const one = s.length === 1 ? s[0] : null, trash = tab.loc.type === 'col' && tab.loc.id === 'trash', here = dest(tab);
    if (trash) return [{ label: 'Restore', icon: 'restore', run: () => restoreEntries(s).then(() => { tab.sel.clear(); }) }, { label: 'Delete permanently', icon: 'trash', danger: true, run: () => doDelete(tab) }, '-', { label: 'Properties', icon: 'other', run: () => showProperties(s.map(e => ({ ...e, root: e.trashRec ? e.trashRec.root : e.root }))) }];
    const others = otherPanes(), arch = one && /\.(zip|tar|tar\.gz|tgz|7z|rar)$/i.test(one.name);
    const multi = s.length > 1, sfx = multi ? ' selected' : '';
    return [
      one && { label: 'Open', icon: one.isDir ? 'folder' : 'play', run: () => openEntry(tab, one) },
      one && !one.isDir && { label: 'Preview', icon: 'image', run: () => openViewer(tab.items, tab.items.indexOf(one)) },
      one && !one.isDir && { label: 'Open with...', icon: 'share', run: () => openWith(one) },
      one && one.isDir && { label: 'Open in new tab', icon: 'plus', run: () => ws.openLocation({ type: 'dir', root: one.root, path: one.path }, { newTab: true }) },
      one && one.isDir && { label: 'Open in new window', icon: 'split', run: () => newWindow(one) },
      '-', { label: 'Copy' + sfx, icon: 'copy', run: () => doCopy(tab, 'copy') }, { label: 'Cut' + sfx, icon: 'cut', run: () => doCopy(tab, 'cut') },
      one && one.isDir && clipboard.items.length && { label: 'Paste into folder', icon: 'paste', run: () => pasteInto(one.root, one.path) },
      !one && here && clipboard.items.length && { label: 'Paste here', icon: 'paste', run: () => pasteInto(here.root, here.path) },
      { label: multi ? 'Rename selected in batch...' : 'Rename', icon: 'edit', run: () => doRename(tab) },
      '-', { label: 'Copy to...', icon: 'copy', run: () => toFolder(tab, 'copy') }, { label: (multi ? 'Move selected' : 'Move to') + '...', icon: 'fwd', run: () => toFolder(tab, 'move') },
      ...others.map(({ i }) => ({ label: `Copy to window ${i + 1}`, icon: 'split', run: () => copyToOther(tab, i, 'copy') })),
      ...others.map(({ i }) => ({ label: `Move to window ${i + 1}`, icon: 'split', run: () => copyToOther(tab, i, 'move') })),
      '-', !multi && { label: 'Duplicate', icon: 'dup', run: () => duplicate(s) }, multi && { label: 'Duplicate selected', icon: 'dup', run: () => duplicate(s) },
      { label: one ? (one.isDir ? 'Compress folder...' : 'Compress...') : 'Compress selected...', icon: 'zip', run: async () => { const A = await import('./archive.js'); A.createDialog(s, dest(tab)?.root || one?.root || tab.loc.root, dest(tab)?.path || (one && one.isDir ? one.path : '/')); } },
      arch && { label: 'Open archive', icon: 'archive', run: async () => { const A = await import('./archive.js'); A.openArchive(one, () => ws.refresh()); } },
      arch && { label: 'Extract here', icon: 'archive', run: async () => { const A = await import('./archive.js'); A.extractFlow(one, 'here').then(() => ws.refresh()); } },
      arch && { label: 'Extract to...', icon: 'archive', run: async () => { const A = await import('./archive.js'); A.extractFlow(one, 'to').then(() => ws.refresh()); } },
      arch && { label: 'Test archive', icon: 'check', run: async () => { const A = await import('./archive.js'); A.testArchive(one); } },
      { label: 'Share' + sfx, icon: 'share', run: () => shareEntries(s) },
      one && one.isDir && { label: 'Calculate folder size', icon: 'chart', run: async () => { toast('Calculating...', 'info', 1200); const r = await folderSize(one); toast(`${one.name}: ${fmtSize(r.size)} in ${r.files} files, ${r.dirs} folders`, 'ok', 6000); } },
      { label: one ? (one.isDir ? 'Folder properties' : 'Properties') : 'Get combined properties', icon: 'other', run: () => showProperties(s) },
      tab.loc.type === 'col' && one && { label: 'Open file location', icon: 'folder', run: () => ws.reveal(one) },
      one && { label: 'Favorite / unfavorite', icon: 'star', run: async () => toast((await toggleFavorite(one)) ? 'Added to favorites' : 'Removed from favorites', 'ok', 1500) },
      '-', { label: 'Select all', icon: 'select', run: () => selectAll(tab) }, { label: 'Invert selection', icon: 'select', run: () => { tab.sel = invertSelection(tab.items, tab.sel); refreshSel(tab); fullRenderStatus(); } },
      one && !one.isDir && { label: `Select all .${one.ext || 'files'}`, icon: 'select', run: () => { tab.sel = selectByExt(tab.items, one.ext); refreshSel(tab); fullRenderStatus(); } },
      one && { label: 'Select same type', icon: 'select', run: () => { tab.sel = selectByKind(tab.items, one.kind); refreshSel(tab); fullRenderStatus(); } },
      { label: 'Deselect all', icon: 'x', run: () => { tab.sel.clear(); refreshSel(tab); fullRenderStatus(); } },
      '-', { label: multi ? 'Delete selected' : 'Delete', icon: 'trash', danger: true, run: () => doDelete(tab) }];
  }
  async function openWith(e) {
    const fs = getFS(e.root); try { if (fs.openWith) return await fs.openWith(e); if (fs.share) return await fs.share([e]); } catch (err) { return toast('Could not open: ' + err.message, 'err'); }
    toast('"Open with" needs the Android app. Sharing the file instead.', 'info', 3000); shareEntries([e]);
  }
  function renderFab() {
    toolbarHost.replaceChildren(); const tab = ws.activeTab(); if (!tab || !tab.sel.size) return;
    const s = selected(tab), one = s.length === 1, trash = tab.loc.type === 'col' && tab.loc.id === 'trash';
    const b = (ic, label, fn, cls = '') => h('button', { class: 'fab-b ' + cls, 'aria-label': label, disabled: cls === 'off', onclick: fn }, h('span', { html: icon(ic, 18) }), h('span', { class: 'fl' }, label));
    const bar = h('div', { class: 'fab-bar glass' }, h('button', { class: 'ib sm', 'aria-label': 'Clear selection', html: icon('x', 16), onclick: () => { tab.sel.clear(); refreshSel(tab); fullRenderStatus(); } }), h('span', { class: 'fab-n' }, s.length + ' selected'),
      ...(trash ? [b('restore', 'Restore', () => restoreEntries(s).then(() => tab.sel.clear())), b('trash', 'Delete', () => doDelete(tab), 'danger')] :
        [b('copy', 'Copy', () => doCopy(tab, 'copy')), b('cut', 'Cut', () => doCopy(tab, 'cut')), b('paste', 'Paste', () => { const d = one && s[0].isDir ? s[0] : dest(tab); d && pasteInto(d.root, d.path); }, clipboard.items.length && dest(tab) ? '' : 'off'), b('fwd', 'Move', () => toFolder(tab, 'move')), b('share', 'Share', () => shareEntries(s)), b('edit', one ? 'Rename' : 'Rename ' + s.length, () => doRename(tab)), b('trash', 'Delete', () => doDelete(tab), 'danger')]),
      h('button', { class: 'ib sm', 'aria-label': 'More actions', html: icon('more', 18), onclick: e => menu(e.currentTarget, actionItems(tab, true)) }));
    toolbarHost.append(bar);
  }
  // global shortcuts: Ctrl+Z undo, Ctrl+Shift+N new folder, Ctrl+F search, Ctrl+(Shift+)Tab switch tabs, Esc clears selection
  if (!window.__mmKeys) { window.__mmKeys = true; document.addEventListener('keydown', e => {
    const t = e.target; if (t && /INPUT|TEXTAREA|SELECT/.test(t.tagName)) return; if (!document.querySelector('.pane') || document.querySelector('.modal-bg,.viewer')) return;
    const tab = ws.activeTab(), ctrl = e.ctrlKey || e.metaKey; if (!tab) return;
    if (ctrl && e.key.toLowerCase() === 'z') { e.preventDefault(); undoLast(); }
    else if (ctrl && e.shiftKey && e.key.toLowerCase() === 'n') { e.preventDefault(); tab.loc.type === 'dir' && createFolder(tab.loc.root, tab.loc.path); }
    else if (ctrl && e.key.toLowerCase() === 'f') { e.preventDefault(); const f = document.querySelector('.pane.active .filter') || document.querySelector('.filter'); f && f.focus(); }
    else if (ctrl && e.key === 'Tab') { e.preventDefault(); const p = ws.activePane(); p.at = (p.at + (e.shiftKey ? -1 : 1) + p.tabs.length) % p.tabs.length; load(curTab(p)).then(fullRender); }
    else if (e.key === 'Escape' && tab.sel.size) { tab.sel.clear(); refreshSel(tab); fullRenderStatus(); }
    else if (ctrl && e.key.toLowerCase() === 'a') { e.preventDefault(); selectAll(tab); }
    else if (ctrl && e.key.toLowerCase() === 'c') doCopy(tab, 'copy'); else if (ctrl && e.key.toLowerCase() === 'x') doCopy(tab, 'cut');
    else if (ctrl && e.key.toLowerCase() === 'v' && tab.loc.type === 'dir') pasteInto(tab.loc.root, tab.loc.path);
    else if (e.key === 'Delete' && tab.sel.size) doDelete(tab); else if (e.key === 'F2' && tab.sel.size) doRename(tab);
  }); }
  ws.selectAllActive = () => { const t = ws.activeTab(); t && selectAll(t); };
  ws.render = fullRender;
  return ws;
}

// ---------- folder picker (copy to / move to / gallery copy) ----------
export function pickFolder(title = 'Choose a folder') {
  return new Promise(res => {
    let cur = null, m; const list = h('div', { class: 'pick-list' }), crumb = h('div', { class: 'pick-crumb muted' });
    const done = v => { m.close(); res(v); };
    async function show(loc) {
      cur = loc; list.replaceChildren(h('div', { class: 'spinner' }));
      if (!loc) { crumb.textContent = 'Storage'; list.replaceChildren(...roots.map(fs => h('button', { class: 'pick-item', onclick: () => show({ root: fs.id, path: '/' }) }, h('span', { html: icon(fs.kind === 'usb' ? 'usb' : fs.kind === 'sd' ? 'sd' : 'hdd', 18) }), fs.name))); selBtn.disabled = true; return; }
      selBtn.disabled = false; const fs = getFS(loc.root);
      try {
        await ensurePermission(fs); const tr = await fs.trail(loc.path); crumb.textContent = tr.map(c => c.name).join(' / ');
        const dirs = (await fs.list(loc.path)).filter(e => e.isDir && !isHiddenName(e.name)).sort((a, b) => a.name.localeCompare(b.name));
        list.replaceChildren(h('button', { class: 'pick-item', onclick: async () => { const par = tr[tr.length - 2]; show(par ? { root: loc.root, path: par.path } : null); } }, h('span', { html: icon('up', 18) }), '..'),
          ...dirs.map(d => h('button', { class: 'pick-item', onclick: () => show({ root: d.root, path: d.path }) }, h('span', { html: icon('folder', 18) }), d.name)), !dirs.length && h('div', { class: 'muted pad' }, 'No subfolders'));
      } catch (e) { list.replaceChildren(h('div', { class: 'muted pad' }, e.message)); }
    }
    const selBtn = h('button', { class: 'btn primary', onclick: () => cur && done(cur) }, 'Select this folder');
    m = modal([h('h3', {}, title), crumb, list, h('div', { class: 'modal-actions' }, h('button', { class: 'btn', onclick: () => done(null) }, 'Cancel'), selBtn)], { cls: 'picker', onClose: v => v === null && res(null) });
    show(null);
  });
}
