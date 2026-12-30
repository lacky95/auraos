// Launcher tag strip order (drag to reorder): the stored order merge, the
// drop slot and edge scroll math shared with the workspace strip, and the
// conditional pref writes (409 → rebase) the tags are stored with.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  deleteTag, mergeOrder, moveItem, moveTag, normalizeUserTags, placeTag, renameTag, stripOrder, addTag, type UserTags,
} from '../src/lib/launcherTagOps.ts';
import { EDGE_SCROLL_PX, edgeVelocity, insertSlot } from '../src/lib/dragReorder.ts';
import { createUserPrefStore } from '../src/lib/userPrefStore.ts';

const BUILTINS = ['System', 'Development', 'Media'];

test('mergeOrder: stored names first, unknown ones skipped, the rest in default order', () => {
  assert.deepEqual(mergeOrder(['a', 'b', 'c', 'd'], undefined), ['a', 'b', 'c', 'd']);
  assert.deepEqual(mergeOrder(['a', 'b', 'c', 'd'], []), ['a', 'b', 'c', 'd']);
  assert.deepEqual(mergeOrder(['a', 'b', 'c', 'd'], ['c', 'gone', 'a']), ['c', 'a', 'b', 'd']);
  assert.deepEqual(mergeOrder(['a', 'b'], ['b', 'b', 'a']), ['b', 'a']);
});

test('moveItem moves and clamps', () => {
  assert.deepEqual(moveItem(['a', 'b', 'c'], 0, 2), ['b', 'c', 'a']);
  assert.deepEqual(moveItem(['a', 'b', 'c'], 2, 0), ['c', 'a', 'b']);
  assert.deepEqual(moveItem(['a', 'b', 'c'], 1, 99), ['a', 'c', 'b']);
  assert.deepEqual(moveItem(['a', 'b', 'c'], 5, 0), ['a', 'b', 'c']);
});

test('an old document without order keeps the default strip', () => {
  const s = normalizeUserTags({ tags: ['work', 'fun'], assigned: { 'x.app': ['work'] } });
  assert.equal('order' in s, false);
  assert.deepEqual(stripOrder(s, BUILTINS), ['System', 'Development', 'Media', 'work', 'fun']);
});

test('normalize keeps a valid order and drops junk in it', () => {
  const s = normalizeUserTags({ tags: ['work'], assigned: {}, order: ['work', 7, '  Media ', '', 'work', null] });
  assert.deepEqual(s.order, ['work', 'Media']);
  assert.deepEqual(normalizeUserTags({ tags: [], assigned: {}, order: 'nope' }), { tags: [], assigned: {} });
});

test('placeTag moves built-in and user tags alike and keeps tags in step', () => {
  const s: UserTags = { tags: ['work', 'fun'], assigned: {} };
  const a = placeTag(s, BUILTINS, 'fun', 0);
  assert.deepEqual(stripOrder(a, BUILTINS), ['fun', 'System', 'Development', 'Media', 'work']);
  assert.deepEqual(a.tags, ['fun', 'work']);
  const b = placeTag(a, BUILTINS, 'System', 4);
  assert.deepEqual(stripOrder(b, BUILTINS), ['fun', 'Development', 'Media', 'work', 'System']);
  // No move, no new value (nothing to write).
  assert.equal(placeTag(b, BUILTINS, 'Media', 2), b);
  assert.equal(placeTag(s, BUILTINS, 'nope', 0), s);
});

test('names not shown now keep their remembered place; new tags go at the end', () => {
  let s: UserTags = { tags: ['work'], assigned: {}, order: ['Games', 'work', 'System'] };
  assert.deepEqual(stripOrder(s, BUILTINS), ['work', 'System', 'Development', 'Media']);
  s = placeTag(s, BUILTINS, 'Media', 0);
  assert.deepEqual(s.order, ['Media', 'work', 'System', 'Development', 'Games']);
  s = addTag(s, 'x.app', 'later');
  assert.deepEqual(stripOrder(s, BUILTINS), ['Media', 'work', 'System', 'Development', 'later']);
  // The category comes back where it was.
  assert.deepEqual(stripOrder(s, [...BUILTINS, 'Games']), ['Media', 'work', 'System', 'Development', 'Games', 'later']);
});

test('moveTag steps one place in the strip, built-in tags included', () => {
  const s: UserTags = { tags: ['work'], assigned: {} };
  assert.deepEqual(stripOrder(moveTag(s, BUILTINS, 'work', -1), BUILTINS), ['System', 'Development', 'work', 'Media']);
  assert.deepEqual(stripOrder(moveTag(s, BUILTINS, 'System', 1), BUILTINS), ['Development', 'System', 'Media', 'work']);
  assert.equal(moveTag(s, BUILTINS, 'System', -1), s);
  assert.equal(moveTag(s, BUILTINS, 'work', 1), s);
});

test('rename and delete carry the order along', () => {
  const s: UserTags = { tags: ['work', 'fun'], assigned: { a: ['work'], b: ['fun', 'work'] }, order: ['fun', 'System', 'work'] };
  assert.deepEqual(renameTag(s, 'work', 'job').order, ['fun', 'System', 'job']);
  const merged = renameTag(s, 'work', 'FUN');
  assert.deepEqual(merged.order, ['fun', 'System']);
  assert.deepEqual(merged.assigned, { a: ['fun'], b: ['fun'] });
  assert.deepEqual(deleteTag(s, 'fun').order, ['System', 'work']);
  // Without an order the shape stays as it was.
  assert.equal('order' in deleteTag({ tags: ['x'], assigned: {} }, 'x'), false);
  assert.equal('order' in renameTag({ tags: ['x'], assigned: {} }, 'x', 'y'), false);
});

test('insertSlot: before the first middle past the pointer, else the end', () => {
  const mids = [10, 30, 50];
  assert.equal(insertSlot(mids, 0), 0);
  assert.equal(insertSlot(mids, 20), 1);
  assert.equal(insertSlot(mids, 49), 2);
  assert.equal(insertSlot(mids, 50), 3);
  assert.equal(insertSlot([], 5), 0);
});

test('edgeVelocity ramps up towards an edge and is full speed past it', () => {
  assert.equal(edgeVelocity(150, 0, 300), 0);
  assert.equal(edgeVelocity(EDGE_SCROLL_PX, 0, 300), 0);
  assert.equal(edgeVelocity(EDGE_SCROLL_PX / 2, 0, 300), -0.5);
  assert.equal(edgeVelocity(0, 0, 300), -1);
  assert.equal(edgeVelocity(-40, 0, 300), -1);
  assert.equal(edgeVelocity(300 - EDGE_SCROLL_PX / 2, 0, 300), 0.5);
  assert.equal(edgeVelocity(400, 0, 300), 1);
});

/** In-memory `/api/kv/os/launcher-tags` with the server's `ifUpdatedAt` rule. */
function fakeServer(value: unknown, updatedAt: number) {
  const srv = { entry: { value, updatedAt }, puts: [] as Array<{ ifUpdatedAt?: number; status: number }> };
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { value: unknown; ifUpdatedAt?: number };
    if (body.ifUpdatedAt !== undefined && body.ifUpdatedAt !== srv.entry.updatedAt) {
      srv.puts.push({ ifUpdatedAt: body.ifUpdatedAt, status: 409 });
      return new Response(JSON.stringify({ error: 'stale', current: srv.entry }), { status: 409 });
    }
    srv.puts.push({ ifUpdatedAt: body.ifUpdatedAt, status: 200 });
    srv.entry = { value: body.value, updatedAt: srv.entry.updatedAt + 1 };
    return new Response(JSON.stringify(srv.entry), { status: 200 });
  }) as typeof fetch;
  return srv;
}

test('a reorder on a stale copy rebases on the newer value instead of overwriting it', async () => {
  const boot: UserTags = { tags: ['work'], assigned: {} };
  // Another device added a tag after this page loaded.
  const srv = fakeServer({ tags: ['work', 'fun'], assigned: { a: ['fun'] } }, 2);
  const store = createUserPrefStore({ key: 'launcher-tags', value: boot, updatedAt: 1, normalize: normalizeUserTags });
  const seen: UserTags[] = [];
  store.subscribe((s) => seen.push(s));
  store.update((s) => placeTag(s, BUILTINS, 'work', 0));
  assert.deepEqual(stripOrder(store.get(), BUILTINS), ['work', 'System', 'Development', 'Media']);
  await store.settled();
  assert.deepEqual(srv.puts.map((p) => p.status), [409, 200]);
  const stored = srv.entry.value as UserTags;
  assert.deepEqual(stored.tags, ['work', 'fun']);
  assert.deepEqual(stored.assigned, { a: ['fun'] });
  assert.deepEqual(stripOrder(stored, BUILTINS), ['work', 'System', 'Development', 'Media', 'fun']);
  assert.deepEqual(store.get(), stored);
  assert.ok(seen.length >= 2);
  // The next write names the version it got back.
  store.update((s) => placeTag(s, BUILTINS, 'fun', 0));
  await store.settled();
  assert.deepEqual(srv.puts.at(-1), { ifUpdatedAt: 3, status: 200 });
});

test('edits queued during a write all reach the server; an echo does not replay them', async () => {
  const srv = fakeServer({ tags: [], assigned: {} }, 5);
  const store = createUserPrefStore({ key: 'launcher-tags', value: { tags: [], assigned: {} }, updatedAt: 5, normalize: normalizeUserTags });
  store.update((s) => addTag(s, 'a', 'one'));
  store.update((s) => addTag(s, 'b', 'two'));
  // This tab's own write comes back as kv:changed while the second is pending.
  store.receive({ tags: ['one'], assigned: { a: ['one'] } });
  await store.settled();
  assert.deepEqual(store.get(), { tags: ['one', 'two'], assigned: { a: ['one'], b: ['two'] } });
  assert.deepEqual(srv.entry.value, store.get());
  // Idle: another tab's value is adopted as is.
  store.receive({ tags: ['x'], assigned: {}, order: ['x'] });
  assert.deepEqual(store.get(), { tags: ['x'], assigned: {}, order: ['x'] });
});
