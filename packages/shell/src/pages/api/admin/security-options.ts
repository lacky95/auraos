import type { APIRoute } from 'astro';
import { getSecurityOptions, putSecurityOption, resetSecurityOptions } from '../../../lib/securityOptions.ts';

/**
 * The security options registry (D64): GET every option; PUT `{id, value}` a writable one;
 * DELETE `?to=default|secure` resets every policy option (D117.9; lib/securityOptions.ts).
 */
export const GET: APIRoute = (ctx) => getSecurityOptions(ctx);
export const PUT: APIRoute = (ctx) => putSecurityOption(ctx);
export const DELETE: APIRoute = (ctx) =>
  resetSecurityOptions(ctx, { all: (ctx.url.searchParams.get('to') ?? 'default') as 'default' | 'secure' });
