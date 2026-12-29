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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

contractCase('gc-boundaries', 'D121 O10 (OQ-2): collectGarbage runs each runtime gc once with the cause and the required instances; nothing while adoption is pending', async () => {
  const module = mockProvider();
  const calls = [];
  module.ownership = { ...(module.ownership ?? {}), gc: async (req) => { calls.push(req); return { planId: 'p', runtime: module.descriptor.id, systemId: 's', guard: 'ok', cause: req.cause, items: [], refused: null }; } };
  const engine = engineOver([module]);
  for (const cause of ['reconcile', 'uninstall', 'build-failed', 'update-accepted']) await engine.collectGarbage(cause, cause === 'update-accepted' ? ['journal:x'] : []);
  assert.deepEqual(calls.map((c) => c.cause), ['reconcile', 'uninstall', 'build-failed', 'update-accepted']);
  assert.deepEqual(calls[0].instanceIds, []);
  assert.deepEqual(calls[3].refs, ['journal:x']);
  assert.ok(calls.every((c) => c.retention && typeof c.retention === 'object'), 'retention from the settings (defaults)');
  engine.adoptionPending = true;
  await engine.collectGarbage('reconcile');
  assert.equal(calls.length, 4, 'survivors unknown: no GC');
});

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
  const reloads = [];
  const acts = [{ activityId: 'io.ex.a-1#a1', instanceId: 'io.ex.a-1', path: '/doc', title: 'Doc', createdAt: new Date(0).toISOString() }];
  let n = 0;
  const ports = {
    getManifest: (appId) => (appId === 'io.ex.a' ? { id: appId, activityMode: 'multi', componentType: 'activity' } : undefined),
    getInstancesByApp: () => instances,
    // The manifest is re-read before anything stops.
    reloadManifest: (appId) => { reloads.push([appId, order.length]); },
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
  return { restart: createInstanceRestart(ports), order, reloads, off };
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
    assert.deepEqual(r.reloads, [['io.ex.a', 0]], 'the edited manifest is re-read once, before anything stops');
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

// ── exit paths (owner requirement 2026-11-30: a crash loop leaks nothing) ─────────────────────────
// The real lifecycle engine and its real PortAllocator over a ONE-port range, a runtime module whose
// runner forgets an exited process before it calls back (as ContainerRunner.handleExit does), and
// recorders for what an instance acquires while it runs. Every cycle ends one of four ways: the runtime
// reports the exit; the process vanishes and the reconciler finds it dead; the process exits during the
// start hooks (before the exit watch); a start hook fails while the process still runs. After each, the
// port, token, registrations, binds, forwarders and sidecars are back; once the record goes, its tools
// dir, mount root, build copy and App Host slot too. A single leaked port fails the next start.

const EXIT_APP = 'io.e2e.crashy';
const EXIT_KINDS = ['runtime-exit', 'reconciler-dead', 'exit-during-start', 'start-hook-fails'];
const EXIT_CYCLES = 30; // per kind and instance mode: 120 exits each

/** A port the host does not use now: the allocator's whole range. */
async function freePort() {
  const { createServer } = await import('node:net');
  return new Promise((res, rej) => {
    const s = createServer();
    s.once('error', rej);
    s.listen({ port: 0, host: '0.0.0.0', exclusive: true }, () => { const { port } = s.address(); s.close(() => res(port)); });
  });
}

/** The mock runtime with a runner that forgets an exited process before it calls back, and its per-instance dirs. */
function exitRuntime(dataDir, buildSnapshotDir) {
  const module = mockProvider();
  const running = new Map(); // instanceId → { port }
  const exits = new Map();   // instanceId → [cb]
  const sidecars = new Set(); // `${instanceId}/db`: what the app started next to itself
  const reap = (id) => { let n = 0; for (const s of [...sidecars]) if (s.startsWith(`${id}/`)) { sidecars.delete(s); n++; } return n; };
  const dirs = (id) => [join(dataDir, 'aura', 'runtime', id, 'tools'), join(dataDir, 'aura', 'mounts', id), buildSnapshotDir(dataDir, id)];
  const rt = {
    failIn: null,  // a start hook that fails while the process runs
    exitIn: null,  // a start hook during which the process exits
    /** The process exits: the runner forgets it first, then calls back (ContainerRunner.handleExit). */
    exit(id, code) {
      if (!running.delete(id)) return false;
      const cbs = exits.get(id) ?? [];
      exits.delete(id);
      for (const cb of cbs) cb(code);
      return true;
    },
    /** The process is gone and nothing calls back (the reconciler's case). */
    vanish(id) { running.delete(id); exits.delete(id); },
    running, sidecars, dirs,
  };
  module.runner = {
    ...module.runner,
    getHost: (id) => (running.has(id) ? 'mock.invalid' : null),
    getPort: (id) => running.get(id)?.port ?? null,
    isRunning: (id) => running.has(id),
    onExit: (id, cb) => { if (running.has(id)) exits.set(id, [...(exits.get(id) ?? []), cb]); },
    spawn: async (id, _appId, port, _m, ctx) => {
      assert.ok(ctx?.instanceToken?.token, 'a workload token (D89)');
      running.set(id, { port });
      for (const d of dirs(id)) mkdirSync(d, { recursive: true });
      sidecars.add(`${id}/db`);
      return 4242;
    },
    lifecycleStatus: () => null,
    callLifecycle: async (id, hook) => {
      if (rt.exitIn === hook) rt.exit(id, 1);
      if (!running.has(id)) throw new Error(`${id} is not running; ${hook} not sent`);
      if (rt.failIn === hook) throw new Error(`${hook} answered 500`);
    },
    callOptionalLifecycle: async () => null,
    // A kill takes the app's own sidecars with it (ContainerRunner.reapSiblingsOf).
    kill: async (id) => { running.delete(id); exits.delete(id); reap(id); },
    forceKill: (id) => { const had = running.delete(id); exits.delete(id); if (had) reap(id); return had; },
    clearToolsDir: (id) => rmSync(dirs(id)[0], { recursive: true, force: true }),
    clearMountRoot: (id) => rmSync(dirs(id)[1], { recursive: true, force: true }),
  };
  module.workloads = { ...module.workloads, removeOf: (id) => reap(id) };
  return { module, rt };
}

/** What a running instance holds outside the runtime: a set per kind, filled at start, emptied by a release. */
function holdings() {
  const h = { binds: new Set(), forwarders: new Set(), osSidecars: new Set(), interfaces: new Set(), slots: new Set() };
  return {
    h,
    mounts: { reapply: async (id) => { h.binds.add(id); return { restored: 1, failed: 0 }; }, removeAll: (id) => h.binds.delete(id), forget: (id) => h.binds.delete(id), dataConsumers: () => [] },
    portExpose: { reapply: async (id) => { h.forwarders.add(id); return { restored: 1, failed: 0 }; }, removeAll: (id) => h.forwarders.delete(id), closeUnpermitted: () => {} },
    osSidecars: { removeAll: (id) => h.osSidecars.delete(id), forget: (id) => h.osSidecars.delete(id) },
    interfaceWriter: { registerInstance: (i) => h.interfaces.add(i.instanceId), unregisterInstance: (i) => h.interfaces.delete(i.instanceId), reconcile: () => ({ dropped: 0, restored: 0 }) },
    lifecycle: {
      claimSlot: async (_a, _s, id) => { h.slots.add(id); },
      releaseSlot: (_a, _s, id) => { h.slots.delete(id); return Promise.resolve(); },
      releaseDeadSlots: async () => {},
    },
  };
}

async function exitEngine(mode, { endpoints, permissions = [] } = {}) {
  const { AppManifestSchema } = await import('../../dist/types/manifest.js');
  const { buildSnapshotDir } = await import('../../dist/builds/appBuild.js');
  const dataDir = mkdtempSync(join(ROOT, 'exit-'));
  const port = await freePort();
  const { module, rt } = exitRuntime(dataDir, buildSnapshotDir);
  const held = holdings();
  const manifest = { ...AppManifestSchema.parse({ id: EXIT_APP, name: 'Crashy', version: '1.0.0', instanceMode: mode, permissions }), appDir: join(dataDir, 'app'), scopeId: 'user' };
  const registry = { getById: (id) => (id === EXIT_APP ? manifest : undefined), getAll: () => [manifest], getScopeId: () => 'user' };
  const engine = new LifecycleEngine({
    appsDir: join(dataDir, 'apps'), dataDir, baseRootfs: dataDir, toolchainDir: join(dataDir, 'tc'), runtimes: [module],
    portStart: port, portEnd: port,
    identities: { identityFor: async () => ({ uid: 0, gid: 0, range: 'root' }) },
    homes: { resolve: async () => null },
    context: {}, infraView: async () => null,
    appHosts: () => ({ lifecycle: held.lifecycle }),
  }, {
    catalog: {
      registry, hostsReady: async () => true, isEnabled: () => true, installationIdOf: async () => 'i-crashy', appGrantBinding: async () => ({}),
      sourceModeOf: () => null, effectiveManifest: () => manifest, pullCredentialFor: async () => null,
    },
    scopeRegistry: { getById: () => ({ dataDir }), getAll: () => [] },
    builds: { provisionApp: async () => ({ ok: true }), provisionInBuilder: async () => ({}), ensureProductionBuild: async () => ({}) },
    interfaceWriter: held.interfaceWriter,
    late: () => ({
      setup: null,
      activities: { purgeActivitiesOfInstance() {}, forgetInstance() {}, pruneOrphanActivities() {} },
      supervisor: { skipBlocked: () => false, scheduleRefill() {} },
      sessions: { installationRunAs: async () => ({ installationId: 'i-crashy', runAs: 'root' }), appHomeOf: async () => null, instanceContext: async () => ({ env: {}, known: new Set() }) },
    }),
  });
  engine.runtimes.list = () => [module];
  engine.resolveRuntime = async () => ({ runtime: 'mock', source: 'manifest', module, capabilities: module.capabilities(), settings: {}, installationId: 'i-crashy' });
  engine.mounts = held.mounts;
  // The engine's own port manager over a recorder, when a case brings one (the mock runtime exposes no ports).
  if (endpoints) Object.assign(engine.portExpose.opts, { endpoints, runner: { isRunning: (id) => rt.running.has(id) } });
  else engine.portExpose = held.portExpose;
  engine.osSidecars = held.osSidecars;
  // The app starts an OS sidecar while it runs (SidecarManager's live view).
  const spawn = module.runner.spawn;
  module.runner.spawn = async (id, ...rest) => { const pid = await spawn(id, ...rest); held.h.osSidecars.add(id); return pid; };
  return { engine, rt, held, port, dataDir, manifest };
}

/** Nothing of `id`'s run is held any more (its record may stay, in `error`, without a port). */
function assertReleased(t, id, why) {
  const { engine, rt, held } = t;
  assert.equal(engine.ports.isInUse(t.port), false, `${why}: the port is back`);
  assert.equal(rt.running.has(id), false, `${why}: no process left`);
  assert.equal(engine.getRecord(id)?.port ?? null, null, `${why}: the record holds no port`);
  assert.deepEqual([...engine.tokens.nonces.keys()].filter((k) => k === id || k.startsWith(`${id}--`)), [], `${why}: its token stops verifying`);
  for (const kind of ['binds', 'forwarders', 'osSidecars', 'interfaces']) assert.equal(held.h[kind].has(id), false, `${why}: ${kind} released`);
  assert.deepEqual([...rt.sidecars].filter((s) => s.startsWith(`${id}/`)), [], `${why}: its app sidecars reaped`);
  assert.equal(engine.providers.list().some((p) => p.instanceId === id), false, `${why}: no content provider`);
}

/** The record is gone and with it everything that lives as long as the record. */
function assertDropped(t, id, why) {
  assert.equal(t.engine.getRecord(id), undefined, `${why}: the record is gone`);
  for (const d of t.rt.dirs(id)) assert.equal(existsSync(d), false, `${why}: ${d} cleared`);
  assert.equal(t.held.h.slots.has(id), false, `${why}: App Host slot released`);
  assert.equal(t.engine.fsm.states.has(id), false, `${why}: no FSM entry`);
}

/** One cycle: start, then end the run the `kind` way. Resolves to the instance id. */
async function crashCycle(t, kind) {
  const { engine, rt } = t;
  if (kind === 'exit-during-start' || kind === 'start-hook-fails') {
    if (kind === 'exit-during-start') rt.exitIn = 'onStart'; else rt.failIn = 'onResume';
    const before = new Set(engine.getAllInstances().map((i) => i.instanceId));
    try { await assert.rejects(engine.start(EXIT_APP), kind === 'exit-during-start' ? /not running; onStart not sent/ : /onResume answered 500/); }
    finally { rt.exitIn = rt.failIn = null; }
    const id = engine.getAllInstances().map((i) => i.instanceId).find((x) => !before.has(x)) ?? EXIT_APP;
    assert.equal(engine.getRecord(id)?.state, 'error', `${kind}: the failed start is an error`);
    return id;
  }
  const id = await engine.start(EXIT_APP);
  const inst = engine.getRecord(id);
  assert.equal(inst.state, 'resumed');
  assert.equal(inst.port, t.port, 'the one port of the range');
  assert.ok(t.held.h.binds.has(id) && t.held.h.forwarders.has(id) && t.held.h.osSidecars.has(id) && t.held.h.interfaces.has(id) && t.held.h.slots.has(id), 'the run holds its resources');
  if (kind === 'runtime-exit') {
    assert.equal(rt.exit(id, 1), true);
  } else {
    rt.vanish(id);
    await engine.reconcileInstances();
  }
  assert.equal(engine.getRecord(id)?.state, 'error');
  return id;
}

/** The reconciler drops a dead record once its grace is over. */
async function dropAfterGrace(engine, id) {
  const rec = engine.getRecord(id);
  if (rec) rec.lastTransitionAt = new Date(0);
  await engine.reconcileInstances();
}

contractCase('restart-keeps-mount-declarations', 'a restart stop detaches the binds but keeps the mount declarations (reapply restores them); any other stop forgets them', async () => {
  const t = await exitEngine('single');
  const calls = [];
  const real = t.engine.mounts;
  t.engine.mounts = new Proxy(real, { get: (o, k) => {
    if (k === 'removeAll' || k === 'forget') return (id) => { calls.push([k, id]); return o[k](id); };
    const v = o[k]; return typeof v === 'function' ? v.bind(o) : v;
  } });
  const log = console.log; const warn = console.warn; console.log = console.warn = () => {};
  try {
    const a = await t.engine.start(EXIT_APP);
    await t.engine.stop(a, { reason: 'restart' });
    assert.deepEqual(calls, [['removeAll', a]], 'restart: binds detached, declarations kept');
    calls.length = 0;
    const b = await t.engine.start(EXIT_APP);
    await t.engine.stop(b);
    assert.deepEqual(calls, [['forget', b]], 'a user stop forgets');
  } finally { console.log = log; console.warn = warn; }
});

contractCase('port-replay-permission', 'a start restores saved port exposures only while the app holds apps.port', async () => {
  const live = [];
  const endpoints = {
    list: () => [...live],
    expose: async (e) => { live.push({ ...e, containerName: e.id }); return live.at(-1); },
    remove: (name) => { live.splice(live.findIndex((e) => e.containerName === name), 1); },
  };
  const t = await exitEngine('single', { endpoints, permissions: ['apps.port'] });
  const state = join(t.dataDir, 'aura', 'ports', '.state');
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, `${EXIT_APP}.json`), JSON.stringify([
    { kind: 'into', sourceAppId: 'com.x.db', sourcePort: 5432, sticky: true },
    { kind: 'host', sourceAppId: EXIT_APP, sourcePort: 80, port: 8080, bindAddr: '0.0.0.0', sticky: true },
  ]));
  const own = t.engine.portExpose.opts.resolveRunningInstance;
  t.engine.portExpose.opts.resolveRunningInstance = (id) => (id === 'com.x.db' ? { instanceId: id } : own(id));
  const warnings = [];
  const log = console.log; const warn = console.warn; console.log = () => {}; console.warn = (m) => warnings.push(String(m));
  try {
    const id = await t.engine.start(EXIT_APP);
    assert.deepEqual(live.map((e) => e.id), ['into-5432'], 'held: restored; its own host exposure stays closed');
    await t.engine.stop(id);
    assert.deepEqual(live, []);
    const again = await t.engine.start(EXIT_APP);
    assert.equal(live.length, 1);
    t.manifest.permissions = []; // by whatever way: the engine reads the effective manifest
    await t.engine.reconcileInstances();
    assert.deepEqual(live, [], 'lost while it runs: closed at the next heartbeat');
    await t.engine.stop(again);
    await t.engine.start(EXIT_APP);
    assert.deepEqual(live, [], 'revoked: not restored');
    assert.ok(warnings.some((m) => /not restoring into-5432/.test(m)), 'and said so');
  } finally { console.log = log; console.warn = warn; }
});

for (const mode of ['single', 'multi']) {
  contractCase(`exit-cycles-${mode}`, `exit paths (${mode}): ${EXIT_CYCLES} cycles of each exit kind over a one-port range release the port and every per-instance resource; the next start succeeds`, async () => {
    const t = await exitEngine(mode);
    const err = console.error; const warn = console.warn; const log = console.log;
    console.error = console.warn = console.log = () => {};
    const seen = new Set();
    try {
      for (let cycle = 0; cycle < EXIT_CYCLES; cycle++) {
        for (const kind of EXIT_KINDS) {
          const why = `${mode} cycle ${cycle + 1} ${kind}`;
          const id = await crashCycle(t, kind);
          seen.add(id);
          assertReleased(t, id, why);
          if (mode === 'multi') {
            // A multi-instance app never reuses the id: the dead record and what lives with it must go.
            await dropAfterGrace(t.engine, id);
            assertDropped(t, id, why);
          }
        }
      }
      assert.equal(seen.size, mode === 'single' ? 1 : EXIT_CYCLES * EXIT_KINDS.length, 'instance ids: the one, or a new one per start');
      // Later starts still succeed, on the same one port, and a stop then leaves nothing.
      const id = await t.engine.start(EXIT_APP);
      assert.equal(t.engine.getRecord(id).state, 'resumed');
      assert.equal(t.engine.getRecord(id).port, t.port);
      await t.engine.stop(id);
      assertReleased(t, id, `${mode} final stop`);
      assertDropped(t, id, `${mode} final stop`);
      // A crashed single instance that does not come back: the reconciler drops it like a stop.
      const last = await crashCycle(t, 'runtime-exit');
      await dropAfterGrace(t.engine, last);
      assertDropped(t, last, `${mode} last crash, dropped`);
      assert.deepEqual(t.engine.getAllInstances(), [], 'no record left');
      assert.equal(t.engine.tokens.nonces.size, 0, 'no token left');
      for (const kind of ['binds', 'forwarders', 'osSidecars', 'interfaces', 'slots']) assert.equal(t.held.h[kind].size, 0, `no ${kind} left`);
      assert.equal(t.rt.sidecars.size, 0, 'no app sidecar left');
      assert.equal(t.rt.running.size, 0, 'no process left');
    } finally { console.error = err; console.warn = warn; console.log = log; }
  });
}

contractCase('exit-paths-shared', 'exit paths: the runtime exit, the reconciler\'s dead process and a failed start release through one helper (releaseExited); stop, forceKill and the dead-record drop through dropRecord', () => {
  const src = readFileSync(new URL('../../src/app-manager/LifecycleEngine.ts', import.meta.url), 'utf8');
  const body = (from, to) => { const a = src.indexOf(from); const b = src.indexOf(to, a + from.length); assert.ok(a >= 0 && b > a, `${from} found`); return src.slice(a, b); };
  assert.match(body('  private handleUnexpectedExit(', '\n  }\n'), /this\.releaseExited\(/);
  assert.match(body('  async reconcileInstances(): Promise<void> {', '    // 2) Orphan reap'), /this\.releaseExited\([\s\S]*this\.dropRecord\(/);
  assert.match(body('  async spawnInstance(', '  private async serveInstance('), /catch \(err\) \{[\s\S]*this\.releaseExited\(/);
  for (const m of ['  async stop(', '  forceKill(instanceId: string): void {']) assert.match(body(m, '\n  }\n'), /this\.dropRecord\(/);
  // The runner's memory is never the only source of the port to release.
  assert.doesNotMatch(body('  private releaseExited(', '\n  }\n'), /getPort\(/);
});
