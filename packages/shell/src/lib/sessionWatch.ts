/**
 * Session watch — the desktop notices that its sign-in is gone and goes to the
 * sign-in page instead of showing a desktop whose every call is refused.
 *
 * A login session can end while a desktop page is open: it expires, it is
 * revoked (sign out elsewhere, password reset), or the kernel restarts
 * without it. The page then keeps rendering while every `/api` call answers
 * 401. Signals that the session MAY be gone:
 *   - a 401 answer to one of the page's own same-origin `/api` requests
 *     (not `/api/auth/*`, whose 401s are about a typed password);
 *   - the event stream refusing its handshake, or the server ending it
 *     (a revoked sign-in ends the socket);
 *   - the event stream reconnecting (the server restarted), and the page
 *     becoming visible again (a session can expire while nobody looks).
 * A signal is only a suspicion: many 401s are about something else (an
 * app's credential, a terminal caller). Each one asks `GET /api/auth/session`
 * (at most one probe at a time, at most one per `QUIET_MS`), and only its
 * answer decides: 401 or `authenticated: false` → the page replaces itself
 * with `/login?next=<this page>`; anything else (signed in, 5xx, offline,
 * a server still starting) → nothing happens.
 *
 * Leaving is a plain navigation, so the page's own pagehide handlers clean up
 * as on any reload (native windows stay mapped; the host replays them to the
 * desktop after the sign-in). Generic for every client; nothing here knows
 * a host. The return path follows the server's sign-in gate (`desktopSignIn`);
 * `login.astro` validates `next` again.
 */

export type SessionState = 'signed-in' | 'signed-out' | 'unknown';

/** The route that says whether this browser still holds a login session. */
export const SESSION_PROBE_PATH = '/api/auth/session';
/** At most one probe per this long; a burst of 401s costs one request. */
export const QUIET_MS = 3000;

/** True for a 401 answer to one of the page's own `/api` requests (same origin, not a sign-in route). */
export function suggestsLostSession(url: string, status: number, origin: string): boolean {
  if (status !== 401) return false;
  let u: URL;
  try { u = new URL(url, origin); } catch { return false; }
  return u.origin === origin && u.pathname.startsWith('/api/') && !u.pathname.startsWith('/api/auth/');
}

/** What the probe's answer says. Only a clear "no session" is `signed-out`. */
export function sessionStateOf(status: number, body: unknown): SessionState {
  if (status === 401) return 'signed-out';
  if (status === 200 && body && typeof body === 'object') {
    const a = (body as { authenticated?: unknown }).authenticated;
    if (a === true) return 'signed-in';
    if (a === false) return 'signed-out';
  }
  return 'unknown';
}

/** `/login`, carrying this page (path, query and fragment) as `next` unless it is the bare desktop. */
export function loginPathFor(loc: { pathname: string; search: string; hash: string }): string {
  const here = `${loc.pathname}${loc.search}${loc.hash}`;
  return here === '/' ? '/login' : `/login?next=${encodeURIComponent(here)}`;
}

export interface SessionWatchDeps {
  probe(): Promise<SessionState>;
  /** Called once, when the probe says the session is gone. */
  leave(): void;
  now?(): number;
  quietMs?: number;
}

export interface SessionWatch {
  /** A signal that the session may be gone; resolves with what the probe said (`unknown` when skipped). */
  suspect(): Promise<SessionState>;
}

export function createSessionWatch(deps: SessionWatchDeps): SessionWatch {
  const now = deps.now ?? (() => Date.now());
  const quiet = deps.quietMs ?? QUIET_MS;
  let inflight: Promise<SessionState> | null = null;
  let last = -Infinity;
  let left = false;
  return {
    suspect() {
      if (left) return Promise.resolve('signed-out');
      if (inflight) return inflight;
      const t = now();
      if (t - last < quiet) return Promise.resolve('unknown');
      last = t;
      inflight = deps.probe().catch((): SessionState => 'unknown').then((state) => {
        inflight = null;
        if (state === 'signed-out' && !left) { left = true; deps.leave(); }
        return state;
      });
      return inflight;
    },
  };
}

/** The event stream's signals (lib/osEvents.ts). */
export interface SessionWatchEvents {
  onTrouble(fn: () => void): () => void;
  onReconnect(fn: () => void): () => void;
}

export interface SessionWatchHost {
  fetch: typeof fetch;
  location: { origin: string; pathname: string; search: string; hash: string; replace(url: string): void };
  document?: { visibilityState: string; addEventListener(type: 'visibilitychange', fn: () => void): void };
}

/**
 * Wrap the page's `fetch` and follow the event stream (the desktop page, main
 * frame only; once per page). Returns the watch for tests.
 */
export function installSessionWatch(host: SessionWatchHost, events?: SessionWatchEvents): SessionWatch {
  const fetchOwn = host.fetch.bind(host) as typeof fetch;
  const watch = createSessionWatch({
    probe: async () => {
      const res = await fetchOwn(SESSION_PROBE_PATH, { credentials: 'same-origin', cache: 'no-store' });
      return sessionStateOf(res.status, res.status === 200 ? await res.json().catch(() => null) : null);
    },
    leave: () => host.location.replace(loginPathFor(host.location)),
  });
  host.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const res = await fetchOwn(input, init);
    if (res.status === 401) {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
      if (suggestsLostSession(url, res.status, host.location.origin)) void watch.suspect();
    }
    return res;
  }) as typeof fetch;
  const suspect = () => { void watch.suspect(); };
  events?.onTrouble(suspect);
  events?.onReconnect(suspect);
  host.document?.addEventListener('visibilitychange', () => {
    if (host.document?.visibilityState === 'visible') suspect();
  });
  return watch;
}
