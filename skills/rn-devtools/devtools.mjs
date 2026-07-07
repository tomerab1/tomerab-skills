#!/usr/bin/env node
// rn-devtools CLI: launches/queries the connector and drives the app's CDP session
// over the connector's local control channel (never a competing 2nd session).
// Zero deps — Node 22 WebSocket/fetch.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { tfmt, pad, shortUrl, sinceTs, statusMatch, humanSize } from './lib/util.mjs';
import { colors, formatFrame, sockFilter } from './lib/sockfmt.mjs';
import { findExpr, propExpr, grepExpr, routeExpr } from './lib/fiberwalk.mjs';

const DIR = import.meta.dirname;
const RUNTIME = path.join(DIR, '.runtime');
fs.mkdirSync(RUNTIME, { recursive: true });
const P = (f) => path.join(RUNTIME, f);
const META_URL = process.env.METRO_URL || 'http://localhost:8081';
const C = colors(process.stdout.isTTY && !process.env.NO_COLOR);

// ---- arg parsing ------------------------------------------------------------
const argv = process.argv.slice(2);
const cmd = argv[0];
const flags = {}; const pos = [];
for (let i = 1; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--')) { const k = a.slice(2); const v = (argv[i + 1] && !argv[i + 1].startsWith('--')) ? argv[++i] : true; flags[k] = v; }
  else pos.push(a);
}

// ---- process + file helpers -------------------------------------------------
const readPid = () => { try { return +fs.readFileSync(P('connector.pid'), 'utf8'); } catch { return 0; } };
const isAlive = (pid = readPid()) => { try { process.kill(pid, 0); return !!pid; } catch { return false; } };
const readState = () => { try { return JSON.parse(fs.readFileSync(P('state.json'), 'utf8')); } catch { return null; } };
const readLines = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** POST to the connector's control channel; throws a friendly error if it isn't up. */
async function control(endpoint, body) {
  const st = readState();
  if (!isAlive() || !st?.controlPort) throw new Error('connector not running — `node devtools.mjs start`');
  const resp = await fetch(`http://127.0.0.1:${st.controlPort}${endpoint}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
  return resp.json();
}
async function discover() {
  const list = await (await fetch(META_URL + '/json/list')).json();
  return list.find(t => /bridgeless|hermes/i.test(t.description || '') && t.webSocketDebuggerUrl)
      || list.find(t => t.reactNative?.capabilities?.prefersFuseboxFrontend && t.webSocketDebuggerUrl)
      || list.find(t => t.webSocketDebuggerUrl);
}

// ---- RemoteObject rendering (for eval / inspect / instances) ----------------
function renderRemote(v) {
  if (!v) return 'undefined';
  if (v.type === 'undefined') return 'undefined';
  if (v.subtype === 'null') return 'null';
  if (v.type === 'function') return C.dim + 'ƒ ' + ((v.description || '').split('\n')[0].slice(0, 60)) + C.reset;
  if (v.type !== 'object') return v.value !== undefined ? (typeof v.value === 'string' ? v.value : JSON.stringify(v.value)) : (v.description ?? v.type);
  return v.description || v.className || 'Object';
}
async function printProps(objectId, indent, depth) {
  const r = await control('/cdp', { method: 'Runtime.getProperties', params: { objectId, ownProperties: true, generatePreview: true } });
  if (r.error) { console.log(indent + C.dim + '<' + r.error + '>' + C.reset); return; }
  const props = (r.result.result || []).filter(p => p.enumerable !== false && p.value);
  for (const p of props.slice(0, 200)) {
    const v = p.value;
    console.log(`${indent}${C.tag}${p.name}${C.reset}: ${renderRemote(v)}`);
    if (v.objectId && depth > 1 && v.type === 'object' && v.subtype !== 'null') await printProps(v.objectId, indent + '  ', depth - 1);
    if (v.objectId) control('/cdp', { method: 'Runtime.releaseObject', params: { objectId: v.objectId } }).catch(() => {});
  }
  if (props.length > 200) console.log(indent + C.dim + `… (${props.length - 200} more)` + C.reset);
}

// ---- commands ---------------------------------------------------------------
const commands = {
  async start() {
    if (isAlive()) { console.log(`connector already running (pid ${readPid()})`); return; }
    const env = { ...process.env };
    if (flags.bodies) env.CAPTURE_BODIES = '1';
    if (flags.sockets) env.CAPTURE_SOCKETS = '1';
    if (flags.metro) env.METRO_URL = flags.metro;
    const out = fs.openSync(P('connector.log'), 'a');
    const child = spawn(process.execPath, [path.join(DIR, 'connector.mjs')], { detached: true, stdio: ['ignore', out, out], env });
    fs.writeFileSync(P('connector.pid'), String(child.pid));
    child.unref();
    console.log(`started connector (pid ${child.pid})${flags.bodies ? ' +bodies' : ''}${flags.sockets ? ' +sockets' : ''}`);
    console.log('give it ~1s, then: node devtools.mjs status');
  },
  async stop() {
    const pid = readPid();
    if (isAlive(pid)) { process.kill(pid, 'SIGTERM'); console.log(`stopped connector (pid ${pid})`); }
    else console.log('connector not running');
  },
  async status() {
    const st = readState(); const alive = isAlive();
    console.log(`connector:  ${alive ? 'running (pid ' + readPid() + ')' : 'NOT running'}`);
    if (!st) return;
    if (st.handoff) console.log(`${C.tag}mode:       DETACHED for DevTools hand-off — run \`resume\` to re-attach${C.reset}`);
    console.log(`attached:   ${st.connected ? 'yes' : 'no'} ${st.target ? '→ ' + st.target : ''}`);
    console.log(`metro:      ${st.metro}`);
    console.log(`captured:   ${st.consoleCount} console · ${st.networkCount} network · ${st.socketCount || 0} socket${st.capturingBodies ? ' (bodies on)' : ''}`);
    console.log(`sockets:    ${st.capturingSockets ? `capturing (${st.socketPush ? 'real-time push' : 'polled'})` : 'off'}`);
    console.log(`debugger:   pause-on-exception=${st.exceptionsMode}${st.paused ? `  ·  ${C.tag}PAUSED (${st.paused.reason})${C.reset}` : ''}`);
    if (st.devtoolsClients) console.log(`mux:        ${C.tag}${st.devtoolsClients} graphical DevTools client(s) sharing this session${C.reset}`);
    console.log(`last event: ${st.lastEventTs ? tfmt(st.lastEventTs) + ' (' + Math.round((Date.now() - st.lastEventTs) / 1000) + 's ago)' : 'none yet'}`);
    console.log(C.dim + 'note: `devtools share` opens RN DevTools that SHARES this session (view + drive at once);\n      `devtools open` hands it over exclusively; `devtools close` reclaims it.' + C.reset);
  },
  async console() {
    let rows = readLines(P('console.jsonl'));
    const since = sinceTs(flags.since); if (since) rows = rows.filter(r => r.ts >= since);
    if (flags.level) { const map = { error: ['error'], warn: ['warning', 'warn'], warning: ['warning', 'warn'], info: ['info', 'log'] }; const allow = map[flags.level] || [flags.level]; rows = rows.filter(r => allow.includes(r.level)); }
    if (flags.grep) { const re = new RegExp(flags.grep, 'i'); rows = rows.filter(r => re.test(r.text || '')); }
    rows = rows.slice(-(+(flags.tail || 50)));
    if (!rows.length) return console.log('(no matching console events)');
    for (const r of rows) console.log(`${tfmt(r.ts)} ${pad(r.level)} ${(r.text || '').split('\n')[0].slice(0, 400)}${r.src ? '  (' + r.src + ')' : ''}`);
  },
  async net() {
    let rows = readLines(P('network.jsonl'));
    const since = sinceTs(flags.since); if (since) rows = rows.filter(r => r.startTs >= since);
    if (flags.host) rows = rows.filter(r => (r.url || '').includes(flags.host));
    if (flags.method) rows = rows.filter(r => (r.method || '').toUpperCase() === String(flags.method).toUpperCase());
    if (flags.failed) rows = rows.filter(r => r.failed || (r.status >= 400));
    if (flags.status) rows = rows.filter(r => statusMatch(flags.status, r.status));
    if (flags.grep) { const re = new RegExp(flags.grep, 'i'); rows = rows.filter(r => re.test(r.url || '')); }
    rows = rows.slice(-(+(flags.tail || 50)));
    if (!rows.length) return console.log('(no matching network requests)');
    for (const r of rows) {
      const code = r.failed ? 'ERR' : (r.status ?? '---');
      console.log(`${tfmt(r.startTs)} ${pad(r.method, 5)} ${pad(code, 4)} ${pad(r.durationMs + 'ms', 7)} ${pad(humanSize(r.encodedDataLength), 6)} ${r.url}${r.errorText ? '  !' + r.errorText : ''}`);
      if (flags.body && r.body) console.log('    body: ' + r.body.replace(/\n/g, '\n    '));
    }
  },
  async eval() {
    const expr = (flags.expr && flags.expr !== true) ? flags.expr : pos.join(' ');
    if (!expr) return console.log('usage: eval "<js expression>"');
    let r;
    if (isAlive()) { const j = await control('/eval', { expr }); if (j.error) return console.log('Error:', j.error); r = j.result || {}; }
    else {
      const target = await discover(); if (!target) return console.log('no debuggable target (is Metro running and the app open?)');
      const ws = new WebSocket(target.webSocketDebuggerUrl);
      await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true, allowUnsafeEvalBlockedByCSP: true } }));
      const m = await new Promise((res) => ws.addEventListener('message', (ev) => { const d = JSON.parse(ev.data); if (d.id === 1) res(d); }));
      ws.close(); r = m.result || {};
    }
    if (r.exceptionDetails) console.log('Error:', r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    else { const v = r.result?.value; console.log(v !== undefined ? (typeof v === 'object' ? JSON.stringify(v, null, 2) : String(v)) : (r.result?.description ?? 'undefined')); }
  },
  async sock() {
    const sub = pos[0];
    if (sub === 'on' || sub === 'off' || sub === 'status') {
      const j = await control('/sock', { action: sub }).catch(e => ({ error: e.message }));
      if (j.error) return console.log(j.error);
      if (sub === 'on') { console.log(`socket capture: ON  (${j.injected}${j.push ? ', real-time push' : ', polled'})`); console.log(`watch it:  node devtools.mjs sock watch`); console.log('note: pre-existing sockets are adopted on their next send (~20s); incoming shows then.'); }
      else if (sub === 'off') console.log(`socket capture: OFF  (${j.removed})`);
      else console.log(`enabled: ${j.enabled} · ${j.push ? 'push' : 'polled'} · live: ${j.live} · captured: ${j.socketCount} frames`);
      return;
    }
    if (sub === 'watch') {
      const file = P('sockets.jsonl');
      const opts = { pretty: !flags.compact, raw: !!flags.raw, C };
      if (flags.tail) for (const r of sockFilter(readLines(file), flags, sinceTs).slice(-(+flags.tail))) console.log(formatFrame(r, opts));
      console.log(`${C.dim}watching ${file} … (ctrl-C to stop)${C.reset}`);
      let offset = 0; try { offset = fs.statSync(file).size; } catch {}
      let buf = '';
      setInterval(() => {
        let size; try { size = fs.statSync(file).size; } catch { return; }
        if (size < offset) { offset = 0; buf = ''; }
        if (size <= offset) return;
        const fd = fs.openSync(file, 'r'); const b = Buffer.alloc(size - offset);
        fs.readSync(fd, b, 0, b.length, offset); fs.closeSync(fd); offset = size; buf += b.toString('utf8');
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) { const line = buf.slice(0, nl); buf = buf.slice(nl + 1); if (!line.trim()) continue; let r; try { r = JSON.parse(line); } catch { continue; } if (sockFilter([r], flags, sinceTs).length) console.log(formatFrame(r, opts)); }
      }, 300);
      await new Promise(() => {});
      return;
    }
    let rows = sockFilter(readLines(P('sockets.jsonl')), flags, sinceTs).slice(-(+(flags.tail || 50)));
    if (!rows.length) return console.log('(no matching socket frames — is capture on? `node devtools.mjs sock status`)');
    for (const r of rows) console.log(formatFrame(r, { pretty: !!flags.pretty, raw: !!flags.raw, C }));
  },
  async pause() { const j = await control('/pause', {}).catch(e => ({ error: e.message })); if (j.error) return console.log(j.error); console.log('detached — the app’s CDP session is now free for RN DevTools / chrome://inspect.\nreclaim with: node devtools.mjs resume'); },
  async resume() { const j = await control('/resume', {}).catch(e => ({ error: e.message })); if (j.error) return console.log(j.error); console.log('re-attaching… give it ~1s, then: node devtools.mjs status'); },
  // Open React Native DevTools, handled end-to-end (no manual open-debugger fiddling).
  //   devtools share  → multiplexed: DevTools shares our session; I keep driving from the terminal.
  //   devtools open   → exclusive: hand the raw session to DevTools (I detach until `devtools close`).
  //   devtools close  → reclaim the session for the terminal.
  async devtools() {
    const sub = pos[0] || 'share';
    const metroPort = (() => { try { return new URL(readState()?.metro || META_URL).port || '8081'; } catch { return '8081'; } })();
    if (sub === 'close' || sub === 'reclaim') {
      const j = await control('/resume', {}).catch(e => ({ error: e.message }));
      return console.log(j.error ? j.error : 'session reclaimed — connector re-attaching (any DevTools tab will disconnect; that’s expected).');
    }
    const t = await discover().catch(() => null);
    if (!t) return console.log('no debuggable target — is the app foregrounded on the simulator?');
    if (sub === 'open') {
      await control('/pause', {}).catch(() => {});
      await sleep(400);
      const code = await fetch(`http://localhost:${metroPort}/open-debugger?target=${encodeURIComponent(t.id)}`, { method: 'POST' }).then(r => r.status).catch(e => e.message);
      return console.log(code === 200
        ? 'opened React Native DevTools (exclusive) — our connector detached.\nreclaim the session with: node devtools.mjs devtools close'
        : 'open-debugger failed: ' + code);
    }
    // share (multiplex): connector stays attached; point DevTools at our proxy (/inspector)
    const st = readState();
    if (st?.handoff) { await control('/resume', {}); await sleep(1300); }
    const port = st?.controlPort || 8099;
    const url = `http://localhost:${metroPort}/debugger-frontend/rn_fusebox.html?ws=localhost%3A${port}%2Finspector&unstable_enableNetworkPanel=true`;
    const child = spawn('open', ['-a', 'Google Chrome', url], { stdio: 'ignore' });
    child.on('error', () => { const c2 = spawn('open', [url], { stdio: 'ignore' }); c2.on('error', () => {}); c2.unref(); });
    child.unref();
    console.log('opened RN DevTools in MULTIPLEXED mode — it shares our single session via the connector’s proxy.');
    console.log('→ you get Console/Network/Sources in the tab; I keep driving from the terminal, both live at once.');
    console.log('  (one physics limit: a breakpoint/pause halts the JS VM for both sides.)');
    console.log('  url: ' + url);
  },
  async cdp() {
    const method = pos[0]; if (!method) return console.log('usage: cdp <Domain.method> [json-params]');
    let params = {}; const raw = pos.slice(1).join(' ') || (flags.params !== true && flags.params);
    if (raw) { try { params = JSON.parse(raw); } catch { return console.log('params must be valid JSON'); } }
    const j = await control('/cdp', { method, params });
    console.log(JSON.stringify(j.error ? { error: j.error, result: j.result } : j.result, null, 2));
  },
  async probe() {
    console.log('probing CDP capabilities of this Hermes/Bridgeless build…\n');
    const line = (name, ok, note = '') => console.log(`  ${ok ? C.up + '✓' + C.reset : C.error + '✗' + C.reset} ${pad(name, 34)} ${C.dim}${note}${C.reset}`);
    const call = (method, params) => control('/cdp', { method, params });
    // Runtime binding (real-time socket push) + heap usage
    const heap = await call('Runtime.getHeapUsage', {}); line('Runtime.getHeapUsage', !heap.error, heap.error || `${humanSize(heap.result?.usedSize)} / ${humanSize(heap.result?.totalSize)}`);
    const bind = await call('Runtime.addBinding', { name: '__probe_bind_' + Date.now() }); line('Runtime.addBinding (push)', !bind.error, bind.error || 'real-time socket push supported');
    // queryObjects needs a prototype objectId
    const proto = await call('Runtime.evaluate', { expression: 'Object.prototype', returnByValue: false });
    let qo = { error: 'no prototype' }; if (proto.result?.result?.objectId) qo = await call('Runtime.queryObjects', { prototypeObjectId: proto.result.result.objectId });
    line('Runtime.queryObjects (instances)', !qo.error, qo.error || 'find-live-instances supported');
    if (proto.result?.result?.objectId) call('Runtime.releaseObject', { objectId: proto.result.result.objectId }).catch(() => {});
    for (const [name, method, params] of [
      ['Profiler (CPU)', 'Profiler.enable', {}],
      ['HeapProfiler (snapshots)', 'HeapProfiler.enable', {}],
      ['Debugger.setPauseOnExceptions', 'Debugger.setPauseOnExceptions', { state: 'none' }],
      ['Page.reload (programmatic reload)', 'Page.enable', {}],
    ]) { const r = await call(method, params); line(name, !r.error, r.error || 'supported'); }
    console.log(`\n${C.dim}note: ✓ means the domain answered; some methods still no-op on RN. Page probes Page.enable, not an actual reload.${C.reset}`);
  },
  async dbg() {
    const sub = pos[0];
    if (sub === 'exceptions') { const mode = pos[1] || 'uncaught'; const j = await control('/dbg', { action: 'exceptions', mode }); return console.log(j.error ? 'Error: ' + j.error : `pause-on-exception: ${mode}`); }
    if (sub === 'resume' || sub === 'continue') { const j = await control('/dbg', { action: 'resume' }); return console.log(j.error ? 'Error: ' + j.error : 'resumed'); }
    if (sub === 'step' || sub === 'into') { const j = await control('/dbg', { action: 'stepInto' }); return console.log(j.error ? 'Error: ' + j.error : 'stepped into'); }
    if (sub === 'next' || sub === 'over') { const j = await control('/dbg', { action: 'stepOver' }); return console.log(j.error ? 'Error: ' + j.error : 'stepped over'); }
    if (sub === 'out') { const j = await control('/dbg', { action: 'stepOut' }); return console.log(j.error ? 'Error: ' + j.error : 'stepped out'); }
    if (sub === 'break' || sub === 'logpoint') {
      const loc = pos[1] || ''; const [file, line] = loc.split(':');
      const expr = pos.slice(2).join(' ') || (flags.expr !== true && flags.expr);
      if (!file || !line) return console.log(`usage: dbg ${sub} <file:line>${sub === 'logpoint' ? ' "<expr>"' : ' [--cond "<js>"]'}`);
      const j = await control('/dbg', { action: sub, file, line, expr, cond: flags.cond !== true && flags.cond });
      return console.log(j.error ? 'Error: ' + j.error : `${sub} #${j.id} set at ${file}:${j.resolvedLine} (bundle-resolved)`);
    }
    if (sub === 'unbreak') { const j = await control('/dbg', { action: 'unbreak', id: pos[1] }); return console.log(j.error ? 'Error: ' + j.error : `removed breakpoint #${pos[1]}`); }
    if (sub === 'breaks') { const j = await control('/dbg', { action: 'state' }); if (!j.breakpoints?.length) return console.log('(no breakpoints)'); for (const b of j.breakpoints) console.log(`#${b.id} ${b.kind} ${b.file}:${b.line}${b.expr ? ' → ' + b.expr : ''}${b.cond ? ' if ' + b.cond : ''}`); return; }
    if (sub === 'eval') {
      const frame = +(flags.frame || 0); const expr = pos.slice(1).join(' ') || (flags.expr !== true && flags.expr);
      if (!expr) return console.log('usage: dbg eval [--frame N] "<expr>"   (module/local scope, only while paused)');
      const j = await control('/dbg', { action: 'frameEval', frame, expr });
      if (j.error) return console.log('Error:', j.error);
      const r = j.result; if (r.exceptionDetails) return console.log('Error:', r.exceptionDetails.exception?.description);
      const v = r.result?.value; return console.log(v !== undefined ? (typeof v === 'object' ? JSON.stringify(v, null, 2) : String(v)) : (r.result?.description ?? 'undefined'));
    }
    // default: status / frames
    const j = await control('/dbg', { action: 'state' });
    console.log(`pause-on-exception: ${j.exceptionsMode}${j.mainScript ? '  ·  bundle: ' + shortUrl(j.mainScript) : ''}`);
    if (!j.paused) return console.log('running (not paused).  set `dbg exceptions all` then reproduce, or `dbg break <file:line>`.');
    console.log(`${C.tag}PAUSED${C.reset} — ${j.paused.reason}${j.paused.data?.description ? ': ' + j.paused.data.description : ''}`);
    j.paused.frames.slice(0, 20).forEach(f => console.log(`  ${pad('#' + f.i, 4)} ${f.fn}  ${C.dim}${shortUrl(f.url)}:${f.line}${C.reset}`));
    console.log(C.dim + 'inspect: `dbg eval --frame 0 "<expr>"` (module scope) · step: `dbg next|step|out` · go: `dbg resume`' + C.reset);
  },
  async profile() {
    const sub = pos[0];
    if (sub === 'start') { const j = await control('/profile', { action: 'start', interval: +flags.interval || undefined }); return console.log(j.error ? 'Error: ' + j.error : 'CPU profiling started — reproduce, then: node devtools.mjs profile stop'); }
    if (sub === 'stop') { const file = pos[1] ? path.resolve(pos[1]) : undefined; const j = await control('/profile', { action: 'stop', file }); return console.log(j.error ? 'Error: ' + j.error : `saved ${j.file}  (${j.samples} samples)\nopen at https://www.speedscope.app or Chrome DevTools → Performance → load profile`); }
    console.log('usage: profile start   then   profile stop [out.cpuprofile]');
  },
  async heap() {
    // The streaming HeapProfiler.takeHeapSnapshot can DROP the CDP session on some
    // RN/Bridgeless builds (observed here — the connector auto-reconnects after).
    if (!flags.force) return console.log('heap snapshots can drop the CDP session on this RN/Bridgeless build (it auto-reconnects after).\n  re-run to try anyway:  node devtools.mjs heap --force [out.heapsnapshot]');
    const file = pos[0] ? path.resolve(pos[0]) : undefined;
    console.log('taking heap snapshot (may briefly drop + auto-reconnect the session)…');
    const j = await control('/heap', { file });
    console.log(j.error ? 'Error: ' + j.error : `saved ${j.file}  (${humanSize(j.bytes)})\nopen in Chrome DevTools → Memory → Load profile`);
  },
  async inspect() {
    const expr = pos.join(' ') || (flags.expr !== true && flags.expr);
    if (!expr) return console.log('usage: inspect "<expr>" [--depth N]   (drill into a live object)');
    const depth = +(flags.depth || 1);
    const ev = await control('/cdp', { method: 'Runtime.evaluate', params: { expression: `(${expr})`, returnByValue: false, generatePreview: true } });
    if (ev.error) return console.log('Error:', ev.error);
    if (ev.result.exceptionDetails) return console.log('Error:', ev.result.exceptionDetails.exception?.description || ev.result.exceptionDetails.text);
    const ro = ev.result.result;
    console.log(`${expr} = ${renderRemote(ro)}`);
    if (ro.objectId) { await printProps(ro.objectId, '  ', depth); control('/cdp', { method: 'Runtime.releaseObject', params: { objectId: ro.objectId } }).catch(() => {}); }
  },
  async instances() {
    const ctor = pos.join(' ') || (flags.of !== true && flags.of);
    if (!ctor) return console.log('usage: instances "<Constructor>"   e.g. instances "Object" (finds live instances via queryObjects)');
    const proto = await control('/cdp', { method: 'Runtime.evaluate', params: { expression: `(${ctor}).prototype`, returnByValue: false } });
    if (proto.error || !proto.result?.result?.objectId) return console.log('Error: could not get prototype of', ctor, proto.error || '');
    const q = await control('/cdp', { method: 'Runtime.queryObjects', params: { prototypeObjectId: proto.result.result.objectId } });
    control('/cdp', { method: 'Runtime.releaseObject', params: { objectId: proto.result.result.objectId } }).catch(() => {});
    if (q.error) return console.log('Runtime.queryObjects not supported on this build:', q.error);
    const arrId = q.result?.objects?.objectId;
    if (!arrId) return console.log('(no result)');
    const props = await control('/cdp', { method: 'Runtime.getProperties', params: { objectId: arrId, ownProperties: true, generatePreview: true } });
    const items = (props.result?.result || []).filter(p => /^\d+$/.test(p.name));
    console.log(`${items.length} live instance(s) of ${ctor}:`);
    items.slice(0, 50).forEach((p, i) => console.log(`  ${pad('#' + i, 4)} ${renderRemote(p.value)}`));
    control('/cdp', { method: 'Runtime.releaseObject', params: { objectId: arrId } }).catch(() => {});
  },
  // React state inspector — reach component props + hook/context state (Zustand/Jotai/Context)
  // that global `eval` can't see, by walking the fiber tree via __REACT_DEVTOOLS_GLOBAL_HOOK__.
  async fiber() {
    const run = async (expr) => { const j = await control('/eval', { expr }); if (j.error) throw new Error(j.error); if (j.result?.exceptionDetails) throw new Error(j.result.exceptionDetails.exception?.description || 'eval error'); return j.result?.result?.value; };
    const sub = pos[0];
    try {
      if (sub === 'find') {
        const re = pos[1] || (flags.match !== true && flags.match);
        if (!re) return console.log('usage: fiber find <name-regex>   e.g. fiber find explore');
        return console.log(JSON.stringify(await run(findExpr(re)), null, 2));
      }
      if (sub === 'prop') {
        const name = pos[1], dotPath = pos.slice(2).join('.').replace(/\.+/g, '.') || '';
        if (!name) return console.log('usage: fiber prop <name-regex> <prop.path> [--out file.json]\n  e.g. fiber prop ExploreV2BlockRenderer blocks --out explore.json');
        const v = await run(propExpr(name, dotPath));
        if (v && typeof v === 'object' && v.err) return console.log('Error:', v.err);
        const str = typeof v === 'string' ? v : JSON.stringify(v, null, 2);
        if (flags.out && flags.out !== true) { const f = path.resolve(flags.out); fs.writeFileSync(f, str); return console.log(`saved ${f}  (${humanSize(str.length)}; also on globalThis.__fiber)`); }
        return console.log(str.length > 20000 ? str.slice(0, 20000) + `\n… (${humanSize(str.length)} total — add --out <file> for all; also on globalThis.__fiber)` : str);
      }
      if (sub === 'grep') {
        const val = pos.slice(1).join(' ') || (flags.value !== true && flags.value);
        if (!val) return console.log('usage: fiber grep <value>   (find state objects containing a value, e.g. a userId)');
        return console.log(JSON.stringify(await run(grepExpr(val)), null, 2));
      }
      console.log('usage: fiber find <name-regex> | fiber prop <name-regex> <prop.path> [--out f] | fiber grep <value>');
    } catch (e) { console.log('Error:', e.message); }
  },
  async screen() {
    const j = await control('/eval', { expr: routeExpr() }).catch(e => ({ error: e.message }));
    if (j.error) return console.log(j.error);
    const v = j.result?.result?.value;
    if (!v || v.err) return console.log('Error:', v?.err || 'no result');
    console.log(`current screen: ${C.tag}${v.screen}${C.reset}`);
    console.log(`focused route:  ${v.leaf}${Object.keys(v.params || {}).length ? '  params=' + JSON.stringify(v.params) : ''}`);
  },
  async clear() { for (const f of ['console.jsonl', 'network.jsonl', 'sockets.jsonl', 'sockets.log']) { try { fs.writeFileSync(P(f), ''); } catch {} } console.log('buffers cleared'); },
  async wait() {
    const m = (flags.match && flags.match !== true) ? flags.match : pos.join('|');
    if (!m) return console.log('usage: wait --match "<url-regex>" [--timeout 600]');
    const re = new RegExp(m, 'i');
    const deadline = Date.now() + (+(flags.timeout || 600)) * 1000;
    const ignore = new Set(readLines(P('network.jsonl')).map(r => r.requestId));
    console.log(`waiting for a request matching /${m}/i …`);
    while (Date.now() < deadline) {
      const hit = readLines(P('network.jsonl')).find(r => !ignore.has(r.requestId) && re.test(r.url || ''));
      if (hit) { console.log(`\nMATCH  ${hit.method} ${hit.url}\nstatus ${hit.status}  ${hit.durationMs}ms`); return; }
      await sleep(500);
    }
    console.log(`timeout: no request matching /${m}/i appeared`);
  },
};

const HELP = `rn-devtools — terminal DevTools for a running RN/Hermes app (via Metro's CDP session)

  session   start [--bodies] [--sockets] [--metro URL] · status · stop · pause · resume
  devtools  devtools share (graphical DevTools + terminal at once, multiplexed) · devtools open (exclusive) · devtools close
  console   console [--grep RE] [--level error|warn] [--since 2m] [--tail N]
  network   net [--grep RE] [--status '>=400'] [--host H] [--failed] [--since 2m] [--tail N] [--body]
  sockets   sock on|off|status · sock watch [--compact|--raw|--all] · sock [--pretty] [--grep RE] [--dir up|down] [--all]
            (Metro's HMR /hot dev socket is hidden by default; --all shows it)
  eval      eval "<js>"                    run JS in global scope
  inspect   inspect "<expr>" [--depth N]   drill into a live object (getProperties)
  instances instances "<Ctor>"            find live instances (queryObjects)
  state     fiber find <name-re> · fiber prop <name-re> <prop.path> [--out f] · fiber grep <value>   (React/Zustand/Context state)
  screen    screen                        current active route/screen (React Navigation)
  debugger  dbg exceptions none|uncaught|all · dbg (status/frames) · dbg eval [--frame N] "<expr>"
            dbg next|step|out|resume · dbg break <file:line> [--cond] · dbg logpoint <file:line> "<expr>" · dbg breaks · dbg unbreak <id>
  profile   profile start · profile stop [out.cpuprofile]
  memory    heap [out.heapsnapshot]
  raw CDP   cdp <Domain.method> [json-params] · probe   (what this build supports)
  misc      clear · wait --match <re>`;

(async () => {
  try { await (commands[cmd] || (async () => console.log(HELP)))(); }
  catch (e) { console.error(e.message); process.exit(1); }
})();
