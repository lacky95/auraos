/**
 * Per-patch validation (D68 "validate before activate", Phase 7 L): reads a
 * `git format-patch` file line by line (nothing is executed or applied) and
 * decides what is refused and what the approval must show. Run on save, on
 * import and before every apply (series.ts); `refusedChanges` runs the path
 * rules again on what the applied patch really changed (apply.ts).
 *
 * Refused: a line that is no part of what git format-patch writes, a path that leaves the tree (`..`, absolute), anything under
 * `.git/`, `.gitmodules` or a gitlink (mode 160000), the series' own files at
 * the tree root, a symlink pointing out of the tree, a file or patch over the
 * limits (a patch over them is not read at all), and for the system target the release trust anchor (D71: keys and
 * verifier are never changed locally).
 * Flagged: binary hunks, mode changes, image inputs (`Dockerfile`, new files
 * under `os/`), dependency manifests and lockfiles.
 */
import type { PatchFinding, PatchLimits, PatchTarget } from './types.js';

export const DEFAULT_PATCH_LIMITS: PatchLimits = { maxFileBytes: 2 * 1024 * 1024, maxPatchBytes: 8 * 1024 * 1024 };

/** Paths of the system tree a local patch never changes (D71 trust anchor). */
export const SYSTEM_TRUST_ANCHORS = ['os/release-keys/', 'os/release-verify.mjs'] as const;

const DEPENDENCY_FILES = new Set(['package.json', 'pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'npm-shrinkwrap.json', 'pnpm-workspace.yaml']);

export interface PatchFile {
  /** Path after the change (before it, for a deletion). */
  path: string;
  /** Path before the change when it differs (rename, copy). */
  from?: string;
  status: 'added' | 'deleted' | 'modified' | 'renamed' | 'copied';
  oldMode?: string;
  newMode?: string;
  binary: boolean;
  /** Bytes of added lines (of a binary patch: the size it names). */
  addedBytes: number;
  /** Added and removed lines. */
  added: number;
  removed: number;
  /** A new or changed symlink's target (mode 120000). */
  symlinkTarget?: string;
}

export interface PatchValidation {
  ok: boolean;
  refused: PatchFinding[];
  flags: PatchFinding[];
  files: PatchFile[];
}

const FILE_MODES = ['100644', '100755', '120000', '160000'];
/** The first line `git format-patch` writes. `git am` reads every other start as another format or not at all. */
const MAIL_START = /^From [0-9a-f]{40,64} Mon Sep 17 00:00:00 2001$/;
/** Lines `git am` or `git apply` take for a part of a diff wherever they stand. */
const DIFF_LINE = /^(?:diff -|--- |\+\+\+ |@@ -|Index: )/;
const HUNK = /^@@ -\d{1,9}(?:,(\d{1,9}))? \+\d{1,9}(?:,(\d{1,9}))? @@(?: [^]*)?$/;
const QUOTED = /^"(?:[^"\\]|\\.)*"$/;

/** A path as git writes it (`"a/x\tb"` with C escapes, or plain); null when git writes none so. */
function gitPath(raw: string): string | null {
  // eslint-disable-next-line no-control-regex
  if (!raw.startsWith('"')) return raw && !/[\x00-\x1f\x7f"\\]/.test(raw) ? raw : null;
  if (!QUOTED.test(raw)) return null;
  const bytes: number[] = [];
  const s = Buffer.from(raw.slice(1, -1), 'utf8');
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== 92) { bytes.push(s[i]!); continue; }
    const octal = /^[0-3][0-7]{2}/.exec(s.toString('latin1', i + 1, i + 4))?.[0];
    if (octal) { bytes.push(parseInt(octal, 8)); i += 3; continue; }
    const c = ({ n: 10, t: 9, r: 13, '"': 34, '\\': 92, a: 7, b: 8, f: 12, v: 11 } as Record<string, number>)[String.fromCharCode(s[++i]!)];
    if (c === undefined) return null;
    bytes.push(c);
  }
  return Buffer.from(bytes).toString('utf8');
}

/** `x` as git writes it with a prefix: `a/x`, or `"a/x"` for a quoted one. */
const prefixed = (prefix: string, raw: string): string => (raw.startsWith('"') ? `"${prefix}${raw.slice(1)}` : `${prefix}${raw}`);
/** The other way round; null without that prefix. */
const unprefixed = (prefix: string, raw: string): string | null =>
  (raw.startsWith(`"${prefix}`) ? `"${raw.slice(prefix.length + 1)}` : raw.startsWith(prefix) ? raw.slice(prefix.length) : null);

/**
 * Read a patch file as `git am` and `git apply` do. Every line must have its
 * place: the mail head and message `git format-patch` writes, then `diff --git`
 * sections whose lines are counted, then git's signature. Whatever has none is
 * a problem, since git would skip it or, worse, apply it (a `---`/`+++` pair
 * without `diff --git`).
 */
function parsePatch(content: string): { files: PatchFile[]; problems: string[] } {
  const lines = content.split('\n');
  const files: PatchFile[] = [];
  const problems: string[] = [];
  let last = lines.length - 1;
  while (last >= 0 && lines[last] === '') last--;
  const problem = (at: number, what: string): void => {
    problems.push(`line ${at + 1}${lines[at] === undefined ? '' : ` (${JSON.stringify(lines[at]!.slice(0, 80))})`}: ${what}`);
  };
  let i = 0;

  // The mail: what is not plain text would be decoded before git reads the diff.
  if (content && !lines[0]!.startsWith('diff --git ')) {
    if (!MAIL_START.test(lines[0]!)) problem(0, 'not the start of a git format-patch file');
    for (i = 1; /^[!-9;-~]+:/.test(lines[i] ?? '');) {
      const at = i;
      let header = lines[i++]!;
      while (/^[ \t]/.test(lines[i] ?? '')) header += lines[i++]!;
      const colon = header.indexOf(':');
      const name = header.slice(0, colon), value = header.slice(colon + 1).trim();
      const plain = { 'content-type': /^text\/plain(?:;\s*charset="?(?:utf-8|us-ascii|iso-8859-\d+)"?)?$/i, 'content-transfer-encoding': /^(?:7bit|8bit)$/i }[name.toLowerCase()];
      if (/^content-/i.test(name) && !plain?.test(value)) problem(at, 'the mail is encoded');
    }
    if (lines[i]) problem(i, 'not a mail header');
    for (; i < lines.length && !lines[i]!.startsWith('diff --git '); i++) {
      if (DIFF_LINE.test(lines[i]!)) problem(i, 'the commit message has a line that git reads as a part of the diff: reword it');
      else if (/^From .*\d\d:\d\d.*\d\d/.test(lines[i]!) || lines[i]!.includes('\0')) problem(i, 'git would end the message here');
    }
  }

  while (i < lines.length) {
    const line = lines[i]!;
    if (line === '') { i++; continue; }
    if (line.startsWith('diff --git ')) { section(); continue; }
    // The signature: `-- ` and git's version.
    if (/^-- ?$/.test(line) && last <= i + 1 && /^[\w.() -]{0,60}$/.test(lines[i + 1] ?? '')) break;
    problem(i++, 'not a part of a git diff');
    while (i < lines.length && !lines[i]!.startsWith('diff --git ')) i++;
  }
  return { files, problems };

  function section(): void {
    const start = i++;
    const bad = (what: string): void => problem(start, what);
    const cur: PatchFile = { path: '', status: 'modified', binary: false, addedBytes: 0, added: 0, removed: 0 };
    files.push(cur);
    const head = new Map<string, string>();
    for (; i < lines.length; i++) {
      const m = /^(old mode|new mode|deleted file mode|new file mode|similarity index|dissimilarity index|rename from|rename to|copy from|copy to|index) ([^]*)$/.exec(lines[i]!);
      if (!m) break;
      if (head.has(m[1]!)) problem(i, 'a header line twice');
      head.set(m[1]!, m[2]!);
    }
    const index = /^[0-9a-f]+\.\.[0-9a-f]+(?: (\d+))?$/.exec(head.get('index') ?? '');
    if (head.has('index') && !index) bad('an unreadable index line');
    const [created, deleted, was, now] = ['new file mode', 'deleted file mode', 'old mode', 'new mode'].map((k) => head.get(k));
    const moved = (['rename', 'copy'] as const).find((k) => head.has(`${k} from`) || head.has(`${k} to`));
    if (moved) cur.status = moved === 'rename' ? 'renamed' : 'copied';
    if (created) cur.status = 'added'; else if (deleted) cur.status = 'deleted';
    cur.oldMode = deleted ?? was ?? (created ? undefined : index?.[1]);
    cur.newMode = created ?? now ?? (deleted ? undefined : index?.[1]);
    if ([created, deleted, moved].filter(Boolean).length > 1 || (was && (created || deleted))) bad('header lines that exclude each other');
    if (!was !== !now || (was && now && was.slice(0, 3) !== now.slice(0, 3))) bad('a change of the kind of file');
    if ([created, deleted, was, now, index?.[1]].some((m) => m !== undefined && !FILE_MODES.includes(m))) bad('a file mode that git does not write');

    // Names, as git writes them: every line that has one must say the same.
    const rest = lines[start]!.slice('diff --git '.length);
    let a = head.get(`${moved} from`), b = head.get(`${moved} to`);
    if (moved && (a === undefined || b === undefined)) bad('a rename without both paths');
    const text = lines[i]?.startsWith('--- ') ? i : -1;
    if (text >= 0) {
      const old = lines[i++]!.slice(4), next = lines[i]?.startsWith('+++ ') ? lines[i++]!.slice(4) : '';
      if ((old === '/dev/null') !== (created !== undefined) || (next === '/dev/null') !== (deleted !== undefined)) bad('/dev/null and the header disagree');
      const name = (raw: string, prefix: string): string | undefined => {
        if (raw === '/dev/null') return undefined;
        // Git ends a name that has a space with a tab.
        const plain = raw.replace(/\t$/, '');
        const n = unprefixed(prefix, plain);
        if (n === null) bad('a path without its prefix');
        return n ?? plain;
      };
      const oldName = name(old, 'a/'), newName = name(next, 'b/');
      if (moved && (oldName !== a || newName !== b)) bad('the paths disagree');
      a ??= oldName; b ??= newName;
    }
    // Neither: a mode, an empty or a binary file. Both halves are the same path.
    if (a === undefined && b === undefined) a = unprefixed('a/', rest.slice(0, (rest.length - 1) / 2)) ?? undefined;
    a ??= b; b ??= a;
    if (a === undefined || b === undefined || rest !== `${prefixed('a/', a)} ${prefixed('b/', b)}` || (!moved && a !== b)) bad('the paths disagree');
    const [before, after] = [a, b].map((raw) => {
      const p = raw === undefined ? '' : gitPath(raw);
      if (p === null) bad('an unreadable path');
      return p ?? raw!;
    });
    cur.path = after!;
    if (before !== after) cur.from = before!;

    // The content.
    const link = cur.newMode === '120000';
    if (text >= 0) {
      if (!lines[i]?.startsWith('@@ ')) bad('no hunk');
      const kept: string[] = [];
      while (lines[i]?.startsWith('@@ ')) hunk(cur, kept);
      if (link) { if (kept.length === 1) cur.symlinkTarget = kept[0]!; else bad('a symlink with more than one line'); }
    } else if (/^Binary files [^]* differ$/.test(lines[i] ?? '')) { cur.binary = true; i++; } else if (lines[i] === 'GIT binary patch') {
      cur.binary = true; i++;
      for (let block = 0; block < 2; block++) {
        const size = /^(literal|delta) (\d{1,12})$/.exec(lines[i] ?? '');
        if (!size) { if (!block) problem(i, 'an unreadable binary patch'); break; }
        if (!block) cur.addedBytes = Number(size[2]);
        for (i++; /^[A-Za-z][0-9A-Za-z!#$%&()*+;<=>?@^_`{|}~-]{5,65}$/.test(lines[i] ?? '');) i++;
        if (lines[i] !== '') { problem(i, 'an unreadable binary patch'); break; }
        i++;
      }
    }
    if (text >= 0 || cur.binary) {
      if (link && cur.binary) bad('a symlink as binary content');
      // Without it git takes the kind of file from the tree, where a symlink can be.
      if (!index || !(cur.oldMode ?? cur.newMode)) bad('no index line with the kind of file');
    } else if (!moved && !created && !deleted && !was) bad('a file without a change');
  }

  /** One hunk, by its line counts, as git reads it. `kept`: the lines of the file after it. */
  function hunk(cur: PatchFile, kept: string[]): void {
    const at = i++;
    const m = HUNK.exec(lines[at]!);
    let old = Number(m?.[1] ?? 1), next = Number(m?.[2] ?? 1);
    if (!m || !(old || next)) { problem(at, 'an unreadable hunk'); return; }
    while (old > 0 || next > 0) {
      const l = lines[i];
      const kind = l === '' ? ' ' : l?.[0];
      if (l === undefined || !kind || !' +-\\'.includes(kind) || (kind !== '+' && kind !== '\\' && !old) || (kind !== '-' && kind !== '\\' && !next)) {
        problem(at, 'a hunk with other lines than it says'); return;
      }
      i++;
      if (kind === '\\') continue;
      if (kind !== '+') old--;
      if (kind !== '-') { next--; kept.push(l.slice(1)); }
      if (kind === '+') { cur.added++; cur.addedBytes += Buffer.byteLength(l, 'utf8'); } else if (kind === '-') cur.removed++;
    }
    if (lines[i]?.startsWith('\\ ')) i++;
  }
}

/** The files a patch touches, from its diff headers. */
export const patchFiles = (content: string): PatchFile[] => parsePatch(content).files;

/** All paths a series touches (both sides of renames), sorted, for component mapping (7b V). */
export function touchedPaths(patches: Array<{ content: string }>): string[] {
  const out = new Set<string>();
  for (const p of patches) for (const f of patchFiles(p.content)) { out.add(f.path); if (f.from) out.add(f.from); }
  return [...out].sort();
}

function pathProblem(p: string): PatchFinding['code'] | null {
  if (!p) return 'unreadable';
  if (p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p)) return 'absolute-path';
  const parts = p.split('/');
  if (parts.includes('..')) return 'path-escape';
  // U+FFFD: bytes that are no UTF-8, so the name shown is not the name written.
  if (parts.some((s) => s === '' || s === '.') || /[\0\ufffd]/.test(p)) return 'unreadable';
  if (parts.some((s) => s.toLowerCase() === '.git')) return 'git-internal';
  if (parts[parts.length - 1] === '.gitmodules') return 'submodule';
  if (p === 'aura-patches.yaml' || p === 'aura-patches.json' || parts[0] === 'patches' && parts.length > 1 && p.endsWith('.patch')) return 'series-file';
  return null;
}

const PROBLEM_TEXT: Partial<Record<PatchFinding['code'], string>> = {
  'absolute-path': 'an absolute path', 'path-escape': 'a path that leaves the tree', 'git-internal': 'git internals',
  submodule: 'submodules', 'series-file': 'the patch series itself', unreadable: 'an unreadable path',
};

/** Why a patch for `target` may not change `p`. */
function refusedPath(p: string, target: PatchTarget): PatchFinding[] {
  const out: PatchFinding[] = [];
  const problem = pathProblem(p);
  if (problem) out.push({ severity: 'refuse', code: problem, message: `${p}: changes ${PROBLEM_TEXT[problem] ?? problem}`, path: p });
  if (target.kind === 'system' && SYSTEM_TRUST_ANCHORS.some((a) => p === a || `${p}/` === a || (a.endsWith('/') && p.startsWith(a)))) {
    out.push({ severity: 'refuse', code: 'trust-anchor', message: `${p}: the release trust anchor is never changed by a local patch (D71)`, path: p });
  }
  return out;
}

/** Why the symlink `path` may not point to `to`. `..` after a name is refused: the name can be a symlink itself. */
function refusedLink(path: string, to: string): PatchFinding[] {
  const parts = to.split('/').filter((s) => s && s !== '.');
  const down = parts.findIndex((s) => s !== '..');
  const up = down < 0 ? parts.length : down;
  const out = to.startsWith('/') || up > path.split('/').length - 1 || parts.includes('..', up);
  return out ? [{ severity: 'refuse', code: 'symlink-escape', message: `${path}: a symlink to ${to}, outside the tree`, path }] : [];
}

/** A file a commit changed, from the commit itself: its mode after it (`000000`: deleted), and where a symlink points. */
export interface ChangedFile { path: string; mode: string; link?: string }

/**
 * The same rules on what a patch really changed. `git am --3way` puts a change
 * into another file than the patch names when it takes that one for the renamed
 * original, and a rename moves a symlink without showing it. `named`: a file
 * the patch does not name is refused as well (what was approved and which
 * components it touches is read from the patch).
 */
export function refusedChanges(content: string, changes: ChangedFile[], ctx: { target: PatchTarget; named?: boolean }): PatchFinding[] {
  const names = new Set(ctx.named ? touchedPaths([{ content }]) : []);
  return changes.flatMap((c) => [
    ...refusedPath(c.path, ctx.target),
    ...(c.mode === '160000' ? [{ severity: 'refuse' as const, code: 'submodule' as const, message: `${c.path}: a gitlink (submodule)`, path: c.path }] : []),
    ...(c.link !== undefined ? refusedLink(c.path, c.link) : []),
    ...(ctx.named && !names.has(c.path) ? [{ severity: 'refuse' as const, code: 'unreadable' as const, message: `${c.path}: changed by a patch that does not name it (it was renamed since: rebase the patch)`, path: c.path }] : []),
  ]);
}

/**
 * Validate one patch file for `target`. Never throws; a patch with a line this
 * parser has no place for is refused, so git reads nothing it did not read.
 */
export function validatePatch(content: string, ctx: { target: PatchTarget; limits?: Partial<PatchLimits> }): PatchValidation {
  const limits = { ...DEFAULT_PATCH_LIMITS, ...ctx.limits };
  const refused: PatchFinding[] = [];
  const flags: PatchFinding[] = [];
  const refuse = (code: PatchFinding['code'], message: string, path?: string) => refused.push({ severity: 'refuse', code, message, ...(path ? { path } : {}) });
  const flag = (code: PatchFinding['code'], message: string, path?: string) => flags.push({ severity: 'flag', code, message, ...(path ? { path } : {}) });

  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > limits.maxPatchBytes) {
    refuse('patch-too-large', `the patch is ${bytes} bytes (limit ${limits.maxPatchBytes})`);
    return { ok: false, refused, flags, files: [] };
  }
  const { files, problems } = parsePatch(content);
  for (const p of problems.slice(0, 3)) refuse('unreadable', `not a patch git format-patch writes: ${p}`);
  for (const f of files) {
    for (const p of [f.path, ...(f.from !== undefined ? [f.from] : [])]) refused.push(...refusedPath(p, ctx.target));
    if (f.newMode === '160000' || f.oldMode === '160000') refuse('submodule', `${f.path}: a gitlink (submodule)`, f.path);
    if (f.symlinkTarget !== undefined) refused.push(...refusedLink(f.path, f.symlinkTarget));
    if (f.addedBytes > limits.maxFileBytes) refuse('file-too-large', `${f.path}: ${f.addedBytes} bytes added (limit ${limits.maxFileBytes})`, f.path);
    if (f.binary) flag('binary', `${f.path}: binary content (not shown as text)`, f.path);
    if (f.oldMode && f.newMode && f.oldMode !== f.newMode && f.status !== 'added') flag('mode-change', `${f.path}: mode ${f.oldMode} → ${f.newMode}`, f.path);
    else if (f.status === 'added' && f.newMode === '100755') flag('mode-change', `${f.path}: a new executable file`, f.path);
    const base = f.path.split('/').pop()!;
    if (f.path === 'Dockerfile' || /^Dockerfile\./.test(f.path) || (f.status === 'added' && f.path.startsWith('os/'))) {
      flag('image-file', `${f.path}: changes what the image is built from`, f.path);
    }
    if (DEPENDENCY_FILES.has(base)) flag('dependencies', `${f.path}: changes dependencies`, f.path);
  }
  return { ok: refused.length === 0, refused, flags, files };
}
