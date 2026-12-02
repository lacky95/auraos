/**
 * The owner's host-account approval of one installation (ADR 0078 of the
 * native host; core identity/hostAccount.ts):
 *
 *   POST /api/admin/apps/host-account {appId}                 approve (the manifest must declare `hostAccount`)
 *   POST /api/admin/apps/host-account {appId, revoke: true}   remove the approval
 *
 * A runtime with `identity: host-account` runs every workload as the account
 * its provider runs as on its host: no app identity, no App Home boundary.
 * The app starts there only when its manifest accepts that and the owner
 * approved exactly that for its installation. An owner action at `fresh`
 * (the password, or the host operator), compare-and-set on the installation
 * record, audited (`app.host-account-approved` / `-revoked`). Applies to the
 * next start; nothing running is touched (a revoke does not stop an instance).
 */
import * as core from '@aura/core';
import { auditOwner, ownerAction, type OwnerActor } from './approvals/admin.ts';
import { json } from './approvals/service.ts';
import { requesterReason } from './approvals/display.ts';

type Ctx = Parameters<typeof ownerAction>[0];
type Mgr = ReturnType<typeof core.getAppManager>;

export interface HostAccountDeps {
  ownerAction(ctx: Ctx, req: Parameters<typeof ownerAction>[1]): Promise<OwnerActor | Response>;
  audit(actor: OwnerActor, action: string, opts: Parameters<typeof auditOwner>[2]): Promise<void>;
  mgr: Pick<Mgr, 'registry' | 'getAllInstances' | 'ensureInstallation'>;
  hosts: Pick<core.AppHostStore, 'setHostAccount'>;
  now?: () => number;
}

export function liveHostAccountDeps(): HostAccountDeps {
  return {
    ownerAction: (ctx, req) => ownerAction(ctx, req),
    audit: (actor, action, opts) => auditOwner(actor, action, opts),
    mgr: core.getAppManager(),
    hosts: core.getAppHostServices().registry,
  };
}

export async function postHostAccount(ctx: Ctx, deps: HostAccountDeps = liveHostAccountDeps()): Promise<Response> {
  let b: Record<string, unknown>;
  try {
    const raw = await ctx.request.json();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return json({ error: 'invalid-request', message: 'body must be a JSON object' }, 400);
    b = raw as Record<string, unknown>;
  } catch { return json({ error: 'invalid-request', message: 'body must be JSON' }, 400); }
  const { appId, revoke } = b as { appId?: unknown; revoke?: unknown };
  if (typeof appId !== 'string' || (revoke !== undefined && typeof revoke !== 'boolean')) {
    return json({ error: 'invalid-request', message: 'expected { appId [, revoke: true] }' }, 400);
  }
  const m = deps.mgr.registry.getById(appId);
  if (!m) return json({ error: 'not-found', message: `unknown app: ${appId}` }, 404);
  let inst: core.AppInstallation | null;
  try {
    const r = await deps.mgr.ensureInstallation(appId);
    if (!r.installation) return json({ error: 'no-installation', message: r.error }, 409);
    inst = r.installation;
  } catch (err) {
    return json({ error: 'not-ready', message: `${appId}: its installation record can't be read (${(err as Error).message})` }, 503);
  }
  const current = inst.hostAccount?.digest ?? null;
  const running = deps.mgr.getAllInstances().filter((i) => i.appId === appId).length;

  if (revoke) {
    if (!current) return json({ ok: true, changed: false, appId, installationId: inst.installationId, approved: false });
    const actor = await deps.ownerAction(ctx, {
      action: 'admin.change', payload: { hostAccount: { appId, installationId: inst.installationId, revoke: true } }, level: 'fresh',
      title: `Stop allowing ${appId} to run as the host account`,
      details: [
        'It does not start on a runtime that runs workloads as its host account until you approve it again.',
        running ? `Running instances (${running}) keep running until stopped.` : 'It is not running.',
      ],
    });
    if (actor instanceof Response) return actor;
    const r = await deps.hosts.setHostAccount(inst.installationId, null, current);
    if (!r.ok) return json({ error: 'conflict', message: 'The installation record changed meanwhile. Try again.' }, 409);
    await deps.audit(actor, core.HOST_ACCOUNT_AUDIT_ACTIONS.revoked, { target: `installation:${inst.installationId}`, detail: { appId, digest: current } });
    return json({ ok: true, changed: true, appId, installationId: inst.installationId, approved: false });
  }

  const config = core.hostAccountConfigOf(m as { hostAccount?: { reason?: string } });
  if (!config) {
    return json({
      error: 'not-declared',
      message: `${appId} does not declare that it accepts running as a host account (manifest hostAccount): nothing to approve`,
    }, 409);
  }
  const digest = core.hostAccountDigest(config);
  if (current === digest) return json({ ok: true, changed: false, appId, installationId: inst.installationId, approved: true, digest });
  const reason = requesterReason((m as { hostAccount?: { reason?: string } }).hostAccount?.reason);
  const actor = await deps.ownerAction(ctx, {
    action: 'admin.change', payload: { hostAccount: { appId, installationId: inst.installationId, digest } }, level: 'fresh',
    title: `Allow ${appId} to run as the host account`,
    highRisk: [{
      item: 'Runs as the host account (no app identity)', added: true,
      why: 'On a runtime that runs workloads as its host account, its processes run unconfined as that account on that host: '
        + 'everything that account can read, write or start, this app can too. No app identity and no App Home boundary.',
    }],
    details: [
      `Grants exactly its manifest's declaration (${digest}) to installation ${inst.installationId}; revoke with \`aura admin apps host-account ${appId} --revoke\`.`,
      running ? `Applies to its next start (${running} running instance(s)).` : 'Applies to its next start.',
    ],
    ...(reason ? { reason } : {}),
  });
  if (actor instanceof Response) return actor;
  const approval: core.HostAccountApproval = { digest, approvedAt: (deps.now ?? Date.now)(), via: 'admin.host-account' };
  const r = await deps.hosts.setHostAccount(inst.installationId, approval, current);
  if (!r.ok) return json({ error: 'conflict', message: 'The installation record changed meanwhile. Try again.' }, 409);
  await deps.audit(actor, core.HOST_ACCOUNT_AUDIT_ACTIONS.approved, {
    target: `installation:${inst.installationId}`, detail: { appId, digest, via: 'admin.host-account' },
  });
  return json({ ok: true, changed: true, appId, installationId: inst.installationId, approved: true, digest });
}
