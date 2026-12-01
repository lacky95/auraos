/**
 * Who the MCP request being served is for (D112, P2).
 *
 * The shell relays every call to this service with a relay note
 * (`x-aura-relay`) naming the caller: the owner (the desktop, an owner
 * agent such as the System Terminal) or, on a delegated call, an app holding
 * an `interface.use` grant (the note's `g`). `serve.ts` runs each request
 * inside `withRelayContext`, so every onward OS call carries that note back
 * and the shell judges it as the caller, never as this service.
 *
 * The module-scope state (dedupe, the read-loop brake, the stop challenges)
 * is kept apart per caller with `callerKey()`, so one caller's cached answer
 * or confirmation code never reaches another. Both functions read the note
 * without verifying it (the shell did, before relaying): they key state and
 * restrict, they never grant anything.
 */
import { currentRelayNote, relayCallerKey } from '@aura/app-sdk/relay-context';

/** A key for the current caller (`none` outside a request or without a note). */
export function callerKey(): string {
  return relayCallerKey();
}

/**
 * True when the current request is a delegated one (the note carries `g`), or
 * when it carries a note that cannot be read: fail closed, such a caller gets
 * the delegated restrictions.
 */
export function isDelegatedCall(): boolean {
  const note = currentRelayNote();
  if (!note) return false;
  try {
    const payload = JSON.parse(Buffer.from(note.split('.')[1] ?? '', 'base64url').toString('utf-8')) as { g?: unknown };
    return payload === null || typeof payload !== 'object' || payload.g !== undefined;
  } catch {
    return true;
  }
}
