// Fail-closed environment classification for the server-devtools guard.
// Pure function: signals in, verdict out. Signal precedence: doppler > NODE_ENV > mongo host.
// Anything not positively identified as dev — including "no signals at all" — is guarded.

const isDevName = (s) => /^dev/i.test(s || '');
// A mongo host counts as dev only if it is loopback or self-describes as dev.
const isDevMongoHost = (h) => /^(localhost|127\.|0\.0\.0\.0)/.test(h || '') || /(^|[.-])dev/i.test(h || '');

/**
 * @param {{dopplerConfig?:string, dopplerEnvironment?:string, nodeEnv?:string, mongoHost?:string}} sig
 * @returns {{env:string, verdict:'dev'|'guarded', reason:string}}
 */
export function classifyEnv(sig = {}) {
  const doppler = sig.dopplerConfig || sig.dopplerEnvironment;
  if (doppler) {
    return isDevName(doppler)
      ? { env: doppler, verdict: 'dev', reason: `doppler config "${doppler}" is a dev config` }
      : { env: doppler, verdict: 'guarded', reason: `doppler config "${doppler}" is not a dev config` };
  }
  if (sig.nodeEnv) {
    return isDevName(sig.nodeEnv)
      ? { env: sig.nodeEnv, verdict: 'dev', reason: `NODE_ENV "${sig.nodeEnv}" (no doppler vars present)` }
      : { env: sig.nodeEnv, verdict: 'guarded', reason: `NODE_ENV "${sig.nodeEnv}" is not dev (no doppler vars present)` };
  }
  if (sig.mongoHost) {
    return isDevMongoHost(sig.mongoHost)
      ? { env: 'dev(mongo-host)', verdict: 'dev', reason: `mongo host "${sig.mongoHost}" is local/dev (no doppler or NODE_ENV present)` }
      : { env: 'unknown', verdict: 'guarded', reason: `mongo host "${sig.mongoHost}" is not identifiably dev — failing closed` };
  }
  return { env: 'unknown', verdict: 'guarded', reason: 'environment undeterminable (no doppler, NODE_ENV, or mongo signals) — failing closed' };
}
