---
name: rn-devtools
description: Terminal "DevTools" for a running React Native / Hermes app on the iOS Simulator. Attaches to Metro's CDP inspector and drives it from the CLI — Console + Network + WebSocket/socket.io capture, live eval, an object inspector, a real Debugger (pause-on-exception, breakpoints, logpoints, module-scope eval, stepping), CPU profiling, and a raw CDP passthrough. Use when debugging the native app — "why is this request failing", "what's logging", "what's the error", "inspect this object", "pause when it throws", "what's on the socket".
---

# rn-devtools

Gives Claude the Chrome-DevTools experience for a **React Native app on Hermes**, from the
terminal, by attaching to Metro's built-in CDP inspector proxy. Zero dependencies — pure
Node 22 (`WebSocket`/`fetch`). No proxy, no cert, no Flipper.

App at work: `io.singit.app` (Expo / expo-router, Hermes, Bridgeless/fusebox).

## Architecture
- `connector.mjs` — a detached daemon that **holds the app's single CDP session**, streams
  Console/Network/Socket events to JSONL files, and coordinates the stateful CDP work
  (Debugger, profiles, socket tap) behind a local control server (`127.0.0.1:8099`).
- `devtools.mjs` — the CLI. Every command talks to the connector's control channel, so it
  never opens a competing session.
- `lib/` — `util` (shared helpers), `sockfmt` (socket decode/format), `shim` (the injected
  WebSocket tap), `sourcemap` (VLQ reader for breakpoint resolution).

## Prerequisites
- Metro running (`http://localhost:8081`) and the app open on the iOS Simulator.
  Verify: `curl -s http://localhost:8081/json/list | jq '.[].title'`.
- A booted simulator with the app foregrounded (a debuggable target).

## Commands (run from this skill dir)
```
# session
node devtools.mjs start [--bodies] [--sockets] [--metro URL]   # attach + begin capturing
node devtools.mjs status                                       # connection, counts, paused?, session-conflict note
node devtools.mjs stop
node devtools.mjs pause | resume                               # detach to free the session for RN DevTools, then reclaim

# console / network
node devtools.mjs console [--grep RE] [--level error|warn] [--since 2m] [--tail N]
node devtools.mjs net [--grep RE] [--status '>=400'] [--host H] [--failed] [--since 2m] [--tail N] [--body]

# sockets (WebSocket / socket.io)
node devtools.mjs sock on|off|status
node devtools.mjs sock watch [--compact] [--raw]               # live, decoded, pretty
node devtools.mjs sock [--pretty] [--raw] [--grep RE] [--dir up|down] [--since 2m] [--tail N]

# eval / inspect
node devtools.mjs eval "<js>"                                  # run JS in GLOBAL scope
node devtools.mjs inspect "<expr>" [--depth N]                 # drill into a live object (getProperties)
node devtools.mjs instances "<Ctor>"                          # find live instances (queryObjects; see support matrix)

# debugger
node devtools.mjs dbg exceptions none|uncaught|all            # pause-on-exception
node devtools.mjs dbg                                         # status: paused? call frames?
node devtools.mjs dbg eval [--frame N] "<expr>"              # eval in a paused frame's MODULE/LOCAL scope
node devtools.mjs dbg next | step | out | resume            # step over / into / out / continue
node devtools.mjs dbg break <file:line> [--cond "<js>"]     # breakpoint (source-line, sourcemap-resolved)
node devtools.mjs dbg logpoint <file:line> "<expr>"        # log <expr> each hit, then auto-resume (no code edit)
node devtools.mjs dbg breaks | dbg unbreak <id>

# profiling
node devtools.mjs profile start                              # then reproduce…
node devtools.mjs profile stop [out.cpuprofile]             # → speedscope / Chrome Performance
node devtools.mjs heap --force [out.heapsnapshot]           # (see support matrix — can drop the session)

# raw CDP
node devtools.mjs cdp <Domain.method> [json-params]         # send any CDP command, print the result
node devtools.mjs probe                                     # report which CDP domains THIS build supports
```

## Per-build support matrix (run `probe` to re-check)
CDP support varies by RN version / New-Architecture state. On the current `io.singit.app`
(RN Bridgeless / Hermes) build, `probe` reports:
- ✅ Runtime eval + **addBinding** (real-time socket push), getHeapUsage, getProperties
- ✅ **Debugger** — pause-on-exception, breakpoints, logpoints, evaluateOnCallFrame, stepping
- ✅ **Profiler** — CPU profiles (via `start`/`stop`; `Profiler.enable` is a no-op, handled)
- ❌ **Runtime.queryObjects** — `instances` degrades gracefully with a clear message
- ⚠️ **HeapProfiler.takeHeapSnapshot** — streams but **drops the CDP session** here, so `heap`
  is gated behind `--force`; the connector auto-reconnects afterward
- ❌ **Page** domain — no programmatic reload (the socket tap adopts pre-existing sockets, so a
  reload isn't needed for capture)

## Hard-won constraints (important)
- **Single debugger client.** The RN/fusebox inspector serves ONE session, and this connector
  holds it — so React Native DevTools / Chrome `chrome://inspect` will say "already open" and
  can't attach. To use them: `node devtools.mjs pause` (detaches, keeps buffers + capture
  intent), do your DevTools thing, then `node devtools.mjs resume`. `status` shows the note.
- **`eval` runs in GLOBAL scope.** `require('react-native')` and module-scoped vars are not
  reachable. To read module/local scope, hit a breakpoint or pause-on-exception and use
  `dbg eval --frame N` (that's `Debugger.evaluateOnCallFrame`, which sees the frame's scope).
- **`eval` does not await promises** (Hermes ignores CDP `awaitPromise`). Stash the result:
  `eval "somePromise.then(v=>globalThis.__x=v)"` then read `eval "globalThis.__x"`.
- **Console history is replayed** by Metro on attach. Use `--since` to focus the repro window.
- **Capture intent persists** across connector restarts (sockets on/off, pause-on-exception),
  stored in `.runtime/state.json`; the tap re-injects on every app reload.

## Socket traffic (WebSocket / socket.io)
`sock on` injects a versioned, self-upgrading shim; frames arrive **real-time** via a Runtime
binding (falls back to polling if unsupported). Pre-existing sockets (opened before the tap)
are **adopted on their next send** — id + url + incoming listeners attached — so socket.io
connections made at app launch show both directions within ~20s, no reload needed.
- `sock watch` decodes engine.io/socket.io (`3`→`PONG`, `42["evt",{…}]`→`EVENT "evt" […]`),
  pretty-prints JSON (small payloads stay inline), colorizes, and follows live.
- Directions: `↑` out · `↓` in · `○` open · `⊙` adopted · `✕` close · `!` error, each with `#id`.
- **Metro's HMR `/hot` dev socket is hidden by default** (it's dev-server plumbing, not app
  traffic) — pass `--all` to include it. So a plain `sock watch` shows only the app's sockets.

## How it works
`connector.mjs` finds the Hermes/Bridgeless target, opens its `webSocketDebuggerUrl`, enables
`Runtime`/`Log`/`Network`/`Debugger`, and appends events to `.runtime/*.jsonl`. Stateful CDP
work is coordinated connector-side (paused-frame tracking, heap-chunk assembly, sourcemap
resolution for breakpoints) and exposed to the CLI via the control server. `devtools.mjs` is a
thin reader/driver over that channel. State lives in `.runtime/state.json`.

## Comparison to `metro-mcp`
`metro-mcp` (a.k.a. "the Hermes MCP") is a broader MCP with redux/component/storage/profiler
tools. It's HTTP-only (no WebSocket frames) and has no Debugger domain — so this skill's
**socket.io frame tap** and **breakpoints/pause-on-exception** remain complementary to it.
```

## Future options (not built)
- Source-mapped display of paused call frames (currently shows bundle coords + function names).
- Android (`adb logcat` + CDP via the same Metro inspector).
```
