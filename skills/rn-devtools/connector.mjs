#!/usr/bin/env node
// rn-devtools connector: holds the app's single Metro/Hermes CDP session and exposes
// it to the CLI over a local control channel. Streams Console + Network + Socket events
// to JSONL files, and coordinates the stateful CDP work (Debugger pause/step/breakpoints,
// CPU profiles, heap snapshots) that needs event assembly or a persistent session.
// Zero dependencies — Node 22 built-in WebSocket + fetch.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { makeShim, DRAIN, TEARDOWN, TAP_STATUS } from './lib/shim.mjs';
import { tfmt, shortUrl } from './lib/util.mjs';
import { DIRSYM } from './lib/sockfmt.mjs';
import { loadSourceMap, resolveToGenerated } from './lib/sourcemap.mjs';
import { attachWSServer } from './lib/wsserver.mjs';

const RUNTIME = path.join(import.meta.dirname, '.runtime');
fs.mkdirSync(RUNTIME, { recursive: true });
const P = (f) => path.join(RUNTIME, f);
const CONSOLE = P('console.jsonl'), NETWORK = P('network.jsonl');
const SOCKETS = P('sockets.jsonl'), SOCKLOG = P('sockets.log');
const STATE = P('state.json'), LOG = P('connector.log');

const META_URL = process.env.METRO_URL || 'http://localhost:8081';
const CONTROL_PORT = +(process.env.CONTROL_PORT || 8099);
const BIND = '__wsTapEmit';          // Runtime binding name for real-time socket push
const MAX_LINES = 20000;

// ---- state (intent persists across connector restarts) ----------------------
const prior = (() => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return {}; } })();
const state = {
  connected: false, target: null, metro: META_URL, since: Date.now(), pid: process.pid,
  controlPort: CONTROL_PORT, handoff: false, devtoolsClients: 0,
  consoleCount: 0, networkCount: 0, socketCount: 0, lastEventTs: null,
  capturingBodies: process.env.CAPTURE_BODIES === '1',
  capturingSockets: process.env.CAPTURE_SOCKETS === '1' || !!prior.capturingSockets,
  socketPush: false,                                  // did addBinding succeed this session?
  exceptionsMode: prior.exceptionsMode || 'none',     // none | uncaught | all
  paused: null,                                        // { reason, frames:[…] } when stopped
};

let ws, idc = 0, reconnectDelay = 1000;
const pending = new Map();       // network requestId -> partial record
const replyWaiters = new Map();  // command id -> resolver({result,error})
const clients = new Set();       // downstream DevTools frontends (CDP multiplexer)
const muxMap = new Map();        // upstream id -> { client, origId } for routing replies
const scripts = new Map();       // scriptId -> { url, sourceMapURL }
const breakpoints = new Map();   // local id -> { kind, file, line, expr, cond, cdpId, resolvedLine }
let mainScript = null;           // best guess at the JS bundle { url, sourceMapURL }
let smIndex = null;              // lazily-loaded source-map index
let bpSeq = 0;

// ---- io helpers -------------------------------------------------------------
function log(...a) { try { fs.appendFileSync(LOG, `[${new Date().toISOString()}] ${a.join(' ')}\n`); } catch {} }
function saveState() { try { fs.writeFileSync(STATE, JSON.stringify(state, null, 2)); } catch {} }
function append(file, obj) { try { fs.appendFileSync(file, JSON.stringify(obj) + '\n'); } catch {} }
function trim(file) {
  try {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    if (lines.length > MAX_LINES) fs.writeFileSync(file, lines.slice(-MAX_LINES).join('\n') + '\n');
  } catch {}
}
setInterval(() => { [CONSOLE, NETWORK, SOCKETS, SOCKLOG].forEach(trim); saveState(); }, 15000);
const errStr = (e) => (e == null ? null : (e.message || (typeof e === 'string' ? e : JSON.stringify(e))));

// ---- CDP messaging ----------------------------------------------------------
const send = (method, params = {}) => { const id = ++idc; ws.send(JSON.stringify({ id, method, params })); return id; };

/** Send a CDP command and await its reply as { result } or { error }. */
function sendAndWait(method, params = {}, timeout = 15000) {
  return new Promise((resolve) => {
    if (!ws || ws.readyState !== 1) return resolve({ error: 'connector not attached to app' });
    const id = send(method, params);
    replyWaiters.set(id, resolve);
    setTimeout(() => { if (replyWaiters.has(id)) { replyWaiters.delete(id); resolve({ error: `${method} timeout` }); } }, timeout);
  });
}
const runEval = (expression, extra = {}) =>
  sendAndWait('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, allowUnsafeEvalBlockedByCSP: true, ...extra });

function fmtArg(a) {
  if (a == null) return 'null';
  if (a.value !== undefined) return typeof a.value === 'object' ? JSON.stringify(a.value) : String(a.value);
  if (a.unserializableValue !== undefined) return String(a.unserializableValue);
  if (a.preview?.properties) {
    const props = a.preview.properties.map(p => `${p.name}: ${p.value}`).join(', ');
    return `${a.className || a.subtype || a.type}{ ${props}${a.preview.overflow ? ', …' : ''} }`;
  }
  return a.description || a.type || '';
}

// ---- network capture --------------------------------------------------------
function getResponseBody(requestId) {
  return sendAndWait('Network.getResponseBody', { requestId }, 10000).then(r => r.result || null);
}
async function finishNet(requestId, extra) {
  const r = pending.get(requestId); if (!r) return;
  pending.delete(requestId);
  Object.assign(r, extra);
  r.durationMs = Date.now() - r.startTs;
  if (state.capturingBodies && !r.failed) {
    try {
      const b = await getResponseBody(requestId);
      if (b) {
        let text;
        if (b.base64Encoded) {
          const isText = /json|text|xml|javascript|urlencoded|csv/i.test(r.mimeType || '');
          text = isText ? Buffer.from(b.body, 'base64').toString('utf8') : `(binary ${r.mimeType || '?'} ${b.body.length}B base64)`;
        } else text = String(b.body);
        r.bodyTruncated = text.length > 1000000;
        r.body = text.slice(0, 1000000);
      }
    } catch {}
  }
  append(NETWORK, r);
  state.networkCount++;
}

// ---- socket tap -------------------------------------------------------------
function writeFrame(f) {
  append(SOCKETS, f);
  const sym = DIRSYM[f.dir] || f.dir;
  const data = (f.data == null ? '' : String(f.data)).replace(/\n/g, '\\n');
  try { fs.appendFileSync(SOCKLOG, `${tfmt(f.t)}  ${sym}  ${f.id != null ? '#' + f.id : '#?'}  ${shortUrl(f.url) || '-'}  ${data}\n`); } catch {}
  state.socketCount++; state.lastEventTs = Date.now();
}
async function installTap() {
  // Prefer real-time push via a Runtime binding; fall back to buffered polling.
  const add = await sendAndWait('Runtime.addBinding', { name: BIND });
  state.socketPush = !add.error;
  const r = await runEval(makeShim(state.socketPush ? BIND : ''));
  log('tap install:', r?.result?.result?.value, 'push:', state.socketPush);
  return r?.result?.result?.value;
}
let draining = false;
async function drainSockets() {
  if (!state.capturingSockets || state.paused || !ws || ws.readyState !== 1 || draining) return;
  draining = true;
  try {
    const r = await runEval(DRAIN);
    const val = r?.result?.result?.value;
    if (typeof val === 'string' && val.length > 2) { try { JSON.parse(val).forEach(writeFrame); } catch {} }
  } catch (e) { log('drain error:', e.message); }
  draining = false;
}
setInterval(drainSockets, 750);

// ---- debugger ---------------------------------------------------------------
async function ensureSourceMap() {
  if (smIndex) return smIndex;
  const src = mainScript?.sourceMapURL, base = mainScript?.url;
  if (!src) throw new Error('no source map url seen yet (is the app running in dev?)');
  let url;
  if (/^https?:/.test(src)) url = src;
  else if (src.startsWith('data:')) { throw new Error('inline data-uri source maps not supported'); }
  else url = new URL(src, base).href;
  const { index } = await loadSourceMap(url);
  smIndex = index;
  return smIndex;
}
async function setBreak({ file, line, cond, logExpr }) {
  const idx = await ensureSourceMap();
  const gen = resolveToGenerated(idx, file, +line);
  if (!gen) throw new Error(`could not resolve ${file}:${line} in the bundle`);
  const r = await sendAndWait('Debugger.setBreakpointByUrl', {
    url: mainScript.url, lineNumber: gen.line, columnNumber: gen.column,
    ...(cond ? { condition: cond } : {}),
  });
  if (r.error) throw new Error(errStr(r.error));
  const id = ++bpSeq;
  breakpoints.set(id, { kind: logExpr ? 'logpoint' : 'break', file, line: +line, expr: logExpr, cond, cdpId: r.result?.breakpointId, resolvedLine: gen.matchedLine });
  return { id, resolvedLine: gen.matchedLine, cdpBreakpointId: r.result?.breakpointId };
}
function bpByCdpId(cdpId) { for (const [, bp] of breakpoints) if (bp.cdpId === cdpId) return bp; return null; }

async function onPaused(p) {
  const frames = (p.callFrames || []).map((f, i) => ({
    i, id: f.callFrameId, fn: f.functionName || '(anonymous)',
    scriptId: f.location?.scriptId, line: f.location?.lineNumber, col: f.location?.columnNumber,
    url: scripts.get(f.location?.scriptId)?.url,
  }));
  // Logpoint: evaluate its expression in the top frame, record it, and resume immediately.
  const hitLog = (p.hitBreakpoints || []).map(bpByCdpId).find(b => b && b.kind === 'logpoint');
  if (hitLog && frames[0]) {
    const r = await sendAndWait('Debugger.evaluateOnCallFrame', { callFrameId: frames[0].id, expression: hitLog.expr, returnByValue: true });
    const v = r.result?.result?.value ?? r.result?.result?.description;
    append(CONSOLE, { ts: Date.now(), level: 'log', text: `[logpoint ${hitLog.file}:${hitLog.line}] ${typeof v === 'object' ? JSON.stringify(v) : v}`, src: `${hitLog.file}:${hitLog.line}` });
    state.consoleCount++;
    await sendAndWait('Debugger.resume');
    return;
  }
  state.paused = { reason: p.reason, data: p.data, hitBreakpoints: p.hitBreakpoints || [], frames, ts: Date.now() };
  saveState();
  log('paused:', p.reason, frames[0] ? `${frames[0].fn} @ ${shortUrl(frames[0].url)}:${frames[0].line}` : '');
}

// ---- CDP event router -------------------------------------------------------
function onMessage(ev) {
  let msg; try { msg = JSON.parse(ev.data); } catch { return; }
  if (msg.id != null) {
    // Reply: route to the downstream DevTools client that sent it, or an internal waiter.
    if (muxMap.has(msg.id)) { const m = muxMap.get(msg.id); muxMap.delete(msg.id); if (!m.client.closed) m.client.send(JSON.stringify({ ...msg, id: m.origId })); return; }
    if (replyWaiters.has(msg.id)) { replyWaiters.get(msg.id)({ result: msg.result, error: msg.error }); replyWaiters.delete(msg.id); return; }
    return;
  }
  if (!msg.method) return;
  // Fan out every event verbatim to all connected DevTools frontends (multiplexer).
  if (clients.size) { const raw = ev.data; for (const c of clients) if (!c.closed) c.send(raw); }
  state.lastEventTs = Date.now();
  const p = msg.params || {};
  switch (msg.method) {
    case 'Runtime.consoleAPICalled': {
      const frame = p.stackTrace?.callFrames?.[0];
      append(CONSOLE, { ts: p.timestamp ? Math.round(p.timestamp) : Date.now(), level: p.type, text: (p.args || []).map(fmtArg).join(' '), src: frame ? `${(frame.url || '').split('/').pop()}:${frame.lineNumber}` : undefined });
      state.consoleCount++; break;
    }
    case 'Runtime.exceptionThrown': {
      const d = p.exceptionDetails || {};
      append(CONSOLE, { ts: Date.now(), level: 'error', text: d.exception?.description || d.text || 'exception', src: d.url ? `${d.url.split('/').pop()}:${d.lineNumber}` : undefined });
      state.consoleCount++; break;
    }
    case 'Runtime.bindingCalled':
      if (p.name === BIND) { try { writeFrame(JSON.parse(p.payload)); } catch {} }
      break;
    case 'Log.entryAdded': {
      const e = p.entry || {};
      append(CONSOLE, { ts: e.timestamp ? Math.round(e.timestamp) : Date.now(), level: e.level, text: e.text, src: e.url });
      state.consoleCount++; break;
    }
    case 'Network.requestWillBeSent':
      pending.set(p.requestId, { requestId: p.requestId, startTs: Date.now(), method: p.request?.method, url: p.request?.url, reqHeaders: p.request?.headers, postData: p.request?.postData?.slice?.(0, 4000), type: p.type });
      break;
    case 'Network.responseReceived': {
      const r = pending.get(p.requestId);
      if (r) { r.status = p.response?.status; r.mimeType = p.response?.mimeType; r.resHeaders = p.response?.headers; }
      break;
    }
    case 'Network.loadingFinished': finishNet(p.requestId, { encodedDataLength: p.encodedDataLength }); break;
    case 'Network.loadingFailed': finishNet(p.requestId, { failed: true, errorText: p.errorText, canceled: p.canceled }); break;
    case 'Debugger.scriptParsed': {
      scripts.set(p.scriptId, { url: p.url, sourceMapURL: p.sourceMapURL });
      if (p.url && /\.bundle|index\.|main\.jsbundle/.test(p.url) && (p.sourceMapURL || !mainScript)) mainScript = { url: p.url, sourceMapURL: p.sourceMapURL };
      break;
    }
    case 'Debugger.paused': onPaused(p); break;
    case 'Debugger.resumed': state.paused = null; saveState(); break;
    case 'HeapProfiler.addHeapSnapshotChunk': if (heapChunks) heapChunks.push(p.chunk); break;
  }
}

// ---- heap snapshot assembly -------------------------------------------------
let heapChunks = null;
async function takeHeapSnapshot(file) {
  heapChunks = [];
  const r = await sendAndWait('HeapProfiler.takeHeapSnapshot', { reportProgress: false }, 120000);
  const chunks = heapChunks; heapChunks = null;
  if (r.error) throw new Error(errStr(r.error));
  const out = file || P(`heap-${Date.now()}.heapsnapshot`);
  fs.writeFileSync(out, chunks.join(''));
  return { file: out, bytes: fs.statSync(out).size };
}

// ---- control channel --------------------------------------------------------
// The CLI talks to this instead of opening a competing CDP session (single-client).
function readBody(req) { return new Promise((res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => { try { res(JSON.parse(b || '{}')); } catch { res({}); } }); }); }
function reply(res, obj, code = 200) { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); }

const routes = {
  async '/eval'(body) { const r = await runEval(body.expr, body.opts || {}); return r.error ? { error: errStr(r.error) } : { result: r.result }; },
  async '/cdp'(body) { const r = await sendAndWait(body.method, body.params || {}); return r.error ? { error: errStr(r.error), result: r.result } : { result: r.result }; },
  async '/sock'(body) {
    if (body.action === 'on') { state.capturingSockets = true; saveState(); return { ok: true, injected: await installTap(), push: state.socketPush }; }
    if (body.action === 'off') { state.capturingSockets = false; saveState(); const r = await runEval(TEARDOWN); return { ok: true, removed: r?.result?.result?.value }; }
    if (body.action === 'status') { const r = await runEval(TAP_STATUS); return { ok: true, enabled: state.capturingSockets, push: state.socketPush, live: r?.result?.result?.value, socketCount: state.socketCount }; }
    return { ok: false, error: 'unknown action (on|off|status)' };
  },
  async '/dbg'(body) {
    const a = body.action;
    if (a === 'state') return { paused: state.paused, exceptionsMode: state.exceptionsMode, breakpoints: [...breakpoints].map(([id, b]) => ({ id, ...b })), mainScript: mainScript?.url };
    if (a === 'exceptions') { const r = await sendAndWait('Debugger.setPauseOnExceptions', { state: body.mode }); if (r.error) return { error: errStr(r.error) }; state.exceptionsMode = body.mode; saveState(); return { ok: true, mode: body.mode }; }
    if (a === 'resume') { const r = await sendAndWait('Debugger.resume'); return r.error ? { error: errStr(r.error) } : { ok: true }; }
    if (a === 'stepOver' || a === 'stepInto' || a === 'stepOut') { const r = await sendAndWait('Debugger.' + a); return r.error ? { error: errStr(r.error) } : { ok: true }; }
    if (a === 'frameEval') {
      if (!state.paused) return { error: 'not paused' };
      const fr = state.paused.frames[body.frame || 0]; if (!fr) return { error: 'no such frame' };
      const r = await sendAndWait('Debugger.evaluateOnCallFrame', { callFrameId: fr.id, expression: body.expr, returnByValue: true, generatePreview: true });
      return r.error ? { error: errStr(r.error) } : { result: r.result };
    }
    if (a === 'break' || a === 'logpoint') { try { return { ok: true, ...(await setBreak({ file: body.file, line: body.line, cond: body.cond, logExpr: a === 'logpoint' ? body.expr : null })) }; } catch (e) { return { error: e.message }; } }
    if (a === 'unbreak') { const bp = breakpoints.get(+body.id); if (!bp) return { error: 'no such breakpoint' }; if (bp.cdpId) await sendAndWait('Debugger.removeBreakpoint', { breakpointId: bp.cdpId }); breakpoints.delete(+body.id); return { ok: true }; }
    return { error: 'unknown dbg action' };
  },
  async '/profile'(body) {
    if (body.action === 'start') { await sendAndWait('Profiler.enable'); await sendAndWait('Profiler.setSamplingInterval', { interval: body.interval || 200 }); const r = await sendAndWait('Profiler.start'); return r.error ? { error: errStr(r.error) } : { ok: true }; }
    if (body.action === 'stop') { const r = await sendAndWait('Profiler.stop', {}, 60000); if (r.error) return { error: errStr(r.error) }; const out = body.file || P(`cpu-${Date.now()}.cpuprofile`); fs.writeFileSync(out, JSON.stringify(r.result.profile)); return { ok: true, file: out, samples: r.result.profile?.samples?.length || 0 }; }
    return { error: 'unknown profile action' };
  },
  async '/heap'(body) { try { return { ok: true, ...(await takeHeapSnapshot(body.file)) }; } catch (e) { return { error: e.message }; } },
  async '/pause'() { state.handoff = true; saveState(); if (ws && ws.readyState === 1) ws.close(); return { ok: true, detached: true }; },
  async '/resume'() { state.handoff = false; saveState(); if (!ws || ws.readyState !== 1) connect(); return { ok: true }; },
};

const controlServer = http.createServer(async (req, res) => {
  if (req.url === '/ping') return res.end('ok');
  const route = routes[req.url];
  if (req.method === 'POST' && route) { try { reply(res, await route(await readBody(req))); } catch (e) { reply(res, { error: e.message }, 500); } return; }
  res.writeHead(404); res.end();
});
// CDP multiplexer: graphical DevTools frontends connect here (ws://…/inspector) and
// share our single upstream session — no bumping. Their commands are id-remapped
// onto the upstream; all upstream events are broadcast back (see onMessage).
attachWSServer(controlServer, '/inspector', (conn) => {
  clients.add(conn); state.devtoolsClients = clients.size; saveState();
  log('devtools client connected; total', clients.size);
  conn.on('message', (str) => {
    let m; try { m = JSON.parse(str); } catch { return; }
    if (m.id == null || !ws || ws.readyState !== 1) return;
    const up = ++idc; muxMap.set(up, { client: conn, origId: m.id });
    try { ws.send(JSON.stringify({ id: up, method: m.method, params: m.params || {} })); } catch {}
  });
  conn.on('close', () => { clients.delete(conn); for (const [k, v] of muxMap) if (v.client === conn) muxMap.delete(k); state.devtoolsClients = clients.size; saveState(); log('devtools client disconnected; total', clients.size); });
});
controlServer.listen(CONTROL_PORT, '127.0.0.1', () => log('control server + mux on 127.0.0.1:' + CONTROL_PORT))
  .on('error', (e) => log('control server error:', e.message));

// ---- connection lifecycle ---------------------------------------------------
async function discover() {
  const list = await (await fetch(META_URL + '/json/list')).json();
  return list.find(t => /bridgeless|hermes/i.test(t.description || '') && t.webSocketDebuggerUrl)
      || list.find(t => t.reactNative?.capabilities?.prefersFuseboxFrontend && t.webSocketDebuggerUrl)
      || list.find(t => t.webSocketDebuggerUrl);
}
async function onConnected() {
  state.connected = true; reconnectDelay = 1000; saveState();
  send('Runtime.enable'); send('Log.enable'); send('Network.enable'); send('Debugger.enable');
  scripts.clear(); mainScript = null; smIndex = null; state.paused = null;
  log('connected; domains enabled');
  // Restore persisted debugging intent into the fresh runtime.
  setTimeout(async () => {
    if (state.exceptionsMode && state.exceptionsMode !== 'none') await sendAndWait('Debugger.setPauseOnExceptions', { state: state.exceptionsMode });
    if (state.capturingSockets) await installTap();
  }, 400);
}
async function connect() {
  if (state.handoff) { log('handoff mode — not attaching'); return; }
  let target;
  try { target = await discover(); } catch (e) { log('discover failed:', e.message); }
  if (!target) { state.connected = false; saveState(); return setTimeout(connect, 2000); }
  state.target = `${target.title} — ${target.description}`;
  log('attaching to', state.target, target.webSocketDebuggerUrl);
  ws = new WebSocket(target.webSocketDebuggerUrl);
  ws.addEventListener('open', onConnected);
  ws.addEventListener('message', onMessage);
  ws.addEventListener('error', (e) => log('ws error:', e.message || ''));
  ws.addEventListener('close', () => {
    state.connected = false; state.paused = null; saveState();
    if (state.handoff) { log('detached for DevTools hand-off'); return; }
    log('disconnected; reconnecting in', reconnectDelay, 'ms (app reload?)');
    setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 10000);
  });
}

process.on('SIGTERM', () => { saveState(); process.exit(0); });
process.on('SIGINT', () => { saveState(); process.exit(0); });
saveState();
connect();
