import type { APIRoute } from 'astro';
import { ContentError, readContent } from '../../lib/content-store.ts';

/**
 * A cached file as it was stored (MCP `set_content`), for the viewer panel
 * (content-viewer.ts) and images. GET/HEAD only. Whatever the type, the
 * answer runs nowhere as this App Host: `sandbox` gives a document opened
 * here an opaque origin, `nosniff` keeps the stored type.
 */
export const prerender = false;

async function serve(params: Record<string, string | undefined>, head: boolean): Promise<Response> {
  try {
    const { meta, bytes } = await readContent(params['path'] ?? '');
    return new Response(head ? null : new Uint8Array(bytes), {
      headers: {
        'content-type': meta.contentType.startsWith('text/') ? `${meta.contentType}; charset=utf-8` : meta.contentType,
        'content-length': String(meta.size),
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store',
        'content-security-policy': 'sandbox allow-scripts',
        'x-webviewer-kind': meta.kind,
      },
    });
  } catch (err) {
    const status = err instanceof ContentError && err.code === 'not-found' ? 404 : 400;
    return new Response(err instanceof Error ? err.message : 'not readable', { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
  }
}

export const GET: APIRoute = ({ params }) => serve(params, false);
export const HEAD: APIRoute = ({ params }) => serve(params, true);
