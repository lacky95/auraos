/**
 * D121 runtime resource ownership: the runtime-independent part of the ARI
 * contract (PLAN §1 items 3, 4, 8, 9, 11; owner decisions D-5, D-6, D-10,
 * D-11, D-12, D-13).
 *
 * An Aura installation never assumes it owns the infrastructure it runs on.
 * Every resource a runtime creates carries ownership metadata with the FULL
 * canonical D47 `systemId`; a runtime classifies each resource it discovers
 * as exactly one of `owned` (verified for this systemId), `foreign`
 * (attributed to another systemId) or `ambiguous` (missing, inconsistent or
 * unverifiable metadata). Foreign and ambiguous resources are never adopted,
 * modified, stopped or deleted automatically. A physical name or prefix is
 * never proof of ownership: the metadata decides.
 *
 * This file defines the vocabulary (the `aura.*` keys, their roles and the
 * fields each resource kind requires), its generation, parsing and
 * validation, the classification semantics, and the shapes of the optional
 * `ownership` group (report, adopt preview, GC plan) every runtime declares
 * the same way. Physical naming, the mapping of this metadata onto the
 * runtime's mechanism (Docker labels; Kubernetes labels for selectors and
 * annotations for records), discovery and conflict detection live in each
 * runtime (`runtimes/container/ownership.ts`). The kernel sees logical refs
 * and these records only; it never reads a raw `aura.*` value itself.
 *
 * Labels are management metadata, NOT a security boundary against
 * privileged runtime clients (D41 separate daemons stay the test rule).
 *
 * A contract leaf (D97 `contract-leaf`): imports no other core module at
 * runtime, only node built-ins and types.
 */
import { createHash } from 'node:crypto';

/** The ownership metadata version this kernel writes and verifies (`aura.contract`). */
export const OWNERSHIP_CONTRACT = 1;

/** Exactly one per discovered resource (D-5). */
export type OwnershipClass = 'owned' | 'foreign' | 'ambiguous';
export const OWNERSHIP_CLASSES: readonly OwnershipClass[] = Object.freeze(['owned', 'foreign', 'ambiguous']);

/**
 * Why a resource has its class. `verified`: complete metadata of this
 * systemId. `claimed`: an exact resource ID from the owner-approved claim
 * record (D-4 stage 1, `aura runtime adopt --legacy`). The rest explain a
 * `foreign` or `ambiguous` verdict.
 */
export type OwnershipReason =
  | 'verified' | 'claimed'
  | 'other-system'
  | 'unlabelled' | 'invalid-system-id' | 'unsupported-contract' | 'not-managed' | 'incomplete' | 'kind-mismatch' | 'claim-conflict';

/**
 * The resource kinds of the vocabulary. Workloads: the shell, app instances
 * (warm-pool members and previews included), OS sidecars, port forwarders,
 * short-lived helpers (mount, idmap), the session broker, builders, the
 * updater. Infrastructure: networks, installation-owned volumes, installation
 * images and their rollback tags. Shared immutable resources (base images,
 * build caches) are no kind of this list: they stay unscoped and are never
 * collected (D-2, D-10).
 */
export const RUNTIME_RESOURCE_KINDS = Object.freeze([
  'shell', 'instance', 'sidecar', 'forwarder', 'helper', 'session-broker', 'builder', 'updater', 'network', 'volume', 'image',
] as const);
export type RuntimeResourceKind = typeof RUNTIME_RESOURCE_KINDS[number];

/** The value of `aura.managed-by` on every resource an Aura installation creates. */
export const OWNERSHIP_MANAGER = 'auraos';

/**
 * The canonical keys (D-11: the existing `aura.*` namespace). One table:
 * every runtime maps these, nobody spells them elsewhere.
 *
 *   ownership    who owns the resource: selectors (Docker labels; Kubernetes labels)
 *   association  what it belongs to inside the installation (app, app installation (D88), instance, user):
 *                never ownership; selectors where short
 *   record       structured state the runtime re-learns (Kubernetes: annotations); never a selector
 */
export const OWNERSHIP_KEYS = Object.freeze({
  /** The full canonical D47 systemId: the only ownership namespace. */
  systemId: 'aura.system-id',
  /** Always `auraos`. */
  managedBy: 'aura.managed-by',
  /** A `RuntimeResourceKind`. */
  kind: 'aura.kind',
  /** The resource's logical id inside the installation (instance id, `<instanceId>--<name>`, `term/<userId>`, `app-data`, …). */
  logical: 'aura.logical',
  /** `OWNERSHIP_CONTRACT` the metadata was written under. */
  contract: 'aura.contract',
} as const);

/**
 * Associations, kept apart from ownership (D-11; owner decision 2026-11-30, binding). Four separate concepts that
 * code and tests must never conflate:
 *
 *   system ownership   `aura.system-id` (+ managed-by, kind, logical, contract): WHICH AURA INSTALLATION owns the
 *                      resource. The only input of `classifyOwnership`; the only basis for list, adopt, reconcile,
 *                      GC, remove, network join and fallback decisions. Required on every kind.
 *   user ownership     `aura.owner` = the user id an instance (or its sidecar, a Terminal network) runs FOR (its
 *                      existing meaning, instanceOwner.ts). Never read by classification; never makes a resource
 *                      owned, foreign or ambiguous; optional per kind (KIND_FIELDS).
 *   lifecycle parent   `aura.parent` = the instance id a sidecar, forwarder or helper (or an instance network)
 *                      belongs to: it is collected with / after it. Required for sidecar and forwarder, optional
 *                      for helper, network, volume; never on shell, instance, session-broker, builder, updater.
 *                      Never ownership: a parent inside this installation does not make a child owned.
 *   app association    `aura.app` (app id), `aura.app-installation` (D88 installationId): which app or app
 *                      installation the resource serves. Never ownership.
 *   authorization      none of these labels. Labels are management metadata, never an identity or a grant: tokens,
 *                      owner and identity are registered only from resources classified `owned` (F8), and the
 *                      user a workload acts for comes from its workload token (D89), not from `aura.owner`.
 *
 * Validation: values match `ASSOCIATION_PATTERN` (printable, no whitespace, <= 200 chars); a required association
 * missing → `incomplete` → ambiguous; an association a kind does not take → refused at generation
 * (`ownershipMetadata`) and ignored at parse (it never changes the class). Unknown `aura.*` keys are ignored.
 */
export const ASSOCIATION_KEYS = Object.freeze({
  parent: 'aura.parent',
  app: 'aura.app',
  appInstallation: 'aura.app-installation',
  user: 'aura.owner',
} as const);

/**
 * Every key a reader needs to classify a resource (ownership, then associations), in one fixed order: a runtime
 * that lists resources with their metadata as columns (Docker `ps --format`) reads them back with
 * `ownershipFromFields` and classifies the result (D-5), instead of trusting its list filter alone.
 */
export const OWNERSHIP_READ_KEYS: readonly string[] = Object.freeze([...Object.values(OWNERSHIP_KEYS), ...Object.values(ASSOCIATION_KEYS)]);

/** The metadata of one resource from its values in `OWNERSHIP_READ_KEYS` order; an empty or missing value is an absent key. */
export function ownershipFromFields(fields: ReadonlyArray<string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  OWNERSHIP_READ_KEYS.forEach((k, i) => { const v = fields[i]?.trim(); if (v) out[k] = v; });
  return out;
}

/** Records (never selectors; annotations on Kubernetes). They stay until 8.DS moves them into kernel state. */
export const RECORD_KEYS = Object.freeze(['aura.sidecar.spec', 'aura.port.spec'] as const);

type AssociationField = keyof typeof ASSOCIATION_KEYS;

/** Associations each kind requires (beyond the ownership fields every kind requires) and allows. */
export const KIND_FIELDS: Readonly<Record<RuntimeResourceKind, { required: readonly AssociationField[]; optional: readonly AssociationField[] }>> = Object.freeze({
  shell: { required: [], optional: [] },
  instance: { required: [], optional: ['app', 'appInstallation', 'user'] },
  sidecar: { required: ['parent'], optional: ['app', 'user'] },
  forwarder: { required: ['parent'], optional: ['app'] },
  helper: { required: [], optional: ['parent'] },
  'session-broker': { required: [], optional: [] },
  builder: { required: [], optional: ['app', 'appInstallation'] },
  updater: { required: [], optional: [] },
  network: { required: [], optional: ['parent', 'user'] },
  volume: { required: [], optional: ['parent', 'app'] },
  image: { required: [], optional: ['app', 'appInstallation'] },
});

/** The canonical systemId form (D47: `randomUUID()`, lower-case). Any RFC 4122 layout, so a later UUIDv7 id is valid too. */
export const SYSTEM_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A logical id: printable, no whitespace or control characters, bounded. */
const LOGICAL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/+-]{0,199}$/;
const ASSOCIATION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/+-]{0,199}$/;

export class OwnershipMetadataError extends Error {
  readonly code = 'invalid-ownership-metadata';
  constructor(message: string) { super(message); this.name = 'OwnershipMetadataError'; }
}

/** What a runtime stamps on a resource it creates, before mapping. */
export interface OwnershipInput {
  systemId: string;
  kind: RuntimeResourceKind;
  logical: string;
  parent?: string;
  app?: string;
  appInstallation?: string;
  user?: string;
}

const isKind = (k: unknown): k is RuntimeResourceKind => typeof k === 'string' && (RUNTIME_RESOURCE_KINDS as readonly string[]).includes(k);

/**
 * The ownership metadata of a new resource (D-11: generated in one place).
 * Throws `OwnershipMetadataError` on anything a reader would classify as
 * ambiguous: a runtime never creates a resource it could not verify later.
 */
export function ownershipMetadata(input: OwnershipInput): Record<string, string> {
  if (!SYSTEM_ID_PATTERN.test(input.systemId)) throw new OwnershipMetadataError(`not a canonical systemId: ${JSON.stringify(input.systemId)}`);
  if (!isKind(input.kind)) throw new OwnershipMetadataError(`unknown resource kind: ${JSON.stringify(input.kind)}`);
  if (!LOGICAL_PATTERN.test(input.logical)) throw new OwnershipMetadataError(`not a valid logical id: ${JSON.stringify(input.logical)}`);
  const spec = KIND_FIELDS[input.kind];
  const out: Record<string, string> = {
    [OWNERSHIP_KEYS.systemId]: input.systemId,
    [OWNERSHIP_KEYS.managedBy]: OWNERSHIP_MANAGER,
    [OWNERSHIP_KEYS.kind]: input.kind,
    [OWNERSHIP_KEYS.logical]: input.logical,
    [OWNERSHIP_KEYS.contract]: String(OWNERSHIP_CONTRACT),
  };
  for (const f of Object.keys(ASSOCIATION_KEYS) as AssociationField[]) {
    const v = input[f];
    if (v === undefined) {
      if (spec.required.includes(f)) throw new OwnershipMetadataError(`${input.kind} needs ${ASSOCIATION_KEYS[f]}`);
      continue;
    }
    if (!spec.required.includes(f) && !spec.optional.includes(f)) throw new OwnershipMetadataError(`${input.kind} takes no ${ASSOCIATION_KEYS[f]}`);
    if (!ASSOCIATION_PATTERN.test(v)) throw new OwnershipMetadataError(`not a valid ${ASSOCIATION_KEYS[f]}: ${JSON.stringify(v)}`);
    out[ASSOCIATION_KEYS[f]] = v;
  }
  return out;
}

/** Metadata read back, field by field, with every problem that makes it unverifiable. */
export interface ParsedOwnership {
  systemId?: string;
  managedBy?: string;
  kind?: RuntimeResourceKind;
  logical?: string;
  contract?: number;
  parent?: string;
  app?: string;
  appInstallation?: string;
  user?: string;
  /** Empty: complete and valid. */
  problems: string[];
  /** The first problem's reason class (null when there is none). */
  reason: Exclude<OwnershipReason, 'verified' | 'claimed' | 'other-system' | 'claim-conflict'> | null;
}

/** Parse (D-11: in one place). Unknown `aura.*` keys are ignored; associations are read, not required, unless the kind requires them. */
export function parseOwnershipMetadata(meta: Readonly<Record<string, string>> | null | undefined): ParsedOwnership {
  const m = meta ?? {};
  const out: ParsedOwnership = { problems: [], reason: null };
  const problem = (reason: NonNullable<ParsedOwnership['reason']>, text: string) => { out.problems.push(text); out.reason ??= reason; };
  const sid = m[OWNERSHIP_KEYS.systemId];
  if (sid === undefined || sid === '') problem('unlabelled', `no ${OWNERSHIP_KEYS.systemId}`);
  else if (!SYSTEM_ID_PATTERN.test(sid)) problem('invalid-system-id', `${OWNERSHIP_KEYS.systemId} is not a canonical systemId`);
  else out.systemId = sid;
  const contract = m[OWNERSHIP_KEYS.contract];
  if (contract !== undefined) {
    const n = Number(contract);
    if (Number.isInteger(n) && n >= 1) out.contract = n;
  }
  if (sid !== undefined && sid !== '') {
    if (out.contract === undefined) problem('incomplete', `no valid ${OWNERSHIP_KEYS.contract}`);
    else if (out.contract > OWNERSHIP_CONTRACT) problem('unsupported-contract', `${OWNERSHIP_KEYS.contract} ${out.contract} is newer than this kernel (${OWNERSHIP_CONTRACT})`);
  }
  const mgr = m[OWNERSHIP_KEYS.managedBy];
  if (mgr !== undefined) out.managedBy = mgr;
  if (sid !== undefined && sid !== '' && mgr !== OWNERSHIP_MANAGER) problem('not-managed', `${OWNERSHIP_KEYS.managedBy} is not ${OWNERSHIP_MANAGER}`);
  const kind = m[OWNERSHIP_KEYS.kind];
  if (isKind(kind)) out.kind = kind;
  else if (sid !== undefined && sid !== '') problem('incomplete', kind === undefined ? `no ${OWNERSHIP_KEYS.kind}` : `unknown ${OWNERSHIP_KEYS.kind} ${JSON.stringify(kind)}`);
  const logical = m[OWNERSHIP_KEYS.logical];
  if (logical !== undefined && LOGICAL_PATTERN.test(logical)) out.logical = logical;
  else if (sid !== undefined && sid !== '') problem('incomplete', `no valid ${OWNERSHIP_KEYS.logical}`);
  for (const f of Object.keys(ASSOCIATION_KEYS) as AssociationField[]) {
    const v = m[ASSOCIATION_KEYS[f]];
    if (v !== undefined && ASSOCIATION_PATTERN.test(v)) out[f] = v;
  }
  if (out.kind) for (const f of KIND_FIELDS[out.kind].required) if (out[f] === undefined) problem('incomplete', `${out.kind} without ${ASSOCIATION_KEYS[f]}`);
  return out;
}

export interface OwnershipVerdict {
  class: OwnershipClass;
  reason: OwnershipReason;
  /** The systemId the metadata names, when it names a valid one. */
  systemId?: string;
  /** Problems behind an `ambiguous` verdict. */
  problems?: string[];
}

/**
 * The classification semantics every runtime applies (D-5), over metadata it
 * read back from the resource itself:
 *   - another valid systemId                       → foreign (other-system), even if otherwise incomplete
 *   - this systemId and complete, valid metadata   → owned (verified)
 *   - this systemId but incomplete or invalid      → ambiguous (fail closed)
 *   - no, or an invalid, systemId                  → ambiguous
 *   - `expectKind` given and different             → ambiguous (kind-mismatch)
 * `claimed`: the caller found the resource's exact ID in the approved claim
 * record (D-4). It makes an UNLABELLED resource owned; any systemId label
 * that contradicts the claim makes it ambiguous (claim-conflict).
 */
export function classifyOwnership(
  meta: Readonly<Record<string, string>> | null | undefined, ownSystemId: string,
  opts: { expectKind?: RuntimeResourceKind; claimed?: boolean } = {},
): OwnershipVerdict {
  if (!SYSTEM_ID_PATTERN.test(ownSystemId)) throw new OwnershipMetadataError('classification needs this installation\'s canonical systemId');
  const p = parseOwnershipMetadata(meta);
  if (opts.claimed) {
    if (p.reason === 'unlabelled') return { class: 'owned', reason: 'claimed' };
    if (p.systemId !== ownSystemId) return { class: 'ambiguous', reason: 'claim-conflict', ...(p.systemId ? { systemId: p.systemId } : {}), problems: ['the claim record names a resource that carries other ownership metadata'] };
  }
  if (p.systemId && p.systemId !== ownSystemId) return { class: 'foreign', reason: 'other-system', systemId: p.systemId };
  if (p.reason) return { class: 'ambiguous', reason: p.reason, ...(p.systemId ? { systemId: p.systemId } : {}), problems: p.problems };
  if (opts.expectKind && p.kind !== opts.expectKind) {
    return { class: 'ambiguous', reason: 'kind-mismatch', systemId: ownSystemId, problems: [`expected ${opts.expectKind}, found ${p.kind}`] };
  }
  return { class: 'owned', reason: 'verified', systemId: ownSystemId };
}

// ─── The `ownership` group (D-5, D-6, D-8, D-10) ─────────────────────────────

/**
 * One discovered resource as a runtime reports it. `ref` is opaque (the
 * runtime's own exact resource identity, e.g. a container ID); `name` is for
 * display only and never proof of anything.
 */
export interface OwnershipResource {
  ref: string;
  kind: RuntimeResourceKind;
  /** The kind came from the metadata (true) or was only guessed from the name for display (false). */
  kindKnown: boolean;
  name: string;
  class: OwnershipClass;
  reason: OwnershipReason;
  systemId?: string;
  logical?: string;
  parent?: string;
  /** Workloads: `running`, `exited`, `created`, …; absent for networks and volumes. */
  state?: string;
}

/**
 * The runtime's ownership guard state (D-7). Anything but `ok` blocks every mutating runtime operation.
 * `scope-mismatch` (R-4 B, invariant I3): the deployment's declared names disagree with the physical scope
 * derived from this installation's systemId (a copy whose deployment was not redeclared). The daemon-level
 * states (`duplicate-identity`, `conflicting-installation`) take precedence: remediation starts with the
 * identity (reidentify), then the deployment (redeclare); the failed witnesses are still reported in `scope`.
 */
export type OwnershipGuardState = 'ok' | 'duplicate-identity' | 'conflicting-installation' | 'scope-mismatch';

/**
 * One deployment witness that disagrees with the derived physical scope (R-4 B, section 3.4):
 * `W1` the declared shared network, `W2` the own shell's name or `aura.system-id` label,
 * `W3` the own `/data` volume (labelled for another systemId, or not the declared data volume).
 */
export interface ScopeWitnessFailure { witness: 'W1' | 'W2' | 'W3'; detail: string }

/** The scope witnesses that failed: the derived scope, the scope the deployment declares (null: not parsable), the failures. */
export interface ScopeWitnessReport { expected: string; declared: string | null; failures: ScopeWitnessFailure[] }

export interface OwnershipGuard {
  state: OwnershipGuardState;
  /** The resources behind a non-ok state (another shell of this systemId; an unlabelled Aura shell). Empty for `scope-mismatch`. */
  conflicts: OwnershipResource[];
  /** The runtime could not tell which workload is this installation's own shell. */
  selfUnknown?: boolean;
  /** R-4 B: present only when a scope witness failed (the state is `scope-mismatch` unless a daemon-level state wins). */
  scope?: ScopeWitnessReport;
}

/** A physical-name prefix taken by a resource of another (or no) installation (D-3: collision-checked scope). */
export interface OwnershipCollision {
  resource: OwnershipResource;
  detail: string;
}

export interface RuntimeOwnershipReport {
  runtime: string;
  systemId: string;
  /** The runtime's physical scope (container: `aura-<scope>-…`); absent where the runtime has none. */
  scope?: string;
  counts: Record<OwnershipClass, number>;
  resources: OwnershipResource[];
  collisions: OwnershipCollision[];
  guard: OwnershipGuard;
  /** How this runtime verifies ownership, in a few words (e.g. `labels`, `process-space`). */
  basis: string;
}

/** The evidence the kernel hands an adopt preview (D-4: persisted state, never names). */
export interface AdoptEvidence {
  /** Instance ids of this installation's persisted instance, respawn and pool records. */
  instanceIds?: string[];
  /** User ids with this installation's Terminal networks. */
  userIds?: string[];
  /**
   * Where each instance id was found (`instance-record` = the kernel's live records; `runtime-dir`,
   * `warm-pool`, `respawn-record`: persisted state under /data). Absent: `instance-record`.
   */
  instanceSources?: Record<string, string[]>;
  /**
   * `<appId>/<volume>` of every per-app sidecar volume an installed app's manifest declares (`services[].volumes[]`,
   * the pre-OS-sidecar volume `aura-<appId>-<volume>`; C18 P2 option A). Evidence for that exact volume name only.
   */
  perAppVolumes?: string[];
}

export interface AdoptPreviewRequest {
  /** Exact resource refs (`OwnershipResource.ref`), or … */
  refs?: string[];
  /** … every ambiguous Aura-shaped resource (D-4 claim). */
  legacy?: boolean;
  evidence?: AdoptEvidence;
}

export type AdoptChange = 'none' | 'recreate' | 'relabel' | 'record';

export interface AdoptPlanItem {
  ref: string;
  name: string;
  kind: RuntimeResourceKind;
  current: { class: OwnershipClass; reason: OwnershipReason; systemId?: string };
  evidence: string[];
  dependencies: string[];
  change: AdoptChange;
  /** Why this item would not be adopted (no evidence, another active Aura, already owned, …). */
  refusal?: { code: string; message: string };
}

export interface AdoptPlan {
  /** Binds an approval to the exact plan and resource identities (D-6). */
  planId: string;
  runtime: string;
  systemId: string;
  guard: OwnershipGuardState;
  items: AdoptPlanItem[];
  /** Requested refs the runtime does not know (nothing is adopted for them). */
  notFound: string[];
  /** Items that would change ownership. */
  adoptable: number;
}

/** What the kernel declares required (D-10: desired state, pending operations, journals, rollback refs). */
export interface GcRequired {
  instanceIds?: string[];
  /** Exact refs the kernel protects (journals, pending operations, rollback dependencies). */
  refs?: string[];
  /** The retention the kernel applies (platform-level configuration, OQ-1); absent: `GC_RETENTION_DEFAULTS`. */
  retention?: GcRetention;
  /**
   * Why the plan is computed. Only a `reconcile` plan counts a miss for an orphaned sidecar (OQ-1: collected
   * after `orphanSidecarMisses` consecutive reconcile misses); any other cause collects only those already past it.
   */
  cause?: GcCause;
}

// ─── Runtime GC (D-10, OQ-1/OQ-2, owner GC boundary 2026-11-30) ─────────────
//
// GC is implemented by each runtime behind this one contract (the ownership group's `gcPlan` + `gc`):
// the runtime discovers, resolves, decides eligibility and deletes; the kernel decides WHEN (the
// lifecycle boundaries of OQ-2, never an image timer), declares what is required (desired state,
// pending operations, journals, rollback references), holds the retention configuration (the
// runtime settings schema, `GC_RETENTION_FIELDS`) and audits every deletion from the result.
// Only positively owned resources are ever deleted; foreign, ambiguous, shared and persistent ones never.

/** Why a GC run happens (OQ-2 (a): lifecycle boundaries, or the owner's manual run). Every deletion carries it. */
export const GC_CAUSES = Object.freeze(['reconcile', 'uninstall', 'build-failed', 'update-accepted', 'manual'] as const);
export type GcCause = typeof GC_CAUSES[number];

/** Retention (OQ-1 (a)). Migration temps have no value: they are required until the owner's acceptance. */
export interface GcRetention {
  /** Exited owned workload containers: minutes after they exited (0 = at the next run). */
  exitedWorkloadMinutes: number;
  /** Orphaned (running) sidecars whose instance is gone: consecutive reconcile misses before collection. */
  orphanSidecarMisses: number;
  /** Temps of failed builds and provisions (builder containers): hours after they exited. */
  failedBuildTempHours: number;
  /** Unused owned instance networks (no running member, not desired): collected at once when true. */
  unusedNetworks: boolean;
}

export const GC_RETENTION_DEFAULTS: Readonly<GcRetention> = Object.freeze({
  exitedWorkloadMinutes: 0, orphanSidecarMisses: 2, failedBuildTempHours: 24, unusedNetworks: true,
});

/**
 * The retention fields every runtime with GC adds to its `settingsSchema` (the runtime settings record:
 * Settings → Runtimes renders them, the kernel validates writes). Keys are `gc.*`-free plain names so the
 * existing field model takes them; `retentionOf(settings)` reads them back with the defaults.
 */
export const GC_RETENTION_FIELDS = Object.freeze({
  gcExitedWorkloadMinutes: { type: 'integer', title: 'GC: exited workloads kept (minutes)', minimum: 0, maximum: 525600, default: GC_RETENTION_DEFAULTS.exitedWorkloadMinutes },
  gcOrphanSidecarMisses: { type: 'integer', title: 'GC: reconcile misses before an orphaned sidecar is collected', minimum: 1, maximum: 100, default: GC_RETENTION_DEFAULTS.orphanSidecarMisses },
  gcFailedBuildTempHours: { type: 'integer', title: 'GC: failed build temps kept (hours)', minimum: 0, maximum: 8760, default: GC_RETENTION_DEFAULTS.failedBuildTempHours },
  gcUnusedNetworks: { type: 'boolean', title: 'GC: collect unused instance networks', default: GC_RETENTION_DEFAULTS.unusedNetworks },
} as const);

/** The retention from a runtime's validated settings (missing or invalid fields: the default; never a guess). */
export function retentionOf(settings: Readonly<Record<string, unknown>> | null | undefined): GcRetention {
  const s = settings ?? {};
  const int = (k: string, d: number, min: number) => (Number.isInteger(s[k]) && (s[k] as number) >= min ? s[k] as number : d);
  return {
    exitedWorkloadMinutes: int('gcExitedWorkloadMinutes', GC_RETENTION_DEFAULTS.exitedWorkloadMinutes, 0),
    orphanSidecarMisses: int('gcOrphanSidecarMisses', GC_RETENTION_DEFAULTS.orphanSidecarMisses, 1),
    failedBuildTempHours: int('gcFailedBuildTempHours', GC_RETENTION_DEFAULTS.failedBuildTempHours, 0),
    unusedNetworks: typeof s['gcUnusedNetworks'] === 'boolean' ? s['gcUnusedNetworks'] as boolean : GC_RETENTION_DEFAULTS.unusedNetworks,
  };
}

/** One GC run: the plan's requirements plus, for an owner-approved manual run, the exact plan it approved. */
export interface GcRunRequest extends GcRequired {
  cause: GcCause;
  /** A manual run applies only the plan the owner saw: a changed state refuses (`runtime-gc-plan-changed`). */
  planId?: string;
}

/** The outcome of one item (each deletion is audited with it: identity, classification, cause, result). */
export type GcItemResult = 'deleted' | 'gone' | 'kept' | 'failed';

export interface GcResultItem extends GcPlanItem {
  /** Always `owned`: nothing else is ever in a GC plan. */
  classification: 'owned';
  cause: GcCause;
  result: GcItemResult;
  /** Why it was kept after revalidation (no longer owned, running again, …) or why the delete failed. */
  detail?: string;
}

export interface GcResult {
  planId: string;
  runtime: string;
  systemId: string;
  guard: OwnershipGuardState;
  cause: GcCause;
  items: GcResultItem[];
  /** Nothing was deleted because the run was refused (guard not ok, plan changed, another run in progress). */
  refused?: { code: string; message: string };
}

/**
 * The stable future permission ids of the D121 owner operations (D124): documented independent of the CLI;
 * in alpha each resolves to the owner's authorization through the one kernel boundary (`ownerAction`), with
 * fresh authentication as a separate requirement.
 */
export const RUNTIME_OWNERSHIP_PERMISSIONS = Object.freeze({
  adopt: 'runtime.ownership.adopt',
  gc: 'runtime.gc.run',
  migrationAccept: 'runtime.migration.accept',
} as const);

// ─── D-4 migration acceptance (O11, OQ-11 (a), OQ-13 (a)) ─────────────────────
//
// The switch job (os/release/migrate-d121.mjs) writes its journal mirror and the acceptance report onto the
// new data volume; the owner accepts EXACTLY that report through the kernel (permission
// `runtime.migration.accept`, fresh authentication, one decision per ambiguous resource); the runtime writes
// the acceptance record the job's `finalize` requires. Never inferred from a green report.

/** The owner's per-item decision on an ambiguous resource nothing references (OQ-13 (a)). */
export const AMBIGUOUS_DECISIONS = Object.freeze(['adopt', 'manual-removal'] as const);
export type AmbiguousDecision = typeof AMBIGUOUS_DECISIONS[number];

export interface RuntimeMigrationCheck { id: string; ok: boolean; detail: string }

/** The acceptance report (completion, integrity, ownership, readiness, rollback availability + ambiguous items). */
export interface RuntimeMigrationReport {
  v: 1;
  journalId: string;
  planDigest: string;
  inventoryId: string;
  systemId: string;
  release: string;
  generatedAt: string;
  checks: RuntimeMigrationCheck[];
  ok: boolean;
  ambiguous: Array<{ ref: string; name: string; kind: RuntimeResourceKind; reason: string; why: string; state?: string; decisions: AmbiguousDecision[] }>;
  /**
   * What ran before the switch and is not back, counted at `countedAt` when the report was made (absent in older reports).
   * `owners`: the users who had an instance and have none now. `undetermined`: something runs, not confirmed as started.
   */
  countedAt?: string;
  notRunning?: Array<{ app: string; have: number; want: number; owners?: string[] }>;
  undetermined?: Array<{ app: string; have: number; want: number; owners?: string[]; unsure: number }>;
  /** The old installation left no readable record of its running PRoot apps. */
  prootUnknown?: boolean;
  notRecreated?: Array<{ id: string; name: string; reason: string }>;
  /** `runtimeOwnershipDigest` of every other field: what the owner's approval binds. */
  reportDigest: string;
}

export interface RuntimeMigrationAcceptance {
  v: 1;
  journalId: string;
  planDigest: string;
  reportDigest: string;
  acceptedAt: string;
  /** The real actor (D124), from the kernel's owner boundary. */
  actor: string;
  permission: string;
  decisions: Record<string, AmbiguousDecision>;
}

export interface RuntimeMigrationStatus {
  journalId: string;
  /** The switch journal's state as mirrored (`applied`, `failed`, `rolled-back`, `finalized`, …). */
  state: string;
  planDigest: string;
  steps: string[];
  report: RuntimeMigrationReport | null;
  acceptance: RuntimeMigrationAcceptance | null;
}

export interface RuntimeMigrationAcceptRequest {
  journalId: string;
  reportDigest: string;
  decisions: Record<string, AmbiguousDecision>;
  actor: string;
}

export const RUNTIME_MIGRATION_AUDIT = Object.freeze({
  accepted: 'runtime.migration.accepted',
  decision: 'runtime.migration.ambiguous-decision',
} as const);

/** The audit actions of runtime GC (kernel-written from `GcResult`). */
export const RUNTIME_GC_AUDIT = Object.freeze({
  deleted: 'runtime.gc.deleted',
  failed: 'runtime.gc.failed',
  run: 'runtime.gc.run',
} as const);

export interface GcPlanItem {
  ref: string;
  name: string;
  kind: RuntimeResourceKind;
  logical?: string;
  reason: string;
}

export interface GcPlan {
  planId: string;
  runtime: string;
  systemId: string;
  guard: OwnershipGuardState;
  /** Owned, unreferenced, non-persistent: what `gc` would delete (dry run = apply set). */
  items: GcPlanItem[];
  /** Owned but kept, with why (active, required, persistent data, …). */
  protected: GcPlanItem[];
  /** Never collected: foreign and ambiguous counts. */
  skipped: { foreign: number; ambiguous: number };
}

/**
 * The D-4 claim inventory (stage 1; PLAN §4.4 L1/A1, OQ-13): one read of the runtime giving the
 * classification, the legacy claim plan (what would be adopted, with evidence), the ambiguous
 * resources no state of this installation references (never touched; listed with identity,
 * evidence and reason for the owner's per-item decision) and the GC dry run (what GC would delete
 * and why). Read-only. `inventoryId` binds the A1 approval to exactly this inventory.
 */
export interface LegacyInventory {
  v: 1;
  inventoryId: string;
  runtime: string;
  systemId: string;
  scope?: string;
  /** Where the evidence came from: the running kernel's records, or persisted state read offline. */
  basis: 'kernel' | 'offline';
  guard: OwnershipGuard;
  counts: Record<OwnershipClass, number>;
  /** The `adopt --legacy` plan: its adoptable items are the claim. */
  claim: AdoptPlan;
  /** Ambiguous resources without evidence (OQ-13): never touched, decided per item by the owner. */
  unreferenced: Array<{ ref: string; name: string; kind: RuntimeResourceKind; reason: OwnershipReason; state?: string; why: string }>;
  /** This installation's resources (labelled with its systemId): untouched by the claim. */
  owned: Array<{ ref: string; name: string; kind: RuntimeResourceKind; logical?: string; state?: string }>;
  /** Scope collisions (OQ-3): while any exists nothing is adopted. */
  collisions: OwnershipCollision[];
  /** Foreign resources: informational (D-5), never touched. */
  foreign: Array<{ ref: string; name: string; kind: RuntimeResourceKind; systemId?: string; state?: string }>;
  gc: GcPlan;
  /** The evidence the plan was computed from (counts per source, for the report). */
  evidence: { instances: number; users: number; sources: Record<string, number> };
}

export interface InventoryRequest {
  evidence: AdoptEvidence;
  required: GcRequired;
  basis: LegacyInventory['basis'];
}

/**
 * The ownership group (feature-less, like `diagnostics`): read-only in this
 * release. Mutating mechanics (adopt apply, gc apply) join with the 8.O
 * conversion; until then a runtime omits them and callers refuse with
 * `feature-unsupported`.
 */
export interface RuntimeOwnership {
  report(): Promise<RuntimeOwnershipReport>;
  adoptPreview(req: AdoptPreviewRequest): Promise<AdoptPlan>;
  gcPlan(required: GcRequired): Promise<GcPlan>;
  /**
   * Collects the plan's items (D-10): revalidates each one's ownership and eligibility immediately before
   * deleting it by its exact id; idempotent (an already gone item is `gone`); one run at a time per runtime.
   * Absent: the runtime collects nothing (callers refuse with `feature-unsupported`).
   */
  gc?(req: GcRunRequest): Promise<GcResult>;
  /** The D-4 claim inventory from one read of the runtime (read-only). Absent: the caller composes it. */
  inventory?(req: InventoryRequest): Promise<LegacyInventory>;
  /**
   * D121 O4 (D-7): check the runtime's duplicate-identity / conflicting-installation guard again now and record
   * the verdict (the lifecycle calls it on every reconcile tick; the runtime's `init()` runs the first check).
   * Null when the check could not run (the last verified state stands). Absent: the runtime has no guard state.
   */
  revalidate?(): Promise<OwnershipGuard | null>;
  /** D-4 switch journals found on this installation's data (with their report and acceptance), read-only. */
  migrations?(): Promise<RuntimeMigrationStatus[]>;
  /**
   * The owner's explicit acceptance of exactly one report (O11, OQ-11 (a)): refused unless the journal is
   * applied, the report digest is the one given and recomputes, every check passed, the guard is ok and every
   * ambiguous item has a decision. Idempotent for the same report. The caller authorizes (D124) and audits.
   */
  acceptMigration?(req: RuntimeMigrationAcceptRequest): Promise<RuntimeMigrationAcceptance>;
}

/** A stable digest of plain data (sorted keys): plan ids. */
export function runtimeOwnershipDigest(value: unknown): string {
  const canon = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(canon);
    if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])]));
    return v;
  };
  return createHash('sha256').update(JSON.stringify(canon(value))).digest('hex').slice(0, 32);
}

/** Tally a resource list by class. */
export function countByClass(resources: readonly Pick<OwnershipResource, 'class'>[]): Record<OwnershipClass, number> {
  const out: Record<OwnershipClass, number> = { owned: 0, foreign: 0, ambiguous: 0 };
  for (const r of resources) out[r.class]++;
  return out;
}

// ─── The kernel's side of a GC run ───────────────────────────────────────────
//
// WHEN and WITH WHAT, never HOW: the kernel triggers a run at a lifecycle boundary (OQ-2 (a): reconcile,
// uninstall, a failed build, an accepted update; or the owner's manual run), declares what is required,
// takes the retention from the runtime's settings (`retentionOf`) and audits every item of each runtime's
// result (identity, classification, cause, result). Discovery, physical resolution, eligibility and deletion
// are each runtime's own `gc`. No engine specifics here, no second GC framework.

/** The audit port (the composition's): one entry per collected or failed item, plus one per run. */
export type GcAudit = (action: string, outcome: 'ok' | 'failed', detail: Record<string, unknown>) => void | Promise<void>;

export interface GcRunDeps {
  /** The registered runtime modules (structural: their id and ownership group). */
  modules: () => ReadonlyArray<{ descriptor: { id: string }; ownership?: Pick<RuntimeOwnership, 'gc'> }>;
  /** A module's validated settings (the runtime settings record): the retention source. */
  settingsOf: (runtimeId: string) => Readonly<Record<string, unknown>> | null;
  audit?: GcAudit;
  log?: (line: string) => void;
}

/**
 * One GC run over every runtime that has a `gc` (or only `runtime`). Never throws for a runtime's
 * failure: it is reported as that runtime's refusal, nothing else is affected.
 */
export async function runRuntimeGc(
  deps: GcRunDeps, req: GcRequired & { cause: GcCause; runtime?: string; planId?: string },
): Promise<GcResult[]> {
  const out: GcResult[] = [];
  for (const m of deps.modules()) {
    const gc = m.ownership?.gc;
    if (!gc || (req.runtime !== undefined && m.descriptor.id !== req.runtime)) continue;
    const { runtime: _r, ...rest } = req;
    let r: GcResult;
    try {
      r = await gc({ ...rest, retention: req.retention ?? retentionOf(deps.settingsOf(m.descriptor.id)) });
    } catch (err) {
      deps.log?.(`[runtimes] gc on ${m.descriptor.id} failed: ${(err as Error).message}`);
      r = { planId: '', runtime: m.descriptor.id, systemId: '', guard: 'ok', cause: req.cause, items: [], refused: { code: 'runtime-unavailable', message: `runtime ${m.descriptor.id} could not run its GC` } };
    }
    for (const i of r.items) {
      if (i.result !== 'deleted' && i.result !== 'failed') continue;
      await deps.audit?.(i.result === 'deleted' ? RUNTIME_GC_AUDIT.deleted : RUNTIME_GC_AUDIT.failed, i.result === 'deleted' ? 'ok' : 'failed', {
        runtime: r.runtime, ref: i.ref, name: i.name, kind: i.kind, ...(i.logical ? { logical: i.logical } : {}),
        classification: i.classification, cause: i.cause, reason: i.reason, result: i.result, ...(i.detail ? { detail: i.detail } : {}), planId: r.planId,
      });
    }
    const deleted = r.items.filter((i) => i.result === 'deleted').length;
    if (deleted || r.refused || r.items.some((i) => i.result === 'failed') || req.cause === 'manual') {
      await deps.audit?.(RUNTIME_GC_AUDIT.run, r.refused ? 'failed' : 'ok', {
        runtime: r.runtime, cause: req.cause, planId: r.planId, guard: r.guard, deleted,
        kept: r.items.filter((i) => i.result === 'kept').length, gone: r.items.filter((i) => i.result === 'gone').length,
        failed: r.items.filter((i) => i.result === 'failed').length, ...(r.refused ? { refused: r.refused.code } : {}),
      });
    }
    out.push(r);
  }
  return out;
}
