// U step 9 before step 11 (J-N health-timeout, run 20261214-204910-vm3): a service whose code a release switch changed
// is started on the new release at boot, before the health step reads the services; step 11 (accept-writes) skips it.
// Before: the adopted survivor kept the previous release's code until step 11, after the health gate, so a broken
// critical service of the new release (B's com.aura.registry = sleep infinity) was never seen and never rolled back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ROOT } from './release-fixtures.mjs';
import { appChangedBetween, changedApps, heldActivationFrom, releaseAppVersion } from '../dist/release/activate.js';
import { LifecycleEngine } from '../dist/app-manager/LifecycleEngine.js';
import { PortAllocator } from '../dist/app-manager/PortAllocator.js';
import { ContainerRunner } from '../dist/app-manager/ContainerRunner.js';
import { containerRuntime } from '../dist/runtimes/container/index.js';

const ACT = await import(join(ROOT, 'os/release/activate.mjs'));
const AID = 'main-aaaaaaaaaaaa-11111111';
const BID = 'main-bbbbbbbbbbbb-22222222';
const JOB = '2026-12-15T10-00-00-000Z';

const comps = (trees) => ({ components: { source: Object.entries(trees).map(([name, tree]) => ({ kind: 'app', name, tree })) } });
function putRelease(data, id, trees) {
  const dir = join(data, 'releases', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'release.json'), JSON.stringify({ v: 1, id, ...comps(trees) }));
  writeFileSync(join(dir, '.complete'), 'x\n');
}
/** A data root with A and B (B changed the registry and the Terminal, not aurashelld), optionally a hold A -> B. */
function dataRoot({ held = true, from = AID } = {}) {
  const data = mkdtempSync(join(tmpdir(), 'aura-relswitch-'));
  putRelease(data, AID, { 'com.aura.registry': 'r1', 'com.aura.aurashelld': 's1', 'com.aura.terminal': 't1', 'com.aura.counter': 'c1' });
  putRelease(data, BID, { 'com.aura.registry': 'r2', 'com.aura.aurashelld': 's1', 'com.aura.terminal': 't2', 'com.aura.counter': 'c2' });
  if (held) ACT.holdWrites(data, { jobId: JOB, from, to: BID });
  return data;
}

test('changedApps: the same rule as os/release/activate.mjs (step 11), on the same records', () => {
  const a = comps({ x: '1', y: '2', z: '3' });
  const b = comps({ x: '1', y: '9', n: '4' });
  assert.deepEqual(changedApps(a, b), ACT.changedApps(a, b));
  assert.deepEqual(changedApps(a, b), ['y', 'n']);
  assert.deepEqual(changedApps(null, a), ACT.changedApps(null, a));
});

test('appChangedBetween: a changed tree in either direction; an unreadable record fails closed (changed); the same release never', () => {
  const data = dataRoot({ held: false });
  try {
    assert.equal(appChangedBetween(data, AID, BID, 'com.aura.registry'), true);
    assert.equal(appChangedBetween(data, BID, AID, 'com.aura.registry'), true, 'a rollback B -> A');
    assert.equal(appChangedBetween(data, AID, BID, 'com.aura.aurashelld'), false);
    assert.equal(appChangedBetween(data, AID, BID, 'io.user.app'), false, 'not a release component (user scope)');
    assert.equal(appChangedBetween(data, 'main-gone-33333333', BID, 'com.aura.aurashelld'), true, 'gone: never kept on code nobody can compare');
    assert.equal(appChangedBetween(data, BID, BID, 'com.aura.registry'), false);
  } finally { rmSync(data, { recursive: true, force: true }); }
});

test('heldActivationFrom: only an activation held INTO the running release; Developer -> Normal is D80\'s', () => {
  const data = dataRoot();
  try {
    assert.equal(heldActivationFrom(data, BID), AID);
    assert.equal(heldActivationFrom(data, AID), null, 'held into another release');
  } finally { rmSync(data, { recursive: true, force: true }); }
  const none = dataRoot({ held: false });
  try { assert.equal(heldActivationFrom(none, BID), null); } finally { rmSync(none, { recursive: true, force: true }); }
  const dev = dataRoot({ from: 'developer' });
  try { assert.equal(heldActivationFrom(dev, BID), null); } finally { rmSync(dev, { recursive: true, force: true }); }
});

// ── adoption ────────────────────────────────────────────────────────────────

const MANIFESTS = {
  'com.aura.registry': { componentType: 'service', critical: true },
  'com.aura.aurashelld': { componentType: 'service' },
  'com.aura.terminal': { componentType: 'activity', keepRunningOnBuild: true },
  'com.aura.counter': { componentType: 'activity' },
  'io.user.svc': { componentType: 'service', scopeId: 'user' },
};
function fakeEngine(records, { data, running = BID, manifests = MANIFESTS, disabled = [], blocked = [] } = {}) {
  const calls = [];
  const fake = {
    instances: new Map(), nextInstanceNum: new Map(), fsm: { set: () => {} }, ports: new PortAllocator(4001, 4010),
    tokens: { register: () => {} }, registry: { getById: (appId) => ({ id: appId, scopeId: 'system', ...(manifests[appId] ?? {}) }) },
    isEnabled: (appId) => !disabled.includes(appId), skipBlocked: (m) => blocked.includes(m.id),
    providers: { registerInstance: () => {} }, interfaceWriter: { registerInstance: () => {} },
    loadPoolIds: () => new Set(), loadPoolHomes() {}, handleUnexpectedExit: () => {}, measureAdopted: async () => {},
    tokenlessSurvivors: new Set(), developerSurvivors: new Map(), releaseLayout: () => running !== null, codeReadOnly: () => false,
    offendingDeveloperMounts: LifecycleEngine.prototype.offendingDeveloperMounts,
    modulesWith: LifecycleEngine.prototype.modulesWith, adoptFrom: LifecycleEngine.prototype.adoptFrom,
    runningReleaseId: () => running,
    // As the composition root hands them in (system/compose.ts).
    releaseCode: { heldFrom: (r) => heldActivationFrom(data, r), changed: (f, t, a) => appChangedBetween(data, f, t, a), appVersion: (r, a) => releaseAppVersion(data, r, a) },
    staleReleaseService: LifecycleEngine.prototype.staleReleaseService,
    adoptedVersion: LifecycleEngine.prototype.adoptedVersion,
    releaseSwitchSurvivors: new Set(), releaseSwitched: new Set(), releaseSwitchPending: new Set(),
    stop: async (id, o) => { calls.push(`stop ${id} ${o.reason}`); fake.instances.delete(id); },
    forceKill: (id) => { calls.push(`kill ${id}`); },
    d80Start: async (appId) => { calls.push(`start ${appId}`); return `${appId}-9`; },
  };
  const module = containerRuntime({
    capabilities: () => ContainerRunner.prototype.capabilities.call({}),
    listOrphanRecords: async () => records, isRunning: () => false, registerAdopted: () => {}, onExit: () => {},
  });
  fake.runtimes = { list: () => [module] };
  return {
    fake, calls,
    adopt: () => LifecycleEngine.prototype.adoptOrphans.call(fake),
    switchPass: (startAgain = false) => LifecycleEngine.prototype.stopReleaseSwitchSurvivors.call(fake, { startAgain }),
    switched: () => LifecycleEngine.prototype.releaseSwitchedServices.call(fake),
    switching: () => LifecycleEngine.prototype.releaseSwitchingServices.call(fake),
  };
}
const rec = (instanceId, appId, extra = {}) => ({ instanceId, appId, port: 4001, hostname: `aura-${instanceId}`, pid: 1, tokenNonce: 'n', ownerLabel: 'default', ...extra });

test('adoption on B (held A -> B): a changed service from A is queued (label or, unlabelled, the hold\'s from); an unchanged service, B\'s own, an app and the Terminal are not', async () => {
  const data = dataRoot();
  try {
    const e = fakeEngine([
      rec('com.aura.registry', 'com.aura.registry', { release: AID }),
      rec('com.aura.aurashelld', 'com.aura.aurashelld', { release: AID }),
      rec('com.aura.counter-3', 'com.aura.counter', { release: AID }),
      rec('com.aura.terminal-4', 'com.aura.terminal', { release: AID }),
    ], { data });
    assert.equal(await e.adopt(), true);
    assert.equal(e.fake.instances.size, 4, 'every survivor is adopted first');
    assert.deepEqual([...e.fake.releaseSwitchSurvivors], ['com.aura.registry']);
    const unlabelled = fakeEngine([rec('com.aura.registry', 'com.aura.registry')], { data });
    await unlabelled.adopt();
    assert.deepEqual([...unlabelled.fake.releaseSwitchSurvivors], ['com.aura.registry'], 'spawned before the label: the hold names A');
    const own = fakeEngine([rec('com.aura.registry', 'com.aura.registry', { release: BID })], { data });
    await own.adopt();
    assert.equal(own.fake.releaseSwitchSurvivors.size, 0, 'already on B (a reboot during the hold): kept');
    const preview = fakeEngine([rec('com.aura.registry-7', 'com.aura.registry', { release: AID, preview: '/w' })], { data });
    await preview.adopt();
    assert.equal(preview.fake.releaseSwitchSurvivors.size, 0, 'a preview is never switched');
  } finally { rmSync(data, { recursive: true, force: true }); }
});

test('adoption on A after the automatic rollback: B\'s never-ready service (labelled B) is switched back onto A; an unlabelled one with no hold is kept (unknown)', async () => {
  const data = dataRoot({ held: false });
  try {
    const e = fakeEngine([rec('com.aura.registry', 'com.aura.registry', { release: BID })], { data, running: AID });
    await e.adopt();
    assert.deepEqual([...e.fake.releaseSwitchSurvivors], ['com.aura.registry']);
    const u = fakeEngine([rec('com.aura.registry', 'com.aura.registry')], { data, running: AID });
    await u.adopt();
    assert.equal(u.fake.releaseSwitchSurvivors.size, 0);
  } finally { rmSync(data, { recursive: true, force: true }); }
});

test('adoption: the Developer layout and a survivor with Developer mounts (D80) are never switched here', async () => {
  const data = dataRoot();
  try {
    const dev = fakeEngine([rec('com.aura.registry', 'com.aura.registry', { release: AID })], { data, running: null });
    await dev.adopt();
    assert.equal(dev.fake.releaseSwitchSurvivors.size, 0);
    const d80 = fakeEngine([rec('com.aura.registry', 'com.aura.registry', { release: AID, developerMounts: [{ target: '/workspace/apps/com.aura.registry', writable: true }] })], { data });
    await d80.adopt();
    assert.equal(d80.fake.releaseSwitchSurvivors.size, 0);
    assert.deepEqual([...d80.fake.developerSurvivors.keys()], ['com.aura.registry'], 'D80 replaces it');
  } finally { rmSync(data, { recursive: true, force: true }); }
});

test('adoption: a user/global-scope service is never switched (D77), even with a label whose release record is gone (gc) or a system id it shadows', async () => {
  const data = dataRoot();
  try {
    const gone = '99999999-0000-4000-8000-000000000000';
    assert.equal(appChangedBetween(data, gone, BID, 'io.user.svc'), true, 'precondition: a pruned record fails closed');
    const user = fakeEngine([rec('io.user.svc', 'io.user.svc', { release: gone })], { data });
    await user.adopt();
    assert.equal(user.fake.instances.size, 1, 'adopted');
    assert.equal(user.fake.releaseSwitchSurvivors.size, 0, 'a user app is no release\'s code');
    const shadow = fakeEngine([rec('com.aura.registry', 'com.aura.registry', { release: AID })], {
      data, manifests: { ...MANIFESTS, 'com.aura.registry': { componentType: 'service', scopeId: 'user' } },
    });
    await shadow.adopt();
    assert.equal(shadow.fake.releaseSwitchSurvivors.size, 0, 'a user app shadowing a system id is the user\'s');
    const system = fakeEngine([rec('com.aura.registry', 'com.aura.registry', { release: gone })], { data });
    await system.adopt();
    assert.deepEqual([...system.fake.releaseSwitchSurvivors], ['com.aura.registry'], 'a system service from a pruned release: changed (fail closed)');
  } finally { rmSync(data, { recursive: true, force: true }); }
});

test('switching: listed until a new instance of the service is resumed once (then its own state, a later crash included); a disabled or blocked service the services step skips is never listed', async () => {
  const data = dataRoot();
  try {
    const e = fakeEngine([rec('com.aura.registry', 'com.aura.registry', { release: AID })], { data });
    await e.adopt();
    await e.switchPass(false);
    assert.deepEqual(e.switching(), ['com.aura.registry'], 'no new instance yet');
    e.fake.instances.set('com.aura.registry', { instanceId: 'com.aura.registry', appId: 'com.aura.registry', state: 'creating' });
    assert.deepEqual(e.switching(), ['com.aura.registry'], 'creating: still waited for');
    e.fake.instances.get('com.aura.registry').state = 'error';
    assert.deepEqual(e.switching(), ['com.aura.registry'], 'failed before it was ever ready: still waited for (the timeout rolls back)');
    e.fake.instances.get('com.aura.registry').state = 'resumed';
    assert.deepEqual(e.switching(), [], 'resumed once: settled');
    e.fake.instances.delete('com.aura.registry');
    assert.deepEqual(e.switching(), [], 'a later stop or crash is not a switch');
    assert.deepEqual(e.switched(), ['com.aura.registry'], 'step 11 still skips it');
    for (const opt of [{ disabled: ['com.aura.registry'] }, { blocked: ['com.aura.registry'] }]) {
      const s = fakeEngine([rec('com.aura.registry', 'com.aura.registry', { release: AID })], { data, ...opt });
      await s.adopt();
      await s.switchPass(false);
      assert.deepEqual(s.calls, ['stop com.aura.registry restart'], 'still off A\'s code');
      assert.deepEqual(s.switching(), [], `not started by the services step (${Object.keys(opt)[0]}): not waited for`);
      assert.deepEqual(s.switched(), ['com.aura.registry']);
    }
  } finally { rmSync(data, { recursive: true, force: true }); }
});

test('the switch pass: stopped through the lifecycle (reason restart; a failed stop is a kill), reported as switched; init starts it, a late pass starts it itself', async () => {
  const data = dataRoot();
  try {
    const e = fakeEngine([rec('com.aura.registry', 'com.aura.registry', { release: AID })], { data });
    await e.adopt();
    await e.switchPass(false);
    assert.deepEqual(e.calls, ['stop com.aura.registry restart']);
    assert.deepEqual(e.switched(), ['com.aura.registry']);
    assert.equal(e.fake.releaseSwitchSurvivors.size, 0, 'once');
    const late = fakeEngine([rec('com.aura.registry', 'com.aura.registry', { release: AID })], { data });
    late.fake.stop = async (id) => { late.calls.push(`stop ${id}`); throw new Error('onStop timed out'); };
    await late.adopt();
    await late.switchPass(true);
    assert.deepEqual(late.calls, ['stop com.aura.registry', 'kill com.aura.registry', 'start com.aura.registry']);
    const gone = fakeEngine([rec('com.aura.registry', 'com.aura.registry', { release: AID })], { data });
    gone.fake.stop = async (id) => { gone.calls.push(`stop ${id}`); };   // the container had died already: the record stays
    gone.fake.forceKill = (id) => { gone.calls.push(`kill ${id}`); gone.fake.instances.delete(id); };
    await gone.adopt();
    await gone.switchPass(false);
    assert.deepEqual(gone.calls, ['stop com.aura.registry', 'kill com.aura.registry'], 'no old record stays (it would read as the new instance)');
    assert.equal(gone.fake.instances.size, 0);
    assert.deepEqual(gone.switching(), ['com.aura.registry']);
  } finally { rmSync(data, { recursive: true, force: true }); }
});

test('the scan reads the aura.release label; a release spawn sets it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relswitch-scan-'));
  const OWN = '11111111-2222-4333-8444-555555555555';
  const labels = (appId, id, extra) => ({ 'aura.system-id': OWN, 'aura.managed-by': 'auraos', 'aura.kind': 'instance', 'aura.logical': id, 'aura.contract': '1', 'aura.app': appId, 'aura.token.nonce': 'n', ...extra });
  const put = (name, appId, id, extra = {}) => writeFileSync(join(dir, `${name}.json`), JSON.stringify({
    Config: { Env: [`APP_ID=${appId}`, `APP_INSTANCE_ID=${id}`, 'APP_PORT=4001'], Labels: labels(appId, id, extra) }, State: { Pid: 1 }, Mounts: [],
  }));
  put('c-a', 'com.aura.registry', 'com.aura.registry', { 'aura.release': AID });
  put('c-b', 'com.aura.counter', 'com.aura.counter-2');
  writeFileSync(join(dir, 'docker'), `#!/bin/sh\ncase "$1" in ps) printf 'c-a\\nc-b\\n' ;; inspect) cat "${dir}/$2.json" ;; esac\n`);
  chmodSync(join(dir, 'docker'), 0o755);
  const saved = process.env.PATH;
  process.env.PATH = `${dir}:${saved}`;
  try {
    const { deriveScope } = await import('../dist/runtimes/container/ownership.js');
    const runner = Object.assign(Object.create(ContainerRunner.prototype), { ownedBy: { systemId: () => OWN, scope: () => deriveScope(OWN) }, appDataVolume: 'v' });
    const recs = await runner.listOrphanRecords();
    assert.equal(recs.find((r) => r.instanceId === 'com.aura.registry').release, AID);
    assert.equal(recs.find((r) => r.instanceId === 'com.aura.counter-2').release, undefined);
  } finally { process.env.PATH = saved; rmSync(dir, { recursive: true, force: true }); }
  const src = readFileSync(new URL('../src/app-manager/ContainerRunner.ts', import.meta.url), 'utf-8');
  assert.match(src, /this\.systemTree\?\.kind === 'release' \? \['--label', `\$\{RELEASE_LABEL\}=\$\{this\.systemTree\.releaseId\}`\]/);
});

test('the health gate sees the switched service: status lists it until its new instance is resumed, so health waits and names it', () => {
  const boot = readFileSync(new URL('../src/system/bootstrap.ts', import.meta.url), 'utf-8');
  const refresh = boot.slice(boot.indexOf('function refreshServices('), boot.indexOf('function watchServices('));
  assert.match(refresh, /releaseSwitchingServices\(\)/);
  assert.match(refresh, /if \(!services\[appId\]\) services\[appId\] = \{ state: 'switching' \}/);
  const compose = readFileSync(new URL('../src/system/compose.ts', import.meta.url), 'utf-8');
  assert.match(compose, /releaseCode: \{\s+heldFrom: \(running\) => heldActivationFrom\(dataDir, running\),\s+changed: \(from, to, appId\) => appChangedBetween\(dataDir, from, to, appId\)/, 'wired by the composition root');
  const facade = readFileSync(new URL('../src/app-manager/AppManager.ts', import.meta.url), 'utf-8');
  const init = facade.slice(facade.indexOf('async init(): Promise<void> {'));
  assert.ok(init.indexOf('bootAdopt()') < init.indexOf('startServices()'), 'stopped before init starts the services (on this release)');
  const since = '2026-12-15T10:00:00.000Z';
  const st = (services) => ({ startedAt: '2026-12-15T10:00:01.000Z', kernelReadyAt: '2026-12-15T10:00:05.000Z', services });
  const switching = ACT.healthFromStatus(st({ 'com.aura.aurashelld': { state: 'resumed', readyAt: 'x' }, 'com.aura.registry': { state: 'switching' } }), { since });
  assert.equal(switching.ok, false);
  assert.deepEqual(switching.waiting, ['com.aura.registry (switching)'], 'the updater\'s rollback reason names the service');
  assert.equal(ACT.healthFromStatus(st({ 'com.aura.registry': { state: 'creating' } }), { since }).ok, false);
  assert.equal(ACT.healthFromStatus(st({ 'com.aura.registry': { state: 'resumed', readyAt: 'x' } }), { since }).ok, true);
});

// U step 11 (run 20261217-220832-vm4 onupdate-drain): an adopted survivor carries the version it RUNS, so the
// accept-writes switch (appBuilds switchRunning) sees A's version != B's and calls onUpdate. Before, adopted instances
// had no version at all: every changed system app was only restarted after a release switch, onUpdate never ran.
function putManifest(data, id, appId, version) {
  const dir = join(data, 'releases', id, 'apps', appId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'app.manifest.json'), JSON.stringify({ id: appId, ...(version ? { version } : {}) }));
}
test('releaseAppVersion: the app manifest version in a complete release; null when unknown', () => {
  const data = dataRoot({ held: false });
  try {
    putManifest(data, AID, 'com.aura.counter', '0.1.0');
    putManifest(data, BID, 'com.aura.registry', '');
    assert.equal(releaseAppVersion(data, AID, 'com.aura.counter'), '0.1.0');
    assert.equal(releaseAppVersion(data, BID, 'com.aura.registry'), null, 'no version');
    assert.equal(releaseAppVersion(data, BID, 'com.aura.counter'), null, 'no manifest');
    assert.equal(releaseAppVersion(data, 'main-gone-33333333', 'com.aura.counter'), null, 'release gone');
    assert.equal(releaseAppVersion(data, AID, '../../x'), null, 'not an app id');
    rmSync(join(data, 'releases', AID, '.complete'));
    assert.equal(releaseAppVersion(data, AID, 'com.aura.counter'), null, 'incomplete release');
  } finally { rmSync(data, { recursive: true, force: true }); }
});

test('adoption: a survivor on another release\'s code gets THAT release\'s app version (label, else the hold); on the running release, a user app or the Developer layout: the manifest\'s', async () => {
  const data = dataRoot();
  const manifests = { ...MANIFESTS, 'com.aura.counter': { componentType: 'activity', version: '9.9.1' }, 'io.user.app': { componentType: 'activity', scopeId: 'user', version: '2.0.0' } };
  const versionOf = async (r, o = {}) => {
    const e = fakeEngine([r], { data, manifests, ...o });
    await e.adopt();
    return e.fake.instances.get(r.instanceId)?.version;
  };
  try {
    putManifest(data, AID, 'com.aura.counter', '0.1.0');
    putManifest(data, BID, 'com.aura.counter', '9.9.1');
    assert.equal(await versionOf(rec('com.aura.counter-3', 'com.aura.counter', { release: AID })), '0.1.0', 'labelled A, running B');
    assert.equal(await versionOf(rec('com.aura.counter-3', 'com.aura.counter')), '0.1.0', 'unlabelled: the hold A -> B names A');
    assert.equal(await versionOf(rec('com.aura.counter-3', 'com.aura.counter', { release: BID })), '9.9.1', 'already on B');
    assert.equal(await versionOf(rec('io.user.app-1', 'io.user.app', { release: AID })), '2.0.0', 'a user app is no release\'s code');
    assert.equal(await versionOf(rec('com.aura.counter-3', 'com.aura.counter', { release: AID }), { running: null }), '9.9.1', 'Developer layout');
    assert.equal(await versionOf(rec('com.aura.counter-3', 'com.aura.counter', { release: 'main-gone-33333333' })), undefined, 'the old release is gone: unknown, never guessed');
  } finally { rmSync(data, { recursive: true, force: true }); }
});
