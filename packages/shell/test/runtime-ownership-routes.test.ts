// D121 O9/O10 skeleton: `/api/admin/runtimes/ownership/**` (lib/runtimeOwnership.ts). The routes only
// collect what each runtime's ownership group answers; the preview and dry run are read-only and the
// apply paths are refused (feature-unsupported) before any approval is asked. Plus the manifest rows.
//
//   node tools/run-tests.mjs --only=shell
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as core from '@aura/core';
import { getMigrations, getOwnership, postAdopt, postGc, postMigrationAccept, type OwnershipDeps } from '../src/lib/runtimeOwnership.ts';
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

test('D121 gc: the dry run per runtime with the kernel\'s live instances as required and the stored retention; a bad body is refused', async () => {
  const { d, seen } = deps();
  assert.equal((await postGc(ctx({ dryRun: true }), d)).status, 200);
  assert.deepEqual(seen[0], { op: 'gc', arg: { instanceIds: ['io.x.app-1'], cause: 'manual', retention: core.retentionOf(null) } });
  assert.equal((await postGc(ctx({}), d)).status, 400);
  assert.equal((await postGc(ctx({ dryRun: false, planId: 'nope' }), d)).status, 400);
});

test('D121 gc run (D124): the plan id goes through the owner boundary (fresh, runtime.gc.run) before any runtime; each deleted item is audited with the real actor', async () => {
  const PLAN = 'a'.repeat(32);
  const { d, seen } = deps();
  const group = (d.mgr.runtimes.list() as unknown as Array<{ ownership?: core.RuntimeOwnership }>)[0]!.ownership!;
  group.gc = async (req) => {
    seen.push({ op: 'gc-run', arg: req });
    return { planId: PLAN, runtime: 'container', systemId: OWN, guard: 'ok', cause: req.cause, items: [
      { ref: 'container:x', name: 'aura-io.x.app-2', kind: 'instance', reason: 'exited-unreferenced', classification: 'owned', cause: req.cause, result: 'deleted' },
      { ref: 'container:y', name: 'aura-io.x.app-3', kind: 'instance', reason: 'exited-unreferenced', classification: 'owned', cause: req.cause, result: 'kept', detail: 'running again' },
    ] };
  };
  const asked: unknown[] = [];
  const audits: Array<{ action: string; detail: Record<string, unknown> }> = [];
  const refusing = { ...d, ownerAction: async (_c: unknown, req: unknown) => { asked.push(req); return new Response('{}', { status: 202 }); }, audit: async () => {} } as unknown as OwnershipDeps;
  assert.equal((await postGc(ctx({ planId: PLAN }), refusing)).status, 202, 'needs approval: answered as the boundary says');
  assert.equal(seen.filter((s) => s.op === 'gc-run').length, 0, 'no runtime was reached before authorization');
  assert.deepEqual((asked[0] as { level: string; payload: unknown }).level, 'fresh');
  assert.deepEqual((asked[0] as { payload: unknown }).payload, { runtimeGc: { permission: 'runtime.gc.run', planId: PLAN, runtime: null } });
  const actor = { by: { kind: 'user', userId: 'default' }, detail: {} };
  const allowing = { ...d, ownerAction: async () => actor, audit: async (_a: unknown, action: string, opts: { detail: Record<string, unknown> }) => { audits.push({ action, detail: opts.detail }); } } as unknown as OwnershipDeps;
  const r = await postGc(ctx({ planId: PLAN }), allowing);
  assert.equal(r.status, 200);
  assert.deepEqual((seen.find((s) => s.op === 'gc-run')!.arg as { planId: string; cause: string }).planId, PLAN);
  assert.deepEqual(audits.map((a) => a.action), ['runtime.gc.deleted', 'runtime.gc.run']);
  assert.equal(audits[0]!.detail['classification'], 'owned');
  assert.equal(audits[0]!.detail['cause'], 'manual');
  assert.equal(audits[0]!.detail['permission'], 'runtime.gc.run');
});

test('D121 ownership routes: owner reads in the manifest', () => {
  for (const [path, method] of [['/api/admin/runtimes/ownership', 'GET'], ['/api/admin/runtimes/ownership/adopt', 'POST'], ['/api/admin/runtimes/ownership/gc', 'POST'], ['/api/admin/runtimes/ownership/migration', 'GET'], ['/api/admin/runtimes/ownership/migration', 'POST']] as const) {
    const row = (ROUTE_ACCESS_MANIFEST.routes as Record<string, { methods: Record<string, unknown> }>)[path];
    assert.ok(row?.methods[method], `${method} ${path}`);
  }
});

test('D121 O11 migration acceptance (D124): checked before asking, then the owner boundary (fresh, runtime.migration.accept, bound to report + decisions), then the runtime; acceptance and each decision audited', async () => {
  const J = 'd121-0123456789ab';
  const DIG = 'b'.repeat(32);
  const { d, seen } = deps();
  const group = (d.mgr.runtimes.list() as unknown as Array<{ ownership?: core.RuntimeOwnership }>)[0]!.ownership!;
  const report = { v: 1, journalId: J, planDigest: 'p'.repeat(32), inventoryId: 'i', systemId: OWN, release: 'r2', generatedAt: 't', ok: true,
    checks: [{ id: 'completion', ok: true, detail: '' }], ambiguous: [{ ref: 'container:zz', name: 'aura-old', kind: 'instance', reason: 'unlabelled', why: 'w', decisions: ['adopt', 'manual-removal'] }], reportDigest: DIG } as core.RuntimeMigrationReport;
  group.migrations = async () => [{ journalId: J, state: 'applied', planDigest: 'p'.repeat(32), steps: [], report, acceptance: null }];
  group.acceptMigration = async (req) => { seen.push({ op: 'accept', arg: req }); return { v: 1, journalId: J, planDigest: 'p'.repeat(32), reportDigest: req.reportDigest, acceptedAt: 't', actor: req.actor, permission: 'runtime.migration.accept', decisions: req.decisions }; };
  const got = await (await getMigrations(ctx(), d)).json() as { runtimes: Array<{ runtime: string; migrations: unknown[] }> };
  assert.deepEqual(got.runtimes.map((r) => [r.runtime, r.migrations.length]), [['container', 1]]);
  const asked: Array<{ level: string; payload: unknown }> = [];
  const audits: Array<{ action: string; detail: Record<string, unknown> }> = [];
  const actor = { by: { kind: 'user', userId: 'default' }, detail: {} };
  const allowing = { ...d, ownerAction: async (_c: unknown, req: { level: string; payload: unknown }) => { asked.push(req); return actor; }, audit: async (_a: unknown, action: string, opts: { detail: Record<string, unknown> }) => { audits.push({ action, detail: opts.detail }); } } as unknown as OwnershipDeps;
  // Another report than the reviewed one: refused before any approval is asked.
  assert.equal((await postMigrationAccept(ctx({ journalId: J, reportDigest: 'c'.repeat(32), decisions: {} }), allowing)).status, 409);
  assert.equal((await postMigrationAccept(ctx({ journalId: 'd121-ffffffffffff', reportDigest: DIG, decisions: {} }), allowing)).status, 404);
  assert.equal(asked.length, 0);
  const body = { journalId: J, reportDigest: DIG, decisions: { 'container:zz': 'adopt' } };
  const refusing = { ...allowing, ownerAction: async () => new Response('{}', { status: 202 }) } as unknown as OwnershipDeps;
  assert.equal((await postMigrationAccept(ctx(body), refusing)).status, 202);
  assert.equal(seen.filter((s) => s.op === 'accept').length, 0, 'no runtime write before authorization');
  const r = await postMigrationAccept(ctx(body), allowing);
  assert.equal(r.status, 200);
  assert.equal(asked[0]!.level, 'fresh');
  assert.deepEqual(asked[0]!.payload, { runtimeMigration: { permission: 'runtime.migration.accept', journalId: J, reportDigest: DIG, decisions: { 'container:zz': 'adopt' } } });
  assert.equal((seen.find((s) => s.op === 'accept')!.arg as { actor: string }).actor, 'user:default');
  assert.deepEqual(audits.map((a) => [a.action, a.detail['ref'] ?? null]), [['runtime.migration.accepted', null], ['runtime.migration.ambiguous-decision', 'container:zz']]);
  // The runtime's refusal code is answered, never a 500.
  group.acceptMigration = async () => { throw Object.assign(new Error('the report has failed checks'), { code: 'runtime-migration-not-ready' }); };
  assert.equal((await postMigrationAccept(ctx(body), allowing)).status, 409);
});
