// The ASI contract; the rules ASI shares with ANDI are in
// `interface-contract-suite.mjs`.
// Run via: node tools/run-tests.mjs --only=core

import { test } from 'node:test';
import assert from 'node:assert/strict';

import * as asi from '../dist/asi/asi.js';
import { interfaceContractSuite } from './interface-contract-suite.mjs';

interfaceContractSuite({
  name: 'asi', m: asi, VERSION: asi.ASI_VERSION, IFACE: asi.ASI_INTERFACE, OPS: asi.ASI_OPERATIONS, CAPS: asi.ASI_CAPABILITY_KEYS,
  CAT: asi.ASI_CATEGORY_OF_CODE, refusal: asi.asiRequestRefusal, describe: asi.asAsiDescribe, asRefusal: asi.asAsiRefusal,
  info: 'os.info', kind: 'os-instance', MAX: 2,
  // ASI 2: the availability codes and the client-side `permission-denied` (ADR 0039).
  extraCodes: ['not-implemented', 'backend-unavailable', 'hardware-absent', 'temporarily-unavailable', 'permission-denied'],
});

// ---- ASI 2: modules, availability, versions ---------------------------------

test('asi 2: versions 1 and 2 are accepted; every operation exists since version 1', () => {
  const code = (v) => asi.asiRequestRefusal(v)?.code ?? null;
  for (const version of [1, 2]) {
    assert.equal(code({ interface: 'asi', version, operation: 'describe' }), null);
    assert.equal(code({ interface: 'asi', version, operation: 'os.info', target: 't' }), null);
  }
  assert.equal(code({ interface: 'asi', version: 2, operation: 'os.info', target: 't', params: {} }), null);
  assert.equal(code({ interface: 'asi', version: 2, operation: 'os.info', target: 't', params: 'x' }), 'invalid-request');
  assert.equal(code({ interface: 'asi', version: 2, operation: 'presentation.apply', target: 't' }), 'unsupported-operation');
  assert.deepEqual(asi.ASI_OPERATION_SINCE, { describe: 1, 'os.info': 1 });
  assert.ok(Object.isFrozen(asi.ASI_OPERATION_SINCE));
});

test('asi 2: a version-2 describe reports modules and availability; both views are filled in', () => {
  const v2 = {
    interface: 'asi', version: 2, provider: { id: 'p', version: '0.2.0', title: 'P' },
    target: { id: 't', kind: 'os-instance', label: 'h' }, modules: ['os'], operations: { 'os.info': 'available' },
  };
  assert.deepEqual(asi.asAsiDescribe(v2), { ...v2, capabilities: { 'os.info': 'supported' } });
  for (const a of ['not-implemented', 'backend-unavailable', 'hardware-absent', 'temporarily-unavailable']) {
    const d = asi.asAsiDescribe({ ...v2, operations: { 'os.info': a } });
    assert.equal(d.operations['os.info'], a);
    assert.equal(d.capabilities['os.info'], 'unsupported', `${a} is not supported in the ASI 1 view`);
  }
  assert.equal(asi.asAsiDescribe({ ...v2, operations: { 'os.info': 'maybe' } }), null, 'an unknown availability is not accepted');
  assert.equal(asi.asAsiDescribe({ ...v2, modules: undefined }), null);
  // A module left out is not implemented: its operations do not appear.
  assert.deepEqual(asi.asAsiDescribe({ ...v2, modules: [], operations: {} }).operations, {});
  // A reported module without one of its operations: that one reads not-implemented.
  assert.equal(asi.asAsiDescribe({ ...v2, operations: {} }).operations['os.info'], 'not-implemented');
  // A newer provider's unknown module and operation are ignored.
  const newer = asi.asAsiDescribe({ ...v2, modules: ['os', 'audio'], operations: { 'os.info': 'available', 'audio.devices': 'available' } });
  assert.deepEqual(newer.modules, ['os']);
  assert.deepEqual(newer.operations, { 'os.info': 'available' });
});

test('asi 2: os.info answers are read with the additive fields', () => {
  const v1 = { target: { id: 't', kind: 'os-instance', label: 'h' }, prettyName: 'Fedora', kernelName: 'Linux', kernelRelease: '7', hostname: 'h', chassis: 'vm' };
  assert.deepEqual(asi.asAsiOsInfo(v1, 't'), v1, 'an ASI 1 answer stays valid');
  const v2 = { ...v1, architecture: 'x86_64', osId: 'fedora', osVersion: '45', hardwareVendor: 'QEMU', hardwareModel: 'Q35', uptimeSeconds: 12 };
  assert.deepEqual(asi.asAsiOsInfo(JSON.parse(JSON.stringify(v2)), 't'), v2);
  assert.equal(asi.asAsiOsInfo(v2, 'other'), null, 'another target');
  assert.equal(asi.asAsiOsInfo({ ...v1, hostname: 3 }, 't'), null);
  assert.equal(asi.asAsiOsInfo({ ...v2, uptimeSeconds: -1 }, 't').uptimeSeconds, undefined);
});
