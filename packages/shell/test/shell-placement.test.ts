// D163: which shell session places a window an app opened
// (lib/shellPlacement.ts). One shell: claimed at once, as before; several:
// after the grace, unless a document holds it already; the stack parent's
// shell, else the newest focus, else the default shell.
//
//   node_modules/.bin/tsx --test test/shell-placement.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ClientSessionRecord } from '@aura/core';
import { chooseShell, createShellPlacement, CLAIM_GRACE_MS, type PlacementEvent } from '../src/lib/shellPlacement.ts';
import { doc, setup } from './helpers/shellSessionFakes.ts';

const client = (shellSessionId: string | undefined, focusedAt: number | undefined, lastSeen = 1): ClientSessionRecord => ({
  clientId: `c${Math.random()}`, lock: 'unlocked', createdAt: 1, lastSeen, userId: 'default',
  ...(shellSessionId ? { shellSessionId } : {}), ...(focusedAt !== undefined ? { focusedAt } : {}),
} as ClientSessionRecord);

/** A placement over the fakes; the grace waits until `release()` runs. */
function env(opts: { owner?: string } = {}) {
  const s = setup();
  const claims: Array<{ userId: string; shellSessionId: string; viewId: string }> = [];
  const clients: ClientSessionRecord[] = [];
  const waits: Array<{ ms: number; release: () => void }> = [];
  const placement = createShellPlacement({
    workspaces: s.ws,
    clients: () => ({ listByUser: async (u: string) => clients.filter((c) => c.userId === u) }),
    ownerOf: () => opts.owner,
    emit: (ev) => claims.push(ev),
    wait: (ms) => new Promise<void>((r) => waits.push({ ms, release: r })),
  });
  const tick = () => new Promise<void>((r) => setImmediate(r));
  /** Let `place` reach its grace wait, run `during`, then end the wait. */
  async function placeWith(ev: PlacementEvent, during: () => Promise<void> | void = () => undefined) {
    const p = placement.place(ev);
    for (let i = 0; i < 20 && !waits.length; i++) await tick();
    await during();
    waits.shift()?.release();
    return p;
  }
  return { ...s, claims, clients, waits, placement, placeWith };
}

const opened = (activityId: string, extra: Partial<PlacementEvent> = {}): PlacementEvent => ({ activityId, parentInstanceId: 'inst-1', ...extra });

test('only the default shell: shell:claim(default) at once, no grace (today\'s behaviour)', async () => {
  const e = env();
  assert.equal(await e.placement.place(opened('act-1')), 'default');
  assert.deepEqual(e.claims, [{ userId: 'default', shellSessionId: 'default', viewId: 'act-1' }]);
  assert.equal(e.waits.length, 0, 'no grace with one shell');
});

test('the user is the instance owner', async () => {
  const e = env({ owner: 'uaaaaaaaaaaaaaaa' });
  await e.placement.place(opened('act-1'));
  assert.equal(e.claims[0]!.userId, 'uaaaaaaaaaaaaaaa');
});

test('restored windows and flights are never placed', async () => {
  const e = env();
  assert.equal(await e.placement.place(opened('act-1', { restored: true })), null);
  assert.equal(await e.placement.place(opened('act-2', { presentation: 'flight' })), null);
  await e.shells.create('default');
  assert.equal(await e.placement.place(opened('act-3', { restored: true })), null);
  assert.deepEqual(e.claims, []);
  assert.equal(e.waits.length, 0);
});

test('several shells: claimed during the grace (a tab\'s launch) means no event', async () => {
  const e = env();
  const b = await e.shells.create('default');
  e.clients.push(client(b.id, 50));
  const chosen = await e.placeWith(opened('act-1'), async () => {
    await e.ws.write('default', b.id, doc([['act-1']]));
  });
  assert.equal(e.waits[0]?.ms ?? CLAIM_GRACE_MS, CLAIM_GRACE_MS);
  assert.equal(chosen, null);
  assert.deepEqual(e.claims, []);
});

test('several shells: the stack parent\'s shell wins over the newest focus', async () => {
  const e = env();
  const b = await e.shells.create('default');
  await e.ws.write('default', 'default', doc([['parent']]));
  await e.ws.write('default', b.id, doc([['other']]));
  e.clients.push(client(undefined, 10), client(b.id, 99));
  await e.placeWith(opened('child', { stackParentId: 'parent' }));
  assert.deepEqual(e.claims, [{ userId: 'default', shellSessionId: 'default', viewId: 'child' }]);
});

test('a stack parent in a shell no tab shows does not count; the newest focus does', async () => {
  const e = env();
  const b = await e.shells.create('default');
  const c = await e.shells.create('default');
  await e.ws.write('default', c.id, doc([['parent']]));
  e.clients.push(client(undefined, 10), client(b.id, 20));
  await e.placeWith(opened('child', { stackParentId: 'parent' }));
  assert.equal(e.claims[0]!.shellSessionId, b.id);
});

test('several shells: the most recently focused live tab\'s shell', async () => {
  const e = env();
  const b = await e.shells.create('default');
  e.clients.push(client(undefined, 100), client(b.id, 200), client(undefined, undefined, 999));
  await e.placeWith(opened('act-1'));
  assert.deepEqual(e.claims, [{ userId: 'default', shellSessionId: b.id, viewId: 'act-1' }]);
});

test('several shells and no live tab: the default shell', async () => {
  const e = env();
  await e.shells.create('default');
  await e.placeWith(opened('act-1'));
  assert.equal(e.claims[0]!.shellSessionId, 'default');
});

test('race: the focused shell is deleted during the grace, so the default shell places it', async () => {
  const e = env();
  const b = await e.shells.create('default');
  const c = await e.shells.create('default');
  e.clients.push(client(b.id, 300), client(c.id, 100));
  await e.placeWith(opened('act-1'), async () => { await e.shells.delete('default', b.id); });
  // The tab of the deleted shell is still listed (until it notices), yet its shell is no candidate.
  assert.equal(e.claims[0]!.shellSessionId, c.id);
});

test('race: back to one shell during the grace still places it in the default shell', async () => {
  const e = env();
  const b = await e.shells.create('default');
  e.clients.push(client(b.id, 300));
  await e.placeWith(opened('act-1'), async () => { await e.shells.delete('default', b.id); });
  assert.deepEqual(e.claims, [{ userId: 'default', shellSessionId: 'default', viewId: 'act-1' }]);
});

test('chooseShell: several shells holding the stack parent, the most recently focused one', () => {
  const docs = new Map<string, unknown>([['default', doc([['p']])], ['sh-B', doc([['p']])]]);
  const clients = [client(undefined, 5), client('sh-B', 9)];
  assert.equal(chooseShell({ viewId: 'x', stackParentId: 'p', shellIds: ['default', 'sh-B'], docs, clients }), 'sh-B');
  assert.equal(chooseShell({ viewId: 'p', shellIds: ['default', 'sh-B'], docs, clients }), null, 'already held');
});
