// D163: lib/workspaceClient.ts reads and writes the document of the tab's
// shell session. Unconfigured (or the default shell) it is the bare endpoint
// exactly as before; another shell goes to `?shell=<id>` for every request,
// the unload flush included; a 404 SHELL_SESSION_NOT_FOUND runs the hook once.
//
//   node_modules/.bin/tsx --test test/workspace-shell-endpoint.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as wc from '../src/lib/workspaceClient.ts';
import type { Workspace, WorkspaceState } from '../src/lib/workspaceClient.ts';

const ws = (id: string, members: string[] = []): Workspace => ({ id, name: id, layoutId: 'tiling', members });
const SHELL = 'sh-AAAAAAAAAAAAAAAB';

/** Records every request's method and URL; answers like the KV route. */
function fakeFetch(opts: { gone?: boolean } = {}) {
  const calls: Array<{ method: string; url: string; keepalive?: boolean }> = [];
  let entry = { value: { activeWorkspaceId: 'ws-1', workspaces: [ws('ws-1'), ws('ws-2')] } as WorkspaceState, updatedAt: 5 };
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ method: init?.method ?? 'GET', url, ...(init?.keepalive ? { keepalive: true } : {}) });
    if (opts.gone) return new Response(JSON.stringify({ error: 'Unknown shell session', code: 'SHELL_SESSION_NOT_FOUND' }), { status: 404 });
    if (init?.method === 'PUT') {
      const body = JSON.parse(String(init.body)) as { value: WorkspaceState };
      entry = { value: body.value, updatedAt: entry.updatedAt + 1 };
    }
    return new Response(JSON.stringify(entry), { status: 200 });
  }) as typeof fetch;
  return calls;
}

test('workspacesEndpoint: the default shell is the bare endpoint', () => {
  assert.equal(wc.workspacesEndpoint(undefined), '/api/kv/os/workspaces');
  assert.equal(wc.workspacesEndpoint(null), '/api/kv/os/workspaces');
  assert.equal(wc.workspacesEndpoint('default'), '/api/kv/os/workspaces');
  assert.equal(wc.workspacesEndpoint(SHELL), `/api/kv/os/workspaces?shell=${SHELL}`);
});

test('unconfigured (no page, no #aura-initial-shell): every request is the bare endpoint, as before', async () => {
  const calls = fakeFetch();
  wc.hydrate({ activeWorkspaceId: 'ws-1', workspaces: [ws('ws-1'), ws('ws-2')] }, 5);
  await wc.setActive('ws-2');
  await wc.refresh();
  assert.equal(wc.currentShellSessionId(), 'default');
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), ['PUT /api/kv/os/workspaces', 'GET /api/kv/os/workspaces']);
});

test('configured for another shell: refresh, writes and the unload flush go to ?shell=', async () => {
  const lost: string[] = [];
  wc.configure({ shellSessionId: SHELL, onShellSessionNotFound: (id) => lost.push(id) });
  const calls = fakeFetch();
  wc.hydrate({ activeWorkspaceId: 'ws-1', workspaces: [ws('ws-1'), ws('ws-2')] }, 5);
  await wc.refresh();
  await wc.createWorkspace('x');
  wc.patchWorkspaceDebounced('ws-1', { name: 'renamed' }, 60_000);
  wc.flushPendingOnUnload();
  const url = `/api/kv/os/workspaces?shell=${SHELL}`;
  assert.deepEqual(calls, [
    { method: 'GET', url }, { method: 'PUT', url }, { method: 'PUT', url, keepalive: true },
  ]);
  assert.deepEqual(lost, []);
});

test('the shell is gone (404 SHELL_SESSION_NOT_FOUND): the hook runs once, the optimistic change reverts', async () => {
  const lost: string[] = [];
  wc.configure({ shellSessionId: SHELL, onShellSessionNotFound: (id) => lost.push(id) });
  wc.hydrate({ activeWorkspaceId: 'ws-1', workspaces: [ws('ws-1'), ws('ws-2')] }, 5);
  const calls = fakeFetch({ gone: true });
  await wc.setActive('ws-2');
  await assert.rejects(wc.refresh());
  assert.deepEqual(lost, [SHELL], 'once, not per request');
  assert.equal(calls.length, 2, 'the boot retry does not retry a missing shell');
  assert.equal(wc.getCached()!.activeWorkspaceId, 'ws-1');
});

test('the default shell never reports a lost shell; back to default is the bare endpoint again', async () => {
  const lost: string[] = [];
  wc.configure({ shellSessionId: 'default', onShellSessionNotFound: (id) => lost.push(id) });
  const calls = fakeFetch({ gone: true });
  await assert.rejects(wc.refresh());
  assert.deepEqual(lost, []);
  assert.equal(calls[0]!.url, '/api/kv/os/workspaces');
});

test('a write keeps the shell it started with when the page switches shells mid-flight', async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    urls.push(url);
    await new Promise((r) => setImmediate(r));
    const body = init?.body ? JSON.parse(String(init.body)) as { value: WorkspaceState } : null;
    return new Response(JSON.stringify({ value: body?.value, updatedAt: 9 }), { status: 200 });
  }) as typeof fetch;
  wc.configure({ shellSessionId: SHELL });
  wc.hydrate({ activeWorkspaceId: 'ws-1', workspaces: [ws('ws-1'), ws('ws-2')] }, 1);
  const a = wc.setActive('ws-2');
  wc.configure({ shellSessionId: 'default' });
  const b = wc.createWorkspace();
  await Promise.all([a, b]);
  assert.deepEqual(urls, [`/api/kv/os/workspaces?shell=${SHELL}`, '/api/kv/os/workspaces']);
});
