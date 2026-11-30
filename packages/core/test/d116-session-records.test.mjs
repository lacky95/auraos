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
    dir, brokerState: () => `true session-broker b1 t1`,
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
  const { broker, execs, docker } = fakeBroker(t, { dir, brokerState: () => 'true session-broker b1 t1' });
  assert.deepEqual(await broker.reconcile(), { open: [], ended: [] });
  assert.deepEqual([execs, docker], [[], []]);
});

const containerModule = () => containerRuntime(Object.assign({
  capabilities: (s) => ContainerRunner.prototype.capabilities.call({}, s), toolsDir: () => '/x', getHost: () => null, getPort: () => null,
}), { toolsMode: () => 'hardlink' });
const prootModule = () => prootRuntime({
  capabilities: (s) => ProotRunner.prototype.capabilities.call({}, s), toolsDir: () => '/x', getHost: () => null, getPort: () => null,
}, { baseRootfs: tmpdir(), env: { AURA_USE_PROOT: 'true' } });

test('features (N13/N14): container terminate supported, reconcile conditional with L1/L4 prerequisites, detach unsupported (no attach yet); PRoot all unsupported (L3)', () => {
  const c = Object.fromEntries(moduleFeatures(containerModule(), {}).filter((f) => f.id.startsWith('sessions.')).map((f) => [f.id, f]));
  assert.deepEqual(c['sessions.terminate'], { id: 'sessions.terminate', support: 'supported' });
  assert.deepEqual(c['sessions.reconcile'], { id: 'sessions.reconcile', support: 'conditional', prerequisites: ['broker-running', 'app-container-running', 'engine-live'] });
  assert.deepEqual(c['sessions.detach'], { id: 'sessions.detach', support: 'unsupported' });
  const p = moduleFeatures(prootModule(), { placement: 'master' }).filter((f) => f.id.startsWith('sessions.'));
  assert.deepEqual(p.map((f) => f.support), ['unsupported', 'unsupported', 'unsupported']);
});

test('gate (N14): a detachable session is refused up front where detach is missing (D105 shape, no downgrade); PRoot refuses every session guarantee', () => {
  const c = containerModule();
  requireSessionFeatures(c, {}, ['sessions.terminate']);
  assert.throws(() => requireSessionFeatures(c, {}, ['sessions.terminate', 'sessions.detach', 'sessions.reconcile']), (e) => {
    assert.equal(e.code, 'feature-unsupported');
    assert.deepEqual(runtimeRefusal(e).missing, ['sessions.detach']);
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
