/**
 * D117.8 (owner OD5, RQ13; D124): the owner's type-review setting of one installation.
 *
 *   POST /api/admin/apps/type-review {appId, typeReview: boolean}      (`aura admin app set-type-review <app> on|off`)
 *
 * The operation is `app.type-review.set` (D124: its stable future permission id, independent of the CLI;
 * no permission system in the alpha, so it is Owner-only). One execution path through the owner boundary
 * (route manifest `ownerManages` + `ownerAction`): the owner in the desktop or the host operator acts
 * directly; any app instance, the System Terminal and its agents included, only asks: the owner approves
 * exactly this change with the password (`fresh`, separate from who may ask). Compare-and-set on the
 * installation record, audited `app.type-review-changed` naming the real actor (the owner who approved, or
 * the operator) with the requester beside it. Applies at the app's next start (the kernel's
 * `installationEnv`, AppManager.spawnContext). Default off.
 */
import * as core from '@aura/core';
import { auditOwner, ownerAction, type OwnerActor } from './approvals/admin.ts';
import { json } from './approvals/service.ts';

type Ctx = Parameters<typeof ownerAction>[0];

/** D124: the stable id of this owner operation (a delegatable permission from the beta on). */
export const TYPE_REVIEW_PERMISSION = 'app.type-review.set';
export const TYPE_REVIEW_AUDIT_ACTION = 'app.type-review-changed';

export interface TypeReviewDeps {
  ownerAction(ctx: Ctx, req: Parameters<typeof ownerAction>[1]): Promise<OwnerActor | Response>;
  audit(actor: OwnerActor, action: string, opts: Parameters<typeof auditOwner>[2]): Promise<void>;
  mgr: Pick<ReturnType<typeof core.getAppManager>, 'registry' | 'getAllInstances' | 'ensureInstallation'>;
  hosts: Pick<core.AppHostStore, 'setTypeReview'>;
}

export function liveTypeReviewDeps(): TypeReviewDeps {
  return {
    ownerAction: (ctx, req) => ownerAction(ctx, req),
    audit: (actor, action, opts) => auditOwner(actor, action, opts),
    mgr: core.getAppManager(),
    hosts: core.getAppHostServices().registry,
  };
}

/** The stored value as a start reads it: absent or false is off; anything else (invalid included) is on. */
export const typeReviewOn = (inst: Pick<core.AppInstallation, 'typeReview'>): boolean =>
  inst.typeReview !== undefined && inst.typeReview !== false;

export async function postTypeReview(ctx: Ctx, deps: TypeReviewDeps = liveTypeReviewDeps()): Promise<Response> {
  let b: { appId?: unknown; typeReview?: unknown };
  try { b = await ctx.request.json(); } catch { return json({ error: 'invalid-request', message: 'body must be JSON' }, 400); }
  if (!b || typeof b !== 'object' || typeof b.appId !== 'string' || typeof b.typeReview !== 'boolean') {
    return json({ error: 'invalid-request', message: 'expected { appId, typeReview: true | false }' }, 400);
  }
  const { appId, typeReview } = b as { appId: string; typeReview: boolean };
  if (!deps.mgr.registry.getById(appId)) return json({ error: 'not-found', message: `unknown app: ${appId}` }, 404);
  let r;
  try { r = await deps.mgr.ensureInstallation(appId); }
  catch (err) {
    console.warn(`[type-review] ${appId}: installation record unreadable: ${(err as Error).message}`);
    return json({ error: 'not-ready', message: `${appId}: its installation record can't be read right now; try again` }, 503);
  }
  const inst = r.installation;
  if (!inst) return json({ error: 'no-installation', message: r.error }, 409);
  const before = typeReviewOn(inst);
  // Unchanged only when the record already holds the canonical value (an invalid one is rewritten).
  if (typeReview ? inst.typeReview === true : inst.typeReview === undefined || inst.typeReview === false) {
    return json({ ok: true, changed: false, appId, installationId: inst.installationId, typeReview });
  }
  const running = deps.mgr.getAllInstances().filter((i) => i.appId === appId).length;
  const actor = await deps.ownerAction(ctx, {
    action: 'admin.change', level: 'fresh',
    payload: { typeReview: { appId, installationId: inst.installationId, typeReview } },
    title: typeReview ? `Turn type review on for ${appId}` : `Turn type review off for ${appId}`,
    details: [
      typeReview ? 'Agents\' type_text asks a human to review the text first.' : 'Agents\' type_text types without the review dialog (the default).',
      `Installation ${inst.installationId}; ${running ? `applies at its next start: ${running} running instance(s) keep the current setting until restarted.` : 'applies at its next start.'}`,
    ],
  });
  if (actor instanceof Response) return actor;
  const w = await deps.hosts.setTypeReview(inst.installationId, typeReview);
  if (!w.ok) return json({ error: 'conflict', message: 'The installation record changed meanwhile. Try again.' }, 409);
  await deps.audit(actor, TYPE_REVIEW_AUDIT_ACTION, {
    target: `installation:${inst.installationId}`,
    detail: { appId, from: before ? 'on' : 'off', to: typeReview ? 'on' : 'off', permission: TYPE_REVIEW_PERMISSION },
  });
  return json({ ok: true, changed: true, appId, installationId: inst.installationId, typeReview, running });
}
