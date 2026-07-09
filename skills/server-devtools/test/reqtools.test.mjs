// errorsSummary / curlFromRecord / heapDiff — pure helpers behind `errors`,
// `req replay`, and `heap diff`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { errorsSummary, curlFromRecord, heapDiff } from '../lib/reqtools.mjs';

const now = Date.now();

test('errorsSummary: dedupes exceptions by first line, counts, tracks first/last', () => {
  const consoleRows = [
    { t: now - 5000, src: 'exception', level: 'error', text: 'TypeError: x is not a function\n  at foo (a.ts:3)', at: 'a.ts:3' },
    { t: now - 3000, src: 'exception', level: 'error', text: 'TypeError: x is not a function\n  at foo (a.ts:3)', at: 'a.ts:3' },
    { t: now - 2000, src: 'console', level: 'error', text: 'failed to sync user 42' },
    { t: now - 1000, src: 'console', level: 'log', text: 'all good' },
  ];
  const netRows = [
    { t: now - 4000, dir: 'in', method: 'POST', url: 'http://l:1234/api/lessons', status: 500 },
    { t: now - 3500, dir: 'in', method: 'POST', url: 'http://l:1234/api/lessons', status: 500 },
    { t: now - 2500, dir: 'out', method: 'GET', url: 'https://api.x.com/y', failed: true, errorText: 'ECONNREFUSED' },
    { t: now - 500, dir: 'in', method: 'GET', url: 'http://l:1234/ok', status: 200 },
  ];
  const groups = errorsSummary(consoleRows, netRows, {});
  assert.equal(groups[0].count, 2); // sorted by count desc
  const exc = groups.find((g) => g.kind === 'exception');
  assert.equal(exc.count, 2);
  assert.equal(exc.title, 'TypeError: x is not a function');
  assert.ok(exc.firstTs < exc.lastTs);
  const h5 = groups.find((g) => g.kind === 'http-5xx');
  assert.equal(h5.count, 2);
  assert.match(h5.title, /POST .*\/api\/lessons.*500/);
  assert.ok(groups.find((g) => g.kind === 'console.error'));
  assert.ok(groups.find((g) => g.kind === 'net-failed'));
  assert.equal(groups.length, 4); // the 200 and the plain log excluded
});

test('errorsSummary: since filter', () => {
  const groups = errorsSummary(
    [{ t: now - 10 * 60000, src: 'exception', level: 'error', text: 'old' }],
    [], { since: '5m' });
  assert.equal(groups.length, 0);
});

test('curlFromRecord: method, url, headers (minus volatile), json body, quoting', () => {
  const c = curlFromRecord({
    method: 'POST', url: 'http://localhost:1234/api/v2/lessons?x=1',
    reqHeaders: { host: 'localhost:1234', 'content-length': '42', connection: 'keep-alive', 'content-type': 'application/json', authorization: 'Bearer abc' },
    reqBody: { name: "O'Brien", n: 1 },
  });
  assert.ok(c.startsWith('curl -X POST'));
  assert.ok(c.includes("'http://localhost:1234/api/v2/lessons?x=1'"));
  assert.ok(c.includes("-H 'content-type: application/json'"));
  assert.ok(c.includes("-H 'authorization: Bearer abc'"));
  assert.ok(!c.includes('content-length') && !c.includes('keep-alive') && !/-H 'host/.test(c));
  assert.ok(c.includes('--data'), 'body present');
  assert.ok(c.includes("O'\\''Brien") || c.includes('O\\u0027Brien'), 'single quote escaped: ' + c);
});

test('curlFromRecord: GET has no --data', () => {
  const c = curlFromRecord({ method: 'GET', url: 'http://l/x', reqHeaders: {} });
  assert.ok(!c.includes('--data'));
});

// minimal V8 heapsnapshot with the fields heapDiff reads
function miniSnapshot(objects) { // objects: [[name, count, size], …]
  const strings = ['<root>'];
  const nodes = [];
  for (const [name, count, size] of objects) {
    let si = strings.indexOf(name);
    if (si === -1) { strings.push(name); si = strings.length - 1; }
    for (let i = 0; i < count; i++) nodes.push(3 /*object*/, si, nodes.length, size, 0, 0, 0);
  }
  return JSON.stringify({
    snapshot: { meta: { node_fields: ['type', 'name', 'id', 'self_size', 'edge_count', 'trace_node_id', 'detachedness'], node_types: [['hidden', 'array', 'string', 'object'], 'string', 'number', 'number', 'number', 'number', 'number'] }, node_count: nodes.length / 7, edge_count: 0 },
    nodes, edges: [], strings,
  });
}

test('heapDiff: growth by constructor, sorted by |Δbytes|', () => {
  const a = miniSnapshot([['Foo', 10, 100], ['Bar', 5, 50]]);
  const b = miniSnapshot([['Foo', 60, 100], ['Bar', 5, 50], ['Leak', 1000, 24]]);
  const rows = heapDiff(a, b);
  assert.equal(rows[0].name, 'Leak');       // +24000 bytes
  assert.equal(rows[0].dCount, 1000);
  assert.equal(rows[0].dBytes, 24000);
  const foo = rows.find((r) => r.name === 'Foo');
  assert.equal(foo.dCount, 50);
  assert.equal(foo.dBytes, 5000);
  assert.ok(!rows.find((r) => r.name === 'Bar'), 'unchanged constructors omitted');
});
