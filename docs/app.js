/* WikiSpeed Tablebases — dependency-free static probe.
 *
 * Data flow:
 *   endings.json.gz          list of precomputed endings + layer counts
 *   endings/<hex>/<idx>.wtd  one uint8 distance per article (zstd)
 *   titles/NNN.gz            node id -> title (256 chunks)
 *   pageids/XX.gz            page id -> node id (256 buckets)
 *   forward/NNNN.gz          delta-coded out-links (4096 chunks)
 *
 * The only runtime API call is title resolution / autocomplete against the
 * Wikipedia action API.  All distance and path queries are local.
 */
'use strict';

const NONE = 0xffffffff;
const UNREACHABLE = 255;
const WTD_HEADER_SIZE = 1080;
const PAGE_SIZE = 50;

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const nf = new Intl.NumberFormat('en-US');
const fmt = (n) => nf.format(n);
const compact = (n) => {
  if (n >= 1e9) return (n / 1e9).toFixed(n >= 1e10 ? 0 : 1) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + 'k';
  return String(n);
};
const bytes = (b) => (b >= 1e9 ? (b / 1e9).toFixed(2) + ' GB' : (b / 1e6).toFixed(1) + ' MB');
const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const wikiUrl = (title) =>
  'https://en.wikipedia.org/wiki/' + encodeURIComponent(title.replace(/ /g, '_')).replace(/%2F/g, '/');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pad = (n, w) => String(n).padStart(w, '0');
const hex2 = (n) => (n & 0xff).toString(16).padStart(2, '0');
const norm = (s) => {
  s = s.replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  if (s && s[0] >= 'a' && s[0] <= 'z') s = s[0].toUpperCase() + s.slice(1);
  return s;
};
const distClass = (d) => (d === UNREACHABLE ? 'inf' : d >= 6 ? 'd6' : d === 5 ? 'd5' : d === 4 ? 'd4' : '');

/* ------------------------------------------------------------------ config */
const qsp = new URLSearchParams(location.search);
const LOCAL = location.protocol === 'file:' || ['localhost', '127.0.0.1', ''].includes(location.hostname);
const HF_DATASET = 'https://huggingface.co/datasets/micpilar/wikipedia-speedrun-tablebases/resolve/main';
const trimSlash = (s) => s.replace(/\/+$/, '');
const SITE_BASE = trimSlash(
  qsp.get('data') || (LOCAL ? new URL('../site_data/', location.href).href : HF_DATASET + '/site')
);
const DATASET_BASE = trimSlash(
  qsp.get('dataset') || (LOCAL ? new URL('../', location.href).href : HF_DATASET)
);

const state = {
  lastView: null,
  manifest: null,
  endings: [],
  endingMap: new Map(),
  endingLower: new Map(),
  titleIndex: null,
  forwardIndex: null,
  tb: new Map(),
  titleChunks: new Map(),
  pageidBuckets: new Map(),
  forward: new Map(),
  layerCache: new Map(),
  opensearch: new Map(),
  start: null,
  current: null,
  probeSeq: 0,
  routes: { view: 'probe', params: new URLSearchParams() },
  endingsView: { q: '', sort: 'title', page: 0 },
  layers: { end: null, layer: 1, page: 0, ids: null, titles: new Map(), filter: '' },
};

const el = {
  progress: $('#progress'),
  progressBar: $('#progress-bar'),
  toasts: $('#toasts'),
  start: $('#start-input'),
  startMenu: $('#start-menu'),
  startHint: $('#start-hint'),
  end: $('#end-input'),
  endMenu: $('#end-menu'),
  endHint: $('#end-hint'),
  form: $('#probe-form'),
  submit: $('#probe-submit'),
  swap: $('#swap-btn'),
  result: $('#result'),
  examples: $('#examples'),
  ticker: $('#stat-ticker'),
  snapshot: $('#snapshot-label'),
  theme: $('#theme-toggle'),
  endingsSearch: $('#endings-search'),
  endingsSort: $('#endings-sort'),
  endingsTable: $('#endings-table tbody'),
  endingsCount: $('#endings-count'),
  endingsPagination: $('#endings-pagination'),
  endingsHeadStats: $('#endings-head-stats'),
  layersForm: $('#layers-form'),
  layersEnd: $('#layers-end-input'),
  layersEndMenu: $('#layers-end-menu'),
  layersContent: $('#layers-content'),
  aboutStats: $('#about-stats'),
  aboutHist: $('#about-hist'),
  aboutHeadStats: $('#about-head-stats'),
};

/* ------------------------------------------------------------------ fetch */
let tasks = 0;
let progressTimer = null;
function taskStart() {
  tasks++;
  clearTimeout(progressTimer);
  el.progress.classList.add('active');
  el.progressBar.style.width = Math.min(88, 10 + tasks * 9) + '%';
}
function taskEnd() {
  tasks = Math.max(0, tasks - 1);
  if (tasks === 0) {
    el.progressBar.style.width = '100%';
    progressTimer = setTimeout(() => {
      el.progress.classList.remove('active');
      el.progressBar.style.width = '0';
    }, 320);
  }
}
async function fetchBytes(url) {
  taskStart();
  try {
    let last;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(url, { mode: 'cors', credentials: 'omit' });
        if (!res.ok) {
          const err = new Error(res.status === 404 ? 'not-found' : `HTTP ${res.status}`);
          err.status = res.status;
          throw err;
        }
        return new Uint8Array(await res.arrayBuffer());
      } catch (e) {
        last = e;
        if (e.status === 404 || attempt === 1) throw e;
        await sleep(500);
      }
    }
    throw last;
  } finally {
    taskEnd();
  }
}
async function fetchJSON(url) {
  const r = await fetch(url, { mode: 'cors', credentials: 'omit', headers: { Accept: 'application/json' } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}
async function gunzip(buf) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('This browser does not support gzip decompression. Try a current Chrome, Firefox, Safari or Edge.');
  }
  const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
function zstd(buf) {
  if (!window.fzstd) throw new Error('The zstd decoder failed to load. Check that vendor/fzstd.js is present.');
  return window.fzstd.decompress(buf);
}
function lru(map, key, value, max) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > max) map.delete(map.keys().next().value);
  return value;
}
function toast(msg, kind = 'ok') {
  const node = document.createElement('div');
  node.className = 'toast ' + kind;
  node.innerHTML = `<svg><use href="#i-${kind === 'error' ? 'warning' : 'check'}"/></svg><span>${esc(msg)}</span>`;
  el.toasts.appendChild(node);
  setTimeout(() => {
    node.classList.add('out');
    setTimeout(() => node.remove(), 240);
  }, 3400);
}
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('Copied to clipboard');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); toast('Copied to clipboard'); }
    catch { toast('Could not copy', 'error'); }
    ta.remove();
  }
}

/* ------------------------------------------------------------------ data */
async function loadCore() {
  taskStart();
  try {
    const manifest = await fetchJSON(`${SITE_BASE}/manifest.json`);
    state.manifest = manifest;
    const raw = await fetchBytes(`${SITE_BASE}/endings.json.gz`);
    state.endings = JSON.parse(new TextDecoder().decode(await gunzip(raw)));
    state.endings.sort((a, b) => a.t.localeCompare(b.t, 'en'));
    for (const e of state.endings) {
      state.endingMap.set(e.t, e);
      state.endingLower.set(e.t.toLowerCase(), e);
    }
    el.snapshot.textContent = manifest.snapshot;
    document.title = 'WikiSpeed Tablebases — ' + manifest.snapshot;
  } finally {
    taskEnd();
  }
}

function findEnding(title) {
  const t = norm(title);
  return state.endingMap.get(t) || state.endingLower.get(t.toLowerCase()) || null;
}

async function getTitleIndex() {
  if (state.titleIndex) return state.titleIndex;
  state.titleIndex = await fetchJSON(`${SITE_BASE}/titles/index.json`);
  return state.titleIndex;
}

async function getTitleChunk(c) {
  if (state.titleChunks.has(c)) {
    const v = state.titleChunks.get(c);
    state.titleChunks.delete(c);
    state.titleChunks.set(c, v);
    return v;
  }
  const raw = await fetchBytes(`${SITE_BASE}/titles/${pad(c, 3)}.gz`);
  const text = new TextDecoder().decode(await gunzip(raw));
  const byIdx = new Map();
  const byTitle = new Map();
  for (const line of text.split('\n')) {
    if (!line) continue;
    const tab = line.indexOf('\t');
    const idx = Number(line.slice(0, tab));
    const title = line.slice(tab + 1);
    byIdx.set(idx, title);
    byTitle.set(title, idx);
  }
  const chunk = { byIdx, byTitle };
  lru(state.titleChunks, c, chunk, 8);
  return chunk;
}

async function getTitles(ids) {
  const index = await getTitleIndex();
  const groups = new Map();
  for (const id of ids) {
    const c = Math.floor(id / index.chunk_nodes);
    if (!groups.has(c)) groups.set(c, []);
    groups.get(c).push(id);
  }
  const chunks = new Map();
  await Promise.all(Array.from(groups.keys()).map(async (c) => chunks.set(c, await getTitleChunk(c))));
  return ids.map((id) => {
    const c = Math.floor(id / index.chunk_nodes);
    return chunks.get(c).byIdx.get(id) || `(node ${id})`;
  });
}

async function getPageidBucket(b) {
  if (state.pageidBuckets.has(b)) {
    const v = state.pageidBuckets.get(b);
    state.pageidBuckets.delete(b);
    state.pageidBuckets.set(b, v);
    return v;
  }
  const raw = await fetchBytes(`${SITE_BASE}/pageids/${hex2(b)}.gz`);
  const buf = await gunzip(raw);
  lru(state.pageidBuckets, b, buf, 8);
  return buf;
}

async function nodeForPageid(pid) {
  pid = pid >>> 0;
  const b = pid & 0xff;
  const buf = await getPageidBucket(b);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const n = buf.byteLength >> 3;
  let lo = 0, hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const p = dv.getUint32(mid * 8, true);
    if (p < pid) lo = mid + 1;
    else hi = mid;
  }
  if (lo < n && dv.getUint32(lo * 8, true) === pid) return dv.getUint32(lo * 8 + 4, true);
  return null;
}

function cmpBytes(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
}
const enc = new TextEncoder();
async function localTitleLookup(title) {
  title = norm(title);
  const index = await getTitleIndex();
  const q = enc.encode(title);
  let c = 0;
  for (let i = 0; i < index.chunks.length; i++) {
    const first = enc.encode(index.chunks[i].first);
    if (cmpBytes(first, q) <= 0) c = i;
    else break;
  }
  let chunk = await getTitleChunk(c);
  let idx = chunk.byTitle.get(title);
  if (idx === undefined) {
    const lower = title.toLowerCase();
    for (const [t, i] of chunk.byTitle) {
      if (t.toLowerCase() === lower) { idx = i; break; }
    }
  }
  if (idx === undefined) return null;
  return { idx, title, pageid: null };
}

/* ------------------------------------------------------------------ tablebase */
function parseWtd(buf, expectedIdx) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  if (magic !== 'WTD1') throw new Error('Bad table header');
  const version = dv.getUint32(4, true);
  const n = dv.getUint32(8, true);
  const target = dv.getUint32(12, true);
  const pageid = dv.getUint32(16, true);
  const maxd = dv.getUint8(20);
  const flags = dv.getUint8(21);
  const usize = Number(dv.getBigUint64(24, true));
  const csize = Number(dv.getBigUint64(32, true));
  const counts = new Array(256);
  for (let i = 0; i < 256; i++) counts[i] = dv.getUint32(40 + i * 4, true);
  if (version !== 1) throw new Error('Unsupported table version');
  if (target !== expectedIdx) throw new Error('Table target does not match the requested ending');
  if (n !== state.manifest.articles) throw new Error('Table was built for a different graph');
  const payload = buf.subarray(WTD_HEADER_SIZE, WTD_HEADER_SIZE + csize);
  if (payload.length !== csize) throw new Error('Truncated table payload');
  const dist = flags & 1 ? zstd(payload) : payload;
  if (dist.length !== n) throw new Error('Bad distance array length');
  let max = 0;
  for (let d = 254; d >= 0; d--) if (counts[d]) { max = d; break; }
  let sum = 0, reach = 0;
  for (let d = 0; d <= max; d++) { sum += d * counts[d]; reach += counts[d]; }
  return { dist, counts, max, pageid, bytes: csize, usize, mean: reach ? sum / reach : 0 };
}

async function loadTablebase(idx) {
  if (state.tb.has(idx)) {
    const v = state.tb.get(idx);
    state.tb.delete(idx);
    state.tb.set(idx, v);
    return v;
  }
  const path = `${DATASET_BASE}/endings/${hex2(idx)}/${idx}.wtd`;
  const buf = await fetchBytes(path);
  const tb = parseWtd(buf, idx);
  lru(state.tb, idx, tb, 4);
  return tb;
}

async function getForwardIndex() {
  if (state.forwardIndex) return state.forwardIndex;
  state.forwardIndex = await fetchJSON(`${SITE_BASE}/forward/index.json`);
  return state.forwardIndex;
}

async function getForwardChunk(c) {
  if (state.forward.has(c)) {
    const v = state.forward.get(c);
    state.forward.delete(c);
    state.forward.set(c, v);
    return v;
  }
  const raw = await fetchBytes(`${SITE_BASE}/forward/${pad(c, 4)}.gz`);
  const buf = await gunzip(raw);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const start = dv.getUint32(0, true);
  const count = dv.getUint32(4, true);
  const offs = new Uint32Array(count + 1);
  for (let i = 0; i <= count; i++) offs[i] = dv.getUint32(8 + i * 4, true);
  const edgeBase = 8 + (count + 1) * 4;
  const nEdges = (buf.byteLength - edgeBase) >> 2;
  let deltas;
  if ((buf.byteOffset + edgeBase) % 4 === 0) {
    deltas = new Uint32Array(buf.buffer, buf.byteOffset + edgeBase, nEdges);
  } else {
    deltas = new Uint32Array(nEdges);
    for (let i = 0; i < nEdges; i++) deltas[i] = dv.getUint32(edgeBase + i * 4, true);
  }
  const chunk = { start, count, offs, deltas };
  lru(state.forward, c, chunk, 12);
  return chunk;
}

async function outLinks(u) {
  const index = await getForwardIndex();
  const c = Math.floor(u / index.chunk_nodes);
  const chunk = await getForwardChunk(c);
  const local = u - chunk.start;
  if (local < 0 || local >= chunk.count) throw new Error('Node outside forward chunk');
  const a = chunk.offs[local], b = chunk.offs[local + 1];
  const out = new Uint32Array(b - a);
  let prev = 0;
  for (let i = a; i < b; i++) {
    prev = (prev + chunk.deltas[i]) >>> 0;
    out[i - a] = prev;
  }
  return out;
}

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function buildPath(startIdx, dist, seed) {
  let u = startIdx;
  let d = dist[u];
  if (d === UNREACHABLE) return null;
  const path = [u];
  const rng = mulberry32((seed ^ Math.imul(u + 1, 2654435761)) >>> 0);
  while (d > 0) {
    const outs = await outLinks(u);
    const candidates = [];
    for (let i = 0; i < outs.length; i++) {
      if (dist[outs[i]] === d - 1) candidates.push(outs[i]);
    }
    if (!candidates.length) throw new Error(`Inconsistent tablebase at node ${u}`);
    u = candidates[Math.floor(rng() * candidates.length)];
    path.push(u);
    d--;
  }
  return path;
}

async function nextLinks(startIdx, dist, limit = 10) {
  const outs = await outLinks(startIdx);
  const d0 = dist[startIdx];
  const rows = [];
  for (let i = 0; i < outs.length; i++) {
    const v = outs[i];
    if (dist[v] === UNREACHABLE) continue;
    rows.push({ idx: v, d: dist[v] });
  }
  rows.sort((a, b) => a.d - b.d || a.idx - b.idx);
  const top = rows.slice(0, limit);
  const titles = await getTitles(top.map((r) => r.idx));
  return top.map((r, i) => ({ ...r, title: titles[i], delta: r.d - d0 }));
}

async function getLayerIds(endIdx, layer) {
  const key = `${endIdx}:${layer}`;
  if (state.layerCache.has(key)) {
    const v = state.layerCache.get(key);
    state.layerCache.delete(key);
    state.layerCache.set(key, v);
    return v;
  }
  const tb = await loadTablebase(endIdx);
  const dist = tb.dist;
  let count = 0;
  for (let i = 0; i < dist.length; i++) if (dist[i] === layer) count++;
  const ids = new Uint32Array(count);
  let j = 0;
  for (let i = 0; i < dist.length; i++) if (dist[i] === layer) ids[j++] = i;
  lru(state.layerCache, key, ids, 3);
  return ids;
}

/* ------------------------------------------------------------------ wikipedia api */
function wikiApi(params) {
  const u = new URL('https://en.wikipedia.org/w/api.php');
  u.search = new URLSearchParams({ format: 'json', origin: '*', ...params }).toString();
  return u.toString();
}
const stripHtml = (s) => String(s || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();

async function opensearch(q) {
  const key = q.toLowerCase();
  if (state.opensearch.has(key)) return state.opensearch.get(key);
  const j = await fetchJSON(wikiApi({ action: 'opensearch', search: q, limit: '8', namespace: '0' }));
  const items = (j[1] || []).map((t, i) => ({ title: t, sub: stripHtml(j[2]?.[i]) || 'Wikipedia article' }));
  lru(state.opensearch, key, items, 40);
  return items;
}

async function resolveStart(raw) {
  let title = norm(raw.replace(/#.*$/, ''));
  if (!title) throw new Error('Enter a start article.');
  const direct = findEnding(title);
  if (direct) return { idx: direct.i, title: direct.t, pageid: direct.p };
  try {
    const j = await fetchJSON(wikiApi({ action: 'query', titles: title, redirects: '1', formatversion: '2' }));
    const page = j.query?.pages?.[0];
    if (page && !page.missing) {
      const canonical = page.title;
      const pid = page.pageid;
      const idx = await nodeForPageid(pid);
      if (idx !== null) return { idx, title: canonical, pageid: pid };
      const local = await localTitleLookup(canonical);
      if (local) return { ...local, pageid: pid };
      throw new Error(`“${canonical}” is not in the 2026-11-01 snapshot. It may have been created afterwards.`);
    }
  } catch (e) {
    if (e.message && e.message.includes('not in the 2026-11-01 snapshot')) throw e;
    // Network / API failure: fall through to the local title index.
  }
  const local = await localTitleLookup(title);
  if (local) return local;
  throw new Error(`Could not find “${title}” in the snapshot. Check the spelling, or try a redirect target.`);
}

/* ------------------------------------------------------------------ ui helpers */
function showToastError(e) {
  const msg = e?.message || String(e);
  toast(msg, 'error');
}

function setView(view) {
  const views = ['probe', 'endings', 'layers', 'about'];
  if (!views.includes(view)) view = 'probe';
  for (const v of views) {
    const node = document.getElementById('view-' + v);
    if (node) node.hidden = v !== view;
  }
  $$('.main-nav a').forEach((a) => a.classList.toggle('active', a.dataset.view === view));
  state.routes.view = view;
}

function navigate(view, params = {}, replace = false) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') q.set(k, v);
  const hash = '#/' + view + (q.toString() ? '?' + q.toString() : '');
  if (replace) history.replaceState(null, '', hash);
  else location.hash = hash;
}

function parseHash() {
  const h = location.hash.replace(/^#\/?/, '');
  const [v, q = ''] = h.split('?');
  const view = ['probe', 'endings', 'layers', 'about'].includes(v) ? v : 'probe';
  return { view, params: new URLSearchParams(q) };
}

function setInput(input, value) {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

/* ------------------------------------------------------------------ autocomplete */
function makeCombo({ input, menu, hint, getItems, onSelect, empty = 'No matches.' }) {
  let items = [];
  let active = -1;
  let seq = 0;
  let timer = null;

  const close = () => {
    clearTimeout(timer);
    menu.classList.remove('open');
    input.setAttribute('aria-expanded', 'false');
    active = -1;
  };
  const choose = (item) => {
    if (!item) return;
    input.value = item.title;
    close();
    if (hint) hint.textContent = item.sub || '';
    onSelect?.(item);
  };
  const render = (list) => {
    items = list;
    active = -1;
    if (!list.length) {
      menu.innerHTML = `<div class="combo-empty">${esc(empty)}</div>`;
      menu.classList.add('open');
      input.setAttribute('aria-expanded', 'true');
      return;
    }
    menu.innerHTML = list
      .map((it, i) => {
        const initial = (it.title || '?').slice(0, 1).toUpperCase();
        return `<div class="combo-item" role="option" data-i="${i}" id="combo-${i}">
          <span class="ci-icon">${esc(initial)}</span>
          <span class="ci-main"><span class="ci-title">${esc(it.title)}</span>${it.sub ? `<span class="ci-sub">${esc(it.sub)}</span>` : ''}</span>
          ${it.badge ? `<span class="ci-badge">${esc(it.badge)}</span>` : ''}
        </div>`;
      })
      .join('');
    menu.classList.add('open');
    input.setAttribute('aria-expanded', 'true');
    $$('.combo-item', menu).forEach((node) => {
      node.addEventListener('mousedown', (e) => { e.preventDefault(); choose(items[Number(node.dataset.i)]); });
    });
  };
  const run = async () => {
    const q = input.value.trim();
    const my = ++seq;
    if (!q) { close(); return; }
    try {
      const list = await getItems(q);
      if (my === seq && document.activeElement === input) render(list);
    } catch (e) {
      if (my === seq && document.activeElement === input) render([]);
    }
  };
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(run, 150);
  });
  input.addEventListener('focus', () => { if (input.value.trim()) run(); });
  input.addEventListener('blur', () => setTimeout(close, 130));
  input.addEventListener('keydown', (e) => {
    if (!menu.classList.contains('open')) return;
    const nodes = $$('.combo-item', menu);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!nodes.length) return;
      active = e.key === 'ArrowDown' ? (active + 1) % nodes.length : (active - 1 + nodes.length) % nodes.length;
      nodes.forEach((n, i) => n.classList.toggle('active', i === active));
      nodes[active]?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter' && active >= 0) {
      e.preventDefault();
      choose(items[active]);
    } else if (e.key === 'Escape') {
      close();
    }
  });
  menu.addEventListener('mousedown', (e) => e.preventDefault());
  return { close, choose };
}

function endingItems(q) {
  const query = q.trim().toLowerCase();
  if (!query) return state.endings.slice(0, 8).map((e) => ({ title: e.t, sub: `${e.c[1]} direct links · max ${e.d}`, row: e }));
  const starts = [], contains = [];
  for (const e of state.endings) {
    const t = e.t.toLowerCase();
    if (t.startsWith(query)) starts.push(e);
    else if (t.includes(query)) contains.push(e);
    if (starts.length >= 9) break;
  }
  return [...starts, ...contains].slice(0, 9).map((e) => ({ title: e.t, sub: `${fmt(e.c[1])} direct links · max ${e.d}`, row: e }));
}

let startCombo, endCombo, layersEndCombo;

function setupCombos() {
  startCombo = makeCombo({
    input: el.start,
    menu: el.startMenu,
    hint: el.startHint,
    empty: 'No live Wikipedia suggestions. Press Enter to resolve exactly.',
    getItems: async (q) => opensearch(q),
    onSelect: (item) => { el.start.value = item.title; el.startHint.textContent = 'Any Wikipedia article'; },
  });
  endCombo = makeCombo({
    input: el.end,
    menu: el.endMenu,
    hint: el.endHint,
    empty: 'No precomputed ending matches.',
    getItems: async (q) => endingItems(q),
    onSelect: (item) => {
      el.end.value = item.title;
      el.endHint.textContent = item.row ? `max ${item.row.d} clicks · ${fmt(item.row.c[1])} direct links` : '';
    },
  });
  layersEndCombo = makeCombo({
    input: el.layersEnd,
    menu: el.layersEndMenu,
    empty: 'No precomputed ending matches.',
    getItems: async (q) => endingItems(q),
    onSelect: (item) => { el.layersEnd.value = item.title; },
  });
}

/* ------------------------------------------------------------------ chart */
function chartHtml(endRow, counts, max, { compactMode = false } = {}) {
  const values = [];
  for (let d = 0; d <= max; d++) values.push({ d, n: counts[d], label: String(d) });
  values.push({ d: 255, n: counts[255], label: '∞' });
  const maxN = Math.max(1, ...values.map((v) => v.n));
  const bars = values
    .map((v) => {
      const h = v.n === 0 ? 2 : Math.max(4, Math.round((100 * Math.log10(v.n + 1)) / Math.log10(maxN + 1)));
      const cls = v.d === 255 ? 'unreach' : v.d >= 6 ? 'd6' : v.d === 5 ? 'd5' : v.d === 4 ? 'd4' : '';
      return `<button class="chart-bar ${cls}" type="button" data-layer="${v.d}" title="${v.d === 255 ? 'unreachable' : v.d + ' clicks'} · ${fmt(v.n)} articles">
        <span class="chart-bar-count">${compact(v.n)}</span>
        <span class="chart-bar-fill" style="height:${h}%"></span>
        <span class="chart-bar-label">${v.label}</span>
      </button>`;
    })
    .join('');
  const reach = counts.slice(0, 255).reduce((a, b) => a + b, 0);
  const mean = (() => {
    let s = 0;
    for (let d = 0; d <= 254; d++) s += d * counts[d];
    return reach ? s / reach : 0;
  })();
  return `<div class="panel chart-panel">
    <div class="panel-head">
      <div><h3>Distance layers</h3><p>Articles bucketed by their exact number of clicks to this ending. Log scale.</p></div>
      <span class="mono">click a bar</span>
    </div>
    <div class="chart">${bars}</div>
    <div class="chart-legend">
      <span><i></i> reachable</span><span><i class="l4"></i> 4 clicks</span><span><i class="l5"></i> 5 clicks</span><span><i class="l6"></i> 6+ clicks</span><span><i class="lu"></i> unreachable</span>
    </div>
    <div class="chart-stats">
      <div><strong>${compact(reach)}</strong><span>reachable</span></div>
      <div><strong>${mean.toFixed(2)}</strong><span>mean clicks</span></div>
      <div><strong>${max}</strong><span>max distance</span></div>
    </div>
  </div>`;
}

function bindChart(root, endTitle) {
  $$('.chart-bar', root).forEach((btn) => {
    btn.addEventListener('click', () => {
      const layer = btn.dataset.layer;
      if (state.routes.view === 'layers') {
        state.layers.layer = Number(layer);
        state.layers.page = 0;
        state.layers.filter = '';
        renderLayersView(endTitle, Number(layer), 0);
        navigate('layers', { end: endTitle, layer });
      } else {
        navigate('layers', { end: endTitle, layer });
      }
    });
  });
}

/* ------------------------------------------------------------------ probe render */
function showLoading(label) {
  el.result.innerHTML = `<div class="loading-card"><div class="spinner"></div><p>${esc(label)}</p></div>`;
}
function showError(title, message) {
  el.result.innerHTML = `<div class="error-card"><svg><use href="#i-warning"/></svg><div><h3>${esc(title)}</h3><p>${esc(message)}</p></div></div>`;
}

function resultHtml(res) {
  const { start, end, tb, d, path, titles, links } = res;
  const num = d === UNREACHABLE ? '∞' : String(d);
  const cls = distClass(d);
  const sentence =
    d === UNREACHABLE
      ? `${esc(start.title)} cannot reach ${esc(end.t)} in the 2026-11-01 snapshot.`
      : d === 0
      ? `${esc(start.title)} is the ending itself.`
      : d === 1
      ? `${esc(start.title)} links directly to ${esc(end.t)}.`
      : `${esc(start.title)} is exactly ${d} clicks from ${esc(end.t)}.`;
  const pathHtml =
    d === UNREACHABLE
      ? ''
      : `<div class="path-section">
          <div class="section-label"><h3>Shortest path</h3><span class="aside">${d} clicks · ${path.length} articles</span></div>
          <div class="path-strip">
            ${path
              .map((id, i) => {
                const t = titles[i];
                const last = i === path.length - 1;
                return `${i ? '<span class="path-arrow"><svg><use href="#i-arrow"/></svg></span>' : ''}
                  <a class="path-step ${last ? 'target' : ''}" href="${wikiUrl(t)}" target="_blank" rel="noopener" style="animation-delay:${i * 45}ms">
                    <span class="path-step-index">${String(i).padStart(2, '0')}</span>
                    <span class="path-step-title">${esc(t)}</span>
                    <span class="path-step-meta">${last ? 'ending · 0 clicks' : `${path.length - 1 - i} to go`}</span>
                  </a>`;
              })
              .join('')}
          </div>
        </div>`;
  const linkRows =
    d === 0 || d === UNREACHABLE
      ? `<div class="links-empty">${d === 0 ? 'This is the ending; there is nothing left to click.' : 'No reachable out-links to rank.'}</div>`
      : links.length
      ? links
          .map((l) => {
            const delta = l.delta === -1 ? '−1' : l.delta > 0 ? `+${l.delta}` : '0';
            const dcls = l.delta === -1 ? 'good' : l.delta === 0 ? 'mid' : '';
            return `<div class="link-row" role="button" tabindex="0" data-start="${esc(l.title)}">
              <span class="link-dist ${dcls}">${l.d}</span>
              <span class="link-title">${esc(l.title)}</span>
              <span class="link-delta ${l.delta === -1 ? 'minus' : ''}">${delta}</span>
              <a class="link-open" href="${wikiUrl(l.title)}" target="_blank" rel="noopener" title="Open on Wikipedia" aria-label="Open ${esc(l.title)} on Wikipedia"><svg><use href="#i-external"/></svg></a>
            </div>`;
          })
          .join('')
      : '<div class="links-empty">No out-links with a known distance.</div>';

  return `<div class="result-card">
    <div class="result-hero">
      <div class="distance-display"><span class="distance-num ${cls}">${num}</span><span class="distance-unit">clicks</span></div>
      <div class="result-copy">
        <h2>${esc(start.title)}<span class="to">to</span>${esc(end.t)}</h2>
        <p>${sentence}</p>
        <div class="result-badges">
          <span class="badge good"><svg><use href="#i-check"/></svg> exact BFS distance</span>
          <span class="badge">snapshot ${esc(state.manifest.snapshot)}</span>
          <span class="badge">${compact(tb.counts.slice(0, 255).reduce((a, b) => a + b, 0))} reachable</span>
          <span class="badge ${tb.counts[255] ? 'warn' : ''}">${fmt(tb.counts[255])} unreachable</span>
          <span class="badge">${bytes(tb.bytes)} table</span>
        </div>
      </div>
      <div class="result-actions">
        <button class="ghost-btn" type="button" data-action="copy-path"><svg><use href="#i-copy"/></svg> Copy path</button>
        <button class="ghost-btn" type="button" data-action="copy-link"><svg><use href="#i-share"/></svg> Share</button>
        <button class="ghost-btn" type="button" data-action="random-start"><svg><use href="#i-random"/></svg> Random start</button>
        <a class="ghost-btn" href="${wikiUrl(end.t)}" target="_blank" rel="noopener"><svg><use href="#i-external"/></svg> Ending</a>
      </div>
    </div>
    ${pathHtml}
    <div class="result-grid">
      ${chartHtml(end, tb.counts, tb.max)}
      <div class="panel">
        <div class="panel-head">
          <div><h3>Best clicks from ${esc(start.title)}</h3><p>Out-links ranked by their distance to ${esc(end.t)}. <span class="badge good" style="margin-left:4px">−1 is a shortest move</span></p></div>
          <span class="mono">${links.length} shown</span>
        </div>
        <div class="links-list">${linkRows}</div>
      </div>
    </div>
  </div>`;
}

function bindResult(res) {
  const { start, end, d, path, titles } = res;
  $$('#result [data-action]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const action = btn.dataset.action;
      if (action === 'copy-path') {
        const text = d === UNREACHABLE ? `No path from ${start.title} to ${end.t}` : `${titles.join(' → ')} (${d} clicks)`;
        copyText(text);
      } else if (action === 'copy-link') {
        copyText(location.href);
      } else if (action === 'random-start') {
        const min = Math.max(2, d === UNREACHABLE ? 3 : d);
        try {
          showLoading('Picking a random start…');
          const s = await randomStartFor(end.i, min);
          setInput(el.start, s.title);
          await runProbe({ start: s.title, end: end.t, seed: Math.floor(Math.random() * 1e9) });
        } catch (e) {
          showError('Could not pick a random start', e.message || String(e));
        }
      }
    });
  });
  $$('#result .link-row[data-start]').forEach((row) => {
    const go = async () => {
      const title = row.dataset.start;
      if (!title) return;
      setInput(el.start, title);
      await runProbe({ start: title, end: end.t, seed: Math.floor(Math.random() * 1e9) });
    };
    row.addEventListener('click', (e) => { if (!e.target.closest('a')) go(); });
    row.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } });
  });
  bindChart(el.result, end.t);
}

async function runProbe({ start, end, seed = 1, updateHash = true }) {
  const seq = ++state.probeSeq;
  const endRow = findEnding(end);
  if (!endRow) {
    showError('Unknown ending', `“${end}” is not in the precomputed set. Pick one of the 10,029 endings from the list.`);
    return;
  }
  startCombo?.close();
  endCombo?.close();
  el.submit.disabled = true;
  showLoading('Resolving start article…');
  try {
    const s = await resolveStart(start);
    if (seq !== state.probeSeq) return;
    showLoading(`Loading the ${endRow.t} table…`);
    const tb = await loadTablebase(endRow.i);
    if (seq !== state.probeSeq) return;
    const d = tb.dist[s.idx];
    let path = [], titles = [], links = [];
    if (d !== UNREACHABLE) {
      showLoading('Reconstructing the shortest path…');
      path = await buildPath(s.idx, tb.dist, seed);
      if (seq !== state.probeSeq) return;
      titles = await getTitles(path);
      if (d > 0) {
        showLoading('Ranking the next clicks…');
        links = await nextLinks(s.idx, tb.dist, 9);
      }
    }
    if (seq !== state.probeSeq) return;
    const res = { start: s, end: endRow, tb, d, path, titles, links, seed };
    state.current = res;
    el.result.innerHTML = resultHtml(res);
    bindResult(res);
    el.startHint.textContent = `node ${fmt(s.idx)}${s.pageid ? ' · page ' + s.pageid : ''}`;
    el.endHint.textContent = `max ${endRow.d} clicks · ${fmt(endRow.c[1])} direct links`;
    if (updateHash) {
      navigate('probe', { start: s.title, end: endRow.t, seed }, true);
    }
    window.scrollTo({ top: Math.max(0, el.result.getBoundingClientRect().top + window.scrollY - 90), behavior: 'smooth' });
  } catch (e) {
    console.error(e);
    if (seq !== state.probeSeq) return;
    const msg = e.message || String(e);
    if (msg === 'not-found') showError('Table not found', `The table for “${endRow.t}” is not available at the data host yet.`);
    else showError('Probe failed', msg);
  } finally {
    if (seq === state.probeSeq) el.submit.disabled = false;
  }
}

async function randomStartFor(endIdx, minD = 3) {
  const tb = await loadTablebase(endIdx);
  let count = 0, chosen = -1;
  for (let i = 0; i < tb.dist.length; i++) {
    const d = tb.dist[i];
    if (d >= minD && d !== UNREACHABLE) {
      count++;
      if (Math.random() < 1 / count) chosen = i;
    }
  }
  if (chosen < 0) {
    for (let i = 0; i < tb.dist.length; i++) {
      if (tb.dist[i] !== UNREACHABLE) { chosen = i; break; }
    }
  }
  if (chosen < 0) throw new Error('No reachable start found.');
  const [title] = await getTitles([chosen]);
  return { idx: chosen, title, distance: tb.dist[chosen] };
}

async function randomChallenge() {
  const end = state.endings[Math.floor(Math.random() * state.endings.length)];
  setInput(el.end, end.t);
  try {
    showLoading('Picking a challenge…');
    const s = await randomStartFor(end.i, 3);
    setInput(el.start, s.title);
    await runProbe({ start: s.title, end: end.t, seed: Math.floor(Math.random() * 1e9) });
  } catch (e) {
    showError('Could not build a challenge', e.message || String(e));
  }
}

/* ------------------------------------------------------------------ endings view */
function filteredEndings() {
  const q = state.endingsView.q.trim().toLowerCase();
  let rows = state.endings;
  if (q) rows = rows.filter((r) => r.t.toLowerCase().includes(q));
  const sort = state.endingsView.sort;
  rows = rows.slice();
  if (sort === 'max-desc') rows.sort((a, b) => b.d - a.d || a.t.localeCompare(b.t, 'en'));
  else if (sort === 'layer1-desc') rows.sort((a, b) => b.c[1] - a.c[1] || a.t.localeCompare(b.t, 'en'));
  else if (sort === 'mean-desc') rows.sort((a, b) => b.m - a.m || a.t.localeCompare(b.t, 'en'));
  else if (sort === 'size-desc') rows.sort((a, b) => b.b - a.b || a.t.localeCompare(b.t, 'en'));
  else rows.sort((a, b) => a.t.localeCompare(b.t, 'en'));
  return rows;
}

function renderEndings() {
  const rows = filteredEndings();
  const totalPages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  if (state.endingsView.page >= totalPages) state.endingsView.page = totalPages - 1;
  const page = state.endingsView.page;
  const slice = rows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  el.endingsCount.textContent = `${fmt(rows.length)} ending${rows.length === 1 ? '' : 's'}`;
  el.endingsTable.innerHTML = slice
    .map((e, i) => `<tr data-idx="${e.i}" tabindex="0">
      <td class="num">${fmt(page * PAGE_SIZE + i + 1)}</td>
      <td><span class="end-title">${esc(e.t)}<small>node ${e.i} · page ${e.p}</small></span></td>
      <td class="num"><span class="dist-badge ${distClass(e.d)}">${e.d}</span></td>
      <td class="num">${fmt(e.c[1])}</td>
      <td class="num">${e.m.toFixed(2)}</td>
      <td class="num">${bytes(e.b)}</td>
      <td class="row-action"><button class="row-probe" type="button" data-idx="${e.i}">Probe →</button></td>
    </tr>`)
    .join('');
  $$('tr[data-idx]', el.endingsTable).forEach((tr) => {
    tr.addEventListener('click', () => probeEndingByIndex(Number(tr.dataset.idx)));
    tr.addEventListener('keydown', (e) => { if (e.key === 'Enter') probeEndingByIndex(Number(tr.dataset.idx)); });
  });
  $$('.row-probe', el.endingsTable).forEach((btn) => {
    btn.addEventListener('click', (e) => { e.stopPropagation(); probeEndingByIndex(Number(btn.dataset.idx)); });
  });
  const windowStart = Math.max(0, Math.min(page - 2, totalPages - 5));
  const nums = [];
  for (let i = windowStart; i < Math.min(totalPages, windowStart + 5); i++) {
    nums.push(`<button class="page-btn ${i === page ? 'active' : ''}" type="button" data-page="${i}">${i + 1}</button>`);
  }
  el.endingsPagination.innerHTML = `<span class="page-info">showing ${fmt(page * PAGE_SIZE + 1)}–${fmt(Math.min(rows.length, (page + 1) * PAGE_SIZE))} of ${fmt(rows.length)}</span>
    <span class="pages">
      <button class="page-btn" type="button" data-page="${Math.max(0, page - 1)}" ${page === 0 ? 'disabled' : ''}>‹</button>
      ${nums.join('')}
      <button class="page-btn" type="button" data-page="${Math.min(totalPages - 1, page + 1)}" ${page >= totalPages - 1 ? 'disabled' : ''}>›</button>
    </span>`;
  $$('.page-btn[data-page]', el.endingsPagination).forEach((btn) => {
    btn.addEventListener('click', () => {
      state.endingsView.page = Number(btn.dataset.page);
      renderEndings();
      window.scrollTo({ top: $('#view-endings').offsetTop, behavior: 'smooth' });
    });
  });
}

async function probeEndingByIndex(idx) {
  const e = state.endings.find((r) => r.i === idx);
  if (!e) return;
  setView('probe');
  navigate('probe', { end: e.t });
  setInput(el.end, e.t);
  el.start.value = '';
  try {
    showLoading(`Choosing a random start for ${e.t}…`);
    const s = await randomStartFor(e.i, 3);
    setInput(el.start, s.title);
    await runProbe({ start: s.title, end: e.t, seed: Math.floor(Math.random() * 1e9) });
  } catch (err) {
    showError('Could not probe that ending', err.message || String(err));
  }
}

/* ------------------------------------------------------------------ layers view */
async function renderLayersView(endTitle, layer, page = 0) {
  const e = findEnding(endTitle);
  if (!e) {
    el.layersContent.innerHTML = `<div class="error-card"><svg><use href="#i-warning"/></svg><div><h3>Unknown ending</h3><p>Pick one of the precomputed endings.</p></div></div>`;
    return;
  }
  state.layers.end = e.t;
  state.layers.layer = layer;
  state.layers.page = page;
  el.layersEnd.value = e.t;
  el.layersContent.innerHTML = `<div class="loading-card"><div class="spinner"></div><p>Loading layer ${layer} of ${esc(e.t)}…</p></div>`;
  try {
    const tb = await loadTablebase(e.i);
    if (layer !== 255 && (!Number.isInteger(layer) || layer < 0 || layer > tb.max)) layer = tb.max;
    state.layers.layer = layer;
    const ids = await getLayerIds(e.i, layer);
    const totalPages = Math.max(1, Math.ceil(ids.length / PAGE_SIZE));
    if (page >= totalPages) page = totalPages - 1;
    state.layers.page = page;
    state.layers.ids = ids;
    const slice = Array.from(ids.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE));
    const titles = await getTitles(slice);
    state.layers.titles = new Map(slice.map((id, i) => [id, titles[i]]));
    const pills = [];
    for (let d = 0; d <= tb.max; d++) pills.push(`<button class="layer-pill ${d === layer ? 'active' : ''}" type="button" data-layer="${d}">${d}</button>`);
    pills.push(`<button class="layer-pill inf ${layer === 255 ? 'active' : ''}" type="button" data-layer="255">∞</button>`);
    const count = layer === 255 ? tb.counts[255] : tb.counts[layer];
    const rows = slice
      .map((id, i) => {
        const title = titles[i];
        return `<div class="layer-row" data-id="${id}">
          <span class="lr-num">${fmt(id)}</span>
          <span class="lr-title">${esc(title)}</span>
          <span class="lr-actions">
            <a class="mini-btn" href="${wikiUrl(title)}" target="_blank" rel="noopener">Wikipedia ↗</a>
            <button class="mini-btn" type="button" data-start="${esc(title)}">Probe</button>
          </span>
        </div>`;
      })
      .join('');
    const pages = [];
    const ws = Math.max(0, Math.min(page - 2, totalPages - 5));
    for (let i = ws; i < Math.min(totalPages, ws + 5); i++) pages.push(`<button class="page-btn ${i === page ? 'active' : ''}" type="button" data-lpage="${i}">${i + 1}</button>`);
    el.layersContent.innerHTML = `
      <div class="layer-summary">
        <div><div class="ls-title">${esc(e.t)}</div><div class="ls-meta">layer ${layer === 255 ? '∞ (unreachable)' : layer} · ${fmt(count)} articles · ${tb.max} max clicks</div></div>
        <div class="layer-pills">${pills.join('')}</div>
      </div>
      ${chartHtml(e, tb.counts, tb.max)}
      <div class="panel layer-panel" style="margin-top:14px">
        <div class="layer-head">
          <h3>${layer === 255 ? 'Unreachable articles' : `Layer ${layer}`}</h3>
          <span class="count">${fmt(ids.length)} total</span>
          <div class="search-box"><svg><use href="#i-search"/></svg><input id="layer-filter" type="search" placeholder="Filter this page…" value="${esc(state.layers.filter)}"></div>
        </div>
        <div class="layer-list" id="layer-list">${rows || '<div class="links-empty" style="padding:18px">This layer is empty.</div>'}</div>
        <div class="pagination">
          <span class="page-info">${ids.length ? `${fmt(page * PAGE_SIZE + 1)}–${fmt(Math.min(ids.length, (page + 1) * PAGE_SIZE))} of ${fmt(ids.length)}` : '0 articles'}</span>
          <span class="pages">
            <button class="page-btn" type="button" data-lpage="${Math.max(0, page - 1)}" ${page === 0 ? 'disabled' : ''}>‹</button>
            ${pages.join('')}
            <button class="page-btn" type="button" data-lpage="${Math.min(totalPages - 1, page + 1)}" ${page >= totalPages - 1 ? 'disabled' : ''}>›</button>
          </span>
        </div>
      </div>`;
    bindChart(el.layersContent, e.t);
    $$('.layer-pill', el.layersContent).forEach((btn) => {
      btn.addEventListener('click', () => {
        const l = Number(btn.dataset.layer);
        state.layers.filter = '';
        renderLayersView(e.t, l, 0);
        navigate('layers', { end: e.t, layer: l });
      });
    });
    $$('.page-btn[data-lpage]', el.layersContent).forEach((btn) => {
      btn.addEventListener('click', () => {
        const p = Number(btn.dataset.lpage);
        state.layers.filter = '';
        renderLayersView(e.t, layer, p);
        navigate('layers', { end: e.t, layer, page: p || undefined });
      });
    });
    $$('.layer-row .mini-btn[data-start]', el.layersContent).forEach((btn) => {
      btn.addEventListener('click', async () => {
        const title = btn.dataset.start;
        setView('probe');
        setInput(el.start, title);
        setInput(el.end, e.t);
        await runProbe({ start: title, end: e.t });
      });
    });
    const filter = $('#layer-filter', el.layersContent);
    filter?.addEventListener('input', () => {
      state.layers.filter = filter.value;
      const q = filter.value.trim().toLowerCase();
      $$('.layer-row', el.layersContent).forEach((row) => {
        row.hidden = q && !row.querySelector('.lr-title').textContent.toLowerCase().includes(q);
      });
    });
    if (state.layers.filter) filter?.dispatchEvent(new Event('input'));
  } catch (err) {
    el.layersContent.innerHTML = `<div class="error-card"><svg><use href="#i-warning"/></svg><div><h3>Could not load layer</h3><p>${esc(err.message || String(err))}</p></div></div>`;
  }
}

/* ------------------------------------------------------------------ stats/about */
function statCards(items) {
  return items.map(([value, label]) => `<div class="stat-card"><strong>${value}</strong><span>${label}</span></div>`).join('');
}

function renderStaticStats() {
  const m = state.manifest;
  const total = m.endings_bytes;
  el.ticker.innerHTML = [
    `<span><b>${fmt(m.endings)}</b> endings</span>`,
    `<span><b>${fmt(m.articles)}</b> articles</span>`,
    `<span><b>${compact(m.graph_meta.edges ? Number(m.graph_meta.edges) : 715660733)}</b> links</span>`,
    `<span><b>${bytes(total)}</b> of tables</span>`,
    `<span><b>${m.mean_distance.toFixed(2)}</b> mean clicks</span>`,
  ].join('');
  el.endingsHeadStats.innerHTML = statCards([
    [fmt(m.endings), 'endings'],
    [m.mean_distance.toFixed(2), 'mean clicks'],
    [compact(Math.max(...state.endings.map((e) => e.c[1]))), 'largest layer 1'],
    [bytes(m.endings_bytes), 'total data'],
  ]);
  el.aboutHeadStats.innerHTML = statCards([
    [fmt(m.articles), 'articles'],
    [compact(Number(m.graph_meta.edges || 715660733)), 'directed links'],
    [fmt(m.endings), 'endings'],
    [m.mean_distance.toFixed(2), 'mean clicks'],
  ]);
  el.aboutStats.innerHTML = [
    [fmt(m.articles), 'article nodes'],
    [compact(Number(m.graph_meta.edges || 715660733)), 'unique links'],
    [fmt(m.endings), 'precomputed endings'],
    [bytes(m.endings_bytes), 'compressed tables'],
    [m.mean_distance.toFixed(2), 'mean distance'],
    [Math.max(...state.endings.map((e) => e.d)), 'max distance in set'],
    [fmt(m.unreachable), 'unreachable articles'],
    [m.snapshot, 'dump snapshot'],
  ].map(([v, l]) => `<div><strong>${v}</strong><span>${l}</span></div>`).join('');
  const hist = m.max_distance_histogram || {};
  const entries = Object.keys(hist).sort((a, b) => Number(a) - Number(b));
  const max = Math.max(1, ...entries.map((k) => hist[k]));
  el.aboutHist.innerHTML = entries
    .map((k) => `<div class="hist-bar"><i style="height:${Math.max(3, Math.round((100 * hist[k]) / max))}%"></i><span>${k} clicks</span><span>${fmt(hist[k])}</span></div>`)
    .join('');
  const hubs = (m.top_in_degree || []).slice(0, 8);
  $('.about-card .hist')?.insertAdjacentHTML(
    'afterend',
    `<div class="hub-chips" style="display:flex;flex-wrap:wrap;gap:6px;margin-top:16px">${hubs
      .map((h) => `<span class="badge">${esc(h.title)} · ${compact(h.in_degree)}</span>`)
      .join('')}</div>`
  );
}

function renderExamples() {
  const examples = state.manifest.examples || [];
  el.examples.innerHTML = `<span class="examples-label">Try</span>` +
    examples.map((ex) => `<button class="example-chip" type="button" data-start="${esc(ex.start)}" data-end="${esc(ex.end)}"><b>${esc(ex.start)}</b> → ${esc(ex.end)}</button>`).join('') +
    `<button class="example-chip" type="button" id="random-challenge"><b>Random</b> challenge ↯</button>`;
  $$('.example-chip[data-end]', el.examples).forEach((btn) => {
    btn.addEventListener('click', async () => {
      setInput(el.start, btn.dataset.start);
      setInput(el.end, btn.dataset.end);
      await runProbe({ start: btn.dataset.start, end: btn.dataset.end });
    });
  });
  $('#random-challenge')?.addEventListener('click', randomChallenge);
}

/* ------------------------------------------------------------------ routing / init */
async function onRoute() {
  const { view, params } = parseHash();
  state.routes = { view, params };
  if (state.lastView && state.lastView !== view) window.scrollTo({ top: 0, behavior: 'auto' });
  state.lastView = view;
  setView(view);
  if (view === 'probe') {
    const s = params.get('start');
    const e = params.get('end');
    if (e) setInput(el.end, e);
    if (s) setInput(el.start, s);
    if (s && e) {
      const key = `${s}|${e}|${params.get('seed') || 1}`;
      if (state.lastProbeKey !== key) {
        state.lastProbeKey = key;
        await runProbe({ start: s, end: e, seed: Number(params.get('seed') || 1), updateHash: false });
      }
    }
  } else if (view === 'endings') {
    renderEndings();
  } else if (view === 'layers') {
    const e = params.get('end') || el.layersEnd.value.trim();
    const layer = Number(params.get('layer') || 1);
    const page = Number(params.get('page') || 0);
    if (e) {
      el.layersEnd.value = e;
      await renderLayersView(e, layer, page);
    } else {
      el.layersContent.innerHTML = `<div class="empty-result slim"><div class="empty-graphic"><svg><use href="#i-grid"/></svg></div><div><h2>Choose an ending.</h2><p>You can also click any bar in the distance chart after a probe.</p></div></div>`;
    }
  } else if (view === 'about') {
    // Stats are already rendered.
  }
}

function setupTheme() {
  const saved = localStorage.getItem('ws-theme');
  const theme = saved || (window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
  document.documentElement.dataset.theme = theme;
  const icon = () => (document.documentElement.dataset.theme === 'light' ? 'moon' : 'sun');
  el.theme.innerHTML = `<svg><use href="#i-${icon()}"/></svg>`;
  el.theme.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('ws-theme', next);
    el.theme.innerHTML = `<svg><use href="#i-${icon()}"/></svg>`;
  });
}

function setupEvents() {
  el.form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const start = el.start.value.trim();
    const end = el.end.value.trim();
    if (!end) { toast('Pick an ending first', 'error'); el.end.focus(); return; }
    if (!start) { toast('Pick a start article first', 'error'); el.start.focus(); return; }
    startCombo?.close();
    endCombo?.close();
    await runProbe({ start, end });
  });
  el.swap.addEventListener('click', () => {
    const a = el.start.value;
    el.start.value = el.end.value;
    el.end.value = a;
    el.startHint.textContent = 'Any Wikipedia article';
    el.endHint.textContent = 'One of 10,029 precomputed endings';
  });
  el.endingsSearch.addEventListener('input', () => {
    state.endingsView.q = el.endingsSearch.value;
    state.endingsView.page = 0;
    renderEndings();
  });
  el.endingsSort.addEventListener('change', () => {
    state.endingsView.sort = el.endingsSort.value;
    state.endingsView.page = 0;
    renderEndings();
  });
  el.layersForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const eRow = findEnding(el.layersEnd.value);
    if (!eRow) { toast('Pick one of the precomputed endings', 'error'); return; }
    layersEndCombo?.close();
    await renderLayersView(eRow.t, 1, 0);
    navigate('layers', { end: eRow.t, layer: 1 });
  });
  window.addEventListener('hashchange', onRoute);
  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'SELECT') {
      e.preventDefault();
      setView('probe');
      location.hash = '#/probe';
      el.start.focus();
    }
  });
}

function fileProtocolError() {
  el.result.innerHTML = `<div class="error-card"><svg><use href="#i-warning"/></svg><div><h3>Open this through a web server</h3><p>Browsers block data fetches from <code>file://</code>. Run <code>python3 -m http.server</code> in the repository root and open <code>http://localhost:8000/web/</code>, or use the hosted site.</p></div></div>`;
}

async function init() {
  setupTheme();
  setupEvents();
  if (location.protocol === 'file:') {
    fileProtocolError();
    return;
  }
  try {
    await loadCore();
  } catch (e) {
    showError('Could not load the tablebase index', `The data host did not respond. ${e.message || e}`);
    return;
  }
  setupCombos();
  renderStaticStats();
  renderExamples();
  renderEndings();
  await onRoute();
}

init();
