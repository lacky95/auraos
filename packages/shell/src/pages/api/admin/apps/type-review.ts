import type { APIRoute } from 'astro';
import { postTypeReview } from '../../../../lib/appTypeReview.ts';

/** The owner's type-review setting of one installation (D117.8, lib/appTypeReview.ts). */
export const POST: APIRoute = (ctx) => postTypeReview(ctx);
