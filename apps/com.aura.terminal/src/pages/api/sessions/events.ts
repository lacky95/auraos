import type { APIRoute } from 'astro';
import { agentFor, allAgents, eventSession, parseEventBody, recordEvent, subscribeAgents } from '../../../agent-state';
import { localInstanceId } from '../../../session-service';
import { HOOK_TOKEN_HEADER, hookTokenValid } from '../../../hook-token';

/**
 * Agent events for this instance's sessions (agent-state.ts).
 *
 *   POST  { session, source: 'claude'|'codex', payload }   — from agent-hook.sh,
 *         with that session's hook token (`x-aura-hook-token`, hook-token.ts;
 *         stream T): anything else is refused 403, so no app and no other
 *         session can report agent state for a session. The token is
 *         checked first: the rest of the body is validated (400) only for
 *         a caller that holds it (D96 R1.1: the gate needs no product name)
 *   GET                → { instanceId, agents: { <sessionId>: AgentState } }
 *   GET ?stream=1      → SSE: one `agent` event per change, `{ session, agent }`
 *                        (agent null ⇒ the session is gone), after an initial
 *                        `snapshot` event with the full map.
 */

const MAX_BODY = 256 * 1024;
const HEARTBEAT_MS = 25_000;

export const POST: APIRoute = async ({ request }) => {
  const raw = await request.text();
  if (raw.length > MAX_BODY) return Response.json({ error: 'too-large', message: 'body over 256 KiB' }, { status: 413 });
  let body: unknown;
  let session: string;
  try { body = JSON.parse(raw); session = eventSession(body); }
  catch (err) { return Response.json({ error: 'bad-request', message: (err as Error).message }, { status: 400 }); }
  // A session id names its instance; an event for another one was sent to the
  // wrong container (the hook derives the URL from the id, so this is a bug).
  if (!session.startsWith(`${localInstanceId()}#`)) {
    return Response.json({ error: 'wrong-instance', message: `${session} does not live on ${localInstanceId()}` }, { status: 409 });
  }
  if (!hookTokenValid(session, request.headers.get(HOOK_TOKEN_HEADER))) {
    return Response.json({ error: 'hook-token', message: 'an agent event needs its session\'s hook token (AURA_TERM_HOOK_TOKEN)' }, { status: 403 });
  }
  let parsed;
  try { parsed = parseEventBody(body, Date.now()); }
  catch (err) { return Response.json({ error: 'bad-request', message: (err as Error).message }, { status: 400 }); }
  recordEvent(parsed.session, parsed.event);
  return Response.json({ session: parsed.session, agent: agentFor(parsed.session) });
};

export const GET: APIRoute = ({ request }) => {
  if (new URL(request.url).searchParams.get('stream') !== '1') {
    return Response.json({ instanceId: localInstanceId(), agents: allAgents() });
  }
  const enc = new TextEncoder();
  let cleanup = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(ctrl) {
      const send = (event: string, data: unknown) => {
        try { ctrl.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)); }
        catch { cleanup(); }
      };
      send('snapshot', { instanceId: localInstanceId(), agents: allAgents() });
      const off = subscribeAgents((change) => send('agent', change));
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
