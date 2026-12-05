/**
 * The session broker (Phase 5 stream J, D74, phase5-plan.md J.2): how the
 * container runtime opens a session INSIDE a running app container.
 *
 * One lazily created helper container, `aura-<scope>-session-broker` (D121 O3; legacy `aura-session-broker`) (BASE_IMAGE,
 * `--privileged --pid=host --cgroupns=host --network none`, the data volume
 * at the shell's data dir, the Docker socket for root tabs only), runs
 * `sleep infinity`. It is a LAUNCHER, not an execution environment: each
 * session is one Engine API exec of `aura-session-enter enter '<spec>'`
 * (os/session-enter/session-enter.c), which enters the app container's
 * namespaces, gives the session its own mount namespace there, drops to the
 * session's identity and runs the command. No session process stays in the
 * broker's namespaces.
 *
 * Only the shell reaches it (the Docker socket; after 5-main nothing else
 * holds one). It is created on the first session request, never at boot
 * (D78), and adopted by its label after a shell restart, never duplicated
 * (D77). Every session is recorded on the data volume (`SessionRecords.ts`,
 * D116 N14/N15): at the first use after a kernel restart the broker reconciles
 * them (`reconcile`): a recorded session whose launcher is gone is reported
 * ended with its reason, never listed as open; a launcher of a session that
 * cannot detach lost its client and is ended (`client-lost`); a launcher
 * without a record is ended (never a duplicate). Every 10 minutes the
 * launchers without a live session record are ended.
 *
 * The helper binary comes from the image (`/os/session-enter/`, built by the
 * Dockerfile), or is compiled from the checkout's source when the image
 * predates it, and is staged on the data volume under a content-addressed
 * name, so a newer shell never runs an older helper.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Duplex } from 'node:stream';
import type { EngineClient, engineSession } from '../app-manager/DockerApi.js';
import { ExecBridgeError, type ExecSession, type SessionSpec } from './ExecBridge.js';
import { DOCKER_SOCKET_PATH } from '../runtimes/index.js';
import { classifyOwnership } from '../runtimes/ownership.js';
import type { RuntimeSessionEnded, RuntimeSessionReconcile, SessionDetach, SessionEndReason, SessionEndRequest } from '../runtimes/ari.js';
import type { FsHelperAnswer } from './fsContracts.js';
import { goneReason, SessionRecordStore, type PersistedSession, type SessionRunFacts } from './SessionRecords.js';

const execFileAsync = promisify(execFile);

export const SESSION_BROKER_LABEL = 'aura.helper';
export const SESSION_BROKER_LABEL_VALUE = 'session-broker';

/**
 * D121 (C9): the container's own labels verify as this installation's session broker (the runtime's classification,
 * kind `session-broker`); an unverifiable identity (not a canonical systemId) is never a match.
 */
function ownedBroker(labels: Record<string, string>, systemId: string): boolean {
  try { return classifyOwnership(labels, systemId, { expectKind: 'session-broker' }).class === 'owned'; } catch { return false; }
}
/** The helper as the image builds it (Dockerfile `toolchain` and `development` stages). */
export const SESSION_ENTER_IMAGE_PATH = '/os/session-enter/aura-session-enter';
/** D115 Stage B: the filesystem executor in the shell image, staged next to the launcher (`aura-session-enter fs`). */
export const FS_EXECUTOR_IMAGE_PATH = '/os/fs-op/aura-fs';
/** D115 Stage B: an fs op in a jump session answers within this (the Terminal's own op timeout is longer). */
export const FS_OP_TIMEOUT_MS = 60_000;
/** aura-fs answers at most 8 MiB (its own cap) in one JSON line; anything longer is not an answer. */
const FS_ANSWER_MAX_BYTES = 9 * 1024 * 1024;
/** Where the helper is staged, relative to the data dir (root 0700; the broker sees the same path). */
export const SESSION_BROKER_SUBPATH = 'aura/runtime/session-broker';
/** The helper's exit status when the session could not be set up (nothing ran). */
export const SESSION_SETUP_FAILED = 125;
const REAP_INTERVAL_MS = 10 * 60_000;
/** How often detachable sessions are checked (exit while detached, idle TTL; D116 WP-S). */
export const DETACH_WATCH_MS = 15_000;
/** After an attached client left: the second look, inside the relay's 2 s settle window (exec-bridge.mjs). */
export const CLIENT_LEFT_RECHECK_MS = 1_000;
/** The notice a reattaching client gets in its stream when the output ring overflowed (S5). */
export const truncationNotice = (dropped: number) => `\r\n[aura] ${dropped} bytes of output were dropped while detached (output buffer full).\r\n`;

/** One open session (J.2 session record): the shell's view; persisted with its run facts (`SessionRecords.ts`). */
export interface SessionRecord {
  sessionId: string;
  instanceId: string;
  userId?: string;
  kind: SessionSpec['kind'];
  home: SessionSpec['home']['mode'];
  uid: number;
  /** The launcher's pid in the host's PID namespace (the broker's exec). */
  launcherPid: number;
  startedAt: string;
  /** D116 WP-S: a detachable session (never root); `detachedAt` while no client is attached. */
  detachable?: boolean;
  detachedAt?: string;
  /** Its idle TTL while detached (ms; null = unlimited), decided by the kernel at open. */
  idleTtlMs?: number | null;
}

/** The live side of a detachable session: its current client, if any. */
interface DetachState {
  execId: string;
  /** The attached client (the opening exec or an `attach` exec) and its token; null while detached. */
  client: { token: number; session: ExecSession; attachPid?: number } | null;
}

/** The target container as the engine reports it. */
export interface SessionTarget {
  /** The full container id: the helper checks the init's cgroup against it. */
  containerId: string;
  /** The container's init in the host's PID namespace. */
  pid: number;
  /** A System Terminal's own user uid (stream T2): its init is its root session launcher; only that user's session may enter it. */
  sessionHostUid?: number;
  /**
   * D116 §2.2: the target is the master (the shell container, resolved by the one master resolver). It runs
   * unconfined, so the session's seccomp filter comes from `seccompFrom` (a running System Terminal's init).
   */
  master?: { seccompFrom: { containerId: string; pid: number } };
}

/**
 * `docker run` of the broker (golden-tested; nothing here comes from a request). D121 O3/C9: its name is this
 * installation's `aura-<scope>-session-broker` and it carries the installation's D-11 ownership labels (`labels`),
 * both handed in by the container runtime (names.ts `sessionBrokerName`, the runner's ownership metadata).
 */
export function brokerRunArgs(o: { appDataVolume: string; dataDir: string; image: string; name: string; labels: readonly string[] }): string[] {
  return [
    'run', '-d', '--name', o.name,
    '--label', `${SESSION_BROKER_LABEL}=${SESSION_BROKER_LABEL_VALUE}`, ...o.labels,
    '--privileged', '--pid=host', '--cgroupns=host', '--network', 'none',
    '--restart', 'unless-stopped',
    // The homes it clones (open_tree) and the staged helper, at the shell's own paths.
    '--mount', `type=volume,source=${o.appDataVolume},target=${o.dataDir}`,
    // Root tabs only (J.6): cloned into that session's mount namespace, never anywhere else.
    '-v', `${DOCKER_SOCKET_PATH}:${DOCKER_SOCKET_PATH}`,
    '--entrypoint', 'sleep',
    o.image, 'infinity',
  ];
}

/**
 * The helper's input (its `enter` argument). Built from the kernel's spec and
 * the engine's facts only: the helper refuses anything else (session-enter.c
 * `read_spec`).
 */
export function enterSpec(spec: SessionSpec, target: SessionTarget, paths: { dockerCli?: string | null } = {}): Record<string, unknown> {
  if (!/^[0-9a-f]{64}$/.test(target.containerId)) throw new ExecBridgeError(502, 'engine', 'the engine gave no full container id');
  if (!Number.isInteger(target.pid) || target.pid < 2) throw new ExecBridgeError(409, 'not-running', 'the app container has no running init');
  if (spec.home.mode === 'private' && !spec.home.hostPath) throw new ExecBridgeError(409, 'home-denied', 'a private session has no Private Home');
  const homeDenied = (m: string) => new ExecBridgeError(409, 'home-denied', m);
  // D116: a root session's HOME is `master` (`aura master`: the master operator home at /root, with the socket),
  // `root` (the target's own /root) or `private` (the user's Private Home, idmapped: its owner is named, never chowned).
  if (spec.kind === 'root' && !['master', 'root', 'private'].includes(spec.home.mode)) throw homeDenied('a root session has the master, root or (idmapped) private HOME');
  if (spec.kind !== 'root' && (spec.home.mode === 'master' || spec.home.mode === 'root')) throw homeDenied('the master and root HOMEs are a root session\'s only');
  if (spec.home.mode === 'master' && (!spec.home.hostPath || spec.home.path !== '/root')) throw homeDenied('the master home is at /root');
  if (spec.home.mode === 'root' && (spec.home.hostPath || spec.home.path !== '/root')) throw homeDenied('the root HOME is the target\'s own /root');
  const idmapped = spec.kind === 'root' && spec.home.mode === 'private';
  if (idmapped !== !!spec.homeOwner || (spec.homeOwner && !(spec.homeOwner.uid > 0 && spec.homeOwner.gid > 0))) {
    throw homeDenied('a root session with a Private Home names the home\'s (non-root) owner for its idmapped mount, and only it');
  }
  if (spec.dockerSocket && spec.home.mode !== 'master') throw homeDenied('the Docker socket is the `aura master` session\'s only');
  // D116 (Q5): a personal session sees its home at the user's own /home/<account>; never assumed.
  if (spec.home.mode !== 'app' && spec.home.mode !== 'master' && spec.home.mode !== 'root' && !(typeof spec.home.path === 'string' && /^\/home\/[a-z_][a-z0-9_-]{0,31}$/.test(spec.home.path))) {
    throw homeDenied('a personal session has no personal home path');
  }
  // D116 §6: the master target always runs isolated (masks, /workspace read-only, own network); only it.
  if (!!target.master !== !!spec.isolation) throw homeDenied('a master session runs isolated, and only a master session');
  if (target.master && (spec.home.mode === 'master' || spec.dockerSocket)) throw homeDenied('a master target session never has the master operator home or the socket (that is `aura master`)');
  const absolute = (p: string) => typeof p === 'string' && p.startsWith('/') && !p.includes('\0') && !/(^|\/)\.\.?(\/|$)/.test(p) && p.length < 4096;
  if (spec.isolation && !['none', 'outbound'].includes(spec.isolation.network)) throw homeDenied('a master session\'s network is none or outbound (host is never handed to a runtime)');
  if (spec.isolation && (![...spec.isolation.masks, ...spec.isolation.readOnly].every(absolute) || spec.isolation.masks.length + spec.isolation.readOnly.length > 32)) {
    throw homeDenied('bad isolation paths');
  }
  if (target.master && (!/^[0-9a-f]{64}$/.test(target.master.seccompFrom.containerId) || !(target.master.seccompFrom.pid > 1))) {
    throw new ExecBridgeError(409, 'capability-missing', 'capability-missing: seccomp (no reference container for the master session)');
  }
  const root = spec.kind === 'root';
  const env = { ...spec.env };
  if (root) env['PATH'] = `/run/aura-session/bin:${env['PATH'] ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'}`;
  return {
    v: 1,
    sid: spec.sessionId,
    container: target.containerId,
    pid: target.pid,
    ...(target.sessionHostUid ? { sessionHostUid: target.sessionHostUid } : {}),
    kind: spec.kind,
    home: spec.home.mode,
    ...(spec.home.mode === 'private' || spec.home.mode === 'master' ? { homePath: spec.home.hostPath } : {}),
    ...(spec.homeOwner ? { homeOwner: [spec.homeOwner.uid, spec.homeOwner.gid] } : {}),
    ...(spec.home.mode !== 'app' ? { homeTarget: spec.home.path } : {}),
    uid: spec.uid, gid: spec.gid, groups: spec.groups,
    env: Object.entries(env).map(([k, v]) => `${k}=${v}`),
    ...(spec.cwd ? { cwd: spec.cwd } : {}),
    argv: spec.argv,
    tty: spec.tty,
    ...(spec.passwd !== undefined ? { passwd: spec.passwd } : {}),
    ...(spec.group !== undefined ? { group: spec.group } : {}),
    ...(root && spec.dockerSocket ? { socket: DOCKER_SOCKET_PATH, ...(paths.dockerCli ? { dockerCli: paths.dockerCli } : {}) } : {}),
    ...(target.master && spec.isolation ? {
      master: true, seccompContainer: target.master.seccompFrom.containerId, seccompPid: target.master.seccompFrom.pid,
      masks: spec.isolation.masks, readOnly: spec.isolation.readOnly, network: spec.isolation.network,
      // `outbound`: the reach of the user's own System Terminal (the same reference container as the filter).
      ...(spec.isolation.network === 'outbound' ? { netContainer: target.master.seccompFrom.containerId, netPid: target.master.seccompFrom.pid } : {}),
    } : {}),
    ...(spec.detach ? { detach: true, ring: spec.detach.ringBytes } : {}),
  };
}

/**
 * D115 Stage B: the helper's `fs` input, from the session's OWN enter spec only (never from the request): its
 * target, identity and home, HOME from its environment, plus its launcher and the staged executor. No terminal, no
 * command, no detach; a root or master session has none.
 */
export function fsSpec(enter: Record<string, unknown>, launcherPid: number, fsExecutor: string): Record<string, unknown> {
  if (enter['kind'] === 'root' || enter['master']) throw new ExecBridgeError(409, 'context-unsupported', 'the filesystem API does not act as root');
  if (enter['kind'] !== 'user') throw new ExecBridgeError(409, 'context-unsupported', 'the filesystem API acts in a user session only (never with an app identity)');
  if (!Number.isInteger(launcherPid) || launcherPid < 2) throw new ExecBridgeError(409, 'context-changed', 'the jump session has no launcher');
  const home = (enter['env'] as string[] | undefined ?? []).find((e) => e.startsWith('HOME='));
  // `master` stays in, so the helper's own refusal of a master session is not dead code (defense in depth).
  const keep = ['v', 'sid', 'container', 'pid', 'sessionHostUid', 'master', 'kind', 'home', 'homePath', 'homeTarget', 'uid', 'gid', 'groups'];
  return {
    ...Object.fromEntries(keep.filter((k) => enter[k] !== undefined).map((k) => [k, enter[k]])),
    env: home ? [home] : [],
    argv: ['aura-fs'],
    tty: false,
    launcherPid,
    fsExecutor,
  };
}

/** D116 WP-S (S3): only a terminal session of a user or the app detaches; a root session never. */
export function assertDetachable(spec: SessionSpec): SessionDetach | null {
  if (!spec.detach) return null;
  if (spec.kind === 'root') throw new ExecBridgeError(409, 'not-detachable', 'a root session is never detachable: it ends with its client');
  if (!spec.tty) throw new ExecBridgeError(400, 'not-detachable', 'only a terminal session (a TTY) can detach');
  const d = spec.detach;
  if (!Number.isInteger(d.ringBytes) || d.ringBytes < 4096 || d.ringBytes > 16 << 20) throw new ExecBridgeError(400, 'bad-request', 'detach: ring out of range');
  if (!Number.isInteger(d.maxPerUser) || d.maxPerUser < 1) throw new ExecBridgeError(400, 'bad-request', 'detach: a session limit is required');
  if (d.idleTtlMs !== null && !(Number.isInteger(d.idleTtlMs) && d.idleTtlMs > 0)) throw new ExecBridgeError(400, 'bad-request', 'detach: bad idle TTL');
  return d;
}

export interface SessionBrokerDeps {
  engine: EngineClient;
  /** The Engine API session over an exec stream (DockerApi `engineSession`), handed in by the container runtime (D6: sessions imports no app-manager code at runtime). */
  engineSession: typeof engineSession;
  /** The broker's image (BaseImage `BASE_IMAGE`), handed in by the container runtime (D6). */
  image: string;
  /** The shell's data dir; the broker mounts the data volume at the same path. */
  dataDir: string;
  appDataVolume: string;
  /** The docker CLI (tests fake it). */
  docker?: (args: string[]) => Promise<string>;
  /** The compiled helper to stage (tests); default: the image's, else built from the checkout. */
  helperBinary?: () => Promise<string>;
  /** D115 Stage B: the compiled aura-fs to stage next to it (tests); default: the image's, else built from the checkout. */
  fsExecutorBinary?: () => Promise<string>;
  /** The docker CLI binary for root tabs (the toolchain mirror's), or null. */
  dockerCli?: () => string | null;
  /** The host's boot id (tests); default /proc/sys/kernel/random/boot_id ('' when unreadable). */
  bootId?: () => string;
  /** The clock (tests). */
  now?: () => number;
  /** D121 O3/C9: the broker's container name in this installation's scope (`aura-<scope>-session-broker`); throws without an identity. */
  name: () => string;
  /** D121 O3/C9: this installation's systemId and the broker's `--label` args (D-11); an existing broker of another (or no) systemId is refused. */
  owner: () => { systemId: string; labels: string[] };
}

/** The host kernel's boot id: a session never outlives a reboot (D116 L1, reason `host-rebooted`). */
function hostBootId(): string {
  try { return readFileSync('/proc/sys/kernel/random/boot_id', 'utf-8').trim(); } catch { return ''; }
}

export class SessionBroker {
  private ready: Promise<string> | null = null;
  /** D121 O3/C9: the broker's container (scoped name, handed in). */
  private name(): string { return this.deps.name(); }
  private readonly open = new Map<string, SessionRecord>();
  private reaper: NodeJS.Timeout | null = null;
  private readonly records: SessionRecordStore;
  /** The broker as this kernel found or made it (its id and start time), for each record's run facts. */
  private broker: { id: string; startedAt: string } = { id: '', startedAt: '' };
  /** The outcome of this kernel's first reconcile (null until the broker was set up). */
  private reconciled: RuntimeSessionReconcile | null = null;
  /** Why an explicitly ended session ends (`end(sid, reason)`), read when it exits. */
  private readonly endReasons = new Map<string, SessionEndRequest>();
  /** Sessions whose client went away (they hang up: `client-lost` when they end). */
  private readonly clientGone = new Set<string>();
  /** D116 WP-S: the detachable sessions' live state, and the opens in flight per user (the atomic limit). */
  private readonly detached = new Map<string, DetachState>();
  private readonly pendingDetach = new Map<string, number>();
  /** D116 §8: the sessions being opened (between the shared-instance check and their record). */
  private readonly opening = new Map<string, { instanceId: string; kind: SessionSpec['kind']; userId?: string }>();
  /**
   * D115 Stage B: what an fs op in a session is built from: the session's own enter spec (the kernel's decision at
   * open) and its launcher. In memory only: a session adopted after a kernel restart has none (its fs ops are
   * refused until it is opened again; never rebuilt from a guess).
   */
  private readonly fsBasis = new Map<string, { input: Record<string, unknown>; launcherPid: number }>();
  private watcher: NodeJS.Timeout | null = null;
  private clientSeq = 0;
  private readonly now: () => number;

  constructor(private readonly deps: SessionBrokerDeps) {
    this.now = deps.now ?? Date.now;
    this.records = new SessionRecordStore(join(deps.dataDir, SESSION_BROKER_SUBPATH), this.now);
  }

  private bootId(): string {
    return (this.deps.bootId ?? hostBootId)();
  }

  /** A record write never fails a session: the reconcile then reports it `unknown` at worst. */
  private persist(write: () => unknown): void {
    try { write(); } catch (err) { console.warn(`[sessions] session record not written: ${(err as Error).message}`); }
  }

  private docker(args: string[]): Promise<string> {
    return this.deps.docker
      ? this.deps.docker(args)
      : execFileAsync('docker', args, { timeout: 60_000, maxBuffer: 1024 * 1024 }).then((r) => r.stdout);
  }

  /** The open sessions (diagnose, `End`). */
  sessions(): SessionRecord[] {
    return [...this.open.values()];
  }

  /**
   * The broker is up and the helper staged; resolves to the helper's path
   * (the same in the shell and in the broker). Retried after a failure.
   */
  ensure(): Promise<string> {
    if (!this.ready) {
      this.ready = this.setUp().catch((err) => {
        this.ready = null;
        throw err;
      });
    }
    return this.ready;
  }

  /** The container under the broker's name: running, id, start, labels; null when there is none (yet). */
  private async inspectBroker(): Promise<{ running: boolean; id: string; startedAt: string; labels: Record<string, string> } | null> {
    let out: string;
    try {
      out = (await this.docker(['inspect', '-f', '{{.State.Running}} {{.Id}} {{.State.StartedAt}} {{json .Config.Labels}}', this.name()])).trim();
    } catch { return null; /* not there yet */ }
    if (!out) return null;
    const [running = '', id = '', startedAt = '', ...rest] = out.split(' ');
    let labels: Record<string, string> = {};
    try { labels = (JSON.parse(rest.join(' ') || 'null') ?? {}) as Record<string, string>; } catch { /* unreadable: unlabelled */ }
    return { running: running === 'true', id, startedAt, labels };
  }

  private async setUp(): Promise<string> {
    const helper = await this.stageHelper();
    const state = await this.inspectBroker();
    const created = !state;
    const owner = this.deps.owner();
    if (created) {
      await this.docker(brokerRunArgs({ appDataVolume: this.deps.appDataVolume, dataDir: this.deps.dataDir, image: this.deps.image, name: this.name(), labels: owner.labels }));
    } else {
      // A container of that name that this installation did not make is never used, never removed (D121: owned
      // only): the runtime's classification of its own labels decides (kind session-broker), never a name.
      if (state.labels[SESSION_BROKER_LABEL] !== SESSION_BROKER_LABEL_VALUE || !ownedBroker(state.labels, owner.systemId)) {
        throw new ExecBridgeError(409, 'broker-unavailable', `a container named ${this.name()} exists that is not this installation's session broker`);
      }
      if (!state.running) await this.docker(['start', this.name()]);
    }
    const { id = '', startedAt = '' } = (created || !state?.running ? await this.inspectBroker() : state) ?? {};
    this.broker = { id, startedAt };
    // The records of a previous kernel against what still runs (D116 N14); then the launchers a previous
    // shell opened, which have no bridge any more (D77), are ended once.
    this.reconciled = await this.reconcileRecords(helper, created).catch((err) => {
      console.warn(`[sessions] reconcile failed: ${(err as Error).message}`);
      return null;
    });
    await this.reap(helper).catch(() => undefined);
    if (!this.reaper) {
      this.reaper = setInterval(() => { void this.reap(helper).catch(() => undefined); }, REAP_INTERVAL_MS);
      this.reaper.unref?.();
    }
    return helper;
  }

  /** Copies the helper onto the data volume under a content-addressed name (root, 0755 in a 0700 dir). */
  private stageHelper(): Promise<string> {
    return stageSessionEnter(this.deps.dataDir, this.deps.helperBinary);
  }

  /** One short command in the broker (end, reap); its stdout. */
  private async brokerCommand(argv: string[]): Promise<string> {
    const { engine } = this.deps;
    const id = await engine.execCreate(this.name(), { Cmd: argv, Tty: true, AttachStdin: false, User: '0' });
    const sock = await engine.execStart(id, true);
    return new Promise((resolve) => {
      const parts: Buffer[] = [];
      sock.on('data', (d: Buffer) => parts.push(d));
      const done = () => resolve(Buffer.concat(parts).toString('utf-8'));
      sock.once('end', done);
      sock.once('close', done);
      sock.once('error', done);
    });
  }

  /** Ends every launcher in the broker that has no open session here. */
  private async reap(helper: string): Promise<void> {
    await this.brokerCommand([helper, 'reap', ...[...this.open.values()].map((r) => String(r.launcherPid))]);
  }

  /**
   * D116 N14/N15: the records a previous kernel left `open`, matched against
   * the broker's live launchers by (pid, session id). Gone: ended with the
   * provable reason. Alive: the session cannot detach (no session can yet), so
   * its client is lost: `client-lost`, and the following `reap` ends it with
   * every process in its mount namespace. Nothing is re-adopted, so nothing is
   * listed open that this kernel cannot reach.
   */
  private async reconcileRecords(helper: string, brokerCreated: boolean): Promise<RuntimeSessionReconcile> {
    const live = new Map<number, string>();
    if (!brokerCreated && this.records.open().some((r) => !this.open.has(r.sessionId))) {
      for (const line of (await this.brokerCommand([helper, 'list'])).split(/\r?\n/)) {
        const m = /^(\d+) (\S+)$/.exec(line.trim());
        if (m) live.set(Number(m[1]), m[2]!);
      }
    }
    return { open: [], ended: await this.endStale(live, brokerCreated) };
  }

  /** Ends every recorded-open session this kernel does not hold, with its reason; `live` = the broker's launchers (pid → sid). */
  private async endStale(live: ReadonlyMap<number, string>, brokerCreated: boolean): Promise<RuntimeSessionEnded[]> {
    const stale = this.records.open().filter((r) => !this.open.has(r.sessionId));
    const ended: RuntimeSessionEnded[] = [];
    const alive = (r: { launcherPid: number; sessionId: string }) => live.get(r.launcherPid) === r.sessionId;
    const appRunning = new Map<string, boolean | null>();
    for (const r of stale) {
      if (alive(r) || appRunning.has(r.containerId)) continue;
      appRunning.set(r.containerId, await this.deps.engine.containerInspect(r.containerId)
        .then((i) => !!i.State?.Running, (err: { status?: number }) => (err?.status === 404 ? false : null)));
    }
    const now = { bootId: this.bootId(), brokerId: this.broker.id, brokerStartedAt: this.broker.startedAt, brokerCreated,
      appRunning: (c: string) => appRunning.get(c) ?? null };
    for (const r of stale) {
      // D116 WP-S: a detachable session that still runs is re-adopted, detached (its client went with the
      // previous kernel); it is reattachable by id and its idle TTL counts from when it was detached.
      if (alive(r) && r.detachable && r.execId) {
        this.adopt(r);
        continue;
      }
      const e = this.records.ended(r.sessionId, alive(r) ? 'client-lost' : goneReason(r, now));
      if (e) ended.push(e);
    }
    this.records.prune();
    return ended;
  }

  /**
   * This kernel's reconcile (`sessions.reconcile`). With records and a broker, the broker is set up as any
   * use does; with records and no broker, none is made (D78): every recorded session ended with it.
   */
  async reconcile(): Promise<RuntimeSessionReconcile> {
    if (!this.ready) {
      if (!this.records.open().length) return { open: [], ended: [] };
      if (!(await this.inspectBroker())) return { open: [], ended: await this.endStale(new Map(), true) };
    }
    await this.ensure();
    return { open: this.sessions().map(({ launcherPid: _pid, idleTtlMs: _ttl, ...rest }) => rest), ended: this.reconciled?.ended ?? [] };
  }

  /** A recorded, still running detachable session taken over by this kernel, with no client. */
  private adopt(r: PersistedSession): void {
    const record: SessionRecord = {
      sessionId: r.sessionId, instanceId: r.instanceId, ...(r.userId ? { userId: r.userId } : {}), kind: r.kind, home: r.home,
      uid: r.uid, launcherPid: r.launcherPid, startedAt: r.startedAt, detachable: true,
      detachedAt: r.detachedAt ?? new Date(this.now()).toISOString(), idleTtlMs: r.idleTtlMs ?? null,
    };
    this.open.set(r.sessionId, record);
    this.detached.set(r.sessionId, { execId: r.execId!, client: null });
    this.persist(() => this.records.opened(record, { brokerId: r.brokerId, brokerStartedAt: r.brokerStartedAt, bootId: r.bootId, containerId: r.containerId, execId: r.execId! }));
    this.watch();
  }

  /** Rewrites an open record after a detach/attach (the facts stay as recorded at open). */
  private rewrite(sessionId: string): void {
    const r = this.open.get(sessionId);
    const prev = this.records.open().find((x) => x.sessionId === sessionId);
    if (r && prev) {
      this.persist(() => this.records.opened(r, {
        brokerId: prev.brokerId, brokerStartedAt: prev.brokerStartedAt, bootId: prev.bootId, containerId: prev.containerId,
        ...(prev.execId ? { execId: prev.execId } : {}),
      }));
    }
  }

  /** The detachable sessions' watch: exit while detached, idle TTL (whole namespace ends: `terminate`). */
  private watch(): void {
    if (this.watcher || !this.detached.size) return;
    this.watcher = setInterval(() => { void this.checkDetached(); }, DETACH_WATCH_MS);
    this.watcher.unref?.();
  }

  /** One watch round (exported for tests through `checkDetached`). */
  async checkDetached(): Promise<void> {
    for (const [sid, st] of [...this.detached]) {
      const r = this.open.get(sid);
      if (!r) { this.detached.delete(sid); continue; }
      const live = await this.deps.engine.execInspect(st.execId).then((x) => !!x.Running, (err: { status?: number }) => (err?.status === 404 ? false : null));
      if (live === false) { this.finish(sid, r.launcherPid, 'exited'); continue; }
      if (!st.client && r.detachedAt && r.idleTtlMs != null && this.now() - Date.parse(r.detachedAt) >= r.idleTtlMs) {
        await this.end(sid, 'ttl').catch(() => false);
      }
    }
    if (!this.detached.size && this.watcher) { clearInterval(this.watcher); this.watcher = null; }
  }

  /** A session's end (exit, explicit end, TTL): the open record goes, the persisted one says why. */
  private finish(sessionId: string, launcherPid: number, fallback: SessionEndReason): void {
    const reason: SessionEndReason = this.endReasons.get(sessionId) ?? (this.clientGone.has(sessionId) ? 'client-lost' : fallback);
    this.endReasons.delete(sessionId);
    this.clientGone.delete(sessionId);
    if (!this.open.has(sessionId)) return;
    this.open.delete(sessionId);
    this.fsBasis.delete(sessionId);
    const st = this.detached.get(sessionId);
    this.detached.delete(sessionId);
    if (st?.client) { const c = st.client; st.client = null; try { c.session.close(); } catch { /* gone */ } }
    if (launcherPid) this.persist(() => this.records.ended(sessionId, reason));
  }

  /**
   * D115 Stage B: one filesystem op (core fsContracts `FsHelperRequest`) in the open session `sessionId`, as its user,
   * in its own mount namespace: `aura-session-enter fs` (setns into the launcher's namespace, the session's drop,
   * then aura-fs). The request goes on stdin; the answer is aura-fs's one JSON line. A session that is gone or
   * changed (another launcher, adopted without a basis) is `context-changed`; never another session's namespace.
   */
  async fsOp(sessionId: string, request: Record<string, unknown>, timeoutMs = FS_OP_TIMEOUT_MS): Promise<FsHelperAnswer> {
    const rec = this.open.get(sessionId);
    const basis = this.fsBasis.get(sessionId);
    if (!rec) return { ok: false, error: 'context-changed', message: 'the jump session has ended' };
    if (rec.kind !== 'user') return { ok: false, error: 'context-unsupported', message: rec.kind === 'root' ? 'the filesystem API does not act as root' : 'the filesystem API does not act with an app identity' };
    if (!basis || basis.launcherPid !== rec.launcherPid) {
      return { ok: false, error: 'context-unsupported', message: 'this jump session was opened before the shell restarted; the filesystem API reaches it once it is opened again' };
    }
    const [helper, executor] = await Promise.all([this.ensure(), this.stageFsExecutor()]);
    const input = fsSpec(basis.input, rec.launcherPid, executor);
    const { engine } = this.deps;
    const id = await engine.execCreate(this.name(), { Cmd: [helper, 'fs', JSON.stringify(input)], Tty: false, AttachStdin: true, User: '0' });
    const sock: Duplex = await engine.execStart(id, false);
    const out: Buffer[] = [];
    let outBytes = 0;
    let errText = '';
    const session = this.deps.engineSession(engine, id, sock, { tty: false, cols: 80, rows: 24 }, (channel, data) => {
      if (channel === 1) { if (outBytes <= FS_ANSWER_MAX_BYTES) { out.push(data); outBytes += data.length; } }
      else if (errText.length < 2000) errText += data.toString('utf-8');
    });
    session.input(Buffer.from(JSON.stringify(request)));
    session.endInput();
    let timer: NodeJS.Timeout | undefined;
    const code = await Promise.race([
      session.exited,
      new Promise<'timeout'>((res) => { timer = setTimeout(() => res('timeout'), timeoutMs); }),
    ]).finally(() => clearTimeout(timer));
    if (code === 'timeout') {
      // The op must end, not only its stream: `end` the helper (its child, aura-fs, dies with it: PDEATHSIG). The
      // helper's own alarm is the backstop if this does not get through.
      const pid = (await engine.execInspect(id).catch(() => null))?.Pid ?? 0;
      if (pid > 1) await this.brokerCommand([helper, 'end', String(pid)]).catch(() => undefined);
      session.close();
      return { ok: false, error: 'timeout', message: `the filesystem op did not answer within ${timeoutMs / 1000} s` }; }
    const line = outBytes > FS_ANSWER_MAX_BYTES ? '' : Buffer.concat(out).toString('utf-8').trim().split('\n').pop() ?? '';
    try {
      const answer = JSON.parse(line) as { ok?: unknown };
      if (answer && typeof answer === 'object' && typeof answer.ok === 'boolean') return answer as FsHelperAnswer;
    } catch { /* not an answer */ }
    // Setup failed (exit 125) or no answer: only the helper's first line is logged, never returned (D105).
    console.warn(`[sessions] fs op in ${sessionId} failed (exit ${code ?? '?'}): ${errText.split('\n')[0]?.slice(0, 200) ?? ''}`);
    return { ok: false, error: 'helper-failed' };
  }

  /** aura-fs staged next to the launcher (D115 Stage B). */
  private stageFsExecutor(): Promise<string> {
    return stageFsExecutor(this.deps.dataDir, this.deps.fsExecutorBinary);
  }

  /** The open detachable sessions of one user (attached or not) plus their opens in flight (S5). */
  private detachableCount(userId: string): number {
    let n = this.pendingDetach.get(userId) ?? 0;
    for (const r of this.open.values()) if (r.detachable && r.userId === userId) n++;
    return n;
  }

  /**
   * D116 WP-S: one client for an open detachable session (`attach <sid>` in the broker). The kernel
   * re-authorized the caller (S1). The previous client is told by the relay and let go here (S2); the
   * header the helper prints first says what was kept while detached, and a truncation is reported (S5).
   */
  async attach(sessionId: string, size: { cols: number; rows: number }, onOutput: (channel: 1 | 2, data: Buffer) => void): Promise<ExecSession> {
    const helper = await this.ensure(); // after a kernel restart: the reconcile re-adopts it first
    const r = this.open.get(sessionId);
    const st = this.detached.get(sessionId);
    if (!r || !st || !r.detachable) throw new ExecBridgeError(404, 'not-found', `no detachable session ${sessionId} is open`);
    const { engine } = this.deps;
    const id = await engine.execCreate(this.name(), { Cmd: [helper, 'attach', sessionId], Tty: true, AttachStdin: true, User: '0' });
    const sock: Duplex = await engine.execStart(id, true, size);
    let header = '';
    let headerDone = false;
    let resolveHeader!: (h: { buffered: number; dropped: number } | null) => void;
    const headerP = new Promise<{ buffered: number; dropped: number } | null>((res) => { resolveHeader = res; });
    const token = ++this.clientSeq;
    let attachPid = 0;
    const session = this.deps.engineSession(engine, id, sock, { tty: true, cols: size.cols, rows: size.rows }, (ch, data) => {
      if (headerDone) { onOutput(ch, data); return; }
      const text = header + data.toString('latin1');
      const nl = text.indexOf('\n');
      if (nl < 0) { header = text.slice(0, 512); return; }
      headerDone = true;
      let h: { buffered: number; dropped: number } | null = null;
      try {
        const j = JSON.parse(text.slice(0, nl)) as { attached?: number; buffered?: number; dropped?: number };
        if (j.attached === 1) h = { buffered: Number(j.buffered) || 0, dropped: Number(j.dropped) || 0 };
      } catch { /* not a header: refused below */ }
      resolveHeader(h);
      if (h?.dropped) onOutput(1, Buffer.from(truncationNotice(h.dropped)));
      const rest = Buffer.from(text.slice(nl + 1), 'latin1');
      if (rest.length) onOutput(ch, rest);
    }, {
      // This client went away: the attacher ends, the session stays (detached again unless another took over).
      onEnd: () => { if (attachPid) void this.brokerCommand([helper, 'end', String(attachPid)]).catch(() => undefined); },
      exitCode: async () => null,
    });
    void session.exited.then(() => this.clientLeft(sessionId, token));
    const timer = setTimeout(() => resolveHeader(null), 10_000);
    const h = await headerP;
    clearTimeout(timer);
    if (!h) {
      session.close();
      throw new ExecBridgeError(409, 'not-attachable', `session ${sessionId} could not be attached (it ended or is not detachable here)`);
    }
    attachPid = (await engine.execInspect(id).catch(() => null))?.Pid ?? 0;
    const prev = st.client;
    st.client = { token, session, ...(attachPid ? { attachPid } : {}) };
    if (prev) { try { prev.session.close(); } catch { /* gone */ } }
    delete r.detachedAt;
    this.rewrite(sessionId);
    return Object.assign(session, { attached: h });
  }

  /** A client of a detachable session ended: if it was the current one, the session is detached from now. */
  private clientLeft(sessionId: string, token: number): void {
    const st = this.detached.get(sessionId);
    const r = this.open.get(sessionId);
    if (!st || !r || st.client?.token !== token) return;
    st.client = null;
    r.detachedAt = new Date(this.now()).toISOString();
    this.rewrite(sessionId);
    this.watch();
    // The client may have left because the session itself ended (its shell exited while attached): look now and
    // once more inside the relay's settle window, not at the next watch round, so the relay answers `exit`, not
    // `detached` for a session that is gone.
    void this.checkDetached();
    setTimeout(() => { void this.checkDetached(); }, CLIENT_LEFT_RECHECK_MS).unref?.();
  }

  /** The sessions that ended recently, with their reasons (D116 N15), newest first. */
  ended(): RuntimeSessionEnded[] {
    return this.records.recent();
  }
  /**
   * Ends one open session on an explicit request (user end, revocation, deactivation, root-tab end): the
   * launcher hangs it up and ends every process in its mount namespace (D116 session contract). A client
   * disconnect is not this: it only hangs up (`end`, below in openSession), except for a root session, which the
   * launcher always ends whole. False when it is not open here.
   */
  async end(sessionId: string, reason: SessionEndRequest = 'terminated'): Promise<boolean> {
    const r = this.open.get(sessionId);
    if (!r || !this.ready) return false;
    const helper = await this.ready;
    if (!this.endReasons.has(sessionId)) this.endReasons.set(sessionId, reason);
    await this.brokerCommand([helper, 'terminate', String(r.launcherPid)]);
    // A detachable session's exec may have no client stream left to report its end: look soon.
    if (this.detached.has(sessionId)) setTimeout(() => { void this.checkDetached(); }, 1500).unref?.();
    return true;
  }

  /**
   * D116 §8 (J5-A): a root session and another user's session never share one instance (or the master):
   * neither starts while the other is open or opening. Checked and reserved in one synchronous step after the
   * records were reconciled (atomic under concurrent opens); a session without a known user counts as
   * another user's (fail closed). Other instances of the same app are not affected.
   */
  private claimShared(spec: SessionSpec): () => void {
    const me = spec.userId ?? null;
    const root = spec.kind === 'root';
    const others = [...this.open.values(), ...this.opening.values()].filter((r) => r.instanceId === spec.instanceId);
    const clash = others.find((r) => (root || r.kind === 'root') && (me === null || (r.userId ?? null) !== me));
    if (clash) {
      throw new ExecBridgeError(409, 'session-conflict', root
        ? `another user's session is open in ${spec.instanceId}: a root session can't start there now (it could disrupt them)`
        : `a root session of another user is open in ${spec.instanceId}: no other user's session starts there until it ends`);
    }
    this.opening.set(spec.sessionId, { instanceId: spec.instanceId, kind: spec.kind, ...(me ? { userId: me } : {}) });
    return () => { this.opening.delete(spec.sessionId); };
  }

  /** Opens one session in the target container. */
  async openSession(spec: SessionSpec, target: SessionTarget, onOutput: (channel: 1 | 2, data: Buffer) => void): Promise<ExecSession> {
    const detach = assertDetachable(spec);
    await this.ensure(); // the records of a previous kernel are reconciled before anyone is let in (§8: no unknown session)
    const release = this.claimShared(spec);
    try {
      return await this.openDetachable(spec, target, onOutput, detach);
    } finally {
      release();
    }
  }

  private async openDetachable(spec: SessionSpec, target: SessionTarget, onOutput: (channel: 1 | 2, data: Buffer) => void, detach: SessionDetach | null): Promise<ExecSession> {
    if (!detach) return this.openCounted(spec, target, onOutput, null);
    // S5: the per-user limit, checked and reserved in one synchronous step (atomic under concurrent opens).
    const user = spec.userId ?? `uid:${spec.uid}`;
    if (this.detachableCount(user) >= detach.maxPerUser) {
      throw new ExecBridgeError(429, 'session-limit', `at most ${detach.maxPerUser} detachable sessions per user are open; end one first (aura session ls, aura session end <id>)`);
    }
    this.pendingDetach.set(user, (this.pendingDetach.get(user) ?? 0) + 1);
    try {
      return await this.openCounted(spec, target, onOutput, detach);
    } finally {
      const n = (this.pendingDetach.get(user) ?? 1) - 1;
      if (n > 0) this.pendingDetach.set(user, n); else this.pendingDetach.delete(user);
    }
  }

  private async openCounted(spec: SessionSpec, target: SessionTarget, onOutput: (channel: 1 | 2, data: Buffer) => void, detach: SessionDetach | null): Promise<ExecSession> {
    const helper = await this.ensure();
    const input = enterSpec(spec, target, { dockerCli: spec.kind === 'root' && spec.dockerSocket ? this.deps.dockerCli?.() ?? null : null });
    const { engine } = this.deps;
    const id = await engine.execCreate(this.name(), {
      Cmd: [helper, 'enter', JSON.stringify(input)], Tty: spec.tty, AttachStdin: true, User: '0',
    });
    const sock: Duplex = await engine.execStart(id, spec.tty, { cols: spec.cols, rows: spec.rows });
    let launcherPid = 0;
    // The session takes the stream at once, before the launcher's pid is read: a command that writes nothing
    // ends its stream right away, and an `end`/`close` nobody listened to is lost (the session never ended).
    const token = ++this.clientSeq;
    const session = this.deps.engineSession(engine, id, sock, spec, onOutput, {
      // The caller went away (disconnect, timeout): the session hangs up; a detached background process
      // keeps running (owner part 4.3), except in a root session: the launcher ends every process of a root
      // session however it ends (its privileges end with it). A detachable session only detaches (the launcher
      // tells its relay; D116 WP-S). An explicit end is `terminate` (end()).
      onEnd: () => {
        if (!detach) this.clientGone.add(spec.sessionId);
        else if (this.detached.get(spec.sessionId)?.client?.token !== token) return; /* taken over: nothing to tell */
        if (launcherPid) void this.brokerCommand([helper, 'end', String(launcherPid)]).catch(() => undefined);
      },
      // A detachable session's exec outlives its client: its stream ending says nothing about the session.
      ...(detach ? { exitCode: async () => { const r = await engine.execInspect(id).catch(() => null); return r && !r.Running ? r.ExitCode ?? null : null; } } : {}),
    });
    for (let i = 0; i < 20 && !launcherPid; i++) {
      const r = await engine.execInspect(id).catch(() => null);
      launcherPid = r?.Pid ?? 0;
      if (!launcherPid && r && !r.Running) break;
      if (!launcherPid) await new Promise((res) => setTimeout(res, 50));
    }
    const record: SessionRecord = {
      sessionId: spec.sessionId, instanceId: spec.instanceId, ...(spec.userId ? { userId: spec.userId } : {}),
      kind: spec.kind, home: spec.home.mode, uid: spec.uid, launcherPid, startedAt: new Date(this.now()).toISOString(),
      ...(detach ? { detachable: true, idleTtlMs: detach.idleTtlMs } : {}),
    };
    if (launcherPid) {
      this.open.set(spec.sessionId, record);
      // A root or master session never gets one: the filesystem API does not act as root (the helper refuses too).
      if (spec.kind !== 'root' && !target.master) this.fsBasis.set(spec.sessionId, { input, launcherPid });
      if (detach) this.detached.set(spec.sessionId, { execId: id, client: { token, session } });
      this.persist(() => this.records.opened(record, {
        brokerId: this.broker.id, brokerStartedAt: this.broker.startedAt, bootId: this.bootId(), containerId: target.containerId,
        ...(detach ? { execId: id } : {}),
      } satisfies SessionRunFacts));
    }
    if (!detach) {
      const done = () => this.finish(spec.sessionId, launcherPid, 'exited');
      void session.exited.then(done, done);
      return session;
    }
    // Detachable: the stream ending is the client leaving, unless the launcher itself has ended.
    void session.exited.then(async (code) => {
      const r = await engine.execInspect(id).catch(() => null);
      if (code !== null || (r && !r.Running)) this.finish(spec.sessionId, launcherPid, 'exited');
      else this.clientLeft(spec.sessionId, token);
    });
    this.watch();
    return session;
  }
}

/**
 * The launcher staged on the data volume under a content-addressed name (root,
 * 0755 in a 0700 dir): the session broker runs it, and MountManager's helper
 * runs its idmap subcommands (D80, 5b G). Returns the shell-side path.
 */
export async function stageSessionEnter(dataDir: string, helperBinary?: () => Promise<string>): Promise<string> {
  return stageBinary(dataDir, await (helperBinary ?? defaultHelperBinary.bind(null, dataDir, SESSION_ENTER_BUILD))(), 'aura-session-enter');
}

/** D115 Stage B: aura-fs staged the same way, next to the launcher (the launcher only execs one there). */
export async function stageFsExecutor(dataDir: string, binary?: () => Promise<string>): Promise<string> {
  // 0711: execute-only for the session user, so the kernel makes the exec non-dumpable (no same-uid /proc/<pid>/fd
  // access to the request or the answer); aura-fs also sets PR_SET_DUMPABLE 0 itself.
  return stageBinary(dataDir, await (binary ?? defaultHelperBinary.bind(null, dataDir, FS_EXECUTOR_BUILD))(), 'aura-fs', 0o711);
}

async function stageBinary(dataDir: string, src: string, name: string, mode = 0o755): Promise<string> {
  const bytes = readFileSync(src);
  const sha = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  const dir = join(dataDir, SESSION_BROKER_SUBPATH);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const dest = join(dir, `${name}-${sha}`);
  const current = existsSync(dest) ? createHash('sha256').update(readFileSync(dest)).digest('hex').slice(0, 16) : null;
  if (current !== sha) {
    const tmp = `${dest}.tmp-${process.pid}`;
    copyFileSync(src, tmp);
    chmodSync(tmp, mode);
    renameSync(tmp, dest);
  } else if ((statSync(dest).mode & 0o7777) !== mode) chmodSync(dest, mode); // staged by an earlier version
  return dest;
}

interface HelperBuild { env: string; image: string; source: string; name: string; missing: string }
const SESSION_ENTER_BUILD: HelperBuild = {
  env: 'AURA_SESSION_ENTER', image: SESSION_ENTER_IMAGE_PATH, source: '../../../../os/session-enter/session-enter.c', name: 'aura-session-enter',
  missing: 'capability-missing: sessionExec (the session launcher aura-session-enter is not installed)',
};
const FS_EXECUTOR_BUILD: HelperBuild = {
  env: 'AURA_FS_EXECUTOR', image: FS_EXECUTOR_IMAGE_PATH, source: '../../../../os/fs-op/aura-fs.c', name: 'aura-fs',
  missing: 'capability-missing: the filesystem executor aura-fs is not installed',
};

/** The image's helper, or one compiled from the checkout when the image predates it (stream J; D115 Stage B). */
async function defaultHelperBinary(dataDir: string, b: HelperBuild): Promise<string> {
  const fromImage = process.env[b.env] ?? b.image;
  if (existsSync(fromImage)) return fromImage;
  const source = fileURLToPath(new URL(b.source, import.meta.url));
  if (!existsSync(source)) throw new ExecBridgeError(409, 'capability-missing', b.missing);
  const sha = createHash('sha256').update(readFileSync(source)).digest('hex').slice(0, 16);
  const dir = join(dataDir, SESSION_BROKER_SUBPATH, 'build');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const out = join(dir, `${b.name}-${sha}`);
  if (!existsSync(out)) {
    await execFileAsync('cc', ['-std=gnu11', '-O2', '-Wall', '-static', '-o', `${out}.tmp`, source], { timeout: 120_000 });
    renameSync(`${out}.tmp`, out);
  }
  return out;
}
