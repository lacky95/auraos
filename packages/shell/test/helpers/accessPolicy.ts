// The owner's access-enforce policy value as tests set it: server/access-mode.mjs reads it from the
// access bridge (`accessPolicyMode`, lib/access/observer.ts), never from the host variable, which may
// only make the mode stricter (access-enforcement incident, 2026-11-30).
const BRIDGE = Symbol.for('aura.access');
const g = globalThis as unknown as Record<symbol, Record<string, unknown> | undefined>;

let current: string | undefined;

/** The value last set (undefined: none, so enforce). */
export const getAccessPolicy = (): string | undefined => current;

/**
 * Set the policy value on the bridge in place now (a test that installs its own bridge
 * afterwards calls it again). Undefined removes it: the default, enforce.
 */
export function setAccessPolicy(mode: string | undefined): void {
  current = mode;
  const bridge = g[BRIDGE];
  if (mode === undefined) {
    if (bridge) delete bridge['accessPolicyMode'];
    return;
  }
  if (bridge) bridge['accessPolicyMode'] = () => current;
  else g[BRIDGE] = { accessPolicyMode: () => current };
}
