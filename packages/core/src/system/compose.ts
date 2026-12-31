/**
 * The kernel's composition root, construction half (D97, Phase 6 K): it builds
 * the service singletons and hands collaborators in, so the domain modules
 * import each other only through contracts. `bootSystem()` (system/bootstrap.ts)
 * is the order half. This module is loaded by the barrel (`src/index.ts`), so
 * every `@aura/core` consumer (the shell, the CLI's library calls, tests) gets
 * the same wiring; nothing else imports it.
 */
import { defaultKv, defaultRedis } from '@aura/kv-store';
import { AppManager, getAppManager } from '../app-manager/AppManager.js';
import { ValkeyApprovalStore } from '../approvals/ValkeyApprovalStore.js';
import {
  AdminAudit, IDENTITY_AUDIT_ACTIONS, INTERFACE_AUDIT_KEY, INTERFACE_AUDIT_MAXLEN, INTERFACE_REFUSAL_AUDIT_KEY, INTERFACE_REFUSAL_AUDIT_MAXLEN,
  operatorAttribution,
} from '../auth/AdminAudit.js';
import { ApiKeyStore } from '../auth/ApiKeyStore.js';
import { ClientSessionStore } from '../auth/ClientSessions.js';
import { Authorizer } from '../auth/Authorizer.js';
import { GrantStore } from '../auth/GrantStore.js';
import { defaultIdentityKeyFile } from '../auth/identityKey.js';
import { LoginSessionStore, loginSessionKey } from '../auth/LoginSessionStore.js';
import { defaultSetupTicketDir, FileSetupTickets, TICKET_READ_FOLD_WINDOW_MS } from '../auth/setupTickets.js';
import { ValkeyUserStore } from '../auth/ValkeyUserStore.js';
import type { UserIdMigrationDeps } from '../auth/userIdMigration.js';
import {
  AUTH_SERVICES_VERSION, getAuthServices, installAuthServicesFactory, isCurrentAuthServices, migrateIdentityRecords, pinAuthServices,
  type AuthServices,
} from '../auth/services.js';
import { LinuxIdentityStore, defaultHighWaterMarkFile } from '../identity/LinuxIdentityStore.js';
import { isPolicyFailedClosed, LIFECYCLE_STRICT_OPTION, SECURITY_AUDIT_ACTIONS, SecurityPolicyStore } from '../security/SecurityPolicyStore.js';
import { setLifecycleStrictMode } from '../app-manager/lifecycleGate.js';
import { infraValidatedRecord, noteValidatedInfra } from '../infra/validated.js';
import { CapabilityRegistryStore } from '../capabilities/CapabilityRegistryStore.js';
import { OsEventBus } from '../ipc/OsEventBus.js';
import { getAppHostServices, installAppHostServicesFactory, type AppHostServices } from '../app-hosts/services.js';
import { createAppHostRegistry } from '../app-hosts/AppHostRegistry.js';
import { AppHostLifecycle } from '../app-hosts/lifecycle.js';
import { systemIdentityAt } from '../security/systemIdentity.js';
import { ManifestHostGuard } from '../app-hosts/manifestHostGuard.js';
import { getNotificationService, installNotificationDeps, type NotificationAuthorizer } from '../notifications/NotificationService.js';
import { SYSTEM_CALLER } from '../notifications/types.js';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { MaintenanceStarter } from '../app-manager/maintenance.js';
import { createBuildService, runtimeBuilder, serveState, toolchainMirrorBin } from '../builds/index.js';
import type { AppManagerModules } from '../app-manager/facadeModules.js';
import { LifecycleEngine, PrivateHomePoolSkip, type LifecycleEngineOptions } from '../app-manager/LifecycleEngine.js';
import { createInstanceRestart } from '../app-manager/restart.js';
import type { RestartPlacementPort } from './types.js';
import { effectiveSourceMode, installRecordPath } from '../app-manager/contracts.js';
import { readOriginId } from '../app-manager/AppIdentity.js';
import { AppCatalogService, appDisabledError } from '../catalog/index.js';
import { ExecBridge, RootGrants, createExecutionContexts, type ExecutionContexts, type RunAsOwnership } from '../sessions/index.js';
import { createActivityService, type ActivityModule } from '../activities/index.js';
import type { CreateFlightTracker, FlightRules, FlightTracker } from '../flight/index.js';
import { createPreviewService, previewTitle } from '../previews/index.js';
import { createServiceSupervisor, type ServiceSupervisor } from '../supervisor/index.js';
import { ScopeRegistry } from '../scopes/ScopeRegistry.js';
import { userHomeSubpath } from '../scopes/home.js';
import type { ScopedManifest } from '../scopes/types.js';
import { layout as releaseLayout } from '../release/paths.js';
import { appChangedBetween, heldActivationFrom, releaseAppVersion } from '../release/activate.js';
import { CONTRACT_AUDIT_ACTIONS } from '../contract/types.js';
import { ContextStore } from '../context/ContextStore.js';
import { migratePhase5Context, type ContextMigrationApp, type ContextMigrationDeps } from '../context/migratePhase5.js';
import type { AppRegistry } from '../catalog/index.js';
import { appSourceFingerprint } from '../app-hosts/sourceFingerprint.js';
import type { AppManifest } from '../types/manifest.js';
import type { InstallOrigin } from '../nexus/RegistryAuth.js';
import type { PullCredential } from '../nexus/types.js';
import { payloadHash } from '../approvals/state.js';
import {
  appGrantCounts, canonicalPermission, contextReadPermission, credentialReadPermission, FLIGHT_PERMISSION, HOME_PRIVATE_PERMISSION_RE, isPrivilegedPermission, userScope,
} from '../auth/GrantStore.js';
import { ownerUserId } from '../auth/owner.js';
import { OS_SCOPE, type AppGrantBinding } from '../auth/types.js';
import type { PermissionManager } from '../permissions/index.js';
import { toolBinaryName, toolsGrant } from '../capabilities/tool-allowlist.js';
import { CredentialVault } from '../context/CredentialVault.js';
import { resolveSecurityOptions, securityPolicyValue } from '../security/options.js';
import { createExecutionSealPort, migrateExecutionSeals, EXECUTION_SEAL_AUDIT_ACTIONS, type ExecutionSealPort } from '../security/installationSeal.js';
import type { ApprovalRequester } from '../approvals/types.js';
import type { ResolverPorts, SetupActor } from '../setup/contracts.js';
import type { HomeEnvironmentPort, ResolverPortsQuery, SetupEngine } from '../setup/ports.js';
import { SetupService } from '../setup/service.js';
import {
  grantHomePrivate, homePrivateAuthorized, loadHomePrivateFacts, privateHomeSpawnPort, privateHomeTeardown,
  type HomePrivateFactsDeps, type HomePrivateFactsInput, type PrivateHomeSpawnPort, type PrivateHomeTeardownInput,
} from '../setup/homeEnvironment.js';
import { APP_PRIVATE_HOME_OPTION, HOME_PRIVATE_PERMISSION, declaresSetup, setupError, type EffectiveConfig } from '../setup/contracts.js';
import { SetupStateMachine } from '../setup/state.js';
import { SetupConfigStore, tamperAuditInput, vaultHandleRevoker } from '../setup/store.js';
import { localSystemId } from './systemIdentity.js';
import { InterfaceRegistry } from '../interfaces/InterfaceRegistry.js';
import { createCustomInterfaceStore, type CustomInterfaceStore } from '../interfaces/custom.js';
import type { InterfaceCatalog, InterfaceRegistryWriter, InterfaceWrites } from '../interfaces/types.js';
import type { AppInstance } from '../types/instance.js';
import { perCallKvPort } from './kvPort.js';

function registry() {
  try { return getAppManager().registry; } catch { return null; }
}

/** D116 M2: the user-id migration's collaborators from the composed services (the shell's owner routes hand them in). */
export function userIdMigrationDeps(dataDir: string = process.env['AURA_DATA_DIR'] ?? '/data', svc: AuthServices = getAuthServices()): UserIdMigrationDeps {
  return {
    dataDir, homeSubpath: userHomeSubpath, redis: () => defaultRedis(), users: svc.users, loginSessions: svc.loginSessions,
    clientSessions: svc.clientSessions, approvals: svc.approvals, audit: svc.audit,
  };
}

/** The identity-and-security services on the central Valkey. */
export function createAuthServices(): AuthServices {
  const redis = () => defaultRedis();
  const grants = new GrantStore(redis);
  const audit = new AdminAudit(redis);
  const loginSessions = new LoginSessionStore({ identityKeyFile: defaultIdentityKeyFile(), redis });
  const authorizer = new Authorizer({
    grants,
    // D108: a ready setup's approved permissions count (AppManager `effectiveManifest`).
    declared: (appId) => { try { return getAppManager().effectiveManifest(appId)?.permissions; } catch { return registry()?.getById(appId)?.permissions; } },
    appBinding: async (appId) => {
      try { return await getAppManager().appGrantBinding(appId); } catch { return { scope: undefined, installationId: null }; }
    },
  });
  const identity = new LinuxIdentityStore({ redis, hwmFile: defaultHighWaterMarkFile() });
  const clientSessions = new ClientSessionStore({ redis });
  const users = new ValkeyUserStore({
    identityKeyFile: defaultIdentityKeyFile(),
    redis,
    identity,
    clientSessions,
    onTampered: () => {
      console.warn('[auth] a user record failed its integrity check');
      void audit.record({ by: { kind: 'system' }, action: IDENTITY_AUDIT_ACTIONS.recordTampered, outcome: 'failed' }).catch(() => undefined);
    },
    onIdentityKeyError: (err) => {
      console.error(`[auth] ${err.message}`);
      void audit.record({ by: { kind: 'system' }, action: IDENTITY_AUDIT_ACTIONS.identityKeyError, outcome: 'failed' }).catch(() => undefined);
    },
    sessions: loginSessions,
    audit,
    onPolicyTampered: () => {
      console.warn('[auth] the password policy failed its integrity check; the defaults apply');
      void audit.record({ by: { kind: 'system' }, action: IDENTITY_AUDIT_ACTIONS.passwordPolicyTampered, outcome: 'failed' }).catch(() => undefined);
    },
    onOwnerRecovered: async (e) => {
      await audit.record({
        by: operatorAttribution(), action: IDENTITY_AUDIT_ACTIONS.ownerRecovered, target: `user:${e.userId}`,
        outcome: e.sessionsRevoked === null ? 'failed' : 'ok',
        detail: { username: e.username, recordTrusted: e.recordTrusted, usernameSource: e.usernameSource, sessionsRevoked: e.sessionsRevoked },
      });
    },
  });
  // The CLI creates tickets without Valkey, so the shell audits them from their event files.
  // The host CLI's plain read requests are folded: one entry per window with a count
  // (setupTickets.ts); every other ticket keeps its own entry.
  const auditCreatedTickets = async () => {
    await setupTickets.drainCreatedEvents(async (e) => {
      // By id (C6): the CLI names a reset's account by username, resolved here; the name stays in detail.
      const userId = e.userId ?? (e.username ? await users.userIdOf(e.username).catch(() => null) : null);
      await audit.record({
        by: operatorAttribution(), action: IDENTITY_AUDIT_ACTIONS.ticketCreated,
        ...(userId ? { target: `user:${userId}` } : {}),
        detail: { purpose: e.purpose, createdAt: e.at, ...(e.username ? { username: e.username } : {}) },
      });
    }, {
      record: async (f) => {
        await audit.record({
          by: operatorAttribution(), action: IDENTITY_AUDIT_ACTIONS.ticketCreated,
          detail: { purpose: 'operator', access: 'read', aggregated: 'read-requests', count: f.count, firstAt: f.firstAt, lastAt: f.lastAt },
        });
      },
    });
  };
  const setupTickets: FileSetupTickets = new FileSetupTickets({ dir: defaultSetupTicketDir(), beforeClaim: auditCreatedTickets });
  const svc: AuthServices = {
    version: AUTH_SERVICES_VERSION, grants, apiKeys: new ApiKeyStore(redis), audit, authorizer,
    // D112 (owner decision 9 A, F6): delegated interface calls and their aggregated refusals, streams of their own.
    interfaceAudit: new AdminAudit(redis, Date.now, undefined, {
      key: INTERFACE_AUDIT_KEY, maxlen: INTERFACE_AUDIT_MAXLEN, exactTrim: true, counted: true,
    }),
    interfaceRefusalAudit: new AdminAudit(redis, Date.now, undefined, {
      key: INTERFACE_REFUSAL_AUDIT_KEY, maxlen: INTERFACE_REFUSAL_AUDIT_MAXLEN, exactTrim: true, counted: true,
    }),
    clientSessions,
    users, identity, loginSessions, setupTickets,
    approvals: new ValkeyApprovalStore({ redis }),
    securityPolicy: new SecurityPolicyStore({
      identityKeyFile: defaultIdentityKeyFile(),
      redis,
      onTampered: () => {
        console.warn('[auth] the security options failed their integrity check: every option runs at its fail-closed value until `aura admin security reconfirm`');
        void audit.record({ by: { kind: 'system' }, action: SECURITY_AUDIT_ACTIONS.policyTampered, outcome: 'failed' }).catch(() => undefined);
      },
    }),
    infraValidated: infraValidatedRecord({
      identityKeyFile: defaultIdentityKeyFile(),
      redis,
      onTampered: () => {
        console.warn('[infra] the last valid infrastructure config record failed its integrity check');
        void audit.record({ by: { kind: 'system' }, action: 'infra.validated-tampered', outcome: 'failed' }).catch(() => undefined);
      },
    }),
    capabilityRegistry: new CapabilityRegistryStore({
      identityKeyFile: defaultIdentityKeyFile(),
      redis,
      onTampered: () => {
        console.warn('[auth] the added capability definitions failed their integrity check; they are not used');
        void audit.record({ by: { kind: 'system' }, action: 'capability.registry-tampered', outcome: 'failed' }).catch(() => undefined);
      },
    }),
  };
  pinAuthServices(svc);
  // D87 B1: a revoked login session (logout, sign out others, reset, disable) ends its shell screens.
  // The event carries no ids, so the screens whose login session is gone are found by lookup.
  OsEventBus.on('auth:sessionsRevoked', () => {
    if (!isCurrentAuthServices(svc)) return; // a replaced singleton's handler stays quiet
    void clientSessions.endRevoked(async (sid) => (await redis().exists(loginSessionKey(sid))) > 0)
      .catch((err) => console.warn(`[auth] ending revoked screens failed: ${(err as Error).message}`));
  });
  void auditCreatedTickets().catch((err) => console.warn(`[auth] ticket audit failed: ${(err as Error).message}`));
  // A folded window is also written when no further ticket is claimed (unref'd; ends with a replaced singleton).
  const ticketAuditTimer = setInterval(() => {
    if (!isCurrentAuthServices(svc)) { clearInterval(ticketAuditTimer); return; }
    void auditCreatedTickets().catch((err) => console.warn(`[auth] ticket audit failed: ${(err as Error).message}`));
  }, TICKET_READ_FOLD_WINDOW_MS);
  (ticketAuditTimer as { unref?: () => void }).unref?.();
  // I.2 / stream I: v1 → v2 owner record, the username index, the accounts' Linux identities (once, idempotent).
  void migrateIdentityRecords(svc);
  // D117.5 (RQ1): an existing installation (an owner, no initialization marker) gets its initial sealed security
  // policy once; a valid record (the owner's authorized choices) is kept, a bad one stays failed closed.
  // D117.11 (Q14, RQ8): then an existing installation's lifecycle-strict value is recorded once, and the value that runs
  // is handed to the lifecycle gate (again after every change of the option).
  void initializeSecurityPolicyOnce(svc).then(() => decideLifecycleStrictOnce(svc)).then(() => refreshLifecycleStrict(svc));
  OsEventBus.on('security:optionChanged', ({ id }) => {
    if (id === LIFECYCLE_STRICT_OPTION && isCurrentAuthServices(svc)) void refreshLifecycleStrict(svc);
  });
  // D117 OD3: the current D94 render, if intact, becomes the sealed last known valid config.
  void noteValidatedInfra(svc.infraValidated).catch((err) => console.warn(`[infra] last valid config not recorded: ${(err as Error).message}`));
  // Phase 6 rename: grants of notifications.desktopModal → notifications.systemModal; retired permissions'
  // grants are removed (D96 RC1: terminal.agent.transcript.read). Once, idempotent.
  void grants.migrateLegacy().then(async (moved) => {
    for (const m of moved) {
      const short = (p: string) => p.replace(/^notifications\./, '');
      const what = m.to ? `migrated grant ${short(m.from)} → ${short(m.to)}` : `removed the grant of the retired permission ${m.from}`;
      console.log(`[auth] ${what} for ${m.subject.kind}:${m.subject.id}`);
      await audit.record({ by: { kind: 'system' }, action: 'grant.migrated', detail: {
        subject: `${m.subject.kind}:${m.subject.id}`, from: m.from, to: m.to,
        message: what,
      } }).catch(() => undefined);
    }
  }).catch((err) => console.warn(`[auth] grant migration failed: ${(err as Error).message}`));
  return svc;
}

/** D117.5: the one-time migration of an existing installation into the initialized security policy. */
async function initializeSecurityPolicyOnce(svc: AuthServices): Promise<void> {
  try {
    if (svc.securityPolicy.initialized() || !(await svc.users.hasOwner())) return;
    const r = await svc.securityPolicy.initialize('migration');
    if (r.initialized) {
      console.log(`[auth] security policy initialized for this existing installation (${r.values === 'kept' ? 'the existing record kept' : 'the defaults that ran'})`);
    } else if (isPolicyFailedClosed(r.state)) {
      // Owner decision: never seal questionable state; failed closed until the owner reconfirms.
      console.warn(`[auth] security policy not initialized: the record is ${r.state}; every option runs at its fail-closed value until \`aura admin security reconfirm\``);
    } else return;
    await svc.audit.record({
      by: { kind: 'system' }, action: SECURITY_AUDIT_ACTIONS.policyInitialized, target: 'security:policy',
      outcome: r.initialized ? 'ok' : 'failed',
      detail: { source: 'migration', state: r.state, ...(r.values ? { values: r.values } : { requires: 'aura admin security reconfirm' }) },
    });
  } catch (err) {
    console.warn(`[auth] security policy initialization failed, retried at the next start: ${(err as Error).message}`);
  }
}

/**
 * D117.11 (owner Q14, RQ8): an existing installation (an owner, no decision marker) gets its
 * lifecycle-strict value recorded once: strict when the host had chosen it or readiness is green,
 * else a recorded `warn` (shown as weakened; `diagnose/lifecycle-strict-ready` lists the apps that
 * would fail, then the owner sets strict). Readiness needs started apps, so at boot it is unknown
 * (`null`): never reported as strict without it. A new installation is marked by owner setup.
 */
async function decideLifecycleStrictOnce(svc: AuthServices): Promise<void> {
  try {
    if (svc.securityPolicy.lifecycleStrictDecided() || !(await svc.users.hasOwner())) return;
    const r = await svc.securityPolicy.decideLifecycleStrict({ hostValue: process.env['AURA_LIFECYCLE_STRICT'], ready: null });
    if (!r.decided) return;
    console.log(`[auth] lifecycle-strict recorded for this existing installation: ${r.value} (${r.reason})`);
    await svc.audit.record({
      by: { kind: 'system' }, action: SECURITY_AUDIT_ACTIONS.lifecycleStrictDecided, target: `security:${LIFECYCLE_STRICT_OPTION}`,
      outcome: 'ok', detail: { value: r.value, reason: r.reason, ...(r.value === 'warn' ? { weakened: true, next: 'diagnose lifecycle-strict-ready, then aura admin security set lifecycle-strict strict' } : {}) },
    });
  } catch (err) {
    console.warn(`[auth] lifecycle-strict decision failed, retried at the next start: ${(err as Error).message}`);
  }
}

/** D117.11: the lifecycle gate's mode from the sealed policy (host value only stricter); unreadable = strict. */
async function refreshLifecycleStrict(svc: AuthServices): Promise<void> {
  try {
    const read = await svc.securityPolicy.state();
    const failedClosed = isPolicyFailedClosed(read.state) ? { failedClosed: read.state } : {};
    const v = resolveSecurityOptions(read.policy, process.env, undefined, failedClosed).find((o) => o.id === LIFECYCLE_STRICT_OPTION)?.value;
    setLifecycleStrictMode(v === 'warn' ? 'warn' : 'strict');
  } catch {
    setLifecycleStrictMode('strict');
  }
}

/**
 * D117 R4 (owner: runAs sealing): the one execution seal port, over identity.key and the
 * generation high-water marks beside it (`<data>/aura/secrets/installation-seals/`, never Valkey).
 */
let sealPort: ExecutionSealPort | null = null;
export function installationSealPort(): ExecutionSealPort {
  if (!sealPort) {
    const keyFile = defaultIdentityKeyFile();
    sealPort = createExecutionSealPort(keyFile, join(dirname(keyFile), 'installation-seals'));
  }
  return sealPort;
}

/** The App Host registry, lifecycle and guard on the central Valkey. Constructing never connects. */
export function createAppHostServices(): AppHostServices {
  const guard = new ManifestHostGuard();
  const svc: AppHostServices = {
    guard,
    manifestHostNames: () => [],
    // D117 R4: every write of runAs/execution/typeReview is sealed (installationSeal.ts).
    registry: createAppHostRegistry(() => defaultRedis(), { reservedNames: () => svc.manifestHostNames(), executionSeal: installationSealPort() }),
    lifecycle: null as unknown as AppHostLifecycle,
  };
  // Grants follow the installation (lifecycle.ts, Hotfix 2 S1). GrantStore holds no state
  // of its own: one over the same Valkey is the auth services' store.
  const grants = new GrantStore(() => defaultRedis());
  svc.lifecycle = new AppHostLifecycle(svc.registry, guard, {
    revokeAppGrants: async (appId, scope) => {
      const dropped = await grants.revokeAppScope(appId, scope);
      if (dropped.length) console.log(`[app-hosts] revoked ${dropped.length} grant(s) of ${appId} (${scope}): ${dropped.map((g) => g.permission).join(', ')}`);
    },
    // D108: delete-app-data drops the installation's setup records and revokes their vault handles.
    forgetSetup: (installationId, userId) => setupStore().forgetInstallation(installationId, userId),
    // What the engine keeps in memory for the app in this scope ends with its installation too.
    forgetSetupState: (appId, scope) => {
      let mgr: AppManager;
      try { mgr = getAppManager(); } catch { return; } // before boot there is no engine and nothing to forget
      mgr.setup?.forgetApp(appId, scope);
    },
    // Saved port exposures are kept per instance id, so they are the visible copy's: a hidden copy's end leaves them.
    forgetPorts: (appId, scope) => {
      let mgr: AppManager;
      try { mgr = getAppManager(); } catch { return; } // before boot nothing is uninstalled
      if ((mgr.registry.getScopeId(appId) ?? scope) === scope) mgr.portExpose.forgetApp(appId);
    },
  });
  return svc;
}

// ── the setup engine (D108 P3) ─────────────────────────────────────────────

let sharedSetupStore: SetupConfigStore | null = null;
/** The desired-configuration store (P2): sealed `app:config:*`, tamper audited, handles revoked through the vault. */
function setupStore(): SetupConfigStore {
  if (sharedSetupStore) return sharedSetupStore;
  const redis = () => defaultRedis();
  sharedSetupStore = new SetupConfigStore({
    identityKeyFile: defaultIdentityKeyFile(),
    redis,
    onTampered: (ref) => {
      console.warn(`[setup] a desired-configuration record of installation ${ref.installationId} failed its integrity check; the app needs setup again`);
      void new AdminAudit(redis).record(tamperAuditInput(ref)).catch(() => undefined);
    },
    revokeHandle: vaultHandleRevoker(new CredentialVault(), { audit: (e) => new AdminAudit(redis).record(e) }),
  });
  return sharedSetupStore;
}

/** The approval requester of a setup actor: exactly what `approvalRequester()` records for that principal, so it can poll its request. */
function setupRequester(mgr: AppManager, actor: SetupActor): ApprovalRequester {
  let system: { systemId?: string } = {};
  try { system = { systemId: localSystemId() }; } catch { /* no system identity: none on the principal either */ }
  if (actor.kind === 'terminal') {
    const inst = mgr.getInstance(actor.instanceId);
    let lifetime: string | null = null;
    try { lifetime = mgr.tokens.lifetimeId(actor.instanceId); } catch { lifetime = null; }
    return {
      kind: 'instance', appId: inst?.appId ?? 'com.aura.terminal', instanceId: actor.instanceId, userId: actor.userId,
      ...(lifetime ? { lifetime } : {}), ...system,
    };
  }
  // The owner (desktop) asks as themselves; the host operator's request is the owner's to decide.
  return { kind: 'user', userId: actor.kind === 'user' ? actor.userId : ownerUserId(), ...system };
}

/**
 * D108: does a `permission` requirement of a setup count as authorized? An owner's revoke in the
 * settings overlay (`revoked`; null = the overlay is unreadable) wins over everything: a plain
 * permission a profile adds is otherwise covered by the setup approval (`approved`), a privileged
 * one only by its GrantStore grant (`held`). Exported for the engine's tests.
 */
export function setupPermissionAuthorized(
  permission: string, s: { approved: readonly string[]; held: ReadonlySet<string>; revoked: ReadonlySet<string> | null },
): boolean {
  if (!s.revoked || s.revoked.has(permission)) return false;
  return s.approved.includes(permission) || (isPrivilegedPermission(permission) && s.held.has(canonicalPermission(permission)));
}

/**
 * D108 (D15b): does an Aura CLI capability (`tool` requirement, or an explicit `capability` one)
 * count as authorized? The owner's revoke in the settings overlay (`revoked`; null = unreadable)
 * wins over the setup approval (`approved`) exactly as for permissions; otherwise the approval or
 * the app's own `tools[]` (markers included) grant it. Exported for the engine's tests.
 */
export function setupToolAuthorized(
  tool: string, s: { approved: readonly string[]; manifestTools: readonly string[]; revoked: ReadonlySet<string> | null },
): boolean {
  if (!s.revoked || s.revoked.has(tool)) return false;
  return s.approved.includes(tool) || toolsGrant([...s.manifestTools], tool);
}

/**
 * D108 (D15): an explicit `grant` requirement naming a permission: the owner's overlay revoke wins
 * over the setup approval too (a privileged one is decided by its GrantStore record, which a
 * revoke removes). Exported for the engine's tests.
 */
export function setupGrantAuthorized(
  grant: string, s: { approved: readonly string[]; held: ReadonlySet<string>; revoked: ReadonlySet<string> | null },
): boolean {
  if (!s.revoked || s.revoked.has(grant)) return false;
  return s.held.has(canonicalPermission(grant)) || s.approved.includes(grant);
}

/** The resolver ports of one resolution: every read done up front (ResolverPorts are synchronous). */
async function setupResolverPorts(mgr: AppManager, home: HomeEnvironmentPort | null, q: ResolverPortsQuery): Promise<ResolverPorts> {
  const auth = getAuthServices();
  const binding = await mgr.appGrantBinding(q.appId);
  const held = new Set((await auth.grants.listFor({ kind: 'app', id: q.appId }))
    .filter((g) => g.scope.kind === OS_SCOPE.kind && appGrantCounts(g, binding)).map((g) => g.permission));
  // The owner's revokes in the app's settings overlay (also of a permission only a profile adds):
  // never authorized through the setup approval. An unreadable overlay fails closed.
  let revoked: Set<string> | null;
  try { revoked = new Set(mgr.registry.revokedPermissions(q.appId)); } catch { revoked = null; }
  // D15b: the same for the Aura CLI capabilities (`aura revoke caps`).
  let revokedTools: Set<string> | null;
  try { revokedTools = new Set(mgr.registry.revokedTools(q.appId)); } catch { revokedTools = null; }
  let record = null;
  try { record = await mgr.runtimeSettings.get(); } catch { record = null; }
  let policy: Awaited<ReturnType<typeof auth.securityPolicy.get>> | null = null;
  try { policy = await auth.securityPolicy.get(); } catch { policy = null; }
  // The Private Home (P9): the app's and each sidecar's grant, for this installation and user.
  const homeAuth = new Map<string, boolean>();
  if (home) {
    const view = q.homeView ?? q.manifest;
    const q0 = { appId: q.appId, installationId: q.installationId, userId: q.userId, manifest: view };
    homeAuth.set('', await home.homePrivateAuthorized(q0).catch(() => false));
    for (const s of view.services) homeAuth.set(s.name, await home.homePrivateAuthorized({ ...q0, sidecar: s.name }).catch(() => false));
  }
  const mirror = toolchainMirrorBin(process.env['AURA_DATA_DIR'] ?? '/data');
  return {
    runtimeFeatures(id) {
      try {
        if (!mgr.runtimes.get(id) || (record && !mgr.runtimes.isEnabled(id, record))) return null;
        // D114 A3: the full feature (support and constraints), so a scoped constraint
        // (`resources.limits` `instances: 'unsupported'`) refuses instead of reading as met.
        return Object.fromEntries(mgr.runtimes.featuresOf(id, record)
          .map((f) => [f.id, { support: f.support, ...(f.constraints ? { constraints: { ...f.constraints } } : {}) }]));
      } catch { return null; }
    },
    defaultRuntime: () => record?.default ?? 'container',
    isAuthorized(req) {
      switch (req.kind) {
        case 'permission': return setupPermissionAuthorized(req.permission, { approved: q.approved.permissions, held, revoked });
        case 'tool': return setupToolAuthorized(req.tool, { approved: q.approved.tools, manifestTools: q.manifest.tools, revoked: revokedTools });
        case 'context': return held.has(contextReadPermission(req.key));
        case 'grant': return setupGrantAuthorized(req.grant, { approved: q.approved.permissions, held, revoked });
        case 'home-private': return homeAuth.get('') === true;
        case 'home-private-sidecar': return homeAuth.get(req.sidecar) === true;
        default: return false;
      }
    },
    capability(name) {
      let installed = false;
      try { installed = existsSync(join(mirror, toolBinaryName(name))); } catch { installed = false; }
      return { installed, granted: setupToolAuthorized(name, { approved: q.approved.tools, manifestTools: q.manifest.tools, revoked: revokedTools }) };
    },
    policy(id) {
      if (!policy) return null;
      try { const v = securityPolicyValue(policy, id); return typeof v === 'string' || typeof v === 'boolean' ? v : null; } catch { return null; }
    },
  };
}

// ── D107-a (D108 P9): the Private Home over the kernel ──────────────────────

/** What P9's facts loader reads, over the live kernel. */
function homeFactsDeps(mgr: AppManager): HomePrivateFactsDeps {
  const auth = getAuthServices();
  return {
    grants: auth.grants,
    binding: (appId) => mgr.appGrantBinding(appId),
    policy: async () => {
      try { const v = securityPolicyValue(await auth.securityPolicy.get(), APP_PRIVATE_HOME_OPTION); return typeof v === 'string' || typeof v === 'boolean' ? v : null; }
      catch { return null; }
    },
    runtime: async (appId) => {
      const m = mgr.registry.getById(appId);
      if (!m) return null;
      try {
        const r = await mgr.resolveRuntime(appId, m);
        return { id: r.runtime, capabilities: r.capabilities, ...(r.module.featureOverrides ? { featureOverrides: r.module.featureOverrides(r.settings) } : {}) };
      } catch { return null; }
    },
    installation: async (appId) => {
      const i = await mgr.installationRunAs(appId).catch(() => null);
      return i ? { ...(i.runAs === 'app' || i.runAs === 'root' ? { runAs: i.runAs } : {}), ...(i.execution ? { execution: i.execution } : {}) } : null;
    },
  };
}

/**
 * P3's `HomeEnvironmentPort` over P9's functions (the one adapter): the
 * engine asks simple questions, P9 decides with its deps bound here. The
 * home check reads the configuration being resolved (`manifest`, the
 * engine's home view), never only the base.
 */
export function homeEnvironmentPort(manager: AppManager | (() => AppManager)): HomeEnvironmentPort {
  const at = typeof manager === 'function' ? manager : () => manager;
  const auth = () => getAuthServices();
  const decide: NonNullable<HomeEnvironmentPort['homePrivateDecision']> = async ({ appId, installationId, userId, sidecar, manifest }) => {
    const m = manifest ?? at().registry.getById(appId);
    if (!m) return { ok: false, error: setupError('requirement-unauthorized', `${appId} is not installed`, { missing: [HOME_PRIVATE_PERMISSION] }) };
    const facts = await loadHomePrivateFacts(homeFactsDeps(at()), {
      appId, installationId, userId, manifest: m as HomePrivateFactsInput['manifest'], ...(sidecar ? { sidecars: [sidecar] } : {}),
    });
    return homePrivateAuthorized(facts, sidecar ? { kind: 'home-private-sidecar', sidecar, userId } : { kind: 'home-private', userId });
  };
  return {
    homePrivateDecision: decide,
    async homePrivateAuthorized(q) { return (await decide(q)).ok; },
    async grantHomePrivate({ appId, installationId, userId, homePrivate, sidecars, approvalId, by }) {
      if (!homePrivate && sidecars.length === 0) return;
      await grantHomePrivate(
        { grants: auth().grants, binding: (id) => at().appGrantBinding(id), audit: (e) => auth().audit.record(e), ownerId: ownerUserId() },
        { appId, installationId, userId, sidecars: [...sidecars], decidedBy: by, approvalId },
      );
    },
    async privateHomeTeardown({ appId, installationId, userId, code }) {
      const cause: PrivateHomeTeardownInput['cause'] = code === 'policy-refused' ? { kind: 'policy' }
        : code === 'requirement-unsupported' ? { kind: 'feature', feature: 'storage.privateHome' }
        : { kind: 'grant', permission: HOME_PRIVATE_PERMISSION };
      await privateHomeTeardown({
        instances: (id) => at().getInstancesByApp(id),
        stop: (instanceId) => at().stop(instanceId, { reason: 'user' }),
        sessions: () => at().openSessions(),
        endSession: (sessionId) => at().endSession(sessionId),
        audit: (e) => auth().audit.record(e),
      }, { appId, installationId, userId, cause, actor: { kind: 'system' } });
    },
  };
}

/**
 * AppManager `opts.privateHome` (P9's spawn port): the gate-validated
 * effective configuration of an app with setup/profiles (null for every
 * other app: no lookup, `app` as before) and the facts for its re-check at
 * each start. `mgr` is late-bound: the port is handed in before the
 * manager exists.
 */
export function privateHomeForSpawn(mgr: () => AppManager): PrivateHomeSpawnPort {
  const effective = async (appId: string): Promise<EffectiveConfig | null> => {
    const m = mgr();
    const base = m.registry.getById(appId);
    if (!base || !declaresSetup(base) || !m.setup) return null;
    const inst = await m.installationRunAs(appId).catch(() => null);
    if (!inst) return null;
    const d = await m.setup.check(appId, base, { installationId: inst.installationId }).catch(() => null);
    return d?.ok ? d.effective : null;
  };
  return privateHomeSpawnPort({
    effective: (appId) => effective(appId),
    facts: async (appId, installationId, userId, sidecars) => {
      const m = mgr();
      const base = m.registry.getById(appId);
      const eff = await effective(appId);
      // The effective view (overlay networks and sidecar homes), as the gate validated it.
      const view = base && eff && m.setup ? m.setup.manifestView(appId, base, eff) : base;
      return loadHomePrivateFacts(homeFactsDeps(m), {
        appId, installationId, userId, manifest: (view ?? {}) as HomePrivateFactsInput['manifest'], sidecars: [...sidecars],
      });
    },
  });
}

/**
 * The setup engine over an AppManager (AppManager `opts.setup`, from `bootSystem()`): P2's store and
 * state machine, the resolver ports, D102 approvals, the vault, the existing grant paths, the
 * maintenance start (6B.M: used as soon as AppManager implements `startMaintenance`; until then hooks
 * fail closed) and P9's home environment (`home`, connected at INT; null: never a Private Home).
 */
export function createSetupEngine(manager: AppManager | (() => AppManager), opts: { home?: HomeEnvironmentPort | null } = {}): SetupEngine {
  // D7: late-bound when composed (the facade once `composeAppManager` returns); read at call time only.
  const at = typeof manager === 'function' ? manager : () => manager;
  const home = opts.home ?? null;
  const auth = () => getAuthServices();
  const vault = new CredentialVault();
  const store = setupStore();
  const appHosts = () => getAppHostServices().registry;
  const states = new SetupStateMachine({
    registry: { getInstallation: (id) => appHosts().getInstallation(id), setSetup: (id, e, n) => appHosts().setSetup(id, e, n) },
    store,
  });
  return new SetupService({
    // D116 M1: read on every use (the owner index is loaded at boot; a fresh installation's owner id is reserved then).
    get ownerId() { return ownerUserId(); },
    manifest: (appId) => at().registry.getById(appId) ?? null,
    installation: async (appId) => at().installationRunAs(appId),
    store,
    states,
    resolverPorts: (q) => setupResolverPorts(at(), home, q),
    approvals: {
      create: (r) => auth().approvals.create(r),
      get: (id) => auth().approvals.get(id),
      consume: (id, c) => auth().approvals.consume(id, c),
      cancel: (id, by) => auth().approvals.cancel(id, by),
      hash: payloadHash,
    },
    requester: (actor) => setupRequester(at(), actor),
    appName: (appId) => at().registry.getById(appId)?.name ?? null,
    vault,
    grants: {
      grantPermission: async ({ appId, installationId, permission, by }) => {
        const appScope = at().registry.getScopeId(appId);
        await auth().grants.grant({ kind: 'app', id: appId }, permission, { by, installationId, ...(appScope ? { appScope } : {}) });
      },
      grantContext: async ({ appId, installationId, key, by }) => {
        const appScope = at().registry.getScopeId(appId);
        await auth().grants.grant({ kind: 'app', id: appId }, contextReadPermission(key), { by, installationId, ...(appScope ? { appScope } : {}) });
      },
      grantable: (p) => isPrivilegedPermission(p),
      restorePermission: async ({ appId, permission, scope }) => {
        if (at().registry.dropPermissionRevoke(appId, permission, scope)) at().reloadManifest(appId);
      },
      restoreTool: async ({ appId, tool, scope }) => {
        if (at().registry.dropToolRevoke(appId, tool, scope)) at().reloadManifest(appId);
      },
      // P8: the user's own Private Home grants (scope = their user id), revoked by that user only.
      revokeHomePrivate: async ({ appId, userId, permission }) =>
        HOME_PRIVATE_PERMISSION_RE.test(permission) && (await auth().grants.revoke({ kind: 'app', id: appId }, permission, userScope(userId))) !== null,
      homePrivateHeld: async ({ appId, userId }) => (await auth().grants.listFor({ kind: 'app', id: appId }))
        .filter((g) => HOME_PRIVATE_PERMISSION_RE.test(g.permission) && g.scope.kind === 'user' && g.scope.id === userId).map((g) => g.permission),
    },
    readGranted: async (appId, userId, name) =>
      appGrantCounts(await auth().grants.get({ kind: 'app', id: appId }, credentialReadPermission(name), userScope(userId)), await at().appGrantBinding(appId)),
    home,
    maintenance: () => {
      const m = at() as unknown as Partial<MaintenanceStarter>;
      return typeof m.startMaintenance === 'function' ? (at() as unknown as MaintenanceStarter) : null;
    },
    stopWorkloads: (appId) => at().stopAll(appId, { reason: 'user' }),
    audit: async (e) => { await auth().audit.record(e); },
    // D15/D15b amendment: a revocation that stopped an app reaches the owner as a pinned notification (names only).
    notifyOwner: async ({ title, text }) => {
      await getNotificationService().create({ title: title.slice(0, 200), text: text.slice(0, 4000), priority: 'high', pinned: true }, SYSTEM_CALLER);
    },
    emit: (e) => { OsEventBus.emit('app:setup-state', e); },
    appIds: () => at().registry.getAll().map((m) => m.id),
  });
}

/** Window ownership for the notification pop-up limit, from the kernel's activity model. */
export function windowOwner(context: { kind: 'activity' | 'instance'; id: string }): string | null {
  let mgr;
  try { mgr = getAppManager(); } catch { return null; }
  if (context.kind === 'activity') return mgr.getActivity(context.id)?.appId ?? null;
  return mgr.getInstance(context.id)?.appId ?? null;
}

/**
 * R1 (D98/D99; COMPOSITION.md step 1): the Interface Registry, one object
 * behind two contracts. Consumers get it as `InterfaceCatalog`
 * (`AppManager.interfaces`); the writer goes only to the lifecycle (the
 * manager's spawn/stop/reconcile), the catalog projection (`reload`) and the
 * custom-interface store built over it here. The instance lookup is late-bound:
 * the registry is built before the manager whose table it reads.
 */
export function createInterfaces(instances: () => { getInstance(instanceId: string): AppInstance | undefined } | null): {
  registry: InterfaceCatalog & InterfaceRegistryWriter;
  custom: CustomInterfaceStore;
} {
  const registry = new InterfaceRegistry((id) => instances()?.getInstance(id));
  return { registry, custom: createCustomInterfaceStore(registry) };
}

// ── D7 (D97 §3.3; COMPOSITION.md): the AppManager facade's modules ─────────────

/** What `bootSystem()` hands the facade's composition (the lifecycle's options plus the collaborators of the other modules). */
export type AppManagerOptions = LifecycleEngineOptions & {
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
   * D108: builds the setup engine over the manager (`createSetupEngine`), late-bound: `mgr()` is the facade
   * once composed. Absent: an app that declares setup or profiles never starts (`setupEngineMissing`).
   */
  setup?: (mgr: () => AppManager) => SetupEngine;
  /**
   * D2 (D97): the window-flight tracker (`flight/` `createFlightTracker`), handed in by
   * `bootSystem()` in the `desktop` composition only. Absent: `presentation-unavailable`.
   */
  flight?: CreateFlightTracker;
  /** D2 (D97): manifest projections outside the kernel (the `desktop` keymap hook), after the built-in ones. */
  projections?: ReadonlyArray<{ name: string; reload(all: AppManifest[]): void }>;
  /** R1: the Interface Registry (`createInterfaces`); default: one over this manager's table. */
  interfaces?: InterfaceCatalog & InterfaceRegistryWriter;
  /** R1: its custom-interface store (`createInterfaces`); absent: `saveCustomInterfaces` refuses. */
  customInterfaces?: CustomInterfaceStore;
  /** D7: the Web Shell's window placement around a restart (`desktop` only, BootOptions `restartPlacement`); absent: none. */
  restartPlacement?: RestartPlacementPort;
};

/**
 * D7 (COMPOSITION.md): the AppManager facade's modules, built in today's order (golden in
 * `test/bootstrap.test.mjs`): catalog, interfaces, builds (before the lifecycle: spawn uses them),
 * the lifecycle engine, activities, sessions, the exec bridge, setup, flight (`desktop` only),
 * previews, the supervisor; then `make(modules)` (`new AppManager`, or `initAppManager` from
 * `bootSystem()`), whose constructor only stores the handles. The ports reach the facade (`mgr()`)
 * and the modules built later at call time, never while composing, exactly as the constructor's
 * `this` did before D7.
 */
export function composeAppManager(opts: AppManagerOptions, make: (modules: AppManagerModules) => AppManager = (m) => new AppManager(m)): AppManager {
  let built: AppManager | null = null;
  const mgr = (): AppManager => built as AppManager;
  // Built below; read at call time.
  let lifecycle: LifecycleEngine;
  let activities: ActivityModule;
  let sessions: ExecutionContexts & RunAsOwnership;
  let setup: SetupEngine | null = null;
  let flight: FlightTracker & FlightRules;
  let supervisor: ServiceSupervisor;
  const dataDir = opts.dataDir;
  const auth = opts.auth ?? (() => { throw new Error('AppManager: no auth services were handed in (initAppManager opts.auth)'); });
  const appHosts = opts.appHosts ?? getAppHostServices;
  const scopeRegistry = new ScopeRegistry({ systemAppsDir: opts.appsDir, dataDir: opts.dataDir });
  // The catalog reads the setup engine at call time: it is built over the manager below (D108).
  const catalog = new AppCatalogService({
    scopeRegistry,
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
    // D117 R4 (owner: runAs sealing): the one-time seal migration, every boot (idempotent).
    executionSealMigration: async ({ appIds, registry, audit, dryRun }) => {
      const keyFile = defaultIdentityKeyFile();
      const rows = await migrateExecutionSeals({
        identityKeyFile: keyFile, generationsDir: join(dirname(keyFile), 'installation-seals'), port: installationSealPort(), dryRun: dryRun === true,
        // Owner 2026-12-02 §1: a built-in app's identity comes from its trusted shipped manifest (the release's system tree) only.
        declared: (appId) => systemIdentityAt(join(scopeRegistry.getById('system').appsDir, appId, 'app.manifest.json')),
        records: {
          list: async () => (await Promise.all([...new Set(appIds)].map((id) => registry.listInstallations(id)))).flat(),
          sealExecution: (id, expect) => registry.sealExecution(id, expect),
        },
        audit: async (row) => { await audit.record({
          by: { kind: 'system' }, action: EXECUTION_SEAL_AUDIT_ACTIONS.sealed, target: `installation:${row.installationId}`,
          detail: { appId: row.appId, installationId: row.installationId, runAs: row.adopt ?? row.runAs, source: row.declared !== undefined ? 'system-declaration' : 'migration' },
        }); },
      });
      if (dryRun) return rows; // the owner's report: no log, no audit
      const count = (o: string) => rows.filter((r) => r.outcome === o).length;
      if (count('sealed-now') || count('refused')) {
        console.log(`[AppManager] execution seals: ${count('sealed-now')} sealed now, ${count('kept')} kept, ${count('refused')} refused until \`aura admin apps run-as\``);
      }
      // A later release's different declaration never changes a seal (owner 2026-12-02 §1): reported, the sealed identity stays.
      for (const r of rows.filter((x) => x.transition)) console.warn(`[AppManager] ${r.appId}: identity-transition-required: recorded ${r.runAs}, the release declares ${r.declared ?? 'nothing'}; the recorded identity stays (the owner changes it with aura admin apps run-as ${r.appId} app|root)`);
      for (const r of rows.filter((x) => x.outcome === 'refused')) console.warn(`[AppManager] ${r.appId}: execution identity ${r.problem ?? r.state}: refused until the owner confirms it (aura admin apps run-as ${r.appId} app|root)`);
      return rows;
    },
    sources: {
      effectiveSourceMode, installRecordPath, readOriginId, appSourceFingerprint,
      secret: (key) => new ContextStore(dataDir).get(key),
    },
    auth: () => auth(),
    settleAdoptedSlots: () => lifecycle.settleAdoptedSlots(),
    rebindMounts: (appId) => { void mgr().mounts.rebindTarget(appId); },
    releaseMountTarget: (appId) => { mgr().mounts.removeTarget(appId); },
  }, {
    get setup() { return setup; },
    appHosts: () => appHosts(),
    // Rebuilt in this order on every manifest reload (was refreshManifestDerived).
    projections: [
      { name: 'intents', reload: (all) => mgr().intents.reload(all) },
      { name: 'interfaces', reload: (all) => interfaces.reload(all) },
      // D2: the projections outside the kernel (the `desktop` keymap hook), after the built-in ones.
      ...(opts.projections ?? []).map((p) => ({ name: p.name, reload: (all: readonly ScopedManifest[]) => p.reload([...all]) })),
    ],
    // 8.B (A3 part 2): the catalog's keys through the storage port, not its own defaultKv().
    kv: perCallKvPort(),
  });
  // R1: the Interface Registry; it reads liveness through the CURRENT instance record (the lifecycle's table).
  const interfaces = opts.interfaces ?? new InterfaceRegistry((id) => lifecycle.getInstance(id));
  // D4: the builds module (before the lifecycle: a spawn provisions and builds through it).
  const builds = createBuildService({
    builder: runtimeBuilder(() => lifecycle.runtimes.list()),
    catalog: {
      getManifest: (appId) => mgr().registry.getById(appId),
      getManifests: () => mgr().registry.getAll(),
      effectiveManifest: (appId) => mgr().effectiveManifest(appId),
    },
    lifecycle: {
      getInstance: (id) => mgr().getInstance(id),
      getInstancesByApp: (appId) => mgr().getInstancesByApp(appId),
      getAllInstances: () => mgr().getAllInstances(),
      instanceHome: (id) => lifecycle.instanceHomes.get(id) ?? null,
      toolsOf: (id) => lifecycle.moduleOf(id).tools,
      refreshSidecarTools: (id) => mgr().osSidecars.refreshTools(id),
      adoptionPending: () => lifecycle.adoptionPending,
      collectGarbage: (cause) => lifecycle.collectGarbage(cause),
    },
    paths: { toolchainDir: opts.toolchainDir, baseRootfs: opts.baseRootfs, dataDir: opts.dataDir },
  });
  // D7: the restart orchestration (moved from the shell's lib/appRestart.ts): over the facade, as the shell called it.
  const restart = createInstanceRestart({
    reloadManifest: (appId) => mgr().reloadManifest(appId),
    getManifest: (appId) => mgr().getManifest(appId),
    getInstancesByApp: (appId) => mgr().getInstancesByApp(appId),
    stop: (id, o) => mgr().stop(id, o),
    stopAll: (appId, o) => mgr().stopAll(appId, o),
    start: (appId, o) => mgr().start(appId, o),
    getActivitiesByInstance: (id) => mgr().getActivitiesByInstance(id),
    openActivity: (id, data, o) => mgr().openActivity(id, data, o),
    localOwnerId: () => ownerUserId(),
    placement: opts.restartPlacement ?? null,
  });
  // D7: the lifecycle engine (instances, runtimes, adoption, respawn, the pool, sidecars, mounts, ports).
  lifecycle = new LifecycleEngine({ ...opts, appHosts }, {
    catalog,
    scopeRegistry,
    builds,
    interfaceWriter: interfaces,
    restart,
    // Stream C (Q7): the Context migration, run by init() after the runtime migration (the lifecycle's migrateContext).
    contextMigration: contextMigrationStep({
      dataDir, auth, contractScan: opts.contractScan ?? null,
      apps: () => mgr().registry, installationIdOf: (appId) => mgr().installationIdOf(appId),
    }),
    // U step 9 before step 11: a service survivor on another release's code is switched at boot (the health gate sees it).
    releaseCode: {
      heldFrom: (running) => heldActivationFrom(dataDir, running),
      changed: (from, to, appId) => appChangedBetween(dataDir, from, to, appId),
      appVersion: (release, appId) => releaseAppVersion(dataDir, release, appId),
    },
    // Built below (read at call time, never in the constructor).
    late: () => ({ setup, activities, supervisor, sessions }),
  });
  // D1: the activity model (activities/).
  activities = createActivityService({
    lifecycle: {
      getInstance: (id) => mgr().getInstance(id),
      getInstancesByApp: (appId) => mgr().getInstancesByApp(appId),
      callOptionalLifecycle: (id, hook, body) => lifecycle.runnerOf(id).callOptionalLifecycle(id, hook, body),
      claimPoolMember: (id, userId) => lifecycle.claimPoolMember(id, userId),
      start: (appId, o) => mgr().start(appId, o),
      stop: (id, o) => mgr().stop(id, o),
      resume: (id) => mgr().resume(id),
      isRunning: (id) => lifecycle.runnerOf(id).isRunning(id),
      refuseDisabled: (appId) => { if (!mgr().isEnabled(appId)) throw appDisabledError(appId); },
      startGate: (appId, manifest, o) => lifecycle.startGate(appId, manifest, o),
      installationIdOf: (appId) => mgr().installationIdOf(appId),
    },
    catalog: { getManifest: (appId) => mgr().registry.getById(appId) },
    services: { startService: (appId, o) => mgr().startService(appId, o) },
    previews: { previewTitle },
    // Built below (D2); read at call time.
    get flight() { return flight; },
  });
  // D6: the sessions module (sessions/).
  sessions = createExecutionContexts({
    lifecycle: {
      getInstance: (id) => mgr().getInstance(id),
      getInstancesByApp: (appId) => mgr().getInstancesByApp(appId),
      getAllInstances: () => mgr().getAllInstances(),
      instanceHome: (id) => lifecycle.instanceHomes.get(id) ?? null,
      rememberInstanceHome: (id, home) => { lifecycle.instanceHomes.set(id, home); },
      poolHome: (id) => lifecycle.poolHomes.get(id),
      instanceInfra: (id) => lifecycle.instanceInfra?.get(id),
      runnerOf: (id) => lifecycle.runnerOf(id),
      sessionRuntimes: () => lifecycle.modulesWith('sessions'),
      homeRequest: (...a) => lifecycle.homeRequest(...a),
      serveState: (appDir, manifest) => serveState(appDir, manifest),
      start: (appId, o) => mgr().start(appId, o),
      stop: (id, o) => mgr().stop(id, o),
      resolveRuntime: (appId, manifest, o) => mgr().resolveRuntime(appId, manifest, o),
    },
    catalog: {
      getManifest: (appId) => mgr().registry.getById(appId),
      effectiveManifest: (appId) => mgr().effectiveManifest(appId),
      sourceModeOf: (appId) => mgr().sourceModeOf(appId),
      getScopeRegistry: () => scopeRegistry,
      ensureInstallation: (appId) => mgr().ensureInstallation(appId),
    },
    homes: lifecycle.homes, identities: lifecycle.identities, context: lifecycle.context, auth: () => auth(),
    dataDir,
    executionSeal: installationSealPort(),
  });
  const execBridge = new ExecBridge({
    instance: (id) => lifecycle.getInstance(id),
    runner:   (id) => lifecycle.runnerOf(id),
    logs:     (id) => lifecycle.moduleOf(id).logs,
    workloads: (id) => lifecycle.moduleOf(id).workloads,
    sidecars: (id) => mgr().getSidecars(id),
    sessionContext: (id, req) => mgr().sessionContext(id, req),
    // D116 §2.2: the master target is the container module's (its session broker); none without it.
    master: () => {
      const runner = lifecycle.modulesWith('sessions').find((m) => m.descriptor.id === 'container')?.runner;
      if (!runner?.openMasterSession) return undefined;
      return { capabilities: (s) => runner.capabilities(s), openSession: (spec, onOutput) => runner.openMasterSession!(spec, onOutput) };
    },
  });
  setup = opts.setup ? opts.setup(mgr) : null;
  // D2: flight writes an activity's flight state only through this port (ActivityFlightPort).
  flight = opts.flight ? opts.flight({
    activities: activities.flightPort,
    catalog: { getManifest: (appId) => mgr().registry.getById(appId) },
    grants: { mayFly: flightPermission({ permissions: lifecycle.permissions, grants: () => auth().grants, binding: (appId) => mgr().appGrantBinding(appId) }) },
  }) : NO_FLIGHT;
  // D3: previews and the supervisor.
  const lookup = {
    getInstance: (id: string) => mgr().getInstance(id),
    getInstancesByApp: (appId: string) => mgr().getInstancesByApp(appId),
    getAllInstances: () => mgr().getAllInstances(),
    instanceHome: (id: string) => lifecycle.instanceHomes.get(id) ?? null,
  };
  const previews = createPreviewService({
    lifecycle: {
      ...lookup,
      spawnPreview: (appId, preview) => lifecycle.spawnInstance(appId, { inPool: false, preview }),
      stop: (id, o) => mgr().stop(id, o),
      forceKill: (id) => mgr().forceKill(id),
      claimHostSlot: (appId, id) => mgr().claimHostSlot(appId, id),
    },
    activities: { getActivitiesByInstance: (id) => mgr().getActivitiesByInstance(id) },
    catalog: {
      getManifest: (appId) => catalog.getManifest(appId),
      appDataDir: (appId) => {
        const manifest = mgr().registry.getById(appId);
        return manifest ? join(scopeRegistry.getById(manifest.scopeId).dataDir, 'apps', appId) : null;
      },
    },
  });
  supervisor = createServiceSupervisor({
    lifecycle: {
      ...lookup,
      start: (appId, o) => mgr().start(appId, o),
      stop: (id, o) => mgr().stop(id, o),
      spawnService: (appId, o) => lifecycle.spawnInstance(appId, { inPool: false, userId: o.userId }),
      spawnPoolMember: (appId) => lifecycle.spawnInstance(appId, { inPool: true }).catch((err) => {
        if (err instanceof PrivateHomePoolSkip) return null;   // not a failure: such an app has no pool
        throw err;
      }),
      refillPaused: (appId) => lifecycle.uninstalling.has(appId) || lifecycle.maintenanceBusy.has(appId),
      // Pool membership is instance state (app-manager): the idle members of an app.
      poolSize: (appId) => lifecycle.poolSize(appId),
      reconcileAdoption: () => lifecycle.reconcileAdoption(),
      reconcileInstances: () => lifecycle.reconcileInstances(),
      reconcileLeftovers: () => lifecycle.reconcileLeftovers(),
    },
    catalog: {
      getManifests: () => catalog.getManifests(),
      getManifest: (appId) => catalog.getManifest(appId),
      isEnabled: (appId) => mgr().isEnabled(appId),
      resyncManifests: () => catalog.resyncManifests(),
    },
    previews: { reapIdlePreviews: () => mgr().reapIdlePreviews() },
    get setup() { return setup; },
  });
  // services[].prePull: fetch template images as soon as an app is
  // installed (init() covers the apps already loaded at boot).
  OsEventBus.on('app:installed', ({ appId }) => {
    const m = mgr().registry.getById(appId);
    if (m?.services?.some((x) => x.prePull)) void mgr().osSidecars.prePull(m);
    void mgr().syncAppHost(appId);
  });
  // R1 (§5): the facade's interface writes, over the writer and the custom store (the writer stays internal).
  const customInterfaces = opts.customInterfaces ?? null;
  const interfaceWrites: InterfaceWrites = {
    register: (instanceId, iface) => interfaces.register(instanceId, iface),
    unregister: (instanceId, name) => interfaces.unregister(instanceId, name),
    saveCustom: (entries) => customInterfaces
      ? customInterfaces.save(entries)
      : Promise.reject(new Error('AppManager: no custom-interface store was handed in (initAppManager opts.customInterfaces)')),
  };
  built = make({
    catalog, interfaces, interfaceWrites, builds, lifecycle,
    setup, sessions, execBridge, rootGrants: new RootGrants(), activities, flight, previews, supervisor,
  });
  return built;
}

/**
 * Stream C (Q7), in kernel init after the runtime migration (D78): the
 * Context migration (context/migratePhase5.ts: continuity grants, owner
 * keys to the owner's vault, a report). Idempotent; never fatal: on an
 * error the next boot retries, and until then apps get only what is
 * already granted (no broadcast fallback). D7: a boot step built here
 * (it left the facade); `AppManager.init()` runs it at the same place.
 */
export function contextMigrationStep(deps: {
  dataDir: string;
  auth: () => Pick<AuthServices, 'grants' | 'audit' | 'users'>;
  contractScan: AppManagerOptions['contractScan'] | null;
  apps: () => Pick<AppRegistry, 'getAll' | 'getById' | 'getScopeId'>;
  installationIdOf: (appId: string) => Promise<string | null>;
}): () => Promise<void> {
  return async () => {
    const contractScan = deps.contractScan;
    if (!contractScan) {
      // Never recorded without the scan: the report would miss source readers for good.
      console.warn('[AppManager] context migration waits: no contract scanner was handed in (initAppManager opts.contractScan)');
      return;
    }
    try {
      const auth = deps.auth();
      const apps: ContextMigrationApp[] = [];
      for (const m of deps.apps().getAll()) {
        apps.push({
          appId: m.id, scope: String(deps.apps().getScopeId(m.id) ?? m.scopeId), dir: m.appDir, context: m.context ?? [],
          installationId: await deps.installationIdOf(m.id),
        });
      }
      const r = await migratePhase5Context({
        dataDir: deps.dataDir,
        kv: () => defaultKv() as never,
        store: new ContextStore(deps.dataDir),
        vault: new CredentialVault({ dataDir: deps.dataDir }),
        grants: auth.grants,
        apps: () => apps,
        scan: (app, keys) => {
          const m = deps.apps().getById(app.appId);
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
  };
}

/**
 * Whether an app holds `shell.flight` (owner, 2026-12-23; FlightPorts.grants): it requests it in its
 * manifest (PermissionManager, ENFORCED) AND the owner granted it to this installation (GrantStore, as
 * the Authorizer decides a privileged permission). Declaring it alone opens nothing.
 */
export function flightPermission(deps: {
  permissions: Pick<PermissionManager, 'hasPermission'>;
  grants: () => Pick<AuthServices['grants'], 'get'>;
  binding: (appId: string) => Promise<AppGrantBinding>;
}): (appId: string) => Promise<boolean> {
  return async (appId) => {
    if (!deps.permissions.hasPermission(appId, FLIGHT_PERMISSION)) return false;
    try {
      return appGrantCounts(await deps.grants().get({ kind: 'app', id: appId }, FLIGHT_PERMISSION), await deps.binding(appId));
    } catch (err) {
      console.warn(`[AppManager] ${appId}: the ${FLIGHT_PERMISSION} grant could not be read (${(err as Error).message}): no flight`);
      return false;
    }
  };
}

// ─── Window flight outside the `desktop` composition (D2) ───────────────────

function presentationUnavailable(): never {
  throw Object.assign(new Error('window flight is a Web Shell presentation: unavailable in this composition'), { code: 'presentation-unavailable' });
}
/** The `server` composition builds no flight tracker: every member answers `presentation-unavailable` (flight/types.ts). */
const NO_FLIGHT: FlightTracker & FlightRules = {
  updateFlight: presentationUnavailable, notifyFlight: presentationUnavailable, landFlight: presentationUnavailable,
  takeOffActivity: presentationUnavailable, getFlights: presentationUnavailable,
  assertMayFly: presentationUnavailable, assertFlightRoom: presentationUnavailable, normalize: presentationUnavailable, clone: presentationUnavailable,
};

let composed = false;
/** Hand every factory and collaborator in. Idempotent; runs when the barrel loads. */
export function composeKernel(): void {
  if (composed) return;
  composed = true;
  installAuthServicesFactory(createAuthServices);
  installAppHostServicesFactory(createAppHostServices);
  installNotificationDeps({
    authorizer: () => createdAuthorizer(),
    windowOwner,
  });
}

function createdAuthorizer(): NotificationAuthorizer {
  // Resolved lazily through the accessor: the notification service may be built before the auth services.
  return getAuthServices().authorizer as NotificationAuthorizer;
}
