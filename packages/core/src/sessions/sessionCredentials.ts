import { TERMINAL_APP_ID } from '../system/systemApps.js';
import type { SessionCaller, SessionContext } from './ExecBridge.js';

/**
 * The OS credentials of a jump or exec session (`OS_API_BASE`,
 * `AURA_INSTANCE_TOKEN`), so a CLI or MCP client run in the session reaches
 * the shell like it does from the user's Terminal. The token is minted for
 * this session only (InstanceTokens `mintSession`, claim `x`) and stops
 * verifying when the session ends (`endSession`).
 *
 *   kind user (--home private / ephemeral)  the session runs as the user's
 *       uid with their home: the token is the caller's own Terminal instance
 *       acting for that user, the identity the Terminal itself has. Only when
 *       the caller came through their Terminal (`caller.via`, checked against
 *       the instance's app and owner); otherwise the target app below.
 *   kind app (--home app)  the target instance acting for the user (an
 *       ordinary app's authority), or for itself without a user.
 *   kind root  none: a root tab runs in the Terminal itself.
 *
 * Never more than the caller had: the Terminal identity only for a caller
 * that presented that Terminal's token. Sidecar sessions never get here
 * (ExecBridge runs them in the foreign image without this).
 *
 * STATUS (merge of feature/shell-redesign into the release candidate, 2026-12-28): not wired. The composition
 * root (system/compose.ts) hands ExecBridge neither of these: D135 (R-A) and `inv.ordinary-session-no-app-credential`
 * keep app credentials and Context keys out of an ordinary jump. Enabling it needs the owner's decision.
 */
export interface SessionCredentialDeps {
  tokens: { mintSession(instanceId: string, sessionId: string, userId?: string): string | null };
  /** The shell's address as an app container reaches it. */
  osApiBase(): string | null;
  /** A running instance's app and owner, or null. */
  instance(instanceId: string): { appId: string; owner?: string | undefined } | null;
}

export interface SessionCredentialInput {
  instanceId: string;
  sessionId: string;
  ctx: Pick<SessionContext, 'kind'>;
  caller: SessionCaller;
}

export function sessionCredentials(deps: SessionCredentialDeps, input: SessionCredentialInput): Record<string, string> | null {
  const { instanceId, sessionId, ctx, caller } = input;
  if (ctx.kind === 'root' || caller.root) return null;
  // A Terminal is reached over its private network, not the app address: no credentials into one.
  if (deps.instance(instanceId)?.appId === TERMINAL_APP_ID) return null;
  const base = deps.osApiBase();
  if (!base) return null;
  const userId = caller.user?.userId;
  let token: string | null = null;
  if (ctx.kind === 'user' && userId && caller.via) {
    const host = deps.instance(caller.via.instanceId);
    if (host && host.appId === TERMINAL_APP_ID && host.owner === userId) {
      token = deps.tokens.mintSession(caller.via.instanceId, sessionId, userId);
    }
  }
  token ??= deps.tokens.mintSession(instanceId, sessionId, userId);
  return token ? { OS_API_BASE: base, AURA_INSTANCE_TOKEN: token } : null;
}
