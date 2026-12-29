import type { APIRoute } from 'astro';
import { execFileSync } from 'node:child_process';
import {
  cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import {
  getAppManager, getNexusManager, rewriteAppIdentity,
  type ManifestPatch, type ScopeDefinition, type ScopeId,
} from '@aura/core';
import { errorText, failureResponse } from '../../../lib/appResponse.ts';
import { auditOwner, liveOwnerActionDeps, ownerAction, type OwnerActionDeps } from '../../../lib/approvals/admin.ts';
import {
  changedSinceApproval, checkCreateInputs, createRequest, landSettingsOverlay, manifestFromDir, revalidationRefusal, treeDigest,
} from '../../../lib/approvals/appCreate.ts';
import { handOwnAppSourceToOwner } from '../../../lib/identityReports.ts';
import { endReplacedPorts, replaceRefusal, stoppedNote, stopReplacedApp, takesOver } from '../../../lib/replacedApp.ts';

/**
 * Server-side app cloning — the engine behind `aura dev clone`.
 *
 * Why this lives in the shell (same reasoning as /api/admin/scaffold, which
 * this route deliberately mirrors): the CLI normally runs inside a container
 * sandbox with a SLICED bind of the apps dir — only the calling app's own
 * subdir is visible. It physically cannot read another app's source tree, let
 * alone a system-scope one. The shell has every scope's appsDir mounted, so
 * the copy happens here and the CLI only sends field overrides.
 *
 * `/api/admin/scaffold` is NOT reusable for this: it takes a UTF-8 `files[]`
 * payload capped at 1 MB and has no notion of copying an existing tree.
 * Real apps carry binary assets and blow past that on both counts.
 *
 * Invariant this route owns: the target scope must be MUTABLE. System apps can
 * be cloned FROM all day long, but never INTO — that scope is the in-repo
 * monorepo (workspace:* deps, pnpm workspace membership) and is marked
 * `immutable` by ScopeRegistry. We check the flag rather than a hardcoded id
 * so the rule survives a future scope being added.
 */

const APP_ID_RE = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/;
const SEMVER_RE  = /^\d+\.\d+\.\d+$/;

/** Build artefacts + dep trees that must never follow an app to a new id. */
const COPY_EXCLUDES = ['node_modules', '.pnpm-store', '.next', 'dist', '.astro', '.turbo', '.cache'];

interface CloneRequest {
  sourceAppId:  string;
  /** Optional — pins which scope to read the source from when an app id is
   *  shadowed across scopes. Without it we take the registry's winner. */
  sourceScope?: ScopeId;
  targetAppId:  string;
  /** Where the clone lands. Must be a mutable scope. Default 'user'. */
  scope?:       ScopeId;
  manifest?:    ManifestPatch;
  /** Substitute sourceAppId → targetAppId inside copied text files. Default true. */
  rewriteIds?:  boolean;
  /** Keep the source's originId (a move/rename of the SAME artifact). Default
   *  false: a clone is an independent app and gets a new originId — also a
   *  same-id fork into another scope. */
  keepOriginId?: boolean;
  excludeGit?:   boolean;
  stripPublish?: boolean;
  stripStore?:   boolean;
  withData?:     boolean;
  force?:        boolean;
  dryRun?:       boolean;
  /** D109 AF2: the requester's summary for the owner (Markdown, at most 8 KiB), bound by digest. */
  summary?:      string;
  /** D109: the creation plan (a JSON object), bound by digest; not interpreted yet. */
  plan?:         unknown;
}

export const POST: APIRoute = (ctx) => postClone(ctx);

export async function postClone(ctx: Parameters<APIRoute>[0], ownerDeps: () => OwnerActionDeps = liveOwnerActionDeps): Promise<Response> {
  const { request } = ctx;
  let body: CloneRequest;
  try { body = await request.json() as CloneRequest; }
  catch { return json({ error: 'invalid-json' }, 400); }

  const { sourceAppId, targetAppId } = body;
  const rewriteIds = body.rewriteIds !== false;
  const warnings: string[] = [];

  for (const [field, value] of [['sourceAppId', sourceAppId], ['targetAppId', targetAppId]] as const) {
    if (!value || !APP_ID_RE.test(value)) {
      return json({
        error: 'invalid-app-id', category: !value ? 'missing-input' : 'invalid-input', field,
        message: `${field} must match reverse-domain notation (got ${JSON.stringify(value)}).`,
        missing: [{ input: field, kind: 'field', expects: 'reverse-domain id, e.g. com.example.notes' }],
      }, 400);
    }
  }
  const inputs = checkCreateInputs(body.summary, body.plan);
  if (inputs) return json(inputs.body, inputs.status);
  if (body.manifest?.version != null && !SEMVER_RE.test(body.manifest.version)) {
    return json({ error: 'invalid-version', category: 'invalid-input', message: `version must be x.y.z (got ${JSON.stringify(body.manifest.version)}).` }, 400);
  }
  if (body.manifest?.icon != null && (body.manifest.icon.length < 1 || body.manifest.icon.length > 3)) {
    return json({ error: 'invalid-icon', category: 'invalid-input', message: 'icon must be 1–3 characters.' }, 400);
  }

  let mgr: ReturnType<typeof getAppManager>;
  try { mgr = getAppManager(); }
  catch (err) { return json({ error: 'app-manager-unavailable', message: (err as Error).message }, 503); }

  const scopes: ScopeDefinition[] = mgr.getScopeDefinitions();

  // ─── Resolve the source ──────────────────────────────────────────────────
  const sourceManifest = mgr.registry.getById(sourceAppId);
  let sourceScope: ScopeId;
  let srcDir: string;
  if (body.sourceScope) {
    const def = scopes.find((s) => s.id === body.sourceScope);
    if (!def) return json({ error: 'unknown-scope', message: `Unknown sourceScope '${body.sourceScope}'.` }, 400);
    sourceScope = def.id;
    srcDir = join(def.appsDir, sourceAppId);
  } else if (sourceManifest) {
    sourceScope = sourceManifest.scopeId;
    srcDir = mgr.registry.getAppDir(sourceAppId);
  } else {
    return json({ error: 'source-not-found', message: `App not installed: ${sourceAppId}` }, 404);
  }
  // Path guard — `getAppDir` returns a registry-computed `<appsDir>/<id>` and
  // the id is already regex-validated, so this is defence against a future
  // regex bypass rather than a live threat. Same idiom as apps/[id]/remove.ts.
  if (!resolve(srcDir).endsWith(`/${sourceAppId}`)) {
    return json({ error: 'path-escape', message: `Refusing to read unexpected path: ${srcDir}` }, 400);
  }
  if (!existsSync(srcDir)) {
    return json({ error: 'source-dir-missing', message: `${srcDir} does not exist on disk.` }, 404);
  }

  // ─── Resolve the target ──────────────────────────────────────────────────
  const targetScopeId: ScopeId = body.scope ?? 'user';
  const targetDef = scopes.find((s) => s.id === targetScopeId);
  if (!targetDef) {
    return json({ error: 'unknown-scope', message: `Unknown scope '${targetScopeId}'. Expected one of: ${scopes.map((s) => s.id).join(', ')}.` }, 400);
  }
  if (targetDef.immutable) {
    return json({
      error: 'scope-immutable',
      message: `Scope '${targetScopeId}' is immutable and cannot receive a clone. System apps can be cloned FROM, not INTO — use scope 'user' or 'global'.`,
    }, 403);
  }
  if (targetAppId === sourceAppId && targetScopeId === sourceScope) {
    return json({
      error: 'same-target',
      message: `${targetAppId} in scope '${targetScopeId}' IS the source. Pick a different app id, or a different scope to shadow it from.`,
    }, 400);
  }

  const dest = join(targetDef.appsDir, targetAppId);
  if (!resolve(dest).endsWith(`/${targetAppId}`)) {
    return json({ error: 'path-escape', message: `Refusing to write unexpected path: ${dest}` }, 400);
  }
  const destExists = existsSync(dest);
  if (destExists && !body.force) {
    return json({ error: 'exists', message: `${dest} already exists. Pass force=true to overwrite.` }, 409);
  }
  // Creating the copy (D109 AF2 `app.create`) and overwriting an existing app
  // (D50 `admin.change`: its grants are revoked, Hotfix 2 S1) are the owner's
  // decision, asked once the copy is staged so the dialog shows the manifest
  // that will land (below). A dry run writes nothing and asks nobody.

  // A clone that lands on an id already present in a LOWER-priority scope
  // masks it (AppRegistry picks the highest priority). That's a legitimate
  // "fork an OS app" flow, but the caller should say so out loud.
  const shadowed = scopes
    .filter((s) => s.priority < targetDef.priority && existsSync(join(s.appsDir, targetAppId, 'app.manifest.json')))
    .map((s) => s.id);
  const shadows = shadowed.length > 0 ? shadowed[shadowed.length - 1]! : null;

  // The app under the target id stops when the copy overwrites or hides it: refused where that would end
  // the caller's own session, before anything is staged or asked. A dry run stops nothing and says so.
  const owner = ownerDeps();
  if (takesOver(mgr, targetAppId, targetScopeId, destExists)) {
    const caller = await owner.authenticate(request);
    if (caller instanceof Response) return caller;
    const refused = replaceRefusal(mgr, caller, targetAppId);
    if (refused && !body.dryRun) return json(refused, 409);
    if (refused) warnings.push(`the real run is refused: ${refused.message} ${refused.hint}`);
  }

  const running = mgr.getInstancesByApp(sourceAppId).length;
  if (running > 0) {
    warnings.push(`${sourceAppId} has ${running} running instance(s); the copy is a point-in-time snapshot of its files.`);
  }

  // ─── Stage ───────────────────────────────────────────────────────────────
  // Deliberately NOT `<appsDir>/<id>.tmp.<ts>`: AppRegistry watches
  // `<appsDir>/*/app.manifest.json`, and `*` matches a `.tmp.<ts>` directory
  // just fine — staging there fires a premature `app:installed` for a path
  // that doesn't exist yet. `<dataDir>/clone-staging` is off the watched glob
  // and still on the same filesystem as appsDir (appsDir is `<dataDir>/apps`
  // for every mutable scope), so the final rename stays a real atomic
  // single-syscall move and chokidar observes exactly one `add`.
  const ts = Date.now();
  const staging = join(targetDef.dataDir, 'clone-staging', `${targetAppId}.${ts}`);
  const excludes = body.excludeGit ? [...COPY_EXCLUDES, '.git'] : COPY_EXCLUDES;
  // Instances keep their data in `<appDir>/<instanceId>` (instance ids start
  // with the app id), so the source dir carries live per-instance state —
  // conversations, caches, settings. That is runtime data, not source: it
  // follows only via withData, never inside the app tree.
  const rootExcludes = readdirSync(srcDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name.startsWith(sourceAppId))
    .map((e) => e.name);

  let held = false; // no warm instance of the target may start (markUninstalling)
  try {
    mkdirSync(join(targetDef.dataDir, 'clone-staging'), { recursive: true });
    try { copyTree(srcDir, staging, excludes, rootExcludes); }
    catch (err) { return json({ error: 'copy-failed', message: (err as Error).message }, 500); }

    // ─── Give the copy its identity ────────────────────────────────────────
    // id + originId (new unless keepOriginId), dataProvider.authority, tools
    // and package.json for the target scope, and the source id swept out of
    // the text files — shared with Nexus "install as" (core AppIdentity).
    const rw = rewriteAppIdentity(staging, {
      fromId: sourceAppId, toId: targetAppId, scope: targetScopeId,
      originId: body.keepOriginId ? 'keep' : 'new',
      rewriteIds, patch: body.manifest,
      stripPublish: body.stripPublish, stripStore: body.stripStore,
      sdkVersion: readSdkVersion(scopes), excludes,
    });
    if (!rw.ok) {
      return json({ error: rw.error, message: rw.message, ...(rw.issues ? { issues: rw.issues } : {}) }, 422);
    }
    warnings.push(...rw.warnings);
    if (body.keepOriginId && !rw.originId) {
      warnings.push(`${sourceAppId} has no originId to keep — the copy has none either (aura dev origin --assign).`);
    }
    const { fileCount, bytes, ported, rewrittenFiles, strippedFields } = rw;
    const originId = rw.originId;
    const sourceOriginId = rw.previousOriginId;

    if (body.dryRun) {
      return json({
        ok: true, dryRun: true, sourceAppId, sourceScope, targetAppId, scope: targetScopeId,
        sourceOriginId, originId,
        dest, fileCount, bytes, ported, rewrittenFiles, strippedFields, shadows, warnings,
      });
    }

    // Owner decision 12: the owner decides on the validated, staged copy: its manifest's facts, bound to
    // the digest of the tree that lands (its fresh originId left out) and the level derived from it.
    const decision = (): ReturnType<typeof createRequest> | { status: number; body: Record<string, unknown> } => {
      const parsed = manifestFromDir(staging, targetAppId);
      if ('status' in parsed) return parsed;
      const tree = treeDigest(staging);
      return createRequest(parsed.manifest, {
        via: 'clone', appId: targetAppId, scope: targetScopeId, dest, replaces: existsSync(dest),
        files: { digest: tree.digest, count: tree.fileCount, bytes: tree.bytes },
        source: { appId: sourceAppId, scope: sourceScope },
        ...(body.withData ? { withData: true } : {}),
        ...(body.summary !== undefined ? { summary: body.summary } : {}),
        ...(body.plan !== undefined ? { plan: body.plan } : {}),
      });
    };
    const asked = decision();
    if ('status' in asked) return json(asked.body, asked.status);
    if (existsSync(dest) !== destExists) return json(revalidationRefusal('the target appeared or went away').body, 409);
    const admin = await ownerAction(ctx, asked, owner);
    if (admin instanceof Response) return admin;
    // …and revalidate it in full right before it lands: the staged manifest, its level and tree, the target.
    const again = decision();
    const changed = 'status' in again ? `it fails now: ${String(again.body['error'])}` : changedSinceApproval(asked, again);
    if (changed) {
      await auditOwner(admin, destExists ? 'app.clone-overwrite' : 'app.create', {
        target: `app:${targetAppId}`, outcome: 'denied', detail: { sourceAppId, scope: targetScopeId, via: 'clone', revalidation: changed },
      });
      const r = revalidationRefusal(changed);
      return json(r.body, r.status);
    }
    await auditOwner(admin, destExists ? 'app.clone-overwrite' : 'app.create', {
      target: `app:${targetAppId}`, detail: { sourceAppId, scope: targetScopeId, via: 'clone', filesDigest: (asked.payload as { filesDigest?: string }).filesDigest },
    });

    // ─── Land it ───────────────────────────────────────────────────────────
    const replaces = takesOver(mgr, targetAppId, targetScopeId, destExists);
    let stopped = false;
    let trash: string | null = null;
    const landFailed = (err: unknown): Response => json({
      error: 'land-failed',
      message: `${(err as Error).message}.${stoppedNote(targetAppId, stopped, trash ? [`move ${trash} back to ${dest}`] : [])}`,
    }, 500);
    if (replaces) {
      // No instance of the old code may run on under the copy's id (lib/replacedApp.ts), nor a warm one
      // start before the copy is registered.
      mgr.markUninstalling(targetAppId, true);
      held = true;
      try {
        const r = await stopReplacedApp(mgr, targetAppId);
        warnings.push(...r.notes);
        stopped = r.stopped;
      } catch (err) {
        return await failureResponse(ctx, new Error(`${errorText(err)}; nothing was written.${stoppedNote(targetAppId, true)}`), { error: 'stop-failed' });
      }
    }
    if (destExists) {
      // Grants revoked, the tree to trash (an undo window), its stale install
      // record dropped, kept data set aside for its installation (Nexus
      // `setAsideForOverwrite`, shared with `aura dev new --force`).
      try {
        const aside = await getNexusManager().setAsideForOverwrite(targetAppId, targetScopeId);
        trash = aside.trash;
        if (aside.trash) warnings.push(`previous ${targetAppId} moved to ${aside.trash}`);
        if (aside.retained) warnings.push(`data kept from the uninstalled ${targetAppId} was set aside for that app, not handed to this one`);
      } catch (err) {
        return json({ error: 'overwrite-failed', message: `could not set ${targetAppId} aside: ${(err as Error).message}; nothing was written.${stoppedNote(targetAppId, stopped)}` }, 500);
      }
    }

    const landing = manifestFromDir(staging, targetAppId);
    if ('status' in landing) return landFailed(new Error(String(landing.body['message'] ?? landing.body['error'])));
    try { landSettingsOverlay(mgr, targetScopeId, landing.manifest); }
    catch (err) { return landFailed(err); }
    mkdirSync(targetDef.appsDir, { recursive: true });
    try {
      renameSync(staging, dest);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EXDEV' && code !== 'EBUSY' && code !== 'EPERM') return landFailed(err);
      try { cpSync(staging, dest, { recursive: true, verbatimSymlinks: true }); }
      catch (copyErr) {
        rmSync(dest, { recursive: true, force: true }); // half a copy would count as the app
        return landFailed(copyErr);
      }
      warnings.push(`landing was non-atomic (rename failed with ${code}); the registry may briefly see a partial app dir.`);
    }

    if (replaces) warnings.push(...endReplacedPorts(mgr, targetAppId));

    // ─── Optional: clone the app's runtime data ────────────────────────────
    if (body.withData) {
      const srcData = join(scopeDef(scopes, sourceScope).dataDir, 'apps', sourceAppId);
      const dstData = join(targetDef.dataDir, 'apps', targetAppId);
      if (!existsSync(srcData)) {
        warnings.push(`--with-data: ${srcData} does not exist; nothing to copy.`);
      } else if (existsSync(dstData)) {
        warnings.push(`--with-data: ${dstData} already exists; left untouched.`);
      } else {
        try {
          mkdirSync(join(targetDef.dataDir, 'apps'), { recursive: true });
          copyTree(srcData, dstData, excludes);
          warnings.push(`copied app data → ${dstData}. Note it contains per-instance subdirs named after the SOURCE's instance ids.`);
        } catch (err) {
          warnings.push(`--with-data copy failed: ${(err as Error).message}`);
        }
      }
    }

    // The owner's own copy is the owner's (P5-2), exactly as a scaffold is:
    // the owner's Terminal runs as the owner's uid (stream T) and edits it.
    if (targetScopeId === 'user') {
      const ownership = await handOwnAppSourceToOwner(dest, targetAppId);
      if (ownership) warnings.push(`${targetAppId}: ${ownership}`);
    }

    // chokidar picks the new dir up on its own within ~100 ms, but a CLI that
    // immediately runs `aura app start` would race it. Register it explicitly
    // the way a Nexus install does (`reloadScopedApp`: manifest-derived
    // projections, mounts re-bound onto the new dir, `app:installed`), then
    // wait for its installation and host (D20: a clone is a new installation).
    // A silent `reloadManifest` here hid the app from the watcher's `add`, so
    // `app:installed` never fired and the clone never got an installation.
    try {
      mgr.reloadScopedApp(targetAppId);
      if (held) { mgr.markUninstalling(targetAppId, false); held = false; }
      const hostError = await mgr.syncAppHost(targetAppId, targetScopeId);
      if (hostError) warnings.push(`${targetAppId} has no installation record yet (${hostError}); a shell restart allocates it.`);
    } catch (err) {
      warnings.push(`registering ${targetAppId} failed: ${(err as Error).message}; the watcher and the next shell start reconcile it.`);
    }

    return json({
      ok: true, sourceAppId, sourceScope, targetAppId, scope: targetScopeId,
      sourceOriginId, originId,
      dest, fileCount, bytes, ported, rewrittenFiles, strippedFields, shadows, warnings,
    });
  } finally {
    if (held) mgr.markUninstalling(targetAppId, false);
    rmSync(staging, { recursive: true, force: true });
  }
}

function scopeDef(scopes: ScopeDefinition[], id: ScopeId): ScopeDefinition {
  return scopes.find((s) => s.id === id)!;
}


/**
 * Read the live @aura/app-sdk version from the monorepo so cloned user/global
 * apps pin to whatever the local OCI registry actually has. The system scope's
 * appsDir is `<workspaceRoot>/apps`, so packages/ is its sibling.
 */
function readSdkVersion(scopes: ScopeDefinition[]): string {
  const systemDir = scopes.find((s) => s.id === 'system')?.appsDir;
  if (!systemDir) return '0.0.1';
  try {
    const pkg = JSON.parse(readFileSync(join(resolve(systemDir, '..'), 'packages/app-sdk/package.json'), 'utf-8'));
    return typeof pkg.version === 'string' ? pkg.version : '0.0.1';
  } catch {
    return '0.0.1';
  }
}

/** rsync -a with excludes, falling back to cpSync. rsync is preferred because
 *  it handles symlinks, sparse files and large trees more gracefully — and
 *  preserves the 0755 on entrypoint.sh, which a files[]-payload API can't. */
function copyTree(src: string, dst: string, excludes: string[], rootExcludes: string[] = []): void {
  mkdirSync(dst, { recursive: true });
  try {
    execFileSync('rsync', [
      '-a',
      ...excludes.map((e) => `--exclude=${e}`),
      // Leading slash anchors the pattern to the transfer root.
      ...rootExcludes.map((e) => `--exclude=/${e}`),
      `${src}/`, `${dst}/`,
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
  } catch {
    const skip = new Set(excludes);
    const skipRoot = new Set(rootExcludes.map((e) => join(src, e)));
    cpSync(src, dst, {
      recursive: true,
      // Else a link of the copy points into the source app.
      verbatimSymlinks: true,
      filter: (from) => !skip.has(from.slice(from.lastIndexOf('/') + 1)) && !skipRoot.has(from),
    });
  }
}




function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
