// The ASI conformance kit (D141): one suite every provider passes behind the kernel's AsiService, driven by the
// language-neutral fixtures. A provider that is not TypeScript checks itself against the same fixtures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AsiService, SYSTEM_PRINCIPAL, asiCapabilityStateProblems, asiDescriptorProblems, ASI_VERSION } from '../../dist/index.js';

export const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
/** An authorizer that allows everything: conformance is about the provider, not authorization (asi-security tests that). */
export const allowAll = { async authorize() { return { allow: true, reason: 'conformance' }; } };

export async function refusal(p) {
  try { await p; } catch (err) { return { status: err.status, body: err.body }; }
  assert.fail('expected a refusal');
}

export function describeAsiProvider(name, make) {
  const contract = fixture('contract.json');
  test(`ASI conformance [${name}]: descriptor and major`, () => {
    const p = make();
    assert.deepEqual(asiDescriptorProblems(p.descriptor), []);
    assert.ok(p.descriptor.asi <= ASI_VERSION);
  });

  test(`ASI conformance [${name}]: describe covers the whole catalogue, valid states only, in order`, async () => {
    const d = await new AsiService({ provider: make(), authorizer: allowAll }).describe();
    assert.equal(d.interface, 'asi');
    assert.equal(d.version, contract.version);
    assert.deepEqual(d.capabilities.map((c) => c.id), contract.capabilities.map((c) => c.id));
    for (const s of d.capabilities) {
      assert.deepEqual(asiCapabilityStateProblems(s), [], s.id);
      const def = contract.capabilities.find((c) => c.id === s.id);
      assert.equal(s.access, def.access);
      assert.equal(s.scope, def.scope);
      if (def.reserved) assert.deepEqual([s.availability, s.reason], ['unavailable', 'reserved'], `${s.id} is reserved: always unavailable`);
    }
    assert.equal(d.target.kind, 'host');
    assert.ok(d.target.id);
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(d)), 'plain data');
  });

  test(`ASI conformance [${name}]: the shared refusals`, async () => {
    const svc = new AsiService({ provider: make(), authorizer: allowAll });
    const target = (await svc.describe()).target.id;
    for (const c of fixture('requests.json').cases) {
      const r = await refusal(svc.invoke(SYSTEM_PRINCIPAL, { ...c.request, target: c.request.target ?? target }));
      assert.equal(r.body.error, c.error, c.name);
      assert.equal(r.body.category, contract.codes[c.error], c.name);
      assert.equal(typeof r.body.message, 'string', c.name);
    }
  });

  test(`ASI conformance [${name}]: each read capability answers per its state`, async () => {
    const svc = new AsiService({ provider: make(), authorizer: allowAll });
    const d = await svc.describe();
    for (const s of d.capabilities.filter((x) => x.access === 'read')) {
      const call = svc.invoke(SYSTEM_PRINCIPAL, { interface: 'asi', version: 1, capability: s.id, target: d.target.id });
      if (s.availability === 'available') {
        const result = await call;
        const shape = contract.results[s.id];
        for (const k of shape.required) assert.equal(typeof result[k], 'string', `${s.id}.${k}`);
        for (const k of Object.keys(result)) assert.ok([...shape.required, ...shape.optional].includes(k), `${s.id}: unknown field ${k}`);
      } else {
        const r = await refusal(call);
        const want = s.reason === 'reserved' ? 'asi-capability-reserved' : s.availability === 'conditional' ? 'asi-capability-conditional' : 'asi-capability-unavailable';
        assert.equal(r.body.error, want, s.id);
      }
    }
  });
}
