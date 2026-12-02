import type { APIRoute } from 'astro';
import { authRenameUsername } from '../../../lib/authSurface.js';

/** D116 Q4: rename your own account (the shell's dialog for Settings → Account, or your own System Terminal's CLI), with your password. */
export const POST: APIRoute = (ctx) => authRenameUsername(ctx);
