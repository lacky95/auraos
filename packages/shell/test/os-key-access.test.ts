// D117.4 (owner OD4, X16): an app reads only the os keys named for it. Security configuration and
// state and every unknown os key are refused; system-app exceptions are per key and only for the
// active system copy; the owner and the trusted owner agents read every key.
// @security-test inv.security-state-not-app-readable
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { osKeyRefusal } from '../src/lib/osKeyAccess.ts';
import { OS_KV_APP_READ_KEYS, OS_KV_EVENT_KEYS, OS_KV_SYSTEM_APP_READ_KEYS, osKvReadAllowed } from '../src/lib/access/kvAccess.ts';

const SECURITY_STATE = ['lockscreen', 'notifications', 'app-enabled', 'nexus', 'sidecars', 'interfaces', 'no-such-key', 'session'];

const mgr = (systemApps: string[]) => ({
  isTrustedSystemCopy: (appId: string) => systemApps.includes(appId),
  getInstance: (id: string) => ({ instanceId: id, appId: id.split('#')[0], owner: 'default' }) as never,
});
const instance = (appId: string) => ({ access: { principal: { kind: 'instance', appId, instanceId: `${appId}#1`, verification: 'verified' } } }) as never;
const status = (r: Response | null) => r?.status ?? 200;

test('an ordinary app reads the desktop preferences, never security state or an unknown key', async () => {
  const m = mgr(['com.aura.settings']);
  for (const k of OS_KV_APP_READ_KEYS) assert.equal(status(osKeyRefusal('os', k, instance('com.acme.notes'), m)), 200, k);
  for (const k of SECURITY_STATE) {
    const r = osKeyRefusal('os', k, instance('com.acme.notes'), m);
    assert.equal(status(r), 403, k);
    const body = await r!.json() as { error: string; message: string };
    assert.equal(body.error, 'os-key-not-readable');
    assert.ok(!body.message.includes('com.aura.settings'), 'the refusal names no exception');
  }
  assert.equal(osKeyRefusal('app/com.acme.notes', 'lockscreen', instance('com.acme.notes'), m), null, 'not the os namespace');
});

test('system-app exceptions are per key and only for the active system copy', () => {
  const m = mgr(['com.aura.settings', 'com.aura.aurashelld']);
  assert.equal(status(osKeyRefusal('os', 'lockscreen', instance('com.aura.settings'), m)), 200);
  assert.equal(status(osKeyRefusal('os', 'notifications', instance('com.aura.settings'), m)), 200);
  assert.equal(status(osKeyRefusal('os', 'nexus', instance('com.aura.settings'), m)), 403, 'no blanket exemption');
  assert.equal(status(osKeyRefusal('os', 'app-enabled', instance('com.aura.settings'), m)), 403);
  // The same id installed in another scope (a store install, `aura dev`) is an ordinary app.
  assert.equal(status(osKeyRefusal('os', 'lockscreen', instance('com.aura.settings'), mgr([]))), 403);
  // No wildcard and no exception for the os security records themselves.
  for (const [app, keys] of Object.entries(OS_KV_SYSTEM_APP_READ_KEYS)) {
    for (const k of keys) {
      assert.ok(!k.includes('*'), `${app}: ${k}`);
      assert.ok(!['nexus', 'app-enabled', 'sidecars'].includes(k), `${app}: ${k}`);
    }
  }
  assert.equal(osKvReadAllowed('lockscreen', 'com.acme.notes', true), false, 'a system copy of an app without exceptions');
});

test('the owner (also through an app) and the trusted owner agents are not limited; an unverified call is the gate\'s', () => {
  const m = mgr(['com.aura.terminal']);
  const owner = { access: { principal: { kind: 'user', userId: 'default', through: { appId: 'com.acme.notes', instanceId: 'com.acme.notes#1' } } } } as never;
  assert.equal(osKeyRefusal('os', 'lockscreen', owner, m), null);
  assert.equal(osKeyRefusal('os', 'nexus', instance('com.aura.terminal'), m), null, 'D29 trusted owner agent');
  assert.equal(status(osKeyRefusal('os', 'nexus', instance('com.aura.terminal'), mgr([]))), 403, 'a non-system Terminal copy is an ordinary app');
});

test('the event view never carries a key an app may not read', () => {
  for (const k of OS_KV_EVENT_KEYS) assert.ok(OS_KV_APP_READ_KEYS.has(k), k);
});

test('D112: a delegated call reads what its trusted provider may (aurashelld: workspaces), nothing more; a direct consumer read stays refused', () => {
  const m = mgr(['com.aura.aurashelld']);
  const delegated = (provider: string) => ({ access: { principal: {
    kind: 'instance', appId: 'com.acme.chat', instanceId: 'com.acme.chat#1', verification: 'verified',
    delegation: { provider, providerInstanceId: `${provider}#1`, permission: `interface.use:${provider}/shell`, operation: 'tools/call:list_windows' },
  } } }) as never;
  assert.equal(status(osKeyRefusal('os', 'workspaces', delegated('com.aura.aurashelld'), m)), 200, 'the provider\'s exception');
  assert.equal(status(osKeyRefusal('os', 'session', delegated('com.aura.aurashelld'), m)), 403, 'not one the provider may read');
  assert.equal(status(osKeyRefusal('os', 'nexus', delegated('com.aura.aurashelld'), m)), 403);
  assert.equal(status(osKeyRefusal('os', 'workspaces', delegated('com.aura.aurashelld'), mgr([]))), 403, 'only through the trusted system copy');
  assert.equal(status(osKeyRefusal('os', 'workspaces', delegated('com.acme.other'), m)), 403, 'a provider without the exception');
  assert.equal(status(osKeyRefusal('os', 'workspaces', instance('com.acme.chat'), m)), 403, 'the consumer by its own token');
});
