// Scratch "server" for connector integration tests: listens on FIX_PORT like the real
// app listens on :1234, logs, exposes /out to trigger an outbound fetch.
import http from 'node:http';

const port = +process.env.FIX_PORT;
globalThis.__answer = 42;
globalThis.__counter = 0;
// a wrappable service + CPU-burning work so `wrap`/`profile` have stable targets
globalThis.__svc = {
  compute(a, b) { let s = 0; for (let i = 0; i < 3e5; i++) s += Math.sqrt(i * a * b); return Math.round(s); },
  async fetchThing(id) { await new Promise((r) => setTimeout(r, 15)); return { id, ok: true }; },
};

const srv = http.createServer(async (req, res) => {
  if (req.url === '/hello') return res.end('world');
  if (req.url === '/work') { const v = globalThis.__svc.compute(2, 3); return res.end('work:' + v); }
  if (req.url === '/out') {
    const r = await fetch(`http://127.0.0.1:${port}/hello`);
    return res.end('did-fetch:' + r.status);
  }
  res.statusCode = 404;
  res.end('nope');
});
srv.listen(port, '127.0.0.1', () => console.log('fixture up on', port));
setInterval(() => { globalThis.__counter++; console.log('tick', Date.now()); }, 500);
