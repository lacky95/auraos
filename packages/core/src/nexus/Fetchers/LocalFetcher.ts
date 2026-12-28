/**
 * Local fetcher — handles `aura nexus install <path>` for filesystem paths.
 * Just an `rsync -a` into the staging dir; no network. The shell image has no
 * rsync, so node's copy is what runs there: a file keeps its owner,
 * a directory is the shell's, and a fifo or device ends the install (rsync
 * keeps the owner of both and copies the fifo).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, existsSync, cpSync, lstatSync } from 'node:fs';
import { relative, resolve } from 'node:path';

export async function fetchLocal(sourcePath: string, stagingDir: string): Promise<void> {
  const abs = resolve(sourcePath);
  if (!existsSync(abs)) {
    throw new Error(`[NexusLocalFetcher] source does not exist: ${abs}`);
  }
  mkdirSync(stagingDir, { recursive: true });
  // Prefer rsync (handles symlinks + sparse files + huge trees more
  // gracefully than node's cpSync) but fall back if not present.
  try {
    execFileSync(
      'rsync',
      ['-a', '--exclude=node_modules', '--exclude=.next',
       '--exclude=dist', '--exclude=.astro', '--exclude=.turbo',
       '--exclude=.cache',
       `${abs}/`, `${stagingDir}/`],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
  } catch {
    cpSync(abs, stagingDir, {
      recursive: true,
      // As rsync does: else a link comes out absolute, into the source.
      verbatimSymlinks: true,
      // Whole path segments only: `\.astro$` alone also dropped every
      // `*.astro` source file when rsync is missing.
      filter: (src) => {
        if (/(^|\/)(node_modules|\.next|dist|\.astro|\.turbo|\.cache)$/.test(src)) return false;
        const st = lstatSync(src);
        // A socket is no content (git's fsmonitor has one); a fifo or device cannot be copied.
        if (st.isSocket()) return false;
        if (!st.isFile() && !st.isDirectory() && !st.isSymbolicLink()) throw new Error(`[NexusLocalFetcher] ${relative(abs, src)} is a fifo or a device: an app has only files, directories and links`);
        return true;
      },
    });
  }
}
