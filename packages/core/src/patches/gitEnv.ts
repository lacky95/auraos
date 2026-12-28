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
import { execFileSync } from 'node:child_process';
import {
  chownSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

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

/** A small regular file read as data, untrimmed; '' when there is none (a fifo would hang the shell). */
function dataFile(file: string): string {
  try { const st = statSync(file); return st.isFile() && st.size < 64 * 1024 * 1024 ? readFileSync(file, 'utf-8') : ''; } catch { return ''; }
}

/** What a repository's HEAD names, read as data (no git process, no config): the ref, and its commit unless it has none yet. */
function headOf(gitDir: string, commonDir = gitDir): { ref: string | null; commit: string | null } {
  let at = dataFile(join(gitDir, 'HEAD')).trim();
  let ref: string | null = null;
  // A ref may name another one; git stops at five as well.
  for (let i = 0; i < 5; i++) {
    const next = /^ref: (refs\/[^\s\\~^:?*[\x00-\x1f\x7f]+)$/.exec(at)?.[1];
    if (!next || next.includes('..')) break;
    ref = next;
    at = dataFile(join(commonDir, next)).trim()
      || (dataFile(join(commonDir, 'packed-refs')).split('\n').find((l) => l.endsWith(` ${next}`))?.split(' ')[0] ?? '');
  }
  return { ref, commit: /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(at) ? at : null };
}

/** A throwaway git dir for `fn`: `head` as its HEAD, `config` lines, and the objects of `objects` as an alternate. */
function withView<T>(objects: string, head: string, sha256: boolean, config: string, fn: (view: string) => T): T {
  const view = mkdtempSync(join(tmpdir(), 'aura-gitview-'));
  try {
    mkdirSync(join(view, 'objects', 'info'), { recursive: true });
    mkdirSync(join(view, 'refs'));
    writeFileSync(join(view, 'HEAD'), `${head}\n`);
    writeFileSync(join(view, 'config'), `[core]\n\trepositoryformatversion = ${sha256 ? 1 : 0}\n${config}${sha256 ? '[extensions]\n\tobjectformat = sha256\n' : ''}`);
    writeFileSync(join(view, 'objects', 'info', 'alternates'), `${objects}\n`);
    return fn(view);
  } finally {
    rmSync(view, { recursive: true, force: true });
  }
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
  const head = existsSync(own) && lstatSync(own).isDirectory() ? headOf(own).commit : null;
  if (!head) throw new Error(`${dir} is not a git repository with a commit`);
  return withView(join(own, 'objects'), head, head.length === 64, '', (view) => {
    const { uid, gid } = authorGitOptions(dir);
    if (uid !== undefined) for (const p of ['objects/info/alternates', 'objects/info', 'objects', 'refs', 'HEAD', 'config', '.']) chownSync(join(view, p), uid, gid!);
    return fn(view);
  });
}

/** The repository `dir` is in, found as git finds it: its top, its git dir, and the one its worktrees share. */
function findRepo(dir: string): { top: string; gitDir: string; commonDir: string } | null {
  let top: string;
  let dev: number;
  try { top = realpathSync(dir); dev = statSync(top).dev; } catch { return null; }
  for (;;) {
    const own = join(top, '.git');
    let gitDir = own;
    // A worktree and a submodule have a file there that names their git dir.
    const link = /^gitdir: (.+?)[\r\n]*$/.exec(dataFile(own))?.[1];
    if (link) gitDir = resolve(top, link);
    const common = dataFile(join(gitDir, 'commondir')).trim();
    const commonDir = common ? resolve(gitDir, common) : gitDir;
    if (dataFile(join(gitDir, 'HEAD')) && existsSync(join(commonDir, 'objects')) && existsSync(join(commonDir, 'refs'))) return { top, gitDir, commonDir };
    const up = dirname(top);
    // Git does not look past a broken `.git` file or a mount point either.
    try { if (link || up === top || statSync(up).dev !== dev) return null; } catch { return null; }
    top = up;
  }
}

/** Settings of a repository that are values, no programs: they decide which files count as ignored or changed. */
const VALUES = ['filemode', 'symlinks', 'ignorecase', 'autocrlf', 'eol', 'excludesfile'];

/** What withAuthorGit read of a root-owned tree's repository. */
export interface AuthorRepo { origin: string | null; branch: string | null; commit: string | null }

/**
 * Run read-only git in an author's or an app's tree, which may be root's: `fn`
 * gets the options of a git call in `dir`. Where there is another user to run
 * it as (authorGitOptions) that is plain git. As root in a root-owned tree
 * nothing of the repository may start a program, so there git reads a view:
 * the repository's objects, its HEAD, copies of its index and `info/exclude`,
 * and the VALUES of its config; `repo` has the origin, branch and commit, read
 * as data. Without a repository every git call fails, as it does anywhere.
 * Submodules have configs of their own, so a `status` there needs
 * `--ignore-submodules=dirty`.
 */
export function withAuthorGit<T>(dir: string, fn: (as: ReturnType<typeof authorGitOptions>, repo: AuthorRepo | null) => T): T {
  const as = authorGitOptions(dir);
  if (process.getuid?.() !== 0 || as.uid !== undefined) return fn(as, null);
  const found = findRepo(dir);
  if (!found) return fn({ ...as, env: { ...as.env, GIT_DIR: '/nonexistent' } }, { origin: null, branch: null, commit: null });
  const { top, gitDir, commonDir } = found;
  const config = new Map<string, string>();
  try {
    // Read as text on stdin: git runs nothing for it, and follows no include.
    const out = execFileSync('git', ['config', '--file', '-', '-z', '--get-regexp', `^(remote\\.origin\\.url|extensions\\.objectformat|core\\.(${VALUES.join('|')}))$`],
      { ...as, cwd: '/', input: dataFile(join(commonDir, 'config')), stdio: ['pipe', 'pipe', 'ignore'], timeout: 10_000 }).toString();
    for (const e of out.split('\0').filter(Boolean)) {
      const [key = '', ...value] = e.split('\n');
      // The last value counts, but the first of several URLs is the one git fetches from.
      if (key !== 'remote.origin.url' || !config.has(key)) config.set(key, value.length ? value.join('\n') : 'true');
    }
  } catch { /* none of them set, or no readable config */ }
  const { ref, commit } = headOf(gitDir, commonDir);
  const values = VALUES.map((k) => [k, config.get(`core.${k}`)] as const)
    .filter(([, v]) => v !== undefined && !/[\x00-\x1f]/.test(v)).map(([k, v]) => `\t${k} = "${v!.replace(/["\\]/g, '\\$&')}"\n`).join('');
  return withView(join(commonDir, 'objects'), commit ?? `ref: ${ref ?? 'refs/heads/none'}`, config.get('extensions.objectformat') === 'sha256', values, (view) => {
    const copy = (from: string, to: string): void => {
      let st;
      try { st = statSync(from); } catch { return; }
      if (!st.isFile()) return;
      copyFileSync(from, join(view, to));
      // Git compares the content of a file that is not older than the index: never let the copy look newer.
      const s = Math.floor(st.mtimeMs / 1000);
      utimesSync(join(view, to), s, s);
    };
    mkdirSync(join(view, 'info'));
    copy(join(commonDir, 'info', 'exclude'), 'info/exclude');
    copy(join(gitDir, 'index'), 'index');
    // A split index keeps most of its entries in a second file.
    for (const f of readdirSync(gitDir)) if (/^sharedindex\.[0-9a-f]+$/.test(f)) copy(join(gitDir, f), f);
    return fn({ ...as, env: { ...as.env, GIT_DIR: view, GIT_WORK_TREE: top } },
      { origin: config.get('remote.origin.url') || null, branch: ref?.startsWith('refs/heads/') ? ref.slice(11) : null, commit });
  });
}

/** The transports a git call of the shell may use: `ext::` and other helpers run a command the URL names. */
export const GIT_PROTOCOLS = { GIT_ALLOW_PROTOCOL: 'http:https:ssh:git:file' };

/**
 * Refuse a repository address that is not one: an option, or a remote helper (`ext::<command>`, `foo://`). An
 * address comes from an app's manifest, its release or a repository's config, so it is input.
 */
export function assertGitUrl(url: string): string {
  const ok = !/[\x00-\x20\x7f]/.test(url)
    && (/^(?:https?|ssh|git|file):\/\/(?!-)/i.test(url) || /^[^-@:/][^@:/]*@[^-:/][^:/]*:(?!:)/.test(url) || url.startsWith('/'));
  if (!ok) throw new Error(`${JSON.stringify(url)} is not a repository address AuraOS uses: give an http(s), ssh, git or file URL, or user@host:path`);
  return url;
}
