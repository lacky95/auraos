/**
 * `bootSystem()`: the kernel's one bootstrap and composition root, order half
 * (Phase 6 K; D73, D76, D77, D78, D85 A2; D97). Construction lives in
 * `system/compose.ts`. The server layer starts it eagerly: `server.mjs`
 * before it serves, the dev server plugin at startup; never a request (D78).
 *
 * Order (the golden test `test/bootstrap-order.test.mjs` pins it):
 *   0. D94 IC-5: the infrastructure config applied to this process (CA, proxy
 *      routing, env; live reload) before anything can reach the network;
 *      `status.json.infra`. No config: nothing changes;
 *   1. A2: the system identity first (no KV needed; `status.json` carries
 *      `systemId` from its first write), then the `early` step (mode file);
 *   2. the embedded Valkey, the KV seed, the infrastructure seed (D94 O2: the
 *      install config's policy into D64; the bootstrap credentials into the
 *      System Context), the retired admin credential, the notification sweeper;
 *   3. `beforeApps` hooks (base-image readiness, the onboarding card);
 *   4. Context materialize, volumes ensure;
 *   5. the app manager: enable state (owned by AppManager, hydrated in its
 *      init), custom interfaces (D98 R2: built-ins, then the record), then
 *      `init()` (adoption, boot reconciliation, respawn, services);
 *   6. ready: `kernelReadyAt`, then the `ready` hooks, server layer first, Web
 *      Shell hooks only in the `desktop` composition.
 *
 * The handle is pinned on globalThis (`aura.system`): the shell's Vite source
 * copy of core and the `dist` copy are two module instances, and both must
 * find the one boot (the AppManager pin it replaces as the init signal).
 */
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { kvServer, defaultKv, defaultRedis, closeSharedRedis, createRedis, KvServer, kvServerHolding } from '@aura/kv-store';
import { ensureSystemIdentity, reidentifySystem } from './systemIdentity.js';
import { pickSystemName, systemName } from './systemName.js';
import { repairStateDirMode } from './privateDir.js';
import { bootstrapKv } from './kvBootstrap.js';
import { BOOTSTRAP_VERSION, readBootStatus, writeBootStatus } from './status.js';
import { composeAppManager, composeKernel, createInterfaces, createSetupEngine, homeEnvironmentPort, privateHomeForSpawn } from './compose.js';
import { readWritesHeld } from '../release/activate.js';
import { runningRelease } from '../runtimes/spawn/systemTreeArgs.js';
import type {
  BootHook, BootHookContext, BootOptions, BootStatus, Composition, ReidentifyCounts, ReidentifyReport, ShutdownReason, SystemHandle,
} from './types.js';
import { OsEventBus, type OsEvents } from '../ipc/OsEventBus.js';
import { getAppManager, initAppManager, type AppManager } from '../app-manager/AppManager.js';
import { getNexusManager, LOCAL_REGISTRY_HOST, loadSourcesConfig, resolvePullCredential, startNexusCatalogSync } from '../nexus/index.js';
import { getAuthServices, loadOwnerId, retireSharedAdminCredential } from '../auth/services.js';
import { ownerUserId } from '../auth/owner.js';
import { userHomeSubpath } from '../scopes/home.js';
import { getAppHostServices } from '../app-hosts/services.js';
import { createAppHostRegistry } from '../app-hosts/AppHostRegistry.js';
import { rekeyExecutionSeal } from '../security/installationSeal.js';
import { noteSealEpoch } from '../security/SealedPolicyRecord.js';
import { getNotificationService } from '../notifications/NotificationService.js';
import { ContextStore } from '../context/ContextStore.js';
import { VolumeStore } from '../context/VolumeStore.js';
import { scanContractSources } from '../contract/sourceScan.js';
import { ThemeManager } from '../theme/ThemeManager.js';
import { keymapRegistry } from '../keymap/index.js';
import { createFlightTracker } from '../flight/index.js';
import { DEFAULT_WORKSPACE_STATE } from '../types/workspace.js';
import { migrateUserData } from '../users/userData.js';
import { loadInfrastructure } from '../infra/kernel.js';
import { seedInfraPolicy } from '../infra/policy.js';
import { importBootstrapCredentials } from '../infra/credentials.js';
import { baseImageBuildInfra, sweepInfraRuns, watchHeldInfraRuns } from '../infra/build.js';
import { infraValidatedRecord } from '../infra/validated.js';
import {
  commitIdentityKey, defaultIdentityKeyFile, ensureIdentityKey, identityKeyStatus, nextIdentityKeyFile,
} from '../auth/identityKey.js';
import { ValkeyUserStore } from '../auth/ValkeyUserStore.js';
import { LoginSessionStore } from '../auth/LoginSessionStore.js';
import { ClientSessionStore } from '../auth/ClientSessions.js';
import { ApiKeyStore } from '../auth/ApiKeyStore.js';
import { removeSetupTickets } from '../auth/setupTickets.js';
import { ValkeyApprovalStore } from '../approvals/ValkeyApprovalStore.js';
import { AdminAudit } from '../auth/AdminAudit.js';
import { runUserIdMigrationAtBoot, userIdMigrationReidentifyRefusal } from '../auth/userIdMigration.js';
import { SecurityPolicyStore } from '../security/SecurityPolicyStore.js';
import { RuntimeSettingsStore } from '../runtimes/settingsStore.js';
import { baseImageDaemonOps, holderContainerGone } from '../runtimes/index.js';
import { RuntimeRegistry } from '../runtimes/registry.js';
import { removeSessionSecrets } from '../runtimes/spawn/sessionArgs.js';
import { CapabilityRegistryStore } from '../capabilities/CapabilityRegistryStore.js';
import { SetupConfigStore } from '../setup/store.js';
import { commitMasterKey, ensureNextMasterKey, masterKeyFile, masterKeyFromEnv, readMasterKeyFile } from '../context/seal.js';
import { resealContextValues } from '../context/reseal.js';
import { instanceTokenKeyFile, rotateInstanceTokenKey } from '../app-manager/InstanceTokens.js';
import { BASE_IMAGE_BUILD_TIMEOUT_MS, BaseImage } from '../builds/index.js';

const SYSTEM_KEY = Symbol.for('aura.system');
/** Docker stops after 10 s; the kernel shutdown stays under it. */
export const SHUTDOWN_BUDGET_MS = 8_000;
/** Of which the hooks (the desktop save) get at most this much. */
export const SHUTDOWN_HOOKS_MS = 3_000;

interface SystemState {
  handle: SystemHandle;
  opts: BootOptions & { dataDir: string; composition: Composition };
  status: BootStatus;
  hooks: BootHook[];
  ctx: BootHookContext;
  ready: boolean;
  stopping: Promise<void> | null;
  readyAt: Map<string, string>;
}
type G = typeof globalThis & { [SYSTEM_KEY]?: SystemState };

const now = () => new Date().toISOString();

/** The running system, or null before `bootSystem()` ran in this process. */
export function getSystem(): SystemHandle | null {
  return (globalThis as G)[SYSTEM_KEY]?.handle ?? null;
}

/** The composition this process serves: `AURA_COMPOSITION`, default `desktop` (D76; D64 entry `composition`). */
export function compositionFromEnv(env: NodeJS.ProcessEnv = process.env): Composition {
  return env['AURA_COMPOSITION'] === 'server' ? 'server' : 'desktop';
}

/**
 * Boot the kernel once per process. Idempotent: a second call (another module
 * copy, a hot-swapped build) gets the same handle; its hooks are added.
 */
export function bootSystem(options: BootOptions): SystemHandle {
  const g = globalThis as G;
  const existing = g[SYSTEM_KEY];
  if (existing) {
    for (const h of options.hooks ?? []) existing.handle.onReady(h);
    return existing.handle;
  }
  composeKernel();
  const dataDir = options.dataDir ?? process.env['AURA_DATA_DIR'] ?? '/data';
  const composition = options.composition ?? compositionFromEnv();
  const opts = { ...options, dataDir, composition };
  // 8.SR L-B: the last boot was an older kernel (no sealed-record generations, e.g. a rollback): new mark
  // epoch, so the sealed records it wrote are adopted, not refused as replays. Read before this boot's status.
  try { if (noteSealEpoch(defaultIdentityKeyFile(dataDir), readBootStatus(dataDir))) console.log('[boot] sealed records: an older kernel ran since the last boot; new generation epoch'); }
  catch (err) { console.warn(`[boot] sealed-record generation epoch not checked: ${(err as Error).message}`); }
  const status: BootStatus = {
    v: 1, bootstrapVersion: BOOTSTRAP_VERSION, pid: process.pid,
    systemId: null, identity: { ok: false },
    entry: opts.entry, composition,
    // Phase 6 L: the release this process serves (os/release-entry.sh's /workspace); null in the Developer layout.
    release: safe(() => { const r = runningRelease(); return r ? { id: r.id, commit: r.commit ?? '' } : null; }, null),
    systemMode: safe(() => opts.systemMode?.() ?? null, null),
    startedAt: now(), kernelReadyAt: null,
    // Phase 6b U: a release activation that has not accepted writes yet boots held.
    acceptingWrites: readWritesHeld(dataDir) === null, acceptingWritesAt: null,
    appManagers: 0, kv: { embedded: true, version: null },
    accessMode: safe(() => opts.accessMode?.() ?? null, null),
    services: {}, firstRequestAt: null, hooks: {}, infra: null, sealGenerations: 1,
  };
  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;
  const ready = new Promise<void>((res, rej) => { resolveReady = res; rejectReady = rej; });
  ready.catch(() => undefined); // observed through status(); no unhandled rejection
  const state: SystemState = {
    handle: null as unknown as SystemHandle, opts, status, hooks: [...(opts.hooks ?? [])],
    ctx: { dataDir, freshInstall: false, composition }, ready: false, stopping: null, readyAt: new Map(),
  };
  state.handle = {
    ready,
    isReady: () => state.ready,
    status: () => ({ ...state.status, services: { ...state.status.services }, hooks: { ...state.status.hooks } }),
    onReady: (hook) => {
      state.hooks.push(hook);
      if (state.ready && (hook.phase ?? 'ready') === 'ready') void runHook(state, hook);
    },
    shutdown: (reason = 'stop') => shutdownSystem(reason),
    restartKernel: () => restartKernel(),
    noteFirstRequest: () => {
      if (state.status.firstRequestAt) return;
      state.status.firstRequestAt = now();
      save(state);
    },
    acceptWrites: () => {
      if (state.status.acceptingWrites) return;
      state.status.acceptingWrites = true;
      state.status.acceptingWritesAt = now();
      save(state);
      // D121 O10 (OQ-2): an accepted update (a held release's writes accepted) is a GC boundary.
      void Promise.resolve().then(() => getAppManager().collectGarbage('update-accepted'))
        .catch((err: unknown) => console.warn(`[system] runtime gc after the accepted update failed: ${(err as Error).message}`));
    },
    // D4: the one `aura-base` image of this process (was BaseImage's own globalThis pin).
    // D94: its fallback build gets the release build's infrastructure inputs (proxy, CA, mirrors, BuildKit secrets, DNS-1).
    baseImage: new BaseImage({ dataDir, infra: (runId) => baseImageBuildInfra({ runId, dataDir }), daemon: baseImageDaemonOps({ pullTimeoutMs: BASE_IMAGE_BUILD_TIMEOUT_MS }) }),
  };
  g[SYSTEM_KEY] = state;
  // 0. D94 IC-5: infrastructure before any outbound call (synchronous: nothing else ran yet).
  try {
    status.infra = loadInfrastructure({
      dataDir, watch: !opts.kernel,
      // The local registry's Docker name: the @aura/* seed (sdk-bootstrap), `aura sdk install` and oras go direct.
      noProxyExtra: [LOCAL_REGISTRY_HOST],
      onChange: (infra) => { state.status.infra = infra; save(state); },
    });
  } catch (err) {
    status.infra = {
      configured: true, digest: null, state: 'failed', corporateCas: 0, proxy: 'off', kernelProxy: false,
      restartRequired: false, issues: [(err as Error).message], appliedAt: null,
    };
  }
  if (status.infra.state !== 'none') console.log(`[boot] infrastructure ${status.infra.state}${status.infra.issues.length ? `: ${status.infra.issues.join('; ')}` : ''}`);
  save(state);
  if (opts.handleSignals) installSignalHandlers();
  void (async () => {
    try {
      if (opts.kernel) {
        await opts.kernel(state.ctx);
        state.status.kernelReadyAt = now();
        save(state);
      } else {
        await bootKernel(state, { first: true });
      }
      state.ready = true;
      resolveReady();
      if (!opts.kernel) watchServices(state);
      for (const layer of ['server', 'webshell'] as const) {
        for (const hook of state.hooks) {
          if ((hook.phase ?? 'ready') === 'ready' && hook.layer === layer) void runHook(state, hook);
        }
      }
    } catch (err) {
      state.status.error = (err as Error).message;
      save(state);
      console.error(`[boot] kernel boot failed: ${(err as Error).stack ?? err}`);
      rejectReady(err as Error);
    }
  })();
  return state.handle;
}

function safe<T>(fn: () => T, fallback: T): T {
  try { return fn(); } catch { return fallback; }
}

function save(state: SystemState): void {
  writeBootStatus(state.opts.dataDir, state.status);
}

/** A Web Shell hook runs only in the `desktop` composition (D76). */
function hookApplies(state: SystemState, hook: BootHook): boolean {
  return hook.layer === 'server' || state.opts.composition === 'desktop';
}

async function runHook(state: SystemState, hook: BootHook): Promise<void> {
  if (!hookApplies(state, hook)) return;
  try {
    await hook.run(state.ctx);
    state.status.hooks[hook.name] = { layer: hook.layer, ok: true, at: now() };
  } catch (err) {
    console.warn(`[boot] ${hook.layer} hook ${hook.name} failed: ${(err as Error).message}`);
    state.status.hooks[hook.name] = { layer: hook.layer, ok: false, at: now(), error: (err as Error).message };
  }
  save(state);
}

/**
 * D116 M2: resumes an unfinished user-id migration journal or runs the one the owner armed, before
 * anything reads the owner's id (auth/userIdMigration.ts). Its own stores on the shared connection, so
 * no composed service's boot work (`migrateIdentityRecords`) races it. Never blocks the boot.
 */
async function userIdMigrationStep(state: SystemState): Promise<void> {
  const redis = () => defaultRedis();
  const identityKeyFile = defaultIdentityKeyFile(state.opts.dataDir);
  const r = await runUserIdMigrationAtBoot({
    dataDir: state.opts.dataDir, homeSubpath: userHomeSubpath, redis,
    users: new ValkeyUserStore({ identityKeyFile, redis }),
    loginSessions: new LoginSessionStore({ identityKeyFile, redis }),
    clientSessions: new ClientSessionStore({ redis }),
    approvals: new ValkeyApprovalStore({ redis }),
    audit: new AdminAudit(redis),
  });
  if (r.ran === 'none') return;
  state.status.userIdMigration = { ...r, at: now() };
  save(state);
  (r.ran === 'failed' ? console.warn : console.log)(`[boot] D116 user-id migration: ${r.ran}${r.journal ? ` (${r.journal})` : ''}${r.error ? `: ${r.error}` : ''}`);
}

/** Steps 1–5; `first: false` is the soft restart (identity, KV and seeds are already up). */
async function bootKernel(state: SystemState, { first }: { first: boolean }): Promise<void> {
  const { dataDir } = state.opts;
  const st = state.status;
  if (first) {
    // 0b. C13 P5: a Normal install made before the installer fix has <data>/aura 0700/0750 (root): the owner's home seed
    // (run as the owner's uid) could not reach /data/aura/home. Exactly those shapes become 0755; nothing else changes.
    const stateDir = repairStateDirMode(dataDir);
    if (stateDir === 'repaired') console.log(`[boot] state dir ${dataDir}/aura was 0700/0750 (pre-fix install): repaired to 0755 (the owner's home seed can reach the homes root)`);
    else if (stateDir === 'failed') console.warn(`[boot] state dir ${dataDir}/aura could not be checked or repaired to 0755: if it is 0700/0750 the owner's home seed fails (EACCES)`);
    // 1. A2 (D85): the identity first. Never blocks boot: a broken system.json is reported.
    try {
      st.systemId = ensureSystemIdentity(dataDir).systemId;
      st.identity = { ok: true };
      console.log(`[boot] system identity ${st.systemId}`);
    } catch (err) {
      st.identity = { ok: false, error: (err as Error).message };
      console.warn(`[boot] system identity unavailable: ${(err as Error).message}`);
    }
    // D164: the readable name beside it, picked on the first boot. A label only: it never blocks a boot either.
    console.log(`[boot] system name ${systemName(dataDir) ?? '(none)'}`);
    save(state);
    try { state.opts.early?.(dataDir); }
    catch (err) { console.warn(`[boot] early step failed: ${(err as Error).message}`); }
    st.systemMode = safe(() => state.opts.systemMode?.() ?? null, st.systemMode);
    st.accessMode = safe(() => state.opts.accessMode?.() ?? null, st.accessMode);

    // 2. Embedded Valkey before anything reads OS state.
    await kvServer.start({ dataDir: `${dataDir}/kv` });
    try {
      const kv = defaultKv();
      try { state.ctx.freshInstall = !(await kv.exists('os', 'theme')); }
      finally { await kv.close().catch(() => undefined); }
    } catch { /* treat as an existing install */ }
    st.kv.version = await valkeyVersion();
    // D116 M1: the owner's id from the sealed owner index (written once: an existing owner keeps its id, a fresh
    // installation reserves a UUIDv7 for its owner setup), before anything places or spawns the owner's state.
    await userIdMigrationStep(state);
    try { await loadOwnerId(getAuthServices()); }
    catch (err) { console.warn(`[boot] the owner index could not be loaded: ${(err as Error).message}`); }
    await bootstrapKv({
      dataDir,
      deps: {
        theme: {
          themeIdDark: ThemeManager.DEFAULT_THEME_ID_DARK,
          themeIdLight: ThemeManager.DEFAULT_THEME_ID_LIGHT,
          colorMode: ThemeManager.DEFAULT_COLOR_MODE,
        },
        workspaces: DEFAULT_WORKSPACE_STATE,
        migrateUserData: (kv, dir) => migrateUserData(kv as never, { ownerId: ownerUserId(), dataDir: dir }),
      },
    });
    // D94: the install seed (policy, O2) and the bootstrap credentials (O3) into their stores; never blocks boot.
    // A crashed build's secret files (infra/run) never outlive it (D94 §6.3).
    try { sweepInfraRuns(dataDir); } catch { /* none */ }
    watchHeldInfraRuns(dataDir, holderContainerGone);
    if (st.infra?.configured) {
      try {
        const auth = getAuthServices();
        await seedInfraPolicy(dataDir, { securityPolicy: auth.securityPolicy, audit: auth.audit });
        const imp = await importBootstrapCredentials({ dataDir });
        if (imp.imported.length) {
          await auth.audit.record({ by: { kind: 'operator' }, action: 'infra.credentials-imported', outcome: 'ok', detail: { names: imp.imported } });
        }
        st.infra = { ...st.infra, credentialsImported: imp.bootstrapRefsLeft === 0 };
        save(state);
      } catch (err) {
        console.warn(`[boot] infrastructure seed failed: ${(err as Error).message}`);
        st.infra = { ...st.infra, state: 'degraded', issues: [...st.infra.issues, `seed: ${(err as Error).message}`] };
        save(state);
      }
    }
    // D50: the shared admin credential is retired; never blocks boot.
    try { void retireSharedAdminCredential(getAuthServices(), dataDir); }
    catch (err) { console.warn(`[boot] retiring the admin credential failed: ${(err as Error).message}`); }
    // Notifications: the expiry sweeper. A failure never blocks boot.
    try { getNotificationService().start(); }
    catch (err) { console.warn(`[boot] notification service start failed: ${(err as Error).message}`); }

    // 3. Before the apps: the base-image readiness (container spawns wait for it).
    for (const hook of state.hooks) {
      if (hook.phase === 'beforeApps') await runHook(state, hook);
    }

    // 4. Context files and volume dirs before any spawn mounts them.
    try { await new ContextStore(dataDir).materializeAll(); }
    catch (err) { console.warn(`[boot] context materialize failed: ${(err as Error).message}`); }
    try { await new VolumeStore(dataDir).ensureAll(); }
    catch (err) { console.warn(`[boot] context volumes ensure failed: ${(err as Error).message}`); }
  }

  if (!first) {
    // Soft restart: an owner-armed user-id migration (D116 M2) runs here, every instance already stopped.
    await userIdMigrationStep(state);
    try { await loadOwnerId(getAuthServices()); }
    catch (err) { console.warn(`[boot] the owner index could not be loaded: ${(err as Error).message}`); }
  }

  // 5. The app manager. R1: the Interface Registry first (the manager reads it as
  // InterfaceCatalog; the writer reaches its lifecycle calls and the custom store).
  // ── D7 composition region: the modules are built in compose.ts `composeAppManager` (COMPOSITION.md),
  // the facade only stores them (`initAppManager` pins it). Collaborators are handed in here (D97). ──
  let built: AppManager | null = null;
  const interfaces = createInterfaces(() => built);
  const mgr = composeAppManager({
    appsDir:      process.env['AURA_APPS_DIR']      ?? '/workspace/apps',
    dataDir,
    baseRootfs:   process.env['AURA_BASE_ROOTFS']   ?? '/os/base-rootfs',
    toolchainDir: process.env['AURA_TOOLCHAIN_DIR'] ?? '/os/toolchain',
    portStart:    Number(process.env['AURA_APP_PORT_START'] ?? 4001),
    portEnd:      Number(process.env['AURA_APP_PORT_END']   ?? 4999),
    shellPort:    Number(process.env['AURA_SHELL_PORT']     ?? 3000),
    // Collaborators handed in (D97): never imported by Execution.
    contractScan: scanContractSources,
    auth: getAuthServices,
    appHosts: getAppHostServices,
    // Phase 7a: installs a crash interrupted are finished or undone before the registry scan (journaled exchange).
    installRecovery: () => getNexusManager().reconcileInstalls(),
    // The registry credentials of an app's images (nexus), handed in (D97: no app-manager -> nexus import).
    pullCredential: (origin, image, secret) => resolvePullCredential(origin, image, { sources: loadSourcesConfig, secret }),
    // D108: the setup engine (its start gate, the setup API's service).
    setup: (m) => createSetupEngine(m, { home: homeEnvironmentPort(m) }),
    // D107-a (D108 P9): the Private Home of a start, from the setup's effective configuration.
    privateHome: privateHomeForSpawn(() => getAppManager()),
    ...(state.opts.developerMode ? { developerMode: state.opts.developerMode } : {}),
    probeIdmappedMounts: true,
    // D2 (D97): presentation only in `desktop`: the window-flight tracker and the manifest keymap hook.
    ...(state.opts.composition === 'desktop' ? { flight: createFlightTracker, projections: [desktopKeymap] } : {}),
    // D7: the Web Shell's window placement around a restart, likewise `desktop` only.
    ...(state.opts.composition === 'desktop' && state.opts.restartPlacement ? { restartPlacement: state.opts.restartPlacement } : {}),
    interfaces: interfaces.registry,
    customInterfaces: interfaces.custom,
    // D4: container spawns wait for the process-wide base image.
    baseImage: state.handle.baseImage,
  }, initAppManager);
  built = mgr;
  // ── end of the D7 composition region ──
  st.appManagers = 1;
  // D98 R2: the registry's built-ins come from the manifests; then the custom record.
  try { await interfaces.custom.hydrate(); }
  catch (err) { console.warn(`[boot] could not hydrate custom interfaces: ${(err as Error).message}`); }
  await mgr.init();
  // D80 Option A: the Developer-layout survivors' restart (null in the Developer layout), for the switch's gate.
  const devReport = safe(() => mgr.lifecycle.developerSurvivorReport(), null);
  if (devReport) st.developerSurvivors = devReport;
  if (state.opts.composition === 'desktop') console.log(`[boot] keymap actions: ${keymapRegistry.list().length}`);
  st.kernelReadyAt = now();
  if (st.acceptingWrites) st.acceptingWritesAt ??= st.kernelReadyAt;
  delete st.error;
  refreshServices(state, mgr);
  // RP35-P1: the store catalog syncs in the kernel, after boot and periodically, whether or not the Nexus app runs.
  safe(() => startNexusCatalogSync(), null);
  console.log(`[boot] kernel ready (${state.opts.entry}, ${state.opts.composition})`);
}

/** The `desktop` keymap hook (D2): app keymap actions follow every manifest reload (the kernel never imports the keymap). */
const desktopKeymap = { name: 'keymap', reload: (all: Parameters<typeof keymapRegistry.reloadFromManifests>[0]) => keymapRegistry.reloadFromManifests(all) };

async function valkeyVersion(): Promise<string | null> {
  try {
    const info = await defaultRedis().info('server');
    return info.match(/^valkey_version:(\S+)/m)?.[1] ?? info.match(/^redis_version:(\S+)/m)?.[1] ?? null;
  } catch { return null; }
}

/** Services as `status.json` reports them: every `service` app's instance state. */
function refreshServices(state: SystemState, mgr: AppManager): void {
  const services: BootStatus['services'] = {};
  for (const inst of mgr.getAllInstances()) {
    if (mgr.getManifest(inst.appId)?.componentType !== 'service') continue;
    if (inst.state === 'resumed' && !state.readyAt.has(inst.appId)) state.readyAt.set(inst.appId, now());
    if (inst.state !== 'resumed') state.readyAt.delete(inst.appId);
    const readyAt = state.readyAt.get(inst.appId);
    services[inst.appId] = { state: inst.state, ...(readyAt ? { readyAt } : {}) };
  }
  // A service switched onto this release at boot (LifecycleEngine staleReleaseService) is listed until its new
  // instance is resumed: the release health step waits for it, never passes on its absence.
  for (const appId of safe(() => mgr.lifecycle.releaseSwitchingServices(), [] as string[])) {
    if (!services[appId]) services[appId] = { state: 'switching' };
  }
  state.status.services = services;
  save(state);
}

function watchServices(state: SystemState): void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  OsEventBus.on('app:stateChanged', () => {
    if ((globalThis as G)[SYSTEM_KEY] !== state || timer || state.stopping) return;
    timer = setTimeout(() => {
      timer = null;
      try { refreshServices(state, getAppManager()); } catch { /* restarting */ }
    }, 250);
    timer.unref?.();
  });
}

/**
 * Soft restart: dispose the app manager and run the kernel part again with
 * this module copy's code (the soft-restart route imports the fresh copy).
 * Running instances are the caller's (the route stops them first).
 */
export async function restartKernel(): Promise<void> {
  const state = (globalThis as G)[SYSTEM_KEY];
  if (!state) throw new Error('the kernel is not booted');
  state.ready = false;
  try { getAppManager().dispose(); } catch { /* none */ }
  delete (globalThis as Record<string, unknown>)['__aura_app_manager__'];
  state.status.kernelReadyAt = null;
  save(state);
  await bootKernel(state, { first: false });
  state.ready = true;
}

/**
 * Announce that the OS is about to go down (`os:shuttingDown`, owned by core/system): the one emit the
 * shell's signal shutdown and planned restart use, so the kernel event keeps one owner (D97 A2, 8.B).
 */
export function announceShutdown(event: OsEvents['os:shuttingDown']): void {
  OsEventBus.emit('os:shuttingDown', event);
}

/**
 * One kernel shutdown sequence (D77): the hooks (the desktop save; Web Shell
 * first), the reconciler, the notification sweeper, the KV connection and
 * the embedded Valkey; `status.json` gets `stoppedAt`. Container workloads
 * keep running and are adopted at the next boot; the respawn record (what
 * ran, brought back if it is gone by then) is frozen first (5b RS). Bounded by SHUTDOWN_BUDGET_MS.
 */
export function shutdownSystem(reason: ShutdownReason = 'stop'): Promise<void> {
  const state = (globalThis as G)[SYSTEM_KEY];
  if (!state) return Promise.resolve();
  state.stopping ??= (async () => {
    state.status.stoppingAt = now();
    state.status.stopReason = reason;
    save(state);
    const steps = (async () => {
      const hooks = [...state.hooks.filter((h) => h.layer === 'webshell'), ...state.hooks.filter((h) => h.layer === 'server')]
        .filter((h) => h.shutdown && hookApplies(state, h));
      await bounded((async () => {
        for (const h of hooks) {
          try { await h.shutdown!(); }
          catch (err) { console.warn(`[boot] shutdown hook ${h.name} failed: ${(err as Error).message}`); }
        }
      })(), SHUTDOWN_HOOKS_MS);
      // The respawn record keeps what ran (no-op if a hook already froze it).
      OsEventBus.emit('os:shuttingDown', { restore: true, graceMs: 0 });
      try { getAppManager().dispose(); } catch { /* never booted */ }
      try { getNotificationService().stop(); } catch { /* not started */ }
      await closeSharedRedis().catch(() => undefined);
      await kvServer.stop().catch(() => undefined);
    })();
    await bounded(steps, SHUTDOWN_BUDGET_MS - 500);
    state.ready = false;
    state.status.stoppedAt = now();
    save(state);
    console.log(`[boot] kernel stopped (${reason})`);
  })();
  return state.stopping;
}

/** Wait for `p`, at most `ms` (the timer is cleared, so nothing lingers after the race). */
async function bounded(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([p.catch(() => undefined), new Promise((r) => { timer = setTimeout(r, ms); })]);
  clearTimeout(timer);
}

let signalsInstalled = false;
/** SIGTERM / SIGINT run the one shutdown sequence, then exit 0 (docker stop). */
function installSignalHandlers(): void {
  if (signalsInstalled) return;
  signalsInstalled = true;
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.once(sig, () => {
      void shutdownSystem('stop').finally(() => process.exit(0));
    });
  }
}

// ── D47 / Q-P8-5: `aura system reidentify` ──────────────────────────────────

/**
 * Files in `aura/secrets` that are credentials of the original and that their
 * owners create again at start: the App Host cookie key (shell
 * `app-host-auth.mjs`) and the retired shared admin key (D50, unused).
 */
const RECREATED_SECRETS = ['app-host.key', 'admin.key'] as const;

const parkedKvDirs = (dataDir: string): string[] => {
  try { return readdirSync(dataDir).filter((n) => n.startsWith('kv.redis-')); } catch { return []; }
};

/**
 * D47 copy rule, Q-P8-5: a copied `/data` stops sharing the original's keys
 * and credentials. A host command with the shell stopped: it starts the
 * embedded Valkey on `<dataDir>/kv` itself (refused while one serves it),
 * and stops it again after a SAVE.
 *
 *   rotated      identity.key, instance-token.key, the Context master key
 *                file, the system id and key (system.json, system.key); the
 *                App Host cookie key and the retired admin key are deleted
 *                (re-made at start)
 *   re-MAC'd     every record identity.key MACs (accounts, password policy,
 *                security and runtime policy, capability registry, app setup
 *                records): re-sealed under the new key when it verified with
 *                the old one; one that did not keeps its stored MAC
 *   re-sealed    every sealed Context value (System, app, vaults)
 *   invalidated  login sessions, client sessions and their sid key, API keys
 *                (revoked, records kept), open approvals (cancelled, kept),
 *                setup tickets, session hosts' lifecycle tokens (the relay
 *                keys derive from them); instance tokens die with their key
 *
 * The new identity.key and master key are staged (`*.next`) and replace the
 * old files only after the KV work is saved, so a run that stops half way is
 * simply run again. Refused, before anything changes, when the master key
 * comes from `AURA_CONTEXT_KEY` (the operator's key, not this system's to
 * rotate), and while the owner's user-id migration (D116 M2) is armed or
 * not finalized (the ordering rule: finalize or roll back first).
 * Passwords stay: the copy's accounts sign in as before.
 */
export async function reidentifyData(dataDir: string = process.env['AURA_DATA_DIR'] ?? '/data'): Promise<ReidentifyReport> {
  if (masterKeyFromEnv()) {
    throw new Error('AURA_CONTEXT_KEY is set: the Context master key is the operator\'s and reidentify cannot rotate it. Nothing was changed. Run it without AURA_CONTEXT_KEY (the copy then uses its own key file).');
  }
  const userIdPending = userIdMigrationReidentifyRefusal(dataDir);
  if (userIdPending) throw userIdPending;
  const kvDir = join(dataDir, 'kv');
  const holder = kvServerHolding(kvDir);
  if (holder !== null) throw new Error(`a Valkey (pid ${holder}) serves ${kvDir}: stop the shell first. Nothing was changed.`);

  const notes: string[] = [];
  const identityKeyFile = defaultIdentityKeyFile(dataDir);
  const identityKeyBefore = identityKeyStatus(identityKeyFile);
  if (identityKeyBefore !== 'ok') notes.push(`identity.key was ${identityKeyBefore}: no MAC'd record could verify, every one stays untrusted`);
  const nextIdentity = nextIdentityKeyFile(identityKeyFile);
  ensureIdentityKey(nextIdentity);
  const masterFile = masterKeyFile(dataDir);
  const currentMaster = readMasterKeyFile(masterFile);
  if (!currentMaster) notes.push('no Context master key file: no sealed Context value could be opened');
  const nextMaster = ensureNextMasterKey(masterFile);

  const parked = new Set(parkedKvDirs(dataDir));
  const server = new KvServer();
  await server.start({ dataDir: kvDir });
  if (parkedKvDirs(dataDir).some((n) => !parked.has(n))) {
    await server.stop();
    throw new Error(`${kvDir} held a Redis-format snapshot and was moved aside (KvServer). Restore it first (node os/migrate-redis-to-valkey.mjs recover), then run reidentify again. No key was replaced.`);
  }
  const uri = server.getUri();
  if (!uri) throw new Error('the embedded Valkey did not report its address');
  const redis = createRedis(uri);
  const r = () => redis;
  const tally = (outcome: 'rekeyed' | 'unverified' | 'missing'): ReidentifyCounts => ({
    rekeyed: outcome === 'rekeyed' ? 1 : 0, unverified: outcome === 'unverified' ? 1 : 0,
  });
  let remac: ReidentifyReport['remac'];
  let context: ReidentifyReport['context'];
  let invalidated: Omit<ReidentifyReport['invalidated'], 'setup-tickets' | 'lifecycle-tokens'>;
  try {
    remac = {
      'user-records': await new ValkeyUserStore({ identityKeyFile, redis: r }).rekey(nextIdentity),
      'security-policy': tally(await new SecurityPolicyStore({ identityKeyFile, redis: r }).rekey(nextIdentity)),
      'runtime-policy': tally(await new RuntimeSettingsStore({ identityKeyFile, redis: r, registry: new RuntimeRegistry() }).rekey(nextIdentity)),
      'capability-registry': tally(await new CapabilityRegistryStore({ identityKeyFile, redis: r }).rekey(nextIdentity)),
      'app-config': await new SetupConfigStore({ identityKeyFile, redis: r }).rekey(nextIdentity),
      // D117 (R3): the last validated infrastructure render (infra-proxy's fail-closed source) is MAC'd with identity.key too.
      'infra-validated': tally(await infraValidatedRecord({ identityKeyFile, redis: r }).rekey(nextIdentity)),
      // D117.13 (R4): every installation's execution seal, else every app start is refused after the rekey.
      'installation-execution': await createAppHostRegistry(r).rewriteExecutionSeals((rec) => rekeyExecutionSeal(identityKeyFile, nextIdentity, rec)),
    };
    const sealed = await resealContextValues(redis, currentMaster, nextMaster);
    context = { resealed: sealed.resealed, unopened: sealed.unopened };
    invalidated = {
      'login-sessions': await new LoginSessionStore({ identityKeyFile, redis: r }).revokeAll(),
      'client-sessions': await new ClientSessionStore({ redis: r }).endAll(),
      'api-keys': await new ApiKeyStore(r).revokeAll(),
      'approvals-in-flight': await new ValkeyApprovalStore({ redis: r }).cancelOpen('reidentify'),
    };
    await redis.save();
  } finally {
    await redis.quit().catch(() => redis.disconnect());
    await server.stop();
  }

  // The KV is saved: now the keys it was sealed for replace the old ones.
  commitIdentityKey(identityKeyFile);
  commitMasterKey(masterFile);
  rotateInstanceTokenKey(instanceTokenKeyFile(dataDir));
  const rotated = ['identity.key', 'instance-token.key', 'context/.masterkey'];
  for (const name of RECREATED_SECRETS) {
    const file = join(dataDir, 'aura', 'secrets', name);
    if (!existsSync(file)) continue;
    rmSync(file, { force: true });
    rotated.push(name);
  }
  const lifecycle = removeSessionSecrets(dataDir);
  const tickets = removeSetupTickets(dataDir);
  const { previous, current } = reidentifySystem(dataDir);
  rotated.push('system.json', 'system.key');
  // D164: a copy is another system: it gets a readable name of its own. The identity is already
  // replaced here, so a name that cannot be saved is a note, never a failed reidentify.
  try { pickSystemName(dataDir); rotated.push('system-name.json'); }
  catch (err) { notes.push(`the readable system name could not be replaced (${(err as Error).message}): run \`aura system name new\` once AuraOS runs`); }
  return {
    systemId: { previous, current: current.systemId },
    identityKeyBefore, rotated, remac, context,
    invalidated: { ...invalidated, 'setup-tickets': tickets, 'lifecycle-tokens': lifecycle },
    notes,
  };
}
