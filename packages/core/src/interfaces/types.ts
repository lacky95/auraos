/**
 * The Interface Registry contract (R1, D98/D99; Phase 8 Stage 0, frozen for
 * stream R1). Contract leaf (rule `contract-data-only`): type-only imports.
 *
 *   InterfaceCatalog         the read-only contract every consumer gets
 *                            (`AppManager.interfaces` is typed to it after R1)
 *   InterfaceRegistryWriter  internal: handed by `bootSystem()` only to the
 *                            lifecycle (spawn/stop), the custom-interface
 *                            store and the facade's coordination
 *
 * The built-in `InterfaceRegistry` class implements both. Rule
 * `interface-registry-readonly`: outside `core/src/interfaces/`, the
 * composition root and the facade, no file imports the class or uses the
 * custom layer's key literal.
 *
 * The view types are declared here (R1); the class imports them.
 *
 * dep-check:ports InterfaceCatalog InterfaceRegistryWriter InterfaceWrites
 */
import type { AppInstance } from '../types/instance.js';
import type { AppLifecycleState } from '../types/lifecycle.js';
import type { AppManifest, ConsumesEntry, CustomInterface, InterfaceAccess, InterfaceKind, ProvidedInterface } from '../types/manifest.js';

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

/** `register()`'s answer (today an unexported type of the class). */
/** `code` `interface-access-downgrade`: a runtime entry less strict than the app's declaration (D113 Q2(b)). */
export type InterfaceRegisterResult = { ok: true } | { ok: false; error: string; status: 404 | 409; code?: 'interface-access-downgrade' };

/** A snapshot: what the discovery endpoint and the Settings panel read. */
export interface InterfaceSnapshot { interfaces: InterfaceView[]; consumers: ConsumerView[] }

/** The read contract. Deterministic order (R7: the tie-break `id` then `instanceId`, never overriding trust). */
export interface InterfaceCatalog {
  list(filter?: InterfaceFilter): InterfaceView[];
  resolve(ref: string | InterfaceRef): InterfaceView | null;
  consumers(filter?: { appId?: string }): ConsumerView[];
  snapshot(): InterfaceSnapshot;
}

/**
 * R1 (§5): the interface writes the AppManager facade offers (`registerInterface`, `unregisterInterface`,
 * `saveCustomInterfaces`), built by `bootSystem()` over the writer and the custom-interface store. The facade's
 * handle for them (Phase 8 D7): the writer itself stays internal.
 */
export interface InterfaceWrites {
  /** An interface an instance opened at runtime (the writer's `register`). */
  register(instanceId: string, iface: ProvidedInterface): InterfaceRegisterResult;
  /** Drop a runtime registration (the writer's `unregister`). */
  unregister(instanceId: string, name: string): boolean;
  /** Persist the custom interfaces and refresh the registry's custom layer (the custom store's `save`). */
  saveCustom(entries: CustomInterface[]): Promise<void>;
}

/** The internal writer. Not exported from the core barrel; never handed to the shell. */
export interface InterfaceRegistryWriter {
  /** The catalog layer from the installed manifests (a catalog projection). */
  reload(manifests: readonly AppManifest[]): void;
  /** The custom layer, hydrated by `bootSystem()` and written by its one store (`interfaces/custom.ts`). */
  setCustom(entries: readonly CustomInterface[]): void;
  registerInstance(instance: AppInstance, manifest: AppManifest | undefined): void;
  unregisterInstance(instance: AppInstance): void;
  register(instanceId: string, iface: ProvidedInterface): InterfaceRegisterResult;
  unregister(instanceId: string, name: string): boolean;
  /** The heartbeat reconcile with the instance table (a Map today; R1 may switch it to a record list). */
  reconcile(live: ReadonlyMap<string, { instance: AppInstance; manifest: AppManifest | undefined }>): { dropped: number; restored: number };
}
