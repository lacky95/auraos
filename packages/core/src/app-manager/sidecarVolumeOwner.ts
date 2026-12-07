/**
 * D19 (owner decision 2026-12-07, Option A, D57): the ownership handover of
 * an OS sidecar's OWN volume subdirectories to the uid the sidecar runs as.
 *
 * The kernel creates a sidecar's volume subpaths as root (`mkdirSync`, 755)
 * and an earlier image or profile may have left them owned by another uid
 * (e.g. `700 1000:1000` from the default open-terminal image). A sidecar that
 * runs as a non-root uid then can't use, or even stat into, its own data.
 * Before the sidecar is created the kernel hands those directories to its
 * runtime uid, narrowly:
 *
 *   - only `<appData>/.sidecars/<owner>/<volume>` of THIS instance's app
 *     (`resolveSidecarSpec`'s layout): never an App Home, a Private Home,
 *     another app's data or a path outside the app's data area;
 *   - every path component is opened `O_DIRECTORY | O_NOFOLLOW` from the data
 *     root: a symlink anywhere on the way refuses; the walk itself
 *     (identity/appOwnership.ts `chownTree`) never follows a symlink, stays
 *     on one filesystem and skips files with more than one link;
 *   - only entries owned by root (the kernel's own mkdir, the runtime's
 *     mountpoint stubs) or by the volume's previous runtime uid change
 *     (`onlyFrom`); every other owner is left alone;
 *   - only a home sidecar (`home: app | owner-environment`): it runs as the
 *     instance's kernel identity (`sidecarIdentityArgs`), which is the target;
 *     a sidecar without a home keeps its image user and its volumes exactly
 *     as before (G-B, Beta); a root identity gets no handover;
 *   - a user identity (a Private Home instance) takes over only volumes in
 *     its own user's scope; a previous uid that may belong to another user or
 *     app refuses (fail closed: nothing is changed, the sidecar is not
 *     created).
 * No capability, privilege or mount option changes: the sidecar keeps
 * `--cap-drop ALL` and no-new-privileges exactly as before.
 */
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { chownTreeAt } from '../identity/index.js';
import { linuxIdRangeOf, type LinuxIdRange } from '../identity/types.js';
import type { AuraErrorBody } from '../errors/contracts.js';
import { SpecError } from './sidecar-spec.js';

const DIR_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const SEG_RE = /^[A-Za-z0-9][A-Za-z0-9._@+-]{0,199}$/;

/** Who the sidecar runs as: the instance's kernel identity (non-root). */
export interface VolumeOwnerTarget {
  uid: number;
  gid: number;
  range: LinuxIdRange | 'root';
  /** The user of a user identity (`owner`/`user` range: a Private Home instance). */
  userId?: string;
}

export interface VolumeOwnerRecord { subpath: string; appId: string; uid: number; gid: number }

export interface VolumeHandoverRequest {
  /** The data root the subpaths are relative to (the sidecar runtime's `dataDir`). */
  dataDir: string;
  /** `<…>/apps/<appId>` relative to `dataDir`: the app's own data area. */
  appDataSubpath: string;
  appId: string;
  template: string;
  /** The sidecar's volumes as resolved (`ResolvedSidecarSpec.volumes`); legacy per-app volumes (no subpath) are skipped. */
  volumes: ReadonlyArray<{ name: string; subpath?: string }>;
  target: VolumeOwnerTarget;
  /** Kernel-private records of a volume's last handover (never inside a volume or the app's tree). */
  recordDir: string;
}

export interface VolumeHandoverResult {
  /** Per volume: what happened. */
  volumes: Array<{ name: string; subpath: string; changed: number; from: number[]; skipped: string[]; unchanged?: true }>;
}

/** The refusal (D105 shape): nothing was changed and the sidecar is not created. */
export class SidecarVolumeOwnerError extends SpecError {
  override readonly body: AuraErrorBody;
  constructor(readonly appId: string, readonly template: string, readonly volume: string, detail: string) {
    const message = `sidecar ${template} of ${appId}: its volume '${volume}' can't be handed to the uid it runs as: ${detail}; `
      + 'nothing was changed and the sidecar is not created';
    super(409, message);
    this.name = 'SidecarVolumeOwnerError';
    this.body = {
      error: 'sidecar-volume-owner', message, category: 'conflict',
      hint: `inspect the volume (aura get sc -o wide); if its data is not needed, remove the app's sidecar data or reinstall ${appId} with --purge`,
    };
  }
}

/** The target for a home sidecar's identity, or null when no handover applies (no identity, root, an approved root). */
export function volumeOwnerTarget(
  identity: { uid: number; gid: number; range: LinuxIdRange | 'root'; userId?: string } | null | undefined,
): VolumeOwnerTarget | null {
  if (!identity || identity.range === 'root') return null;
  if (!Number.isSafeInteger(identity.uid) || identity.uid <= 0 || !Number.isSafeInteger(identity.gid) || identity.gid <= 0) return null;
  return { uid: identity.uid, gid: identity.gid, range: identity.range, ...(identity.userId ? { userId: identity.userId } : {}) };
}

function isUserPrincipal(range: LinuxIdRange | 'root' | null | undefined): boolean {
  return range === 'owner' || range === 'user';
}

/** The user whose scope holds the app's data area (`scopes/users/<userId>/apps/<appId>`); null: a shared scope. */
export function dataAreaUser(appDataSubpath: string): string | null {
  const m = /^scopes\/users\/([^/]+)\/apps\/[^/]+$/.exec(appDataSubpath);
  return m ? m[1]! : null;
}

/**
 * A user identity takes over only volumes of its own user's scope (null: yes). The sidecar volumes of an app
 * are shared by every instance of it in the scope, so another user's (or a shared) data area refuses.
 */
export function targetAreaRefusal(target: VolumeOwnerTarget, areaUser: string | null): string | null {
  if (!isUserPrincipal(target.range)) return null;
  if (target.userId && areaUser === target.userId) return null;
  return `it is ${areaUser ? 'another user\'s' : 'a shared'} data area, and AuraOS hands sidecar data to a user's identity (uid ${target.uid}) only in that user's own scope`;
}

/**
 * Whether entries of `prev` may be handed to `target` (null: yes; else the reason it refuses).
 * `recorded`: the kernel's own record of this volume's last handover names `prev` for this app.
 * `areaUser`: the user whose scope holds the data area (`dataAreaUser`).
 */
export function previousOwnerRefusal(prev: number, target: VolumeOwnerTarget, recorded: boolean, areaUser: string | null): string | null {
  if (prev === 0 || prev === target.uid) return null;
  const range = linuxIdRangeOf(prev);
  switch (range) {
    case null: return null;   // an image's own uid (e.g. open-terminal's 1001): no Aura principal
    case 'owner':
      // uid 1000 is the base images' `node` user (e.g. open-terminal's default image) as well as the owner (D70).
      // In a user's own scope it is that scope's data; in a shared scope it may be the owner's: refused.
      return areaUser ? null : `its files belong to uid ${prev} (the owner) in a shared data area, and AuraOS never hands a user's data to another identity (uid ${target.uid})`;
    case 'user':
      return `its files belong to uid ${prev}, another user's identity, and AuraOS never hands one user's data to another uid (${target.uid})`;
    case 'app':
      // This app's earlier identity, recorded by the kernel itself (a user target is in its own scope: targetAreaRefusal).
      return recorded ? null : `its files belong to uid ${prev}, an app identity AuraOS has no record of for this volume (it may be another app's)`;
    default:
      return `its files belong to uid ${prev}, a reserved ${range} id`;
  }
}

/** `<appData>/.sidecars/<owner>/<volume>` of this app, else the reason it isn't. */
export function ownVolumeRefusal(subpath: string, appDataSubpath: string, appId: string): string | null {
  const segs = appDataSubpath.split('/');
  if (!appDataSubpath || segs.some((s) => !SEG_RE.test(s)) || segs.length < 2 || segs[segs.length - 2] !== 'apps' || segs[segs.length - 1] !== appId) {
    return `the app's data area '${appDataSubpath}' is not apps/${appId}`;
  }
  const prefix = `${appDataSubpath}/.sidecars/`;
  if (!subpath.startsWith(prefix)) return `'${subpath}' is not under the app's own sidecar data`;
  const rest = subpath.slice(prefix.length).split('/');
  if (rest.length !== 2 || rest.some((s) => !SEG_RE.test(s) || s.startsWith('.'))) return `'${subpath}' is not a sidecar volume path (<owner>/<volume>)`;
  return null;
}

/** Opens `rel` below `root` one component at a time, never following a symlink; the fd or the reason. */
function openNoFollow(root: string, rel: string): { fd: number } | { refused: string } {
  let fd: number;
  try { fd = openSync(root, DIR_FLAGS); } catch (err) { return { refused: `the data root can't be opened (${(err as NodeJS.ErrnoException).code ?? 'error'})` }; }
  const dev = fstatSync(fd).dev;
  for (const seg of rel.split('/')) {
    let next: number;
    try { next = openSync(`/proc/self/fd/${fd}/${seg}`, DIR_FLAGS); } catch (err) {
      closeSync(fd);
      const code = (err as NodeJS.ErrnoException).code;
      return { refused: code === 'ELOOP' || code === 'ENOTDIR' ? `'${seg}' on its path is a symbolic link or not a directory, never followed` : `'${seg}' on its path can't be opened (${code ?? 'error'})` };
    }
    closeSync(fd);
    fd = next;
    if (fstatSync(fd).dev !== dev) { closeSync(fd); return { refused: `'${seg}' on its path is another filesystem` }; }
  }
  return { fd };
}

function recordPath(recordDir: string, subpath: string): string {
  return join(recordDir, `${createHash('sha256').update(subpath).digest('hex').slice(0, 32)}.json`);
}

export function readVolumeOwnerRecord(recordDir: string, subpath: string, appId: string): VolumeOwnerRecord | null {
  try {
    const r = JSON.parse(readFileSync(recordPath(recordDir, subpath), 'utf-8')) as VolumeOwnerRecord;
    if (r && r.subpath === subpath && r.appId === appId && Number.isSafeInteger(r.uid) && Number.isSafeInteger(r.gid)) return r;
  } catch { /* none */ }
  return null;
}

function writeRecord(recordDir: string, rec: VolumeOwnerRecord): void {
  mkdirSync(recordDir, { recursive: true, mode: 0o700 });
  const p = recordPath(recordDir, rec.subpath);
  writeFileSync(`${p}.tmp`, JSON.stringify(rec), { mode: 0o600 });
  renameSync(`${p}.tmp`, p);
}

/**
 * Hands each own volume to `target` (see the file comment). Checks every
 * volume first and refuses before changing anything; then walks. Throws
 * `SidecarVolumeOwnerError` on a refusal or when a volume's top directory is
 * not the target's afterwards.
 */
export function handOverSidecarVolumes(req: VolumeHandoverRequest): VolumeHandoverResult {
  const { target } = req;
  if (!Number.isSafeInteger(target.uid) || target.uid <= 0) throw new Error('volume handover needs a non-root target');
  const areaUser = dataAreaUser(req.appDataSubpath);
  const refuse = (volume: string, detail: string): never => { throw new SidecarVolumeOwnerError(req.appId, req.template, volume, detail); };
  const plans: Array<{ name: string; subpath: string; fd: number; from: Array<{ uid: number; gid: number }>; unchanged: boolean }> = [];
  try {
    for (const v of req.volumes) {
      if (!v.subpath) continue;
      const why = ownVolumeRefusal(v.subpath, req.appDataSubpath, req.appId) ?? targetAreaRefusal(target, areaUser);
      if (why) refuse(v.name, why);
      const opened = openNoFollow(req.dataDir, v.subpath);
      if ('refused' in opened) refuse(v.name, opened.refused);
      const fd = (opened as { fd: number }).fd;
      plans.push({ name: v.name, subpath: v.subpath!, fd, from: [], unchanged: false });
      const plan = plans[plans.length - 1]!;
      const top = fstatSync(fd);
      const rec = readVolumeOwnerRecord(req.recordDir, v.subpath!, req.appId);
      // Already the target's, as the kernel recorded it: nothing to walk (a later root mountpoint stub is harmless).
      if (top.uid === target.uid && rec && rec.uid === target.uid) { plan.unchanged = true; continue; }
      const from = new Map<number, number>([[0, 0]]);
      if (rec && rec.uid !== target.uid) {
        const r = previousOwnerRefusal(rec.uid, target, true, areaUser);
        if (r) refuse(v.name, r);
        from.set(rec.uid, rec.gid);
      }
      if (top.uid !== 0 && top.uid !== target.uid && !from.has(top.uid)) {
        const r = previousOwnerRefusal(top.uid, target, false, areaUser);
        if (r) refuse(v.name, r);
        from.set(top.uid, top.gid);
      }
      plan.from = [...from].map(([uid, gid]) => ({ uid, gid }));
    }
    const out: VolumeHandoverResult = { volumes: [] };
    for (const p of plans) {
      if (p.unchanged) { out.volumes.push({ name: p.name, subpath: p.subpath, changed: 0, from: [], skipped: [], unchanged: true }); continue; }
      let changed = 0;
      const skipped: string[] = [];
      for (const f of p.from) {
        const r = chownTreeAt(p.fd, p.subpath, { uid: target.uid, gid: target.gid }, { recursive: true, onlyFrom: f });
        changed += r.changed;
        skipped.push(...r.skipped);
      }
      const after = fstatSync(p.fd);
      if (after.uid !== target.uid) refuse(p.name, `its top directory is still owned by uid ${after.uid}`);
      writeRecord(req.recordDir, { subpath: p.subpath, appId: req.appId, uid: target.uid, gid: target.gid });
      out.volumes.push({ name: p.name, subpath: p.subpath, changed, from: p.from.map((f) => f.uid), skipped });
    }
    return out;
  } finally {
    for (const p of plans) closeSync(p.fd);
  }
}

/** Where the kernel keeps its records (below the sidecar runtime's data root, kernel-private). */
export function volumeOwnerRecordDir(dataDir: string): string {
  return join(dataDir, 'aura', 'runtime', '.state', 'sidecar-volume-owners');
}

export const _internal = { recordPath };
