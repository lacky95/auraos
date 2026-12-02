import type { APIRoute } from 'astro';
import { latestEvents, parseEventBody, recordEvent, subscribeEvents, MAX_SOURCES_PER_SESSION } from '../../../session-events';
import { localInstanceId } from '../../../session-service';
import { HOOK_TOKEN_HEADER, hookTokenValid } from '../../../hook-token';

/**
 * Session events for this instance's sessions: a relay, never interpreted
 * (session-events.ts).
 *
 *   POST  { session, source: <label>, payload: {…} }   — from a program in
 *         that session, with the session's hook token (`x-aura-hook-token`,
 *         hook-token.ts; stream T): anything else is refused 403, so no app
 *         and no other session can post for a session
 *   GET                → { instanceId, events: [ SessionEvent ] } (the latest per session and source)
 *   GET ?stream=1      → SSE: a `snapshot` event with that, then one `event`
 *                        per post and one `ended` ({ session }) when a
 *                        session is gone.
 */

const MAX_BODY = 256 * 1024;
const HEARTBEAT_MS = 25_000;

export const POST: APIRoute = async ({ request }) => {
  const raw = await request.text();
  if (raw.length > MAX_BODY) return Response.json({ error: 'too-large', message: 'body over 256 KiB' }, { status: 413 });
  let ev;
  try { ev = parseEventBody(JSON.parse(raw), Date.now()); }
  catch (err) { return Response.json({ error: 'bad-request', message: (err as Error).message }, { status: 400 }); }
  // A session id names its instance; an event for another one was sent to the wrong container.
  if (!ev.session.startsWith(`${localInstanceId()}#`)) {
    return Response.json({ error: 'wrong-instance', message: `${ev.session} does not live on ${localInstanceId()}` }, { status: 409 });
  }
  // @security-control inv.terminal-session-hooks
  if (!hookTokenValid(ev.session, request.headers.get(HOOK_TOKEN_HEADER))) {
    return Response.json({ error: 'hook-token', message: 'a session event needs its session\'s hook token (AURA_TERM_HOOK_TOKEN)' }, { status: 403 });
  }
  if (!recordEvent(ev)) {
    return Response.json({ error: 'too-many-sources', message: `a session relays at most ${MAX_SOURCES_PER_SESSION} sources` }, { status: 429 });
  }
  return Response.json({ session: ev.session, source: ev.source, at: ev.at });
};

export const GET: APIRoute = ({ request }) => {
  if (new URL(request.url).searchParams.get('stream') !== '1') {
    return Response.json({ instanceId: localInstanceId(), events: latestEvents() });
  }
  const enc = new TextEncoder();
  let cleanup = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(ctrl) {
      const send = (event: string, data: unknown) => {
        try { ctrl.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)); }
        catch { cleanup(); }
      };
      send('snapshot', { instanceId: localInstanceId(), events: latestEvents() });
      const off = subscribeEvents((change) => ('ended' in change ? send('ended', { session: change.session }) : send('event', change)));
      const beat = setInterval(() => {
        try { ctrl.enqueue(enc.encode(': keepalive\n\n')); } catch { cleanup(); }
      }, HEARTBEAT_MS);
      cleanup = () => { off(); clearInterval(beat); };
      request.signal.addEventListener('abort', () => cleanup());
    },
    cancel() { cleanup(); },
  });
  return new Response(body, {
    headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' },
  });
};
