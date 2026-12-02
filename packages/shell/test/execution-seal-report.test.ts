/**
 * D117 R4 (owner: runAs sealing; D124): the read-only seal report of every installation
 * (`GET /api/admin/apps/execution-seal`, `aura admin apps execution-seal report`).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type * as core from '@aura/core';
import { executionSealReport, getExecutionSealReport, EXECUTION_SEAL_REPORT_PERMISSION, type ExecutionSealReportDeps } from '../src/lib/executionSealReport.ts';
import { ROUTE_ACCESS_MANIFEST } from '../src/lib/access/routeManifest.ts';
import { effectiveRule } from '../src/lib/access/resolve.ts';

const row = (appId: string, state: core.ExecutionMigrationRow['state'], outcome: core.ExecutionMigrationRow['outcome'], problem?: core.ExecutionMigrationRow['problem'], runAs: string | null = 'app'): core.ExecutionMigrationRow =>
  ({ installationId: `inst-${appId}`, appId, runAs, state, outcome, ...(problem ? { problem } : {}) });

const ROWS: core.ExecutionMigrationRow[] = [
  row('org.e.sealed', 'sealed', 'kept'),
  row('org.d.toseal', 'to-seal', 'sealed-now'),
  row('org.c.legacy', 'legacy', 'refused', 'legacy-unsealed', null),
  { ...row('com.aura.settings', 'legacy', 'refused', 'undeclared', null), declared: null },
  { ...row('com.aura.console', 'sealed', 'kept', undefined, 'root'), declared: 'app', transition: 'identity-transition-required' },
  row('org.b.tampered', 'refused', 'refused', 'tampered'),
  row('org.a.replayed', 'refused', 'refused', 'replayed'),
  row('org.f.ambiguous', 'ambiguous', 'refused', 'missing', 'root'),
];

test('the report: every installation\'s seal state, whether its start is refused, and the recovery', () => {
  const r = executionSealReport(ROWS);
  const by = (appId: string) => { const x = r.rows.find((y) => y.appId === appId); assert.ok(x, appId); return x; };
  assert.deepEqual(r.rows.map((x) => x.appId), [...ROWS.map((x) => x.appId)].sort(), 'sorted by app');
  assert.deepEqual([by('org.e.sealed').seal, by('org.e.sealed').startRefused, by('org.e.sealed').hint], ['sealed', false, undefined]);
  assert.deepEqual([by('org.d.toseal').seal, by('org.d.toseal').inventory, by('org.d.toseal').startRefused], ['unsealed', 'to-seal', true],
    'the dry run\'s "sealed-now" is not reported as sealed');
  assert.match(by('org.d.toseal').hint ?? '', /boot migration/);
  assert.deepEqual([by('org.c.legacy').seal, by('org.c.legacy').problem, by('org.c.legacy').hint], ['unsealed', 'legacy-unsealed', 'aura admin apps run-as org.c.legacy app|root']);
  // D117 R4 (owner 2026-12-02 §1): no system-pending any more; an undeclared built-in app is refused like any unsealed one.
  assert.deepEqual([by('com.aura.settings').seal, by('com.aura.settings').problem, by('com.aura.settings').startRefused, by('com.aura.settings').declared],
    ['unsealed', 'undeclared', true, null]);
  const t = by('com.aura.console');
  assert.deepEqual([t.seal, t.startRefused, t.declared, t.transition], ['sealed', false, 'app', 'identity-transition-required'], 'a differing declaration: the seal stays');
  assert.match(t.hint ?? '', /root stays sealed .*aura admin apps run-as com\.aura\.console/);
  assert.deepEqual([by('org.b.tampered').seal, by('org.b.tampered').startRefused], ['tampered', true]);
  assert.equal(by('org.a.replayed').seal, 'replayed');
  assert.deepEqual([by('org.f.ambiguous').seal, by('org.f.ambiguous').inventory], ['unsealed', 'ambiguous']);
  assert.deepEqual(r.summary, { sealed: 2, unsealed: 4, tampered: 1, replayed: 1, unreadable: 0, 'identity-transition-required': 1 });
});

const ctx = {} as Parameters<typeof getExecutionSealReport>[0];
const read = async (res: Response) => ({ status: res.status, body: await res.json() as Record<string, unknown> });

test('the route: an owner view (admin.read, session); a refused caller gets the refusal and nothing is read', async () => {
  const asked: unknown[] = [];
  let reads = 0;
  const deps = (actor: unknown, rows: core.ExecutionMigrationRow[] | null = ROWS): ExecutionSealReportDeps => ({
    ownerAction: async (_c, req) => { asked.push(req); return actor as never; },
    rows: async () => { reads += 1; return rows; },
  });
  const ok = await read(await getExecutionSealReport(ctx, deps({ kind: 'owner' })));
  assert.equal(ok.status, 200);
  assert.equal((ok.body['rows'] as unknown[]).length, ROWS.length);
  assert.deepEqual(asked[0], { action: 'admin.read', payload: { view: 'execution-seal-report' }, level: 'session', title: 'Show the installation seal report' });
  const refused = await getExecutionSealReport(ctx, deps(new Response('{"error":"forbidden"}', { status: 403 })));
  assert.equal(refused.status, 403);
  assert.equal(reads, 1, 'nothing read for a refused caller');
  const early = await read(await getExecutionSealReport(ctx, deps({ kind: 'owner' }, null)));
  assert.deepEqual([early.status, early.body['error']], [503, 'not-ready']);
  const broken = await read(await getExecutionSealReport(ctx, { ownerAction: async () => ({ kind: 'owner' }) as never, rows: async () => { throw new Error('secret detail'); } }));
  assert.deepEqual([broken.status, broken.body['error']], [500, 'report-failed']);
  assert.ok(!JSON.stringify(broken.body).includes('secret detail'), 'no raw error text (D105)');
});

test('route manifest: owner-managed GET with its D124 permission id; not reserved', () => {
  assert.ok(!('/api/admin/apps/execution-seal' in (ROUTE_ACCESS_MANIFEST.reserved ?? {})));
  const rule = effectiveRule(ROUTE_ACCESS_MANIFEST, { route: '/api/admin/apps/execution-seal', handlers: ['GET'] }, 'GET');
  assert.ok(rule);
  assert.ok(!rule.allow.includes('public' as never));
  assert.equal(rule.permission, EXECUTION_SEAL_REPORT_PERMISSION);
  assert.equal(EXECUTION_SEAL_REPORT_PERMISSION, 'app.execution-seal.report');
});
