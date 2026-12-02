// D131 (owner OD-2): the three transitional alpha system delegations stay exactly as narrow as the
// registry entries say (packages/core/src/security/options.ts, docs "System delegations (alpha)").
// A widening fails here first.
//
//   cd packages/shell && npx tsx --test test/system-delegations.test.ts
// @security-test inv.delegation.owner-ui
// @security-test inv.delegation.owner-agent
// @security-test inv.delegation.owner-api-key
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as core from '@aura/core';
import { Authorizer } from '@aura/core';
import { OWNER_UI_APPS, ownerUiApp } from '../server/gateway-identity.mjs';
import { actingUser } from '../src/lib/access/decide.ts';
import { isOwnerPrincipal, isTrustedOwnerAgent } from '../src/lib/access/identify.ts';

const entry = (id: string) => core.SECURITY_OPTIONS.find((o) => o.id === id);

test('D131: each delegation is a fixed registry entry naming D131 and its beta replacement', () => {
  for (const id of ['inv.delegation.owner-ui', 'inv.delegation.owner-agent', 'inv.delegation.owner-api-key']) {
    const o = entry(id);
    assert.ok(o, id);
    assert.equal(o.class, 'invariant', id);
    assert.equal(o.source, 'fixed', id);
    assert.ok(o.decisions?.includes('D131'), id);
    assert.match(o.phase, /beta replacement mandatory/, id);
  }
});

test('D131/D45 owner-ui: Settings, Nexus and the Terminal only; fixed routes; never the auth group', () => {
  assert.deepEqual(Object.keys(OWNER_UI_APPS).sort(), ['com.aura.nexus', 'com.aura.settings', 'com.aura.terminal']);
  assert.ok(Object.isFrozen(OWNER_UI_APPS));
  for (const [id, ui] of Object.entries(OWNER_UI_APPS) as [string, { groups: readonly string[]; routes: readonly string[] }][]) {
    assert.ok(Object.isFrozen(ui) && Object.isFrozen(ui.groups) && Object.isFrozen(ui.routes), id);
    assert.ok(!ui.groups.includes('auth'), `${id}: never the auth group`);
  }
  const terminal = ownerUiApp('com.aura.terminal')!;
  const nexus = ownerUiApp('com.aura.nexus')!;
  assert.deepEqual([...terminal.groups], [], 'the Terminal: only its picker routes');
  assert.deepEqual([...terminal.routes].sort(),
    ['/api/apps/[id]/instances', '/api/apps/[id]/start', '/api/instances/[instanceId]/activities']);
  assert.deepEqual([...nexus.groups].sort(), ['apps', 'nexus']);
  for (const id of ['com.example.app', 'com.aura.console', '__proto__', 'constructor']) assert.equal(ownerUiApp(id), null, id);
});

test('D131/D29 owner-agent: only the owner\'s own instance of the trusted system copy, by its own token', () => {
  const owner = core.ownerUserId();
  const instances: Record<string, { appId: string; owner?: string; inPool?: boolean }> = {
    't-owner': { appId: 'com.aura.terminal', owner },
    't-member': { appId: 'com.aura.terminal', owner: 'u-member' },
    't-pool': { appId: 'com.aura.terminal', inPool: true },
    'x-owner': { appId: 'com.example.app', owner },
  };
  const mgr = (system: boolean) => ({
    isTrustedSystemCopy: (id: string) => system && id === 'com.aura.terminal',
    getInstance: (id: string) => instances[id],
  });
  const p = (instanceId: string, extra: Record<string, unknown> = {}) => ({
    kind: 'instance', appId: instances[instanceId]!.appId, instanceId, verification: 'verified', ...extra,
  }) as unknown as core.InstancePrincipal;
  assert.equal(isTrustedOwnerAgent(p('t-owner'), mgr(true) as never), true);
  assert.equal(isTrustedOwnerAgent(p('t-owner'), mgr(false) as never), false, 'a clone or store copy');
  assert.equal(isTrustedOwnerAgent(p('t-owner'), null), false, 'no manager: never');
  assert.equal(isTrustedOwnerAgent(p('t-owner', { sidecar: 'db' }), mgr(true) as never), false, 'a sidecar');
  assert.equal(isTrustedOwnerAgent(p('t-owner', { delegation: { consumer: 'x' } }), mgr(true) as never), false, 'a delegated call');
  assert.equal(isTrustedOwnerAgent(p('t-owner', { userId: 'u-member' }), mgr(true) as never), false, 'acting for a member');
  assert.equal(isTrustedOwnerAgent(p('t-member'), mgr(true) as never), false, 'a member\'s Terminal');
  assert.equal(isTrustedOwnerAgent(p('t-pool'), mgr(true) as never), false, 'an unclaimed pool member');
  assert.equal(isTrustedOwnerAgent(p('x-owner'), mgr(true) as never), false, 'another app');
});

test('D131/D50 owner-api-key: acts for the owner\'s user, never at the owner level; only its scopes', async () => {
  const key = { kind: 'apiKey', keyId: 'k1', name: 'ci', scopes: ['system.notifications'], verification: 'verified' } as const;
  assert.equal(actingUser(key as never), core.ownerUserId());
  assert.equal(isOwnerPrincipal(key), false);
  const authorizer = new Authorizer({
    // The owner granted this key `notifications.popup` (and, pathologically, an admin action).
    grants: { get: async (s: { kind: string; id: string }, perm: string) => (s.kind === 'apiKey' && s.id === 'k1' && ['notifications.popup', 'admin.change'].includes(perm) ? {} : null) } as never,
    declared: () => undefined,
    appBinding: async () => ({ scope: undefined, installationId: null }),
  } as never);
  assert.equal((await authorizer.authorize(key as never, 'system.notifications')).allow, true, 'its scope');
  assert.equal((await authorizer.authorize(key as never, 'notifications.popup')).allow, true, 'a permission the owner granted to the key');
  assert.equal((await authorizer.authorize(key as never, 'notifications.locked')).allow, false, 'nothing else');
  assert.equal((await authorizer.authorize(key as never, 'admin.change')).allow, false, 'never admin.*, granted or not');
});
