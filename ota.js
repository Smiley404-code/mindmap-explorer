// Over-the-air updater (Android app only). Checks the published site for a newer version of the app code, downloads it into
// Cache Storage, and the service worker (sw.js) serves it on the next start. Native plugin changes still need a new APK.
import { toast } from './util.js';
export const APK_BUILD = 4; // bump together with versionCode in android/app/build.gradle
const BASE = (window.__MM_OTA_BASE || 'https://smiley404-code.github.io/mindmap-explorer').replace(/\/$/, '');
const isNative = () => !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
const timeout = (ms, p) => Promise.race([p, new Promise((_, r) => setTimeout(() => r(new Error('timeout')), ms))]);
const key = n => n === 'styles.css' ? '/styles.css' : '/js/' + n;

export async function initOTA() {
  if (!isNative() || !('serviceWorker' in navigator) || !window.caches) return;
  try { await navigator.serviceWorker.register('/sw.js'); } catch { return; }
  const ok = localStorage.getItem('mm_active'); if (ok) localStorage.removeItem('mm_fail_' + ok); // this start worked
  setTimeout(checkUpdate, 4000);
}
export async function checkUpdate(manual) {
  try {
    const r = await timeout(8000, fetch(BASE + '/version.json?t=' + Date.now(), { cache: 'no-store' }));
    if (!r.ok) throw new Error('HTTP ' + r.status); const v = await r.json();
    const cur = localStorage.getItem('mm_active') || (await (await fetch('/version.json', { cache: 'no-store' })).json()).version;
    if (!v.version || !Array.isArray(v.files) || !v.files.length || !v.hashes) throw new Error('bad manifest');
    if (v.version === cur) { if (manual) toast('You have the latest version.', 'ok'); return 'current'; }
    if (v.version === localStorage.getItem('mm_bad')) return 'bad';
    if (v.minApk && v.minApk > APK_BUILD) { toast('A new app file is needed for the latest update. Ask for the new APK.', 'info', 6000); return 'needs-apk'; }
    const c = await caches.open('mm-ota-' + v.version);
    for (const n of v.files) {
      const f = await timeout(30000, fetch(`${BASE}/${n}?v=${encodeURIComponent(v.version)}`, { cache: 'no-store' }));
      if (!f.ok) throw new Error(n + ' HTTP ' + f.status);
      const body = await f.blob(); if (!body.size) throw new Error(n + ' empty');
      const hx = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await body.arrayBuffer()))].map(b => b.toString(16).padStart(2, '0')).join('');
      if (hx !== v.hashes[n]) throw new Error(n + ' failed integrity check');
      await c.put(key(n), new Response(body, { headers: { 'content-type': n.endsWith('.css') ? 'text/css' : 'text/javascript' } }));
    }
    const m = await caches.open('mm-ota-meta'); const old = await m.match('/active');
    await m.put('/active', new Response(v.version));
    localStorage.setItem('mm_active', v.version); localStorage.setItem('mm_fail_' + v.version, '0');
    if (old) { const ov = await old.text(); if (ov !== v.version) caches.delete('mm-ota-' + ov); }
    toast('Update downloaded. Restart the app to use it.', 'ok', 8000);
    return 'downloaded';
  } catch (e) { if (manual) toast('Could not check for updates: ' + e.message, 'err'); return 'error'; }
}
