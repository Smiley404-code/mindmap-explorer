// File operations: clipboard, copy/move with conflict handling and progress, delete/trash, rename, zip, share.
import { ref, joinPath, baseName, parentPath, Ctl, zipBlobs, unzipBlob, simulate, MockFS, NativeFS } from './fs.js';
import { h, toast, modal, confirmDialog, promptDialog, uid, sleep, kindOf, fmtSize, extOf } from './util.js';
import { emit, meta, settings } from './state.js';
import { getFS, TRASH_DIR, trashRecords, invalidateIndex, ensurePermission } from './storage-manager.js';

export const clipboard = { mode: null, items: [] }; // items are entries
export function setClipboard(mode, entries) { clipboard.mode = mode; clipboard.items = entries.map(e => ({ ...e })); emit('clipboard'); }
export function clearClipboard() { clipboard.mode = null; clipboard.items = []; emit('clipboard'); }

// ---------- transfers ----------
export const transfers = [];
export const activeTransfers = () => transfers.filter(t => t.status === 'running' || t.status === 'paused');
const touch = () => emit('transfers');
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
async function finish(job, fn) {
  try { await fn(); job.status = job.errors.length ? 'error' : 'done'; if (job.errors.length) job.error = job.errors.slice(0, 3).join('; '); job.done = job.total; }
  catch (e) { if (e.message === 'cancelled') { job.status = 'cancelled'; job.error = job.reason || ''; } else { job.status = 'error'; job.error = e.message || String(e); } }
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
function askConflict(name, isDir) {
  return new Promise(res => {
    let m; const all = h('input', { type: 'checkbox', id: 'cf-all' }); const done = v => { m.close(); res({ v, all: all.checked }); };
    m = modal([h('h3', {}, 'Name already exists'), h('div', { class: 'modal-body' }, `A ${isDir ? 'folder' : 'file'} named "${name}" is already in this location.`),
      h('label', { class: 'chk' }, all, ' Apply to all remaining items'),
      h('div', { class: 'modal-actions col' }, h('button', { class: 'btn', onclick: () => done('skip') }, 'Skip'), h('button', { class: 'btn', onclick: () => done('both') }, 'Keep both'),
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

// copy or move `entries` into dstRoot:dstDir
export async function transferEntries(entries, mode, dstRoot, dstDir) {
  const dstFS = getFS(dstRoot); if (!dstFS) return toast('Destination storage is not available.', 'err');
  try { await ensurePermission(dstFS); } catch (e) { return toast(e.message, 'err'); }
  entries = entries.map(e => ({ ...e, fs: getFS(e.root) })).filter(e => e.fs);
  if (!entries.length) return toast('Nothing to ' + mode + '.', 'info');
  for (const e of entries) if (e.fs === dstFS && e.isDir && (dstDir === e.path || (dstDir + '/').startsWith(e.path + '/'))) return toast(`Cannot ${mode} "${e.name}" into itself.`, 'err');
  if (mode === 'move' && entries.every(e => e.fs === dstFS && parentPath(e.path) === dstDir)) return toast('Already in this folder.', 'info');
  const names = new Set((await dstFS.list(dstDir)).map(x => x.name)); let policy = null; const plan = [];
  for (const e of entries) {
    if (mode === 'move' && e.fs === dstFS && parentPath(e.path) === dstDir) continue;
    let name = e.name, action = 'go';
    if (names.has(name)) {
      let v = policy; if (!v) { const r = await askConflict(name, e.isDir); v = r.v; if (r.all) policy = v; }
      if (v === 'skip') continue; if (v === 'both') { name = await uniqueName(dstFS, dstDir, name); } else action = 'replace';
    }
    plan.push({ e, name, action });
  }
  if (!plan.length) return;
  const total = (await Promise.all(plan.map(p => sizeOf(p.e)))).reduce((a, b) => a + b, 0);
  const roots = [...new Set([...plan.map(p => p.e.root), dstRoot])];
  const label = `${mode === 'move' ? 'Moving' : 'Copying'} ${plan.length === 1 ? plan[0].e.name : plan.length + ' items'} to ${dstFS.name}`;
  const job = newJob(label, mode, roots, Math.max(total, 1));
  finish(job, async () => {
    for (const p of plan) {
      job.ctl.cancelled && (() => { throw new Error('cancelled'); })();
      try {
        if (p.action === 'replace') { const ex = (await dstFS.list(dstDir)).find(x => x.name === p.name); if (ex) await dstFS.remove(ex.path); }
        if (mode === 'move' && p.e.fs === dstFS && dstFS.moveInside) { await dstFS.moveInside(p.e.path, dstDir, p.name); progress(job, p.e.isDir ? 0 : p.e.size); continue; }
        await copyTree(p.e, dstFS, dstDir, p.name, job);
        if (mode === 'move') await removeEntry(p.e); // only after the full copy succeeded
      } catch (err) { if (err.message === 'cancelled') throw err; job.errors.push(`${p.e.name}: ${err.message}`); }
    }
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
  try { await getFS(root).mkdir(dir, name); done(root); toast('Folder created', 'ok'); } catch (e) { toast(e.message, 'err'); }
}
export async function createFile(root, dir) {
  const name = await promptDialog('New file', 'untitled.txt', { ok: 'Create' }); if (!name) return;
  const bad = validName(name); if (bad) return toast(bad, 'err');
  try { await getFS(root).createFile(dir, name, ''); done(root); toast('File created', 'ok'); } catch (e) { toast(e.message, 'err'); }
}
export async function renameEntry(e) {
  const name = await promptDialog('Rename', e.name, { ok: 'Rename' }); if (!name || name === e.name) return false;
  const bad = validName(name); if (bad) { toast(bad, 'err'); return false; }
  try { await getFS(e.root).rename(e.path, name); done(e.root); toast('Renamed', 'ok'); return true; } catch (err) { toast(err.message, 'err'); return false; }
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
  const recs = await trashRecords(); let n = 0;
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
  await meta.set('trash', recs); done(entries[0].root); if (n) toast(hard ? `${n} deleted` : `${n} moved to Trash`, 'ok'); return true;
}
export async function restoreEntries(entries) {
  const recs = await trashRecords();
  for (const e of entries) {
    const r = e.trashRec, fs = getFS(r.root); if (!fs) continue;
    try {
      let dest = parentPath(r.origPath); try { await fs.list(dest); } catch { dest = '/'; }
      const name = await uniqueName(fs, dest, r.name); const tp = joinPath(r.trashDir, r.trashName);
      if (fs.moveInside) await fs.moveInside(tp, dest, name); else { const ent = { ...e, fs, path: tp }; const job = newJob('Restoring ' + r.name, 'move', [r.root], Math.max(await sizeOf(ent), 1)); await copyTree(ent, fs, dest, name, job); await fs.remove(tp); dismissJob(job); }
      recs.splice(recs.findIndex(x => x.id === r.id), 1); toast(`Restored ${r.name}`, 'ok');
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
export async function zipEntries(entries, root, dir) {
  const fs = getFS(root), files = []; for (const e of entries) await collectFiles({ ...e, fs: getFS(e.root) }, '', files);
  if (!files.length) return toast('Nothing to compress (folders are empty).', 'info');
  const base = entries.length === 1 ? entries[0].name.replace(/\.[^.]+$/, '') : 'Archive'; const name = await uniqueName(fs, dir, base + '.zip');
  const total = files.reduce((a, f) => a + f.e.size, 0), job = newJob(`Compressing ${entries.length === 1 ? entries[0].name : entries.length + ' items'}`, 'zip', [...new Set([root, ...entries.map(e => e.root)])], Math.max(total, 1));
  finish(job, async () => {
    const parts = []; for (const f of files) { await job.ctl.gate(); job.current = f.e.name; parts.push({ path: f.path, blob: await f.e.fs.readBlob(f.e.path) }); progress(job, f.e.size * .8); }
    const blob = await zipBlobs(parts); await fs.writeBlob(dir, name, blob, { onProgress: () => {}, ctl: job.ctl, nominal: Math.max(blob.size, 1) }); progress(job, job.total);
  });
}
export async function extractZip(e, dirOverride) {
  const fs = getFS(e.root), dir = dirOverride || parentPath(e.path), folder = await uniqueName(fs, dir, e.name.replace(/\.zip$/i, ''));
  const job = newJob('Extracting ' + e.name, 'extract', [e.root], Math.max(e.size, 1));
  finish(job, async () => {
    const entries = await unzipBlob(await fs.readBlob(e.path)); const root = await fs.mkdir(dir, folder); const made = new Map([['', root]]);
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
