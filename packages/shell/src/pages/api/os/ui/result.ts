import type { APIRoute } from 'astro';
import { uiCommandBroker } from '../../../../lib/uiCommandBroker';
import { jsonResponse, errorResponse } from '../../../../lib/appResponse.js';
import { SHELL_DIALOG_OPEN } from '../../../../lib/shellDialog';

/**
 * The claimant's answer: `{ id, ok, result? }` or `{ id, ok: false, error }`.
 * A refusal while a shell dialog is open also carries `refusal.error`
 * `shell-dialog-open`; only that code is read, the broker builds the body.
 */
export const POST: APIRoute = async ({ request }) => {
  let body: { id?: unknown; ok?: unknown; result?: unknown; error?: unknown; refusal?: { error?: unknown } | null };
  try { body = await request.json() as typeof body; }
  catch { return errorResponse('Invalid JSON', 400); }
  if (typeof body.id !== 'string' || typeof body.ok !== 'boolean') return errorResponse('id and ok required', 400);
  const found = uiCommandBroker.resolve(body.id, {
    ok: body.ok, result: body.result, error: typeof body.error === 'string' ? body.error : undefined,
    refused: body.ok === false && body.refusal?.error === SHELL_DIALOG_OPEN ? SHELL_DIALOG_OPEN : undefined,
  });
  return found ? jsonResponse({ ok: true }) : jsonResponse({ error: 'unknown-command' }, 404);
};
