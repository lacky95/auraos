/**
 * The install gate of `/api/nexus/install` and `/api/nexus/update/<id>`
 * (D31): core's pipeline asks `approval(binding)` before it installs, and the
 * gate answers yes only for a consumed owner approval of exactly that binding
 * (`X-Aura-Approval`), or the host operator's code for it (`operatorCode`).
 * Otherwise the route answers 202 needs-approval with a new pending approval
 * whose dialog shows the binding and the PermissionDiff. Nothing in the
 * request body can approve an install: `autoApprove` is gone.
 *
 * Stream C (Q7): the approved binding names the app's Context keys
 * (`context[]`); once the install lands, the same decision grants each as
 * `context.read:<KEY>` to the installation it landed as (S1), attributed to
 * whoever approved it (`grantContext`).
 * A key the update no longer declares keeps its grant, which counts only
 * while declared.
 *
 * Owner decision 5-main item 3: a root request (`binding.execution`) is part
 * of the binding, so only this approval (at `fresh`, display.ts
 * `installRisks`) grants it; core records it on the installation and the
 * gate audits it (`app.execution-approved`).
 */
import * as core from '@aura/core';
import type { AccessPrincipal, ApprovalLevel, CheckoutSafety, InstallBinding, InstallRecord, NexusProgressEvent, PermissionDiff } from '@aura/core';
import { installDisplay, installLevel } from './display.ts';
import { actionGate, json, presentedApproval, presentedPurpose, requesterSummary, type ApprovalServiceDeps } from './service.ts';
import { errorResponse, legacyErrorBody } from '../appResponse.js';
import { nexusFailure, nexusFailureBody } from '../nexusErrors.ts';

/** A dev checkout that holds work: its own refusal text and what a replace would lose. */
function devCheckoutResponse(message: string, checkout: CheckoutSafety, status: number): Response {
  return json({ error: 'dev-checkout', category: 'conflict', message, code: 'dev-checkout', checkout }, status);
}

type InstallGenerator = AsyncGenerator<NexusProgressEvent, InstallRecord | null, { approve: boolean } | void>;

/**
 * The gate for one install request, to pass as core's `approval` option.
 * `override`: a patch activation (Track P) names its own level and the diff
 * against the running copy.
 */
export function installGate(
  deps: ApprovalServiceDeps, principal: AccessPrincipal, request: Request, operatorCode: unknown,
  override?: {
    level: (binding: InstallBinding) => ApprovalLevel; diff: PermissionDiff;
    /** A patch activation's series lines and exact diff (lib/patchActivation.ts), added to the dialog. */
    details?: string[]; exactDiff?: string;
  },
  /** Where the approved Context keys are granted: GrantStore, the admin audit, the installation the app landed as. */
  contextGrants: () => Pick<core.AuthServices, 'grants' | 'audit'> & { installationOf(appId: string, scope: string): Promise<string | null> } = () => {
    const svc = core.getAuthServices();
    return { grants: svc.grants, audit: svc.audit, installationOf: (appId, scope) => core.getAppManager().installationIdOf(appId, scope) };
  },
) {
  const gate = actionGate(deps, principal, {
    approvalId: presentedApproval(request), purpose: presentedPurpose(request),
    ...(operatorCode !== undefined ? { operatorCode } : {}),
  });
  let approved: { binding: InstallBinding; by: core.GrantedBy } | null = null;
  return {
    approval: async (binding: InstallBinding) => {
      const ok = await gate.allows(binding.action, binding);
      if (ok) {
        const d = gate.consumed()?.decidedBy;
        approved = { binding, by: d?.kind === 'user' ? core.userAttribution({ userId: d.userId, sessionId: d.sessionId }) : core.operatorAttribution() };
      }
      return ok;
    },
    /** After the install landed: grant the Context keys the approved binding names. */
    grantContext: async (): Promise<void> => {
      if (!approved || !(approved.binding.context ?? []).length) return;
      const { binding, by } = approved;
      const { grants, audit, installationOf } = contextGrants();
      const installationId = await installationOf(binding.appId, binding.scope);
      if (!installationId) {
        console.warn(`[nexus] ${binding.appId} has no installation in scope ${binding.scope}: its approved Context keys are not granted (aura grant them after it has one)`);
        return;
      }
      for (const key of binding.context) {
        try {
          const r = await grants.grant({ kind: 'app', id: binding.appId }, core.contextReadPermission(key), { by, appScope: binding.scope, installationId });
          if (r.changed) {
            await audit.record({ by, action: 'grant', target: `app:${binding.appId}`, outcome: 'ok', detail: { permission: core.contextReadPermission(key), appScope: binding.scope, installationId, via: binding.action } })
              .catch(() => undefined);
          }
        } catch (err) {
          console.warn(`[nexus] context grant ${key} for ${binding.appId} failed: ${(err as Error).message}`);
        }
      }
    },
    /**
     * After the install landed: the audit row of an approved root request
     * (core recorded it on the installation, identity/execution.ts).
     */
    auditExecution: async (): Promise<void> => {
      const ex = approved?.binding.execution;
      if (!approved || !ex || !ex.renew) return;
      const { binding, by } = approved;
      await contextGrants().audit.record({
        by, action: core.EXECUTION_AUDIT_ACTIONS.approved, target: `app:${binding.appId}`, outcome: 'ok',
        detail: { appScope: binding.scope, runAs: ex.runAs, digest: ex.digest, via: binding.action, approval: gate.consumed()?.id },
      }).catch(() => undefined);
    },
    /**
     * Owner decision 11: an install the start gate refused (422) leaves the same audit row as a refused
     * app at registry load (`app.contract-refused`), attributed to whoever asked, with `stage: 'install'`.
     */
    auditRefused: async (body: core.AuraErrorBody, action: string): Promise<void> => {
      // The audit trail must never change the answer (the 422 goes out whatever happens here).
      try {
        const requester = core.approvalRequester(principal);
        await contextGrants().audit.record({
          by: refusalAttribution(principal), action: core.CONTRACT_AUDIT_ACTIONS.refused,
          ...(body.target ? { target: `app:${body.target}` } : {}), outcome: 'failed',
          detail: { code: body.error, reason: body.message, stage: 'install', via: action, ...(requester ? { requestedBy: requesterSummary(requester) } : {}) },
        });
      } catch (err) {
        console.warn(`[nexus] audit of the refused install of ${body.target ?? 'an app'} failed: ${(err as Error).message}`);
      }
    },
    /** The approval consumed for this install, and who gave it (null before, or without one). */
    consumed: (): { id: string | undefined; by: core.GrantedBy } | null => (approved ? { id: gate.consumed()?.id, by: approved.by } : null),
    needsApproval: (binding: InstallBinding, coreDiff: PermissionDiff) => {
      const diff = override?.diff ?? coreDiff;
      return gate.needsApproval({
        action: binding.action, payload: binding, level: override ? override.level(binding) : installLevel(binding, diff),
        display: (by) => {
          const d = installDisplay(binding, diff, by);
          return override?.details || override?.exactDiff
            ? { ...d, details: [...d.details, ...(override.details ?? [])], ...(override.exactDiff ? { diff: override.exactDiff } : {}) }
            : d;
        },
      }, { diff });
    },
  };
}

/** Who asked for a refused install: their user (an app instance acts for its user, else the owner), or the host operator. */
function refusalAttribution(p: AccessPrincipal): core.AuditInput['by'] {
  if (p.kind === 'operator') return core.operatorAttribution();
  if (p.kind === 'user') return core.userAttribution(p);
  if (p.kind === 'instance') return core.userAttribution({ userId: p.userId ?? core.ownerUserId() });
  return { kind: 'anonymous' };
}

/**
 * Run an install or update to its answer: the record, an identity question,
 * or needs-approval. The generator is abandoned at a question, as before.
 */
export async function runInstall(
  it: InstallGenerator,
  gate: ReturnType<typeof installGate>,
  errorStatus: (ev: Extract<NexusProgressEvent, { type: 'error' }>) => number = () => 500,
  /** The request, so a failure is worded for its reader (D105 Pass B: whole to the owner, redacted to anyone else). */
  reader?: { request: Request; locals?: App.Locals },
): Promise<Response> {
  try {
    let cursor = await it.next();
    while (!cursor.done) {
      const ev = cursor.value;
      if (ev.type === 'identity.choice') {
        await it.return(null).catch(() => undefined);
        return json({ ok: false, needsIdentityChoice: true, conflict: ev.conflict });
      }
      if (ev.type === 'permission.needed') {
        await it.return(null).catch(() => undefined);
        return gate.needsApproval(ev.binding, ev.diff);
      }
      // The start gate (D48, D108 A1): an app this AuraOS never starts is 422 with its D105 body on every install path.
      if (ev.type === 'error' && ev.body) {
        await gate.auditRefused(ev.body, ev.action ?? 'nexus.install');
        return errorResponse(422, ev.body);
      }
      // Over a dev checkout that holds work: what a replace would lose, so the store can offer Replace.
      if (ev.type === 'error' && ev.checkout) return devCheckoutResponse(ev.message, ev.checkout, errorStatus(ev));
      if (ev.type === 'error') return errorResponse(ev.message, errorStatus(ev));
      if (ev.type === 'install.done') { await gate.grantContext(); await gate.auditExecution(); return json({ ok: true, record: ev.record }); }
      cursor = await it.next();
    }
    if (cursor.value) { await gate.grantContext(); await gate.auditExecution(); }
    return json({ ok: true, record: cursor.value });
  } catch (err) {
    // Refused before approval, nothing written (e.g. foreign install inputs): the D105 body, 400.
    if (err instanceof core.InstallRefusedError) return errorResponse(400, err.body);
    // Over a dev checkout with work in no release: what update answers, so the store can offer Replace.
    if (err instanceof core.DevCheckoutError) return devCheckoutResponse(err.message, err.checkout, 409);
    // Phase 7a: an activation that is busy, failed before the swap, or cannot switch atomically says so.
    const e = err as Error & { code?: string; heldBy?: unknown; step?: string };
    const activation = e.code === core.ACTIVATION_BUSY ? 409 : e.code === 'install-prepare-failed' ? 422 : e.code === core.INSTALL_NOT_ATOMIC ? 503 : 0;
    if (activation) {
      return json({
        error: e.message, code: e.code, ...(e.heldBy ? { heldBy: e.heldBy } : {}), ...(e.step ? { step: e.step } : {}),
      }, activation);
    }
    // D105 Pass B (review row 29): 422 manifest-invalid, 403 registry-login, 409 scope-immutable, … instead of a 500.
    if (reader) return nexusFailure(reader, err);
    const { status, body } = nexusFailureBody(err, 'app');
    return errorResponse(status, legacyErrorBody(body));
  }
}
