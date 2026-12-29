/**
 * ANI: the Aura Network Interface, version 1 (D144, owner decision "Option B1"). The canonical, type-only home of
 * the workload-network vocabulary that already exists in the runtime contract; it moves nothing at run time.
 *
 * A leaf contract file (D97 `contract-leaf`, dep-check rule `ani-leaf`): it imports no other module at all. The
 * moved names are re-exported by `ari.ts` (and `RuntimeNetwork` by `types.ts`), so every existing import keeps
 * working unchanged; wire and stored shapes are exactly as before (`RuntimeExposure.containerName` keeps its name).
 *
 * What ANI covers (workload connectivity, isolation and resources):
 * - how a workload is dialed (`RuntimeEndpoint`: for dialing only, never an identity);
 * - the isolation level a workload may require (`WorkloadNetworkIsolation`, D107), declared by the feature
 *   `network.isolation` and refused (never silently downgraded) by a runtime that cannot enforce it;
 * - port exposure (`RuntimeEndpoints`, `network.endpointExposure`, present exactly when the feature is supported);
 * - the network a session is handed (`SessionNetwork`).
 *
 * Guarantees: a runtime declares only what it enforces; an unsupported mandatory level is refused in the D105
 * shape, with nothing created; the kernel decides every request (who, which id, persistence) and the runtime only
 * realises it. Network names never cross this contract (D85 A7): callers see endpoints, exposures and levels,
 * never a provider's network object. The contract states no egress guarantee, because egress is not enforced today.
 *
 * Ownership: ASI owns the host's own network (ASI-Q4); ANI owns workload connectivity, isolation and resources;
 * the registry owns the semantic capabilities; Multi-System owns federation and trust between systems; the
 * kernel owns authorization and lifecycle coordination.
 *
 * Facet model (D88 retained): runtime modules implement ANI as a facet of their ARI module. Independent network
 * providers and logical network resources are Beta research and are not precluded.
 */

/**
 * Where to dial an instance (D88: an object, so a replica list can be added
 * later without breaking callers; no replica field now). For dialing only,
 * never an identity (D89: identity is the workload token).
 */
export interface RuntimeEndpoint { host: string; port: number; address?: string }

/**
 * A master session's network (owner 2026-12-01 §1): `none` isolated, `outbound` (default), `host` (the master's
 * own network) only explicitly authorized and refused until Valkey and the other protected master services are
 * secured. Never implied by root or the runtime.
 */
export type SessionNetworkMode = 'none' | 'outbound' | 'host';
/** The network modes a runtime may be handed today (`host` is refused in the kernel). */
export type SessionNetwork = Exclude<SessionNetworkMode, 'host'>;

/**
 * One port exposure (`aura port expose`, 5b-2 D-P): a source instance's port
 * made reachable `into` the owner's loopback or on the `host`. The kernel
 * decides the request (who, which id, persistence); the runtime realises it.
 */
export interface RuntimeExposeRequest {
  /** The kernel's id of the exposure, unique per owner (`into-<port>`, `host-<addr>-<port>`). */
  id: string;
  kind: 'into' | 'host';
  /** `into`: the instance whose loopback gets the port; `host`: the source instance. */
  ownerInstanceId: string;
  sourceAppId: string;
  sourceInstanceId: string;
  sourcePort: number;
  /** The listen port (into) or the published host port (host). */
  port: number;
  /** `host` only: the host address bound. */
  bindAddr?: string;
  sticky: boolean;
}
/**
 * A live exposure as the runtime keeps it (its record of what runs, D100 §13
 * actual state). `containerName` is the runtime's opaque handle of it (the
 * container module: its forwarder), named so for the stored records and the
 * port API, which keep their shape (5b-2 is refactor only).
 */
export interface RuntimeExposure extends RuntimeExposeRequest { containerName: string; createdAt: string }
/** `network.endpointExposure` (present ⇔ `portExpose`; 5b-2 D-P). */
export interface RuntimeEndpoints {
  /** Every live exposure; when they can't be read: [], or with `strict` a throw. */
  list(opts?: { strict?: boolean }): RuntimeExposure[];
  /** Realises one; throws (nothing left behind) when it can't. */
  expose(req: RuntimeExposeRequest): Promise<RuntimeExposure>;
  /** Ends one by its handle; throws when the runtime could not. */
  remove(containerName: string): void;
}

/** The network isolation a workload may require (D107): its instance's own network only. */
export type WorkloadNetworkIsolation = 'instance';
export type RuntimeNetwork = 'shell-netns' | 'bridge' | 'remote';

/** The ANI contract major. A change to the moved shapes that is not backward compatible raises it. */
export const ANI_VERSION = 1;

/** The feature ids ANI covers (all exist already; `ari.ts` checks them against `RuntimeFeatureId` at compile time). */
export const ANI_FEATURE_IDS = ['network.isolation', 'network.endpointExposure'] as const;
