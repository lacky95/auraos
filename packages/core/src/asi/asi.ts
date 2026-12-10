/**
 * ASI, the Aura System Interface: the contract between a client (the Web
 * Shell, a CLI, another system) and a provider that integrates one operating
 * system instance (for example the Linux System Connector of Aura Native), as
 * data.
 *
 * Scope: operating-system integration independent of any graphical desktop
 * (system information, hardware, network, audio devices, power, services,
 * updates). It never covers application execution (ARI) or desktop
 * presentation (ANDI); an ASI permission grants neither. A provider must work
 * headless: no compositor, browser engine or graphical session.
 *
 * A system-service contract (sector `platform-services`), not kernel code,
 * and a declared contract leaf (D97 `contract-leaf`): it imports nothing at
 * runtime. Every shape is plain, JSON-serializable data; every refusal
 * carries a stable `code` and a `category`. Clients read codes, never message
 * text.
 *
 * Transport-neutral: in-process, a local socket or a remote connector carry
 * the same shapes. Read-only so far: `describe` and `os.info`.
 *
 * Versions (ADR 0039): a provider accepts every version from 1 up to
 * `ASI_VERSION`. Each operation is sent with a version at least the one that
 * introduced it (`ASI_OPERATION_SINCE`). ASI 2 changes only the `describe`
 * answer: a version-2 `describe` reports `modules` and per-operation
 * `operations` availability; a version-1 `describe` keeps its ASI 1 shape
 * (`capabilities`). `os.info` has the same answer at both versions; the ASI 2
 * fields are additive.
 *
 * The types list only implemented modules and operations; a catalog entry
 * nobody implements does not exist here. A provider that does not implement
 * a module leaves it out of `describe`.
 *
 * Capability support never implies authorization. `describe` says what
 * exists, never what a caller may do; the caller's permission is decided
 * outside the provider and reported as `permission-denied`. Every operation
 * except `describe` names its target (one operating-system instance); a
 * provider refuses a target it does not serve. Reaching a provider from a
 * remote AuraOS is never by itself permission to act on the local system.
 */

/** The contract major. A provider accepts every version from 1 up to this one; others are refused with `unsupported-version`. */
export const ASI_VERSION = 2;

/** The interface name carried by every request and response. */
export const ASI_INTERFACE = 'asi';

/** Operations, in display order. */
export const ASI_OPERATIONS = ['describe', 'os.info'] as const;
export type AsiOperation = (typeof ASI_OPERATIONS)[number];

/** The version that introduced each operation. A request with a lower version is refused with `unsupported-operation`. */
export const ASI_OPERATION_SINCE: Readonly<Record<AsiOperation, number>> = Object.freeze({
  'describe': 1,
  'os.info': 1,
});

/** Every operation except `describe`: the ASI 1 capability keys and the ASI 2 `operations` keys, in display order. */
export const ASI_CAPABILITY_KEYS = ['os.info'] as const;
export type AsiCapability = (typeof ASI_CAPABILITY_KEYS)[number];

/** The implemented modules, in display order. */
export const ASI_MODULES = ['os'] as const;
export type AsiModule = (typeof ASI_MODULES)[number];

/** The module each operation belongs to (`describe` belongs to none). */
export const ASI_MODULE_OF_OPERATION: Readonly<Record<AsiCapability, AsiModule>> = Object.freeze({
  'os.info': 'os',
});

/**
 * The permission a caller needs for each operation (ADR 0043): one family,
 * `asi.<module>.read` and `asi.<module>.control`, which the kernel matches by
 * pattern. Exactly these operations are reachable by apps; there is no other
 * list. `describe` names the operating-system instance (the target), so it
 * belongs to the `os` module's read permission.
 */
export const ASI_PERMISSION_OF_OPERATION: Readonly<Record<AsiOperation, string>> = Object.freeze({
  'describe': 'asi.os.read',
  'os.info': 'asi.os.read',
});

/** ASI 1: whether a provider supports an operation. */
export type AsiSupport = 'supported' | 'unsupported';

/**
 * ASI 2: the state of one implemented operation in a `describe` snapshot.
 *   available                the operation works now
 *   not-implemented          the provider knows the operation but has no implementation on this system
 *   backend-unavailable      the system service it needs (e.g. a D-Bus service) is missing or not running
 *   hardware-absent          the hardware it acts on is not present
 *   temporarily-unavailable  a transient state; try again later
 * A snapshot only: the refusal of the actual call is authoritative.
 */
export const ASI_AVAILABILITIES = ['available', 'not-implemented', 'backend-unavailable', 'hardware-absent', 'temporarily-unavailable'] as const;
export type AsiAvailability = (typeof ASI_AVAILABILITIES)[number];

/**
 * A request, as sent by a client. `target` is required for every operation
 * except `describe`. `params` carries an operation's own fields (none so far).
 */
export interface AsiRequest {
  interface: typeof ASI_INTERFACE;
  version: number;
  operation: AsiOperation;
  target?: string;
  params?: Record<string, unknown>;
}

/** What a provider declares about itself. */
export interface AsiProvider {
  /** Stable provider id, e.g. `aura-native.linux-system`. */
  id: string;
  version: string;
  title: string;
}

/**
 * The one operating-system instance a provider serves. `id` is opaque and
 * stable for that installation; a provider derives it so that it reveals no
 * raw machine identifier.
 */
export interface AsiTarget {
  id: string;
  kind: 'os-instance';
  label: string;
}

/**
 * A `describe` answer on the wire. Version 1 carries `capabilities`;
 * version 2 carries `modules` (the implemented ones) and `operations` (each
 * implemented operation's availability) instead.
 */
export interface AsiDescribeWire {
  interface: typeof ASI_INTERFACE;
  version: number;
  provider: AsiProvider;
  target: AsiTarget;
  capabilities?: Partial<Record<AsiCapability, AsiSupport>>;
  modules?: AsiModule[];
  operations?: Partial<Record<AsiCapability, AsiAvailability>>;
}

/**
 * A `describe` answer as a client reads it (`asAsiDescribe`), whichever
 * version the provider answered: both views filled in.
 */
export interface AsiDescribe {
  interface: typeof ASI_INTERFACE;
  version: number;
  provider: AsiProvider;
  target: AsiTarget;
  /** ASI 1 view: `supported` exactly when the operation is `available`. */
  capabilities: Record<AsiCapability, AsiSupport>;
  /** The implemented modules the provider reported, in contract order. */
  modules: AsiModule[];
  /** Every operation of the reported modules; one the provider left out reads `not-implemented`. */
  operations: Partial<Record<AsiCapability, AsiAvailability>>;
}

/** Answer to `os.info`: non-sensitive facts about the operating system instance. */
export interface AsiOsInfo {
  target: AsiTarget;
  prettyName: string;
  kernelName: string;
  kernelRelease: string;
  hostname: string;
  /** e.g. `vm`, `laptop`, `desktop`; empty when unknown. */
  chassis: string;
  // ASI 2 (additive). An ASI 2 provider always sends them, `''` when unknown;
  // an ASI 1 provider does not.
  /** The machine architecture as the kernel reports it, e.g. `x86_64`, `aarch64`. */
  architecture?: string;
  /** os-release `ID`, e.g. `fedora`. */
  osId?: string;
  /** os-release `VERSION_ID`, e.g. `45`. */
  osVersion?: string;
  hardwareVendor?: string;
  hardwareModel?: string;
  /** Whole seconds since the operating system booted. */
  uptimeSeconds?: number;
}

export type AsiRefusalCode =
  | 'unauthorized-caller' | 'unknown-target' | 'unsupported-version' | 'unsupported-interface'
  | 'unsupported-operation' | 'provider-unavailable' | 'invalid-request'
  // ASI 2: the availability of the called operation (each availability other
  // than `available` is also the code of a call refused in that state), and
  // the caller's permission.
  | 'not-implemented' | 'backend-unavailable' | 'hardware-absent' | 'temporarily-unavailable'
  | 'permission-denied';

/** What a client may do about a refusal. */
export type AsiErrorCategory = 'permission-denied' | 'not-found' | 'unsupported' | 'unavailable' | 'invalid';

/** The one table from a code to its category (a `Record`: exhaustive at compile time). */
export const ASI_CATEGORY_OF_CODE: Readonly<Record<AsiRefusalCode, AsiErrorCategory>> = Object.freeze({
  'unauthorized-caller': 'permission-denied',
  'unknown-target': 'not-found',
  'unsupported-version': 'unsupported',
  'unsupported-interface': 'unsupported',
  'unsupported-operation': 'unsupported',
  'provider-unavailable': 'unavailable',
  'invalid-request': 'invalid',
  'not-implemented': 'unsupported',
  'backend-unavailable': 'unavailable',
  'hardware-absent': 'unavailable',
  'temporarily-unavailable': 'unavailable',
  'permission-denied': 'permission-denied',
});

/**
 * Who emits each code. `provider`: the provider (or the native host in front
 * of it); only these appear in the conformance fixtures. `client`: the
 * client side, never a provider:
 *   provider-unavailable  no provider answered (no host bridge, a timeout);
 *   permission-denied     AuraOS refused the calling app (its permission or
 *                         its ticket, ADR 0043), before any provider saw it.
 * They differ from the provider codes they resemble: `unauthorized-caller` is
 * the host refusing the transport caller; `not-implemented` is a provider
 * without the operation, `unsupported-operation` an operation the contract or
 * the requested version does not have; `backend-unavailable` is a provider
 * that answered without its system service, `provider-unavailable` no answer.
 */
export const ASI_EMITTER_OF_CODE: Readonly<Record<AsiRefusalCode, 'provider' | 'client'>> = Object.freeze({
  'unauthorized-caller': 'provider',
  'unknown-target': 'provider',
  'unsupported-version': 'provider',
  'unsupported-interface': 'provider',
  'unsupported-operation': 'provider',
  'provider-unavailable': 'client',
  'invalid-request': 'provider',
  'not-implemented': 'provider',
  'backend-unavailable': 'provider',
  'hardware-absent': 'provider',
  'temporarily-unavailable': 'provider',
  'permission-denied': 'client',
});

/** A refusal, as data. */
export interface AsiRefusal {
  code: AsiRefusalCode;
  category: AsiErrorCategory;
  message: string;
}

export function asiRefusal(code: AsiRefusalCode, message: string): AsiRefusal {
  return { code, category: ASI_CATEGORY_OF_CODE[code], message };
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const has = (list: readonly string[], v: unknown): boolean => typeof v === 'string' && list.includes(v);

/**
 * The refusal a well-behaved provider gives a request before it looks at the
 * target, or null when the request is well formed.
 */
export function asiRequestRefusal(value: unknown): AsiRefusal | null {
  if (!isObject(value)) return asiRefusal('invalid-request', 'request must be an object');
  const r = value;
  if (r.interface !== ASI_INTERFACE) return asiRefusal('unsupported-interface', `interface must be ${JSON.stringify(ASI_INTERFACE)}`);
  if (!Number.isInteger(r.version)) return asiRefusal('invalid-request', 'version must be an integer');
  const version = r.version as number;
  if (version < 1 || version > ASI_VERSION) return asiRefusal('unsupported-version', `ASI ${String(version)} is not supported (this contract is ASI 1-${ASI_VERSION})`);
  if (typeof r.operation !== 'string') return asiRefusal('invalid-request', 'operation must be a string');
  if (!has(ASI_OPERATIONS, r.operation)) return asiRefusal('unsupported-operation', `ASI has no operation ${JSON.stringify(r.operation)}`);
  const op = r.operation as AsiOperation;
  if (ASI_OPERATION_SINCE[op] > version) return asiRefusal('unsupported-operation', `${op} needs ASI ${ASI_OPERATION_SINCE[op]}`);
  if (r.target !== undefined && typeof r.target !== 'string') return asiRefusal('invalid-request', 'target must be a string');
  if (op !== 'describe' && !r.target) return asiRefusal('invalid-request', `${op} needs a target`);
  if (r.params !== undefined && !isObject(r.params)) return asiRefusal('invalid-request', 'params must be an object');
  return null;
}

/**
 * A `describe` answer checked for shape and read into both views, or null
 * when it is not one. Unknown modules and operations (a newer provider) are
 * ignored; an unknown availability value is not accepted.
 */
export function asAsiDescribe(value: unknown): AsiDescribe | null {
  if (!isObject(value)) return null;
  const d = value as Partial<AsiDescribeWire>;
  if (d.interface !== ASI_INTERFACE || !Number.isInteger(d.version)) return null;
  const p = d.provider, t = d.target;
  if (!isObject(p) || typeof p.id !== 'string' || typeof p.version !== 'string' || typeof p.title !== 'string') return null;
  if (!isObject(t) || typeof t.id !== 'string' || t.kind !== 'os-instance' || typeof t.label !== 'string') return null;
  const base = {
    interface: ASI_INTERFACE as typeof ASI_INTERFACE, version: d.version as number,
    provider: { id: p.id, version: p.version, title: p.title },
    target: { id: t.id, kind: 'os-instance' as const, label: t.label },
  };
  const capabilities = {} as Record<AsiCapability, AsiSupport>;
  const operations: Partial<Record<AsiCapability, AsiAvailability>> = {};

  if ((d.version as number) < 2) {
    const c = d.capabilities;
    if (!isObject(c)) return null;
    for (const key of ASI_CAPABILITY_KEYS) {
      const v = c[key];
      if (v !== 'supported' && v !== 'unsupported') return null;
      capabilities[key] = v;
      operations[key] = v === 'supported' ? 'available' : 'not-implemented';
    }
    const modules = ASI_MODULES.filter((m) => ASI_CAPABILITY_KEYS.some((k) => ASI_MODULE_OF_OPERATION[k] === m && capabilities[k] === 'supported'));
    return { ...base, capabilities, modules, operations };
  }

  if (!Array.isArray(d.modules) || !isObject(d.operations)) return null;
  const ops = d.operations as Record<string, unknown>;
  for (const v of Object.values(ops)) if (!has(ASI_AVAILABILITIES, v)) return null;
  const modules = ASI_MODULES.filter((m) => (d.modules as unknown[]).includes(m));
  for (const key of ASI_CAPABILITY_KEYS) {
    const reported = modules.includes(ASI_MODULE_OF_OPERATION[key]);
    const v = reported ? (ops[key] as AsiAvailability | undefined) ?? 'not-implemented' : undefined;
    if (v) operations[key] = v;
    capabilities[key] = v === 'available' ? 'supported' : 'unsupported';
  }
  return { ...base, capabilities, modules, operations };
}

/** An `os.info` answer for `target` checked for shape, or null. ASI 2 fields of the wrong type are dropped. */
export function asAsiOsInfo(value: unknown, target: string): AsiOsInfo | null {
  if (!isObject(value)) return null;
  const v = value;
  const t = v.target;
  if (!isObject(t) || t.id !== target || t.kind !== 'os-instance' || typeof t.label !== 'string') return null;
  const str = (k: string) => (typeof v[k] === 'string' ? v[k] as string : null);
  const prettyName = str('prettyName'), kernelName = str('kernelName'), kernelRelease = str('kernelRelease');
  const hostname = str('hostname'), chassis = str('chassis');
  if (prettyName === null || kernelName === null || kernelRelease === null || hostname === null || chassis === null) return null;
  const info: AsiOsInfo = { target: { id: t.id, kind: 'os-instance', label: t.label }, prettyName, kernelName, kernelRelease, hostname, chassis };
  for (const k of ['architecture', 'osId', 'osVersion', 'hardwareVendor', 'hardwareModel'] as const) {
    const s = str(k);
    if (s !== null) info[k] = s;
  }
  const up = v.uptimeSeconds;
  if (typeof up === 'number' && Number.isInteger(up) && up >= 0) info.uptimeSeconds = up;
  return info;
}

/** A refusal received from a provider, checked for shape, or null. */
export function asAsiRefusal(value: unknown): AsiRefusal | null {
  if (!isObject(value)) return null;
  const r = value as Partial<AsiRefusal>;
  if (typeof r.code !== 'string' || !Object.prototype.hasOwnProperty.call(ASI_CATEGORY_OF_CODE, r.code)) return null;
  return { code: r.code, category: ASI_CATEGORY_OF_CODE[r.code], message: typeof r.message === 'string' ? r.message : '' };
}
