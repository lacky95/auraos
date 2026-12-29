// D163: `/api/kv/os/workspaces?shell=<id>` and `/api/os/shells`. Without
// `shell` the route behaves as before (the default shell); another shell is
// a login session's own, with its own document, queue, updatedAt and events.
//
//   node_modules/.bin/tsx --test test/shell-sessions-route.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as core from '@aura/core';
import { handleKv, type KvRouteDeps } from '../src/pages/api/kv/[...path].ts';
import { createShell, deleteShell, listShells, renameShell, resolvePageShell, type ShellSessionsApiDeps } from '../src/lib/shellSessionsApi.ts';
import { doc, recordEvents, setup } from './helpers/shellSessionFakes.ts';

type Caller = { userId: string; kind: string };
const OWNER: Caller = { userId: 'default', kind: 'user' };
const BOB: Caller = { userId: 'uaaaaaaaaaaaaaaa', kind: 'user' };
const APP: Caller = { userId: 'default', kind: 'instance' };

function env() {
  const s = setup();
  const callers = new WeakMap<Request, Caller | null>();
  const caller = async (r: Request) => callers.get(r) ?? null;
  const kvDeps: KvRouteDeps = { kv: () => s.mem.kv as never, caller, shells: () => s.shells as never, workspaces: s.ws };
  const apiDeps: ShellSessionsApiDeps = {
    caller, shells: () => s.shells as never, workspaces: s.ws,
    clients: () => ({ listByUser: async (u: string) => (u === 'default' ? clients : []) }) as never,
  };
  const clients: Array<{ shellSessionId?: string }> = [];
  const req = (who: Caller | null, method: string, url: string, body?: unknown) => {
    const r = new Request(`http://aura.test${url}`, {
      method, ...(body !== undefined ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}),
    });
    callers.set(r, who);
    return r;
  };
  const kv = async (who: Caller | null, method: string, query = '', body?: unknown) => {
    const res = await handleKv('os/workspaces', req(who, method, `/api/kv/os/workspaces${query}`, body), kvDeps);
    return { status: res.status, body: (res.status === 304 ? {} : await res.json()) as Record<string, any> };
  };
  return { ...s, req, kv, kvDeps, apiDeps, clients };
}

// ── no shell: the default shell, as before ──────────────────────────────────

test('no shell parameter: the legacy behaviour exactly (fallback, 404 text, store, 409, events)', async () => {
  const e = env();
  const empty = await e.kv(OWNER, 'GET');
  assert.equal(empty.status, 404);
  assert.equal(empty.body.error, 'No value at os:workspaces', 'the client boot retry reads this text');

  const legacy = doc([['a']]);
  await e.mem.kv.set('os', 'workspaces', legacy);
  const fallback = await e.kv(OWNER, 'GET');
  assert.equal(fallback.status, 200);
  assert.deepEqual(fallback.body.value, legacy, 'the shared os value from before D46');

  const rec = recordEvents(['kv:changed', 'workspaces:changed', 'workspace:activated']);
  try {
    const next = doc([['a'], ['b']], 'ws-2');
    const put = await e.kv(OWNER, 'PUT', '', { value: next, ifUpdatedAt: fallback.body.updatedAt });
    assert.equal(put.status, 200);
    assert.deepEqual(e.mem.m.get('user/default/prefs:workspaces')?.value, next);
    assert.deepEqual(e.mem.m.get('os:workspaces')?.value, legacy, 'the shared value is never written');
    assert.deepEqual(rec.seen.map((x) => x.type), ['kv:changed', 'workspaces:changed', 'workspace:activated']);
    const [kvEv, wsEv, actEv] = rec.seen.map((x) => x.ev);
    assert.deepEqual(kvEv, { namespace: 'os', key: 'workspaces', value: next, userId: 'default', shellSessionId: 'default' });
    assert.deepEqual(wsEv!['workspaces'], [
      { id: 'ws-1', name: 'WS 1', layoutId: 'tiling', memberCount: 1 },
      { id: 'ws-2', name: 'WS 2', layoutId: 'tiling', memberCount: 1 },
    ]);
    assert.equal(wsEv!['activeWorkspaceId'], 'ws-2');
    assert.deepEqual(actEv, { workspaceId: 'ws-2', userId: 'default', shellSessionId: 'default' });

    const stale = await e.kv(OWNER, 'PUT', '', { value: doc([[]]), ifUpdatedAt: fallback.body.updatedAt });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error, 'Stale write to os:workspaces');
    assert.deepEqual(stale.body.current.value, next);
  } finally { rec.stop(); }

  assert.equal((await e.kv(null, 'GET')).status, 401);
  // An app reads the default shell, with or without `shell=default`.
  assert.equal((await e.kv(APP, 'GET')).status, 200);
  assert.equal((await e.kv(APP, 'GET', '?shell=default')).status, 200);
});

test('mirrored: two tabs on one shell write one document; the stale one gets 409 and rebases', async () => {
  const e = env();
  const base = (await e.kv(OWNER, 'PUT', '', { value: doc([[]]) })).body;
  const a = await e.kv(OWNER, 'PUT', '', { value: doc([['x']]), ifUpdatedAt: base.updatedAt });
  assert.equal(a.status, 200);
  const b = await e.kv(OWNER, 'PUT', '', { value: doc([['y']]), ifUpdatedAt: base.updatedAt });
  assert.equal(b.status, 409);
  assert.deepEqual(b.body.current, a.body);
  const rebased = await e.kv(OWNER, 'PUT', '', { value: doc([['x', 'y']]), ifUpdatedAt: b.body.current.updatedAt });
  assert.equal(rebased.status, 200);
  assert.deepEqual((await e.kv(OWNER, 'GET')).body.value, doc([['x', 'y']]));
});

// ── another shell ───────────────────────────────────────────────────────────

test('independent: each shell its own document, updatedAt, 409 and events', async () => {
  const e = env();
  const sh = await e.shells.create('default', { name: 'Tablet' });
  const q = `?shell=${sh.id}`;
  // A shell without a document reads as a fresh desktop.
  const fresh = await e.kv(OWNER, 'GET', q);
  assert.equal(fresh.status, 200);
  assert.deepEqual(fresh.body, { value: core.DEFAULT_WORKSPACE_STATE, updatedAt: 0 });

  const rec = recordEvents(['kv:changed', 'workspaces:changed', 'workspace:activated']);
  try {
    const main = await e.kv(OWNER, 'PUT', '', { value: doc([['m']]) });
    const tab = await e.kv(OWNER, 'PUT', q, { value: doc([['t'], []], 'ws-2'), ifUpdatedAt: 0 });
    assert.equal(tab.status, 200);
    assert.notEqual(main.body.updatedAt, tab.body.updatedAt);
    assert.deepEqual(e.mem.m.get(`user/default/prefs:workspaces/${sh.id}`)?.value, doc([['t'], []], 'ws-2'));
    assert.deepEqual((await e.kv(OWNER, 'GET')).body.value, doc([['m']]), 'the default shell is unchanged');
    assert.deepEqual((await e.kv(OWNER, 'GET', q)).body.value, doc([['t'], []], 'ws-2'));
    const shells = rec.seen.filter((x) => x.type !== 'workspace:activated').map((x) => [x.type, x.ev['shellSessionId'], x.ev['userId']]);
    assert.deepEqual(shells, [
      ['kv:changed', 'default', 'default'], ['workspaces:changed', 'default', 'default'],
      ['kv:changed', sh.id, 'default'], ['workspaces:changed', sh.id, 'default'],
    ]);
    // 409 is per document: the default shell's version does not count for the other one.
    const staleTab = await e.kv(OWNER, 'PUT', q, { value: doc([[]]), ifUpdatedAt: main.body.updatedAt });
    assert.equal(staleTab.status, 409);
    assert.deepEqual(staleTab.body.current, tab.body);
    assert.equal((await e.kv(OWNER, 'PUT', '', { value: doc([['m2']]), ifUpdatedAt: main.body.updatedAt })).status, 200);
  } finally { rec.stop(); }
});

test('another user\'s shell and an unknown one are 404 SHELL_SESSION_NOT_FOUND; an app naming a shell is 403', async () => {
  const e = env();
  const bobs = await e.shells.create(BOB.userId);
  for (const id of [bobs.id, 'sh-ZZZZZZZZZZZZZZZZ', 'nonsense']) {
    for (const method of ['GET', 'PUT', 'DELETE']) {
      const r = await e.kv(OWNER, method, `?shell=${id}`, method === 'PUT' ? { value: doc([[]]) } : undefined);
      assert.equal(r.status, 404, `${method} ${id}`);
      assert.equal(r.body.code, 'SHELL_SESSION_NOT_FOUND');
    }
  }
  assert.equal(e.mem.m.size, 0, 'nothing written');
  const mine = await e.shells.create('default');
  for (const id of [mine.id, bobs.id]) assert.equal((await e.kv(APP, 'GET', `?shell=${id}`)).status, 403, id);
  assert.equal((await e.kv(APP, 'PUT', `?shell=${mine.id}`, { value: doc([[]]) })).status, 403);
  assert.equal((await e.kv(BOB, 'GET', `?shell=${bobs.id}`)).status, 200, 'its own user reads it');
});

test('the stored sub-keys are not addressable, and `shell` applies to os/workspaces only', async () => {
  const e = env();
  const sh = await e.shells.create('default');
  const r1 = await handleKv(`os/workspaces/${sh.id}`, e.req(OWNER, 'GET', `/api/kv/os/workspaces/${sh.id}`), e.kvDeps);
  assert.equal(r1.status, 400);
  const r2 = await handleKv(`os/workspaces/${sh.id}`, e.req(OWNER, 'PUT', `/api/kv/os/workspaces/${sh.id}`, { value: 1 }), e.kvDeps);
  assert.equal(r2.status, 400);
  const r3 = await handleKv('os/theme', e.req(OWNER, 'GET', `/api/kv/os/theme?shell=${sh.id}`), e.kvDeps);
  assert.equal(r3.status, 400);
  assert.equal(e.mem.m.size, 0);
});

test('races: parallel PUTs on two documents are serialized per document; a write to a deleted shell writes nothing', async () => {
  const e = env();
  const sh = await e.shells.create('default');
  const q = `?shell=${sh.id}`;
  const v0 = (await e.kv(OWNER, 'PUT', '', { value: doc([[]]) })).body.updatedAt;
  const s0 = (await e.kv(OWNER, 'PUT', q, { value: doc([[]]) })).body.updatedAt;
  const puts = [
    ...Array.from({ length: 5 }, (_, i) => e.kv(OWNER, 'PUT', '', { value: doc([[`d${i}`]]), ifUpdatedAt: v0 })),
    ...Array.from({ length: 5 }, (_, i) => e.kv(OWNER, 'PUT', q, { value: doc([[`s${i}`]]), ifUpdatedAt: s0 })),
  ];
  const res = await Promise.all(puts);
  const def = res.slice(0, 5).map((r) => r.status).sort();
  const oth = res.slice(5).map((r) => r.status).sort();
  assert.deepEqual(def, [200, 409, 409, 409, 409], 'one writer wins on the default document');
  assert.deepEqual(oth, [200, 409, 409, 409, 409], 'and independently one on the other');
  assert.match(JSON.stringify((await e.kv(OWNER, 'GET')).body.value), /"d\d"/);
  assert.match(JSON.stringify((await e.kv(OWNER, 'GET', q)).body.value), /"s\d"/);

  // Delete during a write: the PUT re-checks the shell in its queue.
  const writing = e.kv(OWNER, 'PUT', q, { value: doc([['late']]) });
  await e.shells.delete('default', sh.id);
  e.mem.m.delete(`user/default/prefs:workspaces/${sh.id}`);
  const late = await writing;
  assert.equal(late.status, 404);
  assert.equal(e.mem.m.has(`user/default/prefs:workspaces/${sh.id}`), false, 'the document is not recreated');
});

// ── /api/os/shells ──────────────────────────────────────────────────────────

test('/api/os/shells: list with attached tabs, create seeds the document, rename; user principals only', async () => {
  const e = env();
  const rec = recordEvents(['shell:sessionsChanged']);
  try {
    const created = await createShell(e.req(OWNER, 'POST', '/api/os/shells', { name: '  Tablet ' }), e.apiDeps);
    assert.equal(created.status, 201);
    const sh = await created.json() as core.ShellSessionRecord;
    assert.equal(sh.name, 'Tablet');
    assert.deepEqual(e.mem.m.get(`user/default/prefs:workspaces/${sh.id}`)?.value, core.DEFAULT_WORKSPACE_STATE);
    e.clients.push({}, { shellSessionId: 'default' }, { shellSessionId: sh.id });
    const list = await (await listShells(e.req(OWNER, 'GET', '/api/os/shells'), e.apiDeps)).json() as { shells: Array<{ id: string; attachedClients: number }> };
    assert.deepEqual(list.shells.map((s) => [s.id, s.attachedClients]), [['default', 2], [sh.id, 1]]);

    const renamed = await renameShell(e.req(OWNER, 'PATCH', `/api/os/shells/${sh.id}`, { name: ' Phone ' }), sh.id, e.apiDeps);
    assert.equal((await renamed.json() as { name: string }).name, 'Phone');
    assert.equal((await renameShell(e.req(OWNER, 'PATCH', '', { name: 'x'.repeat(65) }), sh.id, e.apiDeps)).status, 400);
    assert.equal((await renameShell(e.req(OWNER, 'PATCH', '', { name: 5 }), sh.id, e.apiDeps)).status, 400);
    assert.equal((await renameShell(e.req(OWNER, 'PATCH', '', {}), sh.id, e.apiDeps)).status, 400);
    const cleared = await renameShell(e.req(OWNER, 'PATCH', '', { name: null }), sh.id, e.apiDeps);
    assert.equal((await cleared.json() as { name?: string }).name, undefined);
    assert.deepEqual(rec.seen.map((x) => x.ev['change']), ['created', 'renamed', 'renamed']);

    // Another user's id: not found, for every verb.
    assert.equal((await renameShell(e.req(BOB, 'PATCH', '', { name: 'x' }), sh.id, e.apiDeps)).status, 404);
    assert.equal((await deleteShell(e.req(BOB, 'DELETE', ''), sh.id, e.apiDeps)).status, 404);
    const bobList = await (await listShells(e.req(BOB, 'GET', ''), e.apiDeps)).json() as { shells: Array<{ id: string }> };
    assert.deepEqual(bobList.shells.map((s) => s.id), ['default']);
    // Only a login session.
    for (const who of [APP, { userId: '', kind: 'apiKey' }, { userId: '', kind: 'operator' }]) {
      assert.equal((await listShells(e.req(who, 'GET', ''), e.apiDeps)).status, 403, who.kind);
      assert.equal((await createShell(e.req(who, 'POST', '', {}), e.apiDeps)).status, 403, who.kind);
    }
    assert.equal((await listShells(e.req(null, 'GET', ''), e.apiDeps)).status, 401);
    // The default shell can be named, never deleted.
    assert.equal((await renameShell(e.req(OWNER, 'PATCH', '', { name: 'Desk' }), 'default', e.apiDeps)).status, 200);
    const del = await deleteShell(e.req(OWNER, 'DELETE', ''), 'default', e.apiDeps);
    assert.equal(del.status, 409);
    assert.equal((await del.json() as { code: string }).code, 'SHELL_SESSION_DEFAULT_PROTECTED');
  } finally { rec.stop(); }
});

test('/api/os/shells: a kernel refusal keeps its status and code', async () => {
  const e = env();
  e.shells.create = async () => { throw Object.assign(new Error('at most 16 shells per user'), { code: 'SHELL_SESSION_LIMIT', status: 409 }); };
  const res = await createShell(e.req(OWNER, 'POST', '', {}), e.apiDeps);
  assert.equal(res.status, 409);
  assert.equal((await res.json() as { code: string }).code, 'SHELL_SESSION_LIMIT');
});

// ── the desktop page's shell (index.astro SSR) ──────────────────────────────

test('resolvePageShell: no shell is the default shell without asking; own shell; foreign, unknown, app: fallback + notice', async () => {
  const e = env();
  let asked = 0;
  const shells = () => ({ get: (u: string, id: string) => { asked++; return e.shells.get(u, id); } }) as never;
  assert.deepEqual(await resolvePageShell(null, OWNER, shells), { id: 'default' });
  assert.deepEqual(await resolvePageShell('default', OWNER, shells), { id: 'default' });
  assert.equal(asked, 0, 'a page that names nothing renders as before');
  const mine = await e.shells.create('default', { name: 'Tablet' });
  const bobs = await e.shells.create(BOB.userId);
  assert.deepEqual(await resolvePageShell(mine.id, OWNER, shells), { id: mine.id, name: 'Tablet' });
  const fallback = (id: string) => ({ id: 'default', requested: id, notice: 'not-found' });
  assert.deepEqual(await resolvePageShell(bobs.id, OWNER, shells), fallback(bobs.id), 'another user\'s shell reads as unknown');
  assert.deepEqual(await resolvePageShell('sh-ZZZZZZZZZZZZZZZZ', OWNER, shells), fallback('sh-ZZZZZZZZZZZZZZZZ'));
  assert.deepEqual(await resolvePageShell('../etc', OWNER, shells), fallback('../etc'));
  assert.deepEqual(await resolvePageShell(mine.id, APP, shells), fallback(mine.id));
  assert.deepEqual(await resolvePageShell(mine.id, null, shells), fallback(mine.id));
  assert.deepEqual(await resolvePageShell(mine.id, OWNER, () => null), fallback(mine.id), 'a core without shell sessions');
});
