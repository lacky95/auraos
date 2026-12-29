// D163: the server writers cover every shell document of a user, and deleting
// a shell moves its windows instead of stopping anything.
//
//   node_modules/.bin/tsx --test test/shell-session-lifecycle.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deleteShell, exclusiveMembers, type ShellSessionsApiDeps } from '../src/lib/shellSessionsApi.ts';
import { remapWorkspaces, sweepWorkspaces } from '../src/lib/desktopSession.ts';
import { placeWindowsInShells, shellPlacements, type RestoredActivity } from '../src/lib/appRestart.ts';
import { doc, recordEvents, setup } from './helpers/shellSessionFakes.ts';

const OWNER = { userId: 'default', kind: 'user' };
const P = 'user/default/prefs';

/** An AppManager with the given live activity ids. Anything that would stop or close throws. */
function mgrWith(live: string[]) {
  const boom = () => { throw new Error('a shell operation must never stop or close anything'); };
  return {
    getAllActivities: () => live.map((activityId) => ({ activityId })),
    getAllInstances: () => [],
    getManifest: () => undefined,
    stop: boom, stopAll: boom, closeActivity: boom, destroyActivity: boom,
  } as never;
}

async function withMgr<T>(mgr: unknown, fn: () => Promise<T>): Promise<T> {
  const g = globalThis as Record<string, unknown>;
  const prev = g['__aura_app_manager__'];
  g['__aura_app_manager__'] = mgr;
  try { return await fn(); } finally { g['__aura_app_manager__'] = prev; }
}

function apiDeps(s: ReturnType<typeof setup>): ShellSessionsApiDeps {
  return { caller: async () => OWNER, shells: () => s.shells as never, clients: () => null, workspaces: s.ws };
}
const del = (s: ReturnType<typeof setup>, id: string) =>
  deleteShell(new Request('http://aura.test/api/os/shells/x', { method: 'DELETE' }), id, apiDeps(s));

test('exclusiveMembers: the windows no other shell holds, in order, once', () => {
  assert.deepEqual(exclusiveMembers(doc([['a', 'b'], ['c', 'a']]) as never, [doc([['b']]) as never, doc([['x']]) as never]), ['a', 'c']);
});

test('deleting a shell moves only its own windows into one new default workspace named after it; nothing stops', async () => {
  const s = setup();
  const sh = await s.shells.create('default', { name: 'Tablet' });
  const other = await s.shells.create('default');
  await s.ws.write('default', 'default', doc([['shared'], ['m']], 'ws-2'));
  const tabDoc = doc([['shared', 'only1'], ['only2', 'inother']]);
  (tabDoc.workspaces[0] as Record<string, unknown>)['activities'] = { only1: { name: 'Notes' }, shared: { name: 'S' } };
  await s.ws.write('default', sh.id, tabDoc);
  await s.ws.write('default', other.id, doc([['inother']]));

  const rec = recordEvents(['shell:sessionsChanged', 'kv:changed', 'app:stateChanged', 'activity:closed']);
  try {
    const res = await withMgr(mgrWith(['shared', 'only1', 'only2', 'inother', 'm']), () => del(s, sh.id));
    assert.equal(res.status, 200);
    const body = await res.json() as { deleted: boolean; moved: string[]; workspaceId: string };
    assert.deepEqual(body, { deleted: true, moved: ['only1', 'only2'], workspaceId: 'ws-3' });

    const main = s.mem.m.get(`${P}:workspaces`)!.value as ReturnType<typeof doc>;
    assert.equal(main.activeWorkspaceId, 'ws-2', 'the default shell keeps its active workspace');
    assert.deepEqual(main.workspaces.map((w) => [w.id, w.name, w.members]), [
      ['ws-1', 'WS 1', ['shared']], ['ws-2', 'WS 2', ['m']], ['ws-3', 'Tablet', ['only1', 'only2']],
    ]);
    assert.deepEqual((main.workspaces[2] as Record<string, unknown>)['activities'], { only1: { name: 'Notes' } });
    assert.equal(s.mem.m.has(`${P}:workspaces/${sh.id}`), false, 'its document is gone');
    assert.equal(await s.shells.get('default', sh.id), null, 'and its record');
    assert.deepEqual(s.mem.m.get(`${P}:workspaces/${other.id}`)!.value, doc([['inother']]), 'other shells untouched');
    assert.ok(rec.seen.some((x) => x.type === 'shell:sessionsChanged' && x.ev['change'] === 'deleted' && x.ev['shellSessionId'] === sh.id));
    assert.ok(!rec.seen.some((x) => x.type === 'app:stateChanged' || x.type === 'activity:closed'), 'no instance or window event');
  } finally { rec.stop(); }

  // A shell with nothing of its own adds no workspace.
  const empty = await s.shells.create('default', { name: 'Empty' });
  await s.ws.write('default', empty.id, doc([['shared']]));
  const r2 = await withMgr(mgrWith([]), () => del(s, empty.id));
  assert.deepEqual(await r2.json(), { deleted: true, moved: [] });
  assert.equal((s.mem.m.get(`${P}:workspaces`)!.value as ReturnType<typeof doc>).workspaces.length, 3);
  // Deleted twice: not found.
  assert.equal((await del(s, empty.id)).status, 404);
});

test('restore remap covers every shell document of the user', async () => {
  const s = setup();
  const sh = await s.shells.create('default');
  await s.ws.write('default', 'default', doc([['old#a1', 'gone']]));
  await s.ws.write('default', sh.id, doc([['old#a1'], ['old#a2']]));
  const pruned = await remapWorkspaces(mgrWith(['new#a1', 'new#a2']), { 'old#a1': 'new#a1', 'old#a2': 'new#a2' }, 'default', s.ws);
  assert.equal(pruned, 1);
  assert.deepEqual((s.mem.m.get(`${P}:workspaces`)!.value as ReturnType<typeof doc>).workspaces[0]!.members, ['new#a1']);
  assert.deepEqual((s.mem.m.get(`${P}:workspaces/${sh.id}`)!.value as ReturnType<typeof doc>).workspaces.map((w) => w.members), [['new#a1'], ['new#a2']]);
});

test('the member sweep prunes dead windows from every shell of every user, after the grace', async () => {
  const s = setup();
  const sh = await s.shells.create('default');
  const bobs = await s.shells.create('uaaaaaaaaaaaaaaa');
  await s.ws.write('default', 'default', doc([['live', 'dead1']]));
  await s.ws.write('default', sh.id, doc([['dead1', 'dead2']]));
  await s.ws.write('uaaaaaaaaaaaaaaa', bobs.id, doc([['dead3', 'live']]));
  const mgr = mgrWith(['live']);
  const deadSince = new Map<string, number>();
  const users = ['default', 'uaaaaaaaaaaaaaaa'];
  const first = await sweepWorkspaces(mgr, users, deadSince, 1_000, s.ws);
  assert.deepEqual(first, { pruned: [], waiting: true }, 'dead, but in grace');
  const second = await sweepWorkspaces(mgr, users, deadSince, 1_000 + 31_000, s.ws);
  assert.deepEqual(second.pruned.sort(), ['dead1', 'dead2', 'dead3']);
  assert.deepEqual((s.mem.m.get(`${P}:workspaces`)!.value as ReturnType<typeof doc>).workspaces[0]!.members, ['live']);
  assert.deepEqual((s.mem.m.get(`${P}:workspaces/${sh.id}`)!.value as ReturnType<typeof doc>).workspaces[0]!.members, []);
  assert.deepEqual((s.mem.m.get(`user/uaaaaaaaaaaaaaaa/prefs:workspaces/${bobs.id}`)!.value as ReturnType<typeof doc>).workspaces[0]!.members, ['live']);
  assert.equal(deadSince.size, 0);
});

test('placement after an app restart: each shell gets the new window where it had the old one', async () => {
  const s = setup();
  const sh = await s.shells.create('default');
  const third = await s.shells.create('default');
  await s.ws.write('default', 'default', doc([['x', 'app-1#a1', 'y']]));
  await s.ws.write('default', sh.id, doc([['z'], ['app-1#a1']]));
  await s.ws.write('default', third.id, doc([['w']]));
  const before = await shellPlacements('default', ['app-1#a1'], s.ws);
  // A tab of the third shell claimed the new window meanwhile: it never had the old one.
  await s.ws.write('default', third.id, doc([['w', 'app-2#a1']]));
  const restored: RestoredActivity[] = [{ from: 'app-1#a1', to: 'app-2#a1', instanceId: 'app-2', activityId: 'app-2#a1', path: '/' }];
  const rec = recordEvents(['workspaces:changed']);
  try {
    assert.equal(await placeWindowsInShells('default', restored, [], before, s.ws), true);
    assert.deepEqual((s.mem.m.get(`${P}:workspaces`)!.value as ReturnType<typeof doc>).workspaces[0]!.members, ['x', 'app-2#a1', 'y']);
    assert.deepEqual((s.mem.m.get(`${P}:workspaces/${sh.id}`)!.value as ReturnType<typeof doc>).workspaces.map((w) => w.members), [['z'], ['app-2#a1']]);
    assert.deepEqual((s.mem.m.get(`${P}:workspaces/${third.id}`)!.value as ReturnType<typeof doc>).workspaces[0]!.members, ['w']);
    assert.deepEqual(rec.seen.map((x) => x.ev['shellSessionId']).sort(), ['default', sh.id, third.id].sort());
  } finally { rec.stop(); }
});
