// D116 Q0-Q3 (normative): the one username policy, the Linux account name of a personal environment
// (legacy compatibility name user-<uid>, fail closed), and UUIDv7 ids for new users.
// Run via: node tools/run-tests.mjs --only=core

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  LinuxAccountError, linuxAccountName, validateNewUsername, usernameReservation, RESERVED_USERNAMES,
} from '../dist/identity/usernamePolicy.js';
import { GENERATED_USER_ID_PATTERN, generateUserId } from '../dist/auth/ValkeyUserStore.js';
import { identityAccountName, renderIdentityFiles } from '../dist/runtimes/spawn/identityArgs.js';

const OWNER_Q3 = ['root', 'admin', 'administrator', 'daemon', 'bin', 'sys', 'nobody', 'sudo', 'wheel', 'docker', 'adm', 'staff',
  'users', 'sync', 'mail', 'www-data', 'aura', 'master', 'system'];

test('Q3: every name of the owner\'s minimum list is reserved, plus the patterns; refusals carry a clear message', () => {
  for (const n of OWNER_Q3) {
    assert.ok(RESERVED_USERNAMES.has(n), n);
    const c = validateNewUsername(n);
    assert.equal(c.ok, false, n);
    assert.equal(c.reason, 'reserved', n);
    assert.match(c.message, /reserved/, n);
  }
  for (const [n, reason] of [['systemd-resolve', 'reserved-prefix'], ['app-3f1c2e7a0000', 'reserved-prefix'], ['aura-terminal', 'reserved-prefix'],
    ['aura-user-1000', 'reserved-prefix'], ['user-1000', 'reserved-pattern'], ['user-100000', 'reserved-pattern']]) {
    const c = validateNewUsername(n);
    assert.deepEqual([c.ok, c.reason], [false, reason], n);
  }
  // Case and spacing are normalized first: no way around a reservation.
  for (const n of ['Root', ' AURA ', 'Systemd-x']) assert.equal(validateNewUsername(n).ok, false, n);
  // Reservation is about names only: a similar but different name is fine; never a suffixed suggestion.
  for (const n of ['rooty', 'aura2', 'lukas', 'anna-b', '_svc', 'user', 'users2', 'user-x']) {
    const c = validateNewUsername(n);
    assert.deepEqual([c.ok, c.username], [true, n], n);
  }
});

test('Q3: Linux-compatible only (no leading digit, no ".", 1-32, lowercase after normalizing)', () => {
  for (const n of ['1abc', 'a.b', 'has space', 'a:b', '', 'x'.repeat(33), 'ü', '-a', null, 7]) {
    const c = validateNewUsername(n);
    assert.deepEqual([c.ok, c.reason], [false, 'invalid'], String(n));
  }
  assert.deepEqual(validateNewUsername('Lukas'), { ok: true, username: 'lukas' });
  assert.equal(validateNewUsername('x'.repeat(32)).ok, true);
});

test('Q2: the Linux account of a personal environment: the username, else user-<uid> (never renamed), else fail closed', () => {
  assert.deepEqual(linuxAccountName({ username: 'lukas', uid: 1000 }), { name: 'lukas', legacy: false });
  for (const [username, reason] of [['1lukas', 'not-linux-compatible'], ['l.lakner', 'not-linux-compatible'], ['aura', 'reserved'], [undefined, 'not-linux-compatible']]) {
    assert.deepEqual(linuxAccountName({ username, uid: 1000 }), { name: 'user-1000', legacy: true, reason }, String(username));
  }
  assert.deepEqual(linuxAccountName({ username: 'anna', uid: 100001 }, new Set(['anna'])), { name: 'user-100001', legacy: true, reason: 'runtime-collision' });
  assert.throws(() => linuxAccountName({ username: 'anna', uid: 100001 }, new Set(['anna', 'user-100001'])), LinuxAccountError);
  assert.throws(() => linuxAccountName({ username: 'anna', uid: 0 }), LinuxAccountError, 'never root');
  assert.equal(usernameReservation('lukas'), null);
});

test('Q2/Q3 in the spawn identity files: passwd, group, USER all use the one account name', () => {
  const id = (account, uid = 1000) => ({ uid, gid: uid, range: uid === 1000 ? 'owner' : 'user', userId: 'u', account, home: `/home/user-${uid}` });
  assert.equal(identityAccountName(id('lukas'), null), 'lukas');
  assert.equal(identityAccountName(id('l.lakner'), null), 'user-1000', 'a legacy name keeps working through user-<uid>');
  assert.equal(identityAccountName(id('node'), null), 'user-1000', 'never the base image\'s node account');
  assert.equal(identityAccountName(id('nogroup', 100002), null), 'user-100002', 'never a base group name');
  const f = renderIdentityFiles(id('l.lakner'), null);
  assert.match(f.passwd, /^user-1000:x:1000:1000:AuraOS user:\/home\/user-1000:/m);
  assert.match(f.group, /^user-1000:x:1000:/m);
});

test('Q0: new user ids are UUIDv7: version 7, RFC variant, time-ordered, unique, lowercase', () => {
  const a = generateUserId(1_700_000_000_000);
  const b = generateUserId(1_700_000_000_001);
  for (const x of [a, b, generateUserId()]) assert.match(x, GENERATED_USER_ID_PATTERN);
  assert.equal(a.slice(0, 13).replace('-', ''), (1_700_000_000_000).toString(16).padStart(12, '0'), 'the 48-bit ms timestamp leads');
  assert.ok(a < b, 'time-ordered');
  const many = new Set(Array.from({ length: 2000 }, () => generateUserId(1)));
  assert.equal(many.size, 2000, 'random bits make ids unique within one millisecond');
});
