/**
 * How the Shell draws an app's icon (Launcher, dock): the manifest's image
 * icon (`iconImage`, ADR 0052 of the native host) when it has one, else its
 * 1–3 character glyph `icon`, else the name's first letter.
 *
 * The kernel accepts only a PNG data URL for `iconImage` (core
 * types/iconImage.ts: PNG signature, size and side limits); the Shell checks
 * the prefix again and only ever puts it into an <img src>, where an image
 * cannot run code. Names and glyphs stay text nodes.
 */
const PNG_DATA_URL = 'data:image/png;base64,';

export interface AppIconSource { name: string; icon?: string | undefined; iconImage?: string | undefined }

/** The glyph: the manifest's `icon`, else the first letter of the name; upper case. */
export function appGlyph(m: AppIconSource): string {
  return (m.icon ?? m.name.charAt(0)).toUpperCase();
}

/** The image icon to show, or null (none, or not a PNG data URL). */
export function appIconImage(m: AppIconSource): string | null {
  return typeof m.iconImage === 'string' && m.iconImage.startsWith(PNG_DATA_URL) ? m.iconImage : null;
}

/**
 * The icon element for a tile: `<img class="<imageClass>" alt="">` with the
 * image, else `<span class="<glyphClass>" data-len>` with the glyph. An image
 * that fails to decode is replaced by the glyph.
 */
export function appIconNode(m: AppIconSource, glyphClass: string, imageClass: string, doc: Document = document): HTMLElement {
  const glyphNode = () => {
    const g = appGlyph(m);
    const span = doc.createElement('span');
    span.className = glyphClass;
    span.dataset['len'] = String(g.length);
    span.textContent = g;
    return span;
  };
  const src = appIconImage(m);
  if (!src) return glyphNode();
  const img = doc.createElement('img');
  img.className = imageClass;
  img.alt = '';
  img.draggable = false;
  img.decoding = 'async';
  img.src = src;
  img.addEventListener('error', () => img.replaceWith(glyphNode()), { once: true });
  return img;
}
