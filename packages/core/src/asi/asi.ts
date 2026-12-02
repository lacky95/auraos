/**
 * ASI, the Aura System Interface: the contract between a client (the Web
 * Shell, a CLI, another system) and a provider that integrates one operating
 * system instance (for example the Linux System Connector of Aura Native), as
 * data.
 *
 * Scope: operating-system integration independent of any graphical desktop
 * (system information, hardware, network, audio devices, power, services,
 * updates). It never covers application execution (ARI) or desktop
 * presentation (ADI); an ASI permission grants neither. A provider must work
 * headless: no compositor, browser engine or graphical session.
 *
 * A system-service contract (sector `platform-services`), not kernel code,
 * and a declared contract leaf (D97 `contract-leaf`): it imports nothing at
 * runtime. Every shape is plain, JSON-serializable data; every refusal
 * carries a stable `code` and a `category`. Clients read codes, never message
 * text.
 *
 * Transport-neutral: in-process, a local socket or a remote connector carry
 * the same shapes. Version 1 is deliberately read-only: `describe` and
 * `os.info`.
 *
 * Capability support never implies authorization. Every operation except
 * `describe` names its target (one operating-system instance); a provider
 * refuses a target it does not serve. Reaching a provider from a remote
 * AuraOS is never by itself permission to act on the local system.
 */

/** The contract major. A request for another version is refused with `unsupported-version`. */
export const ASI_VERSION = 1;

/** The interface name carried by every request and response. */
export const ASI_INTERFACE = 'asi';

/** Operations of ASI 1. */
export const ASI_OPERATIONS = ['describe', 'os.info'] as const;
export type AsiOperation = (typeof ASI_OPERATIONS)[number];

/** Capability keys of ASI 1, in display order: every operation except `describe`. */
export const ASI_CAPABILITY_KEYS = ['os.info'] as const;
export type AsiCapability = (typeof ASI_CAPABILITY_KEYS)[number];

export type AsiSupport = 'supported' | 'unsupported';

/** A request, as sent by a client. `target` is required for every operation except `describe`. */
export interface AsiRequest {
  interface: typeof ASI_INTERFACE;
  version: number;
  operation: AsiOperation;
  target?: string;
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

/** Response to `describe`. */
export interface AsiDescribe {
  interface: typeof ASI_INTERFACE;
  version: number;
  provider: AsiProvider;
  capabilities: Record<AsiCapability, AsiSupport>;
  target: AsiTarget;
}

/** Response to `os.info`: non-sensitive facts about the operating system instance. */
export interface AsiOsInfo {
  target: AsiTarget;
  prettyName: string;
  kernelName: string;
  kernelRelease: string;
  hostname: string;
  /** e.g. `vm`, `laptop`, `desktop`; empty when unknown. */
  chassis: string;
}

export type AsiRefusalCode =
  | 'unauthorized-caller' | 'unknown-target' | 'unsupported-version' | 'unsupported-interface'
  | 'unsupported-operation' | 'provider-unavailable' | 'invalid-request';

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

/**
 * The refusal a well-behaved provider gives a request before it looks at the
 * target, or null when the request is well formed for ASI 1.
 */
export function asiRequestRefusal(value: unknown): AsiRefusal | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return asiRefusal('invalid-request', 'request must be an object');
  const r = value as Record<string, unknown>;
  if (r.interface !== ASI_INTERFACE) return asiRefusal('unsupported-interface', `interface must be ${JSON.stringify(ASI_INTERFACE)}`);
  if (!Number.isInteger(r.version)) return asiRefusal('invalid-request', 'version must be an integer');
  if (r.version !== ASI_VERSION) return asiRefusal('unsupported-version', `ASI ${String(r.version)} is not supported (this contract is ASI ${ASI_VERSION})`);
  if (typeof r.operation !== 'string') return asiRefusal('invalid-request', 'operation must be a string');
  if (!(ASI_OPERATIONS as readonly string[]).includes(r.operation)) return asiRefusal('unsupported-operation', `ASI has no operation ${JSON.stringify(r.operation)}`);
  if (r.target !== undefined && typeof r.target !== 'string') return asiRefusal('invalid-request', 'target must be a string');
  if (r.operation !== 'describe' && !r.target) return asiRefusal('invalid-request', `${r.operation} needs a target`);
  return null;
}

/** A `describe` response checked for shape, or null when it is not one. */
export function asAsiDescribe(value: unknown): AsiDescribe | null {
  if (!value || typeof value !== 'object') return null;
  const d = value as Partial<AsiDescribe>;
  if (d.interface !== ASI_INTERFACE || typeof d.version !== 'number') return null;
  const p = d.provider, t = d.target, c = d.capabilities;
  if (!p || typeof p.id !== 'string' || typeof p.version !== 'string' || typeof p.title !== 'string') return null;
  if (!t || typeof t.id !== 'string' || t.kind !== 'os-instance' || typeof t.label !== 'string') return null;
  if (!c || typeof c !== 'object') return null;
  for (const key of ASI_CAPABILITY_KEYS) {
    if (c[key] !== 'supported' && c[key] !== 'unsupported') return null;
  }
  return d as AsiDescribe;
}

/** A refusal received from a provider, checked for shape, or null. */
export function asAsiRefusal(value: unknown): AsiRefusal | null {
  if (!value || typeof value !== 'object') return null;
  const r = value as Partial<AsiRefusal>;
  if (typeof r.code !== 'string' || !(r.code in ASI_CATEGORY_OF_CODE)) return null;
  return { code: r.code, category: ASI_CATEGORY_OF_CODE[r.code], message: typeof r.message === 'string' ? r.message : '' };
}
