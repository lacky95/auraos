/**
 * The Web Shell's window placement around a lifecycle restart (core app-manager/restart.ts, Phase 8 D7).
 *
 * The restart itself (snapshot of the activities, `app:restarting`, stop, start, re-open, `app:restarted`)
 * is the lifecycle's. A restart re-creates the activities with new ids (`<inst>#a<n>` counters restart with
 * the instance), so this file snapshots their workspace membership before the stop (same workspace, same
 * position in `members` (tiling order), same stack-layout rect, same fullscreen focus) and writes each new
 * viewId into the user's `os:workspaces` KV document where its old one was. It reaches the lifecycle as the
 * `desktop` composition's `RestartPlacementPort` (`webShellRestartPlacement`, wired by lib/bootHooks.ts).
 */
import { OsEventBus, readUserPref, writeUserPref, type RestartPlacementPort } from '@aura/core';
import { defaultKv } from '@aura/kv-store';
import { remapWorkspaceIds } from './workspaceRemap.js';

interface RestoredActivity {
  /** Old viewId (activityId, or instanceId for activityMode='none'). */
  from: string;
  /** New viewId. */
  to: string;
  instanceId: string;
  activityId?: string;
  path: string;
  title?: string;
  minimizable?: boolean;
  history?: Array<{ path: string; title?: string }>;
  breadcrumb?: 'os' | 'off';
}

interface WsShape {
  workspaces: Array<{
    id: string;
    members: string[];
    layoutState?: { rects?: Record<string, unknown>; focusedViewId?: string };
    [k: string]: unknown;
  }>;
  activeWorkspaceId: string;
}

type Placement = { wsId: string; index: number; rect?: unknown; focused: boolean };

async function readWorkspaces(userId: string): Promise<WsShape | null> {
  // The user's desktop (D46, C8): their own workspaces, else the shared ones from before the move.
  const entry = await readUserPref(defaultKv(), userId, 'workspaces');
  const state = entry?.value as WsShape | undefined;
  return state && Array.isArray(state.workspaces) ? state : null;
}

/** Where each of `viewIds` sits in `state`: workspace, slot index, stack rect, fullscreen focus. */
function placementsOf(state: WsShape | null, viewIds: string[]): Map<string, Placement> {
  const out = new Map<string, Placement>();
  if (!state) return out;
  for (const id of viewIds) {
    const w = state.workspaces.find((x) => (x.members ?? []).includes(id));
    if (!w) continue;
    out.set(id, {
      wsId: w.id,
      index: w.members.indexOf(id),
      rect: w.layoutState?.rects?.[id],
      focused: w.layoutState?.focusedViewId === id,
    });
  }
  return out;
}

/**
 * Put every restored window back where its old one was in `before` (the
 * snapshot taken before stopping): same workspace, same slot in `members`
 * (tiling order), same stack rect, same fullscreen focus.
 *
 * Works from the snapshot rather than mapping ids in place: a browser still
 * running an older desktop strips the old ids as soon as the instance dies
 * and claims the new ones for its active workspace. So all old and new ids
 * of this restart are cleared from the CURRENT state first, then placed.
 * Returns true when it wrote.
 */
async function placeWindows(
  userId: string,
  restored: RestoredActivity[],
  dropped: string[],
  before: Map<string, Placement>,
): Promise<boolean> {
  if (!restored.length && !dropped.length) return false; // no window of this restart (a windowless app)
  const state = await readWorkspaces(userId);
  if (!state) return false;
  const ours = new Set([...dropped, ...restored.flatMap((r) => [r.from, r.to])]);
  const next: WsShape = structuredClone(state);
  for (const w of next.workspaces) {
    w.members = (w.members ?? []).filter((m) => !ours.has(m));
    const ls = w.layoutState;
    if (ls?.rects) for (const k of Object.keys(ls.rects)) if (ours.has(k)) delete ls.rects[k];
    if (ls?.focusedViewId && ours.has(ls.focusedViewId)) delete ls.focusedViewId;
  }
  // Ascending old index, so each insert lands at its original slot.
  const todo = restored
    .map((r) => ({ r, p: before.get(r.from) }))
    .filter((x): x is { r: RestoredActivity; p: Placement } => !!x.p)
    .sort((a, b) => a.p.index - b.p.index);
  const placed = new Set<string>();
  for (const { r, p } of todo) {
    if (placed.has(r.to)) continue;  // several old activities → one new view
    const w = next.workspaces.find((x) => x.id === p.wsId);
    if (!w) continue;
    placed.add(r.to);
    w.members.splice(Math.min(p.index, w.members.length), 0, r.to);
    if (p.rect !== undefined) {
      w.layoutState = { ...w.layoutState, rects: { ...w.layoutState?.rects, [r.to]: p.rect } };
    }
    if (p.focused) w.layoutState = { ...w.layoutState, focusedViewId: r.to };
  }
  // Everything else that names an activity — layout data beyond rects/focus
  // (Free Window snap + minimized, …) and the shell's per-activity state —
  // follows generically (lib/workspaceRemap.ts).
  const idMap: Record<string, string> = {};
  for (const r of restored) idMap[r.from] = r.to;
  const remapped = remapWorkspaceIds(next as never, idMap, dropped).state as unknown as WsShape;
  for (let i = 0; i < next.workspaces.length; i++) {
    const w = next.workspaces[i]!;
    const rw = remapped.workspaces[i]!;
    if (rw.layoutState) w.layoutState = rw.layoutState as WsShape['workspaces'][number]['layoutState'];
    if ((rw as { activities?: unknown }).activities) (w as { activities?: unknown }).activities = (rw as { activities?: unknown }).activities;
  }
  if (JSON.stringify(next) === JSON.stringify(state)) return false;

  const stored = await writeUserPref(defaultKv(), userId, 'workspaces', next);
  // Same events the KV route emits for a browser-side PUT.
  OsEventBus.emit('kv:changed', { namespace: 'os', key: 'workspaces', value: stored.value, userId });
  OsEventBus.emit('workspaces:changed', {
    workspaces: next.workspaces.map((w) => ({
      id: String(w.id ?? ''),
      name: String((w as { name?: unknown }).name ?? ''),
      layoutId: String((w as { layoutId?: unknown }).layoutId ?? 'tiling'),
      memberCount: w.members.length,
    })),
    activeWorkspaceId: next.activeWorkspaceId,
  });
  return true;
}

/**
 * Phase 8 D7: this file's window placement as the lifecycle's desktop-only port (core `RestartPlacementPort`,
 * handed to `bootSystem()` as `restartPlacement` by lib/bootHooks.ts).
 */
export const webShellRestartPlacement: RestartPlacementPort = {
  snapshot: async (userId, viewIds) => placementsOf(await readWorkspaces(userId).catch(() => null), viewIds),
  place: (userId, restored, dropped, snapshot) => placeWindows(userId, restored, dropped, snapshot as Map<string, Placement>),
};
