/**
 * The session broker (Phase 5 stream J, D74, phase5-plan.md J.2): how the
 * container runtime opens a session INSIDE a running app container.
 *
 * One lazily created helper container, `aura-session-broker` (BASE_IMAGE,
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
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Duplex } from 'node:stream';
import type { EngineClient, engineSession } from '../app-manager/DockerApi.js';
import { ExecBridgeError, type ExecSession, type SessionSpec } from './ExecBridge.js';
import { DOCKER_SOCKET_PATH } from '../runtimes/spawn/socketArgs.js';
import type { RuntimeSessionEnded, RuntimeSessionReconcile, SessionEndReason, SessionEndRequest } from '../runtimes/ari.js';
import { goneReason, SessionRecordStore, type SessionRunFacts } from './SessionRecords.js';

const execFileAsync = promisify(execFile);

export const SESSION_BROKER_NAME = 'aura-session-broker';
export const SESSION_BROKER_LABEL = 'aura.helper';
export const SESSION_BROKER_LABEL_VALUE = 'session-broker';
/** The helper as the image builds it (Dockerfile `toolchain` and `development` stages). */
export const SESSION_ENTER_IMAGE_PATH = '/os/session-enter/aura-session-enter';
/** Where the helper is staged, relative to the data dir (root 0700; the broker sees the same path). */
export const SESSION_BROKER_SUBPATH = 'aura/runtime/session-broker';
/** The helper's exit status when the session could not be set up (nothing ran). */
export const SESSION_SETUP_FAILED = 125;
const REAP_INTERVAL_MS = 10 * 60_000;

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
}

/** The target container as the engine reports it. */
export interface SessionTarget {
  /** The full container id: the helper checks the init's cgroup against it. */
  containerId: string;
  /** The container's init in the host's PID namespace. */
  pid: number;
  /** A System Terminal's own user uid (stream T2): its init is its root session launcher; only that user's session may enter it. */
  sessionHostUid?: number;
}

/** `docker run` of the broker (golden-tested; nothing here comes from a request). */
export function brokerRunArgs(o: { appDataVolume: string; dataDir: string; image: string }): string[] {
  return [
    'run', '-d', '--name', SESSION_BROKER_NAME,
    '--label', `${SESSION_BROKER_LABEL}=${SESSION_BROKER_LABEL_VALUE}`,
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
  // D116 (Q5): a personal session sees its home at the user's own /home/<account>; never assumed.
  if (spec.home.mode !== 'app' && !(typeof spec.home.path === 'string' && /^\/home\/[a-z_][a-z0-9_-]{0,31}$/.test(spec.home.path))) {
    throw new ExecBridgeError(409, 'home-denied', 'a personal session has no personal home path');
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
    ...(spec.home.mode === 'private' ? { homePath: spec.home.hostPath } : {}),
    ...(spec.home.mode !== 'app' ? { homeTarget: spec.home.path } : {}),
    uid: spec.uid, gid: spec.gid, groups: spec.groups,
    env: Object.entries(env).map(([k, v]) => `${k}=${v}`),
    ...(spec.cwd ? { cwd: spec.cwd } : {}),
    argv: spec.argv,
    tty: spec.tty,
    ...(spec.passwd !== undefined ? { passwd: spec.passwd } : {}),
    ...(spec.group !== undefined ? { group: spec.group } : {}),
    ...(root && spec.dockerSocket ? { socket: DOCKER_SOCKET_PATH, ...(paths.dockerCli ? { dockerCli: paths.dockerCli } : {}) } : {}),
  };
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
  /** The docker CLI binary for root tabs (the toolchain mirror's), or null. */
  dockerCli?: () => string | null;
  /** The host's boot id (tests); default /proc/sys/kernel/random/boot_id ('' when unreadable). */
  bootId?: () => string;
}

/** The host kernel's boot id: a session never outlives a reboot (D116 L1, reason `host-rebooted`). */
function hostBootId(): string {
  try { return readFileSync('/proc/sys/kernel/random/boot_id', 'utf-8').trim(); } catch { return ''; }
}

export class SessionBroker {
  private ready: Promise<string> | null = null;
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

  constructor(private readonly deps: SessionBrokerDeps) {
    this.records = new SessionRecordStore(join(deps.dataDir, SESSION_BROKER_SUBPATH));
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

  private async inspectBroker(): Promise<string> {
    try {
      return (await this.docker(['inspect', '-f',
        `{{.State.Running}} {{index .Config.Labels "${SESSION_BROKER_LABEL}"}} {{.Id}} {{.State.StartedAt}}`, SESSION_BROKER_NAME])).trim();
    } catch { return ''; /* not there yet */ }
  }

  private async setUp(): Promise<string> {
    const helper = await this.stageHelper();
    const state = await this.inspectBroker();
    const created = !state;
    if (created) {
      await this.docker(brokerRunArgs({ appDataVolume: this.deps.appDataVolume, dataDir: this.deps.dataDir, image: this.deps.image }));
    } else {
      const [running, label] = state.split(' ');
      // A container of that name that the shell did not make is never used, never removed.
      if (label !== SESSION_BROKER_LABEL_VALUE) {
        throw new ExecBridgeError(409, 'broker-unavailable', `a container named ${SESSION_BROKER_NAME} exists that is not the session broker`);
      }
      if (running !== 'true') await this.docker(['start', SESSION_BROKER_NAME]);
    }
    const [, , id = '', startedAt = ''] = (created || state.split(' ')[0] !== 'true' ? await this.inspectBroker() : state).split(' ');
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
    const id = await engine.execCreate(SESSION_BROKER_NAME, { Cmd: argv, Tty: true, AttachStdin: false, User: '0' });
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
    return { open: this.sessions().map(({ launcherPid: _pid, ...rest }) => rest), ended: this.reconciled?.ended ?? [] };
  }

  /** The sessions that ended recently, with their reasons (D116 N15), newest first. */
  ended(): RuntimeSessionEnded[] {
    return this.records.recent();
  }
  /**
   * Ends one open session on an explicit request (user end, revocation, deactivation, root-tab end): the
   * launcher hangs it up and ends every process in its mount namespace (D116 session contract). A client
   * disconnect is not this: it only hangs up (`end`, below in openSession). False when it is not open here.
   */
  async end(sessionId: string, reason: SessionEndRequest = 'terminated'): Promise<boolean> {
    const r = this.open.get(sessionId);
    if (!r || !this.ready) return false;
    const helper = await this.ready;
    if (!this.endReasons.has(sessionId)) this.endReasons.set(sessionId, reason);
    await this.brokerCommand([helper, 'terminate', String(r.launcherPid)]);
    return true;
  }

  /** Opens one session in the target container. */
  async openSession(spec: SessionSpec, target: SessionTarget, onOutput: (channel: 1 | 2, data: Buffer) => void): Promise<ExecSession> {
    const helper = await this.ensure();
    const input = enterSpec(spec, target, { dockerCli: spec.kind === 'root' ? this.deps.dockerCli?.() ?? null : null });
    const { engine } = this.deps;
    const id = await engine.execCreate(SESSION_BROKER_NAME, {
      Cmd: [helper, 'enter', JSON.stringify(input)], Tty: spec.tty, AttachStdin: true, User: '0',
    });
    const sock: Duplex = await engine.execStart(id, spec.tty, { cols: spec.cols, rows: spec.rows });
    let launcherPid = 0;
    // The session takes the stream at once, before the launcher's pid is read: a command that writes nothing
    // ends its stream right away, and an `end`/`close` nobody listened to is lost (the session never ended).
    const session = this.deps.engineSession(engine, id, sock, spec, onOutput, {
      // The caller went away (disconnect, timeout): the session hangs up; a detached background process
      // keeps running (owner part 4.3; reattach/persistence is plan Q11). An explicit end is `terminate` (end()).
      onEnd: () => {
        this.clientGone.add(spec.sessionId);
        if (launcherPid) void this.brokerCommand([helper, 'end', String(launcherPid)]).catch(() => undefined);
      },
    });
    for (let i = 0; i < 20 && !launcherPid; i++) {
      const r = await engine.execInspect(id).catch(() => null);
      launcherPid = r?.Pid ?? 0;
      if (!launcherPid && r && !r.Running) break;
      if (!launcherPid) await new Promise((res) => setTimeout(res, 50));
    }
    const record: SessionRecord = {
      sessionId: spec.sessionId, instanceId: spec.instanceId, ...(spec.userId ? { userId: spec.userId } : {}),
      kind: spec.kind, home: spec.home.mode, uid: spec.uid, launcherPid, startedAt: new Date().toISOString(),
    };
    if (launcherPid) {
      this.open.set(spec.sessionId, record);
      this.persist(() => this.records.opened(record, {
        brokerId: this.broker.id, brokerStartedAt: this.broker.startedAt, bootId: this.bootId(), containerId: target.containerId,
      } satisfies SessionRunFacts));
    }
    const done = () => {
      this.open.delete(spec.sessionId);
      const reason: SessionEndReason = this.endReasons.get(spec.sessionId) ?? (this.clientGone.has(spec.sessionId) ? 'client-lost' : 'exited');
      this.endReasons.delete(spec.sessionId);
      this.clientGone.delete(spec.sessionId);
      if (launcherPid) this.persist(() => this.records.ended(spec.sessionId, reason));
    };
    void session.exited.then(done, done);
    return session;
  }
}

/**
 * The launcher staged on the data volume under a content-addressed name (root,
 * 0755 in a 0700 dir): the session broker runs it, and MountManager's helper
 * runs its idmap subcommands (D80, 5b G). Returns the shell-side path.
 */
export async function stageSessionEnter(dataDir: string, helperBinary?: () => Promise<string>): Promise<string> {
  const src = await (helperBinary ?? defaultHelperBinary.bind(null, dataDir))();
  const bytes = readFileSync(src);
  const sha = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  const dir = join(dataDir, SESSION_BROKER_SUBPATH);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const dest = join(dir, `aura-session-enter-${sha}`);
  const current = existsSync(dest) ? createHash('sha256').update(readFileSync(dest)).digest('hex').slice(0, 16) : null;
  if (current !== sha) {
    const tmp = `${dest}.tmp-${process.pid}`;
    copyFileSync(src, tmp);
    chmodSync(tmp, 0o755);
    renameSync(tmp, dest);
  }
  return dest;
}

/** The image's helper, or one compiled from the checkout when the image predates stream J. */
async function defaultHelperBinary(dataDir: string): Promise<string> {
  const fromImage = process.env['AURA_SESSION_ENTER'] ?? SESSION_ENTER_IMAGE_PATH;
  if (existsSync(fromImage)) return fromImage;
  const source = fileURLToPath(new URL('../../../../os/session-enter/session-enter.c', import.meta.url));
  if (!existsSync(source)) {
    throw new ExecBridgeError(409, 'capability-missing', 'capability-missing: sessionExec (the session launcher aura-session-enter is not installed)');
  }
  const sha = createHash('sha256').update(readFileSync(source)).digest('hex').slice(0, 16);
  const dir = join(dataDir, SESSION_BROKER_SUBPATH, 'build');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const out = join(dir, `aura-session-enter-${sha}`);
  if (!existsSync(out)) {
    await execFileAsync('cc', ['-std=gnu11', '-O2', '-Wall', '-static', '-o', `${out}.tmp`, source], { timeout: 120_000 });
    renameSync(`${out}.tmp`, out);
  }
  return out;
}
