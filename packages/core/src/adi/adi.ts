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
 * sent with the version that introduced it (`ADI_OPERATION_SINCE`), so a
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
 * Layout (`adi/AGENTS.md`): `core.ts` (envelope, describe, refusals),
 * `session.ts`, `presentation.ts` and `appearance.ts` each hold one module's
 * operation table and shapes. This file is the public entry
 * (`@aura/core/adi`) and the only one that names every module: it assembles
 * the tables, derives the operation views from them and re-exports the
 * public names. A module file's other exports stay internal.
 */

import { ADI_CORE_OPERATIONS, ADI_INTERFACE, ADI_REQUIRED_CAPABILITY_KEYS, ADI_VERSION, adiRefusal } from './core.js';
import type { AdiDescribe, AdiRefusal, AdiSupport } from './core.js';
import { ADI_SESSION_CAPABILITIES, ADI_SESSION_OPERATIONS } from './session.js';
import { ADI_PRESENTATION_CAPABILITIES, ADI_PRESENTATION_OPERATIONS, adiPresentationRequestProblem } from './presentation.js';
import { ADI_APPEARANCE_CAPABILITIES, ADI_APPEARANCE_OPERATIONS, adiAppearanceRequestProblem } from './appearance.js';

export {
  ADI_VERSION, ADI_INTERFACE, ADI_REQUIRED_CAPABILITY_KEYS, ADI_CATEGORY_OF_CODE, adiRefusal, asAdiRefusal,
} from './core.js';
export type {
  AdiSupport, AdiRequest, AdiProvider, AdiTarget, AdiDescribe, AdiRefusalCode, AdiErrorCategory, AdiRefusal,
} from './core.js';
export type { AdiOutput, AdiSessionInfo } from './session.js';
export {
  ADI_SCENE_LIMITS, ADI_RESIZE_EDGES, adiSceneNeedsVersion3, adiSceneProblem, asAdiPresentationEvent,
} from './presentation.js';
export type {
  AdiRect, AdiSceneSurface, AdiScenePatch, AdiScene, AdiApplyRequest, AdiApplied, AdiCloseRequest,
  AdiBindWindowRequest, AdiWindowStateRequest, AdiResizeEdges, AdiPresentationEvent, AdiPresentationEventType,
  AdiChildSurface, AdiChildSurfaceKind,
} from './presentation.js';
export {
  ADI_APPEARANCE_TOKENS, ADI_APPEARANCE_REQUIRED_TOKENS, ADI_APPEARANCE_LIMITS, isAdiColor, adiAppearanceProblem,
  asAdiAppearanceResult,
} from './appearance.js';
export type {
  AdiColorScheme, AdiWindowControls, AdiAppearanceToken, AdiAppearancePalette, AdiAppearancePalettes,
  AdiAppearanceFont, AdiAppearanceFonts, AdiAppearanceApplyRequest, AdiAppearanceResetRequest, AdiAppearanceResult,
} from './appearance.js';

/** Every operation row, in contract order: core, session, presentation, appearance. */
const ADI_OPERATION_TABLE = [
  ...ADI_CORE_OPERATIONS, ...ADI_SESSION_OPERATIONS, ...ADI_PRESENTATION_OPERATIONS, ...ADI_APPEARANCE_OPERATIONS,
] as const;
type OperationNames<T extends readonly { operation: string }[]> = { readonly [K in keyof T]: T[K]['operation'] };

/** Operations of ADI 4 (ADI 1 had `describe` and `session.info`; ADI 2 added apply, close and subscribe; ADI 3 bindWindow and windowState). */
export const ADI_OPERATIONS = ADI_OPERATION_TABLE.map((row) => row.operation) as unknown as OperationNames<typeof ADI_OPERATION_TABLE>;
export type AdiOperation = (typeof ADI_OPERATIONS)[number];

/**
 * The version that introduced each operation; a request names exactly this
 * version (except `presentation.apply` whose scene uses `clip`: version 3).
 * A provider refuses an operation newer than the request's version
 * with `unsupported-operation`.
 */
export const ADI_OPERATION_SINCE: Readonly<Record<AdiOperation, number>> = Object.freeze(
  Object.fromEntries(ADI_OPERATION_TABLE.map((row) => [row.operation, row.since])) as Record<AdiOperation, number>,
);

/** Capability keys, in display order. Keys introduced after version 1 may be missing from an older provider's `describe` (read as `unsupported`). */
export const ADI_CAPABILITY_KEYS = [...ADI_SESSION_CAPABILITIES, ...ADI_PRESENTATION_CAPABILITIES, ...ADI_APPEARANCE_CAPABILITIES] as const;
export type AdiCapability = (typeof ADI_CAPABILITY_KEYS)[number];

/** The capability an operation needs (null: `describe`). Each module file documents its capabilities. */
export const ADI_CAPABILITY_OF_OPERATION: Readonly<Record<AdiOperation, AdiCapability | null>> = Object.freeze(
  Object.fromEntries(ADI_OPERATION_TABLE.map((row) => [row.operation, row.capability])) as Record<AdiOperation, AdiCapability | null>,
);

// Compile-time: every row names a declared capability.
ADI_OPERATION_TABLE satisfies readonly { capability: AdiCapability | null }[];

/**
 * The refusal a well-behaved provider gives a request before it looks at the
 * target, or null when the request is well formed. Pure, so the Shell, a TS
 * provider and the conformance tests share one rule.
 */
export function adiRequestRefusal(value: unknown): AdiRefusal | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return adiRefusal('invalid-request', 'request must be an object');
  const r = value as Record<string, unknown>;
  if (r.interface !== ADI_INTERFACE) return adiRefusal('unsupported-interface', `interface must be ${JSON.stringify(ADI_INTERFACE)}`);
  if (!Number.isInteger(r.version)) return adiRefusal('invalid-request', 'version must be an integer');
  if ((r.version as number) < 1 || (r.version as number) > ADI_VERSION) return adiRefusal('unsupported-version', `ADI ${String(r.version)} is not supported (this contract is ADI 1 to ${ADI_VERSION})`);
  if (typeof r.operation !== 'string') return adiRefusal('invalid-request', 'operation must be a string');
  if (!(ADI_OPERATIONS as readonly string[]).includes(r.operation)) return adiRefusal('unsupported-operation', `ADI has no operation ${JSON.stringify(r.operation)}`);
  const op = r.operation as AdiOperation;
  if (ADI_OPERATION_SINCE[op] > (r.version as number)) return adiRefusal('unsupported-operation', `${op} needs ADI ${ADI_OPERATION_SINCE[op]}`);
  if (r.target !== undefined && typeof r.target !== 'string') return adiRefusal('invalid-request', 'target must be a string');
  if (op !== 'describe' && !r.target) return adiRefusal('invalid-request', `${op} needs a target`);
  const problem = adiPresentationRequestProblem(op, r) ?? adiAppearanceRequestProblem(op, r);
  if (problem) return adiRefusal('invalid-request', problem);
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
  const capabilities = {} as Record<AdiCapability, AdiSupport>;
  for (const key of ADI_CAPABILITY_KEYS) {
    const v = (c as Record<string, unknown>)[key];
    if (v === undefined && !ADI_REQUIRED_CAPABILITY_KEYS.includes(key)) { capabilities[key] = 'unsupported'; continue; }
    if (v !== 'supported' && v !== 'unsupported') return null;
    capabilities[key] = v;
  }
  return { ...(d as AdiDescribe), capabilities };
}
