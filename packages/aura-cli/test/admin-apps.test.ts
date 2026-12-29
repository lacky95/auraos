// `aura admin apps privileges`: what it says about an instance that doesn't run as it should, or can't be judged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mismatchLines, notJudgedLines } from '../src/commands/admin-apps.js';

const row = (instance: object, mismatched = ['w'], notJudged: string[] = []) => ({ appId: 'org.p.webui', mismatched, notJudged, instances: [{ instanceId: 'w', uid: 1000 as number | null, ...instance }] });

test('a restart is advised only where it gives the expected uid; otherwise the line says what is missing', () => {
  assert.deepEqual(mismatchLines(row({ expectedUid: 200007, expectedReason: 'its app identity', restartHelps: true })),
    ['org.p.webui: w runs as uid 1000, expected 200007 (its app identity): restart it']);
  assert.deepEqual(mismatchLines(row({ uid: null, expectedUid: 0, expectedReason: 'its installation runs as root', restartHelps: true })),
    ['org.p.webui: w runs as an unknown uid, expected 0 (its installation runs as root): restart it']);
  assert.deepEqual(mismatchLines(row({ expectedUid: null, expectedReason: 'the grant was revoked', restartHelps: false })),
    ['org.p.webui: w runs as uid 1000, not as it should (the grant was revoked)']);
  assert.deepEqual(mismatchLines(row({ expectedUid: 0, expectedReason: 'its installation runs as root', restartHelps: false, missing: 'its root request is not approved' })),
    ['org.p.webui: w runs as uid 1000, expected 0 (its installation runs as root). A restart would not start it: its root request is not approved']);
  assert.deepEqual(mismatchLines(row({}, [])), []);
});

test('an instance without a uid to judge is shown with its state, never with a restart', () => {
  assert.deepEqual(notJudgedLines(row({ uid: null, state: 'creating' }, [], ['w'])), ['org.p.webui: w is not judged yet (creating): it is still being created']);
  assert.deepEqual(notJudgedLines(row({ uid: null, state: 'error' }, [], ['w'])), ['org.p.webui: w is not judged (error): its start failed before it got a uid']);
  assert.deepEqual(notJudgedLines(row({ uid: null, state: 'resumed' }, [], ['w'])), ['org.p.webui: w is not judged (resumed): its uid is unknown']);
});

test('an older shell gives no expected uid: the line it had before', () => {
  assert.deepEqual(mismatchLines(row({})), ['org.p.webui: instance not running as recorded: w (restart it)']);
  assert.deepEqual(notJudgedLines({ appId: 'a', instances: [] }), []);
});
