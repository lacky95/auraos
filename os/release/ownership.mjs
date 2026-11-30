// D121 image ownership for the release tooling (PLAN O7a; owner decisions D-10, OQ-3). Dependency-free, runs
// nothing: the release builder, its GC and the installer use it before any kernel exists.
//
//   - the physical scope: first 8 lowercase hex of sha256("aura-scope/1:" + canonical systemId), the same
//     versioned algorithm as the container runtime's resolver (core runtimes/container/ownership.ts
//     `deriveScope`; release-ownership.test.mjs proves both agree on the shared test vectors);
//   - installation-specific image names: `aura-<scope>-shell:<tag>`, rollback tags `aura-<scope>-shell:pre-<label>`,
//     app build images `aura-<scope>-app-<appId>:<tag>`; shared immutable images (the base image, build caches)
//     stay unscoped and are referenced by immutable id, never collected here;
//   - the ownership labels an installation image is built with (`aura.system-id`, … kind `image`);
//   - the owned image record kept in the existing release records: full systemId, image id, digest, provenance;
//   - an image GC plan that removes only tags this installation recorded, never one another installation's label
//     names, a container uses, or a retained rollback reference keeps; never a prune.
import { createHash } from 'node:crypto';

export const SCOPE_ALGORITHM = 'aura-scope/1';
export const SYSTEM_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REPO_RE = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;
const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const IMAGE_ID_RE = /^sha256:[0-9a-f]{64}$/;

export class ImageOwnershipError extends Error {
  constructor(code, message) { super(message); this.code = code; this.name = 'ImageOwnershipError'; }
}

/** The physical scope of an installation (OQ-3). Never an identity, never proof. */
export function scopeOf(systemId) {
  if (!SYSTEM_ID_RE.test(systemId ?? '')) throw new ImageOwnershipError('invalid-system-id', `not a canonical systemId: ${JSON.stringify(systemId)}`);
  return createHash('sha256').update(`${SCOPE_ALGORITHM}:${systemId}`).digest('hex').slice(0, 8);
}

/** `aura-<scope>-<logical>`: logical `shell` or `app-<appId>` (lower-cased, Docker repository rules). */
export function scopedRepository(systemId, logical) {
  const repo = `aura-${scopeOf(systemId)}-${String(logical).toLowerCase().replace(/[^a-z0-9_.-]/g, '-')}`;
  if (!REPO_RE.test(repo) || repo.length > 128) throw new ImageOwnershipError('invalid-name', `${repo} is not a valid image repository`);
  return repo;
}

/** A full scoped reference `<repository>:<tag>`. */
export function scopedImageRef(systemId, logical, tag) {
  if (!TAG_RE.test(tag ?? '')) throw new ImageOwnershipError('invalid-name', `not a valid image tag: ${JSON.stringify(tag)}`);
  return `${scopedRepository(systemId, logical)}:${tag}`;
}

/** A rollback tag of the shell image: `aura-<scope>-shell:pre-<label>` (the updater's pre-update reference). */
export const rollbackRef = (systemId, label) => scopedImageRef(systemId, 'shell', `pre-${label}`);

/** The ownership labels an installation image is built with (the D-11 vocabulary, kind `image`). */
export function imageOwnershipLabels(systemId, logical) {
  scopeOf(systemId);
  return {
    'aura.system-id': systemId, 'aura.managed-by': 'auraos', 'aura.kind': 'image', 'aura.logical': String(logical), 'aura.contract': '1',
  };
}

/** `--label k=v` arguments for a build. */
export const imageLabelArgs = (systemId, logical) => Object.entries(imageOwnershipLabels(systemId, logical)).flatMap(([k, v]) => ['--label', `${k}=${v}`]);

/**
 * The owned image record (kept in the release record / the builds module's records; no new store): full systemId,
 * the reference, the immutable image id, the registry digest when there is one, and how it came to be
 * (`built` from a release commit, or `retagged` from an existing image id: D-10 prefers a retag over a rebuild).
 */
export function imageRecord({ systemId, ref, imageId, digest = null, provenance, now = new Date() }) {
  scopeOf(systemId);
  const scope = scopeOf(systemId);
  if (typeof ref !== 'string' || !ref.startsWith(`aura-${scope}-`)) throw new ImageOwnershipError('unscoped-ref', `${ref} is not in this installation's scope aura-${scope}-`);
  if (!IMAGE_ID_RE.test(imageId ?? '')) throw new ImageOwnershipError('invalid-image-id', `not an immutable image id: ${JSON.stringify(imageId)}`);
  if (digest !== null && !/^[^@\s]+@sha256:[0-9a-f]{64}$|^sha256:[0-9a-f]{64}$/.test(digest)) throw new ImageOwnershipError('invalid-digest', `not a digest: ${JSON.stringify(digest)}`);
  const how = provenance?.how;
  if (how !== 'built' && how !== 'retagged') throw new ImageOwnershipError('invalid-provenance', 'provenance.how is built or retagged');
  if (how === 'retagged' && !IMAGE_ID_RE.test(provenance.from ?? '')) throw new ImageOwnershipError('invalid-provenance', 'a retag names the image id it came from');
  return { v: 1, systemId, ref, imageId, digest, provenance: { ...provenance }, recordedAt: now.toISOString() };
}

/**
 * Which recorded tags an image GC may remove (pure). Inputs: this installation's records, every image on the
 * daemon `{ id, tags, labels }`, the image ids containers use (running or not), and the references to retain
 * (current, previous, the rollback tags of the retention policy). A tag is removed only when this installation
 * recorded it, the image carries no other installation's system-id, no container uses the image, it is not
 * retained, and the daemon's image still is the recorded id (revalidation). Never a prune, never an untagged id.
 */
export function imageGcPlan({ systemId, records, images, containerImageIds, retain = [] }) {
  scopeOf(systemId);
  const keep = new Set(retain);
  const inUse = new Set(containerImageIds);
  const byTag = new Map();
  for (const img of images) for (const t of img.tags ?? []) byTag.set(t, img);
  const remove = [];
  const kept = [];
  for (const r of records) {
    if (r?.systemId !== systemId) { kept.push({ ref: r?.ref, reason: 'not-this-installation' }); continue; }
    const img = byTag.get(r.ref);
    if (!img) { kept.push({ ref: r.ref, reason: 'gone' }); continue; }
    const other = img.labels?.['aura.system-id'];
    if (other && other !== systemId) kept.push({ ref: r.ref, reason: 'other-installation' });
    else if (img.id !== r.imageId) kept.push({ ref: r.ref, reason: 'changed-since-recorded' });
    else if (keep.has(r.ref)) kept.push({ ref: r.ref, reason: 'retained' });
    else if (inUse.has(img.id)) kept.push({ ref: r.ref, reason: 'in-use' });
    else remove.push(r.ref);
  }
  return { remove, kept };
}
