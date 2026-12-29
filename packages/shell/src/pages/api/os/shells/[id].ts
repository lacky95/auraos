import type { APIRoute } from 'astro';
import { deleteShell, renameShell } from '../../../../lib/shellSessionsApi.js';

/**
 * One of the signed-in user's shell sessions (D163): PATCH `{name}` renames
 * it (null clears), DELETE removes it, never the default one. Deleting moves
 * the windows only that shell held into the default shell and stops nothing.
 * See lib/shellSessionsApi.ts.
 */
export const PATCH: APIRoute = ({ request, params }) => renameShell(request, params['id'] ?? '');
export const DELETE: APIRoute = ({ request, params }) => deleteShell(request, params['id'] ?? '');
