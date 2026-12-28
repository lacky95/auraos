// Release GC (Phase 6 stream B; Q34, Q35, D7): what stays on the data volume
// after a build or a switch. Keeps `current` and `previous` (pointer.json) plus
// what the caller names (the new release until U activates it), and removes:
//   - every other release (and its images, unless a kept release uses them) that no container
//     mounts: apps outlive a switch on the release they started from, and removing it takes their
//     code and working directory away (run 20261228-200353-vm5). A release in use goes with the
//     next GC after those apps restarted. Docker does not answer completely: no release goes;
//     nor without a pointer that names releases on disk (pointerProblem), and then no snapshot either;
//   - staging leftovers and per-job file dirs of other jobs;
//   - data snapshots (aura/release/snapshots/<fromId>-<ts>/, stream U) whose
//     record names a release that is no longer kept: the one kept snapshot is
//     the switch previous → current, the only one a data restore may use
//     (U refuses older ones). A snapshot dir without a readable record is left
//     alone and reported (`unknown`): only U knows whether it is a leftover;
//   - unreferenced pnpm store content (`pnpm store prune`), at most every
//     STORE_PRUNE_INTERVAL_MS, after the releases are gone (their hardlinks
//     keep what a kept release uses). It runs in a throwaway container of the
//     current release's shell image (--network none, the store mount only).
// Call it under the `system` activation lock only: the builder's own job, or
// U's switch job through `builder.mjs gc --held-by <job>` (the lock stays U's).
// Dependency-free.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonDurable } from './durable.mjs';
import { inspectAllContainers } from '../infra/render.mjs';
import { throwawayArgs, volumeSubpath } from './container.mjs';
import { COMPLETE_MARKER, RELEASE_RECORD, STAGING_PREFIX, layout } from './layout.mjs';
import { RELEASE_BUILD_LIMITS } from './limits.mjs';
import { readJson, removeTree, run } from './proc.mjs';

/** The store's own prune record, inside the store dir (not a layout path: it belongs to the store). */
export const STORE_PRUNE_STAMP = '.aura-prune.json';
/** Owner cadence (phase6-plan §5 B step 9): monthly. */
export const STORE_PRUNE_INTERVAL_MS = 30 * 24 * 60 * 60_000;
export const SNAPSHOT_RECORD = 'snapshot.json';
/** gc's `pruneStore`: `auto` = when due, `now` = always, `never` = skip. */
export const PRUNE_MODES = Object.freeze(['auto', 'now', 'never']);

export const readPointer = (dataRoot) => readJson(layout(dataRoot).pointer);

/** Releases on disk: [{ id, complete, record }] (staging dirs excluded). */
export function listReleases(dataRoot) {
  const L = layout(dataRoot);
  if (!existsSync(L.releases)) return [];
  return readdirSync(L.releases).filter((n) => !n.startsWith('.')).sort().map((id) => ({
    id,
    complete: existsSync(join(L.releases, id, COMPLETE_MARKER)),
    record: readJson(join(L.releases, id, RELEASE_RECORD)),
  }));
}

/**
 * Why the pointer can't say what to keep, or null: it is missing or unreadable, or names a release that is not on disk.
 * The GC then removes no release and no snapshot (the shell mounts `releases/` as a whole, so no mount names the one it
 * runs from). A fresh installation is not affected: it has no older release to remove.
 */
export function pointerProblem(dataRoot, releases = listReleases(dataRoot)) {
  const file = layout(dataRoot).pointer;
  const ptr = readPointer(dataRoot);
  if (typeof ptr?.current !== 'string' || !ptr.current) return `pointer.json ${existsSync(file) ? 'is not readable' : 'is missing'}`;
  const gone = [ptr.current, ptr.previous].filter((id) => id && !releases.some((r) => r.id === id));
  return gone.length ? `pointer.json names ${gone.join(' and ')}, which is not on disk` : null;
}

/** The kept set: current, previous and `keep`. */
export function keptReleases(dataRoot, keep = []) {
  const ptr = readPointer(dataRoot);
  return new Set([ptr?.current, ptr?.previous, ...keep].filter(Boolean));
}

// The whole question's budget (the GC holds the activation lock; its heartbeat goes stale after 5 min).
const IN_USE_BUDGET_MS = 30_000;
/** A release as a mount names it: a volume subpath (`releases/<id>/apps/x`), a bind or a mountinfo root (`…/_data/releases/<id>/…`). */
const RELEASE_REF = /(?:^|\/)releases\/([0-9A-Za-z][0-9A-Za-z.+_-]*)/g;

/**
 * Which of `ids` something still mounts: Map release id -> the names that hold it; null when that can't be told
 * completely (the caller then removes none). Read from the mounts, never from a label: every container in any state (a
 * stopped one may start again) that mounts a release out of `dataVolume`, which only this installation has (null: any
 * volume), and the binds an app got while it ran (`aura mount`, `aura dev status`), which Docker does not list: they
 * appear in the mount table of whoever mounts the data volume, as this program does.
 */
export function releasesInUse({ ids, dataRoot, dataVolume = null, docker = 'docker', budgetMs = IN_USE_BUDGET_MS, mountinfo = '/proc/self/mountinfo' }) {
  const wanted = new Set(ids);
  const out = new Map();
  const hold = (text, by) => {
    for (const [, id] of String(text ?? '').matchAll(RELEASE_REF)) if (wanted.has(id)) out.set(id, (out.get(id) ?? new Set()).add(by));
  };
  try {
    const list = inspectAllContainers({ docker, deadline: Date.now() + budgetMs });
    if (!list) return null;
    for (const c of list) {
      if (!c?.HostConfig || !Array.isArray(c.Mounts)) return null; // not a container's inspect: unknown
      const by = String(c.Name ?? c.Id ?? 'a container').replace(/^\//, '');
      const foreign = (type, volume) => type === 'volume' && dataVolume && volume && volume !== dataVolume;
      for (const m of c.HostConfig.Mounts ?? []) if (!foreign(m?.Type, m?.Source)) { hold(m?.VolumeOptions?.Subpath, by); hold(m?.Source, by); }
      for (const b of c.HostConfig.Binds ?? []) hold(b, by);
      for (const m of c.Mounts) if (!foreign(m?.Type, m?.Name)) hold(m?.Source, by);
    }
    // mountinfo: field 4 = the path inside the filesystem, field 5 = where it is mounted (<data>/aura/mounts/<instance>/<app>).
    for (const l of readFileSync(mountinfo, 'utf8').split('\n')) {
      const [, , , root, point] = l.split(' ');
      if (point?.startsWith(`${dataRoot}/`)) hold(root, `the mount ${point.slice(dataRoot.length + 1)}`);
    }
    return new Map([...out].map(([id, by]) => [id, [...by].sort()]));
  } catch {
    return null;
  }
}

/** The one line a job shows about a GC: what went, what stayed and why. */
export function gcSummary({ removed, inUse, unknown, problem = null }) {
  const names = (l) => (l.length > 3 ? `${l.slice(0, 3).join(', ')} and ${l.length - 3} more` : l.join(', '));
  return [
    removed.length ? `removed ${removed.join(', ')}` : 'nothing to remove',
    ...inUse.map((u) => `kept ${u.release}: still used by ${names(u.by)}; it goes with the next cleanup after a restart of these apps`),
    ...(problem ? [`${unknown.length ? `kept ${unknown.join(', ')}: ` : ''}${problem}, so no release and no snapshot was removed (aura release status shows the current release)`]
      : unknown.length ? [`kept ${unknown.join(', ')}: Docker did not say completely which releases running apps use, so no release was removed`] : []),
  ].join('; ');
}

/**
 * Removes the snapshots of switches between releases that are not both kept.
 * Resolves { removed, kept, unknown } (directory names).
 */
export function gcSnapshots({ dataRoot, kept, log = () => {} }) {
  const L = layout(dataRoot);
  const out = { removed: [], kept: [], unknown: [] };
  if (!existsSync(L.snapshots)) return out;
  for (const n of readdirSync(L.snapshots).sort()) {
    const rec = readJson(join(L.snapshots, n, SNAPSHOT_RECORD));
    if (!rec || typeof rec.fromRelease !== 'string' || typeof rec.toRelease !== 'string') {
      out.unknown.push(n);
      log(`gc: snapshot ${n} has no readable record: left for the updater`);
      continue;
    }
    if (kept.has(rec.fromRelease) && kept.has(rec.toRelease)) { out.kept.push(n); continue; }
    removeTree(join(L.snapshots, n));
    out.removed.push(n);
    log(`gc: removed snapshot ${n} (${rec.fromRelease} → ${rec.toRelease})`);
  }
  return out;
}

/** { due, last } for the monthly store prune (no record yet: not due, the clock starts now). */
export function storePruneDue(dataRoot, now = Date.now()) {
  const rec = readJson(join(layout(dataRoot).pnpmStore, STORE_PRUNE_STAMP));
  const last = typeof rec?.at === 'string' ? Date.parse(rec.at) : NaN;
  if (Number.isNaN(last)) return { due: false, last: null, first: true };
  return { due: now - last >= STORE_PRUNE_INTERVAL_MS, last: rec.at, first: false };
}

const writeStamp = (dataRoot, at, extra = {}) =>
  writeJsonDurable(join(layout(dataRoot).pnpmStore, STORE_PRUNE_STAMP), { v: 1, at: new Date(at).toISOString(), ...extra });

/**
 * `pnpm store prune` on the shared store, in a throwaway container of `image`
 * (--network none, only the store mounted). Resolves { pruned, detail }; never throws
 * for a failed prune (the store is only bigger than needed).
 */
export async function pruneStore({ dataRoot, dataVolume, dataSubpath, image, jobId, docker = 'docker', limits, now = Date.now(), log = () => {} }) {
  const L = layout(dataRoot);
  if (!existsSync(L.pnpmStore)) return { pruned: false, detail: 'no store' };
  if (!image) return { pruned: false, detail: 'no current release image to run pnpm in' };
  if (!dataVolume) return { pruned: false, detail: 'no data volume given' };
  const name = `aura-release-prune-${String(jobId ?? now).toLowerCase()}`;
  const args = throwawayArgs({
    name, image, network: 'none', limits: limits ?? RELEASE_BUILD_LIMITS, workdir: '/pnpm-store',
    mounts: [{ type: 'volume', source: dataVolume, target: '/pnpm-store', subpath: volumeSubpath(dataRoot, dataSubpath, L.pnpmStore) }],
    env: { HOME: '/tmp', COREPACK_ENABLE_DOWNLOAD_PROMPT: '0' }, entrypoint: 'pnpm',
  });
  const r = await run(docker, [...args, 'store', 'prune', '--store-dir', '/pnpm-store'], { timeoutMs: 30 * 60_000, name });
  if (r.code) {
    const detail = `pnpm store prune failed (exit ${r.code}): ${r.out.trim().split('\n').slice(-3).join(' / ')}`;
    log(`gc: ${detail}`);
    return { pruned: false, detail };
  }
  writeStamp(dataRoot, now, { image });
  log('gc: pnpm store pruned');
  return { pruned: true, detail: `pruned with ${image}` };
}

/**
 * Removes every release that is not current, previous, in `keep` or in use (releasesInUse), every
 * staging dir but `activeJob`'s, leftover per-job dirs, the snapshots of
 * removed releases, and (pruneStore) unreferenced store content. Images of
 * removed releases go too unless a kept release uses them (a running image
 * refuses removal; that is fine).
 * No start can race with this: a new workload mounts the release its kernel runs from, which is current (or previous,
 * while a switch is under way), both kept, and only the holder of the activation lock moves them. A mount of another
 * release can only belong to a container that exists already, and the question covers those in every state.
 * Resolves { removed, images, kept, inUse: [{ release, by }], unknown: [ids kept because Docker or the pointer did not say],
 * snapshots, store, summary }.
 */
export async function gc({
  dataRoot, keep = [], activeJob = null, docker = 'docker', log = () => {},
  dataVolume = null, dataSubpath, pruneStore: prune = 'auto', limits, now = Date.now(), mountinfo,
}) {
  if (!PRUNE_MODES.includes(prune)) throw new Error(`pruneStore must be one of ${PRUNE_MODES.join('|')}`);
  const L = layout(dataRoot);
  const kept = keptReleases(dataRoot, keep);
  const releases = listReleases(dataRoot);
  const old = releases.filter((r) => !kept.has(r.id)).map((r) => r.id);
  const noPointer = pointerProblem(dataRoot, releases);
  const used = noPointer ? null : old.length ? releasesInUse({ ids: old, dataRoot, dataVolume, docker, mountinfo }) : new Map();
  const inUse = used ? [...used].map(([release, by]) => ({ release, by })) : [];
  const unknown = used ? [] : old;
  const stays = (id) => kept.has(id) || !used || used.has(id);
  const removed = [];
  const imagesInUse = new Set();
  const imagesOfRemoved = new Set();
  for (const r of releases) {
    const imgs = [r.record?.images?.shell, r.record?.images?.base].filter(Boolean);
    if (stays(r.id)) { imgs.forEach((i) => imagesInUse.add(i)); continue; }
    imgs.forEach((i) => imagesOfRemoved.add(i));
    removeTree(join(L.releases, r.id));
    removed.push(r.id);
    log(`gc: removed release ${r.id}`);
  }
  if (existsSync(L.releases)) {
    for (const n of readdirSync(L.releases)) {
      if (!n.startsWith(STAGING_PREFIX) || n === `${STAGING_PREFIX}${activeJob}`) continue;
      removeTree(join(L.releases, n));
      removed.push(n);
      log(`gc: removed stale staging ${n}`);
    }
  }
  if (existsSync(L.jobs)) {
    for (const n of readdirSync(L.jobs)) {
      if (n.endsWith('.d') && n !== `${activeJob}.d`) removeTree(join(L.jobs, n));
    }
  }
  const allSnapshots = existsSync(L.snapshots) ? readdirSync(L.snapshots).sort() : [];
  const snapshots = noPointer ? { removed: [], kept: allSnapshots, unknown: [] } : gcSnapshots({ dataRoot, kept, log });
  const images = [];
  for (const img of imagesOfRemoved) {
    if (imagesInUse.has(img)) continue;
    const r = await run(docker, ['image', 'rm', img]);
    if (r.code === 0) images.push(img);
  }
  let store = { pruned: false, detail: 'skipped' };
  if (prune !== 'never') {
    const due = storePruneDue(dataRoot, now);
    if (prune === 'now' || due.due) {
      const ptr = readPointer(dataRoot);
      const image = ptr?.current ? readJson(join(L.releases, ptr.current, RELEASE_RECORD))?.images?.shell : null;
      store = await pruneStore({ dataRoot, dataVolume, dataSubpath, image, jobId: activeJob, docker, limits, now, log });
    } else if (due.first && existsSync(L.pnpmStore)) {
      writeStamp(dataRoot, now, { first: true });
      store = { pruned: false, detail: 'first GC: the monthly prune clock starts now' };
    } else {
      store = { pruned: false, detail: `not due (last ${due.last ?? 'never'})` };
    }
  }
  const problem = old.length || allSnapshots.length ? noPointer : null;
  const summary = gcSummary({ removed, inUse, unknown, problem });
  if (inUse.length || unknown.length || problem) log(`gc: ${summary}`);
  return { removed, images, kept: [...kept], inUse, unknown, snapshots, store, summary };
}
