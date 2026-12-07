// Is this module the script node was started with? The one main-module check
// for the os/ and tools/ entry scripts. Dependency-free (node built-ins only):
// the release image copies it next to activate.mjs and release-verify.mjs.
//
// Node resolves the main module to its real path (import.meta.url), while
// process.argv[1] keeps the path it was given. In the Normal layout /workspace
// is a symlink to the release (os/release-entry.sh), so a plain
// `fileURLToPath(import.meta.url) === process.argv[1]` is false there and the
// script exits 0 having done nothing (D94 IC-5: the infra config was never
// rendered). Both sides are compared as real paths.
//
//   if (isMainModule(import.meta.url)) process.exitCode = main();
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const real = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };

/** True when `metaUrl` (the caller's import.meta.url) is the main script; false when imported, or under `node -e` / stdin (no argv[1]). */
export function isMainModule(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  return real(fileURLToPath(metaUrl)) === real(argv1);
}
