/**
 * The system side of app patching (Track P): where an agent finds an app's
 * source, its patch workspace, opening an app, and installing a prepared tree.
 * Everything else (the patch repository, the series, filling a workspace,
 * builds, restarts and health checks) is `aura dev`'s, in the Terminal.
 *
 *   GET|POST /api/instances/<inst>/app-source      status (+ the source view in the caller)
 *   POST /api/instances/<inst>/app-workspace/clean  delete old workspaces (never the bound one, the newest N or one in use)
 *   POST /api/instances/<inst>/mounts {kind}         `patches` / `work` binds (mountAppVolume), the only way to bind them
 *   POST /api/apps/<id>/source-mode                 open (owner approval) or close
 *   POST /api/apps/<id>/activate                    install a workspace or the rollback tree
 *   POST|DELETE /api/apps/<id>/preview              run a workspace as a separate preview instance / stop it
 *
 * The contract is in `aura-work/trackp-streams.md` ("## Routes"). The
 * handlers take their services as `AppSourceDeps`; the route files bind the
 * live ones.
 *
 * Known limit: the System Terminal holds the Docker socket, so read-only is a
 * guardrail for agents, not a boundary, until Phase 5 (D30). The API itself
 * respects it.
 */
import { existsSync } from 'node:fs';
import { join, posix } from 'node:path';
import * as core from '@aura/core';
import type {
  AccessPrincipal, AppManifest, AuraMount, InstallRecord, NexusManager, ScopeDefinition, SourceModeInfo,
} from '@aura/core';
import type { CallerPrincipal } from './access/identify.ts';
import { isOwnerPrincipal } from './access/identify.ts';
import { ownerAction, type OwnerActionDeps } from './approvals/admin.ts';
import { handOwnAppSourceToOwner } from './identityReports.ts';
import { patchLevel, sourceOpenDetails, sourceOpenLevel } from './approvals/display.ts';
import { installGate, runInstall } from './approvals/nexus.ts';
import { json, type ApprovalServiceDeps } from './approvals/service.ts';
import { errorResponse } from './appResponse.js';
import { parseIdentity } from './nexusIdentity.js';
import { auditActor, auditPatch, isSeriesError, preparedSeries, type PreparedSeries } from './patchActivation.ts';
import { TERMINAL_APP_ID } from '../../server/session-hosts.mjs';

/** The app a registry knows, with where it lives. */
export type ScopedApp = AppManifest & { scopeId: core.ScopeId; appDir: string };

export interface AppSourceDeps {
  authenticate(request: Request): Promise<CallerPrincipal | Response>;
  approvals: ApprovalServiceDeps;
  owner: OwnerActionDeps;
  /** The root dataDir (`/data`): workspaces live under `aura/workspaces`. */
  dataDir: string;
  apps: {
    all(): ScopedApp[];
    get(appId: string): ScopedApp | undefined;
    scopes(): ScopeDefinition[];
    sourceMode(appId: string): SourceModeInfo | null;
    /** The instance's app, runtime id and effective capabilities (5b G: null before a start). */
    instance(instanceId: string): { appId: string; runtime?: string; capabilities: core.RuntimeCapabilities | null } | undefined;
    instancesOf(appId: string): string[];
    /** AppManager `isTrustedSystemCopy`: the active copy is the system installation. */
    trustedSystemCopy(appId: string): boolean;
    /** AppManager previews (Track P): start one from a prepared tree, list them, stop one. */
    startPreview(appId: string, opts: { appDir: string; workspace: string; owner: string }): Promise<string>;
    previewsOf(appId: string, owner?: string): Array<{ instanceId: string; owner?: string }>;
    stopPreview(instanceId: string): Promise<void>;
  };
  mounts: {
    capable(): { ok: boolean; reason?: string };
    list(instanceId: string): AuraMount[];
    add(instanceId: string, spec: { targetAppId: string; mode?: 'ro' | 'rw'; workspace?: string; patches?: string }): Promise<AuraMount>;
    remove(instanceId: string, mountId: string): Promise<void>;
    rebindTarget(appId: string): Promise<unknown>;
    /** Live binds of a workspace dir (relative to dataDir), in every instance. */
    workspaceBinds(subpath: string): Array<{ instanceId: string; mountId: string }>;
    /** Detach every bind of a workspace dir, sidecar copies included, and drop its declarations (MountManager `removeWorkspace`). */
    removeWorkspace(subpath: string): { detached: number; failed: number };
  };
  /** The app's App Host installation, repaired when it is missing (AppManager `ensureInstallation`). */
  ensureInstallation(appId: string): Promise<{ installation: { installationId: string } } | { installation: null; error: string }>;
  nexus: Pick<NexusManager, 'install' | 'setSourceMode' | 'rollbackTrees' | 'records'>;
  /** Open user-scope source becomes the owner's (identityReports `handOwnAppSourceToOwner`); a note, or null. */
  handToOwner(appDir: string, appId: string): Promise<string | null>;
  /** The admin audit (patch lifecycle rows, Phase 7a). */
  audit: Pick<core.AuthServices['audit'], 'record'>;
}

export function liveAppSourceDeps(authenticate: AppSourceDeps['authenticate'], approvals: ApprovalServiceDeps, owner: OwnerActionDeps): AppSourceDeps {
  const mgr = core.getAppManager();
  return {
    authenticate, approvals, owner,
    dataDir: mgr.rootDataDir,
    apps: {
      all: () => mgr.registry.getAll() as ScopedApp[],
      get: (id) => mgr.registry.getById(id) as ScopedApp | undefined,
      scopes: () => mgr.getScopeDefinitions(),
      sourceMode: (id) => mgr.sourceModeOf(id),
      instance: (id) => {
        const i = mgr.getInstance(id);
        return i ? { appId: i.appId, ...(i.sandbox ? { runtime: i.sandbox } : {}), capabilities: mgr.instanceCapabilities(id) } : undefined;
      },
      instancesOf: (appId) => mgr.getInstancesByApp(appId).map((i) => i.instanceId),
      trustedSystemCopy: (appId) => mgr.isTrustedSystemCopy(appId),
      startPreview: (appId, opts) => mgr.startPreview(appId, opts),
      previewsOf: (appId, owner) => mgr.previewsOf(appId, owner),
      stopPreview: (instanceId) => mgr.stopPreview(instanceId),
    },
    mounts: mgr.mounts,
    ensureInstallation: (appId) => mgr.ensureInstallation(appId),
    nexus: core.getNexusManager(),
    handToOwner: handOwnAppSourceToOwner,
    audit: { record: (input) => core.getAuthServices().audit.record(input) },
  };
}

// ── resolving ───────────────────────────────────────────────────────────────

/** An app by id, else by its name (case-insensitive, exact). */
export function resolveApp(deps: AppSourceDeps, ref: unknown): ScopedApp | Response {
  if (typeof ref !== 'string' || !ref.trim() || ref.length > 200) return json({ error: 'invalid-app', message: 'pass app: an app id or name' }, 400);
  const byId = deps.apps.get(ref);
  if (byId) return byId;
  const name = ref.trim().toLowerCase();
  const matches = deps.apps.all().filter((a) => a.name.toLowerCase() === name);
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) return json({ error: 'ambiguous-app', message: `several apps are called "${ref}"`, matches: matches.map((a) => a.id) }, 409);
  return json({ error: 'app-not-found', message: `no installed app has the id or name "${ref}"` }, 404);
}

/**
 * A built-in app: read-only, changed with system patches (Phase 7b) or in
 * Developer Mode (Q6, D68). A same-id copy from a store or `aura dev` is its
 * own app, with its own patches.
 */
function builtInApp(app: ScopedApp): boolean {
  return app.scopeId === 'system';
}

/**
 * The installation patches and workspaces belong to: the active copy's. A
 * registered app without one (a clone before 0.0.50 never got one) is
 * repaired here (`ensureInstallation`); `error` says why there is none.
 */
async function patchInstallation(deps: AppSourceDeps, app: ScopedApp): Promise<{ key: string | null; error: string }> {
  try {
    const r = await deps.ensureInstallation(app.id);
    return r.installation ? { key: r.installation.installationId, error: '' } : { key: null, error: r.error };
  } catch (err) {
    return { key: null, error: `${app.id}: its installation record can't be read (${(err as Error).message})` };
  }
}

/** The user a request acts for: workspaces are per user. */
export function actingUser(principal: AccessPrincipal): string {
  if (principal.kind === 'user') return principal.userId;
  if (principal.kind === 'instance' && principal.userId) return principal.userId;
  return core.ownerUserId();
}

/** Where the active copy's release came from. A system app: the AuraOS checkout. */
function upstreamOf(deps: AppSourceDeps, app: ScopedApp): core.AppSourceInfo | null {
  if (app.scopeId === 'system') {
    const s = core.readAppSource(app.appDir, app);
    if (s.repository) s.repository = core.withoutCredentials(s.repository);
    return Object.keys(s).length ? s : null;
  }
  const record = deps.nexus.records.get(app.id);
  if (record?.scope === app.scopeId && record.upstream) return record.upstream;
  return core.readPublishMarker(app.appDir)?.source ?? null;
}

/** The caller of an instance route, whose runtime must take live binds (`mounts`, 5b G). */
function consumer(deps: AppSourceDeps, instanceId: string | undefined): string | Response {
  if (!instanceId) return json({ error: 'invalid-instance' }, 400);
  const inst = deps.apps.instance(instanceId);
  if (!inst) return json({ error: 'instance-not-found' }, 404);
  if (inst.capabilities && !inst.capabilities.mounts) {
    return json({
      error: 'capability-missing', category: core.CATEGORY_OF_CODE['capability-missing'], missing: ['mounts'], ...(inst.runtime ? { runtime: inst.runtime } : {}),
      message: `${instanceId} runs on runtime '${inst.runtime ?? 'unknown'}', which can't take source views (missing: mounts)`,
    }, 409);
  }
  return instanceId;
}

/**
 * A writable source view of an open app goes only to the owner's own
 * Terminal (or the owner): write access to another app's files is the
 * owner's (Q30), as for `aura mount --wr`. Only the system Terminal: a
 * same-id copy is not it.
 */
function mayWrite(principal: AccessPrincipal, deps: AppSourceDeps): boolean {
  // I.2 audit: the owner, never any verified user (a member is not the owner).
  if (isOwnerPrincipal(principal)) return true;
  return principal.kind === 'instance' && principal.appId === TERMINAL_APP_ID
    && deps.apps.trustedSystemCopy(TERMINAL_APP_ID);
}

/**
 * Whose workspace an activation installs (multi-user rule): a caller
 * activates its own user's workspaces; the owner (the owner's login or the
 * host operator) may name any user's. Workspaces are keyed by the
 * installation and that user, as mountAppVolume creates them.
 */
function workspaceOwner(principal: AccessPrincipal, requested: unknown): string | Response {
  const own = actingUser(principal);
  if (requested === undefined || requested === own) return own;
  if (typeof requested !== 'string' || !requested) return json({ error: 'invalid-user', message: 'user must be a user id' }, 400);
  if (!isOwnerPrincipal(principal)) return json({ error: 'forbidden', message: 'only the owner acts on another user\'s workspace' }, 403);
  return requested;
}

const sourcePath = (appId: string) => `${core.MOUNT_ROOT_PATH}/${appId}`;
const workPath = (appId: string) => `${core.MOUNT_ROOT_PATH}/${core.WORK_DIR_NAME}/${appId}`;
const patchesPath = (appId: string) => `${core.MOUNT_ROOT_PATH}/${core.PATCHES_DIR_NAME}/${appId}`;
const workNumber = (m: AuraMount | undefined): number | null => {
  const n = Number(m?.workspace?.split('/').pop());
  return Number.isInteger(n) && n > 0 ? n : null;
};

async function readJson(request: Request): Promise<Record<string, unknown> | Response> {
  const text = await request.text().catch(() => null);
  if (text === null) return json({ error: 'invalid-request' }, 400);
  if (!text) return {};
  try {
    const v: unknown = JSON.parse(text);
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch { /* below */ }
  return json({ error: 'invalid-json' }, 400);
}

// ── R1: status and the source view ──────────────────────────────────────────

export async function appSourceStatus(request: Request, instanceId: string | undefined, deps: AppSourceDeps, bind: boolean): Promise<Response> {
  const principal = await deps.authenticate(request);
  if (principal instanceof Response) return principal;
  const inst = consumer(deps, instanceId);
  if (inst instanceof Response) return inst;
  let ref: unknown;
  let saved: unknown;
  if (bind) {
    const body = await readJson(request);
    if (body instanceof Response) return body;
    ref = body['app'];
    saved = body['saved'];
  } else {
    ref = new URL(request.url).searchParams.get('app');
  }
  const app = resolveApp(deps, ref);
  if (app instanceof Response) return app;
  const mode = deps.apps.sourceMode(app.id) ?? { mode: 'closed', defaultMode: 'closed', from: 'default' } as SourceModeInfo;
  const { key } = await patchInstallation(deps, app);
  const userId = actingUser(principal);

  // `aura dev patch save` reports the revision it saved: the kernel side reads
  // it from the patch repository and writes the audit row (Phase 7a), so the
  // record is the system's, not the CLI's word.
  if (saved !== undefined) {
    const r = key ? savedSeries(deps.dataDir, key, saved, app.id) : { error: 'no-installation', message: `${app.id} has no installation record` };
    if ('error' in r) return json({ error: r.error, message: r.message }, 422);
    await auditPatch(deps.audit, auditActor(principal), core.PATCH_AUDIT_ACTIONS.saved, app.id, 'ok', { installationId: key, ...r });
  }
  // @security-control inv.shell-private-state (closed and built-in source is bound read-only)
  const writable = mode.mode === 'open' && mayWrite(principal, deps);
  let view = deps.mounts.list(inst).find((m) => m.id === app.id);
  if (bind) {
    const cap = deps.mounts.capable();
    if (!cap.ok) return json({ error: 'mounts-unavailable', message: cap.reason ?? 'mount propagation is unavailable on this host' }, 503);
    const want = writable ? 'rw' : 'ro';
    try {
      if (view && view.mode !== want) { await deps.mounts.remove(inst, view.id); view = undefined; }
      if (!view) view = await deps.mounts.add(inst, { targetAppId: app.id, mode: want });
    } catch (err) {
      return json({ error: 'mount-failed', message: (err as Error).message }, 409);
    }
  }
  const work = deps.mounts.list(inst).find((m) => m.id === `${app.id}:work`);
  const repo = deps.mounts.list(inst).find((m) => m.id === `${app.id}:patches`);
  const workspaces = key ? core.listWorkspaces(deps.dataDir, userId, key) : [];
  const path = view?.containerPath ?? sourcePath(app.id);
  const builtIn = builtInApp(app);
  const next = builtIn
    ? `Read the source at ${path} (read-only). ${core.SYSTEM_APP_LATER_MESSAGE}.`
    : mode.mode === 'open' && view?.mode === 'rw'
      ? `Edit the source at ${path} directly: ${app.id} is open.`
      : work
        ? `Edit in ${work.containerPath}, then \`aura dev patch save\`; \`aura dev patch activate\` installs it.`
        : `Read the source at ${path} (read-only). To change it: \`aura dev patch start ${app.id}\`.`;
  return json({
    appId: app.id, name: app.name, version: app.version, scope: app.scopeId,
    installationId: key, activeInstallationId: key,
    mode: mode.mode, defaultMode: mode.defaultMode, modeFrom: mode.from,
    upstream: upstreamOf(deps, app),
    source: { path, writable: view?.mode === 'rw', mounted: !!view },
    workspace: work ? { n: workNumber(work), path: work.containerPath } : null,
    patches: { path: repo?.containerPath ?? patchesPath(app.id), mounted: !!repo && repo.patches === (key ? core.patchRepoSubpath(key) : null) },
    workspaces,
    user: userId,
    next,
  });
}

// ── the patch repo and workspace binds (mount kinds `patches`, `work`) ──

/**
 * `aura mount <app> --patches | --work [n]` (POST /api/instances/<inst>/mounts
 * with `kind`), the one way to bind them; `aura dev` uses it too. Both are
 * dirs of the app-data volume, bound writable into the calling instance:
 *
 *   patches  the installation's patch repository, `aura/patches/<installationId>`
 *            at /mnt/aura/patches/<appId>: one per installation, so every
 *            Terminal of every user who may patch it shares the series, and it
 *            outlives them (multi-user rule for now: writable for the owner and
 *            those users' own instances)
 *   work     workspace `n` of this user and installation,
 *            `aura/workspaces/<userId>/<installationId>/<n>` at /mnt/aura/work/<appId>
 *            (`n` default: the one bound now, else the highest, else 1; `new`: highest + 1)
 *
 * Another dir of the same kind bound there for that app is replaced.
 *   200 { ok, mount, appId, installationId, path, created, n? }
 */
export async function mountAppVolume(
  request: Request, instanceId: string | undefined, deps: AppSourceDeps,
  body: { app: unknown; kind: 'patches' | 'work'; n?: unknown; new?: unknown },
): Promise<Response> {
  const principal = await deps.authenticate(request);
  if (principal instanceof Response) return principal;
  const inst = consumer(deps, instanceId);
  if (inst instanceof Response) return inst;
  const app = resolveApp(deps, body.app);
  if (app instanceof Response) return app;
  // No writable patch path of a built-in app (Q6).
  if (builtInApp(app)) {
    return json({ error: core.SYSTEM_APP_LATER, message: `${app.id} is a built-in app: no patch repository or workspace. ${core.SYSTEM_APP_LATER_MESSAGE}.` }, 409);
  }
  if (body.n !== undefined && (!Number.isInteger(body.n) || (body.n as number) < 1 || (body.n as number) > 9999)) {
    return json({ error: 'invalid-workspace', message: 'n must be a whole number from 1 to 9999' }, 400);
  }
  const cap = deps.mounts.capable();
  if (!cap.ok) return json({ error: 'mounts-unavailable', message: cap.reason ?? 'mount propagation is unavailable on this host' }, 503);
  const { key, error } = await patchInstallation(deps, app);
  if (!key) return json({ error: 'no-installation', message: error }, 409);

  const bound = deps.mounts.list(inst).find((m) => m.id === `${app.id}:${body.kind}`);
  let subpath: string;
  let n: number | undefined;
  if (body.kind === 'patches') {
    subpath = core.patchRepoSubpath(key);
  } else {
    const userId = actingUser(principal);
    const existing = core.listWorkspaces(deps.dataDir, userId, key);
    const boundHere = bound?.workspace?.startsWith(`aura/workspaces/${userId}/${key}/`) ? workNumber(bound) : null;
    n = typeof body.n === 'number' ? body.n
      : body.new === true ? (existing.at(-1) ?? 0) + 1
        : boundHere ?? existing.at(-1) ?? 1;
    try { subpath = core.workspaceSubpath(userId, key, n); }
    catch (err) { return json({ error: 'invalid-workspace', message: (err as Error).message }, 400); }
  }
  const created = !existsSync(join(deps.dataDir, subpath));
  const same = (m: AuraMount) => (body.kind === 'patches' ? m.patches : m.workspace) === subpath;
  let mount = bound && same(bound) ? bound : undefined;
  try {
    if (bound && !mount) await deps.mounts.remove(inst, bound.id);
    mount ??= await deps.mounts.add(inst, { targetAppId: app.id, ...(body.kind === 'patches' ? { patches: subpath } : { workspace: subpath }) });
  } catch (err) {
    return json({ error: 'mount-failed', message: (err as Error).message }, 409);
  }
  const path = body.kind === 'patches' ? patchesPath(app.id) : workPath(app.id);
  return json({ ok: true, mount, appId: app.id, installationId: key, path, created, ...(n !== undefined ? { n } : {}) });
}

/**
 * `aura dev patch clean`: delete this user's old workspaces of the app's
 * installation. Never candidates: the one bound in the calling instance and
 * the newest `keep` (default 3) by number. A candidate bound in another
 * instance is `inUse` and kept unless `force` (then detached there first).
 * Whether a workspace holds unsaved work is `aura dev`'s to judge (it knows
 * the patch repo): it asks with `dryRun`, inspects, then names the ones to
 * go in `delete`. Without `delete`, every candidate not in use goes.
 */
export async function cleanWorkspaces(request: Request, instanceId: string | undefined, deps: AppSourceDeps): Promise<Response> {
  const principal = await deps.authenticate(request);
  if (principal instanceof Response) return principal;
  const inst = consumer(deps, instanceId);
  if (inst instanceof Response) return inst;
  const body = await readJson(request);
  if (body instanceof Response) return body;
  const app = resolveApp(deps, body['app']);
  if (app instanceof Response) return app;
  const keep = body['keep'] ?? 3;
  if (!Number.isInteger(keep) || (keep as number) < 0 || (keep as number) > 9999) {
    return json({ error: 'invalid-keep', message: 'keep must be a whole number from 0' }, 400);
  }
  const only = body['delete'];
  if (only !== undefined && (!Array.isArray(only) || !only.every((n) => Number.isInteger(n)))) {
    return json({ error: 'invalid-delete', message: 'delete must be a list of workspace numbers' }, 400);
  }
  const force = body['force'] === true;
  const { key, error } = await patchInstallation(deps, app);
  if (!key) return json({ error: 'no-installation', message: error }, 409);
  const userId = actingUser(principal);
  const all = core.listWorkspaces(deps.dataDir, userId, key);
  const bound = deps.mounts.list(inst).find((m) => m.id === `${app.id}:work`);
  const boundHere = bound?.workspace?.startsWith(`aura/workspaces/${userId}/${key}/`) ? workNumber(bound) : null;
  const kept = new Set<number>([...(boundHere ? [boundHere] : []), ...(keep ? all.slice(-(keep as number)) : [])]);
  const candidates = all.filter((n) => !kept.has(n));
  const inUse = candidates.filter((n) => deps.mounts.workspaceBinds(core.workspaceSubpath(userId, key, n)).length > 0);
  const base = { appId: app.id, installationId: key, kept: all.filter((n) => kept.has(n)), candidates, inUse };
  if (body['dryRun'] === true) return json({ ok: true, ...base, deleted: [], detached: 0 });

  const targets = candidates.filter((n) => (only === undefined || (only as number[]).includes(n)) && (force || !inUse.includes(n)));
  const deleted: number[] = [];
  let detached = 0;
  for (const n of targets) {
    const subpath = core.workspaceSubpath(userId, key, n);
    try {
      // Every bind first, the inherited sidecar copies too: a bind left on a deleted dir outlives the
      // consumer in the host kernel (the mount leak). One that won't detach keeps the dir.
      const r = deps.mounts.removeWorkspace(subpath);
      detached += r.detached;
      if (r.failed) throw new Error(`${r.failed} bind(s) of it could not be detached; it is kept`);
      core.removeTree(join(deps.dataDir, subpath));
      deleted.push(n);
    } catch (err) {
      return json({ error: 'clean-failed', message: `workspace ${n}: ${(err as Error).message}`, deleted, detached }, 409);
    }
  }
  return json({ ok: true, ...base, deleted, detached });
}

// ── R3: open and close ──────────────────────────────────────────────────────

type RouteCtx = Parameters<typeof ownerAction>[0];

export async function setSourceMode(ctx: RouteCtx, appId: string | undefined, deps: AppSourceDeps): Promise<Response> {
  const app = appId ? deps.apps.get(appId) : undefined;
  if (!app) return json({ error: 'app-not-found' }, 404);
  const body = await readJson(ctx.request.clone());
  if (body instanceof Response) return body;
  const mode = body['mode'];
  if (mode !== 'open' && mode !== 'closed') return json({ error: 'invalid-mode', message: "mode must be 'open' or 'closed'" }, 400);
  if (app.scopeId === 'system') {
    return json({ error: 'system-app', message: `${app.id} is a built-in app: its source stays closed. ${core.SYSTEM_APP_LATER_MESSAGE}.` }, 409);
  }
  const record = deps.nexus.records.get(app.id);
  if (!record || record.scope !== app.scopeId) {
    return json({ ok: true, appId: app.id, mode: 'open', defaultMode: app.source?.defaultMode ?? 'closed', note: 'built here: always open' });
  }
  const principal = await deps.authenticate(ctx.request);
  if (principal instanceof Response) return principal;
  if (principal.kind === 'anonymous') return json({ error: 'unauthenticated' }, 401);
  let by: Parameters<ApprovalServiceDeps['audit']>[0]['by'] = principal.kind === 'user' ? core.userAttribution(principal)
    : principal.kind === 'operator' ? core.operatorAttribution() : { kind: 'system' };
  if (mode === 'open') {
    const decided = await ownerAction(ctx, {
      action: 'app.source.open', payload: { appId: app.id, scope: app.scopeId, mode },
      level: sourceOpenLevel(app.id), title: `Open the source of ${app.name}`, details: sourceOpenDetails(app.id, app.scopeId),
    }, deps.owner);
    if (decided instanceof Response) return decided;
    by = decided.by;
  }
  try { deps.nexus.setSourceMode(app.id, mode); }
  catch (err) { return json({ error: 'not-installed', message: (err as Error).message }, 409); }
  // Closed: writable views of it come back read-only.
  if (mode === 'closed') await deps.mounts.rebindTarget(app.id);
  // Open in the user scope: the owner's from now on (P5-2), as `aura dev new` and `aura dev clone` hand it over.
  if (mode === 'open' && app.scopeId === 'user') {
    const ownership = await deps.handToOwner(app.appDir, app.id);
    if (ownership) console.warn(`[app-source] ${app.id}: ${ownership}`);
  }
  try {
    await deps.approvals.audit({ by, action: `app.source.${mode === 'open' ? 'open' : 'close'}`, target: `app:${app.id}`, outcome: 'ok' });
  } catch { /* the audit trail must not fail the request */ }
  return json({ ok: true, appId: app.id, mode, defaultMode: app.source?.defaultMode ?? 'closed' });
}

/** A saved revision's identity for the audit: revision, digest, patch count (validated, never contents). */
function savedSeries(dataDir: string, installationId: string, rev: unknown, appId: string):
  { rev: string; seriesDigest: string; base: string; patches: number } | { error: string; message: string } {
  if (typeof rev !== 'string' || !/^[0-9a-f]{40,64}$/.test(rev)) return { error: 'invalid-revision', message: 'saved: a full revision hash' };
  try {
    const repo = join(dataDir, core.patchRepoSubpath(installationId));
    const loaded = core.withGitView(repo, (view) => core.loadSeries(repo, rev, view));
    if (!loaded) return { error: 'invalid-revision', message: `no series at ${rev.slice(0, 12)}` };
    if (core.seriesAppId(loaded.series) !== appId) return { error: 'invalid-series', message: `the series patches ${core.seriesAppId(loaded.series) ?? 'the system'}` };
    core.assertPatchesValid({ kind: 'app', appId }, loaded.patches.filter((p) => p.enabled));
    return { rev, seriesDigest: loaded.digest, base: loaded.series.base.commit, patches: loaded.patches.length };
  } catch (err) {
    return { error: 'invalid-series', message: (err as Error).message };
  }
}

// ── R4: activate a prepared tree ────────────────────────────────────────────

export async function activatePrepared(request: Request, appId: string | undefined, deps: AppSourceDeps): Promise<Response> {
  const principal = await deps.authenticate(request);
  if (principal instanceof Response) return principal;
  const app = appId ? deps.apps.get(appId) : undefined;
  if (!app) return json({ error: 'app-not-found' }, 404);
  const body = await readJson(request.clone());
  if (body instanceof Response) return body;
  const identity = parseIdentity(body['identity']);
  if (identity instanceof Response) return identity;
  if (builtInApp(app)) {
    return json({ error: core.SYSTEM_APP_LATER, message: `${app.id} is a built-in app. ${core.SYSTEM_APP_LATER_MESSAGE}.` }, 409);
  }
  const scope: 'global' | 'user' = app.scopeId === 'global' ? 'global' : 'user';

  let tree: string;
  let series: PreparedSeries | null = null;
  const rollback = body['rollback'] === true;
  const { key, error: keyError } = await patchInstallation(deps, app);
  if (rollback) {
    const newest = deps.nexus.rollbackTrees(app.id, scope).newest;
    if (!newest) return json({ error: 'no-rollback-tree', message: `no earlier tree of ${app.id} is kept` }, 404);
    tree = newest;
  } else {
    const n = body['workspace'];
    if (!Number.isInteger(n)) return json({ error: 'invalid-workspace', message: 'pass workspace: <n>, or rollback: true' }, 400);
    const user = workspaceOwner(principal, body['user']);
    if (user instanceof Response) return user;
    if (!key) return json({ error: 'no-installation', message: keyError ?? `${app.id} has no installation record` }, 409);
    try { tree = join(deps.dataDir, core.workspaceSubpath(user, key, n as number)); }
    catch (err) { return json({ error: 'invalid-workspace', message: (err as Error).message }, 400); }
    if (!existsSync(tree)) return json({ error: 'no-workspace', message: `workspace ${String(n)} of ${app.id} does not exist` }, 404);
    // Q23: what the tree was built from, read from the patch repository and checked against the tree.
    const upstream = upstreamOf(deps, app);
    const s = preparedSeries({
      dataDir: deps.dataDir, installationId: key, rev: body['rev'], appId: app.id, scope, tree,
      // Built from uncommitted changes: the commit is not what is installed.
      upstreamCommit: upstream?.dirty ? null : upstream?.commit ?? null,
    });
    if (isSeriesError(s)) return json({ error: s.error, message: s.message }, s.status);
    series = s;
  }
  let candidate: AppManifest;
  try { candidate = core.validateStagedDir(tree); }
  catch (err) { return json({ error: 'invalid-tree', message: (err as Error).message }, 422); }
  if (candidate.id !== app.id) return json({ error: 'invalid-tree', message: `the prepared tree is ${candidate.id}, not ${app.id}` }, 422);

  // Compared with the copy that runs now.
  const diff = core.computePermissionDiff(app, candidate);
  const gate = installGate(deps.approvals, principal, request, body['operatorCode'], {
    level: (binding) => patchLevel(app.id, binding, diff), diff,
    ...(series ? { details: series.lines, exactDiff: series.diff } : {}),
  });
  const answer = await runInstall(deps.nexus.install({
    ref: tree, scope, action: 'app.patch.activate', approval: gate.approval, ...(identity ? { identity } : {}),
    ...(series ? { patch: series.binding, patched: { patches: series.patches }, checkPrepared: series.check } : {}),
  }), gate, () => 422);
  const consumed = gate.consumed();
  const by = consumed?.by ?? auditActor(principal);
  const auditDetail = {
    appScope: scope, ...(key ? { installationId: key } : {}),
    ...(series ? { rev: series.binding.seriesRev, seriesDigest: series.binding.seriesDigest, base: series.binding.baseCommit, patches: series.patches } : {}),
    ...(consumed?.id ? { approval: consumed.id } : {}),
  };
  if (answer.status !== 200) {
    // A question (approval, identity) is no failure; anything else after the approval is.
    if (consumed) {
      const b = await answer.clone().json().catch(() => ({})) as { error?: string; message?: string; code?: string; step?: string };
      await auditPatch(deps.audit, by, core.PATCH_AUDIT_ACTIONS.activationFailed, app.id, 'failed', {
        ...auditDetail, step: b.step ?? (b.code === core.ACTIVATION_BUSY ? 'lock' : b.code === core.INSTALL_NOT_ATOMIC ? 'switch' : 'install'),
        reason: String(b.message ?? b.error ?? '').slice(0, 300),
      });
    }
    return answer;
  }
  const result = await answer.json() as { ok?: boolean; record?: InstallRecord; needsIdentityChoice?: boolean; error?: string };
  if (!result.ok || !result.record) {
    if (consumed && !result.needsIdentityChoice) {
      await auditPatch(deps.audit, by, core.PATCH_AUDIT_ACTIONS.activationFailed, app.id, 'failed', { ...auditDetail, step: 'install', reason: String(result.error ?? '').slice(0, 300) });
    }
    return json(result);
  }
  await auditPatch(deps.audit, by, rollback ? core.PATCH_AUDIT_ACTIONS.rolledBack : core.PATCH_AUDIT_ACTIONS.activated, app.id, 'ok', {
    ...auditDetail, treeDigest: result.record.patched?.treeDigest ?? result.record.digest, ...(rollback ? { to: 'previous tree', automatic: body['automatic'] === true } : {}),
  });
  return json({
    ok: true, record: result.record, scope,
    rollbackTree: deps.nexus.rollbackTrees(app.id, scope, result.record).previous,
    running: deps.apps.instancesOf(app.id),
  });
}

// ── R5: preview a workspace ─────────────────────────────────────────────────

/**
 * `aura dev patch preview`: the caller's own workspace `n` of the app runs as
 * a separate instance (its own App Host slot and address, D19) on a copy of
 * the user's data of the app; the running app and its data are untouched.
 * Nothing is installed, so no approval. Only the workspace's user: the
 * workspace is looked up under the caller's own user, never another's. A
 * previous preview of the app by this user is replaced.
 *   200 { ok, appId, instanceId, workspace: n }
 */
export async function startPreview(request: Request, appId: string | undefined, deps: AppSourceDeps): Promise<Response> {
  const principal = await deps.authenticate(request);
  if (principal instanceof Response) return principal;
  const app = appId ? deps.apps.get(appId) : undefined;
  if (!app) return json({ error: 'app-not-found' }, 404);
  if (builtInApp(app)) {
    return json({ error: core.SYSTEM_APP_LATER, message: `${app.id} is a built-in app. ${core.SYSTEM_APP_LATER_MESSAGE}.` }, 409);
  }
  const body = await readJson(request);
  if (body instanceof Response) return body;
  const n = body['workspace'];
  if (!Number.isInteger(n)) return json({ error: 'invalid-workspace', message: 'pass workspace: <n>' }, 400);
  const { key, error } = await patchInstallation(deps, app);
  if (!key) return json({ error: 'no-installation', message: error }, 409);
  const user = actingUser(principal);
  let subpath: string;
  try { subpath = core.workspaceSubpath(user, key, n as number); }
  catch (err) { return json({ error: 'invalid-workspace', message: (err as Error).message }, 400); }
  const tree = join(deps.dataDir, subpath);
  if (!existsSync(tree)) return json({ error: 'no-workspace', message: `you have no workspace ${String(n)} of ${app.id}` }, 404);
  let candidate: AppManifest;
  try { candidate = core.validateStagedDir(tree); }
  catch (err) { return json({ error: 'invalid-tree', message: (err as Error).message }, 422); }
  if (candidate.id !== app.id) return json({ error: 'invalid-tree', message: `the workspace is ${candidate.id}, not ${app.id}` }, 422);
  // The start gate (D48, D108): a workspace AuraOS never starts never runs as a preview (activation refuses it in core's install).
  const blocked = core.operationalBlock(candidate);
  if (blocked) return errorResponse(422, blocked);
  try {
    const instanceId = await deps.apps.startPreview(app.id, { appDir: tree, workspace: subpath, owner: user });
    return json({ ok: true, appId: app.id, instanceId, workspace: n });
  } catch (err) {
    return json({ error: 'preview-failed', message: (err as Error).message }, 409);
  }
}

/**
 * `aura dev patch preview --stop` (and activation): stop the caller's previews
 * of the app, removing their data copies. The owner may name `?user=`.
 *   200 { ok, stopped: instanceId[] }
 */
export async function stopPreviews(request: Request, appId: string | undefined, deps: AppSourceDeps): Promise<Response> {
  const principal = await deps.authenticate(request);
  if (principal instanceof Response) return principal;
  const app = appId ? deps.apps.get(appId) : undefined;
  if (!app) return json({ error: 'app-not-found' }, 404);
  const asked = new URL(request.url).searchParams.get('user') ?? undefined;
  const user = workspaceOwner(principal, asked);
  if (user instanceof Response) return user;
  const stopped: string[] = [];
  for (const p of deps.apps.previewsOf(app.id, user)) {
    try { await deps.apps.stopPreview(p.instanceId); stopped.push(p.instanceId); }
    catch (err) { return json({ error: 'stop-failed', message: (err as Error).message, stopped }, 409); }
  }
  return json({ ok: true, stopped });
}

/**
 * A path a sandbox gives in its own view of a source mount it holds
 * (`/mnt/aura/<app>/…`; Track P: `aura dev publish` in the app dir) is that
 * app's directory in the shell. Only the given (the caller's own) source
 * mounts; anything else comes back as given. Normalised first, so `..`
 * cannot leave the mount.
 */
export function mountedSourcePath(
  path: string,
  mounts: ReadonlyArray<{ kind: string; containerPath: string; targetAppId: string }>,
  appDirOf: (appId: string) => string | undefined,
): string {
  if (!path.startsWith('/')) return path;
  const p = posix.normalize(path).replace(/\/+$/, '') || '/';
  for (const m of mounts) {
    if (m.kind !== 'source' || (p !== m.containerPath && !p.startsWith(`${m.containerPath}/`))) continue;
    const dir = appDirOf(m.targetAppId);
    if (dir) return dir + p.slice(m.containerPath.length);
  }
  return path;
}
