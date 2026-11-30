/**
 * D116 M2: the owner's `default` → UUIDv7 user-id migration (core `auth/userIdMigration.ts` decides and
 * runs it; this module only authorizes and transports):
 *
 *   GET  /api/admin/identity/user-id            the read-only dry-run report + armed run + journals (an owner view)
 *   POST /api/admin/identity/user-id/migrate    {digest}   arm the reviewed report, then the soft restart runs it
 *   POST /api/admin/identity/user-id/rollback   {journal}  arm the exact rollback, then the soft restart runs it
 *   GET  /api/admin/identity/user-id/finalize?journal=…    the finalization report (read-only)
 *   POST /api/admin/identity/user-id/finalize   {journal}  delete the parked old keys; ends the rollback window
 *
 * D124: every change is the owner's at `fresh` through the one owner boundary (`ownerAction`), with the
 * future permission ids `system.user-id.migrate|rollback|finalize` (core `USER_ID_PERMISSIONS`); the audit
 * names the real actor. The run signs everyone out (spec §11: sessions and approvals revoked, re-login).
 */
import * as core from '@aura/core';
import { auditOwner, ownerAction } from './approvals/admin.ts';
import { json } from './approvals/service.ts';
import { failureResponse } from './appResponse.ts';
import { stopAppsAndRestartKernel } from './kernelRestart.ts';

type Ctx = Parameters<typeof ownerAction>[0];
const JOURNAL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

async function body(ctx: Ctx): Promise<Record<string, unknown> | Response> {
  try {
    const b = await ctx.request.json();
    if (!b || typeof b !== 'object' || Array.isArray(b)) return json({ error: 'invalid-request', message: 'body must be a JSON object' }, 400);
    return b as Record<string, unknown>;
  } catch { return json({ error: 'invalid-request', message: 'body must be JSON' }, 400); }
}

/** A refusal of the migration (its own coded message) or, for anything else, the D105 failure answer. */
function refused(ctx: Ctx, err: unknown): Promise<Response> | Response {
  if (err instanceof core.UserIdMigrationError) return json({ error: err.code, message: err.message }, err.code === 'invalid' ? 400 : 409);
  return failureResponse(ctx, err);
}

/** The run happens in the soft restart; its outcome is the boot status (`status.json` `userIdMigration`). */
async function restartAndReport(): Promise<Response> {
  const r = await stopAppsAndRestartKernel();
  const outcome = core.readBootStatus(core.userIdMigrationDeps().dataDir)?.userIdMigration ?? null;
  if (!r.ok) {
    const { ok: _ok, status, ...rest } = r;
    return json({ ok: false, ...rest, outcome }, status);
  }
  return json({ ok: outcome?.ran !== 'failed', stopped: r.killed.length, outcome, note: 'every session was signed out: sign in again' }, outcome?.ran === 'failed' ? 500 : 200);
}

export async function getUserIdStatus(ctx: Ctx): Promise<Response> {
  const actor = await ownerAction(ctx, { action: 'admin.read', payload: { view: 'user-id-migration' }, level: 'session', title: 'Show the user-id migration report (dry run)' });
  if (actor instanceof Response) return actor;
  return json(await core.userIdMigrationStatus(core.userIdMigrationDeps()));
}

export async function postUserIdMigrate(ctx: Ctx): Promise<Response> {
  const b = await body(ctx);
  if (b instanceof Response) return b;
  const digest = b['digest'];
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
    return json({ error: 'invalid-request', message: 'expected { digest }: the digest of the dry-run report you reviewed (aura admin user-id report)' }, 400);
  }
  const deps = core.userIdMigrationDeps();
  const report = await core.liveUserIdReport(deps);
  if (report.digest !== digest) return json({ error: 'digest-mismatch', message: 'The report changed since you reviewed it: review the new one.', digest: report.digest }, 409);
  if (report.blockers.length) return json({ error: 'blocked', message: report.blockers.join('; ') }, 409);
  const actor = await ownerAction(ctx, {
    action: 'admin.change', payload: { userIdMigrate: { digest, permission: core.USER_ID_PERMISSIONS.migrate } }, level: 'fresh',
    title: 'Migrate your user id to a permanent UUIDv7',
    details: [
      `${report.families.reduce((n, f) => n + f.keys, 0)} key(s) and ${report.storage.filter((p) => p.exists).length} storage director${report.storage.filter((p) => p.exists).length === 1 ? 'y' : 'ies'} move to the new id; audit history keeps the old id (sealed alias).`,
      'Every app stops and starts again when next used; every session is signed out (sign in again).',
      'Journaled: it can be rolled back exactly until you finalize it (aura admin user-id finalize).',
    ],
  });
  if (actor instanceof Response) return actor;
  try {
    await core.armUserIdMigration(deps, digest, actor.by);
  } catch (err) {
    await auditOwner(actor, core.USER_ID_AUDIT_ACTIONS.armed, { target: 'user-id', outcome: 'failed' });
    return refused(ctx, err);
  }
  return restartAndReport();
}

export async function postUserIdRollback(ctx: Ctx): Promise<Response> {
  const b = await body(ctx);
  if (b instanceof Response) return b;
  const journal = b['journal'];
  if (typeof journal !== 'string' || !JOURNAL.test(journal)) return json({ error: 'invalid-request', message: 'expected { journal }: the journal the migration printed' }, 400);
  const actor = await ownerAction(ctx, {
    action: 'admin.change', payload: { userIdRollback: { journal, permission: core.USER_ID_PERMISSIONS.rollback } }, level: 'fresh',
    title: `Roll back the user-id migration ${journal}`,
    details: ['Every key and directory gets its state from before the migration back; every app stops; every session is signed out.'],
  });
  if (actor instanceof Response) return actor;
  try { core.armUserIdRollback({ dataDir: core.userIdMigrationDeps().dataDir }, journal, actor.by); }
  catch (err) { return refused(ctx, err); }
  return restartAndReport();
}

export async function getUserIdFinalize(ctx: Ctx, journal: string | null): Promise<Response> {
  if (!journal || !JOURNAL.test(journal)) return json({ error: 'invalid-request', message: 'expected ?journal=<journal>' }, 400);
  const actor = await ownerAction(ctx, { action: 'admin.read', payload: { view: 'user-id-finalize', journal }, level: 'session', title: 'Show the user-id finalization report' });
  if (actor instanceof Response) return actor;
  try { return json(await core.userIdFinalizeReport(core.userIdMigrationDeps(), journal)); }
  catch (err) { return refused(ctx, err); }
}

export async function postUserIdFinalize(ctx: Ctx): Promise<Response> {
  const b = await body(ctx);
  if (b instanceof Response) return b;
  const journal = b['journal'];
  if (typeof journal !== 'string' || !JOURNAL.test(journal)) return json({ error: 'invalid-request', message: 'expected { journal }' }, 400);
  const deps = core.userIdMigrationDeps();
  let report: core.UserIdFinalizeReport;
  try { report = await core.userIdFinalizeReport(deps, journal); }
  catch (err) { return refused(ctx, err); }
  const failed = report.checks.filter((c) => !c.ok);
  if (failed.length) return json({ error: 'not-validated', message: `not finalized: ${failed.map((c) => c.check).join('; ')}`, report }, 409);
  const actor = await ownerAction(ctx, {
    action: 'admin.change', payload: { userIdFinalize: { journal, permission: core.USER_ID_PERMISSIONS.finalize } }, level: 'fresh',
    title: `Finalize the user-id migration ${journal}`,
    details: [`${report.parkedKeys} old key(s) of ${report.from} are deleted; the migration can no longer be rolled back.`, 'The sealed alias stays: history keeps resolving.'],
  });
  if (actor instanceof Response) return actor;
  try { return json({ ok: true, ...(await core.finalizeUserIdMigration(deps, journal, actor.by)) }); }
  catch (err) { return refused(ctx, err); }
}
