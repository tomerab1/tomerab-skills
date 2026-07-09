// Express fixture for routes / break-route tests. Imports express from a path given in
// EXPRESS_PATH (the dev server's node_modules) so we exercise the REAL router internals
// without vendoring express into the skill.
import http from 'node:http';
const express = (await import(process.env.EXPRESS_PATH)).default;

const app = express();
app.use(express.json());
app.get('/health', (req, res) => res.json({ ok: true }));

const api = express.Router();
api.get('/users', (req, res) => res.json([{ id: 1 }]));
api.post('/lessons', function createLesson(req, res) {
  const title = (req.body && req.body.title) || 'untitled';
  res.status(201).json({ title });
});
app.use('/api/v2', api);

const server = http.createServer(app);
server.listen(+process.env.FIX_PORT, '127.0.0.1', () => console.log('express fixture up on', process.env.FIX_PORT));
