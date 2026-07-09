#!/usr/bin/env node
// server-devtools connector: holds the ONE CDP session to the local dev server's Node
// inspector and exposes it to the CLI over a local control channel. Ported from
// rn-devtools with target discovery swapped (pid on the app port + SIGUSR1 instead of
// Metro) and server taps (diagnostics_channel/mongoose/socket.io via the shim).
//
// Env-guard: classifies the attached process (doppler → NODE_ENV → mongo host) BEFORE
// injecting anything; fails closed. Non-dev needs SRVDT_ALLOW_ENV (user-approved) and
// is then read-only. Zero dependencies — Node 22 built-in WebSocket + fetch.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { makeServerShim, SHIM_VERSION } from './lib/shim.mjs';
import { classifyEnv, gate, explainMode } from './lib/guard.mjs';
import { collectRoutes } from './lib/routewalk.mjs';
import { attachWSServer } from './lib/wsserver.mjs';

const RUNTIME = process.env.SRVDT_DIR || path.join(import.meta.dirname, '.runtime');
fs.mkdirSync(RUNTIME, { recursive: true });
const P = (f) => path.join(RUNTIME, f);
const CONSOLE = P('console.jsonl'), NET = P('net.jsonl'), SOCK = P('sock.jsonl'), DB = P('db.jsonl'), EVENTS = P('events.jsonl');
const STATE = P('state.json'), LOG = P('connector.log');

const APP_PORT = +(process.env.SRVDT_APP_PORT || 1234);
const INSPECT_PORT = +(process.env.SRVDT_INSPECT_PORT || 9229);
const CONTROL_PORT = +(process.env.SRVDT_CONTROL_PORT || 8098);
const EXPECT_CWD = process.env.SRVDT_EXPECT_CWD ?? path.join(process.env.HOME || '', 'Documents', 'server');
const ALLOW_ENV = process.env.SRVDT_ALLOW_ENV || '';
const BIND = '__srvdt_push';
const MAX_LINES = 20000;

// ---- state (intent persists across connector restarts) ----------------------
const prior = (() => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return {}; } })();
const state = {
  connected: false, appPid: null, target: null, since: Date.now(), pid: process.pid,
  appPort: APP_PORT, inspectPort: INSPECT_PORT, controlPort: CONTROL_PORT,
  handoff: false, devtoolsClients: 0, error: null,
  guard: null,                                          // { env, source, allowed, reason, approved }
  counts: { console: 0, net: 0, sock: 0, db: 0, events: 0 },
  lastEventTs: null, socketPush: false, networkDomain: false,
  capturingBodies: process.env.CAPTURE_BODIES === '1' || !!prior.capturingBodies,
  // default DevTools experience on first run: logs + HTTP both ways; prior intent wins after that
  taps: prior.taps || { tee: {}, httpIn: {}, httpOut: {} },
  dbAttached: !!prior.dbAttached, sockAttached: !!prior.sockAttached,
  wraps: prior.wraps || [],                             // [{ expr, label, liveId }]
  watches: prior.watches || [],                         // [{ id, expr, interval }]
  exceptionsMode: prior.exceptionsMode || 'none',
  paused: null,
};

let ws, idc = 0, reconnectDelay = 1000;
const replyWaiters = new Map();
const clients = new Set();       // mux: downstream DevTools frontends
const muxMap = new Map();
const scripts = new Map();       // scriptId -> { url, sourceMapURL }
const breakpoints = new Map();
let bpSeq = 0;
let heapChunks = null;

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
setInterval(() => { [CONSOLE, NET, SOCK, DB, EVENTS].forEach(trim); saveState(); }, 15000);
const errStr = (e) => (e == null ? null : e.message || (typeof e === 'string' ? e : JSON.stringify(e)));
const guarded = () => state.guard && !state.guard.allowed && !state.guard.approved;
const guardState = () => ({ allowed: !!state.guard?.allowed, approved: !!state.guard?.approved, env: state.guard?.env || 'unknown' });

// ---- CDP messaging ----------------------------------------------------------
const send = (method, params = {}) => { const id = ++idc; ws.send(JSON.stringify({ id, method, params })); return id; };
function sendAndWait(method, params = {}, timeout = 15000) {
  return new Promise((resolve) => {
    if (!ws || ws.readyState !== 1) return resolve({ error: 'connector not attached to the server' });
    const id = send(method, params);
    replyWaiters.set(id, resolve);
    setTimeout(() => { if (replyWaiters.has(id)) { replyWaiters.delete(id); resolve({ error: `${method} timeout` }); } }, timeout);
  });
}
// User-facing eval. replMode enables bare top-level `await x`, but it BREAKS
// awaitPromise unwrapping of `(async()=>…)()` IIFEs (returns {} not the value). So try
// plain first (IIFEs + normal exprs unwrap correctly), and only fall back to replMode
// when the expression is a bare top-level await (a SyntaxError without replMode).
async function runEval(expression, extra = {}) {
  const plain = await sendAndWait('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, ...extra });
  const ex = plain.result?.exceptionDetails;
  const isTopLevelAwaitSyntax = ex && /await is only valid|SyntaxError/.test(ex.exception?.description || ex.text || '') && /\bawait\b/.test(expression);
  if (!isTopLevelAwaitSyntax) return plain;
  return sendAndWait('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, replMode: true, ...extra });
}
// Internal eval: NO replMode — it breaks awaitPromise unwrapping of `(async()=>…)()`
// IIFEs (returns {} instead of the resolved value). Our injections are all valid
// expressions, so they never need replMode's top-level-await rewrite.
const evalValue = async (expression) => {
  const r = await sendAndWait('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.error) throw new Error(errStr(r.error));
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text || 'eval error');
  return r.result?.result?.value;
};

function fmtArg(a) {
  if (a == null) return 'null';
  if (a.value !== undefined) return typeof a.value === 'object' ? JSON.stringify(a.value) : String(a.value);
  if (a.unserializableValue !== undefined) return String(a.unserializableValue);
  if (a.preview?.properties) {
    const props = a.preview.properties.map((p) => `${p.name}: ${p.value}`).join(', ');
    return `${a.className || a.subtype || a.type}{ ${props}${a.preview.overflow ? ', …' : ''} }`;
  }
  return a.description || a.type || '';
}

// ---- shim frame routing -------------------------------------------------------
const CH_FILE = { console: [CONSOLE, 'console'], net: [NET, 'net'], sock: [SOCK, 'sock'], db: [DB, 'db'], wrap: [EVENTS, 'events'], watch: [EVENTS, 'events'] };
function writeFrame(f) {
  const dst = CH_FILE[f.ch];
  if (!dst) return;
  state.counts[dst[1]]++;
  if (f.ch === 'net') f.id = 'r' + state.counts.net;   // anchors `req replay r12`
  if (f.ch === 'db') f.id = 'q' + state.counts.db;     // anchors `db explain q4`
  append(dst[0], f);
  state.lastEventTs = Date.now();
}
let draining = false;
async function drainShim() {
  if (guarded() || state.socketPush || state.paused || !ws || ws.readyState !== 1 || draining || !state.connected) return;
  draining = true;
  try {
    const val = await evalValue('globalThis.__srvdt ? globalThis.__srvdt.drain() : "[]"').catch(() => '[]');
    if (typeof val === 'string' && val.length > 2) JSON.parse(val).forEach(writeFrame);
  } catch (e) { log('drain error:', e.message); }
  draining = false;
}
setInterval(drainShim, 750);

// ---- shim + intent (re)application ---------------------------------------------
async function injectShim() {
  const add = await sendAndWait('Runtime.addBinding', { name: BIND });
  state.socketPush = !add.error;
  const r = await runEval(makeServerShim({ bind: state.socketPush ? BIND : '' }));
  const res = r?.result?.result?.value;
  log('shim install:', res, 'push:', state.socketPush);
  return res;
}
/** Shim-dependent routes call this first: re-injects if the runtime lost it. */
async function ensureShim() {
  const ok = await evalValue(`!!(globalThis.__srvdt && globalThis.__srvdt.installed)`).catch(() => false);
  if (!ok) await injectShim();
}

// Locate the live Express app and run a serialized walk against it. Prefers the app the
// httpIn tap stashed from req.app (reliable — the http.Server's request listener is often
// an anonymous wrapper closure); falls back to scanning http.Server request listeners.
async function withExpressApp(walkFnSource) {
  // fast path: the tap stashed req.app
  const stashed = await sendAndWait('Runtime.evaluate', {
    expression: `(function(){var a=globalThis.__srvdt&&globalThis.__srvdt.expressApp;if(a&&((a._router&&a._router.stack)||(a.router&&a.router.stack))){try{return {ok:true,value:(${walkFnSource})(a)};}catch(e){return {error:String(e&&e.message||e)};}}return null;})()`,
    returnByValue: true,
  });
  const sv = stashed.result?.result?.value;
  if (sv) return sv;
  const proto = await sendAndWait('Runtime.evaluate', { expression: `process.getBuiltinModule('node:http').Server.prototype`, returnByValue: false });
  const protoId = proto.result?.result?.objectId;
  if (!protoId) return { error: 'could not get http.Server.prototype: ' + (errStr(proto.error) || '?') };
  const q = await sendAndWait('Runtime.queryObjects', { prototypeObjectId: protoId });
  sendAndWait('Runtime.releaseObject', { objectId: protoId }).catch(() => {});
  const arrId = q.result?.objects?.objectId;
  if (q.error || !arrId) return { error: 'queryObjects(http.Server) failed: ' + (errStr(q.error) || 'no result') };
  const call = await sendAndWait('Runtime.callFunctionOn', {
    objectId: arrId, returnByValue: true,
    functionDeclaration: `function(){
      var walk=${walkFnSource};
      for(var i=0;i<this.length;i++){
        var srv=this[i];
        var ls=(srv&&srv._events&&srv._events.request)||null;
        var cands=Array.isArray(ls)?ls:[ls];
        for(var j=0;j<cands.length;j++){
          var app=cands[j];
          if(app&&(( app._router&&app._router.stack)||(app.router&&app.router.stack))){
            try{return {ok:true, value: walk(app)};}catch(e){return {error:String(e&&e.message||e)};}
          }
        }
      }
      return {error:'no Express app found on any live http.Server (is this an Express app?)'};
    }`,
  });
  sendAndWait('Runtime.releaseObject', { objectId: arrId }).catch(() => {});
  if (call.error) return { error: errStr(call.error) };
  return call.result?.result?.value || { error: 'no result' };
}

// Module access from inspector eval. Dynamic import() is unavailable ("A dynamic import
// callback was not specified" on this Node build), so we use createRequire, which is
// synchronous and returns the SAME singleton the app already loaded.
const REQ = `process.getBuiltinModule("node:module").createRequire(process.cwd()+"/package.json")`;

async function attachMongoose() {
  const expr = `(function(){try{
    var m=${REQ}("mongoose"); m=m&&m.default?m.default:m;
    return globalThis.__srvdt.attachMongoose(m);
  }catch(e){return 'attach-error: '+String(e&&e.message||e)}})()`;
  const res = await evalValue(expr);
  if (String(res).startsWith('attach-error')) throw new Error(res);
  state.dbAttached = true; saveState();
  return res;
}
async function attachSocketIO() {
  // Get the Server prototype from the app's own socket.io, then find the live
  // instance via queryObjects and attach to it (works with zero app cooperation).
  const proto = await sendAndWait('Runtime.evaluate', {
    expression: `(function(){var s=${REQ}("socket.io");return (s.Server||s.default&&s.default.Server).prototype})()`,
    returnByValue: false,
  });
  const protoId = proto.result?.result?.objectId;
  if (!protoId) throw new Error('could not resolve socket.io Server.prototype: ' + (proto.result?.exceptionDetails?.exception?.description || proto.error || '?'));
  const q = await sendAndWait('Runtime.queryObjects', { prototypeObjectId: protoId });
  sendAndWait('Runtime.releaseObject', { objectId: protoId }).catch(() => {});
  const arrId = q.result?.objects?.objectId;
  if (q.error || !arrId) throw new Error('queryObjects failed: ' + (errStr(q.error) || 'no result'));
  const call = await sendAndWait('Runtime.callFunctionOn', {
    objectId: arrId, returnByValue: true,
    functionDeclaration: `function(){ if(!this.length) return 'no-live-io-instance'; return globalThis.__srvdt.attachSocketIO(this[0]); }`,
  });
  sendAndWait('Runtime.releaseObject', { objectId: arrId }).catch(() => {});
  const res = call.result?.result?.value;
  if (res !== 'socketio-attached') throw new Error(String(res || errStr(call.error)));
  state.sockAttached = true; saveState();
  return res;
}
async function addWrap(expr, label) {
  const dot = expr.lastIndexOf('.');
  if (dot < 1) throw new Error('wrap target must look like <owner-expr>.<method>');
  const ownerExpr = expr.slice(0, dot), name = expr.slice(dot + 1);
  const liveId = await evalValue(`(async()=>{const __o=(${ownerExpr});return globalThis.__srvdt.wrapMethod(__o, ${JSON.stringify(name)}, ${JSON.stringify(label || expr)})})()`);
  if (typeof liveId !== 'number') throw new Error('wrap failed: ' + String(liveId));
  return liveId;
}
async function applyIntent() {
  for (const [name, opts] of Object.entries(state.taps)) {
    if (!opts) continue;
    const r = await evalValue(`globalThis.__srvdt.enable(${JSON.stringify(name)}, ${JSON.stringify(typeof opts === 'object' ? opts : {})})`).catch((e) => 'err:' + e.message);
    log('tap re-apply', name, '→', r);
  }
  if (state.dbAttached) await attachMongoose().catch((e) => log('db re-attach failed:', e.message));
  if (state.sockAttached) await attachSocketIO().catch((e) => log('sock re-attach failed:', e.message));
  for (const w of state.wraps) {
    w.liveId = await addWrap(w.expr, w.label).catch((e) => { log('wrap re-apply failed:', w.expr, e.message); return null; });
  }
  for (const w of state.watches) {
    await evalValue(`globalThis.__srvdt.addWatch(${JSON.stringify(w.id)}, ${JSON.stringify(w.expr)}, ${+w.interval || 2000})`).catch((e) => log('watch re-apply failed:', w.id, e.message));
  }
  if (state.exceptionsMode && state.exceptionsMode !== 'none') await sendAndWait('Debugger.setPauseOnExceptions', { state: state.exceptionsMode });
  saveState();
}

// ---- debugger ---------------------------------------------------------------
function scriptByFile(file) {
  // match a source file (server runs tsx: scripts keep their real file:// URLs)
  const norm = file.replace(/^\.\//, '');
  for (const [id, s] of scripts) {
    if (s.url && (s.url.endsWith('/' + norm) || s.url.endsWith(norm))) return { id, ...s };
  }
  return null;
}
async function setBreak({ file, line, cond, logExpr }) {
  const s = scriptByFile(file);
  const urlSuffix = s ? s.url : file;
  const r = await sendAndWait('Debugger.setBreakpointByUrl', {
    url: s ? s.url : undefined,
    urlRegex: s ? undefined : `.*${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
    lineNumber: +line - 1,                          // CDP lines are 0-based
    ...(cond ? { condition: cond } : {}),
  });
  if (r.error) throw new Error(errStr(r.error));
  const resolved = r.result?.locations?.[0];
  const id = ++bpSeq;
  breakpoints.set(id, { kind: logExpr ? 'logpoint' : 'break', file, line: +line, expr: logExpr, cond, cdpId: r.result?.breakpointId, resolvedLine: resolved ? resolved.lineNumber + 1 : null, url: urlSuffix });
  return { id, resolvedLine: resolved ? resolved.lineNumber + 1 : null, pendingScript: !s };
}
function bpByCdpId(cdpId) { for (const [, bp] of breakpoints) if (bp.cdpId === cdpId) return bp; return null; }

// Set a breakpoint on a route's handler function by METHOD + path. A single injected
// walk (self-contained — no cross-scope refs) locates the route's last handler, stashes
// it on globalThis.__srvdt_breakFn, and returns its name; then we resolve its source
// location from the function's [[FunctionLocation]] and break on its first line.
async function setBreakRoute(method, routePath) {
  const WANT = JSON.stringify(routePath), M = JSON.stringify(method.toUpperCase());
  const fnRef = await withExpressApp(`function(app){
    var walk=function(stack,base){for(var i=0;i<(stack||[]).length;i++){var l=stack[i];
      if(l.route){var mm=Object.keys(l.route.methods||{}).map(function(m){return m.toUpperCase()});
        var p=base+l.route.path; var pn=p.length>1?p.replace(/\\/$/,''):p; var wn=${WANT}.length>1?${WANT}.replace(/\\/$/,''):${WANT};
        if(pn===wn&&mm.indexOf(${M})!==-1){var st=l.route.stack||[];var last=st[st.length-1]&&st[st.length-1].handle;if(last)return last;}}
      else if(l.name==='router'&&l.handle&&l.handle.stack){var mp='';try{mp=l.regexp&&!l.regexp.fast_slash?l.regexp.source.replace('^','').replace('\\\\/?(?=\\\\/|$)','').replace(/\\$$/,'').replace(/\\(\\?=[^)]*\\)/g,'').replace(/\\\\\\//g,'/').replace(/\\/$/,''):''}catch(e){} if(mp==='/')mp=''; var r=walk(l.handle.stack,base+mp); if(r)return r;}}
      return null;};
    var fn=walk((app._router&&app._router.stack)||(app.router&&app.router.stack),'');
    if(!fn)return {error:'no route matches ${method} ${routePath} (see routes)'};
    globalThis.__srvdt_breakFn=fn; return {name: fn.name || 'anonymous'};}`);
  if (fnRef.error) throw new Error(fnRef.error);
  if (fnRef.value && fnRef.value.error) throw new Error(fnRef.value.error);
  const hName = fnRef.value?.name || 'anonymous';
  // read the handler function's [[FunctionLocation]] internal property via CDP
  const objEval = await sendAndWait('Runtime.evaluate', { expression: 'globalThis.__srvdt_breakFn', returnByValue: false });
  const objectId = objEval.result?.result?.objectId;
  if (!objectId) throw new Error('could not reference handler function');
  const internal = await sendAndWait('Runtime.getProperties', { objectId, ownProperties: false, generatePreview: false });
  sendAndWait('Runtime.releaseObject', { objectId }).catch(() => {});
  const funcLoc = (internal.result?.internalProperties || []).find((p) => p.name === '[[FunctionLocation]]');
  const v = funcLoc?.value?.value;
  if (!v) throw new Error('handler source location unavailable (bundled/native?) — use `dbg break <file:line>` instead');
  const r = await sendAndWait('Debugger.setBreakpoint', { location: { scriptId: v.scriptId, lineNumber: v.lineNumber, columnNumber: v.columnNumber } });
  if (r.error) throw new Error(errStr(r.error));
  const id = ++bpSeq;
  const sc = scripts.get(v.scriptId);
  const file = sc ? (sc.url || '').replace('file://', '').split('/').slice(-2).join('/') : '?';
  breakpoints.set(id, { kind: 'break', file, line: (v.lineNumber ?? 0) + 1, route: `${method} ${routePath}`, handler: hName, cdpId: r.result?.breakpointId, resolvedLine: (v.lineNumber ?? 0) + 1 });
  return { id, file, line: (v.lineNumber ?? 0) + 1, handler: hName };
}
async function onPaused(p) {
  const frames = (p.callFrames || []).map((f, i) => ({
    i, id: f.callFrameId, fn: f.functionName || '(anonymous)',
    scriptId: f.location?.scriptId, line: (f.location?.lineNumber ?? 0) + 1, col: f.location?.columnNumber,
    url: scripts.get(f.location?.scriptId)?.url,
  }));
  const asyncTrace = (p.asyncStackTrace?.callFrames || []).slice(0, 6).map((f) => ({ fn: f.functionName || '(anonymous)', url: f.url, line: (f.lineNumber ?? 0) + 1 }));
  const hitLog = (p.hitBreakpoints || []).map(bpByCdpId).find((b) => b && b.kind === 'logpoint');
  if (hitLog && frames[0]) {
    const r = await sendAndWait('Debugger.evaluateOnCallFrame', { callFrameId: frames[0].id, expression: hitLog.expr, returnByValue: true });
    const v = r.result?.result?.value ?? r.result?.result?.description;
    append(CONSOLE, { t: Date.now(), ch: 'console', level: 'log', text: `[logpoint ${hitLog.file}:${hitLog.line}] ${typeof v === 'object' ? JSON.stringify(v) : v}`, src: `${hitLog.file}:${hitLog.line}` });
    state.counts.console++;
    await sendAndWait('Debugger.resume');
    return;
  }
  state.paused = { reason: p.reason, data: p.data, hitBreakpoints: p.hitBreakpoints || [], frames, asyncTrace, ts: Date.now() };
  saveState();
  log('paused:', p.reason, frames[0] ? `${frames[0].fn} @ ${frames[0].url}:${frames[0].line}` : '');
}

// ---- CDP event router -------------------------------------------------------
function onMessage(ev) {
  let msg; try { msg = JSON.parse(ev.data); } catch { return; }
  if (msg.id != null) {
    if (muxMap.has(msg.id)) { const m = muxMap.get(msg.id); muxMap.delete(msg.id); if (!m.client.closed) m.client.send(JSON.stringify({ ...msg, id: m.origId })); return; }
    if (replyWaiters.has(msg.id)) { replyWaiters.get(msg.id)({ result: msg.result, error: msg.error }); replyWaiters.delete(msg.id); return; }
    return;
  }
  if (!msg.method) return;
  if (clients.size) { const raw = ev.data; for (const c of clients) if (!c.closed) c.send(raw); }
  state.lastEventTs = Date.now();
  const p = msg.params || {};
  switch (msg.method) {
    case 'Runtime.bindingCalled':
      if (p.name === BIND) { try { writeFrame(JSON.parse(p.payload)); } catch {} }
      break;
    case 'Runtime.consoleAPICalled': {
      if (guarded()) break;
      const frame = p.stackTrace?.callFrames?.[0];
      append(CONSOLE, { t: p.timestamp ? Math.round(p.timestamp) : Date.now(), ch: 'console', src: 'console', level: p.type, text: (p.args || []).map(fmtArg).join(' '), at: frame ? `${(frame.url || '').split('/').pop()}:${frame.lineNumber + 1}` : undefined });
      state.counts.console++; break;
    }
    case 'Runtime.exceptionThrown': {
      if (guarded()) break;
      const d = p.exceptionDetails || {};
      const stack = (d.stackTrace?.callFrames || []).slice(0, 8).map((f) => `${f.functionName || '?'} (${(f.url || '').split('/').pop()}:${f.lineNumber + 1})`);
      append(CONSOLE, { t: Date.now(), ch: 'console', src: 'exception', level: 'error', text: d.exception?.description || d.text || 'exception', at: d.url ? `${d.url.split('/').pop()}:${(d.lineNumber ?? 0) + 1}` : undefined, stack });
      state.counts.console++; break;
    }
    case 'Log.entryAdded': {
      if (guarded()) break;
      const e = p.entry || {};
      append(CONSOLE, { t: e.timestamp ? Math.round(e.timestamp) : Date.now(), ch: 'console', src: 'log', level: e.level, text: e.text, at: e.url });
      state.counts.console++; break;
    }
    case 'Debugger.scriptParsed':
      scripts.set(p.scriptId, { url: p.url, sourceMapURL: p.sourceMapURL });
      break;
    case 'Debugger.paused': onPaused(p); break;
    case 'Debugger.resumed': state.paused = null; saveState(); break;
    case 'HeapProfiler.addHeapSnapshotChunk': if (heapChunks) heapChunks.push(p.chunk); break;
  }
}

// ---- heap snapshot assembly ---------------------------------------------------
async function takeHeapSnapshot(file) {
  heapChunks = [];
  const r = await sendAndWait('HeapProfiler.takeHeapSnapshot', { reportProgress: false }, 120000);
  const chunks = heapChunks; heapChunks = null;
  if (r.error) throw new Error(errStr(r.error));
  const out = file || P(`heap-${Date.now()}.heapsnapshot`);
  fs.writeFileSync(out, chunks.join(''));
  return { file: out, bytes: fs.statSync(out).size };
}

// ---- control channel ----------------------------------------------------------
function readBody(req) { return new Promise((res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { try { res(JSON.parse(b || '{}')); } catch { res({}); } }); }); }
function reply(res, obj, code = 200) { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); }

// routes exempt from the guard (introspection / session management only)
const OPEN_ROUTES = new Set(['/state', '/pause', '/resume', '/teardown']);
const OPEN_TEARDOWN = '/teardown';
// route+body → mutating classification for the non-dev read-only rule
const isMutating = (url, body) =>
  (url === '/sock' && body.action === 'emit') ? 'sock emit' : null;

const routes = {
  async '/state'() {
    let shim = null;
    if (state.connected && !guarded()) shim = await evalValue('globalThis.__srvdt ? globalThis.__srvdt.status() : null').catch(() => null);
    return { ...state, shim, breakpoints: [...breakpoints].map(([id, b]) => ({ id, ...b })) };
  },
  async '/eval'(body) { const r = await runEval(body.expr, body.opts || {}); return r.error ? { error: errStr(r.error) } : { result: r.result }; },
  async '/routes'() {
    const v = await withExpressApp(collectRoutes.toString());
    return v.error ? { error: v.error } : { ok: true, routes: v.value };
  },
  async '/cdp'(body) { const r = await sendAndWait(body.method, body.params || {}, body.timeout || 15000); return r.error ? { error: errStr(r.error), result: r.result } : { result: r.result }; },
  async '/tap'(body) {
    const { name, action } = body;
    if (!['tee', 'httpIn', 'httpOut'].includes(name)) return { error: 'unknown tap (tee|httpIn|httpOut)' };
    await ensureShim();
    if (action === 'on') {
      const opts = name === 'httpIn' ? { bodies: state.capturingBodies || !!body.bodies } : {};
      const r = await evalValue(`globalThis.__srvdt.enable(${JSON.stringify(name)}, ${JSON.stringify(opts)})`);
      state.taps[name] = opts; if (body.bodies) state.capturingBodies = true; saveState();
      return { ok: true, result: r };
    }
    if (action === 'off') {
      const r = await evalValue(`globalThis.__srvdt.disable(${JSON.stringify(name)})`);
      delete state.taps[name]; saveState();
      return { ok: true, result: r };
    }
    return { error: 'unknown action (on|off)' };
  },
  async '/db'(body) {
    if (body.action === 'on') { try { return { ok: true, result: await attachMongoose() }; } catch (e) { return { error: e.message }; } }
    if (body.action === 'off') { state.dbAttached = false; saveState(); return { ok: true, note: 'db tap intent cleared (restores on next server restart; mongoose debug stays off after re-attach)' }; }
    if (body.action === 'explain') {
      // NO DB WRITES: reads get executionStats; writes/unknown get queryPlanner (never applied).
      const mode = explainMode(body.method);
      if (!state.guard?.allowed && mode === 'executionStats') return { error: 'executionStats runs the query; refused on non-dev session' };
      const q = JSON.stringify(body.args ?? {});
      const expr = `(async()=>{const m=globalThis.__srvdt&&globalThis.__srvdt.mongoose;if(!m)return {error:'db tap not attached (db on)'};
        try{const c=m.connection.db.collection(${JSON.stringify(body.coll)});const q=${q};
          if(${JSON.stringify(body.method)}==='aggregate')return await c.aggregate(Array.isArray(q)?q:[q]).explain(${JSON.stringify(mode)});
          const filter=Array.isArray(q)?q[0]:q;return await c.find(filter||{}).explain(${JSON.stringify(mode)});
        }catch(e){return {error:String(e&&e.message||e)}}})()`;
      try { return { ok: true, mode, result: await evalValue(expr) }; } catch (e) { return { error: e.message }; }
    }
    return { error: 'unknown db action (on|off|explain)' };
  },
  async '/sock'(body) {
    if (body.action === 'on') { try { return { ok: true, result: await attachSocketIO() }; } catch (e) { return { error: e.message }; } }
    if (body.action === 'off') { state.sockAttached = false; saveState(); return { ok: true }; }
    if (body.action === 'rooms') {
      const expr = `(function(){const io=globalThis.__srvdt&&globalThis.__srvdt.io;if(!io)return {error:'sock tap not attached (run sock on)'};
        const out={};for(const [name,nsp] of io._nsps||[]){const rooms={};for(const [room,sids] of nsp.adapter.rooms||[]){rooms[room]=[...sids];}out[name]={clients:nsp.sockets?nsp.sockets.size:0,rooms};}return out;})()`;
      try { return { ok: true, result: await evalValue(expr) }; } catch (e) { return { error: e.message }; }
    }
    if (body.action === 'emit') {
      const expr = `(function(){const io=globalThis.__srvdt&&globalThis.__srvdt.io;if(!io)return 'sock tap not attached';
        const t=${JSON.stringify(body.to || '')};const args=${JSON.stringify([body.event, ...(body.args || [])])};
        (t?io.to(t):io).emit(...args);return 'emitted';})()`;
      try { return { ok: true, result: await evalValue(expr) }; } catch (e) { return { error: e.message }; }
    }
    return { error: 'unknown sock action (on|off|rooms|emit)' };
  },
  async '/wrap'(body) {
    if (body.action === 'add') {
      try {
        const liveId = await addWrap(body.expr, body.label);
        state.wraps.push({ expr: body.expr, label: body.label || body.expr, liveId }); saveState();
        return { ok: true, id: liveId };
      } catch (e) { return { error: e.message }; }
    }
    if (body.action === 'off') {
      const i = state.wraps.findIndex((w) => w.liveId === +body.id || w.expr === body.id);
      if (i === -1) return { error: 'no such wrap' };
      const [w] = state.wraps.splice(i, 1); saveState();
      const r = await evalValue(`globalThis.__srvdt.unwrap(${+w.liveId})`).catch((e) => 'err:' + e.message);
      return { ok: true, removed: w.expr, live: r };
    }
    if (body.action === 'list') return { ok: true, wraps: state.wraps };
    return { error: 'unknown wrap action (add|off|list)' };
  },
  async '/watch'(body) {
    if (body.action === 'add') {
      const id = body.id || 'w' + (state.watches.length + 1);
      try { await evalValue(`globalThis.__srvdt.addWatch(${JSON.stringify(id)}, ${JSON.stringify(body.expr)}, ${+body.interval || 2000})`); } catch (e) { return { error: e.message }; }
      state.watches = state.watches.filter((w) => w.id !== id);
      state.watches.push({ id, expr: body.expr, interval: +body.interval || 2000 }); saveState();
      return { ok: true, id };
    }
    if (body.action === 'rm') {
      state.watches = state.watches.filter((w) => w.id !== body.id); saveState();
      const r = await evalValue(`globalThis.__srvdt.rmWatch(${JSON.stringify(body.id)})`).catch(() => false);
      return { ok: true, live: r };
    }
    return { error: 'unknown watch action (add|rm)' };
  },
  async '/dbg'(body) {
    const a = body.action;
    if (a === 'state') return { paused: state.paused, exceptionsMode: state.exceptionsMode, breakpoints: [...breakpoints].map(([id, b]) => ({ id, ...b })) };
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
    if (a === 'breakRoute') { try { return { ok: true, ...(await setBreakRoute(body.method, body.path)) }; } catch (e) { return { error: e.message }; } }
    if (a === 'unbreak') { const bp = breakpoints.get(+body.id); if (!bp) return { error: 'no such breakpoint' }; if (bp.cdpId) await sendAndWait('Debugger.removeBreakpoint', { breakpointId: bp.cdpId }); breakpoints.delete(+body.id); return { ok: true }; }
    return { error: 'unknown dbg action' };
  },
  async '/profile'(body) {
    if (body.action === 'start') { await sendAndWait('Profiler.enable'); await sendAndWait('Profiler.setSamplingInterval', { interval: body.interval || 100 }); const r = await sendAndWait('Profiler.start'); return r.error ? { error: errStr(r.error) } : { ok: true }; }
    if (body.action === 'stop') { const r = await sendAndWait('Profiler.stop', {}, 60000); if (r.error) return { error: errStr(r.error) }; const out = body.file || P(`cpu-${Date.now()}.cpuprofile`); fs.writeFileSync(out, JSON.stringify(r.result.profile)); return { ok: true, file: out, samples: r.result.profile?.samples?.length || 0 }; }
    return { error: 'unknown profile action' };
  },
  async '/coverage'(body) {
    if (body.action === 'start') { await sendAndWait('Profiler.enable'); const r = await sendAndWait('Profiler.startPreciseCoverage', { callCount: true, detailed: true }); return r.error ? { error: errStr(r.error) } : { ok: true }; }
    if (body.action === 'stop') {
      const r = await sendAndWait('Profiler.takePreciseCoverage', {}, 60000);
      await sendAndWait('Profiler.stopPreciseCoverage');
      if (r.error) return { error: errStr(r.error) };
      const out = body.file || P(`coverage-${Date.now()}.json`);
      fs.writeFileSync(out, JSON.stringify(r.result));
      return { ok: true, file: out, scripts: r.result.result?.length || 0 };
    }
    return { error: 'unknown coverage action' };
  },
  async '/heap'(body) {
    if (body.action === 'snapshot') { try { return { ok: true, ...(await takeHeapSnapshot(body.file)) }; } catch (e) { return { error: e.message }; } }
    if (body.action === 'sampleStart') { await sendAndWait('HeapProfiler.enable'); const r = await sendAndWait('HeapProfiler.startSampling', { samplingInterval: body.interval || 32768 }); return r.error ? { error: errStr(r.error) } : { ok: true }; }
    if (body.action === 'sampleStop') {
      const r = await sendAndWait('HeapProfiler.stopSampling', {}, 60000);
      if (r.error) return { error: errStr(r.error) };
      const out = body.file || P(`heap-sample-${Date.now()}.heapprofile`);
      fs.writeFileSync(out, JSON.stringify(r.result.profile));
      return { ok: true, file: out };
    }
    return { error: 'unknown heap action (snapshot|sampleStart|sampleStop)' };
  },
  async '/pause'() { state.handoff = true; saveState(); if (ws && ws.readyState === 1) ws.close(); return { ok: true, detached: true }; },
  async '/resume'() { state.handoff = false; saveState(); if (!ws || ws.readyState !== 1) connect(); return { ok: true }; },
  async '/teardown'() {
    // remove all injected instrumentation from the server (restore stdout, unpatch
    // sockets/mongoose, clear watches/wraps) — called by the CLI before `stop`.
    if (!state.connected || guarded()) return { ok: true, note: 'nothing injected' };
    const r = await evalValue('globalThis.__srvdt ? globalThis.__srvdt.teardown() : "no-shim"').catch((e) => 'err:' + e.message);
    return { ok: true, result: r };
  },
};

const controlServer = http.createServer(async (req, res) => {
  if (req.url === '/ping') return res.end('ok');
  const route = routes[req.url];
  if (req.method !== 'POST' || !route) { res.writeHead(404); return res.end(); }
  try {
    const body = await readBody(req);
    if (!OPEN_ROUTES.has(req.url)) {
      const what = isMutating(req.url, body);
      const g = gate(guardState(), { mutating: !!what, what });
      if (!g.ok) return reply(res, { error: g.error });
    }
    reply(res, await route(body));
  } catch (e) { reply(res, { error: e.message }, 500); }
});
attachWSServer(controlServer, '/inspector', (conn) => {
  clients.add(conn); state.devtoolsClients = clients.size; saveState();
  log('devtools client connected; total', clients.size);
  conn.on('message', (str) => {
    let m; try { m = JSON.parse(str); } catch { return; }
    if (m.id == null || !ws || ws.readyState !== 1) return;
    const up = ++idc; muxMap.set(up, { client: conn, origId: m.id });
    try { ws.send(JSON.stringify({ id: up, method: m.method, params: m.params || {} })); } catch {}
  });
  conn.on('close', () => { clients.delete(conn); for (const [k, v] of muxMap) if (v.client === conn) muxMap.delete(k); state.devtoolsClients = clients.size; saveState(); });
});
controlServer.listen(CONTROL_PORT, '127.0.0.1', () => log('control server + mux on 127.0.0.1:' + CONTROL_PORT))
  .on('error', (e) => log('control server error:', e.message));

// ---- discovery + connection lifecycle -------------------------------------------
const exec = (cmd, args) => new Promise((res) => execFile(cmd, args, (err, stdout) => res(err ? '' : stdout.trim())));
async function findAppPid() {
  const out = await exec('lsof', ['-ti', `tcp:${APP_PORT}`, '-sTCP:LISTEN']);
  const pid = +out.split('\n')[0];
  return pid || null;
}
async function inspectorTargets() {
  try { return await (await fetch(`http://127.0.0.1:${INSPECT_PORT}/json/list`, { signal: AbortSignal.timeout(1500) })).json(); }
  catch { return null; }
}
async function ensureInspector(pid) {
  let list = await inspectorTargets();
  if (!list || !list.length) {
    log('inspector not up — sending SIGUSR1 to pid', pid);
    try { process.kill(pid, 'SIGUSR1'); } catch (e) { log('SIGUSR1 failed:', e.message); return null; }
    for (let i = 0; i < 25 && (!list || !list.length); i++) { await new Promise((r) => setTimeout(r, 200)); list = await inspectorTargets(); }
  }
  return list && list.find((t) => t.webSocketDebuggerUrl);
}

async function classifyAttached(pid) {
  const sig = await evalValue(`({dc:process.env.DOPPLER_CONFIG||null,de:process.env.DOPPLER_ENVIRONMENT||null,ne:process.env.NODE_ENV||null,cwd:process.cwd(),pid:process.pid})`);
  if (!sig) throw new Error('could not read env signals from the attached process');
  if (pid && sig.pid !== pid) throw new Error(`inspector on :${INSPECT_PORT} belongs to pid ${sig.pid}, but the server on :${APP_PORT} is pid ${pid} — refusing to adopt`);
  if (EXPECT_CWD && !String(sig.cwd).toLowerCase().startsWith(EXPECT_CWD.toLowerCase())) {
    throw new Error(`attached process cwd "${sig.cwd}" is not the server repo (${EXPECT_CWD}) — refusing to adopt`);
  }
  let cls = classifyEnv({ dopplerConfig: sig.dc, dopplerEnvironment: sig.de, nodeEnv: sig.ne });
  if (!cls.allowed && cls.env === 'unknown') {
    // last signal: mongo connection host (host only — never the connection string)
    const host = await evalValue(`(function(){try{var m=${REQ}("mongoose");m=m&&m.default?m.default:m;return (m&&m.connection&&m.connection.host)||null}catch(e){return null}})()`).catch(() => null);
    if (host) cls = classifyEnv({ mongoHost: host });
  }
  return { ...cls, approved: !cls.allowed && ALLOW_ENV === cls.env };
}

async function onConnected(pid) {
  reconnectDelay = 1000;
  send('Runtime.enable');
  try {
    state.guard = await classifyAttached(pid);
  } catch (e) {
    state.error = e.message; state.guard = { env: 'unknown', source: 'none', allowed: false, reason: e.message, approved: false };
    log('identity/guard error:', e.message);
    saveState();
    try { ws.close(); } catch {}
    return;
  }
  state.connected = true; state.error = null; state.appPid = pid;
  log('attached to pid', pid, 'guard:', JSON.stringify(state.guard));
  if (guarded()) { log('GUARDED — env', state.guard.env, '— no shim, no taps'); saveState(); return; }
  send('Log.enable');
  send('Debugger.enable');
  sendAndWait('Debugger.setAsyncCallStackDepth', { maxDepth: 16 }).catch(() => {});
  sendAndWait('Network.enable', {}, 3000).then((net) => { state.networkDomain = !net.error; }); // experimental on Node — fine if it errors
  scripts.clear(); state.paused = null;
  saveState();
  try { await injectShim(); await applyIntent(); } catch (e) { log('shim/intent apply error:', e.message); }
}
async function connect() {
  if (state.handoff) { log('handoff mode — not attaching'); return; }
  const pid = await findAppPid();
  if (!pid) { state.connected = false; saveState(); return setTimeout(connect, 2000); }
  const target = await ensureInspector(pid);
  if (!target) { state.connected = false; state.error = `server pid ${pid} found on :${APP_PORT} but no inspector on :${INSPECT_PORT}`; saveState(); return setTimeout(connect, 2000); }
  state.target = target.title || target.url;
  log('attaching to', state.target, target.webSocketDebuggerUrl);
  ws = new WebSocket(target.webSocketDebuggerUrl);
  ws.addEventListener('open', () => onConnected(pid));
  ws.addEventListener('message', onMessage);
  ws.addEventListener('error', (e) => log('ws error:', e.message || ''));
  ws.addEventListener('close', () => {
    const was = state.connected;
    state.connected = false; state.paused = null; saveState();
    if (state.handoff) { log('detached for DevTools hand-off'); return; }
    log('disconnected' + (was ? ' (server restart?)' : '') + '; reconnecting in', reconnectDelay, 'ms');
    setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 5000);
  });
}

process.on('SIGTERM', () => { saveState(); process.exit(0); });
process.on('SIGINT', () => { saveState(); process.exit(0); });
// fresh session: truncate streams so record ids (#r/#q) are clean and don't collide with
// a previous connector run. Only runs at real process startup, never on nodemon reconnect.
for (const f of [CONSOLE, NET, SOCK, DB, EVENTS]) { try { fs.writeFileSync(f, ''); } catch {} }
saveState();
connect();
