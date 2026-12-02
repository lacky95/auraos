/**
 * `aura root` (Phase 5 stream J.6, P5-4, D55): the grants behind a root tab.
 *
 * The owner asks from their own System Terminal (`POST /api/admin/root`), and
 * approves with the password or the host operator (`fresh`). The shell then
 * issues ONE grant here: single use, bound to the user and the Terminal
 * instance, valid for two minutes, never persisted. Opening the root session
 * (the exec bridge, `{op:'open', root:<grant>}`) consumes it; the session is
 * a broker session into that same instance as uid 0 with Docker's default
 * capabilities, the user's Private Home and the Docker socket in the
 * session's own mount namespace only. Nothing outlives the session: a
 * Terminal or kernel restart ends it, and a new one needs a new approval.
 *
 * D116 §2.3/§2.4/§3: the same grants carry root jumps (`aura jump <target> --root [--root-home]`,
 * `POST /api/sessions/root`): each grant is bound to its target, HOME, runtime configuration and session id.
 */
import { randomBytes, randomUUID } from 'node:crypto';

export const ROOT_AUDIT_ACTIONS = { granted: 'root.granted', ended: 'root.ended', refused: 'root.refused' } as const;
/** The D64 switch (security/options.ts): `disabled` refuses `aura root` (Zero Trust). */
export const AURA_ROOT_OPTION = 'aura-root';
const GRANT_TTL_MS = 2 * 60_000;
const GRANT_RE = /^[A-Za-z0-9_-]{32,64}$/;

/**
 * What one root grant is bound to (D116 §3): the exact target (an instance id or `master`), the HOME selection,
 * the runtime and its root configuration digest at approval time, and the session it creates (its id is
 * generated here, before approval, and becomes the session's id). Identity is always root.
 */
export interface RootBinding {
  target: string;
  home: 'master' | 'private' | 'root';
  /** The master target's network mode (owner 2026-12-01 §1); absent for an instance target. */
  network?: 'none' | 'outbound';
  runtime: string;
  /** The kernel's digest of the runtime's root feature and its prerequisites' facts (`rootSessionPlan`). */
  config: string;
  sessionId: string;
}

interface RootGrant extends RootBinding { userId: string; expiresAt: number }

export class RootGrants {
  private readonly grants = new Map<string, RootGrant>();

  constructor(private readonly now: () => number = Date.now) {}

  /** A fresh single-use grant for this user's root session as bound (a new session id each time). */
  issue(userId: string, binding: Omit<RootBinding, 'sessionId'>): { grant: string; expiresAt: number; sessionId: string } {
    this.prune();
    const grant = randomBytes(24).toString('base64url');
    const expiresAt = this.now() + GRANT_TTL_MS;
    const sessionId = randomUUID();
    this.grants.set(grant, { ...binding, sessionId, userId, expiresAt });
    return { grant, expiresAt, sessionId };
  }

  /**
   * The binding, once, for the user, target and HOME it was issued for, before it expires; else null. A
   * presented grant is spent whatever the outcome (no second try with another target: replay-safe).
   */
  consume(grant: unknown, userId: string, target: string, home: RootBinding['home'], network?: RootBinding['network']): RootBinding | null {
    if (typeof grant !== 'string' || !GRANT_RE.test(grant)) return null;
    const g = this.grants.get(grant);
    this.grants.delete(grant);
    if (!g || g.userId !== userId || g.target !== target || g.home !== home || g.network !== network || g.expiresAt <= this.now()) return null;
    return { target: g.target, home: g.home, ...(g.network ? { network: g.network } : {}), runtime: g.runtime, config: g.config, sessionId: g.sessionId };
  }

  private prune(): void {
    const now = this.now();
    for (const [k, g] of this.grants) if (g.expiresAt <= now) this.grants.delete(k);
  }
}

/** A grant token's shape (the open frame's `root`), checked before anything else. */
export function isRootGrantToken(v: unknown): v is string {
  return typeof v === 'string' && GRANT_RE.test(v);
}
