#!/usr/bin/env node
// server-devtools connector: holds the single V8-inspector CDP session to the local
// Node server and exposes it to the CLI over a control channel. Finds the server by
// its listen port, opens the inspector with SIGUSR1 (no restart), classifies the
// environment BEFORE injecting anything (fail-closed dev-only guard), then streams
// console/net/db/sock/trace events to JSONL files. Zero deps — Node 22 built-ins.
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import os from "node:os";
import { execFile } from "node:child_process";
import { classifyEnv } from "./lib/envguard.mjs";
import {
  makeShim,
  BINDING,
  tapOn,
  tapOff,
  TAP_STATUS,
  MODULE_HANDLES,
  wrapExpr,
  unwrapExpr,
  watchExpr,
  unwatchExpr,
} from "./lib/shim.mjs";
import { indexSourceMap, resolveToGenerated } from "./lib/sourcemap.mjs";
import { attachWSServer } from "./lib/wsserver.mjs";

// ---- configuration ------------------------------------------------------------
const CONFIG = {
  targetPort: +(process.env.TARGET_PORT || 1234), // where the server listens
  inspectPort: +(process.env.INSPECT_PORT || 9229), // where SIGUSR1 opens the inspector
  controlPort: +(process.env.CONTROL_PORT || 8098), // our CLI control channel (rn-devtools owns 8099)
  serverDir:
    process.env.SERVER_DIR || path.join(os.homedir(), "documents/server"),
  runtimeDir:
    process.env.RUNTIME_DIR || path.join(import.meta.dirname, ".runtime"),
  allowEnv: process.env.ALLOW_ENV || "", // explicit non-dev approval (from `start --allow-env`)
  captureBodies: process.env.CAPTURE_BODIES === "1",
};
const TIMING = {
  reconnectMinMs: 1000,
  reconnectMaxMs: 8000,
  inspectorPollMs: 300,
  inspectorPollTries: 20,
  stateSaveMs: 15000,
  restoreDelayMs: 600,
  breakpointRestoreMs: 1200,
  cdpTimeoutMs: 15000,
  heapTimeoutMs: 120000,
};
const LIMITS = {
  maxJsonlLines: 20000,
  consoleDedupeWindowMs: 400,
  consoleDedupeRing: 40,
};
const DEFAULT_TAPS = {
  console: {},
  http: { bodies: CONFIG.captureBodies },
  db: {},
};
const FILES = {
  console: "console.jsonl",
  net: "net.jsonl",
  sock: "sock.jsonl",
  db: "db.jsonl",
  traces: "traces.jsonl",
};
/** Which stream each shim record lands in, by its `tap` field. */
const TAP_STREAMS = {
  stdout: "console",
  stderr: "console",
  "http.in": "net",
  "http.out": "net",
  db: "db",
  sock: "sock",
  wrap: "traces",
  watch: "traces",
};
const GUARD_OPEN_ROUTES = new Set(["/ping", "/guard", "/resume", "/pause"]);
const CLASSIFY_EXPR = `JSON.stringify({ cwd: process.cwd(), pid: process.pid,
  dopplerConfig: process.env.DOPPLER_CONFIG, dopplerEnvironment: process.env.DOPPLER_ENVIRONMENT, nodeEnv: process.env.NODE_ENV })`;
const MONGO_HOST_EXPR = `(function () { try {
  var cache = process.getBuiltinModule('node:module')._cache, keys = Object.keys(cache);
  for (var i = 0; i < keys.length; i++) if (keys[i].slice(-34) === '/node_modules/mongoose/index.js') {
    var m = cache[keys[i]].exports; return (m.connection && m.connection.host) || ''; }
  return ''; } catch (e) { return ''; } })()`;

fs.mkdirSync(CONFIG.runtimeDir, { recursive: true });
const P = (f) => path.join(CONFIG.runtimeDir, f);
const LOG = P("connector.log");
const STATE = P("state.json");

// ---- state (intent persists across connector restarts) --------------------------
const prior = (() => {
  try {
    return JSON.parse(fs.readFileSync(STATE, "utf8"));
  } catch {
    return {};
  }
})();
const state = {
  connected: false,
  parked: false,
  handoff: false,
  since: Date.now(),
  pid: process.pid,
  controlPort: CONFIG.controlPort,
  targetPort: CONFIG.targetPort,
  targetPid: null,
  env: null,
  verdict: null,
  reason: "not yet attached",
  readOnly: false,
  allowEnv: CONFIG.allowEnv,
  taps: prior.taps || { ...DEFAULT_TAPS },
  wraps: prior.wraps || [], // [{ id, target, stale? }]
  watches: prior.watches || [], // [{ id, expr, intervalMs }]
  exceptionsMode: prior.exceptionsMode || "none",
  paused: null,
  devtoolsClients: 0,
  lastEventTs: null,
  counts: { console: 0, net: 0, sock: 0, db: 0, traces: 0 },
  wrapSeq: prior.wrapSeq || 0,
  watchSeq: prior.watchSeq || 0,
};

// ---- io helpers ------------------------------------------------------------------
function log(...a) {
  try {
    fs.appendFileSync(LOG, `[${new Date().toISOString()}] ${a.join(" ")}\n`);
  } catch {}
}
function saveState() {
  try {
    fs.writeFileSync(STATE, JSON.stringify(state, null, 2));
  } catch {}
}
function append(stream, obj) {
  try {
    fs.appendFileSync(P(FILES[stream]), JSON.stringify(obj) + "\n");
    state.counts[stream]++;
    state.lastEventTs = Date.now();
  } catch {}
}
function trimFile(f) {
  try {
    const lines = fs.readFileSync(P(f), "utf8").split("\n").filter(Boolean);
    if (lines.length > LIMITS.maxJsonlLines)
      fs.writeFileSync(
        P(f),
        lines.slice(-LIMITS.maxJsonlLines).join("\n") + "\n",
      );
  } catch {}
}
setInterval(() => {
  Object.values(FILES).forEach(trimFile);
  saveState();
}, TIMING.stateSaveMs).unref();
const errStr = (e) =>
  e == null
    ? null
    : e.message || (typeof e === "string" ? e : JSON.stringify(e));
const execOut = (cmd, args) =>
  new Promise((res) =>
    execFile(cmd, args, (err, stdout) => res(err ? "" : stdout.trim())),
  );

// ---- CDP transport ------------------------------------------------------------------
let ws,
  idc = 0,
  reconnectDelay = TIMING.reconnectMinMs;
const replyWaiters = new Map();
const send = (method, params = {}) => {
  const id = ++idc;
  ws.send(JSON.stringify({ id, method, params }));
  return id;
};
function sendAndWait(method, params = {}, timeout = TIMING.cdpTimeoutMs) {
  return new Promise((resolve) => {
    if (!ws || ws.readyState !== 1)
      return resolve({ error: "connector not attached to the server" });
    const id = send(method, params);
    replyWaiters.set(id, resolve);
    setTimeout(() => {
      if (replyWaiters.has(id)) {
        replyWaiters.delete(id);
        resolve({ error: `${method} timeout` });
      }
    }, timeout);
  });
}
// V8's Runtime.evaluate awaits a RETURNED promise (awaitPromise), but rejects the
// `await` keyword at top level. Wrap such expressions in an async IIFE so both the
// keyword form (`await foo()`) and the plain-promise form resolve to a value.
const AWAIT_KEYWORD = /\bawait\b/;
function wrapForAwait(expression) {
  return AWAIT_KEYWORD.test(expression) && !/^\s*\(async/.test(expression)
    ? `(async () => (${expression}))()`
    : expression;
}
const runEval = (expression, extra = {}) =>
  sendAndWait("Runtime.evaluate", {
    expression: wrapForAwait(expression),
    returnByValue: true,
    awaitPromise: true,
    ...extra,
  });
async function evalValue(expression) {
  const r = await runEval(expression);
  if (r.error) throw new Error(errStr(r.error));
  if (r.result?.exceptionDetails)
    throw new Error(
      r.result.exceptionDetails.exception?.description || "eval exception",
    );
  return r.result?.result?.value;
}

// ---- environment guard (fail closed; runs before any injection) ----------------------
const guardBlocked = () => state.verdict !== "dev" && !state.readOnly;
async function classifyTarget(expectedPid) {
  const raw = await evalValue(CLASSIFY_EXPR);
  const sig = JSON.parse(raw);
  const realServerDir = fs.realpathSync.native(CONFIG.serverDir).toLowerCase();
  const realCwd = (() => {
    try {
      return fs.realpathSync.native(sig.cwd).toLowerCase();
    } catch {
      return String(sig.cwd).toLowerCase();
    }
  })();
  if (!realCwd.startsWith(realServerDir)) {
    return {
      env: "unknown",
      verdict: "guarded",
      reason: `attached process cwd ${sig.cwd} is not under ${CONFIG.serverDir} — wrong target`,
    };
  }
  if (expectedPid && sig.pid !== expectedPid) {
    return {
      env: "unknown",
      verdict: "guarded",
      reason: `attached pid ${sig.pid} is not the pid bound to :${CONFIG.targetPort} (${expectedPid})`,
    };
  }
  const signals = {
    dopplerConfig: sig.dopplerConfig,
    dopplerEnvironment: sig.dopplerEnvironment,
    nodeEnv: sig.nodeEnv,
  };
  if (
    !signals.dopplerConfig &&
    !signals.dopplerEnvironment &&
    !signals.nodeEnv
  ) {
    signals.mongoHost = await evalValue(MONGO_HOST_EXPR).catch(() => "");
  }
  return classifyEnv(signals);
}
function applyVerdict(v) {
  state.env = v.env;
  state.verdict = v.verdict;
  state.reason = v.reason;
  state.readOnly =
    v.verdict !== "dev" && !!CONFIG.allowEnv && CONFIG.allowEnv === v.env;
  saveState();
}

// ---- console dedupe (consoleAPICalled vs stdout tee see the same line) ---------------
const recentConsole = [];
function rememberConsole(text) {
  recentConsole.push({ text: text.trim(), t: Date.now() });
  if (recentConsole.length > LIMITS.consoleDedupeRing) recentConsole.shift();
}
function seenRecently(text) {
  const now = Date.now(),
    trimmed = text.trim();
  return recentConsole.some(
    (r) => r.text === trimmed && now - r.t < LIMITS.consoleDedupeWindowMs,
  );
}

// ---- capture routing -------------------------------------------------------------------
function fmtArg(a) {
  if (a == null) return "null";
  if (a.value !== undefined)
    return typeof a.value === "object"
      ? JSON.stringify(a.value)
      : String(a.value);
  if (a.unserializableValue !== undefined) return String(a.unserializableValue);
  if (a.preview?.properties) {
    const props = a.preview.properties
      .map((p) => `${p.name}: ${p.value}`)
      .join(", ");
    return `${a.className || a.subtype || a.type}{ ${props}${a.preview.overflow ? ", …" : ""} }`;
  }
  return a.description || a.type || "";
}
function onShimRecord(rec) {
  const stream = TAP_STREAMS[rec.tap];
  if (!stream) return;
  if (rec.tap === "stdout" || rec.tap === "stderr") {
    const text = String(rec.text ?? "");
    if (!text.trim() || seenRecently(text)) return;
    append("console", {
      t: rec.t,
      level: rec.tap,
      text: text.replace(/\n$/, ""),
    });
    return;
  }
  append(stream, rec);
}
function onConsoleAPI(p) {
  const frame = p.stackTrace?.callFrames?.[0];
  const text = (p.args || []).map(fmtArg).join(" ");
  rememberConsole(text);
  append("console", {
    t: p.timestamp ? Math.round(p.timestamp) : Date.now(),
    level: p.type,
    text,
    src: frame
      ? `${(frame.url || "").split("/").pop()}:${frame.lineNumber}`
      : undefined,
  });
}

// ---- debugger: scripts, tsx inline sourcemaps, breakpoints ------------------------------
const scripts = new Map(); // scriptId -> { url, sourceMapURL }
const breakpoints = new Map(); // local id -> { kind, file, line, expr, cond, cdpId, resolvedLine }
const smCache = new Map(); // scriptId -> parsed index
let bpSeq = prior.bpSeq || 0;

function scriptForFile(fileSuffix) {
  const norm = "/" + fileSuffix.replace(/^\.?\//, "");
  for (const [scriptId, s] of scripts)
    if (s.url && s.url.replace(/\\/g, "/").endsWith(norm))
      return { scriptId, ...s };
  return null;
}
function sourceMapIndexFor(script) {
  if (smCache.has(script.scriptId)) return smCache.get(script.scriptId);
  const src = script.sourceMapURL || "";
  let index = null;
  if (src.startsWith("data:")) {
    const b64 = src.slice(src.indexOf("base64,") + "base64,".length);
    try {
      index = indexSourceMap(
        JSON.parse(Buffer.from(b64, "base64").toString("utf8")),
      );
    } catch (e) {
      log("sourcemap parse failed:", e.message);
    }
  }
  smCache.set(script.scriptId, index);
  return index;
}
async function setBreak({ file, line, cond, logExpr }) {
  const script = scriptForFile(file);
  if (!script)
    throw new Error(
      `no loaded script matches ${file} (is that module imported yet?)`,
    );
  const index = sourceMapIndexFor(script);
  const gen = index ? resolveToGenerated(index, file, +line) : null;
  const lineNumber = gen ? gen.line : +line - 1;
  const r = await sendAndWait("Debugger.setBreakpointByUrl", {
    url: script.url,
    lineNumber,
    ...(gen ? { columnNumber: gen.column } : {}),
    ...(cond ? { condition: cond } : {}),
  });
  if (r.error) throw new Error(errStr(r.error));
  const id = ++bpSeq;
  breakpoints.set(id, {
    kind: logExpr ? "logpoint" : "break",
    file,
    line: +line,
    expr: logExpr,
    cond,
    cdpId: r.result?.breakpointId,
    resolvedLine: gen ? gen.matchedLine : +line,
  });
  return { id, resolvedLine: gen ? gen.matchedLine : +line };
}
const bpByCdpId = (cdpId) =>
  [...breakpoints.values()].find((b) => b.cdpId === cdpId) || null;
async function onPaused(p) {
  const frames = (p.callFrames || []).map((f, i) => ({
    i,
    id: f.callFrameId,
    fn: f.functionName || "(anonymous)",
    url: scripts.get(f.location?.scriptId)?.url,
    line: f.location?.lineNumber,
    col: f.location?.columnNumber,
  }));
  const hitLog = (p.hitBreakpoints || [])
    .map(bpByCdpId)
    .find((b) => b && b.kind === "logpoint");
  if (hitLog && frames[0]) {
    const r = await sendAndWait("Debugger.evaluateOnCallFrame", {
      callFrameId: frames[0].id,
      expression: hitLog.expr,
      returnByValue: true,
    });
    const v = r.result?.result?.value ?? r.result?.result?.description;
    append("console", {
      t: Date.now(),
      level: "log",
      text: `[logpoint ${hitLog.file}:${hitLog.line}] ${typeof v === "object" ? JSON.stringify(v) : v}`,
      src: `${hitLog.file}:${hitLog.line}`,
    });
    await sendAndWait("Debugger.resume");
    return;
  }
  state.paused = {
    reason: p.reason,
    data: p.data,
    hitBreakpoints: p.hitBreakpoints || [],
    frames,
    ts: Date.now(),
    asyncStack: (p.asyncStackTrace?.callFrames || []).map((f) => ({
      fn: f.functionName || "(anonymous)",
      url: f.url,
      line: f.lineNumber,
    })),
  };
  saveState();
  log(
    "paused:",
    p.reason,
    frames[0] ? `${frames[0].fn} @ ${frames[0].url}:${frames[0].line}` : "",
  );
}

// ---- heap snapshot assembly ---------------------------------------------------------------
let heapChunks = null;
async function takeHeapSnapshot(file) {
  heapChunks = [];
  const r = await sendAndWait(
    "HeapProfiler.takeHeapSnapshot",
    { reportProgress: false },
    TIMING.heapTimeoutMs,
  );
  const chunks = heapChunks;
  heapChunks = null;
  if (r.error) throw new Error(errStr(r.error));
  const out = file || P(`heap-${Date.now()}.heapsnapshot`);
  fs.writeFileSync(out, chunks.join(""));
  return { file: out, bytes: fs.statSync(out).size };
}

// ---- CDP event router -----------------------------------------------------------------------
const clients = new Set();
const muxMap = new Map();
function onMessage(ev) {
  let msg;
  try {
    msg = JSON.parse(ev.data);
  } catch {
    return;
  }
  if (msg.id != null) {
    if (muxMap.has(msg.id)) {
      const m = muxMap.get(msg.id);
      muxMap.delete(msg.id);
      if (!m.client.closed)
        m.client.send(JSON.stringify({ ...msg, id: m.origId }));
      return;
    }
    if (replyWaiters.has(msg.id)) {
      replyWaiters.get(msg.id)({ result: msg.result, error: msg.error });
      replyWaiters.delete(msg.id);
    }
    return;
  }
  if (!msg.method) return;
  if (clients.size) {
    for (const c of clients) if (!c.closed) c.send(ev.data);
  }
  state.lastEventTs = Date.now();
  const p = msg.params || {};
  switch (msg.method) {
    case "Runtime.consoleAPICalled":
      onConsoleAPI(p);
      break;
    case "Runtime.exceptionThrown": {
      const d = p.exceptionDetails || {};
      append("console", {
        t: Date.now(),
        level: "error",
        text: d.exception?.description || d.text || "exception",
        src: d.url ? `${d.url.split("/").pop()}:${d.lineNumber}` : undefined,
      });
      break;
    }
    case "Runtime.bindingCalled":
      if (p.name === BINDING) {
        try {
          onShimRecord(JSON.parse(p.payload));
        } catch {}
      }
      break;
    case "Debugger.scriptParsed":
      scripts.set(p.scriptId, { url: p.url, sourceMapURL: p.sourceMapURL });
      break;
    case "Debugger.paused":
      onPaused(p);
      break;
    case "Debugger.resumed":
      state.paused = null;
      saveState();
      break;
    case "HeapProfiler.addHeapSnapshotChunk":
      if (heapChunks) heapChunks.push(p.chunk);
      break;
  }
}

// ---- discovery + attach flow ------------------------------------------------------------------
async function findTargetPid() {
  const out = await execOut("lsof", [
    "-nP",
    `-iTCP:${CONFIG.targetPort}`,
    "-sTCP:LISTEN",
    "-t",
  ]);
  const pid = +out.split("\n")[0];
  return Number.isFinite(pid) && pid > 0 ? pid : null;
}
async function inspectorTarget() {
  try {
    const list = await (
      await fetch(`http://127.0.0.1:${CONFIG.inspectPort}/json/list`)
    ).json();
    return list.find((t) => t.webSocketDebuggerUrl) || null;
  } catch {
    return null;
  }
}
async function inspectorPortOwner() {
  const out = await execOut("lsof", [
    "-nP",
    `-iTCP:${CONFIG.inspectPort}`,
    "-sTCP:LISTEN",
    "-t",
  ]);
  const pid = +out.split("\n")[0];
  return Number.isFinite(pid) && pid > 0 ? pid : null;
}
async function ensureInspector(pid) {
  // Never attach to a foreign process: the inspector port must be free or already
  // owned by the pid bound to the target port (spec failure mode: ":9229 owned by a
  // different node process").
  const owner = await inspectorPortOwner();
  if (owner && owner !== pid) {
    state.reason = `:${CONFIG.inspectPort} is owned by pid ${owner}, not the server pid ${pid} — close that inspector or set INSPECT_PORT`;
    saveState();
    log(state.reason);
    return null;
  }
  if (owner === pid) return inspectorTarget();
  try {
    process.kill(pid, "SIGUSR1");
  } catch (e) {
    log("SIGUSR1 failed:", e.message);
    return null;
  }
  for (let i = 0; i < TIMING.inspectorPollTries; i++) {
    await new Promise((r) => setTimeout(r, TIMING.inspectorPollMs));
    const target = await inspectorTarget();
    if (target) return target;
  }
  return null;
}

async function restoreIntent() {
  if (state.exceptionsMode !== "none")
    await sendAndWait("Debugger.setPauseOnExceptions", {
      state: state.exceptionsMode,
    });
  await evalValue(MODULE_HANDLES).catch((e) =>
    log("module resolve:", e.message),
  );
  for (const [name, cfg] of Object.entries(state.taps)) {
    const status = await evalValue(tapOn(name, cfg)).catch(
      (e) => "error: " + e.message,
    );
    log("tap", name, "→", status);
  }
  for (const w of state.wraps) {
    const status = await evalValue(wrapExpr(w.target, w.id)).catch(
      (e) => "error: " + e.message,
    );
    w.stale = !/^wrapped/.test(String(status));
    log("wrap", w.target, "→", status);
  }
  for (const w of state.watches)
    await evalValue(watchExpr(w.id, w.expr, w.intervalMs)).catch(() => {});
  setTimeout(async () => {
    for (const [id, bp] of breakpoints) {
      try {
        const r = await setBreak(bp);
        breakpoints.delete(id);
        log("breakpoint re-resolved", bp.file + ":" + bp.line, "→ #" + r.id);
      } catch (e) {
        log("breakpoint restore failed:", e.message);
      }
    }
  }, TIMING.breakpointRestoreMs);
}

async function onConnected(expectedPid) {
  reconnectDelay = TIMING.reconnectMinMs;
  scripts.clear();
  smCache.clear();
  state.paused = null;
  await sendAndWait("Runtime.enable");
  const verdict = await classifyTarget(expectedPid).catch((e) => ({
    env: "unknown",
    verdict: "guarded",
    reason: "classification failed: " + e.message,
  }));
  applyVerdict(verdict);
  if (guardBlocked()) {
    log(
      "GUARDED:",
      verdict.reason,
      "— detaching (use --allow-env after explicit user approval)",
    );
    state.parked = true;
    state.connected = false;
    saveState();
    ws.close();
    return;
  }
  state.connected = true;
  state.targetPid = expectedPid;
  saveState();
  await sendAndWait("Log.enable");
  await sendAndWait("Debugger.enable");
  await sendAndWait("Debugger.setAsyncCallStackDepth", { maxDepth: 16 });
  await sendAndWait("Runtime.addBinding", { name: BINDING });
  const installed = await evalValue(makeShim()).catch(
    (e) => "error: " + e.message,
  );
  log(`attached to pid ${expectedPid} (${state.env}); shim: ${installed}`);
  setTimeout(
    () => restoreIntent().catch((e) => log("restore failed:", e.message)),
    TIMING.restoreDelayMs,
  );
}

async function connect() {
  if (state.handoff || state.parked) return;
  const pid = await findTargetPid();
  if (!pid) {
    state.connected = false;
    saveState();
    return setTimeout(connect, reconnectDelay);
  }
  const target = await ensureInspector(pid);
  if (!target) {
    state.reason = `could not open inspector on :${CONFIG.inspectPort} for pid ${pid} — is the port taken by another process?`;
    saveState();
    log(state.reason);
    return setTimeout(connect, reconnectDelay);
  }
  log("attaching to", target.webSocketDebuggerUrl, "target pid", pid);
  ws = new WebSocket(target.webSocketDebuggerUrl);
  ws.addEventListener("open", () =>
    onConnected(pid).catch((e) => log("onConnected failed:", e.message)),
  );
  ws.addEventListener("message", onMessage);
  ws.addEventListener("error", (e) => log("ws error:", e.message || ""));
  ws.addEventListener("close", () => {
    state.connected = false;
    state.paused = null;
    saveState();
    if (state.handoff) {
      log("detached for DevTools hand-off");
      return;
    }
    if (state.parked) {
      log("parked (guarded) — awaiting /resume or restart");
      return;
    }
    log(
      "disconnected; reconnecting in",
      reconnectDelay,
      "ms (server restart?)",
    );
    setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, TIMING.reconnectMaxMs);
  });
}

// ---- control channel --------------------------------------------------------------------------
function readBody(req) {
  return new Promise((res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      try {
        res(JSON.parse(b || "{}"));
      } catch {
        res({});
      }
    });
  });
}
function reply(res, obj, code = 200) {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}

const routes = {
  async "/guard"() {
    return {
      connected: state.connected,
      verdict: state.verdict,
      env: state.env,
      reason: state.reason,
      readOnly: state.readOnly,
      parked: state.parked,
      targetPid: state.targetPid,
    };
  },
  async "/eval"(body) {
    const r = await runEval(body.expr, body.opts || {});
    return r.error ? { error: errStr(r.error) } : { result: r.result };
  },
  async "/cdp"(body) {
    const r = await sendAndWait(body.method, body.params || {});
    return r.error
      ? { error: errStr(r.error), result: r.result }
      : { result: r.result };
  },
  async "/tap"(body) {
    const { name, action } = body;
    if (action === "on") {
      state.taps[name] = body.cfg || {};
      saveState();
      return { ok: true, status: await evalValue(tapOn(name, body.cfg)) };
    }
    if (action === "off") {
      delete state.taps[name];
      saveState();
      return { ok: true, status: await evalValue(tapOff(name)) };
    }
    if (action === "status")
      return { ok: true, status: JSON.parse(await evalValue(TAP_STATUS)) };
    return { error: "unknown tap action (on|off|status)" };
  },
  async "/wrap"(body) {
    if (body.action === "add") {
      const id = ++state.wrapSeq;
      const status = await evalValue(wrapExpr(body.target, id));
      if (!/^wrapped/.test(String(status))) return { error: String(status) };
      state.wraps.push({ id, target: body.target });
      saveState();
      return { ok: true, id, status };
    }
    if (body.action === "remove") {
      const status = await evalValue(unwrapExpr(+body.id)).catch(
        (e) => e.message,
      );
      state.wraps = state.wraps.filter((w) => w.id !== +body.id);
      saveState();
      return { ok: true, status };
    }
    if (body.action === "list") return { ok: true, wraps: state.wraps };
    return { error: "unknown wrap action (add|remove|list)" };
  },
  async "/watch"(body) {
    if (body.action === "add") {
      const id = ++state.watchSeq;
      const status = await evalValue(watchExpr(id, body.expr, body.intervalMs));
      if (!/^watching/.test(String(status))) return { error: String(status) };
      state.watches.push({ id, expr: body.expr, intervalMs: body.intervalMs });
      saveState();
      return { ok: true, id, status };
    }
    if (body.action === "remove") {
      const status = await evalValue(unwatchExpr(+body.id)).catch(
        (e) => e.message,
      );
      state.watches = state.watches.filter((w) => w.id !== +body.id);
      saveState();
      return { ok: true, status };
    }
    if (body.action === "list") return { ok: true, watches: state.watches };
    return { error: "unknown watch action (add|remove|list)" };
  },
  async "/dbg"(body) {
    const a = body.action;
    if (a === "state")
      return {
        paused: state.paused,
        exceptionsMode: state.exceptionsMode,
        breakpoints: [...breakpoints].map(([id, b]) => ({ id, ...b })),
      };
    if (a === "exceptions") {
      const r = await sendAndWait("Debugger.setPauseOnExceptions", {
        state: body.mode,
      });
      if (r.error) return { error: errStr(r.error) };
      state.exceptionsMode = body.mode;
      saveState();
      return { ok: true, mode: body.mode };
    }
    if (a === "resume") {
      const r = await sendAndWait("Debugger.resume");
      return r.error ? { error: errStr(r.error) } : { ok: true };
    }
    if (a === "stepOver" || a === "stepInto" || a === "stepOut") {
      const r = await sendAndWait("Debugger." + a);
      return r.error ? { error: errStr(r.error) } : { ok: true };
    }
    if (a === "frameEval") {
      if (!state.paused) return { error: "not paused" };
      const fr = state.paused.frames[body.frame || 0];
      if (!fr) return { error: "no such frame" };
      const r = await sendAndWait("Debugger.evaluateOnCallFrame", {
        callFrameId: fr.id,
        expression: body.expr,
        returnByValue: true,
        generatePreview: true,
      });
      return r.error ? { error: errStr(r.error) } : { result: r.result };
    }
    if (a === "break" || a === "logpoint") {
      try {
        return {
          ok: true,
          ...(await setBreak({
            file: body.file,
            line: body.line,
            cond: body.cond,
            logExpr: a === "logpoint" ? body.expr : null,
          })),
        };
      } catch (e) {
        return { error: e.message };
      }
    }
    if (a === "unbreak") {
      const bp = breakpoints.get(+body.id);
      if (!bp) return { error: "no such breakpoint" };
      if (bp.cdpId)
        await sendAndWait("Debugger.removeBreakpoint", {
          breakpointId: bp.cdpId,
        });
      breakpoints.delete(+body.id);
      return { ok: true };
    }
    return { error: "unknown dbg action" };
  },
  async "/profile"(body) {
    if (body.action === "start") {
      await sendAndWait("Profiler.enable");
      await sendAndWait("Profiler.setSamplingInterval", {
        interval: body.interval || 200,
      });
      const r = await sendAndWait("Profiler.start");
      return r.error ? { error: errStr(r.error) } : { ok: true };
    }
    if (body.action === "stop") {
      const r = await sendAndWait("Profiler.stop", {}, TIMING.heapTimeoutMs);
      if (r.error) return { error: errStr(r.error) };
      const out = body.file || P(`cpu-${Date.now()}.cpuprofile`);
      fs.writeFileSync(out, JSON.stringify(r.result.profile));
      return {
        ok: true,
        file: out,
        samples: r.result.profile?.samples?.length || 0,
      };
    }
    return { error: "unknown profile action" };
  },
  async "/coverage"(body) {
    if (body.action === "start") {
      await sendAndWait("Profiler.enable");
      const r = await sendAndWait("Profiler.startPreciseCoverage", {
        callCount: true,
        detailed: true,
      });
      return r.error ? { error: errStr(r.error) } : { ok: true };
    }
    if (body.action === "stop") {
      const r = await sendAndWait(
        "Profiler.takePreciseCoverage",
        {},
        TIMING.heapTimeoutMs,
      );
      await sendAndWait("Profiler.stopPreciseCoverage");
      if (r.error) return { error: errStr(r.error) };
      const out = body.file || P(`coverage-${Date.now()}.json`);
      fs.writeFileSync(out, JSON.stringify(r.result.result));
      return { ok: true, file: out, scripts: r.result.result?.length || 0 };
    }
    return { error: "unknown coverage action" };
  },
  async "/heap"(body) {
    if (body.action === "snapshot") {
      try {
        return { ok: true, ...(await takeHeapSnapshot(body.file)) };
      } catch (e) {
        return { error: e.message };
      }
    }
    if (body.action === "sampleStart") {
      await sendAndWait("HeapProfiler.enable");
      const r = await sendAndWait("HeapProfiler.startSampling");
      return r.error ? { error: errStr(r.error) } : { ok: true };
    }
    if (body.action === "sampleStop") {
      const r = await sendAndWait(
        "HeapProfiler.stopSampling",
        {},
        TIMING.heapTimeoutMs,
      );
      if (r.error) return { error: errStr(r.error) };
      const out = body.file || P(`heap-${Date.now()}.heapprofile`);
      fs.writeFileSync(out, JSON.stringify(r.result.profile));
      return { ok: true, file: out };
    }
    return { error: "unknown heap action" };
  },
  async "/pause"() {
    state.handoff = true;
    saveState();
    if (ws && ws.readyState === 1) ws.close();
    return { ok: true, detached: true };
  },
  async "/resume"() {
    state.handoff = false;
    state.parked = false;
    saveState();
    if (!ws || ws.readyState !== 1) connect();
    return { ok: true };
  },
};

const controlServer = http.createServer(async (req, res) => {
  if (req.url === "/ping") return res.end("ok");
  const route = routes[req.url];
  if (req.method !== "POST" || !route) {
    res.writeHead(404);
    return res.end();
  }
  if (guardBlocked() && !GUARD_OPEN_ROUTES.has(req.url)) {
    return reply(res, {
      error: `guarded: ${state.reason} — non-dev targets need \`start --allow-env ${state.env}\` after explicit user approval`,
    });
  }
  try {
    reply(res, await route(await readBody(req)));
  } catch (e) {
    reply(res, { error: e.message }, 500);
  }
});
attachWSServer(controlServer, "/inspector", (conn) => {
  clients.add(conn);
  state.devtoolsClients = clients.size;
  saveState();
  conn.on("message", (str) => {
    let m;
    try {
      m = JSON.parse(str);
    } catch {
      return;
    }
    if (m.id == null || !ws || ws.readyState !== 1) return;
    const up = ++idc;
    muxMap.set(up, { client: conn, origId: m.id });
    try {
      ws.send(
        JSON.stringify({ id: up, method: m.method, params: m.params || {} }),
      );
    } catch {}
  });
  conn.on("close", () => {
    clients.delete(conn);
    for (const [k, v] of muxMap) if (v.client === conn) muxMap.delete(k);
    state.devtoolsClients = clients.size;
    saveState();
  });
});
controlServer
  .listen(CONFIG.controlPort, "127.0.0.1", () =>
    log(`control server + mux on 127.0.0.1:${CONFIG.controlPort}`),
  )
  .on("error", (e) => {
    log("control server error:", e.message);
    process.exit(1);
  });

process.on("SIGTERM", () => {
  saveState();
  process.exit(0);
});
process.on("SIGINT", () => {
  saveState();
  process.exit(0);
});
saveState();
connect();
