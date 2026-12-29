/**
 * The setup engine (D108 P3, review §3–§5): `SetupService` implements the
 * `SetupServiceContract` the API, the CLI, the wizard and `/api/setup/self`
 * call, and the `SetupGate` AppManager asks at its start choke point.
 *
 *   plan / profiles / values / state   read-only: the resolution of the
 *                    stored (or a proposed) desired configuration, steps that
 *                    are not needed skipped, the approval it would ask for
 *   apply / setValues / reconfigure / repair
 *                    1. the proposal is resolved without writing anything;
 *                       a refusal (invalid values, unsupported, policy) leaves
 *                       every record as it was
 *                    2. `configuring`: step + the desired record written
 *                       BEFORE acting (§3.3), generated secrets added
 *                       (`updatedBy: kernel`)
 *                    3. privileges added → one `app.setup.apply` (D102) bound
 *                       to both digests, requested by the calling actor →
 *                       `awaiting-approval` (on hold)
 *                    4. `initializing`: the app's hooks in a maintenance start
 *                       (hooks.ts) → `ready` only through `markReady`, CAS
 *                       with the digests just validated
 *   resume           continues at the recorded step: a pending approval is
 *                    never asked twice; an approved one is revalidated
 *                    against the current digests (a changed configuration
 *                    needs a new one) and consumed once; `initializing` is
 *                    retried (idempotent) up to MAX_INIT_ATTEMPTS
 *   check (gate)     declaring app: `ready` and the stored `configDigest`
 *                    equal to the freshly resolved one, else a 409 D105
 *                    `needs-setup` body. The engine's own maintenance start
 *                    (reason `setup` while `initializing`) is the exception
 *
 *   P8 (change.ts) changePlan (the grantDigest diff, §5.5 compatibility,
 *                    data that stays behind), the last applied configuration
 *                    and its explicit restore (decision 13), the user's own
 *                    Private Home revocation, and the update re-resolution
 *                    `onManifestChanged` (renames, `onMigrateConfig` fail
 *                    closed, `repair-required` on invalid values, a new
 *                    required field or a dropped profile)
 *
 * Decision 3 / D16 (owner, 2026-12-06): a change never picks a profile for
 * the caller. Without a proposed or recorded profile it is refused
 * `profile-required` (category `missing-input`) before anything is written,
 * naming the available profiles and how to pass one. Only the plan (a read)
 * names decision 3's "exactly one feasible input-free profile"
 * (`autoSelectableProfile`) as `defaultProfile`, which an interactive client
 * pre-selects and then sends explicitly. Requests never grant before the approval; on its
 * consumption the existing grant paths record what it covers (GrantStore
 * app grants, the Private Home through P9). Secrets only as vault handles:
 * nothing here logs, audits or returns a value.
 */
import type { ConfigField, ConfigValue } from '../config/schema.js';
import type { MaintenanceReason } from '../app-manager/maintenance.js';
import type { SidecarSetupValues } from '../app-manager/sidecar-spec.js';
import type { ApprovalRecord, ApprovalRequester } from '../approvals/types.js';
import { approvalRef } from '../approvals/keys.js';
import type { ChangeAttribution } from '../auth/types.js';
import { setupGateBlock, type OperationalBlock } from '../contract/types.js';
import type { ScopeId } from '../scopes/types.js';
import { SETUP_SECRET_PREFIX } from '../context/index.js';
import {
  declaresSetup, setupApplyClass, setupApplyNeedsFresh, setupError, SETUP_APPLY_ACTION, SETUP_AUDIT_ACTIONS,
  type DesiredConfig, type EffectiveConfig, type FieldView, type InstallationSetupSummary, type OperationalState,
  type ProfileOption, type Resolution, type SecretHandleOption, type SetupActor, type SetupApplyPayload, type SetupConfigView,
  type SetupErrorBody, type SetupErrorCode, type SetupOutcome, type SetupPlan, type SetupPlanStep, type SetupProposal,
  type SetupReason, type SetupStateView, type SetupValuesView, type SetupStep,
} from './contracts.js';
import { approvable, askSecretDisplay, askSecretName, missingAuthorizations, setupApplyDisplay, setupApplyPayload, setupRequesterLabel, sharedAskSecretName } from './approval.js';
import { needsHooks, runSetupHooks, SetupHookError } from './hooks.js';
import type { ApprovedRequests, SetupAppManifest, SetupEngine, SetupEngineDeps, SetupGateDecision } from './ports.js';
import { effectiveManifestView } from './merge.js';
import { autoSelectableProfile, profileOptions, resolveEffective } from './resolve.js';
import type { DesiredRead } from './store.js';
import { generateSetupSecrets, setupConfigView, sidecarSetupValues, vaultSecretReader } from './values.js';
import { blockingDecision, BlockingWatcher } from './blocking.js';
import {
  compatibilityIssues, dataStaysBehind, DATA_STAYS_NOTE, fieldScopesOf, grantDiff, migrateDesired, RESTORE_NOTICE,
  type FieldScopes, type HomePrivateGrantView, type LastAppliedView, type ManifestChangeOutcome, type SetupChangePlan,
} from './change.js';
import { grantBearingOf } from './digest.js';
import { HOME_PRIVATE_AUDIT } from './homeEnvironment.js';
import { HOME_PRIVATE_PERMISSION, homePrivateSidecarPermission } from './contracts.js';
import { NO_MAINTENANCE_HINT } from './hooks.js';

/** Init attempts of one run (a kernel restart during `initializing` retries, then `setup-failed`). */
export const MAX_INIT_ATTEMPTS = 3;
const NONE: ApprovedRequests = Object.freeze({ permissions: [], tools: [] });

/** An engine refusal thrown to the routes: carries the D105 body (`code`, `body`). */
export class SetupEngineError extends Error {
  readonly code: SetupErrorCode;
  constructor(readonly body: SetupErrorBody) { super(body.message); this.name = 'SetupEngineError'; this.code = body.error; }
}
const fail = (code: SetupErrorCode, message: string, extra: Omit<SetupErrorBody, 'error' | 'category' | 'message'> = {}) =>
  new SetupEngineError(setupError(code, message, extra));

/** Everything one operation reads about an app. */
/**
 * Where this engine keeps what it validated for an app: per scope and app id, never the id alone (a copy in
 * another scope is another installation), and only while `epoch` is the current one (`forgetApp` ends it).
 */
interface Slot { key: string; epoch: number }

interface Ctx {
  appId: string;
  /** Taken before the installation was read: a write for an installation that ended meanwhile is dropped. */
  slot: Slot;
  m: SetupAppManifest;
  declares: boolean;
  installationId: string;
  userId: string;
  summary: InstallationSetupSummary | null;
  state: OperationalState;
  desired: DesiredRead;
  userDesired: DesiredRead;
}

interface FieldDecl { scope: 'installation' | 'user'; secret: boolean; source?: string; title: string }

/** Every field a manifest declares (base and profiles), by name: its scope and whether it is a secret. */
function fieldDecls(m: SetupAppManifest): Record<string, FieldDecl> {
  const out: Record<string, FieldDecl> = {};
  const take = (name: string, f: Partial<ConfigField> & { type?: string }) => {
    const prev = out[name];
    out[name] = {
      scope: f.scope === 'user' || prev?.scope === 'user' ? 'user' : 'installation',
      secret: f.type === 'secret' || prev?.secret === true,
      ...((f as { secret?: { source?: string } }).secret?.source ?? prev?.source ? { source: (f as { secret?: { source?: string } }).secret?.source ?? prev?.source } : {}),
      title: (f as { title?: string }).title ?? prev?.title ?? name,
    };
  };
  for (const [k, f] of Object.entries(m.setup?.fields ?? {})) take(k, f);
  for (const p of m.profiles ?? []) for (const [k, f] of Object.entries(p.setup?.fields ?? {})) take(k, f as Partial<ConfigField>);
  return out;
}

const emptyDesired = (setupVersion: number): DesiredConfig => ({
  v: 1, setupVersion, profile: null, values: {}, secrets: {}, overrides: {}, updatedAt: new Date(0).toISOString(), updatedBy: 'kernel',
});

const SIDECAR_RE = /^[a-z][a-z0-9-]{0,47}$/;
const actorUser = (actor: SetupActor, ownerId: string): string => (actor.kind === 'operator' ? ownerId : actor.userId);
/** The blocking codes a lost authorization, policy or feature gives (blocked, never a repair). */
const AUTHZ_CODES: ReadonlySet<string> = new Set(['requirement-unauthorized', 'policy-refused', 'requirement-unsupported']);

const updatedByOf = (actor: SetupActor): string => (actor.kind === 'operator' ? 'operator' : `user:${actor.userId}`);
const attributionOf = (actor: SetupActor): ChangeAttribution => (actor.kind === 'operator' ? { kind: 'operator' } : { kind: 'user', userId: actor.userId });
const isEmptyProposal = (p: SetupProposal): boolean =>
  p.profile === undefined && !Object.keys(p.values ?? {}).length && !Object.keys(p.secrets ?? {}).length && !Object.keys(p.overrides ?? {}).length;

/** Which state answers which gate code (§3.1). */
/**
 * The start refusal of a blocked app from its persisted reason: a revocation (D15/D15b amendment)
 * names what was revoked and how to recover, also in `details.revoked`; anything else as before.
 */
function blockedGate(appId: string, error: SetupErrorBody | undefined, name: string = appId): OperationalBlock {
  const message = `${name} is blocked${error ? `: ${error.message}` : ''}`;
  if (!error?.revoked) return setupGateBlock(appId, 'setup-blocked', 'blocked', message, `re-authorize it (aura app setup ${appId} --resume) or change its setup`);
  const b = setupGateBlock(appId, 'setup-blocked', 'blocked', message, error.hint ?? `re-authorize it, or change its setup (${error.revoked.changeSetup})`);
  return { ...b, details: { ...b.details, revoked: error.revoked } };
}

function gateCodeOf(state: OperationalState): 'setup-required' | 'setup-blocked' | 'repair-required' {
  if (state === 'blocked') return 'setup-blocked';
  if (state === 'repair-required') return 'repair-required';
  return 'setup-required';
}

/** The bodies that block a proposal, with the configuration-invalid ones merged into one (field → why, never a value). */
function refusalOf(bodies: SetupErrorBody[]): SetupErrorBody {
  const invalid = bodies.filter((b) => b.error === 'config-invalid');
  const other = bodies.filter((b) => b.error !== 'config-invalid');
  if (other.length) return other[0]!;
  if (invalid.length === 1) return invalid[0]!;
  const fieldErrors = Object.assign({}, ...invalid.map((b) => b.fieldErrors ?? {})) as Record<string, string>;
  return setupError('config-invalid', `${Object.keys(fieldErrors).length} setup fields are invalid or missing: ${Object.keys(fieldErrors).sort().join(', ')}`, { fieldErrors });
}

/** The non-grantable requests of a set of missing-authorization keys (or a payload's adds). */
function nonGrantable(keys: { permissions: readonly string[]; tools: readonly string[] }, grantable: (p: string) => boolean): ApprovedRequests {
  return { permissions: keys.permissions.filter((p) => !grantable(p)).sort(), tools: [...keys.tools].sort() };
}
function keysOf(missing: string[]): { permissions: string[]; tools: string[] } {
  const permissions: string[] = [];
  const tools: string[] = [];
  for (const m of missing) {
    if (m.startsWith('permission:')) permissions.push(m.slice('permission:'.length));
    else if (m.startsWith('tool:')) tools.push(m.slice('tool:'.length));
    else if (m.startsWith('capability:')) tools.push(m.slice('capability:'.length));
  }
  return { permissions, tools };
}

/** Does the change bind another vault handle than the stored records? `configDigest` covers the secret fields' names only. */
function otherSecrets(ctx: Ctx, desired: DesiredConfig, userDesired: DesiredConfig | null): boolean {
  const differ = (a: Record<string, string> = {}, b: Record<string, string> = {}): boolean =>
    [...new Set([...Object.keys(a), ...Object.keys(b)])].some((k) => a[k] !== b[k]);
  return differ(desired.secrets, ctx.desired.value?.secrets) || (userDesired !== null && differ(userDesired.secrets, ctx.userDesired.value?.secrets));
}

// @security-control inv.setup-requests-never-grant
export class SetupService implements SetupEngine {
  private readonly now: () => Date;
  /** One operation at a time per installation (CAS protects the records; this keeps a run's steps in order). */
  private readonly locks = new Map<string, Promise<unknown>>();
  /** Init runs in flight (installationId). */
  private readonly running = new Map<string, Promise<void>>();
  /** The non-grantable requests the approval of the current run covers (installationId). */
  private readonly consumed = new Map<string, ApprovedRequests>();
  // The five below are keyed by `Slot.key` and written only through a `Slot` that is still live.
  private readonly epochs = new Map<string, number>();
  /** The last gate refusal per app (the supervisor skip). */
  private readonly blocks = new Map<string, OperationalBlock>();
  /** The gate-validated effective configuration of a ready app (sidecar values). */
  private readonly effective = new Map<string, EffectiveConfig>();
  /**
   * D18 (owner, 2026-12-06): a direct manifest edit never makes a request effective, also not by getting the app
   * refused. `lastValidated`: the last configuration the gate validated (kept when a refusal, a block, a repair or a
   * new run drops `effective`); while none is in force the view is the live base capped by it (fail closed).
   * `unvalidated`: a ready or blocked app the recovery (kernel restart) can't tie to its recorded configuration
   * (the digest differs: a direct edit): no request counts until one is validated again.
   */
  private readonly lastValidated = new Map<string, Pick<EffectiveConfig, 'permissions' | 'tools' | 'context'>>();
  private readonly unvalidated = new Set<string>();
  /**
   * Decision 13: the desired records a working (`ready`) app ran with when a
   * reconfiguration of it began (installationId). Until the run executes
   * (init), a refusal or a denial puts them back and the app stays `ready`
   * with its old digests, untouched. In memory only: after a kernel restart a
   * pending reconfiguration that fails ends in `setup-failed`.
   */
  private readonly previous = new Map<string, { desired: DesiredConfig | null; userDesired: DesiredConfig | null }>();
  /** The maintenance instance whose setup hooks run now (installationId → instanceId): only it reads the pending configuration. */
  private readonly hookInstances = new Map<string, string>();
  /**
   * The configuration a `setup` maintenance start initializes (appId → effective), validated by its gate.
   * Read only for the hook instance itself (`hookInstances`), e.g. by the sidecars its onSetup starts:
   * the profile's overlay and setup values, before the run is `ready` (P10: the admin bootstrap).
   */
  private readonly initializing = new Map<string, EffectiveConfig>();
  private watcher: BlockingWatcher | null = null;

  constructor(private readonly deps: SetupEngineDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  // ── plumbing ──────────────────────────────────────────────────────────────

  private serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.locks.set(key, tail);
    void tail.then(() => { if (this.locks.get(key) === tail) this.locks.delete(key); });
    return next;
  }

  private async audit(entry: Parameters<SetupEngineDeps['audit']>[0]): Promise<void> {
    try { await this.deps.audit(entry); } catch { /* the audit trail never fails a setup step */ }
  }

  private emit(ctx: Pick<Ctx, 'appId' | 'installationId'>, previous: OperationalState | null, next: InstallationSetupSummary): void {
    try {
      this.deps.emit({ appId: ctx.appId, installationId: ctx.installationId, state: next.state, previous, step: next.step });
    } catch { /* an event listener never fails a step */ }
    if (previous !== next.state) {
      void this.audit({
        by: { kind: 'system' }, action: SETUP_AUDIT_ACTIONS.stateChanged, target: `app:${ctx.appId}`, outcome: 'ok',
        detail: { installation: ctx.installationId, from: previous, to: next.state, step: next.step, ...(next.error ? { code: next.error.error } : {}) },
      });
    }
  }

  /** The key of the copy the registry serves (or of `m`, when the caller holds its manifest). */
  private keyOf(appId: string, m: object | null = this.deps.manifest(appId)): string {
    return `${(m as { scopeId?: string } | null)?.scopeId ?? ''}/${appId}`;
  }

  private slotOf(appId: string): Slot {
    const key = this.keyOf(appId);
    return { key, epoch: this.epochs.get(key) ?? 0 };
  }

  private live(slot: Slot): boolean {
    return (this.epochs.get(slot.key) ?? 0) === slot.epoch;
  }

  private async ctx(appId: string, attempt = 0): Promise<Ctx> {
    const slot = this.slotOf(appId);
    const m = this.deps.manifest(appId);
    if (!m) throw fail('setup-blocked', `${appId} is not installed`, { target: appId });
    const inst = await this.deps.installation(appId);
    if (!inst) throw fail('setup-blocked', `${appId} has no installation record yet; try again in a moment`, { target: appId });
    // Read across a change of it, or this read recorded the installation of an app discovered moments ago: read again.
    if (!this.live(slot)) {
      if (attempt >= 3) throw fail('setup-blocked', `the installation of ${appId} keeps changing; try again in a moment`, { target: appId });
      return this.ctx(appId, attempt + 1);
    }
    const userId = this.deps.ownerId;
    const declares = declaresSetup(m);
    if (!declares) {
      const none: DesiredRead = { value: null, stored: null, tampered: false };
      return { appId, slot, m, declares, installationId: inst.installationId, userId, summary: null, state: 'ready', desired: none, userDesired: none };
    }
    const desired = await this.deps.states.desired({ installationId: inst.installationId });
    const userDesired = await this.deps.states.desired({ installationId: inst.installationId, userId });
    const s = await this.deps.states.state(inst.installationId, m);
    return { appId, slot, m, declares, installationId: inst.installationId, userId, summary: s.summary, state: s.state, desired, userDesired };
  }

  private viewOf(ctx: Ctx, r?: Resolution | null): SetupStateView {
    const s = ctx.summary;
    return {
      appId: ctx.appId, installationId: ctx.installationId, declares: ctx.declares, state: ctx.state,
      profile: s?.profile ?? ctx.desired.value?.profile ?? null,
      step: s?.step ?? null,
      configDigest: s?.configDigest ?? null,
      ...(s?.state === 'awaiting-approval' && s.approvalId ? { approvalId: s.approvalId } : {}),
      ...(s?.error ? { error: s.error } : {}),
      degraded: r?.degraded ?? this.effective.get(ctx.slot.key)?.degraded ?? [],
    };
  }

  private withSummary(ctx: Ctx, summary: InstallationSetupSummary): Ctx {
    return { ...ctx, summary, state: summary.state };
  }

  /** The stored desired records with a proposal applied (nothing written). */
  private proposed(ctx: Ctx, proposal: SetupProposal, by: string, repair = false): { desired: DesiredConfig; userDesired: DesiredConfig | null } {
    const version = ctx.m.setup?.version ?? 0;
    const desired = structuredClone(ctx.desired.value ?? emptyDesired(version));
    const user = ctx.userDesired.value ? structuredClone(ctx.userDesired.value) : null;
    const userDesired: DesiredConfig = user ?? emptyDesired(desired.setupVersion);
    if (repair && ctx.m.setup && desired.setupVersion !== version) {
      // P8: a repair after a `setup.version` change keeps the stored values under their new names.
      const at = this.now().toISOString();
      Object.assign(desired, migrateDesired(desired, ctx.m.setup, at).desired);
      Object.assign(userDesired, migrateDesired(userDesired, ctx.m.setup, at).desired);
    }
    if (repair) { desired.setupVersion = version; userDesired.setupVersion = version; }
    const decls = fieldDecls(ctx.m);
    if (proposal.profile !== undefined) desired.profile = proposal.profile;
    for (const [k, v] of Object.entries(proposal.values ?? {})) {
      const target = decls[k]?.scope === 'user' ? userDesired : desired;
      if (v === null) delete target.values[k];
      else target.values[k] = v as ConfigValue;
    }
    for (const [k, h] of Object.entries(proposal.secrets ?? {})) {
      const target = decls[k]?.scope === 'user' ? userDesired : desired;
      target.secrets[k] = h;
    }
    if (proposal.overrides) desired.overrides = { ...desired.overrides, ...proposal.overrides };
    const changed = !isEmptyProposal(proposal) || repair;
    if (changed) {
      const at = this.now().toISOString();
      desired.updatedAt = at; desired.updatedBy = by;
      userDesired.updatedAt = at; userDesired.updatedBy = by;
    }
    const keepUser = user !== null || Object.keys(userDesired.values).length > 0 || Object.keys(userDesired.secrets).length > 0;
    return { desired, userDesired: keepUser ? userDesired : null };
  }

  /**
   * A `source: ask` secret the owner stored through the shell's dialog: bound by its vault name (D56). A field keeps
   * the handle it has, with one exception: a handle to the old name apps could share gives way once the owner has
   * entered the secret again (kept under the field's own name), unless this change itself names the handle (`named`).
   */
  private async bindAsked(ctx: Ctx, desired: DesiredConfig, userDesired: DesiredConfig | null, named: Readonly<Record<string, string>> = {}): Promise<void> {
    for (const [name, d] of Object.entries(fieldDecls(ctx.m))) {
      if (!d.secret || d.source !== 'ask') continue;
      const target = d.scope === 'user' ? userDesired : desired;
      const held = target?.secrets[name];
      if (!target || (held && Object.prototype.hasOwnProperty.call(named, name))) continue;
      try {
        const handle = await this.deps.vault.handleOf(ctx.userId, askSecretName(ctx.appId, name), ctx.appId);
        if (!handle || handle === held) continue;
        if (held && (await this.deps.vault.resolve(ctx.userId, held))?.name !== sharedAskSecretName(ctx.appId, name)) continue;
        target.secrets[name] = handle;
      } catch { /* the vault cannot be read: the field stays as it is */ }
    }
  }

  private async resolveWith(ctx: Ctx, desired: DesiredConfig | null, userDesired: DesiredConfig | null, approved: ApprovedRequests): Promise<Resolution> {
    const q = { appId: ctx.appId, installationId: ctx.installationId, userId: ctx.userId, manifest: ctx.m, approved };
    const input = { appId: ctx.appId, installationId: ctx.installationId, userId: ctx.userId, manifest: ctx.m, desired, userDesired };
    const first = resolveEffective(input, await this.deps.resolverPorts(q));
    if (first.requested.homeEnvironment !== 'private') return first;
    // D107-a: the Private Home is authorized against the requested configuration (the profile's
    // sidecar networks and homes), not the base manifest; the second pass is the answer.
    const homeView = effectiveManifestView(ctx.m, first.requested);
    const r = resolveEffective(input, await this.deps.resolverPorts({ ...q, homeView }));
    // A Private Home no approval can authorize (a shared listener, the runtime, a root installation) is
    // refused as such, never asked for (P9's reason; the resolver's port only says "not authorized").
    const decide = this.deps.home?.homePrivateDecision;
    if (!decide) return r;
    const hq = { appId: ctx.appId, installationId: ctx.installationId, userId: ctx.userId, manifest: homeView };
    const unsupported: SetupErrorBody[] = [];
    for (const sidecar of [undefined, ...r.requested.ownerEnvironmentSidecars]) {
      const d = await decide(sidecar ? { ...hq, sidecar } : hq).catch(() => null);
      if (d && !d.ok && d.error.error === 'requirement-unsupported' && !unsupported.some((u) => u.message === d.error.message)) unsupported.push(d.error);
    }
    return unsupported.length ? { ...r, effective: null, blocking: [...r.blocking, ...unsupported] } : r;
  }

  /** The approval record of the run in `initializing` (kept on the summary), when still readable. */
  private async runApproval(ctx: Ctx): Promise<ApprovedRequests | null> {
    const inRun = this.consumed.get(ctx.installationId);
    if (inRun) return inRun;
    const id = ctx.summary?.state === 'initializing' ? ctx.summary.approvalId : undefined;
    if (!id) return null;
    const rec = await this.deps.approvals.get(id).catch(() => null);
    const adds = (rec?.state === 'consumed' ? (rec.payload as SetupApplyPayload | undefined)?.adds : undefined);
    return adds ? nonGrantable(adds, (p) => this.deps.grants.grantable(p)) : null;
  }

  /**
   * The resolution of a desired state as authorized now: grantable requests
   * count only through their grants; the non-grantable ones a profile adds
   * count when the approval of this run covers them, or when the
   * privilege-bearing part is exactly the one `ready` was approved with.
   */
  private async resolveCurrent(ctx: Ctx, desired: DesiredConfig | null, userDesired: DesiredConfig | null): Promise<Resolution> {
    const run = await this.runApproval(ctx);
    let r = await this.resolveWith(ctx, desired, userDesired, run ?? NONE);
    if (!run && ctx.summary?.grantDigest && r.grantDigest === ctx.summary.grantDigest && !r.authorized.ok) {
      const extra = nonGrantable(keysOf(missingAuthorizations(r)), (p) => this.deps.grants.grantable(p));
      if (extra.permissions.length || extra.tools.length) r = await this.resolveWith(ctx, desired, userDesired, extra);
    }
    return r;
  }

  /** The fields whose missing value the vault generates (no owner input). */
  private generated(ctx: Ctx): Set<string> {
    return new Set(Object.entries(fieldDecls(ctx.m)).filter(([, d]) => d.secret && d.source === 'generate').map(([k]) => k));
  }

  /** What blocks a proposal beyond the owner's approval and the generated secrets. */
  private hardBlockers(ctx: Ctx, r: Resolution): SetupErrorBody[] {
    const gen = this.generated(ctx);
    return r.blocking.filter((b) => {
      if (approvable(b, (p) => this.deps.grants.grantable(p))) return false;
      if (b.error === 'config-invalid' && b.fieldErrors && Object.entries(b.fieldErrors).every(([f, why]) => why === 'required' && gen.has(f))) return false;
      return true;
    });
  }

  // ── reads ─────────────────────────────────────────────────────────────────

  async state(appId: string): Promise<SetupStateView> {
    return this.viewOf(await this.ctx(appId));
  }

  async profiles(appId: string): Promise<ProfileOption[]> {
    const ctx = await this.ctx(appId);
    if (!ctx.declares || !(ctx.m.profiles ?? []).length) return [];
    const ports = await this.deps.resolverPorts({ appId, installationId: ctx.installationId, userId: ctx.userId, manifest: ctx.m, approved: NONE });
    return profileOptions(ctx.m, ports, { appId, installationId: ctx.installationId, userId: ctx.userId, desired: ctx.desired.value, userDesired: ctx.userDesired.value });
  }

  async plan(appId: string, proposal: SetupProposal = {}): Promise<SetupPlan> {
    const ctx = await this.ctx(appId);
    if (!ctx.declares) {
      const steps = (['profile', 'values', 'requirements', 'review', 'approval', 'init', 'readiness'] as SetupStep[])
        .map((step): SetupPlanStep => ({ step, title: step, status: 'skipped' }));
      return {
        appId, state: this.viewOf(ctx), steps: [...steps, { step: 'done', title: 'Ready', status: 'done' }], profiles: [], fields: [], requirements: [],
        approval: null, blocking: [], degraded: [], configDigest: '', grantDigest: '', defaultProfile: null,
      };
    }
    const { desired, userDesired } = this.proposed(ctx, proposal, 'kernel');
    await this.bindAsked(ctx, desired, userDesired, proposal.secrets);
    const ports = await this.deps.resolverPorts({ appId, installationId: ctx.installationId, userId: ctx.userId, manifest: ctx.m, approved: NONE });
    const pctx = { appId, installationId: ctx.installationId, userId: ctx.userId, desired, userDesired };
    // D16: the default an interactive client pre-selects (a read; a change never picks it).
    let defaultProfile: string | null = null;
    if ((ctx.m.profiles ?? []).length && desired.profile === null) {
      defaultProfile = autoSelectableProfile(ctx.m, ports, pctx);
      if (defaultProfile) desired.profile = defaultProfile;
    }
    const r = await this.resolveCurrent(ctx, desired, userDesired);
    const profiles = (ctx.m.profiles ?? []).length ? profileOptions(ctx.m, ports, pctx) : [];
    const approval = setupApplyPayload(r, ctx.m);
    const fields: FieldView[] = Object.entries(r.fields).map(([name, field]) => {
      const value = r.requested.values[name] ?? desired.values[name] ?? userDesired?.values[name];
      const error = r.values.fieldErrors[name] ?? (r.values.missing.includes(name) && !(field.type === 'secret' && field.secret.source === 'generate') ? 'required' : undefined);
      return {
        name, field,
        ...(field.type === 'secret' ? { hasSecret: name in r.requested.secrets } : value !== undefined ? { value } : {}),
        ...(error ? { error } : {}),
      };
    });
    const hard = this.hardBlockers(ctx, r);
    const ready = ctx.state === 'ready' && r.effective !== null && r.configDigest === ctx.summary?.configDigest;
    const has = (code: string) => hard.some((b) => b.error === code);
    const st = (skip: boolean, blocked: boolean, done: boolean): SetupPlanStep['status'] => (skip ? 'skipped' : blocked ? 'blocked' : done ? 'done' : 'todo');
    const hasRequirements = r.feasible.requirements.length > 0 || !r.policy.ok;
    const steps: SetupPlanStep[] = [
      { step: 'profile', title: 'Operating profile', status: st(!(ctx.m.profiles ?? []).length, has('unknown-profile') || has('profile-unavailable'), r.profile !== null && !has('profile-required')) },
      { step: 'values', title: 'Settings', status: st(Object.keys(r.fields).length === 0, false, r.values.ok || !has('config-invalid')) },
      { step: 'requirements', title: 'Requirements', status: st(!hasRequirements, has('requirement-unsupported') || has('policy-refused'), r.feasible.ok && r.policy.ok) },
      { step: 'review', title: 'Review', status: ready ? 'done' : 'todo' },
      { step: 'approval', title: 'Your approval', status: st(approval === null, false, ready) },
      { step: 'init', title: 'Initialize', status: st(ctx.m.setup?.init?.hook !== true, false, ready) },
      { step: 'readiness', title: 'Check', status: st(ctx.m.setup?.readiness?.hook !== true, false, ready) },
      { step: 'done', title: 'Ready', status: ready ? 'done' : 'todo' },
    ];
    return {
      appId, state: this.viewOf(ctx, r), steps, profiles, fields, requirements: r.feasible.requirements, approval,
      // What apply would refuse (as the change preview): a missing grant the owner's approval adds (D107 home.private,
      // a sidecar's share, a grantable permission) is not a blocker but part of `approval`, which apply raises.
      blocking: hard, degraded: r.degraded, configDigest: r.configDigest, grantDigest: r.grantDigest, defaultProfile,
    };
  }

  async values(appId: string): Promise<SetupValuesView> {
    const ctx = await this.ctx(appId);
    if (!ctx.declares) return { appId, profile: null, desired: null, effective: null, fields: [], degraded: [] };
    const r = await this.resolveCurrent(ctx, ctx.desired.value, ctx.userDesired.value);
    const d = ctx.desired.value;
    const u = ctx.userDesired.value;
    return {
      appId, profile: d?.profile ?? null,
      desired: d ? {
        values: { ...d.values, ...(u?.values ?? {}) }, secrets: { ...d.secrets, ...(u?.secrets ?? {}) }, overrides: { ...d.overrides }, setupVersion: d.setupVersion,
      } : null,
      effective: r.effective ? { values: { ...r.effective.values }, secrets: { ...r.effective.secrets }, configDigest: r.effective.configDigest } : null,
      fields: Object.entries(r.fields).map(([name, field]) => ({
        name, field,
        ...(field.type === 'secret' ? { hasSecret: name in r.requested.secrets } : r.requested.values[name] !== undefined ? { value: r.requested.values[name] } : {}),
        ...(r.values.fieldErrors[name] ? { error: r.values.fieldErrors[name] } : {}),
      })),
      degraded: r.degraded,
    };
  }

  // ── changes ───────────────────────────────────────────────────────────────

  setValues(appId: string, proposal: SetupProposal, actor: SetupActor): Promise<SetupOutcome> { return this.change(appId, proposal, actor, 'values'); }
  apply(appId: string, proposal: SetupProposal, actor: SetupActor): Promise<SetupOutcome> { return this.change(appId, proposal, actor, 'setup'); }
  reconfigure(appId: string, proposal: SetupProposal, actor: SetupActor): Promise<SetupOutcome> { return this.change(appId, proposal, actor, 'reconfigure'); }
  repair(appId: string, proposal: SetupProposal, actor: SetupActor): Promise<SetupOutcome> { return this.change(appId, proposal, actor, 'repair'); }

  private async change(appId: string, proposal: SetupProposal, actor: SetupActor, mode: 'values' | 'setup' | 'reconfigure' | 'repair'): Promise<SetupOutcome> {
    const first = await this.ctx(appId);
    if (!first.declares) return { status: 'unchanged', state: this.viewOf(first) };
    return this.serial(first.installationId, async () => {
      const ctx = await this.ctx(appId);
      if (ctx.state === 'awaiting-approval' && isEmptyProposal(proposal) && mode !== 'repair') return this.resumeLocked(ctx, actor);
      return this.changeLocked(ctx, proposal, actor, mode);
    });
  }

  private refused(ctx: Ctx, error: SetupErrorBody, r?: Resolution): SetupOutcome {
    return { status: 'refused', state: this.viewOf(ctx, r), error };
  }

  /**
   * D16: the refusal of a change that names no profile on an app with
   * profiles: `profile-required` as a D109 `missing-input` (the caller adds
   * the input itself), naming every available profile (never picked) and
   * the flag or field to pass. Reads only.
   */
  private async profileChoiceRequired(ctx: Ctx, desired: DesiredConfig, userDesired: DesiredConfig | null): Promise<SetupErrorBody> {
    const ports = await this.deps.resolverPorts({ appId: ctx.appId, installationId: ctx.installationId, userId: ctx.userId, manifest: ctx.m, approved: NONE });
    const options = profileOptions(ctx.m, ports, { appId: ctx.appId, installationId: ctx.installationId, userId: ctx.userId, desired, userDesired });
    const available = options.filter((o) => o.available).map((o) => o.id);
    const named = available.length ? `available: ${available.join(', ')}` : `none is available here (${options.map((o) => o.id).join(', ')}: see aura app profile ls ${ctx.appId})`;
    return {
      ...setupError('profile-required', `${ctx.appId} has operating profiles and the request selects none (${named}); `
        + 'a setup never picks one for the caller: choose one with --profile <id> (aura app setup) or "profile": "<id>" in the request body (API)', {
        manifestField: 'profiles', missing: ['profile'], suggest: available, state: ctx.state, target: ctx.appId,
        hint: `aura app setup ${ctx.appId} --profile <id>`,
      }),
      category: 'missing-input',
    };
  }

  private async changeLocked(
    ctx: Ctx, proposal: SetupProposal, actor: SetupActor, mode: 'values' | 'setup' | 'reconfigure' | 'repair',
    explicit?: { desired: DesiredConfig; userDesired: DesiredConfig | null },
  ): Promise<SetupOutcome> {
    if (ctx.state === 'initializing') {
      return this.refused(ctx, setupError('setup-required', `${ctx.appId} is initializing; wait for it, then change the setup`, { state: 'initializing', target: ctx.appId }));
    }
    const { desired, userDesired } = explicit ?? this.proposed(ctx, proposal, updatedByOf(actor), mode === 'repair');
    // D16 (owner, 2026-12-06): a change never picks a profile for the caller, interactive or not. Refused
    // before anything is written: no record, no state change, no approval, no grant.
    if ((ctx.m.profiles ?? []).length && desired.profile === null) return this.refused(ctx, await this.profileChoiceRequired(ctx, desired, userDesired));
    await this.bindAsked(ctx, desired, userDesired, explicit ? { ...desired.secrets, ...userDesired?.secrets } : proposal.secrets);
    // 1. Resolve without writing: a refused proposal changes nothing.
    const dry = await this.resolveCurrent(ctx, desired, userDesired);
    const hard = this.hardBlockers(ctx, dry);
    if (hard.length) return this.refused(ctx, refusalOf(hard), dry);
    // P8 (§5.5): per-user values never become installation values; no shared instance with per-user secrets.
    const compat = compatibilityIssues({ to: dry.requested, desired, userDesired, scopes: this.scopes(ctx, dry) });
    if (compat.length) return this.refused(ctx, compat[0]!, dry);
    const dryPayload = setupApplyPayload(dry, ctx.m);
    if (mode === 'values' && (dryPayload || (ctx.summary?.grantDigest && dry.grantDigest !== ctx.summary.grantDigest))) {
      return this.refused(ctx, setupError('setup-blocked', `this change of ${ctx.appId} changes what it may do (${dryPayload ? 'it adds privileges' : 'its privilege-bearing part'}); `
        + 'a plain value change cannot: apply it as a setup, which asks for your approval', { state: ctx.state, target: ctx.appId }), dry);
    }
    if (ctx.state === 'ready' && dry.effective && dry.configDigest === ctx.summary?.configDigest && !dryPayload && !otherSecrets(ctx, desired, userDesired)) {
      return { status: 'unchanged', state: this.viewOf(ctx, dry) };
    }

    // Decision 13: a working app's configuration is kept until the new one executes.
    if (ctx.state === 'ready' && ctx.summary?.configDigest) {
      this.previous.set(ctx.installationId, { desired: ctx.desired.value, userDesired: ctx.userDesired.value });
    } else if (ctx.state !== 'configuring' && ctx.state !== 'awaiting-approval') {
      this.previous.delete(ctx.installationId);
    }

    // 2. configuring: step and desired record before acting (§3.3).
    let summary = await this.deps.states.begin(ctx.installationId, ctx.m);
    let cur = this.withSummary(ctx, summary);
    summary = await this.toConfiguring(cur, summary);
    cur = this.withSummary(ctx, summary);
    this.consumed.delete(ctx.installationId);
    await this.writeDesired(cur, desired, userDesired);
    // Generated secrets: the vault creates them, bound to this installation (no value leaves it).
    const generated = await this.generateSecrets(cur, dry, desired, userDesired);
    const r = generated ? await this.resolveCurrent(cur, desired, userDesired) : dry;
    const still = this.hardBlockers(cur, r);
    if (still.length) return this.failRun(cur, summary, refusalOf(still), r);
    const payload = setupApplyPayload(r, ctx.m);
    if (payload) return this.requestApproval(cur, summary, r, payload, actor);
    if (!r.effective) return this.failRun(cur, summary, refusalOf(r.blocking), r);
    return this.initialize(cur, summary, r, mode === 'repair' ? 'repair' : ctx.summary?.configDigest ? 'reconfigure' : 'setup');
  }

  private async toConfiguring(ctx: Ctx, s: InstallationSetupSummary): Promise<InstallationSetupSummary> {
    let summary = s;
    if (summary.state === 'awaiting-approval' && summary.approvalId) {
      await this.deps.approvals.cancel(summary.approvalId, { kind: 'system', reason: 'superseded by a new setup proposal' }).catch(() => undefined);
    }
    const prev = summary.state;
    if (summary.state === 'configuring') summary = await this.deps.states.progress(ctx.installationId, summary, { step: 'values', approvalId: null });
    else summary = await this.deps.states.transition(ctx.installationId, summary, 'configuring', { step: 'values', attempt: 0, approvalId: null });
    this.emit(ctx, prev, summary);
    return summary;
  }

  private async writeDesired(ctx: Ctx, desired: DesiredConfig, userDesired: DesiredConfig | null): Promise<void> {
    const w = await this.deps.store.update({ installationId: ctx.installationId }, () => desired);
    if (!w.ok) throw fail('setup-blocked', `the setup of ${ctx.appId} changed meanwhile; try again`, { target: ctx.appId });
    if (userDesired) {
      const u = await this.deps.store.update({ installationId: ctx.installationId, userId: ctx.userId }, () => ({ ...userDesired, profile: null, overrides: {} }));
      if (!u.ok) throw fail('setup-blocked', `the setup of ${ctx.appId} changed meanwhile; try again`, { target: ctx.appId });
    }
  }

  /** Creates the missing `generate` secrets of the active fields and stores their handles (`updatedBy: kernel`). True when any was added. */
  private async generateSecrets(ctx: Ctx, r: Resolution, desired: DesiredConfig, userDesired: DesiredConfig | null): Promise<boolean> {
    const active = Object.entries(r.fields).filter(([, f]) => f.type === 'secret' && f.secret.source === 'generate');
    if (!active.length) return false;
    const inst = Object.fromEntries(active.filter(([, f]) => f.scope !== 'user'));
    const user = Object.fromEntries(active.filter(([, f]) => f.scope === 'user'));
    const base = { userId: ctx.userId, appId: ctx.appId, installationId: ctx.installationId, audit: (e: Parameters<SetupEngineDeps['audit']>[0]) => this.audit(e) };
    const made = await generateSetupSecrets(this.deps.vault, { ...base, fields: inst, have: desired.secrets });
    const madeUser = Object.keys(user).length ? await generateSetupSecrets(this.deps.vault, { ...base, fields: user, have: userDesired?.secrets ?? {} }) : {};
    if (!Object.keys(made).length && !Object.keys(madeUser).length) return false;
    const at = this.now().toISOString();
    if (Object.keys(made).length) {
      Object.assign(desired.secrets, made);
      const w = await this.deps.store.update({ installationId: ctx.installationId }, (c) => ({ ...(c ?? desired), secrets: { ...(c ?? desired).secrets, ...made }, updatedAt: at, updatedBy: 'kernel' }));
      if (!w.ok) throw fail('setup-blocked', `the setup of ${ctx.appId} changed meanwhile; try again`, { target: ctx.appId });
    }
    if (Object.keys(madeUser).length) {
      const u = userDesired ?? emptyDesired(desired.setupVersion);
      Object.assign(u.secrets, madeUser);
      const w = await this.deps.store.update({ installationId: ctx.installationId, userId: ctx.userId }, (c) => ({ ...(c ?? u), secrets: { ...(c ?? u).secrets, ...madeUser }, profile: null, overrides: {}, updatedAt: at, updatedBy: 'kernel' }));
      if (!w.ok) throw fail('setup-blocked', `the setup of ${ctx.appId} changed meanwhile; try again`, { target: ctx.appId });
    }
    return true;
  }

  /**
   * Decision 13: the configuration a working app ran with before this
   * reconfiguration: kept in memory during the run, else (after a kernel
   * restart) P8's durable applied snapshot, only when its digest is the one
   * the summary still holds as the last `ready` (P2 keeps it until markReady).
   */
  private async previousOf(ctx: Ctx, s: InstallationSetupSummary): Promise<{ desired: DesiredConfig | null; userDesired: DesiredConfig | null } | null> {
    const mem = this.previous.get(ctx.installationId);
    if (mem) return mem;
    if ((s.state !== 'configuring' && s.state !== 'awaiting-approval') || !s.configDigest) return null;
    const snap = await this.deps.store.readApplied(ctx.installationId).catch(() => null);
    if (!snap || snap.configDigest !== s.configDigest || snap.grantDigest !== s.grantDigest || snap.userId !== ctx.userId) return null;
    return { desired: snap.desired, userDesired: snap.userDesired };
  }

  private async failRun(ctx: Ctx, s: InstallationSetupSummary, error: SetupErrorBody, r?: Resolution): Promise<SetupOutcome> {
    // Decision 13: before execution, a reconfiguration of a working app that fails leaves it working.
    if (s.state === 'configuring' || s.state === 'awaiting-approval') {
      const prev = await this.previousOf(ctx, s);
      const kept = prev ? await this.keepPrevious(ctx, s, error, prev) : null;
      if (kept) return kept;
    }
    const body: SetupErrorBody = { ...error, state: 'setup-failed' };
    this.dropEffective(ctx.slot);
    let summary = s;
    if (s.state !== 'setup-failed') {
      summary = await this.deps.states.transition(ctx.installationId, s, 'setup-failed', { error: body, approvalId: null });
      this.emit(ctx, s.state, summary);
    }
    this.consumed.delete(ctx.installationId);
    return this.refused(this.withSummary(ctx, summary), body, r);
  }

  /**
   * Decision 13: a reconfiguration refused or denied before it executed. The
   * desired records the app ran with are written back and, when they still
   * resolve to exactly the digests it was `ready` with (current grants,
   * policy, features), the app is `ready` again: never stopped, nothing asked
   * again. `ready` is entered through `markReady` (initializing → ready: no
   * other transition leads there; the configuration was initialized when it
   * first became ready, so no hook runs). Null when it can't be kept.
   */
  private async keepPrevious(
    ctx: Ctx, s: InstallationSetupSummary, error: SetupErrorBody, prev: { desired: DesiredConfig | null; userDesired: DesiredConfig | null },
  ): Promise<SetupOutcome | null> {
    this.previous.delete(ctx.installationId);
    this.consumed.delete(ctx.installationId);
    if (!prev?.desired || !s.configDigest || !s.grantDigest) return null;
    try {
      const w = await this.deps.store.update({ installationId: ctx.installationId }, () => prev.desired!);
      if (!w.ok) return null;
      const userRef = { installationId: ctx.installationId, userId: ctx.userId };
      const curUser = await this.deps.states.desired(userRef);
      if (prev.userDesired || curUser.value) {
        const u = prev.userDesired ?? { ...emptyDesired(prev.desired.setupVersion), updatedAt: this.now().toISOString(), updatedBy: 'kernel' };
        const uw = await this.deps.store.update(userRef, () => ({ ...u, profile: null, overrides: {} }));
        if (!uw.ok) return null;
      }
      const now = await this.ctx(ctx.appId);
      if (now.summary?.updatedAt !== s.updatedAt) return null;
      const r = await this.resolveCurrent(now, now.desired.value, now.userDesired.value);
      if (!r.effective || r.configDigest !== s.configDigest || r.grantDigest !== s.grantDigest) return null;
      const transit = await this.deps.states.transition(ctx.installationId, s, 'initializing', { step: 'done', approvalId: null });
      const ready = await this.deps.states.markReady(ctx.installationId, transit, { configDigest: r.configDigest, grantDigest: r.grantDigest, profile: r.profile });
      this.setEffective(now.slot, r.effective);
      this.setBlock(now.slot, null);
      this.emit(ctx, s.state, ready);
      const body: SetupErrorBody = { ...error, state: 'ready', hint: `${ctx.appId} keeps its previous configuration; nothing was changed` };
      return this.refused(this.withSummary(now, ready), body, r);
    } catch (err) {
      console.warn(`[setup] keeping the previous configuration of ${ctx.appId} failed: ${(err as Error).message}`);
      return null;
    }
  }

  // ── approval ──────────────────────────────────────────────────────────────

  private async requestApproval(ctx: Ctx, s: InstallationSetupSummary, r: Resolution, payload: SetupApplyPayload, actor: SetupActor | null, requester?: ApprovalRequester): Promise<SetupOutcome> {
    let summary = await this.deps.states.progress(ctx.installationId, s, { step: 'approval' });
    const who = requester ?? (actor ? this.deps.requester(actor) : null);
    if (!who) return this.failRun(ctx, summary, setupError('setup-blocked', 'nobody can be asked for this approval', { target: ctx.appId }), r);
    const appName = this.deps.appName(ctx.appId) ?? ctx.appId;
    const created = await this.deps.approvals.create({
      requester: who, action: SETUP_APPLY_ACTION, payloadHash: this.deps.approvals.hash(payload),
      display: setupApplyDisplay(payload, appName, setupRequesterLabel(who, (id) => this.deps.appName(id))),
      level: setupApplyNeedsFresh(payload) ? 'fresh' : 'session',
      class: setupApplyClass(payload),
      payload,
    });
    if (!created.ok) {
      const why = created.reason === 'too-many-pending' ? 'you already have an open approval request from here; answer it first'
        : created.reason === 'blocked' ? 'requests from here are blocked' : created.reason === 'rate-limited' ? 'too many requests; try again in a minute' : created.reason;
      const body = setupError('setup-blocked', `the approval for ${ctx.appId} could not be requested: ${why}`, { state: summary.state, target: ctx.appId });
      const prevCfg = await this.previousOf(ctx, summary);
      const kept = prevCfg ? await this.keepPrevious(ctx, summary, body, prevCfg) : null;
      return kept ?? this.refused(this.withSummary(ctx, summary), body, r);
    }
    const prev = summary.state;
    summary = await this.deps.states.transition(ctx.installationId, summary, 'awaiting-approval', { step: 'approval', approvalId: created.record.id });
    this.emit(ctx, prev, summary);
    if (!created.resumed) {
      void this.audit({
        by: actor ? (actor.kind === 'operator' ? { kind: 'operator' } : { kind: 'user', userId: actor.userId }) : { kind: 'system' },
        action: 'approval.requested', target: approvalRef(created.record.id), outcome: 'ok',
        detail: { action: SETUP_APPLY_ACTION, app: ctx.appId, title: created.record.display.title },
      });
    }
    return { status: 'on-hold', state: this.viewOf(this.withSummary(ctx, summary), r), approvalId: created.record.id };
  }

  async resume(appId: string, actor: SetupActor): Promise<SetupOutcome> {
    const first = await this.ctx(appId);
    if (!first.declares) return { status: 'unchanged', state: this.viewOf(first) };
    return this.serial(first.installationId, async () => this.resumeLocked(await this.ctx(appId), actor));
  }

  private async resumeLocked(ctx: Ctx, actor: SetupActor | null): Promise<SetupOutcome> {
    const s = ctx.summary;
    switch (ctx.state) {
      case 'ready': {
        // The gate's answer, never a second one: a ready app whose validated configuration no longer holds (a direct
        // manifest edit, a changed grant) is reported as the gate refuses it, not as `unchanged`.
        const r = await this.resolveCurrent(ctx, ctx.desired.value, ctx.userDesired.value);
        const stale = this.staleOf(ctx, r);
        if (!stale) return { status: 'unchanged', state: this.viewOf(ctx) };
        if (stale.code === 'setup-blocked') {
          // As the gate: the state follows (blocked, workloads stopped), then the blocked answer.
          await this.recheckLocked(ctx);
          const after = await this.ctx(ctx.appId);
          return this.refused(after, after.state === 'blocked' && after.summary?.error ? after.summary.error
            : setupError('setup-blocked', stale.message, { hint: stale.hint, state: 'blocked', target: ctx.appId }));
        }
        return this.refused(ctx, setupError('repair-required', stale.message, { hint: stale.hint, state: 'repair-required', target: ctx.appId, ...(stale.manifestField ? { manifestField: stale.manifestField } : {}) }));
      }
      case 'awaiting-approval': return this.resumeApproval(ctx, s!, actor);
      case 'initializing': return this.resumeInit(ctx, s!);
      case 'blocked': {
        await this.recheckLocked(ctx);
        const after = await this.ctx(ctx.appId);
        return after.state === 'ready' ? { status: 'ready', state: this.viewOf(after) } : this.refused(after, after.summary?.error ?? setupError('setup-blocked', `${ctx.appId} stays blocked`, { state: 'blocked' }));
      }
      default:
        if (!actor) return { status: 'unchanged', state: this.viewOf(ctx) };
        return this.changeLocked(ctx, {}, actor, ctx.state === 'repair-required' ? 'repair' : 'setup');
    }
  }

  private async resumeApproval(ctx: Ctx, s: InstallationSetupSummary, actor: SetupActor | null): Promise<SetupOutcome> {
    const r = await this.resolveWith(ctx, ctx.desired.value, ctx.userDesired.value, NONE);
    const payload = setupApplyPayload(r, ctx.m);
    const rec: ApprovalRecord | null = s.approvalId ? await this.deps.approvals.get(s.approvalId) : null;
    const back = async (why: string): Promise<SetupOutcome> => {
      // The configuration (or its approval) is no longer what was asked: back to configuring, ask anew.
      if (rec && (rec.state === 'pending' || rec.state === 'approved')) await this.deps.approvals.cancel(rec.id, { kind: 'system', reason: why }).catch(() => undefined);
      const configuring = await this.deps.states.transition(ctx.installationId, s, 'configuring', { step: 'approval', approvalId: null });
      this.emit(ctx, s.state, configuring);
      const c = this.withSummary(ctx, configuring);
      if (this.hardBlockers(c, r).length) return this.failRun(c, configuring, refusalOf(this.hardBlockers(c, r)), r);
      if (!payload) return r.effective ? this.initialize(c, configuring, r, 'setup') : this.failRun(c, configuring, refusalOf(r.blocking), r);
      return this.requestApproval(c, configuring, r, payload, actor, actor ? undefined : rec?.requester);
    };
    if (!rec || rec.state === 'expired' || rec.state === 'cancelled') return back('expired');
    if (rec.state === 'pending') {
      // D102: the same request, never a duplicate; a changed configuration revalidates.
      if (!payload || this.deps.approvals.hash(payload) !== rec.payloadHash) return back('the setup changed since it was requested');
      return { status: 'on-hold', state: this.viewOf(ctx, r), approvalId: rec.id };
    }
    if (rec.state === 'denied') {
      const feedback = rec.feedback ? ` The owner says: "${rec.feedback.replace(/[\u0000-\u001f]+/g, ' ').slice(0, 300)}"` : '';
      this.consumed.delete(ctx.installationId);
      return this.failRun(ctx, s, setupError('approval-denied', `the setup of ${ctx.appId} was not approved.${feedback}`, { approvalId: rec.id, target: ctx.appId }), r);
    }
    // approved (or consumed by a run the kernel restart interrupted): revalidate against the current digests.
    if (!payload || this.deps.approvals.hash(payload) !== rec.payloadHash) return back('the setup changed since it was approved');
    if (rec.state === 'approved') {
      const used = await this.deps.approvals.consume(rec.id, { requester: rec.requester, action: SETUP_APPLY_ACTION, payloadHash: rec.payloadHash });
      if (!used.ok) return back(`the approval could not be used (${used.reason})`);
    } else if (rec.state !== 'consumed') {
      return back('the approval is no longer usable');
    }
    try {
      await this.recordAuthorization(ctx, payload, rec);
    } catch (err) {
      const body = (err as { body?: SetupErrorBody }).body ?? setupError('setup-failed', `the approved privileges of ${ctx.appId} could not be recorded: ${(err as Error).message}`, { target: ctx.appId });
      return this.failRun(ctx, s, body, r);
    }
    this.consumed.set(ctx.installationId, nonGrantable(payload.adds, (p) => this.deps.grants.grantable(p)));
    const approved = await this.resolveCurrent(ctx, ctx.desired.value, ctx.userDesired.value);
    if (!approved.effective) return this.failRun(ctx, s, refusalOf(approved.blocking), approved);
    void this.audit({
      by: { kind: 'system' }, action: SETUP_AUDIT_ACTIONS.applied, target: `app:${ctx.appId}`, outcome: 'ok',
      detail: { installation: ctx.installationId, approval: rec.id, profile: payload.profile, configDigest: payload.configDigest, grantDigest: payload.grantDigest },
    });
    return this.initialize(ctx, s, approved, ctx.summary?.configDigest ? 'reconfigure' : 'setup', rec.id);
  }

  /** The approved privileges as ordinary grants (the existing paths); idempotent. Requests never grant before this. */
  private async recordAuthorization(ctx: Ctx, payload: SetupApplyPayload, rec: ApprovalRecord): Promise<void> {
    const d = rec.decidedBy;
    const by: ChangeAttribution = d?.kind === 'user' ? { kind: 'user', userId: d.userId } : { kind: 'operator' };
    const g = { appId: ctx.appId, installationId: ctx.installationId, by };
    const { scopeId: scope } = ctx.m as { scopeId?: ScopeId };
    for (const permission of payload.adds.permissions) {
      if (this.deps.grants.grantable(permission)) await this.deps.grants.grantPermission({ ...g, permission });
      else await this.deps.grants.restorePermission?.({ appId: ctx.appId, permission, scope });
    }
    // D15b: approving a capability again is the owner granting it again (drops a standing revoke).
    for (const tool of payload.adds.tools) await this.deps.grants.restoreTool?.({ appId: ctx.appId, tool, scope });
    for (const key of payload.adds.context) await this.deps.grants.grantContext({ ...g, key });
    if (payload.adds.homePrivate || payload.adds.homePrivateSidecars.length) {
      if (!this.deps.home) throw fail('setup-failed', `the Private Home of ${ctx.appId} cannot be granted on this AuraOS (no home environment module)`, { target: ctx.appId });
      await this.deps.home.grantHomePrivate({
        appId: ctx.appId, installationId: ctx.installationId, userId: ctx.userId,
        homePrivate: payload.adds.homePrivate, sidecars: payload.adds.homePrivateSidecars, approvalId: rec.id, by,
      });
    }
  }

  // ── init and readiness ────────────────────────────────────────────────────

  private async initialize(ctx: Ctx, s: InstallationSetupSummary, r: Resolution, reason: SetupReason, approvalId?: string): Promise<SetupOutcome> {
    // Execution starts (decision 13): the previous configuration is no longer kept, and an app that ran
    // with one stops, so its hooks never run beside it and a failure leaves it stopped in `setup-failed`.
    this.previous.delete(ctx.installationId);
    if (s.configDigest) this.dropEffective(ctx.slot);
    // Also on a first setup: an instance that runs although the app was never ready (adopted from before the setup
    // gate, e.g. an app that gained `setup` with an update) would refuse the maintenance start ("<app> runs: a
    // maintenance start needs it stopped first") and the setup would end setup-failed. Nothing of a not-ready app may
    // run (the gate), so stopping it changes nothing the owner relies on.
    await this.deps.stopWorkloads(ctx.appId).catch((err) => console.warn(`[setup] stopping ${ctx.appId} failed: ${(err as Error).message}`));
    const prev = s.state;
    const summary = await this.deps.states.transition(ctx.installationId, s, 'initializing', { step: 'init', attempt: 1, ...(approvalId ? { approvalId } : { approvalId: null }) });
    this.emit(ctx, prev, summary);
    return this.startInit(this.withSummary(ctx, summary), summary, r, reason);
  }

  private async startInit(ctx: Ctx, summary: InstallationSetupSummary, r: Resolution, reason: SetupReason): Promise<SetupOutcome> {
    const run = this.runInit(ctx, summary, r, reason);
    if (!needsHooks(ctx.m)) return run;
    // The app's hooks may take minutes: the run continues; the CLI and the wizard follow the state.
    const tracked = run.then(() => undefined, () => undefined).finally(() => this.running.delete(ctx.installationId));
    this.running.set(ctx.installationId, tracked);
    return { status: 'initializing', state: this.viewOf(ctx, r) };
  }

  private async runInit(ctx: Ctx, summary: InstallationSetupSummary, r: Resolution, reason: SetupReason): Promise<SetupOutcome> {
    const effective = r.effective!;
    try {
      await runSetupHooks({
        appId: ctx.appId, manifest: ctx.m, userId: ctx.userId, starter: this.deps.maintenance(),
        onSession: (id) => {
          if (id) { this.hookInstances.set(ctx.installationId, id); this.setInitializing(ctx.slot, effective); }
          else { this.hookInstances.delete(ctx.installationId); this.setInitializing(ctx.slot, null); }
        },
        hook: { configDigest: effective.configDigest, previousDigest: summary.configDigest, attempt: summary.attempt, reason },
      });
    } catch (err) {
      const body = err instanceof SetupHookError ? err.body
        : setupError('setup-failed', `the setup of ${ctx.appId} failed: ${(err as Error).message}`, { target: ctx.appId });
      return this.failInit(ctx, summary, body, r);
    }
    // Readiness passed: re-validate that nothing changed under the run, then `ready` by CAS with exactly these digests.
    const now = await this.ctx(ctx.appId);
    if (now.state !== 'initializing' || now.summary?.updatedAt !== summary.updatedAt) {
      return { status: 'refused', state: this.viewOf(now), error: setupError('setup-required', `the setup of ${ctx.appId} changed while it initialized`, { target: ctx.appId }) };
    }
    const again = await this.resolveCurrent(now, now.desired.value, now.userDesired.value);
    if (!again.effective || again.configDigest !== effective.configDigest || again.grantDigest !== effective.grantDigest) {
      return this.failInit(now, summary, again.effective ? setupError('setup-failed', `the configuration of ${ctx.appId} changed while it initialized; apply it again`, { target: ctx.appId }) : refusalOf(again.blocking), again);
    }
    const ready = await this.deps.states.markReady(ctx.installationId, summary, { configDigest: effective.configDigest, grantDigest: effective.grantDigest, profile: effective.profile });
    await this.keepApplied(now, effective);
    this.consumed.delete(ctx.installationId);
    this.setEffective(now.slot, again.effective);
    this.setBlock(now.slot, null);
    this.emit(ctx, summary.state, ready);
    return { status: 'ready', state: this.viewOf(this.withSummary(ctx, ready), again) };
  }

  private async failInit(ctx: Ctx, summary: InstallationSetupSummary, body: SetupErrorBody, r?: Resolution): Promise<SetupOutcome> {
    // Never `ready` with the new digest: the summary keeps the last ready digests (P2), the gate refuses the new ones.
    const cur = await this.deps.states.state(ctx.installationId, ctx.m);
    const s = cur.summary ?? summary;
    if (s.state !== 'initializing') return this.refused(this.withSummary(ctx, s), body, r);
    return this.failRun(ctx, s, body, r);
  }

  private async resumeInit(ctx: Ctx, s: InstallationSetupSummary): Promise<SetupOutcome> {
    if (this.running.has(ctx.installationId)) return { status: 'initializing', state: this.viewOf(ctx) };
    if (s.attempt >= MAX_INIT_ATTEMPTS) {
      return this.failRun(ctx, s, setupError('setup-failed', `the initialization of ${ctx.appId} was interrupted ${s.attempt} times; apply the setup again`, { target: ctx.appId }));
    }
    const r = await this.resolveCurrent(ctx, ctx.desired.value, ctx.userDesired.value);
    if (!r.effective) return this.failRun(ctx, s, refusalOf(r.blocking), r);
    // The interrupted run's maintenance instance survives a kernel restart (containers are adopted) and would refuse
    // the retry's maintenance start ("<app> runs: a maintenance start needs it stopped first"): an initializing app
    // runs nothing else (the gate admits only its own maintenance start), so whatever runs is that leftover: stop it.
    await this.deps.stopWorkloads(ctx.appId).catch((err) => console.warn(`[setup] stopping ${ctx.appId} before the retry failed: ${(err as Error).message}`));
    const next = await this.deps.states.progress(ctx.installationId, s, { attempt: s.attempt + 1, step: 'init' });
    // A retried onSetup is the same call (idempotent, decision 8), with the next attempt number.
    return this.startInit(this.withSummary(ctx, next), next, r, ctx.summary?.configDigest ? 'reconfigure' : 'setup');
  }

  // ── blocked (D107 rule for every counted requirement, decision 10) ────────

  /** Re-check the authorization of a ready or blocked app: block it (stop, never reconfigure) or unblock it. */
  async recheck(appId: string, opts: { by?: string } = {}): Promise<void> {
    const first = await this.ctx(appId).catch(() => null);
    if (!first?.declares || (first.state !== 'ready' && first.state !== 'blocked')) return;
    await this.serial(first.installationId, async () => this.recheckLocked(await this.ctx(appId), opts.by));
  }

  private async recheckLocked(ctx: Ctx, by?: string): Promise<void> {
    if (!ctx.summary || (ctx.state !== 'ready' && ctx.state !== 'blocked')) return;
    const r = await this.resolveCurrent(ctx, ctx.desired.value, ctx.userDesired.value);
    if (!this.live(ctx.slot)) return; // another installation's app now: nothing of this one is decided, stopped or kept
    const d = blockingDecision(ctx.summary, r, { appId: ctx.appId, at: this.now().toISOString(), ...(by ? { by } : {}) });
    if (d.kind === 'block') {
      // Enforcement first (D15/D15b amendment: never waits for reporting): the state, the gate, the stop.
      const s = await this.deps.states.transition(ctx.installationId, ctx.summary, 'blocked', { error: d.error });
      this.dropEffective(ctx.slot);
      this.setBlock(ctx.slot, blockedGate(ctx.appId, d.error));
      this.emit(ctx, ctx.summary.state, s);
      await this.deps.stopWorkloads(ctx.appId).catch((err) => console.warn(`[setup] stopping ${ctx.appId} failed: ${(err as Error).message}`));
      // The persisted state is the source; the owner notification only points at it (best effort, not awaited).
      if (d.error.revoked && this.deps.notifyOwner) {
        void this.deps.notifyOwner({ appId: ctx.appId, title: `${this.deps.appName(ctx.appId) ?? ctx.appId} was stopped: a required grant was revoked`, text: `${d.error.message}. ${d.error.hint ?? ''}`.trim() })
          .catch((err: unknown) => console.warn(`[setup] notifying the owner about ${ctx.appId} failed: ${(err as Error).message}`));
      }
      if (d.privateHomeLost && this.deps.home) {
        await this.deps.home.privateHomeTeardown({ appId: ctx.appId, installationId: ctx.installationId, userId: ctx.userId, reason: d.error.message, code: d.error.error })
          .catch((err) => console.warn(`[setup] Private Home teardown of ${ctx.appId} failed: ${(err as Error).message}`));
      }
      void this.audit({
        by: { kind: 'system' }, action: SETUP_AUDIT_ACTIONS.blocked, target: `app:${ctx.appId}`, outcome: 'ok',
        detail: { installation: ctx.installationId, code: d.error.error, missing: d.error.missing ?? [] },
      });
    } else if (d.kind === 'none' && ctx.state === 'ready' && r.effective && r.configDigest === ctx.summary.configDigest && r.grantDigest === ctx.summary.grantDigest) {
      // A ready app (also after a kernel restart): its validated configuration is what its authorization reads.
      this.setEffective(ctx.slot, r.effective);
    } else if (d.kind === 'unblock') {
      const s = await this.deps.states.markReady(ctx.installationId, ctx.summary, { configDigest: r.configDigest, grantDigest: r.grantDigest, profile: r.profile });
      this.setEffective(ctx.slot, r.effective!);
      this.setBlock(ctx.slot, null);
      this.emit(ctx, 'blocked', s);
    }
    // D18, after a kernel restart (nothing in memory): the configuration the manifest requests IS the validated one
    // when its digest is the recorded one (e.g. blocked by a revocation only): that is the cap. Otherwise (a direct
    // manifest edit) no request counts until a configuration is validated again: fail closed, never the live base.
    const { key } = ctx.slot;
    if (this.live(ctx.slot) && !this.effective.has(key) && !this.lastValidated.has(key)) {
      if (r.configDigest === ctx.summary.configDigest) this.lastValidated.set(key, r.requested);
      else this.unvalidated.add(key);
    }
  }

  // ── secrets (D56) ─────────────────────────────────────────────────────────

  async secretHandles(appId: string, actor: SetupActor): Promise<SecretHandleOption[]> {
    const userId = actor.kind === 'operator' ? this.deps.ownerId : actor.userId;
    const out: SecretHandleOption[] = [];
    for (const c of await this.deps.vault.list(userId)) {
      if (c.name.startsWith(SETUP_SECRET_PREFIX) || !c.consumers.some((x) => x.appId === appId)) continue;
      const handle = await this.deps.vault.handleOf(userId, c.name, appId);
      if (handle) out.push({ handle, label: c.label ?? c.name });
    }
    return out;
  }

  async askSecret(appId: string, field: string, actor: SetupActor): Promise<{ approvalId: string }> {
    const ctx = await this.ctx(appId);
    const decl = ctx.declares ? fieldDecls(ctx.m)[field] : undefined;
    if (!decl?.secret) throw fail('config-invalid', `${field} is not a secret field of ${appId}`, { manifestField: 'setup.fields', target: appId });
    const ask = { name: askSecretName(appId, field), for: appId };
    const requester = this.deps.requester(actor);
    const created = await this.deps.approvals.create({
      requester, action: 'credential.store', payloadHash: this.deps.approvals.hash(ask),
      display: askSecretDisplay(ask, this.deps.appName(appId) ?? appId, setupRequesterLabel(requester, (id) => this.deps.appName(id)), decl.title),
      level: 'session', class: 'deferrable', payload: ask,
    });
    if (!created.ok) throw fail('setup-blocked', `the secret for ${field} could not be requested (${created.reason})`, { target: appId });
    if (!created.resumed) {
      void this.audit({
        by: actor.kind === 'operator' ? { kind: 'operator' } : { kind: 'user', userId: actor.userId }, action: 'approval.requested',
        target: approvalRef(created.record.id), outcome: 'ok', detail: { action: 'credential.store', app: appId, field, name: ask.name },
      });
    }
    return { approvalId: created.record.id };
  }

  // ── the app's own view ────────────────────────────────────────────────────

  async selfConfig(instance: { appId: string; instanceId: string; userId?: string }): Promise<SetupConfigView> {
    const ctx = await this.ctx(instance.appId);
    if (!ctx.declares) throw fail('setup-required', `${instance.appId} declares no setup`, { target: instance.appId, state: 'ready' });
    // The app's own maintenance instance, while its setup hooks run: the configuration this run initializes.
    const hooks = ctx.state === 'initializing' && this.hookInstances.get(ctx.installationId) === instance.instanceId;
    const gate = await this.check(instance.appId, ctx.m, { installationId: ctx.installationId, ...(hooks ? { maintenance: 'setup' as const } : {}) });
    if (!gate.ok) {
      const b = gate.block;
      throw new SetupEngineError(setupError(b.error as SetupErrorCode, b.message, { hint: b.hint, state: b.details.state, target: instance.appId }));
    }
    return setupConfigView(gate.effective!);
  }

  // ── the gate ──────────────────────────────────────────────────────────────

  async check(appId: string, manifest: SetupAppManifest, opts: { installationId: string; maintenance?: MaintenanceReason }): Promise<SetupGateDecision> {
    if (!declaresSetup(manifest)) return { ok: true, effective: null };
    let slot = this.slotOf(appId);
    const decide = (d: SetupGateDecision, keepRunning = false): SetupGateDecision => {
      this.setBlock(slot, d.ok ? null : d.block);
      if (!d.ok && !keepRunning) this.dropEffective(slot);
      return d;
    };
    const ended = (): SetupGateDecision => decide({ ok: false, block: setupGateBlock(appId, 'setup-required', 'setup-required', `${appId}'s installation changed; not started`, `aura app setup ${appId}`) });
    let ctx: Ctx;
    try {
      ctx = await this.ctx(appId);
      slot = ctx.slot;
    } catch (err) {
      return decide({ ok: false, block: setupGateBlock(appId, 'setup-required', 'setup-required', `${appId}'s setup can't be read (${(err as Error).message}); not started`, `try again; aura app setup ${appId}`) });
    }
    if (ctx.installationId !== opts.installationId) {
      return decide({ ok: false, block: setupGateBlock(appId, 'setup-required', ctx.state, `${appId}'s installation changed; not started`, `aura app setup ${appId}`) });
    }
    const name = this.deps.appName(appId) ?? appId;
    if (opts.maintenance === 'setup' && ctx.state === 'initializing') {
      const r = await this.resolveCurrent(ctx, ctx.desired.value, ctx.userDesired.value);
      if (!this.live(slot)) return ended();
      this.setInitializing(slot, r.effective);
      return r.effective ? { ok: true, effective: r.effective }
        : decide({ ok: false, block: setupGateBlock(appId, 'setup-required', 'initializing', `${name} can't be initialized: ${refusalOf(r.blocking).message}`, `aura app setup ${appId} --resume`) });
    }
    if (ctx.state !== 'ready') {
      const code = gateCodeOf(ctx.state);
      const why = ctx.summary?.error ? `: ${ctx.summary.error.message}` : '';
      const message = ctx.state === 'awaiting-approval' ? `${name}'s setup waits for your approval`
        : ctx.state === 'blocked' ? `${name} is blocked${why}`
          : ctx.state === 'repair-required' ? `${name}'s setup needs repair${why}`
            : ctx.state === 'setup-failed' ? `${name}'s setup failed${why}`
              : ctx.state === 'initializing' ? `${name} is initializing its setup`
                : `${name} is not set up yet: complete its setup first`;
      // Decision 13: while a reconfiguration waits (not executed), the running app keeps its validated configuration.
      const keepRunning = (ctx.state === 'configuring' || ctx.state === 'awaiting-approval')
        && this.previous.has(ctx.installationId) && this.effective.get(slot.key)?.configDigest === ctx.summary?.configDigest;
      // D15/D15b amendment: a block by a revocation carries its persisted reason (what, how to recover).
      if (ctx.state === 'blocked' && ctx.summary?.error?.revoked) return decide({ ok: false, block: blockedGate(appId, ctx.summary.error, name) });
      return decide({ ok: false, block: setupGateBlock(appId, code, ctx.state, message, `open it on the desktop, or run aura app setup ${appId}${ctx.state === 'setup-required' ? '' : ' --resume'}`) }, keepRunning);
    }
    const r = await this.resolveCurrent(ctx, ctx.desired.value, ctx.userDesired.value);
    if (!this.live(slot)) return ended();
    const stale = this.staleOf(ctx, r);
    if (stale) {
      // A lost authorization, policy or feature: the state follows (blocked, workloads stopped).
      if (stale.code === 'setup-blocked') void this.recheck(appId).catch(() => undefined);
      return decide({ ok: false, block: setupGateBlock(appId, stale.code, ctx.state, stale.message, stale.hint, stale.manifestField) });
    }
    this.setEffective(slot, r.effective!);
    return decide({ ok: true, effective: r.effective });
  }

  /**
   * Why a `ready` app's validated configuration no longer holds (null: it holds):
   * the one answer of the gate and of `--resume`, so both report the same state.
   */
  private staleOf(ctx: Ctx, r: Resolution): { code: 'setup-blocked' | 'repair-required'; message: string; hint: string; manifestField?: string } | null {
    const appId = ctx.appId;
    const name = this.deps.appName(appId) ?? appId;
    // Never `--resume` for a repair here: it answers this same state. Only a regular update or an explicit setup change re-resolves (D18).
    const change = `undo the change, or install it as a regular update; an explicit setup change validates it (new privileges need the owner's approval): aura app setup ${appId}${ctx.summary?.profile ? ` --profile ${ctx.summary.profile}` : ''}`;
    if (!r.effective) {
      const first = refusalOf(r.blocking);
      const authz = r.blocking.some((b) => b.error === 'requirement-unauthorized' || b.error === 'policy-refused' || b.error === 'requirement-unsupported');
      return {
        code: authz ? 'setup-blocked' : 'repair-required', message: `${name} can't start with its setup: ${first.message}`,
        hint: authz ? `re-authorize it (aura app setup ${appId} --resume) or change its setup` : change,
        manifestField: first.manifestField ?? 'setup',
      };
    }
    if (r.configDigest !== ctx.summary?.configDigest || r.grantDigest !== ctx.summary?.grantDigest) {
      return {
        code: 'repair-required',
        message: `${name}'s configuration changed since it was set up (an update, a changed manifest or setting); it starts only with the configuration that was validated`,
        hint: change,
      };
    }
    return null;
  }

  /** The configuration being initialized, for the hook instance `instanceId` only (null for every other caller). */
  private initializingFor(key: string, instanceId: string | undefined): EffectiveConfig | null {
    const e = instanceId ? this.initializing.get(key) : undefined;
    return e && this.hookInstances.get(e.installationId) === instanceId ? e : null;
  }

  manifestView<M extends SetupAppManifest>(appId: string, base: M, effective?: EffectiveConfig | null, instanceId?: string): M {
    if (!declaresSetup(base)) return base;
    const key = this.keyOf(appId, 'scopeId' in base ? base : undefined);
    const e = effective ?? this.initializingFor(key, instanceId) ?? this.effective.get(key);
    if (e) return effectiveManifestView(base, e);
    // D18: no configuration in force (refused, blocked, repair, a run): never more than the last validated one.
    const last = this.lastValidated.get(key);
    if (last) {
      const capped = (list: readonly string[], ceiling: readonly string[]) => list.filter((x) => ceiling.includes(x));
      const view = { ...base, permissions: capped(base.permissions, last.permissions), tools: capped(base.tools, last.tools), context: capped(base.context, last.context) };
      const same = view.permissions.length === base.permissions.length && view.tools.length === base.tools.length && view.context.length === base.context.length;
      return same ? base : (view as M);
    }
    return this.unvalidated.has(key) ? ({ ...base, permissions: [], tools: [], context: [] } as M) : base;
  }

  private setEffective(slot: Slot, e: EffectiveConfig): void {
    if (!this.live(slot)) return;
    this.effective.set(slot.key, e);
    this.lastValidated.set(slot.key, e);
    this.unvalidated.delete(slot.key);
  }

  private dropEffective(slot: Slot): void {
    if (this.live(slot)) this.effective.delete(slot.key);
  }

  private setBlock(slot: Slot, block: OperationalBlock | null): void {
    if (!this.live(slot)) return;
    if (block) this.blocks.set(slot.key, block); else this.blocks.delete(slot.key);
  }

  private setInitializing(slot: Slot, e: EffectiveConfig | null): void {
    if (!this.live(slot)) return;
    if (e) this.initializing.set(slot.key, e); else this.initializing.delete(slot.key);
  }

  /** See `SetupGate.forgetApp`. The new epoch also drops what a check or run still under way would write. */
  forgetApp(appId: string, scope: string): void {
    const key = `${scope}/${appId}`;
    this.epochs.set(key, (this.epochs.get(key) ?? 0) + 1);
    this.effective.delete(key);
    this.lastValidated.delete(key);
    this.unvalidated.delete(key);
    this.blocks.delete(key);
    this.initializing.delete(key);
  }

  effectiveHome(appId: string): 'app' | 'private' | null {
    return this.effective.get(this.keyOf(appId))?.homeEnvironment ?? null;
  }

  knownBlock(appId: string): OperationalBlock | null {
    return this.blocks.get(this.keyOf(appId)) ?? null;
  }

  async sidecarValues(appId: string, instanceId?: string): Promise<SidecarSetupValues | null> {
    const key = this.keyOf(appId);
    const effective = this.initializingFor(key, instanceId) ?? this.effective.get(key);
    if (!effective) return null;
    const userId = this.deps.ownerId;
    return sidecarSetupValues(effective, vaultSecretReader({
      vault: this.deps.vault, userId, appId, installationId: effective.installationId, secrets: effective.secrets,
      readGranted: (name) => this.deps.readGranted(appId, userId, name),
      audit: (e) => this.audit(e),
    }));
  }

  // ── P8: configuration and change management (change.ts) ──────────────────

  /** Every field's scope (resolution first, then every declared field). */
  private scopes(ctx: Ctx, r: Pick<Resolution, 'fields'>): FieldScopes {
    return fieldScopesOf(r, fieldDecls(ctx.m));
  }

  /** Decision 13: the configuration a run just made `ready` is kept for an explicit restore. Never fails the run. */
  private async keepApplied(ctx: Ctx, effective: EffectiveConfig): Promise<void> {
    const desired = ctx.desired.value;
    if (!desired) return;
    try {
      await this.deps.store.writeApplied(ctx.installationId, {
        v: 1, desired, userDesired: ctx.userDesired.value, userId: ctx.userId, profile: effective.profile,
        configDigest: effective.configDigest, grantDigest: effective.grantDigest, appliedAt: this.now().toISOString(),
      });
    } catch (err) {
      console.warn(`[setup] the applied configuration of ${ctx.appId} could not be kept: ${(err as Error).message}`);
    }
  }

  async changePlan(appId: string, proposal: SetupProposal): Promise<SetupChangePlan> {
    const ctx = await this.ctx(appId);
    if (!ctx.declares) {
      return {
        appId, from: null, to: { profile: null, configDigest: '', grantDigest: '' }, unchanged: true, valuesOnly: false,
        grantDiff: { added: [], removed: [], changed: false }, approval: null, compatibility: [], blocking: [], dataStaysBehind: [], note: DATA_STAYS_NOTE,
      };
    }
    const { desired, userDesired } = this.proposed(ctx, proposal, 'kernel');
    await this.bindAsked(ctx, desired, userDesired, proposal.secrets);
    // D16: like the change it previews, no profile is picked here (without one, `blocking` says profile-required).
    const to = await this.resolveCurrent(ctx, desired, userDesired);
    const from = ctx.desired.value ? await this.resolveCurrent(ctx, ctx.desired.value, ctx.userDesired.value) : null;
    const s = ctx.summary;
    const approval = setupApplyPayload(to, ctx.m);
    const unchanged = ctx.state === 'ready' && to.effective !== null && to.configDigest === s?.configDigest && !approval && !otherSecrets(ctx, desired, userDesired);
    return {
      appId,
      from: from ? { profile: from.profile, configDigest: s?.configDigest ?? null, grantDigest: s?.grantDigest ?? null } : null,
      to: { profile: to.profile, configDigest: to.configDigest, grantDigest: to.grantDigest },
      unchanged,
      valuesOnly: !unchanged && !approval && !!s?.grantDigest && to.grantDigest === s.grantDigest,
      grantDiff: grantDiff(from ? grantBearingOf(from.requested) : null, grantBearingOf(to.requested)),
      approval,
      compatibility: compatibilityIssues({ to: to.requested, desired, userDesired, scopes: this.scopes(ctx, to) }),
      blocking: this.hardBlockers(ctx, to),
      dataStaysBehind: dataStaysBehind(this.deps.appName(appId) ?? appId, from?.requested ?? null, to.requested),
      note: DATA_STAYS_NOTE,
    };
  }

  async lastApplied(appId: string): Promise<LastAppliedView | null> {
    const ctx = await this.ctx(appId);
    if (!ctx.declares) return null;
    const snap = await this.deps.store.readApplied(ctx.installationId);
    if (!snap || snap.userId !== ctx.userId) return null;
    return {
      appId, profile: snap.profile, configDigest: snap.configDigest, appliedAt: snap.appliedAt,
      current: ctx.state === 'ready' && ctx.summary?.configDigest === snap.configDigest,
      values: { ...snap.desired.values, ...(snap.userDesired?.values ?? {}) },
      secretFields: [...new Set([...Object.keys(snap.desired.secrets), ...Object.keys(snap.userDesired?.secrets ?? {})])].sort(),
      notice: RESTORE_NOTICE,
    };
  }

  async restoreLast(appId: string, actor: SetupActor): Promise<SetupOutcome & { notice: string }> {
    const first = await this.ctx(appId);
    if (!first.declares) return { status: 'unchanged', state: this.viewOf(first), notice: RESTORE_NOTICE };
    const o = await this.serial(first.installationId, async () => {
      const ctx = await this.ctx(appId);
      const snap = await this.deps.store.readApplied(ctx.installationId);
      if (!snap || snap.userId !== ctx.userId) {
        return this.refused(ctx, setupError('setup-required', `${appId} has no applied configuration to restore`, { state: ctx.state, target: appId, hint: `set it up: aura app setup ${appId}` }));
      }
      if (ctx.state === 'ready' && ctx.summary?.configDigest === snap.configDigest) return { status: 'unchanged' as const, state: this.viewOf(ctx) };
      // The snapshot replaces the desired records; it is revalidated like any change (current grants, policy, features).
      const at = this.now().toISOString();
      const by = updatedByOf(actor);
      const version = ctx.m.setup?.version ?? 0;
      const stamp = (d: DesiredConfig): DesiredConfig => {
        const c = structuredClone(d);
        const m = ctx.m.setup && c.setupVersion !== version ? migrateDesired(c, ctx.m.setup, at).desired : c;
        return { ...m, updatedAt: at, updatedBy: by };
      };
      const desired = stamp(snap.desired);
      const userDesired = snap.userDesired ? stamp(snap.userDesired)
        : ctx.userDesired.value ? { ...emptyDesired(desired.setupVersion), updatedAt: at, updatedBy: by } : null;
      return this.changeLocked(ctx, {}, actor, 'reconfigure', { desired, userDesired });
    });
    return { ...o, notice: RESTORE_NOTICE };
  }

  async homePrivateGrants(appId: string, actor: SetupActor): Promise<HomePrivateGrantView[]> {
    if (!this.deps.manifest(appId)) throw fail('setup-blocked', `${appId} is not installed`, { target: appId });
    const held = (await this.deps.grants.homePrivateHeld?.({ appId, userId: actorUser(actor, this.deps.ownerId) })) ?? [];
    const prefix = `${HOME_PRIVATE_PERMISSION}.sidecar:`;
    return [...held].sort().map((permission) => (permission.startsWith(prefix) ? { permission, sidecar: permission.slice(prefix.length) } : { permission }));
  }

  async revokeHomePrivate(appId: string, actor: SetupActor, opts: { sidecar?: string } = {}): Promise<{ revoked: string[]; state: SetupStateView }> {
    if (!this.deps.manifest(appId)) throw fail('setup-blocked', `${appId} is not installed`, { target: appId });
    const revoke = this.deps.grants.revokeHomePrivate;
    if (!revoke) throw fail('setup-blocked', 'revoking a Private Home grant is not available on this AuraOS', { target: appId });
    if (opts.sidecar !== undefined && !SIDECAR_RE.test(opts.sidecar)) throw fail('config-invalid', 'invalid sidecar name', { target: appId });
    // Only the acting user's own home: the grant's scope is their user id (the host operator acts for the owner, D50).
    const userId = actorUser(actor, this.deps.ownerId);
    const held = (await this.deps.grants.homePrivateHeld?.({ appId, userId })) ?? [];
    const perms = opts.sidecar !== undefined ? [homePrivateSidecarPermission(opts.sidecar)]
      : [HOME_PRIVATE_PERMISSION, ...held.filter((p) => p !== HOME_PRIVATE_PERMISSION).sort()];
    const revoked: string[] = [];
    for (const permission of perms) if (await revoke({ appId, userId, permission })) revoked.push(permission);
    if (revoked.length) {
      void this.audit({
        by: attributionOf(actor) as Parameters<SetupEngineDeps['audit']>[0]['by'], action: HOME_PRIVATE_AUDIT.revoked, target: `app:${appId}`, outcome: 'ok',
        detail: { user: userId, permissions: revoked, cause: 'user' },
      });
      // D107: a revoked Private Home blocks the app (workloads stopped, sessions ended), never App Home.
      await this.recheck(appId, { by: updatedByOf(actor) });
    }
    return { revoked, state: await this.state(appId) };
  }

  async onManifestChanged(appId: string): Promise<ManifestChangeOutcome> {
    const first = await this.ctx(appId).catch(() => null);
    if (!first?.declares) return { status: 'unchanged', state: first ? this.viewOf(first) : null };
    return this.serial(first.installationId, async () => this.manifestChangedLocked(await this.ctx(appId)));
  }

  /** `ready`/`blocked` → `repair-required` (stopped; the gate refuses until a repair). */
  private async toRepair(ctx: Ctx, s: InstallationSetupSummary, error: SetupErrorBody, renamed: Array<{ from: string; to: string }> = []): Promise<ManifestChangeOutcome> {
    const body: SetupErrorBody = { ...error, state: 'repair-required' };
    const next = await this.deps.states.transition(ctx.installationId, s, 'repair-required', { error: body });
    this.dropEffective(ctx.slot);
    const name = this.deps.appName(ctx.appId) ?? ctx.appId;
    this.setBlock(ctx.slot, setupGateBlock(ctx.appId, 'repair-required', 'repair-required', `${name}'s setup needs repair: ${body.message}`, `aura app setup ${ctx.appId} --resume`));
    this.emit(ctx, s.state, next);
    await this.deps.stopWorkloads(ctx.appId).catch((err) => console.warn(`[setup] stopping ${ctx.appId} failed: ${(err as Error).message}`));
    return { status: 'repair-required', state: this.viewOf(this.withSummary(ctx, next)), error: body, ...(renamed.length ? { renamed } : {}) };
  }

  private async manifestChangedLocked(ctx: Ctx): Promise<ManifestChangeOutcome> {
    // Only a configuration that ran (or ran and was blocked) is re-resolved; any other state is finished by its setup run.
    if (!ctx.summary || (ctx.state !== 'ready' && ctx.state !== 'blocked')) return { status: 'not-ready', state: this.viewOf(ctx) };
    const s = ctx.summary;
    const appId = ctx.appId;
    const version = ctx.m.setup?.version ?? 0;
    let desired = ctx.desired.value;
    let user = ctx.userDesired.value;
    let renamed: Array<{ from: string; to: string }> = [];
    if (ctx.m.setup && desired && desired.setupVersion !== version) {
      const from = desired.setupVersion;
      if (from > version) {
        return this.toRepair(ctx, s, setupError('repair-required', `the stored values of ${appId} were written for setup version ${from}, newer than its version ${version}: set it up again`, { manifestField: 'setup.version' }));
      }
      if (needsHooks(ctx.m)) {
        // `onMigrateConfig` runs in a maintenance start (reserved reason `migrate`, app-manager/maintenance.ts) that this
        // release can't run: fail closed, nothing written, never `ready` (the repair renames declaratively with the owner).
        return this.toRepair(ctx, s, setupError('repair-required', `${appId} changed its setup version (${from} → ${version}); its migration hook can't run on this AuraOS, so its values were not migrated`, {
          manifestField: 'setup.version', hint: `repair it: aura app setup ${appId} --resume (${NO_MAINTENANCE_HINT})`,
        }));
      }
      const at = this.now().toISOString();
      const mig = migrateDesired(desired, ctx.m.setup, at);
      const umig = user ? migrateDesired(user, ctx.m.setup, at) : null;
      renamed = [...mig.renamed, ...(umig?.renamed ?? [])];
      const w = await this.deps.store.update({ installationId: ctx.installationId }, () => mig.desired);
      if (!w.ok) throw fail('setup-blocked', `the setup of ${appId} changed meanwhile; try again`, { target: appId });
      if (umig) {
        const u = await this.deps.store.update({ installationId: ctx.installationId, userId: ctx.userId }, () => ({ ...umig.desired, profile: null, overrides: {} }));
        if (!u.ok) throw fail('setup-blocked', `the setup of ${appId} changed meanwhile; try again`, { target: appId });
      }
      desired = mig.desired;
      user = umig?.desired ?? null;
    }
    const cur: Ctx = { ...ctx, desired: { ...ctx.desired, value: desired }, userDesired: { ...ctx.userDesired, value: user } };
    const r = await this.resolveCurrent(cur, desired, user);
    const migrated = renamed.length ? { renamed } : {};
    if (r.effective && r.configDigest === s.configDigest && r.grantDigest === s.grantDigest) {
      if (ctx.state === 'blocked') await this.recheckLocked(cur);
      return { status: 'unchanged', state: this.viewOf(await this.ctx(appId), r), ...migrated };
    }
    if (!r.effective) {
      const dropped = r.blocking.find((b) => b.error === 'unknown-profile');
      if (dropped) {
        const suggest = (await this.profiles(appId)).filter((p) => p.available).map((p) => p.id);
        return this.toRepair(cur, s, setupError('profile-required', `the update of ${appId} dropped its operating profile ${desired?.profile ?? ''}: select a profile`, {
          manifestField: 'profiles', ...(suggest.length ? { suggest } : {}),
        }), renamed);
      }
      const grantable = (p: string) => this.deps.grants.grantable(p);
      const config = r.blocking.filter((b) => !AUTHZ_CODES.has(b.error));
      if (config.length) return this.toRepair(cur, s, refusalOf(config), renamed);
      if (r.blocking.every((b) => approvable(b, grantable))) {
        // New privileges: never held before the owner's `app.setup.apply`; the repair asks for it.
        return this.toRepair(cur, s, setupError('setup-blocked', `the update of ${appId} asks for more privileges (${missingAuthorizations(r).join(', ')}): approve them`, {
          missing: missingAuthorizations(r), hint: `aura app setup ${appId} --resume`,
        }), renamed);
      }
      // A lost authorization, policy or feature: blocked (D107 rule), never another configuration.
      await this.recheckLocked(cur);
      const after = await this.ctx(appId);
      return { status: after.state === 'blocked' ? 'blocked' : 'not-ready', state: this.viewOf(after, r), ...migrated };
    }
    // Valid with the same privileges or fewer: re-validate the new digests in a run (init again; `ready` only by markReady).
    if (needsHooks(ctx.m) && !this.deps.maintenance()) {
      return this.toRepair(cur, s, setupError('repair-required', `${appId}'s configuration changed with its update; its setup hooks can't run on this AuraOS`, { hint: NO_MAINTENANCE_HINT }), renamed);
    }
    const configuring = await this.deps.states.transition(ctx.installationId, s, 'configuring', { step: 'values', attempt: 0, approvalId: null });
    this.emit(cur, s.state, configuring);
    this.dropEffective(ctx.slot);
    const o = await this.initialize(this.withSummary(cur, configuring), configuring, r, 'migrate');
    return {
      status: o.status === 'ready' ? 'migrated' : 'not-ready', state: o.state, ...migrated, ...(o.error ? { error: o.error } : {}),
    };
  }

  // ── lifecycle ─────────────────────────────────────────────────────────────

  start(): void {
    if (this.watcher) return;
    this.watcher = new BlockingWatcher({
      recheck: (appId) => this.recheck(appId), appIds: () => this.declaringApps(), manifestChanged: (appId) => this.onManifestChanged(appId),
    });
    this.watcher.start();
    void this.recover().catch((err) => console.warn(`[setup] recovery failed: ${(err as Error).message}`));
  }

  stop(): void {
    this.watcher?.stop();
    this.watcher = null;
  }

  private declaringApps(): string[] {
    return this.deps.appIds().filter((id) => { const m = this.deps.manifest(id); return !!m && declaresSetup(m); });
  }

  /**
   * Kernel restart: an `initializing` run without its live maintenance start is retried (idempotent) or
   * failed after MAX_INIT_ATTEMPTS; a ready or blocked app is re-checked (blocking.ts).
   */
  async recover(): Promise<void> {
    for (const appId of this.declaringApps()) {
      try {
        const ctx = await this.ctx(appId);
        // A ready app gets its validated configuration back (its running instances' authorization reads it);
        // a blocked one stays blocked until it is re-authorized.
        if (ctx.state === 'ready' || ctx.state === 'blocked') { await this.recheck(appId); continue; }
        if (ctx.state !== 'initializing') continue;
        await this.serial(ctx.installationId, async () => this.resumeLocked(await this.ctx(appId), null));
      } catch (err) {
        console.warn(`[setup] recovery of ${appId} failed: ${(err as Error).message}`);
      }
    }
  }

  /** Wait for the init runs in flight (tests, shutdown). */
  async settled(): Promise<void> {
    await Promise.all([...this.running.values()]);
  }
}

