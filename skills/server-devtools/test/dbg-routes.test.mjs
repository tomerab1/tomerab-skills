// Integration: routes table + dbg break-route + a real breakpoint HIT + frame eval,
// driven through the connector against a REAL Express app fixture. Skips gracefully if
// express isn't resolvable (keeps the suite green off Tomer's machine).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SKILL = path.join(import.meta.dirname, '..');
const EXPRESS = ['/Users/tomerab/documents/server/node_modules/express/index.js']
  .find((p) => { try { return fs.existsSync(p); } catch { return false; } });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let portBase = 24000 + (process.pid % 500);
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
const readState = (dir) => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')); } catch { return null; } };
const control = async (port, ep, body) => (await fetch(`http://127.0.0.1:${port}${ep}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) })).json();

test('routes + break-route hit + frame eval on a real Express app', { skip: !EXPRESS ? 'express not resolvable' : false, timeout: 120000 }, async (t) => {
  const appPort = nextPort(), inspectPort = nextPort(), controlPort = nextPort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'srvdt-dbg-'));
  const env = { ...process.env, FIX_PORT: String(appPort), EXPRESS_PATH: EXPRESS, NODE_OPTIONS: `--inspect-port=${inspectPort}`, DOPPLER_CONFIG: 'development' };
  const fixture = spawn(process.execPath, [path.join(SKILL, 'fixtures', 'express-server.mjs')], { env, stdio: 'ignore' });
  const connEnv = { ...process.env, SRVDT_APP_PORT: String(appPort), SRVDT_INSPECT_PORT: String(inspectPort), SRVDT_CONTROL_PORT: String(controlPort), SRVDT_DIR: dir, SRVDT_EXPECT_CWD: '' };
  const out = fs.openSync(path.join(dir, 'c.log'), 'a');
  const connector = spawn(process.execPath, [path.join(SKILL, 'connector.mjs')], { env: connEnv, stdio: ['ignore', out, out] });
  t.after(() => { try { fixture.kill(); } catch {} try { connector.kill(); } catch {} });

  await waitFor(async () => (await fetch(`http://127.0.0.1:${appPort}/health`)).ok, 'express up');
  await waitFor(() => { const s = readState(dir); return s?.connected && s.guard?.allowed ? s : null; }, 'attached');

  // routes table
  const routes = await control(controlPort, '/routes', {});
  assert.ok(!routes.error, JSON.stringify(routes));
  const paths = routes.routes.map((r) => r.path);
  assert.ok(paths.includes('/health'), JSON.stringify(paths));
  assert.ok(paths.includes('/api/v2/users'), JSON.stringify(paths));
  const lessons = routes.routes.find((r) => r.path === '/api/v2/lessons');
  assert.equal(lessons.methods, 'POST');
  assert.match(lessons.handler, /createLesson/);

  // break-route on POST /api/v2/lessons
  const br = await control(controlPort, '/dbg', { action: 'breakRoute', method: 'POST', path: '/api/v2/lessons' });
  assert.ok(!br.error, JSON.stringify(br));
  assert.equal(br.handler, 'createLesson');
  assert.ok(br.line > 0);

  // fire the route (don't await — it will block at the breakpoint), then confirm PAUSED
  fetch(`http://127.0.0.1:${appPort}/api/v2/lessons`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Hooked' }) }).catch(() => {});
  const paused = await waitFor(() => { const s = readState(dir); return s?.paused ? s.paused : null; }, 'breakpoint hit');
  assert.match(paused.frames[0].fn, /createLesson/);

  // frame eval sees the handler's local scope (req.body) — the whole point
  const fe = await control(controlPort, '/dbg', { action: 'frameEval', frame: 0, expr: 'req.body.title' });
  assert.equal(fe.result?.result?.value, 'Hooked', JSON.stringify(fe));

  // resume
  await control(controlPort, '/dbg', { action: 'resume' });
  await waitFor(() => { const s = readState(dir); return s && !s.paused ? true : null; }, 'resumed');
});
