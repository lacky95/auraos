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
 *                                             {dryRun: false}   refused until 8.O
 *
 * Reads are the owner's (route manifest). Nothing here changes a resource;
 * the apply paths will take a fresh owner action bound to the plan id (D49),
 * revalidate, journal and audit (`runtime.adopt.*`, `runtime.gc.*`).
 */
import type * as core from '@aura/core';
import type { ownerAction } from './approvals/admin.ts';
import { json } from './approvals/service.ts';
import { liveRuntimesDeps, type RuntimesDeps } from './runtimes.ts';

type Ctx = Parameters<typeof ownerAction>[0];
export type OwnershipDeps = Pick<RuntimesDeps, 'mgr'>;

/** The modules that declare the group, optionally one by id. */
function owners(deps: OwnershipDeps, runtime?: unknown): Array<{ id: string; group: core.RuntimeOwnership }> {
  return deps.mgr.runtimes.list()
    .filter((m) => m.ownership && (runtime === undefined || m.descriptor.id === runtime))
    .map((m) => ({ id: m.descriptor.id, group: m.ownership as core.RuntimeOwnership }));
}

/** One runtime's answer, or why it could not give one (the engine failed: never a guess). */
async function each<T>(deps: OwnershipDeps, runtime: unknown, f: (g: core.RuntimeOwnership) => Promise<T>): Promise<Array<T | { runtime: string; error: string; message: string }>> {
  const out: Array<T | { runtime: string; error: string; message: string }> = [];
  for (const { id, group } of owners(deps, runtime)) {
    try { out.push(await f(group)); } catch (e) {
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
    const inventories = await each(deps, runtime, (g) => (g.inventory
      ? g.inventory({ evidence: { instanceIds }, required, basis: 'kernel' })
      : g.adoptPreview({ legacy: true, evidence: { instanceIds } })));
    return json({
      plans: inventories.map((x) => ('claim' in x ? x.claim : x)),
      inventories: inventories.filter((x): x is core.LegacyInventory => 'claim' in x),
    });
  }
  return json({ plans: await each(deps, runtime, (g) => g.adoptPreview({ ...(list ? { refs: list } : {}), ...(legacy ? { legacy: true } : {}), evidence: { instanceIds } })) });
}

/** POST gc: `{dryRun: true}` the plan; anything else refused until 8.O. */
export async function postGc(ctx: Ctx, deps: OwnershipDeps = liveRuntimesDeps()): Promise<Response> {
  const body = await readBody(ctx);
  if (body instanceof Response) return body;
  if (body['dryRun'] !== true) return notYet('aura runtime gc (apply)');
  // Required = this kernel's desired instances (D-10: the kernel defines what is required).
  const instanceIds = deps.mgr.getAllInstances().filter((i) => i.state !== 'destroyed').map((i) => i.instanceId);
  return json({ plans: await each(deps, body['runtime'], (g) => g.gcPlan({ instanceIds })) });
}
