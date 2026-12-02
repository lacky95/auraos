/**
 * Contracts for the owner account, login sessions and setup tickets (D5, D16,
 * 5.6). Implemented by `ValkeyUserStore`, `LoginSessionStore` and
 * `FileSetupTickets`.
 *
 * No method returns a password hash, and tickets hold only the code's SHA-256.
 */
import type { UserRole } from './types.js';
import type { ProfileFieldName, UserProfile } from '../users/profileRegistry.js';

/**
 * D116 M1: the id the owner of an installation from before D116 still has (until the M2 migration moves it
 * to a UUIDv7). It is data, never a rule: nothing compares against it to decide ownership. The owner is the
 * account the sealed owner index names (`ident:owner`, `ValkeyUserStore.ownerId`), read synchronously through
 * `ownerUserId()` (auth/services.ts). A fresh installation's owner gets a UUIDv7 like every user (Q0).
 * `default` can never be issued as a new id (`generateUserId`).
 */
export const LEGACY_OWNER_ID = 'default';

// ── accounts ────────────────────────────────────────────────────────────────

/** A user record without its password hash. */
export interface UserAccount {
  id: string;
  username: string;
  role: UserRole;
  createdAt: number;
  disabled: boolean;
}

/**
 * `invalid` covers an unknown user, a wrong password and a disabled account
 * alike, so a caller can't tell them apart.
 */
export type PasswordCheck =
  | { ok: true; user: UserAccount }
  | { ok: false; reason: 'invalid' | 'rate-limited' };

export interface UserStore {
  hasOwner(): Promise<boolean>;
  /** The account `userId` names (any role), or null for an unknown id or a record that fails its MAC. */
  getUser(userId: string): Promise<UserAccount | null>;
  getOwner(): Promise<UserAccount | null>;
  /** Create-once and atomic: null when an owner already exists. */
  createOwner(input: { username: string; password: string }): Promise<UserAccount | null>;
  /**
   * Rate-limited before any hashing. Never throws on a bad password.
   * `rateLimitKey` identifies the client. Without one there is no per-client
   * limit, because a shared bucket would let one caller lock out everyone.
   */
  verifyPassword(username: string, password: string, opts?: { rateLimitKey?: string }): Promise<PasswordCheck>;
}

/**
 * A user and their profile (D46). Kept apart from the credential parts of
 * `UserStore`: the profile is its own versioned record, `user:<id>:profile`,
 * described by the profile field registry (users/profileRegistry.ts).
 */
export interface UserProfiles {
  /** The account without its hash, or null for an unknown id. */
  getUser(userId: string): Promise<UserAccount | null>;
  /** Every stored field; the caller filters it for its audience. Null for an unknown user. */
  getProfile(userId: string): Promise<UserProfile | null>;
  /** Sets and clears fields of an already validated patch. The profile after the change. */
  updateProfile(userId: string, patch: { set: UserProfile; clear: readonly ProfileFieldName[] }): Promise<UserProfile | null>;
}

// ── login sessions ──────────────────────────────────────────────────────────

export const LOGIN_SESSION_PREFIX = 'aura-sess1';

/**
 * The shared admin credential's `shared-key` method is retired (D50).
 * Reserved (D83 §4): `'oidc'`, for a future OIDC relying party that maps
 * `iss`+`sub` to a local user and issues an ordinary session for it.
 */
export type LoginMethod = 'password';

/** Signed token payload: `aura-sess1.<b64url payload>.<b64url MAC>`. */
export interface LoginSessionPayload {
  /** Session id. */
  s: string;
  /** Expiry, ms since the epoch. */
  e: number;
  m: LoginMethod;
  /** User id. */
  u: string;
}

export interface LoginSession {
  sessionId: string;
  expiresAt: number;
  method: LoginMethod;
  userId: string;
}

export type LoginSessionInput = { method: 'password'; userId: string; ttlMs?: number };

/** A live session as listed for its owner. Carries no token. */
export interface LoginSessionInfo {
  sessionId: string;
  method: LoginMethod;
  createdAt: number;
  expiresAt: number;
}

export interface LoginSessions {
  issue(input: LoginSessionInput): Promise<{ token: string; session: LoginSession }>;
  /** A valid, unexpired, unrevoked session, else null. Rejects only when the store fails. */
  verify(token: string | null | undefined): Promise<LoginSession | null>;
  /** True when a live session was removed. */
  revoke(sessionId: string): Promise<boolean>;
  /** How many sessions were removed. `except` keeps that one session. */
  revokeByUser(userId: string, opts?: { except?: string }): Promise<number>;
  /** The user's live sessions, oldest first. */
  listByUser(userId: string): Promise<LoginSessionInfo[]>;
  /** How many sessions were removed. */
  revokeByMethod(method: LoginMethod): Promise<number>;
}

/**
 * D82 disable (I.2), the part outside the login store: what a disabled user
 * still runs as an interactive session ends. Implemented by the kernel
 * (`AppManager.endUserSessions`): stream T's System Terminal instances of the
 * user (and pool members warmed for them), stream J's jump sessions of the
 * user through the session broker. Never stops an instance shared with
 * others, never deletes anything (D83 §4).
 */
export interface UserSessionsEnded {
  /** Terminal instances of the user that were stopped. */
  terminals: number;
  /** Terminal instances of the user that could not be stopped (the disable is reported failed). */
  terminalsFailed: number;
  /** Jump sessions ended (stream J's session broker); null only from a kernel without one. */
  jumpSessions: number | null;
}

export interface UserSessionEnders {
  endUserSessions(userId: string): Promise<UserSessionsEnded>;
}

// ── setup tickets ───────────────────────────────────────────────────────────

/**
 * `operator`: the host operator's word on one exact thing (D18), named by
 * `subject`: `approve:<approvalId>`, `deny:<approvalId>`, or
 * `<action>:<payloadHash>` for an action the operator confirmed at the host.
 */
export type SetupTicketPurpose = 'setup' | 'reset' | 'operator';

/** A one-time ticket as stored. The plaintext code is never written or logged. */
export interface SetupTicket {
  sha256: string;
  purpose: SetupTicketPurpose;
  expiresAt: number;
  /** The account a `reset` applies to: the operator-facing handle. */
  username?: string;
  /**
   * The user a `reset` (or an enrolment) is bound to (I.2). Set when the shell
   * creates the ticket; the host CLI has no Valkey and names the username
   * only, which the shell resolves through the username index at claim.
   */
  userId?: string;
  /** What an `operator` ticket vouches for. */
  subject?: string;
}

export interface SetupTickets {
  /**
   * Atomic and single-use: of any number of concurrent calls with the right
   * code, one gets the ticket. Null for a wrong, expired, used or
   * other-purpose code.
   */
  claim(code: string, purpose: SetupTicketPurpose): Promise<SetupTicket | null>;
}
