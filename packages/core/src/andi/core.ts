/**
 * ANDI core: what every ANDI module shares. The version, the interface name,
 * the request envelope, `describe`, refusal codes and their categories, and
 * the shape of a module's operation table. Public through `andi.ts` only (the
 * subpath `@aura/core/andi`); see `andi/AGENTS.md`.
 *
 * Imports only type declarations of the other ANDI module files; nothing at
 * runtime.
 */
import type { AndiCapability, AndiOperation } from './andi.js';
import type { AndiScene } from './presentation.js';
import type { AndiAppearanceFonts, AndiAppearancePalettes, AndiColorScheme, AndiWindowControls } from './appearance.js';

/** The contract major. A provider accepts every version from 1 up to this one. */
export const ANDI_VERSION = 4;

/** The interface name carried by every request and response. */
export const ANDI_INTERFACE = 'andi';

/**
 * One row of a module's operation table: the operation, the version that
 * introduced it (`ANDI_OPERATION_SINCE`) and the capability it needs
 * (`ANDI_CAPABILITY_OF_OPERATION`, null for `describe`). `andi.ts` assembles the
 * modules' tables; adding an operation edits one module file.
 */
export interface AndiOperationRow {
  readonly operation: string;
  readonly since: number;
  readonly capability: string | null;
}

/** Operations of the core (ANDI 1). */
export const ANDI_CORE_OPERATIONS = [
  { operation: 'describe', since: 1, capability: null },
] as const satisfies readonly AndiOperationRow[];

export type AndiSupport = 'supported' | 'unsupported';

/**
 * A request, as sent by a client. `target` is required for every operation
 * except `describe`; the presentation operations carry their own fields
 * (`AndiApplyRequest`, `AndiCloseRequest`).
 */
export interface AndiRequest {
  interface: typeof ANDI_INTERFACE;
  version: number;
  operation: AndiOperation;
  target?: string;
  scene?: AndiScene;
  id?: string;
  window?: string;
  maximized?: boolean;
  fullscreen?: boolean;
  serial?: number;
  colorScheme?: AndiColorScheme;
  palettes?: AndiAppearancePalettes;
  accent?: string;
  fonts?: AndiAppearanceFonts;
  windowControls?: AndiWindowControls;
}

/** What a provider declares about itself. */
export interface AndiProvider {
  /** Stable provider id, e.g. `aura-native.linux-desktop`. */
  id: string;
  /** The provider's own version. */
  version: string;
  title: string;
}

/**
 * The one desktop session a provider serves. ANDI is always bound to a
 * specific graphical session; `id` is opaque to clients and stable for the
 * session's lifetime.
 */
export interface AndiTarget {
  id: string;
  kind: 'desktop-session';
  label: string;
}

/** Response to `describe`. */
export interface AndiDescribe {
  interface: typeof ANDI_INTERFACE;
  /** The highest ANDI version the provider accepts. */
  version: number;
  provider: AndiProvider;
  capabilities: Record<AndiCapability, AndiSupport>;
  target: AndiTarget;
}

/** Capability keys every provider declares (those of ANDI 1). */
export const ANDI_REQUIRED_CAPABILITY_KEYS: readonly AndiCapability[] = ['session.info'];

export type AndiRefusalCode =
  | 'unauthorized-caller' | 'unknown-target' | 'unsupported-version' | 'unsupported-interface'
  | 'unsupported-operation' | 'provider-unavailable' | 'invalid-request';

/** What a client may do about a refusal. */
export type AndiErrorCategory = 'permission-denied' | 'not-found' | 'unsupported' | 'unavailable' | 'invalid';

/** The one table from a code to its category (a `Record`: exhaustive at compile time). */
export const ANDI_CATEGORY_OF_CODE: Readonly<Record<AndiRefusalCode, AndiErrorCategory>> = Object.freeze({
  'unauthorized-caller': 'permission-denied',
  'unknown-target': 'not-found',
  'unsupported-version': 'unsupported',
  'unsupported-interface': 'unsupported',
  'unsupported-operation': 'unsupported',
  'provider-unavailable': 'unavailable',
  'invalid-request': 'invalid',
});

/** A refusal, as data. */
export interface AndiRefusal {
  code: AndiRefusalCode;
  category: AndiErrorCategory;
  message: string;
}

export function andiRefusal(code: AndiRefusalCode, message: string): AndiRefusal {
  return { code, category: ANDI_CATEGORY_OF_CODE[code], message };
}

/** A refusal received from a provider, checked for shape, or null. */
export function asAndiRefusal(value: unknown): AndiRefusal | null {
  if (!value || typeof value !== 'object') return null;
  const r = value as Partial<AndiRefusal>;
  if (typeof r.code !== 'string' || !(r.code in ANDI_CATEGORY_OF_CODE)) return null;
  return { code: r.code, category: ANDI_CATEGORY_OF_CODE[r.code], message: typeof r.message === 'string' ? r.message : '' };
}
