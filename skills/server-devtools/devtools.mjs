#!/usr/bin/env node
// server-devtools CLI: launches/queries the connector and drives the local Node
// server's V8 CDP session over the connector's control channel (never a competing
// session). Agent-first: one-shot commands, compact grep-able output, --json on every
// view. Zero deps — Node 22 built-ins.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { tfmt, pad, humanSize } from './lib/util.mjs';
import { colors } from './lib/sockfmt.mjs';
import { applyFilters } from './lib/filters.mjs';
import { explainPlanFor, buildCurl, groupErrors, routesExpr, topFramesFromProfile } from './lib/server-cmds.mjs';

const DIR = import.meta.dirname;
const RUNTIME = process.env.RUNTIME_DIR || path.join(DIR, '.runtime');
const P = (f) => path.join(RUNTIME, f);
const C = colors(process.stdout.isTTY && !process.env.NO_COLOR);

const CONFIG = {
  targetPort: +(process.env.TARGET_PORT || 1234),
  serverDir: process.env.SERVER_DIR || path.join(os.homedir(), 'documents/server'),
  defaultTail: 50,
  watchPollMs: 300,
  profileReplayDefault: 3,
  topFrames: 15,
};
const FILES = { console: 'console.jsonl', net: 'net.jsonl', sock: 'sock.jsonl', db: 'db.jsonl', traces: 'traces.jsonl' };
const GREP_FIELDS = { console: ['text', 'src'], net: ['url', 'route', 'host'], db: ['coll', 'method', 'args'], sock: ['event', 'sid', 'data'] };
const SOCK_GLYPH = { in: '↓', out: '↑' };

// ---- process + io helpers ---------------------------------------------------------
const readPid = () => { try { return +fs.readFileSync(P('connector.pid'), 'utf8'); } catch { return 0; } };
const isAlive = (pid = readPid()) => { try { process.kill(pid, 0); return !!pid; } catch { return false; } };
const readState = () => { try { return JSON.parse(fs.readFileSync(P('state.json'), 'utf8')); } catch { return null; } };
const readRows = (stream) => { try { return fs.readFileSync(P(FILES[stream]), 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const asJson = (v) => JSON.stringify(v, null, 2);

async function control(endpoint, body) {
  const st = readState();
  if (!isAlive() || !st?.controlPort) throw new Error('connector not running — `node devtools.mjs start`');
  const resp = await fetch(`http://127.0.0.1:${st.controlPort}${endpoint}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}),
  });
  return resp.json();
}
/** Eval an expression in the server and return its value, or throw a friendly error. */
async function evalValue(expr) {
  const j = await control('/eval', { expr });
  if (j.error) throw new Error(j.error);
  if (j.result?.exceptionDetails) throw new Error(j.result.exceptionDetails.exception?.description || 'eval exception');
  return j.result?.result?.value;
}
/**
 * Find live instances of a class by prototype, then map them to a value in-process
 * via callFunctionOn — one round-trip for the whole set. Returns the mapped array,
 * or throws. `mapFn` is a function body string: `this` is the instances Array.
 */
async function queryMapped(prototypeExpr, mapFn) {
  const proto = await control('/cdp', { method: 'Runtime.evaluate', params: { expression: prototypeExpr, returnByValue: false } });
  const protoId = proto.result?.result?.objectId;
  if (!protoId) throw new Error('prototype not reachable');
  const q = await control('/cdp', { method: 'Runtime.queryObjects', params: { prototypeObjectId: protoId } });
  control('/cdp', { method: 'Runtime.releaseObject', params: { objectId: protoId } }).catch(() => {});
  const arrId = q.result?.objects?.objectId;
  if (!arrId) throw new Error('queryObjects returned nothing');
  const mapped = await control('/cdp', { method: 'Runtime.callFunctionOn', params: { objectId: arrId, functionDeclaration: `function () { ${mapFn} }`, returnByValue: true } });
  control('/cdp', { method: 'Runtime.releaseObject', params: { objectId: arrId } }).catch(() => {});
  if (mapped.error || mapped.result?.exceptionDetails) throw new Error(mapped.error || 'map failed');
  return mapped.result.result.value;
}

/** Express route discovery independent of the (possibly closure-hidden) app instance. */
const EXPRESS_ROUTE_PROTO = `Object.values(process.getBuiltinModule('node:module')._cache).find(m => m && m.id && m.id.endsWith('/express/lib/router/route.js')).exports.prototype`;
function routesViaQueryObjects() {
  return queryMapped(EXPRESS_ROUTE_PROTO,
    `return this.map(function (r) { return { path: r.path, methods: Object.keys(r.methods || {}).map(function (m) { return m.toUpperCase(); }) }; });`)
    .then(list => list.flatMap(r => r.methods.map(method => ({ method, path: r.path }))));
}

const isReadOnly = () => !!readState()?.readOnly;
function assertWritable(what) {
  if (isReadOnly()) throw new Error(`${what} is blocked in a non-dev (read-only) session — the guard forbids mutations outside dev`);
}

// ---- arg parsing -------------------------------------------------------------------
const argv = process.argv.slice(2);
const cmd = argv[0];
const flags = {}; const pos = [];
for (let i = 1; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--')) { const k = a.slice(2); const v = (argv[i + 1] && !argv[i + 1].startsWith('--')) ? argv[++i] : true; flags[k] = v; }
  else pos.push(a);
}
const tailN = () => +(flags.tail || CONFIG.defaultTail);
const out = (rows, render) => { if (flags.json) return console.log(asJson(rows)); if (!rows.length) return console.log('(no matching records)'); rows.forEach(render); };

// ---- render helpers ----------------------------------------------------------------
const rel = (t) => { const s = Math.round((Date.now() - t) / 1000); return s < 60 ? s + 's ago' : Math.round(s / 60) + 'm ago'; };
function renderRemote(v) {
  if (!v || v.type === 'undefined') return 'undefined';
  if (v.subtype === 'null') return 'null';
  if (v.type === 'function') return C.dim + 'ƒ ' + ((v.description || '').split('\n')[0].slice(0, 60)) + C.reset;
  if (v.type !== 'object') return v.value !== undefined ? (typeof v.value === 'string' ? v.value : JSON.stringify(v.value)) : (v.description ?? v.type);
  return v.description || v.className || 'Object';
}
async function printProps(objectId, indent, depth) {
  const r = await control('/cdp', { method: 'Runtime.getProperties', params: { objectId, ownProperties: true, generatePreview: true } });
  if (r.error) return console.log(indent + C.dim + '<' + r.error + '>' + C.reset);
  for (const p of (r.result.result || []).filter(p => p.enumerable !== false && p.value).slice(0, 200)) {
    console.log(`${indent}${C.tag}${p.name}${C.reset}: ${renderRemote(p.value)}`);
    if (p.value.objectId && depth > 1 && p.value.type === 'object' && p.value.subtype !== 'null') await printProps(p.value.objectId, indent + '  ', depth - 1);
    if (p.value.objectId) control('/cdp', { method: 'Runtime.releaseObject', params: { objectId: p.value.objectId } }).catch(() => {});
  }
}

// ---- live tail (shared by *watch commands) -----------------------------------------
async function follow(stream, filterFlags, render) {
  const file = P(FILES[stream]);
  const grepFields = GREP_FIELDS[stream];
  const pass = (r) => applyFilters([r], filterFlags, { grepFields }).length > 0;
  if (flags.tail) applyFilters(readRows(stream), filterFlags, { grepFields }).slice(-tailN()).forEach(render);
  console.log(`${C.dim}watching ${FILES[stream]} … (ctrl-C to stop)${C.reset}`);
  let offset = 0; try { offset = fs.statSync(file).size; } catch {}
  let buf = '';
  for (;;) {
    await sleep(CONFIG.watchPollMs);
    let size; try { size = fs.statSync(file).size; } catch { continue; }
    if (size < offset) { offset = 0; buf = ''; }
    if (size <= offset) continue;
    const fd = fs.openSync(file, 'r'); const b = Buffer.alloc(size - offset);
    fs.readSync(fd, b, 0, b.length, offset); fs.closeSync(fd); offset = size; buf += b.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      let r; try { r = JSON.parse(line); } catch { continue; }
      if (pass(r)) render(r);
    }
  }
}

// ---- commands ----------------------------------------------------------------------
const commands = {
  async start() {
    if (isAlive()) return console.log(`connector already running (pid ${readPid()})`);
    const env = { ...process.env };
    if (flags.bodies) env.CAPTURE_BODIES = '1';
    if (flags['allow-env'] && flags['allow-env'] !== true) env.ALLOW_ENV = flags['allow-env'];
    if (flags.port) env.TARGET_PORT = flags.port;
    fs.mkdirSync(RUNTIME, { recursive: true });
    const logFd = fs.openSync(P('connector.log'), 'a');
    const child = spawn(process.execPath, [path.join(DIR, 'connector.mjs')], { detached: true, stdio: ['ignore', logFd, logFd], env });
    fs.writeFileSync(P('connector.pid'), String(child.pid));
    child.unref();
    console.log(`started connector (pid ${child.pid})${flags.bodies ? ' +bodies' : ''}${env.ALLOW_ENV ? ` +allow-env=${env.ALLOW_ENV}` : ''}`);
    console.log('give it ~1s, then: node devtools.mjs status');
  },
  async stop() {
    const pid = readPid();
    if (!isAlive(pid)) return console.log('connector not running');
    // Restore the server's original functions before detaching (unless --keep-shim),
    // so we never leave a dev process instrumented behind us.
    if (!flags['keep-shim'] && readState()?.connected) {
      try { await evalValue('globalThis.__srvdt && globalThis.__srvdt.teardown()'); } catch {}
    }
    process.kill(pid, 'SIGTERM');
    console.log(`stopped connector (pid ${pid})${flags['keep-shim'] ? ' (shim left in place)' : ' (server restored)'}`);
  },
  async status() {
    const st = readState();
    console.log(`connector:  ${isAlive() ? 'running (pid ' + readPid() + ')' : 'NOT running'}`);
    if (!st) return;
    const verdictColor = st.verdict === 'dev' ? C.up : C.error;
    console.log(`env:        ${verdictColor}${st.env} (${st.verdict})${C.reset}${st.readOnly ? ' — READ-ONLY (mutations blocked)' : ''}`);
    if (st.verdict !== 'dev') console.log(`            ${C.dim}${st.reason}${C.reset}`);
    if (st.parked) console.log(`            ${C.error}PARKED${C.reset} — guarded target; restart with --allow-env after user approval, or fix the env`);
    console.log(`attached:   ${st.connected ? 'yes → pid ' + st.targetPid : 'no'} (target :${st.targetPort})`);
    const c = st.counts || {};
    console.log(`captured:   ${c.console || 0} console · ${c.net || 0} net · ${c.db || 0} db · ${c.sock || 0} sock · ${c.traces || 0} traces`);
    console.log(`taps:       ${Object.keys(st.taps || {}).join(', ') || '(none)'}`);
    if (st.wraps?.length) console.log(`wraps:      ${st.wraps.map(w => '#' + w.id + ' ' + w.target + (w.stale ? ' (stale)' : '')).join(', ')}`);
    if (st.watches?.length) console.log(`watches:    ${st.watches.map(w => '#' + w.id + ' ' + w.expr).join(', ')}`);
    console.log(`debugger:   pause-on-exception=${st.exceptionsMode}${st.paused ? `  ·  ${C.tag}PAUSED (${st.paused.reason})${C.reset}` : ''}`);
    console.log(`last event: ${st.lastEventTs ? rel(st.lastEventTs) : 'none yet'}`);
  },

  async console() {
    const rows = applyFilters(readRows('console'), flags, { grepFields: GREP_FIELDS.console }).slice(-tailN());
    if (flags.watch) return follow('console', flags, renderConsole);
    out(rows, renderConsole);
  },
  async errors() {
    const groups = groupErrors(readRows('console'), readRows('net'));
    if (flags.json) return console.log(asJson(groups));
    if (!groups.length) return console.log('(no errors captured)');
    for (const g of groups) console.log(`${C.error}${pad('×' + g.count, 5)}${C.reset} ${g.signature}\n      ${C.dim}${rel(g.first)} → ${rel(g.last)}${C.reset}`);
  },
  async net() {
    if (flags.watch) return follow('net', flags, renderNet);
    out(applyFilters(readRows('net'), flags, { grepFields: GREP_FIELDS.net }).slice(-tailN()), renderNet);
  },
  async db() {
    if (pos[0] === 'watch') return follow('db', flags, renderDb);
    if (pos[0] === 'explain') return this.dbExplain();
    out(applyFilters(readRows('db'), flags, { grepFields: GREP_FIELDS.db }).slice(-tailN()), renderDb);
  },
  async dbExplain() {
    const id = +pos[1];
    const rec = readRows('db').find(r => r.id === id);
    if (!rec) return console.log(`no captured query #${id} (see: db --tail)`);
    const verbosity = explainPlanFor(rec.method);
    const filter = JSON.stringify(rec.args && rec.args[0] ? rec.args[0] : (rec.args || {}));
    // Uses the connector's resolved mongoose handle. Write ops only ever run
    // queryPlanner (never applied); reads may run executionStats.
    const explainExpr = verbosity === 'executionStats'
      ? `globalThis.__srvdt.mods.mongoose.connection.db.collection(${JSON.stringify(rec.coll)}).${rec.method === 'aggregate' ? `aggregate(${filter})` : `find(${filter})`}.explain('executionStats').then(r => JSON.stringify(r.queryPlanner?.winningPlan || r))`
      : `globalThis.__srvdt.mods.mongoose.connection.db.command({ explain: { ${rec.method === 'find' ? 'find' : 'count'}: ${JSON.stringify(rec.coll)}, filter: ${filter} }, verbosity: 'queryPlanner' }).then(r => JSON.stringify(r.queryPlanner?.winningPlan || r))`;
    console.log(`${C.dim}explain(${verbosity}) on ${rec.coll}.${rec.method} ${filter}${C.reset}`);
    try {
      const plan = JSON.parse(await evalValue(explainExpr));
      const stage = plan.inputStage?.stage || plan.stage;
      const verdict = /COLLSCAN/.test(JSON.stringify(plan)) ? `${C.error}COLLSCAN (no index)${C.reset}` : `${C.up}indexed${C.reset}`;
      console.log(`verdict: ${verdict}  ·  winning stage: ${stage}`);
      console.log(asJson(plan));
    } catch (e) { console.log('explain failed:', e.message, '\n(is the db tap on and mongoose resolved?)'); }
  },
  async req() {
    if (pos[0] !== 'replay') return console.log('usage: req replay <id> [--exec]');
    const id = +pos[1];
    const rec = readRows('net').find(r => r.tap === 'http.in' && r.id === id);
    if (!rec) return console.log(`no captured inbound request #${id} (see: net --dir in --tail)`);
    if (rec.method !== 'GET' && rec.method !== 'HEAD') assertWritable(`replaying a ${rec.method} request`);
    const { line, argv: curlArgv, dropped } = buildCurl(rec, { port: CONFIG.targetPort });
    console.log(line);
    if (dropped.length) console.log(`${C.dim}(dropped redacted headers: ${dropped.join(', ')} — add them manually if needed)${C.reset}`);
    if (flags.exec) { try { console.log('\n' + execFileSync(curlArgv[0], curlArgv.slice(1), { encoding: 'utf8' })); } catch (e) { console.log('curl failed:', e.message); } }
  },
  async routes() {
    let routes = await routesViaQueryObjects().catch(() => null);
    if (!routes) { // fall back to walking a reachable Express app's router stack
      try { routes = JSON.parse(await evalValue(routesExpr())); } catch (e) { return console.log('routes failed:', e.message); }
    }
    if (routes.err) return console.log('routes error:', routes.err, '\n(is the server an Express app?)');
    routes = routes.map(r => ({ ...r, path: String(r.path) }));
    if (flags.grep) { const re = new RegExp(flags.grep, 'i'); routes = routes.filter(r => re.test(r.path) || re.test(r.method)); }
    routes.sort((a, b) => a.path.localeCompare(b.path));
    if (flags.json) return console.log(asJson(routes));
    if (!routes.length) return console.log('(no routes found)');
    for (const r of routes) console.log(`${pad(r.method, 6)} ${r.path}`);
    console.log(`${C.dim}${routes.length} routes${C.reset}`);
  },

  async sock() {
    const sub = pos[0];
    if (sub === 'watch') return follow('sock', flags, renderSock);
    if (sub === 'rooms') return this.sockRooms();
    if (sub === 'emit') return this.sockEmit();
    if (sub === 'on' || sub === 'off') { const j = await control('/tap', { name: 'sock', action: sub }); return console.log(`sock tap: ${sub} (${j.status || j.error})`); }
    out(applyFilters(readRows('sock'), flags, { grepFields: GREP_FIELDS.sock }).slice(-tailN()), renderSock);
  },
  async sockRooms() {
    // Needs a resolved io handle (run `resolve` once per session).
    const roomsExpr = `(function () { try {
      var io = (globalThis.__srvdt && globalThis.__srvdt.io) || null;
      if (!io) return JSON.stringify({ err: 'io handle not found — run: node devtools.mjs resolve' });
      var rooms = {}; io.sockets.adapter.rooms.forEach(function (set, name) { rooms[name] = Array.from(set); });
      return JSON.stringify({ rooms: rooms, clients: io.sockets.sockets.size });
    } catch (e) { return JSON.stringify({ err: String(e && e.message) }); } })()`;
    try {
      const r = JSON.parse(await evalValue(roomsExpr));
      if (r.err) return console.log('sock rooms:', r.err);
      if (flags.json) return console.log(asJson(r));
      console.log(`${r.clients} connected client(s)`);
      for (const [name, ids] of Object.entries(r.rooms)) console.log(`  ${C.tag}${name}${C.reset}  ${ids.length} member(s)  ${C.dim}${ids.slice(0, 5).join(', ')}${ids.length > 5 ? ' …' : ''}${C.reset}`);
    } catch (e) { console.log('sock rooms failed:', e.message); }
  },
  async sockEmit() {
    assertWritable('sock emit');
    const [target, event] = [pos[1], pos[2]];
    if (!target || !event) return console.log('usage: sock emit <room|sid> <event> [json]');
    const payload = pos.slice(3).join(' ') || '{}';
    const expr = `(function () { try {
      var io = globalThis.__srvdt && globalThis.__srvdt.io;
      if (!io) return 'io handle not found — run: sock resolve';
      io.to(${JSON.stringify(target)}).emit(${JSON.stringify(event)}, ${payload});
      return 'emitted';
    } catch (e) { return 'error: ' + (e && e.message); } })()`;
    console.log(await evalValue(expr));
  },
  async resolve() {
    // Find the live socket.io Server via queryObjects (it is class-based, so this works
    // even though the app hides it in a closure) and stash it on the shim namespace so
    // `sock rooms` / `sock emit` can reach it.
    try {
      const info = await queryMapped('globalThis.__srvdt.mods.sioServer.Server.prototype',
        `var io = this.find(function (s) { return s && s.sockets && s.sockets.adapter; });
         if (io) globalThis.__srvdt.io = io;
         return { found: !!io, instances: this.length, clients: io ? io.sockets.sockets.size : 0 };`);
      console.log(info.found ? `resolved io (${info.instances} Server instance(s), ${info.clients} client(s) connected)` : `no io Server instance found (${info.instances} candidates)`);
    } catch (e) { console.log('resolve failed:', e.message); }
  },

  async eval() {
    const expr = pos.join(' ') || (flags.expr !== true && flags.expr);
    if (!expr) return console.log('usage: eval "<js>"   (runs in global scope; await works)');
    if (isReadOnly()) console.log(`${C.dim}(read-only session — avoid mutating expressions)${C.reset}`);
    const j = await control('/eval', { expr }).catch(e => ({ error: e.message }));
    if (j.error) return console.log('Error:', j.error);
    const r = j.result || {};
    if (r.exceptionDetails) return console.log('Error:', r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    const v = r.result?.value;
    console.log(v !== undefined ? (typeof v === 'object' ? asJson(v) : String(v)) : (r.result?.description ?? 'undefined'));
  },
  async inspect() {
    const expr = pos.join(' ') || (flags.expr !== true && flags.expr);
    if (!expr) return console.log('usage: inspect "<expr>" [--depth N]');
    const ev = await control('/cdp', { method: 'Runtime.evaluate', params: { expression: `(${expr})`, returnByValue: false, generatePreview: true } });
    if (ev.error) return console.log('Error:', ev.error);
    if (ev.result.exceptionDetails) return console.log('Error:', ev.result.exceptionDetails.exception?.description || ev.result.exceptionDetails.text);
    const ro = ev.result.result;
    console.log(`${expr} = ${renderRemote(ro)}`);
    if (ro.objectId) { await printProps(ro.objectId, '  ', +(flags.depth || 1)); control('/cdp', { method: 'Runtime.releaseObject', params: { objectId: ro.objectId } }).catch(() => {}); }
  },
  async instances() {
    const ctor = pos.join(' ');
    if (!ctor) return console.log('usage: instances "<Constructor>"');
    const proto = await control('/cdp', { method: 'Runtime.evaluate', params: { expression: `(${ctor}).prototype`, returnByValue: false } });
    if (proto.error || !proto.result?.result?.objectId) return console.log('Error: could not get prototype of', ctor, proto.error || '');
    const q = await control('/cdp', { method: 'Runtime.queryObjects', params: { prototypeObjectId: proto.result.result.objectId } });
    control('/cdp', { method: 'Runtime.releaseObject', params: { objectId: proto.result.result.objectId } }).catch(() => {});
    if (q.error) return console.log('Runtime.queryObjects failed:', q.error);
    const arrId = q.result?.objects?.objectId;
    if (!arrId) return console.log('(no result)');
    const props = await control('/cdp', { method: 'Runtime.getProperties', params: { objectId: arrId, ownProperties: true, generatePreview: true } });
    const items = (props.result?.result || []).filter(p => /^\d+$/.test(p.name));
    console.log(`${items.length} live instance(s) of ${ctor}:`);
    items.slice(0, 50).forEach((p, i) => console.log(`  ${pad('#' + i, 4)} ${renderRemote(p.value)}`));
    control('/cdp', { method: 'Runtime.releaseObject', params: { objectId: arrId } }).catch(() => {});
  },
  async watch() {
    if (pos[0] === 'off') { const j = await control('/watch', { action: 'remove', id: pos[1] }); return console.log(j.error || j.status); }
    if (pos[0] === 'list') { const j = await control('/watch', { action: 'list' }); return console.log(j.watches?.length ? j.watches.map(w => `#${w.id} ${w.expr} (${w.intervalMs}ms)`).join('\n') : '(no watches)'); }
    const expr = pos.join(' ') || (flags.expr !== true && flags.expr);
    if (!expr) return console.log('usage: watch "<expr>" [--interval 2s]  ·  watch off <id>  ·  watch list');
    const intervalMs = parseDuration(flags.interval) || 2000;
    const j = await control('/watch', { action: 'add', expr, intervalMs });
    console.log(j.error ? 'Error: ' + j.error : `${j.status} — changes stream to: node devtools.mjs traces --watch`);
  },
  async wrap() {
    if (pos[0] === 'off') { const j = await control('/wrap', { action: 'remove', id: pos[1] }); return console.log(j.error || j.status); }
    if (pos[0] === 'list') { const j = await control('/wrap', { action: 'list' }); return console.log(j.wraps?.length ? j.wraps.map(w => `#${w.id} ${w.target}${w.stale ? ' (stale)' : ''}`).join('\n') : '(no wraps)'); }
    const target = pos.join(' ') || (flags.target !== true && flags.target);
    if (!target) return console.log('usage: wrap "<owner.method>"   e.g. wrap "userService.getUser"  ·  wrap off <id>  ·  wrap list');
    const j = await control('/wrap', { action: 'add', target });
    console.log(j.error ? 'Error: ' + j.error : `${j.status} — calls stream to: node devtools.mjs traces --watch`);
  },
  async traces() {
    if (flags.watch) return follow('traces', flags, renderTrace);
    out(applyFilters(readRows('traces'), flags, { grepFields: ['target', 'expr', 'event'] }).slice(-tailN()), renderTrace);
  },

  async dbg() {
    const sub = pos[0];
    if (sub === 'exceptions') { const j = await control('/dbg', { action: 'exceptions', mode: pos[1] || 'uncaught' }); return console.log(j.error ? 'Error: ' + j.error : `pause-on-exception: ${j.mode}`); }
    if (sub === 'resume' || sub === 'continue') return console.log((await control('/dbg', { action: 'resume' })).error ? 'not paused' : 'resumed');
    if (sub === 'step' || sub === 'into') return console.log((await control('/dbg', { action: 'stepInto' })).error ? 'not paused' : 'stepped into');
    if (sub === 'next' || sub === 'over') return console.log((await control('/dbg', { action: 'stepOver' })).error ? 'not paused' : 'stepped over');
    if (sub === 'out') return console.log((await control('/dbg', { action: 'stepOut' })).error ? 'not paused' : 'stepped out');
    if (sub === 'break' || sub === 'logpoint') {
      const [file, line] = (pos[1] || '').split(':');
      const expr = pos.slice(2).join(' ') || (flags.expr !== true && flags.expr);
      if (!file || !line) return console.log(`usage: dbg ${sub} <file:line>${sub === 'logpoint' ? ' "<expr>"' : ' [--cond "<js>"]'}`);
      const j = await control('/dbg', { action: sub, file, line, expr, cond: flags.cond !== true && flags.cond });
      return console.log(j.error ? 'Error: ' + j.error : `${sub} #${j.id} set at ${file}:${j.resolvedLine}`);
    }
    if (sub === 'break-route') return this.dbgBreakRoute();
    if (sub === 'unbreak') return console.log((await control('/dbg', { action: 'unbreak', id: pos[1] })).error || `removed breakpoint #${pos[1]}`);
    if (sub === 'breaks') { const j = await control('/dbg', { action: 'state' }); return console.log(j.breakpoints?.length ? j.breakpoints.map(b => `#${b.id} ${b.kind} ${b.file}:${b.line}`).join('\n') : '(no breakpoints)'); }
    if (sub === 'eval') {
      const expr = pos.slice(1).join(' ') || (flags.expr !== true && flags.expr);
      if (!expr) return console.log('usage: dbg eval [--frame N] "<expr>"   (module/local scope, only while paused)');
      const j = await control('/dbg', { action: 'frameEval', frame: +(flags.frame || 0), expr });
      if (j.error) return console.log('Error:', j.error);
      const v = j.result?.result?.value;
      return console.log(v !== undefined ? (typeof v === 'object' ? asJson(v) : String(v)) : (j.result?.result?.description ?? 'undefined'));
    }
    const j = await control('/dbg', { action: 'state' });
    console.log(`pause-on-exception: ${j.exceptionsMode}`);
    if (!j.paused) return console.log('running (not paused). set `dbg exceptions all` then reproduce, or `dbg break <file:line>`.');
    console.log(`${C.tag}PAUSED${C.reset} — ${j.paused.reason}${j.paused.data?.description ? ': ' + j.paused.data.description : ''}`);
    j.paused.frames.slice(0, 20).forEach(f => console.log(`  ${pad('#' + f.i, 4)} ${f.fn}  ${C.dim}${(f.url || '').split('/').pop()}:${f.line}${C.reset}`));
    if (j.paused.asyncStack?.length) { console.log(C.dim + '  ── async ──' + C.reset); j.paused.asyncStack.slice(0, 10).forEach(f => console.log(`       ${f.fn}  ${C.dim}${(f.url || '').split('/').pop()}:${f.line}${C.reset}`)); }
    console.log(C.dim + 'inspect: `dbg eval --frame 0 "<expr>"` · step: `dbg next|step|out` · go: `dbg resume`' + C.reset);
  },
  async dbgBreakRoute() {
    const [method, routePath] = [pos[1], pos[2]];
    if (!method || !routePath) return console.log('usage: dbg break-route <METHOD> <path>   e.g. dbg break-route POST /v2/lessons');
    const locExpr = `(function () { try {
      var handles = process._getActiveHandles(); var hit = null;
      function walk(stack, base) { stack.forEach(function (l) {
        if (l.route && l.route.path === ${JSON.stringify(routePath)} && l.route.methods[${JSON.stringify(method.toLowerCase())}]) {
          var h = l.route.stack[l.route.stack.length - 1].handle; hit = h && h.toString().slice(0, 120);
        } else if (l.handle && l.handle.stack) walk(l.handle.stack, base);
      }); }
      for (var i = 0; i < handles.length; i++) { var h = handles[i]; if (h && typeof h.listeners === 'function') h.listeners('request').forEach(function (a) { if (a && a._router) walk(a._router.stack, ''); }); }
      return hit || 'route not found';
    } catch (e) { return 'error: ' + e.message; } })()`;
    const info = await evalValue(locExpr).catch(e => 'error: ' + e.message);
    console.log(`handler for ${method} ${routePath}: ${info}`);
    console.log(`${C.dim}set a breakpoint at that handler's file:line with: dbg break <file:line>${C.reset}`);
    console.log(`${C.dim}(tip: dbg exceptions all + curl the route is often faster than locating the exact line)${C.reset}`);
  },

  async profile() {
    const sub = pos[0];
    if (sub === 'start') return console.log((await control('/profile', { action: 'start' })).error || 'CPU profiling started — reproduce, then: profile stop');
    if (sub === 'stop') { const j = await control('/profile', { action: 'stop', file: pos[1] && path.resolve(pos[1]) }); return console.log(j.error ? 'Error: ' + j.error : `saved ${j.file} (${j.samples} samples)\nopen at https://speedscope.app`); }
    if (sub === 'route') return this.profileRoute();
    console.log('usage: profile start | profile stop [out] | profile route <METHOD> <path> [--n 3]');
  },
  async profileRoute() {
    const [method, routePath] = [pos[1], pos[2]];
    if (!method || !routePath) return console.log('usage: profile route <METHOD> <path> [--n 3]');
    if (method !== 'GET' && method !== 'HEAD') { assertWritable(`profiling a ${method} route (it will be invoked)`); if (!flags.force) return console.log(`${method} replays mutate state — re-run with --force in dev to proceed`); }
    const n = +(flags.n || CONFIG.profileReplayDefault);
    const sample = readRows('net').find(r => r.tap === 'http.in' && r.route === routePath && r.method === method) || { method, url: routePath, reqHeaders: {} };
    const { argv: curlArgv } = buildCurl(sample, { port: CONFIG.targetPort });
    console.log(`profiling ${n}× ${method} ${routePath} …`);
    await control('/profile', { action: 'start' });
    for (let i = 0; i < n; i++) { try { execFileSync(curlArgv[0], curlArgv.slice(1), { stdio: 'ignore' }); } catch {} }
    const j = await control('/profile', { action: 'stop' });
    if (j.error) return console.log('Error:', j.error);
    const profile = JSON.parse(fs.readFileSync(j.file, 'utf8'));
    const frames = topFramesFromProfile(profile, { repoDir: CONFIG.serverDir, n: CONFIG.topFrames });
    if (flags.json) return console.log(asJson(frames));
    console.log(`top self-time frames in ${path.basename(CONFIG.serverDir)}:`);
    frames.forEach(f => console.log(`  ${pad(f.selfMs + 'ms', 7)} ${f.fn}  ${C.dim}${f.file.replace(CONFIG.serverDir, '')}${C.reset}`));
    console.log(`${C.dim}full profile: ${j.file}${C.reset}`);
  },
  async coverage() {
    const sub = pos[0];
    if (sub === 'start') return console.log((await control('/coverage', { action: 'start' })).error || 'coverage started — reproduce, then: coverage stop [--file RE]');
    if (sub === 'stop') {
      const j = await control('/coverage', { action: 'stop' });
      if (j.error) return console.log('Error:', j.error);
      let scripts = JSON.parse(fs.readFileSync(j.file, 'utf8')).filter(s => s.url.includes(CONFIG.serverDir));
      if (flags.file) { const re = new RegExp(flags.file, 'i'); scripts = scripts.filter(s => re.test(s.url)); }
      const rows = scripts.map(s => {
        const ranges = s.functions.flatMap(f => f.ranges);
        const covered = ranges.filter(r => r.count > 0).reduce((a, r) => a + (r.endOffset - r.startOffset), 0);
        const total = ranges.reduce((a, r) => Math.max(a, r.endOffset), 0) || 1;
        return { file: s.url.replace('file://', '').replace(CONFIG.serverDir, ''), pct: Math.round((covered / total) * 100) };
      }).sort((a, b) => a.pct - b.pct);
      if (flags.json) return console.log(asJson(rows));
      rows.slice(0, 40).forEach(r => console.log(`  ${pad(r.pct + '%', 5)} ${r.file}`));
      console.log(`${C.dim}${rows.length} files · full data: ${j.file}${C.reset}`);
      return;
    }
    console.log('usage: coverage start | coverage stop [--file RE]');
  },
  async heap() {
    const sub = pos[0];
    if (sub === 'snapshot') { const j = await control('/heap', { action: 'snapshot', file: pos[1] && path.resolve(pos[1]) }); return console.log(j.error ? 'Error: ' + j.error : `saved ${j.file} (${humanSize(j.bytes)})\nopen in Chrome DevTools → Memory`); }
    if (sub === 'sample') {
      if (pos[1] === 'start') return console.log((await control('/heap', { action: 'sampleStart' })).error || 'heap sampling started — reproduce, then: heap sample stop');
      if (pos[1] === 'stop') { const j = await control('/heap', { action: 'sampleStop', file: pos[2] && path.resolve(pos[2]) }); return console.log(j.error ? 'Error: ' + j.error : `saved ${j.file}\nopen in Chrome DevTools → Memory → Load`); }
      return console.log('usage: heap sample start | heap sample stop [out]');
    }
    if (sub === 'diff') return this.heapDiff();
    console.log('usage: heap snapshot [out] | heap sample start|stop | heap diff <a> <b>');
  },
  async heapDiff() {
    const [a, b] = [pos[1], pos[2]];
    if (!a || !b) return console.log('usage: heap diff <a.heapsnapshot> <b.heapsnapshot>');
    const agg = (file) => {
      const snap = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
      const fields = snap.snapshot.meta.node_fields;
      const typeIdx = fields.indexOf('type'), nameIdx = fields.indexOf('name'), stride = fields.length;
      const types = snap.snapshot.meta.node_types[typeIdx];
      const strings = snap.strings, counts = new Map();
      for (let i = 0; i < snap.nodes.length; i += stride) {
        const type = types[snap.nodes[i + typeIdx]];
        if (type !== 'object') continue;
        const name = strings[snap.nodes[i + nameIdx]];
        counts.set(name, (counts.get(name) || 0) + 1);
      }
      return counts;
    };
    const [ca, cb] = [agg(a), agg(b)];
    const deltas = [...new Set([...ca.keys(), ...cb.keys()])]
      .map(name => ({ name, delta: (cb.get(name) || 0) - (ca.get(name) || 0) }))
      .filter(d => d.delta !== 0).sort((x, y) => y.delta - x.delta);
    if (flags.json) return console.log(asJson(deltas));
    console.log('constructor Δ (b − a), largest growth first:');
    deltas.slice(0, 25).forEach(d => console.log(`  ${pad((d.delta > 0 ? '+' : '') + d.delta, 8)} ${d.name}`));
  },
  async handles() {
    const expr = `(function () { var counts = {}; process.getActiveResourcesInfo().forEach(function (t) { counts[t] = (counts[t] || 0) + 1; }); return JSON.stringify(counts); })()`;
    const counts = JSON.parse(await evalValue(expr));
    if (flags.json) return console.log(asJson(counts));
    Object.entries(counts).sort((a, b) => b[1] - a[1]).forEach(([t, n]) => console.log(`  ${pad(n, 5)} ${t}`));
  },
  async health() {
    const expr = `(function () { var mem = process.memoryUsage(); var elu = performance.eventLoopUtilization();
      return JSON.stringify({ uptimeS: Math.round(process.uptime()), rss: mem.rss, heapUsed: mem.heapUsed, heapTotal: mem.heapTotal,
        external: mem.external, elu: Math.round(elu.utilization * 1000) / 1000, handles: process.getActiveResourcesInfo().length }); })()`;
    const h = JSON.parse(await evalValue(expr));
    if (flags.json) return console.log(asJson(h));
    console.log(`uptime:       ${h.uptimeS}s`);
    console.log(`event loop:   ${(h.elu * 100).toFixed(1)}% utilization`);
    console.log(`memory:       rss ${humanSize(h.rss)} · heap ${humanSize(h.heapUsed)}/${humanSize(h.heapTotal)} · external ${humanSize(h.external)}`);
    console.log(`handles:      ${h.handles} active`);
  },

  async cdp() {
    const method = pos[0]; if (!method) return console.log('usage: cdp <Domain.method> [json-params]');
    let params = {}; const raw = pos.slice(1).join(' ');
    if (raw) { try { params = JSON.parse(raw); } catch { return console.log('params must be valid JSON'); } }
    const j = await control('/cdp', { method, params });
    console.log(asJson(j.error ? { error: j.error, result: j.result } : j.result));
  },
  async probe() {
    console.log('probing CDP capabilities of this Node build…\n');
    const line = (name, ok, note = '') => console.log(`  ${ok ? C.up + '✓' + C.reset : C.error + '✗' + C.reset} ${pad(name, 34)} ${C.dim}${note}${C.reset}`);
    const call = (method, params) => control('/cdp', { method, params });
    const checks = [
      ['Runtime.evaluate (await)', 'Runtime.evaluate', { expression: 'Promise.resolve(42)', awaitPromise: true, returnByValue: true }],
      ['Runtime.queryObjects', 'Runtime.getHeapUsage', {}],
      ['Debugger.setAsyncCallStackDepth', 'Debugger.setAsyncCallStackDepth', { maxDepth: 8 }],
      ['Profiler (CPU)', 'Profiler.enable', {}],
      ['Profiler.startPreciseCoverage', 'Profiler.startPreciseCoverage', { callCount: false, detailed: true }],
      ['HeapProfiler.startSampling', 'HeapProfiler.enable', {}],
    ];
    for (const [label, method, params] of checks) { const r = await call(method, params); line(label, !r.error, r.error || 'supported'); }
    await call('Profiler.stopPreciseCoverage', {}); await call('Profiler.disable', {});
  },
  async clear() { for (const f of Object.values(FILES)) { try { fs.writeFileSync(P(f), ''); } catch {} } console.log('buffers cleared'); },
};

// ---- record renderers --------------------------------------------------------------
function renderConsole(r) { console.log(`${tfmt(r.t)} ${pad(r.level, 6)} ${(r.text || '').split('\n')[0].slice(0, 400)}${r.src ? '  (' + r.src + ')' : ''}`); }
function renderNet(r) {
  if (r.tap === 'http.out') return console.log(`${tfmt(r.t)} ${C.dim}OUT${C.reset} ${pad(r.method, 5)} ${pad(r.status ?? '---', 4)} ${pad(r.durMs + 'ms', 7)} ${r.url}`);
  const code = r.status ?? '---';
  console.log(`${tfmt(r.t)} ${pad(' IN', 3)} ${pad(r.method, 5)} ${pad(code, 4)} ${pad(r.durMs + 'ms', 7)} ${r.route || r.url}`);
  if (flags.body && r.body) console.log('    body: ' + String(r.body).replace(/\n/g, '\n    '));
}
function renderDb(r) { console.log(`${tfmt(r.t)} ${pad(r.coll, 18)} ${pad(r.method, 16)} ${r.durMs != null ? pad(r.durMs + 'ms', 7) : pad('', 7)} ${JSON.stringify(r.args || {}).slice(0, 200)}`); }
function renderSock(r) { console.log(`${tfmt(r.t)} ${SOCK_GLYPH[r.dir] || r.dir} ${pad(r.sid || '', 10)} ${C.tag}${r.event}${C.reset} ${r.rooms ? C.dim + '→' + r.rooms.join(',') + C.reset + ' ' : ''}${JSON.stringify(r.data ?? '').slice(0, 200)}`); }
function renderTrace(r) {
  if (r.tap === 'watch') return console.log(`${tfmt(r.t)} ${C.tag}watch#${r.id}${C.reset} ${r.expr} = ${JSON.stringify(r.value).slice(0, 300)}`);
  const tail = r.phase === 'throw' ? `${C.error}threw ${r.err}${C.reset}` : `→ ${JSON.stringify(r.ret ?? null).slice(0, 200)}`;
  console.log(`${tfmt(r.t)} ${C.tag}${r.target}${C.reset} ${pad(r.durMs + 'ms', 7)} ${tail}  ${C.dim}args=${JSON.stringify(r.args ?? []).slice(0, 120)}${C.reset}`);
}

// ---- misc --------------------------------------------------------------------------
function parseDuration(d) {
  if (!d || d === true) return 0;
  const m = /^(\d+)(ms|s|m)?$/.exec(String(d));
  if (!m) return 0;
  return +m[1] * ({ ms: 1, s: 1000, m: 60000, undefined: 1000 }[m[2]] ?? 1000);
}

const HELP = `server-devtools — terminal DevTools for the local Node server (via its V8 inspector)

  session   start [--bodies] [--allow-env <env>] [--port N] · status · stop
  logs      console [--grep RE] [--level error|warn] [--since 2m] [--tail N] [--watch] · errors
  http      net [--dir in|out] [--status '>=400'] [--host H] [--failed] [--grep RE] [--watch] [--body]
            req replay <id> [--exec] · routes [--grep RE]
  db        db [--slow N] [--collection C] [--watch] · db explain <id>
  sockets   sock [--grep RE] [--watch] · sock rooms · sock emit <room|sid> <event> [json] · sock on|off · resolve
  eval      eval "<js>" (await works) · inspect "<expr>" [--depth N] · instances "<Ctor>"
  watch     watch "<expr>" [--interval 2s] · watch off <id> · watch list
  trace     wrap "<owner.method>" · wrap off <id> · wrap list · traces [--watch]
  debugger  dbg exceptions none|uncaught|all · dbg (status) · dbg eval [--frame N] "<expr>"
            dbg next|step|out|resume · dbg break <file:line> [--cond] · dbg logpoint <file:line> "<expr>"
            dbg break-route <METHOD> <path> · dbg breaks · dbg unbreak <id>
  profile   profile start · profile stop [out] · profile route <METHOD> <path> [--n 3]
  coverage  coverage start · coverage stop [--file RE]
  memory    heap snapshot [out] · heap sample start|stop · heap diff <a> <b> · handles · health
  raw CDP   cdp <Domain.method> [json] · probe
  misc      clear    ·    add --json to any view for raw records

  NOTE: DEV-ONLY. A non-dev target is refused unless started with --allow-env <env>,
        which you may pass ONLY after the user explicitly approves it. Non-dev sessions
        are read-only (no req replay of writes, no sock emit, no mutating eval).`;

(async () => {
  const handler = commands[cmd] || (async () => console.log(HELP));
  try { await handler.call(commands); }   // .call → sub-commands can reach siblings via `this`
  catch (e) { console.error(e.message); process.exit(1); }
})();
