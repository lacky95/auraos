// D163: the tab's shell session in the browser (lib/shellSessionsClient.ts):
// the boot decision, the event filter the desktop applies to workspace
// events, the claim filter and the URL of a shell.
//
//   node_modules/.bin/tsx --test test/shell-sessions-client.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  bootDecision, isOwnClaim, isOwnShellDeleted, isOwnShellEvent, parseStoredShell, shellUrl,
  listShells, createShell, renameShell, deleteShell, ShellSessionsError,
} from '../src/lib/shellSessionsClient.ts';

const SH = 'sh-AAAAAAAAAAAAAAAB';
const OWN_DEFAULT = { userId: 'default', shellSessionId: 'default' };
const OWN_B = { userId: 'default', shellSessionId: SH };

test('shellUrl: bare / for the default shell', () => {
  assert.equal(shellUrl('default'), '/');
  assert.equal(shellUrl(SH), `/?shell=${SH}`);
});

test('parseStoredShell: tolerant of junk; mode defaults to mirrored', () => {
  assert.equal(parseStoredShell(null), null);
  assert.equal(parseStoredShell('{nope'), null);
  assert.equal(parseStoredShell('{"mode":"independent"}'), null);
  assert.deepEqual(parseStoredShell(`{"id":"${SH}","mode":"independent"}`), { id: SH, mode: 'independent' });
  assert.deepEqual(parseStoredShell(`{"id":"${SH}","mode":"weird"}`), { id: SH, mode: 'mirrored' });
});

test('bootDecision: a tab that never chose stays on the default shell, as before', () => {
  assert.deepEqual(bootDecision({ id: 'default', userId: 'default' }, null, false), { action: 'stay', tab: { id: 'default', mode: 'mirrored' } });
});

test('bootDecision: bare / with a remembered shell goes to that shell\'s page; the URL wins otherwise', () => {
  const stored = { id: SH, mode: 'independent' as const };
  assert.deepEqual(bootDecision({ id: 'default', userId: 'default' }, stored, false), { action: 'redirect', url: `/?shell=${SH}` });
  // `/?shell=default` (or any shell in the URL) is an explicit choice.
  assert.deepEqual(bootDecision({ id: 'default', userId: 'default' }, stored, true), { action: 'stay', tab: { id: 'default', mode: 'mirrored' } });
  assert.deepEqual(bootDecision({ id: SH, userId: 'default' }, stored, true), { action: 'stay', tab: stored }, 'a reload keeps the mode');
});

test('bootDecision: an unknown or foreign shell falls back to the default shell with a notice, never a redirect loop', () => {
  const d = bootDecision({ id: 'default', userId: 'default', requested: SH, notice: 'not-found' }, { id: SH, mode: 'mirrored' }, true);
  assert.deepEqual(d, { action: 'fallback', tab: { id: 'default', mode: 'mirrored' }, notice: { kind: 'not-found', shellSessionId: SH } });
});

test('isOwnShellEvent: workspace events of the own user and shell only; absent shell = default', () => {
  const t = (ev: Record<string, unknown>, own = OWN_DEFAULT) => isOwnShellEvent(ev, own);
  // Older emitters: no userId, no shellSessionId → the default shell.
  assert.equal(t({ type: 'workspaces:changed' }), true);
  assert.equal(t({ type: 'workspace:activated' }, OWN_B), false);
  assert.equal(t({ type: 'workspaces:changed', userId: 'default', shellSessionId: 'default' }), true);
  assert.equal(t({ type: 'workspaces:changed', userId: 'default', shellSessionId: SH }), false, 'another shell of mine');
  assert.equal(t({ type: 'workspaces:changed', userId: 'default', shellSessionId: SH }, OWN_B), true);
  assert.equal(t({ type: 'workspaces:changed', userId: 'uaaaaaaaaaaaaaaa', shellSessionId: 'default' }), false, 'another user\'s');
  assert.equal(t({ type: 'workspace:activated', userId: 'uaaaaaaaaaaaaaaa' }), false);
  assert.equal(t({ type: 'kv:changed', namespace: 'os', key: 'workspaces', userId: 'default', shellSessionId: SH }, OWN_B), true);
  assert.equal(t({ type: 'kv:changed', namespace: 'os', key: 'theme', userId: 'default' }), false, 'other keys never');
  assert.equal(t({ type: 'activity:opened' }), false);
});

test('isOwnClaim and isOwnShellDeleted: user and shell must both match', () => {
  assert.equal(isOwnClaim({ type: 'shell:claim', userId: 'default', shellSessionId: 'default', viewId: 'a' }, OWN_DEFAULT), true);
  assert.equal(isOwnClaim({ type: 'shell:claim', userId: 'default', shellSessionId: SH, viewId: 'a' }, OWN_DEFAULT), false);
  assert.equal(isOwnClaim({ type: 'shell:claim', userId: 'uaaaaaaaaaaaaaaa', shellSessionId: 'default', viewId: 'a' }, OWN_DEFAULT), false);
  assert.equal(isOwnClaim({ type: 'shell:claim', userId: 'default', shellSessionId: 'default' }, OWN_DEFAULT), false, 'no view');
  assert.equal(isOwnShellDeleted({ type: 'shell:sessionsChanged', change: 'deleted', userId: 'default', shellSessionId: SH }, OWN_B), true);
  assert.equal(isOwnShellDeleted({ type: 'shell:sessionsChanged', change: 'renamed', userId: 'default', shellSessionId: SH }, OWN_B), false);
  assert.equal(isOwnShellDeleted({ type: 'shell:sessionsChanged', change: 'deleted', userId: 'default', shellSessionId: SH }, OWN_DEFAULT), false);
});

test('the /api/os/shells calls: methods, paths, bodies; errors carry the code', async () => {
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ method: init?.method ?? 'GET', url, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (init?.method === 'DELETE') return new Response(JSON.stringify({ error: 'Unknown shell session', code: 'SHELL_SESSION_NOT_FOUND' }), { status: 404 });
    return new Response(JSON.stringify(init?.method ? { id: SH } : { shells: [{ id: 'default', attachedClients: 1 }] }), { status: init?.method === 'POST' ? 201 : 200 });
  }) as typeof fetch;
  assert.deepEqual(await listShells(), [{ id: 'default', attachedClients: 1 }]);
  await createShell();
  await createShell('Tablet');
  await renameShell(SH, null);
  await assert.rejects(deleteShell(SH), (e: unknown) => e instanceof ShellSessionsError && e.status === 404 && e.code === 'SHELL_SESSION_NOT_FOUND');
  assert.deepEqual(calls, [
    { method: 'GET', url: '/api/os/shells' },
    { method: 'POST', url: '/api/os/shells', body: {} },
    { method: 'POST', url: '/api/os/shells', body: { name: 'Tablet' } },
    { method: 'PATCH', url: `/api/os/shells/${SH}`, body: { name: null } },
    { method: 'DELETE', url: `/api/os/shells/${SH}` },
  ]);
});
