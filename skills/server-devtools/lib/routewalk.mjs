// Express router introspection. collectRoutes() is pure and self-contained so the
// connector can serialize it (.toString()) and run it in the target against the live
// app; the tests run it directly against a fake router. No imports at runtime.

/** Flatten an Express 4/5 app's router into { methods, path, handler } rows. */
export function collectRoutes(app) {
  const root = (app && app._router && app._router.stack) || (app && app.router && app.router.stack);
  if (!root) return [];
  const out = [];
  const mountPath = (layer) => {
    // derive a mounted router's path prefix from its regexp source
    try {
      if (!layer.regexp) return '';
      if (layer.regexp.fast_slash) return '';
      let s = layer.regexp.source;
      s = s.replace('^', '').replace('\\/?(?=\\/|$)', '').replace(/\$$/, '').replace(/\(\?=[^)]*\)/g, '').replace(/\\\//g, '/');
      s = s.replace(/\/$/, '');
      return s === '/' ? '' : s;
    } catch (e) { return ''; }
  };
  const walk = (stack, base) => {
    for (const layer of stack || []) {
      if (layer.route) {
        const methods = Object.keys(layer.route.methods || {}).filter((m) => m !== '_all').map((m) => m.toUpperCase()).join(',');
        const handler = (layer.route.stack || []).map((s) => (s.handle && (s.handle.name || 'anonymous')) || 'anonymous').join('>');
        out.push({ methods, path: base + layer.route.path, handler });
      } else if (layer.name === 'router' && layer.handle && layer.handle.stack) {
        walk(layer.handle.stack, base + mountPath(layer));
      }
    }
  };
  walk(root, '');
  return out;
}

/** Locate a route's real handler by METHOD + path (trailing-slash tolerant). */
export function findRouteHandlerLoc(app, method, reqPath) {
  const want = String(method).toUpperCase();
  const norm = (p) => (p.length > 1 ? p.replace(/\/$/, '') : p);
  const target = norm(reqPath);
  for (const r of collectRoutes(app)) {
    if (norm(r.path) !== target) continue;
    if (!r.methods.split(',').includes(want)) continue;
    const handlerName = r.handler.split('>').pop();
    return { method: want, path: r.path, handlerName };
  }
  return null;
}
