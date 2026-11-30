import { effectiveSourceMode, installRecordPath, type SourceModeInfo } from './contracts.js';
import type { InstallOrigin } from '../nexus/RegistryAuth.js';
import type { PullCredential } from '../nexus/types.js';
import type { UserSessionsEnded } from '../auth/identityContracts.js';
import { join } from 'node:path';
import type { AppManifest } from '../types/manifest.js';
import type { AppLifecycleState } from '../types/lifecycle.js';
import type { AppInstance, ResourceUsage, SidecarInfo } from '../types/instance.js';
import type { AppActivity, ActivityCloseResult, ActivityRestoreSeed, FlightPatch, FlightNotice, FlightState } from '../types/activity.js';
import type { CreateFlightTracker, FlightRules, FlightTracker } from '../flight/index.js';
import { OsEventBus } from '../ipc/OsEventBus.js';
import { AppCatalogService, type AppRegistry } from '../catalog/index.js';
import {
  createBuildService, runtimeBuilder, serveState, type BuildLifecycleSteps, type BuildResult, type BuildService, type ProvisionResult, type ServeState, type StagedTreeValidation,
} from '../builds/index.js';
import { MountManager } from './MountManager.js';
import { PortManager } from './PortManager.js';
import { InstanceTokens } from './InstanceTokens.js';
import { SidecarManager } from './SidecarManager.js';
import type { SandboxExecOpts } from './SandboxRunner.js';
import type { RuntimeCapabilities } from '../runtimes/types.js';
import { RuntimeRegistry, type ResolvedRuntime } from '../runtimes/registry.js';
import type { RuntimeFeature, RuntimeOperationResult, RuntimeDiagnostics, RuntimeOrphanProcess, RuntimeSessionInfo, RuntimeToolsStatus } from '../runtimes/ari.js';
import { RuntimeSettingsStore } from '../runtimes/settingsStore.js';
import type { MigrationApp, MigrationReport } from '../runtimes/migrateLegacy.js';
import { defaultRedis } from '@aura/kv-store';
import { AdminAudit } from '../auth/AdminAudit.js';
import { CONTRACT_AUDIT_ACTIONS, setupEngineMissing } from '../contract/types.js';
import type { SetupEngine } from '../setup/ports.js';
import type { ResolvedHome } from '../homes/types.js';
import type { ExecutionApproval } from '../identity/execution.js';
import type { AppRunAs } from '../identity/types.js';
import { ContextStore } from '../context/ContextStore.js';
import { CredentialVault } from '../context/CredentialVault.js';
import { migratePhase5Context } from '../context/migratePhase5.js';
import type { ContextMigrationApp, ContextMigrationDeps } from '../context/migratePhase5.js';
import { defaultKv } from '@aura/kv-store';
import type { RunAsOwnershipInput } from '../identity/runAsOwnership.js';
import type { AppInstallation, AppRunAsMigration } from '../app-hosts/contracts.js';
import type { AppGrantBinding } from '../auth/types.js';
import {
  ExecBridge, RootGrants, createExecutionContexts, type ExecutionContexts, type RunAsOwnership, type SessionCaller, type SessionContext,
} from '../sessions/index.js';
import type { JumpHomeMode } from '../homes/types.js';
import { createActivityService, type ActivityModule, type Intent, type IntentResolver, type StartIntentResult } from '../activities/index.js';
import { PermissionManager } from '../permissions/PermissionManager.js';
import { ContentProviderRegistry } from '../content/ContentProviderRegistry.js';
import { InterfaceRegistry } from '../interfaces/InterfaceRegistry.js';
import type { CustomInterfaceStore } from '../interfaces/custom.js';
import type { InterfaceCatalog, InterfaceRegisterResult, InterfaceRegistryWriter, InterfaceView } from '../interfaces/types.js';
import type { CustomInterface, ProvidedInterface } from '../types/manifest.js';
import { ScopeRegistry } from '../scopes/ScopeRegistry.js';
import type { ScopeDefinition, ScopeId, ScopedManifest } from '../scopes/types.js';
import { readOriginId } from './AppIdentity.js';
import { getAppHostServices, type AppHostServices } from '../app-hosts/services.js';
import { appSourceFingerprint } from '../app-hosts/sourceFingerprint.js';
import { PREVIEW_IDLE_MS, createPreviewService, previewTitle, type PreviewService } from '../previews/index.js';
import { createServiceSupervisor, type ServiceSupervisor } from '../supervisor/index.js';
import { appDisabledError } from '../catalog/index.js';
import type { MaintenanceStartOptions, MaintenanceStartResult, StopReason, UpdateInstanceOptions, UpdateInstanceOutcome } from './maintenance.js';
import { layout as releaseLayout } from '../release/paths.js';
import {
  LifecycleEngine, PrivateHomePoolSkip, type LifecycleEngineOptions, type KernelAuthServices as EngineKernelAuthServices, adoptedIdentity as engineAdoptedIdentity, ownerHomeAwaitsOwnership as engineOwnerHomeAwaitsOwnership, retireForeignSessionData as engineRetireForeignSessionData, terminalRootTransitionOpen as engineTerminalRootTransitionOpen, TERMINAL_ROOT_TRANSITION_FILE as ENGINE_TERMINAL_ROOT_TRANSITION_FILE, TERMINAL_ROOT_TRANSITION_MS as ENGINE_TERMINAL_ROOT_TRANSITION_MS,
} from './LifecycleEngine.js';

/** The verified user a launch or hook call is for (D46). Absent: the OS itself, which acts for the local owner. */
export interface LaunchUser { userId?: string }

// The spawn helpers moved with the lifecycle (LifecycleEngine.ts); kept here with their signatures (facade-surface golden).

/** Stream T: whether a System Terminal for the owner must wait for the ownership apply (LifecycleEngine.ts). */
export function ownerHomeAwaitsOwnership(
  home: { kind: string; hostPath: string | null } | null | undefined, userId: string | undefined,
  stat: Parameters<typeof engineOwnerHomeAwaitsOwnership>[2] = undefined,
): boolean {
  return engineOwnerHomeAwaitsOwnership(home, userId, stat);
}

/** Stream T: a System Terminal instance's data dir left by another user is moved aside (LifecycleEngine.ts). */
export function retireForeignSessionData(dir: string, id: { uid: number; gid: number }, now = Date.now()): string | null {
  return engineRetireForeignSessionData(dir, id, now);
}

/** The switch file of the 5-main deploy's migration window (security option `terminal-root-transition`). */
export const TERMINAL_ROOT_TRANSITION_FILE = ENGINE_TERMINAL_ROOT_TRANSITION_FILE;
/** How long a written switch file opens the window. */
export const TERMINAL_ROOT_TRANSITION_MS = ENGINE_TERMINAL_ROOT_TRANSITION_MS;

/** Stream T: whether the 5-main deploy's migration window is open (LifecycleEngine.ts). */
export function terminalRootTransitionOpen(
  dataDir: string, now = Date.now(),
  io: Parameters<typeof engineTerminalRootTransitionOpen>[2] = undefined,
): boolean {
  return engineTerminalRootTransitionOpen(dataDir, now, io);
}

/** The latched identity of an adopted container from its `Config.User` (P5-3; LifecycleEngine.ts). */
export function adoptedIdentity(user: string | undefined): Pick<AppInstance, 'runAs' | 'uid' | 'gid' | 'approvedRoot'> {
  return engineAdoptedIdentity(user);
}

/** The auth services the kernel uses, as the composition point hands them in. */
export type KernelAuthServices = EngineKernelAuthServices;

export class AppManager {
  // Public so the manifest-edit endpoint can call reloadFromDisk(appId)
  // after writing — chokidar's lag would otherwise let refreshInstanceTools
  // see a stale in-memory tools[] right after a `cap grant`.
  public registry: AppRegistry;
  /**
   * The runtimes by id (ARI §9.1, stream R). A spawn resolves its runtime
   * once (`resolveRuntime`: override, manifest, default; Q17 errors, no
   * fallback) and latches it on the instance as `sandbox`; every later call
   * reaches the runner through that id (`runnerOf`).
   */
  readonly runtimes: RuntimeRegistry;
  /** The Runtime Settings record (`user:policy:runtimes`, ARI §9.7). */
  readonly runtimeSettings: RuntimeSettingsStore;
  /**
   * The identity, user, grant and audit services, handed in by the
   * composition point (the shell's kernel init; Phase 6 `bootSystem()`), so
   * Execution never imports `auth/services` (5b K: the AppManager <-> auth
   * cycle is gone). Absent (unit tests): any use is a clear error.
   */
  private readonly auth: () => KernelAuthServices;
  /** Stream C: the Context migration's app-source scanner, from the composition point (opts.contractScan). */
  private readonly contractScan: NonNullable<ConstructorParameters<typeof AppManager>[0]['contractScan']> | null;
  /** D1: the activity table, back stacks, activity state and intents (activities/). */
  private readonly activities: ActivityModule;
  /** D3: preview instances of patch workspaces (previews/). */
  private readonly previews: PreviewService;
  readonly permissions: PermissionManager;
  readonly providers:   ContentProviderRegistry;
  readonly intents:     IntentResolver;
  /** Who provides/consumes which interfaces — catalog + live (see InterfaceRegistry). Read-only (R1). */
  readonly interfaces:  InterfaceCatalog;
  /** R1: the same registry's writer, for the lifecycle calls (spawn/stop/reconcile), the reload projection and the facade's mutators. */
  private readonly interfaceWriter: InterfaceRegistryWriter;
  /** R1: the custom-interface store (`interfaces/custom.ts`), built over the writer by `bootSystem()`. */
  private readonly customInterfaces: CustomInterfaceStore | null;
  /** Cross-app filesystem mounts (container sandboxes only). */
  readonly mounts:      MountManager;
  readonly portExpose:  PortManager;
  /** Bearer tokens for the token-gated routes (OS-managed sidecars). */
  readonly tokens:      InstanceTokens;
  /** Sidecars the OS starts on an app's request (the official sidecar path). */
  readonly osSidecars:  SidecarManager;
  /** D108: the setup engine (its start gate and `SetupServiceContract`), handed in by the composition root; null without one. */
  readonly setup: SetupEngine | null;
  /** Phase 5 stream X: jump, exec and logs through the shell (ExecBridge.ts). */
  readonly execBridge: ExecBridge;
  /** Stream J.6: the single-use grants behind `aura root` tabs (rootTabs.ts). */
  readonly rootGrants = new RootGrants();
  /** D6: the execution contexts (sessions/): env and Context, App Homes, jump/exec/root sessions, run-as. */
  private readonly sessions: ExecutionContexts & RunAsOwnership;
  /** D4: app builds and toolchains (builds/): the toolchain mirror, instance tools, builds, provisioning, serve state. */
  private readonly builds: BuildService & StagedTreeValidation & BuildLifecycleSteps;
  private dataDir: string;
  private scopeRegistry: ScopeRegistry;
  /** D3: services, autostart, warm-pool refill and the reconciler timer (supervisor/). */
  private readonly supervisor: ServiceSupervisor;
  /** D5: installed apps, manifests, enable state, the installation binding (catalog/AppCatalog.ts). */
  private readonly catalog: AppCatalogService;
  /** Window flight (module `flight`, D2): built only in the `desktop` composition; else every member answers `presentation-unavailable`. */
  private readonly flight: FlightTracker & FlightRules;
  /** D7: the instance lifecycle engine (LifecycleEngine.ts): instances, runtimes, adoption, respawn, the pool, sidecars, mounts, ports. */
  private readonly lifecycle: LifecycleEngine;
  /** The App Host services (the catalog's installation-group defaults). */
  private readonly appHosts: () => AppHostServices;

  constructor(opts: LifecycleEngineOptions & {
    /**
     * Stream C: the app-source scanner of the one-time Context migration
     * (System Management's `scanContractSources`), handed in by the composition
     * point (the shell's kernel init until Phase 6 `bootSystem()`), so Execution
     * never imports the contract module (D97). Absent: the migration waits.
     */
    contractScan?: (appDir: string, manifest: AppManifest, keys: readonly string[]) => ReturnType<ContextMigrationDeps['scan']>;
    /**
     * Phase 7a: finish or undo installs a crash interrupted (System
     * Management's `NexusManager.reconcileInstalls`), handed in by the
     * composition point and run in `init()` before the registry scans the
     * scopes, so it never sees a half-switched app dir. Absent: none run.
     */
    installRecovery?: () => Array<{ scope: string; appId: string; outcome: string; detail?: string }>;
    /** Phase 7a-int (D97): how to resolve a pull credential for an app's image (nexus, handed in by bootSystem). */
    pullCredential?: (origin: InstallOrigin | null, image: string, secret: (key: string) => Promise<string | null>) => Promise<PullCredential | null>;
    /**
     * D108: builds the setup engine over this manager (`system/compose.ts` `createSetupEngine`).
     * Absent: an app that declares setup or profiles never starts (`setupEngineMissing`).
     */
    setup?: (mgr: AppManager) => SetupEngine;
    /**
     * D2 (D97): the window-flight tracker (`flight/` `createFlightTracker`), handed in by
     * `bootSystem()` in the `desktop` composition only. Absent: `presentation-unavailable`.
     */
    flight?: CreateFlightTracker;
    /** D2 (D97): manifest projections outside the kernel (the `desktop` keymap hook), after the built-in ones. */
    projections?: ReadonlyArray<{ name: string; reload(all: AppManifest[]): void }>;
    /** R1: the Interface Registry (`system/compose.ts` `createInterfaces`); default: one over this manager's table. */
    interfaces?: InterfaceCatalog & InterfaceRegistryWriter;
    /** R1: its custom-interface store (`createInterfaces`); absent: `saveCustomInterfaces` refuses. */
    customInterfaces?: CustomInterfaceStore;
  }) {
    this.dataDir = opts.dataDir;
    this.auth = opts.auth ?? (() => { throw new Error('AppManager: no auth services were handed in (initAppManager opts.auth)'); });
    const appHosts = this.appHosts = opts.appHosts ?? getAppHostServices;
    this.scopeRegistry = new ScopeRegistry({ systemAppsDir: opts.appsDir, dataDir: opts.dataDir });
    this.contractScan = opts.contractScan ?? null;
    // The catalog reads the setup engine at call time: it is built from this manager below (D108).
    const mgr = this;
    this.catalog = new AppCatalogService({
      scopeRegistry: this.scopeRegistry,
      // Phase 6 O: the owner's grants (settings overlay), applied to every scope's manifests.
      overlayAppsDir: releaseLayout(opts.dataDir).overlayApps,
      // The start gate (D48, D108): the same audit style as a refused runtime module (`runtime.module-refused`).
      onBlocked: (b) => {
        void new AdminAudit(() => defaultRedis()).record({
          by: { kind: 'system' }, action: CONTRACT_AUDIT_ACTIONS.refused, target: `app:${b.target}`, outcome: 'failed', detail: { code: b.error, reason: b.message, stage: 'load' },
        }).catch(() => undefined);
      },
      installRecovery: opts.installRecovery ?? null,
      pullCredential: opts.pullCredential ?? null,
      sources: {
        effectiveSourceMode, installRecordPath, readOriginId, appSourceFingerprint,
        secret: (key) => new ContextStore(this.dataDir).get(key),
      },
      auth: () => this.auth(),
      settleAdoptedSlots: () => this.lifecycle.settleAdoptedSlots(),
      rebindMounts: (appId) => { void this.mounts.rebindTarget(appId); },
    }, {
      get setup() { return mgr.setup; },
      appHosts: () => appHosts(),
      // Rebuilt in this order on every manifest reload (was refreshManifestDerived).
      projections: [
        { name: 'intents', reload: (all) => this.intents.reload(all) },
        { name: 'interfaces', reload: (all) => this.interfaceWriter.reload(all) },
        // D2: the projections outside the kernel (the `desktop` keymap hook), after the built-in ones.
        ...(opts.projections ?? []).map((p) => ({ name: p.name, reload: (all: readonly ScopedManifest[]) => p.reload([...all]) })),
      ],
    });
    this.registry = this.catalog.registry;
    // R1: the Interface Registry; it reads liveness through the CURRENT instance record (the lifecycle's table).
    const interfaces = opts.interfaces ?? new InterfaceRegistry((id) => this.lifecycle.getInstance(id));
    this.interfaces  = interfaces;
    this.interfaceWriter = interfaces;
    this.customInterfaces = opts.customInterfaces ?? null;
    // D4: the builds module over the state AppManager still owns (runtimes, instances, sidecars; D7 composes it before the lifecycle).
    this.builds = createBuildService({
      builder: runtimeBuilder(() => this.lifecycle.runtimes.list()),
      catalog: {
        getManifest: (appId) => this.registry.getById(appId),
        getManifests: () => this.registry.getAll(),
        effectiveManifest: (appId) => this.effectiveManifest(appId),
      },
      lifecycle: {
        getInstance: (id) => this.getInstance(id),
        getInstancesByApp: (appId) => this.getInstancesByApp(appId),
        getAllInstances: () => this.getAllInstances(),
        instanceHome: (id) => this.lifecycle.instanceHomes.get(id) ?? null,
        toolsOf: (id) => this.lifecycle.moduleOf(id).tools,
        refreshSidecarTools: (id) => this.osSidecars.refreshTools(id),
        adoptionPending: () => this.lifecycle.adoptionPending,
      },
      paths: { toolchainDir: opts.toolchainDir, baseRootfs: opts.baseRootfs, dataDir: opts.dataDir },
    });
    // D7: the lifecycle engine (instances, runtimes, adoption, respawn, the pool, sidecars, mounts, ports).
    this.lifecycle = new LifecycleEngine(opts, {
      catalog: this.catalog,
      scopeRegistry: this.scopeRegistry,
      builds: this.builds,
      interfaceWriter: interfaces,
      // Built below (read at call time, never in the constructor).
      late: () => ({ setup: mgr.setup, activities: mgr.activities, supervisor: mgr.supervisor, sessions: mgr.sessions }),
    });
    this.runtimes = this.lifecycle.runtimes;
    this.runtimeSettings = this.lifecycle.runtimeSettings;
    this.permissions = this.lifecycle.permissions;
    this.tokens      = this.lifecycle.tokens;
    this.providers   = this.lifecycle.providers;
    this.mounts      = this.lifecycle.mounts;
    this.portExpose  = this.lifecycle.portExpose;
    this.osSidecars  = this.lifecycle.osSidecars;
    // D1: the activity model (activities/) over the lifecycle state AppManager still owns (D7 composes it).
    this.activities  = createActivityService({
      lifecycle: {
        getInstance: (id) => this.getInstance(id),
        getInstancesByApp: (appId) => this.getInstancesByApp(appId),
        callOptionalLifecycle: (id, hook, body) => this.lifecycle.runnerOf(id).callOptionalLifecycle(id, hook, body),
        claimPoolMember: (id, userId) => this.lifecycle.claimPoolMember(id, userId),
        start: (appId, o) => this.start(appId, o),
        stop: (id, o) => this.stop(id, o),
        resume: (id) => this.resume(id),
        isRunning: (id) => this.lifecycle.runnerOf(id).isRunning(id),
        refuseDisabled: (appId) => { if (!this.isEnabled(appId)) throw appDisabledError(appId); },
        startGate: (appId, manifest, o) => this.lifecycle.startGate(appId, manifest, o),
        installationIdOf: (appId) => this.installationIdOf(appId),
      },
      catalog: { getManifest: (appId) => this.registry.getById(appId) },
      services: { startService: (appId, o) => this.startService(appId, o) },
      previews: { previewTitle },
      // Built below (D2); read at call time.
      get flight() { return mgr.flight; },
    });
    this.intents     = this.activities.intents;
    // D6: the sessions module over the state AppManager still owns (instances, homes, pool, runners; D7 composes it).
    this.sessions = createExecutionContexts({
      lifecycle: {
        getInstance: (id) => this.getInstance(id),
        getInstancesByApp: (appId) => this.getInstancesByApp(appId),
        getAllInstances: () => this.getAllInstances(),
        instanceHome: (id) => this.lifecycle.instanceHomes.get(id) ?? null,
        rememberInstanceHome: (id, home) => { this.lifecycle.instanceHomes.set(id, home); },
        poolHome: (id) => this.lifecycle.poolHomes.get(id),
        instanceInfra: (id) => this.lifecycle.instanceInfra?.get(id),
        runnerOf: (id) => this.lifecycle.runnerOf(id),
        sessionRuntimes: () => this.lifecycle.modulesWith('sessions'),
        homeRequest: (...a) => this.lifecycle.homeRequest(...a),
        serveState: (appDir, manifest) => serveState(appDir, manifest),
        start: (appId, o) => this.start(appId, o),
        stop: (id, o) => this.stop(id, o),
        resolveRuntime: (appId, manifest, o) => this.resolveRuntime(appId, manifest, o),
      },
      catalog: {
        getManifest: (appId) => this.registry.getById(appId),
        effectiveManifest: (appId) => this.effectiveManifest(appId),
        sourceModeOf: (appId) => this.sourceModeOf(appId),
        getScopeRegistry: () => this.scopeRegistry,
        ensureInstallation: (appId) => this.ensureInstallation(appId),
      },
      homes: this.lifecycle.homes, identities: this.lifecycle.identities, context: this.lifecycle.context, auth: () => this.auth(),
      dataDir: this.dataDir,
    });
    this.execBridge  = new ExecBridge({
      instance: (id) => this.lifecycle.getInstance(id),
      runner:   (id) => this.lifecycle.runnerOf(id),
      logs:     (id) => this.lifecycle.moduleOf(id).logs,
      workloads: (id) => this.lifecycle.moduleOf(id).workloads,
      sidecars: (id) => this.getSidecars(id),
      sessionContext: (id, req) => this.sessionContext(id, req),
    });
    this.setup = opts.setup ? opts.setup(this) : null;
    // D2: flight writes an activity's flight state only through this port (ActivityFlightPort).
    this.flight = opts.flight ? opts.flight({
      activities: this.activities.flightPort,
      catalog: { getManifest: (appId) => this.registry.getById(appId) },
    }) : NO_FLIGHT;
    // D3: previews and the supervisor over the state AppManager still owns (instances, pool membership, activities; D7 composes them).
    const lookup = {
      getInstance: (id: string) => this.getInstance(id),
      getInstancesByApp: (appId: string) => this.getInstancesByApp(appId),
      getAllInstances: () => this.getAllInstances(),
      instanceHome: (id: string) => this.lifecycle.instanceHomes.get(id) ?? null,
    };
    this.previews = createPreviewService({
      lifecycle: {
        ...lookup,
        spawnPreview: (appId, preview) => this.lifecycle.spawnInstance(appId, { inPool: false, preview }),
        stop: (id, o) => this.stop(id, o),
        forceKill: (id) => this.forceKill(id),
        claimHostSlot: (appId, id) => this.claimHostSlot(appId, id),
      },
      activities: { getActivitiesByInstance: (id) => this.getActivitiesByInstance(id) },
      catalog: {
        getManifest: (appId) => this.catalog.getManifest(appId),
        appDataDir: (appId) => {
          const manifest = this.registry.getById(appId);
          return manifest ? join(this.scopeRegistry.getById(manifest.scopeId).dataDir, 'apps', appId) : null;
        },
      },
    });
    this.supervisor = createServiceSupervisor({
      lifecycle: {
        ...lookup,
        start: (appId, o) => this.start(appId, o),
        stop: (id, o) => this.stop(id, o),
        spawnService: (appId, o) => this.lifecycle.spawnInstance(appId, { inPool: false, userId: o.userId }),
        spawnPoolMember: (appId) => this.lifecycle.spawnInstance(appId, { inPool: true }).catch((err) => {
          if (err instanceof PrivateHomePoolSkip) return null;   // not a failure: such an app has no pool
          throw err;
        }),
        refillPaused: (appId) => this.lifecycle.uninstalling.has(appId) || this.lifecycle.maintenanceBusy.has(appId),
        // Pool membership is instance state (app-manager): the idle members of an app.
        poolSize: (appId) => this.lifecycle.poolSize(appId),
        reconcileAdoption: () => this.lifecycle.reconcileAdoption(),
        reconcileInstances: () => this.lifecycle.reconcileInstances(),
        reconcileLeftovers: () => this.lifecycle.reconcileLeftovers(),
      },
      catalog: {
        getManifests: () => this.catalog.getManifests(),
        getManifest: (appId) => this.catalog.getManifest(appId),
        isEnabled: (appId) => this.isEnabled(appId),
      },
      previews: { reapIdlePreviews: () => this.reapIdlePreviews() },
      get setup() { return mgr.setup; },
    });
    // services[].prePull: fetch template images as soon as an app is
    // installed (init() covers the apps already loaded at boot).
    OsEventBus.on('app:installed', ({ appId }) => {
      const m = this.registry.getById(appId);
      if (m?.services?.some((x) => x.prePull)) void this.osSidecars.prePull(m);
      void this.syncAppHost(appId);
    });
  }

  // ─── The instance lifecycle (LifecycleEngine.ts, D7): one delegation per public member ───

  respawnedInstance(formerInstanceId: string): Promise<string | null> { return this.lifecycle.respawnedInstance(formerInstanceId); }
  async claimHostSlot(appId: string, instanceId: string): Promise<void> { return this.lifecycle.claimHostSlot(appId, instanceId); }
  toolsStatusOf(instanceId: string): RuntimeToolsStatus | null { return this.lifecycle.toolsStatusOf(instanceId); }
  runtimeDiagnosticsOf(instanceId: string): RuntimeDiagnostics | null { return this.lifecycle.runtimeDiagnosticsOf(instanceId); }
  runtimeCapabilitiesOf(instanceId: string): RuntimeCapabilities | null { return this.lifecycle.runtimeCapabilitiesOf(instanceId); }
  instanceCapabilities(instanceId: string): RuntimeCapabilities | null { return this.lifecycle.instanceCapabilities(instanceId); }
  instanceRuntime(instanceId: string): { id: string; source?: string; capabilities: RuntimeCapabilities } | null { return this.lifecycle.instanceRuntime(instanceId); }
  runtimeViewOf(instanceId: string): { runtime: string; source?: string; features: RuntimeFeature[] } | null { return this.lifecycle.runtimeViewOf(instanceId); }
  orphanScan(): { trackedPids: number[]; all: RuntimeOrphanProcess[]; squatters: RuntimeOrphanProcess[] } { return this.lifecycle.orphanScan(); }
  async resolveRuntime(appId: string, manifest: AppManifest, opts: { sourceMode?: 'open' | 'closed' } = {}): Promise<ResolvedRuntime & { installationId: string | null }> { return this.lifecycle.resolveRuntime(appId, manifest, opts); }
  async runtimeApps(): Promise<MigrationApp[]> { return this.lifecycle.runtimeApps(); }
  async runtimeMigrationReport(): Promise<MigrationReport> { return this.lifecycle.runtimeMigrationReport(); }
  async start(appId: string, opts: LaunchUser = {}): Promise<string> { return this.lifecycle.start(appId, opts); }
  async startMaintenance(appId: string, opts: MaintenanceStartOptions): Promise<MaintenanceStartResult> { return this.lifecycle.startMaintenance(appId, opts); }
  async updateInstance(appId: string, opts: UpdateInstanceOptions): Promise<UpdateInstanceOutcome> { return this.lifecycle.updateInstance(appId, opts); }
  dataConsumersOf(appId: string): string[] { return this.lifecycle.dataConsumersOf(appId); }
  lastAppStart(appId: string): { at: string; ok: boolean; error?: string } | undefined { return this.lifecycle.lastAppStart(appId); }
  async stop(instanceId: string, opts: { reason?: StopReason } = {}): Promise<void> { return this.lifecycle.stop(instanceId, opts); }
  async stopAll(appId: string, opts: { reason?: StopReason } = {}): Promise<void> { return this.lifecycle.stopAll(appId, opts); }
  markUninstalling(appId: string, on: boolean): void { return this.lifecycle.markUninstalling(appId, on); }
  async killAllForApp(appId: string): Promise<void> { return this.lifecycle.killAllForApp(appId); }
  forceKill(instanceId: string): void { return this.lifecycle.forceKill(instanceId); }
  async pause(instanceId: string): Promise<void> { return this.lifecycle.pause(instanceId); }
  async resume(instanceId: string): Promise<void> { return this.lifecycle.resume(instanceId); }
  getInstance(instanceId: string): AppInstance | undefined { return this.lifecycle.getInstance(instanceId); }
  getUpstreamUrl(instanceId: string): { host: string; port: number } | null { return this.lifecycle.getUpstreamUrl(instanceId); }
  getInstanceAddresses(instanceId: string): string[] { return this.lifecycle.getInstanceAddresses(instanceId); }
  relayClaim(instanceId: string, call: { method: string; path: string; userId?: string; sid?: string; caller?: string }): string | null { return this.lifecycle.relayClaim(instanceId, call); }
  getInstancesByApp(appId: string): AppInstance[] { return this.lifecycle.getInstancesByApp(appId); }
  getAllInstances(): AppInstance[] { return this.lifecycle.getAllInstances(); }
  getRecord(idOrInstanceId: string): AppInstance | undefined { return this.lifecycle.getRecord(idOrInstanceId); }
  getState(idOrInstanceId: string): AppLifecycleState { return this.lifecycle.getState(idOrInstanceId); }
  getSidecars(instanceId: string): SidecarInfo[] { return this.lifecycle.getSidecars(instanceId); }
  async getInstanceUsage(instanceId: string): Promise<{ instance: ResourceUsage | null; sidecars: Array<SidecarInfo & { usage: ResourceUsage | null }>; }> { return this.lifecycle.getInstanceUsage(instanceId); }


  async syncAppHost(appId: string, scope?: ScopeId, lifecycle: Pick<AppHostServices['lifecycle'], 'syncDiscovered'> = this.appHosts().lifecycle): Promise<string | null> { return this.catalog.syncAppHost(appId, scope, lifecycle); }

  async ensureInstallation(appId: string, hosts: Pick<AppHostServices, 'registry' | 'lifecycle'> = this.appHosts()): Promise<{ installation: AppInstallation } | { installation: null; error: string }> { return this.catalog.ensureInstallation(appId, hosts); }


  async installationIdOf(appId: string, scope: string | undefined = this.registry.getScopeId(appId)): Promise<string | null> { return this.catalog.installationIdOf(appId, scope); }

  async appGrantBinding(appId: string, scope?: string): Promise<AppGrantBinding> { return this.catalog.appGrantBinding(appId, scope); }


  /**
   * Stream C (Q7), in kernel init after the runtime migration (D78): the
   * Context migration (context/migratePhase5.ts: continuity grants, owner
   * keys to the owner's vault, a report). Idempotent; never fatal: on an
   * error the next boot retries, and until then apps get only what is
   * already granted (no broadcast fallback).
   */
  private async migrateContext(): Promise<void> {
    const contractScan = this.contractScan;
    if (!contractScan) {
      // Never recorded without the scan: the report would miss source readers for good.
      console.warn('[AppManager] context migration waits: no contract scanner was handed in (initAppManager opts.contractScan)');
      return;
    }
    try {
      const auth = this.auth();
      const apps: ContextMigrationApp[] = [];
      for (const m of this.registry.getAll()) {
        apps.push({
          appId: m.id, scope: String(this.registry.getScopeId(m.id) ?? m.scopeId), dir: m.appDir, context: m.context ?? [],
          installationId: await this.installationIdOf(m.id),
        });
      }
      const r = await migratePhase5Context({
        dataDir: this.dataDir,
        kv: () => defaultKv() as never,
        store: new ContextStore(this.dataDir),
        vault: new CredentialVault({ dataDir: this.dataDir }),
        grants: auth.grants,
        apps: () => apps,
        scan: (app, keys) => {
          const m = this.registry.getById(app.appId);
          return m ? contractScan(app.dir, m, keys) : [];
        },
        audit: (entry) => auth.audit.record(entry),
      });
      if (r.ran) {
        for (const l of r.losers) console.log(`[AppManager] context migration: ${l.appId} no longer gets ${l.keys.join(', ')}`);
        console.log(`[AppManager] context migration recorded: ${r.reportFile}`);
      }
    } catch (err) {
      console.warn(`[AppManager] context migration failed: ${(err as Error).message}`);
    }
  }


  /** Keep /os/toolchain/bin and its mirror in the aura-app-data volume in sync, both ways (builds/BuildService.ts). */
  syncToolchainMirror(): number { return this.builds.syncToolchainMirror(); }

  /** Re-materialise the tool allowlist of every live instance of `appId` (after a `cap grant` / `cap revoke`). */
  refreshInstanceTools(appId: string): string[] { return this.builds.refreshInstanceTools(appId); }

  /** The app's tool grant applied to every running instance through its runtime's `tools` group (D100 §5). */
  applyInstanceTools(appId: string): RuntimeOperationResult[] { return this.builds.applyInstanceTools(appId); }

  /** After a `cap install`: refresh the instances of wildcard and deny-list apps (`syncToolchainMirror()` first). */
  refreshWildcardApps(): string[] { return this.builds.refreshWildcardApps(); }

  // ─── Enable / disable apps ────────────────────────────────────────────────
  // Android-style component enable state. Default is "enabled"; storing only
  // the disabled set means a freshly-scaffolded app is live without any
  // migration. AppManager owns `os/app-enabled` (Phase 6 K): `init()`
  // hydrates it and `setEnabled` / `forgetEnabledState` persist it.

  // ── Production builds (builds/, D4): one delegation per public member ───

  /** How `appId` starts next time (prod build or astro dev) and why; null if unknown. */
  serveStateOf(appId: string): ServeState | null { return this.builds.serveStateOf(appId); }

  async buildApp(appId: string, opts: { force?: boolean } = {}): Promise<BuildResult> { return this.builds.buildApp(appId, opts); }

  async provisionApp(appId: string, opts: { appDir?: string; onLine?: (line: string) => void } = {}): Promise<ProvisionResult> { return this.builds.provisionApp(appId, opts); }

  async prepareStagedTree(appId: string, dir: string, manifest: AppManifest, opts: { onLine?: (line: string) => void } = {}): ReturnType<StagedTreeValidation['prepareStagedTree']> { return this.builds.prepareStagedTree(appId, dir, manifest, opts); }

  async refreshSdk(appId: string): Promise<{ changed: boolean; warning?: string }> { return this.builds.refreshSdk(appId); }

  isEnabled(appId: string): boolean { return this.catalog.isEnabled(appId); }

  getEnabledState(): Record<string, boolean> { return this.catalog.getEnabledState(); }

  setEnabledState(state: Record<string, boolean>): void { this.catalog.setEnabledState(state); }

  async forgetEnabledState(appId: string): Promise<void> { return this.catalog.forgetEnabledState(appId); }

  async setEnabled(appId: string, enabled: boolean): Promise<{ persisted: boolean }> {
    // The catalog flips, persists and announces the state; (re)starting or stopping the app's instances is the facade's coordination.
    return this.catalog.setEnabled(appId, enabled, async () => {
      if (enabled) {
        // Re-arm: same code paths init() runs at boot, just for this app.
        const m = this.registry.getById(appId);
        if (m && !this.skipBlocked(m, 'enable')) {
          if (m.componentType === 'service') {
            this.startService(appId).catch((err) =>
              console.error(`[AppManager] enable: service ${appId} failed: ${(err as Error).message}`),
            );
          } else if (m.autoStart) {
            this.start(appId).catch((err) =>
              console.error(`[AppManager] enable: autoStart ${appId} failed: ${(err as Error).message}`),
            );
          }
          if (m.warmPool > 0 && m.instanceMode === 'multi') {
            for (let i = 0; i < m.warmPool; i++) this.scheduleRefill(appId);
          }
        }
      } else {
        // Kill everything we know about for this app (instances + pool members
        // both live in `this.instances`).
        for (const inst of this.getInstancesByApp(appId)) {
          try { await this.stop(inst.instanceId); }
          catch (err) { console.warn(`[AppManager] disable: stop ${inst.instanceId} failed: ${(err as Error).message}`); }
        }
      }
    });
  }

  /** D3: the supervisor's A2 skip, for the facade's enable loop. */
  private skipBlocked(manifest: AppManifest, loop: string): boolean { return this.supervisor.skipBlocked(manifest, loop); }

  /** D3: a warm-pool refill request (enable). */
  private scheduleRefill(appId: string): void { this.supervisor.scheduleRefill(appId); }

  async init(): Promise<void> {
    this.lifecycle.ensureAppsDir();
    await this.catalog.hydrateEnabledState();
    // 5b RS: what ran on a non-surviving runtime when the previous kernel ended, read before anything changes it.
    const respawn = this.lifecycle.readRespawn();
    this.builds.healToolchainShims();
    // D80: probe idmapped binds in the background (never holds boot); false until it passes.
    this.lifecycle.probeMounts();
    await this.catalog.prepareAppHostGuard();
    // Before the scan: an install a crash interrupted is finished or undone (Phase 7a).
    this.catalog.recoverInstalls();
    await this.registry.init();
    this.catalog.refreshProjections();
    console.log(`[AppManager] Ready. Apps found: ${this.registry.getAll().length}`);
    // D7: the runtimes' init (D121 O4 seam), adoption of the survivors, their reconcile, the tokenless
    // survivors and the sidecar reconcile, in today's order (LifecycleEngine.bootAdopt).
    await this.lifecycle.bootAdopt();
    await this.catalog.migrateAppHosts();
    // S1: app grants pinned to their installation, before the Context migration grants more.
    await this.catalog.migrateGrantInstallations();
    // D75: before any pool fill or service start, so every start resolves on the recorded runtimes.
    await this.lifecycle.migrateRuntimes();
    // Stream C (Q7): before any start, so the first spawn already gets only granted keys.
    await this.migrateContext();
    // 5b RS (D73, D77): after the D75 migration and the Context migration, so a respawn resolves like any start.
    this.lifecycle.respawnFromRecord(respawn);
    this.supervisor.startReconciler();
    // Background, missing images only — never delays boot.
    this.lifecycle.prePullAll();
    // D3: the warm-pool kick-off (supervisor/).
    this.supervisor.startPools();
    // D108: the setup engine resumes runs a restart interrupted and watches for revoked authorizations.
    this.setup?.start();
    // D3: every enabled service, then every autoStart app (supervisor/).
    await this.supervisor.startServices();

    // The local OCI registry is seeded with @aura/* by the shell after init()
    // (packages/shell/src/lib/sdkBootstrap.ts — every boot, skips by digest,
    // and the first-boot setup card shows its progress).
  }

  /**
   * Stop background work. Used by the soft-restart endpoint before deleting
   * the globalThis singleton, so the next `getAppManager()` call constructs a
   * fresh instance against the latest @aura/core code.
   */
  dispose(): void {
    this.supervisor.dispose();
  }


  async startPreview(appId: string, opts: { appDir: string; workspace: string; owner: string }): Promise<string> { return this.previews.startPreview(appId, opts); }

  previewsOf(appId: string, owner?: string): AppInstance[] { return this.previews.previewsOf(appId, owner); }

  async stopPreview(instanceId: string): Promise<void> { return this.previews.stopPreview(instanceId); }

  async reapIdlePreviews(now = Date.now(), idleMs = PREVIEW_IDLE_MS): Promise<string[]> { return this.previews.reapIdlePreviews(now, idleMs); }


  // -------- Intent dispatch (Android startActivity(intent) equivalent) --------

  /** Resolve and start an intent (module `activities`: the resolution, the instance an intent lands on, its delivery). */
  async startIntent(intent: Intent, opts: LaunchUser = {}): Promise<StartIntentResult> { return this.activities.startIntent(intent, opts); }

  // -------- Service component (Android Service equivalent) --------

  async startService(appId: string, opts: LaunchUser = {}): Promise<string> { return this.supervisor.startService(appId, opts); }

  async stopService(instanceId: string): Promise<void> { return this.supervisor.stopService(instanceId); }


  async instanceContext(instanceId: string): Promise<{ env: Record<string, string>; known: Set<string> }> { return this.sessions.instanceContext(instanceId); }


  async resolveAppHome(appId: string, opts: { userId?: string } = {}): Promise<{ installationId: string; home: ResolvedHome; running: string[] }> { return this.sessions.resolveAppHome(appId, opts); }

  async sessionContext(instanceId: string, req: { mode: JumpHomeMode; caller: SessionCaller }): Promise<SessionContext> { return this.sessions.sessionContext(instanceId, req); }

  openSessions(): RuntimeSessionInfo[] { return this.sessions.openSessions(); }

  async endSession(sessionId: string): Promise<boolean> { return this.sessions.endSession(sessionId); }

  async endRootSessions(instanceId?: string): Promise<string[]> { return this.sessions.endRootSessions(instanceId); }


  async appHomeOf(instanceId: string): Promise<ResolvedHome | null> { return this.sessions.appHomeOf(instanceId); }

  async installationRunAs(appId: string): Promise<{
    installationId: string; runAs?: AppRunAs; execution?: ExecutionApproval; runAsMigration?: AppRunAsMigration; runAsJournal?: string;
  } | null> { return this.sessions.installationRunAs(appId); }


  async runAsOwnershipInput(appId: string, runAs: AppRunAs): Promise<RunAsOwnershipInput & { runAsMigration?: AppRunAsMigration }> { return this.sessions.runAsOwnershipInput(appId, runAs); }



  countPool(appId: string): number { return this.supervisor.countPool(appId); }

  async endUserSessions(userId: string): Promise<UserSessionsEnded> { return this.sessions.endUserSessions(userId); }


  getAppsDir(): string { return this.catalog.getAppsDir(); }

  /** All three scope definitions. Used by NexusManager singleton. */
  /** The root dataDir (`/data`): scopes, mounts and patch workspaces live under it. */
  get rootDataDir(): string { return this.dataDir; }

  sourceModeOf(appId: string): SourceModeInfo | null { return this.catalog.sourceModeOf(appId); }

  installOriginOf(appId: string): InstallOrigin | null { return this.catalog.installOriginOf(appId); }

  pullCredentialFor(appId: string, image: string): Promise<PullCredential | null> { return this.catalog.pullCredentialFor(appId, image); }

  getScopeDefinitions(): ScopeDefinition[] { return this.catalog.getScopeDefinitions(); }

  getScopeRegistry(): ScopeRegistry { return this.catalog.getScopeRegistry(); }

  /** Per-instance data dir root. Mirror of the constructor arg. */
  getDataDir(): string {
    return this.dataDir;
  }


  /**
   * Interfaces, with `upstream` filled in. Lives here rather than in the
   * registry because only AppManager knows the runners — the registry stays a
   * pure projection with no transport knowledge.
   */
  listInterfaces(filter?: Parameters<InterfaceCatalog['list']>[0]): InterfaceView[] {
    return this.interfaces.list(filter).map((v) => this.withUpstream(v));
  }

  /** Single best provider for a ref, `upstream` included. */
  resolveInterface(ref: Parameters<InterfaceCatalog['resolve']>[0]): InterfaceView | null {
    const view = this.interfaces.resolve(ref);
    return view ? this.withUpstream(view) : null;
  }

  /** R1 (§5): an interface an instance opened at runtime (`POST /api/interfaces`); the shell never holds the writer. */
  registerInterface(instanceId: string, iface: ProvidedInterface): InterfaceRegisterResult { return this.interfaceWriter.register(instanceId, iface); }

  /** R1 (§5): drop a runtime registration (`DELETE /api/interfaces/<name>`). */
  unregisterInterface(instanceId: string, name: string): boolean { return this.interfaceWriter.unregister(instanceId, name); }

  /** R1 (§5): persist the custom interfaces and refresh the registry's custom layer (the custom store). */
  saveCustomInterfaces(entries: CustomInterface[]): Promise<void> {
    if (!this.customInterfaces) return Promise.reject(new Error('AppManager: no custom-interface store was handed in (initAppManager opts.customInterfaces)'));
    return this.customInterfaces.save(entries);
  }

  private withUpstream(view: InterfaceView): InterfaceView {
    if (view.status !== 'live' || !view.instanceId) return view;
    return { ...view, upstream: this.getUpstreamUrl?.(view.instanceId) ?? null };
  }


  async execInApp(appId: string, argv: string[], opts?: SandboxExecOpts): Promise<{ instanceId: string; stdout: string; stderr: string }> { return this.sessions.execInApp(appId, argv, opts); }

  // ----- Activity API (module `activities`) -----

  async openActivity(instanceId: string, data?: Record<string, unknown>, opts?: { stackParent?: string; restore?: ActivityRestoreSeed; flight?: Partial<FlightState>; path?: string; userId?: string }): Promise<AppActivity> { return this.activities.openActivity(instanceId, data, opts); }
  async goBack(activityId: string): Promise<void> { return this.activities.goBack(activityId); }
  navigateActivity(activityId: string, path: string, opts?: { title?: string; pushHistory?: boolean }): boolean { return this.activities.navigateActivity(activityId, path, opts); }
  navigateBackTo(activityId: string, index: number): { ok: true; noop?: 'index-past-history'; historyLength: number } | null { return this.activities.navigateBackTo(activityId, index); }
  setActivityBreadcrumb(activityId: string, mode: 'os' | 'off'): boolean { return this.activities.setActivityBreadcrumb(activityId, mode); }

  // ─── Free-flight activities (module `flight`) ───────────────────────────

  updateFlight(activityId: string, patch: FlightPatch, by?: string): FlightState | null { return this.flight.updateFlight(activityId, patch, by); }
  notifyFlight(activityId: string, notice: FlightNotice | null, by?: string): FlightState | null { return this.flight.notifyFlight(activityId, notice, by); }
  landFlight(activityId: string, by?: string): boolean { return this.flight.landFlight(activityId, by); }
  takeOffActivity(activityId: string, init: Partial<FlightState> = {}, by?: string): FlightState { return this.flight.takeOffActivity(activityId, init, by); }
  getFlights(): AppActivity[] { return this.flight.getFlights(); }

  async closeActivity(activityId: string): Promise<ActivityCloseResult> { return this.activities.closeActivity(activityId); }
  setActivityState(activityId: string, state: unknown): void { return this.activities.setActivityState(activityId, state); }
  async collectActivityStates(timeoutMs = 2_000): Promise<{ asked: number; saved: number }> { return this.activities.collectActivityStates(timeoutMs); }
  getActivity(activityId: string): AppActivity | undefined { return this.activities.getActivity(activityId); }
  getActivitiesByInstance(instanceId: string): AppActivity[] { return this.activities.getActivitiesByInstance(instanceId); }
  getActivitiesByApp(appId: string): AppActivity[] { return this.activities.getActivitiesByApp(appId); }
  getAllActivities(): AppActivity[] { return this.activities.getAllActivities(); }

  reloadScopedApp(appId: string): void { this.catalog.reloadScopedApp(appId); }

  reloadManifest(appId: string): void { this.catalog.reloadManifest(appId); }

  getManifests(): AppManifest[] { return this.catalog.getManifests(); }

  getManifest(appId: string): AppManifest | undefined { return this.catalog.getManifest(appId); }

  effectiveManifest(appId: string): ReturnType<AppRegistry['getById']> { return this.catalog.effectiveManifest(appId); }

  isTrustedSystemCopy(appId: string): boolean { return this.catalog.isTrustedSystemCopy(appId); }

}


/**
 * Singleton stored on globalThis so it survives Vite 7's Environments API,
 * where different module graphs (SSR vs plugin context) would otherwise see
 * separate module-scoped instances.
 */
const GLOBAL_KEY = '__aura_app_manager__';
type GlobalWithAura = typeof globalThis & { [GLOBAL_KEY]?: AppManager };

export function getAppManager(): AppManager {
  const instance = (globalThis as GlobalWithAura)[GLOBAL_KEY];
  if (!instance) throw new Error('AppManager not initialized. Call initAppManager() first.');
  return instance;
}

export function initAppManager(opts: ConstructorParameters<typeof AppManager>[0]): AppManager {
  const existing = (globalThis as GlobalWithAura)[GLOBAL_KEY];
  if (existing) return existing;
  const instance = new AppManager(opts);
  (globalThis as GlobalWithAura)[GLOBAL_KEY] = instance;
  return instance;
}

// ─── Window flight outside the `desktop` composition (D2) ───────────────────

function presentationUnavailable(): never {
  throw Object.assign(new Error('window flight is a Web Shell presentation: unavailable in this composition'), { code: 'presentation-unavailable' });
}
/** The `server` composition builds no flight tracker: every member answers `presentation-unavailable` (flight/types.ts). */
const NO_FLIGHT: FlightTracker & FlightRules = {
  updateFlight: presentationUnavailable, notifyFlight: presentationUnavailable, landFlight: presentationUnavailable,
  takeOffActivity: presentationUnavailable, getFlights: presentationUnavailable,
  assertMayFly: presentationUnavailable, normalize: presentationUnavailable, clone: presentationUnavailable,
};
