/**
 * ANDI module `appearance` (ANDI 4): the client (the Web Shell) projects the
 * Aura Theme Manager's resolved state to the provider, which applies it to
 * native toolkits through their own configuration channels (Aura Native ADR
 * 0059). One way only: the provider keeps no theme of its own and never
 * reports one back. Names are Aura design tokens, never toolkit names. Public
 * through `andi.ts` only.
 */
import type { AndiOperationRow, AndiRequest } from './core.js';

/** Capability keys of this module: `appearance` covers both operations. */
export const ANDI_APPEARANCE_CAPABILITIES = ['appearance'] as const;

/** Operations of this module. */
export const ANDI_APPEARANCE_OPERATIONS = [
  { operation: 'appearance.apply', since: 4, capability: 'appearance' },
  { operation: 'appearance.reset', since: 4, capability: 'appearance' },
] as const satisfies readonly AndiOperationRow[];

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);

export type AndiColorScheme = 'light' | 'dark';
export type AndiWindowControls = 'host' | 'client';

/** Aura design tokens of one tone (the Theme Manager's `ColorPalette` without the glows). */
export const ANDI_APPEARANCE_TOKENS = [
  'primary', 'secondary', 'bg', 'surface', 'surface2', 'text', 'textDim', 'border',
  'danger', 'warning', 'info', 'success',
] as const;
export type AndiAppearanceToken = (typeof ANDI_APPEARANCE_TOKENS)[number];
/** Tokens every sent palette carries; a provider derives the others. */
export const ANDI_APPEARANCE_REQUIRED_TOKENS: readonly AndiAppearanceToken[] = ['primary', 'bg', 'surface', 'text'];

/** One palette: token → CSS colour (`#rgb`, `#rrggbb`, `#rrggbbaa`, `rgb()`, `rgba()`). */
export type AndiAppearancePalette = Partial<Record<AndiAppearanceToken, string>>;
export interface AndiAppearancePalettes { light?: AndiAppearancePalette; dark?: AndiAppearancePalette }

/** A font: family name and size in points. */
export interface AndiAppearanceFont { family: string; size?: number }
export interface AndiAppearanceFonts { ui?: AndiAppearanceFont; monospace?: AndiAppearanceFont }

/**
 * `appearance.apply` (ANDI 4): the complete appearance, sent at client start
 * and on every theme or mode change (no deltas; the last one wins). The
 * palette of `colorScheme` is required; the other tone's palette lets a
 * provider switch some toolkits live on a later scheme change.
 */
export interface AndiAppearanceApplyRequest extends AndiRequest {
  operation: 'appearance.apply';
  target: string;
  serial?: number;
  colorScheme: AndiColorScheme;
  palettes: AndiAppearancePalettes;
  /** Default: `palettes[colorScheme].primary`. */
  accent?: string;
  fonts?: AndiAppearanceFonts;
  /** Who draws minimize/maximize/close: `host` while the client draws the window frame. */
  windowControls?: AndiWindowControls;
}

/** `appearance.reset` (ANDI 4): remove every override; native applications return to their defaults. */
export interface AndiAppearanceResetRequest extends AndiRequest {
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
export interface AndiAppearanceResult {
  serial: number;
  applied: string[];
  restartRequired: string[];
  unsupported: string[];
  adapters?: Record<string, unknown>;
}

/** Upper bounds a provider enforces on appearance requests (`invalid-request` beyond them). */
export const ANDI_APPEARANCE_LIMITS = Object.freeze({ colorLength: 64, fontFamilyLength: 128, minFontSize: 4, maxFontSize: 72 });

const COLOR_RE = /^(#[0-9a-fA-F]{3}|#[0-9a-fA-F]{6}|#[0-9a-fA-F]{8}|rgba?\(\s*[0-9.]+\s*,\s*[0-9.]+\s*,\s*[0-9.]+\s*(,\s*[0-9.]+\s*)?\))$/;
/** True for a colour an appearance request may carry. */
export function isAndiColor(v: unknown): v is string {
  return typeof v === 'string' && v.length <= ANDI_APPEARANCE_LIMITS.colorLength && COLOR_RE.test(v.trim());
}

function paletteProblem(v: unknown, tone: string): string | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return `palettes.${tone} must be an object`;
  const p = v as Record<string, unknown>;
  for (const key of ANDI_APPEARANCE_REQUIRED_TOKENS) if (p[key] === undefined) return `palettes.${tone}.${key} is required`;
  for (const key of ANDI_APPEARANCE_TOKENS) {
    if (p[key] !== undefined && !isAndiColor(p[key])) return `palettes.${tone}.${key} must be a colour`;
  }
  return null;
}

function fontProblem(v: unknown, role: string): string | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return `fonts.${role} must be an object`;
  const f = v as Record<string, unknown>;
  if (typeof f.family !== 'string' || !f.family || f.family.length > ANDI_APPEARANCE_LIMITS.fontFamilyLength || /[,"\n\r=;[\]]/.test(f.family)) {
    return `fonts.${role}.family must be a font family name`;
  }
  if (f.size !== undefined && !(typeof f.size === 'number' && f.size >= ANDI_APPEARANCE_LIMITS.minFontSize && f.size <= ANDI_APPEARANCE_LIMITS.maxFontSize)) {
    return `fonts.${role}.size must be ${ANDI_APPEARANCE_LIMITS.minFontSize} to ${ANDI_APPEARANCE_LIMITS.maxFontSize} pt`;
  }
  return null;
}

/** Why `value` (the request) is not a valid `appearance.apply`, or null when it is one. Unknown fields are ignored (forward compatibility). */
export function andiAppearanceProblem(value: unknown): string | null {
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
  if (r.accent !== undefined && !isAndiColor(r.accent)) return 'accent must be a colour';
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
export function asAndiAppearanceResult(value: unknown): AndiAppearanceResult | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const list = (x: unknown): string[] | null => (Array.isArray(x) && x.every((i) => typeof i === 'string') ? [...(x as string[])] : null);
  const applied = list(v.applied), restartRequired = list(v.restartRequired), unsupported = list(v.unsupported);
  if (!isInt(v.serial) || !applied || !restartRequired || !unsupported) return null;
  const out: AndiAppearanceResult = { serial: v.serial, applied, restartRequired, unsupported };
  if (v.adapters && typeof v.adapters === 'object' && !Array.isArray(v.adapters)) out.adapters = v.adapters as Record<string, unknown>;
  return out;
}

/** Why a request for one of this module's operations is malformed, or null (also for other modules' operations). Module-internal, like `andiPresentationRequestProblem`. */
export function andiAppearanceRequestProblem(op: string, r: Record<string, unknown>): string | null {
  return op === 'appearance.apply' ? andiAppearanceProblem(r) : null;
}
