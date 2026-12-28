/**
 * Where an app overlay goes (owner, 2026-12-23: the shell keeps control of
 * every overlay's position and size). Pure maths, DOM-free: the overlay layer
 * (layer.ts) measures, this decides, the layer applies.
 *
 * All values are in one coordinate space (the layer's: body-local CSS px, see
 * lib/keyboard/floatGesture.ts `toLocal`). A box is put on the requested side
 * of its target, flipped to the opposite side when it does not fit there and
 * the opposite does, then clamped into the viewport above the bottom inset
 * (the Dock strip), so an app box never covers the Dock or leaves the screen.
 */
import type { OverlayPlacementName, OverlayOffset } from './types.ts';

export interface PRect { left: number; top: number; width: number; height: number }
export interface PSize { width: number; height: number }

export type Side = 'top' | 'bottom' | 'left' | 'right';

export interface PlaceInput {
  /** What the box attaches to; null: a viewport placement. */
  target: PRect | null;
  box: PSize;
  placement: OverlayPlacementName;
  offset?: OverlayOffset;
  viewport: PSize;
  /** Kept free at the bottom (the Dock strip). */
  bottomInset?: number;
  /** Kept free at the top (the status bar), for viewport placements only. */
  topInset?: number;
  margin?: number;
}

export interface PlaceResult {
  left: number;
  top: number;
  /** The placement used after a flip. */
  placement: OverlayPlacementName;
  /** The box's side that faces the target (where an arrow goes), or null (center, viewport). */
  side: Side | null;
  /** Where along that side the target's centre is, px from the side's start, clamped into the box. */
  arrowAt: number | null;
  flipped: boolean;
  clamped: boolean;
}

export const DEFAULT_GAP = 10;
export const DEFAULT_MARGIN = 8;

const OPPOSITE: Record<Side, Side> = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' };

function sideOf(p: OverlayPlacementName): Side | null {
  if (p === 'center') return null;
  return p.split('-')[0] as Side;
}

function alignOf(p: OverlayPlacementName): 'start' | 'end' | 'middle' {
  return p.endsWith('-start') ? 'start' : p.endsWith('-end') ? 'end' : 'middle';
}

function withSide(p: OverlayPlacementName, side: Side): OverlayPlacementName {
  const a = alignOf(p);
  if (side === 'left' || side === 'right') return side;
  return (a === 'middle' ? side : `${side}-${a}`) as OverlayPlacementName;
}

function gapOf(offset: OverlayOffset | undefined): number {
  return typeof offset === 'number' ? offset : DEFAULT_GAP;
}

function shiftOf(offset: OverlayOffset | undefined): { x: number; y: number } {
  return typeof offset === 'object' && offset ? { x: offset.x ?? 0, y: offset.y ?? 0 } : { x: 0, y: 0 };
}

/** The box's top-left on `side` of `t`, aligned as `placement` says. */
function at(t: PRect, box: PSize, placement: OverlayPlacementName, gap: number): { left: number; top: number } {
  const side = sideOf(placement);
  const align = alignOf(placement);
  const cx = t.left + t.width / 2 - box.width / 2;
  const cy = t.top + t.height / 2 - box.height / 2;
  const ax = align === 'start' ? t.left : align === 'end' ? t.left + t.width - box.width : cx;
  switch (side) {
    case 'top': return { left: ax, top: t.top - box.height - gap };
    case 'bottom': return { left: ax, top: t.top + t.height + gap };
    case 'left': return { left: t.left - box.width - gap, top: cy };
    case 'right': return { left: t.left + t.width + gap, top: cy };
    default: return { left: cx, top: cy };
  }
}

/** Whether the box at `p` fits inside the usable area on its own axis. */
function fits(p: { left: number; top: number }, box: PSize, side: Side, area: { minX: number; maxX: number; minY: number; maxY: number }): boolean {
  if (side === 'top') return p.top >= area.minY;
  if (side === 'bottom') return p.top + box.height <= area.maxY;
  if (side === 'left') return p.left >= area.minX;
  return p.left + box.width <= area.maxX;
}

function clamp(v: number, lo: number, hi: number): number {
  return hi < lo ? lo : Math.min(Math.max(v, lo), hi);
}

/** Place a box. */
export function placeBox(input: PlaceInput): PlaceResult {
  const margin = input.margin ?? DEFAULT_MARGIN;
  const { box, viewport } = input;
  const area = {
    minX: margin,
    maxX: viewport.width - margin,
    minY: margin + (input.target ? 0 : input.topInset ?? 0),
    maxY: viewport.height - (input.bottomInset ?? 0) - margin,
  };
  const shift = shiftOf(input.offset);
  let placement = input.placement;
  let flipped = false;
  let pos: { left: number; top: number };

  if (!input.target) {
    // A viewport placement: the box against the side of the usable area.
    const side = sideOf(placement);
    const align = alignOf(placement);
    const gap = typeof input.offset === 'number' ? input.offset : 0;
    const midX = (area.minX + area.maxX - box.width) / 2;
    const midY = (area.minY + area.maxY - box.height) / 2;
    const ax = align === 'start' ? area.minX : align === 'end' ? area.maxX - box.width : midX;
    if (side === 'top') pos = { left: ax, top: area.minY + gap };
    else if (side === 'bottom') pos = { left: ax, top: area.maxY - box.height - gap };
    else if (side === 'left') pos = { left: area.minX + gap, top: midY };
    else if (side === 'right') pos = { left: area.maxX - box.width - gap, top: midY };
    else pos = { left: midX, top: midY };
  } else {
    const gap = gapOf(input.offset);
    pos = at(input.target, box, placement, gap);
    const side = sideOf(placement);
    if (side && !fits(pos, box, side, area)) {
      const other = withSide(placement, OPPOSITE[side]);
      const alt = at(input.target, box, other, gap);
      if (fits(alt, box, OPPOSITE[side], area)) { placement = other; pos = alt; flipped = true; }
    }
  }

  const raw = { left: pos.left + shift.x, top: pos.top + shift.y };
  const left = clamp(raw.left, area.minX, area.maxX - box.width);
  const top = clamp(raw.top, area.minY, area.maxY - box.height);
  const clamped = left !== raw.left || top !== raw.top;

  let side: Side | null = null;
  let arrowAt: number | null = null;
  if (input.target && placement !== 'center') {
    // The box's side facing the target: the opposite of the placement side.
    side = OPPOSITE[sideOf(placement)!];
    const t = input.target;
    const along = side === 'top' || side === 'bottom'
      ? t.left + t.width / 2 - left
      : t.top + t.height / 2 - top;
    const len = side === 'top' || side === 'bottom' ? box.width : box.height;
    arrowAt = clamp(along, 12, len - 12);
  }
  return { left, top, placement, side, arrowAt, flipped, clamped };
}

/** A banner: the full usable width, at the top or bottom. */
export function placeBanner(input: { height: number; edge: 'top' | 'bottom'; viewport: PSize; bottomInset?: number; topInset?: number; margin?: number }): PRect {
  const margin = input.margin ?? DEFAULT_MARGIN;
  const width = Math.max(0, input.viewport.width - 2 * margin);
  const top = input.edge === 'top'
    ? margin + (input.topInset ?? 0)
    : input.viewport.height - (input.bottomInset ?? 0) - margin - input.height;
  return { left: margin, top: Math.max(margin, top), width, height: input.height };
}

/** A highlight ring or spotlight hole: the target grown by `pad`, kept on screen. */
export function ringRect(t: PRect, viewport: PSize, pad = 6): PRect {
  const left = Math.max(0, t.left - pad);
  const top = Math.max(0, t.top - pad);
  const right = Math.min(viewport.width, t.left + t.width + pad);
  const bottom = Math.min(viewport.height, t.top + t.height + pad);
  return { left, top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

/**
 * The SVG path of a spotlight: the whole viewport with the hole cut out
 * (even-odd fill). The dimmed area takes the pointer when the overlay blocks
 * outside; the hole never does.
 */
export function spotlightPath(viewport: PSize, hole: PRect | null, radius = 8): string {
  const outer = `M0 0H${viewport.width}V${viewport.height}H0Z`;
  if (!hole || hole.width <= 0 || hole.height <= 0) return outer;
  const r = Math.min(radius, hole.width / 2, hole.height / 2);
  const { left: x, top: y, width: w, height: h } = hole;
  const f = (v: number) => Math.round(v * 100) / 100;
  return `${outer}M${f(x + r)} ${f(y)}H${f(x + w - r)}A${r} ${r} 0 0 1 ${f(x + w)} ${f(y + r)}V${f(y + h - r)}A${r} ${r} 0 0 1 ${f(x + w - r)} ${f(y + h)}H${f(x + r)}A${r} ${r} 0 0 1 ${f(x)} ${f(y + h - r)}V${f(y + r)}A${r} ${r} 0 0 1 ${f(x + r)} ${f(y)}Z`;
}
