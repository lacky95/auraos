import * as core from '@aura/core';
import { holdForKernelRestart } from './desktopSession.js';

/**
 * The soft restart (`/api/admin/soft-restart`, and the D116 M2 user-id migration that runs inside it):
 * refuses while an instance is mid-spawn, force-kills every tracked instance (the new app manager will
 * not track them), then runs the kernel part of the boot again (`restartKernel()`), before it answers.
 * The caller has authorized it (ownerAction).
 */
export async function stopAppsAndRestartKernel(): Promise<
  | { ok: true; killed: string[]; errors: string[]; note?: string }
  | { ok: false; status: number; error: string; blocking?: Array<{ instanceId: string; state: string }>; killed?: string[]; errors?: string[] }
> {
  let mgr;
  try { mgr = core.getAppManager(); }
  catch { return { ok: true, killed: [], errors: [], note: 'no AppManager singleton to restart' }; }
  const tracked = mgr.getAllInstances();
  const blocking = tracked.filter((i) => i.state === 'creating' || i.state === 'starting' || i.state === 'resuming');
  if (blocking.length > 0) {
    return { ok: false, status: 409, error: 'instances mid-spawn — retry after they reach resumed/error', blocking: blocking.map((i) => ({ instanceId: i.instanceId, state: i.state })) };
  }
  const killed: string[] = [];
  const errors: string[] = [];
  // The desktop writer holds still across the restart (the user ids may change inside it, D116 M2).
  const resume = await holdForKernelRestart();
  try {
    for (const inst of tracked) {
      try { mgr.forceKill(inst.instanceId); killed.push(inst.instanceId); }
      catch (err) { errors.push(`${inst.instanceId}: ${(err as Error).message}`); }
    }
    try { await core.restartKernel(); }
    catch (err) {
      errors.push(`restart: ${(err as Error).message}`);
      return { ok: false, status: 500, error: 'the kernel did not restart', killed, errors };
    }
    return { ok: true, killed, errors };
  } finally { resume(); }
}
