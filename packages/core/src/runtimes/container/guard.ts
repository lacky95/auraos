/**
 * The container runtime's duplicate-identity and conflicting-installation
 * guard (D121 O4; owner decision D-7; PLAN §1 item 6).
 *
 * Before this runtime manages any resource it checks the Docker daemon for
 *   - another RUNNING shell labelled with this installation's systemId
 *     (a copy started without `aura system reidentify`) → `duplicate-identity`;
 *   - a running, unlabelled Aura shell that is not this one (another,
 *     pre-D121 installation on the same daemon) → `conflicting-installation`.
 * The verdict is the O1 resolver's (`createContainerResolver().guard`), over
 * the running shell candidates only, so a check is two `docker ps` and an
 * inspect of the hits (async: the reconcile tick never blocks on Docker).
 *
 * While the state is not `ok` the runtime is unavailable (health), adoption
 * reports "survivors unknown" (nothing is adopted, reconciled or reaped), and
 * every mutating member fails closed with a D105 refusal; running workloads
 * are left alone and the kernel stays up. The check runs in `init()` (the
 * lifecycle's first boot step) and again on every reconcile tick; the state is
 * left only after a check that succeeded and found no conflict. Transitions
 * are audited `runtime.duplicate-identity.{detected,cleared}`.
 *
 * R-4 B (invariant I3): with `witnesses` (the kernel's composition), the same
 * check also compares the deployment with the physical scope derived from the
 * systemId: W1 `AURA_DOCKER_NETWORK`, W2 this shell's name and `aura.system-id`
 * label, W3 this shell's `/data` volume (its label; `AURA_APP_DATA_VOLUME`). Any
 * failed witness is `scope-mismatch` (blocking, D105 `runtime-scope-mismatch`),
 * unless a daemon-level state above wins (they keep precedence). The witness
 * failures are audited on their own: `runtime.scope-mismatch.detected` when they
 * appear or change, `.cleared` after a successful check finds none.
 *
 * `unchecked` (init never ran: tests, tools) gates nothing; `unverified`
 * (the first check could not read the daemon) gates like a conflict: nothing
 * proves there is none. A later failed check keeps the last verified state.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { RuntimeHealthCheck } from '../ari.js';
import type { OwnershipGuard, OwnershipGuardState, OwnershipResource, ScopeWitnessReport } from '../ownership.js';
import { RuntimeOwnershipError, type RuntimeOwnershipCode } from '../types.js';
import { createContainerResolver, fromInspectJson, type EngineResource, type EngineType, type ScopeWitnessInput } from './ownership.js';

const execFileAsync = promisify(execFile);

/** The guard's state: the resolver's verdict, or not (yet) known. */
export type ContainerGuardState = OwnershipGuardState | 'unchecked' | 'unverified';

/** The audit actions (kernel-written; the audit itself is the composition's port). */
export const OWNERSHIP_GUARD_AUDIT = Object.freeze({
  detected: 'runtime.duplicate-identity.detected',
  cleared: 'runtime.duplicate-identity.cleared',
  scopeDetected: 'runtime.scope-mismatch.detected',
  scopeCleared: 'runtime.scope-mismatch.cleared',
} as const);

/** The redeclare commands a scope-mismatch hint names (R-4 B section 3.2; one per install layout). */
export const SCOPE_REDECLARE_COMMANDS = Object.freeze({
  normal: 'AURA_APP_DATA_VOLUME=<data volume> release-ctl.sh env --redeclare --confirm redeclare',
  developer: 'os/install/identity-env.sh --redeclare-from --volume <data volume>',
} as const);

export type GuardAudit = (action: string, outcome: 'ok' | 'failed', detail: Record<string, unknown>) => void;

/** Async read-only docker (stdout; rejects on non-zero). */
export type AsyncDockerCli = (args: string[]) => Promise<string>;

const asyncDocker: AsyncDockerCli = async (args) =>
  (await execFileAsync('docker', args, { encoding: 'utf-8', timeout: 15_000, maxBuffer: 16 * 1024 * 1024 })).stdout;

/**
 * The running containers that can be a shell: labelled `aura.kind=shell` (any
 * systemId), or named `aura-shell` (pre-D121). Discovery only; the resolver
 * classifies them.
 */
export async function runningShellCandidates(docker: AsyncDockerCli = asyncDocker): Promise<EngineResource[]> {
  const ids = new Set<string>();
  for (const filter of ['label=aura.kind=shell', 'name=aura-shell']) {
    for (const id of (await docker(['ps', '-q', '--no-trunc', '--filter', filter])).split('\n')) if (id.trim()) ids.add(id.trim());
  }
  if (!ids.size) return [];
  const parsed = JSON.parse(await docker(['inspect', '--type', 'container', ...ids])) as unknown[];
  return parsed.map((o) => fromInspectJson('container', o));
}

export interface ContainerGuardDeps {
  systemId: () => string;
  /** This shell's container id (null: unknown; the resolver then treats one shell as this one). */
  self: () => string | null;
  /** The running shell candidates (default: `runningShellCandidates` over the docker CLI). */
  candidates?: () => Promise<EngineResource[]>;
  audit?: GuardAudit;
  log?: (line: string) => void;
  /** R-4 B: the deployment's scope witnesses (absent: no scope check at all, unchanged behaviour). */
  witnesses?: () => ScopeWitnessInput;
  /**
   * Inspects this shell and its `/data` volume for W2/W3 (default: docker inspect). Null: it does not exist; a
   * throw (any other failure) fails the check, so the last verified state stands.
   */
  inspect?: (type: Extract<EngineType, 'container' | 'volume'>, id: string) => Promise<EngineResource | null>;
}

/**
 * Inspects one container or volume: null only when it does not exist. Any other failure (daemon unreachable,
 * timeout, unreadable output) throws, so the check fails and the last verified state stands: an unread witness is
 * never taken as a passed one.
 */
const asyncInspect = async (type: 'container' | 'volume', id: string): Promise<EngineResource | null> => {
  let out: string;
  try {
    out = await asyncDocker(type === 'container' ? ['inspect', '--type', 'container', id] : ['volume', 'inspect', id]);
  } catch (err) {
    const e = err as Error & { stderr?: string };
    if (/no such (object|container|volume)/i.test(`${e.stderr ?? ''} ${e.message}`)) return null;
    throw err;
  }
  const parsed = JSON.parse(out) as unknown[];
  return parsed[0] ? fromInspectJson(type, parsed[0]) : null;
};

export interface ContainerGuard {
  state(): ContainerGuardState;
  /** The last verdict's conflicting resources (empty when ok). */
  conflicts(): OwnershipResource[];
  /** R-4 B: the last successful check's failed scope witnesses (null: none). */
  scope(): ScopeWitnessReport | null;
  /** Checks the daemon now (one check at a time; a caller during a check shares it). Never throws. */
  evaluate(): Promise<OwnershipGuard | null>;
  /** True when mutating operations are refused. */
  blocked(): boolean;
  /** Throws the D105 refusal while blocked. */
  assertMutable(): void;
  /** The health check row once a check ran (null while `unchecked`). */
  healthCheck(): RuntimeHealthCheck | null;
}

const BLOCKING: ReadonlySet<ContainerGuardState> = new Set(['duplicate-identity', 'conflicting-installation', 'scope-mismatch', 'unverified']);

/** The scope-mismatch refusal: both scopes, the failed witnesses, the redeclare command per layout. */
export function scopeMismatchRefusal(sc: ScopeWitnessReport): { code: RuntimeOwnershipCode; message: string; hint: string } {
  const declared = sc.declared ?? 'unknown';
  return {
    code: 'runtime-scope-mismatch',
    message: `the container runtime is in scope-mismatch: the deployment declares physical scope ${declared}, but this installation's systemId derives scope ${sc.expected} `
      + `(${sc.failures.map((f) => `${f.witness}: ${f.detail}`).join('; ')}); nothing is created, started, stopped, adopted or cleaned up until the deployment is redeclared (running workloads are left alone)`,
    hint: `redeclare this installation's deployment from its system.json (declared scope ${declared}, derived scope ${sc.expected}), then start the shell again: `
      + `Normal layout \`${SCOPE_REDECLARE_COMMANDS.normal}\`, Developer layout \`${SCOPE_REDECLARE_COMMANDS.developer}\` in this installation's own checkout; `
      + 'on the original installation never redeclare: find out why its deployment changed',
  };
}

export function createContainerGuard(deps: ContainerGuardDeps): ContainerGuard {
  const log = deps.log ?? ((l: string) => console.warn(l));
  let state: ContainerGuardState = 'unchecked';
  let conflicts: OwnershipResource[] = [];
  let scope: ScopeWitnessReport | null = null;
  let scopeKey = '';
  let lastError = '';
  let inFlight: Promise<OwnershipGuard | null> | null = null;

  const refusal = (): { code: RuntimeOwnershipCode; message: string; hint: string } => {
    const names = conflicts.map((c) => c.name).join(', ');
    if (state === 'duplicate-identity') {
      return {
        code: 'runtime-duplicate-identity',
        message: `the container runtime is in duplicate-identity: another running Aura shell (${names}) carries this installation's systemId; `
          + 'nothing is created, started, stopped, adopted or cleaned up until it is resolved (running workloads are left alone)',
        hint: 'run `aura system reidentify` on the copied installation (its shell stopped), then start it again; this runtime resumes after its next check finds no duplicate',
      };
    }
    if (state === 'scope-mismatch' && scope) return scopeMismatchRefusal(scope);
    if (state === 'conflicting-installation') {
      return {
        code: 'runtime-ownership-ambiguous',
        message: `the container runtime is blocked: another Aura installation without ownership metadata (${names}) runs on this Docker daemon; `
          + 'nothing is created, started, stopped, adopted or cleaned up while its resources cannot be told apart from this one\'s',
        hint: 'run each installation on its own Docker daemon, or stop the other one; `aura runtime ownership` names it',
      };
    }
    return {
      code: 'runtime-ownership-ambiguous',
      message: `the container runtime has not verified that it is the only Aura of its identity on this Docker daemon (${lastError || 'no check yet'}); `
        + 'runtime operations wait until it can',
      hint: 'check that the Docker daemon is reachable; the check repeats on every reconcile tick',
    };
  };

  const transition = (next: ContainerGuardState, found: OwnershipResource[], sc: ScopeWitnessReport | null): void => {
    const prev = state;
    const prevNames = conflicts.map((c) => c.ref).join(',');
    state = next;
    conflicts = found;
    scope = sc;
    const isConflict = next === 'duplicate-identity' || next === 'conflicting-installation';
    const wasConflict = prev === 'duplicate-identity' || prev === 'conflicting-installation';
    const detail = { state: next, previous: prev, conflicts: found.map((c) => ({ ref: c.ref, name: c.name, class: c.class, ...(c.systemId ? { systemId: c.systemId } : {}) })) };
    // The scope witnesses are audited on their own (they are reported under any state; precedence only picks the state).
    const prevScopeKey = scopeKey;
    scopeKey = sc ? JSON.stringify([sc.declared, sc.failures]) : '';
    if (next === 'scope-mismatch' && (prev !== 'scope-mismatch' || scopeKey !== prevScopeKey)) {
      // Also on entering it from a daemon-level state with the same failures (their audit named that state).
      log(`[runtime:container] scope-mismatch: ${scopeMismatchRefusal(sc!).message}`);
    }
    if (scopeKey && scopeKey !== prevScopeKey) {
      deps.audit?.(OWNERSHIP_GUARD_AUDIT.scopeDetected, 'failed', { state: next, previous: prev, expected: sc!.expected, declared: sc!.declared, failures: sc!.failures });
    } else if (!scopeKey && prevScopeKey) {
      log(`[runtime:container] scope-mismatch cleared: the deployment's names match the scope derived from this systemId`);
      deps.audit?.(OWNERSHIP_GUARD_AUDIT.scopeCleared, 'ok', { state: next, previous: prev });
    }
    if (isConflict && (!wasConflict || prev !== next || prevNames !== found.map((c) => c.ref).join(','))) {
      log(`[runtime:container] ${next}: ${refusal().message}`);
      deps.audit?.(OWNERSHIP_GUARD_AUDIT.detected, 'failed', detail);
    } else if (!isConflict && wasConflict) {
      log(`[runtime:container] ${prev} cleared: no other shell of this identity or unlabelled Aura shell runs on this daemon`);
      deps.audit?.(OWNERSHIP_GUARD_AUDIT.cleared, 'ok', detail);
    }
  };

  const check = async (): Promise<OwnershipGuard | null> => {
    try {
      const self = deps.self();
      const witnesses = deps.witnesses?.();
      const raw = await (deps.candidates ?? (() => runningShellCandidates()))();
      // R-4 B: W2/W3 read this shell and its /data volume; fetched here (async) for the resolver's sync engine.
      const known = new Map<string, EngineResource>();
      if (witnesses && self) {
        const inspect = deps.inspect ?? asyncInspect;
        const me = raw.find((r) => r.type === 'container' && r.id === self) ?? await inspect('container', self);
        if (me) {
          known.set(`container:${self}`, me);
          const vol = me.mounts?.find((m) => m.destination === '/data')?.name;
          const v = vol ? await inspect('volume', vol) : null;
          if (vol && v) known.set(`volume:${vol}`, v);
        }
      }
      const resolver = createContainerResolver({ systemId: deps.systemId(), engine: { list: () => [], inspect: (t, id) => known.get(`${t}:${id}`) ?? null }, self,
        ...(witnesses ? { witnesses } : {}) });
      const found = raw.filter((r) => r.type === 'container').map((r) => ({ ...resolver.classify(r), engine: r }));
      const g = resolver.guard(found);
      lastError = '';
      transition(g.state, g.conflicts, g.scope ?? null);
      return g;
    } catch (err) {
      lastError = (err as Error).message.split('\n')[0] ?? 'docker failed';
      // Never left without a successful check: an unchecked runtime becomes unverified; a verified state stays.
      if (state === 'unchecked') {
        log(`[runtime:container] ownership guard could not check the daemon: ${lastError} (runtime operations wait)`);
        state = 'unverified';
      }
      return null;
    }
  };

  return {
    state: () => state,
    conflicts: () => conflicts,
    scope: () => scope,
    evaluate: () => (inFlight ??= check().finally(() => { inFlight = null; })),
    blocked: () => BLOCKING.has(state),
    assertMutable() {
      if (!BLOCKING.has(state)) return;
      const r = refusal();
      const c = conflicts[0];
      throw new RuntimeOwnershipError(r.code, 'container', r.message, r.hint,
        c ? { ref: c.ref, name: c.name, kind: c.kind, class: c.class, reason: c.reason, ...(c.systemId ? { systemId: c.systemId } : {}) } : undefined);
    },
    healthCheck() {
      if (state === 'unchecked') return null;
      if (!BLOCKING.has(state)) return { id: 'ownership-guard', ok: true };
      const r = refusal();
      return { id: 'ownership-guard', ok: false, detail: r.message, code: r.code, hint: r.hint };
    },
  };
}
