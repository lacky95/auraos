/**
 * App installation lifecycle (5.13): what each install, update, uninstall and
 * discovery does to the app's installation record and App Hosts. The files
 * are the Installer's job; nothing here reads or writes a manifest's content
 * beyond what the caller passes in.
 *
 *   update, restart, confirmed move   keep the installation
 *   keep-data uninstall               reserved: routes off, labels held, setup records kept
 *   delete app data                   retired: labels tombstoned for good, setup records deleted
 *   clone, copy, another publisher    a new installation with fresh hosts and no setup (D20, D108)
 *
 * Grants follow the installation (Hotfix 2, S1, until grants are bound to the
 * installation id): deleting an app's data, and any new installation that
 * replaces an earlier one of the same id and scope, revoke the grants given
 * to that id in that scope, before the new installation exists.
 * Saved port exposures (`aura port expose --sticky`) follow it more strictly: a
 * keep-data uninstall ends them too, as it ends the owner's settings of the app.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { scanInstalledIdentities } from '../app-manager/index.js';
import type { ScopeDefinition, ScopeId } from '../scopes/types.js';
import type { AppHostRecord, AppInstallation, AppInstanceScope, AppSourceFingerprint } from './contracts.js';
import { sameAppSource, type AppHostStore } from './AppHostRegistry.js';
import { manifestHostClaim, type ManifestHostGuard } from './manifestHostGuard.js';
import { isProtectedHostName } from '../types/hostRules.js';
import { newInstallationRunAs, type AppRunAs } from '../identity/types.js';
import { systemIdentityAt } from '../security/systemIdentity.js';
import { ownerUserId } from '../auth/owner.js';
import { appSourceFingerprint } from './sourceFingerprint.js';
export { appSourceFingerprint };
import type { ExecutionApproval } from '../identity/execution.js';

export interface AppIdentityFacts {
  appId: string;
  originId: string | null;
  scope: ScopeId;
  source: AppSourceFingerprint;
  /**
   * D117 R4 (owner 2026-12-02 §1): a system-scope app's shipped `systemIdentity.runAs`
   * (`security/systemIdentity.ts` `systemIdentityAt`); a new system installation is recorded with it. Ignored in every other scope.
   */
  systemIdentity?: AppRunAs | null;
}


/** May an install take over what a previous installation left behind? */
export type AppRestoreCheck =
  /** Nothing retained. */
  | { kind: 'none' }
  /** Same origin and source: restore. */
  | { kind: 'restore'; installation: AppInstallation }
  /** The operator must confirm. `installation` is null for data with no record. */
  | { kind: 'confirm'; installation: AppInstallation | null; reason: 'source-changed' | 'unrecorded' }
  /** Another app: its install must not see this data. */
  | { kind: 'deny'; installation: AppInstallation };

const userScope = (userId: string): AppInstanceScope => ({ kind: 'user', userId });

/** A manifest's raw `hosts[].name`, shadowed copies included. Read-only. */
function readManifestHostNames(manifestPath: string): string[] {
  try {
    const m = JSON.parse(readFileSync(manifestPath, 'utf-8')) as { hosts?: unknown };
    if (!Array.isArray(m.hosts)) return [];
    return m.hosts.flatMap((h) => (typeof (h as { name?: unknown })?.name === 'string' ? [(h as { name: string }).name] : []));
  } catch { return []; }
}

export interface AppHostLifecycleOpts {
  /** Revoke the grants given to `appId` in install scope `scope` (GrantStore `revokeAppScope`). */
  revokeAppGrants?: (appId: string, scope: ScopeId) => Promise<unknown>;
  /**
   * D108: delete an installation's desired-configuration records, revoking
   * their vault handles (setup/store.ts `forgetInstallation`). Throws when it
   * cannot; the installation is then not retired, so the delete can repeat.
   */
  forgetSetup?: (installationId: string, userId: string) => Promise<unknown>;
  /**
   * D108: drop what the setup engine keeps in memory for the app in this scope (`SetupGate.forgetApp`): the
   * authorization reads it. Always AFTER the registry holds the change, so a check that starts later reads
   * the new installation and one that started earlier can no longer write.
   */
  forgetSetupState?: (appId: string, scope: ScopeId) => void;
  /**
   * Drop the app's saved port exposures (`PortManager.forgetApp`): the installation they were made for
   * ended. Not on a FIRST installation: the boot migration creates one for every app there already is.
   */
  forgetPorts?: (appId: string, scope: ScopeId) => void;
}

export class AppHostLifecycle {
  /** `<scope>/<appId>` whose files an install is landing right now. */
  private readonly landing = new Set<string>();

  constructor(
    private readonly registry: AppHostStore,
    private readonly guard: ManifestHostGuard | null = null,
    private readonly opts: AppHostLifecycleOpts = {},
  ) {}

  /**
   * The app under `appId` in `scope` is gone or another app now: what was
   * granted to that id there must not pass on. Throws when it cannot, so the
   * caller stops before the next app is installed under the id. Its saved port exposures stay: the caller ends
   * them once the next app has landed (else `sync` does, for another origin).
   */
  async revokeGrants(appId: string, scope: ScopeId): Promise<void> {
    await this.opts.revokeAppGrants?.(appId, scope);
    this.opts.forgetSetupState?.(appId, scope);
  }

  /** What the owner gave the installation that ended: its grants and its saved port exposures. */
  private async endedGrants(appId: string, scope: ScopeId): Promise<void> {
    await this.opts.revokeAppGrants?.(appId, scope);
    this.opts.forgetPorts?.(appId, scope);
  }

  /**
   * An install owns the app's record from its restore check until
   * `completeInstall`. A file-watcher event in that window must not decide the
   * restore on its own, so `syncDiscovered` skips it.
   */
  beginInstall(appId: string, scope: ScopeId): void {
    this.landing.add(`${scope}/${appId}`);
  }
  endInstall(appId: string, scope: ScopeId): void { this.landing.delete(`${scope}/${appId}`); }

  /** `sync` for an app found by a registry event (clone, scaffold, copied dir). */
  async syncDiscovered(app: AppIdentityFacts): Promise<void> {
    if (this.landing.has(`${app.scope}/${app.appId}`)) return;
    await this.sync(app);
  }

  /**
   * Make the app's installation match what is on disk and give it its host.
   * Idempotent: the boot migration and every discovery run through here.
   */
  async sync(app: AppIdentityFacts): Promise<{ installation: AppInstallation; record: AppHostRecord }> {
    const installation = await this.resolveActive(app);
    const record = await this.registry.allocate({
      installation, instanceScope: userScope(installation.userId), isSystemApp: app.scope === 'system',
    });
    return { installation, record };
  }

  private async resolveActive(app: AppIdentityFacts): Promise<AppInstallation> {
    const bound = await this.registry.findInstallation(app.appId, app.scope);
    if (!bound) {
      const reserved = await this.matchingReserved(app);
      if (reserved && sameAppSource(reserved.source, app.source)) return this.reactivated(reserved, app);
      // The first installation keeps what was granted before installations
      // existed; one after an earlier (retired) installation does not.
      if ((await this.registry.listInstallations(app.appId)).some((i) => i.scope === app.scope)) {
        await this.endedGrants(app.appId, app.scope);
      }
      return this.created({ ...app, userId: ownerUserId(), runAs: newInstallationRunAs(app.scope, app.systemIdentity) });
    }
    if (bound.state === 'reserved') {
      if (bound.originId === app.originId && sameAppSource(bound.source, app.source)) return this.reactivated(bound, app);
      await this.endedGrants(app.appId, app.scope);
      return this.created({ ...app, userId: bound.userId, replaces: bound.installationId, runAs: newInstallationRunAs(app.scope, app.systemIdentity) });
    }
    // Active. Two different known origins are two different apps.
    if (bound.originId && app.originId && bound.originId !== app.originId) {
      await this.endedGrants(app.appId, app.scope);
      await this.registry.reserve(bound.installationId);
      return this.created({ ...app, userId: bound.userId, replaces: bound.installationId, runAs: newInstallationRunAs(app.scope, app.systemIdentity) });
    }
    const originId = app.originId ?? bound.originId;
    const sourceChanged = bound.source.kind !== app.source.kind || bound.source.ref !== app.source.ref
      || bound.source.digest !== app.source.digest;
    if (originId === bound.originId && !sourceChanged) return bound;
    return this.registry.updateInstallation(bound.installationId, { originId, source: app.source });
  }

  private async created(input: Parameters<AppHostStore['createInstallation']>[0]): Promise<AppInstallation> {
    const installation = await this.registry.createInstallation(input);
    this.opts.forgetSetupState?.(input.appId, input.scope as ScopeId);
    return installation;
  }

  private async reactivated(installation: AppInstallation, app: AppIdentityFacts): Promise<AppInstallation> {
    await this.registry.reactivate({ installationId: installation.installationId, originId: app.originId, source: app.source });
    return (await this.registry.getInstallation(installation.installationId))!;
  }

  private async matchingReserved(app: AppIdentityFacts): Promise<AppInstallation | null> {
    if (!app.originId) return null;
    const all = await this.registry.listInstallations(app.appId);
    return all.find((i) => i.state === 'reserved' && i.scope === app.scope && i.originId === app.originId) ?? null;
  }

  /** The restore check, run BEFORE an install may carry retained data over. */
  async checkRestore(app: AppIdentityFacts, hasRetainedData: boolean): Promise<AppRestoreCheck> {
    const bound = await this.registry.findInstallation(app.appId, app.scope);
    if (bound?.state === 'active') return { kind: 'none' };
    const candidate = bound?.state === 'reserved' ? bound : await this.matchingReserved(app);
    if (!candidate) return hasRetainedData ? { kind: 'confirm', installation: null, reason: 'unrecorded' } : { kind: 'none' };
    if (candidate.originId !== app.originId) return { kind: 'deny', installation: candidate };
    if (sameAppSource(candidate.source, app.source)) return { kind: 'restore', installation: candidate };
    return { kind: 'confirm', installation: candidate, reason: 'source-changed' };
  }

  /** After the files landed: record the outcome of the restore check. */
  async completeInstall(app: AppIdentityFacts, check: AppRestoreCheck, manifestHosts: readonly string[]): Promise<void> {
    if (check.kind === 'restore' || (check.kind === 'confirm' && check.installation)) {
      await this.registry.reactivate({
        installationId: check.installation!.installationId, originId: app.originId, source: app.source,
        confirmedSourceChange: check.kind === 'confirm',
      });
    }
    await this.acceptManifestHosts(app.appId, manifestHosts);
    await this.sync(app);
  }

  /** The app's active installation in this scope, or null (what an install's execution binding compares with). */
  async installationOf(appId: string, scope: ScopeId): Promise<AppInstallation | null> {
    const i = await this.registry.findInstallation(appId, scope);
    return i && i.state === 'active' ? i : null;
  }

  /**
   * An approved install or update bound this root request (identity/
   * execution.ts): the installation runs as root with exactly this config.
   * The same digest already approved stays as it was (the update keeps it).
   *
   * An installation that runs as its app identity is flipped only when the
   * record is new (`newRecord`: created by this install, no data restored):
   * otherwise its data belongs to the app uid, and the flip goes through the
   * run-as migration (`aura admin apps run-as <app> root`,
   * identity/runAsOwnership.ts). Throws then; the app does not start.
   */
  async approveExecution(appId: string, scope: ScopeId, approval: ExecutionApproval, opts: { newRecord?: boolean } = {}): Promise<AppInstallation> {
    const i = await this.registry.findInstallation(appId, scope);
    if (!i || i.state !== 'active') throw new Error(`${appId} has no active installation to record its root approval on`);
    if (i.runAs === 'root' && i.execution?.digest === approval.digest) return i;
    if (i.runAs === 'app' && !opts.newRecord) {
      throw new Error(`${appId} runs as its app identity and its data belongs to that uid: its data moves with the run-as migration`);
    }
    const r = await this.registry.setRunAs(i.installationId, 'root', undefined, approval);
    if (!r.ok || !r.installation) throw new Error(`${appId}: its installation record changed while recording the root approval`);
    return r.installation;
  }

  /** The installation `appId` is bound to in `scope` (any state), or null. */
  boundInstallation(appId: string, scope: ScopeId): Promise<AppInstallation | null> {
    return this.registry.findInstallation(appId, scope);
  }

  /** Keep-data uninstall. */
  async reserveApp(appId: string, scope: ScopeId): Promise<void> {
    const i = await this.registry.findInstallation(appId, scope);
    if (i && i.state !== 'retired') await this.registry.reserve(i.installationId);
    this.opts.forgetSetupState?.(appId, scope);
    this.opts.forgetPorts?.(appId, scope);
  }

  /** Delete app data: every installation of this app in this scope, for good. */
  async retireApp(appId: string, scope: ScopeId): Promise<string[]> {
    const ids: string[] = [];
    await this.endedGrants(appId, scope);
    for (const i of await this.registry.listInstallations(appId)) {
      if (i.scope !== scope || i.state === 'retired') continue;
      await this.opts.forgetSetup?.(i.installationId, i.userId);
      await this.registry.retire(i.installationId);
      ids.push(i.installationId);
    }
    this.opts.forgetSetupState?.(appId, scope);
    return ids;
  }

  /** Why each of `hosts` may not be claimed by `appId`, for the install check. */
  async manifestHostProblems(appId: string, hosts: readonly string[], heldBySameApp: ReadonlySet<string>): Promise<string[]> {
    const problems: string[] = [];
    for (const name of hosts) {
      if (isProtectedHostName(name) && !heldBySameApp.has(name)) {
        problems.push(`hosts: '${name}' is reserved for the OS`);
        continue;
      }
      if (await this.isForeignLabel(appId, name)) problems.push(`hosts: '${name}' is an allocated app host`);
    }
    return problems;
  }

  /** `name`, or the base of its `xN` slot form, is a label `appId` does not own. */
  async isForeignLabel(appId: string, name: string): Promise<boolean> {
    const slotForm = /^(.+)x\d+$/.exec(name)?.[1];
    for (const candidate of slotForm ? [name, slotForm] : [name]) {
      const r = await this.registry.resolveLabel(candidate);
      if (r.status === 'retired') return true;
      if ((r.status === 'active' || r.status === 'reserved') && r.record.appId !== appId) return true;
    }
    return false;
  }

  async acceptManifestHosts(appId: string, hosts: readonly string[]): Promise<void> {
    const claims = hosts.map((h) => manifestHostClaim(appId, h));
    if (claims.length === 0) return;
    await this.registry.addKnownManifestHosts(claims);
    this.guard?.addKnown(claims);
  }

  /**
   * Boot migration: every app on disk in every scope, shadowed copies and apps
   * without an originId included, gets an installation and host. Reads
   * manifests only, so it can't dirty a git tree. Existing `hosts[]` become
   * known claims on the first run, so they keep routing.
   */
  async migrate(scopes: readonly ScopeDefinition[]): Promise<{ apps: number; failed: string[] }> {
    if ((await this.registry.getKnownManifestHosts()) === null) {
      const claims = scopes.flatMap((s) => scanInstalledIdentities(s.appsDir, s.id).flatMap((a) =>
        readManifestHostNames(join(s.appsDir, a.appId, 'app.manifest.json')).map((name) => manifestHostClaim(a.appId, name))));
      await this.registry.addKnownManifestHosts(claims);
      this.guard?.setKnown(new Set(claims));
    }
    let apps = 0;
    const failed: string[] = [];
    for (const scope of scopes) {
      for (const a of scanInstalledIdentities(scope.appsDir, scope.id)) {
        try {
          await this.sync({
            appId: a.appId, originId: a.originId, scope: scope.id, source: appSourceFingerprint(scope, a.appId),
            ...(scope.id === 'system' ? { systemIdentity: systemIdentityAt(join(scope.appsDir, a.appId, 'app.manifest.json')) } : {}),
          });
          apps++;
        } catch (err) {
          failed.push(`${scope.id}/${a.appId}: ${(err as Error).message}`);
        }
      }
    }
    return { apps, failed };
  }

  /** Free slots whose instance no longer exists (after a crash or restart). */
  async releaseDeadSlots(appId: string, isLive: (instanceId: string) => boolean): Promise<void> {
    for (const record of await this.registry.listForApp(appId)) {
      for (const s of record.slots) {
        if (s.instanceId && !isLive(s.instanceId)) {
          await this.registry.releaseSlot(record.installationId, record.instanceScope, s.instanceId);
        }
      }
    }
  }

  /** Give a claimed instance its slot. */
  async claimSlot(appId: string, scope: ScopeId, instanceId: string): Promise<void> {
    const i = await this.registry.findInstallation(appId, scope);
    if (i?.state !== 'active') return;
    await this.registry.assignSlot(i.installationId, userScope(i.userId), instanceId);
  }

  async releaseSlot(appId: string, scope: ScopeId, instanceId: string): Promise<void> {
    const i = await this.registry.findInstallation(appId, scope);
    if (i) await this.registry.releaseSlot(i.installationId, userScope(i.userId), instanceId);
  }
}
