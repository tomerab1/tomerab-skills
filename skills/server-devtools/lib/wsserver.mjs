// Minimal RFC6455 WebSocket *server* — Node ships only a WS client, and this skill
// is zero-dep, so we implement the server side ourselves. Enough for the CDP
// multiplexer: text frames, continuation, ping/pong, close. node:crypto only.
import crypto from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** Attach a WS server to an http.Server. `onConnection(conn, req)` per upgrade on `path`. */
export function attachWSServer(httpServer, path, onConnection) {
  httpServer.on('upgrade', (req, socket) => {
    const url = (req.url || '').split('?')[0];
    if (path && url !== path) { socket.destroy(); return; }
    const key = req.headers['sec-websocket-key'];
    if (!key) { socket.destroy(); return; }
    const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    onConnection(makeConn(socket), req);
  });
}

function makeConn(socket) {
  const listeners = { message: [], close: [] };
  let buf = Buffer.alloc(0);
  let frag = null;        // accumulated continuation payload
  let fragOp = 0;
  let closed = false;

  socket.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    let f;
    while ((f = decodeFrame(buf))) {
      buf = f.rest;
      if (f.opcode === 0x8) { close(); return; }                 // close
      if (f.opcode === 0x9) { socket.write(encodeFrame(f.payload, 0xA)); continue; } // ping→pong
      if (f.opcode === 0xA) continue;                            // pong
      if (f.opcode === 0x0) { if (frag) frag = Buffer.concat([frag, f.payload]); } // continuation
      else { frag = f.payload; fragOp = f.opcode; }
      if (f.fin) { const payload = frag; frag = null; if (fragOp === 0x1 || fragOp === 0x2) listeners.message.forEach((cb) => cb(payload.toString('utf8'))); }
    }
  });
  socket.on('close', close);
  socket.on('error', close);

  function close() { if (closed) return; closed = true; listeners.close.forEach((cb) => cb()); try { socket.end(); } catch {} }

  return {
    on: (ev, cb) => { if (listeners[ev]) listeners[ev].push(cb); },
    send: (str) => { if (!closed) try { socket.write(encodeFrame(Buffer.from(str, 'utf8'), 0x1)); } catch {} },
    close,
    get closed() { return closed; },
  };
}

/** Decode one frame from the front of buf, or null if incomplete. Server side: frames are masked. */
function decodeFrame(buf) {
  if (buf.length < 2) return null;
  const b0 = buf[0], b1 = buf[1];
  const fin = !!(b0 & 0x80), opcode = b0 & 0x0f;
  const masked = !!(b1 & 0x80);
  let len = b1 & 0x7f, off = 2;
  if (len === 126) { if (buf.length < 4) return null; len = buf.readUInt16BE(2); off = 4; }
  else if (len === 127) { if (buf.length < 10) return null; len = Number(buf.readBigUInt64BE(2)); off = 10; }
  let mask;
  if (masked) { if (buf.length < off + 4) return null; mask = buf.subarray(off, off + 4); off += 4; }
  if (buf.length < off + len) return null;
  let payload = Buffer.from(buf.subarray(off, off + len));
  if (masked) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
  return { fin, opcode, payload, rest: buf.subarray(off + len) };
}

/** Encode a server→client frame (unmasked). */
function encodeFrame(payload, opcode = 0x1) {
  const len = payload.length;
  let header;
  if (len < 126) { header = Buffer.from([0x80 | opcode, len]); }
  else if (len < 65536) { header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(len, 2); }
  else { header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([header, payload]);
}
