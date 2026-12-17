// Tests for the aura-base safety net (BaseImage). Run via:
//   pnpm --filter @aura/core build
//   node --test packages/core/test/base-image.test.mjs
//
// A fresh install whose shell comes up without the `aura-base` image must
// build it once, report progress from the legacy builder's `Step N/M` lines,
// let concurrent spawns share that one build, and after a failure refuse
// spawns until a retry succeeds. Docker is faked through `deps`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BaseImage, infraBuildFlags, parseBuildStep } from '../dist/builds/BaseImage.js';

function setup({ present = false, results = [0] } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'base-image-'));
  const dockerfile = join(dataDir, 'Dockerfile');
  writeFileSync(dockerfile, 'FROM node:22 AS aura-base\nRUN true\n');
  let exists = present;
  const calls = { builds: 0 };
  const deps = {
    exists: () => exists,
    build: async (_image, _df, onLine) => {
      calls.builds++;
      const code = results[Math.min(calls.builds - 1, results.length - 1)];
      onLine('Sending build context to Docker daemon  2.048kB');
      onLine('Step 1/2 : FROM node:22 AS aura-base');
      onLine('Step 2/2 : RUN true');
      if (code === 0) { onLine('Successfully tagged aura-base:latest'); exists = true; }
      else onLine('E: Unable to locate package nope');
      return code;
    },
  };
  const base = new BaseImage({ dataDir, dockerfile, image: 'aura-base-test', deps });
  const states = [];
  base.onChange((s) => states.push(s));
  return { base, calls, states, dataDir };
}

test('parseBuildStep reads BuildKit plain-progress step lines', () => {
  assert.deepEqual(parseBuildStep('#6 [aura-base 2/4] RUN apt-get update'), { n: 2, of: 4, text: 'RUN apt-get update' });
  assert.deepEqual(parseBuildStep('#5 [3/7] RUN true'), { n: 3, of: 7, text: 'RUN true' });
  assert.equal(parseBuildStep('#6 0.184 Get:1 http://deb.debian.org'), null);
  assert.equal(parseBuildStep('#6 DONE 0.4s'), null);
});

test('parseBuildStep reads legacy-builder step lines', () => {
  assert.deepEqual(parseBuildStep('Step 3/7 : RUN apt-get update'), { n: 3, of: 7, text: 'RUN apt-get update' });
  assert.equal(parseBuildStep(' ---> Running in be80da6dd657'), null);
  assert.equal(parseBuildStep('Step 9/7 : RUN nope'), null);
});

test('present image: ready at once, no build', async () => {
  const { base, calls } = setup({ present: true });
  await base.whenReady();
  assert.equal(calls.builds, 0);
  assert.equal(base.current.phase, 'ready');
});

test('missing image: one build shared by concurrent callers, with progress', async () => {
  const { base, calls, states, dataDir } = setup();
  await Promise.all([base.ensure(), base.whenReady(), base.whenReady()]);
  assert.equal(calls.builds, 1);
  assert.equal(base.current.phase, 'ready');
  assert.equal(base.current.built, true);
  const steps = states.filter((s) => s.phase === 'building' && s.step).map((s) => [s.progress, s.step]);
  assert.deepEqual(steps, [[0, 'Step 1 of 2: FROM node:22 AS aura-base'], [0.5, 'Step 2 of 2: RUN true']]);
  assert.match(base.readLog(), /Successfully tagged/);
  assert.equal(JSON.parse(readFileSync(join(dataDir, 'aura', 'first-boot', 'base-image.json'), 'utf-8')).phase, 'ready');
});

test('failed build: spawns are refused until a retry succeeds', async () => {
  const { base, calls } = setup({ results: [1, 0] });
  await assert.rejects(base.ensure(), /exited with 1: E: Unable to locate package nope/);
  assert.equal(base.current.phase, 'failed');
  // whenReady does not rebuild on its own after a failure.
  await assert.rejects(base.whenReady(), /missing and building it failed/);
  assert.equal(calls.builds, 1);
  // Retry (the notification button / POST /api/admin/first-boot).
  await base.ensure();
  assert.equal(calls.builds, 2);
  await base.whenReady();
  assert.equal(base.current.phase, 'ready');
});

// ── Phase 6 G: the image's Node against engines.node (the Astro 7 lesson) ────

function nodeSetup({ versions, engines = '>=22.23.4' }) {
  const dataDir = mkdtempSync(join(tmpdir(), 'base-image-node-'));
  const dockerfile = join(dataDir, 'Dockerfile');
  writeFileSync(dockerfile, 'FROM node:22 AS aura-base\n');
  writeFileSync(join(dataDir, 'package.json'), JSON.stringify({ engines: { node: engines } }));
  const calls = { builds: 0, inspected: 0 };
  const deps = {
    exists: () => true,
    nodeVersion: () => versions[Math.min(calls.inspected++, versions.length - 1)],
    build: async () => { calls.builds++; return 0; },
  };
  return { base: new BaseImage({ dataDir, dockerfile, image: 'aura-base-test', deps }), calls };
}

test('node requirement: an image that satisfies engines.node is ready, with both versions recorded', async () => {
  const { base, calls } = nodeSetup({ versions: ['22.23.5'] });
  await base.whenReady();
  assert.equal(calls.builds, 0);
  assert.equal(base.current.phase, 'ready');
  assert.deepEqual(base.current.node, { version: '22.23.5', required: '>=22.23.4' });
});

test('node requirement: a stale image is rebuilt; ready once the rebuilt one satisfies it', async () => {
  const { base, calls } = nodeSetup({ versions: ['22.12.0', '22.23.5'] });
  await base.whenReady();
  assert.equal(calls.builds, 1);
  assert.equal(base.current.phase, 'ready');
});

test('node requirement: still stale after the build fails, naming the image and both versions', async () => {
  const { base, calls } = nodeSetup({ versions: ['22.12.0'] });
  await assert.rejects(base.whenReady(), /aura-base-test has Node 22\.12\.0, but this AuraOS requires >=22\.23\.4 \(engines\.node\)/);
  assert.equal(calls.builds, 1);
  assert.equal(base.current.phase, 'failed');
  await assert.rejects(base.whenReady(), /missing and building it failed/, 'not ready by the exists shortcut either');
});

test('node requirement: an unknown version or no engines.node is not checked', async () => {
  for (const s of [nodeSetup({ versions: [null] }), nodeSetup({ versions: ['18.0.0'], engines: '' })]) {
    await s.base.whenReady();
    assert.equal(s.calls.builds, 0);
  }
});

test('satisfiesNode: npm-style ranges; one table with the release builder\'s copy when it exists (phase 6 B)', async () => {
  const { satisfiesNode } = await import('../dist/builds/nodeRequirement.js');
  const table = [
    ['v22.23.5', '>=22.23.4', true], ['22.23.3', '>=22.23.4', false], ['22.23.4', '>=22.23.4', true],
    ['24.1.0', '^22', false], ['22.0.0', '^22', true], ['23.1.0', '>=20 <23 || 24.x', false], ['24.3.1', '>=20 <23 || 24.x', true],
    ['22.5.0', '~22.5', true], ['22.6.0', '~22.5', false], ['22.23.5', '', true], ['22.23.5', '22.x', true], ['bogus', '>=1', false],
  ];
  for (const [v, r, want] of table) assert.equal(satisfiesNode(v, r), want, `${v} ${r}`);
  const builder = new URL('../../../os/release/images.mjs', import.meta.url);
  const { existsSync } = await import('node:fs');
  if (!existsSync(builder)) return;
  const other = await import(builder.href);
  for (const [v, r] of table) assert.equal(other.satisfiesNode(v, r), satisfiesNode(v, r), `builder copy differs: ${v} ${r}`);
});

// ── D94: the fallback build gets the release build's infrastructure inputs (C15 #27b gap) ──

const INPUTS = {
  digest: 'sha256:abc', env: { HTTPS_PROXY: 'http://proxy.corp.test:3128' }, caBundle: null, gitConfig: null,
  buildArgs: { DOCKER_IO_REGISTRY: 'mirror.corp.test/dockerhub' },
  secrets: { infra_proxy: '/data/aura/infra/run/r/infra_proxy', infra_npmrc: '/data/aura/infra/run/r/infra_npmrc' },
  publicContext: '/data/aura/infra/generated/x',
  network: {
    view: { v: 1, servers: [], search: [], hosts: [] }, restricted: true,
    shares: { 'release-image': { apply: { servers: [], search: [], hosts: [{ name: 'mirror.corp.test', ip: '10.0.0.5' }] }, verify: { servers: [], search: [], hosts: [] } } },
  },
};

test('infraBuildFlags: the release builder\'s flags (args, secret mounts, named context, host mappings), no env or secret values', () => {
  const f = infraBuildFlags(INPUTS);
  assert.deepEqual(f, [
    '--build-arg', 'DOCKER_IO_REGISTRY=mirror.corp.test/dockerhub',
    '--secret', 'id=infra_npmrc,src=/data/aura/infra/run/r/infra_npmrc',
    '--secret', 'id=infra_proxy,src=/data/aura/infra/run/r/infra_proxy',
    '--build-context', 'aura-infra-public=/data/aura/infra/generated/x',
    '--add-host', 'mirror.corp.test:10.0.0.5',
  ]);
  assert.ok(!f.some((x) => /proxy\.corp\.test|HTTPS_PROXY/.test(x)), 'the env is not a build arg');
  assert.deepEqual(infraBuildFlags({ ...INPUTS, buildArgs: {}, secrets: {}, publicContext: null, network: null }), []);
});

test('infraBuildFlags: a refused release-image share, or name resolution without one, throws (fail closed)', () => {
  const refused = { ...INPUTS, network: { ...INPUTS.network, shares: { 'release-image': { ...INPUTS.network.shares['release-image'], refused: { code: 'infra-hosts-x', message: 'no', fix: 'fix it' } } } } };
  assert.throws(() => infraBuildFlags(refused), /infra-hosts-x/);
  assert.throws(() => infraBuildFlags({ ...INPUTS, network: { ...INPUTS.network, shares: {} } }), /release-image share/);
});

const REAL_IMAGES = new URL('../../../os/release/images.mjs', import.meta.url).href;
const DF = 'ARG DOCKER_IO_REGISTRY=docker.io\nFROM scratch AS aura-infra-public\nFROM ${DOCKER_IO_REGISTRY}/library/node:22 AS aura-base\nRUN --mount=type=bind,from=aura-infra-public,target=/etc/aura/infra true\n';

// A Dockerfile checkout as /workspace has it: the stage parser is the release builder's own (os/release/images.mjs).
function infraSetup(prepare, { resolv = 'nameserver 10.0.0.53\n', pullOk = true, build } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'base-image-infra-'));
  const dockerfile = join(dataDir, 'Dockerfile');
  writeFileSync(dockerfile, DF);
  mkdirSync(join(dataDir, 'os', 'release'), { recursive: true });
  writeFileSync(join(dataDir, 'os', 'release', 'images.mjs'), `export * from ${JSON.stringify(REAL_IMAGES)};\n`);
  let exists = false;
  const seen = { builds: 0, extra: null, dirAtBuild: null, runIds: [], pulls: [], probes: [], checks: [] };
  const deps = {
    exists: () => exists,
    pull: async (ref) => { seen.pulls.push(ref); return { ok: pullOk, out: pullOk ? '' : 'denied: auth required' }; },
    resolvConf: async (ref) => { seen.probes.push(ref); return resolv === null ? { ok: false, out: 'no bridge' } : { ok: true, out: resolv }; },
    build: build ?? (async (_i, _d, onLine, extra) => { seen.builds++; seen.extra = extra; seen.dirAtBuild = seen.dir ? existsSync(seen.dir) : null; onLine('#5 [aura-base 1/1] RUN true'); exists = true; return 0; }),
  };
  const checkResolver = (share, o) => { seen.checks.push(o); return /10\.0\.0\.53/.test(o.resolvConf) ? [] : [{ code: 'infra-dns-public-fallback', message: 'falls back to public DNS', fix: 'configure network.dns' }]; };
  const infra = prepare && (async (runId) => { seen.runIds.push(runId); const r = prepare(dataDir, seen); return r && { checkResolver, ...r }; });
  return { base: new BaseImage({ dataDir, dockerfile, image: 'aura-base-test', deps, ...(infra ? { infra } : {}) }), seen, dataDir };
}

const withDir = (name, inputs = INPUTS) => (d, seen) => {
  seen.dir = join(d, 'run', name);
  mkdirSync(seen.dir, { recursive: true });
  writeFileSync(join(seen.dir, 'infra_proxy'), 'S3CR3T-proxy-value-7f');
  return { dir: seen.dir, inputs };
};

test('fallback build with an infrastructure config: bases pulled by the daemon, resolver checked, flags reach docker, secret dir gone', async () => {
  const { base, seen, dataDir } = infraSetup(withDir('r1'));
  await base.ensure();
  assert.equal(base.current.phase, 'ready');
  assert.deepEqual(seen.pulls, ['mirror.corp.test/dockerhub/library/node:22'], 'the stage base with the mirror build arg, by the builder\'s parser');
  assert.deepEqual(seen.probes, ['mirror.corp.test/dockerhub/library/node:22']);
  assert.deepEqual(seen.checks, [{ consumer: 'release-image', resolvConf: 'nameserver 10.0.0.53\n', restricted: true, configuredServers: [] }]);
  assert.deepEqual(seen.extra, infraBuildFlags(INPUTS));
  assert.equal(seen.dirAtBuild, true, 'the secret files exist while docker builds');
  assert.equal(existsSync(seen.dir), false, 'and are removed when the build ends');
  assert.match(seen.runIds[0], /^[A-Za-z0-9._-]{1,80}$/, 'a run id releaseBuildInfra accepts');
  const log = readFileSync(join(dataDir, 'aura', 'first-boot', 'base-image.log'), 'utf8');
  assert.match(log, /D94 infrastructure inputs sha256:abc: 2 secret\(s\)/);
  assert.match(log, /D94-DNS-1 the daemon's resolver carries/);
  assert.ok(!log.includes('S3CR3T'), 'no secret value in the log');
  assert.ok(!JSON.stringify(base.current).includes('S3CR3T'), 'nor in the state');
});

test('fallback build: no resolver check when the share names nothing and the profile is not restricted', async () => {
  const open = { ...INPUTS, network: { ...INPUTS.network, restricted: false } };
  const { base, seen } = infraSetup(withDir('r3', open));
  await base.ensure();
  assert.equal(seen.probes.length, 0);
  assert.equal(seen.pulls.length, 1, 'the daemon still pulls the bases first');
  assert.equal(base.current.phase, 'ready');
});

test('fallback build: D94-DNS-1 refusals and a failed daemon pull fail it without building, dir removed', async () => {
  for (const [opts, re] of [
    [{ resolv: 'nameserver 8.8.8.8\n' }, /falls back to public DNS \(infra-dns-public-fallback\).*\(configure network\.dns\)/],
    [{ resolv: null }, /resolver could not be read.*infra-dns-unverifiable/],
    [{ pullOk: false }, /could not pull the base image mirror\.corp\.test\/dockerhub\/library\/node:22: denied.*\(image-pull\)/],
  ]) {
    const { base, seen } = infraSetup(withDir('r4'), opts);
    await assert.rejects(base.ensure(), re);
    assert.equal(seen.builds, 0);
    assert.equal(base.current.phase, 'failed');
    assert.match(base.current.error, re);
    assert.equal(existsSync(seen.dir), false);
  }
});

test('fallback build without a config (null inputs) or without a preparer: no extra flags, no pull, no probe', async () => {
  const a = infraSetup(() => null);
  await a.base.ensure();
  assert.deepEqual(a.seen.extra, []);
  assert.equal(a.seen.pulls.length + a.seen.probes.length, 0);
  const b = infraSetup(null);
  await b.base.ensure();
  assert.deepEqual(b.seen.extra, []);
});

test('fallback build: inputs that cannot be prepared fail it without building (never a build without them), the fix named', async () => {
  const { base, seen } = infraSetup(() => { throw Object.assign(new Error('the security policy can\'t be read'), { code: 'infra-policy-unavailable', fix: 'check the kernel and Valkey' }); });
  await assert.rejects(base.ensure(), /infrastructure inputs could not be prepared: the security policy can't be read \(check the kernel and Valkey\)/);
  assert.equal(seen.builds, 0);
  assert.equal(base.current.phase, 'failed');
  const r = infraSetup(withDir('r2', { ...INPUTS, network: { ...INPUTS.network, shares: {} } }));
  await assert.rejects(r.base.ensure(), /release-image share/);
  assert.equal(r.seen.builds, 0);
  assert.equal(existsSync(r.seen.dir), false, 'a refused build removes its secret dir too');
});

test('fallback build: a build that rejects fails cleanly (state failed, dir removed, retry possible)', async () => {
  const { base, seen } = infraSetup(withDir('r5'), { build: async () => { throw new Error('spawn EACCES'); } });
  await assert.rejects(base.ensure(), /the build could not run: spawn EACCES/);
  assert.equal(base.current.phase, 'failed');
  assert.equal(existsSync(seen.dir), false);
});
