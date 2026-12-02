/**
 * The kernel Home Resolver (D65 §12, D67, D72, D74, D79; Phase 5 stream H).
 *
 * One function decides which directory a process sees as its home, and where
 * (`logicalPath`):
 *
 *   application, sidecar   the App Home of the installation: `global`, or the
 *                          owner's `users/<userId>` for `environmentScope: user`.
 *                          Never a Private Home (D65 §8, D84).
 *   user-environment       the session user's Private Home (D69; D107 S2,
 *                          `terminal-session` is its read alias). The
 *                          instance itself is the user's session context
 *                          (P5-4), so it needs a namespace runtime and runs
 *                          as that user (stream T); as root only while the
 *                          owner's home still awaits the ownership apply
 *                          (AppManager `ownerHomeAwaitsOwnership`). D107-a
 *                          (D108 P9): also an app instance whose effective
 *                          home environment is `private` (the user's
 *                          `home.private` grant), as that user, never root.
 *   jump                   `private` (default) the jumping user's Private
 *                          Home, `app` the App Home (D79: as the app's
 *                          identity, owner or `app.jump:<installationId>`),
 *                          `ephemeral` a tmpfs. Every jump needs a runtime
 *                          that opens sessions inside the running environment
 *                          (D74); `private` and `ephemeral` also need the
 *                          per-session Private Home mapping and a non-root
 *                          target instance (J.5).
 *
 * The path rules are `planHomeTarget` (plan.ts), shared with the report mode,
 * so the report shows exactly what this resolver mounts.
 *
 * Fail closed, never a downgrade: an unresolved installation or identity, a
 * missing user, an unauthorized principal or a missing runtime capability
 * throws (`HomeDeniedError`, `RuntimeCapabilityError`); nothing falls back to
 * the shared home or to another kind of home.
 *
 * Lazy creation (D65 §6): a missing home is created on resolve, empty, owned
 * by its identity (the app identity for App Homes, the user's mapped uid:gid
 * from the one Linux identity registry for Private Homes, D70), mode 0700.
 * This is the one place a home is born, on a fresh install too (the boot
 * creates no Private Home: os/boot.sh). Its parents are root-owned 0711, so
 * nobody lists the homes of others. An existing home is never chowned here: an App Home gets
 * its app uid through the ownership rows at a `runAs: app` start (P5-3,
 * `appOwnershipSpecs`), a Private Home only through the owner-approved
 * ownership apply (P5-2, D70: never a blanket chown). A home path that is a
 * symbolic link or not a directory is refused, never followed.
 */
import { closeSync, constants, fchmodSync, fchownSync, fstatSync, mkdirSync, openSync, readdirSync } from 'node:fs';
import type { LinuxIdentity } from '../identity/types.js';
import { RuntimeCapabilityError, missingCapabilities, type RuntimeCapabilities, type RuntimeCapability } from '../runtimes/types.js';
import { requestNeeds } from '../runtimes/requirements.js';
import { APP_HOMES_SUBPATH, planHomeTarget } from './plan.js';
import { HOMES_ROOT_SUBPATH } from '../scopes/index.js';
import { HomeDeniedError, APP_HOME_PATH, canonicalExecutionContext, isMountableHomePath, type ExecutionContext, type HomeRequest, type HomeResolver, type JumpHomeMode, type ResolvedHome } from './types.js';

/** Mode of every home directory (D65: private by default). */
export const HOME_DIR_MODE = 0o700;
/** Mode of the root-owned directories above a home: traversable, not listable. */
export const HOME_PARENT_MODE = 0o711;

export interface KernelHomeResolverDeps {
  dataDir: string;
  /**
   * A human user's Linux identity (D70) and personal home path (D116: `/home/<linux account>`,
   * fixed at creation); null when none is allocated. Never allocates under a guess. A Private or
   * ephemeral home without a valid `homePath` is refused (no `/home/aura` fallback, Q5).
   */
  userIdentity(userId: string): Promise<(LinuxIdentity & { homePath?: string | null }) | null>;
  /**
   * D79: may this principal jump into the installation with `--home app`?
   * The owner always may; a member needs `app.jump:<installationId>`.
   */
  mayJumpApp(principal: { userId: string; role: 'owner' | 'member' }, installationId: string): Promise<boolean>;
  /** Report mode: decide everything, create nothing (`aura admin homes plan`). */
  create?: boolean;
}

/**
 * What a home request needs, as plain data (no functions, JSON-serializable):
 * the runtime capabilities (`missingCapabilities` semantics: `isolation` is a
 * minimum level, booleans must be true) and the non-capability conditions the
 * resolver enforces. Stable export for Phase 5b's one `requirementsOf()`
 * (D85 A5): a runtime check can ask it without resolving a home.
 */
export interface HomeRequirements {
  executionContext: ExecutionContext;
  jumpHomeMode?: JumpHomeMode;
  /** Runtime capabilities the target runtime must declare. */
  capabilities: Partial<RuntimeCapabilities>;
  /** A recorded installation (App Homes). */
  installation: boolean;
  /** A verified human principal acting for itself (sessions). */
  principal: boolean;
  /** The target instance must not run as root (J.5: `private`, `ephemeral`). */
  nonRootTarget: boolean;
  /** An `app.jump` authorization unless the principal is the owner (D79). */
  jumpAuthorization: boolean;
}

export function homeRequirements(req: { executionContext: ExecutionContext; jumpHomeMode?: JumpHomeMode }): HomeRequirements {
  const ctx = canonicalExecutionContext(req.executionContext);
  const mode = ctx === 'jump' ? req.jumpHomeMode ?? 'private' : undefined;
  // The one needs derivation (runtimes/requirements.ts, D85 A5): a user environment is a user's session
  // context, a namespace boundary at least (PRoot never, D65 §11); a jump is a session inside the instance.
  const capabilities: Partial<RuntimeCapabilities> = requestNeeds(ctx, mode ? { jumpHomeMode: mode } : {});
  return {
    executionContext: ctx, ...(mode ? { jumpHomeMode: mode } : {}), capabilities,
    installation: ctx === 'application' || ctx === 'sidecar' || mode === 'app',
    principal: ctx === 'jump' || ctx === 'user-environment',
    nonRootTarget: ctx === 'jump' && mode !== 'app',
    jumpAuthorization: mode === 'app',
  };
}

/** Runtime capabilities a request needs and its runtime lacks (fail closed on a miss). */
function neededCapabilities(req: HomeRequest): RuntimeCapability[] {
  return missingCapabilities(req.runtime, homeRequirements(req).capabilities);
}

export function kernelHomeResolver(deps: KernelHomeResolverDeps): HomeResolver {
  const create = deps.create ?? true;
  return {
    async resolve(req: HomeRequest): Promise<ResolvedHome> {
      const ctx = canonicalExecutionContext(req.executionContext);
      const session = ctx === 'jump' || ctx === 'user-environment';
      // A session's user is its principal (planHomeTarget refuses another user's Private Home).
      const userId = session ? req.userId ?? req.principal?.userId : req.userId;
      const target = planHomeTarget(deps.dataDir, {
        installationId: req.installationId, environmentScope: req.environmentScope, executionContext: ctx,
        ...(userId ? { userId } : {}),
        ...(req.jumpHomeMode ? { jumpHomeMode: req.jumpHomeMode } : {}),
        ...(req.principal ? { principal: req.principal } : {}),
        ...(req.preview ? { preview: true } : {}),
      });
      if (session && (!req.principal || req.principal.userId !== userId)) {
        throw new HomeDeniedError('not-authorized', 'a session acts for its own verified user only');
      }

      const missing = neededCapabilities(req);
      if (missing.length) {
        throw new RuntimeCapabilityError('target', missing, `this runtime can't provide the ${target.kind} home securely: missing ${missing.join(', ')} (no weaker mapping is used)`);
      }

      const app = req.appIdentity;
      if (ctx === 'jump') {
        const mode = req.jumpHomeMode ?? 'private';
        if (mode === 'app') {
          const p = req.principal!;
          if (p.role !== 'owner' && !(await deps.mayJumpApp(p, req.installationId!))) {
            throw new HomeDeniedError('not-authorized', `user ${p.userId} holds no app.jump grant for this installation`);
          }
        } else if (!app || app.uid === 0 || app.gid === 0) {
          // J.5: a root app could reach the session's home through /proc/<pid>/root.
          throw new HomeDeniedError('root-instance', `a ${mode} jump needs a non-root target instance`);
        }
      }

      let owner: LinuxIdentity;
      let logicalPath: string = APP_HOME_PATH;
      if (target.owner?.kind === 'app') {
        if (!app) throw new HomeDeniedError('identity-unresolved', 'the installation\'s process identity is not known');
        owner = app;
      } else {
        const id = await deps.userIdentity(target.owner!.userId);
        if (!id) throw new HomeDeniedError('identity-unresolved', `user ${target.owner!.userId} has no Linux identity`);
        if (!isMountableHomePath(id.homePath)) throw new HomeDeniedError('identity-unresolved', `user ${target.owner!.userId} has no personal home path`);
        owner = { uid: id.uid, gid: id.gid };
        logicalPath = id.homePath;
      }
      if (ctx === 'user-environment') {
        // The session's own user (stream T); root only for the owner before the ownership apply. Never an app or another user.
        if (app && app.uid !== 0 && (app.uid !== owner.uid || app.gid !== owner.gid)) {
          throw new HomeDeniedError('not-authorized', 'a user environment runs as its own user only');
        }
      }

      const resolved: ResolvedHome = {
        kind: target.kind, hostPath: target.hostPath, volumeSubpath: target.volumeSubpath,
        logicalPath, uid: owner.uid, gid: owner.gid, mode: HOME_DIR_MODE,
      };
      if (create && resolved.hostPath) ensureHomeDir(deps.dataDir, resolved.hostPath, owner);
      return resolved;
    },
  };
}

/** The roots under which this resolver creates homes, relative to the data dir. */
const HOME_ROOTS = [APP_HOMES_SUBPATH, HOMES_ROOT_SUBPATH];
/** A directory, never through a link (each component is opened relative to its parent's descriptor). */
const DIR_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

/**
 * Creates a missing home (and its root-owned 0711 parents up to the homes
 * root), new and empty, owned by `owner`, 0700. An existing home is checked,
 * never changed: a root-owned one (an install from before) is left to the
 * owner-approved ownership apply (D5, D70), never chowned here.
 *
 * Descriptor-based (D5 TOCTOU): every component from the homes root down is opened
 * relative to its parent's descriptor with O_NOFOLLOW, so a link anywhere is
 * refused, never followed; the new home is chowned and chmodded through its
 * own descriptor (fchown, fchmod), after checking it is the empty directory
 * this call just made, so no path lookup can redirect the chown.
 */
export function ensureHomeDir(dataDir: string, home: string, owner: LinuxIdentity): void {
  const base = dataDir.replace(/\/+$/, '');
  const root = HOME_ROOTS.map((r) => `${base}/${r}`).find((r) => home.startsWith(`${r}/`));
  const segs = home.slice(base.length + 1).split('/');
  if (!root || segs.some((s) => !s || s === '.' || s === '..')) throw new HomeDeniedError('home-unsafe', 'a home lies outside the homes roots');
  const name = segs.pop()!;
  // `<data>/aura`, the OS's own state dir: trusted like the data dir, as before. Below it nothing is followed.
  const state = `${base}/${segs.shift()!}`;
  mkdirSync(state, { recursive: true });
  let dir = openSync(state, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    // The root-owned parents, top down from the homes root.
    for (const seg of segs) {
      const next = openDirAt(dir, seg, 'a parent of the home is not a directory');
      closeSync(dir);
      dir = next;
    }
    const at = `/proc/self/fd/${dir}/${name}`;
    const existing = openDirOrNull(at, 'the home path is a symbolic link or not a directory');
    if (existing !== null) { closeSync(existing); return; }
    if (!mkdirQuiet(at, HOME_DIR_MODE)) {
      // Created concurrently: check what is there now, never touch it.
      const again = openDirOrNull(at, 'the home path changed while it was created');
      if (again === null) throw new HomeDeniedError('home-unsafe', 'the home path changed while it was created');
      closeSync(again);
      return;
    }
    const fd = openDirOrNull(at, 'the home path changed while it was created');
    if (fd === null) throw new HomeDeniedError('home-unsafe', 'the home path changed while it was created');
    try {
      const st = fstatSync(fd);
      const self = process.geteuid?.();
      if (!st.isDirectory() || (self !== undefined && st.uid !== self) || readdirSync(`/proc/self/fd/${fd}`).length) {
        throw new HomeDeniedError('home-unsafe', 'the home path changed while it was created');
      }
      fchownSync(fd, owner.uid, owner.gid);
      fchmodSync(fd, HOME_DIR_MODE); // the umask may have narrowed it
    } finally { closeSync(fd); }
  } finally { closeSync(dir); }
}

/** Opens the directory `seg` under `dirFd`, creating it root-owned 0711 if missing; refuses a link or a non-directory. */
function openDirAt(dirFd: number, seg: string, unsafe: string): number {
  const at = `/proc/self/fd/${dirFd}/${seg}`;
  const fd = openDirOrNull(at, unsafe);
  if (fd !== null) return fd;
  const made = mkdirQuiet(at, HOME_PARENT_MODE);
  const again = openDirOrNull(at, unsafe);
  if (again === null) throw new HomeDeniedError('home-unsafe', unsafe);
  if (made) {
    try { fchmodSync(again, HOME_PARENT_MODE); } catch (err) { closeSync(again); throw err; } // the umask may have narrowed it
  }
  return again;
}

/** A directory's descriptor, null when it is missing; a link or a non-directory is refused (`HomeDeniedError`). */
function openDirOrNull(at: string, unsafe: string): number | null {
  try { return openSync(at, DIR_FLAGS); } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP' || code === 'ENOTDIR') throw new HomeDeniedError('home-unsafe', unsafe);
    throw err;
  }
}

/** mkdir without `recursive`: false when it already exists. */
function mkdirQuiet(p: string, mode: number): boolean {
  try { mkdirSync(p, { mode }); return true; } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
}
