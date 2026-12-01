// Content cached on the Webviewer side (MCP `set_content`): files under the
// instance's data dir, `files/<path>`, with the content type in a sidecar
// record under `files-meta/<path>.json`. Paths go through normalizePath
// (lib/content-types.ts), so nothing is read or written outside `files/`.
// Writes land atomically (tmp + rename), like browse-store.ts.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { getAppContext } from '@aura/app-sdk';
import { extFor, kindOf, normalizePath, typeForPath, validContentType, type ContentKind } from './content-types.ts';

export const MAX_BYTES = 10 * 1024 * 1024;

export interface FileMeta { path: string; contentType: string; kind: ContentKind; size: number; updatedAt: number }

export type ContentErrorCode = 'invalid-path' | 'invalid-type' | 'too-large' | 'not-found' | 'invalid-content';

export class ContentError extends Error {
  readonly code: ContentErrorCode;
  constructor(code: ContentErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

const root = (base = getAppContext().dataDir) => ({ files: path.join(base, 'files'), meta: path.join(base, 'files-meta') });

function checked(p: unknown): string {
  const n = normalizePath(p);
  if (!n) throw new ContentError('invalid-path', 'path must be relative (a/b.md): letters, digits, space and ._- per segment, no hidden segments or "..", at most 200 characters');
  return n;
}

async function atomicWrite(file: string, data: Buffer | string) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await fs.writeFile(tmp, data);
  await fs.rename(tmp, file);
}

export interface PutInput { content: string; contentType: string; path?: string; encoding?: 'utf8' | 'base64' }

/** Store content; returns its meta. A missing path gets `mcp/<id>.<ext>`. */
export async function putContent(input: PutInput, base?: string): Promise<FileMeta> {
  const type = validContentType(input.contentType);
  if (!type) throw new ContentError('invalid-type', 'contentType must be a media type such as text/markdown or application/json');
  if (typeof input.content !== 'string') throw new ContentError('invalid-content', 'content must be a string');
  const encoding = input.encoding ?? 'utf8';
  if (encoding === 'base64' && !/^[A-Za-z0-9+/\s]*={0,2}\s*$/.test(input.content)) {
    throw new ContentError('invalid-content', 'content is not valid base64');
  }
  const bytes = Buffer.from(input.content, encoding);
  if (bytes.length > MAX_BYTES) throw new ContentError('too-large', `content is ${bytes.length} bytes; at most ${MAX_BYTES}`);
  const p = input.path === undefined || input.path === '' ? `mcp/${randomUUID().slice(0, 12)}.${extFor(type)}` : checked(input.path);
  const r = root(base);
  const meta: FileMeta = { path: p, contentType: type, kind: kindOf(type).kind, size: bytes.length, updatedAt: Date.now() };
  await atomicWrite(path.join(r.files, p), bytes);
  await atomicWrite(path.join(r.meta, `${p}.json`), JSON.stringify(meta));
  return meta;
}

/** Meta of a stored file (type from its record, else from its extension), or null. */
export async function statContent(p: unknown, base?: string): Promise<FileMeta | null> {
  const n = normalizePath(p);
  if (!n) return null;
  const r = root(base);
  let size: number;
  try {
    const st = await fs.stat(path.join(r.files, n));
    if (!st.isFile()) return null;
    size = st.size;
  } catch { return null; }
  let contentType = typeForPath(n);
  let updatedAt = 0;
  try {
    const rec = JSON.parse(await fs.readFile(path.join(r.meta, `${n}.json`), 'utf8')) as Partial<FileMeta>;
    contentType = validContentType(rec.contentType) ?? contentType;
    updatedAt = typeof rec.updatedAt === 'number' ? rec.updatedAt : 0;
  } catch { /* no record: the extension decides */ }
  return { path: n, contentType, kind: kindOf(contentType).kind, size, updatedAt };
}

export async function readContent(p: unknown, base?: string): Promise<{ meta: FileMeta; bytes: Buffer }> {
  const meta = await statContent(p, base);
  if (!meta) throw new ContentError('not-found', `no cached file ${String(p)}`);
  return { meta, bytes: await fs.readFile(path.join(root(base).files, meta.path)) };
}

/** Every stored file under `prefix` (a directory path, '' for all), newest first. */
export async function listContent(prefix = '', base?: string): Promise<FileMeta[]> {
  const pre = prefix ? checked(prefix) : '';
  const r = root(base);
  const out: FileMeta[] = [];
  async function walk(rel: string) {
    let entries: import('node:fs').Dirent[];
    try { entries = await fs.readdir(path.join(r.files, rel), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.endsWith('.tmp')) continue;
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(child);
      else if (e.isFile()) { const m = await statContent(child, base); if (m) out.push(m); }
      if (out.length >= 1000) return;
    }
  }
  await walk(pre);
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function removeContent(p: unknown, base?: string): Promise<boolean> {
  const n = checked(p);
  const r = root(base);
  try { await fs.unlink(path.join(r.files, n)); } catch { return false; }
  await fs.unlink(path.join(r.meta, `${n}.json`)).catch(() => {});
  return true;
}
