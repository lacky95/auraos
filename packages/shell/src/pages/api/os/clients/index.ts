import type { APIRoute } from 'astro';
import { registerClient } from '../../../../lib/clientSessionsApi.js';

/**
 * Shell client sessions (phase 5) — the lock state of one shell screen
 * (today: one browser tab), so the notification API can redact for a
 * locked screen on the SERVER.
 *
 *   POST /api/os/clients   {lock?: 'locked'|'unlocked', shellSessionId?, focusedAt?, clientNow?}
 *                          → 201 {sid, lock, ttlMs, unlockRefused?, shellRefused?}
 *   POST /api/os/clients/<sid>/lock | unlock | heartbeat {lock?, shellSessionId?, focusedAt?, clientNow?} | end   (see [sid]/[action].ts)
 *
 * The sid is NOT a credential and grants nothing: it only selects the
 * redaction view of an otherwise anonymous caller. Unknown or expired
 * sessions read as LOCKED. Heartbeat at least every `ttlMs / 3`.
 *
 * Unlocking goes through core's `UnlockVerifier` hook; today it allows any
 * client-reported unlock — the lock screen has no PIN, so this is NOT an
 * authentication boundary (privacy against glances only).
 *
 * D163: the screen's attachment to a shell session (`shellSessionId`,
 * `focusedAt`); the handlers are in lib/clientSessionsApi.ts.
 */
export const POST: APIRoute = ({ request }) => registerClient(request);
