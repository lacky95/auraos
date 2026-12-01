/**
 * D116 §2.3/§2.4/§3 (J1–J7): the approval of one root jump, `aura jump <target> --root [--root-home]`
 * (and `aura jump -m` = `aura jump master --root --root-home`).
 *
 *   POST /api/sessions/root {target, home}   target: an instance id or `master`; home: `private` (your
 *                                            Private Home, idmapped) or `root` (the target's /root)
 *                                            → {grant, expiresAt, sessionId}: single use, two minutes,
 *                                            consumed when the session opens on the exec bridge
 *
 * The kernel judges first (`rootSessionPlan`: the runtime's `sessions.identity.root` and its prerequisites,
 * §4.1), so nothing is asked for a session that can't be created. The approval is fresh (password or host
 * operator) and names target, identity, HOME, runtime and restrictions; the grant is bound to exactly those,
 * to the runtime configuration digest, and to a session id made before the approval (§3). Never the Docker
 * socket (that is `aura master`, D55). D124 future permission id: `session.root.open` (Alpha: the owner,
 * fresh; decided here, in ownerAction). Audited `root.granted`; the bridge audits `root.ended`.
 */
import * as core from '@aura/core';
import { auditOwner, ownerAction, type OwnerActor } from './approvals/admin.ts';
import { json } from './approvals/service.ts';
import { failureResponse } from './appResponse.ts';

type Ctx = Parameters<typeof ownerAction>[0];
type Mgr = ReturnType<typeof core.getAppManager>;
type Plan = Awaited<ReturnType<Mgr['sessions']['rootSessionPlan']>>;

export interface RootSessionDeps {
  ownerAction(ctx: Ctx, req: Parameters<typeof ownerAction>[1]): Promise<OwnerActor | Response>;
  audit(actor: OwnerActor, action: string, opts: Parameters<typeof auditOwner>[2]): Promise<void>;
  plan(target: string, home: 'private' | 'root', network?: 'none' | 'outbound' | 'host'): Promise<Plan>;
  grants: Pick<Mgr['rootGrants'], 'issue'>;
  ownerId(): string;
}

export function liveRootSessionDeps(): RootSessionDeps {
  const mgr = core.getAppManager();
  return {
    ownerAction: (ctx, req) => ownerAction(ctx, req),
    audit: (actor, action, opts) => auditOwner(actor, action, opts),
    plan: (target, home, network) => mgr.sessions.rootSessionPlan(target, home, network),
    grants: mgr.rootGrants,
    ownerId: () => core.ownerUserId(),
  };
}

const TARGET = /^[A-Za-z0-9_.:-]{1,200}$/;

/** The approval screen's lines (§3): what runs where, as whom, with which HOME, and what it can't do. */
/**
 * R-A (owner 2026-12-01 §2): what an app-identity (`--home app`) or root session in an instance can do with the app's
 * credentials, said before it is entered. The CLI prints the same sentence (aura-cli lib/enter-sandbox.ts).
 */
export const APP_CREDENTIALS_NOTICE = 'This session can read the app\'s credentials and act as the app (alpha limitation R-A).';

export function rootApprovalDetails(plan: Plan): string[] {
  const where = plan.master ? 'the master (this installation\'s shell container)' : `the instance ${plan.target}`;
  return [
    `Target: ${where}. Execution identity: Linux root (uid 0) inside it, with Docker's default capabilities (no NET_RAW).`,
    plan.privateHome
      ? 'HOME: your Private Home, mounted idmapped (files the session writes stay yours on disk). Your Private Home data IS accessible in this session.'
      : 'HOME: the independent root home /root. Your Private Home is NOT mounted or visible in this session.',
    `Runtime: ${plan.runtime} (root support: conditional, its prerequisites hold now).`,
    plan.master
      ? `Restrictions: no Docker socket, no host privileges; the data directory, keys, KV, secrets and socket are masked and /workspace is read-only. Network: ${plan.network === 'none' ? 'none (isolated)' : 'outbound (the reach of your own Terminal; never the master\'s loopback services)'}. Root can still signal the master\'s processes.`
      : 'Restrictions: no Docker socket, no host privileges; the container\'s seccomp and security profile stay. Root can affect the app and anything in its container.',
    // R-A (owner 2026-12-01 §2: an accepted, bounded alpha limitation; beta removes the token from process environments).
    ...(plan.master ? [] : [APP_CREDENTIALS_NOTICE]),
    'This approval is for one session only, for two minutes; it never detaches and ends with its client.',
  ];
}

export async function postRootSession(ctx: Ctx, deps: RootSessionDeps = liveRootSessionDeps()): Promise<Response> {
  let b: Record<string, unknown>;
  try {
    const raw = await ctx.request.json();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return json({ error: 'invalid-request', message: 'body must be a JSON object' }, 400);
    b = raw as Record<string, unknown>;
  } catch { return json({ error: 'invalid-request', message: 'body must be JSON' }, 400); }
  const { target, home, network } = b;
  if (typeof target !== 'string' || !TARGET.test(target) || (home !== 'private' && home !== 'root')
    || (network !== undefined && network !== 'none' && network !== 'outbound' && network !== 'host')) {
    return json({ error: 'invalid-request', message: 'expected { target: <instance id> | "master", home: "private" | "root", network?: "none" | "outbound" | "host" (master only) }' }, 400);
  }
  let plan: Plan;
  try {
    plan = await deps.plan(target, home, network as 'none' | 'outbound' | 'host' | undefined);
  } catch (err) {
    // §4.1: the kernel's refusal text is the actionable answer (D105 body; redacted for anyone but the owner).
    const e = err as { code?: string; reason?: string; hint?: string };
    const notFound = e.reason === 'installation-unresolved';
    const unsupported = e.code === 'feature-unsupported' || e.code === 'network-unavailable' || e.code === 'bad-request';
    return failureResponse(ctx, err, {
      coded: true, status: notFound ? 404 : e.code === 'bad-request' ? 400 : 409, error: notFound ? 'not-found' : unsupported ? e.code! : 'not-authorized',
      category: notFound ? 'not-found' : unsupported ? 'unsupported-feature' : 'permission-denied', ...(e.hint ? { hint: e.hint } : {}),
    });
  }
  const actor = await deps.ownerAction(ctx, {
    action: 'admin.change', payload: { rootSession: { target, home, ...(plan.network ? { network: plan.network } : {}), runtime: plan.runtime, config: plan.config } }, level: 'fresh',
    title: plan.master ? `Open a root session on the master (HOME ${home === 'root' ? '/root' : 'your Private Home'})` : `Open a root session in ${target}`,
    details: rootApprovalDetails(plan),
  });
  if (actor instanceof Response) return actor;
  const g = deps.grants.issue(deps.ownerId(), { target, home, ...(plan.network ? { network: plan.network } : {}), runtime: plan.runtime, config: plan.config });
  await deps.audit(actor, core.ROOT_AUDIT_ACTIONS.granted, {
    target: target === 'master' ? 'master' : `instance:${target}`, detail: { home, identity: 'root', ...(plan.master ? {} : { appCredentials: 'readable' }), ...(plan.network ? { network: plan.network } : {}), runtime: plan.runtime, session: g.sessionId, expiresAt: g.expiresAt },
  });
  return json({ ok: true, target, home, ...(plan.network ? { network: plan.network } : {}), grant: g.grant, expiresAt: g.expiresAt, sessionId: g.sessionId });
}
