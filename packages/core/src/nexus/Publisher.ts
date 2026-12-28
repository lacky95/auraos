/**
 * Nexus publisher. v1 = Git publish working end-to-end; OCI publish is a
 * thin shell-out to `oras push` when the binary is available.
 *
 * Git flow:
 *   1. Validate the local manifest at `<path>/app.manifest.json`.
 *   2. Pick the target git repo URL (`--repo` flag → manifest.publish.repo
 *      → `git remote get-url origin` of the local repo).
 *   3. Stage the source into `data/nexus/publish-staging/<id>-<ts>/`
 *      respecting `.gitignore` + `manifest.publish.ignore[]`.
 *   4. Initialise or clone the target repo into the staging dir.
 *   5. Sync source on top, commit, tag, push.
 *
 * Both publishes refuse while the app tracks runtime data or secrets
 * (PublishFiles `refuseTrackedRuntimeData`, D105 `runtime-data-tracked`).
 *
 * No tokens stored — relies on the user's existing `git` credentials
 * (~/.gitconfig, ssh keys, GitHub CLI auth, etc.). For v1 that's the
 * simplest auth surface; per-Nexus tokens land in v2 with cosign.
 */
import { execFileSync } from 'node:child_process';
import {
  cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { validateStagedDir } from './Validator.js';
import { orasPushArtifact, orasSync } from './RegistryAuth.js';
import { APP_ARTIFACT_TYPE, APP_REPO_PREFIX, buildStoreAnnotations } from './ociMetadata.js';
import { readListing, screenshotInput, writeListing, type ListingInput } from './OciListing.js';
import { publishFileList, refuseTrackedRuntimeData, type PublishFileList } from './PublishFiles.js';
import { buildPublishMarker, PUBLISH_MARKER, readAppSource, stampManifest, type PublishMarker } from './AppSource.js';
import { upsertOciCatalog } from './OciCatalog.js';
import { assertGitUrl, GIT_PROTOCOLS, withAuthorGit } from '../patches/index.js';
import type { AppManifest } from '../types/manifest.js';

export interface PublishGitOpts {
  /** Local app dir to publish. */
  appPath:   string;
  /** Target git repo (https URL, `github.com/user/repo`, or `git@…`). */
  repo?:     string;
  /** Branch to push (default `main`). */
  branch?:   string;
  /** Version tag — default: manifest.version prefixed with `v`. */
  tag?:      string;
  /** Channel label (extra tag pushed alongside, e.g. `stable`). */
  channel?:  string;
  /** Where staging happens. */
  dataDir:   string;
  /** Stream progress lines to the caller. */
  onMessage?: (msg: string) => void;
}

export interface PublishGitResult {
  manifest:  AppManifest;
  repoUrl:   string;
  tag:       string;
  commit:    string;
  installCmd: string;
}

export async function publishGit(opts: PublishGitOpts): Promise<PublishGitResult> {
  const log = (m: string) => opts.onMessage?.(m);
  const appPath = resolve(opts.appPath);

  // 1. Validate manifest.
  log('validating manifest...');
  const manifest = validateStagedDir(appPath);
  requireOriginId(manifest);
  // The release leaves runtime data out, but tracked it is in the source repo.
  refuseTrackedRuntimeData(appPath, manifest.id);
  const tag = opts.tag ?? `v${manifest.version}`;
  const branch = opts.branch ?? 'main';

  // 2. Resolve target repo.
  const repoUrl = resolveTargetRepo(appPath, opts.repo, manifest);
  log(`target repo: ${repoUrl}`);

  // 3. Stage.
  const ts = Date.now();
  const stagingDir = join(opts.dataDir, 'nexus', 'publish-staging', `${manifest.id}-${ts}`);
  mkdirSync(stagingDir, { recursive: true });

  // 4. Init or clone target.
  log('preparing work tree...');
  const remoteExists = repoExistsRemotely(repoUrl);
  if (remoteExists) {
    execFileSync('git', ['clone', '--depth', '1', '--', repoUrl, stagingDir],
      { stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000, env: { ...process.env, ...GIT_PROTOCOLS } });
  } else {
    execFileSync('git', ['init', '-b', branch, stagingDir],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    execFileSync('git', ['-C', stagingDir, 'remote', 'add', '--', 'origin', repoUrl],
      { stdio: ['ignore', 'pipe', 'pipe'] });
  }

  // 5. Clobber working tree with the local source (respecting ignore list).
  log('staging source...');
  const list = syncWorkTree(appPath, stagingDir, manifest);
  logWithheld(list, log);

  // 6. Commit + tag + push.
  log('committing...');
  configureGitIdentity(stagingDir);
  execFileSync('git', ['-C', stagingDir, 'add', '-A'], { stdio: ['ignore', 'pipe', 'pipe'] });
  // `--allow-empty` so re-publishing the same source still tags the
  // current HEAD — useful for forcing a channel re-tag without bumping
  // the manifest version.
  execFileSync('git', ['-C', stagingDir, 'commit', '--allow-empty',
                       '-m', `release: ${manifest.id} ${tag}`],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['-C', stagingDir, 'tag', '-f', tag],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  if (opts.channel) {
    execFileSync('git', ['-C', stagingDir, 'tag', '-f', opts.channel],
      { stdio: ['ignore', 'pipe', 'pipe'] });
  }

  log('pushing...');
  execFileSync('git', ['-C', stagingDir, 'push', '-u', 'origin', branch, '--tags'],
    { stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000, env: { ...process.env, ...GIT_PROTOCOLS } });

  const commit = execFileSync('git', ['-C', stagingDir, 'rev-parse', 'HEAD'],
    { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();

  // 7. Build the install command we'll print to the user.
  const installCmd = `aura nexus install ${shortRepoRef(repoUrl)}#${tag}`;

  log('done.');
  return {
    manifest,
    repoUrl,
    tag,
    commit,
    installCmd,
  };
}

/** A published app must say which app it is: the store matches installs
 *  across registries and ids by originId. Publish never writes into the
 *  source tree, so the author assigns it. */
function requireOriginId(manifest: AppManifest): void {
  if (!manifest.originId) {
    throw new Error(`[NexusPublish] ${manifest.id} has no originId — run \`aura dev origin --assign ${manifest.id}\` (commit the manifest change), then publish again.`);
  }
}

/** Decide which git URL the user is publishing to. */
function resolveTargetRepo(appPath: string, flag: string | undefined, manifest: AppManifest): string {
  if (flag) return normaliseRepo(flag);
  if (manifest.publish?.repo) return normaliseRepo(manifest.publish.repo);
  // Try to read `git remote get-url origin` for the LOCAL repo containing
  // this app. Works for monorepo apps + standalone repos alike.
  let url: string | null = null;
  try {
    url = withAuthorGit(appPath, (as, repo) => (repo ? repo.origin
      : execFileSync('git', ['-C', appPath, 'remote', 'get-url', 'origin'], { ...as, stdio: ['ignore', 'pipe', 'pipe'], timeout: 5_000 }).toString().trim()));
  } catch { /* not a git repo */ }
  if (url) return normaliseRepo(url);
  throw new Error(
    '[NexusPublish] no target repo configured. Pass --repo or set ' +
    'manifest.publish.repo, or run inside a git repo with a configured origin.',
  );
}

/** Accept `github.com/user/repo`, `https://…`, or `git@…` and normalise; anything else is refused (assertGitUrl). */
function normaliseRepo(s: string): string {
  return assertGitUrl(/^https?:\/\//.test(s) || s.startsWith('git@') ? s : `https://${s}`);
}

/** Pretty short ref the user should run to install — drops https://. */
function shortRepoRef(url: string): string {
  return url.replace(/^https?:\/\//, '').replace(/\.git$/, '');
}

function repoExistsRemotely(url: string): boolean {
  try {
    execFileSync('git', ['ls-remote', '--', url],
      { stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000, env: { ...process.env, ...GIT_PROTOCOLS } });
    return true;
  } catch {
    return false;
  }
}

/** Configure local-only git identity so `git commit` doesn't fail when the
 *  user hasn't set a global identity. Inherits global if present. */
function configureGitIdentity(repoDir: string): void {
  const setLocal = (key: string, val: string) => {
    try {
      execFileSync('git', ['-C', repoDir, 'config', '--local', key, val],
        { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch { /* best-effort */ }
  };
  // Only set local if global isn't configured.
  try {
    execFileSync('git', ['-C', repoDir, 'config', 'user.name'],
      { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    setLocal('user.name',  'AuraOS Nexus');
    setLocal('user.email', 'nexus@aura.local');
  }
}

/**
 * Sync `src` → `dst`: exactly the publish file list (PublishFiles — honours
 * .gitignore + manifest.publish.ignore, never runtime data or secrets).
 * Preserves the `.git/` directory in `dst` (cloned earlier).
 */
function syncWorkTree(src: string, dst: string, manifest: AppManifest): PublishFileList {
  const list = publishFileList(src, { appId: manifest.id, ignore: manifest.publish?.ignore });
  // Remove everything in dst EXCEPT .git
  try {
    const entries = readdirSafe(dst);
    for (const e of entries) {
      if (e === '.git') continue;
      rmSync(join(dst, e), { recursive: true, force: true });
    }
  } catch { /* dst empty */ }

  for (const rel of list.files) {
    mkdirSync(dirname(join(dst, rel)), { recursive: true });
    cpSync(join(src, rel), join(dst, rel), { verbatimSymlinks: true });
  }

  // The marker says which release this is and which source commit it was
  // built from — what `aura dev checkout` puts HEAD on (AppSource.ts). An app
  // that declares `repository` gets branch + commit in its released manifest.
  const marker = writePublishMarker(src, dst, manifest);
  const stamped = releasedManifest(src, marker);
  if (stamped) writeFileSync(join(dst, 'app.manifest.json'), stamped);
  return list;
}

/** Write `.nexus-published.json` for a publish of `src` into `dir`. */
function writePublishMarker(src: string, dir: string, manifest: AppManifest): PublishMarker {
  const marker = buildPublishMarker(manifest, readAppSource(src, manifest));
  writeFileSync(join(dir, PUBLISH_MARKER), JSON.stringify(marker, null, 2));
  return marker;
}

/** `app.manifest.json` of `src` with repository.branch/commit stamped (AppSource
 *  stampManifest), or null when the app declares no repository or the commit
 *  is unknown. Publish never writes it back into `src`. */
function releasedManifest(src: string, marker: PublishMarker): string | null {
  if (!marker.source) return null;
  try { return stampManifest(readFileSync(join(src, 'app.manifest.json'), 'utf-8'), marker.source); }
  catch { return null; }
}

/** Say what the deny list kept out, so an author notices a missing file. */
function logWithheld(list: PublishFileList, log: (m: string) => void): void {
  if (!list.withheld.length) return;
  const shown = list.withheld.slice(0, 5).join(', ');
  log(`kept out ${list.withheld.length} file(s) with runtime data or secrets: ${shown}${list.withheld.length > 5 ? ', …' : ''}`);
}

function readdirSafe(p: string): string[] {
  try {
    return readdirSync(p);
  } catch {
    return [];
  }
}

/**
 * Optional OCI publish — shells out to `oras push` when available. v1
 * stretch goal: returns a clear "needs oras" error when missing.
 */
export interface PublishOciOpts {
  appPath:   string;
  /** Either a full registry path (`ghcr.io/user/app`) or a bare name
   *  registered in RegistryConfig (`local`, `my-private-mirror`). When a
   *  bare name is used, `registryResolver` must translate it to a full
   *  URL, from which the path component becomes the OCI repo. */
  registry:  string;
  tag:       string;
  channel?:  string;
  dataDir:   string;
  onMessage?: (msg: string) => void;
  /** When `opts.registry` is a bare name (no `/`), call this to resolve
   *  the full URL. Returns null when unknown — the caller then falls back
   *  to treating `opts.registry` as a literal path. */
  registryResolver?: (bareName: string) => string | null;
  /** When `opts.registry` resolves to a bare name, the actual OCI repo path
   *  has to come from somewhere. Defaults to `<appRepoPrefix>/<manifestId>`
   *  (the app store prefix — kept distinct from the `aura/<pkg>` SDK
   *  artifacts); callers can override. */
  repoPathForName?: string;
  /** The named source's `appRepoPrefix` (default `aura-apps`). */
  appRepoPrefix?: string;
  /** For a full-path target: the prefix of the source it belongs to, so the
   *  source's catalog (OciCatalog) is updated too. null/undefined = none. */
  catalogPrefix?: string | null;
}

export async function publishOci(opts: PublishOciOpts): Promise<{ ref: string }> {
  const log = (m: string) => opts.onMessage?.(m);
  try {
    execFileSync('oras', ['version'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 5_000 });
  } catch {
    throw new Error("[NexusPublish] OCI publish needs `oras` on PATH. Install via `aura install cap oras` or use git source for v1.");
  }
  log('validating manifest...');
  const manifest = validateStagedDir(opts.appPath);
  requireOriginId(manifest);
  refuseTrackedRuntimeData(opts.appPath, manifest.id);
  // Screenshot files are checked before anything is pushed (pushed after the
  // release, below): a bad image must not leave a half-published app.
  const shotRefs = manifest.store?.screenshots ?? [];
  const shotItems: ListingInput[] = shotRefs.map((r) => {
    try { return screenshotInput(r, opts.appPath); }
    catch (err) { throw new Error(`[NexusPublish] store.screenshots: ${(err as Error).message}`); }
  });

  // Pack the source into a tar.gz that `oras push` ingests.
  log('packing tarball...');
  const ts = Date.now();
  const stagingDir = join(opts.dataDir, 'nexus', 'publish-staging', `${manifest.id}-${ts}`);
  mkdirSync(stagingDir, { recursive: true });
  // Keep the tar basename relative: `oras push` runs with cwd=stagingDir and
  // (as of 1.2.0) REJECTS absolute file args unless --disable-path-validation.
  // A relative name also keeps the OCI layer title clean (`bundle.tar.gz`,
  // not a leaked tmp path).
  const tarName = 'bundle.tar.gz';
  const tarPath = join(stagingDir, tarName);

  // Exactly the publish file list (PublishFiles): .gitignore +
  // manifest.publish.ignore, never runtime data or secrets.
  const list = publishFileList(opts.appPath, { appId: manifest.id, ignore: manifest.publish?.ignore });
  logWithheld(list, log);
  // The publish marker and a stamped manifest are generated in staging
  // (publish never writes into the source tree) and added from there: tar
  // applies each -C to the names after it.
  const marker = writePublishMarker(opts.appPath, stagingDir, manifest);
  const stamped = releasedManifest(opts.appPath, marker);
  const generated = [PUBLISH_MARKER, ...(stamped ? ['app.manifest.json'] : [])];
  if (stamped) {
    writeFileSync(join(stagingDir, 'app.manifest.json'), stamped);
    manifest.repository = { ...manifest.repository!, ...(marker.source?.branch ? { branch: marker.source.branch } : {}), commit: marker.source!.commit! };
    log(`repository: ${manifest.repository.branch ?? '?'} @ ${manifest.repository.commit!.slice(0, 12)}`);
  }
  const listPath = join(stagingDir, 'files.lst');
  writeFileSync(listPath, list.files.filter((f) => !generated.includes(f)).map((f) => `${f}\0`).join(''));
  execFileSync('tar', ['-czf', tarPath, '-C', resolve(opts.appPath), '--no-recursion', '--null', '-T', listPath,
                       '-C', stagingDir, ...generated],
    { stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 });
  if (marker.source?.dirty) log('note: the app has uncommitted changes — the release records its last commit');

  // Resolve a bare-name registry through the RegistryConfig before pushing.
  // Bare = no `/` AND no `:` — looks like a label, not a URL/path. When it
  // resolves to a URL, strip the scheme + use the URL's host as the registry
  // and the configured repo path (default `aura/<manifestId>`) as the OCI
  // repo. Plain-HTTP URLs get `--plain-http` added to every oras call.
  const isBareName = !opts.registry.includes('/') && !opts.registry.includes(':');
  let registryPath = opts.registry;
  let extraFlags: string[] = [];
  let catalogPrefix: string | null = opts.catalogPrefix ?? null;
  if (isBareName && opts.registryResolver) {
    const url = opts.registryResolver(opts.registry);
    if (!url) {
      throw new Error(`[NexusPublish] registry '${opts.registry}' isn't a URL and isn't a configured registry name.`);
    }
    const { orasHostFromUrl, orasFlagsForUrl } = await import('./RegistryConfig.js');
    const host = orasHostFromUrl(url);
    const prefix = (opts.appRepoPrefix ?? APP_REPO_PREFIX).replace(/\/+$/, '');
    const repo = opts.repoPathForName ?? `${prefix}/${manifest.id}`;
    registryPath = `${host}/${repo}`;
    extraFlags = orasFlagsForUrl(url);
    if (!opts.repoPathForName) catalogPrefix = prefix;
  }

  // Embed storefront metadata as OCI manifest annotations so the catalog
  // aggregator can read it back with a single `oras manifest fetch` — no
  // bundle pull needed to list the app.
  const annotations = buildStoreAnnotations(manifest, { createdAt: new Date().toISOString(), source: marker.source });
  const annotationFlags: string[] = [];
  for (const [k, v] of Object.entries(annotations)) {
    annotationFlags.push('--annotation', `${k}=${v}`);
  }

  // Push as a single layer with the app config blob inline.
  log('pushing oci artifact...');
  const ref = `${registryPath}:${opts.tag}`;
  // orasSync adds the registry's login when the target is a private source.
  orasPushArtifact(ref, [`${tarName}:application/vnd.aura.app.bundle.v1.tar+gzip`], APP_ARTIFACT_TYPE,
    [...annotationFlags, ...extraFlags], { timeout: 180_000, cwd: stagingDir });

  // Tag additional refs. `latest` is what the catalog aggregator anchors on
  // when listing a repo; the channel label (e.g. `stable`) lets installs pin
  // a track. Both best-effort — a failed extra tag doesn't fail the publish.
  const extraTags = new Set<string>(['latest']);
  if (opts.channel) extraTags.add(opts.channel);
  extraTags.delete(opts.tag);   // already pushed as the primary ref
  for (const t of extraTags) {
    log(`tagging '${t}'...`);
    try {
      orasSync(['tag', ref, t, ...extraFlags], { timeout: 30_000 });
    } catch { /* tag is best-effort */ }
  }

  // Verify the just-pushed ref exists.
  log('verifying...');
  orasSync(['manifest', 'fetch', ref, ...extraFlags], { timeout: 30_000 });

  // Screenshots named in the manifest become the app's listing (OciListing):
  // image files are uploaded into the registry, URLs kept. The manifest is
  // declarative here — its list replaces the listing's; the listing's texts
  // (edited in Nexus) stay. No screenshots in the manifest: listing untouched,
  // so pictures managed with `aura nexus app screenshots` survive a release.
  if (shotItems.length) {
    log(`syncing ${shotItems.length} screenshot(s) into the listing...`);
    const slash = registryPath.indexOf('/');
    const target = { host: registryPath.slice(0, slash), repo: registryPath.slice(slash + 1), flags: extraFlags };
    let meta = {};
    try { meta = readListing(target)?.meta ?? {}; } catch { /* no readable listing yet */ }
    writeListing(target, shotItems, meta, opts.dataDir);
  }

  // The source's own app list, for registries without /v2/_catalog
  // (OciCatalog). Best-effort: the release is out either way, and on GitLab
  // the catalog project may not exist yet.
  if (catalogPrefix) {
    const slash = registryPath.indexOf('/');
    try {
      upsertOciCatalog(
        { host: registryPath.slice(0, slash), prefix: catalogPrefix, flags: extraFlags },
        { id: manifest.id, ...(manifest.originId ? { originId: manifest.originId } : {}), repo: registryPath.slice(slash + 1), version: manifest.version, updatedAt: new Date().toISOString() },
        opts.dataDir,
      );
      log(`catalog: listed in ${catalogPrefix}/catalog`);
    } catch (err) {
      log(`catalog not updated (${catalogPrefix}/catalog): ${(err as Error).message.split('\n').filter(Boolean).pop()}`);
    }
  }

  // Clean up the staging dir.
  try { rmSync(stagingDir, { recursive: true, force: true }); }
  catch { /* leave it */ }

  log('done.');
  return { ref };
}
