// `aura admin apps privileges`: what it says about an instance that doesn't run as it should.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mismatchLines } from '../src/commands/admin-apps.js';

const row = (instance: object, mismatched = ['w']) => ({ appId: 'org.p.webui', mismatched, instances: [{ instanceId: 'w', uid: 1000, ...instance }] });

test('a restart is advised only where it gives the expected uid', () => {
  assert.deepEqual(mismatchLines(row({ expectedUid: 200007, expectedReason: 'its app identity' })),
    ['org.p.webui: w runs as uid 1000, expected 200007 (its app identity): restart it']);
  const [unknown] = mismatchLines(row({ expectedUid: null, expectedReason: 'the grant was revoked' }));
  assert.equal(unknown, 'org.p.webui: w runs as uid 1000, not as it should: the grant was revoked');
  assert.doesNotMatch(mismatchLines(row({ uid: null, expectedUid: null, expectedReason: 'x' }))[0]!, /restart|null/);
  assert.deepEqual(mismatchLines(row({}, [])), []);
});

test('an older shell gives no expected uid: the line it had before', () => {
  assert.deepEqual(mismatchLines(row({})), ['org.p.webui: instance not running as recorded: w (restart it)']);
});
