/**
 * The username policy (D116, owner answers Q1-Q3, normative): the ONE place
 * that decides whether a name may become an Aura username, and which Linux
 * account name a user has inside a personal execution environment.
 *
 *   validateNewUsername   owner setup, member creation, a future rename and
 *                         future external-identity provisioning (D83): a name
 *                         that fails is refused with a clear error and is
 *                         never changed or suffixed for the user.
 *   linuxAccountName      the passwd/group name, USER, LOGNAME and the visible
 *                         personal home `/home/<name>` of a user: the username
 *                         when it is policy-compliant and free in the runtime's
 *                         base accounts, else the legacy compatibility name
 *                         `user-<uid>` (Q2: existing names stay, never renamed),
 *                         else refused (fail closed).
 *
 * Reservations name accounts, they never grant anything: no role, permission
 * or privilege is derived from a name or from being reserved. Display names
 * are not usernames and are not checked here. A pure leaf: no I/O, no other
 * core module at runtime.
 */

/** POSIX-portable, lowercase, Linux `useradd`-compatible: no leading digit, no `.`, 1-32 characters. */
export const LINUX_USERNAME_PATTERN = /^[a-z_][a-z0-9_-]{0,31}$/;

/**
 * Names an existing account may still carry (before D116 the rule allowed a
 * leading digit and `.`). Used only to look an existing account up (sign-in,
 * recovery), never to create one.
 */
export const LEGACY_USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/;

/** Reserved names (owner Q3 baseline, extensible): system, administrative, Aura and base-image accounts. */
export const RESERVED_USERNAMES: ReadonlySet<string> = new Set([
  // System and administrative
  'root', 'admin', 'administrator', 'daemon', 'bin', 'sys', 'nobody', 'sudo', 'wheel', 'docker', 'adm', 'staff',
  'users', 'sync', 'mail', 'www-data',
  // Further accounts and groups of common base images (runtime system-account collisions)
  'games', 'man', 'lp', 'news', 'uucp', 'proxy', 'backup', 'list', 'irc', 'gnats', 'nogroup', 'operator', 'shadow',
  'utmp', 'tty', 'disk', 'kmem', 'dialout', 'audio', 'video', 'plugdev', 'netdev', 'input', 'kvm', 'render',
  'messagebus', 'sshd', 'polkitd', 'node',
  // Aura
  'aura', 'master', 'system',
]);

/**
 * Reserved prefixes: `systemd-*` (Q3), `app-*` (Aura app identities,
 * `appAccountName`), `aura-*` (Aura service and ARI-managed accounts, e.g.
 * `aura-terminal`, `aura-<range>-<uid>`).
 */
export const RESERVED_USERNAME_PREFIXES: readonly string[] = ['systemd-', 'app-', 'aura-'];

/** `user-<uid>`: reserved for the legacy compatibility identities this module generates (Q2). */
export const LEGACY_ACCOUNT_PATTERN = /^user-[0-9]+$/;

export type UsernameRefusal = 'invalid' | 'reserved' | 'reserved-prefix' | 'reserved-pattern';

export type UsernameCheck =
  | { ok: true; username: string }
  | { ok: false; reason: UsernameRefusal; message: string };

/** The canonical form a username is stored and compared in: trimmed, lowercase. */
export function normalizeUsername(raw: string): string {
  return raw.trim().toLowerCase();
}

/** Why `name` (already normalized) is reserved, or null. */
export function usernameReservation(name: string): Exclude<UsernameRefusal, 'invalid'> | null {
  if (RESERVED_USERNAMES.has(name)) return 'reserved';
  if (RESERVED_USERNAME_PREFIXES.some((p) => name.startsWith(p))) return 'reserved-prefix';
  if (LEGACY_ACCOUNT_PATTERN.test(name)) return 'reserved-pattern';
  return null;
}

/**
 * May `raw` become a username (setup, creation, rename, provisioning)? The
 * caller shows `message` as is and lets the person choose another name.
 */
export function validateNewUsername(raw: unknown): UsernameCheck {
  if (typeof raw !== 'string') return { ok: false, reason: 'invalid', message: 'a username is required' };
  const username = normalizeUsername(raw);
  if (!LINUX_USERNAME_PATTERN.test(username)) {
    return {
      ok: false, reason: 'invalid',
      message: 'use 1 to 32 lowercase letters, digits, "_" or "-", starting with a letter or "_"',
    };
  }
  const r = usernameReservation(username);
  if (r === 'reserved') return { ok: false, reason: r, message: `"${username}" is a reserved system name; choose another username` };
  if (r === 'reserved-prefix') {
    const p = RESERVED_USERNAME_PREFIXES.find((x) => username.startsWith(x))!;
    return { ok: false, reason: r, message: `names starting with "${p}" are reserved for system and app accounts; choose another username` };
  }
  if (r === 'reserved-pattern') return { ok: false, reason: r, message: '"user-<number>" names are reserved for system-generated accounts; choose another username' };
  return { ok: true, username };
}

export class LinuxAccountError extends Error {
  override readonly name = 'LinuxAccountError';
}

export interface LinuxAccount {
  /** The passwd/group name, USER and LOGNAME; also the last segment of the visible personal home. */
  name: string;
  /** True when the username itself could not be used (Q2 legacy compatibility name `user-<uid>`). */
  legacy: boolean;
  /** Why the username was not used (legacy only). */
  reason?: 'not-linux-compatible' | 'reserved' | 'runtime-collision';
}

/**
 * The Linux account name of a human user inside a personal execution
 * environment. `taken` holds the names the runtime's base passwd/group already
 * use (a collision is never resolved by taking over that account). Throws
 * `LinuxAccountError` when neither the username nor `user-<uid>` is safe.
 */
export function linuxAccountName(user: { username: string | undefined; uid: number }, taken: ReadonlySet<string> = new Set()): LinuxAccount {
  if (!Number.isSafeInteger(user.uid) || user.uid <= 0) throw new LinuxAccountError('a personal account needs its non-root uid');
  const name = typeof user.username === 'string' ? normalizeUsername(user.username) : '';
  let reason: LinuxAccount['reason'];
  if (!LINUX_USERNAME_PATTERN.test(name)) reason = 'not-linux-compatible';
  else if (usernameReservation(name)) reason = 'reserved';
  else if (taken.has(name)) reason = 'runtime-collision';
  else return { name, legacy: false };
  const fallback = `user-${user.uid}`;
  if (taken.has(fallback)) throw new LinuxAccountError(`no collision-free Linux account for uid ${user.uid}`);
  return { name: fallback, legacy: true, reason };
}
