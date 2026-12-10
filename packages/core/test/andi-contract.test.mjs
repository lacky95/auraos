// ANDI core and session (ANDI 1) and the assembled operation table; the rules
// ANDI shares with ASI are in `interface-contract-suite.mjs`. Presentation and
// appearance have their own files (`andi-presentation`, `andi-appearance`).
// Run via: node tools/run-tests.mjs --only=core

import { test } from 'node:test';
import assert from 'node:assert/strict';

import * as andi from '../dist/andi/andi.js';
import { interfaceContractSuite } from './interface-contract-suite.mjs';

interfaceContractSuite({
  name: 'andi', m: andi, VERSION: andi.ANDI_VERSION, IFACE: andi.ANDI_INTERFACE, OPS: andi.ANDI_OPERATIONS, CAPS: andi.ANDI_CAPABILITY_KEYS,
  CAT: andi.ANDI_CATEGORY_OF_CODE, refusal: andi.andiRequestRefusal, describe: andi.asAndiDescribe, asRefusal: andi.asAndiRefusal,
  info: 'session.info', kind: 'desktop-session', MAX: 4,
});

test('andi 1 compatibility: a version-1 request and a version-1 describe stay valid', () => {
  assert.deepEqual([...andi.ANDI_OPERATIONS].slice(0, 5), ['describe', 'session.info', 'presentation.apply', 'presentation.close', 'presentation.subscribe']);
  assert.deepEqual([...andi.ANDI_CAPABILITY_KEYS].slice(0, 2), ['session.info', 'presentation.scene']);
  assert.equal(andi.andiRequestRefusal({ interface: 'andi', version: 1, operation: 'session.info', target: 't' }), null);
  assert.equal(andi.andiRequestRefusal({ interface: 'andi', version: 2, operation: 'session.info', target: 't' }), null);
  const v1 = {
    interface: 'andi', version: 1, provider: { id: 'p', version: '0.1.0', title: 'P' },
    capabilities: { 'session.info': 'supported' }, target: { id: 't', kind: 'desktop-session', label: 'seat0' },
  };
  const d = andi.asAndiDescribe(v1);
  assert.deepEqual(d.capabilities, { 'session.info': 'supported', 'presentation.scene': 'unsupported', 'presentation.windows': 'unsupported', 'presentation.clip': 'unsupported', 'presentation.hierarchy': 'unsupported', 'appearance': 'unsupported' });
  for (const op of andi.ANDI_OPERATIONS) assert.ok(op === 'describe' || andi.ANDI_CAPABILITY_OF_OPERATION[op], `${op} names its capability`);
  assert.ok(Object.isFrozen(andi.ANDI_OPERATION_SINCE));
});
