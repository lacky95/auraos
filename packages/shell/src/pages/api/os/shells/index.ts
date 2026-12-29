import type { APIRoute } from 'astro';
import { createShell, listShells } from '../../../../lib/shellSessionsApi.js';

/**
 * The signed-in user's shell sessions (D163): GET lists them with the number
 * of attached tabs, POST `{name?}` creates one. See lib/shellSessionsApi.ts.
 */
export const GET: APIRoute = ({ request }) => listShells(request);
export const POST: APIRoute = ({ request }) => createShell(request);
