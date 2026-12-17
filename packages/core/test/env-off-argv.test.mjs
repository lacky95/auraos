// @security-test inv.secrets-not-exported
// L5 (Sentinel snapshot, security fix): no secret on the docker command line.
// A granted Context value, the instance token, the infrastructure env or a
// sidecar's env never travels as `-e K=V`, where the host's process table and
// any log of the argv would show it: the container module hands it over in an
// env file (runtimes/container/envFile.ts, 0600 in a private 0700 dir, gone
// when the docker call returns, failed or not).
//
// Every argv builder of an app start, a build, a dependency install and an OS
// sidecar (create, seed, exec) runs over fixtures carrying canary values; no
// canary may appear in any argv string, and each must arrive in the env file.
// `docker inspect` still shows the values in Config.Env (docker's model).
//
// Run via: node tools/run-tests.mjs --only=core
import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env['AURA_APP_DATA_VOLUME'] = 'canary_app-data';
process.env['AURA_NODE_MODULES_VOLUME'] = 'canary_node-modules';
process.env['AURA_SHELL_HOSTNAME'] = 'canary-shell';
delete process.env['AURA_HOST_WORKSPACE'];

const { AppManifestSchema } = await import('../dist/types/manifest.js');
const { ContainerRunner } = await import('../dist/app-manager/ContainerRunner.js');
const { containerSidecars, sidecarCreateArgs } = await import('../dist/runtimes/container/sidecars.js');
const { EnvFileError, envFileLines, withEnvFile, withEnvFileSync } = await import('../dist/runtimes/container/envFile.js');

// Canaries built at runtime (the secret scanner reads literals; these are test values, not credentials).
const SECRET = ['canary', 'secret', '9f3a1c'].join('-');
const TOKEN = ['canary', 'token', '7b2e44'].join('-');
const INFRA = 'canary-infra-51d0aa';
const CANARIES = [SECRET, TOKEN, INFRA];

function assertNoCanary(argv, what) {
  for (const a of argv) {
    for (const c of CANARIES) assert.ok(!String(a).includes(c), `${what}: a canary value is on the command line: ${a}`);
  }
}

const TMP = fs.mkdtempSync(join(tmpdir(), 'aura-canary-'));
const dataDir = join(TMP, 'data');
for (const d of [dataDir, join(TMP, 'rootfs'), join(TMP, 'toolchain', 'bin')]) fs.mkdirSync(d, { recursive: true });
const opts = { baseRootfs: join(TMP, 'rootfs'), toolchainDir: join(TMP, 'toolchain'), appsDir: join(TMP, 'apps'), dataDir, osApiBase: 'http://127.0.0.1:3000' };

function userApp(id) {
  const dir = join(dataDir, 'scopes', 'users', 'default', 'apps', id);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
const appHome = (inst) => ({
  kind: 'app-global', hostPath: join(dataDir, `aura/apphomes/${inst}/global`), volumeSubpath: `aura/apphomes/${inst}/global`,
  logicalPath: '/home/aura', uid: 0, gid: 0, mode: 0o700,
});
const privateHome = (user) => ({
  kind: 'private', hostPath: join(dataDir, 'aura', 'home', user), volumeSubpath: `aura/home/${user}`, logicalPath: '/home/lukas', uid: 1000, gid: 1000, mode: 0o700,
});
const INFRA_VIEW = { digest: 'd', subpath: 'aura/infra/generated/abc', env: { HTTPS_PROXY: `http://${INFRA}:3128`, NO_PROXY: 'localhost' } };

const START_FIXTURES = [
  { name: 'user-app', manifest: { id: 'org.canary.user', tools: ['git'] }, appDir: () => userApp('org.canary.user'), ctx: { home: appHome('i1') } },
  { name: 'raw-closed', manifest: { id: 'org.canary.raw', runtime: 'raw', entrypoint: 'start.sh', sandbox: 'container' },
    appDir: () => { const d = userApp('org.canary.raw'); fs.writeFileSync(join(d, 'start.sh'), '#!/bin/sh\n'); return d; },
    ctx: { sourceMode: 'closed', owner: 'u-2', home: appHome('i2') } },
  { name: 'app-identity', manifest: { id: 'org.canary.appid', sandbox: 'container' }, appDir: () => userApp('org.canary.appid'),
    ctx: { identity: { uid: 200001, gid: 200001, range: 'app' }, installationId: '3f1c2e7a-0000-4000-8000-0000000000aa', home: { ...appHome('i3'), uid: 200001, gid: 200001 } } },
  { name: 'system-terminal-session-user', manifest: { id: 'com.aura.terminal', tools: ['*'], sandbox: 'container' }, appDir: '/workspace/apps/com.aura.terminal',
    ctx: { owner: 'default', identity: { uid: 1000, gid: 1000, range: 'owner', userId: 'default', account: 'lukas', home: '/home/lukas' }, home: privateHome('default') },
    term: { name: 'aura-term-default', subnet: '172.30.0.0/16' } },
];

test('app start, build and install: no canary in any argv; the start env file carries them in order', () => {
  const runner = new ContainerRunner(opts);
  // D121 O3: the shared network and the shell's name come from the ownership identity (its scope).
  runner.ownedBy = { systemId: () => '11111111-2222-4333-8444-555555555555', scope: () => '6cd3d3e7' };
  for (const fx of START_FIXTURES) {
    const m = AppManifestSchema.parse({ name: 'Canary', version: '1.0.0', ...fx.manifest });
    const instanceId = `${m.id}-1`;
    const appDir = typeof fx.appDir === 'function' ? fx.appDir() : fx.appDir;
    const ctx = {
      appDir, instanceDataDir: join(dataDir, 'scopes', 'users', 'default', 'apps', m.id, instanceId),
      contextEnv: { API_KEY: SECRET, HTTPS_PROXY: `http://${SECRET}@proxy:1`, AURA_INSTANCE_TOKEN: `${SECRET}-clobber` },
      instanceToken: { token: TOKEN, nonce: 'n' }, infra: INFRA_VIEW, ...fx.ctx,
    };
    const argv = runner.buildDockerArgs(instanceId, m.id, 4321, m, `aura-${instanceId}`, ctx, [], fx.term ?? null);
    assertNoCanary(argv, fx.name);
    assert.ok(argv.includes(`APP_ID=${m.id}`), `${fx.name}: the fixed OS vars stay -e (docker reads the env file first, so they win)`);
    assert.ok(argv.includes(`type=volume,source=canary_app-data,target=/etc/aura/infra,volume-subpath=${INFRA_VIEW.subpath},readonly`), `${fx.name}: the infra render is still mounted`);
    const lines = runner.buildDockerEnvFile(instanceId, m, `aura-${instanceId}`, ctx);
    const keys = lines.map((l) => l.slice(0, l.indexOf('=')));
    // Infra first (an app's own key wins), then the Context keys, the token last (a Context key can't replace it).
    assert.deepEqual(keys, ['HTTPS_PROXY', 'NO_PROXY', 'API_KEY', 'HTTPS_PROXY', 'AURA_INSTANCE_TOKEN', 'AURA_INSTANCE_TOKEN'], fx.name);
    assert.equal(lines.at(-1), `AURA_INSTANCE_TOKEN=${TOKEN}`);
    for (const c of CANARIES) assert.ok(lines.some((l) => l.includes(c)), `${fx.name}: ${c} reaches the container through the env file`);
  }
  const buildDir = userApp('org.canary.build');
  for (const [what, argv] of Object.entries({
    build: runner.buildAppArgs('org.canary.build', buildDir),
    provision: runner.provisionAppArgs('org.canary.build', buildDir, 'astro'),
  })) assertNoCanary(argv, what);
});

test('D117.8: the owner\'s installation settings come after every Context and infra value (last wins), before the token', () => {
  // @security-test terminal.type-review
  const runner = new ContainerRunner(opts);
  const fx = START_FIXTURES[0];
  const m = AppManifestSchema.parse({ name: 'Canary', version: '1.0.0', ...fx.manifest });
  const appDir = typeof fx.appDir === 'function' ? fx.appDir() : fx.appDir;
  const ctx = {
    appDir, instanceDataDir: join(dataDir, 'scopes', 'users', 'default', 'apps', m.id, `${m.id}-1`),
    contextEnv: { AURA_TERM_TYPE_REVIEW: '0' }, installationEnv: { AURA_TERM_TYPE_REVIEW: '1' },
    instanceToken: { token: TOKEN, nonce: 'n' }, ...fx.ctx,
  };
  const lines = runner.buildDockerEnvFile(`${m.id}-1`, m, `aura-${m.id}-1`, ctx);
  const review = lines.filter((l) => l.startsWith('AURA_TERM_TYPE_REVIEW='));
  assert.equal(review.at(-1), 'AURA_TERM_TYPE_REVIEW=1', 'docker\'s last-wins: the owner\'s setting');
  assert.equal(lines.at(-1), `AURA_INSTANCE_TOKEN=${TOKEN}`);
  // Off = not set at all (absent means off in the Terminal).
  assert.ok(!runner.buildDockerEnvFile(`${m.id}-1`, m, `aura-${m.id}-1`, { ...ctx, contextEnv: {}, installationEnv: undefined }).some((l) => l.startsWith('AURA_TERM_TYPE_REVIEW=')));
});

test('app start: a Context value an env file cannot carry is refused by name, never put on the command line', () => {
  const runner = new ContainerRunner(opts);
  const m = AppManifestSchema.parse({ id: 'org.canary.user', name: 'Canary', version: '1.0.0' });
  const ctx = { appDir: userApp('org.canary.user'), instanceDataDir: join(dataDir, 'inst'), home: appHome('i1'), contextEnv: { PEM: `${SECRET}\nline2` } };
  assert.throws(() => runner.buildDockerEnvFile('org.canary.user-1', m, 'aura-org.canary.user-1', ctx),
    (e) => e instanceof EnvFileError && e.key === 'PEM' && !e.message.includes(SECRET));
  for (const [env, re] of [[{ K: 'a\rb' }, /line break/], [{ K: 'a\0b' }, /NUL/], [{ K: 'x'.repeat(70_000) }, /longer than/], [{ 'A B': 'v' }, /name/], [{ '#K': 'v' }, /name/]]) {
    assert.throws(() => envFileLines(env), re);
  }
  assert.deepEqual(envFileLines({ A: ' lead and trail ', B: '' }), ['A= lead and trail ', 'B=']);
});

test('the env file: 0600 in a private 0700 dir, after the subcommand, removed on success, throw and rejection', async () => {
  const seen = [];
  const look = (argv) => {
    assert.equal(argv[0], 'run');
    assert.equal(argv[1], '--env-file');
    const file = argv[2];
    seen.push(file);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(join(file, '..')).mode & 0o777, 0o700);
    assert.equal(fs.readFileSync(file, 'utf-8'), `K=${SECRET}\nT=${TOKEN}\n`);
    assertNoCanary(argv, 'with env file');
    return argv.slice(3);
  };
  assert.deepEqual(withEnvFileSync(['run', 'img'], [`K=${SECRET}`, `T=${TOKEN}`], look), ['img']);
  assert.throws(() => withEnvFileSync(['run', 'img'], [`K=${SECRET}`, `T=${TOKEN}`], (a) => { look(a); throw new Error('docker failed'); }), /docker failed/);
  assert.deepEqual(await withEnvFile(['run', 'img'], [`K=${SECRET}`, `T=${TOKEN}`], async (a) => look(a)), ['img']);
  await assert.rejects(withEnvFile(['run', 'img'], [`K=${SECRET}`, `T=${TOKEN}`], async (a) => { look(a); throw new Error('rejected'); }), /rejected/);
  assert.equal(seen.length, 4);
  for (const f of seen) assert.ok(!fs.existsSync(join(f, '..')), `removed: ${f}`);
  // No env: the argv as it was, no file.
  assert.deepEqual(withEnvFileSync(['run', 'img'], [], (a) => a), ['run', 'img']);
});

// ─── OS sidecars (create, seed, exec) over a fake docker ─────────────────────

function fakeDocker(t) {
  const calls = [];
  t.mock.method(childProcess, 'execFile', (cmd, args, _o, cb) => {
    const i = args.indexOf('--env-file');
    const envFile = i > 0 ? { path: args[i + 1], body: fs.readFileSync(args[i + 1], 'utf-8'), mode: fs.statSync(args[i + 1]).mode & 0o777 } : null;
    calls.push({ args: [...args], envFile });
    const out = args[0] === 'image' ? 'PATH=/usr/bin:/bin\n' : args[0] === 'create' ? 'id1\n' : '';
    queueMicrotask(() => cb(null, out, ''));
    return { stdin: { end() {} }, kill() {} };
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return calls;
}

const SPEC = {
  name: 'box', template: 'box', image: 'alpine:3', command: ['sleep', 'infinity'], env: {}, envInherit: [], restart: 'no', dns: [], capabilities: [],
  devices: [], privileged: false, publish: [], volumes: [], inheritIdentity: true, inheritPermissions: true, inheritTools: true, inheritHome: true,
  seed: { command: ['init'] }, mounts: { own: true, inherit: false, exclude: [], forceRo: false },
};
/** D121: this installation's systemId (sidecars carry it). */
const SYSTEM_ID = '11111111-2222-4333-8444-555555555555';
const RT = { dataDir, appDataVolume: 'appvol', network: 'aura-net', osApiBase: 'http://aura-shell:3000', shellHostname: 'aura-shell',
  systemTree: { kind: 'checkout', hostRoot: '/ws', nodeModulesVolume: 'nm' }, toolsMode: 'symlink' };
const CREATE = {
  instanceId: 'io.canary.app-1', appId: 'io.canary.app', spec: SPEC, record: '{}', env: { API_KEY: SECRET, PROXY: INFRA }, token: TOKEN,
  home: appHome('i9'), parentIdentity: { uid: 200001, gid: 200001, range: 'app' }, permissions: ['sidecars.spawn'],
};

test('OS sidecar create, seed and exec: no canary in any argv; each env file is 0600 and gone after the call', async (t) => {
  const calls = fakeDocker(t);
  const built = await sidecarCreateArgs(CREATE, RT, { mountRootSubpath: (c) => `aura/mounts/${c}`, baseImage: 'aura-base', systemId: SYSTEM_ID });
  assertNoCanary(built.args, 'sidecarCreateArgs');
  assert.deepEqual(built.envFile.map((l) => l.slice(0, l.indexOf('='))),
    ['API_KEY', 'PROXY', 'HOME', 'AURA_APP_ID', 'AURA_INSTANCE_ID', 'AURA_SIDECAR_NAME', 'AURA_OS_URL', 'OS_API_BASE', 'AURA_SHELL_HOSTNAME', 'AURA_INSTANCE_TOKEN']);

  const ops = containerSidecars({ sidecarRuntime: () => RT, mountRootSubpath: (c) => `aura/mounts/${c}`, isolatedNetwork: (id) => `aura-inst-${id}` }, { baseImage: 'aura-base', systemId: () => SYSTEM_ID });
  await ops.create(CREATE);
  await ops.seed({ instanceId: CREATE.instanceId, spec: SPEC, env: { API_KEY: SECRET, AURA_INSTANCE_TOKEN: TOKEN } });
  await ops.run('aura-io.canary.app-1--box', { argv: ['echo'], env: { API_KEY: SECRET, T: TOKEN } });
  for (const c of calls) assertNoCanary(c.args, c.args[0]);
  const withFile = calls.filter((c) => c.envFile);
  assert.deepEqual(withFile.map((c) => c.args[0]), ['create', 'run', 'exec'], 'create, seed and exec each hand over an env file');
  for (const c of withFile) {
    assert.equal(c.args[1], '--env-file');
    assert.equal(c.envFile.mode, 0o600);
    assert.ok(c.envFile.body.includes(SECRET) && c.envFile.body.includes(TOKEN), `${c.args[0]}: the values arrive`);
    assert.ok(!fs.existsSync(c.envFile.path), `${c.args[0]}: the env file is removed after the call`);
  }
});

test('C13 P4: a Terminal on its private network gets its own OS_API_BASE host in NO_PROXY/no_proxy (else its shell calls go to the proxy)', () => {
  const runner = new ContainerRunner(opts);
  runner.ownedBy = { systemId: () => '11111111-2222-4333-8444-555555555555', scope: () => '6cd3d3e7' };
  const fx = START_FIXTURES.find((f) => f.name === 'system-terminal-session-user');
  const m = AppManifestSchema.parse({ name: 'Canary', version: '1.0.0', ...fx.manifest });
  const instanceId = `${m.id}-1`;
  const term = { name: 'aura-6cd3d3e7-term-default', subnet: '172.30.0.0/16' };
  const infra = { digest: 'd', subpath: 'aura/infra/generated/abc', env: { HTTPS_PROXY: `http://${INFRA}:3128`, NO_PROXY: 'localhost', no_proxy: 'localhost' } };
  const ctx = { appDir: fx.appDir, instanceDataDir: join(dataDir, 'inst-p4'), ...fx.ctx, infra };
  const argv = runner.buildDockerArgs(instanceId, m.id, 4321, m, `aura-${instanceId}`, ctx, [], term);
  const base = argv.find((a) => a.startsWith('OS_API_BASE=')).slice('OS_API_BASE='.length);
  const host = new URL(base).hostname;
  assert.equal(host, 'aura-6cd3d3e7-shell.aura-6cd3d3e7-term-default');
  const lines = runner.buildDockerEnvFile(instanceId, m, `aura-${instanceId}`, ctx, term);
  for (const k of ['NO_PROXY', 'no_proxy']) {
    const v = lines.find((l) => l.startsWith(`${k}=`)).slice(k.length + 1).split(',');
    assert.ok(v.includes(host), `${k} covers the Terminal's OS_API_BASE host: ${v}`);
    assert.ok(v.includes(`aura-${instanceId}`) && v.includes('localhost'), `${k} keeps the render and the container name`);
  }
  // Without a private network (or on one whose name the shell's host policy refuses) the base is the plain
  // one: its host (a non-default AURA_SHELL_HOSTNAME too) is covered, nothing else is added.
  const plain = `NO_PROXY=localhost,aura-${instanceId},canary-shell`;
  assert.equal(runner.buildDockerEnvFile(instanceId, m, `aura-${instanceId}`, ctx, null).find((l) => l.startsWith('NO_PROXY=')), plain);
  assert.equal(runner.buildDockerEnvFile(instanceId, m, `aura-${instanceId}`, ctx, { name: 'aura-term-default', subnet: '172.30.0.0/16' }).find((l) => l.startsWith('NO_PROXY=')), plain);
});

test('C13 P4: a session in a Terminal (jump/exec) gets a NO_PROXY covering the OS_API_BASE it inherits and the container name', async () => {
  const runner = new ContainerRunner(opts);
  runner.ownedBy = { systemId: () => '11111111-2222-4333-8444-555555555555', scope: () => '6cd3d3e7' };
  const id = 'com.aura.terminal-1';
  runner.containers.set(id, { containerId: 'c1', appId: 'com.aura.terminal', port: 4001, logTail: null, pid: 0, exitCb: null, expectingKill: false });
  runner.ownsInstanceContainer = () => true;
  const host = 'aura-6cd3d3e7-shell.aura-6cd3d3e7-term-default';
  const opened = [];
  runner.sessionBroker = () => ({
    engine: { containerInspect: async () => ({ Id: 'c1', State: { Running: true, Pid: 7 }, Config: { Env: [`OS_API_BASE=http://${host}:3000`, 'NO_PROXY=stale'], Labels: {} } }) },
    broker: { openSession: async (spec) => { opened.push(spec); return { ok: true }; } },
  });
  await runner.openSession(id, { argv: ['sh'], env: { HTTPS_PROXY: `http://${INFRA}:3128`, NO_PROXY: 'localhost,canary-shell', no_proxy: 'localhost' } }, () => {});
  assert.equal(opened[0].env.OS_API_BASE, `http://${host}:3000`);
  assert.equal(opened[0].env.NO_PROXY, `localhost,canary-shell,aura-${id},${host}`);
  assert.equal(opened[0].env.no_proxy, `localhost,aura-${id},${host}`);
  // No infra (no NO_PROXY in the session's env): nothing is added.
  await runner.openSession(id, { argv: ['sh'], env: {} }, () => {});
  assert.ok(!('NO_PROXY' in opened[1].env) && !('no_proxy' in opened[1].env));
  // An OS_API_BASE whose host is not a plain DNS name (e.g. `*`) never widens NO_PROXY.
  for (const bad of ['http://*:1', 'http://a,*:1']) {
    runner.sessionBroker = () => ({
      engine: { containerInspect: async () => ({ Id: 'c1', State: { Running: true, Pid: 7 }, Config: { Env: [`OS_API_BASE=${bad}`], Labels: {} } }) },
      broker: { openSession: async (spec) => { opened.push(spec); return { ok: true }; } },
    });
    await runner.openSession(id, { argv: ['sh'], env: { NO_PROXY: 'localhost' } }, () => {});
    assert.equal(opened.at(-1).env.NO_PROXY, `localhost,aura-${id}`, bad);
  }
});
