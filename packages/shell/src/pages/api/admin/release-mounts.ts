import type { APIRoute } from 'astro';
import { getAppManager } from '@aura/core';
import { auditOwner, ownerAction } from '../../../lib/approvals/admin.ts';
import { releaseMountsRequest } from '../../../lib/approvals/maintenance.ts';

/**
 * POST /api/admin/release-mounts: the owner's (lib/approvals/maintenance.ts), `aura admin release-mounts`.
 * Before this installation is removed (a wipe, an uninstall of AuraOS), while the shell is still up:
 * every cross-app bind lives in the host kernel and would outlive the shell, so removing the volume
 * would recurse into it. Detaches every bind under the mount roots (MountManager `releaseAllMounts`)
 * and verifies none remains; 409 `mount-release-incomplete` names the survivors (keep the volume then),
 * 500 any other failure. Afterwards this shell makes no mount until it restarts. Never part of a restart
 * or shutdown: re-adopted instances keep their binds. Scope: the binds under the mount roots only; the
 * host-side check for mounts under the volume before `docker volume rm` stays authoritative.
 * Approval: `fresh` (the owner's password): it strips every running app's mounts.
 */
export const POST: APIRoute = async (ctx) => {
  const actor = await ownerAction(ctx, releaseMountsRequest());
  if (actor instanceof Response) return actor;
  const json = (body: unknown, status: number) => new Response(JSON.stringify(body, null, 2), { status, headers: { 'Content-Type': 'application/json' } });
  try {
    const r = await getAppManager().mounts.releaseAllMounts();
    await auditOwner(actor, 'os.release-mounts', { outcome: 'ok', detail: { released: r.released.length } });
    return json({ ok: true, released: r.released }, 200);
  } catch (err) {
    const e = err as Error & { code?: string; survivors?: string[] };
    await auditOwner(actor, 'os.release-mounts', { outcome: 'failed', detail: { survivors: e.survivors?.length ?? 0 } });
    // Survivors are a state the owner acts on (409); anything else is a failure of the step itself (500).
    if (e.code === 'mount-release-incomplete') return json({ error: e.code, message: e.message, survivors: e.survivors ?? [] }, 409);
    return json({ error: 'mount-release-failed', message: e.message }, 500);
  }
};
