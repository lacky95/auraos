/**
 * ASI, the Aura System Interface (D141): the platform contract between the
 * kernel and a provider that integrates the host operating system, as data.
 *
 * A contract leaf (D97 `contract-leaf`): it imports only types, so the kernel,
 * a test mock and later an out-of-process provider all implement the same
 * shapes. Every shape is plain, JSON-serializable data; every refusal is the
 * one D105 error body (`AuraErrorBody`) with a closed `asi-*` code.
 *
 * Canonical and OS-neutral: no term of a particular operating system, desktop
 * stack or application appears here (dep-check `contract-os-neutral`). A
 * provider maps its platform onto these fields in its own code, outside the
 * kernel, behind `AsiProvider`.
 *
 * Domain boundary (D141, naming guideline: three letters for fundamental
 * domains, four for specialized interfaces, never a hierarchy): ASI covers
 * the host's own system, network and storage functions, kept separate from
 * ADI (data resources, D140) and ARI (application execution and workload
 * networking). Where exactly host network and host storage end and ADI/ARI
 * begin is an open owner question (ASI-Q4): their capabilities are reserved
 * here, always `unavailable`, never executable. Desktop presentation is
 * ANDI's (an optional Shell-facing contract outside core). Release install,
 * activation and recovery stay on the updater path (D80), which must work
 * while the kernel is down; ASI never executes them.
 *
 * Discovery is never authorization: `describe` says what exists and in which
 * state; a call is authorized by the existing Authorizer (`AsiService`), and
 * an unknown, unavailable or conditional capability fails closed.
 */
import type { AuraErrorBody, ErrorCategory } from '../errors/contracts.js';

/** The contract major this kernel implements. A provider declaring a newer one is refused (`refuseUnknownMajor('asi', …)`). */
export const ASI_VERSION = 1;

/** The interface name carried by every request and description. */
export const ASI_INTERFACE = 'asi';

/** A capability id: `<area>.<name>`, lower-case. */
export const ASI_CAPABILITY_ID = /^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$/;

/**
 * A capability's state in a `describe` snapshot. The vocabulary of ARI's
 * feature support (`supported | conditional | unsupported`), named for
 * availability: `conditional` holds only under its `prerequisites`.
 * A snapshot only: the refusal of the actual call is authoritative.
 */
export const ASI_AVAILABILITIES = ['available', 'unavailable', 'conditional'] as const;
export type AsiAvailability = (typeof ASI_AVAILABILITIES)[number];

/** Why a capability is not `available` (machine-readable; the message is for humans). */
export const ASI_UNAVAILABLE_REASONS = [
  /** no provider is installed for it (the default provider's answer) */
  'no-provider',
  /** the provider knows the capability but has no implementation on this host */
  'not-implemented',
  /** the host service it needs is missing or not running */
  'backend-unavailable',
  /** the hardware it acts on is not present */
  'hardware-absent',
  /** transient; try again later */
  'temporarily-unavailable',
  /** a security option of the registry keeps it off */
  'disabled-by-policy',
  /** declared by the contract, not part of this release: always unavailable, never executable */
  'reserved',
] as const;
export type AsiUnavailableReason = (typeof ASI_UNAVAILABLE_REASONS)[number];

/** `read` observes; `control` changes host state. ASI 1 executes no `control` capability: every one is reserved (system-changing operations are not in the Alpha). */
export type AsiAccess = 'read' | 'control';

/** Whose resources a capability is about: the whole host, or the calling user's share of it. */
export type AsiScope = 'system' | 'user';

/** One entry of the capability catalogue: what the contract defines. */
export interface AsiCapabilityDefinition {
  id: string;
  /** The capability's own schema version (its params and result). */
  version: number;
  access: AsiAccess;
  scope: AsiScope;
  /** The ASI major that introduced it. */
  since: number;
  title: string;
  /**
   * Declared, not part of this release: always `unavailable` (`reserved`)
   * whatever a provider reports, and refused on call (`asi-capability-reserved`).
   */
  reserved?: true;
}

/**
 * The catalogue: every capability ASI defines. A provider may describe only
 * these; anything else is dropped from its description and refused on call.
 * Kept to what the Alpha needs to prove the contract: one read capability
 * (unavailable without a provider) and reserved entries for the host domains
 * D141 names (system control, host network, host storage), never executable.
 */
export const ASI_CAPABILITIES: readonly AsiCapabilityDefinition[] = Object.freeze([
  Object.freeze({ id: 'system.info', version: 1, access: 'read', scope: 'system', since: 1, title: 'Host system information' } as const),
  Object.freeze({ id: 'system.power', version: 1, access: 'control', scope: 'system', since: 1, title: 'Host power state', reserved: true } as const),
  Object.freeze({ id: 'host-network.status', version: 1, access: 'read', scope: 'system', since: 1, title: 'Host network status', reserved: true } as const),
  Object.freeze({ id: 'host-storage.status', version: 1, access: 'read', scope: 'system', since: 1, title: 'Host storage status', reserved: true } as const),
]);

/** The host-system instance a provider serves. `id` is opaque and stable, and reveals no raw machine identifier. */
export interface AsiTarget {
  kind: 'host';
  id: string;
  label?: string;
}

/** What a provider declares about itself. */
export interface AsiProviderDescriptor {
  /** Stable provider id (`ASI_PROVIDER_ID`). */
  id: string;
  /** The provider's own version (semver). */
  version: string;
  /** The ASI major it implements. */
  asi: number;
  title: string;
}

/** A provider id: reverse-domain or dotted, lower-case. */
export const ASI_PROVIDER_ID = /^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$/;

/** One capability in a `describe` answer. */
export interface AsiCapabilityState {
  id: string;
  version: number;
  access: AsiAccess;
  scope: AsiScope;
  availability: AsiAvailability;
  /** Present exactly when `availability` is not `available`. */
  reason?: AsiUnavailableReason;
  /** `conditional` only: what it holds under (opaque ids). */
  prerequisites?: string[];
}

/** A `describe` answer: the provider, its target, and every catalogue capability's state. */
export interface AsiDescription {
  interface: typeof ASI_INTERFACE;
  version: number;
  provider: AsiProviderDescriptor;
  target: AsiTarget;
  capabilities: AsiCapabilityState[];
}

/** A call, as a client sends it. */
export interface AsiRequest {
  interface: typeof ASI_INTERFACE;
  version: number;
  capability: string;
  /** `AsiTarget.id`. */
  target: string;
  params?: Record<string, unknown>;
}

/** The result of `system.info` (OS-neutral; every field may be `''` when unknown). */
export interface AsiSystemInfo {
  /** A broad family, e.g. `unix-like`, as the provider maps it. */
  osFamily: string;
  osName: string;
  osVersion: string;
  architecture: string;
  /** Optional: the kernel the provider reports, when it has one. */
  kernelVersion?: string;
}

/**
 * dep-check:ports AsiProvider
 * What the kernel calls. A provider answers only for capabilities it
 * describes as `available`; the kernel (`AsiService`) checks the catalogue,
 * the caller's authorization and the availability before `invoke`.
 */
export interface AsiProvider {
  readonly descriptor: AsiProviderDescriptor;
  describe(): Promise<Omit<AsiDescription, 'interface' | 'version' | 'provider'>>;
  invoke(request: AsiRequest): Promise<unknown>;
}

/** Every refusal code of ASI (D105 `error`). */
export type AsiErrorCode =
  | 'asi-capability-unknown' | 'asi-capability-reserved' | 'asi-capability-unavailable' | 'asi-capability-conditional' | 'asi-control-not-available'
  | 'asi-not-authorized' | 'asi-unsupported-version' | 'asi-invalid-request' | 'asi-target-unknown'
  | 'asi-provider-failed' | 'asi-provider-not-allowed';

/** The one table from an ASI code to its D105 category (a `Record`: exhaustive at compile time). */
export const ASI_CATEGORY_OF_CODE: Readonly<Record<AsiErrorCode, ErrorCategory>> = Object.freeze({
  'asi-capability-unknown': 'unsupported-operation',
  'asi-capability-reserved': 'unsupported-operation',
  'asi-capability-unavailable': 'unavailable',
  'asi-capability-conditional': 'unavailable',
  'asi-control-not-available': 'not-grantable',
  'asi-not-authorized': 'permission-denied',
  'asi-unsupported-version': 'unsupported-operation',
  'asi-invalid-request': 'invalid-request',
  'asi-target-unknown': 'not-found',
  'asi-provider-failed': 'unavailable',
  'asi-provider-not-allowed': 'not-grantable',
});

/** The HTTP status a boundary answers each code with. */
export const ASI_STATUS_OF_CODE: Readonly<Record<AsiErrorCode, number>> = Object.freeze({
  'asi-capability-unknown': 404,
  'asi-capability-reserved': 501,
  'asi-capability-unavailable': 503,
  'asi-capability-conditional': 503,
  'asi-control-not-available': 403,
  'asi-not-authorized': 403,
  'asi-unsupported-version': 422,
  'asi-invalid-request': 400,
  'asi-target-unknown': 404,
  'asi-provider-failed': 502,
  'asi-provider-not-allowed': 403,
});

/** An ASI refusal as the one D105 body. */
export function asiErrorBody(code: AsiErrorCode, message: string, extra: Partial<AuraErrorBody> = {}): AuraErrorBody {
  return { ...extra, error: code, message, category: extra.category ?? ASI_CATEGORY_OF_CODE[code] };
}

/**
 * The action the Authorizer decides for a capability. ASI 1 has no app or
 * API-key permission: the action is in the `admin.` namespace, which the
 * Authorizer grants to no principal but the in-process system, so only the
 * kernel itself (or an owner route that has already decided the owner level)
 * reaches a provider. An app-facing permission is a later owner security
 * decision (registry `asi-provider`), never a provider's choice.
 */
export function asiAction(capability: string): string {
  return `admin.asi.${capability}`;
}

/** The catalogue entry of `id`, or undefined. */
export function asiCapability(id: string): AsiCapabilityDefinition | undefined {
  return ASI_CAPABILITIES.find((c) => c.id === id);
}

/** Problems with a provider's descriptor (empty: valid). */
export function asiDescriptorProblems(d: unknown): string[] {
  const p: string[] = [];
  const o = d as Partial<AsiProviderDescriptor> | null;
  if (!o || typeof o !== 'object') return ['descriptor: not an object'];
  if (typeof o.id !== 'string' || !ASI_PROVIDER_ID.test(o.id)) p.push('descriptor.id: a dotted lower-case id');
  if (typeof o.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(o.version)) p.push('descriptor.version: semver');
  if (!Number.isInteger(o.asi) || (o.asi as number) < 1) p.push('descriptor.asi: a positive integer');
  if (typeof o.title !== 'string' || !o.title) p.push('descriptor.title: a non-empty string');
  return p;
}

/** Problems with one capability state against the catalogue (empty: valid). */
export function asiCapabilityStateProblems(s: unknown): string[] {
  const o = s as Partial<AsiCapabilityState> | null;
  if (!o || typeof o !== 'object') return ['capability: not an object'];
  const def = typeof o.id === 'string' ? asiCapability(o.id) : undefined;
  if (!def) return [`capability ${String(o.id)}: not in the ASI catalogue`];
  const p: string[] = [];
  if (o.version !== def.version) p.push(`${def.id}.version: ${def.version}`);
  if (o.access !== def.access) p.push(`${def.id}.access: ${def.access} (a provider cannot change it)`);
  if (o.scope !== def.scope) p.push(`${def.id}.scope: ${def.scope} (a provider cannot change it)`);
  if (!ASI_AVAILABILITIES.includes(o.availability as AsiAvailability)) p.push(`${def.id}.availability: one of ${ASI_AVAILABILITIES.join(', ')}`);
  if (o.availability === 'available' && o.reason !== undefined) p.push(`${def.id}.reason: only when not available`);
  if (o.availability !== 'available' && !ASI_UNAVAILABLE_REASONS.includes(o.reason as AsiUnavailableReason)) p.push(`${def.id}.reason: one of ${ASI_UNAVAILABLE_REASONS.join(', ')}`);
  if (def.reserved && (o.availability !== 'unavailable' || o.reason !== 'reserved')) p.push(`${def.id}: reserved, always unavailable (reason reserved)`);
  if (o.prerequisites !== undefined && (o.availability !== 'conditional' || !Array.isArray(o.prerequisites) || o.prerequisites.some((x) => typeof x !== 'string'))) {
    p.push(`${def.id}.prerequisites: a string list, only when conditional`);
  }
  return p;
}

/** The state of a capability nobody provides: unavailable, `no-provider` (`reserved` for a reserved one). */
export function asiUnavailableState(def: AsiCapabilityDefinition, reason: AsiUnavailableReason = 'no-provider'): AsiCapabilityState {
  return { id: def.id, version: def.version, access: def.access, scope: def.scope, availability: 'unavailable', reason: def.reserved ? 'reserved' : reason };
}

/** Problems with a request (empty: valid). */
export function asiRequestProblems(r: unknown): string[] {
  const o = r as Partial<AsiRequest> | null;
  if (!o || typeof o !== 'object') return ['request: not an object'];
  const p: string[] = [];
  if (o.interface !== ASI_INTERFACE) p.push(`interface: '${ASI_INTERFACE}'`);
  if (!Number.isInteger(o.version) || (o.version as number) < 1) p.push('version: a positive integer');
  if (typeof o.capability !== 'string' || !ASI_CAPABILITY_ID.test(o.capability)) p.push('capability: <area>.<name>');
  if (typeof o.target !== 'string' || !o.target) p.push('target: the target id');
  if (o.params !== undefined && (typeof o.params !== 'object' || o.params === null || Array.isArray(o.params))) p.push('params: an object');
  return p;
}
