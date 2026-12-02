import type { APIRoute } from 'astro';
import { uiCommandBroker } from '../../../../lib/uiCommandBroker';
import { jsonResponse, errorResponse } from '../../../../lib/appResponse.js';
import { delegatedSnapshot, delegatedUiCommand, isDelegated, protectedApps, uiConstraint } from '../../../../lib/access/interfaceGrants.ts';

/**
 * Run a command in the shell's browser UI and return its answer.
 *
 * Body `{ action, params?, timeoutMs? }`. 200 `{ ok, result }` when a tab
 * ran it; 504 `{ error: 'no-ui' | 'timeout' }` when no tab claimed it or
 * the claimant never answered; 500 `{ error: 'ui-error', message }` when
 * the handler threw — the message is the browser's own, relayed verbatim so
 * an agent reads "the browser refused fullscreen…" rather than a status;
 * 409 with the D105 body `shell-dialog-open` while an approval or password
 * dialog is open (lib/shellDialog.ts: only read-only commands run then).
 * Who may call it is the access rule's (the owner, a trusted owner agent).
 *
 * D112 (P3/P4): a provider acting for an app under an interface grant
 * (`locals.access.principal.delegation`) runs only the delegable actions
 * (lib/access/interfaceGrants.ts `delegatedUiCommand`: 403 otherwise), with
 * the server-set constraint so the desktop refuses a protected app's window,
 * and gets a `snapshot` of the known parts, protected windows marked (names
 * and titles stay visible: discovery is not authorization, owner amendment P3/P4).
 * Protected = the owner agents and every protected provider (`protectedApps`);
 * when that set can't be read, a delegated command is refused (503).
 */
export const POST: APIRoute = async ({ request, locals }) => {
  let body: { action?: unknown; params?: unknown; timeoutMs?: unknown };
  try { body = await request.json() as typeof body; }
  catch { return errorResponse('Invalid JSON', 400); }

  const { action, params, timeoutMs } = body;
  if (typeof action !== 'string' || !action) return errorResponse('action required', 400);
  if (params !== undefined && (typeof params !== 'object' || params === null || Array.isArray(params))) {
    return errorResponse('params must be an object', 400);
  }
  const delegated = isDelegated(locals?.access?.principal);
  const prot = delegated ? protectedApps() : null;
  const constraint = delegated ? uiConstraint(prot) : null;
  if (delegated) {
    if (!constraint) return jsonResponse({ error: 'unavailable', message: 'the protected apps can not be determined' }, 503);
    const why = delegatedUiCommand(action, params as Record<string, unknown> | undefined, prot);
    if (why) return jsonResponse({ error: 'not-delegable', message: why }, 403);
  }
  const out = await uiCommandBroker.dispatch(
    action, params as Record<string, unknown> | undefined,
    { timeoutMs: typeof timeoutMs === 'number' ? timeoutMs : undefined, ...(constraint ? { constraint } : {}) },
  );
  if (out.ok) return jsonResponse({ ok: true, result: delegated && action === 'snapshot' ? delegatedSnapshot(out.result, prot) : out.result });
  if (out.error === 'refused') return errorResponse(409, out.body);
  return jsonResponse({ error: out.error, message: out.message }, out.error === 'ui-error' ? 500 : 504);
};
