// Advanced archive manager: browse, extract, create, test and modify archives.
// Real work happens in the Android archive engine (Zip4j / Commons Compress / Junrar).
// In the browser/demo, ZIP browsing and extracting fall back to the built-in ZIP reader.
import { h, icon, fmtSize, fmtDate, toast, modal, promptDialog, confirmDialog, extOf, kindOf, KIND_COLOR } from './util.js';
import { nativePlugin, unzipBlob } from './fs.js';
import { getFS } from './storage-manager.js';

const CREATE_FMTS = ['zip', '7z', 'tar', 'tar.gz', 'tar.bz2', 'tar.xz', 'gz', 'bz2', 'xz'];
const LEVELS = [['0', 'Store (no compression)'], ['1', 'Fastest'], ['2', 'Fast'], ['3', 'Normal'], ['4', 'Maximum'], ['5', 'Ultra']];
export function fmtOf(name) {
  const n = name.toLowerCase();
  if (/\.part0*\d+\.rar$/.test(n)) return 'rar';
  if (/\.7z\.\d{3}$/.test(n)) return '7z';
  if (/\.z\d{2}$/.test(n)) return 'zip';
  for (const [suf, f] of [['.tar.gz', 'tar.gz'], ['.tgz', 'tar.gz'], ['.tar.bz2', 'tar.bz2'], ['.tbz2', 'tar.bz2'], ['.tar.xz', 'tar.xz'], ['.txz', 'tar.xz']]) if (n.endsWith(suf)) return f;
  for (const e of ['zip', '7z', 'rar', 'tar', 'gz', 'bz2', 'xz']) if (n.endsWith('.' + e)) return e;
  for (const e of ['jar', 'war', 'ear', 'xpi']) if (n.endsWith('.' + e)) return 'zip';
  return null;
}
export const isArchive = e => !e.isDir && !!fmtOf(e.name);
const canModify = f => f === 'zip';
const nativeArch = () => { const p = nativePlugin(); return p && p.archList ? p : null; };
const callN = async (m, args) => JSON.parse((await nativeArch()[m](args)).json);
const isPwdErr = e => /password|encrypted|Wrong|CRC|checksum/i.test(e && e.message || '');
function prog(msg) { let host = document.getElementById('toasts'); if (!host) host = document.body.appendChild(h('div', { id: 'toasts' })); const t = h('div', { class: 'toast info in' }, msg); host.append(t); return t; }

async function askPassword(title) {
  return new Promise(res => {
    const inp = h('input', { class: 'input', type: 'password', placeholder: 'Password', style: { width: '100%' } });
    const m = modal([h('h3', {}, title), inp,
      h('label', { style: { marginTop: '8px', gap: '6px', display: 'flex', alignItems: 'center' } }, h('input', { type: 'checkbox', onchange: ev => inp.type = ev.target.checked ? 'text' : 'password' }), 'Show password'),
      h('div', { class: 'modal-actions' }, h('button', { class: 'btn', onclick: () => { m.close(); res(null); } }, 'Cancel'), h('button', { class: 'btn primary', onclick: () => { m.close(); res(inp.value); } }, 'OK'))], { onClose: v => v === null && res(null) });
    setTimeout(() => inp.focus(), 60);
  });
}

// unified list: native engine, or demo ZIP reader
async function listEntries(e, password) {
  const p = nativeArch();
  if (p && e.path && e.path.startsWith('/')) return callN('archList', { path: e.path, password: password || null });
  if (fmtOf(e.name) !== 'zip') throw new Error('Reading ' + fmtOf(e.name).toUpperCase() + ' needs the Android app');
  const items = await unzipBlob(await getFS(e.root).readBlob(e.path));
  const set = new Map();
  for (const it of items) {
    const parts = it.path.split('/').filter(Boolean);
    let acc = '';
    for (let i = 0; i < parts.length; i++) { acc += parts[i]; const dir = i < parts.length - 1; if (!set.has(acc)) set.set(acc, { path: acc, dir, size: dir ? 0 : it.blob.size, csize: 0, time: 0, enc: false }); acc += '/'; }
  }
  return [...set.values()];
}
async function extractNative(e, destDir, password, selection) {
  return callN('archExtract', { path: e.path, dest: destDir, password: password || null, selection: selection && selection.length ? selection : null });
}
async function extractDemo(e, fs, dir, selection) { // demo/browser zip
  const items = await unzipBlob(await getFS(e.root).readBlob(e.path));
  const sel = selection && selection.length ? new Set(selection) : null;
  const folder = e.name.replace(/\.(zip)$/i, '');
  const root = await fs.mkdir(dir, folder);
  const made = new Map([['', root]]);
  const ensure = async parts => { let acc = '', cur = root; for (const p of parts) { acc += '/' + p; if (!made.has(acc)) made.set(acc, await fs.mkdir(cur, p)); cur = made.get(acc); } return cur; };
  let n = 0;
  for (const it of items) { if (sel && ![...sel].some(s => it.path === s || it.path.startsWith(s + '/'))) continue; const segs = it.path.split('/').filter(Boolean); const nm = segs.pop(); await fs.writeBlob(await ensure(segs), nm, it.blob, {}); n++; }
  return { files: n };
}

// ---------- create dialog ----------
export async function createDialog(entries, dstRoot, dstDir) {
  if (!entries.length) return;
  const fmtIn = h('select', { class: 'input sm' }, ...CREATE_FMTS.map(f => h('option', { value: f, selected: f === 'zip' }, f.toUpperCase())));
  const nameIn = h('input', { class: 'input', value: (entries.length === 1 ? entries[0].name.replace(/\.[^.]+$/, '') : 'Archive') });
  const lvl = h('select', { class: 'input sm' }, ...LEVELS.map(([v, t]) => h('option', { value: v, selected: v === '3' }, t)));
  const pw1 = h('input', { class: 'input', type: 'password', placeholder: 'Password (optional)' });
  const pw2 = h('input', { class: 'input', type: 'password', placeholder: 'Confirm password' });
  const enc = h('select', { class: 'input sm' }, h('option', { value: 'aes' }, 'AES-256 (ZIP)'), h('option', { value: 'zipcrypto' }, 'Traditional ZIP encryption'));
  const split = h('select', { class: 'input sm' }, ...[['0', 'No split'], ['10', '10 MB'], ['50', '50 MB'], ['100', '100 MB'], ['700', '700 MB']].map(([v, t]) => h('option', { value: v }, t)));
  const excl = h('input', { class: 'input', placeholder: 'Exclude extensions, e.g. .tmp .log' });
  const show = h('label', { class: 'row', style: { display: 'flex', gap: '6px' } }, h('input', { type: 'checkbox', onchange: ev => { pw1.type = pw2.type = ev.target.checked ? 'text' : 'password'; } }), 'Show password');
  const updSuffix = () => { const f = fmtIn.value; nameIn.value = nameIn.value.replace(/\.(zip|7z|tar\.gz|tar\.bz2|tar\.xz|tar|gz|bz2|xz)$/i, '') + '.' + f; pw1.disabled = pw2.disabled = enc.disabled = !(f === 'zip'); if (f === '7z') pw1.placeholder = 'Encrypted 7Z not supported in this build'; };
  fmtIn.onchange = updSuffix; updSuffix();
  const row = (t, c) => h('div', { class: 'row', style: { margin: '8px 0' } }, h('div', { class: 'muted small', style: { width: '110px', flex: 'none' } }, t), c);
  const body = h('div', {}, row('Archive name', nameIn), row('Format', fmtIn), row('Compression', lvl), row('Split volumes', split), row('Password', pw1), row('Confirm', pw2), row('Encryption', enc), h('div', { style: { margin: '8px 0' } }, show), row('Exclude', excl), h('div', { class: 'muted small' }, 'Saved next to the selected items. RAR creation is not possible (licence); 7Z has no encryption in this build.'));
  const ok = await new Promise(res => { const m = modal([h('h3', {}, 'Create archive'), body, h('div', { class: 'modal-actions' }, h('button', { class: 'btn', onclick: () => { m.close(); res(false); } }, 'Cancel'), h('button', { class: 'btn primary', onclick: () => { m.close(); res(true); } }, 'Create'))], { onClose: v => v === null && res(false) }); });
  if (!ok) return;
  if (pw1.value !== pw2.value) return toast('Passwords do not match.', 'err');
  const password = pw1.value || null;
  pw1.value = pw2.value = ''; // clear from memory
  const format = fmtIn.value;
  const name = nameIn.value.trim();
  if (!name) return toast('Name the archive.', 'err');
  const exclude = excl.value.split(/\s+/).filter(Boolean);
  const t = prog('Creating ' + name + '...');
  try {
    const p = nativeArch();
    if (p && entries[0].path && entries[0].path.startsWith('/')) {
      const dest = (dstDir === '/' ? '' : dstDir) + '/' + name;
      await callN('archCreate', { srcs: entries.map(x => x.path), dest, format, level: +lvl.value, password, splitMB: +split.value, exclude });
    } else {
      if (format !== 'zip') throw new Error('Creating ' + format.toUpperCase() + ' needs the Android app');
      const { zipEntries } = await import('./file-operations.js');
      await zipEntries(entries, dstRoot, dstDir, {});
    }
    t.remove(); toast('Archive created.', 'ok');
  } catch (e) { t.remove(); toast('Could not create: ' + e.message, 'err', 6000); }
}

// ---------- extract flow ----------
export async function extractFlow(e, mode) { // mode: 'here' | 'to'
  const fs = getFS(e.root);
  let dir = e.path.slice(0, e.path.lastIndexOf('/')) || '/';
  if (mode === 'to') { const { pickFolder } = await import('./file-browser.js'); const d = await pickFolder('Extract to...'); if (!d) return; dir = d.path; }
  let password = null;
  const t = prog('Extracting ' + e.name + '...');
  try {
    let r;
    try { r = nativeArch() && e.path.startsWith('/') ? await extractNative(e, dir, null, null) : await extractDemo(e, fs, dir, null); }
    catch (err) { if (isPwdErr(err)) { password = await askPassword('Password for ' + e.name); if (password == null) throw new Error('Cancelled'); r = await extractNative(e, dir, password, null); password = null; } else throw err; }
    t.remove(); toast(`Extracted ${r.files} files.`, 'ok');
  } catch (err) { t.remove(); if (err.message !== 'Cancelled') toast('Extract failed: ' + err.message, 'err', 6000); }
}

export async function testArchive(e) {
  const t = prog('Testing ' + e.name + '...');
  try { let r; try { r = await callN('archTest', { path: e.path, password: null }); } catch (err) { if (isPwdErr(err)) { const pw = await askPassword('Password for ' + e.name); if (pw == null) throw new Error('Cancelled'); r = await callN('archTest', { path: e.path, password: pw }); } else throw err; }
    t.remove(); toast('Archive is OK.', 'ok', 4000);
  } catch (err) { t.remove(); if (err.message !== 'Cancelled') toast('Test failed: ' + err.message, 'err', 6000); }
}

// ---------- archive browser ----------
export async function openArchive(e, onChanged) {
  const fmt = fmtOf(e.name); if (!fmt) return;
  let entries = [], password = null, cwd = '', sel = new Set(), sortBy = 'name', query = '';
  const info = await (nativeArch() && e.path.startsWith('/') ? callN('archInfo', { path: e.path }).catch(() => null) : null);
  const load = async () => {
    try { entries = await listEntries(e, password); return true; }
    catch (err) { if (isPwdErr(err) && password == null) { password = await askPassword('Password for ' + e.name); if (password != null) return load(); } toast('Cannot open: ' + err.message, 'err', 6000); return false; }
  };
  if (!await load()) return;
  const kids = () => {
    const pre = cwd ? cwd + '/' : '';
    const map = new Map();
    for (const en of entries) { if (cwd && !en.path.startsWith(pre)) continue; const rest = cwd ? en.path.slice(pre.length) : en.path; if (!rest) continue; const i = rest.indexOf('/');
      if (i < 0) { if (!map.has(rest)) map.set(rest, { ...en, name: rest }); }
      else { const d = rest.slice(0, i); if (!map.has(d)) map.set(d, { path: (cwd ? pre : '') + d, dir: true, name: d, size: 0, csize: 0, time: 0, enc: false }); } }
    let a = [...map.values()];
    if (query) a = a.filter(x => x.name.toLowerCase().includes(query));
    a.sort((x, y) => x.dir !== y.dir ? (x.dir ? -1 : 1) : sortBy === 'size' ? y.size - x.size : sortBy === 'date' ? y.time - x.time : sortBy === 'type' ? extOf(x.name).localeCompare(extOf(y.name)) : x.name.localeCompare(y.name, undefined, { numeric: true }));
    return a;
  };
  const list = h('div', { class: 'arc-list' });
  const crumbs = h('div', { class: 'muted small', style: { padding: '4px 12px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } });
  const searchIn = h('input', { class: 'input sm', placeholder: 'Search in archive...', style: { flex: 1 }, oninput: ev => { query = ev.target.value.trim().toLowerCase(); paint(); } });
  const sortSel = h('select', { class: 'input sm', onchange: ev => { sortBy = ev.target.value; paint(); } }, ...[['name', 'Name'], ['size', 'Size'], ['type', 'Type'], ['date', 'Date']].map(([v, t]) => h('option', { value: v }, t)));
  const bar = h('div', { class: 'arc-bar glass' });
  const metaLine = h('div', { class: 'muted small', style: { padding: '2px 12px' } });
  const close = () => { root.remove(); document.removeEventListener('keydown', key); password = null; };
  const key = ev => { if (ev.key === 'Escape') close(); };
  document.addEventListener('keydown', key);
  const refreshNatives = () => { if (onChanged) onChanged(); };

  const doExtractSel = async (paths) => {
    const t = prog('Extracting...');
    try { let r; if (nativeArch() && e.path.startsWith('/')) r = await extractNative(e, e.path.slice(0, e.path.lastIndexOf('/')) || '/', password, paths); else r = await extractDemo(e, getFS(e.root), e.path.slice(0, e.path.lastIndexOf('/')) || '/', paths);
      t.remove(); toast(`Extracted ${r.files} files next to the archive.`, 'ok'); refreshNatives();
    } catch (err) { t.remove(); toast('Extract failed: ' + err.message, 'err', 6000); }
  };
  const preview = async (en) => {
    const ext = extOf(en.name); const k = kindOf(en.name);
    if (k !== 'image') return toast('Preview is for images. Use Extract for other files.', 'info');
    const t = prog('Loading preview...');
    try {
      let url;
      if (nativeArch() && e.path.startsWith('/')) { const r = await callN('archEntry', { path: e.path, entry: en.path, password }); url = (await nativePlugin().fileUrl({ path: JSON.parse(JSON.stringify(r.file)) })).url; }
      else { const items = await unzipBlob(await getFS(e.root).readBlob(e.path)); const it = items.find(x => x.path === en.path); url = URL.createObjectURL(it.blob); }
      t.remove();
      const img = h('img', { src: url, style: { maxWidth: '92vw', maxHeight: '80vh', borderRadius: '12px' } });
      const ov = h('div', { class: 'viewer', onclick: () => ov.remove() }, h('div', { class: 'vw-stage', style: { display: 'flex', alignItems: 'center', justifyContent: 'center' } }, img));
      document.body.append(ov);
    } catch (err) { t.remove(); toast('Preview failed: ' + err.message, 'err'); }
  };
  const paintBar = () => {
    const n = sel.size, zip = canModify(fmt), nat = nativeArch() && e.path.startsWith('/');
    const b = (ic, label, fn, dis) => h('button', { class: 'act-b', disabled: !!dis, onclick: fn }, h('span', { html: icon(ic, 18) }), h('span', { class: 'al' }, label));
    bar.replaceChildren(...[
      h('span', { class: 'act-name' }, h('span', { html: icon('archive', 16) }), h('span', { class: 'act-count' }, n ? n + ' selected' : fmt.toUpperCase())),
      b('archive', 'Extract all', () => doExtractSel(null)),
      b('download', 'Extract sel.', () => doExtractSel([...sel]), !n),
      b('check', 'Test', () => testArchive(e)),
      zip && nat ? b('plus', 'Add files', async () => { toast('Pick files in the Files tab, then use Compress > Add to archive.', 'info', 4000); }) : null,
      zip && nat ? b('trash', 'Remove', async () => { if (!await confirmDialog('Remove ' + n + ' entries from the archive?')) return; const t = prog('Updating archive...'); try { await callN('archRemove', { arch: e.path, entries: [...sel], password }); password = null; t.remove(); toast('Archive updated.', 'ok'); sel.clear(); entries = await listEntries(e, null); paint(); paintBar(); } catch (err) { t.remove(); toast('Remove failed: ' + err.message, 'err'); } }, !n) : null,
      zip && nat ? b('edit', 'Rename', async () => { if (n !== 1) return; const from = [...sel][0]; const to = await promptDialog('Rename entry', from); if (!to || to === from) return; try { await callN('archRename', { arch: e.path, from, to, password }); toast('Renamed.', 'ok'); sel.clear(); entries = await listEntries(e, password); paint(); paintBar(); } catch (err) { toast('Rename failed: ' + err.message, 'err'); } }, n !== 1) : null,
      b('x', 'Close', close),
    ].filter(Boolean));
  };
  const paint = () => {
    crumbs.textContent = e.name + ' / ' + cwd;
    metaLine.textContent = info ? `${info.files} files, ${info.dirs} folders · ${fmtSize(info.usize)} unpacked · ${fmtSize(info.csize)} packed${info.encrypted ? ' · encrypted' : ''}${info.multipart ? ' · ' + info.volumes + ' volumes' : ''}` : `${entries.length} entries`;
    list.replaceChildren(...kids().map(en => {
      const k = en.dir ? 'folder' : kindOf(en.name);
      const rowEl = h('div', { class: 'arc-row' + (sel.has(en.path) ? ' sel' : '') },
        h('span', { class: 'arc-ic', html: icon(k, 18), style: { color: KIND_COLOR[k] || '#9AA5B5' } }),
        h('span', { class: 'arc-nm' }, en.name, en.enc ? ' 🔒' : ''),
        h('span', { class: 'muted small', style: { flex: 'none' } }, en.dir ? '' : fmtSize(en.size)),
        h('input', { type: 'checkbox', checked: sel.has(en.path), onclick: ev => { ev.stopPropagation(); ev.target.checked ? sel.add(en.path) : sel.delete(en.path); paint(); paintBar(); } }));
      rowEl.onclick = () => { if (en.dir) { cwd = en.path; sel.clear(); paint(); paintBar(); } else preview(en); };
      rowEl.oncontextmenu = ev => { ev.preventDefault(); sel.has(en.path) ? sel.delete(en.path) : sel.add(en.path); paint(); paintBar(); };
      let lp; rowEl.addEventListener('pointerdown', () => { lp = setTimeout(() => { sel.has(en.path) ? sel.delete(en.path) : sel.add(en.path); paint(); paintBar(); }, 400); });
      rowEl.addEventListener('pointerup', () => clearTimeout(lp)); rowEl.addEventListener('pointermove', () => clearTimeout(lp));
      return rowEl;
    }), h('div', { style: { height: '120px' } }));
  };
  const root = h('div', { class: 'arc-view' },
    h('div', { class: 'vw-bar glass' },
      h('button', { class: 'ib', 'aria-label': 'Back', html: icon('back'), onclick: () => { if (cwd) { cwd = cwd.slice(0, cwd.lastIndexOf('/')); sel.clear(); paint(); paintBar(); } else close(); } }),
      h('div', { class: 'vw-title' }, e.name),
      h('button', { class: 'ib', 'aria-label': 'Close', html: icon('x'), onclick: close })),
    h('div', { style: { display: 'flex', gap: '6px', padding: '6px 10px' } }, searchIn, sortSel),
    crumbs, metaLine, list, bar);
  document.body.append(root);
  paint(); paintBar();
}
