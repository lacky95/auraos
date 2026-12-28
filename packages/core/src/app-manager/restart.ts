/**
 * Restart that keeps the user's activities (Phase 8 D7: the lifecycle's `InstanceRestart`, moved
 * verbatim from the shell's `lib/appRestart.ts`; the lifecycle owns `app:restarting|restarted|restartFailed`).
 *
 * A plain stop + start drops every activity of the old instance (the shell
 * closes their activities and strips them from the workspaces). This
 * snapshots what the user had, restarts, and re-creates it on the new
 * instance:
 *
 *   • every activity, in creation order, with its path / title / history /
 *     breadcrumb (and its stack parent, remapped);
 *   • its window placement: the Web Shell's `RestartPlacementPort` (the
 *     `desktop` composition only; BootOptions `restartPlacement`) snapshots it
 *     before the stop and puts each new window where its old one was, once
 *     right away and once more 3 s later (an older desktop tab's writes can
 *     still be in flight). Without it (`server`) nothing is placed.
 *
 * Activity ids change (`<inst>#a<n>` counters restart with the instance).
 * Browsers are told up front (`app:restarting`) so they keep the activities
 * as loading placeholders instead of tearing them down, and `app:restarted`
 * carries the mapping so they swap each window in place.
 */
import { OsEventBus } from '../ipc/OsEventBus.js';
import type { AppActivity } from '../types/activity.js';
import type { AppInstance } from '../types/instance.js';
import type { AppManifest } from '../types/manifest.js';
import type { RestartPlacementPort } from '../system/types.js';
import type { InstanceRestart, InstanceRestartResult, LaunchUser } from './lifecycle-types.js';
import type { StopReason } from './maintenance.js';

type RestoredActivity = InstanceRestartResult['restored'][number];
type RestartResult = InstanceRestartResult;

/** What the restart calls (the lifecycle, activities and catalog contracts), handed in by the composition root. */
export interface RestartPorts {
  getManifest(appId: string): AppManifest | undefined;
  getInstancesByApp(appId: string): AppInstance[];
  /** Re-read the app's manifest first: a restart after editing it runs on the edited one, never a stale registry copy. */
  reloadManifest(appId: string): void;
  stop(instanceId: string, opts: { reason?: StopReason }): Promise<void>;
  stopAll(appId: string, opts: { reason?: StopReason }): Promise<void>;
  start(appId: string, opts: LaunchUser): Promise<string>;
  getActivitiesByInstance(instanceId: string): AppActivity[];
  openActivity(instanceId: string, data?: Record<string, unknown>, opts?: { stackParent?: string }): Promise<AppActivity>;
  /** The local owner (an instance without an owner is theirs). */
  localOwnerId(): string;
  /** The Web Shell's window placement (`desktop` only); null: nothing is placed. */
  placement: RestartPlacementPort | null;
}

/** The lifecycle's restart orchestration (`InstanceRestart`). Concurrent calls for the same app share the running restart. */
export function createInstanceRestart(ports: RestartPorts): InstanceRestart {
  const inFlight = new Map<string, Promise<RestartResult>>();
  const localOwnerId = (): string => ports.localOwnerId();

  /**
   * Restart `instanceIds` of `appId` (all user-owned instances when omitted)
   * into ONE fresh instance and restore their activities on it. Concurrent calls
   * for the same app share the running restart.
   */
  function restartWithActivities(appId: string, instanceIds?: string[]): Promise<RestartResult> {
    const running = inFlight.get(appId);
    if (running) return running;
    const p = restartPerOwner(appId, instanceIds).finally(() => inFlight.delete(appId));
    inFlight.set(appId, p);
    return p;
  }

  const ownerOf = (i: unknown): string | undefined => (i as { owner?: string } | undefined)?.owner;

  /**
   * Instances of several users (a session host such as the System Terminal, or a member's own instances, I.2) are
   * never merged: each user's instances restart into that user's own fresh instance, with that user's activities and
   * workspaces. Merging them handed every window to the first instance's owner (the owner's Terminal came back as a
   * member's, the owner had none). Pool members (no user yet) are stopped and refill. One user: unchanged.
   */
  async function restartPerOwner(appId: string, only?: string[]): Promise<RestartResult> {
    const mgr = ports;
    // A restart after editing the manifest runs on the edited one, never a stale registry copy.
    mgr.reloadManifest(appId);
    const all = mgr.getInstancesByApp(appId);
    const chosen = all.filter((i) => only ? only.includes(i.instanceId) : !i.inPool);
    const owners = [...new Set(chosen.map((i) => ownerOf(i) ?? localOwnerId()))];
    if (owners.length <= 1) return doRestart(appId, only);
    if (!only) await Promise.all(all.filter((i) => i.inPool).map((i) => mgr.stop(i.instanceId, { reason: 'restart' })));
    const local = localOwnerId();
    owners.sort((a, b) => Number(b === local) - Number(a === local));
    const results: RestartResult[] = [];
    for (const user of owners) {
      results.push(await doRestart(appId, chosen.filter((i) => (ownerOf(i) ?? local) === user).map((i) => i.instanceId)));
    }
    return { ...results[0]!, others: results.slice(1) };
  }

  async function doRestart(appId: string, only?: string[]): Promise<RestartResult> {
    const mgr = ports;
    const manifest = mgr.getManifest(appId);
    if (!manifest) throw new Error(`App not found: ${appId}`);

    const instances = mgr.getInstancesByApp(appId)
      .filter((i) => only ? only.includes(i.instanceId) : !i.inPool);
    const oldInstanceIds = instances.map((i) => i.instanceId);
    const withActivities = manifest.activityMode === 'multi' && manifest.componentType !== 'service';

    // Snapshot BEFORE stop — stop() purges activities.
    const snapshot = withActivities
      ? oldInstanceIds
          .flatMap((id) => mgr.getActivitiesByInstance(id))
          .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())
          .map((a) => ({ ...a, history: a.history ? [...a.history] : undefined }))
      : [];

    const viewIds = withActivities ? snapshot.map((a) => a.activityId) : oldInstanceIds;
    // C8: the restarted windows are their owner's, on that user's workspaces (the first instance's owner).
    const userId = ownerOf(instances[0]) ?? localOwnerId();
    const placement = ports.placement;
    const before = placement ? await placement.snapshot(userId, viewIds) : null;

    OsEventBus.emit('app:restarting', {
      appId,
      instanceIds: oldInstanceIds,
      viewIds,
    });

    try {
      // reason 'restart': sidecars that opted in (keepAcrossRestart) keep running
      // and the new instance adopts them (core sidecarParking.ts).
      if (only) await Promise.all(oldInstanceIds.map((id) => mgr.stop(id, { reason: 'restart' })));
      else await mgr.stopAll(appId, { reason: 'restart' });
      const instanceId = await mgr.start(appId, { userId });

      const restored: RestoredActivity[] = [];
      const failed: RestartResult['failed'] = [];
      if (withActivities) {
        const idMap = new Map<string, string>();
        for (const old of snapshot) {
          try {
            const parent = old.stackParentId ? idMap.get(old.stackParentId) : undefined;
            const act = await mgr.openActivity(instanceId, undefined, parent ? { stackParent: parent } : undefined);
            // openActivity lands where the app's onActivityCreate says; put the
            // window back where the user was. `act` is the AppManager's own
            // record, so this is what every later read (and a page reload) sees.
            act.path = old.path;
            if (old.title !== undefined) act.title = old.title;
            if (old.history?.length) act.history = old.history;
            if (old.breadcrumb) act.breadcrumb = old.breadcrumb;
            if (old.metadata && !act.metadata) act.metadata = old.metadata;
            idMap.set(old.activityId, act.activityId);
            restored.push({
              from: old.activityId,
              to: act.activityId,
              instanceId,
              activityId: act.activityId,
              path: act.path,
              ...(act.title !== undefined ? { title: act.title } : {}),
              ...(act.minimizable ? { minimizable: true } : {}),
              ...(act.history?.length ? { history: act.history } : {}),
              ...(act.breadcrumb ? { breadcrumb: act.breadcrumb } : {}),
            });
          } catch (err) {
            failed.push({ from: old.activityId, error: String(err) });
          }
        }
      } else if (manifest.componentType !== 'service') {
        // activityMode='none': the window IS the instance.
        for (const from of oldInstanceIds) {
          restored.push({ from, to: instanceId, instanceId, path: '/' });
        }
      }

      const dropped = failed.map((f) => f.from);
      const workspacesUpdated = placement ? await placement.place(userId, restored, dropped, before) : false;
      // An older desktop tab's writes for this restart can still be in flight
      // (it claims each new window for its active workspace) — place once more
      // after they have landed. Later moves are the user's and stay.
      if (placement) setTimeout(() => { placement.place(userId, restored, dropped, before).catch(() => undefined); }, 3_000);

      const result: RestartResult = { appId, userId, oldInstanceIds, instanceId, restored, failed, workspacesUpdated };
      OsEventBus.emit('app:restarted', result);
      return result;
    } catch (err) {
      OsEventBus.emit('app:restartFailed', { appId, instanceIds: oldInstanceIds, error: String(err) });
      throw err;
    }
  }

  return { restart: restartWithActivities };
}
