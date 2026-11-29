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
//   runCatalogContract(factory, fakes, { gaps })
//     fakes()          fresh scopes per case: { scopes: ScopeDefinition[], putApp(scopeId, id, extra?), dropApp(scopeId, id) }
//     factory(ports, scopes)   AppCatalog & InstallationBinding over `ports` (CatalogPorts)
//
// State: `os:app-enabled` only, written through the catalog (persistence has
// no KV port yet: a known seam gap, see `gaps`).

import assert from 'node:assert/strict';
import { assertPlain, caseFactory, isolationGuard } from '../harness.mjs';

const APP = 'com.example.notes';
const SYS = 'com.aura.terminal';

export function runCatalogContract(factory, fakes, { gaps = {}, onEvent } = {}) {
  const guard = isolationGuard('catalog');
  const contractCase = caseFactory('catalog', gaps);
  const setup = (over = {}) => {
    const f = fakes();
    const reloads = [];
    const ports = {
      setup: null,
      appHosts: () => { throw new Error('no App Host services in this case'); },
      projections: ['intents', 'keymap', 'interfaces'].map((name) => ({ name, reload: (all) => reloads.push([name, all.map((m) => m.id).sort()]) })),
      ...over,
    };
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

  contractCase('persisted', 'enable state: setEnabled / forgetEnabledState persist os:app-enabled through the catalog only', () => {
    assert.fail('the catalog persists through defaultKv(): no KvPort to observe yet');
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
