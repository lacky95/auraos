// D116 WP-S (N13-N15, owner Q11-Q13 + L1-L4): persisted session records, the reconcile after a kernel
// restart (no ghost, no duplicate, the termination reason), the session lifecycle features of the
// built-in runtimes, and the fail-closed gate. No Docker: a fake engine records the broker execs.
// Run via: node tools/run-tests.mjs --only=core

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { mkdtempSync, readdirSync, statSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionRecordStore, goneReason, ENDED_RETENTION_MS } from '../dist/sessions/SessionRecords.js';
import { SessionBroker, SESSION_BROKER_SUBPATH } from '../dist/sessions/SessionBroker.js';
import { moduleFeatures, requireSessionFeatures, runtimeRefusal, unmetSessionFeatures } from '../dist/index.js';
import { containerRuntime } from '../dist/runtimes/container/index.js';
import { prootRuntime } from '../dist/runtimes/proot/index.js';
import { ContainerRunner } from '../dist/app-manager/ContainerRunner.js';
import { ProotRunner } from '../dist/app-manager/ProotRunner.js';

const SID = (n) => `0190a0b0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const CID = (c) => c.repeat(64);
const rec = (n, o = {}) => ({
  sessionId: SID(n), instanceId: 'io.test.app-1', userId: 'u1', kind: 'user', home: 'private', uid: 1000,
  launcherPid: 100 + n, startedAt: '2026-11-30T00:00:00.000Z', ...o,
});
const FACTS = { brokerId: 'b1', brokerStartedAt: 't1', bootId: 'boot1', containerId: CID('a') };

function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'd116-sess-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('records: one 0600 file per session in a 0700 dir; ended keeps the first reason; foreign files are never trusted', (t) => {
  const dir = tmp(t);
  let now = Date.parse('2026-11-30T10:00:00Z');
  const store = new SessionRecordStore(dir, () => now);
  store.opened(rec(1), FACTS);
  store.opened(rec(2), FACTS);
  assert.equal(statSync(join(dir, 'records')).mode & 0o777, 0o700);
  for (const f of readdirSync(join(dir, 'records'))) assert.equal(statSync(join(dir, 'records', f)).mode & 0o777, 0o600);
  writeFileSync(join(dir, 'records', 'evil.json'), '{"v":1,"sessionId":"evil","state":"open"}');
  writeFileSync(join(dir, 'records', `${SID(9)}.json`), '{"v":1,"sessionId":"other","state":"open"}');
  assert.deepEqual(store.open().map((r) => r.sessionId).sort(), [SID(1), SID(2)]);
  const e = store.ended(SID(1), 'revoked');
  assert.deepEqual([e.sessionId, e.reason, e.kind, e.userId], [SID(1), 'revoked', 'user', 'u1']);
  assert.equal(store.ended(SID(1), 'exited').reason, 'revoked', 'the first reason wins');
  assert.equal(store.ended(SID(7), 'exited'), null, 'an unknown session is not invented');
  assert.deepEqual(store.open().map((r) => r.sessionId), [SID(2)]);
  assert.throws(() => store.opened(rec(3, { sessionId: '../x' }), FACTS), /not a session id/);
  // Retention: ended records go after ENDED_RETENTION_MS; open ones never.
  now += ENDED_RETENTION_MS + 1;
  store.prune();
  assert.deepEqual(store.recent(), []);
  assert.deepEqual(store.open().map((r) => r.sessionId), [SID(2)]);
  const raw = JSON.stringify(store.all());
  assert.ok(!/passwd|env|argv|token/i.test(raw), 'facts only: no spec, env or credential is persisted');
});

test('goneReason: the first provable cause (reboot, broker recreated, engine restart, app stopped), else unknown', () => {
  const now = { bootId: 'boot1', brokerId: 'b1', brokerStartedAt: 't1', brokerCreated: false, appRunning: () => true };
  assert.equal(goneReason(FACTS, { ...now, bootId: 'boot2', brokerCreated: true }), 'host-rebooted');
  assert.equal(goneReason(FACTS, { ...now, brokerCreated: true }), 'broker-recreated');
  assert.equal(goneReason(FACTS, { ...now, brokerId: 'b2' }), 'broker-recreated');
  assert.equal(goneReason(FACTS, { ...now, brokerStartedAt: 't2' }), 'engine-restarted');
  assert.equal(goneReason(FACTS, { ...now, appRunning: () => false }), 'app-stopped');
  assert.equal(goneReason(FACTS, { ...now, appRunning: () => null }), 'unknown');
  assert.equal(goneReason(FACTS, now), 'unknown', 'gone while every prerequisite held: not provable');
});

/** A fake engine: broker execs answer from `answers` (by subcommand); app containers from `apps`. */
function fakeBroker(t, { dir, brokerState, list = '', apps = {}, bootId = 'boot1' }) {
  const execs = [];
  const docker = [];
  const engine = {
    async execCreate(container, spec) { execs.push({ container, cmd: spec.Cmd }); return String(execs.length); },
    async execStart(id) {
      const s = new PassThrough();
      const cmd = execs[Number(id) - 1].cmd;
      setImmediate(() => { if (cmd[1] === 'list') s.write(list); s.end(); });
      return s;
    },
    async execInspect() { return { Running: false, Pid: 0 }; },
    async containerInspect(id) {
      if (!(id in apps)) throw Object.assign(new Error('no such container'), { status: 404 });
      return { State: { Running: apps[id] } };
    },
  };
  const helper = join(dir, 'helper-src');
  writeFileSync(helper, '#!/bin/true\n');
  const broker = new SessionBroker({
    engine, engineSession: () => { throw new Error('no session in this test'); }, image: 'aura-base', dataDir: dir, appDataVolume: 'v',
    docker: async (args) => { docker.push(args); return args[0] === 'inspect' ? brokerState() : ''; },
    helperBinary: async () => helper, bootId: () => bootId,
    name: () => 'aura-0123abcd-session-broker', owner: () => ({ systemId: '11111111-2222-4333-8444-555555555555', labels: [] }),
  });
  t.after(() => { clearInterval(broker['reaper']); });
  return { broker, execs, docker };
}

test('reconcile after a kernel restart: alive → client-lost and ended by reap; gone → its reason; nothing listed open (D116 N14/N15)', async (t) => {
  const dir = tmp(t);
  const store = new SessionRecordStore(join(dir, SESSION_BROKER_SUBPATH));
  store.opened(rec(1), FACTS);                                         // its launcher still runs (pid 101, same sid)
  store.opened(rec(2), { ...FACTS, containerId: CID('b') });           // gone, its app container is gone
  store.opened(rec(3, { launcherPid: 103 }), FACTS);                   // pid 103 now runs ANOTHER session: pid reuse is not a match
  store.opened(rec(4), { ...FACTS, brokerStartedAt: 't0' });           // opened under an earlier broker start
  const { broker, execs, docker } = fakeBroker(t, {
    dir, brokerState: () => 'true b1 t1 {"aura.helper":"session-broker","aura.system-id":"11111111-2222-4333-8444-555555555555","aura.managed-by":"auraos","aura.kind":"session-broker","aura.logical":"session-broker","aura.contract":"1"}',
    list: `101 ${SID(1)}\n103 ${SID(8)}\n555 -\n`, apps: { [CID('a')]: true },
  });
  const r = await broker.reconcile();
  assert.deepEqual(r.open, [], 'no session without a reachable client is listed open');
  const why = Object.fromEntries(r.ended.map((e) => [e.sessionId, e.reason]));
  assert.deepEqual(why, { [SID(1)]: 'client-lost', [SID(2)]: 'app-stopped', [SID(3)]: 'unknown', [SID(4)]: 'engine-restarted' });
  const cmds = execs.map((e) => e.cmd[1]);
  assert.deepEqual(cmds, ['list', 'reap'], 'listed once, then every unrecorded or un-adopted launcher reaped');
  assert.deepEqual(execs[1].cmd.slice(2), [], 'nothing kept: no duplicate, no orphan');
  assert.ok(!docker.some((a) => a[0] === 'run'), 'the existing broker is adopted');
  assert.deepEqual(store.open(), []);
  assert.deepEqual(broker.ended().map((e) => e.sessionId).sort(), [SID(1), SID(2), SID(3), SID(4)]);
  // Idempotent: a second reconcile ends nothing new.
  assert.deepEqual((await broker.reconcile()).ended.map((e) => e.sessionId).sort(), r.ended.map((e) => e.sessionId).sort());
  assert.equal(execs.filter((e) => e.cmd[1] === 'list').length, 1);
});

test('reconcile with records and no broker: none is made (D78); all ended (broker-recreated, or host-rebooted after a reboot)', async (t) => {
  const dir = tmp(t);
  const store = new SessionRecordStore(join(dir, SESSION_BROKER_SUBPATH));
  store.opened(rec(1), FACTS);
  store.opened(rec(2), { ...FACTS, bootId: 'boot0' });
  const { broker, execs, docker } = fakeBroker(t, { dir, brokerState: () => '' });
  const r = await broker.reconcile();
  assert.deepEqual(Object.fromEntries(r.ended.map((e) => [e.sessionId, e.reason])), { [SID(1)]: 'broker-recreated', [SID(2)]: 'host-rebooted' });
  assert.deepEqual(execs, []);
  assert.ok(!docker.some((a) => a[0] === 'run'), 'no broker is created for a reconcile');
});

test('reconcile without records touches nothing (no broker inspect, no exec)', async (t) => {
  const dir = tmp(t);
  const { broker, execs, docker } = fakeBroker(t, { dir, brokerState: () => 'true b1 t1 {"aura.helper":"session-broker","aura.system-id":"11111111-2222-4333-8444-555555555555","aura.managed-by":"auraos","aura.kind":"session-broker","aura.logical":"session-broker","aura.contract":"1"}' });
  assert.deepEqual(await broker.reconcile(), { open: [], ended: [] });
  assert.deepEqual([execs, docker], [[], []]);
});

const containerModule = () => containerRuntime(Object.assign({
  capabilities: (s) => ContainerRunner.prototype.capabilities.call({}, s), toolsDir: () => '/x', getHost: () => null, getPort: () => null,
}), { toolsMode: () => 'hardlink' });
const prootModule = () => prootRuntime({
  capabilities: (s) => ProotRunner.prototype.capabilities.call({}, s), toolsDir: () => '/x', getHost: () => null, getPort: () => null,
}, { baseRootfs: tmpdir(), env: { AURA_USE_PROOT: 'true' } });

test('features (N13/N14): container terminate supported, reconcile and detach conditional with L1/L4 prerequisites; PRoot all unsupported (L3)', () => {
  const c = Object.fromEntries(moduleFeatures(containerModule(), {}).filter((f) => f.id.startsWith('sessions.')).map((f) => [f.id, f]));
  assert.deepEqual(c['sessions.terminate'], { id: 'sessions.terminate', support: 'supported' });
  assert.deepEqual(c['sessions.reconcile'], { id: 'sessions.reconcile', support: 'conditional', prerequisites: ['broker-running', 'app-container-running', 'engine-live'] });
  assert.deepEqual(c['sessions.detach'], { id: 'sessions.detach', support: 'conditional', prerequisites: ['broker-running', 'app-container-running', 'engine-live'] });
  const p = moduleFeatures(prootModule(), { placement: 'master' }).filter((f) => f.id.startsWith('sessions.'));
  assert.deepEqual(p.map((f) => f.support), ['unsupported', 'unsupported', 'unsupported', 'unsupported'], 'incl. sessions.identity.root (D116 J7)');
});

test('gate (N14): a detachable session is refused up front where detach is missing (D105 shape, no downgrade); PRoot refuses every session guarantee', () => {
  const c = containerModule();
  requireSessionFeatures(c, {}, ['sessions.terminate']);
  requireSessionFeatures(c, {}, ['sessions.terminate', 'sessions.detach', 'sessions.reconcile']);
  assert.throws(() => requireSessionFeatures(prootModule(), { placement: 'master' }, ['sessions.terminate', 'sessions.detach', 'sessions.reconcile']), (e) => {
    assert.equal(e.code, 'feature-unsupported');
    assert.deepEqual(runtimeRefusal(e).missing, ['sessions.terminate', 'sessions.detach', 'sessions.reconcile']);
    return true;
  });
  const p = prootModule();
  assert.throws(() => requireSessionFeatures(p, { placement: 'master' }, ['sessions.terminate'], [c]), (e) => {
    const r = runtimeRefusal(e);
    assert.deepEqual(r.missing, ['sessions.terminate']);
    assert.deepEqual(r.suggest, ['container'], 'it names where it could run, never switches');
    return true;
  });
  // A conditional feature that names no prerequisite is never accepted.
  assert.deepEqual(unmetSessionFeatures([{ id: 'sessions.detach', support: 'conditional' }], ['sessions.detach']), ['sessions.detach']);
  assert.deepEqual(unmetSessionFeatures([{ id: 'sessions.detach', support: 'conditional', prerequisites: ['broker-running'] }], ['sessions.detach']), []);
});

// ─── D116 WP-S: detachable sessions (owner S1-S5) ──────────────────────────
import { engineSession } from '../dist/app-manager/DockerApi.js';
import { assertDetachable, truncationNotice } from '../dist/sessions/SessionBroker.js';
import { detachLimitsOf } from '../dist/sessions/ExecutionContexts.js';
import { parseSessionOpen } from '../dist/sessions/ExecBridge.js';

/** A fake engine whose execs live until the test ends them: `enter` streams stay open, `attach` prints the header. */
function liveBroker(t, { dir, header = '{"attached":1,"buffered":5,"dropped":0}\n', now = () => Date.parse('2026-11-30T10:00:00Z'), list = '' } = {}) {
  const execs = [];
  const engine = {
    async execCreate(container, spec) { execs.push({ container, cmd: spec.Cmd, running: true, pid: 1000 + execs.length, stream: null }); return String(execs.length); },
    async execStart(id) {
      const e = execs[Number(id) - 1];
      const s = new PassThrough();
      e.stream = s;
      if (e.cmd[1] === 'attach') setImmediate(() => s.write(header));
      else if (e.cmd[1] !== 'enter') setImmediate(() => { if (e.cmd[1] === 'list') s.write(list); e.running = false; s.end(); });
      return s;
    },
    async execInspect(id) { const e = execs[Number(id) - 1]; return { Running: e.running, Pid: e.pid, ExitCode: e.running ? null : 0 }; },
    async execResize() {},
    async containerInspect() { return { State: { Running: true } }; },
  };
  const helper = join(dir, 'helper-src');
  writeFileSync(helper, '#!/bin/true\n');
  const broker = new SessionBroker({
    engine, engineSession, image: 'aura-base', dataDir: dir, appDataVolume: 'v',
    docker: async (args) => (args[0] === 'inspect' ? 'true b1 t1 {"aura.helper":"session-broker","aura.system-id":"11111111-2222-4333-8444-555555555555","aura.managed-by":"auraos","aura.kind":"session-broker","aura.logical":"session-broker","aura.contract":"1"}' : ''),
    helperBinary: async () => helper, bootId: () => 'boot1', now,
    name: () => 'aura-0123abcd-session-broker', owner: () => ({ systemId: '11111111-2222-4333-8444-555555555555', labels: [] }),
  });
  t.after(() => { clearInterval(broker['reaper']); clearInterval(broker['watcher']); });
  return { broker, execs };
}
const DETACH = { ringBytes: 256 << 10, maxPerUser: 2, idleTtlMs: 60_000 };
const dspec = (n, o = {}) => ({
  sessionId: SID(n), instanceId: 'io.test.app-1', kind: 'user', home: { mode: 'private', hostPath: '/data/aura/home/u1', path: '/home/lukas' },
  uid: 1000, gid: 1000, groups: [1000], env: {}, argv: ['bash'], tty: true, cols: 80, rows: 24, userId: 'u1', detach: DETACH, ...o,
});
const TARGET = { containerId: CID('a'), pid: 4321 };
const tick = () => new Promise((r) => setImmediate(r));

test('WP-S S3/S5: a root or non-terminal session never detaches; the helper input carries detach + ring', () => {
  assert.throws(() => assertDetachable(dspec(1, { kind: 'root', uid: 0, gid: 0, groups: [] })), (e) => e.code === 'not-detachable');
  assert.throws(() => assertDetachable(dspec(1, { tty: false })), (e) => e.code === 'not-detachable');
  assert.throws(() => assertDetachable(dspec(1, { detach: { ...DETACH, maxPerUser: 0 } })), /session limit/);
  assert.equal(assertDetachable(dspec(1, { detach: undefined })), null);
  assert.deepEqual(assertDetachable(dspec(1)), DETACH);
});

test('WP-S S5: the per-user limit holds under concurrent opens (atomic); other users are not counted', async (t) => {
  const dir = tmp(t);
  const { broker } = liveBroker(t, { dir });
  const results = await Promise.allSettled([1, 2, 3].map((n) => broker.openSession(dspec(n), TARGET, () => {})));
  assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'fulfilled', 'rejected']);
  assert.equal(results.find((r) => r.status === 'rejected').reason.code, 'session-limit');
  await broker.openSession(dspec(4, { userId: 'u2' }), TARGET, () => {});
  assert.equal(broker.sessions().filter((r) => r.detachable).length, 3);
});

test('WP-S S1/S2/S5: a client loss detaches (never ends); attach reports what was kept; a new attach takes over', async (t) => {
  const dir = tmp(t);
  const { broker, execs } = liveBroker(t, { dir, header: '{"attached":1,"buffered":5,"dropped":42}\nhello' });
  const first = await broker.openSession(dspec(1), TARGET, () => {});
  first.close();                                   // the client went away
  await tick(); await tick();
  assert.ok(execs.some((e) => e.cmd[1] === 'end' && e.cmd[2] === '1001'), 'the launcher is told: detach (not terminate)');
  assert.ok(!execs.some((e) => e.cmd[1] === 'terminate'));
  const [s] = broker.sessions();
  assert.equal(s.detachable, true);
  assert.ok(s.detachedAt, 'detached, still open');
  const outA = [];
  const a = await broker.attach(SID(1), { cols: 100, rows: 30 }, (_c, d) => outA.push(d.toString()));
  assert.deepEqual(a.attached, { buffered: 5, dropped: 42 });
  assert.equal(outA.join(''), truncationNotice(42) + 'hello', 'the truncation is reported explicitly, then the kept output');
  assert.equal(broker.sessions()[0].detachedAt, undefined);
  let aClosed = false;
  void a.exited.then(() => { aClosed = true; });
  await broker.attach(SID(1), { cols: 100, rows: 30 }, () => {});
  await tick(); await tick();
  assert.ok(aClosed, 'S2: the previous client is let go');
  await assert.rejects(broker.attach(SID(9), { cols: 80, rows: 24 }, () => {}), (e) => e.status === 404);
  assert.equal(broker.sessions().length, 1, 'still one session: attaches never duplicate it');
});

test('WP-S: a shell that exits while attached ends the session at once (the relay says exit, not detached)', async (t) => {
  const dir = tmp(t);
  const { broker, execs } = liveBroker(t, { dir });
  const s = await broker.openSession(dspec(1), TARGET, () => {});
  s.close();
  await tick(); await tick();
  const a = await broker.attach(SID(1), { cols: 80, rows: 24 }, () => {});
  execs.find((e) => e.cmd[1] === 'enter').running = false; // the shell exited: the launcher ends
  a.close();                                                  // and with it the attacher's stream
  await tick(); await tick(); await tick();
  assert.deepEqual(broker.sessions(), [], 'gone before any watch round (DETACH_WATCH_MS)');
  assert.equal(broker.ended()[0].reason, 'exited');
});

test('WP-S S4: a detached session past its idle TTL ends with its whole namespace (terminate, reason ttl)', async (t) => {
  const dir = tmp(t);
  let now = Date.parse('2026-11-30T10:00:00Z');
  const { broker, execs } = liveBroker(t, { dir, now: () => now });
  const s = await broker.openSession(dspec(1), TARGET, () => {});
  s.close();
  await tick(); await tick();
  now += 59_000;
  await broker.checkDetached();
  assert.ok(!execs.some((e) => e.cmd[1] === 'terminate'), 'not before the TTL');
  now += 2_000;
  await broker.checkDetached();
  assert.ok(execs.some((e) => e.cmd[1] === 'terminate' && e.cmd[2] === '1001'), 'terminate: the launcher sweeps the session mount namespace');
  execs.find((e) => e.cmd[1] === 'enter').running = false; // the launcher ended (execs[0] is the reconcile's list)
  await broker.checkDetached();
  assert.deepEqual(broker.sessions(), []);
  assert.equal(broker.ended()[0].reason, 'ttl');
});

test('WP-S S4: unlimited TTL never expires a detached session, and never lifts the count limit', async (t) => {
  const dir = tmp(t);
  let now = Date.parse('2026-11-30T10:00:00Z');
  const { broker, execs } = liveBroker(t, { dir, now: () => now });
  const unlimited = { ...DETACH, idleTtlMs: null, maxPerUser: 1 };
  (await broker.openSession(dspec(1, { detach: unlimited }), TARGET, () => {})).close();
  await tick(); await tick();
  now += 365 * 86_400_000;
  await broker.checkDetached();
  assert.ok(!execs.some((e) => e.cmd[1] === 'terminate'));
  await assert.rejects(broker.openSession(dspec(2, { detach: unlimited }), TARGET, () => {}), (e) => e.code === 'session-limit');
});

test('WP-S N14: after a kernel restart a running detachable session is re-adopted detached (kept by the reap), never client-lost', async (t) => {
  const dir = tmp(t);
  const store = new SessionRecordStore(join(dir, SESSION_BROKER_SUBPATH));
  store.opened(rec(1, { detachable: true, idleTtlMs: null }), { ...FACTS, execId: 'e1' });
  store.opened(rec(2), FACTS);
  const { broker, execs } = liveBroker(t, { dir, list: `101 ${SID(1)}\n102 ${SID(2)}\n` });
  const r = await broker.reconcile();
  assert.deepEqual(r.open.map((s) => [s.sessionId, s.detachable, !!s.detachedAt]), [[SID(1), true, true]]);
  assert.deepEqual(r.ended.map((e) => [e.sessionId, e.reason]), [[SID(2), 'client-lost']]);
  const reap = execs.find((e) => e.cmd[1] === 'reap');
  assert.deepEqual(reap.cmd.slice(2), ['101'], 'the re-adopted launcher is kept; the other is reaped');
});

// @security-test session-detach-ttl
// @security-test session-detach-max
// @security-test session-detach-ring
test('WP-S S4/S5 limits from the security options: defaults 24 h / 16 / 256 KiB; a per-user TTL override up to unlimited', () => {
  assert.deepEqual(detachLimitsOf({}, 'u1'), { idleTtlMs: 86_400_000, maxPerUser: 16, ringBytes: 262_144 });
  const policy = { 'session-detach-ttl': '1h', 'session-detach-ttl@u2': 'unlimited', 'session-detach-max': '4', 'session-detach-ring': '1m' };
  assert.deepEqual(detachLimitsOf(policy, 'u1'), { idleTtlMs: 3_600_000, maxPerUser: 4, ringBytes: 1 << 20 });
  assert.deepEqual(detachLimitsOf(policy, 'u2'), { idleTtlMs: null, maxPerUser: 4, ringBytes: 1 << 20 }, 'unlimited for u2 only; the limits stay');
});

test('WP-S open frames: detach is a terminal jump only; attach names a session only', () => {
  assert.equal(parseSessionOpen({ op: 'open', kind: 'jump', tty: true, detach: true }).detach, true);
  for (const bad of [{ kind: 'exec', argv: ['x'], tty: true, detach: true }, { kind: 'jump', tty: false, detach: true },
    { kind: 'jump', tty: true, detach: true, root: 'x' }, { kind: 'attach', tty: true }, { kind: 'attach', tty: true, session: SID(1), argv: ['sh'] },
    { kind: 'attach', tty: false, session: SID(1) }, { kind: 'jump', tty: true, session: SID(1) }]) {
    assert.throws(() => parseSessionOpen({ op: 'open', ...bad }), undefined, JSON.stringify(bad));
  }
  assert.deepEqual(parseSessionOpen({ op: 'open', kind: 'attach', tty: true, session: SID(1), cols: 100, rows: 30 }),
    { kind: 'attach', session: SID(1), tty: true, cols: 100, rows: 30, env: {} });
});

test('WP-S S1 + re-authorization: only the session\'s own user reattaches, decided again each time; others see 404', async () => {
  const { ExecBridge } = await import('../dist/sessions/ExecBridge.js');
  const open = [{ sessionId: SID(1), instanceId: 'i1', kind: 'user', home: 'private', uid: 1000, userId: 'u1', startedAt: '', detachable: true },
    { sessionId: SID(2), instanceId: 'i1', kind: 'user', home: 'private', uid: 1000, userId: 'u1', startedAt: '' }];
  let ctxUid = 1000;
  const asked = [];
  const attached = [];
  const bridge = new ExecBridge({
    instance: () => ({ instanceId: 'i1' }),
    runner: () => ({ isRunning: () => true, capabilities: () => ({}), openSessions: () => open,
      attachSession: async (sid) => { attached.push(sid); return { attached: { buffered: 0, dropped: 0 } }; } }),
    logs: () => undefined, workloads: () => undefined, sidecars: () => [],
    sessionContext: async (_i, req) => { asked.push(req); return { kind: 'user', uid: ctxUid, userId: req.caller.user.userId }; },
  });
  const frame = (sid) => ({ kind: 'attach', session: sid, tty: true, cols: 80, rows: 24, env: {} });
  const u1 = { user: { userId: 'u1', role: 'member' } };
  await bridge.openSession('i1', frame(SID(1)), () => {}, u1);
  assert.deepEqual(attached, [SID(1)]);
  assert.deepEqual(asked[0], { mode: 'private', caller: u1, attach: SID(1) }, 'every reattach is decided again');
  const owner = { user: { userId: 'owner', role: 'owner' } };
  await assert.rejects(bridge.openSession('i1', frame(SID(1)), () => {}, owner), (e) => e.status === 404, 'the owner never attaches to another user\'s session');
  await assert.rejects(bridge.openSession('i1', frame(SID(2)), () => {}, u1), (e) => e.status === 404, 'a non-detachable session is not attachable');
  await assert.rejects(bridge.openSession('i1', frame(SID(1)), () => {}, { ...u1, root: true }), (e) => e.code === 'not-detachable');
  ctxUid = 1001;
  await assert.rejects(bridge.openSession('i1', frame(SID(1)), () => {}, u1), (e) => e.status === 403, 'an identity change since open refuses');
  assert.equal(attached.length, 1);
});
