// Env guard: DEV-only enforcement, fail-closed. Spec: docs/superpowers/specs/2026-07-09-server-devtools-design.md
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyEnv, gate, explainMode } from '../lib/guard.mjs';

// ---- classifyEnv: signal order + fail-closed ---------------------------------

test('doppler config development → allowed, source doppler', () => {
  const r = classifyEnv({ dopplerConfig: 'development', nodeEnv: 'production' }); // doppler wins over NODE_ENV
  assert.equal(r.allowed, true);
  assert.equal(r.env, 'development');
  assert.equal(r.source, 'doppler');
});

test('doppler personal dev branch config (dev_tomer) → allowed', () => {
  assert.equal(classifyEnv({ dopplerConfig: 'dev_tomer' }).allowed, true);
});

test('doppler prd → NOT allowed', () => {
  const r = classifyEnv({ dopplerConfig: 'prd' });
  assert.equal(r.allowed, false);
  assert.equal(r.env, 'prd');
});

test('doppler staging → NOT allowed', () => {
  assert.equal(classifyEnv({ dopplerConfig: 'stg' }).allowed, false);
  assert.equal(classifyEnv({ dopplerEnvironment: 'staging' }).allowed, false);
});

test('no doppler → NODE_ENV is the signal', () => {
  const dev = classifyEnv({ nodeEnv: 'development' });
  assert.equal(dev.allowed, true);
  assert.equal(dev.source, 'node_env');
  assert.equal(classifyEnv({ nodeEnv: 'production' }).allowed, false);
});

test('no doppler, no NODE_ENV → mongo host classification', () => {
  const local = classifyEnv({ mongoHost: '127.0.0.1' });
  assert.equal(local.allowed, true);
  assert.equal(local.source, 'mongo_host');
  assert.equal(classifyEnv({ mongoHost: 'localhost' }).allowed, true);
  assert.equal(classifyEnv({ mongoHost: 'singit-dev.abc123.mongodb.net' }).allowed, true);
  assert.equal(classifyEnv({ mongoHost: 'singit-prod-shard-00.mongodb.net' }).allowed, false);
});

test('no signals at all → fail closed (unknown, not allowed)', () => {
  const r = classifyEnv({});
  assert.equal(r.allowed, false);
  assert.equal(r.env, 'unknown');
  assert.ok(r.reason.length > 0); // must explain itself
});

test('ambiguous mongo host (no dev/prod marker) → fail closed', () => {
  assert.equal(classifyEnv({ mongoHost: 'cluster0.abc123.mongodb.net' }).allowed, false);
});

// ---- gate: guarded state + read-only non-dev sessions -------------------------

test('dev session: everything allowed, including mutating commands', () => {
  const s = { allowed: true, approved: false, env: 'development' };
  assert.equal(gate(s, { mutating: false }).ok, true);
  assert.equal(gate(s, { mutating: true }).ok, true);
});

test('non-dev, NOT approved → everything blocked with env in the message', () => {
  const s = { allowed: false, approved: false, env: 'prd' };
  const r = gate(s, { mutating: false });
  assert.equal(r.ok, false);
  assert.match(r.error, /prd/);
  assert.match(r.error, /--allow-env/); // tells the agent the escape hatch exists
});

test('non-dev, approved → reads ok, mutating hard-blocked (no override)', () => {
  const s = { allowed: false, approved: true, env: 'stg' };
  assert.equal(gate(s, { mutating: false }).ok, true);
  const r = gate(s, { mutating: true, what: 'sock emit' });
  assert.equal(r.ok, false);
  assert.match(r.error, /sock emit/);
});

// ---- explainMode: no-db-writes rule -------------------------------------------

test('read ops explain with executionStats', () => {
  for (const m of ['find', 'findOne', 'aggregate', 'countDocuments', 'distinct'])
    assert.equal(explainMode(m), 'executionStats', m);
});

test('write ops explain queryPlanner-only (never applied)', () => {
  for (const m of ['insertOne', 'insertMany', 'updateOne', 'updateMany', 'replaceOne',
    'deleteOne', 'deleteMany', 'findOneAndUpdate', 'findOneAndDelete', 'bulkWrite', 'save'])
    assert.equal(explainMode(m), 'queryPlanner', m);
});

test('unknown op → queryPlanner (fail safe)', () => {
  assert.equal(explainMode('someFutureOp'), 'queryPlanner');
});
