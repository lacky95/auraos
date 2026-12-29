import type { APIRoute } from 'astro';
import { clientAction } from '../../../../../lib/clientSessionsApi.js';

/**
 * One shell client session (phase 5) — see ../index.ts.
 *
 *   POST …/<sid>/lock                       → {sid, lock:'locked', ttlMs}
 *   POST …/<sid>/unlock      {proof?}       → {sid, lock, ttlMs, unlockRefused?}
 *   POST …/<sid>/heartbeat   {lock?, proof?, shellSessionId?, focusedAt?, clientNow?}
 *                                            → keeps it alive; with `lock`, re-syncs the state;
 *                                              D163: records the attachment (`shellRefused` when the shell isn't the user's)
 *   POST …/<sid>/end                        → {ended}
 *
 * 404 `{error:'unknown-client-session'}` when the sid is unknown, invalid
 * or expired: the client registers a new one (and is treated as locked
 * until then).
 */
export const POST: APIRoute = ({ params, request }) => clientAction(request, params['sid'] ?? '', params['action'] ?? '');
