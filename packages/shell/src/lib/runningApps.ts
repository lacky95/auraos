/**
 * Which apps have a running instance, for the dot on app icons (dock tiles,
 * launcher tiles). Same rule as the process manager's button dot: any
 * instance that is not a warm-pool spare. Reads the shared `/api/apps`
 * snapshot and refreshes on `app:*` / `activity:*` events.
 */
import { getAppsSnapshot } from './appsSnapshot.ts';
import { osEvents } from './osEvents.ts';

type Listener = (running: ReadonlySet<string>) => void;

export interface RunningInstance { instanceId: string; state: string }

const listeners = new Set<Listener>();
let running: ReadonlySet<string> = new Set();
let instancesByApp: ReadonlyMap<string, readonly RunningInstance[]> = new Map();
let timer = 0;
let started = false;

async function refresh(): Promise<void> {
  try {
    const apps = await getAppsSnapshot();
    const next = new Set<string>();
    const byApp = new Map<string, RunningInstance[]>();
    for (const a of apps) {
      const id = a.manifest?.id;
      if (!id) continue;
      const live = (a.instances ?? [])
        .map((i) => i as { instanceId?: string; state?: string; inPool?: boolean })
        .filter((i) => !i.inPool && typeof i.instanceId === 'string')
        .map((i) => ({ instanceId: i.instanceId!, state: i.state ?? '' }));
      if (live.length) { next.add(id); byApp.set(id, live); }
    }
    running = next;
    instancesByApp = byApp;
    for (const fn of listeners) fn(running);
  } catch { /* the next event retries */ }
}

function schedule(): void {
  clearTimeout(timer);
  timer = window.setTimeout(() => { void refresh(); }, 120);
}

/** Calls `fn` now (if known) and on every change. Returns an unsubscribe. */
export function watchRunningApps(fn: Listener): () => void {
  listeners.add(fn);
  if (!started) {
    started = true;
    osEvents?.subscribe(['app:*', 'activity:*'], schedule);
    void refresh();
  } else {
    fn(running);
  }
  return () => { listeners.delete(fn); };
}

/** The app's running instances (not warm-pool spares), as of the last refresh. */
export function runningInstances(appId: string): readonly RunningInstance[] {
  return instancesByApp.get(appId) ?? [];
}

/** Sets `data-running` on every `[data-app-id]` tile under `root`. */
export function markRunning(root: ParentNode, set: ReadonlySet<string> = running): void {
  for (const el of root.querySelectorAll<HTMLElement>('[data-app-id]')) {
    const on = set.has(el.dataset['appId'] ?? '');
    if ((el.dataset['running'] === 'true') !== on) el.dataset['running'] = String(on);
  }
}
