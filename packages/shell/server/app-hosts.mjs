/**
 * App Hosts — the Host-header router in front of everything else.
 *
 * Every app with a UI has its own origin, `{label}--{desktop host}` (e.g.
 * `notes--10-201-1-2.nip.io:3000`). The label is resolved exactly through the
 * App Host registry to one installation and slot, and the request is streamed
 * to the instance that holds the slot, minus the shell's own credentials: no
 * prefix, no rewriting, no injected scripts. Nothing reaches the app without
 * a valid app cookie from the one-time handoff, and `/_aura/*` is answered
 * here, never by the app. A trusted system UI's page request on a live owner
 * session also carries the signed owner SSR claim (D45, `ownerSsrHeader`).
 *
 * A label the registry does not know may be a manifest host (D11,
 * ./manifest-hosts.mjs): an extra named endpoint of an app, such as a sidecar,
 * one label per slot. It goes to the instance that holds that slot, under the
 * same sign-in, but never as the app: its own handoff and host-only cookie,
 * no `/_aura/*` at all (no gateway, no runtime), no identity or owner claim
 * for a sidecar, and only the owning app's page and the shell may frame it.
 * Every other Host goes on to the shell.
 *
 * Interception wraps the HTTP server's `emit` for `request` and `upgrade`, so
 * a claimed request never reaches Astro, Vite, socket.io (whose engine.io
 * would end an upgrade it doesn't own after 1 s) or the /api/proxy WS proxy.
 *
 * Env:
 *   AURA_TRUSTED_PROXIES  comma-separated client addresses whose
 *                         X-Forwarded-Proto/-Host/-For are believed (the edge
 *                         in front of a custom domain). See host-policy.mjs.
 *   AURA_DESKTOP_HOSTS    custom domains this AuraOS answers to (DNS
 *                         rebinding), see host-policy.mjs.
 *   AURA_HOST_POLICY      `enforce` (default) or `report`.
 */
import http from 'node:http';
import net from 'node:net';
import {
  APP_HOST_ROUTE_HEADER, AURA_RESERVED_PATHS, OWNER_SSR_HEADER, appHostCookieName, buildAppHost, isAuraReservedPath,
  lifecycleRequestPath, parseAppHost,
} from '@aura/core/host-rules';
import { RELAY_CLAIM_HEADER } from '@aura/core/relay-claim';
import { TERMINAL_APP_ID } from './session-hosts.mjs';
import {
  SESSION_COOKIES, countSurfaceEvent, followIdentity, gatedHttpSurface, internalServiceHeaders, observeHttpSurface,
  relayClaimOf, releaseRelayOf, reportSurface, requestIdentity, surfaceGate,
} from './access-bridge.mjs';
import {
  appHostAppEmbedCookieName, appHostAuth, appHostEmbedCookieName, appHostManifestCookieName, appHostViewCookieName, safeReturnPath,
} from './app-host-auth.mjs';
import { EMBED_PERMISSION, browserShaped, liveAppView, liveGrantFollower, viewRefusalBody } from './app-view.mjs';
import { handleAppGateway, handleAppGatewayUpgrade, serveAppRuntime } from './app-gateway.mjs';
import { isOwnerUiInstallation, ownerUiApp, signOwnerSsrClaim } from './gateway-identity.mjs';
import {
  OWN_API_RE, browserBoundaryError, browserDocumentRequest, classifyHost, hostListed, hostParses, hostPolicy, isShellOrigin, originOf,
  requestEdge,
} from './host-policy.mjs';
import { manifestHostSignInAllowed, manifestHostSlot, resolveManifestHost } from './manifest-hosts.mjs';
import { duplicateCredentialHeaders, stripCookies, stripShellCredentials } from './shell-credentials.mjs';
import { EMBEDDER_PARAM, SESSION_HOST_APPS } from './terminal-embed.mjs';

export { SAME_ORIGIN_HEADER, classifyHost } from './host-policy.mjs';

// ── helpers ─────────────────────────────────────────────────────────────────

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);
const START_RETRY_MS = 15_000;

/** The host probe's cookie (`answerHostProbe`), set exactly like the app cookie. */
const probeCookieName = (secure) => (secure ? '__Host-aura_host_probe' : 'aura_host_probe');

/** Never sent to an app, and an app may not set them. */
const AURA_COOKIES = new Set([
  appHostCookieName(true), appHostCookieName(false), appHostEmbedCookieName(true), appHostEmbedCookieName(false),
  appHostViewCookieName(true), appHostViewCookieName(false), appHostAppEmbedCookieName(true), appHostAppEmbedCookieName(false),
  appHostManifestCookieName(true), appHostManifestCookieName(false), probeCookieName(true), probeCookieName(false), ...SESSION_COOKIES,
]);
/**
 * The same names lowercased, for `Set-Cookie` (`setCookieName` lowercases): an
 * upstream may not set `__Host-aura_host` or `__Host-aura_app` in any spelling.
 */
const AURA_COOKIES_LC = new Set([...AURA_COOKIES].map((n) => n.toLowerCase()));
const AURA_BEARER = /(?:^|,)\s*Bearer\s+(?:aura-(?:sess1|admin1)\.|aura1\.|aura_k1_)/i;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const EXACT_ORIGIN_RE = /^https?:\/\/[a-z0-9.-]+(?::\d{1,5})?$/;

/**
 * Apps whose App Host answers its own pages only (5.16 safeguard 3): the
 * Terminal's HTTP session control and PTY socket are the owner's shell, and a
 * same-site sibling page can send this host's cookie. A navigation may still
 * arrive from the Shell or an embedder; `frame-ancestors` decides where it shows.
 */
const OWN_ORIGIN_ONLY_APPS = new Set([TERMINAL_APP_ID]);


/**
 * Apps whose pages their own origin may not frame. Webviewer frames any
 * website with `allow-same-origin` (sign-ins need it); a site that redirects
 * its frame to the Browser's own App Host would otherwise run as the
 * Browser's origin inside it and could lift that sandbox.
 */
const NO_SELF_FRAME_APPS = new Set(['com.aura.webviewer']);

/**
 * What a restricted embed cookie may load besides its document (5.16): built
 * assets (`/_astro/`, Vite's `/@…` and `/node_modules/` in dev, any file with
 * an extension other than HTML), never the app's API, MCP or another page.
 */
const EMBED_ASSET_RE = /^\/(?:_astro\/|@|node_modules\/|(?:[^?#]*\/)?[^/?#]+\.(?!html?$)[A-Za-z0-9]{1,8}$)/i;
/** Shell assets an embedded page may fetch through its gateway: the theme and icons, nothing with an identity. */
const EMBED_GATEWAY_RE = /^\/_aura\/os\/api\/os\/(?:theme\.css|icons\.svg|icons\/[A-Za-z0-9._-]{1,64}\.svg)$/;

/** Whether `params` name exactly the session and embedder a restricted cookie was issued for. */
function namesEmbed(params, embed) {
  return params.get('embed') === '1' && params.get('session') === embed.sessionId
    && params.get(EMBEDDER_PARAM) === embed.embedder;
}

/**
 * A request on a restricted embed cookie: its `?embed=1&session=` document,
 * that page's assets, the runtime and the shell's theme and icons. Reads only.
 * The PTY socket is checked in `serveHostUpgrade`.
 */
function embedRequestAllowed(req, url, path, embed) {
  if (!SAFE_METHODS.has(req.method) || req.method === 'OPTIONS') return false;
  if (path === '/') {
    try { return namesEmbed(new URL(url, 'http://h').searchParams, embed); } catch { return false; }
  }
  if (path === AURA_RESERVED_PATHS.runtime) return true;
  if (isAuraReservedPath(url)) return EMBED_GATEWAY_RE.test(path);
  return !OWN_API_RE.test(path) && EMBED_ASSET_RE.test(path);
}

/** D104 (core auth/appAccess.ts): the router marks a delegated read; never from a client (`x-aura-*` is stripped). */
const ACCESS_HEADER = 'x-aura-access';
const ACCESS_BY_HEADER = 'x-aura-access-by';
/** core APP_VIEW_RESPONSE_MAX_MS: a revoke ends a read still in flight by then. */
const VIEW_RESPONSE_MAX_MS = 60_000;

/**
 * Why a request on a view cookie (D104 `apps.view`) is refused, as a refusal
 * code, or null. Reads only: GET and HEAD, no event stream (and no socket,
 * `serveHostUpgrade`); the target's pages, assets and API; the runtime; of
 * AuraOS's gateway the theme and icons only, never an identity through it.
 */
export function viewRequestRefusal(req, url, path) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return 'read-only';
  if (/text\/event-stream/i.test(String(req.headers.accept ?? ''))) return 'read-only';
  if (path === AURA_RESERVED_PATHS.runtime) return null;
  if (isAuraReservedPath(url)) return EMBED_GATEWAY_RE.test(path) ? null : 'not-through-target';
  return null;
}

/**
 * Fetch Metadata destinations that never render as a framed document, so
 * their `frame-ancestors` is moot (CSP applies it to documents only): the
 * app-embed seam skips its grant lookup for them. A request without the
 * header (an older browser, a server) gets the full list.
 */
const NOT_A_DOCUMENT_DEST = new Set([
  'audio', 'audioworklet', 'empty', 'font', 'image', 'manifest', 'paintworklet', 'report', 'script', 'serviceworker',
  'sharedworker', 'style', 'track', 'video', 'webidentity', 'worker', 'xslt',
]);

const isLive = (i) => i.port != null && (i.state === 'resumed' || i.state === 'started');

/** X-Forwarded-* for the upstream, from the edge view (`requestEdge`). */
function forwardedHeaders(req, edge) {
  const { host, scheme: proto, fromEdge } = edge;
  const port = String(host).match(/:(\d+)$/)?.[1] ?? (proto === 'https' ? '443' : '80');
  const priorFor = fromEdge ? req.headers['x-forwarded-for'] : undefined;
  const client = String(req.socket?.remoteAddress ?? '').replace(/^::ffff:/, '');
  return {
    'x-forwarded-host': String(host),
    'x-forwarded-proto': proto,
    'x-forwarded-port': port,
    'x-forwarded-for': priorFor ? `${priorFor}, ${client}` : client,
  };
}

function page(status, title, body, { refresh = 0 } = {}) {
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + (refresh ? `<meta http-equiv="refresh" content="${refresh}">` : '')
    + `<title>${esc(title)}</title><style>body{font:15px/1.5 system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0;color:#333;background:#fafafa}`
    + `@media(prefers-color-scheme:dark){body{color:#ddd;background:#1b1b1b}}main{max-width:32rem;padding:24px;text-align:center}code{font-size:13px}</style></head>`
    + `<body><main><h1 style="font-size:18px">${esc(title)}</h1><p>${body}</p></main></body></html>`;
}

/** A refused view request (D104): the structured body with its hint, JSON (the reader is a server). */
async function viewRefused(res, code, consumer, target) {
  let status = 403;
  let body = { error: 'access-denied', message: 'This apps.view request was refused.' };
  try { ({ status, body } = await viewRefusalBody(code, { consumer, target })); } catch { /* the plain body */ }
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(JSON.stringify(body));
}

function reply(res, status, title, body, opts = {}) {
  const html = page(status, title, body, opts);
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    ...(opts.refresh ? { 'retry-after': String(opts.refresh) } : {}),
    ...opts.headers,
  });
  res.end(html);
}

/**
 * `/_aura/host-probe` on any well-formed App Host. It answers the same for
 * every label, before any registry lookup, so no site can use it to list the
 * installed apps, and it never reaches an app:
 *
 *   (no query)      204: DNS for App Hosts reaches this shell (the IP setup bar).
 *   `?cookie=set`   sets a probe cookie the way the handoff sets the app
 *                   cookie, and redirects to `?cookie=check`.
 *   `?cookie=check` a page that tells the desktop framing it whether the
 *                   cookie came back. WebKit drops it on `*.localhost` (D44),
 *                   where every app frame would then end on the sign-in page,
 *                   so the desktop offers `127-0-0-1.nip.io` instead.
 */
function answerHostProbe(req, res, host, edge) {
  let step = null;
  try { step = new URL(String(req.url ?? ''), 'http://h').searchParams.get('cookie'); } catch { /* the plain probe */ }
  const secure = edge.scheme === 'https';
  const name = probeCookieName(secure);
  const cookie = (value, maxAge) => `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly${secure ? '; Secure' : ''}; SameSite=Lax`;
  if (step === 'set') {
    res.writeHead(303, {
      location: `${AURA_RESERVED_PATHS.hostProbe}?cookie=check`,
      'set-cookie': cookie('1', 60),
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    });
    return res.end();
  }
  if (step === 'check') {
    const desktop = originOf(edge.scheme, host.base);
    const kept = String(req.headers.cookie ?? '').split(';').some((c) => c.split('=', 1)[0].trim() === name);
    const json = (v) => JSON.stringify(v).replace(/</g, '\\u003c');
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': `default-src 'none'; script-src 'unsafe-inline'; frame-ancestors ${desktop}`,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      ...(kept ? { 'set-cookie': cookie('', 0) } : {}),
    });
    return res.end('<!doctype html><meta charset="utf-8"><title>AuraOS</title>'
      + `<script>parent.postMessage(${json({ type: 'aura.hostprobe.cookie', cookie: kept })}, ${json(desktop)});</script>`);
  }
  res.writeHead(204, { 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
  return res.end();
}

// ── the app's side ──────────────────────────────────────────────────────────

/** Request headers for the app, as a flat list: no Aura credential or identity claim. */
function appRequestHeaders(req, surface, { keepUpgrade = false } = {}) {
  const raw = stripShellCredentials(req.rawHeaders, surface);
  const out = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const name = String(raw[i]).toLowerCase();
    let value = raw[i + 1];
    if (!keepUpgrade && HOP_BY_HOP.has(name)) continue;
    if (name.startsWith('x-aura-') || name.startsWith('x-forwarded-') || name === 'forwarded') continue;
    if (name === 'authorization' && AURA_BEARER.test(String(value))) continue;
    if (name === 'cookie') {
      value = stripCookies(value, AURA_COOKIES);
      if (value === null) continue;
    }
    out.push(raw[i], value);
  }
  return out;
}

const setCookieName = (value) => String(value).split('=', 1)[0].trim().toLowerCase();
const hasDomainAttribute = (value) => String(value).split(';').slice(1).some((a) => a.split('=', 1)[0].trim().toLowerCase() === 'domain');

/**
 * Response headers for the browser: the shell decides who may frame this
 * origin. `hostOnly`: a cookie with a `Domain` would reach the shell and every
 * sibling App Host, so it is dropped (a manifest host may serve other sites'
 * pages, such as Marklayer's page proxy).
 */
function appResponseHeaders(rawHeaders, frameAncestors, opts) {
  const hostOnly = opts?.hostOnly === true;
  const referrerPolicy = opts?.referrerPolicy ?? null;
  const out = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const name = rawHeaders[i].toLowerCase();
    if (HOP_BY_HOP.has(name) || name === 'x-frame-options' || name.startsWith('x-aura-')) continue;
    if (referrerPolicy && name === 'referrer-policy') continue;
    if (name === 'set-cookie' && AURA_COOKIES_LC.has(setCookieName(rawHeaders[i + 1]))) continue;
    if (name === 'set-cookie' && hostOnly && hasDomainAttribute(rawHeaders[i + 1])) continue;
    out.push(rawHeaders[i], rawHeaders[i + 1]);
  }
  // A second policy can only narrow the app's own.
  out.push('content-security-policy', `frame-ancestors ${frameAncestors.join(' ')}`);
  if (referrerPolicy) out.push('referrer-policy', referrerPolicy);
  return out;
}

/**
 * D104 apps.embed (owner decision 12): the Referrer-Policy of every response
 * on an embed origin. It keeps the frame's own navigations' Referer (the
 * embed origin) and the consumer's origin on the handoff redirect, which the
 * plain-HTTP document check below needs; nothing beyond an origin leaves.
 */
const EMBED_REFERRER_POLICY = 'strict-origin-when-cross-origin';

/** The origin of a Referer header, or null. */
function refererOrigin(value) {
  try { return value ? new URL(String(value)).origin : null; } catch { return null; }
}

/**
 * Why a request on an embed origin is no frame's document (a top-level visit),
 * or null (owner decision 12, fail-closed). With Fetch Metadata (HTTPS,
 * localhost) only an `iframe`/`frame` destination is a document here. Without
 * it (plain HTTP) a document request is served only when its Referer is this
 * embed origin itself (the frame's own navigation) or one of the consumer's
 * App Host origins (the frame being loaded): a typed URL, a bookmark or a
 * foreign link (no Referer, or another) is refused. A consumer page that
 * strips its referrer on plain HTTP therefore gets no frame.
 */
export function embedNavigationRefusal(req, embedOrigin, consumerOrigins) {
  const dest = String(req.headers['sec-fetch-dest'] ?? '').toLowerCase();
  if (dest) return dest === 'document' ? 'top-level' : null;
  const header = (n) => req.headers[n];
  const html = /text\/html/i.test(String(req.headers.accept ?? '')) && (req.method === 'GET' || req.method === 'HEAD');
  if (!browserDocumentRequest(req.method, header) && !html) return null;
  const from = refererOrigin(req.headers.referer);
  if (from && (from === embedOrigin || consumerOrigins.includes(from))) return null;
  return 'no-frame-referer';
}

// ── the router ──────────────────────────────────────────────────────────────

/** The Activity a request names, kept only when it belongs to `instanceId`. */
export function activityHeaders(url, instanceId) {
  let id = null;
  try { id = new URL(url ?? '/', 'http://app.invalid').searchParams.get('_aura_activity'); } catch { /* no activity */ }
  return id?.startsWith(`${instanceId}#`) ? { 'x-aura-activity-id': id } : {};
}

/**
 * @param {{
 *   appsList: (opts?: { fresh?: boolean }) => Promise<any[]>,
 *   shellPort?: string,
 *   log?: (...a: any[]) => void,
 *   services?: () => Promise<any>,
 *   auth?: any,
 *   embedAncestors?: (ctx: { record: any, slot: any, session: any, url: string, edge: any, base: string, registry: any }) => string[] | Promise<string[]>,
 *   env?: Record<string, string | undefined>,
 *   sidecarHost?: (instanceId: string, service: string) => string,
 * }} deps
 *   `appsList` = the shell's /api/apps (manifest + instances per app).
 *   `services` = the App Host registry and session check. Without it, every
 *   App Host request is refused.
 *   `embedAncestors` = extra exact origins allowed to frame an `embed=1`
 *   document (5.16): the Terminal's granted embedder (terminal-embed.mjs).
 *   `sidecarHost` = the network name of an instance's sidecar (default: the
 *   list's `sidecarHosts`, the runtime's own; tests point it elsewhere).
 */
export function createAppHostRouter({
  appsList, shellPort = process.env.SHELL_PORT ?? '3000', log = () => {},
  services = async () => null, auth = null, embedAncestors = () => [], env = process.env, appView = null, grantFollower = null,
  sidecarHost = null,
}) {
  let apps = null;   // the last app list; null until the first load
  let loading = null;
  const startAsked = new Map();   // appId → when we last asked the shell to start it
  const slotStarts = new Map();   // installation and scope → the slot-1 start in flight
  const verifiedSessions = new WeakMap();   // req → the App Host session appSession() verified, for the report
  const staleViews = new WeakMap();   // req → a signed view cookie whose grant no longer stands (D104)
  const staleEmbeds = new WeakMap();   // req → a signed app-embed cookie whose grant or session no longer stands (D104)
  const hostAuth = () => (auth ??= appHostAuth());
  const viewDecisions = () => (appView ??= liveAppView());
  const follower = () => (grantFollower ??= liveGrantFollower());

  /** The shell's app list (`appsList` caches it); `fresh` reloads it. */
  function load(fresh = false) {
    loading ??= appsList({ fresh }).then((list) => {
      apps = list;
      return list;
    }).finally(() => { loading = null; });
    return loading;
  }

  function identityHeaders(t) {
    return { 'x-aura-app-id': t.appId, 'x-aura-instance-id': t.instanceId };
  }

  function pipeHttp(name, t, req, res, headers, responseHeaders) {
    const up = http.request({ host: t.host, port: t.port, method: req.method, path: req.url, headers }, (ures) => {
      // An app server that answers with another app's identity is a stale port.
      const declared = ures.headers['x-aura-app-id'];
      if (!t.sidecar && declared && declared !== t.appId) {
        ures.resume();
        log('identity-mismatch', name, declared);
        return reply(res, 502, `${t.appName} is restarting`, 'This page reloads by itself.', { refresh: 2 });
      }
      res.writeHead(ures.statusCode ?? 502, ures.statusMessage, responseHeaders(ures.rawHeaders));
      // The app stopped in the middle: `pipe` would leave the browser waiting for the rest.
      ures.on('close', () => { if (!ures.complete) res.destroy(); });
      ures.pipe(res);
    });
    up.on('error', (err) => {
      log('upstream-error', name, `${t.host}:${t.port}`, String(err));
      if (res.headersSent) { res.destroy(); return; }
      reply(res, 503, `Starting ${t.appName}…`, 'This page reloads by itself when it is up.', { refresh: 2 });
    });
    req.on('aborted', () => up.destroy());
    res.on('close', () => { if (!res.writableFinished) up.destroy(); });
    req.pipe(up);
  }

  function pipeUpgrade(name, t, socket, head, lines, reportUpgrade, fail) {
    const upstream = net.connect(t.port, t.host, () => {
      reportUpgrade(101);
      upstream.write(lines.join('\r\n') + '\r\n\r\n');
      if (head?.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    const drop = () => { socket.destroy(); upstream.destroy(); };
    upstream.on('error', (err) => {
      log('upgrade-error', name, `${t.host}:${t.port}`, String(err));
      if (socket.bytesWritten === 0) fail(503, 'Service Unavailable'); else drop();
    });
    socket.on('close', drop);
    upstream.on('close', drop);
  }

  /**
   * Where a `{label}--…` request goes. Throws when the registry can't answer,
   * and the caller refuses the request.
   */
  async function decide(host) {
    // The first load also boots the KV store the registry reads.
    if (!apps) await load().catch(() => {});
    const svc = await services();
    if (!svc) throw new Error('app host registry unavailable');
    const found = await svc.registry.resolveLabel(host.label);
    if (found.status === 'retired') return { to: 'gone' };
    // D104 apps.embed (owner decision 12): an embed label is the target's slot-1 instance on its own origin, for one
    // consumer; the route's slot carries the embed label, so every cookie, code and gateway claim is bound to it.
    if (found.status === 'active' && found.embed) {
      return {
        to: 'embed', svc, record: found.record, slot: { ...found.slot, label: host.label }, label: host.label, base: host.base,
        embed: found.embed,
      };
    }
    if (found.status === 'active') return { to: 'host', svc, record: found.record, slot: found.slot, label: host.label, base: host.base };
    // Generated names resolve first (5.7); a reserved one is no manifest host either.
    if (found.status !== 'unknown') return { to: 'missing' };
    return manifestRoute(svc, host);
  }

  /**
   * A manifest host (D11): the one app that declares this label, and the
   * active record and slot a live instance of it holds. `target` is null when
   * no running instance holds the slot.
   */
  async function manifestRoute(svc, host) {
    const reading = resolveManifestHost(await load(), host.label);
    if (!reading) return { to: 'missing' };
    const appId = reading.app.manifest.id;
    const liveIds = new Set((reading.app.instances ?? []).filter((i) => !i.inPool && isLive(i)).map((i) => i.instanceId));
    const held = await manifestHostSlot(svc.registry, appId, reading.slot, (id) => liveIds.has(id));
    return {
      to: 'manifest', svc, label: host.label, base: host.base, spec: reading.host,
      appName: reading.app.manifest.name ?? appId, appId,
      record: held?.record ?? null, slot: held?.slot ?? null,
    };
  }

  /**
   * Where a manifest host's request goes: the slot's instance, or its sidecar.
   * The addresses are the runtime's own (the list's `upstreamHost` and
   * `sidecarHosts`, AppManager), never a name guessed here. A runtime that
   * shares the master's network (`upstreamNetwork` other than `bridge`, or
   * unknown) serves the instance's own port only: another port there could
   * be another app's server (the install refuses such a host on the app's
   * runtime capabilities: core runtimes/requirements.ts manifestHostPortProblem).
   */
  function manifestTarget(route) {
    const app = (apps ?? []).find((a) => a.manifest?.id === route.appId);
    const inst = (app?.instances ?? []).find((i) => i.instanceId === route.slot?.instanceId && !i.inPool && isLive(i));
    if (!inst) return null;
    const { spec } = route;
    if (spec.service) {
      const tpl = (app.manifest.services ?? []).find((s) => s.name === spec.service);
      const port = spec.port ?? tpl?.port;
      const host = sidecarHost ? sidecarHost(inst.instanceId, spec.service) : inst.sidecarHosts?.[spec.service] ?? null;
      if (!tpl || !port || !host) return null;
      return { host, port, appId: route.appId, instanceId: inst.instanceId, sidecar: true, appName: route.appName };
    }
    if (inst.upstreamNetwork !== 'bridge' && spec.port !== undefined && spec.port !== inst.port) return { refused: true };
    if (!inst.upstreamHost) return null;
    return {
      host: inst.upstreamHost,
      port: spec.port ?? inst.port, appId: route.appId, instanceId: inst.instanceId, sidecar: false, appName: route.appName,
    };
  }

  /**
   * Headers the manifest host's target gets besides the stripped request: the
   * forwarded view always; the app's own server also its identity (as on its
   * App Host, never an owner claim); a sidecar nothing of Aura's.
   */
  function manifestExtraHeaders(req, edge, t) {
    return { ...forwardedHeaders(req, edge), ...(t.sidecar ? {} : { ...identityHeaders(t), [APP_HOST_ROUTE_HEADER]: 'host' }) };
  }

  /**
   * The verified app cookie's payload, or null. A live app-embed cookie
   * (D104 `apps.embed`, it carries `appEmbed`) comes first, so everything a
   * frame opens while the target is embedded follows that grant (a revoke
   * closes its sockets, `followGrant`), even when the user also signed in to
   * the target in its own window. Then the full cookie; without one, the
   * restricted embed cookie's payload (it carries `embed`), then the view
   * cookie's (`view`).
   */
  async function appSession(route, req, edge) {
    const secure = edge.scheme === 'https';
    if (!route.record || !route.slot) return null;
    const expected = { aud: edge.origin, label: route.label, installationId: route.record.installationId };
    // A manifest host reads its own cookie, for exactly the instance holding its slot; never an app or a view cookie.
    if (route.to === 'manifest') {
      const own = hostAuth().readCookie(req.headers.cookie, appHostManifestCookieName(secure), {
        ...expected, host: { name: route.spec.name, instanceId: route.slot.instanceId },
      });
      return own ? sessionOf(own, route, req) : null;
    }
    // D104 apps.embed (owner decisions 2 and 12): an embed origin reads ONLY the app-embed cookie of exactly its
    // consumer installation; a full, embed, view or manifest-host cookie never counts there. A stale one is refused.
    if (route.to === 'embed') {
      const framed = hostAuth().readCookie(req.headers.cookie, appHostAppEmbedCookieName(secure), { ...expected, appEmbed: true });
      if (!framed) return null;
      if (framed.appEmbed.by !== route.embed.consumerAppId || framed.appEmbed.byInstallation !== route.embed.consumerInstallationId) return null;
      const live = await appEmbedSessionLive(framed, route);
      if (!live) { staleEmbeds.set(req, framed); return null; }
      // The role the record has now (C2); accessLive admits only the live owner.
      verifiedSessions.set(req, { ...framed, role: live.role });
      return framed;
    }
    // Anywhere else an app-embed cookie is never a session (it is host-only on its embed origin anyway).
    const payload = hostAuth().readCookie(req.headers.cookie, appHostCookieName(secure), expected)
      ?? hostAuth().readCookie(req.headers.cookie, appHostEmbedCookieName(secure), { ...expected, embed: true })
      ?? hostAuth().readCookie(req.headers.cookie, appHostViewCookieName(secure), { ...expected, view: true });
    return payload ? sessionOf(payload, route, req) : null;
  }

  /** A verified cookie's payload as the request's session (its liveness checked), or null. */
  async function sessionOf(payload, route, req) {
    if (!payload) return null;
    if (payload.view) {
      // D104: no login session behind it; the grant it was issued under, re-checked on every request.
      // viewLive admits only the live owner (app-view.mjs `ownerLive`), so the role is the record's, not the cookie's (C2).
      if (!(await viewSessionLive(payload, route))) {
        staleViews.set(req, payload);
        return null;
      }
      verifiedSessions.set(req, { ...payload, role: 'owner' });
    } else {
      const live = await route.svc.sessionLive(payload.sid, payload.userId);
      if (!live) return null;
      // The role the record has now (C2), for the principal; never a cookie field.
      verifiedSessions.set(req, { ...payload, role: live.role });
    }
    return payload;
  }

  /**
   * Whether an app-embed cookie (or code) still stands on this host: the
   * user's login session is live AND the `apps.embed` grant it was issued
   * under still counts for this app and installation (app-view.mjs). The
   * session's `{role}` when it does, else false. Fails closed.
   */
  async function appEmbedSessionLive(payload, route) {
    try {
      const live = await route.svc.sessionLive(payload.sid, payload.userId);
      if (!live) return false;
      const granted = await (await viewDecisions()).accessLive(EMBED_PERMISSION, payload.appEmbed, payload.userId, {
        appId: route.record.appId, installationId: route.record.installationId,
      });
      return granted ? live : false;
    } catch {
      return false;
    }
  }

  /**
   * D104: what a delegated session (an app-embed or a view cookie) keeps open
   * (a socket, a stream, a gateway response) ends when its grant stops
   * standing: a revoke, a re-grant, the consumer's uninstall. Returns the
   * unfollow; a no-op for every other session.
   */
  async function followGrant(session, route, end) {
    const claim = session?.appEmbed ?? session?.view;
    if (!claim) return () => {};
    const stillLive = session.appEmbed ? () => appEmbedSessionLive(session, route) : () => viewSessionLive(session, route);
    try {
      return (await follower()).follow(claim.by, stillLive, end);
    } catch {
      end();
      return () => {};
    }
  }

  /** Whether a view cookie's grant still stands for this host's app and installation (app-view.mjs). */
  async function viewSessionLive(payload, route) {
    try {
      return await (await viewDecisions()).viewLive(payload.view, payload.userId, {
        appId: route.record.appId, installationId: route.record.installationId,
      });
    } catch {
      return false;
    }
  }

  /**
   * The surface gate of an App Host request or upgrade, decided on the
   * instance the slot holds (`t`, the live target once known; else the slot's
   * record). I.2 (D82): a member's session reaches only its own instance (a
   * slot reassigned to another user's instance refuses it); a member's slot
   * without an instance is refused (the member starts its own from the
   * desktop, `/api/apps/<id>/start`). D69 (stream T): a System Terminal
   * instance is one user's session host, so the owner's session is decided on
   * it too (decide.ts `sessionHostReachable`).
   */
  async function hostGate(route, req, subject, method, t = null) {
    const role = verifiedSessions.get(req)?.role;
    const instanceId = t?.instanceId ?? route.slot?.instanceId;
    if (role !== 'owner' && !instanceId) return false;
    const named = instanceId && (role !== 'owner' || SESSION_HOST_APPS.has(route.record.appId));
    return surfaceGate({
      subject, method, appId: route.record.appId, ...(named ? { instanceId } : {}), identity: hostIdentity(route, req),
    });
  }

  /**
   * The report's identity for a request on an App Host: the session
   * appSession() verified, as the owner acting through this app. Never the cookie.
   */
  function hostIdentity(route, req) {
    const session = verifiedSessions.get(req);
    const appHost = session ? {
      appId: route.record.appId, userId: session.userId, sid: session.sid, role: session.role,
      ...(route.slot?.instanceId ? { instanceId: route.slot.instanceId } : {}),
    } : null;
    // Once per request: the gate, the report and the SSE mux share it.
    return requestIdentity(req, { appHost });
  }

  /**
   * D45: the owner claim for a page request to a trusted system UI, which its
   * server sends back with its reads of the shell (gateway-identity.mjs
   * `signOwnerSsrClaim`). Only a GET or HEAD, to the active `system`
   * installation of an OWNER_UI_APPS app, on a full host cookie whose owner
   * session appSession() found live, and bound to the instance that serves it.
   * Never on an upgrade. Fails closed.
   */
  async function ownerSsrHeader(route, req, session, t) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return null;
    if (session.embed !== undefined || session.view !== undefined || session.appEmbed !== undefined) return null;
    if (!ownerUiApp(route.record.appId) || t.appId !== route.record.appId) return null;
    if (typeof session.sid !== 'string' || !session.sid || typeof session.userId !== 'string' || !session.userId) return null;
    try {
      if (!(await isOwnerUiInstallation(route.svc.registry, route.record))) return null;
    } catch {
      return null;
    }
    return signOwnerSsrClaim({
      appId: route.record.appId, installationId: route.record.installationId, instanceId: t.instanceId,
      userId: session.userId, sid: session.sid,
    });
  }

  /** Asks for a start, once at a time. `start()` claims the slot in the lifecycle. */
  function startSlotOne({ record }) {
    const scope = record.instanceScope.kind === 'user' ? `user:${record.instanceScope.userId}` : 'shared';
    const key = `${record.installationId}\0${scope}`;
    if (slotStarts.has(key) || Date.now() - (startAsked.get(key) ?? 0) <= START_RETRY_MS) return;
    startAsked.set(key, Date.now());
    log('start', record.appId);
    const startUrl = `http://127.0.0.1:${shellPort}/api/apps/${encodeURIComponent(record.appId)}/start`;
    const flight = (async () => {
      const r = await fetch(startUrl, { method: 'POST', headers: internalServiceHeaders(startUrl), signal: AbortSignal.timeout(30_000) });
      if (!r.ok) throw new Error(`start ${r.status}`);
    })().catch((err) => log('start-failed', record.appId, String(err)))
      .finally(() => slotStarts.delete(key));
    slotStarts.set(key, flight);
  }

  /**
   * The assigned live instance, or {missing}/{starting}/{notReady}. A running
   * instance without this slot gets no traffic. Only slot 1 asks for a start.
   */
  async function slotTarget(route) {
    const { record, slot } = route;
    const find = (apps) => apps.find((a) => a.manifest?.id === record.appId);
    const assigned = (app) => (app?.instances ?? []).find((i) => i.instanceId === slot.instanceId && !i.inPool && isLive(i));
    let app = find(await load());
    if (!app || (slot.instanceId && !assigned(app))) app = find(await load(true));
    if (!app || app.manifest.componentType === 'service') return { missing: true };
    const appName = app.manifest.name ?? record.appId;
    const inst = slot.instanceId ? assigned(app) : null;
    // Running, but its runner has no address for it (yet): not routable.
    if (inst && !inst.upstreamHost) return { notReady: true, appName };
    if (inst) {
      return {
        // AppManager.getUpstreamUrl's host, carried in the list (D58: a System Terminal's private address).
        host: inst.upstreamHost,
        port: inst.port, appId: record.appId, instanceId: inst.instanceId, sidecar: false, appName,
      };
    }
    if (slot.slot !== 1) return { notReady: true, appName };
    startSlotOne(route);
    return { starting: true, appName };
  }

  /**
   * `{ ancestors, embedders }`: the frame-ancestors list, and how many of
   * them a Terminal embed grant added. D104 `apps.embed` (decision 12): on an
   * embed origin, exactly the shell, the frame itself and its ONE consumer's
   * App Host origins while that consumer's grant stands and the target opts in
   * (app-view.mjs `consumerLabels`); no other app ever frames it. A target's
   * own origin lists no consumer.
   */
  async function frameAncestors(route, edge, session, url, dest = undefined) {
    // 'self': an app may frame its own pages (Steel's Live view embeds its ui/).
    // Every ancestor must match, so the chain still has to start at the shell.
    const shell = originOf(edge.scheme, route.base);
    const ancestors = NO_SELF_FRAME_APPS.has(route.record.appId) ? [shell] : ["'self'", shell];
    const own = ancestors.length;
    if (session && !session.view && new URL(url, 'http://h').searchParams.get('embed') === '1') {
      let extra = [];
      try {
        extra = await embedAncestors({
          record: route.record, slot: route.slot, session, url, edge, base: route.base, registry: route.svc.registry,
        });
      } catch { extra = []; }
      for (const o of Array.isArray(extra) ? extra : []) {
        if (EXACT_ORIGIN_RE.test(o) && !ancestors.includes(o)) ancestors.push(o);
      }
    }
    const embedders = ancestors.length - own;
    if (route.to === 'embed' && session?.appEmbed && !NOT_A_DOCUMENT_DEST.has(String(dest ?? ''))) {
      let labels = [];
      try {
        labels = await (await viewDecisions()).consumerLabels(route.embed, { appId: route.record.appId, installationId: route.record.installationId });
      } catch { labels = []; }
      for (const label of labels) {
        const host = buildAppHost(label, route.base);
        const o = host ? originOf(edge.scheme, host) : null;
        if (o && EXACT_ORIGIN_RE.test(o) && !ancestors.includes(o)) ancestors.push(o);
      }
    }
    return { ancestors, embedders };
  }

  /**
   * Whether a code's claim is for this route: the installation and slot, and
   * a manifest host code (`host`) only on that host of the instance holding
   * the slot. An app code never redeems on a manifest host, nor the reverse.
   */
  function handoffFits(route, claim) {
    if (claim.installationId !== route.record.installationId || claim.slot !== route.slot.slot) return false;
    // D104: an app-embed code only on the embed origin of exactly its consumer, and nothing else there.
    if (route.to === 'embed') {
      return claim.host === undefined && claim.embed === undefined && claim.view === undefined && !!claim.appEmbed
        && claim.appEmbed.by === route.embed.consumerAppId && claim.appEmbed.byInstallation === route.embed.consumerInstallationId;
    }
    if (claim.appEmbed !== undefined) return false;
    if (route.to !== 'manifest') return claim.host === undefined;
    return claim.embed === undefined && claim.view === undefined && claim.host?.name === route.spec.name && claim.host?.instanceId === route.slot.instanceId;
  }

  function redeemHandoff(route, req, res, edge, pageHeaders) {
    const refuse = () => reply(res, 403, 'This link has expired', 'Open the app from the AuraOS desktop.', { headers: pageHeaders });
    if (req.method !== 'GET') return refuse();
    let code, next;
    try {
      const params = new URL(req.url, 'http://h').searchParams;
      code = params.get('code');
      next = safeReturnPath(params.get('next'));
    } catch { return refuse(); }
    const entry = hostAuth().consumeCode(code, { aud: edge.origin, label: route.label });
    // Moving an iframe reloads its src, a code already spent. A browser that
    // still holds this host's cookie just continues to the page.
    if (!entry && next) {
      return appSession(route, req, edge).then((session) => {
        if (!session) return refuse();
        res.writeHead(303, { location: next, 'cache-control': 'no-store', 'referrer-policy': route.to === 'embed' ? EMBED_REFERRER_POLICY : 'no-referrer' });
        res.end();
      });
    }
    if (!entry || !route.record || !route.slot || !handoffFits(route, entry.claim)) return refuse();
    const location = safeReturnPath(entry.claim.returnPath);
    if (!location) return refuse();
    // D104: a view code is for an app's server, never a browser; it stands on its grant, not a login session.
    if (entry.claim.view && browserShaped(req.headers)) return refuse();
    // An app-embed code is for the browser that frames it: its login session AND its grant.
    const live = entry.claim.view
      ? viewSessionLive({ view: entry.claim.view, userId: entry.claim.userId }, route)
      : entry.claim.appEmbed
        ? appEmbedSessionLive({ appEmbed: entry.claim.appEmbed, sid: entry.claim.sid, userId: entry.claim.userId }, route)
        : route.svc.sessionLive(entry.claim.sid, entry.claim.userId);
    return live.then((live) => {
      if (!live) return refuse();
      const secure = edge.scheme === 'https';
      const { value, maxAgeSeconds } = hostAuth().sealCookie(entry);
      // An embed code signs in for its one session only, a view code for reads only, an app-embed code for one
      // consumer's frame, a manifest host for one instance, each under its own name.
      const name = route.to === 'manifest' ? appHostManifestCookieName(secure)
        : entry.claim.embed ? appHostEmbedCookieName(secure)
          : entry.claim.view ? appHostViewCookieName(secure)
            : entry.claim.appEmbed ? appHostAppEmbedCookieName(secure) : appHostCookieName(secure);
      // Host-only (no Domain): it never spills to the target's own label or a sibling. The app-embed cookie is
      // Strict: a top-level navigation from another site never carries the frame's authority (decision 12).
      res.writeHead(303, {
        location,
        'set-cookie': `${name}=${value}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly${secure ? '; Secure' : ''}; ${route.to === 'embed' ? 'SameSite=Strict' : 'SameSite=Lax'}`,
        'cache-control': 'no-store',
        // On an embed origin the redirected document keeps the consumer's origin as its Referer (the HTTP frame check).
        'referrer-policy': route.to === 'embed' ? EMBED_REFERRER_POLICY : 'no-referrer',
      });
      res.end();
    });
  }

  async function serveHostRequest(route, req, res, edge) {
    const url = String(req.url ?? '');
    const pageHeaders = {
      'content-security-policy': `frame-ancestors ${originOf(edge.scheme, route.base)}`,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    };
    const page = (status, title, body, opts = {}) => reply(res, status, title, body, { ...opts, headers: pageHeaders });
    // Absolute-form targets would hide the path from the reserved check.
    if (!url.startsWith('/')) return page(400, 'Bad request', 'This request can\'t be served.');
    const path = url.split(/[?#]/, 1)[0];
    if (path === AURA_RESERVED_PATHS.handoff) return redeemHandoff(route, req, res, edge, pageHeaders);

    // D104 (decision 12): an embed origin is a frame's only. A top-level visit (Fetch Metadata says `document`; on
    // plain HTTP a document without a frame Referer) gets a safe page, never the target with the frame's authority.
    if (route.to === 'embed') {
      let consumers = [];
      try {
        consumers = (await (await viewDecisions()).consumerLabels(route.embed, { appId: route.record.appId, installationId: route.record.installationId }))
          .map((l) => { const h = buildAppHost(l, route.base); return h ? originOf(edge.scheme, h) : null; }).filter(Boolean);
      } catch { consumers = []; }
      if (embedNavigationRefusal(req, edge.origin, consumers)) {
        return page(403, 'Shown only inside another app', 'This address shows an app inside the app that embeds it. Open the app from the AuraOS desktop instead.');
      }
    }
    const session = await appSession(route, req, edge);
    const stale = session ? null : staleViews.get(req);
    // D104: the reader of a revoked view is a server; it gets the reason, not the sign-in page.
    if (stale) return viewRefused(res, 'revoked', stale.view.by, route.record.appId);
    // D104: an embedded frame whose grant ended (and no other sign-in): say so, in the frame.
    if (!session && staleEmbeds.has(req)) {
      return page(403, 'No longer shown here', 'The owner no longer lets this app be shown inside the other app. Open it from the AuraOS desktop.');
    }
    if (!session) return page(401, 'Open this app from AuraOS', 'This address needs a sign-in from the AuraOS desktop.');
    if (!(await hostGate(route, req, 'app-hosts', req.method))) {
      return page(403, 'Request refused', 'This sign-in may not open this app.');
    }
    const policy = OWN_ORIGIN_ONLY_APPS.has(route.record.appId) ? 'own-origin' : 'app';
    if (browserBoundaryError(req, { policy, origin: edge.origin, path })) {
      return page(403, 'Request refused', 'This request came from another origin.');
    }
    if (session.embed && !embedRequestAllowed(req, url, path, session.embed)) {
      return page(403, 'Request refused', 'This sign-in shows one embedded session only.');
    }
    if (session.view) {
      const code = browserShaped(req.headers) ? 'server-only' : viewRequestRefusal(req, url, path);
      if (code) return viewRefused(res, code, session.view.by, route.record.appId);
    }

    // An app's lifecycle routes are the kernel runner's alone.
    if (lifecycleRequestPath(url) !== null) return page(404, 'Not found', 'This path is reserved by AuraOS.');

    if (isAuraReservedPath(url)) {
      if (path === AURA_RESERVED_PATHS.runtime) return serveAppRuntime(req, res, { record: route.record, slot: route.slot });
      if (path.startsWith(AURA_RESERVED_PATHS.os)) {
        // M1: a gateway stream opened on a delegated session (embed, view) ends with its grant too.
        if (session.appEmbed || session.view) {
          const unfollowGw = await followGrant(session, route, () => res.destroy());
          if (res.destroyed) unfollowGw(); else res.once('close', unfollowGw);
        }
        return handleAppGateway(req, res, { record: route.record, slot: route.slot, session, services: route.svc });
      }
      return page(404, 'Not found', 'This path is reserved by AuraOS.');
    }

    const t = await slotTarget(route);
    if (t.missing) return page(404, 'No app here', 'This app has no page at this address.');
    if (t.notReady) return page(503, `${t.appName} is not ready`, 'No running instance holds this address. Open the app again from the AuraOS desktop.');
    if (t.starting) return page(503, `Starting ${t.appName}…`, 'This page reloads by itself when it is up.', { refresh: 2 });
    // D69: a session host's live target may be newer than the slot the gate saw (a cold start): decide again on it.
    if (SESSION_HOST_APPS.has(t.appId) && !(await hostGate(route, req, 'app-hosts', req.method, t))) {
      return page(403, 'Request refused', 'This Terminal belongs to another user.');
    }
    const headers = appRequestHeaders(req, 'app-hosts-http');
    for (const [k, v] of Object.entries({ ...forwardedHeaders(req, edge), ...identityHeaders(t), ...activityHeaders(req.url, t.instanceId), [APP_HOST_ROUTE_HEADER]: 'host' })) headers.push(k, v);
    const ownerSsr = await ownerSsrHeader(route, req, session, t);
    if (ownerSsr) headers.push(OWNER_SSR_HEADER, ownerSsr);
    // D89 B4: to an owner-agent app, the shell's relay claim (the session's user), bound to this call.
    // Never on a D104 view read (like the owner claim): it carries no login session.
    const relay = session.view || session.appEmbed ? null : relayClaimOf({ appId: t.appId, instanceId: t.instanceId, method: req.method, path: url, session });
    if (relay) {
      headers.push(RELAY_CLAIM_HEADER, relay);
      // P2 (D112): the note lives exactly as long as this call (the response finished, or the connection went).
      res.once('close', () => releaseRelayOf(relay));
    }
    // D104 apps.embed: the target sees that it is framed, and by whom; a stream ends with the grant.
    if (session.appEmbed) {
      headers.push(ACCESS_HEADER, 'embed', ACCESS_BY_HEADER, session.appEmbed.by);
      const unfollow = await followGrant(session, route, () => res.destroy());
      if (res.destroyed) unfollow(); else res.once('close', unfollow);
    }
    // D104: the target sees that this is a delegated read, and by whom, so its server can refuse a route.
    if (session.view) {
      headers.push(ACCESS_HEADER, 'view', ACCESS_BY_HEADER, session.view.by);
      const cap = setTimeout(() => res.destroy(), VIEW_RESPONSE_MAX_MS);
      cap.unref?.();
      res.once('close', () => clearTimeout(cap));
    }
    const { ancestors, embedders } = await frameAncestors(route, edge, session, url, req.headers['sec-fetch-dest']);
    // The embed document still needs the grant its code was issued under.
    if (session.embed && path === '/' && embedders === 0) return page(403, 'Request refused', 'This embedded session is no longer granted.');
    // An embed origin: the app's own Set-Cookie stays host-only there (no Domain spill to its label or siblings),
    // and the Referrer-Policy keeps the frame's navigations recognisable (embedNavigationRefusal).
    const embedOpts = route.to === 'embed' ? { hostOnly: true, referrerPolicy: EMBED_REFERRER_POLICY } : undefined;
    pipeHttp(route.label, t, req, res, headers, (raw) => appResponseHeaders(raw, ancestors, embedOpts));
  }

  async function serveHostUpgrade(route, req, socket, head, edge) {
    let reported = false;
    const reportUpgrade = (status) => {
      if (reported) return;
      reported = true;
      reportSurface({ subject: 'app-hosts', method: 'UPGRADE', identity: hostIdentity(route, req), appId: route.record.appId, status });
    };
    const fail = (status, text) => {
      reportUpgrade(status);
      try { socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch { /* gone */ }
    };
    socket.on('error', () => {});
    const url = String(req.url ?? '');
    const mux = url.split(/[?#]/, 1)[0] === `${AURA_RESERVED_PATHS.os}sse-mux`;
    if (!url.startsWith('/') || (!mux && isAuraReservedPath(url)) || lifecycleRequestPath(url) !== null) return fail(404, 'Not Found');
    if (req.headers.origin !== edge.origin) return fail(403, 'Forbidden');
    let t;
    let session;
    try {
      session = await appSession(route, req, edge);
      if (!session) return fail(401, 'Unauthorized');
      if (mux && session.embed) return fail(403, 'Forbidden');
      // D104: a view cookie reads; it never opens a socket.
      if (session.view) return fail(403, 'Forbidden');
      if (!(await hostGate(route, req, mux ? 'sse-mux' : 'app-hosts', 'UPGRADE'))) {
        return fail(403, 'Forbidden');
      }
      if (mux) {
        reportUpgrade(0);   // the gateway answers the handshake
        // D104: an embedded frame's event mux ends with its grant too.
        const unfollowMux = await followGrant(session, route, () => socket.destroy());
        if (socket.destroyed) unfollowMux(); else socket.once('close', unfollowMux);
        return await handleAppGatewayUpgrade(req, socket, head, { record: route.record, slot: route.slot, session });
      }
      // An embedded page's socket (5.16) needs the embed grant its frame needed,
      // so revoking the grant also ends every reconnect. It attaches only to
      // the session the grant names, and a restricted cookie to nothing else.
      const params = new URL(url, 'http://h').searchParams;
      if (session.embed && (url.split(/[?#]/, 1)[0] !== '/ws' || !namesEmbed(params, session.embed))) {
        return fail(403, 'Forbidden');
      }
      if (params.get('embed') === '1') {
        if (params.get('_aura_session') !== params.get('session')) return fail(403, 'Forbidden');
        const { embedders } = await frameAncestors(route, edge, session, url);
        if (embedders === 0) return fail(403, 'Forbidden');
      }
      t = await slotTarget(route);
    } catch { return fail(503, 'Service Unavailable'); }
    if (t.missing) return fail(404, 'Not Found');
    if (t.starting || t.notReady) return fail(503, 'Service Unavailable');
    if (SESSION_HOST_APPS.has(t.appId) && !(await hostGate(route, req, 'app-hosts', 'UPGRADE', t))) return fail(403, 'Forbidden');
    const extra = { ...forwardedHeaders(req, edge), ...identityHeaders(t), ...activityHeaders(req.url, t.instanceId), [APP_HOST_ROUTE_HEADER]: 'host' };
    // D89 B4: the Terminal's PTY on its App Host gets the shell's relay claim for this upgrade.
    // M3: never on a delegated session (embed, view): the relay claim is the owner's own authority.
    const relay = session.view || session.appEmbed ? null : relayClaimOf({ appId: t.appId, instanceId: t.instanceId, method: req.method, path: url, session });
    if (relay) {
      extra[RELAY_CLAIM_HEADER] = relay;
      // P2 (D112): the note lives as long as this socket.
      socket.once('close', () => releaseRelayOf(relay));
    }
    const raw = appRequestHeaders(req, 'app-hosts-upgrade', { keepUpgrade: true });
    const lines = [`${req.method} ${url} HTTP/${req.httpVersion}`];
    for (let i = 0; i + 1 < raw.length; i += 2) lines.push(`${raw[i]}: ${raw[i + 1]}`);
    for (const [k, v] of Object.entries(extra)) lines.push(`${k}: ${v}`);
    pipeUpgrade(route.label, t, socket, head, lines, reportUpgrade, fail);
    // M4: the socket (the Terminal PTY among them) ends with the session it opened on.
    const unfollow = followIdentity(hostIdentity(route, req), () => socket.destroy());
    socket.once('close', unfollow);
    // D104 apps.embed: and an embedded frame's socket with the grant it opened under (revoke closes it).
    const unfollowGrant = await followGrant(session, route, () => socket.destroy());
    if (socket.destroyed) unfollowGrant(); else socket.once('close', unfollowGrant);
  }

  /** Who may frame a manifest host: itself, the shell, and the page of the app it belongs to. */
  function manifestAncestors(route, edge) {
    const ancestors = ["'self'", originOf(edge.scheme, route.base)];
    const appHost = route.slot ? buildAppHost(route.slot.label, route.base) : null;
    if (appHost) ancestors.push(originOf(edge.scheme, appHost));
    return ancestors;
  }

  async function serveManifestRequest(route, req, res, edge) {
    const url = String(req.url ?? '');
    const pageHeaders = {
      'content-security-policy': `frame-ancestors ${manifestAncestors(route, edge).join(' ')}`,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    };
    const page = (status, title, body, opts = {}) => reply(res, status, title, body, { ...opts, headers: pageHeaders });
    if (!url.startsWith('/')) return page(400, 'Bad request', 'This request can\'t be served.');
    const path = url.split(/[?#]/, 1)[0];
    if (path === AURA_RESERVED_PATHS.handoff) return redeemHandoff(route, req, res, edge, pageHeaders);
    if (!route.slot) return page(503, `${route.appName} is not running`, 'Open the app again from the AuraOS desktop.');

    const session = await appSession(route, req, edge);
    if (!session) return page(401, 'Open this app from AuraOS', 'This address needs a sign-in from its app on the AuraOS desktop.');
    // I.2 (D82): the same gate as the app's own host, so a member reaches only its own instance's hosts;
    // and the manifest host sign-in policy (owner only for the alpha, manifest-hosts.mjs).
    if (!manifestHostSignInAllowed(verifiedSessions.get(req)?.role) || !(await hostGate(route, req, 'app-hosts', req.method))) {
      return page(403, 'Request refused', 'This sign-in may not open this app.');
    }
    if (browserBoundaryError(req, { policy: 'app', origin: edge.origin, path })) {
      return page(403, 'Request refused', 'This request came from another origin.');
    }
    // No gateway, runtime or lifecycle route on a manifest host: it is not the app.
    if (isAuraReservedPath(url) || lifecycleRequestPath(url) !== null) return page(404, 'Not found', 'This path is reserved by AuraOS.');

    const t = manifestTarget(route);
    if (t?.refused) return page(404, 'No app here', 'This host names a port its app may not serve.');
    if (!t) return page(503, `Starting ${route.appName}…`, 'This page reloads by itself when it is up.', { refresh: 2 });
    const headers = appRequestHeaders(req, 'app-hosts-http');
    for (const [k, v] of Object.entries(manifestExtraHeaders(req, edge, t))) headers.push(k, v);
    const ancestors = manifestAncestors(route, edge);
    pipeHttp(route.label, t, req, res, headers, (raw) => appResponseHeaders(raw, ancestors, { hostOnly: true }));
  }

  async function serveManifestUpgrade(route, req, socket, head, edge) {
    let reported = false;
    const reportUpgrade = (status) => {
      if (reported) return;
      reported = true;
      reportSurface({ subject: 'app-hosts', method: 'UPGRADE', identity: hostIdentity(route, req), appId: route.appId, status });
    };
    const fail = (status, text) => {
      reportUpgrade(status);
      try { socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch { /* gone */ }
    };
    socket.on('error', () => {});
    const url = String(req.url ?? '');
    // Not even the gateway's mux: a manifest host has no `/_aura/*`.
    if (!url.startsWith('/') || isAuraReservedPath(url) || lifecycleRequestPath(url) !== null) return fail(404, 'Not Found');
    if (req.headers.origin !== edge.origin) return fail(403, 'Forbidden');
    let t;
    try {
      const session = await appSession(route, req, edge);
      if (!session) return fail(401, 'Unauthorized');
      if (!manifestHostSignInAllowed(verifiedSessions.get(req)?.role) || !(await hostGate(route, req, 'app-hosts', 'UPGRADE'))) {
        return fail(403, 'Forbidden');
      }
      t = manifestTarget(route);
    } catch { return fail(503, 'Service Unavailable'); }
    if (t?.refused) return fail(404, 'Not Found');
    if (!t) return fail(503, 'Service Unavailable');
    const raw = appRequestHeaders(req, 'app-hosts-upgrade', { keepUpgrade: true });
    const lines = [`${req.method} ${url} HTTP/${req.httpVersion}`];
    for (let i = 0; i + 1 < raw.length; i += 2) lines.push(`${raw[i]}: ${raw[i + 1]}`);
    for (const [k, v] of Object.entries(manifestExtraHeaders(req, edge, t))) lines.push(`${k}: ${v}`);
    pipeUpgrade(route.label, t, socket, head, lines, reportUpgrade, fail);
    // The socket ends with the sign-in it opened on (M4).
    const unfollow = followIdentity(hostIdentity(route, req), () => socket.destroy());
    socket.once('close', unfollow);
  }

  function refuse(event, target, status, title, body, opts = {}) {
    if (event === 'request') return reply(target, status, title, body, opts);
    target.on('error', () => {});
    try { target.end(`HTTP/1.1 ${status} ${title}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch { /* gone */ }
    return undefined;
  }

  async function routeLabeled(host, event, req, rest) {
    const target = rest[0];
    try {
      const route = await decide(host);
      if (route.to === 'gone') return refuse(event, target, 410, 'Gone', 'This app was removed, and its address is not used again.');
      // An App Host name no app uses is never the desktop, nor its API.
      if (route.to === 'missing') return refuse(event, target, 404, 'Not Found', 'No app uses this address.');
      const edge = requestEdge(req, env);
      const manifest = route.to === 'manifest';
      if (event === 'request') {
        const method = req.method;
        target.once('close', () => reportSurface({
          subject: 'app-hosts', method, identity: hostIdentity(route, req), appId: manifest ? route.appId : route.record.appId,
          status: target.headersSent ? target.statusCode : 0,
        }));
        await (manifest ? serveManifestRequest : serveHostRequest)(route, req, target, edge);
      }
      else await (manifest ? serveManifestUpgrade : serveHostUpgrade)(route, req, target, rest[1], edge);
    } catch (err) {
      log('route-failed', err?.name ?? 'error');
      if (event === 'request' && target.headersSent) { target.destroy(); return; }
      refuse(event, target, 503, 'Service Unavailable', 'AuraOS could not check this address. This page reloads by itself.', { refresh: 3 });
    }
  }

  /**
   * Put the router in front of `server`: claimed `request`/`upgrade` events
   * are handled here and never emitted to the server's other listeners.
   */
  function attach(server) {
    if (server.__auraAppHosts) return;
    server.__auraAppHosts = true;
    const emit = server.emit;
    server.emit = function (event, req, ...rest) {
      if (event === 'request' || event === 'upgrade') {
        const passOn = () => {
          // D40: no other site may write to the shell or open its sockets.
          if (browserBoundaryError(req, { policy: 'shell', origin: (o) => isShellOrigin(o, req), upgrade: event === 'upgrade' })) {
            countSurfaceEvent('shell-origin');
            log('cross-origin', req.method, String(req.url ?? '').split('?', 1)[0]);
            refuse(event, rest[0], 403, 'Forbidden', 'This request came from another site.');
            return true;
          }
          // One credential per slot: a repeated Authorization or X-Aura-Authorization is refused, never guessed.
          if (duplicateCredentialHeaders(req.rawHeaders)) {
            log('duplicate-credential', req.method, String(req.url ?? '').split('?', 1)[0]);
            refuse(event, rest[0], 400, 'Bad Request', 'Send Authorization and X-Aura-Authorization at most once each.');
            return true;
          }
          if (event === 'request') observeHttpSurface(req, rest[0]);
          // Vite's dev server serves source outside Astro's middleware: it waits for the surface gate.
          if (event === 'request' && gatedHttpSurface(req)) {
            const target = rest[0];
            void surfaceGate({ subject: 'vite-dev-server', method: req.method, identity: requestIdentity(req) })
              .then((ok) => (ok ? emit.call(this, event, req, ...rest) : refuse(event, target, 403, 'Forbidden', 'Sign in on the desktop first.')))
              .catch(() => refuse(event, target, 503, 'Service Unavailable', 'AuraOS could not check this request.'));
            return true;
          }
          return emit.call(this, event, req, ...rest);
        };
        const edge = requestEdge(req, env);
        // A Host `new URL()` rejects throws further in (the Vite dev server
        // builds the request URL from it) and the request is never answered.
        if (!hostParses(req.headers.host) || !hostParses(edge.host)) {
          countSurfaceEvent('shell-listener');
          log('unparseable-host');
          refuse(event, rest[0], 400, 'Bad Request', 'This address can\'t be read.');
          return true;
        }
        const host = classifyHost(edge.host);
        // DNS rebinding: a custom domain this AuraOS was not told about.
        if (host.kind !== 'unknown' && !hostListed(host, env)) {
          countSurfaceEvent('shell-listener');
          log('unlisted-host', host.kind);
          if (hostPolicy(env) === 'enforce') {
            refuse(event, rest[0], 400, 'Bad Request', 'This address is not one of this AuraOS\'s addresses (AURA_DESKTOP_HOSTS).');
            return true;
          }
        }
        if (host.kind === 'app' && event === 'request' && String(req.url ?? '').split(/[?#]/, 1)[0] === AURA_RESERVED_PATHS.hostProbe) {
          answerHostProbe(req, rest[0], host, edge);
          return true;
        }
        if (host.kind === 'app') {
          void routeLabeled(host, event, req, rest);
          return true;
        }
        // App Host shaped on a base that carries none: never the desktop, nor its API.
        if (parseAppHost(String(req.headers.host ?? ''))) {
          refuse(event, rest[0], 404, 'Not Found', 'No app uses this address.');
          return true;
        }
        if (host.kind === 'unknown') {
          countSurfaceEvent('shell-listener');
          log('unknown-host', host.reason);
          if (hostPolicy(env) === 'enforce') {
            refuse(event, rest[0], 400, 'Bad Request', 'This address is not served here.');
            return true;
          }
        }
        return passOn();
      }
      return emit.call(this, event, req, ...rest);
    };
    void load().catch(() => {});   // warm the app list; the shell may still be booting
  }

  return { attach };
}
