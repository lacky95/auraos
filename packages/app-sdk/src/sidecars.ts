/**
 * `@aura/app-sdk/sidecars`: a "bring-your-own-runtime" app's controller for
 * the foreign images it runs next to itself.
 *
 * The OS runs the images: each service is a manifest `services[]` TEMPLATE
 * that the OS spawns, adopts and removes (`osSidecars()`, permission
 * `sidecars.spawn`). The app needs no docker tool and never sees the Docker
 * socket. This module adds what such an app needs around that:
 *   • `ensureAll()`: spawn (or adopt) every declared service through the OS,
 *     sending a service's `env` and `tools` with the spawn and waiting for its
 *     `readiness` when it declares one;
 *   • the AuraOS lifecycle contract on `$APP_PORT` (health answers at once,
 *     the services start in the background, teardown on onDestroy);
 *   • a streaming reverse proxy (HTTP + WebSocket upgrade) for the service
 *     marked `proxyDashboard`, with pluggable auth and a "starting…" page.
 *
 * Phase 6b (6B.SDK, D100): the direct-Docker mode (`mode: 'docker' | 'auto'`,
 * the SDK running `docker run` through the socket, `onSeed`, the volume and
 * toolchain options) is removed; the OS path is the only one. A first start
 * takes over the same-name container the app ran itself before (`takeover`).
 * Every app that used the docker mode is migrated: io.lakner.trilium 0.2.1 and
 * io.lakner.steelaibrowser 0.1.3 (0.0.60, option C).
 *
 * Dependency-free (node built-ins and the OS client) so it runs unchanged in
 * an Astro app, a raw Node app, or anything else. Server-side only.
 */

import http from 'node:http';
import net from 'node:net';
import { osSidecars, OsSidecarError, type OsSidecar, type OsSidecarsClient } from './os-sidecars.js';
import { OsError } from './errors.js';
import { APP_HOST_ROUTE_HEADER } from './hostRules.js';
import { AURA_RUNTIME_LOADER_JS, appHostAssetLocation } from './runtime/loader.js';
import { LIFECYCLE_REFUSAL, LIFECYCLE_TOKEN_HEADER, lifecycleRequestRefused } from './runtime/lifecycle-guard.js';

// The OS client lives in its own module; re-export it so
// `@aura/app-sdk/sidecars` is the one import for both.
export * from './os-sidecars.js';

/**
 * One service: the manifest `services[]` entry it names (pass the app's raw
 * manifest `services`). The OS reads the template itself; the SDK uses only
 * the fields below, and any other manifest field passes through unread.
 */
export interface ServiceSpec {
  /** The template name (manifest `services[].name`). */
  name: string;
  image: string;
  port?: number;
  /** The service the controller reverse-proxies (one per app). */
  proxyDashboard?: boolean;
  /**
   * Sent with the spawn and merged by the OS over the template's own env (the
   * request wins): runtime values such as a port the app only knows at start.
   * An unchanged env keeps the spec (the OS adopts the running sidecar); a
   * changed one recreates it.
   */
  env?: Record<string, string>;
  /**
   * Initial tool grants of this sidecar's own `/aura/my-tools`, sent as the
   * spawn's `tools` (capped by the OS at the app's `tools[]`; needs
   * `sidecars.tools` and a template that declares `tools`).
   */
  tools?: string[];
  /** The OS answers the spawn once the service answers HTTP below 500 at `path`. */
  readiness?: { path?: string; timeoutMs?: number };
  /** Every other manifest field (volumes, seed, inheritHome, …): the OS's, not read here. */
  [field: string]: unknown;
}

/** Auth hook for the proxied dashboard (e.g. cookie/session injection). */
export interface SidecarAuth {
  /** Headers to inject on every proxied request (HTTP + WS). May be async. */
  headers(): Record<string, string> | Promise<Record<string, string>>;
  /** True when an upstream response means "not authenticated". */
  isAuthBounce?(statusCode: number, location: string): boolean;
  /** Re-establish auth (called once, then the GET request is retried). */
  reauth?(): Promise<void>;
}

/**
 * Who runs the containers: the OS, always (6B.SDK). `'os'` stays accepted so
 * apps that name it keep working; `'docker'` and `'auto'` are refused
 * (`invalid-option`): the direct-Docker mode is removed.
 */
export type SidecarMode = 'os';

export interface SidecarOptions {
  appId: string;
  instanceId: string;
  /** `'os'`, the default and the only mode. See SidecarMode. */
  mode?: SidecarMode;
  /** Port the controller listens on ($APP_PORT). */
  appPort: number;
  services: ServiceSpec[];
  /**
   * Value sent as `X-Forwarded-Prefix` on requests that arrive through the
   * machine path, so a subpath-aware upstream (Starlette/FastAPI root_path,
   * many dashboards) emits URLs that work for that caller. Defaults to the
   * machine path `/api/proxy/<instanceId>` (no trailing slash). Requests from
   * the app's App Host get none: it serves the app from `/`. Set '' to disable.
   */
  forwardedPrefix?: string;
  auth?: SidecarAuth;
  /** Structured log sink; defaults to console. */
  log?(msg: string): void;
}

/**
 * The controller's state. On the OS path: init → starting → ready, or error
 * (the OS's refusal or failure, in `detail`). `pulling`, `seeding` and
 * `image-missing` were the docker mode's and no longer occur (kept in the
 * type so apps that compare against them still compile).
 */
export type SidecarPhase =
  | 'init' | 'pulling' | 'seeding' | 'starting' | 'ready' | 'image-missing' | 'error';

// ── Deprecated exports of the removed docker mode (6B.SDK; owner 2026-11-29) ──
// Part of the published `./sidecars` surface, so they stay, deprecated, with
// no Docker behind them: the OS places sidecars now.

/**
 * Where the removed docker mode put a sidecar volume by default, as a path
 * inside the app-data volume. A pure function, unchanged.
 * @deprecated The OS places sidecar volumes (manifest `services[].volumes`); nothing in the SDK uses this.
 */
export function defaultSidecarSubpath(appDataSubpath: string, service: string, volume: string): string {
  return `${appDataSubpath}/.sidecars/${service}/${volume}`;
}

/**
 * The volume and subpath behind this app's own `/home/aura`, or undefined
 * when it can't be told. It can't be told any more: the SDK has no Docker
 * socket to ask (6B.SDK), so this always answers undefined, which its
 * callers already had to handle.
 * @deprecated Use a template's `inheritHome` (manifest `services[]`); the OS mounts the home.
 */
export function discoverHomeMount(_instanceId: string): { volume: string; subpath?: string } | undefined {
  return undefined;
}

/**
 * The app's data dir as a path inside the app-data volume, or undefined when
 * it can't be told. It can't be told any more: the SDK has no Docker socket
 * to ask (6B.SDK), so this always answers undefined, which its callers
 * already had to handle.
 * @deprecated Read `AURA_APP_DATA_SUBPATH` where the OS exports it; the OS places sidecar data.
 */
export function discoverAppDataSubpath(_instanceId: string): string | undefined {
  return undefined;
}

/**
 * The `run` of the removed docker mode's `onSeed` callback (a throwaway
 * helper container). A type only: `onSeed` is refused.
 * @deprecated Use the template's `services[].seed`.
 */
export type HelperRun = (args: string[], stdin?: Buffer | string) => Promise<void>;

/** Options of the removed direct-Docker mode: refused by name, never ignored. */
const REMOVED_OPTIONS = ['onSeed', 'volumePrefix', 'helperImage', 'appDataVolume', 'appDataSubpath', 'workspaceRoot', 'nodeModulesVolume', 'network', 'permissions'] as const;

/**
 * A host name that never resolves (RFC 6761 `.invalid`): what `containerName`
 * answers before the OS has named the sidecar, so a request made too early
 * fails like an unreachable upstream instead of reaching something else.
 */
const NOT_STARTED_HOST = (name: string) => `${name}.not-started.invalid`;

export class SidecarHost {
  readonly opts: SidecarOptions;
  phase: SidecarPhase = 'init';
  detail = '';
  /** Always 'os' (6B.SDK). */
  readonly mode: 'os' = 'os';
  private ensuring: Promise<void> | null = null;
  private os: OsSidecarsClient | null = null;
  /** The DNS name the OS reported for each service (spawn, get). */
  private readonly hosts = new Map<string, string>();
  private readonly forwardedPrefix: string;

  constructor(options: SidecarOptions) {
    const wanted = (options as { mode?: string }).mode;
    if (wanted !== undefined && wanted !== 'os') {
      throw new OsError(0, 'invalid-option', `createSidecars: mode '${wanted}' is removed (Phase 6b): the OS runs every sidecar. Pass mode: 'os' (or nothing), declare the services in the manifest services[] and add the permission sidecars.spawn`);
    }
    const removed = REMOVED_OPTIONS.filter((k) => (options as unknown as Record<string, unknown>)[k] !== undefined);
    if (removed.includes('onSeed')) {
      throw new OsError(0, 'invalid-option', 'createSidecars: onSeed is removed with the docker mode: the OS seeds from services[].seed (a one-shot command in the service image)');
    }
    if (removed.length) {
      throw new OsError(0, 'invalid-option', `createSidecars: ${removed.join(', ')} ${removed.length > 1 ? 'are' : 'is'} removed with the docker mode: the OS places a service's volumes, tools and network from its services[] template`);
    }
    this.opts = options;
    // Default the prefix to the machine path so a subpath-aware dashboard emits
    // prefixed URLs to machine callers. `?? ` (not `||`) so callers can pass ''
    // to opt out.
    this.forwardedPrefix = options.forwardedPrefix ?? `/api/proxy/${options.instanceId}`;
  }

  /** The OS client, created on first use. */
  private osClient(): OsSidecarsClient {
    this.os ??= osSidecars({ instanceId: this.opts.instanceId });
    return this.os;
  }

  private log(msg: string): void { (this.opts.log ?? ((m: string) => console.log(m)))(`[sidecars] ${msg}`); }
  private setPhase(p: SidecarPhase, detail = ''): void { this.phase = p; this.detail = detail; this.log(`→ ${p}${detail ? ` (${detail})` : ''}`); }
  private learn(name: string, sc: OsSidecar | null | undefined): void { if (sc?.host) this.hosts.set(name, sc.host); }

  /**
   * The service's DNS name, as the OS reported it (`http://${containerName(n)}:${port}`).
   * Before the OS named it (no `ensureAll` or `isRunning` yet) a name that
   * never resolves: the request fails like an unreachable upstream.
   */
  containerName(name: string): string { return this.hosts.get(name) ?? NOT_STARTED_HOST(name); }

  dashboard(): ServiceSpec | undefined { return this.opts.services.find((s) => s.proxyDashboard); }

  async isRunning(name: string): Promise<boolean> {
    const sc = await this.osClient().get(name);
    this.learn(name, sc);
    return sc?.state === 'running';
  }

  private async remove(name: string): Promise<void> {
    try { await this.osClient().remove(name); }
    catch (e) { if (!(e instanceof OsSidecarError && e.status === 404)) throw e; }
    this.hosts.delete(name);
  }

  /** Ensure every declared service is running (idempotent). */
  ensureAll(): Promise<void> {
    if (this.ensuring) return this.ensuring;
    this.ensuring = (async () => {
      for (const svc of this.opts.services) await this.ensure(svc);
    })()
      .catch((e: unknown) => { this.setPhase('error', (e as Error)?.message ?? String(e)); })
      .finally(() => { this.ensuring = null; });
    return this.ensuring;
  }

  /**
   * Ask the OS to run the service as its template. The OS adopts a sidecar
   * whose spec is unchanged and recreates one whose spec changed, so an
   * edited services[] entry (or a changed runtime `env`) takes effect on the
   * next ensure.
   */
  private async ensure(svc: ServiceSpec): Promise<void> {
    this.setPhase('starting', `${svc.name} (OS-managed)`);
    // takeover: a same-name container this app ran itself (the removed docker
    // mode) is replaced instead of answering 409; the OS only ever takes over
    // containers of this very instance.
    const { created, sidecar } = await this.osClient().spawn({
      template: svc.name,
      takeover: true,
      // The OS caps them at the app's tools[] and needs sidecars.tools.
      ...(svc.tools?.length ? { tools: svc.tools } : {}),
      // Runtime values: the OS merges them over the template's env (the request wins).
      ...(svc.env && Object.keys(svc.env).length ? { env: svc.env } : {}),
      // readiness: the OS answers once the service answers.
      ...(svc.readiness ? { wait: { ready: true } } : {}),
    });
    this.learn(svc.name, sidecar);
    this.setPhase(svc.readiness ? 'ready' : 'starting', `${svc.name} ${created ? 'started' : 'already running'}`);
    this.log(`${sidecar.containerName} ${created ? 'started' : 'adopted'} by the OS (image=${sidecar.image})`);
  }

  /** Remove every sidecar this app declared. Call on onDestroy. */
  async teardownAll(): Promise<void> {
    await Promise.allSettled(this.opts.services.map((s) => this.remove(s.name)));
    this.log('sidecars torn down');
  }

  // ── HTTP controller ────────────────────────────────────────────────────

  /**
   * Build (and optionally start) the controller HTTP server: serves the
   * AuraOS lifecycle contract + /api/status on $APP_PORT and reverse-proxies
   * the `proxyDashboard` service. Health answers immediately; sidecars start in
   * the background so a slow first-run image pull can't blow the OS's 60s
   * health window.
   */
  createServer(): http.Server {
    const dash = this.dashboard();
    const dashPort = dash?.port;
    // Asked per request: the OS names the sidecar once it runs (containerName).
    const dashHost = (): string | null => (dash ? this.containerName(dash.name) : null);

    const stamp = (res: http.ServerResponse) => {
      res.setHeader('X-Aura-App-Id', this.opts.appId);
      res.setHeader('X-Aura-Instance-Id', this.opts.instanceId);
    };
    const json = (res: http.ServerResponse, status: number, body: unknown) => {
      stamp(res); res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body));
    };

    const handleLifecycle = (req: http.IncomingMessage, res: http.ServerResponse, url: string): boolean => {
      // The shared pre-handler check: no hook (nor anything forwarded under
      // /api/lifecycle) runs without the kernel's lifecycle token.
      if (lifecycleRequestRefused(url, req.headers[LIFECYCLE_TOKEN_HEADER])) {
        req.resume();
        json(res, 401, LIFECYCLE_REFUSAL);
        return true;
      }
      if (req.method === 'GET' && url === '/api/lifecycle/health') {
        json(res, 200, { ok: true, appId: this.opts.appId, instanceId: this.opts.instanceId, runtime: this.phase });
        return true;
      }
      if (req.method === 'GET' && url === '/api/status') {
        json(res, 200, { appId: this.opts.appId, instanceId: this.opts.instanceId, runtime: this.phase, detail: this.detail, services: this.opts.services.map((s) => ({ name: s.name, image: s.image })) });
        return true;
      }
      if (req.method === 'POST' && url === '/api/lifecycle/onStart') { json(res, 200, { ok: true }); void this.ensureAll(); return true; }
      if (req.method === 'POST' && url === '/api/lifecycle/onDestroy') { json(res, 200, { ok: true }); this.teardownAll().catch(() => undefined); return true; }
      if (req.method === 'POST' && /^\/api\/lifecycle\/(onCreate|onResume|onPause|onStop)$/.test(url)) { json(res, 200, { ok: true }); return true; }
      return false;
    };

    const interstitial = (res: http.ServerResponse, status: number) => {
      stamp(res);
      const refresh = this.phase === 'error' ? '' : '<meta http-equiv="refresh" content="4">';
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`<!doctype html><html><head><meta charset="utf-8">${refresh}<script>${AURA_RUNTIME_LOADER_JS}</script><link rel="stylesheet" href="/api/os/theme.css">
<style>html,body{margin:0;height:100%;background:var(--aura-color-bg,#0a0a0a);color:var(--aura-color-text,#ccffcc);font-family:var(--aura-font-mono,monospace);display:flex;align-items:center;justify-content:center;flex-direction:column;gap:14px;text-align:center;padding:24px}h1{color:var(--aura-color-primary,#00ff41)}p{color:var(--aura-color-text-dim,#557755);max-width:520px}</style></head>
<body><h1>${this.opts.appId}</h1><p>Runtime status: <b>${this.phase}</b>${this.detail ? ` — ${this.detail}` : ''}</p></body></html>`);
    };

    const forward = async (req: http.IncomingMessage, res: http.ServerResponse, allowRetry: boolean): Promise<void> => {
      const target = dashHost()!;
      const headers: http.OutgoingHttpHeaders = { ...req.headers, host: `${target}:${dashPort}` };
      // The App Host serves from `/`; only the machine path (/api/proxy/<id>) has a prefix.
      if (this.forwardedPrefix && req.headers[APP_HOST_ROUTE_HEADER] !== 'host') headers['x-forwarded-prefix'] = this.forwardedPrefix;
      if (this.opts.auth) Object.assign(headers, await this.opts.auth.headers());
      const upstream = http.request({ hostname: target, port: dashPort!, method: req.method, path: req.url, headers }, (upRes) => {
        const loc = (upRes.headers.location as string) || '';
        if (allowRetry && this.opts.auth?.isAuthBounce?.(upRes.statusCode ?? 0, loc) && this.opts.auth.reauth) {
          upRes.resume();
          this.opts.auth.reauth().then(() => forward(req, res, false)).catch(() => interstitial(res, 502));
          return;
        }
        if ((upRes.statusCode ?? 500) < 400 && this.phase !== 'ready') this.setPhase('ready', 'dashboard serving');
        stamp(res);
        for (const [k, v] of Object.entries(upRes.headers)) if (v !== undefined) res.setHeader(k, v as string | string[]);
        res.writeHead(upRes.statusCode || 502); upRes.pipe(res);
      });
      upstream.on('error', () => { if (!res.headersSent) interstitial(res, this.phase === 'ready' ? 502 : 503); else res.destroy(); });
      req.pipe(upstream);
    };

    const server = http.createServer((req, res) => {
      const url = req.url || '/';
      if (handleLifecycle(req, res, url)) return;
      const assetLocation = appHostAssetLocation(req.headers[APP_HOST_ROUTE_HEADER], url);
      if (assetLocation) {
        res.writeHead(307, { location: assetLocation, 'cache-control': 'no-store' });
        res.end();
        return;
      }
      if (!dash) { interstitial(res, 503); return; }
      forward(req, res, req.method === 'GET').catch(() => { if (!res.headersSent) interstitial(res, 503); });
    });

    // WebSocket upgrades → pipe raw to the dashboard, injecting the same auth.
    server.on('upgrade', (req, sock, head) => {
      if (!dash || lifecycleRequestRefused(req.url || '/', req.headers[LIFECYCLE_TOKEN_HEADER])) { sock.destroy(); return; }
      void (async () => {
        const target = dashHost()!;
        const headers: http.OutgoingHttpHeaders = { ...req.headers, host: `${target}:${dashPort}` };
        // The App Host serves from `/`; only the machine path has a prefix.
        if (this.forwardedPrefix && req.headers[APP_HOST_ROUTE_HEADER] !== 'host') headers['x-forwarded-prefix'] = this.forwardedPrefix;
        if (this.opts.auth) Object.assign(headers, await this.opts.auth.headers());
        const lines = [`${req.method} ${req.url} HTTP/1.1`];
        for (const [k, v] of Object.entries(headers)) {
          if (Array.isArray(v)) v.forEach((vv) => lines.push(`${k}: ${vv}`));
          else if (v !== undefined) lines.push(`${k}: ${v}`);
        }
        const up = net.connect(dashPort!, target, () => {
          up.write(lines.join('\r\n') + '\r\n\r\n');
          if (head?.length) up.write(head);
          up.pipe(sock); sock.pipe(up);
        });
        const bail = () => { try { sock.destroy(); } catch { /* noop */ } try { up.destroy(); } catch { /* noop */ } };
        up.on('error', bail); sock.on('error', bail);
      })();
    });

    return server;
  }

  /** Convenience: build the server, start it, and kick off the sidecars. */
  listen(): http.Server {
    const server = this.createServer();
    server.listen(this.opts.appPort, '0.0.0.0', () => {
      this.log(`controller listening on :${this.opts.appPort}${this.dashboard() ? ` → ${this.dashboard()!.name}:${this.dashboard()!.port}` : ''}`);
      void this.ensureAll();
    });
    return server;
  }
}

/** Factory sugar: `createSidecars({...}).listen()`. */
export function createSidecars(options: SidecarOptions): SidecarHost {
  return new SidecarHost(options);
}
