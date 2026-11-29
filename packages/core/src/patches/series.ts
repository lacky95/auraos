/**
 * Patch series: a customization kept as an ordered list of git patches on top
 * of a base commit, in a small git repository of its own (the patch repo).
 *
 *   <patch repo>/
 *     aura-patches.yaml        v: 2, target, base { repository, commit, path?, release? },
 *                              patches[{ file, subject, sha256, enabled }]
 *     patches/0001-<slug>.patch  `git format-patch` output, applied in order
 *
 * v2 (Phase 7): a target (an app or the system), each patch's sha256 and an
 * enabled flag; the series digest (digest.ts) is what an approval binds. A
 * file without `v` is v1 (`app: <id>`) and reads as v2 (target app, sha256
 * computed, enabled); every save writes v2. Every patch is validated
 * (validate.ts) on save and before it is applied.
 *
 * One library for both kinds of patch (D53): app patches (`aura dev patch …`,
 * repo: the app-data volume's aura/patches/<installationId>, bound at
 * /mnt/aura/patches/<appId>) and, later, system patches
 * (/data/patches/system/). It only knows git and the series file; where the
 * repo lives, who approves and how a patched tree is installed belong to the
 * caller.
 *
 * A base with `path` is a subdirectory of its repository (a system app in the
 * AuraOS monorepo): the tree at `commit:path` becomes a deterministic local
 * root commit, so patches are relative to the app root while the clone keeps
 * the full history for three-way merges.
 *
 * Git runs here, in this process's environment — with the caller's
 * credentials for clone and push. Never throws on a patch that does not
 * apply: that is a result (`applySeries` names the patch).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { parse, stringify } from 'yaml';
import { z } from 'zod';
import { MOUNT_ROOT_PATH, PATCHES_DIR_NAME, WORK_DIR_NAME } from '../app-manager/contracts.js';
import { APP_PATCHES_DIR, APP_WORKSPACES_DIR, SYSTEM_SERIES_DIR } from '../release/paths.js';
import { seriesDigest, sha256Hex } from './digest.js';
import type { PatchTarget } from './types.js';
import { validatePatch, type PatchValidation } from './validate.js';

export const SERIES_FILE = 'aura-patches.yaml';
export const PATCHES_DIR = 'patches';

const BaseSchema = z.object({
  /** Clone URL of the upstream repo (absent: a base only this machine has). */
  repository: z.string().min(1).optional(),
  /** Upstream commit the series applies to. */
  commit:     z.string().regex(/^[0-9a-f]{7,64}$/, 'a commit hash'),
  /** Subdirectory of the repo that is the app (monorepo apps). */
  path:       z.string().min(1).refine((p) => !p.startsWith('/') && !p.split('/').includes('..'), 'a relative path').optional(),
  /** The release the base commit belongs to (system series, 7b). */
  release:    z.string().min(1).optional(),
});

const PatchSchema = z.object({
  file:    z.string().regex(/^patches\/[^/]+\.patch$/, 'patches/<name>.patch'),
  subject: z.string(),
  /** sha256 of the patch file's bytes; computed on read when absent (v1). */
  sha256:  z.string().regex(/^[0-9a-f]{64}$/, 'a sha256').optional(),
  /** false: kept in the series but not applied (its flag is part of the digest). */
  enabled: z.boolean().default(true),
});

const TargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('app'), appId: z.string().min(1), scope: z.enum(['global', 'user']).optional() }),
  z.object({ kind: z.literal('system') }),
]);

const SeriesV2Schema = z.object({
  v:       z.literal(2),
  target:  TargetSchema,
  base:    BaseSchema,
  patches: z.array(PatchSchema).default([]),
});

/** v1 (Track P, before Phase 7): `app: <id>`, patches without sha256 or flag. Read only. */
const SeriesV1Schema = z.object({
  app:     z.string().min(1),
  base:    BaseSchema,
  patches: z.array(PatchSchema.pick({ file: true, subject: true })).default([]),
}).transform((s) => ({ v: 2 as const, target: { kind: 'app' as const, appId: s.app }, base: s.base, patches: s.patches.map((p) => ({ ...p, enabled: true })) }));

export const SeriesSchema = z.union([SeriesV2Schema, SeriesV1Schema]);

export type SeriesBase  = z.infer<typeof BaseSchema>;
export type SeriesPatch = z.infer<typeof PatchSchema>;
export type Series      = z.infer<typeof SeriesV2Schema>;

/** The app a series patches, or null for a system series. */
export const seriesAppId = (s: Series): string | null => (s.target.kind === 'app' ? s.target.appId : null);

/** A repository URL without its credentials (`https://user:token@host/…` → `https://<redacted>@host/…`, D105 Pass B). */
function withoutUserinfo(text: string): string {
  return text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1<redacted>@');
}

export class SeriesError extends Error {}

// Nobody can answer a credential prompt here.
const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };

/**
 * Tests only: a local root for patch repos (`<root>/<installationId>`)
 * instead of the one the shell binds into the Terminal at
 * `/mnt/aura/patches/<appId>` (the app-data volume's `aura/patches/<installationId>`).
 */
export const patchesOverride = (): string | null => process.env['AURA_PATCHES_DIR'] || null;

/**
 * Git refuses a repo another user owns ("dubious ownership"). The shell
 * creates workspace and patch-repo directories (as root, on the app-data
 * volume) that the Terminal's git then works in, and either side may open a
 * patch repo the other made. Exactly these trees are trusted, each by its own
 * path on the command line (`-c safe.directory=<top>`: protected config,
 * written nowhere): a workspace or patch repo bound into a Terminal
 * (`/mnt/aura/work/<app>`, `/mnt/aura/patches/<app>`), the same dirs in the
 * shell (`<dataDir>/aura/workspaces/...`, `<dataDir>/aura/patches/...`), the
 * system patch store (`<dataDir>/patches/system`, 7b), and the tests'
 * override root. Any other repo keeps git's check.
 */
export function safeDirectoryArgs(dir: string): string[] {
  const top = resolve(dir);
  const data = process.env['AURA_DATA_DIR'] ?? '/data';
  const override = patchesOverride();
  const roots = [
    join(MOUNT_ROOT_PATH, WORK_DIR_NAME), join(MOUNT_ROOT_PATH, PATCHES_DIR_NAME),
    join(data, APP_WORKSPACES_DIR), join(data, APP_PATCHES_DIR), join(data, SYSTEM_SERIES_DIR),
    ...(override ? [override] : []),
  ];
  return roots.some((r) => top.startsWith(`${resolve(r)}/`)) ? ['-c', `safe.directory=${top}`] : [];
}

function git(cwd: string, args: string[], opts: { timeout?: number; env?: NodeJS.ProcessEnv } = {}): string {
  return execFileSync('git', [...safeDirectoryArgs(cwd), '-C', cwd, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'], timeout: opts.timeout ?? 60_000, env: opts.env ?? GIT_ENV, maxBuffer: 64 * 1024 * 1024,
  }).toString();
}

function tryGit(cwd: string, args: string[]): string | null {
  try { return git(cwd, args).trim() || null; } catch { return null; }
}

/** The last line of a failed git call's stderr, for messages. */
export function gitError(err: unknown): string {
  const e = err as { stderr?: Buffer | string; message?: string };
  const text = (e.stderr ? e.stderr.toString() : '') || e.message || String(err);
  return text.trim().split('\n').filter(Boolean).slice(-3).join(' ');
}

/** `-c user.*` for a commit when git has no identity configured (fresh containers). */
function identityArgs(cwd: string): string[] {
  return tryGit(cwd, ['config', 'user.email'])
    ? []
    : ['-c', 'user.name=Aura', '-c', 'user.email=aura@aura.local'];
}

// ─── series file ────────────────────────────────────────────────────────────

export function parseSeries(text: string): Series {
  let doc: unknown;
  try { doc = parse(text); } catch (err) { throw new SeriesError(`${SERIES_FILE}: ${(err as Error).message}`); }
  const versioned = !!doc && typeof doc === 'object' && 'v' in (doc as object);
  const r = (versioned ? SeriesV2Schema : SeriesSchema).safeParse(doc);
  if (!r.success) {
    throw new SeriesError(`${SERIES_FILE}: ${r.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);
  }
  return r.data;
}

/** The series file text: always v2. */
export function formatSeries(s: Series): string {
  const base: SeriesBase = {
    ...(s.base.repository ? { repository: s.base.repository } : {}),
    commit: s.base.commit,
    ...(s.base.path ? { path: s.base.path } : {}),
    ...(s.base.release ? { release: s.base.release } : {}),
  };
  const target = s.target.kind === 'app'
    ? { kind: 'app', appId: s.target.appId, ...(s.target.scope ? { scope: s.target.scope } : {}) }
    : { kind: 'system' };
  return stringify({
    v: 2, target, base,
    patches: s.patches.map((p) => ({ file: p.file, subject: p.subject, ...(p.sha256 ? { sha256: p.sha256 } : {}), enabled: p.enabled !== false })),
  });
}

/** The series in a patch repo, at `rev` (a commit) or in the work tree. null: no series yet. */
export function readSeries(repoDir: string, rev?: string): Series | null {
  if (rev) {
    const text = tryGitRaw(repoDir, ['show', `${rev}:${SERIES_FILE}`]);
    return text === null ? null : parseSeries(text);
  }
  const p = join(repoDir, SERIES_FILE);
  return existsSync(p) ? parseSeries(readFileSync(p, 'utf-8')) : null;
}

function tryGitRaw(cwd: string, args: string[]): string | null {
  try { return git(cwd, args); } catch { return null; }
}

export type LoadedPatch = SeriesPatch & { content: string; sha256: string; enabled: boolean };

/**
 * The patch files of a series, as text, from the repo at `rev` (or the work
 * tree), each with its sha256. A recorded sha256 that does not match the file
 * is refused: the series was changed outside `saveSeries`.
 */
export function readPatches(repoDir: string, series: Series, rev?: string): LoadedPatch[] {
  return series.patches.map((p) => {
    const content = rev ? tryGitRaw(repoDir, ['show', `${rev}:${p.file}`]) : readFileOr(join(repoDir, p.file));
    if (content === null) throw new SeriesError(`${p.file} is listed in ${SERIES_FILE} but missing${rev ? ` at ${rev.slice(0, 12)}` : ''}`);
    const sha256 = sha256Hex(content);
    if (p.sha256 && p.sha256 !== sha256) throw new SeriesError(`${p.file} does not match its sha256 in ${SERIES_FILE}`);
    return { ...p, content, sha256, enabled: p.enabled !== false };
  });
}

/** A series at `rev` with its patches and digest: what an activation of `rev` binds. */
export function loadSeries(repoDir: string, rev: string): { series: Series; patches: LoadedPatch[]; digest: string } | null {
  const series = readSeries(repoDir, rev);
  if (!series) return null;
  const patches = readPatches(repoDir, series, rev);
  return { series, patches, digest: seriesDigest({ target: series.target, base: series.base, patches }) };
}

/**
 * Validate each patch for `target` (validate.ts); throws a SeriesError naming
 * every refused patch. Returns each patch's result (flags for the approval).
 */
export function assertPatchesValid(target: PatchTarget, patches: Array<Pick<SeriesPatch, 'file'> & { content: string }>): PatchValidation[] {
  const results = patches.map((p) => validatePatch(p.content, { target }));
  const bad = results.flatMap((r, i) => r.refused.map((f) => `${patches[i]!.file}: ${f.message}`));
  if (bad.length) throw new SeriesError(`refused patch content: ${bad.join('; ')}`);
  return results;
}

function readFileOr(p: string): string | null {
  try { return readFileSync(p, 'utf-8'); } catch { return null; }
}

// ─── repositories ───────────────────────────────────────────────────────────

/**
 * `git init -b main` plus one commit of everything in `dir` (honouring its
 * .gitignore). Used for a new app (`aura dev new`) and a new patch repo.
 * A dir that already is a repo is left alone. Returns the commit, or null
 * when the dir already was a repo. `exclude` lines go to `.git/info/exclude`
 * first: an existing app dir also holds its runtime data (PublishFiles
 * `runtimeDataIgnoreLines`), which must never be in that commit.
 */
export function initRepo(dir: string, message: string, exclude: readonly string[] = []): string | null {
  if (existsSync(join(dir, '.git'))) return null;
  mkdirSync(dir, { recursive: true });
  try {
    git(dir, ['init', '-q', '-b', 'main']);
    if (exclude.length) {
      mkdirSync(join(dir, '.git', 'info'), { recursive: true });
      writeFileSync(join(dir, '.git', 'info', 'exclude'), `${readFileOr(join(dir, '.git', 'info', 'exclude')) ?? ''}${exclude.join('\n')}\n`);
    }
    git(dir, ['add', '-A']);
    git(dir, [...identityArgs(dir), 'commit', '-q', '--allow-empty', '-m', message]);
    return git(dir, ['rev-parse', 'HEAD']).trim();
  } catch (err) {
    rmSync(join(dir, '.git'), { recursive: true, force: true });
    throw new SeriesError(`git init in ${dir} failed: ${gitError(err)}`);
  }
}

/**
 * The commit to put a work tree on for `base`, in `repoDir` (a clone that has
 * `base.commit`): the commit itself, or — with `base.path` — a root commit of
 * that subtree. The synthetic commit has fixed metadata, so the same base
 * gives the same hash in every clone.
 */
export function baseCommitIn(repoDir: string, base: SeriesBase): string {
  const commit = tryGit(repoDir, ['rev-parse', '-q', '--verify', `${base.commit}^{commit}`]);
  if (!commit) throw new SeriesError(`base commit ${base.commit.slice(0, 12)} is not in ${base.repository ? withoutUserinfo(base.repository) : repoDir}`);
  if (!base.path) return commit;
  const tree = tryGit(repoDir, ['rev-parse', '-q', '--verify', `${commit}:${base.path}`]);
  if (!tree) throw new SeriesError(`${base.path} does not exist at ${commit.slice(0, 12)}`);
  const fixed = {
    ...GIT_ENV,
    GIT_AUTHOR_NAME: 'Aura', GIT_AUTHOR_EMAIL: 'aura@aura.local', GIT_AUTHOR_DATE: '1970-01-01T00:00:00Z',
    GIT_COMMITTER_NAME: 'Aura', GIT_COMMITTER_EMAIL: 'aura@aura.local', GIT_COMMITTER_DATE: '1970-01-01T00:00:00Z',
  };
  return git(repoDir, ['commit-tree', tree, '-m', `aura base: ${commit}:${base.path}`], { env: fixed }).trim();
}

/**
 * Clone `base.repository` into `dir` (empty or missing) and check out the
 * base, detached. Full history, so `git am --3way` finds the blobs a patch
 * was made against. Returns the local base commit (see baseCommitIn).
 */
export function checkoutBase(dir: string, base: SeriesBase, opts: { timeout?: number } = {}): string {
  if (!base.repository) throw new SeriesError('the base has no repository to clone');
  mkdirSync(dir, { recursive: true });
  try {
    execFileSync('git', ['clone', '-q', '--no-checkout', base.repository, dir],
      { stdio: ['ignore', 'pipe', 'pipe'], timeout: opts.timeout ?? 600_000, env: GIT_ENV });
  } catch (err) {
    throw new SeriesError(`could not clone ${withoutUserinfo(base.repository)}: ${withoutUserinfo(gitError(err))}`);
  }
  // A commit that is on no branch (e.g. only tagged) may need its own fetch.
  if (!tryGit(dir, ['rev-parse', '-q', '--verify', `${base.commit}^{commit}`])) {
    try { git(dir, ['fetch', '-q', 'origin', base.commit], { timeout: opts.timeout ?? 600_000 }); } catch { /* reported below */ }
  }
  const commit = baseCommitIn(dir, base);
  git(dir, ['checkout', '-q', '--detach', commit]);
  return commit;
}

// ─── save and apply ─────────────────────────────────────────────────────────

export interface ExportedPatch { file: string; subject: string; content: string; enabled?: boolean }

/**
 * The commits `baseCommit..HEAD` of `workTree` as patch files, in order
 * (`git format-patch`, without the commit hash or version signature so the
 * same change gives the same file).
 */
export function exportPatches(workTree: string, baseCommit: string): ExportedPatch[] {
  const out = mkdtempSync(join(tmpdir(), 'aura-patches-'));
  try {
    git(workTree, ['format-patch', '-q', '--zero-commit', '--no-signature', '--no-numbered', '-o', out, `${baseCommit}..HEAD`]);
    return readdirSync(out).filter((f) => f.endsWith('.patch')).sort().map((f) => {
      const content = readFileSync(join(out, f), 'utf-8');
      return { file: `${PATCHES_DIR}/${f}`, subject: subjectOf(content) ?? f, content };
    });
  } catch (err) {
    throw new SeriesError(`git format-patch failed: ${gitError(err)}`);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

/** The Subject of a format-patch file, without `[PATCH]`, unfolded. */
function subjectOf(patch: string): string | null {
  const m = /^Subject: (.*(?:\n[ \t].*)*)/m.exec(patch);
  return m ? m[1]!.replace(/\n[ \t]/g, ' ').replace(/^\[PATCH[^\]]*\]\s*/, '').trim() : null;
}

export interface SaveResult {
  /** Patch repo commit holding this series. */
  commit:  string;
  /** false: the series was already saved exactly so; nothing was committed. */
  changed: boolean;
  series:  Series;
}

/**
 * Write `patches` as the series on `base` into the patch repo and commit the
 * patch files and the series file together (one commit = one revision of
 * the customization). Creates the repo on first use. Old patch files not in
 * the new series are removed.
 */
export function saveSeries(repoDir: string, input: { target: PatchTarget; base: SeriesBase; patches: ExportedPatch[]; message: string }): SaveResult {
  assertPatchesValid(input.target, input.patches);
  const series: Series = {
    v: 2, target: input.target, base: input.base,
    patches: input.patches.map(({ file, subject, content, enabled }) => ({ file, subject, sha256: sha256Hex(content), enabled: enabled !== false })),
  };
  mkdirSync(join(repoDir, PATCHES_DIR), { recursive: true });
  const fresh = !existsSync(join(repoDir, '.git'));
  if (fresh) git(repoDir, ['init', '-q', '-b', 'main']);
  for (const f of readdirSync(join(repoDir, PATCHES_DIR))) {
    if (f.endsWith('.patch')) rmSync(join(repoDir, PATCHES_DIR, f));
  }
  for (const p of input.patches) writeFileSync(join(repoDir, p.file), p.content);
  writeFileSync(join(repoDir, SERIES_FILE), formatSeries(series));
  git(repoDir, ['add', '-A', '--', SERIES_FILE, PATCHES_DIR]);
  const staged = tryGitRaw(repoDir, ['diff', '--cached', '--name-only']);
  if (!fresh && !staged?.trim()) {
    return { commit: git(repoDir, ['rev-parse', 'HEAD']).trim(), changed: false, series };
  }
  try {
    git(repoDir, [...identityArgs(repoDir), 'commit', '-q', '-m', input.message]);
  } catch (err) {
    throw new SeriesError(`commit in ${repoDir} failed: ${gitError(err)}`);
  }
  return { commit: git(repoDir, ['rev-parse', 'HEAD']).trim(), changed: true, series };
}

export type ApplyResult =
  | { ok: true; applied: number; head: string }
  | {
      ok: false;
      applied: number;
      /** The first patch that does not apply, 0-based in the series. */
      failed: SeriesPatch & { index: number };
      /** Files with conflicts (three-way merge), when git named them. */
      conflicts: string[];
      message: string;
      /** true: the work tree was left mid-`git am` for repair (`keepConflict`). */
      inProgress: boolean;
    };

/**
 * Apply patches in order onto the work tree's HEAD with `git am --3way`, one
 * commit per patch. Stops at the first patch that does not apply and names
 * it. That patch is backed out (HEAD = the patches before it), unless
 * `keepConflict`: then the work tree stays in the `git am` session with the
 * conflict markers, for someone to fix and `git am --continue`.
 */
export function applySeries(
  workTree: string, patches: Array<SeriesPatch & { content: string }>,
  opts: { keepConflict?: boolean; target?: PatchTarget } = {},
): ApplyResult {
  // Disabled patches stay in the series but are not applied; the rest are validated first.
  const active = patches.map((p, index) => ({ p, index })).filter(({ p }) => p.enabled !== false);
  assertPatchesValid(opts.target ?? { kind: 'app', appId: '' }, active.map(({ p }) => p));
  const dir = mkdtempSync(join(tmpdir(), 'aura-apply-'));
  const id = identityArgs(workTree);
  try {
    for (let n = 0; n < active.length; n++) {
      const { p, index: i } = active[n]!;
      const file = join(dir, basename(p.file));
      writeFileSync(file, p.content);
      try {
        git(workTree, [...id, 'am', '-q', '--3way', '--keep-cr', file]);
      } catch (err) {
        const conflicts = (tryGitRaw(workTree, ['diff', '--name-only', '--diff-filter=U']) ?? '').split('\n').filter(Boolean);
        const message = gitError(err);
        if (!opts.keepConflict) tryGit(workTree, [...id, 'am', '--abort']);
        return { ok: false, applied: n, failed: { ...p, index: i }, conflicts, message, inProgress: !!opts.keepConflict };
      }
    }
    return { ok: true, applied: active.length, head: git(workTree, ['rev-parse', 'HEAD']).trim() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * A fresh tree of `base` + the series at `rev` of the patch repo, in `dir`:
 * what activation installs and an update tries on a new base. On a patch
 * that does not apply, the result names it and the tree is unusable.
 */
export function buildTree(
  dir: string, base: SeriesBase, patches: Array<SeriesPatch & { content: string }>, opts: { target?: PatchTarget } = {},
): ApplyResult & { baseCommit: string } {
  const baseCommit = checkoutBase(dir, base);
  return { ...applySeries(dir, patches, opts), baseCommit };
}
