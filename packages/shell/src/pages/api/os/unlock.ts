import type { APIRoute } from 'astro';
import { stampLockscreen } from '../../../lib/lockscreen.js';

/**
 * POST /api/os/unlock — dismiss the lock screen. No body.
 *
 * Mirror of /api/os/lock: bumps an `unlockAt` timestamp on `os/lockscreen`.
 * The LockScreenOverlay's poll deactivates when `unlockAt` increases. Config
 * (text / position / clock / zoom) is preserved.
 */
export const POST: APIRoute = async () => {
  try {
    // Through the stamp owner (lib/lockscreen.ts): appearance kept, live kvChanged emitted.
    const value = await stampLockscreen('unlockAt');
    return json({ locked: false, at: value.unlockAt });
  } catch (err) {
    return json({ error: (err as Error).message }, 500);
  }
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
