/**
 * DecisionTickets — a kernel authorization decision, spendable once.
 *
 *   issue(instance, permission, subject)  the Authorizer decides for the
 *                                         instance principal; on allow, a
 *                                         random ticket bound to {app,
 *                                         instance, user, permission, subject}
 *   redeem(ticket)                        the binding, once; then gone
 *
 * For a call the kernel authorizes but another party carries out: an app asks
 * the kernel (through its App Host gateway, which proves the instance), and
 * the desktop session that performs the call redeems the ticket and checks it
 * belongs to the app that sent it and to that subject (ADR 0043, the ASI app
 * path). The desktop never asserts a permission on an app's behalf. Generic:
 * `subject` is an opaque string the caller chooses (an ASI operation name);
 * nothing here knows ASI.
 *
 * In memory only (on the `AuthServices` singleton): a ticket lives
 * `DECISION_TICKET_TTL_MS`, a restart drops every open one, and nothing is
 * persisted. A ticket never carries an MVP auto-grant: only a permission the
 * app declared (enforced) or was granted. At most `MAX_OPEN_DECISION_TICKETS`
 * are open at a time; beyond that `issue` refuses (`busy`).
 */
import { randomBytes } from 'node:crypto';
import type { InstancePrincipal, Principal } from './types.js';

export const DECISION_TICKET_TTL_MS = 30_000;
export const MAX_OPEN_DECISION_TICKETS = 1024;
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

export type DecisionTicketIssue =
  | { ok: true; ticket: string; expiresAt: number }
  | { ok: false; reason: 'denied' | 'busy' | 'invalid'; message: string };

export interface DecisionTicketDeps {
  authorize(principal: Principal, permission: string): Promise<{ allow: boolean; reason: string }>;
  now?(): number;
}

export class DecisionTickets {
  private readonly open = new Map<string, DecisionTicketBinding>();

  constructor(private readonly deps: DecisionTicketDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private sweep(now: number): void {
    for (const [t, b] of this.open) if (b.expiresAt <= now) this.open.delete(t);
  }

  async issue(principal: InstancePrincipal, permission: string, subject: string): Promise<DecisionTicketIssue> {
    if (principal.kind !== 'instance' || !principal.appId || !principal.instanceId) {
      return { ok: false, reason: 'invalid', message: 'only an app instance gets a decision ticket' };
    }
    if (!SUBJECT_RE.test(subject) || !permission) return { ok: false, reason: 'invalid', message: 'invalid subject' };
    const d = await this.deps.authorize(principal, permission);
    // Core's wording of an auto-grant (Authorizer); a ticket only carries a real decision.
    if (!d.allow || d.reason.includes('MVP auto-grant')) return { ok: false, reason: 'denied', message: d.reason };
    const now = this.now();
    this.sweep(now);
    if (this.open.size >= MAX_OPEN_DECISION_TICKETS) return { ok: false, reason: 'busy', message: 'too many open tickets' };
    const ticket = `dt1.${randomBytes(24).toString('base64url')}`;
    const expiresAt = now + DECISION_TICKET_TTL_MS;
    this.open.set(ticket, {
      appId: principal.appId, instanceId: principal.instanceId,
      ...(principal.userId ? { userId: principal.userId } : {}),
      permission, subject, expiresAt,
    });
    return { ok: true, ticket, expiresAt };
  }

  /** The ticket's binding, once: any redeem spends it. Null when unknown, spent or expired. */
  redeem(ticket: unknown): DecisionTicketBinding | null {
    if (typeof ticket !== 'string' || !TICKET_RE.test(ticket)) return null;
    const b = this.open.get(ticket);
    if (!b) return null;
    this.open.delete(ticket);
    return b.expiresAt > this.now() ? { ...b } : null;
  }
}
