// Connector integration tests: spawn a real scratch Node process as "the server",
// spawn the real connector, and exercise the full flow — pid discovery on the app
// port, SIGUSR1 inspector activation, env-guard classification, shim injection,
// capture streams, control-channel commands, and nodemon-style restart re-attach.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SKILL = path.join(import.meta.dirname, '..');
const FIXTURE = path.join(import.meta.dirname, '..', 'fixtures', 'fake-server.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let portBase = 21000 + (process.pid % 1000);
const nextPort = () => ++portBase;

async function waitFor(fn, what, timeoutMs = 15000) {
  const t0 = Date.now();
  for (;;) {
    const v = await Promise.resolve().then(fn).catch(() => undefined);
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error('timeout waiting for ' + what);
    await sleep(200);
  }
}

function spawnFixture(appPort, inspectPort, envExtra = {}) {
  // strip signals so each test controls the guard's inputs exactly
  const env = { ...process.env, FIX_PORT: String(appPort), NODE_OPTIONS: `--inspect-port=${inspectPort}`, ...envExtra };
  delete env.DOPPLER_CONFIG; delete env.DOPPLER_ENVIRONMENT; delete env.NODE_ENV;
  Object.assign(env, envExtra);
  const child = spawn(process.execPath, [FIXTURE], { env, stdio: 'ignore' });
  return child;
}

function spawnConnector({ appPort, inspectPort, controlPort, dir, envExtra = {} }) {
  fs.mkdirSync(dir, { recursive: true });
  const env = {
    ...process.env,
    SRVDT_APP_PORT: String(appPort), SRVDT_INSPECT_PORT: String(inspectPort),
    SRVDT_CONTROL_PORT: String(controlPort), SRVDT_DIR: dir, SRVDT_EXPECT_CWD: '',
    ...envExtra,
  };
  const out = fs.openSync(path.join(dir, 'connector-test.log'), 'a');
  return spawn(process.execPath, [path.join(SKILL, 'connector.mjs')], { env, stdio: ['ignore', out, out] });
}

const readState = (dir) => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')); } catch { return null; } };
const readLines = (dir, f) => { try { return fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const control = async (port, ep, body) => (await fetch(`http://127.0.0.1:${port}${ep}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) })).json();

test('attach via SIGUSR1 + guard(dev) + eval + await + tap + capture + restart re-attach', { timeout: 120000 }, async (t) => {
  const appPort = nextPort(), inspectPort = nextPort(), controlPort = nextPort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'srvdt-'));
  let fixture = spawnFixture(appPort, inspectPort, { DOPPLER_CONFIG: 'development' });
  const connector = spawnConnector({ appPort, inspectPort, controlPort, dir });
  t.after(() => { try { fixture.kill(); } catch {} try { connector.kill(); } catch {} });

  await waitFor(async () => (await fetch(`http://127.0.0.1:${appPort}/hello`)).ok, 'fixture up');

  // attach: pid found on app port, SIGUSR1 sent, inspector connected, guard classified
  const st = await waitFor(() => { const s = readState(dir); return s?.connected && s.guard ? s : null; }, 'connector attached');
  assert.equal(st.guard.allowed, true, JSON.stringify(st.guard));
  assert.equal(st.guard.env, 'development');
  assert.equal(st.guard.source, 'doppler');

  // eval in the server's global scope
  const ev = await control(controlPort, '/eval', { expr: 'globalThis.__answer' });
  assert.equal(ev.result?.result?.value, 42, JSON.stringify(ev));

  // await works (V8 honors awaitPromise + replMode fallback for bare top-level await)
  const aw = await control(controlPort, '/eval', { expr: 'await Promise.resolve(6 * 7)' });
  assert.equal(aw.result?.result?.value, 42, JSON.stringify(aw));

  // async-IIFE also unwraps (regression: replMode broke this, returning {} not the value)
  const iife = await control(controlPort, '/eval', { expr: '(async()=>{ return 6 * 7 })()' });
  assert.equal(iife.result?.result?.value, 42, JSON.stringify(iife));

  // console capture: fixture ticks console.log every 500ms
  await waitFor(() => readLines(dir, 'console.jsonl').some((r) => /tick/.test(r.text)) || null, 'console captured');

  // enable the inbound HTTP tap over the control channel, then traffic appears in net.jsonl
  const tapRes = await control(controlPort, '/tap', { name: 'httpIn', action: 'on' });
  assert.ok(!tapRes.error, JSON.stringify(tapRes));
  await fetch(`http://127.0.0.1:${appPort}/hello`);
  await waitFor(() => readLines(dir, 'net.jsonl').some((r) => r.dir === 'in' && r.url?.includes('/hello')) || null, 'inbound capture');

  // outbound tap too (fixture /out fetches itself)
  await control(controlPort, '/tap', { name: 'httpOut', action: 'on' });
  await fetch(`http://127.0.0.1:${appPort}/out`);
  await waitFor(() => readLines(dir, 'net.jsonl').some((r) => r.dir === 'out' && r.url?.includes('/hello')) || null, 'outbound capture');

  // nodemon-style restart: kill the server, bring up a NEW pid on the same port —
  // the connector must re-discover, re-signal, re-attach, and re-inject tap intent.
  fixture.kill();
  await waitFor(() => { const s = readState(dir); return s && !s.connected ? true : null; }, 'detach noticed');
  fixture = spawnFixture(appPort, inspectPort, { DOPPLER_CONFIG: 'development' });
  await waitFor(async () => (await fetch(`http://127.0.0.1:${appPort}/hello`)).ok, 'fixture back up');
  await waitFor(() => { const s = readState(dir); return s?.connected ? s : null; }, 're-attached');
  const before = readLines(dir, 'net.jsonl').length;
  await sleep(600); // give tap re-injection a beat
  await fetch(`http://127.0.0.1:${appPort}/hello`);
  await waitFor(() => (readLines(dir, 'net.jsonl').length > before && readLines(dir, 'net.jsonl').slice(before).some((r) => r.dir === 'in')) || null, 'capture after restart');
});

test('guard fails closed: unknown env → guarded, commands refuse, no shim', { timeout: 60000 }, async (t) => {
  const appPort = nextPort(), inspectPort = nextPort(), controlPort = nextPort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'srvdt-guarded-'));
  const fixture = spawnFixture(appPort, inspectPort); // NO doppler / NODE_ENV signals
  const connector = spawnConnector({ appPort, inspectPort, controlPort, dir });
  t.after(() => { try { fixture.kill(); } catch {} try { connector.kill(); } catch {} });

  await waitFor(async () => (await fetch(`http://127.0.0.1:${appPort}/hello`)).ok, 'fixture up');
  const st = await waitFor(() => { const s = readState(dir); return s?.guard ? s : null; }, 'guard classified');
  assert.equal(st.guard.allowed, false);
  assert.equal(st.guard.env, 'unknown');

  const ev = await control(controlPort, '/eval', { expr: '1+1' });
  assert.match(ev.error || '', /guarded/i);
  assert.match(ev.error || '', /--allow-env/);
  const tp = await control(controlPort, '/tap', { name: 'httpIn', action: 'on' });
  assert.match(tp.error || '', /guarded/i);

  // no shim was injected
  assert.equal(readLines(dir, 'net.jsonl').length, 0);
});

test('explicit approval (--allow-env): read commands work, mutating stays blocked', { timeout: 60000 }, async (t) => {
  const appPort = nextPort(), inspectPort = nextPort(), controlPort = nextPort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'srvdt-allow-'));
  const fixture = spawnFixture(appPort, inspectPort, { DOPPLER_CONFIG: 'prd' });
  const connector = spawnConnector({ appPort, inspectPort, controlPort, dir, envExtra: { SRVDT_ALLOW_ENV: 'prd' } });
  t.after(() => { try { fixture.kill(); } catch {} try { connector.kill(); } catch {} });

  await waitFor(async () => (await fetch(`http://127.0.0.1:${appPort}/hello`)).ok, 'fixture up');
  const st = await waitFor(() => { const s = readState(dir); return s?.connected && s.guard ? s : null; }, 'attached');
  assert.equal(st.guard.allowed, false);
  assert.equal(st.guard.approved, true);

  // reads allowed
  const ev = await control(controlPort, '/eval', { expr: 'globalThis.__answer' });
  assert.equal(ev.result?.result?.value, 42, JSON.stringify(ev));

  // mutating hard-blocked (sock emit is the canonical mutating route)
  const em = await control(controlPort, '/sock', { action: 'emit', to: 'room1', event: 'x', args: [] });
  assert.match(em.error || '', /blocked|non-dev/i);
});
