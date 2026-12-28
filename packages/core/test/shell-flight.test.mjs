// shell.flight (owner, 2026-12-23): `system.overlay` was declared but never
// checked. It is now `shell.flight`, privileged (requested in the manifest AND
// granted by the owner) and enforced where a flight starts (flight/tracker.ts); an old
// manifest still reads, and the apps that requested it at the rename keep it
// (one boot migration). GrantStore's side (stored grants of the old name, the
// one-time grant) is in auth.test.mjs, which needs Valkey. The tracker and the
// composition root's grant check run over fake ports; the catalog's boot
// migration runs against a small fake `this`.
//
//   pnpm --filter @aura/core test
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { AppCatalogService } from '../dist/catalog/AppCatalog.js';
import { createActivityService } from '../dist/activities/index.js';
import { createFlightTracker } from '../dist/flight/index.js';
import { flightPermission } from '../dist/system/compose.js';
import { PermissionManager, ENFORCED_PERMISSIONS } from '../dist/permissions/PermissionManager.js';
import {
  AppManifestSchema, BUILTIN_PERMISSIONS, LEGACY_MANIFEST_PERMISSIONS, normalizeManifestPermissions, legacyManifestPermissions,
} from '../dist/types/manifest.js';
import { fakePorts } from './contracts/activities/suite.mjs';
import {
  PRIVILEGED_PERMISSIONS, LEGACY_PERMISSION_ALIASES, FLIGHT_PERMISSION, canonicalPermission, isPrivilegedPermission,
} from '../dist/auth/GrantStore.js';

const base = { id: 'io.fly.app', name: 'Fly', version: '1.0.0', componentType: 'activity', activityMode: 'multi' };

test('one definition: shell.flight is built in, enforced and privileged; system.overlay is only an input alias', () => {
  assert.equal(FLIGHT_PERMISSION, 'shell.flight');
  assert.ok(BUILTIN_PERMISSIONS.includes('shell.flight'));
  assert.ok(!BUILTIN_PERMISSIONS.includes('system.overlay'), 'no second definition');
  assert.ok(ENFORCED_PERMISSIONS.includes('shell.flight'));
  assert.ok(!ENFORCED_PERMISSIONS.includes('system.overlay'));
  assert.ok(PRIVILEGED_PERMISSIONS.includes('shell.flight') && isPrivilegedPermission('shell.flight'), 'declaring it is not enough');
  assert.ok(!isPrivilegedPermission('system.overlay'));
  assert.deepEqual({ ...LEGACY_MANIFEST_PERMISSIONS }, { 'system.overlay': 'shell.flight' });
  assert.equal(LEGACY_PERMISSION_ALIASES['system.overlay'], 'shell.flight', 'GrantStore reads the same table');
  assert.equal(canonicalPermission('system.overlay'), 'shell.flight');
});

test('an old manifest: system.overlay is read as shell.flight (deduplicated, order kept), and reported as deprecated', () => {
  const old = AppManifestSchema.parse({ ...base, permissions: ['storage.read', 'system.overlay', 'system.notifications'] });
  assert.deepEqual(old.permissions, ['storage.read', 'shell.flight', 'system.notifications']);
  const both = AppManifestSchema.parse({ ...base, permissions: ['shell.flight', 'system.overlay'] });
  assert.deepEqual(both.permissions, ['shell.flight']);
  assert.deepEqual(AppManifestSchema.parse({ ...base }).permissions, [], 'the default is unchanged');
  assert.deepEqual(AppManifestSchema.parse({ ...base, permissions: ['shell.flight'] }).permissions, ['shell.flight']);
  assert.deepEqual(normalizeManifestPermissions('not-a-list'), 'not-a-list', 'the schema still refuses a non-list');
  assert.equal(AppManifestSchema.safeParse({ ...base, permissions: 'system.overlay' }).success, false);
  assert.deepEqual(legacyManifestPermissions({ permissions: ['system.overlay', 'shell.flight'] }), ['system.overlay']);
  assert.deepEqual(legacyManifestPermissions({ permissions: ['shell.flight'] }), []);
  assert.deepEqual(legacyManifestPermissions(null), []);
});

/** The flight tracker, its grant check and the catalog's migration over fakes: manifests, the owner's grants, installations. */
function fakeManager({ manifests, grants = {}, installations = {} }) {
  const registry = {
    getById: (id) => manifests.find((m) => m.id === id),
    getAll: () => manifests,
    getScopeId: (id) => manifests.find((m) => m.id === id)?.scopeId,
  };
  const audit = [];
  const granted = [];
  const fake = {
    registry,
    activities: new Map(),
    permissions: new PermissionManager(registry),
    appHostsReady: true,
    audit,
    granted,
    auth: () => ({
      grants: {
        get: async (s, p) => grants[`${s.kind}:${s.id}|${canonicalPermission(p)}`] ?? null,
        grantOnce: async (marker, permission, apps) => {
          granted.push({ marker, permission, apps });
          return { ran: true, granted: apps };
        },
      },
      audit: { record: async (e) => { audit.push(e); } },
    }),
    appGrantBinding: async (id) => ({ scope: registry.getScopeId(id), installationId: installations[id] ?? null }),
    installationIdOf: async (id) => installations[id] ?? null,
  };
  fake.opts = { auth: () => fake.auth() };
  fake.mayFly = flightPermission({ permissions: fake.permissions, grants: () => fake.auth().grants, binding: fake.appGrantBinding });
  const tracker = createFlightTracker({
    activities: {
      getActivity: (id) => fake.activities.get(id),
      getAllActivities: () => [...fake.activities.values()],
      setFlight: (id, flight) => {
        const a = fake.activities.get(id);
        if (!a) return false;
        a.presentation = flight ? 'flight' : 'window';
        a.flight = flight ?? undefined;
        return true;
      },
      setTitle: () => true,
    },
    catalog: { getManifest: registry.getById },
    grants: { mayFly: fake.mayFly },
  });
  fake.assertMayFly = tracker.assertMayFly;
  fake.takeOffActivity = tracker.takeOffActivity;
  fake.migrateFlightGrants = AppCatalogService.prototype.migrateFlightGrants.bind(fake);
  return fake;
}

const manifest = (id, permissions, extra = {}) => AppManifestSchema.parse({ ...base, id, permissions, ...extra });
const grant = (installationId, appScope = 'user') => ({ permission: 'shell.flight', scope: { kind: 'os' }, appScope, installationId, grantedAt: 1, grantedBy: { kind: 'system' } });

test('a flight is refused without the grant and allowed with it; declaring it alone is not enough', async () => {
  const m = fakeManager({
    manifests: [
      { ...manifest('io.granted.app', ['shell.flight']), scopeId: 'user' },
      { ...manifest('io.legacy.app', ['system.overlay']), scopeId: 'user' },
      { ...manifest('io.asks.app', ['shell.flight']), scopeId: 'user' },
      { ...manifest('io.none.app', []), scopeId: 'user' },
      { ...manifest('io.moved.app', ['shell.flight']), scopeId: 'user' },
    ],
    grants: {
      'app:io.granted.app|shell.flight': grant('inst-g'),
      'app:io.legacy.app|shell.flight': grant('inst-l'),
      'app:io.none.app|shell.flight': grant('inst-n'),
      'app:io.moved.app|shell.flight': grant('inst-old'),
    },
    installations: { 'io.granted.app': 'inst-g', 'io.legacy.app': 'inst-l', 'io.asks.app': 'inst-a', 'io.none.app': 'inst-n', 'io.moved.app': 'inst-new' },
  });
  assert.equal(await m.mayFly('io.granted.app'), true, 'requested and granted');
  assert.equal(await m.mayFly('io.legacy.app'), true, 'an old manifest with the grant');
  assert.equal(await m.mayFly('io.asks.app'), false, 'requested, not granted');
  assert.equal(await m.mayFly('io.none.app'), false, 'granted, not requested');
  assert.equal(await m.mayFly('io.moved.app'), false, 'granted to another installation (S1)');
  await assert.rejects(m.assertMayFly('io.asks.app', m.registry.getById('io.asks.app')), /shell\.flight/);
  await m.assertMayFly('io.granted.app', m.registry.getById('io.granted.app'));

  // Window → flight: refused (nothing changes), then allowed.
  for (const id of ['io.asks.app', 'io.granted.app']) {
    m.activities.set(`${id}-1#a1`, { activityId: `${id}-1#a1`, appId: id, parentInstanceId: `${id}-1`, path: '/', presentation: 'window' });
  }
  await assert.rejects(m.takeOffActivity('io.asks.app-1#a1', {}), /needs the shell\.flight permission/);
  assert.equal(m.activities.get('io.asks.app-1#a1').presentation, 'window');
  const f = await m.takeOffActivity('io.granted.app-1#a1', { rect: { x: 0, y: 0, w: 300, h: 200 } });
  assert.equal(m.activities.get('io.granted.app-1#a1').presentation, 'flight');
  assert.equal(f.mode, 'free');
  // The flight cap still applies after the grant (flight.maxPerApp default 1).
  m.activities.set('io.granted.app-1#a2', { activityId: 'io.granted.app-1#a2', appId: 'io.granted.app', parentInstanceId: 'io.granted.app-1', path: '/', presentation: 'window' });
  await assert.rejects(m.takeOffActivity('io.granted.app-1#a2', {}), /flight limit/);
});

test('two flights at once never exceed flight.maxPerApp: two takeoffs, and two opens through ActivityService', async () => {
  const id = 'io.granted.app';
  const m = fakeManager({
    manifests: [{ ...manifest(id, ['shell.flight']), scopeId: 'user' }],
    grants: { [`app:${id}|shell.flight`]: grant('inst-g') }, installations: { [id]: 'inst-g' },
  });
  for (const n of [1, 2]) m.activities.set(`${id}-1#a${n}`, { activityId: `${id}-1#a${n}`, appId: id, parentInstanceId: `${id}-1`, path: '/', presentation: 'window' });
  const outcome = (rs) => rs.map((r) => (r.status === 'fulfilled' ? 'ok' : r.reason.code)).sort();
  assert.deepEqual(outcome(await Promise.allSettled([1, 2].map((n) => m.takeOffActivity(`${id}-1#a${n}`, {})))), ['flight-limit', 'ok']);
  assert.equal([...m.activities.values()].filter((a) => a.presentation === 'flight').length, 1);

  const f = fakePorts(m.registry.getAll(), { running: [id] });
  const svc = createActivityService(f.ports);
  f.ports.flight = createFlightTracker({ activities: svc.flightPort, catalog: f.ports.catalog, grants: { mayFly: m.mayFly } });
  assert.deepEqual(outcome(await Promise.allSettled([1, 2].map(() => svc.openActivity(id, undefined, { flight: {} })))), ['flight-limit', 'ok']);
  assert.equal(svc.getAllActivities().length, 1);
});

test('an unreadable grant opens no flight (fail closed)', async () => {
  const m = fakeManager({ manifests: [{ ...manifest('io.granted.app', ['shell.flight']), scopeId: 'user' }], installations: { 'io.granted.app': 'i' } });
  m.auth = () => ({ grants: { get: async () => { throw new Error('valkey down'); } } });
  assert.equal(await m.mayFly('io.granted.app'), false);
});

test('boot migration: every installed app that requests flights (either name) gets the grant once, pinned and audited', async () => {
  const m = fakeManager({
    manifests: [
      { ...manifest('io.legacy.app', ['system.overlay']), scopeId: 'system' },
      { ...manifest('io.new.app', ['shell.flight']), scopeId: 'user' },
      { ...manifest('io.none.app', ['storage.read']), scopeId: 'user' },
      { ...manifest('io.orphan.app', ['shell.flight']), scopeId: 'global' },
    ],
    installations: { 'io.legacy.app': 'inst-l', 'io.new.app': 'inst-n', 'io.none.app': 'inst-x' },
  });
  await m.migrateFlightGrants();
  assert.equal(m.granted.length, 1);
  const [{ marker, permission, apps }] = m.granted;
  assert.equal(permission, 'shell.flight');
  assert.match(marker, /^shell\.flight-/);
  assert.deepEqual(apps, [
    { appId: 'io.legacy.app', appScope: 'system', installationId: 'inst-l' },
    { appId: 'io.new.app', appScope: 'user', installationId: 'inst-n' },
  ], 'not the app that does not request it, not the one without an installation');
  assert.deepEqual(m.audit.map((e) => [e.action, e.target, e.detail.installationId]), [
    ['grant.migrated', 'app:io.legacy.app', 'inst-l'], ['grant.migrated', 'app:io.new.app', 'inst-n'],
  ]);
  // Before the App Host migration: nothing, the next boot retries.
  const early = fakeManager({ manifests: [{ ...manifest('io.new.app', ['shell.flight']), scopeId: 'user' }], installations: { 'io.new.app': 'i' } });
  early.appHostsReady = false;
  await early.migrateFlightGrants();
  assert.equal(early.granted.length, 0);
});
