/**
 * A persistent step journal for one-shot data migrations (D116 M2/M4, plan
 * §11 + N16): an ordered list of steps, each recorded with its state before
 * and after, so an interrupted run resumes deterministically and a completed
 * one can be rolled back exactly until it is finalized.
 *
 *   <dir>/<id>.json   { v, kind, id, planDigest, state, steps[] }   root 0600 in a 0700 dir
 *
 * Every state change is written before and after the step's effect (temp file
 * + fsync + rename + directory fsync): a crash leaves the previous or the next
 * journal, never half of one.
 *
 * The contract a step implements (`StepDef`):
 *   - `capture()` reads the step's pre-state (plain JSON). It runs once; the
 *     journal keeps it, so a resume and a rollback see the state from before
 *     the FIRST attempt, never one a crash left half-changed.
 *   - `apply(pre)` makes the change and returns its post-state. It must be
 *     idempotent given `pre`: a step found `applying` after a crash is applied
 *     again (e.g. a rename whose source is gone and whose target exists is
 *     done).
 *   - `revert(pre, post?)` restores `pre`, also idempotent; `post` is absent
 *     when the crash came before the step recorded it.
 *   - `verify(post)` (optional) re-checks a step after it applied; false fails
 *     the run, which stops there (the caller rolls back or repairs).
 *
 * No step is run twice once `applied`; a `planDigest` other than the journal's
 * refuses to resume (the plan changed: a new dry-run and approval first).
 * Plain data only: nothing here knows what a step does (D36: one journal
 * mechanism, the migration owns its steps; the owning modules own their state).
 */
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, writeSync, chmodSync } from 'node:fs';
import { join } from 'node:path';

export type JournalStepState = 'pending' | 'applying' | 'applied' | 'reverting' | 'reverted' | 'failed';
export type JournalState = 'running' | 'applied' | 'failed' | 'rolling-back' | 'rolled-back' | 'finalized';

export interface JournalStep {
  id: string;
  state: JournalStepState;
  pre?: unknown;
  post?: unknown;
  at?: string;
  error?: string;
}

export interface StepJournalFile {
  v: 1;
  /** What migrates (e.g. `user-id`). */
  kind: string;
  id: string;
  /** The approved dry-run report's digest this run executes. */
  planDigest: string;
  createdAt: string;
  state: JournalState;
  steps: JournalStep[];
}

export interface StepDef {
  id: string;
  capture(): Promise<unknown>;
  apply(pre: unknown): Promise<unknown>;
  revert(pre: unknown, post: unknown | undefined): Promise<void>;
  verify?(post: unknown): Promise<boolean>;
}

export class StepJournalError extends Error {
  constructor(readonly code: 'plan-changed' | 'steps-changed' | 'state' | 'step-failed' | 'invalid', message: string) {
    super(message);
    this.name = 'StepJournalError';
  }
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function writeAtomic(path: string, dir: string, data: string): void {
  const tmp = `${path}.tmp-${process.pid}`;
  const fd = openSync(tmp, 'w', 0o600);
  try { writeSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, path);
  const d = openSync(dir, 'r');
  try { fsyncSync(d); } finally { closeSync(d); }
}

export class StepJournal {
  private constructor(private readonly dir: string, private file: StepJournalFile, private readonly now: () => number) {}

  /** A new journal for `steps` (ids in order), state `running`, every step `pending`. Refuses an existing id. */
  static create(dir: string, o: { kind: string; id: string; planDigest: string; steps: string[] }, now: () => number = Date.now): StepJournal {
    if (!ID.test(o.kind) || !ID.test(o.id) || !o.planDigest) throw new StepJournalError('invalid', 'a journal needs a kind, an id and a plan digest');
    if (new Set(o.steps).size !== o.steps.length || o.steps.some((s) => !ID.test(s))) throw new StepJournalError('invalid', 'step ids must be unique and plain');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    if (readdirSync(dir).includes(`${o.id}.json`)) throw new StepJournalError('state', `journal ${o.id} exists: resume it`);
    const j = new StepJournal(dir, {
      v: 1, kind: o.kind, id: o.id, planDigest: o.planDigest, createdAt: new Date(now()).toISOString(), state: 'running',
      steps: o.steps.map((id) => ({ id, state: 'pending' as const })),
    }, now);
    j.save();
    return j;
  }

  static open(dir: string, id: string, now: () => number = Date.now): StepJournal {
    if (!ID.test(id)) throw new StepJournalError('invalid', `not a journal id: ${id}`);
    const f = JSON.parse(readFileSync(join(dir, `${id}.json`), 'utf-8')) as StepJournalFile;
    if (f?.v !== 1 || f.id !== id || !Array.isArray(f.steps)) throw new StepJournalError('invalid', `journal ${id} is not readable`);
    return new StepJournal(dir, f, now);
  }

  /** The journals of `kind` in `dir` (newest first), for a boot to find an unfinished one. */
  static list(dir: string, kind: string): StepJournalFile[] {
    let names: string[];
    try { names = readdirSync(dir); } catch { return []; }
    const out: StepJournalFile[] = [];
    for (const n of names) {
      const m = /^(.+)\.json$/.exec(n);
      if (!m) continue;
      try { const j = StepJournal.open(dir, m[1]!).view(); if (j.kind === kind) out.push(j); } catch { /* not a journal */ }
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** A copy of the journal (plain data). */
  view(): StepJournalFile {
    return JSON.parse(JSON.stringify(this.file)) as StepJournalFile;
  }

  private save(): void {
    writeAtomic(join(this.dir, `${this.file.id}.json`), this.dir, `${JSON.stringify(this.file, null, 1)}\n`);
  }

  private stamp(s: JournalStep, state: JournalStepState, extra: Partial<JournalStep> = {}): void {
    Object.assign(s, extra, { state, at: new Date(this.now()).toISOString() });
    if (state !== 'failed') delete s.error;
    this.save();
  }

  private match(defs: readonly StepDef[]): Map<string, StepDef> {
    const ids = this.file.steps.map((s) => s.id);
    if (defs.length !== ids.length || defs.some((d, i) => d.id !== ids[i])) {
      throw new StepJournalError('steps-changed', `the steps differ from journal ${this.file.id}'s (${ids.join(', ')})`);
    }
    return new Map(defs.map((d) => [d.id, d]));
  }

  /**
   * Runs (or resumes) every step not yet applied, in order. A failure marks
   * the step and the journal `failed` and stops; nothing after it runs.
   */
  async run(planDigest: string, defs: readonly StepDef[]): Promise<StepJournalFile> {
    if (planDigest !== this.file.planDigest) throw new StepJournalError('plan-changed', `journal ${this.file.id} executes another plan: a new dry run and approval first`);
    if (!['running', 'failed'].includes(this.file.state)) throw new StepJournalError('state', `journal ${this.file.id} is ${this.file.state}`);
    const byId = this.match(defs);
    this.file.state = 'running';
    this.save();
    for (const s of this.file.steps) {
      if (s.state === 'applied') continue;
      if (s.state === 'reverting' || s.state === 'reverted') throw new StepJournalError('state', `step ${s.id} is ${s.state}: finish the rollback`);
      const d = byId.get(s.id)!;
      try {
        if (!('pre' in s)) this.stamp(s, 'pending', { pre: await d.capture() });
        this.stamp(s, 'applying');
        const post = await d.apply(s.pre);
        if (d.verify && !(await d.verify(post))) throw new Error('verification failed after apply');
        this.stamp(s, 'applied', { post });
      } catch (err) {
        this.stamp(s, 'failed', { error: (err as Error).message });
        this.file.state = 'failed';
        this.save();
        throw new StepJournalError('step-failed', `step ${s.id} failed: ${(err as Error).message}`);
      }
    }
    this.file.state = 'applied';
    this.save();
    return this.view();
  }

  /**
   * Reverts every step that started (applied, applying, failed, reverting),
   * newest first, back to its recorded pre-state. Resumable like `run`.
   * Refused once finalized.
   */
  async rollback(defs: readonly StepDef[]): Promise<StepJournalFile> {
    if (this.file.state === 'finalized') throw new StepJournalError('state', `journal ${this.file.id} is finalized: rollback is a restore from backup`);
    const byId = this.match(defs);
    this.file.state = 'rolling-back';
    this.save();
    for (const s of [...this.file.steps].reverse()) {
      if (s.state === 'pending' || s.state === 'reverted' || !('pre' in s)) continue;
      this.stamp(s, 'reverting');
      await byId.get(s.id)!.revert(s.pre, s.post);
      this.stamp(s, 'reverted');
    }
    this.file.state = 'rolled-back';
    this.save();
    return this.view();
  }

  /** Ends the rollback window (an explicit, confirmed step of the caller); the journal stays as the record. */
  finalize(): StepJournalFile {
    if (this.file.state !== 'applied') throw new StepJournalError('state', `only an applied journal is finalized (${this.file.id} is ${this.file.state})`);
    this.file.state = 'finalized';
    this.save();
    return this.view();
  }
}
