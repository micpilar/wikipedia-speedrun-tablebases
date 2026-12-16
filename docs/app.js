/* WikiSpeed Tablebases — dependency-free static probe.
 *
 * Data flow:
 *   endings.json.gz          compact list of precomputed endings
 *   endings/<hex>/<idx>.wtd  one uint8 distance per article (zstd)
 *   titles/NNNN.gz           node id -> title (1,024 chunks)
 *   pageids/XXX.gz           page id -> node id (1,024 buckets)
 *   forward/NNNN.gz          delta-coded out-links (8,192 chunks)
 *
 * Tables are fetched and decompressed in table-worker.js.  The only runtime
 * API calls are title resolution and autocomplete against the Wikipedia
 * action API; all distance and path queries are local.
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
const wikiUrl = (title, ctx = state.ctx) =>
  (ctx.url || ctx.def.url) +
  encodeURIComponent(title.replace(/ /g, '_')).replace(/%2F/g, '/');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pad = (n, w) => String(n).padStart(w, '0');
const hex2 = (n) => (n & 0xff).toString(16).padStart(2, '0');
const hex3 = (n) => (n & 0x3ff).toString(16).padStart(3, '0');
const PL_UPPER = { 'ą': 'Ą', 'ć': 'Ć', 'ę': 'Ę', 'ł': 'Ł', 'ń': 'Ń', 'ó': 'Ó', 'ś': 'Ś', 'ź': 'Ź', 'ż': 'Ż' };
const norm = (s) => {
  s = s.replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  if (s && s[0] >= 'a' && s[0] <= 'z') s = s[0].toUpperCase() + s.slice(1);
  else if (s && PL_UPPER[s[0]]) s = PL_UPPER[s[0]] + s.slice(1);
  return s;
};
const distClass = (d) => (d === UNREACHABLE ? 'inf' : d >= 6 ? 'd6' : d === 5 ? 'd5' : d === 4 ? 'd4' : '');

/* ------------------------------------------------------------------ config */
const qsp = new URLSearchParams(location.search);
const WIKI_DEFS = {
  en: {
    label: 'EN',
    name: 'English Wikipedia',
    short: 'English',
    url: 'https://en.wikipedia.org/wiki/',
    manifest: 'site',
    ondemand: true,
  },
  pl: {
    label: 'PL',
    name: 'Polish Wikipedia',
    short: 'Polish',
    url: 'https://pl.wikipedia.org/wiki/',
    manifest: 'pl',
    ondemand: true,
  },
};
const WIKI_ID = qsp.get('wiki') === 'pl' ? 'pl' : 'en';
const WIKI_DEF = WIKI_DEFS[WIKI_ID];
const LOCAL = location.protocol === 'file:' || ['localhost', '127.0.0.1', ''].includes(location.hostname);
const HF_DATASET = 'https://huggingface.co/datasets/micpilar/wikipedia-speedrun-tablebases/resolve/main';
const trimSlash = (s) => String(s || '').replace(/\/+$/, '');
const dataOverride = qsp.get('data');
const endingsOverride = qsp.get('endings');
const diffsOverride = qsp.get('diffs');
const wikiBase = (id) => LOCAL
  ? new URL(id === 'pl' ? '../pl/site_data/' : '../site_data/', location.href).href
  : `${HF_DATASET}/${id === 'pl' ? 'pl' : 'site'}`;
const wikiEndingsBase = (id) => LOCAL
  ? new URL(id === 'pl' ? '../pl/endings/' : '../endings/', location.href).href
  : `${HF_DATASET}/${id === 'pl' ? 'pl/' : ''}endings`;
const wikiDiffsBase = (id) => LOCAL
  ? new URL(id === 'pl' ? '../pl/diffs/' : '../diffs/', location.href).href
  : `${HF_DATASET}/${id === 'pl' ? 'pl/' : ''}diffs`;
const wikiOndemandBase = (id) => LOCAL
  ? new URL(id === 'pl' ? '../pl/ondemand/' : '../ondemand/', location.href).href
  : `${HF_DATASET}/${id === 'pl' ? 'pl/ondemand' : 'ondemand'}`;

// Each wiki owns its indexes, caches and versioned bases.  The page's active
// wiki uses state.ctx; a dual probe can read both contexts without swapping
// globals or disturbing the header, ticker, or the other result.
function makeWikiCtx(id) {
  const def = WIKI_DEFS[id];
  const siteBase = trimSlash(dataOverride && id === WIKI_ID ? dataOverride : wikiBase(id));
  return {
    id,
    def,
    name: def.name,
    url: def.url,
    language: id,
    loaded: false,
    manifest: null,
    endings: [],
    randomEndings: null,
    endingMap: new Map(),
    endingLower: new Map(),
    ondemandRows: [],
    ondemandMap: new Map(),
    ondemandLower: new Map(),
    ondemandIdx: new Set(),
    ondemandLoaded: false,
    ondemandPoll: 0,
    titleIndex: null,
    forwardIndex: null,
    tb: new Map(),
    titleChunks: new Map(),
    pageidBuckets: new Map(),
    forward: new Map(),
    layerCache: new Map(),
    opensearch: new Map(),
    titlePending: new Map(),
    forwardPending: new Map(),
    tbPending: new Map(),
    unreachable: null,
    diffs: new Map(),
    compare: null,
    comparePending: null,
    compareMap: new Map(),
    compareScan: new Map(),
    siteBase,
    dataBase: siteBase,
    endingsBase: trimSlash(endingsOverride && id === WIKI_ID ? endingsOverride : wikiEndingsBase(id)),
    diffsBase: trimSlash(diffsOverride && id === WIKI_ID ? diffsOverride : wikiDiffsBase(id)),
    ondemandBase: trimSlash(wikiOndemandBase(id)),
    collator: new Intl.Collator(id === 'pl' ? 'pl' : 'en'),
  };
}

const WIKI_CTX = { en: makeWikiCtx('en'), pl: makeWikiCtx('pl') };
const state = {
  ctx: WIKI_CTX[WIKI_ID],
  lastView: null,
  languages: null,
  tableWorker: undefined,
  tablePending: new Map(),
  tableSeq: 0,
  current: null,
  probeSeq: 0,
  compareSeq: 0,
  probeScope: ['en', 'pl', 'both'].includes(qsp.get('scope')) ? qsp.get('scope') : 'both',
  inputWikiHint: '',
  sharedPool: null,
  langlinks: new Map(),
  probePair: null,
  lastProbeKey: '',
  routes: { view: 'probe', params: new URLSearchParams() },
  endingsView: { q: '', sort: 'title', page: 0 },
  layers: { end: null, layer: 1, page: 0, ids: null, titles: new Map(), filter: '', seq: 0 },
  random: { current: null, seq: 0 },
};

// The active views continue to use state.manifest, state.endings, etc.  These
// accessors keep that code unchanged while the data lives in a wiki context.
for (const key of [
  'manifest', 'endings', 'randomEndings', 'endingMap', 'endingLower',
  'ondemandRows', 'ondemandMap', 'ondemandLower', 'ondemandIdx',
  'ondemandLoaded', 'ondemandPoll', 'titleIndex', 'forwardIndex', 'tb',
  'titleChunks', 'pageidBuckets', 'forward', 'layerCache', 'opensearch',
  'titlePending', 'forwardPending', 'tbPending', 'unreachable', 'diffs',
  'compare', 'compareMap', 'compareScan', 'siteBase', 'dataBase',
  'endingsBase', 'diffsBase', 'ondemandBase',
]) {
  Object.defineProperty(state, key, {
    get() { return this.ctx[key]; },
    set(value) { this.ctx[key] = value; },
    enumerable: true,
    configurable: true,
  });
}
Object.defineProperties(state, {
  wikiId: { get() { return this.ctx.id; } },
  wikiName: { get() { return this.ctx.name; } },
  wikiUrl: { get() { return this.ctx.url; } },
  language: { get() { return this.ctx.language; } },
});

let collator = state.ctx.collator;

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
  randomStage: $('#random-stage'),
  randomNote: $('#random-note'),
  randomHeadStats: $('#random-head-stats'),
  compareForm: $('#compare-form'),
  compareEnd: $('#compare-end-input'),
  compareEndMenu: $('#compare-end-menu'),
  compareContent: $('#compare-content'),
  compareHeadStats: $('#compare-head-stats'),
  compareLede: $('#compare-lede'),
  languagesHeadStats: $('#languages-head-stats'),
  languagesSummary: $('#languages-summary'),
  languagesTable: $('#languages-table tbody'),
  languagesCount: $('#languages-count'),
  languagesSearch: $('#languages-search'),
  languagesSort: $('#languages-sort'),
  languagesPager: $('#languages-pagination'),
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
        const res = await fetch(url, { mode: 'cors' });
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
  const r = await fetch(url, { mode: 'cors', headers: { Accept: 'application/json' } });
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
function applyManifestBases(ctx, manifest) {
  if (!manifest) return;
  const overridden = ctx.id === WIKI_ID;
  if (!(overridden && dataOverride) && !LOCAL) {
    ctx.dataBase = trimSlash(manifest.data_base || ctx.dataBase);
  }
  if (!(overridden && endingsOverride) && !LOCAL) {
    ctx.endingsBase = trimSlash(manifest.endings_base || ctx.endingsBase);
  }
  if (!(overridden && diffsOverride) && !LOCAL) {
    ctx.diffsBase = trimSlash(manifest.diffs_base || ctx.diffsBase);
  }
}

async function loadWiki(ctx = state.ctx) {
  if (ctx.loaded) return ctx;
  if (ctx.loading) return ctx.loading;
  ctx.loading = (async () => {
    taskStart();
    try {
      const manifest = await fetchJSON(`${ctx.siteBase}/manifest.json?t=${Date.now()}`);
      ctx.manifest = manifest;
      ctx.name = manifest.wiki_name || ctx.def.name;
      ctx.url = manifest.wiki_url || ctx.def.url;
      ctx.language = manifest.language || ctx.id;
      ctx.collator = new Intl.Collator(ctx.language === 'pl' ? 'pl' : 'en');
      applyManifestBases(ctx, manifest);
      const raw = await fetchBytes(`${ctx.dataBase}/endings.json.gz`);
      ctx.endings = JSON.parse(new TextDecoder().decode(await gunzip(raw)));
      ctx.endingMap.clear();
      ctx.endingLower.clear();
      for (const e of ctx.endings) {
        e.l1 = Number(e.l1 ?? e.c?.[1] ?? 0);
        e.tl = e.t.toLowerCase();
        ctx.endingMap.set(e.t, e);
        ctx.endingLower.set(e.t.toLowerCase(), e);
      }
      ctx.endings.sort((a, b) => ctx.collator.compare(a.t, b.t));
      ctx.loaded = true;
      return ctx;
    } finally {
      taskEnd();
    }
  })();
  try {
    return await ctx.loading;
  } finally {
    ctx.loading = null;
  }
}

async function loadCore() {
  await loadWiki(state.ctx);
  const manifest = state.manifest;
  collator = state.ctx.collator;
  el.snapshot.textContent = manifest.snapshot;
  document.title = `${state.wikiName} — ${manifest.snapshot} — WikiSpeed Tablebases`;
  for (const node of $$('[data-snapshot]')) node.textContent = manifest.snapshot;
  for (const node of $$('[data-wiki-name]')) node.textContent = state.wikiName;
  const pill = el.snapshot.closest('.snapshot-pill');
  if (pill) pill.title = `${state.wikiName} dump date`;
  const desc = document.querySelector('meta[name="description"]');
  if (desc) desc.setAttribute('content', `Probe precomputed shortest-path tablebases for the Wikipedia speedrun game. ${fmt(manifest.endings)} endings, ${fmt(manifest.articles)} articles, every click measured backwards from the ${manifest.snapshot} ${state.wikiName} dump.`);
}

async function loadOndemand(ctx = state.ctx, force = false) {
  if (!ctx.def.ondemand) {
    ctx.ondemandLoaded = true;
    return;
  }
  if (ctx.ondemandLoaded && !force) return;
  if (ctx.ondemandLoading) return ctx.ondemandLoading;
  ctx.ondemandLoading = (async () => {
    try {
      const index = await fetchJSON(`${ctx.ondemandBase}/index.json?t=${Date.now()}`);
      const list = Array.isArray(index.endings) ? index.endings : [];
      const snap = Number(String(ctx.manifest?.snapshot || '').replace(/\D/g, ''));
      const rows = [];
      const map = new Map();
      const lower = new Map();
      const idxs = new Set();
      for (const e of list) {
        if (!e || !e.title || e.idx === undefined) continue;
        if (snap && e.dump_date && Number(e.dump_date) !== snap) continue;
        const row = {
          t: e.title,
          tl: String(e.title).toLowerCase(),
          p: e.page_id,
          i: Number(e.idx),
          d: Number(e.max || 0),
          l1: Number((Array.isArray(e.counts) && e.counts[1]) || 0),
          c: Array.isArray(e.counts) ? e.counts : [],
          bytes: Number(e.bytes || 0),
          generated: e.generated_utc || '',
          od: true,
        };
        const aliases = [e.requested_title, ...(Array.isArray(e.aliases) ? e.aliases : [])].filter(Boolean);
        rows.push(row);
        idxs.add(row.i);
        map.set(norm(row.t), row);
        lower.set(row.t.toLowerCase(), row);
        for (const alias of aliases) {
          map.set(norm(alias), row);
          lower.set(String(alias).toLowerCase(), row);
        }
      }
      rows.sort((a, b) => ctx.collator.compare(a.t, b.t));
      ctx.ondemandRows = rows;
      ctx.ondemandMap = map;
      ctx.ondemandLower = lower;
      ctx.ondemandIdx = idxs;
      ctx.ondemandLoaded = true;
    } catch (e) {
      // No on-demand tables yet, or the host is offline.  Keep any previously
      // loaded rows and do not mark the index loaded so a later call retries.
      ctx.ondemandLoaded = false;
    }
  })();
  try {
    await ctx.ondemandLoading;
  } finally {
    ctx.ondemandLoading = null;
  }
}
function findEnding(title, ctx = state.ctx) {
  const t = norm(title);
  return (
    ctx.endingMap.get(t) ||
    ctx.endingLower.get(t.toLowerCase()) ||
    ctx.ondemandMap.get(t) ||
    ctx.ondemandLower.get(t.toLowerCase()) ||
    null
  );
}

async function getTitleIndex(ctx = state.ctx) {
  if (ctx.titleIndex) return ctx.titleIndex;
  ctx.titleIndex = await fetchJSON(`${ctx.dataBase}/titles/index.json`);
  return ctx.titleIndex;
}

function chunking(ctx = state.ctx) {
  return ctx.manifest?.chunking || { title_chunks: 1024, pageid_buckets: 1024, forward_chunks: 8192 };
}

async function getTitleChunk(c, ctx = state.ctx) {
  if (ctx.titleChunks.has(c)) {
    const v = ctx.titleChunks.get(c);
    ctx.titleChunks.delete(c);
    ctx.titleChunks.set(c, v);
    return v;
  }
  if (ctx.titlePending.has(c)) return ctx.titlePending.get(c);
  const p = (async () => {
    const width = String(chunking(ctx).title_chunks - 1).length;
    const raw = await fetchBytes(`${ctx.dataBase}/titles/${pad(c, width)}.gz`);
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
    lru(ctx.titleChunks, c, chunk, 8);
    return chunk;
  })();
  ctx.titlePending.set(c, p);
  try {
    return await p;
  } finally {
    ctx.titlePending.delete(c);
  }
}

async function getTitles(ids, ctx = state.ctx) {
  const index = await getTitleIndex(ctx);
  const groups = new Map();
  for (const id of ids) {
    const c = Math.floor(id / index.chunk_nodes);
    if (!groups.has(c)) groups.set(c, []);
    groups.get(c).push(id);
  }
  const chunks = new Map();
  await Promise.all(Array.from(groups.keys()).map(async (c) => chunks.set(c, await getTitleChunk(c, ctx))));
  return ids.map((id) => {
    const c = Math.floor(id / index.chunk_nodes);
    return chunks.get(c).byIdx.get(id) || `(node ${id})`;
  });
}

async function getUnreachable(ctx = state.ctx) {
  if (ctx.unreachable) return ctx.unreachable;
  const raw = await fetchBytes(`${ctx.dataBase}/unreachable.json.gz`);
  const data = JSON.parse(new TextDecoder().decode(await gunzip(raw)));
  ctx.unreachable = { set: new Set(data.ids), count: data.count, source: data.source };
  return ctx.unreachable;
}

async function pickRandomAnalyzed(ctx = state.ctx) {
  const un = await getUnreachable(ctx);
  const n = ctx.manifest.articles;
  for (let tries = 0; tries < 1000; tries++) {
    const idx = Math.floor(Math.random() * n);
    if (un.set.has(idx)) continue;
    const [title] = await getTitles([idx], ctx);
    return { idx, title };
  }
  throw new Error('Could not find a reachable article.');
}

// Wikipedia's interlanguage links are the only safe source for an
// article -> article pair: identical spellings can be different concepts (EN
// "Anthrax" is the disease, PL "Anthrax" is a disambiguation page).  The
// generated pool stores [English title, Polish title, ending mask].
//
// The pool avoids shard lookups on a cold cache.  Mask 1/2 means the ending
// has a precomputed table in EN/PL; 0 means neither wiki has one, so both can
// offer an on-demand request.
async function getSharedPool() {
  if (state.sharedPool) return state.sharedPool;
  const promise = (async () => {
    const url = new URL('shared-pairs.json.gz', location.href).href;
    const raw = await fetchBytes(url);
    // Static hosts differ: GitHub Pages serves the gzip bytes, while a host
    // that applies Content-Encoding: gzip hands fetch the decompressed JSON.
    const bytes = raw[0] === 0x1f && raw[1] === 0x8b ? await gunzip(raw) : raw;
    const data = JSON.parse(new TextDecoder().decode(bytes));
    if (!Array.isArray(data.pairs)) throw new Error('Bad shared-pair pool');
    return data.pairs
      .filter(
        (row) =>
          Array.isArray(row) &&
          typeof row[0] === 'string' && row[0] &&
          typeof row[1] === 'string' && row[1] &&
          Number.isFinite(Number(row[2]))
      )
      .map(([en, pl, mask]) => ({ en, pl, mask: Number(mask) & 3 }));
  })();
  state.sharedPool = promise;
  try {
    return await promise;
  } catch (e) {
    state.sharedPool = null;
    throw e;
  }
}

// Pick one semantic pair for the ending and a different pair for the start.
// Every row exists in both snapshots, so each selected wiki can resolve its
// own title even when the English and Polish spellings differ.
function pickSharedPair(pool, ctxs, { uncomputed = false } = {}) {
  const need = ctxs.reduce((value, ctx) => value | (ctx.id === 'en' ? 1 : 2), 0);
  const usable = pool.filter((pair) => (pair.mask & need) !== 0);
  const exact = pool.filter((pair) => (pair.mask & need) === need);
  const noTable = pool.filter((pair) => pair.mask === 0);
  let endings;
  if (uncomputed) {
    endings = noTable;
  } else if (exact.length && (Math.random() < 0.65 || !usable.length)) {
    endings = exact;
  } else {
    endings = usable.length ? usable : pool;
  }
  if (!endings.length) throw new Error('No semantic pairs with the requested ending coverage.');
  const end = endings[Math.floor(Math.random() * endings.length)];
  let start = pool[Math.floor(Math.random() * pool.length)];
  for (let attempt = 0; attempt < 8 && start === end; attempt++) {
    start = pool[Math.floor(Math.random() * pool.length)];
  }
  if (start === end) start = pool.find((pair) => pair !== end) || end;
  return {
    en: { start: start.en, end: end.en },
    pl: { start: start.pl, end: end.pl },
    mask: end.mask,
  };
}

async function getPageidBucket(b, ctx = state.ctx) {
  if (ctx.pageidBuckets.has(b)) {
    const v = ctx.pageidBuckets.get(b);
    ctx.pageidBuckets.delete(b);
    ctx.pageidBuckets.set(b, v);
    return v;
  }
  const buckets = chunking(ctx).pageid_buckets;
  const name = buckets > 256 ? hex3(b) : hex2(b);
  const raw = await fetchBytes(`${ctx.dataBase}/pageids/${name}.gz`);
  const buf = await gunzip(raw);
  lru(ctx.pageidBuckets, b, buf, 8);
  return buf;
}

async function nodeForPageid(pid, ctx = state.ctx) {
  pid = pid >>> 0;
  const buckets = chunking(ctx).pageid_buckets;
  const b = pid & (buckets - 1);
  const buf = await getPageidBucket(b, ctx);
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
async function localTitleLookup(title, ctx = state.ctx) {
  title = norm(title);
  const index = await getTitleIndex(ctx);
  const q = enc.encode(title);
  let c = 0;
  for (let i = 0; i < index.chunks.length; i++) {
    const first = enc.encode(index.chunks[i].first);
    if (cmpBytes(first, q) <= 0) c = i;
    else break;
  }
  let chunk = await getTitleChunk(c, ctx);
  let idx = chunk.byTitle.get(title);
  let actual = title;
  if (idx === undefined) {
    const lower = title.toLowerCase();
    for (const [t, i] of chunk.byTitle) {
      if (t.toLowerCase() === lower) { idx = i; actual = t; break; }
    }
  }
  if (idx === undefined) return null;
  return { idx, title: actual, pageid: null };
}
/* ------------------------------------------------------------------ tablebase */
function parseWtd(buf, expectedIdx, ctx = state.ctx) {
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
  if (n !== ctx.manifest.articles) throw new Error('Table was built for a different graph');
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

function tableWorker() {
  if (state.tableWorker !== undefined) return state.tableWorker;
  if (typeof Worker === 'undefined') {
    state.tableWorker = null;
    return null;
  }
  let worker;
  try {
    worker = new Worker('table-worker.js');
  } catch {
    state.tableWorker = null;
    return null;
  }
  worker.onmessage = (e) => {
    const pending = state.tablePending.get(e.data.id);
    if (!pending) return;
    state.tablePending.delete(e.data.id);
    if (e.data.ok) {
      pending.resolve(e.data);
    } else {
      const err = new Error(e.data.error || 'Could not read the table');
      err.status = e.data.status || 0;
      pending.reject(err);
    }
  };
  worker.onerror = () => {
    for (const pending of state.tablePending.values()) {
      const err = new Error('The table worker stopped unexpectedly');
      err.fallback = true;
      pending.reject(err);
    }
    state.tablePending.clear();
    try { worker.terminate(); } catch {}
    state.tableWorker = null;
  };
  state.tableWorker = worker;
  return worker;
}

async function loadTablebaseWorker(idx, url, ctx = state.ctx) {
  const worker = tableWorker();
  if (!worker) return null;
  const id = ++state.tableSeq;
  taskStart();
  try {
    return await new Promise((resolve, reject) => {
      state.tablePending.set(id, { resolve, reject });
      worker.postMessage({
        id,
        url,
        expectedIdx: idx,
        articles: ctx.manifest?.articles,
      });
    });
  } finally {
    state.tablePending.delete(id);
    taskEnd();
  }
}

async function loadTablebase(idx, ctx = state.ctx) {
  if (ctx.tb.has(idx)) {
    const v = ctx.tb.get(idx);
    ctx.tb.delete(idx);
    ctx.tb.set(idx, v);
    return v;
  }
  if (ctx.tbPending.has(idx)) return ctx.tbPending.get(idx);
  const p = (async () => {
    const path = ctx.ondemandIdx.has(idx)
      ? `${ctx.ondemandBase}/${idx}.wtd`
      : `${ctx.endingsBase}/${hex2(idx)}/${idx}.wtd`;
    let data = null;
    try {
      data = await loadTablebaseWorker(idx, path, ctx);
    } catch (e) {
      // A broken or blocked worker must not break the probe.  Network errors
      // and bad tables are real failures and still propagate.
      if (!e.fallback) throw e;
    }
    let tb;
    if (data) {
      tb = {
        dist: data.dist,
        counts: data.counts,
        max: data.max,
        pageid: data.pageid,
        bytes: data.bytes,
        usize: data.usize,
        mean: data.mean,
      };
    } else {
      const buf = await fetchBytes(path);
      tb = parseWtd(buf, idx, ctx);
    }
    lru(ctx.tb, idx, tb, 4);
    return tb;
  })();
  ctx.tbPending.set(idx, p);
  try {
    return await p;
  } finally {
    ctx.tbPending.delete(idx);
  }
}

const WDX_HEADER_SIZE = 44;

function parseWdx(buf, expectedIdx, ctx = state.ctx) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  if (magic !== 'WTDX') throw new Error('Bad comparison header');
  const version = dv.getUint32(4, true);
  const n = dv.getUint32(8, true);
  const target = dv.getUint32(12, true);
  const oldTarget = dv.getUint32(16, true);
  const flags = dv.getUint8(24);
  const usize = Number(dv.getBigUint64(28, true));
  const csize = Number(dv.getBigUint64(36, true));
  if (version !== 1) throw new Error('Unsupported comparison version');
  if (target !== expectedIdx) throw new Error('Comparison target does not match the ending');
  if (n !== ctx.manifest.articles) throw new Error('Comparison was built for a different graph');
  const payload = buf.subarray(WDX_HEADER_SIZE, WDX_HEADER_SIZE + csize);
  if (payload.length !== csize) throw new Error('Truncated comparison payload');
  const delta = flags & 1 ? zstd(payload) : payload;
  if (delta.length !== n) throw new Error('Bad comparison array length');
  return { delta, oldTarget };
}

async function loadDiff(idx, ctx = state.ctx) {
  if (ctx.diffs.has(idx)) {
    const v = ctx.diffs.get(idx);
    ctx.diffs.delete(idx);
    ctx.diffs.set(idx, v);
    return v;
  }
  const path = `${ctx.diffsBase}/${hex2(idx)}/${idx}.wdx`;
  const buf = await fetchBytes(path);
  const diff = parseWdx(buf, idx, ctx);
  lru(ctx.diffs, idx, diff, 6);
  return diff;
}

async function getCompareData(ctx = state.ctx) {
  if (ctx.compare) return ctx.compare.missing ? null : ctx.compare;
  if (!ctx.manifest?.compare || !ctx.manifest.compare_file) {
    return null;
  }
  if (ctx.comparePending) return ctx.comparePending;
  ctx.comparePending = (async () => {
    try {
      const raw = await fetchBytes(`${ctx.dataBase}/${ctx.manifest.compare_file}`);
      const data = JSON.parse(new TextDecoder().decode(await gunzip(raw)));
      ctx.compare = data;
      ctx.compareMap = new Map((data.rows || []).map((r) => [r.i, r]));
      return data;
    } catch (e) {
      // Do not cache a transient failure as missing; a later call retries.
      return null;
    } finally {
      ctx.comparePending = null;
    }
  })();
  return ctx.comparePending;
}

function compareDecode(byte, newDist) {
  if (byte === 254) return { old: null, kind: 'new', delta: null };
  if (byte === 255) {
    return newDist === 255
      ? { old: 255, kind: 'same', delta: null }
      : { old: 255, kind: 'became-reachable', delta: null };
  }
  if (byte >= 100) return { old: byte - 100, kind: 'became-unreachable', delta: null };
  const old = byte === 0 ? newDist : byte;
  if (old === 255) return { old: 255, kind: 'same', delta: null };
  if (newDist === 255) return { old, kind: 'became-unreachable', delta: null };
  const delta = newDist - old;
  const kind = delta === 0 ? 'same' : delta < 0 ? 'faster' : 'slower';
  return { old, kind, delta };
}

function compareLabel(kind) {
  return {
    faster: 'faster',
    slower: 'slower',
    same: 'unchanged',
    new: 'new article',
    'became-reachable': 'newly reachable',
    'became-unreachable': 'became unreachable',
  }[kind] || kind;
}

async function getForwardIndex(ctx = state.ctx) {
  if (ctx.forwardIndex) return ctx.forwardIndex;
  ctx.forwardIndex = await fetchJSON(`${ctx.dataBase}/forward/index.json`);
  return ctx.forwardIndex;
}

async function getForwardChunk(c, ctx = state.ctx) {
  if (ctx.forward.has(c)) {
    const v = ctx.forward.get(c);
    ctx.forward.delete(c);
    ctx.forward.set(c, v);
    return v;
  }
  if (ctx.forwardPending.has(c)) return ctx.forwardPending.get(c);
  const p = (async () => {
    const raw = await fetchBytes(`${ctx.dataBase}/forward/${pad(c, 4)}.gz`);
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
    lru(ctx.forward, c, chunk, 12);
    return chunk;
  })();
  ctx.forwardPending.set(c, p);
  try {
    return await p;
  } finally {
    ctx.forwardPending.delete(c);
  }
}

async function outLinks(u, ctx = state.ctx) {
  const index = await getForwardIndex(ctx);
  const c = Math.floor(u / index.chunk_nodes);
  const chunk = await getForwardChunk(c, ctx);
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

async function buildPath(startIdx, dist, seed, ctx = state.ctx) {
  let u = startIdx;
  let d = dist[u];
  if (d === UNREACHABLE) return null;
  const path = [u];
  const rng = mulberry32((seed ^ Math.imul(u + 1, 2654435761)) >>> 0);
  while (d > 0) {
    const outs = await outLinks(u, ctx);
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

async function nextLinks(startIdx, dist, limit = 10, ctx = state.ctx) {
  const outs = await outLinks(startIdx, ctx);
  const d0 = dist[startIdx];
  const rows = [];
  for (let i = 0; i < outs.length; i++) {
    const v = outs[i];
    if (dist[v] === UNREACHABLE) continue;
    rows.push({ idx: v, d: dist[v] });
  }
  rows.sort((a, b) => a.d - b.d || a.idx - b.idx);
  const top = rows.slice(0, limit);
  const titles = await getTitles(top.map((r) => r.idx), ctx);
  return top.map((r, i) => ({ ...r, title: titles[i], delta: r.d - d0 }));
}

async function getLayerIds(endIdx, layer, ctx = state.ctx) {
  const key = `${endIdx}:${layer}`;
  if (ctx.layerCache.has(key)) {
    const v = ctx.layerCache.get(key);
    ctx.layerCache.delete(key);
    ctx.layerCache.set(key, v);
    return v;
  }
  const tb = await loadTablebase(endIdx, ctx);
  const dist = tb.dist;
  let count = 0;
  for (let i = 0; i < dist.length; i++) if (dist[i] === layer) count++;
  const ids = new Uint32Array(count);
  let j = 0;
  for (let i = 0; i < dist.length; i++) if (dist[i] === layer) ids[j++] = i;
  lru(ctx.layerCache, key, ids, 3);
  return ids;
}

/* ------------------------------------------------------------------ wikipedia api */
function wikiApi(params, ctx = state.ctx) {
  const u = new URL('/w/api.php', ctx.url || ctx.def.url);
  u.search = new URLSearchParams({ format: 'json', origin: '*', ...params }).toString();
  return u.toString();
}
const stripHtml = (s) => String(s || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();

async function canonicalEnding(raw, ctx = state.ctx) {
  const title = norm(String(raw || '').replace(/#.*$/, ''));
  if (!title) return title;
  try {
    const j = await fetchJSON(wikiApi({ action: 'query', titles: title, redirects: '1', formatversion: '2' }, ctx));
    const page = j.query?.pages?.[0];
    if (page && !page.missing && page.title) return norm(page.title);
  } catch {
    // Offline or API failure: keep the user's spelling and let the workflow
    // report an unknown title.
  }
  return title;
}

async function opensearch(q, ctx = state.ctx) {
  const key = q.toLowerCase();
  if (ctx.opensearch.has(key)) return ctx.opensearch.get(key);
  const j = await fetchJSON(wikiApi({ action: 'opensearch', search: q, limit: '8', namespace: '0' }, ctx));
  const items = (j[1] || []).map((t, i) => ({
    title: t,
    sub: stripHtml(j[2]?.[i]) || `${ctx.name} article`,
    wiki: ctx.id,
    badge: ctx.def.label,
  }));
  lru(ctx.opensearch, key, items, 40);
  return items;
}

async function resolveStart(raw, ctx = state.ctx) {
  let title = norm(raw.replace(/#.*$/, ''));
  if (!title) throw new Error('Enter a start article.');
  const direct = findEnding(title, ctx);
  if (direct) return { idx: direct.i, title: direct.t, pageid: direct.p, wiki: ctx.id };
  // Most starts are already in the local title index.  Resolving there avoids
  // a Wikipedia API round trip and a page-id bucket fetch.
  try {
    const local = await localTitleLookup(title, ctx);
    if (local) return { ...local, wiki: ctx.id };
  } catch {
    // Fall through to the API if the local shard is unavailable.
  }
  try {
    const j = await fetchJSON(wikiApi({ action: 'query', titles: title, redirects: '1', formatversion: '2' }, ctx));
    const page = j.query?.pages?.[0];
    if (page && !page.missing) {
      const canonical = page.title;
      const pid = page.pageid;
      const idx = await nodeForPageid(pid, ctx);
      if (idx !== null) return { idx, title: canonical, pageid: pid, wiki: ctx.id };
      const local = await localTitleLookup(canonical, ctx);
      if (local) return { ...local, pageid: pid, wiki: ctx.id };
      throw new Error(`“${canonical}” is not in the ${ctx.manifest?.snapshot || 'current'} snapshot. It may have been created afterwards.`);
    }
  } catch (e) {
    if (e.message && e.message.includes('is not in the ') && e.message.includes(' snapshot.')) throw e;
    // Network / API failure: fall through to the local title index.
  }
  const local = await localTitleLookup(title, ctx);
  if (local) return { ...local, wiki: ctx.id };
  throw new Error(`Could not find “${title}” in the ${ctx.name} snapshot. Check the spelling, or try a redirect target.`);
}
/* ------------------------------------------------------------------ ui helpers */
function showToastError(e) {
  const msg = e?.message || String(e);
  toast(msg, 'error');
}

function setView(view) {
  const views = ['probe', 'endings', 'layers', 'random', 'compare', 'languages', 'about'];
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
  if (replace) {
    history.replaceState(null, '', hash);
    state.routes = { view, params: q };
  } else {
    location.hash = hash;
  }
}

function parseHash() {
  const h = location.hash.replace(/^#\/?/, '');
  const [v, q = ''] = h.split('?');
  const view = ['probe', 'endings', 'layers', 'random', 'compare', 'languages', 'about'].includes(v) ? v : 'probe';
  return { view, params: new URLSearchParams(q) };
}

function setInput(input, value) {
  input.value = value;
}

/* ------------------------------------------------------------------ autocomplete */
function makeCombo({ input, menu, hint, getItems, onSelect, empty = 'No matches.' }) {
  let items = [];
  let active = -1;
  let seq = 0;
  let timer = null;

  const close = () => {
    ++seq;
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
    state.inputWikiHint = '';
    ++seq;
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

function endingSub(e) {
  const direct = fmt(e.l1 ?? e.c?.[1] ?? 0);
  return `${direct} direct links · ${e.od ? 'computed on demand' : 'max ' + e.d}`;
}

function normalizeScope(scope) {
  return ['en', 'pl', 'both'].includes(scope) ? scope : 'both';
}

function scopeWikis(scope = state.probeScope) {
  const value = normalizeScope(scope);
  return value === 'both' ? ['en', 'pl'] : [value];
}

function probeContexts(scope = state.probeScope) {
  return scopeWikis(scope).map((id) => WIKI_CTX[id]);
}

// Which wiki's titles the two form fields show.  A dual probe has an EN and a
// PL title for the same concept, so the display language follows the page
// unless a shared URL or a specific scope says otherwise.
function displayWikiForScope(scope = state.probeScope, preferred = '') {
  const value = normalizeScope(scope);
  if (value !== 'both') return value;
  return preferred === 'en' || preferred === 'pl' ? preferred : WIKI_ID;
}

function setProbeScope(scope, { updateHash = false } = {}) {
  scope = normalizeScope(scope);
  state.probeScope = scope;
  $$('[data-probe-scope]').forEach((btn) => {
    const on = btn.dataset.probeScope === scope;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', String(on));
  });
  if (updateHash && state.routes.view === 'probe') {
    const params = new URLSearchParams(state.routes.params);
    if (scope === 'both') params.delete('scope');
    else params.set('scope', scope);
    const u = new URL(location.href);
    // The top-level query is only an initial default; the route is
    // authoritative once the user touches the control.
    u.searchParams.delete('scope');
    const hash = '#/probe' + (params.toString() ? '?' + params.toString() : '');
    history.replaceState(null, '', u.pathname + (u.search || '') + hash);
    state.routes.params = params;
  }
}

async function endingItems(q, { live = true, ctx = state.ctx } = {}) {
  const query = q.trim().toLowerCase();
  const pool = ctx.ondemandRows.length ? [...ctx.endings, ...ctx.ondemandRows] : ctx.endings;
  if (!query) {
    return ctx.endings.slice(0, 8).map((e) => ({ title: e.t, sub: endingSub(e), row: e, wiki: ctx.id }));
  }
  const starts = [], contains = [];
  for (const e of pool) {
    const t = e.tl || e.t.toLowerCase();
    if (t.startsWith(query)) starts.push(e);
    else if (t.includes(query)) contains.push(e);
  }
  const items = [...starts, ...contains].slice(0, 9).map((e) => ({
    title: e.t,
    sub: endingSub(e),
    badge: `${ctx.def.label}${e.od ? ' · OD' : ''}`,
    row: e,
    wiki: ctx.id,
  }));
  if (!live || query.length < 2 || items.length >= 9) return items;

  // Offer live Wikipedia titles for articles outside the tablebase.  Picking
  // one canonicalizes the spelling before the on-demand request.
  try {
    const suggestions = await opensearch(q.trim(), ctx);
    const seen = new Set(items.map((it) => it.title.toLowerCase()));
    for (const s of suggestions) {
      if (seen.has(s.title.toLowerCase())) continue;
      items.push({
        title: s.title,
        sub: `${ctx.name} article · request a table`,
        badge: `${ctx.def.label} · OD`,
        request: true,
        wiki: ctx.id,
      });
      if (items.length >= 9) break;
    }
  } catch {
    // Keep the local matches when the API is unavailable.
  }
  return items;
}

function mergeSuggestions(lists) {
  const out = [];
  const max = Math.max(0, ...lists.map((l) => l.length));
  for (let i = 0; i < max; i++) {
    for (const list of lists) if (list[i]) out.push(list[i]);
  }
  return out;
}

async function startSuggestions(q) {
  const ctxs = probeContexts();
  if (ctxs.length === 1) return opensearch(q, ctxs[0]);
  const settled = await Promise.allSettled(ctxs.map((ctx) => opensearch(q, ctx)));
  return mergeSuggestions(settled.filter((r) => r.status === 'fulfilled').map((r) => r.value));
}

async function endSuggestions(q) {
  const ctxs = probeContexts();
  // The non-active wiki is loaded lazily.  Suggestions must not silently
  // ignore it just because its manifest has not arrived yet.
  await Promise.all(
    ctxs.map(async (ctx) => {
      try {
        await loadWiki(ctx);
        await loadOndemand(ctx);
      } catch {
        // The live opensearch fallback still works for this wiki.
      }
    })
  );
  if (ctxs.length === 1) {
    const ctx = ctxs[0];
    return endingItems(q, { ctx, live: ctx.def.ondemand });
  }
  const settled = await Promise.allSettled(
    ctxs.map((ctx) => endingItems(q, { ctx, live: ctx.def.ondemand }))
  );
  return mergeSuggestions(settled.filter((r) => r.status === 'fulfilled').map((r) => r.value));
}

function inputWikiLabel(hint) {
  if (hint === 'en' || hint === 'pl') return WIKI_CTX[hint].name;
  return 'English or Polish Wikipedia';
}

let startCombo, endCombo, layersEndCombo, compareEndCombo;

function setupCombos() {
  startCombo = makeCombo({
    input: el.start,
    menu: el.startMenu,
    hint: el.startHint,
    empty: 'No live suggestions. Press Enter to resolve exactly.',
    getItems: startSuggestions,
    onSelect: (item) => {
      el.start.value = item.title;
      if (item.wiki) state.inputWikiHint = item.wiki;
      el.startHint.textContent = item.wiki ? `${WIKI_CTX[item.wiki].name} article` : inputWikiLabel(state.inputWikiHint);
    },
  });
  endCombo = makeCombo({
    input: el.end,
    menu: el.endMenu,
    hint: el.endHint,
    empty: 'No table yet. Press Enter to resolve this title.',
    getItems: endSuggestions,
    onSelect: (item) => {
      el.end.value = item.title;
      if (item.wiki) state.inputWikiHint = item.wiki;
      el.endHint.textContent = item.request
        ? `not precomputed in ${WIKI_CTX[item.wiki]?.name || state.wikiName} · submit to request a table`
        : item.row
        ? `${WIKI_CTX[item.wiki]?.def.label || WIKI_DEF.label} · ${item.row.od ? `computed on demand · max ${item.row.d} clicks` : `max ${item.row.d} clicks · ${fmt(item.row.l1 ?? item.row.c?.[1] ?? 0)} direct links`}`
        : '';
    },
  });
  layersEndCombo = makeCombo({
    input: el.layersEnd,
    menu: el.layersEndMenu,
    empty: 'No precomputed ending matches.',
    getItems: async (q) => endingItems(q, { live: false, ctx: state.ctx }),
    onSelect: (item) => { el.layersEnd.value = item.title; },
  });
  compareEndCombo = makeCombo({
    input: el.compareEnd,
    menu: el.compareEndMenu,
    empty: 'No precomputed ending matches.',
    getItems: async (q) => endingItems(q, { live: false, ctx: state.ctx }),
    onSelect: (item) => {
      el.compareEnd.value = item.title;
      setView('compare');
      navigate('compare', { end: item.title });
    },
  });
}
/* ------------------------------------------------------------------ chart */
function chartHtml(endRow, counts, max, { compactMode = false, interactive = true } = {}) {
  const values = [];
  for (let d = 0; d <= max; d++) values.push({ d, n: counts[d], label: String(d) });
  values.push({ d: 255, n: counts[255], label: '∞' });
  const maxN = Math.max(1, ...values.map((v) => v.n));
  const bars = values
    .map((v) => {
      const h = v.n === 0 ? 2 : Math.max(4, Math.round((100 * Math.log10(v.n + 1)) / Math.log10(maxN + 1)));
      const cls = v.d === 255 ? 'unreach' : v.d >= 6 ? 'd6' : v.d === 5 ? 'd5' : v.d === 4 ? 'd4' : '';
      const title = `${v.d === 255 ? 'unreachable' : v.d + ' clicks'} · ${fmt(v.n)} articles`;
      if (!interactive) {
        return `<div class="chart-bar ${cls} static" title="${title}">
          <span class="chart-bar-count">${compact(v.n)}</span>
          <span class="chart-bar-fill" style="height:${h}%"></span>
          <span class="chart-bar-label">${v.label}</span>
        </div>`;
      }
      return `<button class="chart-bar ${cls}" type="button" data-layer="${v.d}" title="${title}">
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
      <span class="mono">${interactive ? 'click a bar' : 'layer counts'}</span>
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

function bindChart(root, endTitle, ctx = state.ctx) {
  $$('.chart-bar', root).forEach((btn) => {
    btn.addEventListener('click', () => {
      const layer = btn.dataset.layer;
      if (ctx.id !== WIKI_ID) {
        location.href = wikiViewHref('layers', { end: endTitle, layer }, ctx);
        return;
      }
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

/* ------------------------------------------------------------------ on-demand endings */
const ONDEMAND_REPO = 'micpilar/wikipedia-speedrun-tablebases';
const ONDEMAND_LAST_KEY = 'wtb-ondemand-last';
const ONDEMAND_COOLDOWN_MS = 10000;

function ondemandCooldownRemaining() {
  const last = Number(localStorage.getItem(ONDEMAND_LAST_KEY) || 0);
  return Math.max(0, Math.ceil((ONDEMAND_COOLDOWN_MS - (Date.now() - last)) / 1000));
}

function ondemandRequestId() {
  return `od-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function ondemandIssueUrl(title, requestId, startTitle = '', wiki = 'en') {
  const u = new URL(`https://github.com/${ONDEMAND_REPO}/issues/new`);
  u.searchParams.set('title', `[ending] ${title}`);
  const back = new URLSearchParams({ end: title, scope: wiki });
  if (startTitle) back.set('start', startTitle);
  const site = `${location.origin}${location.pathname}`;
  const returnUrl = `${site}${wiki === 'en' ? '' : `?wiki=${wiki}`}#/probe?${back.toString()}`;
  const ctx = WIKI_CTX[wiki] || WIKI_CTX.en;
  u.searchParams.set(
    'body',
    `Wiki: ${wiki}\nRequest ID: ${requestId}\n\n` +
      `Please compute the distance table for the ${ctx.name} article **${title}**.\n\n` +
      `Requested from ${returnUrl}`
  );
  return u.toString();
}

function ondemandDualReturnUrl(pair, pairWiki = '') {
  const main = displayWikiForScope('both', pairWiki || state.inputWikiHint);
  const other = main === 'en' ? 'pl' : 'en';
  const a = pair[main] || {};
  const b = pair[other] || {};
  const back = new URLSearchParams();
  if (a.start) back.set('start', a.start);
  if (a.end) back.set('end', a.end);
  back.set('pw', main);
  if (b.start && b.start !== a.start) back.set(`start_${other}`, b.start);
  if (b.end && b.end !== a.end) back.set(`end_${other}`, b.end);
  back.set('scope', 'both');
  const site = `${location.origin}${location.pathname}${main === 'pl' ? '?wiki=pl' : ''}`;
  return `${site}#/probe?${back.toString()}`;
}

// A dual-wiki request stays one GitHub issue: each wiki gets its own block
// with its own ending, start and request id, so the English and Polish workers
// can compute their tables independently and close the issue when both finish.
function ondemandCombinedIssueUrl(
  entries,
  { pair = null, pairWiki = '', startTitle = '', requestId = ondemandRequestId() } = {}
) {
  const ordered = ['en', 'pl']
    .map((wiki) => entries.find((e) => e.ctx.id === wiki && e.ctx?.def?.ondemand))
    .filter(Boolean);
  const pairFor = (wiki) => {
    const entry = ordered.find((e) => e.ctx.id === wiki);
    return {
      start: (pair && pair[wiki].start) || startTitle || '',
      end: entry?.title || (pair && pair[wiki].end) || norm(el.end.value),
    };
  };
  const fullPair = { en: pairFor('en'), pl: pairFor('pl') };
  const titles = ordered.map((entry) => fullPair[entry.ctx.id].end).filter(Boolean);
  const uniqueTitles = titles.filter((t, i) => titles.indexOf(t) === i);
  const parts = ordered.map((entry) => {
    const wiki = entry.ctx.id;
    const part = fullPair[wiki];
    return {
      wiki,
      title: part.end,
      start: part.start,
      requestId: `${requestId}-${wiki}`,
    };
  });
  const blocks = parts.map((part) => {
    const lines = [`Wiki: ${part.wiki}`, `Ending: ${part.title}`];
    if (part.start) lines.push(`Start: ${part.start}`);
    lines.push(`Request ID: ${part.requestId}`);
    return lines.join('\n');
  });
  const back = new URL(`https://github.com/${ONDEMAND_REPO}/issues/new`);
  back.searchParams.set('title', `[ending] ${uniqueTitles.join(' / ')}`);
  back.searchParams.set(
    'body',
    `${blocks.join('\n\n')}\n\n` +
      `Please compute the distance tables for these articles in English and Polish Wikipedia.\n\n` +
      `Requested from ${ondemandDualReturnUrl(fullPair, pairWiki)}`
  );
  return back.toString();
}

function bindOndemandRequestButtons(entries, { pair = null, startTitle = '', pairWiki = '' } = {}) {
  const usable = entries.filter((e) => e.ctx?.def?.ondemand);
  $$('[data-request-wiki]', el.result).forEach((btn) => {
    btn.addEventListener('click', () => {
      const wait = ondemandCooldownRemaining();
      if (wait > 0) {
        toast(`Please wait ${wait}s before requesting another table.`, 'error');
        return;
      }
      const entry = entries.find((e) => e.ctx.id === btn.dataset.requestWiki);
      if (!entry) return;
      const title = entry.title || norm(el.end.value);
      const start = pair ? pair[entry.ctx.id].start : startTitle;
      const requestId = ondemandRequestId();
      const issueUrl = ondemandIssueUrl(title, requestId, start, entry.ctx.id);
      // `noopener` makes window.open() return null even when the tab opens, so
      // do not treat a null return as a blocked popup.  The waiting card always
      // offers a direct link to the issue.
      window.open(issueUrl, '_blank', 'noopener');
      localStorage.setItem(ONDEMAND_LAST_KEY, String(Date.now()));
      showOndemandWaiting(
        title,
        requestId,
        issueUrl,
        entry.ctx.id,
        start,
        pair,
        [{ ctx: entry.ctx, title }],
        pairWiki
      );
    });
  });
  $$('[data-request-both]', el.result).forEach((btn) => {
    btn.addEventListener('click', () => {
      const wait = ondemandCooldownRemaining();
      if (wait > 0) {
        toast(`Please wait ${wait}s before requesting another table.`, 'error');
        return;
      }
      if (usable.length < 2) return;
      const requestId = ondemandRequestId();
      const issueUrl = ondemandCombinedIssueUrl(usable, {
        pair,
        pairWiki,
        startTitle,
        requestId,
      });
      window.open(issueUrl, '_blank', 'noopener');
      localStorage.setItem(ONDEMAND_LAST_KEY, String(Date.now()));
      const title = usable.map((e) => e.title || norm(el.end.value)).join(' / ');
      showOndemandWaiting(
        title,
        requestId,
        issueUrl,
        usable[0].ctx.id,
        startTitle,
        pair,
        usable.map((e) => ({ ctx: e.ctx, title: e.title || norm(el.end.value) })),
        pairWiki
      );
    });
  });
}

function showOndemandRequest(rawTitle, { startTitle = '', reroll = null, pending = null, pair = null, pairWiki = '' } = {}) {
  const seq = state.probeSeq;
  el.submit.disabled = false;
  const title = norm(rawTitle);
  if (!title) {
    showError('Ending required', 'Type the article title you want to reach.');
    return;
  }
  const entries = Array.isArray(pending) && pending.length
    ? pending
    : [{ ctx: state.ctx.def.ondemand ? state.ctx : probeContexts()[0], title }];
  const usable = entries.filter((e) => e.ctx?.def?.ondemand);
  if (!usable.length) {
    el.result.innerHTML = `<div class="empty-result slim">
      <div class="empty-graphic"><svg><use href="#i-target"/></svg></div>
      <div><h2>“${esc(title)}” is not in the selected set.</h2>
      <p>This release ships precomputed endings for both English and Polish Wikipedia. Pick one of those endings, or switch the probe filter to include the other wiki.</p></div>
    </div>`;
    return;
  }
  const firstTitle = usable[0].title || title;
  // A semantic pair has a different start and end title in each wiki, so show
  // the pair on every request row instead of one shared pair line.
  const pairTitle = !pair && startTitle && (usable.length === 1 || reroll) ? startTitle : '';
  const pairLine = pairTitle
    ? `<div class="ondemand-pair"><span>${reroll ? 'Random pair' : 'Start'}</span><b>${esc(pairTitle)}</b> → <b>${esc(firstTitle)}</b></div>`
    : '';
  const heading = usable.length > 1
    ? 'These articles have no precomputed table yet.'
    : `“${esc(firstTitle)}” has no table yet.`;
  const bulkAction = usable.length > 1
    ? `<div class="ondemand-bulk">
        <button class="primary-btn" type="button" data-request-both>Request both tables</button>
        <span>One GitHub issue asks the English and Polish workers to build both tables. You can also request a single wiki below.</span>
      </div>`
    : '';
  el.result.innerHTML = `<div class="ondemand-card">
    <div class="ondemand-icon"><svg><use href="#i-target"/></svg></div>
    <div class="ondemand-main">
      <div class="section-label"><span>Not precomputed yet</span><span class="aside">on-demand table</span></div>
      <h2>${heading}</h2>
      <p>The site ships exact tables for thousands of endings in each wiki. You can request this one: a worker runs the same reverse BFS over that wiki's article graph, uploads the table to Hugging Face, and then this page can answer it like any other ending.</p>
      ${pairLine}
      ${bulkAction}
      <div class="ondemand-targets">
        ${usable
          .map((e) => {
            const end = e.title || title;
            const start = pair ? pair[e.ctx.id].start : startTitle;
            return `<div class="ondemand-target">
              <span class="wiki-chip">${e.ctx.def.label}</span>
              <div class="ondemand-target-copy">
                <strong>${esc(e.ctx.name)}</strong>
                <span>${fmt(e.ctx.manifest?.endings || 0)} precomputed endings · ${fmt(e.ctx.manifest?.articles || 0)} articles</span>
                ${start ? `<span class="ondemand-target-pair">${esc(start)} → <b>${esc(end)}</b></span>` : ''}
              </div>
              <button class="primary-btn small" type="button" data-request-wiki="${e.ctx.id}">Request table</button>
            </div>`;
          })
          .join('')}
      </div>
      <div class="ondemand-actions">
        <button class="ghost-btn" id="od-check" type="button">Check again</button>
        ${reroll ? '<button class="ghost-btn" id="od-reroll" type="button">Reroll pair</button>' : ''}
      </div>
      <p class="ondemand-note">Anyone with a GitHub account can request a table. Opens a pre-filled issue; requests are limited to one per 10 seconds per user across both wikis. The local worker usually answers in seconds, and GitHub Actions takes over if it is offline.</p>
    </div>
  </div>`;
  bindOndemandRequestButtons(usable, { pair, startTitle, pairWiki });
  $('#od-check')?.addEventListener('click', async () => {
    showLoading('Checking the on-demand indexes…');
    await Promise.all(usable.map((e) => loadOndemand(e.ctx, true)));
    if (state.routes.view !== 'probe' || seq !== state.probeSeq) return;
    const primaryWiki = displayWikiForScope(state.probeScope, pairWiki || usable[0].ctx.id);
    await runProbe({
      start: pair ? pair[primaryWiki].start : startTitle || el.start.value.trim(),
      end: pair ? pair[primaryWiki].end : firstTitle,
      startByWiki: pair ? { en: pair.en.start, pl: pair.pl.start } : null,
      endByWiki: pair ? { en: pair.en.end, pl: pair.pl.end } : null,
      pairWiki: primaryWiki,
      scope: state.probeScope,
    });
  });
  $('#od-reroll')?.addEventListener('click', () => {
    if (typeof reroll === 'function') reroll();
  });
}

function showOndemandWaiting(
  title,
  requestId,
  issueUrl,
  wiki = 'en',
  startTitle = '',
  pair = null,
  targets = null,
  pairWiki = ''
) {
  const targetList = Array.isArray(targets) && targets.length
    ? targets.map((entry) => ({
        ctx: entry.ctx,
        title: entry.title || title,
      }))
    : [{ ctx: WIKI_CTX[wiki] || WIKI_CTX.en, title }];
  const multiple = targetList.length > 1;
  const ctx = targetList[0].ctx;
  const pollId = ++state.ondemandPoll;
  const seq = state.probeSeq;
  const started = Date.now();
  const label = multiple ? 'EN + PL' : ctx.def.label;
  const pairLines = multiple && pair
    ? targetList
        .map((target) => {
          const part = pair[target.ctx.id];
          return `<div class="ondemand-pair"><span>${esc(target.ctx.def.label)}</span><b>${esc(part.start || startTitle)}</b> → <b>${esc(target.title || part.end)}</b></div>`;
        })
        .join('')
    : startTitle
    ? `<div class="ondemand-pair"><span>Requested pair</span><b>${esc(startTitle)}</b> → <b>${esc(title)}</b></div>`
    : '';
  const heading = multiple
    ? `Building the English and Polish tables for “${esc(title)}”.`
    : `Building the ${esc(ctx.name)} table for “${esc(title)}”.`;
  el.result.innerHTML = `<div class="ondemand-card waiting">
    <div class="ondemand-icon"><div class="spinner"></div></div>
    <div class="ondemand-main">
      <div class="section-label"><span>Waiting for the table worker${multiple ? 's' : ''}</span><span class="aside">${esc(label)} · ${esc(requestId)}</span></div>
      <h2>${heading}</h2>
      <p id="od-status">This usually takes a few seconds. You can leave this page; the table${multiple ? 's will be' : ' will be'} here when you come back.</p>
      ${pairLines}
      <div class="ondemand-actions">
        <button class="primary-btn" id="od-check" type="button">Check again</button>
        <a class="ghost-btn" href="${esc(issueUrl)}" target="_blank" rel="noopener">Open the GitHub issue</a>
      </div>
      <p class="ondemand-note">${multiple
        ? `One GitHub issue asks both workers to compute the English and Polish tables. Each wiki updates its own on-demand index; this page waits for both and keeps the semantic pair intact.`
        : `The local worker answers quickly. If it is offline, GitHub Actions takes over and may take a few minutes to restore its graph cache for ${esc(ctx.def.label)}.`}</p>
    </div>
  </div>`;

  const status = $('#od-status');
  const readyHits = async () => {
    await Promise.all(targetList.map((target) => loadOndemand(target.ctx, true)));
    return targetList.map((target) => ({
      ...target,
      row: findEnding(target.title, target.ctx),
    }));
  };
  let timer = 0;
  const finish = async (hits) => {
    if (state.routes.view !== 'probe' || seq !== state.probeSeq) return;
    clearInterval(timer);
    const displayWiki = displayWikiForScope(
      state.probeScope,
      pairWiki || state.inputWikiHint || ctx.id
    );
    if (pair) {
      setInput(el.start, pair[displayWiki].start);
      setInput(el.end, pair[displayWiki].end);
      // Keep a semantic pair intact: the tables that arrived belong to both
      // wikis, so refresh the dual probe with each wiki's own titles.
      await runProbe({
        start: pair[displayWiki].start,
        end: pair[displayWiki].end,
        startByWiki: { en: pair.en.start, pl: pair.pl.start },
        endByWiki: { en: pair.en.end, pl: pair.pl.end },
        pairWiki: displayWiki,
        scope: state.probeScope,
      });
    } else {
      const found = hits.find((hit) => hit.row);
      if (!found) return;
      const start = startTitle || el.start.value;
      if (startTitle) setInput(el.start, startTitle);
      setInput(el.end, found.row.t);
      await runProbe({ start, end: found.row.t, scope: state.probeScope });
    }
  };
  timer = setInterval(async () => {
    if (pollId !== state.ondemandPoll || seq !== state.probeSeq || state.routes.view !== 'probe') {
      clearInterval(timer);
      return;
    }
    const mins = Math.floor((Date.now() - started) / 60000);
    if (mins >= 30) {
      clearInterval(timer);
      if (status) status.textContent = `No table${multiple ? 's' : ''} after 30 minutes. Open the issue to check the worker${multiple ? 's' : ''}, or press Check again later.`;
      return;
    }
    if (status) {
      const waiting = multiple ? 'the EN and PL workers' : `the ${ctx.def.label} worker`;
      status.textContent = mins < 1
        ? `Waiting for ${waiting} to pick this up…`
        : mins < 5
        ? `Still working (${mins} min). A local worker may be offline; GitHub Actions is the fallback.`
        : `Still waiting after ${mins} min. Check the GitHub issue for the worker status.`;
    }
    let hits;
    try {
      hits = await readyHits();
    } catch {
      return;
    }
    if (
      pollId !== state.ondemandPoll ||
      seq !== state.probeSeq ||
      state.routes.view !== 'probe'
    ) {
      clearInterval(timer);
      return;
    }
    if (hits.every((hit) => hit.row)) await finish(hits);
  }, 10000);

  $('#od-check')?.addEventListener('click', async () => {
    let hits;
    try {
      hits = await readyHits();
    } catch {
      toast('Could not check the on-demand indexes.', 'error');
      return;
    }
    if (
      pollId !== state.ondemandPoll ||
      seq !== state.probeSeq ||
      state.routes.view !== 'probe'
    ) {
      return;
    }
    if (hits.every((hit) => hit.row)) {
      await finish(hits);
    } else {
      toast('Not ready yet. Tables usually appear within seconds; the fallback can take a few minutes.', 'error');
    }
  });
}

function appendProbeStatuses(statuses, pair = null, fallbackStart = '', pairWiki = '') {
  const rows = statuses
    .map((r) => {
      const end = r.title || norm(el.end.value);
      const start = pair ? pair[r.ctx.id].start : fallbackStart;
      const pairText = start ? `${esc(start)} → <strong>${esc(end)}</strong>` : `<strong>${esc(end)}</strong>`;
      if (r.status === 'pending') {
        return `<div class="probe-pending-row">
          <span class="wiki-chip">${r.ctx.def.label}</span>
          <span class="probe-pending-text">${pairText} has no precomputed table in ${esc(r.ctx.name)}.</span>
          <button class="ghost-btn" type="button" data-request-wiki="${r.ctx.id}">Request table</button>
        </div>`;
      }
      if (r.status === 'no-start') {
        return `<div class="probe-pending-row">
          <span class="wiki-chip">${r.ctx.def.label}</span>
          <span class="probe-pending-text">${pairText} has a table, but the start article was not found in ${esc(r.ctx.name)}.</span>
        </div>`;
      }
      if (r.status === 'missing') {
        return `<div class="probe-pending-row">
          <span class="wiki-chip">${r.ctx.def.label}</span>
          <span class="probe-pending-text"><strong>${esc(end)}</strong> is not an article in the ${esc(r.ctx.name)} snapshot.</span>
        </div>`;
      }
      return `<div class="probe-pending-row">
        <span class="wiki-chip">${r.ctx.def.label}</span>
        <span class="probe-pending-text">Could not check ${esc(r.ctx.name)}${r.message ? `: ${esc(r.message)}` : '.'}</span>
      </div>`;
    })
    .join('');
  const box = document.createElement('div');
  box.className = 'probe-pending';
  box.innerHTML = `<span class="probe-pending-label">Also checked</span>${rows}`;
  el.result.appendChild(box);
  const pending = statuses.filter((r) => r.status === 'pending');
  if (pending.length) {
    bindOndemandRequestButtons(pending, { pair, startTitle: fallbackStart, pairWiki });
  }
}

function wikiViewHref(view, params, ctx = state.ctx) {
  const u = new URL(location.href);
  if (ctx.id === 'en') u.searchParams.delete('wiki');
  else u.searchParams.set('wiki', ctx.id);
  // Per-wiki data overrides belong to the current page's wiki; do not carry
  // them onto a link that opens the other wiki.
  if (ctx.id !== WIKI_ID) {
    u.searchParams.delete('data');
    u.searchParams.delete('endings');
    u.searchParams.delete('diffs');
  }
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v !== undefined && v !== null && v !== '') q.set(k, v);
  }
  u.hash = '#/' + view + (q.toString() ? '?' + q.toString() : '');
  return u.toString();
}

function probeShareUrl(res) {
  const pair = state.probePair;
  const wiki = res.ctx.id;
  const params = {
    start: pair ? pair[wiki].start : res.start.title,
    end: pair ? pair[wiki].end : res.end.t,
    seed: res.seed,
    scope: state.probeScope,
  };
  if (pair) {
    params.pw = wiki;
    const other = wiki === 'en' ? 'pl' : 'en';
    params[`start_${other}`] = pair[other].start;
    params[`end_${other}`] = pair[other].end;
  }
  return wikiViewHref('probe', params, res.ctx);
}

function linkRowsHtml(links, d, ctx = state.ctx) {
  if (d === 0 || d === UNREACHABLE) {
    return `<div class="links-empty">${d === 0 ? 'This is the ending; there is nothing left to click.' : 'No reachable out-links to rank.'}</div>`;
  }
  if (!links.length) return '<div class="links-empty">No out-links with a known distance.</div>';
  return links
    .map((l) => {
      const delta = l.delta === -1 ? '−1' : l.delta > 0 ? `+${l.delta}` : '0';
      const dcls = l.delta === -1 ? 'good' : l.delta === 0 ? 'mid' : '';
      return `<div class="link-row" role="button" tabindex="0" data-start="${esc(l.title)}">
        <span class="link-dist ${dcls}">${l.d}</span>
        <span class="link-title">${esc(l.title)}</span>
        <span class="link-delta ${l.delta === -1 ? 'minus' : ''}">${delta}</span>
        <a class="link-open" href="${wikiUrl(l.title, ctx)}" target="_blank" rel="noopener" title="Open on Wikipedia" aria-label="Open ${esc(l.title)} on Wikipedia"><svg><use href="#i-external"/></svg></a>
      </div>`;
    })
    .join('');
}

function resultHtml(res, key = res.ctx.id) {
  const { ctx, start, end, tb, d, path, titles, links } = res;
  const snapshot = ctx.manifest?.snapshot || '';
  const num = d === UNREACHABLE ? '∞' : String(d);
  const cls = distClass(d);
  const sentence =
    d === UNREACHABLE
      ? `${esc(start.title)} cannot reach ${esc(end.t)} in the ${esc(snapshot)} ${esc(ctx.name)} snapshot.`
      : d === 0
      ? `${esc(start.title)} is the ending itself.`
      : d === 1
      ? `${esc(start.title)} links directly to ${esc(end.t)}.`
      : `${esc(start.title)} is exactly ${d} clicks from ${esc(end.t)}.`;
  const canCompare = !end.od && !!(ctx.manifest?.compare_file && ctx.manifest?.previous_snapshot);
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
                  <a class="path-step ${last ? 'target' : ''}" href="${wikiUrl(t, ctx)}" target="_blank" rel="noopener" style="animation-delay:${i * 45}ms">
                    <span class="path-step-index">${String(i).padStart(2, '0')}</span>
                    <span class="path-step-title">${esc(t)}</span>
                    <span class="path-step-meta">${last ? 'ending · 0 clicks' : `${path.length - 1 - i} to go`}</span>
                  </a>`;
              })
              .join('')}
          </div>
        </div>`;
  const linkRows = res.linksPending
    ? `<div class="links-empty links-loading"><div class="spinner"></div> Ranking the next clicks…</div>`
    : linkRowsHtml(links, d, ctx);

  return `<div class="result-card" id="result-card-${esc(key)}" data-result="${esc(key)}">
    <div class="result-wiki-bar">
      <span class="wiki-chip">${esc(ctx.def.label)}</span>
      <span class="result-wiki-name">${esc(ctx.name)}</span>
      <span class="result-wiki-meta">${esc(snapshot)} snapshot</span>
      <a class="result-wiki-link" href="${wikiUrl(end.t, ctx)}" target="_blank" rel="noopener">Open ending on Wikipedia <svg><use href="#i-external"/></svg></a>
    </div>
    <div class="result-hero">
      <div class="distance-display"><span class="distance-num ${cls}">${num}</span><span class="distance-unit">clicks</span></div>
      <div class="result-copy">
        <h2>${esc(start.title)}<span class="to">to</span>${esc(end.t)}</h2>
        <p>${sentence}</p>
        <div class="result-badges">
          <span class="badge good"><svg><use href="#i-check"/></svg> exact BFS distance</span>
          ${end.od ? '<span class="badge warn">computed on demand</span>' : ''}
          <span class="badge">${esc(ctx.def.label)} · snapshot ${esc(snapshot)}</span>
          <span class="badge">${compact(tb.counts.slice(0, 255).reduce((a, b) => a + b, 0))} reachable</span>
          <span class="badge ${tb.counts[255] ? 'warn' : ''}">${fmt(tb.counts[255])} unreachable</span>
          <span class="badge">${bytes(tb.bytes)} table</span>
        </div>
      </div>
      <div class="result-actions">
        <button class="ghost-btn" type="button" data-action="copy-path"><svg><use href="#i-copy"/></svg> Copy path</button>
        <button class="ghost-btn" type="button" data-action="copy-link"><svg><use href="#i-share"/></svg> Share</button>
        ${canCompare ? `<button class="ghost-btn" type="button" data-action="compare"><svg><use href="#i-compare"/></svg> Compare snapshots</button>` : ''}
        <button class="ghost-btn" type="button" data-action="random-start"><svg><use href="#i-random"/></svg> Random start</button>
        <a class="ghost-btn" href="${wikiUrl(end.t, ctx)}" target="_blank" rel="noopener"><svg><use href="#i-external"/></svg> Ending</a>
      </div>
    </div>
    <div data-compare-slot></div>
    ${pathHtml}
    <div class="result-grid">
      ${chartHtml(end, tb.counts, tb.max, { interactive: !end.od })}
      <div class="panel">
        <div class="panel-head">
          <div><h3>Best clicks from ${esc(start.title)}</h3><p>Out-links ranked by their distance to ${esc(end.t)}. <span class="badge good" style="margin-left:4px">−1 is a shortest move</span></p></div>
          <span class="mono" data-links-count>${res.linksPending ? '…' : `${links.length} shown`}</span>
        </div>
        <div class="links-list" data-links-list>${linkRows}</div>
      </div>
    </div>
  </div>`;
}

async function showResultComparison(root, res) {
  const slot = root.querySelector('[data-compare-slot]');
  if (!slot) return;
  if (slot.dataset.state === 'shown') {
    slot.hidden = !slot.hidden;
    return;
  }
  const ctx = res.ctx;
  if (!ctx.manifest?.previous_snapshot || !ctx.manifest?.compare_file) {
    slot.innerHTML = `<div class="compare-inline"><p>No previous snapshot is available for comparison.</p></div>`;
    return;
  }
  slot.dataset.state = 'loading';
  slot.innerHTML = `<div class="compare-inline"><div class="compare-loading"><div class="spinner"></div><span>Loading the ${esc(ctx.manifest.previous_snapshot || 'previous')} distance…</span></div></div>`;
  try {
    const diff = await loadDiff(res.end.i, ctx);
    const c = compareDecode(diff.delta[res.start.idx], res.d);
    const oldText = c.old === null ? 'not in Nov' : c.old === 255 ? '∞' : String(c.old);
    const newText = res.d === UNREACHABLE ? '∞' : String(res.d);
    const deltaText = c.delta === null
      ? compareLabel(c.kind)
      : c.delta === 0
      ? 'no change'
      : `${c.delta < 0 ? '−' : '+'}${Math.abs(c.delta)} click${Math.abs(c.delta) === 1 ? '' : 's'} ${c.delta < 0 ? 'faster' : 'slower'}`;
    const tone = c.kind === 'faster' ? 'good' : c.kind === 'slower' ? 'bad' : c.kind === 'same' ? '' : 'warn';
    const comparable = c.old !== null && c.old !== 255 && res.d !== UNREACHABLE;
    slot.dataset.state = 'shown';
    slot.innerHTML = `<div class="compare-inline">
      <div class="compare-inline-head">
        <span class="section-label">Snapshot comparison</span>
        <span class="badge ${tone}">${esc(deltaText)}</span>
      </div>
      <div class="compare-inline-body">
        <div class="compare-side"><span>${esc(ctx.manifest.previous_snapshot)}</span><strong>${oldText}</strong><small>clicks</small></div>
        <span class="compare-arrow"><svg><use href="#i-arrow"/></svg></span>
        <div class="compare-side"><span>${esc(ctx.manifest.snapshot)}</span><strong>${newText}</strong><small>clicks</small></div>
        <div class="compare-inline-note">${comparable ? 'Matched by Wikipedia page ID.' : 'The article or its distance changed state between snapshots.'} <a href="${wikiViewHref('compare', { end: res.end.t }, ctx)}">See all jumps for this ending →</a></div>
      </div>
    </div>`;
  } catch (e) {
    slot.dataset.state = '';
    slot.innerHTML = `<div class="compare-inline"><p>Could not load the previous comparison: ${esc(e.message || String(e))}</p></div>`;
  }
}

function bindLinkRows(root, res) {
  const { end, ctx } = res;
  root.querySelectorAll('.link-row[data-start]').forEach((row) => {
    const go = async () => {
      const title = row.dataset.start;
      if (!title) return;
      setInput(el.start, title);
      state.inputWikiHint = ctx.id;
      await runProbe({ start: title, end: end.t, seed: Math.floor(Math.random() * 1e9) });
    };
    row.addEventListener('click', (e) => { if (!e.target.closest('a')) go(); });
    row.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } });
  });
}

function bindResult(root, res) {
  const { start, end, d, path, titles, ctx } = res;
  root.querySelectorAll('[data-action]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const action = btn.dataset.action;
      if (action === 'copy-path') {
        const text = d === UNREACHABLE ? `No path from ${start.title} to ${end.t}` : `${titles.join(' → ')} (${d} clicks)`;
        copyText(text);
      } else if (action === 'copy-link') {
        copyText(probeShareUrl(res));
      } else if (action === 'compare') {
        await showResultComparison(root, res);
      } else if (action === 'random-start') {
        const min = Math.max(2, d === UNREACHABLE ? 3 : d);
        const mySeq = state.probeSeq;
        try {
          showLoading(`Picking a random ${ctx.def.label} start…`);
          const s = await randomStartFor(end.i, min, ctx);
          if (state.routes.view !== 'probe' || mySeq !== state.probeSeq) return;
          setInput(el.start, s.title);
          state.inputWikiHint = ctx.id;
          await runProbe({ start: s.title, end: end.t, seed: Math.floor(Math.random() * 1e9) });
        } catch (e) {
          if (state.routes.view !== 'probe' || mySeq !== state.probeSeq) return;
          showError('Could not pick a random start', e.message || String(e));
        }
      }
    });
  });
  bindLinkRows(root, res);
  if (!end.od) bindChart(root, end.t, ctx);
}

async function resolveProbeEnding(ctx, raw) {
  const title = norm(String(raw || '').replace(/#.*$/, ''));
  if (!title) return { status: 'missing', ctx, title: '' };
  let row = findEnding(title, ctx);
  if (!row) {
    await loadOndemand(ctx);
    row = findEnding(title, ctx);
  }
  if (row) return { status: 'ready', ctx, title: row.t, row };
  // Existing articles without a table are requestable.  Look in the local
  // snapshot first and only ask the live API for titles missing from it.
  try {
    const local = await localTitleLookup(title, ctx);
    if (local) {
      const ending = findEnding(local.title, ctx) || findEnding(norm(local.title), ctx);
      if (ending) return { status: 'ready', ctx, title: ending.t, row: ending };
      return { status: 'pending', ctx, title: local.title, pageid: local.pageid };
    }
  } catch {
    // Missing shard or offline: the API check below can still answer.
  }
  try {
    const j = await fetchJSON(wikiApi({ action: 'query', titles: title, redirects: '1', formatversion: '2' }, ctx));
    const page = j.query?.pages?.[0];
    if (page && !page.missing && page.title) {
      const canonical = norm(page.title);
      const ending = findEnding(canonical, ctx);
      if (ending) return { status: 'ready', ctx, title: ending.t, row: ending };
      return { status: 'pending', ctx, title: canonical, pageid: page.pageid };
    }
    return { status: 'missing', ctx, title };
  } catch (e) {
    return { status: 'unknown', ctx, title, message: e.message || String(e) };
  }
}

function semanticallyDifferentPair(pair) {
  return pair.en.start !== pair.pl.start || pair.en.end !== pair.pl.end;
}

async function langlinkLookup(title, sourceWiki, targetWiki) {
  const key = `${sourceWiki}>${targetWiki}:${title.toLowerCase()}`;
  if (state.langlinks.has(key)) return state.langlinks.get(key);
  const promise = (async () => {
    try {
      const j = await fetchJSON(
        wikiApi(
          {
            action: 'query',
            titles: title,
            redirects: '1',
            prop: 'langlinks',
            lllang: targetWiki,
            formatversion: '2',
          },
          WIKI_CTX[sourceWiki]
        )
      );
      const page = j.query?.pages?.[0];
      if (!page || page.missing) return null;
      const link = (page.langlinks || []).find(
        (l) => String(l.lang || '').toLowerCase() === targetWiki
      );
      if (!link?.title) return null;
      return { sourceTitle: norm(page.title || title), targetTitle: norm(link.title) };
    } catch {
      return null;
    }
  })();
  state.langlinks.set(key, promise);
  return await promise;
}

async function titleInSnapshot(title, ctx) {
  if (findEnding(title, ctx)) return true;
  try {
    return !!(await localTitleLookup(title, ctx));
  } catch {
    return false;
  }
}

// Manual searches use Wikipedia's interlanguage links too, so a title such as
// "Anthrax" probes the Polish article "Wąglik" instead of the Polish
// disambiguation page.  The source wiki is inferred from precomputed endings
// when possible, then from the input hint and the active site language.
async function semanticProbePair(startRaw, endRaw, preferredHint = '') {
  const rawStart = norm(startRaw);
  const rawEnd = norm(endRaw);
  if (!rawStart || !rawEnd) return null;
  await Promise.all([loadWiki(WIKI_CTX.en), loadWiki(WIKI_CTX.pl)]);
  const resolveField = async (raw, field) => {
    const order = [];
    const add = (wiki) => {
      if ((wiki === 'en' || wiki === 'pl') && !order.includes(wiki)) order.push(wiki);
    };
    if (field === 'end') {
      const enRow = findEnding(raw, WIKI_CTX.en);
      const plRow = findEnding(raw, WIKI_CTX.pl);
      if (enRow && !plRow) add('en');
      else if (plRow && !enRow) add('pl');
    }
    add(preferredHint);
    add(WIKI_ID);
    add('en');
    add('pl');
    for (const source of order) {
      const target = source === 'en' ? 'pl' : 'en';
      const hit = await langlinkLookup(raw, source, target);
      if (!hit) continue;
      if (!(await titleInSnapshot(hit.targetTitle, WIKI_CTX[target]))) continue;
      return source === 'en'
        ? { en: hit.sourceTitle, pl: hit.targetTitle, source }
        : { en: hit.targetTitle, pl: hit.sourceTitle, source };
    }
    return { en: raw, pl: raw, source: '' };
  };
  const [sPair, ePair] = await Promise.all([
    resolveField(rawStart, 'start'),
    resolveField(rawEnd, 'end'),
  ]);
  const pair = {
    en: { start: sPair.en, end: ePair.en },
    pl: { start: sPair.pl, end: ePair.pl },
  };
  if (!semanticallyDifferentPair(pair)) return null;
  const source =
    sPair.source && ePair.source
      ? sPair.source === ePair.source
        ? sPair.source
        : ''
      : sPair.source || ePair.source;
  const pairWiki =
    source || (preferredHint === 'en' || preferredHint === 'pl' ? preferredHint : WIKI_ID);
  return { pair, pairWiki };
}

async function probeOneWiki(ctx, startRaw, endRaw, seed, seq) {
  try {
    await loadWiki(ctx);
    if (seq !== state.probeSeq) return { status: 'cancelled', ctx };
    const ending = await resolveProbeEnding(ctx, endRaw);
    if (ending.status !== 'ready') return ending;
    if (seq !== state.probeSeq) return { status: 'cancelled', ctx };
    let start;
    try {
      start = await resolveStart(startRaw, ctx);
    } catch (e) {
      return { status: 'no-start', ctx, title: ending.title, message: e.message || String(e) };
    }
    if (seq !== state.probeSeq) return { status: 'cancelled', ctx };
    const tb = await loadTablebase(ending.row.i, ctx);
    if (seq !== state.probeSeq) return { status: 'cancelled', ctx };
    const d = tb.dist[start.idx];
    let path = [], titles = [];
    if (d !== UNREACHABLE) {
      path = await buildPath(start.idx, tb.dist, seed, ctx);
      if (seq !== state.probeSeq) return { status: 'cancelled', ctx };
      titles = await getTitles(path, ctx);
    }
    return {
      status: 'ok',
      ctx,
      res: {
        ctx,
        start,
        end: ending.row,
        tb,
        d,
        path,
        titles,
        links: [],
        seed,
        linksPending: d > 0 && d !== UNREACHABLE,
      },
    };
  } catch (e) {
    return { status: 'error', ctx, message: e.message || String(e) };
  }
}

function orderProbeResults(results, startRaw, endRaw) {
  if (results.length < 2) return results;
  const available = new Set(results.map((r) => r.ctx.id));
  let first = available.has(state.inputWikiHint) ? state.inputWikiHint : '';
  if (!first) {
    const wantedEnd = norm(endRaw);
    const wantedStart = norm(startRaw);
    // The start title is the stronger language cue: an ending such as
    // "Albert Einstein" exists under the same spelling in both wikis.
    const startExact = results.filter((r) => r.res.start.title === wantedStart);
    if (startExact.length === 1) first = startExact[0].ctx.id;
    if (!first) {
      const endExact = results.filter((r) => r.res.end.t === wantedEnd);
      if (endExact.length === 1) first = endExact[0].ctx.id;
    }
  }
  if (!first && available.has(WIKI_ID)) first = WIKI_ID;
  if (!first) first = results[0].ctx.id;
  return results.slice().sort((a, b) => (a.ctx.id === first ? -1 : b.ctx.id === first ? 1 : 0));
}

function probeSummaryHtml(results) {
  return `<div class="probe-summary">
    <span class="probe-summary-label">Outcome by wiki</span>
    <div class="probe-summary-items">
      ${results
        .map(
          (r) => `<button class="probe-summary-item" type="button" data-jump-result="${r.ctx.id}">
            <span class="wiki-chip">${r.ctx.def.label}</span>
            <span class="probe-summary-name">${esc(r.ctx.name)}</span>
            <strong>${r.res.d === UNREACHABLE ? '∞' : r.res.d}</strong>
            <span>click${r.res.d === 1 ? '' : 's'}</span>
          </button>`
        )
        .join('')}
    </div>
  </div>`;
}

function updateProbeHints(results) {
  const active = results.find((r) => r.ctx.id === WIKI_ID) || results[0];
  if (!active) return;
  const s = active.res.start;
  const e = active.res.end;
  el.startHint.textContent = `${active.ctx.def.label} · node ${fmt(s.idx)}${s.pageid ? ' · page ' + s.pageid : ''}`;
  el.endHint.textContent = `${active.ctx.def.label} · ${e.od ? `computed on demand · max ${e.d} clicks` : `max ${e.d} clicks · ${fmt(e.l1 ?? e.c?.[1] ?? 0)} direct links`}`;
}

function renderProbeResults(results, seq) {
  const summary = results.length > 1 ? probeSummaryHtml(results) : '';
  const layout = results.length > 1 ? ' dual' : '';
  el.result.innerHTML = `<div class="probe-results${layout}">${summary}${results.map((r) => resultHtml(r.res, r.ctx.id)).join('')}</div>`;
  results.forEach((entry) => {
    const root = el.result.querySelector(`[data-result="${entry.ctx.id}"]`);
    if (!root) return;
    bindResult(root, entry.res);
    if (!entry.res.linksPending) return;
    const res = entry.res;
    nextLinks(res.start.idx, res.tb.dist, 9, entry.ctx)
      .then((links) => {
        if (state.probeSeq !== seq) return;
        res.links = links;
        res.linksPending = false;
        const list = root.querySelector('[data-links-list]');
        const count = root.querySelector('[data-links-count]');
        if (list) {
          list.innerHTML = linkRowsHtml(links, res.d, entry.ctx);
          bindLinkRows(root, res);
        }
        if (count) count.textContent = `${links.length} shown`;
      })
      .catch((e) => {
        if (state.probeSeq !== seq) return;
        res.linksPending = false;
        const list = root.querySelector('[data-links-list]');
        if (list) list.innerHTML = `<div class="links-empty">Could not rank the next clicks: ${esc(e.message || String(e))}</div>`;
        const count = root.querySelector('[data-links-count]');
        if (count) count.textContent = '—';
      });
  });
}

async function runProbe({
  start,
  end,
  seed = 1,
  updateHash = true,
  scope = state.probeScope,
  reroll = null,
  startByWiki = null,
  endByWiki = null,
  pairWiki = '',
}) {
  const seq = ++state.probeSeq;
  const stale = () => seq !== state.probeSeq || state.routes.view !== 'probe';
  scope = normalizeScope(scope);
  setProbeScope(scope);
  const hasPair = !!(startByWiki || endByWiki);
  let pair = hasPair
    ? {
        en: { start: startByWiki?.en || start, end: endByWiki?.en || end },
        pl: { start: startByWiki?.pl || start, end: endByWiki?.pl || end },
      }
    : null;
  let resolvedPairWiki = pairWiki;
  const preferredHint = state.inputWikiHint;
  endCombo?.close();
  startCombo?.close();
  const ctxs = probeContexts(scope);
  el.submit.disabled = true;
  showLoading(
    ctxs.length > 1
      ? 'Probing English and Polish…'
      : `Probing ${ctxs[0].name}…`
  );
  try {
    if (!pair && scope === 'both') {
      try {
        const semantic = await semanticProbePair(start, end, preferredHint);
        if (semantic) {
          pair = semantic.pair;
          resolvedPairWiki = resolvedPairWiki || semantic.pairWiki;
        }
      } catch {
        // Fall back to the exact titles if the interlanguage lookup fails.
      }
      if (stale()) return;
    }
    state.probePair = pair;
    const displayWiki = displayWikiForScope(scope, pair ? resolvedPairWiki || preferredHint : '');
    state.inputWikiHint = displayWiki;
    if (pair && !hasPair) {
      setInput(el.start, pair[displayWiki].start);
      setInput(el.end, pair[displayWiki].end);
      state.inputWikiHint = displayWiki;
    }
    const startFor = (ctx) => (pair ? pair[ctx.id].start : start);
    const endFor = (ctx) => (pair ? pair[ctx.id].end : end);
    const hashParams = (wiki) => {
      const pairStart = pair ? pair[wiki].start : start;
      const pairEnd = pair ? pair[wiki].end : end;
      const params = { start: pairStart, end: pairEnd, seed };
      if (scope !== 'both') params.scope = scope;
      if (pair) {
        params.pw = wiki;
        const other = wiki === 'en' ? 'pl' : 'en';
        if (pair[other].start !== pairStart) params[`start_${other}`] = pair[other].start;
        if (pair[other].end !== pairEnd) params[`end_${other}`] = pair[other].end;
      }
      return params;
    };
    const probeKey = (wiki) => {
      const pairStart = pair ? pair[wiki].start : start;
      const pairEnd = pair ? pair[wiki].end : end;
      const other = wiki === 'en' ? 'pl' : 'en';
      const otherStart = pair && pair[other].start !== pairStart ? pair[other].start : '';
      const otherEnd = pair && pair[other].end !== pairEnd ? pair[other].end : '';
      const seedKey = seed === 0 ? 0 : seed || 1;
      return `${pairStart}|${pairEnd}|${otherStart}|${otherEnd}|${seedKey}|${scope}`;
    };
    const results = await Promise.all(ctxs.map((ctx) => probeOneWiki(ctx, startFor(ctx), endFor(ctx), seed, seq)));
    if (stale()) return;
    const orderStart = pair ? pair[displayWiki].start : start;
    const orderEnd = pair ? pair[displayWiki].end : end;
    const ok = orderProbeResults(results.filter((r) => r.status === 'ok'), orderStart, orderEnd);
    const pending = results.filter((r) => r.status === 'pending');
    const others = results.filter((r) => !['ok', 'pending'].includes(r.status));
    if (ok.length) {
      state.current = ok.map((r) => r.res);
      renderProbeResults(ok, seq);
      const statuses = results.filter((r) => r.status !== 'ok');
      if (statuses.length) appendProbeStatuses(statuses, pair, orderStart, displayWiki);
      updateProbeHints(ok);
      state.lastProbeKey = probeKey(displayWiki);
      if (updateHash) navigate('probe', hashParams(displayWiki), true);
      window.scrollTo({ top: Math.max(0, el.result.getBoundingClientRect().top + window.scrollY - 90), behavior: 'smooth' });
      return;
    }
    if (pending.length) {
      state.current = null;
      showOndemandRequest(orderEnd, {
        startTitle: orderStart,
        pending,
        reroll,
        pair,
        pairWiki: displayWiki,
      });
      if (others.length) appendProbeStatuses(others, pair, orderStart, displayWiki);
      if (updateHash) navigate('probe', hashParams(displayWiki), true);
      return;
    }
    const noStart = results.filter((r) => r.status === 'no-start');
    if (noStart.length === results.length) {
      showError('Start article not found', noStart.map((r) => `${r.ctx.def.label}: ${r.message}`).join(' · '));
      return;
    }
    const errored = results.filter((r) => ['error', 'unknown'].includes(r.status));
    if (errored.length === results.length) {
      showError('Probe failed', errored.map((r) => `${r.ctx.def.label}: ${r.message || 'unavailable'}`).join(' · '));
      return;
    }
    const names = ctxs.map((c) => c.name).join(' or ');
    showError(
      'No matching ending',
      `“${norm(pair ? pair[displayWiki].end : end)}” is not an article in the selected ${names} snapshot${ctxs.length > 1 ? 's' : ''}. Check the spelling, or search for the title in the opposite wiki.`
    );
    if (results.length > 1) appendProbeStatuses(results, pair, orderStart, displayWiki);
  } finally {
    if (seq === state.probeSeq) el.submit.disabled = false;
  }
}

async function randomStartFor(endIdx, minD = 3, ctx = state.ctx) {
  const tb = await loadTablebase(endIdx, ctx);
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
  const [title] = await getTitles([chosen], ctx);
  return { idx: chosen, title, distance: tb.dist[chosen], wiki: ctx.id };
}

function pickTwoDistinct(list) {
  if (list.length < 2) return [list[0], list[0]];
  const a = Math.floor(Math.random() * list.length);
  let b = Math.floor(Math.random() * (list.length - 1));
  if (b >= a) b++;
  return [list[a], list[b]];
}

// A handful of endings can have no inlinks in a small wiki, so no other
// article can reach them.  They are valid probe targets but must not be the
// destination of a random run, or the challenge would be impossible.
function randomEndingPool(ctx = state.ctx) {
  if (!ctx.randomEndings) {
    const reachable = ctx.endings.filter((e) => Number(e.n || 0) > 1);
    ctx.randomEndings = reachable.length ? reachable : ctx.endings;
  }
  return ctx.randomEndings;
}

async function randomPair(mode) {
  const buttons = $$(`[data-random-pair="${mode}"]`);
  if (!buttons.length || buttons.some((b) => b.disabled)) return;
  buttons.forEach((b) => { b.disabled = true; });
  try {
    if (mode === 'ending-ending') {
      const [a, b] = pickTwoDistinct(randomEndingPool());
      if (!a || !b) throw new Error('The ending list is still loading.');
      setInput(el.start, a.t);
      setInput(el.end, b.t);
      state.inputWikiHint = WIKI_ID;
      navigate('probe', { start: a.t, end: b.t }, true);
      await runProbe({ start: a.t, end: b.t, seed: Math.floor(Math.random() * 1e9) });
      return;
    }

    const uncomputed = mode === 'article-article-uncomputed';
    // The uncomputed mode exists to show both request cards, so run it in both
    // wikis even if the scope control was left on English or Polish.
    const scope = uncomputed ? 'both' : state.probeScope;
    if (uncomputed) setProbeScope('both');
    const ctxs = probeContexts(scope);
    await Promise.all(ctxs.map((ctx) => loadWiki(ctx)));
    const pool = await getSharedPool();
    if (state.routes.view !== 'probe') return;
    if (!pool.length) throw new Error('The semantic EN<->PL pair pool is empty.');
    const pair = pickSharedPair(pool, ctxs, { uncomputed });
    const displayWiki = scope === 'both' ? WIKI_ID : scope;
    const start = pair[displayWiki].start;
    const end = pair[displayWiki].end;
    setInput(el.start, start);
    setInput(el.end, end);
    state.inputWikiHint = displayWiki;
    await runProbe({
      start,
      end,
      startByWiki: { en: pair.en.start, pl: pair.pl.start },
      endByWiki: { en: pair.en.end, pl: pair.pl.end },
      pairWiki: displayWiki,
      seed: Math.floor(Math.random() * 1e9),
      scope,
      reroll: () => randomPair(mode),
    });
  } catch (e) {
    el.submit.disabled = false;
    showError('Could not build a random run', e.message || String(e));
  } finally {
    buttons.forEach((b) => { b.disabled = false; });
  }
}

/* ------------------------------------------------------------------ random view */
function renderRandomStats() {
  const m = state.manifest;
  if (!el.randomHeadStats || !m) return;
  el.randomHeadStats.innerHTML = statCards([
    [fmt(m.reachable), 'reachable articles'],
    [fmt(m.unreachable), 'excluded nodes'],
    [fmt(m.endings), 'endings'],
    [m.snapshot, 'snapshot'],
  ]);
}

function randomArticleHtml(a) {
  return `<div class="random-result">
    <div class="random-result-head">
      <div class="random-orb"><svg><use href="#i-random"/></svg></div>
      <div class="random-copy">
        <div class="eyebrow">Random analyzed article <span class="random-node">node ${fmt(a.idx)}</span></div>
        <h2 class="random-title">${esc(a.title)}</h2>
        <div class="result-badges">
          <span class="badge good"><svg><use href="#i-check"/></svg> analyzed in the snapshot</span>
          <span class="badge">finite distance to all ${fmt(state.manifest.endings)} endings</span>
          <span class="badge">namespace 0</span>
        </div>
      </div>
    </div>
    <div class="random-actions">
      <button class="primary-btn small" type="button" data-random="use"><svg><use href="#i-target"/></svg> Use as start</button>
      <button class="ghost-btn" type="button" data-random="challenge"><svg><use href="#i-arrow"/></svg> Make a challenge</button>
      <button class="ghost-btn" type="button" data-random="again"><svg><use href="#i-random"/></svg> Generate another</button>
      <button class="ghost-btn" type="button" data-random="copy"><svg><use href="#i-copy"/></svg> Copy title</button>
      <a class="ghost-btn" href="${wikiUrl(a.title)}" target="_blank" rel="noopener"><svg><use href="#i-external"/></svg> Open on Wikipedia</a>
    </div>
  </div>`;
}

function randomErrorHtml(message) {
  return `<div class="error-card"><svg><use href="#i-warning"/></svg><div><h3>Could not generate an article</h3><p>${esc(message)}</p><button class="ghost-btn" type="button" data-random="again">Try again</button></div></div>`;
}

async function generateRandomArticle() {
  const seq = ++state.random.seq;
  el.randomStage.innerHTML = `<div class="random-loading"><div class="spinner"></div><p>Picking a random analyzed article…</p></div>`;
  try {
    const article = await pickRandomAnalyzed();
    if (seq !== state.random.seq || state.routes.view !== 'random') return;
    state.random.current = article;
    paintRandomArticle(article);
    navigate('random', { article: article.title }, true);
  } catch (e) {
    if (seq === state.random.seq && state.routes.view === 'random') {
      el.randomStage.innerHTML = randomErrorHtml(e.message || String(e));
    }
  }
}

function paintRandomArticle(article) {
  state.random.current = article;
  el.randomStage.innerHTML = randomArticleHtml(article);
}

async function renderRandomView(articleParam = null) {
  const seq = ++state.random.seq;
  renderRandomStats();
  if (articleParam) {
    if (state.random.current && state.random.current.title === articleParam) {
      paintRandomArticle(state.random.current);
      return;
    }
    try {
      const un = await getUnreachable();
      const row = await localTitleLookup(articleParam);
      if (
        seq !== state.random.seq ||
        state.routes.view !== 'random' ||
        articleParam !== state.routes.params.get('article')
      ) return;
      if (!row) throw new Error(`“${articleParam}” is not in the ${state.manifest?.snapshot || 'current'} snapshot.`);
      if (un.set.has(row.idx)) throw new Error(`“${row.title}” has no path to the precomputed endings.`);
      paintRandomArticle({ idx: row.idx, title: row.title });
    } catch (e) {
      if (
        seq !== state.random.seq ||
        state.routes.view !== 'random' ||
        articleParam !== state.routes.params.get('article')
      ) return;
      el.randomStage.innerHTML = randomErrorHtml(e.message || String(e));
    }
    return;
  }
  if (state.random.current) {
    paintRandomArticle(state.random.current);
    return;
  }
  await generateRandomArticle();
}

async function randomAction(action) {
  const a = state.random.current;
  if (action === 'again') {
    await generateRandomArticle();
    return;
  }
  if (!a) return;
  if (action === 'copy') {
    await copyText(a.title);
  } else if (action === 'use') {
    setInput(el.start, a.title);
    el.startHint.textContent = `analyzed article · node ${fmt(a.idx)}`;
    navigate('probe', { start: a.title });
    setTimeout(() => el.end.focus(), 120);
    toast('Pick an ending for this article');
  } else if (action === 'challenge') {
    const pool = randomEndingPool();
    const end = pool[Math.floor(Math.random() * pool.length)];
    if (!end) return;
    setInput(el.start, a.title);
    setInput(el.end, end.t);
    navigate('probe', { start: a.title, end: end.t, seed: Math.floor(Math.random() * 1e9) });
  }
}

/* ------------------------------------------------------------------ compare view */
function signedMean(v) {
  return `${v > 0 ? '+' : ''}${v.toFixed(3)}`;
}

function renderCompareHead(data) {
  if (!el.compareHeadStats) return;
  el.compareHeadStats.hidden = !data;
  if (!data) {
    if (el.compareLede) {
      el.compareLede.textContent = 'This view compares distance tables from two dumps. The current snapshot is published; the comparison will fill in after the next dump is processed.';
    }
    return;
  }
  el.compareHeadStats.innerHTML = statCards([
    [fmt(data.old_articles), 'articles in ' + data.old_snapshot],
    [fmt(data.new_articles), 'articles in ' + data.new_snapshot],
    [compact(data.totals.c), 'changed distances'],
    [fmt(data.endings), 'endings compared'],
  ]);
  if (el.compareLede) {
    el.compareLede.innerHTML = `Every ending was recomputed from the <strong>${esc(data.new_snapshot)}</strong> dump and matched to <strong>${esc(data.old_snapshot)}</strong> by Wikipedia page ID. Pick an ending to see how many articles got closer, how many got farther, and the biggest individual jumps.`;
  }
}

function compareOverviewHtml(data) {
  const rows = data.rows
    .slice()
    .sort((a, b) => Math.abs(b.md) - Math.abs(a.md) || (b.f + b.s) - (a.f + a.s))
    .slice(0, 10);
  const list = rows
    .map((r) => `<button class="compare-row" type="button" data-compare-end="${esc(r.t)}">
      <span class="compare-row-title">${esc(r.t)}<small>${fmt(r.cr)} common reachable article${r.cr === 1 ? '' : 's'}</small></span>
      <span class="compare-row-means"><b>${r.mo.toFixed(3)}</b><svg><use href="#i-arrow"/></svg><b>${r.mn.toFixed(3)}</b></span>
      <span class="delta-chip ${r.md < 0 ? 'good' : r.md > 0 ? 'bad' : ''}">${signedMean(r.md)}</span>
      <span class="compare-row-counts">${compact(r.f)} faster · ${compact(r.s)} slower</span>
    </button>`)
    .join('');
  return `<div class="panel compare-panel">
    <div class="panel-head">
      <div><h3>Endings that moved the most</h3><p>Mean distance over articles that are reachable in both snapshots. Negative means the December dump is closer.</p></div>
      <span class="badge">${esc(data.old_snapshot)} → ${esc(data.new_snapshot)}</span>
    </div>
    <div class="compare-list">${list}</div>
    <div class="compare-footnote">
      <span><b>${fmt(data.added)}</b> articles added</span>
      <span><b>${fmt(data.removed)}</b> removed</span>
      <span><b>${compact(data.totals.f)}</b> article distances became shorter</span>
      <span><b>${compact(data.totals.s)}</b> became longer</span>
      <span>Pick any ending above, or search for one.</span>
    </div>
  </div>`;
}

function compareHistHtml(row) {
  const hist = row.dh || {};
  const entries = Object.entries(hist)
    .map(([k, v]) => [Number(k), v])
    .filter(([k, v]) => v > 0)
    .sort((a, b) => a[0] - b[0]);
  if (!entries.length) {
    return `<div class="links-empty">${row.c ? 'Every change is larger than 10 clicks.' : 'Distances are identical in both snapshots for this ending.'}</div>`;
  }
  const max = Math.max(...entries.map(([, v]) => v));
  return `<div class="jump-hist">${entries
    .map(([d, n]) => {
      const w = Math.max(2, Math.round((100 * Math.log10(n + 1)) / Math.log10(max + 1)));
      return `<div class="hist-row">
        <span class="hist-key ${d < 0 ? 'good' : d > 0 ? 'bad' : ''}">${d > 0 ? '+' : ''}${d}</span>
        <span class="hist-track"><i class="${d < 0 ? 'good' : d > 0 ? 'bad' : ''}" style="width:${w}%"></i></span>
        <span class="hist-count">${compact(n)}</span>
      </div>`;
    })
    .join('')}</div>
    <p class="compare-note-small">Negative means fewer clicks in ${esc(state.compare.new_snapshot)}. Bars use a log scale.</p>`;
}

function compareEndingHtml(row) {
  const oldSnap = state.compare.old_snapshot;
  const newSnap = state.compare.new_snapshot;
  const delta = row.md;
  const tone = delta < 0 ? 'good' : delta > 0 ? 'bad' : '';
  const oldReach = row.or;
  const newReach = row.nr;
  return `<div class="compare-ending">
    <div class="panel compare-hero">
      <div class="compare-hero-main">
        <div class="eyebrow">Ending comparison</div>
        <h2>${esc(row.t)}</h2>
        <div class="result-badges">
          <span class="badge">${fmt(row.cr)} common reachable</span>
          <span class="badge ${row.a ? 'warn' : ''}">${fmt(row.a)} new article${row.a === 1 ? '' : 's'}</span>
          <span class="badge ${row.bu ? 'warn' : ''}">${fmt(row.bu)} became unreachable</span>
          <span class="badge ${row.br ? 'good' : ''}">${fmt(row.br)} became reachable</span>
        </div>
      </div>
      <div class="compare-means">
        <div class="compare-mean"><span>${esc(oldSnap)}</span><strong>${row.mo.toFixed(3)}</strong><small>mean clicks</small></div>
        <span class="compare-arrow"><svg><use href="#i-arrow"/></svg></span>
        <div class="compare-mean"><span>${esc(newSnap)}</span><strong>${row.mn.toFixed(3)}</strong><small>mean clicks</small></div>
        <span class="badge ${tone}">${signedMean(delta)} mean</span>
      </div>
    </div>
    <div class="compare-stat-grid">
      <div><strong class="good">${compact(row.f)}</strong><span>articles got closer</span></div>
      <div><strong class="bad">${compact(row.s)}</strong><span>articles got farther</span></div>
      <div><strong>${compact(row.u)}</strong><span>unchanged</span></div>
      <div><strong>${fmt(oldReach)}</strong><span>reachable in ${esc(oldSnap)}</span></div>
      <div><strong>${fmt(newReach)}</strong><span>reachable in ${esc(newSnap)}</span></div>
    </div>
    <div class="compare-grid">
      <div class="panel">
        <div class="panel-head"><div><h3>Distance changes</h3><p>How many articles moved by each number of clicks.</p></div></div>
        ${compareHistHtml(row)}
      </div>
      <div class="panel">
        <div class="panel-head"><div><h3>Biggest article jumps</h3><p>Ranked by absolute distance change between the two dumps.</p></div><span class="badge" id="compare-jump-status">scanning…</span></div>
        <div id="compare-jumps" class="compare-jumps"><div class="random-loading small"><div class="spinner"></div><p>Scanning ${fmt(row.nr)} articles…</p></div></div>
      </div>
    </div>
    <div class="compare-actions">
      <a class="ghost-btn" href="#/probe?end=${encodeURIComponent(row.t)}"><svg><use href="#i-target"/></svg> Probe this ending</a>
      <button class="ghost-btn" type="button" data-compare-overview><svg><use href="#i-arrow"/></svg> All endings</button>
    </div>
  </div>`;
}

function pushTop(list, item, limit = 6) {
  list.push(item);
  list.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  if (list.length > limit) list.pop();
}

async function scanCompare(row) {
  if (state.compareScan.has(row.i)) {
    const v = state.compareScan.get(row.i);
    state.compareScan.delete(row.i);
    state.compareScan.set(row.i, v);
    return v;
  }
  const [tb, diff] = await Promise.all([loadTablebase(row.i), loadDiff(row.i)]);
  const faster = [], slower = [], added = [], reached = [], lost = [];
  for (let i = 0; i < diff.delta.length; i++) {
    const byte = diff.delta[i];
    if (byte === 0) continue;
    const c = compareDecode(byte, tb.dist[i]);
    const item = { i, old: c.old, new: tb.dist[i], delta: c.delta, kind: c.kind };
    if (c.kind === 'faster') pushTop(faster, item);
    else if (c.kind === 'slower') pushTop(slower, item);
    else if (c.kind === 'new' && added.length < 6) added.push(item);
    else if (c.kind === 'became-reachable' && reached.length < 6) reached.push(item);
    else if (c.kind === 'became-unreachable' && lost.length < 6) lost.push(item);
  }
  const ids = [...faster, ...slower, ...added, ...reached, ...lost].map((x) => x.i);
  const titles = ids.length ? await getTitles(ids) : [];
  let k = 0;
  for (const list of [faster, slower, added, reached, lost]) {
    for (const item of list) item.title = titles[k++];
  }
  const result = { faster, slower, added, reached, lost };
  lru(state.compareScan, row.i, result, 3);
  return result;
}

function jumpRowsHtml(items, row, tone) {
  return items
    .map((x) => {
      const oldText = x.old === null ? '—' : x.old === 255 ? '∞' : String(x.old);
      const newText = x.new === 255 ? '∞' : String(x.new);
      const label = x.delta === null ? compareLabel(x.kind) : `${x.delta < 0 ? '−' : '+'}${Math.abs(x.delta)}`;
      return `<button class="jump-row" type="button" data-probe-start="${esc(x.title)}" data-probe-end="${esc(row.t)}">
        <span class="jump-title">${esc(x.title)}</span>
        <span class="jump-values"><b>${oldText}</b><svg><use href="#i-arrow"/></svg><b>${newText}</b></span>
        <span class="badge ${tone}">${label}</span>
      </button>`;
    })
    .join('');
}

async function renderCompareJumps(row) {
  const slot = $('#compare-jumps');
  if (!slot) return;
  const status = $('#compare-jump-status');
  const seq = state.compareSeq;
  try {
    const scan = await scanCompare(row);
    if (
      seq !== state.compareSeq ||
      state.routes.view !== 'compare' ||
      state.routes.params.get('end') !== row.t
    ) return;
    const blocks = [
      scan.faster.length ? `<div class="jump-group"><div class="section-label"><h4>Got closer</h4><span class="aside">${compact(row.f)} article${row.f === 1 ? '' : 's'}</span></div>${jumpRowsHtml(scan.faster, row, 'good')}</div>` : '',
      scan.slower.length ? `<div class="jump-group"><div class="section-label"><h4>Got farther</h4><span class="aside">${compact(row.s)} article${row.s === 1 ? '' : 's'}</span></div>${jumpRowsHtml(scan.slower, row, 'bad')}</div>` : '',
      scan.added.length ? `<div class="jump-group"><div class="section-label"><h4>New since ${esc(state.compare.old_snapshot)}</h4><span class="aside">${fmt(row.a)} article${row.a === 1 ? '' : 's'}</span></div>${jumpRowsHtml(scan.added, row, 'warn')}</div>` : '',
      scan.reached.length ? `<div class="jump-group"><div class="section-label"><h4>Newly reachable</h4><span class="aside">${fmt(row.br)} article${row.br === 1 ? '' : 's'}</span></div>${jumpRowsHtml(scan.reached, row, 'good')}</div>` : '',
      scan.lost.length ? `<div class="jump-group"><div class="section-label"><h4>Became unreachable</h4><span class="aside">${fmt(row.bu)} article${row.bu === 1 ? '' : 's'}</span></div>${jumpRowsHtml(scan.lost, row, 'bad')}</div>` : '',
    ].filter(Boolean);
    slot.innerHTML = blocks.join('') || '<div class="links-empty">No distance changes for this ending.</div>';
    if (status) status.textContent = 'exact diff';
    $$('.jump-row[data-probe-start]', slot).forEach((btn) => {
      btn.addEventListener('click', async () => {
        setView('probe');
        setInput(el.start, btn.dataset.probeStart);
        setInput(el.end, btn.dataset.probeEnd);
        await runProbe({ start: btn.dataset.probeStart, end: btn.dataset.probeEnd });
      });
    });
  } catch (e) {
    if (seq !== state.compareSeq || state.routes.view !== 'compare') return;
    if (status) status.textContent = 'unavailable';
    if (slot) slot.innerHTML = `<div class="links-empty">Could not load the comparison table: ${esc(e.message || String(e))}</div>`;
  }
}

async function renderCompareView(endParam = null) {
  const seq = ++state.compareSeq;
  const data = await getCompareData();
  if (seq !== state.compareSeq || state.routes.view !== 'compare') return;
  renderCompareHead(data);
  el.compareForm.hidden = !data;
  if (!data) {
    el.compareContent.innerHTML = `<div class="empty-result slim">
      <div class="empty-graphic"><svg><use href="#i-compare"/></svg></div>
      <div><h2>No comparison data yet.</h2><p>${state.manifest.previous_snapshot ? `The ${esc(state.manifest.previous_snapshot)} → ${esc(state.manifest.snapshot)} diff has not been published.` : 'The next dump has not been processed yet. Once it is, this view will show per-ending distance changes.'}</p></div>
    </div>`;
    return;
  }
  if (!endParam) {
    el.compareContent.innerHTML = compareOverviewHtml(data);
    bindCompareRows();
    return;
  }
  const e = findEnding(endParam);
  const row = e ? state.compareMap.get(e.i) : null;
  if (!row) {
    el.compareContent.innerHTML = `<div class="error-card"><svg><use href="#i-warning"/></svg><div><h3>Ending not found in the comparison</h3><p>“${esc(endParam)}” is not one of the compared endings.</p><button class="ghost-btn" type="button" data-compare-overview>Back to all endings</button></div></div>`;
    bindCompareRows();
    return;
  }
  el.compareEnd.value = row.t;
  el.compareContent.innerHTML = compareEndingHtml(row);
  bindCompareRows();
  await renderCompareJumps(row);
}

function bindCompareRows() {
  $$('[data-compare-end]', el.compareContent).forEach((btn) => {
    btn.addEventListener('click', () => {
      setView('compare');
      navigate('compare', { end: btn.dataset.compareEnd });
    });
  });
  $$('[data-compare-overview]', el.compareContent).forEach((btn) => {
    btn.addEventListener('click', () => navigate('compare', {}));
  });
}

/* ------------------------------------------------------------------ endings view */
function filteredEndings() {
  const q = state.endingsView.q.trim().toLowerCase();
  let rows = state.endings;
  if (q) rows = rows.filter((r) => (r.tl || r.t.toLowerCase()).includes(q));
  const sort = state.endingsView.sort;
  rows = rows.slice();
  const deltaOf = (e) => state.compareMap.get(e.i)?.md ?? 0;
  const byTitle = (a, b) => collator.compare(a.t, b.t);
  if (sort === 'max-desc') rows.sort((a, b) => b.d - a.d || byTitle(a, b));
  else if (sort === 'layer1-desc') rows.sort((a, b) => b.l1 - a.l1 || byTitle(a, b));
  else if (sort === 'mean-desc') rows.sort((a, b) => b.m - a.m || byTitle(a, b));
  else if (sort === 'size-desc') rows.sort((a, b) => b.b - a.b || byTitle(a, b));
  else if (sort === 'delta-asc') rows.sort((a, b) => deltaOf(a) - deltaOf(b) || byTitle(a, b));
  else if (sort === 'delta-desc') rows.sort((a, b) => deltaOf(b) - deltaOf(a) || byTitle(a, b));
  else rows.sort(byTitle);
  return rows;
}

function renderEndings() {
  const rows = filteredEndings();
  const totalPages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  if (state.endingsView.page >= totalPages) state.endingsView.page = totalPages - 1;
  const page = state.endingsView.page;
  const slice = rows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  el.endingsCount.textContent = `${fmt(rows.length)} ending${rows.length === 1 ? '' : 's'}`;
  const hasCompare = !!state.compare && !state.compare.missing;
  el.endingsTable.closest('table')?.classList.toggle('no-compare', !hasCompare);
  $$('[data-compare-option]', el.endingsSort).forEach((o) => {
    o.hidden = !hasCompare;
    o.disabled = !hasCompare;
  });
  if (!hasCompare && (state.endingsView.sort === 'delta-asc' || state.endingsView.sort === 'delta-desc')) {
    state.endingsView.sort = 'title';
    el.endingsSort.value = 'title';
  }
  el.endingsTable.innerHTML = slice
    .map((e, i) => {
      const cmp = state.compareMap.get(e.i);
      const md = cmp ? cmp.md : null;
      const deltaCell = !hasCompare ? '<span class="muted">—</span>' : cmp
        ? `<button class="delta-chip ${md < 0 ? 'good' : md > 0 ? 'bad' : ''}" type="button" data-cmp="${e.i}" title="Mean distance ${md < 0 ? 'decreased' : md > 0 ? 'increased' : 'unchanged'} vs the previous dump">${signedMean(md)}</button>`
        : '<span class="delta-chip warn">new</span>';
      return `<tr data-idx="${e.i}" tabindex="0">
      <td class="num">${fmt(page * PAGE_SIZE + i + 1)}</td>
      <td><span class="end-title">${esc(e.t)}<small>node ${e.i} · page ${e.p}</small></span></td>
      <td class="num"><span class="dist-badge ${distClass(e.d)}">${e.d}</span></td>
      <td class="num">${fmt(e.l1)}</td>
      <td class="num">${e.m.toFixed(2)}</td>
      <td class="num delta-col">${deltaCell}</td>
      <td class="num">${bytes(e.b)}</td>
      <td class="row-action"><button class="row-probe" type="button" data-idx="${e.i}">Probe →</button></td>
    </tr>`;
    })
    .join('');
  $$('tr[data-idx]', el.endingsTable).forEach((tr) => {
    tr.addEventListener('click', () => probeEndingByIndex(Number(tr.dataset.idx)));
    tr.addEventListener('keydown', (e) => { if (e.key === 'Enter') probeEndingByIndex(Number(tr.dataset.idx)); });
  });
  $$('.row-probe', el.endingsTable).forEach((btn) => {
    btn.addEventListener('click', (e) => { e.stopPropagation(); probeEndingByIndex(Number(btn.dataset.idx)); });
  });
  $$('.delta-chip[data-cmp]', el.endingsTable).forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const row = state.endings.find((r) => r.i === Number(btn.dataset.cmp));
      if (row) { setView('compare'); navigate('compare', { end: row.t }); }
    });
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
  navigate('probe', { end: e.t }, true);
  setInput(el.end, e.t);
  el.start.value = '';
  const seq = state.probeSeq;
  try {
    showLoading(`Choosing a random start for ${e.t}…`);
    const s = await randomStartFor(e.i, 3);
    if (state.routes.view !== 'probe' || seq !== state.probeSeq) return;
    setInput(el.start, s.title);
    await runProbe({ start: s.title, end: e.t, seed: Math.floor(Math.random() * 1e9) });
  } catch (err) {
    if (state.routes.view !== 'probe' || seq !== state.probeSeq) return;
    showError('Could not probe that ending', err.message || String(err));
  }
}

/* ------------------------------------------------------------------ layers view */
async function renderLayersView(endTitle, layer, page = 0) {
  const seq = ++state.layers.seq;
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
    if (seq !== state.layers.seq || state.routes.view !== 'layers') return;
    if (layer !== 255 && (!Number.isInteger(layer) || layer < 0 || layer > tb.max)) layer = tb.max;
    state.layers.layer = layer;
    const ids = await getLayerIds(e.i, layer);
    if (seq !== state.layers.seq || state.routes.view !== 'layers') return;
    const totalPages = Math.max(1, Math.ceil(ids.length / PAGE_SIZE));
    if (page >= totalPages) page = totalPages - 1;
    state.layers.page = page;
    state.layers.ids = ids;
    const slice = Array.from(ids.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE));
    const titles = await getTitles(slice);
    if (seq !== state.layers.seq || state.routes.view !== 'layers') return;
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
    if (seq !== state.layers.seq || state.routes.view !== 'layers') return;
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
    `<span><b>${compact(Number(m.graph_meta?.edges || 0))}</b> links</span>`,
    `<span><b>${bytes(total)}</b> of tables</span>`,
    `<span><b>${m.mean_distance.toFixed(2)}</b> mean clicks</span>`,
  ].join('');
  el.endingsHeadStats.innerHTML = statCards([
    [fmt(m.endings), 'endings'],
    [m.mean_distance.toFixed(2), 'mean clicks'],
    [compact(Math.max(...state.endings.map((e) => e.l1))), 'largest layer 1'],
    [bytes(m.endings_bytes), 'total data'],
  ]);
  el.aboutHeadStats.innerHTML = statCards([
    [fmt(m.articles), 'articles'],
    [compact(Number(m.graph_meta?.edges || 0)), 'directed links'],
    [fmt(m.endings), 'endings'],
    [m.mean_distance.toFixed(2), 'mean clicks'],
  ]);
  renderRandomStats();
  $$('[data-footer-articles]').forEach((n) => { n.textContent = fmt(m.articles); });
  $$('[data-footer-endings]').forEach((n) => { n.textContent = fmt(m.endings); });
  $$('[data-mean-distance]').forEach((n) => { n.textContent = m.mean_distance.toFixed(2); });
  $$('[data-reachable]').forEach((n) => { n.textContent = fmt(m.reachable); });
  $$('[data-unreachable]').forEach((n) => { n.textContent = fmt(m.unreachable); });
  const noInlink = state.endings.filter((e) => Number(e.n || 0) <= 1);
  const noInlinkNote = $('#no-inlink-note');
  if (noInlinkNote) {
    noInlinkNote.hidden = !noInlink.length;
    noInlinkNote.textContent = noInlink.length
      ? ` ${fmt(noInlink.length)} ending${noInlink.length === 1 ? ' has' : 's have'} no inlinks, so only the ending itself can reach ${noInlink.length === 1 ? 'it' : 'them'}. Random runs skip ${noInlink.length === 1 ? 'it' : 'them'} as destinations.`
      : '';
  }
  $$('[data-endings]').forEach((n) => { n.textContent = fmt(m.endings); });
  const maxDistance = Math.max(...state.endings.map((e) => e.d));
  $$('[data-max-distance]').forEach((n) => { n.textContent = maxDistance; });
  if (el.endingsSearch) el.endingsSearch.placeholder = `Search ${fmt(m.endings)} endings…`;
  el.endHint.textContent = 'Precomputed endings in both wikis · type any article to request it';
  el.startHint.textContent = 'Any English or Polish Wikipedia article';
  if (el.end) el.end.placeholder = WIKI_DEF.ondemand ? 'Search or request an ending' : 'Search an ending';
  el.aboutStats.innerHTML = [
    [fmt(m.articles), 'article nodes'],
    [compact(Number(m.graph_meta?.edges || 0)), 'unique links'],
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

/* ------------------------------------------------------------------ languages */
async function fetchManifestFor(id) {
  const base = trimSlash(dataOverride && id === WIKI_ID ? dataOverride : wikiBase(id));
  return fetchJSON(`${base}/manifest.json?t=${Date.now()}`);
}

function conceptUrl(plManifest) {
  const file = plManifest.concepts_file || 'concepts.json.gz';
  if (LOCAL) return new URL(`../pl/site_data/${file}`, location.href).href;
  return `${trimSlash(plManifest.data_base)}/${file}`;
}

async function loadLanguages() {
  if (state.languages) {
    if (!state.languages.concepts && !state.languages.conceptsLoading) {
      state.languages.conceptsLoading = (async () => {
        try {
          const raw = await fetchBytes(conceptUrl(state.languages.pl));
          state.languages.concepts = JSON.parse(new TextDecoder().decode(await gunzip(raw)));
        } catch {
          // Leave null; a later visit retries the optional concepts file.
        } finally {
          state.languages.conceptsLoading = null;
        }
      })();
    }
    if (state.languages.conceptsLoading) await state.languages.conceptsLoading;
    return state.languages;
  }
  const [en, pl] = await Promise.all([fetchManifestFor('en'), fetchManifestFor('pl')]);
  let concepts = null;
  try {
    const raw = await fetchBytes(conceptUrl(pl));
    concepts = JSON.parse(new TextDecoder().decode(await gunzip(raw)));
  } catch {
    concepts = null;
  }
  state.languages = { en, pl, concepts, conceptsLoading: null, q: '', sort: 'en', page: 0 };
  return state.languages;
}

const langEdges = (m) => Number(m?.graph_meta?.edges || 0);
const langMax = (m) => Math.max(...Object.keys(m?.max_distance_histogram || { 0: 1 }).map(Number));
const sgn = (v, digits = 2) => `${v > 0 ? '+' : ''}${v.toFixed(digits)}`;

function languageRows(L) {
  const q = L.q.trim().toLowerCase();
  let rows = L.concepts?.rows || [];
  if (q) rows = rows.filter((r) => r[0].toLowerCase().includes(q) || r[1].toLowerCase().includes(q));
  rows = rows.slice();
  const d = (r) => r[3] - r[2];
  if (L.sort === 'pl') rows.sort((a, b) => a[1].localeCompare(b[1], 'pl'));
  else if (L.sort === 'delta-asc') rows.sort((a, b) => d(a) - d(b) || a[0].localeCompare(b[0], 'en'));
  else if (L.sort === 'delta-desc') rows.sort((a, b) => d(b) - d(a) || a[0].localeCompare(b[0], 'en'));
  else if (L.sort === 'en-mean') rows.sort((a, b) => b[2] - a[2] || a[0].localeCompare(b[0], 'en'));
  else if (L.sort === 'pl-mean') rows.sort((a, b) => b[3] - a[3] || a[0].localeCompare(b[0], 'en'));
  else rows.sort((a, b) => a[0].localeCompare(b[0], 'en'));
  return rows;
}

function renderLanguageTable() {
  const L = state.languages;
  if (!L || !el.languagesTable) return;
  const rows = languageRows(L);
  const totalPages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  if (L.page >= totalPages) L.page = totalPages - 1;
  const page = L.page;
  const slice = rows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  el.languagesCount.textContent = `${fmt(rows.length)} matched concept${rows.length === 1 ? '' : 's'}`;
  el.languagesTable.innerHTML = slice.map((r) => {
    const [en, pl, em, pm] = r;
    const d = pm - em;
    const cls = d < -0.005 ? 'good' : d > 0.005 ? 'bad' : '';
    return `<tr>
      <td><span class="end-title">${esc(en)}<small>English</small></span></td>
      <td class="num">${em.toFixed(2)}</td>
      <td><span class="end-title">${esc(pl)}<small>Polish</small></span></td>
      <td class="num">${pm.toFixed(2)}</td>
      <td class="num"><span class="delta-chip ${cls}">${sgn(d)}</span></td>
      <td class="row-action"><a class="row-probe" href="?wiki=en#/probe?end=${encodeURIComponent(en)}">EN →</a> <a class="row-probe" href="?wiki=pl#/probe?end=${encodeURIComponent(pl)}">PL →</a></td>
    </tr>`;
  }).join('') || '<tr><td colspan="6" class="muted">No concepts match that filter.</td></tr>';
  el.languagesPager.innerHTML = totalPages <= 1 ? '' : `
    <button class="ghost-btn" type="button" data-lang-page="${page - 1}" ${page === 0 ? 'disabled' : ''}>← Prev</button>
    <span class="mono">${page + 1} / ${totalPages}</span>
    <button class="ghost-btn" type="button" data-lang-page="${page + 1}" ${page >= totalPages - 1 ? 'disabled' : ''}>Next →</button>`;
  $$('[data-lang-page]', el.languagesPager).forEach((b) => b.addEventListener('click', () => {
    L.page = Math.max(0, Math.min(totalPages - 1, Number(b.dataset.langPage)));
    renderLanguageTable();
  }));
}

async function renderLanguages() {
  if (!el.languagesHeadStats) return;
  el.languagesHeadStats.innerHTML = statCards([['…', 'loading both wikis']]);
  try {
    const L = await loadLanguages();
    if (state.routes.view !== 'languages') return;
    const { en, pl, concepts } = L;
    const rows = concepts?.rows || [];
    const delta = concepts?.delta_mean ?? (pl.mean_distance - en.mean_distance);
    el.languagesHeadStats.innerHTML = statCards([
      [fmt(en.articles), 'English articles'],
      [fmt(pl.articles), 'Polish articles'],
      [fmt(rows.length), 'matched concepts'],
      [sgn(delta), 'PL − EN mean clicks'],
    ]);

    const signedBytes = (d) => (d === 0 ? '0' : (d > 0 ? '+' : '−') + bytes(Math.abs(d)));
    const metricRows = [
      ['Articles', fmt(en.articles), fmt(pl.articles), fmt(pl.articles - en.articles)],
      ['Directed links', compact(langEdges(en)), compact(langEdges(pl)), compact(langEdges(pl) - langEdges(en))],
      ['Precomputed endings', fmt(en.endings), fmt(pl.endings), fmt(pl.endings - en.endings)],
      ['Mean distance', en.mean_distance.toFixed(3), pl.mean_distance.toFixed(3), sgn(pl.mean_distance - en.mean_distance, 3)],
      ['Maximum distance', String(langMax(en)), String(langMax(pl)), String(langMax(pl) - langMax(en))],
      ['Compressed tables', bytes(en.endings_bytes), bytes(pl.endings_bytes), signedBytes(pl.endings_bytes - en.endings_bytes)],
      ['Reachable articles', fmt(en.reachable), fmt(pl.reachable), fmt(pl.reachable - en.reachable)],
      ['Unreachable articles', fmt(en.unreachable), fmt(pl.unreachable), fmt(pl.unreachable - en.unreachable)],
    ];
    const metricTable = `<div class="table-scroll"><table class="data-table language-metrics">
      <thead><tr><th>Metric</th><th class="num">English</th><th class="num">Polish</th><th class="num">PL − EN</th></tr></thead>
      <tbody>${metricRows.map(([k, a, b, d]) => `<tr><td>${k}</td><td class="num">${a}</td><td class="num">${b}</td><td class="num">${d}</td></tr>`).join('')}</tbody>
    </table></div>`;

    let closer = '';
    if (rows.length) {
      let plCloser = 0, enCloser = 0, same = 0, sumEn = 0, sumPl = 0;
      for (const r of rows) {
        const d = r[3] - r[2];
        if (d < -0.005) plCloser++;
        else if (d > 0.005) enCloser++;
        else same++;
        sumEn += r[2]; sumPl += r[3];
      }
      closer = `<p class="language-lede">Across <strong>${fmt(rows.length)}</strong> matched vital concepts, Polish has the shorter mean distance for <strong>${fmt(plCloser)}</strong>, English for <strong>${fmt(enCloser)}</strong>, and <strong>${fmt(same)}</strong> are within 0.005 clicks. The average mean distance is <strong>${(sumEn / rows.length).toFixed(3)}</strong> clicks in English and <strong>${(sumPl / rows.length).toFixed(3)}</strong> in Polish.</p>`;
    } else {
      closer = '<p class="language-lede">The Polish concept comparison is not published yet.</p>';
    }
    el.languagesSummary.innerHTML = `<div class="card-kicker"><svg><use href="#i-compare"/></svg> Same method, two graphs</div>
      <h2>English and Polish, side by side</h2>${closer}${metricTable}`;

    if (!concepts) {
      el.languagesTable.innerHTML = '<tr><td colspan="6" class="muted">No concept file found.</td></tr>';
      el.languagesPager.innerHTML = '';
      el.languagesCount.textContent = '';
      return;
    }
    if (el.languagesSearch) el.languagesSearch.value = L.q;
    if (el.languagesSort) el.languagesSort.value = L.sort;
    renderLanguageTable();
  } catch (e) {
    el.languagesHeadStats.innerHTML = '';
    el.languagesSummary.innerHTML = `<div class="error-card"><svg><use href="#i-warning"/></svg><div><h3>Could not load both wikis</h3><p>${esc(e.message || String(e))}</p></div></div>`;
  }
}

function renderExamples() {
  el.examples.innerHTML = `<span class="examples-label">Random run</span>
    <button class="example-chip random-pair" type="button" data-random-pair="ending-ending">
      <svg><use href="#i-random"/></svg><b>Ending → ending</b><span class="chip-sub">both precomputed</span>
    </button>
    <button class="example-chip random-pair" type="button" data-random-pair="article-article">
      <svg><use href="#i-random"/></svg><b>Article → article</b><span class="chip-sub">semantic EN ↔ PL pair · on demand ok</span>
    </button>
    <button class="example-chip random-pair" type="button" data-random-pair="article-article-uncomputed">
      <svg><use href="#i-random"/></svg><b>Article → article</b><span class="chip-sub">no table in EN or PL · request both</span>
    </button>`;
}

/* ------------------------------------------------------------------ routing / init */
async function onRoute() {
  const { view, params } = parseHash();
  state.routes = { view, params };
  // A route change cancels any in-flight probe so its result cannot rewrite
  // the URL or the result card of the newly visible view.
  state.probeSeq++;
  el.submit.disabled = false;
  if (state.lastView && state.lastView !== view) window.scrollTo({ top: 0, behavior: 'auto' });
  state.lastView = view;
  setView(view);
  if (view === 'probe') {
    const s = params.get('start');
    const e = params.get('end');
    const scope = normalizeScope(params.get('scope') || state.probeScope);
    setProbeScope(scope);
    const pairWiki = displayWikiForScope(scope, params.get('pw') || '');
    const other = pairWiki === 'en' ? 'pl' : 'en';
    const otherStart = params.get(`start_${other}`);
    const otherEnd = params.get(`end_${other}`);
    const hasPair = !!(otherStart || otherEnd);
    const startByWiki = {};
    const endByWiki = {};
    if (s) startByWiki[pairWiki] = s;
    if (e) endByWiki[pairWiki] = e;
    if (otherStart) startByWiki[other] = otherStart;
    if (otherEnd) endByWiki[other] = otherEnd;
    if (e) setInput(el.end, e);
    if (s) setInput(el.start, s);
    if (s && e) {
      const key = `${s}|${e}|${otherStart || ''}|${otherEnd || ''}|${params.get('seed') || 1}|${scope}`;
      state.inputWikiHint = pairWiki;
      if (state.lastProbeKey !== key) {
        await runProbe({
          start: s,
          end: e,
          seed: Number(params.get('seed') || 1),
          updateHash: false,
          scope,
          startByWiki: hasPair ? startByWiki : null,
          endByWiki: hasPair ? endByWiki : null,
          pairWiki,
        });
      }
    } else {
      state.lastProbeKey = '';
      if (!el.result.querySelector('#empty-result')) {
        el.result.innerHTML = `<div class="empty-result" id="empty-result">
          <div class="empty-graphic"><svg><use href="#i-grid"/></svg></div>
          <div>
            <h2>Pick a start and an ending.</h2>
            <p>Enter both titles above to probe a path.</p>
          </div>
        </div>`;
      }
    }
  } else if (view === 'endings') {
    renderEndings();
    if (!state.compare && WIKI_ID === 'en') {
      getCompareData().then((data) => {
        if (data && state.routes.view === 'endings') renderEndings();
      });
    }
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
  } else if (view === 'random') {
    await renderRandomView(params.get('article'));
  } else if (view === 'compare') {
    if (WIKI_ID === 'pl') {
      el.compareForm.hidden = true;
      el.compareHeadStats.innerHTML = '';
      el.compareContent.innerHTML = `<div class="empty-result slim"><div class="empty-graphic"><svg><use href="#i-compare"/></svg></div><div><h2>Snapshot comparison is English-only.</h2><p>Polish has one published snapshot so far. Use <a href="?wiki=pl#/languages">Languages</a> to compare Polish and English stats and distances.</p></div></div>`;
    } else {
      await renderCompareView(params.get('end'));
    }
  } else if (view === 'languages') {
    await renderLanguages();
  } else if (view === 'about') {
    // Stats are already rendered.
  }
}

function setupMotion() {
  // The hero orbits are decorative and run forever.  Pause them when the tab is
  // hidden or the window loses focus so they do not keep the compositor busy in
  // the background; resume from the current angle when the window is active.
  const root = document.documentElement;
  let focused = document.hasFocus();
  const update = () => {
    root.dataset.motion = document.hidden || !focused ? 'paused' : 'running';
  };
  document.addEventListener('visibilitychange', update);
  window.addEventListener('focus', () => { focused = true; update(); });
  window.addEventListener('blur', () => { focused = false; update(); });
  update();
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
  let endingsSearchTimer = 0;
  let languagesSearchTimer = 0;
  document.addEventListener('click', (e) => {
    const jump = e.target.closest('[data-jump-result]');
    if (jump) {
      document.getElementById(`result-card-${jump.dataset.jumpResult}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    const btn = e.target.closest('[data-random-pair]');
    if (btn && !btn.disabled) randomPair(btn.dataset.randomPair);
  });
  $$('[data-probe-scope]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const next = normalizeScope(btn.dataset.probeScope);
      if (next === state.probeScope) return;
      const prevWiki = displayWikiForScope(state.probeScope, state.inputWikiHint);
      const saved = state.probePair;
      const keepPair = saved &&
        saved[prevWiki].start === el.start.value.trim() &&
        saved[prevWiki].end === el.end.value.trim();
      setProbeScope(next, { updateHash: true });
      if (keepPair) {
        const nextWiki = displayWikiForScope(next, state.inputWikiHint);
        setInput(el.start, saved[nextWiki].start);
        setInput(el.end, saved[nextWiki].end);
        state.inputWikiHint = nextWiki;
        state.lastProbeKey = '';
        await runProbe({
          start: saved[nextWiki].start,
          end: saved[nextWiki].end,
          startByWiki: { en: saved.en.start, pl: saved.pl.start },
          endByWiki: { en: saved.en.end, pl: saved.pl.end },
          pairWiki: nextWiki,
          scope: next,
        });
      } else if (el.start.value.trim() && el.end.value.trim()) {
        state.lastProbeKey = '';
        await runProbe({ start: el.start.value.trim(), end: el.end.value.trim(), scope: next });
      }
    });
  });
  el.languagesSearch?.addEventListener('input', () => {
    if (!state.languages) return;
    state.languages.q = el.languagesSearch.value;
    state.languages.page = 0;
    clearTimeout(languagesSearchTimer);
    languagesSearchTimer = setTimeout(renderLanguageTable, 90);
  });
  el.languagesSort?.addEventListener('change', () => {
    if (!state.languages) return;
    state.languages.sort = el.languagesSort.value;
    state.languages.page = 0;
    renderLanguageTable();
  });
  el.form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const start = el.start.value.trim();
    const end = el.end.value.trim();
    if (!end) { toast('Pick an ending first', 'error'); el.end.focus(); return; }
    if (!start) { toast('Pick a start article first', 'error'); el.start.focus(); return; }
    startCombo?.close();
    endCombo?.close();
    state.probePair = null;
    await runProbe({ start, end });
  });
  el.swap.addEventListener('click', () => {
    state.probePair = null;
    const a = el.start.value;
    el.start.value = el.end.value;
    el.end.value = a;
    el.startHint.textContent = 'Any English or Polish Wikipedia article';
    el.endHint.textContent = 'Precomputed endings in both wikis · type any article to request it';
  });
  el.endingsSearch.addEventListener('input', () => {
    state.endingsView.q = el.endingsSearch.value;
    state.endingsView.page = 0;
    clearTimeout(endingsSearchTimer);
    endingsSearchTimer = setTimeout(renderEndings, 90);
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
  el.randomStage.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-random]');
    if (!btn) return;
    await randomAction(btn.dataset.random);
  });
  el.compareForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const row = findEnding(el.compareEnd.value);
    if (!row) { toast('Pick one of the precomputed endings', 'error'); return; }
    compareEndCombo?.close();
    setView('compare');
    navigate('compare', { end: row.t });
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

function switchWiki(id) {
  if (id === WIKI_ID) return;
  const u = new URL(location.href);
  if (id === 'en') u.searchParams.delete('wiki');
  else u.searchParams.set('wiki', id);
  u.searchParams.delete('data');
  u.searchParams.delete('endings');
  u.searchParams.delete('diffs');
  u.hash = location.hash || '#/probe';
  location.href = u.toString();
}

function setupWikiChrome() {
  $$('.wiki-btn').forEach((b) => {
    const active = b.dataset.wiki === WIKI_ID;
    b.classList.toggle('active', active);
    b.setAttribute('aria-pressed', String(active));
    b.addEventListener('click', () => switchWiki(b.dataset.wiki));
  });
  if (WIKI_ID === 'pl') {
    $$('.main-nav a[data-view="compare"], .footer-links a[href="#/compare"]').forEach((a) => { a.hidden = true; });
  }
  $$('[data-ondemand-note]').forEach((n) => { n.hidden = !WIKI_DEF.ondemand; });
  if (!WIKI_DEF.ondemand && el.end) el.end.placeholder = 'Search an ending';
  if (WIKI_DEF.ondemand && el.end) el.end.placeholder = 'Search or request an ending';
}

function fileProtocolError() {
  el.result.innerHTML = `<div class="error-card"><svg><use href="#i-warning"/></svg><div><h3>Open this through a web server</h3><p>Browsers block data fetches from <code>file://</code>. Run <code>python3 -m http.server</code> in the repository root and open <code>http://localhost:8000/web/</code>, or use the hosted site.</p></div></div>`;
}

async function init() {
  setupTheme();
  setupMotion();
  setupWikiChrome();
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
  // Render the shell as soon as the core index is here.  The on-demand index
  // and the cross-snapshot diff are optional for the first screen, so they
  // must not hold it up on a phone connection.
  renderStaticStats();
  renderExamples();
  setupCombos();
  window.__wsReady = true;
  // A shared link may point at an ending that only exists on demand.  Wait
  // for that small index in that case; otherwise warm it in the background.
  const route = parseHash();
  const endParam = route.view === 'probe' ? route.params.get('end') : null;
  if (endParam && !findEnding(endParam)) await loadOndemand();
  else loadOndemand();
  await onRoute();
}

init();
