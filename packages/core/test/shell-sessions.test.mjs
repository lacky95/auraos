// D163: the kernel's shell session records (auth/ShellSessions.ts) and the
// per-shell workspaces documents (users/userData.ts). An in-memory KV with
// the real namespace and key checks, so a key the real KvClient would refuse
// fails here too.
//
//   node --test test/shell-sessions.test.mjs   (after `tsc`)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isValidKey, isValidNamespace } from '@aura/kv-store';
import {
  DEFAULT_OS_SESSION_ID, DEFAULT_SHELL_SESSION_ID, MAX_SHELL_SESSIONS_PER_USER, SHELL_SESSION_ERROR_CODES,
  SHELL_SESSION_ID_PATTERN, SHELL_SESSION_MODES, ShellSessionError, USER_PREF_KEYS, deleteShellWorkspaces,
  isShellSessionId, normalizeShellSessionName, readShellWorkspaces, shellSessionsNamespace, shellWorkspacesKey,
  writeShellWorkspaces,
} from '../dist/index.js';
import { ShellSessionStore } from '../dist/auth/ShellSessions.js';

function memoryKv() {
  const m = new Map();
  let t = 0;
  const kv = {
    async get(ns, key) { return m.get(`${ns}:${key}`) ?? null; },
    async set(ns, key, value) {
      assert.ok(isValidNamespace(ns), `namespace ${ns}`);
      assert.ok(isValidKey(key), `key ${key}`);
      const e = { value: JSON.parse(JSON.stringify(value)), updatedAt: ++t };
      m.set(`${ns}:${key}`, e);
      return e;
    },
    async del(ns, key) { return m.delete(`${ns}:${key}`); },
    async exists(ns, key) { return m.has(`${ns}:${key}`); },
    async list(ns) { return [...m.keys()].filter((k) => k.startsWith(`${ns}:`)).map((k) => k.slice(ns.length + 1)); },
    async scan() { return [...m.keys()]; },
  };
  return { m, kv };
}

let clock = 1_000;
const storeOf = (mem) => new ShellSessionStore({ kv: () => mem.kv, now: () => ++clock });
const code = (c) => (err) => err instanceof ShellSessionError && err.code === c;

test('the contract: ids, modes, the reserved OS session and the error codes', () => {
  assert.equal(DEFAULT_SHELL_SESSION_ID, 'default');
  assert.equal(DEFAULT_OS_SESSION_ID, 'default');
  assert.equal(MAX_SHELL_SESSIONS_PER_USER, 16);
  assert.deepEqual([...SHELL_SESSION_MODES], ['mirrored', 'independent', 'new']);
  assert.deepEqual(Object.values(SHELL_SESSION_ERROR_CODES).sort(), [
    'OS_SESSION_UNSUPPORTED', 'SHELL_SESSION_DEFAULT_PROTECTED', 'SHELL_SESSION_INVALID_NAME', 'SHELL_SESSION_LIMIT', 'SHELL_SESSION_NOT_FOUND',
  ]);
  for (const ok of ['default', 'sh-AAAAAAAAAAAAAAAA', 'sh-a_b-c_d-e_f-g_h-']) assert.equal(isShellSessionId(ok), true, ok);
  for (const bad of ['', 'Default', 'sh-', 'sh-short', 'sh-AAAAAAAAAAAAAAAA/x', '../default', 'sh-AAAAAAAAAAAAAAAAA', 42, null]) {
    assert.equal(isShellSessionId(bad), false, String(bad));
  }
  assert.equal(normalizeShellSessionName('  Tablet  '), 'Tablet');
  assert.equal(normalizeShellSessionName('   '), null);
  assert.equal(normalizeShellSessionName(null), null);
  assert.equal(normalizeShellSessionName('x'.repeat(64)), 'x'.repeat(64));
  assert.equal(normalizeShellSessionName('x'.repeat(65)), undefined);
  assert.equal(normalizeShellSessionName(7), undefined);
  // The namespace is a valid per-user KV namespace, the per-shell document a valid key.
  assert.ok(isValidNamespace(shellSessionsNamespace('default')));
  assert.ok(isValidNamespace(shellSessionsNamespace('uaaaaaaaaaaaaaaa')));
  assert.ok(isValidKey(shellWorkspacesKey('sh-AAAAAAAAAAAAAAAA')));
});

test('the default shell is synthesized, listed first, and stored only for a name', async () => {
  const mem = memoryKv();
  const s = storeOf(mem);
  const [def, ...rest] = await s.list('default');
  assert.deepEqual(def, { id: 'default', userId: 'default', osSessionId: 'default', createdAt: 0, lastAttachedAt: 0 });
  assert.deepEqual(rest, []);
  assert.deepEqual(await s.get('default', 'default'), def);
  assert.equal(mem.m.size, 0, 'nothing stored');
  assert.equal(await s.touch('default', 'default'), true);
  assert.ok(await s.attach('default', 'default'));
  assert.equal(mem.m.size, 0, 'attaching to the default shell stores nothing');

  const named = await s.rename('default', 'default', '  Desk  ');
  assert.equal(named.name, 'Desk');
  assert.equal(mem.m.size, 1);
  assert.equal((await s.get('default', 'default')).name, 'Desk');
  const cleared = await s.rename('default', 'default', '');
  assert.equal(cleared.name, undefined);
  assert.equal(mem.m.size, 0, 'no name, no record');
});

test('the default shell can never be deleted', async () => {
  const s = storeOf(memoryKv());
  await assert.rejects(s.delete('default', 'default'), code('SHELL_SESSION_DEFAULT_PROTECTED'));
  await assert.rejects(s.delete('uaaaaaaaaaaaaaaa', 'default'), code('SHELL_SESSION_DEFAULT_PROTECTED'));
  assert.ok(await s.get('default', 'default'));
});

test('create, get, rename, touch, delete', async () => {
  const mem = memoryKv();
  const s = storeOf(mem);
  const a = await s.create('default', { name: ' Tablet ' });
  assert.match(a.id, SHELL_SESSION_ID_PATTERN);
  assert.equal(a.name, 'Tablet');
  assert.equal(a.osSessionId, 'default');
  assert.equal(a.userId, 'default');
  assert.equal(a.lastAttachedAt, a.createdAt);
  const b = await s.create('default');
  assert.equal(b.name, undefined);
  assert.notEqual(a.id, b.id);
  assert.deepEqual((await s.list('default')).map((r) => r.id), ['default', a.id, b.id]);
  assert.deepEqual(await s.get('default', a.id), a);

  const r = await s.rename('default', b.id, 'Phone');
  assert.equal(r.name, 'Phone');
  assert.equal((await s.rename('default', b.id, null)).name, undefined);
  await assert.rejects(s.rename('default', b.id, 'x'.repeat(65)), code('SHELL_SESSION_INVALID_NAME'));
  await assert.rejects(s.create('default', { name: 'x'.repeat(65) }), code('SHELL_SESSION_INVALID_NAME'));

  const before = (await s.get('default', a.id)).lastAttachedAt;
  assert.equal(await s.touch('default', a.id, before + 5_000), true);
  assert.equal((await s.get('default', a.id)).lastAttachedAt, before + 5_000);
  assert.equal(await s.touch('default', a.id, before), true);
  assert.equal((await s.get('default', a.id)).lastAttachedAt, before + 5_000, 'never moves back');
  const attached = await s.attach('default', a.id);
  assert.ok(attached.lastAttachedAt >= before + 5_000);

  assert.equal(await s.delete('default', a.id), true);
  assert.equal(await s.get('default', a.id), null);
  assert.equal(await s.delete('default', a.id), false);
  assert.equal(await s.touch('default', a.id), false);
  assert.equal(await s.attach('default', a.id), null);
  assert.equal(await s.rename('default', a.id, 'x'), null);
});

test('at most 16 shells per user (the default one included), also under parallel creates', async () => {
  const s = storeOf(memoryKv());
  const results = await Promise.allSettled(Array.from({ length: 20 }, () => s.create('default')));
  const made = results.filter((r) => r.status === 'fulfilled');
  const refused = results.filter((r) => r.status === 'rejected');
  assert.equal(made.length, MAX_SHELL_SESSIONS_PER_USER - 1);
  assert.equal(refused.length, 5);
  assert.ok(refused.every((r) => r.reason.code === 'SHELL_SESSION_LIMIT' && r.reason.status === 409));
  assert.equal((await s.list('default')).length, MAX_SHELL_SESSIONS_PER_USER);
  // Another user's limit is their own.
  assert.ok(await s.create('uaaaaaaaaaaaaaaa'));
  // Deleting one frees a slot.
  await s.delete('default', made[0].value.id);
  assert.ok(await s.create('default'));
});

test('New Session is reserved: create refuses another AuraOS session', async () => {
  const s = storeOf(memoryKv());
  await assert.rejects(s.create('default', { osSessionId: 'new' }), code('OS_SESSION_UNSUPPORTED'));
  await assert.rejects(s.create('default', { osSessionId: 'os-2' }), code('OS_SESSION_UNSUPPORTED'));
  assert.equal((await s.create('default', { osSessionId: 'default' })).osSessionId, 'default');
});

test('another user\'s shell reads as unknown: get, rename, delete, touch and attach find nothing', async () => {
  const mem = memoryKv();
  const s = storeOf(mem);
  const mine = await s.create('default', { name: 'Mine' });
  const bob = 'uaaaaaaaaaaaaaaa';
  assert.equal(await s.get(bob, mine.id), null);
  assert.equal(await s.rename(bob, mine.id, 'Stolen'), null);
  assert.equal(await s.delete(bob, mine.id), false);
  assert.equal(await s.touch(bob, mine.id), false);
  assert.equal(await s.attach(bob, mine.id), null);
  assert.deepEqual((await s.list(bob)).map((r) => r.id), ['default']);
  assert.equal((await s.get('default', mine.id)).name, 'Mine', 'untouched');
  // A record copied into another user's namespace names its own user: not trusted there.
  mem.m.set(`${shellSessionsNamespace(bob)}:${mine.id}`, { value: { ...mine }, updatedAt: 1 });
  assert.equal(await s.get(bob, mine.id), null);
  // Malformed user ids and shell ids find nothing and write nothing.
  assert.equal(await s.get('../default', mine.id), null);
  assert.equal(await s.get('default', `${mine.id}/x`), null);
  assert.deepEqual(await s.list('a b'), []);
});

test('listExpired: created shells no client attached to for the given age; never the default one', async () => {
  let now = 10_000;
  const mem = memoryKv();
  const st = new ShellSessionStore({ kv: () => mem.kv, now: () => now });
  const old = await st.create('default');
  now = 50_000;
  const fresh = await st.create('default');
  now = 100_000;
  assert.deepEqual((await st.listExpired('default', 60_000)).map((r) => r.id), [old.id]);
  await st.touch('default', old.id, 99_000);
  assert.deepEqual((await st.listExpired('default', 60_000)).map((r) => r.id), []);
  assert.deepEqual((await st.listExpired('default', 500)).map((r) => r.id).sort(), [old.id, fresh.id].sort());
});

test('per-shell workspaces: the default shell is the `workspaces` pref with its os fallback; others a sub-key without one', async () => {
  const { m, kv } = memoryKv();
  assert.ok(USER_PREF_KEYS.includes('workspaces'));
  assert.ok(!USER_PREF_KEYS.some((k) => k.startsWith('workspaces/')), 'USER_PREF_KEYS unchanged');
  const legacy = { workspaces: [{ id: 'ws-1', members: ['old'] }], activeWorkspaceId: 'ws-1' };
  await kv.set('os', 'workspaces', legacy);
  const id = 'sh-AAAAAAAAAAAAAAAA';

  assert.deepEqual((await readShellWorkspaces(kv, 'default', 'default')).value, legacy, 'default: os fallback');
  assert.equal(await readShellWorkspaces(kv, 'default', id), null, 'another shell: no fallback');

  const own = { workspaces: [{ id: 'ws-1', members: ['a'] }], activeWorkspaceId: 'ws-1' };
  const other = { workspaces: [{ id: 'ws-1', members: ['b'] }], activeWorkspaceId: 'ws-1' };
  const e1 = await writeShellWorkspaces(kv, 'default', 'default', own);
  const e2 = await writeShellWorkspaces(kv, 'default', id, other);
  assert.notEqual(e1.updatedAt, e2.updatedAt);
  assert.ok(m.has('user/default/prefs:workspaces'));
  assert.ok(m.has(`user/default/prefs:workspaces/${id}`));
  assert.deepEqual((await readShellWorkspaces(kv, 'default', 'default')).value, own);
  assert.deepEqual((await readShellWorkspaces(kv, 'default', id)).value, other);
  assert.deepEqual(m.get('os:workspaces').value, legacy, 'the shared value stays for the fallback');

  assert.equal(await deleteShellWorkspaces(kv, 'default', id), true);
  assert.equal(await readShellWorkspaces(kv, 'default', id), null);
  await assert.rejects(deleteShellWorkspaces(kv, 'default', 'default'), /never deleted/);
  await assert.rejects(readShellWorkspaces(kv, 'default', '../x'), /invalid shell session id/);
  await assert.rejects(writeShellWorkspaces(kv, 'default', 'sh-x', own), /invalid shell session id/);
  assert.equal(shellWorkspacesKey('default'), 'workspaces');
  // userData restates the id rules (no import of auth): both must agree.
  for (const x of ['default', 'sh-AAAAAAAAAAAAAAAA', 'sh-a_b-c_d-e_f-g_h-', 'sh-short', 'Default', 'sh-AAAAAAAAAAAAAAAAA', '']) {
    assert.equal(shellWorkspacesKey(x) !== null, isShellSessionId(x), x);
  }
  assert.equal(shellWorkspacesKey('nope'), null);
});
