// Integration for the extras whose value is in the INJECTED expressions (where bugs
// hide), driven through the connector against the plain fixture: wrap, watch, health,
// profile (start/stop + hot frames), coverage, heap snapshot. db-explain and sock
// rooms/emit need mongoose/socket.io and are proven live in S8.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SKILL = path.join(import.meta.dirname, '..');
const FIXTURE = path.join(SKILL, 'fixtures', 'fake-server.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let portBase = 26000 + (process.pid % 400);
const nextPort = () => ++portBase;
async function waitFor(fn, what, timeoutMs = 20000) {
  const t0 = Date.now();
  for (;;) {
    const v = await Promise.resolve().then(fn).catch(() => undefined);
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error('timeout: ' + what);
    await sleep(150);
  }
}
const readState = (dir) => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')); } catch { return null; } };
const readLines = (dir, f) => { try { return fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const control = async (port, ep, body) => (await fetch(`http://127.0.0.1:${port}${ep}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) })).json();

test('wrap / watch / health / profile / coverage / heap through the connector', { timeout: 120000 }, async (t) => {
  const appPort = nextPort(), inspectPort = nextPort(), controlPort = nextPort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'srvdt-extras-'));
  const env = { ...process.env, FIX_PORT: String(appPort), NODE_OPTIONS: `--inspect-port=${inspectPort}`, DOPPLER_CONFIG: 'development' };
  const fixture = spawn(process.execPath, [FIXTURE], { env, stdio: 'ignore' });
  const connEnv = { ...process.env, SRVDT_APP_PORT: String(appPort), SRVDT_INSPECT_PORT: String(inspectPort), SRVDT_CONTROL_PORT: String(controlPort), SRVDT_DIR: dir, SRVDT_EXPECT_CWD: '' };
  const out = fs.openSync(path.join(dir, 'c.log'), 'a');
  const connector = spawn(process.execPath, [path.join(SKILL, 'connector.mjs')], { env: connEnv, stdio: ['ignore', out, out] });
  t.after(() => { try { fixture.kill(); } catch {} try { connector.kill(); } catch {} });

  await waitFor(async () => (await fetch(`http://127.0.0.1:${appPort}/hello`)).ok, 'fixture up');
  await waitFor(() => { const s = readState(dir); return s?.connected && s.guard?.allowed ? s : null; }, 'attached');
  await waitFor(async () => (await control(controlPort, '/state', {})).shim ? true : null, 'shim ready');

  // --- wrap: trace __svc.fetchThing calls
  const w = await control(controlPort, '/wrap', { action: 'add', expr: 'globalThis.__svc.fetchThing', label: 'svc.fetchThing' });
  assert.ok(!w.error, JSON.stringify(w));
  assert.equal(typeof w.id, 'number');
  await control(controlPort, '/eval', { expr: 'globalThis.__svc.fetchThing(7)' });
  const ev = await waitFor(() => { const e = readLines(dir, 'events.jsonl').filter((r) => r.ch === 'wrap' && r.label === 'svc.fetchThing'); return e.length ? e : null; }, 'wrap event');
  assert.equal(ev[0].event, 'return');
  assert.deepEqual(ev[0].args, [7]);
  assert.deepEqual(ev[0].ret, { id: 7, ok: true });
  assert.ok(ev[0].ms >= 10, 'async timed');
  // unwrap
  const off = await control(controlPort, '/wrap', { action: 'off', id: w.id });
  assert.ok(!off.error, JSON.stringify(off));

  // --- watch: __counter changes as the fixture ticks
  const wa = await control(controlPort, '/watch', { action: 'add', id: 'cnt', expr: 'globalThis.__counter', interval: 100 });
  assert.ok(!wa.error, JSON.stringify(wa));
  const watchEvents = await waitFor(() => { const e = readLines(dir, 'events.jsonl').filter((r) => r.ch === 'watch' && r.id === 'cnt'); return e.length >= 2 ? e : null; }, 'watch changes', 8000);
  assert.ok(watchEvents[1].value > watchEvents[0].value, 'counter increased across emits');
  await control(controlPort, '/watch', { action: 'rm', id: 'cnt' });

  // --- health
  const state = await control(controlPort, '/state', {});
  assert.ok(state.shim.watches !== undefined);
  const health = await control(controlPort, '/eval', { expr: 'globalThis.__srvdt.healthSnapshot()' });
  const h = health.result?.result?.value;
  assert.ok(h.mem.rss > 0 && h.eventLoop.p50Ms >= 0 && h.uptimeSec > 0);

  // --- profile: burn CPU in /work, expect samples
  await control(controlPort, '/profile', { action: 'start', interval: 100 });
  for (let i = 0; i < 5; i++) await fetch(`http://127.0.0.1:${appPort}/work`);
  const prof = await control(controlPort, '/profile', { action: 'stop' });
  assert.ok(!prof.error, JSON.stringify(prof));
  assert.ok(prof.samples > 0, 'captured samples: ' + prof.samples);
  assert.ok(fs.existsSync(prof.file));
  const profData = JSON.parse(fs.readFileSync(prof.file, 'utf8'));
  assert.ok(profData.nodes.some((n) => n.callFrame?.functionName === 'compute'), 'compute is in the profile');

  // --- coverage
  const cs = await control(controlPort, '/coverage', { action: 'start' });
  assert.ok(!cs.error, JSON.stringify(cs));
  await fetch(`http://127.0.0.1:${appPort}/work`);
  const cov = await control(controlPort, '/coverage', { action: 'stop' });
  assert.ok(!cov.error && cov.scripts > 0, JSON.stringify(cov));
  assert.ok(fs.existsSync(cov.file));

  // --- heap snapshot
  const heap = await control(controlPort, '/heap', { action: 'snapshot' });
  assert.ok(!heap.error, JSON.stringify(heap));
  assert.ok(heap.bytes > 1000, 'snapshot has content');
  assert.ok(fs.existsSync(heap.file));

  // --- wrap intent persists across a restart (re-applied on re-attach)
  await control(controlPort, '/wrap', { action: 'add', expr: 'globalThis.__svc.compute', label: 'svc.compute' });
  fixture.kill();
  await waitFor(() => { const s = readState(dir); return s && !s.connected ? true : null; }, 'detach');
  const fixture2 = spawn(process.execPath, [FIXTURE], { env, stdio: 'ignore' });
  t.after(() => { try { fixture2.kill(); } catch {} });
  await waitFor(async () => (await fetch(`http://127.0.0.1:${appPort}/hello`)).ok, 'fixture2 up');
  await waitFor(() => { const s = readState(dir); return s?.connected ? s : null; }, 're-attach');
  await waitFor(async () => (await control(controlPort, '/state', {})).shim ? true : null, 'shim re-injected');
  await sleep(500);
  const before = readLines(dir, 'events.jsonl').filter((r) => r.label === 'svc.compute').length;
  await fetch(`http://127.0.0.1:${appPort}/work`);
  const after = await waitFor(() => { const n = readLines(dir, 'events.jsonl').filter((r) => r.label === 'svc.compute').length; return n > before ? n : null; }, 'wrap re-applied after restart');
  assert.ok(after > before, 'wrap fired after restart → intent persisted');
});
