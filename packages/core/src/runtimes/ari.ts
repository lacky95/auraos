/**
 * ARI, the Aura Runtime Interface (Phase 5b, `ari-phase-draft.md` §2.3): the
 * contract between the kernel and a runtime module, as data.
 *
 * A leaf contract file (D97 `contract-leaf`): it imports no other core module
 * at runtime, only types, so a module, a test fake and later an
 * out-of-process provider can all implement it. Every shape that crosses the
 * boundary is plain data and JSON-serializable apart from streams: no `Map`,
 * no class instance; exits and usage are records; every refusal carries a
 * `code` (`RuntimeRefusal`, types.ts).
 *
 * **D93 G1, one emit site per fact.** A runtime reports an exit only through
 * `onExit`. The kernel turns it into `app:crashed` / `app:stateChanged`
 * (AppManager `handleUnexpectedExit` and the reconciler). No runtime module
 * imports `OsEventBus` (5b-2 makes this a dep-check rule, `runtime-no-bus`).
 *
 * Today's `SandboxRunner` (app-manager/SandboxRunner.ts) stays the
 * implementation interface behind the built-in modules (draft "minimal-change
 * note"). `AuraRuntime` is the runtime-facing whole; `RuntimeModule` is the
 * part the registry uses in this release, picked from it, so the two cannot
 * drift.
 */
import type { AppManifest } from '../types/manifest.js';
import type { ResourceUsage } from '../types/instance.js';
import type { ResolvedHome, SessionHomeMode } from '../homes/types.js';
import type { SpawnIdentity } from '../identity/types.js';
import type { SpawnContext } from '../scopes/types.js';
import type { SandboxRunner } from '../app-manager/SandboxRunner.js';
import type { SettingsSchema } from './settingsSchema.js';
import type { RuntimeOwnership } from './ownership.js';
import type { SidecarInfo } from '../types/instance.js';
import type { LifecycleStatus } from '../app-manager/lifecycleGate.js';
import type { ResolvedSidecarSpec } from '../app-manager/sidecar-spec.js';
import {
  CATEGORY_OF_CODE, RUNTIME_ID_PATTERN, RuntimeModuleError, RuntimeFeatureError, missingCapabilities,
  type RuntimeCapabilities, type RuntimeRefusal, type RuntimeRefusalCode, type RuntimeSettings,
} from './types.js';
import { refuseUnknownMajor } from '../contract/types.js';
import { requestNeeds } from './requirements.js';

/** The contract major this kernel implements (ARI §4.3, like `auraContract`). */
export const ARI_VERSION = 1;

/** A module's own version: semver (`1.2.3`, optionally `-pre`). */
export const RUNTIME_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** What a runtime module declares about itself (ARI §2.1). Plain data: the Runtimes API serves it as is. */
export interface RuntimeDescriptor {
  /** The manifest's `sandbox` value (`RUNTIME_ID_PATTERN`). */
  id: string;
  /** The module's own version (semver). */
  version: string;
  /** The ARI major it implements; above `ARI_VERSION` it is refused at registration. */
  ari: number;
  title: string;
  description: string;
  builtIn: boolean;
  /** Never disabled, so an app naming it always resolves (`container`, ARI §4.4). */
  alwaysEnabled?: boolean;
  settingsSchema: SettingsSchema;
  /** The version of `settingsSchema`; stored settings of an older one go through `migrateSettings`. */
  settingsVersion: number;
}

/** A module's health (ARI §2.3). `unavailable` blocks every start on it (fail closed). */
export interface RuntimeHealth {
  status: 'ok' | 'degraded' | 'unavailable';
  checks: RuntimeHealthCheck[];
}
/**
 * One health check. `code`/`hint`: a failed check that is a D105 refusal of its own (D121 O4: the ownership
 * guard's `runtime-duplicate-identity` / `runtime-ownership-ambiguous`); `resolve` then refuses with it.
 */
export interface RuntimeHealthCheck { id: string; ok: boolean; detail?: string; code?: string; hint?: string }

/**
 * Where to dial an instance (D88: an object, so a replica list can be added
 * later without breaking callers; no replica field now). For dialing only,
 * never an identity (D89: identity is the workload token).
 */
export interface RuntimeEndpoint { host: string; port: number; address?: string }

/** A workload exit, as a record (G1: the kernel turns it into the events). */
export interface RuntimeExit { instanceId: string; code: number | null }

/** Live usage by instance id and sidecar id; ids the runtime cannot measure are absent. */
export type RuntimeUsage = Record<string, ResourceUsage>;

/** D89: the workload token of a start. Mandatory: every runtime injects it as `AURA_INSTANCE_TOKEN`. */
export interface WorkloadToken { token: string; nonce: string }

/**
 * Everything the kernel resolved for one start (ARI §2.3), as data. `appDir`,
 * `instanceDataDir` and `home.hostPath` are provider-local placement facts
 * (D85 A4): only a runtime with `hostFilesystem` receives them.
 */
export interface SpawnSpec extends SpawnContext {
  instanceId: string;
  appId: string;
  port: number;
  manifest: AppManifest;
  /** The user the instance is for; absent for warm-pool members. */
  owner?: string;
  instanceToken: WorkloadToken;
}

/**
 * A session inside a running instance (jump, interactive exec; D67, D74),
 * built by the kernel (AppManager `sessionContext`) and only executed by the
 * runtime, which fails closed on anything it can't enforce.
 */
export interface SessionSpec {
  sessionId: string;
  instanceId: string;
  /**
   * `user`: the user's identity (private, ephemeral); `app`: the app's (D79); `root`: uid 0 (D116): the
   * `aura master` session (home `master`, the only one with the Docker socket) or a root jump (home `private`,
   * idmapped, or `root`).
   */
  kind: 'user' | 'app' | 'root';
  /** `path`: where the session sees its home (D116: the user's /home/<account>; absent for `app`, which keeps the App Home). */
  home: { mode: SessionHomeMode; hostPath: string | null; path?: string };
  uid: number;
  gid: number;
  groups: number[];
  env: Record<string, string>;
  cwd?: string;
  argv: string[];
  tty: boolean;
  cols: number;
  rows: number;
  /** The session's /etc/passwd and /etc/group, bound in its mount namespace only. */
  passwd?: string;
  group?: string;
  /** The `aura master` session only (home `master`): the Docker socket and CLI in the session's namespace (J.6, D55). */
  dockerSocket?: boolean;
  /**
   * D116 J6 (§5.2): a root session with the user's Private Home: the files' owner on disk. The runtime binds
   * the home idmapped (uid 0 in the session reads and writes as this uid/gid on disk) or refuses; never a chown.
   */
  homeOwner?: { uid: number; gid: number };
  /**
   * D116 J2 (§5.1, §6): what the session's own mount namespace hides (an empty read-only directory, or
   * /dev/null over a file or socket) and binds read-only, and its network (owner 2026-12-01 §1, independent
   * of identity and runtime): `none` = an empty network namespace of its own; `outbound` = the reach the
   * user already has through their own System Terminal, never the target's own (the master's loopback
   * services stay out of reach). Kernel-decided; the runtime applies each or refuses.
   */
  isolation?: { masks: string[]; readOnly: string[]; network: SessionNetwork };
  /** The human user the session acts for (audit, the session table). */
  userId?: string;
  /**
   * D116 WP-S (owner Q11, S3-S5): a detachable session (a terminal session of a user or the app, never root):
   * it outlives its client and is reattached by id. The kernel decides the limits from the security options;
   * the runtime enforces them: at most `maxPerUser` detachable sessions of the user (atomic under concurrent
   * opens), `ringBytes` of output kept while detached (truncation reported on reattach), and after
   * `idleTtlMs` detached the whole session ends (`ttl`; null = unlimited, which never lifts the other limits).
   */
  detach?: SessionDetach;
}

/**
 * A master session's network (owner 2026-12-01 §1): `none` isolated, `outbound` (default), `host` (the master's
 * own network) only explicitly authorized and refused until Valkey and the other protected master services are
 * secured. Never implied by root or the runtime.
 */
export type SessionNetworkMode = 'none' | 'outbound' | 'host';
/** The network modes a runtime may be handed today (`host` is refused in the kernel). */
export type SessionNetwork = Exclude<SessionNetworkMode, 'host'>;

/** The limits of a detachable session (D116 WP-S), decided by the kernel. */
export interface SessionDetach {
  ringBytes: number;
  maxPerUser: number;
  idleTtlMs: number | null;
}

/** The identity a runtime realises for a workload (D70): logical ids, mapped by the runtime. */
export type RuntimeIdentity = SpawnIdentity;
export type { ResolvedHome };

/**
 * The whole runtime contract (draft §2.3). Optional members are gated by the
 * matching capability: an optional group is present exactly when its
 * capability is true (5b CR checks it at registration).
 */
export interface AuraRuntime {
  readonly descriptor: RuntimeDescriptor;
  capabilities(settings: RuntimeSettings): RuntimeCapabilities;

  // Module lifecycle (no-ops for the built-ins).
  /** Upgrades stored settings written at `from` < `descriptor.settingsVersion`. Throws when it can't. */
  migrateSettings?(from: number, raw: unknown): unknown;
  enable?(settings: RuntimeSettings): Promise<void>;
  /** Only called with zero live instances. */
  disable?(): Promise<void>;
  /** Whether new settings affect running instances (they apply at the next start otherwise). */
  applySettings?(next: RuntimeSettings, prev: RuntimeSettings): Promise<{ affectsRunning: boolean }>;
  health(settings: RuntimeSettings): RuntimeHealth;

  // Instances.
  spawn(spec: SpawnSpec): Promise<{ pid: number | null }>;
  stop(instanceId: string): Promise<void>;
  forceKill(instanceId: string): boolean;
  isRunning(instanceId: string): boolean;
  endpoint(instanceId: string): RuntimeEndpoint | null;
  onExit(instanceId: string, cb: (exit: RuntimeExit) => void): void;
  activePids(): number[];

  // Optional, gated by capabilities.
  exec?(instanceId: string, argv: string[], opts?: { env?: Record<string, string>; timeoutMs?: number }): Promise<{ stdout: string; stderr: string }>;
  /** `usage` */
  usage?(req: { instanceIds: string[]; sidecarIds: string[] }): Promise<RuntimeUsage>;
}

// ─── Features (D100 §12): a derived, declared view ─────────────────────────

/**
 * Every feature id of D100 §12, in display order. The `Record` makes the
 * list exhaustive at compile time, like `CAPABILITY_ORDER`.
 */
const FEATURE_ORDER = {
  'instance.lifecycle': 0, 'instance.adoption': 1, 'instance.warmPool': 2,
  'execution.command': 3, 'execution.interactive': 4, 'execution.processControl': 5,
  'tools.provision': 6, 'tools.liveGrant': 7, 'tools.liveRevoke': 8, 'tools.inheritance': 9,
  'storage.privateHome': 10, 'storage.sharedHome': 11, 'storage.persistent': 12,
  'mount.attach': 13, 'mount.detach': 14, 'mount.live': 15, 'mount.inheritance': 16,
  'workload.dynamic': 17, 'workload.identityInheritance': 18,
  'network.isolation': 19, 'network.endpointExposure': 20,
  'resources.limits': 21, 'resources.hardware': 22,
  'build.execute': 23, 'build.sourceSync': 24,
  'observability.logs': 25, 'observability.metrics': 26, 'observability.events': 27,
  'execution.userNamespaces': 28,
  'sessions.terminate': 29, 'sessions.detach': 30, 'sessions.reconcile': 31,
  'sessions.identity.root': 32,
} as const;
export type RuntimeFeatureId = keyof typeof FEATURE_ORDER;
export const RUNTIME_FEATURE_IDS: readonly RuntimeFeatureId[] = Object.freeze(
  (Object.keys(FEATURE_ORDER) as RuntimeFeatureId[]).sort((a, b) => FEATURE_ORDER[a] - FEATURE_ORDER[b]),
);

export type RuntimeFeatureSupport = 'supported' | 'conditional' | 'unsupported';
export type RuntimeApplyMode = 'live' | 'restart-required' | 'recreate-required';

/**
 * What a runtime can technically do (D100 §12), as data. Feasibility only:
 * capabilities and permissions stay the one authorization and gating
 * mechanism (owner decision 4), and both must be satisfied.
 */
export interface RuntimeFeature {
  id: RuntimeFeatureId;
  support: RuntimeFeatureSupport;
  applyMode?: RuntimeApplyMode;
  constraints?: Record<string, string | number | boolean>;
  /**
   * D116 N13/N15: what a `conditional` feature holds under, machine-readable
   * (ids from `RUNTIME_PREREQUISITES`). Only on a `conditional` feature.
   */
  prerequisites?: RuntimePrerequisite[];
}

/**
 * The conditions a `conditional` feature names (D116 N15, owner-accepted
 * limitations L1/L4 of detachable sessions): when one stops holding, what
 * depends on it ends, and the kernel reports why.
 */
export const RUNTIME_PREREQUISITES = Object.freeze([
  /** The runtime's session launcher process host (container: the session broker) keeps running. */
  'broker-running',
  /** The instance's own environment (container: the app container) keeps running. */
  'app-container-running',
  /** The engine keeps its workloads across its own restart (container: Docker without a restart, or live-restore). */
  'engine-live',
  /** D116 J7: root sessions are enabled by the owner (the D64 security option `aura-root`). */
  'root-option-enabled',
  /** D116 J6: an idmapped mount of the Private Home works on the data filesystem (root with a Private Home only). */
  'idmap-mounts',
] as const);
export type RuntimePrerequisite = typeof RUNTIME_PREREQUISITES[number];
/** The prerequisites of a session that lives on in the runtime (detach, reconcile; D116 N15 L1/L4). */
export const SESSION_RUNTIME_PREREQUISITES: readonly RuntimePrerequisite[] = Object.freeze(['broker-running', 'app-container-running', 'engine-live']);

/** A module's refinements of the derived view: `conditional`, an apply mode, constraints. */
export type RuntimeFeatureOverrides = Partial<Record<RuntimeFeatureId, Partial<Omit<RuntimeFeature, 'id'>>>>;

const yes = (b: boolean): RuntimeFeatureSupport => (b ? 'supported' : 'unsupported');

/**
 * The one table from capabilities to features (no second gating mechanism,
 * D36): what each feature follows, and how a change applies. A module adds
 * only `featureOverrides` on top.
 */
const FEATURE_OF_CAPS: Record<RuntimeFeatureId, (c: RuntimeCapabilities) => Omit<RuntimeFeature, 'id'>> = {
  'instance.lifecycle': () => ({ support: 'supported' }),
  'instance.adoption': (c) => ({ support: yes(c.survivesShellRestart) }),
  'instance.warmPool': (c) => ({ support: yes(c.warmPool) }),
  'execution.command': () => ({ support: 'supported' }),
  'execution.interactive': (c) => ({ support: yes(c.sessionExec) }),
  'execution.processControl': () => ({ support: 'supported' }),
  // Today's tool provisioning hands over a host directory (A4).
  'tools.provision': (c) => ({ support: yes(c.hostFilesystem), applyMode: 'live' }),
  'tools.liveGrant': (c) => ({ support: yes(c.hostFilesystem), applyMode: 'live' }),
  'tools.liveRevoke': (c) => ({ support: yes(c.hostFilesystem), applyMode: 'live' }),
  'tools.inheritance': (c) => ({ support: yes(c.sidecars && c.hostFilesystem), applyMode: 'live' }),
  // D107 S2: where a Private Home can be: `session`, bound in a session's own mount namespace
  // (`privateHomeSession`; jump); `instance`, an instance that is its user's environment, as that user
  // (the `user-environment` needs, under an enforced identity). Derived; `support` still follows `session`.
  'storage.privateHome': (c) => ({
    support: yes(c.privateHomeSession),
    constraints: {
      session: c.privateHomeSession,
      instance: missingCapabilities(c, { ...requestNeeds('user-environment'), identity: 'enforced' }).length === 0,
    },
  }),
  'storage.sharedHome': (c) => ({ support: yes(c.appHome) }),
  'storage.persistent': (c) => ({ support: yes(c.hostFilesystem) }),
  'mount.attach': (c) => ({ support: yes(c.mounts), applyMode: 'live' }),
  'mount.detach': (c) => ({ support: yes(c.mounts), applyMode: 'live' }),
  'mount.live': (c) => ({ support: yes(c.mounts), applyMode: 'live' }),
  'mount.inheritance': (c) => ({ support: yes(c.mounts && c.sidecars), applyMode: 'live' }),
  'workload.dynamic': (c) => ({ support: yes(c.sidecars) }),
  'workload.identityInheritance': (c) => ({ support: yes(c.sidecars) }),
  // `workloadIsolation` (D107): the strongest network isolation the runtime enforces for associated
  // workloads; `instance` = on their instance's own network only. A module that has it says so.
  'network.isolation': (c) => ({ support: yes(c.network !== 'shell-netns' && c.isolation !== 'none'), constraints: { workloadIsolation: 'none' } }),
  'network.endpointExposure': (c) => ({ support: yes(c.portExpose), applyMode: 'live' }),
  // Per limit as constraints (D106): a module that enforces limits overrides the whole entry.
  'resources.limits': () => ({ support: 'unsupported', constraints: { cpus: 'unsupported', memoryBytes: 'unsupported', pids: 'unsupported' } }),
  'resources.hardware': (c) => ({ support: yes(c.gpu) }),
  'build.execute': () => ({ support: 'unsupported' }),
  'build.sourceSync': () => ({ support: 'unsupported' }),
  'observability.logs': () => ({ support: 'supported' }),
  'observability.metrics': (c) => ({ support: yes(c.usage) }),
  'observability.events': () => ({ support: 'supported' }),
  // D107: a nested sandbox inside a workload, only under the runtime's own confinement.
  'execution.userNamespaces': (c) => ({ support: yes(c.userNamespaces) }),
  // D116 N13 (Q12): the session lifecycle guarantees, checked by the kernel before create and reattach.
  // `terminate`: ending a session ends every process of it and releases its mounts (not just its process
  // group); a runtime with sessions must guarantee it, so it follows `sessionExec`. `detach` (a session
  // outlives its client and can be reattached by id) and `reconcile` (after a kernel restart the session
  // list is reality: no ghost, no duplicate) are declared by the module that implements them.
  'sessions.terminate': (c) => ({ support: yes(c.sessionExec) }),
  'sessions.detach': () => ({ support: 'unsupported' }),
  'sessions.reconcile': () => ({ support: 'unsupported' }),
  // D116 J7 (§4): a session as Linux root (uid 0) inside the target runtime. Never derived from a capability:
  // only a module that implements it declares it (container: `conditional`, its prerequisites named);
  // every other runtime refuses it (fail closed, never a silent user session instead).
  'sessions.identity.root': () => ({ support: 'unsupported' }),
};

/** The features of a runtime under its capabilities: the derived view plus the module's overrides. Plain data. */
export function featuresOf(caps: RuntimeCapabilities, overrides: RuntimeFeatureOverrides = {}): RuntimeFeature[] {
  return RUNTIME_FEATURE_IDS.map((id) => {
    const f = { ...FEATURE_OF_CAPS[id](caps), ...(overrides[id] ?? {}) };
    return {
      id, support: f.support,
      ...(f.applyMode ? { applyMode: f.applyMode } : {}),
      ...(f.constraints && Object.keys(f.constraints).length ? { constraints: { ...f.constraints } } : {}),
      ...(f.support === 'conditional' && f.prerequisites?.length ? { prerequisites: [...f.prerequisites] } : {}),
    };
  });
}

// ─── Operation results (D100 §13) ───────────────────────────────────────────

/**
 * The provider's account of one operation (D100 §13): a successful call is
 * not enforcement until the provider says `applied`. The synchronous
 * reference returns terminal states only; `applying` plus `opId` is the hook
 * for an asynchronous provider (BT7). The kernel adds `requested` and
 * `authorized` in its own audit; a provider never claims them. Plain data.
 */
export interface RuntimeOperationResult {
  opId: string;
  feature: RuntimeFeatureId;
  target: { instanceId: string; workload?: string };
  state: 'applying' | 'applied' | 'failed' | 'restart-required' | 'recreate-required' | 'unsupported';
  error?: RuntimeRefusal;
  detail?: Record<string, string | number | boolean>;
}

let opSeq = 0;
/** A terminal result of a synchronous operation (ids are unique within this kernel). */
export function operationResult(
  feature: RuntimeFeatureId, target: RuntimeOperationResult['target'], state: RuntimeOperationResult['state'],
  opts: { error?: { code: RuntimeRefusalCode; message: string }; detail?: RuntimeOperationResult['detail'] } = {},
): RuntimeOperationResult {
  return {
    opId: `op-${Date.now().toString(36)}-${(++opSeq).toString(36)}`,
    feature, target: { ...target }, state,
    ...(opts.error ? { error: { code: opts.error.code, category: CATEGORY_OF_CODE[opts.error.code], message: opts.error.message } } : {}),
    ...(opts.detail ? { detail: { ...opts.detail } } : {}),
  };
}

// ─── Capability groups (D100 §§3-11): provider-neutral, optional ──────────────
//
// A group is present on a module exactly when its features are supported
// (`GROUP_FEATURE`); the registry refuses a module where they disagree. Shapes
// carry instance ids, workload ids and opaque refs: never a PID, a container
// name or id, a host path or an engine handle. 5b-2 stream D moved the
// endpoints, build, diagnostics, logs and workload exec/logs mechanisms behind
// these groups; Phase 6 (ari-rest) moved OS sidecars (`workloads`, D-S) and
// cross-app mounts (`mounts`, D-M).

/** An instance that outlived the previous kernel, as its runtime reports it (D77). */
export interface RuntimeSurvivor {
  instanceId: string;
  appId: string;
  port: number;
  /** Opaque: meaningful to its runtime only. */
  ref: string;
  /** D89: the workload token's nonce; absent on workloads from before tokens (never adopted). */
  tokenNonce?: string;
  /** The user it was started for, as the runtime recorded it. */
  owner?: string;
  /** The identity it runs as, `<uid>:<gid>`; absent for root. */
  user?: string;
  /** A preview's workspace (Track P). */
  preview?: string;
  /**
   * D80 Option A: the Developer-layout mounts it carries, as container targets (never a host path). Present only
   * when it has some; in the Normal layout such a survivor is replaced through the lifecycle at boot.
   */
  developerMounts?: Array<{ target: string; writable: boolean }>;
}

/** `instance.adoption`: survivors of a kernel restart (present ⇔ `survivesShellRestart`). */
export interface RuntimeAdoption {
  /**
   * Every survivor this installation owns (D121 D-6: owned survivors only; the runtime decides ownership, the
   * kernel never filters by name, prefix or env); null when the scan failed (unknown, not absent: nothing is reaped).
   * The lifecycle adopts exactly what this returns.
   */
  list(): Promise<RuntimeSurvivor[] | null>;
  /** Takes a listed survivor back under the runtime's bookkeeping (exit watch, lifecycle). */
  adopt(instanceId: string): { pid: number | null };
  /** The lifecycle checks again for an adopted instance (reported only). */
  measure(instanceId: string): Promise<LifecycleStatus | null>;
  /** Removes every workload of an app, tracked or not (the uninstall sweep). */
  removeAllOf(appId: string): Promise<void>;
}

/** An app process in a runtime's own process space (`orphans`; the pid is local to that space). */
export interface RuntimeOrphanProcess { pid: number; appId: string; cmdline: string }
/**
 * Squatters (5b-2 D-#11): app processes in the runtime's process space that
 * no tracked process reaches (the kernel's instance records plus every
 * runtime's in-flight processes). Present on a runtime whose workloads run in
 * the kernel's own process space; reported only: the kernel decides the kill.
 */
export interface RuntimeOrphans {
  scan(tracked: ReadonlySet<number>): { all: RuntimeOrphanProcess[]; squatters: RuntimeOrphanProcess[] };
}

/** A session open inside an instance (D74), as listed. */
export interface RuntimeSessionInfo {
  sessionId: string;
  instanceId: string;
  kind: SessionSpec['kind'];
  userId?: string;
  home: SessionSpec['home']['mode'];
  uid: number;
  startedAt: string;
  /** D116 WP-S: a detachable session; `detachedAt` while no client is attached. */
  detachable?: boolean;
  detachedAt?: string;
}
/**
 * Why a session ended (D116 N15), as the runtime knows it: `exited` its own
 * command ended; `terminated` an explicit end; `revoked` its authorization
 * went (jump revoke, account deactivation); `ttl` a detached session's idle
 * time ran out; `client-lost` a session that can't detach lost its client
 * (also across a kernel restart); `app-stopped` its instance's environment
 * ended; `broker-recreated`, `engine-restarted`, `host-rebooted` a
 * `conditional` prerequisite stopped holding; `unknown` none of these is
 * provable.
 */
export const SESSION_END_REASONS = Object.freeze([
  'exited', 'terminated', 'revoked', 'ttl', 'client-lost',
  'app-stopped', 'broker-recreated', 'engine-restarted', 'host-rebooted', 'unknown',
] as const);
export type SessionEndReason = typeof SESSION_END_REASONS[number];
/** The reasons a kernel gives an explicit end. */
export type SessionEndRequest = Extract<SessionEndReason, 'terminated' | 'revoked' | 'ttl'>;

/** A session that ended, with its reason (D116 N15). Plain data. */
export interface RuntimeSessionEnded {
  sessionId: string;
  instanceId: string;
  kind: SessionSpec['kind'];
  userId?: string;
  reason: SessionEndReason;
  endedAt: string;
}

/** The outcome of `reconcile()`: the sessions still open, and those that ended while nobody watched. */
export interface RuntimeSessionReconcile {
  open: RuntimeSessionInfo[];
  ended: RuntimeSessionEnded[];
}

/** `execution.interactive` session management (present ⇔ `sessionExec`). */
export interface RuntimeSessions {
  list(): RuntimeSessionInfo[];
  /** `sessions.terminate`: every process of the session ends and its mounts go; `reason` is recorded (default `terminated`). */
  end(sessionId: string, reason?: SessionEndRequest): Promise<boolean>;
  /**
   * `sessions.reconcile` (present ⇔ that feature is not `unsupported`): after a
   * kernel restart, matches the persisted session records against what still
   * runs. A record whose session is gone is reported ended with its reason
   * (never listed as open); a session process without a record is ended (never
   * a duplicate). Idempotent.
   */
  reconcile?(): Promise<RuntimeSessionReconcile>;
  /**
   * `sessions.detach` (present ⇔ that feature is not `unsupported`): one client for an open detachable
   * session. The kernel re-authorized the caller first (S1: the session's own user only). A previous client
   * is told and let go (S2, takeover); `attached` reports what was kept while detached (S5).
   */
  attach?(sessionId: string, size: { cols: number; rows: number }, onOutput: (channel: 1 | 2, data: Buffer) => void): Promise<RuntimeExecSession>;
  /** The sessions that ended recently (bounded retention), newest first. */
  ended?(): RuntimeSessionEnded[];
}

/**
 * A process running in a workload (a session, an exec), its stdio streamed
 * (`aura jump`, `aura exec`). A stream handle, not data: it never crosses
 * a process boundary as is.
 */
export interface RuntimeExecSession {
  input(data: Buffer): void;
  /** Close the process's stdin (non-TTY: EOF). */
  endInput(): void;
  resize(cols: number, rows: number): void;
  /**
   * A signal for the process. With a TTY, INT, QUIT and TSTP go in as the
   * terminal's control characters; anything else (and every signal without a
   * TTY) ends the session where the runtime cannot signal an exec process.
   * Returns false when the session was ended instead.
   */
  signal(sig: string): boolean;
  close(): void;
  /** The exit code; null when it could not be read (the session was cut). */
  readonly exited: Promise<number | null>;
  /**
   * D116 WP-S, a reattach only: what the session kept while detached. `dropped` > 0: the output ring was
   * full and that many bytes were lost (the client is told explicitly; the stream also carries a notice).
   */
  readonly attached?: { buffered: number; dropped: number };
}

/** A process to run in an associated workload (5b-2 D-X: `jump --sidecar`, `exec sc`), with the workload's own user unless `user`. */
export interface RuntimeWorkloadExec {
  argv: string[];
  tty: boolean;
  env: Record<string, string>;
  cols: number;
  rows: number;
  /** Attach stdin (absent: the runtime's default for the kind of session). */
  attachStdin?: boolean;
  user?: string;
  workdir?: string;
}

/** A workload's output (`aura logs`): `out` or `err`. */
export type RuntimeOutputStream = 'out' | 'err';
export interface RuntimeLogsRequest { tail?: number; since?: number; timestamps?: boolean; follow?: boolean }
/** A running read of a log: `done` resolves when the output ends (never, while following, until `close`). */
export interface RuntimeLogsStream { done: Promise<void>; close(): void }
/** Reads a workload's log (`observability.logs`, 5b-2 D-X); `onChunk` gets each piece as it comes. */
export type RuntimeLogs = (id: string, req: RuntimeLogsRequest, onChunk: (stream: RuntimeOutputStream, data: Buffer) => void) => Promise<RuntimeLogsStream>;

/**
 * An associated workload as its runtime keeps it (Phase 6 D-S): its state and
 * the tags it was created with. The kernel's record of an OS sidecar travels
 * as one tag until Phase 8 moves that desired state into the kernel; the
 * tags are actual state, reported only.
 */
export interface RuntimeWorkloadState {
  /** The runtime's handle of it, also where it is reached on the runtime's network (opaque to the kernel). */
  ref: string;
  /** The runtime's word for its state (`running`, `exited`, `created`, ...). */
  state: string;
  tags: Record<string, string>;
  /** Restarts by the runtime's restart policy since it was created. */
  restarts: number;
}
/** One OS-managed workload of a listing: its ref, its instance, its state (per-instance listings) and the kernel's record. */
export interface RuntimeManagedWorkload { ref: string; instanceId: string; state?: string; record?: string }

/**
 * One OS sidecar as the kernel decided it (Phase 6 D-S): the resolved spec
 * (sidecar-spec.ts: what the app may run, checked against its templates and
 * permissions), the record the runtime keeps with it, the env and the
 * identity pieces. The runtime only realises it (its own argv, network,
 * tools and mount-root wiring). Plain data; `home` carries host fields only
 * for a runtime with `hostFilesystem` (A4).
 */
export interface RuntimeWorkloadCreate {
  instanceId: string;
  appId: string;
  spec: ResolvedSidecarSpec;
  /** The kernel's record (JSON), kept with the workload; `owner`: the sidecar that spawned it. */
  record: string;
  owner?: string;
  /** Inherited, then the spec's own (the runtime adds HOME and the identity after it). */
  env: Record<string, string>;
  /**
   * D108 setup secrets by variable (they win over `env`; HOME and the
   * identity still win over them). Owner decision 3: the runtime never puts
   * one on a process argument line (container: a 0600 env file that lives
   * only for the create). Present only when there is one.
   */
  secretEnv?: Record<string, string>;
  /** D89: its own workload token when the spec inherits the identity. */
  token: string | null;
  /** D65: the parent's App Home when the spec inherits it. */
  home: ResolvedHome | null;
  /** The parent's process identity (P5-3: an inheritHome base-image sidecar is the app's own code). */
  parentIdentity?: SpawnIdentity;
  /** The app's permissions when the spec inherits them. */
  permissions?: string[];
}
/** A registry login for one image pull (nexus `PullCredential`): named by its source, written to a throwaway auth file. */
export interface RuntimePullCredential {
  readonly source: string;
  authFile(): { dir: string; dispose(): void };
  /** Registry output with the secret masked. */
  redact(text: string): string;
}
/** A one-shot command in a running workload, its output captured (`POST …/sidecars/:name/exec`). */
export interface RuntimeWorkloadRun {
  argv: string[];
  user?: string;
  workdir?: string;
  env?: Record<string, string>;
  /** Small stdin payload. */
  stdin?: string;
  timeoutMs: number;
}
export interface RuntimeWorkloadRunResult { exitCode: number | null; stdout: string; stderr: string; truncated: boolean; timedOut: boolean }

/**
 * `workload.dynamic`: associated workloads (sidecars; present ⇔ `sidecars`).
 * The kernel (SidecarManager) decides what runs, for whom, with which
 * tokens, tools and mounts; the runtime creates, starts, lists, inspects and
 * removes (Phase 6 D-S). Refusals throw with the runtime's own words.
 */
export interface RuntimeWorkloads {
  /** Every associated workload; null when the runtime could not be read (never reap on that). */
  list(): Promise<SidecarInfo[] | null>;
  remove(workloadIds: string[]): void;
  /** Removes an instance's app-spawned workloads; those the kept services name stay (a restart). */
  removeOf(instanceId: string, opts?: { keepServices?: string[] }): number;
  /** Runs a process in a running workload (by its listed id); refusals are `RuntimeExecError`s. */
  exec(workloadId: string, spec: RuntimeWorkloadExec, onOutput: (channel: 1 | 2, data: Buffer) => void): Promise<RuntimeExecSession>;
  /** A workload's own output. */
  logs: RuntimeLogs;

  // OS sidecars (Phase 6 D-S).
  /** The ref of an instance's sidecar `name` (also its address, unless `host` names one). */
  ref(instanceId: string, name: string): string;
  /** Where the instance reaches its sidecar `name` (a name on its network, D121 O6); absent: its ref. */
  host?(instanceId: string, name: string): string;
  /** The OS-managed workloads of an instance, with state and record; throws when they can't be read. */
  listOf(instanceId: string): Promise<RuntimeManagedWorkload[]>;
  /** Every OS-managed workload (reconcile after a kernel restart); null when they can't be read. */
  listManaged(): Promise<RuntimeManagedWorkload[] | null>;
  /** Refs of the OS-managed workloads of an instance that sidecar `owner` spawned. */
  spawnedBy(instanceId: string, owner: string): Promise<string[]>;
  inspect(ref: string): Promise<RuntimeWorkloadState | null>;
  /** A runtime storage volume of that name exists (a pre-OS-sidecar per-app volume). */
  storageExists(name: string): Promise<boolean>;
  /**
   * The image is present (fetched once, concurrent callers with the same
   * credential share the fetch). `credential` is asked only when it is
   * missing; its login goes into a throwaway auth file, never argv, env or an
   * error. Throws when it can't be fetched; the error's `output` is the
   * registry's (redacted) words, for the kernel's auth classification.
   */
  prepareImage(image: string, credential?: () => Promise<RuntimePullCredential | null>): Promise<void>;
  /** The env an instance's own workload runs with. */
  instanceEnv(instanceId: string): Promise<Record<string, string>>;
  /** Runs the spec's one-shot seed in a throwaway workload on its storage; throws with its output. */
  seed(req: { instanceId: string; spec: ResolvedSidecarSpec; env: Record<string, string>; secretEnv?: Record<string, string> }): Promise<void>;
  /** Creates the workload (not started); its id. Throws, leaving nothing behind. */
  create(req: RuntimeWorkloadCreate): Promise<string>;
  /** Starts a created workload and checks it stays up; on failure it is removed and the call throws with its last words. */
  start(id: string, ref: string): Promise<void>;
  /**
   * D107: the instance's own container (re)joins its workload network, so it
   * reaches its isolated workloads again after it restarted (adopt,
   * reconcile). Throws when it can't.
   */
  attachInstance(instanceId: string): Promise<void>;
  /** Removes a workload; throws when the runtime could not (`quiet`: never throws). */
  destroy(ref: string, opts?: { quiet?: boolean }): Promise<void>;
  /** A one-shot command in a running workload, output captured. */
  run(ref: string, req: RuntimeWorkloadRun): Promise<RuntimeWorkloadRunResult>;
  /** The tail of a workload's output; throws when it can't be read. */
  output(ref: string, opts: { tail: number; since?: string; timestamps?: boolean }): Promise<{ stdout: string; stderr: string }>;
  /** Its last 20 lines of output, trimmed (a failure report). */
  lastWords(ref: string): Promise<string>;
}

/** The logical tool grant (D100 §5): tool ids, never a host directory. */
export interface RuntimeToolSet { tools: AppManifest['tools'] }
/** One provisioned tool of an instance, as its runtime sees it (`tools.status`). */
export interface RuntimeToolEntry {
  name: string;
  /** How the entry is provisioned: `hardlink`, `file`, `symlink` (legacy, advisory) or `unknown`. */
  kind: string;
  /** A symlink's target inside the workload; null otherwise. */
  target: string | null;
  /** The tool and the libraries it needs are there. */
  resolves: boolean;
  libs: { needed: number; missing: string[] };
}
/** What an instance's tools are, as provisioned (`tools.status`, 5b-2 D-C; `GET /api/admin/inspect-tools`). Reported only. */
export interface RuntimeToolsStatus {
  /** The instance has a provisioned tool set at all. */
  provisioned: boolean;
  entries: RuntimeToolEntry[];
  /** The granted libraries' sonames; null when the instance has none provisioned. */
  libs: string[] | null;
}
/** `tools.*`: physical provisioning of `/aura/my-tools` (present ⇔ `hostFilesystem` in this release). */
export interface RuntimeTools {
  /** Applies the grant to a running instance; `applied` only when the provider made it so. */
  apply(instanceId: string, set: RuntimeToolSet): RuntimeOperationResult;
  /** What is provisioned for the instance now. */
  status(instanceId: string): RuntimeToolsStatus;
}

/**
 * Read-only diagnostics a runtime can answer (D100 §§11, 16; 5b-2 D-R, D-C):
 * reported, never enforced. Every member is optional; a missing one is
 * reported as not inspectable, never guessed. Instance ids only: the module
 * maps them to its own workloads.
 */
export interface RuntimeDiagnostics {
  /**
   * What the workload wrote into its own root filesystem outside every mount
   * (`aura admin contract`, the dataDir report): one change per line,
   * `A|C|D <path>` (added, changed, deleted). Null when it can't be read.
   */
  inspectWrites?(instanceId: string): Promise<string[] | null>;
  /** The workload's mounts as it sees them (destination, writable). Null when they can't be read. */
  workloadMounts?(instanceId: string): Promise<Array<{ destination: string; rw: boolean }> | null>;
  /**
   * `aura cap doctor`: runs the tools probe (`script`, which prints its report
   * on stdout) in a fresh, short-lived sandbox of this runtime over the
   * toolchain store (`binDir`, `libDir`: its binaries and libraries, with the
   * libraries on `LD_LIBRARY_PATH`). `skipped`: the probe could not run here.
   */
  probeTools?(probe: { script: string; binDir: string; libDir: string }): { stdout: string } | { skipped: string; missing?: string };
  /**
   * The runtime's handle of this installation's data store as its own workloads mount it (container: the resolved
   * app-data volume), for kernel tooling that starts such a workload itself (system patches' builder). Throws when it
   * is not resolved: there is no guessed default (D121 F7: a guessed name can be another installation's store).
   */
  dataVolume?(): string;
}

/**
 * One cross-app bind as the kernel resolved it (Phase 6 D-M): MountManager
 * decides the source (kind, nesting, closed sources), the destination under
 * the consumer's mount root, the mode and a D80 idmapping; the runtime only
 * binds. Host paths as the runtime's host sees them (`hostPath`): a runtime
 * with `hostFilesystem` only (A4).
 */
export interface RuntimeMountBind {
  source: string;
  dest: string;
  mode: 'ro' | 'rw';
  /** D80: the on-disk owner (`from`, `uid:gid`) shows as the consumer (`to`) inside the bind only. */
  idmap?: { from: string; to: string };
}
/** One line of a consumer's own mount table: where, and its options (`ro`, `idmapped`, ...). */
export interface RuntimeMountEntry { destination: string; options: string[] }
/** What a consumer's own mount table says about a promised bind. */
export type RuntimeMountCheck = 'ok' | 'unreadable' | 'missing' | 'writable' | 'not-idmapped';
/**
 * `mount.*` (present ⇔ `mounts`; Phase 6 D-M): live binds into a running
 * consumer (an instance, or its OS sidecar `<instanceId>--<name>`). The
 * kernel keeps kinds, persistence, fan-out and authorization; the runtime
 * attaches, detaches, lists and verifies. Synchronous and terminal; a
 * failure throws with the runtime's words.
 */
export interface RuntimeMounts {
  /** Live mounts work on this host at all (propagation into running workloads). */
  capable(): { ok: boolean; reason?: string };
  /** D80: idmapped binds work here (probed at boot; fail closed until then). */
  idmapProbe(): { ok: boolean; reason?: string };
  /** The kernel-side dir a consumer's binds land under. */
  rootDir(consumer: string): string;
  /** A kernel-side path as the runtime's host sees it (bind sources and destinations). */
  hostPath(shellPath: string): string;
  /** Where a consumer's binds appear: its mount root (`canonical`) or, without one, under its data dir (`legacy`). */
  rootOf(consumer: string): 'canonical' | 'legacy';
  attach(consumer: string, bind: RuntimeMountBind): void;
  /** Ends every bind stacked at `dest` (a host path); throws when the runtime could not. */
  detach(consumer: string, dest: string): void;
  /** The consumer's own mount table; null when it can't be read. */
  table(consumer: string): RuntimeMountEntry[] | null;
  /** Whether a promised bind arrived in the consumer as promised. */
  verify(consumer: string, expect: { path: string; mode: 'ro' | 'rw'; idmap: boolean }): RuntimeMountCheck;
}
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
  /** Every live exposure; [] when they can't be read. */
  list(): RuntimeExposure[];
  /** Realises one; throws (nothing left behind) when it can't. */
  expose(req: RuntimeExposeRequest): Promise<RuntimeExposure>;
  /** Ends one by its handle; throws when the runtime could not. */
  remove(containerName: string): void;
}
/**
 * `build.execute` (5b-2 D-B): app builds and dependency provisioning in a
 * throwaway sandbox of this runtime, never in the app and never in the
 * kernel. The kernel decides when and stages the result; the runtime only
 * runs it. `appDir` is a host path (A4: a runtime with `hostFilesystem`). The
 * AuraOS release builder is OS infrastructure, outside ARI.
 */
export interface RuntimeBuild {
  /** `astro build` the app's sources into its staging dir, within `limits` (D106). */
  build(spec: { appId: string; appDir: string; timeoutMs?: number; limits?: ResourceLimits }): Promise<{ ok: boolean; output: string }>;
  /** Installs the app's dependencies (its package manager's tree, the `@aura/*` packages), within `limits` (D106). */
  provision(spec: { appId: string; appDir: string; runtime: 'astro' | 'raw'; onLine?: (line: string) => void; limits?: ResourceLimits }): Promise<{ ok: boolean; output: string }>;
}

/**
 * `resources.limits` (D106): what a build or check workload may use, as
 * plain data, runtime-independent. A runtime that declares the feature
 * enforces every field given (the container: `runtimes/container/limits.ts`
 * `limitArgs`); an invalid record is refused with `invalid-resource-limits`;
 * a runtime without the feature is never handed one (the kernel fails closed).
 * App instances stay `unsupported` until BT-M2 quotas.
 */
export interface ResourceLimits {
  cpus?: number;
  memoryBytes?: number;
  pids?: number;
}
/** The limits a `ResourceLimits` record can carry, each reported in the `resources.limits` feature's constraints. */
export const RESOURCE_LIMIT_KEYS = Object.freeze(['cpus', 'memoryBytes', 'pids'] as const);

/**
 * The workload a limit is for (D114 A3, G2): `build` (build, provision and
 * check workloads) or `instance` (an app instance). A runtime declares an
 * unsupported scope in the feature's constraints (`instances: 'unsupported'`);
 * an absent scope constraint counts as `supported`, like the per-key ones.
 */
export type ResourceLimitScope = 'build' | 'instance';
export const RESOURCE_LIMITS_FEATURE = 'resources.limits';
/** The `resources.limits` constraint that says whether app instances are limited (D114 A3). */
export const INSTANCE_LIMITS_CONSTRAINT = 'instances';

/**
 * The parts of `limits` a runtime does NOT enforce for a workload of `scope`,
 * by its `resources.limits` feature: the feature itself unsupported, the scope
 * not supported (`instance`: constraint `instances`), or a requested limit
 * whose constraint is not `supported` (conditional counts as not enforced).
 * Named `resources.limits.<key>`. Requested limits are mandatory (D106):
 * any part missing refuses the whole workload; partial enforcement is a refusal.
 */
export function unenforcedLimits(features: readonly RuntimeFeature[], limits: ResourceLimits, scope: ResourceLimitScope = 'build'): string[] {
  const f = features.find((x) => x.id === RESOURCE_LIMITS_FEATURE);
  const scoped = scope !== 'instance' || (f?.constraints?.[INSTANCE_LIMITS_CONSTRAINT] ?? 'supported') === 'supported';
  return RESOURCE_LIMIT_KEYS.filter((k) => limits[k] !== undefined
    && (f?.support !== 'supported' || !scoped || (f.constraints?.[k] ?? 'supported') !== 'supported')).map((k) => `resources.limits.${k}`);
}

/** The network isolation a workload may require (D107): its instance's own network only. */
export type WorkloadNetworkIsolation = 'instance';

/** `network.isolation.<level>` when the runtime does not enforce `level` for associated workloads, else []. */
export function unenforcedNetworkIsolation(features: readonly RuntimeFeature[], level: WorkloadNetworkIsolation): string[] {
  const f = features.find((x) => x.id === 'network.isolation');
  return f?.support === 'supported' && f.constraints?.['workloadIsolation'] === level ? [] : [`network.isolation.${level}`];
}

/**
 * Refuses (throws `RuntimeFeatureError`, D105 shape) unless `module` isolates
 * associated workloads at `level` (D107: mandatory, never silently put on a
 * shared network). The kernel checks before it asks for such a workload; a
 * provider checks again before it creates one.
 */
export function requireNetworkIsolation(
  module: Pick<RuntimeModule, 'descriptor' | 'capabilities' | 'featureOverrides'>, settings: RuntimeSettings, level: WorkloadNetworkIsolation,
  others: ReadonlyArray<Pick<RuntimeModule, 'descriptor' | 'capabilities' | 'featureOverrides' | 'workloads'>> = [],
): void {
  const missing = unenforcedNetworkIsolation(moduleFeatures(module, settings), level);
  if (!missing.length) return;
  const id = module.descriptor.id;
  const suggest = others.filter((m) => m.descriptor.id !== id && m.workloads && !unenforcedNetworkIsolation(moduleFeatures(m, settings), level).length)
    .map((m) => m.descriptor.id);
  throw new RuntimeFeatureError(id, missing,
    `runtime ${id} can't put a workload on its instance's own network: the isolation is mandatory, so it is not created (never on a shared network)`,
    suggest,
    suggest.length
      ? `run the app on a runtime that isolates its workloads (${suggest.join(', ')}): the owner moves it with aura runtime set <app> <runtime>`
      : 'no installed runtime isolates workloads per instance; aura runtime show <id> lists each runtime\'s network.isolation');
}

/** The session lifecycle features (D116 N13). */
export type SessionFeatureId = Extract<RuntimeFeatureId, `sessions.${string}`>;

/**
 * The session features of `features` that `needs` asks for and the runtime
 * cannot give: `unsupported` ones always; `conditional` ones only when they
 * name no prerequisite (an undeclared condition is never accepted).
 */
export function unmetSessionFeatures(features: readonly RuntimeFeature[], needs: readonly SessionFeatureId[]): SessionFeatureId[] {
  return needs.filter((id) => {
    const f = features.find((x) => x.id === id);
    return !f || f.support === 'unsupported' || (f.support === 'conditional' && !f.prerequisites?.length);
  });
}

/**
 * D116 N13/N14: refuses (throws `RuntimeFeatureError`, D105 shape) unless
 * `module` provides every session lifecycle guarantee `needs` names. The
 * kernel calls it before it creates a session (`sessions.terminate`; a
 * detachable one also `sessions.detach` and `sessions.reconcile`) and before
 * a reattach. Never a downgrade to a non-detachable session, never another
 * runtime chosen for it: `suggest` only names where it could run.
 */
export function requireSessionFeatures(
  module: Pick<RuntimeModule, 'descriptor' | 'capabilities' | 'featureOverrides'>, settings: RuntimeSettings, needs: readonly SessionFeatureId[],
  others: ReadonlyArray<Pick<RuntimeModule, 'descriptor' | 'capabilities' | 'featureOverrides' | 'sessions'>> = [],
): void {
  const missing = unmetSessionFeatures(moduleFeatures(module, settings), needs);
  if (!missing.length) return;
  const id = module.descriptor.id;
  const suggest = others.filter((m) => m.descriptor.id !== id && m.sessions && !unmetSessionFeatures(moduleFeatures(m, settings), needs).length)
    .map((m) => m.descriptor.id);
  throw new RuntimeFeatureError(id, missing,
    `runtime ${id} can't give this session ${missing.join(', ')}: the guarantee is required, so the session is not opened (never a weaker one)`,
    suggest,
    suggest.length
      ? `run the app on a runtime that provides it (${suggest.join(', ')}): the owner moves it with aura runtime set <app> <runtime>`
      : 'no installed runtime provides it; aura runtime show <id> lists each runtime\'s sessions.* features');
}

/** What the kernel knows about one requested root session (D116 J7): the facts its prerequisites are judged on. */
export interface RootSessionFacts {
  /** The target as the user named it (an instance id or `master`). */
  target: string;
  /** `private`: the user's Private Home, idmapped; `root`: the independent root HOME (/root). */
  home: 'private' | 'root';
  /** The owner's D64 option `aura-root` is `enabled`. */
  rootEnabled: boolean;
  /** An idmapped mount works on the data filesystem (D80 probe). */
  idmap: boolean;
}

/**
 * D116 J7 (§4, §4.1): refuses (throws `RuntimeFeatureError`, D105 shape) unless `module` can run this root
 * session. `unsupported` (or absent): refused before any session exists, the target stays available in normal
 * user mode. `conditional`: each named prerequisite is judged on `facts`; an unmet one (or one this kernel does
 * not know) refuses with the configuration it needs and how to enable it. Never a silent fallback to a user
 * session, and nothing is reconfigured here.
 */
export function requireRootSession(
  module: Pick<RuntimeModule, 'descriptor' | 'capabilities' | 'featureOverrides'>, settings: RuntimeSettings, facts: RootSessionFacts,
): void {
  const id = module.descriptor.id;
  const f = moduleFeatures(module, settings).find((x) => x.id === 'sessions.identity.root');
  if (!f || f.support === 'unsupported') {
    throw new RuntimeFeatureError(id, ['sessions.identity.root'],
      `Cannot create root session.\n\nTarget: ${facts.target}\nRuntime: ${id}\nReason: Root sessions are not supported by this runtime.\n\nThe application remains available in normal user mode.`,
      [], 'aura runtime show <id> lists each runtime\'s sessions.identity.root');
  }
  if (f.support === 'supported') return;
  const unmet = (f.prerequisites ?? []).filter((p) => (p === 'root-option-enabled' ? !facts.rootEnabled
    : p === 'idmap-mounts' ? facts.home === 'private' && !facts.idmap
      : !(SESSION_RUNTIME_PREREQUISITES as readonly string[]).includes(p)));
  if (!f.prerequisites?.length) unmet.push('root-option-enabled');
  if (!unmet.length) return;
  const need = unmet.map((p) => (p === 'root-option-enabled'
    ? 'the security option aura-root = enabled (the owner: aura admin security set aura-root enabled; password approval)'
    : p === 'idmap-mounts'
      ? 'idmapped mounts on the data filesystem, for root with your Private Home (never a chown instead); without them use --root --root-home'
      : p));
  throw new RuntimeFeatureError(id, ['sessions.identity.root'],
    `Root sessions are supported by this runtime,\nbut root execution is not enabled in its current configuration.\n\nRuntime: ${id}\nTarget: ${facts.target}\nRequired configuration: ${need.join('; ')}\n\nEnable the required runtime configuration and retry.`,
    [], unmet.includes('idmap-mounts') && !unmet.includes('root-option-enabled') ? 'aura jump <target> --root --root-home (the independent root HOME) needs no idmapped mount' : undefined);
}

/**
 * Refuses (throws `RuntimeFeatureError`, D105 shape) unless `module` enforces
 * every requested limit. The one check: the kernel calls it before handing a
 * build or check workload to a runtime, and a provider may call it again
 * before running one. `others` are the modules a `suggest` may name.
 */
export function requireLimits(
  module: Pick<RuntimeModule, 'descriptor' | 'capabilities' | 'featureOverrides'>, settings: RuntimeSettings, limits: ResourceLimits,
  others: ReadonlyArray<Pick<RuntimeModule, 'descriptor' | 'capabilities' | 'featureOverrides' | 'build'>> = [],
): void {
  const missing = unenforcedLimits(moduleFeatures(module, settings), limits);
  if (!missing.length) return;
  const id = module.descriptor.id;
  const suggest = others.filter((m) => m.descriptor.id !== id && m.build && !unenforcedLimits(moduleFeatures(m, settings), limits).length)
    .map((m) => m.descriptor.id);
  throw new RuntimeFeatureError(id, missing,
    `runtime ${id} can't enforce ${missing.join(', ')}: the requested limits are mandatory, so the workload is not run (never without them)`,
    suggest,
    suggest.length
      ? `run it on a runtime that enforces every requested limit (${suggest.join(', ')}); aura runtime show <id> lists each runtime's resources.limits`
      : 'no installed runtime enforces every requested limit; aura runtime show <id> lists what each runtime enforces');
}

/**
 * Module actions (D100 §4 "runtime", diagnostics): owner and diagnose
 * operations a runtime offers beyond the instance contract. The kernel (or
 * the route) authorizes, approves and audits; the action only executes, on
 * the executor it is handed. Input and output are plain data.
 */
export interface RuntimeActionHost {
  /** Runs one program by argv (no shell); returns its output, throws with it on failure. */
  run(file: string, args: readonly string[], opts: { timeoutMs: number; cwd?: string }): string;
}
export interface RuntimeAction {
  title: string;
  /** Changes the host (needs an owner action); false: a read-only diagnostic. */
  mutating: boolean;
  run(input: Record<string, unknown>, host: RuntimeActionHost): Promise<Record<string, unknown>>;
}

/** The feature each implemented group stands for: present exactly when it is supported. */
export const GROUP_FEATURE = Object.freeze({
  adoption: 'instance.adoption',
  sessions: 'execution.interactive',
  workloads: 'workload.dynamic',
  tools: 'tools.provision',
  usage: 'observability.metrics',
  endpoints: 'network.endpointExposure',
  build: 'build.execute',
  mounts: 'mount.attach',
} as const satisfies Record<string, RuntimeFeatureId>);
export type RuntimeGroupName = keyof typeof GROUP_FEATURE;

/**
 * Why a module's groups and features disagree (a group without its
 * feature, or a supported feature without its group), or null.
 */
export function groupMismatch(module: Pick<RuntimeModule, RuntimeGroupName>, features: readonly RuntimeFeature[]): string | null {
  for (const [group, feature] of Object.entries(GROUP_FEATURE) as Array<[RuntimeGroupName, RuntimeFeatureId]>) {
    const supported = features.find((f) => f.id === feature)?.support !== 'unsupported';
    const present = module[group] !== undefined;
    if (supported !== present) return `group ${group} is ${present ? 'present' : 'missing'} but feature ${feature} is ${supported ? 'supported' : 'unsupported'}`;
  }
  return null;
}

/**
 * A runtime module as the registry holds it in this release: the contract's
 * descriptor, capabilities, health, endpoint and lifecycle hooks, over
 * today's `SandboxRunner` for the instance operations (5b CR/PR move the
 * built-ins into `runtimes/<id>/` behind full `AuraRuntime` adapters).
 */
export interface RuntimeModule extends Pick<AuraRuntime,
  'descriptor' | 'capabilities' | 'health' | 'endpoint' | 'migrateSettings' | 'enable' | 'disable' | 'applySettings'> {
  readonly runner: SandboxRunner;
  /**
   * The runtime's own boot step (D121 O4 seam, Phase 8 D7): the lifecycle calls it first in its boot
   * reconciliation, before adoption and the survivor reconcile. No built-in runtime has one yet (inert);
   * the container runtime's duplicate-identity guard (O4) goes here. A failure is logged, never fatal here.
   */
  init?(): Promise<void>;
  /** Extra checks on top of the schema (e.g. a placement this release cannot run). Throws `RuntimeSettingsError`. */
  checkSettings?(settings: RuntimeSettings): void;
  /** `conditional`, apply modes and constraints on top of the derived features (D100 §12). */
  featureOverrides?(settings: RuntimeSettings): RuntimeFeatureOverrides;

  // Capability groups (present ⇔ their feature is supported; `GROUP_FEATURE`).
  readonly adoption?: RuntimeAdoption;
  readonly sessions?: RuntimeSessions;
  readonly workloads?: RuntimeWorkloads;
  readonly tools?: RuntimeTools;
  readonly endpoints?: RuntimeEndpoints;
  readonly build?: RuntimeBuild;
  readonly mounts?: RuntimeMounts;
  /** Orphan app processes in the runtime's process space (no feature of its own; D-#11). */
  readonly orphans?: RuntimeOrphans;
  /**
   * An instance's own output as its runtime keeps it (5b-2 D-X). Absent: the
   * kernel reads the runner's output ring (`outputLog`), or there is none.
   */
  readonly logs?: RuntimeLogs;
  /** Read-only diagnostics (no feature of its own: a missing member is reported as not inspectable). */
  readonly diagnostics?: RuntimeDiagnostics;
  /**
   * D121 ownership (no feature of its own; `ownership.ts`): the owned / foreign /
   * ambiguous report, the adopt preview and the GC plan, read-only. Every
   * built-in declares it; the conformance kit checks its semantics.
   */
  readonly ownership?: RuntimeOwnership;
  /** Live usage by instance id and workload id (a record, never a `Map`). */
  usage?(req: { instanceIds: string[]; sidecarIds: string[] }): Promise<RuntimeUsage>;
  /** Owner and diagnose actions, by id (`aura runtime`, the admin routes). */
  readonly actions?: Readonly<Record<string, RuntimeAction>>;
  /**
   * The host switches this module reads (D64/D92: each is a security option),
   * with their values here, for display only (`aura runtime show`, Settings):
   * clients render them by name, never by the runtime's id. Null: unset.
   */
  hostSwitches?(): Record<string, string | null>;
}

/** A module's features under its settings: the derived view plus its overrides. */
export function moduleFeatures(module: Pick<RuntimeModule, 'capabilities' | 'featureOverrides'>, settings: RuntimeSettings): RuntimeFeature[] {
  return featuresOf(module.capabilities(settings), module.featureOverrides?.(settings));
}

/** The health of a module that has nothing to check: always ok. */
export const HEALTHY: RuntimeHealth = Object.freeze({ status: 'ok', checks: [] }) as RuntimeHealth;

/** Why a health blocks starts (`unavailable`), joined from its failed checks; null when it does not. */
export function healthRefusal(h: RuntimeHealth): string | null {
  if (h.status !== 'unavailable') return null;
  const failed = h.checks.filter((c) => !c.ok).map((c) => c.detail ?? c.id);
  return failed.length ? failed.join('; ') : 'unavailable';
}

/**
 * The ARI refusal (ARI §4.3): a module this kernel must not load, as a
 * `RuntimeModuleError` with a code, or null. An `ari` above `ARI_VERSION` is
 * "runtime X needs ARI n"; an id outside `RUNTIME_ID_PATTERN`, a version that
 * is not semver or a settings version below 1 is an invalid descriptor.
 */
export function ariRefusal(d: Pick<RuntimeDescriptor, 'id' | 'version' | 'ari' | 'settingsVersion'>): RuntimeModuleError | null {
  const id = typeof d.id === 'string' ? d.id : String(d.id);
  if (!RUNTIME_ID_PATTERN.test(id)) return new RuntimeModuleError('invalid-runtime-id', id, `runtime id ${JSON.stringify(id)} is not valid (${RUNTIME_ID_PATTERN})`);
  if (!Number.isInteger(d.ari) || d.ari < 1) return new RuntimeModuleError('invalid-descriptor', id, `runtime ${id} declares no valid ARI version`);
  // The one unknown-major refusal (contract/types.ts, D48), shared with the app contract.
  const major = refuseUnknownMajor('ari', id, d.ari, ARI_VERSION);
  if (major) return new RuntimeModuleError(major.code, id, major.message);
  if (typeof d.version !== 'string' || !RUNTIME_VERSION_PATTERN.test(d.version)) return new RuntimeModuleError('invalid-descriptor', id, `runtime ${id} has no semver version`);
  if (!Number.isInteger(d.settingsVersion) || d.settingsVersion < 1) return new RuntimeModuleError('invalid-descriptor', id, `runtime ${id} has no valid settings version`);
  return null;
}

/** An instance's endpoint from today's runner surface (`getHost`/`getPort`/`addresses`). */
export function runnerEndpoint(runner: Pick<SandboxRunner, 'getHost' | 'getPort' | 'addresses'>, instanceId: string): RuntimeEndpoint | null {
  const host = runner.getHost(instanceId);
  const port = runner.getPort(instanceId);
  if (host === null || port === null) return null;
  const address = runner.addresses?.(instanceId)?.[0];
  return { host, port, ...(address ? { address } : {}) };
}
