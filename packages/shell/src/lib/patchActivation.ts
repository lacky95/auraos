/**
 * The series side of an app patch activation (Phase 7a, Q23 "approval
 * integrity" and "auditability"), for R4 (`POST /api/apps/<id>/activate`)
 * and R1's save record:
 *
 * - `preparedSeries`: the series at the revision the CLI names, read from
 *   the installation's patch repository (never from the request), validated
 *   patch by patch, and checked against the prepared tree: a clean work tree
 *   whose commits are exactly what the enabled patches make of the series'
 *   base, in order, and whose files are byte for byte those of the last one.
 *   Its `PatchBinding` goes into the install binding, so any change of base,
 *   revision, order, an enabled flag or a byte is a new approval. The dialog's diff is that of the checked commits.
 * - `auditPatch`: the patch lifecycle rows in the admin audit (no contents).
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as core from '@aura/core';
import type { PatchBinding } from '@aura/core';

export interface PreparedSeries {
  binding: PatchBinding;
  /** Dialog lines: base, revision, the ordered patches with flags, the diffstat. */
  lines: string[];
  /** The enabled patches, concatenated (clipped), for the dialog. */
  diff: string;
  patches: number;
  /** The same check on another copy of the tree (the one that is installed): null, or why it fails. */
  check: (dir: string) => string | null;
}

export type SeriesError = { error: string; message: string; status: number };

/**
 * Git on a repository a Terminal writes, before any approval: through a git
 * view (core `withGitView`: none of its own config) and as the tree's owner,
 * or as root (`as`) on the install's copy, which only root can reach.
 */
interface Repo { dir: string; view: string; as?: ReturnType<typeof core.authorGitOptions> }

function gitBytes({ dir, view, as = core.authorGitOptions(dir) }: Repo, args: string[], input?: string): Buffer {
  const r = spawnSync('git', args, {
    ...as, env: { ...as.env, LC_ALL: 'C', GIT_DIR: view, GIT_WORK_TREE: dir, GIT_INDEX_FILE: join(view, core.VIEW_INDEX) },
    timeout: 60_000, maxBuffer: 512 * 1024 * 1024, ...(input !== undefined ? { input } : {}),
  });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed`);
  return r.stdout;
}

const git = (repo: Repo, args: string[], input?: string): string => gitBytes(repo, args, input).toString('utf-8');

function tryGit(repo: Repo, args: string[], input?: string): string | null {
  try { return git(repo, args, input).trim(); } catch { return null; }
}

/**
 * Copy the objects the check needs into the view and drop the workspace's own store. Git does not hash a loose
 * object it reads, so a workspace could hold any content under the base commit's id; `index-pack` names each object
 * by its hash, and a forged one is then missing. `commits` in full, and the base with the trees down to its path.
 */
function takeObjects(repo: Repo, commits: string[], baseCommit: string, basePath: string): void {
  const ids = git(repo, ['rev-list', '--objects', '--no-walk', ...commits]).split('\n').map((l) => l.split(' ')[0]!).filter(Boolean);
  const steps = basePath.split('/').filter(Boolean);
  const base = [`${baseCommit}^{commit}`, `${baseCommit}^{tree}`, ...steps.map((_, i) => `${baseCommit}:${steps.slice(0, i + 1).join('/')}`)]
    .map((id) => git(repo, ['rev-parse', '-q', '--verify', id]).trim());
  const pack = join(repo.view, 'checked.pack');
  const as = repo.as ?? core.authorGitOptions(repo.dir);
  const run = (args: string[], stdin: 'pipe' | number, stdout: 'ignore' | number, input?: string): void => {
    const r = spawnSync('git', args, { ...as, env: { ...as.env, GIT_DIR: repo.view }, stdio: [stdin, stdout, 'ignore'], timeout: 120_000, ...(input ? { input } : {}) });
    if (r.status !== 0) throw new Error(`git ${args[0]} failed`);
  };
  const out = openSync(pack, 'wx');
  try { run(['pack-objects', '-q', '--stdout'], 'pipe', out, `${[...new Set([...ids, ...base])].join('\n')}\n`); } finally { closeSync(out); }
  const from = openSync(pack, 'r');
  try { run(['index-pack', '--stdin'], from, 'ignore'); } finally { closeSync(from); }
  rmSync(join(repo.view, 'objects', 'info', 'alternates'));
  // The history below is not part of the check, and not here.
  writeFileSync(join(repo.view, 'shallow'), `${[...new Set([commits.at(-1)!, base[0]!])].join('\n')}\n`);
}

/** `+added -removed` of one patch's hunks. */
export function diffstat(content: string): { added: number; removed: number; files: number } {
  const files = core.patchFiles(content);
  return { added: files.reduce((n, f) => n + f.added, 0), removed: files.reduce((n, f) => n + f.removed, 0), files: files.length };
}

type EnabledPatch = { content: string; file: string };

/**
 * Whether `tree` is exactly base + the enabled patches: the commit `n` below
 * HEAD has the base's tree, each of the `n` commits on it has the tree its
 * patch makes, and the files are byte for byte those of HEAD, no more and no
 * fewer. `copied`: `tree` is the install's copy, which leaves build output out
 * (LocalFetcher). Answers what is wrong, or the diff of each commit.
 */
export function checkPreparedTree(tree: string, series: core.Series, enabled: EnabledPatch[], copied = false): { mismatch: string } | { diffs: string[] } {
  if (!existsSync(join(tree, '.git'))) return { mismatch: 'the prepared tree is not a patch workspace' };
  const as = copied ? { cwd: tree, env: core.gitEnv() } : core.authorGitOptions(tree);
  try {
    return core.withGitView(tree, (view) => {
      const repo = { dir: tree, view, as };
      const mismatch = verifyCommits(repo, series, enabled) ?? verifyFiles(repo, copied);
      return mismatch ? { mismatch } : { diffs: enabled.map((_, i) => git(repo, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '-M', `HEAD~${enabled.length - i}`, `HEAD~${enabled.length - i - 1}`])) };
    }, as);
  } catch { return { mismatch: 'the prepared tree could not be read' }; }
}

/** The answer of checkPreparedTree without the diffs: null, or why the tree is not the series. */
export function verifyPreparedTree(tree: string, series: core.Series, enabled: EnabledPatch[], copied = false): string | null {
  const r = checkPreparedTree(tree, series, enabled, copied);
  return 'mismatch' in r ? r.mismatch : null;
}

function verifyCommits(tree: Repo, series: core.Series, enabled: EnabledPatch[]): string | null {
  const n = enabled.length;
  const notBase = `the prepared tree is not the series' base ${series.base.commit.slice(0, 12)} plus ${n} patch${n === 1 ? '' : 'es'}`;
  const commits = Array.from({ length: n + 1 }, (_, i) => tryGit(tree, ['rev-parse', '-q', '--verify', `HEAD~${i}^{commit}`]));
  if (commits.includes(null)) return notBase;
  try { takeObjects(tree, commits as string[], series.base.commit, series.base.path ?? ''); } catch { return notBase; }
  // The tree's own .gitattributes must not decide what is shown or compared: no file is hidden from the diff as
  // binary, none is written in another encoding than the one shown. (`eol` and `ident` change nothing git does not name.)
  mkdirSync(join(tree.view, 'info'), { recursive: true });
  writeFileSync(join(tree.view, 'info', 'attributes'), '* !diff !working-tree-encoding\n');
  const treeOf = (rev: string) => tryGit(tree, ['rev-parse', '-q', '--verify', rev]);
  const baseTree = treeOf(series.base.path ? `${series.base.commit}:${series.base.path}` : `${series.base.commit}^{tree}`);
  if (!baseTree || baseTree !== treeOf(`HEAD~${n}^{tree}`)) return notBase;
  // Not patch-id: it ignores white space, line breaks and where a hunk goes.
  git(tree, ['read-tree', baseTree]);
  for (let i = 0; i < n; i++) {
    const applied = tryGit(tree, ['apply', '--cached', '--allow-empty', '--whitespace=nowarn', '-'], enabled[i]!.content) === null ? null : tryGit(tree, ['write-tree']);
    if (!applied || applied !== treeOf(`HEAD~${n - i - 1}^{tree}`)) return `commit ${i + 1} of the prepared tree is not ${enabled[i]!.file}`;
    const changes = core.changedFiles((args, input) => gitBytes(tree, args, input), `HEAD~${n - i}^{tree}`, `HEAD~${n - i - 1}^{tree}`);
    const refused = core.refusedChanges(enabled[i]!.content, changes, { target: series.target, named: true });
    if (refused.length) return `refused patch content: ${enabled[i]!.file}: ${refused.map((f) => f.message).join('; ')}`;
  }
  return null;
}

/** Compare the files themselves with HEAD's. Not `git status`: it compares what a file becomes under .gitattributes, and shows no `.git` below the top. */
function verifyFiles(tree: Repo, copied: boolean): string | null {
  const want = new Map(git(tree, ['ls-tree', '-r', '-z', 'HEAD']).split('\0').filter(Boolean).map((l) => {
    const [mode, , id] = l.slice(0, l.indexOf('\t')).split(' ');
    return [l.slice(l.indexOf('\t') + 1), { mode: mode!, id: id! }] as const;
  }));
  const wrong: string[] = [];
  const same = (bytes: Buffer, id: string) => createHash(id.length === 64 ? 'sha256' : 'sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') === id;
  const walk = (rel: string): void => {
    for (const e of readdirSync(join(tree.dir, rel), { withFileTypes: true })) {
      if (wrong.length >= 3) return;
      const path = rel ? `${rel}/${e.name}` : e.name;
      if (path === '.git') continue;
      // Bytes that are no UTF-8 read as U+FFFD: which file it is cannot be told.
      if (e.name.includes('\ufffd')) { wrong.push(path); continue; }
      const file = join(tree.dir, path);
      const entry = want.get(path);
      if (e.isDirectory()) {
        // A submodule is empty, as a clone leaves it: its files are in no patch.
        if (entry?.mode === '160000') { if (readdirSync(file).length) wrong.push(`files in the submodule ${path}`); want.delete(path); }
        else walk(path);
        continue;
      }
      want.delete(path);
      let ok = false;
      if (e.isSymbolicLink()) ok = entry?.mode === '120000' && same(readlinkSync(file, { encoding: 'buffer' }), entry.id);
      else if (e.isFile() && entry?.mode.startsWith('100')) {
        const { mode } = lstatSync(file);
        const bytes = readFileSync(file);
        ok = (mode & 0o7000) === 0 && (mode & 0o100 ? '100755' : '100644') === entry.mode
          // As committed, or as git writes it with this `eol` or `ident`.
          && (same(bytes, entry.id) || gitBytes(tree, ['cat-file', '--filters', `--path=${path}`, entry.id]).equals(bytes));
      }
      if (!ok) wrong.push(path);
    }
  };
  walk('');
  for (const path of want.keys()) {
    if (want.get(path)!.mode === '160000' || (copied && path.split('/').some((p) => core.DEFAULT_PUBLISH_IGNORE.includes(p)))) continue;
    wrong.push(`${path} (missing)`);
  }
  return wrong.length ? `the prepared tree has changes that are not in the series: ${wrong.slice(0, 3).join(', ')}` : null;
}

/**
 * The series at `rev` of an installation's patch repository, validated and
 * checked against `tree`, as the binding and dialog of its activation.
 */
export function preparedSeries(opts: {
  dataDir: string; installationId: string; rev: unknown; appId: string; scope: 'global' | 'user'; tree: string;
  /** The commit the installed version was built from; null when that is not known. */
  upstreamCommit?: string | null;
}): PreparedSeries | SeriesError {
  if (typeof opts.rev !== 'string' || !/^[0-9a-f]{7,64}$/.test(opts.rev)) {
    return { error: 'invalid-revision', message: 'pass rev: the patch repository revision the tree was built from', status: 400 };
  }
  const repo = join(opts.dataDir, core.patchRepoSubpath(opts.installationId));
  if (!existsSync(join(repo, '.git'))) return { error: 'no-patch-repo', message: `${opts.appId} has no patch repository`, status: 409 };
  let at: { rev: string; loaded: ReturnType<typeof core.loadSeries> } | null;
  try {
    at = core.withGitView(repo, (view) => {
      const rev = tryGit({ dir: repo, view }, ['rev-parse', '-q', '--verify', `${opts.rev as string}^{commit}`]);
      return rev ? { rev, loaded: core.loadSeries(repo, rev, view) } : null;
    });
  } catch (err) { return { error: 'invalid-series', message: (err as Error).message, status: 422 }; }
  if (!at) return { error: 'invalid-revision', message: `'${opts.rev}' is not a revision of the patch repository`, status: 404 };
  const { rev, loaded } = at;
  if (!loaded) return { error: 'invalid-series', message: `no series at ${rev.slice(0, 12)}`, status: 422 };
  const { series, patches, digest } = loaded;
  if (core.seriesAppId(series) !== opts.appId) {
    return { error: 'invalid-series', message: `the series at ${rev.slice(0, 12)} patches ${core.seriesAppId(series) ?? 'the system'}, not ${opts.appId}`, status: 422 };
  }
  const target: core.PatchTarget = { kind: 'app', appId: opts.appId, scope: opts.scope };
  const enabled = patches.filter((p) => p.enabled);
  let results: ReturnType<typeof core.assertPatchesValid>;
  try { results = core.assertPatchesValid(target, enabled); }
  catch (err) { return { error: 'patch-refused', message: (err as Error).message, status: 422 }; }
  const checked = checkPreparedTree(opts.tree, series, enabled);
  if ('mismatch' in checked) return { error: 'tree-mismatch', message: checked.mismatch, status: 422 };

  const binding = core.patchBinding({ target: series.target, base: series.base, patches }, rev, { target });
  const lines: string[] = [];
  const subject = (p: { subject: string }) => (p.subject.length > 200 ? `${p.subject.slice(0, 200)}...` : p.subject);
  const up = opts.upstreamCommit;
  if (up && up === series.base.commit && !series.base.path) lines.push(`Base: ${up.slice(0, 12)} (the installed upstream)`);
  else {
    // The commit is checked, its repository is not. The install record names no directory of a repository.
    const { repository, commit, path } = series.base;
    lines.push(`Base: ${commit}${path ? `, directory ${path}` : ''}, NOT known to be the installed version. Repository, as the series names it: ${repository ? core.withoutCredentials(repository) : 'none'}`);
    lines.push(`Installed upstream: ${up ? up.slice(0, 12) : 'unknown'}. The differences between the installed version and this base are NOT in the diff below.`);
  }
  lines.push(`Series revision: ${rev.slice(0, 12)} (digest ${digest.slice(0, 12)})`);
  lines.push(`Patches, applied in this order: ${enabled.length}${patches.length > enabled.length ? ` (${patches.length - enabled.length} disabled)` : ''}`);
  let total = { added: 0, removed: 0, files: 0 };
  let k = 0;
  const shown: core.ShownPatch[] = [];
  for (const p of patches) {
    if (!p.enabled) { lines.push(`  - ${subject(p)} [${p.sha256.slice(0, 8)}] (disabled, not applied)`); continue; }
    const st = diffstat(p.content);
    total = { added: total.added + st.added, removed: total.removed + st.removed, files: total.files + st.files };
    // The checked change itself, under the patch's own message: a patch file can name another line than the one it changes.
    const change = checked.diffs[k]!;
    shown.push({ file: p.file, content: p.content, change });
    const binary = [...change.matchAll(/^Binary files ([^\n]*) differ$/gm)].map((m) => m[1]!);
    const flags = results[k++]!.flags.map((f) => f.message);
    lines.push(`  ${k}. ${subject(p)} [${p.sha256.slice(0, 8)}] ${st.files} file${st.files === 1 ? '' : 's'}, +${st.added} −${st.removed}${flags.length ? `; flagged: ${flags.join('; ')}` : ''}`);
    for (const b of binary) lines.push(`     binary, its content is not shown: ${b}`);
  }
  lines.push(`Diffstat: ${total.files} file change${total.files === 1 ? '' : 's'}, +${total.added} −${total.removed}`);
  const { diff, notes } = core.approvalDiff(shown, `The whole series is in the patch repository at ${rev.slice(0, 12)}.`);
  return { binding, lines: [...notes, ...lines], diff, patches: enabled.length, check: (dir) => verifyPreparedTree(dir, series, enabled, true) };
}

export const isSeriesError = (x: PreparedSeries | SeriesError): x is SeriesError => 'error' in x;

type AuditBy = Parameters<core.AuthServices['audit']['record']>[0]['by'];

/** The audit actor of a principal: its user, else the system. */
export function auditActor(principal: core.AccessPrincipal): AuditBy {
  if (principal.kind === 'user') return core.userAttribution({ userId: principal.userId });
  if (principal.kind === 'instance' && principal.userId) return core.userAttribution({ userId: principal.userId });
  return { kind: 'system' };
}

/** One patch lifecycle row (core PATCH_AUDIT_ACTIONS). Never throws; never patch contents. */
export async function auditPatch(
  audit: Pick<core.AuthServices['audit'], 'record'>, by: AuditBy, action: core.PatchAuditAction, appId: string,
  outcome: 'ok' | 'failed', detail: Record<string, unknown>,
): Promise<void> {
  await audit.record({ by, action, target: `app:${appId}`, outcome, detail }).catch(() => undefined);
}
