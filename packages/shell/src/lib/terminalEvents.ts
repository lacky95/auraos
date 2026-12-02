/**
 * A Terminal instance's session events (an opaque relay, never interpreted:
 * the Terminal's session-events.ts), for an app holding
 * `terminal.sessions.list`. The manifest rule takes that grant in every mode
 * (`guard: 'rule'`), so this handler starts from a caller that holds it.
 *
 *   GET    /api/terminal/sessions/events?instance=<terminal instance>
 *          SSE: that instance's `/api/sessions/events?stream=1` (a
 *          `snapshot`, then one `event` per post and `ended` per session
 *          gone). The stream ends when the app loses the grant.
 *
 * Programs in a session post their events to the Terminal with their
 * session's hook token; no product, protocol or status is known here (D96).
 * Until the private Terminal ingress (Phase 5) this replaces the tokenless
 * `/api/proxy/<terminal>/api/sessions/events` read, which D28 identifies only
 * from a container: a PRoot app has no network identity.
 */
/** How often a running stream checks that its app still holds the grant. */
export const GRANT_RECHECK_MS = 30_000;

type Caller = { appId: string } | null | 'invalid';

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

function instanceParam(request: Request): string | null {
  return new URL(request.url).searchParams.get('instance') || null;
}

const notRunning = (instanceId: string) =>
  json({ error: 'instance-not-running', message: `${instanceId} is not a running Terminal instance` }, 404);

/** Each way a Terminal instance can fail to answer, as the routes under /api/terminal say it. */
async function reach(instanceId: string, open: () => Promise<Response | null>): Promise<Response> {
  try {
    const res = await open();
    if (res) return res;
    return notRunning(instanceId);
  } catch (err) {
    return json({ error: 'instance-unreachable', message: `${instanceId}: ${(err as Error).message}` }, 502);
  }
}

// ── session events ──────────────────────────────────────────────────────────

export interface SessionEventsDeps {
  /** The app the call is held to (lib/terminalCaller.ts `grantedAppCaller`). */
  caller(request: Request): Promise<Caller>;
  holdsListGrant(appId: string): Promise<boolean>;
  /** The instance's own SSE (`/api/sessions/events?stream=1`), ended by `signal`; null when not running. */
  open(instanceId: string, signal: AbortSignal): Promise<Response | null>;
  /** D69: whether the caller acts for the instance's user (terminalCaller `callerOwnsTerminal`); another's is not running. */
  owns?(request: Request, instanceId: string): Promise<boolean>;
  recheckMs?: number;
}

export function createSessionEventsRoute(deps: SessionEventsDeps): (request: Request) => Promise<Response> {
  return async (request) => {
    const caller = await deps.caller(request);
    if (caller === 'invalid') return json({ error: 'caller-invalid' }, 401);
    const instanceId = instanceParam(request);
    if (!instanceId) return json({ error: 'instance required' }, 400);
    if (deps.owns && !(await deps.owns(request, instanceId))) return notRunning(instanceId);

    const upstream = new AbortController();
    const stop = () => upstream.abort();
    request.signal.addEventListener('abort', stop, { once: true });
    const res = await reach(instanceId, () => deps.open(instanceId, upstream.signal));
    if (res.status !== 200 || !res.body || !(res.headers.get('content-type') ?? '').startsWith('text/event-stream')) {
      const text = await res.text().catch(() => '');
      request.signal.removeEventListener('abort', stop);
      upstream.abort();
      if (res.status === 200) return json({ error: 'instance-unreachable', message: `${instanceId}: no event stream` }, 502);
      return new Response(text, { status: res.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
    }

    let timer: ReturnType<typeof setInterval> | undefined;
    if (caller) {
      timer = setInterval(() => {
        void deps.holdsListGrant(caller.appId).then((held) => { if (!held) stop(); }, stop);
      }, deps.recheckMs ?? GRANT_RECHECK_MS);
    }
    const done = () => { clearInterval(timer); request.signal.removeEventListener('abort', stop); };
    upstream.signal.addEventListener('abort', done, { once: true });
    const reader = res.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(ctrl) {
        try {
          const chunk = await reader.read();
          if (chunk.done) { done(); ctrl.close(); } else ctrl.enqueue(chunk.value);
        } catch (err) {
          done();
          ctrl.error(err);
        }
      },
      // The client went away: so does the upstream.
      cancel: () => { stop(); },
    });
    return new Response(body, {
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' },
    });
  };
}
