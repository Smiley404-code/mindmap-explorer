// Settings UI and backup (export/import of preferences, favorites and trash records).
import { checkUpdate, APK_BUILD } from './ota.js';
import { h, icon, toast, confirmDialog } from './util.js';
import { settings, setSetting, DEFAULTS, meta, emit } from './state.js';
import { roots, addWebFolder, removeWebFolder, initStorage, refreshNativeRoots } from './storage-manager.js';
import { nativePlugin } from './fs.js';
import { clearThumbs } from './media-preview.js';

const ACCENTS = ['#5688FF', '#34D399', '#F472B6', '#FBBF24', '#A78BFA', '#F87171', '#38BDF8'];
export function renderSettings(host, { remode }) {
  host.replaceChildren(); const P = nativePlugin();
  const row = (label, desc, ctl) => h('div', { class: 'set-row' }, h('div', {}, h('div', { class: 'sl' }, label), desc && h('div', { class: 'muted small' }, desc)), ctl);
  const sel = (key, opts, num) => h('select', { class: 'input sm', 'aria-label': key, onchange: e => setSetting(key, num ? +e.target.value : e.target.value) }, opts.map(([v, n]) => h('option', { value: v, selected: String(settings[key]) === String(v) }, n)));
  const tog = key => h('button', { class: 'switch' + (settings[key] ? ' on' : ''), role: 'switch', 'aria-checked': !!settings[key], 'aria-label': key, onclick: e => { setSetting(key, !settings[key]); e.currentTarget.classList.toggle('on'); e.currentTarget.setAttribute('aria-checked', !!settings[key]); } }, h('i'));
  const sec = (t, ...r) => h('section', { class: 'set-sec glass' }, h('h3', {}, t), ...r);
  const permBox = h('div', { class: 'perm-list' });
  async function paintPerm() {
    permBox.replaceChildren();
    if (P) {
      const a = await P.hasAllFiles().catch(() => ({ granted: false }));
      permBox.append(row('All files access (internal storage)', 'Needed to browse the whole internal storage. Android shows a system screen where you allow it.', a.granted ? h('span', { class: 'ok-pill' }, 'Granted') : h('button', { class: 'btn sm primary', onclick: async () => { await P.requestAllFiles(); toast('Allow access in the system screen, then come back.', 'info', 5000); } }, 'Grant')));
      for (const r of roots.filter(r => r.removable)) permBox.append(row(r.name, 'Removable storage uses the Android folder-access prompt.', r.granted ? h('button', { class: 'btn sm', onclick: async () => { await P.revokeVolumeAccess({ id: r.id }); await refreshNativeRoots(); paintPerm(); } }, 'Revoke') : h('button', { class: 'btn sm primary', onclick: async () => { try { await P.requestVolumeAccess({ id: r.id }); await refreshNativeRoots(); paintPerm(); } catch (e) { toast(e.message, 'err'); } } }, 'Grant access')));
    } else if (settings.mode === 'device') {
      for (const r of roots) permBox.append(row(r.name, 'Folder opened in this browser', h('button', { class: 'btn sm', onclick: async () => { await removeWebFolder(r.id); paintPerm(); } }, 'Remove')));
      permBox.append(row('Open another folder', window.showDirectoryPicker ? 'Browsers only reach folders you choose.' : 'This browser cannot open folders.', h('button', { class: 'btn sm primary', disabled: !window.showDirectoryPicker, onclick: async () => { try { await addWebFolder(); paintPerm(); } catch (e) { if (e.name !== 'AbortError') toast(e.message, 'err'); } } }, 'Choose folder')));
    } else permBox.append(h('div', { class: 'muted small' }, 'Demo mode uses sample data and needs no permissions.'));
  }
  paintPerm();
  host.append(h('div', { class: 'settings' }, h('h2', {}, 'Settings'),
    (P ? sec('App updates', row('Update', 'The app downloads new versions of itself when online. Restart the app after it says downloaded.', h('button', { class: 'btn sm primary', onclick: () => checkUpdate(true) }, 'Check now'))) : sec('Data source', row('Mode', settings.mode === 'demo' ? 'Demo uses generated sample files. Real mode uses actual storage.' : 'Real storage mode.', h('div', { class: 'seg-btns' }, ...[['demo', 'Demo data'], ['device', P ? 'Real (Android)' : 'Real (this browser)']].map(([m, n]) => h('button', { class: 'chip' + (settings.mode === m ? ' on' : ''), onclick: () => remode(m) }, n)))), settings.mode === 'demo' && row('Demo SD card', 'Show an SD card in demo mode', tog('demoSD')))),
    sec('Appearance', row('Style', 'Android (Material) or iOS-style glass', sel('ui', [['glass', 'Glass (iOS-style)'], ['android', 'Android (Material)']])), row('Theme', null, sel('theme', [['dark', 'Dark'], ['light', 'Light']])), row('Accent color', null, h('div', { class: 'swatches' }, ...ACCENTS.map(c => h('button', { class: 'sw' + (settings.accent === c ? ' on' : ''), style: { background: c }, 'aria-label': 'Accent ' + c, onclick: e => { setSetting('accent', c); [...e.currentTarget.parentNode.children].forEach(x => x.classList.toggle('on', x === e.currentTarget)); } })))), row('Animations', 'Smooth transitions', tog('animations'))),
    sec('Files', row('Default view', null, sel('viewMode', [['large', 'Large thumbnails'], ['medium', 'Medium thumbnails'], ['list', 'Detailed list']])), row('Default opening folder', null, h('select', { class: 'input sm', onchange: e => setSetting('defaultRoot', e.target.value) }, h('option', { value: 'dashboard', selected: settings.defaultRoot === 'dashboard' }, 'Start page'), ...roots.map(r => h('option', { value: r.id, selected: settings.defaultRoot === r.id }, r.name)))),
      row('Default windows', null, sel('windows', [[1, 'One window'], [2, 'Two side by side'], [4, 'Four (2 x 2)']], true)), row('Sort by', null, sel('sortBy', [['name', 'Name'], ['mtime', 'Date modified'], ['size', 'Size'], ['kind', 'Type']])), row('Sort order', null, sel('sortDir', [[1, 'Ascending'], [-1, 'Descending']], true)), row('Folders first', null, tog('foldersFirst')), row('Show hidden files', 'Names starting with a dot', tog('showHidden'))),
    sec('Mind-map', row('Layout', null, sel('mmLayout', [['horizontal', 'Horizontal'], ['vertical', 'Vertical'], ['radial', 'Radial']])), row('Show files as nodes', 'Up to 12 per folder, with a "more" node', tog('mmFiles'))),
    sec('Storage permissions', permBox),
    sec('USB', row('Show notification on connect', null, tog('usbNotify')), row('Warn before disconnect during transfers', null, tog('usbWarn')), row('Open USB in mind-map when connected', null, tog('usbAutoOpen'))),
    sec('Backup', row('Export settings backup', 'Settings, favorites and trash records as a JSON file', h('button', { class: 'btn sm', onclick: async () => { const data = { v: 1, settings, favorites: await meta.get('favorites', []), trash: await meta.get('trash', []) }; const a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' })), download: 'mindmap-explorer-backup.json' }); document.body.append(a); a.click(); a.remove(); } }, 'Export')),
      row('Restore from backup', null, h('button', { class: 'btn sm', onclick: () => { const i = h('input', { type: 'file', accept: '.json' }); i.onchange = async () => { try { const d = JSON.parse(await i.files[0].text()); if (d.settings) for (const k of Object.keys(DEFAULTS)) if (k in d.settings && k !== 'mode') await setSetting(k, d.settings[k]); if (d.favorites) await meta.set('favorites', d.favorites); if (d.trash) await meta.set('trash', d.trash); toast('Backup restored', 'ok'); emit('favorites'); } catch { toast('That is not a valid backup file.', 'err'); } }; i.click(); } }, 'Restore')),
      row('Clear thumbnail cache', null, h('button', { class: 'btn sm', onclick: () => { clearThumbs(); toast('Cache cleared', 'ok'); } }, 'Clear'))),
    h('div', { class: 'muted small pad' }, `MindMap Explorer \u00B7 app build ${APK_BUILD} \u00B7 content ${localStorage.getItem('mm_active') || 'built-in'}`)));
}
