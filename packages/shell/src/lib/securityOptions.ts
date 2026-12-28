/**
 * `/api/admin/security-options` (D64): the security options registry
 * (core `security/options.ts`), read and written.
 *
 *   GET            → { options: EffectiveSecurityOption[] }: every option,
 *                    its effective value and where it comes from
 *   PUT {id, value} → { ok, changed, option }: a `policy` option only
 *
 * An owner route (D50, lib/approvals/admin.ts `ownerAction`): a read is
 * direct for the owner, Settings and the host operator. A change is each
 * option's `change` level (`fresh`, the password): the owner approves it in
 * the shell's dialog, coming from Settings or the System Terminal; the host
 * operator acts directly. So with `fresh-auth-require-https` on, turning it
 * off over HTTP needs HTTPS or the host (D63). An `env` option answers 409:
 * it is set on the host; a `record` or `file` option too: it is changed where
 * it always was.
 */
import * as core from '@aura/core';
import { auditOwner, ownerAction, type OwnerActor } from './approvals/admin.ts';
import { json } from './approvals/service.ts';
import { refreshAccessPolicy } from './access/policyMode.ts';
import { deploymentProbes } from './deploymentProbes.ts';
import { hostCommand } from './hostCommand.ts';

type Ctx = Parameters<typeof ownerAction>[0];

export interface SecurityOptionsDeps {
  ownerAction(ctx: Ctx, req: Parameters<typeof ownerAction>[1]): Promise<OwnerActor | Response>;
  store: Pick<core.SecurityPolicyStore, 'get' | 'set' | 'state' | 'reconfirm' | 'reset'>;
  audit(actor: OwnerActor, action: string, opts: Parameters<typeof auditOwner>[2]): Promise<void>;
  env: Record<string, string | undefined>;
  /** After a change: apply it to the next request (access-enforce, lib/access/policyMode.ts). */
  applied?(): Promise<void>;
  /** D117.9: the `deploy.*` entries' values (lib/deploymentProbes.ts); absent: shown as unknown. */
  probes?(): Promise<Record<string, core.SecurityOptionValue>>;
  /** D117.5: the Runtime Settings record, recovered by the same reconfirm (container only while failed closed). */
  runtimes?: Pick<core.RuntimeSettingsStore, 'read' | 'reconfirm'>;
}

export function liveSecurityOptionsDeps(): SecurityOptionsDeps {
  return {
    ownerAction: (ctx, req) => ownerAction(ctx, req),
    store: core.getAuthServices().securityPolicy,
    audit: (actor, action, opts) => auditOwner(actor, action, opts),
    env: process.env,
    applied: () => refreshAccessPolicy({ force: true }),
    runtimes: core.getAppManager().runtimeSettings,
    probes: () => deploymentProbes(),
  };
}

/**
 * Where an option with its own setting (`record`, `file`) is changed: the
 * command or Settings page, never the record key or the /data path (D105
 * Pass B, review row 28). An option not named here says only that it is not
 * changed here.
 */
const OWN_SETTING_PLACE: Readonly<Record<string, string>> = {
  'system-mode': '`aura mode developer|normal`',
  'shell-mode': '`aura shell mode dev|prod`',
  'app-run-as': '`aura admin apps run-as <app> app|root`',
  runtimes: 'Settings → Runtimes, or `aura runtime`',
};

/** The plain warning for access-enforce other than enforce (the approval dialog, the desktop badge, `aura status`). */
export const ACCESS_POLICY_OFF_WARNING = (mode: string) =>
  `WARNING: access enforcement is ${mode}. The access policy's AUTHORIZATION is off for everyone: every route without its own `
  + 'check (about 58 route files, e.g. stopping and removing apps, Nexus uninstall and registry credentials) becomes reachable '
  + 'by ANY signed-in caller or app/agent token, whatever its permissions. Authentication stays: anonymous callers are still '
  + 'refused (401) outside the public routes. The security options, approvals, password and user routes and App Host gateway '
  + 'calls stay protected. Set it back with `aura admin security set access-enforce enforce`.';

const show = (v: core.SecurityOptionValue): string =>
  v === true ? 'on' : v === false ? 'off' : Array.isArray(v) ? (v.join(', ') || '(none)') : String(v ?? '-');

export async function getSecurityOptions(ctx: Ctx, deps: SecurityOptionsDeps = liveSecurityOptionsDeps()): Promise<Response> {
  const actor = await deps.ownerAction(ctx, {
    action: 'admin.read', payload: { view: 'security-options' }, level: 'session', title: 'Show the security options',
  });
  if (actor instanceof Response) return actor;
  const read = await deps.store.state();
  const rt = await runtimesState(deps);
  const probes = await deps.probes?.().catch(() => ({})) ?? {};
  const options = resolved(read, deps.env, probes);
  return json({
    options,
    // D117.9: the weakened view (weaker than `secure`), and the defaults kept open by an owner decision (listed, not weakened).
    weakened: options.filter((o) => o.weakened).map((o) => o.id),
    openByDecision: options.filter((o) => o.openByDecision && !o.weakened).map((o) => o.id),
    // D117.5: where the policy stands; anything failed closed is shown with its recovery.
    policy: { state: read.state, initialized: read.initialized,
      ...(core.isPolicyFailedClosed(read.state) ? { recovery: POLICY_RECOVERY(read.state) } : {}) },
    ...(rt ? { runtimes: { state: rt, ...(core.isRuntimePolicyFailedClosed(rt) ? { recovery: RUNTIMES_RECOVERY(rt) } : {}) } } : {}),
  });
}

const resolved = (read: core.SecurityPolicyRead, env: Record<string, string | undefined>, probes: Record<string, core.SecurityOptionValue> = {}) =>
  core.resolveSecurityOptions(read.policy, env, undefined,
    { probes, ...(core.isPolicyFailedClosed(read.state) ? { failedClosed: read.state } : {}) });

/** D117.5 (RQ2): what to do while the security configuration is failed closed. */
export const POLICY_RECOVERY = (state: string) =>
  `The security configuration is ${state}: every security option runs at its fail-closed value (the strictest), `
  + (state === 'unreadable'
    ? 'because identity.key is unusable. The host operator restores /data/aura/secrets/identity.key from its backup, then reconfirms.'
    : 'and nothing becomes permissive by itself. Reconfirm it with `aura admin security reconfirm --reason "<why>"` (your password; '
      + `or the host operator on the host: ${hostCommand('aura admin security reconfirm')}; `
      + '`aura root` is off while failed closed): the damaged record is kept for review and the fail-closed values are written; set any '
      + 'permissive option again on purpose afterwards.');

/** D117.5: the Runtime Settings' state, or null when there are none here (or they can't be read: shown by `aura runtime`). */
async function runtimesState(deps: SecurityOptionsDeps): Promise<core.RuntimePolicyState | null> {
  if (!deps.runtimes) return null;
  try { return (await deps.runtimes.read()).state; } catch { return null; }
}

/** D117.5: what to do while the Runtime Settings are failed closed. */
export const RUNTIMES_RECOVERY = (state: string) =>
  `The Runtime Settings are ${state}: only the container runtime runs (no other runtime, no overrides) `
  + (state === 'unreadable'
    ? 'because identity.key is unusable. The host operator restores /data/aura/secrets/identity.key from its backup, then reconfirms.'
    : 'until you reconfirm with `aura admin security reconfirm`: the damaged record is kept for review and container only is written; '
      + 'enable other runtimes and set overrides again on purpose afterwards.');

/** Where a reconfirm ran: the owner with a fresh password, or the host operator (the operator principal: on the host; `aura master` with D116). */
const reconfirmContext = (actor: OwnerActor): string => actor.by.kind === 'operator' ? 'host-operator' : 'owner-fresh';
const REASON_MAX = 500;

/**
 * D117.5 recovery: `POST /api/admin/security-options/reconfirm {reason}`, the
 * owner at `fresh` or the host operator; only while the policy (or the Runtime
 * Settings) is failed closed, never on a valid record (owner decision
 * 2026-11-30: a recovery, not a way to change settings). Audited with the
 * actor, the context, the reason, the previous state and the result, a refusal
 * or a lost race too. Concurrency-safe: compare-and-set; the loser is told
 * to look again, and a rerun after success answers `policy-usable`.
 */
export async function reconfirmSecurityPolicy(ctx: Ctx, deps: SecurityOptionsDeps = liveSecurityOptionsDeps()): Promise<Response> {
  let body: unknown = {};
  try { body = await ctx.request.json(); } catch { /* checked below */ }
  const rawReason = (body && typeof body === 'object' ? (body as { reason?: unknown }).reason : undefined);
  const reason = typeof rawReason === 'string' ? rawReason.trim() : '';
  if (!reason || reason.length > REASON_MAX) {
    return json({ error: 'invalid-request', category: 'invalid-input', message: `A reason is required (1-${REASON_MAX} characters): it is audited with the recovery.`,
      hint: 'aura admin security reconfirm --reason "<why>"' }, 400);
  }
  const read = await deps.store.state();
  const rt = await runtimesState(deps);
  const policyFailed = core.isPolicyFailedClosed(read.state);
  const runtimesFailed = rt !== null && core.isRuntimePolicyFailedClosed(rt);
  if (!policyFailed && !runtimesFailed) return usable();
  if (read.state === 'unreadable' || rt === 'unreadable') {
    // The records can't be checked or written without identity.key: the host's recovery, not this route.
    return json({ error: 'identity-key-unusable', category: 'unavailable', message: POLICY_RECOVERY('unreadable') }, 409);
  }
  const actor = await deps.ownerAction(ctx, {
    action: 'admin.change', payload: { op: 'security.policy-reconfirm', state: read.state, ...(rt ? { runtimes: rt } : {}), reason }, level: 'fresh',
    title: 'Reconfirm the security configuration',
    details: [
      `Reason: ${reason}`,
      ...(policyFailed ? [POLICY_RECOVERY(read.state), 'Every security option is written at its fail-closed value; permissive ones are set again one by one.'] : []),
      ...(runtimesFailed ? [RUNTIMES_RECOVERY(rt!)] : []),
    ],
  });
  if (actor instanceof Response) return actor;
  const context = reconfirmContext(actor);
  const failed = async (target: string, action: string, previous: string, why: string) => {
    await deps.audit(actor, action, { target, outcome: 'failed', detail: { context, reason, previous, result: why } });
    return json({ error: 'conflict', category: 'conflict', message: 'The security configuration changed meanwhile. Look again (aura admin security) and retry if it is still failed closed.' }, 409);
  };
  let result: Awaited<ReturnType<core.SecurityPolicyStore['reconfirm']>> | null = null;
  if (policyFailed) {
    try { result = await deps.store.reconfirm(); }
    catch (err) {
      if (!(err instanceof core.SecurityOptionError)) throw err;
      if (err.code === 'policy-usable') { if (!runtimesFailed) return usable(); }
      else return failed('security:policy', core.SECURITY_AUDIT_ACTIONS.policyReconfirmed, read.state, 'changed-meanwhile');
    }
    if (result) {
      await deps.audit(actor, core.SECURITY_AUDIT_ACTIONS.policyReconfirmed, {
        target: 'security:policy', outcome: 'ok',
        detail: { context, reason, previous: result.previous, quarantined: result.quarantined !== null, result: 'fail-closed-values-written' },
      });
    }
  }
  let runtimes: { previous: core.RuntimePolicyState } | null = null;
  if (runtimesFailed) {
    try {
      const r = await deps.runtimes!.reconfirm();
      runtimes = { previous: r.previous };
      await deps.audit(actor, core.RUNTIME_AUDIT_ACTIONS.policyReconfirmed, {
        target: 'runtime:policy', outcome: 'ok',
        detail: { context, reason, previous: r.previous, quarantined: r.quarantined !== null, result: 'container-only-written' },
      });
    } catch (err) {
      if (!(err instanceof core.RuntimeChangeError)) throw err;
      if (err.code !== 'policy-usable') {
        const resp = await failed('runtime:policy', core.RUNTIME_AUDIT_ACTIONS.policyReconfirmed, rt!, 'changed-meanwhile');
        if (!result) return resp;
      } else if (!result) return usable();
    }
  }
  await deps.applied?.().catch(() => undefined);
  return json({
    ok: true, previous: result?.previous ?? read.state, options: resolved(await deps.store.state(), deps.env),
    ...(runtimes ? { runtimes } : {}),
    // Backlog reconfirm-quarantine-hint: what the damaged record named, UNTRUSTED (its MAC failed), for the
    // owner's deliberate re-set; never restored here (D117 Q3/Q7).
    ...(result?.untrustedHints?.length ? { untrustedHints: { note: UNTRUSTED_HINT_NOTE, values: result.untrustedHints } } : {}),
  });
}

/** The label every untrusted hint carries (route answer and CLI). */
export const UNTRUSTED_HINT_NOTE = 'From the damaged record, which failed its integrity check: NOT verified and NOT applied. '
  + 'Re-set a value only if you chose it yourself: aura admin security set <id> <value>.';

const usable = () => json({ error: 'policy-usable', category: 'conflict', message: 'The security configuration is valid: there is nothing to reconfirm.' }, 409);

/**
 * D117.9 reset (review F-M6), the owner at `fresh` or the host operator:
 *   DELETE /api/admin/security-options/<id>         one `policy` option back to its default
 *   DELETE /api/admin/security-options?to=default   every `policy` option back to its default
 *   DELETE /api/admin/security-options?to=secure    every `policy` option at its Zero Trust baseline
 * The id is removed from the sealed record (the default runs again), or the `secure` value is
 * written. Refused while the configuration is failed closed (`reconfirm` is the recovery, never a
 * reset). Each changed option is audited like a `set` (`security.option-changed`, `via: reset`).
 */
const RESET_TARGETS: readonly string[] = ['default', 'secure'];

export async function resetSecurityOptions(
  ctx: Ctx, target: { id: string } | { all: 'default' | 'secure' }, deps: SecurityOptionsDeps = liveSecurityOptionsDeps(),
): Promise<Response> {
  let ids: string[] | 'all' = 'all';
  let to: 'default' | 'secure' = 'default';
  if ('id' in target) {
    const option = core.securityOption(target.id);
    if (!option) {
      return json({ error: 'unknown-option', category: 'invalid-input', message: `There is no security option ${JSON.stringify(target.id)}.`,
        hint: 'aura admin security lists every option and its id.' }, 404);
    }
    if (option.source !== 'policy') {
      return json({ error: 'not-resettable', category: 'unsupported-operation', policy: option.id,
        message: `${option.title} is not stored in the security configuration (${option.source}): there is nothing to reset here.` }, 409);
    }
    ids = [option.id];
  } else {
    if (!RESET_TARGETS.includes(target.all)) {
      return json({ error: 'invalid-request', category: 'invalid-input', message: 'to must be default or secure.',
        hint: 'aura admin security reset <id> | --all | --secure' }, 400);
    }
    to = target.all;
  }
  const policyIds = ids === 'all' ? core.POLICY_OPTION_IDS : ids;
  const before = core.resolveSecurityOptions(await deps.store.get(), deps.env).filter((o) => policyIds.includes(o.id));
  const title = ids !== 'all' ? `Reset ${before[0]!.title} to its default (${show(before[0]!.default)})`
    : to === 'secure' ? 'Set every security option to its secure baseline' : 'Reset every security option to its default';
  const actor = await deps.ownerAction(ctx, {
    action: 'admin.change', payload: { op: 'security.option-reset', ids, to }, level: 'fresh', title,
    details: before.map((o) => {
      const next = to === 'secure' && (typeof o.secure === 'boolean' || typeof o.secure === 'string') ? o.secure : o.default;
      return `${o.id}: ${show(o.value)} → ${show(next)}`;
    }),
  });
  if (actor instanceof Response) return actor;
  let result: core.SecurityPolicyResetResult;
  try { result = await deps.store.reset(ids, to); }
  catch (err) {
    if (err instanceof core.SecurityOptionError && err.code === 'policy-failed-closed') {
      return json({ error: err.code, category: 'conflict',
        message: 'The security configuration is failed closed (missing, tampered or unreadable): nothing is reset until it is reconfirmed.',
        hint: 'aura admin security reconfirm (your password).' }, 409);
    }
    // The target was checked above; a store refusal names only its code (D105: no raw error text).
    if (err instanceof core.SecurityOptionError) {
      return json({ error: err.code, category: 'invalid-input', message: 'The security configuration refused this reset.', hint: 'aura admin security lists every option and its id.' }, 400);
    }
    throw err;
  }
  if (!result.ok) return json({ error: 'conflict', message: 'The security options changed meanwhile. Try again.' }, 409);
  for (const c of result.changes) {
    await deps.audit(actor, core.SECURITY_AUDIT_ACTIONS.optionChanged, {
      target: `security:${c.id}`, detail: { from: c.previous, to: c.value, via: to === 'secure' ? 'reset-secure' : 'reset' },
    });
  }
  if (result.changes.length) await deps.applied?.().catch(() => undefined);
  const now = core.resolveSecurityOptions(await deps.store.get(), deps.env).filter((o) => policyIds.includes(o.id));
  return json({ ok: true, changed: result.changes.length > 0, changes: result.changes, options: now });
}

export async function putSecurityOption(ctx: Ctx, deps: SecurityOptionsDeps = liveSecurityOptionsDeps()): Promise<Response> {
  let body: unknown;
  try { body = await ctx.request.json(); } catch { return json({ error: 'invalid-request', message: 'body must be JSON: { id, value }' }, 400); }
  const { id, value: raw } = (body && typeof body === 'object' ? body : {}) as { id?: unknown; value?: unknown };
  const option = typeof id === 'string' ? core.securityOption(id) : undefined;
  if (!option) {
    return json({ error: 'unknown-option', category: 'invalid-input', message: `There is no security option ${JSON.stringify(id)}.`,
      hint: 'aura admin security lists every option and its id.' }, 404);
  }
  if (option.source === 'deployment') {
    // D117.9: decided by the host operator at install or deploy time (install.sh, the checkout .env); shown, never set here.
    return json({ error: 'set-on-host', category: 'unsupported-operation', policy: option.id,
      message: `${option.title} is a deployment decision: chosen at install or deploy time on the host, shown here.` }, 409);
  }
  if (option.source === 'env') {
    return json({ error: 'set-on-host', message: `Set on the host: ${option.env} in compose/.env, then restart.` }, 409);
  }
  if (option.source === 'record' || option.source === 'file') {
    // Where it is changed, never the record key or the /data path (review §4.4).
    const where = OWN_SETTING_PLACE[option.id];
    return json({ error: 'own-setting', category: 'unsupported-operation', policy: option.id,
      message: `${option.title} keeps its own setting and is not changed here.`,
      ...(where ? { hint: `Change it with ${where}.` } : {}) }, 409);
  }
  if (option.source === 'reserved') {
    return json({ error: 'not-yet-available', category: 'unsupported-feature', policy: option.id,
      message: `${option.title} is reserved: a later AuraOS release makes it settable.` }, 409);
  }
  if (option.source === 'fixed') return json({ error: 'invariant', category: 'unsupported-feature', policy: option.id, message: `${option.title} is an invariant: documented and tested, never changed.` }, 409);
  // envStricterOnly (access-enforce): the record stays the owner's to set; a host value only ever tightens it.
  if (option.env && !option.envStricterOnly && (deps.env[option.env] ?? '').trim() !== '') {
    return json({ error: 'set-on-host', message: `${option.env} on the host decides it; remove it there first.` }, 409);
  }
  const value = core.parseOptionValue(option, raw);
  if (value === undefined) {
    return json({ error: 'invalid-value', category: 'invalid-input', policy: option.id,
      message: option.values ? `${option.title} takes one of: ${option.values.join(', ')}.` : `${option.title} takes a ${option.type} value.`,
      ...(option.values ? { values: option.values } : {}) }, 400);
  }

  const before = core.resolveSecurityOptions(await deps.store.get(), deps.env).find((o) => o.id === option.id)!;
  const actor = await deps.ownerAction(ctx, {
    action: 'admin.change', payload: { securityOption: option.id, value }, level: option.change,
    title: `${option.title}: ${show(before.value)} → ${show(value)}`,
    details: option.id === core.ACCESS_ENFORCE_OPTION && value !== 'enforce'
      ? [ACCESS_POLICY_OFF_WARNING(String(value)), option.description]
      : [option.description],
  });
  if (actor instanceof Response) return actor;

  let result: core.SecurityOptionChangeResult;
  try { result = await deps.store.set(option.id, value); }
  catch (err) {
    if (err instanceof core.SecurityOptionError && err.code === 'policy-failed-closed') {
      return json({ error: err.code, category: 'conflict', policy: option.id,
        message: 'The security configuration is failed closed (missing, tampered or unreadable): no option is changed until it is reconfirmed.',
        hint: 'aura admin security reconfirm (your password), then set it again.' }, 409);
    }
    if (err instanceof core.SecurityOptionError) return json({ error: err.code, category: 'invalid-input', policy: option.id, message: err.message }, 400);
    throw err;
  }
  if (!result.ok) return json({ error: 'conflict', message: 'The security options changed meanwhile. Try again.' }, 409);
  if (result.changed) {
    await deps.audit(actor, core.SECURITY_AUDIT_ACTIONS.optionChanged, {
      target: `security:${option.id}`, detail: { from: result.previous, to: result.value },
    });
    await deps.applied?.().catch(() => undefined);
  }
  const now = core.resolveSecurityOptions(await deps.store.get(), deps.env).find((o) => o.id === option.id)!;
  return json({ ok: true, changed: result.changed, option: now });
}
