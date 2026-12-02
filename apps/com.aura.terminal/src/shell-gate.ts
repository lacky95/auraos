import { shellOnlyResponse } from '@aura/app-sdk/shell-peer';

/**
 * D115: the routes only the shell's own gate calls (pages/api/sessions/fs.ts, attest.ts), never a call the
 * shell relayed for someone (its proxy, App Hosts). Enforced twice (security review F1): the middleware
 * compares the path as Astro routes it (decoded, `//` collapsed, no trailing slash, any case), and each
 * handler refuses unless the middleware recorded the shell's own call in `locals`, so a path variant the
 * set misses still never reaches the executor.
 */
export const SHELL_GATE_ONLY: ReadonlySet<string> = new Set(['/api/sessions/fs', '/api/sessions/attest']);

/** The pathname as the router sees it: decoded, `//` collapsed, no trailing slash, lower case. Undecodable → null. */
export function routedPath(pathname: string): string | null {
  let p: string;
  try { p = decodeURIComponent(pathname); } catch { return null; }
  p = p.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  return (p || '/').toLowerCase();
}

/** Whether a raw pathname may reach a shell-gate-only route (an undecodable one is treated as one: refused). */
export function isShellGateOnly(pathname: string): boolean {
  const p = routedPath(pathname);
  return p === null || SHELL_GATE_ONLY.has(p);
}

/** The `locals` key the middleware sets to `true` for the shell's own call (relay claim `c: system`). */
export const SHELL_ITSELF = 'auraShellItself';

/** In a shell-gate-only handler: the refusal unless the middleware saw the shell's own call, else null. */
export function shellGateRefusal(locals: unknown, pathname: string): Response | null {
  return (locals as Record<string, unknown> | undefined)?.[SHELL_ITSELF] === true ? null : shellOnlyResponse(pathname);
}
