/**
 * Member accounts (Phase 5 stream I.2 part 2; D82, D83 §6), the host
 * operator's alone: `aura admin user …` in the master container, one
 * operator ticket per request (route manifest `HOST_OPERATOR_ONLY`). Never
 * the desktop, an app or an approval. No UI, invitations, RBAC or IdP.
 *
 *   GET    /api/admin/users                 → { users: [{ id, username, role, status, uid, gid, createdAt, grants }] }
 *   POST   /api/admin/users {username, role?}
 *          → { user: { id, username, role }, created }: a member without a
 *            password; the CLI then prints a one-time enrolment code (a
 *            `reset` ticket bound to the id, made on the host, never here)
 *   POST   /api/admin/users/<user> {action: 'disable'|'enable'}
 *          disable: the record's status, the user's login sessions and shell
 *          screens (core `setDisabled`), then its Terminal and jump sessions
 *          (kernel `endUserSessions`); enable: sign-in again with the same
 *          id, uid, home and grants. Nothing is ever deleted.
 *   POST   /api/admin/users/<user>/grants {change: 'grant'|'revoke', access: 'use'|'jump', appId}
 *          (a jump revoke also ends the user's open sessions in that app, D116)
 *          `app.use:<installationId>` / `app.jump:<installationId>`, explicit,
 *          never implied by `add`; audited `auth.user-grant`.
 *
 * `<user>` is a user id or a username. Responses name users by id and
 * username, never a hash; audit entries by id (C6).
 */
import * as core from '@aura/core';
import { usernameRefusal } from './authSurface.js';
import type { APIContext } from 'astro';
import { membersAllowed } from '../../server/access-mode.mjs';
import { ownerUiApp } from '../../server/gateway-identity.mjs';
import { SESSION_HOST_APPS } from '../../server/session-hosts.mjs';
import { authenticate } from './auth.ts';
import { json } from './approvals/service.ts';

type Ctx = Pick<APIContext, 'request' | 'params'>;

/** The host operator, else the refusal (its text names no container: it answers any caller). The manifest refuses everyone else first. */
async function operator(ctx: Ctx): Promise<Response | null> {
  const p = await authenticate(ctx.request);
  if (p instanceof Response) return p;
  return p.kind === 'operator' ? null : json({ error: 'host-operator-only', message: `Accounts are managed on the host: ${core.hostShellCommand('aura admin user …')}` }, 403);
}

async function body(ctx: Ctx): Promise<Record<string, unknown> | Response> {
  try {
    const b = await ctx.request.json();
    if (!b || typeof b !== 'object' || Array.isArray(b)) return json({ error: 'invalid-request', message: 'body must be a JSON object' }, 400);
    return b as Record<string, unknown>;
  } catch { return json({ error: 'invalid-request', message: 'body must be JSON' }, 400); }
}

/** The account `<user>` names: an id, else a username through the index. */
async function accountOf(ref: unknown): Promise<core.UserAccount | null> {
  if (typeof ref !== 'string' || !ref) return null;
  const { users } = core.getAuthServices();
  return (await users.getUser(ref)) ?? (await users.getUser((await users.userIdOf(ref)) ?? ''));
}

const ACCESS = { use: core.appUsePermission, jump: core.appJumpPermission } as const;
type Access = keyof typeof ACCESS;

/** `use:<appId>` / `jump:<appId>` for each of the user's grants (the installation's app, when it is installed). */
async function grantsOf(userId: string, appOf: Map<string, string>): Promise<string[]> {
  const out: string[] = [];
  for (const g of await core.getAuthServices().grants.listAll()) {
    if (g.subject.kind !== 'user' || g.subject.id !== userId) continue;
    const m = /^app\.(use|jump):(.+)$/.exec(g.permission);
    if (m) out.push(`${m[1]}:${appOf.get(m[2]!) ?? m[2]}`);
  }
  return out.sort();
}

async function installations(): Promise<Map<string, string>> {
  const mgr = core.getAppManager();
  const out = new Map<string, string>();
  for (const m of mgr.registry.getAll()) {
    const id = await mgr.installationIdOf(m.id);
    if (id) out.set(id, m.id);
  }
  return out;
}

export async function listUsers(ctx: Ctx): Promise<Response> {
  const refused = await operator(ctx);
  if (refused) return refused;
  const { users, identity } = core.getAuthServices();
  const appOf = await installations();
  const rows = [];
  for (const u of await users.listUsers()) {
    const ident = await identity.getUser(u.id);
    rows.push({
      id: u.id, username: u.username, role: u.role, status: u.disabled ? 'disabled' : 'active',
      uid: ident?.uid ?? null, gid: ident?.gid ?? null, createdAt: u.createdAt, grants: await grantsOf(u.id, appOf),
      linux: linuxAccountOf(u.username, ident?.uid ?? null),
    });
  }
  return json({ users: rows });
}

/**
 * D116 Q4: the host operator renames an account (`aura admin user rename`): the same Identity
 * operation as the self-service route (one policy, atomic, audited); id, uid/gid, home path,
 * role and grants stay. Existing sessions keep their environment; new ones use the new name.
 */
async function renameAccount(account: core.UserAccount, username: unknown): Promise<Response> {
  let r: Awaited<ReturnType<ReturnType<typeof core.getAuthServices>['users']['renameUser']>>;
  try { r = await core.getAuthServices().users.renameUser(account.id, username, core.operatorAttribution()); }
  catch (err) {
    const refusal = usernameRefusal(err, username);
    if (refusal) return refusal;
    throw err;
  }
  if (!r.ok) return json({ error: r.reason }, r.reason === 'no-user' ? 404 : 409);
  return json({ ok: true, user: { id: account.id, username: r.user.username, previous: account.username }, changed: r.changed });
}

/**
 * D116 Q2: the Linux account the user has in personal environments: the username, or the legacy
 * compatibility name `user-<uid>` (with why), or `null` when none is safe (their sessions fail closed).
 */
function linuxAccountOf(username: string, uid: number | null): { name: string | null; legacy: boolean; reason?: string } {
  if (uid === null) return { name: null, legacy: false, reason: 'no-linux-identity' };
  try { return core.personalLinuxAccount(username, uid); } catch { return { name: null, legacy: true, reason: 'no-safe-account' }; }
}

export async function addUser(ctx: Ctx): Promise<Response> {
  const refused = await operator(ctx);
  if (refused) return refused;
  const b = await body(ctx);
  if (b instanceof Response) return b;
  if (b['role'] !== undefined && b['role'] !== 'member') {
    return json({ error: 'invalid-role', message: 'only member accounts can be created; there is exactly one owner (D5, D16)' }, 400);
  }
  // Members exist only where the access policy is enforced (access-mode.mjs `membersAllowed`).
  if (!membersAllowed()) {
    return json({ error: 'members-need-enforce', message: 'Member accounts need AURA_ACCESS_ENFORCE=enforce: in report or off mode nothing refuses a member what only the owner may do.' }, 409);
  }
  try {
    const { user, created } = await core.getAuthServices().users.createUser({ username: String(b['username'] ?? ''), role: 'member' }, core.operatorAttribution());
    return json({ user: { id: user.id, username: user.username, role: user.role }, created }, created ? 201 : 200);
  } catch (err) {
    if (err instanceof core.UserStoreError) return json({ error: err.code, message: err.message }, 400);
    return json({ error: 'failed', message: (err as Error).message }, 500);
  }
}

export async function setUserStatus(ctx: Ctx): Promise<Response> {
  const refused = await operator(ctx);
  if (refused) return refused;
  const b = await body(ctx);
  if (b instanceof Response) return b;
  const action = b['action'];
  if (action !== 'disable' && action !== 'enable' && action !== 'rename') return json({ error: 'invalid-request', message: 'expected { action: "disable" | "enable" | "rename" }' }, 400);
  const account = await accountOf(ctx.params['id']);
  if (!account) return json({ error: 'no-user' }, 404);
  if (action === 'rename') return renameAccount(account, b['username']);
  const disabled = action === 'disable';
  const r = await core.getAuthServices().users.setDisabled(account.id, disabled, core.operatorAttribution());
  if (!r.ok) {
    if (r.reason === 'owner') return json({ error: 'owner', message: 'The owner is never disabled (break-glass). Recover it with aura user reset-password.' }, 409);
    return json({ error: r.reason }, r.reason === 'no-user' ? 404 : 409);
  }
  // D82: after the status and the revoke, what the user still runs as a session ends.
  // Also on a repeated disable: a Terminal started in between goes too.
  let ended: core.UserSessionsEnded | null = null;
  if (disabled) {
    try { ended = await core.getAppManager().endUserSessions(account.id); } catch { ended = null; }
    await core.getAuthServices().audit.record({
      by: core.operatorAttribution(), action: core.IDENTITY_AUDIT_ACTIONS.userSessionsEnded, target: `user:${account.id}`,
      outcome: ended && ended.terminalsFailed === 0 ? 'ok' : 'failed', detail: { ...(ended ?? { error: 'kernel unavailable' }) },
    }).catch(() => undefined);
  }
  const complete = !disabled || (r.sessionsRevoked !== null && !!ended && ended.terminalsFailed === 0);
  return json({
    ok: complete, user: { id: account.id, username: account.username }, status: disabled ? 'disabled' : 'active',
    changed: r.changed, sessionsRevoked: r.sessionsRevoked, ...(disabled ? { ended } : {}),
  }, complete ? 200 : 500);
}

export async function changeUserGrant(ctx: Ctx): Promise<Response> {
  const refused = await operator(ctx);
  if (refused) return refused;
  const b = await body(ctx);
  if (b instanceof Response) return b;
  const { change, access, appId } = b;
  if ((change !== 'grant' && change !== 'revoke') || (access !== 'use' && access !== 'jump') || typeof appId !== 'string' || !appId) {
    return json({ error: 'invalid-request', message: 'expected { change: "grant" | "revoke", access: "use" | "jump", appId }' }, 400);
  }
  const account = await accountOf(ctx.params['id']);
  if (!account) return json({ error: 'no-user' }, 404);
  if (account.role === 'owner') return json({ error: 'owner', message: 'The owner holds every app already; grants are for members.' }, 409);
  // The owner's management UIs act as the owner (D45); they are not a member's app. The System Terminal is
  // the exception: it is in that list for the owner's instance picker only, and each user's own session host
  // (D69); a member's use grant is its own Terminal (D82).
  if (change === 'grant' && ownerUiApp(appId) && !SESSION_HOST_APPS.has(appId)) {
    return json({ error: 'owner-ui-app', message: `${appId} is the owner's management UI (D45); it is not granted to members in Phase 5.` }, 409);
  }
  const mgr = core.getAppManager();
  if (!mgr.getManifest(appId)) return json({ error: 'no-app', message: `${appId} is not installed` }, 404);
  const installationId = await mgr.installationIdOf(appId);
  if (!installationId) return json({ error: 'no-installation', message: `${appId} has no installation record yet; start it once as the owner` }, 409);
  const permission = ACCESS[access as Access](installationId);
  const { grants, audit } = core.getAuthServices();
  const subject = { kind: 'user', id: account.id } as const;
  let changed: boolean;
  try {
    changed = change === 'grant'
      ? (await grants.grant(subject, permission, { by: core.operatorAttribution() })).changed
      : (await grants.revoke(subject, permission)) !== null;
  } catch (err) {
    const status = (err as { status?: unknown }).status;
    return json({ error: (err as Error).message }, typeof status === 'number' ? status : 500);
  }
  // D116 session contract: a revoked jump grant ends the user's open sessions in that app at once
  // (also when the grant was already gone: a session opened before survives nothing).
  const jumpSessionsEnded = change === 'revoke' && access === 'jump' ? await endJumpSessionsIn(mgr, account.id, appId) : undefined;
  await audit.record({
    by: core.operatorAttribution(), action: core.IDENTITY_AUDIT_ACTIONS.userGrant, target: `user:${account.id}`,
    detail: { change, permission, appId, changed, ...(jumpSessionsEnded ? { jumpSessionsEnded } : {}) },
  }).catch(() => undefined);
  const complete = !jumpSessionsEnded || jumpSessionsEnded.failed === 0;
  return json({
    ok: complete, user: { id: account.id, username: account.username }, permission, appId, changed,
    ...(jumpSessionsEnded ? { jumpSessionsEnded } : {}),
  }, complete ? 200 : 500);
}

/** The user's open in-environment sessions in instances of `appId`, ended through the kernel. */
async function endJumpSessionsIn(
  mgr: ReturnType<typeof core.getAppManager>, userId: string, appId: string,
): Promise<{ ended: number; failed: number }> {
  let ended = 0;
  let failed = 0;
  for (const r of mgr.openSessions()) {
    if (r.userId !== userId || mgr.getInstance(r.instanceId)?.appId !== appId) continue;
    if (await mgr.endSession(r.sessionId).catch(() => false)) ended++;
    else failed++;
  }
  return { ended, failed };
}
