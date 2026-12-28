/**
 * The exec bridge (Phase 5 stream X): `aura jump`, `aura exec` and
 * `aura logs` through the shell instead of a Docker socket in the caller.
 *
 *   openSession  an interactive or one-shot process in an instance's
 *                environment, its stdio streamed (WS /api/instances/:id/session,
 *                shell server/exec-bridge.mjs, subprotocol `aura.exec.v1`)
 *   run          the same, non-interactive, with capped output
 *                (POST /api/instances/:id/exec)
 *   logs         the instance's own output, optionally followed
 *                (GET /api/instances/:id/logs)
 *
 * Sessions (stream J, D74, phase5-plan.md J.2–J.5): a session enters the
 * instance's RUNNING environment through its runtime (`SandboxRunner
 * openSession`; the container runtime's session broker), never a new
 * container. Only its mount namespace, identity and home differ:
 *   --home private (default)  the user's uid/gid and Private Home
 *   --home ephemeral          the user's uid/gid and a tmpfs home
 *   --home app                the app's uid/gid and its App Home (D79)
 * The kernel decides everything (`sessionContext`: the Home Resolver, the
 * installation's runAs, the user's identity); the runtime only executes the
 * spec. Gated on the instance runtime's `sessionExec`/`privateHomeSession`
 * and, for private and ephemeral, a non-root target (J.5): a miss refuses
 * (`capability-missing`), nothing falls back. A caller without a human user
 * (the instance itself) gets only `app`. Runtimes without sessions (PRoot)
 * refuse every mode; their logs come from the runner's output ring
 * (outputLog.ts).
 *
 * A sidecar target stays an owner-only exec in the actual sidecar with its
 * image user, never with a Private Home (J.4), through its runtime's
 * `workloads.exec`; logs come from the runtime's `logs` (5b-2 D-X). This
 * module holds no engine client: it only validates, gates and streams.
 *
 * Who may call is the route and surface rules' (owner, or the instance
 * itself, or a member with `app.jump`); this module trusts the caller it is
 * handed and never reads a credential.
 */
import type { ErrorCategory } from '../errors/contracts.js';
import { randomUUID } from 'node:crypto';
import type { AccessPrincipal } from '../auth/types.js';
import { homeRequirements } from '../homes/index.js';
import { HomeDeniedError, type JumpHomeMode, type SessionHomeMode } from '../homes/types.js';
import { RuntimeCapabilityError, RuntimeExecError, RuntimeFeatureError, missingCapabilities } from '../runtimes/types.js';
import { isRootGrantToken, type RootBinding } from './rootTabs.js';
import type { AuditInput } from '../auth/index.js';
import { userAttribution } from '../auth/index.js';
import type { SidecarInfo } from '../types/instance.js';
import type { SandboxRunner } from '../app-manager/SandboxRunner.js';
import type { OutputStream } from '../app-manager/outputLog.js';
import type { RuntimeExecSession, RuntimeLogs, RuntimeWorkloads, SessionNetworkMode, SessionSpec } from '../runtimes/ari.js';
import type { FsHelperAnswer, FsJumpSessionView } from './fsContracts.js';

export const EXEC_SUBPROTOCOL = 'aura.exec.v1';

/** Binary frame channel bytes (first byte of every binary WS frame). */
export const EXEC_CHANNEL = { stdin: 0, stdout: 1, stderr: 2 } as const;

/** The D105 category of each exec/session refusal code (errors/contracts.ts `ErrorCategory`). */
const EXEC_CATEGORY: Readonly<Record<string, ErrorCategory>> = Object.freeze({
  'bad-request': 'invalid-request', 'too-large': 'invalid-request', forbidden: 'permission-denied', 'home-denied': 'permission-denied',
  'not-found': 'not-found', 'not-running': 'instance-not-found', 'capability-missing': 'unsupported-feature',
  'runtime-unsupported': 'unsupported-operation', 'broker-unavailable': 'unavailable', engine: 'runtime-unavailable', internal: 'unavailable',
  'feature-unsupported': 'unsupported-feature', 'network-unavailable': 'unsupported-operation', 'not-detachable': 'unsupported-operation', 'session-conflict': 'conflict', 'session-limit': 'resource-exhausted',
});

export class ExecBridgeError extends Error {
  override readonly name = 'ExecBridgeError';
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
  /** What a client may do about it (D105); absent for a code without one. */
  get category(): ErrorCategory | undefined { return EXEC_CATEGORY[this.code]; }
}

/**
 * One in-environment session as the kernel decided it (D74, ARI §9.6): what a
 * runtime's `openSession` executes. The ARI contract shape (runtimes/ari.ts);
 * built only by the kernel from the verified caller and the session record;
 * nothing in it comes from the client except argv, cwd, the terminal size and
 * the TERM/LANG env.
 */
export type { SessionSpec };

/** The kernel's part of a session spec (AppManager `sessionContext`). */
export type SessionContext = Omit<SessionSpec, 'sessionId' | 'instanceId' | 'argv' | 'tty' | 'cols' | 'rows'>;

/** Who a session is for, as the shell verified it. */
export interface SessionCaller {
  /** The human user (D84: Private Homes are human-only). Absent: the instance itself, which gets `app` only. */
  user?: { userId: string; role: 'owner' | 'member' };
  /**
   * A root session: the shell consumed an approved, live root grant for this user, target and HOME (J.6,
   * D116 §3); its binding (runtime configuration digest, the pre-generated session id) is checked again here.
   */
  root?: RootBinding;
  /**
   * D115 §3.11: the System Terminal instance whose identity opened the session (the bridge's verified
   * caller, never a claim), and, when the shell attested it with that instance, the Terminal session that
   * hosts it. Only interactive sessions are recorded (`interactiveSessionsOf`).
   */
  via?: { instanceId: string };
  terminalBinding?: { terminalInstance: string; terminalSession: string; boundAt: number };
}

/**
 * D116 §2.2 (D121 OQ-7): the master as a session target: this installation's shell container, resolved by the
 * one master resolver. Not an instance id (instance ids are `<appId>-…`, with the dotted app id).
 */
export const MASTER_TARGET = 'master';

/** What the master target needs from its runtime (the container module's runner). */
export interface MasterSessionPort {
  capabilities: SandboxRunner['capabilities'];
  openSession(spec: SessionSpec, onOutput: (channel: 1 | 2, data: Buffer) => void): Promise<ExecSession>;
}

/** The validated first frame of a session. */
export interface SessionOpen {
  /** `attach`: reattach the detachable session `session` (D116 WP-S; only its own user, re-authorized). */
  kind: 'jump' | 'exec' | 'attach';
  /**
   * `aura jump --home` (D67); default `private` for a user, `app` for the instance itself. With a root grant:
   * `master` (`aura master`, D116 D-2 A), `private` (`--root`: the Private Home idmapped) or `root` (`--root
   * --root-home`); the grant is bound to it.
   */
  home?: SessionHomeMode;
  argv?: string[];
  tty: boolean;
  cols: number;
  rows: number;
  cwd?: string;
  env: Record<string, string>;
  /** Owner only (the route decides): a sidecar of the instance, as its image user. */
  sidecar?: string;
  /** A root tab (J.6): the single-use grant `POST /api/admin/root` issued; the shell consumes it. */
  root?: string;
  /** D116 WP-S: a jump that outlives its client (`aura jump --detach`); never root, needs a TTY. */
  detach?: true;
  /** Owner 2026-12-01 §1: the master target's network (`aura jump master|-m --network`); default outbound. */
  network?: SessionNetworkMode;
  /** `attach` only: the session id. */
  session?: string;
  /**
   * D115 §3.11: the Terminal session the client runs in, `{id: $AURA_TERM_SESSION, proof:
   * $AURA_TERM_HOOK_TOKEN}`, interactive only. A claim, never proof by itself: the shell attests it with
   * the calling Terminal instance (`/api/sessions/attest`) and drops it otherwise. Never in the session env.
   */
  terminalSession?: { id: string; proof: string };
}

/**
 * A session's process, its stdio streamed (the ARI shape). D116 WP-S: a detachable session (opened with
 * `detach`, or reattached) names its id, which the client needs to reattach and to end it.
 */
export type ExecSession = RuntimeExecSession & { readonly sessionId?: string; readonly detachable?: true };

export interface RunRequest {
  cmd: string[];
  user?: string;
  workdir?: string;
  env?: Record<string, string>;
  stdin?: string;
  timeoutMs?: number;
}

export interface RunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
}

export interface LogsRequest {
  tail?: number;
  since?: number;
  timestamps?: boolean;
  follow?: boolean;
  sidecar?: string;
}

export interface LogsStream {
  /** Resolves when the output ends (never, while following, until `close`). */
  done: Promise<void>;
  close(): void;
}

interface InstanceLike { appId: string; instanceId: string; state?: string }

export interface ExecBridgeDeps {
  instance(instanceId: string): InstanceLike | undefined;
  runner(instanceId: string): Pick<SandboxRunner, 'isRunning' | 'outputLog' | 'openSession' | 'capabilities' | 'openSessions' | 'attachSession' | 'reconcileSessions' | 'fsOp'>;
  /** The instance runtime's `logs` (absent: the runner's output ring, if it keeps one). */
  logs(instanceId: string): RuntimeLogs | undefined;
  /** The instance runtime's associated workloads (absent: the runtime has none). */
  workloads(instanceId: string): Pick<RuntimeWorkloads, 'exec' | 'logs'> | undefined;
  sidecars(instanceId: string): SidecarInfo[];
  /** The kernel's decision for a session (identity, home, env): throws HomeDeniedError / RuntimeCapabilityError. */
  sessionContext(instanceId: string, req: { mode: JumpHomeMode; caller: SessionCaller; detach?: boolean; attach?: string; network?: SessionNetworkMode }): Promise<SessionContext>;
  /** D116 §2.2: the master target's runtime (absent: no master sessions on this installation). */
  master?(): MasterSessionPort | undefined;
  /**
   * The session's OS credentials (`OS_API_BASE`, `AURA_INSTANCE_TOKEN`; sessionCredentials.ts), or null.
   * NOT wired by the composition root: D135 (R-A) and `inv.ordinary-session-no-app-credential` say an ordinary
   * session gets no app credential. Wiring it is the owner's decision. Never asked for a root, master or detachable session.
   */
  sessionCredentials?(input: { instanceId: string; sessionId: string; ctx: SessionContext; caller: SessionCaller }): Record<string, string> | null;
  /** The session ended: its credentials stop verifying. */
  endSessionCredentials?(sessionId: string): void;
  /** The session's Context keys (sessionContextEnv.ts): never one the session's env already has. Not wired either (D135). */
  sessionContextEnv?(input: { instanceId: string; sessionId: string; ctx: SessionContext; caller: SessionCaller }): Promise<Record<string, string>>;
}

const MAX_ARGV = 1024;
const MAX_ARGV_BYTES = 256 * 1024;
const MAX_STDIN = 64 * 1024;
const MAX_OUTPUT = 4 * 1024 * 1024;
const MAX_TAIL = 5000;
const SESSION_ENV = ['TERM', 'COLORTERM', 'LANG', 'LC_ALL'] as const;
const ENV_VALUE = /^[A-Za-z0-9_.:@+-]{0,64}$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/** Keys a caller never sets in a session: the kernel's. */
const RESERVED_ENV = new Set(['HOME', 'USER', 'LOGNAME', 'TMPDIR', 'XDG_RUNTIME_DIR', 'AURA_SESSION', 'PATH', 'SHELL', 'OS_API_BASE', 'AURA_INSTANCE_TOKEN']);
/**
 * D115 (SR-FS-11): a Terminal session's own variables (its id, label and per-session token) never reach a
 * session's environment, whatever a caller sends.
 */
const RESERVED_ENV_PREFIX = 'AURA_TERM_';
const reservedEnv = (k: string): boolean => RESERVED_ENV.has(k) || k.startsWith(RESERVED_ENV_PREFIX);
const HOME_MODES: readonly JumpHomeMode[] = ['private', 'app', 'ephemeral'];
const ROOT_HOMES: readonly RootBinding['home'][] = ['master', 'private', 'root'];
/** An interactive jump without argv: bash if the image has it, else sh. */
export const DEFAULT_JUMP_ARGV = ['sh', '-c', 'command -v bash >/dev/null 2>&1 && exec bash -i || exec sh -i'];

const bad = (message: string) => new ExecBridgeError(400, 'bad-request', message);

function checkArgv(argv: unknown, what: string): string[] {
  if (!Array.isArray(argv) || argv.length === 0 || argv.length > MAX_ARGV
    || !argv.every((a) => typeof a === 'string' && !a.includes('\0'))) {
    throw bad(`${what} must be a non-empty array of strings`);
  }
  if (argv.reduce((n, a: string) => n + Buffer.byteLength(a), 0) > MAX_ARGV_BYTES) throw bad(`${what} is limited to 256 KiB`);
  return argv as string[];
}

const dimension = (v: unknown, fallback: number): number =>
  Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 1000 ? v as number : fallback;

/** D115 §3.11: the Terminal session claim {id, proof} of an interactive jump or a reattach (validated shape only). */
function terminalSessionOf(f: Record<string, unknown>): { id: string; proof: string } | undefined {
  const ts = f['terminalSession'];
  if (ts === undefined) return undefined;
  const t = (ts && typeof ts === 'object' ? ts : {}) as Record<string, unknown>;
  if ((f['kind'] !== 'jump' && f['kind'] !== 'attach') || typeof t['id'] !== 'string' || typeof t['proof'] !== 'string'
    || !/^[A-Za-z0-9_.:@#-]{1,256}$/.test(t['id']) || !/^[A-Za-z0-9_-]{1,200}$/.test(t['proof'])) {
    throw bad('terminalSession: {id, proof} of the Terminal session, for an interactive jump or reattach');
  }
  return { id: t['id'], proof: t['proof'] };
}

/** Validate a session's first frame (`{op:'open', …}`). */
export function parseSessionOpen(frame: unknown): SessionOpen {
  if (!frame || typeof frame !== 'object' || (frame as { op?: unknown }).op !== 'open') throw bad('the first frame must be {op:"open", …}');
  const f = frame as Record<string, unknown>;
  if (f['kind'] === 'attach') {
    // D116 WP-S: a reattach names the session only; identity, home and command are the session's own.
    if (typeof f['session'] !== 'string' || !SESSION_ID.test(f['session'])) throw bad('attach needs a session id');
    for (const k of ['argv', 'home', 'cwd', 'sidecar', 'root', 'detach']) if (f[k] !== undefined) throw bad(`attach takes no ${k}`);
    if (f['tty'] !== true) throw bad('attach is a terminal session (tty)');
    // ED-2: a reattach names the Terminal session that attaches it, like a jump (attested by the shell).
    const terminalSession = terminalSessionOf(f);
    return { kind: 'attach', session: f['session'], tty: true, cols: dimension(f['cols'], 80), rows: dimension(f['rows'], 24), env: {}, ...(terminalSession ? { terminalSession } : {}) };
  }
  if (f['kind'] !== 'jump' && f['kind'] !== 'exec') throw bad('kind must be jump, exec or attach');
  if (f['session'] !== undefined) throw bad('session: attach only');
  if (f['network'] !== undefined && !(['none', 'outbound', 'host'].includes(f['network'] as string) && f['sidecar'] === undefined)) throw bad('network must be none, outbound or host');
  if (f['detach'] !== undefined && (f['detach'] !== true || f['kind'] !== 'jump' || f['tty'] !== true || f['sidecar'] !== undefined || f['root'] !== undefined)) {
    throw bad('detach: a terminal jump into the instance itself, never a root tab');
  }
  if (f['home'] !== undefined && !(f['root'] !== undefined ? ROOT_HOMES.includes(f['home'] as RootBinding['home']) : HOME_MODES.includes(f['home'] as JumpHomeMode))) {
    throw bad('home must be private, app or ephemeral (a root session: master, private or root)');
  }
  const argv = f['argv'] === undefined ? undefined : checkArgv(f['argv'], 'argv');
  if (f['kind'] === 'exec' && !argv) throw bad('exec needs argv');
  if (f['cwd'] !== undefined && (typeof f['cwd'] !== 'string' || !f['cwd'].startsWith('/') || f['cwd'].includes('\0') || f['cwd'].length > 4096)) {
    throw bad('cwd must be an absolute path');
  }
  if (f['sidecar'] !== undefined && (typeof f['sidecar'] !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(f['sidecar']))) throw bad('bad sidecar name');
  if (f['sidecar'] !== undefined && f['home'] !== undefined) throw bad('a sidecar session has the image\'s own user and home');
  // D116: a root session carries its grant, never into a sidecar; its HOME is the one the grant names.
  if (f['root'] !== undefined && (!isRootGrantToken(f['root']) || f['sidecar'] !== undefined)) {
    throw bad('root: a root grant, into the instance itself (or the master), never a sidecar');
  }
  const terminalSession = terminalSessionOf(f);
  const env: Record<string, string> = {};
  const rawEnv = (f['env'] && typeof f['env'] === 'object' ? f['env'] : {}) as Record<string, unknown>;
  for (const key of SESSION_ENV) {
    const v = rawEnv[key];
    if (typeof v === 'string' && ENV_VALUE.test(v)) env[key] = v;
  }
  return {
    kind: f['kind'], tty: f['tty'] === true,
    ...(f['home'] !== undefined ? { home: f['home'] as SessionHomeMode } : {}),
    cols: dimension(f['cols'], 80), rows: dimension(f['rows'], 24),
    env,
    ...(argv ? { argv } : {}),
    ...(typeof f['cwd'] === 'string' ? { cwd: f['cwd'] } : {}),
    ...(typeof f['sidecar'] === 'string' ? { sidecar: f['sidecar'] } : {}),
    ...(typeof f['root'] === 'string' ? { root: f['root'] } : {}),
    ...(f['detach'] === true ? { detach: true as const } : {}),
    ...(typeof f['network'] === 'string' ? { network: f['network'] as SessionNetworkMode } : {}),
    ...(terminalSession ? { terminalSession } : {}),
  };
}

/** A session id as the kernel issues it (`randomUUID`). */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * A logs `since`: UNIX seconds, an RFC 3339 time, or a duration back from
 * now (`90s`, `10m`, `2h`, `1d`). Undefined for an empty value.
 */
export function parseSince(raw: string | null | undefined, now = Date.now()): number | undefined {
  if (raw === null || raw === undefined || raw === '') return undefined;
  if (/^\d+$/.test(raw)) return Number(raw);
  const d = /^(\d+)(s|m|h|d)$/.exec(raw);
  if (d) return Math.floor(now / 1000) - Number(d[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[d[2] as 's' | 'm' | 'h' | 'd'];
  const t = Date.parse(raw);
  if (Number.isFinite(t)) return Math.floor(t / 1000);
  throw bad('since must be UNIX seconds, an RFC 3339 time or a duration like 10m');
}

export function parseTail(raw: string | null | undefined): number | undefined {
  if (raw === null || raw === undefined || raw === '' || raw === 'all') return undefined;
  if (!/^\d+$/.test(raw)) throw bad('tail must be a number of lines');
  return Math.min(Math.max(Number(raw), 0), MAX_TAIL);
}

export function engineError(err: unknown): ExecBridgeError {
  if (err instanceof ExecBridgeError) return err;
  if (err instanceof RuntimeCapabilityError) return new ExecBridgeError(409, 'capability-missing', err.message);
  if (err instanceof RuntimeFeatureError) return new ExecBridgeError(409, 'feature-unsupported', err.hint ? `${err.message}\n(${err.hint})` : err.message);
  if (err instanceof HomeDeniedError) {
    if (err.reason === 'not-authorized') return new ExecBridgeError(403, 'forbidden', err.message);
    if (err.reason === 'root-instance') {
      return new ExecBridgeError(409, 'capability-missing', `capability-missing: identity (instance runs as root, see the P5-3 report: aura admin apps privileges): ${err.message}`);
    }
    return new ExecBridgeError(409, 'home-denied', err.message);
  }
  if (err instanceof RuntimeExecError) {
    if (err.code === 'not-found') return new ExecBridgeError(404, 'not-found', err.message);
    if (err.code === 'not-running') return new ExecBridgeError(409, 'not-running', err.message);
    return new ExecBridgeError(502, 'engine', err.message);
  }
  return new ExecBridgeError(500, 'internal', err instanceof Error ? err.message : String(err));
}

interface SidecarTarget { workload: string; label: string }

/** The view is (still) bound to exactly this Terminal session. */
function sameBinding(view: FsJumpSessionView, b: { terminalInstance: string; terminalSession: string }): boolean {
  return view.binding?.terminalInstance === b.terminalInstance && view.binding.terminalSession === b.terminalSession;
}

export class ExecBridge {
  constructor(private readonly deps: ExecBridgeDeps) {}

  /**
   * D115 §3.11: the open interactive sessions (jumps, root tabs, sidecar jumps) a session host opened,
   * by session id. In memory: a shell restart forgets them, so a session that survives one comes back
   * unrecorded (decision ED-2 (a); D116 WP-S re-attests on reattach).
   */
  private readonly interactive = new Map<string, FsJumpSessionView>();

  /** The open interactive sessions `callerInstance` opened (the fs gate's context rule reads them). */
  interactiveSessionsOf(callerInstance: string): FsJumpSessionView[] {
    return [...this.interactive.values()].filter((v) => v.callerInstance === callerInstance).map((v) => ({ ...v }));
  }

  /** A Terminal session ended: whatever it hosted is no longer linked to it (it stays recorded, unbound). */
  unbindTerminalSession(terminalInstance: string, terminalSession: string): number {
    let n = 0;
    for (const v of this.interactive.values()) {
      if (v.binding?.terminalInstance === terminalInstance && v.binding.terminalSession === terminalSession) { delete v.binding; n++; }
    }
    return n;
  }

  /**
   * D115 Stage B: one filesystem op in the open jump session `sessionId` (the fs gate resolved it as this
   * Terminal session's `jump` context). Only a recorded USER session of a runtime that can do it: an app-identity
   * (`--home app`) session is the owner's own bounded exception (D135/R-A) and never reached through this API (its
   * App Home holds the app's credentials; the caller would read them as the app); root, sidecar and anything else
   * are refused too (`context-unsupported`). A session no longer recorded, or no longer bound to the Terminal
   * session the gate resolved (`expected`), is `context-changed`.
   */
  async fsOp(sessionId: string, request: Record<string, unknown>, expected?: { terminalInstance: string; terminalSession: string }): Promise<FsHelperAnswer> {
    const view = this.interactive.get(sessionId);
    if (!view) return { ok: false, error: 'context-changed', message: 'the jump session has ended' };
    if (view.kind !== 'user') return { ok: false, error: 'context-unsupported', message: `the filesystem API does not support ${view.kind === 'app' ? 'app-identity (--home app)' : view.kind} sessions` };
    if (expected && !sameBinding(view, expected)) return { ok: false, error: 'context-changed', message: 'the jump session is no longer bound to this Terminal session' };
    const runner = this.deps.runner(view.instanceId);
    if (!runner.fsOp) return { ok: false, error: 'context-unsupported', message: `the runtime of ${view.instanceId} does not support filesystem ops in a jump session` };
    return runner.fsOp(sessionId, request);
  }

  private track(session: ExecSession, open: SessionOpen, caller: SessionCaller, facts: Omit<FsJumpSessionView, 'callerInstance' | 'binding'>): ExecSession {
    // ED-2: a reattach is recorded again, bound to the Terminal session that attached it now (attested like a jump).
    if ((open.kind !== 'jump' && open.kind !== 'attach') || !caller.via) return session;
    const view: FsJumpSessionView = {
      ...facts, callerInstance: caller.via.instanceId,
      // A binding names the instance that opened it, or it binds nothing.
      ...(caller.terminalBinding && caller.terminalBinding.terminalInstance === caller.via.instanceId ? { binding: { ...caller.terminalBinding } } : {}),
    };
    this.interactive.set(view.sessionId, view);
    // Only this view: a takeover reattach recorded a fresh one under the same id, which the old exit must not remove.
    const forget = () => { if (this.interactive.get(view.sessionId) === view) this.interactive.delete(view.sessionId); };
    session.exited.then(forget, forget);
    return session;
  }

  /** A sidecar of the instance: its workload, entered with the image's own user. */
  private sidecarTarget(instanceId: string, sidecar: string): SidecarTarget {
    const sc = this.deps.sidecars(instanceId).find((s) => s.service === sidecar || s.id === sidecar);
    if (!sc) throw new ExecBridgeError(404, 'not-found', `no sidecar '${sidecar}' in ${instanceId}`);
    if (sc.backend !== 'container') throw new ExecBridgeError(409, 'runtime-unsupported', `sidecar ${sc.id} has no engine container`);
    if (sc.state !== 'running') throw new ExecBridgeError(409, 'not-running', `sidecar ${sc.id} is ${sc.state}`);
    return { workload: sc.id, label: `${instanceId}/${sc.service}` };
  }

  /** The runtime's workload exec of an instance; a runtime without associated workloads has no sidecar to enter. */
  private workloadExec(instanceId: string): RuntimeWorkloads['exec'] {
    const w = this.deps.workloads(instanceId);
    if (!w) throw new ExecBridgeError(409, 'runtime-unsupported', `${instanceId}'s runtime has no associated workloads`);
    return w.exec;
  }

  private instanceOf(instanceId: string): InstanceLike {
    const inst = this.deps.instance(instanceId);
    if (!inst) throw new ExecBridgeError(404, 'not-found', `Instance not found: ${instanceId}`);
    return inst;
  }

  /**
   * The session spec of a jump or exec into the instance's own environment:
   * the runtime's capabilities first (J.5), then the kernel's decision.
   */
  async sessionSpec(instanceId: string, open: SessionOpen, caller: SessionCaller): Promise<SessionSpec> {
    const runner = this.targetRunner(instanceId);
    const requested: SessionHomeMode = open.home ?? (caller.root ? caller.root.home : caller.user ? 'private' : 'app');
    if (!caller.user && (requested !== 'app' || caller.root)) {
      throw new ExecBridgeError(403, 'forbidden', 'a session without a human user runs as the app only (--home app)');
    }
    // D116 §3: a root session has exactly the HOME its grant is bound to; `master` and `root` are a root grant's only.
    if (caller.root ? requested !== caller.root.home || caller.root.target !== instanceId : requested === 'master' || requested === 'root') {
      throw new ExecBridgeError(400, 'bad-request', 'a root session has the HOME and target its approval names, and only a root session has the master or root HOME');
    }
    if (open.detach && (caller.root || instanceId === MASTER_TARGET)) {
      throw new ExecBridgeError(409, 'not-detachable', 'a root session and a master session are never detachable: they end with their client');
    }
    // A root or master session needs what a Private Home session needs: a session of its own with a cloned home tree.
    const mode: JumpHomeMode = requested === 'master' || requested === 'root' ? 'private' : requested;
    const missing = missingCapabilities(runner.capabilities(), homeRequirements({ executionContext: 'jump', jumpHomeMode: mode }).capabilities);
    if (missing.length || !runner.openSession) {
      throw new ExecBridgeError(409, 'capability-missing',
        `capability-missing: ${(missing.length ? missing : ['sessionExec']).join(', ')} (this runtime can't open a ${mode} session inside the running app; no weaker mapping is used)`);
    }
    let ctx: SessionContext;
    try {
      ctx = await this.deps.sessionContext(instanceId, { mode, caller, ...(open.detach ? { detach: true } : {}), ...(open.network ? { network: open.network } : {}) });
    } catch (err) {
      throw engineError(err);
    }
    const env = { ...ctx.env };
    for (const [k, v] of Object.entries(open.env)) if (!reservedEnv(k)) env[k] = v;
    const cwd = open.cwd ?? ctx.cwd;
    // D116 §3: a root session is the one its approval created (the id was bound before the approval).
    const sessionId = caller.root?.sessionId ?? randomUUID();
    env['AURA_SESSION'] = sessionId;
    // Never for a root or master session, nor for a detachable one (it outlives the shell that would end its token).
    if (!caller.root && instanceId !== MASTER_TARGET && !open.detach) {
      const keys = await this.deps.sessionContextEnv?.({ instanceId, sessionId, ctx, caller }) ?? {};
      for (const [k, v] of Object.entries(keys)) if (!(k in env) && !reservedEnv(k)) env[k] = v;
      Object.assign(env, this.deps.sessionCredentials?.({ instanceId, sessionId, ctx, caller }) ?? {});
    }
    return {
      ...ctx, env, sessionId, instanceId,
      argv: open.argv ?? DEFAULT_JUMP_ARGV, tty: open.tty, cols: open.cols, rows: open.rows,
      ...(cwd ? { cwd } : {}),
    };
  }

  /** The runtime a session target runs on: an instance's runner (it must be running), or the master's. */
  private targetRunner(instanceId: string): Pick<SandboxRunner, 'capabilities'> & { openSession?: (instanceId: string, spec: SessionSpec, onOutput: (channel: 1 | 2, data: Buffer) => void) => Promise<ExecSession> } {
    if (instanceId === MASTER_TARGET) {
      const m = this.deps.master?.();
      if (!m) throw new ExecBridgeError(409, 'capability-missing', 'capability-missing: sessionExec (this installation has no master session runtime)');
      return { capabilities: m.capabilities, openSession: (_id, spec, onOutput) => m.openSession(spec, onOutput) };
    }
    this.instanceOf(instanceId);
    const runner = this.deps.runner(instanceId);
    if (!runner.isRunning(instanceId)) throw new ExecBridgeError(409, 'not-running', `${instanceId} is not running`);
    return runner as never;
  }

  async openSession(
    instanceId: string, open: SessionOpen, onOutput: (channel: 1 | 2, data: Buffer) => void, caller: SessionCaller = {},
  ): Promise<ExecSession> {
    if (instanceId !== MASTER_TARGET) this.instanceOf(instanceId);
    else if (open.kind === 'attach' || open.sidecar) throw new ExecBridgeError(409, 'not-detachable', 'the master has no detachable sessions and no sidecars');
    if (open.kind === 'attach') return this.attachSession(instanceId, open, onOutput, caller);
    if (open.sidecar) {
      const t = this.sidecarTarget(instanceId, open.sidecar);
      const exec = this.workloadExec(instanceId);
      let session: ExecSession;
      try {
        session = await exec(t.workload, {
          argv: open.argv ?? DEFAULT_JUMP_ARGV, tty: open.tty, env: open.env, cols: open.cols, rows: open.rows,
          ...(open.cwd ? { workdir: open.cwd } : {}),
        }, onOutput);
      } catch (err) {
        throw engineError(err);
      }
      return this.track(session, open, caller, { sessionId: randomUUID(), instanceId, kind: 'sidecar', home: null, uid: null });
    }
    const spec = await this.sessionSpec(instanceId, open, caller);
    const ended = () => this.deps.endSessionCredentials?.(spec.sessionId);
    let session: ExecSession;
    try {
      session = await this.targetRunner(instanceId).openSession!(instanceId, spec, onOutput);
    } catch (err) {
      ended();
      throw engineError(err);
    }
    void session.exited.then(ended, ended);
    // D115 §3.11: an interactive jump through a System Terminal is recorded for the FS API's binding; a master
    // session never is (the FS API has no master target).
    const tracked = instanceId === MASTER_TARGET ? session
      : this.track(session, open, caller, { sessionId: spec.sessionId, instanceId, kind: spec.kind, home: spec.home.mode, uid: spec.uid });
    return spec.detach ? Object.assign(tracked, { sessionId: spec.sessionId, detachable: true as const }) : tracked;
  }

  /**
   * D116 WP-S: reattach a detachable session. Only the session's own user (S1: the owner lists and ends
   * others' sessions, never attaches); every reattach is decided again as a new session would be (account
   * active, app.jump, the same identity and home: S1 + "re-authorize every reattach"), and the runtime must
   * still provide detach (N13). Another user's session and a missing one look the same (404).
   */
  private async attachSession(
    instanceId: string, open: SessionOpen, onOutput: (channel: 1 | 2, data: Buffer) => void, caller: SessionCaller,
  ): Promise<ExecSession> {
    if (caller.root) throw new ExecBridgeError(409, 'not-detachable', 'a root session is never detachable');
    if (!caller.user) throw new ExecBridgeError(403, 'forbidden', 'a session is reattached by its own user only');
    const runner = this.deps.runner(instanceId);
    const find = () => runner.openSessions?.().find((r) => r.sessionId === open.session);
    let rec = find();
    // After a kernel restart the runtime re-adopts its detachable sessions at its reconcile.
    if (!rec && runner.reconcileSessions) { await runner.reconcileSessions().catch(() => undefined); rec = find(); }
    if (!rec || rec.instanceId !== instanceId || !rec.detachable || rec.userId !== caller.user.userId || !runner.attachSession) {
      throw new ExecBridgeError(404, 'not-found', `no detachable session ${open.session} of yours is open in ${instanceId}`);
    }
    // A root (master) session never detaches (S3), so a record with the master home is never reattached.
    if (rec.home === 'master' || rec.home === 'root' || rec.kind === 'root') throw new ExecBridgeError(409, 'not-detachable', 'a root session is never detachable: it ends with its client');
    let ctx: SessionContext;
    try {
      ctx = await this.deps.sessionContext(instanceId, { mode: rec.home, caller, attach: rec.sessionId });
    } catch (err) {
      throw engineError(err);
    }
    if (ctx.kind !== rec.kind || ctx.uid !== rec.uid || ctx.userId !== rec.userId) {
      throw new ExecBridgeError(403, 'forbidden', 'the session\'s identity is no longer yours to attach (it changed since it opened)');
    }
    try {
      const session = await runner.attachSession(open.session!, { cols: open.cols, rows: open.rows }, onOutput);
      // ED-2: while this client is attached, the attaching Terminal session hosts it (the FS API's jump context).
      const tracked = this.track(session, open, caller, { sessionId: rec.sessionId, instanceId, kind: rec.kind, home: rec.home, uid: rec.uid });
      return Object.assign(tracked, { sessionId: rec.sessionId, detachable: true as const });
    } catch (err) {
      throw engineError(err);
    }
  }

  /**
   * A non-interactive command, as the sidecar exec contract
   * (`sidecars/[name]/exec.ts`): argv only, stdin ≤ 64 KiB, output capped at
   * 4 MiB per stream, default timeout 30 s (max 10 min). Into the instance it
   * is a non-interactive session (`aura exec` = a jump without a TTY, J.4):
   * the same identity and home rules; `user` is a sidecar's only. A timeout
   * ends the session.
   */
  async run(instanceId: string, req: RunRequest, opts: { sidecar?: string; caller?: SessionCaller; home?: JumpHomeMode } = {}): Promise<RunResult> {
    const cmd = checkArgv(req?.cmd, 'cmd');
    if (req.stdin !== undefined && (typeof req.stdin !== 'string' || Buffer.byteLength(req.stdin) > MAX_STDIN)) {
      throw new ExecBridgeError(413, 'too-large', 'stdin is limited to 64 KiB');
    }
    if (req.workdir !== undefined && (typeof req.workdir !== 'string' || !req.workdir.startsWith('/'))) throw bad('workdir must be an absolute path');
    if (req.user !== undefined && (typeof req.user !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(req.user))) throw bad('bad user');
    if (req.user !== undefined && !opts.sidecar) throw bad('user: a session\'s identity follows its home mode (--home); user is for a sidecar only');
    if (opts.home !== undefined && !HOME_MODES.includes(opts.home)) throw bad('home must be private, app or ephemeral');
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.env ?? {})) {
      if (!ENV_KEY.test(k) || typeof v !== 'string' || v.includes('\0')) throw bad(`bad env ${k}`);
      env[k] = v;
    }
    const timeoutMs = Math.min(Math.max(Number(req.timeoutMs) || 30_000, 1_000), 10 * 60_000);
    this.instanceOf(instanceId);
    const out = { 1: [] as Buffer[], 2: [] as Buffer[] };
    const size = { 1: 0, 2: 0 };
    let truncated = false;
    const collect = (ch: 1 | 2, data: Buffer) => {
      const room = MAX_OUTPUT - size[ch];
      if (room <= 0) { truncated = true; return; }
      if (data.length > room) { truncated = true; data = data.subarray(0, room); }
      out[ch].push(data);
      size[ch] += data.length;
    };
    let session: ExecSession;
    if (opts.sidecar) {
      const t = this.sidecarTarget(instanceId, opts.sidecar);
      const exec = this.workloadExec(instanceId);
      try {
        session = await exec(t.workload, {
          argv: cmd, tty: false, attachStdin: req.stdin !== undefined, env, cols: 80, rows: 24,
          ...(req.user ? { user: req.user } : {}),
          ...(req.workdir ? { workdir: req.workdir } : {}),
        }, collect);
      } catch (err) {
        throw engineError(err);
      }
    } else {
      const open: SessionOpen = {
        kind: 'exec', argv: cmd, tty: false, cols: 80, rows: 24, env,
        ...(opts.home ? { home: opts.home } : {}), ...(req.workdir ? { cwd: req.workdir } : {}),
      };
      session = await this.openSession(instanceId, open, collect, opts.caller ?? {});
    }
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; session.close(); }, timeoutMs);
    if (req.stdin !== undefined) session.input(Buffer.from(req.stdin));
    // A session's stdin is always attached: EOF so a command that reads it ends.
    if (req.stdin !== undefined || !opts.sidecar) session.endInput();
    const code = await session.exited;
    clearTimeout(timer);
    return {
      exitCode: timedOut ? null : code,
      stdout: Buffer.concat(out[1]).toString('utf-8'),
      stderr: Buffer.concat(out[2]).toString('utf-8'),
      truncated, timedOut,
    };
  }

  /**
   * The instance's own output (or a sidecar's): the runtime's log for a
   * container, the runner's output ring otherwise. `onChunk` gets each piece
   * as it comes; with `follow` it keeps coming until `close`.
   */
  async logs(instanceId: string, req: LogsRequest, onChunk: (stream: OutputStream, data: Buffer) => void): Promise<LogsStream> {
    const inst = this.deps.instance(instanceId);
    if (!inst) throw new ExecBridgeError(404, 'not-found', `Instance not found: ${instanceId}`);
    const tail = req.tail !== undefined ? Math.min(Math.max(Math.floor(req.tail), 0), MAX_TAIL) : undefined;
    const q = {
      ...(tail !== undefined ? { tail } : {}),
      ...(req.since !== undefined ? { since: req.since } : {}),
      timestamps: req.timestamps === true, follow: req.follow === true,
    };
    let read: () => ReturnType<RuntimeLogs>;
    if (req.sidecar) {
      const sc = this.deps.sidecars(instanceId).find((s) => s.service === req.sidecar || s.id === req.sidecar);
      if (!sc) throw new ExecBridgeError(404, 'not-found', `no sidecar '${req.sidecar}' in ${instanceId}`);
      const w = this.deps.workloads(instanceId);
      if (sc.backend !== 'container' || !w) throw new ExecBridgeError(409, 'runtime-unsupported', `sidecar ${sc.id} has no engine log`);
      read = () => w.logs(sc.id, q, onChunk);
    } else {
      const logs = this.deps.logs(instanceId);
      if (!logs) {
        const log = this.deps.runner(instanceId).outputLog?.(instanceId) ?? null;
        if (!log) throw new ExecBridgeError(409, 'runtime-unsupported', `${instanceId} keeps no output log`);
        for (const c of log.read({ ...(tail !== undefined ? { tail } : {}), ...(req.since !== undefined ? { since: req.since } : {}), timestamps: req.timestamps === true })) {
          onChunk(c.stream, Buffer.from(c.data));
        }
        if (!req.follow) return { done: Promise.resolve(), close: () => undefined };
        let stop = () => {};
        const done = new Promise<void>((resolve) => {
          const unfollow = log.follow((c) => onChunk(c.stream, Buffer.from(c.data)), { timestamps: req.timestamps === true });
          stop = () => { unfollow(); resolve(); };
        });
        return { done, close: () => stop() };
      }
      read = () => logs(instanceId, q, onChunk);
    }
    try {
      return await read();
    } catch (err) {
      throw engineError(err);
    }
  }
}

/**
 * The session caller of a verified principal, by the level the shell's rule
 * let it in at: `owner` (the owner's login, the host operator, or a trusted
 * owner agent acting for the owner, D29), `member` (a member's own login, or
 * a member's own System Terminal acting for it by its token's `u`, D69; its
 * `app.jump` grant is the kernel's check), `self` (the instance itself: the
 * app identity only). Never from a header or the open frame.
 */
export function sessionCallerOf(principal: AccessPrincipal | null | undefined, level: 'owner' | 'member' | 'self', ownerId: string): SessionCaller {
  if (level === 'self') return {};
  if (principal?.kind === 'operator') return { user: { userId: ownerId, role: 'owner' } };
  if (principal?.kind === 'user') {
    if (level === 'owner' && principal.role !== 'owner') return {};
    return { user: { userId: principal.userId, role: principal.role } };
  }
  if (principal?.kind === 'instance' && level === 'owner') return { user: { userId: principal.userId ?? ownerId, role: 'owner' } };
  if (principal?.kind === 'instance' && level === 'member' && !principal.sidecar && principal.userId) return { user: { userId: principal.userId, role: 'member' } };
  return {};
}

/**
 * The audit entry of a session or exec, attributed to the verified
 * principal's user (never a header): the owner's login, the user an instance
 * acts for (its token's `u` claim), or the host operator.
 */
export function execAudit(
  principal: AccessPrincipal | null | undefined,
  action: 'session.opened' | 'session.closed' | 'session.ended' | 'instance.exec' | 'instance.logs' | 'root.granted' | 'root.ended',
  target: { appId?: string | undefined; instanceId: string },
  detail: Record<string, unknown> = {},
  outcome: AuditInput['outcome'] = 'ok',
): AuditInput {
  let by: AuditInput['by'] = { kind: 'anonymous' };
  const via: Record<string, unknown> = {};
  if (principal?.kind === 'operator') by = { kind: 'operator' };
  else if (principal?.kind === 'user') by = userAttribution(principal);
  else if (principal?.kind === 'instance') {
    via['through'] = { appId: principal.appId, instanceId: principal.instanceId, ...(principal.sidecar ? { sidecar: principal.sidecar } : {}) };
    by = principal.userId ? { kind: 'user', userId: principal.userId } : { kind: 'system' };
  }
  return {
    by, action, outcome,
    target: target.appId ? `app:${target.appId}` : `instance:${target.instanceId}`,
    detail: { instance: target.instanceId, ...via, ...detail },
  };
}
