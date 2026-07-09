---
name: server-devtools
description: Terminal "DevTools" for the local Singit Node server (~/Documents/server) on the iOS/backend dev machine. Attaches to Node's V8 inspector via SIGUSR1 — no restart — and drives it from the CLI: logs (incl. winston/morgan), live await-able eval, HTTP in/out capture, MongoDB query tap + explain, socket.io server frames, a full debugger with break-route + async stacks, runtime method tracing (wrap), CPU/coverage/heap profiling, and health. DEV-only, fail-closed. Use when debugging the server — "what queries did this fire", "why is this endpoint 500ing", "what's on the socket", "pause in this handler", "what's slow".
---

# server-devtools

The server-side sibling of `rn-devtools`. Gives Claude the Chrome-DevTools experience for
the **local Singit Node server** from the terminal, by attaching to Node's built-in V8
inspector. Zero dependencies — pure Node 22 (`WebSocket`/`fetch`). Runs **alongside**
rn-devtools (own daemon, control port `:8098` vs rn-devtools' `:8099`), so you can watch a
socket.io frame leave the server and arrive in the app.

Server: `~/Documents/server` (Express 4 + tsoa, socket.io, mongoose/MongoDB, winston +
morgan, axios + AWS SDK), run as `nodemon --exec tsx app.js` under doppler, API on `:1234`.
It commonly runs from a **git worktree** under `~/Documents/server/.claude/worktrees/…` —
that's fine, the cwd guard matches any path under the repo root.

## Safety model — DEV only, fail-closed (read this first)

Before injecting anything, the connector classifies the attached process's environment and
**refuses unless it's dev**:
1. `DOPPLER_CONFIG` / `DOPPLER_ENVIRONMENT` (the dev server carries `development`), then
2. `NODE_ENV`, then
3. the mongoose connection **host** (dev cluster vs prod — host only, never the URI).

- `dev*` → allowed. Anything else, or undeterminable → **`guarded`**: no shim, no taps,
  every command refused. `status` always shows the resolved env.
- To proceed on a non-dev env you must pass `start --allow-env <env>`, and per this skill
  you may do that **only after the user explicitly approves it in the current
  conversation** — never infer it, never carry it over from a past turn.
- An approved non-dev session is **read-only**: `sock emit`, non-GET `req replay`, and
  state-mutating `eval`/`dbg eval` are hard-blocked. Don't work around that.
- **No DB writes from the tool, ever:** taps only observe; `db explain` runs writes in
  `queryPlanner` mode (never applied) and reads in `executionStats`.

`stop` removes all injected instrumentation from the server (restores stdout, unpatches
sockets/mongoose, clears watches/wraps). Use `stop --keep-taps` to leave it in place.

## Prerequisites
- The dev server running on `:1234` (`npm start`). No need for `npm run debug` — the
  connector opens the inspector itself via `SIGUSR1`.
- Verify: `lsof -ti tcp:1234 -sTCP:LISTEN`.

## Commands (run from this skill dir)
```
# session
node devtools.mjs start [--bodies] [--allow-env ENV] [--app-port N] [--control-port N]
node devtools.mjs status | stop [--keep-taps] | pause | resume | devtools

# logs
node devtools.mjs console [--grep RE] [--level error|warn] [--source stdout|console] [--since 2m] [--tail N] [--watch]
node devtools.mjs errors [--since 2m]                        # deduped uncaught/unhandled/5xx/console.error

# HTTP traffic
node devtools.mjs net [watch] [--dir in|out] [--status '>=400'] [--host H] [--failed] [--grep RE] [--body] [--tail N]
node devtools.mjs req replay <id> [--exec]                   # a captured inbound request → curl (id like r12)
node devtools.mjs routes [--grep RE]                         # live express/tsoa route table

# socket.io (server side)
node devtools.mjs sock on|off | sock [--tail N] | sock watch | sock rooms | sock emit <room|sid|-> <event> [json]

# MongoDB
node devtools.mjs db on|off | db [--slow N] [--collection C] [--tail N] | db watch | db explain <id>   # id like q4

# eval / inspect (await works)
node devtools.mjs eval "<js>" | inspect "<expr>" [--depth N] | instances "<Ctor-expr>"

# live instrumentation
node devtools.mjs wrap "<owner-expr>.<method>" | wrap list | wrap off <id>
node devtools.mjs watch "<expr>" [--interval ms] [--id name] | watch off <id>
node devtools.mjs events [--watch]                           # wrap + watch output stream

# debugger (V8 — full support)
node devtools.mjs dbg exceptions none|uncaught|all | dbg | dbg eval [--frame N] "<expr>"
node devtools.mjs dbg next|step|out|resume | dbg break <file:line> [--cond] | dbg logpoint <file:line> "<expr>"
node devtools.mjs dbg break-route <METHOD> <path> | dbg breaks | dbg unbreak <id>

# perf / memory
node devtools.mjs profile start|stop [out] | profile route <METHOD> <path> [--n 3]
node devtools.mjs coverage start|stop [--file RE]
node devtools.mjs heap snapshot [out] | heap sample start|stop | heap diff <a> <b>
node devtools.mjs handles | health

# raw
node devtools.mjs cdp <Domain.method> [json] | probe | clear
```

`--json` on any list command prints the raw records.

## Architecture
- `connector.mjs` — detached daemon holding the app's **single** V8 inspector session.
  Discovers the pid on `:1234` (`lsof`), `SIGUSR1` to open `:9229`, verifies identity
  (`process.cwd()` under the repo, pid match) and the env guard, then enables
  Runtime/Log/Debugger/Network and streams frames to `.runtime/*.jsonl`. Control server +
  CDP mux on `127.0.0.1:8098`. On a nodemon restart it re-discovers the new pid,
  re-attaches, and **re-injects all active taps** (persisted in `.runtime/state.json`).
- `devtools.mjs` — the CLI; a thin reader/driver over the control channel.
- `lib/` — `shim` (the injected instrumentation), `guard` (env classification), `fmt` +
  `reqtools` + `routewalk` + `sockfmt` + `util` (pure helpers), `wsserver` (mux),
  `sourcemap`.

## The shim (injected instrumentation)
One versioned, self-upgrading payload, pushing frames over a `Runtime.addBinding` channel
(polling fallback). Taps toggle independently and re-inject after restarts:
- **tee** — patches `process.stdout/stderr.write`, so **winston + morgan** (which bypass
  `console.*`) show up in `console` alongside `consoleAPICalled`. Skips console.* writes so
  nothing is double-counted.
- **httpIn / httpOut** — `diagnostics_channel`: `http.server.*` inbound; `http.client.*` +
  `undici:*` outbound (axios, global fetch, AWS SDK). Inbound also stashes `req.app` so
  `routes` can reach the live Express app.
- **db** — `mongoose.set('debug')` for full coverage + a timed `Query`/`Aggregate.exec`
  wrap (the debug-only duplicate is suppressed). Restores the previous debug setting on
  teardown.
- **sock** — patches the socket.io `Namespace`/`Socket` prototypes → open/in/out/close per
  sid.
- **wrap / watch** — method call tracer + change-polled expression watcher.
- **health** — event-loop lag (monitorEventLoopDelay), memory, active handles.

`tee`, `httpIn`, `httpOut` are **on by default** on first `start` (the core DevTools view).
`db` and `sock` are opt-in (`db on` / `sock on`).

## Per-build support matrix (verified live on the dev server — run `probe` to re-check)
Node 22.18 / tsx:
- ✅ Runtime eval + **addBinding** (real-time push), getHeapUsage, getProperties
- ✅ **await in eval** — top-level `await` works (replMode), and `(async()=>…)()` IIFEs
  unwrap (plain awaitPromise; the connector picks the right mode automatically)
- ✅ **Runtime.queryObjects** (`instances`) — supported (unlike RN/Hermes)
- ✅ **Debugger** — pause-on-exception, breakpoints, logpoints, evaluateOnCallFrame,
  stepping, **async stack traces**, and **break-route** (resolves the handler's source via
  `[[FunctionLocation]]`)
- ✅ **Profiler** (CPU + precise coverage), **HeapProfiler** (snapshot + sampling)
- ✅ **Network** domain enables (experimental) — but the shim's diagnostics_channel taps
  are the reliable capture, so they're what `net` uses
- ❌ **dynamic `import()` in eval** — *"A dynamic import callback was not specified"*. This
  is why module handles (mongoose, socket.io) are obtained via **`createRequire`**, not
  `import()`. `createRequire(cwd+'/package.json')('mongoose')` returns the app's SAME
  singleton (verified: `connection.readyState===1`).

## Hard-won constraints (important)
- **`eval` scope is global.** `require` isn't a global in this ESM app — reach modules with
  `process.getBuiltinModule('node:module').createRequire(process.cwd()+'/package.json')('<pkg>')`.
  That's also how `wrap` targets a service method:
  `wrap "(process.getBuiltinModule('node:module').createRequire(process.cwd()+'/package.json')('./services/foo.js')).Foo.prototype.bar"`.
  For module/local scope on a specific call, `dbg break-route` (or `dbg break`) then
  `dbg eval --frame N`.
- **`routes` needs one request to have flowed** since attach — the httpIn tap stashes
  `req.app` from a live request (the http.Server's request listener is an anonymous wrapper
  closure, so it can't be reached statically). On a live dev server there's traffic; if
  `routes` says "no Express app found", hit any endpoint once and retry.
- **Editing the shim requires bumping `SHIM_VERSION`** — the self-upgrade is version-gated,
  so an unchanged version re-injects as `already@N` and your edit silently won't take
  effect. (Discovered the hard way during the build.)
- **Record ids (`#r12`, `#q4`) are per-session** — streams truncate on a fresh `start`.
- **Single-client inspector** — the connector holds the one session; `pause` frees it for
  chrome://inspect, `resume` reclaims. A breakpoint halts the event loop for the whole
  server (physics, not a bug) — fine for local dev, obviously don't leave one paused.
- **db explain never writes** — writes get `queryPlanner` only; reads get `executionStats`.

## How it works
`connector.mjs` finds the server pid, SIGUSR1s it, attaches to the V8 inspector, and
appends events to `.runtime/*.jsonl`. Stateful CDP work (paused frames, sourcemap-resolved
breakpoints, heap-chunk assembly, module-handle acquisition) is coordinated connector-side
and exposed to the CLI via the control server. State + tap intent live in
`.runtime/state.json` and survive nodemon restarts.
