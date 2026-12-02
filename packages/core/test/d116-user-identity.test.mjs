// D116 Q4-Q7 (normative): the personal home path is assigned at creation and never moves; a rename
// changes only the username (immediately reusable, Q6); a username whose home path is assigned to
// another account is refused (Q7); the boot migration gives existing accounts their path (Q5, no alias).
// Against a REAL valkey-server (KvServer on a tmp dataDir). Run via: node tools/run-tests.mjs --only=core

import { test, after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { KvServer, createRedis } from '@aura/kv-store';
import {
  AdminAudit, LoginSessionStore, UserStoreError, ValkeyUserStore, defaultIdentityKeyFile, homePathIndexKey, operatorAttribution,
  userHomeKey, usernameIndexKey,
} from '../dist/auth/index.js';
import { LinuxIdentityStore } from '../dist/identity/LinuxIdentityStore.js';

const DATA_DIR = mkdtempSync(join(tmpdir(), 'aura-d116-'));
const PASSWORD = 'correct horse battery';
const server = new KvServer();
let redis;
let clock = 1_800_000_000_000;
const now = () => clock;
const r = () => redis;
before(async () => { redis = createRedis(await server.start({ dataDir: join(DATA_DIR, 'kv') })); });
after(async () => { redis?.disconnect(); await server.stop(); rmSync(DATA_DIR, { recursive: true, force: true }); });
beforeEach(async () => { clock += 120_000; await redis.flushdb(); });

function accounts() {
  const dataDir = mkdtempSync(join(DATA_DIR, 'acct-'));
  mkdirSync(join(dataDir, 'aura', 'secrets'), { recursive: true });
  const identityKeyFile = defaultIdentityKeyFile(dataDir);
  const sessions = new LoginSessionStore({ identityKeyFile, redis: r, now });
  const audit = new AdminAudit(r, now, () => 'sys-test');
  const identity = new LinuxIdentityStore({ redis: r, hwmFile: join(dataDir, 'aura', 'identity', 'hwm.json'), now });
  const users = new ValkeyUserStore({ identityKeyFile, redis: r, now, sessions, audit, identity });
  return { users, identity, audit };
}
const by = operatorAttribution();
const refused = (code) => (e) => e instanceof UserStoreError && e.code === code;

test('Q5/Q7: a personal home path is assigned at creation, /home/<username>, MAC-bound to its account', async () => {
  const { users } = accounts();
  const owner = await users.createOwner({ username: 'lukas', password: PASSWORD });
  assert.equal(await users.homePathOf(owner.id), '/home/lukas');
  const { user: anna } = await users.createUser({ username: 'anna' }, by);
  assert.equal(await users.homePathOf(anna.id), '/home/anna');
  assert.equal(await redis.get(homePathIndexKey('anna')), anna.id);
  // A Valkey writer can't move a home path to another account or path.
  const raw = await redis.get(userHomeKey(anna.id));
  await redis.set(userHomeKey(owner.id), raw);
  assert.equal(await users.homePathOf(owner.id), null, 'another account\'s entry does not verify');
  await redis.set(userHomeKey(anna.id), raw.replace('/home/anna', '/home/lukas'));
  assert.equal(await users.homePathOf(anna.id), null, 'a changed path does not verify');
});

test('Q4/Q6: a rename changes the username only; the old name is free at once and the reuser gets nothing of the old account', async () => {
  const { users, identity, audit } = accounts();
  await users.createOwner({ username: 'lukas', password: PASSWORD });
  const { user: anna } = await users.createUser({ username: 'anna' }, by);
  const uid = (await identity.getUser(anna.id)).uid;
  const r1 = await users.renameUser(anna.id, 'Anna_B', by);
  assert.equal(r1.ok && r1.changed && r1.user.username, 'anna_b');
  assert.deepEqual([r1.user.id, r1.user.role], [anna.id, 'member'], 'id and role unchanged');
  assert.equal((await identity.getUser(anna.id)).uid, uid, 'uid unchanged');
  assert.equal(await users.homePathOf(anna.id), '/home/anna', 'the home path never moves with a rename');
  assert.equal(await redis.get(usernameIndexKey('anna')), null, 'Q6: the old name is free at once, no tombstone');
  assert.equal(await redis.get(usernameIndexKey('anna_b')), anna.id);
  const renamed = (await audit.list()).find((e) => e.action === 'auth.user-renamed');
  assert.deepEqual([renamed.target, renamed.detail.from, renamed.detail.to], [`user:${anna.id}`, 'anna', 'anna_b']);
  // The same name again: no change, no audit row.
  assert.deepEqual((await users.renameUser(anna.id, 'anna_b', by)).changed, false);
  // Q6: a new account may take the old username at once (the policy still applies)...
  await assert.rejects(users.createUser({ username: 'anna' }, by), refused('home-path-taken'),
    'Q7: ...but /home/anna is still assigned to the renamed account: refused, never suffixed');
  // ...while another free name is fine, and a rename onto a held name is refused.
  const { user: bob } = await users.createUser({ username: 'bob' }, by);
  await assert.rejects(users.renameUser(bob.id, 'anna_b', by), refused('username-taken'));
  // A rename to the old name of someone else works (username and home path availability are independent).
  const r2 = await users.renameUser(bob.id, 'anna', by);
  assert.equal(r2.ok && r2.user.username, 'anna');
  assert.equal(await users.homePathOf(bob.id), '/home/bob', 'bob keeps his own home; anna\'s home is never his');
  // The policy on every rename.
  for (const name of ['root', 'aura', 'user-100000', '1x', 'a.b', 'systemd-x']) {
    await assert.rejects(users.renameUser(bob.id, name, by), refused('invalid-username'), name);
  }
  assert.equal((await users.renameUser('nobody-here', 'zed', by)).ok, false);
});

test('Q4: self-service rename needs the account\'s own password (fresh authentication); a refused name costs no attempt', async () => {
  const { users } = accounts();
  const owner = await users.createOwner({ username: 'lukas', password: PASSWORD });
  assert.deepEqual(await users.renameOwnAccount(owner.id, 'wrong password!', 'lukas2', { rateLimitKey: 't' }), { ok: false, reason: 'invalid' });
  await assert.rejects(users.renameOwnAccount(owner.id, PASSWORD, 'root', { rateLimitKey: 't' }), refused('invalid-username'));
  const ok = await users.renameOwnAccount(owner.id, PASSWORD, 'lukas2', { rateLimitKey: 't' });
  assert.equal(ok.ok && ok.user.username, 'lukas2');
  assert.equal(ok.user.role, 'owner', 'never a role change');
  assert.equal((await users.verifyPassword('lukas2', PASSWORD, { rateLimitKey: 'u' })).ok, true, 'signs in under the new name');
  assert.equal((await users.verifyPassword('lukas', PASSWORD, { rateLimitKey: 'u' })).ok, false);
  assert.equal(await users.homePathOf(owner.id), '/home/lukas');
});

test('Q5 upgrade: the boot migration gives existing accounts their home path (legacy names: user-<uid>); a held path is never shared', async () => {
  const { users, identity } = accounts();
  const owner = await users.createOwner({ username: 'lukas', password: PASSWORD });
  const { user: anna } = await users.createUser({ username: 'anna' }, by);
  await identity.ensureUser(owner.id);
  // An install from before D116: no home entries at all.
  for (const id of [owner.id, anna.id]) await redis.del(userHomeKey(id));
  await redis.del(homePathIndexKey('lukas'), homePathIndexKey('anna'));
  const uidOf = async (id) => (await identity.getUser(id))?.uid ?? null;
  assert.deepEqual(await users.migrateHomePaths(uidOf), { assigned: 2, conflicts: 0, unresolved: 0 });
  assert.deepEqual([await users.homePathOf(owner.id), await users.homePathOf(anna.id)], ['/home/lukas', '/home/anna']);
  assert.deepEqual(await users.migrateHomePaths(uidOf), { assigned: 0, conflicts: 0, unresolved: 0 }, 'idempotent');
  // A path already assigned to someone else stays theirs: the other account gets none (its sessions fail closed).
  await redis.del(userHomeKey(anna.id));
  await redis.set(homePathIndexKey('anna'), owner.id);
  assert.deepEqual(await users.migrateHomePaths(uidOf), { assigned: 0, conflicts: 1, unresolved: 0 });
  assert.equal(await users.homePathOf(anna.id), null);
});
