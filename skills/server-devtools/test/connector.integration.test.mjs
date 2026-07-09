// End-to-end connector tests against a scratch Node server: real SIGUSR1 attach,
// real CDP session, real env guard, real tap capture. Serialized into one test
// because the inspector port (9229) is a machine-wide singleton.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const DIR = path.join(import.meta.dirname, '..');
const FIXTURES = path.join(import.meta.dirname, 'fixtures');
const RUNTIME = path.join(import.meta.dirname, '.tmp-runtime');
const TARGET_PORT = 43210;
const CONTROL_PORT = 18098;
// Private inspect port: --inspect-port picks where SIGUSR1 will open the inspector
// WITHOUT activating it, keeping the SIGUSR1 flow honest while leaving the machine-wide
// default 9229 alone (the real dev server may own it).
const INSPECT_PORT = 45229;
const ATTACH_TIMEOUT_MS = 15000;
const CAPTURE_SETTLE_MS = 700;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const readLines = (f) => {
  try { return fs.readFileSync(path.join(RUNTIME, f), 'utf8').split('\n').filter(Boolean).map(JSON.parse); }
  catch { return []; }
};

async function control(endpoint, body) {
  const res = await fetch(`http://127.0.0.1:${CONTROL_PORT}${endpoint}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}),
  });
  return res.json();
}

function spawnScratch(dopplerConfig) {
  const child = spawn(process.execPath, [`--inspect-port=${INSPECT_PORT}`, path.join(FIXTURES, 'scratch-server.mjs')], {
    cwd: FIXTURES,
    env: { ...process.env, PORT: String(TARGET_PORT), DOPPLER_CONFIG: dopplerConfig },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return child;
}
async function waitForScratch() {
  for (let i = 0; i < 50; i++) {
    try { await fetch(`http://127.0.0.1:${TARGET_PORT}/`); return; } catch { await sleep(100); }
  }
  throw new Error('scratch server never came up');
}
async function waitForGuard(pred) {
  const deadline = Date.now() + ATTACH_TIMEOUT_MS;
  let last;
  while (Date.now() < deadline) {
    last = await control('/guard').catch(() => null);
    if (last && pred(last)) return last;
    await sleep(250);
  }
  throw new Error('guard never reached expected state; last=' + JSON.stringify(last));
}

test('connector end-to-end: attach, guard, capture, restart, fail-closed, recover', async () => {
  fs.rmSync(RUNTIME, { recursive: true, force: true });
  fs.mkdirSync(RUNTIME, { recursive: true });
  let scratch = spawnScratch('development');
  let connector;
  try {
    await waitForScratch();
    connector = spawn(process.execPath, [path.join(DIR, 'connector.mjs')], {
      env: {
        ...process.env,
        TARGET_PORT: String(TARGET_PORT), CONTROL_PORT: String(CONTROL_PORT),
        INSPECT_PORT: String(INSPECT_PORT), RUNTIME_DIR: RUNTIME, SERVER_DIR: FIXTURES,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    // (a) SIGUSR1 attach + dev verdict + eval
    let guard = await waitForGuard(g => g.connected && g.verdict === 'dev');
    assert.equal(guard.verdict, 'dev');
    assert.match(guard.env, /^dev/);
    const two = await control('/eval', { expr: '1 + 1' });
    assert.equal(two.result.result.value, 2);

    // (b) console capture: consoleAPICalled + stdout tee, deduped to one row
    await control('/eval', { expr: "console.log('dedupe-marker-123')" });
    await sleep(CAPTURE_SETTLE_MS);
    const consoleRows = readLines('console.jsonl').filter(r => (r.text || '').includes('dedupe-marker-123'));
    assert.equal(consoleRows.length, 1, `expected 1 deduped row, got ${consoleRows.length}`);
    // raw stdout (no console.*) is still captured
    await fetch(`http://127.0.0.1:${TARGET_PORT}/raw`);
    await sleep(CAPTURE_SETTLE_MS);
    assert.ok(readLines('console.jsonl').some(r => (r.text || '').includes('raw-stdout-line')));

    // (c) HTTP taps: inbound + outbound
    await fetch(`http://127.0.0.1:${TARGET_PORT}/out`);
    await sleep(CAPTURE_SETTLE_MS);
    const net = readLines('net.jsonl');
    assert.ok(net.some(r => r.tap === 'http.in' && r.url === '/out' && r.status === 200), 'inbound /out captured');
    assert.ok(net.some(r => r.tap === 'http.out' && (r.url || '').includes('/pong')), 'outbound fetch captured');

    // (e2) nodemon-style restart, same env → auto re-attach + re-inject
    scratch.kill('SIGTERM');
    await sleep(300);
    scratch = spawnScratch('development');
    await waitForScratch();
    await waitForGuard(g => g.connected && g.verdict === 'dev');
    await control('/eval', { expr: "console.log('after-restart-marker')" });
    await sleep(CAPTURE_SETTLE_MS);
    assert.ok(readLines('console.jsonl').some(r => (r.text || '').includes('after-restart-marker')), 're-injected after restart');

    // (d) fail-closed: same server, prod doppler config → guarded, refuses, no capture
    scratch.kill('SIGTERM');
    await sleep(300);
    scratch = spawnScratch('prd');
    await waitForScratch();
    guard = await waitForGuard(g => g.verdict === 'guarded');
    assert.equal(guard.env, 'prd');
    assert.equal(guard.connected, false, 'parked — detached from non-dev target');
    const refused = await control('/eval', { expr: '1+1' });
    assert.match(String(refused.error), /guarded/i);
    const netCountWhileGuarded = readLines('net.jsonl').length;
    await fetch(`http://127.0.0.1:${TARGET_PORT}/`);
    await sleep(CAPTURE_SETTLE_MS);
    assert.equal(readLines('net.jsonl').length, netCountWhileGuarded, 'no capture while guarded');

    // (e) back to dev + /resume → un-parks, attaches, captures
    scratch.kill('SIGTERM');
    await sleep(300);
    scratch = spawnScratch('development');
    await waitForScratch();
    await control('/resume');
    await waitForGuard(g => g.connected && g.verdict === 'dev');
    await control('/eval', { expr: "console.log('recovered-marker')" });
    await sleep(CAPTURE_SETTLE_MS);
    assert.ok(readLines('console.jsonl').some(r => (r.text || '').includes('recovered-marker')));
  } finally {
    try { connector?.kill('SIGTERM'); } catch {}
    try { scratch?.kill('SIGTERM'); } catch {}
    await sleep(200);
  }
});
