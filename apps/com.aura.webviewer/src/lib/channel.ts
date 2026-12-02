// The page channel: lets MCP `open` (reuse) point a live window at a new
// address without reloading it, so its back/forward history stays. Each
// Webviewer page holds one SSE stream (api/channel) for its activity and
// acknowledges what it was sent; a send nobody acknowledges in time is not
// delivered, and the caller falls back to reloading the window
// (os-windows.ts navigateWindow). The page also reports when it was last
// used, which picks the window `reuse` means when the caller names none.
import { randomUUID } from 'node:crypto';

interface Peer {
  streams: Set<ReadableStreamDefaultController<Uint8Array>>;
  lastActive: number;
}

const peers = new Map<string, Peer>();
const waiting = new Map<string, (ok: boolean) => void>();
const enc = new TextEncoder();
export const ACK_TIMEOUT_MS = 3000;

function peer(activityId: string): Peer {
  let p = peers.get(activityId);
  if (!p) { p = { streams: new Set(), lastActive: 0 }; peers.set(activityId, p); }
  return p;
}

/** A page's stream for its activity. Comments keep proxies from closing it. */
export function subscribe(activityId: string): ReadableStream<Uint8Array> {
  let ctl: ReadableStreamDefaultController<Uint8Array>;
  let ping: ReturnType<typeof setInterval>;
  return new ReadableStream<Uint8Array>({
    start(c) {
      ctl = c;
      const p = peer(activityId);
      p.streams.add(c);
      p.lastActive = Math.max(p.lastActive, Date.now());
      c.enqueue(enc.encode(': open\n\n'));
      ping = setInterval(() => { try { c.enqueue(enc.encode(': ping\n\n')); } catch { clearInterval(ping); } }, 25_000);
    },
    cancel() {
      clearInterval(ping);
      const p = peers.get(activityId);
      p?.streams.delete(ctl);
      if (p && !p.streams.size && !p.lastActive) peers.delete(activityId);
    },
  });
}

/** The page was used (focus, a navigation). */
export function touch(activityId: string) {
  peer(activityId).lastActive = Date.now();
}

export function lastActive(activityId: string): number {
  return peers.get(activityId)?.lastActive ?? 0;
}

export function ack(id: string) {
  waiting.get(id)?.(true);
}

/** Tell the live page of `activityId` to open `address`; true once it acknowledged. */
export async function sendOpen(activityId: string, address: string): Promise<boolean> {
  const p = peers.get(activityId);
  if (!p?.streams.size) return false;
  const id = randomUUID();
  const done = new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => { waiting.delete(id); resolve(false); }, ACK_TIMEOUT_MS);
    waiting.set(id, (ok) => { clearTimeout(timer); waiting.delete(id); resolve(ok); });
  });
  const frame = enc.encode(`event: show\ndata: ${JSON.stringify({ id, address })}\n\n`);
  for (const c of [...p.streams]) {
    try { c.enqueue(frame); } catch { p.streams.delete(c); }
  }
  return done;
}

/** For tests: forget every peer. */
export function resetChannel() {
  peers.clear();
  waiting.clear();
}
