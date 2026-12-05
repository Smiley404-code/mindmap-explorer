// File-system abstraction layer.
// Providers: MockFS (demo mode, in-memory), WebFS (real folders picked with the browser File System Access API),
// NativeFS (real Android storage through the MindMapStorage Capacitor plugin: java.io.File + SAF).
// Every provider uses string paths ("/" for the root). Native paths are file paths or SAF document URIs, treated as opaque.
import { kindOf, extOf, sleep, uid, idbGet, idbSet } from './util.js';

export const ref = (root, path) => root + ':' + path;
export const baseName = p => p.replace(/\/+$/, '').split('/').pop();
export const joinPath = (d, n) => (d === '/' ? '' : d.replace(/\/$/, '')) + '/' + n;
export const parentPath = p => { const i = p.replace(/\/+$/, '').lastIndexOf('/'); return i <= 0 ? '/' : p.slice(0, i); };

export class Ctl { // transfer control: pause / resume / cancel
  constructor() { this.paused = false; this.cancelled = false; this.id = uid(); }
  async gate() { while (this.paused && !this.cancelled) await sleep(80); if (this.cancelled) throw new Error('cancelled'); }
}

function entryOf(fs, o) {
  return { root: fs.id, fs, path: o.path, name: o.name, isDir: !!o.isDir, size: o.size || 0, mtime: o.mtime || 0,
    ext: o.isDir ? '' : extOf(o.name), kind: kindOf(o.name, o.isDir), ref: ref(fs.id, o.path), w: o.w, h: o.h, dur: o.dur };
}

// ---------- seeded PRNG + media generators for demo data ----------
function rng(seed) { let s = seed >>> 0 || 1; return () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296; }
function hash(str) { let x = 2166136261; for (let i = 0; i < str.length; i++) { x ^= str.charCodeAt(i); x = Math.imul(x, 16777619); } return x >>> 0; }
export function drawScene(ctx, w, h, seed, label) {
  const r = rng(seed), hue = Math.floor(r() * 360);
  const g = ctx.createLinearGradient(0, 0, w, h);
  g.addColorStop(0, `hsl(${hue},70%,55%)`); g.addColorStop(1, `hsl(${(hue + 60) % 360},65%,25%)`);
  ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
  for (let i = 0; i < 6; i++) {
    ctx.beginPath(); ctx.fillStyle = `hsla(${(hue + r() * 120) % 360},70%,${50 + r() * 30}%,${0.2 + r() * 0.3})`;
    ctx.arc(r() * w, r() * h, (0.1 + r() * 0.3) * Math.min(w, h), 0, 7); ctx.fill();
  }
  ctx.fillStyle = 'rgba(0,0,0,.28)'; ctx.beginPath(); ctx.moveTo(0, h); ctx.lineTo(w * .3, h * .62); ctx.lineTo(w * .55, h * .8); ctx.lineTo(w * .8, h * .55); ctx.lineTo(w, h * .85); ctx.lineTo(w, h); ctx.fill();
  if (label) { ctx.fillStyle = 'rgba(255,255,255,.85)'; ctx.font = `600 ${Math.max(11, w / 22)}px sans-serif`; ctx.fillText(label, w * .05, h * .1); }
}
const canvasBlob = (w, h, fn, type = 'image/jpeg', q = .8) => new Promise(res => {
  const c = document.createElement('canvas'); c.width = w; c.height = h; fn(c.getContext('2d'), c); c.toBlob(res, type, q);
});
function wavBlob(seed, secs = 3) {
  const sr = 8000, n = sr * secs, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const ws = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  ws(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); ws(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); ws(36, 'data'); v.setUint32(40, n * 2, true);
  const base = 220 + (seed % 7) * 55; for (let i = 0; i < n; i++) {
    const t = i / sr, f = base * [1, 1.25, 1.5, 2][Math.floor(t * 2) % 4]; v.setInt16(44 + i * 2, Math.sin(2 * Math.PI * f * t) * 9000 * Math.min(1, (secs - t) * 2), true);
  } return new Blob([buf], { type: 'audio/wav' });
}
function pdfBlob(title) {
  const esc = s => s.replace(/[()\\]/g, '');
  const stream = `BT /F1 26 Tf 60 740 Td (${esc(title)}) Tj /F1 13 Tf 0 -40 Td (MindMap Explorer demo document) Tj 0 -22 Td (This PDF was generated in demo mode.) Tj ET`;
  const objs = ['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>',
    `<</Length ${stream.length}>>\nstream\n${stream}\nendstream`, '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>'];
  let out = '%PDF-1.4\n'; const offs = [];
  objs.forEach((o, i) => { offs.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const x = out.length; out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offs.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('') +
    `trailer\n<</Size ${objs.length + 1}/Root 1 0 R>>\nstartxref\n${x}\n%%EOF`;
  return new Blob([out], { type: 'application/pdf' });
}
async function videoBlob(seed, w = 320, h = 180, secs = 3) {
  if (!window.MediaRecorder) throw new Error('MediaRecorder not available');
  const c = document.createElement('canvas'); c.width = w; c.height = h; const ctx = c.getContext('2d');
  const stream = c.captureStream(24); const mr = new MediaRecorder(stream, { mimeType: MediaRecorder.isTypeSupported('video/webm') ? 'video/webm' : '' });
  const chunks = []; mr.ondataavailable = e => e.data.size && chunks.push(e.data);
  const done = new Promise(r => mr.onstop = r); mr.start(); const t0 = performance.now();
  await new Promise(res => (function f() {
    const t = (performance.now() - t0) / 1000; drawScene(ctx, w, h, seed + Math.floor(t * 2)); ctx.fillStyle = '#fff';
    ctx.beginPath(); ctx.arc(w / 2 + Math.cos(t * 3) * 60, h / 2 + Math.sin(t * 3) * 30, 14, 0, 7); ctx.fill();
    t < secs ? requestAnimationFrame(f) : res();
  })());
  mr.stop(); await done; return new Blob(chunks, { type: 'video/webm' });
}

// ---------- ZIP (store method writer, deflate-aware reader) ----------
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = u8 => { let c = ~0; for (let i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 255] ^ (c >>> 8); return ~c >>> 0; };
export async function zipBlobs(files, level = 6) { // files: [{path, blob}]; level 0 = store, >0 = deflate
  const enc = new TextEncoder(), parts = [], central = []; let off = 0;
  for (const f of files) {
    const raw = new Uint8Array(await f.blob.arrayBuffer()), name = enc.encode(f.path), crc = crc32(raw); let data = raw, method = 0;
    if (level > 0 && raw.length > 64 && typeof CompressionStream !== 'undefined') { const c = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer()); if (c.length < raw.length) { data = c; method = 8; } }
    const lh = new DataView(new ArrayBuffer(30)); lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); lh.setUint16(8, method, true);
    lh.setUint32(14, crc, true); lh.setUint32(18, data.length, true); lh.setUint32(22, raw.length, true); lh.setUint16(26, name.length, true);
    parts.push(lh.buffer, name, data);
    const ch = new DataView(new ArrayBuffer(46)); ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true); ch.setUint16(10, method, true);
    ch.setUint32(16, crc, true); ch.setUint32(20, data.length, true); ch.setUint32(24, raw.length, true); ch.setUint16(28, name.length, true); ch.setUint32(42, off, true);
    central.push(ch.buffer, name); off += 30 + name.length + data.length;
  }
  const csize = central.reduce((a, b) => a + (b.byteLength ?? b.length), 0);
  const end = new DataView(new ArrayBuffer(22)); end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, csize, true); end.setUint32(16, off, true);
  return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
}
export async function unzipBlob(blob) { // -> [{path, blob}]
  const u8 = new Uint8Array(await blob.arrayBuffer()), dv = new DataView(u8.buffer), dec = new TextDecoder();
  let e = u8.length - 22; while (e >= 0 && dv.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error('Not a valid ZIP file');
  const n = dv.getUint16(e + 10, true); let p = dv.getUint32(e + 16, true); const out = [];
  for (let i = 0; i < n; i++) {
    const method = dv.getUint16(p + 10, true), csz = dv.getUint32(p + 20, true), nl = dv.getUint16(p + 28, true), xl = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true), lo = dv.getUint32(p + 42, true);
    const name = dec.decode(u8.subarray(p + 46, p + 46 + nl)); p += 46 + nl + xl + cl;
    if (name.endsWith('/')) continue;
    if (name.includes('..')) continue; // zip-slip guard
    const ls = lo + 30 + dv.getUint16(lo + 26, true) + dv.getUint16(lo + 28, true); let data = u8.subarray(ls, ls + csz);
    if (method === 8) data = new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
    else if (method !== 0) throw new Error('Unsupported ZIP compression method ' + method);
    out.push({ path: name, blob: new Blob([data]) });
  }
  return out;
}

// ---------- thumbnails / metadata from real blobs ----------
export async function thumbFromBlob(blob, kind, size = 256) {
  if (kind === 'image') {
    const bmp = await createImageBitmap(blob); const sc = Math.min(1, size / Math.max(bmp.width, bmp.height));
    const w = Math.round(bmp.width * sc), hh = Math.round(bmp.height * sc);
    const out = await canvasBlob(w, hh, ctx => ctx.drawImage(bmp, 0, 0, w, hh)); bmp.close && bmp.close();
    return { url: URL.createObjectURL(out), w: bmp.width, h: bmp.height };
  }
  if (kind === 'video') {
    const url = URL.createObjectURL(blob); const v = document.createElement('video'); v.muted = true; v.preload = 'metadata'; v.src = url;
    try {
      await new Promise((res, rej) => { v.onloadeddata = res; v.onerror = rej; setTimeout(rej, 6000); });
      v.currentTime = Math.min(1, (v.duration || 2) / 3); await new Promise(res => { v.onseeked = res; setTimeout(res, 1500); });
      const sc = Math.min(1, size / Math.max(v.videoWidth, v.videoHeight)); const w = Math.round(v.videoWidth * sc), hh = Math.round(v.videoHeight * sc);
      const out = await canvasBlob(w, hh, ctx => ctx.drawImage(v, 0, 0, w, hh));
      return { url: URL.createObjectURL(out), w: v.videoWidth, h: v.videoHeight, dur: isFinite(v.duration) ? v.duration : null };
    } finally { URL.revokeObjectURL(url); }
  }
  return null;
}

// ---------- base ----------
class BaseFS {
  constructor(o) { Object.assign(this, { removable: false, mock: false, writable: true }, o); }
  entry(o) { return entryOf(this, o); }
  async trail(path) { // [{name,path}] from root
    const out = [{ name: this.name, path: '/' }]; let acc = '';
    for (const seg of path.split('/').filter(Boolean)) { acc += '/' + seg; out.push({ name: seg, path: acc }); } return out;
  }
  async exists(dir, name) { return (await this.list(dir)).some(e => e.name === name); }
  async walk(path, cb, depth = 0, max = 40) {
    let items; try { items = await this.list(path); } catch { return; }
    for (const e of items) { if (await cb(e, depth) === false) return false; if (e.isDir && depth < max) if (await this.walk(e.path, cb, depth + 1, max) === false) return false; }
  }
  async thumb(e, size) { // cached by caller
    if (e.kind !== 'image' && e.kind !== 'video') return null;
    const t = await thumbFromBlob(await this.readBlob(e.path), e.kind, size); return t;
  }
  async meta(e) { const t = await this.thumb(e, 64); if (t) URL.revokeObjectURL(t.url); return t ? { w: t.w, h: t.h, dur: t.dur } : {}; }
  async url(e) { return URL.createObjectURL(await this.readBlob(e.path)); }
}

// ---------- Mock (demo) ----------
const DAY = 864e5, NOW = Date.now();
class Node { constructor(name, isDir, o = {}) { Object.assign(this, { name, isDir, mtime: NOW - Math.floor((o.age ?? 3) * DAY), size: 0, children: isDir ? new Map() : null }, o); } }
export class MockFS extends BaseFS {
  constructor(o) { super({ mock: true, ...o }); this.rootNode = new Node('', true); this.total = o.total; this.extraUsed = o.extraUsed || 0; this.tcache = new Map(); }
  resolve(p) { let n = this.rootNode; for (const s of p.split('/').filter(Boolean)) { n = n.children?.get(s); if (!n) return null; } return n; }
  add(dir, node) { this.resolve(dir).children.set(node.name, node); return node; }
  seedTree(spec) { // spec: [path, type, count, opts]
    for (const [dir, type, count, o = {}] of spec) {
      let d = this.rootNode; for (const s of dir.split('/').filter(Boolean)) { if (!d.children.has(s)) d.children.set(s, new Node(s, true, { age: o.age ?? 10 })); d = d.children.get(s); }
      const r = rng(hash(this.id + dir));
      for (let i = 0; i < count; i++) {
        const num = String(i + 1).padStart(3, '0');
        const mk = (name, size, extra) => d.children.set(name, new Node(name, false, { size, age: (o.age ?? 3) + r() * (o.spread ?? 400), seed: hash(this.id + dir + name), ...extra }));
        if (type === 'photo') mk(`${o.prefix || 'IMG'}_${20240101 + Math.floor(r() * 900)}_${num}.jpg`, Math.floor(1.5e6 + r() * 4e6), { w: [4000, 3024, 4032][i % 3], h: [3000, 4032, 3024][i % 3] });
        else if (type === 'shot') mk(`Screenshot_${20250101 + Math.floor(r() * 800)}-${num}.png`, Math.floor(2e5 + r() * 9e5), { w: 1080, h: 2400 });
        else if (type === 'video') mk(`${o.prefix || 'VID'}_${20240301 + Math.floor(r() * 700)}_${num}.${i % 4 ? 'mp4' : 'mkv'}`, Math.floor((o.big ? 4e8 : 3e7) + r() * (o.big ? 1.8e9 : 2e8)), { w: 1920, h: 1080, dur: 20 + Math.floor(r() * 400) });
        else if (type === 'audio') mk(`${o.prefix || 'Track'} ${num}.mp3`, Math.floor(3e6 + r() * 6e6), { dur: 120 + Math.floor(r() * 200) });
        else if (type === 'doc') mk(`${o.prefix || 'Notes'}_${num}.${['txt', 'docx', 'xlsx', 'md'][i % 4]}`, Math.floor(1e4 + r() * 4e5));
        else if (type === 'pdf') mk(`${o.prefix || 'Report'}_${num}.pdf`, Math.floor(1e5 + r() * 3e6));
        else if (type === 'zip') mk(`${o.prefix || 'Archive'}_${num}.zip`, Math.floor(5e5 + r() * 5e7));
        else if (type === 'apk') mk(`${o.prefix || 'app'}-${num}.apk`, Math.floor(1e7 + r() * 8e7));
      }
    }
  }
  _node(path) { const n = this.resolve(path); if (!n) throw new Error('Path not found: ' + path); return n; }
  async list(path) { await sleep(8); const n = this._node(path); return [...n.children.values()].map(c => this.entry({ name: c.name, path: joinPath(path, c.name), isDir: c.isDir, size: c.isDir ? 0 : c.size, mtime: c.mtime, w: c.w, h: c.h, dur: c.dur })); }
  async stats() {
    let files = 0, folders = 0, used = this.extraUsed; const w = n => { for (const c of n.children.values()) { if (c.isDir) { folders++; w(c); } else { files++; used += c.size; } } }; w(this.rootNode);
    return { total: this.total, used, free: this.total - used, files, folders };
  }
  async mkdir(dir, name) { const p = this._node(dir); if (p.children.has(name)) throw new Error('"' + name + '" already exists'); p.children.set(name, new Node(name, true, { age: 0 })); return joinPath(dir, name); }
  async createFile(dir, name, text = '') {
    const p = this._node(dir); if (p.children.has(name)) throw new Error('"' + name + '" already exists');
    const b = new Blob([text], { type: 'text/plain' }); p.children.set(name, new Node(name, false, { size: b.size, age: 0, gen: async () => b })); return joinPath(dir, name);
  }
  async rename(path, nn) { const par = this._node(parentPath(path)), n = this._node(path); if (par.children.has(nn)) throw new Error('"' + nn + '" already exists'); par.children.delete(n.name); n.name = nn; n.mtime = Date.now(); par.children.set(nn, n); return joinPath(parentPath(path), nn); }
  async remove(path) { const par = this._node(parentPath(path)); par.children.delete(baseName(path)); }
  async blobOf(n) {
    if (n.gen) return n.gen();
    const k = kindOf(n.name), s = n.seed || 1;
    if (k === 'image') return canvasBlob(800, 600, (c) => drawScene(c, 800, 600, s, n.name), n.name.endsWith('.png') ? 'image/png' : 'image/jpeg');
    if (k === 'audio') return wavBlob(s);
    if (k === 'pdf') return pdfBlob(n.name);
    if (k === 'video') return videoBlob(s);
    if (k === 'archive') return zipBlobs([{ path: 'readme.txt', blob: new Blob(['Demo archive ' + n.name]) }, { path: 'docs/info.txt', blob: new Blob(['Hello from ' + n.name]) }]);
    return new Blob([`${n.name}\n\nDemo file generated by MindMap Explorer.\nModified: ${new Date(n.mtime).toISOString()}\n`], { type: 'text/plain' });
  }
  async readBlob(path) { return this.blobOf(this._node(path)); }
  async writeBlob(dir, name, blob, { onProgress, ctl, nominal } = {}) {
    const p = this._node(dir), size = nominal ?? blob.size; await simulate(size, onProgress, ctl);
    p.children.set(name, new Node(name, false, { size, age: 0, gen: async () => blob })); return joinPath(dir, name);
  }
  async thumb(e, size = 256) {
    const n = this.resolve(e.path); if (!n || (e.kind !== 'image' && e.kind !== 'video')) return null;
    const key = (n.seed || 0) + ':' + size; if (this.tcache.has(key) && !n.gen) return this.tcache.get(key);
    let t;
    if (n.gen && e.kind === 'image') t = await thumbFromBlob(await n.gen(), 'image', size);
    else { const w = size, hh = Math.round(size * (e.kind === 'video' ? 9 / 16 : (n.h && n.w ? n.h / n.w : .75)));
      const b = await canvasBlob(w, hh, c => drawScene(c, w, hh, n.seed || 1)); t = { url: URL.createObjectURL(b), w: n.w, h: n.h, dur: n.dur }; }
    if (!n.gen) this.tcache.set(key, t); return t;
  }
  async meta(e) { const n = this.resolve(e.path); return n ? { w: n.w, h: n.h, dur: n.dur } : {}; }
  copyNode(srcFS, srcPath, dstDir, name) { /* same-provider structural copy */
    const n = srcFS._node(srcPath), c = cloneNode(n, name); this._node(dstDir).children.set(name, c); return c;
  }
  async copy(srcPath, dstDir, name, { onProgress, ctl } = {}) {
    const n = this._node(srcPath); await simulate(n.size, onProgress, ctl); this.copyNode(this, srcPath, dstDir, name); return joinPath(dstDir, name);
  }
  async moveInside(srcPath, dstDir, name) {
    const n = this._node(srcPath); this._node(parentPath(srcPath)).children.delete(n.name); n.name = name; this._node(dstDir).children.set(name, n); return joinPath(dstDir, name);
  }
}
function cloneNode(n, name) { const c = new Node(name, n.isDir, { ...n, name, mtime: Date.now(), children: n.isDir ? new Map() : null }); if (n.isDir) for (const [k, v] of n.children) c.children.set(k, cloneNode(v, k)); return c; }
export async function simulate(size, onProgress, ctl) { // demo transfers run at ~40-90 MB/s nominal
  const speed = 45e6 + Math.random() * 45e6, steps = Math.max(4, Math.min(40, Math.ceil(size / 4e6))); let done = 0;
  for (let i = 0; i < steps; i++) { ctl && await ctl.gate(); await sleep(Math.max(15, (size / steps) / speed * 1000 / 4)); done += size / steps; onProgress && onProgress(Math.min(size, done)); }
}

export function buildDemoInternal() {
  const fs = new MockFS({ id: 'internal', name: 'Internal Storage', kind: 'internal', total: 128e9, extraUsed: 41e9 });
  fs.seedTree([
    ['/DCIM/Camera', 'photo', 60, { age: 1, spread: 500 }], ['/DCIM/Camera', 'video', 8, { age: 2, spread: 300 }], ['/DCIM/Screenshots', 'shot', 26, { age: 1, spread: 200 }],
    ['/Pictures/Wallpapers', 'photo', 16, { prefix: 'Wall', age: 40 }], ['/Pictures/Family', 'photo', 24, { prefix: 'Family', age: 90, spread: 700 }], ['/Pictures/Edits', 'photo', 10, { prefix: 'Edit', age: 20 }],
    ['/Movies', 'video', 7, { prefix: 'Movie', big: true, age: 120, spread: 500 }], ['/Movies/Clips', 'video', 6, { prefix: 'Clip', age: 4 }],
    ['/Download', 'pdf', 6, { prefix: 'Invoice', age: 2, spread: 60 }], ['/Download', 'zip', 4, { age: 8 }], ['/Download', 'apk', 3, { prefix: 'installer', age: 30 }],
    ['/Download', 'photo', 6, { prefix: 'saved', age: 3, spread: 60 }], ['/Download/Videos', 'video', 4, { prefix: 'Downloaded', age: 5 }],
    ['/Documents/Work', 'doc', 12, { prefix: 'Project', age: 5, spread: 800 }], ['/Documents/Work', 'pdf', 6, { prefix: 'Contract', age: 10, spread: 700 }], ['/Documents/Personal', 'doc', 8, { prefix: 'Note', age: 2, spread: 900 }],
    ['/Documents/Empty folder', 'doc', 0], ['/Documents/Old/Archive 2019', 'doc', 0],
    ['/Music/Albums/Chill', 'audio', 10, { prefix: 'Chill', age: 200 }], ['/Music/Albums/Focus', 'audio', 8, { prefix: 'Focus', age: 100 }], ['/Music/Ringtones', 'audio', 3, { prefix: 'Ring', age: 300 }],
    ['/Android/data/com.demo.app/cache', 'doc', 6, { prefix: 'cache', age: 1 }], ['/WhatsApp/Media/Images', 'photo', 18, { prefix: 'WA', age: 2, spread: 120 }],
  ]);
  // intentional duplicates (same name + size) for the analyzer
  const dupSrc = fs.resolve('/Documents/Work'), pick = [...dupSrc.children.values()].find(n => !n.isDir);
  fs.add('/Download', new Node(pick.name, false, { ...pick })); fs.add('/Documents/Personal', new Node(pick.name, false, { ...pick }));
  // large nested structure to stress the mind-map (40 x 50 = 2000 files, plus a 14-level deep branch)
  for (let i = 1; i <= 40; i++) fs.seedTree([[`/Stress Test/Batch ${String(i).padStart(2, '0')}`, i % 3 ? 'doc' : 'photo', 50, { prefix: 'item', age: 1, spread: 900 }]]);
  let deep = '/Stress Test/Deep'; for (let i = 1; i <= 14; i++) { deep += '/level-' + i; fs.seedTree([[deep, 'doc', 2, { prefix: 'deep' }]]); }
  return fs;
}
export function buildDemoUSB() {
  const fs = new MockFS({ id: 'usb', name: 'USB Pen Drive', kind: 'usb', total: 64e9, extraUsed: 3e9, removable: true });
  fs.seedTree([['/Photos', 'photo', 22, { prefix: 'USB', age: 15, spread: 300 }], ['/Videos', 'video', 5, { prefix: 'Trip', age: 25, spread: 200 }], ['/Projects/Website', 'doc', 7, { prefix: 'site', age: 6 }],
    ['/Projects/Presentations', 'pdf', 4, { prefix: 'Deck', age: 12 }], ['/Movies', 'video', 3, { prefix: 'Film', big: true, age: 60 }], ['/Documents', 'doc', 9, { prefix: 'Doc', age: 30, spread: 300 }]]);
  return fs;
}
export function buildDemoSD() {
  const fs = new MockFS({ id: 'sd', name: 'SD Card', kind: 'sd', total: 256e9, extraUsed: 12e9, removable: true });
  fs.seedTree([['/DCIM/100MEDIA', 'photo', 30, { prefix: 'SD', age: 20, spread: 400 }], ['/DCIM/100MEDIA', 'video', 6, { prefix: 'SDV', age: 20 }], ['/Music', 'audio', 6, { prefix: 'SDTrack', age: 150 }]]);
  return fs;
}
export function buildDemoNAS() {
  const fs = new MockFS({ id: 'nas', name: 'Network Storage', kind: 'network', total: 2e12, extraUsed: 6e11 });
  fs.seedTree([['/Shared/Photos', 'photo', 12, { prefix: 'NAS', age: 200 }], ['/Shared/Backups', 'zip', 5, { prefix: 'backup', age: 14 }], ['/Media/Movies', 'video', 4, { prefix: 'NASFilm', big: true, age: 300 }]]);
  return fs;
}

// ---------- Web (real folders via File System Access API) ----------
export class WebFS extends BaseFS {
  constructor(o) { super(o); this.handle = o.handle; }
  async dir(path) { let d = this.handle; for (const s of path.split('/').filter(Boolean)) d = await d.getDirectoryHandle(s); return d; }
  async fileH(path) { return (await this.dir(parentPath(path))).getFileHandle(baseName(path)); }
  async list(path) {
    const d = await this.dir(path), out = [];
    for await (const [name, hd] of d.entries()) {
      if (hd.kind === 'directory') out.push(this.entry({ name, path: joinPath(path, name), isDir: true, mtime: 0 }));
      else { const f = await hd.getFile(); out.push(this.entry({ name, path: joinPath(path, name), size: f.size, mtime: f.lastModified })); }
    } return out;
  }
  async stats() {
    let files = 0, folders = 0, used = 0; await this.walk('/', e => { e.isDir ? folders++ : (files++, used += e.size); });
    let total = used, free = null; try { const q = await navigator.storage.estimate(); free = null; } catch {}
    return { total: null, used, free, files, folders, partial: true };
  }
  async mkdir(dir, name) { const d = await this.dir(dir); if (await this.exists(dir, name)) throw new Error('"' + name + '" already exists'); await d.getDirectoryHandle(name, { create: true }); return joinPath(dir, name); }
  async createFile(dir, name, text = '') { if (await this.exists(dir, name)) throw new Error('"' + name + '" already exists'); const d = await this.dir(dir); const w = await (await d.getFileHandle(name, { create: true })).createWritable(); await w.write(text); await w.close(); return joinPath(dir, name); }
  async remove(path) { const d = await this.dir(parentPath(path)); await d.removeEntry(baseName(path), { recursive: true }); }
  async readBlob(path) { return (await this.fileH(path)).getFile(); }
  async writeBlob(dir, name, blob, { onProgress, ctl } = {}) {
    const d = await this.dir(dir), w = await (await d.getFileHandle(name, { create: true })).createWritable(); const CH = 4 << 20;
    try { for (let o = 0; o < blob.size || o === 0; o += CH) { ctl && await ctl.gate(); await w.write(blob.slice(o, o + CH)); onProgress && onProgress(Math.min(blob.size, o + CH)); if (blob.size === 0) break; } await w.close(); }
    catch (e) { try { await w.abort(); } catch {} throw e; }
    return joinPath(dir, name);
  }
  async rename(path, nn) {
    if (await this.exists(parentPath(path), nn)) throw new Error('"' + nn + '" already exists');
    const h = await this.fileH(path).catch(() => null);
    if (h && h.move) { await h.move(nn); return joinPath(parentPath(path), nn); }
    if (h) { await this.writeBlob(parentPath(path), nn, await h.getFile()); await this.remove(path); return joinPath(parentPath(path), nn); }
    throw new Error('Renaming folders is not supported by this browser. Use the Android app.');
  }
}

// ---------- Native Android (Capacitor plugin) ----------
export const nativePlugin = () => (window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform()) ? window.Capacitor.Plugins.MindMapStorage : null;
export class NativeFS extends BaseFS {
  constructor(o) { super(o); this.P = nativePlugin(); this.rootPath = o.rootPath; this.treeUri = o.treeUri; }
  async list(path) { const r = await this.P.list({ path: path === '/' ? this.rootPath : path }); return r.items.map(i => this.entry(i)); }
  async stats() { return this.P.stats({ path: this.rootPath }); }
  async trail(path) { const r = await this.P.trail({ root: this.rootPath, path: path === '/' ? this.rootPath : path }); return [{ name: this.name, path: '/' }, ...r.items.map(i => ({ name: i.name, path: i.path }))]; }
  async mkdir(dir, name) { return (await this.P.mkdir({ dir: this.p(dir), name })).path; }
  async createFile(dir, name, text = '') { return (await this.P.createFile({ dir: this.p(dir), name, text })).path; }
  async rename(path, nn) { return (await this.P.rename({ path, name: nn })).path; }
  async remove(path) { await this.P.remove({ path }); }
  p(x) { return x === '/' ? this.rootPath : x; }
  async copy(src, dstDir, name, { onProgress, ctl } = {}) { return this.nativeXfer('copy', src, dstDir, name, onProgress, ctl); }
  async moveInside(src, dstDir, name) { return (await this.P.move({ path: src, dir: this.p(dstDir), name })).path; }
  async nativeXfer(op, src, dstDir, name, onProgress, ctl) {
    const id = ctl ? ctl.id : uid(); const l = await this.P.addListener('progress', e => { if (e.id === id) onProgress && onProgress(e.bytes); });
    const t = setInterval(() => ctl && this.P.control({ id, paused: ctl.paused, cancelled: ctl.cancelled }), 150);
    try { return (await this.P[op]({ id, path: src, dir: this.p(dstDir), name })).path; } finally { clearInterval(t); l.remove(); }
  }
  async thumb(e, size = 256) { if (e.kind !== 'image' && e.kind !== 'video' && e.kind !== 'apk') return null; const r = await this.P.thumb({ path: e.path, size }); if (!r.data) return null; const b = await (await fetch('data:image/' + (e.kind === 'apk' ? 'png' : 'jpeg') + ';base64,' + r.data)).blob(); return { url: URL.createObjectURL(b), w: r.w, h: r.h, dur: r.dur }; }
  async meta(e) { return this.P.meta({ path: e.path }); }
  async url(e) { return (await this.P.fileUrl({ path: e.path })).url; }
  async readBlob(path) { const r = await fetch((await this.P.fileUrl({ path })).url); return r.blob(); }
  async writeBlob(dir, name, blob, { onProgress } = {}) { // small files only (zip output, extracted entries)
    const b64 = await new Promise(res => { const f = new FileReader(); f.onload = () => res(f.result.split(',')[1]); f.readAsDataURL(blob); });
    const r = await this.P.writeBase64({ dir: this.p(dir), name, data: b64 }); onProgress && onProgress(blob.size); return r.path;
  }
  async share(entries) { await this.P.share({ paths: entries.map(e => e.path) }); }
  async openWith(e) { await this.P.openFile({ path: e.path }); }
}

// ---------- TAR (create + extract, optional gzip) ----------
export async function tarBlobs(files, gzip = false) {
  const enc = new TextEncoder(), parts = [];
  for (const f of files) {
    const data = new Uint8Array(await f.blob.arrayBuffer()), hd = new Uint8Array(512), put = (str, off, len) => hd.set(enc.encode(str).subarray(0, len), off);
    let path = f.path, prefix = ''; if (enc.encode(path).length > 100) { const i = path.lastIndexOf('/', 154); if (i > 0) { prefix = path.slice(0, i); path = path.slice(i + 1); } }
    put(path, 0, 100); put('0000644\0', 100, 8); put('0000000\0', 108, 8); put('0000000\0', 116, 8); put(data.length.toString(8).padStart(11, '0') + '\0', 124, 12);
    put(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136, 12); put('        ', 148, 8); put('0', 156, 1); put('ustar\0' + '00', 257, 8); put(prefix, 345, 155);
    let sum = 0; for (const b of hd) sum += b; put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
    parts.push(hd, data, new Uint8Array((512 - data.length % 512) % 512));
  }
  parts.push(new Uint8Array(1024)); let blob = new Blob(parts, { type: 'application/x-tar' });
  if (gzip) blob = new Blob([await new Response(blob.stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer()], { type: 'application/gzip' });
  return blob;
}
export async function untarBlob(blob, gz = false) {
  if (gz) blob = new Blob([await new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()]);
  const u8 = new Uint8Array(await blob.arrayBuffer()), dec = new TextDecoder(), out = []; let p = 0;
  const str = (o, l) => dec.decode(u8.subarray(p + o, p + o + l)).replace(/\0.*$/s, '');
  while (p + 512 <= u8.length) {
    if (u8.subarray(p, p + 512).every(b => b === 0)) break;
    let name = str(0, 100); const pre = str(345, 155), size = parseInt(str(124, 12).trim() || '0', 8), type = str(156, 1) || '0'; if (pre) name = pre + '/' + name;
    p += 512; if ((type === '0' || type === '\0') && !name.endsWith('/') && !name.includes('..')) out.push({ path: name, blob: new Blob([u8.slice(p, p + size)]) });
    p += Math.ceil(size / 512) * 512;
  }
  return out;
}
