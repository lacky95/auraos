// The caller check (src/lib/caller-guard.ts): only the shell or this container, lifecycle routes excepted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { servesCaller } from '../src/lib/caller-guard.ts';

const SHELL = '172.18.0.2';
const deps = { fromShell: async (peer) => peer === SHELL || peer === '127.0.0.1' };

test('the shell and this container are served', async () => {
  assert.equal(await servesCaller('/api/mcp', SHELL, deps), true);
  assert.equal(await servesCaller('/api/mcp', '127.0.0.1', deps), true);
  assert.equal(await servesCaller('/', SHELL, deps), true);
});

test('another app container on aura-net is refused on every route', async () => {
  for (const p of ['/api/mcp', '/api/history', '/api/bookmarks', '/api/channel', '/files/notes/a.md', '/']) {
    assert.equal(await servesCaller(p, '172.18.0.9', deps), false, p);
  }
});

test('an unknown peer is refused, a failing check is refused', async () => {
  assert.equal(await servesCaller('/api/mcp', undefined, deps), false);
  assert.equal(await servesCaller('/api/mcp', SHELL, { fromShell: async () => { throw new Error('dns'); } }), false);
});

test('lifecycle routes keep their own guard (the kernel probes them)', async () => {
  assert.equal(await servesCaller('/api/lifecycle/health', '172.18.0.9', deps), true);
  assert.equal(await servesCaller('/api/lifecycle/onStart', undefined, deps), true);
  assert.equal(await servesCaller('/api/lifecyclex', '172.18.0.9', deps), false);
});
