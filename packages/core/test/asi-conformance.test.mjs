// The ASI conformance fixtures (ADR 0045) against the contract leaf
// `src/asi/asi.ts`. The fixtures in test/asi-conformance/fixtures/ are
// hand-written JSON, the language-neutral copy of the contract that the C++
// provider tests of Aura Native replay (no generator). This test fails when a
// fixture disagrees with the leaf: the tables (versions, operations, SINCE,
// modules, availability, provider code -> category), a request the leaf's own
// checks would answer differently, or an example answer the leaf's readers
// reject. Fixtures carry provider-emitted codes only.
// Run via: node tools/run-tests.mjs --only=core

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as asi from '../dist/asi/asi.js';

const DIR = join(dirname(fileURLToPath(import.meta.url)), 'asi-conformance', 'fixtures');
const read = (f) => JSON.parse(readFileSync(join(DIR, f), 'utf8'));
const CONTRACT = read('contract.json');
const CASES = readdirSync(DIR).filter((f) => f.endsWith('.json') && f !== 'contract.json').sort().map((f) => ({ file: f, ...read(f) }));
const TARGET = 'os-3f9c2a';

const substitute = (v) => JSON.parse(JSON.stringify(v).replaceAll('"$target"', JSON.stringify(TARGET)));
const at = (obj, path) => {
  // Dotted paths; a key may itself contain a dot (`capabilities.os.info`), so match greedily.
  if (path in (obj ?? {})) return obj[path];
  const parts = path.split('.');
  for (let i = parts.length - 1; i > 0; i--) {
    const head = parts.slice(0, i).join('.');
    if (obj && typeof obj === 'object' && head in obj) return at(obj[head], parts.slice(i).join('.'));
  }
  return undefined;
};

test('contract.json: the tables equal the leaf', () => {
  assert.equal(CONTRACT.interface, asi.ASI_INTERFACE);
  assert.deepEqual(CONTRACT.versions, { min: 1, max: asi.ASI_VERSION });
  assert.deepEqual(Object.keys(CONTRACT.operations), [...asi.ASI_OPERATIONS]);
  for (const op of asi.ASI_OPERATIONS) {
    assert.equal(CONTRACT.operations[op].since, asi.ASI_OPERATION_SINCE[op], `${op} since`);
    assert.equal(CONTRACT.operations[op].module, op === 'describe' ? undefined : asi.ASI_MODULE_OF_OPERATION[op], `${op} module`);
  }
  assert.deepEqual(CONTRACT.modules, [...asi.ASI_MODULES]);
  assert.deepEqual(CONTRACT.availability, [...asi.ASI_AVAILABILITIES]);
  const providerCodes = Object.entries(asi.ASI_CATEGORY_OF_CODE).filter(([c]) => asi.ASI_EMITTER_OF_CODE[c] === 'provider');
  assert.deepEqual(Object.entries(CONTRACT.codes).sort(), providerCodes.sort(), 'exactly the provider-emitted codes, with their categories');
});

test('the leaf: every availability but `available` is a provider refusal code; every code has an emitter', () => {
  for (const a of asi.ASI_AVAILABILITIES.filter((x) => x !== 'available')) {
    assert.ok(a in asi.ASI_CATEGORY_OF_CODE, a);
    assert.equal(asi.ASI_EMITTER_OF_CODE[a], 'provider', a);
  }
  assert.deepEqual(Object.keys(asi.ASI_EMITTER_OF_CODE).sort(), Object.keys(asi.ASI_CATEGORY_OF_CODE).sort());
  assert.equal(asi.ASI_EMITTER_OF_CODE['permission-denied'], 'client');
  assert.equal(asi.ASI_EMITTER_OF_CODE['provider-unavailable'], 'client');
});

test('fixtures are well formed', () => {
  assert.ok(CASES.length >= 10);
  for (const c of CASES) {
    assert.equal(typeof c.name, 'string', c.file);
    assert.ok(c.request && typeof c.expect === 'object', c.file);
    assert.ok(('refusal' in c.expect) !== ('answer' in c.expect), `${c.file}: either a refusal or an answer`);
  }
});

for (const c of CASES) {
  test(`fixture ${c.file}: ${c.name}`, () => {
    const request = substitute(c.request);
    if (c.expect.refusal) {
      const { code, category } = c.expect.refusal;
      assert.equal(asi.ASI_EMITTER_OF_CODE[code], 'provider', 'fixtures carry provider-emitted codes only');
      assert.equal(asi.ASI_CATEGORY_OF_CODE[code], category);
      // The leaf decides every request-level refusal; a target the provider does not serve passes it.
      assert.equal(asi.asiRequestRefusal(request)?.code ?? null, code === 'unknown-target' ? null : code);
      return;
    }
    assert.equal(asi.asiRequestRefusal(request), null, 'the request is well formed');
    const answer = substitute(c.expect.answer);
    for (const path of c.expect.exact ?? []) assert.notEqual(at(answer, path), undefined, `exact path ${path}`);
    for (const key of c.expect.absent ?? []) assert.equal(answer[key], undefined, `absent ${key}`);
    if (request.operation === 'describe') {
      const d = asi.asAsiDescribe(answer);
      assert.ok(d, 'asAsiDescribe accepts it');
      assert.equal(answer.version, request.version, 'answered at the requested version');
      if (request.version >= 2) {
        assert.deepEqual(answer.modules, [...asi.ASI_MODULES], 'exactly the implemented modules');
        const ops = asi.ASI_CAPABILITY_KEYS.filter((k) => answer.modules.includes(asi.ASI_MODULE_OF_OPERATION[k]));
        assert.deepEqual(Object.keys(answer.operations).sort(), [...ops].sort(), 'every operation of those modules');
        for (const v of Object.values(answer.operations)) assert.ok(asi.ASI_AVAILABILITIES.includes(v));
      } else {
        assert.deepEqual(Object.keys(answer.capabilities).sort(), [...asi.ASI_CAPABILITY_KEYS].sort());
      }
    } else if (request.operation === 'os.info') {
      const info = asi.asAsiOsInfo(answer, TARGET);
      assert.ok(info, 'asAsiOsInfo accepts it');
      if (request.version >= 2) {
        for (const k of ['architecture', 'osId', 'osVersion', 'hardwareVendor', 'hardwareModel']) assert.equal(typeof answer[k], 'string', k);
        assert.ok(Number.isInteger(answer.uptimeSeconds) && answer.uptimeSeconds >= 0);
      }
    } else {
      assert.fail(`no reader for ${request.operation}`);
    }
  });
}

test('every operation has an answer fixture at every version it exists in', () => {
  for (const op of asi.ASI_OPERATIONS) {
    for (let v = asi.ASI_OPERATION_SINCE[op]; v <= asi.ASI_VERSION; v++) {
      assert.ok(CASES.some((c) => c.expect.answer && c.request.operation === op && c.request.version === v), `${op} v${v}`);
    }
  }
});

test('the permission table names every operation, in the asi.<module>.(read|control) family', () => {
  assert.deepEqual(Object.keys(asi.ASI_PERMISSION_OF_OPERATION), [...asi.ASI_OPERATIONS]);
  for (const [op, p] of Object.entries(asi.ASI_PERMISSION_OF_OPERATION)) {
    assert.match(p, /^asi\.[a-z][a-z0-9-]*\.(read|control)$/, op);
    if (op !== 'describe') assert.equal(p.split('.')[1], asi.ASI_MODULE_OF_OPERATION[op], `${op}: its own module's permission`);
  }
  assert.ok(Object.isFrozen(asi.ASI_PERMISSION_OF_OPERATION));
});
