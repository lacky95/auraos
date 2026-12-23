/**
 * Records the last pointer kind on <html data-pointer="mouse|pen|touch">, so
 * hover-only styling can skip fingers but keep mouse and pen (iPad Pencil,
 * S Pen). `(pointer: coarse)` can't tell them apart on a tablet with a pen.
 */
export type PointerKind = 'mouse' | 'pen' | 'touch';

export function lastPointerKind(): PointerKind {
  const v = document.documentElement.dataset['pointer'];
  return v === 'touch' || v === 'pen' ? v : 'mouse';
}

function track(e: PointerEvent): void {
  const kind = e.pointerType === 'touch' || e.pointerType === 'pen' ? e.pointerType : 'mouse';
  if (document.documentElement.dataset['pointer'] !== kind) document.documentElement.dataset['pointer'] = kind;
}

if (typeof window !== 'undefined') {
  window.addEventListener('pointerover', track, { capture: true, passive: true });
  window.addEventListener('pointerdown', track, { capture: true, passive: true });
}
