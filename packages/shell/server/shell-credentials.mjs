/**
 * The one place that removes the shell's own credentials from a request about
 * to leave for an app. Used by the HTTP proxy, the data route, the WS proxy,
 * the SSE mux and App Hosts (HTTP and raw upgrade).
 *
 * Removes only:
 *   - the session cookie (`aura_session`, `__Host-aura_session`)
 *   - bearers starting `aura-sess1.`, or the retired `aura-admin1.` (D50: worthless, still never forwarded)
 *   - the internal service label
 *   - the gateway's signed identity claim, and the owner SSR claim (D45)
 *   - the lifecycle token header: only the kernel's runner sends it, straight
 *     to the app, so no caller can present one through the shell
 *   - the host operator's one-time ticket (`X-Aura-Operator`, lib/access/identify.ts)
 *   - the shell's relay claim (`x-aura-relay`, D89 B4): only the shell adds
 *     one, after this, for the instance it relays to
 *   - instance tokens (`aura1.`) and API keys (`aura_k1_`): the shell has
 *     already judged the caller by them, and an app holding one could act as
 *     that caller (the System Terminal's is an owner agent's). D89 / B2.
 *     In any scheme, not only `Bearer`, but only readable ones in `Authorization`:
 *     one encoded in it (Basic) or put in another header is not recognised.
 *   - `X-Aura-Authorization`, the caller's AuraOS credential in its canonical
 *     header (lib/access/identify.ts AURA_AUTHORIZATION_HEADER)
 *   - the identity headers the shell owns (`X-Aura-App-Id`, `-Instance-Id`,
 *     `-Activity-Id`, `-Source-App-Id`, `-Source-Permission-Mode`): a caller
 *     never names them; the surface sets them from what it verified
 *
 * `Authorization` on a caller surface (the machine proxy, the data route, the
 * WS proxy) is the slot the shell authenticated the caller by, unless the
 * caller sent `X-Aura-Authorization`: only then is it the called app's own
 * credential, forwarded unchanged. On an App Host the shell never reads it,
 * so app-owned auth passes through there as before. App cookies always do.
 */
import { GATEWAY_IDENTITY_HEADER, LIFECYCLE_TOKEN_HEADER, OWNER_SSR_HEADER } from '@aura/core/host-rules';
import { RELAY_CLAIM_HEADER } from '@aura/core/relay-claim';
import { INTERNAL_SERVICE_HEADER, SESSION_COOKIES, countCredential } from './access-bridge.mjs';

/** lib/access/identify.ts OPERATOR_HEADER: the shell claims the ticket; an app never sees it. */
const OPERATOR_HEADER = 'x-aura-operator';
/** lib/access/identify.ts AURA_AUTHORIZATION_HEADER: the caller's AuraOS credential, never the app's. */
export const AURA_AUTHORIZATION_HEADER = 'x-aura-authorization';
/** Set by the surface that forwards, from verified facts only; whatever a caller sent is dropped first. */
const SHELL_IDENTITY_HEADERS = ['x-aura-app-id', 'x-aura-instance-id', 'x-aura-activity-id', 'x-aura-source-app-id', 'x-aura-source-permission-mode'];
const SHELL_ONLY_HEADERS = new Set([
  INTERNAL_SERVICE_HEADER, GATEWAY_IDENTITY_HEADER, OWNER_SSR_HEADER, LIFECYCLE_TOKEN_HEADER, OPERATOR_HEADER, RELAY_CLAIM_HEADER,
  AURA_AUTHORIZATION_HEADER, ...SHELL_IDENTITY_HEADERS,
]);
/** The surfaces whose `Authorization` the shell reads as the caller's credential (lib/access/identify.ts `bearerToken`). */
const CALLER_AUTH_SURFACES = new Set(['proxy-http', 'data', 'ws-proxy']);
const SHELL_BEARER = /(?:^|[\s,="'])aura-(sess1|admin1)\./i;
const INSTANCE_BEARER = /(?:^|[\s,="'])aura1\./i;
const API_KEY_BEARER = /(?:^|[\s,="'])aura_k1_/i;

/** The Cookie value without the cookies in `names`; null when nothing is left. */
export function stripCookies(value, names) {
  const parts = String(value).split(';');
  const kept = parts.filter((p) => !names.has(p.split('=', 1)[0].trim()));
  if (kept.length === parts.length) return value;
  return kept.map((p) => p.trim()).filter(Boolean).join('; ') || null;
}

/** The Cookie value without the session cookie; null when nothing is left. */
export const stripSessionCookie = (value) => stripCookies(value, SESSION_COOKIES);

function cleanCookie(value, surface) {
  const next = stripSessionCookie(value);
  if (next !== value) countCredential('stripped-session-cookie', surface);
  return next;
}

function cleanAuthorization(value, surface, namespaced) {
  const text = String(value);
  const shell = SHELL_BEARER.exec(text);
  if (shell) {
    countCredential(shell[1].toLowerCase() === 'admin1' ? 'stripped-admin-bearer' : 'stripped-login-bearer', surface);
    return null;
  }
  // D89 B2: an AuraOS credential never reaches an app.
  if (INSTANCE_BEARER.test(text)) { countCredential('stripped-instance-token', surface); return null; }
  if (API_KEY_BEARER.test(text)) { countCredential('stripped-api-key', surface); return null; }
  // A caller surface read it as the caller's credential: the app's own only beside X-Aura-Authorization.
  if (CALLER_AUTH_SURFACES.has(surface) && !namespaced) { countCredential('stripped-caller-authorization', surface); return null; }
  return value;
}

function cleanValue(name, value, surface, namespaced) {
  if (name === AURA_AUTHORIZATION_HEADER) { countCredential('stripped-aura-authorization', surface); return null; }
  if (SHELL_IDENTITY_HEADERS.includes(name)) { countCredential('stripped-identity-header', surface); return null; }
  if (SHELL_ONLY_HEADERS.has(name)) return null;
  if (name === 'cookie') return cleanCookie(value, surface);
  if (name === 'authorization') return cleanAuthorization(value, surface, namespaced);
  return value;
}

/** Whether the request names its AuraOS credential in X-Aura-Authorization (any form of `headers`). */
function namespacedAuth(headers) {
  if (Array.isArray(headers)) {
    for (let i = 0; i + 1 < headers.length; i += 2) if (String(headers[i]).toLowerCase() === AURA_AUTHORIZATION_HEADER) return true;
    return false;
  }
  if (typeof headers?.get === 'function') return headers.get(AURA_AUTHORIZATION_HEADER) !== null;
  return Object.keys(headers ?? {}).some((k) => k.toLowerCase() === AURA_AUTHORIZATION_HEADER && headers[k] != null);
}

/**
 * Remove shell credentials from `headers`, in the form the caller holds them:
 * a web `Headers` or a Node headers object (changed in place), or a flat
 * `rawHeaders` array (a new array). Returns the cleaned headers.
 */
// @security-control inv.credentials-stay-in-shell
export function stripShellCredentials(headers, surface) {
  const namespaced = namespacedAuth(headers);
  if (Array.isArray(headers)) {
    const out = [];
    for (let i = 0; i + 1 < headers.length; i += 2) {
      const value = cleanValue(String(headers[i]).toLowerCase(), headers[i + 1], surface, namespaced);
      if (value !== null) out.push(headers[i], value);
    }
    return out;
  }
  if (typeof headers?.get === 'function') {
    for (const name of ['cookie', 'authorization', ...SHELL_ONLY_HEADERS]) {
      const current = headers.get(name);
      if (current === null) continue;
      const value = cleanValue(name, current, surface, namespaced);
      if (value === null) headers.delete(name);
      else if (value !== current) headers.set(name, value);
    }
    return headers;
  }
  for (const key of Object.keys(headers ?? {})) {
    const name = key.toLowerCase();
    if (name !== 'cookie' && name !== 'authorization' && !SHELL_ONLY_HEADERS.has(name)) continue;
    const current = headers[key];
    if (Array.isArray(current)) {
      const kept = current.map((v) => cleanValue(name, v, surface, namespaced)).filter((v) => v !== null);
      if (kept.length) headers[key] = kept;
      else delete headers[key];
      continue;
    }
    const value = cleanValue(name, current, surface, namespaced);
    if (value === null) delete headers[key];
    else headers[key] = value;
  }
  return headers;
}

/**
 * Whether a request to the shell presents its credential headers more than
 * once (`Authorization` or `X-Aura-Authorization`, any case). Node keeps only
 * the first `Authorization` and joins the rest, so the shell would judge one
 * credential and forward another: refused at the edge instead (raw headers).
 */
export function duplicateCredentialHeaders(rawHeaders) {
  const seen = new Set();
  for (let i = 0; i + 1 < (rawHeaders?.length ?? 0); i += 2) {
    const name = String(rawHeaders[i]).toLowerCase();
    if (name !== 'authorization' && name !== AURA_AUTHORIZATION_HEADER) continue;
    if (seen.has(name)) return true;
    seen.add(name);
  }
  return false;
}

/** A response an app sent, without its claim to widen a service worker's scope. */
export function dropServiceWorkerScope(response) {
  const name = 'service-worker-allowed';
  if (!response.headers.has(name)) return response;
  try {
    response.headers.delete(name);
    return response;
  } catch {
    const headers = new Headers(response.headers);
    headers.delete(name);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }
}
