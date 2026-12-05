// USB OTG / removable storage manager.
// Real mode: native plugin events (volume mounted/unmounted, USB attach/detach) + Storage Access Framework grants.
// Demo mode: a clearly labeled simulator so the whole flow (notification, new root node, safe disconnect) can be exercised without hardware.
import { buildDemoUSB, buildDemoSD, nativePlugin } from './fs.js';
import { toast, confirmDialog, h, icon } from './util.js';
import { settings, emit } from './state.js';
import { roots, getFS, addRoot, dropRoot, refreshNativeRoots } from './storage-manager.js';
import { activeTransfers, cancelTransfersFor } from './file-operations.js';

export const usbConnected = () => !!getFS('usb') || roots.some(r => r.removable && r.kind === 'usb');

export function initUSB() {
  const P = nativePlugin();
  if (P) {
    P.addListener('usbAttached', async e => { await refreshNativeRoots(); notifyAttached(e && e.name || 'USB storage', e && e.granted === false); });
    P.addListener('usbDetached', syncVolumes);
    P.addListener('volumesChanged', syncVolumes);
  }
}
function notifyAttached(name, needsGrant) {
  if (!settings.usbNotify) return;
  toast(needsGrant ? `${name} connected. Open Settings > Storage permissions to grant access.` : `${name} connected and added to the mind-map.`, 'ok', 5000);
}
export function demoPlug(kind = 'usb') {
  const id = kind; if (getFS(id)) return toast('Already connected', 'info');
  addRoot(kind === 'usb' ? buildDemoUSB() : buildDemoSD()); notifyAttached(kind === 'usb' ? 'USB Pen Drive' : 'SD Card'); emit('usb', { id, attached: true });
}
export async function demoUnplug(kind = 'usb') { // safe ejection with warning
  const fs = getFS(kind); if (!fs) return;
  const busy = activeTransfers().filter(t => t.roots.includes(kind));
  if (busy.length && settings.usbWarn) {
    const ok = await confirmDialog('Transfer in progress', h('div', {}, `${busy.length} active transfer(s) use ${fs.name}. Removing it now would leave partial files. Cancel the transfers and disconnect?`), { ok: 'Cancel transfers and disconnect', danger: true, cancel: 'Keep connected' });
    if (!ok) return;
  }
  await handleDetached(kind, true);
}
export async function handleDetached(id, safe = false) {
  const fs = getFS(id) || roots.find(r => r.removable && !r.mock && r.kind === 'usb'); if (!fs) { if (nativePlugin()) await refreshNativeRoots(); return; }
  const hadXfer = cancelTransfersFor(fs.id, 'Storage was disconnected');
  dropRoot(fs.id); if (nativePlugin()) await refreshNativeRoots();
  toast(hadXfer ? `${fs.name} was disconnected. ${hadXfer} transfer(s) were stopped, some files may be incomplete.` : `${fs.name} ${safe ? 'disconnected safely' : 'was removed'}.`, hadXfer ? 'err' : 'info', 5500);
  emit('usb', { id: fs.id, attached: false });
}

// Native: compare removable volumes before/after a refresh; anything gone is a disconnect (stop its transfers, warn the user).
async function syncVolumes() {
  const before = roots.filter(r => r.removable).map(r => ({ id: r.id, name: r.name }));
  await refreshNativeRoots();
  for (const b of before) if (!getFS(b.id)) {
    const n = cancelTransfersFor(b.id, 'Storage was disconnected');
    toast(n ? `${b.name} was disconnected. ${n} transfer(s) were stopped, some files may be incomplete.` : `${b.name} was removed.`, n ? 'err' : 'info', 6000);
    emit('usb', { id: b.id, attached: false });
  }
}
