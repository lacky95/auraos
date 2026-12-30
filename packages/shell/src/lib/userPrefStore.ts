/**
 * A per-user preference held in the page (core USER_PREF_KEYS, D46) with
 * conditional writes, the workspaceClient pattern: each PUT to
 * `/api/kv/os/<key>` names the version its edit is based on
 * (`ifUpdatedAt`). When another tab or device wrote since, the server answers
 * 409 with the current value; the store adopts it, replays the edits not yet
 * stored and tries again. Operations are pure `(value) => value` functions,
 * so a replay is just running them again.
 *
 * Changes from other tabs arrive through `receive()` (the caller wires
 * lib/userPrefSync.ts `watchUserPref`). They carry no version, so the next
 * write after one is a 409 and rebases: nothing is overwritten unseen.
 */

export interface UserPrefStore<T> {
  get(): T;
  /** Applies `op` at once (listeners see it) and stores the result. */
  update(op: (s: T) => T): T;
  /** A value that changed elsewhere (`kv:changed`). */
  receive(value: unknown): void;
  subscribe(fn: (s: T) => void): () => void;
  /** Resolves once every queued write has finished (tests). */
  settled(): Promise<void>;
}

const MAX_REBASES = 3;

export function createUserPrefStore<T>(o: {
  key: string;
  /** The boot value (SSR) and the `updatedAt` it was read at; without it the first write is unconditional. */
  value: unknown;
  updatedAt?: number | null;
  normalize: (v: unknown) => T;
}): UserPrefStore<T> {
  const url = `/api/kv/os/${encodeURIComponent(o.key)}`;
  const listeners = new Set<(s: T) => void>();
  let state = o.normalize(o.value);
  let base: number | null = typeof o.updatedAt === 'number' ? o.updatedAt : null;
  const queue: Array<(s: T) => T> = [];   // edits applied locally, not yet stored
  let flushing: Promise<void> | null = null;

  const same = (a: T, b: T) => JSON.stringify(a) === JSON.stringify(b);
  function set(next: T): void {
    if (same(next, state)) return;
    state = next;
    for (const fn of listeners) fn(state);
  }
  const replay = (s: T) => queue.reduce((acc, op) => op(acc), s);

  async function flush(): Promise<void> {
    let rebases = 0;
    while (queue.length) {
      const sent = queue.length;
      const value = state;
      let res: Response;
      try {
        res = await fetch(url, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(base === null ? { value } : { value, ifUpdatedAt: base }),
          keepalive: true,
        });
      } catch (err) {
        // Best effort, as before: the page keeps its state, the next edit tries again.
        console.warn(`[userPref] PUT ${o.key} errored: ${(err as Error).message}`);
        queue.length = 0;
        return;
      }
      if (res.ok) {
        const stored = await res.json().catch(() => null) as { updatedAt?: unknown } | null;
        if (typeof stored?.updatedAt === 'number') base = stored.updatedAt;
        queue.splice(0, sent);
        rebases = 0;
        continue;
      }
      if (res.status === 409 && rebases < MAX_REBASES) {
        const body = await res.json().catch(() => null) as { current?: { value?: unknown; updatedAt?: unknown } } | null;
        if (body?.current && typeof body.current.updatedAt === 'number') {
          rebases++;
          base = body.current.updatedAt;
          set(replay(o.normalize(body.current.value)));
          continue;
        }
      }
      console.warn(`[userPref] PUT ${o.key} failed: ${res.status}`);
      queue.length = 0;
      return;
    }
  }

  function kick(): void {
    if (flushing) return;
    // An edit queued while the last loop was finishing starts the next one.
    flushing = flush().finally(() => { flushing = null; if (queue.length) kick(); });
  }

  return {
    get: () => state,
    update(op) {
      const next = op(state);
      if (next === state) return state;
      queue.push(op);
      set(next);
      kick();
      return state;
    },
    receive(value) {
      // While edits are unstored the event may be this tab's own write, which
      // already holds them (a replay would apply a toggle twice). A foreign
      // one is not lost: the pending PUT gets 409 and rebases on it.
      if (queue.length) return;
      set(o.normalize(value));
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    settled: async () => { while (flushing) await flushing; },
  };
}
