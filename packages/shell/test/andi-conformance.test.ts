// D141: ANDI, the Aura Native Desktop Interface. The contract against its language-neutral fixture; the conformance
// suite against the built-in default provider and a mock native host; negative tests (unknown capability, schema,
// no silent activation, the reserved andi-bridge door, failure isolation).
// @security-test inv.native-interfaces-fail-closed
// @security-test andi-bridge
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { securityOption } from '@aura/core';
import {
  ANDI_AVAILABILITIES, ANDI_CAPABILITIES, ANDI_CATEGORY_OF_CODE, ANDI_INTERFACE, ANDI_SCHEMAS, ANDI_UNAVAILABLE_REASONS, ANDI_VERSION,
  andiCapabilityStateProblems, type AndiCapabilityState, type AndiProvider, type AndiRequest,
} from '../src/lib/andi/contract.ts';
import { andiDescribe, andiRequest, defaultAndiProvider, selectAndiProvider } from '../src/lib/andi/provider.ts';

const fixture = (n: string) => JSON.parse(readFileSync(new URL(`./andi-conformance/fixtures/${n}`, import.meta.url), 'utf8'));
const contract = fixture('contract.json');

async function refusal(p: Promise<unknown> | (() => unknown)): Promise<{ status: number; body: { error: string; category?: string; policy?: string; message: string } }> {
  try { await (typeof p === 'function' ? p() : p); } catch (err) { return err as never; }
  return assert.fail('expected a refusal');
}

function mockHost(opts: { states?: AndiCapabilityState[]; answers?: Record<string, unknown>; throws?: boolean; calls?: AndiRequest[] } = {}): AndiProvider {
  const calls = opts.calls ?? [];
  return {
    descriptor: { id: 'test.andi.mock', version: '0.1.0', andi: 1, title: 'Mock native host' },
    async describe() { return { capabilities: opts.states ?? ANDI_CAPABILITIES.map((c) => ({ id: c.id, version: c.version, access: c.access, availability: 'available' as const })) }; },
    async request(r) {
      calls.push(r);
      if (opts.throws) throw new Error('/host/secret failed');
      const answers: Record<string, unknown> = opts.answers ?? { 'session.state': { state: 'active' }, 'appearance.hints': contract.valid['appearance.hints'].result };
      return answers[r.capability] ?? { ok: true };
    },
  };
}

test('ANDI contract equals its language-neutral fixture', () => {
  assert.equal(ANDI_INTERFACE, contract.interface);
  assert.equal(ANDI_VERSION, contract.version);
  assert.deepEqual([...ANDI_AVAILABILITIES], contract.availabilities);
  assert.deepEqual([...ANDI_UNAVAILABLE_REASONS], contract.unavailableReasons);
  assert.deepEqual(ANDI_CAPABILITIES.map((c) => ({ ...c })), contract.capabilities);
  assert.deepEqual({ ...ANDI_CATEGORY_OF_CODE }, contract.codes);
  assert.ok(Object.isFrozen(ANDI_CAPABILITIES));
});

test('ANDI schemas: the valid fixtures pass, the invalid ones fail, for every capability', () => {
  for (const c of ANDI_CAPABILITIES) {
    const s = ANDI_SCHEMAS[c.id]!;
    for (const [kind, v] of Object.entries(contract.valid[c.id])) assert.deepEqual((s as Record<string, (x: unknown) => string[]>)[kind]!(v), [], `${c.id} ${kind}`);
    for (const [kind, v] of Object.entries(contract.invalid[c.id])) assert.ok((s as Record<string, (x: unknown) => string[]>)[kind]!(v).length > 0, `${c.id} ${kind}`);
  }
});

for (const [name, make] of [['default', () => defaultAndiProvider()], ['mock host', () => mockHost()]] as const) {
  test(`ANDI conformance [${name}]: describe covers the catalogue with valid states; each capability answers per its state`, async () => {
    const provider = make();
    const d = await andiDescribe(provider);
    assert.deepEqual(d.capabilities.map((c) => c.id), contract.capabilities.map((c: { id: string }) => c.id));
    for (const s of d.capabilities) assert.deepEqual(andiCapabilityStateProblems(s), [], s.id);
    for (const s of d.capabilities) {
      const call = andiRequest(provider, { interface: 'andi', version: 1, capability: s.id, ...(contract.valid[s.id].params ? { params: contract.valid[s.id].params } : {}) });
      if (s.availability === 'available') await call;
      else assert.equal((await refusal(call)).body.error, 'andi-capability-unavailable', s.id);
    }
  });
}

test('ANDI default provider: describe is exactly the fixture (no host: every capability unavailable)', async () => {
  assert.deepEqual(await andiDescribe(defaultAndiProvider()), fixture('describe-default.json'));
});

test('ANDI fail closed: unknown capability, bad request, newer major, invalid params; the host never sees them', async () => {
  const calls: AndiRequest[] = [];
  const host = mockHost({ calls });
  const cases: Array<[unknown, string]> = [
    [{ interface: 'andi', version: 1, capability: 'window.move' }, 'andi-capability-unknown'],
    [{ interface: 'asi', version: 1, capability: 'session.state' }, 'andi-invalid-request'],
    [{ interface: 'andi', version: 2, capability: 'session.state' }, 'andi-unsupported-version'],
    [{ interface: 'andi', version: 1, capability: 'presentation.surface', params: { mode: 'maximized-over-everything' } }, 'andi-invalid-request'],
    [{ interface: 'andi', version: 1, capability: 'input.focus' }, 'andi-invalid-request'],
  ];
  for (const [req, code] of cases) {
    const r = await refusal(andiRequest(host, req as AndiRequest));
    assert.equal(r.body.error, code, JSON.stringify(req));
    assert.equal(r.body.category, contract.codes[code]);
  }
  assert.deepEqual(calls, []);
});

test('ANDI: a conditional or malformed state fails closed; an answer outside the schema is refused; a throwing host leaks nothing', async () => {
  const calls: AndiRequest[] = [];
  const host = mockHost({ calls, states: [
    { id: 'session.state', version: 1, access: 'read', availability: 'conditional', reason: 'temporarily-unavailable', prerequisites: ['unlocked'] },
    { id: 'input.focus', version: 1, access: 'read', availability: 'available' },
    { id: 'appearance.hints', version: 1, access: 'read', availability: 'available' },
  ], answers: { 'appearance.hints': contract.invalid['appearance.hints'].result } });
  assert.equal((await refusal(andiRequest(host, { interface: 'andi', version: 1, capability: 'session.state' }))).body.error, 'andi-capability-conditional');
  assert.equal((await refusal(andiRequest(host, { interface: 'andi', version: 1, capability: 'input.focus', params: { to: 'host' } }))).body.error, 'andi-capability-unavailable',
    'a host cannot downgrade a control capability to read');
  assert.equal((await refusal(andiRequest(host, { interface: 'andi', version: 1, capability: 'appearance.hints' }))).body.error, 'andi-provider-failed');
  const r = await refusal(andiRequest(mockHost({ throws: true }), { interface: 'andi', version: 1, capability: 'session.state' }));
  assert.equal(r.body.error, 'andi-provider-failed');
  assert.doesNotMatch(JSON.stringify(r.body), /secret/);
});

test('ANDI no silent activation: only the default provider runs while the reserved andi-bridge door is off', async () => {
  const o = securityOption('andi-bridge')!;
  assert.deepEqual([o.source, o.default], ['reserved', 'off']);
  assert.equal(selectAndiProvider().descriptor.id, 'aura.andi.default');
  for (const policy of [undefined, 'off', true, 'enabled']) {
    const r = await refusal(() => selectAndiProvider(mockHost(), policy));
    assert.deepEqual([r.status, r.body.error, r.body.policy], [403, 'andi-provider-not-allowed', 'andi-bridge'], String(policy));
  }
  const newer = mockHost(); (newer.descriptor as { andi: number }).andi = 2;
  assert.equal((await refusal(() => selectAndiProvider(newer, 'on'))).body.error, 'andi-unsupported-version');
});
