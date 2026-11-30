// D117.5 (owner Q3, RQ1 "sealed at setup", RQ2 "strictest value"): the security policy record.
// Before setup a missing record is the defaults; owner setup (or the one-time migration of an existing
// install) initializes it with a marker beside identity.key; afterwards a missing, tampered or unreadable
// record runs every option at its fail-closed value, `set` is refused, and only `reconfirm` (owner fresh
// or the host operator) recovers: the bad bytes are kept, the fail-closed values written, nothing permissive.
// @security-test access-enforce
// @security-test aura-root
// @security-test fresh-auth-require-https
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SecurityPolicyStore, SECURITY_POLICY_KEY, failClosedPolicy, resolveSecurityOptions, securityPolicyValue,
  isPolicyFailedClosed, FRESH_AUTH_REQUIRE_HTTPS,
} from '../dist/index.js';

function memoryRedis() {
  const data = new Map();
  return {
    data,
    redis: {
      get: async (k) => data.get(k) ?? null,
      set: async (k, v, nx) => { if (nx === 'NX' && data.has(k)) return null; data.set(k, v); return 'OK'; },
      eval: async (_s, _n, k, expected, next) => { if (data.get(k) !== expected) return 0; data.set(k, next); return 1; },
    },
  };
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'secpol-fc-'));
  const kv = memoryRedis();
  const store = new SecurityPolicyStore({ identityKeyFile: join(dir, 'secrets', 'identity.key'), redis: () => kv.redis, now: () => 1700000000000 });
  return { dir, kv, store };
}

test('fail-closed values are the strictest per control (RQ2), never permissive recovery switches', () => {
  const fc = failClosedPolicy();
  assert.equal(fc['access-enforce'], 'enforce');
  assert.equal(fc['aura-root'], 'disabled');
  assert.equal(fc[FRESH_AUTH_REQUIRE_HTTPS], true);
  assert.equal(fc['update-channel'], 'signed');
  assert.equal(fc['infra-public-fallback'], 'deny');
  assert.equal(fc['app-root-execution'], 'refuse');
  assert.equal(fc['infra-proxy'], undefined, 'no fail-closed value defined (OD3): keeps its default');
});

test('fresh install: before setup a missing record is the defaults (uninitialized)', async () => {
  const { store } = fixture();
  const r = await store.state();
  assert.deepEqual([r.state, r.initialized], ['uninitialized', false]);
  assert.deepEqual(r.policy, {});
  assert.equal(securityPolicyValue(r.policy, 'aura-root', {}), 'enabled');
});

test('setup initializes: the record is written, the marker created; deleting the record never looks fresh again', async () => {
  const { kv, store, dir } = fixture();
  const init = await store.initialize('setup');
  assert.deepEqual(init, { initialized: true, state: 'ok' });
  assert.ok(kv.data.has(SECURITY_POLICY_KEY));
  assert.ok(existsSync(join(dir, 'secrets', 'security-policy.initialized')));
  assert.deepEqual(await store.initialize('setup'), { initialized: false, state: 'ok' }, 'idempotent');
  kv.data.delete(SECURITY_POLICY_KEY);
  const r = await store.state();
  assert.deepEqual([r.state, isPolicyFailedClosed(r.state)], ['missing', true]);
  assert.deepEqual(r.policy, failClosedPolicy());
  assert.equal(kv.data.has(SECURITY_POLICY_KEY), false, 'never silently regenerated');
});

test('migration keeps an existing valid record (the owner\'s authorized choices) and a tampered one stays failed closed', async () => {
  const a = fixture();
  await a.store.set('aura-root', 'disabled');
  await a.store.set(FRESH_AUTH_REQUIRE_HTTPS, true);
  const before = a.kv.data.get(SECURITY_POLICY_KEY);
  assert.deepEqual(await a.store.initialize('migration'), { initialized: true, state: 'ok' });
  assert.equal(a.kv.data.get(SECURITY_POLICY_KEY), before, 'the record is kept byte for byte');
  assert.deepEqual(await a.store.get(), { 'aura-root': 'disabled', [FRESH_AUTH_REQUIRE_HTTPS]: true });

  const b = fixture();
  b.kv.data.set(SECURITY_POLICY_KEY, '{"v":1,"values":{"aura-root":"enabled"},"mac":"forged"}');
  assert.deepEqual(await b.store.initialize('migration'), { initialized: true, state: 'tampered' });
  assert.equal(b.kv.data.get(SECURITY_POLICY_KEY), '{"v":1,"values":{"aura-root":"enabled"},"mac":"forged"}', 'never overwritten');
});

test('a tampered record is failed closed even before setup; set is refused while failed closed', async () => {
  const { kv, store } = fixture();
  kv.data.set(SECURITY_POLICY_KEY, 'garbage');
  assert.equal((await store.state()).state, 'tampered');
  await assert.rejects(store.set('aura-root', 'enabled'), (e) => e.code === 'policy-failed-closed');
  assert.equal(kv.data.get(SECURITY_POLICY_KEY), 'garbage', 'set never replaces the bad record');
});

test('reconfirm: keeps the bad bytes, writes the fail-closed values, nothing permissive; then the owner sets one on purpose', async () => {
  const { kv, store, dir } = fixture();
  await store.initialize('setup');
  await store.set('aura-root', 'enabled');
  kv.data.set(SECURITY_POLICY_KEY, 'tampered-bytes');
  const r = await store.reconfirm();
  assert.equal(r.previous, 'tampered');
  assert.equal(readFileSync(r.quarantined, 'utf8'), 'tampered-bytes', 'kept for forensics');
  assert.deepEqual(readdirSync(join(dir, 'secrets', 'security-policy.quarantine')).length, 1);
  const now = await store.state();
  assert.deepEqual([now.state, now.policy], ['ok', failClosedPolicy()]);
  assert.equal(securityPolicyValue(now.policy, 'aura-root', {}), 'disabled');
  await assert.rejects(store.reconfirm(), (e) => e.code === 'policy-usable');
  await store.set('aura-root', 'enabled');
  assert.equal(securityPolicyValue(await store.get(), 'aura-root', {}), 'enabled', 'a deliberate, valid record restores the permissive choice');
});

test('reconfirm after a deleted record (missing) writes the fail-closed values; an unreadable identity key cannot be reconfirmed in the OS', async () => {
  const { kv, store, dir } = fixture();
  await store.initialize('setup');
  kv.data.delete(SECURITY_POLICY_KEY);
  const r = await store.reconfirm();
  assert.deepEqual([r.previous, r.quarantined], ['missing', null]);
  assert.equal((await store.state()).state, 'ok');
  // identity.key gone: the record can't be checked (unreadable); the host restores the key.
  rmSync(join(dir, 'secrets', 'identity.key'));
  writeFileSync(join(dir, 'secrets', 'identity.key'), 'x', { mode: 0o600 });
  const s = await store.state();
  assert.deepEqual([s.state, s.policy], ['unreadable', failClosedPolicy()]);
  await assert.rejects(store.reconfirm());
});

test('the effective view marks every policy option failed closed, with its source', async () => {
  const opts = resolveSecurityOptions(failClosedPolicy(), {}, () => null, { failedClosed: 'tampered' });
  const root = opts.find((o) => o.id === 'aura-root');
  assert.deepEqual([root.value, root.effectiveSource, root.failedClosed], ['disabled', 'failed-closed (tampered)', 'tampered']);
  const ae = opts.find((o) => o.id === 'access-enforce');
  assert.equal(ae.value, 'enforce');
  assert.equal(opts.find((o) => o.id === 'lifecycle-strict').failedClosed, undefined, 'env options are not policy options');
});
