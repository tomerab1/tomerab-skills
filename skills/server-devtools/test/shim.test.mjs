// The shim is delivered as a serialized self-contained function evaluated inside the
// target Node process. The test process IS a valid host, so every tap is exercised for
// real: we eval the exact payload the connector would inject and capture via a fake
// binding. Evaling the serialized form also enforces the no-module-closure constraint.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import dc from 'node:diagnostics_channel';
import {
  NS, SHIM_VERSION, makeShim, DRAIN, TEARDOWN, TAP_STATUS,
  tapOn, tapOff, wrapExpr, unwrapExpr, watchExpr, unwatchExpr, MODULE_HANDLES,
  CHANNELS, MODULE_HINTS,
} from '../lib/shim.mjs';

const BIND = '__testBind';
const require_ = createRequire(import.meta.url);
const Module = require_('node:module');
let captured;
const ev = (expr) => (0, eval)(expr);
const install = (cfg = {}) => ev(makeShim({ bind: BIND, ...cfg }));
const state = () => globalThis[NS];
const byTap = (name) => captured.filter(r => r.tap === name);

beforeEach(() => {
  captured = [];
  globalThis[BIND] = (payload) => captured.push(JSON.parse(payload));
});
afterEach(() => {
  try { ev(TEARDOWN); } catch {}
  delete globalThis[NS];
  delete globalThis[BIND];
});

// ---- lifecycle ----------------------------------------------------------------
test('install / already / upgrade / teardown lifecycle', () => {
  assert.equal(install(), `installed@${SHIM_VERSION}`);
  assert.equal(install(), `already@${SHIM_VERSION}`);
  // bumped version tears down and reinstalls, preserving queue + id counter
  state().q.push({ leftover: true }); state().idc = 41;
  assert.equal(ev(makeShim({ bind: BIND, version: SHIM_VERSION + 1 })), `installed@${SHIM_VERSION + 1}`);
  assert.equal(state().idc, 41);
  assert.equal(state().q[0].leftover, true);
  assert.equal(ev(TEARDOWN), 'removed');
  assert.equal(state().installed, false);
});

test('emit falls back to ring buffer without a binding, DRAIN empties it', () => {
  ev(makeShim({ bind: '' }));
  state().emit({ tap: 'x', n: 1 });
  const drained = JSON.parse(ev(DRAIN));
  assert.equal(drained.length, 1);
  assert.equal(drained[0].n, 1);
  assert.equal(JSON.parse(ev(DRAIN)).length, 0);
});

// ---- console (stdout/stderr tee) ------------------------------------------------
test('stdout tee: passthrough intact, record emitted, recursion-safe, identity-restored', () => {
  const writes = [];
  const orig = process.stdout.write;
  const spy = function (...a) { writes.push(String(a[0])); return true; };
  process.stdout.write = spy;
  try {
    install();
    // binding that ITSELF writes to stdout — must not recurse or double-emit
    globalThis[BIND] = (payload) => { captured.push(JSON.parse(payload)); process.stdout.write('from-binding\n'); };
    assert.match(ev(tapOn('console')), /on/);
    process.stdout.write('hello-tee\n');
    const recs = byTap('stdout').filter(r => r.text.includes('hello-tee'));
    assert.equal(recs.length, 1);
    assert.ok(writes.some(w => w.includes('hello-tee')), 'passthrough preserved');
    assert.ok(writes.some(w => w.includes('from-binding')), 'binding write passed through');
    assert.equal(byTap('stdout').filter(r => r.text.includes('from-binding')).length, 0, 'no recursion');
    ev(TEARDOWN);
    assert.equal(process.stdout.write, spy, 'original write restored by identity');
  } finally { process.stdout.write = orig; }
});

test('stderr is tagged separately', () => {
  const orig = process.stderr.write;
  process.stderr.write = function () { return true; };
  try {
    install(); ev(tapOn('console'));
    process.stderr.write('boom\n');
    assert.equal(byTap('stderr').filter(r => r.text.includes('boom')).length, 1);
    ev(TEARDOWN);
  } finally { process.stderr.write = orig; }
});

// ---- HTTP in / out ---------------------------------------------------------------
const fakeReq = (over = {}) => ({ method: 'GET', url: '/things?x=1', headers: { host: 'localhost:1234', authorization: 'Bearer s3cr3t' }, on() {}, ...over });

test('http.in: start+finish → one record with status, duration, redacted headers', () => {
  install(); assert.match(ev(tapOn('http')), /on/);
  const request = fakeReq({ route: { path: '/things' }, baseUrl: '' });
  const response = { statusCode: 200, getHeaders: () => ({ 'content-type': 'application/json' }) };
  dc.channel(CHANNELS.serverRequestStart).publish({ request, response });
  dc.channel(CHANNELS.serverResponseFinish).publish({ request, response });
  const recs = byTap('http.in');
  assert.equal(recs.length, 1);
  const r = recs[0];
  assert.equal(r.method, 'GET');
  assert.equal(r.url, '/things?x=1');
  assert.equal(r.route, '/things');
  assert.equal(r.status, 200);
  assert.equal(typeof r.durMs, 'number');
  assert.equal(r.reqHeaders.authorization, '(redacted)');
  assert.ok(typeof r.id === 'number');
});

test('http.out: client channels (axios path) and undici channels (fetch path)', () => {
  install(); ev(tapOn('http'));
  // node:http client
  const creq = { method: 'POST', host: 'api.stripe.com', path: '/v1/x', getHeader: () => undefined };
  dc.channel(CHANNELS.clientRequestCreated).publish({ request: creq });
  dc.channel(CHANNELS.clientResponseFinish).publish({ request: creq, response: { statusCode: 402 } });
  // undici / fetch
  const ureq = { method: 'GET', origin: 'https://api.openai.com', path: '/v1/models' };
  dc.channel(CHANNELS.undiciRequestCreate).publish({ request: ureq });
  dc.channel(CHANNELS.undiciRequestHeaders).publish({ request: ureq, response: { statusCode: 200 } });
  const out = byTap('http.out');
  assert.equal(out.length, 2);
  const http = out.find(r => r.kind === 'http'), fetch_ = out.find(r => r.kind === 'fetch');
  assert.equal(http.status, 402);
  assert.equal(http.host, 'api.stripe.com');
  assert.equal(fetch_.status, 200);
  assert.match(fetch_.url, /api\.openai\.com\/v1\/models/);
  ev(TEARDOWN);
  // after teardown, publishes are ignored
  dc.channel(CHANNELS.clientRequestCreated).publish({ request: creq });
  assert.equal(byTap('http.out').length, 2);
});

// ---- db (mongoose) ---------------------------------------------------------------
function makeFakeMongoose() {
  const calls = [];
  const fake = {
    __settings: {},
    set(k, v) { this.__settings[k] = v; calls.push(['set', k]); },
    get(k) { return this.__settings[k]; },
    Query: { prototype: { exec() { return Promise.resolve('q-result'); }, } },
    Aggregate: { prototype: { exec() { return Promise.resolve('a-result'); } } },
    __calls: calls,
  };
  fake.Query.prototype.mongooseCollection = { name: 'users' };
  fake.Query.prototype.op = 'findOne';
  fake.Query.prototype.getQuery = () => ({ _id: 1 });
  fake.Aggregate.prototype._model = { collection: { name: 'tracks' } };
  fake.Aggregate.prototype.pipeline = () => [{ $match: {} }];
  return fake;
}
const MONGOOSE_CACHE_KEY = '/fake/node_modules/mongoose/index.js';

test('db tap: exec wrap emits with duration; debug cb covers non-query ops; no double emit', async () => {
  const fake = makeFakeMongoose();
  Module._cache[MONGOOSE_CACHE_KEY] = { exports: fake };
  try {
    install();
    assert.match(ev(MODULE_HANDLES), /"mongoose":true/);
    assert.match(ev(tapOn('db')), /on/);
    // only reads settings + set('debug') — never executes anything (no-DB-writes at unit level)
    assert.deepEqual(fake.__calls.filter(c => c[0] === 'set').map(c => c[1]), ['debug']);
    // (a) query exec → one timed record
    await fake.Query.prototype.exec.call(fake.Query.prototype);
    let recs = byTap('db');
    assert.equal(recs.length, 1);
    assert.equal(recs[0].coll, 'users');
    assert.equal(recs[0].method, 'findOne');
    assert.equal(typeof recs[0].durMs, 'number');
    // (b) driver op outside exec (e.g. save) → debug cb emits, no duration
    fake.__settings.debug('sessions', 'insertOne', { doc: 1 });
    recs = byTap('db');
    assert.equal(recs.length, 2);
    assert.equal(recs[1].coll, 'sessions');
    assert.equal(recs[1].method, 'insertOne');
    // (c) debug cb fired DURING exec is suppressed (exec record already covers it)
    const origExec = state().taps; // ensure installed
    assert.ok(origExec);
    const before = byTap('db').length;
    await state().mods.mongoose.Query.prototype.exec.call(fake.Query.prototype); // patched exec calls debug internally? simulate:
    assert.equal(byTap('db').length, before + 1, 'exactly one record per exec');
    ev(TEARDOWN);
    // restored by identity → exec no longer emits
    const n = byTap('db').length;
    await fake.Query.prototype.exec.call(fake.Query.prototype);
    assert.equal(byTap('db').length, n);
  } finally { delete Module._cache[MONGOOSE_CACHE_KEY]; }
});

test('db tap: debug suppressed when fired inside a wrapped exec (async-context aware)', async () => {
  const fake = makeFakeMongoose();
  // make exec itself invoke the debug callback, as the real driver would
  fake.Query.prototype.exec = function () {
    return Promise.resolve().then(() => { fake.__settings.debug('users', 'findOne', { _id: 1 }); return 'q'; });
  };
  Module._cache[MONGOOSE_CACHE_KEY] = { exports: fake };
  try {
    install(); ev(MODULE_HANDLES); ev(tapOn('db'));
    await fake.Query.prototype.exec.call(fake.Query.prototype);
    assert.equal(byTap('db').length, 1, 'exec emits once; inner debug suppressed');
  } finally { delete Module._cache[MONGOOSE_CACHE_KEY]; }
});

// ---- sock (socket.io server side) -------------------------------------------------
const SIO_SOCKET_KEY = '/fake/node_modules/socket.io/dist/socket.js';
const SIO_BROADCAST_KEY = '/fake/node_modules/socket.io/dist/broadcast-operator.js';

test('sock tap: patches Socket emit/onevent + BroadcastOperator emit; teardown restores', () => {
  class Socket { emit(ev_, ...args) { return `emitted:${ev_}`; } onevent(packet) { return 'handled'; } }
  class BroadcastOperator { constructor() { this.rooms = new Set(['room1']); } emit(ev_) { return `bcast:${ev_}`; } }
  const socketEmit = Socket.prototype.emit, bcastEmit = BroadcastOperator.prototype.emit;
  Module._cache[SIO_SOCKET_KEY] = { exports: { Socket } };
  Module._cache[SIO_BROADCAST_KEY] = { exports: { BroadcastOperator } };
  try {
    install(); ev(MODULE_HANDLES);
    assert.match(ev(tapOn('sock')), /on/);
    const s = new Socket(); s.id = 'sid123';
    assert.equal(s.emit('progress', { pct: 50 }), 'emitted:progress');
    s.onevent({ data: ['user:action', { tap: 1 }] });
    new BroadcastOperator().emit('announce', 'hi');
    const recs = byTap('sock');
    assert.equal(recs.length, 3);
    assert.deepEqual(recs.map(r => r.dir), ['out', 'in', 'out']);
    assert.equal(recs[0].sid, 'sid123');
    assert.equal(recs[0].event, 'progress');
    assert.equal(recs[1].event, 'user:action');
    assert.deepEqual(recs[2].rooms, ['room1']);
    ev(TEARDOWN);
    assert.equal(Socket.prototype.emit, socketEmit);
    assert.equal(BroadcastOperator.prototype.emit, bcastEmit);
  } finally { delete Module._cache[SIO_SOCKET_KEY]; delete Module._cache[SIO_BROADCAST_KEY]; }
});

// ---- wrap ------------------------------------------------------------------------
test('wrap: sync + async + throw, durations, unwrap restores by identity', async () => {
  install();
  globalThis.__wrapTarget = {
    sum(a, b) { return a + b; },
    async fetchUser(id) { return { id }; },
    boom() { throw new Error('kapow'); },
  };
  try {
    const origSum = globalThis.__wrapTarget.sum;
    assert.match(ev(wrapExpr('globalThis.__wrapTarget.sum', 1)), /wrapped/);
    assert.equal(globalThis.__wrapTarget.sum(2, 3), 5);
    let recs = byTap('wrap');
    assert.equal(recs.length, 1);
    assert.equal(recs[0].phase, 'return');
    assert.equal(recs[0].ret, 5);
    assert.equal(typeof recs[0].durMs, 'number');

    ev(wrapExpr('globalThis.__wrapTarget.fetchUser', 2));
    assert.deepEqual(await globalThis.__wrapTarget.fetchUser(7), { id: 7 });
    recs = byTap('wrap');
    assert.equal(recs.at(-1).phase, 'return');
    assert.deepEqual(recs.at(-1).ret, { id: 7 });

    ev(wrapExpr('globalThis.__wrapTarget.boom', 3));
    assert.throws(() => globalThis.__wrapTarget.boom(), /kapow/);
    assert.equal(byTap('wrap').at(-1).phase, 'throw');
    assert.match(byTap('wrap').at(-1).err, /kapow/);

    assert.match(ev(unwrapExpr(1)), /unwrapped/);
    assert.equal(globalThis.__wrapTarget.sum, origSum, 'restored by identity');
  } finally { delete globalThis.__wrapTarget; }
});

// ---- watch -----------------------------------------------------------------------
test('watch: emits only on change; unwatch stops the interval', async () => {
  install();
  globalThis.__watched = 1;
  try {
    ev(watchExpr(1, 'globalThis.__watched', 20));
    await new Promise(r => setTimeout(r, 50));
    const initial = byTap('watch').length;
    assert.equal(initial, 1, 'initial value emitted once');
    globalThis.__watched = 1; // same value
    await new Promise(r => setTimeout(r, 50));
    assert.equal(byTap('watch').length, initial, 'no emit on unchanged value');
    globalThis.__watched = 2;
    await new Promise(r => setTimeout(r, 50));
    assert.equal(byTap('watch').length, initial + 1);
    assert.equal(byTap('watch').at(-1).value, 2);
    ev(unwatchExpr(1));
    globalThis.__watched = 3;
    await new Promise(r => setTimeout(r, 50));
    assert.equal(byTap('watch').length, initial + 1, 'no emit after unwatch');
  } finally { delete globalThis.__watched; }
});

// ---- status ------------------------------------------------------------------------
test('TAP_STATUS reports installed taps, wraps, watches', () => {
  install(); ev(tapOn('console')); ev(tapOn('http'));
  const st = JSON.parse(ev(TAP_STATUS));
  assert.equal(st.installed, true);
  assert.equal(st.v, SHIM_VERSION);
  assert.deepEqual(st.taps.sort(), ['console', 'http']);
  assert.match(ev(tapOff('http')), /off/);
  assert.deepEqual(JSON.parse(ev(TAP_STATUS)).taps, ['console']);
});

// ---- style guard: hints are constants, exported, and consistent ----------------------
test('MODULE_HINTS suffixes match what the taps look up', () => {
  assert.ok(MODULE_HINTS.mongoose.endsWith('/node_modules/mongoose/index.js'));
  assert.ok(MODULE_HINTS.sioSocket.endsWith('/node_modules/socket.io/dist/socket.js'));
  assert.ok(MODULE_HINTS.sioBroadcast.endsWith('/node_modules/socket.io/dist/broadcast-operator.js'));
});
