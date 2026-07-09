# server-devtools Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the `server-devtools` skill — terminal CDP DevTools for the local Singit Node server — per the approved spec at `docs/superpowers/specs/2026-07-09-server-devtools-design.md`.

**Architecture:** Fork of the rn-devtools connector/CLI/control-server design (read `~/.claude/skills/rn-devtools/{connector,devtools}.mjs` — 366/393 lines — before starting). A detached `connector.mjs` daemon holds the single V8-inspector CDP session (found via `:1234` pid → `SIGUSR1` → `:9229`), guarded by a fail-closed doppler env check, streaming JSONL; `devtools.mjs` is a thin CLI over the control channel at `127.0.0.1:8098`. Server-specific taps (HTTP in/out, mongoose, socket.io, wrap, watch) live in one injected shim pushed over `Runtime.addBinding`.

**Tech Stack:** Pure Node 22 (built-in `WebSocket`, `fetch`, `node:test`). Zero npm dependencies. Target server: `~/documents/server` (Express+tsoa, socket.io, mongoose, winston/morgan, tsx+nodemon+doppler).

## Global Constraints

- Zero npm dependencies; Node 22 built-ins only.
- **rn-devtools is never modified** — lib files are *copied* into this skill, never imported across skill dirs.
- Control port **8098** (rn-devtools keeps 8099). Binding name **`__srvdt`**.
- **Env guard fails closed**: no shim/tap/eval reaches the process before the environment is classified `dev`; non-dev requires `--allow-env <env>` (explicit user approval); mutating commands hard-blocked non-dev.
- **No DB writes from skill machinery in any env**; `db explain` uses queryPlanner-only for write ops.
- Agent-first output: one line per record, `--json` everywhere, relative timestamps in views / absolute in JSONL.
- Build in `~/.claude/skills/server-devtools/`; mirror to `~/Documents/tomerab-skills/skills/server-devtools/` only at ship time.
- TDD where logic is pure or fakeable in-process (env classification, filters, every shim tap, explain-mode selection); live dev-server verification for CDP-coupled behavior. "All green" = `node --test test/` passes AND the Task 6 live checklist passes.

---

### Task 1: Scaffold + pure-logic libs (envguard, filters)

**Files:**
- Create: `~/.claude/skills/server-devtools/lib/{util,sockfmt,sourcemap,wsserver}.mjs` (copies from `~/.claude/skills/rn-devtools/lib/`)
- Create: `~/.claude/skills/server-devtools/lib/envguard.mjs`
- Create: `~/.claude/skills/server-devtools/lib/filters.mjs`
- Test: `~/.claude/skills/server-devtools/test/{envguard,filters}.test.mjs`

**Interfaces:**
- Produces: `classifyEnv({dopplerConfig, dopplerEnvironment, nodeEnv, mongoHost}) → {env: string, verdict: 'dev'|'guarded', reason: string}`
- Produces: `applyFilters(rows, flags, opts) → rows` — shared by console/net/db/sock views; understands `since` (via util `sinceTs`), `grep` (field list in `opts.grepFields`), `level`, `status` (via util `statusMatch`), `host`, `dir`, `collection`, `slow` (ms floor on `durationMs`), `tail` (applied last).

- [ ] **Step 1: Scaffold + copy libs.** `mkdir -p ~/.claude/skills/server-devtools/{lib,test,.runtime}` then copy the four generic libs from rn-devtools (NOT `shim.mjs`/`fiberwalk.mjs` — those are RN-specific). Do not edit the copies.
- [ ] **Step 2: Write failing tests for `classifyEnv`.** Cases: `{dopplerConfig:'development'}` → dev; `{dopplerConfig:'dev_tomer'}` → dev; `{dopplerConfig:'prd'}` → guarded/reason names prd; `{dopplerEnvironment:'production'}` (no config) → guarded; no doppler + `{nodeEnv:'development'}` → dev; no doppler + `{nodeEnv:'production'}` → guarded; all-empty + `{mongoHost:'localhost'}` → dev; all-empty + Atlas prod-looking host → guarded; **all signals absent → guarded with reason 'undeterminable'** (fail closed). Signal precedence: doppler > nodeEnv > mongoHost.
- [ ] **Step 3: Run tests, verify FAIL** (`node --test test/` → module not found).
- [ ] **Step 4: Implement `envguard.mjs` minimally.** `dev*`-prefix match on doppler config/environment; `development`/`dev` for NODE_ENV; mongoHost dev-list = `/^(localhost|127\.|0\.0\.0\.0)/` or `/dev/i` in host; everything else (including unknown) → guarded. Return the reason string used in refusal messages.
- [ ] **Step 5: Write failing tests for `applyFilters`** (each flag alone + composed; `tail` last; `grep` case-insensitive across `opts.grepFields`).
- [ ] **Step 6: Implement `filters.mjs`; run `node --test test/` → all PASS.**
- [ ] **Step 7: Commit** in `~/Documents/tomerab-skills` (plan/spec repo) — note: skill source is committed at mirror time (Task 7); interim commits of the plan checkboxes are fine. Local skill dir is not a git repo; no commit there.

### Task 2: Server shim — every tap TDD'd in-process

**Files:**
- Create: `~/.claude/skills/server-devtools/lib/shim.mjs`
- Test: `~/.claude/skills/server-devtools/test/shim.test.mjs`

**Interfaces:**
- Produces: `makeShim(bind, opts) → string` (single injectable expression; versioned + self-upgrading exactly like the rn-devtools shim — read `~/.claude/skills/rn-devtools/lib/shim.mjs` for the pattern: `g.__srvdt` guard object, version const, teardown-before-upgrade, `emit` = binding-or-ringbuffer).
- Produces: string constants/builders, each an expression returning a status string or JSON: `DRAIN`, `TEARDOWN`, `TAP_STATUS`, `tapOn(name, cfg)`, `tapOff(name)`, `wrapExpr(targetExpr, id)`, `unwrapExpr(id)`, `watchExpr(id, expr, intervalMs)`, `unwatchExpr(id)`, `MODULE_HANDLES` (resolves mongoose/socket.io via dynamic `import()` with `queryObjects` fallback, caches on `g.__srvdt.mods`).
- Event record shapes (the connector writes these verbatim to JSONL): console tee `{t,tap:'stdout'|'stderr',text}`; http-in `{t,tap:'http.in',id,method,url,route,status,durMs,reqHeaders,resHeaders,body?}`; http-out `{t,tap:'http.out',id,method,url,host,status,durMs}`; db `{t,tap:'db',id,coll,method,args,durMs?}`; sock `{t,tap:'sock',dir,sid,event,data,rooms?}`; wrap `{t,tap:'wrap',id,target,phase:'call'|'return'|'throw',args?,ret?,durMs?,err?}`; watch `{t,tap:'watch',id,expr,value}`.
- Key testability property: **the shim runs in a Node runtime — the test process IS a valid host.** Each test `eval()`s the payload, provides fakes, captures via a fake global binding fn.

- [ ] **Step 1: Failing test — install/upgrade/teardown lifecycle** (install returns `installed@V`, re-install returns `already@V`, bumped version tears down and re-installs, TEARDOWN restores patched fns — assert `process.stdout.write` is restored by identity).
- [ ] **Step 2: Failing test — stdout tee**: after `tapOn('console')`, `process.stdout.write('x')` still writes through (capture with a spy on the original) AND emits `{tap:'stdout',text:'x'}` via the binding; **recursion-safe** (emitting must not re-enter the tee — binding fn in test writes to stdout itself; assert no infinite loop/duplicate).
- [ ] **Step 3: Failing test — HTTP in/out taps**: publish fake events on `diagnostics_channel` channels `http.server.request.start`/`http.server.response.finish` and `http.client.request.created`/`http.client.response.finish` (import `node:diagnostics_channel` in the test, `channel(name).publish({...})` with request/response shaped objects); assert emitted records match the shapes above. NOTE: exact channel names/payloads on Node 22.18 must be confirmed from `node:diagnostics_channel` docs during implementation — the test encodes whatever the real names are; if `http.client.*` is absent on this Node, tap `undici:request:*` + patch `http.request` as the documented fallback and record it.
- [ ] **Step 4: Failing test — db tap** with a fake mongoose (`{set(k,cb){...}}` capturing the debug callback, then invoking `cb('users','findOne',{_id:1})`); assert `{tap:'db',coll:'users',method:'findOne'}` emitted and that the tap **never calls anything but `set`** (no query execution — this is the no-DB-writes property at the unit level).
- [ ] **Step 5: Failing test — sock tap** with fake socket.io classes (`Server.prototype.emit`, `Socket.prototype.emit`/`onevent` per real socket.io v4 — check `~/documents/server/node_modules/socket.io/dist/{index,socket}.js` for actual method names first); assert both directions captured and originals restored on teardown.
- [ ] **Step 6: Failing test — wrap**: `wrapExpr('obj.m', 1)` on a live object in test scope logs call/return with duration and rethrows on throw (phase:'throw' + error message), `unwrapExpr(1)` restores by identity; wrapping an async method records resolve/reject correctly.
- [ ] **Step 7: Failing test — watch**: `watchExpr(1,'g.__x',50)` emits on value CHANGE only (set same value → no emit); `unwatchExpr(1)` clears its interval.
- [ ] **Step 8: Implement `shim.mjs` to green, one tap at a time.** Follow rn-devtools shim style: ES5-safe string, every handler wrapped in try/catch, ring buffer max 5000, all state under `g.__srvdt`.
- [ ] **Step 9: `node --test test/` → all PASS. Commit plan-checkbox progress.**

### Task 3: connector.mjs — attach, env guard, streams, control, mux

**Files:**
- Create: `~/.claude/skills/server-devtools/connector.mjs`
- Test: `~/.claude/skills/server-devtools/test/connector.integration.test.mjs` + `test/fixtures/scratch-server.mjs`

**Interfaces:**
- Consumes: `classifyEnv`, `makeShim`/tap builders, `attachWSServer`, util helpers.
- Produces (control routes, POST JSON → JSON): `/ping`, `/eval {expr,opts}`, `/cdp {method,params}`, `/tap {name,action:'on'|'off'|'status',cfg}`, `/dbg {action,...}` (port rn-devtools `connector.mjs:276-291` verbatim incl. logpoint flow, plus `setAsyncCallStackDepth:16` on connect), `/profile {action,file}`, `/coverage {action,fileRe}`, `/heap {action:'snapshot'|'sampleStart'|'sampleStop',file}`, `/wrap {action,target,id}`, `/watch {action,id,expr,intervalMs}`, `/pause`, `/resume`, `/guard` (returns `{env,verdict,reason,allowed}`).
- Produces (files): `.runtime/{console,net,sock,db}.jsonl`, `state.json` (adds `envVerdict`, `envName`, `allowEnv`, `taps:{}`, `wraps:[]`, `watches:[]` to the rn-devtools state shape), `connector.pid`, `connector.log`.
- Discovery: `TARGET_PORT` env (default 1234), `INSPECT_PORT` (default 9229). `discover()`: `lsof -nP -iTCP:${TARGET_PORT} -sTCP:LISTEN -t` → pid; GET `/json/list` on `:9229`; if not serving or serving a different pid's session, check `:9229` is free or owned by target pid (`lsof -iTCP:9229 -sTCP:LISTEN -t`), else surface the failure-mode error from the spec; `process.kill(pid,'SIGUSR1')`, poll `/json/list` up to 5s.
- **Guard sequencing (the one hard ordering rule):** on ws open, the ONLY permitted CDP calls before a `dev` verdict are `Runtime.enable` + ONE `Runtime.evaluate` of a read-only classification expression `({cwd:process.cwd(), dc:process.env.DOPPLER_CONFIG, de:process.env.DOPPLER_ENVIRONMENT, ne:process.env.NODE_ENV})` (+ a mongoose-host lookup ONLY if those are inconclusive). cwd must be under the server repo. Non-dev without `allowEnv===envName` → set `envVerdict:'guarded'`, DETACH (close ws), do not reconnect-loop into the guard repeatedly (park; `/resume` or restart with `--allow-env` re-checks). All routes except `/ping`/`/guard` refuse while guarded.
- Mutating-command policy lives here: `/tap sock.emit`, `/eval` are refused when `state.allowEnv` is set (non-dev session); connector exposes `state.readOnly=true` so the CLI can message it.

- [ ] **Step 1: Write `test/fixtures/scratch-server.mjs`** — plain-Node HTTP server on a test port that logs via `console.log` AND `process.stdout.write`, makes an outbound `fetch` on `/out`, sets env vars from argv so tests control `DOPPLER_CONFIG`. Spawned by tests with `--inspect=0` OR without (SIGUSR1 path).
- [ ] **Step 2: Failing integration tests** (drive the real connector as a child process, poll its control port): (a) attach via SIGUSR1 to a scratch server started WITHOUT `--inspect`, `DOPPLER_CONFIG=development` → `/guard` verdict dev, `/eval 1+1` → 2; (b) console capture: scratch logs → rows in `console.jsonl` from BOTH `consoleAPICalled` and the stdout tee, deduped (tee suppresses lines already seen via consoleAPICalled within 50ms — implement dedupe connector-side); (c) HTTP in tap: curl the scratch server → `net.jsonl` row with status+durMs; (d) **guard fail-closed**: scratch with `DOPPLER_CONFIG=prd` → `/eval` refused with reason, `net.jsonl` empty; (e) restart scratch (new pid, same port) → connector re-attaches and re-injects (assert new capture arrives).
- [ ] **Step 3: Implement `connector.mjs`** by porting rn-devtools connector section-by-section (state/io/CDP messaging/event router/control/mux/lifecycle) with the deltas above. Event router adds: `Runtime.bindingCalled` for `__srvdt` dispatches on `record.tap` to the right JSONL; drops `Network.*` cases (no CDP Network domain reliance); `Debugger.scriptParsed` keeps ALL scripts with sourceMapURLs (tsx: many files, not one bundle — breakpoint resolution searches per-script maps matched by URL suffix, extend `setBreak` accordingly).
- [ ] **Step 4: Run integration tests → PASS.** These are slow (~10s); keep them in the default `node --test test/` run regardless — green means green.
- [ ] **Step 5: Commit plan-checkbox progress.**

### Task 4: devtools.mjs CLI — all v1 commands

**Files:**
- Create: `~/.claude/skills/server-devtools/devtools.mjs`
- Test: `~/.claude/skills/server-devtools/test/cli.test.mjs` (pure pieces: routes-table parser, curl builder, explain-mode selection, errors grouping; command plumbing is covered by Task 3 integration + Task 6 live)

**Interfaces:**
- Consumes: control routes from Task 3, `applyFilters`, `formatFrame`/`sockFilter` (sockfmt), render helpers ported from rn-devtools `devtools.mjs:51-70`.
- Produces (beyond direct ports — exact behaviors):
  - `errors`: group console rows (`level==='error'` or tee lines matching `/error/i` with a stack) + net rows (`status>=500`) by first-stack-line signature → `count · first/last seen · signature` sorted by count.
  - `routes`: `/eval` an expression that walks `app._router.stack` (Express 4; find the app instance via `MODULE_HANDLES` → `mods.appModule` or `queryObjects` on `http.Server` → `.listeners('request')[0]`) emitting `{method,path,file?}`; CLI renders + `--grep`.
  - `req replay <id>`: read net.jsonl row `#id` → build curl argv (method, url on `localhost:1234`, headers minus hop-by-hop, body if captured); print the curl line; execute via `spawn`; non-GET/HEAD in read-only (non-dev) sessions → refuse.
  - `db explain <id>`: db.jsonl row → if method in `find|findOne|aggregate|count|countDocuments|distinct` run `/eval` of `mods.mongoose.connection.db.collection(coll).find(filter).explain('executionStats')` (or aggregate equivalent); ANY other method → queryPlanner-only via `connection.db.command({explain:{...},verbosity:'queryPlanner'})`; unit-test the mode-selection fn (`explainPlanFor(method) → 'executionStats'|'queryPlanner'`).
  - `sock rooms` / `sock emit <room|sid> <event> [json]`: `/eval` over `mods.io` (`io.sockets.adapter.rooms`, `io.to(target).emit(...)`); emit refused in read-only sessions.
  - `dbg break-route METHOD path`: routes lookup → handler file:line → existing `dbg break` path.
  - `wrap` / `watch`: thin over `/wrap` `/watch`.
  - `profile route METHOD path [--n 3]`: `/profile start` → n× replay via the `req replay` builder (GET/HEAD only unless dev + `--force`) → `/profile stop` → parse `.cpuprofile`, print top-15 self-time frames filtered to files under the server repo.
  - `coverage start|stop`: `Profiler.startPreciseCoverage {callCount:false,detailed:true}` / `takePreciseCoverage`+`stopPreciseCoverage`; render per-file executed-range % filtered by `--file`.
  - `heap sample start|stop`: `HeapProfiler.startSampling`/`stopSampling` → `.heapprofile`; `heap diff a b`: parse two snapshots' constructor aggregates (stream-parse `nodes` — snapshot JSON is huge; read via `JSON.parse` is acceptable at dev-server sizes, note memory) → top ±deltas.
  - `handles`: `/eval getActiveResourcesInfo()` grouped+counted; `health`: `/eval` of `{elu: performance.eventLoopUtilization(), mem: process.memoryUsage(), handles: process.getActiveResourcesInfo().length, uptime: process.uptime()}` + `monitorEventLoopDelay` sampled 500ms inside the shim.
  - Every view command honors `--json`.
- [ ] **Step 1: Failing unit tests** for `explainPlanFor`, curl builder (headers filtered, body quoting), errors grouping signature fn, routes-walk expression builder (assert generated JS string references `_router.stack` and returns array shape).
- [ ] **Step 2: Implement to green.**
- [ ] **Step 3: Wire all commands; smoke every command against the Task 3 scratch harness where it can run** (console/net/eval/inspect/handles/health/watch/wrap/dbg/profile/coverage/heap; routes/db/sock need the real server → Task 6).
- [ ] **Step 4: `node --test test/` all green. Commit plan-checkbox progress.**

### Task 6: Live verification against the real dev server

Run the spec's Verification plan section as a checklist; fix-forward anything red. Prereq: dev server running (`npm start` in `~/documents/server`; start it if down — it's the user's local dev env, that's in-scope).

- [ ] SIGUSR1 attach from plain `npm start`; guard resolves dev (record WHICH signal resolved it — doppler vars present or fallback).
- [ ] `console` shows winston/morgan lines (tee) + console.* lines, deduped.
- [ ] `net`: inbound (curl a real route) + outbound (trigger any axios/AWS call) captured; `req replay` of a GET reproduces.
- [ ] `db watch` sees real queries w/ durations; `db explain` of a captured find → index/COLLSCAN verdict; explain of a write op runs queryPlanner-only (verify no doc changed).
- [ ] `sock`: app or admin-ui socket connection visible both directions; `sock rooms` lists; `sock emit` to a test room delivers (verify via rn-devtools on the app side if convenient).
- [ ] `routes` lists tsoa routes; `dbg break-route` + curl pauses at handler; `dbg eval --frame 0` sees locals; async stack visible; resume.
- [ ] `wrap` a real service method → call/return records; unwrap restores.
- [ ] `profile route` on a real GET endpoint → plausible hot frames; `coverage` start/curl/stop shows the route's file executed; `heap snapshot`+`sample`+`diff` produce openable artifacts; `handles`/`health`/`errors`/`watch` sane.
- [ ] nodemon restart (touch a server file) → auto re-attach, taps re-injected, capture resumes.
- [ ] Guard fail-closed rehearsal per spec (scratch process, not the real server).
- [ ] `probe` output captured for SKILL.md support matrix.

### Task 7: Ship

- [ ] Write `SKILL.md`: frontmatter description (triggers: debugging the server, "why is this endpoint failing/slow", "what queries did this fire", "what's on the server socket"), architecture, prerequisites, full command reference, **env-guard rules verbatim** (agent MUST NOT pass `--allow-env` without explicit in-conversation user approval; non-dev sessions read-only; no DB writes), support matrix from probe, hard-won constraints discovered in Task 6.
- [ ] Mirror skill dir (minus `.runtime/`) to `~/Documents/tomerab-skills/skills/server-devtools/`; update repo README skill list.
- [ ] Commit + push (`git -C ~/Documents/tomerab-skills push`).
- [ ] Memory entry `server-devtools-skill.md` + MEMORY.md line, linking [[rn-devtools-skill]].
- [ ] All green confirmed (`node --test test/` + live checklist) → `CronDelete 13eb9700`, final report.
