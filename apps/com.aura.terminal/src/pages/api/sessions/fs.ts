import type { APIRoute } from 'astro';
import { listLocal } from '../../../session-service';
import { runFs } from '../../../session-fs';
import { shellGateRefusal } from '../../../shell-gate';

/**
 * One filesystem operation as this Terminal's session user (D115 Stage A,
 * the Terminal context). Reachable ONLY by the shell's own gate
 * (`POST /api/terminal/sessions/fs`, middleware.ts `SHELL_GATE_ONLY`): the
 * shell checked the caller, the grants, D69, the session, the context and
 * any approval, and sends the request with the approved facts (`expect`).
 * The helper validates the request itself; this route only checks that the
 * session is one of this instance's and runs it.
 */
const MAX_BODY = 8 * 1024 * 1024;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

export const POST: APIRoute = async ({ request, locals }) => {
  const refused = shellGateRefusal(locals, new URL(request.url).pathname);
  if (refused) return refused;
  const id = new URL(request.url).searchParams.get('id');
  if (!id) return json({ ok: false, error: 'bad-request', message: 'id required' }, 400);
  const text = await request.text().catch(() => '');
  if (Buffer.byteLength(text) > MAX_BODY) return json({ ok: false, error: 'too-large', message: 'the request is larger than 8 MiB' }, 413);
  let req: unknown;
  try { req = JSON.parse(text); } catch { return json({ ok: false, error: 'bad-request', message: 'JSON body required' }, 400); }
  if (!req || typeof req !== 'object' || Array.isArray(req)) return json({ ok: false, error: 'bad-request', message: 'JSON object required' }, 400);
  const { sessions } = await listLocal();
  if (!sessions.some((s) => s.id === id)) return json({ ok: false, error: 'unknown-session', message: `${id} is not a session of this Terminal` }, 404);
  return json(await runFs(req as Record<string, unknown>));
};
