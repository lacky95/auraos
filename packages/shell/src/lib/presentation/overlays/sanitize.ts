/**
 * The overlay HTML sanitizer (owner, 2026-12-23: the Shell Overlay API's
 * `html` content mode is sanitized, passive HTML). DOM-free, so the shell's
 * server (lib/overlays/service.ts, on every create and update) and the overlay
 * layer in the page (before it fills the overlay's closed shadow root) run the
 * same code with the same allowlist.
 *
 * Why our own and not a library: the shell has none (the notification
 * markdown has no HTML node at all, lib/notifications/markdown.ts), and a
 * strict allowlist over a small tokenizer is easy to keep right. The output is
 * re-serialized from tokens, never passed through: every kept text is
 * escaped again, every kept attribute is rebuilt from its decoded value.
 *
 * Kept: a fixed set of passive tags (text structure, lists, tables, links,
 * images), a fixed set of attributes per tag, and inline `style` limited to
 * a list of layout and colour properties whose values carry no URL, no
 * function other than colour and `var()`, no escape and no comment.
 * Dropped with their content: script, style, iframe, object, embed, form and
 * its controls, svg, math, template, noscript, media and every other
 * active or foreign element. Dropped without their content: any other tag
 * (its text stays). Always dropped: comments, doctypes, processing
 * instructions, every `on*` attribute, `id` and `name` (no DOM clobbering),
 * `srcset`, `target`, `formaction`, and every URL whose scheme is not https
 * (links also mailto). Images load only from https and never send a referrer.
 * Nesting is capped; unclosed tags are closed at the end.
 */

const PASSIVE_TAGS = new Set([
  'p', 'br', 'hr', 'b', 'strong', 'i', 'em', 'u', 's', 'del', 'ins', 'small', 'mark', 'sub', 'sup',
  'code', 'pre', 'kbd', 'samp', 'blockquote', 'q', 'abbr', 'cite',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'span', 'div', 'section', 'article', 'header', 'footer', 'figure', 'figcaption',
  'table', 'caption', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
  'a', 'img',
]);

const VOID_TAGS = new Set(['br', 'hr', 'img']);

/** Removed together with everything inside them. */
const DROP_WITH_CONTENT = new Set([
  'script', 'style', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'param',
  'form', 'input', 'button', 'select', 'option', 'optgroup', 'textarea', 'datalist', 'output', 'fieldset', 'legend', 'label',
  'svg', 'math', 'template', 'noscript', 'noembed', 'noframes', 'xmp', 'plaintext', 'title', 'head',
  'audio', 'video', 'source', 'track', 'picture', 'canvas', 'map', 'area', 'portal', 'dialog', 'slot',
  'link', 'meta', 'base', 'xml',
]);

/** Elements whose content the HTML parser reads as raw text: skipped up to their end tag. */
const RAW_TEXT = new Set(['script', 'style', 'iframe', 'textarea', 'title', 'xmp', 'noembed', 'noframes', 'noscript', 'plaintext']);

const GLOBAL_ATTRS = new Set(['class', 'title', 'lang', 'dir', 'style', 'aria-label', 'aria-hidden', 'aria-describedby']);
const TAG_ATTRS: Record<string, ReadonlySet<string>> = {
  a: new Set(['href']),
  img: new Set(['src', 'alt', 'width', 'height']),
  td: new Set(['colspan', 'rowspan', 'align']),
  th: new Set(['colspan', 'rowspan', 'align', 'scope']),
  ol: new Set(['start', 'reversed']),
};

/** CSS properties `style` may set. Nothing that positions out of the box or loads anything. */
const STYLE_PROPS = new Set([
  'color', 'background-color', 'opacity',
  'font-weight', 'font-style', 'font-size', 'font-family', 'line-height', 'letter-spacing',
  'text-align', 'text-decoration', 'text-transform', 'white-space', 'word-break', 'vertical-align',
  'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'border', 'border-top', 'border-right', 'border-bottom', 'border-left', 'border-color', 'border-width', 'border-style', 'border-radius',
  'width', 'max-width', 'min-width', 'height', 'max-height', 'min-height',
  'display', 'flex', 'flex-direction', 'flex-wrap', 'align-items', 'justify-content', 'gap', 'list-style',
]);
const DISPLAY_VALUES = new Set(['block', 'inline', 'inline-block', 'flex', 'inline-flex', 'none', 'list-item', 'grid']);
/** Characters a kept style value may use. No backslash, quote, slash, angle bracket, at, semicolon or brace. */
const STYLE_VALUE = /^[#a-zA-Z0-9 .,%()+-]*$/;
const STYLE_FUNCTION = /([a-zA-Z-]+)\s*\(/g;
const STYLE_FUNCTIONS_OK = new Set(['rgb', 'rgba', 'hsl', 'hsla', 'var', 'calc']);

export const SANITIZE_MAX_DEPTH = 32;

const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'', nbsp: ' ', colon: ':', tab: '\t', newline: '\n' };

/** Decode character references (named: a small set; numeric: all). Unknown ones stay as typed. */
export function decodeEntities(s: string): string {
  return s.replace(/&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z]{2,8});?/g, (m, ref: string) => {
    if (ref[0] === '#') {
      const n = ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      if (!Number.isFinite(n) || n <= 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return '�';
      return String.fromCodePoint(n);
    }
    const v = NAMED_ENTITIES[ref.toLowerCase()];
    return v ?? m;
  });
}

function escapeText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(s: string): string {
  return escapeText(s).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** An absolute https URL (or mailto, for links), as its normalized href; null for anything else. */
export function safeOverlayUrl(raw: string, opts: { mailto?: boolean } = {}): string | null {
  // Browsers ignore ASCII whitespace and control characters inside a URL's scheme.
  const s = raw.replace(/[\u0000- \u007f-\u009f]+/g, '');
  if (!s) return null;
  let u: URL;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol === 'https:' && u.hostname) return u.href;
  if (opts.mailto && u.protocol === 'mailto:') return u.href;
  return null;
}

/** A sanitized `style` value: only allowed properties with plain values; '' when nothing is left. */
export function sanitizeStyle(raw: string): string {
  const out: string[] = [];
  for (const decl of raw.split(';')) {
    const i = decl.indexOf(':');
    if (i < 0) continue;
    const prop = decl.slice(0, i).trim().toLowerCase();
    const value = decl.slice(i + 1).trim().replace(/\s*!important\s*$/i, '');
    if (!STYLE_PROPS.has(prop) || !value || value.length > 200) continue;
    if (!STYLE_VALUE.test(value)) continue;
    const lower = value.toLowerCase();
    if (/expression|url|image|attr|element|paint|javascript/.test(lower)) continue;
    let fnOk = true;
    for (const m of lower.matchAll(STYLE_FUNCTION)) if (!STYLE_FUNCTIONS_OK.has(m[1]!)) { fnOk = false; break; }
    if (!fnOk) continue;
    // var() only reads the theme's tokens (--aura-*): no other custom property.
    if ([...lower.matchAll(/var\(\s*([^),\s]*)/g)].some((m) => !/^--aura-[a-z0-9-]+$/.test(m[1]!))) continue;
    if (prop === 'display' && !DISPLAY_VALUES.has(lower)) continue;
    out.push(`${prop}: ${value}`);
  }
  return out.join('; ');
}

interface Attr { name: string; value: string }

/** Parse the attributes between a tag name and its `>`. */
function parseAttrs(src: string): Attr[] {
  const attrs: Attr[] = [];
  const re = /([^\s"'>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const name = m[1]!.toLowerCase();
    const value = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
    if (!attrs.some((a) => a.name === name)) attrs.push({ name, value });
  }
  return attrs;
}

function keepAttrs(tag: string, attrs: Attr[]): string {
  const allowed = TAG_ATTRS[tag];
  const out: string[] = [];
  for (const { name, value } of attrs) {
    if (!(GLOBAL_ATTRS.has(name) || allowed?.has(name))) continue;
    let v: string | null = value;
    switch (name) {
      case 'href': v = safeOverlayUrl(value, { mailto: true }); break;
      case 'src': v = safeOverlayUrl(value); break;
      case 'style': v = sanitizeStyle(value) || null; break;
      case 'width': case 'height': v = /^\d{1,4}$/.test(value.trim()) ? value.trim() : null; break;
      case 'colspan': case 'rowspan': case 'start': v = /^\d{1,3}$/.test(value.trim()) ? value.trim() : null; break;
      case 'reversed': v = ''; break;
      case 'align': v = /^(left|right|center)$/i.test(value.trim()) ? value.trim().toLowerCase() : null; break;
      case 'scope': v = /^(row|col|rowgroup|colgroup)$/i.test(value.trim()) ? value.trim().toLowerCase() : null; break;
      case 'dir': v = /^(ltr|rtl|auto)$/i.test(value.trim()) ? value.trim().toLowerCase() : null; break;
      case 'aria-hidden': v = value.trim() === 'true' ? 'true' : null; break;
      case 'class': v = value.split(/\s+/).filter((c) => /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(c)).slice(0, 8).join(' ') || null; break;
      default: v = value.slice(0, 500);
    }
    if (v === null) continue;
    out.push(v === '' && name === 'reversed' ? ' reversed' : ` ${name}="${escapeAttr(v)}"`);
  }
  // A link opens only through the shell (the overlay layer intercepts the click); an image sends no referrer.
  if (tag === 'img') {
    if (!out.some((a) => a.startsWith(' src='))) return '\u0000';
    out.push(' referrerpolicy="no-referrer"', ' loading="lazy"', ' decoding="async"');
  }
  if (tag === 'a' && out.some((a) => a.startsWith(' href='))) out.push(' rel="noopener noreferrer"');
  return out.join('');
}

/**
 * Sanitize overlay HTML. Pure and deterministic: the same input gives the same
 * output on the server and in the page, and sanitizing the output again
 * changes nothing.
 */
export function sanitizeOverlayHtml(input: string): string {
  const src = String(input ?? '');
  let out = '';
  const stack: string[] = [];
  /** Inside an element dropped with its content: its name and how deep. */
  let dropping: { tag: string; depth: number } | null = null;
  let i = 0;
  const n = src.length;

  const text = (t: string) => { if (!dropping && t) out += escapeText(decodeEntities(t)); };

  while (i < n) {
    const lt = src.indexOf('<', i);
    if (lt < 0) { text(src.slice(i)); break; }
    text(src.slice(i, lt));
    i = lt;
    if (src.startsWith('<!--', i)) {
      const end = src.indexOf('-->', i + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    const c = src[i + 1] ?? '';
    if (c === '!' || c === '?') {
      const end = src.indexOf('>', i + 2);
      i = end < 0 ? n : end + 1;
      continue;
    }
    const isEnd = c === '/';
    const nameStart = isEnd ? i + 2 : i + 1;
    const nm = /^[A-Za-z][A-Za-z0-9-]*/.exec(src.slice(nameStart, nameStart + 64));
    if (!nm) {
      // Not a tag: a literal '<' (an end tag without a name is skipped, as browsers do).
      if (isEnd) { const end = src.indexOf('>', i); i = end < 0 ? n : end + 1; continue; }
      text('<');
      i += 1;
      continue;
    }
    const tag = nm[0]!.toLowerCase();
    // The tag runs to the first '>' outside quotes.
    let j = nameStart + nm[0]!.length;
    let quote = '';
    for (; j < n; j++) {
      const ch = src[j]!;
      if (quote) { if (ch === quote) quote = ''; continue; }
      if (ch === '"' || ch === '\'') { quote = ch; continue; }
      if (ch === '>') break;
    }
    const inner = src.slice(nameStart + nm[0]!.length, j);
    i = j < n ? j + 1 : n;

    if (dropping) {
      if (tag === dropping.tag) {
        if (isEnd) { dropping.depth -= 1; if (dropping.depth === 0) dropping = null; }
        else if (!/\/\s*$/.test(inner)) dropping.depth += 1;
      }
      continue;
    }

    if (isEnd) {
      if (!PASSIVE_TAGS.has(tag) || VOID_TAGS.has(tag)) continue;
      const at = stack.lastIndexOf(tag);
      if (at < 0) continue;
      while (stack.length > at) out += `</${stack.pop()}>`;
      continue;
    }

    if (RAW_TEXT.has(tag)) {
      // Its content is raw text up to the matching end tag: skip all of it.
      const close = new RegExp(`</${tag}\\s*>`, 'i').exec(src.slice(i));
      i = close ? i + close.index + close[0].length : n;
      continue;
    }
    if (DROP_WITH_CONTENT.has(tag)) {
      if (!/\/\s*$/.test(inner) && !VOID_TAGS.has(tag) && !['input', 'param', 'source', 'track', 'area', 'link', 'meta', 'base', 'embed', 'frame'].includes(tag)) {
        dropping = { tag, depth: 1 };
      }
      continue;
    }
    if (!PASSIVE_TAGS.has(tag)) continue;

    const attrs = keepAttrs(tag, parseAttrs(inner));
    if (attrs === '\u0000') continue;
    if (VOID_TAGS.has(tag)) { out += `<${tag}${attrs}>`; continue; }
    if (stack.length >= SANITIZE_MAX_DEPTH) continue;
    out += `<${tag}${attrs}>`;
    stack.push(tag);
  }
  while (stack.length) out += `</${stack.pop()}>`;
  return out;
}
