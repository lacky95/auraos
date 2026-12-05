import type { APIRoute } from 'astro';
import { setScopeGitRepo } from '../../../../lib/scopeGitRepo.js';
import { jsonResponse, errorResponse } from '../../../../lib/appResponse.js';

/**
 * PUT /api/scopes/[id]/git-repo
 * Set (or clear) the optional remote git URL for a non-system scope.
 * Body: { url: string | null }
 */
export const PUT: APIRoute = async ({ params, request }) => {
  const id = params['id'];
  if (id !== 'global' && id !== 'user') {
    return errorResponse('scope must be global or user', 400);
  }
  const body = await request.json().catch(() => ({})) as { url?: string | null };
  const url  = typeof body.url === 'string' ? body.url.trim() || null : null;

  await setScopeGitRepo(id, url);

  return jsonResponse({ ok: true, scope: id, gitRepo: url });
};
