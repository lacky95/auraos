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

import { brokerRunArgs, enterSpec } from '../dist/sessions/SessionBroker.js';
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
  sessionId: 's-1', instanceId: 'io.test.app-1', kind: 'user', home: { mode: 'private', hostPath: '/data/aura/home/default' },
  uid: 1000, gid: 1000, groups: [1000], env: { HOME: '/home/aura', PATH: '/aura/my-tools:/usr/bin:/bin' }, argv: ['bash', '-l'],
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
  assert.deepEqual(Object.keys(user).sort(), ['argv', 'container', 'env', 'gid', 'groups', 'home', 'homePath', 'kind', 'pid', 'sid', 'tty', 'uid', 'v']);
  assert.equal(user.homePath, '/data/aura/home/default');
  const smuggled = enterSpec(spec({ dockerSocket: true }), { containerId: CID, pid: 4321 }, { dockerCli: '/data/aura/toolchain/bin/docker' });
  assert.equal(smuggled.socket, undefined, 'a user session never gets the socket, whatever the spec says');
  const root = enterSpec(spec({ kind: 'root', uid: 0, gid: 0, groups: [], dockerSocket: true, rootTab: true }), { containerId: CID, pid: 4321 }, { dockerCli: '/data/aura/toolchain/bin/docker' });
  assert.deepEqual([root.socket, root.dockerCli, root.rootTab], ['/var/run/docker.sock', '/data/aura/toolchain/bin/docker', true]);
  // Review L1: kind root alone is not the approved root tab: no socket, no rootTab (so no F5) without the kernel's flag.
  const rootNoGrant = enterSpec(spec({ kind: 'root', uid: 0, gid: 0, groups: [], dockerSocket: true }), { containerId: CID, pid: 4321 }, { dockerCli: '/data/aura/toolchain/bin/docker' });
  assert.deepEqual([rootNoGrant.socket, rootNoGrant.dockerCli, rootNoGrant.rootTab], [undefined, undefined, undefined]);
  assert.equal(enterSpec(spec({ rootTab: true }), { containerId: CID, pid: 4321 }).rootTab, undefined, 'never on a user session');
  assert.ok(root.env.includes('PATH=/run/aura-session/bin:/aura/my-tools:/usr/bin:/bin'));
  const eph = enterSpec(spec({ home: { mode: 'ephemeral', hostPath: null } }), { containerId: CID, pid: 4321 });
  assert.equal(eph.homePath, undefined);
  assert.throws(() => enterSpec(spec(), { containerId: 'abc', pid: 4321 }), /full container id/);
  assert.throws(() => enterSpec(spec(), { containerId: CID, pid: 1 }), /no running init/);
  assert.throws(() => enterSpec(spec({ home: { mode: 'private', hostPath: null } }), { containerId: CID, pid: 4321 }), /no Private Home/);
});

// ─── the launcher (C) ─────────────────────────────────────────────────────

const helper = (() => {
  const out = join(mkdtempSync(join(tmpdir(), 'session-enter-')), 'aura-session-enter');
  execFileSync('cc', ['-std=gnu11', '-O2', '-Wall', '-Wextra', '-Werror', '-static', '-o', out, join(REPO, 'os', 'session-enter', 'session-enter.c')], { stdio: 'pipe' });
  return out;
})();
const check = (input) => spawnSync(helper, ['check', typeof input === 'string' ? input : JSON.stringify(input)], { encoding: 'utf-8' });

test('M1: the launcher sweeps the session\'s mount namespace on its own exit and on every end of a root session', () => {
  const src = readFileSync(join(REPO, 'os', 'session-enter', 'session-enter.c'), 'utf-8');
  assert.match(src, /static int sweeps_always\(int kind\) \{ return kind == KIND_ROOT; \}/);
  assert.match(src, /\(!ending \|\| sweeps_always\(sp\.kind\)\)\) sweep_session\(ns\.dev, ns\.ino\)/);
});

test('the launcher compiles warning-free and accepts what enterSpec builds', () => {
  assert.equal(spawnSync(helper, ['version'], { encoding: 'utf-8' }).stdout.trim(), '1');
  const ok = check(enterSpec(spec(), { containerId: CID, pid: 4321 }));
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^kind=user home=private uid=1000 gid=1000 groups=1 tty=1 argv0=bash socket=0 procfs=invisible selinux=app$/m,
    'a user session\'s procfs lists its own processes only: no other user\'s session (owner answer 1)');
  const root = check(enterSpec(spec({ kind: 'root', uid: 0, gid: 0, groups: [], dockerSocket: true, rootTab: true }), { containerId: CID, pid: 4321 }));
  assert.equal(root.status, 0, root.stderr);
  assert.match(root.stdout, /kind=root .* socket=1 procfs=full selinux=broker$/m, 'a root tab sees its own Terminal');
  // M1: every end of a root session ends every process in its mount namespace (nothing it started keeps uid 0,
  // the socket or the broker's context); other sessions are swept when they exit on their own.
  assert.match(root.stdout, /^sweep=always$/m);
  assert.match(ok.stdout, /^sweep=exit$/m);
  // F5 (owner 2026-12-02 §2, ADR-selinux): only the root tab that holds the socket keeps the broker's SELinux context;
  // a root session without the socket (an ordinary root jump), a user session (private/ephemeral) and an app session
  // (--home app) take the app's context, whatever else their spec says.
  const rootNoSocket = check(enterSpec(spec({ kind: 'root', uid: 0, gid: 0, groups: [] }), { containerId: CID, pid: 4321 }));
  assert.equal(rootNoSocket.status, 0, rootNoSocket.stderr);
  assert.match(rootNoSocket.stdout, /kind=root .* socket=0 procfs=full selinux=app$/m);
  const ephemeral = check(enterSpec(spec({ home: { mode: 'ephemeral', hostPath: null }, dockerSocket: true }), { containerId: CID, pid: 4321 }));
  assert.match(ephemeral.stdout, /kind=user home=ephemeral .* socket=0 .* selinux=app$/m);
  const app = check(enterSpec(spec({ kind: 'app', home: { mode: 'app', hostPath: null }, uid: 200001, gid: 200001, groups: [] }), { containerId: CID, pid: 4321 }));
  assert.equal(app.status, 0, app.stderr);
  assert.match(app.stdout, /procfs=invisible selinux=app$/m, 'an app session sees the app, never a user\'s session');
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
    ['L1: the socket in a root session without the root-tab flag', { ...base, kind: 'root', uid: 0, gid: 0, groups: [], socket: '/var/run/docker.sock' }],
    ['L1: the docker CLI without the root-tab flag', { ...base, kind: 'root', uid: 0, gid: 0, groups: [], dockerCli: '/data/aura/toolchain/bin/docker' }],
    ['L1: the root-tab flag on a user session', { ...base, rootTab: true }],
    ['a root tab not as 0:0', { ...base, kind: 'root', uid: 1000 }],
    ['an app session with a Private Home', { ...base, kind: 'app' }],
    ['the App Home for a user', { ...base, home: 'app' }],
    ['a short container id', { ...base, container: 'abc' }],
    ['pid 1', { ...base, pid: 1 }],
    ['a relative home path', { ...base, homePath: 'home/x' }],
    ['a home path with ..', { ...base, homePath: '/data/aura/home/../../etc' }],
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

const USERS = { default: { uid: 1000, gid: 1000, account: 'alice' }, 'u-bob': { uid: 100000, gid: 100000, account: 'bob' } };

/**
 * sessionContext of the sessions module (stream D6; AppManager delegates to it) over fake ports:
 * the real resolver over a temp data dir, the real D70 identity and app.jump reads over fake auth services.
 */
function manager({ runAs = 'app', instRunAs = runAs, runtime = CONTAINER, appId = 'io.test.app', owner = 'default', grants = [] } = {}) {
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
      getManifest: (id) => (id === appId ? { id: appId, environmentScope: 'global' } : undefined),
      effectiveManifest: unused('effectiveManifest'), sourceModeOf: () => null, getScopeRegistry: unused('getScopeRegistry'),
      ensureInstallation: async () => ({ installation: { installationId: 'inst-1', runAs } }),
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
  });
  return { dataDir, ctx: (mode, caller) => sessions.sessionContext(inst.instanceId, { mode, caller }) };
}
const OWNER = { user: { userId: 'default', role: 'owner' } };
const BOB = { user: { userId: 'u-bob', role: 'member' } };

test('private: the user\'s uid/gid and Private Home, passwd with the user and the app (D67, D70)', async () => {
  const m = manager();
  const c = await m.ctx('private', OWNER);
  assert.deepEqual([c.kind, c.home.mode, c.home.hostPath, c.uid, c.gid, c.groups], ['user', 'private', join(m.dataDir, 'aura/home/default'), 1000, 1000, [1000]]);
  assert.equal(statSync(c.home.hostPath).mode & 0o777, 0o700, 'created 0700 by the resolver');
  // 5-main (J + T): the user's username, as in the user's own Terminal (identityAccountName).
  assert.match(c.passwd, /^alice:x:1000:1000:AuraOS user:\/home\/aura:\/bin\/bash$/m);
  assert.match(c.passwd, /^app-inst1:x:200001:200001:AuraOS app:\/home\/aura:\/bin\/bash$/m);
  assert.ok(!/^node:/m.test(c.passwd), 'the owner\'s uid 1000 replaces the image\'s node');
  assert.deepEqual([c.env.HOME, c.env.USER, c.env.TMPDIR], ['/home/aura', 'alice', '/run/aura-session']);
  assert.equal(c.dockerSocket, undefined);
  assert.equal(c.rootTab, undefined);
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

test('the instance itself: the app identity only; never a Private Home', async () => {
  const m = manager();
  const c = await m.ctx('app', {});
  assert.deepEqual([c.kind, c.uid, c.home.mode], ['app', 200001, 'app']);
  await assert.rejects(m.ctx('private', {}), (e) => e.reason === 'not-authorized');
});

test('J.6: a root tab only in the user\'s own Terminal instance, with the socket and their Private Home', async () => {
  await assert.rejects(manager().ctx('private', { ...OWNER, root: true }), (e) => e.reason === 'not-authorized', 'not a Terminal');
  await assert.rejects(manager({ appId: 'com.aura.terminal', owner: 'u-bob', runAs: 'root' }).ctx('private', { ...OWNER, root: true }), (e) => e.reason === 'not-authorized', 'another user\'s Terminal');
  const m = manager({ appId: 'com.aura.terminal', runAs: 'root' });
  const c = await m.ctx('private', { ...OWNER, root: true });
  assert.deepEqual([c.kind, c.uid, c.gid, c.dockerSocket, c.rootTab, c.home.hostPath], ['root', 0, 0, true, true, join(m.dataDir, 'aura/home/default')]);
  // Review L1: only the consumed owner grant (caller.root) yields kind root, the socket and the root-tab flag.
  for (const mode of ['private', 'ephemeral', 'app']) {
    const o = await m.ctx(mode, OWNER).catch(() => null);
    if (o) assert.deepEqual([o.kind === 'root', o.dockerSocket, o.rootTab], [false, undefined, undefined], mode);
  }
});

// ─── J.7 ──────────────────────────────────────────────────────────────────

test('J.7: `*` and `#` never grant docker; the CLI spawns docker only for `jump -m` in a root tab', () => {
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
  // jump -m (enterMasterContainer) and `aura exec master` (D121 OQ-7, the one master resolver): both host-operator
  // paths into the master, both refuse without the Docker socket. Nothing else in the CLI spawns docker.
  hits.sort();
  assert.equal(hits.length, 2, hits.join(', '));
  assert.match(hits[0], /^commands\/jump\.ts:/, 'enterMasterContainer, which refuses without the socket');
  assert.match(hits[1], /^lib\/master-exec\.ts:/, 'execInMaster, which refuses without the socket');
  assert.ok(!readFileSync(join(cli, 'lib', 'exec-client.ts'), 'utf-8').includes('AURA_EXEC_VIA'));
});

// ─── J.6 root grants ──────────────────────────────────────────────────────

test('J.6: a root grant is single use, bound to its user and instance, and expires', async () => {
  const { RootGrants, isRootGrantToken } = await import('../dist/sessions/rootTabs.js');
  let now = 1_000;
  const g = new RootGrants(() => now);
  const a = g.issue('default', 'com.aura.terminal-1');
  assert.ok(isRootGrantToken(a.grant));
  assert.equal(g.consume(a.grant, 'u-bob', 'com.aura.terminal-1'), false, 'another user');
  const b = g.issue('default', 'com.aura.terminal-1');
  assert.equal(g.consume(b.grant, 'default', 'com.aura.terminal-2'), false, 'another instance');
  const c = g.issue('default', 'com.aura.terminal-1');
  assert.equal(g.consume(c.grant, 'default', 'com.aura.terminal-1'), true);
  assert.equal(g.consume(c.grant, 'default', 'com.aura.terminal-1'), false, 'used once');
  const d = g.issue('default', 'com.aura.terminal-1');
  now += 2 * 60_000 + 1;
  assert.equal(g.consume(d.grant, 'default', 'com.aura.terminal-1'), false, 'expired');
  assert.equal(g.consume('short', 'default', 'com.aura.terminal-1'), false);
});
