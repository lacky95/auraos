/**
 * The user accounts (D5, D16, D82, D83; Phase 5 I.2). `/api/kv` cannot reach
 * the `user:` or `ident:` namespaces.
 *
 *   user:<userId>              sealed JSON v2 { v: 2, id, username, role: 'owner'|'member', createdAt,
 *                                               disabled, passwordHash: string|null, externalIdentities: [], mac }
 *   ident:username:<username>  STRING <userId>  (the username index; only authentication reads it)
 *   ident:user:tomb:<userId>   STRING "retired" (never reused; written only by a future explicit delete)
 *
 * The owner keeps `id = default` (D47 rule 2) and is created only by
 * `createOwner` (the setup code): exactly one owner, and it always has a
 * password (break-glass, D83 §3). New members get a UUIDv7 (D116 Q0, opaque,
 * never derived from the username); members created before keep their
 * `u` + 15 base32 id. Usernames follow the one username policy
 * (identity/usernamePolicy.ts, D116 Q1-Q3).
 *
 * Each record carries a MAC from identity.key over its key and every field,
 * so a Valkey writer cannot swap the hash, username or role, move a record
 * to another id, or plant an external identity link. A record that fails the
 * MAC never authenticates, and the owner's still counts as an existing owner
 * so setup cannot replace it. Only `recoverOwnerPassword`, with a claimed
 * reset ticket, can re-seal the owner's. `externalIdentities` is reserved for
 * D83 §4 and must be empty in Phase 5: a record holding anything else does
 * not unseal.
 *
 * The v1 owner record (before I.2: no `v`, a MAC over the fixed owner key) is
 * still read for one release and re-sealed as v2 by `migrateRecords` at boot.
 *
 * Passwords use async scrypt with its parameters in the hash string. Hashing is
 * serialized and login attempts are rate limited BEFORE any hashing, because
 * each hash costs about 128 MiB.
 */
import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { Redis } from '@aura/kv-store';
import { consumeClaimedTicket, isClaimedTicket } from './claimedTickets.js';
import { IDENTITY_AUDIT_ACTIONS, userAttribution, type AuditInput } from './AdminAudit.js';
import { deriveIdentitySubkey, IdentityKeyError, identityKeyStatus, type IdentityKeyStatus, type RekeyCounts } from './identityKey.js';
import {
  LEGACY_OWNER_ID,
  type LoginSessions, type PasswordCheck, type SetupTicket, type UserAccount, type UserProfiles, type UserStore,
} from './identityContracts.js';
import { PROFILE_FIELDS, PROFILE_FIELD_NAMES, type ProfileFieldName, type UserProfile } from '../users/profileRegistry.js';
import { readUserPref, userPrefsNamespace, type UserDataKv } from '../users/userData.js';
import {
  DEFAULT_PASSWORD_POLICY, PASSWORD_MAX_BYTES, parsePasswordPolicy, passwordViolation,
  type PasswordPolicy, type PasswordRule,
} from './passwordPolicy.js';
import type { ChangeAttribution, UserRole } from './types.js';
import { LEGACY_USERNAME_PATTERN, linuxAccountName, normalizeUsername, validateNewUsername } from '../identity/usernamePolicy.js';

export const userRecordKey = (userId: string): string => `user:${userId}`;
/** The record of an owner from before D116 M1 (its v1 MAC covered this fixed key). Data, never a rule. */
export const LEGACY_OWNER_RECORD_KEY = userRecordKey(LEGACY_OWNER_ID);
/**
 * D116 M1: the sealed owner index, `<userId>\n<MAC>`: which account is the owner. Written once at boot
 * (`ensureOwnerId`: an installation from before M1 keeps `default`, a fresh one gets a UUIDv7 that the
 * owner setup then uses); the owner's privileges still come from its own MAC'd record (`role: 'owner'`).
 */
export const OWNER_INDEX_KEY = 'ident:owner';
/** The username index (I.2): authentication's one lookup from a name to an id. */
export const usernameIndexKey = (username: string): string => `ident:username:${username}`;
/**
 * D116 Q7: a personal home path (`/home/<segment>`) and the account it is assigned to. Written once at
 * creation (or by the boot migration), never moved by a rename, never deleted except by an explicit
 * authorized release; independent of the username index.
 */
export const homePathIndexKey = (segment: string): string => `ident:home:${segment}`;
/** D116: the user's assigned personal home path, `<path>\n<mac>` (MAC'd with the identity key). */
export const userHomeKey = (userId: string): string => `ident:user:home:${userId}`;
/** Reserved: a retired user id, never handed out again. Nothing writes it in Phase 5. */
export const userTombstoneKey = (userId: string): string => `ident:user:tomb:${userId}`;
/**
 * D116 M2: a migrated user id's permanent sealed alias, `<newId>\n<MAC>`: historical references (audit
 * rows, approvals, attributions) keep naming the old id and resolve through it. Never deleted.
 */
export const userAliasKey = (legacyId: string): string => `ident:user:alias:${legacyId}`;
/** The profile record (D46), versioned. Not sealed: it holds nothing that grants anything. */
export const profileKey = (userId: string): string => `user:${userId}:profile`;
/** The sealed password policy (passwordPolicy.ts). Missing means the defaults. */
export { PASSWORD_POLICY_KEY } from './keys.js';
import { PASSWORD_POLICY_KEY } from './keys.js';
/** Names an existing account may carry (sign-in and recovery lookups); new names: `validateNewUsername`. */
export const USERNAME_PATTERN = LEGACY_USERNAME_PATTERN;
/**
 * Every local user id: the owner's `default` and the generated ones. It fits
 * the instance owner label, the GrantStore id and `aura-term-<userId>` (C10).
 */
export const USER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** A generated id (D116 Q0): a lowercase UUIDv7. */
export const GENERATED_USER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** The generated ids of members created before D116 (`u` + 15 base32): kept, never re-issued. */
export const LEGACY_GENERATED_USER_ID_PATTERN = /^u[a-z2-7]{15}$/;
export const USER_RECORD_VERSION = 2;
export const LOGIN_ATTEMPTS_PER_KEY_PER_MINUTE = 10;

const SCRYPT = { N: 2 ** 17, r: 8, p: 1, keyLen: 32, saltLen: 16 } as const;
const SCRYPT_MAXMEM = 256 * 1024 * 1024;
const MAX_QUEUED_VERIFIES = 8;
/** Compare-and-set, so a concurrent change is never overwritten. */
const SET_IF_UNCHANGED = `if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('SET', KEYS[1], ARGV[2]) return 1 end return 0`;
/**
 * A new account: record and index together, or nothing. KEYS: record, index,
 * tombstone, home index, user home[, owner index]; ARGV: sealed record, its id, home entry[, the owner
 * index entry it must still hold]. Returns {'ok'} | {'existing',
 * <userId>} (another account holds the username) | {'collision'} (the id is
 * taken: try another). An index entry already naming this id (the owner's,
 * left behind by a removed record) is rewritten.
 */
const CREATE_ACCOUNT = `
if KEYS[6] and redis.call('GET', KEYS[6]) ~= ARGV[4] then return {'collision'} end
local holder = redis.call('GET', KEYS[2])
if holder and holder ~= ARGV[2] then return {'existing', holder} end
if redis.call('EXISTS', KEYS[1]) == 1 or redis.call('EXISTS', KEYS[3]) == 1 then return {'collision'} end
local home = redis.call('GET', KEYS[4])
if home and home ~= ARGV[2] then return {'home-taken', home} end
redis.call('SET', KEYS[1], ARGV[1])
redis.call('SET', KEYS[2], ARGV[2])
redis.call('SET', KEYS[4], ARGV[2])
redis.call('SET', KEYS[5], ARGV[3])
return {'ok'}
`;
/**
 * D116 Q4/Q6: a rename. KEYS: record, new name's index, old name's index; ARGV: the record as read,
 * the re-sealed record, the id. {'ok'} | {'taken'} (another account holds the name) | {'conflict'}
 * (the record changed). The old name is free at once (no tombstone, Q6); the home path is untouched.
 */
const RENAME_ACCOUNT = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return {'conflict'} end
local holder = redis.call('GET', KEYS[2])
if holder and holder ~= ARGV[3] then return {'taken'} end
redis.call('SET', KEYS[1], ARGV[2])
redis.call('SET', KEYS[2], ARGV[3])
if KEYS[3] ~= KEYS[2] and redis.call('GET', KEYS[3]) == ARGV[3] then redis.call('DEL', KEYS[3]) end
return {'ok'}
`;
/** D116 boot migration: a home path for an account that has none. KEYS: index, user home; ARGV: id, entry. */
const ASSIGN_HOME = `
if redis.call('EXISTS', KEYS[2]) == 1 then return 'has' end
local holder = redis.call('GET', KEYS[1])
if holder and holder ~= ARGV[1] then return 'taken' end
redis.call('SET', KEYS[1], ARGV[1])
redis.call('SET', KEYS[2], ARGV[2])
return 'ok'
`;

export class UserStoreError extends Error {
  constructor(
    readonly code: 'invalid-username' | 'home-path-taken' | 'username-taken' | 'invalid-password' | 'invalid-policy' | 'invalid-role',
    message: string,
    /** For `invalid-password`: the rule the password broke. */
    readonly rule?: PasswordRule,
  ) {
    super(message);
    this.name = 'UserStoreError';
  }
}

/** The record as stored (v2), without its MAC. */
interface StoredUser extends UserAccount {
  /** Null: no local password yet (an enrolment is pending). Never null for the owner. */
  passwordHash: string | null;
  /** Reserved (D83 §4): always empty in Phase 5. */
  externalIdentities: [];
}

export type OwnerRecoveryResult =
  | {
    ok: true;
    user: UserAccount;
    /** False when the old record failed its MAC, so the username came from the ticket. */
    recordTrusted: boolean;
    /** Null when the password changed but revoking sessions failed. */
    sessionsRevoked: number | null;
  }
  | { ok: false; reason: 'invalid-ticket' | 'no-owner' | 'username-mismatch' | 'identity-key-unavailable' | 'conflict' };

/** `invalid` covers a wrong current password and a caller that is not the enabled owner. */
export type OwnerCredentialRefusal = { ok: false; reason: 'invalid' | 'rate-limited' | 'conflict' };

export type PasswordChangeResult =
  | {
    ok: true;
    /** The owner's other sessions that were signed out; null when revoking failed. */
    sessionsRevoked: number | null;
  }
  | OwnerCredentialRefusal;

export type PasswordPolicyChangeResult =
  | { ok: true; previous: PasswordPolicy; policy: PasswordPolicy }
  | OwnerCredentialRefusal;

export interface OwnerRecoveryEvent {
  userId: string;
  username: string;
  recordTrusted: boolean;
  usernameSource: 'record' | 'ticket';
  sessionsRevoked: number | null;
}

/** What `migrateRecords` found and did at boot. Never a record's contents. */
export interface UserRecordMigration {
  /** The owner record was v1 and is now v2. */
  resealed: boolean;
  /** Usernames whose index entry was written. */
  indexed: number;
  /** The owner record failed its MAC (left as it is) or is missing. */
  owner: 'v2' | 'missing' | 'untrusted';
  /** An index entry names another id than the record that holds the name. */
  conflicts: number;
}

/** `diagnose/identity-accounts`: the account invariants, by id only. */
export interface AccountsCheck {
  users: number;
  owners: number;
  members: number;
  disabled: number;
  /** Each names a user id or an index entry by its id, never a hash or a username. */
  findings: string[];
}

function deriveKey(password: string, salt: Buffer, N: number, r: number, p: number, keyLen: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keyLen, { N, r, p, maxmem: SCRYPT_MAXMEM }, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

// One hash at a time across the process, with a bounded queue for logins.
let hashTail: Promise<unknown> = Promise.resolve();
let queuedVerifies = 0;

function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = hashTail.then(fn, fn);
  hashTail = run.catch(() => undefined);
  return run;
}

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SCRYPT.saltLen);
  const key = await serialized(() => deriveKey(password, salt, SCRYPT.N, SCRYPT.r, SCRYPT.p, SCRYPT.keyLen));
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

async function checkHash(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [N, r, p] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
  if (![N, r, p].every(Number.isInteger) || N < 2 ** 14 || N > SCRYPT.N || (N & (N - 1)) !== 0) return false;
  if (r < 1 || r > 16 || p < 1 || p > 4 || 128 * N * r * p > SCRYPT_MAXMEM / 2) return false;
  const salt = Buffer.from(parts[4]!, 'base64url');
  const want = Buffer.from(parts[5]!, 'base64url');
  if (salt.length === 0 || want.length !== SCRYPT.keyLen) return false;
  const got = await serialized(() => deriveKey(password, salt, N, r, p, want.length));
  return timingSafeEqual(got, want);
}

/** Same work as a real check. Its all-zero key is never compared as a success. */
const dummyHash = (): string =>
  `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${randomBytes(SCRYPT.saltLen).toString('base64url')}$${Buffer.alloc(SCRYPT.keyLen).toString('base64url')}`;

const accountOf = ({ passwordHash: _omit, externalIdentities: _ext, ...account }: StoredUser): UserAccount => account;

/**
 * A fresh user id (C10, D116 Q0): a UUIDv7 (RFC 9562: 48-bit Unix ms, version 7,
 * 74 random bits), lowercase, opaque, never derived from the username.
 */
export function generateUserId(now: number = Date.now()): string {
  const b = randomBytes(16);
  const ms = BigInt(Math.max(0, Math.floor(now)));
  for (let i = 0; i < 6; i++) b[i] = Number((ms >> BigInt(8 * (5 - i))) & 0xffn);
  b[6] = (b[6]! & 0x0f) | 0x70;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** D116: a personal home path, `/home/<one segment>`. */
const HOME_PATH_RE = /^\/home\/[a-z_][a-z0-9_-]{0,31}$/;

function homeTaken(username: string): UserStoreError {
  return new UserStoreError('home-path-taken', `the home path /home/${username} is assigned to another account; choose another username`);
}

function assertNewUsername(raw: unknown): string {
  const c = validateNewUsername(raw);
  if (!c.ok) throw new UserStoreError('invalid-username', c.message);
  return c.username;
}

/** The id a record key names, or null for any other `user:` key (profiles, the policy). */
function userIdOfKey(key: string): string | null {
  const id = key.slice('user:'.length);
  return key.startsWith('user:') && USER_ID_PATTERN.test(id) && id !== 'policy' ? id : null;
}

const RULE_MESSAGES: Record<PasswordRule, (p: PasswordPolicy) => string> = {
  length: (p) => `password must have at least ${p.minLength} characters`,
  'max-bytes': () => `password must be at most ${PASSWORD_MAX_BYTES} bytes`,
  classes: (p) => `password must use at least ${p.requiredClasses} of lowercase, uppercase, digits and other characters`,
  username: () => 'password must differ from the username',
};

/** The one check for a new password: setup, recovery and change all call it. */
function assertPassword(
  password: unknown,
  opts: { username?: string; policy: PasswordPolicy },
): asserts password is string {
  const rule = passwordViolation(password, opts);
  if (rule) throw new UserStoreError('invalid-password', RULE_MESSAGES[rule](opts.policy), rule);
}

const policyEquals = (a: PasswordPolicy, b: PasswordPolicy) =>
  a.minLength === b.minLength && a.requiredClasses === b.requiredClasses && a.differFromUsername === b.differFromUsername;

/** Display-only metadata from a record that failed its MAC. */
function untrustedCreatedAt(raw: string, fallback: number): number {
  try {
    const t = (JSON.parse(raw) as { createdAt?: unknown }).createdAt;
    return typeof t === 'number' && Number.isSafeInteger(t) && t > 0 && t <= fallback ? t : fallback;
  } catch {
    return fallback;
  }
}

export interface ValkeyUserStoreOptions {
  identityKeyFile: string;
  redis: () => Redis;
  now?: () => number;
  /** A stored record failed its MAC. Never receives record contents. */
  onTampered?: () => void;
  /** identity.key is unusable, so password login is disabled. Reported once per outage. */
  onIdentityKeyError?: (err: IdentityKeyError) => void;
  /** Required by the password resets (the user's sessions) and `changeOwnerPassword` (the owner's others). */
  sessions?: Pick<LoginSessions, 'revokeByUser'>;
  /** Audit hook for a completed owner recovery. Its failure never undoes the recovery. */
  onOwnerRecovered?: (e: OwnerRecoveryEvent) => Promise<void> | void;
  /** The audit trail for account, password and policy changes. Its failure never undoes the change. */
  audit?: { record(entry: AuditInput): Promise<unknown> };
  /** The stored password policy failed its MAC, so the defaults apply. Reported once per record. */
  onPolicyTampered?: () => void;
  /** Stream I: a new member gets its Linux identity eagerly (`createUser`). */
  identity?: { ensureUser(userId: string): Promise<unknown> };
  /** D87 B1: a disabled user's shell screens end with the account (`setDisabled`). */
  clientSessions?: { endBy(sel: { userId: string }): Promise<number> };
}

export class ValkeyUserStore implements UserStore, UserProfiles {
  private readonly redis: () => Redis;
  private readonly now: () => number;
  private readonly identityKeyFile: string;
  private readonly onTampered?: () => void;
  private readonly onIdentityKeyError?: (err: IdentityKeyError) => void;
  private readonly sessions?: Pick<LoginSessions, 'revokeByUser'>;
  private readonly onOwnerRecovered?: (e: OwnerRecoveryEvent) => Promise<void> | void;
  private readonly audit?: { record(entry: AuditInput): Promise<unknown> };
  private readonly onPolicyTampered?: () => void;
  private readonly identity?: { ensureUser(userId: string): Promise<unknown> };
  private readonly clientSessions?: { endBy(sel: { userId: string }): Promise<number> };
  private keyErrorReported = false;
  /** Digest of the last bad record, so one tampering is reported once. */
  private reportedTamper: string | null = null;
  /** The same for the policy record. */
  private reportedPolicyTamper: string | null = null;
  private epoch = 0;
  /** D116 M1: the owner index's id, loaded at boot (`ensureOwnerId`). */
  private cachedOwnerId: string | null = null;

  constructor(opts: ValkeyUserStoreOptions) {
    this.identityKeyFile = opts.identityKeyFile;
    this.redis = opts.redis;
    this.now = opts.now ?? Date.now;
    this.onTampered = opts.onTampered;
    this.onIdentityKeyError = opts.onIdentityKeyError;
    this.sessions = opts.sessions;
    this.onOwnerRecovered = opts.onOwnerRecovered;
    this.audit = opts.audit;
    this.onPolicyTampered = opts.onPolicyTampered;
    this.identity = opts.identity;
    this.clientSessions = opts.clientSessions;
  }

  /** v2: the record key and every field, `externalIdentities` included. */
  private mac(u: StoredUser): Buffer {
    const key = deriveIdentitySubkey(this.identityKeyFile, 'user-record');
    const canonical = JSON.stringify([
      userRecordKey(u.id), USER_RECORD_VERSION, u.id, u.username, u.passwordHash, u.role, u.createdAt, u.disabled, u.externalIdentities,
    ]);
    return createHmac('sha256', key).update(canonical).digest();
  }

  /** v1 (before I.2), read for one release: the owner only, over the fixed owner key. */
  private macV1(u: StoredUser): Buffer {
    const key = deriveIdentitySubkey(this.identityKeyFile, 'user-record');
    const canonical = JSON.stringify([LEGACY_OWNER_RECORD_KEY, u.id, u.username, u.passwordHash, u.role, u.createdAt, u.disabled]);
    return createHmac('sha256', key).update(canonical).digest();
  }

  /** D116: a personal home path entry, bound to its account by a MAC (a Valkey writer can't move it). */
  private homeEntry(userId: string, path: string): string {
    return `${path}\n${this.homeMac(userId, path)}`;
  }

  private homeMac(userId: string, path: string): string {
    const key = deriveIdentitySubkey(this.identityKeyFile, 'user-home');
    return createHmac('sha256', key).update(JSON.stringify([userHomeKey(userId), userId, path])).digest('base64url');
  }

  /**
   * D116: the account's assigned personal home path (`/home/<segment>`, fixed at creation, never
   * moved by a rename), or null when none is assigned or its entry does not verify (fail closed).
   */
  async homePathOf(userId: string): Promise<string | null> {
    if (typeof userId !== 'string' || !USER_ID_PATTERN.test(userId)) return null;
    const raw = await this.redis().get(userHomeKey(userId));
    if (!raw) return null;
    const [path, mac] = raw.split('\n');
    if (!path || !mac || !HOME_PATH_RE.test(path)) return null;
    let want: string;
    try { want = this.homeMac(userId, path); } catch { return null; }
    const a = Buffer.from(mac); const b = Buffer.from(want);
    return a.length === b.length && timingSafeEqual(a, b) ? path : null;
  }

  private seal(u: StoredUser): string {
    if (u.role === 'owner' && u.passwordHash === null) throw new Error('the owner always has a password');
    return JSON.stringify({ v: USER_RECORD_VERSION, ...u, mac: this.mac(u).toString('base64url') });
  }

  private reportKeyError(err: IdentityKeyError): void {
    if (this.keyErrorReported) return;
    this.keyErrorReported = true;
    this.onIdentityKeyError?.(err);
  }

  /**
   * Moves after each password recovery or change, before sessions are revoked. A
   * login that checked the old password compares this after issuing: either
   * the revoke removed its session, or it sees the change and revokes it.
   */
  credentialEpoch(): number {
    return this.epoch;
  }

  /** For status routes: `malformed` means password login is disabled. */
  identityKeyStatus(): IdentityKeyStatus {
    return identityKeyStatus(this.identityKeyFile);
  }

  /** The record at `key` if its MAC is valid, with its version. */
  private unsealVersioned(key: string, raw: string | null, report = true): { user: StoredUser; v: 1 | 2 } | null {
    if (!raw) return null;
    try {
      const o = JSON.parse(raw) as Partial<StoredUser> & { mac?: unknown; v?: unknown };
      const v1 = o.v === undefined;
      if (!v1 && o.v !== USER_RECORD_VERSION) throw new Error('version');
      const role = o.role;
      const hash = o.passwordHash;
      if (typeof o.id !== 'string' || userRecordKey(o.id) !== key || typeof o.username !== 'string'
        || (role !== 'owner' && role !== 'member') || typeof o.createdAt !== 'number' || typeof o.disabled !== 'boolean'
        || typeof o.mac !== 'string') throw new Error('shape');
      // v1 was the owner's alone; the owner always has a password (break-glass).
      if (v1 && (role !== 'owner' || key !== LEGACY_OWNER_RECORD_KEY)) throw new Error('shape');
      if (hash !== null && typeof hash !== 'string') throw new Error('shape');
      if ((v1 || role === 'owner') && typeof hash !== 'string') throw new Error('owner without a password');
      // Reserved (D83 §4): nothing may plant an external identity link before the feature exists.
      if (!v1 && !(Array.isArray(o.externalIdentities) && o.externalIdentities.length === 0)) throw new Error('external identities');
      const u: StoredUser = {
        id: o.id, username: o.username, passwordHash: hash as string | null,
        role: role as UserRole, createdAt: o.createdAt, disabled: o.disabled, externalIdentities: [],
      };
      const given = Buffer.from(o.mac, 'base64url');
      const want = v1 ? this.macV1(u) : this.mac(u);
      this.keyErrorReported = false;
      if (given.length !== want.length || !timingSafeEqual(given, want)) throw new Error('mac');
      return { user: u, v: v1 ? 1 : 2 };
    } catch (err) {
      if (err instanceof IdentityKeyError) {
        if (report) this.reportKeyError(err);
        return null;
      }
      if (!report) return null;
      const digest = createHash('sha256').update(raw).digest('hex');
      if (digest !== this.reportedTamper) {
        this.reportedTamper = digest;
        this.onTampered?.();
      }
      return null;
    }
  }

  private unseal(key: string, raw: string | null, report = true): StoredUser | null {
    return this.unsealVersioned(key, raw, report)?.user ?? null;
  }

  private async readUser(userId: string): Promise<{ raw: string; user: StoredUser } | null> {
    if (typeof userId !== 'string' || !USER_ID_PATTERN.test(userId)) return null;
    const raw = await this.redis().get(userRecordKey(userId));
    const user = raw ? this.unseal(userRecordKey(userId), raw) : null;
    return raw && user ? { raw, user } : null;
  }

  private ownerIndexMac(userId: string): string {
    const key = deriveIdentitySubkey(this.identityKeyFile, 'owner-index');
    return createHmac('sha256', key).update(JSON.stringify([OWNER_INDEX_KEY, userId])).digest('base64url');
  }

  private ownerEntry(userId: string): string {
    return `${userId}\n${this.ownerIndexMac(userId)}`;
  }

  /** The owner index entry: its id and whether its MAC holds (false also when identity.key is unusable). */
  private parseOwnerEntry(raw: string | null): { id: string; verified: boolean } | null {
    if (!raw) return null;
    const [id, mac] = raw.split('\n');
    if (!id || !USER_ID_PATTERN.test(id)) return null;
    let want = '';
    try { want = this.ownerIndexMac(id); } catch { return { id, verified: false }; }
    const a = Buffer.from(mac ?? ''); const b = Buffer.from(want);
    return { id, verified: a.length === b.length && timingSafeEqual(a, b) };
  }

  /**
   * D116 M1 (boot, before anything spawns): the owner's id, from the sealed owner index; written once when
   * there is none: the installation's existing owner record (`default`, from before M1) keeps its id, a
   * fresh installation gets a UUIDv7 that `createOwner` then uses (`reserve: false`: none is reserved, null).
   * Cached for `knownOwnerId()`. Throws when
   * the index can't be written or read back (the kernel then can't place the owner's state: fail closed).
   */
  async ensureOwnerId(opts: { reserve?: boolean } = {}): Promise<string | null> {
    const r = this.redis();
    let found = this.parseOwnerEntry(await r.get(OWNER_INDEX_KEY));
    if (!found) {
      // An existing owner keeps its id: one from before M1 (`default`), or one whose index was lost (any record
      // that verifies with role owner); only an installation with no owner at all reserves a new UUIDv7.
      const existing = (await r.exists(LEGACY_OWNER_RECORD_KEY)) > 0 ? LEGACY_OWNER_ID
        : (await this.listUsers()).find((u) => u.role === 'owner')?.id ?? null;
      // Only the boot step and the owner setup reserve a new id; the record migration never does.
      if (!existing && opts.reserve === false) return null;
      const id = existing ?? generateUserId(this.now());
      await r.set(OWNER_INDEX_KEY, this.ownerEntry(id), 'NX');
      found = this.parseOwnerEntry(await r.get(OWNER_INDEX_KEY));
      if (!found) throw new Error('the owner index could not be written');
    }
    // An index that fails its MAC (identity.key replaced) still locates the owner's state; the owner's
    // privileges need its MAC'd record (getOwner), and recovery re-seals both.
    if (!found.verified) this.onTampered?.();
    this.cachedOwnerId = found.id;
    return found.id;
  }

  /**
   * The owner's id as the boot loaded it (`ensureOwnerId`), for synchronous callers that place or attribute
   * the owner's state (`ownerUserId()`); null before. Never a privilege: that is the record's role.
   */
  knownOwnerId(): string | null {
    return this.cachedOwnerId;
  }

  /** Carries the loaded owner id into a replacement store (auth services re-created at runtime). */
  adoptOwnerId(id: string | null): void {
    if (id && !this.cachedOwnerId && USER_ID_PATTERN.test(id)) this.cachedOwnerId = id;
  }

  /** The account the owner index names (verified), else an owner record from before M1; null when none. */
  private async ownerLocation(): Promise<string | null> {
    const r = this.redis();
    const found = this.parseOwnerEntry(await r.get(OWNER_INDEX_KEY));
    if (found) {
      if (!found.verified) return null;
      this.cachedOwnerId = found.id;
      return found.id;
    }
    return (await r.exists(LEGACY_OWNER_RECORD_KEY)) > 0 ? LEGACY_OWNER_ID : null;
  }

  /** Whether `userId` is the owner: its own record verifies with `role: 'owner'` and the owner index names it. */
  async isOwner(userId: string): Promise<boolean> {
    const u = (await this.readUser(userId))?.user;
    return !!u && u.role === 'owner' && (await this.ownerLocation()) === userId;
  }

  /**
   * Whether the owner exists (first-run setup is closed). Also true when the owner's record or index fails its
   * MAC (identity.key replaced): setup never reopens over an owner; recovery is `aura user reset-password`.
   */
  async hasOwner(): Promise<boolean> {
    const id = await this.recoveryOwnerId();
    return !!id && (await this.redis().exists(userRecordKey(id))) > 0;
  }

  async getOwner(): Promise<UserAccount | null> {
    const id = await this.ownerLocation();
    const u = id ? (await this.readUser(id))?.user : null;
    return u && u.role === 'owner' ? accountOf(u) : null;
  }

  /** The account `userId` names, any role (C1). Null for an unknown id or a record that fails its MAC. */
  async getUser(userId: string): Promise<UserAccount | null> {
    const u = (await this.readUser(userId))?.user;
    return u ? accountOf(u) : null;
  }

  /** The id the username index names, or null. Authentication's lookup only. */
  async userIdOf(username: string): Promise<string | null> {
    const name = typeof username === 'string' ? normalizeUsername(username) : '';
    if (!USERNAME_PATTERN.test(name)) return null;
    const id = await this.redis().get(usernameIndexKey(name));
    return id && USER_ID_PATTERN.test(id) ? id : null;
  }

  /** Every account whose record verifies, by id. */
  async listUsers(): Promise<UserAccount[]> {
    const out: UserAccount[] = [];
    for (const key of await this.scanKeys('user:*')) {
      const id = userIdOfKey(key);
      if (!id) continue;
      const u = await this.getUser(id);
      if (u) out.push(u);
    }
    return out.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  private async scanKeys(pattern: string): Promise<string[]> {
    const out: string[] = [];
    let cursor = '0';
    do {
      const [next, keys] = await this.redis().scan(cursor, 'MATCH', pattern, 'COUNT', 1000);
      cursor = next;
      out.push(...keys);
    } while (cursor !== '0');
    return out.sort();
  }

  async createOwner(input: { username: string; password: string }): Promise<UserAccount | null> {
    const username = assertNewUsername(input.username);
    assertPassword(input.password, { username, policy: await this.getPasswordPolicy() });
    if (await this.hasOwner()) return null; // Skip the expensive hash; the script below is the real guard.
    deriveIdentitySubkey(this.identityKeyFile, 'user-record'); // Fail before hashing on a bad key.
    // D116 M1: the id the owner index reserved (a UUIDv7 on a fresh installation); the index must still hold it.
    const id = await this.ensureOwnerId();
    const entry = await this.redis().get(OWNER_INDEX_KEY);
    if (!id) return null;
    if (!entry || !this.parseOwnerEntry(entry)?.verified) return null;
    const user: StoredUser = {
      id, username, passwordHash: await hashPassword(input.password),
      role: 'owner', createdAt: this.now(), disabled: false, externalIdentities: [],
    };
    const out = await this.redis().eval(CREATE_ACCOUNT, 6,
      userRecordKey(id), usernameIndexKey(username), userTombstoneKey(id), homePathIndexKey(username), userHomeKey(id), OWNER_INDEX_KEY,
      this.seal(user), id, this.homeEntry(id, `/home/${username}`), entry) as string[];
    if (out[0] === 'home-taken') throw homeTaken(username);
    return out[0] === 'ok' ? accountOf(user) : null;
  }

  /**
   * A member account (D82), with no password yet: the member sets it with a
   * one-time enrolment code (`setPasswordWithTicket`). Idempotent on the
   * username: an existing one returns its account unchanged. Never an owner
   * (one owner, D5/D16). Gives the user its Linux identity eagerly (stream I)
   * and audits `auth.user-created` by id.
   *
   * Plumbing only in 5-pre2: no route or command calls it until 5-main
   * (`aura admin user add`, I.2 part 2).
   */
  async createUser(input: { username: string; role?: UserRole }, by: ChangeAttribution): Promise<{ user: UserAccount; created: boolean }> {
    if (input.role !== undefined && input.role !== 'member') throw new UserStoreError('invalid-role', 'only member accounts can be created; there is one owner');
    // An existing account is returned unchanged (also one whose legacy name the policy no longer admits, Q2).
    const asked = typeof input.username === 'string' ? normalizeUsername(input.username) : '';
    const held = LEGACY_USERNAME_PATTERN.test(asked) ? await this.userIdOf(asked) : null;
    const existingAccount = held ? await this.getUser(held) : null;
    if (existingAccount) return { user: existingAccount, created: false };
    const username = assertNewUsername(input.username);
    deriveIdentitySubkey(this.identityKeyFile, 'user-record');
    for (let attempt = 0; attempt < 8; attempt++) {
      const user: StoredUser = {
        id: generateUserId(), username, passwordHash: null,
        role: 'member', createdAt: this.now(), disabled: false, externalIdentities: [],
      };
      const out = await this.redis().eval(CREATE_ACCOUNT, 5,
        userRecordKey(user.id), usernameIndexKey(username), userTombstoneKey(user.id), homePathIndexKey(username), userHomeKey(user.id),
        this.seal(user), user.id, this.homeEntry(user.id, `/home/${username}`)) as string[];
      if (out[0] === 'home-taken') throw homeTaken(username);
      if (out[0] === 'existing') {
        const existing = await this.getUser(out[1]!);
        if (!existing) throw new Error('the username index names an account that does not verify');
        return { user: existing, created: false };
      }
      if (out[0] !== 'ok') continue;
      await this.identity?.ensureUser(user.id);
      await this.record({ by, action: IDENTITY_AUDIT_ACTIONS.userCreated, target: `user:${user.id}`, detail: { username, role: user.role } });
      return { user: accountOf(user), created: true };
    }
    throw new Error('could not allocate a user id');
  }

  /**
   * D116 Q4/Q6: rename an account (the one Identity operation behind the self-service route, Settings
   * and `aura admin user rename`). The new name passes the one username policy and must be free;
   * the old one is free again at once. Changes the username (and with it the Linux account name,
   * passwd/group name, USER and LOGNAME of NEW sessions); never the id, uid/gid, home path,
   * storage, role, grants, credentials or audit history. Atomic; audited. Running sessions keep
   * the environment they were started with.
   */
  async renameUser(userId: string, rawName: unknown, by: ChangeAttribution): Promise<{ ok: true; user: UserAccount; changed: boolean } | { ok: false; reason: 'no-user' | 'conflict' }> {
    const username = assertNewUsername(rawName);
    const r = this.redis();
    const key = userRecordKey(userId);
    const raw = typeof userId === 'string' && USER_ID_PATTERN.test(userId) ? await r.get(key) : null;
    const found = raw ? this.unseal(key, raw) : null;
    if (!raw || !found) return { ok: false, reason: 'no-user' };
    if (found.username === username) return { ok: true, user: accountOf(found), changed: false };
    const next: StoredUser = { ...found, username };
    const out = await r.eval(RENAME_ACCOUNT, 3, key, usernameIndexKey(username), usernameIndexKey(found.username), raw, this.seal(next), userId) as string[];
    if (out[0] === 'taken') throw new UserStoreError('username-taken', `the username "${username}" is taken; choose another username`);
    if (out[0] !== 'ok') return { ok: false, reason: 'conflict' };
    this.epoch += 1;
    await this.record({ by, action: IDENTITY_AUDIT_ACTIONS.userRenamed, target: `user:${userId}`, detail: { from: found.username, to: username } });
    return { ok: true, user: accountOf(next), changed: true };
  }

  /**
   * D116 Q4: a user renames their own account, confirmed with their password (fresh authentication,
   * rate limited like a sign-in). `invalid` covers a wrong password and a disabled account alike.
   */
  async renameOwnAccount(
    userId: string, password: string, rawName: unknown, opts: { rateLimitKey?: string } = {},
  ): Promise<{ ok: true; user: UserAccount; changed: boolean } | { ok: false; reason: 'invalid' | 'rate-limited' | 'no-user' | 'conflict' }> {
    const user = await this.getUser(userId);
    if (!user || user.disabled) return { ok: false, reason: 'invalid' };
    // The new name is checked first: a refused name costs no password attempt.
    assertNewUsername(rawName);
    const check = await this.verifyPassword(user.username, password, opts);
    if (!check.ok) return { ok: false, reason: check.reason };
    if (check.user.id !== userId) return { ok: false, reason: 'invalid' };
    return this.renameUser(userId, rawName, userAttribution({ userId }));
  }

  /**
   * D116 boot migration (idempotent): every verifying account without a personal home path gets
   * `/home/<its Linux account name>` (the username, or `user-<uid>` for a legacy name, Q2). A path
   * held by another account is never shared: that account stays without one (its sessions fail
   * closed) and is counted in `conflicts`.
   */
  async migrateHomePaths(uidOf: (userId: string) => Promise<number | null>): Promise<{ assigned: number; conflicts: number; unresolved: number }> {
    const out = { assigned: 0, conflicts: 0, unresolved: 0 };
    const r = this.redis();
    for (const u of await this.listUsers()) {
      if (await r.exists(userHomeKey(u.id))) continue;
      const uid = await uidOf(u.id);
      let segment: string;
      try { segment = linuxAccountName({ username: u.username, uid: uid ?? -1 }).name; } catch { out.unresolved++; continue; }
      const res = await r.eval(ASSIGN_HOME, 2, homePathIndexKey(segment), userHomeKey(u.id), u.id, this.homeEntry(u.id, `/home/${segment}`));
      if (res === 'ok') out.assigned++;
      else if (res === 'taken') out.conflicts++;
    }
    return out;
  }

  /**
   * Disable or enable an account (D82). Disabling takes effect on the next
   * request everywhere (the per-request checks read the record) and revokes
   * the user's login sessions and shell screens (D87 B1). Deletes nothing. The owner is never disabled
   * (break-glass). Audited by id.
   */
  async setDisabled(userId: string, disabled: boolean, by: ChangeAttribution): Promise<{ ok: true; changed: boolean; sessionsRevoked: number | null } | { ok: false; reason: 'no-user' | 'owner' | 'conflict' }> {
    const found = await this.readUser(userId);
    if (!found) return { ok: false, reason: 'no-user' };
    if (found.user.role === 'owner') return { ok: false, reason: 'owner' };
    if (found.user.disabled === disabled) return { ok: true, changed: false, sessionsRevoked: 0 };
    const next: StoredUser = { ...found.user, disabled };
    if ((await this.redis().eval(SET_IF_UNCHANGED, 1, userRecordKey(userId), found.raw, this.seal(next))) !== 1) {
      return { ok: false, reason: 'conflict' };
    }
    let sessionsRevoked: number | null = 0;
    if (disabled) {
      sessionsRevoked = null;
      try { sessionsRevoked = await this.sessions?.revokeByUser(userId) ?? null; } catch { /* reported below */ }
      try { await this.clientSessions?.endBy({ userId }); } catch { /* the screens expire on their own */ }
    }
    await this.record({
      by, action: disabled ? IDENTITY_AUDIT_ACTIONS.userDisabled : IDENTITY_AUDIT_ACTIONS.userEnabled,
      target: `user:${userId}`, outcome: disabled && sessionsRevoked === null ? 'failed' : 'ok', detail: { sessionsRevoked },
    });
    return { ok: true, changed: true, sessionsRevoked };
  }

  /**
   * Boot (I.2): re-seal a v1 owner record as v2 (its MAC must hold; a record
   * that fails it stays as it is, the tampered state recovery handles), and
   * write the username index for every account that verifies. Idempotent.
   */
  async migrateRecords(): Promise<UserRecordMigration> {
    const out: UserRecordMigration = { resealed: false, indexed: 0, owner: 'missing', conflicts: 0 };
    const r = this.redis();
    const ownerId = await this.ensureOwnerId({ reserve: false });
    const ownerKey = ownerId ? userRecordKey(ownerId) : null;
    const raw = ownerKey ? await r.get(ownerKey) : null;
    if (raw) {
      const found = this.unsealVersioned(ownerKey!, raw);
      if (!found || found.user.role !== 'owner') out.owner = 'untrusted';
      else {
        out.owner = 'v2';
        if (found.v === 1 && (await r.eval(SET_IF_UNCHANGED, 1, ownerKey!, raw, this.seal(found.user))) === 1) out.resealed = true;
      }
    }
    for (const u of await this.listUsers()) {
      const key = usernameIndexKey(u.username);
      if ((await r.set(key, u.id, 'NX')) === 'OK') out.indexed++;
      else if ((await r.get(key)) !== u.id) out.conflicts++;
    }
    return out;
  }

  /**
   * D47 reidentify: every account record and the password policy re-sealed
   * under the next identity.key (compare-and-set). A v1 owner record is
   * re-sealed as v2, as the boot migration does. A record that verifies with
   * neither key keeps its stored MAC and stays untrusted.
   */
  async rekey(nextIdentityKeyFile: string): Promise<RekeyCounts> {
    const counts: RekeyCounts = { rekeyed: 0, unverified: 0 };
    const r = this.redis();
    const next = new ValkeyUserStore({ identityKeyFile: nextIdentityKeyFile, redis: this.redis, now: this.now });
    const swap = async (key: string, raw: string, sealed: string): Promise<void> => {
      if ((await r.eval(SET_IF_UNCHANGED, 1, key, raw, sealed)) !== 1) throw new Error(`${key} changed during the rekey`);
      counts.rekeyed++;
    };
    for (const key of await this.scanKeys('user:*')) {
      if (!userIdOfKey(key)) continue;
      const raw = await r.get(key);
      if (!raw) continue;
      const found = this.unsealVersioned(key, raw, false);
      if (found) await swap(key, raw, next.seal(found.user));
      else if (next.unsealVersioned(key, raw, false)) counts.rekeyed++;
      else counts.unverified++;
    }
    const policy = await r.get(PASSWORD_POLICY_KEY);
    if (policy) {
      const found = this.unsealPolicy(policy);
      if (found) await swap(PASSWORD_POLICY_KEY, policy, next.sealPolicy(found));
      else if (next.unsealPolicy(policy)) counts.rekeyed++;
      else counts.unverified++;
    }
    // D116 M1: the owner index.
    const ownerRaw = await r.get(OWNER_INDEX_KEY);
    const owner = this.parseOwnerEntry(ownerRaw);
    if (ownerRaw && owner?.verified && (await r.eval(SET_IF_UNCHANGED, 1, OWNER_INDEX_KEY, ownerRaw, next.ownerEntry(owner.id))) !== 1) {
      throw new Error(`${OWNER_INDEX_KEY} changed during the rekey`);
    }
    // D116: the personal home path entries are MAC'd with the identity key too.
    for (const key of await this.scanKeys('ident:user:home:*')) {
      const userId = key.slice('ident:user:home:'.length);
      const raw = await r.get(key);
      if (!raw) continue;
      // Not counted: the report counts account records; an entry that verifies with neither key stays (and fails closed).
      const path = await this.homePathOf(userId);
      if (path && (await r.eval(SET_IF_UNCHANGED, 1, key, raw, next.homeEntry(userId, path))) !== 1) throw new Error(`${key} changed during the rekey`);
    }
    // D116 M2: the sealed aliases of migrated user ids.
    for (const key of await this.scanKeys('ident:user:alias:*')) {
      const legacyId = key.slice('ident:user:alias:'.length);
      const raw = await r.get(key);
      const toId = raw ? await this.resolveUserAlias(legacyId) : null;
      if (raw && toId && (await r.eval(SET_IF_UNCHANGED, 1, key, raw, next.aliasEntry(legacyId, toId))) !== 1) throw new Error(`${key} changed during the rekey`);
    }
    return counts;
  }

  // ── D116 M2: the owner's `default` → UUIDv7 migration (system/userIdMigration.ts runs it in one transaction) ──

  /** The record `raw` stored at `user:<fromId>` (it must verify) re-sealed as `toId`'s, every other field unchanged. */
  resealUserRecordAs(raw: string, fromId: string, toId: string): string {
    if (!USER_ID_PATTERN.test(toId)) throw new Error(`not a user id: ${toId}`);
    const u = this.unseal(userRecordKey(fromId), raw, false);
    if (!u || u.id !== fromId) throw new Error(`${userRecordKey(fromId)} does not verify: it is not migrated`);
    return this.seal({ ...u, id: toId });
  }

  /** The sealed owner index entry naming `userId`. */
  ownerIndexEntry(userId: string): string {
    return this.ownerEntry(userId);
  }

  /** `fromId`'s personal home path entry `raw` (it must verify) re-sealed for `toId`, same path (Q7: a path never moves). */
  resealHomeEntryAs(raw: string, fromId: string, toId: string): string {
    const [path, mac] = raw.split('\n');
    if (!path || !mac || !HOME_PATH_RE.test(path)) throw new Error(`${userHomeKey(fromId)} is malformed`);
    const a = Buffer.from(mac); const b = Buffer.from(this.homeMac(fromId, path));
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw new Error(`${userHomeKey(fromId)} does not verify: it is not migrated`);
    return this.homeEntry(toId, path);
  }

  private aliasMac(legacyId: string, toId: string): string {
    const key = deriveIdentitySubkey(this.identityKeyFile, 'user-alias');
    return createHmac('sha256', key).update(JSON.stringify([userAliasKey(legacyId), legacyId, toId])).digest('base64url');
  }

  /** The sealed alias entry `legacyId` → `toId` (written once by the migration, at `userAliasKey(legacyId)`). */
  aliasEntry(legacyId: string, toId: string): string {
    return `${toId}\n${this.aliasMac(legacyId, toId)}`;
  }

  /** The id a migrated `legacyId` now has (its sealed alias), or null: no alias, or one that does not verify (fail closed). */
  async resolveUserAlias(legacyId: string): Promise<string | null> {
    if (typeof legacyId !== 'string' || !USER_ID_PATTERN.test(legacyId)) return null;
    const raw = await this.redis().get(userAliasKey(legacyId));
    const [toId, mac] = (raw ?? '').split('\n');
    if (!toId || !mac || !USER_ID_PATTERN.test(toId)) return null;
    let want: string;
    try { want = this.aliasMac(legacyId, toId); } catch { return null; }
    const a = Buffer.from(mac); const b = Buffer.from(want);
    return a.length === b.length && timingSafeEqual(a, b) ? toId : null;
  }

  /**
   * The account invariants (`diagnose/identity-accounts`, D83): every record
   * verifies as v2; exactly one owner, with a password; the username index
   * and the records agree 1:1; no external identity is linked. By id only.
   */
  async checkAccounts(): Promise<AccountsCheck> {
    const findings: string[] = [];
    const r = this.redis();
    const ids = (await this.scanKeys('user:*')).map(userIdOfKey).filter((id): id is string => !!id);
    const accounts: UserAccount[] = [];
    for (const id of ids) {
      const raw = await r.get(userRecordKey(id));
      const found = this.unsealVersioned(userRecordKey(id), raw, false);
      if (!found) { findings.push(`user:${id}: does not verify`); continue; }
      if (found.v !== USER_RECORD_VERSION) findings.push(`user:${id}: record is v${found.v}, not v${USER_RECORD_VERSION}`);
      accounts.push(accountOf(found.user));
    }
    const owners = accounts.filter((a) => a.role === 'owner');
    if (owners.length !== 1) findings.push(`${owners.length} owner accounts (want exactly 1)`);
    const index = this.parseOwnerEntry(await r.get(OWNER_INDEX_KEY));
    if (!index) findings.push('no owner index (ident:owner)');
    else if (!index.verified) findings.push('the owner index does not verify');
    else if (owners[0] && owners[0].id !== index.id) findings.push(`the owner is ${owners[0].id}, the owner index names ${index.id}`);
    const byName = new Map(accounts.map((a) => [a.username, a.id]));
    for (const a of accounts) {
      if ((await r.get(usernameIndexKey(a.username))) !== a.id) findings.push(`user:${a.id}: the username index does not name this account`);
    }
    for (const key of await this.scanKeys('ident:username:*')) {
      const name = key.slice('ident:username:'.length);
      const id = await r.get(key);
      if (!id || byName.get(name) !== id) findings.push(`index entry for ${id ?? '(none)'}: no verified account holds that username`);
    }
    return {
      users: accounts.length, owners: owners.length, members: accounts.filter((a) => a.role === 'member').length,
      disabled: accounts.filter((a) => a.disabled).length, findings,
    };
  }

  /**
   * Counts this attempt for its client. True when it is over the limit, or the
   * limit can't be checked. There is no global bucket and no shared bucket for
   * unattributed callers, because either would let one caller lock out the
   * owner. `MAX_QUEUED_VERIFIES` and serialized hashing bound the cost.
   */
  private async overLimit(rateLimitKey?: string): Promise<boolean> {
    if (!rateLimitKey) return false;
    const minute = Math.floor(this.now() / 60_000);
    const id = createHash('sha256').update(rateLimitKey).digest('hex').slice(0, 32);
    const bucket = `ratelimit:login:key:${id}:${minute}`;
    try {
      const r = this.redis();
      const n = await r.incr(bucket);
      if (n === 1) await r.pexpire(bucket, 120_000);
      return n > LOGIN_ATTEMPTS_PER_KEY_PER_MINUTE;
    } catch {
      return true;
    }
  }

  /**
   * The record a username signs in to: through the index, else (an owner
   * record not yet migrated) the owner record if it holds that name.
   */
  private async userByName(name: string): Promise<StoredUser | null> {
    const id = await this.userIdOf(name);
    if (id) {
      const u = (await this.readUser(id))?.user ?? null;
      return u && u.username === name ? u : null;
    }
    const ownerId = await this.ownerLocation();
    const owner = ownerId ? (await this.readUser(ownerId))?.user ?? null : null;
    return owner && owner.role === 'owner' && owner.username === name ? owner : null;
  }

  /**
   * Any enabled account with a local password (C1, C3); the role is the
   * record's. Same work on every miss: the dummy hash.
   *
   * @param opts.rateLimitKey  the caller's identity for the per-client limit,
   *   e.g. its address. Stored only as a hash. Without one, only the hashing
   *   queue limits the attempt.
   */
  async verifyPassword(username: string, password: string, opts: { rateLimitKey?: string } = {}): Promise<PasswordCheck> {
    const name = typeof username === 'string' ? normalizeUsername(username).slice(0, 64) : '';
    if (await this.overLimit(opts.rateLimitKey)) return { ok: false, reason: 'rate-limited' };
    if (typeof password !== 'string' || password.length === 0 || Buffer.byteLength(password) > PASSWORD_MAX_BYTES) {
      return { ok: false, reason: 'invalid' };
    }
    if (queuedVerifies >= MAX_QUEUED_VERIFIES) return { ok: false, reason: 'rate-limited' };

    queuedVerifies++;
    try {
      let candidate: StoredUser | null = null;
      try { candidate = USERNAME_PATTERN.test(name) ? await this.userByName(name) : null; } catch { candidate = null; }
      const matches = await checkHash(password, candidate?.passwordHash ?? dummyHash());
      if (!candidate || candidate.passwordHash === null || !matches || candidate.disabled) return { ok: false, reason: 'invalid' };
      return { ok: true, user: accountOf(candidate) };
    } catch {
      return { ok: false, reason: 'invalid' };
    } finally {
      queuedVerifies--;
    }
  }

  /**
   * The one ticket-based password set (I.2, C5): an enrolment or a reset, for
   * any account. Needs the object returned by a successful
   * `FileSetupTickets.claim(code, 'reset')`, which it spends. The ticket names
   * its account by `userId` (shell-made) or by username (the host CLI's
   * `aura user reset-password`), resolved through the index. Revokes only
   * that user's sessions (`revokeByUser`). The owner goes through
   * `recoverOwnerPassword`, which keeps its MAC-failure re-seal path.
   */
  async setPasswordWithTicket(ticket: SetupTicket, password: string): Promise<OwnerRecoveryResult> {
    const policy = await this.getPasswordPolicy();
    assertPassword(password, { policy });
    if (!this.sessions) throw new Error('setPasswordWithTicket needs a session store');
    if (!isClaimedTicket(ticket) || ticket.purpose !== 'reset' || ticket.expiresAt <= this.now()) {
      return { ok: false, reason: 'invalid-ticket' };
    }
    const ticketName = typeof ticket.username === 'string' ? normalizeUsername(ticket.username) : undefined;
    const userId = ticket.userId ?? (ticketName ? await this.userIdOf(ticketName) : null);
    if (!userId || userId === (await this.recoveryOwnerId())) return this.recoverOwnerPassword(ticket, password);

    try {
      deriveIdentitySubkey(this.identityKeyFile, 'user-record');
    } catch (err) {
      if (err instanceof IdentityKeyError) this.reportKeyError(err);
      return { ok: false, reason: 'identity-key-unavailable' };
    }
    const found = await this.readUser(userId);
    if (!found || found.user.role !== 'member') return { ok: false, reason: 'invalid-ticket' };
    if (ticketName !== undefined && found.user.username !== ticketName) return { ok: false, reason: 'username-mismatch' };
    assertPassword(password, { username: found.user.username, policy });
    if (!consumeClaimedTicket(ticket)) return { ok: false, reason: 'invalid-ticket' };

    const user: StoredUser = { ...found.user, passwordHash: await hashPassword(password) };
    if ((await this.redis().eval(SET_IF_UNCHANGED, 1, userRecordKey(userId), found.raw, this.seal(user))) !== 1) {
      return { ok: false, reason: 'conflict' };
    }
    this.epoch += 1;
    let sessionsRevoked: number | null = null;
    try { sessionsRevoked = await this.sessions.revokeByUser(userId); } catch { /* reported below */ }
    await this.record({
      by: { kind: 'operator' }, action: IDENTITY_AUDIT_ACTIONS.passwordReset, target: `user:${userId}`,
      outcome: sessionsRevoked === null ? 'failed' : 'ok',
      detail: { username: user.username, enrolment: found.user.passwordHash === null, sessionsRevoked },
    });
    return { ok: true, user: accountOf(user), recordTrusted: true, sessionsRevoked };
  }

  /**
   * The owner a recovery acts on: the owner index's id even when its MAC fails (identity.key lost: the
   * operator's reset code is the authority here, as for the record), else an owner record from before M1.
   */
  private async recoveryOwnerId(): Promise<string | null> {
    const r = this.redis();
    const found = this.parseOwnerEntry(await r.get(OWNER_INDEX_KEY));
    if (found) return found.id;
    return (await r.exists(LEGACY_OWNER_RECORD_KEY)) > 0 ? LEGACY_OWNER_ID : null;
  }

  /**
   * Operator recovery of the owner, e.g. after identity.key was lost or
   * replaced. Needs the object returned by a successful
   * `FileSetupTickets.claim(code, 'reset')`, which it spends. Re-seals the
   * owner record even if its MAC fails, then revokes the owner's sessions
   * (C5: no other user's). When the MAC fails, nothing in the old record is
   * trusted: the username comes from the ticket and the account is
   * re-enabled. Audited through `onOwnerRecovered`.
   */
  async recoverOwnerPassword(ticket: SetupTicket, password: string): Promise<OwnerRecoveryResult> {
    const policy = await this.getPasswordPolicy();
    assertPassword(password, { policy });
    if (!this.sessions) throw new Error('recoverOwnerPassword needs a session store');
    if (!isClaimedTicket(ticket) || ticket.purpose !== 'reset' || ticket.expiresAt <= this.now()) {
      return { ok: false, reason: 'invalid-ticket' };
    }
    const ownerId = await this.recoveryOwnerId();
    if (!ownerId) return { ok: false, reason: 'no-owner' };
    if (ticket.userId !== undefined && ticket.userId !== ownerId) return { ok: false, reason: 'invalid-ticket' };
    const ticketName = typeof ticket.username === 'string' ? normalizeUsername(ticket.username) : '';
    if (!USERNAME_PATTERN.test(ticketName)) return { ok: false, reason: 'invalid-ticket' };
    // The username is known only from the ticket, so this rule is checked here.
    assertPassword(password, { username: ticketName, policy });
    try {
      deriveIdentitySubkey(this.identityKeyFile, 'user-record');
    } catch (err) {
      if (err instanceof IdentityKeyError) this.reportKeyError(err);
      return { ok: false, reason: 'identity-key-unavailable' };
    }
    if (!consumeClaimedTicket(ticket)) return { ok: false, reason: 'invalid-ticket' };

    const r = this.redis();
    const ownerKey = userRecordKey(ownerId);
    const raw = await r.get(ownerKey);
    if (!raw) return { ok: false, reason: 'no-owner' };
    const found = this.unseal(ownerKey, raw, false);
    const trusted = found && found.role === 'owner' ? found : null;
    if (trusted && trusted.username !== ticketName) return { ok: false, reason: 'username-mismatch' };
    // An untrusted record is re-sealed under the ticket's name, which no other account may hold.
    const holder = await this.userIdOf(ticketName);
    if (holder && holder !== ownerId) return { ok: false, reason: 'username-mismatch' };

    const passwordHash = await hashPassword(password);
    const user: StoredUser = trusted
      ? { ...trusted, passwordHash }
      : {
        id: ownerId, username: ticketName, passwordHash,
        role: 'owner', createdAt: untrustedCreatedAt(raw, this.now()), disabled: false, externalIdentities: [],
      };
    if ((await r.eval(SET_IF_UNCHANGED, 1, ownerKey, raw, this.seal(user))) !== 1) {
      return { ok: false, reason: 'conflict' };
    }
    // D116 M1: the owner index is re-sealed under the current identity.key too.
    await r.set(OWNER_INDEX_KEY, this.ownerEntry(ownerId));
    this.cachedOwnerId = ownerId;
    // The index follows the re-sealed name; an entry an untrusted record left for another name goes.
    await r.set(usernameIndexKey(user.username), ownerId);
    for (const key of await this.scanKeys('ident:username:*')) {
      if (key !== usernameIndexKey(user.username) && (await r.get(key)) === ownerId) await r.del(key);
    }
    this.reportedTamper = null;
    this.epoch += 1;

    let sessionsRevoked: number | null = null;
    try { sessionsRevoked = await this.sessions.revokeByUser(ownerId); } catch { /* reported below */ }
    try {
      await this.onOwnerRecovered?.({
        userId: ownerId, username: user.username, recordTrusted: !!trusted,
        usernameSource: trusted ? 'record' : 'ticket', sessionsRevoked,
      });
    } catch { /* the recovery itself succeeded */ }
    return { ok: true, user: accountOf(user), recordTrusted: !!trusted, sessionsRevoked };
  }

  // ── user and profile (D46) ───────────────────────────────────────────────

  /** The KV view of the raw connection, for the preferences that back profile fields. */
  private prefsKv(): Pick<UserDataKv, 'get' | 'set'> {
    const r = this.redis();
    return {
      get: async <T>(ns: string, key: string) => {
        const raw = await r.get(`${ns}:${key}`);
        if (raw === null) return null;
        try { return JSON.parse(raw) as { value: T; updatedAt: number }; } catch { return null; }
      },
      set: async <T>(ns: string, key: string, value: T) => {
        const entry = { value, updatedAt: this.now() };
        await r.set(`${ns}:${key}`, JSON.stringify(entry));
        return entry;
      },
    };
  }

  private async storedProfile(userId: string): Promise<Record<string, unknown>> {
    try {
      const o = JSON.parse((await this.redis().get(profileKey(userId))) ?? 'null') as Record<string, unknown> | null;
      return o && o['v'] === 1 ? o : {};
    } catch {
      return {};
    }
  }

  async getProfile(userId: string): Promise<UserProfile | null> {
    if (!(await this.getUser(userId))) return null;
    const stored = await this.storedProfile(userId);
    const out: UserProfile = {};
    for (const name of PROFILE_FIELD_NAMES) {
      const field = PROFILE_FIELDS[name] as { pref?: 'locale' };
      const value = field.pref
        ? (await readUserPref<unknown>(this.prefsKv(), userId, field.pref))?.value
        : stored[name];
      // A stored value that no longer validates (hand-edited, older rules) is left out.
      if (typeof value === 'string' && PROFILE_FIELDS[name].validate(value) === null) out[name] = value;
    }
    return out;
  }

  async updateProfile(userId: string, patch: { set: UserProfile; clear: readonly ProfileFieldName[] }): Promise<UserProfile | null> {
    if (!(await this.getUser(userId))) return null;
    const stored = await this.storedProfile(userId);
    const next: Record<string, unknown> = { ...stored, v: 1 };
    let recordChanged = false;
    for (const name of [...Object.keys(patch.set) as ProfileFieldName[], ...patch.clear]) {
      const value = patch.set[name] ?? null;
      const field = PROFILE_FIELDS[name] as { pref?: 'locale' };
      if (field.pref) {
        if (value !== null) await this.prefsKv().set(userPrefsNamespace(userId), field.pref, value);
        else await this.redis().del(`${userPrefsNamespace(userId)}:${field.pref}`);
        continue;
      }
      if (value === null) delete next[name]; else next[name] = value;
      recordChanged = true;
    }
    if (recordChanged) await this.redis().set(profileKey(userId), JSON.stringify(next));
    return this.getProfile(userId);
  }

  // ── password policy ───────────────────────────────────────────────────────

  private policyMac(p: PasswordPolicy): Buffer {
    const key = deriveIdentitySubkey(this.identityKeyFile, 'password-policy');
    const canonical = JSON.stringify([PASSWORD_POLICY_KEY, 1, p.minLength, p.requiredClasses, p.differFromUsername]);
    return createHmac('sha256', key).update(canonical).digest();
  }

  private sealPolicy(p: PasswordPolicy): string {
    return JSON.stringify({ v: 1, ...p, mac: this.policyMac(p).toString('base64url') });
  }

  /** The stored policy if its MAC holds, else null. Reports a bad record once. */
  private unsealPolicy(raw: string): PasswordPolicy | null {
    try {
      const o = JSON.parse(raw) as Record<string, unknown>;
      const policy = o['v'] === 1 ? parsePasswordPolicy(o) : null;
      if (!policy || typeof o['mac'] !== 'string') throw new Error('shape');
      const given = Buffer.from(o['mac'], 'base64url');
      const want = this.policyMac(policy);
      if (given.length !== want.length || !timingSafeEqual(given, want)) throw new Error('mac');
      return policy;
    } catch (err) {
      if (err instanceof IdentityKeyError) {
        this.reportKeyError(err);
        return null;
      }
      const digest = createHash('sha256').update(raw).digest('hex');
      if (digest !== this.reportedPolicyTamper) {
        this.reportedPolicyTamper = digest;
        this.onPolicyTampered?.();
      }
      return null;
    }
  }

  /**
   * The rules for new passwords. A missing or invalid record means the
   * defaults, so tampering can only ever reset the policy, never lower it
   * below them.
   */
  async getPasswordPolicy(): Promise<PasswordPolicy> {
    const raw = await this.redis().get(PASSWORD_POLICY_KEY);
    return (raw && this.unsealPolicy(raw)) || { ...DEFAULT_PASSWORD_POLICY };
  }

  /** The rule a new password breaks, or null. The shell asks before spending a setup code. */
  async checkNewPassword(password: unknown, username?: string): Promise<PasswordRule | null> {
    const name = typeof username === 'string' ? normalizeUsername(username) : undefined;
    return passwordViolation(password, { username: name, policy: await this.getPasswordPolicy() });
  }

  /**
   * The current, enabled owner `userId` proving `current` through
   * `verifyPassword`, so the login rate limit applies. Returns the raw record
   * it read, for a compare-and-set.
   */
  private async ownerProof(
    userId: string, current: unknown, rateLimitKey?: string,
  ): Promise<{ ok: true; raw: string; user: StoredUser } | OwnerCredentialRefusal> {
    const ownerId = await this.ownerLocation();
    const raw = ownerId ? await this.redis().get(userRecordKey(ownerId)) : null;
    const user = raw && ownerId ? this.unseal(userRecordKey(ownerId), raw) : null;
    if (!raw || !user || user.role !== 'owner' || user.id !== userId || user.disabled) {
      // Still counts against the rate limit, like any failed attempt.
      if (await this.overLimit(rateLimitKey)) return { ok: false, reason: 'rate-limited' };
      return { ok: false, reason: 'invalid' };
    }
    const check = await this.verifyPassword(user.username, typeof current === 'string' ? current : '', { rateLimitKey });
    if (!check.ok) return { ok: false, reason: check.reason };
    return { ok: true, raw, user };
  }

  private async record(entry: AuditInput): Promise<void> {
    try { await this.audit?.record(entry); } catch { /* the change itself succeeded */ }
  }

  /**
   * The signed-in owner changes their password. Checks `current` first
   * (rate limited), applies the policy to `next`, writes with
   * compare-and-set, moves the credential epoch and signs out every other
   * session of the owner, keeping `keepSessionId`. Audited as
   * `auth.password-changed`.
   */
  async changeOwnerPassword(
    userId: string,
    current: string,
    next: string,
    keepSessionId: string,
    opts: { rateLimitKey?: string } = {},
  ): Promise<PasswordChangeResult> {
    if (!this.sessions) throw new Error('changeOwnerPassword needs a session store');
    const policy = await this.getPasswordPolicy();
    // The username rule needs the record; the others are checked before any hashing.
    assertPassword(next, { policy });
    const proof = await this.ownerProof(userId, current, opts.rateLimitKey);
    if (!proof.ok) return proof;
    assertPassword(next, { username: proof.user.username, policy });

    const user: StoredUser = { ...proof.user, passwordHash: await hashPassword(next) };
    if ((await this.redis().eval(SET_IF_UNCHANGED, 1, userRecordKey(proof.user.id), proof.raw, this.seal(user))) !== 1) {
      return { ok: false, reason: 'conflict' };
    }
    this.epoch += 1;

    let sessionsRevoked: number | null = null;
    try { sessionsRevoked = await this.sessions.revokeByUser(userId, { except: keepSessionId }); } catch { /* reported below */ }
    await this.record({
      by: userAttribution({ userId, sessionId: keepSessionId }), action: IDENTITY_AUDIT_ACTIONS.passwordChanged,
      target: `user:${userId}`, outcome: sessionsRevoked === null ? 'failed' : 'ok', detail: { sessionsRevoked },
    });
    return { ok: true, sessionsRevoked };
  }

  /**
   * The owner sets the password policy, proving `current` (rate limited).
   * Existing passwords stay valid: only new and changed ones are checked.
   * Audited as `auth.password-policy-changed` with the old and new rules.
   * Throws `UserStoreError('invalid-policy')` for out-of-range rules.
   */
  async setPasswordPolicy(
    input: unknown,
    opts: { userId: string; current: string; sessionId?: string; rateLimitKey?: string },
  ): Promise<PasswordPolicyChangeResult> {
    const policy = parsePasswordPolicy(input);
    if (!policy) throw new UserStoreError('invalid-policy', 'password policy out of range');
    deriveIdentitySubkey(this.identityKeyFile, 'password-policy'); // Fail before hashing on a bad key.
    const proof = await this.ownerProof(opts.userId, opts.current, opts.rateLimitKey);
    if (!proof.ok) return proof;

    const r = this.redis();
    const raw = await r.get(PASSWORD_POLICY_KEY);
    const previous = (raw && this.unsealPolicy(raw)) || { ...DEFAULT_PASSWORD_POLICY };
    if (!policyEquals(previous, policy)) {
      const written = raw
        ? (await r.eval(SET_IF_UNCHANGED, 1, PASSWORD_POLICY_KEY, raw, this.sealPolicy(policy))) === 1
        : (await r.set(PASSWORD_POLICY_KEY, this.sealPolicy(policy), 'NX')) === 'OK';
      if (!written) return { ok: false, reason: 'conflict' };
      this.reportedPolicyTamper = null;
      await this.record({
        by: userAttribution({ userId: opts.userId, sessionId: opts.sessionId }),
        action: IDENTITY_AUDIT_ACTIONS.passwordPolicyChanged, target: PASSWORD_POLICY_KEY,
        detail: { from: previous, to: policy },
      });
    }
    return { ok: true, previous, policy };
  }
}
