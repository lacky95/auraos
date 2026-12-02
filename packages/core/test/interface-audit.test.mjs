// D112 owner decision 9 A: delegated interface calls and refusals go into their own
// audit stream (`audit:interface`) on the existing AdminAudit, with its own cap; the
// admin trail keeps owner changes. Never dropped silently: every entry written is
// counted, so a trim shows as `retention().trimmed`. Against a REAL valkey-server.
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KvServer, createRedis } from '@aura/kv-store';
import {
  AdminAudit, AUDIT_ADMIN_KEY, INTERFACE_AUDIT_KEY, INTERFACE_AUDIT_MAXLEN, AUTH_SERVICES_VERSION,
} from '../dist/index.js';

const DATA_DIR = mkdtempSync(join(tmpdir(), 'aura-iface-audit-'));
const server = new KvServer();
let redis;
let clock = 1_800_000_000_000;
const now = () => clock++;

before(async () => {
  redis = createRedis(await server.start({ dataDir: join(DATA_DIR, 'kv') }));
});

after(async () => {
  redis?.disconnect();
  await server.stop();
  rmSync(DATA_DIR, { recursive: true, force: true });
});

const call = (i) => ({
  by: { kind: 'system' }, action: 'interface.call', target: 'app:io.lakner.chatgpt', outcome: 'ok',
  detail: { consumer: 'io.lakner.chatgpt', tool: 'focus_window', n: i, token: 'never-stored', result: 'allowed' },
});

test('the execution stream is its own key, capped exactly, and counts what the cap trimmed', async () => {
  const r = () => redis;
  const exec = new AdminAudit(r, now, () => 'sys-test', { key: 'audit:test-interface', maxlen: 5, exactTrim: true, counted: true });
  const admin = new AdminAudit(r, now, () => 'sys-test');
  await admin.record({ by: { kind: 'user', userId: 'default' }, action: 'interface.grant.granted', target: 'app:io.lakner.chatgpt' });
  const empty = await exec.retention();
  assert.deepEqual(empty, { key: 'audit:test-interface', cap: 5, written: 0, retained: 0, trimmed: 0, oldest: null });
  const ids = [];
  for (let i = 0; i < 8; i++) ids.push(await exec.record(call(i)));
  const kept = await exec.retention();
  assert.deepEqual({ ...kept, oldest: undefined }, { key: 'audit:test-interface', cap: 5, written: 8, retained: 5, trimmed: 3, oldest: undefined });
  assert.equal(kept.oldest, ids[3], 'the oldest three were trimmed, and that is visible');
  // Newest first; paging back with `before`.
  const page1 = await exec.list(2);
  assert.deepEqual(page1.map((e) => e.detail.n), [7, 6]);
  const page2 = await exec.list(2, { before: page1[1].id });
  assert.deepEqual(page2.map((e) => e.detail.n), [5, 4]);
  assert.deepEqual((await exec.list(10, { before: 'not-an-id' })).map((e) => e.detail.n), [7, 6, 5, 4, 3], 'a bad cursor is ignored');
  // Secret-named detail fields are dropped, as in the admin trail; tool arguments are never passed in.
  assert.equal(page1[0].detail.token, undefined);
  // The admin trail is untouched by execution events.
  const adminEntries = await admin.list(100);
  assert.deepEqual(adminEntries.map((e) => e.action), ['interface.grant.granted']);
  assert.equal(await redis.xlen(AUDIT_ADMIN_KEY), 1);
});

test('a stream that is not counted reads its retention from what it holds (the admin trail keeps its shape)', async () => {
  const plain = new AdminAudit(() => redis, now, () => 'sys-test', { key: 'audit:test-plain' });
  await plain.record(call(1));
  const r = await plain.retention();
  assert.deepEqual({ written: r.written, retained: r.retained, trimmed: r.trimmed }, { written: 1, retained: 1, trimmed: 0 });
});

test('list filters by action and actor on the server, through everything the stream holds (not the newest `limit`)', async () => {
  const trail = new AdminAudit(() => redis, now, () => 'sys-test', { key: 'audit:test-filter', maxlen: 5000 });
  await trail.record({ by: { kind: 'system' }, action: 'vault.read', detail: { app: 'com.aura.terminal' } });
  await trail.record({ by: { kind: 'user', userId: 'default' }, action: 'security.effective-recorded' });
  // 2500 newer rows of another kind: more than one scan page and more than any `limit`.
  for (let i = 0; i < 2500; i += 250) {
    const m = redis.multi();
    for (let k = 0; k < 250; k++) m.xadd('audit:test-filter', '*', 'at', String(now()), 'actor', 'operator', 'action', 'auth.ticket-created', 'outcome', 'ok');
    await m.exec();
  }
  await trail.record({ by: { kind: 'system' }, action: 'vault.read', detail: { app: 'com.aura.terminal' } });
  assert.equal((await trail.list(1000)).some((e) => e.action !== 'auth.ticket-created' && e.action !== 'vault.read'), false, 'unfiltered: only the newest rows');
  const reads = await trail.list(10, { actions: ['vault.read'] });
  assert.deepEqual(reads.map((e) => e.action), ['vault.read', 'vault.read'], 'both, the old one from behind 2500 newer rows');
  assert.equal(reads[1].detail.app, 'com.aura.terminal');
  assert.deepEqual((await trail.list(1, { actions: ['vault.read'] })).length, 1, 'limit counts matches');
  const two = await trail.list(10, { actions: ['security.effective-recorded', 'vault.read'] });
  assert.deepEqual(two.map((e) => e.action), ['vault.read', 'security.effective-recorded', 'vault.read']);
  assert.deepEqual((await trail.list(10, { actor: 'user:default' })).map((e) => e.action), ['security.effective-recorded']);
  assert.deepEqual(await trail.list(10, { actions: ['vault.read'], actor: 'operator' }), []);
  assert.deepEqual((await trail.list(10, { actions: ['vault.read'], before: reads[0].id })).map((e) => e.id), [reads[1].id], 'before pages back');
  assert.deepEqual(await trail.list(10, { actions: ['nothing.like-this'] }), []);
});

test('the live services carry the interface stream at its documented cap', () => {
  assert.equal(INTERFACE_AUDIT_KEY, 'audit:interface');
  assert.equal(INTERFACE_AUDIT_MAXLEN, 50_000);
  assert.ok(AUTH_SERVICES_VERSION >= 11, 'a shell with an older services singleton gets one with interfaceAudit');
});
