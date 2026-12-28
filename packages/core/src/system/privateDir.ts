import { execFileSync } from 'node:child_process';
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/**
 * A directory only its owner (the shell, root) may enter, such as
 * `<data>/aura/secrets`: created 0700, and repaired to 0700 when it exists
 * with group or other bits (an install whose first writer created it with the
 * default mode). Its parents keep the default mode: a recursive mkdir with
 * `mode` would make every directory it creates, `/data/aura` included, 0700.
 * A leaf: Node built-ins only.
 */
// @security-control inv.shell-private-state (the secrets dir 0700)
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dirname(dir), { recursive: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    if ((statSync(dir).mode & 0o077) !== 0) chmodSync(dir, 0o700);
  } catch { /* the write that follows reports a real problem */ }
}

/**
 * Boot repair of the state dir `<data>/aura` for installs made before the installer created it 0755 (C13 P5,
 * fix/c13-data-aura-mode): install.sh's write-data made its first child (secrets/, infra/import) with a recursive
 * 0700 mkdir, which created `<data>/aura` itself 0700 on a fresh data volume (Normal layout). The owner's home
 * seed runs as the owner's uid (sessions/homeSeed.ts seedHomeAs) and cannot traverse it: "could not seed
 * AGENTS.md into /data/aura/home/<id>: EACCES". The homes root's parents are meant to be traversable (HomeResolver:
 * root-owned 0711 parents); the Developer layout's state dir is 0755 (os/boot.sh creates it first).
 *
 * Narrow on purpose: only the exact pre-fix shapes change, a real directory (no link) owned by `ownerUid`
 * (root) with mode exactly 0700 (secrets/ first, D121 installs) or 0750 (the infra seed store first, os/infra/store.mjs,
 * installs between the D94 seed and D121), which becomes 0755 through its own descriptor. Unlike ensurePrivateDir
 * above, this widens a directory, and only that one. Any other mode or owner, a link
 * or a missing dir is left as it is. Never throws; returns what it did (`repaired` is logged by the caller).
 */
export function repairStateDirMode(dataDir: string, ownerUid = 0): 'repaired' | 'unchanged' | 'failed' {
  const dir = join(dataDir, 'aura');
  let fd: number;
  try { fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); } catch { return 'unchanged'; }
  try {
    const st = fstatSync(fd);
    const m = st.mode & 0o7777;
    if (!st.isDirectory() || st.uid !== ownerUid || (m !== 0o700 && m !== 0o750)) return 'unchanged';
    fchmodSync(fd, 0o755);
    return 'repaired';
  } catch {
    return 'failed';
  } finally { try { closeSync(fd); } catch { /* never throws */ } }
}

/**
 * Remove `dir`, in a directory an app or a user can write. `rmSync` walks by path: a directory exchanged for a link
 * on the way makes a root shell delete elsewhere. `rm` walks by directory handles, and runs as the owner of the
 * directory `dir` is in; only what that user could not remove (files of another user) is then removed as the caller.
 */
export function removeTree(dir: string): void {
  const gone = (): boolean => { try { lstatSync(dir); return false; } catch { return true; } };
  if (gone()) return;
  const rm = (as: { uid?: number; gid?: number }): void => { execFileSync('/bin/rm', ['-rf', '--', resolve(dir)], { ...as, env: { PATH: '/usr/bin:/bin' }, cwd: '/', stdio: ['ignore', 'ignore', 'pipe'] }); };
  const { uid, gid } = statSync(dirname(resolve(dir)));
  if (process.getuid?.() === 0 && uid !== 0) try { rm({ uid, gid }); } catch { /* the rest below */ }
  if (!gone()) rm({});
}
