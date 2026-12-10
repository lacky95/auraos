// D141: ASI negative and security tests. Authorization goes through the existing Authorizer (no new permission
// system, no tickets); nothing activates native execution or system control silently; an unknown, reserved,
// unavailable or conditional capability fails closed; a provider cannot escalate a capability.
// @security-test inv.native-interfaces-fail-closed
// @security-test asi-provider
// Run via: node tools/run-tests.mjs --only=core
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allowAll, refusal } from './asi-conformance/kit.mjs';
import { mockAsiProvider } from './asi-conformance/mock.mjs';
import {
  ASI_CAPABILITIES, AsiService, Authorizer, SYSTEM_PRINCIPAL, asiAction, defaultAsiProvider, securityOption, selectAsiProvider,
} from '../dist/index.js';

const INFO = { interface: 'asi', version: 1, capability: 'system.info', target: 'mock-host' };
const everyAction = ASI_CAPABILITIES.map((c) => asiAction(c.id));
// The real Authorizer with the most generous inputs possible: the app declares every ASI action, the grant store
// holds a grant for anything, the API key carries every ASI action as a scope.
const authorizer = new Authorizer({
  grants: { async get() { return { permission: 'any' }; } },
  declared: () => [...everyAction],
  appBinding: async () => ({ scope: 'user', installationId: 'inst-1' }),
  localSystemId: () => 'sys-local',
});
const PRINCIPALS = {
  instance: { kind: 'instance', appId: 'com.example.app', instanceId: 'com.example.app-1', verification: 'verified' },
  apiKey: { kind: 'apiKey', keyId: 'k1', name: 'k', scopes: [...everyAction], verification: 'verified' },
  owner: { kind: 'user', userId: 'default', role: 'owner', sessionId: '0123456789abcdef', verification: 'verified' },
  anonymous: { kind: 'anonymous', verification: 'unverified' },
  forgedSystem: { kind: 'system' },
};

test('authorization: every non-system principal is refused through the Authorizer, before the provider is reached', async () => {
  const calls = [];
  const svc = new AsiService({ provider: mockAsiProvider({ calls }), authorizer });
  for (const [name, p] of Object.entries(PRINCIPALS)) {
    const r = await refusal(svc.invoke(p, INFO));
    assert.equal(r.body.error, 'asi-not-authorized', name);
    assert.equal(r.status, 403, name);
    assert.equal(r.body.category, 'not-grantable', `${name}: nobody can grant an ASI action in this release`);
  }
  assert.deepEqual(calls, [], 'the provider never saw a refused call');
  assert.deepEqual(await svc.invoke(SYSTEM_PRINCIPAL, INFO), { osFamily: 'test-family', osName: 'Test OS', osVersion: '1', architecture: 'test-arch' },
    'the in-process system principal reaches an available read capability');
});

test('authorization: the service asks the authorizer for exactly admin.asi.<id>, and a refusal stops it', async () => {
  const asked = [];
  const calls = [];
  const deny = { async authorize(_p, action) { asked.push(action); return { allow: false, reason: 'no', missing: 'grant' }; } };
  const r = await refusal(new AsiService({ provider: mockAsiProvider({ calls }), authorizer: deny }).invoke(PRINCIPALS.instance, INFO));
  assert.deepEqual(asked, ['admin.asi.system.info']);
  assert.equal(r.body.category, 'missing-permission');
  assert.deepEqual(calls, []);
});

test('fail closed: unknown and reserved capabilities are refused before authorization, whatever the provider claims', async () => {
  const asked = [];
  const calls = [];
  const spy = { async authorize(_p, a) { asked.push(a); return { allow: true, reason: 'x' }; } };
  const svc = new AsiService({ provider: mockAsiProvider({ calls, states: [
    { id: 'system.secret', version: 1, access: 'read', scope: 'system', availability: 'available' },
    { id: 'system.power', version: 1, access: 'control', scope: 'system', availability: 'available' },
    { id: 'host-network.status', version: 1, access: 'read', scope: 'system', availability: 'available' },
    { id: 'host-storage.status', version: 1, access: 'read', scope: 'system', availability: 'available' },
  ] }), authorizer: spy });
  const d = await svc.describe();
  assert.ok(!d.capabilities.some((c) => c.id === 'system.secret'), 'an unknown capability is dropped from discovery');
  for (const id of ['system.power', 'host-network.status', 'host-storage.status']) {
    assert.deepEqual(d.capabilities.find((c) => c.id === id),
      { id, version: 1, access: id === 'system.power' ? 'control' : 'read', scope: 'system', availability: 'unavailable', reason: 'reserved' }, id);
    const r = await refusal(svc.invoke(SYSTEM_PRINCIPAL, { ...INFO, capability: id }));
    assert.equal(r.body.error, 'asi-capability-reserved', id);
  }
  assert.equal((await refusal(svc.invoke(SYSTEM_PRINCIPAL, { ...INFO, capability: 'system.secret' }))).body.error, 'asi-capability-unknown');
  assert.deepEqual(asked, [], 'never authorized: refused first');
  assert.deepEqual(calls, [], 'no system control and no unknown capability reached the provider');
});

test('no escalation: a provider cannot change a capability\'s access or scope, or mark a reserved one available', async () => {
  const calls = [];
  const svc = new AsiService({ provider: mockAsiProvider({ calls, states: [
    { id: 'system.info', version: 1, access: 'control', scope: 'user', availability: 'available' },
    { id: 'system.power', version: 1, access: 'read', scope: 'system', availability: 'available' },
  ] }), authorizer: allowAll });
  const d = await svc.describe();
  assert.deepEqual(d.capabilities.find((c) => c.id === 'system.info'), { id: 'system.info', version: 1, access: 'read', scope: 'system', availability: 'unavailable', reason: 'not-implemented' });
  assert.equal(d.capabilities.find((c) => c.id === 'system.power').reason, 'reserved');
  assert.equal((await refusal(svc.invoke(SYSTEM_PRINCIPAL, INFO))).body.error, 'asi-capability-unavailable');
  assert.equal((await refusal(svc.invoke(SYSTEM_PRINCIPAL, { ...INFO, capability: 'system.power' }))).body.error, 'asi-capability-reserved');
  assert.deepEqual(calls, []);
});

test('no silent activation: the default provider integrates nothing, and another provider is refused under the registry', async () => {
  const d = defaultAsiProvider();
  assert.ok((await d.describe()).capabilities.every((c) => c.availability === 'unavailable'));
  assert.equal((await refusal(d.invoke({ ...INFO, target: 'local' }))).body.error, 'asi-capability-unavailable', 'even called directly');
  assert.equal(selectAsiProvider().descriptor.id, 'aura.asi.default');
  const opt = securityOption('asi-provider');
  assert.deepEqual([opt.source, opt.default, [...opt.values]], ['reserved', 'built-in-only', ['built-in-only']]);
  const r = await refusal(Promise.resolve().then(() => selectAsiProvider(mockAsiProvider())));
  assert.deepEqual([r.status, r.body.error, r.body.policy], [403, 'asi-provider-not-allowed', 'asi-provider']);
  for (const v of [undefined, 'on', true, 'built-in-only']) {
    assert.equal((await refusal(Promise.resolve().then(() => selectAsiProvider(mockAsiProvider(), v)))).body.error, 'asi-provider-not-allowed', String(v));
  }
});

test('version: a provider or request for a newer ASI major is refused (refuseUnknownMajor)', async () => {
  const p = mockAsiProvider(); p.descriptor.asi = 2;
  assert.equal((await refusal(Promise.resolve().then(() => selectAsiProvider(p, 'external')))).body.error, 'asi-unsupported-version');
  assert.equal((await refusal(new AsiService({ provider: mockAsiProvider(), authorizer: allowAll }).invoke(SYSTEM_PRINCIPAL, { ...INFO, version: 2 }))).body.error, 'asi-unsupported-version');
});

test('failure isolation: a provider that throws or describes nothing leaks nothing and fails closed', async () => {
  const svc = new AsiService({ provider: mockAsiProvider({ throwOn: 'system.info' }), authorizer: allowAll });
  const r = await refusal(svc.invoke(SYSTEM_PRINCIPAL, INFO));
  assert.equal(r.body.error, 'asi-provider-failed');
  assert.doesNotMatch(JSON.stringify(r.body), /secret|host\/path/, 'no provider internals in the refusal');
  const broken = { descriptor: mockAsiProvider().descriptor, async describe() { throw new Error('down'); }, async invoke() { assert.fail('reached'); } };
  const d = await new AsiService({ provider: broken, authorizer: allowAll }).describe();
  assert.ok(d.capabilities.every((c) => c.availability === 'unavailable'));
  assert.equal((await refusal(new AsiService({ provider: broken, authorizer: allowAll }).invoke(SYSTEM_PRINCIPAL, { ...INFO, target: 'local' }))).body.error, 'asi-capability-unavailable');
});

test('registry: the D141 doors are reserved and closed; the invariant is fixed', () => {
  for (const id of ['andi-bridge', 'native-host-bridge', 'remote-provider-enrollment', 'host-account-identity', 'native-app-launch', 'decision-tickets']) {
    const o = securityOption(id);
    assert.deepEqual([o.source, o.default, [...o.values], o.secure], ['reserved', 'off', ['off'], 'off'], id);
  }
  const inv = securityOption('inv.native-interfaces-fail-closed');
  assert.deepEqual([inv.class, inv.source, inv.default], ['invariant', 'fixed', true]);
});
