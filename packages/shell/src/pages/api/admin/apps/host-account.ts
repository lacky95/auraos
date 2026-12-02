import type { APIRoute } from 'astro';
import { postHostAccount } from '../../../../lib/appHostAccount.ts';

/** The owner's host-account approval of one installation (ADR 0078, lib/appHostAccount.ts). */
export const POST: APIRoute = (ctx) => postHostAccount(ctx);
