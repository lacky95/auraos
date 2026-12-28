/**
 * The series side of an app patch activation (Phase 7a, Q23 "approval
 * integrity" and "auditability"), for R4 (`POST /api/apps/<id>/activate`)
 * and R1's save record:
 *
 * - `preparedSeries`: the series at the revision the CLI names, read from
 *   the installation's patch repository (never from the request), validated
 *   patch by patch, and checked against the prepared tree: a clean work tree
 *   whose commits on the series' base are exactly the enabled patches, in
 *   order (git patch-id). Its `PatchBinding` goes into the install binding,
 *   so any change of base, revision, order, an enabled flag or a byte is a
 *   new approval. The dialog lines and the exact diff come from the same data.
 * - `auditPatch`: the patch lifecycle rows in the admin audit (no contents).
 */
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import * as core from '@aura/core';
import type { PatchBinding } from '@aura/core';

/** The diff shown in the dialog is clipped to this many characters. */
export const DIALOG_DIFF_LIMIT = 256 * 1024;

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
 * view (core `withGitView`: none of its own config) and as the tree's owner.
 */
interface Repo { dir: string; view: string }

function git({ dir, view }: Repo, args: string[], input?: string): string {
  const as = core.authorGitOptions(dir);
  const r = spawnSync('git', args, {
    ...as, env: { ...as.env, LC_ALL: 'C', GIT_DIR: view, GIT_WORK_TREE: dir, GIT_INDEX_FILE: join(view, core.VIEW_INDEX) },
    timeout: 60_000, maxBuffer: 64 * 1024 * 1024, encoding: 'utf-8', ...(input !== undefined ? { input } : {}),
  });
  // Git only warns about a directory it cannot read, and leaves it out.
  if (r.status !== 0 || /could not open directory/.test(r.stderr)) throw new Error(`git ${args[0]} failed`);
  return r.stdout;
}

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
  const as = core.authorGitOptions(repo.dir);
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
  let added = 0, removed = 0, inHunk = false;
  for (const l of content.split('\n')) {
    if (l.startsWith('diff --git ')) { inHunk = false; continue; }
    if (l.startsWith('@@')) { inHunk = true; continue; }
    if (!inHunk) continue;
    if (l === '-- ') { inHunk = false; continue; }
    if (l.startsWith('+')) added++;
    else if (l.startsWith('-')) removed++;
  }
  return { added, removed, files: core.patchFiles(content).length };
}

/**
 * Whether `tree` is exactly base + the enabled patches: no uncommitted,
 * untracked or ignored files, the commit `n` below HEAD has the base's tree,
 * and the `n` commits on it have the patches' patch-ids, in order. `copied`:
 * `tree` is the install's copy, which leaves build output out (LocalFetcher).
 */
export function verifyPreparedTree(tree: string, series: core.Series, enabled: Array<{ content: string; file: string }>, copied = false): string | null {
  if (!existsSync(join(tree, '.git'))) return 'the prepared tree is not a patch workspace';
  try { return core.withGitView(tree, (view) => verifyTree({ dir: tree, view }, series, enabled, copied)); }
  catch { return 'the prepared tree could not be read'; }
}

function verifyTree(tree: Repo, series: core.Series, enabled: Array<{ content: string; file: string }>, copied: boolean): string | null {
  const n = enabled.length;
  const notBase = `the prepared tree is not the series' base ${series.base.commit.slice(0, 12)} plus ${n} patch${n === 1 ? '' : 'es'}`;
  const heads = Array.from({ length: n + 1 }, (_, i) => tryGit(tree, ['rev-parse', '-q', '--verify', `HEAD~${i}^{commit}`]));
  if (heads.includes(null)) return notBase;
  try { takeObjects(tree, heads as string[], series.base.commit, series.base.path ?? ''); } catch { return notBase; }
  // The view's index is empty: every file is compared by content, whatever the workspace's own index says.
  git(tree, ['read-tree', 'HEAD']);
  // A submodule has a config of its own, so git must not look into one: it has to be empty, as a clone leaves it.
  for (const l of git(tree, ['ls-files', '-s', '-z']).split('\0')) {
    const sub = l.startsWith('160000 ') ? l.slice(l.indexOf('\t') + 1) : null;
    if (sub && existsSync(join(tree.dir, sub)) && readdirSync(join(tree.dir, sub)).length) return `the prepared tree has files in the submodule ${sub}`;
  }
  // Git shows nothing of a `.git` below the top.
  const hidden = (readdirSync(tree.dir, { recursive: true }) as string[]).find((f) => f.endsWith(`${sep}.git`) && !f.startsWith(`.git${sep}`));
  if (hidden) return `the prepared tree has a repository of its own at ${hidden}`;
  let status: string[];
  try { status = git(tree, ['status', '--porcelain', '-z', '--no-renames', '--ignored', '--untracked-files=all', '--ignore-submodules=all']).split('\0').filter(Boolean); }
  catch { return 'the prepared tree could not be read'; }
  if (copied) status = status.filter((l) => !(l.startsWith(' D ') && l.slice(3).split('/').some((p) => core.DEFAULT_PUBLISH_IGNORE.includes(p))));
  if (status.length) return `the prepared tree has changes that are not in the series: ${status.slice(0, 3).join(', ')}`;
  const want = series.base.path ? `${series.base.commit}:${series.base.path}` : `${series.base.commit}^{tree}`;
  const baseTree = tryGit(tree, ['rev-parse', '-q', '--verify', want]);
  const atBase = tryGit(tree, ['rev-parse', '-q', '--verify', `HEAD~${n}^{tree}`]);
  if (!baseTree || !atBase || baseTree !== atBase) return notBase;
  const commits = (tryGit(tree, ['rev-list', '--reverse', `HEAD~${n}..HEAD`]) ?? '').split('\n').filter(Boolean);
  if (commits.length !== n) return `the prepared tree has ${commits.length} commits on the base, the series ${n} enabled patches`;
  const idOf = (patch: string) => (tryGit(tree, ['patch-id', '--stable'], patch) ?? '').split(' ')[0] ?? '';
  for (let i = 0; i < n; i++) {
    const have = idOf(git(tree, ['show', '--format=', commits[i]!]));
    const expect = idOf(enabled[i]!.content);
    if (!have || have !== expect) return `commit ${i + 1} of the prepared tree is not ${enabled[i]!.file}`;
  }
  return null;
}

/**
 * The series at `rev` of an installation's patch repository, validated and
 * checked against `tree`, as the binding and dialog of its activation.
 */
export function preparedSeries(opts: {
  dataDir: string; installationId: string; rev: unknown; appId: string; scope: 'global' | 'user'; tree: string; upstreamCommit?: string | null;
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
  const mismatch = verifyPreparedTree(opts.tree, series, enabled);
  if (mismatch) return { error: 'tree-mismatch', message: mismatch, status: 422 };

  const binding = core.patchBinding({ target: series.target, base: series.base, patches }, rev, { target });
  const lines: string[] = [];
  const up = opts.upstreamCommit;
  lines.push(`Base: ${series.base.commit.slice(0, 12)}${series.base.path ? `:${series.base.path}` : ''}${
    up ? (up === series.base.commit ? ' (the installed upstream)' : ` (NOT the installed upstream ${up.slice(0, 12)})`) : ''}`);
  lines.push(`Series revision: ${rev.slice(0, 12)} (digest ${digest.slice(0, 12)})`);
  lines.push(`Patches, applied in this order: ${enabled.length}${patches.length > enabled.length ? ` (${patches.length - enabled.length} disabled)` : ''}`);
  let total = { added: 0, removed: 0, files: 0 };
  let k = 0;
  for (const p of patches) {
    if (!p.enabled) { lines.push(`  – ${p.subject} [${p.sha256.slice(0, 8)}] (disabled, not applied)`); continue; }
    const st = diffstat(p.content);
    total = { added: total.added + st.added, removed: total.removed + st.removed, files: total.files + st.files };
    const flags = results[k++]!.flags.map((f) => f.message);
    lines.push(`  ${k}. ${p.subject} [${p.sha256.slice(0, 8)}] ${st.files} file${st.files === 1 ? '' : 's'}, +${st.added} −${st.removed}${flags.length ? `; flagged: ${flags.join('; ')}` : ''}`);
  }
  lines.push(`Diffstat: ${total.files} file change${total.files === 1 ? '' : 's'}, +${total.added} −${total.removed}`);
  const full = enabled.map((p) => p.content).join('\n');
  const diff = full.length > DIALOG_DIFF_LIMIT ? `${full.slice(0, DIALOG_DIFF_LIMIT)}\n… (clipped: ${full.length} characters in all; the series is in the patch repository at ${rev.slice(0, 12)})` : full;
  return { binding, lines, diff, patches: enabled.length, check: (dir) => verifyPreparedTree(dir, series, enabled, true) };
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
