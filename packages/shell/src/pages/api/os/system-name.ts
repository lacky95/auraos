import type { APIRoute } from 'astro';
import { liveSystemNameDeps, systemNameRequest } from '../../../lib/systemName.js';

/** The readable name of this Aura (D164): read, pick a new one, set, release. */
const handle: APIRoute = async ({ request }) => systemNameRequest(request, await liveSystemNameDeps());

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const DELETE = handle;
