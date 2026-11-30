/**
 * The container runtime's side of the D-4 migration acceptance (D121 O11, OQ-11 (a), OQ-13 (a)): reads the
 * switch journal mirror and the acceptance report that `os/release/migrate-d121.mjs` wrote onto this
 * installation's data volume, and writes the owner's acceptance record there — the one input the switch
 * job's `finalize` takes. The kernel route authorizes (D124 `runtime.migration.accept`, fresh
 * authentication) and audits; this file only checks and records.
 *
 *   <data>/aura/runtime/migration-d121/<id>.json            the journal mirror (StepJournalFile)
 *   <data>/aura/runtime/migration-d121/<id>.report.json     the acceptance report
 *   <data>/aura/runtime/migration-d121/<id>.accepted.json   the acceptance record (0600, written here once)
 */
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import {
  AMBIGUOUS_DECISIONS, RUNTIME_OWNERSHIP_PERMISSIONS, runtimeOwnershipDigest,
  type RuntimeMigrationAcceptance, type RuntimeMigrationAcceptRequest, type RuntimeMigrationReport, type RuntimeMigrationStatus, type OwnershipGuardState,
} from '../ownership.js';

export const MIGRATION_DIR = 'aura/runtime/migration-d121';
const JOURNAL_ID = /^d121-[0-9a-f]{12}$/;

export class MigrationAcceptError extends Error {
  constructor(readonly code: 'runtime-migration-unknown' | 'runtime-migration-not-ready' | 'runtime-migration-report-changed'
    | 'runtime-migration-decisions' | 'runtime-migration-accepted' | 'runtime-migration-guard', message: string) {
    super(message);
    this.name = 'MigrationAcceptError';
  }
}

interface JournalMirror { id: string; kind: string; state: string; planDigest: string; steps: Array<{ id: string; state: string }> }

const readJson = <T>(f: string): T | null => { try { return JSON.parse(readFileSync(f, 'utf-8')) as T; } catch { return null; } };

/** A report whose digest recomputes over its own content (the bytes the owner saw), else null. */
export function verifiedReport(r: RuntimeMigrationReport | null): RuntimeMigrationReport | null {
  if (!r || r.v !== 1 || typeof r.reportDigest !== 'string') return null;
  const { reportDigest, ...body } = r;
  return runtimeOwnershipDigest(body) === reportDigest ? r : null;
}

export function migrationStatus(dataDir: string): RuntimeMigrationStatus[] {
  const dir = join(dataDir, MIGRATION_DIR);
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return []; }
  const out: RuntimeMigrationStatus[] = [];
  for (const n of names.sort()) {
    const m = /^(d121-[0-9a-f]{12})\.json$/.exec(n);
    if (!m) continue;
    const j = readJson<JournalMirror>(join(dir, n));
    if (!j || j.id !== m[1] || j.kind !== 'd121-switch') continue;
    out.push({
      journalId: j.id, state: j.state, planDigest: j.planDigest, steps: (j.steps ?? []).map((s) => `${s.id}=${s.state}`),
      report: readJson<RuntimeMigrationReport>(join(dir, `${j.id}.report.json`)),
      acceptance: readJson<RuntimeMigrationAcceptance>(join(dir, `${j.id}.accepted.json`)),
    });
  }
  return out;
}

/**
 * Records the owner's acceptance of exactly `req.reportDigest` (never inferred): the journal mirror is
 * `applied`, the report recomputes to that digest and names this journal and plan, every check passed,
 * the runtime guard is `ok` now, and every ambiguous item carries a decision (`adopt` | `manual-removal`).
 * The same report accepted again returns the existing record (`again: true`); another one is refused.
 */
export function acceptMigration(dataDir: string, req: RuntimeMigrationAcceptRequest, deps: { guard: OwnershipGuardState; now?: () => number }): RuntimeMigrationAcceptance & { again?: boolean } {
  if (!JOURNAL_ID.test(req.journalId)) throw new MigrationAcceptError('runtime-migration-unknown', `not a migration id: ${req.journalId}`);
  const st = migrationStatus(dataDir).find((s) => s.journalId === req.journalId);
  if (!st) throw new MigrationAcceptError('runtime-migration-unknown', `no switch journal ${req.journalId} on this installation`);
  if (st.acceptance) {
    if (st.acceptance.reportDigest === req.reportDigest) return { ...st.acceptance, again: true };
    throw new MigrationAcceptError('runtime-migration-accepted', `migration ${req.journalId} is already accepted (report ${st.acceptance.reportDigest.slice(0, 12)})`);
  }
  if (st.state !== 'applied') throw new MigrationAcceptError('runtime-migration-not-ready', `migration ${req.journalId} is ${st.state}, not applied`);
  const rep = verifiedReport(st.report);
  if (!rep || rep.reportDigest !== req.reportDigest || rep.journalId !== req.journalId || rep.planDigest !== st.planDigest) {
    throw new MigrationAcceptError('runtime-migration-report-changed', 'the acceptance report is not the one you reviewed (or it does not verify): run the report again and review it');
  }
  const failed = rep.checks.filter((c) => !c.ok);
  if (!rep.ok || failed.length) throw new MigrationAcceptError('runtime-migration-not-ready', `the report has failed checks: ${failed.map((c) => c.id).join(', ') || 'ok=false'}`);
  if (deps.guard !== 'ok') throw new MigrationAcceptError('runtime-migration-guard', `the runtime guard is ${deps.guard}: no acceptance until it is resolved`);
  const refs = rep.ambiguous.map((a) => a.ref).sort();
  const given = Object.keys(req.decisions ?? {}).sort();
  const bad = given.filter((r) => !refs.includes(r) || !(AMBIGUOUS_DECISIONS as readonly string[]).includes(req.decisions[r]!));
  const missing = refs.filter((r) => !given.includes(r));
  if (bad.length || missing.length) {
    throw new MigrationAcceptError('runtime-migration-decisions', `every ambiguous resource needs a decision (adopt | manual-removal)${missing.length ? `; missing: ${missing.join(', ')}` : ''}${bad.length ? `; invalid: ${bad.join(', ')}` : ''}`);
  }
  const rec: RuntimeMigrationAcceptance = {
    v: 1, journalId: req.journalId, planDigest: st.planDigest, reportDigest: rep.reportDigest,
    acceptedAt: new Date(deps.now ? deps.now() : Date.now()).toISOString(), actor: req.actor,
    permission: RUNTIME_OWNERSHIP_PERMISSIONS.migrationAccept, decisions: Object.fromEntries(refs.map((r) => [r, req.decisions[r]!])),
  };
  const dir = join(dataDir, MIGRATION_DIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${req.journalId}.accepted.json`);
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = openSync(tmp, 'w', 0o600);
  try { writeSync(fd, `${JSON.stringify(rec, null, 1)}\n`); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, file);
  const d = openSync(dir, 'r');
  try { fsyncSync(d); } finally { closeSync(d); }
  return rec;
}
