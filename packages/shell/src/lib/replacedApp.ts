/**
 * A clone or scaffold that lands on an id some app already runs under: it
 * overwrites that app, or hides it (the copy lies in a higher-priority scope).
 * Either way the id names the copy from then on, so an instance of the old
 * code that kept running would count as the copy: its instances are stopped
 * first (`stopReplacedApp`). A stop that would end the session the command
 * runs in, or the System Terminal's sessions, is refused before the owner is
 * asked and before anything is written (`replaceRefusal`).
 */
import type { AppManager } from '@aura/core';
import { isUserEnvironment } from '@aura/core';
import { actingInstance, type CallerPrincipal } from './access/identify.ts';

export type ReplaceManager = Pick<AppManager, 'getInstancesByApp' | 'getScopeDefinitions' | 'markUninstalling' | 'stopAll' | 'forceKill'> & {
  registry: Pick<AppManager['registry'], 'getScopeId'>;
  portExpose: Pick<AppManager['portExpose'], 'forgetApp'>;
};

/**
 * Whether a copy of `appId` landing in `scope` takes over from the copy that counts now: it overwrites that
 * one or hides it (`overwrites`: a directory is there already). Not when a copy in a higher-priority scope
 * stays the one that runs: its instances and ports are not this one's.
 */
export function takesOver(mgr: ReplaceManager, appId: string, scope: string, overwrites: boolean): boolean {
  const visible = mgr.registry.getScopeId(appId);
  if (!visible) return overwrites; // not registered (a broken manifest): whatever still runs under the id is its
  const priority = (id: string): number => mgr.getScopeDefinitions().find((s) => s.id === id)?.priority ?? 0;
  return priority(visible) <= priority(scope);
}

/** Why the instances of `appId` may not be stopped for this caller, or null. Nothing running: nothing to refuse. */
export function replaceRefusal(
  mgr: ReplaceManager, caller: CallerPrincipal, appId: string,
): { error: string; category: string; message: string; hint: string } | null {
  if (mgr.getInstancesByApp(appId).length === 0) return null;
  const hint = 'Use another app id.';
  if (isUserEnvironment({ appId })) {
    return {
      error: 'replaces-system-terminal', category: 'conflict',
      message: `A copy under ${appId} would stop the System Terminal and end every session in it. Nothing was written.`, hint,
    };
  }
  if (actingInstance(caller)?.appId === appId) {
    return {
      error: 'replaces-caller', category: 'conflict',
      message: `This command runs inside ${appId}; a copy under that id would stop it and end this session. Nothing was written.`,
      hint: `${hint} Or run the command from the System Terminal.`,
    };
  }
  return null;
}

/**
 * Stop every instance of `appId`, right before the copy lands. Throws when one is still there: the copy must
 * not land then. Returns what the caller should be told, and whether anything ran (`stopped`): a request that
 * fails after this says so (`stoppedNote`).
 */
export async function stopReplacedApp(mgr: ReplaceManager, appId: string): Promise<{ notes: string[]; stopped: boolean }> {
  const notes: string[] = [];
  const stopped = mgr.getInstancesByApp(appId).length > 0;
  // Graceful first, so lifecycle hooks can flush state; then by force, as an uninstall does.
  try { await mgr.stopAll(appId); }
  catch (err) { notes.push(`stopping ${appId} failed: ${(err as Error).message}; its remaining instances were killed.`); }
  for (const i of mgr.getInstancesByApp(appId)) mgr.forceKill(i.instanceId);
  const left = mgr.getInstancesByApp(appId).map((i) => i.instanceId);
  if (left.length) throw new Error(`${left.join(', ')} could not be stopped`);
  return { notes, stopped };
}

/** The copy has landed: the saved port exposures of the app it replaced end. Never earlier: without a copy that app keeps them. */
export function endReplacedPorts(mgr: ReplaceManager, appId: string): string[] {
  const ports = mgr.portExpose.forgetApp(appId);
  return ports ? [`${ports} saved port exposure(s) of the previous ${appId} ended; expose them again if the copy needs them.`] : [];
}

/**
 * For the answer of a request that failed after the stop: the app is down, and how to get it back. `first`:
 * what has to be done before it can start (its files are in the trash, a partial copy lies in the way).
 */
export function stoppedNote(appId: string, stopped: boolean, first: string[] = []): string {
  if (!stopped && !first.length) return '';
  return `${stopped ? ` ${appId} was stopped.` : ''} To start it again: ${[...first, `aura start app ${appId}`].join(', then ')}.`;
}
