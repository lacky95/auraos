import { effectiveSourceMode, installRecordPath, type SourceModeInfo } from './contracts.js';
import type { InstallOrigin } from '../nexus/RegistryAuth.js';
import type { PullCredential } from '../nexus/types.js';
import { DEFAULT_OWNER_ID, type UserSessionsEnded } from '../auth/identityContracts.js';
import { adoptedInstanceOwner } from './instanceOwner.js';

/** The verified user a launch or hook call is for (D46). Absent: the OS itself, which acts for the local owner. */
export interface LaunchUser { userId?: string }

/** The user a hook call is for: the verified caller's, else the instance's owner. */
function hookUser(instances: ReadonlyMap<string, { owner?: string }>, instanceId: string, userId?: string): string | undefined {
  return userId ?? instances.get(instanceId)?.owner;
}
import { mkdirSync, readdirSync, readFileSync, lstatSync, writeFileSync, chmodSync, copyFileSync, cpSync, renameSync, rmSync, unlinkSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname, basename } from 'node:path';
import type { AppManifest } from '../types/manifest.js';
import { lifecyclePath } from '../types/manifest.js';
import type { AppLifecycleState } from '../types/lifecycle.js';
import type { AppInstance, ResourceUsage, SidecarInfo } from '../types/instance.js';
import type { AppActivity, ActivityCloseResult, ActivityRestoreSeed, FlightPatch, FlightNotice, FlightState, FlightRect, FlightBadge, FlightAction, FlightEdge, FlightEdgeSize, FlightMode } from '../types/activity.js';
import { cleanNotice, patchOpensFlight, noticeClearsOnOpen } from './flight-notice.js';
import { ACTIVITY_STATE_MAX_BYTES, FLIGHT_MODES } from '../types/activity.js';
import { OsEventBus } from '../ipc/OsEventBus.js';
import { AppRegistry } from './AppRegistry.js';
import { toolsTrackInstalledCaps } from '../capabilities/tool-allowlist.js';
import { SHARED_HOME_PATH, currentToolsMode, healImageTools, toolchainMirrorBin } from './tool-provision.js';
import { INSTANCE_LIB_DIR, readLibMap, replaceLibFile, restoreLibsFromStore, toolchainLibFor, toolchainMirrorLib } from './tool-libs.js';
import { PACKAGE_DIR, syncPackages } from './tool-packages.js';
import { legacySharedHomeDir, masterHomeDir, userHomeDir } from '../scopes/home.js';
import { PortAllocator } from './PortAllocator.js';
import { LifecycleStateMachine } from './LifecycleStateMachine.js';
import { ProotRunner, killProcessGroup } from './ProotRunner.js';
import { BASE_IMAGE } from './BaseImage.js';
import { buildSpawnSpec, runnerContextOf } from '../runtimes/spawnSpec.js';
import { ContainerRunner } from './ContainerRunner.js';
import { appFingerprint, buildFailureReason, clearBuildSnapshot, discardBuildStaging, sweepBuildSnapshots, installBuild, prepareBuildStaging, prodCapability, sdkFingerprint, serveState, writeBuildStamp, type ServeState } from './appBuild.js';
import { needsProvisioning, refreshAuraPackages } from './provisioning.js';
import { MountManager } from './MountManager.js';
import { PortManager, type ExposeSpec } from './PortManager.js';
import { InstanceTokens } from './InstanceTokens.js';
import { SidecarManager } from './SidecarManager.js';
import { isSidecarConsumer, parentOfConsumer } from './MountManager.js';
import { instanceCapabilities as effectiveCapabilities } from '../runtimes/requirements.js';
import type { InstanceSpawnContext, SandboxExecOpts, SandboxRunner } from './SandboxRunner.js';
import type { RuntimeCapabilities } from '../runtimes/types.js';
import { RuntimeRegistry, type ResolvedRuntime, type RuntimeModule } from '../runtimes/registry.js';
import {
  RESPAWN_FREEZE_MS, readRespawnRecord, respawnEntries, writeRespawnRecord, type RespawnEntry,
} from '../runtimes/respawn.js';
import { DEFAULT_BUILD_LIMITS } from '../runtimes/container/limits.js';
import { moduleFeatures, operationResult, requireLimits, requireNetworkIsolation, type ResourceLimits, type RuntimeFeature, type RuntimeOperationResult, type RuntimeBuild, type RuntimeDiagnostics, type RuntimeEndpoints, type RuntimeOrphanProcess, type RuntimeSessionInfo, type RuntimeToolsStatus } from '../runtimes/ari.js';
import { BUILTIN_RUNTIMES } from '../runtimes/builtins/index.js';
import { RUNTIME_AUDIT_ACTIONS, RuntimeSettingsStore, runtimeSettingsRevision } from '../runtimes/settingsStore.js';
import { migrateLegacyRuntimes, migrationReport, processLegacyEnv, type MigrationApp, type MigrationReport } from '../runtimes/migrateLegacy.js';
import { defaultRedis } from '@aura/kv-store';
import { AdminAudit } from '../auth/AdminAudit.js';
import {
  CONTRACT_AUDIT_ACTIONS, declaredSetupKeys, operationalBlock, OperationalBlockError, operationalBlockOf, setupEngineMissing, setupGateBlock, type OperationalBlock,
} from '../contract/types.js';
import { AuraError } from '../errors/auraError.js';
import type { SetupEngine, SetupGateDecision } from '../setup/ports.js';
import type { AuthServices } from '../auth/services.js';
import { defaultIdentityKeyFile } from '../auth/identityKey.js';
import { HomeDeniedError, type HomeResolver, type ResolvedHome } from '../homes/types.js';
import { kernelHomeResolver } from '../homes/HomeResolver.js';
import { isUserEnvironment, TERMINAL_APP_ID } from '../system/systemApps.js';
import { requirePrivateHomeIsolation } from './privateHomeNetwork.js';
import type { PrivateHomeSpawnPort } from '../setup/homeEnvironment.js';
import { appGrantCounts, appJumpPermission, homeInheritSidecarPermission } from '../auth/GrantStore.js';
import {
  APP_ROOT_EXECUTION_OPTION, RootExecutionError, executionConfigOf, executionDecision, type AppRootExecutionPolicy, type ExecutionApproval,
} from '../identity/execution.js';
import { securityPolicyValue } from '../security/options.js';
import { infraSpawnView } from '../infra/policy.js';
import { infraEnvFor } from '../runtimes/spawn/infraArgs.js';
import type { InfraSpawnView } from '../infra/types.js';
import { LINUX_ID_RANGES, ROOT_SPAWN_IDENTITY, TERMINAL_SERVICE_UID, linuxIdRangeOf, type AppRunAs, type SpawnIdentity, type SpawnIdentityProvider } from '../identity/types.js';
import { appIdentityProvider, sessionHostIdentityProvider } from '../identity/appIdentityProvider.js';
import { grantedContextEnv, liveGrantedContextDeps, type GrantedContextDeps } from '../context/grantedContext.js';
import { ContextStore } from '../context/ContextStore.js';
import { CredentialVault } from '../context/CredentialVault.js';
import { migratePhase5Context } from '../context/migratePhase5.js';
import type { ContextMigrationApp, ContextMigrationDeps } from '../context/migratePhase5.js';
import { defaultKv } from '@aura/kv-store';
import { appOwnershipSpecs, applyAppOwnership } from '../identity/appOwnership.js';
import { ownershipJournalPath } from '../identity/ownershipApply.js';
import { runAsMigrationBlock, type RunAsOwnershipInput } from '../identity/runAsOwnership.js';
import { installationAppHomes } from '../homes/appHomeAdmin.js';
import type { AppInstallation, AppRunAsMigration } from '../app-hosts/contracts.js';
import type { AppGrantBinding } from '../auth/types.js';
import { RuntimeCapabilityError, RuntimeModuleError, runtimeErrorBody, runtimeRefusal } from '../runtimes/types.js';
import { BASE_GROUP, BASE_PASSWD, identityAccountName, isNonRootIdentity, isSessionIdentity } from '../runtimes/spawn/identityArgs.js';
import { renderGroup, renderPasswd, type PasswdEntry } from '../identity/passwd.js';
import type { SessionCaller, SessionContext } from './ExecBridge.js';
import type { JumpHomeMode } from '../homes/types.js';
import { selectOrphanSidecars } from './sidecars.js';
import { SidecarParking, keepServicesOf } from './sidecarParking.js';
import {
  INTENT_FLAGS, IntentError, IntentResolver, intentPayload, parseIntentRejection,
  type Intent, type IntentMatch, type IntentRejection,
} from './IntentResolver.js';
import { PermissionManager } from '../permissions/PermissionManager.js';
import { ContentProviderRegistry } from '../content/ContentProviderRegistry.js';
import { InterfaceRegistry } from '../interfaces/InterfaceRegistry.js';
import { RELAY_CLAIM_HEADER, signRelayClaim } from '../app-hosts/relayClaim.js';
import type { InterfaceView } from '../interfaces/InterfaceRegistry.js';
import { keymapRegistry } from '../keymap/KeymapRegistry.js';
import { ScopeRegistry } from '../scopes/ScopeRegistry.js';
import type { ScopeDefinition, ScopeId } from '../scopes/types.js';
import { readOriginId } from './AppIdentity.js';
import { getAppHostServices, type AppHostServices } from '../app-hosts/services.js';
import { appSourceFingerprint } from '../app-hosts/sourceFingerprint.js';
import { seedHomeAs } from './homeSeed.js';
import { PREVIEW_IDLE_MS, previewTitle } from './preview.js';
import type {
  MaintenanceReason, MaintenanceRefusal, MaintenanceSession, MaintenanceStartOptions, MaintenanceStartResult, StopReason,
  UpdateInstanceOptions, UpdateInstanceOutcome,
} from './maintenance.js';
import { UPDATE_HOOK_TIMEOUT_MS, runInstanceUpdate } from './instanceUpdate.js';
import type { AuraErrorBody } from '../errors/contracts.js';
import { MOUNT_DIR_NAME } from './MountManager.js';
import { ExecBridge } from './ExecBridge.js';
import { RootGrants } from './rootTabs.js';
import { layout as releaseLayout } from '../release/paths.js';

const RECONCILE_INTERVAL_MS = 5_000;
const ERROR_GRACE_MS        = 30_000;

/** The latched identity of an adopted container from its `Config.User` (P5-3). */
/**
 * Stream T: whether a System Terminal for the owner must wait for the
 * ownership apply: its Private Home exists and is still root's. Only the
 * owner (`default`); a member's home is created owned by them (H).
 */
export function ownerHomeAwaitsOwnership(
  home: { kind: string; hostPath: string | null } | null | undefined, userId: string | undefined,
  stat: (path: string) => { uid: number } | null = (p) => { try { return lstatSync(p); } catch { return null; } },
): boolean {
  if (userId !== DEFAULT_OWNER_ID || home?.kind !== 'private' || !home.hostPath) return false;
  return stat(home.hostPath)?.uid === 0;
}

/**
 * Stream T: a System Terminal instance's data dir (scrollback, saved
 * directories, launch commands) belongs to the one user whose sessions it
 * held. Instance ids are reused (D85 A7), so when the dir was left by another
 * user it is moved aside, root-only, and the new user starts empty: nothing
 * of one user's sessions is replayed, restored or run in another's.
 * Whose it is: the dir's group when the Terminal service account owns it
 * (stream T2: `aura-terminal:<user gid>`, chowned at each start), else its own
 * uid (stream T: the user's); neither can a capability-less user forge.
 * Root-owned dirs predate stream T and were the owner's.
 */
export function retireForeignSessionData(dir: string, id: { uid: number; gid: number }, now = Date.now()): string | null {
  let st;
  try { st = lstatSync(dir); } catch { return null; }
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid === 0 || st.uid === id.uid) return null;
  if (st.uid === TERMINAL_SERVICE_UID && st.gid === id.gid) return null;
  const was = st.uid === TERMINAL_SERVICE_UID ? `g${st.gid}` : String(st.uid);
  const aside = join(dirname(dir), `.${basename(dir)}.retired-${was}-${now}`);
  renameSync(dir, aside);
  chmodSync(aside, 0o700);
  mkdirSync(dir, { recursive: true });
  console.log(`[AppManager] ${basename(dir)}: its data was another user's (${st.uid === TERMINAL_SERVICE_UID ? `gid ${st.gid}` : `uid ${st.uid}`}); moved aside, starting empty`);
  return aside;
}

/** The switch file of the 5-main deploy's migration window (security option `terminal-root-transition`). */
export const TERMINAL_ROOT_TRANSITION_FILE = 'aura/terminal-root-transition';
/** How long a written switch file opens the window. */
export const TERMINAL_ROOT_TRANSITION_MS = 6 * 60 * 60 * 1000;

/**
 * Stream T: whether the 5-main deploy's migration window is open: the switch
 * file says `deploy`, is a regular root-owned file (not a link), and was
 * written less than TERMINAL_ROOT_TRANSITION_MS ago. Anything else: closed.
 */
export function terminalRootTransitionOpen(
  dataDir: string, now = Date.now(),
  io: { lstat(p: string): { isFile(): boolean; isSymbolicLink(): boolean; uid: number; mtimeMs: number } | null; read(p: string): string | null } = {
    lstat: (p) => { try { return lstatSync(p); } catch { return null; } },
    read: (p) => { try { return readFileSync(p, 'utf-8'); } catch { return null; } },
  },
): boolean {
  const file = join(dataDir, TERMINAL_ROOT_TRANSITION_FILE);
  const st = io.lstat(file);
  if (!st || st.isSymbolicLink() || !st.isFile() || st.uid !== 0) return false;
  if (st.mtimeMs > now + 60_000 || now - st.mtimeMs > TERMINAL_ROOT_TRANSITION_MS) return false;
  return (io.read(file) ?? '').trim() === 'deploy';
}

/**
 * Stream T: the identity a System Terminal actually runs as for a user, given
 * the user's session identity and the Private Home it gets. The session
 * identity, except while the owner's Private Home is still root's: root inside
 * the deploy migration window (`windowOpen`), else null (not started). One
 * rule for a fresh start (spawnContext) and a warm-pool claim (Finding A).
 */
export function sessionHostEffectiveIdentity(
  identity: SpawnIdentity, home: { kind: string; hostPath: string | null } | null | undefined, windowOpen: () => boolean,
): SpawnIdentity | null {
  if (!isNonRootIdentity(identity) || !ownerHomeAwaitsOwnership(home, identity.userId)) return identity;
  return windowOpen() ? { ...ROOT_SPAWN_IDENTITY, userId: identity.userId! } : null;
}

/**
 * Finding A: whether a warm-pool member's latched identity (its spawn's, or
 * read back from its container on adoption) is exactly `want`. A member
 * warmed under another identity (e.g. root, inside the deploy window) is never
 * handed out.
 */
export function poolMemberIdentityMatches(inst: Pick<AppInstance, 'runAs' | 'uid' | 'gid'>, want: SpawnIdentity | null): boolean {
  if (!want) return false;
  const runAs = isSessionIdentity(want) ? 'user' : isNonRootIdentity(want) ? 'app' : 'root';
  return (inst.runAs ?? 'root') === runAs && (inst.uid ?? 0) === want.uid && (inst.gid ?? 0) === want.gid;
}

/**
 * Warm-pool refill backoff: after `failures` consecutive failed refill spawns
 * of an app, the delay before the next one: 5 s doubling to at most 10 min;
 * from REFILL_MAX_FAILURES on, null: refills pause until a spawn of that app
 * succeeds (a user's start, or the next shell start). A spawn that fails every
 * time no longer runs every reconcile tick.
 */
export const REFILL_BACKOFF_BASE_MS = 5_000;
export const REFILL_BACKOFF_MAX_MS = 10 * 60_000;
export const REFILL_MAX_FAILURES = 10;
export function refillBackoffDelay(failures: number): number | null {
  if (failures <= 0) return 0;
  if (failures >= REFILL_MAX_FAILURES) return null;
  return Math.min(REFILL_BACKOFF_BASE_MS * 2 ** (failures - 1), REFILL_BACKOFF_MAX_MS);
}

export function adoptedIdentity(user: string | undefined): Pick<AppInstance, 'runAs' | 'uid' | 'gid' | 'approvedRoot'> {
  const m = /^(\d+)(?::(\d+))?$/.exec(user ?? '');
  if (!m) return { runAs: 'root', uid: 0, gid: 0 };
  const uid = Number(m[1]);
  const gid = m[2] !== undefined ? Number(m[2]) : uid;
  // Only an approved root request sets an explicit `--user 0:0` (identity/execution.ts); legacy root sets none.
  if (uid === 0) return { runAs: 'root', uid: 0, gid, approvedRoot: true };
  // A user's uid (the owner, a member): a System Terminal session host (stream T).
  const range = linuxIdRangeOf(uid);
  return { runAs: range === 'owner' || range === 'user' ? 'user' : 'app', uid, gid };
}

/** A disabled app refuses launches: 409 `app-disabled` with the way to enable it (D105 Pass B, review row 24). */
function appDisabledError(appId: string): AuraError {
  return new AuraError(409, {
    error: 'app-disabled', category: 'conflict', target: appId,
    message: `App ${appId} is disabled.`,
    hint: `Enable it from Settings → Apps or run \`aura enable app ${appId}\`.`,
  });
}

/** The auth services the kernel uses, as the composition point hands them in. */
export type KernelAuthServices = Pick<AuthServices, 'grants' | 'identity' | 'users' | 'audit' | 'securityPolicy'>;

export class AppManager {
  // Public so the manifest-edit endpoint can call reloadFromDisk(appId)
  // after writing — chokidar's lag would otherwise let refreshInstanceTools
  // see a stale in-memory tools[] right after a `cap grant`.
  public registry: AppRegistry;
  private ports: PortAllocator;
  private fsm: LifecycleStateMachine;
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
   * The container runtime's runner, for what is not behind ARI yet: app
   * builds and provisioning (the kernel build service; 5b-2 D-B) and the
   * mount, port and sidecar managers (5b G retypes them; D-M, D-P, D-S).
   * Adoption, sessions, workloads, tools and usage go through the runtime
   * modules' capability groups (5b CR, D77), never through this field.
   */
  private readonly container: ContainerRunner;
  /** Phase 5 spawn seams, used only by `spawnContext`. */
  private readonly homes: HomeResolver;
  private readonly identities: SpawnIdentityProvider;
  /** D107-a (D108 P9): the effective home environment of a start (setup/homeEnvironment.ts); absent: every app `app`. */
  private readonly privateHome: PrivateHomeSpawnPort | null;
  /**
   * The identity, user, grant and audit services, handed in by the
   * composition point (the shell's kernel init; Phase 6 `bootSystem()`), so
   * Execution never imports `auth/services` (5b K: the AppManager <-> auth
   * cycle is gone). Absent (unit tests): any use is a clear error.
   */
  private readonly auth: () => KernelAuthServices;
  private readonly appHosts: () => AppHostServices;
  /** Stream C: which Context keys a start gets (declared AND granted, context/grantedContext.ts). */
  private readonly context: GrantedContextDeps;
  /** Phase 7a: install recovery at boot, from the composition point (opts.installRecovery). */
  private readonly installRecovery: (() => Array<{ scope: string; appId: string; outcome: string; detail?: string }>) | null;
  /** The registry credential resolver (nexus resolvePullCredential), from the composition root. */
  private readonly pullCredential: ((origin: InstallOrigin | null, image: string, secret: (key: string) => Promise<string | null>) => Promise<PullCredential | null>) | null;
  /** Stream C: the Context migration's app-source scanner, from the composition point (opts.contractScan). */
  private readonly contractScan: NonNullable<ConstructorParameters<typeof AppManager>[0]['contractScan']> | null;
  /** 5b G: probe idmapped binds at init (opts.probeIdmappedMounts, the composition point only). */
  private readonly probeIdmap: boolean;
  /** The D64 switch `app-root-execution` (identity/execution.ts); a read failure throws (the start fails closed). */
  private readonly rootExecutionPolicy: () => Promise<AppRootExecutionPolicy>;
  private readonly infraView: () => Promise<InfraSpawnView | null>;
  /** D94: the infrastructure defaults each instance was started with (its sessions get the same env). */
  private readonly instanceInfra = new Map<string, InfraSpawnView>();
  private instances = new Map<string, AppInstance>();
  private nextInstanceNum = new Map<string, number>();
  private activities = new Map<string, AppActivity>();
  private nextActivityNum = new Map<string, number>();
  /** Previews (Track P) without a window: since when (reapIdlePreviews). */
  private readonly previewIdleSince = new Map<string, number>();
  readonly permissions: PermissionManager;
  readonly providers:   ContentProviderRegistry;
  readonly intents:     IntentResolver;
  /** Who provides/consumes which interfaces — catalog + live (see InterfaceRegistry). */
  readonly interfaces:  InterfaceRegistry;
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
  private dataDir: string;
  private toolchainDir: string;
  /** PRoot's `/`. Kept so the lib restore pass can re-stage into it. */
  private baseRootfs: string;
  private scopeRegistry: ScopeRegistry;
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;
  private reconcileRunning = false;
  /**
   * The boot scan for surviving containers failed: who survived is unknown.
   * Until a reconciler pass adopts them, nothing is reaped as an orphan.
   */
  private adoptionPending = false;
  /** The adoption retry under way (one at a time: the reconciler's and a spawn's share it). */
  private adoptionRetry: Promise<void> | null = null;
  /** Last known sidecars per backend, refreshed by `syncSidecars` (reconciler cadence). */
  private sidecars: Array<{ module: RuntimeModule; info: SidecarInfo }> = [];
  /** Consecutive syncs each sidecar's parent was absent — see selectOrphanSidecars. */
  private sidecarAbsence = new Map<string, number>();
  /** Sidecars kept running across a restart/crash of their instance (sidecarParking.ts). */
  private readonly sidecarParking = new SidecarParking();
  // Pool refills currently in flight per appId. The "pool" itself is just the
  // subset of `instances` with `inPool === true`; we don't keep a separate
  // queue (avoids stale instanceId references when a pool member dies). The
  // refill counter prevents over-spawning when many slots open simultaneously.
  private refillInFlight = new Map<string, number>();
  // Consecutive failed refill spawns per appId and when the next may run (refillBackoffDelay).
  private readonly refillBackoff = new Map<string, { failures: number; notBefore: number }>();
  /**
   * Per-app enable/disable state. Stores ONLY the explicit `false` flags —
   * absence means "enabled" (the default). That way a newly scaffolded app
   * is implicitly enabled and we don't have to migrate this map on every
   * `chokidar add`. Hydrated from KV at the start of `init()` (`hydrateEnabledState`);
   * mutated via `setEnabled()` (which also stops running instances on disable).
   */
  private disabled = new Set<string>();
  /** Set once the boot migration ran, so discovery events can sync hosts. */
  private appHostsReady = false;
  /** Apps currently being uninstalled — suppresses warm-pool refill so we can
   *  kill every instance without the reconciler respawning them. */
  private readonly uninstalling = new Set<string>();

  constructor(opts: {
    appsDir: string;
    dataDir: string;
    baseRootfs: string;
    toolchainDir: string;
    portStart?: number;
    portEnd?: number;
    shellPort?: number;
    /** Spawn seams (Phase 5): see `spawnContext`. Defaults reproduce today. */
    homes?: HomeResolver;
    identities?: SpawnIdentityProvider;
    /**
     * D107-a (D108 P9): which starts run with their user's Private Home (the
     * setup's effective `homeEnvironment: private`, re-authorized at each
     * start), and which owner-environment sidecars share it. From the
     * composition root (`privateHomeSpawnPort`); absent: none does.
     */
    privateHome?: PrivateHomeSpawnPort;
    /** Stream C: the granted-Context lookups; default GrantStore, the system Context and the vault. */
    context?: GrantedContextDeps;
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
    /** The D64 switch `app-root-execution`; default: the owner's security policy record. */
    rootExecutionPolicy?: () => Promise<AppRootExecutionPolicy>;
    /** D94 IC-5: the infrastructure defaults a start gets; default: the rendered config and D64 `infra-inherit`. */
    infraView?: () => Promise<InfraSpawnView | null>;
    /**
     * 5b G (D80): Developer Mode is on (the shell owns the system mode). A
     * writable cross-app source mount into another uid needs it. Absent: off.
     */
    developerMode?: () => boolean;
    /**
     * 5b G (D80): probe idmapped binds at init (a privileged mount helper).
     * Only the composition point sets it; absent, `idmappedMounts` stays
     * false and cross-uid writable mounts are refused (fail closed).
     */
    probeIdmappedMounts?: boolean;
    /**
     * The identity, user, grant and audit services (`getAuthServices` from the
     * composition point). Passed in, never imported: auth/services builds its
     * services from AppManager (D97, 5b K).
     */
    auth?: () => KernelAuthServices;
    /**
     * The App Host registry, lifecycle and guard (`getAppHostServices` from the
     * composition root, Phase 6 K). Default: the accessor, a contract file
     * that imports nothing at runtime (D97: no app-manager <-> app-hosts cycle).
     */
    appHosts?: () => AppHostServices;
    /** More runtimes next to the built-in ones (ARI; tests register a fake one). */
    runtimes?: RuntimeModule[];
    /** The Runtime Settings store; default: the sealed record in Valkey. */
    runtimeSettings?: RuntimeSettingsStore;
    /**
     * D108: builds the setup engine over this manager (`system/compose.ts` `createSetupEngine`).
     * Absent: an app that declares setup or profiles never starts (`setupEngineMissing`).
     */
    setup?: (mgr: AppManager) => SetupEngine;
  }) {
    this.dataDir = opts.dataDir;
    this.auth = opts.auth ?? (() => { throw new Error('AppManager: no auth services were handed in (initAppManager opts.auth)'); });
    this.appHosts = opts.appHosts ?? getAppHostServices;
    this.toolchainDir = opts.toolchainDir;
    this.baseRootfs = opts.baseRootfs;
    this.scopeRegistry = new ScopeRegistry({ systemAppsDir: opts.appsDir, dataDir: opts.dataDir });
    this.registry = new AppRegistry(this.scopeRegistry.getAll(), {
      // Phase 6 O: the owner's grants (settings overlay), applied to every scope's manifests.
      overlayAppsDir: releaseLayout(opts.dataDir).overlayApps,
      // The start gate (D48, D108): the same audit style as a refused runtime module (`runtime.module-refused`).
      onBlocked: (b) => {
        void new AdminAudit(() => defaultRedis()).record({
          by: { kind: 'system' }, action: CONTRACT_AUDIT_ACTIONS.refused, target: `app:${b.target}`, outcome: 'failed', detail: { code: b.error, reason: b.message, stage: 'load' },
        }).catch(() => undefined);
      },
    });
    this.ports = new PortAllocator(opts.portStart ?? 4001, opts.portEnd ?? 4999);
    this.fsm = new LifecycleStateMachine();
    // Both runners share the same opts. ContainerRunner rewrites osApiBase
    // to its docker-network hostname; ProotRunner keeps 127.0.0.1.
    const runnerOpts = {
      baseRootfs: opts.baseRootfs,
      toolchainDir: opts.toolchainDir,
      appsDir: opts.appsDir,
      dataDir: opts.dataDir,
      // PRoot sandboxes don't always carry an /etc/hosts entry for `localhost`
      // (the base rootfs we bind in doesn't ship one), so DNS resolution for
      // the hostname `localhost` fails with ENOTFOUND when an app tries to
      // POST back to /api/os/events/*. Using 127.0.0.1 sidesteps the lookup
      // entirely and works in BOTH prooted and non-prooted spawns.
      osApiBase: `http://127.0.0.1:${opts.shellPort ?? 3000}`,
    };
    this.container = new ContainerRunner(runnerOpts);
    // M6: while adoption is pending a spawn never removes a running survivor by name.
    this.container.survivorsUnknown = () => this.adoptionPending;
    const runtimeAudit = (action: string, runtime: string, detail: Record<string, unknown>) => {
      void new AdminAudit(() => defaultRedis()).record({ by: { kind: 'system' }, action, target: `runtime:${runtime}`, outcome: 'failed', detail })
        .catch(() => undefined);
    };
    this.runtimes = new RuntimeRegistry({
      // ARI §4.3: never guessed values; the runtime is disabled with this error until the owner fixes its settings.
      onSettingsInvalid: (runtime, reason) => {
        console.warn(`[AppManager] runtime ${runtime} is disabled: ${reason}`);
        runtimeAudit(RUNTIME_AUDIT_ACTIONS.settingsInvalid, runtime, { reason });
      },
    });
    const builtinDeps = {
      container: this.container, proot: new ProotRunner(runnerOpts), baseRootfs: opts.baseRootfs,
      toolsMode: () => currentToolsMode(opts.dataDir),
      baseImage: BASE_IMAGE,
      // One read of the store per status: the mirror the allowlists link from and its library map.
      toolStore: () => {
        const mirrorBin = toolchainMirrorBin(opts.dataDir);
        const libs = readLibMap(mirrorBin);
        return {
          mirrorBin, libDirName: INSTANCE_LIB_DIR,
          neededLibs: (tool: string) => (libs[tool] ?? []).filter((d) => d.kind === 'staged').map((d) => d.soname),
        };
      },
    };
    for (const module of [...BUILTIN_RUNTIMES.map((b) => b.create(builtinDeps)), ...(opts.runtimes ?? [])]) {
      try { this.runtimes.register(module); } catch (err) {
        // A refused module is not loaded: an app naming it gets the Q17 `runtime-not-installed` error.
        if (!(err instanceof RuntimeModuleError)) throw err;
        console.warn(`[AppManager] runtime module refused: ${err.message}`);
        runtimeAudit(RUNTIME_AUDIT_ACTIONS.moduleRefused, err.runtime, { code: err.code, reason: err.message });
      }
    }
    this.runtimeSettings = opts.runtimeSettings ?? new RuntimeSettingsStore({
      identityKeyFile: defaultIdentityKeyFile(opts.dataDir),
      redis: () => defaultRedis(),
      registry: this.runtimes,
      onTampered: () => {
        console.warn('[AppManager] the Runtime Settings failed their integrity check; the built-in defaults apply');
        void new AdminAudit(() => defaultRedis()).record({ by: { kind: 'system' }, action: RUNTIME_AUDIT_ACTIONS.policyTampered, outcome: 'failed' })
          .catch(() => undefined);
      },
    });
    // D65: the kernel Home Resolver. App Homes for app processes, a Private Home only for a user's own session.
    this.homes      = opts.homes ?? kernelHomeResolver({
      dataDir: opts.dataDir,
      userIdentity: async (userId) => this.auth().identity.getUser(userId)
        .then((r) => (r && r.state === 'active' ? { uid: r.uid, gid: r.gid } : null)),
      mayJumpApp: async (p, installationId) => !!(await this.auth().grants
        .get({ kind: 'user', id: p.userId }, appJumpPermission(installationId))),
    });
    // The installation's runAs decides (P5-3): root as today, or its app identity from the one registry.
    // A user environment (the System Terminal's instances) is its user's session host instead (stream T, D69; D107 S1): that user's uid.
    this.identities = opts.identities ?? sessionHostIdentityProvider(
      appIdentityProvider(async () => this.auth().identity),
      {
        isUserEnvironment,
        ownerId: DEFAULT_OWNER_ID,
        account: async (userId) => this.auth().users.getUser(userId),
        identity: async (userId) => this.auth().identity.ensureUser(userId),
      },
    );
    this.infraView = opts.infraView ?? (() => infraSpawnView(this.dataDir));
    this.privateHome = opts.privateHome ?? null;
    this.rootExecutionPolicy = opts.rootExecutionPolicy ?? (async () => {
      const store = this.auth().securityPolicy;
      return securityPolicyValue(await store.get(), APP_ROOT_EXECUTION_OPTION) === 'refuse' ? 'refuse' : 'approve';
    });
    // Stream C (Q7): only declared AND granted Context keys reach an app; personal keys from its user's vault (D56).
    this.contractScan = opts.contractScan ?? null;
    this.probeIdmap = opts.probeIdmappedMounts === true;
    this.installRecovery = opts.installRecovery ?? null;
    this.pullCredential = opts.pullCredential ?? null;
    this.context = opts.context ?? (() => {
      const auth = async () => this.auth();
      return liveGrantedContextDeps({
        grants: {
          get: async (...a) => (await auth()).grants.get(...a),
          // D120: Context key grants per installation and user, and the record of each start's keys.
          listFor: async (...a) => (await auth()).grants.listFor(...a),
          recordContextKeyUse: async (...a) => (await auth()).grants.recordContextKeyUse(...a),
        },
        appBinding: (appId) => this.appGrantBinding(appId),
        store: new ContextStore(opts.dataDir),
        vault: new CredentialVault({ dataDir: opts.dataDir }),
        audit: (entry) => new AdminAudit(() => defaultRedis()).record(entry),
      });
    })();
    // D108: a profile's approved permissions count like declared ones (the effective view).
    this.permissions = new PermissionManager({ getById: (id: string) => this.effectiveManifest(id) });
    this.tokens      = new InstanceTokens(join(opts.dataDir, 'aura', 'secrets', 'instance-token.key'));
    this.providers   = new ContentProviderRegistry();
    this.intents     = new IntentResolver();
    // Reads liveness through the CURRENT instance record: upsertInstance
    // replaces instance objects on every transition, so a held reference
    // would go stale immediately.
    this.interfaces  = new InterfaceRegistry((id) => this.instances.get(id));
    const liveMounts = this.runtimes.list().find((m) => m.mounts)?.mounts;
    this.mounts      = new MountManager({
      dataDir:       opts.dataDir,
      registry:      this.registry,
      scopeRegistry: this.scopeRegistry,
      // The runtime that realises the binds (D-M): the one with the `mounts` group (the container module).
      ...(liveMounts ? { mounts: liveMounts } : {}),
      sourceMode:    (appId) => this.sourceModeOf(appId)?.mode ?? 'closed',
      // D80 and the work/patches owner: the consumer's process identity (its latched identity;
      // an OS sidecar: as before, no cross-uid handling).
      consumerIdentity: (consumer) => (isSidecarConsumer(consumer) ? null : this.processIdentityOf(consumer)),
      developerMode:   () => opts.developerMode?.() ?? false,
      runtimeOf:       (consumer) => this.instances.get(parentOfConsumer(consumer))?.sandbox,
      // Mirrors spawnInstance's own derivation so a mount lands in exactly the
      // dir the instance has bound at /data. A sidecar consumer key
      // (`<inst>--<sc>`) resolves to its instance's dir.
      instanceDataDir: (consumer) => {
        const instanceId = parentOfConsumer(consumer);
        const inst = this.instances.get(instanceId);
        if (!inst) return null;
        const manifest = this.registry.getById(inst.appId);
        if (!manifest) return null;
        const scope = this.scopeRegistry.getById(manifest.scopeId);
        return join(scope.dataDir, 'apps', inst.appId, instanceId);
      },
      // Live OS sidecars that inherit the app's mounts (set below; the
      // callback only runs after construction).
      fanoutTargets: (instanceId) => this.osSidecars.fanoutTargets(instanceId),
    });
    this.portExpose  = new PortManager({
      dataDir:  opts.dataDir,
      registry: this.registry,
      runner:   this.container,
      // The runtime that realises exposures (D-P): the one with the `endpoints` group (the container module).
      endpoints: this.runtimes.list().find((m) => m.endpoints)?.endpoints ?? NO_ENDPOINTS,
      resolveRunningInstance: (appId) => {
        const inst = this.getInstancesByApp(appId).find(
          (i) => i.state === 'resumed' || i.state === 'resuming' || i.state === 'started',
        );
        return inst ? { instanceId: inst.instanceId } : null;
      },
    });
    this.execBridge  = new ExecBridge({
      instance: (id) => this.instances.get(id),
      runner:   (id) => this.runnerOf(id),
      logs:     (id) => this.moduleOf(id).logs,
      workloads: (id) => this.moduleOf(id).workloads,
      sidecars: (id) => this.getSidecars(id),
      sessionContext: (id, req) => this.sessionContext(id, req),
    });
    // The runtime that realises OS sidecars (D-S): the one with the `workloads` group (the container module).
    const sidecarWorkloads = this.runtimes.list().find((m) => m.workloads)?.workloads;
    this.osSidecars  = new SidecarManager({
      runner:      this.container,
      infraView:   () => this.infraView(),
      ...(sidecarWorkloads ? { workloads: sidecarWorkloads } : {}),
      // D107: isolated sidecars only on a runtime that enforces it (the one that runs them), else refused.
      requireNetwork: (level) => {
        const m = this.runtimes.list().find((x) => x.workloads);
        if (m) requireNetworkIsolation(m, {}, level, this.runtimes.list());
      },
      registry:    this.registry,
      permissions: this.permissions,
      tokens:      this.tokens,
      mounts:      this.mounts,
      instance: (instanceId) => {
        const inst = this.instances.get(instanceId);
        const manifest = inst ? this.registry.getById(inst.appId) : undefined;
        if (!inst || !manifest) return null;
        const scope = this.scopeRegistry.getById(manifest.scopeId);
        // D107-a (D108 P9): an app instance running as its user (identity A) has that user's Private Home.
        const userApp = inst.runAs === 'user' && !isUserEnvironment({ appId: inst.appId }) && !!inst.uid && !!inst.gid && !!inst.owner;
        return {
          appId: inst.appId, instanceDataDir: join(scope.dataDir, 'apps', inst.appId, instanceId),
          ...(inst.owner ? { owner: inst.owner } : {}),
          // D107 / D9: an instance with a Private Home gets no sidecar on the shared network.
          ...(this.instanceHomes.get(instanceId)?.kind === 'private' || userApp ? { privateHome: true, runtime: inst.sandbox } : {}),
          // Its authorized owner-environment sidecars run as that user (B12 base: as the app process).
          ...(userApp ? {
            identity: { uid: inst.uid!, gid: inst.gid!, range: inst.owner === DEFAULT_OWNER_ID ? 'owner' as const : 'user' as const, userId: inst.owner!, userApp: true as const },
          } : {}),
          // P5-3: its latched identity, for the aura-base inheritHome sidecar policy.
          ...(inst.runAs === 'app' && inst.uid && inst.gid ? { identity: { uid: inst.uid, gid: inst.gid, range: 'app' as const } } : {}),
          // An approved root request: uid 0 without capabilities, the same for its aura-base inheritHome sidecar.
          ...(inst.runAs === 'root' && inst.approvedRoot ? { identity: { ...ROOT_SPAWN_IDENTITY, approvedRoot: true as const } } : {}),
        };
      },
      appHome: (instanceId) => this.appHomeOf(instanceId),
      // D107-a: an owner-environment sidecar shares a Private Home only with its own grant, checked now.
      ownerEnvironment: async (instanceId, template) => {
        const inst = this.instances.get(instanceId);
        return !!inst?.owner && !!this.privateHome && this.privateHome.sidecarAuthorized(inst.appId, inst.owner, template);
      },
      context: (instanceId) => this.instanceContext(instanceId),
      changed: () => { void this.syncSidecars(2).catch(() => undefined); },
      // Private images: only the login of the app's own install source (pullCredentialFor).
      pullCredential: (appId, image) => this.pullCredentialFor(appId, image),
      // D108 (P4): setup values of the gate-validated effective configuration; the templates as its profile shapes them.
      setupValues: async (instanceId) => {
        const appId = this.instances.get(instanceId)?.appId;
        return appId && this.setup ? this.setup.sidecarValues(appId, instanceId) : null;
      },
      effectiveManifest: (appId, base, instanceId) => (this.setup ? this.setup.manifestView(appId, base, null, instanceId) : base),
      // B12b: a root installation's home sidecar only with the owner's grant, pinned to this installation (S1).
      homeInheritGranted: async (appId, template) => appGrantCounts(
        await this.auth().grants.get({ kind: 'app', id: appId }, homeInheritSidecarPermission(template)),
        await this.appGrantBinding(appId)),
    });
    this.setup = opts.setup ? opts.setup(this) : null;
    // services[].prePull: fetch template images as soon as an app is
    // installed (init() covers the apps already loaded at boot).
    OsEventBus.on('app:installed', ({ appId }) => {
      const m = this.registry.getById(appId);
      if (m?.services?.some((x) => x.prePull)) void this.osSidecars.prePull(m);
      void this.syncAppHost(appId);
    });
  }

  // ─── App Hosts ──────────────────────────────────────────────────────────
  // Never fatal: a Valkey problem must not stop an app starting on the proxy
  // route, and the boot migration repairs anything missed here.

  /** Before the first manifest scan: load which protected hosts are accepted. */
  private async prepareAppHostGuard(): Promise<void> {
    try {
      const hosts = this.appHosts();
      hosts.manifestHostNames = () => this.registry.getAll().flatMap((m) => m.hosts.map((h) => h.name));
      hosts.guard.setKnown(await hosts.registry.getKnownManifestHosts());
      this.registry.setHostGuard(hosts.guard);
    } catch (err) {
      console.warn(`[AppManager] app host guard not loaded: ${(err as Error).message}`);
    }
  }

  /** After adoption: installation + host for every app, dead slots freed, adopted instances' slots kept. */
  private async migrateAppHosts(): Promise<void> {
    try {
      const { lifecycle } = this.appHosts();
      const { apps, failed } = await lifecycle.migrate(this.getScopeDefinitions());
      for (const f of failed) console.warn(`[AppManager] app host migration failed for ${f}`);
      for (const m of this.registry.getAll()) await this.blockForeignHosts(m.id);
      await this.settleAdoptedSlots();
      this.appHostsReady = true;
      console.log(`[AppManager] app hosts: ${apps} installation(s) checked`);
    } catch (err) {
      console.warn(`[AppManager] app host migration failed: ${(err as Error).message}`);
    }
  }

  /**
   * After adoption: free the slots of instances that did not survive, and give
   * every running UI instance (not a pool member, not a service) its slot. A
   * slot outlives the shell, so an adopted instance mostly holds it already
   * (assignSlot is idempotent); it lacks one when a pass freed it before the
   * survivor was adopted. Not while adoption is pending: the survivors are
   * unknown then, and the reconciler calls this once it adopted them.
   */
  private async settleAdoptedSlots(
    lifecycle: Pick<AppHostServices['lifecycle'], 'releaseDeadSlots'> = this.appHosts().lifecycle,
  ): Promise<void> {
    if (this.adoptionPending) return;
    for (const m of this.registry.getAll()) {
      await lifecycle.releaseDeadSlots(m.id, (id) => this.instances.has(id));
    }
    for (const inst of [...this.instances.values()]) {
      if (inst.inPool || inst.state !== 'resumed') continue;
      if (this.registry.getById(inst.appId)?.componentType === 'service') continue;
      await this.claimHostSlot(inst.appId, inst.instanceId);
    }
  }

  /**
   * An app discovered by clone, scaffold or a copied directory: its
   * installation and host. The `app:installed` listener runs it; the clone,
   * scaffold and origin routes await it, so they answer with the installation
   * in place. `scope`: the scope the app landed in (default: the registry's
   * winner); a copy shadowed by a higher scope is synced from its own
   * manifest. Idempotent, and safe to run twice at once (the registry's writes
   * are guarded). Resolves to why it failed, or null.
   */
  async syncAppHost(
    appId: string,
    scope?: ScopeId,
    lifecycle: Pick<ReturnType<typeof getAppHostServices>['lifecycle'], 'syncDiscovered'> = this.appHosts().lifecycle,
  ): Promise<string | null> {
    // Before the boot migration ran, or when it failed: nothing has synced
    // since, so say so (the migration covers it at the next shell start).
    if (!this.appHostsReady) return 'app hosts are not ready (the boot migration has not completed)';
    const m = this.registry.getById(appId);
    const at = scope ?? m?.scopeId;
    if (!at) return null;
    try {
      const def = this.scopeRegistry.getById(at);
      const manifestPath = join(def.appsDir, appId, 'app.manifest.json');
      if (m?.scopeId !== at && !existsSync(manifestPath)) return null;
      const originId = m?.scopeId === at ? m.originId ?? null : readOriginId(manifestPath);
      await lifecycle.syncDiscovered({ appId, originId, scope: at, source: appSourceFingerprint(def, appId) });
      if (m?.scopeId === at) await this.blockForeignHosts(appId);
      return null;
    } catch (err) {
      console.warn(`[AppManager] app host sync for ${appId} failed: ${(err as Error).message}`);
      return (err as Error).message;
    }
  }

  /**
   * The app's installation in the scope it resolves to, repaired when it is
   * missing: found, else this app's boot-migration sync (`syncAppHost`),
   * then found again. The one repair for every caller that needs the
   * installation (a start, `aura dev` patching, run-as, App Home deletion,
   * the identity reports), so a missing record is never a silent no-op.
   * A record that can't be read throws; no record after the repair answers why.
   */
  async ensureInstallation(
    appId: string,
    hosts: Pick<ReturnType<typeof getAppHostServices>, 'registry' | 'lifecycle'> = this.appHosts(),
  ): Promise<{ installation: AppInstallation } | { installation: null; error: string }> {
    const scope = this.registry.getScopeId(appId);
    if (!scope) return { installation: null, error: `${appId} is not installed` };
    const found = await hosts.registry.findInstallation(appId, scope);
    if (found) return { installation: found };
    // Says why when it can't (also: the boot migration has not completed).
    const why = await this.syncAppHost(appId, scope, hosts.lifecycle);
    const repaired = await hosts.registry.findInstallation(appId, scope);
    return repaired ? { installation: repaired }
      : { installation: null, error: `${appId} has no installation record and it could not be created${why ? ` (${why})` : ''}` };
  }

  /** A manifest host equal to another app's generated label stops routing. */
  private async blockForeignHosts(appId: string): Promise<void> {
    const m = this.registry.getById(appId);
    if (!m || m.scopeId === 'system' || m.hosts.length === 0) return;
    const { lifecycle, guard } = this.appHosts();
    let blocked = false;
    for (const h of m.hosts) {
      if (await lifecycle.isForeignLabel(appId, h.name)) { guard.block(appId, h.name); blocked = true; }
    }
    if (blocked) this.reloadManifest(appId);
  }

  // ─── 5b RS: the kernel respawn of non-surviving runtimes (runtimes/respawn.ts) ──

  /** Former instance id → the respawn of it (resolves to the new id, or null when it failed or was not one). */
  private readonly respawns = new Map<string, Promise<string | null>>();
  /** Writes start once init has read the previous record and started the respawns. */
  private respawnArmed = false;
  private respawnFrozenUntil = 0;
  private respawnQueued = false;
  private respawnLast = '';
  private readonly respawnInstallations = new Map<string, string | null>();

  /**
   * The instance a former one was respawned as, once its respawn has run
   * (the desktop restore maps windows with it); null when it was not
   * respawned or the start failed.
   */
  respawnedInstance(formerInstanceId: string): Promise<string | null> {
    return this.respawns.get(formerInstanceId) ?? Promise.resolve(null);
  }

  /** Started again through the normal resolve, one after another, in the background; failures fail closed (logged). */
  private respawnFromRecord(entries: readonly RespawnEntry[]): void {
    const settle = new Map<string, (id: string | null) => void>();
    for (const e of entries) this.respawns.set(e.formerInstanceId, new Promise((r) => settle.set(e.formerInstanceId, r)));
    this.respawnArmed = true;
    OsEventBus.on('os:shuttingDown', (e) => {
      // A restart without restoring (`aura restart os --no-restore`, the owner's `os/restoreSession` off) brings
      // nothing back, PRoot instances included (M5, as the desktop restore did before 5b RS): an empty record.
      if (e?.restore === false) {
        const empty = { v: 1 as const, entries: [] };
        if (writeRespawnRecord(this.dataDir, empty)) this.respawnLast = JSON.stringify(empty);
        else console.warn('[AppManager] respawn record: cannot clear it for a restart without restoring');
      }
      this.respawnFrozenUntil = Date.now() + RESPAWN_FREEZE_MS;
    });
    void (async () => {
      for (const e of entries) {
        let to: string | null = null;
        try {
          to = await this.respawnOne(e);
          if (to) {
            console.log(`[AppManager] respawned ${e.formerInstanceId} as ${to} (${e.appId})`);
            OsEventBus.emit('app:respawned', { from: e.formerInstanceId, to, appId: e.appId });
          }
        } catch (err) {
          console.warn(`[AppManager] respawn of ${e.formerInstanceId} (${e.appId}) failed: ${(err as Error).message}`);
        }
        settle.get(e.formerInstanceId)?.(to);
      }
      this.noteRespawn();
    })();
  }

  private async respawnOne(e: RespawnEntry): Promise<string | null> {
    const manifest = this.registry.getById(e.appId);
    if (!manifest || !this.isEnabled(e.appId) || this.skipBlocked(manifest, 'respawn')) return null;
    if (manifest.componentType === 'service' || manifest.autoStart) return null; // started by init anyway
    if (e.installationId && (await this.installationIdOf(e.appId)) !== e.installationId) return null; // reinstalled
    return this.start(e.appId, e.owner ? { userId: e.owner } : {});
  }

  /** Rewrite the record after a lifecycle change (coalesced; frozen during a shutdown). */
  private noteRespawn(): void {
    if (!this.respawnArmed || this.respawnQueued) return;
    this.respawnQueued = true;
    queueMicrotask(() => {
      this.respawnQueued = false;
      if (Date.now() < this.respawnFrozenUntil) return;
      void this.writeRespawn().catch((err) => console.warn(`[AppManager] respawn record: ${(err as Error).message}`));
    });
  }

  private async writeRespawn(): Promise<void> {
    const cands = [...this.instances.values()].map((i) => {
      const m = this.registry.getById(i.appId);
      const module = i.sandbox ? this.runtimes.get(i.sandbox) : undefined;
      return {
        instanceId: i.instanceId, appId: i.appId, state: i.state, ...(i.owner ? { owner: i.owner } : {}),
        inPool: i.inPool, preview: i.preview,
        survives: module ? module.capabilities({}).survivesShellRestart : null,
        startedByKernel: !m || m.componentType === 'service' || !!m.autoStart,
      };
    });
    for (const c of cands) {
      if (c.survives === false && !this.respawnInstallations.has(c.appId)) this.respawnInstallations.set(c.appId, await this.installationIdOf(c.appId));
    }
    const record = { v: 1 as const, entries: respawnEntries(cands, (appId) => this.respawnInstallations.get(appId) ?? null) };
    const text = JSON.stringify(record);
    if (text === this.respawnLast || Date.now() < this.respawnFrozenUntil) return;
    if (writeRespawnRecord(this.dataDir, record)) this.respawnLast = text;
    else console.warn('[AppManager] respawn record: cannot write it');
  }

  /** Record an adopted instance's lifecycle status (its runtime's `adoption.measure`). Never throws. */
  private async measureAdopted(instanceId: string): Promise<void> {
    try {
      const status = await this.moduleOf(instanceId).adoption?.measure(instanceId);
      const inst = this.instances.get(instanceId);
      if (status && inst) inst.lifecycle = status;
    } catch (err) {
      console.warn(`[AppManager] lifecycle check of adopted ${instanceId} failed: ${(err as Error).message}`);
    }
  }

  /** A slot is assigned when an instance is claimed for use, never to a pool member. */
  async claimHostSlot(appId: string, instanceId: string): Promise<void> {
    const scope: ScopeId | undefined = this.registry.getScopeId(appId);
    if (!scope) return;
    try { await this.appHosts().lifecycle.claimSlot(appId, scope, instanceId); }
    catch (err) { console.warn(`[AppManager] app host slot for ${instanceId} failed: ${(err as Error).message}`); }
  }

  private releaseHostSlot(appId: string, instanceId: string): void {
    const scope = this.registry.getScopeId(appId);
    if (!scope) return;
    try {
      void this.appHosts().lifecycle.releaseSlot(appId, scope, instanceId)
        .catch((err) => console.warn(`[AppManager] app host slot release for ${instanceId} failed: ${(err as Error).message}`));
    } catch { /* no Valkey: the boot migration frees it */ }
  }

  /**
   * The runner of an instance: the runtime latched on it at spawn (`sandbox`).
   * An instance with none, or a runtime that is not installed, is an error;
   * nothing falls back to another runner (Q17).
   */
  private runnerOf(instanceId: string): SandboxRunner {
    return this.moduleOf(instanceId).runner;
  }

  /** The runtime module of an instance (its latched `sandbox`); same errors as `runnerOf`. */
  private moduleOf(instanceId: string): RuntimeModule {
    const sandbox = this.instances.get(instanceId)?.sandbox;
    if (!sandbox) throw new Error(`${instanceId} has no runtime: it is not a spawned instance`);
    return this.runtimes.require(sandbox);
  }

  /** Every runtime module that has the capability group (D100: groups, never a concrete runner). */
  private modulesWith<G extends 'adoption' | 'sessions' | 'workloads' | 'usage'>(group: G): Array<RuntimeModule & Required<Pick<RuntimeModule, G>>> {
    return this.runtimes.list().filter((m) => m[group] !== undefined) as Array<RuntimeModule & Required<Pick<RuntimeModule, G>>>;
  }

  /** An instance's provisioned tools through its runtime's `tools.status` (5b-2 D-C); null: unknown instance or no tools group. */
  toolsStatusOf(instanceId: string): RuntimeToolsStatus | null {
    const sandbox = this.instances.get(instanceId)?.sandbox;
    return (sandbox ? this.runtimes.get(sandbox)?.tools?.status(instanceId) : undefined) ?? null;
  }

  /** An instance's runtime diagnostics (5b-2 D-R); null: unknown instance or a runtime without them. */
  runtimeDiagnosticsOf(instanceId: string): RuntimeDiagnostics | null {
    const sandbox = this.instances.get(instanceId)?.sandbox;
    return (sandbox ? this.runtimes.get(sandbox)?.diagnostics : undefined) ?? null;
  }

  /** The capabilities of an instance's runtime (ARI §9.5), or null for an unknown instance. */
  runtimeCapabilitiesOf(instanceId: string): RuntimeCapabilities | null {
    const sandbox = this.instances.get(instanceId)?.sandbox;
    const module = sandbox ? this.runtimes.get(sandbox) : undefined;
    return module ? module.runner.capabilities() : null;
  }

  /**
   * An instance's effective capabilities (5b G): its runtime's, narrowed by
   * the installation facts it latched (core `instanceCapabilities`). Null for
   * an instance with no runtime yet. The one input of every per-instance
   * gate in the shell and the CLI: none compares a runtime id.
   */
  instanceCapabilities(instanceId: string): RuntimeCapabilities | null {
    const inst = this.instances.get(instanceId);
    const caps = this.runtimeCapabilitiesOf(instanceId);
    return inst && caps ? effectiveCapabilities(caps, { ...(inst.runAs ? { runAs: inst.runAs } : {}) }) : null;
  }

  /** The instance view's runtime (5b G): `{id, source, capabilities}`, the effective capabilities. Null before a start. */
  instanceRuntime(instanceId: string): { id: string; source?: string; capabilities: RuntimeCapabilities } | null {
    const inst = this.instances.get(instanceId);
    const capabilities = this.instanceCapabilities(instanceId);
    if (!inst?.sandbox || !capabilities) return null;
    return { id: inst.sandbox, ...(inst.runtimeSource ? { source: inst.runtimeSource } : {}), capabilities };
  }

  /**
   * The uid:gid an instance's processes run as (D80 cross-uid mounts): null
   * for a legacy root instance, which keeps its capabilities and writes
   * anywhere; an approved root request is uid 0 without them.
   */
  private processIdentityOf(instanceId: string): { uid: number; gid: number } | null {
    const inst = this.instances.get(instanceId);
    if (!inst) return null;
    if (inst.uid) return { uid: inst.uid, gid: inst.gid ?? inst.uid };
    return inst.approvedRoot ? { uid: 0, gid: 0 } : null;
  }

  /**
   * Where an instance runs, as the kernel knows it (D100 §7, `aura info`): its
   * runtime, how it was chosen, and that runtime's features. Null for an
   * unknown instance. Technical feasibility only, never an authorization.
   */
  runtimeViewOf(instanceId: string): { runtime: string; source?: string; features: RuntimeFeature[] } | null {
    const inst = this.instances.get(instanceId);
    const module = inst?.sandbox ? this.runtimes.get(inst.sandbox) : undefined;
    if (!inst?.sandbox || !module) return null;
    return {
      runtime: inst.sandbox,
      ...(inst.runtimeSource ? { source: inst.runtimeSource } : {}),
      features: moduleFeatures(module, {}),
    };
  }

  /**
   * Liveness through the runtime only (ARI dup #11, 5b-2): every runtime
   * tracks its own workloads (a container's pid is a host pid, invisible
   * here; PRoot probes its own child's pid), so the kernel never probes a pid.
   */
  private instanceAlive(inst: AppInstance): boolean {
    return this.runnerOf(inst.instanceId).isRunning(inst.instanceId);
  }

  /**
   * App processes no tracked process reaches (D-#11), from every runtime that
   * scans its process space (`orphans`). Tracked: the instance records' pids
   * plus every runner's in-flight ones — during spawn(), waitHealthy can poll
   * for up to 30s before the instance entry's `pid` is set, and a running
   * build's client is no instance at all. The caller decides the kill.
   */
  orphanScan(): { trackedPids: number[]; all: RuntimeOrphanProcess[]; squatters: RuntimeOrphanProcess[] } {
    const trackedPids = new Set<number>();
    for (const t of this.instances.values()) if (t.pid != null) trackedPids.add(t.pid);
    for (const { runner: r } of this.runtimes.list()) {
      for (const pid of r.getActivePids()) trackedPids.add(pid);
    }
    const all: RuntimeOrphanProcess[] = [];
    const squatters: RuntimeOrphanProcess[] = [];
    for (const m of this.runtimes.list()) {
      const r = m.orphans?.scan(trackedPids);
      if (r) { all.push(...r.all); squatters.push(...r.squatters); }
    }
    return { trackedPids: [...trackedPids], all, squatters };
  }

  /** The app's current installation (App Host registry), or null when it cannot be read. */
  async installationIdOf(appId: string, scope: string | undefined = this.registry.getScopeId(appId)): Promise<string | null> {
    if (!scope) return null;
    try { return (await this.appHosts().registry.findInstallation(appId, scope))?.installationId ?? null; }
    catch { return null; }
  }

  /**
   * What an app grant of `appId` counts for now (S1, auth/GrantStore.ts
   * `appGrantCounts`): the install scope it resolves to (or `scope`, for a
   * grant given to a copy in that scope) and that scope's installation.
   * Read-only; an unreadable record is no installation, so the grant does
   * not count (fail closed).
   */
  async appGrantBinding(appId: string, scope?: string): Promise<AppGrantBinding> {
    const s = scope ?? this.registry.getScopeId(appId);
    return { scope: s, installationId: await this.installationIdOf(appId, s) };
  }

  /**
   * The runtime a start of `appId` uses (stream R): the installation's
   * override, else the manifest's `sandbox`, else the Runtime Settings
   * default; then installed, enabled, available and capable for what the
   * manifest needs. Throws the Q17 / D75 / capability errors, never falls back.
   */
  async resolveRuntime(appId: string, manifest: AppManifest, opts: { sourceMode?: 'open' | 'closed' } = {}): Promise<ResolvedRuntime & { installationId: string | null }> {
    const installationId = await this.installationIdOf(appId);
    let record = null;
    try { record = await this.runtimeSettings.get(); }
    catch (err) { console.warn(`[AppManager] Runtime Settings unreadable: ${(err as Error).message}`); }
    const sourceMode = opts.sourceMode ?? this.sourceModeOf(appId)?.mode ?? 'closed';
    return { installationId, ...this.runtimes.resolve({ manifest, installationId, sourceMode, record }) };
  }

  /** Every installed app as the D75 migration and the Runtimes page see it. */
  async runtimeApps(): Promise<MigrationApp[]> {
    const out: MigrationApp[] = [];
    for (const m of this.registry.getAll()) {
      out.push({ appId: m.id, manifest: m, installationId: await this.installationIdOf(m.id), sourceMode: this.sourceModeOf(m.id)?.mode ?? 'closed' });
    }
    return out;
  }

  /**
   * The D75 migration report (5b M, `aura runtime migrate --report`): a dry
   * run of the classification over today's installations, their recorded
   * overrides and decisions, what a start would do now, and the recorded
   * report files. Read-only (runtimes/migrateLegacy.ts `migrationReport`).
   */
  async runtimeMigrationReport(): Promise<MigrationReport> {
    return migrationReport(await this.runtimeApps(), {
      registry: this.runtimes, record: await this.runtimeSettings.get(), env: processLegacyEnv(this.baseRootfs), dataDir: this.dataDir,
    });
  }

  /**
   * D75, in kernel init after the App Host migration (D78): record every
   * installation's legacy runtime once (runtimes/migrateLegacy.ts). Never
   * fatal: until it is recorded, an app that names no runtime does not start
   * (`runtime-unresolved`), and the next boot tries again.
   */
  private async migrateRuntimes(): Promise<void> {
    try {
      const result = await migrateLegacyRuntimes(await this.runtimeApps(), {
        store: this.runtimeSettings,
        env: processLegacyEnv(this.baseRootfs),
        dataDir: this.dataDir,
        audit: async (rows, reportFile) => {
          const count = (d: string) => rows.filter((r) => r.decision === d).length;
          await new AdminAudit(() => defaultRedis()).record({
            by: { kind: 'system' }, action: RUNTIME_AUDIT_ACTIONS.migrationRecorded,
            detail: { report: reportFile, unchanged: count('unchanged'), override: count('override'), incompatible: count('incompatible') },
          }).catch((err: unknown) => console.warn(`[AppManager] runtime migration audit failed: ${(err as Error).message}`));
        },
      });
      if (result.incomplete) console.warn(`[AppManager] runtime migration waits for installations of: ${result.incomplete.join(', ')}`);
      if (result.ran) {
        for (const r of result.rows.filter((x) => x.decision !== 'unchanged')) console.log(`[AppManager] runtime migration: ${r.appId} ${r.decision} (${r.reason})`);
        console.log(`[AppManager] runtime migration recorded: ${result.reportFile}`);
      }
    } catch (err) {
      console.warn(`[AppManager] runtime migration failed: ${(err as Error).message}`);
    }
  }

  /**
   * S1 (5-main), in kernel init after the App Host migration: every app
   * grant from before 5-main is pinned to the installation it was given to
   * (the app id's installation in the grant's `appScope`; GrantStore
   * `attachInstallations`), audited `grant.migrated`. A grant whose app has
   * no installation is pinned to none: it never counts and no future
   * installation under that id inherits it (grant it again). Idempotent;
   * never fatal: until it ran, those grants do not count (fail closed), and
   * the next boot retries. Waits for the App Host migration.
   */
  private async migrateGrantInstallations(): Promise<void> {
    if (!this.appHostsReady) {
      console.warn('[AppManager] grant installation migration waits for the App Host migration: app grants from before 5-main do not count until it ran');
      return;
    }
    try {
      const auth = this.auth();
      const hosts = this.appHosts().registry;
      const pinned = await auth.grants.attachInstallations(async (appId, appScope) => {
        const scope = appScope ?? this.registry.getScopeId(appId);
        // Throws on a read error: nothing is pinned to none by a Valkey hiccup.
        return scope ? (await hosts.findInstallation(appId, scope))?.installationId ?? null : null;
      });
      for (const p of pinned) {
        const message = p.installationId
          ? `pinned grant ${p.permission} of app ${p.subject.id} to installation ${p.installationId}`
          : `grant ${p.permission} of app ${p.subject.id} has no installation${p.appScope ? ` in scope ${p.appScope}` : ''}: it no longer counts; grant it again`;
        console.log(`[AppManager] ${message}`);
        await auth.audit.record({
          by: { kind: 'system' }, action: 'grant.migrated', target: `app:${p.subject.id}`, ...(p.installationId ? {} : { outcome: 'failed' }),
          detail: {
            subject: `app:${p.subject.id}`, permission: p.permission, scope: p.scope.kind === 'os' ? 'os' : `${p.scope.kind}:${p.scope.id}`,
            appScope: p.appScope ?? null, installationId: p.installationId, message,
          },
        }).catch(() => undefined);
      }
    } catch (err) {
      console.warn(`[AppManager] grant installation migration failed: ${(err as Error).message}`);
    }
  }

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

  /**
   * Map an app manifest's always-on `ports` block to expose specs applied
   * at every start. Gated by `apps.port`: without the grant we apply nothing
   * and warn, rather than silently honouring a declaration the app can't make.
   */
  private manifestExposeSpecs(manifest: AppManifest): ExposeSpec[] {
    const p = manifest.ports;
    if (!p || (!p.exposes?.length && !p.hostPublish?.length)) return [];
    if (!this.permissions.hasPermission(manifest.id, 'apps.port')) {
      console.warn(`[AppManager] ${manifest.id} declares ports but lacks 'apps.port' — ignoring (aura grant perms ${manifest.id} apps.port; aura dev validate reports it)`);
      return [];
    }
    const specs: ExposeSpec[] = [];
    for (const e of p.exposes ?? []) {
      specs.push({ kind: 'into', sourceAppId: e.sourceApp, sourcePort: e.sourcePort, port: e.port });
    }
    for (const h of p.hostPublish ?? []) {
      specs.push({ kind: 'host', sourceAppId: manifest.id, sourcePort: h.port, port: h.hostPort, bindAddr: '127.0.0.1' });
    }
    return specs;
  }

  /**
   * Replace any toolchain entry that's currently a symlink with the real
   * shim-script content. PRoot's ptrace-based bind cannot translate
   * `readlink()` on bound symlinks — Node's `realpathSync` then throws
   * EINVAL on entry-point resolution (see ProotRunner bind setup).
   *
   * The Dockerfile's dev CMD already installs the shim via `install -D`,
   * but that only runs on container create. If the running image was built
   * before that change, the toolchain entries are still symlinks. Healing
   * here makes the fix work the moment the shell process starts, without
   * needing a `docker compose up --build`.
   *
   * Tools handled today: `aura` (the CLI). Add more entries here if other
   * tools ever ship as `#!/usr/bin/env node` scripts. Plain executables
   * (bash, node, git, curl, claude) don't need a shim.
   */
  private healToolchainShims(): void {
    const shimSource = '/workspace/os/aura-cli-shim.sh';
    if (!existsSync(shimSource)) return; // dev-only path; skip silently in prod
    let shimContent: string;
    try { shimContent = readFileSync(shimSource, 'utf-8'); }
    catch { return; }

    const targets = [
      join(this.toolchainDir, 'bin', 'aura'),
      '/usr/local/bin/aura',
    ];
    for (const target of targets) {
      try {
        let needsWrite = true;
        if (existsSync(target)) {
          const st = lstatSync(target);
          if (st.isFile()) {
            // Already a regular file — only rewrite if content drifted.
            try { needsWrite = readFileSync(target, 'utf-8') !== shimContent; }
            catch { needsWrite = true; }
          } else {
            // Symlink (or something else) — replace.
            unlinkSync(target);
          }
        }
        if (needsWrite) {
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(target, shimContent);
          chmodSync(target, 0o755);
          console.log(`[AppManager] healed toolchain shim → ${target}`);
        }
      } catch (err) {
        console.warn(`[AppManager] could not heal ${target}: ${(err as Error).message}`);
      }
    }

    // Mirror /workspace/os/bashrc.aura.sh into the base-rootfs that every
    // PRoot uses as its `/`. The Dockerfile dev CMD already does this on
    // container create, but a workspace-side edit to the bashrc otherwise
    // requires `docker compose up --build` to land — this self-heal makes
    // every shell startup pick up the latest version.
    const bashrcSource = '/workspace/os/bashrc.aura.sh';
    const baseRootfsRoot = process.env['AURA_BASE_ROOTFS'] ?? '/os/base-rootfs';
    if (existsSync(bashrcSource) && existsSync(baseRootfsRoot)) {
      try {
        const content = readFileSync(bashrcSource, 'utf-8');
        for (const dst of [join(baseRootfsRoot, 'root', '.bashrc'), join(baseRootfsRoot, 'etc', 'profile.d', 'aura-prompt.sh')]) {
          mkdirSync(dirname(dst), { recursive: true });
          let drift = true;
          try { drift = readFileSync(dst, 'utf-8') !== content; } catch { /* not present */ }
          if (drift) {
            writeFileSync(dst, content);
            chmodSync(dst, 0o644);
            console.log(`[AppManager] healed bashrc → ${dst}`);
          }
        }
      } catch (err) {
        console.warn(`[AppManager] bashrc heal failed: ${(err as Error).message}`);
      }
    }

    // The image's infrastructure tools (docker, oras) into /os/toolchain/bin,
    // so syncToolchainMirror below takes them into the volume mirror: wildcard
    // apps (the Terminal) need docker for `aura jump`, and the OS install
    // workflow needs oras (tool-provision.ts IMAGE_TOOLS). Never gated by
    // capabilities.json: these are not optional capabilities.
    for (const name of healImageTools(this.toolchainDir)) {
      console.log(`[AppManager] healed ${name} → ${join(this.toolchainDir, 'bin', name)}`);
    }

    // Pre-create the master's home (the OS's own, see scopes/home.ts). Private
    // Homes and App Homes are created lazily by the Home Resolver, owned by
    // their identity (D65): never pre-created here as root.
    try {
      mkdirSync(masterHomeDir(this.dataDir), { recursive: true });
    } catch (err) {
      console.warn(`[AppManager] could not pre-create the master home: ${(err as Error).message}`);
    }
    this.migrateLegacySharedHome();
    this.seedPrivateHome();

    // Pre-create /aura/{all-tools,my-tools} as empty directories in the
    // base-rootfs so PRoot's --bind has guaranteed mount points. PRoot can
    // create missing dst paths in some versions but not others; pre-creating
    // them removes the ambiguity and avoids the "binds silently dropped →
    // /aura/my-tools doesn't exist in the proot → bashrc PATH guard skips →
    // htop not found" failure mode.
    if (existsSync(baseRootfsRoot)) {
      // SHARED_HOME_PATH is in this list for the same reason: ProotRunner binds
      // the volume-backed home there, and a missing mount point means the bind
      // is silently dropped — every tool inside the proot would then write its
      // state to the throwaway base-rootfs again.
      for (const mountPoint of [
        join(baseRootfsRoot, 'aura', 'all-tools'),
        join(baseRootfsRoot, 'aura', 'my-tools'),
        join(baseRootfsRoot, ...SHARED_HOME_PATH.split('/').filter(Boolean)),
      ]) {
        try { mkdirSync(mountPoint, { recursive: true }); }
        catch (err) { console.warn(`[AppManager] could not pre-create ${mountPoint}: ${(err as Error).message}`); }
      }
    }

    this.syncToolchainMirror();
  }

  /**
   * One-time move of the pre-multi-user home (`aura/home/user`, a single dir
   * shared by every app container) onto the per-user layout
   * (`scopes/users/<id>/home`).
   *
   * Runs on boot and is a no-op afterwards. Only ever MOVES entries the new
   * home doesn't already have, and never deletes: if both dirs hold the same
   * name the new one wins and the legacy copy is left in place for the user
   * to inspect. Leaving the legacy dir behind (rather than removing it once
   * empty) is deliberate — it costs nothing and a home is the last thing that
   * should be cleaned up automatically.
   */
  private migrateLegacySharedHome(): void {
    const legacy = legacySharedHomeDir(this.dataDir);
    const target = userHomeDir(this.dataDir);
    if (!existsSync(legacy)) return;
    let entries: string[];
    try { entries = readdirSync(legacy); } catch { return; }
    const moved: string[] = [];
    const kept:  string[] = [];
    for (const name of entries) {
      const dst = join(target, name);
      if (existsSync(dst)) { kept.push(name); continue; }
      try {
        renameSync(join(legacy, name), dst);
        moved.push(name);
      } catch (err) {
        // Cross-device or permission problems: leave the entry where it is
        // rather than half-copying someone's home.
        console.warn(`[AppManager] home migration skipped ${name}: ${(err as Error).message}`);
      }
    }
    if (moved.length) {
      console.log(
        `[AppManager] migrated ${moved.length} home entries ${legacy} → ${target} (${moved.join(', ')})`,
      );
    }
    if (kept.length) {
      console.log(
        `[AppManager] left ${kept.length} legacy home entries in ${legacy} — the new home already has ` +
        `them (${kept.join(', ')})`,
      );
    }
  }

  /**
   * Seed a Private Home from os/home-seed (homeSeed.ts): the onboarding
   * AGENTS.md and whatever convention files the seed ships (D96: the core
   * copies files, it never reads or depends on a product's format; the
   * distribution ships no product adapter). Only missing files are copied, as the home's owner
   * (`seedHomeAs`); an existing ~/AGENTS.md gets new marked sections appended
   * once. Only Private Homes are seeded (D65): App Homes start empty (Q15),
   * and the master home is the OS's own.
   */
  private seedPrivateHome(target: string = userHomeDir(this.dataDir)): void {
    const seedDir = [process.env.AURA_HOME_SEED_DIR, '/os/home-seed', '/workspace/os/home-seed']
      .find((dir): dir is string => !!dir && existsSync(dir));
    if (!seedDir) return;
    const r = seedHomeAs(seedDir, target, (msg) => console.warn(`[AppManager] ${msg}`));
    if (r.copied.length) console.log(`[AppManager] seeded Private Home ${target} (${r.copied.join(', ')})`);
    if (r.appended.length) console.log(`[AppManager] ${target}/AGENTS.md: added section(s) ${r.appended.join(', ')}`);
  }

  /**
   * Keep /os/toolchain/bin and its mirror in the aura-app-data named volume
   * in sync — in BOTH directions.
   *
   * Three reasons this mirror exists:
   *  1. Sibling containers' bind sources are resolved by the HOST docker
   *     daemon, which cannot see paths that only exist inside the aura-shell
   *     image (like /os/toolchain). A named-volume subpath can be mounted
   *     into them; a shell-internal path cannot.
   *  2. It is the only toolchain copy on the SAME filesystem as the
   *     per-instance allowlist dirs (`<dataDir>/aura/runtime/<inst>/tools`),
   *     which is what lets `provisionAllowlist` hardlink from it. /os/toolchain
   *     lives on the shell image's overlay, so linking from there fails EXDEV.
   *  3. It is the only copy that SURVIVES a container recreate. /os/toolchain
   *     is an image layer, so every `cap install` addition to it is thrown
   *     away with the old writable layer on `compose up --build` / recreate,
   *     while `capabilities.json` (also on the volume) still reports the cap
   *     as installed. The mirror keeps the binary; the restore pass below
   *     copies it back so the two never drift apart again.
   *
   * The restore pass only ever ADDS names the mirror has and the toolchain
   * lacks. `cap remove` unlinks from both dirs, so a mirror-only name can't
   * be an uninstall we're resurrecting — it is always a lost binary.
   *
   * Shared libraries come back too. They are mirrored the same way (see
   * `toolchainMirrorLib`), and because `.libs.json` records each one's ORIGINAL
   * absolute path, the restore pass can put them back where the loader expects
   * them — in /os/base-rootfs for PRoot, and in this container's own /usr/lib,
   * which is the copy `apt-get install` wrote into the writable layer and the
   * recreate threw away. Without that second restore a dynamically-linked cap
   * breaks in `aura-shell` itself, since os/toolchain-path.sh puts the mirror
   * on the master's PATH. Verify any time with `aura cap doctor`.
   *
   * Idempotent, and must run BEFORE any allowlist provisioning that expects a
   * newly installed capability — in hardlink mode you cannot link a binary
   * that hasn't reached the mirror yet. `cap install` calls this before
   * refreshing running instances for exactly that reason.
   *
   * Returns the number of entries in the mirror afterwards (0 only when
   * neither dir is usable, which leaves the OS in legacy symlink mode).
   */
  syncToolchainMirror(): number {
    const srcBin    = join(this.toolchainDir, 'bin');
    const mirrorBin = toolchainMirrorBin(this.dataDir);
    try {
      mkdirSync(mirrorBin, { recursive: true });
      // The toolchain dir itself can be missing after a recreate if nothing
      // in the image populated it — create it so the restore pass below has
      // somewhere to put the binaries the mirror still holds.
      try { mkdirSync(srcBin, { recursive: true }); }
      catch (err) { console.warn(`[AppManager] could not create ${srcBin}: ${(err as Error).message}`); }
      for (const name of existsSync(srcBin) ? readdirSync(srcBin) : []) {
        // Package trees are directories; syncPackages below handles them.
        if (name === PACKAGE_DIR) continue;
        const src = join(srcBin, name);
        const dst = join(mirrorBin, name);
        let needsCopy = true;
        try {
          const sStat = lstatSync(src);
          const dStat = lstatSync(dst);
          // Skip when same size + dst mtime >= src mtime (good-enough idempotency
          // for an image-shipped toolchain). Re-copy on size or mtime drift.
          if (sStat.size === dStat.size && dStat.mtimeMs >= sStat.mtimeMs) needsCopy = false;
        } catch { /* dst missing */ }
        if (!needsCopy) continue;
        try {
          // copyFileSync truncates in place, preserving the inode — so any
          // allowlist hardlinks already pointing at this binary see the new
          // content instead of being left on an orphaned old version.
          copyFileSync(src, dst);
          chmodSync(dst, 0o755);
        } catch (err) {
          console.warn(`[AppManager] toolchain mirror ${src} → ${dst} failed: ${(err as Error).message}`);
        }
      }
      // ─── restore pass: mirror → toolchain ────────────────────────────
      // Anything the volume-backed mirror has that the image-layer toolchain
      // lost (container recreate) is copied back, so /os/toolchain/bin,
      // `cap list` and the sandboxes agree again. Symlink-mode instances
      // enumerate the real store, so without this they'd silently lose caps
      // that hardlink-mode instances still get.
      const restored: string[] = [];
      for (const name of readdirSync(mirrorBin)) {
        if (name === PACKAGE_DIR) continue;
        const dst = join(srcBin, name);
        if (existsSync(dst)) continue;
        try {
          copyFileSync(join(mirrorBin, name), dst);
          chmodSync(dst, 0o755);
          restored.push(name);
        } catch (err) {
          console.warn(`[AppManager] toolchain restore ${name} → ${dst} failed: ${(err as Error).message}`);
        }
      }
      if (restored.length) {
        console.log(
          `[AppManager] restored ${restored.length} lost toolchain binaries from the mirror ` +
          `(${restored.join(', ')})`,
        );
      }
      // Package trees (tool-packages.ts) both ways, adding only what is absent —
      // the same rule as the binary passes above.
      syncPackages(srcBin, mirrorBin);
      const restoredPkgs = syncPackages(mirrorBin, srcBin);
      if (restoredPkgs.length) {
        console.log(`[AppManager] restored ${restoredPkgs.length} lost toolchain package(s) from the mirror (${restoredPkgs.join(', ')})`);
      }
      this.syncToolchainLibs(srcBin, mirrorBin);

      const count = readdirSync(mirrorBin).length;
      console.log(`[AppManager] toolchain mirrored → ${mirrorBin} (${count} entries)`);
      return count;
    } catch (err) {
      console.warn(`[AppManager] toolchain mirror failed: ${(err as Error).message}`);
      return 0;
    }
  }

  /**
   * Mirror the toolchain LIB store both ways, then put every recorded library
   * back at its original absolute path wherever that path is now empty.
   *
   * Three trees need the same libraries and lose them for different reasons:
   * `/os/toolchain/lib` and `/os/base-rootfs` are image layers, and the shell's
   * own `/usr/lib` is a writable layer — a recreate discards all three, while
   * the named volume keeps the store. `.libs.json` carries each library's
   * origin path, so the restore is exact rather than a guess.
   *
   * Only ever ADDS absent paths, exactly like the binary restore pass above,
   * so it can never overwrite a library the image legitimately ships.
   */
  private syncToolchainLibs(srcBin: string, mirrorBin: string): void {
    const srcLib    = toolchainLibFor(srcBin);
    const mirrorLib = toolchainMirrorLib(this.dataDir);
    try {
      mkdirSync(mirrorLib, { recursive: true });
      try { mkdirSync(srcLib, { recursive: true }); }
      catch (err) { console.warn(`[AppManager] could not create ${srcLib}: ${(err as Error).message}`); }

      // Forward + restore, by soname. Same size+mtime idempotency as the bin
      // pass, but NOT the same in-place copy: the bin pass may truncate
      // because ETXTBSY protects a running executable, while a mapped `.so`
      // has no such guard and truncation SIGBUSes every process using it.
      // `replaceLibFile` swaps the dirent by rename instead; the stale
      // per-instance hardlinks this leaves behind are re-linked by
      // `materialiseLibs` on the next provision.
      for (const [from, to] of [[srcLib, mirrorLib], [mirrorLib, srcLib]] as const) {
        for (const name of existsSync(from) ? readdirSync(from) : []) {
          const src = join(from, name);
          const dst = join(to, name);
          try {
            const sStat = lstatSync(src);
            try {
              const dStat = lstatSync(dst);
              if (sStat.size === dStat.size && dStat.mtimeMs >= sStat.mtimeMs) continue;
            } catch { /* dst missing */ }
            replaceLibFile(src, dst);
          } catch (err) {
            console.warn(`[AppManager] toolchain lib ${src} → ${dst} failed: ${(err as Error).message}`);
          }
        }
      }

      const map = readLibMap(mirrorBin);
      const intoShell   = restoreLibsFromStore(map, mirrorLib, '/');
      const intoRootfs  = restoreLibsFromStore(map, mirrorLib, this.baseRootfs);
      const total = intoShell.length + intoRootfs.length;
      if (total) {
        console.log(
          `[AppManager] restored ${total} shared librar${total === 1 ? 'y' : 'ies'} lost to a recreate ` +
          `(${intoShell.length} in the shell, ${intoRootfs.length} in base-rootfs)`,
        );
      }
    } catch (err) {
      console.warn(`[AppManager] toolchain lib mirror failed: ${(err as Error).message}`);
    }
  }

  /**
   * Re-materialise the per-instance tool allowlist for every live instance
   * of `appId`. Call after a `cap grant` / `cap revoke` so a running app
   * picks up the change WITHOUT a backend respawn — the sandbox mount is at
   * the directory level, so adding/removing entries is immediately visible
   * inside a running instance (true for hardlinks and symlinks alike).
   *
   * Returns the list of affected instances (useful for endpoint responses
   * that want to confirm what was refreshed).
   */
  refreshInstanceTools(appId: string): string[] {
    return this.applyInstanceTools(appId).filter((r) => r.state === 'applied').map((r) => r.target.instanceId);
  }

  /**
   * The app's tool grant applied to every running instance through its
   * runtime's `tools` group (D100 §5): per instance, what the provider
   * confirmed (`applied`, with `enforcement: enforced|advisory`), `failed`
   * or `unsupported`. `aura cap grant|revoke` prints it.
   */
  applyInstanceTools(appId: string): RuntimeOperationResult[] {
    // D108: the tools a ready setup approved (the effective view) are provisioned like declared ones.
    const manifest = this.effectiveManifest(appId);
    if (!manifest) return [];
    const results: RuntimeOperationResult[] = [];
    for (const inst of this.getInstancesByApp(appId)) {
      const target = { instanceId: inst.instanceId };
      let r: RuntimeOperationResult;
      try {
        const tools = this.moduleOf(inst.instanceId).tools;
        r = tools
          ? tools.apply(inst.instanceId, { tools: manifest.tools })
          : operationResult('tools.liveGrant', target, 'unsupported', { error: { code: 'feature-unsupported', message: `runtime ${inst.sandbox} provisions no tools` } });
        // OS sidecars with tools of their own hold (theirs ∩ the app's): a
        // grant/revoke on the app, or a template edit, changes them too.
        if (r.state === 'applied') this.osSidecars.refreshTools(inst.instanceId);
      } catch (err) {
        r = operationResult('tools.liveGrant', target, 'failed', { error: { code: 'provisioning-failed', message: (err as Error).message } });
      }
      if (r.state !== 'applied') console.warn(`[AppManager] refresh tools for ${inst.instanceId}: ${r.state}${r.error ? `: ${r.error.message}` : ''}`);
      results.push(r);
    }
    return results;
  }

  /**
   * After a successful `cap install`, refresh every running instance whose
   * effective tool set depends on what's installed — wildcard (`'*'`) AND
   * deny-list (`'#'`, all-except) apps both gain the new binary. Plain
   * allow-list apps are unaffected — they only get what they name.
   *
   * Callers must run `syncToolchainMirror()` FIRST: allowlist entries are
   * hardlinked from the mirror, so a cap that hasn't reached it yet has
   * nothing to link from.
   */
  refreshWildcardApps(): string[] {
    const refreshed: string[] = [];
    for (const m of this.registry.getAll()) {
      if (!toolsTrackInstalledCaps(m.tools)) continue;
      refreshed.push(...this.refreshInstanceTools(m.id));
    }
    return refreshed;
  }

  // ─── Enable / disable apps ────────────────────────────────────────────────
  // Android-style component enable state. Default is "enabled"; storing only
  // the disabled set means a freshly-scaffolded app is live without any
  // migration. AppManager owns `os/app-enabled` (Phase 6 K): `init()`
  // hydrates it and `setEnabled` / `forgetEnabledState` persist it.

  // ── Production builds (appBuild.ts) ──────────────────────────────────────

  /** How `appId` starts next time (prod build or astro dev) and why; null if unknown. */
  serveStateOf(appId: string): ServeState | null {
    const manifest = this.registry.getById(appId);
    return manifest ? serveState(manifest.appDir, manifest) : null;
  }

  /**
   * The runtime app builds and provisioning run on (5b-2 D-B, D100 owner
   * decision 2): the first installed runtime with the `build` group (the
   * container module today, as before). None: builds fail closed, never in
   * the kernel or the app.
   */
  /**
   * The runtime that runs build workloads, checked to enforce every limit of
   * `limits` (D106: mandatory; refused with `feature-unsupported` naming the
   * missing limits, never run without them).
   */
  private builder(limits: ResourceLimits = DEFAULT_BUILD_LIMITS): RuntimeBuild {
    const m = this.runtimes.list().find((x) => x.build);
    if (!m?.build) throw new Error('capability-missing: build.execute (no installed runtime builds apps)');
    requireLimits(m, {}, limits, this.runtimes.list());
    return m.build;
  }

  /** One app build at a time (each is a capped container, still heavy). */
  private buildChain: Promise<unknown> = Promise.resolve();
  /**
   * `astro build` an app (ContainerRunner.buildApp — a throwaway container)
   * and stamp the build with the fingerprint of the sources it was made from.
   * Skips apps that can't run from a build, and — unless `force` — apps whose
   * build is current. Running instances keep their mode until they restart,
   * and keep loading their own chunks: each production start runs from its
   * own copy of the build (appBuild.ts prepareServe), and the build is staged
   * and merged in (installBuild), old files pruned only when no instance
   * exists (instances adopted from before the copies, D12 R2).
   */
  async buildApp(appId: string, opts: { force?: boolean } = {}): Promise<{
    appId: string; ok: boolean; built: boolean; skipped?: string; output?: string; ms: number; state: ServeState | null;
  }> {
    const manifest = this.registry.getById(appId);
    if (!manifest) throw new Error(`App not found: ${appId}`);
    const t0 = Date.now();
    const done = (r: { ok: boolean; built: boolean; skipped?: string; output?: string }) =>
      ({ appId, ...r, ms: Date.now() - t0, state: serveState(manifest.appDir, manifest) });
    const cap = prodCapability(manifest.appDir, manifest);
    if (!cap.capable) return done({ ok: true, built: false, skipped: `${cap.reason}${cap.detail ? `: ${cap.detail}` : ''}` });
    if (!opts.force && serveState(manifest.appDir, manifest).mode === 'prod') return done({ ok: true, built: false, skipped: 'build is current' });
    if (!existsSync(join(manifest.appDir, 'node_modules'))) {
      // The throwaway builder installs them (P5-3): never the app, never at its start.
      const p = await this.provisionApp(appId);
      if (!p.ok) return done({ ok: false, built: false, skipped: 'dependencies could not be installed', output: p.output });
    }
    const run = async () => {
      const fingerprint = appFingerprint(manifest.appDir, manifest.build?.ignore ?? []);
      console.log(`[AppManager] build: ${appId} …`);
      OsEventBus.emit('app:build', { appId, phase: 'start' });
      let res: { ok: boolean; output: string };
      try {
        prepareBuildStaging(manifest.appDir);
        res = await this.builder(DEFAULT_BUILD_LIMITS).build({ appId, appDir: manifest.appDir, limits: DEFAULT_BUILD_LIMITS });
        if (res.ok) {
          // While the boot adoption scan is pending, survivors of the last shell are unknown: keep their files.
          installBuild(manifest.appDir, { prune: !this.adoptionPending && this.getInstancesByApp(appId).length === 0 });
          writeBuildStamp(manifest.appDir, fingerprint);
        }
      } catch (err) {
        OsEventBus.emit('app:build', { appId, phase: 'failed' });
        return done({ ok: false, built: false, output: `cannot install the build: ${(err as Error).message}` });
      } finally {
        try { discardBuildStaging(manifest.appDir); } catch { /* next build clears it */ }
      }
      console.log(`[AppManager] build: ${appId} ${res.ok ? 'ok' : 'FAILED'} (${Math.round((Date.now() - t0) / 1000)} s)`);
      OsEventBus.emit('app:build', { appId, phase: res.ok ? 'done' : 'failed' });
      return done({ ok: res.ok, built: res.ok, ...(res.ok ? {} : { output: res.output }) });
    };
    const next = this.buildChain.then(run, run);
    this.buildChain = next.catch(() => undefined);
    return next;
  }

  /**
   * Stream T: an app that may only run from its production build (a user's
   * session host): build it now when its build is missing or stale
   * (`buildApp`, staged and merged, so running instances keep their files),
   * and fail visibly when it still isn't current. The serve decision never
   * reads the system mode: Developer Mode does not make an app a dev server.
   */
  private async ensureProductionBuild(appId: string, manifest: AppManifest & { appDir: string }): Promise<void> {
    if (serveState(manifest.appDir, manifest).mode === 'prod') return;
    const r = await this.buildApp(appId);
    const after = serveState(manifest.appDir, manifest);
    if (after.mode !== 'prod') {
      throw new Error(`${appId} runs only from its current production build, and it has none (${after.reason}`
        + `${r.ok ? '' : `; the build failed: ${buildFailureReason(r)}`}): not started (never as a dev server)`);
    }
  }

  /** One provisioning per app dir at a time; a second caller waits for the first. */
  private readonly provisioning = new Map<string, Promise<{ ok: boolean; ran: boolean; output: string }>>();

  /**
   * Install an app's dependencies (npm/pnpm tree, `@aura/*` packages) in the
   * throwaway builder container (P5-3): as root inside that container, with
   * no app runtime, no socket, no home and no token, caches in
   * `/data/aura/cache/builder`. Never in the shell, never in the app.
   * `ok` means the app no longer needs provisioning. Before the first start
   * of a non-root app, after an install, and before a build.
   */
  async provisionApp(appId: string, opts: { appDir?: string; onLine?: (line: string) => void } = {}): Promise<{ ok: boolean; ran: boolean; output: string }> {
    const manifest = this.registry.getById(appId);
    if (!manifest) throw new Error(`App not found: ${appId}`);
    const appDir = opts.appDir ?? manifest.appDir;
    const runtime = manifest.runtime === 'raw' ? 'raw' : 'astro';
    if (!needsProvisioning(appDir, runtime)) return { ok: true, ran: false, output: '' };
    const running = this.provisioning.get(appDir);
    if (running) return running;
    const run = (async () => {
      console.log(`[AppManager] provision: ${appId} in the builder …`);
      const res = await this.builder(DEFAULT_BUILD_LIMITS).provision({ appId, appDir, runtime, limits: DEFAULT_BUILD_LIMITS, ...(opts.onLine ? { onLine: opts.onLine } : {}) });
      const ok = res.ok && !needsProvisioning(appDir, runtime);
      console.log(`[AppManager] provision: ${appId} ${ok ? 'ok' : 'FAILED'}`);
      return { ok, ran: true, output: res.output };
    })();
    this.provisioning.set(appDir, run);
    try { return await run; } finally { this.provisioning.delete(appDir); }
  }

  /**
   * Validate a staged tree before it is installed (Phase 7a, Q23 "validate
   * before the swap", owner decision 2): its dependencies installed and, when
   * it can run from a build, `astro build` run and stamped, all in the
   * throwaway builder through the runtime build group (5b-2 D-B, D106 limits; no socket, no home, no secrets), in `dir` itself. The
   * built tree is then installed as is, so the first start finds its build
   * current (one build). The app need not be registered.
   */
  async prepareStagedTree(appId: string, dir: string, manifest: AppManifest, opts: { onLine?: (line: string) => void } = {}): Promise<{
    ok: boolean; step?: 'provision' | 'build'; output: string; provisioned: boolean; built: boolean;
    lockfileHash: string | null; builderImage: string | null;
  }> {
    const runtime = manifest.runtime === 'raw' ? 'raw' : 'astro';
    const lockfileHash = (() => {
      for (const f of ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock']) {
        try { return `${f}:${createHash('sha256').update(readFileSync(join(dir, f))).digest('hex')}`; } catch { /* next */ }
      }
      return null;
    })();
    const base = { lockfileHash, builderImage: BASE_IMAGE };
    let provisioned = false;
    if (needsProvisioning(dir, runtime)) {
      const res = await this.builder(DEFAULT_BUILD_LIMITS).provision({ appId, appDir: dir, runtime, limits: DEFAULT_BUILD_LIMITS, ...(opts.onLine ? { onLine: opts.onLine } : {}) });
      if (!res.ok || needsProvisioning(dir, runtime)) return { ok: false, step: 'provision', output: res.output, provisioned: false, built: false, ...base };
      provisioned = true;
    }
    const cap = prodCapability(dir, manifest);
    if (!cap.capable) return { ok: true, output: '', provisioned, built: false, ...base };
    const run = async () => {
      const fingerprint = appFingerprint(dir, manifest.build?.ignore ?? []);
      try {
        prepareBuildStaging(dir);
        const res = await this.builder(DEFAULT_BUILD_LIMITS).build({ appId, appDir: dir, limits: DEFAULT_BUILD_LIMITS });
        if (!res.ok) return { ok: false, step: 'build' as const, output: res.output, provisioned, built: false, ...base };
        installBuild(dir, { prune: true });
        writeBuildStamp(dir, fingerprint);
        return { ok: true, output: '', provisioned, built: true, ...base };
      } finally {
        try { discardBuildStaging(dir); } catch { /* next build clears it */ }
      }
    };
    // One app build at a time (buildApp's chain).
    const next = this.buildChain.then(run, run);
    this.buildChain = next.catch(() => undefined);
    return next;
  }

  /**
   * Bring the registry copy of this app's @aura/* packages up to date
   * (`aura sdk install` compares digests). `changed` says whether what the
   * app builds against is different now.
   */
  async refreshSdk(appId: string): Promise<{ changed: boolean; warning?: string }> {
    const manifest = this.registry.getById(appId);
    if (!manifest) throw new Error(`App not found: ${appId}`);
    const before = sdkFingerprint(manifest.appDir);
    const warning = await refreshAuraPackages(manifest.appDir);
    return { changed: sdkFingerprint(manifest.appDir) !== before, ...(warning ? { warning } : {}) };
  }

  isEnabled(appId: string): boolean {
    return !this.disabled.has(appId);
  }

  /** Returns an explicit `{ appId → boolean }` map for every known app. */
  getEnabledState(): Record<string, boolean> {
    const out: Record<string, boolean> = {};
    for (const m of this.registry.getAll()) out[m.id] = !this.disabled.has(m.id);
    return out;
  }

  /** Bulk seed (tests; `init()` hydrates from the KV). Accepts `{ appId → boolean }`. */
  setEnabledState(state: Record<string, boolean>): void {
    this.disabled = new Set(Object.entries(state).filter(([, v]) => v === false).map(([k]) => k));
  }

  /**
   * The kernel owns `os:app-enabled` (D97, Phase 6 K). Hydrated at the start
   * of `init()`, so its autoStart / warmPool / service loops skip disabled
   * apps from the first tick; missing keys mean enabled. Never throws.
   */
  private async hydrateEnabledState(): Promise<void> {
    try {
      const kv = defaultKv();
      try {
        const state = await kv.getValue<Record<string, boolean>>(ENABLED_KEY.ns, ENABLED_KEY.key);
        if (state) this.setEnabledState(state);
      } finally { await kv.close().catch(() => undefined); }
    } catch (err) {
      console.warn(`[AppManager] could not hydrate the enabled state: ${(err as Error).message}`);
    }
  }

  /** Persist the whole map (idempotent if the KV ever drifted). False when the KV write failed. */
  private async persistEnabledState(mutate?: (map: Record<string, boolean>) => void): Promise<boolean> {
    try {
      const kv = defaultKv();
      try {
        if (mutate) {
          const map = (await kv.getValue<Record<string, boolean>>(ENABLED_KEY.ns, ENABLED_KEY.key)) ?? {};
          mutate(map);
          await kv.set(ENABLED_KEY.ns, ENABLED_KEY.key, map);
        } else {
          await kv.set(ENABLED_KEY.ns, ENABLED_KEY.key, this.getEnabledState());
        }
      } finally { await kv.close().catch(() => undefined); }
      return true;
    } catch (err) {
      console.warn(`[AppManager] could not persist the enabled state: ${(err as Error).message}`);
      return false;
    }
  }

  /** A removed app leaves the persisted enabled map (its next install starts enabled). */
  async forgetEnabledState(appId: string): Promise<void> {
    this.disabled.delete(appId);
    await this.persistEnabledState((map) => { delete map[appId]; });
  }

  /**
   * Flip the enabled flag. Disabling stops every running instance + clears
   * the warm pool (matches Android's "force stop on disable" behaviour the
   * user asked for). Enabling re-arms autoStart / warmPool by re-running
   * the same init() side-effects, scoped to this app.
   */
  async setEnabled(appId: string, enabled: boolean): Promise<{ persisted: boolean }> {
    if (!this.registry.has(appId)) throw new Error(`Unknown app: ${appId}`);
    // Critical OS-infrastructure apps (e.g. com.aura.registry) refuse the
    // disable path. They can still be stopped/restarted via the normal
    // lifecycle endpoints — the guard only blocks the persistent
    // "user said no, don't auto-start this anymore" toggle.
    if (!enabled) {
      const m = this.registry.getById(appId);
      if (m?.critical) {
        throw new Error(
          `App ${appId} is marked critical: true in its manifest and cannot be disabled. ` +
          `Use \`aura stop app ${appId}\` for a one-shot stop instead.`,
        );
      }
    }
    const wasEnabled = !this.disabled.has(appId);
    if (enabled === wasEnabled) return { persisted: await this.persistEnabledState() };
    if (enabled) {
      this.disabled.delete(appId);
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
      this.disabled.add(appId);
      // Kill everything we know about for this app (instances + pool members
      // both live in `this.instances`).
      for (const inst of this.getInstancesByApp(appId)) {
        try { await this.stop(inst.instanceId); }
        catch (err) { console.warn(`[AppManager] disable: stop ${inst.instanceId} failed: ${(err as Error).message}`); }
      }
    }
    // Persisted before the event, so a listener reading the KV sees the new state.
    const persisted = await this.persistEnabledState();
    OsEventBus.emit('app:enabledChanged', { appId, enabled });
    return { persisted };
  }

  async init(): Promise<void> {
    mkdirSync(join(this.dataDir, 'apps'), { recursive: true });
    await this.hydrateEnabledState();
    // 5b RS: what ran on a non-surviving runtime when the previous kernel ended, read before anything changes it.
    const respawn = readRespawnRecord(this.dataDir).entries;
    this.healToolchainShims();
    // D80: probe idmapped binds in the background (never holds boot); false until it passes.
    if (this.probeIdmap) void this.container.probeIdmappedMounts().catch(() => undefined);
    await this.prepareAppHostGuard();
    // Before the scan: an install a crash interrupted is finished or undone (Phase 7a).
    if (this.installRecovery) {
      try {
        for (const r of this.installRecovery()) {
          const line = `[AppManager] install recovery: ${r.scope}/${r.appId} ${r.outcome}${r.detail ? ` (${r.detail})` : ''}`;
          if (r.outcome === 'failed') console.error(line); else console.warn(line);
        }
      } catch (err) {
        console.error(`[AppManager] install recovery failed: ${(err as Error).message}`);
      }
    }
    await this.registry.init();
    this.refreshManifestDerived();
    console.log(`[AppManager] Ready. Apps found: ${this.registry.getAll().length}, keymap actions: ${keymapRegistry.list().length}`);
    // Adopt every sibling container that survived the last shell lifetime
    // (see adoptOrphans). One try here, so a failing Docker never holds boot
    // (and every first request) up; the reconciler retries it. Until it
    // succeeds nothing is reaped as an orphan, and no spawn removes a running
    // container by name (ContainerRunner `survivorsUnknown`, M6).
    if (!(await this.adoptOrphans())) {
      this.adoptionPending = true;
      console.error('[AppManager] orphan adoption failed at boot; the reconciler retries it');
    }
    if (!this.adoptionPending) await this.reconcileSurvivors();
    // Before any start, so an autoStart app or a service comes back fresh, with a token.
    await this.stopTokenlessSurvivors();
    // Sidecars likewise outlive this process: a docker daemon restart removes
    // the `--rm` app containers but revives their `unless-stopped` sidecars,
    // which nothing would ever reap. Same ordering constraint as mounts. At
    // boot nothing can be mid-spawn, so no grace period (graceTicks = 1).
    await this.syncSidecars(1).catch((err) => {
      console.warn(`[AppManager] sidecar reconcile failed: ${(err as Error).message}`);
    });
    await this.migrateAppHosts();
    // S1: app grants pinned to their installation, before the Context migration grants more.
    await this.migrateGrantInstallations();
    // D75: before any pool fill or service start, so every start resolves on the recorded runtimes.
    await this.migrateRuntimes();
    // Stream C (Q7): before any start, so the first spawn already gets only granted keys.
    await this.migrateContext();
    // 5b RS (D73, D77): after the D75 migration and the Context migration, so a respawn resolves like any start.
    this.respawnFromRecord(respawn);
    this.startReconciler();
    // Background, missing images only — never delays boot.
    for (const m of this.registry.getAll()) {
      if (m.services?.some((x) => x.prePull)) void this.osSidecars.prePull(m);
    }
    // Kick off warm-pool fills for opted-in apps (non-blocking — init returns
    // immediately, pool members spawn in the background). The reconciler tops
    // up later if any of these fail or die.
    for (const m of this.registry.getAll()) {
      if (!this.isEnabled(m.id)) continue;
      if (m.warmPool > 0 && m.instanceMode === 'multi') {
        for (let i = 0; i < m.warmPool; i++) this.scheduleRefill(m.id);
      }
    }
    // D108: the setup engine resumes runs a restart interrupted and watches for revoked authorizations.
    this.setup?.start();
    // Auto-start every Service component. Independent of the warm-pool path —
    // services aren't pre-staged copies of a user-facing app, they ARE the
    // running backend. The reconciler crash-recovers them on the same loop it
    // already uses for orphan reaping, so we don't need a dedicated supervisor.
    for (const m of this.registry.getAll()) {
      if (m.componentType !== 'service') continue;
      if (!this.isEnabled(m.id)) { console.log(`[AppManager] skipping disabled service ${m.id}`); continue; }
      if (this.skipBlocked(m, 'service')) continue;
      console.log(`[AppManager] starting service ${m.id}`);
      this.startService(m.id).catch((err) => {
        console.error(`[AppManager] service ${m.id} failed to start: ${(err as Error).message}`);
      });
    }
    // Auto-start non-service apps that declared autoStart=true (e.g. Settings,
    // whose content providers /api/data/{theme,workspaces,layouts} are read
    // by the shell SSR and every iframe-side OsClient). Without this they 404
    // on every cold load until the user happens to open the app manually.
    for (const m of this.registry.getAll()) {
      if (m.componentType === 'service') continue; // already handled above
      if (!m.autoStart) continue;
      if (!this.isEnabled(m.id)) { console.log(`[AppManager] skipping disabled autoStart ${m.id}`); continue; }
      if (this.skipBlocked(m, 'autoStart')) continue;
      console.log(`[AppManager] auto-starting ${m.id}`);
      this.start(m.id).catch((err) => {
        console.error(`[AppManager] autoStart ${m.id} failed: ${(err as Error).message}`);
      });
    }

    // The local OCI registry is seeded with @aura/* by the shell after init()
    // (packages/shell/src/lib/sdkBootstrap.ts — every boot, skips by digest,
    // and the first-boot setup card shows its progress).
  }

  /**
   * Adopt every sibling container that survived the last shell lifetime.
   * Without this, `docker compose restart aura-os` strands every running
   * container-mode app as an orphan — they're still up on aura-net (they're
   * siblings, not children, so SIGCHLD doesn't reap them), but AppManager
   * has no record. That means `getInstancesByApp` returns empty, so cap
   * grant/revoke can't hot-refresh them, lifecycle events don't fire, and
   * warm-pool refills race with the surviving members. We hydrate from
   * `docker ps` + `docker inspect` (env carries APP_ID/APP_INSTANCE_ID/
   * APP_PORT — set in buildDockerArgs) and resurrect each instance in
   * `state: 'resumed'` ready for normal lifecycle calls.
   * False when the scan failed (the survivors are unknown); never throws.
   */
  private async adoptOrphans(): Promise<boolean> {
    // D77: every runtime whose instances outlive the kernel has the `adoption` group; none is hard-wired.
    let complete = true;
    for (const module of this.modulesWith('adoption')) {
      if (!(await this.adoptFrom(module))) complete = false;
    }
    return complete;
  }

  /** Adopt one runtime's survivors. False when its scan failed (the survivors are unknown); never throws. */
  private async adoptFrom(module: RuntimeModule & Required<Pick<RuntimeModule, 'adoption'>>): Promise<boolean> {
    const runtime = module.descriptor.id;
    try {
      const survivors = await module.adoption.list();
      if (!survivors) return false;
      // Idle warm-pool members stay pool members: adopted as ordinary
      // instances, every restart left one more window-less container behind
      // while the pool spawned a fresh one.
      const pooled = this.loadPoolIds();
      this.loadPoolHomes();
      for (const o of survivors) {
        // Known already, or still the runner's (a late pass: mid-stop).
        if (this.instances.has(o.instanceId) || module.runner.isRunning(o.instanceId)) continue;
        const inst: AppInstance = {
          instanceId:        o.instanceId,
          appId:             o.appId,
          state:             'resumed',
          port:              o.port,
          pid:               null,
          startedAt:         new Date(),
          lastTransitionAt:  new Date(),
          restartCount:      0,
          inPool:            pooled.has(o.instanceId),
          sandbox:           runtime,
          owner:             adoptedInstanceOwner(o.owner, pooled.has(o.instanceId)),
          // D77: the identity it was started with, as the runtime says (never re-chowned).
          ...adoptedIdentity(o.user),
          // A preview survives as one: never a provider or interface, reaped when idle.
          ...(o.preview ? { preview: { workspace: o.preview, startedAt: new Date().toISOString() } } : {}),
        };
        this.instances.set(o.instanceId, inst);
        // Its port stays its own: the allocator starts empty with this shell.
        if (o.port) {
          const sharer = [...this.instances.values()].find((i) => i.instanceId !== o.instanceId && i.port === o.port);
          if (sharer) console.warn(`[AppManager] adopted ${o.instanceId} on port ${o.port}, which ${sharer.instanceId} holds too (a restart of either gives it its own port)`);
          this.ports.reserve(o.port);
        }
        // The FSM must agree with the record: left at its default
        // ('installed'), every lifecycle call on an adopted instance failed —
        // `stop` answered "Invalid lifecycle transition: installed → pausing".
        this.fsm.set(o.instanceId, 'resumed');
        // D89 (owner answer 5): the workload token is mandatory, so a survivor from before tokens
        // is never adopted as a running instance: it is stopped through its lifecycle below and
        // started fresh (with a token) by whatever starts it next.
        if (o.tokenNonce) this.tokens.register(o.instanceId, o.tokenNonce);
        // Bump nextInstanceNum so future spawns don't collide with this
        // adopted name. Instance IDs are "<appId>-<n>" or "<appId>" (single).
        const m = o.instanceId.match(/-(\d+)$/);
        if (m) {
          const n = parseInt(m[1]!, 10);
          const cur = this.nextInstanceNum.get(o.appId) ?? 0;
          if (n > cur) this.nextInstanceNum.set(o.appId, n);
        }
        const manifest = this.registry.getById(o.appId);
        if (manifest) {
          inst.pid = module.adoption.adopt(o.instanceId).pid;
          // Wire the crash handler so a dying adopted instance is detected
          // (`adopt` starts the runtime's exit watch that fires this).
          // Without it the instance would stick in `resumed` forever and be
          // unrecoverable via `start`/`restart`.
          module.runner.onExit(o.instanceId, (code) => this.handleUnexpectedExit(o.instanceId, o.appId, code));
          if (!inst.preview && o.tokenNonce) {
            this.providers.registerInstance(inst, manifest);
            this.interfaces.registerInstance(inst, manifest);
          }
        } else {
          // Manifest gone (app uninstalled mid-restart). Skip adoption — without
          // a manifest the runner can't build correct lifecycle URLs and the
          // reconciler will tear the container down on the next pass anyway.
          console.warn(`[AppManager] skipping orphan adoption for ${o.instanceId}: manifest for ${o.appId} not found`);
        }
        if (manifest && !o.tokenNonce) {
          console.warn(`[AppManager] ${o.instanceId} predates workload tokens (D89): stopping it through its lifecycle; it starts fresh`);
          this.tokenlessSurvivors.add(o.instanceId);
          continue;
        }
        console.log(`[AppManager] adopted orphan ${runtime} instance ${o.instanceId} (appId=${o.appId}, port=${o.port})`);
        // The lifecycle checks a fresh start makes, again (F0a): the status
        // `aura get inst -o wide` shows. In the background: never holds boot.
        if (manifest) void this.measureAdopted(o.instanceId);
      }
    } catch (err) {
      console.warn(`[AppManager] orphan adoption (${runtime}) failed: ${(err as Error).message}`);
      return false;
    }
    return true;
  }

  /**
   * D89 (owner answer 5): survivors without a workload token, stopped through
   * their lifecycle (never kept as adopted instances); the next start of the
   * app (a window, autoStart, a service, the pool) spawns them fresh with a
   * token. Reported once each, in the boot log. Never throws.
   */
  private readonly tokenlessSurvivors = new Set<string>();
  private async stopTokenlessSurvivors(): Promise<void> {
    for (const instanceId of [...this.tokenlessSurvivors]) {
      this.tokenlessSurvivors.delete(instanceId);
      try { await this.stop(instanceId); }
      catch (err) {
        console.warn(`[AppManager] stopping tokenless survivor ${instanceId} failed (${(err as Error).message}); killing it`);
        try { this.forceKill(instanceId); } catch { /* the reconciler reaps it */ }
      }
    }
  }

  /** After adoption: drop the mounts, port forwards and OS sidecars of instances that did not survive. */
  /**
   * The boot scan failed (`adoptionPending`): scan again and adopt. The
   * reconciler calls it each pass, and a spawn first (spawnInstance): a spawn
   * while the survivors are unknown would take a survivor's port or name.
   */
  private retryAdoption(): Promise<void> {
    this.adoptionRetry ??= (async () => {
      try {
        if (!this.adoptionPending || !(await this.adoptOrphans())) return;
        this.adoptionPending = false;
        console.log('[AppManager] reconcile: surviving containers adopted');
        await this.reconcileSurvivors();
        await this.stopTokenlessSurvivors();
        if (this.appHostsReady) {
          await this.settleAdoptedSlots().catch((err) => console.warn(`[AppManager] app host slots after adoption: ${(err as Error).message}`));
        }
      } finally { this.adoptionRetry = null; }
    })();
    return this.adoptionRetry;
  }

  private async reconcileSurvivors(): Promise<void> {
    // Cross-app mounts live in the HOST kernel, so they outlive this process
    // entirely. Run AFTER orphan adoption so the live-instance set is complete
    // — otherwise every mount belonging to a surviving container would look
    // orphaned and get reaped out from under it.
    // OS sidecars first: their tokens and fan-out view come back from docker
    // labels, and mount reconcile needs their consumer keys to tell a live
    // sidecar's binds from a dead one's.
    await this.osSidecars.reconcile(new Set(this.instances.keys())).catch((err: unknown) => {
      console.warn(`[AppManager] OS sidecar reconcile failed: ${(err as Error).message}`);
    });
    // Copies of the build whose instance did not survive (appBuild.ts prepareServe).
    try {
      const swept = sweepBuildSnapshots(this.dataDir, new Set(this.instances.keys()));
      if (swept.length) console.log(`[AppManager] dropped ${swept.length} build cop${swept.length === 1 ? 'y' : 'ies'} of instances that did not survive`);
    } catch (err) {
      console.warn(`[AppManager] build copy sweep failed: ${(err as Error).message}`);
    }
    try {
      this.mounts.reconcile(new Set([...this.instances.keys(), ...this.osSidecars.liveConsumerKeys()]));
      this.portExpose.reconcile(new Set(this.instances.keys()));
    } catch (err) {
      console.warn(`[AppManager] mount reconcile failed: ${(err as Error).message}`);
    }
  }

  /**
   * Stop background work. Used by the soft-restart endpoint before deleting
   * the globalThis singleton, so the next `getAppManager()` call constructs a
   * fresh instance against the latest @aura/core code.
   */
  dispose(): void {
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
  }

  /**
   * Start a new instance of an app.
   * For instanceMode='single': returns existing instanceId if one is already running.
   * For instanceMode='multi': always creates a new instance (subject to maxInstances cap).
   * For apps with warmPool > 0 and instanceMode='multi': claims a pre-spawned
   * idle instance from the warm pool if available; otherwise spawns fresh.
   * @returns instanceId of the (new or existing) running instance.
   *
   * `opts.userId` is the verified user the launch is for (D46): a new
   * instance and a claimed warm-pool member are owned by them. Without one
   * (the OS itself: autostart, restore), the local owner.
   */
  async start(appId: string, opts: LaunchUser = {}): Promise<string> {
    // An app in maintenance (an update, D108 A3) starts once it is over: never next to its new code.
    const busy = this.maintenanceBusy.get(appId);
    if (busy) await busy.catch(() => undefined);
    const pending = this.pendingUpdates.get(appId);
    if (pending && !this.liveUserInstances(appId).length) return this.startPendingUpdate(appId, pending, opts.userId);
    return this.startDirect(appId, opts);
  }

  /** A start with no maintenance wait (the update's own restarts). */
  private async startDirect(appId: string, opts: LaunchUser = {}): Promise<string> {
    const instanceId = await this.launch(appId, opts.userId);
    await this.claimHostSlot(appId, instanceId);
    return instanceId;
  }

  // ─── Maintenance starts and updates (Phase 6 stream M, D108 A3; contract maintenance.ts) ──────

  /** Apps in a maintenance start or an update: their pool does not refill, a start waits. */
  private readonly maintenanceBusy = new Map<string, Promise<unknown>>();
  /** Updates switched on disk while the app kept running (or did not run): `onUpdate` at its next start. */
  private readonly pendingUpdates = new Map<string, { fromVersion: string; toVersion: string }>();

  /** The app's live, user-owned instances (no pool member, no preview). */
  private liveUserInstances(appId: string): AppInstance[] {
    return this.getInstancesByApp(appId).filter((i) => !i.inPool && !i.preview && i.state !== 'destroyed' && i.state !== 'error');
  }

  /**
   * The `MaintenanceStarter` port: the app's new code up and healthy, with no
   * traffic routed (no proxy, App Host, intents or activity claim) and no
   * start hooks, through the one start gate (spawnContext). Reason `setup` is
   * refused until the setup engine enables it (Phase 7c P3). A refusal is the
   * D105 body.
   */
  async startMaintenance(appId: string, opts: MaintenanceStartOptions): Promise<MaintenanceStartResult> {
    const refuse = (error: AuraErrorBody): MaintenanceRefusal => ({ ok: false, error });
    // `update` (stream M) and `setup` (the D108 engine's onSetup/onValidate; its gate admits this start while initializing).
    if (opts.reason !== 'update' && opts.reason !== 'setup') {
      return refuse({ error: 'maintenance-unavailable', category: 'unsupported-operation',
        message: `a '${String(opts.reason)}' maintenance start is reserved and not built (only 'update' and 'setup' run)` });
    }
    const manifest = this.registry.getById(appId);
    if (!manifest) return refuse({ error: 'not-found', category: 'not-found', message: `App not found: ${appId}` });
    if (this.liveUserInstances(appId).length) {
      return refuse({ error: 'app-running', category: 'conflict', target: appId,
        message: `${appId} runs: a maintenance start needs it stopped first (an update drains it)` });
    }
    let instanceId: string;
    try {
      instanceId = await this.spawnInstance(appId, { inPool: false, ...(opts.userId ? { userId: opts.userId } : {}), maintenance: opts.reason });
    } catch (err) {
      const blocked = operationalBlockOf(err);
      if (blocked) return refuse(blocked);
      const r = runtimeRefusal(err);
      if (r) return refuse(runtimeErrorBody(r));
      return refuse({ error: 'maintenance-start-failed', category: 'provisioning-failed', target: appId,
        message: `${appId}: the new code did not start: ${(err as Error).message}`, hint: `see aura logs app ${appId}` });
    }
    const timeoutMs = opts.hookTimeoutMs ?? UPDATE_HOOK_TIMEOUT_MS;
    const reason = opts.reason;
    let finished = false;
    const session: MaintenanceSession = {
      instanceId, appId, reason, startedAt: Date.now(),
      callHook: (hook, body) => this.runnerOf(instanceId).callMaintenanceHook(instanceId, hook, body ?? {}, { timeoutMs, reason }),
      finish: async (outcome) => {
        if (finished) return;
        finished = true;
        if (outcome === 'stop') { await this.stop(instanceId, { reason: reason === 'update' ? 'update' : 'user' }); return; }
        await this.serveInstance(instanceId, appId, manifest, { inPool: false, preview: false });
        const inst = this.instances.get(instanceId);
        if (inst) { delete inst.maintenance; this.instances.set(instanceId, inst); }
        await this.claimHostSlot(appId, instanceId);
      },
    };
    return { ok: true, session };
  }

  /**
   * The `InstanceUpdater` port: drain → switchCode → maintenance start
   * `update` → `onUpdate` (120 s; skipped when the versions are equal) →
   * serve; rolled back on a failure (instanceUpdate.ts). An app with live
   * sessions (`keepRunningOnBuild`, a user's session host, D35) is not
   * drained: its next start runs `onUpdate` (the owner restarts it).
   */
  async updateInstance(appId: string, opts: UpdateInstanceOptions): Promise<UpdateInstanceOutcome> {
    const prior = this.maintenanceBusy.get(appId);
    if (prior) await prior.catch(() => undefined);
    const run = runInstanceUpdate({
      running: (id) => this.liveUserInstances(id).map((i) => ({ instanceId: i.instanceId, ...(i.owner ? { owner: i.owner } : {}) })),
      keepsRunning: (id) => this.registry.getById(id)?.keepRunningOnBuild === true || isUserEnvironment({ appId: id }),
      drain: (id) => this.stopAll(id, { reason: 'update' }),
      startMaintenance: (id, o) => this.startMaintenance(id, o),
      // D108 P8: the new manifest re-resolves the app's setup before any new code runs; a setup that now needs
      // repair (or is blocked, or was never ready) holds the update: the new code stays, nothing is served.
      afterSwitch: async (id) => {
        if (!this.setup) return null;
        const change = await this.setup.onManifestChanged(id);
        if (change.status === 'unchanged' || change.status === 'migrated') return null;
        return { ok: false, rolledBack: false, error: change.error ?? { error: 'setup-required', category: 'needs-setup', message: `${id}: its setup has to be completed for the new version`, hint: `aura app setup ${id} --resume` } };
      },
      start: (id, userId) => this.startDirect(id, userId ? { userId } : {}),
      markPending: (id, fromVersion, toVersion) => { this.pendingUpdates.set(id, { fromVersion, toVersion }); },
      log: (line) => console.log(`[AppManager] update: ${line}`),
    }, appId, opts);
    this.maintenanceBusy.set(appId, run);
    try {
      const out = await run;
      if (out.ok && out.hookCalled) this.pendingUpdates.delete(appId);
      return out;
    } finally {
      if (this.maintenanceBusy.get(appId) === run) this.maintenanceBusy.delete(appId);
    }
  }

  /** A start after an update that did not drain the app: maintenance `update`, `onUpdate`, serve. Fails closed. */
  private async startPendingUpdate(appId: string, pending: { fromVersion: string; toVersion: string }, userId?: string): Promise<string> {
    const run = (async () => {
      const started = await this.startMaintenance(appId, { reason: 'update', ...pending, ...(userId ? { userId } : {}) });
      if (!started.ok) throw Object.assign(new Error(started.error.message), { code: started.error.error, body: started.error });
      try {
        await started.session.callHook('onUpdate', pending);
      } catch (err) {
        await started.session.finish('stop').catch(() => undefined);
        throw Object.assign(new Error(`${appId}: onUpdate (${pending.fromVersion} → ${pending.toVersion}) failed: ${(err as Error).message}; not started`),
          { code: 'update-hook-failed' });
      }
      this.pendingUpdates.delete(appId);
      await started.session.finish('serve');
      return started.session.instanceId;
    })();
    this.maintenanceBusy.set(appId, run);
    try { return await run; } finally { if (this.maintenanceBusy.get(appId) === run) this.maintenanceBusy.delete(appId); }
  }

  /**
   * Start a preview (Track P): the prepared tree `appDir` (a patch workspace,
   * `workspace` relative to the root dataDir) as a separate instance of
   * `appId` for `owner`, with its own App Host slot, on a copy of that user's
   * data of the app. The running app and its data are untouched; nothing is
   * installed. A preview of the same app and user is replaced.
   */
  async startPreview(appId: string, opts: { appDir: string; workspace: string; owner: string }): Promise<string> {
    const manifest = this.registry.getById(appId);
    if (!manifest) throw new Error(`App not found: ${appId}`);
    for (const old of this.previewsOf(appId, opts.owner)) await this.stopPreview(old.instanceId);
    const instanceId = await this.spawnInstance(appId, { inPool: false, preview: { ...opts, dataFrom: this.previewDataSource(appId, opts.owner) } });
    await this.claimHostSlot(appId, instanceId);
    return instanceId;
  }

  /** Running previews of an app (of one user). */
  previewsOf(appId: string, owner?: string): AppInstance[] {
    return this.getInstancesByApp(appId).filter((i) => i.preview && (owner === undefined || i.owner === owner));
  }

  /** Stop a preview and remove its copy of the data. */
  async stopPreview(instanceId: string): Promise<void> {
    const inst = this.instances.get(instanceId);
    if (!inst?.preview) throw new Error(`${instanceId} is not a preview`);
    const manifest = this.registry.getById(inst.appId);
    this.previewIdleSince.delete(instanceId);
    try { await this.stop(instanceId); } catch { this.forceKill(instanceId); }
    if (this.instances.has(instanceId)) this.forceKill(instanceId);
    if (manifest) {
      const dataDir = join(this.scopeRegistry.getById(manifest.scopeId).dataDir, 'apps', inst.appId, instanceId);
      rmSync(dataDir, { recursive: true, force: true });
    }
  }

  /** Previews without a window since `idleMs` are stopped. Run by the reconciler. */
  async reapIdlePreviews(now = Date.now(), idleMs = PREVIEW_IDLE_MS): Promise<string[]> {
    const reaped: string[] = [];
    for (const inst of [...this.instances.values()]) {
      if (!inst.preview) continue;
      if (this.getActivitiesByInstance(inst.instanceId).length > 0) { this.previewIdleSince.delete(inst.instanceId); continue; }
      const since = this.previewIdleSince.get(inst.instanceId);
      if (since === undefined) { this.previewIdleSince.set(inst.instanceId, now); continue; }
      if (now - since < idleMs) continue;
      await this.stopPreview(inst.instanceId).catch((err: unknown) => console.warn(`[AppManager] could not reap preview ${inst.instanceId}: ${(err as Error).message}`));
      reaped.push(inst.instanceId);
    }
    return reaped;
  }

  /** The data a preview starts from: this user's instance of the app (not a preview or pool member), else the singleton's. */
  private previewDataSource(appId: string, owner: string): string | null {
    const manifest = this.registry.getById(appId);
    if (!manifest) return null;
    const appData = join(this.scopeRegistry.getById(manifest.scopeId).dataDir, 'apps', appId);
    const mine = this.getInstancesByApp(appId).find((i) => !i.preview && !i.inPool && i.owner === owner);
    for (const id of [mine?.instanceId, appId]) {
      if (id && existsSync(join(appData, id))) return join(appData, id);
    }
    return null;
  }

  private async launch(appId: string, userId?: string): Promise<string> {
    const manifest = this.registry.getById(appId);
    if (!manifest) throw new Error(`App not found: ${appId}`);
    // Disabled apps refuse launches. Same error class as a missing manifest
    // so callers (HTTP layer, intent dispatcher) translate it uniformly.
    if (!this.isEnabled(appId)) throw appDisabledError(appId);

    if (manifest.instanceMode === 'single') {
      // Filter out inPool members from existing-instance reuse — pool members
      // are "owned by the AppManager" until claimed; the user can't pick one
      // up via single-instance reuse without going through claimFromPool.
      // (Single-instance apps shouldn't have warmPool > 0 in practice, but
      // defending the invariant keeps the code obviously correct.)
      // I.2 (D82): the one instance is its owner's. Another user's start never
      // gets it (an instance shared between users is beta M2, D86).
      const user = userId ?? DEFAULT_OWNER_ID;
      const singles = this.getInstancesByApp(appId).filter((i) => !i.inPool && !i.preview && i.state !== 'destroyed' && i.state !== 'error');
      const foreign = singles.find((i) => (i.owner ?? DEFAULT_OWNER_ID) !== user);
      if (foreign) throw new Error(`App ${appId} runs one instance, and it is another user's. Instances shared between users come later (D86 M2).`);
      const existing = singles.find((i) => i.state === 'resumed' || i.state === 'resuming' || i.state === 'started');
      if (existing) return existing.instanceId;

      // If a single-instance app is paused/stopped, resume it
      const paused = singles.find((i) => i.state === 'paused' || i.state === 'stopped');
      if (paused) {
        await this.resume(paused.instanceId);
        return paused.instanceId;
      }
    } else {
      // maxInstances cap counts only USER-OWNED instances. Pool members would
      // otherwise consume the cap and starve user launches.
      const running = this.getInstancesByApp(appId).filter(
        (i) => !i.inPool && !i.preview && i.state !== 'destroyed' && i.state !== 'error',
      );
      if (manifest.maxInstances > 0 && running.length >= manifest.maxInstances) {
        throw new Error(`App ${appId} reached maxInstances=${manifest.maxInstances}`);
      }
    }

    // Warm-pool fast path: claim an already-resumed instance instead of paying
    // the ~3s spawn cost. Only meaningful for multi-instance apps — for single
    // mode, a pool member would BE the singleton, and refills would race the
    // user's claim. Guarded explicitly.
    // D107-a: never a pool member for an app that runs with its user's Private Home.
    if (manifest.warmPool > 0 && manifest.instanceMode === 'multi' && this.setup?.effectiveHome?.(appId) !== 'private') {
      const claimed = this.claimFromPool(appId, userId, await this.poolClaimIdentity(appId, userId));
      if (claimed) {
        this.scheduleRefill(appId);
        await this.notifyAssigned(claimed);
        return claimed.instanceId;
      }
    }

    const instanceId = await this.spawnInstance(appId, { inPool: false, userId });
    if (manifest.warmPool > 0 && manifest.instanceMode === 'multi') {
      // This app spawns again: refills need not wait out an earlier failure.
      this.refillBackoff.delete(appId);
      // User stole a slot the pool could have filled; top up.
      this.scheduleRefill(appId);
    }
    return instanceId;
  }

  // -------- Intent dispatch (Android startActivity(intent) equivalent) --------

  /**
   * Resolve and start an intent. An explicit intent (`intent.appId` set)
   * goes straight to that app — no filter match needed, `noHandler` only when
   * the app isn't installed. An implicit intent is resolved against the
   * `intentFilters`: exactly one top-scored handler is auto-started; several
   * top-tied ones return `disambiguation` so the shell can present a chooser
   * (re-send with `appId` set to the pick); none returns `noHandler`.
   *
   * Which instance receives it (`pickIntentInstance`):
   *   • `intent.instanceId` — exactly that running instance of the app;
   *   • `flags: ['NEW_INSTANCE']` — a fresh one (`instanceMode: 'multi'` only);
   *   • otherwise what the launcher does on an icon click: a running instance
   *     is reused when the app reuses instances (single-instance apps, and
   *     multi/multi apps with `defaultLaunch: 'new-activity'`), else `start()`.
   * A bad combination or an unknown instance throws `IntentError`.
   *
   * Every handler receives the intent; how depends on its shape:
   *   • `activityMode: 'multi'` — a new activity is opened; `extras` arrive as
   *     `onActivityCreate`'s `data` (unchanged contract) and the full intent
   *     rides along as the additive `intent` field.
   *   • everything else (`activityMode: 'none'` apps, `componentType:
   *     'service'`) — the instance is started (services via `startService`)
   *     or reused when already running, then `onIntent { intent, newInstance }`
   *     is posted to it. Android's `onNewIntent` / `onStartCommand`: a
   *     running single instance receives every later intent the same way.
   *
   * The handler's reply may also carry
   *   • `rejected: { code, message, hint?, status? }` — it declines the intent
   *     (bad extras, a thing they name doesn't exist): no activity is opened,
   *     an instance started only for this intent is stopped again, and the
   *     result is `{ kind: 'rejected' }`;
   *   • `noActivity: true` (onActivityCreate only) — it handled the intent
   *     without a window (Android's `Theme.NoDisplay` trampoline): the
   *     activity is not registered and the result has no `activityId`;
   *   • `result: {…}` — returned to the caller as `result` (e.g. the id of
   *     what the handler created, so a later intent can address it).
   *
   * `intentDelivered` reports whether the app answered that lifecycle call
   * (false = hook not implemented or it failed; the app is still started).
   */
  async startIntent(intent: Intent, opts: LaunchUser = {}): Promise<
    | { kind: 'started'; appId: string; instanceId: string; activityId?: string; intentDelivered: boolean; result?: Record<string, unknown> }
    | { kind: 'rejected'; appId: string; instanceId: string; code: string; message: string; hint?: string; status: number }
    | { kind: 'disambiguation'; candidates: IntentMatch[] }
    | { kind: 'noHandler' }
    | { kind: 'setup-required'; appId: string; state: OperationalBlock['details']['state']; error: OperationalBlock }
  > {
    let chosen: { appId: string };
    if (intent.appId !== undefined) {
      chosen = { appId: intent.appId };
    } else {
      const ranked = this.intents.resolve(intent);
      if (ranked.length === 0) return { kind: 'noHandler' };

      // Multiple equally-scored top candidates → ask the user.
      const topScore = ranked[0]!.score;
      const top = ranked.filter((m) => m.score === topScore);
      if (top.length > 1) {
        return { kind: 'disambiguation', candidates: top };
      }
      chosen = top[0]!;
    }
    const manifest = this.registry.getById(chosen.appId);
    if (!manifest) return { kind: 'noHandler' };
    // D108 A2: an app that may not start is an answer (show its setup or why), not a failed spawn.
    // Only an app that declares setup/profiles reads anything more (the engine's gate).
    const blocked = operationalBlock(manifest) ?? (declaredSetupKeys(manifest).length ? await this.setupRefusal(chosen.appId, manifest) : null);
    if (blocked) return { kind: 'setup-required', appId: chosen.appId, state: blocked.details.state, error: blocked };

    // Snapshot the app's instances first so the handler can tell a cold
    // start (Android onCreate + intent) from a re-delivery (onNewIntent).
    const before = new Set(this.getInstancesByApp(chosen.appId).map((i) => i.instanceId));
    // …and the user-owned ones: a warm-pool member claimed for this intent is
    // as new to the user as a fresh spawn, so a rejection hands it back too.
    const beforeOwned = new Set(this.getInstancesByApp(chosen.appId).filter((i) => !i.inPool).map((i) => i.instanceId));
    const instanceId = await this.pickIntentInstance(manifest, intent, opts.userId);
    const userId = hookUser(this.instances, instanceId, opts.userId);

    const rejected = async (r: IntentRejection) => {
      // An instance that exists only because of this intent must not outlive
      // its refusal — it would sit there with no window and no purpose.
      if (!beforeOwned.has(instanceId) && this.getActivitiesByInstance(instanceId).length === 0) {
        await this.stop(instanceId).catch((err: unknown) => {
          console.warn(`[AppManager] intent rejected; stopping ${instanceId} failed: ${(err as Error).message}`);
        });
      }
      return { kind: 'rejected' as const, appId: chosen.appId, instanceId, ...r };
    };

    if (manifest.activityMode === 'multi') {
      const opened = await this.openActivityAndReport(instanceId, intent.extras, { intent, userId });
      if (opened.rejected) return rejected(opened.rejected);
      return {
        kind: 'started', appId: chosen.appId, instanceId,
        ...(opened.activity ? { activityId: opened.activity.activityId } : {}),
        intentDelivered: opened.hookAnswered,
        ...(opened.result ? { result: opened.result } : {}),
      };
    }
    const reply = await this.runnerOf(instanceId).callOptionalLifecycle(instanceId, 'onIntent', {
      intent: intentPayload(intent),
      newInstance: !before.has(instanceId),
      ...(userId ? { userId } : {}),
    });
    const rejection = parseIntentRejection(reply);
    if (rejection) return rejected(rejection);
    const result = replyResult(reply);
    return {
      kind: 'started', appId: chosen.appId, instanceId,
      intentDelivered: reply !== null && reply !== undefined,
      ...(result ? { result } : {}),
    };
  }

  /**
   * The instance an intent lands on — see `startIntent`. Validates the
   * intent-level launch fields first so a bad intent never starts anything.
   */
  private async pickIntentInstance(manifest: AppManifest, intent: Intent, userId?: string): Promise<string> {
    const appId = manifest.id;
    const flags = intent.flags ?? [];
    const unknown = flags.filter((f) => !(INTENT_FLAGS as readonly string[]).includes(f));
    if (unknown.length > 0) {
      throw new IntentError(400, 'unknown-flag', `Unknown intent flag(s): ${unknown.join(', ')}`,
        `Known flags: ${INTENT_FLAGS.join(', ')}.`);
    }
    const newInstance = flags.includes('NEW_INSTANCE');
    if (newInstance && intent.instanceId !== undefined) {
      throw new IntentError(400, 'conflicting-target',
        'An intent cannot both target instanceId and ask for NEW_INSTANCE.',
        'Drop one: instanceId reuses that instance, NEW_INSTANCE starts a fresh one.');
    }

    if (intent.instanceId !== undefined) {
      const inst = this.instances.get(intent.instanceId);
      if (!inst || inst.appId !== appId) {
        throw new IntentError(404, 'no-such-instance',
          `No instance "${intent.instanceId}" of ${appId}.`,
          `List running instances with GET /api/apps/${appId}, or omit instanceId to let the OS pick.`);
      }
      if (inst.state === 'destroyed' || inst.state === 'error' || inst.state === 'destroying') {
        throw new IntentError(409, 'instance-not-running',
          `Instance "${intent.instanceId}" is ${inst.state}.`,
          'Omit instanceId to let the OS pick, or send NEW_INSTANCE.');
      }
      if (!this.isEnabled(appId)) throw appDisabledError(appId);
      if (inst.state === 'paused' || inst.state === 'stopped') await this.resume(inst.instanceId);
      return inst.instanceId;
    }

    if (manifest.componentType === 'service') {
      if (newInstance) {
        throw new IntentError(409, 'single-instance',
          `${appId} is a service; services run one instance, so NEW_INSTANCE cannot be honoured.`);
      }
      return this.startService(appId, { userId });
    }
    if (newInstance) {
      if (manifest.instanceMode !== 'multi') {
        throw new IntentError(409, 'single-instance',
          `${appId} is single-instance (instanceMode='${manifest.instanceMode}'); NEW_INSTANCE cannot be honoured.`);
      }
      return this.start(appId, { userId });   // multi: always a fresh instance (warm-pool claim or spawn)
    }
    // Default: what the launcher does on an icon click (shell auraLaunchApp).
    // A multi/multi app that launches into new activities reuses the first
    // user-owned instance; warm-pool members are skipped (start() claims them
    // properly). Single-instance reuse is start()'s own rule.
    if (manifest.activityMode === 'multi' && manifest.instanceMode === 'multi' && manifest.defaultLaunch === 'new-activity') {
      const reuse = this.getInstancesByApp(appId).find(
        (i) => !i.inPool && i.state !== 'destroyed' && i.state !== 'error' && i.state !== 'destroying',
      );
      if (reuse) {
        if (!this.isEnabled(appId)) throw appDisabledError(appId);
        if (reuse.state === 'paused' || reuse.state === 'stopped') await this.resume(reuse.instanceId);
        return reuse.instanceId;
      }
    }
    return this.start(appId, { userId });
  }

  // -------- Service component (Android Service equivalent) --------

  /**
   * Start a `componentType: 'service'` app's headless backend. Idempotent:
   * if a service instance is already running we return its id. Services
   * always use instanceMode='single' in practice — the registry rejects
   * activity-style multi-instance for services via the Zod refinement —
   * so the singleton check is sufficient.
   *
   * Crash recovery is handled by the existing reconciler tick (marks the
   * stale instance 'error', then init/auto-restart logic kicks in via the
   * usual orphan-reap + state transition path).
   */
  async startService(appId: string, opts: LaunchUser = {}): Promise<string> {
    const manifest = this.registry.getById(appId);
    if (!manifest) throw new Error(`App not found: ${appId}`);
    if (manifest.componentType !== 'service') {
      throw new Error(`startService called for non-service app ${appId} (componentType='${manifest.componentType}')`);
    }
    if (!this.isEnabled(appId)) throw appDisabledError(appId);
    const existing = this.getInstancesByApp(appId).find(
      (i) => i.state !== 'destroyed' && i.state !== 'error',
    );
    if (existing) return existing.instanceId;
    return this.spawnInstance(appId, { inPool: false, userId: opts.userId });
  }

  /**
   * Stop a service instance. Thin wrapper over `stop()` that asserts the
   * underlying app is actually a service — accidentally calling this on an
   * activity-style app would skip its window-cleanup path and confuse the UI.
   */
  async stopService(instanceId: string): Promise<void> {
    const inst = this.instances.get(instanceId);
    if (!inst) return;
    const manifest = this.registry.getById(inst.appId);
    if (manifest && manifest.componentType !== 'service') {
      throw new Error(`stopService called for non-service instance ${instanceId} (app=${inst.appId})`);
    }
    await this.stop(instanceId);
  }

  /**
   * Spawn a fresh app instance and run the full lifecycle chain
   * (creating → created → starting → started → resuming → resumed).
   * Used both by user-initiated `start()` and by pool refills. The only
   * behavioural difference is whether content-provider routes get registered
   * (pool members don't claim them — see comment below).
   */
  /**
   * What the kernel decides for a spawn (the Phase 5 seam): the identity
   * (P5-3, stream A) and the home (D65, stream H), through the injected
   * `identities` and `homes`. `env` stays the runner's own until the kernel
   * builds it (ARI dup #2).
   *
   * The home: the installation's App Home for every app process, owned by
   * the identity it runs as; the System Terminal's instance is its owner's
   * session context (D69) and gets the owner's Private Home. Fail closed: no
   * recorded installation, no identity or no home means no start, never the
   * shared home.
   */
  private async spawnContext(
    appId: string, instanceId: string,
    opts: {
      manifest: AppManifest; runtime: ResolvedRuntime; owner?: string; inPool?: boolean; preview?: boolean;
      installation: { installationId: string; runAs?: AppRunAs; execution?: ExecutionApproval; runAsMigration?: AppRunAsMigration } | null;
      /** D108: the configDigest the spawn's manifest view was built from (null: the base); the gate must validate the same. */
      setupDigest?: string | null;
      /** D108 A3: a maintenance start (the setup engine's own, reason `setup`, passes its gate while initializing). */
      maintenance?: MaintenanceReason;
    },
  ): Promise<Pick<InstanceSpawnContext, 'home' | 'identity' | 'contextEnv' | 'infra'>> {
    // instanceId: a runtime handle only, for the log line below and the vault audit row; never a durable reference (D85 A7).
    if (!opts.installation) {
      throw new HomeDeniedError('installation-unresolved', `${appId}: its installation identity is unavailable, so it has no App Home; not started`);
    }
    // A run-as migration that did not finish: its storage may be half handed over (identity/runAsOwnership.ts).
    const migrating = runAsMigrationBlock(appId, opts.installation);
    if (migrating) throw new HomeDeniedError('ownership-pending', migrating);
    // The start gate (D108 A2, D48): every spawn passes here (start, intents, services, autostart, the pool,
    // respawn, previews). A blocked app never starts; its D105 body travels with the error.
    // Only an app that declares setup/profiles reaches the setup engine; every other app: the static predicate, as before.
    const blocked = operationalBlock(opts.manifest);
    if (blocked) throw new OperationalBlockError(blocked);
    const gate: SetupGateDecision = declaredSetupKeys(opts.manifest).length
      ? await this.startGate(appId, opts.manifest, { installationId: opts.installation.installationId, ...(opts.maintenance ? { maintenance: opts.maintenance } : {}) })
      : { ok: true, effective: null };
    if (!gate.ok) throw new OperationalBlockError(gate.block);
    // D108: the configuration this spawn was built with is the one the gate validates now (never a stale or base view).
    if (opts.setupDigest !== undefined && (gate.effective?.configDigest ?? null) !== opts.setupDigest) {
      throw new OperationalBlockError(setupGateBlock(appId, 'setup-required', 'ready', `${appId}'s configuration changed while it started; start it again`, `start ${appId} again`));
    }
    // The user it is for: its owner, or the user a pool member is warmed for (D78; stream T keys the pool per user).
    const user = opts.owner ?? (opts.inPool ? this.poolHomeUser(appId, opts.manifest) : undefined);
    // D107-a (D108 P9): the effective home environment, re-authorized now (a refusal throws, never `app`).
    // `private`: identity (A), the user's uid with their Private Home; only for its own user, never a pool member.
    const homeEnvironment = this.privateHome ? await this.privateHome.homeEnvironmentFor(appId, opts.inPool ? undefined : user) : 'app';
    // Owner decision 5-main item 3 (identity/execution.ts): a root request runs only with the owner's
    // approval of exactly its config; otherwise the app does not start. Never a silent escalation.
    const requested = executionConfigOf(opts.manifest);
    let policy: AppRootExecutionPolicy = 'approve';
    if (requested || opts.installation.execution) {
      try { policy = await this.rootExecutionPolicy(); }
      catch (err) {
        throw new RootExecutionError(appId, 'policy', `${appId}: the root execution policy can't be read (${(err as Error).message}); not started`);
      }
    }
    const execution = executionDecision(appId, requested, opts.installation, policy);
    if (execution.kind === 'refused') throw new RootExecutionError(appId, execution.reason, execution.message);
    // Stream A (P5-3): the installation's runAs; a System Terminal its user's uid (stream T, D69). Never a root fallback.
    let identity = await this.identities.identityFor({
      appId, installationId: opts.installation.installationId, runAs: opts.installation.runAs ?? 'root',
      ...(user ? { userId: user } : {}),
      ...(homeEnvironment === 'private' ? { homeEnvironment } : {}),
    });
    if (execution.kind === 'approved-root' && identity.range === 'root' && identity.uid === 0) {
      // Runtime root only: no capability, no-new-privileges, no socket (spawn/identityArgs.ts).
      identity = { ...identity, approvedRoot: true };
    }
    if (isNonRootIdentity(identity) && opts.runtime.capabilities.identity === 'none') {
      throw new RuntimeCapabilityError(opts.runtime.runtime, ['identity'],
        `${appId} runs as its app identity, and runtime ${opts.runtime.runtime} can't enforce one: not started (no root fallback)`);
    }
    const home = await this.homes.resolve(this.homeRequest(appId, opts.manifest, opts.installation.installationId, identity, opts.runtime.capabilities, user, !!opts.preview,
      isUserEnvironment({ appId, homeEnvironment })));
    if (homeEnvironment === 'private' && ownerHomeAwaitsOwnership(home, identity.userId)) {
      // No deploy window for an app: as the user it could read none of a root-owned home, and it never runs as root.
      throw new HomeDeniedError('ownership-pending', `${appId}: your Private Home still belongs to root, so the app can't run with it: `
        + 'run `aura admin homes ownership --dry-run`, then `--apply <digest>`. No root fallback.');
    }
    if (isUserEnvironment({ appId })) {
      // The owner's Private Home is still root's (D70: only the owner-approved
      // ownership apply hands it to uid 1000). As uid 1000 the Terminal could
      // read none of it (0600 logins). Not a mode: the start fails visibly,
      // except inside the 5-main deploy's migration window (the
      // `terminal-root-transition` switch file, root-owned, < 6 h old), where
      // the owner's Terminal still starts as root. Never a member's.
      const effective = sessionHostEffectiveIdentity(identity, home, () => terminalRootTransitionOpen(this.dataDir));
      if (!effective) {
        throw new HomeDeniedError('ownership-pending', `${appId}: the owner's Private Home still belongs to root, so the owner's `
          + 'Terminal (uid 1000) can\'t start: run `aura admin homes ownership --dry-run`, then `--apply <digest>` '
          + '(from the host: docker exec -it aura-shell aura admin homes ownership …). No root fallback (stream T).');
      }
      if (effective !== identity) {
        console.warn(`[AppManager] ${instanceId}: deploy migration window: the owner's Private Home is still root's, `
          + 'so this Terminal starts as root until the ownership apply (terminal-root-transition, stream T)');
        identity = effective;
      }
    }
    // D107 / D9: a Private Home only where network isolation is guaranteed: no sidecar on the shared
    // network, and a runtime that isolates workloads per instance (privateHomeNetwork.ts). Fail closed.
    if (home?.kind === 'private') requirePrivateHomeIsolation(appId, opts.manifest, opts.runtime.module, this.runtimes.list());
    // Stream C (Q7): the declared AND granted Context keys, the user's vault first;
    // plus the keys the owner granted this installation for this user (D120).
    // A pool member is warmed for the user it is claimed by (poolHomeUser), like its home.
    const { env: contextEnv } = await grantedContextEnv({
      appId, declared: opts.manifest.context, ...(user ? { userId: user } : {}), instanceId,
    }, this.context);
    // D94 IC-5: the non-secret infrastructure defaults (none without a config or with infra-inherit=none).
    const infra = (await this.infraView?.()) ?? null;
    return { home, identity, contextEnv, ...(infra ? { infra } : {}) };
  }

  /**
   * The Context keys a running instance's app holds now (sidecar `envInherit`,
   * stream C): the same rule as its start, never every key. `known`: every
   * Context key name the instance could be asked for (the system Context and
   * its declaration), so an inherited name that is a Context key is never
   * taken from the parent container's own env instead.
   */
  async instanceContext(instanceId: string): Promise<{ env: Record<string, string>; known: Set<string> }> {
    const inst = this.instances.get(instanceId);
    const manifest = inst ? this.effectiveManifest(inst.appId) : undefined;
    const known = new Set<string>(manifest?.context ?? []);
    try { for (const e of await new ContextStore(this.dataDir).list()) known.add(e.key); } catch { /* names only; best effort */ }
    if (!inst || !manifest) return { env: {}, known };
    const user = inst.owner ?? (inst.inPool ? this.poolHomes.get(instanceId) || undefined : undefined);
    const { env } = await grantedContextEnv({
      appId: inst.appId, declared: manifest.context, ...(user ? { userId: user } : {}), instanceId,
      keyGrants: false,  // D120: Context key grants never reach a sidecar
    }, this.context, 'sidecar-env');
    return { env, known };
  }

  /** The Home Resolver request of an app process (spawn, sidecars, the report). */
  private homeRequest(
    appId: string, manifest: AppManifest, installationId: string, identity: { uid: number; gid: number } | undefined,
    runtime: ResolvedRuntime['capabilities'], user: string | undefined, preview = false,
    userEnv = isUserEnvironment({ appId }),
  ): Parameters<HomeResolver['resolve']>[0] {
    return {
      installationId, environmentScope: manifest.environmentScope ?? 'global',
      executionContext: userEnv ? 'user-environment' : 'application',
      ...(user ? { userId: user } : {}),
      // D69: a user environment's session user is its owner; the role does not choose the home.
      ...(userEnv && user ? { principal: { userId: user, role: user === DEFAULT_OWNER_ID ? 'owner' as const : 'member' as const } } : {}),
      appIdentity: identity ? { uid: identity.uid, gid: identity.gid } : null,
      runtime,
      ...(preview ? { preview: true } : {}),
    };
  }

  /**
   * A warm-pool member's home is fixed at spawn. For a per-user home (the
   * System Terminal, a `user`-scope app) it is warmed for the owner (D78: the
   * owner's Terminal is pre-warmed at boot) and only ever claimed by the owner
   * (`claimFromPool`); stream T keys the pool per user. A global App Home
   * needs no user.
   */
  private poolHomeUser(appId: string, manifest: AppManifest): string | undefined {
    return isUserEnvironment({ appId }) || manifest.environmentScope === 'user' ? DEFAULT_OWNER_ID : undefined;
  }

  /**
   * The App Home of an installed app (the owner's admin operations: import,
   * reset): `global`, or `userId`'s for a `user`-scope app. Resolved (and
   * created, empty) like a start would; throws when it can't be (fail closed).
   */
  async resolveAppHome(appId: string, opts: { userId?: string } = {}): Promise<{ installationId: string; home: ResolvedHome; running: string[] }> {
    const manifest = this.registry.getById(appId);
    if (!manifest) throw new Error(`unknown app: ${appId}`);
    if (isUserEnvironment({ appId })) throw new HomeDeniedError('private-home-not-allowed', `${appId} has no App Home: its instances are user sessions (D69)`);
    const installation = await this.installationRunAs(appId);
    if (!installation) throw new HomeDeniedError('installation-unresolved', `${appId} has no recorded installation`);
    const identity = await this.identities.identityFor({ appId, installationId: installation.installationId, runAs: installation.runAs ?? 'root' });
    const runtime = await this.resolveRuntime(appId, manifest, { sourceMode: this.sourceModeOf(appId)?.mode ?? 'closed' });
    const user = manifest.environmentScope === 'user' ? opts.userId ?? DEFAULT_OWNER_ID : undefined;
    const home = await this.homes.resolve(this.homeRequest(appId, manifest, installation.installationId, identity, runtime.capabilities, user));
    const running: string[] = [];
    for (const inst of this.instances.values()) {
      if (inst.appId !== appId) continue;
      const h = this.instanceHomes.get(inst.instanceId) ?? await this.appHomeOf(inst.instanceId);
      if (!h || h.hostPath === home.hostPath) running.push(inst.instanceId);
    }
    return { installationId: installation.installationId, home, running };
  }

  /**
   * Stream J (D74, D79, J.2–J.5): the kernel's decision for a session in a
   * running instance: its identity, home, base env and account files. The
   * runtime only executes it (SandboxRunner `openSession`).
   *
   *   no user (the instance itself)   `app` only, as the app's identity
   *   private, ephemeral              the user's D70 uid/gid and only their own group
 *                                   (no app group, owner answer 2); the Home Resolver
   *                                   checks the runtime, the user and a
   *                                   non-root target (J.5); a member needs
   *                                   `app.jump:<installationId>`
   *   app                             the app's uid/gid and App Home (D79): the
   *                                   owner, or a member with `app.jump`; a root
   *                                   instance is the owner's only
   *   root tab                        uid 0 with Docker's default set, the user's
   *                                   Private Home and the Docker socket, only in
   *                                   the user's own Terminal instance (J.6; the
   *                                   shell checked the approved grant)
   *
   * The target counts as root unless BOTH the running instance and its
   * installation say `runAs: app` (the runtime flag `identity: enforced` is
   * static, phase5b P-2).
   */
  async sessionContext(instanceId: string, req: { mode: JumpHomeMode; caller: SessionCaller }): Promise<SessionContext> {
    const inst = this.instances.get(instanceId);
    const manifest = inst ? this.registry.getById(inst.appId) : undefined;
    if (!inst || !manifest) throw new HomeDeniedError('installation-unresolved', `Instance not found: ${instanceId}`);
    const installation = await this.installationRunAs(inst.appId);
    if (!installation) throw new HomeDeniedError('installation-unresolved', `${inst.appId} has no recorded installation`);
    const nonRoot = inst.runAs === 'app' && installation.runAs === 'app' && !!inst.uid && !!inst.gid;
    const app = nonRoot ? { uid: inst.uid!, gid: inst.gid! } : { uid: 0, gid: 0 };
    const appAccount: PasswdEntry[] = nonRoot ? [{ name: identityAccountName({ ...app, range: 'app' }, installation.installationId), uid: app.uid, gid: app.gid, gecos: 'AuraOS app' }] : [];
    const runtime = this.runnerOf(instanceId).capabilities();
    // D94 IC-5 (the H5-3 session hook): a session's env is built here, not inherited from the
    // container, so the infrastructure defaults this instance was started with (and whose render it
    // has mounted) come along; an instance adopted after a shell restart gets them at its next start.
    // Non-secret only; a user's own credentials stay theirs (BT-I).
    const base = { ...infraEnvFor(this.instanceInfra?.get(instanceId)), HOME: '/home/aura', SHELL: '/bin/bash', TMPDIR: '/run/aura-session', AURA_SESSION_HOME: req.mode };
    const files = (accounts: PasswdEntry[]) => ({
      passwd: renderPasswd(BASE_PASSWD, accounts),
      group: renderGroup(BASE_GROUP, accounts.map((a) => ({ name: a.name, gid: a.gid }))),
    });

    const user = req.caller.user;
    if (!user) {
      if (req.mode !== 'app' || req.caller.root) throw new HomeDeniedError('not-authorized', 'a session without a human user runs as the app only');
      const name = appAccount[0]?.name ?? 'root';
      return {
        kind: 'app', home: { mode: 'app', hostPath: null }, uid: app.uid, gid: app.gid, groups: [],
        env: { ...base, USER: name, LOGNAME: name }, ...(nonRoot ? files(appAccount) : {}),
      };
    }
    const principal = { userId: user.userId, role: user.role };
    const homeReq = {
      installationId: installation.installationId, environmentScope: manifest.environmentScope ?? 'global',
      userId: user.userId, principal, appIdentity: app, runtime,
    } as const;

    // A Terminal instance is its owner's session host (D69, P5-4): nobody else enters it, in any mode,
    // whatever app.jump they hold (another user's sessions and Private Home live there).
    if (isUserEnvironment(inst) && inst.owner !== user.userId) {
      throw new HomeDeniedError('not-authorized', 'a Terminal instance is entered only by its own user');
    }
    if (req.caller.root) {
      // J.6: only into the user's own Terminal instance, its session context (P5-4).
      if (!isUserEnvironment(inst) || inst.owner !== user.userId || inst.inPool) {
        throw new HomeDeniedError('not-authorized', 'a root tab opens only in your own Terminal instance');
      }
      const home = await this.homes.resolve({ ...homeReq, executionContext: 'user-environment' });
      return {
        kind: 'root', home: { mode: 'private', hostPath: home.hostPath }, uid: 0, gid: 0, groups: [],
        env: { ...base, USER: 'root', LOGNAME: 'root', AURA_ROOT_SESSION: '1' }, dockerSocket: true, userId: user.userId,
      };
    }

    if (user.role !== 'owner' && !(await this.mayJumpApp(user.userId, installation.installationId))) {
      throw new HomeDeniedError('not-authorized', `user ${user.userId} holds no app.jump grant for ${inst.appId}`);
    }
    const home = await this.homes.resolve({ ...homeReq, executionContext: 'jump', jumpHomeMode: req.mode });
    if (req.mode === 'app') {
      if (!nonRoot && user.role !== 'owner') throw new HomeDeniedError('not-authorized', 'an app session into a root instance is the owner\'s only');
      const name = appAccount[0]?.name ?? 'root';
      return {
        kind: 'app', home: { mode: 'app', hostPath: null }, uid: app.uid, gid: app.gid, groups: [],
        env: { ...base, USER: name, LOGNAME: name }, ...(nonRoot ? files(appAccount) : {}), userId: user.userId,
      };
    }
    const id = await this.userLinuxIdentity(user.userId);
    if (!id) throw new HomeDeniedError('identity-unresolved', `user ${user.userId} has no active Linux identity`);
    if (id.uid === 0 || id.gid === 0) throw new HomeDeniedError('identity-unresolved', 'a user identity is never root');
    // The same passwd name as the user's own Terminal (stream T: the username, else user-<uid>).
    const name = identityAccountName({ ...id, range: user.userId === DEFAULT_OWNER_ID ? 'owner' : 'user', userId: user.userId }, null);
    const accounts: PasswdEntry[] = [...appAccount.filter((a) => a.uid !== id.uid), { name, uid: id.uid, gid: id.gid, gecos: 'AuraOS user' }];
    return {
      kind: 'user', home: { mode: req.mode, hostPath: req.mode === 'private' ? home.hostPath : null },
      // Owner answer 2: only the user's own group. Jump authorization never implies the app's group;
      // --home app is the way to act as the app, and authorized access to app files is a mount (D80, 5b).
      uid: id.uid, gid: id.gid, groups: [id.gid],
      env: { ...base, USER: name, LOGNAME: name }, ...files(accounts), userId: user.userId,
    };
  }

  /** A human user's active D70 identity and its account name (the username, stream T), or null. */
  private async userLinuxIdentity(userId: string): Promise<{ uid: number; gid: number; account?: string } | null> {
    const auth = this.auth();
    const r = await auth.identity.getUser(userId);
    if (!r || r.state !== 'active') return null;
    const account = await auth.users.getUser(userId).catch(() => null);
    return { uid: r.uid, gid: r.gid, ...(account?.username ? { account: account.username } : {}) };
  }

  /** The open in-environment sessions of every runtime with the `sessions` group (stream J; never persisted). */
  openSessions(): RuntimeSessionInfo[] {
    return this.modulesWith('sessions').flatMap((m) => m.sessions.list());
  }

  /** Ends one open session through the runtime that holds it (also the D107-a teardown of a revoked Private Home). */
  async endSession(sessionId: string): Promise<boolean> {
    for (const m of this.modulesWith('sessions')) {
      if (!m.sessions.list().some((r) => r.sessionId === sessionId)) continue;
      return m.sessions.end(sessionId).catch(() => false);
    }
    return false;
  }

  /** Ends the open root tabs of an instance (or every one): `aura root end`, Settings End. */
  async endRootSessions(instanceId?: string): Promise<string[]> {
    const ended: string[] = [];
    for (const r of this.openSessions()) {
      if (r.kind !== 'root' || (instanceId && r.instanceId !== instanceId)) continue;
      if (await this.endSession(r.sessionId)) ended.push(r.sessionId);
    }
    return ended;
  }

  /** D79/D82: a member's `app.jump:<installationId>` grant (the owner needs none). */
  private async mayJumpApp(userId: string, installationId: string): Promise<boolean> {
    return !!(await this.auth().grants.get({ kind: 'user', id: userId }, appJumpPermission(installationId)));
  }

  /** The home each running instance was started with (shell view; never in a public API). */
  private readonly instanceHomes = new Map<string, ResolvedHome>();

  /**
   * The App Home of a running instance: what it was started with, or (adopted
   * after a shell restart) what the resolver decides for it again. Null when
   * it can't be resolved: callers fail closed.
   */
  async appHomeOf(instanceId: string): Promise<ResolvedHome | null> {
    const known = this.instanceHomes.get(instanceId);
    if (known) return known;
    const inst = this.instances.get(instanceId);
    const manifest = inst ? this.registry.getById(inst.appId) : undefined;
    if (!inst || !manifest) return null;
    try {
      const installation = await this.installationRunAs(inst.appId);
      if (!installation) return null;
      const runtime = await this.resolveRuntime(inst.appId, manifest, { sourceMode: this.sourceModeOf(inst.appId)?.mode ?? 'closed' });
      const identity = { uid: inst.uid ?? 0, gid: inst.gid ?? 0 };
      const user = inst.owner ?? (inst.inPool ? this.poolHomes.get(instanceId) || undefined : undefined);
      // D107-a: an adopted instance that runs as its user (`runAs: user`) is a user environment (its Private Home).
      const home = await this.homes.resolve(this.homeRequest(inst.appId, manifest, installation.installationId, identity, runtime.capabilities, user, !!inst.preview,
        isUserEnvironment({ appId: inst.appId }) || inst.runAs === 'user'));
      this.instanceHomes.set(instanceId, home);
      return home;
    } catch (err) {
      console.warn(`[AppManager] ${instanceId}: its home can't be resolved: ${(err as Error).message}`);
      return null;
    }
  }

  /**
   * The installation record a start reads its runAs (P5-3) and its App Home
   * (D65) from. Null when the app has none (not migrated yet): the start then
   * fails closed in `spawnContext`. A record that can't be READ fails the
   * start too: an `app` installation must never start as root because Valkey
   * hiccuped.
   */
  async installationRunAs(appId: string): Promise<{
    installationId: string; runAs?: AppRunAs; execution?: ExecutionApproval; runAsMigration?: AppRunAsMigration; runAsJournal?: string;
  } | null> {
    // An app discovered moments ago (scaffold, clone) gets its record from the
    // background sync; `ensureInstallation` records it now rather than fail the first start (D65).
    let inst;
    try { inst = (await this.ensureInstallation(appId)).installation; }
    catch (err) {
      throw new Error(`${appId}: its installation record can't be read (${(err as Error).message}); not started, since how it runs is unknown`);
    }
    return inst ? {
      installationId: inst.installationId, ...(inst.runAs ? { runAs: inst.runAs } : {}), ...(inst.execution ? { execution: inst.execution } : {}),
      ...(inst.runAsMigration ? { runAsMigration: inst.runAsMigration } : {}), ...(inst.runAsJournal ? { runAsJournal: inst.runAsJournal } : {}),
    } : null;
  }

  /**
   * The inputs of the run-as migration of an installed app to `runAs`
   * (identity/runAsOwnership.ts; owner decision 5-main, run-as reversible):
   * its managed storage (instance data dirs, App Homes, dev caches) and both
   * identities. The flip to `app` allocates the app identity, as its first
   * app start would. A System Terminal is refused: its instances run as
   * their user (stream T), never by runAs.
   */
  /**
   * The instances that mount `appId`'s data (a sidecar consumer counts as its
   * instance), the app's own instances left out: what a change of its data's
   * ownership affects (the run-as migration). The kernel's answer, so callers
   * never reach the mount backend (ARI coverage, 5b).
   */
  dataConsumersOf(appId: string): string[] {
    return this.mounts.dataConsumers(appId);
  }

  async runAsOwnershipInput(appId: string, runAs: AppRunAs): Promise<RunAsOwnershipInput & { runAsMigration?: AppRunAsMigration }> {
    const manifest = this.registry.getById(appId);
    if (!manifest) throw new Error(`unknown app: ${appId}`);
    if (isUserEnvironment({ appId })) throw new Error(`${appId}: its instances run as their user (stream T); run-as does not apply`);
    const installation = await this.installationRunAs(appId);
    if (!installation) throw new HomeDeniedError('installation-unresolved', `${appId} has no recorded installation`);
    const current = installation.runAs ?? 'root';
    const appIdentity = await this.identities.identityFor({ appId, installationId: installation.installationId, runAs: 'app' });
    const root = { uid: 0, gid: 0 };
    const app = { uid: appIdentity.uid, gid: appIdentity.gid };
    const previous = installation.runAsJournal ? ownershipJournalPath(this.dataDir, installation.runAsJournal) : null;
    return {
      appId, installationId: installation.installationId, runAs,
      appDataRoot: join(this.scopeRegistry.getById(manifest.scopeId).dataDir, 'apps', appId), appDir: manifest.appDir,
      devServed: manifest.runtime !== 'raw' && serveState(manifest.appDir, manifest).mode !== 'prod',
      appHomes: installationAppHomes(this.dataDir, installation.installationId),
      from: current === 'app' ? app : root, to: runAs === 'app' ? app : root,
      previousJournal: previous,
      ...(installation.runAsMigration ? { runAsMigration: installation.runAsMigration } : {}),
    };
  }

  /** The last start of each app under `runAs: app` (the privilege review), since this shell started. */
  private readonly appStarts = new Map<string, { at: string; ok: boolean; error?: string }>();
  lastAppStart(appId: string): { at: string; ok: boolean; error?: string } | undefined { return this.appStarts.get(appId); }

  /**
   * Before a non-root start (P5-3): the dependencies are installed by the
   * throwaway builder (never by the app, never as the app), then the
   * installation's ownership rows (`appOwnershipSpecs`, the same rows the
   * dry-run report lists) are applied for the instance. Throws: a start that
   * can't be prepared fails visibly.
   */
  /** The dependencies of an app that must not install them itself, by the throwaway builder. */
  private async provisionInBuilder(appId: string, manifest: AppManifest, appDir: string): Promise<void> {
    if (!needsProvisioning(appDir, manifest.runtime === 'raw' ? 'raw' : 'astro')) return;
    const r = await this.provisionApp(appId, { appDir });
    if (!r.ok) throw new Error(`${appId}: its dependencies could not be installed by the builder: ${r.output.trim().split('\n').slice(-5).join(' | ')}`);
  }

  private async prepareNonRootStart(
    appId: string, manifest: AppManifest, appDir: string, instanceDataDir: string, identity: SpawnIdentity, installationId: string | null,
    home: ResolvedHome | undefined,
  ): Promise<void> {
    await this.provisionInBuilder(appId, manifest, appDir);
    // The System Terminal's data is its server's (stream T2, a Terminal refinement of the user environment):
    // the Terminal service uid, the user's gid (whose it is).
    const owner = appId === TERMINAL_APP_ID && isSessionIdentity(identity)
      ? { uid: TERMINAL_SERVICE_UID, gid: identity.gid } : { uid: identity.uid, gid: identity.gid };
    const rows = appOwnershipSpecs({
      appId, installationId, appDataRoot: dirname(instanceDataDir), instanceDirs: [basename(instanceDataDir)], appDir,
      devServed: manifest.runtime !== 'raw' && serveState(appDir, manifest).mode !== 'prod',
      identity: owner,
      ...(home?.hostPath && home.kind !== 'private' ? { appHomes: [home.hostPath] } : {}),
    });
    const r = applyAppOwnership(rows, owner);
    if (r.changed || r.created.length) console.log(`[AppManager] ${appId}: ownership for uid ${owner.uid}: ${r.changed} changed, ${r.created.length} created`);
    for (const x of r.skipped) console.warn(`[AppManager] ${appId}: ownership: ${x}`);
  }

  private async spawnInstance(
    appId: string, opts: {
      inPool: boolean; userId?: string; preview?: { appDir: string; workspace: string; owner: string; dataFrom: string | null };
      /** D108 A3: a maintenance start: up and healthy, no traffic, no start hooks until it serves (`serveInstance`). */
      maintenance?: MaintenanceReason;
    },
  ): Promise<string> {
    const base = this.registry.getById(appId);
    if (!base) throw new Error(`App not found: ${appId}`);
    // D108: an app with setup/profiles starts with the configuration its gate validated (the effective
    // manifest view); spawnContext re-checks gate and digest. Every other app: its manifest, unchanged.
    const setupView = this.setup && declaredSetupKeys(base).length
      ? await this.setupView(appId, base, opts.maintenance) : { manifest: base, digest: null, declares: false };
    const manifest = setupView.manifest;
    // D107-a: an app that runs with its user's Private Home is never warmed (a pool member is for nobody).
    if (opts.inPool && setupView.home === 'private') throw new PrivateHomePoolSkip(appId);
    // Survivors unknown (the boot scan failed): adopt them first, so this
    // spawn's port and instance name are not a survivor's.
    if (this.adoptionPending) {
      await this.retryAdoption();
      if (this.adoptionPending) console.warn(`[AppManager] ${appId}: starting while the survivors of the last shell are unknown (adoption scan failed): its port may be a survivor's`);
    }
    const scope = this.scopeRegistry.getById(manifest.scopeId);
    // A preview is one more instance of the app (`<appId>-<n>`), whatever its instanceMode.
    const instanceId = this.allocateInstanceId(appId, opts.preview ? 'multi' : manifest.instanceMode);
    const instanceDataDir = join(scope.dataDir, 'apps', appId, instanceId);
    mkdirSync(instanceDataDir, { recursive: true });
    // The preview's data is a copy: it never writes the real data. Mount roots stay behind.
    if (opts.preview?.dataFrom) {
      cpSync(opts.preview.dataFrom, instanceDataDir, { recursive: true, filter: (src) => basename(src) !== MOUNT_DIR_NAME });
    }

    // The runtime first: a refusal (Q17, D75, a missing capability) is the
    // instance's error, and every recorded instance has its runtime latched.
    const sourceMode = opts.preview ? 'open' : this.sourceModeOf(appId)?.mode ?? 'closed';
    let runtime: ResolvedRuntime;
    try {
      runtime = await this.resolveRuntime(appId, manifest, { sourceMode });
    } catch (err) {
      this.transition(instanceId, appId, 'creating', null);
      this.transition(instanceId, appId, 'error', null, err instanceof Error ? err.message : String(err));
      throw err;
    }
    this.upsertInstance(instanceId, appId, { sandbox: runtime.runtime, runtimeSource: runtime.source, runtimeSettingsRev: runtimeSettingsRevision(runtime.settings) });
    this.transition(instanceId, appId, 'creating', null);
    // Honor manifest.serverPort when present (currently used by
    // com.aura.registry to pin :4090 so RegistryConfig URLs stay stable).
    const port = await this.ports.allocate(instanceId, manifest.serverPort);
    // A pool member belongs to nobody until it is claimed.
    const owner = opts.inPool ? undefined : opts.preview?.owner ?? opts.userId ?? this.instances.get(instanceId)?.owner ?? DEFAULT_OWNER_ID;

    let nonRoot: SpawnIdentity | null = null;
    try {
      const runner = runtime.module.runner;
      const installation = await this.installationRunAs(appId);
      const spawnCtx = await this.spawnContext(appId, instanceId, {
        manifest, runtime, owner, inPool: opts.inPool, preview: !!opts.preview, installation,
        ...(setupView.declares ? { setupDigest: setupView.digest } : {}), ...(opts.maintenance ? { maintenance: opts.maintenance } : {}),
      });
      if (spawnCtx.home) this.instanceHomes.set(instanceId, spawnCtx.home);
      if (spawnCtx.infra) this.instanceInfra?.set(instanceId, spawnCtx.infra); else this.instanceInfra?.delete(instanceId);
      if (spawnCtx.home?.kind === 'private' && spawnCtx.home.hostPath) this.seedPrivateHome(spawnCtx.home.hostPath);
      if (opts.inPool) this.poolHomes.set(instanceId, this.poolHomeUser(appId, manifest) ?? '');
      const appDir = opts.preview?.appDir ?? manifest.appDir;
      // A session host's data is its user's: never another user's (stream T).
      // (A Terminal as root is only ever the owner's, before the ownership apply: the owner's uid then.)
      const sessionId = isNonRootIdentity(spawnCtx.identity)
        ? { uid: spawnCtx.identity.uid, gid: spawnCtx.identity.gid }
        : { uid: LINUX_ID_RANGES.owner.first, gid: LINUX_ID_RANGES.owner.first };
      if (isUserEnvironment({ appId }) && retireForeignSessionData(instanceDataDir, sessionId)) {
        this.mounts.forget(instanceId);   // nor its cross-app mounts (normally forgotten at its stop already)
      }
      if (spawnCtx.identity?.approvedRoot) {
        // Temporary build privileges stay in the throwaway builder: an approved root app never installs itself.
        await this.provisionInBuilder(appId, manifest, appDir);
      }
      if (isNonRootIdentity(spawnCtx.identity)) {
        nonRoot = spawnCtx.identity;
        await this.prepareNonRootStart(appId, manifest, appDir, instanceDataDir, nonRoot, installation?.installationId ?? null, spawnCtx.home);
      }
      if (!spawnCtx.identity?.approvedRoot && !nonRoot && needsProvisioning(appDir, manifest.runtime === 'raw' ? 'raw' : 'astro')) {
        // A root app: dependencies (and their install scripts) come from the builder too (option C, 0.0.60),
        // not from the sandbox's own fallback install, which runs no scripts.
        const p = await this.provisionApp(appId, { appDir }).catch((err: Error) => ({ ok: false, ran: true, output: err.message }));
        if (!p.ok) console.warn(`[AppManager] ${appId}: the builder could not install its dependencies; its sandbox installs them without install scripts: ${p.output.trim().split('\n').slice(-3).join(' | ')}`);
      }
      // A user's session host runs from its current production build only (owner, 2026-11-26): built
      // here when it is not, through the one build path; never a dev server, Developer Mode or not.
      // The owner's explicit dev run of the Terminal is a Preview (its own workspace, its own caches).
      if (isUserEnvironment({ appId }) && !opts.preview) await this.ensureProductionBuild(appId, manifest);
      const ident = spawnCtx.identity ?? { uid: 0, gid: 0 };
      this.upsertInstance(instanceId, appId, {
        runAs: isSessionIdentity(nonRoot) ? 'user' : nonRoot ? 'app' : 'root', uid: ident.uid, gid: ident.gid,
        approvedRoot: spawnCtx.identity?.approvedRoot === true ? true : undefined,
      });
      // The one spec of this start (5b-2 D `buildSpawnSpec`): A4 strips host paths for a runtime without hostFilesystem.
      const spec = buildSpawnSpec({ instanceId, appId, port, manifest, context: {
        ...spawnCtx,
        ...(installation ? { installationId: installation.installationId } : {}),
        appDir,
        instanceDataDir,
        // Fresh nonce per spawn: tokens of a previous life of a recycled
        // instance id stop verifying the moment this one is minted. An owned
        // instance's token names its owner (`u`); a pool member's names nobody,
        // except a session host's, which is its user's from the start (stream T).
        instanceToken:   this.tokens.mint(instanceId, undefined, owner ?? spawnCtx.identity?.userId),
        ...(owner ? { owner } : {}),
        // A preview runs the user's own workspace, not the installed source.
        sourceMode,
        ...(opts.preview ? { preview: opts.preview.workspace } : {}),
      } }, runtime.capabilities);
      const pid = await runner.spawn(spec.instanceId, spec.appId, spec.port, spec.manifest, runnerContextOf(spec));
      const lifecycle = runner.lifecycleStatus(instanceId) ?? undefined;
      this.upsertInstance(instanceId, appId, {
        pid, port, startedAt: new Date(), inPool: opts.inPool, owner, lifecycle, version: manifest.version,
        ...(opts.preview ? { preview: { workspace: opts.preview.workspace, startedAt: new Date().toISOString() } } : {}),
      });
      if (opts.inPool) this.savePoolIds();
      this.transition(instanceId, appId, 'created', port);

      // Re-attach the instance's declared cross-app mounts. Binds are reaped on
      // stop and a fresh container does NOT inherit ones made under its mount
      // root while it was down, so without this every `aura mount` evaporated
      // at the next restart — while `aura mount ls` still claimed it was there.
      // Best-effort: a mount that can't be restored must not fail the spawn.
      await this.mounts.reapply(instanceId).catch((err: unknown) => {
        console.warn(`[AppManager] mount reapply failed for ${instanceId}: ${(err as Error).message}`);
      });
      await this.portExpose.reapply(instanceId, this.manifestExposeSpecs(manifest)).catch((err: unknown) => {
        console.warn(`[AppManager] port reapply failed for ${instanceId}: ${(err as Error).message}`);
      });

      // D108 A3: a maintenance start stops here: healthy, no hooks, nothing registered, no traffic.
      if (opts.maintenance) {
        this.upsertInstance(instanceId, appId, { maintenance: opts.maintenance });
        this.runnerOf(instanceId).onExit(instanceId, (code) => this.handleUnexpectedExit(instanceId, appId, code));
        return instanceId;
      }
      await this.serveInstance(instanceId, appId, manifest, { inPool: opts.inPool, preview: !!opts.preview });
      if (nonRoot) this.appStarts.set(appId, { at: new Date().toISOString(), ok: true });
      return instanceId;
    } catch (err) {
      // P5-3: a failed non-root start is reported, never retried as root.
      // So is a start refused for a root request without its approval (identity/execution.ts): the review shows why.
      if (nonRoot || (err as { code?: unknown })?.code === 'root-execution-not-approved') {
        this.appStarts.set(appId, { at: new Date().toISOString(), ok: false, error: String(err).slice(0, 500) });
      }
      this.releasePort(port, instanceId);
      this.transition(instanceId, appId, 'error', null, String(err));
      throw err;
    }
  }

  /**
   * The rest of a start once its process is healthy: the start hooks, the
   * registrations (interfaces, content providers) and the exit watch. A
   * direct start runs it at once; a maintenance start when it serves.
   */
  private async serveInstance(instanceId: string, appId: string, manifest: AppManifest, opts: { inPool: boolean; preview: boolean }): Promise<void> {
    const port = this.instances.get(instanceId)?.port ?? null;
    await this.runnerOf(instanceId).callLifecycle(instanceId, 'onCreate');
    this.transition(instanceId, appId, 'starting', port);

    await this.runnerOf(instanceId).callLifecycle(instanceId, 'onStart');
    this.transition(instanceId, appId, 'started', port);

    await this.runnerOf(instanceId).callLifecycle(instanceId, 'onResume');
    this.transition(instanceId, appId, 'resuming', port);
    this.transition(instanceId, appId, 'resumed', port);

    const spawned = this.instances.get(instanceId);
    // Called unconditionally: InterfaceRegistry applies the warm-pool rule
    // itself, so it is stated once instead of repeated at all four of its
    // register call sites.
    if (spawned && !opts.preview) this.interfaces.registerInstance(spawned, manifest);
    // Register content providers ONLY for user-owned instances. If pool
    // members claimed /api/data/<authority>/* routes, multiple pool entries
    // would compete and the route would point at an instance the user
    // doesn't own. Pool claim registers providers after the hand-off.
    if (!opts.inPool) {
      if (spawned && !opts.preview) this.providers.registerInstance(spawned, manifest);
    } else {
      // Pool warm-up: pre-compile the iframe entry point (`/`) so the user's
      // FIRST iframe load after claim doesn't trigger Vite's on-demand compile
      // + bundle path. waitHealthy only touched /api/lifecycle/health, leaving
      // the index.astro module cold. Warming `/` also primes the bundled
      // page modules it references (e.g. the terminal's xterm bundle, now an
      // npm dep pulled in via the page's <script> rather than a static vendor
      // file). Fire-and-forget; never blocks the spawn.
      const warmups = ['/'];
      const host = this.runnerOf(instanceId).getHost(instanceId) ?? '127.0.0.1';
      for (const path of warmups) {
        fetch(`http://${host}:${port}${path}`, { signal: AbortSignal.timeout(5000), headers: this.ownRelayHeaders(appId, instanceId, 'GET', path) })
          .then((r) => r.body?.cancel()).catch(() => undefined);
      }
    }

    // A maintenance start already watches the exit (spawnInstance).
    if (!this.instances.get(instanceId)?.maintenance) this.runnerOf(instanceId).onExit(instanceId, (code) => this.handleUnexpectedExit(instanceId, appId, code));
  }

  /**
   * Pop a ready pool member and convert it to user-owned. Returns null when
   * the pool is empty or every candidate failed its readiness check (e.g.
   * the backing pid died between spawn and claim).
   */
  /**
   * `onAssign { userId }`: a warm-pool member was just handed to a user. The
   * hook is optional; a missing or failing one never fails the claim.
   */
  private async notifyAssigned(inst: AppInstance): Promise<void> {
    if (!inst.owner) return;
    await this.runnerOf(inst.instanceId)
      .callOptionalLifecycle(inst.instanceId, 'onAssign', { userId: inst.owner })
      .catch(() => undefined);
  }

  /**
   * Finding A: the identity a pool member must have latched to be handed to
   * `userId` now, the same as a fresh start for them would get (spawnContext),
   * before the Private Home rule (sessionHostEffectiveIdentity, per member).
   * Null when it can't be told (no installation record, a user without an
   * active identity): then no member is handed out, and the fresh start
   * reports why.
   */
  private async poolClaimIdentity(appId: string, userId: string | undefined): Promise<SpawnIdentity | null> {
    try {
      const installation = await this.installationRunAs(appId);
      if (!installation) return null;
      const manifest = this.registry.getById(appId);
      const user = userId ?? (manifest ? this.poolHomeUser(appId, manifest) : undefined);
      return await this.identities.identityFor({
        appId, installationId: installation.installationId, runAs: installation.runAs ?? 'root', ...(user ? { userId: user } : {}),
      });
    } catch { return null; }
  }

  /** Finding A: `inst`'s latched identity is what `want` (poolClaimIdentity) becomes for its home now. */
  private poolMemberFits(inst: AppInstance, want: SpawnIdentity | null): boolean {
    const effective = want && isUserEnvironment({ appId: inst.appId })
      ? sessionHostEffectiveIdentity(want, this.instanceHomes.get(inst.instanceId), () => terminalRootTransitionOpen(this.dataDir))
      : want;
    return poolMemberIdentityMatches(inst, effective);
  }

  private claimFromPool(appId: string, userId: string | undefined, want: SpawnIdentity | null): AppInstance | null {
    for (const inst of this.instances.values()) {
      if (inst.appId !== appId || !inst.inPool) continue;
      if (inst.state !== 'resumed' || inst.pid == null) continue;
      // Same liveness rule as the reconciler: a container's pid is a HOST pid,
      // invisible from inside aura-shell, so `process.kill(pid, 0)` always
      // failed and no container app (Terminal) ever got its warm-pool member
      // — every launch spawned a fresh container instead.
      if (!this.instanceAlive(inst)) {
        // Reconciler will tidy this up on its next tick; just skip for now.
        continue;
      }
      // D65: a member's home was fixed at its spawn. One from before App Homes
      // (no record) has the shared home: never handed out, replaced instead.
      // One warmed for a user is that user's only ('' = a global App Home).
      const homeUser = this.poolHomes.get(inst.instanceId);
      if (homeUser === undefined) { this.recycleStalePoolMember(inst.instanceId, 'predates App Homes'); continue; }
      if (homeUser !== '' && homeUser !== (userId ?? DEFAULT_OWNER_ID)) continue;
      // Finding A: never a member warmed under another identity (e.g. root inside the deploy
      // window): rejected and replaced. Unknown `want`: none is handed out, none is replaced.
      if (!this.poolMemberFits(inst, want)) {
        if (want) this.recycleStalePoolMember(inst.instanceId, `runs as ${inst.runAs ?? 'root'} ${inst.uid ?? 0}:${inst.gid ?? 0}, not this user's identity`);
        continue;
      }
      // Hand-off — keep the existing instanceId (its env was baked at spawn
      // time with this id, so renaming would break identity invariants).
      inst.inPool = false;
      // A pool member was created for nobody: it belongs to the user it is claimed for.
      inst.owner = userId ?? DEFAULT_OWNER_ID;
      this.savePoolIds();
      const manifest = this.registry.getById(appId);
      if (manifest) {
        this.providers.registerInstance(inst, manifest);
        this.interfaces.registerInstance(inst, manifest);
      }
      // Informational state-changed event so the Process Manager picks up the
      // newly visible instance (it filters by !inPool, so this is effectively
      // an "appeared" event for that view).
      OsEventBus.emit('app:stateChanged', { instanceId: inst.instanceId, appId, state: inst.state, port: inst.port });
      this.noteRespawn();
      console.log(`[AppManager] pool: claimed ${inst.instanceId} for user`);
      return inst;
    }
    return null;
  }

  /**
   * Background refill: spawn one more pool member if the pool isn't already
   * at target. Cap on `(currentPoolSize + inFlightRefills)` prevents
   * over-spawning when many slots open simultaneously (init, rapid claims).
   * Fire-and-forget — never blocks the caller.
   */
  /**
   * D108: the start gate of one app: a newer contract major, then (only for an app that declares
   * setup or profiles) the setup engine's gate, or `setupEngineMissing` without an engine.
   */
  private async startGate(appId: string, manifest: AppManifest, opts: { installationId: string | null; maintenance?: MaintenanceReason }): Promise<SetupGateDecision> {
    const blocked = operationalBlock(manifest);
    if (blocked) return { ok: false, block: blocked };
    if (declaredSetupKeys(manifest).length === 0) return { ok: true, effective: null };
    if (!this.setup) return { ok: false, block: setupEngineMissing(manifest)! };
    if (!opts.installationId) {
      return { ok: false, block: setupGateBlock(appId, 'setup-required', 'setup-required', `${appId}: its installation record is unavailable, so its setup can't be checked; not started`, `try again in a moment`) };
    }
    return this.setup.check(appId, manifest, { installationId: opts.installationId, ...(opts.maintenance ? { maintenance: opts.maintenance } : {}) });
  }

  /** The setup gate's refusal of a declaring app (startIntent), or null. */
  private async setupRefusal(appId: string, manifest: AppManifest): Promise<OperationalBlock | null> {
    const d = await this.startGate(appId, manifest, { installationId: await this.installationIdOf(appId) });
    return d.ok ? null : d.block;
  }

  /** The manifest a spawn uses (D108): the gate-validated effective view of a declaring app, else the base. */
  private async setupView<M extends AppManifest>(appId: string, base: M, maintenance?: MaintenanceReason): Promise<{ manifest: M; digest: string | null; declares: boolean; home?: 'app' | 'private' }> {
    if (!this.setup || declaredSetupKeys(base).length === 0) return { manifest: base, digest: null, declares: false };
    const installationId = await this.installationIdOf(appId);
    const d = installationId ? await this.setup.check(appId, base, { installationId, ...(maintenance ? { maintenance } : {}) }).catch(() => null) : null;
    return d?.ok && d.effective
      ? { manifest: this.setup.manifestView(appId, base, d.effective), digest: d.effective.configDigest, declares: true, home: d.effective.homeEnvironment }
      : { manifest: base, digest: null, declares: true };
  }

  /**
   * The supervisor loops (boot services, autoStart, warm pools, enable, respawn) skip an app the
   * start gate refuses, instead of spawning it to fail (D108 A2). The gate itself is in `spawnContext`.
   */
  private skipBlocked(manifest: AppManifest, loop: string): boolean {
    const blocked = operationalBlock(manifest) ?? (this.setup ? this.setup.knownBlock(manifest.id) : setupEngineMissing(manifest));
    if (blocked) console.log(`[AppManager] ${loop}: skipping ${manifest.id} (${blocked.error}): ${blocked.message}`);
    return blocked !== null;
  }

  private scheduleRefill(appId: string): void {
    // Never top up the warm pool for an app that is being uninstalled — else
    // the reconciler respawns instances after we've killed them all.
    if (this.uninstalling.has(appId) || this.maintenanceBusy.has(appId)) return;
    const manifest = this.registry.getById(appId);
    if (!manifest || manifest.warmPool <= 0 || manifest.instanceMode !== 'multi'
      // D107-a: an app with its user's Private Home has no pool (known once its gate validated it).
      || this.setup?.effectiveHome?.(appId) === 'private' || this.skipBlocked(manifest, 'pool refill')) return;
    const target   = manifest.warmPool;
    const inPool   = this.countPool(appId);
    const inFlight = this.refillInFlight.get(appId) ?? 0;
    if (inPool + inFlight >= target) return;
    // Bounded backoff after failed refills (refillBackoffDelay): no spawn per reconcile tick.
    const backoff = this.refillBackoff.get(appId);
    if (backoff && Date.now() < backoff.notBefore) return;

    this.refillInFlight.set(appId, inFlight + 1);
    void this.spawnInstance(appId, { inPool: true })
      .then((instanceId) => {
        this.refillBackoff.delete(appId);
        console.log(`[AppManager] pool: ${appId} refilled with ${instanceId} (now ${this.countPool(appId)}/${target})`);
      })
      .catch((err) => {
        if (err instanceof PrivateHomePoolSkip) return;   // not a failure: such an app has no pool
        const failures = (this.refillBackoff.get(appId)?.failures ?? 0) + 1;
        const delay = refillBackoffDelay(failures);
        this.refillBackoff.set(appId, { failures, notBefore: delay === null ? Infinity : Date.now() + delay });
        console.warn(`[AppManager] pool: refill spawn for ${appId} failed (${failures} in a row; `
          + `${delay === null ? 'refills paused until a start of it succeeds' : `next try in ${Math.round(delay / 1000)} s`}): ${(err as Error).message}`);
      })
      .finally(() => {
        const n = (this.refillInFlight.get(appId) ?? 1) - 1;
        if (n <= 0) this.refillInFlight.delete(appId);
        else this.refillInFlight.set(appId, n);
      });
  }

  /**
   * Which instances are idle warm-pool members, kept across shell restarts
   * (<dataDir>/aura/warm-pool.json) so re-adopted containers keep the flag.
   * Written on every pool spawn and claim; stale ids are harmless (only ids
   * that are adopted again are looked up).
   */
  private poolFile(): string { return join(this.dataDir, 'aura', 'warm-pool.json'); }
  /** Pool member → the user its home was resolved for ('' = a global App Home); a sibling file, so an older shell still reads warm-pool.json. */
  private poolHomesFile(): string { return join(this.dataDir, 'aura', 'warm-pool-homes.json'); }
  private readonly poolHomes = new Map<string, string>();
  private readonly recycling = new Set<string>();
  private savePoolIds(): void {
    const ids = [...this.instances.values()].filter((i) => i.inPool).map((i) => i.instanceId);
    for (const id of [...this.poolHomes.keys()]) if (!ids.includes(id)) this.poolHomes.delete(id);
    try {
      mkdirSync(join(this.dataDir, 'aura'), { recursive: true });
      writeFileSync(this.poolFile(), JSON.stringify(ids));
      writeFileSync(this.poolHomesFile(), JSON.stringify(Object.fromEntries(this.poolHomes)));
    } catch (err) { console.warn(`[AppManager] pool: cannot save ${this.poolFile()}: ${(err as Error).message}`); }
  }
  private loadPoolHomes(): void {
    try {
      const m = JSON.parse(readFileSync(this.poolHomesFile(), 'utf-8')) as unknown;
      if (m && typeof m === 'object' && !Array.isArray(m)) {
        for (const [id, user] of Object.entries(m)) if (typeof user === 'string') this.poolHomes.set(id, user);
      }
    } catch { /* none yet */ }
  }
  /**
   * A pool member that may not be handed out (before App Homes, or another
   * identity, Finding A): stopped, so the refill warms a fitting one. Only an
   * unclaimed member without a window: anything a user holds is never stopped here.
   */
  private recycleStalePoolMember(instanceId: string, why: string): void {
    if (this.recycling.has(instanceId)) return;
    const inst = this.instances.get(instanceId);
    if (!inst?.inPool || this.getActivitiesByInstance(instanceId).length > 0) return;
    this.recycling.add(instanceId);
    console.log(`[AppManager] pool: ${instanceId} ${why}; replacing it`);
    void this.stop(instanceId).catch(() => undefined).finally(() => this.recycling.delete(instanceId));
  }
  private loadPoolIds(): Set<string> {
    try {
      const ids = JSON.parse(readFileSync(this.poolFile(), 'utf-8')) as unknown;
      return new Set(Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : []);
    } catch { return new Set(); }
  }

  /** Number of currently-idle pool members for an app. Used by Process Manager. */
  countPool(appId: string): number {
    let n = 0;
    for (const i of this.instances.values()) {
      if (i.appId === appId && i.inPool) n++;
    }
    return n;
  }

  /**
   * D82 disable (I.2): end what a user still runs as an interactive session,
   * outside the login store: their System Terminal instances (and pool
   * members warmed for them, stream T) and their jump sessions (stream J).
   * Their other app instances keep running and nothing is deleted (D83 §4,
   * D86 M-Q1); with the login revoked nobody reaches them. Contract:
   * `UserSessionEnders` (auth/identityContracts.ts).
   */
  async endUserSessions(userId: string): Promise<UserSessionsEnded> {
    const terminals = [...this.instances.values()].filter((i) => isUserEnvironment(i)
      && (i.owner === userId || (i.inPool && this.poolHomes.get(i.instanceId) === userId)));
    let stopped = 0;
    for (const inst of terminals) {
      try {
        await this.stop(inst.instanceId);
        stopped++;
      } catch (err) {
        console.warn(`[AppManager] could not stop ${inst.instanceId} of a disabled user: ${(err as Error).message}`);
      }
    }
    return { terminals: stopped, terminalsFailed: terminals.length - stopped, jumpSessions: await this.endJumpSessionsOf(userId) };
  }

  /**
   * The user's open jump sessions (stream J's session broker), ended: every
   * session opened as that user, in any instance and home mode. The count of
   * those the broker ended; one it could not end is logged (its instance's
   * stop or the broker's reaper still ends it).
   */
  private async endJumpSessionsOf(userId: string): Promise<number | null> {
    let ended = 0;
    for (const r of this.openSessions()) {
      if (r.userId !== userId) continue;
      if (await this.endSession(r.sessionId)) ended++;
      else console.warn(`[AppManager] could not end jump session ${r.sessionId} of a disabled user`);
    }
    return ended;
  }

  /**
   * Stop an instance (`reason` reaches the app's stop hooks as `x-aura-stop-reason`;
   * `update` is the drain before an update, stream M). `reason: 'restart'` (appRestart) keeps the sibling
   * containers that opted in (`aura.keep-restart=1`) running and parks them
   * until the instance is back; any other stop removes them all.
   */
  async stop(instanceId: string, opts: { reason?: StopReason } = {}): Promise<void> {
    const inst = this.instances.get(instanceId);
    if (!inst?.sandbox || !this.runnerOf(instanceId).isRunning(instanceId)) return;
    const reason = opts.reason ?? 'user';
    const appId = inst.appId;
    const port = this.runnerOf(instanceId).getPort(instanceId);

    // Deregister content providers (so /api/data/<authority> stops resolving)
    this.providers.unregisterInstance(inst, this.registry.getById(appId));
    this.interfaces.unregisterInstance(inst);

    // Close all activities first (purely OS-side cleanup — app's onDestroy will run anyway)
    this.purgeActivitiesOfInstance(instanceId);

    this.transition(instanceId, appId, 'pausing', port);
    await this.runnerOf(instanceId).callLifecycle(instanceId, 'onPause', { reason }).catch(() => undefined);
    this.transition(instanceId, appId, 'paused', port);

    this.transition(instanceId, appId, 'stopping', port);
    await this.runnerOf(instanceId).callLifecycle(instanceId, 'onStop', { reason }).catch(() => undefined);
    this.transition(instanceId, appId, 'stopped', port);

    this.transition(instanceId, appId, 'destroying', null);
    await this.runnerOf(instanceId).callLifecycle(instanceId, 'onDestroy', { reason }).catch(() => undefined);
    // Detach cross-app mounts BEFORE the container goes: a live bind under the
    // instance's data dir pins the source filesystem and would outlive it.
    // A restart keeps the DECLARATIONS (like a crash): the restarted instance
    // gets its mounts back through reapply, read-only stays read-only. Any
    // other stop forgets them (instance ids recycle).
    if (reason === 'restart') this.mounts.removeAll(instanceId);
    else this.mounts.forget(instanceId);
    this.tokens.forgetInstance(instanceId);
    this.osSidecars.forget(instanceId);
    this.portExpose.removeAll(instanceId);
    if (reason === 'restart') this.sidecarParking.park(instanceId);
    else this.sidecarParking.unpark(instanceId);
    await this.runnerOf(instanceId).kill(instanceId, reason === 'restart'
      ? { keep: { services: keepServicesOf(this.registry.getById(appId)) } }
      : {});
    if (port) this.releasePort(port, instanceId);
    this.transition(instanceId, appId, 'destroyed', null);

    // Clear instance after destroy
    this.runnerOf(instanceId).clearToolsDir(instanceId);
    this.runnerOf(instanceId).clearMountRoot?.(instanceId);
    clearBuildSnapshot(this.dataDir, instanceId);
    this.releaseHostSlot(appId, instanceId);
    this.instances.delete(instanceId);
    this.instanceHomes.delete(instanceId);
    this.instanceInfra?.delete(instanceId);
    this.fsm.delete(instanceId);
    this.nextActivityNum.delete(instanceId);
  }

  /** Stop ALL instances of an app. */
  async stopAll(appId: string, opts: { reason?: StopReason } = {}): Promise<void> {
    const instances = this.getInstancesByApp(appId);
    await Promise.all(instances.map((i) => this.stop(i.instanceId, opts)));
  }

  /** Mark/unmark an app as being uninstalled. While marked, the warm-pool
   *  refill (scheduleRefill + reconciler top-up) is suppressed so nothing
   *  respawns while we're killing every instance. */
  markUninstalling(appId: string, on: boolean): void {
    if (on) this.uninstalling.add(appId);
    else    this.uninstalling.delete(appId);
  }

  /**
   * Kill EVERY instance of an app (running, paused, warm-pool) and sweep any
   * stray sibling containers, so nothing survives an uninstall. Callers should
   * `markUninstalling(appId, true)` first (suppresses refill) and unmark after
   * the app is removed/deregistered.
   */
  async killAllForApp(appId: string): Promise<void> {
    // 1. Graceful stop of all tracked instances (parallel; includes pool).
    try { await this.stopAll(appId); } catch { /* fall through to force */ }
    // 2. Force-kill any survivors still tracked.
    for (const inst of this.getInstancesByApp(appId)) {
      try { this.forceKill(inst.instanceId); } catch { /* ignore */ }
    }
    // 3. Belt-and-braces: remove any container the host still has for this app
    //    (untracked survivors — adoption-skipped, lost across restarts, etc.).
    for (const m of this.modulesWith('adoption')) {
      try { await m.adoption.removeAllOf(appId); }
      catch (err) { console.warn(`[AppManager] ${m.descriptor.id} sweep for ${appId} failed: ${(err as Error).message}`); }
    }
  }

  /**
   * Force-kill an instance with SIGKILL — bypasses lifecycle hooks.
   * Use only when graceful stop fails or for emergency intervention from the process manager.
   */
  forceKill(instanceId: string): void {
    const inst = this.instances.get(instanceId);
    if (!inst) return;
    if (!inst.sandbox) {
      // Refused before it had a runtime (resolveRuntime): nothing runs, only the record goes.
      this.instances.delete(instanceId);
      this.instanceHomes.delete(instanceId);
      this.instanceInfra?.delete(instanceId);
      this.fsm.delete(instanceId);
      return;
    }
    const appId = inst.appId;
    const port = this.runnerOf(instanceId).getPort(instanceId);
    this.providers.unregisterInstance(inst, this.registry.getById(appId));
    this.interfaces.unregisterInstance(inst);
    this.purgeActivitiesOfInstance(instanceId);
    // A force-kill runs no lifecycle hooks, so this is the only chance to
    // detach mounts before the instance record is dropped.
    this.mounts.forget(instanceId);
    this.tokens.forgetInstance(instanceId);
    this.osSidecars.forget(instanceId);
    this.portExpose.removeAll(instanceId);
    this.sidecarParking.unpark(instanceId); // a kill keeps nothing
    const killed = this.runnerOf(instanceId).forceKill(instanceId);
    if (port) this.releasePort(port, instanceId);
    if (killed) {
      this.fsm.set(instanceId, 'destroyed');
      OsEventBus.emit('app:stateChanged', { instanceId, appId, state: 'destroyed', port: null });
      this.noteRespawn();
    }
    this.runnerOf(instanceId).clearToolsDir(instanceId);
    this.runnerOf(instanceId).clearMountRoot?.(instanceId);
    clearBuildSnapshot(this.dataDir, instanceId);
    this.releaseHostSlot(appId, instanceId);
    this.instances.delete(instanceId);
    this.instanceHomes.delete(instanceId);
    this.instanceInfra?.delete(instanceId);
    this.fsm.delete(instanceId);
    this.nextActivityNum.delete(instanceId);
    this.noteRespawn();
  }

  async pause(instanceId: string): Promise<void> {
    if (this.fsm.get(instanceId) !== 'resumed') return;
    const inst = this.instances.get(instanceId);
    if (!inst) return;
    const port = this.runnerOf(instanceId).getPort(instanceId);
    this.transition(instanceId, inst.appId, 'pausing', port);
    await this.runnerOf(instanceId).callLifecycle(instanceId, 'onPause').catch(() => undefined);
    this.transition(instanceId, inst.appId, 'paused', port);
  }

  async resume(instanceId: string): Promise<void> {
    const state = this.fsm.get(instanceId);
    if (state !== 'paused' && state !== 'stopped') return;
    const inst = this.instances.get(instanceId);
    if (!inst) return;
    const port = this.runnerOf(instanceId).getPort(instanceId);
    this.transition(instanceId, inst.appId, 'resuming', port);
    await this.runnerOf(instanceId).callLifecycle(instanceId, 'onResume').catch(() => undefined);
    this.transition(instanceId, inst.appId, 'resumed', port);
  }

  getInstance(instanceId: string): AppInstance | undefined {
    return this.instances.get(instanceId);
  }

  /** Filesystem root where every app lives. Forwarded from AppRegistry. */
  getAppsDir(): string {
    return this.registry.getAppsDir();
  }

  /** All three scope definitions. Used by NexusManager singleton. */
  /** The root dataDir (`/data`): scopes, mounts and patch workspaces live under it. */
  get rootDataDir(): string { return this.dataDir; }

  /** Who may change the active copy's source (nexus/AppSource.ts). Null: not installed. */
  sourceModeOf(appId: string): SourceModeInfo | null {
    const manifest = this.registry.getById(appId);
    if (!manifest) return null;
    return effectiveSourceMode(this.scopeRegistry.getById(manifest.scopeId), manifest);
  }

  /** Where the active copy of an app came from (its scope's install record); null for a copy Nexus did not install. */
  installOriginOf(appId: string): InstallOrigin | null {
    const manifest = this.registry.getById(appId);
    if (!manifest) return null;
    try {
      const r = JSON.parse(readFileSync(installRecordPath(this.scopeRegistry.getById(manifest.scopeId).dataDir, appId), 'utf-8')) as Record<string, unknown>;
      const str = (k: string) => (typeof r[k] === 'string' && r[k] ? { [k]: r[k] as string } : {});
      return { id: appId, ...str('source'), ...str('ref'), ...str('sourceName'), ...str('remoteId') };
    } catch { return null; }
  }

  /**
   * The registry credential to pull `image` with on behalf of an installed
   * app, as an opaque short-lived handle (nexus resolvePullCredential), for
   * whichever runtime pulls it (SidecarManager today). Null: pull anonymously.
   */
  pullCredentialFor(appId: string, image: string): Promise<PullCredential | null> {
    // The resolver is nexus's, handed in by the composition root (D97: Execution does not import nexus).
    if (!this.pullCredential) return Promise.resolve(null);
    return this.pullCredential(this.installOriginOf(appId), image, (key) => new ContextStore(this.dataDir).get(key));
  }

  getScopeDefinitions(): ScopeDefinition[] {
    return this.scopeRegistry.getAll();
  }

  /** The ScopeRegistry instance — used by shell API endpoints. */
  getScopeRegistry(): ScopeRegistry {
    return this.scopeRegistry;
  }

  /** Per-instance data dir root. Mirror of the constructor arg. */
  getDataDir(): string {
    return this.dataDir;
  }

  /**
   * Resolve the upstream URL the shell should hit for a given instance.
   * PRoot instances live in the shell's network namespace → host is
   * '127.0.0.1'. Container instances are on the shared docker network →
   * host is the container's name (e.g. 'aura-com.aura.counter-3'); a System
   * Terminal's servers listen only on its private network (D58) → host is its
   * address there.
   *
   * Used by the WS proxy + HTTP proxy. Returns null if the instance has
   * already exited or never existed.
   */
  getUpstreamUrl(instanceId: string): { host: string; port: number } | null {
    if (!this.instances.get(instanceId)?.sandbox) return null;
    const runner = this.runnerOf(instanceId);
    const host   = runner.getHost(instanceId);
    const port   = runner.getPort(instanceId);
    if (host == null || port == null) return null;
    return { host, port };
  }

  /**
   * Every network address of the instance's sandbox (D28 network identity):
   * a container's addresses on all its networks, so the shell recognises a
   * Terminal on its private network too (D58). Empty for PRoot instances and
   * unknown ones.
   */
  getInstanceAddresses(instanceId: string): string[] {
    return this.runnerOf(instanceId).addresses?.(instanceId) ?? [];
  }

  /**
   * D89 B4: the shell's relay claim for one call it forwards to this
   * instance's server (`x-aura-relay`, app-hosts/relayClaim.ts), signed with
   * the key of the instance's current start. Null when the instance is not
   * running or its start has no lifecycle token (the receiver then reports
   * the claim missing).
   */
  /**
   * The relay claim header of a call the shell makes on its own behalf (pool
   * warm-up, the reconciler's identity probe) to a session host, which
   * answers the shell only with one (D89 B4 strict, stream T). Empty for
   * every other app.
   */
  private ownRelayHeaders(appId: string, instanceId: string, method: string, path: string): Record<string, string> {
    if (!isUserEnvironment({ appId })) return {};
    const claim = this.relayClaim(instanceId, { method, path, caller: 'system' });
    return claim ? { [RELAY_CLAIM_HEADER]: claim } : {};
  }

  relayClaim(instanceId: string, call: { method: string; path: string; userId?: string; sid?: string; caller?: string }): string | null {
    if (!this.instances.get(instanceId)?.sandbox) return null;
    let key: Buffer | null = null;
    try { key = this.runnerOf(instanceId).relayKey?.(instanceId) ?? null; } catch { key = null; }
    if (!key) return null;
    return signRelayClaim(key, {
      i: instanceId, m: call.method, p: call.path,
      ...(call.userId ? { u: call.userId } : {}), ...(call.sid ? { sid: call.sid } : {}), ...(call.caller ? { c: call.caller } : {}),
    });
  }

  /**
   * Interfaces, with `upstream` filled in. Lives here rather than in the
   * registry because only AppManager knows the runners — the registry stays a
   * pure projection with no transport knowledge.
   */
  listInterfaces(filter?: Parameters<InterfaceRegistry['list']>[0]): InterfaceView[] {
    return this.interfaces.list(filter).map((v) => this.withUpstream(v));
  }

  /** Single best provider for a ref, `upstream` included. */
  resolveInterface(ref: Parameters<InterfaceRegistry['resolve']>[0]): InterfaceView | null {
    const view = this.interfaces.resolve(ref);
    return view ? this.withUpstream(view) : null;
  }

  private withUpstream(view: InterfaceView): InterfaceView {
    if (view.status !== 'live' || !view.instanceId) return view;
    return { ...view, upstream: this.getUpstreamUrl?.(view.instanceId) ?? null };
  }

  getInstancesByApp(appId: string): AppInstance[] {
    return Array.from(this.instances.values()).filter((i) => i.appId === appId);
  }

  getAllInstances(): AppInstance[] {
    return Array.from(this.instances.values());
  }

  /**
   * Run `argv` inside the sandbox of one of the app's running instances
   * (SandboxRunner.exec) — the app's own tools, HOME and logins. Pool warmers
   * are skipped: they belong to no user yet. Rejects when no instance is
   * running or its runner cannot exec.
   */
  async execInApp(appId: string, argv: string[], opts?: SandboxExecOpts): Promise<{ instanceId: string; stdout: string; stderr: string }> {
    const inst = this.getInstancesByApp(appId).find((i) => !i.inPool && this.runnerOf(i.instanceId).isRunning(i.instanceId));
    if (!inst) throw new Error(`${appId} has no running instance`);
    const runner = this.runnerOf(inst.instanceId);
    if (!runner.exec) throw new Error(`${inst.instanceId}: its sandbox cannot run commands`);
    return { instanceId: inst.instanceId, ...await runner.exec(inst.instanceId, argv, opts) };
  }

  // ----- Activity API -----

  /**
   * Open a new activity on an existing instance (Android-style: one app process,
   * many UI screens). The OS allocates the activityId and may pass optional launch
   * `data` to the app's `onActivityCreate` hook; the app can return an initial
   * `path` (where the iframe should land) and `title`.
   *
   * Apps without the hook get activities transparently (default path `/`).
   */
  async openActivity(
    instanceId: string,
    data?: Record<string, unknown>,
    opts?: { stackParent?: string; restore?: ActivityRestoreSeed; flight?: Partial<FlightState>; path?: string; userId?: string },
  ): Promise<AppActivity> {
    // No `intent` in opts ⇒ never declined/window-less, so always an activity.
    return (await this.openActivityAndReport(instanceId, data, opts)).activity as AppActivity;
  }

  /**
   * `openActivity` plus whether the app answered `onActivityCreate`
   * (`startIntent` reports that as `intentDelivered`). `opts.intent` is set
   * only for intent launches and is forwarded as the additive `intent` field.
   */
  private async openActivityAndReport(
    instanceId: string,
    data?: Record<string, unknown>,
    opts?: { stackParent?: string; intent?: Intent; restore?: ActivityRestoreSeed; flight?: Partial<FlightState>; path?: string; userId?: string },
  ): Promise<{ activity: AppActivity; hookAnswered: boolean; rejected?: undefined; result?: Record<string, unknown> }
    | { activity: null; hookAnswered: true; rejected?: IntentRejection; result?: Record<string, unknown> }> {
    const inst = this.instances.get(instanceId);
    if (!inst) throw new Error(`Instance not found: ${instanceId}`);
    const manifest = this.registry.getById(inst.appId);
    if (!manifest) throw new Error(`Manifest gone for ${inst.appId}`);
    // Services are headless by contract — refusing openActivity here is the
    // same invariant the Zod refinement enforces at manifest load (service ⇒
    // activityMode='none'). The error message is callable-friendly: callers
    // up the stack translate `service instances` to HTTP 409.
    if (manifest.componentType === 'service') {
      throw new Error(`service instances do not host activities (app=${inst.appId})`);
    }
    if (manifest.activityMode !== 'multi') {
      throw new Error(`App ${inst.appId} does not support activities (activityMode='${manifest.activityMode}')`);
    }
    // Defensive auto-claim: opening an activity on a pool member is an
    // implicit hand-off. Without this flip the Process Manager would hide
    // the parent (inPool filter) and the activity would appear orphaned.
    // Also schedules a refill so the pool stays at target size.
    if (inst.inPool) {
      // Finding A: the same identity rule as claimFromPool; a misfit is replaced, never handed out.
      if (!this.poolMemberFits(inst, await this.poolClaimIdentity(inst.appId, opts?.userId))) {
        this.recycleStalePoolMember(inst.instanceId, 'does not run as this user\'s identity');
        throw new Error(`${inst.instanceId} is a warm-pool member of another identity: not handed out (start ${inst.appId} again)`);
      }
      if (!inst.inPool) throw new Error(`${inst.instanceId} was just claimed by someone else`);
      inst.inPool = false;
      inst.owner = opts?.userId ?? DEFAULT_OWNER_ID;
      this.savePoolIds();
      this.providers.registerInstance(inst, manifest);
      this.interfaces.registerInstance(inst, manifest);
      OsEventBus.emit('app:stateChanged', { instanceId: inst.instanceId, appId: inst.appId, state: inst.state, port: inst.port });
      this.noteRespawn();
      console.log(`[AppManager] pool: auto-claimed ${inst.instanceId} (activity open on pool member)`);
      this.scheduleRefill(inst.appId);
      await this.notifyAssigned(inst);
    }
    // A flight is asked for explicitly (opts.flight) or comes back as one
    // after an OS restart. Flights have their own cap and don't count
    // against maxActivitiesPerInstance (an app's popup is not a window).
    const flightReq = opts?.flight ?? (opts?.restore?.presentation === 'flight' ? opts.restore.flight ?? {} : undefined);
    if (flightReq) this.assertMayFly(inst.appId, manifest);
    if (
      !flightReq &&
      manifest.maxActivitiesPerInstance > 0 &&
      this.getActivitiesByInstance(instanceId).filter((a) => a.presentation !== 'flight').length >= manifest.maxActivitiesPerInstance
    ) {
      throw new Error(`Instance ${instanceId} reached maxActivitiesPerInstance=${manifest.maxActivitiesPerInstance}`);
    }

    const restore = opts?.restore;
    const activityId = this.allocateActivityId(instanceId, restore?.activityId);
    const now = new Date();

    // Optional notification to the app. 404 / errors are silently ignored.
    // `restore` (desktop session restore after an OS restart) carries the
    // activity's previous id and the state the app saved for it.
    const forUser = hookUser(this.instances, instanceId, opts?.userId);
    const result = await this.runnerOf(instanceId).callOptionalLifecycle(instanceId, 'onActivityCreate', {
      activityId,
      data,
      ...(forUser ? { userId: forUser } : {}),
      ...(opts?.intent ? { intent: intentPayload(opts.intent) } : {}),
      ...(restore ? { restore: { previousActivityId: restore.previousActivityId, state: restore.savedState ?? null } } : {}),
      ...(flightReq ? { presentation: 'flight' } : {}),
    });
    // Only an INTENT launch may be declined or handled window-less: a plain
    // openActivity (launcher, "+ new window") always gets its window.
    if (opts?.intent) {
      const rejection = parseIntentRejection(result);
      if (rejection) return { activity: null, hookAnswered: true, rejected: rejection };
      if (result && typeof result === 'object' && (result as { noActivity?: unknown }).noActivity === true) {
        const handled = replyResult(result);
        return { activity: null, hookAnswered: true, ...(handled ? { result: handled } : {}) };
      }
    }
    const handled = opts?.intent ? replyResult(result) : null;
    // The caller's start path (e.g. a flight's own page); the app's hook wins.
    let path = typeof opts?.path === 'string' && opts.path ? (opts.path.startsWith('/') ? opts.path : `/${opts.path}`) : '/';
    let title: string | undefined;
    let metadata: Record<string, unknown> | undefined;
    let minimizable = false;
    // Breadcrumb mode mirrors the `minimizable` pattern — app declares it
    // per-activity via the lifecycle return. Default 'os' = OS chrome shows
    // the trail; apps that want to render their own (or no) header set 'off'.
    let breadcrumb: 'os' | 'off' = 'os';
    if (result && typeof result === 'object' && !Array.isArray(result)) {
      const obj = result as { path?: unknown; title?: unknown; metadata?: unknown; minimizable?: unknown; breadcrumb?: unknown };
      if (typeof obj.path === 'string' && obj.path.length > 0) path = obj.path;
      if (typeof obj.title === 'string') title = obj.title;
      if (obj.metadata && typeof obj.metadata === 'object') metadata = obj.metadata as Record<string, unknown>;
      if (obj.minimizable === true) minimizable = true;
      if (obj.breadcrumb === 'off' || obj.breadcrumb === 'os') breadcrumb = obj.breadcrumb;
    }
    // Even if the app declares minimizable=true, the OS only honors it for
    // apps that keep running with no visible windows. Otherwise minimizing
    // would orphan an activity onto a backend that's about to auto-stop.
    if (minimizable && !manifest.backgroundService) {
      minimizable = false;
    }
    // A restored activity comes back where it was. The app's own answer wins
    // for metadata (it knows its restored state best); location, title,
    // history and breadcrumb are the OS's record of the activity.
    if (restore) {
      if (typeof restore.path === 'string' && restore.path) path = restore.path;
      if (typeof restore.title === 'string') title = restore.title;
      if (restore.breadcrumb === 'os' || restore.breadcrumb === 'off') breadcrumb = restore.breadcrumb;
      if (metadata === undefined && restore.metadata) metadata = restore.metadata;
    }

    // Stack parent is validated: must belong to the same instance — cross-
    // instance back-stacks are deferred until we add Android-style task
    // affinity. Silently drop a bogus parent rather than throwing — the
    // caller (proxy or intent dispatcher) probably has a stale id.
    let stackParent: string | undefined;
    if (opts?.stackParent) {
      const parent = this.activities.get(opts.stackParent);
      if (parent && parent.parentInstanceId === instanceId) {
        stackParent = opts.stackParent;
      }
    }

    // A preview's window says so (`aura dev patch preview`).
    if (inst.preview) title = previewTitle(title, manifest.name);
    const activity: AppActivity = {
      activityId,
      parentInstanceId: instanceId,
      appId: inst.appId,
      path,
      createdAt: now,
      lastTransitionAt: now,
      taskId: instanceId,
      breadcrumb,
      ...(title       !== undefined ? { title }       : {}),
      ...(metadata    !== undefined ? { metadata }    : {}),
      ...(minimizable ?               { minimizable: true } : {}),
      ...(stackParent ?               { stackParentId: stackParent } : {}),
      ...(restore?.history?.length ?  { history: restore.history.map((h) => ({ ...h })) } : {}),
      ...(restore && restore.savedState !== undefined && restore.savedState !== null ? { savedState: restore.savedState } : {}),
      ...(flightReq ? { presentation: 'flight' as const, flight: normalizeFlight(flightReq, manifest.flight) } : {}),
    };
    this.activities.set(activityId, activity);
    OsEventBus.emit('activity:opened', {
      activityId,
      parentInstanceId: instanceId,
      appId: inst.appId,
      path,
      ...(title !== undefined ? { title } : {}),
      ...(minimizable ?         { minimizable: true } : {}),
      ...(stackParent ?         { stackParentId: stackParent } : {}),
      ...(restore ?             { restored: true } : {}),
      ...(activity.flight ?     { presentation: 'flight' as const, flight: cloneFlight(activity.flight) } : {}),
    });
    return { activity, hookAnswered: result !== null && result !== undefined, ...(handled ? { result: handled } : {}) };
  }

  /**
   * Android-style back navigation. Resolution order:
   *
   *   1. **In-activity history non-empty** → pop the top URL off
   *      `activity.history` and emit `activity:navigated { fromHistory:
   *      true }`. The iframe stays mounted; only its `src` changes. This
   *      is the canonical "navigate" launch mode, populated by
   *      `navigateActivity()`.
   *   2. **`stackParentId` set** → close this activity, refocus the
   *      parent. Original Android-stack semantics for activities that
   *      were launched on top of another.
   *   3. **Otherwise** → plain `closeActivity` (no auto-focus). Apps
   *      that want different Back semantics intercept earlier via
   *      `osClient.nav.onBack` (SDK), or the shell's `aura.nav.back`
   *      chain falls through to Nav mode.
   *
   * Idempotent: unknown activityId is a no-op.
   */
  async goBack(activityId: string): Promise<void> {
    const activity = this.activities.get(activityId);
    if (!activity) return;

    // 1) In-activity history pop. Update path AND title together so the
    //    OS chrome shows the right crumb after the pop. The popped entry's
    //    title becomes the new `activity.title` so the breadcrumb trail is
    //    a coherent walk backwards through the stack.
    if (activity.history && activity.history.length > 0) {
      const previous = activity.history[activity.history.length - 1]!;
      activity.history.pop();
      activity.path = previous.path;
      activity.title = previous.title;
      activity.lastTransitionAt = new Date();
      OsEventBus.emit('activity:navigated', {
        activityId:       activity.activityId,
        parentInstanceId: activity.parentInstanceId,
        appId:            activity.appId,
        path:             activity.path,
        history:          [...activity.history],
        breadcrumb:       activity.breadcrumb ?? 'os',
        fromHistory:      true,
        ...(activity.title !== undefined ? { title: activity.title } : {}),
      });
      return;
    }

    // 2) Stacked activity → close + refocus parent (original behavior).
    const parentToFocus = activity.stackParentId ?? null;
    await this.closeActivity(activityId);
    if (parentToFocus && this.activities.has(parentToFocus)) {
      const parent = this.activities.get(parentToFocus)!;
      OsEventBus.emit('activity:focus', {
        activityId: parent.activityId,
        parentInstanceId: parent.parentInstanceId,
        appId: parent.appId,
      });
    }
  }

  /**
   * "Navigate" launch mode — change the activity's iframe path in place.
   *
   * Modes:
   *   • `pushHistory: true` (default) — push the OLD path onto
   *     `activity.history` so OS Back returns to it.
   *   • `pushHistory: false` — replace the URL without recording the
   *     old one (use for redirects, error pages, anything where the
   *     prior step shouldn't be reachable via Back).
   *
   * The shell listens for `activity:navigated` and updates the existing
   * slot's iframe `src` + title without remounting — switching panels in
   * a single-activity app like Settings becomes a same-iframe transition
   * rather than a new layout slot.
   *
   * Returns true on success, false when the activity id is unknown.
   */
  navigateActivity(
    activityId: string,
    path: string,
    opts?: { title?: string; pushHistory?: boolean },
  ): boolean {
    const activity = this.activities.get(activityId);
    if (!activity) return false;
    const pushHistory = opts?.pushHistory !== false;
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    if (pushHistory && normalizedPath !== activity.path) {
      // Snapshot the OLD path+title onto history so the breadcrumb trail can
      // re-label that prior step when rendered. Apps that omit title on
      // navigate just leave the prior entry's title undefined — the OS
      // chrome falls back to the path tail in that case.
      const entry: { path: string; title?: string } = { path: activity.path };
      if (activity.title !== undefined) entry.title = activity.title;
      activity.history = [...(activity.history ?? []), entry];
    }
    activity.path = normalizedPath;
    if (opts?.title !== undefined) {
      // A preview's window stays marked "Preview" (Track P).
      const inst = this.instances.get(activity.parentInstanceId);
      activity.title = inst?.preview ? previewTitle(opts.title, this.registry.getById(inst.appId)?.name ?? inst.appId) : opts.title;
    }
    activity.lastTransitionAt = new Date();
    OsEventBus.emit('activity:navigated', {
      activityId:       activity.activityId,
      parentInstanceId: activity.parentInstanceId,
      appId:            activity.appId,
      path:             activity.path,
      history:          [...(activity.history ?? [])],
      breadcrumb:       activity.breadcrumb ?? 'os',
      fromHistory:      false,
      ...(activity.title !== undefined ? { title: activity.title } : {}),
    });
    return true;
  }

  /**
   * Breadcrumb jump: the history entry at `index` becomes the current path;
   * the entries after it are dropped (D97 A2: the route calls this, the
   * kernel emits `activity:navigated`). An index past the history is a
   * no-op (click spam); an unknown activity is null.
   */
  navigateBackTo(activityId: string, index: number): { ok: true; noop?: 'index-past-history'; historyLength: number } | null {
    const activity = this.activities.get(activityId);
    if (!activity) return null;
    const history = activity.history ?? [];
    if (index >= history.length) return { ok: true, noop: 'index-past-history', historyLength: history.length };
    const target = history[index]!;
    activity.history = history.slice(0, index);
    activity.path = target.path;
    activity.title = target.title;
    activity.lastTransitionAt = new Date();
    OsEventBus.emit('activity:navigated', {
      activityId:       activity.activityId,
      parentInstanceId: activity.parentInstanceId,
      appId:            activity.appId,
      path:             target.path,
      history:          [...activity.history],
      breadcrumb:       activity.breadcrumb ?? 'os',
      fromHistory:      true,
      ...(target.title !== undefined ? { title: target.title } : {}),
    });
    return { ok: true, historyLength: activity.history.length };
  }

  /**
   * Runtime toggle for the OS-rendered breadcrumb chrome. Apps call this
   * via `osClient.activity.setBreadcrumb('off')` when they decide to take
   * over rendering (or back on with `'os'`). The chrome reacts to the
   * `activity:breadcrumbChanged` event without a navigation occurring.
   *
   * Returns true on success, false when the activity id is unknown.
   */
  setActivityBreadcrumb(activityId: string, mode: 'os' | 'off'): boolean {
    const activity = this.activities.get(activityId);
    if (!activity) return false;
    if (activity.breadcrumb === mode) return true;
    activity.breadcrumb = mode;
    activity.lastTransitionAt = new Date();
    OsEventBus.emit('activity:breadcrumbChanged', {
      activityId:       activity.activityId,
      parentInstanceId: activity.parentInstanceId,
      appId:            activity.appId,
      breadcrumb:       mode,
    });
    return true;
  }

  // ─── Free-flight activities ───────────────────────────────────────────

  /** Throws unless the app declares `system.overlay` and is below its flight cap. */
  private assertMayFly(appId: string, manifest: AppManifest, except?: string): void {
    if (!manifest.permissions.includes('system.overlay')) {
      throw new Error(`App ${appId} may not open flights (needs the system.overlay permission)`);
    }
    const max = manifest.flight?.maxPerApp ?? 1;
    const live = this.getActivitiesByApp(appId).filter((a) => a.presentation === 'flight' && a.activityId !== except).length;
    if (live >= max) throw new Error(`App ${appId} reached its flight limit (flight.maxPerApp=${max})`);
  }

  private emitFlight(a: AppActivity, change: 'update' | 'land' | 'takeoff' | 'notice', by?: string): void {
    OsEventBus.emit('activity:flightChanged', {
      activityId: a.activityId,
      parentInstanceId: a.parentInstanceId,
      appId: a.appId,
      path: a.path,
      presentation: a.presentation === 'flight' ? 'flight' : 'window',
      change,
      ...(a.flight ? { flight: cloneFlight(a.flight) } : {}),
      ...(a.title !== undefined ? { title: a.title } : {}),
      ...(by ? { by } : {}),
    });
  }

  /**
   * Move / perch / re-label a flight. Returns the new state, or null when the
   * activity is unknown or not a flight. Throws on invalid input.
   */
  updateFlight(activityId: string, patch: FlightPatch, by?: string): FlightState | null {
    const a = this.activities.get(activityId);
    if (!a || a.presentation !== 'flight' || !a.flight) return null;
    const f = a.flight;
    if (patch.rect !== undefined) f.rect = patch.rect === null ? null : cleanRect(patch.rect);
    // `perch` is the compatibility alias of anchor + folded.
    if (patch.perch !== undefined) {
      if (patch.perch === null) f.folded = false;
      else { f.anchor = cleanPerch(patch.perch); f.folded = true; }
    }
    if (patch.anchor !== undefined) f.anchor = cleanPerch(patch.anchor);
    if (patch.folded !== undefined) f.folded = patch.folded === true;
    // Opening it (from its tab, or docking/floating open) acknowledges a notice that allows it.
    if (patchOpensFlight(patch) && noticeClearsOnOpen(f.notice)) delete f.notice;
    if (patch.mode !== undefined) {
      const allowed = f.modes ?? FLIGHT_MODES;
      if (!allowed.includes(patch.mode)) throw new Error(`flight: mode '${String(patch.mode)}' is not one of ${allowed.join(', ')}`);
      // Docking (free → edge) keeps `anchor`: the drawer opens where the
      // badge was put last, whichever mode it was moved in.
      f.mode = patch.mode;
    }
    if (f.mode === 'edge') f.edgeAnchor = { ...f.anchor };
    if (patch.edgeSize !== undefined) f.edgeSize = cleanEdgeSize({ ...f.edgeSize, ...patch.edgeSize });
    f.perch = f.folded ? { ...f.anchor } : null;
    if (patch.badge !== undefined) {
      if (patch.badge === null) delete f.badge; else f.badge = cleanBadge(patch.badge);
    }
    if (patch.actions !== undefined) {
      if (patch.actions === null) delete f.actions; else f.actions = cleanActions(patch.actions);
    }
    if (patch.minSize !== undefined) {
      if (patch.minSize === null) delete f.minSize; else f.minSize = cleanSize(patch.minSize);
    }
    if (typeof patch.title === 'string') a.title = patch.title.slice(0, 200);
    a.lastTransitionAt = new Date();
    this.emitFlight(a, 'update', by);
    return cloneFlight(f);
  }

  /**
   * Ask for attention on a flight's tab — flight-only, separate from the
   * notification API. Replaces the previous notice; `null` clears. Each call
   * stamps `at`, so the shell blinks again. Returns the new state, or null
   * when the activity is not a flight. Throws on invalid input.
   */
  notifyFlight(activityId: string, notice: FlightNotice | null, by?: string): FlightState | null {
    const a = this.activities.get(activityId);
    if (!a || a.presentation !== 'flight' || !a.flight) return null;
    if (notice === null) delete a.flight.notice; else a.flight.notice = cleanNotice(notice, Date.now());
    a.lastTransitionAt = new Date();
    this.emitFlight(a, 'notice', by);
    return cloneFlight(a.flight);
  }

  /** Flight → normal window (the shell adds it to the active workspace). */
  landFlight(activityId: string, by?: string): boolean {
    const a = this.activities.get(activityId);
    if (!a || a.presentation !== 'flight') return false;
    a.presentation = 'window';
    a.lastTransitionAt = new Date();
    this.emitFlight(a, 'land', by);
    // Geometry is the window layout's business from here on.
    delete a.flight;
    return true;
  }

  /** Window → flight, starting at `init.rect` (the window's current rect). */
  takeOffActivity(activityId: string, init: Partial<FlightState> = {}, by?: string): FlightState {
    const a = this.activities.get(activityId);
    if (!a) throw new Error(`Activity not found: ${activityId}`);
    if (a.presentation === 'flight' && a.flight) return cloneFlight(a.flight);
    const manifest = this.registry.getById(a.appId);
    if (!manifest) throw new Error(`Manifest gone for ${a.appId}`);
    this.assertMayFly(a.appId, manifest, activityId);
    a.presentation = 'flight';
    // A window takes off as a free flight at its own rect (when the app allows free).
    a.flight = normalizeFlight({ mode: 'free', ...init }, manifest.flight);
    a.lastTransitionAt = new Date();
    this.emitFlight(a, 'takeoff', by);
    return cloneFlight(a.flight);
  }

  getFlights(): AppActivity[] {
    return this.getAllActivities().filter((a) => a.presentation === 'flight');
  }

  /**
   * Close a single activity. If it was the last activity of its parent
   * AND the manifest does not declare `backgroundService`, the parent instance
   * is also stopped (Auto-Stop). The result says whether it was the last one
   * and whether the instance keeps running: for a background process the
   * shell may then ask the user whether to stop it (D101).
   */
  async closeActivity(activityId: string): Promise<ActivityCloseResult> {
    const activity = this.activities.get(activityId);
    if (!activity) {
      return { closed: false, activityId, parentInstanceId: null, appId: null, lastOfInstance: false, instanceStopped: false, instanceRunning: false };
    }
    const { parentInstanceId, appId } = activity;

    await this.runnerOf(parentInstanceId).callOptionalLifecycle(parentInstanceId, `onActivityDestroy/${encodeURIComponent(activityId)}`);

    this.activities.delete(activityId);
    OsEventBus.emit('activity:closed', { activityId, parentInstanceId, appId });

    // Auto-Stop: last activity closed and instance is not a background service
    const manifest = this.registry.getById(appId);
    const lastOfInstance = this.getActivitiesByInstance(parentInstanceId).length === 0;
    let instanceStopped = false;
    if (
      manifest &&
      !manifest.backgroundService &&
      lastOfInstance &&
      this.runnerOf(parentInstanceId).isRunning(parentInstanceId)
    ) {
      await this.stop(parentInstanceId);
      instanceStopped = true;
    }
    return {
      closed: true, activityId, parentInstanceId, appId, lastOfInstance, instanceStopped,
      instanceRunning: !instanceStopped && this.runnerOf(parentInstanceId).isRunning(parentInstanceId),
    };
  }

  /**
   * Next activity id for an instance. Seeded past every id the instance
   * already has, so an adopted instance (counter lost with the old shell)
   * never mints an id that is still in use. `preferred` (desktop restore)
   * is taken when it belongs to this instance and is free.
   */
  private allocateActivityId(instanceId: string, preferred?: string): string {
    const prefix = `${instanceId}#a`;
    let max = this.nextActivityNum.get(instanceId) ?? 0;
    for (const id of this.activities.keys()) {
      if (!id.startsWith(prefix)) continue;
      const n = Number(id.slice(prefix.length));
      if (Number.isInteger(n) && n > max) max = n;
    }
    if (preferred && preferred.startsWith(prefix) && !this.activities.has(preferred)) {
      const n = Number(preferred.slice(prefix.length));
      if (Number.isInteger(n) && n > 0) {
        this.nextActivityNum.set(instanceId, Math.max(max, n));
        return preferred;
      }
    }
    this.nextActivityNum.set(instanceId, max + 1);
    return `${prefix}${max + 1}`;
  }

  /**
   * Store the app-defined state of an activity (`savedState`). `null` clears
   * it. Throws on an unknown activity or state larger than the limit.
   */
  setActivityState(activityId: string, state: unknown): void {
    const activity = this.activities.get(activityId);
    if (!activity) throw new Error(`Activity not found: ${activityId}`);
    if (state === null || state === undefined) {
      delete activity.savedState;
    } else {
      const json = JSON.stringify(state);
      if (json === undefined) throw new Error('state must be JSON');
      if (Buffer.byteLength(json) > ACTIVITY_STATE_MAX_BYTES) {
        throw new Error(`state is larger than ${ACTIVITY_STATE_MAX_BYTES / 1024} KB`);
      }
      activity.savedState = JSON.parse(json);
    }
    OsEventBus.emit('activity:stateSaved', {
      activityId, parentInstanceId: activity.parentInstanceId, appId: activity.appId,
    });
  }

  /**
   * Before a planned restart: ask every instance with activities for their
   * state (optional `onSaveState` hook, `{ activityIds }` →
   * `{ states: { [activityId]: json } }`) and store what comes back as
   * `savedState`. All instances in parallel, each bounded by `timeoutMs`; an
   * app without the hook (404) or a slow one just keeps its last saved state.
   */
  async collectActivityStates(timeoutMs = 2_000): Promise<{ asked: number; saved: number }> {
    const byInstance = new Map<string, string[]>();
    for (const a of this.activities.values()) {
      const list = byInstance.get(a.parentInstanceId) ?? [];
      list.push(a.activityId);
      byInstance.set(a.parentInstanceId, list);
    }
    let saved = 0;
    await Promise.all([...byInstance].map(async ([instanceId, activityIds]) => {
      const call = this.runnerOf(instanceId).callOptionalLifecycle(instanceId, 'onSaveState', { activityIds })
        .catch(() => null);
      const reply = await Promise.race([call, new Promise<null>((r) => setTimeout(() => r(null), timeoutMs))]);
      const states = (reply as { states?: unknown } | null)?.states;
      if (!states || typeof states !== 'object') return;
      for (const [id, state] of Object.entries(states as Record<string, unknown>)) {
        if (!activityIds.includes(id)) continue;
        try { this.setActivityState(id, state); saved++; } catch { /* too large / gone: keep the old one */ }
      }
    }));
    return { asked: byInstance.size, saved };
  }

  getActivity(activityId: string): AppActivity | undefined {
    return this.activities.get(activityId);
  }

  getActivitiesByInstance(instanceId: string): AppActivity[] {
    return Array.from(this.activities.values()).filter((a) => a.parentInstanceId === instanceId);
  }

  getActivitiesByApp(appId: string): AppActivity[] {
    return Array.from(this.activities.values()).filter((a) => a.appId === appId);
  }

  getAllActivities(): AppActivity[] {
    return Array.from(this.activities.values());
  }

  /** Remove all activities of an instance without calling the app — for stop/forceKill. */
  private purgeActivitiesOfInstance(instanceId: string): void {
    for (const activity of this.getActivitiesByInstance(instanceId)) {
      this.activities.delete(activity.activityId);
      OsEventBus.emit('activity:closed', {
        activityId: activity.activityId,
        parentInstanceId: instanceId,
        appId: activity.appId,
      });
    }
  }

  /**
   * Deterministically (re)register a scoped app after a Nexus install/uninstall.
   * The install pipeline lands files into a scope's appsDir via an atomic
   * rename; the chokidar watcher is unreliable for that (dir may not exist at
   * boot, and whole-dir renames don't reliably emit `add`). NexusManager calls
   * this directly (wired via the singleton) so the AppRegistry — the single
   * source of truth for /api/apps, /api/nexus/installed, Settings, and launch —
   * picks up the change immediately instead of depending on fs events.
   */
  reloadScopedApp(appId: string): void {
    this.reloadManifest(appId);
    const installed = this.registry.has(appId);
    // An install/update replaced the app's directory: re-bind every mount of
    // it, or consumers keep seeing the old (trashed) copy.
    if (installed) void this.mounts.rebindTarget(appId);
    OsEventBus.emit(installed ? 'app:installed' : 'app:removed', { appId });
  }

  /**
   * Re-read ONE app's manifest from disk and rebuild every projection derived
   * from it. Emits nothing — for callers that changed a manifest in place (a
   * cap grant, an origin) and have no business claiming the app was installed.
   * Never for a directory that just landed (use `reloadScopedApp`): the app
   * would be registered silently, the watcher's later `add` would no longer
   * count as new, and `app:installed` (its installation) would never come.
   */
  reloadManifest(appId: string): void {
    this.registry.reloadFromDisk(appId);
    this.refreshManifestDerived();
  }

  /**
   * Rebuild everything derived from manifests. One method so the set can never
   * drift again: these were previously refreshed by hand at two call sites,
   * and any route that forgot one left it silently stale.
   */
  private refreshManifestDerived(): void {
    const all = this.registry.getAll();
    this.intents.reload(all);
    keymapRegistry.reloadFromManifests(all);
    this.interfaces.reload(all);
  }

  getManifests(): AppManifest[] {
    return this.registry.getAll();
  }

  getManifest(appId: string): AppManifest | undefined {
    return this.registry.getById(appId);
  }

  /**
   * D108: the manifest the app's authorization reads (permissions, tools,
   * context): its gate-validated effective configuration when it declares
   * setup/profiles and is `ready`, else the manifest itself. A profile's added
   * requests count here only after the setup that approved them is ready
   * (requests never grant before `app.setup.apply`); a blocked app falls back
   * to nothing more than its base declarations, and it does not run.
   */
  effectiveManifest(appId: string): ReturnType<AppRegistry['getById']> {
    const base = this.registry.getById(appId);
    return base && this.setup ? this.setup.manifestView(appId, base) : base;
  }

  /**
   * Whether the copy of `appId` that runs now is the active system-scope
   * installation (D29, D45). Never by the id alone: a same-id copy in another
   * scope (a store install or `aura dev`) is a normal app (Q6, D68).
   */
  isTrustedSystemCopy(appId: string): boolean {
    return this.registry.getById(appId)?.scopeId === 'system';
  }

  /**
   * @deprecated Use getInstance(instanceId) or getInstancesByApp(appId).
   * Backward-compat lookup: tries instanceId match first, then first instance of appId.
   */
  getRecord(idOrInstanceId: string): AppInstance | undefined {
    return this.instances.get(idOrInstanceId) ?? this.getInstancesByApp(idOrInstanceId)[0];
  }

  /** @deprecated Use getInstance(instanceId)?.state. */
  getState(idOrInstanceId: string): AppLifecycleState {
    const inst = this.getRecord(idOrInstanceId);
    return inst?.state ?? 'installed';
  }

  private allocateInstanceId(appId: string, mode: 'single' | 'multi'): string {
    if (mode === 'single') return appId;
    const num = (this.nextInstanceNum.get(appId) ?? 0) + 1;
    this.nextInstanceNum.set(appId, num);
    return `${appId}-${num}`;
  }

  private transition(instanceId: string, appId: string, state: AppLifecycleState, port: number | null, error?: string): void {
    this.fsm.transition(instanceId, state);
    // Back up after a restart/crash: its parked sidecars were adopted by the app.
    if ((state === 'started' || state === 'resumed') && this.sidecarParking.unpark(instanceId)) {
      console.log(`[AppManager] ${instanceId} is back — its parked sidecars stay`);
    }
    this.upsertInstance(instanceId, appId, {
      state,
      port: port ?? this.instances.get(instanceId)?.port ?? null,
    });
    if (error) {
      const inst = this.instances.get(instanceId);
      if (inst) inst.error = error;
    }
    OsEventBus.emit('app:stateChanged', {
      instanceId,
      appId,
      state,
      port: this.instances.get(instanceId)?.port ?? null,
    });
    this.noteRespawn();
  }

  private upsertInstance(instanceId: string, appId: string, patch: Partial<AppInstance>): void {
    const existing = this.instances.get(instanceId) ?? this.defaultInstance(instanceId, appId);
    this.instances.set(instanceId, { ...existing, ...patch, lastTransitionAt: new Date() });
  }

  private defaultInstance(instanceId: string, appId: string): AppInstance {
    return {
      instanceId,
      appId,
      state: this.fsm.get(instanceId),
      pid: null,
      port: null,
      startedAt: null,
      lastTransitionAt: new Date(),
      restartCount: 0,
    };
  }

  // ============================== Reconciler ==============================
  // A 5s heartbeat that converges AppManager state to the OS reality. Without
  // this loop, leaks/crashes/squatters can drift state silently and the proxy
  // ends up routing requests to whoever happens to own the port. Three checks
  // per tick — keep them cheap so we can run them often.

  private startReconciler(): void {
    if (this.reconcileTimer) return;
    this.reconcileTimer = setInterval(() => {
      if (this.reconcileRunning) return;
      this.reconcileRunning = true;
      this.reconcileOnce()
        .catch((err) => console.error('[AppManager] reconcile failed:', err))
        .finally(() => { this.reconcileRunning = false; });
    }, RECONCILE_INTERVAL_MS);
    if (typeof this.reconcileTimer.unref === 'function') this.reconcileTimer.unref();
  }

  private async reconcileOnce(): Promise<void> {
    // 0) The boot scan for surviving containers failed: retry it. Until it
    //    succeeds, syncSidecars and reconcileSurvivors reap nothing.
    if (this.adoptionPending) await this.retryAdoption();
    await this.reapIdlePreviews().catch((err: unknown) => console.warn(`[AppManager] preview reaper failed: ${(err as Error).message}`));
    // 1) Tracked-instance liveness: any pid we believe is alive but isn't
    //    must be flagged error, port released, view dropped.
    //
    //    SKIP instances with pid==null: that's the steady state during
    //    'creating'/'starting' (before spawn() returns and patches the pid in).
    //    Treating "no pid yet" as "process is dead" would kill every instance
    //    in mid-spawn — exactly the regression we hit on first deploy.
    for (const inst of Array.from(this.instances.values())) {
      const pid = inst.pid;
      if (pid != null) {
        // Through the runtime's capability (instanceAlive): a container's pid
        // is a HOST pid, invisible from inside aura-shell, so `process.kill`
        // would false-positive "dead" and force-kill a healthy instance.
        const alive = this.instanceAlive(inst);
        if (!alive && inst.state !== 'error' && inst.state !== 'destroyed' && inst.state !== 'destroying') {
          console.warn(`[AppManager] reconcile: ${inst.instanceId} pid=${pid} is gone — marking error`);
          const releasedPort = inst.port;
          inst.state = 'error';
          inst.port  = null;
          inst.error = 'reconciled: backing process disappeared';
          this.fsm.set(inst.instanceId, 'error');
          if (releasedPort) this.releasePort(releasedPort, inst.instanceId);
          this.providers.unregisterInstance(inst, this.registry.getById(inst.appId));
          this.interfaces.unregisterInstance(inst);
          this.purgeActivitiesOfInstance(inst.instanceId);
          // Also drop the runner-side entry so the ProotRunner doesn't keep a
          // stale ChildProcess reference. If the OS process is somehow still
          // alive (e.g. we mis-diagnosed liveness), this also SIGKILLs the
          // whole group — preferable to leaving a squatter behind.
          try { this.runnerOf(inst.instanceId).forceKill(inst.instanceId); } catch { /* runner may already have evicted it */ }
          OsEventBus.emit('app:stateChanged', { instanceId: inst.instanceId, appId: inst.appId, state: 'error', port: null });
          this.noteRespawn();
          OsEventBus.emit('app:crashed',      { instanceId: inst.instanceId, appId: inst.appId, error: 'reconciled: backing process disappeared' });
        }
      }
      // Drop long-dead instance entries so they don't pollute proxy lookups.
      const age = Date.now() - inst.lastTransitionAt.getTime();
      if ((inst.state === 'error' || inst.state === 'destroyed') && age > ERROR_GRACE_MS) {
        // Covers instances that reached 'error' via the spawn catch and so
        // never passed a normal teardown path.
        this.interfaces.unregisterInstance(inst);
        this.releaseHostSlot(inst.appId, inst.instanceId);
        // A crash (or a failed spawn) never passed destroy: its copy of the build goes with the record.
        clearBuildSnapshot(this.dataDir, inst.instanceId);
        this.instances.delete(inst.instanceId);
        this.instanceHomes.delete(inst.instanceId);
        this.instanceInfra?.delete(inst.instanceId);
        this.fsm.delete(inst.instanceId);
        this.nextActivityNum.delete(inst.instanceId);
      }
    }

    // Force the interface projection back into agreement with the instance
    // table. Principle: the registry is derived state, so a bug in ANY of the
    // register/unregister call sites above must not be able to leave a
    // permanent ghost — at worst it survives one heartbeat.
    const liveForIfaces = new Map(
      [...this.instances].map(([id, inst]) => [id, { instance: inst, manifest: this.registry.getById(inst.appId) }]),
    );
    const ifaceDelta = this.interfaces.reconcile(liveForIfaces);
    if (ifaceDelta.dropped > 0 || ifaceDelta.restored > 0) {
      console.warn(
        `[AppManager] reconcile: interfaces dropped=${ifaceDelta.dropped} restored=${ifaceDelta.restored}`,
      );
    }

    // 2) Orphan reap: any /proc process whose cmdline points at apps/com.aura.*
    //    but whose ancestor chain doesn't reach a tracked proot pid is a
    //    squatter — SIGKILL it. Runs unconditionally (including when trackedPids
    //    is empty) so a fresh AppManager wipes any zombies from a previous
    //    generation. Only cmdlines matching apps/com.aura.* qualify, so a user
    //    debugging inside `aura exec inst` won't be killed.
    //
    //    IMPORTANT: include ProotRunner's in-flight PIDs too. During spawn(),
    //    waitHealthy can poll for up to 30s before the instance entry's `pid`
    //    field gets set — but the runner already has the live ChildProcess.
    //    Without the runner's view, the reaper would kill mid-spawn instances.
    for (const orphan of this.orphanScan().squatters) {
      console.warn(`[AppManager] reconcile: SIGKILL orphan pid=${orphan.pid} app=${orphan.appId} cmd=${orphan.cmdline.slice(0, 120)}`);
      killProcessGroup(orphan.pid, 'SIGKILL');
    }

    // 3) Identity drift on tracked ports: a live pid + correct lookup is not
    //    enough — verify the bound socket actually answers as our app.
    for (const inst of Array.from(this.instances.values())) {
      if (inst.port == null || inst.state !== 'resumed') continue;
      try {
        const manifest = this.registry.getById(inst.appId);
        if (!manifest) continue; // app uninstalled mid-run; skip
        // Probe where the instance actually lives. Container apps each have
        // their own network namespace, so their port numbers overlap freely
        // with PRoot apps (which share the shell's): `localhost:<port>` of a
        // container instance can be a PRoot app, and this check used to
        // force-kill the healthy container for it.
        const host = this.runnerOf(inst.instanceId).getHost(inst.instanceId);
        if (!host) continue; // runner doesn't track it (yet); step 1 handles dead ones
        const res = await fetch(`http://${host}:${inst.port}${lifecyclePath('health')}`, {
          signal: AbortSignal.timeout(1000),
          headers: this.ownRelayHeaders(inst.appId, inst.instanceId, 'GET', lifecyclePath('health')),
        });
        if (!res.ok) continue; // transient — don't punish on a single bad response
        const declaredHeaderApp  = res.headers.get('x-aura-app-id');
        const declaredHeaderInst = res.headers.get('x-aura-instance-id');
        let bodyApp: string | null = null;
        let bodyInst: string | null = null;
        try {
          const body = await res.json() as { appId?: unknown; instanceId?: unknown };
          if (typeof body.appId      === 'string') bodyApp  = body.appId;
          if (typeof body.instanceId === 'string') bodyInst = body.instanceId;
        } catch { /* legacy responder without identity body */ }
        const seenApp  = declaredHeaderApp  ?? bodyApp;
        const seenInst = declaredHeaderInst ?? bodyInst;
        if (seenApp && seenApp !== inst.appId) {
          console.error(`[AppManager] reconcile: port ${inst.port} now answers for ${seenApp}, expected ${inst.appId}. Force-killing ${inst.instanceId}.`);
          this.forceKill(inst.instanceId);
          continue;
        }
        if (seenInst && seenInst !== inst.instanceId) {
          console.error(`[AppManager] reconcile: port ${inst.port} now answers for instance ${seenInst}, expected ${inst.instanceId}. Force-killing.`);
          this.forceKill(inst.instanceId);
        }
      } catch { /* health probe failed entirely — covered by liveness check next tick */ }
    }

    // 4) Pool top-up — re-fill any opted-in app's warm pool back to its
    //    target after crashes, claims that haven't been refilled yet, or
    //    failed init-time refills. scheduleRefill is idempotent against the
    //    cap so calling it slack-times is safe.
    for (const m of this.registry.getAll()) {
      if (m.warmPool <= 0 || m.instanceMode !== 'multi') continue;
      if (this.uninstalling.has(m.id) || this.maintenanceBusy.has(m.id)) continue;   // don't respawn mid-uninstall or mid-update
      const inPool   = this.countPool(m.id);
      const inFlight = this.refillInFlight.get(m.id) ?? 0;
      const slack = m.warmPool - (inPool + inFlight);
      for (let i = 0; i < slack; i++) this.scheduleRefill(m.id);
    }

    // 5) Orphan-activity prune — activities whose parent instance is gone
    //    (typical aftermath of a partially-recovered crash or an external
    //    force-kill). Without this they linger in `this.activities`, get
    //    surfaced by /api/apps and the Process Manager, and the iframes the
    //    shell built from them point at a non-existent instance → 503/500
    //    cascades. Cheap O(n) sweep, runs every 5s.
    for (const act of Array.from(this.activities.values())) {
      if (this.instances.has(act.parentInstanceId)) continue;
      console.warn(`[AppManager] reconcile: orphan activity ${act.activityId} (parent ${act.parentInstanceId} is gone) — dropping`);
      this.activities.delete(act.activityId);
      OsEventBus.emit('activity:closed', {
        activityId: act.activityId,
        parentInstanceId: act.parentInstanceId,
        appId: act.appId,
      });
    }

    // 6) Sidecars — refresh the cache the Process Manager reads, and reap
    //    sidecars whose parent instance is gone. Two consecutive misses are
    //    required so a sidecar is never reaped in the window between an
    //    instance being dropped and re-adopted.
    // Parked sidecars whose instance did not come back in time.
    for (const instanceId of this.sidecarParking.takeExpired()) {
      if (this.instances.has(instanceId)) continue; // back (and adopted) after all
      console.warn(`[AppManager] ${instanceId} did not come back — reaping its parked sidecars`);
      for (const m of this.modulesWith('workloads')) m.workloads.removeOf(instanceId);
    }
    await this.syncSidecars(2);
  }

  /**
   * Refresh the sidecar cache from every backend and remove orphans. If any
   * backend can't be queried, the cache is left as-is and nothing is reaped:
   * a failed read must never look like "all parents are gone".
   */
  private async syncSidecars(graceTicks: number): Promise<void> {
    // Survivors unknown: their sidecars must not look orphaned.
    if (this.adoptionPending) return;
    const fresh: Array<{ module: RuntimeModule; info: SidecarInfo }> = [];
    for (const module of this.modulesWith('workloads')) {
      const list = await module.workloads.list();
      if (!list) return;
      for (const info of list) fresh.push({ module, info });
    }
    // Snapshot live instances AFTER listing: an instance always exists before
    // it can create a sidecar, so this order can't misclassify a new one.
    const live = new Set(this.instances.keys());
    for (const p of this.sidecarParking.list()) if (this.sidecarParking.isParked(p.instanceId)) live.add(p.instanceId);
    const orphans = selectOrphanSidecars(fresh.map((s) => s.info), live, this.sidecarAbsence, graceTicks);
    if (orphans.length > 0) {
      const orphanIds = new Set(orphans.map((o) => o.id));
      for (const module of new Set(fresh.map((s) => s.module))) {
        const ids = fresh.filter((s) => s.module === module && orphanIds.has(s.info.id)).map((s) => s.info.id);
        if (ids.length > 0) module.workloads?.remove(ids);
      }
      for (const o of orphans) {
        console.warn(`[AppManager] reaped orphan sidecar ${o.id} (parent ${o.parentInstanceId} is gone)`);
        this.sidecarAbsence.delete(o.id);
      }
    }
    const kept = fresh.filter((s) => !orphans.some((o) => o.id === s.info.id));
    const signature = (list: typeof kept, instanceId: string) => list
      .filter((s) => s.info.parentInstanceId === instanceId)
      .map((s) => `${s.info.id}:${s.info.state}`).sort().join(',');
    const parents = new Set([...this.sidecars, ...kept].map((s) => s.info.parentInstanceId));
    const previous = this.sidecars;
    this.sidecars = kept;
    for (const instanceId of parents) {
      if (signature(previous, instanceId) === signature(kept, instanceId)) continue;
      const inst = this.instances.get(instanceId);
      if (!inst) continue;
      OsEventBus.emit('app:sidecarsChanged', {
        instanceId, appId: inst.appId,
        count: kept.filter((s) => s.info.parentInstanceId === instanceId).length,
      });
    }
  }

  /** Sidecars attached to an instance, from the reconciler's cache (no backend call). */
  getSidecars(instanceId: string): SidecarInfo[] {
    return this.sidecars.filter((s) => s.info.parentInstanceId === instanceId).map((s) => s.info);
  }

  /**
   * Live resource usage of an instance's own sandbox and each of its sidecars.
   * Queries the backends on demand — call from an inspect view, not a list.
   */
  async getInstanceUsage(instanceId: string): Promise<{
    instance: ResourceUsage | null;
    sidecars: Array<SidecarInfo & { usage: ResourceUsage | null }>;
  }> {
    const own = this.moduleOf(instanceId);
    const attached = this.sidecars.filter((s) => s.info.parentInstanceId === instanceId);
    const byModule = new Map<RuntimeModule, string[]>();
    for (const s of attached) byModule.set(s.module, [...(byModule.get(s.module) ?? []), s.info.id]);
    if (!byModule.has(own)) byModule.set(own, []);
    const usage = new Map<string, ResourceUsage>();
    for (const [module, sidecarIds] of byModule) {
      if (!module.usage) continue;
      const res = await module.usage({ instanceIds: module === own ? [instanceId] : [], sidecarIds });
      for (const [k, v] of Object.entries(res)) usage.set(k, v);
    }
    return {
      instance: usage.get(instanceId) ?? null,
      sidecars: attached.map((s) => ({ ...s.info, usage: usage.get(s.info.id) ?? null })),
    };
  }

  /**
   * Give a port back to the allocator, unless another tracked instance still
   * holds it: survivors adopted from older builds can share one (reserved once,
   * at adoption), and freeing it with the first of them let a new spawn take a
   * port that is still in use.
   */
  private releasePort(port: number, instanceId: string): void {
    for (const i of this.instances.values()) if (i.instanceId !== instanceId && i.port === port) return;
    this.ports.release(port);
  }

  private handleUnexpectedExit(instanceId: string, appId: string, code: number | null): void {
    const port = this.runnerOf(instanceId).getPort(instanceId);
    if (port) this.releasePort(port, instanceId);
    const inst = this.instances.get(instanceId);
    if (inst) {
      this.providers.unregisterInstance(inst, this.registry.getById(appId));
      this.interfaces.unregisterInstance(inst);
    }
    this.purgeActivitiesOfInstance(instanceId);
    // A crashed app never runs its onDestroy, so any sibling runtime containers
    // it spawned (with `--restart unless-stopped`) would keep running orphaned.
    // Reap them by label; a respawn re-creates fresh ones via the SDK.
    // Sidecars that opted in (aura.keep-restart=1) are parked instead, so a
    // respawn adopts them; they are reaped if it doesn't come back in time.
    this.sidecarParking.park(instanceId);
    this.moduleOf(instanceId).workloads?.removeOf(instanceId, { keepServices: keepServicesOf(this.registry.getById(appId)) });
    // Same reasoning for cross-app mounts: a crash skips onDestroy, and a bind
    // left under the dead instance's data dir pins the source filesystem.
    this.mounts.removeAll(instanceId);
    this.tokens.forgetInstance(instanceId);
    this.osSidecars.removeAll(instanceId);
    this.portExpose.removeAll(instanceId);
    this.fsm.set(instanceId, 'error');
    if (inst) {
      inst.state = 'error';
      inst.port = null;
      inst.error = `Process exited with code ${code}`;
    }
    OsEventBus.emit('app:stateChanged', { instanceId, appId, state: 'error', port: null });
    this.noteRespawn();
    OsEventBus.emit('app:crashed',      { instanceId, appId, error: `Process exited with code ${code}` });
    console.error(`[AppManager] ${instanceId} crashed (exit code ${code})`);
  }
}

/** No runtime exposes ports: nothing is live, and an expose fails explicitly (D100: never a silent no-op). */
const NO_ENDPOINTS: RuntimeEndpoints = {
  list: () => [],
  expose: async () => { throw new Error('capability-missing: portExpose (no installed runtime exposes ports)'); },
  remove: () => { throw new Error('capability-missing: portExpose (no installed runtime exposes ports)'); },
};

/** A warm-pool spawn of an app that runs with its user's Private Home: skipped, not failed (D107-a). */
class PrivateHomePoolSkip extends Error {
  constructor(appId: string) { super(`${appId} runs with its user's Private Home: no warm pool`); this.name = 'PrivateHomePoolSkip'; }
}

/**
 * Singleton stored on globalThis so it survives Vite 7's Environments API,
 * where different module graphs (SSR vs plugin context) would otherwise see
 * separate module-scoped instances.
 */
/** `os:app-enabled`: owned by AppManager (D97, Phase 6 K). */
const ENABLED_KEY = { ns: 'os', key: 'app-enabled' } as const;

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

/** A hook reply's `result` object (handed back to the intent's caller), or null. */
function replyResult(reply: unknown): Record<string, unknown> | null {
  if (!reply || typeof reply !== 'object' || Array.isArray(reply)) return null;
  const r = (reply as { result?: unknown }).result;
  return r && typeof r === 'object' && !Array.isArray(r) ? r as Record<string, unknown> : null;
}

// ─── Flight helpers (validation; every input may come from an app) ─────────

const FLIGHT_EDGES = new Set(['left', 'right', 'top', 'bottom']);
const finite = (v: unknown, name: string): number => {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`flight: ${name} must be a finite number`);
  return v;
};
function cleanRect(r: FlightRect): FlightRect {
  return {
    x: Math.round(finite(r?.x, 'rect.x')), y: Math.round(finite(r?.y, 'rect.y')),
    w: Math.max(80, Math.round(finite(r?.w, 'rect.w'))), h: Math.max(60, Math.round(finite(r?.h, 'rect.h'))),
  };
}
function cleanSize(s: { w: number; h: number }): { w: number; h: number } {
  return { w: Math.max(80, Math.round(finite(s?.w, 'w'))), h: Math.max(60, Math.round(finite(s?.h, 'h'))) };
}
function cleanPerch(p: { edge: string; pos: number }): { edge: FlightEdge; pos: number } {
  if (!p || !FLIGHT_EDGES.has(p.edge)) throw new Error('flight: perch.edge must be left|right|top|bottom');
  return { edge: p.edge as FlightEdge, pos: Math.min(1, Math.max(0, finite(p.pos, 'perch.pos'))) };
}
function cleanBadge(b: FlightBadge): FlightBadge {
  const out: FlightBadge = {};
  if (typeof b?.label === 'string' && b.label) out.label = b.label.slice(0, 12);
  if (typeof b?.count === 'number' && Number.isFinite(b.count) && b.count > 0) out.count = Math.min(9999, Math.round(b.count));
  if (typeof b?.progress === 'number' && Number.isFinite(b.progress)) out.progress = Math.min(1, Math.max(0, b.progress));
  // Colour only — no url()/expressions into the shell's CSS.
  if (typeof b?.tint === 'string' && /^(#[0-9a-fA-F]{3,8}|(rgb|hsl)a?\([\d\s.,%/-]+\)|[a-zA-Z]{3,20})$/.test(b.tint)) out.tint = b.tint;
  return out;
}
function cleanActions(list: FlightAction[]): FlightAction[] {
  if (!Array.isArray(list)) throw new Error('flight: actions must be an array');
  return list.slice(0, 2)
    .filter((x) => x && typeof x.id === 'string' && x.id && typeof x.label === 'string' && x.label)
    .map((x) => ({ id: x.id.slice(0, 64), label: x.label.slice(0, 32) }));
}
function cleanEdgeSize(e: Partial<FlightEdgeSize> | undefined): FlightEdgeSize {
  const length = e?.length === 'full' ? 'full' : Math.max(120, Math.round(finite(e?.length ?? 480, 'edgeSize.length')));
  return { length, depth: Math.max(120, Math.round(finite(e?.depth ?? 360, 'edgeSize.depth'))) };
}
function normalizeFlight(req: Partial<FlightState>, defaults?: AppManifest['flight']): FlightState {
  const modes = cleanModes(req.modes ?? defaults?.modes);
  const want = req.mode ?? defaults?.defaultMode ?? 'free';
  if (req.mode !== undefined && !FLIGHT_MODES.includes(req.mode)) throw new Error(`flight: unknown mode '${String(req.mode)}'`);
  const mode = modes.includes(want) ? want : modes[0]!;
  // Older state (and the compat alias) has only `perch`.
  const anchor = req.anchor ? cleanPerch(req.anchor) : req.perch ? cleanPerch(req.perch) : { edge: 'right' as FlightEdge, pos: 0.5 };
  const folded = typeof req.folded === 'boolean' ? req.folded : !!req.perch;
  const f: FlightState = {
    mode,
    rect: req.rect ? cleanRect(req.rect) : null,
    anchor,
    ...(req.edgeAnchor ? { edgeAnchor: cleanPerch(req.edgeAnchor) } : mode === 'edge' ? { edgeAnchor: { ...anchor } } : {}),
    folded,
    edgeSize: cleanEdgeSize(req.edgeSize ?? defaults?.edgeSize),
    perch: folded ? { ...anchor } : null,
  };
  if (req.modes || defaults?.modes) f.modes = modes;
  const size = req.size ?? defaults?.defaultSize;
  if (size) f.size = cleanSize(size);
  const min = req.minSize ?? defaults?.minSize;
  if (min) f.minSize = cleanSize(min);
  if (req.badge) f.badge = cleanBadge(req.badge);
  // Restored state keeps its `at`: the shell then shows the notice without blinking again.
  if (req.notice) f.notice = cleanNotice(req.notice, typeof req.notice.at === 'number' ? req.notice.at : Date.now());
  if (req.actions) f.actions = cleanActions(req.actions);
  return f;
}
function cleanModes(list: unknown): FlightMode[] {
  if (!Array.isArray(list)) return [...FLIGHT_MODES];
  const out = FLIGHT_MODES.filter((m) => list.includes(m));
  return out.length ? out : [...FLIGHT_MODES];
}
function cloneFlight(f: FlightState): FlightState {
  return JSON.parse(JSON.stringify(f)) as FlightState;
}
