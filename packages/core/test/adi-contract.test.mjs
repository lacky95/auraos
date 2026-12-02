// ADI core and session (ADI 1) and the assembled operation table; the rules
// ADI shares with ASI are in `interface-contract-suite.mjs`. Presentation and
// appearance have their own files (`adi-presentation`, `adi-appearance`).
// Run via: node tools/run-tests.mjs --only=core

import { test } from 'node:test';
import assert from 'node:assert/strict';

import * as adi from '../dist/adi/adi.js';
import { interfaceContractSuite } from './interface-contract-suite.mjs';

interfaceContractSuite({
  name: 'adi', m: adi, VERSION: adi.ADI_VERSION, IFACE: adi.ADI_INTERFACE, OPS: adi.ADI_OPERATIONS, CAPS: adi.ADI_CAPABILITY_KEYS,
  CAT: adi.ADI_CATEGORY_OF_CODE, refusal: adi.adiRequestRefusal, describe: adi.asAdiDescribe, asRefusal: adi.asAdiRefusal,
  info: 'session.info', kind: 'desktop-session', MAX: 4,
});

test('adi 1 compatibility: a version-1 request and a version-1 describe stay valid', () => {
  assert.deepEqual([...adi.ADI_OPERATIONS].slice(0, 5), ['describe', 'session.info', 'presentation.apply', 'presentation.close', 'presentation.subscribe']);
  assert.deepEqual([...adi.ADI_CAPABILITY_KEYS].slice(0, 2), ['session.info', 'presentation.scene']);
  assert.equal(adi.adiRequestRefusal({ interface: 'adi', version: 1, operation: 'session.info', target: 't' }), null);
  assert.equal(adi.adiRequestRefusal({ interface: 'adi', version: 2, operation: 'session.info', target: 't' }), null);
  const v1 = {
    interface: 'adi', version: 1, provider: { id: 'p', version: '0.1.0', title: 'P' },
    capabilities: { 'session.info': 'supported' }, target: { id: 't', kind: 'desktop-session', label: 'seat0' },
  };
  const d = adi.asAdiDescribe(v1);
  assert.deepEqual(d.capabilities, { 'session.info': 'supported', 'presentation.scene': 'unsupported', 'presentation.windows': 'unsupported', 'presentation.clip': 'unsupported', 'presentation.hierarchy': 'unsupported', 'appearance': 'unsupported' });
  for (const op of adi.ADI_OPERATIONS) assert.ok(op === 'describe' || adi.ADI_CAPABILITY_OF_OPERATION[op], `${op} names its capability`);
  assert.ok(Object.isFrozen(adi.ADI_OPERATION_SINCE));
});
