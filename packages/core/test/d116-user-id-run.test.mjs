// D116 M2 (owner spec §11/§12): the owner's `default` → UUIDv7 run on the shared step journal, against a
// REAL valkey-server: dry-run report, armed boot run, exact rollback, a failure rolled back at boot,
// finalization (explicit, validated), history never rewritten. Run via: node tools/run-tests.mjs --only=core

import { test, after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { KvServer, createRedis } from '@aura/kv-store';
import {
  AdminAudit, ClientSessionStore, LoginSessionStore, ValkeyUserStore, defaultIdentityKeyFile, homePathIndexKey,
  userAliasKey, userHomeKey, usernameIndexKey,
} from '../dist/auth/index.js';
import {
  armUserIdMigration, armUserIdRollback, finalizeUserIdMigration, liveUserIdReport, runUserIdMigrationAtBoot,
  userIdFinalizeReport, userIdMigrationDir, userIdMigrationReidentifyRefusal, userIdMigrationStatus,
} from '../dist/auth/userIdMigration.js';
import { reidentifyData } from '../dist/system/bootstrap.js';
import { LinuxIdentityStore, identityUserKey } from '../dist/identity/LinuxIdentityStore.js';
import { ValkeyApprovalStore } from '../dist/approvals/ValkeyApprovalStore.js';
import { StepJournal } from '../dist/system/stepJournal.js';
import { createAppHostRegistry } from '../dist/app-hosts/AppHostRegistry.js';
import { AppHostLifecycle } from '../dist/app-hosts/lifecycle.js';
import { AUTH_SERVICES_GLOBAL_KEY } from '../dist/auth/owner.js';
import { candidateWhy, scanValkeyKeys } from '../dist/system/userIdMigrationReport.js';
import { userHomeSubpath } from '../dist/scopes/index.js';

const ROOT = mkdtempSync(join(tmpdir(), 'aura-d116-m2-'));
const PASSWORD = 'correct horse battery';
const server = new KvServer();
let redis;
const r = () => redis;
before(async () => { redis = createRedis(await server.start({ dataDir: join(ROOT, 'kv') })); });
after(async () => { redis?.disconnect(); await server.stop(); rmSync(ROOT, { recursive: true, force: true }); });
beforeEach(async () => { await redis.flushdb(); });

const UUIDV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OWNER = { kind: 'user', userId: 'default' };
const APP_SRC = { kind: 'oci', ref: 'reg.example/apps/notes:1.0.0' };

/** What `ownerUserId()` returns while `fn` runs (the boot pins the auth services; tests pin a stub). */
async function asOwner(id, fn) {
  const prev = globalThis[AUTH_SERVICES_GLOBAL_KEY];
  globalThis[AUTH_SERVICES_GLOBAL_KEY] = { users: { knownOwnerId: () => id } };
  try { return await fn(); } finally {
    if (prev === undefined) delete globalThis[AUTH_SERVICES_GLOBAL_KEY]; else globalThis[AUTH_SERVICES_GLOBAL_KEY] = prev;
  }
}

/** The App Host keys that still name `id` (the report's own detection). */
async function appHostKeysNaming(id) {
  const out = [];
  for await (const k of scanValkeyKeys(redis)) if (k.key.startsWith('apphost:') && candidateWhy(k, id)) out.push(k.key);
  return out;
}

/** An installation from before M2: the owner is `default` (built with the store's own seal helpers). */
async function legacySystem() {
  const dataDir = mkdtempSync(join(ROOT, 'data-'));
  mkdirSync(join(dataDir, 'aura', 'secrets'), { recursive: true });
  const identityKeyFile = defaultIdentityKeyFile(dataDir);
  const audit = new AdminAudit(r);
  const identity = new LinuxIdentityStore({ redis: r, hwmFile: join(dataDir, 'aura', 'identity', 'hwm.json') });
  const users = new ValkeyUserStore({ identityKeyFile, redis: r, audit, identity });
  const deps = {
    dataDir, homeSubpath: userHomeSubpath, redis: r, users, audit,
    loginSessions: new LoginSessionStore({ identityKeyFile, redis: r }),
    clientSessions: new ClientSessionStore({ redis: r }),
    approvals: new ValkeyApprovalStore({ redis: r }),
  };
  const created = await users.createOwner({ username: 'lukas', password: PASSWORD });
  const x = created.id;
  // Move the fresh owner to the legacy id, as an installation from before M1 has it.
  await redis.set('user:default', users.resealUserRecordAs(await redis.get(`user:${x}`), x, 'default'));
  await redis.set(userHomeKey('default'), users.resealHomeEntryAs(await redis.get(userHomeKey(x)), x, 'default'));
  await redis.del(`user:${x}`, userHomeKey(x));
  await redis.set('ident:owner', users.ownerIndexEntry('default'));
  await redis.set(usernameIndexKey('lukas'), 'default');
  await redis.set(homePathIndexKey('lukas'), 'default');
  await users.ensureOwnerId();
  const linux = await identity.ensureUser('default');
  await redis.set('user/default/prefs:theme', JSON.stringify({ v: 1, value: 'dark' }));
  await redis.hset('grant:user:default', 'os|app.use:inst-1', JSON.stringify({ subject: { kind: 'user', id: 'default' }, permission: 'app.use:inst-1', scope: { kind: 'os' } }));
  await redis.hset('grant:app:com.x', 'user:default|credential.read:TOKEN', JSON.stringify({ subject: { kind: 'app', id: 'com.x' }, permission: 'credential.read:TOKEN', scope: { kind: 'user', id: 'default' } }));
  await redis.sadd('grant:idx', 'grant:user:default', 'grant:app:com.x');
  await audit.record({ by: OWNER, action: 'auth.login', target: 'user:default' });
  // An app installed before M2: its App Host binding, installation, host record and label name `default`.
  const appHosts = createAppHostRegistry(r);
  const app = await new AppHostLifecycle(appHosts).sync({ appId: 'com.example.notes', originId: 'origin-1', scope: 'user', source: APP_SRC });
  assert.equal(app.installation.userId, 'default');
  for (const d of ['aura/home/default', 'scopes/users/default/apps']) mkdirSync(join(dataDir, d), { recursive: true });
  writeFileSync(join(dataDir, 'aura/home/default/.profile'), 'x');
  const { user: owner } = { user: await users.getOwner() };
  return { dataDir, deps, users, identity, audit, owner, linux, appHosts, app };
}

/** Every key except the audit stream and revoked sessions, with an exact DUMP: the rollback's yardstick. */
async function snapshot() {
  const out = {};
  for (const k of (await redis.keys('*')).sort()) {
    if (k.startsWith('audit:') || k.startsWith('usersess:') || k.startsWith('client:')) continue;
    out[k] = (await redis.dumpBuffer(k)).toString('base64');
  }
  return out;
}

test('M2: the dry run blocks nothing on a clean legacy system and changes nothing', async () => {
  const { deps } = await legacySystem();
  const before = await snapshot();
  const rep = await liveUserIdReport(deps);
  assert.deepEqual(rep.blockers, []);
  assert.match(rep.digest, /^[0-9a-f]{64}$/);
  const fams = Object.fromEntries(rep.families.map((f) => [f.family, f.keys]));
  for (const f of ['user-record', 'owner-index', 'username-index', 'home-index', 'linux-identity', 'grants', 'user-prefs', 'app-hosts']) assert.ok(fams[f] > 0, f);
  assert.equal(fams['app-hosts'], 4, 'binding, installation, host record, label');
  assert.deepEqual(await snapshot(), before, 'read-only');
  // A login session or an audit row more does not change what the run does (the digest binds the plan).
  await deps.loginSessions.issue({ userId: 'default', method: 'password' }).catch(() => undefined);
  await deps.audit.record({ by: OWNER, action: 'x' });
  assert.equal((await liveUserIdReport(deps)).digest, rep.digest);
});

test('M2: the armed run migrates at boot: new UUIDv7 from createdAt, re-sealed, alias, grants, storage; history kept', async () => {
  const { deps, users, identity, audit, owner, linux, dataDir, appHosts, app } = await legacySystem();
  const rep = await liveUserIdReport(deps);
  await assert.rejects(armUserIdMigration(deps, '0'.repeat(64), OWNER), (e) => e.code === 'digest-mismatch');
  const { toId } = await armUserIdMigration(deps, rep.digest, OWNER);
  assert.match(toId, UUIDV7);
  assert.equal(parseInt(toId.replace(/-/g, '').slice(0, 12), 16), owner.createdAt, 'M-b A: the timestamp is the account\'s createdAt');
  const res = await runUserIdMigrationAtBoot(deps);
  assert.equal(res.ran, 'migrated', res.error);
  assert.equal((await users.getOwner()).id, toId);
  assert.ok(await users.isOwner(toId));
  assert.equal(await users.isOwner('default'), false);
  assert.equal(await users.resolveUserAlias('default'), toId);
  assert.equal(await redis.exists('user:default'), 0);
  assert.equal(await redis.exists('ident:user-id-legacy:user:default'), 1, 'the old record is parked, not deleted');
  assert.equal(await redis.get(usernameIndexKey('lukas')), toId);
  assert.equal(await redis.get(homePathIndexKey('lukas')), toId);
  assert.equal(await users.homePathOf(toId), '/home/lukas');
  const moved = await identity.getUser(toId);
  assert.equal(moved.uid, linux.uid, 'UID unchanged');
  assert.equal(moved.gid, linux.gid, 'GID unchanged');
  assert.equal(await redis.exists(identityUserKey('default')), 0);
  assert.equal(await redis.get(`ident:linux:uid:${linux.uid}`), `user:${toId}`);
  assert.equal(JSON.parse(await redis.hget(`grant:user:${toId}`, 'os|app.use:inst-1')).subject.id, toId);
  assert.equal(JSON.parse(await redis.hget('grant:app:com.x', `user:${toId}|credential.read:TOKEN`)).scope.id, toId);
  assert.equal(await redis.hget('grant:app:com.x', 'user:default|credential.read:TOKEN'), null);
  assert.deepEqual((await redis.smembers('grant:idx')).sort(), ['grant:app:com.x', `grant:user:${toId}`]);
  assert.equal(JSON.parse(await redis.get(`user/${toId}/prefs:theme`)).value, 'dark');
  assert.ok(existsSync(join(dataDir, `aura/home/${toId}/.profile`)) && !existsSync(join(dataDir, 'aura/home/default')));
  assert.ok(existsSync(join(dataDir, `scopes/users/${toId}/apps`)));
  // App Hosts: the same installation, host and label, now under the new id (the gateway's relay claim names it).
  assert.deepEqual(await appHostKeysNaming('default'), [], 'no App Host key or value names the old id');
  assert.equal(await redis.get(`apphost:bind:user:${toId}:com.example.notes`), app.installation.installationId);
  const inst = await asOwner(toId, () => appHosts.findInstallation('com.example.notes', 'user'));
  assert.equal(inst.installationId, app.installation.installationId);
  assert.equal(inst.userId, toId);
  const [hostRec] = await appHosts.listForApp('com.example.notes');
  assert.deepEqual(hostRec.instanceScope, { kind: 'user', userId: toId });
  assert.equal(hostRec.baseName, app.record.baseName, 'the host name is kept');
  const resolved = await appHosts.resolveLabel(app.record.baseName);
  assert.equal(resolved.status, 'active');
  const rows = await audit.list(50);
  assert.ok(rows.some((e) => e.action === 'auth.login' && e.actor === 'user:default'), 'history is never rewritten');
  assert.equal(rows.filter((e) => e.action === 'user-id.migrated').length, 1, 'one migration audit row');
  assert.equal(existsSync(join(userIdMigrationDir(dataDir), 'armed.json')), false, 'one-shot');
  assert.deepEqual((await runUserIdMigrationAtBoot(deps)), { ran: 'none' });
  const st = await userIdMigrationStatus(deps);
  assert.equal(st.report, null);
  assert.ok(st.journals[0].steps.every((s) => !('pre' in s)), 'the owner view never carries captured values');
});

test('M2: exact rollback until finalize; finalize is validated, explicit and ends the window', async () => {
  const { deps, users, dataDir } = await legacySystem();
  const before = await snapshot();
  const rep = await liveUserIdReport(deps);
  await armUserIdMigration(deps, rep.digest, OWNER);
  const { journal } = await runUserIdMigrationAtBoot(deps);
  // While migrated, the system writes under the new id (vm6 20261201-025729: a desktop snapshot, preferences, App
  // Host state of a new start); the history (audit) grows.
  const to = (await users.getOwner()).id;
  await redis.set(`user/${to}/prefs:session`, JSON.stringify({ v: 1, value: { schema: 1 } }));
  await redis.set(`app/com.x/u/${to}:state`, 'x');
  await redis.hset(`apphost:install:${to}:com.example.other`, 'id', 'inst-x');
  const auditBefore = await redis.keys('audit:*');
  armUserIdRollback(deps, journal, OWNER);
  assert.equal((await runUserIdMigrationAtBoot(deps)).ran, 'rolled-back');
  assert.deepEqual(await snapshot(), before, 'every key exactly as before (also those written under the new id meanwhile)');
  for (const k of auditBefore) assert.equal(await redis.exists(k), 1, `history kept: ${k}`);
  assert.equal((await liveUserIdReport(deps)).digest, rep.digest, 'the dry-run digest is the one from before');
  assert.ok(existsSync(join(dataDir, 'aura/home/default/.profile')));
  await users.ensureOwnerId();
  assert.equal((await users.getOwner()).id, 'default');

  // Again, then finalize.
  const rep2 = await liveUserIdReport(deps);
  const { toId } = await armUserIdMigration(deps, rep2.digest, OWNER);
  const res = await runUserIdMigrationAtBoot(deps);
  assert.equal(res.ran, 'migrated');
  const fin = await userIdFinalizeReport(deps, res.journal);
  assert.ok(fin.checks.every((c) => c.ok), JSON.stringify(fin.checks));
  assert.ok(fin.parkedKeys > 0);
  const done = await finalizeUserIdMigration(deps, res.journal, OWNER);
  assert.equal(done.deleted, fin.parkedKeys);
  assert.equal((await redis.keys('ident:user-id-legacy:*')).length, 0);
  assert.equal(await users.resolveUserAlias('default'), toId, 'the alias stays forever');
  assert.equal(StepJournal.open(userIdMigrationDir(dataDir), res.journal).view().state, 'finalized');
  assert.throws(() => armUserIdRollback(deps, res.journal, OWNER), (e) => e.code === 'state');
});

test('M2 ordering rule: reidentify fails closed while a run is armed or unfinalized, naming finalize or rollback', async () => {
  const { deps, dataDir } = await legacySystem();
  assert.equal(userIdMigrationReidentifyRefusal(dataDir), null, 'nothing pending: reidentify may run');
  const refused = async (expectHint) => {
    const e = userIdMigrationReidentifyRefusal(dataDir);
    assert.ok(e, 'refused');
    assert.equal(e.status, 409);
    assert.equal(e.body.error, 'user-id-migration-unfinalized');
    assert.equal(e.body.category, 'conflict');
    assert.match(e.body.hint, expectHint);
    const before = await snapshot();
    await assert.rejects(reidentifyData(dataDir), (err) => err.code === 'user-id-migration-unfinalized');
    assert.equal(existsSync(`${defaultIdentityKeyFile(dataDir)}.next`), false, 'refused before any key is staged');
    assert.deepEqual(await snapshot(), before, 'nothing changed');
  };
  const rep = await liveUserIdReport(deps);
  await armUserIdMigration(deps, rep.digest, OWNER);
  await refused(/start the shell.*aura admin user-id finalize.*aura admin user-id rollback/);
  const { journal } = await runUserIdMigrationAtBoot(deps);
  await refused(new RegExp(`aura admin user-id finalize ${journal} .*aura admin user-id rollback ${journal}`));
  armUserIdRollback(deps, journal, OWNER);
  await refused(/start the shell/);
  assert.equal((await runUserIdMigrationAtBoot(deps)).ran, 'rolled-back');
  assert.equal(userIdMigrationReidentifyRefusal(dataDir), null, 'rolled back: reidentify may run');
  await deps.users.ensureOwnerId();
  await armUserIdMigration(deps, (await liveUserIdReport(deps)).digest, OWNER);
  const res = await runUserIdMigrationAtBoot(deps);
  await refused(/finalize/);
  await finalizeUserIdMigration(deps, res.journal, OWNER);
  assert.equal(userIdMigrationReidentifyRefusal(dataDir), null, 'finalized: reidentify may run');
});

test('M2: a run that failed mid-way is rolled back at boot (fail closed to the old id); a blocker found at boot runs nothing', async () => {
  const { deps, users, dataDir } = await legacySystem();
  const before = await snapshot();
  const rep = await liveUserIdReport(deps);
  const { toId } = await armUserIdMigration(deps, rep.digest, OWNER);
  const dir = userIdMigrationDir(dataDir);
  const armed = JSON.parse(readFileSync(join(dir, 'armed.json'), 'utf-8'));
  const { userIdSteps } = await import('../dist/auth/userIdMigration.js');
  const steps = userIdSteps(deps, 'default', toId);
  const failing = [...steps.slice(0, 2), { ...steps[2], apply: async () => { throw new Error('disk full'); } }];
  const j = StepJournal.create(dir, { kind: 'user-id', id: `default-to-${toId}`, planDigest: armed.digest, steps: steps.map((s) => s.id) });
  await assert.rejects(j.run(armed.digest, failing));
  assert.equal(j.view().state, 'failed');
  assert.ok(await users.isOwner(toId), 'the kv step had applied');
  const res = await runUserIdMigrationAtBoot(deps);
  assert.equal(res.ran, 'rolled-back', res.error);
  assert.deepEqual(await snapshot(), before);
  await users.ensureOwnerId();
  assert.equal((await users.getOwner()).id, 'default');
  await assert.rejects(finalizeUserIdMigration(deps, res.journal, OWNER), (e) => e.code === 'not-validated');
  assert.equal(await redis.exists(userAliasKey('default')), 0);

  // Something takes the target directory after the owner armed: the boot re-checks and runs nothing.
  const rep2 = await liveUserIdReport(deps);
  const { toId: to2 } = await armUserIdMigration(deps, rep2.digest, OWNER);
  mkdirSync(join(dataDir, `aura/home/${to2}`), { recursive: true });
  const res2 = await runUserIdMigrationAtBoot(deps);
  assert.equal(res2.ran, 'failed');
  assert.match(res2.error, /exists already/);
  assert.deepEqual(await snapshot(), before);
});

test('M2: a crash after the kv step resumes at the next boot from the recorded pre-state', async () => {
  const { deps, users, dataDir } = await legacySystem();
  const rep = await liveUserIdReport(deps);
  const { toId } = await armUserIdMigration(deps, rep.digest, OWNER);
  // A boot that dies inside the storage step: the journal shows `applying`.
  const dir = userIdMigrationDir(dataDir);
  const armed = JSON.parse(readFileSync(join(dir, 'armed.json'), 'utf-8'));
  const { userIdSteps } = await import('../dist/auth/userIdMigration.js');
  const steps = userIdSteps(deps, 'default', toId);
  const crashing = [...steps.slice(0, 2), { ...steps[2], apply: async () => { throw new Error('power loss'); } }];
  const j = StepJournal.create(dir, { kind: 'user-id', id: `default-to-${toId}`, planDigest: armed.digest, steps: steps.map((s) => s.id) });
  rmSync(join(dir, 'armed.json'));
  await assert.rejects(j.run(armed.digest, crashing));
  // Mark it as an interrupted run (a kill leaves `running`), then boot.
  const f = join(dir, `default-to-${toId}.json`);
  const v = JSON.parse(readFileSync(f, 'utf-8'));
  v.state = 'running'; v.steps[2].state = 'applying'; delete v.steps[2].error;
  writeFileSync(f, JSON.stringify(v));
  const res = await runUserIdMigrationAtBoot(deps);
  assert.equal(res.ran, 'migrated', res.error);
  assert.ok(await users.isOwner(toId));
  assert.ok(existsSync(join(dataDir, `aura/home/${toId}/.profile`)));
});

test('M1: a fresh installation (owner = UUIDv7) gives its App Hosts the owner\'s id, never `default`', async () => {
  const owner = '0190a0b0-0000-7000-8000-000000000001';
  const registry = createAppHostRegistry(r);
  const { installation, record } = await asOwner(owner, () => new AppHostLifecycle(registry).sync({ appId: 'com.example.notes', originId: 'origin-1', scope: 'user', source: APP_SRC }));
  assert.equal(installation.userId, owner);
  assert.deepEqual(record.instanceScope, { kind: 'user', userId: owner });
  assert.equal((await asOwner(owner, () => registry.findInstallation('com.example.notes', 'user'))).installationId, installation.installationId);
  assert.deepEqual(await appHostKeysNaming('default'), []);
  assert.equal(await redis.get(`apphost:bind:user:${owner}:com.example.notes`), installation.installationId);
});
