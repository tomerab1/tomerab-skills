---
name: server-devtools
description: Terminal "DevTools" for the running local Singit Node server (~/documents/server) via its V8 inspector. Attaches without a restart and drives it from the CLI — logs (incl. winston/morgan), live await-capable eval, HTTP in/out capture, MongoDB query tap + explain, server-side socket.io frames/rooms/emit, a real debugger, CPU/coverage/heap profiling, and runtime call tracing (wrap). DEV-ONLY, fail-closed. Use when debugging the server — "why is this endpoint failing/slow", "what queries did this request fire", "what's logging", "what's on the server socket", "trace calls to this method".
---

# server-devtools

The server-side sibling of [[rn-devtools]]: Chrome-DevTools leverage on the **local Node
server**, from the terminal, by attaching to Node's built-in V8 inspector. Zero
dependencies — pure Node 22 (`WebSocket`/`fetch`). It does not modify or share files with
rn-devtools and uses its own daemon + control port (`8098` vs rn-devtools' `8099`), so both
can run at once — you can watch a socket.io frame leave the server and arrive in the app.

Server: `io.singit.app`'s backend at `~/documents/server` (Express 4 + tsoa, socket.io,
mongoose/MongoDB, winston + morgan, tsx + nodemon under doppler; API on `:1234`).

## DEV-ONLY — the guard (read this first)

The connector classifies the attached process's environment **before injecting anything**
and **fails closed**. Signals, in precedence order: `DOPPLER_CONFIG`/`DOPPLER_ENVIRONMENT`
→ `NODE_ENV` → the mongoose connection host. Only a `dev*` config (or a local/dev mongo
host when no doppler/NODE_ENV is present) is allowed automatically. Anything else —
`staging`, `prd`/`production`, a prod cluster host, or an undeterminable env — enters a
`guarded` state where every command refuses. It also refuses if the attached process's cwd
isn't under the server repo, or if the pid isn't the one bound to `:1234`.

- To proceed against a non-dev env you must start with `--allow-env <env>`. **You (the
  agent) may pass that flag ONLY after the user explicitly approves it in the current
  conversation — never infer it, never reuse a past approval.**
- An approved non-dev session is **read-only**: `req replay` of non-GET/HEAD, `sock emit`,
  and mutating profiling are hard-blocked, and you must not run state-changing `eval`.
- **No DB writes from the skill, ever**: taps only observe; `db explain` runs read ops
  under `executionStats` and write/unknown ops under `queryPlanner` (which never applies
  them).

`status` always prints the resolved env and verdict.

## Prerequisites

- The dev server running (`npm start` in `~/documents/server`). No special flag needed —
  `start` opens the inspector with `SIGUSR1` if it isn't already open. (`npm run debug`
  also works and leaves `:9229` open from the start.)
- Verify it's up: `lsof -nP -iTCP:1234 -sTCP:LISTEN -t` returns a pid.

## Architecture

- `connector.mjs` — a detached daemon that **holds the server's single V8 CDP session**.
  Discovers the pid on `:1234` (`lsof`), opens the inspector (`SIGUSR1` → `:9229` if not
  already open), runs the env guard, enables `Runtime`/`Log`/`Debugger`/async stacks,
  injects the shim, and streams records to `.runtime/{console,net,db,sock,traces}.jsonl`.
  On a nodemon restart it re-discovers the new pid, re-attaches, and re-injects every tap.
  Control server + CDP mux on `127.0.0.1:8098`.
- `devtools.mjs` — the CLI; a thin reader/driver over the control channel.
- `lib/` — `envguard` (fail-closed classification), `shim` (the injected instrumentation),
  `filters` (shared record filtering), `server-cmds` (curl/explain/errors/routes/profile
  helpers), plus `util`/`sockfmt`/`sourcemap`/`wsserver` copied from rn-devtools.

## The shim (injected taps)

One versioned, self-contained payload (a serialized function, so it can't accidentally
close over connector scope), pushing records over a single `Runtime.addBinding` channel
(`__srvdt`). Taps live in a registry — each is an installer returning an uninstall fn, so
adding one is a single entry. Active taps: **console** (stdout/stderr tee — makes
winston/morgan visible alongside `console.*`, recursion-guarded), **http**
(`diagnostics_channel`: `http.server.*` in, `http.client.*` + `undici:*` out — covers
axios, fetch, AWS SDK), **db** (`mongoose.set('debug')` + Query/Aggregate `exec` wrap for
durations, async-context-deduped), **sock** (patches socket.io `Socket`/`BroadcastOperator`
prototypes). Plus **wrap** (per-method call tracer) and **watch** (emit-on-change).

## Commands (run from this skill dir)

```
# session
node devtools.mjs start [--bodies] [--allow-env <env>] [--port N]   # attach + guard + capture
node devtools.mjs status                                            # env/verdict, attach, counts, taps
node devtools.mjs stop [--keep-shim]                                # detach; restores the server unless --keep-shim

# logs
node devtools.mjs console [--grep RE] [--level error|warn] [--since 2m] [--tail N] [--watch]
node devtools.mjs errors                                            # deduped uncaught/unhandled/console.error/5xx, by signature

# HTTP traffic
node devtools.mjs net [--dir in|out] [--status '>=400'] [--host H] [--failed] [--grep RE] [--watch] [--body]
node devtools.mjs req replay <id> [--exec]                          # re-issue a captured inbound request as curl
node devtools.mjs routes [--grep RE]                                # live Express/tsoa route table (via queryObjects)

# MongoDB
node devtools.mjs db [--slow N] [--collection C] [--since 2m] [--tail N] [--watch]
node devtools.mjs db explain <id>                                   # .explain() a captured query: index vs COLLSCAN

# socket.io (server side)
node devtools.mjs resolve                                           # locate + stash the live io Server (needed for rooms/emit)
node devtools.mjs sock [--grep RE] [--watch] | sock on|off
node devtools.mjs sock rooms                                        # rooms + connected clients
node devtools.mjs sock emit <room|sid> <event> [json]              # (dev only)

# eval / inspect
node devtools.mjs eval "<js>"                                       # global scope; await WORKS
node devtools.mjs inspect "<expr>" [--depth N]                      # drill into a live object
node devtools.mjs instances "<Ctor>"                              # live instances (queryObjects)
node devtools.mjs watch "<expr>" [--interval 2s] | watch off <id> | watch list

# runtime call tracing
node devtools.mjs wrap "<owner.method>" | wrap off <id> | wrap list  # trace args/return/duration/errors
node devtools.mjs traces [--watch]                                   # wrap + watch output stream

# debugger
node devtools.mjs dbg exceptions none|uncaught|all
node devtools.mjs dbg                                                # status + frames (+ async stack)
node devtools.mjs dbg eval [--frame N] "<expr>"                     # module/local scope while paused
node devtools.mjs dbg next|step|out|resume
node devtools.mjs dbg break <file:line> [--cond] | dbg logpoint <file:line> "<expr>"
node devtools.mjs dbg break-route <METHOD> <path>                  # locate a route's handler
node devtools.mjs dbg breaks | dbg unbreak <id>

# profiling / memory
node devtools.mjs profile start | profile stop [out]
node devtools.mjs profile route <METHOD> <path> [--n 3]            # replay under the profiler → hot frames
node devtools.mjs coverage start | coverage stop [--file RE]       # V8 precise coverage
node devtools.mjs heap snapshot [out] | heap sample start|stop | heap diff <a> <b>
node devtools.mjs handles | health                                 # active handles · loop lag/mem

# raw CDP
node devtools.mjs cdp <Domain.method> [json] | probe
```

Add `--json` to any view command for raw records.

## Per-build support matrix (verified live on the current server; run `probe` to re-check)

Node 22 / tsx / Bridgeless-free V8 — everything the toolkit needs is supported:
- ✅ `Runtime.evaluate` with **top-level await** (wrapped in an async IIFE automatically)
- ✅ `Runtime.queryObjects` — powers `instances`, `routes`, and socket.io `resolve`
- ✅ `Debugger` incl. `setAsyncCallStackDepth` (paused frames show the async chain)
- ✅ `Profiler` (CPU) + `Profiler.startPreciseCoverage`
- ✅ `HeapProfiler` snapshots + sampling (no session-drop issue like RN's)
- ❌ **dynamic `import()` inside eval** → `ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING`. Use the
  resolved module handles instead: `globalThis.__srvdt.mods.{mongoose,sioServer,sioSocket,sioBroadcast}`.

## Hard-won constraints (important)

- **The app is ESM but its deps are CJS.** The shim resolves mongoose/socket.io from
  `require.cache` (not `import()`, which is blocked in eval — see matrix). Handles live on
  `globalThis.__srvdt.mods`. In your own `eval`, reach mongoose via
  `globalThis.__srvdt.mods.mongoose`, e.g.
  `eval "await globalThis.__srvdt.mods.mongoose.connection.db.stats()"`.
- **socket.io hides the Express app in a closure** (its request handler wraps the app), so
  the app isn't reachable by property. `routes` sidesteps this entirely with
  `queryObjects` on Express's class-based `Route` prototype; `sock rooms`/`emit` need
  `resolve` first, which finds the live `io` Server via `queryObjects` on socket.io's
  `Server` prototype and stashes it on `globalThis.__srvdt.io`.
- **`stop` restores the server** by tearing down the shim first (unpatches stdout, mongoose
  debug, socket.io prototypes, any wraps). Use `stop --keep-shim` only if you want capture
  to survive a connector restart. A nodemon restart also clears the shim; the connector
  re-injects on re-attach.
- **The V8 inspector is single-client.** The connector *is* that client; the CLI always
  routes through the control channel. `cdp` is a raw passthrough for anything not wrapped.
- **winston/morgan are captured only if they write to stdout** (their Console transport).
  The stdout tee gets those; a transport that ships straight to logtail without stdout
  won't appear — check `net`/`errors` instead.
- Single V8 VM: a breakpoint/pause halts the whole event loop for every request. Fine for
  the common case; just expect it to freeze the server while paused.

## Comparison to rn-devtools

Same shape, different target and taps. rn-devtools attaches to Metro's Hermes inspector and
taps client WebSockets + the React fiber tree; this attaches to Node's V8 inspector and taps
`diagnostics_channel` HTTP, mongoose, and server-side socket.io. Run both to see both ends of
a request or a socket frame.

## Future (deferred)

- Request ↔ query correlation (`req trace <id>` timeline).
- Worker process (`APP_MODE=worker`) as a second target.
- Winston structured-metadata tap (beyond the stdout tee).
- Crash post-mortem bundle; remote attach over an SSH tunnel.
