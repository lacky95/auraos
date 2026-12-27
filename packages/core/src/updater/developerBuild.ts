/**
 * The D94 inputs of a Developer-layout update or rebuild (SelfUpdater modes `update` and `rebuild`): exactly the
 * release build's (infra/build.ts `releaseBuildInfra`, through `baseImageBuildInfra`), rendered as ONE per-job
 * compose override (os/infra/compose.mjs, the rendering install.sh uses too): the named context
 * `aura-infra-public`, the base-image registry arg, the host mappings and the BuildKit secrets. The override, the
 * inputs and the secret files (0400) live in the job's run dir under `/data/aura/infra/run/` (0700), which the
 * updater container sees at the same path. The updater script builds with it and removes the dir on exit;
 * infra/build.ts `watchHeldInfraRuns` removes it when the container was killed.
 *
 * Fail closed: a stored config whose inputs can't be prepared throws, never null. Null only without a config, or
 * with one that sets nothing (an empty render).
 */
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkDaemonResolver, releaseImageShare } from '../builds/index.js';
import { baseImageBuildInfra, InfraPropagationError, loadedOsInfra, loadOsInfra, renderDigest, UPDATE_RUN_PREFIX } from '../infra/index.js';
import { INFRA_DIR, INFRA_ROOT, type BaseImageInfra } from '../infra/types.js';

/** `file`: the per-job compose override; `dir`: the job's run dir (secrets), removed when the job ends. */
export interface DeveloperBuildInfra { file: string; dir: string }

/** True when an infrastructure config is stored or rendered: a build then needs its prepared inputs. */
export const infraConfigured = (dataDir: string): boolean =>
  renderDigest(dataDir) !== null || existsSync(join(dataDir, INFRA_DIR, 'config.yaml'));

/**
 * True when a build needs no infrastructure inputs: no config, or one that renders to nothing (e.g. policy only).
 * A config stored but not rendered is false, and so is one that can't be told (os/infra not loaded yet).
 */
export function buildsWithoutInfra(dataDir: string): boolean {
  if (!infraConfigured(dataDir)) return true;
  const osi = loadedOsInfra();
  if (renderDigest(dataDir) !== null || !osi) return false;
  const store = osi.store.readStore(osi.store.infraDir(dataDir)) as { config: unknown; files: Record<string, string> } | null;
  return !store || osi.adapters.isEmptyRender(osi.adapters.renderInfra(store.config, { root: INFRA_ROOT, files: store.files, systemBundle: osi.adapters.trust.readSystemBundle() }));
}

export async function developerBuildInfra(o: {
  dataDir: string;
  /** A local image to read the daemon's resolver from (D94-DNS-1): the shell's own. */
  probeImage: string;
  /** The daemon's resolver as a default-bridge container sees it (runtimes `baseImageDaemonOps`). */
  resolvConf: (ref: string) => Promise<{ ok: boolean; out: string }>;
  runId?: string;
  /** Tests: the inputs instead of the kernel's credentials and policy. */
  prepare?: (o: { runId: string; dataDir: string }) => Promise<BaseImageInfra | null>;
}): Promise<DeveloperBuildInfra | null> {
  if (!infraConfigured(o.dataDir)) return null;
  const osi = await loadOsInfra();
  const infra = await (o.prepare ?? baseImageBuildInfra)({ runId: o.runId ?? `${UPDATE_RUN_PREFIX}${Date.now()}`, dataDir: o.dataDir });
  if (!infra) {
    if (!buildsWithoutInfra(o.dataDir)) {
      throw new InfraPropagationError('the stored infrastructure config is not rendered: run `aura admin infra doctor`');
    }
    return null;
  }
  try {
    const share = releaseImageShare(infra.inputs);
    await checkDaemonResolver(infra, o.probeImage, o.resolvConf);
    const file = join(infra.dir, 'compose.build.yml');
    writeFileSync(file, osi.compose.renderBuildOverride({
      buildArgs: infra.inputs.buildArgs, publicContext: infra.inputs.publicContext, hosts: share?.apply.hosts ?? [], secrets: infra.inputs.secrets,
    }), { mode: 0o600 });
    return { file, dir: infra.dir };
  } catch (err) {
    rmSync(infra.dir, { recursive: true, force: true });
    throw err;
  }
}
