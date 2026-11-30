// The lifecycle contract cases (Phase 8 D7; app-manager/lifecycle-types.ts, runtimes/ari.ts
// `RuntimeAdoption`, `RuntimeModule.init`) against the lifecycle engine (LifecycleEngine) over fakes
// of its module ports (catalog, builds, interfaces writer, the late-bound modules) and the reference
// mock runtime: no AppManager, no Valkey. The built-in runtimes are constructed but never called here:
// the engine's runtime list is narrowed to the mock (their scans need a container engine and are not
// this contract's subject).
//
// The D121 seams (coordinator 2026-11-30):
//   (a) adoption uses only `RuntimeAdoption.list()`: the lifecycle adopts exactly the survivors the
//       runtime lists (owned survivors only; the runtime decides ownership), with no name, prefix or
//       env filter of its own; a failed scan (null) leaves the survivors unknown;
//   (b) the boot reconciliation order: every runtime's init() first (the O4 guard slot, inert today),
//       then adoption, then reconcileSurvivors, the tokenless survivors and the sidecar reconcile.
// Run via: node tools/run-tests.mjs --only=core

import { after, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LifecycleEngine } from '../../dist/app-manager/LifecycleEngine.js';
import { mockProvider } from '../ari-conformance/mock.mjs';
import { createInstanceRestart } from '../../dist/app-manager/restart.js';
import { OsEventBus } from '../../dist/ipc/OsEventBus.js';

// The cases call `test()` here (not the harness's caseFactory), so the runner attributes them to this file.
const contractCase = (_key, title, fn) => test(`[lifecycle contract] ${title}`, fn);
const ROOT = mkdtempSync(join(tmpdir(), 'aura-lifecycle-contract-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));

/** A lifecycle engine over fakes of its ports, whose runtimes are exactly `runtimes`. */
function engineOver(runtimes) {
  const dataDir = mkdtempSync(join(ROOT, 'e-'));
  const registry = { getById: () => undefined, getAll: () => [], getScopeId: () => undefined };
  const engine = new LifecycleEngine({ appsDir: join(dataDir, 'apps'), dataDir, baseRootfs: dataDir, toolchainDir: join(dataDir, 'tc'), runtimes }, {
    catalog: {
      registry, hostsReady: async () => true, isEnabled: () => true, installationIdOf: async () => null, appGrantBinding: async () => ({}),
      sourceModeOf: () => null, effectiveManifest: () => undefined, pullCredentialFor: async () => null,
    },
    scopeRegistry: { getById: () => ({ dataDir }), getAll: () => [] },
    builds: { provisionApp: async () => ({}), provisionInBuilder: async () => ({}), ensureProductionBuild: async () => ({}) },
    interfaceWriter: { registerInstance() {}, unregisterInstance() {}, reconcile() {} },
    late: () => ({
      setup: null,
      activities: { purgeActivitiesOfInstance() {}, forgetInstance() {}, pruneOrphanActivities() {} },
      supervisor: { skipBlocked: () => false, scheduleRefill() {} },
      sessions: { installationRunAs: async () => null, appHomeOf: async () => null, instanceContext: async () => ({ env: {}, known: new Set() }) },
    }),
  });
  engine.runtimes.list = () => [...runtimes];
  return engine;
}

const survivor = (instanceId, extra = {}) => ({ instanceId, appId: instanceId.replace(/-\d+$/, ''), port: 0, ref: `urn:test:${instanceId}`, tokenNonce: `n-${instanceId}`, ...extra });

contractCase('adopt-listed-only', 'adoption: exactly the survivors RuntimeAdoption.list() returns become instances (owned-only contract)', async () => {
  const mock = mockProvider();
  // The runtime decides ownership: whatever it lists is this installation's, whatever the name looks like.
  const owned = [survivor('org.owned.app-1'), survivor('org.owned.app-2'), survivor('com.example.single'), survivor('aura-shell-lookalike-3')];
  mock.adoption.list = async () => owned.map((s) => ({ ...s }));
  const engine = engineOver([mock]);
  assert.equal(await engine['adoptOrphans'](), true, 'a complete scan');
  assert.deepEqual(engine.getAllInstances().map((i) => i.instanceId).sort(), owned.map((s) => s.instanceId).sort());
  for (const i of engine.getAllInstances()) assert.equal(i.sandbox, 'mock', `${i.instanceId}: latched to the runtime that listed it`);
});

contractCase('adopt-nothing-else', 'adoption: nothing the runtime did not list is adopted (an empty list adopts nothing)', async () => {
  const mock = mockProvider();
  mock.adoption.list = async () => [];
  const engine = engineOver([mock]);
  assert.equal(await engine['adoptOrphans'](), true);
  assert.deepEqual(engine.getAllInstances(), []);
});

contractCase('adopt-unknown', 'adoption: a failed scan (null) is unknown, not absent: nothing adopted, adoption pending, no survivor reconcile', async () => {
  const mock = mockProvider();
  mock.adoption.list = async () => null;
  const engine = engineOver([mock]);
  const calls = [];
  engine.reconcileSurvivors = async () => { calls.push('reconcileSurvivors'); };
  engine.stopTokenlessSurvivors = async () => { calls.push('stopTokenlessSurvivors'); };
  engine.syncSidecars = async (g) => { calls.push(`syncSidecars(${g})`); };
  await engine.bootAdopt();
  assert.deepEqual(engine.getAllInstances(), []);
  assert.equal(engine.adoptionPending, true);
  assert.deepEqual(calls, ['stopTokenlessSurvivors', 'syncSidecars(1)']);
});

contractCase('adopt-no-name-logic', 'adoption: the lifecycle has no name, prefix or env identity of its own (D121: the runtime decides)', () => {
  const src = readFileSync(new URL('../../src/app-manager/LifecycleEngine.ts', import.meta.url), 'utf8');
  const body = src.slice(src.indexOf('  private async adoptOrphans(): Promise<boolean> {'), src.indexOf('  private async reconcileSurvivors(): Promise<void> {'));
  assert.ok(body.length > 0, 'adoptOrphans/adoptFrom found');
  assert.match(body, /await module\.adoption\.list\(\)/);
  assert.doesNotMatch(body, /startsWith\(\s*['"`]aura-|['"`]aura-shell['"`]|process\.env/);
  const ari = readFileSync(new URL('../../src/runtimes/ari.ts', import.meta.url), 'utf8');
  assert.match(ari, /owned survivors only/, 'RuntimeAdoption.list() is documented owned-only');
});

contractCase('boot-order', 'boot: every runtime\'s init() first, then adoption, then reconcileSurvivors, the tokenless survivors, the sidecars', async () => {
  const mock = mockProvider();
  const order = [];
  mock.init = async () => { order.push('init'); };
  mock.adoption.list = async () => { order.push('adoption.list'); return []; };
  const engine = engineOver([mock]);
  engine.reconcileSurvivors = async () => { order.push('reconcileSurvivors'); };
  engine.stopTokenlessSurvivors = async () => { order.push('stopTokenlessSurvivors'); };
  engine.syncSidecars = async (g) => { order.push(`syncSidecars(${g})`); };
  await engine.bootAdopt();
  assert.deepEqual(order, ['init', 'adoption.list', 'reconcileSurvivors', 'stopTokenlessSurvivors', 'syncSidecars(1)']);
});

contractCase('boot-init-inert', 'boot: a failing runtime init() is logged and never holds adoption (the O4 slot is inert today)', async () => {
  const mock = mockProvider();
  const order = [];
  mock.init = async () => { order.push('init'); throw new Error('init refused'); };
  mock.adoption.list = async () => { order.push('adoption.list'); return [survivor('org.owned.app-1')]; };
  const engine = engineOver([mock]);
  engine.reconcileSurvivors = async () => { order.push('reconcileSurvivors'); };
  engine.stopTokenlessSurvivors = async () => {};
  engine.syncSidecars = async () => {};
  await engine.bootAdopt();
  assert.deepEqual(order, ['init', 'adoption.list', 'reconcileSurvivors']);
  assert.ok(engine.getInstance('org.owned.app-1'));
  assert.equal(engine.adoptionPending, false);
});

// ── restart (D7: InstanceRestart, moved from the shell's lib/appRestart.ts) ─────────────────────

/** A restart over fakes: one app with `instances`, a `multi` activity manifest, the calls in order. */
function restartOver({ placement = true, startFails = false, instances = [{ instanceId: 'io.ex.a-1', appId: 'io.ex.a', owner: 'u1', inPool: false }] } = {}) {
  const order = [];
  const acts = [{ activityId: 'io.ex.a-1#a1', instanceId: 'io.ex.a-1', path: '/doc', title: 'Doc', createdAt: new Date(0).toISOString() }];
  let n = 0;
  const ports = {
    getManifest: (appId) => (appId === 'io.ex.a' ? { id: appId, activityMode: 'multi', componentType: 'activity' } : undefined),
    getInstancesByApp: () => instances,
    stop: async (id) => { order.push(`stop ${id}`); },
    stopAll: async (appId) => { order.push(`stopAll ${appId}`); },
    start: async (appId, o) => { order.push(`start ${appId} ${o.userId}`); if (startFails) throw new Error('no start'); return 'io.ex.a-2'; },
    getActivitiesByInstance: (id) => acts.filter((a) => a.instanceId === id),
    openActivity: async (id) => { order.push(`open ${id}`); return { activityId: `${id}#a${++n}`, instanceId: id, path: '/' }; },
    localOwnerId: () => 'owner',
    placement: placement ? {
      snapshot: async (userId, viewIds) => { order.push(`snapshot ${userId} ${viewIds.join(',')}`); return { snap: true }; },
      place: async (userId, restored, dropped, snap) => { order.push(`place ${userId} ${restored.map((r) => `${r.from}>${r.to}`).join(',')} ${snap?.snap}`); return true; },
    } : null,
  };
  const events = (name) => (e) => order.push(`${name} ${e.appId}`);
  const on = { restarting: events('app:restarting'), restarted: events('app:restarted'), failed: events('app:restartFailed') };
  OsEventBus.on('app:restarting', on.restarting);
  OsEventBus.on('app:restarted', on.restarted);
  OsEventBus.on('app:restartFailed', on.failed);
  const off = () => { OsEventBus.off('app:restarting', on.restarting); OsEventBus.off('app:restarted', on.restarted); OsEventBus.off('app:restartFailed', on.failed); };
  return { restart: createInstanceRestart(ports), order, off };
}

contractCase('restart-order', 'restart: placement snapshot, app:restarting, stop, start, activities re-opened, placed, app:restarted; placed again 3 s later', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const r = restartOver();
  try {
    const result = await r.restart.restart('io.ex.a');
    assert.deepEqual(r.order, [
      'snapshot u1 io.ex.a-1#a1', 'app:restarting io.ex.a', 'stopAll io.ex.a', 'start io.ex.a u1', 'open io.ex.a-2',
      'place u1 io.ex.a-1#a1>io.ex.a-2#a1 true', 'app:restarted io.ex.a',
    ]);
    assert.equal(result.instanceId, 'io.ex.a-2');
    assert.equal(result.workspacesUpdated, true);
    assert.deepEqual(result.restored.map((x) => [x.from, x.to, x.path, x.title]), [['io.ex.a-1#a1', 'io.ex.a-2#a1', '/doc', 'Doc']]);
    mock.timers.tick(3_000);
    await new Promise((res) => setImmediate(res));
    assert.equal(r.order.at(-1), 'place u1 io.ex.a-1#a1>io.ex.a-2#a1 true', 'the 3 s re-place');
  } finally { r.off(); mock.timers.reset(); }
});

contractCase('restart-no-placement', 'restart: without the Web Shell placement (server) nothing is placed, the rest unchanged', async () => {
  const r = restartOver({ placement: false });
  try {
    const result = await r.restart.restart('io.ex.a');
    assert.deepEqual(r.order, ['app:restarting io.ex.a', 'stopAll io.ex.a', 'start io.ex.a u1', 'open io.ex.a-2', 'app:restarted io.ex.a']);
    assert.equal(result.workspacesUpdated, false);
  } finally { r.off(); }
});

contractCase('restart-failed', 'restart: a failed start emits app:restartFailed and rejects; nothing placed', async () => {
  const r = restartOver({ startFails: true });
  try {
    await assert.rejects(r.restart.restart('io.ex.a'), /no start/);
    assert.deepEqual(r.order, ['snapshot u1 io.ex.a-1#a1', 'app:restarting io.ex.a', 'stopAll io.ex.a', 'start io.ex.a u1', 'app:restartFailed io.ex.a']);
  } finally { r.off(); }
});

contractCase('restart-unknown-app', 'restart: an unknown app is refused before anything happens', async () => {
  const r = restartOver();
  try {
    await assert.rejects(r.restart.restart('io.ex.none'), /App not found: io\.ex\.none/);
    assert.deepEqual(r.order, []);
  } finally { r.off(); }
});

contractCase('restart-per-user', 'restart: several users\' instances are never merged: each restarts into its own instance, the local owner first; pool members stop and refill', async () => {
  // 5-main VM finding (was the shell's test/app-restart-users.test.ts): merging handed every window to the first owner.
  const r = restartOver({ placement: false, instances: [
    { instanceId: 'io.ex.a-1', appId: 'io.ex.a', owner: 'member', inPool: false },
    { instanceId: 'io.ex.a-3', appId: 'io.ex.a', owner: 'owner', inPool: false },
    { instanceId: 'io.ex.a-9', appId: 'io.ex.a', inPool: true },
  ] });
  try {
    const result = await r.restart.restart('io.ex.a');
    assert.equal(result.userId, 'owner');
    assert.equal(result.others?.[0]?.userId, 'member');
    assert.deepEqual(result.oldInstanceIds, ['io.ex.a-3'], 'the owner\'s own old instance only');
    assert.deepEqual(result.others?.[0]?.oldInstanceIds, ['io.ex.a-1']);
    assert.ok(!r.order.some((x) => x.startsWith('stopAll')), 'never stopAll: it would merge every user');
    assert.deepEqual(r.order.filter((x) => x.startsWith('st')), ['stop io.ex.a-9', 'stop io.ex.a-3', 'start io.ex.a owner', 'stop io.ex.a-1', 'start io.ex.a member']);
  } finally { r.off(); }
});
