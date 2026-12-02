/**
 * ADI, the Aura Desktop Interface: the contract between a client (the Web
 * Shell) and a native desktop provider (for example the Linux Desktop
 * Connector of Aura Native), as data.
 *
 * Scope: graphical, session-oriented desktop integration (presentation,
 * surfaces, focus, displays, clipboard, notifications, graphical sessions).
 * It never covers application execution (ARI) or operating-system integration
 * (ASI); an ADI permission grants neither.
 *
 * A presentation contract outside the kernel boundary (sector
 * `presentation-contracts`), and a declared contract leaf (D97
 * `contract-leaf`): it imports nothing at runtime. Every shape is plain,
 * JSON-serializable data; every refusal carries a stable `code` and a
 * `category`. Clients read codes, never message text.
 *
 * Transport-neutral: the same shapes travel over whatever local or remote
 * transport a provider is reached by. Version 1 is deliberately read-only:
 * `describe` and `session.info`.
 *
 * Authorization is not the provider's job alone and is never implied by
 * capability support: a provider answering `supported` says what it can do,
 * not what a caller may do. Every operation except `describe` names its
 * target; a provider refuses a target it does not serve.
 */

/** The contract major. A request for another version is refused with `unsupported-version`. */
export const ADI_VERSION = 1;

/** The interface name carried by every request and response. */
export const ADI_INTERFACE = 'adi';

/** Operations of ADI 1. */
export const ADI_OPERATIONS = ['describe', 'session.info'] as const;
export type AdiOperation = (typeof ADI_OPERATIONS)[number];

/** Capability keys of ADI 1, in display order: every operation except `describe`. */
export const ADI_CAPABILITY_KEYS = ['session.info'] as const;
export type AdiCapability = (typeof ADI_CAPABILITY_KEYS)[number];

export type AdiSupport = 'supported' | 'unsupported';

/** A request, as sent by a client. `target` is required for every operation except `describe`. */
export interface AdiRequest {
  interface: typeof ADI_INTERFACE;
  version: number;
  operation: AdiOperation;
  target?: string;
}

/** What a provider declares about itself. */
export interface AdiProvider {
  /** Stable provider id, e.g. `aura-native.linux-desktop`. */
  id: string;
  /** The provider's own version. */
  version: string;
  title: string;
}

/**
 * The one desktop session a provider serves. ADI is always bound to a
 * specific graphical session; `id` is opaque to clients and stable for the
 * session's lifetime.
 */
export interface AdiTarget {
  id: string;
  kind: 'desktop-session';
  label: string;
}

/** Response to `describe`. */
export interface AdiDescribe {
  interface: typeof ADI_INTERFACE;
  version: number;
  provider: AdiProvider;
  capabilities: Record<AdiCapability, AdiSupport>;
  target: AdiTarget;
}

export interface AdiOutput {
  name: string;
  /** Pixels in the output's current mode. */
  width: number;
  height: number;
  scale: number;
}

/** Response to `session.info`: non-sensitive facts about the graphical session. */
export interface AdiSessionInfo {
  target: AdiTarget;
  /** e.g. `wayland`. */
  sessionType: string;
  seat: string;
  sessionId: string;
  outputs: AdiOutput[];
}

export type AdiRefusalCode =
  | 'unauthorized-caller' | 'unknown-target' | 'unsupported-version' | 'unsupported-interface'
  | 'unsupported-operation' | 'provider-unavailable' | 'invalid-request';

/** What a client may do about a refusal. */
export type AdiErrorCategory = 'permission-denied' | 'not-found' | 'unsupported' | 'unavailable' | 'invalid';

/** The one table from a code to its category (a `Record`: exhaustive at compile time). */
export const ADI_CATEGORY_OF_CODE: Readonly<Record<AdiRefusalCode, AdiErrorCategory>> = Object.freeze({
  'unauthorized-caller': 'permission-denied',
  'unknown-target': 'not-found',
  'unsupported-version': 'unsupported',
  'unsupported-interface': 'unsupported',
  'unsupported-operation': 'unsupported',
  'provider-unavailable': 'unavailable',
  'invalid-request': 'invalid',
});

/** A refusal, as data. */
export interface AdiRefusal {
  code: AdiRefusalCode;
  category: AdiErrorCategory;
  message: string;
}

export function adiRefusal(code: AdiRefusalCode, message: string): AdiRefusal {
  return { code, category: ADI_CATEGORY_OF_CODE[code], message };
}

/**
 * The refusal a well-behaved provider gives a request before it looks at the
 * target, or null when the request is well formed for ADI 1. Pure, so the
 * Shell, a TS provider and the conformance tests share one rule.
 */
export function adiRequestRefusal(value: unknown): AdiRefusal | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return adiRefusal('invalid-request', 'request must be an object');
  const r = value as Record<string, unknown>;
  if (r.interface !== ADI_INTERFACE) return adiRefusal('unsupported-interface', `interface must be ${JSON.stringify(ADI_INTERFACE)}`);
  if (!Number.isInteger(r.version)) return adiRefusal('invalid-request', 'version must be an integer');
  if (r.version !== ADI_VERSION) return adiRefusal('unsupported-version', `ADI ${String(r.version)} is not supported (this contract is ADI ${ADI_VERSION})`);
  if (typeof r.operation !== 'string') return adiRefusal('invalid-request', 'operation must be a string');
  if (!(ADI_OPERATIONS as readonly string[]).includes(r.operation)) return adiRefusal('unsupported-operation', `ADI has no operation ${JSON.stringify(r.operation)}`);
  if (r.target !== undefined && typeof r.target !== 'string') return adiRefusal('invalid-request', 'target must be a string');
  if (r.operation !== 'describe' && !r.target) return adiRefusal('invalid-request', `${r.operation} needs a target`);
  return null;
}

/** A `describe` response checked for shape, or null when it is not one. */
export function asAdiDescribe(value: unknown): AdiDescribe | null {
  if (!value || typeof value !== 'object') return null;
  const d = value as Partial<AdiDescribe>;
  if (d.interface !== ADI_INTERFACE || typeof d.version !== 'number') return null;
  const p = d.provider, t = d.target, c = d.capabilities;
  if (!p || typeof p.id !== 'string' || typeof p.version !== 'string' || typeof p.title !== 'string') return null;
  if (!t || typeof t.id !== 'string' || t.kind !== 'desktop-session' || typeof t.label !== 'string') return null;
  if (!c || typeof c !== 'object') return null;
  for (const key of ADI_CAPABILITY_KEYS) {
    if (c[key] !== 'supported' && c[key] !== 'unsupported') return null;
  }
  return d as AdiDescribe;
}

/** A refusal received from a provider, checked for shape, or null. */
export function asAdiRefusal(value: unknown): AdiRefusal | null {
  if (!value || typeof value !== 'object') return null;
  const r = value as Partial<AdiRefusal>;
  if (typeof r.code !== 'string' || !(r.code in ADI_CATEGORY_OF_CODE)) return null;
  return { code: r.code, category: ADI_CATEGORY_OF_CODE[r.code], message: typeof r.message === 'string' ? r.message : '' };
}
