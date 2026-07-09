// Stream filters + one-line formatters for the CLI. Pure — no I/O.
// Agent-first output: one record per line, ids anchor follow-up commands
// (#r12 → req replay r12, #q4 → db explain q4), filters compose everywhere.
import { tfmt, pad, shortUrl, humanSize, sinceTs, statusMatch } from './util.mjs';

const grepRe = (g) => new RegExp(g, 'i');

export function filterConsole(rows, flags = {}) {
  const since = sinceTs(flags.since);
  if (since) rows = rows.filter((r) => r.t >= since);
  if (flags.source) rows = rows.filter((r) => r.src === flags.source);
  if (flags.level) {
    const map = { error: ['error'], warn: ['warning', 'warn'], warning: ['warning', 'warn'], info: ['info', 'log'] };
    const allow = map[flags.level] || [flags.level];
    rows = rows.filter((r) => allow.includes(r.level) || (flags.level === 'error' && r.src === 'exception'));
  }
  if (flags.grep) { const re = grepRe(flags.grep); rows = rows.filter((r) => re.test(r.text || '')); }
  if (flags.tail) rows = rows.slice(-(+flags.tail));
  return rows;
}

export function filterNet(rows, flags = {}) {
  const since = sinceTs(flags.since);
  if (since) rows = rows.filter((r) => r.t >= since);
  if (flags.dir) { const d = { in: 'in', out: 'out' }[flags.dir] || flags.dir; rows = rows.filter((r) => r.dir === d); }
  if (flags.host) rows = rows.filter((r) => (r.url || '').includes(flags.host));
  if (flags.method) rows = rows.filter((r) => (r.method || '').toUpperCase() === String(flags.method).toUpperCase());
  if (flags.failed) rows = rows.filter((r) => r.failed || r.status >= 400);
  if (flags.status) rows = rows.filter((r) => statusMatch(flags.status, r.status));
  if (flags.grep) { const re = grepRe(flags.grep); rows = rows.filter((r) => re.test(r.url || '') || re.test(r.route || '')); }
  if (flags.tail) rows = rows.slice(-(+flags.tail));
  return rows;
}

export function filterDb(rows, flags = {}) {
  const since = sinceTs(flags.since);
  if (since) rows = rows.filter((r) => r.t >= since);
  if (flags.collection) rows = rows.filter((r) => (r.coll || '').includes(flags.collection));
  if (flags.method) rows = rows.filter((r) => r.method === flags.method);
  if (flags.slow) rows = rows.filter((r) => r.ms != null && r.ms >= +flags.slow);
  if (flags.grep) { const re = grepRe(flags.grep); rows = rows.filter((r) => re.test(JSON.stringify(r.args) || '') || re.test(r.coll || '')); }
  if (flags.tail) rows = rows.slice(-(+flags.tail));
  return rows;
}

const clip = (s, n = 300) => { s = typeof s === 'string' ? s : JSON.stringify(s); return s && s.length > n ? s.slice(0, n) + '…' : s || ''; };

export function fmtConsoleLine(r, C) {
  const lvl = r.src === 'stdout' || r.src === 'stderr' ? r.src : r.level || 'log';
  const color = /err/.test(lvl) ? C.error : /warn/.test(lvl) ? C.open : '';
  return `${C.dim}${tfmt(r.t)}${C.reset} ${color}${pad(lvl, 7)}${C.reset} ${(r.text || '').split('\n')[0].slice(0, 400)}${r.at ? `  ${C.dim}(${r.at})${C.reset}` : ''}`;
}

export function fmtNetLine(r, C) {
  const dir = r.dir === 'in' ? '←' : '→';
  const code = r.failed ? 'ERR' : r.status ?? '---';
  const color = r.failed || r.status >= 500 ? C.error : r.status >= 400 ? C.open : '';
  return `${C.dim}${tfmt(r.t)}${C.reset} ${dir} ${C.tag}#${r.id ?? '?'}${C.reset} ${pad(r.method, 6)} ${color}${pad(code, 4)}${C.reset} ${pad(r.ms != null ? r.ms + 'ms' : '-', 7)} ${shortUrl(r.url)}${r.route ? `  ${C.dim}[${r.route}]${C.reset}` : ''}${r.errorText ? `  ${C.error}!${r.errorText}${C.reset}` : ''}`;
}

export function fmtDbLine(r, C) {
  const slowMark = r.ms >= 100 ? C.error : r.ms >= 30 ? C.open : '';
  return `${C.dim}${tfmt(r.t)}${C.reset} ${C.tag}#${r.id ?? '?'}${C.reset} ${pad(r.coll, 16)} ${pad(r.method, 14)} ${slowMark}${pad(r.ms != null ? r.ms + 'ms' : '-', 7)}${C.reset} ${clip(r.args, 200)}${r.error ? `  ${C.error}!${r.error}${C.reset}` : ''}`;
}

export function fmtSockLine(r, C) {
  const sym = { in: '↓', out: '↑', open: '○', close: '✕' }[r.dir] || r.dir;
  const col = { in: C.down, out: C.up, open: C.open, close: C.close }[r.dir] || '';
  const what = r.dir === 'open' ? 'connected' : r.dir === 'close' ? `disconnected${r.reason ? ' (' + r.reason + ')' : ''}` : `${C.tag}${JSON.stringify(r.event)}${C.reset} ${clip(r.args, 200)}`;
  return `${C.dim}${tfmt(r.t)}${C.reset} ${col}${sym}${C.reset} ${pad(r.sid, 22)} ${r.nsp && r.nsp !== '/' ? C.dim + r.nsp + C.reset + ' ' : ''}${what}`;
}

export function fmtEventLine(r, C) {
  if (r.ch === 'watch') return `${C.dim}${tfmt(r.t)}${C.reset} ${C.tag}watch ${r.id}${C.reset} = ${clip(r.value, 300)}`;
  const status = r.event === 'throw' ? `${C.error}threw ${r.error}${C.reset}` : `→ ${clip(r.ret, 150)}`;
  return `${C.dim}${tfmt(r.t)}${C.reset} ${C.tag}${r.label}${C.reset}(${clip(r.args, 120)}) ${status} ${C.dim}${r.ms}ms${C.reset}`;
}

export { humanSize };
