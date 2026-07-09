// Scratch "server" for connector integration tests: listens on FIX_PORT like the real
// app listens on :1234, logs, exposes /out to trigger an outbound fetch.
import http from 'node:http';

const port = +process.env.FIX_PORT;
globalThis.__answer = 42;

const srv = http.createServer(async (req, res) => {
  if (req.url === '/hello') return res.end('world');
  if (req.url === '/out') {
    const r = await fetch(`http://127.0.0.1:${port}/hello`);
    return res.end('did-fetch:' + r.status);
  }
  res.statusCode = 404;
  res.end('nope');
});
srv.listen(port, '127.0.0.1', () => console.log('fixture up on', port));
setInterval(() => console.log('tick', Date.now()), 500);
