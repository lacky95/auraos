// D121 O9/O10 skeleton: `/api/admin/runtimes/ownership/**` (lib/runtimeOwnership.ts). The routes only
// collect what each runtime's ownership group answers; the preview and dry run are read-only and the
// apply paths are refused (feature-unsupported) before any approval is asked. Plus the manifest rows.
//
//   node tools/run-tests.mjs --only=shell
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as core from '@aura/core';
import { getOwnership, postAdopt, postGc, type OwnershipDeps } from '../src/lib/runtimeOwnership.ts';
import { ROUTE_ACCESS_MANIFEST } from '../src/lib/access/routeManifest.ts';

const OWN = '11111111-2222-4333-8444-555555555555';

function deps(over: { fail?: boolean } = {}) {
  const seen: Array<{ op: string; arg: unknown }> = [];
  const group: core.RuntimeOwnership = {
    report: async () => {
      if (over.fail) throw new Error('docker: permission denied on /var/run/docker.sock');
      return { runtime: 'container', systemId: OWN, counts: { owned: 0, foreign: 0, ambiguous: 0 }, resources: [], collisions: [], guard: { state: 'ok', conflicts: [] }, basis: 'labels' };
    },
    adoptPreview: async (req) => { seen.push({ op: 'adopt', arg: req }); return { planId: 'p', runtime: 'container', systemId: OWN, guard: 'ok', items: [], notFound: req.refs ?? [], adoptable: 0 }; },
    gcPlan: async (req) => { seen.push({ op: 'gc', arg: req }); return { planId: 'g', runtime: 'container', systemId: OWN, guard: 'ok', items: [], protected: [], skipped: { foreign: 0, ambiguous: 0 } }; },
  };
  const modules = [{ descriptor: { id: 'container' }, ownership: group }, { descriptor: { id: 'fake' } }];
  const d = {
    mgr: {
      runtimes: { list: () => modules },
      getAllInstances: () => [{ instanceId: 'io.x.app-1', state: 'running' }, { instanceId: 'io.x.app-2', state: 'destroyed' }],
    },
  } as unknown as OwnershipDeps;
  return { d, seen };
}
const ctx = (body?: unknown) => ({ request: new Request('http://x/', { method: body === undefined ? 'GET' : 'POST', body: body === undefined ? undefined : JSON.stringify(body) }) }) as never;

test('D121 ownership: GET collects each declaring runtime; an engine failure is named, never its raw text', async () => {
  const ok = await (await getOwnership(ctx(), deps().d)).json();
  assert.deepEqual(ok.runtimes.map((r: { runtime: string }) => r.runtime), ['container']);
  const bad = await (await getOwnership(ctx(), deps({ fail: true }).d)).json();
  assert.equal(bad.runtimes[0].error, 'runtime-unavailable');
  assert.doesNotMatch(JSON.stringify(bad), /docker\.sock/);
});

test('D121 adopt: the preview carries this kernel\'s instance ids as evidence; apply is refused before any approval', async () => {
  const { d, seen } = deps();
  const r = await postAdopt(ctx({ preview: { legacy: true } }), d);
  assert.equal(r.status, 200);
  assert.deepEqual(seen[0], { op: 'adopt', arg: { legacy: true, evidence: { instanceIds: ['io.x.app-1', 'io.x.app-2'] } } });
  assert.equal((await postAdopt(ctx({ preview: {} }), d)).status, 400);
  assert.equal((await postAdopt(ctx({ preview: { refs: [1] } }), d)).status, 400);
  const apply = await postAdopt(ctx({ apply: 'p' }), d);
  assert.equal(apply.status, 501);
  assert.equal((await apply.json()).error, 'feature-unsupported');
  assert.equal(seen.length, 1, 'apply reached no runtime');
});

test('D121 adopt --legacy: a runtime with the inventory answers one inventory (claim + unreferenced + GC dry run); evidence and required from the kernel', async () => {
  const { d, seen } = deps();
  const modules = (d.mgr.runtimes.list() as unknown as Array<{ ownership?: core.RuntimeOwnership }>);
  const claim = { planId: 'p', runtime: 'container', systemId: OWN, guard: 'ok' as const, items: [], notFound: [], adoptable: 0 };
  modules[0]!.ownership!.inventory = async (req) => {
    seen.push({ op: 'inventory', arg: req });
    return { v: 1, inventoryId: 'i', runtime: 'container', systemId: OWN, basis: req.basis, guard: { state: 'ok', conflicts: [] }, counts: { owned: 0, foreign: 0, ambiguous: 0 },
      claim, unreferenced: [], owned: [], collisions: [], foreign: [], gc: { planId: 'g', runtime: 'container', systemId: OWN, guard: 'ok', items: [], protected: [], skipped: { foreign: 0, ambiguous: 0 } },
      evidence: { instances: 2, users: 0, sources: {} } };
  };
  const body = await (await postAdopt(ctx({ preview: { legacy: true } }), d)).json();
  assert.deepEqual(seen, [{ op: 'inventory', arg: { evidence: { instanceIds: ['io.x.app-1', 'io.x.app-2'] }, required: { instanceIds: ['io.x.app-1'] }, basis: 'kernel' } }]);
  assert.equal(body.inventories[0].inventoryId, 'i');
  assert.equal(body.plans[0].planId, 'p', 'plans stay the claim plans (older clients)');
});

test('D121 gc: only the dry run; required = the kernel\'s live instances', async () => {
  const { d, seen } = deps();
  assert.equal((await postGc(ctx({ dryRun: true }), d)).status, 200);
  assert.deepEqual(seen[0], { op: 'gc', arg: { instanceIds: ['io.x.app-1'] } });
  assert.equal((await postGc(ctx({}), d)).status, 501);
  assert.equal((await postGc(ctx({ dryRun: false }), d)).status, 501);
});

test('D121 ownership routes: owner reads in the manifest', () => {
  for (const [path, method] of [['/api/admin/runtimes/ownership', 'GET'], ['/api/admin/runtimes/ownership/adopt', 'POST'], ['/api/admin/runtimes/ownership/gc', 'POST']] as const) {
    const row = (ROUTE_ACCESS_MANIFEST.routes as Record<string, { methods: Record<string, unknown> }>)[path];
    assert.ok(row?.methods[method], `${method} ${path}`);
  }
});
