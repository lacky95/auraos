/**
 * The request context a provider sends back on its onward OS calls (D112,
 * P2). Server only: `@aura/app-sdk/relay-context`, never the package root,
 * so a page bundle never pulls in `node:async_hooks`.
 *
 * When the shell relays a call to an app's server it signs a relay note
 * (`x-aura-relay`, ./relayClaim.ts) naming who called. A provider that offers
 * a delegated interface (`provides[].delegation`) acts for that caller, not as
 * itself: every OS call it makes while serving the request carries the note,
 * and the shell judges the call as the caller (an app holding an
 * `interface.use` grant, or the owner). Without the note, the provider's own
 * token is an ordinary app's: it never has owner authority (fail closed).
 *
 *   import { withRelayContext } from '@aura/app-sdk/relay-context';
 *   export const POST = ({ request }) => withRelayContext(request, () => transport.handleRequest(request));
 *
 * Inside `fn`, `osAuthHeaders()` (./os-auth.ts) adds the inbound note to every
 * shell call that carries the instance token, and to nothing else (never a
 * page, a proxied path or another origin). Each context is its own: two
 * overlapping requests never see each other's note, and a request without a
 * note clears an outer one. The note is not verified here; the shell does
 * that, against the call it relayed (one call, one provider instance, one
 * operation, while that call is in flight).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { RELAY_CLAIM_HEADER } from './relayClaim.js';

/** The hook os-auth reads (a symbol, so os-auth needs no import of this file). */
export const RELAY_CONTEXT_HOOK = Symbol.for('aura.relay.context');

/** The shape of a note (`agr1.<payload>.<mac>`); anything else is not echoed. */
const NOTE = /^agr1\.[A-Za-z0-9_-]{1,8192}\.[A-Za-z0-9_-]{1,128}$/;

interface Store { note: string | undefined }

const storage = new AsyncLocalStorage<Store>();
(globalThis as Record<symbol, unknown>)[RELAY_CONTEXT_HOOK] = (): string | undefined => storage.getStore()?.note;

/** The inbound note of a request, when it has a well-formed one. */
export function relayNoteOf(request: Request | { headers: Headers }): string | undefined {
  const raw = request.headers.get(RELAY_CLAIM_HEADER)?.trim();
  return raw && NOTE.test(raw) ? raw : undefined;
}

/**
 * Run `fn` with the request's relay note as its context: the onward OS calls
 * it makes carry the note. Returns what `fn` returns.
 */
export function withRelayContext<T>(request: Request | { headers: Headers }, fn: () => T): T {
  return storage.run({ note: relayNoteOf(request) }, fn);
}

/** The note of the request being served, or undefined outside a context (or without one). */
export function currentRelayNote(): string | undefined {
  return storage.getStore()?.note;
}

/**
 * D113 F8 (forwarding with the relay note, the review's "on behalf of"): the
 * headers for an onward call THROUGH THE SHELL'S PROXY
 * (`$OS_API_BASE/api/proxy/<app>/<address>`) to another app's `access: grant`
 * interface, made while serving a call this app received under a grant. It is
 * the inbound note (`x-aura-relay`; one header, the same the shell already
 * reads back on onward OS calls, no second mechanism). Send it together with
 * this app's own instance token:
 *
 *   await fetch(`${base}/api/proxy/${target}${address}`, {
 *     method: 'POST', headers: { ...osAuthHeaders(), ...onBehalfOfHeaders(), 'content-type': 'application/json' }, body,
 *   });
 *
 * The shell then judges the call as the ORIGINAL caller and grants the
 * intersection: the caller must hold a live grant to this app's interface for
 * the tool being served, and this app a live grant to the target, whose tools
 * bound what passes. Without the note the call is this app's own (its own
 * grant only). Empty outside a context or without a note. Limit: what this
 * app does with its own credentials (external API keys, its files) is its own
 * code's responsibility; the shell bounds only the calls that reach it.
 */
export function onBehalfOfHeaders(): Record<string, string> {
  const note = currentRelayNote();
  return note ? { [RELAY_CLAIM_HEADER]: note } : {};
}

/**
 * Who the current request is for, as a key a provider may use to keep its
 * own state apart per caller (a cache, a confirmation code): the note's
 * caller `c` and, on a delegated call, the consumer app and instance. Read
 * from the note without verifying it (the shell did, before relaying), so it
 * keys state, never authorizes. `none` outside a context or without a note.
 */
export function relayCallerKey(): string {
  const note = currentRelayNote();
  if (!note) return 'none';
  try {
    const payload = JSON.parse(Buffer.from(note.split('.')[1]!, 'base64url').toString('utf-8')) as {
      c?: unknown; u?: unknown; g?: { a?: unknown; ci?: unknown };
    };
    const part = (v: unknown) => (typeof v === 'string' ? v : '');
    return [part(payload.c), part(payload.u), part(payload.g?.a), part(payload.g?.ci)].join('|');
  } catch {
    return 'invalid';
  }
}
