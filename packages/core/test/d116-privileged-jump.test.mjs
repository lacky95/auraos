// D116 J1–J7 (owner spec d116-consolidated-owner.md §2–§8, §14): the privileged jump model.
//   - ARI `sessions.identity.root`: container conditional (named prerequisites), PRoot unsupported; the
//     kernel's refusal texts (§4.1: supported / conditional / unsupported, never a silent fallback);
//   - root homes: `root` (the target's /root) and `private` (idmapped, the owner named, never chowned);
//     the Docker socket stays the `aura master` session's only;
//   - the master target (§2.2, §6): owner only, own mount + network namespace, masks, /workspace read-only;
//   - root grants bound to target, HOME, runtime configuration and session; never detachable;
//   - shared-instance mutual exclusion (§8), atomic under concurrent opens.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SessionBroker, enterSpec } from '../dist/sessions/SessionBroker.js';
import { containerBrokerOps } from '../dist/runtimes/container/sessionBroker.js';
import { ExecBridge, MASTER_TARGET, parseSessionOpen } from '../dist/sessions/ExecBridge.js';
import { createExecutionContexts } from '../dist/sessions/index.js';
import { masterMasks } from '../dist/sessions/ExecutionContexts.js';
import { kernelHomeResolver } from '../dist/homes/HomeResolver.js';
import { moduleFeatures, requireRootSession } from '../dist/index.js';
import { containerRuntime } from '../dist/runtimes/container/index.js';
import { prootRuntime } from '../dist/runtimes/proot/index.js';
import { ContainerRunner } from '../dist/app-manager/ContainerRunner.js';
import { ProotRunner } from '../dist/app-manager/ProotRunner.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CID = 'a'.repeat(64);
const DONOR = 'b'.repeat(64);
const CONTAINER = ContainerRunner.prototype.capabilities.call({});

const containerModule = (runner = {}) => containerRuntime(Object.assign({
  capabilities: (s) => ContainerRunner.prototype.capabilities.call({}, s), toolsDir: () => '/x', getHost: () => null, getPort: () => null,
}, runner), { toolsMode: () => 'hardlink' });
const prootModule = () => prootRuntime({
  capabilities: (s) => ProotRunner.prototype.capabilities.call({}, s), toolsDir: () => '/x', getHost: () => null, getPort: () => null,
}, { baseRootfs: tmpdir(), env: { AURA_USE_PROOT: 'true' } });

// ─── §4: the runtime feature ─────────────────────────────────────────────

test('J7: sessions.identity.root — container conditional (aura-root, idmap) with the master constraint; PRoot unsupported', () => {
  const c = moduleFeatures(containerModule(), {}).find((f) => f.id === 'sessions.identity.root');
  assert.deepEqual([c.support, c.prerequisites, c.constraints.master, c.constraints.dockerSocket, c.constraints.detachable],
    ['conditional', ['root-option-enabled', 'idmap-mounts'], true, false, false]);
  const p = moduleFeatures(prootModule(), { placement: 'master' }).find((f) => f.id === 'sessions.identity.root');
  assert.equal(p.support, 'unsupported');
});

test('§4.1: supported proceeds; conditional names the configuration and how; unsupported refuses before a session (no fallback)', () => {
  const ok = { target: 'io.x-1', home: 'private', rootEnabled: true, idmap: true };
  requireRootSession(containerModule(), {}, ok);
  requireRootSession(containerModule(), {}, { ...ok, home: 'root', idmap: false }, 'root HOME needs no idmapped mount');
  assert.throws(() => requireRootSession(prootModule(), { placement: 'master' }, ok), (e) => {
    assert.equal(e.code, 'feature-unsupported');
    assert.match(e.message, /^Cannot create root session\.\n\nTarget: io\.x-1\nRuntime: proot\nReason: Root sessions are not supported by this runtime\.\n\nThe application remains available in normal user mode\.$/);
    return true;
  });
  assert.throws(() => requireRootSession(containerModule(), {}, { ...ok, rootEnabled: false }), (e) => {
    assert.match(e.message, /^Root sessions are supported by this runtime,\nbut root execution is not enabled in its current configuration\./);
    assert.match(e.message, /Runtime: container\n/);
    assert.match(e.message, /Required configuration: the security option aura-root = enabled \(the owner: aura admin security set aura-root enabled/);
    assert.match(e.message, /Enable the required runtime configuration and retry\.$/);
    return true;
  });
  assert.throws(() => requireRootSession(containerModule(), {}, { ...ok, idmap: false }), (e) => {
    assert.match(e.message, /idmapped mounts on the data filesystem/);
    assert.match(e.hint, /--root --root-home/);
    return true;
  });
  // A prerequisite this kernel does not know is unmet (fail closed).
  const odd = { descriptor: { id: 'x' }, capabilities: () => CONTAINER, featureOverrides: () => ({ 'sessions.identity.root': { support: 'conditional', prerequisites: ['quantum'] } }) };
  assert.throws(() => requireRootSession(odd, {}, ok), /Required configuration: quantum/);
  const bare = { descriptor: { id: 'x' }, capabilities: () => CONTAINER, featureOverrides: () => ({ 'sessions.identity.root': { support: 'conditional' } }) };
  assert.throws(() => requireRootSession(bare, {}, ok), /aura-root/, 'a conditional without named prerequisites is never accepted');
});

// ─── the helper input ────────────────────────────────────────────────────

const spec = (o = {}) => ({
  sessionId: 's-1', instanceId: 'io.test.app-1', kind: 'user', home: { mode: 'private', hostPath: '/data/aura/home/default', path: '/home/alice' },
  uid: 1000, gid: 1000, groups: [1000], env: { HOME: '/home/alice' }, argv: ['bash'], tty: true, cols: 80, rows: 24, ...o,
});
const ROOT = { kind: 'root', uid: 0, gid: 0, groups: [] };
const T = { containerId: CID, pid: 4321 };
const MT = { ...T, master: { seccompFrom: { containerId: DONOR, pid: 777 } } };
const ISO = { masks: masterMasks('/data'), readOnly: ['/workspace'], network: 'outbound' };
const ISO_NONE = { ...ISO, network: 'none' };

test('§2.3/§2.4/§5: root homes — /root (no Private Home) or the Private Home idmapped with its owner; never the socket', () => {
  const rh = enterSpec(spec({ ...ROOT, home: { mode: 'root', hostPath: null, path: '/root' } }), T);
  assert.deepEqual([rh.kind, rh.home, rh.homePath, rh.homeTarget, rh.homeOwner, rh.socket], ['root', 'root', undefined, '/root', undefined, undefined]);
  const rp = enterSpec(spec({ ...ROOT, homeOwner: { uid: 1000, gid: 1000 } }), T);
  assert.deepEqual([rp.home, rp.homePath, rp.homeTarget, rp.homeOwner], ['private', '/data/aura/home/default', '/home/alice', [1000, 1000]]);
  const denied = (o, t = T) => assert.throws(() => enterSpec(spec(o), t), (e) => e.code === 'home-denied', JSON.stringify(o));
  denied({ ...ROOT }); // a Private Home without its owner: no idmapped mount possible
  denied({ ...ROOT, homeOwner: { uid: 0, gid: 0 } });
  denied({ homeOwner: { uid: 1000, gid: 1000 } }); // a user session never idmaps
  denied({ ...ROOT, home: { mode: 'root', hostPath: '/data/x', path: '/root' } });
  denied({ ...ROOT, home: { mode: 'root', hostPath: null, path: '/home/alice' } });
  denied({ home: { mode: 'root', hostPath: null, path: '/root' } }); // a user session never gets the root HOME
  denied({ ...ROOT, dockerSocket: true, home: { mode: 'root', hostPath: null, path: '/root' } }); // §7: no socket for --root
  denied({ ...ROOT, dockerSocket: true, homeOwner: { uid: 1000, gid: 1000 } });
});

test('§6: a master-target session always runs isolated (masks, /workspace ro, own network), and only it; never the master operator home', () => {
  const m = enterSpec(spec({ isolation: ISO }), MT);
  assert.deepEqual([m.master, m.seccompContainer, m.seccompPid, m.network, m.netContainer, m.netPid, m.readOnly], [true, DONOR, 777, 'outbound', DONOR, 777, ['/workspace']],
    'outbound: the user\'s own Terminal\'s network namespace (never the master\'s)');
  const n = enterSpec(spec({ isolation: ISO_NONE }), MT);
  assert.deepEqual([n.network, n.netContainer], ['none', undefined]);
  assert.throws(() => enterSpec(spec({ isolation: { ...ISO, network: 'host' } }), MT), (e) => e.code === 'home-denied', 'host is never handed to a runtime');
  assert.deepEqual(m.masks, ['/data', '/run/context', '/run/secrets', '/var/run/docker.sock', '/run/docker.sock']);
  const r = enterSpec(spec({ ...ROOT, home: { mode: 'root', hostPath: null, path: '/root' }, isolation: ISO }), MT);
  assert.equal(r.socket, undefined);
  const denied = (o, t) => assert.throws(() => enterSpec(spec(o), t), (e) => e.code === 'home-denied', JSON.stringify(o));
  denied({}, MT); // the master without isolation
  denied({ isolation: ISO }, T); // isolation off the master
  denied({ ...ROOT, dockerSocket: true, isolation: ISO, home: { mode: 'master', hostPath: '/data/aura/home/master', path: '/root' } }, MT);
  denied({ isolation: { ...ISO, masks: ['relative'] } }, MT);
  assert.throws(() => enterSpec(spec({ isolation: ISO }), { ...T, master: { seccompFrom: { containerId: 'x', pid: 777 } } }), /seccomp/);
});

const helper = (() => {
  const out = join(mkdtempSync(join(tmpdir(), 'session-enter-')), 'aura-session-enter');
  execFileSync('cc', ['-std=gnu11', '-O2', '-Wall', '-Wextra', '-Werror', '-static', '-o', out, join(REPO, 'os', 'session-enter', 'session-enter.c')], { stdio: 'pipe' });
  return out;
})();
const check = (input) => spawnSync(helper, ['check', JSON.stringify(input)], { encoding: 'utf-8' });

test('the launcher accepts the new shapes enterSpec builds and refuses what breaks their rules', () => {
  const rh = check(enterSpec(spec({ ...ROOT, home: { mode: 'root', hostPath: null, path: '/root' } }), T));
  assert.equal(rh.status, 0, rh.stderr);
  assert.match(rh.stdout, /^kind=root home=root .* socket=0 procfs=full selinux=app$/m);
  const rp = check(enterSpec(spec({ ...ROOT, homeOwner: { uid: 1000, gid: 1000 } }), T));
  assert.equal(rp.status, 0, rp.stderr);
  assert.match(rp.stdout, /^idmap=1 owner=1000:1000 master=0 /m);
  const mu = check(enterSpec(spec({ isolation: ISO }), MT));
  assert.equal(mu.status, 0, mu.stderr);
  assert.match(mu.stdout, /^kind=user home=private .* procfs=invisible selinux=app$/m);
  assert.match(mu.stdout, /master=1 masks=5 readOnly=1 network=outbound$/m);
  assert.match(check(enterSpec(spec({ isolation: ISO_NONE }), MT)).stdout, /network=none$/m);
  const mr = check(enterSpec(spec({ ...ROOT, home: { mode: 'root', hostPath: null, path: '/root' }, isolation: ISO }), MT));
  assert.match(mr.stdout, /^kind=root home=root .* procfs=invisible selinux=app$/m, 'root on the master sees only its own processes; SELinux F5: a root jump (no socket) takes the target\'s label');
  for (const r of [rh, rp, mr]) assert.match(r.stdout, /sweep=always$/m, 'M1: no process of a root jump outlives it');
  assert.match(mu.stdout, /sweep=explicit$/m);
  const base = enterSpec(spec({ ...ROOT, home: { mode: 'root', hostPath: null, path: '/root' } }), T);
  const priv = enterSpec(spec({ ...ROOT, homeOwner: { uid: 1000, gid: 1000 } }), T);
  const mbase = enterSpec(spec({ isolation: ISO }), MT);
  for (const [why, input] of [
    ['the root HOME for a user', { ...base, kind: 'user', uid: 1000, gid: 1000 }],
    ['the root HOME off /root', { ...base, homeTarget: '/home/alice' }],
    ['the root HOME with a host path', { ...base, homePath: '/data/x' }],
    ['the socket with the root HOME', { ...base, socket: '/var/run/docker.sock' }],
    ['the socket with an idmapped Private Home', { ...priv, socket: '/var/run/docker.sock' }],
    ['root + Private Home without its owner', { ...priv, homeOwner: undefined }],
    ['an owner of 0', { ...priv, homeOwner: [0, 0] }],
    ['an owner on a user session', { ...mbase, homeOwner: [1000, 1000] }],
    ['a root session that detaches', { ...base, detach: true }],
    ['masks off the master', { ...base, masks: ['/data'] }],
    ['a network mode off the master', { ...base, network: 'none' }],
    ['the master on the host network', { ...mbase, network: 'host' }],
    ['the master without a network mode', { ...mbase, network: undefined }],
    ['outbound without its reference', { ...mbase, netContainer: undefined }],
    ['none joining another namespace', { ...mbase, network: 'none' }],
    ['the master without a seccomp reference', { ...mbase, seccompContainer: undefined }],
    ['a relative mask', { ...mbase, masks: ['data'] }],
    ['the master operator home on the master', { ...mbase, kind: 'root', uid: 0, gid: 0, groups: [], home: 'master', homePath: '/data/m', homeTarget: '/root' }],
  ]) {
    const r = check(input);
    assert.equal(r.status, 125, `${why}: ${r.stdout}${r.stderr}`);
  }
});

test('a master mask that is a symlink hides what it resolves to; a link into an earlier mask (or nowhere) covers nothing', () => {
  // vm5 2a2d473f: the master's /run/context is ContextStore's link to /data/context/system; the helper refused it, so
  // no master session opened (rc 125). Hiding the resolved target hides exactly what the link reaches.
  const dir = mkdtempSync(join(tmpdir(), 'd116-mask-'));
  mkdirSync(join(dir, 'data', 'context', 'system'), { recursive: true });
  symlinkSync(join(dir, 'data', 'context', 'system'), join(dir, 'context'));
  symlinkSync(join(dir, 'gone'), join(dir, 'dangling'));
  writeFileSync(join(dir, 'file'), '');
  const r = spawnSync(helper, ['mask-targets', join(dir, 'context'), join(dir, 'dangling'), join(dir, 'file'), join(dir, 'missing')], { encoding: 'utf-8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trim().split('\n'), [
    `${join(dir, 'context')} -> ${join(dir, 'data', 'context', 'system')}`,
    `${join(dir, 'dangling')} -> (nothing)`,
    `${join(dir, 'file')} -> ${join(dir, 'file')}`,
    `${join(dir, 'missing')} -> (nothing)`,
  ]);
});

// ─── §8: shared-instance mutual exclusion ────────────────────────────────

function liveBroker(t) {
  const dir = mkdtempSync(join(tmpdir(), 'd116-pj-'));
  let n = 0;
  const engine = {
    async execCreate(_c, s) { n++; return `${n}:${s.Cmd[1]}`; },
    async execStart(id) {
      const s = new PassThrough();
      if (!id.endsWith(':enter')) setImmediate(() => s.end());
      return s;
    },
    async execInspect(id) { return { Running: true, Pid: 1000 + Number(id.split(':')[0]) }; },
    async containerInspect() { return { State: { Running: true } }; },
  };
  const helper = join(dir, 'helper-src');
  writeFileSync(helper, '#!/bin/true\n');
  const broker = new SessionBroker({
    engine, image: 'aura-base', dataDir: dir, appDataVolume: 'v', helperBinary: async () => helper, bootId: () => 'b',
    engineSession: () => ({ exited: new Promise(() => {}), close() {}, resize() {}, signal() {}, endInput() {}, write() {} }),
    brokerContainer: containerBrokerOps(async (args) => (args[0] === 'inspect' ? 'true session-broker sid-1 b1 t1' : '')),
    name: () => 'aura-0123abcd-session-broker', owner: () => ({ systemId: 'sid-1', labels: [] }),
  });
  t.after(() => { clearInterval(broker['reaper']); clearInterval(broker['watcher']); });
  return broker;
}
let sid = 0;
const open = (broker, o) => broker.openSession(spec({ sessionId: `s-${++sid}`, ...o }), T, () => {});
const ALICE_ROOT = { ...ROOT, userId: 'default', home: { mode: 'root', hostPath: null, path: '/root' } };
const BOB_USER = { userId: 'u-bob', uid: 100000, gid: 100000, groups: [100000], home: { mode: 'private', hostPath: '/data/aura/home/u-bob', path: '/home/bob' } };
const conflict = (e) => e.code === 'session-conflict' && e.status === 409;

test('§8: a root session never shares an instance with another user\'s session (either order); other instances are free', async (t) => {
  const b = liveBroker(t);
  await open(b, { ...BOB_USER, instanceId: 'io.x-1' });
  await assert.rejects(open(b, { ...ALICE_ROOT, instanceId: 'io.x-1' }), conflict, 'root after another user\'s session');
  await open(b, { ...ALICE_ROOT, instanceId: 'io.x-2' });
  await assert.rejects(open(b, { ...BOB_USER, instanceId: 'io.x-2' }), conflict, 'another user\'s session after a root session');
  await open(b, { userId: 'default', instanceId: 'io.x-2' }); // the root session's own user
  await assert.rejects(open(b, { kind: 'app', home: { mode: 'app', hostPath: null }, uid: 200001, gid: 200001, groups: [], instanceId: 'io.x-2' }), conflict,
    'a session of no known user counts as another user\'s (fail closed)');
  await open(b, { ...BOB_USER, instanceId: 'io.x-3' });
});

test('§8: the check and the reservation are atomic under concurrent opens', async (t) => {
  for (let i = 0; i < 5; i++) {
    const b = liveBroker(t);
    const r = await Promise.allSettled([open(b, { ...ALICE_ROOT, instanceId: 'io.y-1' }), open(b, { ...BOB_USER, instanceId: 'io.y-1' })]);
    assert.equal(r.filter((x) => x.status === 'fulfilled').length, 1, `round ${i}: exactly one opens`);
    assert.ok(conflict(r.find((x) => x.status === 'rejected').reason));
  }
});

// ─── the kernel's decisions ──────────────────────────────────────────────

const USERS = { default: { uid: 1000, gid: 1000, account: 'alice', homePath: '/home/alice' }, 'u-bob': { uid: 100000, gid: 100000, account: 'bob', homePath: '/home/bob' } };
const OWNER = { user: { userId: 'default', role: 'owner' } };
const BOB = { user: { userId: 'u-bob', role: 'member' } };

function kernel({ runAs = 'root', rootOption = 'enabled', idmap = true, sandbox = 'container', policyThrows = false } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'd116-pj-k-'));
  mkdirSync(join(dataDir, 'aura/home/default'), { recursive: true });
  const inst = { appId: 'io.test.app', instanceId: 'io.test.app-1', owner: 'default', runAs, sandbox, ...(runAs === 'app' ? { uid: 200001, gid: 200001 } : { uid: 0, gid: 0 }) };
  const runner = { capabilities: () => CONTAINER, canIdmapMounts: () => ({ ok: idmap }) };
  const module = Object.assign(containerModule(runner), { runner });
  const unused = (name) => () => { throw new Error(`${name} is not used`); };
  const sessions = createExecutionContexts({
    lifecycle: {
      getInstance: (id) => (id === inst.instanceId ? inst : undefined), getInstancesByApp: () => [inst], getAllInstances: () => [inst],
      instanceHome: () => null, rememberInstanceHome: unused('rememberInstanceHome'), poolHome: () => undefined, instanceInfra: () => undefined,
      runnerOf: () => (sandbox === 'container' ? runner : { capabilities: () => CONTAINER }),
      sessionRuntimes: () => [module],
      homeRequest: unused('homeRequest'), serveState: unused('serveState'), start: unused('start'), stop: unused('stop'), resolveRuntime: unused('resolveRuntime'),
    },
    catalog: {
      getManifest: (id) => (id === inst.appId ? { id, environmentScope: 'global' } : undefined),
      effectiveManifest: unused('effectiveManifest'), sourceModeOf: () => null, getScopeRegistry: unused('getScopeRegistry'),
      ensureInstallation: async () => ({ installation: { installationId: 'inst-1', runAs } }),
    },
    homes: kernelHomeResolver({ dataDir, userIdentity: async (id) => USERS[id] ?? null, mayJumpApp: async () => false }),
    identities: { identityFor: unused('identityFor') },
    context: {},
    auth: () => ({
      identity: { getUser: async (id) => (USERS[id] ? { uid: USERS[id].uid, gid: USERS[id].gid, state: 'active' } : null) },
      users: { getUser: async (id) => (USERS[id] ? { username: USERS[id].account } : null), homePathOf: async (id) => USERS[id]?.homePath ?? null },
      grants: { get: async () => null },
      securityPolicy: { get: async () => { if (policyThrows) throw new Error('kv down'); return { 'aura-root': rootOption }; } },
    }),
    dataDir,
  });
  const ctx = (target, mode, caller, extra = {}) => sessions.sessionContext(target, { mode, caller, ...extra });
  const grant = async (target, home) => { const p = await sessions.rootSessionPlan(target, home); return { target, home, ...(p.network ? { network: p.network } : {}), runtime: p.runtime, config: p.config, sessionId: 'sid-x' }; };
  return { sessions, ctx, grant, dataDir };
}

test('§2.3/§2.4: root jumps into an instance — uid 0, the bound HOME, never the socket; owner only; binding checked again', async () => {
  const k = kernel();
  const r = await k.ctx('io.test.app-1', 'private', { ...OWNER, root: await k.grant('io.test.app-1', 'root') });
  assert.deepEqual([r.kind, r.uid, r.gid, r.home.mode, r.home.hostPath, r.home.path, r.env.HOME, r.dockerSocket, r.homeOwner],
    ['root', 0, 0, 'root', null, '/root', '/root', undefined, undefined]);
  const p = await k.ctx('io.test.app-1', 'private', { ...OWNER, root: await k.grant('io.test.app-1', 'private') });
  assert.deepEqual([p.kind, p.uid, p.home.mode, p.home.hostPath, p.home.path, p.env.HOME, p.dockerSocket], ['root', 0, 'private', join(k.dataDir, 'aura/home/default'), '/home/alice', '/home/alice', undefined]);
  assert.deepEqual(p.homeOwner, { uid: 1000, gid: 1000 }, '§5.2: written as the user on disk (idmapped)');
  await assert.rejects(k.ctx('io.test.app-1', 'private', { ...OWNER, root: { ...(await k.grant('io.test.app-1', 'root')), config: 'stale' } }), (e) => e.reason === 'not-authorized', 'configuration changed since the approval');
  await assert.rejects(k.ctx('io.test.app-1', 'private', { ...OWNER, root: await k.grant(MASTER_TARGET, 'root') }), (e) => e.reason === 'not-authorized', 'another target');
  await assert.rejects(k.ctx('io.test.app-1', 'private', { ...BOB, root: await k.grant('io.test.app-1', 'root') }), (e) => e.reason === 'not-authorized', 'a member');
  await assert.rejects(k.ctx('io.test.app-1', 'private', { ...OWNER, root: await k.grant('io.test.app-1', 'root') }, { detach: true }), (e) => e.code === 'not-detachable');
});

test('§4: the plan refuses before any approval: option off (also unreadable), no idmap for a Private Home, a runtime without root', async () => {
  await assert.rejects(kernel({ rootOption: 'disabled' }).sessions.rootSessionPlan('io.test.app-1', 'root'), /aura-root/);
  await assert.rejects(kernel({ policyThrows: true }).sessions.rootSessionPlan('io.test.app-1', 'root'), /aura-root/, 'unreadable = disabled');
  await assert.rejects(kernel({ idmap: false }).sessions.rootSessionPlan('io.test.app-1', 'private'), /idmapped mounts/);
  assert.equal((await kernel({ idmap: false }).sessions.rootSessionPlan('io.test.app-1', 'root')).runtime, 'container', '--root-home needs no idmap');
  await assert.rejects(kernel({ sandbox: 'proot' }).sessions.rootSessionPlan('io.test.app-1', 'root'), /Cannot create root session\.[\s\S]*Runtime: proot[\s\S]*normal user mode/);
  const a = await kernel().sessions.rootSessionPlan('io.test.app-1', 'root');
  const b = await kernel({ idmap: false }).sessions.rootSessionPlan('io.test.app-1', 'root');
  assert.notEqual(a.config, b.config, 'the digest binds the prerequisites\' facts');
});

test('§2.2/§6.1: the master target — owner only, the Private Home as the user, isolated; root variants isolated too; never detachable', async () => {
  const k = kernel();
  const u = await k.ctx(MASTER_TARGET, 'private', OWNER);
  assert.deepEqual([u.kind, u.uid, u.gid, u.groups, u.home.mode, u.home.path, u.env.HOME, u.env.USER], ['user', 1000, 1000, [1000], 'private', '/home/alice', '/home/alice', 'alice']);
  assert.deepEqual(u.isolation, { masks: [k.dataDir, '/run/context', '/run/secrets', '/var/run/docker.sock', '/run/docker.sock'], readOnly: ['/workspace'], network: 'outbound' }, 'default outbound');
  assert.equal((await k.ctx(MASTER_TARGET, 'private', OWNER, { network: 'outbound' })).isolation.network, 'outbound');
  await assert.rejects(k.ctx(MASTER_TARGET, 'private', OWNER, { network: 'host' }), (e) => e.code === 'network-unavailable' && /--network host[\s\S]*protected services/.test(e.message), 'host: refused until secured');
  await assert.rejects(k.ctx(MASTER_TARGET, 'private', OWNER, { network: 'none' }), (e) => e.code === 'network-unavailable' && /kernel IPC/.test(e.message), 'none: refused until the session IPC path (A11)');
  await assert.rejects(k.ctx('io.test.app-1', 'private', OWNER, { network: 'outbound' }), (e) => e.code === 'bad-request', 'a network mode is the master\'s only');
  await assert.rejects(k.sessions.rootSessionPlan(MASTER_TARGET, 'root', 'host'), (e) => e.code === 'network-unavailable', 'never implied by root, never approved');
  assert.match(u.passwd, /^alice:x:1000:1000:AuraOS user:\/home\/alice:\/bin\/bash$/m);
  await assert.rejects(k.ctx(MASTER_TARGET, 'private', BOB), (e) => e.reason === 'not-authorized', 'a member never (alpha)');
  await assert.rejects(k.ctx(MASTER_TARGET, 'app', OWNER), (e) => e.reason === 'not-authorized');
  await assert.rejects(k.ctx(MASTER_TARGET, 'private', {}), (e) => e.reason === 'not-authorized', 'no user, no master session');
  await assert.rejects(k.ctx(MASTER_TARGET, 'private', OWNER, { detach: true }), (e) => e.code === 'not-detachable');
  const r = await k.ctx(MASTER_TARGET, 'private', { ...OWNER, root: await k.grant(MASTER_TARGET, 'root') });
  assert.deepEqual([r.kind, r.uid, r.home.mode, r.env.HOME, r.dockerSocket, r.isolation.network], ['root', 0, 'root', '/root', undefined, 'outbound']);
  const rp = await k.ctx(MASTER_TARGET, 'private', { ...OWNER, root: await k.grant(MASTER_TARGET, 'private') });
  assert.deepEqual([rp.home.mode, rp.homeOwner, rp.isolation.readOnly], ['private', { uid: 1000, gid: 1000 }, ['/workspace']]);
  await assert.rejects(k.ctx(MASTER_TARGET, 'private', { ...OWNER, root: { ...(await k.grant(MASTER_TARGET, 'root')), home: 'master' } }), (e) => e.reason === 'not-authorized', 'never the master operator home here');
});

// ─── the open frame and the bridge ───────────────────────────────────────

const G = 'g'.repeat(32);
test('owner 2026-12-01 §1: the open frame carries the master network mode; never for a sidecar; root grants bind it', async () => {
  for (const network of ['none', 'outbound', 'host']) assert.equal(parseSessionOpen({ op: 'open', kind: 'jump', tty: true, network }).network, network);
  assert.throws(() => parseSessionOpen({ op: 'open', kind: 'jump', tty: true, network: 'bridge' }), (e) => e.code === 'bad-request');
  assert.throws(() => parseSessionOpen({ op: 'open', kind: 'jump', tty: true, network: 'none', sidecar: 'db' }), (e) => e.code === 'bad-request');
  const { RootGrants } = await import('../dist/sessions/rootTabs.js');
  const g = new RootGrants();
  const a = g.issue('default', { target: 'master', home: 'root', network: 'outbound', runtime: 'container', config: 'c' });
  assert.equal(g.consume(a.grant, 'default', 'master', 'root', 'none'), null, 'another network mode than approved');
  const b = g.issue('default', { target: 'master', home: 'root', network: 'outbound', runtime: 'container', config: 'c' });
  assert.equal(g.consume(b.grant, 'default', 'master', 'root', 'outbound')?.network, 'outbound');
});

test('the open frame: root HOMEs only with a root grant; never a sidecar; never detach', () => {
  for (const home of ['master', 'private', 'root']) assert.equal(parseSessionOpen({ op: 'open', kind: 'jump', tty: true, root: G, home }).home, home);
  for (const f of [
    { home: 'root' }, { home: 'master' }, { root: G, home: 'app' }, { root: G, home: 'ephemeral' }, { root: G, sidecar: 'db' }, { root: G, detach: true },
  ]) assert.throws(() => parseSessionOpen({ op: 'open', kind: 'jump', tty: true, ...f }), (e) => e.code === 'bad-request', JSON.stringify(f));
});

test('the bridge: a root session is the one its approval created (bound id, HOME, target); the master is never detachable', async () => {
  const opened = [];
  const bridge = new ExecBridge({
    instance: (id) => (id === 'io.test.app-1' ? { appId: 'io.test.app', instanceId: id } : undefined),
    runner: () => ({ isRunning: () => true, capabilities: () => CONTAINER, openSession: async (_i, s) => { opened.push(s); return { exited: new Promise(() => {}) }; } }),
    logs: () => undefined, workloads: () => undefined, sidecars: () => [],
    sessionContext: async (id, req) => ({ kind: req.caller.root ? 'root' : 'user', home: { mode: req.caller.root?.home ?? 'private', hostPath: null, path: '/root' }, uid: 0, gid: 0, groups: [], env: {}, userId: 'default' }),
    master: () => ({ capabilities: () => CONTAINER, openSession: async (s) => { opened.push(s); return { exited: new Promise(() => {}) }; } }),
  });
  const bind = { target: 'io.test.app-1', home: 'root', runtime: 'container', config: 'c', sessionId: '11111111-2222-4333-8444-555555555555' };
  await bridge.openSession('io.test.app-1', parseSessionOpen({ op: 'open', kind: 'jump', tty: true, root: G, home: 'root' }), () => {}, { ...OWNER, root: bind });
  assert.equal(opened.at(-1).sessionId, bind.sessionId);
  await assert.rejects(bridge.openSession('io.test.app-1', parseSessionOpen({ op: 'open', kind: 'jump', tty: true, root: G, home: 'private' }), () => {}, { ...OWNER, root: bind }), (e) => e.code === 'bad-request', 'another HOME than approved');
  await assert.rejects(bridge.openSession(MASTER_TARGET, parseSessionOpen({ op: 'open', kind: 'jump', tty: true, root: G, home: 'root' }), () => {}, { ...OWNER, root: bind }), (e) => e.code === 'bad-request', 'another target than approved');
  await bridge.openSession(MASTER_TARGET, parseSessionOpen({ op: 'open', kind: 'jump', tty: true, root: G, home: 'root' }), () => {}, { ...OWNER, root: { ...bind, target: MASTER_TARGET } });
  assert.equal(opened.at(-1).instanceId, MASTER_TARGET);
  await assert.rejects(bridge.openSession(MASTER_TARGET, parseSessionOpen({ op: 'open', kind: 'jump', tty: true, detach: true }), () => {}, OWNER), (e) => e.code === 'not-detachable');
  await assert.rejects(bridge.openSession(MASTER_TARGET, parseSessionOpen({ op: 'open', kind: 'jump', tty: true, sidecar: 'db' }), () => {}, OWNER), (e) => e.code === 'not-detachable');
});
