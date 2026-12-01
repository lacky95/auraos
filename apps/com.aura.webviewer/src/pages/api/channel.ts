import type { APIRoute } from 'astro';
import { ownInstanceId } from '@aura/app-sdk';
import { ack, subscribe, touch } from '../../lib/channel.ts';

/**
 * The page channel (lib/channel.ts), for this instance's own windows only.
 *   GET  ?activity=<id>                    SSE: `show` events {id, address}
 *   POST { activity, ack?: id }            the page used / acknowledged
 */
export const prerender = false;

function ownActivity(raw: unknown): string | null {
  const inst = ownInstanceId();
  if (typeof raw !== 'string' || raw.length > 200 || !inst) return null;
  return raw.startsWith(`${inst}#a`) && /^[^\s]+#a\d+$/.test(raw) ? raw : null;
}

export const GET: APIRoute = ({ url }) => {
  const activity = ownActivity(url.searchParams.get('activity'));
  if (!activity) return new Response('unknown activity', { status: 400 });
  return new Response(subscribe(activity), {
    headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' },
  });
};

export const POST: APIRoute = async ({ request }) => {
  const body = await request.json().catch(() => null) as { activity?: unknown; ack?: unknown } | null;
  const activity = ownActivity(body?.activity);
  if (!activity) return new Response(null, { status: 400 });
  touch(activity);
  if (typeof body?.ack === 'string' && body.ack.length <= 64) ack(body.ack);
  return new Response(null, { status: 204 });
};
