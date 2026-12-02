/**
 * The stored values of the writable security options (options.ts, D64): one
 * record at `user:policy:security`, in the private `user:` namespace that
 * `/api/kv` cannot reach, sealed like the password policy with a MAC from
 * identity.key (SealedPolicyRecord, shared with the Runtime Settings), so a Valkey writer cannot change it.
 *
 * D117.5 (owner Q3, RQ1 "sealed at setup", RQ2 "strictest value"):
 *   - Before initialization (a fresh install, no owner yet) a missing record
 *     means the registry defaults.
 *   - Owner setup initializes it: the record is written if missing (an
 *     existing valid one is kept as it is) and the initialization marker
 *     `<data>/aura/secrets/security-policy.initialized` is created beside
 *     identity.key. Existing installations get it once from the boot
 *     migration (`initialize('migration')`). The marker lives on the host's
 *     data volume, not in Valkey: deleting the record never makes the system
 *     look fresh.
 *   - After initialization a missing record, and at any time a record that
 *     fails its MAC (tampered) or can't be checked (identity.key unusable),
 *     means every option's fail-closed value (`failClosedPolicy`), a visible
 *     warning (`state()`), and no silent rewrite: `set` is refused until the
 *     owner (fresh) or the host operator runs `reconfirm`, which keeps the bad
 *     bytes for forensics and writes the fail-closed values explicitly; the
 *     owner then sets any permissive value again on purpose.
 * Who may change it, and the audit entry naming them, are the caller's: the
 * shell's `/api/admin/security-options`, at the `fresh` level.
 */
import { dirname, join } from 'node:path';
import type { Redis } from '@aura/kv-store';
import { initMarker, SealedPolicyRecord } from './SealedPolicyRecord.js';
import { OsEventBus } from '../ipc/OsEventBus.js';
import {
  failClosedValue, parseOptionValue, parseSecurityPolicy, SECURITY_OPTIONS, securityOption, type SecurityPolicy,
} from './options.js';

export const SECURITY_POLICY_KEY = 'user:policy:security';
/** The audit actions of a change (written by the route), of a bad record, of the initialization and of a recovery. */
export const SECURITY_AUDIT_ACTIONS = {
  optionChanged: 'security.option-changed',
  policyTampered: 'security.policy-tampered',
  policyInitialized: 'security.policy-initialized',
  policyReconfirmed: 'security.policy-reconfirmed',
  /** D117.11 (RQ8): the one-time lifecycle-strict decision of an installation (new: strict; existing: by readiness). */
  lifecycleStrictDecided: 'security.lifecycle-strict-decided',
} as const;

/** D117.11: the registry id whose value an installation gets recorded once (RQ8). */
export const LIFECYCLE_STRICT_OPTION = 'lifecycle-strict';

/**
 * D117.11 (owner Q14, RQ8): the outcome of the one-time lifecycle-strict decision.
 *   new-install          owner setup: the default (strict) runs, nothing written
 *   kept                 the record already names a value (the owner's choice): kept
 *   host-strict          the host had AURA_LIFECYCLE_STRICT=strict: strict is written (it survives the host env)
 *   readiness-green      every app passed the lifecycle checks: strict is written
 *   readiness-not-green  readiness failed or is unknown: warn is written, recorded and shown as weakened
 */
export type LifecycleStrictDecision =
  | { decided: false; why: 'already-decided' | 'failed-closed' | 'conflict' }
  | { decided: true; value: 'strict' | 'warn'; reason: 'new-install' | 'kept' | 'host-strict' | 'readiness-green' | 'readiness-not-green' };

/**
 * D117.5: where the security policy stands.
 *   uninitialized  a fresh install before owner setup: a missing record is the defaults
 *   ok             initialized (or not yet) with a valid record
 *   missing        initialized, and the record is gone
 *   tampered       a record that fails its MAC or shape
 *   unreadable     a record that can't be checked (identity.key unusable)
 */
export type SecurityPolicyState = 'uninitialized' | 'ok' | 'missing' | 'tampered' | 'unreadable';
/** The states in which every option runs at its fail-closed value. */
export const isPolicyFailedClosed = (s: SecurityPolicyState): s is 'missing' | 'tampered' | 'unreadable' =>
  s === 'missing' || s === 'tampered' || s === 'unreadable';

export class SecurityOptionError extends Error {
  constructor(readonly code: 'unknown-option' | 'not-writable' | 'invalid-value' | 'policy-failed-closed' | 'policy-usable', message: string) {
    super(message);
    this.name = 'SecurityOptionError';
  }
}

export type SecurityOptionChangeResult =
  | { ok: true; changed: boolean; previous: boolean | string; value: boolean | string }
  | { ok: false; reason: 'conflict' };

/** D117.9: one option a reset changed: what ran before and what runs now. */
export interface SecurityPolicyResetChange { id: string; previous: boolean | string; value: boolean | string }
export type SecurityPolicyResetResult =
  | { ok: true; changes: SecurityPolicyResetChange[] }
  | { ok: false; reason: 'conflict' };

export interface SecurityPolicyStoreOptions {
  identityKeyFile: string;
  redis: () => Redis;
  /** The stored record failed its MAC, so the fail-closed values apply. Reported once per record. */
  onTampered?: () => void;
  /** The initialization marker; default `<dir of identity.key>/security-policy.initialized`. */
  initializedFile?: string;
  /** Where `reconfirm` keeps a bad record's bytes; default `<dir of identity.key>/security-policy.quarantine`. */
  quarantineDir?: string;
  /** D117.11: the lifecycle-strict decision marker; default `<dir of identity.key>/lifecycle-strict.decided`. */
  lifecycleDecidedFile?: string;
  now?: () => number;
}

/** Sorted, so the MAC never depends on key order. */
const canonical = (p: SecurityPolicy) => JSON.stringify([SECURITY_POLICY_KEY, 1, Object.entries(p).sort(([a], [b]) => a.localeCompare(b))]);

/**
 * D117.5 (RQ2): the policy a missing-after-setup, tampered or unreadable
 * record means: every `policy` option with a defined fail-closed value
 * (`failClosed`, or `secure`) at it. An option with neither keeps its default.
 */
export function failClosedPolicy(): SecurityPolicy {
  const out: SecurityPolicy = {};
  for (const o of SECURITY_OPTIONS) {
    if (o.source !== 'policy' || (o.failClosed === undefined && o.secure === undefined)) continue;
    const v = failClosedValue(o);
    if (typeof v === 'boolean' || typeof v === 'string') out[o.id] = v;
  }
  return out;
}

/**
 * One value of a quarantined record, shown to the owner as an UNTRUSTED hint (backlog
 * reconfirm-quarantine-hint): the record failed its MAC (or is missing its seal), so nothing in
 * it is applied; the owner re-sets a value on purpose (`aura admin security set`).
 */
export interface UntrustedPolicyHint { id: string; value: boolean | string }

/**
 * The `policy` option values a damaged record names that differ from the fail-closed values,
 * parsed for display only: unknown ids and invalid values are dropped, and the MAC is NOT
 * checked (it failed: that is why the record is quarantined). Never applied (D117 Q3/Q7).
 */
export function untrustedPolicyHints(stored: string | null): UntrustedPolicyHint[] {
  if (!stored) return [];
  let values: unknown;
  try { values = (JSON.parse(stored) as { values?: unknown } | null)?.values; } catch { return []; }
  if (!values || typeof values !== 'object' || Array.isArray(values)) return [];
  const closed = failClosedPolicy();
  const out: UntrustedPolicyHint[] = [];
  for (const [id, raw] of Object.entries(values as Record<string, unknown>)) {
    const o = SECURITY_OPTIONS.find((x) => x.id === id && x.source === 'policy');
    const v = o ? parseOptionValue(o, raw) : undefined;
    if (v !== undefined && v !== closed[id]) out.push({ id, value: v });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * The outcome of `initialize`: `values` says what the sealed record holds:
 * the existing valid record kept, or the defaults written because there was none.
 */
export interface SecurityPolicyInit {
  initialized: boolean;
  state: SecurityPolicyState;
  values?: 'kept' | 'defaults';
}

export interface SecurityPolicyRead {
  state: SecurityPolicyState;
  /** What runs: the stored values, the defaults (`{}`) or the fail-closed values. */
  policy: SecurityPolicy;
  initialized: boolean;
}

export class SecurityPolicyStore {
  private readonly record: SealedPolicyRecord<SecurityPolicy>;
  private readonly initializedFile: string;
  private readonly quarantineDir: string;
  private readonly lifecycleDecidedFile: string;
  private readonly now: () => number;

  constructor(opts: SecurityPolicyStoreOptions) {
    this.record = new SealedPolicyRecord<SecurityPolicy>({
      key: SECURITY_POLICY_KEY, purpose: 'security-policy',
      identityKeyFile: opts.identityKeyFile, redis: opts.redis,
      parse: parseSecurityPolicy, canonical,
      ...(opts.onTampered ? { onTampered: opts.onTampered } : {}),
    });
    this.initializedFile = opts.initializedFile ?? join(dirname(opts.identityKeyFile), 'security-policy.initialized');
    this.quarantineDir = opts.quarantineDir ?? join(dirname(opts.identityKeyFile), 'security-policy.quarantine');
    this.lifecycleDecidedFile = opts.lifecycleDecidedFile ?? join(dirname(opts.identityKeyFile), 'lifecycle-strict.decided');
    this.now = opts.now ?? Date.now;
  }

  /** D47 reidentify: the record re-sealed under the next identity.key (SealedPolicyRecord.rekey). */
  rekey(nextIdentityKeyFile: string): Promise<'rekeyed' | 'unverified' | 'missing'> {
    return this.record.rekey(nextIdentityKeyFile);
  }

  /** Whether owner setup (or the one-time migration) initialized the policy: a file on the data volume. */
  initialized(): boolean {
    return initMarker.exists(this.initializedFile);
  }

  /**
   * The state and the policy that runs (D117.5). A Valkey error throws: the
   * callers fail closed on it themselves (the access mode: enforce).
   */
  // @security-control access-enforce
  // @security-control aura-root
  // @security-control fresh-auth-require-https
  async state(): Promise<SecurityPolicyRead> {
    const initialized = this.initialized();
    const r = await this.record.read();
    if (r.value) return { state: 'ok', policy: r.value, initialized };
    if (r.problem) return { state: r.problem, policy: failClosedPolicy(), initialized };
    return initialized ? { state: 'missing', policy: failClosedPolicy(), initialized } : { state: 'uninitialized', policy: {}, initialized };
  }

  /** The policy that runs: stored values, the defaults before setup, or the fail-closed values. */
  async get(): Promise<SecurityPolicy> {
    return (await this.state()).policy;
  }

  /**
   * Set one `policy` option. The caller has decided who may (the owner at
   * `fresh`, or the host operator). Compare-and-set, so a concurrent change
   * is never overwritten. Refused while the policy is failed closed: a write
   * would silently replace the missing or bad record (`reconfirm` first).
   */
  async set(id: string, raw: unknown): Promise<SecurityOptionChangeResult> {
    const option = securityOption(id);
    if (!option) throw new SecurityOptionError('unknown-option', `unknown security option: ${id}`);
    if (option.source !== 'policy') throw new SecurityOptionError('not-writable', `${id} is not stored by AuraOS`);
    const value = parseOptionValue(option, raw);
    if (value === undefined) throw new SecurityOptionError('invalid-value', `invalid value for ${id}`);
    this.record.assertKey(); // Fail before writing on a bad key.

    const read = await this.record.read();
    if (read.problem || (!read.value && this.initialized())) {
      throw new SecurityOptionError('policy-failed-closed',
        `the security configuration is ${read.problem ?? 'missing'}: reconfirm it first (aura admin security reconfirm)`);
    }
    const current = read.value ?? {};
    const previous = current[id] ?? (option.default as boolean | string);
    if (previous === value) return { ok: true, changed: false, previous, value };
    const next = { ...current, [id]: value };
    if (!(await this.record.compareAndSet(read.stored, next))) return { ok: false, reason: 'conflict' };
    // D112 P5: decisions that depend on an option (open delegated streams) check it again at once.
    try { OsEventBus.emit('security:optionChanged', { id, value }); } catch { /* the bus must never break a change */ }
    return { ok: true, changed: true, previous, value };
  }

  /**
   * D117.9 reset (review F-M6): `default` removes the named `policy` options (or every one,
   * `'all'`) from the sealed record, so their registry default runs again; `secure` writes every
   * `policy` option's Zero Trust baseline (`secure`; one without a baseline is removed: its
   * default). The caller decides who may (the owner at `fresh`, or the host operator) and audits
   * each change. Compare-and-set like `set`, and refused the same way while the policy is failed
   * closed: a reset never replaces a missing or damaged record (`reconfirm` is the recovery).
   */
  async reset(ids: readonly string[] | 'all', to: 'default' | 'secure' = 'default'): Promise<SecurityPolicyResetResult> {
    const targets = ids === 'all' ? SECURITY_OPTIONS.filter((o) => o.source === 'policy') : ids.map((id) => {
      const option = securityOption(id);
      if (!option) throw new SecurityOptionError('unknown-option', `unknown security option: ${id}`);
      if (option.source !== 'policy') throw new SecurityOptionError('not-writable', `${id} is not stored by AuraOS`);
      return option;
    });
    this.record.assertKey();
    const read = await this.record.read();
    if (read.problem || (!read.value && this.initialized())) {
      throw new SecurityOptionError('policy-failed-closed',
        `the security configuration is ${read.problem ?? 'missing'}: reconfirm it first (aura admin security reconfirm)`);
    }
    const current = read.value ?? {};
    const next: SecurityPolicy = { ...current };
    const changes: SecurityPolicyResetChange[] = [];
    for (const o of targets) {
      const previous = current[o.id] ?? (o.default as boolean | string);
      const baseline = to === 'secure' && (typeof o.secure === 'boolean' || typeof o.secure === 'string') ? o.secure : undefined;
      if (baseline === undefined) delete next[o.id]; else next[o.id] = baseline;
      const value = baseline ?? (o.default as boolean | string);
      // A stored value equal to the default is still removed (the record no longer pins it), but it changes nothing that runs.
      if (previous !== value) changes.push({ id: o.id, previous, value });
    }
    const recordChanged = JSON.stringify(Object.entries(next).sort()) !== JSON.stringify(Object.entries(current).sort());
    if (!recordChanged) return { ok: true, changes: [] };
    if (!(await this.record.compareAndSet(read.stored, next))) return { ok: false, reason: 'conflict' };
    for (const c of changes) {
      try { OsEventBus.emit('security:optionChanged', { id: c.id, value: c.value }); } catch { /* the bus must never break a change */ }
    }
    return { ok: true, changes };
  }

  /** D117.11: whether this installation's lifecycle-strict value was decided (a file beside identity.key, never Valkey). */
  lifecycleStrictDecided(): boolean {
    return initMarker.exists(this.lifecycleDecidedFile);
  }

  /**
   * D117.11 (owner Q14, RQ8), once per existing installation (the boot migration; owner setup
   * marks a new one in `initialize('setup')`): a value the record already names is kept; else
   * `strict` is written when the host had chosen it (`hostValue`, AURA_LIFECYCLE_STRICT) or
   * `ready` is true (every app passed the lifecycle checks), and `warn` otherwise, readiness
   * unknown included: strict is never reported as active unless readiness is green, and the
   * recorded `warn` is visible (weakened view) and audited by the caller. Never decided while the
   * policy is failed closed (strict runs then); compare-and-set; the marker last.
   */
  async decideLifecycleStrict(input: { hostValue?: string | undefined; ready: boolean | null }): Promise<LifecycleStrictDecision> {
    if (this.lifecycleStrictDecided()) return { decided: false, why: 'already-decided' };
    this.record.assertKey();
    const read = await this.record.read();
    if (read.problem || (!read.value && this.initialized())) return { decided: false, why: 'failed-closed' };
    const current = read.value ?? {};
    const stored = current[LIFECYCLE_STRICT_OPTION];
    let decision: LifecycleStrictDecision & { decided: true };
    if (stored === 'strict' || stored === 'warn') decision = { decided: true, value: stored, reason: 'kept' };
    else {
      const host = (input.hostValue ?? '').trim().toLowerCase() === 'strict';
      const value = host || input.ready === true ? 'strict' : 'warn';
      decision = { decided: true, value, reason: host ? 'host-strict' : input.ready === true ? 'readiness-green' : 'readiness-not-green' };
      if (!(await this.record.compareAndSet(read.stored, { ...current, [LIFECYCLE_STRICT_OPTION]: value }))) {
        return { decided: false, why: 'conflict' };
      }
      try { OsEventBus.emit('security:optionChanged', { id: LIFECYCLE_STRICT_OPTION, value }); } catch { /* never breaks the decision */ }
    }
    initMarker.write(this.lifecycleDecidedFile, LIFECYCLE_STRICT_OPTION, decision.reason, this.now());
    return decision;
  }

  /**
   * RQ1: owner setup, or the one-time migration of an existing install
   * (owner D117.5 migration decision, 2026-11-30). Validates first: a valid
   * record (the owner's authorized choices) is kept byte for byte; no record
   * gets `{}`, exactly the defaults that ran until now (nothing changed,
   * strengthened, weakened or normalized); then the marker. A record that
   * fails its check is never sealed over: no marker, it stays failed closed
   * and the owner intervenes (`reconfirm`). Idempotent: `initialized` is
   * false when it was already initialized or the record is bad.
   */
  async initialize(source: 'setup' | 'migration'): Promise<SecurityPolicyInit> {
    if (this.initialized()) return { initialized: false, state: (await this.state()).state };
    this.record.assertKey();
    const read = await this.record.read();
    if (read.problem) return { initialized: false, state: read.problem };
    const values = read.stored ? 'kept' : 'defaults';
    if (!read.stored && !(await this.record.compareAndSet(null, {}))) {
      // Written meanwhile (owner setup racing the migration): validated again at the next start.
      return { initialized: false, state: (await this.state()).state };
    }
    if (!initMarker.write(this.initializedFile, SECURITY_POLICY_KEY, source, this.now())) return { initialized: false, state: (await this.state()).state };
    // D117.11: a new installation runs lifecycle-strict at its default (strict); only an existing one is decided by readiness.
    if (source === 'setup') initMarker.write(this.lifecycleDecidedFile, LIFECYCLE_STRICT_OPTION, 'new-install', this.now());
    return { initialized: true, state: (await this.state()).state, values };
  }

  /**
   * RQ2 recovery (the owner at `fresh`, or the host operator): only while
   * the policy is failed closed. The bad record's bytes are kept in the
   * quarantine dir (never deleted), and a valid record with the fail-closed
   * values written explicitly; nothing becomes permissive by itself. The
   * owner sets a permissive value again with `set`, deliberately.
   */
  async reconfirm(): Promise<{ previous: SecurityPolicyState; quarantined: string | null; policy: SecurityPolicy; untrustedHints: UntrustedPolicyHint[] }> {
    const before = await this.state();
    if (!isPolicyFailedClosed(before.state)) {
      throw new SecurityOptionError('policy-usable', 'the security configuration is valid: there is nothing to reconfirm');
    }
    const read = await this.record.read();
    const policy = failClosedPolicy();
    const { written, quarantined } = await this.record.quarantineAndReplace(read.stored, policy, this.quarantineDir, this.now());
    if (!written) throw new SecurityOptionError('policy-failed-closed', 'the security configuration changed meanwhile: try again');
    // Decisions that cache an option (lifecycle-strict, interface grants) read the explicit fail-closed values at once.
    for (const [id, value] of Object.entries(policy)) {
      try { OsEventBus.emit('security:optionChanged', { id, value }); } catch { /* the bus must never break a recovery */ }
    }
    // A bad record found before initialization: the recovery completes it.
    if (!this.initialized()) initMarker.write(this.initializedFile, SECURITY_POLICY_KEY, 'reconfirm', this.now());
    // The damaged record's values, for display only: the owner decides each one again (never restored here).
    return { previous: before.state, quarantined, policy, untrustedHints: untrustedPolicyHints(read.stored) };
  }
}
