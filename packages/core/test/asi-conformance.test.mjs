// D141: the ASI conformance kit against the built-in default provider and a reference mock provider, and the
// TypeScript contract against its language-neutral fixture.
// Run via: node tools/run-tests.mjs --only=core
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeAsiProvider, fixture, allowAll } from './asi-conformance/kit.mjs';
import { mockAsiProvider } from './asi-conformance/mock.mjs';
import {
  ASI_AVAILABILITIES, ASI_CAPABILITIES, ASI_CATEGORY_OF_CODE, ASI_INTERFACE, ASI_UNAVAILABLE_REASONS, ASI_VERSION,
  AsiService, defaultAsiProvider,
} from '../dist/index.js';

test('ASI contract equals its language-neutral fixture', () => {
  const c = fixture('contract.json');
  assert.equal(ASI_INTERFACE, c.interface);
  assert.equal(ASI_VERSION, c.version);
  assert.deepEqual([...ASI_AVAILABILITIES], c.availabilities);
  assert.deepEqual([...ASI_UNAVAILABLE_REASONS], c.unavailableReasons);
  assert.deepEqual(ASI_CAPABILITIES.map((x) => ({ ...x })), c.capabilities);
  assert.deepEqual({ ...ASI_CATEGORY_OF_CODE }, c.codes);
  assert.ok(Object.isFrozen(ASI_CAPABILITIES) && ASI_CAPABILITIES.every(Object.isFrozen), 'the catalogue cannot be widened at run time');
});

test('ASI default provider: describe is exactly the fixture (every capability unavailable, no-provider)', async () => {
  const d = await new AsiService({ provider: defaultAsiProvider(), authorizer: allowAll }).describe();
  assert.deepEqual(d, fixture('describe-default.json'));
});

describeAsiProvider('default', () => defaultAsiProvider());
describeAsiProvider('mock', () => mockAsiProvider());
describeAsiProvider('mock, nothing available', () => mockAsiProvider({ states: [] }));
describeAsiProvider('mock, conditional', () => mockAsiProvider({ states: [
  { id: 'system.info', version: 1, access: 'read', scope: 'system', availability: 'conditional', reason: 'backend-unavailable', prerequisites: ['host-service'] },
] }));
