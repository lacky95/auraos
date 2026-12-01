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
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { IdentityKeyError } from '../auth/identityKey.js';
import { sealedMac, sealedMacMatches } from './SealedPolicyRecord.js';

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
  | 'unreadable';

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
}

/** The inventory the migration shows before it writes anything (pure: no write). */
export function inventoryExecution(
  identityKeyFile: string, records: readonly SealableInstallation[], highWater: (installationId: string) => number | null,
): ExecutionInventoryRow[] {
  return records.map((rec) => {
    const base = { installationId: rec.installationId, appId: rec.appId, runAs: typeof rec.runAs === 'string' ? rec.runAs : null };
    if (rec.executionSeal !== undefined && rec.executionSeal !== null) {
      const v = verifyExecution(identityKeyFile, rec, highWater(rec.installationId));
      return v.ok ? { ...base, state: 'sealed' as const } : { ...base, state: 'refused' as const, problem: v.problem };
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
  };
  return {
    error: 'app-identity-unsealed', category: 'enforcement-failed',
    message: `${appId} does not start: ${why[problem]}. It never runs as root by default.`,
    hint: problem === 'unreadable'
      ? 'The host operator restores identity.key from its backup.'
      : `The owner confirms its identity with the password: \`aura admin apps run-as ${appId} app\` (or \`root\` for an approved root request).`,
  };
}
