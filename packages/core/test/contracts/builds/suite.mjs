// The `builds` contract suite (Phase 8 D4, D97; plan §3.5): what any
// `BuildService & StagedTreeValidation & BuildLifecycleSteps` (builds/types.ts)
// must do, run over fakes only.
//
//   buildsContractCases(factory, fakes, { runtimeBuilder, events, gaps }) → { cases, finish }
//     cases              [{ title, opts, fn }]: the caller registers each with node:test's `test()`
//                          (so the runner attributes them to the contract test file, no delegating entry);
//                          a case listed in `gaps` is a todo (a known product gap)
//     finish()           registers the closing isolation case (call after the cases)
//     fakes()            fresh ports per case: { root (an empty temp dir), apps: Map appId → ScopedManifest,
//                          instances: Map appId → AppInstance[], tools: Map instanceId → RuntimeTools | Error,
//                          sidecarRefreshes: [], builds: [] (what the builder ran), builder: (limits) → RuntimeBuild,
//                          adoption: { pending }, app(id, files) → ScopedManifest (writes a temp app dir) }
//     factory(ports)     the service over BuildPorts
//     runtimeBuilder     the `builder` port over a runtime list (D106)
//
// Contract: builds and provisioning run only in the builder port, always with
// the D106 limits (`DEFAULT_BUILD_LIMITS`); a builder refusal propagates (fail
// closed, never a build in the kernel). One provisioning per app dir at a time
// (a second caller shares the first), one build at a time. `app:build` is
// emitted once per phase (start, then done|failed) and only when a build runs.
// Tools go through the instance's runtime `tools` group: `applied` (then the
// OS sidecars follow), `unsupported` without one, `failed` (`provisioning-failed`)
// when it throws. Unknown apps: `App not found` (build, provision, SDK), null
// (serve state), [] (tools). State: build stamps and staging inside the app
// dir only. Results are plain data.

import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertPlain, isolationGuard } from '../harness.mjs';

const APP = 'com.example.builder';
const LIMITS = { cpus: 2, memoryBytes: 3 * 1024 * 1024 * 1024, pids: 512 };
const tick = () => new Promise((r) => setImmediate(r));

/** A fake runtime module with the `build` group; `limits` says which D106 limits it enforces. */
export function fakeRuntime(id, { limits = { cpus: 'supported', memoryBytes: 'supported', pids: 'supported' }, build = {} } = {}) {
  const caps = {
    isolation: 'namespace', network: 'bridge', appHome: true, privateHomeSession: true, sessionExec: true, identity: 'enforced',
    readOnlyBinds: true, hostFilesystem: false, mounts: false, idmappedMounts: false, portExpose: false, sidecars: false,
    warmPool: false, survivesShellRestart: true, usage: false, gpu: false, userNamespaces: false,
  };
  const anyLimit = Object.values(limits).some((v) => v !== 'unsupported');
  return {
    descriptor: { id },
    capabilities: () => ({ ...caps }),
    featureOverrides: () => ({
      'build.execute': { support: 'supported' },
      'resources.limits': { support: anyLimit ? 'supported' : 'unsupported', constraints: { workloads: 'build', ...limits } },
    }),
    build,
  };
}

export function buildsContractCases(factory, fakes, { runtimeBuilder, events, gaps = {} } = {}) {
  const guard = isolationGuard('builds');
  const cases = [];
  const contractCase = (key, title, fn) => {
    const gap = gaps[key];
    cases.push({ title: `[builds contract] ${title}${gap ? ' (known product gap)' : ''}`, opts: gap ? { todo: gap } : {}, fn });
  };

  contractCase('serve-state', 'serveStateOf: null for an unknown app; the serve decision for a known one (plain data)', () => {
    const f = fakes();
    const svc = factory(f.ports);
    assert.equal(svc.serveStateOf('com.example.none'), null);
    f.app(APP, { 'astro.config.mjs': 'export default {}' });
    const s = svc.serveStateOf(APP);
    assert.deepEqual(s, { mode: 'dev', reason: 'no-build' });
    assertPlain(s, 'serve state');
  });

  contractCase('unknown-app', 'unknown app: buildApp, provisionApp and refreshSdk throw `App not found`', async () => {
    const svc = factory(fakes().ports);
    for (const call of [() => svc.buildApp('x.y'), () => svc.provisionApp('x.y'), () => svc.refreshSdk('x.y')]) {
      await assert.rejects(call(), /App not found: x\.y/);
    }
  });

  contractCase('build-skipped', 'buildApp: an app that cannot run from a build is skipped (no builder call, no event)', async () => {
    const f = fakes();
    f.app(APP, {}, { runtime: 'raw' });
    const seen = events();
    const r = await factory(f.ports).buildApp(APP);
    seen.stop();
    assert.equal(r.ok, true);
    assert.equal(r.built, false);
    assert.match(r.skipped, /own-entrypoint/);
    assert.deepEqual(f.builds, []);
    assert.deepEqual(seen.list, []);
    assertPlain(r, 'build result');
  });

  contractCase('build-limits-events', 'buildApp: runs in the builder with the D106 limits; `app:build` start then failed, once each', async () => {
    const f = fakes();
    f.app(APP, { 'astro.config.mjs': 'export default {}', node_modules: null });
    f.result = { ok: false, output: 'boom' };
    const seen = events();
    const r = await factory(f.ports).buildApp(APP);
    seen.stop();
    assert.equal(r.ok, false);
    assert.equal(r.built, false);
    assert.equal(r.output, 'boom');
    assert.deepEqual(f.builds.map((b) => [b.op, b.appId, b.limits]), [['build', APP, LIMITS]]);
    assert.deepEqual(f.builderLimits, [LIMITS]);
    assert.deepEqual(seen.list, [{ appId: APP, phase: 'start' }, { appId: APP, phase: 'failed' }]);
    // D121 O10 (OQ-2): a failed build is a GC boundary (once).
    assert.deepEqual(f.gc, ['build-failed']);
    // State stays inside the app dir: the staging dir is discarded after the build, nothing else under dist.
    assert.deepEqual(readdirSync(join(f.apps.get(APP).appDir, 'dist')), []);
  });

  contractCase('build-chain', 'buildApp: one build at a time (a second waits for the first)', async () => {
    const f = fakes();
    f.app(APP, { 'astro.config.mjs': 'export default {}', node_modules: null });
    let release;
    f.hold = new Promise((r) => { release = r; });
    f.result = { ok: false, output: '' };
    const svc = factory(f.ports);
    const a = svc.buildApp(APP, { force: true });
    const b = svc.buildApp(APP, { force: true });
    await tick(); await tick();
    assert.equal(f.builds.length, 1, 'the second build has not started');
    release();
    await Promise.all([a, b]);
    assert.equal(f.builds.length, 2);
  });

  contractCase('provision-noop', 'provisionApp: nothing to install answers ok without the builder', async () => {
    const f = fakes();
    f.app(APP, {});
    const r = await factory(f.ports).provisionApp(APP);
    assert.deepEqual(r, { ok: true, ran: false, output: '' });
    assert.deepEqual(f.builds, []);
  });

  contractCase('provision-shared', 'provisionApp: in the builder with the D106 limits; concurrent callers share one run', async () => {
    const f = fakes();
    f.app(APP, { 'package.json': JSON.stringify({ dependencies: { left: '1' } }) }, { runtime: 'raw' });
    let release;
    f.hold = new Promise((r) => { release = r; });
    f.result = { ok: false, output: 'no network' };
    const svc = factory(f.ports);
    const a = svc.provisionApp(APP);
    const b = svc.provisionApp(APP);
    await tick();
    release();
    const [ra, rb] = await Promise.all([a, b]);
    assert.deepEqual(ra, { ok: false, ran: true, output: 'no network' });
    assert.deepEqual(rb, ra);
    assert.deepEqual(f.builds.map((x) => [x.op, x.appId, x.runtime, x.limits]), [['provision', APP, 'raw', LIMITS]]);
    assertPlain(ra, 'provision result');
  });

  contractCase('fail-closed', 'fail closed: a builder refusal propagates (no build, no provisioning in the kernel)', async () => {
    const f = fakes();
    f.app(APP, { 'package.json': JSON.stringify({ dependencies: { left: '1' } }) }, { runtime: 'raw' });
    f.refuse = Object.assign(new Error('capability-missing: build.execute (no installed runtime builds apps)'), { code: 'capability-missing' });
    await assert.rejects(factory(f.ports).provisionApp(APP), /capability-missing/);
    assert.deepEqual(f.builds, []);
  });

  contractCase('lifecycle-steps', 'provisionInBuilder throws when the builder could not install; ensureProductionBuild refuses a dev-only app', async () => {
    const f = fakes();
    const m = f.app(APP, { 'package.json': JSON.stringify({ dependencies: { left: '1' } }) }, { runtime: 'raw' });
    f.result = { ok: false, output: 'a\nb\nfailed' };
    const svc = factory(f.ports);
    await assert.rejects(svc.provisionInBuilder(APP, m, m.appDir), /could not be installed by the builder: .*failed/);
    await assert.rejects(svc.ensureProductionBuild(APP, m), /runs only from its current production build/);
  });

  contractCase('apply-tools', 'applyInstanceTools: per instance applied | unsupported | failed; the sidecars follow only an applied grant', () => {
    const f = fakes();
    f.app(APP, {}, { tools: ['git'] });
    f.instances.set(APP, [{ instanceId: 'i-1', appId: APP, sandbox: 'a' }, { instanceId: 'i-2', appId: APP, sandbox: 'b' }, { instanceId: 'i-3', appId: APP, sandbox: 'c' }]);
    const applied = [];
    f.tools.set('i-1', { apply: (id, req) => { applied.push([id, req.tools]); return { feature: 'tools.liveGrant', target: { instanceId: id }, state: 'applied' }; } });
    f.tools.set('i-3', new Error('runtime c is not installed'));
    const svc = factory(f.ports);
    const r = svc.applyInstanceTools(APP);
    assert.deepEqual(r.map((x) => [x.target.instanceId, x.state, x.error?.code ?? null]), [['i-1', 'applied', null], ['i-2', 'unsupported', 'feature-unsupported'], ['i-3', 'failed', 'provisioning-failed']]);
    assert.deepEqual(applied, [['i-1', ['git']]]);
    assert.deepEqual(f.sidecarRefreshes, ['i-1']);
    assert.deepEqual(svc.refreshInstanceTools(APP), ['i-1']);
    assert.deepEqual(svc.applyInstanceTools('com.example.none'), []);
    assertPlain(r, 'tool results');
  });

  contractCase('wildcard-tools', 'refreshWildcardApps: only apps whose tools follow the installed set', () => {
    const f = fakes();
    f.app('com.example.all', {}, { tools: ['*'] });
    f.app('com.example.some', {}, { tools: ['git'] });
    f.instances.set('com.example.all', [{ instanceId: 'w-1', appId: 'com.example.all', sandbox: 'a' }]);
    f.instances.set('com.example.some', [{ instanceId: 's-1', appId: 'com.example.some', sandbox: 'a' }]);
    const ok = (id) => ({ feature: 'tools.liveGrant', target: { instanceId: id }, state: 'applied' });
    f.tools.set('w-1', { apply: ok });
    f.tools.set('s-1', { apply: ok });
    assert.deepEqual(factory(f.ports).refreshWildcardApps(), ['w-1']);
  });

  contractCase('runtime-builder', 'runtimeBuilder (D106): no build runtime is `capability-missing`; a runtime that cannot enforce every limit is refused', () => {
    const build = { build: async () => ({ ok: true, output: '' }) };
    assert.throws(() => runtimeBuilder(() => [])(LIMITS), /capability-missing: build\.execute/);
    const partial = fakeRuntime('partial', { limits: { cpus: 'supported', memoryBytes: 'unsupported', pids: 'supported' }, build });
    assert.throws(() => runtimeBuilder(() => [partial])(LIMITS), (err) => /memoryBytes/.test(err.message) && /never without them/.test(err.message));
    const full = fakeRuntime('full', { build });
    assert.equal(runtimeBuilder(() => [full])(LIMITS), build);
    assert.equal(runtimeBuilder(() => [full])(), build, 'default: DEFAULT_BUILD_LIMITS');
  });

  contractCase('staged-tree', 'prepareStagedTree: an unregistered tree is provisioned and built in the builder (one chain), with its lockfile hash', async () => {
    const f = fakes();
    const dir = join(f.root, 'staged');
    mkdirSync(dir);
    writeFileSync(join(dir, 'package-lock.json'), '{}');
    const manifest = { id: APP, name: 'B', runtime: 'raw', entrypoint: 'server.mjs' };
    const r = await factory(f.ports).prepareStagedTree(APP, dir, manifest);
    assert.equal(r.ok, true);
    assert.equal(r.built, false);
    assert.match(r.lockfileHash, /^package-lock\.json:[0-9a-f]{64}$/);
    assert.equal(typeof r.builderImage, 'string');
    assertPlain(r, 'staged result');
  });

  return { cases, finish: () => guard.finish() };
}
