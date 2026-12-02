/**
 * D116 M2 (owner spec §11/§12, Q0-M): the owner's legacy user id `default` → a UUIDv7 (from the account's
 * `createdAt`, M-b A), one-shot and journaled on the shared step journal (M-f, `stepJournal.ts`).
 *
 *   <dataDir>/aura/runtime/migration-user-id/
 *     armed.json         what the next (soft) boot runs: { action: 'migrate', digest, toId, by } | { action: 'rollback', journal, by }
 *     <journal>.json     the step journal (kind `user-id`)
 *
 * Flow (nothing here runs on its own): the owner reviews the read-only dry-run report (`liveUserIdReport`),
 * confirms its digest (`armUserIdMigration`, fresh, through the shell's owner boundary), and the kernel runs
 * it at the next boot of the app manager (`runUserIdMigrationAtBoot`): the soft restart that the arming route
 * triggers stops every instance first, so no instance of the old id runs and each is created again under
 * the new one. A crash mid-run resumes at the next boot; a failed run is rolled back there. Old keys are
 * parked (`ident:user-id-legacy:`), never deleted, and everything is restorable exactly from the journal
 * until `finalizeUserIdMigration` (`aura admin user-id finalize`, the owner, fresh; never a timer).
 *
 * Steps (ids are fixed; the journal refuses a resume with other steps):
 *   revoke-sessions  the old id's login sessions, shell screens and open approvals end (re-login; not reverted)
 *   kv               every planned key in ONE transaction: renamed (re-sealed where sealed, old key parked),
 *                    indexes rewritten, grants through GrantStore's rule, the permanent sealed alias written.
 *                    capture = the exact DUMP of every touched key (and the absence of every target), so
 *                    apply (restore + rewrite) and revert (restore) are idempotent and exact
 *   storage          the directories keyed by the id renamed (rename(2): atomic per directory), warm-pool homes
 * Audit history is never rewritten: rows keep the old id and resolve through the alias; one audit row
 * records the migration. UID/GID 1000 stay (the Linux identity record moves with its uid).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import type { Redis } from '@aura/kv-store';
import { StepJournal, type StepDef, type StepJournalFile } from '../system/stepJournal.js';
import {
  LEGACY_OWNER_ID, LEGACY_PARK_PREFIX, USER_ID_FAMILIES, candidateWhy, keyPlanOf, legacyStoragePaths, scanValkeyKeys,
  userIdMigrationReport, type ProbedPath, type UserIdMigrationReport,
} from '../system/userIdMigrationReport.js';
import { GRANT_INDEX_KEY, rekeyUserGrants } from './GrantStore.js';
import { rekeyAppHostUser, type AppHostUserEntry } from '../app-hosts/keys.js';
import { OWNER_INDEX_KEY, generateUserId, userAliasKey, userRecordKey, userHomeKey, type ValkeyUserStore } from './ValkeyUserStore.js';
import type { AuditInput } from './AdminAudit.js';
import { AuraError } from '../errors/auraError.js';
import type { AuraErrorBody } from '../errors/contracts.js';

export const USER_ID_MIGRATION_KIND = 'user-id';
/** D124 future permission ids (Alpha: the owner, fresh, through the shell's owner boundary). */
export const USER_ID_PERMISSIONS = Object.freeze({
  migrate: 'system.user-id.migrate',
  rollback: 'system.user-id.rollback',
  finalize: 'system.user-id.finalize',
});
export const USER_ID_AUDIT_ACTIONS = Object.freeze({
  armed: 'user-id.migration-armed',
  migrated: 'user-id.migrated',
  rolledBack: 'user-id.rolled-back',
  finalized: 'user-id.finalized',
});
export const USER_ID_STEPS = Object.freeze(['revoke-sessions', 'kv', 'storage'] as const);

export const userIdMigrationDir = (dataDir: string): string => join(dataDir, 'aura', 'runtime', 'migration-user-id');
const ARMED = 'armed.json';

/** A refusal of the migration: its own coded message, with the D105 body a boundary answers as is (`auraErrorOf`). */
export class UserIdMigrationError extends Error {
  readonly status: number;
  readonly body: AuraErrorBody;
  constructor(readonly code: 'blocked' | 'digest-mismatch' | 'state' | 'invalid' | 'not-validated', message: string) {
    super(message);
    this.name = 'UserIdMigrationError';
    this.status = code === 'invalid' ? 400 : 409;
    this.body = { error: code, category: code === 'invalid' ? 'invalid-input' : 'conflict', message };
  }
}

/** What the migration reads and drives; the kernel hands in its own stores (tests: real Valkey, tmp dirs). */
export interface UserIdMigrationDeps {
  dataDir: string;
  /**
   * The Home Resolver's layout of a user's home, relative to the data dir (scopes `userHomeSubpath`), handed in by
   * the composition root: auth computes no home path of its own and does not import scopes (D96 P4, RC7).
   */
  homeSubpath: (userId: string) => string;
  redis: () => Redis;
  users: Pick<ValkeyUserStore, 'listUsers' | 'getOwner' | 'resealUserRecordAs' | 'ownerIndexEntry' | 'resealHomeEntryAs'
    | 'aliasEntry' | 'resolveUserAlias' | 'isOwner'>;
  loginSessions: { revokeByUser(userId: string): Promise<number> };
  clientSessions: { endBy(sel: { userId: string }): Promise<number> };
  approvals: { listPending(): Promise<unknown[]>; cancelOpen(reason: string): Promise<number> };
  audit: { record(entry: AuditInput): Promise<unknown> };
  now?: () => number;
}

export type ArmedUserIdMigration =
  | { v: 1; action: 'migrate'; digest: string; toId: string; by: AuditInput['by']; armedAt: string }
  | { v: 1; action: 'rollback'; journal: string; by: AuditInput['by']; armedAt: string };

// ── the report ──────────────────────────────────────────────────────────────

function probe(dataDir: string, rel: string, toId?: string): ProbedPath {
  const abs = join(dataDir, rel);
  let entries: number | undefined;
  const exists = existsSync(abs);
  if (exists) { try { entries = readdirSync(abs).length; } catch { entries = undefined; } }
  const target = toId ? rel.replace(/\/[^/]+$/, `/${toId}`) : undefined;
  return { path: rel, exists, ...(entries !== undefined ? { entries } : {}), ...(target ? { target: { path: target, exists: existsSync(join(dataDir, target)) } } : {}) };
}

function appHomeInstallations(dataDir: string): string[] {
  try { return readdirSync(join(dataDir, 'aura', 'apphomes'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort(); } catch { return []; }
}

/** Pending setup/reset tickets (file names only; never their contents). */
function openTickets(dataDir: string): number {
  try { return readdirSync(join(dataDir, 'aura', 'secrets', 'setup-tickets')).filter((n) => /^[0-9a-f]{64}\.json$/.test(n)).length; } catch { return 0; }
}

/** The live dry-run report (read-only: SCAN and reads, lstat of the storage paths). */
export async function liveUserIdReport(deps: UserIdMigrationDeps, opts: { toId?: string } = {}): Promise<UserIdMigrationReport> {
  const users = await deps.users.listUsers();
  return userIdMigrationReport({
    keys: scanValkeyKeys(deps.redis() as never),
    paths: legacyStoragePaths(LEGACY_OWNER_ID, deps.homeSubpath, appHomeInstallations(deps.dataDir)).map((p) => probe(deps.dataDir, p, opts.toId)),
    userIds: users.map((u) => u.id),
    open: { approvals: (await deps.approvals.listPending()).length, tickets: openTickets(deps.dataDir) },
    ...(opts.toId ? { toId: opts.toId } : {}),
  });
}

export interface UserIdMigrationStatus {
  report: UserIdMigrationReport | null;
  armed: ArmedUserIdMigration | null;
  journals: StepJournalFile[];
  /** The owner's id now and, once migrated, the alias the legacy id resolves to. */
  ownerId: string | null;
  alias: string | null;
}

export async function userIdMigrationStatus(deps: UserIdMigrationDeps): Promise<UserIdMigrationStatus> {
  const dir = userIdMigrationDir(deps.dataDir);
  const ids = (await deps.users.listUsers()).map((u) => u.id);
  return {
    report: ids.includes(LEGACY_OWNER_ID) ? await liveUserIdReport(deps) : null,
    armed: readArmed(dir),
    journals: StepJournal.list(dir, USER_ID_MIGRATION_KIND).map(redactJournal),
    ownerId: (await deps.users.getOwner())?.id ?? null,
    alias: await deps.users.resolveUserAlias(LEGACY_OWNER_ID),
  };
}

/** A journal as an owner view: step states, never the captured values (sealed records, hashes). */
function redactJournal(j: StepJournalFile): StepJournalFile {
  return { ...j, steps: j.steps.map(({ pre: _pre, post, ...s }) => ({ ...s, ...(post && typeof post === 'object' && 'summary' in post ? { post: (post as { summary: unknown }).summary } : {}) })) };
}

// ── arming (the owner's decision; the route checks fresh authorization first) ─

function readArmed(dir: string): ArmedUserIdMigration | null {
  try {
    const a = JSON.parse(readFileSync(join(dir, ARMED), 'utf-8')) as ArmedUserIdMigration;
    return a?.v === 1 && (a.action === 'migrate' || a.action === 'rollback') ? a : null;
  } catch { return null; }
}

function writeArmed(dir: string, a: ArmedUserIdMigration): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const tmp = join(dir, `${ARMED}.tmp-${process.pid}`);
  writeFileSync(tmp, `${JSON.stringify(a, null, 1)}\n`, { mode: 0o600 });
  renameSync(tmp, join(dir, ARMED));
}

/**
 * Arms the run of the report the owner reviewed (`digest`): refused while it is blocked or changed, or
 * while another journal is unfinished or applied-but-not-finalized. The new id is fixed here (UUIDv7 at
 * the account's createdAt, M-b A) and the report is re-checked with it (a target directory may not exist).
 */
export async function armUserIdMigration(deps: UserIdMigrationDeps, digest: string, by: AuditInput['by']): Promise<{ toId: string; report: UserIdMigrationReport }> {
  const dir = userIdMigrationDir(deps.dataDir);
  const open = StepJournal.list(dir, USER_ID_MIGRATION_KIND).find((j) => j.state !== 'rolled-back' && j.state !== 'finalized');
  if (open) throw new UserIdMigrationError('state', `journal ${open.id} is ${open.state}: finish, roll back or finalize it first`);
  const owner = (await deps.users.listUsers()).find((u) => u.id === LEGACY_OWNER_ID);
  if (!owner) throw new UserIdMigrationError('state', `no account ${LEGACY_OWNER_ID}: nothing to migrate`);
  const plain = await liveUserIdReport(deps);
  if (plain.digest !== digest) throw new UserIdMigrationError('digest-mismatch', 'the report changed since you reviewed it: review the new one');
  const toId = generateUserId(owner.createdAt);
  const report = await liveUserIdReport(deps, { toId });
  if (report.blockers.length) throw new UserIdMigrationError('blocked', report.blockers.join('; '));
  writeArmed(dir, { v: 1, action: 'migrate', digest, toId, by, armedAt: new Date((deps.now ?? Date.now)()).toISOString() });
  await deps.audit.record({ by, action: USER_ID_AUDIT_ACTIONS.armed, target: `user:${LEGACY_OWNER_ID}`, detail: { digest, to: toId } }).catch(() => undefined);
  return { toId, report };
}

/**
 * The ordering rule (owner, 2026-11-30): `aura system reidentify` runs only once no user-id migration is
 * armed or unfinalized. Reidentify re-seals every record under a new identity.key; the journal's exact
 * rollback restores the DUMPs captured under the old one, and parked records are never re-sealed. So it
 * fails closed (D105) and names the way out: finalize (end the rollback window) or roll back. Reads files
 * only (the shell is stopped for reidentify). Null when nothing is pending.
 */
export function userIdMigrationReidentifyRefusal(dataDir: string): AuraError | null {
  const dir = userIdMigrationDir(dataDir);
  const armed = readArmed(dir);
  const open = StepJournal.list(dir, USER_ID_MIGRATION_KIND).find((j) => j.state !== 'rolled-back' && j.state !== 'finalized');
  if (!armed && !open) return null;
  const what = open ? `journal ${open.id} is ${open.state}` : `a ${armed!.action} is armed for the next start of the shell`;
  const hint = open?.state === 'applied' && !armed
    ? `aura admin user-id finalize ${open.id} (ends the rollback window), or aura admin user-id rollback ${open.id}; then reidentify.`
    : `start the shell so the pending run completes, then aura admin user-id finalize${open ? ` ${open.id}` : ''} or aura admin user-id rollback${open ? ` ${open.id}` : ''}; then reidentify.`;
  return new AuraError(409, {
    error: 'user-id-migration-unfinalized',
    category: 'conflict',
    message: `the owner's user-id migration is not finalized (${what}): reidentify would re-seal the records its exact rollback restores. Nothing was changed.`,
    hint,
  });
}

/** Arms the exact rollback of an applied (not finalized) journal at the next boot. */
export function armUserIdRollback(deps: Pick<UserIdMigrationDeps, 'dataDir' | 'now'>, journal: string, by: AuditInput['by']): StepJournalFile {
  const dir = userIdMigrationDir(deps.dataDir);
  let j: StepJournalFile;
  try { j = StepJournal.open(dir, journal).view(); } catch { throw new UserIdMigrationError('invalid', `no journal ${journal}`); }
  if (j.kind !== USER_ID_MIGRATION_KIND || !['applied', 'failed', 'running', 'rolling-back'].includes(j.state)) {
    throw new UserIdMigrationError('state', `journal ${journal} is ${j.state}: only an unfinalized run rolls back`);
  }
  writeArmed(dir, { v: 1, action: 'rollback', journal, by, armedAt: new Date((deps.now ?? Date.now)()).toISOString() });
  return redactJournal(j);
}

// ── the steps ───────────────────────────────────────────────────────────────

interface KeySnap { key: string; ttl: number; dump: string | null }
interface KvPre { from: string; to: string; snaps: KeySnap[]; writes: KvWrite[] }
type KvWrite =
  | { op: 'restore'; key: string; ttl: number; dump: string }
  | { op: 'set'; key: string; value: string }
  | { op: 'hset'; key: string; fields: Record<string, string> }
  | { op: 'srem-sadd'; key: string; rem: string; add: string }
  | { op: 'del'; key: string };

async function snap(redis: Redis, key: string): Promise<KeySnap> {
  const dump = await redis.dumpBuffer(key);
  const ttl = dump ? await redis.pttl(key) : -2;
  return { key, ttl: ttl > 0 ? ttl : 0, dump: dump ? dump.toString('base64') : null };
}

function restoreOps(m: ReturnType<Redis['multi']>, snaps: readonly KeySnap[]): void {
  for (const s of snaps) {
    m.del(s.key);
    if (s.dump) m.restore(s.key, s.ttl, Buffer.from(s.dump, 'base64'));
  }
}

const renamed = (key: string, from: string, to: string): string =>
  key.replace(new RegExp(`(^|[:/@])${from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=[:/@]|$)`, 'g'), `$1${to}`);

/**
 * The kv plan from the live keys: every candidate of a planned family, with the writes that move it. Read
 * here once (capture); the journal keeps it, so a resume never re-plans from a half-changed Valkey.
 */
async function planKv(deps: UserIdMigrationDeps, from: string, to: string): Promise<KvPre> {
  const redis = deps.redis();
  const writes: KvWrite[] = [];
  const touched = new Set<string>();
  const grantHashes: Array<{ key: string; fields: Record<string, string> }> = [];
  const appHostEntries: AppHostUserEntry[] = [];
  for await (const k of scanValkeyKeys(redis as never)) {
    const why = candidateWhy(k, from);
    if (!why) continue;
    const fam = USER_ID_FAMILIES.find((f) => f.match.test(k.key));
    if (!fam) throw new UserIdMigrationError('blocked', 'a key names the legacy id but no family owns it: run the dry-run report');
    const plan = keyPlanOf(fam, why);
    if (plan === 'keep') continue;
    if (plan === 'blocked') throw new UserIdMigrationError('blocked', `a ${fam.id} value names the legacy id: run the dry-run report`);
    touched.add(k.key);
    if (fam.id === 'grants') {
      if (k.key === GRANT_INDEX_KEY) writes.push({ op: 'srem-sadd', key: k.key, rem: `grant:user:${from}`, add: `grant:user:${to}` });
      else grantHashes.push({ key: k.key, fields: await redis.hgetall(k.key) });
      continue;
    }
    if (fam.id === 'app-hosts') {
      if (k.type === 'hash') appHostEntries.push({ key: k.key, type: 'hash', fields: await redis.hgetall(k.key) });
      else if (k.type === 'string') appHostEntries.push({ key: k.key, type: 'string', value: (await redis.get(k.key)) ?? '' });
      else throw new UserIdMigrationError('blocked', `app-hosts: ${k.key} is a ${k.type}`);
      continue;
    }
    if (plan === 'rewrite') {
      const raw = await redis.get(k.key);
      let value: string;
      if (k.key === OWNER_INDEX_KEY) value = deps.users.ownerIndexEntry(to);
      else if (raw === from) value = to;
      else if (raw === `user:${from}`) value = `user:${to}`; // the uid tombstone (ident:linux:uid:<uid>)
      else throw new UserIdMigrationError('blocked', `${fam.id}: a value names the legacy id in an unknown form`);
      writes.push({ op: 'set', key: k.key, value });
      continue;
    }
    // rename: the value moves to the new name (re-sealed where sealed), the old key is parked.
    const target = renamed(k.key, from, to);
    if (target === k.key) throw new UserIdMigrationError('blocked', `${fam.id}: cannot derive the new name of a key`);
    touched.add(target);
    touched.add(`${LEGACY_PARK_PREFIX}${k.key}`);
    const dump = await redis.dumpBuffer(k.key);
    if (!dump) continue; // gone since the scan
    writes.push({ op: 'restore', key: `${LEGACY_PARK_PREFIX}${k.key}`, ttl: 0, dump: dump.toString('base64') });
    if (k.key === userRecordKey(from)) writes.push({ op: 'set', key: target, value: deps.users.resealUserRecordAs((await redis.get(k.key))!, from, to) });
    else if (k.key === userHomeKey(from)) writes.push({ op: 'set', key: target, value: deps.users.resealHomeEntryAs((await redis.get(k.key))!, from, to) });
    else if (fam.id === 'linux-identity' && k.type === 'string') {
      const rec = JSON.parse((await redis.get(k.key))!) as { userId?: string };
      if (rec.userId !== from) throw new UserIdMigrationError('blocked', 'a Linux identity record names another account');
      writes.push({ op: 'set', key: target, value: JSON.stringify({ ...rec, userId: to }) });
    } else {
      const pttl = await redis.pttl(k.key);
      writes.push({ op: 'restore', key: target, ttl: pttl > 0 ? pttl : 0, dump: dump.toString('base64') });
    }
    writes.push({ op: 'del', key: k.key });
  }
  for (const g of rekeyUserGrants(grantHashes, from, to)) {
    touched.add(g.key);
    if (g.key !== g.from) writes.push({ op: 'del', key: g.from });
    else writes.push({ op: 'del', key: g.key });
    writes.push({ op: 'hset', key: g.key, fields: g.fields });
  }
  // App Host state (the user slot of bindings, installations, host records, labels): app-hosts' own rule.
  let appHostWrites: ReturnType<typeof rekeyAppHostUser>;
  try { appHostWrites = rekeyAppHostUser(appHostEntries, from, to); } catch (err) {
    throw new UserIdMigrationError('blocked', `app-hosts: ${(err as Error).message}`);
  }
  const rekeyed = new Set(appHostWrites.map((w) => w.from));
  const missed = appHostEntries.find((e) => !rekeyed.has(e.key));
  if (missed) throw new UserIdMigrationError('blocked', 'app-hosts: a value names the legacy id in an unknown form');
  for (const w of appHostWrites) {
    if (w.key !== w.from && (await redis.exists(w.key))) throw new UserIdMigrationError('blocked', `app-hosts: ${w.key} exists already`);
    touched.add(w.from);
    touched.add(w.key);
    writes.push({ op: 'del', key: w.from });
    if (w.type === 'hash') writes.push({ op: 'hset', key: w.key, fields: w.fields });
    else writes.push({ op: 'set', key: w.key, value: w.value });
  }
  // The permanent sealed alias (spec §11): historical references resolve through it.
  touched.add(userAliasKey(from));
  writes.push({ op: 'set', key: userAliasKey(from), value: deps.users.aliasEntry(from, to) });
  const snaps: KeySnap[] = [];
  for (const key of [...touched].sort()) snaps.push(await snap(redis, key));
  return { from, to, snaps, writes };
}

/**
 * The rollback is exact (owner): what the system wrote under the new id while it was migrated (a desktop
 * snapshot, preferences, App Host state of a new start, …) is not part of the state before the run, so the
 * revert deletes every key whose NAME carries the new id, except history (the keep-alias families: audit,
 * attributions) and the captured keys (restored from their DUMPs). The new id is a fresh UUIDv7 of this run,
 * so no other state carries it.
 */
async function keysOfNewId(redis: Redis, pre: KvPre): Promise<string[]> {
  const captured = new Set(pre.snaps.map((s) => s.key));
  const named = new RegExp(`(^|[:/@])${pre.to.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([:/@]|$)`);
  const out: string[] = [];
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'COUNT', 500);
    cursor = next;
    for (const key of keys) {
      if (captured.has(key) || !named.test(key)) continue;
      if (USER_ID_FAMILIES.find((f) => f.match.test(key))?.action === 'keep-alias') continue;
      out.push(key);
    }
  } while (cursor !== '0');
  return out.sort();
}

async function execKv(redis: Redis, pre: KvPre, apply: boolean, dropKeys: readonly string[] = []): Promise<void> {
  const m = redis.multi();
  restoreOps(m, pre.snaps);
  for (const key of dropKeys) m.del(key);
  if (apply) {
    for (const w of pre.writes) {
      if (w.op === 'restore') { m.del(w.key); m.restore(w.key, w.ttl, Buffer.from(w.dump, 'base64')); }
      else if (w.op === 'set') m.set(w.key, w.value);
      else if (w.op === 'hset') { if (Object.keys(w.fields).length) m.hset(w.key, w.fields); }
      else if (w.op === 'srem-sadd') { m.srem(w.key, w.rem); m.sadd(w.key, w.add); }
      else m.del(w.key);
    }
  }
  const res = await m.exec();
  const err = res?.find(([e]) => e)?.[0];
  if (!res || err) throw new Error(`the kv transaction failed: ${err ? (err as Error).message : 'aborted'}`);
}

interface StoragePre { moves: Array<{ from: string; to: string; fromExists: boolean; toExists: boolean }>; pool: string | null }

const POOL_HOMES = (dataDir: string) => join(dataDir, 'aura', 'warm-pool-homes.json');

function storageStep(deps: UserIdMigrationDeps, from: string, to: string): StepDef {
  const root = deps.dataDir;
  return {
    id: 'storage',
    capture: async () => {
      const moves = legacyStoragePaths(from, deps.homeSubpath, appHomeInstallations(root)).map((rel) => {
        const target = rel.replace(/\/[^/]+$/, `/${to}`);
        return { from: rel, to: target, fromExists: existsSync(join(root, rel)), toExists: existsSync(join(root, target)) };
      });
      const clash = moves.find((m) => m.fromExists && m.toExists);
      if (clash) throw new UserIdMigrationError('blocked', `${clash.to} exists already`);
      let pool: string | null = null;
      try { pool = readFileSync(POOL_HOMES(root), 'utf-8'); } catch { pool = null; }
      return { moves, pool } satisfies StoragePre;
    },
    apply: async (p) => {
      const pre = p as StoragePre;
      for (const m of pre.moves) {
        if (m.fromExists && existsSync(join(root, m.from)) && !existsSync(join(root, m.to))) renameSync(join(root, m.from), join(root, m.to));
      }
      // Warm-pool members warmed for the old id: their entries name the new one (the members were stopped).
      if (pre.pool !== null) writeFileSync(POOL_HOMES(root), pre.pool.replace(new RegExp(`"${from}"`, 'g'), `"${to}"`), { mode: 0o600 });
      return { summary: { moved: pre.moves.filter((m) => m.fromExists).map((m) => `${m.from} -> ${m.to}`) } };
    },
    revert: async (p) => {
      const pre = p as StoragePre;
      for (const m of [...pre.moves].reverse()) {
        if (m.fromExists && !existsSync(join(root, m.from)) && existsSync(join(root, m.to))) renameSync(join(root, m.to), join(root, m.from));
      }
      if (pre.pool !== null) writeFileSync(POOL_HOMES(root), pre.pool, { mode: 0o600 });
    },
    verify: async () => {
      const pre = { moves: legacyStoragePaths(from, deps.homeSubpath, appHomeInstallations(root)) };
      return pre.moves.every((rel) => !existsSync(join(root, rel)));
    },
  };
}

export function userIdSteps(deps: UserIdMigrationDeps, from: string, to: string): StepDef[] {
  const redis = deps.redis;
  return [
    {
      id: 'revoke-sessions',
      capture: async () => ({}),
      apply: async () => ({
        summary: {
          loginSessions: await deps.loginSessions.revokeByUser(from),
          screens: await deps.clientSessions.endBy({ userId: from }),
          approvals: await deps.approvals.cancelOpen('the owner\'s user id was migrated (D116 M2): sign in again'),
        },
      }),
      // Ended sessions stay ended (spec §11: re-login), also after a rollback; the sessions signed in under the new
      // id meanwhile end too (their user is gone again: the rollback is exact).
      revert: async () => {
        await deps.loginSessions.revokeByUser(to);
        await deps.clientSessions.endBy({ userId: to });
        await deps.approvals.cancelOpen('the owner\'s user-id migration was rolled back (D116 M2): sign in again');
      },
    },
    {
      id: 'kv',
      capture: async () => planKv(deps, from, to),
      apply: async (pre) => {
        await execKv(redis(), pre as KvPre, true);
        return { summary: { keys: (pre as KvPre).snaps.length, writes: (pre as KvPre).writes.length } };
      },
      revert: async (pre) => { await execKv(redis(), pre as KvPre, false, await keysOfNewId(redis(), pre as KvPre)); },
      verify: async () => (await deps.users.isOwner(to)) && (await deps.users.resolveUserAlias(from)) === to,
    },
    storageStep(deps, from, to),
  ];
}

// ── the boot step ───────────────────────────────────────────────────────────

export type UserIdBootResult =
  | { ran: 'none' }
  | { ran: 'migrated' | 'rolled-back' | 'failed'; journal?: string; error?: string };

/**
 * The kernel's boot step (before the app manager; first boot and soft restart): resumes an unfinished
 * journal, else runs what the owner armed. A failed run is rolled back at once (fail closed to the old
 * id); the owner sees it in the status and the audit. Never throws: the boot goes on with whichever id
 * the owner index names.
 */
export async function runUserIdMigrationAtBoot(deps: UserIdMigrationDeps): Promise<UserIdBootResult> {
  const dir = userIdMigrationDir(deps.dataDir);
  const armed = readArmed(dir);
  if (armed) rmSync(join(dir, ARMED), { force: true }); // one-shot: a crash below resumes from the journal, never re-arms
  const unfinished = StepJournal.list(dir, USER_ID_MIGRATION_KIND).find((j) => ['running', 'failed', 'rolling-back'].includes(j.state));
  const by = armed?.by ?? { kind: 'system' as const };
  let journalId: string | undefined;
  try {
    if (unfinished) {
      journalId = unfinished.id;
      const { from, to } = journalIds(unfinished);
      const j = StepJournal.open(dir, unfinished.id);
      const steps = userIdSteps(deps, from, to);
      if (unfinished.state === 'rolling-back' || unfinished.state === 'failed') return await rollBack(deps, j, steps, by, from, to);
      await j.run(unfinished.planDigest, steps);
      return await done(deps, by, j.view(), from, to);
    }
    if (!armed) return { ran: 'none' };
    if (armed.action === 'rollback') {
      journalId = armed.journal;
      const j = StepJournal.open(dir, armed.journal);
      const { from, to } = journalIds(j.view());
      return await rollBack(deps, j, userIdSteps(deps, from, to), by, from, to);
    }
    const report = await liveUserIdReport(deps, { toId: armed.toId });
    const plain = await liveUserIdReport(deps);
    if (plain.digest !== armed.digest || report.blockers.length) {
      const error = plain.digest !== armed.digest ? 'the report changed since it was armed' : report.blockers.join('; ');
      await deps.audit.record({ by, action: USER_ID_AUDIT_ACTIONS.migrated, target: `user:${LEGACY_OWNER_ID}`, outcome: 'failed', detail: { error } }).catch(() => undefined);
      return { ran: 'failed', error };
    }
    const from = LEGACY_OWNER_ID;
    const to = armed.toId;
    journalId = `${from}-to-${to}`;
    const steps = userIdSteps(deps, from, to);
    const j = StepJournal.create(dir, { kind: USER_ID_MIGRATION_KIND, id: journalId, planDigest: armed.digest, steps: steps.map((s) => s.id) }, deps.now);
    try {
      await j.run(armed.digest, steps);
    } catch (err) {
      const rb = await rollBack(deps, j, steps, by, from, to);
      return { ...rb, ran: 'failed', error: (err as Error).message };
    }
    return await done(deps, by, j.view(), from, to);
  } catch (err) {
    return { ran: 'failed', ...(journalId ? { journal: journalId } : {}), error: (err as Error).message };
  }
}

function journalIds(j: StepJournalFile): { from: string; to: string } {
  const m = /^([a-z0-9][a-z0-9._-]*?)-to-([0-9a-f-]{36})$/.exec(j.id);
  if (!m) throw new UserIdMigrationError('invalid', `journal ${j.id} does not name its ids`);
  return { from: m[1]!, to: m[2]! };
}

async function done(deps: UserIdMigrationDeps, by: AuditInput['by'], j: StepJournalFile, from: string, to: string): Promise<UserIdBootResult> {
  // The one migration audit row (spec §11); history rows keep the old id and resolve through the alias.
  await deps.audit.record({ by, action: USER_ID_AUDIT_ACTIONS.migrated, target: `user:${to}`, detail: { from, to, journal: j.id, digest: j.planDigest } }).catch(() => undefined);
  return { ran: 'migrated', journal: j.id };
}

async function rollBack(deps: UserIdMigrationDeps, j: StepJournal, steps: StepDef[], by: AuditInput['by'], from: string, to: string): Promise<UserIdBootResult> {
  const v = await j.rollback(steps);
  await deps.audit.record({ by, action: USER_ID_AUDIT_ACTIONS.rolledBack, target: `user:${from}`, detail: { from, to, journal: v.id } }).catch(() => undefined);
  return { ran: 'rolled-back', journal: v.id };
}

// ── finalization (the owner, explicitly; never a timer) ─────────────────────

export interface UserIdFinalizeReport { journal: string; from: string; to: string; checks: Array<{ check: string; ok: boolean }>; parkedKeys: number }

/** The validation finalize requires (also its dry run): read-only. */
export async function userIdFinalizeReport(deps: UserIdMigrationDeps, journal: string): Promise<UserIdFinalizeReport> {
  const dir = userIdMigrationDir(deps.dataDir);
  let j: StepJournalFile;
  try { j = StepJournal.open(dir, journal).view(); } catch { throw new UserIdMigrationError('invalid', `no journal ${journal}`); }
  const { from, to } = journalIds(j);
  const redis = deps.redis();
  let parked = 0;
  let legacyNamed = 0;
  const legacyKeys: string[] = [];
  for await (const k of scanValkeyKeys(redis as never)) {
    if (k.key.startsWith(LEGACY_PARK_PREFIX)) { parked++; continue; }
    const why = candidateWhy(k, from);
    const fam = why ? USER_ID_FAMILIES.find((f) => f.match.test(k.key)) : undefined;
    if (why && (!fam || keyPlanOf(fam, why) !== 'keep')) { legacyNamed++; if (legacyKeys.length < 20) legacyKeys.push(k.key); }
  }
  const ownerRaw = await redis.get(OWNER_INDEX_KEY);
  const checks = [
    { check: 'journal applied', ok: j.state === 'applied' },
    { check: `the owner index names ${to} and its record verifies as the owner`, ok: (await deps.users.isOwner(to)) && ownerRaw === deps.users.ownerIndexEntry(to) },
    { check: `the sealed alias ${from} -> ${to} verifies`, ok: (await deps.users.resolveUserAlias(from)) === to },
    { check: `no live key names ${from} outside history${legacyNamed ? ` (${legacyNamed}: ${legacyKeys.join(', ')}${legacyNamed > legacyKeys.length ? ', …' : ''})` : ''}`, ok: legacyNamed === 0 },
    { check: `no storage directory of ${from} is left`, ok: legacyStoragePaths(from, deps.homeSubpath, appHomeInstallations(deps.dataDir)).every((p) => !existsSync(join(deps.dataDir, p))) },
  ];
  return { journal: j.id, from, to, checks, parkedKeys: parked };
}

/**
 * Ends the rollback window: the parked old keys are deleted and the journal is finalized (it stays as
 * the record). Refused unless every check of `userIdFinalizeReport` holds. The alias stays forever.
 */
export async function finalizeUserIdMigration(deps: UserIdMigrationDeps, journal: string, by: AuditInput['by']): Promise<UserIdFinalizeReport & { deleted: number }> {
  const report = await userIdFinalizeReport(deps, journal);
  const failed = report.checks.filter((c) => !c.ok);
  if (failed.length) throw new UserIdMigrationError('not-validated', `not finalized: ${failed.map((c) => c.check).join('; ')}`);
  const redis = deps.redis();
  let deleted = 0;
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', `${LEGACY_PARK_PREFIX}*`, 'COUNT', 500);
    cursor = next;
    if (keys.length) deleted += await redis.del(...keys);
  } while (cursor !== '0');
  StepJournal.open(userIdMigrationDir(deps.dataDir), report.journal).finalize();
  await deps.audit.record({ by, action: USER_ID_AUDIT_ACTIONS.finalized, target: `user:${report.to}`, detail: { from: report.from, to: report.to, journal: report.journal, deleted } }).catch(() => undefined);
  return { ...report, deleted };
}
