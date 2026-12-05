// File operations: clipboard, copy/move with conflict handling and progress, delete/trash, rename, zip, share.
import { nativePlugin, ref, joinPath, baseName, parentPath, Ctl, zipBlobs, unzipBlob, tarBlobs, untarBlob, simulate, MockFS, NativeFS } from './fs.js';
import { h, toast, modal, confirmDialog, promptDialog, uid, sleep, kindOf, fmtSize, fmtDate, extOf } from './util.js';
import { emit, meta, settings } from './state.js';
import { getFS, TRASH_DIR, trashRecords, invalidateIndex, ensurePermission } from './storage-manager.js';

export const clipboard = { mode: null, items: [] }; // items are entries
export function setClipboard(mode, entries) { clipboard.mode = mode; clipboard.items = entries.map(e => ({ ...e })); emit('clipboard'); }
export function clearClipboard() { clipboard.mode = null; clipboard.items = []; emit('clipboard'); }

// ---------- transfers ----------
export const transfers = [];
export const activeTransfers = () => transfers.filter(t => t.status === 'running' || t.status === 'paused');
let keepOn = false;
const touch = () => {
  emit('transfers');
  const n = transfers.filter(t => t.status === 'running' || t.status === 'paused').length, P = nativePlugin();
  if (P && P.keepAlive && (n > 0) !== keepOn) { keepOn = n > 0; P.keepAlive({ on: keepOn, text: keepOn ? n + ' transfer(s) in progress' : '' }).catch(() => { keepOn = !keepOn; }); }
};
export function cancelTransfersFor(rootId, reason) {
  let n = 0; for (const t of activeTransfers()) if (t.roots.includes(rootId)) { t.ctl.cancelled = true; t.reason = reason; n++; } return n;
}
function newJob(label, op, roots, total) {
  const t = { id: uid(), label, op, roots, total, done: 0, speed: 0, status: 'running', ctl: new Ctl(), t0: performance.now(), win: [], errors: [], current: '' };
  transfers.unshift(t); touch(); return t;
}
function progress(job, delta) {
  job.done = Math.min(job.total, job.done + delta); const now = performance.now(); job.win.push([now, job.done]);
  while (job.win.length > 2 && now - job.win[0][0] > 2000) job.win.shift();
  const a = job.win[0], b = job.win[job.win.length - 1]; job.speed = b[0] > a[0] ? (b[1] - a[1]) / ((b[0] - a[0]) / 1000) : job.speed;
  touch();
}
export const pauseJob = t => { t.ctl.paused = true; t.status = 'paused'; touch(); };
export const resumeJob = t => { t.ctl.paused = false; t.status = 'running'; t.win = []; touch(); };
export const cancelJob = t => { t.ctl.cancelled = true; t.ctl.paused = false; touch(); };
export const dismissJob = t => { const i = transfers.indexOf(t); if (i >= 0) transfers.splice(i, 1); touch(); };
// ---------- history, journal (interrupted-operation recovery), undo ----------
export const history = []; // finished jobs, newest first (persisted)
const journal = new Map();
async function saveJournal() { try { await meta.set('xferActive', [...journal.values()]); } catch {} }
async function pushHistory(job) {
  history.unshift({ id: job.id, label: job.label, op: job.op, status: job.status, error: job.error || '', files: job.nFiles || 0, errors: job.errors.slice(0, 5), src: job.srcLabel || '', dst: job.dstLabel || '', at: Date.now() });
  history.length = Math.min(history.length, 100); try { await meta.set('xferHistory', history); } catch {}
}
export async function loadHistory() { history.splice(0, history.length, ...(await meta.get('xferHistory', []))); }
// call once at start: anything still marked active when the app died was interrupted; report it, never pretend it finished
export async function recoverInterrupted() {
  await loadHistory(); const left = await meta.get('xferActive', []); if (!left.length) return;
  for (const j of left) history.unshift({ id: j.id, label: j.label, op: j.op, status: 'interrupted', error: 'The app was closed or stopped before this finished. Check the destination for partial files.', files: 0, errors: [], src: j.srcLabel || '', dst: j.dstLabel || '', at: Date.now() });
  await meta.set('xferHistory', history); await meta.set('xferActive', []);
  toast(`${left.length} transfer(s) were interrupted last time. See Transfers > History.`, 'err', 7000);
}
export const undoStack = [];
const pushUndo = (label, undo) => { undoStack.push({ label, undo }); if (undoStack.length > 50) undoStack.shift(); emit('undo'); };
export async function undoLast() {
  const u = undoStack.pop(); if (!u) return toast('Nothing to undo.', 'info'); emit('undo');
  try { await u.undo(); invalidateIndex(); emit('changed', { roots: [] }); toast('Undid: ' + u.label, 'ok'); } catch (e) { toast(`Could not undo "${u.label}": ${e.message}`, 'err', 5000); }
}
export const retryJob = job => { if (!job.retry) return; dismissJob(job); job.retry(); };
async function finish(job, fn) {
  journal.set(job.id, { id: job.id, label: job.label, op: job.op, srcLabel: job.srcLabel, dstLabel: job.dstLabel }); saveJournal();
  try { await fn(); job.status = job.errors.length ? 'error' : 'done'; if (job.errors.length) job.error = job.errors.slice(0, 3).join('; '); job.done = job.total; }
  catch (e) { if (e.message === 'cancelled') { job.status = 'cancelled'; job.error = job.reason || ''; } else { job.status = 'error'; job.error = e.message || String(e); } }
  journal.delete(job.id); saveJournal(); pushHistory(job);
  touch(); invalidateIndex(); emit('changed', { roots: job.roots });
  if (job.status === 'done') setTimeout(() => dismissJob(job), 6000);
}

// ---------- helpers ----------
async function sizeOf(e) { if (!e.isDir) return e.size; let s = 0; await e.fs.walk(e.path, x => { if (!x.isDir) s += x.size; }); return s; }
async function uniqueName(fs, dir, name) {
  const taken = new Set((await fs.list(dir)).map(x => x.name)); if (!taken.has(name)) return name;
  const i = name.lastIndexOf('.'), base = i > 0 ? name.slice(0, i) : name, ext = i > 0 ? name.slice(i) : '';
  for (let n = 1; ; n++) { const c = `${base} (${n})${ext}`; if (!taken.has(c)) return c; }
}
export function validName(n) {
  if (!n || !n.trim()) return 'Name cannot be empty.'; if (/[\/\\]/.test(n)) return 'Name cannot contain / or \\.'; if (n === '.' || n === '..') return 'Invalid name.'; if (n.length > 200) return 'Name is too long.'; return null;
}
function askConflict(name, isDir, ex, inc) {
  return new Promise(res => {
    let m; const all = h('input', { type: 'checkbox', id: 'cf-all' }); const done = (v, extra = {}) => { m.close(); res({ v, all: all.checked, ...extra }); };
    const info = (t, e) => h('div', { class: 'cmp-col' }, h('b', {}, t), h('div', {}, e.isDir ? 'Folder' : fmtSize(e.size)), h('div', { class: 'muted small' }, e.mtime ? fmtDate(e.mtime) : 'Date unknown'));
    const cmp = h('div', { class: 'cmp', hidden: true }, info('Existing', ex), info('Incoming', inc));
    const verdict = !ex.isDir && !inc.isDir ? (ex.size === inc.size && ex.mtime === inc.mtime ? 'Same size and date: probably identical.' : inc.mtime > ex.mtime ? 'Incoming is newer.' : inc.mtime && inc.mtime < ex.mtime ? 'Existing is newer.' : '') : '';
    m = modal([h('h3', {}, 'Name already exists'), h('div', { class: 'modal-body' }, `A ${isDir ? 'folder' : 'file'} named "${name}" is already in this location. Nothing is overwritten unless you choose Replace.`), cmp,
      h('label', { class: 'chk' }, all, ' Apply to all remaining conflicts'),
      h('div', { class: 'modal-actions col' }, h('button', { class: 'btn', onclick: () => { cmp.hidden = !cmp.hidden; if (verdict && !cmp.querySelector('.cmp-v')) cmp.append(h('div', { class: 'cmp-v muted small' }, verdict)); } }, 'Compare'),
        h('button', { class: 'btn', onclick: () => done('skip') }, 'Skip'), h('button', { class: 'btn', onclick: () => done('both') }, 'Keep both'),
        h('button', { class: 'btn', onclick: async () => { const n = await promptDialog('Rename incoming item', name, { ok: 'Use this name' }); if (n && !validName(n)) done('rename', { newName: n }); } }, 'Rename incoming'),
        h('button', { class: 'btn danger', onclick: () => done('replace') }, 'Replace'))], { onClose: v => v === null && res({ v: 'skip', all: false }) });
  });
}

async function copyFile(src, dstFS, dstDir, name, job) {
  const cb = { onProgress: (() => { let last = 0; return b => { progress(job, b - last); last = b; }; })(), ctl: job.ctl };
  if (src.fs === dstFS && src.fs.copy) return src.fs.copy(src.path, dstDir, name, cb);
  if (src.fs instanceof NativeFS && dstFS instanceof NativeFS) return src.fs.nativeXfer('copy', src.path, dstDir, name, cb.onProgress, job.ctl);
  if (src.fs instanceof MockFS && dstFS instanceof MockFS) { await simulate(src.size, cb.onProgress, job.ctl); const n = src.fs._node(src.path); const c = src.fs.copyNode(src.fs, src.path, '/', '__tmp__'); src.fs._node('/').children.delete('__tmp__'); c.name = name; dstFS._node(dstDir).children.set(name, c); return joinPath(dstDir, name); }
  const blob = await src.fs.readBlob(src.path); await job.ctl.gate();
  return dstFS.writeBlob(dstDir, name, blob, { ...cb, nominal: src.size });
}
async function copyTree(src, dstFS, dstDir, name, job) {
  job.current = src.name; touch(); await job.ctl.gate();
  if (!src.isDir) return copyFile(src, dstFS, dstDir, name, job);
  if (src.fs === dstFS && (dstDir === src.path || (dstDir + '/').startsWith(src.path + '/'))) throw new Error('Cannot copy a folder into itself.');
  const nd = await dstFS.mkdir(dstDir, name);
  for (const c of await src.fs.list(src.path)) { if (c.name === TRASH_DIR) continue; await copyTree(c, dstFS, nd, c.name, job); }
  return nd;
}
async function removeEntry(e) { await e.fs.remove(e.path); }

async function verifyCopy(src, dstFS, dstDir, name) {
  const got = (await dstFS.list(dstDir)).find(x => x.name === name); if (!got) throw new Error('Copy could not be verified: destination item is missing');
  if (!src.isDir && !dstFS.mock && got.size !== src.size) throw new Error(`Copy verification failed: size ${fmtSize(got.size)} does not match ${fmtSize(src.size)}`);
  if (src.isDir) { const a = (await src.fs.list(src.path)).filter(c => c.name !== TRASH_DIR).length, b = (await dstFS.list(got.path)).length; if (a !== b) throw new Error('Copy verification failed: folder contents differ'); }
}
// copy or move `entries` into dstRoot:dstDir
export async function transferEntries(entries, mode, dstRoot, dstDir) {
  const dstFS = getFS(dstRoot); if (!dstFS) return toast('Destination storage is not available.', 'err');
  try { await ensurePermission(dstFS); } catch (e) { return toast(e.message, 'err'); }
  entries = entries.map(e => ({ ...e, fs: getFS(e.root) })).filter(e => e.fs);
  if (!entries.length) return toast('Nothing to ' + mode + '.', 'info');
  for (const e of entries) if (e.fs === dstFS && e.isDir && (dstDir === e.path || (dstDir + '/').startsWith(e.path + '/'))) return toast(`Cannot ${mode} "${e.name}" into itself.`, 'err');
  if (mode === 'move' && entries.every(e => e.fs === dstFS && parentPath(e.path) === dstDir)) return toast('Already in this folder.', 'info');
  const existing = new Map((await dstFS.list(dstDir)).map(x => [x.name, x])); const names = new Set(existing.keys()); let policy = null; const plan = [];
  for (const e of entries) {
    if (mode === 'move' && e.fs === dstFS && parentPath(e.path) === dstDir) continue;
    let name = e.name, action = 'go';
    if (names.has(name)) {
      let v = policy, nn = null; if (!v) { const r = await askConflict(name, e.isDir, existing.get(name), e); v = r.v; nn = r.newName; if (r.all && v !== 'rename') policy = v; }
      if (v === 'skip') continue; if (v === 'both') { name = await uniqueName(dstFS, dstDir, name); } else if (v === 'rename') { name = nn; if (names.has(name)) name = await uniqueName(dstFS, dstDir, name); } else action = 'replace';
    }
    plan.push({ e, name, action });
  }
  if (!plan.length) return;
  const total = (await Promise.all(plan.map(p => sizeOf(p.e)))).reduce((a, b) => a + b, 0);
  const sameVol = plan.every(p => p.e.fs === dstFS);
  if (!(mode === 'move' && sameVol)) { // copy, or move across storage: needs room at the destination
    try { const st = await dstFS.stats(); if (st && st.free != null) { const need = total; if (st.free < need) return toast(`Not enough space on ${dstFS.name}: need ${fmtSize(need)}, only ${fmtSize(st.free)} free. Nothing was copied.`, 'err', 6000); } } catch { /* stats unavailable: the write itself will fail safely */ }
  }
  const roots = [...new Set([...plan.map(p => p.e.root), dstRoot])];
  const label = `${mode === 'move' ? 'Moving' : 'Copying'} ${plan.length === 1 ? plan[0].e.name : plan.length + ' items'} to ${dstFS.name}`;
  const job = newJob(label, mode, roots, Math.max(total, 1));
  job.nFiles = plan.length; job.srcLabel = (plan[0].e.fs.name || '') + ':' + parentPath(plan[0].e.path); job.dstLabel = dstFS.name + ':' + dstDir; job.dstLoc = { root: dstRoot, path: dstDir };
  const doneMoves = [], created = [], skippedSources = [];
  job.retry = () => transferEntries(plan.filter(p => job.failed && job.failed.has(p.e.ref)).map(p => p.e), mode, dstRoot, dstDir);
  job.failed = new Set();
  finish(job, async () => {
    for (const p of plan) {
      job.ctl.cancelled && (() => { throw new Error('cancelled'); })();
      let tmpName = null, tmpPath = null;
      try {
        // never delete the existing item first: write the new one beside it, verify it, then swap
        const target = p.action === 'replace' ? (tmpName = await uniqueName(dstFS, dstDir, '.incoming_' + p.name)) : p.name;
        if (!await p.e.fs.exists(parentPath(p.e.path), p.e.name).catch(() => false)) throw new Error('Source file is no longer available');
        let newPath;
        if (mode === 'move' && p.e.fs === dstFS && dstFS.moveInside && p.action !== 'replace') { newPath = await dstFS.moveInside(p.e.path, dstDir, p.name); progress(job, p.e.isDir ? 0 : p.e.size); doneMoves.push({ from: p.e, to: newPath || joinPath(dstDir, p.name), fs: dstFS }); continue; }
        newPath = await copyTree(p.e, dstFS, dstDir, target, job);
        await verifyCopy(p.e, dstFS, dstDir, target); // never report success before the write is checked
        if (p.action === 'replace') { const ex = (await dstFS.list(dstDir)).find(x => x.name === p.name); if (ex) await dstFS.remove(ex.path); await dstFS.rename(joinPath(dstDir, tmpName), p.name); tmpName = null; }
        created.push({ fs: dstFS, path: joinPath(dstDir, p.name), replaced: p.action === 'replace' });
        if (mode === 'move') await removeEntry(p.e); // only after the full copy was verified
      } catch (err) {
        if (tmpName) { try { await dstFS.remove(joinPath(dstDir, tmpName)); } catch {} }
        if (err.message === 'cancelled') throw err; job.failed.add(p.e.ref); job.errors.push(`${p.e.name}: ${err.message}`);
      }
    }
    if (mode === 'move' && doneMoves.length && !created.length) pushUndo(`Move ${doneMoves.length} item(s)`, async () => { for (const m of doneMoves.reverse()) await m.fs.moveInside(m.to, parentPath(m.from.path), m.from.name); });
    else if (mode === 'copy' && created.some(c => !c.replaced)) pushUndo(`Copy of ${created.length} item(s)`, async () => { for (const c of created.filter(c => !c.replaced)) await c.fs.remove(c.path); });
  });
  return job;
}
export const pasteInto = (root, dir) => {
  if (!clipboard.items.length) return toast('Clipboard is empty.', 'info');
  const mode = clipboard.mode === 'cut' ? 'move' : 'copy', items = clipboard.items.slice();
  const p = transferEntries(items, mode, root, dir); if (mode === 'move') clearClipboard(); return p;
};

// ---------- create / rename / duplicate ----------
export async function createFolder(root, dir) {
  const name = await promptDialog('New folder', 'New folder', { ok: 'Create' }); if (!name) return;
  const bad = validName(name); if (bad) return toast(bad, 'err');
  try { const np = await getFS(root).mkdir(dir, name); pushUndo('Create folder ' + name, () => getFS(root).remove(np || joinPath(dir, name))); done(root); toast('Folder created', 'ok'); } catch (e) { toast(e.message, 'err'); }
}
export async function createFile(root, dir) {
  const name = await promptDialog('New file', 'untitled.txt', { ok: 'Create' }); if (!name) return;
  const bad = validName(name); if (bad) return toast(bad, 'err');
  try { await getFS(root).createFile(dir, name, ''); done(root); toast('File created', 'ok'); } catch (e) { toast(e.message, 'err'); }
}
export async function renameEntry(e) {
  const name = await promptDialog('Rename', e.name, { ok: 'Rename' }); if (!name || name === e.name) return false;
  const bad = validName(name); if (bad) { toast(bad, 'err'); return false; }
  try { const np = await getFS(e.root).rename(e.path, name); pushUndo(`Rename ${e.name}`, () => getFS(e.root).rename(np || joinPath(parentPath(e.path), name), e.name)); done(e.root); toast('Renamed', 'ok'); return true; } catch (err) { toast(err.message, 'err'); return false; }
}
// duplicate with a unique name (no conflict dialog)
export async function duplicate(entries) {
  const fs0 = entries.length ? getFS(entries[0].root) : null; if (!fs0) return;
  for (const e of entries) {
    const fs = getFS(e.root), dir = parentPath(e.path), i = e.name.lastIndexOf('.'), base = i > 0 && !e.isDir ? e.name.slice(0, i) : e.name, ext = i > 0 && !e.isDir ? e.name.slice(i) : '';
    const name = await uniqueName(fs, dir, `${base} copy${ext}`); const job = newJob(`Duplicating ${e.name}`, 'copy', [e.root], Math.max(await sizeOf({ ...e, fs }), 1));
    finish(job, () => copyTree({ ...e, fs }, fs, dir, name, job));
  }
}

// ---------- delete / trash ----------
async function trashDirFor(fs) {
  const items = await fs.list('/'); const ex = items.find(x => x.name === TRASH_DIR); return ex ? ex.path : fs.mkdir('/', TRASH_DIR);
}
export async function deleteEntries(entries, { permanent = false, inTrash = false } = {}) {
  if (!entries.length) return;
  const many = entries.length > 1, label = many ? `${entries.length} items` : `"${entries[0].name}"`;
  const hard = permanent || inTrash;
  const ok = await confirmDialog(hard ? 'Delete permanently?' : 'Move to Trash?', hard ? `${label} will be deleted forever. This cannot be undone.` : `${label} will be moved to Trash. You can restore it later.`, { ok: hard ? 'Delete forever' : 'Move to Trash', danger: true });
  if (!ok) return false;
  const recs = await trashRecords(); let n = 0; const t0 = Date.now();
  for (const e0 of entries) {
    const e = { ...e0, fs: getFS(e0.root) }; if (!e.fs) continue;
    try {
      if (inTrash) { await e.fs.remove(e.path); const i = recs.findIndex(r => r.id === e.trashRec.id); if (i >= 0) recs.splice(i, 1); }
      else if (hard) await e.fs.remove(e.path);
      else {
        const td = await trashDirFor(e.fs), id = uid(), tn = id + '_' + e.name;
        if (e.fs.moveInside) await e.fs.moveInside(e.path, td, tn); else { const job = newJob('Moving to Trash: ' + e.name, 'move', [e.root], Math.max(await sizeOf(e), 1)); await copyTree(e, e.fs, td, tn, job); await e.fs.remove(e.path); job.status = 'done'; dismissJob(job); }
        recs.push({ id, root: e.root, trashDir: td, trashName: tn, name: e.name, origPath: e.path, isDir: e.isDir, size: e.size, deletedAt: Date.now() });
      }
      n++;
    } catch (err) { toast(`Could not delete ${e.name}: ${err.message}`, 'err'); }
  }
  await meta.set('trash', recs); done(entries[0].root); if (n) toast(hard ? `${n} deleted` : `${n} moved to Trash`, 'ok');
  if (n && !hard) { const ids = new Set(recs.filter(r => r.deletedAt >= t0).map(r => r.id)); pushUndo(`Move ${n} item(s) to Trash`, async () => { const rr = (await trashRecords()).filter(r => ids.has(r.id)); await restoreEntries(rr.map(r => ({ trashRec: r, name: r.name, isDir: r.isDir, size: r.size, root: r.root, path: joinPath(r.trashDir, r.trashName) })), true); }); }
  return true;
}
export async function restoreEntries(entries, quiet) {
  const recs = await trashRecords();
  for (const e of entries) {
    const r = e.trashRec, fs = getFS(r.root); if (!fs) continue;
    try {
      let dest = parentPath(r.origPath); try { await fs.list(dest); } catch { dest = '/'; }
      const name = await uniqueName(fs, dest, r.name); const tp = joinPath(r.trashDir, r.trashName);
      if (fs.moveInside) await fs.moveInside(tp, dest, name); else { const ent = { ...e, fs, path: tp }; const job = newJob('Restoring ' + r.name, 'move', [r.root], Math.max(await sizeOf(ent), 1)); await copyTree(ent, fs, dest, name, job); await fs.remove(tp); dismissJob(job); }
      recs.splice(recs.findIndex(x => x.id === r.id), 1); if (!quiet) toast(`Restored ${r.name}`, 'ok');
    } catch (err) { toast(`Could not restore ${r.name}: ${err.message}`, 'err'); }
  }
  await meta.set('trash', recs); done(entries[0].root);
}
export async function emptyTrash(entries) { return deleteEntries(entries, { inTrash: true }); }
function done(root) { invalidateIndex(); emit('changed', { roots: [root] }); }

// ---------- zip ----------
async function collectFiles(e, prefix, out) {
  if (!e.isDir) { out.push({ e, path: prefix + e.name }); return; }
  for (const c of await e.fs.list(e.path)) await collectFiles({ ...c, fs: e.fs }, prefix + e.name + '/', out);
}
export async function zipEntries(entries, root, dir, opts = {}) {
  const { level = 6, format = 'zip' } = opts;
  const fs = getFS(root), files = []; for (const e of entries) await collectFiles({ ...e, fs: getFS(e.root) }, '', files);
  if (!files.length) return toast('Nothing to compress (folders are empty).', 'info');
  const base = entries.length === 1 ? entries[0].name.replace(/\.[^.]+$/, '') : 'Archive'; const ext = format === 'zip' ? '.zip' : format === 'tar.gz' ? '.tar.gz' : '.tar'; const name = await uniqueName(fs, dir, base + ext);
  const total = files.reduce((a, f) => a + f.e.size, 0), job = newJob(`Compressing ${entries.length === 1 ? entries[0].name : entries.length + ' items'}`, 'zip', [...new Set([root, ...entries.map(e => e.root)])], Math.max(total, 1));
  finish(job, async () => {
    const parts = []; for (const f of files) { await job.ctl.gate(); job.current = f.e.name; parts.push({ path: f.path, blob: await f.e.fs.readBlob(f.e.path) }); progress(job, f.e.size * .8); }
    const blob = format === 'zip' ? await zipBlobs(parts, level) : await tarBlobs(parts, format === 'tar.gz'); await fs.writeBlob(dir, name, blob, { onProgress: () => {}, ctl: job.ctl, nominal: Math.max(blob.size, 1) }); progress(job, job.total);
  });
}
export async function extractZip(e, dirOverride) {
  const low = e.name.toLowerCase(), isTar = /\.(tar|tar\.gz|tgz)$/.test(low), isGz = /\.(tar\.gz|tgz)$/.test(low);
  if (/\.(7z|rar)$/.test(low)) return toast('7z and RAR extraction is not supported in this build. ZIP, TAR and TAR.GZ are.', 'err', 5000);
  if (!isTar && !/\.zip$/.test(low)) return toast('Unknown archive type.', 'err');
  const fs = getFS(e.root), dir = dirOverride || parentPath(e.path), folder = await uniqueName(fs, dir, e.name.replace(/\.(zip|tar\.gz|tgz|tar)$/i, ''));
  const job = newJob('Extracting ' + e.name, 'extract', [e.root], Math.max(e.size, 1));
  finish(job, async () => {
    const entries = isTar ? await untarBlob(await fs.readBlob(e.path), isGz) : await unzipBlob(await fs.readBlob(e.path)); const root = await fs.mkdir(dir, folder); const made = new Map([['', root]]);
    const ensure = async parts => { let acc = '', cur = root; for (const p of parts) { acc += '/' + p; if (!made.has(acc)) made.set(acc, await fs.mkdir(cur, p)); cur = made.get(acc); } return cur; };
    let i = 0; for (const f of entries) {
      await job.ctl.gate(); const segs = f.path.split('/').filter(Boolean); const nm = segs.pop(); job.current = nm; const d = await ensure(segs);
      await fs.writeBlob(d, nm, f.blob, { ctl: job.ctl }); progress(job, e.size / Math.max(entries.length, 1)); i++;
    }
  });
}

// ---------- share ----------
export async function shareEntries(entries) {
  const fs = getFS(entries[0].root);
  try {
    if (fs.share) return await fs.share(entries);
    const files = []; for (const e of entries.filter(x => !x.isDir)) { const b = await getFS(e.root).readBlob(e.path); files.push(new File([b], e.name, { type: b.type })); }
    if (!files.length) return toast('Folders cannot be shared. Select files.', 'info');
    if (navigator.canShare && navigator.canShare({ files })) await navigator.share({ files });
    else { for (const f of files) { const a = h('a', { href: URL.createObjectURL(f), download: f.name }); document.body.append(a); a.click(); a.remove(); } toast('Sharing is not supported here, downloaded instead.', 'info'); }
  } catch (e) { if (e.name !== 'AbortError') toast('Share failed: ' + e.message, 'err'); }
}

// ---------- selection helpers ----------
export const invertSelection = (items, sel) => new Set(items.filter(e => !sel.has(e.ref)).map(e => e.ref));
export const selectByKind = (items, kind) => new Set(items.filter(e => e.kind === kind).map(e => e.ref));
export const selectByExt = (items, ext) => new Set(items.filter(e => !e.isDir && e.ext === ext.replace(/^\./, '').toLowerCase()).map(e => e.ref));

// ---------- batch rename ----------
export async function batchRename(entries) {
  if (entries.length < 2) return renameEntry(entries[0]);
  return new Promise(res => {
    let m; const pat = h('input', { class: 'input', value: 'File {n}', 'aria-label': 'Name pattern' }), start = h('input', { class: 'input sm', type: 'number', value: '1', style: { width: '80px' } }), find = h('input', { class: 'input', placeholder: 'Find (optional)' }), repl = h('input', { class: 'input', placeholder: 'Replace with' });
    const mode = h('select', { class: 'input sm' }, h('option', { value: 'pattern' }, 'Pattern'), h('option', { value: 'replace' }, 'Find and replace'));
    const prev = h('div', { class: 'rn-prev small' });
    const names = () => entries.map((e, i) => { const dot = !e.isDir && e.name.lastIndexOf('.') > 0 ? e.name.lastIndexOf('.') : -1, base = dot > 0 ? e.name.slice(0, dot) : e.name, ext = dot > 0 ? e.name.slice(dot) : '';
      if (mode.value === 'replace') return (find.value ? base.split(find.value).join(repl.value) : base) + ext;
      return pat.value.replace('{n}', String((+start.value || 1) + i).padStart(String(entries.length + (+start.value || 1)).length, '0')).replace('{name}', base) + ext; });
    const problems = ns => { const seen = new Set(), out = []; ns.forEach((n, i) => { const bad = validName(n); if (bad) out.push(`${entries[i].name}: ${bad}`); else if (seen.has(n)) out.push(`Duplicate name: ${n}`); seen.add(n); }); return out; };
    const upd = () => { const ns = names(), pr = problems(ns); prev.replaceChildren(...ns.slice(0, 6).map((n, i) => h('div', {}, entries[i].name + '  \u2192  ' + n)), entries.length > 6 ? h('div', { class: 'muted' }, `+ ${entries.length - 6} more`) : '', ...pr.slice(0, 3).map(t => h('div', { class: 'err-t' }, t))); ok.disabled = pr.length > 0; };
    [pat, start, find, repl, mode].forEach(x => x.addEventListener('input', upd));
    const ok = h('button', { class: 'btn primary', onclick: async () => {
      const ns = names(), fs = getFS(entries[0].root); const done = []; let fail = 0;
      for (let i = 0; i < entries.length; i++) { if (ns[i] === entries[i].name) continue; try { if (await getFS(entries[i].root).exists(parentPath(entries[i].path), ns[i])) throw new Error('"' + ns[i] + '" already exists'); const np = await getFS(entries[i].root).rename(entries[i].path, ns[i]); done.push({ e: entries[i], np: np || joinPath(parentPath(entries[i].path), ns[i]), nn: ns[i] }); } catch (err) { fail++; toast(`${entries[i].name}: ${err.message}`, 'err'); } }
      if (done.length) pushUndo(`Rename ${done.length} items`, async () => { for (const d of done.reverse()) await getFS(d.e.root).rename(d.np, d.e.name); });
      m.close(); done.length && toast(`Renamed ${done.length} item(s)` + (fail ? `, ${fail} failed` : ''), fail ? 'err' : 'ok'); invalidateIndex(); emit('changed', { roots: [entries[0].root] }); res(true); } }, 'Rename all');
    m = modal([h('h3', {}, `Rename ${entries.length} items`), h('label', { class: 'muted small' }, 'Mode'), mode, h('label', { class: 'muted small' }, 'Pattern: {n} = number, {name} = original name'), pat, h('div', { class: 'row-btns' }, h('span', { class: 'muted small' }, 'Start at'), start), find, repl, prev,
      h('div', { class: 'modal-actions' }, h('button', { class: 'btn', onclick: () => { m.close(); res(false); } }, 'Cancel'), ok)], { onClose: v => v === null && res(false) });
    upd();
  });
}

// ---------- folder size + properties ----------
export async function folderSize(e) {
  const fs = getFS(e.root); let size = 0, files = 0, dirs = 0; await fs.walk(e.path, x => { if (x.isDir) dirs++; else { files++; size += x.size; } }); return { size, files, dirs };
}
export async function showProperties(entries) {
  const rows = []; const add = (k, v) => v != null && v !== '' && rows.push(h('div', { class: 'pr-row' }, h('span', { class: 'muted' }, k), h('span', { class: 'pr-v' }, String(v))));
  const body = h('div', { class: 'props' }); let m;
  const copyPath = h('button', { class: 'btn sm', onclick: async () => { const t = entries.map(x => x.path).join('\n'); try { await navigator.clipboard.writeText(t); toast('Path copied', 'ok', 1500); } catch { toast(t, 'info', 6000); } } }, 'Copy path');
  m = modal([h('h3', {}, entries.length === 1 ? 'Properties' : `Properties (${entries.length} items)`), body, h('div', { class: 'modal-actions' }, copyPath, h('button', { class: 'btn', onclick: () => shareEntries(entries) }, 'Share'), h('button', { class: 'btn primary', onclick: () => m.close() }, 'Close'))]);
  body.append(h('div', { class: 'spinner' }));
  try {
    if (entries.length > 1) {
      let size = 0, files = 0, dirs = 0; for (const e of entries) { if (e.isDir) { const r = await folderSize(e); size += r.size; files += r.files; dirs += r.dirs + 1; } else { size += e.size; files++; } }
      add('Items', entries.length); add('Total files', files); add('Total folders', dirs); add('Combined size', fmtSize(size) + ` (${size.toLocaleString()} bytes)`);
    } else {
      const e = entries[0], fs = getFS(e.root); let mt = {}; try { mt = (await fs.meta(e)) || {}; } catch {}
      add('Name', e.name); if (!e.isDir) add('Extension', e.ext || 'none'); add('Location', e.path); add('Storage', fs.name); add('Type', e.isDir ? 'Folder' : (e.kind[0].toUpperCase() + e.kind.slice(1)));
      add('MIME type', e.isDir ? 'inode/directory' : (mt.mime || guessMime(e)));
      if (e.isDir) { const r = await folderSize(e); add('Size', fmtSize(r.size) + ` (${r.size.toLocaleString()} bytes)`); add('Contains', `${r.files} files, ${r.dirs} folders`); } else add('Size', fmtSize(e.size) + ` (${e.size.toLocaleString()} bytes)`);
      add('Created', mt.created ? fmtDate(mt.created) : 'Not available on this storage'); add('Modified', e.mtime ? fmtDate(e.mtime) : 'Unknown'); add('Last accessed', mt.accessed ? fmtDate(mt.accessed) : 'Not available on this storage');
      const w = mt.w || e.w, hh = mt.h || e.h, dur = mt.dur ?? e.dur;
      if (e.kind === 'image' && w) add('Dimensions', `${w} \u00D7 ${hh}`); if (e.kind === 'video') { if (w) add('Resolution', `${w} \u00D7 ${hh}`); if (dur != null) add('Duration', fmtDurP(dur)); } if (e.kind === 'audio' && dur != null) add('Duration', fmtDurP(dur));
    }
  } catch (err) { add('Error', err.message); }
  body.replaceChildren(...rows);
}
const fmtDurP = s => { s = Math.round(s); const m = Math.floor(s / 60); return `${m}:${String(s % 60).padStart(2, '0')}`; };
const MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', mp4: 'video/mp4', mkv: 'video/x-matroska', mov: 'video/quicktime', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav', flac: 'audio/flac', pdf: 'application/pdf', txt: 'text/plain', zip: 'application/zip', json: 'application/json', apk: 'application/vnd.android.package-archive', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
const guessMime = e => MIME[e.ext] || 'application/octet-stream';
