// The instrumentation payload injected into the SERVER's Node process via
// Runtime.evaluate. Unlike rn-devtools' Hermes shim (a string), this one is a real
// function: tests call it directly in-process, and makeServerShim() stringifies it
// for injection — so it must stay fully self-contained (globalThis + process only;
// builtins come from process.getBuiltinModule, which works in any scope, no import).
//
// Taps (each independently toggleable, all pushing over one channel):
//   tee     — process.stdout/stderr.write patch; skips console.* calls (those arrive
//             structured via Runtime.consoleAPICalled) so nothing is double-counted.
//   httpIn  — diagnostics_channel http.server.request.start / response.finish.
//   httpOut — diagnostics_channel http.client.* (http/https module: axios) and
//             undici:request:* (global fetch, AWS SDK v3).
//   db      — attachMongoose(): mongoose.set('debug') for full coverage + a timed
//             Query/Aggregate exec wrap; pending-exec keys suppress the debug dup.
//   sock    — attachSocketIO(): namespace 'connection' intercept + Socket prototype
//             onevent/packet patch → open/in/out/close per sid.
//   wrap    — wrapMethod(owner, name): args/return/duration/throw per call, undoable.
//   watch   — addWatch(id, expr, ms): polls, emits only on change.
//
// Delivery: real-time push via a Runtime binding when the connector registered one,
// else a bounded ring buffer drained on an interval. Versioned + self-upgrading.

// Bump on ANY change to the injected code below — the self-upgrade is version-gated, so
// an unchanged version re-injects as `already@N` and your edit won't take effect.
export const SHIM_VERSION = 3;

export function installServerShim(cfg) {
  try {
    const g = globalThis;
    const V = cfg.v, BIND = cfg.bind || '';
    const old = g.__srvdt;
    if (old && old.installed && old.v === V && old.bind === BIND) return 'already@' + V;
    let q = [], idc = 0;
    if (old && old.installed) { try { old.teardown(); } catch (e) {} q = old.q || []; idc = old.idc || 0; }

    const builtin = (n) => (process.getBuiltinModule ? process.getBuiltinModule(n) : null);
    const dc = builtin('node:diagnostics_channel');
    const perf = builtin('node:perf_hooks');

    const tap = { v: V, bind: BIND, installed: true, q, max: 5000, idc, taps: {}, wraps: new Map(), watches: new Map(), wseq: 0, _restores: [] };

    tap.emit = (frame) => {
      if (!frame.t) frame.t = Date.now();
      const fn = BIND && g[BIND];
      if (typeof fn === 'function') { try { fn(JSON.stringify(frame)); return; } catch (e) {} }
      tap.q.push(frame);
      if (tap.q.length > tap.max) tap.q.splice(0, tap.q.length - tap.max);
    };
    tap.drain = () => JSON.stringify(tap.q.splice(0, tap.q.length));

    /** JSON-safe copy of any value, truncated; never throws. */
    const safe = (x) => {
      try {
        const s = JSON.stringify(x, (k, v) => (typeof v === 'function' ? '[fn]' : typeof v === 'bigint' ? String(v) : v));
        if (s === undefined) return x === undefined ? undefined : String(x);
        if (s.length > 8192) return s.slice(0, 8189) + '…';
        return JSON.parse(s);
      } catch (e) { try { return String(x); } catch (e2) { return '<unserializable>'; } }
    };
    const trunc = (s) => (s && s.length > 8192 ? s.slice(0, 8192) + '…' : s);

    // ---- event-loop monitor (for healthSnapshot) --------------------------------
    let eld = null;
    try { if (perf && perf.monitorEventLoopDelay) { eld = perf.monitorEventLoopDelay({ resolution: 20 }); eld.enable(); } } catch (e) {}

    // ---- toggleable taps: each returns its disposer ------------------------------
    const TAPS = {
      tee() {
        const so = process.stdout.write, se = process.stderr.write;
        const names = ['log', 'info', 'warn', 'error', 'debug', 'trace'];
        const consOrig = {};
        let inConsole = false;
        for (const m of names) if (typeof console[m] === 'function') {
          consOrig[m] = console[m];
          console[m] = function () { inConsole = true; try { return consOrig[m].apply(this, arguments); } finally { inConsole = false; } };
        }
        const mk = (orig, src) => function (chunk) {
          try {
            if (!inConsole) {
              const text = typeof chunk === 'string' ? chunk : chunk && chunk.toString ? chunk.toString('utf8') : String(chunk);
              if (text && text.trim()) tap.emit({ ch: 'console', src, text: trunc(text.replace(/\n$/, '')) });
            }
          } catch (e) {}
          return orig.apply(this, arguments);
        };
        process.stdout.write = mk(so, 'stdout');
        process.stderr.write = mk(se, 'stderr');
        return () => { process.stdout.write = so; process.stderr.write = se; for (const m of names) if (consOrig[m]) console[m] = consOrig[m]; };
      },

      httpIn(opts) {
        const bodies = !!(opts && opts.bodies);
        const starts = new WeakMap();
        const onStart = (msg) => { try { const req = msg && msg.request; if (req) starts.set(req, Date.now()); } catch (e) {} };
        const onFinish = (msg) => {
          try {
            const req = msg && msg.request, res = msg && msg.response;
            if (!req) return;
            // stash the Express app the first time we see one — the http.Server's request
            // listener is often an anonymous wrapper closure, so this is how `routes`
            // reaches the live app without cooperation.
            if (req.app && !tap.expressApp) tap.expressApp = req.app;
            const t0 = starts.get(req);
            const host = (req.headers && req.headers.host) || 'localhost';
            const route = req.route && req.route.path ? (req.baseUrl || '') + req.route.path : undefined;
            tap.emit({
              ch: 'net', dir: 'in', method: req.method, url: 'http://' + host + req.url, route,
              status: res && res.statusCode, ms: t0 ? Date.now() - t0 : null,
              reqHeaders: safe(req.headers),
              resHeaders: res && res.getHeaders ? safe(res.getHeaders()) : undefined,
              reqBody: bodies && req.body !== undefined ? safe(req.body) : undefined,
            });
          } catch (e) {}
        };
        dc.subscribe('http.server.request.start', onStart);
        dc.subscribe('http.server.response.finish', onFinish);
        return () => { dc.unsubscribe('http.server.request.start', onStart); dc.unsubscribe('http.server.response.finish', onFinish); };
      },

      httpOut() {
        const t0s = new WeakMap();
        // node:http / node:https (axios, aws-sdk v2)
        const hStart = (msg) => { try { if (msg && msg.request) t0s.set(msg.request, Date.now()); } catch (e) {} };
        const hFinish = (msg) => {
          try {
            const req = msg && msg.request, res = msg && msg.response;
            if (!req) return;
            const t0 = t0s.get(req);
            tap.emit({ ch: 'net', dir: 'out', via: 'http', method: req.method, url: (req.protocol || 'http:') + '//' + (req.host || '') + (req.path || ''), status: res && res.statusCode, ms: t0 ? Date.now() - t0 : null });
          } catch (e) {}
        };
        // undici (global fetch, AWS SDK v3)
        const uCreate = (msg) => { try { if (msg && msg.request) t0s.set(msg.request, Date.now()); } catch (e) {} };
        const uHeaders = (msg) => {
          try {
            const req = msg && msg.request, res = msg && msg.response;
            if (!req) return;
            const t0 = t0s.get(req);
            tap.emit({ ch: 'net', dir: 'out', via: 'undici', method: req.method, url: (req.origin || '') + (req.path || ''), status: res && res.statusCode, ms: t0 ? Date.now() - t0 : null });
          } catch (e) {}
        };
        const uError = (msg) => {
          try { const req = msg && msg.request; if (req) tap.emit({ ch: 'net', dir: 'out', via: 'undici', method: req && req.method, url: ((req && req.origin) || '') + ((req && req.path) || ''), failed: true, errorText: String(msg.error && msg.error.message || msg.error) }); } catch (e) {}
        };
        dc.subscribe('http.client.request.start', hStart);
        dc.subscribe('http.client.response.finish', hFinish);
        dc.subscribe('undici:request:create', uCreate);
        dc.subscribe('undici:request:headers', uHeaders);
        dc.subscribe('undici:request:error', uError);
        return () => {
          dc.unsubscribe('http.client.request.start', hStart);
          dc.unsubscribe('http.client.response.finish', hFinish);
          dc.unsubscribe('undici:request:create', uCreate);
          dc.unsubscribe('undici:request:headers', uHeaders);
          dc.unsubscribe('undici:request:error', uError);
        };
      },
    };

    tap.enable = (name, opts) => { if (tap.taps[name]) return name + ':already-on'; const make = TAPS[name]; if (!make) return 'unknown-tap:' + name; tap.taps[name] = make(opts || {}); return name + ':on'; };
    tap.disable = (name) => { const d = tap.taps[name]; if (!d) return name + ':already-off'; try { d(); } catch (e) {} delete tap.taps[name]; return name + ':off'; };

    // ---- db: mongoose ------------------------------------------------------------
    tap.attachMongoose = (mongoose) => {
      tap.mongoose = mongoose;
      const pendingExec = new Map(); // "coll:method" -> count of in-flight Query/Aggregate execs
      if (typeof mongoose.set === 'function') {
        let prevDebug = false; try { prevDebug = mongoose.get ? mongoose.get('debug') : false; } catch (e) {}
        tap._restores.push(() => { try { mongoose.set('debug', prevDebug); } catch (e) {} });
        mongoose.set('debug', function (coll, method) {
          try {
            if (pendingExec.get(coll + ':' + method)) return; // timed exec record covers it
            const args = Array.prototype.slice.call(arguments, 2);
            tap.emit({ ch: 'db', coll, method, args: safe(args), ms: null, src: 'debug' });
          } catch (e) {}
        });
      }
      const wrapExec = (proto, kind) => {
        if (!proto || typeof proto.exec !== 'function' || proto.exec.__srvdt) return;
        const orig = proto.exec;
        const wrapped = function () {
          const t0 = Date.now();
          let coll = '?', op = kind === 'agg' ? 'aggregate' : '?', args;
          try {
            coll = (this.model && this.model.collection && this.model.collection.name) || (this._model && this._model.collection && this._model.collection.name) || coll;
            op = this.op || op;
            args = this.getFilter ? this.getFilter() : this.pipeline ? this.pipeline() : undefined;
          } catch (e) {}
          const key = coll + ':' + op;
          pendingExec.set(key, (pendingExec.get(key) || 0) + 1);
          const settle = (err) => {
            const n = (pendingExec.get(key) || 1) - 1;
            if (n <= 0) pendingExec.delete(key); else pendingExec.set(key, n);
            tap.emit({ ch: 'db', coll, method: op, args: safe(args), ms: Date.now() - t0, src: 'exec', ...(err ? { error: String((err && err.message) || err) } : {}) });
          };
          let r;
          try { r = orig.apply(this, arguments); } catch (e) { settle(e); throw e; }
          if (r && typeof r.then === 'function') return r.then((v) => { settle(); return v; }, (e) => { settle(e); throw e; });
          settle();
          return r;
        };
        wrapped.__srvdt = true;
        proto.exec = wrapped;
        tap._restores.push(() => { proto.exec = orig; });
      };
      wrapExec(mongoose.Query && mongoose.Query.prototype, 'query');
      wrapExec(mongoose.Aggregate && mongoose.Aggregate.prototype, 'agg');
      return 'mongoose-attached';
    };

    // ---- sock: socket.io -----------------------------------------------------------
    tap.attachSocketIO = (io, opts) => {
      opts = opts || {};
      tap.io = io;
      const patchSocketProto = (proto) => {
        if (!proto || proto.__srvdtSock) return;
        proto.__srvdtSock = true;
        const onev = proto.onevent;
        if (typeof onev === 'function') {
          proto.onevent = function (packet) {
            try { const d = (packet && packet.data) || []; tap.emit({ ch: 'sock', dir: 'in', sid: this.id, nsp: this.nsp && this.nsp.name, event: String(d[0]), args: safe(d.slice(1)) }); } catch (e) {}
            return onev.apply(this, arguments);
          };
          tap._restores.push(() => { proto.onevent = onev; delete proto.__srvdtSock; });
        }
        const pk = proto.packet;
        if (typeof pk === 'function') {
          proto.packet = function (packet) {
            try { if (packet && packet.type === 2 && Array.isArray(packet.data)) tap.emit({ ch: 'sock', dir: 'out', sid: this.id, nsp: this.nsp && this.nsp.name, event: String(packet.data[0]), args: safe(packet.data.slice(1)) }); } catch (e) {}
            return pk.apply(this, arguments);
          };
          tap._restores.push(() => { proto.packet = pk; });
        }
      };
      if (opts.sockProto) patchSocketProto(opts.sockProto);
      const nspProto = opts.nspProto || (io.of ? Object.getPrototypeOf(io.of('/')) : io.sockets && Object.getPrototypeOf(io.sockets));
      if (nspProto && !nspProto.__srvdtNsp) {
        nspProto.__srvdtNsp = true;
        const nspEmit = nspProto.emit;
        nspProto.emit = function (ev) {
          try {
            if (ev === 'connection' || ev === 'connect') {
              const s = arguments[1];
              if (s) {
                patchSocketProto(Object.getPrototypeOf(s));
                tap.emit({ ch: 'sock', dir: 'open', sid: s.id, nsp: this.name });
                if (typeof s.once === 'function') s.once('disconnect', (reason) => { try { tap.emit({ ch: 'sock', dir: 'close', sid: s.id, nsp: this.name, reason: String(reason) }); } catch (e) {} });
              }
            }
          } catch (e) {}
          return nspEmit.apply(this, arguments);
        };
        tap._restores.push(() => { nspProto.emit = nspEmit; delete nspProto.__srvdtNsp; });
      }
      return 'socketio-attached';
    };

    // ---- wrap: runtime method tracer ------------------------------------------------
    tap.wrapMethod = (owner, name, label) => {
      const orig = owner[name];
      if (typeof orig !== 'function') throw new Error(name + ' is not a function');
      const id = ++tap.wseq;
      const lbl = label || name;
      owner[name] = function () {
        const t0 = Date.now();
        const args = safe(Array.prototype.slice.call(arguments));
        try {
          const r = orig.apply(this, arguments);
          if (r && typeof r.then === 'function') {
            return r.then(
              (v) => { tap.emit({ ch: 'wrap', id, label: lbl, event: 'return', args, ret: safe(v), ms: Date.now() - t0 }); return v; },
              (e) => { tap.emit({ ch: 'wrap', id, label: lbl, event: 'throw', args, error: String((e && e.message) || e), ms: Date.now() - t0 }); throw e; });
          }
          tap.emit({ ch: 'wrap', id, label: lbl, event: 'return', args, ret: safe(r), ms: Date.now() - t0 });
          return r;
        } catch (e) {
          tap.emit({ ch: 'wrap', id, label: lbl, event: 'throw', args, error: String((e && e.message) || e), ms: Date.now() - t0 });
          throw e;
        }
      };
      tap.wraps.set(id, { label: lbl, owner, name, orig });
      return id;
    };
    tap.unwrap = (id) => { const w = tap.wraps.get(id); if (!w) return false; w.owner[w.name] = w.orig; tap.wraps.delete(id); return true; };
    tap.wrapList = () => Array.from(tap.wraps, (e) => ({ id: e[0], label: e[1].label }));

    // ---- watch: poll an expression, emit on change -----------------------------------
    tap.addWatch = (id, expr, ms) => {
      tap.rmWatch(id);
      const fn = new Function('return (' + expr + ')');
      const entry = { expr, last: ' ' };
      const check = () => {
        let val, s;
        try { val = fn(); s = JSON.stringify(val); } catch (e) { val = { error: String(e && e.message) }; s = 'err:' + val.error; }
        if (s !== entry.last) { entry.last = s; tap.emit({ ch: 'watch', id, expr, value: safe(val) }); }
      };
      entry.timer = setInterval(check, ms || 2000);
      if (entry.timer.unref) entry.timer.unref();
      tap.watches.set(id, entry);
      check();
      return id;
    };
    tap.rmWatch = (id) => { const w = tap.watches.get(id); if (!w) return false; clearInterval(w.timer); tap.watches.delete(id); return true; };

    // ---- health ----------------------------------------------------------------------
    tap.healthSnapshot = () => {
      const mem = process.memoryUsage();
      const handles = {};
      try { for (const r of process.getActiveResourcesInfo()) handles[r] = (handles[r] || 0) + 1; } catch (e) {}
      const ns = (n) => +(n / 1e6).toFixed(2);
      return {
        pid: process.pid,
        uptimeSec: Math.round(process.uptime() * 10) / 10,
        mem: { rss: mem.rss, heapUsed: mem.heapUsed, heapTotal: mem.heapTotal, external: mem.external },
        eventLoop: eld ? { p50Ms: ns(eld.percentile(50)), p99Ms: ns(eld.percentile(99)), maxMs: ns(eld.max) } : { p50Ms: 0, p99Ms: 0, maxMs: 0 },
        handles,
        cpu: process.cpuUsage(),
      };
    };

    tap.status = () => ({ v: tap.v, push: !!BIND, taps: Object.keys(tap.taps), wraps: tap.wraps.size, watches: Array.from(tap.watches.keys()), q: tap.q.length, mongoose: !!tap.mongoose, io: !!tap.io });

    tap.teardown = () => {
      for (const n of Object.keys(tap.taps)) tap.disable(n);
      for (const id of Array.from(tap.wraps.keys())) tap.unwrap(id);
      for (const id of Array.from(tap.watches.keys())) tap.rmWatch(id);
      for (const r of tap._restores.splice(0)) { try { r(); } catch (e) {} }
      try { if (eld) eld.disable(); } catch (e) {}
      tap.installed = false;
      return 'removed';
    };

    g.__srvdt = tap;
    return 'installed@' + V + (BIND ? ' push=' + BIND : ' (buffered)');
  } catch (e) {
    return 'shim-error: ' + (e && e.message);
  }
}

/** Build the Runtime.evaluate expression that installs the shim in the server. */
export function makeServerShim({ bind = '', v = SHIM_VERSION } = {}) {
  return `(${installServerShim.toString()})({ v: ${v}, bind: ${JSON.stringify(bind)} })`;
}
