/**
 * Home Resolver contract (D65, D67, D72, D74, D79; Phase 5 stream H).
 *
 * The kernel decides which directory a process sees as its home and at which
 * path (`ResolvedHome.logicalPath`); a runtime only mounts the `ResolvedHome`
 * it is handed and never computes a home path itself (ARI §2.2, §9.4). The kernel resolver is
 * `kernelHomeResolver` (HomeResolver.ts); streams J (jump) and T (Terminal
 * sessions) call the same `resolve` with their execution context.
 */
import type { RuntimeCapabilities } from '../runtimes/types.js';
import type { LinuxIdentity } from '../identity/types.js';

/** Per app (D65, Q21/D72): one App Home for everyone, or one per user. */
export type EnvironmentScope = 'global' | 'user';
/** `aura jump --home` (D67, D74, D79). */
export type JumpHomeMode = 'private' | 'app' | 'ephemeral';
/**
 * The home of an open session: a jump's, `master` (D116 D-2 A): the `aura master` session's, the master operator
 * home at /root with no Private Home visible, or `root` (D116 §2.4 `--root --root-home`): the target's own
 * independent root HOME (/root), no Private Home visible. Never requested as a jump mode; only a root grant
 * gets `master` or `root` (a root grant with `private` gets the Private Home, idmapped: §5.2).
 */
export type SessionHomeMode = JumpHomeMode | 'master' | 'root';
/**
 * `user-environment` (D107 S2): an instance that is its owner's environment
 * (`isUserEnvironment`, system/systemApps.ts): the owner's Private Home, as
 * that user. `terminal-session` is its read alias for one release: accepted
 * on input, never produced (`canonicalExecutionContext`).
 */
export type ExecutionContext = 'application' | 'sidecar' | 'jump' | 'user-environment' | 'terminal-session';
/** D107 S2: an execution context with its read alias resolved (`terminal-session` is `user-environment`). */
export function canonicalExecutionContext(ctx: ExecutionContext): Exclude<ExecutionContext, 'terminal-session'> {
  return ctx === 'terminal-session' ? 'user-environment' : ctx;
}
export type HomeKind = 'app-global' | 'app-user' | 'private' | 'ephemeral';

/**
 * The visible path of an App Home (application, sidecar, `jump --home app`).
 * D116: the one place this literal lives; every consumer reads
 * `ResolvedHome.logicalPath` instead.
 */
export const APP_HOME_PATH = '/home/aura' as const;
/**
 * True for a home path a runtime may mount at: absolute, normalized, directly
 * below `/home/` (one segment), no traversal. Runners refuse anything else.
 */
export function isMountableHomePath(p: unknown): p is string {
  return typeof p === 'string' && /^\/home\/[a-z_][a-z0-9_-]{0,31}$/.test(p);
}

/**
 * D96 (dep-check `product-home-path`): the home entries generic
 * infrastructure may name. Everything else in a home (a tool's dot-dir, a
 * product's settings file, a sub-dir of `.config` or `.local/share`) belongs
 * to the tool that made it; the kernel, the shell and the system apps never
 * read or write it by name. Prefixes, home-relative.
 */
export const GENERIC_HOME_ENTRIES = [
  '.aura', '.local/bin', '.local/share/aura', '.config/aura', '.cache/aura',
  // The settings of the System Terminal (its quick commands).
  '.config/aura-terminal',
  '.bashrc', '.profile', '.bash_profile', '.bash_logout', '.inputrc', '.hushlogin',
] as const;

export interface HomeRequest {
  /**
   * The installation the process belongs to. Null only while the spawn seam
   * does not resolve installations yet (Stage 1): the legacy resolver ignores
   * it, and stream H's resolver fails closed on null.
   */
  installationId: string | null;
  /**
   * `application`, `sidecar`: the instance's owner (a `user`-scope App Home is
   * theirs). `jump`, `user-environment`: the session's user, which must be
   * the principal's own id. Required for `user` scope and every session.
   */
  userId?: string;
  environmentScope: EnvironmentScope;
  executionContext: ExecutionContext;
  /** `jump` only; default `private`. */
  jumpHomeMode?: JumpHomeMode;
  /**
   * The verified caller, required only for `jump` and `user-environment`.
   * Private Homes are human-user only (D84): `application` and `sidecar`
   * never carry a principal and never get `private`.
   */
  principal?: { userId: string; role: 'owner' | 'member' };
  /** The target runtime's capabilities: a miss fails closed, never downgrades. */
  runtime: RuntimeCapabilities;
  /**
   * The identity the installation's processes run as (P5-3): the app uid for
   * `runAs: app`, `0:0` for root. It owns the App Home; for `jump` and
   * `user-environment` it is the running target instance's identity (a
   * `private` or `ephemeral` jump into a root instance is refused, J.5).
   */
  appIdentity: LinuxIdentity | null;
  /** A preview instance (Track P): its own App Home per user, never the installed app's. */
  preview?: boolean;
}

export interface ResolvedHome {
  kind: HomeKind;
  /** Shell view, e.g. `/data/aura/apphomes/<installationId>/global`; null for `ephemeral` (tmpfs). */
  hostPath: string | null;
  /** Docker `volume-subpath` inside the app-data volume; null for `ephemeral` (tmpfs). */
  volumeSubpath: string | null;
  /** Where the process sees this home and what `HOME` is (D116): an App Home's `APP_HOME_PATH`, else the user's home path. */
  logicalPath: string;
  /** The owner and mode the directory is created with (and should have: `diagnose/home-layout`). */
  uid: number;
  gid: number;
  mode: number;
}

export interface HomeResolver {
  /** Throws `HomeDeniedError` or `RuntimeCapabilityError`; never downgrades. */
  resolve(req: HomeRequest): Promise<ResolvedHome>;
}

export type HomeDeniedReason =
  | 'installation-unresolved'
  | 'private-home-not-allowed'
  | 'not-authorized'
  | 'user-required'
  | 'root-instance'
  /** The owner's Linux identity is not allocated: nothing is created under a guessed uid. */
  | 'identity-unresolved'
  /** The home path exists but is a symbolic link or not a directory: never followed, never used. */
  | 'home-unsafe'
  /** Stream T: the owner's Private Home still belongs to root (the ownership apply has not run); no root fallback. */
  | 'ownership-pending';

export class HomeDeniedError extends Error {
  override readonly name = 'HomeDeniedError';
  constructor(readonly reason: HomeDeniedReason, message: string) {
    super(message);
  }
}
