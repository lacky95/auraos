// The intent wire helpers of the activities module (core/src/activities/IntentResolver.ts):
// what every handler receives (`intentPayload`) and how a handler declines
// (`parseIntentRejection`). The dispatch itself (AppManager.startIntent, now
// the activities module) is the activities contract suite:
// test/contracts/activities.contract.test.mjs (Phase 8 D1: the 12 former known
// failures of this file, a stale fake of AppManager's private members, are its cases).
// Run via: node tools/run-tests.mjs --only=core

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { intentPayload, parseIntentRejection } from '../dist/activities/index.js';

const VIEW = 'aura.intent.action.VIEW';
const OPEN = 'x.action.OPEN';

test('intentPayload: keeps set fields only, never null/undefined keys', () => {
  assert.deepEqual(intentPayload({ action: VIEW }), { action: VIEW });
  assert.deepEqual(
    intentPayload({ action: VIEW, appId: 'a', category: [], type: 'text/plain', uri: 'x:y', extras: { k: 1 } }),
    { action: VIEW, appId: 'a', type: 'text/plain', uri: 'x:y', extras: { k: 1 } },
  );
});

test('intentPayload carries instanceId and flags when set', () => {
  assert.deepEqual(
    intentPayload({ action: OPEN, instanceId: 'a.term-2', flags: ['NEW_INSTANCE'] }),
    { action: OPEN, instanceId: 'a.term-2', flags: ['NEW_INSTANCE'] },
  );
  assert.deepEqual(intentPayload({ action: OPEN, flags: [] }), { action: OPEN });
});

test('parseIntentRejection: defaults and status clamping', () => {
  assert.equal(parseIntentRejection({ ok: true }), null);
  assert.equal(parseIntentRejection(null), null);
  assert.deepEqual(parseIntentRejection({ rejected: {} }), { code: 'rejected', message: 'The app rejected the intent.', status: 422 });
  assert.deepEqual(
    parseIntentRejection({ rejected: { code: 'no-such-session', message: 'gone', hint: 'list', status: 404 } }),
    { code: 'no-such-session', message: 'gone', hint: 'list', status: 404 },
  );
  assert.equal(parseIntentRejection({ rejected: { status: 500 } }).status, 422);
});
