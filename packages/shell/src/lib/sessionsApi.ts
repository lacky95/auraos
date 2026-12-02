/**
 * D116 WP-S: a user's detachable sessions (`aura session ls|end`; `aura session attach` goes through the
 * exec bridge, server/exec-bridge.mjs, kind `attach`).
 *
 * Who: a user's own login (the desktop) or the user's own System Terminal (the session host acting for its
 * owner, D69). Every other instance is refused. S1: the owner lists (`?all=1`) and ends every user's
 * sessions but never attaches to another user's (the bridge's attach is the session's own user only).
 * Lists name sessions, never a process id, token or command. An end is the explicit end (`terminate`): the
 * whole session namespace goes, audited `session.ended`.
 */
import * as core from '@aura/core';
import type { CallerPrincipal } from './access/identify.js';
import { errorResponse, jsonResponse } from './appResponse.js';

export interface SessionRow {
  sessionId: string;
  instanceId: string;
  appId: string | null;
  userId: string | null;
  home: string;
  startedAt: string;
  /** `detached` (no client), `attached`, or `open` (a session that cannot detach). */
  state: 'detached' | 'attached' | 'open';
  detachedAt?: string;
}

export interface SessionsApiDeps {
  authenticate(request: Request): Promise<CallerPrincipal | Response>;
  /** The instance's app and owner (the session host check); undefined: unknown. */
  instance(instanceId: string): { appId: string; owner?: string } | undefined;
  sessionHostApps: ReadonlySet<string>;
  isOwner(userId: string): Promise<boolean>;
  openSessions(): core.RuntimeSessionInfo[];
  endSession(sessionId: string): Promise<boolean>;
  /** `session.ended` (core execAudit), attributed to the caller's principal. */
  audit(principal: CallerPrincipal, target: { appId?: string; instanceId: string }, detail: Record<string, unknown>): Promise<void>;
}

/** The user this caller acts for here: its own login, or its own System Terminal's owner; null otherwise. */
export function sessionsUser(p: CallerPrincipal, deps: Pick<SessionsApiDeps, 'instance' | 'sessionHostApps'>): string | null {
  if (p.kind === 'user' && p.verification === 'verified') return p.userId;
  if (p.kind !== 'instance' || p.verification !== 'verified' || p.sidecar || !deps.sessionHostApps.has(p.appId)) return null;
  const inst = deps.instance(p.instanceId);
  if (!inst || inst.appId !== p.appId || !inst.owner) return null;
  // A session host acts for its owner only (its token's `u`, when it names one, must be that owner).
  if (typeof p.userId === 'string' && p.userId !== inst.owner) return null;
  return inst.owner;
}

function row(s: core.RuntimeSessionInfo, deps: Pick<SessionsApiDeps, 'instance'>): SessionRow {
  return {
    sessionId: s.sessionId, instanceId: s.instanceId, appId: deps.instance(s.instanceId)?.appId ?? null,
    userId: s.userId ?? null, home: s.home, startedAt: s.startedAt,
    state: !s.detachable ? 'open' : s.detachedAt ? 'detached' : 'attached',
    ...(s.detachedAt ? { detachedAt: s.detachedAt } : {}),
  };
}

async function caller(request: Request, deps: SessionsApiDeps): Promise<{ principal: CallerPrincipal; userId: string; owner: boolean } | Response> {
  const p = await deps.authenticate(request);
  if (p instanceof Response) return p;
  const userId = sessionsUser(p, deps);
  if (!userId) return errorResponse(403, { error: 'forbidden', message: 'sessions are listed and ended from your own login or your own System Terminal' });
  return { principal: p, userId, owner: await deps.isOwner(userId).catch(() => false) };
}

/** `GET /api/sessions[?all=1]`: the caller's detachable sessions (root and non-detachable ones are not listed). */
export async function listSessions(request: Request, deps: SessionsApiDeps): Promise<Response> {
  const c = await caller(request, deps);
  if (c instanceof Response) return c;
  const all = new URL(request.url).searchParams.get('all') === '1';
  if (all && !c.owner) return errorResponse(403, { error: 'forbidden', message: 'only the owner lists every user\'s sessions' });
  const rows = deps.openSessions()
    .filter((s) => s.detachable && (all || s.userId === c.userId))
    .map((s) => row(s, deps));
  return jsonResponse({ sessions: rows });
}

/**
 * Counts of open detachable sessions (D116 N15: the admin warnings before an operation that ends them).
 * `instanceIds`: only those instances; `userId`: only that user's.
 */
export function detachedSessionCounts(sessions: core.RuntimeSessionInfo[], f: { instanceIds?: ReadonlySet<string>; userId?: string } = {}): { total: number; detached: number } {
  const hit = sessions.filter((s) => s.detachable && (!f.instanceIds || f.instanceIds.has(s.instanceId)) && (!f.userId || s.userId === f.userId));
  return { total: hit.length, detached: hit.filter((s) => s.detachedAt).length };
}

/** `DELETE /api/sessions/:id`: end one detachable session (your own; the owner: anyone's). */
export async function endSessionRoute(request: Request, sessionId: string, deps: SessionsApiDeps): Promise<Response> {
  const c = await caller(request, deps);
  if (c instanceof Response) return c;
  const s = deps.openSessions().find((x) => x.sessionId === sessionId && x.detachable);
  // Another user's session looks like a missing one to a member (no existence oracle).
  if (!s || (s.userId !== c.userId && !c.owner)) return errorResponse(404, { error: 'not-found', message: `no detachable session ${sessionId}` });
  const ended = await deps.endSession(sessionId);
  if (!ended) return errorResponse(404, { error: 'not-found', message: `session ${sessionId} is no longer open` });
  const appId = deps.instance(s.instanceId)?.appId;
  await deps.audit(c.principal, { ...(appId ? { appId } : {}), instanceId: s.instanceId },
    { sessionId, ...(s.userId && s.userId !== c.userId ? { of: s.userId } : {}) }).catch(() => undefined);
  return jsonResponse({ ok: true, sessionId });
}

/** The running shell's deps. */
export async function liveSessionsDeps(): Promise<SessionsApiDeps> {
  const { authenticate } = await import('./auth.js');
  const { SESSION_HOST_APPS } = await import('../../server/session-hosts.mjs');
  const mgr = core.getAppManager();
  return {
    authenticate,
    instance: (id) => mgr.getInstance(id) as { appId: string; owner?: string } | undefined,
    sessionHostApps: SESSION_HOST_APPS,
    isOwner: (userId) => core.getAuthServices().users.isOwner(userId),
    openSessions: () => mgr.openSessions(),
    endSession: (id) => mgr.endSession(id),
    audit: async (principal, target, detail) => {
      await core.getAuthServices().audit.record(core.execAudit(principal as Parameters<typeof core.execAudit>[0], 'session.ended', target, detail));
    },
  };
}
