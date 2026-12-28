/**
 * Applying patches in order with `git am --3way` (Phase 7b). PORTABLE (see
 * `seriesFile.ts`): node builtins and types only, so the kernel
 * (`series.ts` `applySeries`) and the release builder's series step
 * (`os/release/series-slot.mjs`) run the same code. It validates nothing
 * itself: the callers run `validatePatch` on every enabled patch first and
 * pass `check` for what the patch then really changed.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { ApplyResult, SeriesPatch } from './types.js';
import type { ChangedFile } from './validate.js';

export interface AmOptions {
  /** Leave the work tree mid-`git am` at a conflict, for repair. */
  keepConflict?: boolean;
  /** Extra args before `-C <dir>` (e.g. `-c safe.directory=<dir>`). */
  gitArgs?: string[];
  env?: NodeJS.ProcessEnv;
  timeout?: number;
  /** Why what a patch changed is refused (validate.ts `refusedChanges`), or null. The patch is then backed out. */
  check?: (content: string, changes: ChangedFile[]) => string | null;
}

/** What `to` changed since `from`, by git's own list. `run`: git in that repository. Two git processes, however many links there are. */
export function changedFiles(run: (args: string[], input?: string) => Buffer, from: string, to: string): ChangedFile[] {
  const out: Array<ChangedFile & { id: string }> = [];
  const raw = run(['diff-tree', '-r', '-z', '--raw', '--no-renames', '--no-abbrev', from, to]).toString().split('\0');
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const [, mode = '', , id = ''] = raw[i]!.split(' ');
    out.push({ path: raw[i + 1]!, mode, id });
  }
  const links = new Map(out.filter((f) => f.mode === '120000').map((f) => [f.id, '']));
  if (links.size) {
    const blobs = run(['cat-file', '--batch'], [...links.keys(), ''].join('\n'));
    let at = 0;
    for (const id of links.keys()) {
      const end = blobs.indexOf(10, at);
      const [name, type, size] = blobs.toString('latin1', at, end).split(' ');
      if (name !== id || type !== 'blob') throw new Error(`git has no content for ${id}`);
      links.set(id, blobs.toString('utf8', end + 1, at = end + 1 + Number(size)));
      at++;
    }
  }
  return out.map(({ id, ...f }) => (f.mode === '120000' ? { ...f, link: links.get(id)! } : f));
}

const BASE_ENV = (): NodeJS.ProcessEnv => ({ ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' });

function lastLines(err: unknown): string {
  const e = err as { stderr?: Buffer | string; message?: string };
  const text = (e.stderr ? e.stderr.toString() : '') || e.message || String(err);
  return text.trim().split('\n').filter(Boolean).slice(-3).join(' ');
}

/**
 * Apply the ENABLED patches onto the work tree's HEAD, one commit each.
 * Stops at the first patch that does not apply and names it (0-based index
 * in the full list); it is backed out unless `keepConflict`.
 */
export function amApply(workTree: string, patches: Array<SeriesPatch & { content: string }>, opts: AmOptions = {}): ApplyResult {
  const env = opts.env ?? BASE_ENV();
  const bytes = (args: string[], input = ''): Buffer => execFileSync('git', [...(opts.gitArgs ?? []), '-C', workTree, ...args], {
    input, stdio: ['pipe', 'pipe', 'pipe'], timeout: opts.timeout ?? 120_000, env, maxBuffer: 64 * 1024 * 1024,
  });
  const run = (args: string[]): string => bytes(args).toString();
  const tryRun = (args: string[]): string | null => { try { return run(args); } catch { return null; } };
  const id = tryRun(['config', 'user.email'])?.trim() ? [] : ['-c', 'user.name=Aura', '-c', 'user.email=aura@aura.local'];
  const active = patches.map((p, index) => ({ p, index })).filter(({ p }) => p.enabled !== false);
  const dir = mkdtempSync(join(tmpdir(), 'aura-apply-'));
  try {
    for (let n = 0; n < active.length; n++) {
      const { p, index } = active[n]!;
      const file = join(dir, basename(p.file));
      writeFileSync(file, p.content);
      const before = run(['rev-parse', 'HEAD']).trim();
      try {
        run([...id, 'am', '-q', '--3way', '--keep-cr', file]);
      } catch (err) {
        const conflicts = (tryRun(['diff', '--name-only', '--diff-filter=U']) ?? '').split('\n').filter(Boolean);
        const message = lastLines(err);
        if (!opts.keepConflict) tryRun([...id, 'am', '--abort']);
        const { content: _c, ...meta } = p;
        return { ok: false, applied: n, failed: { ...meta, index }, conflicts, message, inProgress: !!opts.keepConflict };
      }
      // The tree has the change already: git says so, succeeds and makes no commit.
      if (run(['rev-parse', 'HEAD']).trim() === before) continue;
      const refused = opts.check?.(p.content, changedFiles(bytes, before, 'HEAD'));
      if (refused) {
        run(['reset', '-q', '--hard', before]);
        const { content: _c, ...meta } = p;
        return { ok: false, applied: n, failed: { ...meta, index }, conflicts: [], message: refused, inProgress: false };
      }
    }
    return { ok: true, applied: active.length, head: run(['rev-parse', 'HEAD']).trim() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
