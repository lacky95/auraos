// The facade delegation cases (Phase 8 D7, D97 §3.3): every public AppManager method (the
// facade-surface golden) reaches the module tools/arch/appmanager-plan.json assigns it, with its
// arguments unchanged, and answers that module's result; the coordinations (init, dispose,
// setEnabled, the interface views, the config values) call their modules as §3.3 says. The
// facade is built over recording fakes of its module handles (`new AppManager(modules)`): no
// module, no runtime, no Valkey.
// Run via: node tools/run-tests.mjs --only=core

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isolationGuard } from './harness.mjs';
import { AppManager } from '../../dist/app-manager/AppManager.js';

const guard = isolationGuard('facade');
const label = '[facade contract]';
const GOLDEN = JSON.parse(readFileSync(new URL('../golden/facade-surface.json', import.meta.url), 'utf8'));
const PLAN = JSON.parse(readFileSync(new URL('../../../../tools/arch/appmanager-plan.json', import.meta.url), 'utf8'));

/** The plan's module → the facade's handle. */
const HANDLE = {
  'app-manager': 'lifecycle', catalog: 'catalog', activities: 'activities', sessions: 'sessions', builds: 'builds',
  flight: 'flight', previews: 'previews', supervisor: 'supervisor', interfaces: 'interfaces',
};
/** The members whose module method has another name (§5 R1: the facade's interface writes over the writer and custom store). */
const TARGET = {
  registerInterface: 'interfaceWrites.register',
  unregisterInterface: 'interfaceWrites.unregister',
  saveCustomInterfaces: 'interfaceWrites.saveCustom',
};
/** Delegations of a void member (no `return`): the module's result is not passed on, as before the move. */
const VOID = new Set(['reloadManifest', 'reloadScopedApp', 'setEnabledState']);
/** Coordinations and config values, checked one by one below. */
const OWN_CASE = new Set(['init', 'dispose', 'setEnabled', 'listInterfaces', 'resolveInterface', 'getDataDir', 'rootDataDir']);

/** A facade over recording fakes: every handle answers any member path with a call record. */
function facade(results = {}) {
  const calls = [];
  const cache = new Map();
  const handle = (path) => {
    if (cache.has(path)) return cache.get(path);
    const p = new Proxy(function fake() {}, {
      apply(_t, _this, args) {
        const ret = path in results ? results[path](...args) : { from: path, n: calls.length };
        calls.push({ path, args, ret });
        return ret;
      },
      get(_t, prop) {
        if (prop === 'then' || typeof prop === 'symbol') return undefined;
        return handle(`${path}.${String(prop)}`);
      },
    });
    cache.set(path, p);
    return p;
  };
  const modules = {};
  for (const name of ['catalog', 'interfaces', 'interfaceWrites', 'builds', 'lifecycle',
    'setup', 'sessions', 'execBridge', 'rootGrants', 'activities', 'flight', 'previews', 'supervisor']) modules[name] = handle(name);
  return { mgr: new AppManager(modules), calls, modules };
}

const methods = GOLDEN.members.filter((m) => m.kind === 'method' && !OWN_CASE.has(m.name));

test(`${label} every public method has a plan module the facade holds a handle for`, () => {
  for (const m of methods) {
    const p = PLAN.public[m.name];
    assert.ok(p, `${m.name} is in the plan`);
    assert.ok(TARGET[m.name] || HANDLE[p.module], `${m.name}: module ${p.module} is a facade handle`);
  }
});

for (const m of methods) {
  test(`${label} ${m.name} delegates to ${TARGET[m.name] ?? `${HANDLE[PLAN.public[m.name]?.module]}.${m.name}`} with its arguments`, async () => {
    const { mgr, calls } = facade();
    const args = Array.from({ length: m.params }, (_, i) => ({ arg: i, of: m.name }));
    const ret = await mgr[m.name](...args);
    assert.equal(calls.length, 1, `one module call: ${calls.map((c) => c.path).join(', ')}`);
    const [call] = calls;
    assert.equal(call.path, TARGET[m.name] ?? `${HANDLE[PLAN.public[m.name].module]}.${m.name}`);
    assert.equal(call.args.length, args.length, 'every argument forwarded');
    args.forEach((a, i) => assert.equal(call.args[i], a, `argument ${i} unchanged`));
    if (VOID.has(m.name)) assert.equal(ret, undefined, 'void, as before');
    else assert.equal(ret, await call.ret, 'the module\'s result');
  });
}

test(`${label} setEnabled: the catalog flips the state; its callback is the supervisor's onEnabledChanged (D9 S4), nothing else`, async () => {
  for (const enabled of [false, true]) {
    const { mgr, calls } = facade({ 'catalog.setEnabled': () => ({ persisted: true }), 'supervisor.onEnabledChanged': () => undefined });
    assert.deepEqual(await mgr.setEnabled('a.b', enabled), { persisted: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, 'catalog.setEnabled');
    assert.deepEqual(calls[0].args.slice(0, 2), ['a.b', enabled]);
    assert.equal(typeof calls[0].args[2], 'function');
    await calls[0].args[2]();
    assert.deepEqual(calls.slice(1).map((c) => [c.path, ...c.args]), [['supervisor.onEnabledChanged', 'a.b', enabled]],
      'the facade decides nothing: no start, stop or refill of its own');
  }
});

test(`${label} listInterfaces / resolveInterface: the catalog view, upstream filled from the lifecycle for live entries`, () => {
  const { mgr, calls } = facade({
    'interfaces.list': () => [{ name: 'x', status: 'live', instanceId: 'i-1' }, { name: 'y', status: 'catalog' }],
    'interfaces.resolve': () => ({ name: 'x', status: 'live', instanceId: 'i-1' }),
    'lifecycle.getUpstreamUrl': () => ({ host: 'h', port: 1 }),
  });
  assert.deepEqual(mgr.listInterfaces({ kind: 'mcp' }), [{ name: 'x', status: 'live', instanceId: 'i-1', upstream: { host: 'h', port: 1 } }, { name: 'y', status: 'catalog' }]);
  assert.deepEqual(calls.map((c) => c.path), ['interfaces.list', 'lifecycle.getUpstreamUrl']);
  assert.deepEqual(mgr.resolveInterface('x').upstream, { host: 'h', port: 1 });
});

test(`${label} dispose: through the supervisor (the reconciler timer)`, () => {
  const { mgr, calls } = facade();
  mgr.dispose();
  assert.deepEqual(calls.map((c) => c.path), ['supervisor.dispose']);
});

test(`${label} getDataDir / rootDataDir: the catalog's scope registry's root data dir`, () => {
  const { mgr, calls } = facade({ 'catalog.getScopeRegistry': () => ({ getRootDataDir: () => '/data-under-test' }) });
  assert.equal(mgr.getDataDir(), '/data-under-test');
  assert.equal(mgr.rootDataDir, '/data-under-test');
  assert.deepEqual(calls.map((c) => c.path), ['catalog.getScopeRegistry', 'catalog.getScopeRegistry']);
});

test(`${label} init: the boot order as module calls (the boot-order golden, run)`, async () => {
  const { mgr, calls } = facade({ 'lifecycle.readRespawn': () => ['respawn-record'], 'catalog.registry.getAll': () => [] });
  await mgr.init();
  assert.deepEqual(calls.map((c) => c.path), [
    'lifecycle.ensureAppsDir',
    'catalog.hydrateEnabledState',
    'lifecycle.readRespawn',
    'builds.healToolchainShims',
    'lifecycle.probeMounts',
    'catalog.prepareAppHostGuard',
    'catalog.recoverInstalls',
    'catalog.registry.init',
    'catalog.refreshProjections',
    'catalog.registry.getAll',
    'lifecycle.bootAdopt',
    'catalog.migrateAppHosts',
    'catalog.migrateGrantInstallations',
    // D117 R4: the execution seal migration, before any start.
    'catalog.migrateExecutionSeals',
    'lifecycle.initializeRuntimeSettingsOnce',
    'lifecycle.migrateRuntimes',
    'lifecycle.migrateContext',
    'lifecycle.respawnFromRecord',
    'supervisor.startReconciler',
    'lifecycle.prePullAll',
    'supervisor.startPools',
    'setup.start',
    'supervisor.startServices',
  ]);
  assert.deepEqual(calls.find((c) => c.path === 'lifecycle.respawnFromRecord').args, [['respawn-record']], 'the record read before anything changed it');
});

test(`${label} the handles: the public fields are the modules' (stored, never built)`, () => {
  const { mgr, modules } = facade();
  assert.equal(mgr.registry, modules.catalog.registry);
  assert.equal(mgr.interfaces, modules.interfaces);
  assert.equal(mgr.intents, modules.activities.intents);
  assert.equal(mgr.setup, modules.setup);
  assert.equal(mgr.execBridge, modules.execBridge);
  assert.equal(mgr.rootGrants, modules.rootGrants);
  // §3.3: the module handles for new code (public, read-only), plus flight and the interface writes.
  for (const f of ['lifecycle', 'activities', 'catalog', 'supervisor', 'previews', 'builds', 'sessions', 'flight', 'interfaceWrites']) {
    assert.equal(mgr[f], modules[f], `${f}: the module handed in`);
  }
  for (const f of ['runtimes', 'runtimeSettings', 'permissions', 'tokens', 'providers', 'mounts', 'portExpose', 'osSidecars']) {
    assert.equal(mgr[f], modules.lifecycle[f], `${f}: the lifecycle's`);
  }
});

guard.finish();
