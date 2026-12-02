/**
 * The dry-run report of the owner's `default` → UUIDv7 user-id migration
 * (D116 M2, plan §11 + N16): what the migration would touch, by key family
 * and storage path, and what blocks it. Read-only: it scans, classifies and
 * counts; it never writes (the owner confirms this report before the live
 * migration, and the run executes exactly its digest, `stepJournal.ts`).
 *
 * The inventory is generated, not hand-listed (plan §11 risk mitigation):
 *   - every Valkey key is scanned; a key whose NAME has the legacy id as a
 *     segment (`user:default`, `user/default:prefs`, `…:default:…`,
 *     `…@default`) or whose VALUE names it as an id (`"userId":"default"`,
 *     `"id":"default"` next to `"kind":"user"`, `user:default`, a bare
 *     `default` index value) is a candidate;
 *   - each candidate is classified by `USER_ID_FAMILIES` (owning module and
 *     planned action); one no family covers is `unclassified`, which BLOCKS
 *     the migration until a family (and its owner's re-key) is added;
 *   - the storage paths keyed by the id are probed (exists, entries).
 * Members whose ids are neither `default` nor UUIDv7 (legacy `u…` ids) are
 * counted for the owner's decision M-a; the report does not decide it.
 *
 * Plain data in and out; the readers are handed in (Valkey SCAN, fs), so the
 * same code runs at boot, from the CLI and in tests.
 */
import { createHash } from 'node:crypto';

export const LEGACY_OWNER_ID = 'default';

/** What the migration does with one family (plan §11 table). */
export type UserIdAction =
  | 're-seal'          // sealed record re-sealed under the new id (same MAC rules), old key kept read-only until finalize
  | 'rewrite-value'    // an index/pointer whose value names the id, rewritten to the new id
  | 'rename-key'       // a key whose name holds the id, moved to the new id's name
  | 'rewrite-subject'  // grants: subject rewritten through GrantStore (one audit event)
  | 'rebind'           // API keys: re-bound to the new id (audited)
  | 'revoke'           // login/client sessions: ended (the owner signs in again)
  | 'refuse-if-open'   // approvals/tickets: the migration refuses while one is open; history kept
  | 'keep-alias'       // history (audit): never rewritten, resolved through the sealed alias
  | 'module-rekey';    // a module's own state, re-keyed through that module's API

export interface UserIdFamily {
  id: string;
  /** The module that owns the state (it re-keys it; the migration never writes it directly). */
  owner: string;
  action: UserIdAction;
  /** Matches a candidate key name. */
  match: RegExp;
}

/**
 * The families known today (owners per `packages/core/AGENTS.md` state
 * ownership and the `kv-owner` registry). Order matters: first match wins.
 */
export const USER_ID_FAMILIES: readonly UserIdFamily[] = Object.freeze([
  { id: 'audit', owner: 'auth', action: 'keep-alias', match: /^audit:/ },
  { id: 'user-alias', owner: 'auth', action: 'keep-alias', match: /^ident:user:alias:/ },
  { id: 'migrated-legacy', owner: 'auth', action: 'keep-alias', match: /^ident:user-id-legacy:/ },
  { id: 'owner-index', owner: 'auth', action: 'rewrite-value', match: /^ident:owner$/ },
  { id: 'username-index', owner: 'auth', action: 'rewrite-value', match: /^ident:username:/ },
  { id: 'home-index', owner: 'auth', action: 'rename-key', match: /^ident:(user:home|home):/ },
  { id: 'user-tombstone', owner: 'auth', action: 'rename-key', match: /^ident:user:tomb:/ },
  { id: 'linux-identity', owner: 'identity', action: 'module-rekey', match: /^ident:linux:/ },
  // Records whose name starts with user: but are not per-user (security, runtimes, password policy, capability registry):
  // they name a user only as who changed them (attribution, history; sealed): kept, resolved through the alias.
  { id: 'user-policies', owner: 'security, runtimes, auth, capabilities', action: 'keep-alias', match: /^user:(policy|capabilities):/ },
  { id: 'user-record', owner: 'auth', action: 're-seal', match: /^user:[^:/]+(:profile)?$/ },
  { id: 'user-prefs', owner: 'users', action: 'module-rekey', match: /^user\/[^:]+:|^user:[^:]+:/ },
  { id: 'app-user-data', owner: 'users', action: 'module-rekey', match: /^app\/[^:]+\/u\/[^/:]+:/ },
  { id: 'grants', owner: 'auth', action: 'rewrite-subject', match: /^grant:/ },
  // The user slot of App Host bindings, installations, host records and labels (app-hosts `rekeyAppHostUser`).
  { id: 'app-hosts', owner: 'app-hosts', action: 'module-rekey', match: /^apphost:(bind|install|hosts|label):/ },
  // API keys are not bound to a user: `createdBy` is an attribution (history), resolved through the alias.
  { id: 'api-keys', owner: 'auth', action: 'keep-alias', match: /^apikey:/ },
  { id: 'login-sessions', owner: 'auth', action: 'revoke', match: /^usersess:/ },
  { id: 'client-sessions', owner: 'auth', action: 'revoke', match: /^client:/ },
  // Open approvals are cancelled (re-login, spec §11); decided ones are history.
  { id: 'approvals', owner: 'approvals', action: 'revoke', match: /^approval:/ },
  { id: 'user-scope', owner: 'scopes', action: 'module-rekey', match: /^os:scopes\// },
  { id: 'context', owner: 'context', action: 'module-rekey', match: /^context:/ },
  { id: 'notifications', owner: 'notifications', action: 'module-rekey', match: /^notif:/ },
]);

/**
 * What the migration does with one candidate key (system/userIdMigration.ts executes it):
 *   rename   the key's name holds the id: the value (re-sealed where sealed) moves to the new id's name,
 *            the old key is parked under `ident:user-id-legacy:` until finalize (never deleted automatically)
 *   rewrite  an index/pointer whose value names the id, rewritten in place
 *   keep     history (audit, attributions, the alias) or a revoked family: untouched
 *   blocked  the value names the id in a format no owner rewrites: the migration refuses (fail closed)
 */
export type UserIdKeyPlan = 'rename' | 'rewrite' | 'keep' | 'blocked';

/** Families whose VALUE the migration can rewrite (each by its owner's rule). */
const VALUE_REWRITE = new Set(['owner-index', 'username-index', 'home-index', 'linux-identity', 'grants', 'app-hosts']);

export function keyPlanOf(family: UserIdFamily, why: 'name' | 'value'): UserIdKeyPlan {
  if (family.action === 'keep-alias' || family.action === 'revoke') return 'keep';
  if (why === 'name') return 'rename';
  return VALUE_REWRITE.has(family.id) ? 'rewrite' : 'blocked';
}

/** The parked name of a renamed legacy key (until `aura admin user-id finalize`). */
export const LEGACY_PARK_PREFIX = 'ident:user-id-legacy:';

/** One scanned key: its name and, for a string or hash, its (bounded) text; binary/large values as null. */
export interface ScannedKey { key: string; type: string; text: string | null }

/** One storage path keyed by the id (relative to the data dir), as probed. */
export interface ProbedPath { path: string; exists: boolean; entries?: number; target?: { path: string; exists: boolean } }

export interface UserIdMigrationInput {
  /** Every key in Valkey (SCAN), with bounded values. */
  keys: AsyncIterable<ScannedKey> | Iterable<ScannedKey>;
  /** The storage paths keyed by the legacy id (see `legacyStoragePaths`), probed. */
  paths: readonly ProbedPath[];
  /** Every user id in the user store (for M-a). */
  userIds: readonly string[];
  /** Open approvals and setup/reset tickets naming the legacy id (the migration refuses while any is open). */
  open: { approvals: number; tickets: number };
  legacyId?: string;
  /** The new id the run would use (paths' targets are probed for it); absent before one is chosen. */
  toId?: string;
}

export interface UserIdFamilyRow { family: string; owner: string; action: UserIdAction; keys: number; sample: string[] }

export interface UserIdMigrationReport {
  v: 1;
  legacyId: string;
  families: UserIdFamilyRow[];
  /** Candidates no family covers: each blocks the migration (a module's state would be missed). */
  unclassified: Array<{ key: string; why: 'name' | 'value' }>;
  storage: ProbedPath[];
  members: { total: number; uuidv7: number; legacy: number; legacySample: string[] };
  blockers: string[];
  /** Open approvals: cancelled by the run (the owner signs in again); counted, never a blocker. */
  open: { approvals: number };
  /** Over the planned changes (sorted): the plan the owner confirms and the journal executes. */
  digest: string;
}

/**
 * The storage paths keyed by a user id (plan §11 "Storage dirs"), relative to the data dir. The user's home comes from
 * the Home Resolver's layout (`homeSubpath` = scopes `userHomeSubpath`, handed in by the caller: this Foundation leaf
 * computes no home path of its own, D96 P4).
 */
export function legacyStoragePaths(userId: string, homeSubpath: (userId: string) => string, appHomeInstallations: readonly string[] = []): string[] {
  return [
    homeSubpath(userId),
    `scopes/users/${userId}`,
    `aura/workspaces/${userId}`,
    ...appHomeInstallations.map((i) => `aura/apphomes/${i}/users/${userId}`),
  ];
}

/**
 * A key name as the report shows it: a long opaque segment (a session id, a
 * token, a hash) is masked to a short digest, so the report never carries a
 * credential; UUIDs and ordinary names stay readable.
 */
export function redactKey(key: string): string {
  return key.replace(/[A-Za-z0-9_.-]{20,}/g, (seg) => (UUID_ANY.test(seg) ? seg : `…${createHash('sha256').update(seg).digest('hex').slice(0, 8)}`));
}
const UUID_ANY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const UUIDV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Why a key is a candidate (its name or its value names the legacy id), or null. */
export function candidateWhy(k: ScannedKey, legacyId: string): 'name' | 'value' | null {
  const id = esc(legacyId);
  if (new RegExp(`(^|[:/@])${id}([:/@]|$)`).test(k.key)) return 'name';
  const t = k.text;
  if (t === null) return null;
  if (t === legacyId) return 'value';
  if (new RegExp(`(^|[^A-Za-z0-9_])user:${id}(@|[^A-Za-z0-9_-]|$)`).test(t)) return 'value';
  if (new RegExp(`"(userId|ownerId|owner|by|target|subjectId)"\\s*:\\s*"${id}"`).test(t)) return 'value';
  if (new RegExp(`"kind"\\s*:\\s*"user"\\s*,\\s*"id"\\s*:\\s*"${id}"|"id"\\s*:\\s*"${id}"\\s*,\\s*"kind"\\s*:\\s*"user"`).test(t)) return 'value';
  // A sealed pointer `<userId>\n<MAC>` (ident:owner, indexes).
  if (new RegExp(`^${id}\\n`).test(t)) return 'value';
  return null;
}

export async function userIdMigrationReport(input: UserIdMigrationInput): Promise<UserIdMigrationReport> {
  const legacyId = input.legacyId ?? LEGACY_OWNER_ID;
  const rows = new Map<string, UserIdFamilyRow>();
  const unclassified: UserIdMigrationReport['unclassified'] = [];
  const planned: string[] = [];
  const blocked: string[] = [];
  for await (const k of input.keys) {
    const why = candidateWhy(k, legacyId);
    if (!why) continue;
    const fam = USER_ID_FAMILIES.find((f) => f.match.test(k.key));
    if (!fam) { unclassified.push({ key: redactKey(k.key), why }); continue; }
    const plan = keyPlanOf(fam, why);
    if (plan === 'blocked') blocked.push(`${fam.id}: ${redactKey(k.key)}`);
    if (plan !== 'keep') planned.push(`${plan} ${k.key}`);
    const r = rows.get(fam.id) ?? { family: fam.id, owner: fam.owner, action: fam.action, keys: 0, sample: [] };
    r.keys++;
    if (r.sample.length < 5) r.sample.push(redactKey(k.key));
    rows.set(fam.id, r);
  }
  const families = [...rows.values()].sort((a, b) => a.family.localeCompare(b.family));
  for (const r of families) r.sample.sort();
  unclassified.sort((a, b) => a.key.localeCompare(b.key));
  const legacy = input.userIds.filter((u) => u !== legacyId && !UUIDV7.test(u));
  const members = {
    total: input.userIds.length, uuidv7: input.userIds.filter((u) => UUIDV7.test(u)).length,
    legacy: legacy.length, legacySample: [...legacy].sort().slice(0, 5),
  };
  const blockers: string[] = [];
  if (!input.userIds.includes(legacyId)) blockers.push(`no user ${legacyId}: nothing to migrate`);
  if (unclassified.length) blockers.push(`${unclassified.length} key(s) name ${legacyId} but no family owns them (add the family and its owner's re-key first)`);
  blocked.sort();
  if (blocked.length) blockers.push(`${blocked.length} key(s) name ${legacyId} in a value no owner rewrites: ${blocked.slice(0, 5).join(', ')}`);
  if (input.open.tickets) blockers.push(`${input.open.tickets} open setup/reset ticket(s): none may be pending`);
  const storage = [...input.paths].sort((a, b) => a.path.localeCompare(b.path));
  if (input.toId) {
    for (const p of storage) {
      if (p.exists && p.target?.exists) blockers.push(`${p.path}: its target ${p.target.path} exists already`);
    }
  }
  const body = { v: 1 as const, legacyId, families, unclassified, storage, members, blockers };
  // The digest binds what the run changes (the planned key names, storage, members, blockers), not the
  // counts of history and revoked families (audit rows and sessions come and go while the owner reviews).
  const stable = { ...body, families: families.filter((f) => f.action !== 'keep-alias' && f.action !== 'revoke'), planned: planned.sort() };
  const digest = createHash('sha256').update(JSON.stringify(stable)).digest('hex');
  return { ...body, open: { approvals: input.open.approvals }, digest };
}

/** The Valkey calls the scan needs (an ioredis client; tests fake it). */
export interface KeyScanClient {
  scan(cursor: string, ...args: Array<string | number>): Promise<[string, string[]]>;
  type(key: string): Promise<string>;
  strlen(key: string): Promise<number>;
  get(key: string): Promise<string | null>;
  hgetall(key: string): Promise<Record<string, string>>;
  lrange(key: string, start: number, stop: number): Promise<string[]>;
  smembers(key: string): Promise<string[]>;
  zrange(key: string, start: number, stop: number): Promise<string[]>;
}

/** Values longer than this are not read (null text): only their key name is classified. */
export const SCAN_VALUE_MAX = 256 * 1024;

/**
 * Every key in Valkey with a bounded text of its value (read-only: SCAN, TYPE
 * and reads; never KEYS, never a write). A list or sorted set is read up to
 * 1000 entries, a set or hash whole when small.
 */
export async function* scanValkeyKeys(redis: KeyScanClient, batch = 500): AsyncGenerator<ScannedKey> {
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'COUNT', batch);
    cursor = next;
    for (const key of keys) {
      const type = await redis.type(key);
      let text: string | null = null;
      try {
        if (type === 'string') text = (await redis.strlen(key)) <= SCAN_VALUE_MAX ? await redis.get(key) : null;
        else if (type === 'hash') text = JSON.stringify(await redis.hgetall(key));
        else if (type === 'list') text = (await redis.lrange(key, 0, 999)).join('\n');
        else if (type === 'set') text = (await redis.smembers(key)).slice(0, 1000).join('\n');
        else if (type === 'zset') text = (await redis.zrange(key, 0, 999)).join('\n');
      } catch { text = null; }
      if (text !== null && text.length > SCAN_VALUE_MAX) text = text.slice(0, SCAN_VALUE_MAX);
      yield { key, type, text };
    }
  } while (cursor !== '0');
}
