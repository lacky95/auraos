/**
 * Where an app's source lives, and turning an installed app back into a git
 * checkout of it.
 *
 * Published bundles never carry `.git` (PublishFiles' deny list, and the git
 * fetcher strips it on install): history, remotes and anything ever committed
 * would ship to every installer. Instead a release says where it came from:
 *
 *   • `manifest.repository` — the author's declaration (opt-in): the repo the
 *     app is developed in. Publish stamps the branch and commit it was built
 *     from into the RELEASED manifest (`stampManifest`), so an installed app
 *     says exactly where it came from.
 *   • `.nexus-published.json` — written into every published bundle (git and
 *     OCI). Its `source` block records the repo and the exact commit the
 *     release was built from, and whether the tree had uncommitted changes.
 *   • OCI annotations `org.opencontainers.image.source` / `.revision` — the
 *     same pair, readable from the registry without pulling the bundle.
 *
 * `checkoutApp` uses that to make an installed app ready for development:
 * init `.git` in place, fetch the repo, and point HEAD at the release commit
 * without touching the app's files (only publish's stamp in app.manifest.json
 * is undone). An app with a `.git` is a dev checkout: Nexus replaces it only
 * when `checkoutSafety` finds no work outside a release, else only when
 * forced (NexusManager).
 */
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import {
  appendFileSync, closeSync, constants, createReadStream, createWriteStream, existsSync, fstatSync, ftruncateSync, mkdtempSync, openSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmSync, writeSync,
} from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { basename, dirname, join } from 'node:path';
import type { AppManifest } from '../types/manifest.js';
import { authorGitOptions, DEFAULT_PUBLISH_IGNORE, isRuntimeDataEntry } from './PublishFiles.js';
import { NEXUS_APP_ID, SETTINGS_APP_ID, TERMINAL_APP_ID } from '../system/systemApps.js';
import { isDevCheckout } from '../app-manager/contracts.js';
import { assertGitUrl, GIT_PROTOCOLS, gitEnv, withAuthorGit, type AuthorRepo } from '../patches/index.js';

/** Marker written into every published bundle (git work tree and OCI tarball). */
export const PUBLISH_MARKER = '.nexus-published.json';

/** The `source` block of the publish marker. */
export interface AppSourceInfo {
  /** Clone URL of the repo the release was built from. */
  repository?: string;
  /** Branch the author develops on (manifest.repository.branch, or the checked-out branch). */
  branch?:     string;
  /** Commit the release was built from. */
  commit?:     string;
  /** The tree had uncommitted changes, so `commit` is only the closest match. */
  dirty?:      boolean;
}

export interface PublishMarker {
  publishedBy:      'aura-nexus';
  publishedAt:      string;
  publishedVersion: string;
  source?:          AppSourceInfo;
}

const execFileAsync = promisify(execFile);

type GitOptions = ReturnType<typeof authorGitOptions>;

/** Untrimmed output. */
function gitRaw(as: GitOptions, args: string[], timeout = 15_000): string {
  return execFileSync('git', args, { ...as, stdio: ['ignore', 'pipe', 'pipe'], timeout }).toString();
}

function tryGit(as: GitOptions, args: string[]): string | null {
  try { return gitRaw(as, args).trim() || null; } catch { return null; }
}

/**
 * Turn what an author writes (`gitlab.com/owner/repo`, an https URL, or
 * `git@host:owner/repo`) into something `git clone` takes. SSH stays SSH.
 */
export function cloneUrl(s: string): string {
  const t = s.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t) || /^[^@:/\s]+@[^:/\s]+:/.test(t) || t.startsWith('/')) return t;
  return `https://${t.replace(/\/+$/, '')}${t.endsWith('.git') ? '' : '.git'}`;
}

/**
 * What a publish of `appPath` should record about its source. The repo is the
 * manifest's `repository.url`, else the local checkout's `origin`. Commit and
 * dirty only exist when `appPath` is inside a git work tree. Never throws.
 */
export function readAppSource(appPath: string, manifest: AppManifest): AppSourceInfo {
  const out: AppSourceInfo = {};
  const declared = manifest.repository?.url;
  withAuthorGit(appPath, (as, repo) => {
    const url = declared ?? repo.origin;
    if (url) out.repository = cloneUrl(url);
    // The branch actually published from; the declared one when detached.
    const branch = repo.branch ?? manifest.repository?.branch;
    if (branch) out.branch = branch;
    if (repo.commit) {
      out.commit = repo.commit;
      // Only this app's part of the tree counts (monorepo apps). Of a submodule, which no release carries, only its commit.
      const status = tryGit(as, ['status', '--porcelain', '--ignore-submodules=dirty', '--', '.']);
      if (status) out.dirty = true;
    }
  });
  return out;
}

export function buildPublishMarker(manifest: AppManifest, source: AppSourceInfo, now = new Date()): PublishMarker {
  return {
    publishedBy:      'aura-nexus',
    publishedAt:      now.toISOString(),
    publishedVersion: manifest.version,
    ...(Object.keys(source).length ? { source } : {}),
  };
}

/**
 * The released `app.manifest.json`: when the app declares `repository` and the
 * publish knows its commit, `repository.branch` + `.commit` are set to it.
 * Edits the file's own JSON, not the parsed manifest, so no schema defaults
 * are written and key order and indentation are kept. null when there is
 * nothing to stamp.
 */
export function stampManifest(rawManifest: string, source: AppSourceInfo): string | null {
  if (!source.commit) return null;
  let doc: Record<string, unknown>;
  try { doc = JSON.parse(rawManifest) as Record<string, unknown>; } catch { return null; }
  const repo = doc['repository'];
  if (!repo || typeof repo !== 'object' || Array.isArray(repo)) return null;
  const r = repo as Record<string, unknown>;
  if (source.branch) r['branch'] = source.branch;
  r['commit'] = source.commit;
  const indent = /^([ \t]+)"/m.exec(rawManifest)?.[1] ?? '  ';
  return JSON.stringify(doc, null, indent) + (rawManifest.endsWith('\n') ? '\n' : '');
}

/** The publish marker of an installed (or staged) app, or null. */
export function readPublishMarker(appDir: string): PublishMarker | null {
  try {
    const m = JSON.parse(readFileSync(join(appDir, PUBLISH_MARKER), 'utf-8')) as PublishMarker;
    return m && typeof m === 'object' ? m : null;
  } catch {
    return null;
  }
}

/**
 * What replacing a dev checkout would lose: files that differ from HEAD (also
 * ignored ones and those git was told not to look at), commits no
 * remote-tracking ref has, stashes, anything in a submodule. `clean` only when
 * all of it is known to be empty; a git that fails (no work tree, no commit
 * yet) is never clean. Asked before the owner approves the replacement, so
 * nothing the tree names is started (withAuthorGit): a file a clean filter
 * changes (Git LFS) can count as changed. Remote-tracking refs are not fetched first: a stale one
 * can only over-report unpushed commits, never hide them.
 */
export interface CheckoutSafety {
  clean:    boolean;
  /**
   * `git status --porcelain` lines (untracked and ignored files included, not what `isReplaceable` names), then
   * `h  <file>` / `S  <file>` for tracked files marked assume-unchanged / skip-worktree and `m  <dir>` for submodules
   * (whose own commits and stashes are not looked at); capped; null when unreadable.
   */
  changes:  string[] | null;
  /** Commits HEAD or any local ref (branch, note; not the stash, tags below) has and no remote-tracking ref does; null when unknown. */
  unpushed: number | null;
  /** `git stash list` entries; null when unknown. */
  stashes:  number | null;
  /** Tags on commits no branch has, local or remote: whether the remote has them is not known here. Only when there are some. */
  tags?:    string[];
}

/** Ignored names a build or a package install makes again. */
const REBUILT = new Set([...DEFAULT_PUBLISH_IGNORE, '.pnpm-store']);

/**
 * An IGNORED path a replace does not lose: node_modules, build output, the
 * release's own marker, and the app's runtime data, which the install moves
 * into the new copy (Installer `carryOverRuntimeData`).
 */
function isReplaceable(path: string, appId: string): boolean {
  const parts = path.replace(/^"|"$/g, '').split('/').filter(Boolean);
  return parts.some((p) => REBUILT.has(p)) || path === PUBLISH_MARKER || isRuntimeDataEntry(parts[0] ?? '', appId);
}

export function checkoutSafety(appDir: string): CheckoutSafety {
  const unknown: CheckoutSafety = { clean: false, changes: null, unpushed: null, stashes: null };
  let root: string;
  try { root = realpathSync(appDir); } catch { return unknown; }
  // The answers must be about this tree: from a broken .git the search goes on above it.
  return withAuthorGit(root, (as, repo) => (repo.top === root ? safetyOf(root, as, repo) : unknown));
}

function safetyOf(root: string, as: GitOptions, repo: AuthorRepo): CheckoutSafety {
  const lines = (args: string[], input?: string): string[] | null => {
    const r = spawnSync('git', args, { ...as, input, encoding: 'utf-8', timeout: 60_000, maxBuffer: 256 * 1024 * 1024, env: { ...as.env, LC_ALL: 'C' } });
    // Git only warns about a directory it cannot read, and leaves it out.
    if (r.status !== 0 || /could not open directory/.test(r.stderr)) return null;
    return r.stdout.split('\n').filter(Boolean);
  };
  // Every option is given, so the tree's own config cannot hide files.
  const status = lines(['status', '--porcelain', '--untracked-files=normal', '--ignored=matching', '--ignore-submodules=dirty']);
  // `<tag> <mode> <object> <stage>\t<file>`: lower case = assume-unchanged, S = skip-worktree, mode 160000 = a submodule.
  const index = lines(['ls-files', '-v', '-s']);
  let changes: string[] | null = null;
  if (status && index) {
    const appId = basename(root);
    changes = status.filter((l) => !(l.startsWith('!! ') && isReplaceable(l.slice(3), appId)));
    for (const l of index) {
      const tag = l.slice(2).startsWith('160000 ') ? 'm' : /^[a-zS]/.test(l) ? l[0] : null;
      const file = l.slice(l.indexOf('\t') + 1);
      if (tag && !status.some((c) => c.slice(3) === file)) changes.push(`${tag}  ${file}`);
    }
    // A submodule of another branch, or one taken out again, keeps its commits here.
    if (existsSync(join(root, '.git', 'modules')) && !index.some((l) => l.slice(2).startsWith('160000 '))) changes.push('m  .git/modules');
  }
  // The view has no refs: git gets the objects they name.
  const read = repo.refs();
  const known = read !== null;
  const refs = [...(read ?? [])];
  const ids = (not: '' | '^', ...prefixes: string[]) => refs.filter(([n]) => prefixes.some((p) => n.startsWith(p))).map(([, id]) => `${not}${id}\n`).join('');
  const remotes = ids('^', 'refs/remotes/');
  const local = refs.filter(([n]) => n !== 'refs/stash' && !/^refs\/(?:tags|remotes)\//.test(n)).map(([, id]) => `${id}\n`).join('');
  const count = lines(['rev-list', '--count', 'HEAD', '--stdin'], local + remotes);
  // Tags on none of those commits. The remote may have them (a fetch brings every tag), but only asking it would tell.
  const branches = `^HEAD\n${ids('^', 'refs/heads/')}${remotes}`;
  const off = lines(['rev-list', '--stdin'], ids('', 'refs/tags/') + branches);
  // One by one only when there are some. `<id>^{}`: what the tag names in the end, a tag of a tag too.
  const tags = !off?.length ? [] : refs.filter(([n, id]) => n.startsWith('refs/tags/') && lines(['rev-list', '-n1', '--stdin'], `${id}^{}\n${branches}`)?.length !== 0)
    .map(([n]) => n.slice('refs/tags/'.length));
  // Off every branch and in no tag's name: unknown.
  const unpushed = known && off && !(off.length && !tags.length) && count && /^\d+$/.test(count[0] ?? '') ? Number(count[0]) : null;
  const stashes = known ? Math.max(repo.stashes(), refs.some(([n]) => n === 'refs/stash') ? 1 : 0) : null;
  return {
    clean: changes !== null && changes.length === 0 && unpushed === 0 && tags.length === 0 && stashes === 0,
    changes: changes ? changes.slice(0, 50) : null,
    unpushed,
    stashes,
    ...(tags.length ? { tags } : {}),
  };
}

/** What a `CheckoutSafety.changes` line is called when it is no ordinary change. */
const CHANGE_KIND: Record<string, string> = { '!': 'ignored', h: 'marked assume-unchanged', S: 'marked skip-worktree', m: 'submodule' };

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** Why a dev checkout is not replaced, naming the work a replace would put in trash. */
export function checkoutRefusal(appId: string, s: CheckoutSafety, force: string): string {
  const work: string[] = [];
  if (s.changes === null) work.push('its git state could not be read');
  else if (s.changes.length) {
    const names = s.changes.slice(0, 3).map((l) => l.slice(3) + (CHANGE_KIND[l[0]!] ? ` (${CHANGE_KIND[l[0]!]})` : '')).join(', ');
    work.push(`${plural(s.changes.length, 'changed file')} (${names}${s.changes.length > 3 ? ', …' : ''})`);
  }
  if (s.unpushed === null) work.push('unpushed commits unknown');
  else if (s.unpushed) work.push(plural(s.unpushed, 'unpushed commit'));
  if (s.stashes) work.push(plural(s.stashes, 'stash'));
  const tags = s.tags?.length
    ? `${plural(s.tags.length, 'tag')} on no branch (${s.tags.slice(0, 3).join(', ')}${s.tags.length > 3 ? ', …' : ''})` : null;
  const kept = 'the old tree, .git included, is kept in nexus/trash';
  // The remote may have the tags already, so pushing is not the advice, and would not change this answer.
  const ask = 'If git ls-remote --tags origin lists the same tags, nothing of them is lost';
  if (tags && !work.length) return `'${appId}' is a dev checkout with ${tags}. ${ask}: replace it (${force}); ${kept}.`;
  return `'${appId}' is a dev checkout with work in no release: ${work.join(', ')}. `
    + `Commit and push what belongs in the repository, save the rest elsewhere, or replace it anyway (${force}); ${kept}.${tags ? ` It also has ${tags}. ${ask}.` : ''}`;
}

/** An install refused over a dev checkout that holds work (the shell answers 409 `dev-checkout`). */
export class DevCheckoutError extends Error {
  readonly code = 'dev-checkout';
  constructor(message: string, public readonly checkout: CheckoutSafety) {
    super(message);
    this.name = 'DevCheckoutError';
  }
}

export interface CheckoutStatus {
  repository: string | null;
  branch:     string | null;
  head:       string | null;
  /** Files that differ from HEAD (`git status --porcelain`), capped. */
  changes:    string[];
}

/** `as`: git options of a checkout not in place yet; else the tree's own (withAuthorGit). */
function checkoutStatus(appDir: string, as?: GitOptions): CheckoutStatus {
  if (!as) return withAuthorGit(appDir, (own, repo) => ({ ...checkoutStatus(appDir, own), repository: repo.origin, branch: repo.branch }));
  let porcelain = '';
  // Not into a submodule: it has a config of its own, which could start a program.
  // Untrimmed: porcelain's first column is often a space (` M file`).
  try { porcelain = gitRaw(as, ['status', '--porcelain', '--ignore-submodules=dirty'], 60_000); } catch { /* not a work tree */ }
  const changes = porcelain.split('\n').filter(Boolean);
  return {
    repository: tryGit(as, ['remote', 'get-url', 'origin']),
    branch:     tryGit(as, ['symbolic-ref', '--short', '-q', 'HEAD']),
    head:       tryGit(as, ['rev-parse', '--short', 'HEAD']),
    changes:    changes.slice(0, 50),
  };
}

export interface CheckoutOpts {
  /** Repo to use instead of what the app declares. */
  repository?: string;
  /** Commit, tag or branch to put HEAD on, instead of the release commit. */
  ref?:        string;
  /** Branch to create locally (default: the declared branch, else the remote's default). */
  branch?:     string;
  /**
   * Where to run the fetch — the one git call that needs credentials — tried
   * in order until one succeeds (e.g. inside the app's own sandbox, whose git
   * and logins are the app's). Default: git here, in the shell.
   */
  fetchVia?:   FetchPlace[];
}

/** A place to run the checkout's `git fetch`. */
export interface FetchPlace {
  /** Shown in results and errors, e.g. `app io.example.foo-2` or `shell`. */
  label: string;
  /** Runs `git <args>` with the app dir as its working directory, or with `gitDir` as its repository (`shell`). */
  run:   (gitArgs: string[], gitDir: string) => Promise<unknown>;
  /** It fetches straight into the shell's repository (`gitDir`). Any other place hands over a bundle (fetchElsewhere). */
  shell?: true;
}

/** The default fetch place: git in this process's environment, in the new repository, whose config is the shell's. */
export function shellFetchPlace(): FetchPlace {
  return {
    label: 'shell', shell: true,
    run: (args, gitDir) => execFileAsync('git', args,
      { cwd: gitDir, timeout: 300_000, env: { ...gitEnv(), ...GIT_PROTOCOLS, GIT_DIR: gitDir }, maxBuffer: 16 * 1024 * 1024 }),
  };
}

/** The scratch repository a fetch inside the app's sandbox uses, in the app dir, and the bundle it leaves there. */
const APP_FETCH_DIR = '.aura-checkout.git';
const APP_FETCH_BUNDLE = 'checkout.bundle';
/** The app writes it and the shell copies it, so it has an end. */
const MAX_BUNDLE = 2 ** 31;

/**
 * Fetch `url` where the app runs. What the app's git leaves is the app's: the shell takes no repository from it
 * (its config, hooks and refs), only a bundle, which is data: git hashes every object of it.
 */
async function fetchElsewhere(place: FetchPlace, appDir: string, gitDir: string, url: string): Promise<void> {
  const dir = join(appDir, APP_FETCH_DIR);
  const bundle = join(dirname(gitDir), APP_FETCH_BUNDLE);
  try {
    rmSync(dir, { recursive: true, force: true });
    await place.run(['init', '-q', '--bare', APP_FETCH_DIR], gitDir);
    await place.run(['-C', APP_FETCH_DIR, 'fetch', '-q', '--tags', '--', url, '+refs/heads/*:refs/remotes/origin/*'], gitDir);
    await place.run(['-C', APP_FETCH_DIR, 'bundle', 'create', APP_FETCH_BUNDLE, '--remotes', '--tags'], gitDir);
    // A link would name a file elsewhere, a fifo would hang.
    const fd = openSync(join(dir, APP_FETCH_BUNDLE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const from = createReadStream('', { fd, end: MAX_BUNDLE });
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_BUNDLE) { from.destroy(); throw new Error(st.isFile() ? 'the repository is larger than 2 GiB' : 'the fetch left no bundle'); }
    await pipeline(from, createWriteStream(bundle));
    await shellFetchPlace().run(['fetch', '-q', '--no-tags', '--', bundle, '+refs/remotes/origin/*:refs/remotes/origin/*', '+refs/tags/*:refs/tags/*'], gitDir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(bundle, { force: true });
  }
}

export interface CheckoutResult extends CheckoutStatus {
  /** false: the app already was a checkout; nothing was changed. */
  created:  boolean;
  /** What HEAD was put on, and how it was chosen. */
  target?:  { ref: string; how: 'flag' | 'release-commit' | 'version-tag' | 'branch' };
  /** Where the repository came from. */
  repoFrom?: 'flag' | 'manifest' | 'release' | 'publish.repo';
  /** Label of the FetchPlace whose fetch succeeded. */
  fetchedIn?: string;
  warnings: string[];
}

/**
 * Publish stamped `repository.branch`/`.commit` into the released manifest; the
 * repo keeps them empty. Put the repo's version back when that stamp is the
 * ONLY difference, so a fresh checkout is clean and the stamp never gets
 * committed. Any other edit to the manifest is left alone.
 */
function unstampManifest(appDir: string, as: GitOptions): void {
  const strip = (raw: string): string | null => {
    try {
      const doc = JSON.parse(raw) as Record<string, unknown>;
      const repo = doc['repository'];
      if (repo && typeof repo === 'object') {
        delete (repo as Record<string, unknown>)['commit'];
        delete (repo as Record<string, unknown>)['branch'];
      }
      return JSON.stringify(doc);
    } catch { return null; }
  };
  let committed: string;
  let fd: number;
  try {
    committed = gitRaw(as, ['cat-file', 'blob', 'HEAD:app.manifest.json']);
    // Through one descriptor, never a link: the app can write here too.
    fd = openSync(join(appDir, 'app.manifest.json'), constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch { return; }
  try {
    const onDisk = readFileSync(fd, 'utf-8');
    if (onDisk === committed) return;
    const a = strip(committed);
    if (a === null || a !== strip(onDisk)) return;
    ftruncateSync(fd, 0);
    writeSync(fd, committed, 0);
  } finally { closeSync(fd); }
}

/** Which repo an installed app says it is developed in, and why. */
export function resolveAppRepository(
  manifest: AppManifest, marker: PublishMarker | null, flag?: string,
): { url: string; from: NonNullable<CheckoutResult['repoFrom']> } | null {
  if (flag) return { url: cloneUrl(flag), from: 'flag' };
  if (manifest.repository?.url) return { url: cloneUrl(manifest.repository.url), from: 'manifest' };
  if (marker?.source?.repository) return { url: cloneUrl(marker.source.repository), from: 'release' };
  // Older apps put their source repo here; it is the git-publish target, so
  // only a fallback.
  if (manifest.publish?.repo) return { url: cloneUrl(manifest.publish.repo), from: 'publish.repo' };
  return null;
}

/**
 * Make `appDir` a git checkout of its source repo, in place. The files are
 * left exactly as installed: a repository is made next to the app (what the app
 * can write starts no program in the shell), the repo fetched, and HEAD set
 * to the release commit (else the `v<version>` tag, else the branch tip) with
 * a mixed reset, so any difference between the release and that commit shows
 * up as local changes rather than being overwritten. The one file it may
 * write: app.manifest.json, back to the repo's version when publish's
 * repository stamp is all that differs. Then the repository becomes the app's
 * `.git`, as the owner of the app dir. Idempotent: an app that
 * already has `.git` is only reported on.
 */
export async function checkoutApp(appDir: string, manifest: AppManifest, opts: CheckoutOpts = {}): Promise<CheckoutResult> {
  if (isDevCheckout(appDir)) {
    return { ...checkoutStatus(appDir), created: false, warnings: [] };
  }
  const marker = readPublishMarker(appDir);
  const repo = resolveAppRepository(manifest, marker, opts.repository);
  if (!repo) {
    throw new Error(`${manifest.id} does not say where its source lives — set "repository": { "url": … } in its manifest, or pass a repository`);
  }
  const warnings: string[] = [];
  if (repo.from === 'publish.repo') {
    warnings.push(`using publish.repo (${repo.url}) as the source repo — declare it as "repository" in the manifest`);
  }

  assertGitUrl(repo.url);
  // On the app dir's filesystem, so the finished repository moves into place in one step (the Installer's temporary name).
  const staging = mkdtempSync(`${appDir}.tmp.`);
  const gitDir = join(staging, '.git');
  const as: GitOptions = { cwd: appDir, env: { ...gitEnv(), ...GIT_PROTOCOLS, GIT_DIR: gitDir, GIT_WORK_TREE: appDir } };
  const git = (args: string[], timeout?: number): string => gitRaw(as, args, timeout).trim();
  try {
    execFileSync('git', ['init', '-q', staging], { cwd: staging, stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000, env: gitEnv() });
    git(['remote', 'add', '--', 'origin', repo.url]);
    // The one network call, and it can take minutes: async, so a slow fetch
    // holds only this request, not the shell's event loop. Local git calls
    // stay sync — they are milliseconds. It is also the only call that needs
    // credentials, so it runs where they are (opts.fetchVia), first success wins.
    const places = opts.fetchVia?.length ? opts.fetchVia : [shellFetchPlace()];
    const failures: string[] = [];
    let fetchedIn: string | undefined;
    for (const place of places) {
      try {
        if (place.shell) await place.run(['fetch', '--tags', 'origin'], gitDir);
        else await fetchElsewhere(place, appDir, gitDir, repo.url);
        fetchedIn = place.label;
        break;
      } catch (err) {
        const msg = ((err as { stderr?: string }).stderr || (err as Error).message).trim().split('\n').pop();
        failures.push(`${place.label}: ${msg}`);
      }
    }
    if (!fetchedIn) {
      throw new Error(`could not fetch ${repo.url} — ${failures.join('; ')} (a private repo needs git credentials where the fetch runs)`);
    }
    if (failures.length) warnings.push(`fetched in ${fetchedIn} after: ${failures.join('; ')}`);
    // origin/HEAD tells us the remote's default branch.
    tryGit(as, ['remote', 'set-head', 'origin', '--auto']);
    const remoteDefault = tryGit(as, ['symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD'])?.replace(/^origin\//, '') ?? null;
    const branch = opts.branch ?? manifest.repository?.branch ?? marker?.source?.branch ?? remoteDefault ?? 'main';
    // The release's commit: stamped into its manifest, else in its marker
    // (apps that do not declare `repository` but were published from a clone).
    const declared = manifest.repository?.commit || null;
    const released = declared
      ? { commit: declared, dirty: marker?.source?.commit === declared && !!marker.source.dirty }
      : marker?.source?.commit && (!marker.source.repository || cloneUrl(marker.source.repository) === repo.url)
        ? { commit: marker.source.commit, dirty: !!marker.source.dirty }
        : null;

    const has = (ref: string) => tryGit(as, ['rev-parse', '-q', '--verify', `${ref}^{commit}`]);
    let target: CheckoutResult['target'];
    let commit: string | null = null;
    if (opts.ref) {
      commit = has(opts.ref) ?? has(`origin/${opts.ref}`);
      if (!commit) throw new Error(`'${opts.ref}' is not a commit, tag or branch in ${repo.url}`);
      target = { ref: opts.ref, how: 'flag' };
    }
    if (!commit && released) {
      commit = has(released.commit);
      if (commit) {
        target = { ref: released.commit.slice(0, 12), how: 'release-commit' };
        if (released.dirty) warnings.push('the release was published with uncommitted changes — they show up as local changes');
      } else {
        warnings.push(`release commit ${released.commit.slice(0, 12)} is not in ${repo.url} (unpushed?)`);
      }
    }
    if (!commit) {
      const tag = `v${manifest.version}`;
      commit = has(`refs/tags/${tag}`);
      if (commit) target = { ref: tag, how: 'version-tag' };
    }
    if (!commit) {
      commit = has(`origin/${branch}`);
      if (!commit) throw new Error(`branch '${branch}' does not exist in ${repo.url}`);
      target = { ref: `origin/${branch}`, how: 'branch' };
      warnings.push(`no release commit or tag v${manifest.version} found — HEAD is on the tip of ${branch}; check the local changes`);
    }

    // Not `git checkout`: every installed file is untracked at this point and
    // checkout refuses to overwrite them. Point the branch at the commit and
    // rebuild only the index (mixed reset); the working tree is never written.
    git(['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
    git(['update-ref', `refs/heads/${branch}`, commit]);
    git(['reset', '-q'], 60_000);
    unstampManifest(appDir, as);
    if (has(`origin/${branch}`)) tryGit(as, ['branch', '-q', `--set-upstream-to=origin/${branch}`, branch]);
    // The publish marker belongs to the release, not to the repo.
    try { appendFileSync(join(gitDir, 'info', 'exclude'), `\n${PUBLISH_MARKER}\n`); } catch { /* cosmetic */ }
    const status = checkoutStatus(appDir, as);
    // The checkout is the app owner's, who works in it; git refuses a repository of another user.
    const { uid, gid } = authorGitOptions(appDir);
    if (uid !== undefined) execFileSync('chown', ['-hR', `${uid}:${gid!}`, gitDir], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });
    // Last, and only when there is still none: a failure leaves the app as it was, no half-made checkout that blocks updates.
    renameSync(gitDir, join(appDir, '.git'));
    return { ...status, created: true, target, repoFrom: repo.from, fetchedIn, warnings };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

// ─── Source mode (Track P) ──────────────────────────────────────────────────
//
// The system knows one thing about who may change an installed app's source:
// its effective mode. Everything else about patching (the patch repository,
// the series, workspaces' contents) is app-side, driven by `aura dev`.

// The source-mode policy and the built-in refusal are app-manager contracts
// (Execution enforces them at spawn and mount); re-exported here for callers.
export {
  effectiveSourceMode, installRecordPath, isDevCheckout, SYSTEM_APP_LATER, SYSTEM_APP_LATER_MESSAGE,
  type SourceMode, type SourceModeInfo,
} from '../app-manager/contracts.js';

/** Apps whose source mode changes need the owner's password (D9). */
export const SENSITIVE_APPS: ReadonlySet<string> = new Set([SETTINGS_APP_ID, TERMINAL_APP_ID, NEXUS_APP_ID]);

// ─── Patch workspaces (Track P) ─────────────────────────────────────────────
//
// A workspace is a plain writable directory on the app-data volume,
// `aura/workspaces/<userId>/<installationId>/<n>`, live-bound into the
// Terminal that asked for it (MountManager `work` mounts). The system only
// creates and binds it; `aura dev` fills it.

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Root of one user's workspaces of one installation, under the root dataDir. */
export function workspaceRoot(dataDir: string, userId: string, installationId: string): string {
  if (!SEGMENT.test(userId) || !SEGMENT.test(installationId)) {
    throw new Error(`invalid workspace owner: ${JSON.stringify(userId)}/${JSON.stringify(installationId)}`);
  }
  return join(dataDir, 'aura', 'workspaces', userId, installationId);
}

/** Workspace `n` (1…9999), as a path relative to the root dataDir. */
export function workspaceSubpath(userId: string, installationId: string, n: number): string {
  if (!Number.isInteger(n) || n < 1 || n > 9999) throw new Error(`invalid workspace number: ${String(n)}`);
  if (!SEGMENT.test(userId) || !SEGMENT.test(installationId)) {
    throw new Error(`invalid workspace owner: ${JSON.stringify(userId)}/${JSON.stringify(installationId)}`);
  }
  return `aura/workspaces/${userId}/${installationId}/${n}`;
}

/**
 * The patch repository of an installation, relative to the root dataDir
 * (`aura/patches/<installationId>`): one per installation on the app-data
 * volume, next to the workspaces, bound into Terminals at
 * `/mnt/aura/patches/<appId>`. `aura dev` keeps the series there.
 */
export function patchRepoSubpath(installationId: string): string {
  if (!SEGMENT.test(installationId)) throw new Error(`invalid patch repository owner: ${JSON.stringify(installationId)}`);
  return `aura/patches/${installationId}`;
}

/** The existing workspace numbers, ascending. */
export function listWorkspaces(dataDir: string, userId: string, installationId: string): number[] {
  let names: string[] = [];
  try { names = readdirSync(workspaceRoot(dataDir, userId, installationId)); } catch { return []; }
  return names.filter((n) => /^[1-9]\d{0,3}$/.test(n)).map(Number).sort((a, b) => a - b);
}

/** A git remote URL without any user or password in it (safe to show). */
export function withoutCredentials(url: string): string {
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]*@/i, '$1');
}
