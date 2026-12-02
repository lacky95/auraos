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
 */

/** The contract major. A provider accepts every version from 1 up to this one. */
export const ADI_VERSION = 4;

/** The interface name carried by every request and response. */
export const ADI_INTERFACE = 'adi';

/** Operations of ADI 3 (ADI 1 had `describe` and `session.info`; ADI 2 added apply, close and subscribe). */
export const ADI_OPERATIONS = [
  'describe', 'session.info',
  'presentation.apply', 'presentation.close', 'presentation.subscribe',
  'presentation.bindWindow', 'presentation.windowState',
  'appearance.apply', 'appearance.reset',
] as const;
export type AdiOperation = (typeof ADI_OPERATIONS)[number];

/**
 * The version that introduced each operation; a request names exactly this
 * version (except `presentation.apply` whose scene uses `clip`: version 3).
 * A provider refuses an operation newer than the request's version
 * with `unsupported-operation`.
 */
export const ADI_OPERATION_SINCE: Readonly<Record<AdiOperation, number>> = Object.freeze({
  'describe': 1,
  'session.info': 1,
  'presentation.apply': 2,
  'presentation.close': 2,
  'presentation.subscribe': 2,
  'presentation.bindWindow': 3,
  'presentation.windowState': 3,
  'appearance.apply': 4,
  'appearance.reset': 4,
});

/** Capability keys, in display order. Keys introduced after version 1 may be missing from an older provider's `describe` (read as `unsupported`). */
export const ADI_CAPABILITY_KEYS = ['session.info', 'presentation.scene', 'presentation.windows', 'appearance'] as const;
export type AdiCapability = (typeof ADI_CAPABILITY_KEYS)[number];

/** Capability keys every provider declares (those of ADI 1). */
export const ADI_REQUIRED_CAPABILITY_KEYS: readonly AdiCapability[] = ['session.info'];

/**
 * The capability an operation needs. `presentation.scene` covers apply,
 * close and subscribe; `presentation.windows` (ADI 3) covers bindWindow and
 * windowState and says the provider sends the ADI 3 window events;
 * `appearance` (ADI 4) covers both appearance operations.
 */
export const ADI_CAPABILITY_OF_OPERATION: Readonly<Record<AdiOperation, AdiCapability | null>> = Object.freeze({
  'describe': null,
  'session.info': 'session.info',
  'presentation.apply': 'presentation.scene',
  'presentation.close': 'presentation.scene',
  'presentation.subscribe': 'presentation.scene',
  'presentation.bindWindow': 'presentation.windows',
  'presentation.windowState': 'presentation.windows',
  'appearance.apply': 'appearance',
  'appearance.reset': 'appearance',
});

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
  /**
   * Where the surface's content goes. Ignored while `visible` is false. With
   * `clip` (ADI 3) this is the full, unclipped rect: it may extend beyond the
   * client's page (negative coordinates allowed) and the surface moves with
   * it instead of shrinking.
   */
  rect: AdiRect;
  /**
   * ADI 3, optional: the part of `rect` that is shown (same coordinates);
   * absent = all of `rect`. A scene that uses it is sent with version 3.
   */
  clip?: AdiRect;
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

/** `presentation.close`: asks the surface bound to `id` to close; answered with `{}`. The `unmapped` event follows. */
export interface AdiCloseRequest extends AdiRequest {
  operation: 'presentation.close';
  target: string;
  id: string;
}

/**
 * `presentation.bindWindow` (ADI 3): makes the independent window announced
 * by `window-opened` the main window of the surface id `id` (a new AuraOS
 * activity). Answered `{}`; `mapped` (and `size-hints`) follow for `id`. The
 * window reference is used up: no `window-closed` follows for it.
 */
export interface AdiBindWindowRequest extends AdiRequest {
  operation: 'presentation.bindWindow';
  target: string;
  window: string;
  id: string;
}

/**
 * `presentation.windowState` (ADI 3): tells the window bound to `id` how the
 * client shows it, so its own controls match (restore instead of maximize).
 * Geometry still comes only from the scene. Answered `{}`. A client sends it
 * after acting on (or refusing) a request event, and again for every
 * adopted surface after a reload.
 */
export interface AdiWindowStateRequest extends AdiRequest {
  operation: 'presentation.windowState';
  target: string;
  id: string;
  maximized: boolean;
  fullscreen: boolean;
}

/** The edges a `resize-requested` names. */
export const ADI_RESIZE_EDGES = ['top', 'bottom', 'left', 'right', 'top-left', 'top-right', 'bottom-left', 'bottom-right'] as const;
export type AdiResizeEdges = (typeof ADI_RESIZE_EDGES)[number];

/**
 * `presentation.subscribe`: a persistent answer stream, one event per
 * message, until the client cancels it or the provider ends it with a
 * refusal. At most one subscription per client is expected.
 *
 * Replay: surfaces outlive the client (a client reload does not close them).
 * A provider first sends one `mapped` event for every surface currently
 * mapped, then live events. A client adopts a replayed id instead of
 * starting it again, and closes a replayed id it no longer has an activity
 * for.
 *
 * ADI never starts applications (execution is ARI, ADR 0024): a surface
 * appears as `mapped` for an id bound by whatever started it.
 *
 * ADI 3 events (all advisory; the client decides, and ignoring one is safe):
 *   - `window-opened`: a further window of the surface `id`'s application
 *     that is not a dialog. `window` is an opaque reference, `appHint` an
 *     opaque matching hint (may be empty). The client may bind it to a new
 *     id (`presentation.bindWindow`); until then it stays with `id`.
 *     `window-closed` (no `id`) when it goes away unbound.
 *   - `size-hints`: the surface's minimum and maximum content size in
 *     surface pixels, 0 = unconstrained.
 *   - `move-requested`, `resize-requested`: the user started moving or
 *     resizing the window from its own content; `x`, `y` are the pointer in
 *     client coordinates (may be negative). The pointer then reports to the
 *     client until the button is released; `pointer-drag-ended` follows.
 *   - `maximize-requested`, `minimize-requested`, `fullscreen-requested`,
 *     `window-menu-requested`: the window's own controls.
 * Replay on subscribe additionally sends `size-hints` for mapped surfaces
 * with a constraint and `window-opened` for every unbound window; requests
 * and drags are never replayed.
 */
export type AdiPresentationEvent =
  | { type: 'applied'; serial: number }
  | { type: 'mapped'; id: string; title: string; width: number; height: number }
  | { type: 'title'; id: string; title: string }
  /** `reason`: `closed` (the surface closed itself or was closed), `exited` or `crashed` (its application ended). */
  | { type: 'unmapped'; id: string; reason: string }
  /** The user interacted with the surface (pointer); the client decides whether it gets focus. */
  | { type: 'focus-requested'; id: string }
  | { type: 'window-opened'; id: string; window: string; title: string; appHint: string }
  | { type: 'window-closed'; window: string }
  | { type: 'size-hints'; id: string; minWidth: number; minHeight: number; maxWidth: number; maxHeight: number }
  | { type: 'move-requested'; id: string; x: number; y: number }
  | { type: 'resize-requested'; id: string; edges: AdiResizeEdges; x: number; y: number }
  | { type: 'pointer-drag-ended'; id: string }
  | { type: 'maximize-requested'; id: string; maximized: boolean }
  | { type: 'minimize-requested'; id: string }
  | { type: 'fullscreen-requested'; id: string; fullscreen: boolean }
  | { type: 'window-menu-requested'; id: string; x: number; y: number };

export type AdiPresentationEventType = AdiPresentationEvent['type'];

// ---------------------------------------------------------------------------
// Appearance (ADI 4)
//
// The client (the Web Shell) projects the Aura Theme Manager's resolved state
// to the provider, which applies it to native toolkits through their own
// configuration channels (Aura Native ADR 0059). One way only: the provider
// keeps no theme of its own and never reports one back. Names are Aura design
// tokens, never toolkit names.

export type AdiColorScheme = 'light' | 'dark';
export type AdiWindowControls = 'host' | 'client';

/** Aura design tokens of one tone (the Theme Manager's `ColorPalette` without the glows). */
export const ADI_APPEARANCE_TOKENS = [
  'primary', 'secondary', 'bg', 'surface', 'surface2', 'text', 'textDim', 'border',
  'danger', 'warning', 'info', 'success',
] as const;
export type AdiAppearanceToken = (typeof ADI_APPEARANCE_TOKENS)[number];
/** Tokens every sent palette carries; a provider derives the others. */
export const ADI_APPEARANCE_REQUIRED_TOKENS: readonly AdiAppearanceToken[] = ['primary', 'bg', 'surface', 'text'];

/** One palette: token → CSS colour (`#rgb`, `#rrggbb`, `#rrggbbaa`, `rgb()`, `rgba()`). */
export type AdiAppearancePalette = Partial<Record<AdiAppearanceToken, string>>;
export interface AdiAppearancePalettes { light?: AdiAppearancePalette; dark?: AdiAppearancePalette }

/** A font: family name and size in points. */
export interface AdiAppearanceFont { family: string; size?: number }
export interface AdiAppearanceFonts { ui?: AdiAppearanceFont; monospace?: AdiAppearanceFont }

/**
 * `appearance.apply` (ADI 4): the complete appearance, sent at client start
 * and on every theme or mode change (no deltas; the last one wins). The
 * palette of `colorScheme` is required; the other tone's palette lets a
 * provider switch some toolkits live on a later scheme change.
 */
export interface AdiAppearanceApplyRequest extends AdiRequest {
  operation: 'appearance.apply';
  target: string;
  serial?: number;
  colorScheme: AdiColorScheme;
  palettes: AdiAppearancePalettes;
  /** Default: `palettes[colorScheme].primary`. */
  accent?: string;
  fonts?: AdiAppearanceFonts;
  /** Who draws minimize/maximize/close: `host` while the client draws the window frame. */
  windowControls?: AdiWindowControls;
}

/** `appearance.reset` (ADI 4): remove every override; native applications return to their defaults. */
export interface AdiAppearanceResetRequest extends AdiRequest {
  operation: 'appearance.reset';
  target: string;
}

/**
 * The answer to both appearance operations: which capabilities (`colorScheme`,
 * `accent`, `palette`, `icons`, `fonts`, `windowControls`, …) the provider
 * applied live, which reach applications only after their restart, and which
 * it could not apply. A capability may be in several lists (live for one
 * toolkit, unsupported for another). `adapters` is diagnostic detail only;
 * clients never branch on it.
 */
export interface AdiAppearanceResult {
  serial: number;
  applied: string[];
  restartRequired: string[];
  unsupported: string[];
  adapters?: Record<string, unknown>;
}

/** Upper bounds a provider enforces on appearance requests (`invalid-request` beyond them). */
export const ADI_APPEARANCE_LIMITS = Object.freeze({ colorLength: 64, fontFamilyLength: 128, minFontSize: 4, maxFontSize: 72 });

const COLOR_RE = /^(#[0-9a-fA-F]{3}|#[0-9a-fA-F]{6}|#[0-9a-fA-F]{8}|rgba?\(\s*[0-9.]+\s*,\s*[0-9.]+\s*,\s*[0-9.]+\s*(,\s*[0-9.]+\s*)?\))$/;
/** True for a colour an appearance request may carry. */
export function isAdiColor(v: unknown): v is string {
  return typeof v === 'string' && v.length <= ADI_APPEARANCE_LIMITS.colorLength && COLOR_RE.test(v.trim());
}

function paletteProblem(v: unknown, tone: string): string | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return `palettes.${tone} must be an object`;
  const p = v as Record<string, unknown>;
  for (const key of ADI_APPEARANCE_REQUIRED_TOKENS) if (p[key] === undefined) return `palettes.${tone}.${key} is required`;
  for (const key of ADI_APPEARANCE_TOKENS) {
    if (p[key] !== undefined && !isAdiColor(p[key])) return `palettes.${tone}.${key} must be a colour`;
  }
  return null;
}

function fontProblem(v: unknown, role: string): string | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return `fonts.${role} must be an object`;
  const f = v as Record<string, unknown>;
  if (typeof f.family !== 'string' || !f.family || f.family.length > ADI_APPEARANCE_LIMITS.fontFamilyLength || /[,"\n\r=;[\]]/.test(f.family)) {
    return `fonts.${role}.family must be a font family name`;
  }
  if (f.size !== undefined && !(typeof f.size === 'number' && f.size >= ADI_APPEARANCE_LIMITS.minFontSize && f.size <= ADI_APPEARANCE_LIMITS.maxFontSize)) {
    return `fonts.${role}.size must be ${ADI_APPEARANCE_LIMITS.minFontSize} to ${ADI_APPEARANCE_LIMITS.maxFontSize} pt`;
  }
  return null;
}

/** Why `value` (the request) is not a valid `appearance.apply`, or null when it is one. Unknown fields are ignored (forward compatibility). */
export function adiAppearanceProblem(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'appearance.apply must be an object';
  const r = value as Record<string, unknown>;
  if (r.serial !== undefined && !(isInt(r.serial) && r.serial >= 0)) return 'serial must be a non-negative integer';
  if (r.colorScheme !== 'light' && r.colorScheme !== 'dark') return "colorScheme must be 'light' or 'dark'";
  if (!r.palettes || typeof r.palettes !== 'object' || Array.isArray(r.palettes)) return 'palettes must be an object';
  const p = r.palettes as Record<string, unknown>;
  if (p[r.colorScheme] === undefined) return `palettes.${r.colorScheme} (the active scheme) is required`;
  for (const tone of ['light', 'dark']) {
    if (p[tone] === undefined) continue;
    const problem = paletteProblem(p[tone], tone);
    if (problem) return problem;
  }
  if (r.accent !== undefined && !isAdiColor(r.accent)) return 'accent must be a colour';
  if (r.fonts !== undefined) {
    if (!r.fonts || typeof r.fonts !== 'object' || Array.isArray(r.fonts)) return 'fonts must be an object';
    const f = r.fonts as Record<string, unknown>;
    for (const role of ['ui', 'monospace']) {
      if (f[role] === undefined) continue;
      const problem = fontProblem(f[role], role);
      if (problem) return problem;
    }
  }
  if (r.windowControls !== undefined && r.windowControls !== 'host' && r.windowControls !== 'client') return "windowControls must be 'host' or 'client'";
  return null;
}

/** An appearance answer checked for shape, or null when it is not one. `adapters` is kept only when it is an object. */
export function asAdiAppearanceResult(value: unknown): AdiAppearanceResult | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const list = (x: unknown): string[] | null => (Array.isArray(x) && x.every((i) => typeof i === 'string') ? [...(x as string[])] : null);
  const applied = list(v.applied), restartRequired = list(v.restartRequired), unsupported = list(v.unsupported);
  if (!isInt(v.serial) || !applied || !restartRequired || !unsupported) return null;
  const out: AdiAppearanceResult = { serial: v.serial, applied, restartRequired, unsupported };
  if (v.adapters && typeof v.adapters === 'object' && !Array.isArray(v.adapters)) out.adapters = v.adapters as Record<string, unknown>;
  return out;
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

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= ADI_SCENE_LIMITS.idLength;
/** An opaque provider reference (an independent window). */
const isRef = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isSize = (v: unknown): v is number => isInt(v) && v >= 0;
function isRect(v: unknown): v is AdiRect {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return isInt(r.x) && isInt(r.y) && isInt(r.width) && isInt(r.height) && (r.width as number) >= 0 && (r.height as number) >= 0;
}

/** True when a scene uses a field introduced by ADI 3 (`clip`). */
export function adiSceneNeedsVersion3(scene: AdiScene): boolean {
  return scene.surfaces.some((s) => s.clip !== undefined);
}

/**
 * Why `value` is not a valid `AdiScene`, or null when it is one. `version`
 * is the request's version: `clip` needs 3.
 */
export function adiSceneProblem(value: unknown, version: number = ADI_VERSION): string | null {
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
    if (f.clip !== undefined) {
      if (version < 3) return 'scene.surfaces[].clip needs ADI 3';
      if (!isRect(f.clip)) return 'scene.surfaces[].clip must be a rect';
    }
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
    const problem = adiSceneProblem(r.scene, r.version as number);
    if (problem) return adiRefusal('invalid-request', problem);
  }
  if (op === 'presentation.close' && !isId(r.id)) return adiRefusal('invalid-request', `${op} needs an id`);
  if (op === 'presentation.bindWindow' && !(isId(r.id) && isRef(r.window))) return adiRefusal('invalid-request', `${op} needs an id and a window`);
  if (op === 'presentation.windowState' && !(isId(r.id) && typeof r.maximized === 'boolean' && typeof r.fullscreen === 'boolean')) {
    return adiRefusal('invalid-request', `${op} needs an id, maximized and fullscreen`);
  }
  if (op === 'appearance.apply') {
    const problem = adiAppearanceProblem(r);
    if (problem) return adiRefusal('invalid-request', problem);
  }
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
    // ADI 3
    case 'window-opened': return isId(e.id) && isRef(e.window) && str('title') && str('appHint')
      ? { type: 'window-opened', id: e.id, window: e.window, title: e.title as string, appHint: e.appHint as string } : null;
    case 'window-closed': return isRef(e.window) ? { type: 'window-closed', window: e.window } : null;
    case 'size-hints': return isId(e.id) && isSize(e.minWidth) && isSize(e.minHeight) && isSize(e.maxWidth) && isSize(e.maxHeight)
      ? { type: 'size-hints', id: e.id, minWidth: e.minWidth, minHeight: e.minHeight, maxWidth: e.maxWidth, maxHeight: e.maxHeight } : null;
    case 'move-requested': return isId(e.id) && isInt(e.x) && isInt(e.y) ? { type: 'move-requested', id: e.id, x: e.x, y: e.y } : null;
    case 'resize-requested': return isId(e.id) && (ADI_RESIZE_EDGES as readonly unknown[]).includes(e.edges) && isInt(e.x) && isInt(e.y)
      ? { type: 'resize-requested', id: e.id, edges: e.edges as AdiResizeEdges, x: e.x, y: e.y } : null;
    case 'pointer-drag-ended': return isId(e.id) ? { type: 'pointer-drag-ended', id: e.id } : null;
    case 'maximize-requested': return isId(e.id) && typeof e.maximized === 'boolean' ? { type: 'maximize-requested', id: e.id, maximized: e.maximized } : null;
    case 'minimize-requested': return isId(e.id) ? { type: 'minimize-requested', id: e.id } : null;
    case 'fullscreen-requested': return isId(e.id) && typeof e.fullscreen === 'boolean' ? { type: 'fullscreen-requested', id: e.id, fullscreen: e.fullscreen } : null;
    case 'window-menu-requested': return isId(e.id) && isInt(e.x) && isInt(e.y) ? { type: 'window-menu-requested', id: e.id, x: e.x, y: e.y } : null;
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
