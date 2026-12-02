/**
 * D117 R4 (owner: runAs sealing; D124): the read-only seal report of every installation.
 *
 *   GET /api/admin/apps/execution-seal       (`aura admin apps execution-seal report [-o json]`)
 *
 * The operation is `app.execution-seal.report` (D124: its stable future permission id; Owner-only in the
 * alpha). An owner view at `session` through the one owner boundary (route manifest `ownerManages` +
 * `ownerAction`, `admin.read`): the kernel's seal migration as a dry run (AppCatalog
 * `executionSealReport`), so the report and the boot migration judge every record the same way.
 * Nothing is written, sealed or audited as a change.
 */
import * as core from '@aura/core';
import { ownerAction, type OwnerActor } from './approvals/admin.ts';
import { json } from './approvals/service.ts';

type Ctx = Parameters<typeof ownerAction>[0];

/** D124: the stable id of this owner operation (a delegatable permission from the beta on). */
export const EXECUTION_SEAL_REPORT_PERMISSION = 'app.execution-seal.report';

/**
 * One installation's seal, in the owner's words:
 *   sealed          the seal verifies: starts as recorded
 *   unsealed        no seal yet: an explicit valid identity the next boot migration seals (`to-seal`;
 *                   a built-in system app: its shipped `systemIdentity`), or one it never seals (`legacy`
 *                   no runAs, `ambiguous` root without approval, a built-in app that declares nothing:
 *                   `undeclared`, or would change root -> app: `conflicting`)
 *   tampered | replayed | unreadable   a seal that does not verify
 * Built-in system apps also show their release's declaration (`declared`) and, when it differs from
 * the recorded identity, `transition: identity-transition-required` (owner 2026-12-02 §1: the recorded
 * identity stays; the owner's run-as is the transition).
 */
export type ExecutionSealState = 'sealed' | 'unsealed' | 'tampered' | 'replayed' | 'unreadable';

export interface ExecutionSealReportRow {
  appId: string;
  installationId: string;
  runAs: string | null;
  seal: ExecutionSealState;
  /** The inventory's own state (sealed, to-seal, ambiguous, legacy, refused). */
  inventory: core.ExecutionMigrationRow['state'];
  problem?: core.ExecutionMigrationRow['problem'];
  /** Whether a start is refused today (D105 `app-identity-unsealed`) until the owner's run-as. */
  startRefused: boolean;
  /** The recovery for a refused row (or the transition of a differing declaration). */
  hint?: string;
  /** A built-in system app: its release's `systemIdentity.runAs` (null: none). */
  declared?: core.ExecutionMigrationRow['declared'];
  transition?: core.ExecutionMigrationRow['transition'];
}

export interface ExecutionSealReport {
  rows: ExecutionSealReportRow[];
  summary: Record<ExecutionSealState | 'identity-transition-required', number>;
}

const SEAL_PROBLEMS = new Set(['tampered', 'replayed', 'unreadable']);

/** The report of the migration's dry-run rows (pure). */
export function executionSealReport(rows: readonly core.ExecutionMigrationRow[]): ExecutionSealReport {
  const summary: ExecutionSealReport['summary'] = { sealed: 0, unsealed: 0, tampered: 0, replayed: 0, unreadable: 0, 'identity-transition-required': 0 };
  const out = rows.map((r): ExecutionSealReportRow => {
    const seal: ExecutionSealState = r.state === 'sealed' ? 'sealed'
      : r.state === 'refused' && r.problem && SEAL_PROBLEMS.has(r.problem) ? r.problem as ExecutionSealState
        : 'unsealed';
    summary[seal] += 1;
    if (r.transition) summary['identity-transition-required'] += 1;
    const startRefused = seal !== 'sealed';
    const hint = startRefused
      ? r.state === 'to-seal' ? 'sealed at the next start of AuraOS (boot migration)' : `aura admin apps run-as ${r.appId} app|root`
      : r.transition ? `the release declares ${r.declared ?? 'no identity'}; ${r.runAs ?? '-'} stays sealed (the owner changes it: aura admin apps run-as ${r.appId} app|root)` : undefined;
    return {
      appId: r.appId, installationId: r.installationId, runAs: r.runAs, seal, inventory: r.state,
      ...(r.problem ? { problem: r.problem } : {}),
      ...(r.declared !== undefined ? { declared: r.declared } : {}),
      ...(r.transition ? { transition: r.transition } : {}),
      startRefused,
      ...(hint ? { hint } : {}),
    };
  }).sort((a, b) => a.appId.localeCompare(b.appId) || a.installationId.localeCompare(b.installationId));
  return { rows: out, summary };
}

export interface ExecutionSealReportDeps {
  ownerAction(ctx: Ctx, req: Parameters<typeof ownerAction>[1]): Promise<OwnerActor | Response>;
  rows(): Promise<core.ExecutionMigrationRow[] | null>;
}

export function liveExecutionSealReportDeps(): ExecutionSealReportDeps {
  return {
    ownerAction: (ctx, req) => ownerAction(ctx, req),
    rows: () => core.getAppManager().catalog.executionSealReport(),
  };
}

export async function getExecutionSealReport(ctx: Ctx, deps: ExecutionSealReportDeps = liveExecutionSealReportDeps()): Promise<Response> {
  const actor = await deps.ownerAction(ctx, {
    action: 'admin.read', payload: { view: 'execution-seal-report' }, level: 'session', title: 'Show the installation seal report',
  });
  if (actor instanceof Response) return actor;
  let rows: core.ExecutionMigrationRow[] | null;
  try { rows = await deps.rows(); } catch {
    return json({ error: 'report-failed', message: 'The seal report could not be read; see the shell log.' }, 500);
  }
  if (!rows) return json({ error: 'not-ready', message: 'The installation records are not migrated yet: try again after AuraOS has started.' }, 503);
  return json(executionSealReport(rows));
}
