// Phase 5 stream T (D69): the System Terminal as each user's session host.
// The session identity (the user's uid, never an app's, never root by
// fallback), its passwd name, the spawn args (AURA_SESSION_USER, the tmux
// socket tmpfs), the owner's transition until the ownership apply, another
// user's leftover instance data, adoption and the privilege review.
//
// Run via: node tools/run-tests.mjs --only=core
// @security-test terminal-root-transition

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chownSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { appIdentityProvider, sessionHostIdentityProvider } from '../dist/identity/appIdentityProvider.js';
import { APP_MIGRATION, buildPrivilegeReview } from '../dist/identity/privilegeReview.js';
import { containerIdentityArgs, identityAccountName, isSessionIdentity, renderIdentityFiles } from '../dist/runtimes/spawn/identityArgs.js';
import {
  readKernelSessionSecret, sessionSecretSubpath, sessionServerOwner, terminalSessionArgs, terminalSessionCommand, writeSessionSecret,
  SESSION_IDENTITY_LABEL, SESSION_SECRET_FILE, TERMINAL_RUN_DIR, TERMINAL_SERVER_RUN_DIR, TERM_LAUNCH_BIN, TERM_TMUX_BIN,
} from '../dist/runtimes/spawn/sessionArgs.js';
import { LINUX_ID_RANGES, TERMINAL_SERVICE_ACCOUNT, TERMINAL_SERVICE_GID, TERMINAL_SERVICE_UID, linuxIdRangeOf } from '../dist/identity/types.js';
import { enterSpec } from '../dist/sessions/SessionBroker.js';
import { ASTRO_START_SHELL } from '../dist/builds/provisioning.js';
import { ContainerRunner } from '../dist/app-manager/ContainerRunner.js';
import { SECURITY_OPTIONS } from '../dist/security/options.js';
import { adoptedIdentity, ownerHomeAwaitsOwnership, retireForeignSessionData, terminalRootTransitionOpen, TERMINAL_ROOT_TRANSITION_FILE, TERMINAL_ROOT_TRANSITION_MS } from '../dist/app-manager/LifecycleEngine.js';
import { isUserEnvironment } from '../dist/system/systemApps.js';

const TERMINAL = 'com.aura.terminal';

function provider(accounts, identities, base = { identityFor: async () => ({ uid: 0, gid: 0, range: 'root' }) }) {
  return sessionHostIdentityProvider(base, {
    isUserEnvironment,
    ownerId: () => 'default',
    account: async (id) => accounts[id] ?? null,
    identity: async (id) => {
      const r = identities[id];
      if (!r) throw new Error('no identity');
      return r;
    },
  });
}

test('T: a Terminal instance runs as its user\'s uid: the owner 1000 (range owner), a member from the user range', async () => {
  const p = provider(
    { default: { username: 'lukas', disabled: false, homePath: '/home/lukas' }, u2: { username: 'bob', disabled: false, homePath: '/home/bob' } },
    { default: { uid: 1000, gid: 1000, state: 'active' }, u2: { uid: 100000, gid: 100000, state: 'active' } },
  );
  assert.deepEqual(await p.identityFor({ appId: TERMINAL, installationId: 'i', runAs: 'root', userId: 'default' }),
    { uid: 1000, gid: 1000, range: 'owner', userId: 'default', account: 'lukas', home: '/home/lukas' });
  assert.deepEqual(await p.identityFor({ appId: TERMINAL, installationId: 'i', runAs: 'root', userId: 'u2' }),
    { uid: 100000, gid: 100000, range: 'user', userId: 'u2', account: 'bob', home: '/home/bob' });
  // The installation's runAs never decides a session host: not root, not an app uid.
  const viaApp = await p.identityFor({ appId: TERMINAL, installationId: 'i', runAs: 'app', userId: 'u2' });
  assert.equal(viaApp.uid, 100000);
});

test('T: fail closed: no user, an unknown or disabled user, an unallocatable or retired identity; never root', async () => {
  const p = provider(
    { default: { username: 'lukas', disabled: false, homePath: '/home/lukas' }, off: { username: 'off', disabled: true, homePath: '/home/off' }, ret: { username: 'ret', disabled: false, homePath: '/home/ret' }, bad: { username: 'bad', disabled: false, homePath: '/home/bad' }, nohome: { username: 'nohome', disabled: false } },
    { default: { uid: 1000, gid: 1000, state: 'active' }, ret: { uid: 100001, gid: 100001, state: 'retired' } },
  );
  const req = (userId) => ({ appId: TERMINAL, installationId: 'i', runAs: 'root', ...(userId ? { userId } : {}) });
  await assert.rejects(p.identityFor(req()), /for nobody/);
  await assert.rejects(p.identityFor(req('ghost')), /has no account/);
  await assert.rejects(p.identityFor(req('off')), /disabled/);
  await assert.rejects(p.identityFor(req('ret')), /retired/);
  await assert.rejects(p.identityFor(req('bad')), /could not be allocated/);
  await assert.rejects(p.identityFor(req('nohome')), /no personal home path/, 'D116 Q5: no /home/aura fallback');
});

test('D107 S1: isUserEnvironment is the one predicate; the System Terminal\'s instances are user environments today, nothing else', () => {
  assert.equal(isUserEnvironment({ appId: TERMINAL }), true);
  assert.equal(isUserEnvironment({ appId: TERMINAL, instanceId: `${TERMINAL}-2`, owner: 'u2' }), true);
  for (const appId of ['com.aura.aurashelld', 'com.aura.settings', 'com.aura.terminalx', 'com.aura.counter', '']) assert.equal(isUserEnvironment({ appId }), false, appId);
});

test('T: every other app keeps its own provider (stream A)', async () => {
  const p = sessionHostIdentityProvider(appIdentityProvider(async () => ({ ensureApp: async () => ({ uid: 200005, gid: 200005, state: 'active' }) })), {
    isUserEnvironment, ownerId: () => 'default', account: async () => { throw new Error('not asked'); }, identity: async () => { throw new Error('not asked'); },
  });
  assert.deepEqual(await p.identityFor({ appId: 'com.aura.counter', installationId: 'inst-1', runAs: 'app', userId: 'default' }), { uid: 200005, gid: 200005, range: 'app' });
  assert.deepEqual(await p.identityFor({ appId: 'com.aura.counter', installationId: 'inst-1', runAs: 'root' }), { uid: 0, gid: 0, range: 'root' });
});

test('T: the session identity\'s passwd names the user (pw_dir = their own home, D116); unsafe or base names become user-<uid>', () => {
  const owner = { uid: 1000, gid: 1000, range: 'owner', userId: 'default', account: 'Lukas', home: '/home/lukas' };
  assert.equal(isSessionIdentity(owner), true);
  assert.equal(isSessionIdentity({ uid: 200001, gid: 200001, range: 'app' }), false);
  assert.equal(isSessionIdentity({ uid: 0, gid: 0, range: 'root' }), false);
  assert.equal(identityAccountName(owner, 'inst'), 'lukas');
  assert.equal(identityAccountName({ ...owner, account: 'root' }, null), 'user-1000', 'never a base account name');
  assert.equal(identityAccountName({ ...owner, account: 'a:b' }, null), 'user-1000');
  assert.equal(identityAccountName({ ...owner, account: undefined }, null), 'user-1000');
  const files = renderIdentityFiles(owner, 'inst');
  assert.match(files.passwd, /^lukas:x:1000:1000:AuraOS user:\/home\/lukas:\/bin\/bash$/m);
  assert.throws(() => renderIdentityFiles({ ...owner, home: undefined }, 'inst'), /personal home path/, 'never an assumed pw_dir');
  assert.doesNotMatch(files.passwd, /^node:/m, 'the owner replaces the image\'s uid-1000 entry');
  assert.match(files.passwd, /^root:x:0:0:/m);
  assert.match(files.group, /^lukas:x:1000:$/m);
});

// T2 (owner decision 2026-11-27): the server under its own non-login service uid, for the owner's AND a member's Terminal.
const SESSION_USERS = [
  { who: 'owner', identity: { uid: 1000, gid: 1000, range: 'owner', userId: 'default', account: 'lukas', home: '/home/lukas' } },
  { who: 'member', identity: { uid: 100000, gid: 100000, range: 'user', userId: 'u2', account: 'bob', home: '/home/bob' } },
];

test('T2: the Terminal service uid is a fixed OS service id: outside every user, app, ARI and principal range', () => {
  assert.equal(linuxIdRangeOf(TERMINAL_SERVICE_UID), 'service');
  assert.equal(TERMINAL_SERVICE_GID, TERMINAL_SERVICE_UID);
  assert.ok(TERMINAL_SERVICE_UID < LINUX_ID_RANGES.owner.first && TERMINAL_SERVICE_UID > 0);
  for (const r of ['owner', 'user', 'app', 'ari', 'principal']) {
    assert.ok(TERMINAL_SERVICE_UID < LINUX_ID_RANGES[r].first || TERMINAL_SERVICE_UID > LINUX_ID_RANGES[r].last, r);
  }
});

for (const { who, identity } of SESSION_USERS) {
  test(`T2 (${who}): a session host container: root with SETUID/SETGID only (its launcher), no-new-privileges, AURA_RUN_AS=user`, () => {
    const args = containerIdentityArgs(identity, { appDataVolume: 'v', instanceId: `${TERMINAL}-2` });
    const all = (flag) => args.flatMap((a, i) => (a === flag ? [args[i + 1]] : []));
    assert.deepEqual(all('--user'), ['0:0']);
    assert.deepEqual(all('--cap-drop'), ['ALL']);
    assert.deepEqual(all('--cap-add').sort(), ['SETGID', 'SETUID'], 'nothing else: no DAC_OVERRIDE, KILL, SYS_PTRACE, CHOWN');
    assert.deepEqual(all('--security-opt'), ['no-new-privileges']);
    assert.ok(!args.includes('--privileged'));
    assert.ok(args.includes('AURA_RUN_AS=user'));
  });

  test(`T2 (${who}): its passwd names the user (uid ${identity.uid}) and the non-login service account; a user can't take its name`, () => {
    const { passwd, group } = renderIdentityFiles(identity, null);
    assert.match(passwd, new RegExp(`^${identity.account}:x:${identity.uid}:${identity.gid}:`, 'm'));
    assert.match(passwd, new RegExp(`^${TERMINAL_SERVICE_ACCOUNT}:x:${TERMINAL_SERVICE_UID}:${TERMINAL_SERVICE_GID}:[^:]*:/nonexistent:/usr/sbin/nologin$`, 'm'));
    assert.match(group, new RegExp(`^${TERMINAL_SERVICE_ACCOUNT}:x:${TERMINAL_SERVICE_GID}:$`, 'm'), 'the user is no member of the service group');
    assert.equal(identityAccountName({ ...identity, account: TERMINAL_SERVICE_ACCOUNT }, null), `user-${identity.uid}`);
    // An app identity has no service account.
    assert.doesNotMatch(renderIdentityFiles({ uid: 200001, gid: 200001, range: 'app' }, 'inst1').passwd, /aura-terminal/);
  });

  test(`T2 (${who}): terminalSessionArgs: the user, the user's tmux tmpfs, the server's tmpfs, the launcher's tmux, the token file`, () => {
    const { uid, gid, userId } = identity;
    assert.deepEqual(terminalSessionArgs(TERMINAL, { appDir: '/workspace/apps/com.aura.terminal', owner: userId, identity }, { appDataVolume: 'vol', instanceId: `${TERMINAL}-2` }), [
      '-e', `AURA_SESSION_USER=${userId}`,
      '-e', `AURA_SESSION_UID=${uid}`,
      '--label', `${SESSION_IDENTITY_LABEL}=${uid}:${gid}`,
      '--tmpfs', `${TERMINAL_RUN_DIR}/${uid}:rw,nosuid,nodev,noexec,mode=0700,uid=${uid},gid=${gid}`,
      // D116 Q8: the user's XDG_RUNTIME_DIR, 0700 of the effective uid.
      '--tmpfs', `/run/aura-session:rw,nosuid,nodev,noexec,mode=0700,uid=${uid},gid=${gid}`,
      '-e', 'XDG_RUNTIME_DIR=/run/aura-session',
      '--tmpfs', `${TERMINAL_SERVER_RUN_DIR}:rw,nosuid,nodev,noexec,mode=0711,uid=${TERMINAL_SERVICE_UID},gid=${TERMINAL_SERVICE_GID}`,
      '-e', 'AURA_SESSION_HOST=1',
      '-e', `AURA_TERM_TMUX_BIN=${TERM_TMUX_BIN}`,
      '-e', `AURA_TERM_LAUNCH=${TERM_LAUNCH_BIN}`,
      '-e', `AURA_TERM_TAP_DIR=${TERMINAL_SERVER_RUN_DIR}/tap`,
      '--mount', `type=volume,source=vol,target=/run/aura-secret,volume-subpath=${sessionSecretSubpath(`${TERMINAL}-2`)}`,
      '-e', `AURA_LIFECYCLE_TOKEN_FILE=${SESSION_SECRET_FILE}`,
    ]);
    // The command: the launcher serves the server as the service uid and the sessions as this user.
    assert.deepEqual(terminalSessionCommand(TERMINAL, { appDir: '/workspace/apps/com.aura.terminal', owner: userId, identity }, ['bash', '-c', 'x']), [
      TERM_LAUNCH_BIN, 'serve', '--service', `${TERMINAL_SERVICE_UID}:${TERMINAL_SERVICE_GID}`, '--user', `${uid}:${gid}`, '--', 'bash', '-c', 'x',
    ]);
    assert.deepEqual(sessionServerOwner(identity), { uid: TERMINAL_SERVICE_UID, gid: TERMINAL_SERVICE_GID }, 'the token file is never the user\'s');
  });

  test(`T2 (${who}): only its own user's session may enter its Terminal (J's launcher: its init is root)`, () => {
    const spec = { sessionId: 's1', kind: 'user', home: { mode: 'ephemeral', path: identity.home }, uid: identity.uid, gid: identity.gid, groups: [], env: {}, argv: ['bash'], tty: true };
    const target = { containerId: 'a'.repeat(64), pid: 42, sessionHostUid: identity.uid };
    assert.equal(enterSpec(spec, target).sessionHostUid, identity.uid);
    assert.equal(enterSpec(spec, { containerId: 'a'.repeat(64), pid: 42 }).sessionHostUid, undefined);
  });
}

test('T2: a root Terminal (the deploy window) runs as before, without the launcher; other apps are untouched', () => {
  const root = { uid: 0, gid: 0, range: 'root', userId: 'default' };
  const args = terminalSessionArgs(TERMINAL, { appDir: '/workspace/apps/com.aura.terminal', owner: 'default', identity: root });
  assert.ok(args.includes('AURA_SESSION_HOST=1') && args.includes(`${TERMINAL_RUN_DIR}:rw,nosuid,nodev,noexec,mode=0700,uid=0,gid=0`));
  assert.ok(!args.some((a) => a.startsWith('AURA_TERM_LAUNCH')));
  assert.deepEqual(terminalSessionCommand(TERMINAL, { appDir: '/workspace/apps/com.aura.terminal', owner: 'default', identity: root }, ['x']), ['x']);
  assert.deepEqual(terminalSessionCommand('com.aura.counter', { appDir: '/workspace/apps/com.aura.counter', owner: 'default', identity: SESSION_USERS[0].identity }, ['x']), ['x']);
  assert.deepEqual(sessionServerOwner(root), { uid: 0, gid: 0 });
});

test('T: terminalSessionArgs: the built-in Terminal only', () => {
  const identity = { uid: 100000, gid: 100000, range: 'user', userId: 'u2' };
  // A pool member (no owner yet) names the user its identity is for.
  assert.ok(terminalSessionArgs(TERMINAL, { appDir: '/workspace/apps/com.aura.terminal', identity }).includes('AURA_SESSION_USER=u2'));
  assert.deepEqual(terminalSessionArgs(TERMINAL, { appDir: '/data/scopes/users/default/apps/com.aura.terminal', owner: 'u2', identity }), [], 'a same-id copy is no session host');
  assert.deepEqual(terminalSessionArgs('com.aura.counter', { appDir: '/workspace/apps/com.aura.counter', owner: 'u2' }), []);
  assert.deepEqual(terminalSessionArgs(TERMINAL, { appDir: '/workspace/apps/com.aura.terminal', owner: '-e X' }), [], 'an unsafe user id adds nothing');
});

test('T: the root transition is a deploy window only: a root-owned `deploy` switch file under 6 h old; anything else closed', () => {
  const now = 1_000_000_000_000;
  const io = (o) => ({ lstat: () => (o.missing ? null : { isFile: () => !o.dir, isSymbolicLink: () => !!o.link, uid: o.uid ?? 0, mtimeMs: o.mtime ?? now - 1000 }), read: () => o.text ?? 'deploy\n' });
  assert.equal(terminalRootTransitionOpen('/d', now, io({})), true);
  assert.equal(terminalRootTransitionOpen('/d', now, io({ missing: true })), false, 'no file: closed (the supported mode)');
  assert.equal(terminalRootTransitionOpen('/d', now, io({ mtime: now - TERMINAL_ROOT_TRANSITION_MS - 1 })), false, 'expired');
  assert.equal(terminalRootTransitionOpen('/d', now, io({ mtime: now + 120_000 })), false, 'from the future');
  assert.equal(terminalRootTransitionOpen('/d', now, io({ uid: 1000 })), false, 'not root\'s: a user can\'t open it');
  assert.equal(terminalRootTransitionOpen('/d', now, io({ link: true })), false);
  assert.equal(terminalRootTransitionOpen('/d', now, io({ dir: true })), false);
  assert.equal(terminalRootTransitionOpen('/d', now, io({ text: 'off' })), false);
  const opt = SECURITY_OPTIONS.find((o) => o.id === 'terminal-root-transition');
  assert.equal(opt.default, 'off');
  assert.equal(opt.source, 'file');
  assert.equal(opt.file, TERMINAL_ROOT_TRANSITION_FILE);
  assert.equal(opt.env, undefined, 'no host variable can open it beyond the window');
});

test('T2: a session host serves its production build only; else exit 78. No execute-only node is claimed as a boundary', () => {
  const at = ASTRO_START_SHELL.indexOf('AURA_SESSION_HOST');
  assert.ok(at > 0 && at < ASTRO_START_SHELL.indexOf('dev --host'), 'decided before any dev server');
  assert.match(ASTRO_START_SHELL, /AURA_SESSION_HOST:-\}" = 1 \] && \{ \[ "\$\{AURA_SERVE:-dev\}" != prod \] \|\| \[ ! -f dist\/server\/entry\.mjs \]; \}; then[^]*?exit 78/);
  assert.doesNotMatch(ASTRO_START_SHELL, /node-sealed|AURA_SERVER_SEALED/);
  const dockerfile = readFileSync(new URL('../../../Dockerfile', import.meta.url), 'utf-8');
  assert.doesNotMatch(dockerfile, /node-sealed/, 'no execute-only node');
  assert.match(dockerfile, /mkdir -p \/usr\/local\/libexec\s*\\\s*&& cc [^\n]*-o \/usr\/local\/libexec\/aura-term-launch \/tmp\/term-launch\.c/, 'aura-base builds the session launcher');
  assert.match(dockerfile, /ln -s aura-term-launch \/usr\/local\/libexec\/aura-term-tmux/);
});

test('T: a session host gets its lifecycle token as a one-time file, never in its container env', { skip: process.getuid?.() !== 0 && 'needs root to chown' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'aura-t-sec-'));
  try {
    const dataDir = join(root, 'data');
    const svc = sessionServerOwner({ uid: 1000, gid: 1000, range: 'owner', userId: 'default' });
    writeSessionSecret(dataDir, `${TERMINAL}-4`, 'lt-secret-1', svc);
    const dir = join(dataDir, sessionSecretSubpath(`${TERMINAL}-4`));
    const f = lstatSync(join(dir, 'lifecycle-token'));
    assert.equal(f.uid, TERMINAL_SERVICE_UID, 'the server\'s, not the user\'s'); assert.equal(f.mode & 0o777, 0o400);
    assert.equal(lstatSync(dir).uid, TERMINAL_SERVICE_UID);
    assert.equal(lstatSync(dir).mode & 0o777, 0o700);
    const k = lstatSync(join(dataDir, 'aura/runtime', `${TERMINAL}-4`, 'lifecycle-token.kernel'));
    assert.equal(k.uid, 0); assert.equal(k.mode & 0o777, 0o600);
    assert.equal(readKernelSessionSecret(dataDir, `${TERMINAL}-4`), 'lt-secret-1', 'a shell restart re-learns it');
    writeSessionSecret(dataDir, `${TERMINAL}-4`, 'lt-secret-2', svc);
    assert.equal(readFileSync(join(dir, 'lifecycle-token'), 'utf-8'), 'lt-secret-2', 'replaced at the next start');
    rmSync(dir, { recursive: true });
    symlinkSync('/etc', dir);
    assert.throws(() => writeSessionSecret(dataDir, `${TERMINAL}-4`, 'x', svc), /not a directory/);

    // The container: the token's name only for an ordinary app; nothing for the session host.
    const appDir = join(dataDir, 'scopes/system/apps/com.aura.terminal');
    mkdirSync(join(appDir, `${TERMINAL}-1`), { recursive: true });
    const runner = new ContainerRunner({ baseRootfs: root, toolchainDir: join(root, 'tc'), appsDir: join(root, 'apps'), dataDir, osApiBase: 'http://aura-shell:3000' });
    // D121 O3: the shared network and the shell's name come from the ownership identity (its scope).
    runner.ownedBy = { systemId: () => '11111111-2222-4333-8444-555555555555', scope: () => '6cd3d3e7' };
    Object.assign(runner, { appDataVolume: 'v', nodeModulesVolume: 'n' });
    const home = { kind: 'private', hostPath: '/x', volumeSubpath: 'aura/home/default', logicalPath: '/home/lukas', uid: 1000, gid: 1000, mode: 0o700 };
    const args = (id, dir) => runner.buildDockerArgs(`${id}-1`, id, 4000, { id, entrypoint: 'server.mjs', tools: [], sandbox: 'container' }, `aura-${id}-1`,
      { appDir: dir, instanceDataDir: join(appDir, `${TERMINAL}-1`), home, identity: { uid: 1000, gid: 1000, range: 'owner', userId: 'default', home: '/home/lukas' } }, []);
    const term = args(TERMINAL, '/workspace/apps/com.aura.terminal');
    // D116 (Q5): the user's own home path is the mount target and HOME; no /home/aura in a personal environment.
    assert.ok(term.some((a) => a.includes('target=/home/lukas,volume-subpath=aura/home/default')) && term.includes('HOME=/home/lukas'));
    assert.ok(!term.some((a) => /target=\/home\/aura\b/.test(a)), 'no alias');
    assert.ok(!term.includes('AURA_LIFECYCLE_TOKEN'), 'no lifecycle token in the session host\'s env');
    assert.ok(term.includes(`AURA_LIFECYCLE_TOKEN_FILE=${SESSION_SECRET_FILE}`));
    assert.ok(term.includes('AURA_SESSION_HOST=1'));
    // The launcher is the command; the server and its sessions get their uids from it.
    const at = term.indexOf(TERM_LAUNCH_BIN);
    assert.ok(at > 0 && term[at + 1] === 'serve' && term.slice(at).includes('1000:1000'));
    assert.equal(term[term.indexOf('--user') + 1], '0:0');
    assert.ok(args('com.aura.counter', '/workspace/apps/com.aura.counter').includes('AURA_LIFECYCLE_TOKEN'), 'an ordinary app keeps it');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('T: the owner\'s Terminal waits for the ownership apply only while the owner\'s Private Home is root\'s; never a member\'s', () => {
  const home = { kind: 'private', hostPath: '/data/aura/home/default' };
  assert.equal(ownerHomeAwaitsOwnership(home, 'default', () => ({ uid: 0 })), true);
  assert.equal(ownerHomeAwaitsOwnership(home, 'default', () => ({ uid: 1000 })), false, 'after the apply');
  assert.equal(ownerHomeAwaitsOwnership(home, 'u2', () => ({ uid: 0 })), false, 'a member never runs as root');
  assert.equal(ownerHomeAwaitsOwnership({ kind: 'app-global', hostPath: '/x' }, 'default', () => ({ uid: 0 })), false);
  assert.equal(ownerHomeAwaitsOwnership(home, 'default', () => null), false, 'no home yet: created the owner\'s');
});

test('T: a reused instance id never hands one user\'s session data to another', { skip: process.getuid?.() !== 0 && 'needs root to chown' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'aura-t-'));
  try {
    const dir = join(root, `${TERMINAL}-3`);
    mkdirSync(join(dir, 'scrollback'), { recursive: true });
    writeFileSync(join(dir, 'launch-commands.json'), '{"x":"rm -rf ~"}');
    chownSync(dir, 100000, 100000);
    assert.equal(retireForeignSessionData(dir, { uid: 100000, gid: 100000 }), null, 'its own user: kept');
    const aside = retireForeignSessionData(dir, { uid: 1000, gid: 1000 }, 42);
    assert.ok(aside && aside.endsWith(`.${TERMINAL}-3.retired-100000-42`));
    assert.deepEqual(readdirSync(dir), [], 'the new user starts empty');
    assert.ok(existsSync(join(aside, 'launch-commands.json')));
    assert.equal(statSync(aside).mode & 0o777, 0o700);
    // Root-owned: from before stream T, the owner's.
    chownSync(dir, 0, 0);
    writeFileSync(join(dir, 'session-cwd.json'), '{}');
    assert.equal(retireForeignSessionData(dir, { uid: 1000, gid: 1000 }), null);
    assert.ok(existsSync(join(dir, 'session-cwd.json')));
    // T2: the service uid's, with a user's group: that user's (kept); another user's group: moved aside.
    chownSync(dir, TERMINAL_SERVICE_UID, 1000);
    assert.equal(retireForeignSessionData(dir, { uid: 1000, gid: 1000 }), null, 'the owner\'s (service uid, owner gid)');
    const aside2 = retireForeignSessionData(dir, { uid: 100000, gid: 100000 }, 43);
    assert.ok(aside2 && aside2.endsWith(`.${TERMINAL}-3.retired-g1000-43`), 'the member never gets the owner\'s');
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('T: adoption reads a user\'s uid as a session host (runAs user), an app uid as app', () => {
  assert.deepEqual(adoptedIdentity('1000:1000'), { runAs: 'user', uid: 1000, gid: 1000 });
  assert.deepEqual(adoptedIdentity('100004:100004'), { runAs: 'user', uid: 100004, gid: 100004 });
  assert.deepEqual(adoptedIdentity('200001:200001'), { runAs: 'app', uid: 200001, gid: 200001 });
  assert.deepEqual(adoptedIdentity(''), { runAs: 'root', uid: 0, gid: 0 });
});

test('T: the privilege review records the Terminal as a session host: non-root, no elevated privileges, any user\'s uid', () => {
  assert.equal(APP_MIGRATION[TERMINAL].expect, 'session-host');
  const rv = buildPrivilegeReview([{
    appId: TERMINAL, scope: 'system', installationId: 'i', runAs: 'root', identity: null, needs: [],
    instances: [{ instanceId: `${TERMINAL}-1`, uid: 1000 }, { instanceId: `${TERMINAL}-2`, uid: 100000 }],
  }]);
  assert.equal(rv.rows[0].verdict, 'app');
  assert.deepEqual(rv.rows[0].elevated, []);
  assert.deepEqual(rv.rows[0].mismatched, []);
});

// @security-test inv.private-home-no-root-writes
test('root cause 2026-12-02: a session host whose ordinary sessions run as uid 0 is flagged, never silently accepted', () => {
  const rv = buildPrivilegeReview([{
    appId: TERMINAL, scope: 'system', installationId: 'i', runAs: 'root', identity: null, needs: [],
    instances: [{ instanceId: `${TERMINAL}-1`, uid: 1000 }, { instanceId: `${TERMINAL}-6`, uid: 0 }, { instanceId: `${TERMINAL}-7`, uid: null }],
  }]);
  assert.deepEqual(rv.rows[0].mismatched, [`${TERMINAL}-6`], 'only the uid-0 instance (an unknown uid is not judged)');
  assert.equal(rv.rows[0].elevated.length, 1);
  assert.match(rv.rows[0].elevated[0], new RegExp(`^ordinary sessions run as uid 0 in ${TERMINAL.replace(/\./g, '\\.')}-6 .*restart it with the owner`));
  assert.equal(rv.rows[0].execution, 'session-host');
});

test('T recovery: an apply is reverted from its journal by name only; owner and mode come back exactly', { skip: process.getuid?.() !== 0 && 'needs root to chown' }, async () => {
  const { ownershipJournalPath, ownershipJournalDir, applyOwnershipRows, revertOwnershipJournal, selectApplyRows } = await import('../dist/identity/ownershipApply.js');
  const { buildOwnershipReport } = await import('../dist/identity/ownershipReport.js');
  const root = mkdtempSync(join(tmpdir(), 'aura-t-rev-'));
  try {
    const home = join(root, 'home');
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', '.credentials.json'), '{}', { mode: 0o600 });
    const dir = ownershipJournalDir(root);
    mkdirSync(dir, { recursive: true });
    const journal = join(dir, 'apply-test-1.jsonl');
    // The rows of a reviewed report (they carry the facts the apply checks again, D5).
    const report = await buildOwnershipReport([{ section: 'planned', path: home, kind: 'private-home', to: { uid: 1000, gid: 1000 }, recursive: true }], { refuseRoots: ['/'] });
    applyOwnershipRows(selectApplyRows(report, { holds: () => false }).rows, journal);
    assert.equal(statSync(join(home, '.claude', '.credentials.json')).uid, 1000);
    assert.equal(statSync(join(home, '.claude', '.credentials.json')).mode & 0o777, 0o600, 'credential modes kept');
    assert.equal(ownershipJournalPath(root, 'apply-test-1.jsonl'), journal);
    assert.equal(ownershipJournalPath(root, '../../etc/passwd'), null, 'a name, never a path out of the journal dir');
    assert.equal(ownershipJournalPath(root, 'missing.jsonl'), null);
    const r = revertOwnershipJournal(ownershipJournalPath(root, 'apply-test-1.jsonl'));
    assert.ok(r.restored >= 3);
    assert.equal(statSync(join(home, '.claude', '.credentials.json')).uid, 0);
    assert.equal(statSync(join(home, '.claude', '.credentials.json')).mode & 0o777, 0o600);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
