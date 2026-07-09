import { test } from 'node:test';
import assert from 'node:assert/strict';
import { explainPlanFor, buildCurl, groupErrors, routesExpr, topFramesFromProfile } from '../lib/server-cmds.mjs';

// ---- explainPlanFor: read ops may run executionStats; anything else stays queryPlanner
test('explainPlanFor: reads → executionStats, writes/unknown → queryPlanner', () => {
  for (const m of ['find', 'findOne', 'aggregate', 'count', 'countDocuments', 'estimatedDocumentCount', 'distinct']) {
    assert.equal(explainPlanFor(m), 'executionStats', m);
  }
  for (const m of ['updateOne', 'updateMany', 'deleteOne', 'insertOne', 'findOneAndUpdate', 'bulkWrite', 'somethingNew']) {
    assert.equal(explainPlanFor(m), 'queryPlanner', m);
  }
});

// ---- buildCurl ----------------------------------------------------------------------
test('buildCurl: method, target host, headers filtered, redacted dropped, body quoted', () => {
  const rec = {
    method: 'POST', url: '/v2/lessons?draft=1',
    reqHeaders: {
      host: 'localhost:1234', connection: 'keep-alive', 'content-length': '42',
      'content-type': 'application/json', authorization: '(redacted)', 'x-app-version': '9.1.0',
    },
    body: '{"trackId":"abc"}',
  };
  const { argv, line, dropped } = buildCurl(rec, { port: 1234 });
  assert.equal(argv[0], 'curl');
  assert.ok(argv.includes('-X') && argv.includes('POST'));
  assert.ok(argv.includes('http://localhost:1234/v2/lessons?draft=1'));
  assert.ok(argv.includes('content-type: application/json'));
  assert.ok(argv.includes('x-app-version: 9.1.0'));
  assert.ok(!argv.some(a => /authorization/i.test(a)), 'redacted header dropped');
  assert.ok(!argv.some(a => /content-length|connection|^host:/i.test(a)), 'hop-by-hop dropped');
  assert.ok(argv.includes('{"trackId":"abc"}'));
  assert.deepEqual(dropped, ['authorization']);
  assert.match(line, /^curl /);
});

test('buildCurl: GET has no -X or body', () => {
  const { argv } = buildCurl({ method: 'GET', url: '/health', reqHeaders: {} }, { port: 1234 });
  assert.ok(!argv.includes('-X'));
  assert.ok(!argv.includes('--data'));
});

// ---- groupErrors ----------------------------------------------------------------------
test('groupErrors: dedupes by signature with counts, includes 5xx, sorts by count', () => {
  const t = Date.now();
  const consoleRows = [
    { t: t - 3000, level: 'error', text: 'MongoServerError: E11000 dup key 123\n  at insert' },
    { t: t - 2000, level: 'error', text: 'MongoServerError: E11000 dup key 456\n  at insert' },
    { t: t - 1000, level: 'error', text: 'TypeError: x is not a function\n  at handler' },
    { t: t - 500, level: 'log', text: 'not an error' },
  ];
  const netRows = [
    { t: t - 800, tap: 'http.in', status: 500, method: 'POST', url: '/v2/lessons', route: '/v2/lessons' },
    { t: t - 400, tap: 'http.in', status: 500, method: 'POST', url: '/v2/lessons?x=2', route: '/v2/lessons' },
    { t: t - 300, tap: 'http.in', status: 404, method: 'GET', url: '/nope' },
  ];
  const groups = groupErrors(consoleRows, netRows);
  assert.equal(groups.length, 3); // dup-key (2), typeerror (1), 500s (2) — 404 is not an error
  assert.equal(groups[0].count, 2);
  assert.ok(groups.every(g => g.signature && g.first <= g.last));
  const sigs = groups.map(g => g.signature).join('\n');
  assert.match(sigs, /E11000/);
  assert.match(sigs, /HTTP 500 POST \/v2\/lessons/);
  assert.doesNotMatch(sigs, /404/);
});

// ---- routesExpr -----------------------------------------------------------------------
test('routesExpr: generates valid JS that walks the Express router', () => {
  const expr = routesExpr();
  assert.match(expr, /_router/);
  assert.match(expr, /listeners\(["']request["']\)/);
  assert.doesNotThrow(() => new Function(`return (${expr})`));
});

// ---- topFramesFromProfile ---------------------------------------------------------------
test('topFramesFromProfile: aggregates self time from samples, filters to repo files', () => {
  const profile = {
    nodes: [
      { id: 1, callFrame: { functionName: '(root)', url: '' }, children: [2, 3] },
      { id: 2, callFrame: { functionName: 'hotHandler', url: 'file:///repo/controllers/x.ts', lineNumber: 10 } },
      { id: 3, callFrame: { functionName: 'nodeInternal', url: 'node:internal/x' } },
    ],
    samples: [2, 2, 2, 3, 2],
    timeDeltas: [1000, 1000, 1000, 1000, 1000], // µs
  };
  const frames = topFramesFromProfile(profile, { repoDir: '/repo', n: 5 });
  assert.equal(frames.length, 1);
  assert.equal(frames[0].fn, 'hotHandler');
  assert.equal(frames[0].selfMs, 4);
  assert.match(frames[0].file, /controllers\/x\.ts:11/);
  const all = topFramesFromProfile(profile, { n: 5 });
  assert.equal(all.length, 2, 'no repoDir → all non-root frames');
});
