/* Fetch and decompress a .wtd distance table off the main thread.
 *
 * The table payload is a zstd-compressed uint8 distance array for all ~7.3M
 * articles.  Decompressing it on the main thread freezes the page for about a
 * second on a phone, so the worker does the fetch and the decode and transfers
 * the finished buffer back.
 */
'use strict';

importScripts('vendor/fzstd.js');

const NONE = 0xffffffff;
const UNREACHABLE = 255;
const WTD_HEADER_SIZE = 1080;

function parse(buf, expectedIdx, articles) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  if (magic !== 'WTD1') throw new Error('Bad table header');
  const version = dv.getUint32(4, true);
  const n = dv.getUint32(8, true);
  const target = dv.getUint32(12, true);
  const pageid = dv.getUint32(16, true);
  const flags = dv.getUint8(21);
  const usize = Number(dv.getBigUint64(24, true));
  const csize = Number(dv.getBigUint64(32, true));
  const counts = new Array(256);
  for (let i = 0; i < 256; i++) counts[i] = dv.getUint32(40 + i * 4, true);
  if (version !== 1) throw new Error('Unsupported table version');
  if (target !== expectedIdx) throw new Error('Table target does not match the requested ending');
  if (n !== articles) throw new Error('Table was built for a different graph');
  const payload = buf.subarray(WTD_HEADER_SIZE, WTD_HEADER_SIZE + csize);
  if (payload.length !== csize) throw new Error('Truncated table payload');
  const dist = flags & 1 ? self.fzstd.decompress(payload) : payload;
  if (dist.length !== n) throw new Error('Bad distance array length');
  let max = 0;
  for (let d = 254; d >= 0; d--) if (counts[d]) { max = d; break; }
  let sum = 0, reach = 0;
  for (let d = 0; d <= max; d++) { sum += d * counts[d]; reach += counts[d]; }
  return { dist, counts, max, pageid, bytes: csize, usize, mean: reach ? sum / reach : 0 };
}

self.onmessage = async (e) => {
  const { id, url, expectedIdx, articles } = e.data;
  try {
    const res = await fetch(url, { mode: 'cors' });
    if (!res.ok) {
      const err = new Error(res.status === 404 ? 'not-found' : `HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    const table = parse(buf, expectedIdx, articles);
    self.postMessage({ id, ok: true, ...table }, [table.dist.buffer]);
  } catch (err) {
    self.postMessage({ id, ok: false, error: err.message || String(err), status: err.status || 0 });
  }
};
