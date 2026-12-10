// The rules ANDI and ASI share as two independent, transport-neutral leaf
// contracts (Aura Native milestone 1): the version and request rules a
// provider applies before it looks at a target, the exhaustive code -> category
// table, the shape checks a client applies to a `describe` answer, JSON round
// trips, and that the contract files stay leaves independent of each other.
// Not a test file itself: `andi-contract.test.mjs` and `asi-contract.test.mjs`
// run it with their contract.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CORE = join(dirname(fileURLToPath(import.meta.url)), '..');

const CODES = ['unauthorized-caller', 'unknown-target', 'unsupported-version', 'unsupported-interface', 'unsupported-operation', 'provider-unavailable', 'invalid-request'];

export function interfaceContractSuite(c) {
test(`${c.name}: version, interface name, the version-1 operations`, () => {
  assert.equal(c.VERSION, c.MAX);
  assert.equal(c.IFACE, c.name);
  assert.deepEqual([...c.OPS].slice(0, 2), ['describe', c.info]);
  assert.equal(c.CAPS[0], c.info);
});

test(`${c.name}: every refusal code has exactly one category`, () => {
  assert.deepEqual(Object.keys(c.CAT).sort(), [...CODES, ...(c.extraCodes ?? [])].sort());
  assert.equal(c.CAT['unauthorized-caller'], 'permission-denied');
  assert.equal(c.CAT['unknown-target'], 'not-found');
  assert.equal(c.CAT['provider-unavailable'], 'unavailable');
  assert.equal(c.CAT['invalid-request'], 'invalid');
  for (const code of ['unsupported-version', 'unsupported-interface', 'unsupported-operation']) assert.equal(c.CAT[code], 'unsupported');
  assert.ok(Object.isFrozen(c.CAT));
});

test(`${c.name}: well-formed requests pass; describe needs no target`, () => {
  assert.equal(c.refusal({ interface: c.name, version: 1, operation: 'describe' }), null);
  assert.equal(c.refusal({ interface: c.name, version: 1, operation: c.info, target: 't1' }), null);
});

test(`${c.name}: malformed or foreign requests are refused with stable codes`, () => {
  const code = (v) => c.refusal(v)?.code;
  assert.equal(code(null), 'invalid-request');
  assert.equal(code([]), 'invalid-request');
  assert.equal(code('describe'), 'invalid-request');
  assert.equal(code({ interface: c.name === 'andi' ? 'asi' : 'andi', version: 1, operation: 'describe' }), 'unsupported-interface');
  assert.equal(code({ interface: 'ari', version: 1, operation: 'describe' }), 'unsupported-interface');
  assert.equal(code({ interface: c.name, version: '1', operation: 'describe' }), 'invalid-request');
  assert.equal(code({ interface: c.name, version: c.MAX + 1, operation: 'describe' }), 'unsupported-version');
  assert.equal(code({ interface: c.name, version: 0, operation: 'describe' }), 'unsupported-version');
  assert.equal(code({ interface: c.name, version: 1, operation: 'reboot' }), 'unsupported-operation');
  assert.equal(code({ interface: c.name, version: 1 }), 'invalid-request');
  assert.equal(code({ interface: c.name, version: 1, operation: c.info }), 'invalid-request', 'non-describe operations name a target');
  assert.equal(code({ interface: c.name, version: 1, operation: c.info, target: '' }), 'invalid-request');
  assert.equal(code({ interface: c.name, version: 1, operation: c.info, target: 7 }), 'invalid-request');
  const r = c.refusal({ interface: c.name, version: 9, operation: 'describe' });
  assert.equal(r.category, 'unsupported');
  assert.equal(typeof r.message, 'string');
});

test(`${c.name}: describe answers are checked for shape and survive a JSON round trip`, () => {
  const good = {
    interface: c.name, version: 1,
    provider: { id: `aura-native.test-${c.name}`, version: '0.1.0', title: 'Test' },
    capabilities: Object.fromEntries(c.CAPS.map((k) => [k, 'supported'])),
    target: { id: 'abc', kind: c.kind, label: 'this machine' },
  };
  const read = c.describe(JSON.parse(JSON.stringify(good)));
  if (c.name === 'andi') assert.deepEqual(read, good);
  else assert.deepEqual(read, { ...good, modules: ['os'], operations: { 'os.info': 'available' } }, 'a version-1 answer is read into the ASI 2 view too');
  assert.equal(c.describe(null), null);
  assert.equal(c.describe({ ...good, interface: 'x' }), null);
  assert.equal(c.describe({ ...good, target: { ...good.target, kind: c.kind === 'os-instance' ? 'desktop-session' : 'os-instance' } }), null, 'a target of the other interface is not accepted');
  assert.equal(c.describe({ ...good, capabilities: {} }), null, 'the version-1 capability is required');
  assert.equal(c.describe({ ...good, capabilities: { [c.info]: 'yes' } }), null);
  assert.equal(c.describe({ ...good, provider: { id: 'x' } }), null);
});

test(`${c.name}: provider refusals are read by code; the category comes from the contract`, () => {
  assert.deepEqual(c.asRefusal({ code: 'unknown-target', category: 'whatever', message: 'm' }), { code: 'unknown-target', category: 'not-found', message: 'm' });
  assert.equal(c.asRefusal({ code: 'made-up', message: 'm' }), null);
  assert.equal(c.asRefusal('unauthorized-caller'), null);
});

test(`${c.name}: the contract files are leaves and independent of the other interfaces`, () => {
  const dir = join(CORE, 'src', c.name);
  const files = readdirSync(dir).filter((f) => f.endsWith('.ts'));
  assert.ok(files.includes(`${c.name}.ts`));
  for (const f of files) {
    const src = readFileSync(join(dir, f), 'utf8');
    const specs = [...src.matchAll(/^\s*(?:import|export)\b[^;]*?from\s*'([^']+)'/gm)].map((m) => m[1]);
    for (const s of specs) assert.match(s, /^\.\/[\w-]+\.js$/, `${f}: imports only files of its own folder (${s})`);
    assert.doesNotMatch(src, /^\s*import\s*['"(]/m, `${f}: no side-effect or dynamic imports`);
    const other = c.name === 'andi' ? /\bASI_|\bAsi[A-Z]/ : /\bADI_|\bAndi[A-Z]/;
    assert.doesNotMatch(src, other, f);
    assert.doesNotMatch(src, /\bRuntime(Module|Descriptor|Refusal)\b/, f);
  }
});
}
