/**
 * ANDI, the Aura Desktop Interface: the contract between a client (the Web
 * Shell) and a native desktop provider (for example the Linux Desktop
 * Connector of Aura Native), as data.
 *
 * Scope: graphical, session-oriented desktop integration (presentation,
 * surfaces, focus, displays, clipboard, notifications, graphical sessions).
 * It never covers application execution (ARI) or operating-system integration
 * (ASI); an ANDI permission grants neither.
 *
 * A presentation contract outside the kernel boundary (sector
 * `presentation-contracts`), and a declared contract leaf (D97
 * `contract-leaf`): its files import only each other at runtime. Every shape is plain,
 * JSON-serializable data; every refusal carries a stable `code` and a
 * `category`. Clients read codes, never message text.
 *
 * Transport-neutral: the same shapes travel over whatever local or remote
 * transport a provider is reached by. Version 1 is read-only: `describe` and
 * `session.info`. Version 2 adds presentation: the client publishes the
 * desired scene of its native surfaces (`presentation.apply`) and receives
 * the provider's events (`presentation.subscribe`). Version 3 adds native
 * windows: a surface's full rect with a separate `clip`, the provider's
 * independent windows (`window-opened`, `presentation.bindWindow`), size
 * hints, the window's own move/resize/state requests (advisory) and the
 * client's answer to them (`presentation.windowState`). Every operation is
 * sent with the version that introduced it (`ANDI_OPERATION_SINCE`), so a
 * client keeps working against an older provider for the older operations;
 * the one exception is `presentation.apply` with a scene that uses a
 * version-3 field (`clip`), which is sent with version 3. Version 4 adds
 * appearance: the client pushes the active Aura theme (`appearance.apply`)
 * for the provider to project onto native toolkits, and removes it again
 * (`appearance.reset`).
 *
 * Authorization is not the provider's job alone and is never implied by
 * capability support: a provider answering `supported` says what it can do,
 * not what a caller may do. Every operation except `describe` names its
 * target; a provider refuses a target it does not serve.
 *
 * Layout (`andi/AGENTS.md`): `core.ts` (envelope, describe, refusals),
 * `session.ts`, `presentation.ts` and `appearance.ts` each hold one module's
 * operation table and shapes. This file is the public entry
 * (`@aura/core/andi`) and the only one that names every module: it assembles
 * the tables, derives the operation views from them and re-exports the
 * public names. A module file's other exports stay internal.
 */

import { ANDI_CORE_OPERATIONS, ANDI_INTERFACE, ANDI_REQUIRED_CAPABILITY_KEYS, ANDI_VERSION, andiRefusal } from './core.js';
import type { AndiDescribe, AndiRefusal, AndiSupport } from './core.js';
import { ANDI_SESSION_CAPABILITIES, ANDI_SESSION_OPERATIONS } from './session.js';
import { ANDI_PRESENTATION_CAPABILITIES, ANDI_PRESENTATION_OPERATIONS, andiPresentationRequestProblem } from './presentation.js';
import { ANDI_APPEARANCE_CAPABILITIES, ANDI_APPEARANCE_OPERATIONS, andiAppearanceRequestProblem } from './appearance.js';

export {
  ANDI_VERSION, ANDI_INTERFACE, ANDI_REQUIRED_CAPABILITY_KEYS, ANDI_CATEGORY_OF_CODE, andiRefusal, asAndiRefusal,
} from './core.js';
export type {
  AndiSupport, AndiRequest, AndiProvider, AndiTarget, AndiDescribe, AndiRefusalCode, AndiErrorCategory, AndiRefusal,
} from './core.js';
export type { AndiOutput, AndiSessionInfo } from './session.js';
export {
  ANDI_SCENE_LIMITS, ANDI_RESIZE_EDGES, andiSceneNeedsVersion3, andiSceneProblem, asAndiPresentationEvent,
} from './presentation.js';
export type {
  AndiRect, AndiSceneSurface, AndiScenePatch, AndiScene, AndiApplyRequest, AndiApplied, AndiCloseRequest,
  AndiBindWindowRequest, AndiWindowStateRequest, AndiResizeEdges, AndiPresentationEvent, AndiPresentationEventType,
  AndiChildSurface, AndiChildSurfaceKind,
} from './presentation.js';
export {
  ANDI_APPEARANCE_TOKENS, ANDI_APPEARANCE_REQUIRED_TOKENS, ANDI_APPEARANCE_LIMITS, isAndiColor, andiAppearanceProblem,
  asAndiAppearanceResult,
} from './appearance.js';
export type {
  AndiColorScheme, AndiWindowControls, AndiAppearanceToken, AndiAppearancePalette, AndiAppearancePalettes,
  AndiAppearanceFont, AndiAppearanceFonts, AndiAppearanceApplyRequest, AndiAppearanceResetRequest, AndiAppearanceResult,
} from './appearance.js';

/** Every operation row, in contract order: core, session, presentation, appearance. */
const ANDI_OPERATION_TABLE = [
  ...ANDI_CORE_OPERATIONS, ...ANDI_SESSION_OPERATIONS, ...ANDI_PRESENTATION_OPERATIONS, ...ANDI_APPEARANCE_OPERATIONS,
] as const;
type OperationNames<T extends readonly { operation: string }[]> = { readonly [K in keyof T]: T[K]['operation'] };

/** Operations of ANDI 4 (ANDI 1 had `describe` and `session.info`; ANDI 2 added apply, close and subscribe; ANDI 3 bindWindow and windowState). */
export const ANDI_OPERATIONS = ANDI_OPERATION_TABLE.map((row) => row.operation) as unknown as OperationNames<typeof ANDI_OPERATION_TABLE>;
export type AndiOperation = (typeof ANDI_OPERATIONS)[number];

/**
 * The version that introduced each operation; a request names exactly this
 * version (except `presentation.apply` whose scene uses `clip`: version 3).
 * A provider refuses an operation newer than the request's version
 * with `unsupported-operation`.
 */
export const ANDI_OPERATION_SINCE: Readonly<Record<AndiOperation, number>> = Object.freeze(
  Object.fromEntries(ANDI_OPERATION_TABLE.map((row) => [row.operation, row.since])) as Record<AndiOperation, number>,
);

/** Capability keys, in display order. Keys introduced after version 1 may be missing from an older provider's `describe` (read as `unsupported`). */
export const ANDI_CAPABILITY_KEYS = [...ANDI_SESSION_CAPABILITIES, ...ANDI_PRESENTATION_CAPABILITIES, ...ANDI_APPEARANCE_CAPABILITIES] as const;
export type AndiCapability = (typeof ANDI_CAPABILITY_KEYS)[number];

/** The capability an operation needs (null: `describe`). Each module file documents its capabilities. */
export const ANDI_CAPABILITY_OF_OPERATION: Readonly<Record<AndiOperation, AndiCapability | null>> = Object.freeze(
  Object.fromEntries(ANDI_OPERATION_TABLE.map((row) => [row.operation, row.capability])) as Record<AndiOperation, AndiCapability | null>,
);

// Compile-time: every row names a declared capability.
ANDI_OPERATION_TABLE satisfies readonly { capability: AndiCapability | null }[];

/**
 * The refusal a well-behaved provider gives a request before it looks at the
 * target, or null when the request is well formed. Pure, so the Shell, a TS
 * provider and the conformance tests share one rule.
 */
export function andiRequestRefusal(value: unknown): AndiRefusal | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return andiRefusal('invalid-request', 'request must be an object');
  const r = value as Record<string, unknown>;
  if (r.interface !== ANDI_INTERFACE) return andiRefusal('unsupported-interface', `interface must be ${JSON.stringify(ANDI_INTERFACE)}`);
  if (!Number.isInteger(r.version)) return andiRefusal('invalid-request', 'version must be an integer');
  if ((r.version as number) < 1 || (r.version as number) > ANDI_VERSION) return andiRefusal('unsupported-version', `ANDI ${String(r.version)} is not supported (this contract is ANDI 1 to ${ANDI_VERSION})`);
  if (typeof r.operation !== 'string') return andiRefusal('invalid-request', 'operation must be a string');
  if (!(ANDI_OPERATIONS as readonly string[]).includes(r.operation)) return andiRefusal('unsupported-operation', `ANDI has no operation ${JSON.stringify(r.operation)}`);
  const op = r.operation as AndiOperation;
  if (ANDI_OPERATION_SINCE[op] > (r.version as number)) return andiRefusal('unsupported-operation', `${op} needs ANDI ${ANDI_OPERATION_SINCE[op]}`);
  if (r.target !== undefined && typeof r.target !== 'string') return andiRefusal('invalid-request', 'target must be a string');
  if (op !== 'describe' && !r.target) return andiRefusal('invalid-request', `${op} needs a target`);
  const problem = andiPresentationRequestProblem(op, r) ?? andiAppearanceRequestProblem(op, r);
  if (problem) return andiRefusal('invalid-request', problem);
  return null;
}

/** A `describe` response checked for shape, or null when it is not one. */
export function asAndiDescribe(value: unknown): AndiDescribe | null {
  if (!value || typeof value !== 'object') return null;
  const d = value as Partial<AndiDescribe>;
  if (d.interface !== ANDI_INTERFACE || typeof d.version !== 'number') return null;
  const p = d.provider, t = d.target, c = d.capabilities;
  if (!p || typeof p.id !== 'string' || typeof p.version !== 'string' || typeof p.title !== 'string') return null;
  if (!t || typeof t.id !== 'string' || t.kind !== 'desktop-session' || typeof t.label !== 'string') return null;
  if (!c || typeof c !== 'object') return null;
  const capabilities = {} as Record<AndiCapability, AndiSupport>;
  for (const key of ANDI_CAPABILITY_KEYS) {
    const v = (c as Record<string, unknown>)[key];
    if (v === undefined && !ANDI_REQUIRED_CAPABILITY_KEYS.includes(key)) { capabilities[key] = 'unsupported'; continue; }
    if (v !== 'supported' && v !== 'unsupported') return null;
    capabilities[key] = v;
  }
  return { ...(d as AndiDescribe), capabilities };
}
