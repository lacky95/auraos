// D117.5 (owner Q3, RQ1 "sealed at setup", RQ2 "strictest value"): the security policy record.
// Before setup a missing record is the defaults; owner setup (or the one-time migration of an existing
// install) initializes it with a marker beside identity.key; afterwards a missing, tampered or unreadable
// record runs every option at its fail-closed value, `set` is refused, and only `reconfirm` (owner fresh
// or the host operator) recovers: the bad bytes are kept, the fail-closed values written, nothing permissive.
// @security-test access-enforce
// @security-test aura-root
// @security-test fresh-auth-require-https
// @security-test lifecycle-strict
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SecurityPolicyStore, SECURITY_POLICY_KEY, failClosedPolicy, resolveSecurityOptions, securityPolicyValue,
  isPolicyFailedClosed, FRESH_AUTH_REQUIRE_HTTPS, untrustedPolicyHints, SECURITY_POLICY_EXT_KEY, SECURITY_POLICY_MAIN_IDS,
} from '../dist/index.js';
import { SEALED_GENERATIONS_DIR, SealGenerations, SealedPolicyRecord, noteSealEpoch, sealedMac } from '../dist/security/SealedPolicyRecord.js';
import { SECURITY_OPTIONS, parseOptionValue, securityOption } from '../dist/security/options.js';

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
  assert.equal(fc['lifecycle-strict'], 'strict');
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
  assert.deepEqual(init, { initialized: true, state: 'ok', values: 'defaults' });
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
  assert.deepEqual(await a.store.initialize('migration'), { initialized: true, state: 'ok', values: 'kept' });
  assert.equal(a.kv.data.get(SECURITY_POLICY_KEY), before, 'the record is kept byte for byte');
  assert.deepEqual(await a.store.get(), { 'aura-root': 'disabled', [FRESH_AUTH_REQUIRE_HTTPS]: true });

  const b = fixture();
  b.kv.data.set(SECURITY_POLICY_KEY, '{"v":1,"values":{"aura-root":"enabled"},"mac":"forged"}');
  assert.deepEqual(await b.store.initialize('migration'), { initialized: false, state: 'tampered' }, 'questionable state is never sealed');
  assert.equal(b.kv.data.get(SECURITY_POLICY_KEY), '{"v":1,"values":{"aura-root":"enabled"},"mac":"forged"}', 'never overwritten');
  assert.equal(existsSync(join(b.dir, 'secrets', 'security-policy.initialized')), false, 'no marker: the owner intervenes');
  assert.deepEqual((await b.store.state()).policy, failClosedPolicy(), 'failed closed meanwhile');
  assert.deepEqual(await b.store.initialize('migration'), { initialized: false, state: 'tampered' }, 'every start: still refused');
  // The owner's explicit recovery completes the initialization; then the migration has nothing to do.
  await b.store.reconfirm();
  assert.ok(existsSync(join(b.dir, 'secrets', 'security-policy.initialized')));
  assert.deepEqual(await b.store.initialize('migration'), { initialized: false, state: 'ok' });
});

test('migration of an install without a record writes exactly the defaults that ran: nothing strengthened or weakened', async () => {
  const { store } = fixture();
  const before = await store.state();
  assert.deepEqual(await store.initialize('migration'), { initialized: true, state: 'ok', values: 'defaults' });
  const after = await store.state();
  assert.deepEqual(after.policy, before.policy, 'the same (empty) policy: every option at the value it had');
  assert.deepEqual(resolveSecurityOptions(after.policy, {}).map((o) => [o.id, o.value]), resolveSecurityOptions(before.policy, {}).map((o) => [o.id, o.value]));
});

test('initialization and reconfirm are concurrency-safe: one writer wins, the record is never overwritten twice', async () => {
  const { kv, store } = fixture();
  const [x, y] = await Promise.all([store.initialize('setup'), store.initialize('migration')].map((p) => p.catch((e) => e)));
  assert.equal([x, y].filter((r) => r.initialized === true).length >= 1, true);
  assert.equal((await store.state()).state, 'ok');
  kv.data.set(SECURITY_POLICY_KEY, 'bad');
  const results = await Promise.allSettled([store.reconfirm(), store.reconfirm()]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1, 'exactly one recovery writes');
  assert.equal((await store.state()).state, 'ok');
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

test('reconfirm-quarantine-hint: a tampered record\'s permissive values come back as untrusted hints only, never applied', async () => {
  const { kv, store } = fixture();
  await store.initialize('setup');
  await store.set('update-channel', 'main');
  // A Valkey writer flips a value and breaks the MAC: the record is tampered.
  const sealed = JSON.parse(kv.data.get(SECURITY_POLICY_KEY));
  kv.data.set(SECURITY_POLICY_KEY, JSON.stringify({ ...sealed, values: { ...sealed.values, 'access-enforce': 'off', 'unknown-id': 'x', 'app-root-execution': 'bogus' } }));
  const r = await store.reconfirm();
  assert.deepEqual(r.untrustedHints, [{ id: 'access-enforce', value: 'off' }, { id: 'update-channel', value: 'main' }],
    'only known policy ids with valid values that differ from the fail-closed value; unknown ids and invalid values dropped');
  const now = await store.state();
  assert.deepEqual(now.policy, failClosedPolicy(), 'nothing from the hint is restored');
  assert.equal(securityPolicyValue(now.policy, 'access-enforce', {}), 'enforce');
  assert.deepEqual(untrustedPolicyHints('not json'), []);
  assert.deepEqual(untrustedPolicyHints(null), []);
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
  const lc = opts.find((o) => o.id === 'lifecycle-strict');
  assert.deepEqual([lc.value, lc.failedClosed], ['strict', 'tampered'], 'D117.11: a policy option since R4');
  assert.equal(opts.find((o) => o.id === 'relay-strict').failedClosed, undefined, 'env options are not policy options');
});

test('D117.9 reset: default removes the ids from the sealed record, secure writes every baseline; refused while failed closed', async () => {
  const { kv, store } = fixture();
  await store.initialize('setup');
  await store.set(FRESH_AUTH_REQUIRE_HTTPS, true);
  await store.set('access-enforce', 'report');
  const one = await store.reset([FRESH_AUTH_REQUIRE_HTTPS]);
  assert.deepEqual(one, { ok: true, changes: [{ id: FRESH_AUTH_REQUIRE_HTTPS, previous: true, value: false }] });
  assert.deepEqual(await store.get(), { 'access-enforce': 'report' }, 'only the named id is removed');
  assert.deepEqual(await store.reset([FRESH_AUTH_REQUIRE_HTTPS]), { ok: true, changes: [] }, 'idempotent');
  await assert.rejects(store.reset(['lifecycle-x']), /unknown security option/);
  await assert.rejects(store.reset(['password-policy']), (e) => e.code === 'not-writable');
  const sec = await store.reset('all', 'secure');
  assert.equal(sec.ok, true);
  const p = await store.get();
  assert.equal(p['access-enforce'], 'enforce');
  assert.equal(p[FRESH_AUTH_REQUIRE_HTTPS], true, 'the secure baseline, not the open-by-decision default');
  assert.equal(p['aura-root'], 'disabled');
  assert.equal(p['infra-proxy'], undefined, 'no baseline (OD3): removed, its default runs');
  assert.equal((await store.state()).state, 'ok');
  const all = await store.reset('all');
  assert.equal(all.ok, true);
  assert.deepEqual(await store.get(), {});
  kv.data.set(SECURITY_POLICY_KEY, 'tampered');
  await assert.rejects(store.reset('all'), (e) => e.code === 'policy-failed-closed');
  assert.equal(kv.data.get(SECURITY_POLICY_KEY), 'tampered', 'never replaced by a reset');
  kv.data.delete(SECURITY_POLICY_KEY);
  await assert.rejects(store.reset('all', 'secure'), (e) => e.code === 'policy-failed-closed', 'missing after setup: reconfirm, not reset');
});

test('D117.11 (Q14, RQ8): a new install runs lifecycle-strict at strict; an existing one is recorded once: strict only with readiness or the host\'s strict, else an audited warn', async () => {
  // New installation: owner setup marks the decision; the default (strict) runs, nothing is written.
  const fresh = fixture();
  await fresh.store.initialize('setup');
  assert.equal(fresh.store.lifecycleStrictDecided(), true);
  assert.equal(securityPolicyValue(await fresh.store.get(), 'lifecycle-strict', {}), 'strict');
  assert.deepEqual(await fresh.store.decideLifecycleStrict({ ready: null }), { decided: false, why: 'already-decided' });
  assert.deepEqual(await fresh.store.get(), {}, 'nothing written for a new install');

  // Existing installation (initialized by the migration, no decision yet), readiness unknown: a recorded warn.
  const old = fixture();
  await old.store.initialize('migration');
  assert.equal(old.store.lifecycleStrictDecided(), false);
  const warn = await old.store.decideLifecycleStrict({ ready: null });
  assert.deepEqual(warn, { decided: true, value: 'warn', reason: 'readiness-not-green' });
  assert.equal((await old.store.get())['lifecycle-strict'], 'warn', 'recorded explicitly in the sealed record');
  assert.ok(resolveSecurityOptions(await old.store.get(), {}, () => null).find((o) => o.id === 'lifecycle-strict').weakened, 'visible as weakened');
  assert.deepEqual(await old.store.decideLifecycleStrict({ ready: true }), { decided: false, why: 'already-decided' }, 'once');

  // Readiness green, or the host had chosen strict: strict is written.
  const green = fixture();
  await green.store.initialize('migration');
  assert.deepEqual(await green.store.decideLifecycleStrict({ ready: true }), { decided: true, value: 'strict', reason: 'readiness-green' });
  const host = fixture();
  await host.store.initialize('migration');
  assert.deepEqual(await host.store.decideLifecycleStrict({ hostValue: ' Strict ', ready: false }), { decided: true, value: 'strict', reason: 'host-strict' });
  assert.equal((await host.store.get())['lifecycle-strict'], 'strict', 'survives the host env being dropped (F-R7)');

  // The owner's recorded value is kept; a failed-closed policy is never decided (strict runs).
  const kept = fixture();
  await kept.store.initialize('migration');
  await kept.store.set('lifecycle-strict', 'warn');
  assert.deepEqual(await kept.store.decideLifecycleStrict({ ready: true }), { decided: true, value: 'warn', reason: 'kept' });
  const bad = fixture();
  await bad.store.initialize('migration');
  bad.kv.data.set(SECURITY_POLICY_KEY, 'tampered');
  assert.deepEqual(await bad.store.decideLifecycleStrict({ ready: null }), { decided: false, why: 'failed-closed' });
  assert.equal(bad.store.lifecycleStrictDecided(), false, 'decided after the recovery');
  assert.equal(securityPolicyValue(await bad.store.get(), 'lifecycle-strict', {}), 'strict');
});

// The R3 release's reader (0.0.71): the same record, seal and canonical bytes, but it knows only its
// own policy ids (SECURITY_POLICY_MAIN_IDS) and reads any other id as tampering.
function r3Reader(kv, dir) {
  const parse = (input) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    const out = {};
    for (const [id, raw] of Object.entries(input)) {
      const o = SECURITY_POLICY_MAIN_IDS.has(id) ? securityOption(id) : undefined;
      const v = o ? parseOptionValue(o, raw) : undefined;
      if (v === undefined) return null;
      out[id] = v;
    }
    return out;
  };
  const canonical = (p) => JSON.stringify([SECURITY_POLICY_KEY, 1, Object.entries(p).sort(([a], [b]) => a.localeCompare(b))]);
  return new SealedPolicyRecord({ key: SECURITY_POLICY_KEY, purpose: 'security-policy', identityKeyFile: join(dir, 'secrets', 'identity.key'), redis: () => kv.redis, parse, canonical });
}

test('rollback compatibility (D117 R4): the main record only ever holds the ids the R3 reader verifies; newer options live in the extension record', async () => {
  // Frozen set = the R3 release's policy ids, all still policy options here.
  for (const id of SECURITY_POLICY_MAIN_IDS) assert.equal(securityOption(id)?.source, 'policy', id);
  const newer = SECURITY_OPTIONS.filter((o) => o.source === 'policy' && !SECURITY_POLICY_MAIN_IDS.has(o.id)).map((o) => o.id);
  assert.ok(newer.includes('lifecycle-strict') && newer.includes('app-private-home'), newer.join());

  const { kv, store, dir } = fixture();
  await store.initialize('migration');
  // The first R4 boot records lifecycle-strict; the owner sets a newer and an R3 option.
  assert.equal((await store.decideLifecycleStrict({ ready: null })).value, 'warn');
  await store.set('app-private-home', 'off');
  await store.set('aura-root', 'disabled');
  const main = JSON.parse(kv.data.get(SECURITY_POLICY_KEY)).values;
  assert.deepEqual(Object.keys(main).filter((id) => !SECURITY_POLICY_MAIN_IDS.has(id)), [], 'nothing an R3 reader does not know');
  assert.deepEqual(JSON.parse(kv.data.get(SECURITY_POLICY_EXT_KEY)).values, { 'app-private-home': 'off', 'lifecycle-strict': 'warn' });
  assert.deepEqual(await store.get(), { 'app-private-home': 'off', 'aura-root': 'disabled', 'lifecycle-strict': 'warn' });

  // Rollback: the R3 reader verifies the main record (not tampered: no fail-closed, no reconfirm).
  const r3 = r3Reader(kv, dir);
  assert.deepEqual((await r3.read()).value, { 'aura-root': 'disabled' });
  // R3 writes the main record on its own; the extension record is untouched.
  const read = await r3.read();
  assert.ok(await r3.compareAndSet(read.stored, { ...read.value, 'update-channel': 'main' }));
  // Roll forward: both records apply again.
  assert.deepEqual((await store.state()).state, 'ok');
  assert.deepEqual(await store.get(), { 'app-private-home': 'off', 'aura-root': 'disabled', 'lifecycle-strict': 'warn', 'update-channel': 'main' });

  // A reconfirm writes the fail-closed values the same way: the R3 reader still verifies them.
  kv.data.set(SECURITY_POLICY_EXT_KEY, 'tampered');
  assert.equal((await store.state()).state, 'tampered', 'a damaged extension record fails the policy closed');
  await store.reconfirm();
  assert.ok((await r3.read()).value, 'the reconfirmed main record verifies for R3');
  assert.deepEqual(await store.get(), failClosedPolicy());
});

test('rollback compatibility: the extension record keeps a later release\'s ids sealed and unchanged, runs an unknown value fail closed, and its deletion fails closed', async () => {
  const { kv, store, dir } = fixture();
  await store.initialize('migration');
  await store.set('lifecycle-strict', 'warn');
  // A later release (R5) wrote an id this one does not know and a value of a known id it does not know.
  const later = new SealedPolicyRecord({
    key: SECURITY_POLICY_EXT_KEY, purpose: 'security-policy', identityKeyFile: join(dir, 'secrets', 'identity.key'), redis: () => kv.redis,
    parse: (v) => v, canonical: (p) => JSON.stringify([SECURITY_POLICY_EXT_KEY, 1, Object.entries(p).sort(([a], [b]) => a.localeCompare(b))]),
  });
  const r = await later.read();
  assert.ok(await later.compareAndSet(r.stored, { ...r.value, 'r5-option': 'on', 'app-private-home': 'later-value' }));
  assert.equal((await store.state()).state, 'ok', 'an unknown id is not tampering');
  const policy = await store.get();
  assert.equal(policy['r5-option'], undefined, 'never applied');
  assert.equal(policy['app-private-home'], failClosedPolicy()['app-private-home'] ?? undefined, 'an unknown value runs fail closed');
  // This release writes another option: the later release's entries survive unchanged.
  await store.set('lifecycle-strict', 'strict');
  assert.deepEqual(JSON.parse(kv.data.get(SECURITY_POLICY_EXT_KEY)).values, { 'app-private-home': 'later-value', 'lifecycle-strict': 'strict', 'r5-option': 'on' });
  // Setting the option replaces the value it did not know.
  await store.set('app-private-home', 'grant');
  assert.equal(JSON.parse(kv.data.get(SECURITY_POLICY_EXT_KEY)).values['app-private-home'], 'grant');
  // A forged entry fails the MAC; a deleted record (after its first write) fails closed, never looks fresh.
  const sealed = JSON.parse(kv.data.get(SECURITY_POLICY_EXT_KEY));
  kv.data.set(SECURITY_POLICY_EXT_KEY, JSON.stringify({ ...sealed, values: { ...sealed.values, 'lifecycle-strict': 'warn' } }));
  assert.equal((await store.state()).state, 'tampered');
  kv.data.delete(SECURITY_POLICY_EXT_KEY);
  const gone = await store.state();
  assert.deepEqual([gone.state, gone.policy], ['missing', failClosedPolicy()]);
  await assert.rejects(store.set('lifecycle-strict', 'warn'), (e) => e.code === 'policy-failed-closed');
});

// ── 8.SR L-B: replay protection (generation + high-water mark), R3-compatible ──
const r3Canonical = (p) => JSON.stringify([SECURITY_POLICY_KEY, 1, Object.entries(p).sort(([a], [b]) => a.localeCompare(b))]);
/** What the R3 release's unseal checks (0.0.71): v 1, the values, the MAC over the values alone. Extra fields are ignored. */
const r3Verifies = (dir, stored) => {
  const o = JSON.parse(stored);
  return o.v === 1 && o.mac === sealedMac(join(dir, 'secrets', 'identity.key'), 'security-policy', r3Canonical(o.values)).toString('base64url');
};

test('replay (8.SR L-B): an older valid record, or one stripped of its generation, is refused like a tampered one; R3 still reads every record', async () => {
  const { kv, store, dir } = fixture();
  await store.initialize('migration');
  await store.set('aura-root', 'enabled');
  const older = kv.data.get(SECURITY_POLICY_KEY);
  assert.ok(r3Verifies(dir, older), 'the R3 shape is kept: an older release reads it after a rollback');
  await store.set('aura-root', 'disabled');
  const current = kv.data.get(SECURITY_POLICY_KEY);
  assert.ok(JSON.parse(current).generation > JSON.parse(older).generation);
  assert.ok(existsSync(join(dir, 'secrets', SEALED_GENERATIONS_DIR)), 'the mark lives on the data volume beside identity.key');
  // A Valkey writer puts the older, once valid record back: refused, the policy fails closed.
  kv.data.set(SECURITY_POLICY_KEY, older);
  assert.equal((await store.state()).state, 'tampered');
  // ... or strips the generation (the R3 MAC alone still verifies): refused too.
  const { generation: _g, gmac: _m, ...stripped } = JSON.parse(current);
  kv.data.set(SECURITY_POLICY_KEY, JSON.stringify(stripped));
  assert.equal((await store.state()).state, 'tampered');
  // ... or keeps the generation with another value: the generation MAC fails.
  kv.data.set(SECURITY_POLICY_KEY, JSON.stringify({ ...JSON.parse(older), generation: JSON.parse(current).generation }));
  assert.equal((await store.state()).state, 'tampered');
  kv.data.set(SECURITY_POLICY_KEY, current);
  assert.equal((await store.state()).state, 'ok');
});

test('replay (8.SR L-B): a record an older release wrote during a rollback is adopted once a newer kernel boots after it (new mark epoch), never before', async () => {
  const { kv, store, dir } = fixture();
  const keyFile = join(dir, 'secrets', 'identity.key');
  await store.initialize('migration');
  await store.set('aura-root', 'disabled');
  // Rollback: R3 writes the main record in its own shape (no generation).
  const values = { ...JSON.parse(kv.data.get(SECURITY_POLICY_KEY)).values, 'update-channel': 'main' };
  kv.data.set(SECURITY_POLICY_KEY, JSON.stringify({ v: 1, values, mac: sealedMac(keyFile, 'security-policy', r3Canonical(values)).toString('base64url') }));
  assert.equal((await store.state()).state, 'tampered', 'without a boot of an older kernel it is a replay');
  // The boot after the rollback: the last status.json came from a kernel without generations.
  assert.equal(noteSealEpoch(keyFile, { v: 1, startedAt: 'x', sealGenerations: 1 }), false, 'the last boot kept generations: nothing changes');
  assert.equal(noteSealEpoch(keyFile, null), false, 'no last boot: nothing to adopt');
  assert.equal(noteSealEpoch(keyFile, { v: 1, startedAt: 'x' }), true);
  assert.equal((await store.state()).state, 'ok');
  assert.equal((await store.get())['update-channel'], 'main');
  // The next write seals it again in the new epoch: the R3 record is a replay from then on.
  const r3Record = kv.data.get(SECURITY_POLICY_KEY);
  await store.set('aura-root', 'enabled');
  kv.data.set(SECURITY_POLICY_KEY, r3Record);
  assert.equal((await store.state()).state, 'tampered');
  // An unreadable mark never means "no mark": the record is not trusted (fail closed).
  const marks = new SealGenerations(join(dir, 'secrets', SEALED_GENERATIONS_DIR));
  assert.ok(marks.read(SECURITY_POLICY_KEY).generation >= 1);
  writeFileSync(join(dir, 'secrets', SEALED_GENERATIONS_DIR, 'epoch'), 'garbled\n');
  assert.notEqual((await store.state()).state, 'ok');
});
