import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyEnv } from '../lib/envguard.mjs';

const dev = (sig) => assert.equal(classifyEnv(sig).verdict, 'dev', JSON.stringify(sig));
const guarded = (sig) => assert.equal(classifyEnv(sig).verdict, 'guarded', JSON.stringify(sig));

test('doppler dev configs are allowed', () => {
  dev({ dopplerConfig: 'development' });
  dev({ dopplerConfig: 'dev' });
  dev({ dopplerConfig: 'dev_tomer' });
  dev({ dopplerEnvironment: 'development' });
});

test('doppler non-dev configs are guarded', () => {
  guarded({ dopplerConfig: 'prd' });
  guarded({ dopplerConfig: 'production' });
  guarded({ dopplerConfig: 'staging' });
  guarded({ dopplerEnvironment: 'production' });
});

test('doppler wins over NODE_ENV and mongo host', () => {
  // prod doppler + dev-looking everything else → still guarded
  guarded({ dopplerConfig: 'prd', nodeEnv: 'development', mongoHost: 'localhost' });
  // dev doppler is decisive even with a scary NODE_ENV
  dev({ dopplerConfig: 'development', nodeEnv: 'production' });
});

test('NODE_ENV fallback when doppler absent', () => {
  dev({ nodeEnv: 'development' });
  dev({ nodeEnv: 'dev' });
  guarded({ nodeEnv: 'production' });
  guarded({ nodeEnv: 'staging' });
});

test('mongo host fallback when doppler and NODE_ENV absent', () => {
  dev({ mongoHost: 'localhost' });
  dev({ mongoHost: '127.0.0.1' });
  dev({ mongoHost: 'dev-cluster.abc12.mongodb.net' });
  guarded({ mongoHost: 'singit-prod.abc12.mongodb.net' });
  guarded({ mongoHost: 'cluster0.abc12.mongodb.net' }); // not obviously dev → fail closed
});

test('no signals at all → guarded (fail closed) with undeterminable reason', () => {
  const r = classifyEnv({});
  assert.equal(r.verdict, 'guarded');
  assert.match(r.reason, /undeterminable/i);
});

test('env name is reported for messaging', () => {
  assert.equal(classifyEnv({ dopplerConfig: 'prd' }).env, 'prd');
  assert.equal(classifyEnv({ dopplerConfig: 'development' }).env, 'development');
  assert.equal(classifyEnv({ nodeEnv: 'production' }).env, 'production');
  assert.equal(classifyEnv({}).env, 'unknown');
});

test('reason names the signal that decided', () => {
  assert.match(classifyEnv({ dopplerConfig: 'prd' }).reason, /doppler/i);
  assert.match(classifyEnv({ nodeEnv: 'production' }).reason, /node_env/i);
  assert.match(classifyEnv({ mongoHost: 'x.mongodb.net' }).reason, /mongo/i);
});
