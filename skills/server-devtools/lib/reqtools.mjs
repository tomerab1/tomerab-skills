// Pure helpers behind `errors`, `req replay`, and `heap diff`. No I/O.
import { sinceTs } from './util.mjs';

/** Deduped error groups from the console + net streams, most frequent first. */
export function errorsSummary(consoleRows, netRows, flags = {}) {
  const since = sinceTs(flags.since);
  const groups = new Map(); // key -> group
  const add = (key, kind, title, t, at) => {
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { kind, title, at, count: 0, firstTs: t, lastTs: t }));
    g.count++;
    if (t < g.firstTs) g.firstTs = t;
    if (t > g.lastTs) g.lastTs = t;
  };
  for (const r of consoleRows) {
    if (since && r.t < since) continue;
    const isErr = r.level === 'error' || r.src === 'exception';
    if (!isErr) continue;
    const title = (r.text || '').split('\n')[0].slice(0, 200);
    const kind = r.src === 'exception' ? 'exception' : 'console.error';
    add(kind + '|' + title + '|' + (r.at || ''), kind, title, r.t, r.at);
  }
  for (const r of netRows) {
    if (since && r.t < since) continue;
    const path = (() => { try { return new URL(r.url).pathname; } catch { return r.url || '?'; } })();
    if (r.failed) add('net-failed|' + r.method + path + (r.errorText || ''), 'net-failed', `${r.method} ${path} — ${r.errorText || 'failed'}`, r.t);
    else if (r.status >= 500) add('5xx|' + r.method + path + r.status, 'http-5xx', `${r.method} ${path} → ${r.status}`, r.t);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count);
}

const VOLATILE_HEADERS = new Set(['host', 'content-length', 'connection', 'accept-encoding', 'if-none-match', 'if-modified-since']);
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** Rebuild a captured inbound request as a curl command. */
export function curlFromRecord(rec) {
  const parts = ['curl', '-X', rec.method || 'GET', shq(rec.url)];
  for (const [k, v] of Object.entries(rec.reqHeaders || {})) {
    if (VOLATILE_HEADERS.has(k.toLowerCase())) continue;
    parts.push('-H', shq(`${k}: ${v}`));
  }
  if (rec.reqBody !== undefined && rec.reqBody !== null) {
    const body = typeof rec.reqBody === 'string' ? rec.reqBody : JSON.stringify(rec.reqBody);
    parts.push('--data', shq(body));
  }
  return parts.join(' ');
}

/** Aggregate a V8 .heapsnapshot by constructor: name -> { count, bytes }. */
function aggregate(snapJson) {
  const snap = typeof snapJson === 'string' ? JSON.parse(snapJson) : snapJson;
  const fields = snap.snapshot.meta.node_fields;
  const types = snap.snapshot.meta.node_types[0];
  const stride = fields.length;
  const iType = fields.indexOf('type'), iName = fields.indexOf('name'), iSize = fields.indexOf('self_size');
  const objType = types.indexOf('object');
  const out = new Map();
  const { nodes, strings } = snap;
  for (let o = 0; o < nodes.length; o += stride) {
    if (nodes[o + iType] !== objType) continue;
    const name = strings[nodes[o + iName]];
    let e = out.get(name);
    if (!e) out.set(name, (e = { count: 0, bytes: 0 }));
    e.count++;
    e.bytes += nodes[o + iSize];
  }
  return out;
}

/** Diff two heap snapshots by constructor, biggest |Δbytes| first; unchanged omitted. */
export function heapDiff(aJson, bJson) {
  const a = aggregate(aJson), b = aggregate(bJson);
  const names = new Set([...a.keys(), ...b.keys()]);
  const rows = [];
  for (const name of names) {
    const av = a.get(name) || { count: 0, bytes: 0 };
    const bv = b.get(name) || { count: 0, bytes: 0 };
    const dCount = bv.count - av.count, dBytes = bv.bytes - av.bytes;
    if (!dCount && !dBytes) continue;
    rows.push({ name, dCount, dBytes, aCount: av.count, bCount: bv.count });
  }
  return rows.sort((x, y) => Math.abs(y.dBytes) - Math.abs(x.dBytes));
}
