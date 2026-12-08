// Regression tests for ContainerRunner.spawn's name pre-clear. Run via:
//   pnpm --filter @aura/core build
//   node --test packages/core/test/container-name-clear.test.mjs
//
// Background: `aura restart app <container app>` 500'd with "Conflict. The
// container name "/aura-<id>" is already in use". App containers run with
// `--rm`; after kill()'s `docker stop` returns, the daemon is still removing
// the old container. spawn's `docker rm -f` then failed with "removal already
// in progress" (swallowed) and `docker run` hit the name conflict.
// clearContainerName must wait out a `removing` container, force-remove other
// leftovers, and never touch a container a live instance is using.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { clearContainerName } from '../dist/app-manager/ContainerRunner.js';

/** Fake docker: `states` is the sequence inspect returns, one per call. */
function fakeDocker(states, { live = () => false } = {}) {
  const calls = { inspect: 0, removed: [], slept: 0 };
  const deps = {
    inspect: async () => {
      const st = states[Math.min(calls.inspect, states.length - 1)];
      calls.inspect++;
      return st;
    },
    remove: async (ref) => { calls.removed.push(ref); },
    sleep: async () => { calls.slept++; },
    isLive: live,
    pollMs: 0,
  };
  return { deps, calls };
}

test('returns at once when the name is free', async () => {
  const { deps, calls } = fakeDocker([null]);
  await clearContainerName('aura-x', deps);
  assert.equal(calls.inspect, 1);
  assert.deepEqual(calls.removed, []);
});

test('waits while the old --rm container is still being removed (the restart race)', async () => {
  const old = { id: 'old123', status: 'removing' };
  const { deps, calls } = fakeDocker([old, old, old, null]);
  await clearContainerName('aura-x', deps);
  assert.equal(calls.inspect, 4);
  // `docker rm -f` on a removing container only errors — don't issue it.
  assert.deepEqual(calls.removed, []);
  assert.equal(calls.slept, 3);
});

test('force-removes an exited leftover and re-checks', async () => {
  const { deps, calls } = fakeDocker([{ id: 'dead1', status: 'exited' }, null]);
  await clearContainerName('aura-x', deps);
  assert.deepEqual(calls.removed, ['dead1']);
  assert.equal(calls.inspect, 2);
});

test('removes an untracked orphan even if still running', async () => {
  const { deps, calls } = fakeDocker([{ id: 'orph', status: 'running' }, { id: 'orph', status: 'removing' }, null]);
  await clearContainerName('aura-x', deps);
  assert.deepEqual(calls.removed, ['orph']);
});

test('a failing rm (removal already in progress) keeps waiting instead of giving up', async () => {
  const { deps, calls } = fakeDocker([{ id: 'a', status: 'exited' }, { id: 'a', status: 'removing' }, null]);
  deps.remove = async (ref) => { calls.removed.push(ref); throw new Error('removal of container a is already in progress'); };
  await clearContainerName('aura-x', deps);
  assert.equal(calls.inspect, 3);
});

test('never removes the container of a live instance', async () => {
  const { deps, calls } = fakeDocker([{ id: 'live1', status: 'running' }], { live: (id) => id === 'live1' });
  await assert.rejects(clearContainerName('aura-x', deps), /in use by live container/);
  assert.deepEqual(calls.removed, []);
});

test('fails clearly when the name never frees up', async () => {
  const { deps } = fakeDocker([{ id: 'stuck', status: 'removing' }]);
  deps.timeoutMs = 0;
  await assert.rejects(clearContainerName('aura-x', deps), /still taken.*state=removing/);
});

test('M6: while the survivors are unknown, a running untracked container is never removed; a dead leftover still is', async () => {
  const running = fakeDocker([{ id: 'surv1', status: 'running' }]);
  running.deps.survivorsUnknown = () => true;
  await assert.rejects(clearContainerName('aura-com.aura.terminal-1', running.deps), /may survive from before the shell restart/);
  assert.deepEqual(running.calls.removed, []);
  const exited = fakeDocker([{ id: 'dead1', status: 'exited' }, null]);
  exited.deps.survivorsUnknown = () => true;
  await clearContainerName('aura-x', exited.deps);
  assert.deepEqual(exited.calls.removed, ['dead1']);
});

// ── D121 F4: only this installation's own container of that instance is removed by name ──
import { runtimeRefusal } from '../dist/index.js';
const OWN = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-8888-4777-8666-555555555555';
const lab = (systemId, logical, kind = 'instance') => ({ 'aura.system-id': systemId, 'aura.managed-by': 'auraos', 'aura.kind': kind, 'aura.logical': logical, 'aura.contract': '1' });
const owner = { systemId: OWN, kind: 'instance', logical: 'io.x.app-1' };

test('F4: an owned exited holder of the same instance is removed by its id', async () => {
  const { deps, calls } = fakeDocker([{ id: 'c1', status: 'exited', labels: lab(OWN, 'io.x.app-1') }, null]);
  await clearContainerName('aura-io.x.app-1', { ...deps, owner });
  assert.deepEqual(calls.removed, ['c1']);
});

for (const [what, labels] of [
  ['another installation\'s container', lab(OTHER, 'io.x.app-1')],
  ['an unlabelled (legacy) container', { 'aura.owner': 'default' }],
  ['a half-labelled container of this systemId', { 'aura.system-id': OWN }],
  ['an owned container of another logical id', lab(OWN, 'io.x.app-2')],
  ['an owned sidecar', { ...lab(OWN, 'io.x.app-1'), 'aura.kind': 'sidecar', 'aura.parent': 'io.x.app-1' }],
]) {
  test(`F4: ${what} holding the name is never removed: D105 runtime-ownership-collision naming it`, async () => {
    const { deps, calls } = fakeDocker([{ id: 'h1', status: 'exited', labels }]);
    await assert.rejects(clearContainerName('aura-io.x.app-1', { ...deps, owner }), (e) => {
      const r = runtimeRefusal(e);
      return r?.code === 'runtime-ownership-collision' && r.category === 'conflict' && r.resource.ref === 'container:h1' && r.resource.name === 'aura-io.x.app-1';
    });
    assert.deepEqual(calls.removed, []);
  });
}

// ── D121 F3: the stop and uninstall sweeps remove only this installation's own containers, by id ──
import { ownedSweepTargets } from '../dist/app-manager/ContainerRunner.js';
import { OWNERSHIP_READ_KEYS, ownershipMetadata } from '../dist/runtimes/ownership.js';

const sweepRow = (id, name, labels, keep = '', service = '') => [id, name, keep, service, ...OWNERSHIP_READ_KEYS.map((k) => labels[k] ?? '')].join('\t');
const child = (systemId, kind, logical, parent, extra = {}) => ownershipMetadata({ systemId, kind, logical, parent, ...extra });

test('F3: the stop sweep (aura.parent) removes owned children of that instance only; kept ones stay', () => {
  const half = child(OWN, 'sidecar', 'io.x.app-1--h', 'io.x.app-1');
  delete half['aura.contract'];
  const out = [
    sweepRow('s1', 'aura-io.x.app-1--db', child(OWN, 'sidecar', 'io.x.app-1--db', 'io.x.app-1')),
    sweepRow('f1', 'aura-port--io.x.app-1--80', child(OWN, 'forwarder', 'io.x.app-1/into-80', 'io.x.app-1')),
    sweepRow('k1', 'aura-io.x.app-1--steel', child(OWN, 'sidecar', 'io.x.app-1--steel', 'io.x.app-1'), '', 'steel'),
    sweepRow('x1', 'aura-io.x.app-1--foreign', child(OTHER, 'sidecar', 'io.x.app-1--foreign', 'io.x.app-1')),
    sweepRow('x2', 'sdk-sibling', { 'aura.parent': 'io.x.app-1' }),
    sweepRow('x3', 'aura-io.x.app-1--h', half),
    sweepRow('x4', 'aura-io.x.app-2--db', child(OWN, 'sidecar', 'io.x.app-2--db', 'io.x.app-2')),
    sweepRow('x5', 'aura-io.x.app-1', lab(OWN, 'io.x.app-1')),
  ].join('\n');
  const t = ownedSweepTargets(out, OWN, {
    kinds: ['sidecar', 'forwarder', 'helper'], match: (l) => l['aura.parent'] === 'io.x.app-1', keep: { services: ['steel'] },
  });
  assert.deepEqual(t.remove.map((r) => r.id), ['s1', 'f1']);
  assert.deepEqual(t.kept, ['aura-io.x.app-1--steel']);
  assert.equal(t.skipped.length, 5, 'foreign, unlabelled, half-labelled, another parent, an instance: never removed');
});

test('F3: the uninstall sweep (aura.app) removes the app\'s owned instances and children, nothing of another installation', () => {
  const out = [
    sweepRow('i1', 'aura-io.x.app', ownershipMetadata({ systemId: OWN, kind: 'instance', logical: 'io.x.app', app: 'io.x.app' })),
    sweepRow('i2', 'aura-io.x.app-2', ownershipMetadata({ systemId: OWN, kind: 'instance', logical: 'io.x.app-2', app: 'io.x.app' })),
    sweepRow('s1', 'aura-io.x.app--db', child(OWN, 'sidecar', 'io.x.app--db', 'io.x.app', { app: 'io.x.app' })),
    sweepRow('x1', 'aura-io.x.app-3', ownershipMetadata({ systemId: OTHER, kind: 'instance', logical: 'io.x.app-3', app: 'io.x.app' })),
    sweepRow('x2', 'aura-io.x.app-4', { 'aura.app': 'io.x.app' }),
    sweepRow('x3', 'aura-build-io.x.app', ownershipMetadata({ systemId: OWN, kind: 'builder', logical: 'build/io.x.app', app: 'io.x.app' })),
  ].join('\n');
  const t = ownedSweepTargets(out, OWN, { kinds: ['instance', 'sidecar', 'forwarder', 'helper'], match: (l) => l['aura.app'] === 'io.x.app' });
  assert.deepEqual(t.remove.map((r) => r.id), ['i1', 'i2', 's1']);
  assert.equal(t.skipped.length, 3);
});

// ── D121 F8: a session's identity is read only from this installation's own container of that instance ──
import { ContainerRunner } from '../dist/app-manager/ContainerRunner.js';
import { deriveScope } from '../dist/runtimes/container/ownership.js';
const ownedBy = { systemId: () => OWN, scope: () => deriveScope(OWN) };

test('F8: openSession refuses a container under the instance name that is not this installation\'s instance', async () => {
  const runner = new ContainerRunner({
    baseRootfs: '/nonexistent', toolchainDir: '/nonexistent', appsDir: '/nonexistent', dataDir: '/nonexistent', osApiBase: 'http://127.0.0.1:3000',
  });
  runner.ownedBy = ownedBy;
  runner.containers.set('io.x.app-1', { containerId: 'c1', appId: 'io.x.app', port: 4001, logTail: null, pid: 0, exitCb: null, expectingKill: false });
  let labels;
  const opened = [];
  runner.sessionBroker = () => ({
    engine: { containerInspect: async () => ({ Id: 'c1', State: { Running: true, Pid: 7 }, Config: { Env: [], Labels: labels } }) },
    broker: { openSession: async (spec, target) => { opened.push(target); return { ok: true }; } },
  });
  for (labels of [lab(OTHER, 'io.x.app-1'), { 'aura.session.identity': 'root' }, lab(OWN, 'io.x.app-2'), { ...lab(OWN, 'io.x.app-1'), 'aura.kind': 'sidecar', 'aura.parent': 'io.x.app-1' }]) {
    await assert.rejects(runner.openSession('io.x.app-1', { argv: ['sh'] }, () => {}), /not this installation's instance/);
  }
  assert.equal(opened.length, 0);
  labels = lab(OWN, 'io.x.app-1');
  await runner.openSession('io.x.app-1', { argv: ['sh'] }, () => {});
  assert.equal(opened.length, 1);
  runner.ownedBy = null;
  // D121 O6: without an identity the instance's (scoped) container name is unknown: refused before any inspect.
  await assert.rejects(runner.openSession('io.x.app-1', { argv: ['sh'] }, () => {}), /no ownership identity/);
});

// ── D121 C10: builders carry this installation's ownership labels; without an identity nothing is built ──
test('C10: build and provision builders are labelled (kind builder, logical build/<app>); no identity -> refused', async () => {
  const runner = new ContainerRunner({
    baseRootfs: '/nonexistent', toolchainDir: '/nonexistent', appsDir: '/nonexistent', dataDir: '/nonexistent', osApiBase: 'http://127.0.0.1:3000',
  });
  Object.assign(runner, { appDataVolume: 'vol', nodeModulesVolume: 'nm' });
  await assert.rejects(runner.buildApp('io.x.app', '/nonexistent'), /no ownership identity/);
  await assert.rejects(runner.provisionApp('io.x.app', '/nonexistent', 'raw'), /no ownership identity/);
  runner.ownedBy = ownedBy;
  const build = runner.buildAppArgs('io.x.app', '/nonexistent');
  for (const l of [`aura.system-id=${OWN}`, 'aura.kind=builder', 'aura.logical=build/io.x.app', 'aura.app=io.x.app']) assert.ok(build.includes(l), l);
  assert.ok(runner.provisionAppArgs('io.x.app', '/nonexistent', 'raw').includes('aura.logical=provision/io.x.app'));
  // D121 O6: builders are named in this installation's physical scope.
  assert.equal(build[build.indexOf('--name') + 1], `aura-${deriveScope(OWN)}-build-io.x.app`);
});

test('D80: a failed or timed-out inspect is asked again, never read as a free name (run 20261208-063314-vm3)', async () => {
  const slow = Object.assign(new Error('Command failed: docker inspect -f {{.Id}} aura-x\n'), { killed: true, signal: 'SIGTERM' });
  let n = 0;
  const calls = { removed: [], slept: 0 };
  const seq = [slow, slow, { id: 'old1', status: 'removing' }, null];
  const deps = {
    inspect: async () => { const v = seq[Math.min(n++, seq.length - 1)]; if (v instanceof Error) throw v; return v; },
    remove: async (ref) => { calls.removed.push(ref); }, sleep: async () => { calls.slept++; }, isLive: () => false, pollMs: 0,
  };
  await clearContainerName('aura-x', deps);
  assert.equal(n, 4);
  assert.equal(calls.slept, 3);
  assert.deepEqual(calls.removed, []);
});

test('D80: an inspect that keeps failing fails the spawn at the deadline, naming why (fail closed)', async () => {
  const slow = Object.assign(new Error('Command failed: docker inspect aura-x\n'), { killed: true });
  let t = 0;
  const realNow = Date.now;
  Date.now = () => realNow() + (t += 1000);
  try {
    await assert.rejects(clearContainerName('aura-x', {
      inspect: async () => { throw slow; }, remove: async () => {}, sleep: async () => {}, isLive: () => false, pollMs: 0, timeoutMs: 5000,
    }), /could not be checked within 5000 ms \(inspect failed: timed out\); nothing was started/);
  } finally { Date.now = realNow; }
});
