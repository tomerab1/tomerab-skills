// Minimal stand-in for the real dev server, used by the connector integration tests.
// Plain Node http server: logs via console.log AND raw stdout, serves /out which makes
// an outbound fetch (exercises the undici tap), env comes from the spawning test.
import http from 'node:http';

const PORT = +(process.env.PORT || 43210);

const server = http.createServer(async (req, res) => {
  console.log(`scratch: ${req.method} ${req.url}`);
  if (req.url === '/raw') process.stdout.write('raw-stdout-line\n');
  if (req.url === '/out') {
    await fetch(`http://127.0.0.1:${PORT}/pong`).then(r => r.text()).catch(() => {});
  }
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end('ok');
});

server.listen(PORT, '127.0.0.1', () => {
  process.stdout.write(`scratch-listening ${PORT} pid=${process.pid}\n`);
});
