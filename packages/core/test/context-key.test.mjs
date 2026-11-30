// D117.2 (owner Q8): the Context master key is never regenerated over existing
// ciphertext. A missing, corrupt or different key with a fingerprint or sealed
// Context present refuses Context (context-key-unavailable); recovery is the
// host restoring the key, or the owner's re-initialization that archives the
// unreadable values and never deletes them.
// @security-test inv.context-key-never-regenerated
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  ensureMasterKey, resolveMasterKey, contextKeyCustody, reinitializeContextKey, keyFingerprint, hasSealedContext,
  masterKeyFile, masterKeyFingerprintFile, resetMasterKeyCacheForTests, ContextKeyError, seal, open,
} from '../dist/index.js';

const fresh = () => mkdtempSync(join(tmpdir(), 'aura-ctxkey-'));
const none = async () => false;
const problem = async (p) => { try { await p; } catch (e) { assert.ok(e instanceof ContextKeyError, String(e)); return [e.code, e.problem, e.status]; } return null; };

beforeEach(() => { delete process.env.AURA_CONTEXT_KEY; resetMasterKeyCacheForTests(); });

test('a fresh install with no sealed Context gets a 0600 key file and a fingerprint', async () => {
  const dir = fresh();
  const key = await ensureMasterKey(dir, none);
  assert.equal(key.length, 32);
  assert.equal((statSync(masterKeyFile(dir)).mode & 0o777).toString(8), '600');
  assert.equal(readFileSync(masterKeyFingerprintFile(dir), 'utf8').trim(), keyFingerprint(key));
  assert.ok(!readFileSync(masterKeyFingerprintFile(dir), 'utf8').includes(key.toString('base64')), 'the fingerprint is not the key');
  resetMasterKeyCacheForTests();
  assert.ok((await ensureMasterKey(dir, none)).equals(key), 'the same key on the next start');
  rmSync(dir, { recursive: true, force: true });
});

test('an existing install (key file, no fingerprint) keeps its key and records the fingerprint', async () => {
  const dir = fresh();
  mkdirSync(join(dir, 'context'));
  const key = randomBytes(32);
  writeFileSync(masterKeyFile(dir), key.toString('base64'));
  assert.ok(resolveMasterKey(dir).equals(key));
  assert.equal(readFileSync(masterKeyFingerprintFile(dir), 'utf8').trim(), keyFingerprint(key));
  rmSync(dir, { recursive: true, force: true });
});

test('never a new key over existing ciphertext: a deleted key with a fingerprint, or with sealed Context', async () => {
  const dir = fresh();
  await ensureMasterKey(dir, none);
  rmSync(masterKeyFile(dir));
  resetMasterKeyCacheForTests();
  assert.deepEqual(await problem(ensureMasterKey(dir, none)), ['context-key-unavailable', 'missing', 503]);
  assert.equal(existsSync(masterKeyFile(dir)), false, 'no key generated');
  // No fingerprint either (an install from before D117.2), but Valkey holds sealed values.
  rmSync(masterKeyFingerprintFile(dir));
  assert.deepEqual(await problem(ensureMasterKey(dir, async () => true)), ['context-key-unavailable', 'missing', 503]);
  assert.equal(existsSync(masterKeyFile(dir)), false);
  // Valkey unreadable: nothing is generated either.
  assert.deepEqual(await problem(ensureMasterKey(dir, async () => { throw new Error('ECONNREFUSED'); })), ['context-key-unavailable', 'unverifiable', 503]);
  assert.equal(existsSync(masterKeyFile(dir)), false);
  rmSync(dir, { recursive: true, force: true });
});

test('a corrupt key file is refused and left as it is; a different key is refused (mismatch)', async () => {
  const dir = fresh();
  const key = await ensureMasterKey(dir, none);
  writeFileSync(masterKeyFile(dir), 'not-a-key');
  resetMasterKeyCacheForTests();
  assert.deepEqual(await problem(ensureMasterKey(dir, none)), ['context-key-unavailable', 'corrupt', 503]);
  assert.equal(readFileSync(masterKeyFile(dir), 'utf8'), 'not-a-key', 'never overwritten');
  writeFileSync(masterKeyFile(dir), randomBytes(32).toString('base64'));
  assert.deepEqual(await problem(ensureMasterKey(dir, none)), ['context-key-unavailable', 'mismatch', 503]);
  process.env.AURA_CONTEXT_KEY = key.toString('base64');
  assert.ok((await ensureMasterKey(dir, none)).equals(key), 'the host restores the key through AURA_CONTEXT_KEY');
  rmSync(dir, { recursive: true, force: true });
});

test('custody: origin, fingerprint and problem, never the key', async () => {
  const dir = fresh();
  assert.deepEqual(contextKeyCustody(dir), { origin: 'none', fingerprinted: false, problem: null });
  const key = await ensureMasterKey(dir, none);
  const c = contextKeyCustody(dir);
  assert.deepEqual(c, { origin: 'file', fingerprinted: true, problem: null, fileMode: '600' });
  assert.ok(!JSON.stringify(c).includes(key.toString('base64')));
  rmSync(masterKeyFile(dir));
  assert.equal(contextKeyCustody(dir).problem, 'missing');
  rmSync(dir, { recursive: true, force: true });
});

test('re-initialization archives the unreadable values (never deletes them) and only for an unusable key', async () => {
  const dir = fresh();
  const old = await ensureMasterKey(dir, none);
  const store = new Map([['context:system:TOKEN', JSON.stringify({ value: { sealed: seal('s3cret', old) } })]]);
  const sealed = {
    collect: async () => Object.fromEntries(store),
    remove: async (keys) => { for (const k of keys) store.delete(k); },
  };
  await assert.rejects(reinitializeContextKey(dir, sealed), (e) => e.code === 'context-key-usable');
  rmSync(masterKeyFile(dir));
  resetMasterKeyCacheForTests();
  const r = await reinitializeContextKey(dir, sealed, 1700000000000);
  assert.equal(r.archived, 1);
  assert.equal(store.size, 0);
  const archived = JSON.parse(readFileSync(join(r.archiveDir, 'sealed.json'), 'utf8'));
  assert.equal(open(JSON.parse(archived['context:system:TOKEN']).value.sealed, old), 's3cret', 'the archive still opens with the old key');
  assert.deepEqual(readdirSync(r.archiveDir).sort(), ['masterkey.fpr', 'sealed.json']);
  const now = resolveMasterKey(dir);
  assert.ok(!now.equals(old));
  assert.equal(contextKeyCustody(dir).problem, null);
  rmSync(dir, { recursive: true, force: true });
});

test('hasSealedContext: system, per-app and vault namespaces', async () => {
  const kv = (hits) => ({ scan: async (m) => (hits.includes(m) ? ['x'] : []) });
  assert.equal(await hasSealedContext(kv([])), false);
  for (const m of ['context:system:*', 'context:app:*', 'context:user:*']) assert.equal(await hasSealedContext(kv([m])), true, m);
});
