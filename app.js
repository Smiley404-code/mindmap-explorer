// App shell: navigation, views, mode selection, transfers panel, Android back handling.
import { $, $$, h, icon, toast, modal, fmtSize, fmtEta, confirmDialog } from './util.js';
import { settings, setSetting, loadSettings, on, emit } from './state.js';
import { roots, initStorage, getFS, addWebFolder, COLLECTIONS, refreshNativeRoots } from './storage-manager.js';
import { createWorkspace } from './file-browser.js';
import { createMindMap } from './mindmap.js';
import { renderDashboard } from './dashboard.js';
import { renderSearch } from './search.js';
import { renderGallery } from './gallery.js';
import { renderAnalyzer } from './analyzer.js';
import { renderSettings } from './settings.js';
import { initUSB, demoPlug } from './usb-manager.js';
import { initOTA, checkUpdate, APK_BUILD } from './ota.js';
import { transfers, pauseJob, resumeJob, cancelJob, dismissJob, activeTransfers, retryJob, history, undoLast, undoStack, recoverInterrupted } from './file-operations.js';
import { nativePlugin } from './fs.js';

const NAV = [['dashboard', 'Home', 'home'], ['mindmap', 'Mind-map', 'mindmap'], ['files', 'Files', 'folder'], ['gallery', 'Media', 'gallery'], ['analyzer', 'Analyze', 'chart'], ['settings', 'Settings', 'settings']];
let view = 'dashboard', ws, mm, mmHost, filesHost;
const main = () => $('#main');

// --- media safety: one player at a time, stop when the app goes to background or the player is removed ---
const stopM = m => { try { m.pause(); m.removeAttribute('src'); m.load(); } catch {} };
document.addEventListener('play', ev => { const t = ev.target; if (!t || !/^(VIDEO|AUDIO)$/.test(t.tagName)) return; document.querySelectorAll('video,audio').forEach(m => { if (m !== t) m.pause(); }); }, true);
const pauseAll = () => document.querySelectorAll('video,audio').forEach(m => { try { m.pause(); } catch {} });
document.addEventListener('visibilitychange', () => { if (document.hidden) pauseAll(); });
addEventListener('pagehide', pauseAll);
new MutationObserver(ms => { for (const m of ms) for (const n of m.removedNodes) { if (n.nodeType !== 1) continue; if (/^(VIDEO|AUDIO)$/.test(n.tagName)) stopM(n); else n.querySelectorAll && n.querySelectorAll('video,audio').forEach(stopM); } }).observe(document.documentElement, { childList: true, subtree: true });
// --- update popup: when the updater has downloaded a new version, offer Update now, which reloads the app ---
const bootVer = localStorage.getItem('mm_active');
let updShown = false;
function updatePopup(ready) {
  if (updShown) return; updShown = true;
  let bg; const close = () => { bg && bg.remove(); };
  const go = h('button', { class: 'btn primary' }, ready ? 'Update now' : 'Download and update');
  go.onclick = async () => {
    if (ready) { location.reload(); return; }
    go.disabled = true; go.textContent = 'Downloading...';
    const r = await checkUpdate(false);
    if (r === 'downloaded' || r === 'current') { go.textContent = 'Restarting...'; setTimeout(() => location.reload(), 400); }
    else { go.disabled = false; go.textContent = 'Try again'; }
  };
  modal([h('h3', {}, ready ? 'Update ready' : 'Update available'), h('div', { class: 'modal-body' }, ready ? 'A new version was downloaded. Tap Update now and the app restarts by itself.' : 'A new version of MindMap Explorer is available. Tap the button and the app downloads it and restarts by itself.'),
    h('div', { class: 'modal-actions' }, h('button', { class: 'btn', onclick: ev => ev.target.closest('.modal-bg').remove() }, 'Later'), go)]);
}
async function startupUpdateCheck() {
  try {
    if (!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform())) return;
    const r = await fetch('https://smiley404-code.github.io/mindmap-explorer/version.json?t=' + Date.now(), { cache: 'no-store' }); if (!r.ok) return; const v = await r.json();
    const cur = localStorage.getItem('mm_active') || (await (await fetch('/version.json', { cache: 'no-store' })).json()).version;
    if (!v.version || v.version === cur || (v.minApk && v.minApk > APK_BUILD) || v.version === localStorage.getItem('mm_bad')) return;
    updatePopup(false);
  } catch {}
}
setTimeout(startupUpdateCheck, 600);
setInterval(() => {
  document.querySelectorAll('.toast').forEach(t => { if (/Update downloaded/i.test(t.textContent)) t.remove(); });
  const cur = localStorage.getItem('mm_active'); if (updShown || !cur || cur === bootVer) return; updatePopup(true);
}, 2000);
let lensDrag = null;
function moveLens() {
  for (const host of ['#bottom', '#side']) { const bar = $(host); if (!bar) continue; const on = bar.querySelector('.nav-b.on'); let l = bar.querySelector('.nav-lens'); if (!l) { l = h('i', { class: 'nav-lens' }); bar.prepend(l); }
    if (!on || !bar.offsetWidth) { l.style.opacity = 0; continue; } l.style.opacity = 1; const a = bar.getBoundingClientRect(), r = on.getBoundingClientRect(); l.style.left = '0'; l.style.top = '0'; l.style.width = r.width + 'px'; l.style.height = r.height + 'px'; if (lensDrag && host === '#bottom') continue; const tx = r.left - a.left - bar.clientLeft; if (l._tx != null && Math.abs(tx - l._tx) > 2) { l.style.setProperty('--lgd', Math.min(1.7, 1 + Math.abs(tx - l._tx) / 260)); l.classList.remove('lg-move'); void l.offsetWidth; l.classList.add('lg-move'); } l._tx = tx; l.style.transform = `translate(${tx}px,${r.top - a.top - bar.clientTop}px)`; }
}
addEventListener('resize', () => requestAnimationFrame(moveLens)); setInterval(moveLens, 1500);
document.addEventListener('pointerdown', ev => { const b = ev.target.closest && ev.target.closest('button,.btn,.chip,.ib,.act-b,.nav-b,.pick-item'); if (!b) return; const r = b.getBoundingClientRect(); b.style.setProperty('--mx', ((ev.clientX - r.left) / r.width * 100) + '%'); b.style.setProperty('--my', ((ev.clientY - r.top) / r.height * 100) + '%'); }, true);
function lensPulse() {}
(function lensDragInit() {
  const bar = () => document.querySelector('#bottom');
  addEventListener('pointerdown', ev => { const b = bar(); if (!b || !b.contains(ev.target) || !b.offsetWidth) return; lensDrag = { x0: ev.clientX, id: ev.pointerId, on: false, lens: b.querySelector('.nav-lens') }; });
  addEventListener('pointermove', ev => {
    const d = lensDrag, b = bar(); if (!d || !b || ev.pointerId !== d.id) return;
    if (!d.on) { if (Math.abs(ev.clientX - d.x0) < 8) return; d.on = true; d.lens.style.transition = 'none'; d.lens.classList.add('lg-hold'); }
    const a = b.getBoundingClientRect(), w = d.lens.offsetWidth, top = parseFloat((d.lens.style.transform.match(/,\s*([-\d.]+)px/) || [0, 0])[1]);
    const x = Math.max(0, Math.min(a.width - w - 2 * b.clientLeft, ev.clientX - a.left - w / 2));
    d.lens.style.transform = `translate(${x}px,${top}px)`; d.cx = x + w / 2 + a.left;
  });
  const up = ev => {
    const d = lensDrag; lensDrag = null; if (!d || !d.on) return;
    d.lens.style.transition = ''; d.lens.classList.remove('lg-hold');
    let best = null, bd = 1e9; document.querySelectorAll('#bottom .nav-b').forEach(nb => { const r = nb.getBoundingClientRect(), c = r.left + r.width / 2, dd = Math.abs(c - d.cx); if (dd < bd) { bd = dd; best = nb; } });
    const swallow = e => { e.stopPropagation(); e.preventDefault(); }; addEventListener('click', swallow, { capture: true, once: true }); setTimeout(() => removeEventListener('click', swallow, true), 400);
    if (best && best.dataset.nav) { if (best.dataset.nav === view) moveLens(); else nav(best.dataset.nav); } else moveLens();
  };
  addEventListener('pointerup', up); addEventListener('pointercancel', up);
})();
function nav(v, opts) {
  lensPulse();
  view = v; requestAnimationFrame(() => requestAnimationFrame(moveLens)); $$('[data-nav]').forEach(b => b.classList.toggle('on', b.dataset.nav === v)); $('#winctl').hidden = v !== 'files';
  document.body.classList.toggle('mm-full', v === 'mindmap' && window.innerWidth <= 900);
  const m = main(); m.dataset.view = v;
  [...m.children].forEach(c => c.hidden = true);
  const host = (id) => { let e = document.getElementById('v-' + id); if (!e) { e = h('div', { id: 'v-' + id, class: 'view' }); m.append(e); } e.hidden = false; return e; };
  if (v === 'files') { filesHost = host('files'); if (!ws) { ws = createWorkspace(filesHost); ws.init(); } else ws.render(); }
  else if (v === 'mindmap') { mmHost = host('mindmap'); if (!mm) mm = createMindMap(mmHost, { onOpenFolder: e => { openFolderInFiles(e); } }); else mm.fit(); }
  else if (v === 'dashboard') renderDashboard(host('dashboard'), { openRoot: id => openLoc({ type: 'dir', root: id, path: '/' }), openCollection: id => openLoc({ type: 'col', id }), reveal: revealEntry, grant });
  else if (v === 'gallery') renderGallery(host('gallery'));
  else if (v === 'analyzer') renderAnalyzer(host('analyzer'), { reveal: revealEntry, openFolder: e => openFolderInFiles(e) });
  else if (v === 'settings') renderSettings(host('settings'), { remode });
  else if (v === 'search') renderSearch(host('search'), { reveal: revealEntry, initial: opts && opts.q || '' });
}
function openLoc(loc) { nav('files'); ws.openLocation(loc); }
function openFolderInFiles(e) { nav('files'); ws.openLocation({ type: 'dir', root: e.root, path: e.path }); }
function revealEntry(e) { nav('files'); ws.reveal(e); }
async function grant(r) {
  const P = nativePlugin();
  try { if (P) { if (r && r.removable) await P.requestVolumeAccess({ id: r.id }); else await P.requestAllFiles(); await refreshNativeRoots(); } else { await addWebFolder(); } nav('dashboard'); }
  catch (e) { if (e.name !== 'AbortError') toast(e.message || String(e), 'err'); }
}
async function remode(m) {
  if (m === settings.mode) return; await setSetting('mode', m); ws = null; mm && mm.destroy(); mm = null; main().replaceChildren(); await initStorage(); nav('settings'); toast(m === 'demo' ? 'Demo mode' : 'Real storage mode', 'ok');
}

function buildShell() {
  document.body.replaceChildren(
    h('div', { id: 'app' },
      h('aside', { id: 'side', class: 'glass' }, h('div', { class: 'logo' }, h('span', { html: icon('mindmap', 22) }), h('b', {}, 'MindMap'), h('span', { class: 'muted' }, 'Explorer')), ...NAV.map(([id, n, ic]) => h('button', { class: 'nav-b', 'data-nav': id, onclick: () => nav(id) }, h('span', { html: icon(ic, 18) }), h('span', {}, n)))),
      h('header', { id: 'top', class: 'glass' },
        h('span', { class: 'mode-badge', id: 'modeBadge' }), h('button', { class: 'searchbtn', onclick: () => nav('search'), 'aria-label': 'Search' }, h('span', { html: icon('search', 16) }), h('span', {}, 'Search all storage')),
        h('div', { id: 'winctl', hidden: true }, ...[[1, 'single', 'One window'], [2, 'split', 'Two windows'], [4, 'quad', 'Four windows']].map(([n, ic, t]) => h('button', { class: 'ib', 'data-win': n, title: t, 'aria-label': t, html: icon(ic, 18), onclick: () => { ws && ws.setLayout(n); syncWin(); } }))),
        h('button', { class: 'ib', id: 'themeBtn', 'aria-label': 'Toggle theme', onclick: () => setSetting('theme', settings.theme === 'dark' ? 'light' : 'dark') }), h('button', { class: 'ib', id: 'xferBtn', 'aria-label': 'Transfers', onclick: () => $('#xfer').classList.toggle('open') })),
      h('main', { id: 'main' }), h('nav', { id: 'bottom', class: 'glass' }, ...NAV.filter(n => n[0] !== 'analyzer').map(([id, n, ic]) => h('button', { class: 'nav-b', 'data-nav': id, onclick: () => nav(id) }, h('span', { html: icon(ic, 20) }), h('span', {}, n)))),
      h('div', { id: 'xfer', class: 'glass' })));
  const upd = () => { $('#themeBtn').innerHTML = icon(settings.theme === 'dark' ? 'sun' : 'moon', 18); $('#modeBadge').textContent = settings.mode === 'demo' ? 'DEMO DATA' : nativePlugin() ? 'ANDROID' : 'BROWSER'; $('#modeBadge').className = 'mode-badge ' + settings.mode; syncWin(); };
  upd(); renderXfer(); on('settings', upd);
}
function syncWin() { $$('[data-win]').forEach(b => b.classList.toggle('on', +b.dataset.win === (ws ? ws.layout : settings.windows))); }

function showHistory() {
  const rows = history.length ? history.map(j => h('div', { class: 'hist ' + j.status }, h('div', { class: 'xf-t' }, j.label), h('div', { class: 'muted small' }, `${j.op.toUpperCase()} \u00B7 ${j.src} \u2192 ${j.dst} \u00B7 ${new Date(j.at).toLocaleString()}`),
    h('div', { class: 'small ' + (j.status === 'done' ? 'ok-t' : 'err-t') }, j.status === 'done' ? 'Completed' : j.status === 'cancelled' ? 'Cancelled' : j.status === 'interrupted' ? 'Interrupted: ' + j.error : 'Failed: ' + (j.error || j.errors.join('; '))))) : [h('div', { class: 'muted pad' }, 'No transfers yet.')];
  let m; m = modal([h('h3', {}, 'Transfer history'), h('div', { class: 'hist-list' }, ...rows), h('div', { class: 'modal-actions' }, h('button', { class: 'btn primary', onclick: () => m.close() }, 'Close'))]);
}
// ---------- transfers panel ----------
let xraf; function renderXfer() {
  const box = $('#xfer'); if (!box) return; const act = activeTransfers().length;
  $('#xferBtn').innerHTML = icon('download', 18) + (act ? `<i class="dot">${act}</i>` : '');
  box.classList.add('has'); if (act && !box._seen) { box.classList.add('open'); box._seen = 1; } if (!act) box._seen = 0;
  box.replaceChildren(h('div', { class: 'xf-h' }, h('b', {}, 'Transfers'), h('span', { class: 'xf-hb' }, undoStack.length > 0 && h('button', { class: 'btn sm', onclick: () => undoLast() }, 'Undo ' + undoStack[undoStack.length - 1].label.slice(0, 18)), h('button', { class: 'btn sm', onclick: showHistory }, 'History')), h('button', { class: 'ib sm', 'aria-label': 'Close panel', html: icon('x', 14), onclick: () => box.classList.remove('open') })),
    !transfers.length && h('div', { class: 'muted small pad' }, 'No active transfers.'),
    ...transfers.slice(0, 6).map(t => { const pct = Math.min(100, Math.round(t.done / t.total * 100)); const eta = t.speed > 0 ? (t.total - t.done) / t.speed : Infinity;
      return h('div', { class: 'xf ' + t.status }, h('div', { class: 'xf-t' }, t.label), h('div', { class: 'muted small xf-p' }, `${t.op.toUpperCase()} \u00B7 ${t.srcLabel || ''} \u2192 ${t.dstLabel || ''} \u00B7 ${t.nFiles || 1} item(s)`), h('div', { class: 'bar' }, h('i', { style: { width: pct + '%' } })),
        h('div', { class: 'xf-m muted small' }, t.status === 'running' || t.status === 'paused' ? `${pct}% \u00B7 ${t.status === 'paused' ? 'paused' : fmtSize(t.speed) + '/s \u00B7 ' + fmtEta(eta) + ' left'}${t.current ? ' \u00B7 ' + t.current.slice(0, 22) : ''}` : t.status === 'done' ? 'Completed' : t.status === 'cancelled' ? 'Cancelled' + (t.error ? ': ' + t.error : '') : 'Error: ' + (t.error || 'failed')),
        h('div', { class: 'xf-b' }, (t.status === 'running') && h('button', { class: 'ib sm', 'aria-label': 'Pause', html: icon('pause', 14), onclick: () => pauseJob(t) }), t.status === 'paused' && h('button', { class: 'ib sm', 'aria-label': 'Resume', html: icon('play', 14), onclick: () => resumeJob(t) }),
          t.status === 'error' && t.retry && t.failed && t.failed.size > 0 && h('button', { class: 'btn sm', onclick: () => retryJob(t) }, 'Retry failed'), t.dstLoc && t.status !== 'running' && t.status !== 'paused' && h('button', { class: 'btn sm', onclick: () => openLoc({ type: 'dir', root: t.dstLoc.root, path: t.dstLoc.path }) }, 'Open folder'),
          (t.status === 'running' || t.status === 'paused') ? h('button', { class: 'ib sm', 'aria-label': 'Cancel', html: icon('x', 14), onclick: () => cancelJob(t) }) : h('button', { class: 'ib sm', 'aria-label': 'Dismiss', html: icon('x', 14), onclick: () => dismissJob(t) })));
    }));
}
on('transfers', () => { cancelAnimationFrame(xraf); xraf = requestAnimationFrame(renderXfer); });

// ---------- back navigation ----------
function handleBack() {
  const vw = $('.viewer'); if (vw) { vw.querySelector('.vw-bar .ib').click(); return true; }
  const mb = $$('.modal-bg').pop(); if (mb) { mb.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); return true; }
  const cx = $('.ctx'); if (cx) { cx.remove(); return true; }
  if ($('#xfer.open')) { $('#xfer').classList.remove('open'); return true; }
  if (view === 'files' && ws && ws.goBack()) return true;
  if (view !== 'dashboard') { nav('dashboard'); return true; } return false;
}
window.__mmBack = handleBack;

async function chooseMode() {
  if (nativePlugin()) return setSetting('mode', 'device');
  return new Promise(res => {
    const pick = async m => { await setSetting('mode', m); mdl.close(); res(); };
    const mdl = modal([h('h3', {}, 'Welcome to MindMap Explorer'), h('div', { class: 'modal-body' }, 'Choose what to browse. A website cannot access Android storage directly; the installed Android app can.'),
      h('div', { class: 'modal-actions col' }, h('button', { class: 'btn primary', onclick: () => pick('demo') }, 'Try with demo data (all features)'), window.showDirectoryPicker && h('button', { class: 'btn', onclick: () => pick('device') }, 'Open real folders from this device'))], { onClose: v => v === null && pick('demo') });
  });
}

// Android: first-run / missing-permission screen. Shown until "All files access" is granted; re-checked whenever the app returns to the foreground.
async function permissionGate(P) {
  const granted = async () => { try { return !!(await P.hasAllFiles()).granted; } catch { return false; } };
  if (await granted()) return;
  const el = h('div', { class: 'perm-gate' }, h('div', { class: 'pg-card glass' },
    h('div', { class: 'pg-ic', html: icon('hdd', 44) }), h('h2', {}, 'Allow access to your files'),
    h('p', { class: 'muted' }, 'MindMap Explorer needs permission to read and manage the files on your phone, so it can show your real folders, photos, videos and USB drives. Nothing leaves your device.'),
    h('p', { class: 'muted small' }, 'Tap the button, then switch on "Allow access to manage all files" on the Android screen and come back.'),
    h('button', { class: 'btn primary', id: 'pgBtn', onclick: async () => { try { await P.requestAllFiles(); } catch (e) { toast(e.message || 'Could not open the permission screen', 'err'); } } }, 'Allow access'),
    h('div', { class: 'muted small', id: 'pgNote' }, '')));
  document.body.append(el);
  await new Promise(res => {
    const check = async () => { if (await granted()) { clearInterval(iv); document.removeEventListener('visibilitychange', check); el.remove(); await refreshNativeRoots(); res(); } };
    const iv = setInterval(check, 1500); document.addEventListener('visibilitychange', check);
    const A = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.App; A && A.addListener && A.addListener('appStateChange', st => { if (st.isActive) check(); });
  });
}
async function boot() {
  await loadSettings(); buildShell();
  const NP = nativePlugin();
  if (NP) { if (settings.mode !== 'device') await setSetting('mode', 'device'); } // the Android app never uses demo data
  else if (!settings.mode) await chooseMode();
  await initStorage(); initUSB(); recoverInterrupted();
  if (NP) await permissionGate(NP);
  on('usb', e => { if (e.detail.attached && settings.usbAutoOpen && mm) mm.relayout(); });
  const Cap = window.Capacitor; if (Cap && Cap.Plugins && Cap.Plugins.App) Cap.Plugins.App.addListener('backButton', () => { if (!handleBack()) Cap.Plugins.App.exitApp(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') handleBack(); });
  if (settings.defaultRoot !== 'dashboard' && getFS(settings.defaultRoot)) nav('files'); else nav('dashboard');
  initOTA();
  window.__mm = { nav, get ws() { return ws; }, get mm() { return mm; }, roots, demoPlug };
}
boot();
