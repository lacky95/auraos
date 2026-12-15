// Re-adoption after a shell restart: the survivor scan and the adoption of
// what it finds. Live 2026-11-25: the scan's `docker ps --format {{json .}}`
// made the daemon compute every container's disk size, timed out at boot, and
// the failure looked like "no survivors" — nothing was adopted, sidecars of
// the survivors were reaped, and the untracked containers kept running.
//
// A fake `docker` on PATH answers the scan (no Docker needed).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deriveScope } from '../dist/runtimes/container/ownership.js';
import { ContainerRunner } from '../dist/app-manager/ContainerRunner.js';
import { LifecycleEngine } from '../dist/app-manager/LifecycleEngine.js';
import { PortAllocator } from '../dist/app-manager/PortAllocator.js';
import { containerRuntime } from '../dist/runtimes/container/index.js';

let dir;
let savedPath;
const psLog = () => (existsSync(join(dir, 'ps.log')) ? readFileSync(join(dir, 'ps.log'), 'utf-8') : '');

/** One `docker inspect` answer. `env` and `labels` as docker reports them. */
function container(name, { env = {}, labels = {}, ip = '172.26.0.9' } = {}) {
  writeFileSync(join(dir, `${name}.json`), JSON.stringify({
    Config: { Env: Object.entries(env).map(([k, v]) => `${k}=${v}`), Labels: labels },
    State: { Pid: 4242 },
    NetworkSettings: { Networks: { 'aura-net': { IPAddress: ip } } },
  }));
}
const appEnv = (appId, instanceId, port = 4001) => ({ APP_ID: appId, APP_INSTANCE_ID: instanceId, APP_PORT: String(port) });
// D121 F1: the ownership labels a survivor of this installation carries (spawn writes them).
const OWN = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-8888-4777-8666-555555555555';
const owned = (appId, instanceId, extra = {}, systemId = OWN) => ({ 'aura.system-id': systemId, 'aura.managed-by': 'auraos', 'aura.kind': 'instance',
  'aura.logical': instanceId, 'aura.contract': '1', 'aura.app': appId, ...extra });

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'readopt-scan-'));
  const docker = join(dir, 'docker');
  writeFileSync(docker, `#!/bin/sh
D="${dir}"
case "$1" in
  ps) echo "$*" >> "$D/ps.log"; [ -f "$D/ps.fail" ] && exit 1; cat "$D/ps.out" ;;
  inspect) [ -f "$D/$2.slow" ] && { echo "error during connect: context deadline exceeded" >&2; exit 1; }
           cat "$D/$2.json" 2>/dev/null || { echo "Error: No such object: $2" >&2; exit 1; } ;;
  *) exit 1 ;;
esac
`);
  chmodSync(docker, 0o755);
  savedPath = process.env.PATH;
  process.env.PATH = `${dir}:${savedPath}`;

  container('aura-shell', { env: appEnv('x', 'x') });
  container('aura-com.aura.terminal-3', { env: appEnv('com.aura.terminal', 'com.aura.terminal-3'), labels: owned('com.aura.terminal', 'com.aura.terminal-3', { 'aura.owner': 'default', 'aura.token.nonce': 'n3' }) });
  // A warm-pool member is spawned without an owner; docker labels never change on claim.
  container('aura-com.aura.terminal-4', { env: appEnv('com.aura.terminal', 'com.aura.terminal-4'), labels: owned('com.aura.terminal', 'com.aura.terminal-4') });
  container('aura-io.ex.board', { env: appEnv('io.ex.board', 'io.ex.board', 4013), labels: owned('io.ex.board', 'io.ex.board', { 'aura.owner': 'default' }) });
  // D121: never adopted: another installation's instance with the same id, a legacy unlabelled one, a half-labelled
  // one of this systemId, one whose env disagrees with its labels.
  container('aura-9f9f9f9f-io.ex.board', { env: appEnv('io.ex.board', 'io.ex.board', 4013), labels: owned('io.ex.board', 'io.ex.board', { 'aura.token.nonce': 'theirs' }, OTHER) });
  container('aura-io.legacy.app-1', { env: appEnv('io.legacy.app', 'io.legacy.app-1'), labels: { 'aura.owner': 'default', 'aura.token.nonce': 'old' } });
  container('aura-io.half.app-1', { env: appEnv('io.half.app', 'io.half.app-1'), labels: { 'aura.system-id': OWN, 'aura.token.nonce': 'half' } });
  container('aura-io.lie.app-1', { env: appEnv('io.lie.app', 'io.other-1'), labels: owned('io.lie.app', 'io.lie.app-1') });
  container('aura-io.ex.board--db', { env: appEnv('io.ex.board', 'io.ex.board'), labels: { 'aura.parent': 'io.ex.board' } });
  container('aura-aura-base-1', { labels: { 'com.docker.compose.project': 'aura' } });
  writeFileSync(join(dir, 'ps.out'), [
    'aura-shell', 'aura-com.aura.terminal-3', 'aura-com.aura.terminal-4',
    'aura-io.ex.board', 'aura-io.ex.board--db', 'aura-aura-base-1', 'aura-gone',
    'aura-9f9f9f9f-io.ex.board', 'aura-io.legacy.app-1', 'aura-io.half.app-1', 'aura-io.lie.app-1',
  ].join('\n') + '\n');
});
after(() => { process.env.PATH = savedPath; rmSync(dir, { recursive: true, force: true }); });

const runner = () => Object.assign(Object.create(ContainerRunner.prototype), { ownedBy: { systemId: () => OWN, scope: () => deriveScope(OWN) } });

test('the scan lists names only: no {{json .}}, which makes docker compute container sizes', async () => {
  rmSync(join(dir, 'ps.log'), { force: true });
  await runner().listOrphanRecords();
  const args = psLog();
  assert.match(args, /--format \{\{\.Names\}\}/);
  assert.doesNotMatch(args, /json|Size/);
  // D121 F1: candidates by this installation's labels, never by a name prefix.
  assert.match(args, new RegExp(`--filter label=aura.system-id=${OWN} --filter label=aura.kind=instance`));
  assert.doesNotMatch(args, /name=aura-/);
});

test('D121 F1: only instances whose ownership labels verify for this systemId are adopted; foreign, legacy, half-labelled and env-disagreeing ones are not (and nothing of theirs is read)', async () => {
  const recs = await runner().listOrphanRecords();
  const ids = recs.map((r) => r.instanceId);
  for (const not of ['io.legacy.app-1', 'io.half.app-1', 'io.lie.app-1', 'io.other-1']) assert.ok(!ids.includes(not), not);
  assert.equal(recs.filter((r) => r.instanceId === 'io.ex.board').length, 1, 'the foreign instance with the same id is not a second survivor');
  assert.ok(!recs.some((r) => ['theirs', 'old', 'half'].includes(r.tokenNonce)), 'no token nonce from a resource that is not owned (F8)');
  // No ownership identity: the survivors are unknown, never "none".
  assert.equal(await Object.create(ContainerRunner.prototype).listOrphanRecords(), null);
  assert.equal(await Object.assign(Object.create(ContainerRunner.prototype), { ownedBy: { systemId: () => { throw new Error('no system.json'); } } }).listOrphanRecords(), null);
});

test('every app container is found from its env; the shell, sidecars and foreign containers are not', async () => {
  const recs = await runner().listOrphanRecords();
  assert.deepEqual(recs.map((r) => r.instanceId).sort(), ['com.aura.terminal-3', 'com.aura.terminal-4', 'io.ex.board']);
  const t3 = recs.find((r) => r.instanceId === 'com.aura.terminal-3');
  assert.equal(t3.appId, 'com.aura.terminal');
  assert.equal(t3.port, 4001);
  assert.equal(t3.hostname, 'aura-com.aura.terminal-3');
  assert.equal(t3.ownerLabel, 'default');
  assert.equal(t3.tokenNonce, 'n3');
  assert.equal(recs.find((r) => r.instanceId === 'com.aura.terminal-4').ownerLabel, undefined);
});

test('a failed scan is null ("unknown"), never an empty list ("no survivors")', async () => {
  writeFileSync(join(dir, 'ps.fail'), '');
  try { assert.equal(await runner().listOrphanRecords(), null); }
  finally { rmSync(join(dir, 'ps.fail')); }
});

test('a survivor whose inspect fails (not gone) makes the scan incomplete: null, never skipped (live 0.0.51: two instances on port 4002)', async () => {
  writeFileSync(join(dir, 'aura-io.ex.board.slow'), '');
  try { assert.equal(await runner().listOrphanRecords(), null); }
  finally { rmSync(join(dir, 'aura-io.ex.board.slow')); }
  // A container gone between `ps` and `inspect` (aura-gone) is no survivor: skipped, the scan still answers.
  assert.equal((await runner().listOrphanRecords()).length, 3);
});

// ── AppManager.adoptOrphans ────────────────────────────────────────────────

function fakeManager(records, { pooled = [], running = [] } = {}) {
  const calls = { registered: [], tokens: [], exits: [], providers: [], measured: [] };
  const fake = {
    instances: new Map(),
    nextInstanceNum: new Map(),
    fsm: { set: () => {} },
    ports: new PortAllocator(4001, 4010),
    tokens: { register: (id, nonce) => calls.tokens.push([id, nonce]) },
    registry: { getById: (appId) => (appId === 'io.ex.gone' ? undefined : { id: appId }) },
    providers: { registerInstance: (i) => calls.providers.push(i.instanceId) },
    interfaceWriter: { registerInstance: () => {} },
    loadPoolIds: () => new Set(pooled),
    loadPoolHomes() {},
    handleUnexpectedExit: () => {},
    measureAdopted: async (id) => { calls.measured.push(id); },
    tokenlessSurvivors: new Set(),
    modulesWith: LifecycleEngine.prototype.modulesWith,
    adoptFrom: LifecycleEngine.prototype.adoptFrom,
  };
  // 5b CR: adoption goes through the container module's `adoption` group, over the runner's surface.
  const module = containerRuntime({
    capabilities: () => ContainerRunner.prototype.capabilities.call({}),
    listOrphanRecords: async () => records,
    isRunning: (id) => running.includes(id),
    registerAdopted: (o) => calls.registered.push(o.instanceId),
    onExit: (id) => calls.exits.push(id),
  });
  fake.runtimes = { list: () => [module] };
  return { fake, calls, adopt: () => LifecycleEngine.prototype.adoptOrphans.call(fake) };
}
const rec = (instanceId, appId, extra = {}) => ({ instanceId, appId, port: 4001, hostname: `aura-${instanceId}`, pid: 1, tokenNonce: `n-${instanceId}`, ...extra });

test('a failed scan adopts nothing and reports it (the caller retries)', async () => {
  const { fake, adopt } = fakeManager(null);
  assert.equal(await adopt(), false);
  assert.equal(fake.instances.size, 0);
});

test('owner label cases: labelled, unlabelled (pre-owner or claimed pool member), idle pool member', async () => {
  const { fake, calls, adopt } = fakeManager([
    rec('com.aura.terminal-3', 'com.aura.terminal', { ownerLabel: 'default', tokenNonce: 'n3' }),
    rec('com.aura.terminal-4', 'com.aura.terminal', { tokenNonce: undefined }),
    rec('com.aura.terminal-5', 'com.aura.terminal', { tokenNonce: undefined }),
    rec('io.ex.board', 'io.ex.board', { ownerLabel: 'BAD OWNER', tokenNonce: undefined }),
  ], { pooled: ['com.aura.terminal-5'] });
  assert.equal(await adopt(), true);
  const i = (id) => fake.instances.get(id);
  assert.equal(i('com.aura.terminal-3').owner, 'default');
  assert.equal(i('com.aura.terminal-3').state, 'resumed');
  assert.equal(i('com.aura.terminal-3').sandbox, 'container');
  assert.equal(i('com.aura.terminal-4').owner, 'default');
  assert.equal(i('com.aura.terminal-4').inPool, false);
  assert.equal(i('com.aura.terminal-5').owner, undefined);
  assert.equal(i('com.aura.terminal-5').inPool, true);
  assert.equal(i('io.ex.board').owner, 'default', 'a malformed label falls back to the local owner');
  assert.deepEqual(calls.tokens, [['com.aura.terminal-3', 'n3']]);
  assert.equal(calls.registered.length, 4);
  assert.equal(calls.exits.length, 4, 'every survivor has its exit watcher');
  // D89 (owner answer 5): only the one with a workload token stays adopted and gets the lifecycle checks
  // again (F0a); the tokenless ones are stopped through their lifecycle by init and start fresh.
  assert.deepEqual(calls.measured, ['com.aura.terminal-3']);
  assert.deepEqual([...fake.tokenlessSurvivors].sort(), ['com.aura.terminal-4', 'com.aura.terminal-5', 'io.ex.board']);
  assert.equal(fake.nextInstanceNum.get('com.aura.terminal'), 5, 'new spawns never reuse an adopted name');
});

test('a late pass (reconciler) skips instances already tracked or still the runner\'s', async () => {
  const { fake, calls, adopt } = fakeManager([
    rec('com.aura.docs', 'com.aura.docs'),
    rec('com.aura.terminal-2', 'com.aura.terminal'),
    rec('com.aura.notepad', 'com.aura.notepad'),
  ], { running: ['com.aura.terminal-2'] });
  const tracked = { instanceId: 'com.aura.docs', appId: 'com.aura.docs', state: 'resumed' };
  fake.instances.set('com.aura.docs', tracked);
  assert.equal(await adopt(), true);
  assert.equal(fake.instances.get('com.aura.docs'), tracked, 'untouched');
  assert.equal(fake.instances.has('com.aura.terminal-2'), false, 'mid-stop: not adopted back');
  assert.deepEqual(calls.registered, ['com.aura.notepad']);
  assert.deepEqual(calls.measured, ['com.aura.notepad']);
});

test('adopted ports stay taken: the next spawn gets another port', async () => {
  const { fake, adopt } = fakeManager([
    rec('com.aura.terminal-1', 'com.aura.terminal', { port: 4001 }),
    rec('com.aura.docs', 'com.aura.docs', { port: 4003 }),
  ]);
  assert.equal(await adopt(), true);
  assert.ok(fake.ports.isInUse(4001) && fake.ports.isInUse(4003));
  const next = [await fake.ports.allocate('a'), await fake.ports.allocate('b')];
  assert.ok(!next.includes(4001) && !next.includes(4003), `got ${next}`);
});

test('after adoption every running UI instance holds its App Host slot; pool members and services do not; never while adoption is pending', async () => {
  const claimed = [];
  const released = [];
  const slots = { 'com.aura.terminal': ['com.aura.terminal-1', 'com.aura.terminal-9'] };
  const manifests = { 'com.aura.terminal': {}, 'com.aura.svc': { componentType: 'service' } };
  const fake = {
    adoptionPending: false,
    instances: new Map([
      ['com.aura.terminal-1', { instanceId: 'com.aura.terminal-1', appId: 'com.aura.terminal', state: 'resumed' }],
      ['com.aura.terminal-3', { instanceId: 'com.aura.terminal-3', appId: 'com.aura.terminal', state: 'resumed' }],
      ['com.aura.terminal-5', { instanceId: 'com.aura.terminal-5', appId: 'com.aura.terminal', state: 'resumed', inPool: true }],
      ['com.aura.svc', { instanceId: 'com.aura.svc', appId: 'com.aura.svc', state: 'resumed' }],
      ['com.aura.terminal-7', { instanceId: 'com.aura.terminal-7', appId: 'com.aura.terminal', state: 'stopping' }],
    ]),
    registry: { getAll: () => Object.keys(manifests).map((id) => ({ id })), getById: (id) => manifests[id] },
    claimHostSlot: async (appId, id) => { claimed.push(id); },
  };
  const lifecycle = {
    releaseDeadSlots: async (appId, isLive) => { for (const id of slots[appId] ?? []) if (!isLive(id)) released.push(id); },
  };
  const settleSlots = (f) => LifecycleEngine.prototype.settleAdoptedSlots.call(f, lifecycle);
  await settleSlots(fake);
  assert.deepEqual(released, ['com.aura.terminal-9'], 'a slot whose instance did not survive is freed');
  assert.deepEqual(claimed, ['com.aura.terminal-1', 'com.aura.terminal-3'], 'held or restored (assignSlot is idempotent)');
  claimed.length = 0; released.length = 0;
  await settleSlots({ ...fake, adoptionPending: true });
  assert.deepEqual([claimed, released], [[], []], 'survivors unknown: nothing freed, nothing claimed');
});

test('while the survivors are unknown, sidecars are never reaped', async () => {
  const fake = {
    adoptionPending: true,
    runtimes: { list: () => [{ workloads: { list: async () => { throw new Error('must not list'); } } }] },
  };
  await LifecycleEngine.prototype.syncSidecars.call(fake, 1);
});

test('M6: boot tries the scan once and leaves retries to the reconciler; the runner refuses survivors meanwhile; inspect is async', async () => {
  // D7: init's adoption step is the lifecycle's bootAdopt (LifecycleEngine.ts), called once from AppManager.init.
  const facade = readFileSync(new URL('../src/app-manager/AppManager.ts', import.meta.url), 'utf-8');
  const facadeInit = facade.slice(facade.indexOf('async init(): Promise<void> {'), facade.indexOf('dispose(): void {'));
  assert.equal((facadeInit.match(/this\.lifecycle\.bootAdopt\(\)/g) ?? []).length, 1, 'one boot adoption in init');
  const src = readFileSync(new URL('../src/app-manager/LifecycleEngine.ts', import.meta.url), 'utf-8');
  const init = src.slice(src.indexOf('async bootAdopt(): Promise<void> {'), src.indexOf('prePullAll(): void {'));
  assert.equal((init.match(/this\.adoptOrphans\(\)/g) ?? []).length, 1, 'one try in init');
  assert.doesNotMatch(init, /setTimeout/, 'no sleep in init');
  assert.match(src, /survivorsUnknown = \(\) => this\.adoptionPending/);
  const runnerSrc = readFileSync(new URL('../src/app-manager/ContainerRunner.ts', import.meta.url), 'utf-8');
  const scan = runnerSrc.slice(runnerSrc.indexOf('public async listOrphanRecords()'), runnerSrc.indexOf('public registerAdopted('));
  assert.doesNotMatch(scan, /execSync/, 'no blocking docker call in the scan');
  assert.match(runnerSrc, /survivorsUnknown: \(\) => this\.survivorsUnknown\(\)/);
  // The async inspect still reads every survivor.
  const recs = await runner().listOrphanRecords();
  assert.equal(recs.length, 3);
});

test('a port two survivors share is given back only when the last of them goes', () => {
  const released = [];
  const fake = {
    instances: new Map([
      ['com.aura.console', { instanceId: 'com.aura.console', port: 4004 }],
      ['com.aura.counter-4', { instanceId: 'com.aura.counter-4', port: 4004 }],
    ]),
    ports: { release: (p) => released.push(p) },
  };
  const release = (id) => LifecycleEngine.prototype.releasePort.call(fake, 4004, id);
  release('com.aura.console');
  assert.deepEqual(released, [], 'Counter still holds 4004');
  fake.instances.delete('com.aura.console');
  release('com.aura.counter-4');
  assert.deepEqual(released, [4004]);
});

test('a pending adoption is retried once for concurrent callers, then survivors are reconciled', async () => {
  let scans = 0; let survivors = 0;
  let answer = false;
  const fake = {
    adoptionPending: true, adoptionRetry: null, catalog: { hostsReady: false },
    adoptOrphans: async () => { scans++; await new Promise((r) => setTimeout(r, 10)); return answer; },
    reconcileSurvivors: async () => { survivors++; },
    // 5b CR: a survivor without a workload token is stopped after the adoption, never adopted.
    stopTokenlessSurvivors: async () => { tokenless++; },
    // U step 9 before step 11: service survivors on another release's code (a late pass starts them again).
    stopReleaseSwitchSurvivors: async (o) => { switchPasses.push(o.startAgain); },
  };
  const switchPasses = [];
  let tokenless = 0;
  const retry = () => LifecycleEngine.prototype.retryAdoption.call(fake);
  await Promise.all([retry(), retry(), retry()]);
  assert.deepEqual([scans, survivors, fake.adoptionPending], [1, 0, true], 'one scan for all; still unknown');
  answer = true;
  await retry();
  assert.deepEqual([scans, survivors, tokenless, fake.adoptionPending, fake.adoptionRetry], [2, 1, 1, false, null]);
  assert.deepEqual(switchPasses, [true], 'a late adoption switches stale-release services and starts them itself');
  await retry();
  assert.equal(scans, 2, 'nothing pending: no scan');
});

test('a spawn while the survivors are unknown retries the adoption before it takes an instance name or a port', () => {
  const src = readFileSync(new URL('../src/app-manager/LifecycleEngine.ts', import.meta.url), 'utf-8');
  const spawn = src.slice(src.indexOf('  async spawnInstance('));
  const retry = spawn.indexOf('await this.retryAdoption()');
  assert.ok(retry > 0, 'spawnInstance retries the adoption');
  assert.ok(retry < spawn.indexOf('this.allocateInstanceId(') && retry < spawn.indexOf('this.ports.allocate('));
});

test('adopting a survivor on a port another instance holds says so (and keeps both)', async () => {
  const { fake, adopt } = fakeManager([rec('io.ex.board', 'io.ex.board', { port: 4002 })]);
  fake.instances.set('com.aura.webviewer', { instanceId: 'com.aura.webviewer', appId: 'com.aura.webviewer', state: 'resumed', port: 4002 });
  const warned = [];
  const warn = console.warn; console.warn = (m) => warned.push(String(m));
  try { assert.equal(await adopt(), true); } finally { console.warn = warn; }
  assert.ok(fake.instances.has('io.ex.board') && fake.ports.isInUse(4002));
  assert.ok(warned.some((m) => /io\.ex\.board on port 4002, which com\.aura\.webviewer holds too/.test(m)), warned.join('\n'));
});

// Build isolation (owner decision 2A, R2): each production start runs from its own copy of the build
// (appBuild.ts prepareServe, <data>/aura/runtime/<inst>/dist). A shell restart must leave no orphaned copies, and
// must not take one away from a survivor.
test('after adoption the copies of the build of instances that did not survive are dropped; survivors keep theirs', async () => {
  const data = mkdtempSync(join(tmpdir(), 'readopt-copies-'));
  try {
    for (const id of ['com.aura.terminal-1', 'com.aura.terminal-2']) {
      mkdirSync(join(data, 'aura', 'runtime', id, 'dist', 'server'), { recursive: true });
      writeFileSync(join(data, 'aura', 'runtime', id, 'dist', 'server', 'entry.mjs'), 'x');
      mkdirSync(join(data, 'aura', 'runtime', id, 'tools'), { recursive: true });
    }
    const fake = {
      dataDir: data,
      instances: new Map([['com.aura.terminal-1', { instanceId: 'com.aura.terminal-1' }]]),
      osSidecars: { reconcile: async () => {}, liveConsumerKeys: () => [] },
      mounts: { reconcile: () => {} },
      portExpose: { reconcile: () => {} },
    };
    await LifecycleEngine.prototype.reconcileSurvivors.call(fake);
    assert.ok(existsSync(join(data, 'aura', 'runtime', 'com.aura.terminal-1', 'dist', 'server', 'entry.mjs')), 'the survivor keeps its copy');
    assert.ok(!existsSync(join(data, 'aura', 'runtime', 'com.aura.terminal-2', 'dist')), 'the gone instance\'s copy is dropped');
    assert.ok(existsSync(join(data, 'aura', 'runtime', 'com.aura.terminal-2', 'tools')), 'only the copy');
  } finally { rmSync(data, { recursive: true, force: true }); }
});

test('build copies: dropped on both destroy paths and with a dead record; no prune while the survivors are unknown', () => {
  const src = readFileSync(new URL('../src/app-manager/LifecycleEngine.ts', import.meta.url), 'utf-8');
  // One place (dropRecord), run by stop, forceKill and the reconciler's drop of a dead record.
  assert.equal(src.match(/clearBuildSnapshot\(this\.dataDir, (inst\.)?instanceId\)/g)?.length, 1);
  const drop = src.slice(src.indexOf('  private dropRecord('), src.indexOf('  private handleUnexpectedExit('));
  assert.match(drop, /clearBuildSnapshot\(this\.dataDir, instanceId\)/);
  assert.equal(src.match(/this\.dropRecord\(/g)?.length, 3, 'stop, forceKill, the dead-record drop');
  // D4: the build lives in builds/BuildService.ts; the composition (D7: system/compose.ts) hands it the lifecycle's adoption state and the facade's instances.
  const facade = readFileSync(new URL('../src/system/compose.ts', import.meta.url), 'utf-8');
  assert.match(facade, /adoptionPending: \(\) => lifecycle\.adoptionPending,/);
  assert.match(facade, /getInstancesByApp: \(appId\) => mgr\(\)\.getInstancesByApp\(appId\),/);
  const svc = readFileSync(new URL('../src/builds/BuildService.ts', import.meta.url), 'utf-8');
  const build = svc.slice(svc.indexOf('async buildApp('), svc.indexOf('async ensureProductionBuild('));
  assert.match(build, /installBuild\(manifest\.appDir, \{ prune: !this\.lifecycle\.adoptionPending\(\) && this\.lifecycle\.getInstancesByApp\(appId\)\.length === 0 \}\)/);
});

test('D121 F1: every instance is spawned with the ownership labels adoption verifies (system ownership + app); none without an identity', async () => {
  const args = runner().ownershipLabelArgs({ kind: 'instance', logical: 'io.ex.board-2', app: 'io.ex.board' });
  const labels = Object.fromEntries(args.filter((_, i) => i % 2 === 1).map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]));
  assert.deepEqual(labels, owned('io.ex.board', 'io.ex.board-2'));
  assert.ok(args.filter((_, i) => i % 2 === 0).every((a) => a === '--label'));
  assert.deepEqual(Object.create(ContainerRunner.prototype).ownershipLabelArgs({ kind: 'instance', logical: 'x', app: 'x' }), []);
  const src = readFileSync(new URL('../src/app-manager/ContainerRunner.ts', import.meta.url), 'utf-8');
  const build = src.slice(src.indexOf('private buildDockerArgs('), src.indexOf('private buildDockerEnvFile('));
  assert.match(build, /this\.ownershipLabelArgs\(\{ kind: 'instance', logical: instanceId, app: appId \}\)/);
  const spawn = src.slice(src.indexOf('async spawn(instanceId'), src.indexOf('public appDataVolumeMountpoint('));
  assert.match(spawn, /if \(!this\.ownedBy\) throw/);
  await assert.rejects(Object.create(ContainerRunner.prototype).spawn.call(Object.assign(Object.create(ContainerRunner.prototype), { ownershipGate: () => {}, ownedBy: null }), 'io.x-1', 'io.x', 4001, {}, {}),
    /no ownership identity/);
});
