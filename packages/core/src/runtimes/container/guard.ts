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
 * `unchecked` (init never ran: tests, tools) gates nothing; `unverified`
 * (the first check could not read the daemon) gates like a conflict: nothing
 * proves there is none. A later failed check keeps the last verified state.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { RuntimeHealthCheck } from '../ari.js';
import type { OwnershipGuard, OwnershipGuardState, OwnershipResource } from '../ownership.js';
import { RuntimeOwnershipError, type RuntimeOwnershipCode } from '../types.js';
import { createContainerResolver, fromInspectJson, type EngineResource } from './ownership.js';

const execFileAsync = promisify(execFile);

/** The guard's state: the resolver's verdict, or not (yet) known. */
export type ContainerGuardState = OwnershipGuardState | 'unchecked' | 'unverified';

/** The audit actions (kernel-written; the audit itself is the composition's port). */
export const OWNERSHIP_GUARD_AUDIT = Object.freeze({
  detected: 'runtime.duplicate-identity.detected',
  cleared: 'runtime.duplicate-identity.cleared',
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
}

export interface ContainerGuard {
  state(): ContainerGuardState;
  /** The last verdict's conflicting resources (empty when ok). */
  conflicts(): OwnershipResource[];
  /** Checks the daemon now (one check at a time; a caller during a check shares it). Never throws. */
  evaluate(): Promise<OwnershipGuard | null>;
  /** True when mutating operations are refused. */
  blocked(): boolean;
  /** Throws the D105 refusal while blocked. */
  assertMutable(): void;
  /** The health check row once a check ran (null while `unchecked`). */
  healthCheck(): RuntimeHealthCheck | null;
}

const BLOCKING: ReadonlySet<ContainerGuardState> = new Set(['duplicate-identity', 'conflicting-installation', 'unverified']);

export function createContainerGuard(deps: ContainerGuardDeps): ContainerGuard {
  const log = deps.log ?? ((l: string) => console.warn(l));
  let state: ContainerGuardState = 'unchecked';
  let conflicts: OwnershipResource[] = [];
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

  const transition = (next: ContainerGuardState, found: OwnershipResource[]): void => {
    const prev = state;
    const prevNames = conflicts.map((c) => c.ref).join(',');
    state = next;
    conflicts = found;
    const isConflict = next === 'duplicate-identity' || next === 'conflicting-installation';
    const wasConflict = prev === 'duplicate-identity' || prev === 'conflicting-installation';
    const detail = { state: next, previous: prev, conflicts: found.map((c) => ({ ref: c.ref, name: c.name, class: c.class, ...(c.systemId ? { systemId: c.systemId } : {}) })) };
    if (isConflict && (!wasConflict || prev !== next || prevNames !== found.map((c) => c.ref).join(','))) {
      log(`[runtime:container] ${next}: ${refusal().message}`);
      deps.audit?.(OWNERSHIP_GUARD_AUDIT.detected, 'failed', detail);
    } else if (next === 'ok' && wasConflict) {
      log(`[runtime:container] ${prev} cleared: no other shell of this identity or unlabelled Aura shell runs on this daemon`);
      deps.audit?.(OWNERSHIP_GUARD_AUDIT.cleared, 'ok', detail);
    }
  };

  const check = async (): Promise<OwnershipGuard | null> => {
    try {
      const resolver = createContainerResolver({ systemId: deps.systemId(), engine: { list: () => [], inspect: () => null }, self: deps.self() });
      const raw = await (deps.candidates ?? (() => runningShellCandidates()))();
      const found = raw.filter((r) => r.type === 'container').map((r) => ({ ...resolver.classify(r), engine: r }));
      const g = resolver.guard(found);
      lastError = '';
      transition(g.state, g.conflicts);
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
