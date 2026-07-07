// Small pure helpers shared across the connector and CLI. No I/O, no deps.

/** ISO time-of-day with millis: 12:34:56.789 */
export const tfmt = (ts) => { try { return new Date(ts).toISOString().slice(11, 23); } catch { return '????'; } };

/** Right-pad then hard-truncate to a fixed column width. */
export const pad = (s, n = 7) => String(s ?? '').padEnd(n).slice(0, n);

/** host + path of a url, trailing slash trimmed; falls back to a clipped raw string. */
export function shortUrl(u) {
  if (!u) return '';
  try { const x = new URL(u); return x.host + x.pathname.replace(/\/$/, ''); }
  catch { return String(u).slice(0, 60); }
}

/** Human byte size: 812B, 3K, 5M. */
export function humanSize(n) {
  if (n == null) return '-';
  if (n < 1024) return n + 'B';
  if (n < 1024 * 1024) return Math.round(n / 1024) + 'K';
  return (n / 1024 / 1024).toFixed(1) + 'M';
}

/** Parse a relative window like "30s" / "5m" / "1h" into an absolute epoch-ms cutoff. */
export function sinceTs(d) {
  if (!d || d === true) return 0;
  const m = /^(\d+)(s|m|h)$/.exec(d);
  if (!m) return 0;
  return Date.now() - (+m[1]) * ({ s: 1e3, m: 6e4, h: 36e5 }[m[2]]);
}

/** Match a numeric field against an expression like ">=400", "404", "<300". */
export function statusMatch(expr, status) {
  if (status == null) return false;
  const m = /^(>=|<=|>|<|=)?\s*(\d+)$/.exec(String(expr).trim());
  if (!m) return false;
  const op = m[1] || '='; const n = +m[2];
  return { '>=': status >= n, '<=': status <= n, '>': status > n, '<': status < n, '=': status === n }[op];
}

export const sleep = (ms) => new Promise(r => setTimeout(r, ms));
