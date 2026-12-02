/**
 * ADI core: what every ADI module shares. The version, the interface name,
 * the request envelope, `describe`, refusal codes and their categories, and
 * the shape of a module's operation table. Public through `adi.ts` only (the
 * subpath `@aura/core/adi`); see `adi/AGENTS.md`.
 *
 * Imports only type declarations of the other ADI module files; nothing at
 * runtime.
 */
import type { AdiCapability, AdiOperation } from './adi.js';
import type { AdiScene } from './presentation.js';
import type { AdiAppearanceFonts, AdiAppearancePalettes, AdiColorScheme, AdiWindowControls } from './appearance.js';

/** The contract major. A provider accepts every version from 1 up to this one. */
export const ADI_VERSION = 4;

/** The interface name carried by every request and response. */
export const ADI_INTERFACE = 'adi';

/**
 * One row of a module's operation table: the operation, the version that
 * introduced it (`ADI_OPERATION_SINCE`) and the capability it needs
 * (`ADI_CAPABILITY_OF_OPERATION`, null for `describe`). `adi.ts` assembles the
 * modules' tables; adding an operation edits one module file.
 */
export interface AdiOperationRow {
  readonly operation: string;
  readonly since: number;
  readonly capability: string | null;
}

/** Operations of the core (ADI 1). */
export const ADI_CORE_OPERATIONS = [
  { operation: 'describe', since: 1, capability: null },
] as const satisfies readonly AdiOperationRow[];

export type AdiSupport = 'supported' | 'unsupported';

/**
 * A request, as sent by a client. `target` is required for every operation
 * except `describe`; the presentation operations carry their own fields
 * (`AdiApplyRequest`, `AdiCloseRequest`).
 */
export interface AdiRequest {
  interface: typeof ADI_INTERFACE;
  version: number;
  operation: AdiOperation;
  target?: string;
  scene?: AdiScene;
  id?: string;
  window?: string;
  maximized?: boolean;
  fullscreen?: boolean;
  serial?: number;
  colorScheme?: AdiColorScheme;
  palettes?: AdiAppearancePalettes;
  accent?: string;
  fonts?: AdiAppearanceFonts;
  windowControls?: AdiWindowControls;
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
  /** The highest ADI version the provider accepts. */
  version: number;
  provider: AdiProvider;
  capabilities: Record<AdiCapability, AdiSupport>;
  target: AdiTarget;
}

/** Capability keys every provider declares (those of ADI 1). */
export const ADI_REQUIRED_CAPABILITY_KEYS: readonly AdiCapability[] = ['session.info'];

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

/** A refusal received from a provider, checked for shape, or null. */
export function asAdiRefusal(value: unknown): AdiRefusal | null {
  if (!value || typeof value !== 'object') return null;
  const r = value as Partial<AdiRefusal>;
  if (typeof r.code !== 'string' || !(r.code in ADI_CATEGORY_OF_CODE)) return null;
  return { code: r.code, category: ADI_CATEGORY_OF_CODE[r.code], message: typeof r.message === 'string' ? r.message : '' };
}
