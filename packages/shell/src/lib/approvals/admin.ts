/**
 * The owner's management routes (D50): grants, API keys, the audit trail, the
 * access report, manifest edits and the few other changes that took the
 * shared admin session before. That credential is gone; the owner decides.
 *
 *   the owner in the desktop (a login session, not through an app)  → directly
 *   the host operator (its one-time ticket, D8)                     → directly
 *   the owner through a trusted system UI (Settings, D45): a read   → directly
 *   …a change, and every app instance (the CLI and agents in the
 *   System Terminal)                                                → 202 needs-approval;
 *       the owner decides in the desktop, the caller sends the same
 *       request again with `X-Aura-Approval` and it is used up once
 *
 * Levels (D9): `fresh` (the password; or the host operator, D18, which over
 * HTTP is the only way when the owner requires HTTPS, D63)
 * for privileged permissions, Docker or `*` tools, sidecars.privileged and
 * API key creation; `session` (one click) for the rest, reads included.
 * Who may call these routes at all is the route manifest's (OWNER_MANAGES).
 *
 * Every record and audit entry names the owner or the operator: for an
 * approved request, the owner who approved it, with the requester beside it.
 */
import * as core from '@aura/core';
import type { APIContext } from 'astro';
import type { AccessPrincipal, ApprovalAction, ApprovalExplanation, ApprovalLevel, ApprovalRisk, ChangeAttribution } from '@aura/core';
import { authenticate } from '../auth.ts';
import { bearerToken, type CallerPrincipal } from '../access/identify.ts';
import { shellOwner } from '../appHostHandoff.ts';
import { adminDisplay, isRiskyPermission, isRiskyTool } from './display.ts';
import {
  actionGate, json, liveApprovalDeps, presentedApproval, presentedPurpose, requesterSummary, type ApprovalServiceDeps,
} from './service.ts';

/** The owner's management actions, opening an app's source (Track P), creating an app (D109 AF2, appCreate.ts), activating a release (Phase 6 U) and activating system patches (7b): same flow. */
export type AdminApprovalAction = Extract<ApprovalAction, `admin.${string}` | 'app.source.open' | 'app.create' | 'system.release.activate' | 'system.patch.activate'>;

/** One owner-management request, as its route validated it. */
export interface AdminRequest {
  action: AdminApprovalAction;
  /** Exactly what is approved: the approval binds its hash. */
  payload: unknown;
  level: ApprovalLevel;
  /** For the dialog, from the validated request: "Grant io.lakner.terminalx terminal.screen.read". */
  title: string;
  details?: readonly string[];
  /** Server-built high-risk lines, shown first (e.g. approving an app's root request, lib/appRunAs.ts). */
  highRisk?: readonly ApprovalRisk[];
  /** An app's own words that go with it (its manifest's reason), shown only under the dialog's label. */
  reason?: string;
  /** The exact change approved, as a unified diff (a system patch activation, D68 "exact diff review"). */
  diff?: string;
  /** D109 AF2: the requester's summary (Markdown, display.ts `requesterExplanation`), shown apart from the facts. */
  explanation?: ApprovalExplanation;
  /**
   * The owner's desktop session alone is not enough: the change is confirmed
   * in the shell's approval dialog (Settings) or by the host operator.
   * Turning Developer Mode on (D1, D60); its level is `fresh`.
   */
  confirmed?: { where: string };
}

/** Who acted, for the record and the audit trail. */
export interface OwnerActor {
  by: ChangeAttribution;
  /** Audit detail: the app it came through, or the request the owner approved. */
  detail: Record<string, unknown>;
}

type RouteCtx = Pick<APIContext, 'request' | 'cookies'> & { clientAddress?: string };

export interface OwnerActionDeps {
  approvals: ApprovalServiceDeps;
  authenticate(request: Request): Promise<CallerPrincipal | Response>;
  shellOwner(ctx: RouteCtx): Promise<{ error: string; status: number } | { identity: unknown }>;
}

export function liveOwnerActionDeps(): OwnerActionDeps {
  return { approvals: liveApprovalDeps(), authenticate: (request) => authenticate(request), shellOwner: (ctx) => shellOwner(ctx) };
}

/**
 * The gate of one owner-management request: who acts (the request may go
 * ahead, any approval it presented is used up), or the answer to send.
 */
// @security-control inv.privileged-change-approved
export async function ownerAction(
  ctx: RouteCtx, req: AdminRequest, deps: OwnerActionDeps = liveOwnerActionDeps(),
): Promise<OwnerActor | Response> {
  const principal = await deps.authenticate(ctx.request);
  if (principal instanceof Response) return principal;
  if (principal.kind === 'operator') return { by: core.operatorAttribution(), detail: {} };
  if (principal.kind === 'anonymous') return json({ error: 'unauthenticated' }, 401);
  // D85 A1: another Aura's principal manages nothing here, whatever its role.
  if (core.isForeignPrincipal(principal as { systemId?: unknown })) return json({ error: 'foreign-system' }, 403);
  // I.2 §3: a member is never the owner, and its escalation is refused, not routed to the
  // owner's approval (approval routing per user is post-alpha, M1): its own login, and an
  // app instance acting for it (e.g. the member's own System Terminal, C4).
  if (principal.kind === 'user' && principal.role !== 'owner') return json({ error: 'owner-required' }, 403);
  if (principal.kind === 'instance' && principal.userId !== undefined && !core.isOwnerUserId(principal.userId)) {
    return json({ error: 'owner-required' }, 403);
  }
  // D112: a provider's onward call for an interface-granted app manages nothing and asks
  // the owner for nothing (the gate refuses it first: no owner rule is delegable).
  if (principal.kind === 'instance' && (principal as core.InstancePrincipal).delegation) return json({ error: 'not-delegable' }, 403);

  if (principal.kind === 'user' && !principal.through && req.confirmed) {
    return json({ error: 'needs-confirmation', message: req.confirmed.where }, 403);
  }
  if (principal.kind === 'user' && !principal.through) {
    // A login cookie rides on a sibling App Host's request too (same site): a
    // change by cookie needs the desktop's own Origin. A bearer is no cookie.
    if (req.action !== 'admin.read' && bearerToken(ctx.request) === null) {
      const owner = await deps.shellOwner(ctx);
      if ('error' in owner) return json({ error: owner.error }, owner.status);
    }
    return { by: core.userAttribution(principal), detail: {} };
  }
  if (principal.kind === 'user' && req.action === 'admin.read') {
    return { by: core.userAttribution(principal), detail: { through: principal.through?.appId } };
  }
  return approvedRequest(deps.approvals, principal, ctx.request, req);
}

/** An app's request, or a change through Settings: the owner approves exactly this one. */
async function approvedRequest(
  deps: ApprovalServiceDeps, principal: AccessPrincipal, request: Request, req: AdminRequest,
): Promise<OwnerActor | Response> {
  const gate = actionGate(deps, principal, { approvalId: presentedApproval(request), purpose: presentedPurpose(request) });
  if (await gate.allows(req.action, req.payload)) {
    const record = gate.consumed();
    const decided = record?.decidedBy;
    if (!record || !decided) return json({ error: 'wrong-state' }, 409);
    return {
      by: decided.kind === 'user' ? core.userAttribution({ userId: decided.userId, sessionId: decided.sessionId }) : core.operatorAttribution(),
      detail: { requestedBy: requesterSummary(record.requester), approval: record.id },
    };
  }
  return gate.needsApproval({
    action: req.action, payload: req.payload, level: req.level,
    display: (by) => ({
      ...adminDisplay(req.title, req.details ?? [], by),
      ...(req.highRisk?.length ? { highRisk: [...req.highRisk] } : {}),
      ...(req.reason ? { reason: req.reason } : {}),
      ...(req.diff ? { diff: req.diff } : {}),
      ...(req.explanation ? { explanation: req.explanation } : {}),
    }),
  });
}

/** Append an owner change to the audit trail (never throws). */
export async function auditOwner(
  actor: OwnerActor | null,
  action: string,
  opts: { target?: string; outcome?: 'ok' | 'denied' | 'failed'; detail?: Record<string, unknown> } = {},
): Promise<void> {
  try {
    await core.getAuthServices().audit.record({
      by: actor?.by ?? { kind: 'anonymous' },
      action,
      ...(opts.target ? { target: opts.target } : {}),
      ...(opts.outcome ? { outcome: opts.outcome } : {}),
      ...(actor && Object.keys(actor.detail).length || opts.detail ? { detail: { ...actor?.detail, ...opts.detail } } : {}),
    });
  } catch (err) {
    console.warn(`[auth] audit write failed: ${(err as Error).message}`);
  }
}

// ── levels (D9) ─────────────────────────────────────────────────────────────

/** Granting a privileged permission needs the password (every GrantStore permission is one). */
export const grantLevel = (permission: string): ApprovalLevel =>
  core.isPrivilegedPermission(permission) || isRiskyPermission(permission) ? 'fresh' : 'session';

/**
 * A manifest edit that adds a high-risk tool (docker, `*`, `#`) or a
 * high-risk permission (core auth/privileged.ts, the list install and setup
 * read, D139) needs the password; any other edit, and every removal, one click.
 */
export function manifestEditLevel(edit: { action: string; tool?: string; tools?: readonly string[]; permission?: string }): ApprovalLevel {
  switch (edit.action) {
    case 'add-tool':
    case 'add-service-tool':
      return edit.tool && isRiskyTool(edit.tool) ? 'fresh' : 'session';
    case 'set-tools':
      return (edit.tools ?? []).some(isRiskyTool) ? 'fresh' : 'session';
    case 'add-permission':
      return edit.permission ? grantLevel(edit.permission) : 'session';
    default:
      return 'session';
  }
}
