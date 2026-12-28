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
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync, chownSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';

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
 * As whom git runs for an author's tree. Since 5-main an author's app (user scope, `aura dev new`) belongs to the
 * author's uid, not root, and git refuses a repo another user owns ("dubious ownership"). Lifting that check as root
 * would let the tree's own `.git/config` run commands as root, so git runs as the tree's owner. No system or global
 * config (root's home is not theirs to read, and its settings are not the author's). A root-owned tree, or a shell not
 * running as root, keeps the caller's user. Always with a small environment (gitEnv), never the shell's own.
 *
 * The uid is no isolation: a program started here runs in the shell's container, with its mounts and network, which a
 * session of that user does not have. So this alone is not enough to read a tree: use withAuthorGit or withGitView,
 * where nothing the tree names is started.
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

/**
 * Whether the shell may read `file` as data: a regular file (a fifo would hang it), and in the repository of user
 * `uid` no link to a file that is not theirs, which the shell could read and they could not.
 */
function readable(file: string, uid?: number): boolean {
  try { const st = statSync(file); return st.isFile() && (uid === undefined || st.uid === uid || !lstatSync(file).isSymbolicLink()); } catch { return false; }
}

/** A small file read as data, untrimmed; '' when there is none. */
function dataFile(file: string, uid?: number): string {
  try { return readable(file, uid) && statSync(file).size < 64 * 1024 * 1024 ? readFileSync(file, 'utf-8') : ''; } catch { return ''; }
}

/** What a repository's HEAD names, read as data (no git process, no config): the ref, and its commit unless it has none yet. */
function headOf(gitDir: string, commonDir = gitDir, uid?: number): { ref: string | null; commit: string | null } {
  let at = dataFile(join(gitDir, 'HEAD'), uid).trim();
  let ref: string | null = null;
  // A ref may name another one; git stops at five as well.
  for (let i = 0; i < 5; i++) {
    const next = /^ref: (refs\/[^\s\\~^:?*[\x00-\x1f\x7f]+)$/.exec(at)?.[1];
    if (!next || next.includes('..')) break;
    ref = next;
    at = dataFile(join(commonDir, next), uid).trim()
      || (dataFile(join(commonDir, 'packed-refs'), uid).split('\n').find((l) => l.endsWith(` ${next}`))?.split(' ')[0] ?? '');
  }
  return { ref, commit: /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(at) ? at : null };
}

type GitUser = ReturnType<typeof authorGitOptions>;

/**
 * A throwaway git dir for `fn`: `head` as its HEAD, `config` lines, and the objects of `objects` as an alternate. It
 * stays the shell's: git, running as `as`, can read it, and write only what `fn` hands over.
 */
function withView<T>(as: GitUser, objects: string, head: string, sha256: boolean, config: string, fn: (view: string) => T): T {
  const view = mkdtempSync(join(tmpdir(), 'aura-gitview-'));
  try {
    mkdirSync(join(view, 'objects', 'info'), { recursive: true });
    mkdirSync(join(view, 'refs'));
    writeFileSync(join(view, 'HEAD'), `${head}\n`);
    writeFileSync(join(view, 'config'), `[core]\n\trepositoryformatversion = ${sha256 ? 1 : 0}\n${config}${sha256 ? '[extensions]\n\tobjectformat = sha256\n' : ''}`);
    writeFileSync(join(view, 'objects', 'info', 'alternates'), `${objects}\n`);
    if (as.gid !== undefined) { chownSync(view, -1, as.gid); chmodSync(view, 0o750); }
    return fn(view);
  } finally {
    rmSync(view, { recursive: true, force: true });
  }
}

/**
 * Whether git would wait for ever on a file of the repository: a fifo in an object store (`-L`: or a link to one; the
 * stores its alternates name as well), or as the attributes or ignore file of `dir` or of a directory above it in the
 * work tree `top`. Asked before git runs. One that is made later ends at the time limit of the git call.
 */
function wouldHang(as: GitUser, objects: string, top: string, dir: string): boolean {
  const fifo = (args: string[]): boolean => {
    const r = spawnSync('find', [...args, '-print', '-quit'], { ...as, cwd: '/', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20_000 });
    return r.signal !== null || (r.stdout?.length ?? 0) > 0;
  };
  const stores = [objects];
  for (let i = 0; i < stores.length; i++) {
    if (i > 8) return true;
    for (const l of dataFile(join(stores[i]!, 'info', 'alternates'), as.uid).split('\n')) {
      const store = resolve(stores[i]!, l);
      if (l && !l.startsWith('#') && !stores.includes(store)) stores.push(store);
    }
  }
  const names = ['.gitattributes', '.gitignore'];
  const above: string[] = [];
  for (let d = resolve(dir); d !== resolve(top) && !relative(resolve(top), d).startsWith('..');) above.push(d = dirname(d));
  const special = (file: string): boolean => { try { return lstatSync(file).isFIFO(); } catch { return false; } };
  return above.some((d) => names.some((n) => special(join(d, n))))
    || fifo(['-L', ...stores.filter((s) => existsSync(s)), '-maxdepth', '3', '-type', 'p'])
    || fifo([resolve(dir), '-type', 'p', '(', '-name', names[0]!, '-o', '-name', names[1]!, ')']);
}

/** Where a view of withGitView has its index, relative to it. */
export const VIEW_INDEX = 'work/index';

/**
 * Read a repository a Terminal can write (a patch workspace, a patch repo)
 * without its `.git/config`, which can start programs in most git commands,
 * `show` and `rev-parse` included (filters, fsmonitor, textconv, gpg.program,
 * a fetch of missing objects). `fn` gets a throwaway git dir that has only
 * the repository's objects (as an alternate) and its HEAD, detached: use it as
 * the repository, or as GIT_DIR with `dir` as the work tree. Git runs as `as`
 * (the owner of `dir`), who can write its objects and `VIEW_INDEX`, an index
 * that is empty at first (GIT_INDEX_FILE); all else in it stays the shell's.
 */
export function withGitView<T>(dir: string, fn: (gitDir: string) => T, as = authorGitOptions(dir)): T {
  const own = join(resolve(dir), '.git');
  // A `.git` file or link names a repository elsewhere.
  const head = existsSync(own) && lstatSync(own).isDirectory() ? headOf(own).commit : null;
  if (!head) throw new Error(`${dir} is not a git repository with a commit`);
  if (wouldHang(as, join(own, 'objects'), dir, dir)) throw new Error(`${dir} has a fifo where git reads a file`);
  return withView(as, join(own, 'objects'), head, head.length === 64, '', (view) => {
    mkdirSync(dirname(join(view, VIEW_INDEX)));
    if (as.uid !== undefined) for (const p of ['objects', dirname(VIEW_INDEX)]) chownSync(join(view, p), as.uid, as.gid!);
    return fn(view);
  });
}

/** The repository `dir` is in, found as git finds it: its top, its git dir, and the one its worktrees share. `uid`: only that user's, as git has it. */
function findRepo(dir: string, uid?: number): { top: string; gitDir: string; commonDir: string } | null {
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
    if (dataFile(join(gitDir, 'HEAD')) && existsSync(join(commonDir, 'objects')) && existsSync(join(commonDir, 'refs'))) {
      return uid === undefined || [top, gitDir, commonDir].every((d) => statSync(d).uid === uid) ? { top, gitDir, commonDir } : null;
    }
    const up = dirname(top);
    // Git does not look past a broken `.git` file or a mount point either.
    try { if (link || up === top || statSync(up).dev !== dev) return null; } catch { return null; }
    top = up;
  }
}

/** Settings of a repository that are values, no programs: they decide which files count as ignored or changed. */
const VALUES = ['filemode', 'symlinks', 'ignorecase', 'autocrlf', 'eol', 'excludesfile'];

/** What withAuthorGit read of a tree's repository. `top`: null when the tree is in none. */
export interface AuthorRepo {
  top: string | null; origin: string | null; branch: string | null; commit: string | null;
  /** Every ref and its object; null when one of them is no ref. */
  refs: () => Map<string, string> | null;
  /** Entries of the stash. */
  stashes: () => number;
}

/** Every ref of a repository, read as data. Symbolic ones are left out: they name another. */
function refsOf(commonDir: string, uid?: number): Map<string, string> | null {
  const out = new Map<string, string>();
  for (const l of dataFile(join(commonDir, 'packed-refs'), uid).split('\n')) {
    const m = /^([0-9a-f]{40}|[0-9a-f]{64}) (refs\/.+)$/.exec(l);
    if (m) out.set(m[2]!, m[1]!);
  }
  const walk = (rel: string): boolean => readdirSync(join(commonDir, rel), { withFileTypes: true }).every((e) => {
    const name = `${rel}/${e.name}`;
    if (e.isDirectory()) return walk(name);
    if (e.name.endsWith('.lock')) return true;
    const at = dataFile(join(commonDir, name), uid).trim();
    if (at.startsWith('ref: ')) return true;
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(at) || /\s/.test(name)) return false;
    out.set(name, at);
    return true;
  });
  try { return walk('refs') ? out : null; } catch { return null; }
}

/**
 * Run read-only git in an author's or an app's tree: `fn` gets the options of
 * a git call in `dir`. Whoever owns the tree, nothing it names may start here
 * (authorGitOptions says why), so git reads a view: the repository's objects,
 * its HEAD, copies of its index and `info/exclude`, and the VALUES of its
 * config; `repo` has the origin, branch, commit and refs, read as data.
 * Without a repository (or with one of another user, as in git) every git
 * call fails. Submodules have configs of their own, so a `status` there needs
 * `--ignore-submodules=dirty`. A file a clean filter changes (Git LFS)
 * compares as its raw content.
 */
export function withAuthorGit<T>(dir: string, fn: (as: GitUser, repo: AuthorRepo) => T): T {
  const as = authorGitOptions(dir);
  const found = findRepo(dir, as.uid);
  if (!found) {
    return fn({ ...as, env: { ...as.env, GIT_DIR: '/nonexistent' } }, { top: null, origin: null, branch: null, commit: null, refs: () => null, stashes: () => 0 });
  }
  const { top, gitDir, commonDir } = found;
  const config = new Map<string, string>();
  try {
    // Read as text on stdin, without its includes: git runs nothing for it.
    const out = execFileSync('git', ['config', '--no-includes', '--file', '-', '-z', '--get-regexp', `^(remote\\.origin\\.url|extensions\\.objectformat|core\\.(${VALUES.join('|')}))$`],
      { ...as, cwd: '/', input: dataFile(join(commonDir, 'config'), as.uid), stdio: ['pipe', 'pipe', 'ignore'], timeout: 10_000 }).toString();
    for (const e of out.split('\0').filter(Boolean)) {
      const [key = '', ...value] = e.split('\n');
      // The last value counts, but the first of several URLs is the one git fetches from.
      if (key !== 'remote.origin.url' || !config.has(key)) config.set(key, value.length ? value.join('\n') : 'true');
    }
  } catch { /* none of them set, or no readable config */ }
  const { ref, commit } = headOf(gitDir, commonDir, as.uid);
  const special = (file: string): boolean => { try { return !statSync(resolve(top, file)).isFile(); } catch { return false; } };
  const values = VALUES.map((k) => [k, config.get(`core.${k}`)] as const)
    .filter(([k, v]) => v !== undefined && !(k === 'excludesfile' && special(v)) && !/[\x00-\x1f]/.test(v)).map(([k, v]) => `\t${k} = "${v!.replace(/["\\]/g, '\\$&')}"\n`).join('');
  return withView(as, join(commonDir, 'objects'), commit ?? `ref: ${ref ?? 'refs/heads/none'}`, config.get('extensions.objectformat') === 'sha256', values, (view) => {
    const copy = (from: string, to: string): void => {
      if (!readable(from, as.uid)) return;
      copyFileSync(from, join(view, to));
      // Git compares the content of a file that is not older than the index: never let the copy look newer.
      const s = Math.floor(statSync(from).mtimeMs / 1000);
      utimesSync(join(view, to), s, s);
    };
    mkdirSync(join(view, 'info'));
    copy(join(commonDir, 'info', 'exclude'), 'info/exclude');
    copy(join(gitDir, 'index'), 'index');
    // A split index keeps most of its entries in a second file.
    for (const f of readdirSync(gitDir)) if (/^sharedindex\.[0-9a-f]+$/.test(f)) copy(join(gitDir, f), f);
    // Unreadable then, not absent: every git call fails, and what is known of the repository stays.
    const hangs = wouldHang(as, join(commonDir, 'objects'), top, realpathSync(dir));
    return fn({ ...as, env: { ...as.env, GIT_DIR: hangs ? '/nonexistent' : view, GIT_WORK_TREE: top } },
      {
        top, origin: config.get('remote.origin.url') || null, commit, refs: () => refsOf(commonDir, as.uid),
        stashes: () => dataFile(join(commonDir, 'logs', 'refs', 'stash'), as.uid).split('\n').filter(Boolean).length,
        branch: ref?.startsWith('refs/heads/') ? ref.slice(11) : null,
      });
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

/** A git remote URL without any user or password in it (safe to show): everything up to the last `@` before the path. */
export function withoutCredentials(url: string): string {
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, '$1');
}
