/**
 * The shell's presentation layers: one table of the stacking order of what the
 * shell paints over the desktop (owner, 2026-12-23: one generic mechanism for
 * every shell dialog, Shell Presentation Layer).
 *
 * The same values are CSS custom properties in styles/tokens.css
 * (`--aura-z-<name>`), so a surface's stylesheet says which layer it is on
 * instead of a bare number. test/presentation-arbiter.test.ts keeps the two in
 * step. Only the surfaces the presentation work touched use the tokens yet;
 * the others keep their literals until they are next changed.
 *
 * Native modal `<dialog>`s (the owner dialog, last window, terminal share)
 * sit in the browser's top layer, above every z-index: their order is the
 * presentation arbiter's (lib/presentation/arbiter.ts), not this table's.
 */

export const LAYERS = {
  /** Launcher and process-manager panels. */
  launcher: 1000,
  /** The Dock. */
  dock: 1050,
  /** About and Viewport (components/shell/nativeDialog.tsx). */
  shellDialog: 1055,
  /** Free-flight activities (lib/flight/layer.ts). */
  flight: 1062,
  /** The on-screen keyboard. */
  vkb: 1065,
  /** Notification pop-ups. */
  toast: 1070,
  /** Floating notification dialogues. */
  floatDialog: 1080,
  /** App overlays (the Overlay API, class `app` in the arbiter). */
  appOverlay: 1300,
  /** The auto-hide badge. */
  badge: 1870,
  /** System modals (AuraOS decisions and app system modals). */
  systemModal: 1900,
  /** The lock screen, above everything but the top layer. */
  lock: 2000,
} as const;

export type LayerName = keyof typeof LAYERS;

/** `shellDialog` → `--aura-z-shell-dialog`. */
export function layerToken(name: LayerName): string {
  return `--aura-z-${name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
}

/** The CSS value of a layer, with the number as fallback for a page without tokens.css. */
export function layerVar(name: LayerName): string {
  return `var(${layerToken(name)}, ${LAYERS[name]})`;
}
