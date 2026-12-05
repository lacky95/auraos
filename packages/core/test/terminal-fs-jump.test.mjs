// D115 Stage B (B1/B2): a filesystem op in a jump session. The shell side (fsSpec, SessionBroker.fsOp,
// ExecBridge.fsOp, ED-2 reattach tracking) against fake engines; the launcher's `fs` spec rules against the
// helper compiled here (`check` only: entering a session needs the VM).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { mkdtempSync, writeFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { SessionBroker, enterSpec, fsSpec } from '../dist/sessions/SessionBroker.js';
import { engineSession } from '../dist/app-manager/DockerApi.js';
import { ExecBridge, parseSessionOpen } from '../dist/sessions/ExecBridge.js';
import { resolveFsContext } from '../dist/sessions/fsContracts.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SID = (n) => `0190a0b0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const CID = (c) => c.repeat(64);
const TARGET = { containerId: CID('a'), pid: 4321 };
const tick = () => new Promise((r) => setImmediate(r));
const spec = (n, o = {}) => ({
  sessionId: SID(n), instanceId: 'io.test.app-1', kind: 'user', home: { mode: 'private', hostPath: '/data/aura/home/u1', path: '/home/lukas' },
  uid: 1000, gid: 1000, groups: [1000], env: { HOME: '/home/lukas', TERM: 'xterm' }, argv: ['bash'], tty: true, cols: 80, rows: 24, userId: 'u1', ...o,
});

function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'd115b-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A fake engine: `enter` streams stay open; `fs` echoes what it got on stdin into a canned answer. */
function broker(t, { answer = (req) => `{"ok":true,"value":{"echo":${req}}}\n`, fsExit = 0 } = {}) {
  const dir = tmp(t);
  const execs = [];
  const engine = {
    async execCreate(_c, s) { execs.push({ cmd: s.Cmd, opts: s, running: true, pid: 2000 + execs.length, stdin: '' }); return String(execs.length); },
    async execStart(id) {
      const e = execs[Number(id) - 1];
      const s = new PassThrough();
      if (e.cmd[1] === 'fs') {
        // The engine's multiplexed stream (tty false): frame each stdout chunk; answer once stdin ends.
        s.write = (d) => { e.stdin += d.toString(); return true; };
        s.end = () => setImmediate(() => {
          const a = answer(e.stdin);
          if (a === null) return; // never answers (a hung op)
          const body = Buffer.from(a);
          const head = Buffer.alloc(8); head[0] = 1; head.writeUInt32BE(body.length, 4);
          s.push(Buffer.concat([head, body])); s.push(null); e.running = false;
        });
      } else if (e.cmd[1] !== 'enter') setImmediate(() => { e.running = false; s.push(null); });
      return s;
    },
    async execInspect(id) { const e = execs[Number(id) - 1]; return { Running: e.running, Pid: e.pid, ExitCode: e.running ? null : e.cmd[1] === 'fs' ? fsExit : 0 }; },
    async execResize() {},
    async containerInspect() { return { State: { Running: true } }; },
  };
  const helper = join(dir, 'helper-src'); writeFileSync(helper, '#!/bin/true\n');
  const fsx = join(dir, 'fs-src'); writeFileSync(fsx, '#!/bin/false\n');
  const b = new SessionBroker({
    engine, engineSession, image: 'aura-base', dataDir: dir, appDataVolume: 'v',
    docker: async (args) => (args[0] === 'inspect' ? 'true b1 t1 {"aura.helper":"session-broker","aura.system-id":"11111111-2222-4333-8444-555555555555","aura.managed-by":"auraos","aura.kind":"session-broker","aura.logical":"session-broker","aura.contract":"1"}' : ''),
    helperBinary: async () => helper, fsExecutorBinary: async () => fsx, bootId: () => 'boot1',
    name: () => 'aura-0123abcd-session-broker', owner: () => ({ systemId: '11111111-2222-4333-8444-555555555555', labels: [] }),
  });
  t.after(() => { clearInterval(b['reaper']); clearInterval(b['watcher']); });
  return { b, execs, dir };
}

test('fsSpec: the session\'s own enter spec only (target, identity, home, HOME), plus its launcher and the executor', () => {
  const input = enterSpec(spec(1), TARGET);
  const fs = fsSpec(input, 2001, '/data/aura/runtime/session-broker/aura-fs-0123456789abcdef');
  assert.deepEqual(Object.keys(fs), ['v', 'sid', 'container', 'pid', 'kind', 'home', 'homePath', 'homeTarget', 'uid', 'gid', 'groups', 'env', 'argv', 'tty', 'launcherPid', 'fsExecutor']);
  assert.equal(JSON.stringify(fs).startsWith(`{"v":1,"sid":"${SID(1)}"`), true);
  assert.deepEqual(fs.env, ['HOME=/home/lukas'], 'HOME only: nothing of the terminal environment');
  assert.deepEqual(fs.argv, ['aura-fs']); assert.equal(fs.tty, false);
  assert.throws(() => fsSpec({ ...input, kind: 'root' }, 2001, '/x'), (e) => e.code === 'context-unsupported');
  assert.throws(() => fsSpec({ ...input, master: true }, 2001, '/x'), (e) => e.code === 'context-unsupported');
  assert.throws(() => fsSpec(input, 1, '/x'), (e) => e.code === 'context-changed');
  // review M1: never an app-identity session (its App Home holds the app's credentials)
  assert.throws(() => fsSpec({ ...input, kind: 'app', home: 'app' }, 2001, '/x'), (e) => e.code === 'context-unsupported');
});

test('the launcher takes an fs spec and refuses a malformed one (check: nothing touched)', (t) => {
  const dir = tmp(t);
  const helper = join(dir, 'aura-session-enter');
  execFileSync('cc', ['-std=gnu11', '-O2', '-Wall', '-Wextra', '-Werror', '-static', '-o', helper, join(REPO, 'os', 'session-enter', 'session-enter.c')], { stdio: 'pipe' });
  const check = (o) => spawnSync(helper, ['check', JSON.stringify(o)], { encoding: 'utf-8' });
  const fs = fsSpec(enterSpec(spec(1, { tty: false }), TARGET), 2001, '/data/aura/runtime/session-broker/aura-fs-0123456789abcdef');
  const ok = check(fs);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /fs launcher=2001/);
  const bad = (o, re) => { const r = check(o); assert.equal(r.status, 125, JSON.stringify(o)); assert.match(r.stderr, re); };
  bad({ ...fs, fsExecutor: undefined }, /go together/);
  bad({ ...fs, launcherPid: undefined }, /go together/);
  bad({ ...fs, fsExecutor: 'aura-fs' }, /absolute path/);
  bad({ ...fs, tty: true }, /no terminal/);
  bad({ ...fs, launcherPid: 1 }, /bad spec|launcherPid/);
  // as a non-root user `fs` refuses before reading anything
  if (process.getuid?.() !== 0) assert.equal(spawnSync(helper, ['fs', JSON.stringify(fs)], { encoding: 'utf-8' }).status, 125);
});

test('SessionBroker.fsOp: the request on stdin of `aura-session-enter fs <spec of that session>`, the answer parsed', async (t) => {
  const { b, execs } = broker(t);
  await b.openSession(spec(1), TARGET, () => {});
  const enter = execs.find((e) => e.cmd[1] === 'enter');
  const r = await b.fsOp(SID(1), { op: 'stat', path: '~/x' });
  assert.deepEqual(r, { ok: true, value: { echo: { op: 'stat', path: '~/x' } } });
  const fs = execs.find((e) => e.cmd[1] === 'fs');
  assert.equal(fs.opts.Tty, false); assert.equal(fs.opts.AttachStdin, true); assert.equal(fs.opts.User, '0');
  assert.equal(fs.cmd[0], enter.cmd[0], 'the same staged helper');
  const s = JSON.parse(fs.cmd[2]);
  assert.equal(s.sid, SID(1)); assert.equal(s.launcherPid, enter.pid); assert.equal(s.container, CID('a'));
  assert.match(s.fsExecutor, /\/aura-fs-[0-9a-f]{16}$/);
  assert.equal(dirname(s.fsExecutor), dirname(enter.cmd[0]), 'staged next to the launcher');
});

test('SessionBroker.fsOp fails closed: unknown/ended session, root, adopted without a basis, no answer', async (t) => {
  const { b } = broker(t, { answer: () => 'garbage', fsExit: 125 });
  assert.equal((await b.fsOp(SID(9), { op: 'stat', path: '/' })).error, 'context-changed');
  await b.openSession(spec(2, { kind: 'root', uid: 0, gid: 0, groups: [], home: { mode: 'root', path: '/root' }, tty: true }), TARGET, () => {}).catch(() => {});
  if (b.sessions().some((r) => r.sessionId === SID(2))) assert.equal((await b.fsOp(SID(2), { op: 'stat', path: '/' })).error, 'context-unsupported');
  await b.openSession(spec(3), TARGET, () => {});
  b['fsBasis'].delete(SID(3)); // as after a kernel restart: adopted from its record, no enter spec
  assert.equal((await b.fsOp(SID(3), { op: 'stat', path: '/' })).error, 'context-unsupported');
  await b.openSession(spec(4), TARGET, () => {});
  assert.deepEqual(await b.fsOp(SID(4), { op: 'stat', path: '/' }), { ok: false, error: 'helper-failed' });
});

test('review M1/L1/L2: an app-identity session is refused; aura-fs is staged 0711; a timed-out op is ended, not only dropped', async (t) => {
  const { b, execs } = broker(t, { answer: () => '' });
  await b.openSession(spec(6, { kind: 'app', uid: 200000, gid: 200000, groups: [], home: { mode: 'app', path: '/home/app' } }), TARGET, () => {}).catch(() => {});
  if (b.sessions().some((r) => r.sessionId === SID(6))) {
    assert.equal((await b.fsOp(SID(6), { op: 'read', path: '~/.credentials' })).error, 'context-unsupported');
    assert.equal(execs.filter((e) => e.cmd[1] === 'fs').length, 0, 'the helper is never run for it');
  }
  await b.openSession(spec(7), TARGET, () => {});
  // an op that never answers: the fake's fs exec keeps running until ended
  const { b: b2, execs: execs2, dir } = broker(t, { answer: () => null });
  await b2.openSession(spec(8), TARGET, () => {});
  const fsDone = b2.fsOp(SID(8), { op: 'stat', path: '/' }, 50);
  assert.equal((await fsDone).error, 'timeout');
  const fsExec = execs2.find((e) => e.cmd[1] === 'fs');
  const end = execs2.find((e) => e.cmd[1] === 'end');
  assert.ok(end, 'the broker ends the fs helper');
  assert.equal(end.cmd[2], String(fsExec.pid));
  const staged = JSON.parse(fsExec.cmd[2]).fsExecutor;
  assert.equal(statSync(staged).mode & 0o7777, 0o711, 'execute-only: the exec is not dumpable');
  assert.ok(dir);
});

// ── ExecBridge (B2): the gate's jump executor + ED-2 ──────────────────────────────────────────────────────────
const CAPS = { isolation: 'namespace', privateHomeSession: true, sessionExec: true, identity: 'enforced', readOnlyBinds: true, mounts: true, portExpose: true, sidecars: true, warmPool: true, survivesShellRestart: true };
const owner = { user: { userId: 'u1', role: 'owner' } };
const T = 'com.aura.terminal-2';
const S = `${T}#a1`;

function bridge({ fsOp = async (sid, req) => ({ ok: true, value: { sid, req } }), records = [] } = {}) {
  const sessions = [];
  const mk = () => { let end; const exited = new Promise((r) => { end = r; }); const s = { input() {}, endInput() {}, resize() {}, signal() { return true; }, close() { end(0); }, exited }; sessions.push(s); return s; };
  const b = new ExecBridge({
    instance: (id) => (id === 'io.test.app-1' ? { appId: 'io.test.app', instanceId: id, state: 'resumed' } : undefined),
    runner: () => ({
      isRunning: () => true, capabilities: () => CAPS,
      openSession: async () => mk(),
      openSessions: () => records,
      attachSession: async () => mk(),
      ...(fsOp ? { fsOp } : {}),
    }),
    logs: () => undefined, workloads: () => undefined, sidecars: () => [],
    sessionContext: async (_id, req) => ({
      kind: req.mode === 'app' ? 'app' : 'user', home: { mode: req.mode, hostPath: null }, uid: 1000, gid: 1000, groups: [],
      env: { HOME: '/home/aura' }, userId: 'u1',
    }),
  });
  return { b, sessions };
}
const bound = { ...owner, via: { instanceId: T }, terminalBinding: { terminalInstance: T, terminalSession: S, boundAt: 1 } };

test('ExecBridge.fsOp: only a recorded user jump, through its runtime; the gate resolves it as `jump`', async () => {
  const { b, sessions } = bridge();
  await b.openSession('io.test.app-1', parseSessionOpen({ op: 'open', kind: 'jump', tty: true }), () => {}, bound);
  const r = resolveFsContext(T, S, b.interactiveSessionsOf(T), { jumpSupported: true });
  assert.equal(r.context, 'jump');
  assert.deepEqual(await b.fsOp(r.session.sessionId, { op: 'list', path: '~' }), { ok: true, value: { sid: r.session.sessionId, req: { op: 'list', path: '~' } } });
  sessions[0].close(); await tick();
  assert.equal((await b.fsOp(r.session.sessionId, { op: 'list', path: '~' })).error, 'context-changed', 'ended: never another session');
  const { b: b2 } = bridge({ fsOp: null });
  await b2.openSession('io.test.app-1', parseSessionOpen({ op: 'open', kind: 'jump', tty: true }), () => {}, bound);
  const [v] = b2.interactiveSessionsOf(T);
  assert.equal((await b2.fsOp(v.sessionId, { op: 'list', path: '~' })).error, 'context-unsupported', 'a runtime without it (PRoot)');
});

test('review M1/L3: an app-identity jump is refused; the op runs only while the jump is bound to the expected Terminal session', async () => {
  const calls = [];
  const { b } = bridge({ fsOp: async (sid, req) => { calls.push(sid); return { ok: true, value: req }; } });
  await b.openSession('io.test.app-1', parseSessionOpen({ op: 'open', kind: 'jump', tty: true, home: 'app' }), () => {}, bound);
  const [app] = b.interactiveSessionsOf(T);
  assert.equal(app.kind, 'app');
  assert.equal((await b.fsOp(app.sessionId, { op: 'read', path: '~/.credentials' })).error, 'context-unsupported');
  assert.deepEqual(calls, [], 'never reaches the runtime');
  const { b: b2 } = bridge();
  await b2.openSession('io.test.app-1', parseSessionOpen({ op: 'open', kind: 'jump', tty: true }), () => {}, bound);
  const [v] = b2.interactiveSessionsOf(T);
  assert.equal((await b2.fsOp(v.sessionId, { op: 'stat', path: '~' }, { terminalInstance: T, terminalSession: S })).ok, true);
  assert.equal((await b2.fsOp(v.sessionId, { op: 'stat', path: '~' }, { terminalInstance: T, terminalSession: `${T}#other` })).error, 'context-changed');
  b2.unbindTerminalSession(T, S);
  assert.equal((await b2.fsOp(v.sessionId, { op: 'stat', path: '~' }, { terminalInstance: T, terminalSession: S })).error, 'context-changed', 'unbound meanwhile');
});

test('review L3: a takeover reattach keeps its fresh view when the previous attach exits', async () => {
  const records = [{ sessionId: SID(6), instanceId: 'io.test.app-1', userId: 'u1', kind: 'user', home: 'private', uid: 1000, launcherPid: 7, startedAt: 'x', detachable: true }];
  const { b, sessions } = bridge({ records });
  const S3 = `${T}#a3`;
  const o = (sess) => parseSessionOpen({ op: 'open', kind: 'attach', session: SID(6), tty: true, terminalSession: { id: sess, proof: 'abc' } });
  await b.openSession('io.test.app-1', o(S), () => {}, bound);
  await b.openSession('io.test.app-1', o(S3), () => {}, { ...bound, terminalBinding: { terminalInstance: T, terminalSession: S3, boundAt: 2 } });
  sessions[0].close(); await tick(); // the taken-over client (T2) exits
  const [v] = b.interactiveSessionsOf(T);
  assert.equal(v?.binding?.terminalSession, S3, 'T3\'s view survives T2\'s exit');
});

test('ED-2: a reattach carries the Terminal session claim and is recorded bound to the attaching Terminal session', async () => {
  const o = parseSessionOpen({ op: 'open', kind: 'attach', session: SID(5), tty: true, terminalSession: { id: S, proof: 'abc' } });
  assert.deepEqual(o.terminalSession, { id: S, proof: 'abc' });
  const records = [{ sessionId: SID(5), instanceId: 'io.test.app-1', userId: 'u1', kind: 'user', home: 'private', uid: 1000, launcherPid: 7, startedAt: 'x', detachable: true }];
  const { b, sessions } = bridge({ records });
  await b.openSession('io.test.app-1', o, () => {}, bound);
  const [v] = b.interactiveSessionsOf(T);
  assert.equal(v.sessionId, SID(5)); assert.equal(v.kind, 'user'); assert.equal(v.home, 'private');
  assert.deepEqual(v.binding, bound.terminalBinding);
  assert.equal(resolveFsContext(T, S, b.interactiveSessionsOf(T), { jumpSupported: true }).context, 'jump');
  sessions[0].close(); await tick();
  assert.deepEqual(b.interactiveSessionsOf(T), [], 'detached again: the Terminal session no longer hosts it');
});
