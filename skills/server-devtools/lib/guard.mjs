// Environment guard: DEV-only enforcement, fail-closed. The connector classifies the
// attached process BEFORE injecting anything; non-dev needs explicit user approval
// (--allow-env) and is then read-only. Pure logic — the connector supplies the signals.

/**
 * Classify the attached process's environment from layered signals, in spec order:
 * doppler (DOPPLER_CONFIG / DOPPLER_ENVIRONMENT) → NODE_ENV → mongo connection host.
 * Fails closed: no signal, or an ambiguous one, is NOT allowed.
 */
export function classifyEnv({ dopplerConfig, dopplerEnvironment, nodeEnv, mongoHost } = {}) {
  const doppler = dopplerConfig || dopplerEnvironment;
  if (doppler) {
    const allowed = /^dev/i.test(doppler);
    return { env: doppler, source: 'doppler', allowed, reason: `doppler config "${doppler}"` };
  }
  if (nodeEnv) {
    const allowed = /^dev/i.test(nodeEnv);
    return { env: nodeEnv, source: 'node_env', allowed, reason: `NODE_ENV "${nodeEnv}" (no doppler vars present)` };
  }
  if (mongoHost) {
    const h = String(mongoHost);
    if (/prod|prd/i.test(h)) return { env: 'production', source: 'mongo_host', allowed: false, reason: `mongo host "${h}" looks like a prod cluster` };
    if (/^(localhost|127\.)/.test(h) || /dev/i.test(h)) return { env: 'development', source: 'mongo_host', allowed: true, reason: `mongo host "${h}" is local/dev` };
    return { env: 'unknown', source: 'mongo_host', allowed: false, reason: `mongo host "${h}" has no dev/prod marker — failing closed` };
  }
  return { env: 'unknown', source: 'none', allowed: false, reason: 'no doppler / NODE_ENV / mongo-host signal — failing closed' };
}

/**
 * Gate a command against the session's guard state.
 * state: { allowed, approved, env } — allowed from classifyEnv; approved = user passed
 * --allow-env after explicit approval. cmd: { mutating, what }.
 * Non-dev unapproved → everything refused. Non-dev approved → mutating hard-blocked.
 */
export function gate(state, cmd = {}) {
  if (state.allowed) return { ok: true };
  if (!state.approved) {
    return { ok: false, error: `guarded: environment "${state.env}" is not dev — refusing. If the user explicitly approves, restart with: start --allow-env ${state.env}` };
  }
  if (cmd.mutating) {
    return { ok: false, error: `blocked: ${cmd.what || 'this command'} can mutate state and the session is on "${state.env}" — hard-blocked in non-dev, no override` };
  }
  return { ok: true };
}

const READ_OPS = new Set(['find', 'findOne', 'aggregate', 'count', 'countDocuments', 'estimatedDocumentCount', 'distinct']);

/**
 * Explain mode for a captured mongoose op: reads get executionStats; writes (and
 * anything unrecognized) get queryPlanner, which NEVER applies the operation.
 */
export function explainMode(method) {
  return READ_OPS.has(method) ? 'executionStats' : 'queryPlanner';
}
