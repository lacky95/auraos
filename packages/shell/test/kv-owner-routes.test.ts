// D9 S2 (ARCH-REVIEW; phase8-plan §4 "routes go through owner methods"): the scope, lock-screen and
// MRU routes reach their KV records only through one owner module each, which the tests drive over
// an in-memory KV (no Valkey).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getScopeGitRepo, scopeRecordKey, setScopeGitRepo } from '../src/lib/scopeGitRepo.ts';
import { stampLockscreen } from '../src/lib/lockscreen.ts';
import { readMru } from '../src/lib/appMru.ts';

function memKv(seed: Record<string, unknown> = {}) {
  const m = new Map<string, unknown>(Object.entries(seed));
  let closes = 0;
  const client = {
    async getValue<T>(ns: string, key: string): Promise<T | null> { return (m.has(`${ns}|${key}`) ? structuredClone(m.get(`${ns}|${key}`)) : null) as T | null; },
    async get(ns: string, key: string) { return m.has(`${ns}|${key}`) ? { value: structuredClone(m.get(`${ns}|${key}`)), updatedAt: 1 } : null; },
    async set(ns: string, key: string, value: unknown) { m.set(`${ns}|${key}`, structuredClone(value)); return { value, updatedAt: 1 }; },
    async close() { closes++; },
  };
  return { m, kv: () => client as never, closes: () => closes };
}

test('scope git repo: global and the owner scope only; set keeps the record\'s other fields, null clears', async () => {
  assert.equal(scopeRecordKey('global'), 'scopes/global');
  assert.match(scopeRecordKey('user') ?? '', /^scopes\/users\/.+/);
  for (const bad of ['system', 'constructor', '__proto__', 'users', '']) assert.equal(scopeRecordKey(bad), null, bad);
  const k = memKv({ 'os|scopes/global': { label: 'kept' } });
  await setScopeGitRepo('global', 'https://git.example/r.git', k.kv);
  assert.deepEqual(k.m.get('os|scopes/global'), { label: 'kept', gitRepo: 'https://git.example/r.git' });
  assert.equal(await getScopeGitRepo('global', k.kv), 'https://git.example/r.git');
  await setScopeGitRepo('global', null, k.kv);
  assert.deepEqual(k.m.get('os|scopes/global'), { label: 'kept' });
  assert.equal(await getScopeGitRepo('global', k.kv), null);
  assert.equal(k.closes(), 4, 'every client is closed');
});

test('scope git repo negative: another scope is refused and nothing is written; a non-string value reads as none', async () => {
  const k = memKv({ 'os|scopes/global': { gitRepo: 42 } });
  await assert.rejects(setScopeGitRepo('system', 'https://x', k.kv), /no writable record/);
  await assert.rejects(setScopeGitRepo('__proto__', 'https://x', k.kv));
  assert.deepEqual([...k.m.keys()], ['os|scopes/global'], 'nothing written');
  assert.equal(await getScopeGitRepo('system', k.kv), null);
  assert.equal(await getScopeGitRepo('global', k.kv), null);
});

test('lock screen: a stamp keeps the appearance and emits the live change once', async () => {
  const k = memKv({ 'os|lockscreen': { text: 'hi', clock: true, unlockAt: 5 } });
  const emitted: unknown[] = [];
  const v = await stampLockscreen('lockAt', { kv: k.kv, now: () => 100, emit: (c) => { emitted.push(c); } });
  assert.deepEqual(v, { text: 'hi', clock: true, unlockAt: 5, lockAt: 100 });
  assert.deepEqual(k.m.get('os|lockscreen'), v);
  assert.deepEqual(emitted, [{ namespace: 'os', key: 'lockscreen', value: v }]);
  const u = await stampLockscreen('unlockAt', { kv: k.kv, now: () => 200, emit: () => {} });
  assert.deepEqual([u.lockAt, u.unlockAt, u.text], [100, 200, 'hi']);
});

test('MRU: the user\'s map, {} when none', async () => {
  const k = memKv();
  assert.deepEqual(await readMru('u1', k.kv), {});
  assert.equal(k.closes(), 1);
});

test('the routes name no KV client of their own (owner modules only)', () => {
  for (const f of ['os/lock.ts', 'os/unlock.ts', 'scopes/index.ts', 'scopes/[id]/git-repo.ts', 'admin/apps/mru.ts']) {
    const src = readFileSync(new URL(`../src/pages/api/${f}`, import.meta.url), 'utf8');
    assert.ok(!/defaultKv|@aura\/kv-store/.test(src), `${f} reaches the KV directly`);
  }
});
