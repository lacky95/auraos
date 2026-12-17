// Phase 5 stream J: in-environment sessions (D74, D79, J.2–J.7).
//
//   - the session broker's `docker run` (golden) and the launcher input it
//     builds from the kernel's spec (enterSpec);
//   - the launcher itself (os/session-enter/session-enter.c) compiled here and
//     its spec validation (`check`): a user session is never root, the socket
//     is a root tab's only, nothing outside the schema passes;
//   - the kernel's decision (sessions' sessionContext, AppManager.sessionContext delegates): identity, home and
//     account files per home mode, J.5 (a root instance gets no private or
//     ephemeral session), D79 (--home app as the app's identity), D82 (a
//     member needs app.jump), J.6 (a root tab only in the user's own Terminal);
//   - J.7: `*` grants no docker, and the CLI spawns docker nowhere but `jump -m`.
//
// Run via: node tools/run-tests.mjs --only=core

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { enterSpec } from '../dist/sessions/SessionBroker.js';
import { brokerRunArgs } from '../dist/runtimes/container/sessionBroker.js';
import { createExecutionContexts } from '../dist/sessions/index.js';
import { appJumpPermission } from '../dist/auth/GrantStore.js';
import { ContainerRunner } from '../dist/app-manager/ContainerRunner.js';
import { ProotRunner } from '../dist/app-manager/ProotRunner.js';
import { kernelHomeResolver } from '../dist/homes/HomeResolver.js';
import { HomeDeniedError } from '../dist/homes/types.js';
import { RuntimeCapabilityError } from '../dist/runtimes/types.js';
import { toolsGrant } from '../dist/capabilities/tool-allowlist.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..', '..', '..');
const CONTAINER = ContainerRunner.prototype.capabilities.call({});
const PROOT = ProotRunner.prototype.capabilities.call({});
const CID = 'a'.repeat(64);

const spec = (o = {}) => ({
  sessionId: 's-1', instanceId: 'io.test.app-1', kind: 'user', home: { mode: 'private', hostPath: '/data/aura/home/default', path: '/home/alice' },
  uid: 1000, gid: 1000, groups: [1000], env: { HOME: '/home/alice', PATH: '/aura/my-tools:/usr/bin:/bin' }, argv: ['bash', '-l'],
  tty: true, cols: 80, rows: 24, ...o,
});

// ─── broker and launcher input ────────────────────────────────────────────

test('the broker: one privileged launcher container, the data volume at the shell\'s path, sleep only (J.2)', () => {
  // D121 O3/C9: the scoped name and the installation's ownership labels, handed in by the container runtime.
  assert.deepEqual(brokerRunArgs({ appDataVolume: 'aura-0123abcd-app-data', dataDir: '/data', image: 'aura-base', name: 'aura-0123abcd-session-broker', labels: ['--label', 'aura.system-id=x'] }), [
    'run', '-d', '--name', 'aura-0123abcd-session-broker', '--label', 'aura.helper=session-broker', '--label', 'aura.system-id=x',
    '--privileged', '--pid=host', '--cgroupns=host', '--network', 'none', '--restart', 'unless-stopped',
    '--mount', 'type=volume,source=aura-0123abcd-app-data,target=/data',
    '-v', '/var/run/docker.sock:/var/run/docker.sock',
    '--entrypoint', 'sleep', 'aura-base', 'infinity',
  ]);
});

test('enterSpec: the kernel\'s spec and the engine\'s facts only; the socket is a root tab\'s only', () => {
  const user = enterSpec(spec(), { containerId: CID, pid: 4321 });
  assert.deepEqual(Object.keys(user).sort(), ['argv', 'container', 'env', 'gid', 'groups', 'home', 'homePath', 'homeTarget', 'kind', 'pid', 'sid', 'tty', 'uid', 'v']);
  assert.equal(user.homePath, '/data/aura/home/default');
  assert.equal(user.homeTarget, '/home/alice', 'D116: the user\'s own home path, never /home/aura');
  // D116 §7: a spec asking the socket for anything but the `aura master` session is refused (fail closed).
  assert.throws(() => enterSpec(spec({ dockerSocket: true }), { containerId: CID, pid: 4321 }, { dockerCli: '/data/aura/toolchain/bin/docker' }), (x) => x.code === 'home-denied',
    'a user session never gets the socket, whatever the spec says');
  const root = enterSpec(spec({ kind: 'root', uid: 0, gid: 0, groups: [], dockerSocket: true, home: { mode: 'master', hostPath: '/data/aura/home/master', path: '/root' } }), { containerId: CID, pid: 4321 }, { dockerCli: '/data/aura/toolchain/bin/docker' });
  assert.deepEqual([root.socket, root.dockerCli], ['/var/run/docker.sock', '/data/aura/toolchain/bin/docker']);
  assert.ok(root.env.includes('PATH=/run/aura-session/bin:/aura/my-tools:/usr/bin:/bin'));
  const eph = enterSpec(spec({ home: { mode: 'ephemeral', hostPath: null, path: '/home/alice' } }), { containerId: CID, pid: 4321 });
  assert.deepEqual([eph.homePath, eph.homeTarget], [undefined, '/home/alice']);
  // D116 (Q5): no personal home path, no session: never a /home/aura fallback.
  for (const path of [undefined, '/home/aura/x', '/etc', '/home/A']) {
    assert.throws(() => enterSpec(spec({ home: { mode: 'private', hostPath: '/data/aura/home/default', ...(path ? { path } : {}) } }), { containerId: CID, pid: 4321 }), /no personal home path/, String(path));
  }
  const app = enterSpec(spec({ kind: 'app', home: { mode: 'app', hostPath: null } }), { containerId: CID, pid: 4321 });
  assert.equal(app.homeTarget, undefined, 'an app session keeps the App Home');
  assert.throws(() => enterSpec(spec(), { containerId: 'abc', pid: 4321 }), /full container id/);
  assert.throws(() => enterSpec(spec(), { containerId: CID, pid: 1 }), /no running init/);
  assert.throws(() => enterSpec(spec({ home: { mode: 'private', hostPath: null, path: '/home/alice' } }), { containerId: CID, pid: 4321 }), /no Private Home/);
});

// ─── the launcher (C) ─────────────────────────────────────────────────────

const helper = (() => {
  const out = join(mkdtempSync(join(tmpdir(), 'session-enter-')), 'aura-session-enter');
  execFileSync('cc', ['-std=gnu11', '-O2', '-Wall', '-Wextra', '-Werror', '-static', '-o', out, join(REPO, 'os', 'session-enter', 'session-enter.c')], { stdio: 'pipe' });
  return out;
})();
const check = (input) => spawnSync(helper, ['check', typeof input === 'string' ? input : JSON.stringify(input)], { encoding: 'utf-8' });

test('the launcher compiles warning-free and accepts what enterSpec builds', () => {
  assert.equal(spawnSync(helper, ['version'], { encoding: 'utf-8' }).stdout.trim(), '5', 'D115 Stage B: fs');
  const ok = check(enterSpec(spec(), { containerId: CID, pid: 4321 }));
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^kind=user home=private uid=1000 gid=1000 groups=1 tty=1 argv0=bash socket=0 procfs=invisible selinux=app$/m,
    'a user session\'s procfs lists its own processes only: no other user\'s session (owner answer 1)');
  const root = check(enterSpec(spec({ kind: 'root', uid: 0, gid: 0, groups: [], dockerSocket: true, home: { mode: 'master', hostPath: '/data/aura/home/master', path: '/root' } }), { containerId: CID, pid: 4321 }));
  assert.equal(root.status, 0, root.stderr);
  assert.match(root.stdout, /kind=root .* socket=1 procfs=full selinux=broker$/m, 'a root tab sees its own Terminal');
  // F5 (owner 2026-12-02 §2, ADR-selinux): only the root tab that holds the socket keeps the broker's SELinux context;
  // a root session without the socket (an ordinary root jump), a user session (private/ephemeral) and an app session
  // (--home app) take the app's context, whatever else their spec says.
  const rootNoSocket = check(enterSpec(spec({ kind: 'root', uid: 0, gid: 0, groups: [], homeOwner: { uid: 1000, gid: 1000 } }), { containerId: CID, pid: 4321 }));
  assert.equal(rootNoSocket.status, 0, rootNoSocket.stderr);
  assert.match(rootNoSocket.stdout, /kind=root .* socket=0 procfs=full selinux=app$/m);
  // A root jump with the target's own /root (D116 --root-home) has no socket: the app's context too.
  const rootHome = check(enterSpec(spec({ kind: 'root', uid: 0, gid: 0, groups: [], home: { mode: 'root', hostPath: null, path: '/root' } }), { containerId: CID, pid: 4321 }));
  assert.equal(rootHome.status, 0, rootHome.stderr);
  assert.match(rootHome.stdout, /kind=root home=root .* socket=0 procfs=full selinux=app$/m);
  // The exception is keyed on the `aura master` session (master home, from the consumed owner grant) WITH the socket,
  // never on kind root alone, and never for a master-target session (review L1).
  const src = readFileSync(join(REPO, 'os', 'session-enter', 'session-enter.c'), 'utf-8');
  assert.match(src, /return sp->kind == KIND_ROOT && sp->home == HOME_MASTER && sp->socket != NULL && !sp->master;/);
  assert.match(src, /if \(!keeps_broker_label\(sp\) && \(!self \|\| strcmp\(self, cur\)\)\)/, 'only that session skips the app\'s context');
  assert.match(src, /if \(\(sp->socket \|\| sp->docker_cli\) && sp->home != HOME_MASTER\) \{ errno = 0; die\(/, 'the socket is the master home\'s only');
  // D116: the socket outside the master home is refused before the launcher (and by it: read_spec).
  assert.throws(() => enterSpec(spec({ home: { mode: 'ephemeral', hostPath: null, path: '/home/alice' }, dockerSocket: true }), { containerId: CID, pid: 4321 }), /the Docker socket is the `aura master` session's only/);
  const ephemeral = check(enterSpec(spec({ home: { mode: 'ephemeral', hostPath: null, path: '/home/alice' } }), { containerId: CID, pid: 4321 }));
  assert.equal(ephemeral.status, 0, ephemeral.stderr);
  assert.match(ephemeral.stdout, /kind=user home=ephemeral .* socket=0 .* selinux=app$/m);
  const app = check(enterSpec(spec({ kind: 'app', home: { mode: 'app', hostPath: null }, uid: 200001, gid: 200001, groups: [] }), { containerId: CID, pid: 4321 }));
  assert.equal(app.status, 0, app.stderr);
  assert.match(app.stdout, /procfs=invisible selinux=app$/m, 'an app session sees the app, never a user\'s session');
  // M1: a root session's processes (uid 0, the socket) never outlive it, also not a client loss (`end`); a user's
  // or the app's detached workload survives a client loss and ends only on an explicit end (owner part 4.3).
  assert.match(root.stdout, /^detach=0 ring=\d+ sweep=always$/m, 'a root session is always swept');
  assert.match(ok.stdout, /^detach=0 ring=\d+ sweep=explicit$/m);
  assert.match(app.stdout, /^detach=0 ring=\d+ sweep=explicit$/m);
});

test('M1: every end of a root session sweeps its mount namespace; a client loss alone sweeps only other kinds\' explicit ends', () => {
  const src = readFileSync(join(REPO, 'os', 'session-enter', 'session-enter.c'), 'utf-8');
  assert.match(src, /static int sweeps_always\(int kind\) \{ return kind == KIND_ROOT; \}/);
  assert.match(src, /\(!ending \|\| terminating \|\| sweeps_always\(sp\.kind\)\)\) sweep_session\(ns\.dev, ns\.ino\)/,
    'the launcher sweeps on the session\'s own exit, on terminate, and on any end of a root session');
});

test('the launcher refuses every spec outside its rules (exit 125, nothing touched)', () => {
  const base = enterSpec(spec(), { containerId: CID, pid: 4321 });
  const refused = [
    ['not JSON', '{'],
    ['trailing data', `${JSON.stringify(base)} x`],
    ['a user session as root', { ...base, uid: 0 }],
    ['a user session with gid 0', { ...base, gid: 0 }],
    ['a user session with group 0', { ...base, groups: [1000, 0] }],
    ['the socket in a user session', { ...base, socket: '/var/run/docker.sock' }],
    ['a root tab not as 0:0', { ...base, kind: 'root', uid: 1000 }],
    ['D116 D-2 A: a root session with a Private Home', { ...base, kind: 'root', uid: 0, gid: 0, groups: [] }],
    ['D116 D-2 A: the master home for a user session', { ...base, home: 'master', homeTarget: '/root' }],
    ['D116 D-2 A: a master home off /root', { ...base, kind: 'root', uid: 0, gid: 0, groups: [], home: 'master', homeTarget: '/home/alice' }],
    ['an app session with a Private Home', { ...base, kind: 'app' }],
    ['the App Home for a user', { ...base, home: 'app' }],
    ['a short container id', { ...base, container: 'abc' }],
    ['pid 1', { ...base, pid: 1 }],
    ['a relative home path', { ...base, homePath: 'home/x' }],
    ['a home path with ..', { ...base, homePath: '/data/aura/home/../../etc' }],
    ['D116: no home target', { ...base, homeTarget: undefined }],
    ['D116: a home target outside /home/<account>', { ...base, homeTarget: '/etc' }],
    ['D116: a nested home target', { ...base, homeTarget: '/home/a/b' }],
    ['D116: a home target with ..', { ...base, homeTarget: '/home/..' }],
    ['no argv', { ...base, argv: [] }],
    ['env without =', { ...base, env: ['NOPE'] }],
    ['an unknown kind', { ...base, kind: 'admin' }],
    ['a NUL in a string', `{"v":1,"sid":"a\\u0000b"}`],
    ['another version', { ...base, v: 2 }],
  ];
  for (const [why, input] of refused) {
    const r = check(input);
    assert.equal(r.status, 125, `${why}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /^aura-session-enter: /, why);
  }
  assert.equal(spawnSync(helper, ['enter'], { encoding: 'utf-8' }).status, 2, 'usage');
});

// ─── the kernel's decision ────────────────────────────────────────────────

const USERS = { default: { uid: 1000, gid: 1000, account: 'alice', homePath: '/home/alice' }, 'u-bob': { uid: 100000, gid: 100000, account: 'bob', homePath: '/home/bob' } };

/**
 * sessionContext of the sessions module (stream D6; AppManager delegates to it) over fake ports:
 * the real resolver over a temp data dir, the real D70 identity and app.jump reads over fake auth services.
 */
function manager({ runAs = 'app', instRunAs = runAs, runtime = CONTAINER, appId = 'io.test.app', owner = 'default', grants = [], seal, record = {}, manifest = {} } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'aura-sessions-'));
  const inst = { appId, instanceId: `${appId}-1`, owner, runAs: instRunAs, ...(instRunAs === 'app' ? { uid: 200001, gid: 200001 } : { uid: 0, gid: 0 }) };
  const unused = (name) => () => { throw new Error(`${name} is not used by sessionContext`); };
  const sessions = createExecutionContexts({
    lifecycle: {
      getInstance: (id) => (id === inst.instanceId ? inst : undefined),
      getInstancesByApp: (id) => (id === appId ? [inst] : []),
      getAllInstances: () => [inst],
      instanceHome: () => null,
      rememberInstanceHome: unused('rememberInstanceHome'),
      poolHome: () => undefined,
      instanceInfra: () => undefined,
      runnerOf: () => ({ capabilities: () => runtime }),
      sessionRuntimes: () => [],
      homeRequest: unused('homeRequest'), serveState: unused('serveState'),
      start: unused('start'), stop: unused('stop'), resolveRuntime: unused('resolveRuntime'),
    },
    catalog: {
      getManifest: (id) => (id === appId ? { id: appId, environmentScope: 'global', ...manifest } : undefined),
      effectiveManifest: unused('effectiveManifest'), sourceModeOf: () => null, getScopeRegistry: unused('getScopeRegistry'),
      ensureInstallation: async () => ({ installation: { installationId: 'inst-1', runAs, ...record } }),
    },
    homes: kernelHomeResolver({
      dataDir, userIdentity: async (id) => USERS[id] ?? null,
      mayJumpApp: async (p, i) => grants.includes(`${p.userId}:${i}`),
    }),
    identities: { identityFor: unused('identityFor') },
    context: {},
    auth: () => ({
      identity: { getUser: async (id) => (USERS[id] ? { uid: USERS[id].uid, gid: USERS[id].gid, state: 'active' } : null) },
      users: { getUser: async (id) => (USERS[id] ? { username: USERS[id].account } : null) },
      grants: { get: async (subject, perm) => (grants.some((g) => { const [u, i] = g.split(':'); return u === subject.id && perm === appJumpPermission(i); }) ? [{ perm }] : null) },
    }),
    dataDir,
    ...(seal ? { executionSeal: seal } : {}),
  });
  return { dataDir, sessions, ctx: (mode, caller) => sessions.sessionContext(inst.instanceId, { mode, caller }) };
}
const OWNER = { user: { userId: 'default', role: 'owner' } };
const BOB = { user: { userId: 'u-bob', role: 'member' } };
/** The `aura master` session's grant binding (D116 D-2 A: home `master`). */
const TAB = { target: 'com.aura.terminal-1', home: 'master', runtime: 'container', config: 'aura-master', sessionId: 's-tab' };

test('private: the user\'s uid/gid and Private Home, passwd with the user and the app (D67, D70)', async () => {
  const m = manager();
  const c = await m.ctx('private', OWNER);
  assert.deepEqual([c.kind, c.home.mode, c.home.hostPath, c.uid, c.gid, c.groups], ['user', 'private', join(m.dataDir, 'aura/home/default'), 1000, 1000, [1000]]);
  assert.equal(statSync(c.home.hostPath).mode & 0o777, 0o700, 'created 0700 by the resolver');
  // 5-main (J + T): the user's username, as in the user's own Terminal (identityAccountName).
  assert.match(c.passwd, /^alice:x:1000:1000:AuraOS user:\/home\/alice:\/bin\/bash$/m);
  assert.match(c.passwd, /^app-inst1:x:200001:200001:AuraOS app:\/home\/aura:\/bin\/bash$/m);
  assert.ok(!/^node:/m.test(c.passwd), 'the owner\'s uid 1000 replaces the image\'s node');
  assert.deepEqual([c.env.HOME, c.env.USER, c.home.path, c.env.TMPDIR, c.env.XDG_RUNTIME_DIR], ['/home/alice', 'alice', '/home/alice', '/run/aura-session', '/run/aura-session'], 'D116 Q8: the session\'s own runtime dir');
  assert.equal(c.dockerSocket, undefined);
  const e = await m.ctx('ephemeral', OWNER);
  assert.deepEqual([e.kind, e.home.mode, e.home.hostPath, e.uid], ['user', 'ephemeral', null, 1000]);
});

test('J.5: a root instance (runtime flag aside) gets no private or ephemeral session; the installation\'s runAs decides', async () => {
  for (const [runAs, instRunAs] of [['root', 'root'], ['root', 'app'], ['app', 'root']]) {
    const m = manager({ runAs, instRunAs });
    for (const mode of ['private', 'ephemeral']) {
      await assert.rejects(m.ctx(mode, OWNER), (e) => e instanceof HomeDeniedError && e.reason === 'root-instance', `${runAs}/${instRunAs} ${mode}`);
    }
    const app = await m.ctx('app', OWNER);
    assert.deepEqual([app.kind, app.uid, app.gid], ['app', 0, 0], 'the owner may enter a root instance as the app (root without capabilities)');
    await assert.rejects(manager({ runAs, instRunAs, grants: ['u-bob:inst-1'] }).ctx('app', BOB), (e) => e.reason === 'not-authorized', 'a root instance is the owner\'s only');
  }
});

test('PRoot fails closed for every mode, with no fallback (J.5)', async () => {
  const m = manager({ runtime: PROOT });
  for (const mode of ['private', 'app', 'ephemeral']) {
    await assert.rejects(m.ctx(mode, OWNER), (e) => e instanceof RuntimeCapabilityError && e.missing.includes('sessionExec'), mode);
  }
});

test('D79: --home app runs as the app\'s uid/gid with its App Home; the user is only authorized and audited', async () => {
  const m = manager();
  const c = await m.ctx('app', OWNER);
  assert.deepEqual([c.kind, c.home.mode, c.home.hostPath, c.uid, c.gid, c.userId], ['app', 'app', null, 200001, 200001, 'default']);
  assert.ok(!c.passwd.includes('AuraOS user'), 'no user account in an app session');
});

test('an --home app session exposes no user\'s private session or credentials: no Private Home, no user group, a hidden procfs', async () => {
  const m = manager({ grants: ['u-bob:inst-1'] });
  for (const caller of [OWNER, BOB, {}]) {
    const c = await m.ctx('app', caller);
    assert.equal(c.home.hostPath, null, 'nothing is bound: the app\'s own App Home');
    assert.deepEqual([c.uid, c.gid, c.groups], [200001, 200001, []], 'the app identity, no user group');
    assert.ok(!JSON.stringify(c.env).includes('aura/home'), 'no Private Home path in the env');
    assert.equal(c.dockerSocket, undefined);
    const spec = enterSpec({ ...c, sessionId: 's', instanceId: 'io.test.app-1', argv: ['true'], tty: false, cols: 80, rows: 24 }, { containerId: CID, pid: 4321 });
    assert.equal(spec.homePath, undefined);
    const r = check(spec);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /procfs=invisible selinux=app$/m, 'its /proc lists the app\'s uid only: no user session');
  }
});

test('D82: a member needs app.jump for every mode; with it, their own uid and Private Home', async () => {
  await assert.rejects(manager().ctx('private', BOB), (e) => e.reason === 'not-authorized');
  await assert.rejects(manager().ctx('app', BOB), (e) => e.reason === 'not-authorized');
  const m = manager({ grants: ['u-bob:inst-1'] });
  const c = await m.ctx('private', BOB);
  assert.deepEqual([c.uid, c.gid, c.home.hostPath], [100000, 100000, join(m.dataDir, 'aura/home/u-bob')]);
});

test('owner decision (5-main): the jump account is the Aura username within Linux naming rules; the uid stays authoritative; fail closed', async () => {
  const m = manager({ grants: ['u-bob:inst-1'] });
  const c = await m.ctx('ephemeral', BOB);
  assert.match(c.passwd, /^bob:x:100000:100000:AuraOS user:/m, 'the member\'s username');
  assert.deepEqual([c.uid, c.gid, c.env.USER], [100000, 100000, 'bob']);
  // A username Linux can't take (or a base account name) falls back to user-<uid>; the uid never changes.
  for (const account of ['Bad Name!', 'root', 'x'.repeat(40)]) {
    const odd = manager({ grants: ['u-bob:inst-1'] });
    const saved = USERS['u-bob'].account;
    USERS['u-bob'].account = account;
    try {
      const s = await odd.ctx('private', BOB);
      assert.match(s.passwd, /^user-100000:x:100000:100000:AuraOS user:/m, account);
      assert.equal(s.uid, 100000);
    } finally { USERS['u-bob'].account = saved; }
  }
  // An unknown user (no active Linux identity) gets nothing: no fallback to a shared or root account.
  await assert.rejects(manager({ grants: ['u-ghost:inst-1'] }).ctx('private', { user: { userId: 'u-ghost', role: 'member' } }));
});

test('owner answer 2: a private or ephemeral session has only its user\'s group, never the app\'s (jump authorization implies none)', async () => {
  const m = manager({ grants: ['u-bob:inst-1'] });
  for (const [mode, caller, gid] of [['private', OWNER, 1000], ['ephemeral', OWNER, 1000], ['private', BOB, 100000], ['ephemeral', BOB, 100000]]) {
    const c = await m.ctx(mode, caller);
    assert.deepEqual(c.groups, [gid], `${mode} ${caller.user.userId}`);
    assert.ok(!c.groups.includes(200001));
  }
});

test('a Terminal instance is entered only by its own user, in any mode, whatever app.jump they hold (D69)', async () => {
  const m = manager({ appId: 'com.aura.terminal', grants: ['u-bob:inst-1'] });
  for (const mode of ['private', 'app', 'ephemeral']) {
    await assert.rejects(m.ctx(mode, BOB), (e) => e.reason === 'not-authorized', mode);
  }
  assert.equal((await m.ctx('private', OWNER)).uid, 1000);
});

// @security-test inv.runas-sealed
test('D117 R4: the one read point refuses an execution identity whose seal does not verify (D105), for starts and sessions alike', async () => {
  const bad = { verify: () => ({ ok: false, problem: 'tampered' }) };
  const m = manager({ seal: bad, record: { scope: 'user', source: { kind: 'oci' } } });
  await assert.rejects(m.sessions.installationRunAs('io.test.app'), (e) => e.code === 'app-identity-unsealed' && e.body.category === 'enforcement-failed' && /never runs as root/.test(e.message));
  await assert.rejects(m.ctx('private', OWNER), (e) => e.code === 'app-identity-unsealed');
  const ok = manager({ seal: { verify: () => ({ ok: true, runAs: 'app', typeReview: false, generation: 1 }) } });
  assert.equal((await ok.sessions.installationRunAs('io.test.app')).runAs, 'app');
  // Owner decision 2026-12-02 §1: no exemption for built-in apps. An unsealed verified system installation is refused;
  // `undeclared` when its shipped manifest declares no systemIdentity (never root by default).
  const sys = manager({ seal: { verify: () => ({ ok: false, problem: 'missing' }) }, record: { scope: 'system', source: { kind: 'system' } } });
  await assert.rejects(sys.sessions.installationRunAs('io.test.app'), (e) => e.code === 'app-identity-unsealed' && e.problem === 'undeclared');
  const sysDeclared = manager({ seal: { verify: () => ({ ok: false, problem: 'missing' }) }, record: { scope: 'system', source: { kind: 'system' } },
    manifest: { systemIdentity: { runAs: 'root', reason: 'r' } } });
  await assert.rejects(sysDeclared.sessions.installationRunAs('io.test.app'), (e) => e.code === 'app-identity-unsealed' && e.problem === 'missing',
    'declared but not sealed yet: refused until the boot migration seals it');
  const sysForged = manager({ seal: bad, record: { scope: 'system', source: { kind: 'system' }, executionSeal: { v: 1, generation: 9, mac: 'x' } } });
  await assert.rejects(sysForged.sessions.installationRunAs('io.test.app'), (e) => e.code === 'app-identity-unsealed', 'a present seal is always checked');
});

// @security-test inv.ordinary-session-no-app-credential
test('D116 R-A: an ordinary session (private, ephemeral) never holds the app\'s credential or uid; its env is built afresh', async () => {
  const m = manager({ grants: ['u-bob:inst-1'] });
  for (const [mode, caller] of [['private', OWNER], ['ephemeral', OWNER], ['private', BOB], ['ephemeral', BOB]]) {
    const c = await m.ctx(mode, caller);
    assert.equal(c.kind, 'user', `${mode} ${caller.user.userId}`);
    assert.notEqual(c.uid, 200001, 'never the app uid: the app processes\' environment stays unreadable');
    assert.ok(c.uid !== 0 && c.gid !== 0);
    const leaked = Object.keys(c.env).filter((k) => /TOKEN|SECRET|CREDENTIAL|PASSWORD|^AURA_INSTANCE|^AURA_RELAY/i.test(k));
    assert.deepEqual(leaked, [], `${mode} ${caller.user.userId}: no credential in the session env`);
  }
});

test('the instance itself: the app identity only; never a Private Home', async () => {
  const m = manager();
  const c = await m.ctx('app', {});
  assert.deepEqual([c.kind, c.uid, c.home.mode], ['app', 200001, 'app']);
  await assert.rejects(m.ctx('private', {}), (e) => e.reason === 'not-authorized');
});

// @security-test inv.private-home-no-root-writes
test('J.6 + D116 D-2 A: a master root session only in the user\'s own Terminal instance, with the socket and the master home at /root, never a Private Home', async () => {
  await assert.rejects(manager().ctx('private', { ...OWNER, root: TAB }), (e) => e.reason === 'not-authorized', 'not a Terminal');
  await assert.rejects(manager({ appId: 'com.aura.terminal', owner: 'u-bob', runAs: 'root' }).ctx('private', { ...OWNER, root: TAB }), (e) => e.reason === 'not-authorized', 'another user\'s Terminal');
  const m = manager({ appId: 'com.aura.terminal', runAs: 'root' });
  const c = await m.ctx('private', { ...OWNER, root: TAB });
  assert.deepEqual([c.kind, c.uid, c.gid, c.dockerSocket, c.home.mode, c.home.hostPath, c.home.path, c.env.HOME],
    ['root', 0, 0, true, 'master', join(m.dataDir, 'aura/home/master'), '/root', '/root']);
});

test('D116 D-2 A: the helper input of a master session: the master home at /root, a root session only', () => {
  const master = { mode: 'master', hostPath: '/data/aura/home/master', path: '/root' };
  const e = enterSpec(spec({ kind: 'root', uid: 0, gid: 0, groups: [], dockerSocket: true, home: master }), { containerId: CID, pid: 4321 });
  assert.deepEqual([e.home, e.homePath, e.homeTarget, e.socket], ['master', '/data/aura/home/master', '/root', '/var/run/docker.sock']);
  assert.throws(() => enterSpec(spec({ home: master }), { containerId: CID, pid: 4321 }), (x) => x.code === 'home-denied', 'a user session never gets the master home');
  assert.throws(() => enterSpec(spec({ kind: 'root', uid: 0, gid: 0, groups: [], home: { ...master, path: '/home/alice' } }), { containerId: CID, pid: 4321 }), (x) => x.code === 'home-denied');
  assert.throws(() => enterSpec(spec({ kind: 'root', uid: 0, gid: 0, groups: [], home: { ...master, hostPath: null } }), { containerId: CID, pid: 4321 }), (x) => x.code === 'home-denied');
});

// ─── J.7 ──────────────────────────────────────────────────────────────────

test('J.7: `*` and `#` never grant docker; the CLI spawns docker only for `aura exec master` (host operator)', () => {
  assert.equal(toolsGrant(['*'], 'docker'), false);
  assert.equal(toolsGrant(['#'], 'docker'), false);
  assert.equal(toolsGrant(['*'], 'git'), true);
  assert.equal(toolsGrant(['docker'], 'docker'), true, 'named explicitly: still no socket (spawn/socketArgs.ts), only a contract warning');
  const cli = join(REPO, 'packages', 'aura-cli', 'src');
  const hits = [];
  const walk = (d) => {
    for (const f of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, f.name);
      if (f.isDirectory()) walk(p);
      else if (/\.ts$/.test(f.name)) {
        readFileSync(p, 'utf-8').split('\n').forEach((line, i) => {
          if (/(spawn|spawnSync|execFile|execFileSync|exec|execSync)\(\s*['"`](docker|proot)\b/.test(line)) hits.push(`${p.slice(cli.length + 1)}:${i + 1}`);
        });
      }
    }
  };
  walk(cli);
  // `aura exec master` (D121 OQ-7, the one master resolver) is the only host-operator path into the master and
  // refuses without the Docker socket. D116 §2.5: `aura jump -m` is a kernel root session now (no docker).
  assert.equal(hits.length, 1, hits.join(', '));
  assert.match(hits[0], /^lib\/master-exec\.ts:/, 'execInMaster, which refuses without the socket');
  assert.ok(!readFileSync(join(cli, 'lib', 'exec-client.ts'), 'utf-8').includes('AURA_EXEC_VIA'));
});

// ─── J.6 root grants ──────────────────────────────────────────────────────

test('J.6 / D116 §3: a root grant is single use, bound to its user, target, HOME and session, and expires', async () => {
  const { RootGrants, isRootGrantToken } = await import('../dist/sessions/rootTabs.js');
  let now = 1_000;
  const g = new RootGrants(() => now);
  const bind = (target = 'com.aura.terminal-1', home = 'master') => ({ target, home, runtime: 'container', config: 'c1' });
  const a = g.issue('default', bind());
  assert.ok(isRootGrantToken(a.grant));
  assert.match(a.sessionId, /^[0-9a-f-]{36}$/, 'the session id is generated before approval');
  assert.equal(g.consume(a.grant, 'u-bob', 'com.aura.terminal-1', 'master'), null, 'another user');
  assert.equal(g.consume(a.grant, 'default', 'com.aura.terminal-1', 'master'), null, 'a refused presentation spends it (replay)');
  const b = g.issue('default', bind());
  assert.equal(g.consume(b.grant, 'default', 'com.aura.terminal-2', 'master'), null, 'another target');
  const h = g.issue('default', bind('master', 'root'));
  assert.equal(g.consume(h.grant, 'default', 'master', 'private'), null, 'another HOME');
  const c = g.issue('default', bind('master', 'private'));
  const got = g.consume(c.grant, 'default', 'master', 'private');
  assert.deepEqual(got, { target: 'master', home: 'private', runtime: 'container', config: 'c1', sessionId: c.sessionId });
  assert.equal(g.consume(c.grant, 'default', 'master', 'private'), null, 'used once');
  const e = g.issue('default', bind('master', 'private'));
  assert.notEqual(e.sessionId, c.sessionId, 'each grant is a new session');
  const d = g.issue('default', bind());
  now += 2 * 60_000 + 1;
  assert.equal(g.consume(d.grant, 'default', 'com.aura.terminal-1', 'master'), null, 'expired');
  assert.equal(g.consume('short', 'default', 'com.aura.terminal-1', 'master'), null);
});
