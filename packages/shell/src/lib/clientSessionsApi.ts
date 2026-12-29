/**
 * `/api/os/clients` (phase 5): one shell screen (a browser tab) and its lock
 * state; the routes in `pages/api/os/clients/` translate to these handlers.
 *
 * D163: the record is also the tab's ATTACHMENT to a shell session. A tab
 * sends `shellSessionId` (absent: the default shell) and `focusedAt` with
 * the registration and each heartbeat (`clientNow`, the tab's clock when it
 * sent them, lets the focus time be taken on the server's clock). The shell
 * must be the screen's user's own: the kernel decides (core ShellSessions
 * `get` / `attach`); an unknown or another user's shell is not recorded and
 * the answer names it (`shellRefused: SHELL_SESSION_NOT_FOUND`), while the
 * screen itself still registers (its lock state never depends on the shell).
 * A screen bound to no user (anyone but a signed-in user's own login) keeps
 * no attachment.
 */
import * as core from '@aura/core';
import type { ClientAttachment, ClientSessionStore, ShellSessionStore } from '@aura/core';
import { errorResponse, jsonResponse } from './appResponse.js';
import { readJson } from './notificationCaller.js';
import { authenticate } from './auth.js';

/** A heartbeat re-stamps the shell's `lastAttachedAt` at most this often (one KV write per tab and minute). */
export const ATTACH_STAMP_MS = 60_000;

export interface ClientSessionsApiDeps {
  clients: () => Pick<ClientSessionStore, 'register' | 'lock' | 'unlock' | 'heartbeat' | 'end' | 'get'> | null;
  shells: () => Pick<ShellSessionStore, 'get' | 'attach'> | null;
  /** The signed-in user's own login (not an app acting for one), or null. */
  owner: (request: Request) => Promise<{ userId: string; loginSessionId: string } | null>;
  now?: () => number;
}

const services = () => core.getAuthServices() as { clientSessions?: ClientSessionStore; shellSessions?: ShellSessionStore };

export const defaultClientSessionsApiDeps: ClientSessionsApiDeps = {
  clients: () => services().clientSessions ?? null,
  shells: () => services().shellSessions ?? null,
  owner: async (request) => {
    try {
      const p = await authenticate(request);
      if (!(p instanceof Response) && p.kind === 'user' && !p.through) return { userId: p.userId, loginSessionId: p.sessionId };
    } catch { /* unbound */ }
    return null;
  },
};

const unavailable = () => errorResponse('client sessions are not available in the running core yet', 503);

/**
 * What a tab reports about its attachment, checked: the shell id when it is
 * the user's (`attach` stamps it when `stamp`), and the focus time moved
 * onto the server's clock. Without a user nothing is kept.
 */
export async function resolveAttachment(
  body: Record<string, unknown>, userId: string | undefined, deps: ClientSessionsApiDeps, opts: { stamp: boolean },
): Promise<{ attachment: ClientAttachment; refused?: string }> {
  if (!userId) return { attachment: {} };
  const now = (deps.now ?? Date.now)();
  const attachment: ClientAttachment = {};
  const focusedAt = body['focusedAt'];
  if (typeof focusedAt === 'number' && Number.isFinite(focusedAt) && focusedAt > 0) {
    const clientNow = body['clientNow'];
    const ago = typeof clientNow === 'number' && Number.isFinite(clientNow) ? Math.max(0, clientNow - focusedAt) : 0;
    attachment.focusedAt = Math.min(now, now - ago);
  }
  const shellSessionId = body['shellSessionId'];
  if (shellSessionId === undefined || shellSessionId === null) return { attachment };
  const refused = { attachment, refused: core.SHELL_SESSION_ERROR_CODES.notFound };
  if (!core.isShellSessionId(shellSessionId)) return refused;
  if (shellSessionId === core.DEFAULT_SHELL_SESSION_ID) return { attachment: { ...attachment, shellSessionId } };
  const store = deps.shells();
  if (!store) return refused;
  let rec = await store.get(userId, shellSessionId).catch(() => null);
  if (rec && (opts.stamp || now - rec.lastAttachedAt > ATTACH_STAMP_MS)) rec = await store.attach(userId, shellSessionId).catch(() => rec);
  return rec ? { attachment: { ...attachment, shellSessionId } } : refused;
}

/** POST /api/os/clients `{lock?, proof?, shellSessionId?, focusedAt?, clientNow?}` → 201 `{sid, lock, ttlMs, unlockRefused?, shellRefused?}` */
export async function registerClient(request: Request, deps: ClientSessionsApiDeps = defaultClientSessionsApiDeps): Promise<Response> {
  const body = await readJson(request);
  if (body instanceof Response) return body;
  const lock = body['lock'];
  if (lock !== undefined && lock !== 'locked' && lock !== 'unlocked') return errorResponse("lock must be 'locked' or 'unlocked'", 400);
  const store = deps.clients();
  if (!store) return unavailable();
  // D87 B1: a screen opened by a signed-in user (its own login, not an app) is that user's,
  // and ends with its login session. Anyone else registers an unbound screen, as before.
  const owner = await deps.owner(request);
  try {
    const { attachment, refused } = await resolveAttachment(body, owner?.userId, deps, { stamp: true });
    const s = await store.register({
      lock: (lock as 'locked' | 'unlocked' | undefined) ?? 'locked', ...(owner ?? {}), ...attachment,
      ...(body['proof'] !== undefined ? { proof: body['proof'] } : {}),
    });
    return jsonResponse({ ...s, ...(refused ? { shellRefused: refused } : {}) }, 201);
  } catch (err) {
    return errorResponse(`client session: ${(err as Error).message}`, 500);
  }
}

/** POST /api/os/clients/<sid>/<lock|unlock|heartbeat|end> */
export async function clientAction(
  request: Request, sid: string, action: string, deps: ClientSessionsApiDeps = defaultClientSessionsApiDeps,
): Promise<Response> {
  const body = await readJson(request);
  if (body instanceof Response) return body;
  const store = deps.clients();
  if (!store) return unavailable();
  const proof = body['proof'];
  let s: Awaited<ReturnType<ClientSessionStore['heartbeat']>>;
  let refused: string | undefined;
  switch (action) {
    case 'lock':
      s = await store.lock(sid);
      break;
    case 'unlock':
      s = await store.unlock(sid, proof);
      break;
    case 'heartbeat': {
      const lock = body['lock'];
      if (lock !== undefined && lock !== 'locked' && lock !== 'unlocked') return errorResponse("lock must be 'locked' or 'unlocked'", 400);
      // D163: the screen's own user (from its record) decides whose shell it may name.
      const hasAttachment = body['shellSessionId'] !== undefined || body['focusedAt'] !== undefined;
      const rec = hasAttachment ? await store.get(sid) : null;
      const r = rec ? await resolveAttachment(body, rec.userId, deps, { stamp: false }) : { attachment: {} };
      refused = r.refused;
      s = await store.heartbeat(sid, {
        ...(lock ? { lock: lock as 'locked' | 'unlocked' } : {}), ...(proof !== undefined ? { proof } : {}), ...r.attachment,
      });
      break;
    }
    case 'end':
      return jsonResponse({ ended: await store.end(sid) });
    default:
      return errorResponse(`unknown action '${action}' — use lock | unlock | heartbeat | end`, 404);
  }
  if (!s) return jsonResponse({ error: 'unknown-client-session', message: 'unknown or expired client session — register a new one (POST /api/os/clients)' }, 404);
  return jsonResponse({ ...s, ...(refused ? { shellRefused: refused } : {}) });
}
