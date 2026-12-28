/**
 * D117.9: the facts behind the registry's `deploy.*` entries (core security/deployment.ts), read
 * from what the install recorded, never written: the Normal layout's (this shell runs from a release) `<data>/aura/release/compose.env`
 * (os/release-ctl.sh), else the Developer layout's checkout `.env` (os/developer-env.sh), and the
 * Context master key's custody (its origin, never the key). A file that can't be read is left out:
 * its entries then show as unknown.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as core from '@aura/core';

const read = (file: string): string | null => { try { return readFileSync(file, 'utf8'); } catch { return null; } };

export async function deploymentProbes(
  opts: { dataDir?: string; workspace?: string; env?: Record<string, string | undefined> } = {},
): Promise<Record<string, core.SecurityOptionValue>> {
  const env = opts.env ?? process.env;
  const dataDir = opts.dataDir ?? env['AURA_DATA_DIR'] ?? '/data';
  const workspace = opts.workspace ?? '/workspace';
  // Where the shell runs says which layout it is: compose.env and the pointer stay behind when the checkout runs again.
  const release = core.runningRelease(workspace) !== null;
  const normal = release ? read(join(dataDir, 'aura', 'release', 'compose.env')) : null;
  const developer = release ? null : read(join(workspace, '.env'));
  let origin: core.DeploymentFacts['contextKeyOrigin'] = null;
  try { origin = (await core.contextKeyStatus(dataDir)).origin; } catch { /* unknown */ }
  return core.deploymentProbeValues({
    layout: release ? 'normal' : developer !== null ? 'developer' : 'unknown',
    recorded: normal !== null ? core.parseEnvFile(normal) : developer !== null ? core.parseEnvFile(developer) : null,
    ...(!release ? { overrideFilePresent: existsSync(join(workspace, 'docker-compose.override.yml')) } : {}),
    contextKeyOrigin: origin,
    ...(env['AURA_USE_PROOT'] !== undefined ? { shellProot: env['AURA_USE_PROOT'] } : {}),
  });
}
