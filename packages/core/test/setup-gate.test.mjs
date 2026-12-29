// @security-test inv.setup-fail-closed
// D108 P3: the setup engine's gate at AppManager's choke point (spawnContext, startIntent,
// the supervisor skip), with a fake engine. Simple apps never reach the engine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../dist/index.js';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setupGateBlock } from '../dist/contract/types.js';

const base = { name: 'Notes', version: '1.0.0', auraContract: 1 };
const DIGEST = `sha256:${'a'.repeat(64)}`;

/** A fake engine: answers `decision` for declaring apps and records every call. */
function fakeEngine(decision) {
  const calls = [];
  return {
    calls,
    async check(appId, manifest, opts) { calls.push(['check', appId, opts.installationId, opts.maintenance ?? null]); return decision(appId); },
    knownBlock: (appId) => { const d = decision(appId); return d.ok ? null : d.block; },
    manifestView: (appId, b, e) => (e ? { ...b, tools: [...b.tools, 'from-profile'] } : b),
    sidecarValues: async () => null,
    start() { calls.push(['start']); },
    stop() {},
  };
}

async function gateWorld(apps, engine) {
  const { composeAppManager } = await import('../dist/system/compose.js');
  const root = mkdtempSync(join(tmpdir(), 'aura-setup-gate-'));
  for (const [id, extra] of Object.entries(apps)) {
    mkdirSync(join(root, 'apps', id), { recursive: true });
    writeFileSync(join(root, 'apps', id, 'app.manifest.json'), JSON.stringify({ ...base, id, ...extra }));
  }
  const dataDir = join(root, 'mgr');
  const rootfs = join(root, 'rootfs'); mkdirSync(rootfs);
  const mgr = composeAppManager({ appsDir: join(root, 'apps'), dataDir, baseRootfs: rootfs, toolchainDir: join(dataDir, 'tc'), ...(engine ? { setup: () => engine } : {}) });
  const sys = mgr.getScopeRegistry().getAll().find((s) => s.id === 'system');
  for (const id of Object.keys(apps)) mgr.registry.loadManifestFile(join(root, 'apps', id, 'app.manifest.json'), sys);
  mgr.installationIdOf = mgr.lifecycle.installationIdOf = async (id) => `inst-${id}`;
  const spawnContext = (id, extra = {}) => mgr.lifecycle.spawnContext(id, `${id}-1`, {
    manifest: mgr.registry.getById(id), runtime: { runtime: 'container', module: { runner: {} }, settings: {} }, installation: { installationId: `inst-${id}` }, ...extra,
  });
  return { mgr, spawnContext };
}

const SETUP = { setup: { version: 1, fields: { url: { type: 'string', title: 'URL' } } }, instanceMode: 'multi', warmPool: 1 };

test('the engine is handed in by the composition (AppManager.setup) and asked only for declaring apps', async () => {
  const engine = fakeEngine(() => ({ ok: true, effective: null }));
  const w = await gateWorld({ 'io.plain.app': {}, 'io.setup.app': SETUP }, engine);
  assert.equal(w.mgr.setup, engine);
  const r = await w.spawnContext('io.plain.app').then(() => null, (e) => e);
  assert.ok(!r || r.name !== 'OperationalBlockError', 'a simple app passes as before');
  assert.equal(w.mgr.skipBlocked(w.mgr.registry.getById('io.plain.app'), 'test'), false);
  assert.deepEqual(engine.calls, [], 'a simple app never reaches the engine');
});

test('a refused setup: spawnContext throws the 409 needs-setup body; startIntent answers setup-required; nothing is spawned', async () => {
  const block = setupGateBlock('io.setup.app', 'setup-required', 'setup-required', 'not set up', 'aura app setup io.setup.app');
  const engine = fakeEngine((id) => (id === 'io.setup.app' ? { ok: false, block } : { ok: true, effective: null }));
  const w = await gateWorld({ 'io.setup.app': SETUP }, engine);
  await assert.rejects(w.spawnContext('io.setup.app'), (e) => e.name === 'OperationalBlockError' && e.code === 'setup-required' && e.body.category === 'needs-setup');
  assert.deepEqual(engine.calls.at(-1), ['check', 'io.setup.app', 'inst-io.setup.app', null]);
  const r = await w.mgr.startIntent({ action: 'VIEW', appId: 'io.setup.app' });
  assert.deepEqual([r.kind, r.state, r.error.error, r.error.category], ['setup-required', 'setup-required', 'setup-required', 'needs-setup']);
  assert.equal(w.mgr.getInstancesByApp('io.setup.app').length, 0);
  assert.equal(w.mgr.skipBlocked(w.mgr.registry.getById('io.setup.app'), 'test'), true, 'the loops skip a known refusal');
});

test('the engine\'s own maintenance start is passed on; a spawn built from a stale view is refused', async () => {
  const effective = { configDigest: DIGEST };
  const engine = fakeEngine(() => ({ ok: true, effective }));
  const w = await gateWorld({ 'io.setup.app': SETUP }, engine);
  const r = await w.spawnContext('io.setup.app', { maintenance: 'setup', setupDigest: DIGEST }).then(() => null, (e) => e);
  assert.ok(!r || r.name !== 'OperationalBlockError', `passes (${r?.message})`);
  assert.deepEqual(engine.calls.at(-1), ['check', 'io.setup.app', 'inst-io.setup.app', 'setup']);
  await assert.rejects(w.spawnContext('io.setup.app', { setupDigest: null }), (e) => e.name === 'OperationalBlockError' && e.code === 'setup-required',
    'a manifest view that is not the validated configuration never starts');
  const view = await w.mgr.lifecycle.setupView('io.setup.app', w.mgr.registry.getById('io.setup.app'));
  assert.deepEqual([view.declares, view.digest, view.manifest.tools.includes('from-profile')], [true, DIGEST, true], 'the spawn uses the effective view');
});

test('without an engine an app that declares setup never starts (setup-unsupported); a simple app is unchanged', async () => {
  const w = await gateWorld({ 'io.setup.app': SETUP, 'io.plain.app': {} });
  assert.equal(w.mgr.setup, null);
  await assert.rejects(w.spawnContext('io.setup.app'), (e) => e.code === 'setup-unsupported');
  const r = await w.spawnContext('io.plain.app').then(() => null, (e) => e);
  assert.ok(!r || r.name !== 'OperationalBlockError');
});

// Run 20261229-132908-vm6 (d108/security-engine): `aura start app` while onSetup still ran (90 s) answered 500
// "Invalid lifecycle transition: created → creating": the setup's own maintenance instance holds the app's one id.
test('a single-instance app is started while its setup hooks run: the gate\'s 409, and the running setup is left alone', async () => {
  const ID = 'io.single.app';
  let state = 'initializing';
  const engine = fakeEngine((id) => (state === 'ready' ? { ok: true, effective: null }
    : { ok: false, block: setupGateBlock(id, 'setup-required', state, `${id} is initializing its setup`, `aura app setup ${id}`) }));
  const w = await gateWorld({ [ID]: { ...SETUP, instanceMode: 'single', warmPool: 0 }, 'io.plain.app': { instanceMode: 'single' } }, engine);
  const eng = w.mgr.lifecycle;
  for (const at of ['creating', 'created']) {
    const own = { instanceId: ID, appId: ID, sandbox: 'container', state: at, pid: 1, port: null, startedAt: new Date(), lastTransitionAt: new Date(0), inPool: false, maintenance: 'setup' };
    eng.instances.set(ID, own);
    eng.fsm.set(ID, at);
    await assert.rejects(w.mgr.start(ID), (e) => e.name === 'OperationalBlockError' && e.code === 'setup-required' && e.body.state === 'initializing', at);
    assert.equal(eng.instances.get(ID), own, 'its record is untouched');
    assert.equal(eng.fsm.get(ID), at);
  }
  // No blanket: a second start next to one that is coming up stays refused, for a set-up app and a simple one.
  state = 'ready';
  await assert.rejects(w.mgr.start(ID), /Invalid lifecycle transition: created → creating/);
  eng.instances.set('io.plain.app', { ...eng.instances.get(ID), instanceId: 'io.plain.app', appId: 'io.plain.app', maintenance: undefined });
  eng.fsm.set('io.plain.app', 'created');
  engine.calls.length = 0;
  await assert.rejects(w.mgr.start('io.plain.app'), /Invalid lifecycle transition: created → creating/);
  assert.deepEqual(engine.calls, [], 'a simple app never reaches the engine');
});

// The runtime setting changed since the instance started: a refused second start must not record the new runtime,
// or its stop asks a runner that doesn't have it, and both the process and the record stay.
for (const [what, manifest] of [['a simple app still coming up', {}], ['a leftover instance of a set-up app, the gate ok', SETUP]]) {
  test(`a refused start leaves the recorded runtime alone, and stop still ends the instance: ${what}`, async (t) => {
    const ID = 'io.single.app';
    const w = await gateWorld({ [ID]: { ...manifest, instanceMode: 'single', warmPool: 0 } }, fakeEngine(() => ({ ok: true, effective: null })));
    const eng = w.mgr.lifecycle;
    const module = eng.runtimes.require('container');
    t.mock.method(eng, 'resolveRuntime', async () => ({ runtime: 'container', source: 'default', settings: {}, module }));
    let alive = true;
    const kills = [];
    for (const id of ['container', 'proot']) {
      const { runner } = eng.runtimes.require(id);
      t.mock.method(runner, 'isRunning', () => id === 'proot' && alive);
      t.mock.method(runner, 'kill', async () => { kills.push(id); if (id === 'proot') alive = false; });
    }
    eng.instances.set(ID, { instanceId: ID, appId: ID, sandbox: 'proot', runtimeSource: 'user', runtimeSettingsRev: 'r1', state: 'created', pid: 1, port: 4013, startedAt: new Date(), lastTransitionAt: new Date(0), inPool: false });
    eng.fsm.set(ID, 'created');
    await assert.rejects(w.mgr.start(ID), /Invalid lifecycle transition: created → creating/);
    const { sandbox, runtimeSource, runtimeSettingsRev } = eng.instances.get(ID);
    assert.deepEqual([sandbox, runtimeSource, runtimeSettingsRev], ['proot', 'user', 'r1']);
    await eng.stop(ID);
    assert.deepEqual([alive, [...new Set(kills)], eng.instances.has(ID)], [false, ['proot'], false]);
  });
}

test('a maintenance instance that can\'t be stopped is logged, after a setup and after an update; the outcome stays', async (t) => {
  const { runSetupHooks } = await import('../dist/setup/hooks.js');
  const { runInstanceUpdate } = await import('../dist/app-manager/instanceUpdate.js');
  const lines = [];
  t.mock.method(console, 'warn', (l) => { lines.push(l); });
  const session = { instanceId: 'a', callHook: async (h) => { if (h === 'onUpdate') throw new Error('no'); return { ok: true }; }, finish: async () => { throw new Error('the runtime is blocked'); } };
  const startMaintenance = async () => ({ ok: true, session });
  await runSetupHooks({ appId: 'a', manifest: { setup: { init: { hook: true } } }, userId: 'u', hook: { configDigest: DIGEST }, starter: { startMaintenance } });
  assert.deepEqual(lines, ['[setup] a: its maintenance instance could not be stopped: the runtime is blocked']);
  const log = [];
  const out = await runInstanceUpdate({ running: () => [{ instanceId: 'a' }], keepsRunning: () => false, drain: async () => {}, startMaintenance, start: async () => 'a', markPending() {}, log: (l) => log.push(l) },
    'a', { fromVersion: '1', toVersion: '2', switchCode: async () => {}, rollback: async () => {} });
  assert.equal(out.error.error, 'update-hook-failed');
  assert.ok(log.includes('a: its maintenance instance could not be stopped: the runtime is blocked'), log.join('\n'));
});
