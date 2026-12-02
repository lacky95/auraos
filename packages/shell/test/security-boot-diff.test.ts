// D117.9 / RQ7: the boot-time effective-state diff, written to the audit (owner option a).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { auditEffectiveSecurityState, effectiveDiff, EFFECTIVE_STATE_FILE } from '../src/lib/securityBootDiff.ts';

const ok = (policy: Record<string, boolean | string> = {}) => async () => ({ state: 'ok', policy, initialized: true }) as never;

test('RQ7: the first boot records a baseline; an unchanged boot audits nothing; a host-side change is audited with from/to and weakened', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'secdiff-'));
  const audits: Array<{ action: string; detail: Record<string, any> }> = [];
  const run = (env: Record<string, string>, probes: Record<string, unknown> = { 'deploy.port-binding': 'loopback' }, read = ok()) =>
    auditEffectiveSecurityState({ dataDir, env, read, probes: async () => probes as never, audit: async (e) => { audits.push(e); } });
  assert.deepEqual(await run({ AURA_LIFECYCLE_STRICT: 'strict' }), []);
  assert.equal(audits[0]?.action, 'security.effective-recorded');
  assert.ok(existsSync(join(dataDir, EFFECTIVE_STATE_FILE)));
  assert.ok(!readFileSync(join(dataDir, EFFECTIVE_STATE_FILE), 'utf8').includes('TOKEN'), 'values only');
  assert.deepEqual(await run({ AURA_LIFECYCLE_STRICT: 'strict' }), []);
  assert.equal(audits.length, 1, 'nothing changed: no audit row');
  // A host-side change (an override file sets an env value; the port gets published on every interface).
  const changes = await run({ AURA_LIFECYCLE_STRICT: 'warn' }, { 'deploy.port-binding': 'all-interfaces' });
  assert.deepEqual(changes!.map((c) => [c.id, c.from, c.to]), [['deploy.port-binding', 'loopback', 'all-interfaces'], ['lifecycle-strict', 'strict', 'warn']]);
  assert.equal(audits.at(-1)!.action, 'security.effective-changed');
  assert.deepEqual(audits.at(-1)!.detail.weakened, ['deploy.port-binding', 'lifecycle-strict']);
  // A policy change made through the API shows too (the next boot).
  const policy = await run({ AURA_LIFECYCLE_STRICT: 'warn' }, { 'deploy.port-binding': 'all-interfaces' }, ok({ 'aura-root': 'disabled' }));
  assert.deepEqual(policy!.map((c) => c.id), ['aura-root']);
});

test('RQ7: effectiveDiff counts an added or removed entry', () => {
  assert.deepEqual(effectiveDiff({ a: { value: 1 as never, source: 'x' } }, { b: { value: 2 as never, source: 'y' } }).map((c) => c.id), ['a', 'b']);
});

test('RQ7: a failure never throws into the boot', async () => {
  const r = await auditEffectiveSecurityState({ dataDir: '/nonexistent/x', read: async () => { throw new Error('kv down'); } });
  assert.equal(r, null);
});
