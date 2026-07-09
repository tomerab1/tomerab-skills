// The instrumentation payload injected into the target Node server over CDP.
//
// Unlike rn-devtools' concatenated-string shim, this one is a real function
// (`shimMain`) serialized with String(fn) at injection time. It must therefore be
// SELF-CONTAINED: no references to this module's scope — every constant it needs
// travels inside the `cfg` object. Tests eval the exact serialized payload, which
// both exercises the real code and enforces the no-closure constraint.
//
// Extending: a tap is one entry in the TAPS registry inside shimMain — an installer
// that receives its config and returns an uninstall function (or null if its
// prerequisites are missing). Everything else (toggle, status, teardown) is generic.

export const NS = '__srvdt';
export const BINDING = '__srvdt_emit';
export const SHIM_VERSION = 1;

/** diagnostics_channel names (verified live on this machine — see dc-probe). */
export const CHANNELS = {
  serverRequestStart: 'http.server.request.start',
  serverResponseFinish: 'http.server.response.finish',
  clientRequestCreated: 'http.client.request.created',
  clientResponseFinish: 'http.client.response.finish',
  undiciRequestCreate: 'undici:request:create',
  undiciRequestHeaders: 'undici:request:headers',
};

/** require.cache key suffixes for the CJS modules the taps hook (all deps are CJS). */
export const MODULE_HINTS = {
  mongoose: '/node_modules/mongoose/index.js',
  sioServer: '/node_modules/socket.io/dist/index.js',
  sioSocket: '/node_modules/socket.io/dist/socket.js',
  sioBroadcast: '/node_modules/socket.io/dist/broadcast-operator.js',
};

export const LIMITS = {
  ringBuffer: 5000,   // max buffered records when no binding is available
  textSlice: 8192,    // stdout/stderr line cap
  dataSlice: 2048,    // socket payload cap
  bodySlice: 4096,    // captured HTTP request body cap
  argsSlice: 2048,    // wrap/db args + watch value cap
  urlSlice: 2048,     // URL cap
  headerSlice: 256,   // individual header value cap
};

export const REDACTED_HEADERS = ['authorization', 'cookie', 'set-cookie', 'x-api-key'];

// ---------------------------------------------------------------------------------
// The injected runtime. SELF-CONTAINED — see module header.
// ---------------------------------------------------------------------------------
function shimMain(cfg) {
  'use strict';
  var g = globalThis;

  var prev = g[cfg.ns];
  if (prev && prev.installed && prev.v === cfg.version && prev.bind === cfg.bind) {
    return 'already@' + cfg.version;
  }
  var carried = { q: (prev && prev.q) || [], idc: (prev && prev.idc) || 0 };
  if (prev && prev.installed) { try { prev.teardown(); } catch (e) {} }

  function builtin(name) { try { return process.getBuiltinModule(name); } catch (e) { return null; } }

  var S = {
    v: cfg.version, bind: cfg.bind, ns: cfg.ns, installed: true,
    q: carried.q, idc: carried.idc, max: cfg.limits.ringBuffer,
    taps: {},     // name -> uninstall fn
    wraps: {},    // id -> { target, restore }
    watches: {},  // id -> { expr, timer }
    mods: {},     // resolved module handles (mongoose, socket.io internals)
    emitting: false,
  };
  g[cfg.ns] = S;

  // ---- serialization helpers ------------------------------------------------------
  function truncate(s, max) { s = String(s); return s.length > max ? s.slice(0, max) + '…(+' + (s.length - max) + ')' : s; }
  function safeJson(v, max) {
    var seen = typeof WeakSet === 'function' ? new WeakSet() : null;
    var out;
    try {
      out = JSON.stringify(v, function (k, val) {
        if (val && typeof val === 'object' && seen) { if (seen.has(val)) return '[circular]'; seen.add(val); }
        if (typeof val === 'bigint') return String(val);
        return val;
      });
    } catch (e) { out = '"[unserializable]"'; }
    return truncate(out == null ? 'null' : out, max);
  }
  /** Cap a value for a record: keep it structured if it serializes small, else a truncated string. */
  function capped(v, max) {
    if (v == null || typeof v === 'number' || typeof v === 'boolean') return v;
    if (typeof v === 'string') return truncate(v, max);
    var s = safeJson(v, max);
    try { return JSON.parse(s); } catch (e) { return s; }
  }

  // ---- emit: binding push, ring-buffer fallback, recursion-guarded -----------------
  function emit(rec) {
    if (S.emitting) return; // e.g. the binding itself writing to a tee'd stdout
    S.emitting = true;
    try {
      if (rec.t == null) rec.t = Date.now();
      var fn = cfg.bind && g[cfg.bind];
      if (typeof fn === 'function') { try { fn(JSON.stringify(rec)); return; } catch (e) {} }
      S.q.push(rec);
      if (S.q.length > S.max) S.q.splice(0, S.q.length - S.max);
    } finally { S.emitting = false; }
  }
  S.emit = emit;

  // ---- module discovery (CJS deps live in require.cache; the app itself is ESM) ----
  function moduleCache() {
    var m = builtin('node:module');
    if (m && m._cache) return m._cache;
    return (typeof require === 'function' && require.cache) || {};
  }
  S.resolveModules = function () {
    var cache = moduleCache(), found = {};
    Object.keys(cfg.moduleHints).forEach(function (name) {
      if (S.mods[name]) { found[name] = true; return; }
      var suffix = cfg.moduleHints[name], keys = Object.keys(cache);
      found[name] = false;
      for (var i = 0; i < keys.length; i++) {
        var entry = cache[keys[i]];
        if (keys[i].slice(-suffix.length) === suffix && entry && entry.exports) {
          S.mods[name] = entry.exports; found[name] = true; break;
        }
      }
    });
    return JSON.stringify(found);
  };

  // ---- tap: console (stdout/stderr tee — winston & morgan bypass console.*) --------
  function installConsoleTap() {
    var restores = [['stdout', process.stdout], ['stderr', process.stderr]].map(function (pair) {
      var tag = pair[0], stream = pair[1], orig = stream.write;
      stream.write = function (chunk) {
        try { emit({ tap: tag, text: truncate(chunk, cfg.limits.textSlice) }); } catch (e) {}
        return orig.apply(this, arguments);
      };
      return function () { stream.write = orig; };
    });
    return function () { restores.forEach(function (r) { r(); }); };
  }

  // ---- tap: http (in via http.server.*, out via http.client.* + undici:*) ----------
  function installHttpTap(tapCfg) {
    var dc = builtin('node:diagnostics_channel');
    if (!dc) return null;
    var inflight = new WeakMap(), outflight = new WeakMap(), subs = [];

    function redact(headers) {
      if (!headers) return undefined;
      var out = {};
      Object.keys(headers).forEach(function (k) {
        out[k] = cfg.redactedHeaders.indexOf(k.toLowerCase()) === -1
          ? truncate(headers[k], cfg.limits.headerSlice) : '(redacted)';
      });
      return out;
    }
    function sub(name, fn) {
      var handler = function (msg) { try { fn(msg || {}); } catch (e) {} };
      dc.subscribe(name, handler);
      subs.push([name, handler]);
    }
    function watchBody(req, meta) {
      if (!tapCfg.bodies || typeof req.on !== 'function') return;
      req.on('data', function (c) {
        if (meta.body.length < cfg.limits.bodySlice) meta.body += String(c).slice(0, cfg.limits.bodySlice - meta.body.length);
      });
    }

    sub(cfg.channels.serverRequestStart, function (m) {
      if (!m.request) return;
      var meta = { t0: Date.now(), body: '' };
      watchBody(m.request, meta);
      inflight.set(m.request, meta);
    });
    sub(cfg.channels.serverResponseFinish, function (m) {
      var meta = m.request && inflight.get(m.request);
      if (!meta) return;
      inflight.delete(m.request);
      var req = m.request, res = m.response || {};
      emit({
        tap: 'http.in', id: ++S.idc, method: req.method, url: truncate(req.url, cfg.limits.urlSlice),
        route: req.route && req.route.path ? (req.baseUrl || '') + req.route.path : undefined,
        status: res.statusCode, durMs: Date.now() - meta.t0,
        reqHeaders: redact(req.headers), body: meta.body || undefined,
      });
    });
    sub(cfg.channels.clientRequestCreated, function (m) { if (m.request) outflight.set(m.request, { t0: Date.now() }); });
    sub(cfg.channels.clientResponseFinish, function (m) {
      var meta = m.request && outflight.get(m.request);
      if (!meta) return;
      outflight.delete(m.request);
      emit({
        tap: 'http.out', kind: 'http', id: ++S.idc, method: m.request.method, host: m.request.host,
        url: truncate(String(m.request.host || '') + String(m.request.path || ''), cfg.limits.urlSlice),
        status: m.response && m.response.statusCode, durMs: Date.now() - meta.t0,
      });
    });
    sub(cfg.channels.undiciRequestCreate, function (m) { if (m.request) outflight.set(m.request, { t0: Date.now() }); });
    sub(cfg.channels.undiciRequestHeaders, function (m) {
      var meta = m.request && outflight.get(m.request);
      if (!meta) return;
      outflight.delete(m.request);
      emit({
        tap: 'http.out', kind: 'fetch', id: ++S.idc, method: m.request.method,
        url: truncate(String(m.request.origin || '') + String(m.request.path || ''), cfg.limits.urlSlice),
        status: m.response && m.response.statusCode, durMs: Date.now() - meta.t0,
      });
    });
    return function () { subs.forEach(function (p) { try { dc.unsubscribe(p[0], p[1]); } catch (e) {} }); };
  }

  // ---- tap: db (mongoose) -----------------------------------------------------------
  // Two hooks: Query/Aggregate exec wraps give durations; mongoose's debug callback
  // covers everything else (save, raw driver ops). An AsyncLocalStorage flag suppresses
  // the debug callback during a wrapped exec so each operation emits exactly once.
  // Observation only — the tap never issues an operation of its own (no-DB-writes rule).
  function installDbTap() {
    S.resolveModules();
    var mongoose = S.mods.mongoose;
    if (!mongoose || typeof mongoose.set !== 'function') return null;
    var hooks = builtin('node:async_hooks');
    var als = hooks && hooks.AsyncLocalStorage ? new hooks.AsyncLocalStorage() : null;
    var prevDebug = typeof mongoose.get === 'function' ? mongoose.get('debug') : undefined;

    function emitDb(coll, method, args, durMs) {
      emit({ tap: 'db', id: ++S.idc, coll: coll, method: method, args: capped(args, cfg.limits.argsSlice), durMs: durMs });
    }
    mongoose.set('debug', function (coll, method) {
      if (als && als.getStore() && als.getStore().viaExec) return;
      emitDb(coll, method, Array.prototype.slice.call(arguments, 2));
    });
    function wrapExec(proto, describe) {
      if (!proto || typeof proto.exec !== 'function') return function () {};
      var orig = proto.exec;
      proto.exec = function () {
        var self = this, args = arguments, t0 = Date.now();
        function run() { return orig.apply(self, args); }
        function done() { var d = describe(self); emitDb(d.coll, d.method, d.args, Date.now() - t0); }
        var out = als ? als.run({ viaExec: true }, run) : run();
        if (out && typeof out.then === 'function') {
          return out.then(function (v) { done(); return v; }, function (e) { done(); throw e; });
        }
        done();
        return out;
      };
      return function () { proto.exec = orig; };
    }
    var undoQuery = wrapExec(mongoose.Query && mongoose.Query.prototype, function (q) {
      return {
        coll: q.mongooseCollection && q.mongooseCollection.name, method: q.op,
        args: typeof q.getQuery === 'function' ? q.getQuery() : undefined,
      };
    });
    var undoAggregate = wrapExec(mongoose.Aggregate && mongoose.Aggregate.prototype, function (a) {
      return {
        coll: a._model && a._model.collection && a._model.collection.name, method: 'aggregate',
        args: typeof a.pipeline === 'function' ? a.pipeline() : undefined,
      };
    });
    return function () {
      undoQuery(); undoAggregate();
      try { mongoose.set('debug', prevDebug); } catch (e) {}
    };
  }

  // ---- tap: sock (socket.io server side) ---------------------------------------------
  function installSockTap() {
    S.resolveModules();
    var SocketClass = S.mods.sioSocket && S.mods.sioSocket.Socket;
    var BroadcastClass = S.mods.sioBroadcast && S.mods.sioBroadcast.BroadcastOperator;
    if (!SocketClass && !BroadcastClass) return null;
    var restores = [];
    function patch(proto, name, makeRecord) {
      if (!proto || typeof proto[name] !== 'function') return;
      var orig = proto[name];
      proto[name] = function () {
        try { emit(makeRecord(this, arguments)); } catch (e) {}
        return orig.apply(this, arguments);
      };
      restores.push(function () { proto[name] = orig; });
    }
    function tail(args, from) { return capped(Array.prototype.slice.call(args, from), cfg.limits.dataSlice); }
    patch(SocketClass && SocketClass.prototype, 'emit', function (self, args) {
      return { tap: 'sock', dir: 'out', sid: self.id, event: String(args[0]), data: tail(args, 1) };
    });
    patch(SocketClass && SocketClass.prototype, 'onevent', function (self, args) {
      var data = (args[0] && args[0].data) || [];
      return { tap: 'sock', dir: 'in', sid: self.id, event: String(data[0]), data: capped(data.slice(1), cfg.limits.dataSlice) };
    });
    patch(BroadcastClass && BroadcastClass.prototype, 'emit', function (self, args) {
      var rooms;
      try { rooms = self.rooms ? Array.from(self.rooms) : undefined; } catch (e) {}
      return { tap: 'sock', dir: 'out', sid: '(broadcast)', event: String(args[0]), rooms: rooms, data: tail(args, 1) };
    });
    return function () { restores.forEach(function (r) { r(); }); };
  }

  // ---- tap registry + generic toggle -------------------------------------------------
  var TAPS = { console: installConsoleTap, http: installHttpTap, db: installDbTap, sock: installSockTap };
  S.tapOn = function (name, tapCfg) {
    if (!TAPS[name]) return 'unknown tap: ' + name;
    if (S.taps[name]) return 'tap:' + name + ' already on';
    var undo;
    try { undo = TAPS[name](tapCfg || {}); } catch (e) { return 'tap:' + name + ' error: ' + (e && e.message); }
    if (!undo) return 'tap:' + name + ' unavailable (missing module?)';
    S.taps[name] = undo;
    return 'tap:' + name + ' on';
  };
  S.tapOff = function (name) {
    var undo = S.taps[name];
    if (!undo) return 'tap:' + name + ' not on';
    try { undo(); } catch (e) {}
    delete S.taps[name];
    return 'tap:' + name + ' off';
  };

  // ---- wrap: runtime method tracer ---------------------------------------------------
  S.wrap = function (id, target, getOwner, method) {
    if (S.wraps[id]) return 'wrap #' + id + ' already active';
    var owner;
    try { owner = getOwner(); } catch (e) { return 'wrap error: ' + (e && e.message); }
    if (!owner || typeof owner[method] !== 'function') return 'wrap error: ' + target + ' is not a function';
    var orig = owner[method];
    function report(phase, t0, extra) {
      var rec = { tap: 'wrap', id: id, target: target, phase: phase, durMs: Date.now() - t0 };
      Object.keys(extra).forEach(function (k) { rec[k] = extra[k]; });
      emit(rec);
    }
    owner[method] = function () {
      var t0 = Date.now(), args = capped(Array.prototype.slice.call(arguments), cfg.limits.argsSlice);
      try {
        var out = orig.apply(this, arguments);
        if (out && typeof out.then === 'function') {
          return out.then(
            function (v) { report('return', t0, { args: args, ret: capped(v, cfg.limits.argsSlice) }); return v; },
            function (e) { report('throw', t0, { args: args, err: String((e && e.message) || e) }); throw e; }
          );
        }
        report('return', t0, { args: args, ret: capped(out, cfg.limits.argsSlice) });
        return out;
      } catch (e) {
        report('throw', t0, { args: args, err: String((e && e.message) || e) });
        throw e;
      }
    };
    S.wraps[id] = { target: target, restore: function () { owner[method] = orig; } };
    return 'wrapped #' + id + ' ' + target;
  };
  S.unwrap = function (id) {
    var w = S.wraps[id];
    if (!w) return 'no wrap #' + id;
    try { w.restore(); } catch (e) {}
    delete S.wraps[id];
    return 'unwrapped #' + id;
  };

  // ---- watch: emit an expression's value when it changes ------------------------------
  S.watch = function (id, expr, intervalMs) {
    if (S.watches[id]) return 'watch #' + id + ' already active';
    var fn;
    try { fn = new Function('return (' + expr + ');'); } catch (e) { return 'watch error: ' + (e && e.message); }
    var last, hasLast = false;
    function tick() {
      var snap;
      try { snap = safeJson(fn(), cfg.limits.argsSlice); } catch (e) { snap = safeJson('[watch error: ' + ((e && e.message) || e) + ']', cfg.limits.argsSlice); }
      if (hasLast && snap === last) return;
      hasLast = true; last = snap;
      var value;
      try { value = JSON.parse(snap); } catch (e) { value = snap; }
      emit({ tap: 'watch', id: id, expr: expr, value: value });
    }
    var timer = setInterval(tick, intervalMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    tick();
    S.watches[id] = { expr: expr, timer: timer };
    return 'watching #' + id + ' every ' + intervalMs + 'ms';
  };
  S.unwatch = function (id) {
    var w = S.watches[id];
    if (!w) return 'no watch #' + id;
    clearInterval(w.timer);
    delete S.watches[id];
    return 'unwatched #' + id;
  };

  // ---- status / teardown ---------------------------------------------------------------
  S.status = function () {
    return JSON.stringify({
      installed: S.installed, v: S.v, bind: S.bind, q: S.q.length,
      taps: Object.keys(S.taps), wraps: Object.keys(S.wraps).map(Number),
      watches: Object.keys(S.watches).map(Number), mods: Object.keys(S.mods),
    });
  };
  S.teardown = function () {
    Object.keys(S.taps).forEach(function (n) { S.tapOff(n); });
    Object.keys(S.wraps).forEach(function (id) { S.unwrap(id); });
    Object.keys(S.watches).forEach(function (id) { S.unwatch(id); });
    S.installed = false;
    return 'removed';
  };

  return 'installed@' + cfg.version;
}

// ---------------------------------------------------------------------------------
// Expression builders — what the connector actually sends over Runtime.evaluate.
// ---------------------------------------------------------------------------------
function defaults() {
  return {
    ns: NS, bind: BINDING, version: SHIM_VERSION,
    channels: CHANNELS, moduleHints: MODULE_HINTS, limits: LIMITS, redactedHeaders: REDACTED_HEADERS,
  };
}

/** Full injection payload. `overrides.bind` may be '' for buffered (no-binding) mode. */
export function makeShim(overrides = {}) {
  const cfg = { ...defaults(), ...overrides };
  return `(${shimMain})(${JSON.stringify(cfg)})`;
}

const api = (call) => `(globalThis.${NS} ? globalThis.${NS}.${call} : 'not-installed')`;

export const DRAIN = `JSON.stringify(globalThis.${NS} && globalThis.${NS}.q.length ? globalThis.${NS}.q.splice(0, globalThis.${NS}.q.length) : [])`;
export const TEARDOWN = api('teardown()');
export const TAP_STATUS = `(globalThis.${NS} ? globalThis.${NS}.status() : ${JSON.stringify(JSON.stringify({ installed: false }))})`;
export const MODULE_HANDLES = api('resolveModules()');

export const tapOn = (name, cfg) => api(`tapOn(${JSON.stringify(name)}, ${JSON.stringify(cfg || {})})`);
export const tapOff = (name) => api(`tapOff(${JSON.stringify(name)})`);

/** Split "a.b.c.method" into owner expression + method name, wrap at runtime. */
export function wrapExpr(target, id) {
  const lastDot = target.lastIndexOf('.');
  if (lastDot === -1) throw new Error(`wrap target must be an owner.method path, got: ${target}`);
  const ownerExpr = target.slice(0, lastDot);
  const method = target.slice(lastDot + 1);
  return api(`wrap(${id}, ${JSON.stringify(target)}, function () { return (${ownerExpr}); }, ${JSON.stringify(method)})`);
}
export const unwrapExpr = (id) => api(`unwrap(${id})`);
export const watchExpr = (id, expr, intervalMs) => api(`watch(${id}, ${JSON.stringify(expr)}, ${intervalMs})`);
export const unwatchExpr = (id) => api(`unwatch(${id})`);
