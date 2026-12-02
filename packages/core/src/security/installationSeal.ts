/**
 * D117 R4 (owner decision 2026-11-30, runAs sealing): an installation's execution identity, sealed on
 * its own installation record with the one sealed-record MAC (`SealedPolicyRecord.ts` `sealedMac`,
 * purpose `installation-execution`), so a Valkey writer can neither flip an app to root nor make a
 * missing field mean root.
 *
 * The seal covers the installation id, the app id, `runAs`, the approved execution digest and the
 * type-review field (coordinator: typeReview is part of it), plus a per-installation generation
 * (coordinator: anti-replay). The generation's high-water mark lives on the data volume beside
 * identity.key (never in Valkey, like the D117.5 init marker), so replaying an older, once valid
 * record is refused like a tampered one.
 *
 * Verification never defaults: a missing seal, a bad MAC, an unusable identity.key, an older
 * generation or a legacy record without `runAs` all refuse the start (`app-identity-unsealed`, D105)
 * until the owner re-confirms the identity (`aura admin apps run-as <app> app|root`, fresh), which
 * writes a new seal at the next generation. This file holds the rules only; AppManager (start) and
 * the run-as route (recovery) call them (R4 integration, d117-r4-integration-plan.md).
 *
 * Built-in system apps (owner decision 2026-12-02 §1, `systemIdentity.ts`): a verified system
 * installation is sealed once with the identity its trusted shipped manifest declares
 * (`systemIdentity`), by the migration below (journal + audit). A missing declaration refuses its
 * start (`undeclared`); a later release's different declaration never changes a seal (reported
 * `identity-transition-required`); the owner's run-as is the one authorized transition.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { IdentityKeyError } from '../auth/identityKey.js';
import { sealedMac, sealedMacMatches } from './SealedPolicyRecord.js';
import { isVerifiedSystemInstallation, type SystemIdentityRunAs } from './systemIdentity.js';

/** The seal stored on the installation record (field `executionSeal`). */
export interface InstallationExecutionSeal {
  v: 1;
  /** Per installation, starts at 1, +1 with every owner re-seal. */
  generation: number;
  /** base64url MAC (`installation-execution` subkey). */
  mac: string;
}

/** The fields of an installation record the seal covers (a structural subset of `AppInstallation`). */
export interface SealableInstallation {
  installationId: string;
  appId: string;
  runAs?: unknown;
  execution?: { runAs?: unknown; digest?: unknown } | null;
  typeReview?: unknown;
  executionSeal?: unknown;
}

export type ExecutionSealProblem =
  /** No `runAs` and no seal: a record from before 5-apps (legacy root). Never trusted as root. */
  | 'legacy-unsealed'
  /** An explicit `runAs` without a seal (before the R4 migration sealed it, or the seal was removed). */
  | 'missing'
  /** The seal's shape or MAC does not match the record (a changed field, a forged or moved seal). */
  | 'tampered'
  /** An older generation than this installation's high-water mark (a replayed record). */
  | 'replayed'
  /** identity.key is unusable: nothing can be verified. */
  | 'unreadable'
  /** An unsealed built-in system app whose shipped manifest declares no (valid) `systemIdentity` (owner 2026-12-02 §1: no root default). */
  | 'undeclared'
  /** An unsealed built-in system app recorded `root` whose shipped manifest declares `app`: a change of identity, never made silently. */
  | 'conflicting';

export type ExecutionSealCheck =
  | { ok: true; runAs: 'app' | 'root'; typeReview: boolean; generation: number }
  | { ok: false; problem: ExecutionSealProblem };

const PURPOSE = 'installation-execution' as const;
const RUN_AS = ['app', 'root'] as const;

/** The bytes the MAC covers: fixed order, every covered field, the generation. */
export function canonicalExecution(rec: SealableInstallation, generation: number): string {
  return JSON.stringify(['aura-installation-execution', 1, rec.installationId, rec.appId, rec.runAs ?? null,
    rec.execution?.runAs ?? null, rec.execution?.digest ?? null, rec.typeReview === undefined ? false : rec.typeReview, generation]);
}

const isGeneration = (g: unknown): g is number => Number.isSafeInteger(g) && (g as number) >= 1;

/** A new seal for the record as it is (the caller writes it by compare-and-set). Throws on an unusable key or runAs. */
export function sealExecution(identityKeyFile: string, rec: SealableInstallation, generation: number): InstallationExecutionSeal {
  if (!RUN_AS.includes(rec.runAs as 'app')) throw new Error(`only an explicit runAs (app or root) is sealed, not ${JSON.stringify(rec.runAs ?? null)}`);
  if (!isGeneration(generation)) throw new Error(`a seal generation is an integer >= 1, not ${generation}`);
  return { v: 1, generation, mac: sealedMac(identityKeyFile, PURPOSE, canonicalExecution(rec, generation)).toString('base64url') };
}

/**
 * The execution identity a start may use, or why it must be refused. `highWater` is the installation's
 * recorded generation (null: none recorded yet, e.g. right after the migration's first seal).
 */
// @security-control app-run-as
export function verifyExecution(identityKeyFile: string, rec: SealableInstallation, highWater: number | null): ExecutionSealCheck {
  const seal = rec.executionSeal as Partial<InstallationExecutionSeal> | undefined | null;
  if (seal === undefined || seal === null) return { ok: false, problem: rec.runAs === undefined ? 'legacy-unsealed' : 'missing' };
  if (typeof seal !== 'object' || seal.v !== 1 || !isGeneration(seal.generation) || !RUN_AS.includes(rec.runAs as 'app')) {
    return { ok: false, problem: 'tampered' };
  }
  try {
    if (!sealedMacMatches(identityKeyFile, PURPOSE, canonicalExecution(rec, seal.generation), seal.mac)) return { ok: false, problem: 'tampered' };
  } catch (err) {
    if (err instanceof IdentityKeyError) return { ok: false, problem: 'unreadable' };
    throw err;
  }
  if (highWater !== null && seal.generation < highWater) return { ok: false, problem: 'replayed' };
  // D117.8: a stored typeReview that is not a boolean means on (an invalid value never turns the review off).
  return { ok: true, runAs: rec.runAs as 'app' | 'root', typeReview: rec.typeReview !== false && rec.typeReview !== undefined, generation: seal.generation };
}

const INSTALLATION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * The generation high-water marks, one file per installation in `dir` (on the data volume beside
 * identity.key: `<data>/aura/secrets/installation-seals/`). A mark only moves up; writes are atomic.
 */
export class ExecutionSealGenerations {
  constructor(private readonly dir: string) {}

  private file(installationId: string): string {
    if (!INSTALLATION_ID.test(installationId)) throw new Error(`not an installation id: ${JSON.stringify(installationId)}`);
    return join(this.dir, `${installationId}.gen`);
  }

  /** The recorded mark, or null when there is none. An unreadable or garbled mark throws (fail closed). */
  read(installationId: string): number | null {
    let text: string;
    try { text = readFileSync(this.file(installationId), 'utf8'); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
    const g = Number(text.trim());
    if (!isGeneration(g)) throw new Error(`garbled seal generation for ${installationId}`);
    return g;
  }

  /** Raise the mark to `generation` (never lowers it). Returns the mark now recorded. */
  advance(installationId: string, generation: number): number {
    if (!isGeneration(generation)) throw new Error(`a seal generation is an integer >= 1, not ${generation}`);
    const current = this.read(installationId);
    if (current !== null && current >= generation) return current;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file(installationId)}.${process.pid}.tmp`;
    writeFileSync(tmp, `${generation}\n`, { mode: 0o600 });
    renameSync(tmp, this.file(installationId));
    return generation;
  }
}

/** One installation in the R4 migration's read-only inventory (owner: inventory before migrating). */
export interface ExecutionInventoryRow {
  installationId: string;
  appId: string;
  runAs: string | null;
  /**
   * sealed      already sealed and valid
   * to-seal     an explicit, valid identity the migration seals (generation 1): `app`, or `root`
   *             with an owner approval of its execution config
   * ambiguous   explicit `root` without an approval (the 5-apps legacy state), or an invalid value:
   *             reported, not sealed, fails closed until the owner resolves it
   * legacy      no `runAs` at all (legacy root): reported, never converted to a trusted root
   * refused     a seal is present but does not verify (tampered, replayed, key unusable)
   */
  state: 'sealed' | 'to-seal' | 'ambiguous' | 'legacy' | 'refused';
  problem?: ExecutionSealProblem;
  /**
   * A verified system installation (scope and source `system`): what the running release's shipped
   * manifest declares (`systemIdentity.runAs`; null: nothing valid). Absent for every other installation.
   */
  declared?: SystemIdentityRunAs | null;
  /** to-seal of a system record without `runAs` (from before 5-apps): the declared identity is written with the seal. */
  adopt?: SystemIdentityRunAs;
  /**
   * The record's (sealed or to-seal) identity differs from the release's declaration. The recorded
   * identity stays; the one authorized change is the owner's `aura admin apps run-as` (fresh password).
   */
  transition?: 'identity-transition-required';
}

/** The inventory the migration shows before it writes anything (pure: no write). */
export function inventoryExecution(
  identityKeyFile: string, records: readonly (SealableInstallation & { scope?: string; source?: { kind?: string } | null })[],
  highWater: (installationId: string) => number | null,
  /** D117 R4 (owner 2026-12-02 §1): a verified system installation's shipped declaration (null: none). */
  declared: (appId: string) => SystemIdentityRunAs | null = () => null,
): ExecutionInventoryRow[] {
  return records.map((rec): ExecutionInventoryRow => {
    const system = isVerifiedSystemInstallation(rec);
    const decl = system ? declared(rec.appId) : null;
    const base = {
      installationId: rec.installationId, appId: rec.appId, runAs: typeof rec.runAs === 'string' ? rec.runAs : null,
      ...(system ? { declared: decl } : {}),
    };
    // Only ever reported: a declaration never changes a recorded identity.
    const differs = system && rec.runAs !== decl && rec.runAs !== undefined ? { transition: 'identity-transition-required' as const } : {};
    if (rec.executionSeal !== undefined && rec.executionSeal !== null) {
      const v = verifyExecution(identityKeyFile, rec, highWater(rec.installationId));
      return v.ok ? { ...base, ...differs, state: 'sealed' } : { ...base, state: 'refused', problem: v.problem };
    }
    if (system) {
      // The trusted shipped declaration of a built-in app: never a default, never a silent elevation.
      if (decl === null) return { ...base, state: rec.runAs === undefined ? 'legacy' : 'ambiguous', problem: 'undeclared' };
      if (rec.runAs === undefined) return { ...base, state: 'to-seal', adopt: decl };
      if (rec.runAs === decl || rec.runAs === 'app') return { ...base, ...differs, state: 'to-seal' };
      return { ...base, ...differs, state: 'ambiguous', problem: rec.runAs === 'root' ? 'conflicting' : 'missing' };
    }
    if (rec.runAs === undefined) return { ...base, state: 'legacy' as const, problem: 'legacy-unsealed' as const };
    if (rec.runAs === 'app') return { ...base, state: 'to-seal' as const };
    const approvedRoot = rec.runAs === 'root' && rec.execution?.runAs === 'root' && typeof rec.execution.digest === 'string' && rec.execution.digest !== '';
    return approvedRoot ? { ...base, state: 'to-seal' as const } : { ...base, state: 'ambiguous' as const, problem: 'missing' as const };
  });
}

/** The D105 refusal of a start whose execution identity does not verify (never a root fallback). */
export function executionSealRefusal(appId: string, problem: ExecutionSealProblem): {
  error: 'app-identity-unsealed'; category: 'enforcement-failed'; message: string; hint: string;
} {
  const why: Record<ExecutionSealProblem, string> = {
    'legacy-unsealed': 'its installation record names no execution identity (a record from before 5-apps)',
    missing: 'its execution identity is not sealed',
    tampered: 'its execution identity was changed outside AuraOS (the seal does not match)',
    replayed: 'its installation record is an older copy than the one last confirmed',
    unreadable: 'the system identity key is unusable, so its execution identity cannot be verified',
    undeclared: 'it is a built-in system app whose shipped manifest declares no execution identity (systemIdentity)',
    conflicting: 'it is recorded as root but its shipped manifest declares app; an identity change is never made silently',
  };
  return {
    error: 'app-identity-unsealed', category: 'enforcement-failed',
    message: `${appId} does not start: ${why[problem]}. It never runs as root by default.`,
    hint: problem === 'unreadable'
      ? 'The host operator restores identity.key from its backup.'
      : `The owner confirms its identity with the password: \`aura admin apps run-as ${appId} app\` (or \`root\` for an approved root request).`,
  };
}

/**
 * The seal port the installation records' writer (AppHostRegistry) and the read point
 * (sessions/ExecutionContexts `installationRunAs`) are given by the composition root (no global,
 * no import of this module there): sealing at the next generation, verifying against the
 * high-water mark, and raising the mark after a committed write.
 */
export interface ExecutionSealPort {
  /** A seal for `rec`'s covered fields at max(its seal's generation, the high-water) + 1. Throws when it can't be made. */
  seal(rec: SealableInstallation): InstallationExecutionSeal;
  /** The record's seal as the read point checks it (an unreadable high-water mark: `unreadable`). */
  verify(rec: SealableInstallation): ExecutionSealCheck;
  /** After the write of `rec` committed: raise its high-water mark to its seal's generation. */
  committed(rec: SealableInstallation): void;
}

export function createExecutionSealPort(identityKeyFile: string, generationsDir: string): ExecutionSealPort {
  const generations = new ExecutionSealGenerations(generationsDir);
  return {
    seal(rec) {
      // The record's own generation counts only when its seal holds (a forged huge one must not block the recovery).
      const highWater = generations.read(rec.installationId) ?? 0;
      const own = (rec.executionSeal as Partial<InstallationExecutionSeal> | undefined)?.generation;
      const trusted = isGeneration(own) && rec.executionSeal && verifyExecution(identityKeyFile, rec, null).ok ? own : 0;
      return sealExecution(identityKeyFile, rec, Math.max(trusted, highWater) + 1);
    },
    verify(rec) {
      let highWater: number | null;
      try { highWater = generations.read(rec.installationId); } catch { return { ok: false, problem: 'unreadable' }; }
      return verifyExecution(identityKeyFile, rec, highWater);
    },
    committed(rec) {
      const g = (rec.executionSeal as Partial<InstallationExecutionSeal> | undefined)?.generation;
      if (isGeneration(g)) generations.advance(rec.installationId, g);
    },
  };
}

/** The D105 error a start (or a session) gets for an execution identity that does not verify. */
export class ExecutionSealError extends Error {
  readonly code = 'app-identity-unsealed';
  readonly body: ReturnType<typeof executionSealRefusal>;
  constructor(readonly appId: string, readonly problem: ExecutionSealProblem) {
    const body = executionSealRefusal(appId, problem);
    super(body.message);
    this.name = 'ExecutionSealError';
    this.body = body;
  }
}

/** The audit action of a refused start (once per stored record) and of a seal written by the migration or a recovery. */
export const EXECUTION_SEAL_AUDIT_ACTIONS = {
  refused: 'app.execution-seal-refused',
  sealed: 'app.execution-sealed',
} as const;

/** One row of the R4 seal migration's report (`inventoryExecution` plus what was done). */
export interface ExecutionMigrationRow extends ExecutionInventoryRow {
  /**
   * sealed-now     to-seal, and sealed by this run (generation 1, audited; a built-in app: its shipped declaration)
   * kept           already sealed and valid (a different declaration of a later release: `transition`, kept)
   * refused        stays unsealed or bad; its start is refused until the owner's run-as
   */
  outcome: 'sealed-now' | 'kept' | 'refused';
}

/** What the migration needs from the installation records' owner (AppHostRegistry), structurally. */
export interface ExecutionSealRecords {
  /** Every active installation (the catalog's apps), as stored. */
  list(): Promise<Array<SealableInstallation & { scope?: string; source?: { kind?: string }; state?: string }>>;
  /** `adopt`: the record has no runAs and gets `expect.runAs` with the seal (verified system installations only). */
  sealExecution(installationId: string, expect: { runAs: 'root' | 'app'; executionDigest: string | null; adopt?: boolean }): Promise<{ ok: boolean; installation: SealableInstallation | null }>;
}

/**
 * D117 R4 migration (owner: "migration inventories, seals explicit valid values only, missing legacy
 * runAs -> report + fail closed; originals + audit"): idempotent; seals only the inventory's
 * `to-seal` rows (compare-and-set on exactly that identity), keeps every original record in a
 * journal beside the high-water marks before writing, and audits each seal. Nothing else is
 * written: a legacy, ambiguous or refused record stays as it is, refused at start (D105) until
 * the owner confirms it with `aura admin apps run-as`. `dryRun`: the read-only inventory.
 * A verified system installation without a seal is sealed with its shipped declaration (`declared`;
 * a record from before 5-apps gets the declared runAs written with the seal, `adopt`); without a
 * declaration, or when it would turn a recorded `root` into `app`, it is refused like the others.
 */
export async function migrateExecutionSeals(deps: {
  identityKeyFile: string; generationsDir: string; records: ExecutionSealRecords; port: ExecutionSealPort;
  /** D117 R4 (owner 2026-12-02 §1): the running release's shipped `systemIdentity.runAs` of a system app (null: none). */
  declared?: (appId: string) => SystemIdentityRunAs | null;
  audit?: (row: ExecutionMigrationRow) => Promise<void>; now?: () => number; dryRun?: boolean;
}): Promise<ExecutionMigrationRow[]> {
  const all = (await deps.records.list()).filter((r) => r.state === undefined || r.state === 'active');
  const generations = new ExecutionSealGenerations(deps.generationsDir);
  const highWater = (id: string): number | null => { try { return generations.read(id); } catch { return Number.MAX_SAFE_INTEGER; } };
  const inv = inventoryExecution(deps.identityKeyFile, all, highWater, deps.declared);
  const rows: ExecutionMigrationRow[] = [];
  const toSeal = inv.filter((r) => r.state === 'to-seal');
  if (!deps.dryRun && toSeal.length) {
    mkdirSync(deps.generationsDir, { recursive: true, mode: 0o700 });
    const journal = join(deps.generationsDir, `migration-${(deps.now ?? Date.now)()}.json`);
    const originals = all.filter((r) => toSeal.some((t) => t.installationId === r.installationId));
    writeFileSync(journal, JSON.stringify(originals, null, 1), { mode: 0o600, flag: 'wx' });
  }
  for (const row of inv) {
    const rec = all.find((r) => r.installationId === row.installationId)!;
    let outcome: ExecutionMigrationRow['outcome'];
    if (row.state === 'sealed') outcome = 'kept';
    else if (row.state === 'to-seal') {
      if (deps.dryRun) outcome = 'sealed-now';
      else {
        const r = await deps.records.sealExecution(rec.installationId, {
          runAs: row.adopt ?? rec.runAs as 'app' | 'root', executionDigest: typeof rec.execution?.digest === 'string' ? rec.execution.digest : null,
          ...(row.adopt ? { adopt: true } : {}),
        });
        outcome = r.ok ? 'sealed-now' : 'refused';
      }
    } else outcome = 'refused';
    const out = { ...row, outcome };
    rows.push(out);
    if (!deps.dryRun && outcome === 'sealed-now') await deps.audit?.(out).catch(() => undefined);
  }
  return rows;
}

/**
 * D117.13 (reidentify, D47): the installation's seal under the next identity.key, at the same
 * generation (the high-water marks stay valid). `already`: it verifies with the next key (an
 * interrupted run); `unverified`: with neither, so its stored seal is kept and the start stays
 * refused (never laundered); `none`: an unsealed record.
 */
export function rekeyExecutionSeal(identityKeyFile: string, nextIdentityKeyFile: string, rec: SealableInstallation): InstallationExecutionSeal | 'already' | 'unverified' | 'none' {
  const seal = rec.executionSeal as Partial<InstallationExecutionSeal> | undefined | null;
  if (seal === undefined || seal === null) return 'none';
  if (verifyExecution(nextIdentityKeyFile, rec, null).ok) return 'already';
  const v = verifyExecution(identityKeyFile, rec, null);
  return v.ok ? sealExecution(nextIdentityKeyFile, rec, v.generation) : 'unverified';
}
