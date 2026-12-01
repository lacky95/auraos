import type { APIRoute } from 'astro';
import { reconfirmSecurityPolicy } from '../../../../lib/securityOptions.ts';

/** D117.5 recovery: reconfirm a failed-closed security configuration (fresh; lib/securityOptions.ts). */
export const POST: APIRoute = (ctx) => reconfirmSecurityPolicy(ctx);
