/**
 * The container runtime's GC (D121 D-10, OQ-1/OQ-2, owner GC boundary 2026-11-30): the `gc` member of
 * the ARI ownership group. The runtime discovers its resources, resolves them physically, decides
 * eligibility (`createContainerResolver().gcPlan`) and deletes; the kernel decides when (the lifecycle
 * boundaries), declares what is required and audits every item of the result.
 *
 * Rules:
 *   - only positively owned resources (the resolver's plan never holds anything else);
 *   - immediately before each delete the resource is inspected again by its exact id and must still be
 *     owned and still eligible (a workload that runs again, a network that got a running member: kept);
 *   - deletion by exact engine id, never by name; a running container is removed only when the plan
 *     names it an orphaned sidecar past its reconcile misses; anything else is `docker rm` without force,
 *     so a container that started meanwhile is refused by the engine itself;
 *   - idempotent: an item already gone is `gone`; a failed delete is `failed` and stays for the next run;
 *   - one run at a time (a second concurrent run is refused, never interleaved); a guard that is not
 *     `ok` (duplicate identity, conflicting installation) collects nothing;
 *   - a manual run applies only the plan the owner approved (`planId`), else `runtime-gc-plan-changed`.
 */
import { execFileSync } from 'node:child_process';
import type { GcPlanItem, GcResult, GcResultItem, GcRunRequest, RuntimeOwnership } from '../ownership.js';
// Types only: the resolver is handed in (ownership.ts builds this member into its group; no import cycle).
import type { ContainerResolver, EngineResource, GcPlanOptions, OwnershipEngine } from './ownership.js';

/** The only mutating docker verbs GC may run (the tests check recorded calls against it). */
export const GC_DOCKER_VERBS: ReadonlyArray<readonly string[]> = Object.freeze([['rm'], ['network', 'rm']]);

/** Runs a mutating docker command (throws on non-zero). */
export type GcDockerCli = (args: string[]) => void;

const gcDocker: GcDockerCli = (args) => { execFileSync('docker', args, { stdio: 'ignore', timeout: 30_000 }); };

export interface ContainerGcDeps {
  /** A fresh resolver per run (no cached ownership). */
  resolver: () => ContainerResolver;
  /** The read-only engine the resolver uses (to tell "gone" from "no longer owned"). */
  engine: () => OwnershipEngine;
  docker?: GcDockerCli;
  now?: () => number;
}

const RUNNING = new Set(['running', 'restarting', 'paused']);

/**
 * The GC member for the container module's ownership group. Stateful only in the orphan miss counts
 * (consecutive `reconcile` runs that saw an owned running sidecar without its instance) and the
 * one-run-at-a-time latch; everything else is re-read from the engine on every run.
 */
export function containerGc(deps: ContainerGcDeps): { gc: NonNullable<RuntimeOwnership['gc']>; misses(): ReadonlyMap<string, number> } {
  const docker = deps.docker ?? gcDocker;
  const misses = new Map<string, number>();
  let running = false;

  const resolver = deps.resolver;

  /** Still eligible for the reason the plan gave? Re-read by id (D-5: the check before any removal). */
  const revalidate = (res: ContainerResolver, item: GcPlanItem): { engine: EngineResource } | { kept: string } | { gone: true } => {
    const type = item.ref.split(':', 1)[0];
    const now = res.inspectOwned(item.ref);
    if (!now) {
      // Gone, or no longer owned: inspect without the ownership filter only to tell the two apart.
      const id = item.ref.slice((type ?? '').length + 1);
      const raw = deps.engine().inspect(type as EngineResource['type'], id);
      return raw ? { kept: 'no longer owned by this installation' } : { gone: true };
    }
    const e = now.engine;
    if (e.type === 'container') {
      const isRunning = RUNNING.has(e.state ?? '');
      if (item.reason === 'orphan-sidecar') return isRunning ? { engine: e } : { kept: 'no longer running: collected as exited on a later run' };
      return isRunning ? { kept: `${e.state} again` } : { engine: e };
    }
    if (e.type === 'network') {
      const live = new Set(res.discover().filter((r) => r.engine.type === 'container' && RUNNING.has(r.state ?? '')).map((r) => r.engine.id));
      return (e.members ?? []).some((m) => live.has(m)) ? { kept: 'has a running member again' } : { engine: e };
    }
    return { kept: `${e.type} resources are never collected` };
  };

  const remove = (e: EngineResource, item: GcPlanItem): void => {
    if (e.type === 'container') docker(item.reason === 'orphan-sidecar' ? ['rm', '-f', e.id] : ['rm', e.id]);
    else if (e.type === 'network') docker(['network', 'rm', e.id]);
    else throw new Error(`${e.type} is never collected`);
  };

  return {
    misses: () => misses,
    async gc(req: GcRunRequest): Promise<GcResult> {
      const res = resolver();
      const base = { runtime: 'container', systemId: res.systemId, cause: req.cause };
      if (running) {
        return { ...base, planId: '', guard: 'ok', items: [], refused: { code: 'runtime-gc-busy', message: 'another GC run of this runtime is in progress; nothing was deleted' } };
      }
      running = true;
      try {
        const found = res.discover();
        // A reconcile run counts the misses of orphan candidates; any candidate not seen again starts over.
        const orphans = res.orphanSidecars(req, found);
        if (req.cause === 'reconcile') {
          for (const ref of [...misses.keys()]) if (!orphans.includes(ref)) misses.delete(ref);
          for (const ref of orphans) misses.set(ref, (misses.get(ref) ?? 0) + 1);
        }
        const opts: GcPlanOptions = { misses, now: deps.now ? deps.now() : Date.now() };
        const plan = res.gcPlan(req, found, opts);
        if (plan.guard !== 'ok') {
          return { ...base, planId: plan.planId, guard: plan.guard, items: [], refused: { code: plan.guard === 'duplicate-identity' ? 'runtime-duplicate-identity' : plan.guard === 'scope-mismatch' ? 'runtime-scope-mismatch' : 'runtime-ownership-ambiguous', message: `the runtime is in ${plan.guard}: nothing is collected` } };
        }
        if (req.planId !== undefined && req.planId !== plan.planId) {
          return { ...base, planId: plan.planId, guard: plan.guard, items: [], refused: { code: 'runtime-gc-plan-changed', message: `the resources changed since plan ${req.planId}: preview again (aura runtime gc --dry-run)` } };
        }
        const items: GcResultItem[] = [];
        for (const item of plan.items) {
          const out = (result: GcResultItem['result'], detail?: string): GcResultItem => ({ ...item, classification: 'owned', cause: req.cause, result, ...(detail ? { detail } : {}) });
          const v = revalidate(res, item);
          if ('gone' in v) { items.push(out('gone')); misses.delete(item.ref); continue; }
          if ('kept' in v) { items.push(out('kept', v.kept)); continue; }
          try {
            remove(v.engine, item);
            items.push(out('deleted'));
            misses.delete(item.ref);
          } catch (err) {
            // Removed meanwhile by someone else: gone, not failed.
            const raw = deps.engine().inspect(v.engine.type, v.engine.id);
            items.push(raw ? out('failed', (err as Error).message.split('\n')[0]) : out('gone'));
          }
        }
        return { ...base, planId: plan.planId, guard: plan.guard, items };
      } finally {
        running = false;
      }
    },
  };
}
