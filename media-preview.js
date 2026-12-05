// Thumbnails (progressive, cached, concurrency-limited) and the full-screen preview viewer.
import { h, icon, ico, fmtSize, fmtDur, fmtDate, toast, modal, extOf, KIND_COLOR, $ } from './util.js';
import { getFS, pushRecent } from './storage-manager.js';
import { shareEntries } from './file-operations.js';

const cache = new Map(), MAX = 350; // ref|size -> {url,w,h,dur}
const queue = []; let running = 0; const LIMIT = 4;
function pump() {
  while (running < LIMIT && queue.length) {
    const job = queue.shift(); if (job.skip && job.skip()) { job.res(null); continue; }
    running++; job.run().then(job.res, () => job.res(null)).finally(() => { running--; pump(); });
  }
}
export function getThumb(e, size = 256, skip) {
  const key = e.ref + '|' + e.mtime + '|' + size; if (cache.has(key)) { const v = cache.get(key); cache.delete(key); cache.set(key, v); return Promise.resolve(v); }
  return new Promise(res => {
    queue.push({ skip, res: v => { if (v) { cache.set(key, v); if (cache.size > MAX) { const k = cache.keys().next().value; const old = cache.get(k); cache.delete(k); old && old.url.startsWith('blob:') && URL.revokeObjectURL(old.url); } } res(v); },
      run: async () => { const fs = getFS(e.root); return fs.thumb({ ...e }, size); } });
    pump();
  });
}
export function clearThumbs() { for (const v of cache.values()) v && v.url && v.url.startsWith('blob:') && URL.revokeObjectURL(v.url); cache.clear(); }

// element showing an actual thumbnail when available, else a typed icon
export function thumbBox(e, size = 256, { play = true, onMeta } = {}) {
  const box = h('div', { class: 'thumb k-' + e.kind, style: { '--kc': KIND_COLOR[e.kind] || KIND_COLOR.other } }, h('span', { class: 'ticon', html: icon(e.kind, Math.min(40, size / 4)) }));
  if (e.kind === 'image' || e.kind === 'video') {
    getThumb(e, size, () => !box.isConnected && box.dataset.seen).then(t => {
      if (!t) return; const img = h('img', { src: t.url, alt: e.name, draggable: 'false', loading: 'lazy' }); img.onload = () => box.classList.add('loaded');
      box.prepend(img); if (t.w && !e.w) { e.w = t.w; e.h = t.h; } if (t.dur != null && e.dur == null) e.dur = t.dur; onMeta && onMeta(t);
    });
    setTimeout(() => box.dataset.seen = '1', 0);
    if (e.kind === 'video' && play) box.append(h('span', { class: 'playbadge', html: icon('play', 18) }));
  }
  return box;
}

export function stopMedia(m) { try { m.pause(); m.removeAttribute('src'); m.load(); } catch {} }
// ---------- viewer ----------
export function openViewer(list, start) {
  const items = list.filter(e => !e.isDir); if (!items.length) return;
  let i = Math.max(0, items.indexOf(list[start])); if (i < 0) i = 0;
  const stage = h('div', { class: 'vw-stage' }), title = h('div', { class: 'vw-title' }), info = h('div', { class: 'vw-info' }), counter = h('span', { class: 'muted' });
  let urls = [], cleanup = () => {};
  const root = h('div', { class: 'viewer', tabindex: '-1' },
    h('div', { class: 'vw-bar glass' }, h('button', { class: 'ib', 'aria-label': 'Close', html: icon('x'), onclick: () => close() }), title, counter, h('button', { class: 'btn sm vw-stop', 'aria-label': 'Stop', onclick: () => close() }, 'Stop'),
      h('button', { class: 'ib', 'aria-label': 'Full screen', html: icon('fullscreen'), onclick: () => (document.fullscreenElement ? document.exitFullscreen() : root.requestFullscreen && root.requestFullscreen().catch(() => {})) })),
    h('button', { class: 'vw-nav l ib glass', 'aria-label': 'Previous', html: icon('back', 22), onclick: () => go(-1) }), stage,
    h('button', { class: 'vw-nav r ib glass', 'aria-label': 'Next', html: icon('fwd', 22), onclick: () => go(1) }), info);
  function close() { cleanup(); root.querySelectorAll('video,audio').forEach(stopMedia); urls.forEach(u => u.startsWith('blob:') && URL.revokeObjectURL(u)); document.removeEventListener('keydown', key); if (document.fullscreenElement) document.exitFullscreen(); root.remove(); }
  const key = ev => { if (ev.key === 'Escape') close(); else if (ev.key === 'ArrowRight') go(1); else if (ev.key === 'ArrowLeft') go(-1); };
  document.addEventListener('keydown', key);
  function go(d) { i = (i + d + items.length) % items.length; show(); }
  async function show() {
    cleanup(); cleanup = () => {}; urls.forEach(u => u.startsWith('blob:') && URL.revokeObjectURL(u)); urls = [];
    const e = items[i], fs = getFS(e.root); stage.replaceChildren(h('div', { class: 'spinner' })); title.textContent = e.name; counter.textContent = `${i + 1} / ${items.length}`;
    root.querySelectorAll('.vw-nav').forEach(b => b.style.display = items.length > 1 ? '' : 'none');
    const meta = await fs.meta(e).catch(() => ({})); if (meta.w) { e.w = meta.w; e.h = meta.h; } if (meta.dur != null) e.dur = meta.dur;
    info.textContent = [e.ext.toUpperCase() || 'FILE', fmtSize(e.size), e.w ? `${e.w} x ${e.h}` : null, e.dur != null ? fmtDur(e.dur) : null, fmtDate(e.mtime)].filter(Boolean).join('  |  ');
    pushRecent(e);
    try {
      if (e.kind === 'image') { const url = await fs.url(e); urls.push(url); stage.replaceChildren(zoomable(url, e.name)); }
      else if (e.kind === 'video') {
        const url = await fs.url(e).catch(err => { throw err; }); urls.push(url);
        const v = h('video', { src: url, controls: true, playsinline: true, autoplay: true, class: 'vw-media' }); v.onerror = () => stage.replaceChildren(h('div', { class: 'empty' }, 'This video format cannot be played in the app. ', fs.mock ? 'Demo clips need MediaRecorder support.' : ''));
        cleanup = () => stopMedia(v); stage.replaceChildren(v);
      } else if (e.kind === 'audio') {
        const url = await fs.url(e); urls.push(url);
        let au; stage.replaceChildren(h('div', { class: 'audio-card glass' }, h('div', { class: 'audio-art', html: icon('audio', 64) }), h('div', { class: 'vw-title' }, e.name), au = h('audio', { src: url, controls: true, autoplay: true })));
        cleanup = () => stopMedia(au);
      } else if (e.kind === 'pdf') {
        const url = await fs.url(e); urls.push(url);
        stage.replaceChildren(h('iframe', { src: url, class: 'vw-pdf', title: e.name }), h('a', { class: 'btn pdf-open', href: url, target: '_blank', rel: 'noopener' }, 'Open PDF in new tab'));
      } else if (['txt', 'md', 'json', 'csv', 'html', 'js', 'css', 'xml', 'log'].includes(e.ext)) {
        const b = await fs.readBlob(e.path); const txt = await b.slice(0, 200000).text(); stage.replaceChildren(h('pre', { class: 'vw-text glass' }, txt));
      } else {
      const fso = getFS(e.root); const btns = [];
      if (e.kind === 'archive') btns.unshift(h('button', { class: 'btn primary', onclick: async () => { close(); const A = await import('./archive.js'); A.openArchive(e); } }, 'Open archive'));
      if (fso.openWith) btns.push(h('button', { class: 'btn primary', onclick: () => fso.openWith(e).catch(err => toast('Could not open: ' + err.message, 'err')) }, e.kind === 'apk' ? 'Install APK' : 'Open with'));
      btns.push(h('button', { class: 'btn', onclick: () => shareEntries([e]) }, 'Share'));
      stage.replaceChildren(h('div', { class: 'empty' }, h('span', { html: icon(e.kind, 56) }), h('div', {}, e.name), h('div', { class: 'muted' }, 'No preview available for this file type.'), h('div', { class: 'row-btns', style: { marginTop: '14px', justifyContent: 'center' } }, ...btns)));
    }
    } catch (err) { stage.replaceChildren(h('div', { class: 'empty' }, 'Could not open this file: ' + err.message)); }
  }
  document.body.append(root); root.focus(); show(); return { close };
}

function zoomable(url, alt) {
  const img = h('img', { src: url, alt, class: 'vw-img', draggable: 'false' }), wrap = h('div', { class: 'zoomwrap' }, img);
  let s = 1, x = 0, y = 0; const pts = new Map(); let pd = 0, drag = null;
  const apply = () => { img.style.transform = `translate(${x}px,${y}px) scale(${s})`; };
  const zoomAt = (f, cx, cy) => { const r = wrap.getBoundingClientRect(); const px = cx - r.left - r.width / 2, py = cy - r.top - r.height / 2; const ns = Math.max(1, Math.min(8, s * f)); x = px - (px - x) * (ns / s); y = py - (py - y) * (ns / s); s = ns; if (s === 1) { x = 0; y = 0; } apply(); };
  wrap.addEventListener('wheel', ev => { ev.preventDefault(); zoomAt(ev.deltaY < 0 ? 1.15 : 1 / 1.15, ev.clientX, ev.clientY); }, { passive: false });
  wrap.addEventListener('dblclick', ev => { s > 1 ? (s = 1, x = y = 0, apply()) : zoomAt(2.5, ev.clientX, ev.clientY); });
  wrap.addEventListener('pointerdown', ev => { wrap.setPointerCapture(ev.pointerId); pts.set(ev.pointerId, ev); drag = { x: ev.clientX - x, y: ev.clientY - y }; if (pts.size === 2) { const [a, b] = [...pts.values()]; pd = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY); } });
  wrap.addEventListener('pointermove', ev => {
    if (!pts.has(ev.pointerId)) return; pts.set(ev.pointerId, ev);
    if (pts.size === 2) { const [a, b] = [...pts.values()]; const d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY); zoomAt(d / pd, (a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2); pd = d; }
    else if (s > 1 && drag) { x = ev.clientX - drag.x; y = ev.clientY - drag.y; apply(); }
  });
  const up = ev => { pts.delete(ev.pointerId); drag = null; }; wrap.addEventListener('pointerup', up); wrap.addEventListener('pointercancel', up);
  const ctl = h('div', { class: 'zoom-ctl glass' }, h('button', { class: 'ib', 'aria-label': 'Zoom out', html: icon('zoomout'), onclick: () => { const r = wrap.getBoundingClientRect(); zoomAt(1 / 1.4, r.left + r.width / 2, r.top + r.height / 2); } }),
    h('button', { class: 'ib', 'aria-label': 'Zoom in', html: icon('zoomin'), onclick: () => { const r = wrap.getBoundingClientRect(); zoomAt(1.4, r.left + r.width / 2, r.top + r.height / 2); } }));
  wrap.append(ctl); return wrap;
}
