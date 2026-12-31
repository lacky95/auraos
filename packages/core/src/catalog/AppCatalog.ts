/**
 * The app catalog (D97 Phase 8, stream D5; contract `types.ts`): installed
 * apps, their manifests and derived projections, the enable state
 * (`os:app-enabled`, keys.ts), the trusted system copy, source mode and
 * install origin, the scope definitions, and the installation binding
 * (`InstallationBinding`, the lead's assignment). Moved verbatim from
 * `AppManager.ts`; the AppManager facade delegates to it.
 *
 * It reaches the rest of the kernel only through `CatalogPorts` and the
 * construction inputs below (`CatalogOptions`), all handed in by the facade
 * (from D7: by `bootSystem()`). Ports are read at call time, so the facade
 * may bind them late (the setup engine is built after the catalog).
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { OsEventBus } from '../ipc/OsEventBus.js';
import type { AppManifest } from '../types/manifest.js';
import type { AppGrantBinding } from '../auth/types.js';
import type { AuthServices } from '../auth/services.js';
import { ALL_CONTEXT_KEYS_SELECTOR, contextKeyGrantPermission, FLIGHT_PERMISSION, ownerUserId, userScope } from '../auth/index.js';
import { TERMINAL_APP_ID } from '../system/systemApps.js';
import type { ExecutionMigrationRow } from '../security/installationSeal.js';
import type { AppInstallation, AppSourceFingerprint } from '../app-hosts/contracts.js';
import type { AppHostServices } from '../app-hosts/services.js';
import { systemIdentityAt } from '../security/systemIdentity.js';
import type { InstallOrigin } from '../nexus/RegistryAuth.js';
import type { SourceModeInfo } from '../nexus/AppSource.js';
import type { PullCredential } from '../nexus/types.js';
import type { ScopeRegistry } from '../scopes/ScopeRegistry.js';
import type { ScopeDefinition, ScopeId, ScopedManifest } from '../scopes/types.js';
import type { OperationalBlock } from '../contract/types.js';
import { AppRegistry } from './AppRegistry.js';
import { ENABLED_KEY } from './keys.js';
import type { AppCatalog, CatalogPorts, EnabledState, InstallationBinding } from './types.js';

/** One finished or undone install of the boot recovery (System Management's `NexusManager.reconcileInstalls`). */
export type InstallRecoveryOutcome = { scope: string; appId: string; outcome: string; detail?: string };

/**
 * What the catalog is built from besides its ports. The readers in `sources`
 * live in other modules' implementation files (app-manager, app-hosts,
 * context); they are handed in instead of imported, so the catalog does not
 * entangle with app-manager (`core-module-cycle`) nor deep-import
 * (`core-deep-import`). The last three are wave-1 bridges into the facade
 * that D7 replaces (lifecycle slots, mounts' `app:installed` subscription,
 * the auth services port).
 */
export interface CatalogOptions {
  /** The scope registry (system, global, user); the catalog owns the handle. */
  scopeRegistry: ScopeRegistry;
  /** Phase 6 O: the settings overlay's apps dir (release/paths.ts `overlayApps`). */
  overlayAppsDir: string;
  /** The start gate's audit of a refused app (D48, D108; AppRegistry `onBlocked`). */
  onBlocked?: (block: OperationalBlock) => void;
  /** Phase 7a: install recovery at boot, from the composition point (opts.installRecovery). */
  installRecovery: (() => InstallRecoveryOutcome[]) | null;
  /** The registry credential resolver (nexus resolvePullCredential), from the composition root. */
  pullCredential: ((origin: InstallOrigin | null, image: string, secret: (key: string) => Promise<string | null>) => Promise<PullCredential | null>) | null;
  sources: {
    /** app-manager/contracts.ts `effectiveSourceMode`. */
    effectiveSourceMode(scope: ScopeDefinition, manifest: ScopedManifest): SourceModeInfo;
    /** app-manager/contracts.ts `installRecordPath`. */
    installRecordPath(scopeDataDir: string, appId: string): string;
    /** app-manager/AppIdentity.ts `readOriginId`. */
    readOriginId(manifestPath: string): string | null;
    /** app-hosts/sourceFingerprint.ts `appSourceFingerprint`. */
    appSourceFingerprint(scope: ScopeDefinition, appId: string): AppSourceFingerprint;
    /** A Context secret for a pull credential (`ContextStore.get`). */
    secret(key: string): Promise<string | null>;
  };
  /**
   * D117 R4 (owner: runAs sealing): the execution seal migration over the installations of these apps
   * (security/installationSeal.ts `migrateExecutionSeals`), from the composition root. Absent: none (tests).
   * `dryRun`: the read-only inventory (the owner's seal report), nothing written, nothing audited.
   */
  executionSealMigration?: (input: { appIds: string[]; registry: AppHostServices['registry']; audit: Pick<AuthServices, 'audit'>['audit']; dryRun?: boolean }) => Promise<ExecutionMigrationRow[]>;
  /** The grants and audit of the grant installation migration (S1). */
  auth: () => Pick<AuthServices, 'grants' | 'audit' | 'users'>;
  /** After the App Host migration: the lifecycle's adopted-instance slots (AppManager `settleAdoptedSlots`). */
  settleAdoptedSlots: () => Promise<void>;
  /** An install/update replaced the app's directory: re-bind every mount of it (MountManager `rebindTarget`). */
  rebindMounts: (appId: string) => void;
  /**
   * An uninstall or a scope delete removed the app: detach every bind of it and drop its declarations
   * (MountManager `removeTarget`). Absent: nothing to release (tests).
   */
  releaseMountTarget?: (appId: string) => void;
}

export class AppCatalogService implements AppCatalog, InstallationBinding {
  /** The registry handle (the facade's `registry` field points here). */
  readonly registry: AppRegistry;
  private readonly scopeRegistry: ScopeRegistry;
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

  constructor(private readonly opts: CatalogOptions, private readonly ports: CatalogPorts) {
    this.scopeRegistry = opts.scopeRegistry;
    this.registry = new AppRegistry(this.scopeRegistry.getAll(), {
      // Phase 6 O: the owner's grants (settings overlay), applied to every scope's manifests.
      overlayAppsDir: opts.overlayAppsDir,
      ...(opts.onBlocked ? { onBlocked: opts.onBlocked } : {}),
    });
  }

  /** Whether the App Host boot migration ran (the lifecycle's adoption retry settles slots only then). */
  get hostsReady(): boolean {
    return this.appHostsReady;
  }

  // ─── App Hosts ──────────────────────────────────────────────────────────
  // Never fatal: a Valkey problem must not stop an app starting on the proxy
  // route, and the boot migration repairs anything missed here.

  /** Before the first manifest scan: load which protected hosts are accepted. */
  async prepareAppHostGuard(): Promise<void> {
    try {
      const hosts = this.ports.appHosts();
      hosts.manifestHostNames = () => this.registry.getAll().flatMap((m) => m.hosts.map((h) => h.name));
      hosts.guard.setKnown(await hosts.registry.getKnownManifestHosts());
      this.registry.setHostGuard(hosts.guard);
    } catch (err) {
      console.warn(`[AppManager] app host guard not loaded: ${(err as Error).message}`);
    }
  }

  /** After adoption: installation + host for every app, dead slots freed, adopted instances' slots kept. */
  async migrateAppHosts(): Promise<void> {
    try {
      const { lifecycle } = this.ports.appHosts();
      const { apps, failed } = await lifecycle.migrate(this.getScopeDefinitions());
      for (const f of failed) console.warn(`[AppManager] app host migration failed for ${f}`);
      for (const m of this.registry.getAll()) await this.blockForeignHosts(m.id);
      await this.opts.settleAdoptedSlots();
      this.appHostsReady = true;
      console.log(`[AppManager] app hosts: ${apps} installation(s) checked`);
    } catch (err) {
      console.warn(`[AppManager] app host migration failed: ${(err as Error).message}`);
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
    lifecycle: Pick<AppHostServices['lifecycle'], 'syncDiscovered'> = this.ports.appHosts().lifecycle,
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
      const originId = m?.scopeId === at ? m.originId ?? null : this.opts.sources.readOriginId(manifestPath);
      await lifecycle.syncDiscovered({
        appId, originId, scope: at, source: this.opts.sources.appSourceFingerprint(def, appId),
        // D117 R4: a new system installation is recorded with its shipped declaration (none: no runAs, refused at start).
        ...(at === 'system' ? { systemIdentity: systemIdentityAt(manifestPath) } : {}),
      });
      if (m?.scopeId === at) await this.blockForeignHosts(appId);
      await this.sealAppExecution(appId);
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
    hosts: Pick<AppHostServices, 'registry' | 'lifecycle'> = this.ports.appHosts(),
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
    const { lifecycle, guard } = this.ports.appHosts();
    let blocked = false;
    for (const h of m.hosts) {
      if (await lifecycle.isForeignLabel(appId, h.name)) { guard.block(appId, h.name); blocked = true; }
    }
    if (blocked) this.reloadManifest(appId);
  }

  /** The app's current installation (App Host registry), or null when it cannot be read. */
  async installationIdOf(appId: string, scope: string | undefined = this.registry.getScopeId(appId)): Promise<string | null> {
    if (!scope) return null;
    try { return (await this.ports.appHosts().registry.findInstallation(appId, scope))?.installationId ?? null; }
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
   * S1 (5-main), in kernel init after the App Host migration: every app
   * grant from before 5-main is pinned to the installation it was given to
   * (the app id's installation in the grant's `appScope`; GrantStore
   * `attachInstallations`), audited `grant.migrated`. A grant whose app has
   * no installation is pinned to none: it never counts and no future
   * installation under that id inherits it (grant it again). Idempotent;
   * never fatal: until it ran, those grants do not count (fail closed), and
   * the next boot retries. Waits for the App Host migration.
   */
  /** D117 R4: seal the explicit, valid execution identities once, before any start (idempotent; after the App Host migration). */
  /**
   * D117 R4: the read-only seal report of every installation (the migration's dry run: what is sealed,
   * what would be sealed, what stays refused, system installations pending). Null before the App Host
   * migration ran or without the seal wiring (tests). Writes nothing.
   */
  async executionSealReport(): Promise<ExecutionMigrationRow[] | null> {
    if (!this.opts.executionSealMigration || !this.appHostsReady) return null;
    return this.opts.executionSealMigration({
      appIds: this.registry.getAll().map((m) => m.id), registry: this.ports.appHosts().registry, audit: this.opts.auth().audit, dryRun: true,
    });
  }

  async migrateExecutionSeals(): Promise<void> {
    if (!this.opts.executionSealMigration) return;
    if (!this.appHostsReady) {
      console.warn('[AppManager] execution seal migration waits for the App Host migration: unsealed installations stay refused until it ran');
      return;
    }
    try {
      await this.opts.executionSealMigration({
        appIds: this.registry.getAll().map((m) => m.id), registry: this.ports.appHosts().registry, audit: this.opts.auth().audit,
      });
    } catch (err) {
      console.warn(`[AppManager] execution seal migration failed (unsealed installations stay refused; retried at the next start): ${(err as Error).message}`);
    }
  }

  /**
   * D117 R4: the boot seal migration's rules for one app, after its installation was synced (an install,
   * a reinstall, a clone). A reinstall can bring back a reserved installation record from before R4
   * (`reactivated`): the boot migration lists only the catalog's apps, so that record was never sealed and
   * its start would be refused (`app-identity-unsealed`, missing). Same rules as at boot: only an explicit,
   * valid identity is sealed (audited, journaled); legacy, ambiguous and tampered records stay refused.
   * A failure is logged, never fatal: the record stays unsealed, so its start stays refused (fail closed).
   */
  private async sealAppExecution(appId: string): Promise<void> {
    if (!this.opts.executionSealMigration) return;
    try {
      await this.opts.executionSealMigration({ appIds: [appId], registry: this.ports.appHosts().registry, audit: this.opts.auth().audit });
    } catch (err) {
      console.warn(`[AppManager] execution seal of ${appId} failed (its start stays refused until the next boot or the owner's run-as): ${(err as Error).message}`);
    }
  }

  async migrateGrantInstallations(): Promise<void> {
    if (!this.appHostsReady) {
      console.warn('[AppManager] grant installation migration waits for the App Host migration: app grants from before 5-main do not count until it ran');
      return;
    }
    try {
      const auth = this.opts.auth();
      const hosts = this.ports.appHosts().registry;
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
   * Owner 2026-12-23, in kernel init after the grant installation migration:
   * `system.overlay` was declared but never checked; `shell.flight` replaces
   * it and only counts once the owner grants it. Every app installed now that
   * requests it (either name: the manifest schema reads the old one as the
   * new one) gets the grant once, pinned to its installation, audited
   * `grant.migrated`, so the flights that work today keep working. Later
   * installs ask the owner. Stored grants of the old name were renamed by
   * GrantStore `migrateLegacy` (auth services). Idempotent (GrantStore
   * `grantOnce`); never fatal: until it ran, those apps open no flight, and
   * the next boot retries. Waits for the App Host migration (installations).
   */
  async migrateFlightGrants(): Promise<void> {
    if (!this.appHostsReady) {
      console.warn(`[AppManager] ${FLIGHT_PERMISSION} migration waits for the App Host migration: apps that request it open no flight until it ran`);
      return;
    }
    try {
      const auth = this.opts.auth();
      const apps: Array<{ appId: string; appScope: string; installationId: string }> = [];
      for (const m of this.registry.getAll()) {
        if (!m.permissions.includes(FLIGHT_PERMISSION)) continue;
        const appScope = this.registry.getScopeId(m.id) ?? m.scopeId;
        const installationId = await this.installationIdOf(m.id, appScope);
        if (!installationId) {
          // Nothing to pin a grant to (S1): this app asks the owner like a later install.
          console.warn(`[AppManager] ${FLIGHT_PERMISSION} migration: ${m.id} has no installation in scope ${appScope}; the owner grants it later`);
          continue;
        }
        apps.push({ appId: m.id, appScope: String(appScope), installationId });
      }
      const r = await auth.grants.grantOnce('shell.flight-2026-12-23', FLIGHT_PERMISSION, apps);
      for (const g of r.granted) {
        const message = `granted ${FLIGHT_PERMISSION} to ${g.appId} (it requested flights when they became a grant), pinned to installation ${g.installationId}`;
        console.log(`[AppManager] ${message}`);
        await auth.audit.record({
          by: { kind: 'system' }, action: 'grant.migrated', target: `app:${g.appId}`,
          detail: { subject: `app:${g.appId}`, permission: FLIGHT_PERMISSION, appScope: g.appScope, installationId: g.installationId, message },
        }).catch(() => undefined);
      }
    } catch (err) {
      console.warn(`[AppManager] ${FLIGHT_PERMISSION} migration failed: ${(err as Error).message}`);
    }
  }

  /**
   * Owner 2026-12-31: the owner's System Terminal gets every Context key by
   * default (`context.key:*`, also future keys), once (GrantStore `grantOnce`):
   * in kernel init before any start, or at the owner's setup on a new system.
   * It is an ordinary Context key grant: listed by `aura get ctx`, revocable,
   * and a revoke stays. Only for the owner: a member's Terminal gets nothing
   * by default, since `*` includes the System Context. Protected keys never
   * match. Audited `grant.default`; never throws. Without an owner or a
   * Terminal installation the marker stays unset, so it is retried.
   */
  async grantTerminalContextOnce(): Promise<void> {
    if (!this.appHostsReady || !this.registry.getById(TERMINAL_APP_ID)) return;
    const permission = contextKeyGrantPermission(ALL_CONTEXT_KEYS_SELECTOR);
    try {
      const auth = this.opts.auth();
      // The built-in Terminal only: an app that shadows its id asks the owner.
      if (this.registry.getScopeId(TERMINAL_APP_ID) !== 'system' || !(await auth.users.hasOwner())) return;
      const installationId = await this.installationIdOf(TERMINAL_APP_ID, 'system');
      if (!installationId) return;
      const user = ownerUserId();
      const r = await auth.grants.grantOnce('terminal-context-all-2026-12-31', permission, [{ appId: TERMINAL_APP_ID, appScope: 'system', installationId }], {
        scope: userScope(user), context: { mode: 'future' },
      });
      for (const g of r.granted) {
        const message = `granted ${permission} to ${g.appId} for the owner (the Terminal's default), pinned to installation ${g.installationId}`;
        console.log(`[AppManager] ${message}`);
        await auth.audit.record({
          by: { kind: 'system' }, action: 'grant.default', target: `app:${g.appId}`,
          detail: { subject: `app:${g.appId}`, permission, appScope: g.appScope, installationId: g.installationId, user, mode: 'future', message },
        }).catch(() => undefined);
      }
    } catch (err) {
      console.warn(`[AppManager] the Terminal's default Context grant failed, retried at the next start: ${(err as Error).message}`);
    }
  }

  // ─── Enable state (`os:app-enabled`) ─────────────────────────────────────

  isEnabled(appId: string): boolean {
    return !this.disabled.has(appId);
  }

  /** Returns an explicit `{ appId → boolean }` map for every known app. */
  getEnabledState(): EnabledState {
    const out: EnabledState = {};
    for (const m of this.registry.getAll()) out[m.id] = !this.disabled.has(m.id);
    return out;
  }

  /** Bulk seed (tests; `init()` hydrates from the KV). Accepts `{ appId → boolean }`. */
  setEnabledState(state: EnabledState): void {
    this.disabled = new Set(Object.entries(state).filter(([, v]) => v === false).map(([k]) => k));
  }

  /**
   * The kernel owns `os:app-enabled` (D97, Phase 6 K). Hydrated at the start
   * of `init()`, so its autoStart / warmPool / service loops skip disabled
   * apps from the first tick; missing keys mean enabled. Never throws.
   */
  async hydrateEnabledState(): Promise<void> {
    try {
      const state = await this.ports.kv.getValue<Record<string, boolean>>(ENABLED_KEY.ns, ENABLED_KEY.key);
      if (state) this.setEnabledState(state);
    } catch (err) {
      console.warn(`[AppManager] could not hydrate the enabled state: ${(err as Error).message}`);
    }
  }

  /** Persist the whole map (idempotent if the KV ever drifted). False when the KV write failed. */
  private async persistEnabledState(mutate?: (map: Record<string, boolean>) => void): Promise<boolean> {
    try {
      const kv = this.ports.kv;
      if (mutate) {
        const map = (await kv.getValue<Record<string, boolean>>(ENABLED_KEY.ns, ENABLED_KEY.key)) ?? {};
        mutate(map);
        await kv.set(ENABLED_KEY.ns, ENABLED_KEY.key, map);
      } else {
        await kv.set(ENABLED_KEY.ns, ENABLED_KEY.key, this.getEnabledState());
      }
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
   * Flip the enabled flag, persist it, then emit `app:enabledChanged`.
   * `coordinate` runs after the flip and before the persist: the facade's
   * coordination (enabling re-arms autoStart / warmPool / the service,
   * disabling stops every running instance), so a listener of the event
   * sees the instances already stopped, as before the split.
   */
  async setEnabled(appId: string, enabled: boolean, coordinate?: () => Promise<void>): Promise<{ persisted: boolean }> {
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
    if (enabled) this.disabled.delete(appId);
    else this.disabled.add(appId);
    await coordinate?.();
    // Persisted before the event, so a listener reading the KV sees the new state.
    const persisted = await this.persistEnabledState();
    OsEventBus.emit('app:enabledChanged', { appId, enabled });
    return { persisted };
  }

  // ─── Boot ────────────────────────────────────────────────────────────────

  /** Before the scan: an install a crash interrupted is finished or undone (Phase 7a). */
  recoverInstalls(): void {
    if (!this.opts.installRecovery) return;
    try {
      for (const r of this.opts.installRecovery()) {
        const line = `[AppManager] install recovery: ${r.scope}/${r.appId} ${r.outcome}${r.detail ? ` (${r.detail})` : ''}`;
        if (r.outcome === 'failed') console.error(line); else console.warn(line);
      }
    } catch (err) {
      console.error(`[AppManager] install recovery failed: ${(err as Error).message}`);
    }
  }

  // ─── Sources, scopes ─────────────────────────────────────────────────────

  /** Filesystem root where every app lives. Forwarded from AppRegistry. */
  getAppsDir(): string {
    return this.registry.getAppsDir();
  }

  /** Who may change the active copy's source (nexus/AppSource.ts). Null: not installed. */
  sourceModeOf(appId: string): SourceModeInfo | null {
    const manifest = this.registry.getById(appId);
    if (!manifest) return null;
    return this.opts.sources.effectiveSourceMode(this.scopeRegistry.getById(manifest.scopeId), manifest);
  }

  /** Where the active copy of an app came from (its scope's install record); null for a copy Nexus did not install. */
  installOriginOf(appId: string): InstallOrigin | null {
    const manifest = this.registry.getById(appId);
    if (!manifest) return null;
    try {
      const r = JSON.parse(readFileSync(this.opts.sources.installRecordPath(this.scopeRegistry.getById(manifest.scopeId).dataDir, appId), 'utf-8')) as Record<string, unknown>;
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
    if (!this.opts.pullCredential) return Promise.resolve(null);
    return this.opts.pullCredential(this.installOriginOf(appId), image, (key) => this.opts.sources.secret(key));
  }

  getScopeDefinitions(): ScopeDefinition[] {
    return this.scopeRegistry.getAll();
  }

  /** The ScopeRegistry instance — used by shell API endpoints. */
  getScopeRegistry(): ScopeRegistry {
    return this.scopeRegistry;
  }

  // ─── Manifests ───────────────────────────────────────────────────────────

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
    if (installed) this.opts.rebindMounts(appId);
    // An uninstall (or a scope delete): no consumer may keep a bind of the removed tree (P1, the mount leak).
    else this.opts.releaseMountTarget?.(appId);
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
    this.refreshProjections();
  }

  /** Re-reads every registered manifest whose file changed since it was read (AppRegistry.changedOnDisk). */
  resyncManifests(): string[] {
    const changed = this.registry.changedOnDisk();
    for (const appId of changed) {
      console.log(`[AppManager] ${appId}: app.manifest.json changed on disk, re-reading it`);
      this.registry.reloadFromDisk(appId);
    }
    if (changed.length) this.refreshProjections();
    return changed;
  }

  /**
   * Rebuild everything derived from manifests (`CatalogPorts.projections`, in
   * their order). One method so the set can never drift again: these were
   * previously refreshed by hand at two call sites, and any route that forgot
   * one left it silently stale.
   */
  refreshProjections(): void {
    const all = this.registry.getAll();
    for (const p of this.ports.projections) p.reload(all);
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
  effectiveManifest(appId: string): ScopedManifest | undefined {
    const base = this.registry.getById(appId);
    const setup = this.ports.setup;
    return base && setup ? setup.manifestView(appId, base) : base;
  }

  /**
   * Whether the copy of `appId` that runs now is the active system-scope
   * installation (D29, D45). Never by the id alone: a same-id copy in another
   * scope (a store install or `aura dev`) is a normal app (Q6, D68).
   */
  isTrustedSystemCopy(appId: string): boolean {
    return this.registry.getById(appId)?.scopeId === 'system';
  }
}
