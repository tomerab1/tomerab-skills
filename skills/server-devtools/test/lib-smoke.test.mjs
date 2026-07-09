// Smoke tests for the lib modules copied from rn-devtools — verifies the copies
// imported cleanly and their core pure functions behave (they are battle-tested
// in rn-devtools; this guards the copy, not the logic).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tfmt, pad, shortUrl, humanSize, sinceTs, statusMatch } from '../lib/util.mjs';
import { decodeFrame, formatFrame, colors, DIRSYM } from '../lib/sockfmt.mjs';
import { attachWSServer } from '../lib/wsserver.mjs';
import { loadSourceMap, resolveToGenerated } from '../lib/sourcemap.mjs';

test('util: pure helpers behave', () => {
  assert.equal(pad('ab', 4), 'ab  ');
  assert.equal(shortUrl('http://localhost:1234/api/v2/users/'), 'localhost:1234/api/v2/users');
  assert.equal(humanSize(512), '512B');
  assert.equal(statusMatch('>=400', 404), true);
  assert.equal(statusMatch('>=400', 200), false);
  assert.ok(sinceTs('5m') > Date.now() - 6 * 60 * 1000);
  assert.equal(typeof tfmt(Date.now()), 'string');
});

test('sockfmt: decodes socket.io frames', () => {
  const d = decodeFrame('42["chat message",{"x":1}]');
  assert.equal(d.proto, 'EVENT');
  assert.equal(d.name, 'chat message');
  assert.equal(typeof formatFrame({ t: Date.now(), dir: 'up', id: 1, data: '3' }, { C: colors(false) }), 'string');
  assert.equal(DIRSYM.up, '↑');
});

test('wsserver + sourcemap: exports present', () => {
  assert.equal(typeof attachWSServer, 'function');
  assert.equal(typeof loadSourceMap, 'function');
  assert.equal(typeof resolveToGenerated, 'function');
});
