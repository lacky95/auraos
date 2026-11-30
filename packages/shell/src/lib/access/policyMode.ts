import * as core from '@aura/core';

/**
 * The access mode's source (access-enforcement incident, 2026-11-30): the
 * owner's sealed security policy record (`user:policy:security`, option
 * `access-enforce`, D64). The access bridge (observer.ts) hands its value to
 * server/access-mode.mjs (`accessPolicyMode`), which decides the mode from it
 * (the host variable may only make it stricter).
 *
 * The middleware calls `refreshAccessPolicy()` before every request; it reads
 * the record at most every `TTL_MS` (one read in flight), and at once after a
 * change (`refreshAccessPolicy({ force: true })`, lib/securityOptions.ts), so
 * a change applies to the next request without a restart.
 *
 * Fail-closed: a missing record or one that fails its MAC is `{}` (the
 * default, enforce: SecurityPolicyStore); auth services not up yet or a read
 * that throws hand over `enforce`, never the last weaker value.
 */

export const ACCESS_POLICY_TTL_MS = 2_000;

type PolicyStore = Pick<core.SecurityPolicyStore, 'get'> & Partial<Pick<core.SecurityPolicyStore, 'state'>>;

let current: string | undefined;
let readAt = 0;

/** The record's value as last read; undefined before the first read (access-mode.mjs: enforce). */
export const currentAccessPolicy = (): string | undefined => current;

/**
 * D117.5: the security policy's state as last read (`unreachable`: the read
 * threw). The desktop warning and `aura status` show anything but `ok` and
 * `uninitialized`: every option then runs at its fail-closed value.
 */
let policyState: core.SecurityPolicyState | 'unreachable' | undefined;
export const currentSecurityPolicyState = (): core.SecurityPolicyState | 'unreachable' | undefined => policyState;
let inFlight: Promise<void> | null = null;

/** The record's `access-enforce` value, or `enforce` when it cannot be read. */
export async function readAccessPolicy(store: () => PolicyStore | null): Promise<string> {
  try {
    const s = store();
    if (!s) return 'enforce';
    // The record only: the host variable is applied by access-mode.mjs, stricter-only.
    // @security-control access-enforce
    if (s.state) {
      const read = await s.state();
      policyState = read.state;
      return String(core.securityPolicyValue(read.policy, core.ACCESS_ENFORCE_OPTION, {}));
    }
    return String(core.securityPolicyValue(await s.get(), core.ACCESS_ENFORCE_OPTION, {}));
  } catch {
    policyState = 'unreachable';
    return 'enforce';
  }
}

const liveStore = (): PolicyStore | null => {
  try { return core.getAuthServices().securityPolicy; } catch { return null; }
};

export function refreshAccessPolicy(
  opts: { force?: boolean; store?: () => PolicyStore | null; now?: () => number } = {},
): Promise<void> {
  const now = (opts.now ?? Date.now)();
  if (!opts.force && now - readAt < ACCESS_POLICY_TTL_MS) return Promise.resolve();
  if (inFlight && !opts.force) return inFlight;
  const run = (async () => {
    current = await readAccessPolicy(opts.store ?? liveStore);
    readAt = (opts.now ?? Date.now)();
  })().finally(() => { if (inFlight === run) inFlight = null; });
  inFlight = run;
  return run;
}
