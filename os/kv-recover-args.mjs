/**
 * The `docker run` argv of the Redis→Valkey recovery container
 * (os/migrate-redis-to-valkey.mjs `recover`). Pure, so it is unit-tested
 * (packages/core/test/migration-d121.test.mjs).
 *
 * The container gets exactly the quarantine dir it reads, as a subpath of the
 * volume (or bind) the shell has it under — never `--volumes-from` the shell,
 * which would hand it the shell's Docker socket and /workspace (exceptions
 * audit F3). No capabilities, no setuid gain: redis-server runs directly as
 * uid 0 only because the quarantined files are root-owned.
 */
import { posix } from 'node:path';

/** Redis that reads every Redis 8.x snapshot (RDB ≤ 13), pinned like the Dockerfile's valkey stage. */
export const RECOVER_IMAGE = 'redis:8.2.10-bookworm@sha256:e5f23377739f95a2f530b9c99f93accb4f634577f09d00a7d8e0638f2fdf69e0';
/** Where the quarantine dir appears inside the recovery container. */
export const RECOVER_DIR = '/kv-recover';

/**
 * The `--mount` of `quarantineDir` (a path inside the shell) from the shell's own
 * mounts (`docker inspect -f '{{json .Mounts}}'`): the deepest mount containing it.
 * `dataVolume` (AURA_APP_DATA_VOLUME) overrides the volume name of a /data volume.
 */
export function quarantineMount(mounts, quarantineDir, dataVolume = '') {
  const dir = posix.resolve(quarantineDir);
  if (dir.includes(',')) throw new Error(`refusing quarantine dir with a comma: ${dir}`);
  const owner = (mounts ?? [])
    .filter((m) => m && typeof m.Destination === 'string')
    .filter((m) => dir === m.Destination || dir.startsWith(`${m.Destination.replace(/\/+$/, '')}/`))
    .sort((a, b) => b.Destination.length - a.Destination.length)[0];
  if (!owner) throw new Error(`${dir} is on no mount of the shell; nothing to lend the recovery container`);
  const rel = posix.relative(owner.Destination, dir);
  if (!rel || rel.startsWith('..')) throw new Error(`${dir} is not below ${owner.Destination}`);
  if (owner.Type === 'volume') {
    const name = (owner.Destination === '/data' && dataVolume) || owner.Name;
    if (!name) throw new Error(`the volume at ${owner.Destination} has no name`);
    return ['--mount', `type=volume,source=${name},target=${RECOVER_DIR},volume-subpath=${rel}`];
  }
  if (owner.Type === 'bind' && owner.Source) {
    return ['--mount', `type=bind,source=${posix.join(owner.Source, rel)},target=${RECOVER_DIR}`];
  }
  throw new Error(`${dir} is on a ${owner.Type} mount; only volume and bind mounts can be lent`);
}

/** The full argv (`docker run …`) of the recovery container. */
export function recoverRunArgs({ name, shell, mounts, quarantineDir, port, dataVolume = '' }) {
  return [
    'run', '-d', '--name', name,
    '--user', '0:0', '--entrypoint', 'redis-server',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    ...quarantineMount(mounts, quarantineDir, dataVolume),
    '--network', `container:${shell}`,
    RECOVER_IMAGE,
    '--bind', '127.0.0.1', '--port', String(port),
    '--dir', RECOVER_DIR, '--appendonly', 'yes',
  ];
}
