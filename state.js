// App-wide state: event bus, persisted settings, theme application.
import { idbGet, idbSet } from './util.js';
export const bus = new EventTarget();
export const emit = (name, detail) => bus.dispatchEvent(new CustomEvent(name, { detail }));
export const on = (name, fn) => { bus.addEventListener(name, fn); return () => bus.removeEventListener(name, fn); };

export const DEFAULTS = {
  mode: null, theme: 'dark', ui: 'glass', accent: '#5688FF', thumb: 'large', viewMode: 'large', defaultRoot: 'dashboard', windows: 1,
  mmLayout: 'horizontal', animations: true, sortBy: 'name', sortDir: 1, foldersFirst: true, mmFiles: true, showHidden: false,
  usbAutoOpen: true, usbNotify: true, usbWarn: true, demoSD: false, autoBackup: false
};
export const settings = { ...DEFAULTS };
export async function loadSettings() { Object.assign(settings, DEFAULTS, (await idbGet('prefs', 'settings')) || {}); applySettings(); return settings; }
export async function setSetting(k, v) { settings[k] = v; await idbSet('prefs', 'settings', { ...settings }); applySettings(); emit('settings', { key: k }); }
export function applySettings() {
  const r = document.documentElement;
  r.dataset.theme = settings.theme; r.dataset.style = settings.ui === 'android' ? 'android' : 'glass'; r.style.setProperty('--accent', settings.accent);
  r.classList.toggle('no-anim', !settings.animations);
  const meta = document.querySelector('meta[name=theme-color]'); if (meta) meta.content = settings.theme === 'dark' ? '#10131A' : '#EEF1F7';
}
export const meta = {
  get: async (k, d) => (await idbGet('meta', k)) ?? d,
  set: (k, v) => idbSet('meta', k, v)
};
