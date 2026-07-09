import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyFilters } from '../lib/filters.mjs';

const now = Date.now();
const rows = [
  { t: now - 10 * 60e3, level: 'log', text: 'old boot line', url: 'http://x/a', durMs: 5, status: 200, coll: 'users', dir: 'in', host: 'x' },
  { t: now - 60e3, level: 'error', text: 'MongoServerError: dup key', url: 'http://api/users', durMs: 250, status: 500, coll: 'users', dir: 'in', host: 'api' },
  { t: now - 30e3, level: 'warn', text: 'slow query on tracks', url: 'http://api/tracks', durMs: 900, status: 200, coll: 'tracks', dir: 'out', host: 'api' },
  { t: now - 5e3, level: 'log', text: 'GET /health', url: 'http://api/health', durMs: 2, status: 304, coll: 'health', dir: 'in', host: 'api' },
];

test('no flags → all rows', () => {
  assert.equal(applyFilters(rows, {}).length, 4);
});

test('since filters on t', () => {
  assert.equal(applyFilters(rows, { since: '2m' }).length, 3);
  assert.equal(applyFilters(rows, { since: '10s' }).length, 1);
});

test('grep is case-insensitive across the given fields', () => {
  assert.equal(applyFilters(rows, { grep: 'MONGOSERVER' }, { grepFields: ['text'] }).length, 1);
  assert.equal(applyFilters(rows, { grep: 'tracks' }, { grepFields: ['text', 'url'] }).length, 1);
  assert.equal(applyFilters(rows, { grep: 'nope' }, { grepFields: ['text'] }).length, 0);
});

test('level maps warn/error families', () => {
  assert.equal(applyFilters(rows, { level: 'error' }).length, 1);
  assert.equal(applyFilters(rows, { level: 'warn' }).length, 1);
});

test('status supports comparison expressions', () => {
  assert.equal(applyFilters(rows, { status: '>=400' }).length, 1);
  assert.equal(applyFilters(rows, { status: '304' }).length, 1);
});

test('host, dir, collection, slow', () => {
  assert.equal(applyFilters(rows, { host: 'api' }).length, 3);
  assert.equal(applyFilters(rows, { dir: 'out' }).length, 1);
  assert.equal(applyFilters(rows, { collection: 'tracks' }).length, 1);
  assert.equal(applyFilters(rows, { slow: '200' }).length, 2);
});

test('tail applies last, after other filters', () => {
  const r = applyFilters(rows, { host: 'api', tail: '2' });
  assert.equal(r.length, 2);
  assert.equal(r[1].text, 'GET /health'); // most recent kept
  assert.equal(r[0].text, 'slow query on tracks');
});

test('flags compose', () => {
  const r = applyFilters(rows, { since: '5m', status: '>=500', grep: 'dup' }, { grepFields: ['text'] });
  assert.equal(r.length, 1);
  assert.equal(r[0].status, 500);
});
