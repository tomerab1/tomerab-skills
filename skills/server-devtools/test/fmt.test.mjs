// Pure CLI helpers: stream filters + line formatters (agent-first: one line per record).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { filterConsole, filterNet, filterDb, fmtConsoleLine, fmtNetLine, fmtDbLine, fmtSockLine, fmtEventLine } from '../lib/fmt.mjs';
import { colors } from '../lib/sockfmt.mjs';

const C = colors(false);
const now = Date.now();

const CONSOLE_ROWS = [
  { t: now - 60000, src: 'console', level: 'log', text: 'old tick' },
  { t: now - 1000, src: 'console', level: 'error', text: 'DB connection lost' },
  { t: now - 500, src: 'stdout', text: 'winston: user logged in' },
  { t: now - 100, src: 'exception', level: 'error', text: 'TypeError: boom', stack: ['f (x.ts:3)'] },
];

test('filterConsole: level=error includes exceptions; grep and since compose', () => {
  const errs = filterConsole(CONSOLE_ROWS, { level: 'error' });
  assert.deepEqual(errs.map((r) => r.text), ['DB connection lost', 'TypeError: boom']);
  assert.equal(filterConsole(CONSOLE_ROWS, { grep: 'winston' }).length, 1);
  assert.equal(filterConsole(CONSOLE_ROWS, { since: '10s' }).length, 3);
  assert.equal(filterConsole(CONSOLE_ROWS, { source: 'stdout' }).length, 1);
  assert.equal(filterConsole(CONSOLE_ROWS, { tail: 2 }).length, 2);
});

const NET_ROWS = [
  { t: now - 5000, dir: 'in', method: 'GET', url: 'http://localhost:1234/api/users', status: 200, ms: 12 },
  { t: now - 4000, dir: 'in', method: 'POST', url: 'http://localhost:1234/api/lessons', status: 500, ms: 340 },
  { t: now - 3000, dir: 'out', via: 'undici', method: 'POST', url: 'https://api.openai.com/v1/chat', status: 200, ms: 900 },
  { t: now - 2000, dir: 'out', via: 'http', method: 'GET', url: 'https://onesignal.com/api', failed: true, errorText: 'ECONNREFUSED' },
];

test('filterNet: dir/status/host/failed compose', () => {
  assert.equal(filterNet(NET_ROWS, { dir: 'in' }).length, 2);
  assert.equal(filterNet(NET_ROWS, { status: '>=400' })[0].url, 'http://localhost:1234/api/lessons');
  assert.equal(filterNet(NET_ROWS, { host: 'openai' }).length, 1);
  const failed = filterNet(NET_ROWS, { failed: true });
  assert.equal(failed.length, 2); // the 500 and the ECONNREFUSED
  assert.equal(filterNet(NET_ROWS, { method: 'post' }).length, 2);
});

const DB_ROWS = [
  { t: now - 3000, coll: 'users', method: 'find', args: { name: 't' }, ms: 4, src: 'exec' },
  { t: now - 2000, coll: 'lessons', method: 'aggregate', args: [{ $match: {} }], ms: 250, src: 'exec' },
  { t: now - 1000, coll: 'users', method: 'insertOne', args: [{ n: 1 }], ms: null, src: 'debug' },
];

test('filterDb: collection/slow/method compose; slow keeps untimed out', () => {
  assert.equal(filterDb(DB_ROWS, { collection: 'users' }).length, 2);
  const slow = filterDb(DB_ROWS, { slow: 100 });
  assert.deepEqual(slow.map((r) => r.method), ['aggregate']);
  assert.equal(filterDb(DB_ROWS, { method: 'find' }).length, 1);
});

test('line formatters: one line, key fields present', () => {
  const c = fmtConsoleLine(CONSOLE_ROWS[1], C);
  assert.ok(c.includes('error') && c.includes('DB connection lost') && !c.includes('\n'));
  const n = fmtNetLine(NET_ROWS[1], C);
  assert.ok(n.includes('POST') && n.includes('500') && n.includes('340ms') && n.includes('/api/lessons'));
  assert.ok(n.includes('#'), 'has an id anchor for req replay: ' + n);
  const nf = fmtNetLine(NET_ROWS[3], C);
  assert.ok(nf.includes('ERR') && nf.includes('ECONNREFUSED'));
  const d = fmtDbLine(DB_ROWS[1], C);
  assert.ok(d.includes('lessons') && d.includes('aggregate') && d.includes('250ms'));
  const dU = fmtDbLine(DB_ROWS[2], C);
  assert.ok(dU.includes('insertOne') && !d.includes('\n'));
  const s = fmtSockLine({ t: now, dir: 'in', sid: 'abc123', nsp: '/', event: 'chat', args: [{ m: 'hi' }] }, C);
  assert.ok(s.includes('chat') && s.includes('abc123'));
  const w = fmtEventLine({ t: now, ch: 'wrap', label: 'Svc.get', event: 'return', args: [1], ret: 2, ms: 5 }, C);
  assert.ok(w.includes('Svc.get') && w.includes('5ms'));
  const wa = fmtEventLine({ t: now, ch: 'watch', id: 'w1', value: 42 }, C);
  assert.ok(wa.includes('w1') && wa.includes('42'));
});

test('net rows get stable #ids by stream order when passed through filterNet', () => {
  const rows = filterNet(NET_ROWS.map((r, i) => ({ ...r, _i: i })), {});
  assert.equal(rows[0]._i, 0);
});
