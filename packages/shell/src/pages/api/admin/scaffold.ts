import type { APIRoute } from 'astro';
import { mkdirSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname, resolve } from 'node:path';
import {
  getAppManager, getNexusManager, initRepo, installAppDepsUnprivileged, scaffoldFileMode, SCAFFOLD_INSTALL_ARGS,
} from '@aura/core';
import { auditOwner, liveOwnerActionDeps, ownerAction, type OwnerActionDeps } from '../../../lib/approvals/admin.ts';
import {
  changedSinceApproval, revalidationRefusal, validateScaffold, type CreateFile, type CreateScope,
} from '../../../lib/approvals/appCreate.ts';
import { handOwnAppSourceToOwner } from '../../../lib/identityReports.ts';
import { endReplacedPorts, replaceRefusal, stoppedNote, stopReplacedApp, takesOver } from '../../../lib/replacedApp.ts';
import { refuseReleaseWrite } from '../../../lib/releaseReadOnly.ts';
import { liveScaffoldConfigDeps, resolveScaffoldConfig, type ScaffoldConfigDeps } from '../../../lib/scaffoldConfig.ts';

/**
 * Server-side app scaffolding.
 *
 * Why this exists: container-sandbox apps (Terminal, etc.) get a SLICED bind
 * of `/workspace/apps` — only their own `apps/<self>` subdir is visible.
 * Running `aura dev new com.example.foo` from inside such a container would
 * write `/workspace/apps/com.example.foo` into the container's overlay
 * filesystem, which the host AppManager never sees. Routing the write
 * through the shell (which has the full `/workspace/apps` mount via the
 * project-root bind) makes scaffolding work from anywhere — terminal proots,
 * sibling containers, the host shell. The route then registers the app the
 * way an install does (`reloadScopedApp` + `syncAppHost`), so it answers with
 * the app's installation, intents and interfaces in place.
 *
 * Same idea as /api/admin/cap, which exists for the same reason (cap install
 * needs apt/gnupg + write access to /os/toolchain).
 *
 * Nothing in the payload becomes code the shell runs (AF1): files that steer
 * the install or git are refused before anything is written (core
 * scopes/scaffoldPayload.ts), modes are 0644/0755, and the install runs
 * without lifecycle scripts or pnpmfile, as an unprivileged uid for
 * user/global apps (core app-manager/unprivilegedInstall.ts).
 *
 * Two request forms (Decision A, 2026-12-23):
 *   • `{appId, scope, files}`: the files `aura dev new` rendered (older CLIs);
 *   • `{appId, scope, config, check?}`: the shell renders the files with core's
 *     generator, the same one the CLI uses (lib/scaffoldConfig.ts), so the
 *     launcher's wizard and `aura dev new` create identical apps. `check: true`
 *     validates only (200 {ok: true} or 4xx {error, message, field}) and
 *     writes nothing.
 * Both then take the same path below.
 */

/** Fallback when no scope was sent (legacy callers). System scope keeps the
 *  pre-multi-scope behaviour: writes into the monorepo's apps/ + runs
 *  workspace pnpm install. */
const SYSTEM_APPS_DIR = process.env['AURA_APPS_DIR'] ?? '/workspace/apps';

type ScopeId = CreateScope;

/** Look up the scope's host-side apps directory via AppManager's ScopeRegistry.
 *  Returns null on unknown scope. */
function resolveScopeAppsDir(scope: ScopeId): string | null {
  try {
    const mgr = getAppManager();
    const def = mgr.getScopeDefinitions().find((s) => s.id === scope);
    return def?.appsDir ?? null;
  } catch {
    // AppManager not yet initialised — fall back to system path for the
    // common "scaffolding right after first boot" case.
    return scope === 'system' ? SYSTEM_APPS_DIR : null;
  }
}


/** relPath: relative to apps/<appId>/, must not escape it; content: UTF-8 (no binaries); mode: optional unix mode. */
type FileEntry = CreateFile;

interface ScaffoldRequest {
  appId: string;
  /** The config form: what the app should be; the shell renders the files (lib/scaffoldConfig.ts). */
  config?: unknown;
  /** With `config`: validate only, write nothing. */
  check?: boolean;
  /** When true, overwrite an existing apps/<appId>/ dir. */
  force?: boolean;
  /** Rendered template payload (placeholders already substituted client-side). */
  files: FileEntry[];
  /** Where to install. Default 'user' (the most common case for `aura dev new`).
   *  'system' keeps the legacy behaviour — apps go into the monorepo's
   *  apps/ dir + workspace pnpm install runs. */
  scope?: ScopeId;
  /** D109 AF2: the requester's summary for the owner (Markdown, at most 8 KiB), bound by digest. */
  summary?: string;
  /** D109: the creation plan (a JSON object), bound by digest; not interpreted yet. */
  plan?: unknown;
}

export const POST: APIRoute = (ctx) => postScaffold(ctx);

/** The running AppManager, or null right after first boot (nothing runs then). */
function runningManager(): ReturnType<typeof getAppManager> | null {
  try { return getAppManager(); } catch { return null; }
}

export async function postScaffold(
  ctx: Parameters<APIRoute>[0], configDeps: () => ScaffoldConfigDeps = liveScaffoldConfigDeps,
  ownerDeps: () => OwnerActionDeps = liveOwnerActionDeps,
): Promise<Response> {
  const release: Array<() => void> = [];
  try { return await scaffold(ctx, configDeps, ownerDeps, release); }
  finally { for (const done of release.splice(0)) done(); }
}

/** `release`: what ends when the app is registered, or the request does (the hold on warm instances). */
async function scaffold(
  ctx: Parameters<APIRoute>[0], configDeps: () => ScaffoldConfigDeps, ownerDeps: () => OwnerActionDeps, release: Array<() => void>,
): Promise<Response> {
  const { request } = ctx;
  let body: ScaffoldRequest;
  try { body = await request.json() as ScaffoldRequest; }
  catch { return json({ error: 'invalid-json' }, 400); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'invalid-json' }, 400);

  // The config form: check it against the running system, then render its files once. From here on both
  // forms are the same request: validated, asked, revalidated and written on exactly these files.
  let rendered = false;
  if (body.config !== undefined || body.check !== undefined) {
    if (body.files !== undefined) {
      return json({ error: 'invalid-request', message: 'Send either files (rendered by the client) or config (rendered by the shell), not both.' }, 400);
    }
    const r = await resolveScaffoldConfig(body as unknown as Record<string, unknown>, configDeps());
    if (!r.ok) return json({ error: r.error, message: r.message, ...(r.field ? { field: r.field } : {}) }, r.status);
    if (body.check === true) return json({ ok: true });
    body = { ...body, files: r.files!, scope: r.config.scope };
    rendered = true;
  }

  // Owner decision 12: validate first (validateScaffold: id, files, paths, duplicate targets, summary and
  // plan, the manifest's parse, schema and id, the target's state, the level), then ask the owner on
  // exactly that (D109 AF2 `app.create`; D50 `admin.change` for an overwrite, which replaces the code that
  // runs under the id and whatever was granted to it). The desktop owner and the host operator act directly.
  const env = { appsDir: resolveScopeAppsDir, exists: existsSync, rendered };
  const v = validateScaffold(body as unknown as Record<string, unknown>, env);
  if ('status' in v) return json(v.body, v.status);
  // D34: the system scope of a release is read-only; nothing to ask the owner.
  const readOnly = refuseReleaseWrite(v.dest, `Creating ${v.appId} in the ${v.scope} scope`);
  if (readOnly) return readOnly;
  // The app under this id stops when the new one overwrites or hides it: refused where that would end the
  // caller's own session, before the owner is asked.
  const owner = ownerDeps();
  const running = runningManager();
  const stops = (): boolean => running !== null && takesOver(running, v.appId, v.scope, existsSync(v.dest));
  if (running && stops()) {
    const caller = await owner.authenticate(request);
    if (caller instanceof Response) return caller;
    const refused = replaceRefusal(running, caller, v.appId);
    if (refused) return json(refused, 409);
  }
  const admin = await ownerAction(ctx, v.request, owner);
  if (admin instanceof Response) return admin;
  // …and revalidate the approved request in full right before it executes: anything that fails now, or
  // differs from what was approved (action, level, files, target), writes nothing.
  const again = validateScaffold(body as unknown as Record<string, unknown>, env);
  const changed = 'status' in again ? `it fails now: ${String(again.body['error'])}` : changedSinceApproval(v.request, again.request);
  if (changed) {
    await auditOwner(admin, v.replacing ? 'app.scaffold-overwrite' : 'app.create', {
      target: `app:${v.appId}`, outcome: 'denied', detail: { scope: v.scope, via: 'scaffold', revalidation: changed },
    });
    const r = revalidationRefusal(changed);
    return json(r.body, r.status);
  }
  const { appId, scope, appsDir, dest, files, replacing } = v;
  await auditOwner(admin, replacing ? 'app.scaffold-overwrite' : 'app.create', {
    target: `app:${appId}`, detail: { scope, via: 'scaffold', filesDigest: v.target.files.digest },
  });
  // Make sure the scope's apps dir exists: for non-system scopes on first boot it may not yet.
  try { mkdirSync(appsDir, { recursive: true }); } catch { /* best-effort */ }

  // Replace, never merge (B2/S2): the old app's instances stop, its grants are
  // revoked, its tree goes to trash with its install record, and data a
  // keep-data uninstall left is set aside for its installation instead of
  // being handed to the new app. Same as `aura dev clone --force`.
  const warnings: string[] = [];
  const replaces = stops();
  let stopped = false;
  let trash: string | null = null;
  if (running && replaces) {
    // No instance of the old code may run on under the new app's id (lib/replacedApp.ts), nor a warm one
    // start before the new app is registered.
    running.markUninstalling(appId, true);
    release.push(() => running.markUninstalling(appId, false));
    try {
      const r = await stopReplacedApp(running, appId);
      warnings.push(...r.notes);
      stopped = r.stopped;
    } catch (err) {
      return json({ error: 'stop-failed', message: `${(err as Error).message}; nothing was written.${stoppedNote(appId, true)}` }, 500);
    }
  }
  if (replacing) {
    try {
      const aside = await getNexusManager().setAsideForOverwrite(appId, scope);
      trash = aside.trash;
      if (aside.trash) warnings.push(`previous ${appId} moved to ${aside.trash}`);
      if (aside.retained) warnings.push(`data kept from the uninstalled ${appId} was set aside for that app, not handed to this one`);
    } catch (err) {
      return json({ error: 'overwrite-failed', message: `could not set ${appId} aside: ${(err as Error).message}; nothing was written.${stoppedNote(appId, stopped)}` }, 500);
    }
  }

  // Write everything. Errors here are 500s — partial writes are left in
  // place so the caller can inspect with `ls`; a future iteration could
  // stage into a temp dir + rename atomically.
  try {
    mkdirSync(dest, { recursive: true });
    for (const f of files) {
      const target = join(dest, f.relPath);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, f.content);
      chmodSync(target, scaffoldFileMode(f.mode));
    }
  } catch (err) {
    const first = stopped || trash ? [`remove the partial ${dest}`, ...(trash ? [`move ${trash} back there`] : [])] : [];
    return json({ error: 'write-failed', message: `${(err as Error).message}.${stoppedNote(appId, stopped, first)}` }, 500);
  }
  if (running && replaces) warnings.push(...endReplacedPorts(running, appId));

  // The app is a git repo from the first minute (D51/Track P): `git init -b
  // main` plus one commit of the scaffold, before deps land (the template's
  // .gitignore keeps node_modules out either way). A forced overwrite of a
  // dir that already is a repo leaves its history alone — the new files show
  // up as changes. A git failure is reported, not fatal: the app is usable.
  let gitCommit: string | null = null;
  let gitError: string | undefined;
  try { gitCommit = initRepo(dest, `Scaffold ${appId} (aura dev new)`); }
  catch (err) { gitError = (err as Error).message; console.warn(`[scaffold] ${gitError}`); }

  // Register it like an install (B1): manifest-derived projections (intents,
  // keymaps, interfaces), mounts, `app:installed`; then its installation and
  // host (D20), awaited. The watcher alone left the projections stale and,
  // over an existing app, made no installation at all.
  try {
    const mgr = getAppManager();
    mgr.reloadScopedApp(appId);
    for (const done of release.splice(0)) done();
    const hostError = await mgr.syncAppHost(appId, scope);
    if (hostError) warnings.push(`${appId} has no installation record yet (${hostError}); a shell restart allocates it.`);
  } catch (err) {
    warnings.push(`registering ${appId} failed: ${(err as Error).message}; the watcher and the next shell start reconcile it.`);
  }

  // Register the new app with pnpm so its workspace-dep symlinks (@aura/
  // app-sdk, astro, etc.) get created under apps/<id>/node_modules. Without
  // this, the next `aura app start <id>` spawns a container, hits the
  // synthesized entrypoint, can't find `node_modules/.bin/astro` (the
  // workspace root doesn't hoist astro since each app declares its own),
  // and the container dies before the health check.
  //
  // Scope semantics:
  //   • system → run `pnpm install` at workspace root. `pnpm-workspace.yaml`
  //     globs `apps/*` so the new member auto-registers.
  //   • user/global → install INTO the app's own dir, as an unprivileged uid
  //     with its own store (AF1, installAppDepsUnprivileged): `pnpm install`
  //     (astro + adapter) followed by `aura sdk install` (@aura/* from the OCI
  //     registry). Nothing missing ever falls back to root: the app installs in
  //     its own sandbox at its first start instead. We do this here, at scaffold time,
  //     rather than leaning on the SYNTHESISED_ENTRYPOINT's first-boot install:
  //     a cold `npm install` of a fresh app overruns ProotRunner's 30s health
  //     window, so the very first `aura app start` would time out. Installing
  //     now means the app is launch-ready and the entrypoint's install block is
  //     a no-op (node_modules/.bin/astro + node_modules/@aura already present).
  let installOk = true;
  let installError: string | undefined;
  if (scope === 'system') {
    const workspaceRoot = resolve(appsDir, '..');
    // Root, as the workspace's node_modules is root's: no scripts, no pnpmfile,
    // and the member's files passed refusedScaffoldFiles.
    const install = spawnSync('pnpm', [...SCAFFOLD_INSTALL_ARGS], {
      cwd: workspaceRoot,
      encoding: 'utf-8',
      timeout: 120_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    installOk = install.status === 0;
    if (!installOk) {
      installError = (install.stderr ?? install.error?.message ?? '').slice(0, 400);
      console.warn(`[scaffold] pnpm install after ${appId} failed:`, installError);
    }
  } else {
    const step = installAppDepsUnprivileged(dest);
    installOk = step.ok;
    installError = step.error;
    if (!installOk) console.warn(`[scaffold] dep install for ${appId} failed:`, installError);
  }

  // The owner's own new app is the owner's (P5-2): its Terminal runs as the owner's uid (stream T).
  const ownership = scope === 'user' ? await handOwnAppSourceToOwner(dest, appId) : null;
  if (ownership) console.warn(`[scaffold] ${appId}: ${ownership}`);

  return json({
    ok: true, appId, scope, dest, fileCount: files.length,
    ...(warnings.length ? { warnings } : {}),
    installed: installOk,
    ...(installError ? { installError } : {}),
    git: { commit: gitCommit, ...(gitError ? { error: gitError } : {}) },
  });
}

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
