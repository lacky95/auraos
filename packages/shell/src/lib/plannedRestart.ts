/**
 * Planned OS restart — save the desktop, then let the detached SelfUpdater
 * bounce (or update / rebuild) the master container. One flow for every
 * entry point: `aura restart os`, the About dialog, Settings → About.
 *
 *   1. `os:shuttingDown` → open shells flush layout / workspace writes
 *   2. apps' optional `onSaveState` hooks (bounded)
 *   3. desktop snapshot written and frozen (lib/desktopSession.ts) — the
 *      shutdown itself must not overwrite it
 *   4. one-shot flags for the next boot: skip the restore (restore: false),
 *      restart the Shell Daemon
 *   5. SelfUpdater.start({ mode }) — runs outside this container, so it
 *      outlives the shell it restarts (also a release activation or rollback,
 *      Phase 6 U: the drain before the kernel stops)
 * If step 5 cannot start, the freeze and the flags are undone.
 */
// Namespace import: the running shell may cache a core build without newer exports.
import * as core from '@aura/core';
import { rmSync } from 'node:fs';
import { defaultKv } from '@aura/kv-store';
import { flushAndFreeze, restoreSettingOn, RESTART_DAEMON_KEY, SKIP_KEY, unfreeze } from './desktopSession.js';

export type RestartMode = 'restart' | 'update' | 'rebuild' | 'release' | 'rollback' | 'to-normal';
export interface PlannedRestartOpts {
  mode?: RestartMode;
  /** `release` (Phase 6 U): the built release to switch to; D35 `when` for the Terminal. */
  releaseId?: string;
  /** `release`: the release line that is saved with the switch (`aura update`). */
  line?: string;
  when?: 'now' | 'next-start';
  /** `rollback`: also restore the data snapshot (Q35); the advisories a security rollback confirmed. */
  restoreData?: boolean;
  confirmInsecure?: string;
  /** `to-normal` (Developer → Normal): the first release's composition and its D94 build inputs (`update` and `rebuild` prepare their own). */
  composition?: 'desktop' | 'server';
  infra?: { file: string; dir: string };
  /** Bring the desktop (activities, workspaces, layouts) back after the restart (default true). */
  restore?: boolean;
  branch?: string;
  dryRun?: boolean;
}
export type PlannedRestartResult =
  | { ok: true; job: unknown; activities: number }
  | { ok: false; error: string; code?: string };

const GRACE_MS = 1_500;
const dataDir = () => process.env['AURA_DATA_DIR'] ?? '/data';

async function setFlags(restore: boolean): Promise<void> {
  const kv = defaultKv();
  try {
    if (!restore) await kv.set('os', SKIP_KEY, true); else await kv.del('os', SKIP_KEY);
    await kv.set('os', RESTART_DAEMON_KEY, true);
  } finally { await kv.close().catch(() => undefined); }
}
async function clearFlags(): Promise<void> {
  const kv = defaultKv();
  try { await kv.del('os', SKIP_KEY); await kv.del('os', RESTART_DAEMON_KEY); }
  finally { await kv.close().catch(() => undefined); }
}

/**
 * `update` and `rebuild` build images: with an infrastructure config (D94) their inputs are prepared first, before
 * the desktop is touched, and a config whose inputs can't be prepared refuses the run. The run dir (secret files)
 * is the updater's once it launched; until then every way out removes it.
 */
export async function plannedRestart(opts: PlannedRestartOpts = {}): Promise<PlannedRestartResult> {
  if (opts.dryRun || (opts.mode !== 'update' && opts.mode !== 'rebuild')) return restartWith(opts);
  let built: { file: string; dir: string } | null = null;
  let launched = false;
  try {
    const res = await restartWith(opts, async (updater) => (built = await updater.prepareBuild()));
    launched = res.ok;
    return res;
  } finally {
    if (built && !launched) rmSync((built as { dir: string }).dir, { recursive: true, force: true });
  }
}

async function restartWith(
  opts: PlannedRestartOpts, prepareBuild?: (updater: core.SelfUpdater) => Promise<{ file: string; dir: string } | null>,
): Promise<PlannedRestartResult> {
  const updater = new core.SelfUpdater(dataDir());
  const probed = updater.probe();
  if (!probed.ok) return { ok: false, error: probed.reason ?? 'restart is not available on this machine' };
  if (updater.isRunning()) return { ok: false, error: 'an update or restart is already running' };
  if (opts.dryRun) return { ok: true, job: null, activities: 0 };
  // An update can still be refused by its git checks — find out BEFORE the
  // shells are told to get ready and the desktop is frozen.
  if ((opts.mode ?? 'restart') === 'update') {
    const pf = updater.preflight(opts.branch ?? 'main') as { blockers?: string[] };
    if (pf.blockers?.length) return { ok: false, error: pf.blockers.join('; ') };
  }

  let infra: { file: string; dir: string } | null | undefined = opts.infra;
  if (prepareBuild) {
    try { infra = await prepareBuild(updater); }
    catch (err) {
      // Names refs and paths only (core infra/propagate.ts), never a value.
      const e = err as Error & { code?: string; fix?: string };
      return { ok: false, code: e.code ?? 'infra-inputs', error: `the infrastructure inputs of the build could not be prepared, nothing was changed: ${e.message}${e.fix ? ` (${e.fix})` : ''}` };
    }
  }

  const restore = opts.restore !== false;
  // The kernel's PRoot respawn comes back only when the desktop does (5b RS, M5): asked for and not switched off.
  core.announceShutdown({ restore: restore && await restoreSettingOn(), graceMs: GRACE_MS });
  await new Promise((r) => setTimeout(r, GRACE_MS));

  try {
    const mgr = core.getAppManager() as ReturnType<typeof core.getAppManager> & {
      collectActivityStates?: (timeoutMs?: number) => Promise<unknown>;
    };
    await mgr.collectActivityStates?.(2_000);
  } catch (err) {
    console.warn(`[planned-restart] onSaveState round failed: ${(err as Error).message}`);
  }

  let activities = 0;
  try {
    const snap = await flushAndFreeze();
    activities = snap.activities.length + snap.instances.filter((i) => i.view).length;
    await setFlags(restore);
  } catch (err) {
    unfreeze();
    return { ok: false, error: `could not save the desktop: ${(err as Error).message}` };
  }

  const res = updater.start({
    mode: opts.mode ?? 'restart', branch: opts.branch,
    ...(opts.releaseId ? { releaseId: opts.releaseId } : {}),
    ...(opts.line ? { line: opts.line } : {}),
    ...(opts.when ? { when: opts.when } : {}),
    ...(opts.restoreData ? { restoreData: true } : {}),
    ...(opts.confirmInsecure ? { confirmInsecure: opts.confirmInsecure } : {}),
    ...(opts.composition ? { composition: opts.composition } : {}),
    ...(infra !== undefined ? { infra } : {}),
    // D94 IC-6: the updater's compose download follows infra-public-fallback.
    publicFallback: await core.readInfraPolicy().then((p) => p.publicFallback, () => 'deny' as const),
    drained: true,
  });
  if (!res.ok) {
    unfreeze();
    await clearFlags().catch(() => undefined);
    return { ok: false, error: res.reason ?? 'the restart could not start', ...('code' in res && res.code ? { code: res.code } : {}) };
  }
  console.log(`[planned-restart] ${opts.mode ?? 'restart'}: saved ${activities} activities, restore=${restore}`);
  return { ok: true, job: res.job, activities };
}
