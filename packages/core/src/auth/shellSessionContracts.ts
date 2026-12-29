/**
 * Shell sessions (D163): the contract of the kernel's shell session record.
 *
 * A shell session is one logical Web Shell state (workspaces, windows, the
 * active workspace) under one AuraOS session of one user. Many clients (tabs,
 * devices) may attach to the same shell session (mirrored); another shell
 * session under the same AuraOS session is independent. The kernel keeps the
 * record and enforces ownership; the shell keeps the content (its workspaces
 * document, core `users/userData.ts` `readShellWorkspaces`).
 *
 *   userId          the verified user (never taken from a request)
 *   osSessionId     the AuraOS session; the constant `default` until New
 *                   Session exists (reserved, `OS_SESSION_UNSUPPORTED`)
 *   shellSessionId  this record's `id`: `default` (synthesized, never
 *                   deleted) or `sh-<16 base64url>`
 *   clientId        the attached tab, core `ClientSessions.ts`
 *
 * Leaf contract (D97): no runtime imports.
 */

/** The shell every user has. Synthesized, never deletable; stored only to hold a name. */
export const DEFAULT_SHELL_SESSION_ID = 'default';
/** The one AuraOS session until New Session exists (D163 phase 5). */
export const DEFAULT_OS_SESSION_ID = 'default';
/** Ids of created shell sessions. */
export const SHELL_SESSION_ID_PATTERN = /^sh-[A-Za-z0-9_-]{16}$/;
/** Shell sessions per user, the default one included. */
export const MAX_SHELL_SESSIONS_PER_USER = 16;
/** A name is trimmed; an empty one is no name. */
export const MAX_SHELL_SESSION_NAME_LENGTH = 64;

/** The three modes of the user menu; `new` is reserved until New Session exists. */
export const SHELL_SESSION_MODES = Object.freeze(['mirrored', 'independent', 'new'] as const);
export type ShellSessionMode = (typeof SHELL_SESSION_MODES)[number];

export const SHELL_SESSION_ERROR_CODES = Object.freeze({
  /** Unknown id, or another user's: the two are not told apart. */
  notFound: 'SHELL_SESSION_NOT_FOUND',
  limit: 'SHELL_SESSION_LIMIT',
  defaultProtected: 'SHELL_SESSION_DEFAULT_PROTECTED',
  osSessionUnsupported: 'OS_SESSION_UNSUPPORTED',
  invalidName: 'SHELL_SESSION_INVALID_NAME',
} as const);
export type ShellSessionErrorCode = (typeof SHELL_SESSION_ERROR_CODES)[keyof typeof SHELL_SESSION_ERROR_CODES];

export interface ShellSessionRecord {
  id: string;
  userId: string;
  osSessionId: string;
  name?: string;
  createdAt: number;
  /** When a client last attached (registered or heartbeated naming this shell). 0: never. */
  lastAttachedAt: number;
}

/** True for `default` and for a well-formed created id. Says nothing about whether it exists. */
export function isShellSessionId(id: unknown): id is string {
  return typeof id === 'string' && (id === DEFAULT_SHELL_SESSION_ID || SHELL_SESSION_ID_PATTERN.test(id));
}

/**
 * A name as stored: trimmed, null when empty. Undefined when it is not a
 * string or longer than `MAX_SHELL_SESSION_NAME_LENGTH` after trimming.
 */
export function normalizeShellSessionName(name: unknown): string | null | undefined {
  if (name === null) return null;
  if (typeof name !== 'string') return undefined;
  const t = name.trim();
  if (!t) return null;
  return t.length > MAX_SHELL_SESSION_NAME_LENGTH ? undefined : t;
}
