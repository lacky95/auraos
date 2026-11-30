/**
 * D117.4 (owner OD4): the KV route's check of an app's read of an `os` key
 * (the allowlist is lib/access/kvAccess.ts, shared with the event views).
 */
import * as core from '@aura/core';
import { actingInstance, isTrustedOwnerAgent } from './access/identify.ts';
import { osKvReadAllowed } from './access/kvAccess.ts';

type OsKeyMgr = Parameters<typeof isTrustedOwnerAgent>[1];

function liveMgr(): OsKeyMgr {
  try { return core.getAppManager(); } catch { return null; }
}

/**
 * D117.4: the refusal of an app's read of an `os` key not named for it. The
 * caller is the verified principal (`locals.access`): an app instance acting
 * by itself; the owner (also through an app, D45) and the trusted owner
 * agents (D29) are not limited here.
 */
// @security-control inv.security-state-not-app-readable
export function osKeyRefusal(namespace: string, key: string, locals: Pick<App.Locals, 'access'>, mgr: OsKeyMgr = liveMgr()): Response | null {
  if (namespace !== 'os') return null;
  const p = locals.access?.principal;
  if (!p || p.kind !== 'instance') return null;
  const app = actingInstance(p)!;
  if (isTrustedOwnerAgent(app, mgr)) return null;
  if (osKvReadAllowed(key, app.appId, mgr?.isTrustedSystemCopy(app.appId) === true)) return null;
  return Response.json({
    error: 'os-key-not-readable', category: 'permission-denied',
    message: `os:${key} is not readable by apps (only the desktop preferences are; security configuration and state never are).`,
  }, { status: 403 });
}
