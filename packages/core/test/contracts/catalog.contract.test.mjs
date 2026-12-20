// The catalog contract suite against the built-in `AppCatalogService`
// (stream D5) over temp-dir scopes with real manifest files and fake ports:
// no Valkey, no AppManager, no shell. The event sink is today's process-wide
// `OsEventBus`, read only through `onEvent`.
// Run via: node tools/run-tests.mjs --only=core

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { assertPlain, isolationGuard } from './harness.mjs';
import { memoryKvPort } from './fakes/memory-kvport.mjs';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppCatalogService } from '../../dist/catalog/index.js';
import { OsEventBus } from '../../dist/ipc/OsEventBus.js';
import { effectiveSourceMode, installRecordPath } from '../../dist/app-manager/contracts.js';
import { readOriginId } from '../../dist/app-manager/AppIdentity.js';
import { appSourceFingerprint } from '../../dist/app-hosts/sourceFingerprint.js';

const APP = 'com.example.notes';
const SYS = 'com.aura.terminal';

const ROOT = mkdtempSync(join(tmpdir(), 'aura-catalog-contract-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
let n = 0;

/** Known product gaps (cases run as todo): none since 8.B handed the catalog its KvPort. */
const gaps = {};

function fakes() {
  const base = join(ROOT, String(n++));
  const scopes = ['system', 'global', 'user'].map((id, priority) => {
    const def = { id, priority, appsDir: join(base, id, 'apps'), dataDir: join(base, id, 'data'), ...(id === 'system' ? { immutable: true } : {}) };
    mkdirSync(def.appsDir, { recursive: true });
    return def;
  });
  const at = (scopeId) => scopes.find((s) => s.id === scopeId);
  return {
    scopes,
    putApp: (scopeId, id, extra = {}) => {
      const dir = join(at(scopeId).appsDir, id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'app.manifest.json'), JSON.stringify({ id, name: id, version: '1.0.0', entrypoint: 'index.js', ...extra }));
    },
    dropApp: (scopeId, id) => rmSync(join(at(scopeId).appsDir, id), { recursive: true, force: true }),
  };
}

// The `catalog` contract suite (Phase 8 D5, D97 A4; plan §3.5), run over
// fakes only: scopes on temp dirs with real manifest files, fake ports
// (setup boundary, App Host services, projections). What the contract
// (core/src/catalog/types.ts) promises:
//
//   manifests          getManifests / getManifest; a higher scope shadows a lower one
//   projections        every reload rebuilds CatalogPorts.projections, all of them, in their order
//   effective manifest the setup boundary's view when there is one (read at call time), else the manifest
//   trusted copy       isTrustedSystemCopy only for the active system-scope copy, never by id alone (D29, D45, D68)
//   enable state       absent = enabled; only explicit `false` disables; getEnabledState is plain data for every app
//   reloadScopedApp    emits app:installed / app:removed (its mounts re-bound by their owner)
//
//   runCatalogContract(factory, fakes, { gaps, onEvent })
//     fakes()          fresh scopes per case: { scopes: ScopeDefinition[], putApp(scopeId, id, extra?), dropApp(scopeId, id) }
//     factory(ports, scopes)   AppCatalog & InstallationBinding over `ports` (CatalogPorts)
//
// State: `os:app-enabled` only, written through the catalog's storage port
// (CatalogPorts.kv, an in-memory KvPort here).
function runCatalogContract(factory, fakes, { gaps = {}, onEvent } = {}) {
  const guard = isolationGuard('catalog');
  // Registered here, not through harness `caseFactory`, so the runner attributes the cases to this file.
  const contractCase = (key, title, fn) => test(`[catalog contract] ${title}${gaps[key] ? ' (known product gap)' : ''}`, gaps[key] ? { todo: gaps[key] } : {}, fn);
  const setup = (over = {}) => {
    const f = fakes();
    const reloads = [];
    const ports = {
      setup: null,
      appHosts: () => { throw new Error('no App Host services in this case'); },
      projections: ['intents', 'keymap', 'interfaces'].map((name) => ({ name, reload: (all) => reloads.push([name, all.map((m) => m.id).sort()]) })),
      kv: memoryKvPort(),
    };
    // Descriptors, not a spread: a late-bound `setup` getter stays a getter.
    Object.defineProperties(ports, Object.getOwnPropertyDescriptors(over));
    return { f, ports, reloads, catalog: factory(ports, f.scopes) };
  };

  contractCase('manifests', 'manifests: a reloaded app is listed; a higher scope shadows a lower one; unknown is undefined', () => {
    const { f, catalog } = setup();
    f.putApp('global', APP, { version: '1.0.0' });
    catalog.reloadManifest(APP);
    assert.equal(catalog.getManifest(APP)?.scopeId, 'global');
    f.putApp('user', APP, { version: '2.0.0' });
    catalog.reloadManifest(APP);
    assert.equal(catalog.getManifest(APP)?.scopeId, 'user', 'the user copy shadows the global one');
    assert.deepEqual(catalog.getManifests().map((m) => m.id), [APP]);
    assert.equal(catalog.getManifest('com.example.nowhere'), undefined);
    assert.equal(catalog.sourceModeOf('com.example.nowhere'), null);
    assert.equal(catalog.installOriginOf('com.example.nowhere'), null);
  });

  contractCase('projections', 'projections: every reload rebuilds all of them, in their order, over every manifest', () => {
    const { f, catalog, reloads } = setup();
    f.putApp('user', APP);
    f.putApp('system', SYS);
    catalog.reloadManifest(APP);
    catalog.reloadManifest(SYS);
    assert.deepEqual(reloads, [
      ['intents', [APP]], ['keymap', [APP]], ['interfaces', [APP]],
      ['intents', [SYS, APP].sort()], ['keymap', [SYS, APP].sort()], ['interfaces', [SYS, APP].sort()],
    ]);
  });

  contractCase('effective', 'effectiveManifest: the setup boundary\'s view, read at call time; without one the manifest', () => {
    let setupPort = null;
    const asked = [];
    const { f, catalog } = setup({ get setup() { return setupPort; } });
    f.putApp('user', APP);
    catalog.reloadManifest(APP);
    assert.equal(catalog.effectiveManifest(APP), catalog.getManifest(APP), 'no setup boundary: the manifest itself');
    setupPort = { manifestView: (appId, base) => { asked.push(appId); return { ...base, permissions: ['profile.granted'] }; } };
    assert.deepEqual(catalog.effectiveManifest(APP).permissions, ['profile.granted'], 'bound late: the view');
    assert.deepEqual(asked, [APP]);
    assert.equal(catalog.effectiveManifest('com.example.nowhere'), undefined, 'not installed: never asks setup');
    assert.deepEqual(asked, [APP]);
  });

  contractCase('trusted', 'isTrustedSystemCopy: the active system copy only, never by id alone (D29, D45, D68)', () => {
    const { f, catalog } = setup();
    f.putApp('system', SYS);
    catalog.reloadManifest(SYS);
    assert.equal(catalog.isTrustedSystemCopy(SYS), true, 'the active system copy');
    f.putApp('user', SYS);
    catalog.reloadManifest(SYS);
    assert.equal(catalog.isTrustedSystemCopy(SYS), false, 'a same-id user copy that shadows it');
    f.dropApp('user', SYS);
    catalog.reloadManifest(SYS);
    assert.equal(catalog.isTrustedSystemCopy(SYS), true, 'unmasked again');
    assert.equal(catalog.isTrustedSystemCopy('com.example.nowhere'), false, 'no copy');
  });

  contractCase('enabled', 'enable state: absent is enabled, only explicit false disables; the map is plain data for every app', () => {
    const { f, catalog } = setup();
    f.putApp('user', APP);
    f.putApp('system', SYS);
    catalog.reloadManifest(APP);
    catalog.reloadManifest(SYS);
    assert.equal(catalog.isEnabled(APP), true, 'a new app is enabled');
    catalog.setEnabledState({ [APP]: false, [SYS]: true, 'com.example.gone': false });
    assert.equal(catalog.isEnabled(APP), false);
    assert.equal(catalog.isEnabled(SYS), true);
    const state = catalog.getEnabledState();
    assertPlain(state, 'getEnabledState');
    assert.deepEqual(state, { [APP]: false, [SYS]: true }, 'every known app, explicit');
  });

  contractCase('persisted', 'enable state: setEnabled / forgetEnabledState persist os:app-enabled through the catalog only', async () => {
    const { f, catalog, ports } = setup();
    f.putApp('user', APP);
    catalog.reloadManifest(APP);
    assert.deepEqual(await catalog.setEnabled(APP, false), { persisted: true });
    assert.deepEqual(await ports.kv.getValue('os', 'app-enabled'), { [APP]: false }, 'the whole map, explicit');
    // A fresh catalog over the same port reads it back (init's hydrate).
    const again = factory({ ...ports, kv: ports.kv }, f.scopes);
    again.reloadManifest(APP);
    await again.hydrateEnabledState();
    assert.equal(again.isEnabled(APP), false);
    await catalog.forgetEnabledState(APP);
    assert.deepEqual(await ports.kv.getValue('os', 'app-enabled'), {}, 'a removed app leaves the map');
    assert.deepEqual([...new Set(ports.kv.writes.map((w) => `${w.ns}:${w.key}`))], ['os:app-enabled'], 'only its own key');
  });

  if (onEvent) {
    contractCase('events', 'reloadScopedApp: app:installed for a landed app, app:removed for a gone one', () => {
      const { f, catalog } = setup();
      const seen = [];
      const off = onEvent((name, ev) => { if (ev.appId === APP) seen.push(name); });
      try {
        f.putApp('user', APP);
        catalog.reloadScopedApp(APP);
        f.dropApp('user', APP);
        catalog.reloadScopedApp(APP);
      } finally { off(); }
      assert.deepEqual(seen, ['app:installed', 'app:removed']);
      assert.equal(catalog.getManifest(APP), undefined);
    });
  }

  guard.finish();
}

runCatalogContract((ports, scopes) => new AppCatalogService({
  scopeRegistry: { getAll: () => scopes, getById: (id) => scopes.find((s) => s.id === id) },
  overlayAppsDir: join(ROOT, 'no-overlay'),
  installRecovery: null,
  pullCredential: null,
  sources: { effectiveSourceMode, installRecordPath, readOriginId, appSourceFingerprint, secret: async () => null },
  auth: () => { throw new Error('no auth services in the catalog contract'); },
  settleAdoptedSlots: async () => {},
  rebindMounts: () => {},
}, ports), fakes, {
  gaps,
  onEvent: (listener) => {
    const on = { installed: (ev) => listener('app:installed', ev), removed: (ev) => listener('app:removed', ev) };
    OsEventBus.on('app:installed', on.installed);
    OsEventBus.on('app:removed', on.removed);
    return () => { OsEventBus.off('app:installed', on.installed); OsEventBus.off('app:removed', on.removed); };
  },
});

// The mount leak (P1): the built-in catalog's mount bridges. An install or update re-binds the app's mounts; an
// uninstall or scope delete (NexusManager.uninstall / removeFromScope -> onAppChanged -> reloadScopedApp) releases
// them (MountManager removeTarget); a lower-scope copy that is unmasked is still installed, so it is re-bound.
test('reloadScopedApp: an uninstalled app releases every mount of it; an installed or unmasked one is re-bound', () => {
  const f = fakes();
  const calls = [];
  const catalog = new AppCatalogService({
    scopeRegistry: { getAll: () => f.scopes, getById: (id) => f.scopes.find((s) => s.id === id) },
    overlayAppsDir: join(ROOT, 'no-overlay'),
    installRecovery: null,
    pullCredential: null,
    sources: { effectiveSourceMode, installRecordPath, readOriginId, appSourceFingerprint, secret: async () => null },
    auth: () => { throw new Error('no auth services'); },
    settleAdoptedSlots: async () => {},
    rebindMounts: (id) => calls.push(['rebind', id]),
    releaseMountTarget: (id) => calls.push(['release', id]),
  }, { setup: null, appHosts: () => { throw new Error('no App Host services'); }, projections: [], kv: memoryKvPort() });
  f.putApp('global', APP);
  f.putApp('user', APP);
  catalog.reloadScopedApp(APP);
  f.dropApp('user', APP);
  catalog.reloadScopedApp(APP);   // the global copy is unmasked: still installed
  f.dropApp('global', APP);
  catalog.reloadScopedApp(APP);   // gone
  assert.deepEqual(calls, [['rebind', APP], ['rebind', APP], ['release', APP]]);
});
