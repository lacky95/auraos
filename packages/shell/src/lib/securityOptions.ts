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

type Ctx = Parameters<typeof ownerAction>[0];

export interface SecurityOptionsDeps {
  ownerAction(ctx: Ctx, req: Parameters<typeof ownerAction>[1]): Promise<OwnerActor | Response>;
  store: Pick<core.SecurityPolicyStore, 'get' | 'set' | 'state' | 'reconfirm'>;
  audit(actor: OwnerActor, action: string, opts: Parameters<typeof auditOwner>[2]): Promise<void>;
  env: Record<string, string | undefined>;
  /** After a change: apply it to the next request (access-enforce, lib/access/policyMode.ts). */
  applied?(): Promise<void>;
}

export function liveSecurityOptionsDeps(): SecurityOptionsDeps {
  return {
    ownerAction: (ctx, req) => ownerAction(ctx, req),
    store: core.getAuthServices().securityPolicy,
    audit: (actor, action, opts) => auditOwner(actor, action, opts),
    env: process.env,
    applied: () => refreshAccessPolicy({ force: true }),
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
  return json({
    options: resolved(read, deps.env),
    // D117.5: where the policy stands; anything failed closed is shown with its recovery.
    policy: { state: read.state, initialized: read.initialized,
      ...(core.isPolicyFailedClosed(read.state) ? { recovery: POLICY_RECOVERY(read.state) } : {}) },
  });
}

const resolved = (read: core.SecurityPolicyRead, env: Record<string, string | undefined>) =>
  core.resolveSecurityOptions(read.policy, env, undefined,
    core.isPolicyFailedClosed(read.state) ? { failedClosed: read.state } : {});

/** D117.5 (RQ2): what to do while the security configuration is failed closed. */
export const POLICY_RECOVERY = (state: string) =>
  `The security configuration is ${state}: every security option runs at its fail-closed value (the strictest), `
  + (state === 'unreadable'
    ? 'because identity.key is unusable. The host operator restores /data/aura/secrets/identity.key from its backup, then reconfirms.'
    : 'and nothing becomes permissive by itself. Reconfirm it with `aura admin security reconfirm` (your password; on the host the '
      + 'operator acts directly): the damaged record is kept for review and the fail-closed values are written; set any '
      + 'permissive option again on purpose afterwards.');

/**
 * D117.5 recovery: `POST /api/admin/security-options/reconfirm`, the owner at
 * `fresh` or the host operator; only while the policy is failed closed.
 */
export async function reconfirmSecurityPolicy(ctx: Ctx, deps: SecurityOptionsDeps = liveSecurityOptionsDeps()): Promise<Response> {
  const read = await deps.store.state();
  if (!core.isPolicyFailedClosed(read.state)) {
    return json({ error: 'policy-usable', category: 'conflict', message: 'The security configuration is valid: there is nothing to reconfirm.' }, 409);
  }
  if (read.state === 'unreadable') {
    // The record can't be checked or written without identity.key: the host's recovery, not this route.
    return json({ error: 'identity-key-unusable', category: 'unavailable', message: POLICY_RECOVERY(read.state) }, 409);
  }
  const actor = await deps.ownerAction(ctx, {
    action: 'admin.change', payload: { op: 'security.policy-reconfirm', state: read.state }, level: 'fresh',
    title: 'Reconfirm the security configuration',
    details: [POLICY_RECOVERY(read.state), 'Every security option is written at its fail-closed value; permissive ones are set again one by one.'],
  });
  if (actor instanceof Response) return actor;
  let result: Awaited<ReturnType<core.SecurityPolicyStore['reconfirm']>>;
  try { result = await deps.store.reconfirm(); }
  catch (err) {
    if (err instanceof core.SecurityOptionError) {
      return json({ error: err.code, category: 'conflict', message: err.code === 'policy-usable'
        ? 'The security configuration is valid: there is nothing to reconfirm.'
        : 'The security configuration changed meanwhile. Try again.' }, 409);
    }
    throw err;
  }
  await deps.audit(actor, core.SECURITY_AUDIT_ACTIONS.policyReconfirmed, {
    target: 'security:policy', detail: { previous: result.previous, quarantined: result.quarantined !== null },
  });
  await deps.applied?.().catch(() => undefined);
  return json({ ok: true, previous: result.previous, options: resolved(await deps.store.state(), deps.env) });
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
      ? [ACCESS_POLICY_OFF_WARNING(value), option.description]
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
