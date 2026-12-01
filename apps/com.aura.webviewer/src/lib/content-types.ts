// Cached content: which view a content type gets, the extension a type is
// stored under, and the file-path rule. Pure, no DOM and no node imports:
// the server (content store, MCP) and the page (viewer) share it.

export type ContentKind = 'markdown' | 'json' | 'yaml' | 'xml' | 'html' | 'code' | 'text' | 'image' | 'other';

export interface KindInfo {
  kind: ContentKind;
  /** CodeMirror language for `code` (and the code view of markdown/json/yaml/xml). */
  lang?: 'javascript' | 'css' | 'python' | 'shell' | 'markdown' | 'json' | 'yaml' | 'xml' | 'html';
}

const BY_TYPE: Record<string, KindInfo> = {
  'text/markdown': { kind: 'markdown', lang: 'markdown' },
  'text/x-markdown': { kind: 'markdown', lang: 'markdown' },
  'application/json': { kind: 'json', lang: 'json' },
  'application/yaml': { kind: 'yaml', lang: 'yaml' },
  'application/x-yaml': { kind: 'yaml', lang: 'yaml' },
  'text/yaml': { kind: 'yaml', lang: 'yaml' },
  'text/x-yaml': { kind: 'yaml', lang: 'yaml' },
  'application/xml': { kind: 'xml', lang: 'xml' },
  'text/xml': { kind: 'xml', lang: 'xml' },
  'text/html': { kind: 'html', lang: 'html' },
  'text/javascript': { kind: 'code', lang: 'javascript' },
  'application/javascript': { kind: 'code', lang: 'javascript' },
  'application/typescript': { kind: 'code', lang: 'javascript' },
  'text/css': { kind: 'code', lang: 'css' },
  'text/x-python': { kind: 'code', lang: 'python' },
  'application/x-sh': { kind: 'code', lang: 'shell' },
  'text/x-shellscript': { kind: 'code', lang: 'shell' },
  'text/plain': { kind: 'text' },
  'text/csv': { kind: 'text' },
};

const BY_EXT: Record<string, string> = {
  md: 'text/markdown', markdown: 'text/markdown',
  json: 'application/json',
  yaml: 'application/yaml', yml: 'application/yaml',
  xml: 'application/xml', xsd: 'application/xml', xsl: 'application/xml',
  html: 'text/html', htm: 'text/html',
  js: 'text/javascript', mjs: 'text/javascript', cjs: 'text/javascript', ts: 'application/typescript',
  tsx: 'application/typescript', jsx: 'text/javascript',
  css: 'text/css', py: 'text/x-python', sh: 'application/x-sh',
  txt: 'text/plain', log: 'text/plain', csv: 'text/csv',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  pdf: 'application/pdf',
};

/** The bare media type: lower case, no parameters (`text/plain; charset=utf-8` → `text/plain`). */
export function baseType(contentType: string): string {
  return String(contentType).split(';', 1)[0]!.trim().toLowerCase();
}

/** A well-formed `type/subtype`, or null. */
export function validContentType(contentType: unknown): string | null {
  if (typeof contentType !== 'string' || contentType.length > 200) return null;
  const t = baseType(contentType);
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(t) ? t : null;
}

export function kindOf(contentType: string): KindInfo {
  const t = baseType(contentType);
  if (BY_TYPE[t]) return BY_TYPE[t]!;
  if (t.startsWith('image/')) return { kind: 'image' };
  if (t.endsWith('+json')) return { kind: 'json', lang: 'json' };
  if (t.endsWith('+yaml')) return { kind: 'yaml', lang: 'yaml' };
  if (t.endsWith('+xml')) return { kind: 'xml', lang: 'xml' };
  if (t.startsWith('text/')) return { kind: 'text' };
  return { kind: 'other' };
}

/** Content type for a file name's extension; `application/octet-stream` when unknown. */
export function typeForPath(path: string): string {
  const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase();
  return (ext && BY_EXT[ext]) || 'application/octet-stream';
}

/** The extension a content type is stored under when the caller names no path. */
export function extFor(contentType: string): string {
  const t = baseType(contentType);
  for (const [ext, type] of Object.entries(BY_EXT)) if (type === t) return ext;
  const k = kindOf(t).kind;
  return k === 'json' ? 'json' : k === 'yaml' ? 'yaml' : k === 'xml' ? 'xml' : t.startsWith('text/') ? 'txt' : 'bin';
}

/** Text kinds the viewer reads as text (everything except images and other binaries). */
export const isTextKind = (k: ContentKind) => k !== 'image' && k !== 'other';

// ---- file paths ------------------------------------------------------------

export const MAX_PATH = 200;
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9 ._-]*$/;

/**
 * A cached file's path, normalised (`notes/a.md`), or null. Relative to the
 * content store, never outside it: no `..`, no empty or hidden segments
 * (`.meta`), letters, digits, space, `._-` only, at most 12 levels.
 */
export function normalizePath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const parts = raw.trim().replace(/\\/g, '/').split('/').filter((p) => p !== '' && p !== '.');
  if (!parts.length || parts.length > 12) return null;
  for (const p of parts) if (!SEGMENT.test(p) || p.length > 100 || p.endsWith(' ')) return null;
  const path = parts.join('/');
  return path.length <= MAX_PATH ? path : null;
}

/** The address of a cached file: `file:///notes/a.md`. */
export function fileAddress(path: string): string {
  return 'file:///' + path.split('/').map(encodeURIComponent).join('/');
}

/** The cached file an address names (`file:///a.md`, `file:/a.md`, `/a.md`), or null. */
export function pathFromAddress(raw: string): string | null {
  const s = String(raw).trim();
  let p: string;
  if (/^file:/i.test(s)) {
    const rest = s.replace(/^file:(\/\/)?/i, '');
    // file://host/... has no meaning here: only the local store.
    if (/^file:\/\/[^/]/i.test(s)) return null;
    p = rest;
  } else if (s.startsWith('/') && !s.startsWith('//')) {
    p = s;
  } else {
    return null;
  }
  p = p.split(/[?#]/, 1)[0]!;
  try { p = decodeURIComponent(p); } catch { return null; }
  return normalizePath(p);
}
