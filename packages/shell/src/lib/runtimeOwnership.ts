/**
 * `/api/admin/runtimes/ownership/**` (D121 O9/O10 skeleton): runtime resource
 * ownership through ARI. Every registered runtime that declares the
 * `ownership` group answers for itself; the server only collects (D-12: the
 * kernel sees logical refs and the runtimes' classification, never labels).
 *
 *   GET  /api/admin/runtimes/ownership              each runtime's owned / foreign / ambiguous report,
 *                                                   collisions and guard state (`aura runtime ownership`)
 *   POST /api/admin/runtimes/ownership/adopt  {preview: {runtime?, refs?, legacy?}}  the read-only adopt
 *                                                   plan(s) (D-6). `legacy`: the D-4 claim inventory per
 *                                                   runtime (`inventories`: claim, unreferenced ambiguous,
 *                                                   foreign, GC dry run; evidence = this kernel's instances
 *                                                   plus the persisted records the runtime reads)
 *                                             {apply: planId}   refused (feature-unsupported) until the
 *                                                   adopt mechanics land with Phase 8 stream 8.O
 *   POST /api/admin/runtimes/ownership/gc     {dryRun: true}    the GC plan(s) (D-10), read-only
 *                                             {planId, runtime?} the owner's manual run of exactly that plan
 *                                                   (D124: permission `runtime.gc.run` through the one owner
 *                                                   boundary `ownerAction`, fresh authentication as its own
 *                                                   requirement; each deleted/failed item audited with the
 *                                                   real actor; a changed state refuses: preview again)
 *
 *   GET  /api/admin/runtimes/ownership/migration      the D-4 switch journals on this data volume with their
 *                                                   acceptance report and acceptance (`aura runtime migration`)
 *   POST /api/admin/runtimes/ownership/migration  {journalId, reportDigest, decisions}  the owner's explicit
 *                                                   acceptance of exactly that report (O11, OQ-11 (a); D124
 *                                                   `runtime.migration.accept` through `ownerAction`, fresh
 *                                                   authentication; one decision per ambiguous resource,
 *                                                   each audited with the real actor). Never inferred.
 *
 * Reads are the owner's (route manifest). Nothing here changes a resource;
 * the apply paths will take a fresh owner action bound to the plan id (D49),
 * revalidate, journal and audit (`runtime.adopt.*`, `runtime.gc.*`).
 */
import * as core from '@aura/core';
import type { ownerAction } from './approvals/admin.ts';
import { json } from './approvals/service.ts';
import { failureResponse } from './appResponse.ts';
import { liveRuntimesDeps, type RuntimesDeps } from './runtimes.ts';

type Ctx = Parameters<typeof ownerAction>[0];
export type OwnershipDeps = Pick<RuntimesDeps, 'mgr'> & Partial<Pick<RuntimesDeps, 'ownerAction' | 'audit'>>;

/** The modules that declare the group, optionally one by id. */
function owners(deps: OwnershipDeps, runtime?: unknown): Array<{ id: string; group: core.RuntimeOwnership }> {
  return deps.mgr.runtimes.list()
    .filter((m) => m.ownership && (runtime === undefined || m.descriptor.id === runtime))
    .map((m) => ({ id: m.descriptor.id, group: m.ownership as core.RuntimeOwnership }));
}

/** One runtime's answer, or why it could not give one (the engine failed: never a guess). */
async function each<T>(deps: OwnershipDeps, runtime: unknown, f: (g: core.RuntimeOwnership, id: string) => Promise<T>): Promise<Array<T | { runtime: string; error: string; message: string }>> {
  const out: Array<T | { runtime: string; error: string; message: string }> = [];
  for (const { id, group } of owners(deps, runtime)) {
    try { out.push(await f(group, id)); } catch (e) {
      console.warn(`[runtimes] ownership on ${id} failed: ${(e as Error).message}`);
      out.push({ runtime: id, error: 'runtime-unavailable', message: `runtime ${id} could not read its resources` });
    }
  }
  return out;
}

async function readBody(ctx: Ctx): Promise<Record<string, unknown> | Response> {
  try {
    const b = await ctx.request.json();
    return b && typeof b === 'object' && !Array.isArray(b) ? b as Record<string, unknown> : json({ error: 'invalid-request', message: 'body must be a JSON object' }, 400);
  } catch { return json({ error: 'invalid-request', message: 'body must be JSON' }, 400); }
}

const notYet = (what: string) => json({
  error: 'feature-unsupported', category: 'unsupported-feature',
  message: `${what} is not available in this release: the runtime mechanics land with the D121 conversion (Phase 8 stream 8.O)`,
  hint: 'use the preview / dry run to inspect; nothing was changed',
}, 501);

/** GET: every runtime's ownership report. */
export async function getOwnership(_ctx: Ctx, deps: OwnershipDeps = liveRuntimesDeps()): Promise<Response> {
  return json({ runtimes: await each(deps, undefined, (g) => g.report()) });
}

const stringList = (v: unknown): string[] | null => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? v as string[] : null);

/** POST adopt: `{preview: {runtime?, refs?, legacy?}}` read-only; `{apply}` refused before any approval is asked. */
export async function postAdopt(ctx: Ctx, deps: OwnershipDeps = liveRuntimesDeps()): Promise<Response> {
  const body = await readBody(ctx);
  if (body instanceof Response) return body;
  if (body['apply'] !== undefined) return notYet('aura runtime adopt --apply');
  const p = body['preview'];
  if (!p || typeof p !== 'object' || Array.isArray(p)) return json({ error: 'invalid-request', message: 'expected { preview: { refs?: string[], legacy?: boolean, runtime? } }' }, 400);
  const { runtime, refs, legacy } = p as Record<string, unknown>;
  const list = refs === undefined ? undefined : stringList(refs);
  if (list === null || (legacy !== undefined && typeof legacy !== 'boolean') || (!list?.length && legacy !== true)) {
    return json({ error: 'invalid-request', message: 'name resource refs (from aura runtime ownership) or legacy: true' }, 400);
  }
  // D-4 evidence: this kernel's own instance records (exact ids), never names.
  const instances = deps.mgr.getAllInstances();
  const instanceIds = instances.map((i) => i.instanceId);
  if (legacy === true && !list?.length) {
    // The D-4 inventory: one read per runtime (claim + unreferenced + GC dry run); GC keeps every live instance.
    const required = { instanceIds: instances.filter((i) => i.state !== 'destroyed').map((i) => i.instanceId) };
    const inventories = await each<core.LegacyInventory | core.AdoptPlan>(deps, runtime, (g) => (g.inventory
      ? g.inventory({ evidence: { instanceIds }, required, basis: 'kernel' })
      : g.adoptPreview({ legacy: true, evidence: { instanceIds } })));
    return json({
      plans: inventories.map((x) => ('claim' in x ? x.claim : x)),
      inventories: inventories.filter((x): x is core.LegacyInventory => 'claim' in x),
    });
  }
  return json({ plans: await each(deps, runtime, (g) => g.adoptPreview({ ...(list ? { refs: list } : {}), ...(legacy ? { legacy: true } : {}), evidence: { instanceIds } })) });
}

/** Each runtime's stored settings (OQ-1: retention lives in the runtime settings schema); unreadable: defaults. */
async function settingsReader(deps: OwnershipDeps): Promise<(runtimeId: string) => Readonly<Record<string, unknown>> | null> {
  try {
    const record = await deps.mgr.runtimeSettings.get();
    return (id) => { try { return deps.mgr.runtimes.settingsOf(id, record); } catch { return null; } };
  } catch { return () => null; }
}

/**
 * POST gc: `{dryRun: true}` the plan per runtime (read-only); `{planId, runtime?}` the owner's run of
 * exactly that plan. Required = this kernel's desired instances (D-10: the kernel defines what is required).
 */
export async function postGc(ctx: Ctx, deps: OwnershipDeps = liveRuntimesDeps()): Promise<Response> {
  const body = await readBody(ctx);
  if (body instanceof Response) return body;
  const instanceIds = deps.mgr.getAllInstances().filter((i) => i.state !== 'destroyed').map((i) => i.instanceId);
  const runtime = body['runtime'];
  if (runtime !== undefined && typeof runtime !== 'string') return json({ error: 'invalid-request', message: 'runtime must be a runtime id' }, 400);
  const settingsOf = await settingsReader(deps);
  if (body['dryRun'] === true) {
    return json({ plans: await each(deps, runtime, (g, id) => g.gcPlan({ instanceIds, cause: 'manual', retention: core.retentionOf(settingsOf(id)) })) });
  }
  const planId = body['planId'];
  if (typeof planId !== 'string' || !/^[0-9a-f]{32}$/.test(planId)) {
    return json({ error: 'invalid-request', message: 'expected { dryRun: true } or { planId: <the plan id of aura runtime gc --dry-run>, runtime? }' }, 400);
  }
  if (!deps.ownerAction || !deps.audit) return notYet('aura runtime gc (apply)');
  const targets = owners(deps, runtime).filter((o) => typeof o.group.gc === 'function');
  if (!targets.length) return notYet('aura runtime gc on this runtime');
  if (targets.length > 1) return json({ error: 'invalid-request', message: 'a plan id belongs to one runtime: name it (--runtime)' }, 400);
  // D124: one authorization boundary, a stable permission id, fresh authentication as a separate requirement.
  const actor = await deps.ownerAction(ctx, {
    action: 'admin.change', level: 'fresh',
    payload: { runtimeGc: { permission: core.RUNTIME_OWNERSHIP_PERMISSIONS.gc, planId, runtime: runtime ?? null } },
    title: `Runtime GC: delete the resources of plan ${planId.slice(0, 12)}`,
    details: ['Only this installation\'s own resources that nothing requires: exited workloads, orphaned sidecars, unused instance networks, failed build temps.',
      'Never volumes, images, foreign or ambiguous resources. A changed state refuses the run.'],
  });
  if (actor instanceof Response) return actor;
  const audit = deps.audit;
  const results = await core.runRuntimeGc({
    modules: () => targets.map((t) => ({ descriptor: { id: t.id }, ownership: t.group })),
    settingsOf,
    audit: (action, outcome, detail) => audit(actor, action, { target: `runtime:${String(detail['runtime'])}`, outcome, detail: { ...detail, permission: core.RUNTIME_OWNERSHIP_PERMISSIONS.gc } }),
  }, { instanceIds, cause: 'manual', planId });
  return json({ results }, results.some((r) => r.refused) ? 409 : 200);
}

/** GET migration: each runtime's switch journals (with report and acceptance), read-only. */
export async function getMigrations(_ctx: Ctx, deps: OwnershipDeps = liveRuntimesDeps()): Promise<Response> {
  return json({ runtimes: await each(deps, undefined, async (g, id) => ({ runtime: id, migrations: g.migrations ? await g.migrations() : [] })) });
}

const MIGRATION_ERRORS: Record<string, number> = {
  'runtime-migration-unknown': 404, 'runtime-migration-not-ready': 409, 'runtime-migration-report-changed': 409,
  'runtime-migration-decisions': 400, 'runtime-migration-accepted': 409, 'runtime-migration-guard': 409,
};

/** The names a dialog line holds before it says "and N more" (the dialog clips a line at 400 characters, unmarked). */
const NOT_BACK_CHARS = 240;

/** App ids, container names and user ids are plain ASCII; anything else in the report is not shown to the owner as a name. */
const plainName = (v: unknown): string => (typeof v === 'string' && /^[A-Za-z0-9._-]{1,160}$/.test(v) ? v : '(unreadable name)');

/**
 * The accept dialog's line on what is not back after the switch, or none. Only from the verified report (never the
 * requester's text); a report from before these fields has none.
 */
export function notBackLines(report: core.RuntimeMigrationReport): string[] {
  const list = (v: unknown): Array<Record<string, unknown>> => (Array.isArray(v) ? v.map((x) => (x && typeof x === 'object' ? x as Record<string, unknown> : {})) : []);
  const missing = (x: Record<string, unknown>) => {
    const owners = Array.isArray(x['owners']) ? x['owners'].map(plainName) : [];
    return `${plainName(x['app'])}${owners.length ? ` for ${owners.join(' and ')}` : ''}`;
  };
  const unknown = report.prootUnknown ? ['Whether apps ran in PRoot before the switch is not known. Look for missing apps before you accept.'] : [];
  const names = [
    ...list(report.notRunning).map(missing),
    ...list(report.undetermined).map((x) => `${missing(x)} (not certain)`),
    ...list(report.notRecreated).map((x) => plainName(x['name'])),
  ].map((n) => (n.length > NOT_BACK_CHARS ? `${n.slice(0, NOT_BACK_CHARS)}...` : n));
  if (!names.length) return unknown;
  let shown = 1;
  while (shown < names.length && names.slice(0, shown + 1).join(', ').length <= NOT_BACK_CHARS) shown++;
  const more = names.length - shown;
  return [`Not back after the switch: ${names.slice(0, shown).join(', ')}${more ? ` and ${more} more (aura runtime migration lists all)` : ''}. Their data is kept.`, ...unknown];
}

/**
 * POST migration: `{journalId, reportDigest, decisions: {<ref>: 'adopt'|'manual-removal'}, runtime?}` — the owner
 * accepts exactly the report they reviewed. Checks first (nothing asked for a report that cannot be accepted),
 * then the D124 owner boundary binds the approval to journal, report and decisions; the runtime re-checks and
 * records; the acceptance and every decision are audited with the real actor.
 */
export async function postMigrationAccept(ctx: Ctx, deps: OwnershipDeps = liveRuntimesDeps()): Promise<Response> {
  const body = await readBody(ctx);
  if (body instanceof Response) return body;
  const { journalId, reportDigest, decisions, runtime = 'container' } = body as Record<string, unknown>;
  const decided = decisions ?? {};
  if (typeof journalId !== 'string' || typeof reportDigest !== 'string' || !/^[0-9a-f]{32}$/.test(reportDigest) || typeof runtime !== 'string'
    || !decided || typeof decided !== 'object' || Array.isArray(decided) || !Object.values(decided).every((v) => typeof v === 'string')) {
    return json({ error: 'invalid-request', message: 'expected { journalId, reportDigest: <the report digest of aura runtime migration>, decisions: { <ref>: "adopt" | "manual-removal" } }' }, 400);
  }
  if (!deps.ownerAction || !deps.audit) return notYet('aura runtime migration accept');
  const target = owners(deps, runtime).find((o) => typeof o.group.acceptMigration === 'function' && typeof o.group.migrations === 'function');
  if (!target) return notYet(`migration acceptance on runtime ${runtime}`);
  const st = (await target.group.migrations!()).find((m) => m.journalId === journalId);
  if (!st) return json({ error: 'runtime-migration-unknown', message: `no switch journal ${journalId} on this installation` }, 404);
  if (st.report?.reportDigest !== reportDigest) return json({ error: 'runtime-migration-report-changed', message: 'the acceptance report is not the one you reviewed: run aura runtime migration again' }, 409);
  // The dialog quotes the report, so it must be the bytes its digest names before the owner is asked (the runtime checks again).
  const { reportDigest: _digest, ...reportBody } = st.report;
  if (core.runtimeOwnershipDigest(reportBody) !== reportDigest) return json({ error: 'runtime-migration-report-changed', message: 'the acceptance report does not match its digest: run the switch job\'s report again and review it' }, 409);
  // Not asked for what the runtime would refuse anyway. An accepted migration stays as it was: the same report again
  // returns its record, whatever the journal says since (finalized).
  if (st.acceptance && st.acceptance.reportDigest !== reportDigest) return json({ error: 'runtime-migration-accepted', message: `migration ${journalId} is already accepted with another report` }, 409);
  const failed = st.report.checks.filter((c) => !c.ok).map((c) => c.id);
  if (!st.acceptance && (st.state !== 'applied' || !st.report.ok || failed.length)) {
    return json({ error: 'runtime-migration-not-ready', message: st.state !== 'applied' ? `migration ${journalId} is ${st.state}, not applied` : `the report has failed checks: ${failed.join(', ') || 'ok=false'}. Fix them and run the switch job's report again, or roll back` }, 409);
  }
  const actor = await deps.ownerAction(ctx, {
    action: 'admin.change', level: 'fresh',
    payload: { runtimeMigration: { permission: core.RUNTIME_OWNERSHIP_PERMISSIONS.migrationAccept, journalId, reportDigest, decisions: decided } },
    title: `Accept the runtime migration ${journalId}`,
    details: [
      `Report ${reportDigest.slice(0, 12)}: ${st.report.checks.map((c) => `${c.id} ${c.ok ? 'ok' : 'FAILED'}`).join(', ')}.`,
      ...notBackLines(st.report),
      'Until you accept, the upgrade can still be rolled back, but that loses every change made since the switch.',
      'After acceptance there is no rollback to the legacy installation: fixes roll forward, a D70 restore is the last resort.',
      `Ambiguous resources: ${Object.entries(decided as Record<string, string>).map(([r, d]) => `${r} → ${d}`).join(', ') || 'none'}.`,
    ],
  });
  if (actor instanceof Response) return actor;
  let rec: core.RuntimeMigrationAcceptance & { again?: boolean };
  try {
    rec = await target.group.acceptMigration!({ journalId, reportDigest, decisions: decided as Record<string, core.AmbiguousDecision>, actor: actor.by.kind === 'user' ? `user:${actor.by.userId}` : 'operator' });
  } catch (e) {
    const code = (e as { code?: string }).code ?? '';
    if (code in MIGRATION_ERRORS) return failureResponse(ctx, e, { status: MIGRATION_ERRORS[code], error: code });
    throw e;
  }
  if (!rec.again) {
    const detail = { runtime: target.id, journalId, planDigest: rec.planDigest, reportDigest, permission: rec.permission };
    await deps.audit(actor, core.RUNTIME_MIGRATION_AUDIT.accepted, { target: `runtime:${target.id}`, outcome: 'ok', detail });
    for (const [ref, decision] of Object.entries(rec.decisions)) {
      await deps.audit(actor, core.RUNTIME_MIGRATION_AUDIT.decision, { target: `runtime:${target.id}`, outcome: 'ok', detail: { ...detail, ref, decision } });
    }
  }
  return json({ acceptance: rec });
}
