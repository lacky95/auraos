import type { APIRoute } from 'astro';
import { resetSecurityOptions } from '../../../../lib/securityOptions.ts';

/** D117.9: DELETE resets one policy option to its registry default (fresh, audited; lib/securityOptions.ts). */
export const DELETE: APIRoute = (ctx) => resetSecurityOptions(ctx, { id: ctx.params.id ?? '' });
