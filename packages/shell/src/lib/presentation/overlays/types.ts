/**
 * The overlay shapes the page works with: the JSON GET /api/overlays returns,
 * as validated by core's contract (core presentation/overlays.ts). Kept here
 * as plain types so the page's bundle never imports @aura/core (and zod).
 * Web Shell sector: no server imports.
 */
export type OverlayPlacementName =
  | 'top' | 'top-start' | 'top-end' | 'bottom' | 'bottom-start' | 'bottom-end' | 'left' | 'right' | 'center';

export type OverlayOffset = number | { x?: number; y?: number };

export type OverlayPositionView =
  | { anchor: string; placement: OverlayPlacementName; offset?: OverlayOffset; fallback?: OverlayPlacementName | 'hidden' }
  | { absolute: { x: number; y: number; w: number; h: number }; placement?: OverlayPlacementName; offset?: OverlayOffset }
  | { viewport: OverlayPlacementName; offset?: OverlayOffset };

export type OverlayContentView =
  | { mode: 'native'; title?: string; body: string; buttons: Array<{ id: string; label: string; primary?: boolean }>; step?: { index: number; total: number } }
  | { mode: 'html'; html: string }
  | { mode: 'frame'; path: string; width: number; height: number };

export interface OverlayView {
  id: string;
  appId: string;
  instanceId: string;
  /** The app's name and icon as the shell knows them (never the overlay's own words). */
  appName: string;
  appIcon?: string;
  spec: {
    type: 'highlight' | 'spotlight' | 'popover' | 'arrow' | 'banner' | 'custom';
    position: OverlayPositionView;
    content?: OverlayContentView;
    dismissible: boolean;
    blockOutside: boolean;
    ttlMs?: number;
    group?: string;
  };
  createdAt: number;
  updatedAt: number;
}
