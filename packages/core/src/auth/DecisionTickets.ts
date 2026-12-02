/**
 * DecisionTickets — a kernel authorization decision, spendable once.
 *
 *   issue(instance, permission, subject)  the Authorizer decides for the
 *                                         instance principal; on allow, a
 *                                         random ticket bound to {app,
 *                                         instance, user, permission, subject}
 *   redeem(ticket, expected)              the binding, once, when it matches
 *                                         what the redeemer expects; then gone
 *
 * For a call the kernel authorizes but another party carries out: an app asks
 * the kernel (through its App Host gateway, which proves the instance), and
 * the desktop session that performs the call redeems the ticket, naming the
 * app (and, when it knows it, the instance) of the window that sent it, the
 * subject and its own user (ADR 0043, the ASI app path). A ticket is spent
 * only by a redeem that matches all of them: a window of another app, another
 * instance or another user's desktop can neither use nor burn it. The desktop
 * never asserts a permission on an app's behalf. Generic: `subject` is an
 * opaque string the caller chooses (an ASI operation name); nothing here
 * knows ASI.
 *
 * In memory only (on the `AuthServices` singleton): a ticket lives
 * `DECISION_TICKET_TTL_MS`, a restart drops every open one, and nothing is
 * persisted. A ticket never carries an MVP auto-grant (the Authorizer's
 * structured `auto`): only a permission the app declared (enforced) or was
 * granted. Each app has at most `MAX_OPEN_DECISION_TICKETS_PER_APP` open at a
 * time, so one app cannot crowd out another; beyond that `issue` refuses it
 * (`busy`) until its own tickets are spent or expire.
 */
import { randomBytes } from 'node:crypto';
import type { InstancePrincipal, Principal } from './types.js';

export const DECISION_TICKET_TTL_MS = 30_000;
/** Open (unspent, unexpired) tickets per app, across its instances. */
export const MAX_OPEN_DECISION_TICKETS_PER_APP = 16;
const TICKET_RE = /^dt1\.[A-Za-z0-9_-]{32}$/;
const SUBJECT_RE = /^[A-Za-z0-9._:-]{1,128}$/;

/** What a ticket proves: the kernel allowed this instance `permission` for `subject`. */
export interface DecisionTicketBinding {
  appId: string;
  instanceId: string;
  /** The user the instance acts for, when it acts for one. */
  userId?: string;
  permission: string;
  subject: string;
  expiresAt: number;
}

/**
 * What the redeemer knows about the call it performs. `appId` and `subject`
 * are required; `instanceId` is checked when given; `userId` is the
 * redeemer's own user, which must be the ticket's when the ticket names one.
 */
export interface DecisionTicketExpectation {
  appId: string;
  subject: string;
  instanceId?: string;
  userId?: string;
}

export type DecisionTicketIssue =
  | { ok: true; ticket: string; expiresAt: number }
  | { ok: false; reason: 'denied' | 'busy' | 'invalid'; message: string };

export interface DecisionTicketDeps {
  authorize(principal: Principal, permission: string): Promise<{ allow: boolean; reason: string; auto?: boolean }>;
  now?(): number;
}

export class DecisionTickets {
  private readonly open = new Map<string, DecisionTicketBinding>();

  constructor(private readonly deps: DecisionTicketDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** Drop expired tickets; the number still open for `appId`. */
  private sweep(now: number, appId: string): number {
    let mine = 0;
    for (const [t, b] of this.open) {
      if (b.expiresAt <= now) this.open.delete(t);
      else if (b.appId === appId) mine++;
    }
    return mine;
  }

  async issue(principal: InstancePrincipal, permission: string, subject: string): Promise<DecisionTicketIssue> {
    if (principal.kind !== 'instance' || !principal.appId || !principal.instanceId) {
      return { ok: false, reason: 'invalid', message: 'only an app instance gets a decision ticket' };
    }
    if (!SUBJECT_RE.test(subject) || !permission) return { ok: false, reason: 'invalid', message: 'invalid subject' };
    const d = await this.deps.authorize(principal, permission);
    // A ticket only carries a real decision, never an MVP auto-grant.
    if (!d.allow || d.auto === true) return { ok: false, reason: 'denied', message: d.reason };
    const now = this.now();
    if (this.sweep(now, principal.appId) >= MAX_OPEN_DECISION_TICKETS_PER_APP) {
      return { ok: false, reason: 'busy', message: 'too many open tickets for this app' };
    }
    const ticket = `dt1.${randomBytes(24).toString('base64url')}`;
    const expiresAt = now + DECISION_TICKET_TTL_MS;
    this.open.set(ticket, {
      appId: principal.appId, instanceId: principal.instanceId,
      ...(principal.userId ? { userId: principal.userId } : {}),
      permission, subject, expiresAt,
    });
    return { ok: true, ticket, expiresAt };
  }

  /**
   * The ticket's binding, once, when it matches `expected`: only a matching
   * redeem spends it. Null when unknown, spent, expired or not the expected
   * app's, instance's, user's or subject's (then it stays open for its owner).
   */
  redeem(ticket: unknown, expected: DecisionTicketExpectation): DecisionTicketBinding | null {
    if (typeof ticket !== 'string' || !TICKET_RE.test(ticket)) return null;
    const b = this.open.get(ticket);
    if (!b) return null;
    if (b.expiresAt <= this.now()) {
      this.open.delete(ticket);
      return null;
    }
    if (b.appId !== expected.appId || b.subject !== expected.subject) return null;
    if (expected.instanceId !== undefined && b.instanceId !== expected.instanceId) return null;
    if (b.userId !== undefined && b.userId !== expected.userId) return null;
    this.open.delete(ticket);
    return { ...b };
  }
}
