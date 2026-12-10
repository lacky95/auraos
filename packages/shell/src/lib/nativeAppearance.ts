/**
 * Native appearance — projects the Aura Theme Manager's state to a native
 * host's ANDI provider (`appearance.apply`, ANDI 4), so native applications
 * follow the active theme, light/dark mode and accent.
 *
 * The Theme Manager stays the only authority: this module keeps no theme of
 * its own. It reads the selection the desktop page was rendered with (the
 * `aura-theme-id-*` and `aura-color-mode` meta tags, written by OSLayout from
 * the Theme Manager's store) and every later `theme:changed` / `mode:changed`
 * event, and resolves palettes through `ThemeManager` (`@aura/core/theme`).
 * `auto` is resolved like the page's CSS: by `prefers-color-scheme`.
 *
 * Only started when the ANDI provider declares `appearance` (an ordinary
 * browser has no provider and never gets here). Every send carries the full
 * state (no deltas); an unchanged state is not sent again; a failed send is
 * retried with a back-off, and the state is sent again when the OS event
 * socket reconnects.
 */
import { ThemeManager, type ColorMode, type ColorPalette, type OsTheme } from '@aura/core/theme';
import {
  ANDI_APPEARANCE_TOKENS,
  type AndiAppearancePalette, type AndiAppearanceResult, type AndiColorScheme, type AndiRefusal,
} from '@aura/core/andi';

/** What the Theme Manager selected: one theme per tone and the colour mode. */
export interface ThemeSelection {
  themeIdDark: string;
  themeIdLight: string;
  colorMode: ColorMode;
}

/** The body of `appearance.apply` without the envelope (interface, version, operation, target). */
export interface AppearanceBody {
  serial: number;
  colorScheme: AndiColorScheme;
  palettes: { dark: AndiAppearancePalette; light: AndiAppearancePalette };
  accent: string;
  windowControls: 'host';
}

const MODES: readonly ColorMode[] = ['light', 'dark', 'auto'];

/** The selection from the desktop page's meta tags; Theme Manager defaults for anything missing or unknown. */
export function selectionFromDocument(doc: Pick<Document, 'querySelector'>): ThemeSelection {
  const meta = (name: string) => doc.querySelector(`meta[name="${name}"]`)?.getAttribute('content') ?? '';
  const mode = meta('aura-color-mode') as ColorMode;
  return {
    themeIdDark: meta('aura-theme-id-dark') || ThemeManager.DEFAULT_THEME_ID_DARK,
    themeIdLight: meta('aura-theme-id-light') || ThemeManager.DEFAULT_THEME_ID_LIGHT,
    colorMode: MODES.includes(mode) ? mode : ThemeManager.DEFAULT_COLOR_MODE,
  };
}

/** A theme or mode event's selection, or null when it carries none. */
export function selectionFromEvent(ev: unknown, current: ThemeSelection): ThemeSelection | null {
  if (!ev || typeof ev !== 'object') return null;
  const e = ev as Record<string, unknown>;
  const next: ThemeSelection = {
    themeIdDark: typeof e.themeIdDark === 'string' && e.themeIdDark ? e.themeIdDark : current.themeIdDark,
    themeIdLight: typeof e.themeIdLight === 'string' && e.themeIdLight ? e.themeIdLight : current.themeIdLight,
    colorMode: MODES.includes(e.colorMode as ColorMode) ? e.colorMode as ColorMode : current.colorMode,
  };
  return next;
}

/** The theme of one tone, as the Theme Manager resolves it (falls back to the tone's default). */
function themeOf(id: string, tone: AndiColorScheme): OsTheme {
  const wanted = ThemeManager.getTheme(id);
  if (wanted && wanted.tone === tone) return wanted;
  return ThemeManager.getTheme(ThemeManager.getDefaultForTone(tone)) ?? ThemeManager.getTheme(ThemeManager.DEFAULT_THEME_ID)!;
}

function tokensOf(palette: ColorPalette): AndiAppearancePalette {
  const out: AndiAppearancePalette = {};
  for (const key of ANDI_APPEARANCE_TOKENS) out[key] = palette[key];
  return out;
}

/** The colour scheme a selection resolves to; `auto` follows `prefers-color-scheme` like the page's CSS. */
export function resolvedScheme(sel: ThemeSelection, prefersDark: boolean): AndiColorScheme {
  if (sel.colorMode === 'auto') return prefersDark ? 'dark' : 'light';
  return sel.colorMode;
}

/**
 * The full appearance for a selection: both tones' palettes (Aura design
 * tokens), the resolved scheme, the accent (the active theme's primary) and
 * `windowControls: 'host'` (AuraOS draws the window frame and its controls).
 * Fonts are not sent: the Theme Manager has no font preference.
 */
export function appearanceOf(sel: ThemeSelection, prefersDark: boolean, serial: number): AppearanceBody {
  const dark = themeOf(sel.themeIdDark, 'dark');
  const light = themeOf(sel.themeIdLight, 'light');
  const colorScheme = resolvedScheme(sel, prefersDark);
  return {
    serial,
    colorScheme,
    palettes: { dark: tokensOf(dark.palette), light: tokensOf(light.palette) },
    accent: (colorScheme === 'dark' ? dark : light).palette.primary,
    windowControls: 'host',
  };
}

export type AppearanceSend = (body: AppearanceBody) => Promise<{ ok: true; value: AndiAppearanceResult } | { ok: false; refusal: AndiRefusal }>;

export interface NativeAppearanceDeps {
  /** The selection the page was rendered with. */
  initial: ThemeSelection;
  /** `appearance.apply` to the provider's target (lib/nativeConnectors). */
  send: AppearanceSend;
  /** Subscribes to theme and mode events; returns the unsubscribe function. */
  onThemeEvent: (cb: (ev: unknown) => void) => () => void;
  /** Called when the OS event socket reconnects; returns the unsubscribe function. */
  onReconnect?: (cb: () => void) => () => void;
  /** `prefers-color-scheme: dark`, for `auto`. */
  prefersDark?: { matches: boolean; addEventListener?: (type: 'change', cb: () => void) => void; removeEventListener?: (type: 'change', cb: () => void) => void } | null;
  log?: (...a: unknown[]) => void;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}

export interface NativeAppearance {
  /** The body last sent successfully, if any (for diagnostics and tests). */
  lastApplied(): AppearanceBody | null;
  stop(): void;
}

/** First retry after a failed send; doubled up to `RETRY_MAX_MS`. */
export const RETRY_FIRST_MS = 2000;
export const RETRY_MAX_MS = 60000;

const sameState = (a: AppearanceBody | null, b: AppearanceBody): boolean =>
  !!a && JSON.stringify({ ...a, serial: 0 }) === JSON.stringify({ ...b, serial: 0 });

export function startNativeAppearance(deps: NativeAppearanceDeps): NativeAppearance {
  const log = deps.log ?? ((...a: unknown[]) => console.info('[appearance]', ...a));
  const setT = deps.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearT = deps.clearTimeout ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  let selection = deps.initial;
  let serial = 0;
  let applied: AppearanceBody | null = null;
  let inFlight = false;
  let pending = false;
  let force = false;
  let retryMs = RETRY_FIRST_MS;
  let retryTimer: unknown = null;
  let stopped = false;

  const publish = async (): Promise<void> => {
    if (stopped) return;
    if (inFlight) { pending = true; return; }
    const body = appearanceOf(selection, !!deps.prefersDark?.matches, ++serial);
    if (!force && sameState(applied, body)) return;
    force = false;
    inFlight = true;
    const result = await deps.send(body);
    inFlight = false;
    if (stopped) return;
    if (result.ok) {
      applied = body;
      retryMs = RETRY_FIRST_MS;
      const r = result.value;
      if (r.restartRequired.length || r.unsupported.length) {
        log(`${body.colorScheme}: applied [${r.applied.join(', ')}]; after an app restart [${r.restartRequired.join(', ')}]; unsupported [${r.unsupported.join(', ')}]`);
      }
    } else {
      log('not applied:', result.refusal.code, result.refusal.message);
      // A malformed request will not get better by repeating it.
      if (result.refusal.code !== 'invalid-request' && result.refusal.code !== 'unauthorized-caller') {
        if (retryTimer) clearT(retryTimer);
        retryTimer = setT(() => { retryTimer = null; force = true; void publish(); }, retryMs);
        retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
      }
    }
    if (pending) { pending = false; void publish(); }
  };

  const offTheme = deps.onThemeEvent((ev) => {
    const next = selectionFromEvent(ev, selection);
    if (!next) return;
    selection = next;
    void publish();
  });
  const offReconnect = deps.onReconnect?.(() => { force = true; void publish(); });
  const onScheme = () => { if (selection.colorMode === 'auto') void publish(); };
  deps.prefersDark?.addEventListener?.('change', onScheme);
  void publish();

  return {
    lastApplied: () => applied,
    stop: () => {
      stopped = true;
      offTheme();
      offReconnect?.();
      deps.prefersDark?.removeEventListener?.('change', onScheme);
      if (retryTimer) clearT(retryTimer);
    },
  };
}
