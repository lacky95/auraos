/**
 * App hosts from inside an app: a host your manifest declares in `hosts[]`
 * (D11), `{name}--{the host AuraOS is open at}` for your first instance,
 * `{name}x{N}--…` for slot N (docs: /docs/app-hosts).
 *
 * A browser needs a sign-in for it, which only your own App Host page can ask
 * for, once per load:
 *
 *   frame.src = await appHostHandoffUrl('marklayer', '/s/' + room);
 *
 * The host's cookie is its own: the page there has no `/_aura/os` gateway, no
 * app session and no owner claim. `appHostUrl` and `appHostUrlFromRequest`
 * only build the slot-1 address (pure, the same rule as @aura/core); they
 * return null when AuraOS was opened by raw IP (`http://10.0.0.2:3000`).
 */

import { AURA_RESERVED_PATHS, HOST_NAME_RE, desktopPart, isRawIpHost } from './hostRules.js';

/**
 * A one-time sign-in URL for manifest host `name` of THIS instance,
 * continuing to `path` on it. App Host pages only (it asks the shell through
 * this page's gateway). Throws with the shell's message when refused.
 */
export async function appHostHandoffUrl(name: string, path: `/${string}` = '/'): Promise<string> {
  const r = await fetch(`${AURA_RESERVED_PATHS.os}api/app-hosts/host-handoff`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, path }),
  });
  const body = await r.json().catch(() => null) as { url?: unknown; error?: unknown; message?: unknown } | null;
  if (!r.ok || typeof body?.url !== 'string') {
    throw new Error(String(body?.message ?? body?.error ?? `host sign-in failed (HTTP ${r.status})`));
  }
  return body.url;
}

/**
 * URL of app host `name` for a desktop at `desktop` (default: this page's
 * `location`). Inside an app iframe `location` is the desktop's own origin.
 */
export function appHostUrl(name: string, desktop?: { protocol: string; host: string }): string | null {
  const d = desktop ?? (typeof location !== 'undefined' ? location : null);
  if (!d || !HOST_NAME_RE.test(name) || isRawIpHost(d.host)) return null;
  const scheme = d.protocol.replace(/:$/, '') === 'https' ? 'https' : 'http';
  return `${scheme}://${name}--${desktopPart(d.host)}`;
}

/** Same, for a request the shell proxied to your server (reads `X-Forwarded-Proto` / `-Host`). */
export function appHostUrlFromRequest(request: Request, name: string): string | null {
  const u = new URL(request.url);
  const host = request.headers.get('x-forwarded-host')?.split(',')[0]?.trim() || request.headers.get('host') || u.host;
  const proto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim() || u.protocol;
  return appHostUrl(name, { protocol: proto, host });
}
