/**
 * The kernel's view of a release activation (Phase 6 stream U): the few reads
 * the shell and the updater need while a release job runs. The activation
 * itself is os/release/activate.mjs (dependency-free, run by the detached
 * updater from the running release's tree, and imported by the shell's
 * release routes for the preflight and the status); this file only reads the
 * same files, with the same rules:
 *
 *   aura/release/lock          held while a build or an activation runs: a
 *                              holder with a heartbeat younger than
 *                              RELEASE_LOCK_STALE_MS (= lock.mjs STALE_MS)
 *   aura/boot/writes-held      the release is verifying: the kernel boots
 *                              with `acceptingWrites: false` and the
 *                              middleware answers mutating calls 503
 *   aura/release/snapshots/    the data snapshot of the switch INTO a
 *                              release (a data restore takes only that one)
 *
 * `test/release-activate.test.mjs` compares the constants with the .mjs side.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { COMPLETE_MARKER, RELEASE_RECORD, RELEASE_ID_RE, layout } from './paths.js';

/** lock.mjs STALE_MS: a holder without a heartbeat for this long is gone (the updater container died). */
export const RELEASE_LOCK_STALE_MS = 5 * 60_000;

/** The holder of the `system` activation lock (lock.mjs / core release/lock.ts format, plus `heartbeatAt`). */
export interface ReleaseLockHolder {
  jobId: string;
  pid: number;
  host: string;
  start: string | null;
  at: number;
  by?: string;
  heartbeatAt?: number;
}

/** `aura/boot/writes-held` (activate.mjs `holdWrites`). */
export interface WritesHeldMarker {
  v: 1;
  jobId: string | null;
  from: string | null;
  to: string | null;
  snapshot: string | null;
  at: string | null;
  /** The marker exists but cannot be read: still held (fails closed). */
  unreadable?: true;
}

function readJson<T>(file: string): T | null {
  try { return JSON.parse(readFileSync(file, 'utf8')) as T; } catch { return null; }
}

/** The live holder of the system lock, or null (none, or its heartbeat is stale). */
export function systemLockHolder(dataDir: string, now: number = Date.now()): ReleaseLockHolder | null {
  const h = readJson<ReleaseLockHolder>(layout(dataDir).lock);
  if (!h || typeof h.jobId !== 'string') return null;
  return now - (h.heartbeatAt ?? h.at ?? 0) >= RELEASE_LOCK_STALE_MS ? null : h;
}

/** The writes-held marker, or null when the kernel accepts writes. An unreadable marker still holds. */
export function readWritesHeld(dataDir: string): WritesHeldMarker | null {
  const file = layout(dataDir).writesHeld;
  let text: string;
  try { text = readFileSync(file, 'utf8'); } catch { return null; }
  try { return JSON.parse(text) as WritesHeldMarker; } catch {
    return { v: 1, jobId: null, from: null, to: null, snapshot: null, at: null, unreadable: true };
  }
}

/**
 * The snapshot taken by the switch INTO `release` (its `toRelease`, and the
 * job that switched the pointer when known): the only one a rollback of that
 * release may restore (Q35: never data from across two updates).
 */
export function latestSnapshotInto(dataDir: string, release: string, jobId?: string | null): string | null {
  const dir = layout(dataDir).snapshots;
  let names: string[] = [];
  try { names = readdirSync(dir).filter((n) => !n.endsWith('.tmp')).sort().reverse(); } catch { return null; }
  for (const n of names) {
    const r = readJson<{ id?: string; toRelease?: string; jobId?: string }>(join(dir, n, 'snapshot.json'));
    if (r?.id !== n || r.toRelease !== release) continue;
    if (jobId && r.jobId !== jobId) continue;
    return n;
  }
  return null;
}

/**
 * After an automatic after-writes rollback (os/release/activate.mjs `bootGuard`, run by release-entry.sh): the
 * snapshot of that activation, which the owner may restore in place on `current` (Q35), or null. Only when the
 * newest release job is that rollback INTO `current`, nothing was switched since (no previous) and the snapshot was
 * taken from `current`: the same rule as activate.mjs `afterWritesRestore`.
 */
export function afterWritesRestoreSnapshot(dataDir: string, current: string, previous: string | null | undefined): string | null {
  if (previous) return null;
  const jobs = join(dataDir, 'aura', 'update');
  let last: string | undefined;
  try { last = readdirSync(jobs).filter((n) => n.endsWith('.json')).sort().pop(); } catch { return null; }
  const job = last ? readJson<{ afterWrites?: boolean; toRelease?: string; snapshot?: string | null }>(join(jobs, last)) : null;
  if (!job?.afterWrites || job.toRelease !== current || !job.snapshot) return null;
  const snap = readJson<{ id?: string; fromRelease?: string }>(join(layout(dataDir).snapshots, job.snapshot, 'snapshot.json'));
  return snap?.id === job.snapshot && snap.fromRelease === current ? job.snapshot : null;
}

// ── a service's code across a release switch (U step 9 before step 11) ──────

interface ReleaseRecordApps { id?: unknown; components?: { source?: Array<{ kind?: string; name?: string; tree?: string }> } }

/** A complete release's record (activate.mjs `readRelease`): null when it is missing, incomplete or not that release's. */
function readReleaseRecord(dataDir: string, id: string): ReleaseRecordApps | null {
  if (!RELEASE_ID_RE.test(id)) return null;
  const dir = layout(dataDir).release(id);
  try { readFileSync(join(dir, COMPLETE_MARKER)); } catch { return null; }
  const rec = readJson<ReleaseRecordApps>(join(dir, RELEASE_RECORD));
  return rec && rec.id === id ? rec : null;
}

/** os/release/activate.mjs `changedApps`, the same rule: app components whose source tree differs between two records (or that are new). */
export function changedApps(fromRec: ReleaseRecordApps | null, toRec: ReleaseRecordApps | null): string[] {
  const trees = (r: ReleaseRecordApps | null) => new Map((r?.components?.source ?? []).filter((c) => c.kind === 'app').map((c) => [c.name, c.tree]));
  const a = trees(fromRec);
  return [...trees(toRec)].filter(([name, tree]) => a.get(name) !== tree).map(([name]) => name as string);
}

/**
 * Whether `appId`'s code differs between releases `from` and `to`. A record that cannot be read answers true
 * (fail closed: the service is started again on `to`, never kept on code nobody can compare).
 */
export function appChangedBetween(dataDir: string, from: string, to: string, appId: string): boolean {
  if (from === to) return false;
  const a = readReleaseRecord(dataDir, from);
  const b = readReleaseRecord(dataDir, to);
  if (!a || !b) return true;
  return changedApps(a, b).includes(appId) || changedApps(b, a).includes(appId);
}

/**
 * The manifest `version` of system app `appId` in release `id` (its read-only tree: apps/<appId>/app.manifest.json),
 * null when the release is not complete on disk or the manifest has none. U step 11: the version an adopted survivor
 * on that release's code runs, compared with the new release's to decide on onUpdate.
 */
export function releaseAppVersion(dataDir: string, id: string, appId: string): string | null {
  if (!RELEASE_ID_RE.test(id) || !/^[a-z0-9][a-z0-9._-]*$/i.test(appId)) return null;
  const dir = layout(dataDir).release(id);
  try { readFileSync(join(dir, COMPLETE_MARKER)); } catch { return null; }
  const v = readJson<{ version?: unknown }>(join(dir, 'apps', appId, 'app.manifest.json'))?.version;
  return typeof v === 'string' && v ? v : null;
}

/**
 * The release a survivor without an `aura.release` label (spawned before the label existed) last ran: the one an
 * activation held INTO `running` switched from (writes-held `{ from, to: running }`); null otherwise (unknown: kept).
 * A best guess for the transition only: an unlabelled survivor whose earlier step-11 switch never happened still
 * runs an older release's code than `from`, so a change between those two alone is missed (shrinks as the label spreads).
 */
export function heldActivationFrom(dataDir: string, running: string): string | null {
  const held = readWritesHeld(dataDir);
  // Developer -> Normal (`from: 'developer'`): the D80 boot pass replaces the survivors with Developer mounts.
  return held && !held.unreadable && held.to === running && held.from && held.from !== running && held.from !== 'developer' ? held.from : null;
}
