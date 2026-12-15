/**
 * The instance lifecycle contract (D97, Phase 8 Stage 0; frozen for wave 1).
 * The lifecycle engine stays in `app-manager`; D7 moves the bodies behind it
 * and the facade (`AppManager.ts`) delegates. Contract leaf: data records,
 * error codes and port interfaces only, type-only imports, no runtime code
 * (rule `contract-data-only`).
 *
 * Every method has the name, parameters and result of the AppManager member
 * it serves (tools/arch/appmanager-plan.json, module `app-manager`), so the
 * facade's delegation is one line per member.
 *
 * dep-check:ports InstanceLifecycle InstanceLookupPort InstanceExitPort InstanceRestart InstanceLivenessPort InstanceHookPort InstancePoolPort InstallationPort LifecyclePorts LifecycleBoot DeveloperLayoutExit
 */
import type { RelayGrant } from '../app-hosts/relayClaim.js';
import type { AppInstallation, AppRunAsMigration } from '../app-hosts/contracts.js';
import type { RuntimeDiagnostics, RuntimeFeature, RuntimeOrphanProcess, RuntimeToolsStatus } from '../runtimes/ari.js';
import type { MigrationApp, MigrationReport } from '../runtimes/migrateLegacy.js';
import type { ResolvedRuntime } from '../runtimes/registry.js';
import type { RespawnEntry } from '../runtimes/respawn.js';
import type { GcCause } from '../runtimes/ownership.js';
import type { RuntimeCapabilities } from '../runtimes/types.js';
import type { ResolvedHome } from '../homes/types.js';
import type { AppInstance, ResourceUsage, SidecarInfo } from '../types/instance.js';
import type { AppLifecycleState } from '../types/lifecycle.js';
import type { AppManifest } from '../types/manifest.js';
import type { InterfaceRegistryWriter } from '../interfaces/types.js';
import type { SetupBoundary } from '../setup/boundary.js';
import type { MaintenanceStartOptions, MaintenanceStartResult, StopReason, UpdateInstanceOptions, UpdateInstanceOutcome } from './maintenance.js';

/** The verified user a launch is for (D46). Absent: the OS itself, acting for the local owner. Same shape as AppManager's `LaunchUser`. */
export interface LaunchUser { userId?: string }

/** The error codes the lifecycle answers with (`code` on the thrown error or the D105 body). Messages stay as today. */
export const LIFECYCLE_ERROR_CODES = [
  'app-not-found', 'app-disabled', 'instance-not-found', 'no-runtime', 'max-instances', 'single-instance-other-user',
  'installation-unreadable', 'production-build-missing', 'update-hook-failed', 'capability-missing',
  // the D108 start gate's refusals arrive as an OperationalBlock (contract/types.ts): setup-required, setup-blocked, setup-unsupported
] as const;
export type LifecycleErrorCode = typeof LIFECYCLE_ERROR_CODES[number];

/** Events only the lifecycle emits (event-owner: `app:` lifecycle facts). */
export type LifecycleEvent = 'app:stateChanged' | 'app:crashed' | 'app:respawned' | 'app:sidecarsChanged' | 'app:restarting' | 'app:restarted' | 'app:restartFailed';

/** How an instance is dialed from the shell (host:port). */
export interface UpstreamAddress { host: string; port: number }

/** The last start under `runAs: app` per app (the privilege review). */
export interface AppStartRecord { at: string; ok: boolean; error?: string }

/** `instanceRuntime()`: which runtime module runs the instance. */
export interface InstanceRuntimeView { id: string; source?: string; capabilities: RuntimeCapabilities }
/** `runtimeViewOf()`: the runtime and its features for one instance. */
export interface InstanceRuntimeFeatures { runtime: string; source?: string; features: RuntimeFeature[] }
/** `orphanScan()`. */
export interface OrphanScan { trackedPids: number[]; all: RuntimeOrphanProcess[]; squatters: RuntimeOrphanProcess[] }
/** `getInstanceUsage()`. */
export interface InstanceUsage { instance: ResourceUsage | null; sidecars: Array<SidecarInfo & { usage: ResourceUsage | null }> }
/** A relay call `relayClaim()` signs. */
export interface RelayCall { method: string; path: string; userId?: string; sid?: string; caller?: string; grant?: RelayGrant }

/** D7 restart orchestration (moves from shell `lib/appRestart.ts`, removes the `event-owner: app:restart*` baseline). */
export interface InstanceRestartResult {
  appId: string;
  userId?: string;
  others?: InstanceRestartResult[];
  oldInstanceIds: string[];
  instanceId: string;
  restored: Array<{ from: string; to: string; instanceId: string; activityId?: string; path: string; title?: string; minimizable?: boolean; history?: Array<{ path: string; title?: string }>; breadcrumb?: 'os' | 'off' }>;
  failed: Array<{ from: string; error: string }>;
  workspacesUpdated: boolean;
}

/**
 * The lifecycle engine: spawn through ARI, start/stop/kill/pause/resume,
 * adoption and respawn, host slots, upstream and addresses, relay claims, the
 * runtime view of an instance. Owns the instance table, container labels,
 * lifecycle tokens, warm-pool membership and `os:sidecars`.
 */
export interface InstanceLifecycle {
  start(appId: string, opts?: LaunchUser): Promise<string>;
  startMaintenance(appId: string, opts: MaintenanceStartOptions): Promise<MaintenanceStartResult>;
  updateInstance(appId: string, opts: UpdateInstanceOptions): Promise<UpdateInstanceOutcome>;
  stop(instanceId: string, opts?: { reason?: StopReason }): Promise<void>;
  stopAll(appId: string, opts?: { reason?: StopReason }): Promise<void>;
  markUninstalling(appId: string, on: boolean): void;
  killAllForApp(appId: string): Promise<void>;
  /** D121 O10 (OQ-2): one runtime GC run at a lifecycle boundary (boot, uninstall, failed build, accepted update). Never throws. */
  collectGarbage(cause: GcCause, refs?: string[]): Promise<void>;
  forceKill(instanceId: string): void;
  pause(instanceId: string): Promise<void>;
  resume(instanceId: string): Promise<void>;
  respawnedInstance(formerInstanceId: string): Promise<string | null>;
  claimHostSlot(appId: string, instanceId: string): Promise<void>;
  lastAppStart(appId: string): AppStartRecord | undefined;

  getInstance(instanceId: string): AppInstance | undefined;
  getInstancesByApp(appId: string): AppInstance[];
  getAllInstances(): AppInstance[];
  /** @deprecated as on AppManager. */
  getRecord(idOrInstanceId: string): AppInstance | undefined;
  /** @deprecated as on AppManager. */
  getState(idOrInstanceId: string): AppLifecycleState;
  getUpstreamUrl(instanceId: string): UpstreamAddress | null;
  getInstanceAddresses(instanceId: string): string[];
  relayClaim(instanceId: string, call: RelayCall): string | null;
  /** D112: the relay key of an instance's current start (null: not running, no lifecycle token). */
  relayKey(instanceId: string): Buffer | null;
  /** D117.5: the one-time sealing of the Runtime Settings (boot or the owner's setup); never throws. */
  initializeRuntimeSettingsOnce(source: 'boot' | 'setup'): Promise<void>;

  resolveRuntime(appId: string, manifest: AppManifest, opts?: { sourceMode?: 'open' | 'closed' }): Promise<ResolvedRuntime & { installationId: string | null }>;
  runtimeApps(): Promise<MigrationApp[]>;
  runtimeMigrationReport(): Promise<MigrationReport>;
  toolsStatusOf(instanceId: string): RuntimeToolsStatus | null;
  runtimeDiagnosticsOf(instanceId: string): RuntimeDiagnostics | null;
  runtimeCapabilitiesOf(instanceId: string): RuntimeCapabilities | null;
  instanceCapabilities(instanceId: string): RuntimeCapabilities | null;
  instanceRuntime(instanceId: string): InstanceRuntimeView | null;
  runtimeViewOf(instanceId: string): InstanceRuntimeFeatures | null;
  orphanScan(): OrphanScan;
  dataConsumersOf(appId: string): string[];
  getSidecars(instanceId: string): SidecarInfo[];
  getInstanceUsage(instanceId: string): Promise<InstanceUsage>;
}

/** What other modules read of the instance table (activities, previews, supervisor, sessions, flight). */
export interface InstanceLookupPort extends Pick<InstanceLifecycle, 'getInstance' | 'getInstancesByApp' | 'getAllInstances'> {
  /** The home the instance was spawned with (sessions' `appHomeOf`); null when none was resolved. */
  instanceHome(instanceId: string): ResolvedHome | null;
}

/** Exits reach other modules through the lifecycle, never the bus from a runtime (G1). */
export interface InstanceExitPort {
  /** Called once per instance that reached `destroyed` or `error` (activities purge, previews reap). Returns the unsubscribe. */
  onExit(listener: (exit: { instanceId: string; appId: string; state: 'destroyed' | 'error'; code: number | null }) => void): () => void;
}

/** Reserved for D7 (not an AppManager member today): the restart that keeps activities. */
export interface InstanceRestart {
  restart(appId: string, instanceIds?: string[]): Promise<InstanceRestartResult>;
}

/**
 * The boot steps the facade's `init()` calls, in the boot-order golden's order (D7, Phase 6 K). Part of the
 * module handle so the facade holds no engine reference (8.B, lead 6 decision item 2).
 */
export interface LifecycleBoot {
  ensureAppsDir(): void;
  readRespawn(): readonly RespawnEntry[];
  probeMounts(): void;
  bootAdopt(): Promise<void>;
  migrateRuntimes(): Promise<void>;
  migrateContext(): Promise<void>;
  respawnFromRecord(entries: readonly RespawnEntry[]): void;
  prePullAll(): void;
}

/**
 * D80 Option A (owner decision 2026-12-07): leaving the Developer layout. In the Normal layout (a release) every
 * surviving workload that still carries a Developer-layout mount (the checkout's binds, a writable `apps/<id>`)
 * is restarted through the regular lifecycle at boot, before the kernel is ready; the result is this report
 * (`status.json.developerSurvivors`), which the switch requires to be `safe` before it reports success.
 */
export interface DeveloperSurvivorReport {
  v: 1;
  at: string;
  /** The release this kernel serves. */
  release: string | null;
  /** D80/D57: `checkout` = Developer Mode turned off in a checkout install (only writable checkout mounts count). */
  layout?: 'release' | 'checkout';
  /**
   * safe: nothing keeps a Developer mount and every restart succeeded; incomplete: nothing keeps one, but a
   * restart failed (that app is stopped); unsafe: a workload still runs with one; unknown: the survivors could
   * not be listed (adoption scan failed): never treated as safe.
   */
  state: 'safe' | 'incomplete' | 'unsafe' | 'unknown';
  restarted: Array<{ from: string; to: string; appId: string }>;
  /** Stopped, not started again here: a pool member (refills), a service or autoStart app (started with the services), a preview, a disabled app. */
  stopped: Array<{ instanceId: string; appId: string; why: string }>;
  failed: Array<{ instanceId: string; appId: string; error: string; running: boolean }>;
  /** D105: the error body when the state is not safe (code, message, category, hint). */
  error?: { error: string; message: string; category: 'restart-required' | 'unavailable'; hint: string };
}

/** One workload a switch between the layouts restarts (D80 Option A: the notices state this scope). */
export interface ModeSwitchScopeEntry {
  instanceId: string;
  appId: string;
  owner?: string;
  /** session: a session host (the Terminal), its sessions end; service: a headless app; preview: stopped only. */
  kind: 'app' | 'session' | 'service' | 'preview';
  /** developer-mounts: it carries Developer-layout mounts (restarted by the lifecycle); kernel-restart: it runs in the kernel's process space (respawned with it). */
  reason: 'developer-mounts' | 'kernel-restart';
  /** It carries a writable Developer mount (a system app's source in the checkout). */
  writable: boolean;
}
export interface ModeSwitchScope {
  /** False when a runtime could not list its workloads: the scope may be larger. */
  complete: boolean;
  entries: ModeSwitchScopeEntry[];
}

/** D80/D57 (D105): a switch-off refused before any restart: a system app that restarts read-only has no build it can serve. */
export interface SwitchBuildRefusal {
  error: 'mode-switch-needs-build'; category: 'provisioning-failed'; message: string; hint: string;
  apps: Array<{ appId: string; reason: string }>;
}

/** D80 Option A: the restart of Developer-layout survivors, and the scope a switch restarts. */
export interface DeveloperLayoutExit {
  /** Boot step (after the migrations, before the respawn): restart the survivors that carry Developer mounts; null in the Developer layout. */
  replaceDeveloperSurvivors(): Promise<DeveloperSurvivorReport | null>;
  /** The last report (null in the Developer layout, or before the boot step ran). */
  developerSurvivorReport(): DeveloperSurvivorReport | null;
  /** The services switched onto the running release at boot (survivors on another release's code; the release health step waits for them). */
  releaseSwitchedServices(): string[];
  /** Of those, the ones still `switching` in the health status (until a new instance of theirs is resumed once; never one the services step skips). */
  releaseSwitchingServices(): string[];
  /** What a switch Developer -> Normal restarts, from the running workloads' real mounts. */
  modeSwitchRestartScope(): Promise<ModeSwitchScope>;
  /** D80/D57: Developer Mode off in a checkout install: restart every workload with a writable checkout mount, verified. */
  enforceReadOnlyCode(): Promise<DeveloperSurvivorReport>;
  /**
   * D80/D57: before that (still in Developer Mode, nothing restarted): build every system app it will restart that
   * has no current build (it could not start with read-only code otherwise). Null = ready; else the refusal.
   */
  prepareReadOnlyCode(): Promise<SwitchBuildRefusal | null>;
}

/**
 * The public module handle `AppManager.lifecycle` (D97 §3.3): the lifecycle contract, the restart that keeps
 * activities and the boot steps. Typed as the contract, not the engine class: shell code cannot bind to engine
 * internals (runnerOf, instanceHomes, ...); the composition root keeps the engine reference.
 */
export type LifecycleModule = InstanceLifecycle & InstanceRestart & LifecycleBoot & DeveloperLayoutExit;

/** An app's optional lifecycle hooks (`onActivityCreate`, `onIntent`, `onBack`, ...): the runner's `callOptionalLifecycle`, through the lifecycle. */
export interface InstanceHookPort {
  /** The hook's JSON answer; null when the app has no such hook or it failed (errors are not thrown, as today). */
  callOptionalLifecycle(instanceId: string, hook: string, body?: unknown): Promise<unknown>;
}

/** Warm-pool membership is instance state (adoption, spawn and stop write it); activities hand a pool member over on open. */
export interface InstancePoolPort {
  /** A pool member becomes the user's instance (owner, registrations, `app:stateChanged`, refill request); false when it is not in the pool. */
  claimPoolMember(instanceId: string, userId?: string): Promise<boolean>;
  /** How many idle pool members the app has (supervisor's `countPool`). */
  poolSize(appId: string): number;
}

/**
 * The lifecycle half of today's `reconcileOnce` as a function (§3.2): adoption retry, per-instance
 * liveness, the interface projection reconcile, the orphan reap and sidecar sync. The 5 s timer and the
 * preview/pool/service passes stay in `supervisor`, which calls this once per tick.
 */
export interface InstanceLivenessPort {
  reconcileInstances(): Promise<void>;
}

/** The installation an instance's app resolves to (the unassigned installation group answers it; see the region map). */
export interface InstallationPort {
  ensureInstallation(appId: string): Promise<{ installation: AppInstallation } | { installation: null; error: string }>;
  installationIdOf(appId: string, scope?: string): Promise<string | null>;
}

/** What `bootSystem()` hands the lifecycle module (D7). Collaborators only; no globalThis lookups. */
export interface LifecyclePorts {
  /** catalog: the manifest and enable state a start reads. */
  catalog: { getManifest(appId: string): AppManifest | undefined; isEnabled(appId: string): boolean };
  installations: InstallationPort;
  /** setup (A4): the start gate at the one choke point (`spawnContext`). */
  setup: SetupBoundary | null;
  /** interfaces (R1): the internal writer, for spawn and stop. */
  interfaces: Pick<InterfaceRegistryWriter, 'registerInstance' | 'unregisterInstance' | 'reconcile'>;
  /** The run-as migration record of an installation (app-hosts), read at spawn. */
  runAsMigration?(installationId: string): Promise<AppRunAsMigration | null>;
}
