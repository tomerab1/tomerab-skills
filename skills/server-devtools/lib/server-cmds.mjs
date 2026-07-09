// Pure helpers behind the server-specific CLI commands (req replay, db explain,
// errors, routes, profile route). No I/O — the CLI wires them to the control channel.

/** Mongo methods that are safe to re-run under executionStats (they read, never write). */
const READ_METHODS = new Set(['find', 'findOne', 'aggregate', 'count', 'countDocuments', 'estimatedDocumentCount', 'distinct']);
/** Headers that must not be replayed (transport-level or connection-scoped). */
const HOP_BY_HOP_HEADERS = new Set(['host', 'connection', 'content-length', 'accept-encoding', 'transfer-encoding', 'keep-alive', 'upgrade']);
const REDACTED_VALUE = '(redacted)';
const MICROS_PER_MS = 1000;
const ERROR_LEVELS = new Set(['error', 'stderr']);
const HTTP_ERROR_FLOOR = 500;

/**
 * db explain policy (no-DB-writes rule): read operations may run under
 * 'executionStats'; write or unknown operations only ever 'queryPlanner',
 * which plans without applying.
 */
export function explainPlanFor(method) {
  return READ_METHODS.has(method) ? 'executionStats' : 'queryPlanner';
}

/** Build a curl invocation replaying a captured inbound request. */
export function buildCurl(rec, { port }) {
  const argv = ['curl', '-sS'];
  if (rec.method && rec.method !== 'GET') argv.push('-X', rec.method);
  const dropped = [];
  for (const [name, value] of Object.entries(rec.reqHeaders || {})) {
    if (HOP_BY_HOP_HEADERS.has(name.toLowerCase())) continue;
    if (value === REDACTED_VALUE) { dropped.push(name); continue; }
    argv.push('-H', `${name}: ${value}`);
  }
  if (rec.body) argv.push('--data', rec.body);
  argv.push(`http://localhost:${port}${rec.url}`);
  const line = argv.map(a => (/[\s"'{}]/.test(a) ? `'${a.replace(/'/g, `'\\''`)}'` : a)).join(' ');
  return { argv, line, dropped };
}

/**
 * Collapse an error text into a stable grouping signature: first line, with
 * standalone numbers normalized (variable ids/counts) but letter-adjacent ones
 * kept (error codes like E11000 stay meaningful).
 */
function errorSignature(text) {
  return String(text).split('\n')[0].replace(/(?<![A-Za-z0-9])\d+/g, '#').slice(0, 160);
}

/** Group console errors + HTTP 5xx into deduped signatures, most frequent first. */
export function groupErrors(consoleRows, netRows) {
  const groups = new Map();
  const add = (signature, t, sample) => {
    const g = groups.get(signature) || { signature, count: 0, first: t, last: t, sample };
    g.count++; g.first = Math.min(g.first, t); g.last = Math.max(g.last, t);
    groups.set(signature, g);
  };
  for (const r of consoleRows) {
    if (!ERROR_LEVELS.has(r.level)) continue;
    add(errorSignature(r.text), r.t, String(r.text).slice(0, 400));
  }
  for (const r of netRows) {
    if (r.tap !== 'http.in' || !(r.status >= HTTP_ERROR_FLOOR)) continue;
    add(`HTTP ${r.status} ${r.method} ${r.route || r.url}`, r.t, r.url);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count);
}

/**
 * Expression evaluated in the server: finds Express apps via the live http.Server
 * handles and walks their router stacks. Best-effort base-path extraction for
 * mounted routers (tsoa mounts one router; verified against the real server).
 */
export function routesExpr() {
  return `(function () { try {
    var handles = process._getActiveHandles ? process._getActiveHandles() : [];
    var routes = [];
    function basePath(re) {
      if (!re) return '';
      var m = String(re).match(/^\\/\\^((?:\\\\\\/|[^\\/])*)/);
      if (!m) return '';
      return m[1].replace(/\\\\\\//g, '/').replace(/\\(\\?:.*$/, '').replace(/\\$.*$/, '');
    }
    function walk(stack, base) {
      stack.forEach(function (layer) {
        if (layer.route && layer.route.path) {
          Object.keys(layer.route.methods).forEach(function (m) {
            if (layer.route.methods[m]) routes.push({ method: m.toUpperCase(), path: base + layer.route.path });
          });
        } else if (layer.handle && layer.handle.stack) {
          walk(layer.handle.stack, base + basePath(layer.regexp));
        }
      });
    }
    var seen = [];
    for (var i = 0; i < handles.length; i++) {
      var h = handles[i];
      if (!h || !h.constructor || h.constructor.name !== 'Server' || typeof h.listeners !== 'function') continue;
      var ls = h.listeners("request");
      for (var j = 0; j < ls.length; j++) {
        var app = ls[j];
        if (app && app._router && app._router.stack && seen.indexOf(app) === -1) { seen.push(app); walk(app._router.stack, ''); }
      }
    }
    return JSON.stringify(routes);
  } catch (e) { return JSON.stringify({ err: String((e && e.message) || e) }); } })()`;
}

/** Aggregate self-time per frame from a .cpuprofile, optionally filtered to repo files. */
export function topFramesFromProfile(profile, { repoDir, n = 15 } = {}) {
  const selfMicros = new Map();
  const samples = profile.samples || [], deltas = profile.timeDeltas || [];
  for (let i = 0; i < samples.length; i++) {
    selfMicros.set(samples[i], (selfMicros.get(samples[i]) || 0) + (deltas[i] || 0));
  }
  const frames = [];
  for (const node of profile.nodes || []) {
    const micros = selfMicros.get(node.id) || 0;
    if (!micros) continue;
    const { functionName, url, lineNumber } = node.callFrame || {};
    if (!url && !functionName) continue;
    if (repoDir && !(url || '').includes(repoDir)) continue;
    frames.push({
      fn: functionName || '(anonymous)',
      file: `${(url || '').replace(/^file:\/\//, '')}:${(lineNumber ?? -1) + 1}`,
      selfMs: Math.round(micros / MICROS_PER_MS),
    });
  }
  return frames.sort((a, b) => b.selfMs - a.selfMs).slice(0, n);
}
