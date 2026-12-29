// D163: `/api/os/clients` carries the tab's attachment (shellSessionId,
// focusedAt) to the kernel, only for the screen's own user's shells
// (lib/clientSessionsApi.ts). Without the fields the routes behave as before.
//
//   node_modules/.bin/tsx --test test/client-attachment.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clientAction, registerClient, ATTACH_STAMP_MS, type ClientSessionsApiDeps } from '../src/lib/clientSessionsApi.ts';
import { fakeShells } from './helpers/shellSessionFakes.ts';

const NOW = 1_000_000;

function env(owner: { userId: string; loginSessionId: string } | null = { userId: 'default', loginSessionId: 'ls-1' }) {
  const shells = fakeShells();
  const attaches: string[] = [];
  const registered: Array<Record<string, unknown>> = [];
  const heartbeats: Array<Record<string, unknown>> = [];
  const records = new Map<string, { userId?: string }>([['sid-1', { userId: 'default' }], ['sid-anon', {}]]);
  const deps: ClientSessionsApiDeps = {
    now: () => NOW,
    owner: async () => owner,
    shells: () => ({
      get: shells.get,
      attach: async (u: string, id: string) => {
        attaches.push(id);
        const rec = await shells.get(u, id);
        if (rec) shells.recs.set(`${u}|${id}`, { ...rec, lastAttachedAt: NOW });
        return rec;
      },
    }) as never,
    clients: () => ({
      register: async (o: Record<string, unknown>) => { registered.push(o); return { sid: 'sid-new', lock: (o['lock'] as 'locked') ?? 'locked', ttlMs: 90_000 }; },
      heartbeat: async (sid: string, o: Record<string, unknown>) => { heartbeats.push(o); return records.has(sid) ? { sid, lock: 'unlocked', ttlMs: 90_000 } : null; },
      get: async (sid: string) => (records.has(sid) ? { clientId: sid, lock: 'unlocked', createdAt: 1, lastSeen: NOW, ...records.get(sid) } : null),
      lock: async () => null, unlock: async () => null, end: async () => true,
    }) as never,
  };
  const post = (body: unknown) => new Request('http://aura.test/api/os/clients', {
    method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' },
  });
  return { shells, deps, post, attaches, registered, heartbeats };
}

test('register without attachment fields: exactly the old call', async () => {
  const e = env();
  const res = await registerClient(e.post({ lock: 'unlocked' }), e.deps);
  assert.equal(res.status, 201);
  assert.deepEqual(e.registered, [{ lock: 'unlocked', userId: 'default', loginSessionId: 'ls-1' }]);
  assert.equal('shellRefused' in (await res.json()), false);
});

test('register with the user\'s own shell and a focus time: attached, stamped, focus on the server clock', async () => {
  const e = env();
  const b = await e.shells.create('default');
  const res = await registerClient(e.post({ lock: 'unlocked', shellSessionId: b.id, focusedAt: 5_000, clientNow: 7_000 }), e.deps);
  assert.equal(res.status, 201);
  assert.equal(e.registered[0]!['shellSessionId'], b.id);
  assert.equal(e.registered[0]!['focusedAt'], NOW - 2_000, 'two seconds ago by the tab\'s clock, on the server\'s clock');
  assert.deepEqual(e.attaches, [b.id]);
});

test('a focus time from the future is capped at now', async () => {
  const e = env();
  await registerClient(e.post({ focusedAt: NOW + 50_000 }), e.deps);
  assert.equal(e.registered[0]!['focusedAt'], NOW);
});

test('register naming another user\'s or an unknown shell: the screen registers, the shell is refused', async () => {
  const e = env();
  const bobs = await e.shells.create('uaaaaaaaaaaaaaaa');
  for (const id of [bobs.id, 'sh-ZZZZZZZZZZZZZZZZ', 'not-a-shell']) {
    const res = await registerClient(e.post({ shellSessionId: id }), e.deps);
    assert.equal(res.status, 201);
    assert.equal((await res.json()).shellRefused, 'SHELL_SESSION_NOT_FOUND', id);
  }
  assert.ok(e.registered.every((r) => !('shellSessionId' in r)), 'nothing recorded');
});

test('an unbound screen (not a user\'s own login) keeps no attachment', async () => {
  const e = env(null);
  const b = await e.shells.create('default');
  await registerClient(e.post({ shellSessionId: b.id, focusedAt: NOW }), e.deps);
  assert.deepEqual(e.registered, [{ lock: 'locked' }]);
  assert.deepEqual(e.attaches, []);
});

test('heartbeat carries the attachment for the record\'s own user; restamps at most once a minute', async () => {
  const e = env();
  const b = await e.shells.create('default');
  const hb = (body: unknown) => clientAction(e.post(body), 'sid-1', 'heartbeat', e.deps);
  // Created at n=1: far older than a minute, so this heartbeat restamps.
  let res = await hb({ lock: 'unlocked', shellSessionId: b.id, focusedAt: NOW, clientNow: NOW });
  assert.equal(res.status, 200);
  assert.deepEqual(e.heartbeats[0], { lock: 'unlocked', focusedAt: NOW, shellSessionId: b.id });
  assert.deepEqual(e.attaches, [b.id]);
  res = await hb({ shellSessionId: b.id });
  assert.equal(e.attaches.length, 1, `stamped less than ${ATTACH_STAMP_MS} ms ago: no write`);
  assert.equal(e.heartbeats[1]!['shellSessionId'], b.id);
  // The default shell needs no record.
  await hb({ shellSessionId: 'default' });
  assert.equal(e.heartbeats[2]!['shellSessionId'], 'default');
});

test('heartbeat after the shell was deleted: refused, kept alive, the old attachment is not re-sent', async () => {
  const e = env();
  const b = await e.shells.create('default');
  await e.shells.delete('default', b.id);
  const res = await clientAction(e.post({ lock: 'unlocked', shellSessionId: b.id }), 'sid-1', 'heartbeat', e.deps);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).shellRefused, 'SHELL_SESSION_NOT_FOUND');
  assert.deepEqual(e.heartbeats[0], { lock: 'unlocked' });
});

test('heartbeat of an unbound screen, and without fields: as before', async () => {
  const e = env();
  const b = await e.shells.create('default');
  await clientAction(e.post({ shellSessionId: b.id }), 'sid-anon', 'heartbeat', e.deps);
  assert.deepEqual(e.heartbeats[0], {});
  await clientAction(e.post({ lock: 'locked' }), 'sid-1', 'heartbeat', e.deps);
  assert.deepEqual(e.heartbeats[1], { lock: 'locked' });
  const gone = await clientAction(e.post({}), 'sid-unknown', 'heartbeat', e.deps);
  assert.equal(gone.status, 404);
  assert.equal((await gone.json()).error, 'unknown-client-session');
});
