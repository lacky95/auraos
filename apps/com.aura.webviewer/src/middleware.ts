import type { MiddlewareHandler } from 'astro';
import { fromShell, shellOnlyResponse } from '@aura/app-sdk/shell-peer';
import { servesCaller } from './lib/caller-guard.ts';

/** Only the shell, this container and the kernel's lifecycle calls reach this server (src/lib/caller-guard.ts). */
export const onRequest: MiddlewareHandler = async (ctx, next) => {
  let peer: string | undefined;
  try { peer = ctx.clientAddress; } catch { peer = undefined; }
  if (!(await servesCaller(ctx.url.pathname, peer, { fromShell }))) return shellOnlyResponse(ctx.url.pathname);
  return next();
};
