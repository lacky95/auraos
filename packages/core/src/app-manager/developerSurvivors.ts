/**
 * D80 Option A (owner decision 2026-12-07): leaving the Developer layout.
 *
 * Workloads outlive the shell (D77): after a switch Developer -> Normal (the shell recreated from a release), the
 * containers the checkout layout spawned are adopted with their old mounts: the host checkout, and a system app's
 * source writable (`apps/<id>`). In the Normal layout no such mount may survive. Each survivor that carries one
 * (systemTreeArgs.ts `developerLayoutMounts`) is restarted through the regular lifecycle: a stop with reason
 * `restart` (the app's onPause/onStop/onDestroy; its declared mounts and kept sidecars stay, its data is never
 * touched), then a start, which mounts the release read-only. Fail closed:
 *
 *   - a stop that fails is a force-kill; a workload still listed with a Developer mount afterwards is `unsafe`;
 *   - a start that fails is tried once more after the concurrent pass; failing again leaves the app stopped
 *     (`incomplete`): no Developer mount, but not a success;
 *   - survivors that could not be listed are `unknown`, never `safe`.
 *
 * The switch reports success only on `safe` (the updater's to-normal gate reads `status.json.developerSurvivors`
 * and also inspects every container itself).
 */
import type { AppManifest } from '../types/manifest.js';
import type { RuntimeSurvivor } from '../runtimes/ari.js';
import type { DeveloperSurvivorReport, ModeSwitchScope, ModeSwitchScopeEntry, SwitchBuildRefusal } from './lifecycle-types.js';
import { buildFailureReason, type ServeState } from '../builds/index.js';

/** A survivor adopted with Developer-layout mounts. */
export interface DeveloperSurvivor {
  instanceId: string;
  appId: string;
  owner?: string;
  inPool: boolean;
  preview: boolean;
  mounts: Array<{ target: string; writable: boolean }>;
}

/** What the replacement calls: the lifecycle's own stop, force-kill and start, and the runtimes' survivor lists. */
export interface DeveloperSurvivorPorts {
  stop(instanceId: string): Promise<void>;
  forceKill(instanceId: string): void;
  start(appId: string, owner: string | undefined): Promise<string>;
  manifest(appId: string): AppManifest | undefined;
  isEnabled(appId: string): boolean;
  /** Every runtime's survivors now (the verification); null when a scan failed. */
  listAll(): Promise<RuntimeSurvivor[] | null>;
  /** The mounts of a listed workload that must not survive (default: every Developer-layout mount, the release layout). */
  offending?(s: RuntimeSurvivor): Array<{ target: string; writable: boolean }>;
  /** A survivor was replaced (the respawn mapping: desktop restore, `app:respawned`). */
  replaced?(from: string, to: string | null, appId: string): void;
  /**
   * True only for the boot pass: init starts every service and autoStart app right after it
   * (ServiceSupervisor.startServices), so those are only stopped here. Any other pass (the runtime switch-off in a
   * checkout install, a late adoption pass after init) has no start following: they are started again here, or the
   * switch would leave e.g. com.aura.registry down (B2.3 gate, run 20261208-233516-vm3). Default false.
   */
  kernelStartsServices?: boolean;
  log?(line: string): void;
}

const CONCURRENCY = 4;

/** Why a stopped survivor is not started again here (null: it is). */
function notRestartedWhy(s: DeveloperSurvivor, m: AppManifest | undefined, enabled: boolean, kernelStartsServices: boolean): string | null {
  if (!m) return 'the app is no longer installed';
  if (s.inPool) return 'an idle pool member: the pool refills with a fresh one';
  if (s.preview) return 'a preview: start it again from its workspace (aura dev patch preview)';
  if (kernelStartsServices && (m.componentType === 'service' || m.autoStart)) return 'a service or autoStart app: started again with the services at boot';
  if (!enabled) return 'the app is disabled';
  return null;
}

/** Restart `todo` through the lifecycle, then verify that nothing listed keeps a Developer mount. Never throws. */
export async function replaceDeveloperSurvivors(
  todo: readonly DeveloperSurvivor[], ports: DeveloperSurvivorPorts, release: string | null, now = () => new Date().toISOString(),
): Promise<DeveloperSurvivorReport> {
  const report: DeveloperSurvivorReport = { v: 1, at: now(), release, state: 'safe', restarted: [], stopped: [], failed: [] };
  const log = ports.log ?? ((l: string) => console.log(l));
  // A start that fails in the concurrent pass is tried once more, alone, after it (run 20261208-123031-vm3: at boot,
  // four restarts at once timed out a lifecycle call and an astro-dev app's token check; both apps started fine
  // later). Still fail closed: a second failure is reported, and the verification below decides either way.
  const retry: Array<{ s: DeveloperSurvivor; error: string }> = [];
  const one = async (s: DeveloperSurvivor): Promise<void> => {
    let to: string | null = null;
    let settled = true;
    try {
      try { await ports.stop(s.instanceId); }
      catch (err) {
        log(`[AppManager] D80: stopping ${s.instanceId} failed (${(err as Error).message}); killing it`);
        try { ports.forceKill(s.instanceId); } catch { /* the verification below decides */ }
      }
      const m = ports.manifest(s.appId);
      const why = notRestartedWhy(s, m, ports.isEnabled(s.appId), ports.kernelStartsServices === true);
      if (why) { report.stopped.push({ instanceId: s.instanceId, appId: s.appId, why }); return; }
      try {
        to = await ports.start(s.appId, s.owner);
        report.restarted.push({ from: s.instanceId, to, appId: s.appId });
      } catch (err) {
        retry.push({ s, error: (err as Error).message });
        settled = false;
      }
    } finally {
      if (settled) ports.replaced?.(s.instanceId, to, s.appId);
    }
  };
  const queue = [...todo];
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
    for (let s = queue.shift(); s; s = queue.shift()) await one(s);
  }));
  for (const { s, error } of retry) {
    log(`[AppManager] D80: starting ${s.appId} (for ${s.instanceId}) failed (${error}); trying once more`);
    let to: string | null = null;
    try {
      to = await ports.start(s.appId, s.owner);
      report.restarted.push({ from: s.instanceId, to, appId: s.appId });
    } catch (err) {
      report.failed.push({ instanceId: s.instanceId, appId: s.appId, error: `the restart failed: ${(err as Error).message}`, running: false });
    } finally {
      ports.replaced?.(s.instanceId, to, s.appId);
    }
  }

  // The verification: what the runtimes list now, never what this pass believes it did.
  let now2: RuntimeSurvivor[] | null = null;
  try { now2 = await ports.listAll(); } catch { now2 = null; }
  if (!now2) report.state = 'unknown';
  else {
    for (const s of now2) {
      const bad = ports.offending ? ports.offending(s) : (s.developerMounts ?? []);
      if (!bad.length) continue;
      report.failed.push({ instanceId: s.instanceId, appId: s.appId, error: `still runs with Developer mounts (${bad.map((d) => `${d.target}${d.writable ? ' rw' : ''}`).join(', ')})`, running: true });
    }
    report.state = report.failed.some((f) => f.running) ? 'unsafe' : report.failed.length ? 'incomplete' : 'safe';
  }
  if (report.state !== 'safe') report.error = errorOf(report);
  for (const r of report.restarted) log(`[AppManager] D80: ${r.from} restarted as ${r.to} with the release mounts (${r.appId})`);
  for (const f of report.failed) log(`[AppManager] D80: ${f.instanceId} (${f.appId}): ${f.error}`);
  return report;
}

/** The D105 body of a report that is not safe: what is wrong, and the one next step. */
function errorOf(r: DeveloperSurvivorReport): NonNullable<DeveloperSurvivorReport['error']> {
  if (r.state === 'unknown') {
    return {
      error: 'mode-switch-unverified', category: 'unavailable',
      message: 'The switch to Normal mode is not verified: the running workloads could not be listed, so it is unknown whether one still has the Developer checkout mounted.',
      hint: 'Check the container runtime (aura status), then restart AuraOS (aura restart os); the switch is verified again at boot.',
    };
  }
  const running = r.failed.filter((f) => f.running);
  const ids = (running.length ? running : r.failed).map((f) => f.instanceId);
  if (running.length) {
    return {
      error: 'mode-switch-unsafe', category: 'restart-required',
      message: `The switch to Normal mode is not complete: ${ids.join(', ')} still run${ids.length === 1 ? 's' : ''} with the Developer checkout mounted.`,
      hint: `Restart ${ids.length === 1 ? 'it' : 'them'} through the lifecycle (aura restart inst ${ids[0]}), or stop ${ids.length === 1 ? 'it' : 'them'} (aura stop inst ${ids[0]}).`,
    };
  }
  return {
    error: 'mode-switch-restart-failed', category: 'restart-required',
    message: `The switch to Normal mode stopped ${ids.join(', ')} but could not start ${ids.length === 1 ? 'it' : 'them'} again: no Developer mount is left, ${ids.length === 1 ? 'that app is' : 'those apps are'} stopped.`,
    hint: `Start ${ids.length === 1 ? 'it' : 'them'} again (aura start app ${r.failed[0]!.appId}); aura logs inst shows why the start failed.`,
  };
}

/** What the switch-off's build preflight calls: the build service through the lifecycle (the same builder as Update/Rebuild). */
export interface SwitchBuildPorts {
  manifest(appId: string): AppManifest | undefined;
  isEnabled(appId: string): boolean;
  /** The app's code is part of the system tree: read-only outside Developer Mode (ContainerRunner `appCodeReadOnly`). */
  systemCode(appId: string): boolean;
  serveState(appId: string): ServeState | null;
  /** BuildService.buildApp: the throwaway builder, the build stamp (appFingerprint); a current build is not rebuilt. */
  build(appId: string): Promise<{ ok: boolean; built: boolean; skipped?: string; output?: string; state: ServeState | null }>;
  log?(line: string): void;
}

/**
 * D80/D57 Option A, before the switch-off restarts anything: every system app the switch restarts runs with its code
 * read-only in Normal mode, and an Astro app without a build that matches its sources starts as a dev server, which
 * writes into its own dir (`.astro/`, the vite cache) and cannot start read-only. A fresh checkout has no builds (the
 * build pass runs after Update/Rebuild only), so those apps are built here first, with the regular build
 * (BuildService.buildApp: same builder, same stamp; a current build costs nothing). An app that still has no current
 * build afterwards refuses the switch with `mode-switch-needs-build`: nothing has been restarted or switched yet.
 */
export async function ensureSwitchBuilds(
  todo: readonly DeveloperSurvivor[], ports: SwitchBuildPorts,
): Promise<{ built: string[]; refusal: SwitchBuildRefusal | null }> {
  const log = ports.log ?? ((l: string) => console.log(l));
  const need: string[] = [];
  for (const s of todo) {
    if (need.includes(s.appId)) continue;
    if (notRestartedWhy(s, ports.manifest(s.appId), ports.isEnabled(s.appId), false)) continue;
    if (!ports.systemCode(s.appId)) continue;
    const st = ports.serveState(s.appId);
    // own-entrypoint: the app starts itself (no dev server); prod: its build is current.
    if (!st || st.mode === 'prod' || st.reason === 'own-entrypoint') continue;
    need.push(s.appId);
  }
  const built: string[] = [];
  const failed: Array<{ appId: string; reason: string }> = [];
  for (const appId of need) {
    log(`[AppManager] D80: ${appId} restarts with read-only code and has no current build: building it first`);
    try {
      const r = await ports.build(appId);
      const after = r.state ?? ports.serveState(appId);
      if (r.ok && after?.mode === 'prod') { if (r.built) built.push(appId); continue; }
      failed.push({ appId, reason: r.ok ? `no build it can serve (${r.skipped ?? after?.reason ?? 'unknown'})` : `the build failed: ${buildFailureReason(r)}` });
    } catch (err) {
      failed.push({ appId, reason: `the build failed: ${(err as Error).message}` });
    }
  }
  if (!failed.length) return { built, refusal: null };
  const ids = failed.map((f) => f.appId);
  for (const f of failed) log(`[AppManager] D80: ${f.appId}: ${f.reason}`);
  return {
    built,
    refusal: {
      error: 'mode-switch-needs-build', category: 'provisioning-failed', apps: failed,
      message: `Developer Mode is not turned off: ${ids.join(', ')} would restart with read-only code but ${ids.length === 1 ? 'has' : 'have'} no current build (${failed.map((f) => `${f.appId}: ${f.reason}`).join('; ')}). Nothing was restarted.`,
      hint: `Build ${ids.length === 1 ? 'it' : 'them'} (aura build app ${ids[0]}, or aura dev rebuild), fix what the build output names, then turn Developer Mode off again.`,
    },
  };
}

/**
 * The scope of a switch Developer -> Normal, from the real state: every running workload that carries a
 * Developer-layout mount (restarted by the lifecycle after the switch), and every one that runs in the kernel's
 * process space (it restarts with the kernel). Idle pool members are left out (nobody uses them).
 */
export function restartScope(
  instances: Iterable<{ instanceId: string; appId: string; owner?: string; inPool?: boolean; preview?: unknown; sandbox?: string }>,
  listed: ReadonlyMap<string, RuntimeSurvivor> | null,
  o: { survives(sandbox: string | undefined): boolean; manifest(appId: string): AppManifest | undefined; isSession(appId: string): boolean },
): ModeSwitchScope {
  const entries: ModeSwitchScopeEntry[] = [];
  for (const i of instances) {
    if (i.inPool) continue;
    const s = listed?.get(i.instanceId);
    const survives = o.survives(i.sandbox);
    const reason: ModeSwitchScopeEntry['reason'] | null = s?.developerMounts?.length ? 'developer-mounts' : !survives ? 'kernel-restart' : null;
    if (!reason) continue;
    const m = o.manifest(i.appId);
    const kind: ModeSwitchScopeEntry['kind'] = i.preview ? 'preview' : o.isSession(i.appId) ? 'session' : m?.componentType === 'service' ? 'service' : 'app';
    entries.push({
      instanceId: i.instanceId, appId: i.appId, ...(i.owner ? { owner: i.owner } : {}), kind, reason,
      writable: !!s?.developerMounts?.some((d) => d.writable),
    });
  }
  entries.sort((a, b) => a.appId.localeCompare(b.appId) || a.instanceId.localeCompare(b.instanceId));
  return { complete: listed !== null, entries };
}
