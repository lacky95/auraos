/**
 * The access mode: the one place it is decided (D36). Plain `.mjs` with no
 * imports, so the Astro middleware, lib/access and the shell's `.mjs`
 * servers all ask the same function.
 *
 *   enforce   (default) the central middleware (lib/access/enforce.ts) and
 *             the surface gate (access-bridge.mjs `surfaceGate`) refuse what
 *             the manifest denies, and the report keeps counting.
 *   report    every decision is counted in the access report; no AUTHORIZATION
 *             deny is refused because of it. A would-deny row is marked
 *             `wouldEnforce`. Authentication stays (owner Q5): an anonymous
 *             caller is refused outside `public` rules in report and off too
 *             (lib/access/enforce.ts, access-bridge.mjs `surfaceGate`).
 *   off       no access report: the observer, surface events and the
 *             internal service label are all off.
 *
 * Where it comes from (access-enforcement incident, 2026-11-30): the owner's
 * sealed security policy record (`user:policy:security`, option
 * `access-enforce`, D64), changed only with `aura admin security set`
 * at `fresh` (the password), audited. lib/access/policyMode.ts reads
 * the record; the access bridge hands this module its value. The
 * host variable AURA_ACCESS_ENFORCE may only make it STRICTER (off < report <
 * enforce), never weaker: a weaker or unknown value is ignored and logged.
 *
 * Fail-closed: no record, a record that fails its MAC, a record not read yet,
 * an unreadable KV, an unknown value, an unset variable: all `enforce`. Only
 * the owner's deliberate, sealed choice ever yields `report` or `off`, so an
 * update, restart, container recreation or a lost compose override cannot.
 *
 * In every mode the middleware applies a rule's `guard`: the check its route
 * made itself before Phase 3 (D36), so no mode opens what a route refused —
 * the security options, approvals and password routes among them.
 *
 * App Host gateway calls (`/_aura/os/*`) are enforced in every mode: that is
 * the Phase 2 boundary, not this switch. Read on every call.
 */

/** Weakest first: the order "stricter" means. */
export const ACCESS_MODES = Object.freeze(['off', 'report', 'enforce']);
export const DEFAULT_ACCESS_MODE = 'enforce';
export const ACCESS_MODE_ENV = 'AURA_ACCESS_ENFORCE';
/**
 * The access bridge (lib/access/observer.ts, server/access-bridge.mjs): its
 * `accessPolicyMode()` is the policy record's value, read by
 * lib/access/policyMode.ts. Process-wide, so the Vite-loaded and the natively
 * imported copy of this module read the same value. No bridge yet (before
 * the first request) or no value: enforce.
 */
const BRIDGE = Symbol.for('aura.access');

/** The mode a raw value names: unset or empty is the default (enforce), anything else unknown is null. */
export function parseAccessMode(raw) {
  const v = String(raw ?? '').trim().toLowerCase();
  if (v === '') return DEFAULT_ACCESS_MODE;
  return ACCESS_MODES.includes(v) ? v : null;
}

const stricter = (a, b) => (ACCESS_MODES.indexOf(a) >= ACCESS_MODES.indexOf(b) ? a : b);

/**
 * The effective mode of a policy value and a host variable, and why.
 * `policy`: the record's value (undefined: none or not read yet). `ignored`:
 * what was not applied, `invalid-policy`, `invalid-env` or `env-weaker`.
 */
export function resolveAccessMode(policy, envRaw) {
  const ignored = [];
  let mode = DEFAULT_ACCESS_MODE;
  if (policy !== undefined && policy !== null) {
    const p = parseAccessMode(policy);
    if (p && String(policy).trim() !== '') mode = p; else ignored.push('invalid-policy');
  }
  if (String(envRaw ?? '').trim() !== '') {
    const e = parseAccessMode(envRaw);
    if (!e) ignored.push('invalid-env');
    else if (stricter(e, mode) === e) mode = e;
    else ignored.push('env-weaker');
  }
  return { mode, ignored };
}

/** The policy record's value from the access bridge; undefined when there is none yet. */
function policyValue() {
  try { return globalThis[BRIDGE]?.accessPolicyMode?.(); } catch { return 'enforce'; }
}

const warned = new Set();

/** The access mode of this process: fail-closed (see above). */
export function accessMode() {
  const env = process.env[ACCESS_MODE_ENV];
  const { mode, ignored } = resolveAccessMode(policyValue(), env);
  for (const why of ignored) {
    if (warned.has(why)) continue;
    warned.add(why);
    console.warn(why === 'env-weaker'
      ? `[access] ${ACCESS_MODE_ENV}=${String(env).trim()} is ignored: the host variable may only make the access mode stricter (owner: aura admin security set access-enforce)`
      : why === 'invalid-env'
        ? `[access] ${ACCESS_MODE_ENV} is not one of ${ACCESS_MODES.join('|')}; ignored`
        : `[access] the access-enforce policy value is not one of ${ACCESS_MODES.join('|')}; enforcing`);
  }
  return mode;
}

/**
 * I.2 (D82): whether member accounts may sign in and act. Only in `enforce`:
 * in `report` and `off` the manifest refuses nothing, and routes that trust
 * any verified user as the owner's desktop would treat a member as the owner.
 * So a member's login, session and App Host sign-in count only here, and
 * `aura admin user add` refuses elsewhere. The owner is never affected.
 */
export function membersAllowed() {
  return accessMode() === 'enforce';
}

/**
 * Whether a report row marks a decision `enforce` would act on: in `report`,
 * any outcome but `allow`, unless the request was already refused by an
 * enforcement that runs in every mode (an App Host gateway call).
 */
export function wouldEnforce(mode, decision, enforcedAlready = false) {
  return mode === 'report' && decision !== 'allow' && !enforcedAlready;
}
