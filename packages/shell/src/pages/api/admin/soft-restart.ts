import type { APIRoute } from 'astro';
import { stopAppsAndRestartKernel } from '../../../lib/kernelRestart.ts';
import { auditOwner, ownerAction } from '../../../lib/approvals/admin.ts';

/**
 * Soft-restart the AppManager singleton without bouncing the container.
 *
 * After a code change in `@aura/core`, the running shell still holds the OLD
 * AppManager instance on globalThis. Vite reloads the route modules but does
 * NOT re-initialise globalThis singletons. This endpoint:
 *
 *   1. Refuses if anything is mid-spawn (race-corruption hazard).
 *   2. force-kill's every tracked instance — the new singleton will not
 *      track them, and we don't want squatters from the previous generation.
 *   3. restarts the kernel (`restartKernel()` of core's bootstrap, Phase 6 K):
 *      the AppManager is disposed and the kernel part of `bootSystem()` runs
 *      again with the freshly imported core code, before this answers.
 *
 * Result: changes to @aura/core take effect without a container restart.
 *
 * Caveat: any in-flight HTTP requests proxying to a tracked instance will
 * see the upstream disappear mid-flight and the client will reconnect.
 *
 * The owner's (lib/approvals/admin.ts): it force-kills every app. The CLI in
 * the System Terminal asks for one click.
 */
export const POST: APIRoute = async (ctx) => {
  const actor = await ownerAction(ctx, {
    action: 'admin.change', level: 'session', payload: { op: 'os.soft-restart' },
    title: 'Restart the app manager', details: ['Every running app is stopped; apps start again when they are next used.'],
  });
  if (actor instanceof Response) return actor;
  await auditOwner(actor, 'os.soft-restart');
  const r = await stopAppsAndRestartKernel();
  if (!r.ok) {
    const { ok: _ok, status, ...body } = r;
    return json({ ok: false, ...body }, status);
  }
  return json({ ...r, note: r.note ?? 'the kernel restarted' }, 200);
};

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status, headers: { 'Content-Type': 'application/json' },
  });
}
