/**
 * The D94 inputs of one release build (os/release/builder.mjs `--infra FILE`, `BuildInfraInputs`),
 * prepared by the kernel for the updater's detached build container (SelfUpdater.startBuild): the
 * non-secret env, the build args (the Docker Hub mirror prefix), the rendered dir as the named
 * build context, the corporate CA and the git config, and the BuildKit secret files of this build
 * (buildSecrets: every credential resolved, 0400) under `/data/aura/infra/run/<runId>/` (0700).
 * The build's script removes that dir when it ends; a leftover is swept at boot, and one held by a
 * container that was killed as soon as that container is gone (watchHeldInfraRuns). No config: null
 * (the builder runs exactly as today).
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import type { BaseImageInfra, BuildInfraInputs } from './types.js';
import { INFRA_DIR } from './types.js';
import { buildSecrets, dataRootOf, infraExecEnv, InfraPropagationError, readInfraManifest, renderedSubpath, resolveInfraNetwork } from './propagate.js';
import { readInfraPolicy } from './policy.js';
import { loadOsInfra } from './osInfra.js';
import type { InfraCredential } from './credentials.js';

export const INFRA_RUN_DIR = `${INFRA_DIR}/run`;
/** A run dir older than this is a crashed build's: swept at boot. */
export const INFRA_RUN_MAX_AGE_MS = 6 * 60 * 60 * 1000;

export async function releaseBuildInfra(o: {
  runId: string; dataDir?: string; resolve?: (ref: string) => InfraCredential | null;
  /** D64 infra-public-fallback=deny (default: read from the policy; unreadable = deny). */
  restricted?: boolean;
}): Promise<{ file: string; dir: string; inputs: BuildInfraInputs } | null> {
  const root = dataRootOf(o.dataDir);
  const m = readInfraManifest(o.dataDir);
  if (!m) return null;
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(o.runId)) throw new Error(`invalid build run id: ${o.runId}`);
  const dir = join(root, INFRA_RUN_DIR, o.runId);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  try {
    const s = await buildSecrets({ jobDir: dir, ...(o.dataDir ? { dataDir: o.dataDir } : {}), ...(o.resolve ? { resolve: o.resolve } : {}) });
    const rendered = join(root, renderedSubpath(o.dataDir)!);
    const has = (f: string) => existsSync(join(rendered, f)) && readFileSync(join(rendered, f), 'utf8').trim() !== '';
    const docker = (() => {
      try { return readFileSync(join(rendered, 'oci', 'mirrors'), 'utf8').split('\n').map((l) => l.split('\t')).find(([k]) => k === 'docker.io')?.[1] ?? null; } catch { return null; }
    })();
    // THE infraDigest (os/infra/config.mjs configDigest: the stored config, refs normalised),
    // never the render digest `m.digest` (owner decision 2026-12-08, option (a)).
    const osi = await loadOsInfra();
    const store = osi.store.readStore(osi.store.infraDir(root)) as { digest: string } | null;
    if (!store) throw new InfraPropagationError('a rendered infrastructure config exists without its config.yaml');
    const inputs: BuildInfraInputs = {
      digest: store.digest,
      buildArgs: docker ? { DOCKER_IO_REGISTRY: docker.replace(/\/+$/, '') } : {},
      env: { ...infraExecEnv('release-build', o.dataDir ? { dataDir: o.dataDir } : {}) },
      secrets: s.secrets,
      publicContext: rendered,
      caBundle: has('corporate-ca.pem') ? join(rendered, 'corporate-ca.pem') : null,
      gitConfig: has('gitconfig') ? join(rendered, 'gitconfig') : null,
    };
    // D94-DNS-1: the build's name resolution through the shared contract (the builder renders the Docker
    // flags). Nothing configured and not restricted: no `network` key (the inputs stay as they were).
    const network = resolveInfraNetwork(osi, rendered, ['updater', 'release-image', 'release-deps'], {
      restricted: o.restricted ?? await restrictedByPolicy(),
    });
    if (network) inputs.network = network;
    const file = join(dir, 'inputs.json');
    writeFileSync(file, `${JSON.stringify({ v: 1, ...inputs }, null, 2)}\n`, { mode: 0o600 });
    return { file, dir, inputs };
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

/**
 * The `aura-base` safety net's inputs (builds/BaseImage.ts): exactly the release build's (`releaseBuildInfra`),
 * plus the shared contract's D94-DNS-1 resolver check (os/infra/config.mjs checkResolver, as the release builder's
 * checkBuildResolver). Null without a config. A failure removes the run dir.
 */
export async function baseImageBuildInfra(o: { runId: string; dataDir?: string }): Promise<BaseImageInfra | null> {
  const r = await releaseBuildInfra(o);
  if (!r) return null;
  try {
    const osi = await loadOsInfra();
    return { dir: r.dir, inputs: r.inputs, checkResolver: (share, opts) => osi.config.checkResolver(share, opts) };
  } catch (err) {
    rmSync(r.dir, { recursive: true, force: true });
    throw err;
  }
}

/** D105: the D64 policy could not be read, so whether the build may use Docker's public DNS fallback is unknown. */
export class InfraPolicyUnavailableError extends Error {
  readonly code = 'infra-policy-unavailable';
  readonly category = 'unavailable' as const;
  readonly fix = 'check the kernel and Valkey (`aura status`, `aura admin infra doctor`), then start the update again';
  constructor(why: string) {
    super(`the release build is refused: the security policy (infra-public-fallback) can't be read (${why}), so the build's name resolution can't be decided`);
    this.name = 'InfraPolicyUnavailableError';
  }
}

/**
 * D64 infra-public-fallback=deny decides whether the image build must refuse Docker's public DNS
 * fallback. An unreadable policy is an error here, never a guess (D117 OD6 forbids "allow"; a silent
 * "deny" would change the build's inputs without saying why): the build stops with its D105 code.
 */
async function restrictedByPolicy(): Promise<boolean> {
  let p: Awaited<ReturnType<typeof readInfraPolicy>>;
  try { p = await readInfraPolicy(); } catch (err) { throw new InfraPolicyUnavailableError((err as Error).message || String(err)); }
  if (p.unavailable) throw new InfraPolicyUnavailableError(p.unavailable);
  return p.publicFallback === 'deny';
}

/** In a run dir: the name of the container that builds with it (written before its launch). */
export const INFRA_RUN_HOLDER = 'holder';
/** A holder container younger than this may not exist yet (`docker run` is asynchronous). */
const INFRA_HOLDER_GRACE_MS = 90_000;

export function holdInfraRun(dir: string, container: string): void {
  writeFileSync(join(dir, INFRA_RUN_HOLDER), `${container}\n`, { mode: 0o600 });
}

/**
 * Removes the run dirs whose holder container is gone: it was killed (SIGKILL, OOM, a host reboot) before its own
 * exit trap could. `gone` answers true only for a container the engine says does not exist; an engine error keeps
 * the dir (a running build needs it); an empty holder file (a torn write) names none. Returns how many held dirs are left.
 */
export async function sweepHeldInfraRuns(dataDir: string, gone: (container: string) => Promise<boolean>, now = Date.now()): Promise<number> {
  const base = join(dataRootOf(dataDir), INFRA_RUN_DIR);
  let left = 0;
  let entries: string[] = [];
  try { entries = readdirSync(base); } catch { return 0; }
  for (const e of entries) {
    const f = join(base, e, INFRA_RUN_HOLDER);
    try {
      const name = readFileSync(f, 'utf8').trim();
      if (now - statSync(f).mtimeMs >= INFRA_HOLDER_GRACE_MS && (!name || await gone(name))) rmSync(join(base, e), { recursive: true, force: true });
      else left++;
    } catch { /* no holder, or removed by its own script */ }
  }
  return left;
}

/** Sweeps now and every `everyMs` until no held run dir is left (at boot, and after an updater was launched). */
export function watchHeldInfraRuns(dataDir: string, gone: (container: string) => Promise<boolean>, everyMs = 60_000): void {
  void sweepHeldInfraRuns(dataDir, gone).then((left) => {
    if (left) setTimeout(() => watchHeldInfraRuns(dataDir, gone, everyMs), everyMs).unref();
  }, () => undefined);
}

/** Run ids of a Developer update or rebuild (updater/developerBuild.ts): held by a container once launched. */
export const UPDATE_RUN_PREFIX = 'update-';
/** Run ids of a question to the release source (shell lib/release/releaseUpdate.ts): used only while the shell that asks runs. */
export const LINES_RUN_PREFIX = 'lines-';

/**
 * Boot: remove run dirs of builds that can't still be running: older than INFRA_RUN_MAX_AGE_MS, or prepared by a
 * shell that died before it launched the updater (no holder) or while it asked the release source. It runs once per
 * process, before the first request is served (bootKernel `first`; a soft restart does not run it), so none of those is
 * this shell's. Called later, it would take the files of a running question: that answers `infra-inputs`. A detached release build has no holder: its run id must have
 * neither prefix. A held dir is sweepHeldInfraRuns' alone.
 */
export function sweepInfraRuns(dataDir?: string, now = Date.now()): number {
  const base = join(dataRootOf(dataDir), INFRA_RUN_DIR);
  let n = 0;
  let entries: string[] = [];
  try { entries = readdirSync(base); } catch { return 0; }
  for (const e of entries) {
    try {
      if (existsSync(join(base, e, INFRA_RUN_HOLDER))) continue;
      if (!e.startsWith(UPDATE_RUN_PREFIX) && !e.startsWith(LINES_RUN_PREFIX) && now - statSync(join(base, e)).mtimeMs < INFRA_RUN_MAX_AGE_MS) continue;
      rmSync(join(base, e), { recursive: true, force: true });
      n++;
    } catch { /* gone */ }
  }
  return n;
}
