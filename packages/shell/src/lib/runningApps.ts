/**
 * Which apps have a running instance, for the dot on app icons (dock tiles,
 * launcher tiles). Same rule as the process manager's button dot: any
 * instance that is not a warm-pool spare. Reads the shared `/api/apps`
 * snapshot and refreshes on `app:*` / `activity:*` events.
 */
import { getAppsSnapshot } from './appsSnapshot.ts';
import { osEvents } from './osEvents.ts';

type Listener = (running: ReadonlySet<string>) => void;

const listeners = new Set<Listener>();
let running: ReadonlySet<string> = new Set();
let timer = 0;
let started = false;

async function refresh(): Promise<void> {
  try {
    const apps = await getAppsSnapshot();
    const next = new Set<string>();
    for (const a of apps) {
      const id = a.manifest?.id;
      const live = (a.instances ?? []).some((i) => !(i as { inPool?: boolean }).inPool);
      if (id && live) next.add(id);
    }
    running = next;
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

/** Sets `data-running` on every `[data-app-id]` tile under `root`. */
export function markRunning(root: ParentNode, set: ReadonlySet<string> = running): void {
  for (const el of root.querySelectorAll<HTMLElement>('[data-app-id]')) {
    const on = set.has(el.dataset['appId'] ?? '');
    if ((el.dataset['running'] === 'true') !== on) el.dataset['running'] = String(on);
  }
}
