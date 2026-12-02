// D117 R4 (owner 2026-11-30, runAs sealing): the execution identity sealed per installation. A missing seal, a bad
// MAC, a changed field (an unauthorized Valkey write: runAs app -> root, typeReview off, a moved seal), a replayed
// older record and an unusable identity.key never verify, never default to root, and refuse the start with a D105
// error; the owner's re-seal at the next generation recovers. The migration inventory never seals a missing or
// ambiguous identity.
// @security-test app-run-as
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ExecutionSealGenerations, canonicalExecution, executionSealRefusal, inventoryExecution, sealExecution, verifyExecution,
} from '../dist/security/installationSeal.js';

const dir = () => mkdtempSync(join(tmpdir(), 'aura-seal-'));
const keyFile = () => join(dir(), 'identity.key'); // created on first use (ensureIdentityKey)
const rec = (o = {}) => ({ installationId: 'inst-1', appId: 'com.example.app', runAs: 'app', typeReview: false, ...o });
const sealed = (key, o = {}, gen = 1) => { const r = rec(o); return { ...r, executionSeal: sealExecution(key, r, gen) }; };

test('a sealed record verifies: its identity, type review and generation', () => {
  const key = keyFile();
  assert.deepEqual(verifyExecution(key, sealed(key), null), { ok: true, runAs: 'app', typeReview: false, generation: 1 });
  const root = sealed(key, { runAs: 'root', execution: { runAs: 'root', digest: 'sha256:abc' } }, 3);
  assert.deepEqual(verifyExecution(key, root, 3), { ok: true, runAs: 'root', typeReview: false, generation: 3 });
});

test('missing: no seal never verifies; a legacy record without runAs is never root', () => {
  const key = keyFile();
  assert.deepEqual(verifyExecution(key, rec(), null), { ok: false, problem: 'missing' });
  assert.deepEqual(verifyExecution(key, rec({ runAs: undefined }), null), { ok: false, problem: 'legacy-unsealed' });
  assert.deepEqual(verifyExecution(key, { ...rec(), executionSeal: null }, null), { ok: false, problem: 'missing' });
  assert.throws(() => sealExecution(key, rec({ runAs: undefined }), 1), /only an explicit runAs/);
  assert.throws(() => sealExecution(key, rec({ runAs: 'user' }), 1), /only an explicit runAs/);
});

test('unauthorized Valkey writes: every covered field, a forged MAC, a moved seal, a bad shape = tampered', () => {
  const key = keyFile();
  const good = sealed(key);
  for (const [what, changed] of [
    ['runAs app -> root', { ...good, runAs: 'root' }],
    ['typeReview off -> on', { ...good, typeReview: true }],
    ['typeReview removed (absent = off) is the same value', null],
    ['execution approval added', { ...good, execution: { runAs: 'root', digest: 'sha256:x' } }],
    ['another app id', { ...good, appId: 'com.example.other' }],
    ['the seal moved to another installation', { ...good, installationId: 'inst-2' }],
    ['a forged MAC', { ...good, executionSeal: { ...good.executionSeal, mac: Buffer.alloc(32).toString('base64url') } }],
    ['a raised generation', { ...good, executionSeal: { ...good.executionSeal, generation: 2 } }],
    ['no MAC', { ...good, executionSeal: { v: 1, generation: 1 } }],
    ['another version', { ...good, executionSeal: { ...good.executionSeal, v: 2 } }],
    ['a string seal', { ...good, executionSeal: 'x' }],
    ['an invalid runAs', { ...good, runAs: 'user' }],
  ]) {
    if (!changed) continue;
    assert.deepEqual(verifyExecution(key, changed, null), { ok: false, problem: 'tampered' }, what);
  }
  // Absent typeReview is the default (off): the canonical bytes are the same, so no false alarm.
  const { typeReview, ...noReview } = good;
  assert.equal(verifyExecution(key, noReview, null).ok, true);
  // A seal made with another installation's identity.key does not verify here.
  assert.deepEqual(verifyExecution(keyFile(), good, null), { ok: false, problem: 'tampered' });
});

test('replayed: an older, once valid record is refused once a newer generation was recorded', () => {
  const key = keyFile();
  const gens = new ExecutionSealGenerations(join(dir(), 'installation-seals'));
  const old = sealed(key, { runAs: 'root', execution: { runAs: 'root', digest: 'sha256:abc' } }, 1);
  gens.advance('inst-1', 1);
  const now = sealed(key, { runAs: 'app' }, 2);
  assert.equal(gens.advance('inst-1', 2), 2);
  assert.equal(verifyExecution(key, now, gens.read('inst-1')).ok, true);
  assert.deepEqual(verifyExecution(key, old, gens.read('inst-1')), { ok: false, problem: 'replayed' });
  // The mark only moves up.
  assert.equal(gens.advance('inst-1', 1), 2);
  assert.equal(gens.read('inst-2'), null);
});

test('the generation store fails closed on a garbled mark and refuses odd installation ids', () => {
  const d = join(dir(), 'installation-seals');
  const gens = new ExecutionSealGenerations(d);
  gens.advance('inst-1', 1);
  writeFileSync(join(d, 'inst-1.gen'), 'zero\n');
  assert.throws(() => gens.read('inst-1'), /garbled/);
  assert.throws(() => gens.read('../etc/passwd'), /not an installation id/);
  assert.throws(() => gens.advance('inst-3', 0), /integer >= 1/);
});

test('unreadable: an unusable identity.key verifies nothing', () => {
  const key = keyFile();
  const good = sealed(key);
  writeFileSync(key, 'not a key\n');
  assert.deepEqual(verifyExecution(key, good, null), { ok: false, problem: 'unreadable' });
});

test('recovery: the owner re-seals at the next generation; the old seal no longer passes', () => {
  const key = keyFile();
  const gens = new ExecutionSealGenerations(join(dir(), 'installation-seals'));
  const tampered = { ...sealed(key), runAs: 'root' };
  assert.equal(verifyExecution(key, tampered, gens.read('inst-1')).ok, false);
  const fixed = { ...rec({ runAs: 'app' }) };
  const next = (gens.read('inst-1') ?? 1) + 1;
  fixed.executionSeal = sealExecution(key, fixed, next);
  gens.advance('inst-1', next);
  assert.deepEqual(verifyExecution(key, fixed, gens.read('inst-1')), { ok: true, runAs: 'app', typeReview: false, generation: 2 });
  assert.deepEqual(verifyExecution(key, sealed(key), gens.read('inst-1')), { ok: false, problem: 'replayed' });
});

test('the refusal is a D105 error that names the recovery and never offers root by default', () => {
  for (const p of ['legacy-unsealed', 'missing', 'tampered', 'replayed', 'unreadable']) {
    const e = executionSealRefusal('com.example.app', p);
    assert.equal(e.error, 'app-identity-unsealed');
    assert.equal(e.category, 'enforcement-failed');
    assert.match(e.message, /^com\.example\.app does not start: .*never runs as root by default/);
    assert.match(e.hint, p === 'unreadable' ? /identity\.key/ : /aura admin apps run-as com\.example\.app app/);
  }
});

test('migration inventory: seals only explicit valid identities; missing and ambiguous ones are reported', () => {
  const key = keyFile();
  const rows = inventoryExecution(key, [
    rec({ installationId: 'a' }),
    rec({ installationId: 'b', runAs: 'root', execution: { runAs: 'root', digest: 'sha256:abc' } }),
    rec({ installationId: 'c', runAs: 'root' }),
    rec({ installationId: 'd', runAs: undefined }),
    rec({ installationId: 'e', runAs: 'user' }),
    sealed(key, { installationId: 'f' }),
    { ...sealed(key, { installationId: 'g' }), runAs: 'root' },
  ], () => null);
  assert.deepEqual(rows.map((r) => [r.installationId, r.state, r.problem ?? null]), [
    ['a', 'to-seal', null], ['b', 'to-seal', null], ['c', 'ambiguous', 'missing'], ['d', 'legacy', 'legacy-unsealed'],
    ['e', 'ambiguous', 'missing'], ['f', 'sealed', null], ['g', 'refused', 'tampered'],
  ]);
  assert.match(canonicalExecution(rec(), 1), /"aura-installation-execution",1,"inst-1"/);
  assert.ok(!readFileSync(key, 'utf8').includes('aura-installation-execution'), 'nothing written into the key');
});

// @security-test inv.runas-sealed
test('D117 R4 migration: seals only explicit valid identities, keeps the originals, reports legacy/ambiguous; a system one without a shipped declaration is refused (no root default)', async () => {
  const { migrateExecutionSeals, createExecutionSealPort } = await import('../dist/security/installationSeal.js');
  const d = dir();
  const key = join(d, 'identity.key');
  const gens = join(d, 'installation-seals');
  const port = createExecutionSealPort(key, gens);
  const store = new Map([
    ['a', { installationId: 'a', appId: 'org.app', runAs: 'app', scope: 'user', source: { kind: 'oci' }, state: 'active' }],
    ['b', { installationId: 'b', appId: 'org.approved', runAs: 'root', execution: { runAs: 'root', digest: 'sha256:' + 'a'.repeat(64) }, scope: 'user', source: { kind: 'oci' }, state: 'active' }],
    ['c', { installationId: 'c', appId: 'org.legacy', scope: 'user', source: { kind: 'oci' }, state: 'active' }],
    ['d', { installationId: 'd', appId: 'org.unapproved', runAs: 'root', scope: 'global', source: { kind: 'oci' }, state: 'active' }],
    ['e', { installationId: 'e', appId: 'com.aura.settings', runAs: 'root', scope: 'system', source: { kind: 'system' }, state: 'active' }],
    ['f', { installationId: 'f', appId: 'org.gone', runAs: 'app', scope: 'user', source: { kind: 'oci' }, state: 'retired' }],
  ]);
  const records = {
    list: async () => [...store.values()],
    sealExecution: async (id, expect) => {
      const r = store.get(id);
      if (r.executionSeal || r.runAs !== expect.runAs) return { ok: false, installation: r };
      const next = { ...r, executionSeal: port.seal(r) };
      store.set(id, next); port.committed(next);
      return { ok: true, installation: next };
    },
  };
  const audited = [];
  const dry = await migrateExecutionSeals({ identityKeyFile: key, generationsDir: gens, records, port, dryRun: true });
  assert.ok(![...store.values()].some((r) => r.executionSeal), 'the inventory writes nothing');
  const rows = await migrateExecutionSeals({ identityKeyFile: key, generationsDir: gens, records, port, audit: async (r) => { audited.push(r.installationId); }, now: () => 7 });
  assert.deepEqual(dry.map((r) => [r.installationId, r.outcome]), rows.map((r) => [r.installationId, r.outcome]));
  assert.deepEqual(rows.map((r) => [r.installationId, r.outcome]),
    [['a', 'sealed-now'], ['b', 'sealed-now'], ['c', 'refused'], ['d', 'refused'], ['e', 'refused']], 'retired ones are left out');
  assert.equal(rows.find((r) => r.installationId === 'e').problem, 'undeclared', 'owner 2026-12-02 §1: a built-in app that declares nothing never starts as root');
  assert.equal(rows.find((r) => r.installationId === 'e').declared, null);
  assert.deepEqual(audited, ['a', 'b']);
  assert.equal(port.verify(store.get('a')).ok, true);
  assert.equal(port.verify(store.get('c')).ok, false, 'legacy stays refused: never a trusted root');
  const journal = JSON.parse(readFileSync(join(gens, 'migration-7.json'), 'utf8'));
  assert.deepEqual(journal.map((r) => r.installationId), ['a', 'b'], 'the originals of what it sealed');
  const again = await migrateExecutionSeals({ identityKeyFile: key, generationsDir: gens, records, port, now: () => 8 });
  assert.deepEqual(again.filter((r) => r.outcome === 'kept').map((r) => r.installationId), ['a', 'b'], 'idempotent');
});
