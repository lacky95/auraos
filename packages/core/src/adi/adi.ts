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
 * transport a provider is reached by. Version 1 is read-only: `describe` and
 * `session.info`. Version 2 adds presentation: the client publishes the
 * desired scene of its native surfaces (`presentation.apply`) and receives
 * the provider's events (`presentation.subscribe`). Every operation is sent
 * with the version that introduced it (`ADI_OPERATION_SINCE`), so a client
 * keeps working against a version-1 provider for the version-1 operations.
 *
 * Authorization is not the provider's job alone and is never implied by
 * capability support: a provider answering `supported` says what it can do,
 * not what a caller may do. Every operation except `describe` names its
 * target; a provider refuses a target it does not serve.
 */

/** The contract major. A provider accepts every version from 1 up to this one. */
export const ADI_VERSION = 2;

/** The interface name carried by every request and response. */
export const ADI_INTERFACE = 'adi';

/** Operations of ADI 2 (ADI 1 had `describe` and `session.info`). */
export const ADI_OPERATIONS = [
  'describe', 'session.info',
  'presentation.apply', 'presentation.launch', 'presentation.close', 'presentation.subscribe',
] as const;
export type AdiOperation = (typeof ADI_OPERATIONS)[number];

/**
 * The version that introduced each operation; a request names exactly this
 * version. A provider refuses an operation newer than the request's version
 * with `unsupported-operation`.
 */
export const ADI_OPERATION_SINCE: Readonly<Record<AdiOperation, number>> = Object.freeze({
  'describe': 1,
  'session.info': 1,
  'presentation.apply': 2,
  'presentation.launch': 2,
  'presentation.close': 2,
  'presentation.subscribe': 2,
});

/** Capability keys, in display order. Keys introduced after version 1 may be missing from an older provider's `describe` (read as `unsupported`). */
export const ADI_CAPABILITY_KEYS = ['session.info', 'presentation.scene', 'presentation.launch'] as const;
export type AdiCapability = (typeof ADI_CAPABILITY_KEYS)[number];

/** Capability keys every provider declares (those of ADI 1). */
export const ADI_REQUIRED_CAPABILITY_KEYS: readonly AdiCapability[] = ['session.info'];

/**
 * The capability an operation needs. `presentation.scene` covers apply,
 * close and subscribe; `presentation.launch` is the temporary development
 * launch (see `AdiLaunchRequest`).
 */
export const ADI_CAPABILITY_OF_OPERATION: Readonly<Record<AdiOperation, AdiCapability | null>> = Object.freeze({
  'describe': null,
  'session.info': 'session.info',
  'presentation.apply': 'presentation.scene',
  'presentation.launch': 'presentation.launch',
  'presentation.close': 'presentation.scene',
  'presentation.subscribe': 'presentation.scene',
});

export type AdiSupport = 'supported' | 'unsupported';

/**
 * A request, as sent by a client. `target` is required for every operation
 * except `describe`; the presentation operations carry their own fields
 * (`AdiApplyRequest`, `AdiLaunchRequest`, `AdiCloseRequest`).
 */
export interface AdiRequest {
  interface: typeof ADI_INTERFACE;
  version: number;
  operation: AdiOperation;
  target?: string;
  scene?: AdiScene;
  id?: string;
  app?: string;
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

// ---------------------------------------------------------------------------
// Presentation (ADI 2)
//
// Coordinates are CSS pixels of the client's top-level document (the Web
// Shell page), origin at its top-left, after the client's own page zoom
// (`scale` reports that zoom). A provider maps them to its own output space.
// Surface ids are opaque strings chosen by the client (AuraOS activity ids).

/** A rectangle in top-level client CSS pixels; integers, width and height >= 0. */
export interface AdiRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** One native surface the client wants shown (or hidden) inside its own presentation. */
export interface AdiSceneSurface {
  /** The client's id for the surface (an AuraOS activity id). */
  id: string;
  /** Where the surface's content goes. Ignored while `visible` is false. */
  rect: AdiRect;
  /** Stacking order shared by surfaces and patches; higher is closer to the viewer. */
  z: number;
  visible: boolean;
}

/**
 * A region of the client's own presentation that must stay above every
 * surface with a lower `z` (other windows, menus, panels, notifications…),
 * for rendering and for input.
 */
export interface AdiScenePatch {
  rect: AdiRect;
  z: number;
}

/**
 * The complete desired scene. Each scene replaces the previous one (not
 * incremental). `serial` increases with every scene the client sends.
 */
export interface AdiScene {
  serial: number;
  /** The client's page zoom (1 = none); informational, rects already include it. */
  scale: number;
  surfaces: AdiSceneSurface[];
  patches: AdiScenePatch[];
  /** The surface that gets keyboard focus, or null for the client itself. */
  focus: string | null;
}

/** Upper bounds a provider enforces on one scene (`invalid-request` beyond them). */
export const ADI_SCENE_LIMITS = Object.freeze({ surfaces: 256, patches: 4096, idLength: 256 });

/** `presentation.apply`: answered with `AdiApplied` once the scene is visible (or after the provider's own timeout). */
export interface AdiApplyRequest extends AdiRequest {
  operation: 'presentation.apply';
  target: string;
  scene: AdiScene;
}
export interface AdiApplied {
  serial: number;
}

/**
 * `presentation.launch`: TEMPORARY DEVELOPMENT OPERATION. Starts one of the
 * provider's configured development applications, named by `app`, and binds
 * its first surface to `id`. Answered with `{}` once started; the surface
 * arrives later as a `mapped` event, a failure as `launch-failed`.
 * The permanent path for starting native applications is an ARI runtime
 * provider, not ADI (open decision D5); this operation goes away then.
 */
export interface AdiLaunchRequest extends AdiRequest {
  operation: 'presentation.launch';
  target: string;
  id: string;
  app: string;
}

/** `presentation.close`: asks the surface bound to `id` to close; answered with `{}`. The `unmapped` event follows. */
export interface AdiCloseRequest extends AdiRequest {
  operation: 'presentation.close';
  target: string;
  id: string;
}

/**
 * `presentation.subscribe`: a persistent answer stream, one event per
 * message, until the client cancels it or the provider ends it with a
 * refusal. At most one subscription per client is expected.
 *
 * Replay: surfaces outlive the client (a client reload does not close them).
 * A provider first sends one `mapped` event for every surface currently
 * mapped, then live events. A client adopts a replayed id instead of
 * launching it again, and closes a replayed id it no longer has an activity
 * for.
 */
export type AdiPresentationEvent =
  | { type: 'applied'; serial: number }
  | { type: 'mapped'; id: string; title: string; width: number; height: number }
  | { type: 'title'; id: string; title: string }
  /** `reason`: `closed` (the surface closed itself or was closed), `exited` or `crashed` (its application ended). */
  | { type: 'unmapped'; id: string; reason: string }
  /** The user interacted with the surface (pointer); the client decides whether it gets focus. */
  | { type: 'focus-requested'; id: string }
  | { type: 'launch-failed'; id: string; message: string };

export type AdiPresentationEventType = AdiPresentationEvent['type'];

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

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= ADI_SCENE_LIMITS.idLength;
function isRect(v: unknown): v is AdiRect {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return isInt(r.x) && isInt(r.y) && isInt(r.width) && isInt(r.height) && (r.width as number) >= 0 && (r.height as number) >= 0;
}

/** Why `value` is not a valid `AdiScene`, or null when it is one. */
export function adiSceneProblem(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'scene must be an object';
  const s = value as Record<string, unknown>;
  if (!isInt(s.serial) || (s.serial as number) < 0) return 'scene.serial must be a non-negative integer';
  if (typeof s.scale !== 'number' || !Number.isFinite(s.scale) || s.scale <= 0) return 'scene.scale must be a positive number';
  if (!Array.isArray(s.surfaces) || s.surfaces.length > ADI_SCENE_LIMITS.surfaces) return 'scene.surfaces must be an array within the limit';
  if (!Array.isArray(s.patches) || s.patches.length > ADI_SCENE_LIMITS.patches) return 'scene.patches must be an array within the limit';
  const ids = new Set<string>();
  for (const x of s.surfaces as unknown[]) {
    const f = (x ?? {}) as Record<string, unknown>;
    if (!isId(f.id) || !isRect(f.rect) || !isInt(f.z) || typeof f.visible !== 'boolean') return 'scene.surfaces[] needs id, rect, z and visible';
    if (ids.has(f.id)) return 'scene.surfaces[] ids must be unique';
    ids.add(f.id);
  }
  for (const x of s.patches as unknown[]) {
    const p = (x ?? {}) as Record<string, unknown>;
    if (!isRect(p.rect) || !isInt(p.z)) return 'scene.patches[] needs rect and z';
  }
  if (s.focus !== null && !(typeof s.focus === 'string' && ids.has(s.focus))) return 'scene.focus must be null or the id of a surface in the scene';
  return null;
}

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
  if (op === 'presentation.apply') {
    const problem = adiSceneProblem(r.scene);
    if (problem) return adiRefusal('invalid-request', problem);
  }
  if ((op === 'presentation.launch' || op === 'presentation.close') && !isId(r.id)) return adiRefusal('invalid-request', `${op} needs an id`);
  if (op === 'presentation.launch' && !(typeof r.app === 'string' && r.app.length > 0 && r.app.length <= 64)) return adiRefusal('invalid-request', 'presentation.launch needs an app');
  return null;
}

/** A presentation event checked for shape, or null when it is not one (clients ignore those). */
export function asAdiPresentationEvent(value: unknown): AdiPresentationEvent | null {
  if (!value || typeof value !== 'object') return null;
  const e = value as Record<string, unknown>;
  const str = (k: string) => typeof e[k] === 'string';
  switch (e.type) {
    case 'applied': return isInt(e.serial) ? { type: 'applied', serial: e.serial } : null;
    case 'mapped': return isId(e.id) && str('title') && isInt(e.width) && isInt(e.height)
      ? { type: 'mapped', id: e.id, title: e.title as string, width: e.width, height: e.height } : null;
    case 'title': return isId(e.id) && str('title') ? { type: 'title', id: e.id, title: e.title as string } : null;
    case 'unmapped': return isId(e.id) && str('reason') ? { type: 'unmapped', id: e.id, reason: e.reason as string } : null;
    case 'focus-requested': return isId(e.id) ? { type: 'focus-requested', id: e.id } : null;
    case 'launch-failed': return isId(e.id) && str('message') ? { type: 'launch-failed', id: e.id, message: e.message as string } : null;
    default: return null;
  }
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

/** A refusal received from a provider, checked for shape, or null. */
export function asAdiRefusal(value: unknown): AdiRefusal | null {
  if (!value || typeof value !== 'object') return null;
  const r = value as Partial<AdiRefusal>;
  if (typeof r.code !== 'string' || !(r.code in ADI_CATEGORY_OF_CODE)) return null;
  return { code: r.code, category: ADI_CATEGORY_OF_CODE[r.code], message: typeof r.message === 'string' ? r.message : '' };
}
