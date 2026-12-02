// The ADI and ASI contracts (Aura Native milestone 1): two independent,
// transport-neutral leaf contracts for desktop and operating-system
// integration. Covers the version and request rules a provider applies before
// it looks at a target, the exhaustive code -> category tables, the shape
// checks a client applies to a `describe` answer, JSON round-trips, and that
// the two contracts stay independent of each other.
// Run via: node tools/run-tests.mjs --only=core

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as adi from '../dist/adi/adi.js';
import * as asi from '../dist/asi/asi.js';

const HERE = dirname(fileURLToPath(import.meta.url));

const CONTRACTS = [
  {
    name: 'adi', m: adi, VERSION: adi.ADI_VERSION, IFACE: adi.ADI_INTERFACE, OPS: adi.ADI_OPERATIONS, CAPS: adi.ADI_CAPABILITY_KEYS,
    CAT: adi.ADI_CATEGORY_OF_CODE, refusal: adi.adiRequestRefusal, describe: adi.asAdiDescribe, asRefusal: adi.asAdiRefusal,
    info: 'session.info', kind: 'desktop-session', src: 'src/adi/adi.ts',
  },
  {
    name: 'asi', m: asi, VERSION: asi.ASI_VERSION, IFACE: asi.ASI_INTERFACE, OPS: asi.ASI_OPERATIONS, CAPS: asi.ASI_CAPABILITY_KEYS,
    CAT: asi.ASI_CATEGORY_OF_CODE, refusal: asi.asiRequestRefusal, describe: asi.asAsiDescribe, asRefusal: asi.asAsiRefusal,
    info: 'os.info', kind: 'os-instance', src: 'src/asi/asi.ts',
  },
];

const CODES = ['unauthorized-caller', 'unknown-target', 'unsupported-version', 'unsupported-interface', 'unsupported-operation', 'provider-unavailable', 'invalid-request'];

for (const c of CONTRACTS) {
  test(`${c.name}: version 1, read-only operations, one capability per non-describe operation`, () => {
    assert.equal(c.VERSION, 1);
    assert.equal(c.IFACE, c.name);
    assert.deepEqual([...c.OPS], ['describe', c.info]);
    assert.deepEqual([...c.CAPS], [c.info]);
  });

  test(`${c.name}: every refusal code has exactly one category`, () => {
    assert.deepEqual(Object.keys(c.CAT).sort(), [...CODES].sort());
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
    assert.equal(code({ interface: c.name === 'adi' ? 'asi' : 'adi', version: 1, operation: 'describe' }), 'unsupported-interface');
    assert.equal(code({ interface: 'ari', version: 1, operation: 'describe' }), 'unsupported-interface');
    assert.equal(code({ interface: c.name, version: '1', operation: 'describe' }), 'invalid-request');
    assert.equal(code({ interface: c.name, version: 2, operation: 'describe' }), 'unsupported-version');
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
    assert.deepEqual(c.describe(JSON.parse(JSON.stringify(good))), good);
    assert.equal(c.describe(null), null);
    assert.equal(c.describe({ ...good, interface: 'x' }), null);
    assert.equal(c.describe({ ...good, target: { ...good.target, kind: c.kind === 'os-instance' ? 'desktop-session' : 'os-instance' } }), null, 'a target of the other interface is not accepted');
    assert.equal(c.describe({ ...good, capabilities: {} }), null);
    assert.equal(c.describe({ ...good, capabilities: { [c.info]: 'yes' } }), null);
    assert.equal(c.describe({ ...good, provider: { id: 'x' } }), null);
  });

  test(`${c.name}: provider refusals are read by code; the category comes from the contract`, () => {
    assert.deepEqual(c.asRefusal({ code: 'unknown-target', category: 'whatever', message: 'm' }), { code: 'unknown-target', category: 'not-found', message: 'm' });
    assert.equal(c.asRefusal({ code: 'made-up', message: 'm' }), null);
    assert.equal(c.asRefusal('unauthorized-caller'), null);
  });

  test(`${c.name}: the contract file is a leaf and independent of the other interfaces`, () => {
    const src = readFileSync(join(HERE, '..', c.src), 'utf8');
    assert.doesNotMatch(src, /^\s*import\s/m, 'no imports at all');
    const other = c.name === 'adi' ? /\bASI_|\bAsi[A-Z]/ : /\bADI_|\bAdi[A-Z]/;
    assert.doesNotMatch(src, other);
    assert.doesNotMatch(src, /\bRuntime(Module|Descriptor|Refusal)\b/);
  });
}
