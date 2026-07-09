// Server shim tests — run the injected payload IN THIS process (it targets Node, so no
// emulation needed): real node:http servers, real diagnostics_channel, real stdout.
// Fakes are used only for mongoose/socket.io (not installable in a zero-dep skill);
// those taps get live verification against the real dev server in S8.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { installServerShim, SHIM_VERSION, makeServerShim } from '../lib/shim.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Fresh install with ring-buffer delivery; returns the tap + a drain helper. */
function freshTap() {
  if (globalThis.__srvdt?.installed) globalThis.__srvdt.teardown();
  delete globalThis.__srvdt;
  const res = installServerShim({ v: SHIM_VERSION, bind: '' });
  assert.match(res, /^installed@/);
  const tap = globalThis.__srvdt;
  return { tap, frames: (ch) => tap.q.filter((f) => f.ch === ch) };
}

test('install: versioned, idempotent, self-upgrading', () => {
  const { tap } = freshTap();
  assert.equal(installServerShim({ v: SHIM_VERSION, bind: '' }), `already@${SHIM_VERSION}`);
  const res = installServerShim({ v: SHIM_VERSION + 1, bind: '' });
  assert.match(res, /^installed@/);
  assert.notEqual(globalThis.__srvdt, tap);        // upgraded object
  assert.equal(globalThis.__srvdt.v, SHIM_VERSION + 1);
  globalThis.__srvdt.teardown();
});

test('makeServerShim returns a self-contained eval string', () => {
  const src = makeServerShim({ bind: '__x' });
  assert.equal(typeof src, 'string');
  assert.match(src, /installed@|already@/);        // carries the installer
  assert.doesNotMatch(src, /require\(/);           // must not rely on require (ESM global scope)
});

test('tee: stdout writes are captured; console.log is NOT double-captured', async () => {
  const { tap } = freshTap();
  tap.enable('tee');
  const MARK = 'srvdt-tee-' + Date.now();
  process.stdout.write(`winston-style ${MARK}\n`);   // direct stream write (winston/morgan path)
  console.log(`console-style ${MARK}`);              // goes to consoleAPICalled instead
  await sleep(10);
  tap.disable('tee');
  const mine = tap.q.filter((f) => f.ch === 'console' && f.text?.includes(MARK));
  assert.equal(mine.length, 1, 'exactly the direct write, not the console.log');
  assert.match(mine[0].text, /winston-style/);
  assert.equal(mine[0].src, 'stdout');
  tap.teardown();
});

test('tee: teardown restores the original stdout.write', () => {
  const orig = process.stdout.write;
  const { tap } = freshTap();
  tap.enable('tee');
  assert.notEqual(process.stdout.write, orig);
  tap.teardown();
  assert.equal(process.stdout.write, orig);
});

test('httpIn: inbound request/response captured with method/status/duration', async () => {
  const { tap, frames } = freshTap();
  tap.enable('httpIn');
  const srv = http.createServer((req, res) => setTimeout(() => { res.statusCode = 201; res.end('ok'); }, 20));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const resp = await fetch(`http://127.0.0.1:${port}/things?a=1`, { method: 'POST', body: 'x' });
  assert.equal(resp.status, 201);
  await sleep(50);
  tap.disable('httpIn'); srv.close();
  const recs = frames('net').filter((f) => f.dir === 'in' && f.url?.includes('/things'));
  assert.equal(recs.length, 1);
  assert.equal(recs[0].method, 'POST');
  assert.equal(recs[0].status, 201);
  assert.ok(recs[0].ms >= 15, `duration ${recs[0].ms}ms should reflect the 20ms handler`);
  tap.teardown();
});

test('httpOut: outbound http.request and fetch(undici) both captured', async () => {
  const { tap, frames } = freshTap();
  const srv = http.createServer((req, res) => res.end('pong'));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  tap.enable('httpOut');
  // classic http module (axios path)
  await new Promise((res, rej) => http.get(`http://127.0.0.1:${port}/via-http`, (r) => { r.resume(); r.on('end', res); }).on('error', rej));
  // undici (global fetch / AWS SDK v3 path)
  await (await fetch(`http://127.0.0.1:${port}/via-undici`)).text();
  await sleep(50);
  tap.disable('httpOut'); srv.close();
  const out = frames('net').filter((f) => f.dir === 'out');
  assert.ok(out.some((f) => f.url?.includes('/via-http') && f.status === 200), 'http module captured: ' + JSON.stringify(out));
  assert.ok(out.some((f) => f.url?.includes('/via-undici') && f.status === 200), 'undici captured: ' + JSON.stringify(out));
  tap.teardown();
});

test('httpIn while httpOut enabled: no cross-contamination of dir', async () => {
  const { tap, frames } = freshTap();
  tap.enable('httpIn'); tap.enable('httpOut');
  const srv = http.createServer((req, res) => res.end('x'));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  await (await fetch(`http://127.0.0.1:${srv.address().port}/both`)).text();
  await sleep(50);
  tap.teardown(); srv.close();
  const both = frames('net').filter((f) => f.url?.includes('/both'));
  assert.deepEqual(both.map((f) => f.dir).sort(), ['in', 'out']);
});

test('wrap: sync + async methods traced (args, return, duration), unwrap restores', async () => {
  const { tap, frames } = freshTap();
  const svc = {
    add(a, b) { return a + b; },
    async slow(x) { await sleep(25); return x * 2; },
    boom() { throw new Error('nope'); },
  };
  const id1 = tap.wrapMethod(svc, 'add', 'Svc.add');
  const id2 = tap.wrapMethod(svc, 'slow', 'Svc.slow');
  const id3 = tap.wrapMethod(svc, 'boom', 'Svc.boom');
  assert.equal(svc.add(2, 3), 5);
  assert.equal(await svc.slow(4), 8);
  assert.throws(() => svc.boom(), /nope/);
  await sleep(10);
  const recs = frames('wrap');
  const add = recs.find((f) => f.label === 'Svc.add');
  assert.equal(add.event, 'return');
  assert.deepEqual(add.args, [2, 3]);
  assert.equal(add.ret, 5);
  const slow = recs.find((f) => f.label === 'Svc.slow');
  assert.equal(slow.ret, 8);
  assert.ok(slow.ms >= 20, `async duration measured (${slow.ms}ms)`);
  const boom = recs.find((f) => f.label === 'Svc.boom');
  assert.equal(boom.event, 'throw');
  assert.match(boom.error, /nope/);
  assert.deepEqual(tap.wrapList().map((w) => w.id).sort(), [id1, id2, id3].sort());
  tap.unwrap(id1);
  const before = frames('wrap').length;
  svc.add(1, 1);
  assert.equal(frames('wrap').length, before, 'unwrapped method no longer traced');
  tap.teardown();
});

test('watch: emits only when the value changes', async () => {
  const { tap, frames } = freshTap();
  globalThis.__watchTestCounter = 1;
  tap.addWatch('w1', 'globalThis.__watchTestCounter', 25);
  await sleep(90);                                   // several polls, no change → 1 initial emit
  globalThis.__watchTestCounter = 2;
  await sleep(90);
  tap.rmWatch('w1');
  const recs = frames('watch').filter((f) => f.id === 'w1');
  assert.deepEqual(recs.map((r) => r.value), [1, 2], 'initial value + one change, no repeats');
  delete globalThis.__watchTestCounter;
  tap.teardown();
});

test('db: mongoose debug callback records ops; Query.exec wrap adds timing and suppresses the dup', async () => {
  const { tap, frames } = freshTap();
  // fake mongoose: .set('debug', cb) + Query.prototype.exec
  let debugCb;
  class Query {
    constructor() { this.op = 'find'; this.model = { collection: { name: 'users' } }; }
    getFilter() { return { name: 'tomer' }; }
    async exec() { debugCb?.('users', 'find', { name: 'tomer' }); await sleep(15); return ['doc']; }
  }
  const fakeMongoose = { set: (k, cb) => { if (k === 'debug') debugCb = cb; }, Query };
  tap.attachMongoose(fakeMongoose);
  // op through Query.exec → one TIMED record, debug dup suppressed
  assert.deepEqual(await new Query().exec(), ['doc']);
  // op outside Query (e.g. insert via collection) → untimed debug record
  debugCb('users', 'insertOne', { name: 'x' });
  await sleep(10);
  const recs = frames('db');
  const find = recs.filter((f) => f.method === 'find');
  assert.equal(find.length, 1, 'no double-count for Query ops: ' + JSON.stringify(recs));
  assert.equal(find[0].coll, 'users');
  assert.ok(find[0].ms >= 10, 'exec wrap timed it');
  const ins = recs.find((f) => f.method === 'insertOne');
  assert.ok(ins, 'non-Query op still recorded via debug');
  assert.equal(ins.ms, null);
  tap.teardown();
});

test('sock: connection/incoming/outgoing captured via namespace+socket patching', async () => {
  const { tap, frames } = freshTap();
  const { EventEmitter } = await import('node:events');
  class FakeSocket extends EventEmitter {
    constructor(id) { super(); this.id = id; this.nsp = { name: '/' }; }
    onevent(packet) { /* delivers to handlers */ }
    packet(p) { /* writes to client */ }
  }
  class FakeNamespace extends EventEmitter { constructor() { super(); this.name = '/'; } }
  const nsp = new FakeNamespace();
  const io = { of: () => nsp, sockets: nsp };
  tap.attachSocketIO(io, { nspProto: FakeNamespace.prototype, sockProto: FakeSocket.prototype });
  const s = new FakeSocket('sid123');
  nsp.emit('connection', s);                                        // client connects
  s.onevent({ type: 2, data: ['chat', { m: 'hi' }], nsp: '/' });    // client → server
  s.packet({ type: 2, data: ['reply', { ok: 1 }], nsp: '/' });      // server → client
  s.emit('disconnect', 'client namespace disconnect');
  await sleep(10);
  const recs = frames('sock');
  assert.ok(recs.some((f) => f.dir === 'open' && f.sid === 'sid123'), 'connection: ' + JSON.stringify(recs));
  assert.ok(recs.some((f) => f.dir === 'in' && f.event === 'chat'), 'incoming event');
  assert.ok(recs.some((f) => f.dir === 'out' && f.event === 'reply'), 'outgoing event');
  assert.ok(recs.some((f) => f.dir === 'close' && f.sid === 'sid123'), 'disconnect');
  tap.teardown();
});

test('health: snapshot has event-loop lag, memory, handle counts', async () => {
  const { tap } = freshTap();
  await sleep(30);                                   // let the loop monitor collect samples
  const h = tap.healthSnapshot();
  assert.ok(h.eventLoop.p50Ms >= 0);
  assert.ok(h.mem.rss > 0 && h.mem.heapUsed > 0);
  assert.ok(h.uptimeSec > 0);
  assert.ok(typeof h.handles === 'object');
  tap.teardown();
});

test('drain: ring buffer returns frames once and empties', () => {
  const { tap } = freshTap();
  tap.emit({ ch: 'console', text: 'a' });
  tap.emit({ ch: 'console', text: 'b' });
  const got = JSON.parse(tap.drain());
  assert.equal(got.length, 2);
  assert.equal(JSON.parse(tap.drain()).length, 0);
  tap.teardown();
});

test('binding delivery: frames go to the binding fn, not the buffer', () => {
  if (globalThis.__srvdt?.installed) globalThis.__srvdt.teardown();
  const pushed = [];
  globalThis.__testBind = (s) => pushed.push(JSON.parse(s));
  installServerShim({ v: SHIM_VERSION, bind: '__testBind' });
  const tap = globalThis.__srvdt;
  tap.emit({ ch: 'console', text: 'via-binding' });
  assert.equal(pushed.length, 1);
  assert.equal(tap.q.length, 0);
  tap.teardown();
  delete globalThis.__testBind;
});
