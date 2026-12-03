/**
 * An app's image icon (`manifest.iconImage`; ADR 0052 of the native host):
 * an optional picture beside the 1–3 character glyph `icon`, which stays the
 * fallback everywhere an image can't be shown.
 *
 * The one accepted form is a PNG data URL, `data:image/png;base64,<…>`:
 *   - PNG only (MIME whitelist of one). No SVG: an SVG is a document that can
 *     carry script and external references, so a provider rasterizes vector
 *     icons itself and AuraOS never parses or serves one;
 *   - at most ICON_IMAGE_MAX_BYTES decoded, square or not, each side
 *     1..ICON_IMAGE_MAX_SIDE pixels (read from the IHDR chunk);
 *   - checked structurally only (signature, IHDR); the browser decodes it in
 *     an <img>, where an image never runs code. Runs in Node and browsers.
 *
 * Foundation leaf: no imports.
 */

export const ICON_IMAGE_PREFIX = 'data:image/png;base64,';
/** Largest decoded PNG. */
export const ICON_IMAGE_MAX_BYTES = 48 * 1024;
/** Largest width or height in pixels. */
export const ICON_IMAGE_MAX_SIDE = 256;
/** Largest data URL (the base64 of ICON_IMAGE_MAX_BYTES plus the prefix). */
export const ICON_IMAGE_MAX_URL = ICON_IMAGE_PREFIX.length + Math.ceil(ICON_IMAGE_MAX_BYTES / 3) * 4;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

export interface IconImageInfo { mime: 'image/png'; width: number; height: number; bytes: number }

/** The image's facts when `url` is an acceptable icon image, else null (never throws). */
export function iconImageInfo(url: unknown): IconImageInfo | null {
  if (typeof url !== 'string' || url.length > ICON_IMAGE_MAX_URL || !url.startsWith(ICON_IMAGE_PREFIX)) return null;
  const b64 = url.slice(ICON_IMAGE_PREFIX.length);
  if (b64.length === 0 || b64.length % 4 !== 0 || !BASE64.test(b64)) return null;
  const bytes = b64.length / 4 * 3 - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0);
  if (bytes < 33 || bytes > ICON_IMAGE_MAX_BYTES) return null;
  // Only the head is decoded (signature + IHDR): 33 bytes = 44 base64 characters.
  let head: string;
  try { head = atob(b64.slice(0, 44)); } catch { return null; }
  for (let i = 0; i < PNG_SIGNATURE.length; i++) if (head.charCodeAt(i) !== PNG_SIGNATURE[i]) return null;
  const u32 = (at: number) => ((head.charCodeAt(at) << 24) >>> 0) + (head.charCodeAt(at + 1) << 16) + (head.charCodeAt(at + 2) << 8) + head.charCodeAt(at + 3);
  // The first chunk is IHDR, 13 bytes: width, height (big-endian u32), …
  if (u32(8) !== 13 || head.slice(12, 16) !== 'IHDR') return null;
  const width = u32(16), height = u32(20);
  if (width < 1 || height < 1 || width > ICON_IMAGE_MAX_SIDE || height > ICON_IMAGE_MAX_SIDE) return null;
  return { mime: 'image/png', width, height, bytes };
}

export function isIconImage(url: unknown): url is string {
  return iconImageInfo(url) !== null;
}
