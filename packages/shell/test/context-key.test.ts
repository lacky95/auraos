// D117.2 (owner Q8): `/api/admin/context-key` (lib/contextKey.ts). The custody
// is an owner view that never carries the key; a re-initialization is only
// for an unusable file key, needs the owner's password (fresh), archives
// (core) and is audited; an env key is the host's.
// @security-test inv.context-key-never-regenerated
//
//   node tools/run-tests.mjs --only=shell
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type * as core from '@aura/core';
import { getContextKey, reinitContextKey, CONTEXT_KEY_AUDIT, type ContextKeyDeps } from '../src/lib/contextKey.ts';
import { ROUTE_ACCESS_MANIFEST } from '../src/lib/access/routeManifest.ts';

const ctx = () => ({ request: new Request('http://shell.test/api/admin/context-key/reinit', { method: 'POST' }), cookies: {} as never }) as never;
const read = async (r: Response) => ({ status: r.status, body: await r.json() as Record<string, any> });

function deps(custody: core.ContextKeyCustody, approve = true) {
  const calls = { asked: [] as Array<{ level: string; action: string }>, reinit: 0, audits: [] as Array<{ action: string; detail: unknown }> };
  const d: ContextKeyDeps = {
    ownerAction: async (_ctx, req) => {
      calls.asked.push({ level: req.level, action: req.action });
      return approve ? ({ kind: 'operator' } as never) : new Response(JSON.stringify({ pending: true }), { status: 202 });
    },
    audit: async (_actor, action, opts) => { calls.audits.push({ action, detail: (opts as { detail?: unknown }).detail }); },
    custody: async () => custody,
    reinitialize: async () => { calls.reinit += 1; return { archived: 3 }; },
  };
  return { d, calls };
}

test('custody: an owner view, never the key', async () => {
  const { d, calls } = deps({ origin: 'file', fingerprinted: true, problem: null, fileMode: '600' });
  const r = await read(await getContextKey(ctx(), d));
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.custody, { origin: 'file', fingerprinted: true, problem: null, fileMode: '600' });
  assert.deepEqual(calls.asked, [{ level: 'session', action: 'admin.read' }]);
});

test('reinit: refused for a usable key and for an env key (the host restores it); nothing is touched', async () => {
  for (const [custody, code] of [
    [{ origin: 'file', fingerprinted: true, problem: null }, 'context-key-usable'],
    [{ origin: 'env', fingerprinted: true, problem: 'mismatch' }, 'set-on-host'],
  ] as const) {
    const { d, calls } = deps(custody as core.ContextKeyCustody);
    const r = await read(await reinitContextKey(ctx(), d));
    assert.equal(r.status, 409);
    assert.equal(r.body.error, code);
    assert.equal(calls.reinit, 0);
    assert.equal(calls.asked.length, 0);
  }
});

test('reinit: an unusable key needs the owner\'s password; only then is Context re-initialized, and it is audited', async () => {
  const waiting = deps({ origin: 'none', fingerprinted: true, problem: 'missing' }, false);
  assert.equal((await reinitContextKey(ctx(), waiting.d)).status, 202, 'waits for the approval');
  assert.equal(waiting.calls.reinit, 0);
  const { d, calls } = deps({ origin: 'file', fingerprinted: true, problem: 'corrupt' });
  const r = await read(await reinitContextKey(ctx(), d));
  assert.deepEqual([r.status, r.body.archived], [200, 3]);
  assert.deepEqual(calls.asked, [{ level: 'fresh', action: 'admin.change' }]);
  assert.equal(calls.reinit, 1);
  assert.deepEqual(calls.audits, [{ action: CONTEXT_KEY_AUDIT.reinitialized, detail: { problem: 'corrupt', archived: 3 } }]);
});

test('the access manifest classifies both routes', () => {
  const m = ROUTE_ACCESS_MANIFEST.routes as Record<string, { methods: Record<string, unknown> }>;
  assert.ok(m['/api/admin/context-key']?.methods['GET']);
  assert.ok(m['/api/admin/context-key/reinit']?.methods['POST']);
});
