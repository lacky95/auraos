// D80 Option A (owner decision 2026-12-07): leaving the Developer layout. A survivor adopted in the Normal layout
// with Developer-layout mounts is restarted through the lifecycle (stop with reason restart, then a start with the
// release mounts); the switch is verified against the runtimes' own lists, fails closed, and keeps app data.
// The restart scope the notices state is computed from the running workloads' real mounts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { developerLayoutMounts } from '../dist/runtimes/spawn/systemTreeArgs.js';
import { ensureSwitchBuilds, replaceDeveloperSurvivors, restartScope } from '../dist/app-manager/developerSurvivors.js';
import { LifecycleEngine } from '../dist/app-manager/LifecycleEngine.js';
import { PortAllocator } from '../dist/app-manager/PortAllocator.js';
import { ContainerRunner } from '../dist/app-manager/ContainerRunner.js';
import { containerRuntime } from '../dist/runtimes/container/index.js';

const CHECKOUT = '/srv/auraos-test';
const DATA_VOL = 'aura-85a7b336-app-data';
/** The mounts of a system app container the checkout layout spawned (vm2 run 20261207-174735, abridged). */
const developerCounter = [
  { Type: 'bind', Source: `${CHECKOUT}/package.json`, Destination: '/workspace/package.json', RW: false },
  { Type: 'bind', Source: `${CHECKOUT}/packages`, Destination: '/workspace/packages', RW: false },
  { Type: 'volume', Name: DATA_VOL, Destination: '/data', RW: true },
  { Type: 'volume', Name: DATA_VOL, Destination: '/workspace/apps/com.aura.counter/dist', RW: false },
  { Type: 'bind', Source: `${CHECKOUT}/os/bashrc.aura.sh`, Destination: '/etc/profile.d/aura-prompt.sh', RW: false },
  { Type: 'volume', Name: 'aura-85a7b336-node-modules', Destination: '/workspace/node_modules', RW: false },
  { Type: 'bind', Source: `${CHECKOUT}/apps/com.aura.counter`, Destination: '/workspace/apps/com.aura.counter', RW: true },
  { Type: 'bind', Source: `${CHECKOUT}/os/bashrc.aura.sh`, Destination: '/etc/bash.bashrc', RW: false },
];
/** The same app spawned from a release: only data-volume subpaths, read-only (systemTreeArgs.ts). */
const releaseCounter = [
  { Type: 'volume', Name: DATA_VOL, Destination: '/workspace/package.json', RW: false },
  { Type: 'volume', Name: DATA_VOL, Destination: '/workspace/packages', RW: false },
  { Type: 'volume', Name: DATA_VOL, Destination: '/data', RW: true },
  { Type: 'volume', Name: DATA_VOL, Destination: '/workspace/node_modules', RW: false },
  { Type: 'volume', Name: DATA_VOL, Destination: '/workspace/apps/com.aura.counter', RW: false },
  { Type: 'volume', Name: DATA_VOL, Destination: '/etc/bash.bashrc', RW: false },
  { Type: 'bind', Source: '/var/run/docker.sock', Destination: '/var/run/docker.sock', RW: true },
];

test('D80 classifier: every checkout bind and the checkout node_modules volume are Developer mounts; the writable apps/<id> is flagged writable; host paths never leave', () => {
  const dev = developerLayoutMounts(developerCounter, { dataVolume: DATA_VOL });
  assert.deepEqual(dev.map((d) => d.target).sort(), [
    '/etc/bash.bashrc', '/etc/profile.d/aura-prompt.sh', '/workspace/apps/com.aura.counter', '/workspace/node_modules',
    '/workspace/package.json', '/workspace/packages',
  ]);
  assert.deepEqual(dev.filter((d) => d.writable).map((d) => d.target), ['/workspace/apps/com.aura.counter']);
  assert.ok(!JSON.stringify(dev).includes(CHECKOUT), 'targets only (A7)');
});

test('D80 classifier: a release-spawned workload, a user-scope app dir (a volume, writable) and unrelated binds carry none', () => {
  assert.deepEqual(developerLayoutMounts(releaseCounter, { dataVolume: DATA_VOL }), []);
  assert.deepEqual(developerLayoutMounts([{ Type: 'volume', Name: DATA_VOL, Destination: '/workspace/apps/io.lakner.hello', RW: true }], { dataVolume: DATA_VOL }), []);
  assert.deepEqual(developerLayoutMounts([{ Type: 'bind', Source: '/srv/x', Destination: '/mnt/aura/foo', RW: true }], { dataVolume: DATA_VOL }), []);
});

test('D80 scan: the adoption scan reports the Developer mounts of each survivor (docker inspect .Mounts)', async () => {
  const { mkdtempSync, writeFileSync, chmodSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'd80-scan-'));
  const OWN = '11111111-2222-4333-8444-555555555555';
  const labels = (appId, id) => ({ 'aura.system-id': OWN, 'aura.managed-by': 'auraos', 'aura.kind': 'instance', 'aura.logical': id, 'aura.contract': '1', 'aura.app': appId, 'aura.token.nonce': 'n' });
  const put = (name, appId, id, mounts) => writeFileSync(join(dir, `${name}.json`), JSON.stringify({
    Config: { Env: [`APP_ID=${appId}`, `APP_INSTANCE_ID=${id}`, 'APP_PORT=4001'], Labels: labels(appId, id) }, State: { Pid: 1 }, Mounts: mounts,
  }));
  put('c-dev', 'com.aura.counter', 'com.aura.counter-233', developerCounter);
  put('c-rel', 'com.aura.notepad', 'com.aura.notepad', releaseCounter);
  writeFileSync(join(dir, 'docker'), `#!/bin/sh\ncase "$1" in ps) printf 'c-dev\\nc-rel\\n' ;; inspect) cat "${dir}/$2.json" ;; esac\n`);
  chmodSync(join(dir, 'docker'), 0o755);
  const saved = process.env.PATH;
  process.env.PATH = `${dir}:${saved}`;
  try {
    const { deriveScope } = await import('../dist/runtimes/container/ownership.js');
    const runner = Object.assign(Object.create(ContainerRunner.prototype), { ownedBy: { systemId: () => OWN, scope: () => deriveScope(OWN) }, appDataVolume: DATA_VOL });
    const recs = await runner.listOrphanRecords();
    const dev = recs.find((r) => r.instanceId === 'com.aura.counter-233');
    assert.equal(dev.developerMounts.length, 6);
    assert.equal(recs.find((r) => r.instanceId === 'com.aura.notepad').developerMounts, undefined);
  } finally { process.env.PATH = saved; rmSync(dir, { recursive: true, force: true }); }
});

// ── the replacement (developerSurvivors.ts) ──────────────────────────────────

function ports({ failStop = [], failStart = [], failStartOnce = [], stillListed = [], scanFails = false, manifests = {} } = {}) {
  const calls = [];
  const failedOnce = new Set();
  const data = new Map([['com.aura.counter', 'counter data'], ['com.aura.notepad', 'notes']]);
  let n = 10;
  return {
    calls, data,
    p: {
      stop: async (id) => { calls.push(`stop ${id}`); if (failStop.includes(id)) throw new Error('onStop timed out'); },
      forceKill: (id) => { calls.push(`kill ${id}`); },
      start: async (appId, owner) => { calls.push(`start ${appId} ${owner ?? '-'}`); if (failStart.includes(appId)) throw new Error('boom');
        if (failStartOnce.includes(appId) && !failedOnce.has(appId)) { failedOnce.add(appId); throw new Error('The operation was aborted due to timeout'); }
        return `${appId}-${++n}`; },
      manifest: (appId) => ({ id: appId, ...(manifests[appId] ?? {}) }),
      isEnabled: () => true,
      listAll: async () => (scanFails ? null : stillListed.map((id) => ({ instanceId: id, appId: id.replace(/-\d+$/, ''), port: 1, ref: id, developerMounts: [{ target: '/workspace/apps/x', writable: true }] }))),
      replaced: (from, to) => calls.push(`map ${from} -> ${to}`),
      log: () => {},
    },
  };
}
const surv = (instanceId, extra = {}) => ({ instanceId, appId: instanceId.replace(/-\d+$/, ''), owner: 'default', inPool: false, preview: false, mounts: [{ target: '/workspace/apps/x', writable: true }], ...extra });

test('D80 replace: each survivor is stopped through the lifecycle and started again for its owner; the old id maps to the new one; safe', async () => {
  const { p, calls, data } = ports();
  const r = await replaceDeveloperSurvivors([surv('com.aura.counter-233'), surv('com.aura.notepad')], p, 'main-x');
  assert.equal(r.state, 'safe');
  assert.equal(r.release, 'main-x');
  assert.deepEqual(r.restarted.map((x) => x.from).sort(), ['com.aura.counter-233', 'com.aura.notepad']);
  assert.ok(calls.indexOf('stop com.aura.counter-233') < calls.indexOf('start com.aura.counter default'), 'stop before start');
  assert.ok(calls.some((c) => /^map com\.aura\.counter-233 -> com\.aura\.counter-\d+$/.test(c)));
  assert.equal(r.error, undefined);
  assert.deepEqual([...data.values()], ['counter data', 'notes'], 'app data is never touched (no data call exists)');
});

test('D80 replace (boot pass): pool members, services/autoStart apps and previews are stopped, not started here (init starts the services next)', async () => {
  const { p, calls } = ports({ manifests: { 'io.svc': { componentType: 'service' }, 'io.auto': { autoStart: true } } });
  p.kernelStartsServices = true;
  const r = await replaceDeveloperSurvivors([surv('com.aura.terminal-5', { inPool: true }), surv('io.svc'), surv('io.auto'), surv('io.prev-1', { preview: true })], p, null);
  assert.equal(r.state, 'safe');
  assert.equal(r.restarted.length, 0);
  assert.equal(r.stopped.length, 4);
  assert.ok(!calls.some((c) => c.startsWith('start ')));
});

test('D80 replace (no boot follows: runtime switch-off, late pass): services and autoStart apps are started again; pool members and previews stay stopped (B2.3 run 20261208-233516-vm3: com.aura.registry left down)', async () => {
  for (const flag of [undefined, false]) {
    const { p, calls } = ports({ manifests: { 'com.aura.registry': { componentType: 'service' }, 'io.auto': { autoStart: true } } });
    if (flag !== undefined) p.kernelStartsServices = flag;
    const r = await replaceDeveloperSurvivors([surv('com.aura.terminal-5', { inPool: true }), surv('com.aura.registry'), surv('io.auto'), surv('io.prev-1', { preview: true })], p, null);
    assert.equal(r.state, 'safe');
    assert.deepEqual(r.restarted.map((x) => x.appId).sort(), ['com.aura.registry', 'io.auto']);
    assert.deepEqual(r.stopped.map((x) => x.instanceId).sort(), ['com.aura.terminal-5', 'io.prev-1']);
    assert.ok(calls.indexOf('stop com.aura.registry') < calls.indexOf('start com.aura.registry default'), 'stop before start');
  }
  // Fail closed as every restart: a service that does not come back is incomplete, never safe.
  const { p } = ports({ failStart: ['com.aura.registry'], manifests: { 'com.aura.registry': { componentType: 'service' } } });
  const r = await replaceDeveloperSurvivors([surv('com.aura.registry')], p, null);
  assert.equal(r.state, 'incomplete');
  assert.equal(r.error.error, 'mode-switch-restart-failed');
});

test('D80 fail closed: a failed start leaves the app stopped and the switch incomplete (D105 body, not a success)', async () => {
  const { p, calls } = ports({ failStart: ['com.aura.counter'] });
  const r = await replaceDeveloperSurvivors([surv('com.aura.counter-233'), surv('com.aura.notepad')], p, 'main-x');
  assert.equal(r.state, 'incomplete');
  assert.deepEqual(r.failed.map((f) => [f.instanceId, f.running]), [['com.aura.counter-233', false]]);
  assert.equal(calls.filter((c) => c === 'start com.aura.counter default').length, 2, 'tried once more, then reported');
  assert.ok(calls.includes('map com.aura.counter-233 -> null'), 'a final failure maps to no replacement');
  assert.equal(r.error.error, 'mode-switch-restart-failed');
  assert.equal(r.error.category, 'restart-required');
  assert.match(r.error.hint, /aura start app com\.aura\.counter/);
});

test('D80 replace: a start that fails in the concurrent pass is tried once more, alone, after it; a success there is a restart (safe), mapped once (run 20261208-123031-vm3)', async () => {
  const { p, calls } = ports({ failStartOnce: ['com.aura.counter', 'io.lakner.projector'] });
  const r = await replaceDeveloperSurvivors([surv('com.aura.counter-191'), surv('io.lakner.projector'), surv('com.aura.notepad')], p, 'main-x');
  assert.equal(r.state, 'safe');
  assert.deepEqual(r.failed, []);
  assert.deepEqual(r.restarted.map((x) => x.from).sort(), ['com.aura.counter-191', 'com.aura.notepad', 'io.lakner.projector']);
  assert.equal(calls.filter((c) => c === 'start com.aura.counter default').length, 2);
  const lastFirstPass = calls.lastIndexOf('start com.aura.notepad default');
  assert.ok(calls.lastIndexOf('start io.lakner.projector default') > lastFirstPass, 'the retry runs after the concurrent pass');
  for (const id of ['com.aura.counter-191', 'io.lakner.projector']) {
    assert.equal(calls.filter((c) => c.startsWith(`map ${id} -> `)).length, 1, `${id} mapped once`);
    assert.ok(calls.some((c) => new RegExp(`^map ${id.replace(/\./g, '\\.')} -> \\S+-\\d+$`).test(c)), `${id} maps to its replacement`);
  }
});

test('D80 fail closed: a stop that fails is a force-kill; a survivor still listed with a Developer mount is unsafe', async () => {
  const { p, calls } = ports({ failStop: ['com.aura.counter-233'], stillListed: ['com.aura.counter-233'] });
  const r = await replaceDeveloperSurvivors([surv('com.aura.counter-233')], p, 'main-x');
  assert.ok(calls.includes('kill com.aura.counter-233'));
  assert.equal(r.state, 'unsafe');
  assert.ok(r.failed.some((f) => f.instanceId === 'com.aura.counter-233' && f.running));
  assert.equal(r.error.error, 'mode-switch-unsafe');
  assert.match(r.error.hint, /aura restart inst com\.aura\.counter-233/);
});

test('D80 fail closed: a verification scan that fails is unknown, never safe', async () => {
  const { p } = ports({ scanFails: true });
  const r = await replaceDeveloperSurvivors([surv('com.aura.notepad')], p, 'main-x');
  assert.equal(r.state, 'unknown');
  assert.equal(r.error.error, 'mode-switch-unverified');
});

test('D80 verification: the post-switch check asserts no Developer mount on what the runtimes list, even ones this pass never saw', async () => {
  const { p } = ports({ stillListed: ['io.unknown.app-1'] });
  const r = await replaceDeveloperSurvivors([], p, 'main-x');
  assert.equal(r.state, 'unsafe');
  assert.deepEqual(r.failed.map((f) => f.instanceId), ['io.unknown.app-1']);
});

// ── the scope the notices state ──────────────────────────────────────────────

test('D80 scope: Developer-mount workloads and kernel-process workloads restart; sessions are named; pool members and release-spawned ones are not', () => {
  const listed = new Map([
    ['com.aura.counter-233', { instanceId: 'com.aura.counter-233', developerMounts: [{ target: '/workspace/apps/com.aura.counter', writable: true }] }],
    ['com.aura.terminal-278', { instanceId: 'com.aura.terminal-278', developerMounts: [{ target: '/workspace/packages', writable: false }] }],
    ['com.aura.terminal-279', { instanceId: 'com.aura.terminal-279', developerMounts: [{ target: '/workspace/packages', writable: false }] }],
    ['io.clean', { instanceId: 'io.clean' }],
  ]);
  const insts = [
    { instanceId: 'com.aura.counter-233', appId: 'com.aura.counter', sandbox: 'container' },
    { instanceId: 'com.aura.terminal-278', appId: 'com.aura.terminal', owner: 'default', sandbox: 'container' },
    { instanceId: 'com.aura.terminal-279', appId: 'com.aura.terminal', inPool: true, sandbox: 'container' },
    { instanceId: 'io.clean', appId: 'io.clean', sandbox: 'container' },
    { instanceId: 'io.proot-1', appId: 'io.proot', sandbox: 'proot' },
  ];
  const s = restartScope(insts, listed, {
    survives: (sb) => sb === 'container', manifest: () => ({}), isSession: (a) => a === 'com.aura.terminal',
  });
  assert.equal(s.complete, true);
  assert.deepEqual(s.entries.map((e) => [e.instanceId, e.kind, e.reason, e.writable]), [
    ['com.aura.counter-233', 'app', 'developer-mounts', true],
    ['com.aura.terminal-278', 'session', 'developer-mounts', false],
    ['io.proot-1', 'app', 'kernel-restart', false],
  ]);
  assert.equal(restartScope(insts, null, { survives: () => true, manifest: () => ({}), isSession: () => false }).complete, false);
});

// ── the engine wiring ────────────────────────────────────────────────────────

function fakeEngine(records, { release = true, readOnly = false } = {}) {
  const fake = {
    instances: new Map(), nextInstanceNum: new Map(), fsm: { set: () => {} }, ports: new PortAllocator(4001, 4010),
    tokens: { register: () => {} }, registry: { getById: (appId) => ({ id: appId }) },
    providers: { registerInstance: () => {} }, interfaceWriter: { registerInstance: () => {} },
    loadPoolIds: () => new Set(), loadPoolHomes() {}, handleUnexpectedExit: () => {}, measureAdopted: async () => {},
    tokenlessSurvivors: new Set(), developerSurvivors: new Map(), releaseLayout: () => release, codeReadOnly: () => readOnly,
    offendingDeveloperMounts: LifecycleEngine.prototype.offendingDeveloperMounts,
    modulesWith: LifecycleEngine.prototype.modulesWith, adoptFrom: LifecycleEngine.prototype.adoptFrom,
  };
  const module = containerRuntime({
    capabilities: () => ContainerRunner.prototype.capabilities.call({}),
    listOrphanRecords: async () => records, isRunning: () => false, registerAdopted: () => {}, onExit: () => {},
  });
  fake.runtimes = { list: () => [module] };
  return { fake, adopt: () => LifecycleEngine.prototype.adoptOrphans.call(fake) };
}
const rec = (instanceId, appId, extra = {}) => ({ instanceId, appId, port: 4001, hostname: `aura-${instanceId}`, pid: 1, tokenNonce: 'n', ownerLabel: 'default', ...extra });

test('D80 adoption: in the Normal layout a survivor with Developer mounts is adopted AND queued for the restart; in the Developer layout it is not', async () => {
  const dm = [{ target: '/workspace/apps/com.aura.counter', writable: true }];
  const normal = fakeEngine([rec('com.aura.counter-233', 'com.aura.counter', { developerMounts: dm }), rec('com.aura.notepad', 'com.aura.notepad')]);
  assert.equal(await normal.adopt(), true);
  assert.deepEqual([...normal.fake.developerSurvivors.keys()], ['com.aura.counter-233']);
  assert.equal(normal.fake.developerSurvivors.get('com.aura.counter-233').owner, 'default');
  const dev = fakeEngine([rec('com.aura.counter-233', 'com.aura.counter', { developerMounts: dm })], { release: false });
  await dev.adopt();
  assert.equal(dev.fake.developerSurvivors.size, 0);
});

test('D80 wiring: init runs the replacement after the migrations and before the respawn, which skips the replaced ids; the status carries the report', () => {
  const facade = readFileSync(new URL('../src/app-manager/AppManager.ts', import.meta.url), 'utf-8');
  const init = facade.slice(facade.indexOf('async init(): Promise<void> {'));
  const at = (s) => init.indexOf(s);
  assert.ok(at('migrateContext()') < at('replaceDeveloperSurvivors()') && at('replaceDeveloperSurvivors()') < at('respawnFromRecord(respawn)'));
  const engine = readFileSync(new URL('../src/app-manager/LifecycleEngine.ts', import.meta.url), 'utf-8');
  assert.match(engine, /const entries = record\.filter\(\(e\) => !this\.respawns\.has\(e\.formerInstanceId\)\)/);
  assert.match(engine, /stop: \(id\) => this\.stop\(id, \{ reason: 'restart' \}\)/, 'the regular lifecycle stop (declared mounts and kept sidecars stay)');
  const boot = readFileSync(new URL('../src/system/bootstrap.ts', import.meta.url), 'utf-8');
  assert.ok(boot.indexOf('developerSurvivorReport()') > boot.indexOf('await mgr.init();') && boot.indexOf('developerSurvivorReport()') < boot.indexOf('st.kernelReadyAt = now();'),
    'reported before the kernel is ready: the switch waits for it');
});

// ── D80/D57 Option A (owner 2026-12-07): Developer Mode off in a CHECKOUT install (no --convert) ────────────────

test('D80/D57 adoption: in a checkout install outside Developer Mode a survivor with a WRITABLE checkout mount is queued (only that mount); read-only checkout binds are the installation\'s code; in Developer Mode nothing', async () => {
  const rw = [{ target: '/workspace/packages', writable: false }, { target: '/workspace/apps/com.aura.counter', writable: true }];
  const ro = [{ target: '/workspace/packages', writable: false }, { target: '/workspace/apps/com.aura.notepad', writable: false }];
  const records = [rec('com.aura.counter-233', 'com.aura.counter', { developerMounts: rw }), rec('com.aura.notepad-1', 'com.aura.notepad', { developerMounts: ro })];
  const normal = fakeEngine(records, { release: false, readOnly: true });
  await normal.adopt();
  assert.deepEqual([...normal.fake.developerSurvivors.keys()], ['com.aura.counter-233']);
  assert.deepEqual(normal.fake.developerSurvivors.get('com.aura.counter-233').mounts, [{ target: '/workspace/apps/com.aura.counter', writable: true }]);
  const dev = fakeEngine(records, { release: false, readOnly: false });
  await dev.adopt();
  assert.equal(dev.fake.developerSurvivors.size, 0, 'Developer Mode: the writable source is the point');
});

/** An engine for enforceReadOnlyCode: the runtimes list `lists` in turn (the scan, then the verification). */
function checkoutEngine(lists, { startFails = false, manifests = {}, live = [] } = {}) {
  const calls = [];
  let n = 0;
  const fake = {
    d80Start: LifecycleEngine.prototype.d80Start,
    getInstancesByApp: (appId) => live.filter((i) => i.appId === appId),
    spawnInstance: async (appId, o) => { calls.push(`spawn ${appId} ${o.inPool} ${o.userId ?? '-'}`); return `${appId}-s`; },
    instances: new Map([['com.aura.counter-233', { instanceId: 'com.aura.counter-233', appId: 'com.aura.counter', owner: 'u1' }],
      ['com.aura.terminal-2', { instanceId: 'com.aura.terminal-2', appId: 'com.aura.terminal', owner: 'u1' }]]),
    releaseLayout: () => false, codeReadOnly: () => true,
    offendingDeveloperMounts: LifecycleEngine.prototype.offendingDeveloperMounts,
    switchOffTodo: LifecycleEngine.prototype.switchOffTodo,
    listAllSurvivors: async () => lists[Math.min(n++, lists.length - 1)],
    stop: async (id, o) => { calls.push(`stop ${id} ${o.reason}`); },
    forceKill: (id) => { calls.push(`kill ${id}`); },
    start: async (appId, o) => { calls.push(`start ${appId} ${o.userId}`); if (startFails) throw new Error('image missing'); return `${appId}-9`; },
    registry: { getById: (appId) => ({ id: appId, ...(manifests[appId] ?? {}) }) }, isEnabled: () => true,
  };
  return { calls, fake, run: () => LifecycleEngine.prototype.enforceReadOnlyCode.call(fake) };
}
const sv = (instanceId, appId, developerMounts) => ({ instanceId, appId, developerMounts });
const RW = [{ target: '/workspace/apps/com.aura.counter', writable: true }, { target: '/workspace/packages', writable: false }];
const RO = [{ target: '/workspace/apps/com.aura.counter', writable: false }, { target: '/workspace/packages', writable: false }];

test('D80/D57 checkout switch-off: only workloads with a writable checkout mount restart through the lifecycle, for their owner; verified safe', async () => {
  const e = checkoutEngine([
    [sv('com.aura.counter-233', 'com.aura.counter', RW), sv('com.aura.terminal-2', 'com.aura.terminal', RO)],
    [sv('com.aura.counter-9', 'com.aura.counter', RO), sv('com.aura.terminal-2', 'com.aura.terminal', RO)],
  ]);
  const r = await e.run();
  assert.equal(r.state, 'safe');
  assert.equal(r.layout, 'checkout');
  assert.deepEqual(r.restarted, [{ from: 'com.aura.counter-233', to: 'com.aura.counter-9', appId: 'com.aura.counter' }]);
  assert.deepEqual(e.calls, ['stop com.aura.counter-233 restart', 'start com.aura.counter u1'], 'the read-only Terminal is not touched');
});

test('D80/D57 checkout switch-off: a service with a writable checkout mount (com.aura.registry) is started again as the supervisor starts it, an autoStart app through the regular start; verified safe (B2.3 regression)', async () => {
  const REG = [{ target: '/workspace/apps/com.aura.registry', writable: true }];
  const DOC = [{ target: '/workspace/apps/com.aura.docs', writable: true }];
  const e = checkoutEngine([
    [sv('com.aura.registry', 'com.aura.registry', REG), sv('com.aura.docs', 'com.aura.docs', DOC)],
    [sv('com.aura.registry-s', 'com.aura.registry', []), sv('com.aura.docs-9', 'com.aura.docs', [])],
  ], { manifests: { 'com.aura.registry': { componentType: 'service' }, 'com.aura.docs': { autoStart: true } } });
  const r = await e.run();
  assert.equal(r.state, 'safe');
  assert.deepEqual(r.stopped, []);
  assert.deepEqual(r.restarted.map((x) => [x.from, x.to]).sort(), [['com.aura.docs', 'com.aura.docs-9'], ['com.aura.registry', 'com.aura.registry-s']]);
  assert.ok(e.calls.includes('spawn com.aura.registry false -'), 'a headless service spawn, no user (ServiceSupervisor.startService)');
  assert.ok(e.calls.indexOf('stop com.aura.registry restart') < e.calls.indexOf('spawn com.aura.registry false -'));
  // Idempotent like startService: a live instance (started meanwhile) is reused, never a second one.
  const again = checkoutEngine([[sv('com.aura.registry', 'com.aura.registry', REG)], []],
    { manifests: { 'com.aura.registry': { componentType: 'service' } }, live: [{ instanceId: 'com.aura.registry-7', appId: 'com.aura.registry', state: 'resumed' }] });
  const r2 = await again.run();
  assert.deepEqual(r2.restarted, [{ from: 'com.aura.registry', to: 'com.aura.registry-7', appId: 'com.aura.registry' }]);
  assert.ok(!again.calls.some((c) => c.startsWith('spawn ')));
});

test('D80 wiring: only init\'s first pass leaves services to init (kernelStartsServices); a later pass and the checkout switch-off start them again', () => {
  const engine = readFileSync(new URL('../src/app-manager/LifecycleEngine.ts', import.meta.url), 'utf-8');
  assert.match(engine, /const atBoot = !this\.d80BootPassRan;\n\s+this\.d80BootPassRan = true;/);
  assert.match(engine, /kernelStartsServices: atBoot,/);
  const enforce = engine.slice(engine.indexOf('async enforceReadOnlyCode()'), engine.indexOf('async modeSwitchRestartScope()'));
  assert.match(enforce, /kernelStartsServices: false,/);
  assert.match(enforce, /start: \(appId, owner\) => this\.d80Start\(appId, owner\)/);
});

test('D80/D57 checkout switch-off fails closed: a failed restart is incomplete, a writable mount still listed is unsafe, an unreadable list is unknown (D105 bodies)', async () => {
  const failed = await checkoutEngine([[sv('com.aura.counter-233', 'com.aura.counter', RW)], []], { startFails: true }).run();
  assert.equal(failed.state, 'incomplete');
  assert.equal(failed.error.error, 'mode-switch-restart-failed');
  assert.match(failed.error.hint, /aura start app com\.aura\.counter/);
  const unsafe = await checkoutEngine([[sv('com.aura.counter-233', 'com.aura.counter', RW)], [sv('com.aura.counter-233', 'com.aura.counter', RW)]]).run();
  assert.equal(unsafe.state, 'unsafe');
  assert.equal(unsafe.error.error, 'mode-switch-unsafe');
  const unknown = await checkoutEngine([null]).run();
  assert.equal(unknown.state, 'unknown');
  assert.equal(unknown.error.error, 'mode-switch-unverified');
});

test('D80/D57 spawn: outside Developer Mode the system code is mounted read-only in the checkout layout too (the shell\'s mode decides, through the lifecycle); a data-volume app keeps its own rule (owner 2026-12-08)', () => {
  const runner = readFileSync(new URL('../src/app-manager/ContainerRunner.ts', import.meta.url), 'utf-8');
  assert.match(runner, /appCodeReadOnly\(ctx, manifest, serve\.mode, this\.codeReadOnly\(\)\)/);
  assert.match(runner, /if \(systemCodeReadOnly && systemTreeRel\(ctx\.appDir\) !== null\) return true;\n  return ownSourceReadOnly\(ctx, manifest, mode\);/);
  const engine = readFileSync(new URL('../src/app-manager/LifecycleEngine.ts', import.meta.url), 'utf-8');
  assert.match(engine, /this\.codeReadOnly = \(\) => \(opts\.developerMode \? !opts\.developerMode\(\) : false\)/);
  assert.match(engine, /this\.container\.codeReadOnly = \(\) => this\.codeReadOnly\(\)/);
  assert.match(engine, /if \(!this\.releaseLayout\(\) && !this\.codeReadOnly\(\)\) return null;/, 'the boot pass runs in a checkout install in Normal mode too');
});

test('D80/D57 offending mounts: release layout every Developer mount; checkout outside Developer Mode the writable ones; Developer Mode none', () => {
  const f = (release, readOnly) => LifecycleEngine.prototype.offendingDeveloperMounts.call({ releaseLayout: () => release, codeReadOnly: () => readOnly }, RW);
  assert.deepEqual(f(true, true), RW);
  assert.deepEqual(f(false, true), [RW[0]]);
  assert.deepEqual(f(false, false), []);
});

// ── ALPHA-CLOSE-1 / D80: a switch-off on a fresh checkout (no builds) builds the system apps it restarts first ──

/** An engine for prepareReadOnlyCode: survivors `listed`, serve states `states` (changed by a successful build). */
function prepEngine(listed, { states = {}, buildOk = true, buildThrows = false, appDirs = {}, manifests = {} } = {}) {
  const calls = [];
  const st = { ...states };
  const fake = {
    instances: new Map(),
    listAllSurvivors: async () => listed,
    switchOffTodo: LifecycleEngine.prototype.switchOffTodo,
    registry: { getById: (appId) => ({ id: appId, appDir: appDirs[appId] ?? `/workspace/apps/${appId}`, ...(manifests[appId] ?? {}) }) },
    isEnabled: () => true,
    stop: async (id) => { calls.push(`stop ${id}`); }, start: async (appId) => { calls.push(`start ${appId}`); return `${appId}-9`; },
    builds: {
      serveStateOf: (appId) => st[appId] ?? { mode: 'prod', reason: 'built' },
      buildApp: async (appId) => {
        calls.push(`build ${appId}`);
        if (buildThrows) throw new Error('builder unavailable');
        if (buildOk) st[appId] = { mode: 'prod', reason: 'built' };
        return buildOk ? { appId, ok: true, built: true, ms: 1, state: st[appId] }
          : { appId, ok: false, built: false, output: 'x\nerror: Cannot find module astro', ms: 1, state: st[appId] };
      },
    },
  };
  return { calls, st, run: () => LifecycleEngine.prototype.prepareReadOnlyCode.call(fake) };
}
const NOB = { mode: 'dev', reason: 'no-build' };
const RWS = (id) => [{ target: `/workspace/apps/${id}`, writable: true }];

test('D80 switch-off on a fresh checkout: a restarted system app with no build is built first (the regular build), then the switch may go on', async () => {
  const e = prepEngine([sv('com.aura.settings-1', 'com.aura.settings', RWS('com.aura.settings')), sv('com.aura.counter-2', 'com.aura.counter', RWS('com.aura.counter'))],
    { states: { 'com.aura.settings': NOB, 'com.aura.counter': { mode: 'dev', reason: 'changed' } } });
  assert.equal(await e.run(), null);
  assert.deepEqual(e.calls, ['build com.aura.settings', 'build com.aura.counter'], 'built, nothing stopped or started here');
});

test('D80 switch-off: builds present = no rebuild (no extra cost); read-only binds, own-entrypoint and data-volume apps need none', async () => {
  const e = prepEngine([
    sv('com.aura.settings-1', 'com.aura.settings', RWS('com.aura.settings')),
    sv('com.aura.notepad-1', 'com.aura.notepad', [{ target: '/workspace/apps/com.aura.notepad', writable: false }]),
    sv('com.aura.terminal-1', 'com.aura.terminal', RWS('com.aura.terminal')),
    sv('io.x-1', 'io.x', RWS('io.x')),
  ], { states: { 'com.aura.notepad': NOB, 'com.aura.terminal': { mode: 'dev', reason: 'own-entrypoint' }, 'io.x': NOB }, appDirs: { 'io.x': '/data/scopes/global/apps/io.x' } });
  assert.equal(await e.run(), null);
  assert.deepEqual(e.calls, [], 'no build at all');
});

test('D80 switch-off fails closed BEFORE any restart: a build that fails (or throws) refuses with mode-switch-needs-build naming the apps and the fix', async () => {
  const listed = [sv('com.aura.nexus-1', 'com.aura.nexus', RWS('com.aura.nexus')), sv('com.aura.console-1', 'com.aura.console', RWS('com.aura.console'))];
  const e = prepEngine(listed, { states: { 'com.aura.nexus': NOB, 'com.aura.console': NOB }, buildOk: false });
  const r = await e.run();
  assert.equal(r.error, 'mode-switch-needs-build');
  assert.equal(r.category, 'provisioning-failed');
  assert.deepEqual(r.apps.map((a) => a.appId), ['com.aura.nexus', 'com.aura.console']);
  assert.match(r.apps[0].reason, /the build failed: error: Cannot find module astro/);
  assert.match(r.message, /Nothing was restarted/);
  assert.match(r.hint, /aura build app com\.aura\.nexus|aura dev rebuild/);
  assert.ok(!e.calls.some((c) => c.startsWith('stop') || c.startsWith('start')), 'no restart');
  const t = await prepEngine(listed, { states: { 'com.aura.nexus': NOB }, buildThrows: true }).run();
  assert.equal(t.error, 'mode-switch-needs-build');
  assert.match(t.apps[0].reason, /builder unavailable/);
  // A dev-only system app cannot get a build: refused too (it could not start read-only either).
  const d = await ensureSwitchBuilds([{ instanceId: 'a-1', appId: 'a', inPool: false, preview: false, mounts: [] }], {
    manifest: () => ({ id: 'a' }), isEnabled: () => true, systemCode: () => true,
    serveState: () => ({ mode: 'dev', reason: 'dev-only' }), build: async () => ({ ok: true, built: false, skipped: 'dev-only', state: { mode: 'dev', reason: 'dev-only' } }), log: () => {},
  });
  assert.equal(d.refusal?.error, 'mode-switch-needs-build');
  assert.match(d.refusal.apps[0].reason, /no build it can serve \(dev-only\)/);
});

test('D80 switch-off: RO stays forced in Normal for system code whatever the serve mode (the build is what makes it startable)', () => {
  const runner = readFileSync(new URL('../src/app-manager/ContainerRunner.ts', import.meta.url), 'utf-8');
  assert.match(runner, /if \(systemCodeReadOnly && systemTreeRel\(ctx\.appDir\) !== null\) return true;/);
});
