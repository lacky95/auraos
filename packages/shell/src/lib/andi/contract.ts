/**
 * ANDI, the Aura Native Desktop Interface (D141): the optional, Shell-facing
 * contract between the Shell and a native desktop host, as data.
 *
 * Specialized and optional (D141 naming guideline: four letters for a
 * specialized interface, not a hierarchy below three-letter domains). It lives
 * with its only client, the Shell, so the kernel and every headless path have
 * no dependency on it (dep-check `andi-optional`): without a native host the
 * Shell is an ordinary web page and every capability reads `unavailable`.
 *
 * Four areas, each with a versioned schema:
 *   session       the native session's state (active, locked, idle), read only;
 *   presentation  how the host shows the Shell's surface (windowed, fullscreen, hidden);
 *   input         keyboard focus handed between host and Shell;
 *   appearance    the host's appearance hints (scheme, contrast, motion, text scale), read only.
 * Ownership is unchanged: layout, theme and activities stay the Shell's (an
 * appearance hint is input the Shell may follow, never a theme); composition
 * and input routing stay the native compositor's, outside this contract.
 *
 * Canonical and OS-neutral: no term of a particular operating system, desktop
 * stack or application (dep-check `contract-os-neutral`). Imports types only.
 */
import type { AuraErrorBody, ErrorCategory } from '@aura/core';

/** The contract major this Shell implements. A provider declaring a newer one is refused (`refuseUnknownMajor('andi', …)`). */
export const ANDI_VERSION = 1;
export const ANDI_INTERFACE = 'andi';

/** The same availability vocabulary as ASI (core `asi/contract.ts`). */
export const ANDI_AVAILABILITIES = ['available', 'unavailable', 'conditional'] as const;
export type AndiAvailability = (typeof ANDI_AVAILABILITIES)[number];
export const ANDI_UNAVAILABLE_REASONS = ['no-host', 'not-implemented', 'temporarily-unavailable', 'disabled-by-policy'] as const;
export type AndiUnavailableReason = (typeof ANDI_UNAVAILABLE_REASONS)[number];

export type AndiArea = 'session' | 'presentation' | 'input' | 'appearance';
export type AndiAccess = 'read' | 'control';

export interface AndiCapabilityDefinition {
  id: string;
  area: AndiArea;
  /** The schema version of its params and result. */
  version: number;
  access: AndiAccess;
  since: number;
  title: string;
}

/** The catalogue: one capability per area. A provider may describe only these. */
export const ANDI_CAPABILITIES: readonly AndiCapabilityDefinition[] = Object.freeze([
  Object.freeze({ id: 'session.state', area: 'session', version: 1, access: 'read', since: 1, title: 'Native session state' } as const),
  Object.freeze({ id: 'presentation.surface', area: 'presentation', version: 1, access: 'control', since: 1, title: 'Shell surface presentation' } as const),
  Object.freeze({ id: 'input.focus', area: 'input', version: 1, access: 'control', since: 1, title: 'Keyboard focus hand-over' } as const),
  Object.freeze({ id: 'appearance.hints', area: 'appearance', version: 1, access: 'read', since: 1, title: 'Host appearance hints' } as const),
]);

// ── the schemas of the four areas (version 1) ───────────────────────────────

export interface AndiSessionState { state: 'active' | 'locked' | 'idle' }
export interface AndiPresentationRequest { mode: 'windowed' | 'fullscreen' | 'hidden' }
export interface AndiFocusRequest { to: 'shell' | 'host' }
export interface AndiAppearanceHints {
  colorScheme: 'light' | 'dark' | 'no-preference';
  contrast: 'normal' | 'more';
  reducedMotion: boolean;
  /** 1 = the host's default size. */
  textScale: number;
}

const oneOf = (v: unknown, xs: readonly string[]) => typeof v === 'string' && xs.includes(v);

/** Problems with a capability's params or result against its version-1 schema (empty: valid). */
export const ANDI_SCHEMAS: Readonly<Record<string, { params?: (v: unknown) => string[]; result?: (v: unknown) => string[] }>> = Object.freeze({
  'session.state': {
    result: (v) => (oneOf((v as AndiSessionState)?.state, ['active', 'locked', 'idle']) ? [] : ['state: active, locked or idle']),
  },
  'presentation.surface': {
    params: (v) => (oneOf((v as AndiPresentationRequest)?.mode, ['windowed', 'fullscreen', 'hidden']) ? [] : ['mode: windowed, fullscreen or hidden']),
  },
  'input.focus': {
    params: (v) => (oneOf((v as AndiFocusRequest)?.to, ['shell', 'host']) ? [] : ['to: shell or host']),
  },
  'appearance.hints': {
    result: (v) => {
      const o = v as Partial<AndiAppearanceHints> | null;
      const p: string[] = [];
      if (!oneOf(o?.colorScheme, ['light', 'dark', 'no-preference'])) p.push('colorScheme: light, dark or no-preference');
      if (!oneOf(o?.contrast, ['normal', 'more'])) p.push('contrast: normal or more');
      if (typeof o?.reducedMotion !== 'boolean') p.push('reducedMotion: a boolean');
      if (typeof o?.textScale !== 'number' || !(o.textScale >= 0.5 && o.textScale <= 4)) p.push('textScale: a number from 0.5 to 4');
      return p;
    },
  },
});

export interface AndiProviderDescriptor { id: string; version: string; andi: number; title: string }

export interface AndiCapabilityState {
  id: string;
  version: number;
  access: AndiAccess;
  availability: AndiAvailability;
  reason?: AndiUnavailableReason;
  prerequisites?: string[];
}

export interface AndiDescription {
  interface: typeof ANDI_INTERFACE;
  version: number;
  provider: AndiProviderDescriptor;
  capabilities: AndiCapabilityState[];
}

export interface AndiRequest {
  interface: typeof ANDI_INTERFACE;
  version: number;
  capability: string;
  params?: Record<string, unknown>;
}

/**
 * What the Shell calls. A provider answers only for capabilities it describes
 * as `available`; `andiRequest` (provider.ts) checks the catalogue, the
 * schema and the availability first.
 */
export interface AndiProvider {
  readonly descriptor: AndiProviderDescriptor;
  describe(): Promise<{ capabilities: AndiCapabilityState[] }>;
  request(request: AndiRequest): Promise<unknown>;
}

export type AndiErrorCode =
  | 'andi-capability-unknown' | 'andi-capability-unavailable' | 'andi-capability-conditional'
  | 'andi-unsupported-version' | 'andi-invalid-request' | 'andi-provider-failed' | 'andi-provider-not-allowed';

export const ANDI_CATEGORY_OF_CODE: Readonly<Record<AndiErrorCode, ErrorCategory>> = Object.freeze({
  'andi-capability-unknown': 'unsupported-operation',
  'andi-capability-unavailable': 'unavailable',
  'andi-capability-conditional': 'unavailable',
  'andi-unsupported-version': 'unsupported-operation',
  'andi-invalid-request': 'invalid-request',
  'andi-provider-failed': 'unavailable',
  'andi-provider-not-allowed': 'not-grantable',
});

export function andiErrorBody(code: AndiErrorCode, message: string, extra: Partial<AuraErrorBody> = {}): AuraErrorBody {
  return { ...extra, error: code, message, category: ANDI_CATEGORY_OF_CODE[code] };
}

export function andiCapability(id: string): AndiCapabilityDefinition | undefined {
  return ANDI_CAPABILITIES.find((c) => c.id === id);
}

/** Problems with one capability state against the catalogue (empty: valid). */
export function andiCapabilityStateProblems(s: unknown): string[] {
  const o = s as Partial<AndiCapabilityState> | null;
  if (!o || typeof o !== 'object') return ['capability: not an object'];
  const def = typeof o.id === 'string' ? andiCapability(o.id) : undefined;
  if (!def) return [`capability ${String(o.id)}: not in the ANDI catalogue`];
  const p: string[] = [];
  if (o.version !== def.version) p.push(`${def.id}.version: ${def.version}`);
  if (o.access !== def.access) p.push(`${def.id}.access: ${def.access} (a provider cannot change it)`);
  if (!ANDI_AVAILABILITIES.includes(o.availability as AndiAvailability)) p.push(`${def.id}.availability: one of ${ANDI_AVAILABILITIES.join(', ')}`);
  if (o.availability === 'available' && o.reason !== undefined) p.push(`${def.id}.reason: only when not available`);
  if (o.availability !== 'available' && !ANDI_UNAVAILABLE_REASONS.includes(o.reason as AndiUnavailableReason)) p.push(`${def.id}.reason: one of ${ANDI_UNAVAILABLE_REASONS.join(', ')}`);
  if (o.prerequisites !== undefined && (o.availability !== 'conditional' || !Array.isArray(o.prerequisites))) p.push(`${def.id}.prerequisites: only when conditional`);
  return p;
}

export function andiUnavailableState(def: AndiCapabilityDefinition, reason: AndiUnavailableReason = 'no-host'): AndiCapabilityState {
  return { id: def.id, version: def.version, access: def.access, availability: 'unavailable', reason };
}

/** Problems with a request (empty: valid). */
export function andiRequestProblems(r: unknown): string[] {
  const o = r as Partial<AndiRequest> | null;
  if (!o || typeof o !== 'object') return ['request: not an object'];
  const p: string[] = [];
  if (o.interface !== ANDI_INTERFACE) p.push(`interface: '${ANDI_INTERFACE}'`);
  if (!Number.isInteger(o.version) || (o.version as number) < 1) p.push('version: a positive integer');
  if (typeof o.capability !== 'string' || !/^[a-z]+\.[a-z][a-z0-9-]*$/.test(o.capability)) p.push('capability: <area>.<name>');
  if (o.params !== undefined && (typeof o.params !== 'object' || o.params === null || Array.isArray(o.params))) p.push('params: an object');
  return p;
}
