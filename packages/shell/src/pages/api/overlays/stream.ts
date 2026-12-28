import type { APIRoute } from 'astro';
import * as core from '@aura/core';
import { overlayCaller, overlayErrorResponse, wrongCaller } from '../../../lib/overlays/http.ts';
import { overlayService, overlayView } from '../../../lib/overlays/service.ts';
import { authenticate } from '../../../lib/auth.js';
import { followSession, streamSessionOf } from '../../../lib/streamSession.ts';

/**
 * GET /api/overlays/stream: the calling app instance's own overlay events (SSE).
 *
 *   data: {"type":"overlay:changed","id","change":"created|updated|removed","reason?","overlay"}
 *   data: {"type":"overlay:interacted","id","interaction","overlay"}
 *
 * `overlay` is the item's current state (null once forgotten). Only the
 * caller's own overlays (the verified instance), never another app's or
 * instance's. Live only: overlays are in memory, a reconnect lists them
 * again (GET /api/overlays). A stream opened on a sign-in ends with it
 * (lib/streamSession.ts). The desktop follows overlays on the shell socket.
 */
let nextStreamNo = 1;

export const GET: APIRoute = async ({ request, locals }) => {
  const caller = await overlayCaller(request);
  if (caller instanceof Response) return caller;
  if (caller.kind !== 'app') return wrongCaller('The desktop follows overlays on the shell socket');
  try { overlayService().list(caller.owner); } catch (err) { return overlayErrorResponse({ request, locals }, err); }
  const principal = await authenticate(request);
  const session = principal instanceof Response ? null : streamSessionOf(request, principal as core.AccessPrincipal);
  const owner = caller.owner;
  const bus = core.OsEventBus as unknown as { on(t: string, fn: (ev: any) => void): void; off(t: string, fn: (ev: any) => void): void };
  const encoder = new TextEncoder();
  const streamNo = nextStreamNo++;
  let cleanup = () => {};

  const stream = new ReadableStream({
    start(controller) {
      let closed = false;
      const write = (s: string) => {
        if (closed) return;
        try { controller.enqueue(encoder.encode(s)); } catch { closed = true; cleanup(); }
      };
      write(`: ok overlays#${streamNo}\n\n`);
      const mine = (ev: { appId?: unknown; instanceId?: unknown }) => ev?.appId === owner.appId && ev?.instanceId === owner.instanceId;
      const current = (id: string) => {
        try { return overlayView(overlayService().get(owner, id)); } catch { return null; }
      };
      const onChanged = (ev: { id: string; change: string; reason?: string; appId?: string; instanceId?: string }) => {
        if (!mine(ev)) return;
        write(`data: ${JSON.stringify({ type: 'overlay:changed', id: ev.id, change: ev.change, ...(ev.reason ? { reason: ev.reason } : {}), overlay: current(ev.id) })}\n\n`);
      };
      const onInteracted = (ev: { id: string; interaction: unknown; appId?: string; instanceId?: string }) => {
        if (!mine(ev)) return;
        write(`data: ${JSON.stringify({ type: 'overlay:interacted', id: ev.id, interaction: ev.interaction, overlay: current(ev.id) })}\n\n`);
      };
      bus.on('overlay:changed', onChanged);
      bus.on('overlay:interacted', onInteracted);
      const end = () => {
        if (closed) return;
        cleanup();
        try { controller.close(); } catch { /* already closed */ }
      };
      const following = session ? followSession(session, end) : null;
      const heartbeat = setInterval(() => { following?.recheck(); write(': hb\n\n'); }, 10_000);
      cleanup = () => {
        closed = true;
        following?.stop();
        clearInterval(heartbeat);
        bus.off('overlay:changed', onChanged);
        bus.off('overlay:interacted', onInteracted);
      };
    },
    cancel() { cleanup(); },
  });

  return new Response(stream, {
    headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' },
  });
};
