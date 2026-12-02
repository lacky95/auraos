/**
 * Session events: a generic relay for programs running in a terminal session.
 *
 *   a program in the session ──POST /api/sessions/events──► here
 *        (its session's hook token, hook-token.ts)
 *        ──► GET /api/sessions/events?stream=1 (SSE), reached by apps through
 *            the shell's /api/terminal/sessions/events (terminal.sessions.list,
 *            D69 owner of the instance)
 *
 * The Terminal never interprets an event (D96): `source` is a free label the
 * sender picks, `payload` an opaque JSON object. No status, no protocol, no
 * product. What an event means, and what to do about it, is the business of
 * the program that sends it and the app that reads it. Kept per session: the
 * latest event of each source, so a reader that connects later sees where
 * things stand; dropped when the session ends.
 *
 * The store is a module-level map pinned on globalThis (same reason as
 * `sessions` in pty-server.ts: the API routes and the pty server are separate
 * module graphs in dev).
 *
 * Node builtins only: the tests import this file under --experimental-strip-types.
 */

export interface SessionEvent {
  session: string;
  /** The sender's own label (`[a-z0-9][a-z0-9._-]{0,63}`); never interpreted. */
  source: string;
  /** The sender's JSON object, relayed as is. */
  payload: Record<string, unknown>;
  /** Epoch ms the Terminal received it. */
  at: number;
}

/** A source label: a short name, nothing a reader could mistake for markup or a path. */
export const SOURCE_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** Latest events kept per session: one per source, at most this many sources. */
export const MAX_SOURCES_PER_SESSION = 16;

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

/** Parse + validate a POST body; throws a message for a 400. */
export function parseEventBody(body: unknown, now: number): SessionEvent {
  const b = body as Record<string, unknown> | null;
  const session = str(b?.['session']);
  if (!session || !/^[^#\s]+#[^#\s]+$/.test(session)) throw new Error('session must be a session id (<instanceId>#a<n>)');
  const source = str(b?.['source']);
  if (!source || !SOURCE_RE.test(source)) throw new Error('source must be a label: lower-case letters, digits, ".", "_" or "-", at most 64');
  const payload = b?.['payload'];
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('payload must be an object');
  return { session, source, payload: payload as Record<string, unknown>, at: now };
}

// ─── Store ──────────────────────────────────────────────────────────────

/** One relayed event, or `{ session, ended: true }` when the session is gone. */
export type SessionEventChange = SessionEvent | { session: string; ended: true };
type Listener = (change: SessionEventChange) => void;

interface Store { latest: Map<string, Map<string, SessionEvent>>; listeners: Set<Listener> }
const STORE_KEY = '__aura_session_events__';
const store: Store =
  ((globalThis as Record<string, unknown>)[STORE_KEY] as Store | undefined)
  ?? ((globalThis as Record<string, unknown>)[STORE_KEY] = { latest: new Map(), listeners: new Set() }) as Store;

function emit(change: SessionEventChange): void {
  for (const l of store.listeners) { try { l(change); } catch { /* a listener's problem */ } }
}

/** Relay one event; false when the session already has MAX_SOURCES_PER_SESSION other sources. */
export function recordEvent(ev: SessionEvent): boolean {
  let bySource = store.latest.get(ev.session);
  if (!bySource) store.latest.set(ev.session, bySource = new Map());
  if (!bySource.has(ev.source) && bySource.size >= MAX_SOURCES_PER_SESSION) return false;
  bySource.set(ev.source, ev);
  emit(ev);
  return true;
}

/** The latest event of each source, of every session. */
export function latestEvents(): SessionEvent[] {
  return [...store.latest.values()].flatMap((m) => [...m.values()]);
}

/** The session is gone (killed / root exit): its events go with it. */
export function forgetSession(session: string): void {
  if (store.latest.delete(session)) emit({ session, ended: true });
}

export function subscribeEvents(l: Listener): () => void {
  store.listeners.add(l);
  return () => { store.listeners.delete(l); };
}
