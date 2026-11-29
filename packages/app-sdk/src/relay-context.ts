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
