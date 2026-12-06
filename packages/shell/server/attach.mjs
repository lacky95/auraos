/**
 * The shell's own non-Astro servers, attached to whatever HTTP server serves
 * the Astro app:
 *   • dev  — astro.config.mjs Vite plugins call these from configureServer
 *            with Vite's `server.httpServer` (`astro dev`, HMR).
 *   • prod — server.mjs calls attachShellServers() on its own http.Server
 *            next to the built @astrojs/node handler (`astro build` + start).
 * One implementation for both, so dev and prod behave the same.
 *
 * Plain ESM (not TS): astro.config.mjs and server.mjs both load it with
 * Node's loader, before/without Vite.
 */
import { activityHeaders, createAppHostRouter } from './app-hosts.mjs';
import { loadAppHostServices } from './app-host-auth.mjs';
import { SESSION_HOST_APPS, TERMINAL_APP_ID, terminalEmbedAncestors, watchTerminalInstances } from './terminal-embed.mjs';
import { watchEmbedLabels } from './app-view.mjs';
import { buildAppHost } from '@aura/core/host-rules';
import { originOf, plainProxyPath } from './host-policy.mjs';
import {
  countSurfaceEvent, followIdentity, instanceOwnerOf, internalServiceHeaders, relayClaimOf, releaseRelayOf, reportSurface, requestIdentity, surfaceGate, surfaceIdentity,
} from './access-bridge.mjs';
import { AURA_AUTHORIZATION_HEADER, stripShellCredentials } from './shell-credentials.mjs';
import { attachResponseContext } from './upstream-body.mjs';
import { RELAY_CLAIM_HEADER } from '@aura/core/relay-claim';
import { attachExecBridge } from './exec-bridge.mjs';

// Plain-inline mirror of @aura/core/logger's filter spec. These servers are
// attached before (dev: astro.config.mjs) or beside (prod: server.mjs) the
// Astro app and must not depend on @aura/core's build being present at load
// time. The filter syntax stays the same (AURA_LOG=ws-proxy, AURA_LOG=*, -x).
const WS_NS = 'ws-proxy';
export function nsEnabled(ns, filter) {
  if (!filter) return false;
  let positive = false;
  for (const raw of filter.split(/[\s,]+/)) {
    if (!raw) continue;
    const neg = raw.startsWith('-');
    const pat = (neg ? raw.slice(1) : raw)
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    if (new RegExp('^' + pat + '$').test(ns)) {
      if (neg) return false;
      positive = true;
    }
  }
  return positive;
}
function dbg(tag, ...args) {
  if (!nsEnabled(WS_NS, process.env.AURA_LOG ?? '')) return;
  console.log(`[${WS_NS}]`, tag, ...args);
}
const SIO_NS = 'sio';
function sioDbg(tag, ...args) {
  if (!nsEnabled(SIO_NS, process.env.AURA_LOG ?? '')) return;
  console.log(`[${SIO_NS}]`, tag, ...args);
}

/**
 * Localhost fetch of /api/apps — the WS proxy's source of truth for which
 * instances are running on which ports. We hit our own HTTP server instead
 * of poking at AppManager via `server.ssrLoadModule('@aura/core')` because
 * the SSR-loaded copy of @aura/core gets a DIFFERENT module instance than
 * the request-handling middleware, with an unpopulated globalThis-pinned
 * singleton, and the proxy would see no instances and destroy every WS
 * upgrade. The HTTP path always reaches the single source of truth.
 *
 * `SHELL_PORT` env var lets the container's outer wrappers point us at
 * the right HTTP port if the shell ever binds non-3000.
 */
export async function fetchAppsList() {
  const shellPort = process.env.SHELL_PORT ?? process.env.AURA_SHELL_PORT ?? '3000';
  const url = `http://127.0.0.1:${shellPort}/api/apps`;
  const res = await fetch(url, {
    headers: internalServiceHeaders(url),
    signal: AbortSignal.timeout(2000),
  });
  if (!res.ok) throw new Error(`/api/apps → ${res.status}`);
  return res.json();
}

/**
 * The app list for WS-upgrade routing, shared for APPS_TTL_MS. Browsers open
 * WebSockets one handshake at a time per host, and a reloaded desktop opens
 * one per Terminal window (plus app sockets): fetching and parsing the whole
 * ~90 KB list for every handshake made each one wait behind the last. Callers
 * that find no live instance in a cached list ask again with `fresh`.
 */
const APPS_TTL_MS = 2000;
let appsCache = null;   // { at, promise }
export function appsListCached({ fresh = false } = {}) {
  const now = Date.now();
  if (!fresh && appsCache && now - appsCache.at < APPS_TTL_MS) return appsCache.promise;
  const promise = fetchAppsList();
  appsCache = { at: now, promise };
  promise.catch(() => { if (appsCache?.promise === promise) appsCache = null; });
  return promise;
}

/**
 * Browser-leg keepalive interval for proxied WebSockets.
 *
 * The proxy relays MESSAGE frames only — a ping the upstream app sends stops
 * here (our `ws` client answers it itself) and never reaches the browser. So
 * an idle terminal leaves the browser↔shell leg completely silent, and silent
 * connections get reaped by whatever sits in between (reverse proxy, tunnel,
 * NAT conntrack, sleeping OS network stack). We therefore run an independent
 * heartbeat on the leg we own, and terminate a client that misses two pings so
 * the upstream learns about the drop immediately instead of leaking a relay.
 */
const WS_PING_MS = 25_000;

/**
 * The surface an upgrade through /api/proxy is judged as: a Terminal PTY when
 * the Terminal's upstream would see `/ws` (H1: on the path the upstream gets,
 * never the raw one), else the plain ws-proxy.
 * @param {string | null} appId
 * @param {string} proxyPath  the path after `/api/proxy/<id>/`, already plainProxyPath
 */
export function wsProxySubject(appId, proxyPath) {
  return appId === TERMINAL_APP_ID && new URL(`/${proxyPath}`, 'http://upstream').pathname === '/ws'
    ? 'terminal-pty' : 'ws-proxy';
}

/** Proxy WebSocket upgrades for /api/proxy/[appId]/[path]. */
export function attachWsProxy(httpServer) {
  httpServer.on('upgrade', async (req, socket, head) => {
    const url = req.url ?? '';
    const t0 = Date.now();
    dbg('WS-PROXY', 'upgrade', url);
    // Match path + (optional) query separately so we can strip _aura_sub
    const m = url.match(/^\/api\/proxy\/([^/]+)\/([^?]*)(\?.*)?$/);
    if (!m) { dbg('WS-PROXY', 'no-match', url); return; }
    const [, instanceId, proxyPath, rawQuery] = m;
    if (!plainProxyPath(`${instanceId}/${proxyPath}`)) {
      dbg('WS-PROXY', 'unplain-path → 400', url);
      try { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); } catch { /* gone */ }
      return;
    }

    let activityId = null;
    let upstreamQuery = rawQuery ?? '';
    if (upstreamQuery) {
      const sp = new URLSearchParams(upstreamQuery.slice(1));
      if (sp.has('_aura_activity')) {
        activityId = sp.get('_aura_activity');
        sp.delete('_aura_activity');
        const s = sp.toString();
        upstreamQuery = s ? '?' + s : '';
      }
    }

    // Resolve the upstream port. The first segment can be either a real
    // instanceId (e.g. "com.aura.terminal-3") or an app id (the iframe
    // uses the app id for the bare /ws path). Prefer:
    //   1. exact instanceId match
    //   2. for an app id: a NON-pool, resumed instance — pool members
    //      are spawn-warmed but not user-attached; routing the WS at one
    //      can send bash output to a tab that doesn't own it, and after
    //      restarts a transient pool member is a common [0] match.
    //   3. fall back to any healthy instance of that app.
    // Resolve the upstream {host, port} via the AppManager. Container-
    // sandbox instances live on the shared docker network and have a
    // hostname like 'aura-com.aura.terminal-3'; PRoot instances are on
    // 127.0.0.1. getUpstreamUrl encapsulates this — proxy stays
    // agnostic about which runner backs the instance.
    // Resolve via a localhost HTTP call to OUR OWN /api/apps. The
    // previous approach was `server.ssrLoadModule('@aura/core')` to
    // grab the AppManager singleton — but Vite's SSR module graph and
    // Node's loader produce DIFFERENT @aura/core instances during dev,
    // and the SSR copy never gets `initAppManager()` called on it.
    // Its globalThis-pinned singleton is consequently empty, so every
    // WS proxy attempt sees `instances: []` and 503s with
    // "can't establish a connection" in the browser.
    //
    // Going through HTTP makes us reuse the SAME AppManager singleton
    // that the rest of the Astro server's API routes use (via the
    // middleware-init path), at the cost of ~1ms localhost round-trip.
    // That's well below the WS-handshake overhead so it's invisible.
    let host = null;
    let port = null;
    let chosenInstanceId = null;
    let chosenAppId = null;
    const identity = requestIdentity(req);
    const subject = () => wsProxySubject(chosenAppId, proxyPath);
    let reported = false;
    const reportWs = (status) => {
      if (reported) return;
      reported = true;
      reportSurface({ subject: subject(), method: 'UPGRADE', appId: chosenAppId, status, identity });
    };
    // I.2 (D82): a member's upgrade goes to its own instance only, and (D69) a
    // session host's (the System Terminal's) to the caller's own: the gate below
    // decides on the chosen instance; a bare app id picks the caller's.
    const caller = await Promise.resolve(identity?.verified ?? null).catch(() => null);
    const memberId = caller?.principal?.kind === 'user' && caller.principal.role !== 'owner' ? caller.principal.userId : null;
    const callerUser = typeof caller?.principal?.userId === 'string' && caller.principal.userId ? caller.principal.userId : null;
    const mine = (i, appId) => {
      const user = SESSION_HOST_APPS.has(appId) ? memberId ?? callerUser : memberId;
      return user === null || instanceOwnerOf(i.instanceId) === user;
    };
    // Pick the live instance for `instanceId` (an instance id, or an app id).
    const resolve = (apps) => {
      let chosen = null;
      // Pass 1: direct instanceId match.
      for (const a of apps) {
        chosen = a.instances.find((i) => i.instanceId === instanceId && mine(i, a.manifest.id));
        if (chosen) break;
      }
      // Pass 2: appId match → prefer non-pool, resumed/started.
      if (!chosen) {
        const app = apps.find((a) => a.manifest.id === instanceId);
        const candidates = (app?.instances ?? []).filter((i) => mine(i, app.manifest.id));
        dbg('WS-PROXY', 'candidates', JSON.stringify(candidates.map((i) => ({ id: i.instanceId, port: i.port, state: i.state, inPool: i.inPool, sandbox: i.sandbox }))));
        chosen = candidates.find((i) => !i.inPool && !i.preview && (i.state === 'resumed' || i.state === 'started'))
              ?? candidates.find((i) => !i.preview && (i.state === 'resumed' || i.state === 'started'))
              ?? null;
      }
      return chosen?.port != null ? chosen : null;
    };
    try {
      const tLoadStart = Date.now();
      // The shared list first; a miss may just be an instance newer than it.
      let chosen = resolve(await appsListCached());
      if (!chosen) chosen = resolve(await appsListCached({ fresh: true }));
      dbg('WS-PROXY', 'resolve', `${Date.now() - tLoadStart}ms`);
      if (chosen) {
        // AppManager.getUpstreamUrl's host, carried in the list
        // (`upstreamHost`): 127.0.0.1 for PRoot, the container name, or a
        // System Terminal's private address (D58). None: no route.
        host = chosen.upstreamHost ?? null;
        port = host ? chosen.port : null;
        chosenInstanceId = chosen.instanceId;
        chosenAppId = chosen.appId ?? null;
      }
    } catch (err) { dbg('WS-PROXY', 'resolve-err', String(err)); }

    if (!port) { reportWs(0); dbg('WS-PROXY', 'no-port → destroy', instanceId, `t=${Date.now() - t0}ms`); socket.destroy(); return; }
    // Upgrades never reach Astro's middleware: the surface's own rule decides (enforce only),
    // on the instance it would reach (D69: a Terminal instance only for its own user).
    if (!(await surfaceGate({ subject: subject(), method: 'UPGRADE', appId: chosenAppId, instanceId: chosenInstanceId, identity }))) {
      reportWs(403);
      try { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); } catch { /* gone */ }
      return;
    }
    dbg('WS-PROXY', 'chose', chosenInstanceId, `host=${host} port=${port}`, `t=${Date.now() - t0}ms`);

    // The activity only when it is the chosen instance's (as on App Hosts), never a caller's say-so.
    activityId = activityHeaders(req.url, chosenInstanceId)['x-aura-activity-id'] ?? null;
    if (activityId) req.headers['x-aura-activity-id'] = activityId;
    else delete req.headers['x-aura-activity-id'];

    const { WebSocket, WebSocketServer } = await import('ws');
    const upstreamUrl = `ws://${host ?? 'localhost'}:${port}/${proxyPath}${upstreamQuery}`;
    const tUpstreamStart = Date.now();
    dbg('WS-PROXY', 'upstream-dial', upstreamUrl);
    // Forward auth-bearing request headers so cookie/token-authenticated
    // upstreams (e.g. Trilium's sync WS) accept the upgrade handshake.
    // The `ws` client owns the Host + Sec-WebSocket-* handshake headers,
    // so we pass only a safe allowlist and never hop-by-hop framing ones.
    const upstreamHeaders = {};
    // X-Aura-Authorization only tells the stripper that Authorization is the app's own; it never goes upstream.
    for (const h of ['cookie', 'authorization', AURA_AUTHORIZATION_HEADER]) {
      if (req.headers[h] != null) upstreamHeaders[h] = req.headers[h];
    }
    stripShellCredentials(upstreamHeaders, 'ws-proxy');
    if (activityId) upstreamHeaders['x-aura-activity-id'] = activityId;
    // D89 B4: to an owner-agent app (the Terminal's PTY), the shell's relay claim for this upgrade.
    const verified = await Promise.resolve(identity?.verified ?? null).catch(() => null);
    const relay = relayClaimOf({
      appId: chosenAppId, instanceId: chosenInstanceId, method: 'GET', path: `/${proxyPath}${upstreamQuery}`,
      principal: verified?.principal ?? null,
    });
    if (relay) {
      upstreamHeaders[RELAY_CLAIM_HEADER] = relay;
      // P2: the note lives as long as this socket (either leg closing ends it).
      socket.once('close', () => releaseRelayOf(relay));
    }
    // Offer the browser's subprotocols upstream and answer the browser with the
    // one upstream chose: servers such as Vite's HMR refuse an upgrade without
    // theirs (`vite-hmr`). An upstream that ignores them makes the `ws` client
    // fail ("Server sent no subprotocol"), so that case re-dials without any and
    // keeps the old behaviour of acknowledging the browser's first offer.
    const protocols = (req.headers['sec-websocket-protocol'] ?? '').split(',').map((p) => p.trim()).filter(Boolean);
    const dial = (offer) => {
      const upstream = new WebSocket(upstreamUrl, offer, {
        headers: Object.keys(upstreamHeaders).length ? upstreamHeaders : undefined,
      });

      upstream.once('open', () => {
        dbg('WS-PROXY', 'upstream-open', `${Date.now() - tUpstreamStart}ms total=${Date.now() - t0}ms`);
        const wss = new WebSocketServer({ noServer: true, handleProtocols: (offered) => upstream.protocol || offered.values().next().value || false });
        wss.handleUpgrade(req, socket, head, (client) => {
          dbg('WS-PROXY', 'client-handshake-done', `total=${Date.now() - t0}ms`);
          reportWs(101);
          client.on('message', (data, isBinary) => {
            if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary: isBinary });
          });
          upstream.on('message', (data, isBinary) => {
            if (client.readyState === WebSocket.OPEN) client.send(data, { binary: isBinary });
          });

          // Heartbeat the browser leg (see WS_PING_MS). `alive` flips true on
          // every pong; a sweep that finds it still false means the previous
          // ping went unanswered → the client is gone, terminate and let the
          // close handlers tear the pair down.
          let alive = true;
          client.on('pong', () => { alive = true; });
          const hb = setInterval(() => {
            if (!alive) {
              dbg('WS-PROXY', 'client-keepalive-timeout', instanceId);
              try { client.terminate(); } catch {}
              return;
            }
            alive = false;
            try { client.ping(); } catch {}
          }, WS_PING_MS);
          if (typeof hb.unref === 'function') hb.unref();

          // M4: a revoked sign-in closes the relay.
          const unfollow = followIdentity(identity, () => { try { client.terminate(); } catch {} });
          client.on('close', () => { clearInterval(hb); unfollow(); upstream.terminate(); });
          upstream.on('close', () => { clearInterval(hb); try { client.terminate(); } catch {} });
        });
      });

      upstream.on('error', (e) => {
        dbg('WS-PROXY', 'upstream-error', String(e), `t=${Date.now() - tUpstreamStart}ms`);
        if (offer && /subprotocol/i.test(String(e))) { dial(undefined); return; }
        reportWs(0);
        socket.destroy();
      });
    };
    dial(protocols.length ? protocols : undefined);
  });
}

/**
 * Attach the Socket.IO server (`/os-events`) to the shell's HTTP server.
 *
 * Replaces the previous fan-out of 5 parallel `/api/apps/events` SSE
 * streams (theme, kv, app/activity, workspaces, kvClient) with one
 * shared bidirectional channel. Firefox capped us at 6 HTTP/1.1
 * connections per origin and silently dropped the lowest-priority SSE,
 * spamming "interrupted while the page was loading" on every reload.
 *
 * Path is `/os-events`. Transport is WS-only (`transports: ['websocket']`
 * on both client and server) so we live on the upgrade pipe — same
 * coexistence pattern as `wsProxyPlugin` — and never go through Astro's
 * regular HTTP request routing (no risk of double-writing responses).
 *
 * OsEventBus is a globalThis-pinned singleton (see
 * `packages/core/src/ipc/OsEventBus.ts:106-109`), so the import here
 * resolves to the SAME emitter object the SSE endpoint subscribes to,
 * regardless of which module instance Vite hands us.
 */
/**
 * engine.io ends every upgrade it does not own after `destroyUpgradeTimeout`
 * unless another listener has written to the socket by then. The shell's other
 * upgrade listeners (the /api/proxy WS proxy, the exec bridge) decide
 * asynchronously (identity, surface rule, instance lookup): with the 1 s
 * default a slower decision found its socket already ended, and the caller got
 * no answer at all. Unclaimed upgrades are still ended, later.
 */
export const OS_EVENTS_UPGRADE = { destroyUpgrade: true, destroyUpgradeTimeout: 30_000 };

export async function attachSio(httpServer) {
  const { Server } = await import('socket.io');
  const core = await import('@aura/core');
  const { OsEventBus, compileTopicMatcher, parseTopicsParam } = core;

  // Phase 5: is a notification hidden on a LOCKED screen (secret by its
  // label or the user's override, or gone)? Memoised per event id, so N
  // sockets cost one lookup. Fails open to "hidden" (privacy first).
  const lockHidden = new Map();
  const hiddenWhenLocked = (ev) => {
    const key = ev && ev.eventId ? String(ev.eventId) : '';
    if (key && lockHidden.has(key)) return lockHidden.get(key);
    const p = (async () => {
      try {
        const svc = core.getNotificationService();
        if (typeof svc.viewById !== 'function' || typeof svc.accessFor !== 'function') return false;
        const access = await svc.accessFor({ principal: { kind: 'anonymous', verification: 'unverified' }, screen: { sid: '', lock: 'locked' } });
        return (await svc.viewById(String(ev.id ?? ''), access)) === null;
      } catch { return true; }
    })();
    if (key) {
      lockHidden.set(key, p);
      if (lockHidden.size > 500) lockHidden.delete(lockHidden.keys().next().value);
    }
    return p;
  };
  const socketLocked = async (sid) => {
    try {
      const cs = core.getAuthServices().clientSessions;
      return cs ? (await cs.effectiveLock(sid || null)) !== 'unlocked' : true;
    } catch { return true; }
  };

  const io = new Server(httpServer, {
    path: '/os-events',
    transports: ['websocket'],
    serveClient: false,
    ...OS_EVENTS_UPGRADE,
    // Dev-only: any origin is OK because the shell isn't internet-
    // reachable. Tighten when we ship a production build.
    cors: { origin: true, credentials: false },
  });

  // Mirror of events.ts's relayed types. Kept in sync manually — when
  // a new event lands in OsEventBus, add it here too.
  const EVENT_TYPES = [
    'app:stateChanged', 'app:crashed', 'app:installed', 'app:removed',
    'app:enabledChanged', 'app:mruChanged',
    'activity:opened', 'activity:closed', 'activity:focus',
    'activity:navigated', 'activity:breadcrumbChanged',
    // Free-flight activities (lib/flight).
    'activity:flightChanged', 'activity:flightClosing', 'activity:flightKept', 'activity:flightAction',
    // (Phase 5: the legacy content-carrying 'notification' event is gone.)
    'theme:changed', 'mode:changed', 'ui:command',
    'workspaces:changed', 'workspace:activated', 'kv:changed',
    // OS restarts: a planned restart is starting (tabs flush + show it) /
    // the desktop session was restored after boot (lib/desktopSession.ts).
    'os:shuttingDown', 'session:restored',
    // The system mode changed: the desktop's Developer mode indicator (lib/systemMode.ts).
    'os:systemModeChanged',
    // Production shell: a watched rebuild was swapped in (server/watchRebuild.mjs).
    'shell:rebuilt',
    // Notification store lifecycle — content-free {eventId,id,state}.
    // Shell UI only: deliberately NOT relayed on api/apps/events.ts.
    // Phase 5: a socket whose client session is locked / unknown does
    // not get events of items hidden on the lock screen (secret).
    'notification:created', 'notification:updated', 'notification:displayed',
    'notification:seen', 'notification:resolved', 'notification:removed',
    // Phase 3: the user used a component (button without action, input,
    // options) — still content-free; the item keeps lastInteraction.
    'notification:interacted',
    // Admin grant / revoke of a privileged permission — {subjectKind,
    // subjectId, permission, change}, no secrets (core auth GrantStore).
    'permissions:changed',
    // App overlays (owner, 2026-12-23: lib/overlays/service.ts): content-free changes, the desktop
    // refetches GET /api/overlays; interactions carry only what the owning app reads anyway.
    'overlay:changed', 'overlay:interacted',
  ];

  // The handshake decides (enforce only): /os-events for the desktop's owner,
  // and kv:changed only to a socket whose caller the KV surface rule allows.
  const identities = new WeakMap();
  const handshakeIdentity = (socket) => {
    let id = identities.get(socket);
    if (!id) {
      id = surfaceIdentity(socket.handshake?.headers, { url: socket.handshake?.url, peer: socket.handshake?.address ?? null });
      identities.set(socket, id);
    }
    return id;
  };
  const kvAllowed = new WeakMap();
  io.use((socket, next) => {
    const identity = handshakeIdentity(socket);
    void Promise.all([
      surfaceGate({ subject: 'socketio-os-events', method: 'UPGRADE', identity }),
      surfaceGate({ subject: 'socketio-kv', method: 'UPGRADE', identity }),
    ]).then(([ok, kv]) => {
      kvAllowed.set(socket, kv);
      next(ok ? undefined : new Error('forbidden'));
    });
  });

  io.on('connection', (socket) => {
    sioDbg('connect', socket.id);
    reportSurface({ subject: 'socketio-os-events', method: 'UPGRADE', status: 101, identity: handshakeIdentity(socket) });
    // M4: a revoked sign-in ends the socket (the desktop reconnects through the handshake).
    const unfollow = followIdentity(handshakeIdentity(socket), () => socket.disconnect(true));
    socket.once('disconnect', unfollow);
    const kv = kvAllowed.get(socket) === true;
    const countEmit = (type) => countSurfaceEvent(type === 'kv:changed' ? 'socketio-kv' : 'socketio-os-events');
    let accepts = null;  // null = firehose; otherwise topic matcher
    // Phase 5: the tab's shell client session (handshake auth, then 'cs'
    // updates). Not a credential — it only selects the lock-screen filter.
    const hs = socket.handshake && socket.handshake.auth ? socket.handshake.auth.cs : '';
    let sid = typeof hs === 'string' ? hs.slice(0, 200) : '';
    socket.on('cs', (v) => { sid = typeof v === 'string' ? v.slice(0, 200) : ''; });
    // Notification events go through one chain per socket, so the async
    // filter never reorders them.
    let notifChain = Promise.resolve();

    const handlers = EVENT_TYPES.map((type) => {
      const fn = (ev) => {
        if (accepts && !accepts(type)) return;
        if (type === 'kv:changed' && !kv) return;
        if (type.startsWith('notification:')) {
          notifChain = notifChain.then(async () => {
            if (await socketLocked(sid) && await hiddenWhenLocked(ev)) return;
            countEmit(type);
            socket.emit('event', { type, ...ev });
          }).catch(() => {});
          return;
        }
        countEmit(type);
        socket.emit('event', { type, ...ev });
      };
      OsEventBus.on(type, fn);
      return [type, fn];
    });

    // Client tells us which topics it cares about. Either CSV string
    // ("theme:*,kv:*") or an array (["theme:*","kv:*"]). null/empty/'*'
    // becomes a firehose subscription.
    socket.on('sub', (topics) => {
      const raw = Array.isArray(topics) ? topics.join(',') : (topics ?? '');
      const list = parseTopicsParam(raw || null);
      accepts = list ? compileTopicMatcher(list) : null;
      sioDbg('sub', socket.id, list ?? '*');
    });

    socket.on('disconnect', (reason) => {
      sioDbg('disconnect', socket.id, reason);
      for (const [type, fn] of handlers) OsEventBus.off(type, fn);
    });
  });

  sioDbg('attached', '/os-events', 'transports=websocket');
}

/**
 * App hosts (./app-hosts.mjs): requests for `{name}--{desktop host}` go
 * straight to the app or sidecar that declares the host, before any other
 * listener sees them. Attach it first; it wraps the server's `emit`.
 */
const APPHOST_NS = 'app-hosts';
let appHostRouter = null;
export function attachAppHosts(httpServer) {
  appHostRouter ??= createAppHostRouter({
    appsList: appsListCached,
    services: loadAppHostServices,
    // A Terminal session shows inside the app the owner granted it to (5.16).
    embedAncestors: (ctx) => terminalEmbedAncestors({
      ...ctx,
      buildOrigin: (scheme, label, base) => {
        const host = buildAppHost(label, base);
        return host ? originOf(scheme, host) : null;
      },
    }),
    log: (...args) => { if (nsEnabled(APPHOST_NS, process.env.AURA_LOG ?? '')) console.log(`[${APPHOST_NS}]`, ...args); },
  });
  appHostRouter.attach(httpServer);
  attachResponseContext(httpServer);
  // A destroyed Terminal instance takes its sessions' embed grants along.
  void watchTerminalInstances().catch(() => {});
  // D104 apps.embed: a revoked or lapsed embed grant retires its embed origin (a shell subscription).
  void watchEmbedLabels().catch(() => {});
}

/** Everything the shell needs on its HTTP server besides the Astro app. */
export async function attachShellServers(httpServer) {
  attachAppHosts(httpServer);
  attachWsProxy(httpServer);
  attachExecBridge(httpServer);
  await attachSio(httpServer);
}
