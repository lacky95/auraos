// Golden spawn arguments (Phase 5 Stage 1, ARI §6): the `docker run` argv of
// ContainerRunner and the `proot` argv plus env of ProotRunner, per fixture
// app, must stay byte-identical across refactors. Every Phase 5 stream extends
// this test; a deliberate change (an owner-approved difference, e.g. the home
// source in stream H) updates test/golden/spawn-args.json in the same commit.
//
// Missing golden file: the test writes it from the current code and fails, so
// a first run records the baseline and the next run compares against it.
//
// Stream H (owner-approved difference, D65): the home source. Every fixture
// mounts the App Home the Home Resolver decided (`aura/apphomes/<inst>/…`),
// the System Terminal its owner's Private Home; an unwrapped PRoot spawn
// (`direct`) is refused, since it has no home of its own.
//
// Stream R2 (owner-approved difference, Phase 5b P-3): the `direct` column is
// gone (PRoot never runs an app unwrapped) and a `pool` column records the
// pool placement's refusal (not built in this release; no fallback to master).
// The `proot` column is the narrowed master placement: setpriv to the app
// identity, no /workspace beyond the shared pieces, no /run/context, no
// socket, a per-instance /tmp and a clean env. PRoot runs only app
// identities, so a fixture without one runs there as PROOT_APP_IDENTITY.
// Stream T (owner-approved D89 B4 strict, D69): every container start carries
// its relay mode (`AURA_RELAY_STRICT=strict` by default); a System Terminal
// carries its session user and the tmux socket tmpfs, and with a session
// identity runs as that user's uid. Owner decision (2026-11-26): a session host
// gets AURA_SERVER_SEALED (production build only, execute-only node) and its
// lifecycle token as a one-time file, never `-e AURA_LIFECYCLE_TOKEN`; the
// synthesised start script (every fixture's digest) carries the sealed branch.
// Stream T2 (owner decision 2026-11-27): no execute-only node. A session host
// with a session identity runs as --user 0:0 with only SETUID/SETGID (its
// session launcher `aura-term-launch serve` is the command, the server runs as
// the Terminal service uid, the sessions as the user), carries
// AURA_SESSION_HOST/AURA_SESSION_UID, the session-identity label, the user's
// tmux tmpfs at /run/aura-term/<uid> and the server's /run/aura-term-server;
// the start script's session-host branch replaces the sealed one (digests).
// Stream C (owner-approved difference, Q7): no `/run/context` mount or bind;
// the context env is what the kernel resolved for the start (`ctx.contextEnv`:
// declared AND granted keys), which the runners pass through unchanged.
// Root requests (owner decision 5-main item 3, new fixture `approved-root`):
// an approved root request runs as --user 0:0 with cap-drop ALL and
// no-new-privileges; every other fixture is unchanged.
// L5 (Sentinel snapshot, security fix): the infrastructure env, the Context
// keys and the instance token leave the command line for the start's env file
// (runtimes/container/envFile.ts). The container column records it where
// docker gets it, `--env-file` right after `run`, as the file's lines in
// order; every other argv entry is unchanged.
//
// D117.3 (owner Q7, owner-approved difference): no automatic legacy tool mode. The fixtures used to run on an
// empty toolchain mirror, which picked the symlink mode and mounted the WHOLE toolchain at /aura/all-tools into
// every sandbox (grants advisory). Now the mirror is ready, every start is hardlink mode (AURA_TOOLS_MODE=hardlink)
// and no argv mounts or binds /aura/all-tools; every other entry is unchanged.
//
// Run via: node tools/run-tests.mjs --only=core

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const GOLDEN = join(dirname(fileURLToPath(import.meta.url)), 'golden', 'spawn-args.json');
const SOCKET = '/var/run/docker.sock';

// Module-level constants (network name) are read at import: set the env first.
// D121 O3: the shared network is aura-<scope>-net from the ownership identity (AURA_DOCKER_NETWORK is not read).
process.env['AURA_APP_DATA_VOLUME'] = 'golden_app-data';
process.env['AURA_NODE_MODULES_VOLUME'] = 'golden_node-modules';
process.env['AURA_SHELL_HOSTNAME'] = 'golden-shell';
delete process.env['AURA_HOST_WORKSPACE'];

const { AppManifestSchema } = await import('../dist/types/manifest.js');
const { ContainerRunner } = await import('../dist/app-manager/ContainerRunner.js');
const { ProotRunner } = await import('../dist/app-manager/ProotRunner.js');
const { prootRuntime } = await import('../dist/runtimes/proot/index.js');
const { healthRefusal } = await import('../dist/runtimes/ari.js');
const { deriveScope } = await import('../dist/runtimes/container/ownership.js');

/** D121 (F1, C10, O6): the golden installation: its workloads carry its ownership labels and its scoped names. */
const GOLDEN_SYSTEM_ID = '11111111-2222-4333-8444-555555555555';
const owned = (runner) => Object.assign(runner, { ownedBy: { systemId: () => GOLDEN_SYSTEM_ID, scope: () => deriveScope(GOLDEN_SYSTEM_ID) } });

const TMP = mkdtempSync(join(tmpdir(), 'aura-golden-'));
const dataDir = join(TMP, 'data');
const rootfs = join(TMP, 'rootfs');
const toolchain = join(TMP, 'toolchain');
for (const d of [dataDir, rootfs, join(toolchain, 'bin')]) mkdirSync(d, { recursive: true });
// D117.3 (owner Q7): a ready toolchain mirror, so tool grants hardlink. Without one a start with tool grants is
// refused (tool-allowlist-unenforceable); the whole store (/aura/all-tools) is never mounted automatically.
mkdirSync(join(dataDir, 'aura', 'toolchain', 'bin'), { recursive: true });
for (const bin of ['git', 'rg', 'docker']) writeFileSync(join(dataDir, 'aura', 'toolchain', 'bin', bin), `ELF ${bin}`, { mode: 0o755 });

const opts = { baseRootfs: rootfs, toolchainDir: toolchain, appsDir: join(TMP, 'apps'), dataDir, osApiBase: 'http://127.0.0.1:3000' };
const stubStores = (runner, volumes) => {
  runner.volumeStore = { ensureAll: async () => {}, resolveMounts: async () => volumes.map((v) => ({ ...v })), volumesDir: join(dataDir, 'context', 'volumes') };
};

const manifest = (extra) => AppManifestSchema.parse({
  id: extra.id, name: 'Golden', version: '1.0.0', ...extra,
});

function userApp(id, files = {}) {
  const dir = join(dataDir, 'scopes', 'users', 'default', 'apps', id);
  mkdirSync(dir, { recursive: true });
  for (const [f, body] of Object.entries(files)) writeFileSync(join(dir, f), body);
  return dir;
}

/** A resolved App Home (homes/HomeResolver.ts) as the spawn seam hands it over. */
const appHome = (inst, scope = 'global', user = 'default') => {
  const sub = scope === 'global' ? `aura/apphomes/${inst}/global` : `aura/apphomes/${inst}/users/${user}`;
  return { kind: scope === 'global' ? 'app-global' : 'app-user', hostPath: join(dataDir, sub), volumeSubpath: sub, logicalPath: '/home/aura', uid: 0, gid: 0, mode: 0o700 };
};
const privateHome = (user) => ({
  kind: 'private', hostPath: join(dataDir, 'aura', 'home', user), volumeSubpath: `aura/home/${user}`, logicalPath: '/home/lukas', uid: 1000, gid: 1000, mode: 0o700,
});

/** The fixture apps. Each runs through both runners. */
const FIXTURES = [
  {
    name: 'system-default',
    manifest: { id: 'org.golden.system' },
    appDir: '/workspace/apps/org.golden.system',
    ctx: { home: appHome('inst-system') },
    contextEnv: {},
    volumes: [],
  },
  {
    name: 'user-tools-token-owner-preview',
    manifest: { id: 'org.golden.user', tools: ['git', 'ripgrep'] },
    appDir: () => userApp('org.golden.user', { 'entrypoint.sh': '#!/bin/sh\n' }),
    ctx: { instanceToken: { token: 'tok-1', nonce: 'nonce-1' }, owner: 'default', preview: 'ws/preview-1', sourceMode: 'open', home: appHome('inst-user', 'user') },
    contextEnv: { FOO: 'bar', APP_ID: 'clobber-attempt' },
    volumes: [{ name: 'shared', mountPath: '/mnt/shared', mode: 'rw' }, { name: 'ro', mountPath: '/mnt/ro', mode: 'ro' }],
  },
  {
    name: 'wildcard-closed-raw',
    manifest: { id: 'org.golden.raw', tools: ['*'], runtime: 'raw', entrypoint: 'start.sh', sandbox: 'container' },
    appDir: () => userApp('org.golden.raw', { 'start.sh': '#!/bin/sh\n' }),
    ctx: { sourceMode: 'closed', owner: 'u-2', home: appHome('inst-raw') },
    contextEnv: { SECRET_KEY: 'v' },
    volumes: [],
  },
  {
    // Stream N (D58): the System Terminal on its user's private network.
    // A context key can't replace its listen env (pushed after the context env).
    name: 'system-terminal-private-network',
    manifest: { id: 'com.aura.terminal', tools: ['*'], sandbox: 'container' },
    appDir: '/workspace/apps/com.aura.terminal',
    ctx: { owner: 'default', home: privateHome('default') },
    contextEnv: { AURA_LISTEN_SUBNET: '0.0.0.0/0' },
    volumes: [],
    term: { name: `aura-${deriveScope(GOLDEN_SYSTEM_ID)}-term-default`, subnet: '172.30.0.0/16' },
  },
  {
    // Stream T (D69): the System Terminal as its user's session host: the
    // user's uid (passwd names the username), no capabilities, the user's
    // Private Home, AURA_SESSION_USER and the tmux socket tmpfs.
    name: 'system-terminal-session-user',
    manifest: { id: 'com.aura.terminal', tools: ['*'], sandbox: 'container' },
    appDir: '/workspace/apps/com.aura.terminal',
    ctx: { owner: 'default', identity: { uid: 1000, gid: 1000, range: 'owner', userId: 'default', account: 'lukas', home: '/home/lukas' }, home: privateHome('default') },
    contextEnv: {},
    volumes: [],
    term: { name: `aura-${deriveScope(GOLDEN_SYSTEM_ID)}-term-default`, subnet: '172.30.0.0/16' },
  },
  {
    // Stream A (P5-3): an installation with runAs: app. --user, cap-drop ALL,
    // no-new-privileges and the generated passwd/group (container); setpriv
    // to the same uid and the passwd/group binds (PRoot, R2).
    name: 'app-identity',
    manifest: { id: 'org.golden.appid', sandbox: 'container' },
    appDir: () => userApp('org.golden.appid'),
    ctx: { owner: 'default', identity: { uid: 200001, gid: 200001, range: 'app' }, installationId: '3f1c2e7a-0000-4000-8000-000000000001', home: { ...appHome('3f1c2e7a-0000-4000-8000-000000000001'), uid: 200001, gid: 200001 } },
    contextEnv: {},
    volumes: [],
  },
  {
    // Owner decision 5-main item 3: an APPROVED root request (manifest `execution`).
    // uid 0 and nothing more: --user 0:0, cap-drop ALL, no-new-privileges, no
    // passwd mounts, no socket (even with docker and *), no --privileged/--cap-add.
    // PRoot refuses it (R2).
    name: 'approved-root',
    manifest: { id: 'org.golden.rootreq', tools: ['docker', '*'], sandbox: 'container', execution: { runAs: 'root', reason: 'binds :80' } },
    appDir: () => userApp('org.golden.rootreq'),
    ctx: { owner: 'default', identity: { uid: 0, gid: 0, range: 'root', approvedRoot: true }, installationId: '3f1c2e7a-0000-4000-8000-000000000002', home: appHome('3f1c2e7a-0000-4000-8000-000000000002') },
    contextEnv: {},
    volumes: [],
  },
  {
    name: 'docker-tool',
    manifest: { id: 'org.golden.docker', tools: ['docker'] },
    appDir: () => userApp('org.golden.docker'),
    ctx: { home: appHome('inst-docker') },
    contextEnv: {},
    volumes: [],
  },
];

/** Normalise run-specific values; the docker socket is checked separately (never bound, J.7). */
function norm(value) {
  // Long values (the synthesised start scripts) are pinned by their digest.
  return JSON.parse(JSON.stringify(value).split(TMP).join('<TMP>'), (_k, v) =>
    typeof v === 'string' && v.length > 200 ? `<sha256:${createHash('sha256').update(v).digest('hex')}>` : v);
}
function noSocket(argv) {
  const found = argv.some((a, i) => (a === '-v' && argv[i + 1] === `${SOCKET}:${SOCKET}`) || a === `--bind=${SOCKET}:${SOCKET}` || String(a).includes(SOCKET));
  assert.equal(found, false, 'stream J.7: no sandbox gets the Docker socket, whatever tools[] says (`*`, `docker`)');
  return argv;
}

async function containerArgv(fx) {
  const runner = owned(new ContainerRunner(opts));
  const appDir = typeof fx.appDir === 'function' ? fx.appDir() : fx.appDir;
  const m = manifest(fx.manifest);
  const instanceId = `${m.id}-1`;
  const ctx = { appDir, instanceDataDir: join(dataDir, 'scopes', 'users', 'default', 'apps', m.id, instanceId), contextEnv: { ...fx.contextEnv }, ...fx.ctx };
  const argv = runner.buildDockerArgs(instanceId, m.id, 4321, m, `aura-${instanceId}`, ctx, fx.volumes, fx.term ?? null);
  return norm(withEnvFile(noSocket(argv), runner.buildDockerEnvFile(instanceId, m, `aura-${instanceId}`, ctx, fx.term ?? null)));
}

/** The argv as docker gets it (envFile.ts): `--env-file` after the subcommand, recorded as the file's lines. */
function withEnvFile(argv, lines) {
  return lines.length ? [argv[0], '--env-file', lines, ...argv.slice(1)] : argv;
}

/** The app identity a PRoot fixture without one runs as (PRoot refuses root, R2). */
const PROOT_APP_IDENTITY = { uid: 200099, gid: 200099, range: 'app' };

/** The master placement's launch (command, prefix, env), with AURA_USE_PROOT set. */
async function prootLaunch(fx, { ctx: extra = {}, env: hostEnv = { AURA_USE_PROOT: 'true' } } = {}) {
  const saved = process.env['AURA_USE_PROOT'];
  if (hostEnv.AURA_USE_PROOT === undefined) delete process.env['AURA_USE_PROOT']; else process.env['AURA_USE_PROOT'] = hostEnv.AURA_USE_PROOT;
  try {
    const runner = new ProotRunner(opts);
    stubStores(runner, fx.volumes);
    let captured;
    runner.startProcess = async (_i, _a, _p, launch, entrypointArgv) => {
      captured = { launch, entrypointArgv };
      return 4242;
    };
    const appDir = typeof fx.appDir === 'function' ? fx.appDir() : fx.appDir;
    const m = manifest(fx.manifest);
    const instanceId = `${m.id}-1`;
    await runner.spawn(instanceId, m.id, 4321, m, {
      appDir, instanceDataDir: join(dataDir, 'inst', instanceId), identity: PROOT_APP_IDENTITY, contextEnv: { ...fx.contextEnv }, ...fx.ctx, ...extra,
    });
    const { command, prefix, env, appDir: cwd } = captured.launch;
    assert.ok(!prefix.some((a) => a.includes(SOCKET)), 'PRoot never binds the docker socket');
    assert.match(env['AURA_LIFECYCLE_TOKEN'], /^[A-Za-z0-9_-]{16,}$/);
    return norm({
      command, prefix, appDir: cwd,
      entrypointArgv: captured.entrypointArgv,
      env: Object.fromEntries(Object.entries({ ...env, AURA_LIFECYCLE_TOKEN: '<token>' }).sort(([a], [b]) => a.localeCompare(b))),
    });
  } finally {
    if (saved === undefined) delete process.env['AURA_USE_PROOT']; else process.env['AURA_USE_PROOT'] = saved;
  }
}

/** The pool placement: refused before any start (not built in this release), never the master's argv. */
function prootPool() {
  const runtime = prootRuntime(new ProotRunner(opts), { baseRootfs: rootfs, env: { AURA_USE_PROOT: 'true' } });
  return { refused: healthRefusal(runtime.health({ placement: 'pool' })) };
}

test('spawn args match the golden file (container argv; proot master launch and env; proot pool)', async () => {
  const actual = {};
  for (const fx of FIXTURES) {
    actual[fx.name] = {
      container: await containerArgv(fx),
      // 5-main (R2 + T): PRoot runs app identities only, so a session host's user identity is a recorded refusal.
      proot: await prootLaunch(fx).catch((err) => {
        if (err?.name !== 'ProotIdentityError') throw err;
        return { refused: err.message };
      }),
      pool: prootPool(),
    };
  }
  if (!existsSync(GOLDEN)) {
    mkdirSync(dirname(GOLDEN), { recursive: true });
    writeFileSync(GOLDEN, JSON.stringify(actual, null, 2) + '\n');
    assert.fail(`golden file was missing; recorded ${GOLDEN} from the current code (run again to compare)`);
  }
  const golden = JSON.parse(readFileSync(GOLDEN, 'utf-8'));
  for (const name of Object.keys(golden)) {
    assert.deepEqual(actual[name], golden[name], `fixture ${name}`);
  }
  assert.deepEqual(Object.keys(actual).sort(), Object.keys(golden).sort(), 'fixture set');
});

test('no resolved home: both runners refuse the spawn (no shared-home fallback)', async () => {
  const fx = { ...FIXTURES[0], ctx: {} };
  await assert.rejects(containerArgv(fx), /no home was resolved/);
  await assert.rejects(prootLaunch(fx), /no home was resolved/);
  const tmpfs = { ...FIXTURES[0], ctx: { home: { kind: 'ephemeral', hostPath: null, volumeSubpath: null, logicalPath: '/home/aura', uid: 1000, gid: 1000, mode: 0o700 } } };
  await assert.rejects(containerArgv(tmpfs), /can't be an app process's home/);
  await assert.rejects(prootLaunch(tmpfs), /can't be an app process's home/);
});

test('R2: PRoot refuses a root (or non-app) identity, never runs it as root', async () => {
  for (const identity of [undefined, { uid: 0, gid: 0, range: 'root' }, { uid: 1000, gid: 1000, range: 'owner' }]) {
    await assert.rejects(prootLaunch(FIXTURES[0], { ctx: { identity } }),
      (e) => e.name === 'ProotIdentityError' && /only under its own app identity/.test(e.message) && /run-as org\.golden\.system app/.test(e.message));
  }
});

test('R2: without AURA_USE_PROOT (proot-host) the runner itself refuses; nothing runs unwrapped', async () => {
  for (const v of [undefined, 'false', 'no']) {
    await assert.rejects(prootLaunch(FIXTURES[0], { env: { AURA_USE_PROOT: v } }), /runtime proot is not available: AURA_USE_PROOT is not true/);
  }
});

test('R2: the master placement is narrowed (no /workspace, /run/context, socket or master env; own /tmp; app uid)', async () => {
  const fx = FIXTURES.find((f) => f.name === 'user-tools-token-owner-preview');
  const saved = process.env['AURA_GOLDEN_LEAK'];
  process.env['AURA_GOLDEN_LEAK'] = 'master-only';
  try {
    const l = await prootLaunch({ ...fx, manifest: { ...fx.manifest, context: ['FOO', 'APP_ID'] } });
    assert.equal(l.command, 'setpriv');
    assert.deepEqual(l.prefix.slice(0, 6), ['--reuid=200099', '--regid=200099', '--clear-groups', '--no-new-privs', '--', 'proot']);
    assert.ok(!l.prefix.includes('--bind=/workspace:/workspace'), 'never all of /workspace');
    assert.ok(!l.prefix.some((a) => /^--bind=\/workspace\/apps(\/|:|$)/.test(a)), 'no other app dir (only its own appDir)');
    assert.ok(!l.prefix.some((a) => a.endsWith(':/run/context')), 'no /run/context');
    assert.ok(l.prefix.includes('--bind=<TMP>/data/aura/runtime/org.golden.user-1/tmp:/tmp'), 'its own /tmp');
    assert.ok(!l.prefix.includes('--bind=/tmp'), 'never the master /tmp');
    assert.equal(l.env['AURA_GOLDEN_LEAK'], undefined, 'nothing of the master env');
    assert.equal(l.env['FOO'], 'bar', 'a declared context key');
    assert.equal(l.env['APP_ID'], 'org.golden.user', 'a context key never clobbers an OS var');
    // Stream C: the kernel decides the keys (declared AND granted, ctx.contextEnv); the runner hands over exactly those.
    const ungranted = await prootLaunch({ ...fx, contextEnv: {} });
    assert.equal(ungranted.env['FOO'], undefined, 'a key the kernel did not grant is not handed over');
  } finally {
    if (saved === undefined) delete process.env['AURA_GOLDEN_LEAK']; else process.env['AURA_GOLDEN_LEAK'] = saved;
  }
  const { statSync } = await import('node:fs');
  const st = statSync(join(dataDir, 'aura', 'runtime', 'org.golden.user-1', 'tmp'));
  assert.equal(st.mode & 0o777, 0o700);
  if (process.getuid?.() === 0) assert.deepEqual([st.uid, st.gid], [200099, 200099], 'the tmp dir belongs to the app identity');
});

test('audit N4: every AURA_* variable the spawn args set is on exactly one kernel list (server-only or session-visible)', async () => {
  const { SERVER_ONLY_ENV, SESSION_VISIBLE_ENV } = await import('../dist/runtimes/workloadEnv.js');
  const golden = readFileSync(GOLDEN, 'utf-8');
  const set = new Set(golden.match(/AURA_[A-Z0-9_]+(?==)|(?<=")AURA_[A-Z0-9_]+(?=":)/g) ?? []);
  assert.ok(set.size >= 10, `the golden file sets the AURA_* variables (${[...set].join(', ')})`);
  for (const name of set) {
    const n = Number(SERVER_ONLY_ENV.includes(name)) + Number(SESSION_VISIBLE_ENV.includes(name));
    assert.equal(n, 1, `${name}: add it to SERVER_ONLY_ENV (a session must not see it) or SESSION_VISIBLE_ENV (runtimes/workloadEnv.ts)`);
  }
  for (const name of SERVER_ONLY_ENV) assert.ok(!SESSION_VISIBLE_ENV.includes(name), name);
});

// D106 (owner decision, 2026-11-27): the app build and dependency-install containers take their resource limits
// from the one mapping (runtimes/container/limits.ts `limitArgs`): `--cpus=2 --memory=<3 GiB> --memory-swap=<same>
// --pids-limit=512` by default (the caps they always had, now with no swap beyond memory), or the limits the
// caller names. Recorded in golden/build-args.json (written on the first run).
const BUILD_GOLDEN = join(dirname(fileURLToPath(import.meta.url)), 'golden', 'build-args.json');
test('build and provision container argv match golden/build-args.json (D106 limits)', () => {
  const runner = owned(new ContainerRunner(opts));
  const appDir = join(dataDir, 'scopes', 'users', 'default', 'apps', 'io.golden.build');
  mkdirSync(appDir, { recursive: true });
  const out = {
    'build:default': norm(runner.buildAppArgs('io.golden.build', appDir)),
    'build:limits': norm(runner.buildAppArgs('io.golden.build', appDir, { cpus: 0.5, memoryBytes: 268435456, pids: 64 })),
    'provision:default:astro': norm(runner.provisionAppArgs('io.golden.build', appDir, 'astro')),
    'provision:limits:raw': norm(runner.provisionAppArgs('io.golden.build', appDir, 'raw', { memoryBytes: 1073741824 })),
  };
  // Exceptions audit F2: the build runs app-supplied code, confined at least like the install step of the same code.
  for (const key of ['build:default', 'build:limits', 'provision:default:astro', 'provision:limits:raw']) {
    const flat = out[key].join(' ');
    assert.ok(flat.includes('--security-opt no-new-privileges'), `${key}: no-new-privileges`);
    assert.ok(flat.includes('--cap-drop NET_RAW'), `${key}: no NET_RAW`);
    assert.ok(!flat.includes('--privileged') && !flat.includes('--cap-add'), `${key}: no extra privilege`);
  }
  if (!existsSync(BUILD_GOLDEN)) {
    writeFileSync(BUILD_GOLDEN, `${JSON.stringify(out, null, 2)}\n`);
    assert.fail(`recorded a new golden file at ${BUILD_GOLDEN}: review and commit it`);
  }
  assert.deepEqual(out, JSON.parse(readFileSync(BUILD_GOLDEN, 'utf-8')));
});

// Phase 6 L (owner question f, D80): the Normal layout. The shell runs from a release
// (os/release-entry.sh: /workspace → /releases/<id>), so every piece of the AuraOS tree a
// container sees (packages, root files, .aura, bashrc, a system app's source, node_modules)
// is a read-only volume-subpath of the data volume under releases/<id>/, never a host bind
// of AURA_HOST_WORKSPACE, whatever the caller asks (a system app's own source included).
// Recorded in golden/spawn-args-normal.json (written on the first run).
const NORMAL_GOLDEN = join(dirname(fileURLToPath(import.meta.url)), 'golden', 'spawn-args-normal.json');
const RELEASE_ID = '0.1.0-0123456789ab-cafebabe';
function normalRunner() {
  const rel = join(TMP, 'releases', RELEASE_ID);
  mkdirSync(rel, { recursive: true });
  writeFileSync(join(rel, '.complete'), '');
  const ws = join(TMP, 'ws-release');
  if (!existsSync(ws)) symlinkSync(rel, ws);
  const saved = { dir: process.env['AURA_WORKSPACE_DIR'], host: process.env['AURA_HOST_WORKSPACE'] };
  process.env['AURA_WORKSPACE_DIR'] = ws;
  process.env['AURA_HOST_WORKSPACE'] = '/host/checkout-never-used';
  try { return owned(new ContainerRunner(opts)); } finally {
    for (const [k, v] of [['AURA_WORKSPACE_DIR', saved.dir], ['AURA_HOST_WORKSPACE', saved.host]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}

test('C13 P4: the env file of a Terminal on a network the shell\'s host policy refuses adds nothing to NO_PROXY', () => {
  const runner = owned(new ContainerRunner(opts));
  const fx = FIXTURES.find((f) => f.name === 'system-terminal-private-network');
  const m = manifest(fx.manifest);
  const instanceId = `${m.id}-1`;
  const infra = { digest: 'd', subpath: 'aura/infra/generated/abc', env: { NO_PROXY: 'localhost', no_proxy: 'localhost' } };
  const ctx = { appDir: fx.appDir, instanceDataDir: join(dataDir, 'inst-p4'), contextEnv: {}, ...fx.ctx, infra };
  const env = (term) => runner.buildDockerEnvFile(instanceId, m, `aura-${instanceId}`, ctx, term);
  const unsafe = env({ name: 'aura-term-default', subnet: '172.30.0.0/16' });
  assert.deepEqual(unsafe, env(null), 'a legacy/foreign network name keeps the plain base: same NO_PROXY as no network');
  assert.notDeepEqual(env(fx.term), unsafe, 'a host-safe one adds its <shell>.<network> host');
});

test('Normal layout: container and build argv match golden/spawn-args-normal.json; the release is only ever read-only', () => {
  const runner = normalRunner();
  const out = {};
  for (const name of ['system-default', 'user-tools-token-owner-preview', 'system-terminal-session-user']) {
    const fx = FIXTURES.find((f) => f.name === name);
    const appDir = typeof fx.appDir === 'function' ? fx.appDir() : fx.appDir;
    const m = manifest(fx.manifest);
    const instanceId = `${m.id}-1`;
    const ctx = { appDir, instanceDataDir: join(dataDir, 'scopes', 'users', 'default', 'apps', m.id, instanceId), contextEnv: { ...fx.contextEnv }, ...fx.ctx };
    out[name] = norm(withEnvFile(noSocket(runner.buildDockerArgs(instanceId, m.id, 4321, m, `aura-${instanceId}`, ctx, fx.volumes, fx.term ?? null)),
      runner.buildDockerEnvFile(instanceId, m, `aura-${instanceId}`, ctx, fx.term ?? null)));
  }
  const buildDir = join(dataDir, 'scopes', 'users', 'default', 'apps', 'io.golden.build');
  mkdirSync(buildDir, { recursive: true });
  out['build:default'] = norm(runner.buildAppArgs('io.golden.build', buildDir));
  out['build:system'] = norm(runner.buildAppArgs('org.golden.system', '/workspace/apps/org.golden.system'));
  out['provision:default:astro'] = norm(runner.provisionAppArgs('io.golden.build', buildDir, 'astro'));
  out['sidecarRuntime.systemTree'] = runner.sidecarRuntime().systemTree;

  for (const [name, argv] of Object.entries(out)) {
    if (!Array.isArray(argv)) continue;
    const flat = argv.join(' ');
    assert.ok(!flat.includes('/host/checkout-never-used'), `${name}: no host checkout path in the Normal layout`);
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === '-v') assert.ok(!/^\/(workspace|host)\b/.test(argv[i + 1]) && !argv[i + 1].includes(':/workspace/'), `${name}: no host bind of the tree: ${argv[i + 1]}`);
      if (argv[i] === '--mount' && argv[i + 1].includes(`volume-subpath=releases/${RELEASE_ID}`)) {
        assert.ok(argv[i + 1].endsWith(',readonly'), `${name}: a release mount is read-only (D80): ${argv[i + 1]}`);
      }
    }
  }
  assert.ok(out['system-default'].includes(`type=volume,source=golden_app-data,target=/workspace/apps/org.golden.system,volume-subpath=releases/${RELEASE_ID}/apps/org.golden.system,readonly`),
    'a system app source comes from the release, read-only');
  assert.ok(out['system-default'].includes(`type=volume,source=golden_app-data,target=/workspace/node_modules,volume-subpath=releases/${RELEASE_ID}/node_modules,readonly`),
    "the release's own node_modules");
  assert.deepEqual(out['sidecarRuntime.systemTree'], { kind: 'release', releaseId: RELEASE_ID, dataVolume: 'golden_app-data' });

  if (!existsSync(NORMAL_GOLDEN)) {
    writeFileSync(NORMAL_GOLDEN, `${JSON.stringify(out, null, 2)}\n`);
    assert.fail(`recorded a new golden file at ${NORMAL_GOLDEN}: review and commit it`);
  }
  assert.deepEqual(out, JSON.parse(readFileSync(NORMAL_GOLDEN, 'utf-8')));
});

// D80/D57 Option A, owner decision 2026-12-08 (binding): system write protection and app write protection are separate.
// Outside Developer Mode (the runner's codeReadOnly) the AuraOS system tree is read-only; a data-volume app keeps its
// own existing app write protection (Track P open/closed + the prod rule, ownSourceReadOnly) in every system mode.
test('D80/D57 Normal mode (checkout layout): system code read-only; a data-volume app per its own source mode; app open never makes system paths writable', async () => {
  const { appFingerprint, writeBuildStamp } = await import('../dist/builds/appBuild.js');
  const { appCodeReadOnly } = await import('../dist/app-manager/ContainerRunner.js');
  const argvOf = (fx, normal) => {
    const runner = owned(new ContainerRunner(opts));
    runner.codeReadOnly = () => normal;
    const appDir = typeof fx.appDir === 'function' ? fx.appDir() : fx.appDir;
    const m = manifest(fx.manifest);
    const instanceId = `${m.id}-1`;
    const ctx = { appDir, instanceDataDir: join(dataDir, 'scopes', 'users', 'default', 'apps', m.id, instanceId), contextEnv: {}, ...fx.ctx };
    return runner.buildDockerArgs(instanceId, m.id, 4321, m, `aura-${instanceId}`, ctx, [], null);
  };
  /** The app's own source mount ('-v'/'--mount' value with target /workspace/apps/<id>) and whether it is read-only. */
  const own = (argv, id) => {
    for (let i = 0; i < argv.length; i++) {
      const v = String(argv[i + 1] ?? '');
      if (argv[i] === '-v' && v.split(':')[1] === `/workspace/apps/${id}`) return { v, ro: v.endsWith(':ro') };
      if (argv[i] === '--mount' && v.includes(`target=/workspace/apps/${id},`)) return { v, ro: v.endsWith(',readonly') };
    }
    assert.fail(`no own-source mount for ${id}`);
  };
  /** Every mount of the system tree (a bind of /workspace or a node_modules volume) except a data-volume app's own dir. */
  const systemMountsReadOnly = (argv, id) => {
    for (let i = 0; i < argv.length; i++) {
      const v = String(argv[i + 1] ?? '');
      if (argv[i] === '-v' && (v.startsWith('/workspace') || v.includes(':/workspace'))) assert.ok(v.endsWith(':ro'), `${id}: system bind writable: ${v}`);
      if (argv[i] === '--mount' && /target=\/workspace(\/|,)/.test(v) && !v.includes(`target=/workspace/apps/${id},`) && !v.includes(`target=/workspace/apps/${id}/`)) {
        assert.ok(v.includes('readonly'), `${id}: system tree mount writable: ${v}`);
      }
    }
  };

  // System tree: read-only in Normal, whatever the app's source mode (an "open" never reaches system code); RW in Developer Mode.
  const sys = { manifest: { id: 'org.golden.system' }, appDir: '/workspace/apps/org.golden.system', ctx: { home: appHome('inst-system') } };
  assert.equal(own(argvOf(sys, true), 'org.golden.system').ro, true, 'Normal: a system app\'s code is read-only');
  assert.equal(own(argvOf({ ...sys, ctx: { ...sys.ctx, sourceMode: 'open' } }, true), 'org.golden.system').ro, true, 'Normal: "open" never makes system code writable');
  assert.equal(own(argvOf(sys, false), 'org.golden.system').ro, false, 'Developer Mode: the checkout is writable as before');

  // A projector-like data-volume app (Nexus/global, no dist → astro dev writes .astro/): writable in Normal, so it starts.
  const projector = { manifest: { id: 'io.golden.projector', runtime: 'astro' }, appDir: () => userApp('io.golden.projector', { 'astro.config.mjs': 'export default {}\n' }), ctx: { home: appHome('inst-proj'), sourceMode: 'closed' } };
  const pArgv = argvOf(projector, true);
  assert.equal(own(pArgv, 'io.golden.projector').ro, false, 'Normal: a dev-server data-volume app keeps its own dir writable (no EROFS on .astro)');
  systemMountsReadOnly(pArgv, 'io.golden.projector');

  // A data-volume app with the existing app write protection (closed agent workspace, tools '*', serving its build):
  // read-only when closed, writable when opened (aura dev open), in Normal and in Developer Mode alike.
  const wsDir = userApp('io.golden.agentws', { 'astro.config.mjs': 'export default {}\n' });
  mkdirSync(join(wsDir, 'src', 'pages'), { recursive: true });
  writeFileSync(join(wsDir, 'src', 'pages', 'index.astro'), 'a');
  mkdirSync(join(wsDir, 'dist', 'server'), { recursive: true });
  writeFileSync(join(wsDir, 'dist', 'server', 'entry.mjs'), '');
  writeBuildStamp(wsDir, appFingerprint(wsDir));
  const ws = (mode) => ({ manifest: { id: 'io.golden.agentws', runtime: 'astro', tools: ['*'] }, appDir: wsDir, ctx: { home: appHome('inst-ws'), sourceMode: mode } });
  for (const normal of [true, false]) {
    assert.equal(own(argvOf(ws('closed'), normal), 'io.golden.agentws').ro, true, `closed → read-only (normal=${normal})`);
    const opened = argvOf(ws('open'), normal);
    assert.equal(own(opened, 'io.golden.agentws').ro, false, `open → writable (normal=${normal})`);
    if (normal) systemMountsReadOnly(opened, 'io.golden.agentws');
  }

  // The rule itself: the system mode reaches only the system tree.
  const m = manifest({ id: 'io.x' });
  assert.equal(appCodeReadOnly({ appDir: '/workspace/apps/io.x', sourceMode: 'open' }, m, 'dev', true), true);
  assert.equal(appCodeReadOnly({ appDir: '/workspace/apps/io.x' }, m, 'dev', false), false);
  assert.equal(appCodeReadOnly({ appDir: join(dataDir, 'scopes', 'global', 'apps', 'io.x'), sourceMode: 'closed' }, m, 'dev', true), false);
});

test('ASTRO_TELEMETRY_DISABLED=1 reaches every identity: legacy root, approved root, app uid, owner uid; PRoot (app identity)', async () => {
  const legacy = { ...FIXTURES[0], ctx: { ...FIXTURES[0].ctx, identity: { uid: 0, gid: 0, range: 'root' } } };
  const fixtures = [FIXTURES[0], legacy, ...FIXTURES.filter((f) => f.ctx?.identity)];
  assert.ok(FIXTURES.some((f) => f.ctx?.identity?.approvedRoot), 'an approved-root fixture');
  assert.ok(FIXTURES.some((f) => f.ctx?.identity?.range === 'app'), 'an app-uid fixture');
  for (const fx of fixtures) {
    const argv = await containerArgv(fx);
    assert.equal(argv.filter((a) => a === 'ASTRO_TELEMETRY_DISABLED=1').length, 1, `container ${fx.name}`);
  }
  const l = await prootLaunch(FIXTURES[0]);
  assert.equal(l.env.ASTRO_TELEMETRY_DISABLED, '1');
});
