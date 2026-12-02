/**
 * The execution-contexts contract (D97, Phase 8 Stage 0; frozen for wave 1,
 * stream D6). The execution context of instances: env and Context, the App
 * Home, jump and exec sessions, root sessions, run-as. Files that move here:
 * SessionBroker.ts, ExecBridge.ts, rootTabs.ts, homeSeed.ts, homeSeedWorker.ts.
 * Contract leaf (rule `contract-data-only`).
 *
 * Security invariants are part of the contract (its suite checks them on top of
 * the L5 checks): fail closed without isolation, D74 in-environment jumps, the
 * uid drop, D89 token identity.
 *
 * D6 (2026-11-29, accepted by the lead): SessionPorts extended with SessionLifecyclePort,
 * SessionCatalogPort and dataDir (what the moved code reads beyond the Stage 0 ports); the
 * module imports app-manager only for types, so app-manager -> sessions is no module cycle.
 *
 * dep-check:ports ExecutionContexts RunAsOwnership SessionPorts SessionLifecyclePort SessionCatalogPort
 */
import type { ExecutionSealPort } from '../security/installationSeal.js';
import type { AppRunAsMigration } from '../app-hosts/contracts.js';
import type { SessionCaller, SessionContext } from './ExecBridge.js';
import type { InstanceLifecycle, InstanceLookupPort } from '../app-manager/lifecycle-types.js';
import type { SandboxExecOpts } from '../app-manager/SandboxRunner.js';
import type { UserSessionsEnded } from '../auth/identityContracts.js';
import type { AuthServices } from '../auth/services.js';
import type { RootSessionPlan } from './ExecutionContexts.js';
import type { SessionNetworkMode } from '../runtimes/ari.js';
import type { GrantedContextDeps } from '../context/grantedContext.js';
import type { HomeResolver, JumpHomeMode, ResolvedHome } from '../homes/types.js';
import type { ExecutionApproval } from '../identity/execution.js';
import type { RunAsOwnershipInput } from '../identity/runAsOwnership.js';
import type { AppRunAs, SpawnIdentityProvider } from '../identity/types.js';
import type { RuntimeCapabilities } from '../runtimes/types.js';
import type { RuntimeModule, RuntimeSessionEnded, RuntimeSessionInfo, RuntimeSessions, SessionEndRequest } from '../runtimes/ari.js';
import type { SourceModeInfo } from '../app-manager/contracts.js';
import type { InstallationPort } from '../app-manager/lifecycle-types.js';
import type { SandboxRunner } from '../app-manager/SandboxRunner.js';
import type { ServeState } from '../builds/index.js';
import type { InfraSpawnView } from '../infra/types.js';
import type { ScopeRegistry } from '../scopes/ScopeRegistry.js';
import type { ScopedManifest } from '../scopes/types.js';
import type { AppManifest } from '../types/manifest.js';

export const SESSION_ERROR_CODES = [
  'instance-not-found', 'no-running-instance', 'exec-unsupported', 'run-as-not-applicable', 'installation-unresolved',
  // HomeDeniedError codes (homes/types.ts) pass through unchanged
] as const;
export type SessionErrorCode = typeof SESSION_ERROR_CODES[number];

/** `installationRunAs()`. */
export interface InstallationRunAs {
  installationId: string;
  runAs?: AppRunAs;
  execution?: ExecutionApproval;
  runAsMigration?: AppRunAsMigration;
  runAsJournal?: string;
  /** D117.8 (OD5): the owner's type review of this installation (on only when set). */
  typeReview?: boolean;
}

/** `resolveAppHome()`. */
export interface AppHomeResolution { installationId: string; home: ResolvedHome; running: string[] }

/** `execInApp()`. */
export interface ExecResultView { instanceId: string; stdout: string; stderr: string }

/** Owns the session records (broker) and the root-tab grants. */
export interface ExecutionContexts {
  instanceContext(instanceId: string): Promise<{ env: Record<string, string>; known: Set<string> }>;
  resolveAppHome(appId: string, opts?: { userId?: string }): Promise<AppHomeResolution>;
  appHomeOf(instanceId: string): Promise<ResolvedHome | null>;
  sessionContext(instanceId: string, req: { mode: JumpHomeMode; caller: SessionCaller; detach?: boolean; attach?: string; network?: SessionNetworkMode }): Promise<SessionContext>;
  openSessions(): RuntimeSessionInfo[];
  /** `reason` (D116 N15) defaults to `terminated`. */
  endSession(sessionId: string, reason?: SessionEndRequest): Promise<boolean>;
  /** D116 N14: the persisted session records reconciled after a kernel restart; the ended ones with reasons. */
  reconcileSessions(): Promise<RuntimeSessionEnded[]>;
  /** D116 N15: recently ended sessions with their reasons. */
  endedSessions(): RuntimeSessionEnded[];
  endRootSessions(instanceId?: string): Promise<string[]>;
  /** D116 J7: refuses a root session the runtime can't create (§4.1); else what its approval is bound to. */
  rootSessionPlan(target: string, home: 'private' | 'root', network?: SessionNetworkMode): Promise<RootSessionPlan>;
  endUserSessions(userId: string): Promise<UserSessionsEnded>;
  installationRunAs(appId: string): Promise<InstallationRunAs | null>;
  execInApp(appId: string, argv: string[], opts?: SandboxExecOpts): Promise<ExecResultView>;
}

/** PROPOSED (unassigned in the region map): the run-as ownership apply input, next to `installationRunAs`. */
export interface RunAsOwnership {
  runAsOwnershipInput(appId: string, runAs: AppRunAs): Promise<RunAsOwnershipInput & { runAsMigration?: AppRunAsMigration }>;
}

export interface SessionPorts {
  lifecycle: InstanceLookupPort & Pick<InstanceLifecycle, 'start' | 'stop' | 'resolveRuntime'> & SessionLifecyclePort;
  catalog: { getManifest(appId: string): ScopedManifest | undefined } & SessionCatalogPort;
  /** The OS data dir (the Context store, the default Private Home, ownership journals). */
  dataDir: string;
  homes: HomeResolver;
  identities: SpawnIdentityProvider;
  context: GrantedContextDeps;
  /** The same subset AppManager takes today (`KernelAuthServices`). */
  auth: () => Pick<AuthServices, 'grants' | 'identity' | 'users' | 'audit' | 'securityPolicy'>;
  /**
   * D117 R4 (owner: runAs sealing): the execution seal check of an installation record
   * (security/installationSeal.ts). The composition root always passes it; absent only in tests.
   */
  executionSeal?: Pick<ExecutionSealPort, 'verify'>;
}

/**
 * D6 (wave 1): the lifecycle state the moved session code reads beyond the
 * Stage 0 ports. Served by AppManager until D7 builds the lifecycle module.
 */
export interface SessionLifecyclePort {
  /** `appHomeOf` keeps what it resolved for an adopted instance (the lifecycle's `instanceHomes`). */
  rememberInstanceHome(instanceId: string, home: ResolvedHome): void;
  /** The user a warm-pool member's home was warmed for (`poolHomes`; '' for none). */
  poolHome(instanceId: string): string | undefined;
  /** The D94 infrastructure defaults the instance was started with. */
  instanceInfra(instanceId: string): InfraSpawnView | undefined;
  /** The runner of an instance's latched runtime (throws as `runnerOf`). */
  runnerOf(instanceId: string): Pick<SandboxRunner, 'capabilities' | 'isRunning' | 'exec'>;
  /** Every runtime module with the `sessions` group. */
  sessionRuntimes(): Array<Pick<RuntimeModule, 'descriptor' | 'capabilities' | 'featureOverrides' | 'runner'> & { sessions: RuntimeSessions }>;
  /** An app's serve state (appBuild `serveState`; builds after D4): the run-as input's `devServed`. */
  serveState(appDir: string, manifest: AppManifest): ServeState;
  /** The Home Resolver request of an app process (the lifecycle's `homeRequest`). */
  homeRequest(
    appId: string, manifest: AppManifest, installationId: string, identity: { uid: number; gid: number } | undefined,
    runtime: RuntimeCapabilities, user: string | undefined, preview?: boolean, userEnv?: boolean,
  ): Parameters<HomeResolver['resolve']>[0];
}

/** D6 (wave 1): the catalog reads of the moved session code beyond `getManifest`. */
export interface SessionCatalogPort {
  effectiveManifest(appId: string): ScopedManifest | undefined;
  sourceModeOf(appId: string): SourceModeInfo | null;
  getScopeRegistry(): Pick<ScopeRegistry, 'getById'>;
  ensureInstallation: InstallationPort['ensureInstallation'];
}
