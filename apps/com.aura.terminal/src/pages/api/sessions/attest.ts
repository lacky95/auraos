import type { APIRoute } from 'astro';
import { hookTokenValid } from '../../../hook-token';
import { listLocal } from '../../../session-service';
import { shellGateRefusal } from '../../../shell-gate';

/**
 * D115 §3.11 (owner Q6 (b)): the hardened link between a Terminal session
 * and the `aura jump` it hosts. The shell's exec bridge asks THIS instance,
 * the one whose identity opened the jump, whether `{id, proof}` is the
 * per-session token of a session it lists now. The key never leaves this
 * server (hook-token.ts); the answer is yes or no. Reachable ONLY by the
 * shell's own call (middleware.ts `SHELL_GATE_ONLY`).
 */
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

export const POST: APIRoute = async ({ request, locals }) => {
  const refused = shellGateRefusal(locals, new URL(request.url).pathname);
  if (refused) return refused;
  const body = await request.json().catch(() => null) as { id?: unknown; proof?: unknown } | null;
  const id = typeof body?.id === 'string' && body.id.length <= 200 ? body.id : null;
  const proof = typeof body?.proof === 'string' && body.proof.length <= 200 ? body.proof : null;
  if (!id || !proof) return json({ valid: false });
  if (!hookTokenValid(id, proof)) return json({ valid: false });
  const { sessions } = await listLocal();
  return json({ valid: sessions.some((s) => s.id === id) });
};
