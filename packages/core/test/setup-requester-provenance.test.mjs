// D9 S5 (CAP-AUDIT, alpha-gate ARCH-REVIEW): the requester of a setup approval names who really asked.
// A Terminal actor's app comes from its live instance only; an instance the kernel no longer knows is
// refused (`setup-blocked`), never attributed to a default app (before: `com.aura.terminal`).
//
//   node --test test/setup-requester-provenance.test.mjs     (after tsc; valkey-server on PATH)
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { AppManifestSchema } from '../dist/types/manifest.js';
import { setupRequester } from '../dist/system/compose.js';
import { kvHarness, world, OWNER, TERMINAL } from './setup-verify-world.mjs';

/** The facade members setupRequester reads, over a fixed instance table. */
const kernel = (instances) => ({
  getInstance: (id) => instances.find((i) => i.instanceId === id),
  tokens: { lifetimeId: (id) => (instances.some((i) => i.instanceId === id) ? `life-${id}` : null) },
});

test('S5: a Terminal actor is attributed to its live instance\'s app, with the spawn lifetime', () => {
  const r = setupRequester(kernel([{ instanceId: 'com.example.term-1', appId: 'com.example.term' }]),
    { kind: 'terminal', userId: 'u1', instanceId: 'com.example.term-1' });
  assert.deepEqual([r.kind, r.appId, r.instanceId, r.userId, r.lifetime], ['instance', 'com.example.term', 'com.example.term-1', 'u1', 'life-com.example.term-1']);
});

test('S5 negative: an unknown or gone instance is refused (setup-blocked), never attributed to a default app', () => {
  for (const instances of [[], [{ instanceId: 'com.aura.terminal-2', appId: 'com.aura.terminal' }]]) {
    assert.throws(() => setupRequester(kernel(instances), TERMINAL), (e) => {
      assert.equal(e.name, 'SetupEngineError');
      assert.equal(e.code, 'setup-blocked');
      assert.equal(e.body.error, 'setup-blocked');
      assert.match(e.message, /com\.aura\.terminal-1 is not running/);
      return true;
    });
  }
});

test('S5: a user actor is unchanged (the owner asks as themselves)', () => {
  const r = setupRequester(kernel([]), OWNER);
  assert.deepEqual([r.kind, r.userId], ['user', 'default']);
});

const h = kvHarness();
before(() => h.start());
after(() => h.stop());
beforeEach(() => h.reset());

const power = () => AppManifestSchema.parse({ id: 'com.example.tools', name: 'Tools', version: '1.0.0', auraContract: 1,
  profiles: [{ id: 'power', title: 'Power', overlay: { permissions: ['apps.mount'], tools: ['git'] } }] });

test('S5 negative (engine): an apply from a gone Terminal instance creates no approval and fails the run with setup-blocked', async () => {
  const w = await world(h, power());
  w.deps.requester = (actor) => setupRequester(kernel([]), actor);
  const svc = w.restart();
  const r = await svc.apply(w.appId, { profile: 'power' }, TERMINAL);
  assert.notEqual(r.status, 'on-hold', 'no approval is pending');
  assert.equal(r.error?.error, 'setup-blocked', JSON.stringify(r.error));
  assert.equal(w.creates, 0, 'no approval request was created');
  assert.equal((await h.approvals.listPending()).length, 0);
  // The same app from a running Terminal: the approval names that Terminal's app.
  w.deps.requester = (actor) => setupRequester(kernel([{ instanceId: TERMINAL.instanceId, appId: 'com.example.term' }]), actor);
  const ok = await w.restart().apply(w.appId, { profile: 'power' }, TERMINAL);
  assert.equal(ok.status, 'on-hold', JSON.stringify(ok.error));
  const rec = await h.approvals.get(ok.approvalId);
  assert.deepEqual([rec.requester.kind, rec.requester.appId, rec.requester.instanceId], ['instance', 'com.example.term', TERMINAL.instanceId]);
});

test('S5 negative (askSecret): a gone Terminal instance gets no credential.store approval', async () => {
  const m = AppManifestSchema.parse({ id: 'com.example.secret', name: 'S', version: '1.0.0', auraContract: 1,
    setup: { version: 1, fields: { apiKey: { type: 'secret', title: 'API key', required: true, secret: { source: 'vault' } } } } });
  const w = await world(h, m);
  w.deps.requester = (actor) => setupRequester(kernel([]), actor);
  const svc = w.restart();
  await assert.rejects(svc.askSecret(w.appId, 'apiKey', TERMINAL), (e) => e.code === 'setup-blocked');
  assert.equal(w.creates, 0);
});
