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
 * dep-check:ports ExecutionContexts RunAsOwnership SessionPorts
 */
import type { AppRunAsMigration } from '../app-hosts/contracts.js';
import type { SessionCaller, SessionContext } from '../app-manager/ExecBridge.js';
import type { InstanceLifecycle, InstanceLookupPort } from '../app-manager/lifecycle-types.js';
import type { SandboxExecOpts } from '../app-manager/SandboxRunner.js';
import type { UserSessionsEnded } from '../auth/identityContracts.js';
import type { AuthServices } from '../auth/services.js';
import type { GrantedContextDeps } from '../context/grantedContext.js';
import type { HomeResolver, JumpHomeMode, ResolvedHome } from '../homes/types.js';
import type { ExecutionApproval } from '../identity/execution.js';
import type { RunAsOwnershipInput } from '../identity/runAsOwnership.js';
import type { AppRunAs, SpawnIdentityProvider } from '../identity/types.js';
import type { RuntimeSessionInfo } from '../runtimes/ari.js';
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
  sessionContext(instanceId: string, req: { mode: JumpHomeMode; caller: SessionCaller }): Promise<SessionContext>;
  openSessions(): RuntimeSessionInfo[];
  endSession(sessionId: string): Promise<boolean>;
  endRootSessions(instanceId?: string): Promise<string[]>;
  endUserSessions(userId: string): Promise<UserSessionsEnded>;
  installationRunAs(appId: string): Promise<InstallationRunAs | null>;
  execInApp(appId: string, argv: string[], opts?: SandboxExecOpts): Promise<ExecResultView>;
}

/** PROPOSED (unassigned in the region map): the run-as ownership apply input, next to `installationRunAs`. */
export interface RunAsOwnership {
  runAsOwnershipInput(appId: string, runAs: AppRunAs): Promise<RunAsOwnershipInput & { runAsMigration?: AppRunAsMigration }>;
}

export interface SessionPorts {
  lifecycle: InstanceLookupPort & Pick<InstanceLifecycle, 'start'>;
  catalog: { getManifest(appId: string): AppManifest | undefined };
  homes: HomeResolver;
  identities: SpawnIdentityProvider;
  context: GrantedContextDeps;
  /** The same subset AppManager takes today (`KernelAuthServices`). */
  auth: () => Pick<AuthServices, 'grants' | 'identity' | 'users' | 'audit' | 'securityPolicy'>;
}
