// Storage sources, stats, virtual collections (Images, Videos, ...), favorites, recents, trash, and the shared file index.
import { MockFS, WebFS, NativeFS, buildDemoInternal, buildDemoSD, buildDemoNAS, nativePlugin, ref, joinPath, baseName, parentPath } from './fs.js';
import { idbAll, idbSet, idbGet, kindOf, uid, toast } from './util.js';
import { settings, emit, meta, on } from './state.js';

export const roots = []; // active providers
export const getFS = id => roots.find(r => r.id === id);
export const TRASH_DIR = '.mm_trash';
export const isHiddenName = n => n === TRASH_DIR || (!settings.showHidden && n.startsWith('.') && n !== TRASH_DIR);

export async function initStorage() {
  roots.length = 0;
  if (settings.mode === 'demo') {
    roots.push(buildDemoInternal(), buildDemoNAS()); if (settings.demoSD) roots.push(buildDemoSD());
  } else if (nativePlugin()) {
    await refreshNativeRoots();
  } else if (window.showDirectoryPicker) {
    const hs = await idbAll('handles');
    for (const [id, o] of Object.entries(hs)) roots.push(new WebFS({ id, name: o.name, kind: 'folder', handle: o.handle, needsPerm: true }));
  }
  invalidateIndex(); emit('roots');
}
export async function refreshNativeRoots() {
  const P = nativePlugin(); if (!P) return;
  const r = await P.getRoots(); const old = new Map(roots.map(x => [x.id, x]));
  roots.length = 0;
  for (const v of r.roots) roots.push(new NativeFS({ id: v.id, name: v.name, kind: v.kind, rootPath: v.path, removable: v.removable, granted: v.granted }));
  invalidateIndex(); emit('roots');
}
export async function addWebFolder() {
  if (!window.showDirectoryPicker) throw new Error('This browser cannot open folders. Use the Android app or a Chromium browser.');
  const handle = await window.showDirectoryPicker({ mode: 'readwrite', id: 'mm' }); const id = 'dir-' + uid();
  await idbSet('handles', id, { name: handle.name, handle }); roots.push(new WebFS({ id, name: handle.name, kind: 'folder', handle })); invalidateIndex(); emit('roots'); return id;
}
export async function removeWebFolder(id) {
  const d = indexedDB.open('mindmap-explorer'); await new Promise(res => { d.onsuccess = () => { const t = d.result.transaction('handles', 'readwrite'); t.objectStore('handles').delete(id); t.oncomplete = res; }; });
  const i = roots.findIndex(r => r.id === id); if (i >= 0) roots.splice(i, 1); invalidateIndex(); emit('roots');
}
export async function ensurePermission(fs) {
  if (fs instanceof WebFS && fs.needsPerm) { if ((await fs.handle.requestPermission({ mode: 'readwrite' })) !== 'granted') throw new Error('Permission to read this folder was denied.'); fs.needsPerm = false; }
}
export function addRoot(fs) { if (!getFS(fs.id)) roots.push(fs); invalidateIndex(); emit('roots'); }
export function dropRoot(id) { const i = roots.findIndex(r => r.id === id); if (i >= 0) roots.splice(i, 1); invalidateIndex(); emit('roots'); }

// ---------- stats ----------
export async function rootStats(fs) { try { await ensurePermission(fs); return await fs.stats(); } catch (e) { return { error: e.message }; } }

// ---------- file index (used by search, gallery, analyzer, collections) ----------
export const index = { items: [], ready: false, building: null, version: 0, truncated: false };
export function invalidateIndex() { index.version++; index.ready = false; index.building = null; }
export function buildIndex(onProgress, cap = 150000) {
  if (index.ready) return Promise.resolve(index);
  if (index.building) return index.building;
  const ver = index.version;
  index.building = (async () => {
    const items = []; index.truncated = false;
    for (const fs of roots) {
      try { await ensurePermission(fs); } catch { continue; }
      await fs.walk('/', e => {
        if (isHiddenName(e.name) || e.path.includes('/' + TRASH_DIR)) return;
        items.push(e); if (items.length % 400 === 0) onProgress && onProgress(items.length);
        if (items.length >= cap) { index.truncated = true; return false; }
      });
    }
    if (ver === index.version) { index.items = items; index.ready = true; }
    index.building = null; return index;
  })();
  return index.building;
}

// ---------- collections ----------
export const COLLECTIONS = [
  { id: 'recent', name: 'Recent Files', icon: 'clock', color: '#5688FF' },
  { id: 'images', name: 'Images', icon: 'image', color: '#34D399' },
  { id: 'videos', name: 'Videos', icon: 'video', color: '#F472B6' },
  { id: 'downloads', name: 'Downloads', icon: 'download', color: '#38BDF8' },
  { id: 'documents', name: 'Documents', icon: 'doc', color: '#60A5FA' },
  { id: 'music', name: 'Music', icon: 'audio', color: '#FBBF24' },
  { id: 'apps', name: 'Applications', icon: 'apk', color: '#4ADE80' },
  { id: 'favorites', name: 'Favorites', icon: 'star', color: '#FACC15' },
  { id: 'trash', name: 'Trash', icon: 'trash', color: '#F87171' },
  { id: 'network', name: 'Network Storage', icon: 'network', color: '#A78BFA' }
];
const inDir = (e, name) => new RegExp('/' + name + '(/|$)', 'i').test(e.path);
export async function collectionItems(id, onProgress) {
  if (id === 'favorites') {
    const favs = await meta.get('favorites', []); const out = [];
    for (const f of favs) { const fs = getFS(f.root); if (!fs) continue; try { const par = await fs.list(parentPath(f.path)); const e = par.find(x => x.path === f.path); if (e) out.push(e); } catch {} }
    return out;
  }
  if (id === 'trash') return trashEntries();
  const ix = await buildIndex(onProgress), files = ix.items.filter(e => !e.isDir);
  switch (id) {
    case 'recent': return [...files].sort((a, b) => b.mtime - a.mtime).slice(0, 120);
    case 'images': return files.filter(e => e.kind === 'image');
    case 'videos': return files.filter(e => e.kind === 'video');
    case 'downloads': return files.filter(e => inDir(e, 'downloads?'));
    case 'documents': return files.filter(e => e.kind === 'doc' || e.kind === 'pdf');
    case 'music': return files.filter(e => e.kind === 'audio');
    case 'apps': return files.filter(e => e.kind === 'apk');
  }
  return [];
}
export function mediaSections(items) {
  const imgs = items.filter(e => e.kind === 'image'), vids = items.filter(e => e.kind === 'video');
  const dl = e => inDir(e, 'downloads?');
  return [
    { id: 'photos', name: 'All Photos', items: imgs }, { id: 'videos', name: 'All Videos', items: vids },
    { id: 'shots', name: 'Screenshots', items: imgs.filter(e => inDir(e, 'screenshots?') || /^screenshot/i.test(e.name)) },
    { id: 'camera', name: 'Camera', items: items.filter(e => (e.kind === 'image' || e.kind === 'video') && inDir(e, 'camera')) },
    { id: 'dlimg', name: 'Downloaded Images', items: imgs.filter(dl) }, { id: 'dlvid', name: 'Downloaded Videos', items: vids.filter(dl) },
    { id: 'recentm', name: 'Recent Media', items: [...imgs, ...vids].sort((a, b) => b.mtime - a.mtime).slice(0, 80) }
  ];
}

// ---------- favorites / recents ----------
export async function isFavorite(e) { return (await meta.get('favorites', [])).some(f => f.root === e.root && f.path === e.path); }
export async function toggleFavorite(e) {
  let favs = await meta.get('favorites', []); const i = favs.findIndex(f => f.root === e.root && f.path === e.path);
  if (i >= 0) favs.splice(i, 1); else favs.push({ root: e.root, path: e.path }); await meta.set('favorites', favs); emit('favorites'); return i < 0;
}
export async function pushRecent(e) { // opened files list (kept separately from "Recent Files" which is by modified date)
  let r = (await meta.get('opened', [])).filter(x => !(x.root === e.root && x.path === e.path)); r.unshift({ root: e.root, path: e.path }); await meta.set('opened', r.slice(0, 40));
}

// ---------- trash ----------
export async function trashRecords() { return meta.get('trash', []); }
export async function trashEntries() {
  const recs = await trashRecords(), out = [];
  for (const r of recs) {
    const fs = getFS(r.root); if (!fs) continue;
    try { const items = await fs.list(r.trashDir); const e = items.find(x => x.name === r.trashName); if (e) out.push({ ...e, name: r.name, trashRec: r, mtime: r.deletedAt, kind: kindOf(r.name, r.isDir), isDir: r.isDir }); } catch {}
  }
  return out;
}
