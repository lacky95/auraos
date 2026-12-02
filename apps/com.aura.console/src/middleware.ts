import type { MiddlewareHandler } from 'astro';
import { LIFECYCLE_TOKEN_HEADER } from '@aura/app-sdk/runtime/lifecycle-guard';
import { RELAY_CLAIM_HEADER, checkShellRelay, shellOnlyResponse } from '@aura/app-sdk/shell-peer';

/**
 * Every route but the kernel's lifecycle ones (which carry their own guard and
 * the reconciler's identity probe) reads or shows the collected logs, and they
 * are the owner's (IR-3): the console output of the shell
 * and every app iframe of the owner's desktop. The shell lets only the owner
 * level through to this app (OWNER_UPSTREAM_APPS: the owner, the System
 * Terminal) and signs each call it relays (D89 B4 relay claim). These
 * routes answer only such a call, the container itself, or the kernel's
 * lifecycle call, so another app on `aura-net` cannot read them past the
 * shell. The `/ws` upgrade has the same check (astro.config.mjs).
 */
const LIFECYCLE_PREFIX = '/api/lifecycle/';

// @security-control inv.console-logs-owner-only
export const onRequest: MiddlewareHandler = async (ctx, next) => {
  if (ctx.url.pathname.startsWith(LIFECYCLE_PREFIX)) return next();
  let peer: string | undefined;
  try { peer = ctx.clientAddress; } catch { peer = undefined; }
  const url = new URL(ctx.request.url);
  const relay = await checkShellRelay({
    peer, header: ctx.request.headers.get(RELAY_CLAIM_HEADER), method: ctx.request.method, path: `${url.pathname}${url.search}`,
    lifecycle: ctx.request.headers.get(LIFECYCLE_TOKEN_HEADER),
  });
  if (!relay.ok) return shellOnlyResponse(ctx.url.pathname);
  return next();
};
