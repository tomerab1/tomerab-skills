// Display + decoding for captured socket frames. Pure formatting — the connector
// writes raw frames; the CLI renders them through here.
import { tfmt, pad, shortUrl } from './util.mjs';

// Direction glyphs, shared with the connector's compact sockets.log writer.
export const DIRSYM = { up: '↑', down: '↓', open: '○', adopt: '⊙', close: '✕', error: '!' };

/** ANSI palette, or a no-op proxy when not a TTY / NO_COLOR is set. */
export function colors(on) {
  return on
    ? { up: '\x1b[32m', down: '\x1b[36m', open: '\x1b[33m', adopt: '\x1b[33m', close: '\x1b[33m', error: '\x1b[31m', dim: '\x1b[2m', tag: '\x1b[1m', reset: '\x1b[0m' }
    : new Proxy({}, { get: () => '' });
}

const tryJson = (s) => { if (s == null || s === '') return undefined; try { return JSON.parse(s); } catch { return undefined; } };

// Best-effort decode of an engine.io / socket.io frame. Never throws.
// engine.io: leading digit = packet type (2 ping, 3 pong, 4 message, 0 open, 1 close).
// socket.io (inside a `4` message): next digit = packet type (2 EVENT, 3 ACK, 0 CONNECT…),
// optional `/namespace,`, optional numeric ack id, then a JSON array payload.
export function decodeFrame(data) {
  if (typeof data !== 'string' || !data.length) return null;
  const EIO = { '0': 'OPEN', '1': 'CLOSE', '2': 'PING', '3': 'PONG', '5': 'UPGRADE', '6': 'NOOP' };
  const c = data[0];
  if (c === '2') return { proto: 'PING' };
  if (c === '3') return { proto: 'PONG' };
  if (c === '0') return { proto: 'OPEN', payload: tryJson(data.slice(1)) };
  if (c === '1') return { proto: 'CLOSE' };
  if (c === '5' || c === '6') return { proto: EIO[c] };
  if (c !== '4') return null;                      // not engine.io framed (e.g. a plain app frame)
  let rest = data.slice(1);
  const SIO = { '0': 'CONNECT', '1': 'DISCONNECT', '2': 'EVENT', '3': 'ACK', '4': 'CONNECT_ERROR', '5': 'BINARY_EVENT', '6': 'BINARY_ACK' };
  const sc = rest[0];
  if (!(sc in SIO)) return { proto: 'MSG', payload: tryJson(rest) };
  rest = rest.slice(1);
  let ns;
  if (rest[0] === '/') { const ci = rest.indexOf(','); if (ci !== -1) { ns = rest.slice(0, ci); rest = rest.slice(ci + 1); } }
  const am = /^\d+/.exec(rest); let ack;
  if (am) { ack = am[0]; rest = rest.slice(ack.length); }
  const payload = tryJson(rest);
  let name;
  if ((sc === '2' || sc === '5') && Array.isArray(payload) && payload.length) name = String(payload[0]);
  return { proto: SIO[sc], ns, ack, name, payload };
}

function renderPayload(v, pretty) {
  if (v === undefined) return '';
  if (typeof v === 'string') return v;
  const compact = JSON.stringify(v);
  if (!pretty) return compact.length > 240 ? compact.slice(0, 240) + '…' : compact;  // one-line query
  if (compact.length <= 100) return compact;                                         // small: stay inline even when pretty
  return '\n' + JSON.stringify(v, null, 2).split('\n').map(l => '    ' + l).join('\n'); // big: expand indented
}

/** Render one frame record to a display line. Opts: {pretty, raw, C} (C = colors()). */
export function formatFrame(r, { pretty = false, raw = false, C = colors(false) } = {}) {
  const col = C[r.dir] || '';
  const head = `${C.dim}${tfmt(r.t)}${C.reset} ${col}${DIRSYM[r.dir] || r.dir}${C.reset} ${pad(r.id != null ? '#' + r.id : '#?', 4)} ${r.url ? C.dim + shortUrl(r.url) + C.reset + '  ' : ''}`;
  if (raw) return head + (r.data == null ? '' : String(r.data)).split('\n')[0];
  if (r.kind === 'binary' || r.kind === 'blob') return head + C.dim + (r.data || '') + C.reset;
  const dec = decodeFrame(r.data);
  if (dec) {
    const tag = C.tag + dec.proto + C.reset
      + (dec.name ? ' ' + C.tag + JSON.stringify(dec.name) + C.reset : '')
      + (dec.ns ? C.dim + ' ' + dec.ns + C.reset : '')
      + (dec.ack != null ? C.dim + ' ack#' + dec.ack + C.reset : '');
    let pl = dec.payload;
    if ((dec.proto === 'EVENT' || dec.proto === 'BINARY_EVENT') && Array.isArray(pl)) pl = pl.slice(1);
    if (pl === undefined || (Array.isArray(pl) && pl.length === 0)) return head + tag;
    return head + tag + '  ' + renderPayload(pl, pretty);
  }
  const j = tryJson(r.data);
  if (j !== undefined && typeof j === 'object') return head + renderPayload(j, pretty);
  return head + (r.data == null ? '' : String(r.data));
}

/** Metro dev-server plumbing (HMR `/hot`, the :8081 dev sockets) — noise, not app traffic. */
export const isDevSocket = (url) => !!url && (/\/hot(\b|\?)/.test(url) || /:8081(\/|\?|$)/.test(url));

/** Filter frame rows by since/dir/grep flags (shared by query + watch). Metro's HMR/dev
 *  sockets are hidden unless --all, so you see only the app's own traffic. */
export function sockFilter(rows, flags, sinceTs) {
  if (!flags.all) rows = rows.filter(r => !isDevSocket(r.url));
  const since = sinceTs(flags.since); if (since) rows = rows.filter(r => r.t >= since);
  if (flags.dir) { const d = { up: 'up', out: 'up', down: 'down', in: 'down' }[flags.dir] || flags.dir; rows = rows.filter(r => r.dir === d); }
  if (flags.grep) { const re = new RegExp(flags.grep, 'i'); rows = rows.filter(r => re.test(r.data || '') || re.test(r.url || '')); }
  return rows;
}
