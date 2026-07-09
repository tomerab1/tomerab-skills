// End-to-end CLI: run the REAL devtools.mjs binary against a scratch fixture server,
// proving the CLI↔connector wiring for the core verbs (start/status/eval/net/console/
// db-guarded/req replay/health). Detailed behavior is covered by the unit + connector
// tests; this guards the command surface itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SKILL = path.join(import.meta.dirname, '..');
const CLI = path.join(SKILL, 'devtools.mjs');
const FIXTURE = path.join(SKILL, 'fixtures', 'fake-server.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let portBase = 23000 + (process.pid % 500);
const nextPort = () => ++portBase;

async function waitFor(fn, what, timeoutMs = 20000) {
  const t0 = Date.now();
  for (;;) {
    const v = await Promise.resolve().then(fn).catch(() => undefined);
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error('timeout: ' + what);
    await sleep(200);
  }
}

test('CLI drives the core verbs against a real fixture', { timeout: 120000 }, async (t) => {
  const appPort = nextPort(), inspectPort = nextPort(), controlPort = nextPort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'srvdt-cli-'));
  const env = { ...process.env, SRVDT_DIR: dir, SRVDT_APP_PORT: String(appPort), SRVDT_INSPECT_PORT: String(inspectPort), SRVDT_CONTROL_PORT: String(controlPort), SRVDT_EXPECT_CWD: '', NO_COLOR: '1' };
  delete env.DOPPLER_CONFIG; delete env.NODE_ENV;
  const cli = (...args) => execFileSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8' });

  const fixtureEnv = { ...env, FIX_PORT: String(appPort), NODE_OPTIONS: `--inspect-port=${inspectPort}`, DOPPLER_CONFIG: 'development' };
  const fixture = spawn(process.execPath, [FIXTURE], { env: fixtureEnv, stdio: 'ignore' });
  t.after(() => { try { cli('stop'); } catch {} try { fixture.kill(); } catch {} });

  await waitFor(async () => (await fetch(`http://127.0.0.1:${appPort}/hello`)).ok, 'fixture up');

  // start → status shows attached + dev env
  const started = cli('start');
  assert.match(started, /started connector/);
  const status = await waitFor(() => { const s = cli('status'); return /attached:   yes/.test(s) ? s : null; }, 'attached');
  assert.match(status, /env:        development/);

  // eval with await
  assert.match(cli('eval', 'await Promise.resolve(globalThis.__answer)'), /42/);

  // default taps auto-on: hit an endpoint, see it in `net`
  await fetch(`http://127.0.0.1:${appPort}/hello`);
  const net = await waitFor(() => { const s = cli('net', '--dir', 'in', '--tail', '10'); return /\/hello/.test(s) ? s : null; }, 'net capture');
  assert.match(net, /#r\d+/);           // stable id for req replay
  assert.match(net, /GET/);

  // console captures the fixture's ticks (stdout tee path)
  const con = await waitFor(() => { const s = cli('console', '--grep', 'tick', '--tail', '5'); return /tick/.test(s) ? s : null; }, 'console capture');
  assert.match(con, /tick/);

  // req replay produces a curl for the captured GET
  const idMatch = cli('net', '--dir', 'in', '--tail', '10', '--json').split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((r) => r.url?.includes('/hello'));
  const replay = cli('req', 'replay', idMatch.id);
  assert.match(replay, /^curl -X GET/m);
  assert.match(replay, /\/hello/);

  // health snapshot
  const health = cli('health');
  assert.match(health, /event loop:/);
  assert.match(health, /memory:/);

  // probe reports capabilities
  const probe = cli('probe');
  assert.match(probe, /await in eval/);
  assert.match(probe, /queryObjects/);
});

test('CLI refuses mutating replay on guarded (non-dev) env', { timeout: 60000 }, async (t) => {
  const appPort = nextPort(), inspectPort = nextPort(), controlPort = nextPort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'srvdt-cli-guard-'));
  const env = { ...process.env, SRVDT_DIR: dir, SRVDT_APP_PORT: String(appPort), SRVDT_INSPECT_PORT: String(inspectPort), SRVDT_CONTROL_PORT: String(controlPort), SRVDT_EXPECT_CWD: '', NO_COLOR: '1' };
  delete env.DOPPLER_CONFIG; delete env.NODE_ENV;
  const cli = (...args) => execFileSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8' });
  const fixtureEnv = { ...env, FIX_PORT: String(appPort), NODE_OPTIONS: `--inspect-port=${inspectPort}` }; // NO doppler → unknown → guarded
  const fixture = spawn(process.execPath, [FIXTURE], { env: fixtureEnv, stdio: 'ignore' });
  t.after(() => { try { cli('stop'); } catch {} try { fixture.kill(); } catch {} });

  await waitFor(async () => (await fetch(`http://127.0.0.1:${appPort}/hello`)).ok, 'fixture up');
  cli('start');
  const status = await waitFor(() => { const s = cli('status'); return /GUARDED/.test(s) ? s : null; }, 'guarded');
  assert.match(status, /env:        unknown.*GUARDED/s);
  // eval refused with the escape-hatch hint
  assert.match(cli('eval', '1+1'), /guarded/i);
  assert.match(cli('eval', '1+1'), /--allow-env/);
});
