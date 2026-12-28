/**
 * The environment of a git call in a tree an app or its author can write.
 *
 * Such a tree's `.git/config` can name commands (clean filters, textconv,
 * fsmonitor, hooks) that git runs with git's own environment, and the shell's
 * holds secrets (`AURA_CONTEXT_KEY`, tokens). So git gets these names and
 * nothing else: what it needs to run, and the proxy, CA and mirror settings
 * of the infrastructure configuration (os/infra/adapters), so a fetch still
 * works in a restricted network. A leaf: node builtins only.
 */
import { chownSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const KEPT = [
  'PATH', 'HOME', 'XDG_CONFIG_HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'CURL_CA_BUNDLE', 'GIT_SSL_CAINFO', 'GIT_SSL_CAPATH', 'GIT_CONFIG_SYSTEM',
] as const;

/** Read at each call: the kernel follows a changed infrastructure config in `process.env`. `also`: further names to keep. */
export function gitEnv(also: readonly string[] = []): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const k of [...KEPT, ...also]) if (process.env[k] !== undefined) out[k] = process.env[k];
  // Nobody can answer a credential prompt.
  return { ...out, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
}

/**
 * How the shell runs read-only git in an author's tree. Since 5-main an author's app (user scope, `aura dev new`)
 * belongs to the author's uid, not root, and git refuses a repo another user owns ("dubious ownership"). Lifting
 * that check as root would let the tree's own `.git/config` (core.fsmonitor, filter drivers, ...) run commands as
 * root. So git runs as the tree's owner: it can only do what that user could do anyway. No system or global config
 * (root's home is not theirs to read, and its settings are not the author's). A root-owned tree, or a shell not
 * running as root, keeps plain git. Always with a small environment (gitEnv), never the shell's own.
 */
export function authorGitOptions(dir: string): { cwd: string; uid?: number; gid?: number; env: NodeJS.ProcessEnv } {
  const env = gitEnv();
  let owner: { uid: number; gid: number };
  try { owner = statSync(dir); } catch { return { cwd: dir, env }; }
  if (process.getuid?.() !== 0 || owner.uid === 0) return { cwd: dir, env };
  delete env['XDG_CONFIG_HOME'];
  return {
    cwd: dir, uid: owner.uid, gid: owner.gid,
    env: { ...env, HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  };
}

/** The commit a repository's HEAD names, read as data (no git process, no config). */
function headOf(gitDir: string): string | null {
  const read = (rel: string): string => {
    const file = join(gitDir, rel);
    // A fifo would hang the shell.
    try { const st = statSync(file); return st.isFile() && st.size < 64 * 1024 * 1024 ? readFileSync(file, 'utf-8').trim() : ''; } catch { return ''; }
  };
  let head = read('HEAD');
  const ref = /^ref: (refs\/[\w./+@-]+)$/.exec(head)?.[1];
  if (ref && !ref.includes('..')) head = read(ref) || (read('packed-refs').split('\n').find((l) => l.endsWith(` ${ref}`))?.split(' ')[0] ?? '');
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head) ? head : null;
}

/**
 * Read a repository a Terminal can write (a patch workspace, a patch repo)
 * without its `.git/config`, which can start programs in most git commands,
 * `show` and `rev-parse` included (filters, fsmonitor, textconv, gpg.program,
 * a fetch of missing objects). `fn` gets a throwaway git dir that has only
 * the repository's objects (as an alternate) and its HEAD, detached: use it as
 * the repository, or as GIT_DIR with `dir` as the work tree. Its index is
 * empty. It belongs to the owner of `dir`, so git runs as that user
 * (authorGitOptions); where that is root, nothing in it is the author's.
 */
export function withGitView<T>(dir: string, fn: (gitDir: string) => T): T {
  const own = join(resolve(dir), '.git');
  // A `.git` file or link names a repository elsewhere.
  const head = existsSync(own) && lstatSync(own).isDirectory() ? headOf(own) : null;
  if (!head) throw new Error(`${dir} is not a git repository with a commit`);
  const view = mkdtempSync(join(tmpdir(), 'aura-gitview-'));
  try {
    mkdirSync(join(view, 'objects', 'info'), { recursive: true });
    mkdirSync(join(view, 'refs'));
    writeFileSync(join(view, 'HEAD'), `${head}\n`);
    writeFileSync(join(view, 'config'), head.length === 64
      ? '[core]\n\trepositoryformatversion = 1\n[extensions]\n\tobjectformat = sha256\n' : '[core]\n\trepositoryformatversion = 0\n');
    writeFileSync(join(view, 'objects', 'info', 'alternates'), `${join(own, 'objects')}\n`);
    const { uid, gid } = authorGitOptions(dir);
    if (uid !== undefined) for (const p of ['objects/info/alternates', 'objects/info', 'objects', 'refs', 'HEAD', 'config', '.']) chownSync(join(view, p), uid, gid!);
    return fn(view);
  } finally {
    rmSync(view, { recursive: true, force: true });
  }
}
