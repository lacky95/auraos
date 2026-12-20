import type { APIRoute } from 'astro';
import { getAppManager } from '@aura/core';
import { auditOwner, ownerAction } from '../../../lib/approvals/admin.ts';
import { releaseMountsRequest } from '../../../lib/approvals/maintenance.ts';
import { releaseMountsFailure } from '../../../lib/releaseMounts.ts';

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
  try {
    const r = await getAppManager().mounts.releaseAllMounts();
    await auditOwner(actor, 'os.release-mounts', { outcome: 'ok', detail: { released: r.released.length } });
    return new Response(JSON.stringify({ ok: true, released: r.released }, null, 2), { status: 200, headers: { 'Content-Type': 'application/json' } });
  } catch (err) {
    const survivors = (err as { survivors?: unknown } | null)?.survivors;
    await auditOwner(actor, 'os.release-mounts', { outcome: 'failed', detail: { survivors: Array.isArray(survivors) ? survivors.length : 0 } });
    // Survivors are a state the owner acts on (409); anything else is a failure of the step itself (500).
    // Never the error's raw text (D105, tools/error-lint.mjs raw-error): lib/releaseMounts.ts builds both answers.
    return releaseMountsFailure(ctx, err);
  }
};
