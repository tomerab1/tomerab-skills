#!/usr/bin/env node
// server-devtools CLI: launches/queries the connector and drives the dev server's CDP
// session over the connector's local control channel (never a competing 2nd session).
// Agent-first: one-shot commands, one line per record, --json for raw. Zero deps.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { tfmt, pad, humanSize, sinceTs, sleep } from './lib/util.mjs';
import { colors } from './lib/sockfmt.mjs';
import { filterConsole, filterNet, filterDb, fmtConsoleLine, fmtNetLine, fmtDbLine, fmtSockLine, fmtEventLine } from './lib/fmt.mjs';
import { explainMode } from './lib/guard.mjs';
import { errorsSummary, curlFromRecord } from './lib/reqtools.mjs';

const DIR = import.meta.dirname;
const RUNTIME = process.env.SRVDT_DIR || path.join(DIR, '.runtime');
fs.mkdirSync(RUNTIME, { recursive: true });
const P = (f) => path.join(RUNTIME, f);
const C = colors(process.stdout.isTTY && !process.env.NO_COLOR);

// ---- arg parsing ------------------------------------------------------------
const argv = process.argv.slice(2);
const cmd = argv[0];
const flags = {}; const pos = [];
for (let i = 1; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--')) { const k = a.slice(2); const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; flags[k] = v; }
  else pos.push(a);
}

// ---- process + file helpers ---------------------------------------------------
const readPid = () => { try { return +fs.readFileSync(P('connector.pid'), 'utf8'); } catch { return 0; } };
const isAlive = (pid = readPid()) => { try { process.kill(pid, 0); return !!pid; } catch { return false; } };
const readState = () => { try { return JSON.parse(fs.readFileSync(P('state.json'), 'utf8')); } catch { return null; } };
const readLines = (f) => { try { return fs.readFileSync(P(f), 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };
const outJson = (rows) => rows.forEach((r) => console.log(JSON.stringify(r)));

async function control(endpoint, body) {
  const st = readState();
  if (!isAlive() || !st?.controlPort) throw new Error('connector not running — `node devtools.mjs start`');
  const resp = await fetch(`http://127.0.0.1:${st.controlPort}${endpoint}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
  return resp.json();
}
const evalValue = async (expr) => {
  const j = await control('/eval', { expr });
  if (j.error) throw new Error(j.error);
  if (j.result?.exceptionDetails) throw new Error(j.result.exceptionDetails.exception?.description || j.result.exceptionDetails.text);
  return j.result?.result?.value;
};

/** Follow a JSONL stream live, printing matching records through fmt. */
async function followFile(file, matches, format) {
  console.log(`${C.dim}watching ${P(file)} … (ctrl-C to stop)${C.reset}`);
  let offset = 0; try { offset = fs.statSync(P(file)).size; } catch {}
  let buf = '';
  setInterval(() => {
    let size; try { size = fs.statSync(P(file)).size; } catch { return; }
    if (size < offset) { offset = 0; buf = ''; }
    if (size <= offset) return;
    const fd = fs.openSync(P(file), 'r'); const b = Buffer.alloc(size - offset);
    fs.readSync(fd, b, 0, b.length, offset); fs.closeSync(fd); offset = size; buf += b.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      let r; try { r = JSON.parse(line); } catch { continue; }
      if (matches(r)) console.log(format(r));
    }
  }, 300);
  await new Promise(() => {});
}

function renderRemote(v) {
  if (!v) return 'undefined';
  if (v.type === 'undefined') return 'undefined';
  if (v.subtype === 'null') return 'null';
  if (v.type === 'function') return C.dim + 'ƒ ' + (v.description || '').split('\n')[0].slice(0, 60) + C.reset;
  if (v.type !== 'object') return v.value !== undefined ? (typeof v.value === 'string' ? v.value : JSON.stringify(v.value)) : v.description ?? v.type;
  return v.description || v.className || 'Object';
}
async function printProps(objectId, indent, depth) {
  const r = await control('/cdp', { method: 'Runtime.getProperties', params: { objectId, ownProperties: true, generatePreview: true } });
  if (r.error) { console.log(indent + C.dim + '<' + r.error + '>' + C.reset); return; }
  const props = (r.result.result || []).filter((p) => p.enumerable !== false && p.value);
  for (const p of props.slice(0, 200)) {
    const v = p.value;
    console.log(`${indent}${C.tag}${p.name}${C.reset}: ${renderRemote(v)}`);
    if (v.objectId && depth > 1 && v.type === 'object' && v.subtype !== 'null') await printProps(v.objectId, indent + '  ', depth - 1);
    if (v.objectId) control('/cdp', { method: 'Runtime.releaseObject', params: { objectId: v.objectId } }).catch(() => {});
  }
  if (props.length > 200) console.log(indent + C.dim + `… (${props.length - 200} more)` + C.reset);
}
const printEvalResult = (r) => {
  if (r.exceptionDetails) return console.log('Error:', r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  const v = r.result?.value;
  console.log(v !== undefined ? (typeof v === 'object' ? JSON.stringify(v, null, 2) : String(v)) : r.result?.description ?? 'undefined');
};

// ---- commands -----------------------------------------------------------------
const commands = {
  async start() {
    if (isAlive()) { console.log(`connector already running (pid ${readPid()})`); return; }
    const env = { ...process.env };
    if (flags.bodies) env.CAPTURE_BODIES = '1';
    if (flags['app-port']) env.SRVDT_APP_PORT = flags['app-port'];
    if (flags['inspect-port']) env.SRVDT_INSPECT_PORT = flags['inspect-port'];
    if (flags['control-port']) env.SRVDT_CONTROL_PORT = flags['control-port'];
    if (flags['allow-env']) env.SRVDT_ALLOW_ENV = flags['allow-env']; // ONLY with explicit user approval
    const out = fs.openSync(P('connector.log'), 'a');
    const child = spawn(process.execPath, [path.join(DIR, 'connector.mjs')], { detached: true, stdio: ['ignore', out, out], env });
    fs.writeFileSync(P('connector.pid'), String(child.pid));
    child.unref();
    console.log(`started connector (pid ${child.pid})${flags.bodies ? ' +bodies' : ''}${flags['allow-env'] ? ` ALLOW-ENV=${flags['allow-env']}` : ''}`);
    console.log('give it ~2s, then: node devtools.mjs status');
  },
  async stop() {
    const pid = readPid();
    if (isAlive(pid)) { process.kill(pid, 'SIGTERM'); console.log(`stopped connector (pid ${pid})`); }
    else console.log('connector not running');
  },
  async status() {
    const st = readState(); const alive = isAlive();
    console.log(`connector:  ${alive ? 'running (pid ' + readPid() + ')' : 'NOT running'}`);
    if (!st) return;
    if (st.handoff) console.log(`${C.tag}mode:       DETACHED (pause) — run \`resume\` to re-attach${C.reset}`);
    console.log(`attached:   ${st.connected ? `yes → server pid ${st.appPid} (:${st.appPort})` : 'no'}${st.error ? `  ${C.error}${st.error}${C.reset}` : ''}`);
    if (st.guard) {
      const g = st.guard;
      const tag = g.allowed ? '' : g.approved ? ` ${C.open}NON-DEV (approved, read-only)${C.reset}` : ` ${C.error}GUARDED — commands refused${C.reset}`;
      console.log(`env:        ${g.env} (via ${g.source})${tag}`);
      if (!g.allowed && !g.approved) console.log(`${C.dim}            ${g.reason}\n            non-dev needs explicit user approval: start --allow-env ${g.env}${C.reset}`);
    }
    const c = st.counts || {};
    console.log(`captured:   ${c.console || 0} console · ${c.net || 0} net · ${c.sock || 0} sock · ${c.db || 0} db · ${c.events || 0} wrap/watch${st.capturingBodies ? ' (bodies on)' : ''}`);
    console.log(`taps:       ${Object.keys(st.taps || {}).join(' ') || '(none)'}${st.dbAttached ? ' db' : ''}${st.sockAttached ? ' sock' : ''}  ·  push: ${st.socketPush ? 'real-time' : 'polled'}`);
    console.log(`debugger:   pause-on-exception=${st.exceptionsMode}${st.paused ? `  ·  ${C.tag}PAUSED (${st.paused.reason})${C.reset}` : ''}`);
    if (st.devtoolsClients) console.log(`mux:        ${st.devtoolsClients} graphical DevTools client(s) sharing this session`);
    console.log(`last event: ${st.lastEventTs ? tfmt(st.lastEventTs) + ' (' + Math.round((Date.now() - st.lastEventTs) / 1000) + 's ago)' : 'none yet'}`);
  },
  async pause() { const j = await control('/pause', {}).catch((e) => ({ error: e.message })); console.log(j.error || 'detached — inspector session free (e.g. for chrome://inspect). reclaim: node devtools.mjs resume'); },
  async resume() { const j = await control('/resume', {}).catch((e) => ({ error: e.message })); console.log(j.error || 're-attaching… then: node devtools.mjs status'); },
  async devtools() {
    const st = readState();
    const port = st?.controlPort || 8098;
    console.log('Chrome DevTools can SHARE this session via the connector mux (capture keeps running):');
    console.log(`  1. open chrome://inspect → "Open dedicated DevTools for Node" won't see us; instead paste this in the address bar:`);
    console.log(`  ${C.tag}devtools://devtools/bundled/inspector.html?ws=127.0.0.1:${port}/inspector${C.reset}`);
    console.log(`${C.dim}(one JS VM: a breakpoint pauses it for both the tab and this CLI)${C.reset}`);
  },

  async console() {
    const rows = filterConsole(readLines('console.jsonl'), { tail: 50, ...flags });
    if (flags.json) return outJson(rows);
    if (flags.watch) return followFile('console.jsonl', (r) => filterConsole([r], { ...flags, tail: 0 }).length, (r) => fmtConsoleLine(r, C));
    if (!rows.length) return console.log('(no matching console events)');
    rows.forEach((r) => console.log(fmtConsoleLine(r, C)));
  },
  async net() {
    if (pos[0] === 'watch' || flags.watch) return followFile('net.jsonl', (r) => filterNet([r], { ...flags, tail: 0 }).length, (r) => fmtNetLine(r, C));
    const rows = filterNet(readLines('net.jsonl'), { tail: 50, ...flags });
    if (flags.json) return outJson(rows);
    if (!rows.length) return console.log('(no matching requests — are taps on? check `status`)');
    for (const r of rows) {
      console.log(fmtNetLine(r, C));
      if (flags.body && (r.reqBody !== undefined || r.resBody !== undefined)) console.log(C.dim + '    req: ' + JSON.stringify(r.reqBody) + (r.resBody !== undefined ? '\n    res: ' + JSON.stringify(r.resBody) : '') + C.reset);
    }
  },
  async db() {
    const sub = pos[0];
    if (sub === 'on') { const j = await control('/db', { action: 'on' }); return console.log(j.error ? 'Error: ' + j.error : `db tap: ON (${j.result}) — every mongoose query streams to db.jsonl`); }
    if (sub === 'off') { const j = await control('/db', { action: 'off' }); return console.log(j.error ? 'Error: ' + j.error : 'db tap intent cleared'); }
    if (sub === 'watch') return followFile('db.jsonl', (r) => filterDb([r], { ...flags, tail: 0 }).length, (r) => fmtDbLine(r, C));
    if (sub === 'explain') {
      const rec = readLines('db.jsonl').find((r) => r.id === pos[1]);
      if (!rec) return console.log(`no captured query ${pos[1]} — see ids in \`db\``);
      const mode = explainMode(rec.method);
      const st = readState();
      if (st?.guard && !st.guard.allowed) return console.log('explain is limited on non-dev sessions; refusing executionStats');
      const expr = `(async()=>{const m=globalThis.__srvdt&&globalThis.__srvdt.mongoose;if(!m)return {error:'db tap not attached (db on)'};
        const c=m.connection.db.collection(${JSON.stringify(rec.coll)});
        const q=${JSON.stringify(rec.args ?? {})};
        try{
          if(${JSON.stringify(rec.method)}==='aggregate')return await c.aggregate(Array.isArray(q)?q:[q]).explain(${JSON.stringify(mode)});
          const filter=Array.isArray(q)?q[0]:q;
          return await c.find(filter||{}).explain(${JSON.stringify(mode)});
        }catch(e){return {error:String(e&&e.message||e)}}})()`;
      try {
        const v = await evalValue(expr);
        if (v?.error) return console.log('Error:', v.error);
        const win = v.queryPlanner?.winningPlan || v.stages?.[0]?.$cursor?.queryPlanner?.winningPlan;
        const stats = v.executionStats;
        console.log(`${C.tag}${rec.coll}.${rec.method}${C.reset} ${JSON.stringify(rec.args)?.slice(0, 200)}`);
        console.log(`plan:     ${JSON.stringify(win)?.slice(0, 600)}`);
        if (stats) console.log(`stats:    ${stats.totalDocsExamined} docs examined · ${stats.totalKeysExamined} keys · ${stats.nReturned} returned · ${stats.executionTimeMillis}ms${stats.totalDocsExamined > 10 * (stats.nReturned || 1) ? `  ${C.error}← check indexes${C.reset}` : ''}`);
        if (flags.json) console.log(JSON.stringify(v, null, 2));
      } catch (e) { console.log('Error:', e.message); }
      return;
    }
    const rows = filterDb(readLines('db.jsonl'), { tail: 50, ...flags });
    if (flags.json) return outJson(rows);
    if (!rows.length) return console.log('(no captured queries — `db on` first?)');
    rows.forEach((r) => console.log(fmtDbLine(r, C)));
  },
  async sock() {
    const sub = pos[0];
    if (sub === 'on') { const j = await control('/sock', { action: 'on' }); return console.log(j.error ? 'Error: ' + j.error : `socket.io tap: ON (${j.result})`); }
    if (sub === 'off') { const j = await control('/sock', { action: 'off' }); return console.log(j.error ? 'Error: ' + j.error : 'socket.io tap intent cleared'); }
    if (sub === 'rooms') {
      const j = await control('/sock', { action: 'rooms' });
      if (j.error) return console.log('Error: ' + j.error);
      if (j.result?.error) return console.log('Error: ' + j.result.error);
      for (const [nsp, info] of Object.entries(j.result || {})) {
        console.log(`${C.tag}${nsp}${C.reset}  ${info.clients} client(s)`);
        for (const [room, sids] of Object.entries(info.rooms || {})) console.log(`  ${pad(room, 30)} ${sids.length} member(s)${sids.length <= 5 ? C.dim + '  ' + sids.join(' ') + C.reset : ''}`);
      }
      return;
    }
    if (sub === 'emit') {
      const [, to, event] = pos;
      let args = [];
      const raw = pos.slice(3).join(' ');
      if (raw) { try { args = [JSON.parse(raw)]; } catch { args = [raw]; } }
      if (!event) return console.log('usage: sock emit <room|sid|-> <event> [json]   (- = broadcast to all)');
      const j = await control('/sock', { action: 'emit', to: to === '-' ? '' : to, event, args });
      return console.log(j.error ? 'Error: ' + j.error : `emitted ${JSON.stringify(event)} → ${to === '-' ? 'ALL' : to}`);
    }
    if (sub === 'watch') return followFile('sock.jsonl', () => true, (r) => fmtSockLine(r, C));
    const rows = readLines('sock.jsonl').slice(-(+(flags.tail || 50)));
    if (flags.json) return outJson(rows);
    if (!rows.length) return console.log('(no socket frames — `sock on` first?)');
    rows.forEach((r) => console.log(fmtSockLine(r, C)));
  },

  async eval() {
    const expr = flags.expr && flags.expr !== true ? flags.expr : pos.join(' ');
    if (!expr) return console.log('usage: eval "<js>"   (global scope; await works)');
    const j = await control('/eval', { expr });
    if (j.error) return console.log('Error:', j.error);
    printEvalResult(j.result || {});
  },
  async inspect() {
    const expr = pos.join(' ') || (flags.expr !== true && flags.expr);
    if (!expr) return console.log('usage: inspect "<expr>" [--depth N]');
    const depth = +(flags.depth || 1);
    const ev = await control('/cdp', { method: 'Runtime.evaluate', params: { expression: `(${expr})`, returnByValue: false, generatePreview: true, awaitPromise: true, replMode: true } });
    if (ev.error) return console.log('Error:', ev.error);
    if (ev.result.exceptionDetails) return console.log('Error:', ev.result.exceptionDetails.exception?.description || ev.result.exceptionDetails.text);
    const ro = ev.result.result;
    console.log(`${expr} = ${renderRemote(ro)}`);
    if (ro.objectId) { await printProps(ro.objectId, '  ', depth); control('/cdp', { method: 'Runtime.releaseObject', params: { objectId: ro.objectId } }).catch(() => {}); }
  },
  async instances() {
    const ctor = pos.join(' ') || (flags.of !== true && flags.of);
    if (!ctor) return console.log('usage: instances "<Constructor-expr>"   (finds live instances via queryObjects)');
    const proto = await control('/cdp', { method: 'Runtime.evaluate', params: { expression: `(${ctor}).prototype`, returnByValue: false, awaitPromise: true, replMode: true } });
    if (proto.error || !proto.result?.result?.objectId) return console.log('Error: could not get prototype of', ctor, proto.error || JSON.stringify(proto.result?.exceptionDetails?.exception?.description || ''));
    const q = await control('/cdp', { method: 'Runtime.queryObjects', params: { prototypeObjectId: proto.result.result.objectId } });
    control('/cdp', { method: 'Runtime.releaseObject', params: { objectId: proto.result.result.objectId } }).catch(() => {});
    if (q.error) return console.log('Runtime.queryObjects failed:', q.error);
    const arrId = q.result?.objects?.objectId;
    if (!arrId) return console.log('(no result)');
    const props = await control('/cdp', { method: 'Runtime.getProperties', params: { objectId: arrId, ownProperties: true, generatePreview: true } });
    const items = (props.result?.result || []).filter((p) => /^\d+$/.test(p.name));
    console.log(`${items.length} live instance(s) of ${ctor}:`);
    items.slice(0, 50).forEach((p, i) => console.log(`  ${pad('#' + i, 4)} ${renderRemote(p.value)}`));
    control('/cdp', { method: 'Runtime.releaseObject', params: { objectId: arrId } }).catch(() => {});
  },

  async tap() {
    const [name, action] = pos;
    if (!name || !action) return console.log('usage: tap tee|httpIn|httpOut on|off');
    const j = await control('/tap', { name, action, bodies: !!flags.bodies });
    console.log(j.error ? 'Error: ' + j.error : `${name}: ${j.result}`);
  },
  async wrap() {
    const sub = pos[0];
    if (sub === 'off') { const j = await control('/wrap', { action: 'off', id: pos[1] }); return console.log(j.error ? 'Error: ' + j.error : `unwrapped ${j.removed}`); }
    if (sub === 'list') { const j = await control('/wrap', { action: 'list' }); return (j.wraps || []).length ? j.wraps.forEach((w) => console.log(`#${w.liveId}  ${w.expr}`)) : console.log('(no wraps)'); }
    const expr = pos.join(' ');
    if (!expr) return console.log('usage: wrap "<owner-expr>.<method>"  ·  wrap list  ·  wrap off <id>\n  e.g. wrap "(await import(\'file://\'+process.cwd()+\'/services/user.js\')).UserService.prototype.getUser"');
    const j = await control('/wrap', { action: 'add', expr, label: flags.label !== true ? flags.label : undefined });
    console.log(j.error ? 'Error: ' + j.error : `wrap #${j.id} on ${expr} — calls stream to \`events\` (watch: node devtools.mjs events --watch)`);
  },
  async watch() {
    const sub = pos[0];
    if (sub === 'off' || sub === 'rm') { const j = await control('/watch', { action: 'rm', id: pos[1] }); return console.log(j.error ? 'Error: ' + j.error : `watch ${pos[1]} removed`); }
    const expr = pos.join(' ');
    if (!expr) return console.log('usage: watch "<expr>" [--interval ms] [--id name]  ·  watch off <id>');
    const j = await control('/watch', { action: 'add', expr, id: flags.id !== true ? flags.id : undefined, interval: flags.interval !== true ? +flags.interval : undefined });
    console.log(j.error ? 'Error: ' + j.error : `watch ${j.id} on ${expr} — changes stream to \`events\``);
  },
  async events() {
    if (flags.watch) return followFile('events.jsonl', () => true, (r) => fmtEventLine(r, C));
    const rows = readLines('events.jsonl').slice(-(+(flags.tail || 50)));
    if (flags.json) return outJson(rows);
    if (!rows.length) return console.log('(no wrap/watch events yet)');
    rows.forEach((r) => console.log(fmtEventLine(r, C)));
  },

  async errors() {
    const groups = errorsSummary(readLines('console.jsonl'), readLines('net.jsonl'), { since: flags.since });
    if (flags.json) return outJson(groups);
    if (!groups.length) return console.log('(no errors captured)');
    for (const g of groups) {
      console.log(`${C.error}${pad('×' + g.count, 5)}${C.reset} ${C.tag}${g.kind}${C.reset}  ${g.title.slice(0, 140)}`);
      console.log(`      ${C.dim}first ${tfmt(g.firstTs)} · last ${tfmt(g.lastTs)}${g.at ? ' · ' + g.at : ''}${C.reset}`);
    }
  },
  async req() {
    if (pos[0] !== 'replay') return console.log('usage: req replay <id> [--exec] — ids from `net` (#r12)');
    const rec = readLines('net.jsonl').find((r) => r.id === pos[1] && r.dir === 'in');
    if (!rec) return console.log(`no captured inbound request ${pos[1]}`);
    const st = readState();
    const mutating = !['GET', 'HEAD', 'OPTIONS'].includes((rec.method || '').toUpperCase());
    if (mutating && st?.guard && !st.guard.allowed) return console.log(`refusing: replaying a ${rec.method} can write state and this session is on "${st.guard.env}" (non-dev, read-only)`);
    const curl = curlFromRecord(rec);
    console.log(curl);
    if (flags.exec) {
      const { execSync } = await import('node:child_process');
      try { console.log('\n' + execSync(curl, { encoding: 'utf8', timeout: 30000 })); } catch (e) { console.log('replay failed: ' + e.message); }
    } else console.log(C.dim + '\n(add --exec to run it)' + C.reset);
  },
  async routes() {
    const j = await control('/routes', {});
    if (j.error) return console.log('Error: ' + j.error);
    const rows = j.routes || [];
    const re = flags.grep && flags.grep !== true ? new RegExp(flags.grep, 'i') : null;
    const show = re ? rows.filter((r) => re.test(r.path) || re.test(r.methods)) : rows;
    if (flags.json) return outJson(show);
    if (!show.length) return console.log('(no routes matched — is the app an Express app reachable via the live http server?)');
    for (const r of show) console.log(`${pad(r.methods, 12)} ${pad(r.path, 52)} ${C.dim}${r.handler || ''}${C.reset}`);
  },

  async health() {
    try {
      const h = await evalValue('globalThis.__srvdt ? globalThis.__srvdt.healthSnapshot() : null');
      if (!h) return console.log('shim not injected — is the session attached and not guarded?');
      if (flags.json) return console.log(JSON.stringify(h, null, 2));
      console.log(`pid ${h.pid} · up ${h.uptimeSec}s`);
      console.log(`event loop: p50 ${h.eventLoop.p50Ms}ms · p99 ${h.eventLoop.p99Ms}ms · max ${h.eventLoop.maxMs}ms${h.eventLoop.p99Ms > 100 ? `  ${C.error}← loop is lagging${C.reset}` : ''}`);
      console.log(`memory:     rss ${humanSize(h.mem.rss)} · heap ${humanSize(h.mem.heapUsed)}/${humanSize(h.mem.heapTotal)} · external ${humanSize(h.mem.external)}`);
      console.log(`handles:    ${Object.entries(h.handles).map(([k, v]) => `${k}:${v}`).join(' · ') || '(none)'}`);
    } catch (e) { console.log('Error:', e.message); }
  },
  async handles() {
    try {
      const h = await evalValue('(function(){const out={};for(const r of process.getActiveResourcesInfo())out[r]=(out[r]||0)+1;return out})()');
      if (flags.json) return console.log(JSON.stringify(h));
      Object.entries(h || {}).sort((a, b) => b[1] - a[1]).forEach(([k, v]) => console.log(`${pad(String(v), 6)} ${k}`));
    } catch (e) { console.log('Error:', e.message); }
  },

  async profile() {
    const sub = pos[0];
    if (sub === 'start') { const j = await control('/profile', { action: 'start', interval: +flags.interval || undefined }); return console.log(j.error ? 'Error: ' + j.error : 'CPU profiling started — reproduce, then: profile stop'); }
    if (sub === 'stop') { const file = pos[1] ? path.resolve(pos[1]) : undefined; const j = await control('/profile', { action: 'stop', file }); return console.log(j.error ? 'Error: ' + j.error : `saved ${j.file}  (${j.samples} samples) — open at https://www.speedscope.app`); }
    if (sub === 'route') return commands._profileRoute();
    console.log('usage: profile start · profile stop [out] · profile route <METHOD> <path> [--n 3]');
  },
  async _profileRoute() {
    const [, method, routePath] = pos;
    if (!method || !routePath) return console.log('usage: profile route <METHOD> <path> [--n 3]');
    const rec = readLines('net.jsonl').filter((r) => r.dir === 'in' && (r.method || '').toUpperCase() === method.toUpperCase() && (r.url || '').includes(routePath)).pop();
    if (!rec) return console.log(`no captured ${method} ${routePath} to replay — hit it once with the app first (or curl), then re-run`);
    const st = readState();
    const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase());
    if (mutating && st?.guard && !st.guard.allowed) return console.log('refusing: non-GET replay on a non-dev session');
    const n = +(flags.n || 3);
    const { execSync } = await import('node:child_process');
    console.log(`profiling ${method} ${routePath} × ${n} replays…`);
    await control('/profile', { action: 'start', interval: 100 });
    for (let i = 0; i < n; i++) { try { execSync(curlFromRecord(rec) + ' -o /dev/null -s', { timeout: 30000 }); } catch {} }
    await sleep(300);
    const j = await control('/profile', { action: 'stop' });
    if (j.error) return console.log('Error: ' + j.error);
    // summarize hot frames from the .cpuprofile
    const prof = JSON.parse(fs.readFileSync(j.file, 'utf8'));
    const byNode = new Map(prof.nodes.map((nd) => [nd.id, nd]));
    const self = new Map();
    (prof.samples || []).forEach((id) => self.set(id, (self.get(id) || 0) + 1));
    const total = prof.samples?.length || 1;
    const hot = [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15)
      .map(([id, cnt]) => ({ pct: (100 * cnt / total).toFixed(1), node: byNode.get(id) }))
      .filter((h) => h.node);
    console.log(`\nhot frames (${total} samples · full profile: ${j.file}):`);
    for (const h of hot) {
      const cf = h.node.callFrame || {};
      const loc = cf.url ? `${cf.url.split('/').slice(-2).join('/')}:${(cf.lineNumber ?? 0) + 1}` : '';
      console.log(`  ${pad(h.pct + '%', 6)} ${cf.functionName || '(anonymous)'}  ${C.dim}${loc}${C.reset}`);
    }
  },
  async coverage() {
    const sub = pos[0];
    if (sub === 'start') { const j = await control('/coverage', { action: 'start' }); return console.log(j.error ? 'Error: ' + j.error : 'precise coverage started — reproduce, then: coverage stop [--file RE]'); }
    if (sub === 'stop') {
      const j = await control('/coverage', { action: 'stop' });
      if (j.error) return console.log('Error: ' + j.error);
      const data = JSON.parse(fs.readFileSync(j.file, 'utf8'));
      const re = flags.file && flags.file !== true ? new RegExp(flags.file, 'i') : /file:\/\//;
      const rows = (data.result || []).filter((s) => re.test(s.url) && !/node_modules|node:/.test(s.url));
      console.log(`coverage for ${rows.length} matching scripts (raw: ${j.file}):`);
      for (const s of rows.slice(0, 40)) {
        const fns = (s.functions || []);
        const called = fns.filter((f) => f.ranges?.[0]?.count > 0).length;
        console.log(`  ${pad(`${called}/${fns.length} fns`, 12)} ${s.url.replace('file://', '')}`);
      }
      return;
    }
    console.log('usage: coverage start · coverage stop [--file RE]');
  },
  async heap() {
    const sub = pos[0] || 'snapshot';
    if (sub === 'snapshot') { const file = pos[1] ? path.resolve(pos[1]) : undefined; console.log('taking heap snapshot…'); const j = await control('/heap', { action: 'snapshot', file }); return console.log(j.error ? 'Error: ' + j.error : `saved ${j.file} (${humanSize(j.bytes)}) — Chrome DevTools → Memory → Load`); }
    if (sub === 'sample') {
      const act = pos[1];
      if (act === 'start') { const j = await control('/heap', { action: 'sampleStart' }); return console.log(j.error ? 'Error: ' + j.error : 'allocation sampling started — reproduce, then: heap sample stop'); }
      if (act === 'stop') { const j = await control('/heap', { action: 'sampleStop', file: pos[2] && path.resolve(pos[2]) }); return console.log(j.error ? 'Error: ' + j.error : `saved ${j.file} — Chrome DevTools → Memory → Load`); }
    }
    if (sub === 'diff') return commands._heapDiff();
    console.log('usage: heap snapshot [out] · heap sample start|stop [out] · heap diff <a.heapsnapshot> <b.heapsnapshot>');
  },
  async _heapDiff() {
    const { heapDiff } = await import('./lib/reqtools.mjs');
    const [, a, b] = pos;
    if (!a || !b) return console.log('usage: heap diff <a.heapsnapshot> <b.heapsnapshot>');
    const rows = heapDiff(fs.readFileSync(path.resolve(a), 'utf8'), fs.readFileSync(path.resolve(b), 'utf8')).slice(0, 25);
    console.log(pad('Δ count', 10) + pad('Δ bytes', 12) + 'constructor');
    for (const r of rows) console.log(`${pad((r.dCount > 0 ? '+' : '') + r.dCount, 10)}${pad((r.dBytes > 0 ? '+' : '') + humanSize(Math.abs(r.dBytes)), 12)}${r.name}`);
  },

  async dbg() {
    const sub = pos[0];
    if (sub === 'exceptions') { const mode = pos[1] || 'uncaught'; const j = await control('/dbg', { action: 'exceptions', mode }); return console.log(j.error ? 'Error: ' + j.error : `pause-on-exception: ${mode}`); }
    if (sub === 'resume' || sub === 'continue') { const j = await control('/dbg', { action: 'resume' }); return console.log(j.error ? 'Error: ' + j.error : 'resumed'); }
    if (sub === 'step' || sub === 'into') { const j = await control('/dbg', { action: 'stepInto' }); return console.log(j.error ? 'Error: ' + j.error : 'stepped into'); }
    if (sub === 'next' || sub === 'over') { const j = await control('/dbg', { action: 'stepOver' }); return console.log(j.error ? 'Error: ' + j.error : 'stepped over'); }
    if (sub === 'out') { const j = await control('/dbg', { action: 'stepOut' }); return console.log(j.error ? 'Error: ' + j.error : 'stepped out'); }
    if (sub === 'break' || sub === 'logpoint') {
      const loc = pos[1] || ''; const ci = loc.lastIndexOf(':');
      const file = loc.slice(0, ci), line = loc.slice(ci + 1);
      const expr = pos.slice(2).join(' ') || (flags.expr !== true && flags.expr);
      if (!file || !line) return console.log(`usage: dbg ${sub} <file:line>${sub === 'logpoint' ? ' "<expr>"' : ' [--cond "<js>"]'}`);
      const j = await control('/dbg', { action: sub, file, line, expr, cond: flags.cond !== true && flags.cond });
      return console.log(j.error ? 'Error: ' + j.error : `${sub} #${j.id} at ${file}:${j.resolvedLine ?? line}${j.pendingScript ? ' (script not seen yet — resolves when it loads)' : ''}`);
    }
    if (sub === 'break-route') {
      const j = await control('/dbg', { action: 'breakRoute', method: pos[1], path: pos[2] });
      return console.log(j.error ? 'Error: ' + j.error : `break #${j.id} on ${pos[1]} ${pos[2]} → ${j.file}:${j.resolvedLine ?? j.line}`);
    }
    if (sub === 'unbreak') { const j = await control('/dbg', { action: 'unbreak', id: pos[1] }); return console.log(j.error ? 'Error: ' + j.error : `removed breakpoint #${pos[1]}`); }
    if (sub === 'breaks') { const j = await control('/dbg', { action: 'state' }); if (!j.breakpoints?.length) return console.log('(no breakpoints)'); for (const b of j.breakpoints) console.log(`#${b.id} ${b.kind} ${b.file}:${b.line}${b.expr ? ' → ' + b.expr : ''}${b.cond ? ' if ' + b.cond : ''}`); return; }
    if (sub === 'eval') {
      const frame = +(flags.frame || 0); const expr = pos.slice(1).join(' ') || (flags.expr !== true && flags.expr);
      if (!expr) return console.log('usage: dbg eval [--frame N] "<expr>"   (module/local scope, only while paused)');
      const j = await control('/dbg', { action: 'frameEval', frame, expr });
      if (j.error) return console.log('Error:', j.error);
      return printEvalResult(j.result || {});
    }
    const j = await control('/dbg', { action: 'state' });
    console.log(`pause-on-exception: ${j.exceptionsMode}`);
    if (!j.paused) return console.log('running (not paused).  `dbg exceptions all` then reproduce, or `dbg break <file:line>`.');
    console.log(`${C.tag}PAUSED${C.reset} — ${j.paused.reason}${j.paused.data?.description ? ': ' + j.paused.data.description.split('\n')[0] : ''}`);
    j.paused.frames.slice(0, 20).forEach((f) => console.log(`  ${pad('#' + f.i, 4)} ${f.fn}  ${C.dim}${(f.url || '').replace('file://', '')}:${f.line}${C.reset}`));
    if (j.paused.asyncTrace?.length) {
      console.log(C.dim + '  — async chain —' + C.reset);
      j.paused.asyncTrace.forEach((f) => console.log(`  ${C.dim}await ${f.fn}  ${(f.url || '').split('/').pop()}:${f.line}${C.reset}`));
    }
    console.log(C.dim + '`dbg eval --frame 0 "<expr>"` (frame scope) · `dbg next|step|out` · `dbg resume`' + C.reset);
  },

  async cdp() {
    const method = pos[0]; if (!method) return console.log('usage: cdp <Domain.method> [json-params]');
    let params = {}; const raw = pos.slice(1).join(' ') || (flags.params !== true && flags.params);
    if (raw) { try { params = JSON.parse(raw); } catch { return console.log('params must be valid JSON'); } }
    const j = await control('/cdp', { method, params });
    console.log(JSON.stringify(j.error ? { error: j.error, result: j.result } : j.result, null, 2));
  },
  async probe() {
    console.log('probing CDP capabilities of this Node build…\n');
    const st = readState();
    const line = (name, ok, note = '') => console.log(`  ${ok ? C.up + '✓' + C.reset : C.error + '✗' + C.reset} ${pad(name, 36)} ${C.dim}${note}${C.reset}`);
    const call = (method, params) => control('/cdp', { method, params });
    const heapU = await call('Runtime.getHeapUsage', {}); line('Runtime.getHeapUsage', !heapU.error, heapU.error || `${humanSize(heapU.result?.usedSize)} / ${humanSize(heapU.result?.totalSize)}`);
    line('Runtime.addBinding (push)', !!st?.socketPush, st?.socketPush ? 'real-time frame push' : 'polled fallback');
    const aw = await control('/eval', { expr: 'await Promise.resolve("ok")' }); line('await in eval (replMode)', aw.result?.result?.value === 'ok', '');
    const proto = await call('Runtime.evaluate', { expression: 'Object.prototype', returnByValue: false });
    let qo = { error: 'no prototype' };
    if (proto.result?.result?.objectId) qo = await call('Runtime.queryObjects', { prototypeObjectId: proto.result.result.objectId });
    line('Runtime.queryObjects (instances)', !qo.error, qo.error || 'find-live-instances supported');
    const dynImp = await control('/eval', { expr: `(async()=>{try{await import('file://'+process.cwd()+'/package.json',{with:{type:'json'}});return 'ok'}catch(e){return 'fail: '+e.message}})()` });
    line('dynamic import() in eval', String(dynImp.result?.result?.value).startsWith('ok'), String(dynImp.result?.result?.value || '').slice(0, 60));
    for (const [name, method, params] of [
      ['Profiler (CPU)', 'Profiler.enable', {}],
      ['Profiler.startPreciseCoverage', 'Profiler.startPreciseCoverage', { callCount: true, detailed: true }],
      ['HeapProfiler', 'HeapProfiler.enable', {}],
      ['Debugger.setPauseOnExceptions', 'Debugger.setPauseOnExceptions', { state: 'none' }],
    ]) { const r = await call(method, params); line(name, !r.error, r.error || 'supported'); }
    await call('Profiler.stopPreciseCoverage', {}).catch(() => {});
    line('Network domain (experimental)', !!st?.networkDomain, st?.networkDomain ? 'CDP-native outbound capture available' : 'not enabled — shim taps cover it');
  },
  async clear() { for (const f of ['console.jsonl', 'net.jsonl', 'sock.jsonl', 'db.jsonl', 'events.jsonl']) { try { fs.writeFileSync(P(f), ''); } catch {} } console.log('buffers cleared'); },
};

const HELP = `server-devtools — terminal DevTools for the local dev server (Node inspector via SIGUSR1)

  session   start [--bodies] [--allow-env ENV*] · status · stop · pause · resume · devtools
            (*non-dev env: ONLY after explicit user approval)
  logs      console [--grep RE] [--level error|warn] [--source stdout|console] [--since 2m] [--tail N] [--watch]
            errors [--since 2m]                     deduped uncaught/unhandled/5xx/console.error
  http      net [watch] [--dir in|out] [--status '>=400'] [--host H] [--failed] [--grep RE] [--body]
            req replay <id> [--exec]                captured request → curl
            routes [--grep RE]                      live express route table
  sockets   sock on|off · sock [--tail N] · sock watch · sock rooms · sock emit <room|sid|-> <event> [json]
  mongo     db on|off · db [--slow N] [--collection C] · db watch · db explain <id>
  eval      eval "<js>" (await works) · inspect "<expr>" [--depth N] · instances "<Ctor>"
  live      wrap "<owner-expr>.<method>" · wrap list|off <id> · watch "<expr>" [--interval ms] · events [--watch]
  debugger  dbg exceptions none|uncaught|all · dbg · dbg eval [--frame N] "<expr>"
            dbg next|step|out|resume · dbg break <file:line> [--cond] · dbg logpoint <file:line> "<expr>"
            dbg break-route <METHOD> <path> · dbg breaks · dbg unbreak <id>
  perf      profile start|stop [out] · profile route <METHOD> <path> [--n 3] · coverage start|stop [--file RE]
  memory    heap snapshot [out] · heap sample start|stop · heap diff <a> <b> · handles · health
  raw       cdp <Domain.method> [json] · probe · clear
  (--json on any list command prints raw records)`;

(async () => {
  try { await (commands[cmd] || (async () => console.log(HELP)))(); }
  catch (e) { console.error(e.message); process.exit(1); }
})();
