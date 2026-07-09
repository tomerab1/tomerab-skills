# server-devtools — design

**Date:** 2026-07-09 · **Status:** approved-pending-review · **Author:** Tomer + Claude

Terminal CDP DevTools for the **local Singit Node server** (`~/documents/server`) — the
server-side sibling of `rn-devtools`. Attaches to Node's V8 inspector and drives it from
the CLI: logs, live eval, HTTP in/out capture, socket.io server frames, MongoDB query tap,
a full debugger, profiling, and runtime instrumentation.

## Goals

- Give the agent the same DevTools leverage on the server that `rn-devtools` gives on the app.
- **Agent-first:** every command is one-shot and non-interactive; output is compact,
  grep-able, and stable; raw JSONL is always available. No REPL, no TUI.
- Attach to the **already-running** dev server without a restart (`SIGUSR1`).
- Survive nodemon restarts transparently (re-attach + re-inject active taps).
- Run **simultaneously** with rn-devtools (separate daemon, separate control port) — e.g.
  watch a socket.io frame leave the server and arrive in the app.

## Non-goals

- **Does not replace, modify, or share files with rn-devtools.** Sibling skill; generic
  lib modules are *copied*, not imported across skill dirs. rn-devtools keeps `:8099`.
- No production/staging attach. Local dev server only (Betterstack covers prod). A local
  process running with a **non-dev doppler config** counts as prod — see Environment guard.
- **No DB writes, ever, from skill machinery** — all taps are passive observers; `db
  explain` never applies the operation it explains.
- No worker process (`worker.js`) support in v1 — only the pid bound to `:1234`.
- No LLM calls anywhere in the skill (pure Node, on-demand).
- No MCP server.

## Target environment

- Node **22.18+**, ESM (`"type": "module"`), run via `nodemon --exec tsx app.js` under
  doppler. API listens on `:1234`. `npm run debug` variant already passes `--inspect`.
- Express 4 + tsoa-generated routes, socket.io (+ mongo adapter), mongoose/MongoDB,
  winston (+ logtail transport) + morgan (both write to **stdout**, not `console.*`),
  axios + AWS SDK for outbound HTTP.

## Environment guard (DEV-only, verified via doppler)

The danger case is a **local pid running with a prod doppler config** — a localhost check
is not enough. On attach, *before injecting anything*, the connector classifies the
attached process's environment and **fails closed**:

1. **Signals, in order:** `process.env.DOPPLER_CONFIG` / `DOPPLER_ENVIRONMENT` (doppler's
   injected vars; the server's dev scope is project `server`, config `development`), then
   `NODE_ENV`, then `mongoose.connection.host` classified as dev/prod cluster (host only —
   never read or print the connection string/credentials).
2. **Allowed automatically:** config matching `dev*` (e.g. `development`, personal branch
   configs). The resolved env is always shown in `status`.
3. **Anything else — `staging`, `prd`/`production`, or undeterminable — enters `guarded`
   state:** no shim, no taps, every command refuses with the resolved env and why.
4. **Explicit user approval to proceed non-dev:** only `start --allow-env <resolved-env>`
   unlocks it, and SKILL.md instructs the agent it may pass that flag **only after the
   user explicitly approves in the current conversation** (never inferred, never cached).
5. **Non-dev approved sessions are read-only:** mutating commands are hard-blocked with no
   override — `req replay` for non-GET/HEAD, `sock emit`, and `db explain` beyond
   queryPlanner. SKILL.md additionally forbids state-mutating `eval`/`dbg eval` there.

**No-DB-writes rule (all environments):** the skill's own machinery never writes to the
DB. Taps observe (`mongoose.set('debug')` is a logger, not an interceptor); `db explain`
runs read ops with `queryPlanner`/`executionStats` and captured **write** ops in
`queryPlanner` mode only, which never applies them. The only paths that can cause writes
are user-driven (`req replay` of a mutating request, `sock emit`, `eval`) — allowed in
dev, hard-blocked in approved non-dev sessions.

## Architecture

Mirrors rn-devtools exactly, with target discovery and taps swapped:

- **`connector.mjs`** — detached daemon holding the single CDP session.
  - **Attach flow:** find pid listening on `:1234` (`lsof -iTCP:1234 -sTCP:LISTEN`) →
    if `http://127.0.0.1:9229/json/list` is not already serving that pid, send `SIGUSR1`
    → connect the target's `webSocketDebuggerUrl`. Before adopting a target, verify
    identity with `Runtime.evaluate("process.cwd()")` → must be the server repo.
  - **Control server** at `127.0.0.1:8098` (rn-devtools owns `:8099`). All CLI commands
    route through it; nothing ever opens a second upstream session (Node's inspector is
    single-client, same as fusebox).
  - **Mux proxy** at `ws://127.0.0.1:8098/inspector` (copied `lib/wsserver.mjs`) so
    `devtools share` can open Chrome DevTools on the same session while capture continues.
  - **Streams:** `.runtime/console.jsonl`, `net.jsonl` (in+out), `sock.jsonl`, `db.jsonl`,
    plus `state.json` (persisted tap intent, wrap registry, watch expressions).
  - **Nodemon lifecycle:** session drop is normal. Poll for the new pid on `:1234`,
    re-signal, re-attach, re-inject every tap recorded in `state.json`. Same loop that
    handles app reloads in rn-devtools, with pid-discovery instead of Metro discovery.
- **`devtools.mjs`** — the CLI; thin reader/driver over the control channel.
- **`lib/`** — copies of `util.mjs`, `wsserver.mjs`, `sockfmt.mjs`, `sourcemap.mjs`
  (tsx emits sourcemaps; TS line ↔ compiled position resolution reuses the VLQ reader),
  plus a new server-side **`shim.mjs`**.

## The shim (injected instrumentation)

One versioned, self-upgrading payload injected via `Runtime.evaluate`, pushing events
over a single `Runtime.addBinding` channel (`__srvdt`); polling fallback. Sub-taps toggle
independently and re-inject after restarts:

| Tap | Mechanism |
|---|---|
| stdout tee | patch `process.stdout/stderr.write` → console stream (tagged `stdout`/`stderr`); makes winston + morgan visible alongside `consoleAPICalled` |
| HTTP in | `diagnostics_channel` `http.server.request.start` / response finish — method, url, matched route, status, duration, headers; bodies opt-in (`--bodies`) |
| HTTP out | `diagnostics_channel` `http.client.*` + `undici:*` — covers axios, fetch, AWS SDK |
| db | `mongoose.set('debug', cb)` at runtime — collection, method, filter, duration |
| sock | patch socket.io `Server`/`Socket` prototypes (instance also reachable via `Runtime.queryObjects`) — emits, incoming events, connects/disconnects, per-sid |
| wrap | registry of monkey-patched methods logging args/return/duration/thrown; unwrap restores originals; after a hot reload, stale wraps are detected and reported |
| watch | interval evaluator; emits only when a watched expression's value changes |

**Module-handle strategy (ESM app):** primary — dynamic `import()` by absolute `file://`
URL from inspector eval (module registry dedupes → same instance). Fallback if this Node
build blocks dynamic import in `Runtime.evaluate` — locate instances via `queryObjects`.
Verified live during build; the working strategy is recorded in SKILL.md.

## Command surface (v1 — final)

```
# session
start [--bodies]            attach (SIGUSR1 if needed) + env guard + begin capture
start --allow-env <env>     proceed on a non-dev env — ONLY after explicit user approval
status | stop | pause | resume        (status always shows the resolved doppler env)
devtools share              Chrome DevTools sharing the session via the mux

# logs
console [--grep RE] [--level error|warn] [--since 2m] [--tail N] [--source stdout|console]
errors                      deduped: uncaught / unhandledRejection / console.error / 5xx,
                            grouped by stack signature with counts

# HTTP traffic
net [watch] [--dir in|out] [--grep RE] [--status '>=400'] [--host H] [--failed]
    [--since 2m] [--tail N] [--body]
req replay <id> [--edit]    re-issue a captured inbound request as curl
routes [--grep RE]          live Express/tsoa route table: method, path, handler location

# socket.io (server side)
sock on|off|status | sock watch | sock [filters]
sock rooms                  rooms + connected clients
sock emit <room|sid> <event> [json]

# MongoDB
db watch | db [--slow N] [--collection C] [--since 2m] [--tail N]
db explain <id>             .explain() a captured query: index vs COLLSCAN, docs examined

# eval / inspect
eval "<js>"                 global scope; await WORKS (V8 honors awaitPromise)
inspect "<expr>" [--depth N]
instances "<Ctor>"          Runtime.queryObjects (supported on V8)
watch "<expr>" [--interval 2s] | watch off <id>

# debugger
dbg exceptions none|uncaught|all | dbg | dbg eval [--frame N] "<expr>"
dbg next|step|out|resume | dbg break <file:line> [--cond] | dbg logpoint <file:line> "<expr>"
dbg break-route <METHOD> <path>      breakpoint on the route's handler (via routes table)
dbg breaks | dbg unbreak <id>        (async stacks on: setAsyncCallStackDepth)

# instrumentation
wrap "<expr.method>"        trace calls: args, return, duration, errors — no code edits
wrap off <id> | wrap list

# profiling / memory
profile start|stop [out]    CPU profile
profile route <METHOD> <path> [--n 3]   replay under profiler → hot frames for that route
coverage start|stop [--file RE]         V8 precise coverage: what executed
heap snapshot [out] | heap sample start|stop [out] | heap diff <a> <b>
handles                     active timers/sockets/handles (getActiveResourcesInfo)
health                      event-loop lag, heap/RSS, handle counts

# raw
cdp <Domain.method> [json] | probe
```

## Failure modes

- **`:9229` owned by a different node process** — detect before signaling; report which
  process owns it and how to free it. Never adopt a target whose `process.cwd()` isn't the
  server repo. (No flags can ride on SIGUSR1, so the port is not configurable post-hoc;
  fallback instruction: `npm run debug`.)
- **Multiple node processes** — only the pid bound to `:1234` is ever signaled; the worker
  and unrelated tools are never touched.
- **Nodemon restart mid-command** — CLI surfaces "reconnecting"; capture resumes with taps
  re-injected; `--since` recommended around repro windows.
- **Dynamic import blocked in eval** — `queryObjects` fallback (see shim section).
- **Hot reload invalidates wraps/breakpoints** — wrap registry re-applies where possible,
  reports stale entries; breakpoints re-resolve through sourcemaps on re-attach.
- **stdout tee recursion** — the tee must not emit through stdout paths it patched
  (binding-only emission), and must pass data through unmodified on any internal error.

## Output conventions (agent-first)

- Every record is one line; ids are short and stable within a session (`#r42`, `#q17`).
- Human view by default, `--json` for the raw record everywhere.
- Timestamps relative by default (`12s ago`), absolute in JSONL.
- Filters (`--grep --since --tail --status --host --collection --slow`) compose everywhere.

## Verification plan

Like rn-devtools: every command verified **live against the running dev server** during
the build; `probe` records this Node build's CDP support matrix into SKILL.md, plus the
skill-specific checks (dynamic-import-in-eval, diagnostics_channel names present, mongoose
debug hook fires, socket.io patch sees a real app connection, SIGUSR1 attach from a plain
`npm start`, nodemon-restart re-attach with taps restored).

Environment-guard checks get their own pass:
- Confirm which `DOPPLER_*` vars the attached process actually carries (a sandboxed
  `doppler run -- printenv` showed none — the guard's signal order must match reality).
- Fail-closed test: simulate an unknown env (scrub the signals in a scratch process) and
  confirm `guarded` state blocks every command with a clear message.
- Confirm `db explain` of a captured **write** op runs queryPlanner-only and applies nothing.

## Rollout

1. Build in `~/.claude/skills/server-devtools/` (live), verify against the dev server.
2. Mirror to `~/Documents/tomerab-skills/skills/server-devtools/`, update README, commit+push.
3. Memory entry (`server-devtools-skill`) linking [[rn-devtools-skill]].

## Future (explicitly deferred)

- Request ↔ query correlation (`req trace <id>` timeline) — `profile route` / `errors` /
  captured streams cover most of the value for now.
- Worker process (`APP_MODE=worker`) as a second target.
- Winston structured-metadata tap (beyond the stdout tee).
- Crash post-mortem bundle (`crash report`).
- Remote attach over SSH tunnel.
