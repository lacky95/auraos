/**
 * Which activity iframes may load, and when.
 *
 * An activity's iframe gets its slot at once, but without `src` (the URL waits
 * in `data-src`) until the warmer lets it load. The shell and every app frame
 * share one main thread (on iPad always), so frames load ONE AFTER ANOTHER:
 * the next one starts once the previous one fired `load` (`loaded()`, at most
 * `loadWaitMs`) and the browser is idle.
 *
 *   1. The shown workspace (`stage`), in the order given: the window the user
 *      looks at (maximized / focused) at once, then each other visible one.
 *      Always, whatever the policy; a cold window that becomes the first one
 *      (focused, maximized) jumps the queue and loads at once.
 *   2. Everything else (`start`), by policy:
 *      • 'warm-idle' (default) — after the shown workspace, the rest load in
 *        idle time: the active workspace's parked (minimized) activities, then
 *        recently used workspaces, then by distance to the active one.
 *      • 'on-demand' — nothing loads ahead; a window loads when it is shown.
 *      • 'eager'     — everything at once, no staging (the old behaviour;
 *        debug escape hatch).
 *
 * Policy: KV `os/lazyActivities` (Settings → General), overridden per browser
 * by localStorage `aura.lazyActivities` (`off` = eager).
 *
 * Staging itself is the system switch `staged-window-loading` (core
 * security/options.ts). Off (`staged: false`): the shown workspace loads all
 * at once and the background warms two frames every 150 ms, without waiting
 * for their `load` (the behaviour before staging).
 *
 * Pure bookkeeping: the DOM work (setting `src`) is the caller's `load`. A
 * frame's one-time handoff code is minted only then (lib/appFrame.ts), never
 * for a frame that waits.
 */

export type LazyPolicy = 'warm-idle' | 'on-demand' | 'eager';
export const LAZY_KV_KEY = 'lazyActivities';
export const LAZY_STORAGE_KEY = 'aura.lazyActivities';

export function parsePolicy(v: unknown): LazyPolicy | null {
  if (v === 'warm-idle' || v === 'on-demand' || v === 'eager') return v;
  if (v === 'off') return 'eager';
  return null;
}

export type LoadReason = 'stage' | 'warm' | 'eager';

export interface WarmerDeps {
  /** Give `viewId`'s iframe its src. False when there is nothing to load. */
  load(viewId: string, reason: LoadReason): boolean;
  /** Schedule `fn` when the browser is idle; `soon` for a window that is on screen. */
  idle(fn: () => void, soon?: boolean): void;
  /** Wait `ms` (the cap on one frame's load). */
  delay?(fn: () => void, ms: number): void;
  /** True while the page is hidden (background warming pauses). */
  isHidden?(): boolean;
  /** Resume after the page becomes visible again. */
  onVisible?(fn: () => void): void;
  /** Timeline hook (bootTimeline.mark). */
  mark?(name: string, detail?: unknown): void;
  /** Longest wait for a frame's `loaded()` before the next one starts. */
  loadWaitMs?: number;
  /** The `staged-window-loading` switch (default on). */
  staged?: boolean;
}

export interface IframeWarmer {
  policy(): LazyPolicy;
  setPolicy(p: LazyPolicy): void;
  /** May `viewId`'s iframe have a src now? */
  isWarm(viewId: string): boolean;
  /** Views that may load at once, unstaged (no window of their own, a reload).
   *  Returns the ones that were cold until now. */
  allow(viewIds: Iterable<string>): string[];
  /** The shown workspace's visible views, the one the user looks at first.
   *  The first one, if cold, may load at once (returned: the caller loads it);
   *  the others load one after another. Called on every render: a new order
   *  replaces the old one. */
  stage(viewIds: Iterable<string>): string[];
  /** `viewId`'s frame loaded its app: the next one may start. */
  loaded(viewId: string): void;
  /** Start warming `order` in the background (cold views only). */
  start(order: string[]): void;
  /** Forget a closed view. */
  forget(viewId: string): void;
  /** Views still waiting (staged and background). */
  pending(): string[];
}

export function createIframeWarmer(deps: WarmerDeps): IframeWarmer {
  const warm = new Set<string>();
  /** The shown workspace's views still to load, in order. */
  let front: string[] = [];
  /** Everything else, for 'warm-idle'. */
  let queue: string[] = [];
  let policy: LazyPolicy = 'warm-idle';
  let started = false;
  let warming = false;
  let batches = 0;
  /** The frame the pump waits for, and how to stop waiting. */
  let waitingFor: { id: string; go: () => void } | null = null;
  let scheduled = false;
  const loadWaitMs = deps.loadWaitMs ?? 2500;
  const staged = deps.staged !== false;
  /** Switch off: the unstaged background warming (two per batch, 150 ms apart). */
  const UNSTAGED_BATCH = 2;
  const UNSTAGED_GAP_MS = 150;
  const delay = deps.delay ?? ((fn, ms) => { setTimeout(fn, ms); });

  const cold = (ids: string[]) => ids.filter((id) => !warm.has(id));
  const backgroundOn = () => policy === 'warm-idle' && started;

  const schedule = (soon: boolean) => {
    if (scheduled || waitingFor) return;
    scheduled = true;
    deps.idle(pump, soon);
  };

  /** Hold the pump until `id` loaded (or `loadWaitMs` passed). */
  const waitFor = (id: string) => {
    let done = false;
    const go = () => {
      if (done) return;
      done = true;
      if (waitingFor?.id === id) waitingFor = null;
      schedule(front.length > 0);
    };
    waitingFor = { id, go };
    delay(go, loadWaitMs);
  };

  const finish = () => {
    if (!warming) return;
    warming = false;
    deps.mark?.('warm:end', { batches, warm: warm.size });
  };

  function pump(): void {
    scheduled = false;
    if (waitingFor) return;
    front = cold(front);
    let id: string | undefined;
    let reason: LoadReason;
    if (front.length) {
      id = front.shift()!;
      reason = 'stage';
    } else {
      if (!backgroundOn()) return;
      queue = cold(queue);
      if (queue.length === 0) { finish(); return; }
      if (deps.isHidden?.() && deps.onVisible) {
        // Hidden tab: don't spend the user's machine on a page nobody sees.
        deps.onVisible(() => schedule(false));
        return;
      }
      if (!staged) {
        const batch = queue.splice(0, UNSTAGED_BATCH);
        let n = 0;
        for (const b of batch) { warm.add(b); if (deps.load(b, 'warm')) n++; }
        batches++;
        deps.mark?.('warm:batch', { n: batches, ids: batch, loaded: n });
        delay(() => schedule(false), UNSTAGED_GAP_MS);
        return;
      }
      id = queue.shift()!;
      reason = 'warm';
    }
    warm.add(id);
    const loaded = deps.load(id, reason);
    if (reason === 'warm') {
      batches++;
      deps.mark?.('warm:batch', { n: batches, ids: [id], loaded });
    }
    if (loaded) waitFor(id);
    else schedule(front.length > 0);
  }

  const loadAllNow = (ids: string[]) => {
    for (const id of ids) { if (!warm.has(id)) { warm.add(id); deps.load(id, 'eager'); } }
  };

  return {
    policy: () => policy,
    setPolicy(p) {
      const prev = policy;
      policy = p;
      if (p === 'eager') {
        loadAllNow([...front, ...queue]);
        front = [];
        queue = [];
      } else if (p === 'warm-idle' && prev !== 'warm-idle' && started) {
        warming = true;
        schedule(false);
      }
    },
    isWarm: (id) => policy === 'eager' || warm.has(id),
    allow(ids) {
      const now: string[] = [];
      for (const id of ids) {
        if (!warm.has(id)) { warm.add(id); now.push(id); }
      }
      return now;
    },
    stage(ids) {
      const seen = new Set<string>();
      const order = [...ids].filter((id) => !seen.has(id) && (seen.add(id), true));
      if (policy === 'eager' || !staged) {
        const now = cold(order);
        for (const id of now) warm.add(id);
        return now;
      }
      const now: string[] = [];
      const first = order[0];
      if (first !== undefined && !warm.has(first)) { warm.add(first); now.push(first); }
      front = cold(order);
      if (now.length && !waitingFor) waitFor(now[0]!);
      else schedule(true);
      return now;
    },
    loaded(id) {
      if (waitingFor?.id === id) waitingFor.go();
    },
    start(order) {
      started = true;
      const seen = new Set<string>();
      queue = order.filter((id) => !warm.has(id) && !seen.has(id) && (seen.add(id), true));
      if (policy === 'eager') { this.setPolicy('eager'); return; }
      if (policy !== 'warm-idle') return;
      warming = true;
      deps.mark?.('warm:start', { queued: queue.length });
      schedule(false);
    },
    forget(id) {
      warm.delete(id);
      front = front.filter((q) => q !== id);
      queue = queue.filter((q) => q !== id);
      if (waitingFor?.id === id) waitingFor.go();
    },
    pending: () => [...cold(front), ...cold(queue).filter((id) => !front.includes(id))],
  };
}

export interface WarmOrderInput {
  workspaces: Array<{ id: string; members: string[] }>;
  activeWorkspaceId: string;
  /** Workspace ids, most recently active first (may contain stale ids). */
  recent?: string[];
  /** Activities of the active workspace hidden by its layout (minimized) —
   *  they belong to the current workspace, so they go first. */
  parked?: string[];
}

/**
 * The order the other workspaces' activities warm in: the active workspace's
 * parked activities, then recently used workspaces (most recent first), then
 * the rest by distance to the active one (right neighbour before left), each
 * workspace in its member order.
 */
export function warmOrder(input: WarmOrderInput): string[] {
  const { workspaces, activeWorkspaceId } = input;
  const activeIdx = Math.max(0, workspaces.findIndex((w) => w.id === activeWorkspaceId));
  const others = workspaces.filter((w) => w.id !== activeWorkspaceId);
  const recentRank = new Map<string, number>();
  (input.recent ?? []).forEach((id, i) => { if (!recentRank.has(id)) recentRank.set(id, i); });
  const distance = (w: { id: string }) => {
    const i = workspaces.findIndex((x) => x.id === w.id);
    const d = i - activeIdx;
    // right neighbour (d=+1) before left (d=-1): +1 → 1, -1 → 1.5, +2 → 2 …
    return d > 0 ? d : -d + 0.5;
  };
  const ordered = [...others].sort((a, b) => {
    const ra = recentRank.get(a.id), rb = recentRank.get(b.id);
    if (ra !== undefined || rb !== undefined) {
      if (ra === undefined) return 1;
      if (rb === undefined) return -1;
      return ra - rb;
    }
    return distance(a) - distance(b);
  });
  const out: string[] = [...(input.parked ?? [])];
  for (const w of ordered) out.push(...w.members);
  return out;
}

const RECENT_KEY = 'aura.recentWorkspaces';

/** Remember `wsId` as the most recently active workspace (localStorage). */
export function rememberRecentWorkspace(wsId: string, storage: Pick<Storage, 'getItem' | 'setItem'> | null = safeStorage()): void {
  if (!storage) return;
  try {
    const cur = JSON.parse(storage.getItem(RECENT_KEY) ?? '[]') as unknown;
    const list = Array.isArray(cur) ? cur.filter((x): x is string => typeof x === 'string' && x !== wsId) : [];
    storage.setItem(RECENT_KEY, JSON.stringify([wsId, ...list].slice(0, 12)));
  } catch { /* storage full / blocked */ }
}

export function recentWorkspaces(storage: Pick<Storage, 'getItem'> | null = safeStorage()): string[] {
  if (!storage) return [];
  try {
    const cur = JSON.parse(storage.getItem(RECENT_KEY) ?? '[]') as unknown;
    return Array.isArray(cur) ? cur.filter((x): x is string => typeof x === 'string') : [];
  } catch { return []; }
}

function safeStorage(): Storage | null {
  try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch { return null; }
}
