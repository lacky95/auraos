import { randomBytes } from 'node:crypto';
import { LIFECYCLE_TOKEN_HEADER } from '../types/hostRules.js';
import { securityEnvValue, securityPolicyValue } from '../security/options.js';

/**
 * The kernel side of the lifecycle token and the health identity check,
 * shared by both runners (ContainerRunner, ProotRunner) so the rule is stated
 * once.
 *
 *   • Token: a random `AURA_LIFECYCLE_TOKEN` per start, in the app's env, sent
 *     as `x-aura-lifecycle` on every lifecycle call and the spawn health
 *     probes. The app SDK refuses lifecycle routes without it (401). The runner
 *     sends it only to a destination it has bound to the instance it started
 *     (container id and address; PRoot: the listener's process tree).
 *   • Health identity: the `{ appId, instanceId }` a health answer claims.
 *   • Runtime check: after ready, one health probe with a deliberately wrong
 *     token. Evidence for the health endpoint's guard only.
 *   • Mode: the `lifecycle-strict` security option (D117.11: a policy option,
 *     default `strict`; AURA_LIFECYCLE_STRICT on the host may only tighten it).
 */

export type LifecycleStrictMode = 'warn' | 'strict';

/** The value the composition root resolved from the sealed policy (system/compose.ts), or null before it did. */
let policyMode: LifecycleStrictMode | null = null;

/**
 * D117.11: the composition root hands in the resolved `lifecycle-strict` (the sealed policy
 * record, the host value only stricter, failed closed = strict) at boot and after every change.
 */
export function setLifecycleStrictMode(mode: LifecycleStrictMode | null): void { policyMode = mode; }

/**
 * The mode a start applies. Before the composition root read the policy: the registry default
 * with the host value (only stricter), which is `strict`: never weaker than what will run.
 */
export function lifecycleStrictMode(): LifecycleStrictMode {
  // @security-control lifecycle-strict
  if (policyMode) return policyMode;
  return securityPolicyValue({}, 'lifecycle-strict') === 'warn' ? 'warn' : 'strict';
}

/**
 * D89 B4: whether the Terminal and aurashelld refuse a call from the shell's
 * address without a valid relay claim (`relay-strict`, AURA_RELAY_STRICT,
 * default `strict` since 5-main). Read by the shell at each start and always
 * handed to the app (`relayStrictEnv`): the app's own default is strict too,
 * so only an explicit `warn` relaxes it.
 */
export function relayStrictMode(env: Record<string, string | undefined> = process.env): LifecycleStrictMode {
  // @security-control relay-strict
  return securityEnvValue('relay-strict', env) === 'warn' ? 'warn' : 'strict';
}

/** The app env that carries the relay mode (app-sdk shell-peer reads it). */
export function relayStrictEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  return { AURA_RELAY_STRICT: relayStrictMode(env) };
}

/** Tests only: forget the policy's mode (the default applies again). */
export function resetLifecycleStrictModeForTests(): void { policyMode = null; }

/**
 * Apps whose health answer carries no identity and that `warn` still admits.
 * Verified 2026-11-25 against every installed app (system, global and user
 * scope): each one answers with `{ appId, instanceId }` — the SDK health
 * route (0.0.1 included), `runtime/next`, `sidecars.createServer`, and the
 * raw registry and improvement-board servers. So the list is empty; an app
 * goes on it only by name, after the same check.
 */
export const KNOWN_LEGACY_HEALTH_APPS: ReadonlySet<string> = new Set<string>([]);

/**
 * What a health answer says about who answered:
 *   • match    — both `appId` and `instanceId`, both as expected;
 *   • legacy   — neither field (or a body that is not JSON);
 *   • partial  — only one of them;
 *   • mismatch — a different app or instance.
 */
export type HealthIdentityClass = 'match' | 'legacy' | 'partial' | 'mismatch';

export interface HealthIdentity {
  kind: HealthIdentityClass;
  claimedApp: string | null;
  claimedInstance: string | null;
}

export function classifyHealthIdentity(rawBody: string, expectedAppId: string, expectedInstanceId: string): HealthIdentity {
  let body: { appId?: unknown; instanceId?: unknown } = {};
  try {
    const parsed = JSON.parse(rawBody) as unknown;
    if (parsed && typeof parsed === 'object') body = parsed as typeof body;
  } catch { /* not JSON: no identity */ }
  const claimedApp      = typeof body.appId      === 'string' ? body.appId      : null;
  const claimedInstance = typeof body.instanceId === 'string' ? body.instanceId : null;
  const kind: HealthIdentityClass =
    claimedApp === null && claimedInstance === null ? 'legacy'
    : claimedApp === null || claimedInstance === null ? 'partial'
    : claimedApp === expectedAppId && claimedInstance === expectedInstanceId ? 'match'
    : 'mismatch';
  return { kind, claimedApp, claimedInstance };
}

/**
 * The fix the start refusals name (D105 Pass B, review row 31): what the app
 * returns, from the SDK it already uses.
 */
export const HEALTH_IDENTITY_HINT = 'return healthResponse() from @aura/app-sdk on the health route (it answers {ok, appId, instanceId}; docs: The Aura app contract)';
export const LIFECYCLE_GUARD_HINT = 'serve /api/lifecycle/* through the @aura/app-sdk integration (or its runtime/lifecycle-guard for a raw server), which checks the lifecycle token (docs: The Aura app contract)';

/**
 * Whether the start may go on with this health identity. Partial or
 * mismatched fails in every mode; legacy passes only in `warn` and only for a
 * known legacy app. Returns the refusal reason, or null to admit.
 */
export function healthIdentityRefusal(id: HealthIdentity, appId: string, instanceId: string, mode = lifecycleStrictMode()): string | null {
  switch (id.kind) {
    case 'match':
      return null;
    case 'legacy':
      if (mode === 'warn' && KNOWN_LEGACY_HEALTH_APPS.has(appId)) return null;
      return `health identity missing for ${instanceId} (${mode} mode${mode === 'warn' ? `, ${appId} is not a known legacy app` : ''}) — ${HEALTH_IDENTITY_HINT}`;
    case 'partial':
    case 'mismatch':
      return `health identity mismatch for ${instanceId}: expected appId=${appId} instanceId=${instanceId}, ` +
        `got appId=${id.claimedApp} instanceId=${id.claimedInstance} — ${HEALTH_IDENTITY_HINT}`;
  }
}

/** Outcome of the runtime check (health with a deliberately wrong token). */
export type HealthGuardCheck = '401' | 'accepted-wrong-token' | 'inconclusive';

/** Per-instance result the owner reads in `aura get inst -o wide`. */
export interface LifecycleStatus {
  identity: HealthIdentityClass;
  guard: HealthGuardCheck;
}

/** A fresh per-start lifecycle secret. */
export function newLifecycleToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Headers for one lifecycle call (the token, plus the stop reason on stop hooks). */
export function lifecycleHeaders(token: string | undefined, extra: Record<string, string> = {}): Record<string, string> {
  return { ...(token ? { [LIFECYCLE_TOKEN_HEADER]: token } : {}), ...extra };
}

const GUARD_CHECK_TIMEOUT_MS = 2_000;

/**
 * The runtime check: GET health with a token that can't be right. 401 means
 * the health guard is active; a 2xx means it accepted a wrong token (no
 * guard); anything else (timeout, 5xx, network, other status) is
 * inconclusive. A successful call with the right token is never evidence.
 */
export async function checkHealthGuard(healthUrl: string, timeoutMs = GUARD_CHECK_TIMEOUT_MS): Promise<HealthGuardCheck> {
  try {
    const res = await fetch(healthUrl, {
      headers: { [LIFECYCLE_TOKEN_HEADER]: `wrong-${randomBytes(16).toString('base64url')}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    await res.body?.cancel().catch(() => undefined);
    if (res.status === 401) return '401';
    if (res.ok) return 'accepted-wrong-token';
    return 'inconclusive';
  } catch {
    return 'inconclusive';
  }
}

/**
 * Apply the mode to a finished start: `strict` needs a matching identity and a
 * 401 from the runtime check; `warn` admits and reports. Returns the refusal
 * reason, or null to admit. Logs one line per instance either way.
 */
export function lifecycleStatusRefusal(instanceId: string, status: LifecycleStatus, mode = lifecycleStrictMode()): string | null {
  const ok = status.identity === 'match' && status.guard === '401';
  if (ok) return null;
  const what = [
    status.identity !== 'match' ? `health answer has no identity (${status.identity})` : null,
    status.guard === 'accepted-wrong-token' ? 'app does not check the lifecycle token (health accepted a wrong token)'
      : status.guard === 'inconclusive' ? 'lifecycle token check inconclusive (health with a wrong token gave no 401)' : null,
  ].filter(Boolean).join('; ');
  if (mode === 'strict') return `${instanceId}: ${what} (lifecycle-strict: strict) — ${status.identity !== 'match' ? HEALTH_IDENTITY_HINT : LIFECYCLE_GUARD_HINT}`;
  console.warn(`[lifecycle] ${instanceId}: ${what} — admitted in warn mode`);
  return null;
}
