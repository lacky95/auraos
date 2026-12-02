// Decision tickets (ADR 0043): a kernel decision an app hands to the desktop
// session to spend once, and the asi.<module>.(read|control) permission
// family the ASI app path asks for. No Valkey: tickets live in memory, and
// the Authorizer here reads a stub grant store.
// Run via: node tools/run-tests.mjs --only=core

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  Authorizer, DecisionTickets, DECISION_TICKET_TTL_MS, MAX_OPEN_DECISION_TICKETS_PER_APP,
  ASI_PERMISSION_RE, isPrivilegedPermission,
} from '../dist/auth/index.js';
import { ASI_PERMISSION_OF_OPERATION } from '../dist/asi/asi.js';

const APPS = {
  'com.example.monitor': ['asi.os.read'],
  'com.example.plain': [],
  'com.example.ctl': ['asi.os.control'],
  'com.example.other': ['asi.os.read'],
};
const authorizer = new Authorizer({
  grants: { get: async () => null },
  declared: (id) => APPS[id],
  appBinding: async () => ({ scope: 'system', installationId: 'i1' }),
  localSystemId: () => 'sys',
});
const inst = (appId, instanceId = `${appId}-1`, userId = 'default') => ({ kind: 'instance', appId, instanceId, userId, verification: 'verified' });
/** What the desktop expects when the monitor's window sends a ticket for `subject`. */
const mine = (subject, extra = {}) => ({ appId: 'com.example.monitor', instanceId: 'com.example.monitor-1', userId: 'default', subject, ...extra });

function tickets(clock = { t: 1_000 }) {
  return new DecisionTickets({ authorize: (p, a) => authorizer.authorize(p, a), now: () => clock.t });
}

test('the asi permission family: read enforced by pattern, control privileged', async () => {
  for (const p of Object.values(ASI_PERMISSION_OF_OPERATION)) assert.match(p, ASI_PERMISSION_RE, 'every permission of the leaf table matches the kernel pattern');
  assert.ok(ASI_PERMISSION_RE.test('asi.audio.read'), 'a new module needs no kernel entry');
  assert.ok(!ASI_PERMISSION_RE.test('asi.os.write'));
  assert.ok(!ASI_PERMISSION_RE.test('asi..read'));
  assert.equal(isPrivilegedPermission('asi.os.read'), false);
  assert.equal(isPrivilegedPermission('asi.os.control'), true);
  const held = await authorizer.authorize(inst('com.example.monitor'), 'asi.os.read');
  assert.deepEqual([held.allow, held.auto], [true, undefined], 'declared: a real decision');
  const auto = await authorizer.authorize(inst('com.example.monitor'), 'some.unenforced');
  assert.deepEqual([auto.allow, auto.auto], [true, true], 'an MVP auto-grant says so in structure, not only in wording');
  const undeclared = await authorizer.authorize(inst('com.example.plain'), 'asi.os.read');
  assert.equal(undeclared.allow, false, 'never an MVP auto-grant');
  assert.equal(undeclared.missing, 'declaration');
  const ctl = await authorizer.authorize(inst('com.example.ctl'), 'asi.os.control');
  assert.equal(ctl.allow, false, 'declaring control only requests it');
  assert.equal(ctl.missing, 'grant');
  assert.equal((await authorizer.authorize(inst('com.example.monitor'), 'asi.audio.read')).allow, false, 'one module\'s read is not another\'s');
});

test('issue: an allowed instance gets a ticket bound to it; redeem spends it once', async () => {
  const t = tickets();
  const r = await t.issue(inst('com.example.monitor'), 'asi.os.read', 'os.info');
  assert.equal(r.ok, true);
  assert.match(r.ticket, /^dt1\./);
  assert.equal(r.expiresAt, 1_000 + DECISION_TICKET_TTL_MS);
  assert.deepEqual(t.redeem(r.ticket, mine('os.info')), {
    appId: 'com.example.monitor', instanceId: 'com.example.monitor-1', userId: 'default',
    permission: 'asi.os.read', subject: 'os.info', expiresAt: r.expiresAt,
  });
  assert.equal(t.redeem(r.ticket, mine('os.info')), null, 'single use');
});

test('issue: refused without the permission, for non-instances and bad subjects', async () => {
  const t = tickets();
  const denied = await t.issue(inst('com.example.plain'), 'asi.os.read', 'os.info');
  assert.deepEqual([denied.ok, denied.reason], [false, 'denied']);
  assert.equal((await t.issue(inst('com.example.monitor'), 'some.unenforced', 'x')).reason, 'denied', 'an MVP auto-grant is no decision');
  const worded = new DecisionTickets({ authorize: async () => ({ allow: true, reason: 'anything', auto: true }) });
  assert.equal((await worded.issue(inst('com.example.monitor'), 'p', 'x')).reason, 'denied', 'the structured flag decides, whatever the wording');
  assert.equal((await t.issue({ kind: 'user', userId: 'default', role: 'owner', sessionId: 's', verification: 'verified' }, 'asi.os.read', 'os.info')).reason, 'invalid');
  assert.equal((await t.issue(inst('com.example.monitor'), 'asi.os.read', 'has space')).reason, 'invalid');
});

test('redeem: an expired, unknown or malformed ticket is nothing', async () => {
  const clock = { t: 1_000 };
  const t = tickets(clock);
  const r = await t.issue(inst('com.example.monitor'), 'asi.os.read', 'describe');
  clock.t += DECISION_TICKET_TTL_MS;
  assert.equal(t.redeem(r.ticket, mine('describe')), null, 'expired');
  assert.equal(t.redeem('dt1.' + 'A'.repeat(32), mine('describe')), null);
  assert.equal(t.redeem(42, mine('describe')), null);
  assert.equal(t.redeem(r.ticket + 'x', mine('describe')), null);
});

test('redeem: only the expected app, instance, user and subject spend a ticket; a mismatch leaves it open', async () => {
  const t = tickets();
  const r = await t.issue(inst('com.example.monitor'), 'asi.os.read', 'os.info');
  assert.equal(t.redeem(r.ticket, { ...mine('os.info'), appId: 'com.example.other' }), null, 'another app\'s window');
  assert.equal(t.redeem(r.ticket, mine('os.info', { instanceId: 'com.example.monitor-2' })), null, 'another instance\'s window');
  assert.equal(t.redeem(r.ticket, mine('os.info', { userId: 'someone-else' })), null, 'another user\'s desktop');
  assert.equal(t.redeem(r.ticket, mine('os.info', { userId: undefined })), null, 'a redeemer without a user');
  assert.equal(t.redeem(r.ticket, mine('describe')), null, 'another subject');
  assert.equal(t.redeem(r.ticket, mine('os.info'))?.subject, 'os.info', 'none of those spent it');
  const s = await t.issue(inst('com.example.monitor'), 'asi.os.read', 'os.info');
  const { instanceId: _omit, ...noInstance } = mine('os.info');
  assert.equal(t.redeem(s.ticket, noInstance)?.instanceId, 'com.example.monitor-1', 'the instance is checked only when the redeemer names one');
});

test('issue: open tickets are bounded per app (across its instances); spent and expired ones free the slot', async () => {
  const clock = { t: 1_000 };
  const t = tickets(clock);
  const issued = [];
  for (let i = 0; i < MAX_OPEN_DECISION_TICKETS_PER_APP; i++) {
    const r = await t.issue(inst('com.example.monitor', `com.example.monitor-${i % 2}`), 'asi.os.read', 'describe');
    assert.equal(r.ok, true);
    issued.push(r);
  }
  assert.equal(MAX_OPEN_DECISION_TICKETS_PER_APP, 16);
  assert.equal((await t.issue(inst('com.example.monitor', 'com.example.monitor-9'), 'asi.os.read', 'describe')).reason, 'busy', 'another instance of the same app');
  assert.equal((await t.issue(inst('com.example.other'), 'asi.os.read', 'describe')).ok, true, 'another app is not crowded out');
  assert.ok(t.redeem(issued[0].ticket, mine('describe', { instanceId: 'com.example.monitor-0' })));
  assert.equal((await t.issue(inst('com.example.monitor'), 'asi.os.read', 'describe')).ok, true, 'a spent ticket frees its slot');
  assert.equal((await t.issue(inst('com.example.monitor'), 'asi.os.read', 'describe')).reason, 'busy');
  clock.t += DECISION_TICKET_TTL_MS + 1;
  assert.equal((await t.issue(inst('com.example.monitor'), 'asi.os.read', 'describe')).ok, true, 'expired ones are swept');
});
