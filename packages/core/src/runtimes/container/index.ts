/**
 * The `container` runtime module (ARI §4.1, 5b CR): one Docker container per
 * instance (app-manager/ContainerRunner). Always installed and never
 * disabled, so it is the default (Q18) and what an app falls to only when the
 * owner decides. The reference provider of ARI (D100).
 *
 * This file adapts the runner to the contract (draft "minimal-change note"):
 * the capability groups (`adoption`, `sessions`, `workloads`, `tools`,
 * `usage`) are written against the provider-neutral interfaces of `ari.ts`
 * and delegate to today's mechanism, so nothing in the spawn path moves and
 * golden argv is unchanged. Container names, PIDs and engine handles stay in
 * here: a survivor's `ref` is opaque to the kernel. 5b-2 D moved behind its
 * groups: port expose (`endpoints`), builds (`build`), sidecar exec/logs
 * (`workloads`), instance logs (`logs`), the dataDir and cap-doctor
 * inspections (`diagnostics`). Phase 6 moved OS sidecars (`workloads`
 * create, start, list, remove: `sidecars.ts`, D-S) and cross-app mounts
 * (`mounts`, D-M) behind their groups.
 *
 * The runner is handed in by the composition point (AppManager today,
 * `bootSystem()` in Phase 6): this module imports no app-manager code at
 * runtime (D97: no `runtimes → app-manager` edge).
 */
import type { ContainerRunner } from '../../app-manager/ContainerRunner.js';
import type { SandboxRunner } from '../../app-manager/SandboxRunner.js';
import {
  SESSION_RUNTIME_PREREQUISITES, requireLimits, runnerEndpoint, type ResourceLimits, type RuntimeFeatureOverrides, type RuntimeAdoption, type RuntimeBuild, type RuntimeLogsRequest, type RuntimeOutputStream, type RuntimeHealthCheck, type RuntimeModule, type RuntimeSessions, type RuntimeSurvivor, type RuntimeWorkloads,
} from '../ari.js';
import { containerDiagnostics } from './diagnostics.js';
import { containerEndpoints } from './endpoints.js';
import { containerSidecars } from './sidecars.js';
import { containerMounts } from './mounts.js';
import { validateLimits } from './limits.js';
import { containerOwnership, deriveScope, selfContainerId, type OwnershipEngine, type ScopeWitnessInput } from './ownership.js';
import { resolveMasterTarget } from './master.js';
import { createContainerGuard, type GuardAudit } from './guard.js';
import { localSystemId } from '../../system/systemIdentity.js';
import { RuntimeExecError } from '../types.js';
import { GC_RETENTION_FIELDS } from '../ownership.js';
import { hostToolsGroup, toolsEnforcement, toolsFeatureOverrides, type HostToolStore, type ToolsMode } from '../hostTools.js';

/** The runner surface the module adapts: the SandboxRunner contract plus the container's own groups. */
export type ContainerRunnerSurface = SandboxRunner & Partial<Pick<ContainerRunner,
  'openSessions' | 'endSession' | 'reconcileSessions' | 'attachSession' | 'endedSessions' | 'canPropagateMounts' | 'instanceLogs' | 'execWorkload' | 'workloadLogs' | 'forwarderFacts' | 'buildApp' | 'provisionApp'
  | 'sidecarRuntime' | 'mountRootSubpath' | 'isolatedNetwork' | 'mountRootDir' | 'toDaemonHostPath' | 'canIdmapMounts' | 'idmapHelperHostPath' | 'ownershipGate' | 'ownedBy' | 'joinOwnedNetworks'>>;

type OrphanRecord = NonNullable<Awaited<ReturnType<NonNullable<SandboxRunner['listOrphanRecords']>>>>[number] & { user?: string };

export interface ContainerRuntimeDeps {
  /** The host's tools mode (tool-provision `currentToolsMode`); absent: not reported. */
  toolsMode?: () => ToolsMode;
  /** The toolchain store (`tools.status`); absent: no library checks. */
  toolStore?: () => HostToolStore;
  /** The image app containers run (BaseImage `BASE_IMAGE`; default `aura-base`). */
  baseImage?: string;
  /** Environment (the `cap doctor` probe's volume name; default `process.env`). */
  env?: Record<string, string | undefined>;
  /** D121: this installation's systemId (default: D47 `localSystemId()`, read lazily) and the read-only engine (tests). */
  systemId?: () => string;
  ownershipEngine?: OwnershipEngine;
  /** D121: this shell's own container id (default: from its mountinfo). */
  selfContainerId?: () => string | null;
  /** D121: the data dir whose D47 identity is this installation's (default: `AURA_DATA_DIR`). */
  dataDir?: string;
  /** D121 O4: records the guard's transitions (`runtime.duplicate-identity.{detected,cleared}`); the composition's audit port. */
  audit?: GuardAudit;
  /**
   * R-4 B (I3): the deployment's scope witnesses the guard and the ownership reports check (the composition
   * hands in `scopeWitnessesFromEnv(process.env)`). Absent: no scope check (tests, tools: unchanged behaviour).
   */
  scopeWitnesses?: () => ScopeWitnessInput;
}

/**
 * D121 O4: while the guard is verified clear, the reconcile tick re-checks the daemon only every this-many ticks
 * (~30 s at the 5 s tick); a blocked or unverified guard is re-checked on every tick. A duplicate that starts while
 * clear is therefore detected within one throttle period; every mutating operation stays gated by the last verdict.
 */
export const GUARD_CLEAR_EVERY = 6;

/** Wraps the named members so each refuses first while `gate` throws (D121 O4: mutating operations fail closed). */
function gated<T extends object>(group: T, members: ReadonlyArray<keyof T>, gate: () => void): T {
  const out = { ...group };
  for (const k of members) {
    const fn = group[k];
    if (typeof fn !== 'function') continue;
    (out as Record<keyof T, unknown>)[k] = (...args: unknown[]) => { gate(); return (fn as (...a: unknown[]) => unknown).apply(group, args); };
  }
  return out;
}

export function containerRuntime(runner: ContainerRunnerSurface, deps: ContainerRuntimeDeps = {}): RuntimeModule {
  const toolsMode = () => deps.toolsMode?.() ?? null;
  // Each group exactly when the runner declares its capability (static for the container runner).
  const caps = runner.capabilities({});
  // The last scan's records by instance: `adopt` hands exactly what was listed back to the runner.
  let listed = new Map<string, OrphanRecord>();
  // D121 O4: the duplicate-identity / conflicting-installation guard. `init()` runs its first check, every reconcile
  // tick another (`ownership.revalidate`); while it blocks, the runtime is unavailable, adoption reports its survivors
  // unknown and every mutating member refuses with the D105 error. Running workloads are left alone.
  const systemId = deps.systemId ?? (() => localSystemId(deps.dataDir));
  // D121 O6 (D-3): the physical scope of every container name this runtime gives (derived, never stored).
  const scope = (): string => deriveScope(systemId());
  let self: string | null | undefined;
  const selfId = () => (self === undefined ? (self = deps.selfContainerId ? deps.selfContainerId() : selfContainerId()) : self);
  const guard = createContainerGuard({
    systemId, self: selfId,
    ...(deps.ownershipEngine ? {
      candidates: async () => deps.ownershipEngine!.list('container').filter((r) => r.state === 'running'),
      inspect: async (type: 'container' | 'volume', id: string) => deps.ownershipEngine!.inspect(type, id),
    } : {}),
    ...(deps.audit ? { audit: deps.audit } : {}),
    ...(deps.scopeWitnesses ? { witnesses: deps.scopeWitnesses } : {}),
  });
  const gate = () => guard.assertMutable();
  let clearTicks = 0;
  if ('ownershipGate' in runner) runner.ownershipGate = gate;
  // D121 F1: the runner labels what it creates with this systemId and adopts only what verifies as owned;
  // O6: it names them in this installation's physical scope (`aura-<scope>-…`).
  if ('ownedBy' in runner) runner.ownedBy = { systemId, scope };
  // D116 §2.2 (D121 OQ-7): the master target of the runner's sessions, by the one resolver (fail closed, D105).
  if ('masterTarget' in runner) runner.masterTarget = () => resolveMasterTarget({ systemId: systemId() });
  // Build/check workloads take enforced resource limits, each of them (D106, `limits.ts`); app instances don't (BT-M2).
  const featureOverrides = (): RuntimeFeatureOverrides => ({
    'build.execute': { support: 'supported' },
    // D107: associated workloads can be put on their instance's own network (InstanceNetworks).
    'network.isolation': { support: 'supported', constraints: { workloadIsolation: 'instance' } },
    'resources.limits': { support: 'supported', applyMode: 'recreate-required',
      constraints: { workloads: 'build', instances: 'unsupported', cpus: 'supported', memoryBytes: 'supported', pids: 'supported' } },
    ...toolsFeatureOverrides(runner.capabilities({}), toolsMode()),
    // D116 N14/N15 (owner-accepted L1/L4): session records survive a kernel restart and are reconciled
    // while the session broker, the app container and the engine keep running; each prerequisite that
    // stops holding ends the sessions it carries, with that reason. A detachable session (the helper's relay
    // keeps it with no client; `attach <sid>` reattaches) holds under the same prerequisites (L1/L4).
    ...(caps.sessionExec ? {
      'sessions.reconcile': { support: 'conditional' as const, prerequisites: [...SESSION_RUNTIME_PREREQUISITES] },
      'sessions.detach': { support: 'conditional' as const, prerequisites: [...SESSION_RUNTIME_PREREQUISITES] },
      // D116 J7 (§4.2 Docker): uid 0 in the container with Docker's default capabilities (no NET_RAW), the
      // container's seccomp and LSM profile, never the Docker socket and never host root. Conditional: the
      // owner's `aura-root` option; a Private Home needs an idmapped mount (else only `--root-home`). The
      // master target (the shell container) is this module's too (its sessions use the same broker).
      'sessions.identity.root': { support: 'conditional' as const, prerequisites: ['root-option-enabled', 'idmap-mounts'],
        constraints: { master: true, homes: 'private (idmapped), root', dockerSocket: false, detachable: false } },
    } : {}),
  });
  // Requested limits are mandatory: validated, then each must be enforced here, before anything runs.
  const checkLimits = (limits: ResourceLimits | undefined): void => {
    if (limits === undefined) return;
    validateLimits(limits);
    requireLimits({ descriptor: { id: 'container' } as RuntimeModule['descriptor'], capabilities: () => runner.capabilities({}), featureOverrides }, {}, limits);
  };
  return {
    descriptor: {
      id: 'container',
      version: '1.1.0',
      ari: 1,
      title: 'Container',
      description: 'Each instance in its own Docker container: kernel namespaces, enforced read-only binds, sidecars, '
        + 'cross-app mounts and port expose. Instances survive a shell restart. The default.',
      builtIn: true,
      alwaysEnabled: true,
      // D121 O10 (OQ-1): GC retention; Settings → Runtimes renders it, `retentionOf(settings)` reads it with the defaults.
      settingsSchema: { type: 'object', properties: { ...GC_RETENTION_FIELDS } },
      settingsVersion: 1,
    },
    runner,
    // D121 O4: the guard's first check, before the lifecycle adopts or reconciles anything.
    // D121 F6: then the shell joins this installation's existing networks (owned ones only), before any adoption.
    async init() {
      await guard.evaluate();
      if (!guard.blocked()) runner.joinOwnedNetworks?.();
    },
    capabilities: () => runner.capabilities({}),
    // App builds and provisioning run on this runtime (its `build` group, D-B).
    featureOverrides,
    // Never `unavailable`: the default runtime must not be blocked by a probe. A failed check degrades (and its
    // feature fails closed where it is used: a mount without propagation is refused by MountManager).
    health: () => {
      const checks: RuntimeHealthCheck[] = [];
      const prop = runner.canPropagateMounts?.();
      if (prop) checks.push({ id: 'mount-propagation', ok: prop.ok, ...(prop.reason ? { detail: prop.reason } : {}) });
      const mode = toolsMode();
      if (mode) {
        checks.push({ id: 'tools-mode', ok: mode === 'hardlink',
          ...(mode === 'hardlink' ? {} : { detail: `tool grants are ${toolsEnforcement(mode)} (legacy symlink mode: every tool is reachable by absolute path)` }) });
      }
      // D121 O4: a blocking ownership guard makes the runtime unavailable (every start refused with its D105 code).
      const own = guard.healthCheck();
      if (own) checks.push(own);
      return { status: guard.blocked() ? 'unavailable' : checks.every((c) => c.ok) ? 'ok' : 'degraded', checks };
    },
    endpoint: (instanceId) => runnerEndpoint(runner, instanceId),

    ...(caps.survivesShellRestart ? { adoption: gated({
      async list() {
        // D121 O4: while the guard blocks, the survivors are unknown: nothing is adopted, reconciled or reaped.
        if (guard.blocked()) return null;
        const raw = await runner.listOrphanRecords?.();
        if (!raw) return raw === undefined ? [] : null;
        listed = new Map(raw.map((o) => [o.instanceId, o as OrphanRecord]));
        return raw.map((o): RuntimeSurvivor => {
          const r = o as OrphanRecord;
          return {
            instanceId: r.instanceId, appId: r.appId, port: r.port, ref: r.hostname,
            ...(r.tokenNonce ? { tokenNonce: r.tokenNonce } : {}),
            ...(r.ownerLabel ? { owner: r.ownerLabel } : {}),
            ...(r.user ? { user: r.user } : {}),
            ...(r.preview ? { preview: r.preview } : {}),
            ...(r.developerMounts?.length ? { developerMounts: r.developerMounts } : {}),
            ...(r.release ? { release: r.release } : {}),
          };
        });
      },
      adopt(instanceId) {
        const rec = listed.get(instanceId);
        if (!rec) throw new Error(`${instanceId} is not a listed survivor`);
        runner.registerAdopted?.(rec);
        return { pid: rec.pid };
      },
      measure: async (instanceId) => (await runner.measureAdopted?.(instanceId)) ?? null,
      removeAllOf: async (appId) => { await runner.killAllForApp?.(appId); },
    } satisfies RuntimeAdoption, ['adopt', 'removeAllOf'], gate) } : {}),
    ...(caps.sessionExec ? { sessions: {
      // The contract's fields only: the broker's launcher pid and TTL stay in here (no PIDs at the contract).
      list: () => (runner.openSessions?.() ?? []).map((s) => ({
        sessionId: s.sessionId, instanceId: s.instanceId, kind: s.kind, ...(s.userId ? { userId: s.userId } : {}),
        home: s.home, uid: s.uid, startedAt: s.startedAt,
        ...(s.detachable ? { detachable: true } : {}), ...(s.detachedAt ? { detachedAt: s.detachedAt } : {}),
      })),
      end: (sessionId, reason) => runner.endSession?.(sessionId, reason) ?? Promise.resolve(false),
      reconcile: async () => (await runner.reconcileSessions?.()) ?? { open: [], ended: [] },
      attach: (sessionId, size, onOutput) => {
        if (!runner.attachSession) throw new RuntimeExecError('engine', 'no session attach: the runner has no session broker');
        return runner.attachSession(sessionId, size, onOutput);
      },
      ended: () => runner.endedSessions?.() ?? [],
    } satisfies RuntimeSessions } : {}),
    ...(caps.sidecars ? { workloads: gated({
      list: async () => (runner.listSidecars ? runner.listSidecars() : []),
      remove: (ids) => { runner.removeSidecars?.(ids); },
      removeOf: (instanceId, opts = {}) => runner.reapSiblingsOf?.(instanceId, opts.keepServices ? { keep: { services: opts.keepServices } } : {}) ?? 0,
      exec: async (workloadId, spec, onOutput) => {
        if (!runner.execWorkload) throw new RuntimeExecError('engine', `no exec into ${workloadId}: the runner has no engine`);
        return runner.execWorkload(workloadId, spec, onOutput);
      },
      logs: async (workloadId, req, onChunk) => {
        if (!runner.workloadLogs) throw new RuntimeExecError('engine', `no log of ${workloadId}: the runner has no engine`);
        return runner.workloadLogs(workloadId, req, onChunk);
      },
      // OS sidecars (Phase 6 D-S): create, start, list, inspect, remove, seed, run, output.
      ...containerSidecars({
        sidecarRuntime: () => {
          if (!runner.sidecarRuntime) throw new Error('the container runner has no sidecar facts');
          return runner.sidecarRuntime();
        },
        mountRootSubpath: (consumer) => {
          if (!runner.mountRootSubpath) throw new Error('the container runner has no mount root');
          return runner.mountRootSubpath(consumer);
        },
        isolatedNetwork: (instanceId) => {
          if (!runner.isolatedNetwork) throw new Error('the container runner has no instance networks');
          return runner.isolatedNetwork(instanceId);
        },
      }, { baseImage: deps.baseImage ?? 'aura-base', systemId }),
    } satisfies RuntimeWorkloads, ['remove', 'removeOf', 'seed', 'create', 'start', 'attachInstance', 'destroy'], gate) } : {}),
    // The instance's own output: the engine's log (5b-2 D-X).
    ...(runner.instanceLogs ? { logs: (instanceId: string, req: RuntimeLogsRequest, onChunk: (stream: RuntimeOutputStream, data: Buffer) => void) => runner.instanceLogs!(instanceId, req, onChunk) } : {}),
    // Cross-app mounts into running containers (Phase 6 D-M): the helper bind, the mount-table verify, the root inspect.
    ...(caps.mounts ? { mounts: gated(containerMounts({
      canPropagateMounts: () => runner.canPropagateMounts?.() ?? { ok: false, reason: 'the container runner has no mount propagation' },
      canIdmapMounts: () => runner.canIdmapMounts?.() ?? { ok: false, reason: 'the container runner has no idmap probe' },
      idmapHelperHostPath: () => runner.idmapHelperHostPath?.() ?? null,
      mountRootDir: (consumer) => {
        if (!runner.mountRootDir) throw new Error('the container runner has no mount root');
        return runner.mountRootDir(consumer);
      },
      toDaemonHostPath: (p) => {
        if (!runner.toDaemonHostPath) throw new Error('the container runner has no daemon path map');
        return runner.toDaemonHostPath(p);
      },
    }, { helperImage: deps.baseImage ?? 'aura-base', systemId }), ['attach', 'detach'], gate) } : {}),
    ...(caps.portExpose ? { endpoints: gated(containerEndpoints(() => {
      if (!runner.forwarderFacts) throw new Error('the container runner has no forwarder facts');
      return runner.forwarderFacts();
    }, { systemId }), ['expose', 'remove'], gate) } : {}),
    // App builds and provisioning in a throwaway builder container (D-B; the runner's `buildApp`/`provisionApp`).
    build: gated({
      // Limits: valid (`invalid-resource-limits`) and enforced, or refused before anything runs; absent: DEFAULT_BUILD_LIMITS.
      build: async ({ appId, appDir, timeoutMs, limits }) => {
        checkLimits(limits);
        if (!runner.buildApp) throw new Error('the container runner has no builder');
        return runner.buildApp(appId, appDir, { ...(timeoutMs !== undefined ? { timeoutMs } : {}), ...(limits ? { limits } : {}) });
      },
      provision: async ({ appId, appDir, runtime, onLine, limits }) => {
        checkLimits(limits);
        if (!runner.provisionApp) throw new Error('the container runner has no builder');
        return runner.provisionApp(appId, appDir, runtime, { ...(onLine ? { onLine } : {}), ...(limits ? { limits } : {}) });
      },
    } satisfies RuntimeBuild, ['build', 'provision'], gate),
    ...(caps.hostFilesystem ? { tools: hostToolsGroup(runner, toolsMode, () => deps.toolStore?.() ?? null) } : {}),
    ownership: {
      ...containerOwnership({
        systemId,
        ...(deps.ownershipEngine ? { engine: deps.ownershipEngine } : {}),
        self: selfId,
        ...(deps.scopeWitnesses ? { witnesses: deps.scopeWitnesses } : {}),
      }),
      // D121 F6: a guard that blocked at boot (or later) and clears on a tick joins this installation's networks then,
      // before the reconciler adopts Terminals the shell could not reach otherwise (init's join was skipped). Idempotent.
      // Throttled while verified clear (two `docker ps` per tick otherwise): a full check every
      // GUARD_CLEAR_EVERY-th tick; a blocked (or never verified) guard is checked on every tick.
      revalidate: async () => {
        const wasBlocked = guard.blocked();
        if (!wasBlocked && guard.state() === 'ok' && ++clearTicks % GUARD_CLEAR_EVERY !== 0) return null;
        clearTicks = 0;
        const verdict = await guard.evaluate();
        if (wasBlocked && !guard.blocked()) runner.joinOwnedNetworks?.();
        return verdict;
      },
    },
    diagnostics: containerDiagnostics({
      baseImage: deps.baseImage ?? 'aura-base',
      systemId,
      // The runner's resolved app-data volume (override, else discovered from the shell's mounts); D121 F7: never a
      // guessed name (it could be another installation's volume): unresolved, the probe refuses.
      appDataVolume: () => {
        const volume = runner.sidecarRuntime ? runner.sidecarRuntime().appDataVolume : (deps.env ?? process.env)['AURA_APP_DATA_VOLUME'];
        if (!volume) throw new Error('the app-data volume is unknown (not discovered, AURA_APP_DATA_VOLUME not set); no fallback name is used (D121)');
        return volume;
      },
    }),
    ...(caps.usage ? { usage: async (req: { instanceIds: string[]; sidecarIds: string[] }) => (runner.usage ? Object.fromEntries(await runner.usage(req)) : {}) } : {}),
  };
}
