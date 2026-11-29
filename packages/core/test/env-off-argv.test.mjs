// L5 (Sentinel snapshot, security fix): no secret on the docker command line.
// A Context value or the instance token never travels as `-e K=V`, where the
// host's process table and any log of the argv would show it: the container
// runner hands it over in an env file (app-manager/envFile.ts, 0600 in a
// private 0700 dir, gone when the docker call returns, failed or not). The OS
// sidecar path (create, seed, exec) is covered in sidecar-manager.test.mjs.
// `docker inspect` still shows the values in Config.Env (docker's model).
//
//   node tools/run-tests.mjs --only=core
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ContainerRunner } from '../dist/app-manager/ContainerRunner.js';
import { EnvFileError, envFileLines, withEnvFile, withEnvFileSync } from '../dist/app-manager/envFile.js';

// Canaries built at runtime (the secret scanner reads literals; these are test values, not credentials).
const SECRET = ['canary', 'secret', '9f3a1c'].join('-');
const TOKEN = ['canary', 'token', '7b2e44'].join('-');

function assertNoCanary(argv, what) {
  for (const a of argv) for (const c of [SECRET, TOKEN]) assert.ok(!String(a).includes(c), `${what}: a canary value is on the command line: ${a}`);
}

test('app start: no Context value or token in the docker run argv; the env file carries them, the token last', () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'aura-canary-'));
  try {
    const dataDir = join(root, 'data');
    const id = 'org.canary.user';
    const appDir = join(dataDir, `scopes/users/default/apps/${id}`);
    const instDir = join(appDir, `${id}-1`);
    fs.mkdirSync(instDir, { recursive: true });
    fs.writeFileSync(join(appDir, 'server.mjs'), '');
    const runner = new ContainerRunner({ baseRootfs: root, toolchainDir: join(root, 'tc'), appsDir: join(root, 'apps'), dataDir, osApiBase: 'http://aura-shell:3000' });
    Object.assign(runner, { appDataVolume: 'aura_aura-app-data', nodeModulesVolume: 'aura_aura-node-modules' });
    const manifest = { id, entrypoint: 'server.mjs', tools: ['*'], sandbox: 'container' };
    // R1 (stream C): the kernel hands the start exactly its granted Context keys (ctx.contextEnv); H: an App Home.
    const sub = `aura/apphomes/${id}-inst/global`;
    const ctx = {
      appDir, instanceDataDir: instDir, instanceToken: { token: TOKEN, nonce: 'n' },
      contextEnv: { API_KEY: SECRET, APP_ID: `${SECRET}-clobber`, AURA_INSTANCE_TOKEN: `${SECRET}-clobber` },
      home: { kind: 'app-global', hostPath: join(dataDir, sub), volumeSubpath: sub, logicalPath: '/home/aura', uid: 0, gid: 0, mode: 0o700 },
    };
    const argv = runner.buildDockerArgs(`${id}-1`, id, 4000, manifest, `aura-${id}-1`, ctx, [], null);
    assertNoCanary(argv, id);
    assert.ok(argv.includes(`APP_ID=${id}`), 'the fixed OS vars stay -e (docker reads the env file first, so they win)');
    const lines = runner.buildDockerEnvFile(ctx);
    assert.deepEqual(lines, [`API_KEY=${SECRET}`, `APP_ID=${SECRET}-clobber`, `AURA_INSTANCE_TOKEN=${SECRET}-clobber`, `AURA_INSTANCE_TOKEN=${TOKEN}`]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a value an env file cannot carry is refused by name, never put on the command line', () => {
  assert.throws(() => envFileLines({ PEM: `${SECRET}\nline2` }), (e) => e instanceof EnvFileError && e.key === 'PEM' && !e.message.includes(SECRET));
  for (const [env, re] of [[{ K: 'a\rb' }, /line break/], [{ K: 'a\0b' }, /NUL/], [{ K: 'x'.repeat(70_000) }, /longer than/], [{ 'A B': 'v' }, /name/], [{ '#K': 'v' }, /name/]]) {
    assert.throws(() => envFileLines(env), re);
  }
  assert.deepEqual(envFileLines({ A: ' lead and trail ', B: '' }), ['A= lead and trail ', 'B=']);
});

test('the env file: 0600 in a private 0700 dir, after the subcommand, removed on success, throw and rejection', async () => {
  const seen = [];
  const look = (argv) => {
    assert.deepEqual(argv.slice(0, 2), ['run', '--env-file']);
    const file = argv[2];
    seen.push(file);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(join(file, '..')).mode & 0o777, 0o700);
    assert.equal(fs.readFileSync(file, 'utf-8'), `K=${SECRET}\nT=${TOKEN}\n`);
    assertNoCanary(argv, 'with env file');
    return argv.slice(3);
  };
  const lines = [`K=${SECRET}`, `T=${TOKEN}`];
  assert.deepEqual(withEnvFileSync(['run', 'img'], lines, look), ['img']);
  assert.throws(() => withEnvFileSync(['run', 'img'], lines, (a) => { look(a); throw new Error('docker failed'); }), /docker failed/);
  assert.deepEqual(await withEnvFile(['run', 'img'], lines, async (a) => look(a)), ['img']);
  await assert.rejects(withEnvFile(['run', 'img'], lines, async (a) => { look(a); throw new Error('rejected'); }), /rejected/);
  assert.equal(seen.length, 4);
  for (const f of seen) assert.ok(!fs.existsSync(join(f, '..')), `removed: ${f}`);
  assert.deepEqual(withEnvFileSync(['run', 'img'], [], (a) => a), ['run', 'img'], 'no env: the argv as it was, no file');
});
