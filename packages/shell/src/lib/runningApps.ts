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
/**
 * What an app's dot shows: `loading` while an instance starts or resumes,
 * `running` with an open activity (window), `background` when it runs (or
 * is paused) without one.
 */
export type RunState = 'loading' | 'running' | 'background';
const LOADING_STATES = new Set(['creating', 'created', 'starting', 'started', 'resuming']);

const listeners = new Set<Listener>();
let running: ReadonlySet<string> = new Set();
let instancesByApp: ReadonlyMap<string, readonly RunningInstance[]> = new Map();
let stateByApp: ReadonlyMap<string, RunState> = new Map();
let timer = 0;
let started = false;
/** Counts app:* / activity:* events, so a refresh can tell it raced one. */
let eventSeq = 0;
let loadingTimer = 0;
const LOADING_RECHECK_MS = 2000;

async function refresh(fresh = false): Promise<void> {
  const seqAtStart = eventSeq;
  try {
    // The snapshot cache hands out a request already in flight: one started
    // before the last state change (the final "resumed" of a launch) answers
    // with the older list. A refresh that raced an event goes again below.
    const apps = await getAppsSnapshot(fresh ? { fresh: true } : {});
    const next = new Set<string>();
    const byApp = new Map<string, RunningInstance[]>();
    const states = new Map<string, RunState>();
    for (const a of apps) {
      const id = a.manifest?.id;
      if (!id) continue;
      const live = (a.instances ?? [])
        .map((i) => i as { instanceId?: string; state?: string; inPool?: boolean })
        .filter((i) => !i.inPool && typeof i.instanceId === 'string')
        .map((i) => ({ instanceId: i.instanceId!, state: i.state ?? '' }));
      if (!live.length) continue;
      next.add(id);
      byApp.set(id, live);
      const liveIds = new Set(live.map((i) => i.instanceId));
      const hasActivity = (a.activities ?? []).some((x) => liveIds.has((x as { parentInstanceId?: string }).parentInstanceId ?? ''));
      states.set(id, live.some((i) => LOADING_STATES.has(i.state)) ? 'loading' : hasActivity ? 'running' : 'background');
    }
    running = next;
    instancesByApp = byApp;
    stateByApp = states;
    for (const fn of listeners) fn(running);
  } catch { /* the next event retries */ }
  if (eventSeq !== seqAtStart) { schedule(); return; }
  // While something still loads, look again now and then: a missed event
  // (e.g. while the event socket reconnects) must not leave a dot blinking.
  clearTimeout(loadingTimer);
  if ([...stateByApp.values()].includes('loading')) loadingTimer = window.setTimeout(() => { void refresh(true); }, LOADING_RECHECK_MS);
}

function schedule(): void {
  clearTimeout(timer);
  timer = window.setTimeout(() => { void refresh(); }, 120);
}
function onEvent(): void {
  eventSeq++;
  schedule();
}

/** Calls `fn` now (if known) and on every change. Returns an unsubscribe. */
export function watchRunningApps(fn: Listener): () => void {
  listeners.add(fn);
  if (!started) {
    started = true;
    osEvents?.subscribe(['app:*', 'activity:*'], onEvent);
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

/** The app's dot state, or null when it doesn't run. */
export function runState(appId: string): RunState | null {
  return stateByApp.get(appId) ?? null;
}

/** Sets `data-running` and `data-run-state` on every `[data-app-id]` tile under `root`. */
export function markRunning(root: ParentNode, set: ReadonlySet<string> = running): void {
  for (const el of root.querySelectorAll<HTMLElement>('[data-app-id]')) {
    const id = el.dataset['appId'] ?? '';
    const on = set.has(id);
    if ((el.dataset['running'] === 'true') !== on) el.dataset['running'] = String(on);
    const state = on ? stateByApp.get(id) ?? 'running' : null;
    if (state) { if (el.dataset['runState'] !== state) el.dataset['runState'] = state; }
    else if (el.dataset['runState']) delete el.dataset['runState'];
  }
}
