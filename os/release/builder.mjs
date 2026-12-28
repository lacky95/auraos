#!/usr/bin/env node
// AuraOS release builder (Phase 6 stream B; D7, D68, D71, D94, Q34).
//
// The ONE entry that turns a verified Git revision into a release:
// `build(...)` is used by install.sh (first install, from the host), by the
// updater (stream U, from the running release's copy) and by Phase 7 system
// patches (the series slot). It runs from the TRUSTED side only (the
// installer's or the running release's copy of this file); nothing of the
// candidate runs outside the throwaway build container.
// Dependency-free (node, git, the docker CLI), like os/release-verify.mjs.
//
// It needs the data volume twice: as a local directory (`dataRoot`: `/data`
// inside AuraOS, the volume's mountpoint on the host) for its own file work,
// and by name (`dataVolume`) for the volume-subpath mounts of the build
// containers, so both views are the same files.
//
// Job steps (each one a line of the job checklist, aura/release/jobs/<job>.json,
// in SelfUpdater's step format):
//   lock       the one `system` activation lock, for the whole job (lock.mjs = core release/lock.ts's format)
//   source     fetch into the bare mirror aura/release/mirror.git (D94 git config), never /workspace
//   verify     the signed release metadata against commit and tree (D71) BEFORE anything of it runs
//   stage      git archive → releases/.staging-<job>; its tree must equal the verified tree (no .git)
//   series     the D68 series slot (series-slot.mjs, Phase 7b): the store's active series (or the one
//              passed) read, validated and applied whole to the staging tree; a conflict = needs-repair
//   images     aura-shell:<fp> and aura-base:<fp> through BuildKit; reused when the fingerprint exists; before a
//              build, the registry bases the daemon lacks are pulled by the daemon (this builder has no network)
//   base-check node -v of both images against engines.node of the staged package.json
//   deps       pnpm install --frozen-lockfile in a throwaway container (offline first, then the network)
//   build      packages, shell bundle, system apps (os/release/build.sh, --network none)
//   check      server.mjs --check in a throwaway container (--network none)
//   manifest   release.json v1 (components, composition, provenance, digests)
//   finalize   read-only, atomic rename to releases/<id>, `.complete` last
//   gc         keep current + previous (+ the new release); other releases, staging, images, their snapshots
//              go; the pnpm store is pruned monthly (gc.mjs)
// A failure at any step leaves the current release, the pointer and every
// other release untouched; the staging tree is removed.
//
// CLI (JSON result on stdout; progress on stderr; exit 0 ok, 1 failed, 3 refused, 64 usage):
//   builder.mjs build --data-root D --data-volume V [--data-subpath P] --fetch-from URL|PATH
//                     [--channel signed|main] [--maturity M] [--ref REF] [--expect-commit SHA] [--line L]
//                     [--keys DIR]... [--key FILE]... [--pin ID]... [--composition desktop|server]
//                     [--infra FILE] [--first-install] [--job ID]
//                     [--series-dir DIR | --series-store DIR --series-rev REV | --no-series]
//                     [--validate-only] [--image-change-approved] [--expect-series-digest D] [--expect-inputs FILE]
//   builder.mjs series-plan --series-dir DIR [--commit SHA]   (Phase 7b: what an operator authorizes)
//   builder.mjs series-import --data-root D --series-dir DIR --digest D [--source S] [--ref R] [--by TEXT]
//   (build … --series-store S --series-rev R --mark-installed: an install-time series, approved + active on success)
//   builder.mjs status --data-root D
//   builder.mjs gc --data-root D [--data-volume V [--data-subpath P]] [--prune-store auto|now|never] [--held-by JOB]
//     --held-by (also for build): the caller (stream U's switch job) holds the activation lock as JOB; it runs under it
//     and leaves it held. Without it, gc takes the lock itself.
//   builder.mjs check [--only=PKGS] [--worktree DIR] [--cpus N --memory 6g --pids N] [--network none|bridge]
//                     [--timeout SEC] [--env K=V]... [--lock FILE | --no-lock] [--no-git] [-- CMD...]
//     D106 item 1: a package suite, typecheck, lint or build of a worktree in the same throwaway
//     container, limits enforced (check.mjs); the command's exit code and output.
//
// Every throwaway container (build steps and check) comes from container.mjs with a
// resources.limits profile (limits.mjs = core runtimes/container/limits.ts): RELEASE_BUILD_LIMITS
// for a release build, DEFAULT_CHECK_LIMITS for a check.
//
// D94 (IC-5 call site): the build's infrastructure inputs are either given (`--infra FILE`: install.sh
// renders them on the host before any data volume config exists) or come from the propagation API
// (os/infra/propagate.mjs = core infra/propagate.ts): `propagatedInfra()` below, before the first
// network access. No config = today's behaviour; a config before IC-5 is refused, never ignored.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  ReleaseVerifyError, gitTreeOfDir, parseArgs, provenanceOf, emptyTrust, trustFrom,
} from '../release-verify.mjs';
import { renameDurable, writeFileDurable, writeJsonDurable } from './durable.mjs';
import { LineError, SOURCE_REFSPECS, acceptManifests, installedState, readAccepted, selectForBuild } from './lines.mjs';
import { ACTIVATION_BUSY, LockError, acquireLock, lockStatus } from './lock.mjs';
import { checkMain } from './check.mjs';
import { throwawayArgs, volumeSubpath } from './container.mjs';
import { PRUNE_MODES, gc, listReleases, readPointer } from './gc.mjs';
import { imageFingerprint, registryBases, satisfiesNode, targetsOf, unaccountable } from './images.mjs';
import { RELEASE_BUILD_LIMITS } from './limits.mjs';
import {
  COMPLETE_MARKER, RELEASE_RECORD, STAGING_PREFIX, assertReleaseId, layout, newJobId,
} from './layout.mjs';
import { fetchFailure, localUploadPack, readJson, removeTree, run } from './proc.mjs';
import {
  EMPTY_SERIES_DIGEST, SeriesSlotError, applyToStaging, dependencyInputPaths, imageInputPaths, importStore, markInstalled, readSeriesInput, seriesForBuild, seriesIdentity, touchedComponents,
} from './series-slot.mjs';
import * as infraPropagation from '../infra/propagate.mjs';
import { checkResolver } from '../infra/config.mjs';
import { splitKeys as splitMtlsKeys } from '../infra/adapters/mtls.mjs';
import { isMainModule } from '../main-module.mjs';
import { PERSISTED_FORMAT_FILE, diskShortfall, persistedFormatOf } from './activate.mjs';

export { gc, listReleases, readPointer, removeTree, run };

export const RELEASE_RECORD_VERSION = 1;
export const COMPOSITIONS = Object.freeze(['desktop', 'server']);
export const SHELL_TARGET = 'release';          // stream L's Dockerfile target
export const SHELL_TARGET_PRE_L = 'development'; // until L adds `release` (recorded in images.target)
export const BASE_TARGET = 'aura-base';

export const BUILD_STEPS = Object.freeze([
  { key: 'lock', label: 'Activation lock taken' },
  { key: 'source', label: 'Source fetched into the mirror' },
  { key: 'verify', label: 'Release verified (signature, commit, tree)' },
  { key: 'stage', label: 'Staging tree extracted and matches the verified tree' },
  { key: 'series', label: 'System patch series validated and applied (D68)' },
  { key: 'images', label: 'Images built or reused' },
  { key: 'base-check', label: 'Image Node versions satisfy engines.node' },
  { key: 'deps', label: 'Dependencies installed (frozen lockfile, throwaway container)' },
  { key: 'build', label: 'Packages, shell and system apps built (throwaway container)' },
  { key: 'check', label: 'server.mjs --check passed' },
  { key: 'manifest', label: 'release.json written' },
  { key: 'finalize', label: 'Release finalized (read-only, complete)' },
  { key: 'gc', label: 'Old releases removed (current + previous kept)' },
  { key: 'complete', label: 'Done: process finished and acknowledged' },
]);

export class BuildError extends Error {
  constructor(code, message, { step, exit = 1 } = {}) { super(message); this.code = code; this.step = step; this.exit = exit; }
}
const refuse = (code, message) => { throw new BuildError(code, message, { exit: 3 }); };

// ── process helpers ─────────────────────────────────────────────────────────

/**
 * `git archive <commit> | tar -x -C dir`, both statuses checked. Resolves only after BOTH processes closed:
 * tar can finish (its stdin at EOF) before git's own exit is seen, and reading git's status then (null) failed
 * a good extraction with an empty error (the flaky release-builder tests of 2026-11-27).
 */
export function archiveInto(mirror, commit, dir, env) {
  const closed = (p) => new Promise((res) => { p.on('error', (e) => res({ code: 127, error: e.message })); p.on('close', (code, signal) => res({ code, signal })); });
  const ga = spawn('git', ['-C', mirror, 'archive', '--format=tar', commit], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const tar = spawn('tar', ['-x', '-C', dir], { stdio: ['pipe', 'ignore', 'pipe'] });
  let err = '';
  ga.stderr.on('data', (d) => { err += d; });
  tar.stderr.on('data', (d) => { err += d; });
  tar.stdin.on('error', () => { /* tar died early: its status says so */ });
  ga.stdout.pipe(tar.stdin);
  return Promise.all([closed(ga), closed(tar)]).then(([g, t]) => {
    const why = [g.code !== 0 && `git archive exit ${g.code ?? g.signal}${g.error ? ` (${g.error})` : ''}`, t.code !== 0 && `tar exit ${t.code ?? t.signal}${t.error ? ` (${t.error})` : ''}`].filter(Boolean);
    return { ok: !why.length, err: `${why.join('; ')}${why.length && err ? ': ' : ''}${err}`.trim() };
  });
}

const sha256File = (f) => `sha256:${createHash('sha256').update(readFileSync(f)).digest('hex')}`;

/** Read-only for everyone (a-w), except the top dir (finalize writes `.complete` into it last). */
function makeReadOnly(top) {
  const walk = (p, isTop) => {
    const st = lstatSync(p);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) for (const n of readdirSync(p)) walk(join(p, n), false);
    if (!isTop) chmodSync(p, st.mode & ~0o222);
  };
  walk(top, true);
}

// ── pointer (the first install writes it; switching is stream U's activate) ─

/** The very first pointer of an install: there is no previous release, no data to snapshot. */
export function writeFirstPointer(dataRoot, { id, jobId, line = null, now = new Date() }) {
  const L = layout(dataRoot);
  assertReleaseId(id);
  if (existsSync(L.pointer)) refuse('pointer-exists', 'a release is already current: switching releases is an activation (stream U), not a first install');
  if (!existsSync(join(L.release(id), COMPLETE_MARKER))) refuse('incomplete', `release ${id} is not complete`);
  mkdirSync(dirname(L.pointer), { recursive: true });
  const p = { v: 1, current: id, previous: null, switchedAt: now.toISOString(), jobId, ...(line ? { line } : {}) };
  writeJsonDurable(L.pointer, p);
  return p;
}

// ── the build ───────────────────────────────────────────────────────────────

function newJob(id, opts) {
  return {
    id, kind: 'release-build', phase: 'running', startedAt: new Date().toISOString(),
    steps: BUILD_STEPS.map((s) => ({ ...s, status: 'pending' })),
    input: {
      channel: opts.channel, maturity: opts.maturity ?? null, ref: opts.ref ?? null,
      composition: opts.composition, firstInstall: Boolean(opts.firstInstall),
    },
    log: [],
  };
}

/** Normalised D94 build inputs (`--infra FILE`); no config = today's behaviour. */
export function infraInputs(x) {
  const i = x ?? {};
  return {
    digest: i.digest ?? null,
    buildArgs: i.buildArgs ?? {},
    env: i.env ?? {},
    secrets: i.secrets ?? {},        // { id: file } BuildKit secret files (never args, env or layers)
    publicContext: i.publicContext ?? null,
    caBundle: i.caBundle ?? null,
    gitConfig: i.gitConfig ?? null,
    network: i.network ?? null,      // D94-DNS-1: { view, restricted, shares } (os/infra/config.mjs resolveNetwork)
  };
}

/**
 * D94-DNS-1: one consumer's share of the build's name resolution (`release-image`, `release-deps`), or
 * null when the config sets none. A refused share (a setting this build path can not take) stops the
 * build here, with its D105 code and fix: never a build on another resolver.
 */
export function buildNetworkShare(infra, consumer) {
  if (!infra?.network) return null;
  const s = infra.network.shares?.[consumer];
  if (!s) throw new BuildError('infra-not-propagated', `the build's name resolution has no ${consumer} share: rebuild its inputs`, { exit: 3 });
  if (s.refused) throw new BuildError(s.refused.code, `${s.refused.message}: ${s.refused.fix}`, { exit: 3 });
  return s;
}

/** Docker's flags for a share's `apply` part (a `docker run` container): `--dns`, `--dns-search`, `--add-host`. */
export function dockerNetworkFlags(share) {
  if (!share) return [];
  return [
    ...share.apply.servers.flatMap((x) => ['--dns', x]),
    ...share.apply.search.flatMap((x) => ['--dns-search', x]),
    ...share.apply.hosts.flatMap((h) => ['--add-host', `${h.name}:${h.ip}`]),
  ];
}

/**
 * The image build's resolver check (D94-DNS-1, `release-image` share): BuildKit's RUN steps on the docker
 * driver resolve through the DAEMON (its `dns`/`dns-search`, else the host's resolv.conf, else Docker's
 * public fallback); a build has no per-build DNS. So the daemon's view is read once, from a container
 * of the default bridge network (the same source), and must carry the configured servers and search
 * domains; in a restricted profile (infra-public-fallback=deny) Docker's public fallback, or no
 * resolver at all, is refused instead of used. Throws a BuildError (fail closed) naming the fix.
 */
export async function checkBuildResolver({ docker, share, restricted, configuredServers, image }) {
  if (!share || (!share.verify.servers.length && !share.verify.search.length && !restricted)) return null;
  const r = await run(docker, ['run', '--rm', '--network', 'bridge', '--entrypoint', 'cat', image, '/etc/resolv.conf']);
  if (r.code) throw new BuildError('infra-dns-unverifiable', `the Docker daemon's resolver could not be read (${r.out.trim().split('\n').slice(-2).join(' / ')}): the configured name resolution is required for the image build, so it is not built on an unknown resolver`, { exit: 3 });
  const p = checkResolver(share, { consumer: 'release-image', resolvConf: r.out, restricted, configuredServers });
  if (p.length) throw new BuildError(p[0].code, `${p.map((x) => x.message).join('; ')}: ${p[0].fix}`, { exit: 3 });
  return r.out;
}

/**
 * The IC-5 call site: the build's D94 inputs from the propagation API (os/infra/propagate.mjs, the
 * twin of core infra/propagate.ts) when no `--infra` inputs are given. Secret files land in the
 * job's own dir (`jobDir`, removed after the run); the caller calls `dispose()` in a `finally`. The
 * other fields are the render's own (the same as core infra/build.ts releaseBuildInfra, which the
 * updater passes as `--infra`): the Docker Hub mirror as a build arg, the rendered dir as the
 * named build context, the corporate CA, the git config. No rendered config: empty inputs (today).
 * `system:` credentials are resolved only by the kernel (the updater's `--infra`): without a
 * resolver here such a config is refused (`infra-credential-unresolved`), never built without them.
 */
export async function propagatedInfra({ dataRoot, jobDir, resolve }) {
  // `digest` is THE infraDigest (os/infra/config.mjs configDigest: the stored config, refs
  // normalised, not the render); the render digest only locates the rendered dir.
  const digest = infraPropagation.infraDigest(dataRoot);
  const rendered0 = infraPropagation.renderDigest(dataRoot);
  const env = infraPropagation.infraExecEnv('release-build', { dataDir: dataRoot });
  const s = await infraPropagation.buildSecrets({ jobDir, dataDir: dataRoot, ...(resolve ? { resolve } : {}) });
  if (!rendered0) return { inputs: infraInputs({ digest, env: { ...env }, secrets: { ...s.secrets } }), dispose: s.dispose };
  const rendered = join(dataRoot, 'aura/infra/generated', rendered0.slice('sha256:'.length));
  // D94-DNS-1: no D64 policy here (the kernel's --infra carries it): restricted only from the install seed.
  const seed = infraPropagation.storedPolicySeed(dataRoot);
  const network = infraPropagation.resolveInfraNetwork(rendered, ['release-image', 'release-deps'], { restricted: seed?.publicFallback === 'deny' }) ?? null;
  const text = (f) => { try { return readFileSync(join(rendered, f), 'utf8'); } catch { return ''; } };
  const docker = text('oci/mirrors').split('\n').map((l) => l.split('\t')).find(([k]) => k === 'docker.io')?.[1];
  return {
    inputs: infraInputs({
      digest, env: { ...env }, secrets: { ...s.secrets },
      buildArgs: docker ? { DOCKER_IO_REGISTRY: docker.replace(/\/+$/, '') } : {},
      publicContext: rendered,
      caBundle: text('corporate-ca.pem').trim() ? join(rendered, 'corporate-ca.pem') : null,
      gitConfig: text('gitconfig').trim() ? join(rendered, 'gitconfig') : null,
      network,
    }),
    dispose: s.dispose,
  };
}

export { fetchFailure, localUploadPack };

/**
 * git's environment for the mirror fetch (D94): the render's git config, the credential-bearing
 * proxy (infra_proxy), the git credential store (infra_git) and the client certificates
 * (infra_mtls, keys split into `dir`, 0600) of this build only. Nothing of it reaches argv.
 */
export function infraGitEnv(infra, dir, base = process.env) {
  const env = { ...base, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' };
  if (infra.gitConfig) env.GIT_CONFIG_GLOBAL = infra.gitConfig;
  if (infra.secrets.infra_proxy) {
    const p = readFileSync(infra.secrets.infra_proxy, 'utf8').trim();
    env.https_proxy = env.HTTPS_PROXY = p;
    env.http_proxy = env.HTTP_PROXY = infra.secrets.infra_proxy_http ? readFileSync(infra.secrets.infra_proxy_http, 'utf8').trim() : p;
  }
  const cfg = [];
  if (infra.secrets.infra_git) cfg.push(['credential.helper', `store --file=${infra.secrets.infra_git}`]);
  const keys = mtlsKeys(infra, join(dir, 'mtls'));
  for (const { host, cert, key } of keys) cfg.push([`http.https://${host}/.sslCert`, cert], [`http.https://${host}/.sslKey`, key]);
  if (cfg.length) {
    env.GIT_CONFIG_COUNT = String(cfg.length);
    cfg.forEach(([k, v], i) => { env[`GIT_CONFIG_KEY_${i}`] = k; env[`GIT_CONFIG_VALUE_${i}`] = v; });
  }
  return env;
}

/**
 * The client certificates of a build (IC-8): `[{ name, host, cert, key }]` with each key split out
 * of infra_mtls into `dir` (0600) and its public certificate from the render (mtls/<name>.crt).
 * `paths(name)` maps both to where a container sees them (default: these host paths).
 */
export function mtlsKeys(infra, dir, paths = null) {
  if (!infra.secrets.infra_mtls || !infra.publicContext) return [];
  let clients = '';
  try { clients = readFileSync(join(infra.publicContext, 'mtls', 'clients'), 'utf8'); } catch { return []; }
  const keys = splitMtlsKeys(readFileSync(infra.secrets.infra_mtls, 'utf8'));
  const out = [];
  for (const line of clients.split('\n').filter(Boolean)) {
    const [name, host] = line.split('\t');
    if (!keys[name] || !host) continue;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const key = join(dir, `${name}.key`);
    if (!existsSync(key)) writeFileDurable(key, keys[name], { mode: 0o600 });
    const p = paths ? paths(name) : { cert: join(infra.publicContext, 'mtls', `${name}.crt`), key };
    out.push({ name, host, ...p });
  }
  return out;
}

/** pnpm's metadata cache, inside the store mount (aura/pnpm-store/metadata-cache): kept with the store across builds. */
export const PNPM_METADATA_CACHE = '/pnpm-store/metadata-cache';

/** The throwaway build's container (container.mjs): staging + store only, no socket, no home, the release limits profile. */
export function buildContainerArgs({ name, image, dataVolume, stagingSub, storeSub, publicSub, renderSub, secretsSub, env = {}, network, limits, networkFlags = [] }) {
  const vol = (target, subpath, readonly = false) => ({ type: 'volume', source: dataVolume, target, subpath, readonly });
  const mounts = [vol('/workspace', stagingSub), vol('/pnpm-store', storeSub)];
  if (publicSub) mounts.push(vol('/etc/aura/build-infra', publicSub, true));
  if (renderSub) mounts.push(vol('/etc/aura/infra', renderSub, true));
  if (secretsSub) mounts.push(vol('/run/aura-build', secretsSub, true));
  return throwawayArgs({
    name, image, network, networkFlags, limits: limits ?? RELEASE_BUILD_LIMITS, workdir: '/workspace', mounts,
    // npm_config_nodedir: node-gyp (node-pty has no linux prebuild) compiles against the image's own Node headers.
    // Without it, it downloads the headers tarball and extracts it as root, which `--cap-drop ALL` refuses
    // (fchown EPERM): every build on a fresh pnpm store failed at deps (D121 dry-run sample, vm2 2026-12-01).
    // pnpm_config_cache_dir (pnpm 12 reads pnpm_config_*, not npm_config_*, for its own settings): pnpm 12 verifies the
    // lockfile against the registry METADATA (supply-chain policy) before it installs, also with --offline. Under the
    // throwaway HOME that cache was lost after every build, so the offline-first deps step always failed
    // (ERR_PNPM_NO_OFFLINE_META) and went to the network. It lives with the store it describes.
    env: { HOME: '/tmp', npm_config_store_dir: '/pnpm-store', pnpm_config_cache_dir: PNPM_METADATA_CACHE, npm_config_nodedir: '/usr/local', ...env }, entrypoint: 'sh',
  });
}

/** An image's repository as the daemon lists it in RepoDigests: no tag, no digest, Docker Hub's own prefixes dropped. */
const repoOf = (ref) => ref.split('@')[0].replace(/:[^/:]+$/, '').replace(/^(index\.)?docker\.io\//, '').replace(/^library\//, '');

/**
 * The digest of each base image ref (null: it can't be pinned): the ref's own digest, else the local image's
 * RepoDigests entry for that repository, else (no local image) the registry's, through buildx imagetools (metadata
 * only, nothing runs). A local image without such an entry (built or loaded here) is what a build would use, so the
 * registry's digest would name something else: null.
 */
export async function resolveBases(docker, refs) {
  const from = {};
  for (const ref of refs) {
    from[ref] = null;
    if (!/^[A-Za-z0-9][\w.:/@-]*$/.test(ref)) continue;   // an unresolved variable, or no image ref at all
    const own = /@(sha256:[0-9a-f]{64})$/.exec(ref);
    if (own) { from[ref] = own[1]; continue; }
    const local = await run(docker, ['image', 'inspect', '--format', '{{json .RepoDigests}}', ref]);
    try {
      if (local.code === 0) {
        const hit = (JSON.parse(local.out.trim().split('\n').pop()) ?? []).find((d) => repoOf(d) === repoOf(ref));
        from[ref] = hit ? hit.slice(hit.indexOf('@') + 1) : null;
      } else {
        const r = await run(docker, ['buildx', 'imagetools', 'inspect', '--format', '{{json .Manifest}}', ref]);
        const digest = r.code ? null : JSON.parse(r.out.slice(r.out.indexOf('{'), r.out.lastIndexOf('}') + 1)).digest;
        if (/^sha256:[0-9a-f]{64}$/.test(digest)) from[ref] = digest;
      }
    } catch { /* unreadable answer: not pinned */ }
  }
  return from;
}

/**
 * The resolved inputs of a build (Phase 7b binding): lockfile digest, the package manager pin, the
 * Node versions of both images, the image ids, and, when the series changes the images, the
 * digest of every external base image the build uses (`from`: resolveBases).
 */
export async function resolveInputs({ docker, staging, images, node, rebuildsImage = false, from = {} }) {
  const pkg = readJson(join(staging, 'package.json')) ?? {};
  const imageId = async (ref) => {
    const r = await run(docker, ['image', 'inspect', '--format', '{{.Id}}', ref]);
    return r.code ? null : (r.out.trim().split('\n').pop() || null);
  };
  return {
    lockfileHash: existsSync(join(staging, 'pnpm-lock.yaml')) ? sha256File(join(staging, 'pnpm-lock.yaml')) : null,
    packageManager: typeof pkg.packageManager === 'string' ? pkg.packageManager : null,
    node: { base: node.base ?? null, shell: node.shell ?? null },
    images: { base: await imageId(images.base), shell: await imageId(images.shell) },
    rebuildsImage,
    from,
  };
}

/** What differs between approved and resolved inputs (empty: the same build). */
export function inputsDiff(want, got) {
  const out = [];
  const cmp = (k, a, b) => { if ((a ?? null) !== (b ?? null)) out.push(`${k} ${a ?? 'none'} → ${b ?? 'none'}`); };
  cmp('lockfile', want.lockfileHash, got.lockfileHash);
  cmp('packageManager', want.packageManager, got.packageManager);
  cmp('node(base)', want.node?.base, got.node?.base);
  cmp('node(shell)', want.node?.shell, got.node?.shell);
  // Reused images must be the very same; images the series rebuilds are pinned by their bases.
  if (!want.rebuildsImage) { cmp('image(base)', want.images?.base, got.images?.base); cmp('image(shell)', want.images?.shell, got.images?.shell); }
  // Both ways: a base the approval doesn't name (an approval recorded without its bases) is a difference too.
  for (const ref of new Set([...Object.keys(want.from ?? {}), ...Object.keys(got.from ?? {})])) cmp(`base image ${ref}`, want.from?.[ref], got.from?.[ref]);
  return out;
}

/**
 * Promotion (release lines, owner 2026-12-28): the same signed commit under another version, for example a candidate
 * that became the release, whose build is already here. Its files are reused, not built again, but only when everything a build depends
 * on is the same and the tree still has the digest its record names. `differs` says why a build of the commit was not used.
 */
export function promotableBuild(dataRoot, want) {
  const differs = [];
  for (const r of listReleases(dataRoot)) {
    const rec = r.complete ? readJson(join(layout(dataRoot).release(r.id), RELEASE_RECORD)) : null;
    if (!rec || rec.id !== r.id || rec.commit !== want.commit || rec.id === want.id || rec.meta?.signed !== true || !rec.version) continue;
    const no = [];
    const cmp = (k, a, b) => { if ((a ?? null) !== (b ?? null)) no.push(`${k} ${a ?? 'none'} → ${b ?? 'none'}`); };
    cmp('tree', rec.gitTree, want.gitTree);
    cmp('patch series', rec.series?.digest, want.seriesDigest);
    cmp('composition', rec.composition, want.composition);
    cmp('infrastructure', rec.infraDigest, want.infraDigest);
    for (const k of ['base', 'shell', 'target']) cmp(`image ${k}`, rec.images?.[k], want.images[k]);
    no.push(...inputsDiff(rec.inputs ?? {}, want.inputs));
    if (!no.length && `sha256:${gitTreeOfDir(layout(dataRoot).release(rec.id), { algo: 'sha256', skip: [RELEASE_RECORD, COMPLETE_MARKER] })}` !== rec.treeDigest) no.push('its files are not the recorded ones');
    if (!no.length) return { from: rec, differs };
    differs.push(`${rec.id}: ${no.join('; ')}`);
  }
  return { from: null, differs };
}

const touchedNote = (series) => (series.touched?.length ? ` (system patches touch ${series.touched.map((t) => t.component).join(', ')})` : '');
const shortHash = (o) => createHash('sha256').update(JSON.stringify(o)).digest('hex').slice(0, 8);

/** Release id: `<version or "main">-<commit12>-<inputs8>`. */
export function releaseIdOf({ version, commit, seriesDigest, composition, infraDigest }) {
  const v = version && /^[0-9A-Za-z.+-]+$/.test(version) ? version : 'main';
  return `${v}-${commit.slice(0, 12)}-${shortHash({ seriesDigest, composition, infraDigest })}`;
}

/** Components of a staged tree (before the build): every package, every system app, os/, the root inputs. */
export function sourceComponents(dir) {
  const out = [];
  const tree = (rel) => gitTreeOfDir(join(dir, rel));
  for (const [kind, base, marker] of [['package', 'packages', 'package.json'], ['app', 'apps', 'app.manifest.json']]) {
    if (!existsSync(join(dir, base))) continue;
    for (const n of readdirSync(join(dir, base)).sort()) {
      if (existsSync(join(dir, base, n, marker))) out.push({ name: n, kind, path: `${base}/${n}`, tree: tree(`${base}/${n}`) });
    }
  }
  if (existsSync(join(dir, 'os'))) out.push({ name: 'os', kind: 'os', path: 'os', tree: tree('os') });
  const rootFiles = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.base.json', 'Dockerfile', 'docker-compose.yml']
    .filter((f) => existsSync(join(dir, f)));
  const h = createHash('sha256');
  for (const f of rootFiles) h.update(f).update('\0').update(readFileSync(join(dir, f))).update('\0');
  out.push({ name: '_root', kind: 'root', files: rootFiles, sha256: h.digest('hex') });
  return out;
}

const readVersionConst = (dir, rel, name) => {
  try { const m = new RegExp(`export const ${name}\\s*=\\s*(\\d+)`).exec(readFileSync(join(dir, rel), 'utf8')); return m ? Number(m[1]) : null; } catch { return null; }
};

/**
 * Builds one release. Options:
 *   dataRoot, dataVolume       the data volume (local path + name); dataSubpath: dataRoot's place inside it
 *   fetchFrom                  URL or path the mirror fetches from now (refs/heads/main and the tags)
 *   channel, maturity, ref     what to build (owner answer c; S's selectRelease)
 *   trust                      the verifier side's trust (never the candidate's keys)
 *   expectCommit               refuse unless the selection resolves to it (install.sh verified it already)
 *   composition                desktop | server
 *   infra                      D94 build inputs (infraInputs)
 *   infraFile                  the same as a JSON file (`--infra`), read after the job is saved
 *   series                     Phase 7: the series to apply; refused in Phase 6 when non-empty
 *   firstInstall               write the first pointer (no current release yet)
 *   lock                       a lock handle the caller (U) already holds; else taken here
 *   limits                     resources.limits of the throwaway containers ({cpus, memoryBytes, pids}; RELEASE_BUILD_LIMITS)
 *   jobId, docker, log, timeouts
 * Resolves { ok, id, release, reused, job }; throws BuildError (job file records the step).
 */
export async function build(o) {
  const docker = o.docker ?? 'docker';
  const log = o.log ?? ((s) => process.stderr.write(`[builder] ${s}\n`));
  const jobId = o.jobId ?? newJobId();
  const composition = o.composition ?? 'desktop';
  if (!COMPOSITIONS.includes(composition)) refuse('usage', `unknown composition ${composition}`);
  const channel = o.channel ?? 'signed';
  if (!o.dataRoot || !o.dataVolume) refuse('usage', 'dataRoot and dataVolume are required');
  if (o.dataSubpath && o.dataSubpath.split('/').includes('..')) refuse('usage', 'dataSubpath must stay inside the volume');
  const L = layout(o.dataRoot);
  // Given inputs (install.sh) or, in the source step, the propagation API (propagatedInfra).
  let infra = o.infra ? infraInputs(o.infra) : null;
  let disposeInfra = null;
  const timeouts = { deps: 30 * 60_000, build: 45 * 60_000, check: 5 * 60_000, image: 60 * 60_000, ...(o.timeouts ?? {}) };
  mkdirSync(L.jobs, { recursive: true });
  const job = newJob(jobId, { ...o, channel, composition });
  const save = () => writeJsonDurable(L.job(jobId), job);
  const step = (key, status, detail) => {
    const s = job.steps.find((x) => x.key === key);
    Object.assign(s, { status, at: new Date().toISOString() }, detail !== undefined ? { detail: String(detail).slice(0, 400) } : {});
    if (detail !== undefined) job.log.push(`${key}: ${String(detail).slice(0, 400)}`);
    save();
  };
  let current = 'lock';
  const begin = (key) => { current = key; step(key, 'running'); log(`${key} …`); };
  const done = (key, detail) => { step(key, 'done', detail); if (detail) log(`${key}: ${detail}`); };
  save();

  let lock = o.lock ?? null;
  const ownLock = !lock;
  const staging = L.staging(jobId);
  const jobFiles = L.jobFiles(jobId);
  let finalized = false;
  try {
    // D94 (`--infra FILE`): read once the job is saved, so a missing or broken inputs file fails this job.
    if (o.infraFile !== undefined) {
      try { infra = infraInputs(JSON.parse(readFileSync(o.infraFile, 'utf8'))); } catch (e) {
        throw new BuildError('infra-inputs', `the build's infrastructure inputs (${o.infraFile}) can not be read: ${e.message}`, { exit: 3 });
      }
    }
    // 1. lock
    begin('lock');
    if (ownLock) {
      try { lock = acquireLock(L.lock, { jobId, by: o.firstInstall ? 'system.release.install' : 'system.release.build' }); } catch (e) {
        if (e instanceof LockError) throw new BuildError(e.code, e.message, { exit: 3 });
        throw e;
      }
    } else if (!lock.owned()) refuse('activation-busy', 'the caller\'s activation lock is not held');
    done('lock', lock.brokeStale ? `took over a stale lock of ${lock.brokeStale.jobId ?? 'an unknown job'}` : `held by ${lock.jobId}`);
    // Plan §U step 1 (§7.2 disk-full): free disk ≥ 2× the current release, before anything is fetched or staged.
    // The first install has no current release to measure.
    const cur = o.firstInstall ? null : readPointer(o.dataRoot)?.current;
    const short = cur && existsSync(L.release(cur)) ? (o.diskShortfall ?? diskShortfall)(o.dataRoot, cur) : null;
    if (short) refuse(short.code, `${short.message}: nothing was built`);

    // 2. source: the bare mirror under /data, never /workspace
    begin('source');
    if (!o.fetchFrom) refuse('usage', 'fetchFrom is required');
    if (!infra) {
      try {
        ({ inputs: infra, dispose: disposeInfra } = await propagatedInfra({ dataRoot: o.dataRoot, jobDir: jobFiles }));
      } catch (e) {
        if (e?.code === 'infra-not-propagated' || e?.code === 'infra-credential-unresolved') throw new BuildError(e.code, e.message, { exit: 3 });
        throw e;
      }
    }
    const gitEnv = infraGitEnv(infra, join(jobFiles, 'git'));
    if (!existsSync(join(L.mirror, 'HEAD'))) {
      mkdirSync(L.mirror, { recursive: true });
      const r = await run('git', ['init', '-q', '--bare', L.mirror], { env: gitEnv });
      if (r.code) throw new BuildError('mirror', `git init of the mirror failed: ${r.out.trim()}`);
    }
    const f = await run('git', ['-C', L.mirror, 'fetch', '--prune', '--force', '--tags', '--no-recurse-submodules', ...localUploadPack(o.fetchFrom), '--', o.fetchFrom,
      ...SOURCE_REFSPECS], { env: gitEnv, timeoutMs: 15 * 60_000 });
    if (f.code) throw new BuildError('fetch', `fetching ${o.fetchFrom} failed: ${fetchFailure(f.out)}`);
    done('source', `mirror ${L.mirror}`);

    // 3. verify (D71): before anything from the candidate runs or is even extracted
    begin('verify');
    // The release line, if the selection is a line's (lines.mjs): what its manifests say is accepted from here on.
    let sel, line, manifests, notice;
    try {
      ({ sel, line, manifests, notice } = selectForBuild(L.mirror, {
        channel, maturity: o.maturity ?? 'alpha', ref: o.ref ?? undefined, line: o.line ?? undefined, trust: channel === 'main' ? emptyTrust() : (o.trust ?? emptyTrust()),
        firstInstall: Boolean(o.firstInstall), accepted: channel === 'main' ? {} : readAccepted(o.dataRoot), installed: installedState(o.dataRoot),
      }));
    } catch (e) {
      if (e instanceof LineError) throw new BuildError(`line-${e.code}`.replace(/^line-line-/, 'line-'), `release line refused (${e.code}): ${e.message}`, { exit: 3 });
      if (e instanceof ReleaseVerifyError) throw new BuildError(`verify-${e.code}`, `release verification refused (${e.code}): ${e.message}`, { exit: 3 });
      throw e;
    }
    if (o.expectCommit && sel.commit !== o.expectCommit) refuse('verify-moved', `the source moved: expected ${o.expectCommit}, the selection is ${sel.commit}`);
    if (manifests.length) acceptManifests(o.dataRoot, manifests);
    if (notice) job.log.push(`verify: ${notice}`);
    job.input.commit = sel.commit;
    job.input.line = line;
    done('verify', channel === 'signed' ? `${sel.ref} ${sel.commit} signed by ${sel.keyId}${line ? `, line ${line}` : ''}` : `unsigned ${sel.ref} ${sel.commit}`);

    // 4. stage: git archive, then the staged files must BE the verified tree
    begin('stage');
    mkdirSync(L.releases, { recursive: true });
    removeTree(staging);
    mkdirSync(staging, { recursive: true });
    const ar = await archiveInto(L.mirror, sel.commit, staging, gitEnv);
    if (!ar.ok) throw new BuildError('stage', `extracting ${sel.commit} failed: ${ar.err.trim()}`);
    const stagedTree = gitTreeOfDir(staging);
    if (stagedTree !== sel.gitTree) refuse('tree-mismatch', `the staged tree ${stagedTree} is not the verified tree ${sel.gitTree}`);
    const pkg = readJson(join(staging, 'package.json')) ?? {};
    let sourceComps = sourceComponents(staging);
    done('stage', `staged tree = verified tree ${sel.gitTree}`);

    // 5. series slot (D68, Phase 7b): the WHOLE series applied to the full source tree (D73),
    // with the one patch library; a patch that does not apply is "needs repair" (nothing else runs).
    begin('series');
    const imageFps = (dir) => {
      const t = targetsOf(existsSync(join(dir, 'Dockerfile')) ? readFileSync(join(dir, 'Dockerfile'), 'utf8') : '');
      const shellT = t.includes(SHELL_TARGET) ? SHELL_TARGET : SHELL_TARGET_PRE_L;
      if (!t.includes(shellT) || !t.includes(BASE_TARGET)) return null;
      return { base: imageFingerprint(dir, BASE_TARGET, { extra: infra.digest ?? '' }).fingerprint, shell: imageFingerprint(dir, shellT, { extra: infra.digest ?? '' }).fingerprint };
    };
    let read = null;
    try { read = await seriesForBuild({ store: L.seriesStore, requested: o.series ?? null }); } catch (e) {
      if (e instanceof SeriesSlotError) throw new BuildError(e.code, e.message, { exit: 3 });
      throw e;
    }
    const enabled = read ? read.patches.filter((p) => p.enabled) : [];
    let series = { digest: EMPTY_SERIES_DIGEST, base: null, order: [] };
    let rebuildsImage = false;
    let upstreamImages = null;
    if (read) {
      const ident = await seriesIdentity(read, sel.commit);
      upstreamImages = imageFps(staging);
      if (enabled.length) {
        const r = await applyToStaging({ staging, mirror: L.mirror, commit: sel.commit, patches: read.patches });
        if (!r.ok) {
          const e = new BuildError('needs-repair', `patch ${r.failed.index + 1} "${r.failed.subject}" (${r.failed.file}) does not apply to ${sel.commit.slice(0, 12)}`
            + `${r.conflicts.length ? `: conflicts in ${r.conflicts.join(', ')}` : ''} (${r.message})`, { exit: 3 });
          e.repair = { release: sel.meta?.version ?? null, commit: sel.commit, rev: read.rev, patch: { file: r.failed.file, subject: r.failed.subject, sha256: r.failed.sha256 ?? null },
            index: r.failed.index, reason: 'conflict', conflicts: r.conflicts, message: r.message };
          job.repair = e.repair;
          throw e;
        }
      }
      if (enabled.length) sourceComps = sourceComponents(staging);   // release.json describes the patched source
      const patched = imageFps(staging);
      rebuildsImage = Boolean(upstreamImages && patched && (upstreamImages.base !== patched.base || upstreamImages.shell !== patched.shell));
      const touched = await touchedComponents(read.patches, sourceComps);
      series = {
        digest: ident.digest,
        base: { commit: sel.commit, version: channel === 'signed' ? sel.meta.version : null },
        order: enabled.map((p) => ({ file: p.file, sha256: p.sha256, subject: p.subject })),
        disabled: read.patches.filter((p) => !p.enabled).map((p) => ({ file: p.file, sha256: p.sha256, subject: p.subject })),
        target: { kind: 'system' },
        rev: read.rev,
        declaredBase: read.series.base,
        rebased: read.series.base.commit !== sel.commit,
        binding: ident.binding,
        flags: read.flags,
        touched,
        rebuildsImage,
        // Owner 2026-11-27: Dockerfile and image changes are named in the approval and the install prompt.
        imageFiles: await imageInputPaths(read.patches),
        touchesDependencies: touched.length > 0 && (await dependencyInputPaths(read.patches)).length > 0,
      };
    }
    job.series = series.order.length || series.disabled?.length ? { digest: series.digest, rev: series.rev ?? null, patches: series.order.length, rebuildsImage } : null;
    done('series', read ? `${series.order.length} patch(es) applied${series.disabled?.length ? `, ${series.disabled.length} disabled` : ''} (${series.digest})${rebuildsImage ? ', changes the images' : ''}` : `no series ${series.digest}`);

    const version = channel === 'signed' ? sel.meta.version : (pkg.version ?? null);
    const id = releaseIdOf({ version: channel === 'signed' ? version : null, commit: sel.commit, seriesDigest: series.digest, composition, infraDigest: infra.digest });
    job.input.releaseId = id;
    if (o.expectSeriesDigest && o.expectSeriesDigest !== series.digest) {
      refuse('series-moved', `the series is ${series.digest}, not the approved ${o.expectSeriesDigest}: approve the new revision`);
    }
    if (rebuildsImage && !o.validateOnly && !o.imageChangeApproved) {
      refuse('image-change-unapproved', 'the series changes what the AuraOS images are built from: the image is built only after the activation was approved');
    }
    if (!o.validateOnly && existsSync(join(L.release(id), COMPLETE_MARKER))) {
      // The same inputs were built before (a rollback target, a retried install): reuse it.
      if (o.expectInputs) {
        // Reusing a release is reusing its build: it must have been built from the approved inputs.
        const diff = inputsDiff(o.expectInputs, readJson(join(L.release(id), RELEASE_RECORD))?.inputs ?? {});
        if (diff.length) refuse('build-inputs-moved', `release ${id} exists but was built from other inputs: ${diff.join('; ')}`);
      }
      for (const k of ['images', 'base-check', 'deps', 'build', 'check', 'manifest', 'finalize']) step(k, 'skipped', `release ${id} exists`);
      removeTree(staging);
      finalized = true;
      if (o.firstInstall && !readPointer(o.dataRoot)) writeFirstPointer(o.dataRoot, { id, jobId, line });
      begin('gc');
      const g = await gc({ dataRoot: o.dataRoot, keep: [id], activeJob: jobId, docker, log, dataVolume: o.dataVolume, dataSubpath: o.dataSubpath, pruneStore: o.pruneStore ?? 'auto', limits: o.limits });
      done('gc', g.removed.length ? `removed ${g.removed.join(', ')}` : 'nothing to remove');
      return finish({ ok: true, id, reused: true, release: readJson(join(L.release(id), RELEASE_RECORD)) });
    }

    // 6. images (privileged side, BuildKit; secrets only as secret mounts)
    begin('images');
    if (!existsSync(join(staging, 'Dockerfile'))) refuse('bad-dockerfile', 'the release has no Dockerfile: it cannot be built as a release');
    const dockerfile = readFileSync(join(staging, 'Dockerfile'), 'utf8');
    const targets = targetsOf(dockerfile);
    const shellTarget = targets.includes(SHELL_TARGET) ? SHELL_TARGET : SHELL_TARGET_PRE_L;
    if (!targets.includes(shellTarget) || !targets.includes(BASE_TARGET)) refuse('bad-dockerfile', `the release's Dockerfile lacks the ${shellTarget} or ${BASE_TARGET} target`);
    const hasBuildx = (await run(docker, ['buildx', 'version'])).code === 0;
    const secretIds = Object.keys(infra.secrets).sort();
    if (!hasBuildx && secretIds.length) refuse('legacy-builder', 'build secrets are configured (D94) but buildx (BuildKit) is missing: the legacy builder would put them at risk; install the buildx plugin');
    const images = {};
    // The registry bases, pulled by the Docker DAEMON (its own network, proxy, mirrors and trust: operator-owned, D94
    // §6.5, as install.sh pulls the Node image) before the first build: this builder runs --network none, and BuildKit
    // fetches a registry's auth token on the CLIENT side, so a base the daemon does not have cannot be resolved from
    // here (a fresh host failed every Normal install, vm3 2026-12-02 'fetch anonymous token … network is unreachable').
    // A ref the Dockerfile pins by digest is pulled by that digest; a local image is never pulled again.
    let basesReady = false;
    // D94-DNS-1: the image build's share (a refused one stops here) and whether the daemon's resolver was checked.
    const imageNet = buildNetworkShare(infra, 'release-image');
    let resolverChecked = false;
    const pullBases = async () => {
      for (const ref of registryBases(dockerfile, [BASE_TARGET, shellTarget], infra.buildArgs)) {
        if ((await run(docker, ['image', 'inspect', '--format', '{{.Id}}', ref])).code === 0) continue;
        log(`images: pull ${ref} (by the daemon)`);
        const p = await run(docker, ['pull', '-q', ref], { timeoutMs: timeouts.image });
        if (p.code) throw new BuildError('image-pull', `the Docker daemon could not pull the base image ${ref}: ${p.out.trim().split('\n').slice(-3).join(' / ')} (its proxy, mirror and registry login are the daemon's own: D94 §6.5)`);
      }
      basesReady = true;
    };
    // Phase 7b: an image-changing series is bound to its base images by digest. The validation resolves them; the
    // approved build resolves them again BEFORE it builds, stops on any difference and builds from exactly those
    // digests: a named context per ref, since BuildKit may else ask the registry for the tag again (it does with the
    // containerd image store). Tag and digest: that store finds a local image by its tag, the classic one by the digest.
    const basesOf = () => resolveBases(docker, registryBases(dockerfile, [BASE_TARGET, shellTarget], infra.buildArgs, { unresolved: true }));
    const bound = rebuildsImage && Boolean(o.validateOnly || o.expectInputs);
    let from = {};
    const pins = [];
    if (bound) {
      const odd = unaccountable(dockerfile);
      if (odd) refuse('base-image-unpinned', `the changed Dockerfile has ${odd}: its base images can not all be named and pinned by digest; write it without`);
      if (!o.validateOnly) await pullBases();
      from = await basesOf();
      // BuildKit names a context without Docker Hub's prefixes and :latest: such a pin would replace a stage of that name.
      const clash = Object.keys(from).find((r) => /^[^:@]+(:latest)?$/.test(r.slice(r.lastIndexOf('/') + 1)) && targets.some((t) => t.toLowerCase() === repoOf(r)));
      if (clash) refuse('base-image-unpinned', `the base image ${clash} can not be pinned while a stage has the same name: rename the stage, or give the image a tag`);
      const loose = Object.entries(from).filter(([, d]) => !d).map(([r]) => r);
      if (loose.length) {
        refuse('base-image-unpinned', `cannot pin the base image(s) ${loose.join(', ')} by digest: an image-changing series is built only from pinned bases. `
          + 'Pull them on the host (docker pull) and validate again; an image built or loaded locally may have no registry digest, and a ref must be written without nested or defaulted variables or stage numbers');
      }
      if (!o.validateOnly) {
        const diff = inputsDiff(o.expectInputs, { ...o.expectInputs, from });
        if (diff.length) refuse('build-inputs-moved', `the build resolved other inputs than the approved ones: ${diff.join('; ')}`);
        for (const [ref, d] of Object.entries(from)) if (!ref.includes('@')) pins.push('--build-context', `${ref}=docker-image://${ref}@${d}`);
        if (pins.length && !hasBuildx) refuse('base-image-unpinned', 'the approved base images can be pinned only by buildx (BuildKit): install the buildx plugin');
      }
    }
    for (const [key, target, repo] of [['base', BASE_TARGET, 'aura-base'], ['shell', shellTarget, 'aura-shell']]) {
      // Validating an unapproved series that changes the images: its code is built and checked
      // in the UPSTREAM images (an image build runs Dockerfile steps on the privileged side).
      // An image built from approved bases carries them in its fingerprint: one built from others is never reused.
      const extra = `${infra.digest ?? ''}${pins.length ? `\0${JSON.stringify(from)}` : ''}`;
      const fingerprint = o.validateOnly && rebuildsImage ? upstreamImages[key] : imageFingerprint(staging, target, { extra }).fingerprint;
      const tag = `${repo}:${fingerprint}`;
      images[key] = tag;
      if ((await run(docker, ['image', 'inspect', '--format', '{{.Id}}', tag])).code === 0) { log(`images: reuse ${tag}`); continue; }
      if (o.validateOnly && rebuildsImage) refuse('upstream-image-missing', `the upstream image ${tag} is not there to validate an image-changing series in; build the release without the series first`);
      const args = hasBuildx ? ['buildx', 'build', '--load'] : ['build'];
      args.push('--target', target, '-t', tag, '-f', join(staging, 'Dockerfile'));
      for (const [k, v] of Object.entries(infra.buildArgs)) args.push('--build-arg', `${k}=${v}`);
      for (const sid of secretIds) args.push('--secret', `id=${sid},src=${infra.secrets[sid]}`);
      if (infra.publicContext && hasBuildx) args.push('--build-context', `aura-infra-public=${infra.publicContext}`);
      args.push(...pins);
      // D94-DNS-1: host mappings reach the RUN steps as --add-host; servers/search are the daemon's (checked below).
      for (const h of imageNet?.apply.hosts ?? []) args.push('--add-host', `${h.name}:${h.ip}`);
      args.push(staging);
      if (!basesReady) await pullBases();
      if (!resolverChecked) {
        const probe = registryBases(dockerfile, [BASE_TARGET, shellTarget], infra.buildArgs)[0] ?? null;
        if (imageNet && (imageNet.verify.servers.length || imageNet.verify.search.length || infra.network.restricted) && !probe) {
          refuse('infra-dns-unverifiable', 'the image build needs the daemon\'s resolver checked (D94-DNS-1) but no base image is there to read it from');
        }
        if (probe && await checkBuildResolver({ docker, share: imageNet, restricted: !!infra.network?.restricted, configuredServers: infra.network?.view?.servers ?? [], image: probe })) {
          job.log.push(`images: D94-DNS-1 the daemon's resolver carries the configured name resolution (servers ${imageNet.verify.servers.join(',') || '-'}, search ${imageNet.verify.search.join(',') || '-'}, restricted ${!!infra.network?.restricted})`);
          log(job.log[job.log.length - 1]);
        }
        if (imageNet?.apply.hosts.length) { job.log.push(`images: D94-DNS-1 host mappings ${imageNet.apply.hosts.map((h) => h.name).join(',')}`); log(job.log[job.log.length - 1]); }
        resolverChecked = true;
      }
      log(`images: build ${tag} (target ${target})`);
      const r = await run(docker, args, { timeoutMs: timeouts.image, env: { ...process.env, DOCKER_BUILDKIT: '1' } });
      if (r.code) {
        // D94-DNS-1: a build step that refused its name resolution names its own code (os/infra/build-env.sh).
        const dns = /aura-infra: D94-DNS-1 (infra-hosts-[a-z-]+): (.*)$/m.exec(String(r.out));
        if (dns) refuse(dns[1], `building ${tag}: ${dns[2].trim()}`);
        throw new BuildError('image-build', `building ${tag} failed: ${r.out.trim().split('\n').slice(-5).join(' / ')}`);
      }
      // D94-DNS-1: the build steps' own name-resolution evidence (os/infra/build-env.sh), once per distinct line.
      for (const e of new Set(String(r.out).split('\n').map((l) => /aura-infra: (D94-DNS-1 in-build .*)$/.exec(l)?.[1]?.trim()).filter(Boolean))) {
        job.log.push(`images: ${tag} ${e}`);
        log(job.log[job.log.length - 1]);
      }
    }
    images.target = shellTarget;
    done('images', `${images.shell}, ${images.base}${shellTarget !== SHELL_TARGET ? ` (target ${shellTarget}: no release target yet, stream L)` : ''}`);

    // 7. base check (Astro 7 lesson)
    begin('base-check');
    const required = pkg.engines?.node ?? null;
    const node = { required };
    for (const key of ['base', 'shell']) {
      const r = await run(docker, ['run', '--rm', '--network', 'none', '--entrypoint', 'node', images[key], '-v']);
      const v = r.out.trim().split('\n').pop();
      if (r.code || !/^v\d+\.\d+\.\d+/.test(v)) throw new BuildError('base-check', `cannot read the Node version of ${images[key]}: ${r.out.trim()}`);
      node[key] = v;
      if (!satisfiesNode(v, required)) refuse('base-check', `${images[key]} has Node ${v}, but this release requires ${required} (engines.node): rebuild the image`);
    }
    done('base-check', `base ${node.base}, shell ${node.shell}, required ${required ?? 'any'}`);

    // Phase 7b: the RESOLVED build inputs. A validation records them; the approved build of the same
    // series must resolve to exactly the same (owner 2026-11-27: mutable dependencies or base images
    // never silently change an approved build).
    if (rebuildsImage && !bound) from = await basesOf();   // authorized at install time: recorded, nothing to compare with
    const inputs = await resolveInputs({ docker, staging, images, node, rebuildsImage, from });
    if (o.expectInputs) {
      const diff = inputsDiff(o.expectInputs, inputs);
      if (diff.length) refuse('build-inputs-moved', `the build resolved other inputs than the approved ones: ${diff.join('; ')}`);
    }

    const same = o.validateOnly || sel.signed !== true ? { from: null, differs: [] }
      : promotableBuild(o.dataRoot, { id, commit: sel.commit, gitTree: sel.gitTree, seriesDigest: series.digest, composition, infraDigest: infra.digest, images, inputs });
    const promoted = same.from;
    if (!promoted) for (const d of same.differs) { job.log.push(`build: the commit was built before, but not from the same inputs, so it is built again (${d})`); log(job.log[job.log.length - 1]); }

    // 8.–10. throwaway container: deps, build, check
    mkdirSync(L.pnpmStore, { recursive: true });
    // dataSubpath: where dataRoot sits inside the volume ('' = its root; a scratch dir in e2e checks).
    const sub = (abs) => volumeSubpath(o.dataRoot, o.dataSubpath, abs);
    let publicSub = null;
    let renderSub = null;
    const env = { ...infra.env, AURA_COMPOSITION: composition };
    if (infra.publicContext) {
      // The render's env points into /etc/aura/infra (CA bundle, npmrc, pip/uv and git config): a
      // read-only copy of the public render there, the same view an app container gets (D94 §5.3).
      const rc = join(jobFiles, 'infra-public');
      cpSync(infra.publicContext, rc, { recursive: true, dereference: true });
      renderSub = sub(rc);
    }
    if (infra.caBundle) {
      mkdirSync(join(jobFiles, 'public'), { recursive: true });
      copyFileSync(infra.caBundle, join(jobFiles, 'public', 'ca.pem'));
      chmodSync(join(jobFiles, 'public', 'ca.pem'), 0o444);
      publicSub = sub(join(jobFiles, 'public'));
      env.NODE_EXTRA_CA_CERTS = '/etc/aura/build-infra/ca.pem';
    }
    // @security-control inv.payload-code-isolated (unapproved series: validate-only, offline, own store)
    // An unapproved series (validate-only) never writes the pnpm store approved builds use.
    const store = o.validateOnly ? L.pnpmStoreUnapproved : L.pnpmStore;
    mkdirSync(store, { recursive: true });
    const base = { image: images.shell, dataVolume: o.dataVolume, stagingSub: sub(staging), storeSub: sub(store), publicSub, renderSub, limits: o.limits };
    const shName = (s) => `aura-release-${s}-${jobId.toLowerCase()}`;

    let apps = [];
    if (promoted) {
      const why = `the build of ${promoted.id}: same commit and inputs`;
      for (const k of ['deps', 'build', 'check']) step(k, 'skipped', why);
      log(`build: reuse ${why}`);
      current = 'build';
      removeTree(staging);
      const cp = await run('cp', ['-a', L.release(promoted.id), staging], { timeoutMs: timeouts.build });
      if (cp.code) throw new BuildError('build', `copying ${why} failed: ${cp.out.trim().split('\n').pop()}`);
      chmodSync(staging, 0o755);
      for (const n of [RELEASE_RECORD, COMPLETE_MARKER]) rmSync(join(staging, n), { force: true });
    } else {
    begin('deps');
    const offline = await run(docker, [...buildContainerArgs({ ...base, name: shName('deps-offline'), network: 'none', env }), 'os/release/build.sh', 'deps', '--offline'],
      { timeoutMs: timeouts.deps, name: shName('deps-offline') });
    let depsDetail = 'from the store only (--network none)';
    if (offline.code) {
      // Registry access: the default bridge (never aura-net), credentials only as a 0400 file, removed after the run.
      let secretsSub = null;
      const depEnv = { ...env };
      // Unapproved code never runs while the network or a credential is there: the fetch skips every
      // lifecycle script (AURA_BUILD_IGNORE_SCRIPTS), then they run offline in their own container.
      if (o.validateOnly) depEnv.AURA_BUILD_IGNORE_SCRIPTS = '1';
      // ...and a series that changes what the install reads (package manifests, lockfile, workspace, npm or
      // pnpm config) gets no registry credential at all (no npmrc secret, proxy or client key; the public
      // render stays): its fetch runs anonymously or fails clearly.
      const noCreds = o.validateOnly && series.touchesDependencies === true;
      const creds = noCreds ? {} : infra.secrets;
      const renderNpmrc = renderSub && existsSync(join(jobFiles, 'infra-public', 'npmrc'));
      const npmrc = [creds.infra_npmrc, creds.infra_proxy, creds.infra_mtls].filter(Boolean);
      if (npmrc.length || renderNpmrc) {
        const sd = join(jobFiles, 'secrets');
        mkdirSync(sd, { recursive: true, mode: 0o700 });
        // The render's npmrc first (pnpm reads no global npmrc: the build's user config is all of it).
        let text = renderNpmrc ? readFileSync(join(jobFiles, 'infra-public', 'npmrc'), 'utf8') : '';
        if (creds.infra_npmrc) text += `${text && !text.endsWith('\n') ? '\n' : ''}${readFileSync(creds.infra_npmrc, 'utf8')}`;
        if (creds.infra_proxy) {
          const p = readFileSync(creds.infra_proxy, 'utf8').trim();
          text += `${text && !text.endsWith('\n') ? '\n' : ''}proxy=${p}\nhttps-proxy=${p}\n`;
        }
        // IC-8: client certificates for the registry hosts (keys in this 0400 dir, certificates in the render).
        for (const k of noCreds ? [] : mtlsKeys(infra, join(sd, 'mtls'), (n) => ({ cert: `/etc/aura/infra/mtls/${n}.crt`, key: `/run/aura-build/mtls/${n}.key` }))) {
          text += `${text && !text.endsWith('\n') ? '\n' : ''}//${k.host}/:certfile=${k.cert}\n//${k.host}/:keyfile=${k.key}\n`;
        }
        writeFileDurable(join(sd, 'npmrc'), text, { mode: 0o400 });
        secretsSub = sub(sd);
        depEnv.NPM_CONFIG_USERCONFIG = '/run/aura-build/npmrc';
      }
      try {
        // D94-DNS-1: the only networked build container takes the release-deps share (--dns, --add-host).
        const networkFlags = dockerNetworkFlags(buildNetworkShare(infra, 'release-deps'));
        if (networkFlags.length) { job.log.push(`deps: D94-DNS-1 ${networkFlags.join(' ')}`); log(job.log[job.log.length - 1]); }
        const online = await run(docker, [...buildContainerArgs({ ...base, secretsSub, name: shName('deps'), network: 'bridge', env: depEnv, networkFlags }), 'os/release/build.sh', 'deps'],
          { timeoutMs: timeouts.deps, name: shName('deps') });
        if (online.code) {
          throw new BuildError('deps', `pnpm install --frozen-lockfile failed${noCreds && infra.secrets.infra_npmrc ? ' (an unapproved series that changes dependency inputs is fetched WITHOUT registry credentials)' : ''}: ${online.out.trim().split('\n').slice(-6).join(' / ')}`);
        }
      } finally {
        removeTree(join(jobFiles, 'secrets'));
      }
      depsDetail = 'fetched through the registry (default bridge network)';
      if (o.validateOnly) {
        const sc = await run(docker, [...buildContainerArgs({ ...base, name: shName('scripts'), network: 'none', env }), 'os/release/build.sh', 'scripts'],
          { timeoutMs: timeouts.deps, name: shName('scripts') });
        if (sc.code) throw new BuildError('deps', `the install scripts failed (offline, no credentials): ${sc.out.trim().split('\n').slice(-6).join(' / ')}`);
        depsDetail += '; install scripts offline, without credentials (unapproved series)';
      }
    }
    done('deps', depsDetail);

    begin('build');
    const b = await run(docker, [...buildContainerArgs({ ...base, name: shName('build'), network: 'none', env }), 'os/release/build.sh', 'build'],
      { timeoutMs: timeouts.build, name: shName('build') });
    if (b.code) throw new BuildError('build', `the release build failed${touchedNote(series)}: ${b.out.trim().split('\n').slice(-8).join(' / ')}`);
    const appsLine = b.out.trim().split('\n').reverse().find((l) => l.startsWith('{"apps":'));
    apps = appsLine ? JSON.parse(appsLine).apps : [];
    done('build', `${apps.filter((a) => a.built).length} system app build(s)`);

    begin('check');
    const c = await run(docker, [...buildContainerArgs({ ...base, name: shName('check'), network: 'none', env }), 'os/release/build.sh', 'check'],
      { timeoutMs: timeouts.check, name: shName('check') });
    if (c.code) throw new BuildError('check', `server.mjs --check failed${touchedNote(series)}: ${c.out.trim().split('\n').slice(-6).join(' / ')}`);
    done('check', 'build loaded, servers attached');
    }

    // D73: each touched component is built and deployed in this composition, or named as not deployed.
    const builtNames = new Set(apps.filter((a) => a.built).map((a) => a.id).concat(sourceComps.filter((x) => x.kind === 'package').map((x) => x.name)));
    if (series.touched) {
      for (const t of series.touched) {
        t.built = t.kind === 'os' || t.kind === 'root' ? null : builtNames.has(t.component);
        t.deployed = t.kind === 'os' || t.kind === 'root' ? true : builtNames.has(t.component);
      }
    }
    if (o.validateOnly) {
      // Phase 7b: an unapproved series was applied, built and checked in throwaway containers.
      // Nothing is finalized; the approved activation builds again with the same inputs.
      removeTree(staging);
      job.validated = { id, commit: sel.commit, version, composition, provenance: provenanceOf({ channel, signed: channel === 'signed' && sel.signed === true, seriesLength: series.order.length }),
        series: { ...series, binding: { ...series.binding, composition } }, images, inputs };
      for (const k of ['manifest', 'finalize', 'gc']) step(k, 'skipped', 'validation only');
      finalized = true;
      return finish({ ok: true, id, reused: false, validated: job.validated });
    }

    // 11. manifest
    begin('manifest');
    const signed = channel === 'signed' && sel.signed === true;
    const provenance = provenanceOf({ channel, signed, seriesLength: series.order.length });
    if (series.binding) series.binding = { ...series.binding, composition };
    const builtComps = promoted ? promoted.components.built : [
      ...sourceComps.filter((x) => x.kind === 'package').map((x) => ({ name: x.name, kind: 'package' })),
      { name: 'shell-bundle', kind: 'shell', composition, outDir: 'packages/shell/dist-prod' },
      ...apps.filter((a) => a.built).map((a) => ({ name: a.id, kind: 'app', via: a.via, ...(a.fingerprint ? { fingerprint: a.fingerprint } : {}), ...(a.outputs ? { outputs: a.outputs } : {}) })),
    ];
    const record = {
      v: RELEASE_RECORD_VERSION,
      id,
      version,
      commit: sel.commit,
      gitTree: sel.gitTree,
      channel,
      maturity: sel.maturity ?? null,
      meta: signed
        ? { signed: true, keyId: sel.keyId, metaDigest: sel.metaDigest, securityUpdate: sel.meta.securityUpdate === true, ...(sel.meta.severity ? { severity: sel.meta.severity } : {}),
          // D71 rollback rule (activate.mjs rollbackSecurity): the owner confirms a rollback past this fix by naming these.
          ...(Array.isArray(sel.meta.advisories) && sel.meta.advisories.length ? { advisories: [...sel.meta.advisories] } : {}) }
        // main channel: unsigned, so a securityUpdate claim is never honoured (D71)
        : { signed: false, metaDigest: null, securityUpdate: false },
      provenance,
      ...(provenance === 'locally-modified' ? {
        base: { commit: sel.commit, version },
        // D71: what this locally modified release is based on; it is never itself "signed".
        basedOn: { version, commit: sel.commit, metaDigest: signed ? sel.metaDigest : null, signed },
      } : {}),
      series,
      composition,
      components: {
        source: sourceComps,
        built: builtComps,
        // What this composition serves; `server` drops the desktop pages once stream W splits them.
        deployed: builtComps,
        skipped: promoted ? promoted.components.skipped : apps.filter((a) => !a.built).map((a) => ({ name: a.id, reason: a.skipped ?? 'failed' })),
      },
      images,
      node,
      lockfileHash: inputs.lockfileHash,
      inputs,
      infraDigest: infra.digest,
      // AURA_CONTRACT lives in contract/types.ts (since Phase 6 G); appContract.ts held it in older revisions.
      auraContract: readVersionConst(staging, 'packages/core/src/contract/types.ts', 'AURA_CONTRACT')
        ?? readVersionConst(staging, 'packages/core/src/contract/appContract.ts', 'AURA_CONTRACT'),
      ari: readVersionConst(staging, 'packages/core/src/runtimes/ari.ts', 'ARI_VERSION'),
      builtAt: new Date().toISOString(),
      builderJob: jobId,
      // Promotion: this version was not built itself; the build it is, under the version it was built and signed as.
      ...(promoted ? { builtFrom: { id: promoted.id, version: promoted.version, metaDigest: promoted.meta.metaDigest, builtAt: promoted.builtFrom?.builtAt ?? promoted.builtAt, builderJob: promoted.builtFrom?.builderJob ?? promoted.builderJob } } : {}),
      // git-tree-shaped sha256 of the finalized tree without release.json and .complete (diagnose/release recomputes it).
      treeDigest: `sha256:${gitTreeOfDir(staging, { algo: 'sha256', skip: [RELEASE_RECORD, COMPLETE_MARKER] })}`,
      // The explicit persisted-format declaration (persistedFormat, migrations[]) of the staged revision; a revision
      // without a valid one records none, and the crash-loop guard then holds instead of rolling back (absent ≠ none).
      ...(persistedFormatOf(readJson(join(staging, PERSISTED_FORMAT_FILE))) ?? {}),
    };
    if (promoted && record.treeDigest !== promoted.treeDigest) refuse('promotion-mismatch', `the copy of ${promoted.id} is not the build it was made from`);
    if (!record.persistedFormat) log(`manifest: ${PERSISTED_FORMAT_FILE} missing or invalid: no persisted-format declaration (an automatic rollback after writes will be held)`);
    writeJsonDurable(join(staging, RELEASE_RECORD), record);
    done('manifest', `${id} (${provenance})${promoted ? `, the build of ${promoted.version}` : ''}`);

    // 12. finalize: read-only, atomic rename, `.complete` last
    begin('finalize');
    if (!lock.owned()) throw new BuildError('lock-lost', 'the activation lock was taken over during the build');
    makeReadOnly(staging);
    if (existsSync(L.release(id))) removeTree(L.release(id));   // an incomplete leftover of the same id
    renameDurable(staging, L.release(id));
    writeFileDurable(join(L.release(id), COMPLETE_MARKER), `${jobId}\n`, { mode: 0o444 });
    chmodSync(L.release(id), 0o555);
    finalized = true;
    if (o.firstInstall && !readPointer(o.dataRoot)) writeFirstPointer(o.dataRoot, { id, jobId, line });
    done('finalize', `releases/${id}${o.firstInstall ? ' (first install: current)' : ''}`);

    // 13. gc (Q34): current + previous, and the new release until U activates it
    begin('gc');
    const g = await gc({ dataRoot: o.dataRoot, keep: [id], activeJob: jobId, docker, log, dataVolume: o.dataVolume, dataSubpath: o.dataSubpath, pruneStore: o.pruneStore ?? 'auto', limits: o.limits });
    done('gc', g.removed.length ? `removed ${g.removed.join(', ')}` : 'nothing to remove');
    return finish({ ok: true, id, reused: false, release: record });
  } catch (e) {
    const err = e instanceof BuildError ? e : new BuildError('internal', e.message);
    err.step ??= current;
    step(current, 'failed', err.message);
    job.phase = 'failed';
    job.error = err.message;
    job.code = err.code;
    if (!finalized) removeTree(staging);
    finish(null);
    throw err;
  } finally {
    if (disposeInfra) { try { await disposeInfra(); } catch { /* the job dir goes next */ } }
    removeTree(jobFiles);
    if (ownLock && lock) lock.release();
  }

  function finish(result) {
    if (result) job.phase = 'done';
    job.finishedAt = new Date().toISOString();
    if (result) job.result = { id: result.id, reused: result.reused, ...(result.validated ? { validated: true } : {}) };
    if (result?.validated) job.phase = 'validated';
    step('complete', 'done');
    return result ? { ...result, job: jobId } : null;
  }
}

// ── status ──────────────────────────────────────────────────────────────────

export function status(dataRoot) {
  const L = layout(dataRoot);
  return {
    pointer: readPointer(dataRoot),
    releases: listReleases(dataRoot).map((r) => ({
      id: r.id, complete: r.complete, version: r.record?.version ?? null, commit: r.record?.commit ?? null,
      provenance: r.record?.provenance ?? null, composition: r.record?.composition ?? null,
    })),
    staging: existsSync(L.releases) ? readdirSync(L.releases).filter((n) => n.startsWith(STAGING_PREFIX)) : [],
    lock: lockStatus(L.lock),
  };
}

// ── CLI ─────────────────────────────────────────────────────────────────────

/** --series-dir DIR | --series-store DIR --series-rev REV | --no-series; none of them: the store's active series. */
function seriesArg(a) {
  if (a['no-series'] === true) return { none: true };
  if (typeof a['series-dir'] === 'string') return { dir: a['series-dir'] };
  // --series-rev alone: a revision of this data root's store.
  const store = typeof a['series-store'] === 'string' ? a['series-store'] : (a['data-root'] ? layout(a['data-root']).seriesStore : null);
  if (store && typeof a['series-rev'] === 'string') return { store, rev: a['series-rev'] };
  return null;
}

const jsonOut = (o) => process.stdout.write(`${JSON.stringify(o, null, 2)}\n`);

/** A lock handle for a lock another process of the same job holds (`--held-by`): owned while it names the job. */
function heldLock(file, jobId) {
  const owned = () => lockStatus(file).holder?.jobId === jobId;
  if (!owned()) throw new BuildError(ACTIVATION_BUSY, `${ACTIVATION_BUSY}: build --held-by ${jobId}, but the activation lock is not held by it`, { exit: 3 });
  return { jobId, brokeStale: null, owned, release: () => false };
}

export async function main(argv = process.argv.slice(2)) {
  if (argv[0] === 'check') return checkMain(argv.slice(1));
  const a = parseArgs(argv);
  const [cmd] = a._;
  const usage = () => { process.stderr.write('usage: builder.mjs build|status|gc|check … (see the file header)\n'); return 64; };
  try {
    switch (cmd) {
      case 'build': {
        if (!a['data-root'] || !a['data-volume'] || !a['fetch-from']) return usage();
        const r = await build({
          dataRoot: a['data-root'], dataVolume: a['data-volume'], fetchFrom: a['fetch-from'],
          dataSubpath: typeof a['data-subpath'] === 'string' ? a['data-subpath'] : undefined,
          channel: a.channel ?? 'signed', maturity: a.maturity ?? 'alpha', ref: typeof a.ref === 'string' ? a.ref : undefined,
          line: a.line === undefined ? undefined : String(a.line),
          expectCommit: typeof a['expect-commit'] === 'string' ? a['expect-commit'] : undefined,
          trust: (a.channel ?? 'signed') === 'main' ? emptyTrust() : trustFrom(a),
          composition: a.composition ?? 'desktop',
          // Read in build(), after its job is saved: an unreadable file is a failed job, not a crash without one.
          infraFile: typeof a.infra === 'string' ? a.infra : undefined,
          firstInstall: a['first-install'] === true,
          jobId: typeof a.job === 'string' ? a.job : undefined,
          // Stream U's job (Developer → Normal) holds the activation lock for the whole switch; the build runs under it.
          ...(typeof a['held-by'] === 'string' ? { lock: heldLock(layout(a['data-root']).lock, a['held-by']) } : {}),
          series: seriesArg(a),
          validateOnly: a['validate-only'] === true,
          imageChangeApproved: a['image-change-approved'] === true,
          expectSeriesDigest: typeof a['expect-series-digest'] === 'string' ? a['expect-series-digest'] : undefined,
          expectInputs: typeof a['expect-inputs'] === 'string' ? JSON.parse(readFileSync(a['expect-inputs'], 'utf8')) : undefined,
        });
        // Install-time patches: the operator-authorized store revision becomes approved and active.
        const sa = seriesArg(a);
        if (a['mark-installed'] === true && sa?.store) markInstalled({ store: sa.store, rev: sa.rev });
        jsonOut({
          ok: true, id: r.id, reused: r.reused, job: r.job, provenance: r.release?.provenance ?? r.validated?.provenance, images: r.release?.images,
          ...(r.validated ? { validated: true, series: r.validated.series } : { series: r.release?.series }),
        });
        return 0;
      }
      case 'series-plan': {
        // What an operator authorizes before an install-time series is built (Phase 7b I):
        // read and validated without git or any build; the digest is the one the build will have on --commit.
        if (!a['series-dir']) return usage();
        const read = await readSeriesInput({ dir: a['series-dir'] });
        const commit = typeof a.commit === 'string' ? a.commit : read.series.base.commit;
        const { digest } = await seriesIdentity(read, commit);
        const imageFiles = await imageInputPaths(read.patches);
        jsonOut({
          ok: true, digest, base: read.series.base, buildsOn: commit, rebased: commit !== read.series.base.commit,
          imageFiles, changesImages: imageFiles.length > 0,
          patches: read.patches.map((p) => ({
            file: p.file, subject: p.subject, sha256: p.sha256, enabled: p.enabled,
            files: p.validation.files.map((x) => ({ path: x.path, status: x.status, added: x.addedBytes })),
            flags: p.validation.flags.map((x) => x.message),
          })),
        });
        return 0;
      }
      case 'series-import': {
        // Install-time patches (Phase 7b I): the authorized series becomes the store, with its history,
        // and a handoff for the kernel's audit at first boot (patch.saved + patch.install-authorized).
        if (!a['data-root'] || !a['series-dir'] || typeof a.digest !== 'string') return usage();
        const L = layout(a['data-root']);
        const rev = importStore({ store: L.seriesStore, dir: a['series-dir'], source: String(a.source ?? a['series-dir']), by: String(a.by ?? 'the operator') });
        const handoff = join(a['data-root'], 'aura/install/patches-authorization.json');
        mkdirSync(dirname(handoff), { recursive: true });
        writeJsonDurable(handoff, { v: 1, source: String(a.source ?? ''), ref: typeof a.ref === 'string' ? a.ref : null, digest: a.digest, rev, by: String(a.by ?? 'the operator'), at: new Date().toISOString() });
        jsonOut({ ok: true, store: L.seriesStore, rev });
        return 0;
      }
      case 'status': {
        if (!a['data-root']) return usage();
        jsonOut({ ok: true, ...status(a['data-root']) });
        return 0;
      }
      case 'gc': {
        if (!a['data-root']) return usage();
        const prune = typeof a['prune-store'] === 'string' ? a['prune-store'] : 'auto';
        if (!PRUNE_MODES.includes(prune)) return usage();
        const opts = {
          dataRoot: a['data-root'], dataVolume: typeof a['data-volume'] === 'string' ? a['data-volume'] : null,
          dataSubpath: typeof a['data-subpath'] === 'string' ? a['data-subpath'] : undefined, pruneStore: prune,
        };
        const L = layout(a['data-root']);
        if (typeof a['held-by'] === 'string') {
          // Stream U's switch job holds the lock and runs gc under it; the lock stays the caller's.
          const holder = lockStatus(L.lock).holder;
          if (holder?.jobId !== a['held-by']) {
            throw new BuildError(ACTIVATION_BUSY, `${ACTIVATION_BUSY}: gc --held-by ${a['held-by']}, but the activation lock is ${holder ? `held by ${holder.jobId}` : 'not held'}`, { exit: 3 });
          }
          jsonOut({ ok: true, ...(await gc({ ...opts, activeJob: holder.jobId })) });
          return 0;
        }
        const lock = acquireLock(L.lock, { jobId: newJobId(), by: 'system.release.gc' });
        try { jsonOut({ ok: true, ...(await gc({ ...opts, activeJob: lock.jobId })) }); } finally { lock.release(); }
        return 0;
      }
      default: return usage();
    }
  } catch (e) {
    if (e instanceof BuildError || e instanceof LockError || e instanceof SeriesSlotError) {
      jsonOut({ ok: false, code: e.code, step: e.step ?? null, error: e.message, ...(e.repair ? { repair: e.repair } : {}), ...(e.refused ? { refused: e.refused } : {}) });
      return e.exit ?? 3;
    }
    throw e;
  }
}

if (isMainModule(import.meta.url)) process.exitCode = await main();
