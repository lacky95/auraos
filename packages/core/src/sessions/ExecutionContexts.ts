/**
 * The sessions module's implementation (D97 Phase 8, stream D6): the execution
 * context region of AppManager.ts, moved verbatim behind the frozen contract
 * (types.ts). AppManager keeps one delegation line per public member; the
 * state it still owns (instances, `instanceHomes`, pool homes, runners) is
 * read through `SessionPorts`.
 *
 * Security code (D74 in-environment jumps, J.5/J.6 root tabs, D89, the uid
 * drop, D82 session ends): verbatim; only `this.<AppManager member>` became
 * the port that serves it.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ownerUserId, type UserSessionsEnded } from '../auth/index.js';
import { appJumpPermission } from '../auth/index.js';
import { ContextStore } from '../context/index.js';
import { grantedContextEnv } from '../context/index.js';
import { APP_HOME_PATH, HomeDeniedError, isMountableHomePath, type JumpHomeMode, type ResolvedHome } from '../homes/types.js';
import { installationAppHomes } from '../homes/index.js';
import { homeDirFor, masterHomeDir } from '../scopes/index.js';
import { ownershipJournalPath } from '../identity/index.js';
import { renderGroup, renderPasswd, type PasswdEntry } from '../identity/index.js';
import type { RunAsOwnershipInput } from '../identity/runAsOwnership.js';
import type { AppRunAs } from '../identity/types.js';
import type { AppInstallation, AppRunAsMigration } from '../app-hosts/contracts.js';
import type { SandboxExecOpts } from '../app-manager/SandboxRunner.js';
import { moduleFeatures, requireRootSession, requireSessionFeatures, type SessionNetwork, type SessionNetworkMode, type RuntimeSessionEnded, type RuntimeSessionInfo, type SessionDetach, type SessionEndRequest } from '../runtimes/ari.js';
import { SESSION_DETACH_MAX, SESSION_DETACH_RING, SESSION_DETACH_TTL, securityPolicyValue, securityPolicyValueFor, type SecurityPolicy } from '../security/options.js';
import { BASE_GROUP, BASE_PASSWD, identityAccountName } from '../runtimes/index.js';
import { DOCKER_SOCKET_PATH, infraEnvFor } from '../runtimes/index.js';
import { isUserEnvironment } from '../system/systemApps.js';
import { ExecutionSealError, EXECUTION_SEAL_AUDIT_ACTIONS, declaredSystemIdentity, isVerifiedSystemInstallation } from '../security/index.js';
import { ExecBridgeError, MASTER_TARGET, type SessionCaller, type SessionContext } from './ExecBridge.js';
import { AURA_ROOT_OPTION, type RootBinding } from './rootTabs.js';
import { seedHomeAs } from './homeSeed.js';
import type { ExecutionContexts, InstallationRunAs, RunAsOwnership, SessionPorts } from './types.js';

/**
 * Seed a Private Home from os/home-seed (homeSeed.ts): the onboarding
 * AGENTS.md and whatever convention files the seed ships (D96: the core
 * copies files, it never reads or depends on a product's format; the
 * distribution ships no product adapter). Only missing files are copied, as the home's owner
 * (`seedHomeAs`); an existing ~/AGENTS.md gets new marked sections appended
 * once. Only Private Homes are seeded (D65): App Homes start empty (Q15),
 * and the master home is the OS's own.
 */
export function seedPrivateHome(target: string): void {
  const seedDir = [process.env.AURA_HOME_SEED_DIR, '/os/home-seed', '/workspace/os/home-seed']
    .find((dir): dir is string => !!dir && existsSync(dir));
  if (!seedDir) return;
  const r = seedHomeAs(seedDir, target, (msg) => console.warn(`[AppManager] ${msg}`));
  if (r.copied.length) console.log(`[AppManager] seeded Private Home ${target} (${r.copied.join(', ')})`);
  if (r.appended.length) console.log(`[AppManager] ${target}/AGENTS.md: added section(s) ${r.appended.join(', ')}`);
}

class SessionsModule implements ExecutionContexts, RunAsOwnership {
  private readonly lifecycle: SessionPorts['lifecycle'];
  private readonly catalog: SessionPorts['catalog'];
  private readonly homes: SessionPorts['homes'];
  private readonly identities: SessionPorts['identities'];
  private readonly context: SessionPorts['context'];
  private readonly auth: SessionPorts['auth'];
  private readonly dataDir: string;
  private readonly executionSeal: SessionPorts['executionSeal'];
  /** The stored records whose refusal was audited (once per record bytes, like onTampered). */
  private readonly sealRefusalsAudited = new Set<string>();

  constructor(ports: SessionPorts) {
    this.lifecycle = ports.lifecycle;
    this.catalog = ports.catalog;
    this.homes = ports.homes;
    this.identities = ports.identities;
    this.context = ports.context;
    this.auth = ports.auth;
    this.dataDir = ports.dataDir;
    this.executionSeal = ports.executionSeal;
  }

  /**
   * The Context keys a running instance's app holds now (sidecar `envInherit`,
   * stream C): the same rule as its start, never every key. `known`: every
   * Context key name the instance could be asked for (the system Context and
   * its declaration), so an inherited name that is a Context key is never
   * taken from the parent container's own env instead.
   */
  async instanceContext(instanceId: string): Promise<{ env: Record<string, string>; known: Set<string> }> {
    const inst = this.lifecycle.getInstance(instanceId);
    const manifest = inst ? this.catalog.effectiveManifest(inst.appId) : undefined;
    const known = new Set<string>(manifest?.context ?? []);
    try { for (const e of await new ContextStore(this.dataDir).list()) known.add(e.key); } catch { /* names only; best effort */ }
    if (!inst || !manifest) return { env: {}, known };
    const user = inst.owner ?? (inst.inPool ? this.lifecycle.poolHome(instanceId) || undefined : undefined);
    const { env } = await grantedContextEnv({
      appId: inst.appId, declared: manifest.context, ...(user ? { userId: user } : {}), instanceId,
      keyGrants: false,  // D120: Context key grants never reach a sidecar
    }, this.context, 'sidecar-env');
    return { env, known };
  }

  /**
   * The App Home of an installed app (the owner's admin operations: import,
   * reset): `global`, or `userId`'s for a `user`-scope app. Resolved (and
   * created, empty) like a start would; throws when it can't be (fail closed).
   */
  async resolveAppHome(appId: string, opts: { userId?: string } = {}): Promise<{ installationId: string; home: ResolvedHome; running: string[] }> {
    const manifest = this.catalog.getManifest(appId);
    if (!manifest) throw new Error(`unknown app: ${appId}`);
    if (isUserEnvironment({ appId })) throw new HomeDeniedError('private-home-not-allowed', `${appId} has no App Home: its instances are user sessions (D69)`);
    const installation = await this.installationRunAs(appId);
    if (!installation) throw new HomeDeniedError('installation-unresolved', `${appId} has no recorded installation`);
    const identity = await this.identities.identityFor({ appId, installationId: installation.installationId, runAs: installation.runAs ?? 'root' });
    const runtime = await this.lifecycle.resolveRuntime(appId, manifest, { sourceMode: this.catalog.sourceModeOf(appId)?.mode ?? 'closed' });
    const user = manifest.environmentScope === 'user' ? opts.userId ?? ownerUserId() : undefined;
    const home = await this.homes.resolve(this.lifecycle.homeRequest(appId, manifest, installation.installationId, identity, runtime.capabilities, user));
    const running: string[] = [];
    for (const inst of this.lifecycle.getAllInstances()) {
      if (inst.appId !== appId) continue;
      const h = this.lifecycle.instanceHome(inst.instanceId) ?? await this.appHomeOf(inst.instanceId);
      if (!h || h.hostPath === home.hostPath) running.push(inst.instanceId);
    }
    return { installationId: installation.installationId, home, running };
  }

  /**
   * Stream J (D74, D79, J.2–J.5): the kernel's decision for a session in a
   * running instance: its identity, home, base env and account files. The
   * runtime only executes it (SandboxRunner `openSession`).
   *
   *   no user (the instance itself)   `app` only, as the app's identity
   *   private, ephemeral              the user's D70 uid/gid and only their own group
 *                                   (no app group, owner answer 2); the Home Resolver
   *                                   checks the runtime, the user and a
   *                                   non-root target (J.5); a member needs
   *                                   `app.jump:<installationId>`
   *   app                             the app's uid/gid and App Home (D79): the
   *                                   owner, or a member with `app.jump`; a root
   *                                   instance is the owner's only
   *   root tab                        uid 0 with Docker's default set, the user's
   *                                   Private Home and the Docker socket, only in
   *                                   the user's own Terminal instance (J.6; the
   *                                   shell checked the approved grant)
   *
   * The target counts as root unless BOTH the running instance and its
   * installation say `runAs: app` (the runtime flag `identity: enforced` is
   * static, phase5b P-2).
   */
  async sessionContext(instanceId: string, req: SessionContextRequest): Promise<SessionContext> {
    const ctx = await this.baseSessionContext(instanceId, req);
    if (!req.detach && !req.attach) return ctx;
    // D116 WP-S: a detachable session (open or reattach). Refused up front, never downgraded (N13/N14).
    if (ctx.kind === 'root') throw new ExecBridgeError(409, 'not-detachable', 'a root session is never detachable: it ends with its client');
    if (!ctx.userId || !req.caller.user) throw new ExecBridgeError(403, 'not-detachable', 'only a human user\'s session is detachable (it is reattached by that user only)');
    this.requireDetach(instanceId);
    return req.detach ? { ...ctx, detach: await this.detachLimits(ctx.userId) } : ctx;
  }

  /** The runtime of the instance provides terminate + detach + reconcile, or the session is refused (D105 shape). */
  private requireDetach(instanceId: string): void {
    const runner = this.lifecycle.runnerOf(instanceId);
    const modules = this.lifecycle.sessionRuntimes();
    const m = modules.find((x) => x.runner === runner);
    if (!m) throw new ExecBridgeError(409, 'feature-unsupported', 'this runtime has no sessions: a detachable session is refused');
    requireSessionFeatures(m, {}, ['sessions.terminate', 'sessions.detach', 'sessions.reconcile'], modules);
  }

  /** S4/S5: the detachable session limits from the security options (the TTL per user). */
  private async detachLimits(userId: string): Promise<SessionDetach> {
    let policy: SecurityPolicy = {};
    try { policy = (await this.auth().securityPolicy.get()) ?? {}; } catch { /* unreadable: the defaults (fail closed: 24 h, 16, 256k) */ }
    return detachLimitsOf(policy, userId);
  }

  private async baseSessionContext(instanceId: string, req: SessionContextRequest): Promise<SessionContext> {
    if (instanceId === MASTER_TARGET) return this.masterSessionContext(req);
    sessionNetwork(instanceId, req.network); // an instance target takes no network mode (refused, never ignored)
    const inst = this.lifecycle.getInstance(instanceId);
    const manifest = inst ? this.catalog.getManifest(inst.appId) : undefined;
    if (!inst || !manifest) throw new HomeDeniedError('installation-unresolved', `Instance not found: ${instanceId}`);
    const installation = await this.installationRunAs(inst.appId);
    if (!installation) throw new HomeDeniedError('installation-unresolved', `${inst.appId} has no recorded installation`);
    const nonRoot = inst.runAs === 'app' && installation.runAs === 'app' && !!inst.uid && !!inst.gid;
    const app = nonRoot ? { uid: inst.uid!, gid: inst.gid! } : { uid: 0, gid: 0 };
    const appAccount: PasswdEntry[] = nonRoot ? [{ name: identityAccountName({ ...app, range: 'app' }, installation.installationId), uid: app.uid, gid: app.gid, gecos: 'AuraOS app' }] : [];
    const runtime = this.lifecycle.runnerOf(instanceId).capabilities();
    // D94 IC-5 (the H5-3 session hook): a session's env is built here, not inherited from the
    // container, so the infrastructure defaults this instance was started with (and whose render it
    // has mounted) come along; an instance adopted after a shell restart gets them at its next start.
    // Non-secret only; a user's own credentials stay theirs (BT-I).
    const base = { ...infraEnvFor(this.lifecycle.instanceInfra(instanceId)), HOME: APP_HOME_PATH, SHELL: '/bin/bash', TMPDIR: '/run/aura-session', XDG_RUNTIME_DIR: '/run/aura-session', AURA_SESSION_HOME: req.mode };
    const files = (accounts: PasswdEntry[]) => ({
      passwd: renderPasswd(BASE_PASSWD, accounts),
      group: renderGroup(BASE_GROUP, accounts.map((a) => ({ name: a.name, gid: a.gid }))),
    });

    const user = req.caller.user;
    if (!user) {
      if (req.mode !== 'app' || req.caller.root) throw new HomeDeniedError('not-authorized', 'a session without a human user runs as the app only');
      const name = appAccount[0]?.name ?? 'root';
      return {
        kind: 'app', home: { mode: 'app', hostPath: null }, uid: app.uid, gid: app.gid, groups: [],
        env: { ...base, USER: name, LOGNAME: name }, ...(nonRoot ? files(appAccount) : {}),
      };
    }
    const principal = { userId: user.userId, role: user.role };
    const homeReq = {
      installationId: installation.installationId, environmentScope: manifest.environmentScope ?? 'global',
      userId: user.userId, principal, appIdentity: app, runtime,
    } as const;

    // A Terminal instance is its owner's session host (D69, P5-4): nobody else enters it, in any mode,
    // whatever app.jump they hold (another user's sessions and Private Home live there).
    if (isUserEnvironment(inst) && inst.owner !== user.userId) {
      throw new HomeDeniedError('not-authorized', 'a Terminal instance is entered only by its own user');
    }
    if (req.caller.root && req.caller.root.home !== 'master') {
      // D116 §2.3/§2.4: a root jump into this instance (its approval is bound to it; never the Docker socket).
      if (user.role !== 'owner') throw new HomeDeniedError('not-authorized', 'a root session is the owner\'s only (alpha)');
      if (inst.inPool) throw new HomeDeniedError('not-authorized', 'a pool member belongs to no user yet: no root session');
      if (req.network) throw new ExecBridgeError(400, 'bad-request', '--network applies to the master only');
      await this.checkRootBinding(instanceId, req.caller.root);
      return this.rootContext(user.userId, req.caller.root.home as 'private' | 'root', { ...base, AURA_SESSION_HOME: req.caller.root.home });
    }
    if (req.caller.root) {
      // J.6: only into the user's own Terminal instance, its session context (P5-4).
      if (!isUserEnvironment(inst) || inst.owner !== user.userId || inst.inPool) {
        throw new HomeDeniedError('not-authorized', 'a root tab opens only in your own Terminal instance');
      }
      // @security-control inv.private-home-no-root-writes
      // D116 D-2 A: `aura master` (alias `aura root`) is the master operator context: HOME /root on the master
      // operator home (/data/aura/home/master, the master's own /home/master), and no Private Home: the helper
      // covers /home with an empty read-only tmpfs (session-enter HOME_MASTER), not just another HOME value.
      return {
        kind: 'root', home: { mode: 'master', hostPath: masterHomeDir(this.dataDir), path: '/root' }, uid: 0, gid: 0, groups: [],
        env: { ...base, HOME: '/root', USER: 'root', LOGNAME: 'root', AURA_ROOT_SESSION: '1', AURA_SESSION_HOME: 'master' }, dockerSocket: true, userId: user.userId,
      };
    }

    if (user.role !== 'owner' && !(await this.mayJumpApp(user.userId, installation.installationId))) {
      throw new HomeDeniedError('not-authorized', `user ${user.userId} holds no app.jump grant for ${inst.appId}`);
    }
    const home = await this.homes.resolve({ ...homeReq, executionContext: 'jump', jumpHomeMode: req.mode });
    if (req.mode === 'app') {
      if (!nonRoot && user.role !== 'owner') throw new HomeDeniedError('not-authorized', 'an app session into a root instance is the owner\'s only');
      const name = appAccount[0]?.name ?? 'root';
      return {
        kind: 'app', home: { mode: 'app', hostPath: null }, uid: app.uid, gid: app.gid, groups: [],
        env: { ...base, USER: name, LOGNAME: name }, ...(nonRoot ? files(appAccount) : {}), userId: user.userId,
      };
    }
    // An ordinary session: the user's uid and a fresh env (`base`), never the app's credential or uid (owner R-A).
    // @security-control inv.ordinary-session-no-app-credential
    const id = await this.userLinuxIdentity(user.userId);
    if (!id) throw new HomeDeniedError('identity-unresolved', `user ${user.userId} has no active Linux identity`);
    if (id.uid === 0 || id.gid === 0) throw new HomeDeniedError('identity-unresolved', 'a user identity is never root');
    // The same passwd name as the user's own Terminal (stream T: the username, else user-<uid>).
    const name = identityAccountName({ ...id, range: user.role === 'owner' ? 'owner' : 'user', userId: user.userId }, null);
    // D116: the user's own home path (/home/<linux account>) is the pw_dir, HOME and the session's mount target.
    const accounts: PasswdEntry[] = [...appAccount.filter((a) => a.uid !== id.uid), { name, uid: id.uid, gid: id.gid, gecos: 'AuraOS user', home: home.logicalPath }];
    return {
      kind: 'user', home: { mode: req.mode, hostPath: req.mode === 'private' ? home.hostPath : null, path: home.logicalPath },
      // Owner answer 2: only the user's own group. Jump authorization never implies the app's group;
      // --home app is the way to act as the app, and authorized access to app files is a mount (D80, 5b).
      uid: id.uid, gid: id.gid, groups: [id.gid],
      env: { ...base, HOME: home.logicalPath, USER: name, LOGNAME: name }, ...files(accounts), userId: user.userId,
    };
  }

  /**
   * D116 J7 (§3, §4): whether a root session on `target` with `home` can be created, judged before anything is
   * asked or opened, and the digest of what the approval is bound to (the runtime, its root feature, the facts
   * of its prerequisites, target and HOME). Refuses (RuntimeFeatureError, D105) as §4.1 says; never configures.
   */
  async rootSessionPlan(target: string, home: 'private' | 'root', networkMode?: SessionNetworkMode): Promise<RootSessionPlan> {
    const network = sessionNetwork(target, networkMode);
    const modules = this.lifecycle.sessionRuntimes();
    let module;
    if (target === MASTER_TARGET) {
      // The master (the shell container) is the container module's target (its session broker), never PRoot's.
      module = modules.find((m) => m.descriptor.id === 'container');
      if (!module) throw new HomeDeniedError('not-authorized', 'Cannot create root session.\n\nTarget: master\nReason: this installation has no container runtime with sessions.');
    } else {
      const inst = this.lifecycle.getInstance(target);
      if (!inst) throw new HomeDeniedError('installation-unresolved', `Instance not found: ${target}`);
      const runner = this.lifecycle.runnerOf(target);
      module = modules.find((m) => m.runner === runner);
      if (!module) {
        throw new ExecBridgeError(409, 'feature-unsupported', `Cannot create root session.\n\nTarget: ${target}\nRuntime: ${(inst as { sandbox?: string }).sandbox ?? 'unknown'}\nReason: Root sessions are not supported by this runtime.\n\nThe application remains available in normal user mode.`);
      }
    }
    let rootEnabled = false;
    try { rootEnabled = securityPolicyValue((await this.auth().securityPolicy.get()) ?? {}, AURA_ROOT_OPTION) === 'enabled'; } catch { /* unreadable: disabled (fail closed) */ }
    const probe = (module.runner as { canIdmapMounts?: () => { ok: boolean } } | undefined)?.canIdmapMounts?.();
    const idmap = probe?.ok === true;
    requireRootSession(module, {}, { target, home, rootEnabled, idmap });
    const feature = moduleFeatures(module, {}).find((f) => f.id === 'sessions.identity.root');
    const runtime = module.descriptor.id;
    const config = createHash('sha256').update(JSON.stringify({ runtime, feature, rootEnabled, idmap, target, home, network })).digest('hex').slice(0, 32);
    return { target, home, runtime, config, privateHome: home === 'private', master: target === MASTER_TARGET, ...(network ? { network } : {}) };
  }

  /** The grant's binding against what holds now: the same runtime and root configuration (else a new approval). */
  private async checkRootBinding(target: string, b: RootBinding, network?: SessionNetworkMode): Promise<void> {
    if (b.home === 'master' || b.target !== target) throw new HomeDeniedError('not-authorized', 'the root approval names another target or HOME');
    const plan = await this.rootSessionPlan(target, b.home, network);
    if (plan.network !== b.network) throw new HomeDeniedError('not-authorized', 'the root approval names another network mode: ask again');
    if (plan.runtime !== b.runtime || plan.config !== b.config) {
      throw new HomeDeniedError('not-authorized', 'the runtime or its root configuration changed since the approval: ask again');
    }
  }

  /** A root session's identity and HOME (§2.3/§2.4): uid 0, never the Docker socket; `private` = idmapped Private Home. */
  private async rootContext(userId: string, home: 'private' | 'root', base: Record<string, string>): Promise<SessionContext> {
    const env = { ...base, USER: 'root', LOGNAME: 'root', AURA_ROOT_SESSION: '1' };
    if (home === 'root') {
      return { kind: 'root', home: { mode: 'root', hostPath: null, path: '/root' }, uid: 0, gid: 0, groups: [], env: { ...env, HOME: '/root' }, userId };
    }
    const p = await this.personalHome(userId);
    return {
      kind: 'root', home: { mode: 'private', hostPath: p.hostPath, path: p.path }, uid: 0, gid: 0, groups: [],
      env: { ...env, HOME: p.path }, userId, homeOwner: { uid: p.uid, gid: p.gid },
    };
  }

  /** The user's Private Home as it exists (never created here): host path, /home/<account>, its owner. */
  private async personalHome(userId: string): Promise<{ hostPath: string; path: string; uid: number; gid: number; account: string }> {
    const id = await this.userLinuxIdentity(userId);
    if (!id || id.uid === 0 || id.gid === 0) throw new HomeDeniedError('identity-unresolved', `user ${userId} has no active Linux identity`);
    const path = await this.auth().users.homePathOf(userId);
    if (!isMountableHomePath(path)) throw new HomeDeniedError('identity-unresolved', `user ${userId} has no personal home path`);
    const hostPath = homeDirFor(this.dataDir, userId);
    if (!existsSync(hostPath)) throw new HomeDeniedError('home-unsafe', `user ${userId} has no Private Home yet (open your Terminal once)`);
    return { hostPath, path, uid: id.uid, gid: id.gid, account: path.slice('/home/'.length) };
  }

  /**
   * D116 §2.2, §6 (J1-A, J2-A): a session on the master target. Owner only in the alpha. Its own mount
   * namespace (the runtime's), where the data dir (KV, keys, every other home), the Context secrets and the
   * Docker socket are masked and /workspace is read-only; only the user's own Private Home is bound (idmapped
   * for root). Its own network namespace: the master's loopback services (Valkey) are not reachable from it.
   */
  private async masterSessionContext(req: SessionContextRequest): Promise<SessionContext> {
    const user = req.caller.user;
    if (!user) throw new HomeDeniedError('not-authorized', 'a master session is a user\'s (the owner\'s) only');
    if (user.role !== 'owner') throw new HomeDeniedError('not-authorized', 'only the owner may open a master session (alpha, D116 §6.1)');
    if (req.detach || req.attach) throw new ExecBridgeError(409, 'not-detachable', 'a master session is never detachable');
    const network = sessionNetwork(MASTER_TARGET, req.network)!;
    const isolation = { masks: masterMasks(this.dataDir), readOnly: ['/workspace'], network };
    const base = { HOME: '/', SHELL: '/bin/bash', TMPDIR: '/tmp', XDG_RUNTIME_DIR: '/run/aura-session', PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', AURA_SESSION_TARGET: MASTER_TARGET };
    if (req.caller.root) {
      if (req.caller.root.home === 'master') throw new HomeDeniedError('not-authorized', 'the master home is the `aura master` session\'s (in your Terminal)');
      await this.checkRootBinding(MASTER_TARGET, req.caller.root, network);
      return { ...(await this.rootContext(user.userId, req.caller.root.home, { ...base, AURA_SESSION_HOME: req.caller.root.home })), isolation };
    }
    if (req.mode !== 'private') throw new HomeDeniedError('not-authorized', 'a master session has your Private Home (--home private)');
    const p = await this.personalHome(user.userId);
    const name = identityAccountName({ uid: p.uid, gid: p.gid, account: p.account, range: 'owner', userId: user.userId }, null);
    const accounts: PasswdEntry[] = [{ name, uid: p.uid, gid: p.gid, gecos: 'AuraOS user', home: p.path }];
    return {
      kind: 'user', home: { mode: 'private', hostPath: p.hostPath, path: p.path }, uid: p.uid, gid: p.gid, groups: [p.gid],
      env: { ...base, HOME: p.path, USER: name, LOGNAME: name, AURA_SESSION_HOME: 'private' },
      passwd: renderPasswd(BASE_PASSWD, accounts), group: renderGroup(BASE_GROUP, [{ name, gid: p.gid }]),
      userId: user.userId, isolation,
    };
  }

  /** A human user's active D70 identity and its account name (the username, stream T), or null. */
  private async userLinuxIdentity(userId: string): Promise<{ uid: number; gid: number; account?: string } | null> {
    const auth = this.auth();
    const r = await auth.identity.getUser(userId);
    if (!r || r.state !== 'active') return null;
    const account = await auth.users.getUser(userId).catch(() => null);
    return { uid: r.uid, gid: r.gid, ...(account?.username ? { account: account.username } : {}) };
  }

  /** The open in-environment sessions of every runtime with the `sessions` group (stream J; reconciled, D116 N14). */
  openSessions(): RuntimeSessionInfo[] {
    return this.lifecycle.sessionRuntimes().flatMap((m) => m.sessions.list());
  }

  /** Ends one open session through the runtime that holds it (also the D107-a teardown of a revoked Private Home). */
  async endSession(sessionId: string, reason?: SessionEndRequest): Promise<boolean> {
    for (const m of this.lifecycle.sessionRuntimes()) {
      if (!m.sessions.list().some((r) => r.sessionId === sessionId)) continue;
      return m.sessions.end(sessionId, reason).catch(() => false);
    }
    return false;
  }

  /**
   * D116 N14/N15: after a kernel restart, every runtime with `sessions.reconcile` matches its persisted
   * records against what still runs; the sessions that ended meanwhile come back with their reasons (and
   * are logged). A runtime without it has no records to reconcile. Never throws.
   */
  async reconcileSessions(): Promise<RuntimeSessionEnded[]> {
    const ended: RuntimeSessionEnded[] = [];
    for (const m of this.lifecycle.sessionRuntimes()) {
      if (!m.sessions.reconcile) continue;
      try { ended.push(...(await m.sessions.reconcile()).ended); }
      catch (err) { console.warn(`[sessions] reconcile failed: ${(err as Error).message}`); }
    }
    for (const e of ended) console.log(`[sessions] session ${e.sessionId} (${e.kind}, ${e.instanceId}) ended while no kernel ran: ${e.reason}`);
    return ended;
  }

  /** D116 N15: the recently ended sessions of every runtime, with their reasons, newest first. */
  endedSessions(): RuntimeSessionEnded[] {
    return this.lifecycle.sessionRuntimes().flatMap((m) => m.sessions.ended?.() ?? [])
      .sort((a, b) => b.endedAt.localeCompare(a.endedAt));
  }

  /** Ends the open root tabs of an instance (or every one): `aura root end`, Settings End. */
  async endRootSessions(instanceId?: string): Promise<string[]> {
    const ended: string[] = [];
    for (const r of this.openSessions()) {
      if (r.kind !== 'root' || (instanceId && r.instanceId !== instanceId)) continue;
      if (await this.endSession(r.sessionId)) ended.push(r.sessionId);
    }
    return ended;
  }

  /** D79/D82: a member's `app.jump:<installationId>` grant (the owner needs none). */
  private async mayJumpApp(userId: string, installationId: string): Promise<boolean> {
    return !!(await this.auth().grants.get({ kind: 'user', id: userId }, appJumpPermission(installationId)));
  }

  /**
   * The App Home of a running instance: what it was started with, or (adopted
   * after a shell restart) what the resolver decides for it again. Null when
   * it can't be resolved: callers fail closed.
   */
  async appHomeOf(instanceId: string): Promise<ResolvedHome | null> {
    const known = this.lifecycle.instanceHome(instanceId);
    if (known) return known;
    const inst = this.lifecycle.getInstance(instanceId);
    const manifest = inst ? this.catalog.getManifest(inst.appId) : undefined;
    if (!inst || !manifest) return null;
    try {
      const installation = await this.installationRunAs(inst.appId);
      if (!installation) return null;
      const runtime = await this.lifecycle.resolveRuntime(inst.appId, manifest, { sourceMode: this.catalog.sourceModeOf(inst.appId)?.mode ?? 'closed' });
      const identity = { uid: inst.uid ?? 0, gid: inst.gid ?? 0 };
      const user = inst.owner ?? (inst.inPool ? this.lifecycle.poolHome(instanceId) || undefined : undefined);
      // D107-a: an adopted instance that runs as its user (`runAs: user`) is a user environment (its Private Home).
      const home = await this.homes.resolve(this.lifecycle.homeRequest(inst.appId, manifest, installation.installationId, identity, runtime.capabilities, user, !!inst.preview,
        isUserEnvironment({ appId: inst.appId }) || inst.runAs === 'user'));
      this.lifecycle.rememberInstanceHome(instanceId, home);
      return home;
    } catch (err) {
      console.warn(`[AppManager] ${instanceId}: its home can't be resolved: ${(err as Error).message}`);
      return null;
    }
  }

  /**
   * The installation record a start reads its runAs (P5-3) and its App Home
   * (D65) from. Null when the app has none (not migrated yet): the start then
   * fails closed in `spawnContext`. A record that can't be READ fails the
   * start too: an `app` installation must never start as root because Valkey
   * hiccuped.
   */
  async installationRunAs(appId: string): Promise<InstallationRunAs | null> {
    const inst = await this.installationRecord(appId);
    if (inst) this.verifyExecutionSeal(appId, inst);
    return this.runAsView(inst);
  }

  /**
   * D117 R4 (owner: runAs sealing): the one read point checks the record's execution seal; a
   * missing, tampered, replayed or unverifiable one refuses (`app-identity-unsealed`, D105), never
   * a root fallback, audited once per stored record. Built-in system apps too (owner 2026-12-02 §1):
   * the boot migration seals their shipped declaration; an unsealed one whose release declares
   * nothing is refused as `undeclared` (no exemption, no root default).
   */
  // @security-control app-run-as
  // @security-control inv.runas-sealed
  private verifyExecutionSeal(appId: string, inst: AppInstallation): void {
    if (!this.executionSeal) return;
    const checked = this.executionSeal.verify(inst);
    if (checked.ok) return;
    const undeclared = inst.executionSeal === undefined && isVerifiedSystemInstallation(inst)
      && declaredSystemIdentity(this.catalog.getManifest(appId), inst) === null;
    const v = undeclared ? { ok: false as const, problem: 'undeclared' as const } : checked;
    const stored = JSON.stringify(inst);
    if (!this.sealRefusalsAudited.has(stored)) {
      this.sealRefusalsAudited.add(stored);
      console.warn(`[sessions] ${appId}: execution identity ${v.problem}: not started (app-identity-unsealed)`);
      void Promise.resolve().then(() => this.auth().audit.record({
        by: { kind: 'system' }, action: EXECUTION_SEAL_AUDIT_ACTIONS.refused, outcome: 'failed',
        target: `installation:${inst.installationId}`, detail: { appId, installationId: inst.installationId, problem: v.problem },
      })).catch(() => undefined);
    }
    throw new ExecutionSealError(appId, v.problem);
  }

  /** The installation record as stored, unchecked: the run-as recovery reads it (it is how a bad seal is repaired). */
  private async installationRecord(appId: string): Promise<AppInstallation | null> {
    // An app discovered moments ago (scaffold, clone) gets its record from the
    // background sync; `ensureInstallation` records it now rather than fail the first start (D65).
    try { return (await this.catalog.ensureInstallation(appId)).installation ?? null; }
    catch (err) {
      throw new Error(`${appId}: its installation record can't be read (${(err as Error).message}); not started, since how it runs is unknown`);
    }
  }

  private runAsView(inst: AppInstallation | null): InstallationRunAs | null {
    return inst ? {
      installationId: inst.installationId, ...(inst.runAs ? { runAs: inst.runAs } : {}), ...(inst.execution ? { execution: inst.execution } : {}),
      ...(inst.runAsMigration ? { runAsMigration: inst.runAsMigration } : {}), ...(inst.runAsJournal ? { runAsJournal: inst.runAsJournal } : {}),
      // D117.8 (X9): an invalid value means review on; only absent or false is off.
      ...(inst.typeReview !== undefined && inst.typeReview !== false ? { typeReview: true } : {}),
    } : null;
  }

  /**
   * The inputs of the run-as migration of an installed app to `runAs`
   * (identity/runAsOwnership.ts; owner decision 5-main, run-as reversible):
   * its managed storage (instance data dirs, App Homes, dev caches) and both
   * identities. The flip to `app` allocates the app identity, as its first
   * app start would. A System Terminal is refused: its instances run as
   * their user (stream T), never by runAs.
   */
  async runAsOwnershipInput(appId: string, runAs: AppRunAs): Promise<RunAsOwnershipInput & { runAsMigration?: AppRunAsMigration }> {
    const manifest = this.catalog.getManifest(appId);
    if (!manifest) throw new Error(`unknown app: ${appId}`);
    if (isUserEnvironment({ appId })) throw new Error(`${appId}: its instances run as their user (stream T); run-as does not apply`);
    // The recovery's own input: the record as stored (a bad seal is what the owner's run-as repairs).
    const installation = this.runAsView(await this.installationRecord(appId));
    if (!installation) throw new HomeDeniedError('installation-unresolved', `${appId} has no recorded installation`);
    const current = installation.runAs ?? 'root';
    const appIdentity = await this.identities.identityFor({ appId, installationId: installation.installationId, runAs: 'app' });
    const root = { uid: 0, gid: 0 };
    const app = { uid: appIdentity.uid, gid: appIdentity.gid };
    const previous = installation.runAsJournal ? ownershipJournalPath(this.dataDir, installation.runAsJournal) : null;
    return {
      appId, installationId: installation.installationId, runAs,
      appDataRoot: join(this.catalog.getScopeRegistry().getById(manifest.scopeId).dataDir, 'apps', appId), appDir: manifest.appDir,
      devServed: manifest.runtime !== 'raw' && this.lifecycle.serveState(manifest.appDir, manifest).mode !== 'prod',
      appHomes: installationAppHomes(this.dataDir, installation.installationId),
      from: current === 'app' ? app : root, to: runAs === 'app' ? app : root,
      previousJournal: previous,
      ...(installation.runAsMigration ? { runAsMigration: installation.runAsMigration } : {}),
    };
  }

  /**
   * D82 disable (I.2): end what a user still runs as an interactive session,
   * outside the login store: their System Terminal instances (and pool
   * members warmed for them, stream T) and their jump sessions (stream J).
   * Their other app instances keep running and nothing is deleted (D83 §4,
   * D86 M-Q1); with the login revoked nobody reaches them. Contract:
   * `UserSessionEnders` (auth/identityContracts.ts).
   */
  // @security-control inv.terminal-per-identity (a disabled member's sessions end; nothing is deleted)
  async endUserSessions(userId: string): Promise<UserSessionsEnded> {
    const terminals = [...this.lifecycle.getAllInstances()].filter((i) => isUserEnvironment(i)
      && (i.owner === userId || (i.inPool && this.lifecycle.poolHome(i.instanceId) === userId)));
    let stopped = 0;
    for (const inst of terminals) {
      try {
        await this.lifecycle.stop(inst.instanceId);
        stopped++;
      } catch (err) {
        console.warn(`[AppManager] could not stop ${inst.instanceId} of a disabled user: ${(err as Error).message}`);
      }
    }
    return { terminals: stopped, terminalsFailed: terminals.length - stopped, jumpSessions: await this.endJumpSessionsOf(userId) };
  }

  /**
   * The user's open jump sessions (stream J's session broker), ended: every
   * session opened as that user, in any instance and home mode. The count of
   * those the broker ended; one it could not end is logged (its instance's
   * stop or the broker's reaper still ends it).
   */
  private async endJumpSessionsOf(userId: string): Promise<number | null> {
    let ended = 0;
    for (const r of this.openSessions()) {
      if (r.userId !== userId) continue;
      if (await this.endSession(r.sessionId, 'revoked')) ended++;
      else console.warn(`[AppManager] could not end jump session ${r.sessionId} of a disabled user`);
    }
    return ended;
  }

  /**
   * Run `argv` inside the sandbox of one of the app's running instances
   * (SandboxRunner.exec) — the app's own tools, HOME and logins. Pool warmers
   * are skipped: they belong to no user yet. Rejects when no instance is
   * running or its runner cannot exec.
   */
  async execInApp(appId: string, argv: string[], opts?: SandboxExecOpts): Promise<{ instanceId: string; stdout: string; stderr: string }> {
    const inst = this.lifecycle.getInstancesByApp(appId).find((i) => !i.inPool && this.lifecycle.runnerOf(i.instanceId).isRunning(i.instanceId));
    if (!inst) throw new Error(`${appId} has no running instance`);
    const runner = this.lifecycle.runnerOf(inst.instanceId);
    if (!runner.exec) throw new Error(`${inst.instanceId}: its sandbox cannot run commands`);
    return { instanceId: inst.instanceId, ...await runner.exec(inst.instanceId, argv, opts) };
  }
}

/** The sessions module (COMPOSITION.md step 6). */
export function createExecutionContexts(ports: SessionPorts): ExecutionContexts & RunAsOwnership {
  return new SessionsModule(ports);
}

/** D116 J7: a root session the runtime can create, and what its approval is bound to. */
export interface RootSessionPlan {
  target: string;
  home: 'private' | 'root';
  runtime: string;
  /** Digest of the runtime's root feature and its prerequisites' facts (RootBinding.config). */
  config: string;
  privateHome: boolean;
  master: boolean;
  /** The master target's network (owner 2026-12-01 §1). */
  network?: SessionNetwork;
}

/**
 * Owner 2026-12-01 §1: a master session's network, independent of identity and runtime. Default `outbound`;
 * `none` waits for the session-bound kernel IPC path (A11);
 * `host` (the master's own network, with its loopback services) is refused until Valkey and the other protected
 * master services are secured (D105 `network-unavailable`); an instance target takes no network mode.
 */
export function sessionNetwork(target: string, mode: SessionNetworkMode | undefined): SessionNetwork | undefined {
  if (target !== MASTER_TARGET) {
    if (mode) throw new ExecBridgeError(400, 'bad-request', '--network applies to the master only (aura jump master|-m --network none|outbound)');
    return undefined;
  }
  if (mode === 'host') {
    throw new ExecBridgeError(409, 'network-unavailable', 'Cannot create the session with --network host.\n\nTarget: master\nReason: the master\'s own network reaches its protected services (Valkey and others), which are not secured for sessions yet.\n\nUse --network outbound (the default: the reach of your own Terminal) or --network none (isolated).');
  }
  if (mode === 'none') {
    // Owner 2026-12-01 §1/§2: every network mode keeps the controlled kernel IPC and the authorized capability tools.
    // The `aura` CLI reaches the kernel over HTTP only, so an isolated session needs a session-bound kernel IPC path
    // first (capability review A11, with the session principal A6); until then `none` is refused, never half-working.
    throw new ExecBridgeError(409, 'network-unavailable', 'Cannot create the session with --network none yet.\n\nTarget: master\nReason: an isolated session needs the session-bound kernel IPC path (to keep `aura` and your authorized capabilities working without a network), which this release does not have yet.\n\nUse --network outbound (the default: the reach of your own Terminal).');
  }
  return mode ?? 'outbound';
}

/**
 * D116 §5.1/§6 (J2-A): what a master session never sees: the whole data dir (KV, identity and sealing keys,
 * every user's home, the master operator home), the Context secrets the master holds as files, and the Docker
 * socket. Masked in the session's own mount namespace (the master's own view is untouched).
 */
export function masterMasks(dataDir: string): string[] {
  return [dataDir, '/run/context', '/run/secrets', DOCKER_SOCKET_PATH, '/run/docker.sock'];
}

/** What a session context is asked for: a new session (optionally detachable) or the re-authorization of a reattach. */
export interface SessionContextRequest {
  mode: JumpHomeMode;
  caller: SessionCaller;
  /** D116 WP-S: a detachable session. */
  detach?: boolean;
  /** D116 WP-S: re-authorizing a reattach of this session (S1: decided again, as for a new session). */
  attach?: string;
  /** Owner 2026-12-01 §1: the master target's network mode (default outbound). */
  network?: SessionNetworkMode;
}

const TTL_MS: Record<string, number | null> = { '1h': 3_600_000, '8h': 28_800_000, '24h': 86_400_000, '7d': 604_800_000, '30d': 2_592_000_000, unlimited: null };
const RING_BYTES: Record<string, number> = { '64k': 64 << 10, '256k': 256 << 10, '1m': 1 << 20, '4m': 4 << 20 };

/** The detachable session limits of one user under a security policy (S4: TTL per user; S5: count and ring). */
// @security-control session-detach-ttl
// @security-control session-detach-max
// @security-control session-detach-ring
export function detachLimitsOf(policy: SecurityPolicy, userId: string): SessionDetach {
  const ttl = String(securityPolicyValueFor(policy, SESSION_DETACH_TTL, userId));
  const max = Number(securityPolicyValueFor(policy, SESSION_DETACH_MAX, userId));
  const ring = String(securityPolicyValueFor(policy, SESSION_DETACH_RING, userId));
  return {
    idleTtlMs: ttl in TTL_MS ? TTL_MS[ttl]! : TTL_MS['24h']!,
    maxPerUser: Number.isInteger(max) && max > 0 ? max : 16,
    ringBytes: RING_BYTES[ring] ?? RING_BYTES['256k']!,
  };
}
