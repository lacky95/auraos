/**
 * Phase 5 stream I: the read-only identity and home reports, on the live
 * system. This module only gathers inputs (accounts, identities, installed
 * apps, running instances) and hands them to core, which measures and
 * decides. Nothing here allocates an identity, chowns, copies or writes; an
 * installed app whose installation record is missing gets it, exactly as the
 * boot migration would (AppManager `ensureInstallation`), so no row is
 * reported without its installation by accident.
 *
 *   ownershipReport()  the dry-run ownership report (P5-2, D70): what stream
 *                      H would chown, per row, with counts and a digest
 *   homesPlan()        each instance's `/home/aura` against the Home
 *                      Resolver's target, per instance
 *   importReport()     the home import report (Q15): what each app may want
 *                      from today's shared home
 *   identityCheck()    the registry and account invariants, for
 *                      `diagnose/identity-registry` and `diagnose/identity-accounts`
 *   privilegeReview()  per installation: runAs, app identity, last app start
 *                      and every "needs elevated privileges" reason (P5-3, A)
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import * as core from '@aura/core';
import type { OwnershipRowSpec } from '@aura/core';

const dataDir = (): string => process.env['AURA_DATA_DIR'] ?? '/data';
/** The live checkout: the Developer Mode tree (P5-2). */
const WORKSPACE_DIR = '/workspace';

type Mgr = ReturnType<typeof core.getAppManager>;

/** A scope's data directory, by the one scope table (ScopeRegistry). */
function scopeDataDir(mgr: Mgr, scopeId: string): string | null {
  try {
    return new core.ScopeRegistry({ systemAppsDir: mgr.registry.getAppsDir(), dataDir: dataDir() }).getById(scopeId as never).dataDir;
  } catch {
    return null;
  }
}

/** An installed app's installation (repaired when missing); null when it has none after all, which the report shows. */
async function installationOf(appId: string): Promise<core.AppInstallation | null> {
  try { return (await core.getAppManager().ensureInstallation(appId)).installation; } catch { return null; }
}

function subdirs(dir: string): string[] {
  try { return readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort(); } catch { return []; }
}

/** The candidate rows of the live system (read-only: identities are looked up, never allocated). */
export async function liveOwnershipSpecs(): Promise<OwnershipRowSpec[]> {
  const svc = core.getAuthServices();
  const mgr = core.getAppManager();
  const root = dataDir();
  const specs: OwnershipRowSpec[] = [];
  const ownerIdentity = await svc.identity.getUser(core.ownerUserId());
  const ownerTo = ownerIdentity ? { uid: ownerIdentity.uid, gid: ownerIdentity.gid } : null;

  for (const u of await svc.users.listUsers()) {
    const id = await svc.identity.getUser(u.id);
    const to = id ? { uid: id.uid, gid: id.gid } : null;
    specs.push({ section: 'planned', path: core.userHomeDir(root, u.id), kind: 'private-home', owner: u.id, to, mode: '0700', recursive: true });
    specs.push({ section: 'planned', path: join(root, 'aura', 'workspaces', u.id), kind: 'user-workspaces', owner: u.id, to, recursive: true });
  }

  specs.push({
    section: 'plannedUserPaths', path: WORKSPACE_DIR, kind: 'developer-mode-tree', owner: core.ownerUserId(), to: ownerTo,
    recursive: true, exclude: [...core.SOURCE_TREE_EXCLUDE], only: 'when Developer Mode is on', splitGit: true,
  });
  const patches = join(root, 'aura', 'patches');
  for (const name of subdirs(patches)) {
    specs.push({ section: 'plannedUserPaths', path: join(patches, name), kind: 'patch-repo', owner: core.ownerUserId(), to: ownerTo, recursive: true });
  }

  for (const m of mgr.registry.getAll()) {
    const scopeDir = scopeDataDir(mgr, m.scopeId);
    const installationId = (await installationOf(m.id))?.installationId ?? null;
    const app = installationId ? await svc.identity.getApp(installationId) : null;
    if (scopeDir) {
      // Stream A's rows (core appOwnershipSpecs), the same ones a `runAs: app` start applies:
      // the instance directories `<scope>/apps/<appId>/<appId>[-N]` (never the whole tree, which
      // is the source for global and user scopes) and, for an app served by astro dev, its caches.
      specs.push(...core.appOwnershipSpecs({
        appId: m.id, installationId, appDataRoot: join(scopeDir, 'apps', m.id), appDir: m.appDir,
        devServed: m.runtime !== 'raw' && core.serveState(m.appDir, m).mode !== 'prod',
        identity: app ? { uid: app.uid, gid: app.gid } : null,
      }));
    }
    let mode: 'open' | 'closed' = 'closed';
    try {
      const scope = new core.ScopeRegistry({ systemAppsDir: mgr.registry.getAppsDir(), dataDir: root }).getById(m.scopeId as never);
      mode = core.effectiveSourceMode(scope, m).mode;
    } catch { mode = 'closed'; }
    if (mode === 'open' && m.scopeId === 'user') {
      specs.push({
        section: 'plannedUserPaths', path: m.appDir, kind: 'own-app-source', owner: installationId ?? m.id,
        to: ownerTo && app ? { uid: ownerTo.uid, gid: app.gid } : null, mode: 'g+rX, setgid dirs', recursive: true, exclude: [...core.SOURCE_TREE_EXCLUDE],
      });
    } else {
      specs.push({
        section: 'reportOnly', path: m.appDir, kind: 'app-source', owner: installationId ?? m.id, to: null, recursive: false,
        note: 'closed source stays 0:0 (read-only bind); node_modules and dist are written by the builder',
      });
    }
  }
  return specs;
}

/** Paths no row may cover: a blanket chown (D70). */
export const refusedRoots = (): string[] => ['/', dataDir(), join(dataDir(), 'aura'), join(dataDir(), 'scopes')];

export async function ownershipReport(): Promise<core.OwnershipReport> {
  return core.buildOwnershipReport(await liveOwnershipSpecs(), { refuseRoots: refusedRoots() });
}

export async function homesPlan(): Promise<core.HomePlanReport> {
  const mgr = core.getAppManager();
  const rows: core.HomePlanInstance[] = [];
  // D107-a: the same answer a start gets (re-checks home.private now). A refusal plans the App Home, so an instance
  // still holding a Private Home it is no longer authorized for shows as `moves` (diagnose flags it): fail closed.
  const privateHome = core.privateHomeForSpawn(() => mgr);
  const envOf = new Map<string, Promise<{ env: 'app' | 'private'; sidecars?: string[] }>>();
  for (const inst of mgr.getAllInstances()) {
    if (inst.inPool) continue;
    const m = mgr.registry.getById(inst.appId);
    if (!m) continue;
    const owner = (inst as { owner?: string }).owner;
    // Only an instance the kernel started as its user (runAs user, as privateHomeTeardown reads it) and only while
    // authorized now; memoized per app and owner within this report.
    const key = `${inst.appId}\u0000${owner ?? ''}`;
    if (owner && (inst as { runAs?: string }).runAs === 'user' && !envOf.has(key)) {
      envOf.set(key, (async () => {
        const env = await privateHome.homeEnvironmentFor(inst.appId, owner).catch(() => 'app' as const);
        if (env !== 'private') return { env };
        // The owner-environment sidecars authorized now (home.private.sidecar:<name>), named for the checks.
        const names = ((m as { services?: Array<{ name?: string }> }).services ?? []).map((x) => x.name).filter((x): x is string => !!x);
        const ok = await Promise.all(names.map((n) => privateHome.sidecarAuthorized(inst.appId, owner, n).catch(() => false)));
        return { env, sidecars: names.filter((_, i) => ok[i]).sort() };
      })());
    }
    const decided = owner && (inst as { runAs?: string }).runAs === 'user' ? await envOf.get(key)! : { env: 'app' as const };
    const homeEnvironment = decided.env;
    rows.push({
      instanceId: inst.instanceId, appId: inst.appId,
      installationId: (await installationOf(inst.appId))?.installationId ?? null,
      environmentScope: m.environmentScope ?? 'global',
      ...((inst as { owner?: string }).owner ? { owner: (inst as { owner?: string }).owner } : {}),
      ...(homeEnvironment === 'private' ? { homeEnvironment, privateSidecars: decided.sidecars ?? [] } : {}),
      currentHostPath: (await mgr.appHomeOf(inst.instanceId))?.hostPath ?? null,
    });
  }
  return core.homePlan(dataDir(), rows);
}

export async function importReport(): Promise<core.ImportReport> {
  const mgr = core.getAppManager();
  const installations: core.ImportReportInstallation[] = [];
  for (const m of mgr.registry.getAll()) {
    if (m.scopeId === 'system') continue; // built-in apps keep no personal tool state to import
    const installationId = (await installationOf(m.id))?.installationId ?? null;
    if (installationId) installations.push({ installationId, appId: m.id, tools: Array.isArray(m.tools) ? m.tools : [] });
  }
  return core.buildImportReport(core.userHomeDir(dataDir()), installations, { markers: core.loadHomeImportMarkers() });
}

export interface IdentityCheck {
  registry: core.IdentityRegistryCheck;
  accounts: core.AccountsCheck;
  /** Enabled accounts without a Linux identity (allocated at boot and at `user add`). */
  enabledWithoutIdentity: string[];
  /** Audit targets `user:<x>` where `x` is no account id (C6), counted since the v2 migration. */
  auditUsernameTargets: number;
}

export async function identityCheck(): Promise<IdentityCheck> {
  const svc = core.getAuthServices();
  const users = await svc.users.listUsers();
  const enabledWithoutIdentity: string[] = [];
  for (const u of users) if (!u.disabled && !(await svc.identity.getUser(u.id))) enabledWithoutIdentity.push(u.id);
  const ids = new Set(users.map((u) => u.id));
  const entries = await svc.audit.list(1000);
  // Entries before the boot migration (`auth.record-migrated`) may still name a username.
  const cutoff = entries.find((e) => e.action === 'auth.record-migrated')?.at ?? 0;
  const named = (t: string | undefined) => /^user:([^:@]+)$/.exec(t ?? '')?.[1];
  const auditUsernameTargets = entries.filter((e) => {
    const who = e.at >= cutoff ? named(e.target) : undefined;
    return who !== undefined && !ids.has(who);
  }).length;
  return { registry: await svc.identity.check(), accounts: await svc.users.checkAccounts(), enabledWithoutIdentity, auditUsernameTargets };
}

/**
 * The home environment an instance is authorized for now, for the privilege review. Reads only: the configuration the
 * setup engine holds as validated, then the rule every start applies (home.private and its conditions, read now). Not
 * the start gate itself (`setup.check`, `privateHomeForSpawn`): on a lost authorization that one also blocks and stops
 * the app. An app that doesn't declare the Private Home never gets one. A refusal or a failed read is `unknown`, never `app`.
 */
async function homeNow(mgr: Mgr, m: ReturnType<Mgr['registry']['getAll']>[number], inst: core.AppInstallation | null, userId: string | undefined): Promise<core.InstanceHomeNow> {
  if (!m.homeEnvironments?.supported.includes('private')) return { environment: 'app' };
  const unknown = (reason: string): core.InstanceHomeNow => ({ environment: 'unknown', reason });
  try {
    const home = mgr.setup?.effectiveHome?.(m.id) ?? null;
    if (home === 'app') return { environment: 'app' };
    if (!mgr.setup || home === null) return unknown(mgr.setup?.knownBlock(m.id)?.message ?? 'its setup has no validated configuration');
    if (!inst || !userId) return unknown(inst ? 'the instance has no recorded user' : 'it has no recorded installation');
    if (inst.runAs !== 'app') return unknown(`a root installation gets no Private Home (switch it back: aura admin apps run-as ${m.id} app)`);
    const d = await core.homeEnvironmentPort(mgr).homePrivateDecision!({ appId: m.id, installationId: inst.installationId, userId, manifest: mgr.setup.manifestView(m.id, m) });
    if (!d.ok) return unknown(d.error.message);
    const user = await core.getAuthServices().identity.getUser(userId);
    return { environment: 'private', userUid: user?.state === 'active' ? user.uid : null };
  } catch (err) {
    return unknown((err as Error).message);
  }
}

/**
 * Why a start of the app would be refused now, for the review's restart advice (reads only; not every cause a start
 * checks): an unfinished run-as change, root execution turned off, a runtime without identities, a blocked setup.
 */
async function startRefusedNow(mgr: Mgr, m: ReturnType<Mgr['registry']['getAll']>[number], inst: core.AppInstallation | null, runtimeIdentity: string | null): Promise<string | null> {
  if (inst?.runAsMigration) return `its last run-as change did not finish (restore it: aura admin apps run-as ${m.id} --recover)`;
  if (core.executionConfigOf(m) || inst?.execution) {
    const policy = await core.getAuthServices().securityPolicy.get().then((p) => core.securityPolicyValue(p, core.APP_ROOT_EXECUTION_OPTION), () => null);
    if (policy !== 'approve') return `root execution is turned off (security option ${core.APP_ROOT_EXECUTION_OPTION})`;
  }
  if (inst?.runAs === 'app' && runtimeIdentity === 'none') return 'its runtime can\'t run it as its own identity';
  return mgr.setup?.knownBlock(m.id)?.message ?? null;
}

/** The privilege review (P5-3, stream A): per installed app, how it runs and what it would need. */
export async function privilegeReview(): Promise<core.PrivilegeReview> {
  const svc = core.getAuthServices();
  const mgr = core.getAppManager();
  const inputs: core.PrivilegeReviewInput[] = [];
  const instances = mgr.getAllInstances();
  for (const m of mgr.registry.getAll()) {
    const inst = await installationOf(m.id);
    const app = inst ? await svc.identity.getApp(inst.installationId) : null;
    let runtime: { id: string | null; identity: 'none' | 'emulated' | 'enforced' | null } = { id: null, identity: null };
    try {
      const r = await mgr.resolveRuntime(m.id, m, { sourceMode: mgr.sourceModeOf(m.id)?.mode ?? 'closed' });
      runtime = { id: r.runtime, identity: r.capabilities.identity };
    } catch { /* an unresolvable runtime is the runtimes report's finding */ }
    const last = mgr.lastAppStart(m.id);
    inputs.push({
      appId: m.id, scope: m.scopeId, installationId: inst?.installationId ?? null,
      runAs: inst ? inst.runAs ?? 'root' : null,
      identity: app ? { uid: app.uid, gid: app.gid } : null,
      needs: core.manifestPrivilegeNeeds(m, runtime, core.BASE_IMAGE),
      instances: await Promise.all(instances.filter((i) => i.appId === m.id && !i.inPool).map(async (i) => ({
        instanceId: i.instanceId, uid: typeof i.uid === 'number' ? i.uid : null, runAs: i.runAs ?? null, state: i.state,
        home: await homeNow(mgr, m, inst, i.owner),
      }))),
      startRefused: await startRefusedNow(mgr, m, inst, runtime.identity),
      ...(last ? { lastAppStart: last } : {}),
      rootRequest: (() => {
        const c = core.executionConfigOf(m);
        return c ? { digest: core.executionDigest(c), reason: String((m as { execution?: { reason?: string } }).execution?.reason ?? '') } : null;
      })(),
      rootApproval: inst?.execution ?? null,
    });
  }
  return core.buildPrivilegeReview(inputs);
}

/**
 * P5-2 / stream T: an open user-scope app the owner creates now (`aura dev
 * new`, `aura dev clone`) or opens (`aura dev open`) is the owner's from
 * then on, as the ownership apply's
 * `own-app-source` row (liveOwnershipSpecs above) hands over the ones that
 * existed before: the owner's Terminal runs as the owner's uid and edits,
 * commits and publishes it. node_modules stays the builder's. Before the
 * owner has a Linux identity: unchanged (root reads everything anyway).
 * Returns a note for the caller's answer, never throws.
 */
export async function handOwnAppSourceToOwner(dir: string, appId: string): Promise<string | null> {
  try {
    // The report's rule exactly: open source in the user scope (a fresh scaffold or clone has no install record: open).
    const mgr = core.getAppManager();
    const scope = new core.ScopeRegistry({ systemAppsDir: mgr.registry.getAppsDir(), dataDir: dataDir() }).getById('user' as never);
    if (core.effectiveSourceMode(scope, { id: appId }).mode !== 'open') return null;
    const id = await core.getAuthServices().identity.getUser(core.ownerUserId());
    if (!id || id.state !== 'active') return null;
    const r = core.chownTree(dir, { uid: id.uid, gid: id.gid }, { recursive: true, exclude: new Set(core.SOURCE_TREE_EXCLUDE), groupReadable: true });
    return r.skipped.length ? `${r.skipped.length} entries kept their owner` : null;
  } catch (err) {
    return `not handed to the owner: ${(err as Error).message}`;
  }
}

