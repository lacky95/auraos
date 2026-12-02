/**
 * Interface Registry — the OS's phone book.
 *
 * Apps declare what they PROVIDE (an MCP server, a WS endpoint, a REST path,
 * an event topic, a KV prefix) and what they CONSUME. Anyone can look up who
 * provides what and get a dialable address. Then the OS gets out of the way:
 * provider and consumer talk **directly**.
 *
 * Two rules shape everything here:
 *
 * 1. **Registry, not bus.** This is DNS plus a service catalog — discovery,
 *    description, and (later) permission. It is never in the data path. No
 *    broker, no canonical model, no transform layer. An app that adapts one
 *    interface into another is just an app that consumes A and provides B.
 *
 * 2. **A projection, not a store.** Nothing here is persisted or
 *    independently authoritative. Both layers are derived from live truth and
 *    can be thrown away and rebuilt at any moment:
 *
 *      • CATALOG — what installed apps CAN provide/consume, derived from
 *        manifests on disk (`reload()`). Survives an app being stopped,
 *        because the manifest is the source of truth. This is what will later
 *        let the OS cold-start a provider on demand.
 *
 *      • LIVE — which running instance actually serves what, keyed by
 *        instanceId. Keying by instanceId is the whole design: dropping an
 *        instance is one `Map.delete`, so a runtime registration cannot
 *        outlive the process that opened it — even if the app never calls
 *        `unregister()`. A 5s reconcile in AppManager is the backstop.
 *
 *    Together those close every Windows-Registry failure mode by
 *    construction: nothing to rot, nothing to orphan, nothing that can drift
 *    from what is installed and running.
 *
 * The OS never probes a declared address. If an app says it serves `/mcp` and
 * doesn't, the consumer gets a 404 from the app. A phone book is not a health
 * checker.
 */
import { localSystemId } from '../system/systemIdentity.js';
import type { AppInstance } from '../types/instance.js';
import type { AppLifecycleState } from '../types/lifecycle.js';
import type {
  AppHost,
  AppManifest,
  ConsumesEntry,
  CustomInterface,
  InterfaceKind,
  ProvidedInterface,
} from '../types/manifest.js';
import type { InterfaceAccess } from '../types/manifest.js';
import { INTERFACE_PATH_KINDS, interfaceAccess, interfaceAccessDowngrade, normalizeKind } from '../types/manifest.js';

/** Pseudo app id that owns every user-registered (custom) interface. */
export const CUSTOM_INTERFACE_APP_ID = 'custom';

/**
 * Where an entry came from — a manifest declaration, opened at runtime, or
 * registered by the user for an endpoint outside AuraOS.
 */
export type InterfaceSource = 'manifest' | 'runtime' | 'custom';

/**
 * `catalog` — installed and declared, nothing running.
 * `live`    — a running instance serves it; `url` is dialable.
 * `down`    — an instance holds the entry but has no port (or is dying).
 * `external` — a custom entry outside AuraOS; never probed, so neither up nor down.
 */
export type InterfaceStatus = 'catalog' | 'live' | 'down' | 'external';

/** The single wire shape shared by core, the API route, the SDK and the UI. */
export interface InterfaceView {
  /** Globally unique ref: `<appId>/<name>`. */
  id: string;
  /** The Aura that provides it (D47). Always this system in the alpha. */
  systemId?: string;
  appId: string;
  name: string;
  kind: InterfaceKind;
  version: string;
  /** As declared. The OS never rewrites it — see `url` for the dialable form. */
  address: string;
  description?: string;
  schema?: string;
  /** Advisory in v1: surfaced, never enforced. */
  permission?: string;
  /**
   * Who may call it (D113 Q2(b)): `open` (any verified app) or `grant` (another
   * app only through an owner-approved `interface.use` grant, D112). On every
   * app-provided entry (manifest and runtime); absent on app hosts and custom
   * entries. Discovery is not authorization: the shell's gate decides.
   */
  access?: InterfaceAccess;
  source: InterfaceSource;
  status: InterfaceStatus;
  /** Present when status is `live` or `down`. */
  instanceId?: string;
  state?: AppLifecycleState;
  /**
   * Dialable address. Present when `live` — and always on `scope: 'app'`
   * entries, whose bare-appId proxy URL cold-starts an instance on demand.
   * Relative: same-origin in an app iframe.
   */
  url?: string;
  /**
   * Absent — served by one concrete instance (the default).
   * `'app'` — stable app-scoped alias for a path-kind interface: `url` dials
   * `/api/proxy/<appId><address>`, which the shell resolves to the best live
   * instance (cold-starting one when none is running). One per declared
   * interface, regardless of how many instances serve it.
   */
  scope?: 'app';
  /**
   * Direct host:port, filled in by AppManager (it owns the runners). Lets a
   * node-side consumer skip the shell proxy entirely — the OS is out of the
   * data path either way.
   */
  upstream?: { host: string; port: number } | null;
}

export interface ConsumerView {
  appId: string;
  /** The declared entry; `"*"` (CONSUMES_ALL): every provider, matched against every other app's interface. A declaration, never a grant. */
  need: ConsumesEntry;
  /**
   * `live`      — a running provider matches.
   * `installed` — an installed app declares it, but nothing is running.
   * `unmet`     — nothing installed provides it. This is the interesting one:
   *               it is the answer to "why doesn't this composition work?".
   */
  status: 'live' | 'installed' | 'unmet';
  /** Ids of matching providers, best-first. Empty when `unmet`. */
  matches: string[];
}

export interface InterfaceFilter {
  /** Canonical or legacy name (`mcp` matches `http/mcp`). */
  kind?: InterfaceKind | string;
  appId?: string;
  name?: string;
  /** Only entries currently served by a running instance. */
  live?: boolean;
}

/** Object form of a lookup ref; `name` is required, everything else narrows. */
export interface InterfaceRef {
  appId?: string;
  name: string;
  kind?: InterfaceKind | string;
  version?: string;
}

type RegisterResult =
  | { ok: true }
  /** `code` `interface-access-downgrade`: a runtime entry less strict than the app's declaration (D113 Q2(b)). */
  | { ok: false; error: string; status: 404 | 409; code?: 'interface-access-downgrade' };

interface LiveEntry {
  iface: ProvidedInterface;
  source: InterfaceSource;
}

interface LiveRecord {
  /**
   * Snapshot taken at registration. Only a fallback: AppManager REPLACES
   * instance objects on every transition (`upsertInstance` spreads into a new
   * object), so a held reference goes stale within milliseconds. Liveness is
   * therefore read through `lookupInstance` whenever one is available.
   */
  instance: AppInstance;
  entries: Map<string, LiveEntry>;
}

/**
 * Turn a declared address into something a caller can actually dial.
 *
 * Path kinds resolve through the shell's proxy, which is the only address that
 * works from inside an app iframe — and the WS-proxy plugin in the shell's
 * astro config already upgrades WebSockets on exactly that prefix, so `ws`
 * needs no new transport. Deliberately relative: same-origin in the browser,
 * and a node-side caller prefixes `OS_API_BASE` (or uses `upstream` and skips
 * the shell entirely).
 */
/** The shell route that redirects to an app host's absolute URL (`/api/apps/<id>/hosts/<name>`). */
export function appHostRedirectPath(appId: string, name: string): string {
  return `/api/apps/${encodeURIComponent(appId)}/hosts/${encodeURIComponent(name)}`;
}

export function interfaceUrl(instanceId: string, kind: InterfaceKind, address: string): string {
  if (kind === 'os/kv')    return `/api/kv/${address.replace(/^\/+/, '')}`;
  if (kind === 'os/event') return `/api/apps/events?topics=${encodeURIComponent(address)}`;
  return `/api/proxy/${instanceId}${address}`;
}

/** An instance is dialable when it holds a port and isn't dying. */
function isUp(instance: AppInstance): boolean {
  return instance.port !== null
    && instance.state !== 'error'
    && instance.state !== 'destroying'
    && instance.state !== 'destroyed';
}

export class InterfaceRegistry {
  // ── catalog layer — rebuilt wholesale from manifests (cf. IntentResolver) ──
  private provided: Array<{ appId: string; iface: ProvidedInterface }> = [];
  private consumed: Array<{ appId: string; need: ConsumesEntry }> = [];
  /** App hosts (manifest `hosts[]`), listed as `http/host` entries. */
  private hosts: Array<{ appId: string; host: AppHost }> = [];

  // ── custom layer — user-registered external endpoints, owned by the shell ──
  private custom: CustomInterface[] = [];

  // ── live layer — instanceId → what that instance currently serves ─────────
  private live = new Map<string, LiveRecord>();

  /**
   * @param lookupInstance resolves an instanceId to the CURRENT instance
   *   record. Optional so the class stays constructible bare (tests, and the
   *   zero-arg convention the other registries follow), but AppManager always
   *   passes one — without it, liveness would be judged from a snapshot that
   *   went stale at the next state transition.
   */
  constructor(private readonly lookupInstance?: (instanceId: string) => AppInstance | undefined) {}

  // ────────────────────────────── catalog ──────────────────────────────────

  /** Replace the catalog with these manifests' declarations. */
  reload(manifests: readonly AppManifest[]): void {
    const provided: typeof this.provided = [];
    const consumed: typeof this.consumed = [];
    const hosts: typeof this.hosts = [];
    for (const m of manifests) {
      for (const iface of m.provides) provided.push({ appId: m.id, iface });
      for (const need of m.consumes)  consumed.push({ appId: m.id, need });
      for (const host of m.hosts ?? []) hosts.push({ appId: m.id, host });
    }
    this.provided = provided;
    this.consumed = consumed;
    this.hosts = hosts;
  }

  /**
   * Replace the custom layer. The shell persists these (KV) and hands the
   * whole list over on boot and after every edit — the registry still stores
   * nothing of its own.
   */
  setCustom(entries: readonly CustomInterface[]): void {
    this.custom = [...entries];
  }

  // ─────────────────────────────── live ────────────────────────────────────

  /**
   * Materialise a manifest's `provides` for a newly-live instance.
   *
   * Unconditional at every call site: the pool guard lives HERE so the rule is
   * stated once instead of copied four times. A warm-pool member must never
   * claim an address — it would advertise an instance no user owns.
   */
  registerInstance(instance: AppInstance, manifest: AppManifest | undefined): void {
    if (instance.inPool || instance.preview) return;
    // A record is created even when the manifest declares nothing: the record
    // IS the instance's slot, and an app whose interfaces only exist at
    // runtime (address not known until it is up) has nothing to declare.
    // Without the slot, register() could only ever work for apps that had
    // already declared something — which is exactly backwards.
    const entries = new Map<string, LiveEntry>();
    for (const iface of manifest?.provides ?? []) {
      entries.set(iface.name, { iface, source: 'manifest' });
    }
    // Replacing wholesale also drops any runtime entries a previous occupant
    // of this instanceId left behind (single-instance apps reuse the id).
    this.live.set(instance.instanceId, { instance, entries });
  }

  /**
   * Drop everything an instance served — manifest-declared and runtime alike.
   * This is the leak-proofing: an app that never calls `unregister()` still
   * cannot outlive its own process.
   */
  unregisterInstance(instance: AppInstance): void {
    this.live.delete(instance.instanceId);
  }

  /** Register an interface an instance opened at runtime. */
  register(instanceId: string, iface: ProvidedInterface): RegisterResult {
    const rec = this.live.get(instanceId);
    if (!rec) {
      return { ok: false, status: 404, error: `No live instance '${instanceId}' to register against` };
    }
    const existing = rec.entries.get(iface.name);
    if (existing?.source === 'manifest') {
      // Shadowing a declaration would make the catalog lie about what the app
      // does — and the manifest is the contract other apps discovered it by.
      return { ok: false, status: 409, error: `'${iface.name}' is declared in the manifest and cannot be overridden at runtime` };
    }
    // D113 Q2(b): never less strict than what the app declares: no `open` entry at an address it serves as `grant`
    // (its manifest's, or an earlier runtime entry's other than the one this replaces).
    const others = [...rec.entries.entries()].filter(([name]) => name !== iface.name).map(([, e]) => e.iface);
    if (interfaceAccessDowngrade(iface, existing?.iface.access === 'grant' ? [...others, existing.iface] : others)) {
      return {
        ok: false, status: 409, code: 'interface-access-downgrade',
        error: `'${iface.name}' would open an address this app serves as access: grant; register it with access: grant`,
      };
    }
    rec.entries.set(iface.name, { iface, source: 'runtime' });
    return { ok: true };
  }

  /** Best-effort teardown. Returns whether anything was removed. */
  unregister(instanceId: string, name: string): boolean {
    const rec = this.live.get(instanceId);
    const entry = rec?.entries.get(name);
    if (!rec || !entry || entry.source === 'manifest') return false;
    return rec.entries.delete(name);
  }

  /**
   * Force the live layer back into agreement with the instance table — in BOTH
   * directions. Called on the AppManager heartbeat.
   *
   * This is principle 2 made operational, and it needs both halves:
   *
   *   • DROP a record whose instance the OS no longer tracks. Without this a
   *     missed unregister would be a permanent ghost.
   *   • RESTORE manifest-declared entries for a live instance that lost them.
   *     Observed in practice: `stop()` deregisters BEFORE it transitions, so a
   *     stop that then fails (e.g. an invalid lifecycle transition on an
   *     adopted orphan) leaves a running, `resumed` app with no interfaces —
   *     discovery quietly lying about an app that is still serving. Nothing
   *     re-registers it, because from the OS's point of view it never stopped.
   *
   * Runtime registrations are never restored: they are facts about a process
   * that only the process can assert.
   *
   * @returns how many records were dropped and restored.
   */
  reconcile(live: ReadonlyMap<string, { instance: AppInstance; manifest: AppManifest | undefined }>):
      { dropped: number; restored: number } {
    let dropped = 0;
    let restored = 0;

    for (const instanceId of [...this.live.keys()]) {
      if (!live.has(instanceId)) {
        this.live.delete(instanceId);
        dropped++;
      }
    }

    for (const [instanceId, { instance, manifest }] of live) {
      if (!manifest || instance.inPool || instance.preview || manifest.provides.length === 0) continue;
      const rec = this.live.get(instanceId);
      const missing = manifest.provides.filter((i) => rec?.entries.get(i.name)?.source !== 'manifest');
      if (missing.length === 0) continue;
      const entries = rec?.entries ?? new Map<string, LiveEntry>();
      for (const iface of missing) entries.set(iface.name, { iface, source: 'manifest' });
      this.live.set(instanceId, { instance, entries });
      restored++;
    }

    return { dropped, restored };
  }

  // ─────────────────────────────── reads ───────────────────────────────────

  /**
   * Every interface the OS knows about: live instances first, then catalog
   * entries for anything declared but not currently served.
   */
  list(filter: InterfaceFilter = {}): InterfaceView[] {
    const views: InterfaceView[] = [];
    /** appId/name pairs already represented by a live record. */
    const covered = new Set<string>();

    for (const [instanceId, rec] of this.live) {
      const instance = this.lookupInstance?.(instanceId) ?? rec.instance;
      const up = isUp(instance);
      for (const { iface, source } of rec.entries.values()) {
        covered.add(`${instance.appId}/${iface.name}`);
        views.push({
          ...toBase(instance.appId, iface),
          source,
          status: up ? 'live' : 'down',
          instanceId,
          state: instance.state,
          ...(up ? { url: interfaceUrl(instanceId, iface.kind, iface.address) } : {}),
        });
      }
    }

    // App-level aliases: one stable entry per declared path-kind interface,
    // dialable via the bare-appId proxy URL. Listed even with zero live
    // instances — the proxy cold-starts one on demand, so the url is always
    // honest. Non-path kinds (event, kv) don't route through the proxy and
    // keep the plain catalog fallback below.
    const upApps = new Set<string>();
    for (const [instanceId, rec] of this.live) {
      const instance = this.lookupInstance?.(instanceId) ?? rec.instance;
      if (isUp(instance)) upApps.add(instance.appId);
    }
    for (const { appId, iface } of this.provided) {
      if (!INTERFACE_PATH_KINDS.has(iface.kind)) continue;
      covered.add(`${appId}/${iface.name}`);
      views.push({
        ...toBase(appId, iface),
        source: 'manifest',
        scope: 'app',
        status: upApps.has(appId) ? 'live' : 'catalog',
        url: interfaceUrl(appId, iface.kind, iface.address),
      });
    }

    // App hosts: one app-scoped entry each. The url is the shell's redirect to
    // the host's absolute address, which only the CALLER's own host decides
    // (`{name}--{that host}`), so the registry hands out the stable redirect.
    for (const { appId, host } of this.hosts) {
      covered.add(`${appId}/${host.name}`);
      views.push({
        id: `${appId}/${host.name}`,
        appId,
        name: host.name,
        kind: 'http/host',
        version: '1',
        address: host.name,
        ...(host.description ? { description: host.description } : {}),
        source: 'manifest',
        scope: 'app',
        status: upApps.has(appId) ? 'live' : 'catalog',
        url: appHostRedirectPath(appId, host.name),
      });
    }

    for (const { appId, iface } of this.provided) {
      if (covered.has(`${appId}/${iface.name}`)) continue;
      views.push({ ...toBase(appId, iface), source: 'manifest', status: 'catalog' });
    }

    for (const iface of this.custom) {
      views.push({
        ...toBase(CUSTOM_INTERFACE_APP_ID, iface),
        source: 'custom',
        status: 'external',
        url: iface.address,
      });
    }

    return collapse(views).filter((v) => matches(v, filter));
  }

  /**
   * The single best provider for a ref, or null.
   *
   * Ranking mirrors the proxy's bare-appId rule: a resumed instance beats any
   * other live state, live beats down, and a catalog entry is returned last so
   * a caller can see the app exists but isn't running (rather than being told
   * nothing provides it).
   */
  resolve(ref: string | InterfaceRef): InterfaceView | null {
    const want = typeof ref === 'string' ? parseRef(ref) : ref;
    const candidates = this.list({
      ...(want.appId ? { appId: want.appId } : {}),
      name: want.name,
      ...(want.kind ? { kind: want.kind } : {}),
    }).filter((v) => !want.version || v.version === want.version);

    candidates.sort((a, b) => rank(a) - rank(b));
    return candidates[0] ?? null;
  }

  /** Resolution report for every declared `consumes`. */
  consumers(filter: { appId?: string } = {}): ConsumerView[] {
    const all = this.list();
    const out: ConsumerView[] = [];
    for (const { appId, need } of this.consumed) {
      if (filter.appId && appId !== filter.appId) continue;
      const matched = all
        .filter((v) => (need === '*'
          ? v.appId !== appId
          : v.name === need.name
          && v.kind === normalizeKind(need.kind)
          && (!need.appId || v.appId === need.appId)
          && (!need.version || v.version === need.version)))
        .sort((a, b) => rank(a) - rank(b));
      const status = matched.some((v) => v.status === 'live')
        ? 'live'
        : matched.length > 0 ? 'installed' : 'unmet';
      out.push({ appId, need, status, matches: matched.map((v) => v.id) });
    }
    return out;
  }

  /** Everything, in one call — what the discovery endpoint and the panel want. */
  snapshot(): { interfaces: InterfaceView[]; consumers: ConsumerView[] } {
    return { interfaces: this.list(), consumers: this.consumers() };
  }
}

// ────────────────────────────── helpers ────────────────────────────────────

/** This system's id on every entry (D47); left out if the identity can't be read, never an error. */
function systemOf(): { systemId?: string } {
  try { return { systemId: localSystemId() }; } catch { return {}; }
}

function toBase(appId: string, iface: ProvidedInterface | (CustomInterface & { permission?: undefined })): Omit<InterfaceView, 'source' | 'status'> {
  return {
    id: `${appId}/${iface.name}`,
    ...systemOf(),
    appId,
    name: iface.name,
    kind: iface.kind,
    version: iface.version,
    address: iface.address,
    ...(iface.description ? { description: iface.description } : {}),
    ...(iface.schema      ? { schema: iface.schema }           : {}),
    ...(iface.permission  ? { permission: iface.permission }   : {}),
    // Custom entries are dialed directly (no `access`); every app-provided one says who may call it (D113 Q2(b)).
    ...(appId !== CUSTOM_INTERFACE_APP_ID ? { access: interfaceAccess(iface as { access?: string }) } : {}),
  };
}

/**
 * One view per id. `id` is the globally unique ref, so the same interface
 * served by an instance AND exposed as an app-level alias (or served by
 * several instances) must surface as a single entry — otherwise every running
 * path-kind interface is listed twice.
 *
 * The alias wins when present (its url is stable and cold-starts), carrying
 * the best concrete instance's instanceId/state so `upstream` still resolves.
 * Otherwise the best-ranked view wins.
 */
function collapse(views: InterfaceView[]): InterfaceView[] {
  const groups = new Map<string, InterfaceView[]>();
  for (const v of views) {
    const g = groups.get(v.id);
    if (g) g.push(v); else groups.set(v.id, [v]);
  }
  const out: InterfaceView[] = [];
  for (const g of groups.values()) {
    const alias = g.find((v) => v.scope === 'app');
    const best = g.filter((v) => v.scope !== 'app').sort((a, b) => rank(a) - rank(b))[0];
    if (!alias) { out.push(best!); continue; }
    out.push(best?.instanceId
      ? { ...alias, instanceId: best.instanceId, ...(best.state ? { state: best.state } : {}) }
      : alias);
  }
  return out;
}

function matches(v: InterfaceView, f: InterfaceFilter): boolean {
  if (f.kind  && v.kind  !== normalizeKind(f.kind)) return false;
  if (f.appId && v.appId !== f.appId) return false;
  if (f.name  && v.name  !== f.name)  return false;
  if (f.live  && v.status !== 'live') return false;
  return true;
}

/** Lower is better. A concrete live instance beats the app-level alias, so
 * `resolve()` keeps returning exactly what it did before aliases existed —
 * but the alias beats `down` and plain `catalog`: it is always dialable
 * (the proxy cold-starts an instance), which neither of those is. */
function rank(v: InterfaceView): number {
  if (v.scope === 'app') return v.status === 'live' ? 1.5 : 1.75;
  if (v.status === 'live') return v.state === 'resumed' ? 0 : 1;
  if (v.status === 'down') return 2;
  if (v.status === 'external') return 2.5;
  return 3;   // catalog
}

/** `com.acme.api/reviewer` → { appId, name }; a bare `reviewer` → { name }. */
function parseRef(ref: string): InterfaceRef {
  const slash = ref.lastIndexOf('/');
  if (slash <= 0) return { name: ref };
  return { appId: ref.slice(0, slash), name: ref.slice(slash + 1) };
}
