// Shared record filtering for the console/net/db/sock views. Pure, no I/O.
// Flags mirror the CLI: --since --grep --level --status --host --dir --collection --slow --tail
import { sinceTs, statusMatch } from './util.mjs';

const LEVELS = { error: ['error'], warn: ['warn', 'warning'], warning: ['warn', 'warning'], info: ['info', 'log'] };

/**
 * @param {object[]} rows   records with { t, level?, status?, host?, dir?, coll?, durMs?, ... }
 * @param {object} flags    parsed CLI flags (string|true values)
 * @param {object} [opts]   { grepFields: string[] } — fields --grep matches against (default ['text','url'])
 */
export function applyFilters(rows, flags = {}, opts = {}) {
  let out = rows;
  const since = sinceTs(flags.since);
  if (since) out = out.filter(r => (r.t ?? r.ts ?? r.startTs) >= since);
  if (flags.level) { const allow = LEVELS[flags.level] || [flags.level]; out = out.filter(r => allow.includes(r.level)); }
  if (flags.status) out = out.filter(r => statusMatch(flags.status, r.status));
  if (flags.host) out = out.filter(r => (r.host || r.url || '').includes(flags.host));
  if (flags.dir) out = out.filter(r => r.dir === flags.dir);
  if (flags.collection) out = out.filter(r => r.coll === flags.collection);
  if (flags.slow) out = out.filter(r => (r.durMs ?? -1) >= +flags.slow);
  if (flags.grep) {
    const re = new RegExp(flags.grep, 'i');
    const fields = opts.grepFields || ['text', 'url'];
    out = out.filter(r => fields.some(f => re.test(String(r[f] ?? ''))));
  }
  if (flags.tail) out = out.slice(-(+flags.tail));
  return out;
}
