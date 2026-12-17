/**
 * The Home Resolver's rule set (Phase 5 streams I and H; D65, D67, D72, D74).
 *
 * `planHomeTarget` is the rule set as a pure function: which directory a
 * process sees as `/home/aura`. The kernel resolver (HomeResolver.ts) applies
 * it at every spawn and session; `homePlan` sets it against the home each
 * running instance actually has, for `GET /api/admin/homes/plan`.
 *
 *   application, sidecar   the App Home: `apphomes/<installationId>/global`, or
 *                          `…/users/<userId>` for `environmentScope: user`;
 *                          never a Private Home (D84: human users only)
 *   user-environment       the session user's Private Home (D107 S2;
 *                          `terminal-session` is its read alias)
 *   jump                   `private` (default) the jumping user's Private Home,
 *                          `app` the App Home, `ephemeral` a tmpfs
 *
 * Fail closed, never a downgrade: an unresolved installation, a missing user
 * or a principal where none belongs is a `HomeDeniedError`. Runtime
 * capability checks stay with stream H's resolver.
 */
import { join } from 'node:path';
import { homeDirFor, homeSubpathFor } from '../scopes/index.js';
import { HomeDeniedError, canonicalExecutionContext, type EnvironmentScope, type ExecutionContext, type HomeKind, type JumpHomeMode } from './types.js';
import { isUserEnvironment } from '../system/systemApps.js';

/** App Homes, as a subpath inside the app-data volume (D65). */
export const APP_HOMES_SUBPATH = 'aura/apphomes';

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function appHomeSubpath(installationId: string, scope: EnvironmentScope, userId?: string, preview = false): string {
  if (!SEGMENT.test(installationId)) throw new HomeDeniedError('installation-unresolved', 'invalid installation id');
  if (preview) {
    // A preview (Track P) runs the user's workspace on a copy of the data: never in the installed app's home.
    if (!userId || !SEGMENT.test(userId)) throw new HomeDeniedError('user-required', 'a preview\'s App Home needs its user');
    return `${APP_HOMES_SUBPATH}/${installationId}/previews/${userId}`;
  }
  if (scope === 'global') return `${APP_HOMES_SUBPATH}/${installationId}/global`;
  if (!userId || !SEGMENT.test(userId)) throw new HomeDeniedError('user-required', 'a per-user App Home needs its user');
  return `${APP_HOMES_SUBPATH}/${installationId}/users/${userId}`;
}

export interface HomeTargetRequest {
  installationId: string | null;
  environmentScope: EnvironmentScope;
  executionContext: ExecutionContext;
  /** The instance's owner (application, sidecar) or the session's user (user-environment, jump). */
  userId?: string;
  jumpHomeMode?: JumpHomeMode;
  /** Only `jump` and `user-environment` carry one (D84: no Private Home without a human user). */
  principal?: { userId: string; role: 'owner' | 'member' };
  /** A preview instance (Track P): its own App Home per user, beside the installation's. */
  preview?: boolean;
}

/** Where `/home/aura` will come from, and whose identity owns it. */
export interface HomeTarget {
  kind: HomeKind;
  /** Shell view; null for `ephemeral`. */
  hostPath: string | null;
  volumeSubpath: string | null;
  /** The identity that will own the directory. */
  owner: { kind: 'app'; installationId: string } | { kind: 'user'; userId: string } | null;
}

export function planHomeTarget(dataDir: string, req: HomeTargetRequest): HomeTarget {
  const appHome = (): HomeTarget => {
    if (!req.installationId) throw new HomeDeniedError('installation-unresolved', 'the installation is not known');
    const sub = appHomeSubpath(req.installationId, req.environmentScope, req.userId, req.preview && req.executionContext !== 'jump');
    return {
      kind: req.environmentScope === 'global' ? 'app-global' : 'app-user',
      hostPath: join(dataDir, ...sub.split('/')), volumeSubpath: sub,
      owner: { kind: 'app', installationId: req.installationId },
    };
  };
  const privateHome = (): HomeTarget => {
    const p = req.principal;
    if (!p) throw new HomeDeniedError('user-required', 'a Private Home needs the verified user');
    if (req.userId !== undefined && req.userId !== p.userId) throw new HomeDeniedError('not-authorized', 'a Private Home is its own user\'s only');
    return { kind: 'private', hostPath: homeDirFor(dataDir, p.userId), volumeSubpath: homeSubpathFor(p.userId), owner: { kind: 'user', userId: p.userId } };
  };
  switch (canonicalExecutionContext(req.executionContext)) {
    case 'application':
    case 'sidecar':
      if (req.principal) throw new HomeDeniedError('private-home-not-allowed', 'an app process never carries a user principal for its home');
      return appHome();
    case 'user-environment':
      return privateHome();
    case 'jump':
      switch (req.jumpHomeMode ?? 'private') {
        case 'private': return privateHome();
        case 'app': return appHome();
        case 'ephemeral':
          if (!req.principal) throw new HomeDeniedError('user-required', 'a jump needs the verified user');
          return { kind: 'ephemeral', hostPath: null, volumeSubpath: null, owner: { kind: 'user', userId: req.principal.userId } };
      }
  }
  throw new HomeDeniedError('not-authorized', 'unknown execution context');
}

export interface HomePlanInstance {
  instanceId: string;
  appId: string;
  installationId: string | null;
  environmentScope: EnvironmentScope;
  /** The instance's server-side owner. */
  owner?: string;
  /**
   * D107-a (D108 P9): the effective home environment its owner's setup authorizes NOW
   * (`PrivateHomeSpawnPort.homeEnvironmentFor`, the start path's own answer). `private`
   * makes the instance a user environment (its owner's Private Home); absent or `app`:
   * the App Home. Never derived from the home it runs with (that is what the plan judges).
   */
  homeEnvironment?: 'app' | 'private';
  /** With `private`: the owner-environment sidecars authorized now (`home.private.sidecar:<name>`), sorted. */
  privateSidecars?: string[];
  /** The `/home/aura` source the instance runs with; null when unknown (started by an earlier release). */
  currentHostPath: string | null;
}

export interface HomePlanRow {
  instanceId: string;
  appId: string;
  installationId: string | null;
  executionContext: ExecutionContext;
  current: string | null;
  target: HomeTarget | null;
  /** `same`, `moves` (H will mount another directory) or `denied` (fails closed under H). */
  change: 'same' | 'moves' | 'denied';
  denied?: string;
  /** D107-a: `private` for an instance whose effective home environment is private (never for the Terminal). */
  homeEnvironment?: 'private';
  /** D107-a: its sidecars that may hold the same Private Home (authorized now); none other may. */
  privateSidecars?: string[];
}

export interface HomePlanReport {
  version: 1;
  generatedAt: string;
  mode: 'report';
  rows: HomePlanRow[];
  summary: { same: number; moves: number; denied: number };
}

/** Each instance's home against the rule set's target, per instance. Reads nothing on disk. */
export function homePlan(dataDir: string, instances: readonly HomePlanInstance[], opts: { now?: () => number } = {}): HomePlanReport {
  const rows: HomePlanRow[] = [];
  for (const inst of [...instances].sort((a, b) => a.appId.localeCompare(b.appId) || a.instanceId.localeCompare(b.instanceId))) {
    const userEnv = isUserEnvironment({ appId: inst.appId, ...(inst.homeEnvironment ? { homeEnvironment: inst.homeEnvironment } : {}) });
    const executionContext: ExecutionContext = userEnv ? 'user-environment' : 'application';
    const d107 = userEnv && inst.homeEnvironment === 'private' ? { homeEnvironment: 'private' as const, privateSidecars: [...(inst.privateSidecars ?? [])].sort() } : {};
    const base = { instanceId: inst.instanceId, appId: inst.appId, installationId: inst.installationId, executionContext, current: inst.currentHostPath, ...d107 };
    try {
      const target = planHomeTarget(dataDir, {
        installationId: inst.installationId, environmentScope: inst.environmentScope, executionContext,
        ...(inst.owner ? { userId: inst.owner } : {}),
        // A user environment's session user is its owner (D69); the role does not choose the home.
        ...(userEnv && inst.owner ? { principal: { userId: inst.owner, role: 'member' as const } } : {}),
      });
      rows.push({ ...base, target, change: target.hostPath === inst.currentHostPath ? 'same' : 'moves' });
    } catch (err) {
      if (!(err instanceof HomeDeniedError)) throw err;
      rows.push({ ...base, target: null, change: 'denied', denied: err.reason });
    }
  }
  const count = (c: HomePlanRow['change']) => rows.filter((r) => r.change === c).length;
  return {
    version: 1, generatedAt: new Date((opts.now ?? Date.now)()).toISOString(), mode: 'report', rows,
    summary: { same: count('same'), moves: count('moves'), denied: count('denied') },
  };
}
