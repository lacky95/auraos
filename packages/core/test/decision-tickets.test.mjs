// Decision tickets (ADR 0043): a kernel decision an app hands to the desktop
// session to spend once, and the asi.<module>.(read|control) permission
// family the ASI app path asks for. No Valkey: tickets live in memory, and
// the Authorizer here reads a stub grant store.
// Run via: node tools/run-tests.mjs --only=core

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  Authorizer, DecisionTickets, DECISION_TICKET_TTL_MS, MAX_OPEN_DECISION_TICKETS,
  ASI_PERMISSION_RE, isPrivilegedPermission,
} from '../dist/auth/index.js';
import { ASI_PERMISSION_OF_OPERATION } from '../dist/asi/asi.js';

const APPS = {
  'com.example.monitor': ['asi.os.read'],
  'com.example.plain': [],
  'com.example.ctl': ['asi.os.control'],
};
const authorizer = new Authorizer({
  grants: { get: async () => null },
  declared: (id) => APPS[id],
  appBinding: async () => ({ scope: 'system', installationId: 'i1' }),
  localSystemId: () => 'sys',
});
const inst = (appId, instanceId = `${appId}-1`, userId = 'default') => ({ kind: 'instance', appId, instanceId, userId, verification: 'verified' });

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
  assert.equal((await authorizer.authorize(inst('com.example.monitor'), 'asi.os.read')).allow, true);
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
  assert.deepEqual(t.redeem(r.ticket), {
    appId: 'com.example.monitor', instanceId: 'com.example.monitor-1', userId: 'default',
    permission: 'asi.os.read', subject: 'os.info', expiresAt: r.expiresAt,
  });
  assert.equal(t.redeem(r.ticket), null, 'single use');
});

test('issue: refused without the permission, for non-instances and bad subjects', async () => {
  const t = tickets();
  const denied = await t.issue(inst('com.example.plain'), 'asi.os.read', 'os.info');
  assert.deepEqual([denied.ok, denied.reason], [false, 'denied']);
  assert.equal((await t.issue(inst('com.example.monitor'), 'some.unenforced', 'x')).reason, 'denied', 'an MVP auto-grant is no decision');
  assert.equal((await t.issue({ kind: 'user', userId: 'default', role: 'owner', sessionId: 's', verification: 'verified' }, 'asi.os.read', 'os.info')).reason, 'invalid');
  assert.equal((await t.issue(inst('com.example.monitor'), 'asi.os.read', 'has space')).reason, 'invalid');
});

test('redeem: an expired, unknown or malformed ticket is nothing', async () => {
  const clock = { t: 1_000 };
  const t = tickets(clock);
  const r = await t.issue(inst('com.example.monitor'), 'asi.os.read', 'describe');
  clock.t += DECISION_TICKET_TTL_MS;
  assert.equal(t.redeem(r.ticket), null, 'expired');
  assert.equal(t.redeem('dt1.' + 'A'.repeat(32)), null);
  assert.equal(t.redeem(42), null);
  assert.equal(t.redeem(r.ticket + 'x'), null);
});

test('issue: open tickets are bounded; expired ones are swept', async () => {
  const clock = { t: 1_000 };
  const t = tickets(clock);
  for (let i = 0; i < MAX_OPEN_DECISION_TICKETS; i++) assert.equal((await t.issue(inst('com.example.monitor'), 'asi.os.read', 'describe')).ok, true);
  assert.equal((await t.issue(inst('com.example.monitor'), 'asi.os.read', 'describe')).reason, 'busy');
  clock.t += DECISION_TICKET_TTL_MS + 1;
  assert.equal((await t.issue(inst('com.example.monitor'), 'asi.os.read', 'describe')).ok, true);
});
