import { TERMINAL_APP_ID } from '../system/systemApps.js';
import { grantedContextEnv, type GrantedContextDeps } from '../context/index.js';
import { isProtectedContextKey } from '../security/options.js';
import type { AuditInput } from '../auth/index.js';
import type { SessionCaller, SessionContext } from './ExecBridge.js';

/**
 * The Context keys of a jump or exec session, so a CLI run in it (an agent's
 * model key, a login) works as it does in the user's Terminal. The same rule
 * as an instance's start (context/grantedContext.ts: declared AND granted,
 * D120 key grants, the user's vault first, protected keys never), for the
 * installation the session acts as (sessionCredentials.ts):
 *
 *   kind user (--home private / ephemeral)  the keys of the caller's own
 *       Terminal, acting for that user: only when the caller came through it
 *       (`caller.via`, checked against the instance's app and owner). Never
 *       the target app's keys: the session is the user, not the app.
 *   kind app (--home app)  the keys the target instance itself starts with
 *       (its owner's), only for that owner: a member with `app.jump` never
 *       gets the owner's personal keys.
 *   kind root, a session into a Terminal, no Terminal behind a user session:
 *       none. Sidecar sessions never get here (ExecBridge).
 *
 * A key never replaces the session's own env (home, identity, credentials).
 * Values stay in the session's env: the instance's D120 use record is not
 * touched (it names the instance a revoke must restart); the use is audited
 * by name only (`context.grant-use`, via `jump-session`).
 *
 * STATUS (merge of feature/shell-redesign into the release candidate, 2026-12-28): not wired. The composition
 * root (system/compose.ts) hands ExecBridge neither of these: D135 (R-A) and `inv.ordinary-session-no-app-credential`
 * keep app credentials and Context keys out of an ordinary jump. Enabling it needs the owner's decision.
 */
export interface SessionContextEnvDeps {
  context: GrantedContextDeps;
  /** A running instance's app and owner, or null. */
  instance(instanceId: string): { appId: string; owner?: string | undefined } | null;
  /** An app's manifest `context[]`. */
  declared(appId: string): readonly string[] | undefined;
  audit?(entry: AuditInput): Promise<unknown>;
}

export interface SessionContextEnvInput {
  instanceId: string;
  sessionId: string;
  ctx: Pick<SessionContext, 'kind'>;
  caller: SessionCaller;
}

/** Whose keys a session gets: the installation and the user they resolve for, or null for none. */
export function sessionContextSource(
  deps: Pick<SessionContextEnvDeps, 'instance'>, input: SessionContextEnvInput,
): { appId: string; instanceId: string; userId?: string } | null {
  const { instanceId, ctx, caller } = input;
  if (ctx.kind === 'root' || caller.root) return null;
  const target = deps.instance(instanceId);
  if (!target || target.appId === TERMINAL_APP_ID) return null;
  const userId = caller.user?.userId;
  if (ctx.kind === 'user') {
    if (!userId || !caller.via) return null;
    const host = deps.instance(caller.via.instanceId);
    if (!host || host.appId !== TERMINAL_APP_ID || host.owner !== userId) return null;
    return { appId: host.appId, instanceId: caller.via.instanceId, userId };
  }
  if (ctx.kind === 'app') {
    if (!userId) return null;
    if (target.owner && target.owner !== userId) return null;
    return { appId: target.appId, instanceId, ...(target.owner ? { userId: target.owner } : {}) };
  }
  return null;
}

/** Session env names a Context key never takes (the session's identity, home and credentials). */
function reservedSessionKey(key: string): boolean {
  return isProtectedContextKey(key) || key === 'SHELL' || key === 'TMPDIR';
}

export async function sessionContextEnv(deps: SessionContextEnvDeps, input: SessionContextEnvInput): Promise<Record<string, string>> {
  const src = sessionContextSource(deps, input);
  if (!src) return {};
  // keyGrantUse dropped: the instance's own start record stays as its start wrote it.
  const { keyGrantUse: _record, ...context } = deps.context;
  const { env, granted } = await grantedContextEnv({
    appId: src.appId, declared: deps.declared(src.appId), instanceId: src.instanceId,
    ...(src.userId ? { userId: src.userId } : {}),
  }, context, 'jump-session');
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (!reservedSessionKey(k)) out[k] = v;
  const names = Object.keys(granted).filter((k) => k in out);
  if (names.length && deps.audit) {
    try {
      await deps.audit({
        by: { kind: 'system' }, action: 'context.grant-use', target: `app:${src.appId}`, outcome: 'ok',
        detail: {
          app: src.appId, instance: src.instanceId, user: src.userId, session: input.sessionId, target: input.instanceId,
          keys: names, selectors: [...new Set(names.map((k) => granted[k]!))], via: 'jump-session',
        },
      });
    } catch { /* the audit trail must not fail the session */ }
  }
  return out;
}
