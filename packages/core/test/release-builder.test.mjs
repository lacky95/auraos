// @security-test inv.payload-code-isolated
// Phase 6 stream B: the release builder (os/release/*.mjs), driven with a fake
// `docker` and real git: verification before anything runs, the staged-tree
// check, the activation lock, a failed build leaving the current release, the
// release record and its provenance, GC (current + previous), the D94 legacy
// builder refusal, the image fingerprint and the engines.node check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { hostname } from 'node:os';
import { ROOT, commitAll, git, release, throwawayKey, tmp, trustOf, write } from './release-fixtures.mjs';
import { auraSource, fakeDocker } from './release-builder-fixtures.mjs';
import { lineSource, putManifest } from './release-lines-fixtures.mjs';
import * as ACT from '../../../os/release/activate.mjs';

const B = await import(join(ROOT, 'os/release/builder.mjs'));
const LOCK = await import(join(ROOT, 'os/release/lock.mjs'));
const IMG = await import(join(ROOT, 'os/release/images.mjs'));
const LAYOUT = await import(join(ROOT, 'os/release/layout.mjs'));
const SERIES = await import(join(ROOT, 'os/release/series-slot.mjs'));

/** Runs build() with the fake docker on PATH (env applied for the call). */
async function withEnv(env, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v; }
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

function setup(opts = {}) {
  const key = throwawayKey();
  const src = auraSource(key, opts);
  const data = tmp('aura-data-');
  const fake = fakeDocker(data);
  const base = { dataRoot: data, dataVolume: 'test_aura-app-data', fetchFrom: src.dir, trust: trustOf(key), log: () => {} };
  const go = (o = {}, env = {}) => withEnv({ ...fake.env, ...env }, () => B.build({ ...base, ...o }));
  return { key, src, data, fake, base, go, L: LAYOUT.layout(data) };
}

const err = async (p) => { try { await p; } catch (e) { return e; } assert.fail('expected a refusal'); };
const stagingDirs = (L) => (existsSync(L.releases) ? readdirSync(L.releases).filter((n) => n.startsWith('.staging-')) : []);

test('a signed security update keeps its advisories in the record: the D71 rollback confirmation names them (run 20261217-220832-vm4)', async () => {
  const s = setup({ release: { securityUpdate: true, severity: 'high', advisories: ['AURA-E2E-1'] } });
  const r = await s.go({ firstInstall: true });
  assert.equal(r.ok, true);
  const rec = JSON.parse(readFileSync(join(s.L.release(r.id), 'release.json'), 'utf8'));
  assert.deepEqual({ securityUpdate: rec.meta.securityUpdate, severity: rec.meta.severity, advisories: rec.meta.advisories },
    { securityUpdate: true, severity: 'high', advisories: ['AURA-E2E-1'] });
  // The rule reads them: a rollback to an older release is confirmed by the advisory id, not by a made-up name.
  const older = { version: '0.0.9', channel: 'signed', provenance: 'upstream-signed', meta: { signed: true, metaDigest: 'sha256:y', securityUpdate: false } };
  const id0 = '0.0.9-aaaaaaaaaaaa-11111111';
  mkdirSync(s.L.release(id0), { recursive: true });
  writeFileSync(join(s.L.release(id0), 'release.json'), JSON.stringify({ id: id0, ...older }));
  writeFileSync(join(s.L.release(id0), '.complete'), '');
  const sec = (c) => ACT.rollbackSecurity(s.data, { from: r.id, to: id0, confirmInsecure: c });
  assert.deepEqual(sec(undefined).advisories, ['AURA-E2E-1']);
  assert.match(sec(undefined).reason, /AURA-E2E-1/);
  assert.equal(sec(undefined).allowed, false);
  assert.equal(sec('AURA-E2E-1').allowed, true);
});

test('a signed release without advisories records none (no empty list)', async () => {
  const s = setup();
  const r = await s.go({ firstInstall: true });
  const rec = JSON.parse(readFileSync(join(s.L.release(r.id), 'release.json'), 'utf8'));
  assert.equal('advisories' in rec.meta, false);
});

test('a signed release builds into a read-only, complete release with its record and the first pointer', async () => {
  const s = setup();
  const r = await s.go({ firstInstall: true });
  assert.equal(r.ok, true);
  const dir = s.L.release(r.id);
  assert.ok(existsSync(join(dir, '.complete')));
  assert.equal(statSync(dir).mode & 0o222, 0, 'top dir read-only');
  assert.equal(statSync(join(dir, 'package.json')).mode & 0o222, 0, 'files read-only');
  assert.equal(existsSync(join(dir, '.git')), false, 'no .git in a release');
  const rec = JSON.parse(readFileSync(join(dir, 'release.json'), 'utf8'));
  assert.equal(rec.v, 1);
  assert.equal(rec.commit, s.src.commit);
  assert.equal(rec.gitTree, git(s.src.dir, 'rev-parse', `${s.src.commit}^{tree}`));
  assert.equal(rec.provenance, 'upstream-signed');
  assert.deepEqual({ signed: rec.meta.signed, keyId: rec.meta.keyId }, { signed: true, keyId: s.key.keyId });
  assert.equal(rec.series.digest, SERIES.EMPTY_SERIES_DIGEST);
  assert.deepEqual(rec.series.order, []);
  assert.equal(rec.composition, 'desktop');
  assert.match(rec.images.shell, /^aura-shell:[0-9a-f]{16}$/);
  assert.match(rec.images.base, /^aura-base:[0-9a-f]{16}$/);
  assert.equal(rec.images.target, 'development', 'pre-L: no release target in the Dockerfile yet');
  assert.deepEqual(rec.node, { required: '>=22.23.4', base: 'v22.23.5', shell: 'v22.23.5' });
  assert.deepEqual(rec.components.source.filter((c) => c.kind !== 'root').map((c) => c.path),
    ['packages/core', 'packages/shell', 'apps/com.example.app', 'apps/com.example.raw', 'os']);
  assert.ok(rec.components.built.some((c) => c.name === 'com.example.app'));
  assert.deepEqual(rec.components.skipped, [{ name: 'com.example.raw', reason: 'own-entrypoint' }]);
  assert.equal(rec.auraContract, 1);
  assert.equal(rec.ari, 1);
  assert.match(rec.treeDigest, /^sha256:[0-9a-f]{64}$/);
  // treeDigest is recomputable from the finalized tree (diagnose/release).
  const V = await import(join(ROOT, 'os/release-verify.mjs'));
  assert.equal(rec.treeDigest, `sha256:${V.gitTreeOfDir(dir, { algo: 'sha256', skip: ['release.json', '.complete'] })}`);
  assert.deepEqual(B.readPointer(s.data), { v: 1, current: r.id, previous: null, switchedAt: B.readPointer(s.data).switchedAt, jobId: r.job });
  // The job checklist, the lock released, nothing left behind.
  const job = JSON.parse(readFileSync(s.L.job(r.job), 'utf8'));
  assert.equal(job.phase, 'done');
  assert.ok(job.steps.every((x) => x.status === 'done'), JSON.stringify(job.steps));
  assert.equal(existsSync(s.L.lock), false);
  assert.deepEqual(stagingDirs(s.L), []);
  assert.equal(existsSync(s.L.jobFiles(r.job)), false);
  assert.ok(existsSync(join(s.L.mirror, 'HEAD')), 'the mirror is under the data root');
});

test('the throwaway build containers get no socket, no home, no /data beyond staging + store; build and check run offline', async () => {
  const s = setup();
  await s.go({}, { FAKE_OFFLINE_RC: '1' });
  const runs = s.fake.calls().split('\n').filter((l) => l.includes('os/release/build.sh'));
  assert.equal(runs.length, 4, runs.join('\n'));   // deps --offline, deps, build, check
  for (const l of runs) {
    assert.doesNotMatch(l, /docker\.sock|\/home|aura-net|--privileged|-v \//);
    assert.match(l, /--cap-drop ALL --security-opt no-new-privileges/);
    assert.match(l, /target=\/workspace,volume-subpath=releases\/\.staging-/);
    assert.match(l, /target=\/pnpm-store,volume-subpath=aura\/pnpm-store/);
    assert.equal((l.match(/--mount/g) ?? []).length, 2, 'only staging and the store');
    // D106: the release limits profile through limits.mjs (= core limitArgs), no swap beyond memory
    assert.match(l, new RegExp(`--cpus=2 --memory=${6 * 1024 ** 3} --memory-swap=${6 * 1024 ** 3} --pids-limit=2048 `));
  }
  assert.match(runs[0], /--network none .* deps --offline$/);
  assert.match(runs[1], /--network bridge .* deps$/);
  assert.match(runs[2], /--network none .* build$/);
  assert.match(runs[3], /--network none .* check$/);
  assert.match(s.fake.calls(), /docker buildx build --load --target aura-base -t aura-base:[0-9a-f]{16}/);
});

test('a fresh host: the registry bases the daemon lacks are pulled by the daemon before the first image build (the builder has no network)', async () => {
  const s = setup();
  const r = await s.go({ firstInstall: true });
  assert.equal(r.ok, true);
  const calls = s.fake.calls().split('\n');
  const firstBuild = calls.findIndex((l) => /^docker buildx build /.test(l));
  const pulls = calls.map((l, i) => [l, i]).filter(([l]) => /^docker pull /.test(l));
  assert.deepEqual(pulls.map(([l]) => l), ['docker pull -q node:22.23.5-bookworm', 'docker pull -q node:22.23.5-bookworm-slim']);
  assert.ok(pulls.every(([, i]) => i < firstBuild), 'every pull before the first build');
});

test('a base the daemon already has is never pulled', async () => {
  const s = setup();
  writeFileSync(join(s.fake.state, 'images'), 'node:22.23.5-bookworm\nnode:22.23.5-bookworm-slim\n');
  assert.equal((await s.go({ firstInstall: true })).ok, true);
  assert.doesNotMatch(s.fake.calls(), /^docker pull /m);
  assert.match(s.fake.calls(), /^docker buildx build /m);
});

test('a base the daemon cannot pull fails the images step with image-pull, before any build', async () => {
  const s = setup();
  const e = await err(s.go({ firstInstall: true }, { FAKE_FAIL_PULL: '1' }));
  assert.equal(e.code, 'image-pull');
  assert.equal(e.step, 'images');
  assert.match(e.message, /could not pull the base image node:22\.23\.5-bookworm: pull access denied/);
  assert.doesNotMatch(s.fake.calls(), /docker (buildx )?build /, 'nothing built');
});

test('registryBases: the targets\' registry FROM images with the global ARGs substituted (build args win); stages, scratch and unresolved refs are left out', () => {
  const text = [
    'ARG REG=docker.io', 'ARG UNSET', 'FROM scratch AS pub', 'FROM ${REG}/valkey/valkey:8@sha256:' + 'a'.repeat(64) + ' AS valkey',
    'FROM $REG/library/node:22 AS aura-base', 'ARG LATE=x', 'FROM ${REG}/library/debian:slim AS rootfs', 'FROM ${UNSET}/x:1 AS odd',
    'FROM ${REG}/library/node:22-slim AS base', 'COPY --from=valkey /v /v', 'COPY --from=rootfs /r /r', 'COPY --from=pub /p /p',
    'FROM base AS release', 'FROM other:1 AS unused',
  ].join('\n');
  assert.deepEqual(IMG.registryBases(text, ['aura-base', 'release']), [
    'docker.io/library/debian:slim', 'docker.io/library/node:22', 'docker.io/library/node:22-slim', `docker.io/valkey/valkey:8@sha256:${'a'.repeat(64)}`,
  ]);
  assert.deepEqual(IMG.registryBases(text, ['aura-base'], { REG: 'mirror.corp/hub' }), ['mirror.corp/hub/library/node:22']);
  assert.deepEqual(IMG.registryBases(text, ['odd']), [], 'an unresolved variable names nothing');
  assert.deepEqual(IMG.registryBases(text, ['odd'], {}, { unresolved: true }), ['${UNSET}/x:1'], 'kept for a caller that must account for every base');
  // A stage name counts only after its stage; a RUN mount reads an image or a stage like COPY --from does.
  const mounts = 'FROM debian AS debian\nFROM debian AS t\nRUN --mount=type=bind,from=tools:1,target=/t --mount=type=cache,from=debian,target=/c true';
  assert.deepEqual(IMG.registryBases(mounts, ['t']), ['debian', 'tools:1']);
  // COPY --from names any stage, later ones too; a comment inside a continuation and the case of a mount key hide nothing.
  assert.deepEqual(IMG.registryBases('FROM a:1 AS t\nCOPY --from=later /x /x\nFROM b:1 AS later', ['t']), ['a:1', 'b:1']);
  assert.deepEqual(IMG.registryBases('FROM a:1 AS t\nCOPY \\\n# note\n\n--from=c:1 /x /x\nRUN --mount=FROM=d:1,target=/t true', ['t']), ['a:1', 'c:1', 'd:1']);
  // Continued lines join with nothing, as in BuildKit: a ref split over two lines is still one ref; two backslashes continue nothing.
  assert.deepEqual(IMG.registryBases('FROM a:1 AS t\nRUN --mount=type=bind,\\\nfrom=c:1,target=/x true\nCOPY --from=\\\nd:1 /x /x', ['t']), ['a:1', 'c:1', 'd:1']);
  assert.deepEqual(IMG.registryBases('FROM a:1 AS t\nRUN echo \\\\\nCOPY --from=c:1 /x /x', ['t']), ['a:1', 'c:1']);
});

test('unaccountable: what hides an image from the parser is named; the real Dockerfile has none of it', () => {
  assert.equal(IMG.unaccountable(readFileSync(join(ROOT, 'Dockerfile'), 'utf8')), null);
  const digest = `sha256:${'a'.repeat(64)}`;
  assert.equal(IMG.unaccountable(`# syntax=docker/dockerfile:1@${digest}\nFROM a:1`), null);
  for (const [text, what] of [
    ['# syntax=docker/dockerfile:1\nFROM a:1', /syntax/], ['#escape=`\nFROM a:1', /escape/], ['FROM a:1\nRUN python3 <<EOF\nfrom x import y\nEOF', /here-document/],
    ['FROM a:1\nONBUILD COPY --from=b:1 /x /x', /ONBUILD/], ['FROM a:1\nRUN --mount=type=bind,"from=b:1",target=/t true', /quoted/],
    [`# syntax=docker/dockerfile:1 x@${digest}\nFROM a:1`, /syntax/], ['FROM a:1\nCOPY --fr\\om=b:1 /x /x', /escaped/],
  ]) assert.match(IMG.unaccountable(text) ?? 'none', what, text);
});

test('the staged tree must equal the verified tree: an archive that differs is refused before any build', async () => {
  // export-ignore makes git archive leave a signed file out: the staged tree is not the signed tree.
  const s = setup({ extra: (d) => { write(d, '.gitattributes', 'secret.txt export-ignore\n'); write(d, 'secret.txt', 'x\n'); } });
  const e = await err(s.go());
  assert.equal(e.code, 'tree-mismatch');
  assert.equal(e.exit, 3);
  assert.match(e.message, /is not the verified tree/);
  assert.doesNotMatch(s.fake.calls(), /docker (run|build|buildx build)/, 'nothing built or run');
  assert.deepEqual(stagingDirs(s.L), [], 'staging removed');
  assert.equal(existsSync(s.L.lock), false);
});

test('a tampered or untrusted release is refused at verify, before anything is extracted', async () => {
  const s = setup();
  const e = await err(s.go({ trust: trustOf(throwawayKey()) }));
  assert.equal(e.code, 'verify-untrusted-key');
  assert.equal(e.step, 'verify');
  assert.equal(s.fake.calls(), '');
  assert.deepEqual(stagingDirs(s.L), []);
  const moved = await err(s.go({ expectCommit: '0'.repeat(40) }));
  assert.equal(moved.code, 'verify-moved');
});

test('lock contention: a second job is refused while the holder lives; a dead or silent holder is taken over (core release/lock.ts format)', async () => {
  const s = setup();
  const held = LOCK.acquireLock(s.L.lock, { jobId: '2026-01-01T00-00-00-000Z', autoHeartbeat: false });
  const h = JSON.parse(readFileSync(s.L.lock, 'utf8'));
  const self = LOCK.selfIdentity();
  assert.deepEqual(Object.keys(h).sort(), ['at', 'by', 'heartbeatAt', 'host', 'jobId', 'pid', 'start', ...(self.bootId ? ['bootId'] : []), ...(self.container ? ['container'] : [])].sort(),
    'lock.ts holder + heartbeatAt (+ its boot and container, D121)');
  assert.equal(s.L.lock, join(s.data, 'aura/release/lock'), "lock.ts activationLockPath(dataDir, 'system')");
  const e = await err(s.go());
  assert.equal(e.code, 'activation-busy');
  assert.match(e.message, /holds the activation lock: 2026-01-01T00-00-00-000Z/);
  assert.equal(s.fake.calls(), '', 'nothing ran');
  assert.equal(existsSync(s.L.mirror), false, 'not even fetched');
  assert.equal(held.owned(), true, 'the holder keeps it');
  held.release();
  const old = Date.now() - LOCK.STALE_MS - 1000;
  // A holder on this host whose process is gone (lock.ts staleHere).
  writeFileSync(s.L.lock, JSON.stringify({ jobId: '2026-01-02T00-00-00-000Z', pid: 2 ** 22 + 7, host: hostname(), start: null, at: Date.now(), by: 'x' }));
  const r = await s.go();
  const job = JSON.parse(readFileSync(s.L.job(r.job), 'utf8'));
  assert.match(job.steps.find((x) => x.key === 'lock').detail, /took over a stale lock of 2026-01-02T00-00-00-000Z/);
  // Another host (the updater container): busy while its heartbeat is fresh, stale after STALE_MS.
  writeFileSync(s.L.lock, JSON.stringify({ jobId: '2026-01-03T00-00-00-000Z', pid: 1, host: 'updater', start: null, at: old, heartbeatAt: Date.now() }));
  assert.equal((await err(s.go({ composition: 'server' }))).code, 'activation-busy');
  writeFileSync(s.L.lock, JSON.stringify({ jobId: '2026-01-03T00-00-00-000Z', pid: 1, host: 'updater', start: null, at: old, heartbeatAt: old }));
  assert.equal((await s.go({ composition: 'server' })).ok, true);
  assert.ok(LOCK.heartbeatStale({ at: old }) && !LOCK.heartbeatStale({ at: old, heartbeatAt: Date.now() }));
  // Same-process double acquire is refused too.
  const h2 = LOCK.acquireLock(s.L.lock, { jobId: '2026-01-04T00-00-00-000Z', autoHeartbeat: false });
  assert.throws(() => LOCK.acquireLock(s.L.lock, { jobId: '2026-01-05T00-00-00-000Z' }), (x) => x.code === 'activation-busy');
  h2.release();
});

test('D121 lock identity: a holder of an earlier boot is stale at once; another container\'s holder only when the caller proved it gone', () => {
  const s = setup();
  mkdirSync(dirname(s.L.lock), { recursive: true });
  const self = LOCK.selfIdentity();
  const fresh = { pid: 1, host: 'ctl-old', start: null, at: Date.now(), heartbeatAt: Date.now(), container: 'c'.repeat(64) };
  if (self.bootId) {
    writeFileSync(s.L.lock, JSON.stringify({ ...fresh, jobId: 'j-boot', bootId: '00000000-0000-0000-0000-000000000000' }));
    const h = LOCK.acquireLock(s.L.lock, { jobId: 'j-new1', autoHeartbeat: false });
    assert.equal(h.brokeStale.jobId, 'j-boot', 'an earlier boot: taken over'); h.release();
  }
  const other = { ...fresh, jobId: 'j-other', ...(self.bootId ? { bootId: self.bootId } : {}) };
  writeFileSync(s.L.lock, JSON.stringify(other));
  assert.throws(() => LOCK.acquireLock(s.L.lock, { jobId: 'j-new2', autoHeartbeat: false }), (x) => x.code === 'activation-busy', 'a live heartbeat in another container: busy');
  assert.throws(() => LOCK.acquireLock(s.L.lock, { jobId: 'j-new3', autoHeartbeat: false, holderGone: () => false }), (x) => x.code === 'activation-busy', 'not proved gone: busy');
  const h = LOCK.acquireLock(s.L.lock, { jobId: 'j-new4', autoHeartbeat: false, holderGone: (x) => x.jobId === 'j-other' });
  assert.equal(h.brokeStale.jobId, 'j-other', 'proved gone: taken over at once'); h.release();
});

test('durable: renames never replace; an exchange needs the rename-exchange helper (no two-rename fallback)', async () => {
  const D = await import(join(ROOT, 'os/release/durable.mjs'));
  const d = tmp('aura-durable-');
  mkdirSync(join(d, 'a')); mkdirSync(join(d, 'b'));
  const saved = process.env.AURA_RENAME_EXCHANGE;
  process.env.AURA_RENAME_EXCHANGE = join(d, 'no-helper');
  try {
    assert.throws(() => D.renameDurable(join(d, 'a'), join(d, 'b')), (e) => e.code === 'EEXIST');
    D.renameDurable(join(d, 'a'), join(d, 'c'));
    assert.ok(existsSync(join(d, 'c')) && !existsSync(join(d, 'a')));
    assert.throws(() => D.exchangeDurable(join(d, 'b'), join(d, 'c')), (e) => e.code === 'unsupported');
  } finally { if (saved === undefined) delete process.env.AURA_RENAME_EXCHANGE; else process.env.AURA_RENAME_EXCHANGE = saved; }
  assert.equal(readFileSync(join(ROOT, 'os/rename-exchange/rename-exchange.c'), 'utf8').includes('RENAME_EXCHANGE'), true, "Phase 7a's helper, the one implementation");
});

test('a failed build leaves the current release, the pointer and every other release untouched', async () => {
  const s = setup();
  const a = await s.go({ firstInstall: true });
  const ptr = readFileSync(s.L.pointer, 'utf8');
  write(s.src.dir, 'packages/core/src/x.ts', 'broken\n');
  commitAll(s.src.dir, 'v2');
  release(s.src.dir, '0.2.0', s.key);
  for (const [env, code] of [[{ FAKE_FAIL_BUILD: '1' }, 'build'], [{ FAKE_OFFLINE_RC: '1', FAKE_FAIL_DEPS: '1' }, 'deps'], [{ FAKE_FAIL_CHECK: '1' }, 'check'], [{ FAKE_FAIL_IMAGE: '1' }, 'image-build']]) {
    if (env.FAKE_FAIL_IMAGE) rmSync(join(s.fake.state, 'images'));   // force an image build
    const e = await err(s.go({}, env));
    assert.equal(e.code, code, e.message);
    assert.equal(readFileSync(s.L.pointer, 'utf8'), ptr, 'pointer unchanged');
    assert.ok(existsSync(join(s.L.release(a.id), '.complete')), 'current release intact');
    assert.deepEqual(readdirSync(s.L.releases), [a.id], 'no new release, no staging left');
    assert.equal(existsSync(s.L.lock), false, 'lock released');
    const jobs = readdirSync(s.L.jobs).filter((n) => n.endsWith('.json')).sort();
    const job = JSON.parse(readFileSync(join(s.L.jobs, jobs.at(-1)), 'utf8'));
    assert.equal(job.phase, 'failed');
    assert.equal(job.steps.find((x) => x.status === 'failed').key, code === 'image-build' ? 'images' : code);
    assert.equal(job.steps.find((x) => x.key === 'complete').status, 'done', 'the job acknowledged its end');
  }
  assert.match(s.fake.calls(), /ERR_PNPM|docker/);
});

test('base check: images whose Node is older than engines.node are refused before any build container', async () => {
  const s = setup();
  const e = await err(s.go({}, { FAKE_NODE: 'v22.22.3' }));
  assert.equal(e.code, 'base-check');
  assert.match(e.message, /aura-base:[0-9a-f]+ has Node v22\.22\.3, but this release requires >=22\.23\.4/);
  assert.doesNotMatch(s.fake.calls(), /os\/release\/build\.sh/);
});

test('provenance: main is upstream-unsigned and never a security update; a malformed series input is refused', async () => {
  const s = setup();
  const r = await s.go({ channel: 'main', trust: undefined });
  assert.equal(r.release.provenance, 'upstream-unsigned');
  assert.deepEqual(r.release.meta, { signed: false, metaDigest: null, securityUpdate: false });
  assert.equal(r.release.channel, 'main');
  assert.match(r.id, /^main-[0-9a-f]{12}-[0-9a-f]{8}$/);
  const signed = await s.go();
  assert.equal(signed.release.provenance, 'upstream-signed');
  assert.notEqual(signed.id, r.id);
  // A different composition is a different release of the same commit.
  const server = await s.go({ composition: 'server' });
  assert.equal(server.release.composition, 'server');
  assert.notEqual(server.id, signed.id);
  // The same inputs again: reused, not rebuilt.
  const again = await s.go({ composition: 'server' });
  assert.equal(again.reused, true);
  assert.equal(again.id, server.id);
  // Phase 7b: a series input that is not a series is refused (release-series.test.mjs covers series).
  const e1 = await err(s.go({ series: { base: null, order: [{ file: '0001.patch', sha256: 'x' }] } }));
  assert.equal(e1.code, 'usage');
});

test('GC keeps current and previous (and the new release); other releases and stale staging go', async () => {
  const s = setup();
  for (const id of ['old-1', 'cur-1', 'prev-1']) {
    mkdirSync(join(s.L.releases, id), { recursive: true });
    writeFileSync(join(s.L.releases, id, '.complete'), 'x\n');
    writeFileSync(join(s.L.releases, id, 'release.json'), JSON.stringify({ images: { shell: `aura-shell:${id}`, base: 'aura-base:shared' } }));
  }
  mkdirSync(join(s.L.releases, '.staging-2026-01-01T00-00-00-000Z'), { recursive: true });
  mkdirSync(join(s.data, 'aura/release'), { recursive: true });
  writeFileSync(s.L.pointer, JSON.stringify({ v: 1, current: 'cur-1', previous: 'prev-1' }));
  const r = await s.go();
  assert.deepEqual(readdirSync(s.L.releases).sort(), [r.id, 'cur-1', 'prev-1'].sort());
  assert.match(s.fake.calls(), /docker image rm aura-shell:old-1/);
  assert.doesNotMatch(s.fake.calls(), /image rm aura-base:shared/, 'an image a kept release uses stays');
  const st = B.status(s.data);
  assert.equal(st.pointer.current, 'cur-1');
  assert.equal(st.lock.held, false);
});

const GC = await import(join(ROOT, 'os/release/gc.mjs'));

/** A fake complete release `id` with its images. */
function fakeRelease(L, id, shell = `aura-shell:${id}`) {
  mkdirSync(join(L.releases, id), { recursive: true });
  writeFileSync(join(L.releases, id, '.complete'), 'x\n');
  writeFileSync(join(L.releases, id, 'release.json'), JSON.stringify({ images: { shell, base: 'aura-base:shared' } }));
}
function fakeSnapshot(L, name, rec) {
  mkdirSync(join(L.snapshots, name, 'kv'), { recursive: true });
  writeFileSync(join(L.snapshots, name, 'kv', 'dump.rdb'), 'x');
  if (rec) writeFileSync(join(L.snapshots, name, 'snapshot.json'), JSON.stringify({ v: 1, id: name, ...rec }));
}

test('GC keeps the snapshot of the switch previous -> current; snapshots of removed releases go; one without a record is left to U', async () => {
  const s = setup();
  for (const id of ['old-1', 'prev-1', 'cur-1']) fakeRelease(s.L, id);
  mkdirSync(dirname(s.L.pointer), { recursive: true });
  writeFileSync(s.L.pointer, JSON.stringify({ v: 1, current: 'cur-1', previous: 'prev-1' }));
  fakeSnapshot(s.L, 'old-1-1', { fromRelease: 'old-1', toRelease: 'prev-1' });
  fakeSnapshot(s.L, 'prev-1-2', { fromRelease: 'prev-1', toRelease: 'cur-1' });
  fakeSnapshot(s.L, 'cur-1-3', { fromRelease: 'cur-1', toRelease: 'gone-1' });
  fakeSnapshot(s.L, 'cur-1-4', null);
  const g = await withEnv(s.fake.env, () => GC.gc({ dataRoot: s.data, pruneStore: 'never' }));
  assert.deepEqual(g.removed, ['old-1']);
  assert.deepEqual(g.snapshots, { removed: ['cur-1-3', 'old-1-1'], kept: ['prev-1-2'], unknown: ['cur-1-4'] });
  assert.deepEqual(readdirSync(s.L.snapshots).sort(), ['cur-1-4', 'prev-1-2']);
  assert.deepEqual(g.store, { pruned: false, detail: 'skipped' });
});

test('GC: the pnpm store is pruned monthly, after the releases go, in a throwaway container of the current shell image (store only, offline)', async () => {
  const s = setup();
  fakeRelease(s.L, 'cur-1', 'aura-shell:cur');
  fakeRelease(s.L, 'old-1');
  mkdirSync(dirname(s.L.pointer), { recursive: true });
  writeFileSync(s.L.pointer, JSON.stringify({ v: 1, current: 'cur-1', previous: null }));
  mkdirSync(s.L.pnpmStore, { recursive: true });
  const stamp = join(s.L.pnpmStore, GC.STORE_PRUNE_STAMP);
  const t0 = Date.parse('2026-11-01T00:00:00Z');
  const go = (o) => withEnv(s.fake.env, () => GC.gc({ dataRoot: s.data, dataVolume: 'test_aura-app-data', dataSubpath: 'sub', activeJob: '2026-11-01T00-00-00-000Z', ...o }));
  // First GC: the clock starts, nothing is pruned.
  let g = await go({ now: t0 });
  assert.match(g.store.detail, /first GC/);
  assert.equal(JSON.parse(readFileSync(stamp, 'utf8')).at, '2026-11-01T00:00:00.000Z');
  assert.doesNotMatch(s.fake.calls(), /store prune/);
  // Not due yet.
  g = await go({ now: t0 + GC.STORE_PRUNE_INTERVAL_MS - 1 });
  assert.match(g.store.detail, /not due/);
  assert.doesNotMatch(s.fake.calls(), /store prune/);
  // Due: pruned with the current release's shell image, after the release removal.
  fakeRelease(s.L, 'old-2');
  g = await go({ now: t0 + GC.STORE_PRUNE_INTERVAL_MS });
  assert.equal(g.store.pruned, true);
  assert.deepEqual(g.removed, ['old-2']);
  const calls = s.fake.calls().split('\n');
  const prune = calls.find((l) => / store prune /.test(l));
  assert.match(prune, /^docker run --rm --name aura-release-prune-2026-11-01t00-00-00-000z --network none /);
  assert.match(prune, /--cap-drop ALL .*--security-opt no-new-privileges/);
  assert.match(prune, /--mount type=volume,source=test_aura-app-data,target=\/pnpm-store,volume-subpath=sub\/aura\/pnpm-store -e HOME=\/tmp /);
  assert.equal((prune.match(/--mount/g) ?? []).length, 1, 'the store only: no staging, no socket, no home');
  assert.match(prune, /--entrypoint pnpm aura-shell:cur store prune --store-dir \/pnpm-store$/);
  assert.ok(calls.indexOf(prune) > calls.findIndex((l) => /image rm aura-shell:old-2/.test(l)), 'after the releases (and their images) are gone');
  assert.equal(JSON.parse(readFileSync(stamp, 'utf8')).at, new Date(t0 + GC.STORE_PRUNE_INTERVAL_MS).toISOString());
  // `now` forces it; `never` skips it; a failed prune keeps the old record and does not fail the GC.
  const before = readFileSync(stamp, 'utf8');
  g = await go({ pruneStore: 'now', now: t0 + GC.STORE_PRUNE_INTERVAL_MS + 5 });
  assert.equal(g.store.pruned, true);
  assert.equal((await go({ pruneStore: 'never' })).store.detail, 'skipped');
  writeFileSync(join(s.fake.bin, 'docker'), '#!/bin/sh\necho "ERR_PNPM_STORE broken" >&2\nexit 1\n');
  const failed = readFileSync(stamp, 'utf8');
  g = await go({ pruneStore: 'now' });
  assert.equal(g.store.pruned, false);
  assert.match(g.store.detail, /pnpm store prune failed \(exit 1\): ERR_PNPM_STORE broken/);
  assert.equal(readFileSync(stamp, 'utf8'), failed);
  assert.notEqual(before, '');
  await assert.rejects(go({ pruneStore: 'weekly' }), /pruneStore must be one of auto\|now\|never/);
});

/** A container as `docker inspect` lists it: `sub` of the data volume at `target`, as the kernel mounts a release (systemTreeArgs.ts). */
const appOn = (n, name, sub, { volume = 'test_aura-app-data', labels = { 'aura.system-id': 'x' }, running = true } = {}) => ({
  Id: String(n).repeat(64), Name: `/${name}`, State: { Running: running }, Config: { Labels: labels },
  HostConfig: { Mounts: [{ Type: 'volume', Source: volume, Target: '/workspace/packages', ReadOnly: true, VolumeOptions: { Subpath: sub } }] },
  Mounts: [{ Type: 'volume', Name: volume, Source: `/var/lib/docker/volumes/${volume}/_data`, Destination: '/workspace/packages' }],
});
function gcSetup(...ids) {
  const s = setup();
  for (const id of ids) fakeRelease(s.L, id);
  mkdirSync(dirname(s.L.pointer), { recursive: true });
  writeFileSync(s.L.pointer, JSON.stringify({ v: 1, current: 'cur-1', previous: 'prev-1' }));
  const mountinfo = join(s.data, 'mountinfo');
  writeFileSync(mountinfo, '1 0 0:1 / / rw - overlay overlay rw\n');
  const log = [];
  const containers = (l) => writeFileSync(join(s.fake.state, 'containers.json'), JSON.stringify(l));
  const gc = (o = {}, env = {}) => withEnv({ ...s.fake.env, ...env }, () => GC.gc({ dataRoot: s.data, dataVolume: 'test_aura-app-data', pruneStore: 'never', mountinfo, log: (l) => log.push(l), ...o }));
  const onDisk = () => readdirSync(s.L.releases).filter((n) => !n.startsWith('.')).sort();
  return { ...s, mountinfo, log, containers, gc, onDisk };
}

test('GC keeps a release a container still mounts, with its images; it goes with the next GC after the apps restarted (run 20261228-200353-vm5)', async () => {
  const s = gcSetup('app-1', 'bind-1', 'cur-1', 'free-1', 'other-1', 'prev-1', 'side-1', 'stop-1');
  const bound = appOn(4, 'aura-legacy', 'aura/runtime/x');
  bound.HostConfig.Binds = ['/var/lib/docker/volumes/test_aura-app-data/_data/releases/bind-1/packages:/workspace/packages:ro'];
  s.containers([
    appOn(1, 'aura-term', 'releases/app-1/apps/com.aura.terminal'),
    appOn(2, 'aura-term--db', 'releases/side-1/packages', { labels: {} }), // no label at all: the mount counts
    appOn(3, 'aura-old', 'releases/stop-1/node_modules', { running: false }),
    bound,
    appOn(5, 'aura-other', 'releases/other-1/packages', { volume: 'other_aura-app-data' }), // another installation's volume
    appOn(6, 'aura-new', 'releases/cur-1/packages'),
  ]);
  const g = await s.gc();
  assert.deepEqual(g.removed, ['free-1', 'other-1']);
  assert.deepEqual(s.onDisk(), ['app-1', 'bind-1', 'cur-1', 'prev-1', 'side-1', 'stop-1']);
  assert.deepEqual(g.inUse, [{ release: 'app-1', by: ['aura-term'] }, { release: 'side-1', by: ['aura-term--db'] }, { release: 'stop-1', by: ['aura-old'] }, { release: 'bind-1', by: ['aura-legacy'] }]);
  assert.deepEqual(g.images, ['aura-shell:free-1', 'aura-shell:other-1'], 'no image of a kept release');
  assert.match(g.summary, /^removed free-1, other-1; kept app-1: still used by aura-term; it goes with the next cleanup after a restart of these apps; kept side-1/);
  assert.ok(s.log.some((l) => /kept app-1: still used by aura-term/.test(l)));
  s.containers([appOn(1, 'aura-term', 'releases/cur-1/apps/com.aura.terminal')]);
  assert.deepEqual((await s.gc()).removed, ['app-1', 'bind-1', 'side-1', 'stop-1']);
  assert.deepEqual(s.onDisk(), ['cur-1', 'prev-1']);
});

test('GC keeps a release an app got mounted while it ran (`aura mount`): the mount table has it, docker inspect does not', async () => {
  const s = gcSetup('cur-1', 'free-1', 'mnt-1', 'prev-1');
  s.containers([appOn(1, 'aura-term', 'releases/cur-1/packages')]);
  writeFileSync(s.mountinfo, [
    `2 1 8:1 /var/lib/docker/volumes/v/_data ${s.data} rw - ext4 /dev/sda1 rw`,
    `3 2 8:1 /var/lib/docker/volumes/v/_data/releases/mnt-1/apps/com.aura.settings ${s.data}/aura/mounts/com.aura.terminal/com.aura.settings ro - ext4 /dev/sda1 rw`,
    '4 1 8:1 /var/lib/docker/volumes/w/_data/releases/free-1 /elsewhere ro - ext4 /dev/sda1 rw', ''].join('\n'));
  const g = await s.gc();
  assert.deepEqual(g.removed, ['free-1']);
  assert.deepEqual(g.inUse, [{ release: 'mnt-1', by: ['the mount aura/mounts/com.aura.terminal/com.aura.settings'] }]);
});

test('GC without a complete answer from Docker removes no release and no image, and says so', async () => {
  const s = gcSetup('cur-1', 'old-1', 'prev-1');
  s.containers([appOn(1, 'aura-term', 'releases/cur-1/packages')]);
  fakeSnapshot(s.L, 'old-1-1', { fromRelease: 'old-1', toRelease: 'prev-1' });
  mkdirSync(join(s.L.releases, '.staging-2026-01-01T00-00-00-000Z'));
  for (const [o, env] of [
    [{}, { FAKE_FAIL_PS: '1' }], [{}, { FAKE_INSPECT: 'not json' }], [{}, { FAKE_INSPECT: '[]' }], [{}, { FAKE_INSPECT: '[{"Id":"x"}]' }],
    [{ docker: join(s.data, 'no-docker') }, {}], [{ mountinfo: join(s.data, 'none') }, {}],
  ]) {
    s.log.length = 0;
    const g = await s.gc(o, env);
    assert.deepEqual([s.onDisk(), g.unknown, g.images], [['cur-1', 'old-1', 'prev-1'], ['old-1'], []], JSON.stringify([Object.keys(o), env]));
    assert.match(g.summary, /kept old-1: Docker did not say completely which releases running apps use, so no release was removed/);
    assert.ok(s.log.some((l) => l.includes('no release was removed')));
  }
  assert.doesNotMatch(s.fake.calls(), /image rm/);
  assert.deepEqual(readdirSync(s.L.snapshots), [], 'nothing mounts a snapshot: it goes as before');
  assert.deepEqual((await s.gc()).removed, ['old-1'], 'the next GC with an answer');
});

test('GC race: an app that starts between the question and the removal mounts the current release, which is kept before the question', async () => {
  const s = gcSetup('cur-1', 'old-1', 'prev-1');
  // The kernel of the running release starts an app exactly when `docker inspect` answered: what it mounts is its own release.
  const { systemTreeSlice, resolveSystemTree } = await import('../dist/runtimes/spawn/systemTreeArgs.js');
  const ws = join(s.data, 'workspace');
  symlinkSync(join(s.L.releases, 'cur-1'), ws);
  const started = join(s.data, 'started');
  const real = join(s.fake.bin, 'docker-real');
  writeFileSync(real, readFileSync(join(s.fake.bin, 'docker')), { mode: 0o755 });
  writeFileSync(join(s.fake.bin, 'docker'), `#!/bin/sh\n"${real}" "$@"; rc=$?\n[ "$1" = inspect ] && [ -f "${s.L.releases}/old-1/release.json" ] && cp "${ws}/release.json" "${started}"\nexit $rc\n`);
  s.containers([appOn(1, 'aura-term', 'releases/prev-1/packages')]);
  assert.deepEqual((await s.gc()).removed, ['old-1']);
  assert.ok(existsSync(started), 'the start ran after the answer and before the removal');
  const mounted = systemTreeSlice(resolveSystemTree({ dataVolume: 'v', nodeModulesVolume: 'n' }, { AURA_WORKSPACE_DIR: ws })).join(' ');
  assert.deepEqual([...new Set([...mounted.matchAll(/volume-subpath=releases\/([^/]+)\//g)].map((m) => m[1]))], ['cur-1'], 'a start mounts the running release only');
  assert.ok(existsSync(join(s.L.releases, 'cur-1', 'release.json')));
});

test('GC: an app whose working directory lies in its release keeps it (a removed one is what `docker exec` refuses: runc asks getcwd)', async () => {
  const s = gcSetup('app-1', 'cur-1', 'prev-1');
  const cwd = join(s.L.releases, 'app-1', 'apps', 'com.aura.terminal');
  mkdirSync(cwd, { recursive: true });
  s.containers([appOn(1, 'aura-term', 'releases/app-1/apps/com.aura.terminal')]);
  const app = spawn('sh', ['-c', 'read go; exec "$0" -e "try{process.cwd();console.log(\'ok\')}catch(e){console.log(e.code)}"', process.execPath], { cwd, stdio: ['pipe', 'pipe', 'ignore'] });
  let out = ''; app.stdout.on('data', (d) => { out += d; });
  const ended = new Promise((r) => { app.on('close', r); });
  await s.gc();
  app.stdin.end('go\n');
  await ended;
  assert.equal(out.trim(), 'ok');
});

test('GC without a pointer that names releases on disk removes no release, image or snapshot, and says so; a fresh installation says nothing', async () => {
  const s = gcSetup('cur-1', 'old-1', 'prev-1');
  fakeSnapshot(s.L, 'prev-1-1', { fromRelease: 'prev-1', toRelease: 'cur-1' });
  fakeSnapshot(s.L, 'old-1-1', { fromRelease: 'old-1', toRelease: 'prev-1' });
  const good = readFileSync(s.L.pointer, 'utf8');
  for (const [pointer, why] of [
    [null, /pointer\.json is missing/], ['{"v":1,"curr', /pointer\.json is not readable/], ['{"v":1}', /pointer\.json is not readable/],
    [JSON.stringify({ v: 1, current: 'gone-1', previous: 'prev-1' }), /pointer\.json names gone-1, which is not on disk/],
    [JSON.stringify({ v: 1, current: 'cur-1', previous: 'gone-2' }), /pointer\.json names gone-2, which is not on disk/],
  ]) {
    s.log.length = 0;
    if (pointer === null) rmSync(s.L.pointer); else writeFileSync(s.L.pointer, pointer);
    const g = await s.gc({ keep: ['old-1'] });
    assert.deepEqual([g.removed, g.images, g.snapshots.removed], [[], [], []], String(pointer));
    assert.deepEqual([s.onDisk(), readdirSync(s.L.snapshots).sort()], [['cur-1', 'old-1', 'prev-1'], ['old-1-1', 'prev-1-1']], String(pointer));
    assert.match(g.summary, why);
    assert.match(g.summary, /so no release and no snapshot was removed/);
    assert.ok(s.log.some((l) => why.test(l)));
  }
  writeFileSync(s.L.pointer, good);
  const g = await s.gc();
  assert.deepEqual([g.removed, g.snapshots.removed], [['old-1'], ['old-1-1']], 'the next GC with a good pointer');
  const fresh = gcSetup('new-1');
  rmSync(fresh.L.pointer);
  assert.equal((await fresh.gc({ keep: ['new-1'] })).summary, 'nothing to remove');
  assert.deepEqual(fresh.log, []);
});

test('gc CLI --held-by: runs under the caller\'s activation lock (stream U\'s switch job) and leaves it held; refused when that job does not hold it', () => {
  const s = setup();
  fakeRelease(s.L, 'old-1');
  fakeRelease(s.L, 'cur-1');
  mkdirSync(dirname(s.L.pointer), { recursive: true });
  writeFileSync(s.L.pointer, JSON.stringify({ v: 1, current: 'cur-1', previous: null }));
  const cli = (...args) => spawnSync(process.execPath, [join(ROOT, 'os/release/builder.mjs'), 'gc', '--data-root', s.data, ...args],
    { env: { ...process.env, ...s.fake.env }, encoding: 'utf8' });
  let r = cli('--held-by', '2026-02-02T00-00-00-000Z', '--prune-store', 'never');
  assert.equal(r.status, 3);
  assert.equal(JSON.parse(r.stdout).code, 'activation-busy');
  assert.match(JSON.parse(r.stdout).error, /the activation lock is not held/);
  assert.ok(existsSync(join(s.L.releases, 'old-1')), 'nothing removed');
  const held = LOCK.acquireLock(s.L.lock, { jobId: '2026-02-02T00-00-00-000Z', by: 'system.release.activate', autoHeartbeat: false });
  r = cli('--held-by', '2026-02-03T00-00-00-000Z');
  assert.equal(r.status, 3);
  assert.match(JSON.parse(r.stdout).error, /held by 2026-02-02T00-00-00-000Z/);
  r = cli('--held-by', '2026-02-02T00-00-00-000Z', '--prune-store', 'never');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).removed, ['old-1']);
  assert.equal(held.owned(), true, 'the lock stays the caller\'s');
  held.release();
  assert.equal(cli('--prune-store', 'weekly').status, 64);
});

test('IC-5 call site: without --infra inputs the build asks the propagation API; a rendered config before IC-5 is refused before any fetch', async () => {
  const s = setup();
  const r = await s.go();
  assert.equal(r.release.infraDigest, null, 'no config = today');
  const s2 = setup();
  const hex = 'c'.repeat(64);
  mkdirSync(join(s2.data, 'aura/infra/generated', hex), { recursive: true });
  symlinkSync(hex, join(s2.data, 'aura/infra/generated/current'));
  const e = await err(s2.go());
  assert.equal(e.code, 'infra-not-propagated');
  assert.equal(e.exit, 3);
  assert.equal(e.step, 'source');
  assert.equal(existsSync(s2.L.mirror), false, 'refused before the mirror fetch');
  assert.equal(s2.fake.calls(), '', 'nothing ran');
  // Explicit inputs (install.sh's --infra) are the caller's: the propagation API is not asked.
  assert.equal((await s2.go({ infra: { digest: 'sha256:given' } })).release.infraDigest, 'sha256:given');
});

test('D94: configured build secrets refuse the legacy (non-BuildKit) builder; secrets are mounts, never args', async () => {
  const s = setup();
  const sec = join(tmp(), 'infra_npmrc');
  writeFileSync(sec, '//r.example/:_auth=CANARYSECRET\n', { mode: 0o600 });
  const infra = { digest: 'sha256:abc', buildArgs: { HTTPS_PROXY: 'http://proxy.example:3128' }, env: { HTTPS_PROXY: 'http://proxy.example:3128' }, secrets: { infra_npmrc: sec } };
  const e = await err(s.go({ infra }, { FAKE_NO_BUILDX: '1' }));
  assert.equal(e.code, 'legacy-builder');
  const r = await s.go({ infra }, { FAKE_OFFLINE_RC: '1' });
  assert.equal(r.release.infraDigest, 'sha256:abc');
  const calls = s.fake.calls();
  assert.match(calls, new RegExp(`--secret id=infra_npmrc,src=${sec}`));
  assert.match(calls, /--build-arg HTTPS_PROXY=http:\/\/proxy\.example:3128/);
  assert.doesNotMatch(calls, /CANARYSECRET/);
  const deps = calls.split('\n').find((l) => / deps$/.test(l));
  assert.match(deps, /target=\/run\/aura-build,volume-subpath=aura\/release\/jobs\/[^,]+\.d\/secrets,readonly/);
  assert.match(deps, /-e NPM_CONFIG_USERCONFIG=\/run\/aura-build\/npmrc/);
  assert.equal(existsSync(s.L.jobFiles(r.job)), false, 'the per-job secret copy is gone after the run');
});

test('image fingerprint: only the inputs of the target and its stages count', () => {
  const key = throwawayKey();
  const src = auraSource(key);
  const fp = (t) => IMG.imageFingerprint(src.dir, t).fingerprint;
  const base1 = fp('aura-base'), dev1 = fp('development');
  assert.deepEqual(IMG.imageFingerprint(src.dir, 'development').inputs, ['os/base', 'os/boot.sh', 'os/toolchain-path.sh']);
  write(src.dir, 'packages/core/package.json', '{"name":"@aura/core","x":1}\n');
  assert.equal(fp('aura-base'), base1, 'a package change does not rebuild the base');
  assert.equal(fp('development'), dev1, 'deps is not reachable from development');
  write(src.dir, 'os/boot.sh', '#!/bin/sh\necho\n');
  assert.equal(fp('aura-base'), base1);
  assert.notEqual(fp('development'), dev1);
  write(src.dir, 'os/base/x', 'changed\n');
  assert.notEqual(fp('aura-base'), base1);
  assert.notEqual(IMG.imageFingerprint(src.dir, 'aura-base', { extra: 'sha256:other' }).fingerprint, fp('aura-base'), 'the D94 digest counts');
  assert.throws(() => IMG.imageFingerprint(src.dir, 'nope'), (e) => e.code === 'no-target');
  // The real Dockerfile parses, and its shell target copies no package sources.
  const real = IMG.parseDockerfile(readFileSync(join(ROOT, 'Dockerfile'), 'utf8'));
  assert.ok(real.some((x) => x.name === 'aura-base') && real.some((x) => x.name === 'development'));
  assert.ok(IMG.contextInputs(real, 'development').every((p) => p.startsWith('os/')), IMG.contextInputs(real, 'development').join(' '));
});

test('engines.node ranges', () => {
  const ok = (v, r) => IMG.satisfiesNode(v, r);
  assert.ok(ok('v22.23.5', '>=22.23.4'));
  assert.ok(!ok('v22.22.3', '>=22.23.4'));
  assert.ok(ok('v22.23.5', '>=22'));
  assert.ok(ok('v22.1.0', '^22.0.0') && !ok('v23.0.0', '^22.0.0'));
  assert.ok(ok('v20.5.0', '>=18 <21 || 22.x') && ok('v22.9.1', '>=18 <21 || 22.x') && !ok('v21.0.0', '>=18 <21 || 22.x'));
  assert.ok(ok('v22.0.0', undefined));
  assert.ok(!ok('garbage', '>=22'));
});

test('one build path: boot.sh builds through os/build-packages.sh, and it lists the packages', () => {
  const boot = readFileSync(join(ROOT, 'os/boot.sh'), 'utf8');
  assert.match(boot, /BUILD_PACKAGES=\/workspace\/os\/build-packages\.sh/);
  assert.doesNotMatch(boot, /astro build --outDir/, 'the shell build lives in build-packages.sh only');
  const r = spawnSync('sh', [join(ROOT, 'os/build-packages.sh'), '--root', ROOT, '--list'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trim().split('\n'), ['app-sdk', 'aura-cli', 'core', 'kv-store', 'shell', 'ui']);
  const sh = readFileSync(join(ROOT, 'os/release/build.sh'), 'utf8');
  assert.match(sh, /pnpm install --frozen-lockfile --store-dir \/pnpm-store/);
  assert.match(sh, /sh os\/build-packages\.sh --root \/workspace --shell dist-prod/);
  assert.match(sh, /node server\.mjs --check/);
});

test('layout: ids are never paths', () => {
  const L = LAYOUT.layout('/data');
  assert.equal(L.release('0.1.0-abc'), '/data/releases/0.1.0-abc');
  assert.throws(() => L.release('../x'));
  assert.throws(() => L.release('.staging-x'));
  assert.throws(() => L.staging('2026/../x'));
  assert.equal(LAYOUT.subpathOf('/data', '/data/releases/x'), 'releases/x');
  assert.throws(() => LAYOUT.subpathOf('/data', '/etc/x'));
});

test('dataSubpath: the build mounts stay under the data root\'s place in the volume', async () => {
  const s = setup();
  await s.go({ dataSubpath: 'e2e-scratch' });
  const run = s.fake.calls().split('\n').find((l) => / build$/.test(l));
  assert.match(run, /target=\/workspace,volume-subpath=e2e-scratch\/releases\/\.staging-/);
  assert.match(run, /target=\/pnpm-store,volume-subpath=e2e-scratch\/aura\/pnpm-store/);
  await assert.rejects(s.go({ dataSubpath: '../x' }), (e) => e.code === 'usage');
});

test('build-apps: build.release runs the app\'s declared argv (outputs checked), {} ships as is, raw apps without it are skipped, an invalid manifest fails', () => {
  const root = tmp('aura-buildapps-');
  // The staging tree's own core build: here, this worktree's packages/.
  spawnSync('ln', ['-s', join(ROOT, 'packages'), join(root, 'packages')]);
  const app = (id, manifest, files = {}) => {
    write(root, `apps/${id}/app.manifest.json`, JSON.stringify({ id, name: id, version: '1.0.0', ...manifest }));
    for (const [f, t] of Object.entries(files)) write(root, `apps/${id}/${f}`, t);
  };
  app('com.example.built', { runtime: 'raw', build: { release: { command: ['node', '-e', "require('fs').mkdirSync('out/x',{recursive:true})"], cwd: 'site', outputs: ['site/out/x'] } } }, { 'site/.keep': '', 'entrypoint.sh': '' });
  app('com.example.asis', { runtime: 'raw', build: { release: {} } }, { 'entrypoint.sh': '' });
  app('com.example.raw', { runtime: 'raw' }, { 'entrypoint.sh': '' });
  const run = () => spawnSync(process.execPath, [join(ROOT, 'os/release/build-apps.mjs'), root], { encoding: 'utf8' });
  let r = run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const apps = JSON.parse(r.stdout.trim().split('\n').pop()).apps;
  assert.deepEqual(apps.map((a) => [a.id, a.built, a.via ?? a.skipped]), [
    ['com.example.asis', true, 'build.release'], ['com.example.built', true, 'build.release'], ['com.example.raw', false, 'own-entrypoint'],
  ]);
  assert.ok(existsSync(join(root, 'apps/com.example.built/site/out/x')));
  app('com.example.noout', { runtime: 'raw', build: { release: { command: ['node', '-e', '0'], outputs: ['dist'] } } }, { 'entrypoint.sh': '' });
  app('com.example.escape', { runtime: 'raw', build: { release: { cwd: '../..' } } }, { 'entrypoint.sh': '' });
  r = run();
  assert.equal(r.status, 1);
  const bad = JSON.parse(r.stdout.trim().split('\n').pop()).apps.filter((a) => a.failed);
  assert.deepEqual(bad.map((a) => a.id), ['com.example.escape', 'com.example.noout']);
  assert.match(bad[0].error, /invalid manifest: build\.release\.cwd: must be a path inside the app dir/);
  assert.match(bad[1].error, /missing outputs: dist/);
});

test('the system apps declare their release builds (Docs, Registry; Console serves a build)', () => {
  const m = (id) => JSON.parse(readFileSync(join(ROOT, 'apps', id, 'app.manifest.json'), 'utf8'));
  assert.deepEqual(m('com.aura.docs').build.release, { command: ['node', 'serve.mjs', '--build-only'], cwd: 'fumadocs-site', outputs: ['fumadocs-site/.next'] });
  assert.deepEqual(m('com.aura.registry').build.release, {});
  assert.equal(m('com.aura.console').serve, 'auto');
  assert.ok(existsSync(join(ROOT, 'apps/com.aura.console/server.mjs')));
  const builder = readFileSync(join(ROOT, 'os/release/build-apps.mjs'), 'utf8');
  assert.doesNotMatch(builder, /com\.aura\./, 'no app-specific code in the builder');
});

test('stage: git archive | tar waits for both processes (git exiting after tar finished is no failure; a failing git is)', async () => {
  // The flaky "extracting <sha> failed:" (empty stderr): tar closed before git's exit was seen. A git that closes
  // its output and exits a moment later makes that order certain.
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  const bin = tmp('aura-slowgit-');
  writeFileSync(join(bin, 'git'), `#!/bin/sh\n${real} "$@"\nrc=$?\nexec >&- 2>&-\nsleep 1\nexit $rc\n`);
  (await import('node:fs')).chmodSync(join(bin, 'git'), 0o755);
  const { dir: repo } = auraSource(throwawayKey());
  const commit = git(repo, 'rev-parse', 'HEAD').trim();
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  const out = tmp('aura-stage-');
  const r = await B.archiveInto(repo, commit, out, env);
  assert.deepEqual(r, { ok: true, err: '' });
  assert.ok(existsSync(join(out, 'package.json')));
  const bad = await B.archiveInto(repo, '0'.repeat(40), tmp('aura-stage-'), env);
  assert.equal(bad.ok, false);
  assert.match(bad.err, /git archive exit 128/);
});


// D80 to-normal (run 20261208-123031-vm3): the first release is fetched from the host checkout, which belongs to
// another uid than the builder (root in the updater): upload-pack refused it as dubious ownership.
test('D80 fetch: a local source of another owner is fetched (upload-pack gets safe.directory for that path only); an URL gets nothing; the error names git\'s cause', () => {
  assert.deepEqual(B.localUploadPack('https://example.org/aura.git'), []);
  assert.deepEqual(B.localUploadPack(undefined), []);
  assert.deepEqual(B.localUploadPack('/srv/auraos-test/'), ["--upload-pack=git -c safe.directory='/srv/auraos-test' -c safe.directory='/srv/auraos-test/.git' upload-pack"]);
  assert.match(B.localUploadPack("/srv/it's")[0], /safe\.directory='\/srv\/it'\\''s'/, 'shell-quoted');
  assert.ok(!B.localUploadPack('/srv/x')[0].includes("safe.directory='*'"), 'never every directory');

  const d = tmp('aura-d80-fetch-');
  const src = join(d, 'src'); const mirror = join(d, 'mirror.git');
  mkdirSync(src);
  git(src, 'init', '-q');
  git(src, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x');
  git(src, 'branch', '-M', 'main');
  const fetch = (extra) => {
    rmSync(mirror, { recursive: true, force: true });
    spawnSync('git', ['init', '-q', '--bare', mirror]);
    // Every repository reads as another uid's; the mirror (the builder's own) is allowed for this process only.
    const env = { ...process.env, GIT_TEST_ASSUME_DIFFERENT_OWNER: '1', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: mirror };
    const r = spawnSync('git', ['-C', mirror, 'fetch', '-q', ...extra, '--', src, '+refs/heads/main:refs/heads/main'], { env, encoding: 'utf8' });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const plain = fetch([]);
  assert.notEqual(plain.code, 0, 'without the exception git refuses the foreign source (the VM failure)');
  assert.match(B.fetchFailure(plain.out), /^fatal: .*dubious ownership/);
  const fixed = fetch(B.localUploadPack(src));
  assert.equal(fixed.code, 0, fixed.out);
  rmSync(d, { recursive: true, force: true });
});

test('a legacy 0.0.x volume, the target of a D121 migration: without a version the build is refused and names the exact one; with it the release is built beside, nothing is activated', async () => {
  const s = setup({ version: '0.0.72' });
  const lines = lineSource(s.key, s.src.dir);
  const RC10 = '0.1.0-alpha.rc.10';
  lines.publish('rc10', RC10); lines.line('rc10', { latest: RC10 }); lines.main(RC10);
  // What a 0.0.72 installation has: its identity and its data, no release, no pointer, no line.
  const legacy = { 'aura/system.json': '{"systemId":"legacy"}\n', 'aura/valkey/dump.rdb': 'KV' };
  for (const [f, text] of Object.entries(legacy)) write(s.data, f, text);
  const e = await err(s.go());
  assert.deepEqual([e.code, e.exit, e.step], ['line-no-line', 3, 'verify']);
  assert.doesNotMatch(s.fake.calls(), /docker (buildx )?build |docker run /, 'nothing built or started');
  const ref = /Run the same command again with the exact version: --ref (\S+) \(line rc10, recommended by main\)/.exec(e.message)?.[1];
  assert.equal(ref, `v${RC10}`, e.message);
  assert.match(e.message, /aura update --line rc10$/);
  const r = await s.go({ ref });
  assert.equal(r.ok, true);
  assert.deepEqual([r.release.version, r.release.commit, r.release.provenance], [RC10, git(s.src.dir, 'rev-parse', `v${RC10}^{commit}`), 'upstream-signed']);
  assert.equal(B.readPointer(s.data), null, 'no pointer: the legacy installation keeps running');
  for (const [f, text] of Object.entries(legacy)) assert.equal(readFileSync(join(s.data, f), 'utf8'), text, f);

  // The line works as well; an ended or unsigned one is never offered, and nothing is chosen in its place.
  assert.equal((await s.go({ line: 'rc10' })).id, r.id);
  lines.line('rc10', { latest: RC10, state: 'eol' });
  const ended = await err(s.go());
  assert.equal(ended.code, 'line-no-line');
  assert.match(ended.message, /no line to choose now: .*rc10: eol/); assert.doesNotMatch(ended.message, /--ref/);
  putManifest(s.src.dir, 'rc10', lines.manifest('rc10', { latest: RC10 }));
  const unsigned = await err(s.go());
  assert.equal(unsigned.code, 'line-no-line');
  assert.match(unsigned.message, /rc10: manifest-unsigned/); assert.doesNotMatch(unsigned.message, /--ref/);
});
