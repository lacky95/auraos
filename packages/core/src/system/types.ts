/**
 * The system bootstrap contract (Phase 6 K, D73/D76/D77/D78): a leaf file,
 * plain data and signatures only. `bootSystem()` (system/bootstrap.ts) is the
 * implementation; the server layer (the shell's `lib/bootHooks.ts`) composes
 * it with its hooks.
 */
import type { BaseImage } from '../builds/index.js';
import type { InfraBootStatus } from '../infra/types.js';
import type { InstanceRestartResult } from '../app-manager/lifecycle-types.js';

/** The two build compositions of the one shell project (D76). */
export type Composition = 'server' | 'desktop';

/** Who started the kernel: the production server or the dev server plugin. */
export type BootEntry = 'server.mjs' | 'astro-dev';

/** Hooks of the server layer run in every composition; Web Shell hooks only in `desktop`. */
export type BootHookLayer = 'server' | 'webshell';

export interface BootHook {
  /** For the log and `status.json`. */
  name: string;
  layer: BootHookLayer;
  /**
   * `beforeApps`: after the KV and the notification service, before the app
   * manager starts anything (the base-image readiness the onboarding card
   * shows). `ready` (default): after `AppManager.init()`, detached.
   */
  phase?: 'beforeApps' | 'ready';
  /** Never fails the boot: an error is logged and recorded. */
  run(ctx: BootHookContext): void | Promise<void>;
  /** Kernel shutdown, before the kernel stops (bounded by the shutdown budget). */
  shutdown?(): void | Promise<void>;
}

export interface BootHookContext {
  dataDir: string;
  /** No OS state in the KV before this boot (onboarding welcomes only those). */
  freshInstall: boolean;
  composition: Composition;
}

/** The kernel's environment, all optional: the defaults are today's env variables. */
export interface BootOptions {
  dataDir?: string;
  entry: BootEntry;
  composition?: Composition;
  hooks?: BootHook[];
  /** The shell owns the system mode (5b G, D80); the kernel asks it. */
  developerMode?: () => boolean;
  systemMode?: () => string;
  /** The access mode the server layer enforces (`off|report|enforce`), for `status.json`. */
  accessMode?: () => string;
  /** Runs right after the identity, before anything else (the system-mode file migration, G). */
  early?: (dataDir: string) => void;
  /** The process-wide signal handling: `server.mjs` and the dev plugin install it once. */
  handleSignals?: boolean;
  /** Tests only: replaces the kernel steps 1–5 (the hooks, status and shutdown stay real). */
  kernel?: (ctx: BootHookContext) => Promise<void>;
  /**
   * Phase 8 D7: the Web Shell's window placement around a restart (the lifecycle's `restart`), used in
   * the `desktop` composition only; absent or `server`: a restart places no window.
   */
  restartPlacement?: RestartPlacementPort;
}

/**
 * The Web Shell's window placement around a restart (D7; desktop only). The lifecycle snapshots before
 * the stop, places once the restored windows exist and once more 3 s later; the snapshot is opaque to it.
 */
export interface RestartPlacementPort {
  /** Where `viewIds` sit on `userId`'s desktop, read before the stop. Never throws (an unreadable desktop: nothing to place). */
  snapshot(userId: string, viewIds: string[]): Promise<unknown>;
  /** Put each restored window where its old one was (`dropped`: old windows that did not come back); true when it wrote. */
  place(userId: string, restored: InstanceRestartResult['restored'], dropped: string[], snapshot: unknown): Promise<boolean>;
}

/** One running app service as `status.json` reports it. */
export interface BootServiceStatus {
  state: string;
  readyAt?: string;
}

/** `/data/aura/boot/status.json` (v1). Written atomically by rename. */
export interface BootStatus {
  v: 1;
  bootstrapVersion: number;
  pid: number;
  systemId: string | null;
  identity: { ok: boolean; error?: string };
  /** D116 M2: the last boot that ran or resumed a user-id migration (absent when none ran). */
  userIdMigration?: { ran: 'migrated' | 'rolled-back' | 'failed'; journal?: string; error?: string; at: string };
  entry: BootEntry;
  composition: Composition;
  /** Phase 6b: the locked release; null in Developer Mode. */
  release: { id: string; commit: string } | null;
  systemMode: string | null;
  startedAt: string;
  kernelReadyAt: string | null;
  /**
   * Phase 6b U: false while a newly activated release verifies (`aura/boot/writes-held`
   * at boot); the middleware answers mutating calls 503 `release-verifying` until the
   * updater's accept-writes call (or the owner's choice after an abandoned activation).
   */
  acceptingWrites: boolean;
  acceptingWritesAt: string | null;
  appManagers: number;
  kv: { embedded: boolean; version: string | null };
  accessMode: string | null;
  services: Record<string, BootServiceStatus>;
  firstRequestAt: string | null;
  hooks: Record<string, { layer: BootHookLayer; ok: boolean; at: string; error?: string }>;
  /**
   * D80 Option A: the restart of the workloads that kept Developer-layout mounts after a switch to the Normal layout
   * (app-manager `DeveloperSurvivorReport`); absent in the Developer layout. The switch reports success only on `safe`.
   */
  developerSurvivors?: { state: 'safe' | 'incomplete' | 'unsafe' | 'unknown'; restarted: unknown[]; stopped: unknown[]; failed: unknown[]; error?: unknown } | null;
  /** D94 IC-5: what boot step 0 applied of the infrastructure config (null before step 0). */
  infra: InfraBootStatus | null;
  /** 8.SR L-B: this kernel keeps sealed-record generations (a later boot that finds it absent starts a new mark epoch). */
  sealGenerations?: 1;
  error?: string;
  stoppingAt?: string;
  stoppedAt?: string;
  stopReason?: string;
}

export type ShutdownReason = 'stop' | 'restart' | 'update';

export interface SystemHandle {
  /** Resolves when the kernel is ready (`kernelReadyAt`); rejects when the boot failed. */
  readonly ready: Promise<void>;
  isReady(): boolean;
  status(): BootStatus;
  /** Register a hook after the boot started; a `ready` hook on a ready system runs at once. */
  onReady(hook: BootHook): void;
  /** One kernel shutdown sequence (D77): container workloads keep running and are adopted next boot. */
  shutdown(reason?: ShutdownReason): Promise<void>;
  /** Soft restart: dispose the kernel part and run it again (the new module copy's code). */
  restartKernel(): Promise<void>;
  /** The middleware stamps the first request once. */
  noteFirstRequest(): void;
  /** Phase 6b U: the release verified, writes are accepted (`acceptingWritesAt`). Idempotent. */
  acceptWrites(): void;
  /** D4: the process-wide `aura-base` image (builds/BaseImage.ts): container spawns wait for it, the onboarding card shows it. */
  readonly baseImage: BaseImage;
}

/** What re-sealing one kind of record did (D47 reidentify). Counts only. */
export interface ReidentifyCounts { rekeyed: number; unverified: number }

/**
 * `aura system reidentify` (D47, Q-P8-5): what changed on a copied `/data`.
 * Categories and counts only, never a value, a key or an id of a session.
 */
export interface ReidentifyReport {
  systemId: { previous: string | null; current: string };
  /** identity.key before the run: `malformed` or `missing` means no record could verify. */
  identityKeyBefore: 'ok' | 'missing' | 'malformed';
  /** Key material replaced (file names, never contents). */
  rotated: string[];
  /** The records identity.key MACs, by kind: re-sealed under the new key, or left untrusted. */
  remac: Record<'user-records' | 'security-policy' | 'runtime-policy' | 'capability-registry' | 'app-config' | 'infra-validated' | 'installation-execution', ReidentifyCounts>;
  /** Sealed Context values (System, app and vault entries) under the new master key. */
  context: { resealed: number; unopened: number };
  /** Credentials of the original that stop working here, by category. */
  invalidated: Record<'login-sessions' | 'client-sessions' | 'api-keys' | 'approvals-in-flight' | 'setup-tickets' | 'lifecycle-tokens', number>;
  notes: string[];
}
