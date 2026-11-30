// The `identity` contract suite (Phase 8 C, D97 A4; plan §3.5): the one Linux
// identity registry (D70, D84) and the spawn identity providers built on it,
// run over fakes only.
//
//   runIdentityContract(factory, fakes, { gaps })
//     fakes()          fresh ports per case: { kv, clock: { now(), advance(ms) },
//                        hwmFile (a path in an empty temp dir; the high-water-mark file),
//                        accounts: Map userId → { username, disabled } }
//     factory(ports)   { store: LinuxIdentityStore (ensureUser, ensureApp, getUser, getApp, retire,
//                                                  listUsers, listApps, check, readHighWaterMark),
//                        appProvider: SpawnIdentityProvider (appIdentityProvider over the store),
//                        sessionProvider: SpawnIdentityProvider (sessionHostIdentityProvider over
//                                         appProvider; user environments are `com.example.term`) }
//
// Contract: logical uid/gid pairs from fixed ranges (owner 1000, users from
// 100000, apps from 200000), gid = uid, allocated lazily and idempotently,
// keyed by user or by installation (never by instance), never reused: a
// tombstone per uid is kept forever, and the high-water mark on disk keeps
// a restored (older or empty) KV from handing a uid out twice. Errors:
// `LinuxIdentityError` with `code` invalid-id | range-exhausted | uid-taken |
// hwm-unwritable | not-settled | corrupt; the providers fail closed with
// `AppIdentityError` / `SessionIdentityError` (never a root fallback).
// State: `ident:linux:*` keys and the mark file. Events: none.

import assert from 'node:assert/strict';
import { readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { assertPlain, caseFactory, failure, isolationGuard, keysOutside } from '../harness.mjs';

const TERM = 'com.example.term';

export function runIdentityContract(factory, fakes, { gaps = {} } = {}) {
  const guard = isolationGuard('identity');
  const contractCase = caseFactory('identity', gaps);
  const setup = () => { const ports = fakes(); return { ports, ...factory(ports) }; };
  const code = async (fn, expected, name = 'LinuxIdentityError') => {
    const err = await failure(fn);
    assert.equal(err.name, name, `${err.name}: ${err.message}`);
    if (expected) assert.equal(err.code, expected, err.message);
    return err;
  };

  contractCase('owner', 'the owner (`default`) is 1000:1000, active, with its tombstone; idempotent', async () => {
    const { store, ports } = setup();
    const rec = await store.ensureUser('default');
    assert.deepEqual(rec, { userId: 'default', allocatedAt: new Date(ports.clock.now()).toISOString(), state: 'active', uid: 1000, gid: 1000 });
    assertPlain(rec, 'the record');
    assert.equal(ports.kv.peek.get('ident:linux:uid:1000'), 'user:default');
    ports.clock.advance(1000);
    assert.deepEqual(await store.ensureUser('default'), rec, 'the same record again, not re-allocated');
    assert.deepEqual(await store.getUser('default'), rec);
  });

  contractCase('users', 'users get the next free uid from 100000, gid = uid; each user keeps its own', async () => {
    const { store } = setup();
    const alice = await store.ensureUser('alice');
    const bob = await store.ensureUser('bob');
    assert.deepEqual([alice.uid, alice.gid, bob.uid, bob.gid], [100_000, 100_000, 100_001, 100_001]);
    assert.equal((await store.ensureUser('alice')).uid, 100_000);
    assert.equal(await store.getUser('carol'), null, 'get never allocates');
  });

  contractCase('apps', 'app identities from 200000, keyed by installation (never by instance or app id)', async () => {
    const { store } = setup();
    const a = await store.ensureApp('inst-1', 'com.example.a');
    assert.deepEqual([a.uid, a.gid, a.installationId, a.appId, a.state], [200_000, 200_000, 'inst-1', 'com.example.a', 'active']);
    const same = await store.ensureApp('inst-1', 'com.example.renamed');
    assert.deepEqual(same, a, 'the installation keeps its identity');
    assert.equal((await store.ensureApp('inst-2', 'com.example.a')).uid, 200_001, 'a reinstall is a new installation, a new uid');
    assert.deepEqual(await store.getApp('inst-1'), a);
    assert.equal(await store.getApp('inst-9'), null);
  });

  contractCase('invalid-id', 'an invalid user, installation or app id is `invalid-id`; a get of one is null', async () => {
    const { store, ports } = setup();
    await code(() => store.ensureUser('Not Valid'), 'invalid-id');
    await code(() => store.ensureUser(''), 'invalid-id');
    await code(() => store.ensureApp('../etc', 'com.example.a'), 'invalid-id');
    await code(() => store.ensureApp('inst-1', 'bad app id'), 'invalid-id');
    assert.equal(await store.getUser('Not Valid'), null);
    assert.equal(await store.getApp('../etc'), null);
    assert.deepEqual(ports.kv.writes, [], 'a refusal writes nothing');
  });

  contractCase('retire', 'retire: the record turns retired, its tombstone stays, its uid is never handed out again', async () => {
    const { store, ports } = setup();
    const alice = await store.ensureUser('alice');
    assert.equal(await store.retire('user', 'alice'), true);
    assert.equal((await store.getUser('alice')).state, 'retired');
    assert.equal(await store.retire('user', 'alice'), true, 'idempotent');
    assert.equal(ports.kv.peek.get(`ident:linux:uid:${alice.uid}`), 'user:alice');
    assert.equal((await store.ensureUser('alice')).state, 'retired', 'ensure never revives or re-allocates a retired identity');
    assert.notEqual((await store.ensureUser('carol')).uid, alice.uid);
    assert.equal(await store.retire('user', 'nobody'), false);
    const app = await store.ensureApp('inst-1', 'com.example.a');
    assert.equal(await store.retire('app', 'inst-1'), true);
    assert.equal((await store.getApp('inst-1')).uid, app.uid);
  });

  contractCase('restore', 'never reused across a KV restore: an emptied KV allocates above the high-water mark', async () => {
    const { store, ports } = setup();
    await store.ensureUser('alice');
    const bob = await store.ensureUser('bob');
    const app = await store.ensureApp('inst-1', 'com.example.a');
    const hwm = store.readHighWaterMark();
    assert.ok(hwm.user >= bob.uid && hwm.app >= app.uid, 'the mark covers every handed-out uid');
    await ports.kv.flushall();
    assert.ok((await store.ensureUser('carol')).uid > bob.uid);
    assert.ok((await store.ensureApp('inst-2', 'com.example.a')).uid > app.uid);
  });

  contractCase('tombstone', 'a uid held by a tombstone is skipped; the owner\'s uid held by another principal is `uid-taken`', async () => {
    const { store, ports } = setup();
    ports.kv.seed((s) => { s.set('ident:linux:uid:100000', 'user:ghost'); s.set('ident:linux:uid:1000', 'user:mallory'); });
    assert.equal((await store.ensureUser('alice')).uid, 100_001);
    await code(() => store.ensureUser('default'), 'uid-taken');
    assert.equal(await store.getUser('default'), null);
  });

  contractCase('hwm', 'the mark file: written before a uid is committed, never lowered, mode 0600; a corrupt one refuses to allocate', async () => {
    const { store, ports } = setup();
    assert.equal(store.readHighWaterMark(), null, 'no file yet');
    const alice = await store.ensureUser('alice');
    assert.equal(statSync(ports.hwmFile).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(ports.hwmFile, 'utf-8')).user, alice.uid);
    writeFileSync(ports.hwmFile, 'not json');
    await code(() => store.ensureUser('bob'), 'corrupt');
    assert.throws(() => store.readHighWaterMark(), (e) => e.code === 'corrupt');
  });

  contractCase('range-exhausted', 'a range past its last uid is `range-exhausted`', async () => {
    const { store, ports } = setup();
    mkdirSync(dirname(ports.hwmFile), { recursive: true });
    writeFileSync(ports.hwmFile, JSON.stringify({ user: 199_999, app: 299_999 }), { mode: 0o600 });
    await code(() => store.ensureUser('alice'), 'range-exhausted');
    await code(() => store.ensureApp('inst-1', 'com.example.a'), 'range-exhausted');
    assert.equal(await store.getUser('alice'), null);
  });

  contractCase('concurrent', 'concurrent ensures: one uid per principal, distinct uids across principals', async () => {
    const { store } = setup();
    const same = await Promise.all([store.ensureUser('alice'), store.ensureUser('alice'), store.ensureUser('alice')]);
    assert.equal(new Set(same.map((r) => r.uid)).size, 1);
    const many = await Promise.all(['b1', 'b2', 'b3', 'b4'].map((u) => store.ensureUser(u)));
    assert.equal(new Set([...many, same[0]].map((r) => r.uid)).size, 5);
  });

  contractCase('check', 'check: a clean registry has no findings; a broken tombstone is named, never a value', async () => {
    const { store, ports } = setup();
    await store.ensureUser('default');
    await store.ensureUser('alice');
    await store.ensureApp('inst-1', 'com.example.a');
    const ok = await store.check();
    assert.deepEqual(ok.findings, []);
    assert.deepEqual([ok.users, ok.apps, ok.ownerUid], [2, 1, 1000]);
    assertPlain(ok, 'the check');
    ports.kv.seed((s) => s.set('ident:linux:uid:100000', 'user:bob'));
    const bad = await store.check();
    assert.equal(bad.findings.length, 1);
    assert.match(bad.findings[0], /uid 100000: tombstone names another principal/);
  });

  contractCase('list', 'listUsers / listApps: every record, in key order', async () => {
    const { store } = setup();
    await store.ensureUser('bob');
    await store.ensureUser('alice');
    await store.ensureApp('inst-2', 'com.example.b');
    await store.ensureApp('inst-1', 'com.example.a');
    assert.deepEqual((await store.listUsers()).map((r) => r.userId), ['alice', 'bob']);
    assert.deepEqual((await store.listApps()).map((r) => r.installationId), ['inst-1', 'inst-2']);
  });

  contractCase('ownership', 'state ownership: writes only `ident:linux:*`, leaves foreign keys alone; a second store over the same ports agrees', async () => {
    const { store, ports } = setup();
    ports.kv.seed((s) => { s.set('ident:other', 'foreign'); s.set('user:alice', 'foreign'); });
    await store.ensureUser('alice');
    await store.ensureApp('inst-1', 'com.example.a');
    await store.retire('app', 'inst-1');
    assert.deepEqual(keysOutside(ports.kv, ['ident:linux:']), []);
    assert.equal(ports.kv.peek.get('user:alice'), 'foreign');
    const second = factory(ports).store;
    assert.deepEqual(await second.getUser('alice'), await store.getUser('alice'));
    assert.equal((await second.ensureUser('bob')).uid, 100_001, 'it continues the same counter');
  });

  contractCase('app-provider', 'app provider: root (or no runAs) stays root; `app` gets the installation\'s identity; fail closed, never a root fallback', async () => {
    const { store, appProvider } = setup();
    assert.deepEqual(await appProvider.identityFor({ appId: 'com.example.a', installationId: 'inst-1' }), { uid: 0, gid: 0, range: 'root' });
    assert.deepEqual(await appProvider.identityFor({ appId: 'com.example.a', runAs: 'root', installationId: 'inst-1' }), { uid: 0, gid: 0, range: 'root' });
    const id = await appProvider.identityFor({ appId: 'com.example.a', runAs: 'app', installationId: 'inst-1' });
    assert.deepEqual(id, { uid: 200_000, gid: 200_000, range: 'app' });
    assert.deepEqual(await appProvider.identityFor({ appId: 'com.example.a', runAs: 'app', installationId: 'inst-1' }), id, 'stable across starts');
    await code(() => appProvider.identityFor({ appId: 'com.example.a', runAs: 'app', installationId: null }), undefined, 'AppIdentityError');
    await code(() => appProvider.identityFor({ appId: 'bad id', runAs: 'app', installationId: 'inst-2' }), undefined, 'AppIdentityError');
    await store.retire('app', 'inst-1');
    await code(() => appProvider.identityFor({ appId: 'com.example.a', runAs: 'app', installationId: 'inst-1' }), undefined, 'AppIdentityError');
  });

  contractCase('session-provider', 'session provider: a user environment runs as its user (owner range for the owner); fail closed on no user, no or a disabled account', async () => {
    const { store, sessionProvider, ports } = setup();
    ports.accounts.set('alice', { username: 'alice', disabled: false, homePath: '/home/alice' });
    ports.accounts.set('default', { username: 'owner', disabled: false, homePath: '/home/owner' });
    ports.accounts.set('dave', { username: 'dave', disabled: true });
    assert.deepEqual(await sessionProvider.identityFor({ appId: 'com.example.a', installationId: 'inst-1' }), { uid: 0, gid: 0, range: 'root' }, 'not a user environment: the base provider');
    const alice = await sessionProvider.identityFor({ appId: TERM, installationId: 'inst-t', userId: 'alice' });
    assert.deepEqual(alice, { uid: 100_000, gid: 100_000, range: 'user', userId: 'alice', account: 'alice', home: '/home/alice' });
    assert.equal((await sessionProvider.identityFor({ appId: TERM, installationId: 'inst-t', userId: 'default' })).range, 'owner');
    const err = 'SessionIdentityError';
    await code(() => sessionProvider.identityFor({ appId: TERM, installationId: 'inst-t' }), undefined, err);
    await code(() => sessionProvider.identityFor({ appId: TERM, installationId: 'inst-t', userId: 'dave' }), undefined, err);
    await code(() => sessionProvider.identityFor({ appId: TERM, installationId: 'inst-t', userId: 'erin' }), undefined, err);
    await code(() => sessionProvider.identityFor({ appId: TERM, installationId: 'inst-t', userId: 'alice', homeEnvironment: 'private', runAs: 'root' }), undefined, err);
    const userApp = await sessionProvider.identityFor({ appId: TERM, installationId: 'inst-t', userId: 'alice', homeEnvironment: 'private', runAs: 'app' });
    assert.equal(userApp.userApp, true);
    await store.retire('user', 'alice');
    await code(() => sessionProvider.identityFor({ appId: TERM, installationId: 'inst-t', userId: 'alice' }), undefined, err);
  });

  guard.finish();
}
