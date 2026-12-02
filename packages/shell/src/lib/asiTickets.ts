/**
 * The ASI ticket routes (ADR 0043): the server half of the app path to the
 * native host's ASI provider.
 *
 *   POST /api/os/asi/ticket/<operation>   an app instance, through its App Host
 *                                         gateway: the kernel decides for that
 *                                         instance and issues a single-use ticket
 *                                         (core `DecisionTickets`)
 *   POST /api/os/asi/redeem               the owner's desktop session, naming the
 *        {ticket, appId, instanceId,      sending window's app and instance and the
 *         operation}                      operation: spends the ticket only when
 *                                         it is theirs (and this user's)
 *
 * The Shell's AuraChannel handler (lib/asiChannel.ts) redeems the ticket an app
 * window sent, naming that window's app and instance (from the frame, never
 * the message) and the requested operation, before it asks the host. A
 * mismatch neither answers nor spends: a ticket sent from the wrong window
 * stays usable by its owner. Only operations in the contract leaf's
 * permission table can be ticketed: there is no second list. Transport only;
 * the decision is core's (Authorizer), the route access manifest's row is the
 * edge check.
 */
import type { InstancePrincipal } from '@aura/core';
import { ASI_PERMISSION_OF_OPERATION, type AsiOperation } from '@aura/core/asi';

export interface AsiTicketDeps {
  /** The instance the App Host gateway proved for this request, or null without a valid gateway claim. */
  gatewayInstance(request: Request): InstancePrincipal | null;
  tickets: {
    issue(principal: InstancePrincipal, permission: string, subject: string): Promise<
      { ok: true; ticket: string; expiresAt: number } | { ok: false; reason: string; message: string }>;
    redeem(ticket: unknown, expected: { appId: string; subject: string; instanceId?: string; userId?: string }):
      { appId: string; instanceId: string; userId?: string; subject: string; expiresAt: number } | null;
  };
  /** The desktop's own owner login session (not an app acting as the owner), or null. */
  ownerSession(request: Request): Promise<{ userId: string } | null>;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

/** Whether `op` is an operation apps can reach: exactly the leaf's permission table. */
export function isTicketableOperation(op: unknown): op is AsiOperation {
  return typeof op === 'string' && Object.prototype.hasOwnProperty.call(ASI_PERMISSION_OF_OPERATION, op);
}

export async function issueAsiTicket(request: Request, operation: string | undefined, deps: AsiTicketDeps): Promise<Response> {
  if (!isTicketableOperation(operation)) return json({ error: 'unsupported-operation' }, 404);
  const principal = deps.gatewayInstance(request);
  if (!principal) return json({ error: 'gateway-required', message: 'An ASI ticket is issued to an app page through its App Host gateway.' }, 403);
  const permission = ASI_PERMISSION_OF_OPERATION[operation];
  const r = await deps.tickets.issue(principal, permission, operation);
  if (r.ok) return json({ ticket: r.ticket, expiresAt: r.expiresAt, operation }, 201);
  if (r.reason === 'busy') return json({ error: 'busy' }, 429);
  return json({ error: 'permission-denied', permission, message: r.message }, 403);
}

export async function redeemAsiTicket(request: Request, deps: AsiTicketDeps): Promise<Response> {
  const owner = await deps.ownerSession(request);
  if (!owner) return json({ error: 'login-required' }, 401);
  let body: unknown;
  try { body = await request.json(); } catch { return json({ error: 'invalid-body' }, 400); }
  const { ticket, appId, instanceId, operation } = (body ?? {}) as Record<string, unknown>;
  if (!isId(appId) || !isId(instanceId) || !isTicketableOperation(operation)) return json({ error: 'invalid-body' }, 400);
  // Spent only when it is this app instance's, for this operation and this user's desktop.
  const b = deps.tickets.redeem(ticket, { appId, instanceId, subject: operation, userId: owner.userId });
  if (!b) return json({ error: 'ticket-invalid' }, 404);
  return json({ appId: b.appId, instanceId: b.instanceId, operation: b.subject });
}

const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256;
