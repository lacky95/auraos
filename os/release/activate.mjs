#!/usr/bin/env node
// AuraOS release activation (Phase 6 stream U; D7, D68, D71, Q34, Q35).
//
// The file work of switching a Normal-mode install from one release to
// another, and back: the data snapshot before the first write, the atomic
// pointer switch, the writes-held marker, the health verdict, the "accepting
// writes" point, the rollback (release only, or release + data) and the
// security rule that a rollback never brings back a resolved vulnerability.
// The detached updater (core SelfUpdater modes `release` and `rollback`) runs
// it step by step from the TRUSTED side, the running release's own copy
// (`/data/releases/<current>/os/release/activate.mjs`); the shell imports the
// same module for its preflight and its status (one implementation, D36), and
// the host recovery script (stream L, release-ctl.sh) can call the CLI.
// Dependency-free (node, cp), like the builder and the verifier.
//
//   lock / hold-lock  the one `system` activation lock (lock.mjs), held by a
//                     long-lived process for the whole job, heartbeat 30 s
//   verify            the target is complete, its treeDigest recomputes, its
//                     signed metadata verifies with the CURRENT trust (D71)
//   snapshot          kv/ + the sealed-record marks + every path a declared migration touches →
//                     aura/release/snapshots/<fromId>-<ts>/ (cp -a --reflink=auto)
//   switch            pointer.json {current:new, previous:old}, then
//                     aura/boot/writes-held (the new kernel starts held)
//   health            the new kernel's status.json: a boot after the switch,
//                     kernelReadyAt, no error, every service resumed
//   accept            the operator's accept-writes call (the shell removes the
//                     marker and audits); the marker alone if the API is gone
//   revert            pointer back (current := previous, previous := null)
//   restore           a snapshot back into place (the kernel is stopped); what
//                     it replaces is kept in the snapshot dir, never deleted
//
// CLI (JSON on stdout; exit 0 ok, 1 failed, 3 refused, 64 usage):
//   activate.mjs status   --data D
//   activate.mjs hold-lock --data D --job J [--by B]   prints {"ok":true} once held, then holds until SIGTERM
//   activate.mjs verify   --data D --id R [--trusted T] [--mirror-check]
//   activate.mjs preflight --data D --id R [--trusted T] [--channel signed|main] [--confirm-insecure ADVISORIES]
//   activate.mjs activation-check --data D --to R [--confirm-insecure ADVISORIES]   D71 + the D94 infraCheck
//   activate.mjs rollback-check --data D [--confirm-insecure ADVISORIES]
//   activate.mjs snapshot --data D --to R --job J
//   activate.mjs switch   --data D --to R --job J [--snapshot S] [--line L]   L: the release line it follows from now on
//   activate.mjs health   --data D --since ISO
//   activate.mjs accept   --data D --job J [--trusted T] [--url URL]
//   activate.mjs adopt-first --data D --to R --job J [--snapshot S]   Developer → Normal: the first pointer, held
//   activate.mjs abandon-first --data D --job J   the Developer → Normal fallback: the pointer aside
//   activate.mjs revert   --data D --job J
//   activate.mjs restore  --data D --snapshot S
//   activate.mjs release-hold --data D
//   activate.mjs boot-guard --data D [--threshold N]   release-entry.sh, each boot: the after-writes crash-loop guard
//   activate.mjs boot-stable --data D                  release-entry.sh's timer: this boot stayed up
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync,
  statSync, unlinkSync,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ReleaseVerifyError, addKeyDir, compareSemver, emptyTrust, gitTreeOfDir, normalizeKeyRef, parseArgs, parsePublicKey, parseRevoked,
  readTagRelease, seriesOf, verifyMeta,
} from '../release-verify.mjs';
import { writeFileDurable, writeJsonDurable } from './durable.mjs';
// The image's host-recovery copy (Dockerfile: layout, lock, durable, activate in /os/release/, used by release-ctl.sh)
// has no os/infra: there the D94 infraCheck is unavailable and refuses (fail closed); release-ctl.sh never calls it.
let infraDigest = null;
try { ({ infraDigest } = await import('../infra/propagate.mjs')); } catch (e) { if (e?.code !== 'ERR_MODULE_NOT_FOUND') throw e; }
import { FloorError, effectiveFloor, floorRefusal, treeFloor } from './floor.mjs';
import { LockError, acquireLock, lockStatus } from './lock.mjs';
import {
  COMPLETE_MARKER, LINE_NAME_RE, RELEASE_RECORD, assertJobId, assertReleaseId, layout, newJobId,
} from './layout.mjs';
import { isMainModule } from '../main-module.mjs';

export const WRITES_HELD_VERSION = 1;
/** The kernel's KV directory under the data root (kvServer `${dataDir}/kv`): always snapshotted. */
export const KV_DIR = 'kv';
/**
 * The sealed records' generation marks (core SealedPolicyRecord.ts `sealedGenerationsDir`, 8.SR L-B):
 * always snapshotted with the kv, so a data restore puts back marks that match the restored records.
 */
export const SEALED_MARKS_DIR = 'aura/secrets/sealed-generations';
/**
 * The switch file of Normal and Developer Mode (shell lib/systemMode.ts), in the snapshot of a Developer -> Normal
 * switch only: a switch that fails puts back what the owner had recorded, never a mode of its own. A snapshot between
 * two releases has none, so a data restore the owner chooses later does not change the mode.
 */
export const SYSTEM_MODE_FILE = 'aura/system-mode';
/** The boot status the kernel writes (core system/status.ts `bootStatusFile`). */
export const BOOT_STATUS = 'aura/boot/status.json';
/** The accept-writes route the updater calls with an operator ticket. */
export const ACCEPT_WRITES_PATH = '/api/admin/release/accept-writes';
/** A security update of this severity is never rolled back past, whatever the owner confirms (D95 §14). */
export const UNROLLBACKABLE_SEVERITY = 'critical';

export class ActivateError extends Error {
  constructor(code, message, { exit = 3, detail } = {}) { super(message); this.code = code; this.exit = exit; if (detail) this.detail = detail; }
}
const refuse = (code, message, detail) => { throw new ActivateError(code, message, { detail }); };

const readJson = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };
const nowIso = (d = new Date()) => d.toISOString();
const compactTs = (d = new Date()) => d.toISOString().replace(/[-:]/g, '');

// ── reading the layout ──────────────────────────────────────────────────────

export const readPointer = (dataRoot) => readJson(layout(dataRoot).pointer);

/** A finished release's record, or null (incomplete, missing, bad id). */
export function readRelease(dataRoot, id) {
  try { assertReleaseId(id); } catch { return null; }
  const dir = layout(dataRoot).release(id);
  if (!existsSync(join(dir, COMPLETE_MARKER))) return null;
  const rec = readJson(join(dir, RELEASE_RECORD));
  return rec && rec.id === id ? rec : null;
}

/** The writes-held marker: `{ v, jobId, from, to, snapshot, at }`, or null when writes are accepted. */
export function readWritesHeld(dataRoot) {
  const f = layout(dataRoot).writesHeld;
  if (!existsSync(f)) return null;
  return readJson(f) ?? { v: WRITES_HELD_VERSION, jobId: null, from: null, to: null, snapshot: null, at: null, unreadable: true };
}

export function listSnapshots(dataRoot) {
  const dir = layout(dataRoot).snapshots;
  if (!existsSync(dir)) return [];
  return readdirSync(dir).sort().reverse()
    .map((n) => readJson(join(dir, n, 'snapshot.json')))
    .filter((r) => r && r.v === 1 && typeof r.id === 'string');
}

/** Everything the shell, the CLI and About show (read only). */
export function status(dataRoot, { now = Date.now() } = {}) {
  const L = layout(dataRoot);
  const pointer = readPointer(dataRoot);
  const summary = (id) => {
    const r = id ? readRelease(dataRoot, id) : null;
    return r ? {
      id: r.id, version: r.version, commit: r.commit, channel: r.channel, maturity: r.maturity, provenance: r.provenance,
      signed: r.meta?.signed === true, securityUpdate: r.meta?.securityUpdate === true, severity: r.meta?.severity ?? null,
      composition: r.composition, builtAt: r.builtAt, images: r.images,
    } : (id ? { id, missing: true } : null);
  };
  const releases = existsSync(L.releases)
    ? readdirSync(L.releases).filter((n) => !n.startsWith('.')).sort().map((id) => summary(id)).filter(Boolean)
    : [];
  return {
    pointer,
    current: summary(pointer?.current),
    previous: summary(pointer?.previous),
    releases,
    writesHeld: readWritesHeld(dataRoot),
    snapshots: listSnapshots(dataRoot).map(({ id, fromRelease, toRelease, jobId, createdAt, files }) => ({ id, fromRelease, toRelease, jobId, createdAt, files: files.length })),
    lock: lockStatus(L.lock, { now }),
  };
}

// ── trust (D71): the running release's keys + the operator's ────────────────

/**
 * The keys a target is checked with: the TRUSTED tree's `os/release-keys/`
 * (the running release, never the candidate) plus the operator's D64 record
 * `aura/release/trusted-keys/`. Revocations in either win.
 */
export function currentTrust(dataRoot, trustedTree) {
  let t = emptyTrust();
  if (trustedTree && existsSync(join(trustedTree, 'os/release-keys'))) t = addKeyDir(t, join(trustedTree, 'os/release-keys'), 'running release');
  const op = layout(dataRoot).trustedKeys;
  if (existsSync(op)) t = addKeyDir(t, op, 'operator (release-trusted-keys)');
  return t;
}

// ── the key-set audit (owner R-2 K1): every change of the trust set is audited ──

/**
 * One key directory as the audit sees it: every `*.pub` (key id, fingerprint, file) and the
 * revoked ids, plus the files that do not parse (listed, never silently skipped). Unlike
 * addKeyDir a revoked key stays listed: the audit records what is on disk.
 */
export function keyDirState(dir) {
  const out = { keys: [], revoked: [], invalid: [] };
  if (!dir || !existsSync(dir)) return out;
  for (const name of readdirSync(dir).sort()) {
    const file = join(dir, name);
    try {
      if (name === 'revoked.txt') out.revoked = [...parseRevoked(readFileSync(file, 'utf8'))].sort();
      else if (name.endsWith('.pub')) {
        const k = parsePublicKey(readFileSync(file, 'utf8'));
        out.keys.push({ keyId: k.keyId, fingerprint: k.fingerprint, file: name });
      }
    } catch (e) { out.invalid.push({ file: name, reason: e?.message ?? String(e) }); }
  }
  out.keys.sort((a, b) => (a.fingerprint < b.fingerprint ? -1 : a.fingerprint > b.fingerprint ? 1 : 0));
  return out;
}

/** The trust set's two sources (currentTrust): the running release's os/release-keys/ and the operator's record. */
export function trustState(dataRoot, trustedTree, releaseId = null) {
  return {
    release: { id: releaseId, ...keyDirState(trustedTree ? join(trustedTree, 'os/release-keys') : null) },
    operator: keyDirState(layout(dataRoot).trustedKeys),
  };
}

/** What changed between two key directory states (keys by fingerprint; empty lists = unchanged). */
export function keyDirDiff(prev, next) {
  const fp = (s) => new Map((s?.keys ?? []).map((k) => [k.fingerprint, k]));
  const a = fp(prev), b = fp(next);
  const ra = new Set(prev?.revoked ?? []), rb = new Set(next?.revoked ?? []);
  const ia = new Set((prev?.invalid ?? []).map((x) => x.file)), ib = new Set((next?.invalid ?? []).map((x) => x.file));
  const d = {
    added: [...b.values()].filter((k) => !a.has(k.fingerprint)).map(({ keyId, fingerprint, file }) => ({ keyId, fingerprint, file })),
    removed: [...a.values()].filter((k) => !b.has(k.fingerprint)).map(({ keyId, fingerprint, file }) => ({ keyId, fingerprint, file })),
    revoked: [...rb].filter((id) => !ra.has(id)),
    unrevoked: [...ra].filter((id) => !rb.has(id)),
    invalid: (next?.invalid ?? []).filter((x) => !ia.has(x.file)),
  };
  d.changed = d.added.length + d.removed.length + d.revoked.length + d.unrevoked.length + d.invalid.length + [...ia].filter((f) => !ib.has(f)).length > 0;
  return d;
}

/** keys.log lines carried by one audit row (the rest are counted as `more`), and the fields kept of each. */
const KEYS_LOG_MAX = 50;
const KEYS_LOG_FIELDS = ['at', 'op', 'keyId', 'fingerprint', 'file', 'already', 'by', 'reason'];
/** Audit events kept in keys-audited.json (aura/release/ is outside the data snapshot: they survive a data restore). */
const KEY_AUDIT_RECENT = 50;

/** The host key commands appended since `offset` (keys.log, JSON lines; a shrunk log is read from the start). */
export function keysLogSince(dataRoot, offset = 0) {
  const f = layout(dataRoot).keysLog;
  if (!existsSync(f)) return { entries: [], size: 0, truncated: offset > 0 };
  const all = readFileSync(f);
  // Whole lines only: a line being appended right now is read at the next audit.
  const buf = all.subarray(0, all.lastIndexOf(0x0a) + 1);
  const truncated = buf.length < offset;
  const from = truncated ? 0 : offset;
  const entries = [];
  let more = 0;
  const str = (v) => (v === undefined || v === null ? null : typeof v === 'boolean' ? v : String(v).slice(0, 200));
  for (const line of buf.subarray(from).toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    if (entries.length >= KEYS_LOG_MAX) { more++; continue; }
    let e;
    try { e = JSON.parse(line); } catch { e = null; }
    entries.push(e && typeof e === 'object'
      ? Object.fromEntries(KEYS_LOG_FIELDS.filter((k) => k in e).map((k) => [k, str(e[k])]))
      : { unparsed: line.slice(0, 200) });
  }
  return { entries, more, size: buf.length, truncated };
}

/**
 * The key-set audit plan: compares the trust set on disk with the one last audited
 * (aura/release/keys-audited.json) and returns the audit events plus the record to
 * write AFTER they are recorded (a crash between the two re-audits; it never loses one):
 *   release.keys-changed   the running release's os/release-keys/ differs (a release added,
 *                          removed or revoked a key, or a switch/rollback brought another set)
 *   release.trusted-keys   the operator's trusted-keys/ differs, or the host's key commands
 *                          (keys.log) wrote since; detail names the keys and those commands
 *   release.keys-baseline  no record yet (the first boot with this audit): the set as found
 * The detection does not depend on HOW a file changed: an edit by hand is audited like a command.
 * `planId` is derived from the input (the last record, the keys.log size, the set on disk), not the
 * clock: a retry after a part-way failure (record not advanced) repeats a row under the SAME plan id,
 * a duplicate, never a gap. `record` is null when nothing changed (no event, same set, same keys.log
 * size): the record is not rewritten on every status read.
 */
export function keyAuditPlan(dataRoot, { trustedTree, releaseId = null, now = new Date() } = {}) {
  const prev = readJson(layout(dataRoot).keyAudit);
  const state = trustState(dataRoot, trustedTree, releaseId);
  const log = keysLogSince(dataRoot, Number(prev?.logSize) || 0);
  const record = { v: 1, at: nowIso(now), ...state, logSize: log.size };
  const planId = createHash('sha256').update(JSON.stringify({ prevAt: prev?.at ?? null, prevLogSize: prev?.logSize ?? null, state, logSize: log.size })).digest('hex').slice(0, 16);
  const view = (s) => ({ keys: s.keys.map((k) => k.keyId), revoked: s.revoked, ...(s.invalid.length ? { invalid: s.invalid } : {}) });
  if (!prev || prev.v !== 1) {
    const events = [{ action: 'release.keys-baseline', detail: { release: releaseId, releaseKeys: view(state.release), operatorKeys: view(state.operator), ...(log.entries.length ? { hostCommands: log.entries } : {}) } }];
    record.recent = events.map((e) => ({ at: record.at, ...e }));
    return { events, record, planId };
  }
  const events = [];
  const rel = keyDirDiff(prev.release, state.release);
  if (rel.changed) {
    const { changed, ...d } = rel;
    events.push({ action: 'release.keys-changed', detail: { release: releaseId, previousRelease: prev.release?.id ?? null, ...d, keys: view(state.release).keys } });
  }
  const op = keyDirDiff(prev.operator, state.operator);
  if (op.changed || log.entries.length || log.truncated) {
    const { changed, ...d } = op;
    events.push({ action: 'release.trusted-keys', detail: { source: 'host (aura/release/trusted-keys)', ...d, keys: view(state.operator).keys, revokedNow: state.operator.revoked, hostCommands: log.entries, ...(log.more ? { moreHostCommands: log.more } : {}), ...(log.truncated ? { logTruncated: true } : {}) } });
  }
  const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  if (!events.length && Number(prev.logSize) === log.size && same(prev.release, state.release) && same(prev.operator, state.operator)) {
    return { events, record: null, planId };
  }
  // The recent events stay in the record too: a data restore (rollback --restore-data) rolls the audit stream back
  // with kv/, but not aura/release/, so the record keeps what the restored stream lost (forensics; never re-audited).
  record.recent = [...(Array.isArray(prev.recent) ? prev.recent : []), ...events.map((e) => ({ at: record.at, ...e }))].slice(-KEY_AUDIT_RECENT);
  return { events, record, planId };
}

/** Writes the audited key set (after the plan's events are recorded); null (nothing changed) writes nothing. */
export function writeKeyAuditRecord(dataRoot, record) {
  if (!record) return;
  mkdirSync(dirname(layout(dataRoot).keyAudit), { recursive: true });
  writeJsonDurable(layout(dataRoot).keyAudit, record);
}

/**
 * The host's key commands (release-ctl.sh trust-key|revoke-key): the file change plus a keys.log
 * line naming the operator; the shell's key-set audit records both (at its next boot, build,
 * activation or status read). `pem` is checked to be an Ed25519 public key first (nothing invalid
 * is ever written); a revoke takes a key id or fingerprint. A revoked.txt that does not parse
 * refuses the trust (its revoked ids are unknown: fail closed, as currentTrust does).
 */
export function trustKey(dataRoot, { pem, by = 'host', reason = null, trustedTree = null, now = new Date() }) {
  // Never a private key (createPublicKey derives a public key from one): the signing key must not land on the data volume.
  if (/PRIVATE KEY/.test(String(pem))) refuse('bad-key', 'this is a PRIVATE key: give the public key (*.pub) only; nothing was written');
  const k = parsePublicKey(pem);
  const L = layout(dataRoot);
  const st = trustState(dataRoot, trustedTree);
  for (const [where, s] of [['operator aura/release/trusted-keys', st.operator], ["the running release's os/release-keys", st.release]]) {
    const bad = s.invalid.find((x) => x.file === 'revoked.txt');
    if (bad) refuse('bad-revoked', `${where}/revoked.txt does not parse (${bad.reason}): the revoked keys are unknown, nothing was trusted; fix the file first`);
  }
  if (st.operator.revoked.includes(k.keyId) || st.release.revoked.includes(k.keyId)) refuse('key-revoked', `key ${k.keyId} is revoked on this install: a revoked key is never trusted again`);
  mkdirSync(L.trustedKeys, { recursive: true });
  const file = `operator-${k.keyId}.pub`;
  // The canonical SPKI form, never the text as given.
  writeFileDurable(join(L.trustedKeys, file), String(k.key.export({ type: 'spki', format: 'pem' })));
  appendKeysLog(dataRoot, { at: nowIso(now), op: 'trust-key', keyId: k.keyId, fingerprint: k.fingerprint, file, by, reason });
  return { keyId: k.keyId, fingerprint: k.fingerprint, file };
}

export function revokeKey(dataRoot, { ref, by = 'host', reason = null, now = new Date() }) {
  const id = normalizeKeyRef(ref).slice(0, 16);
  const L = layout(dataRoot);
  const f = join(L.trustedKeys, 'revoked.txt');
  const text = existsSync(f) ? readFileSync(f, 'utf8') : '';
  const already = parseRevoked(text).has(id);
  mkdirSync(L.trustedKeys, { recursive: true });
  if (!already) writeFileDurable(f, `${text}${text && !text.endsWith('\n') ? '\n' : ''}${id}${reason ? ` # ${String(reason).replace(/[\r\n]/g, ' ')}` : ''}\n`);
  appendKeysLog(dataRoot, { at: nowIso(now), op: 'revoke-key', keyId: id, already, by, reason });
  return { keyId: id, already };
}

function appendKeysLog(dataRoot, entry) {
  const f = layout(dataRoot).keysLog;
  mkdirSync(dirname(f), { recursive: true });
  // A hand edit that left no trailing newline: start a new line, never glue this entry to it.
  let sep = '';
  if (existsSync(f) && statSync(f).size > 0) {
    const fd = openSync(f, 'r');
    try { const b = Buffer.alloc(1); readSync(fd, b, 0, 1, statSync(f).size - 1); if (b[0] !== 0x0a) sep = '\n'; } finally { closeSync(fd); }
  }
  appendFileSync(f, `${sep}${JSON.stringify(entry)}\n`);
}

/** The signed metadata of a release from the mirror's tag, verified with `trust` and bound to the record. */
export function verifiedMetaOf(dataRoot, rec, trust) {
  const tag = `v${rec.version}`;
  const { metaBytes, sigBytes } = readTagRelease(layout(dataRoot).mirror, tag);
  if (!metaBytes) refuse('verify-no-signature', `${tag} carries no signed metadata in the mirror`);
  let r;
  try { r = verifyMeta(metaBytes, sigBytes, trust, { commit: rec.commit, gitTree: rec.gitTree, version: rec.version }); } catch (e) {
    if (e instanceof ReleaseVerifyError) refuse(`verify-${e.code}`, `release ${rec.id}: ${e.message}`);
    throw e;
  }
  if (rec.meta?.metaDigest && r.metaDigest !== rec.meta.metaDigest) refuse('verify-meta-moved', `release ${rec.id}: the signed metadata differs from the one it was built from`);
  return r.meta;
}

/**
 * Re-verify a built release before it runs (owner answer a): complete, the
 * record names it, the finalized tree hashes to the recorded `treeDigest`
 * (a tampered release is refused), and a signed release's metadata verifies
 * with the CURRENT trust. Returns `{ record, meta }` (`meta` null for main).
 */
export function verifyRelease(dataRoot, id, { trustedTree, trust, checkSignature = true } = {}) {
  assertReleaseId(id);
  const dir = layout(dataRoot).release(id);
  if (!existsSync(dir)) refuse('no-release', `release ${id} is not on disk`);
  if (!existsSync(join(dir, COMPLETE_MARKER))) refuse('incomplete', `release ${id} is incomplete (no ${COMPLETE_MARKER})`);
  const record = readJson(join(dir, RELEASE_RECORD));
  if (!record || record.v !== 1 || record.id !== id) refuse('bad-record', `release ${id} has no valid ${RELEASE_RECORD}`);
  const digest = `sha256:${gitTreeOfDir(dir, { algo: 'sha256', skip: [RELEASE_RECORD, COMPLETE_MARKER] })}`;
  if (digest !== record.treeDigest) refuse('tree-digest-mismatch', `release ${id} was changed after it was built (tree ${digest}, recorded ${record.treeDigest})`);
  let meta = null;
  if (checkSignature && record.meta?.signed) meta = verifiedMetaOf(dataRoot, record, trust ?? currentTrust(dataRoot, trustedTree));
  return { record, meta };
}

// ── preflight (the shell, before anything moves) ────────────────────────────

/** Bytes used by a directory tree (du -sk; 0 when unknown). */
function treeBytes(dir) {
  const r = spawnSync('du', ['-sk', dir], { encoding: 'utf8' });
  const kb = Number((r.stdout ?? '').split(/\s/)[0]);
  return Number.isFinite(kb) ? kb * 1024 : 0;
}
function freeBytes(dir) {
  const r = spawnSync('df', ['-Pk', dir], { encoding: 'utf8' });
  const kb = Number((r.stdout ?? '').trim().split('\n').pop()?.split(/\s+/)[3]);
  return Number.isFinite(kb) ? kb * 1024 : null;
}

/**
 * Plan §U step 1: free disk on the data volume ≥ 2× the current release (the next build and the snapshot). The one
 * rule for the activation preflight and the builder (a build refuses before it stages anything, §7.2 disk-full).
 * `{ code: 'disk', message }`, or null (enough, or nothing to measure).
 */
export function diskShortfall(dataRoot, currentId, { free = freeBytes(layout(dataRoot).root), need = 2 * treeBytes(layout(dataRoot).release(currentId)) } = {}) {
  if (free === null || !(need > 0) || free >= need) return null;
  return { code: 'disk', message: `not enough free disk on the data volume: ${Math.round(free / 2 ** 20)} MiB free, ${Math.round(need / 2 ** 20)} MiB needed (2× the current release)` };
}

/**
 * The activation preflight: lock free, no held state, the target verifies,
 * the channel rule (no silent downgrade: a `signed` install never activates
 * an unsigned release; switching the channel is its own decision), free disk
 * ≥ 2× the current release (the snapshot and the next build), `minFrom`.
 * Returns `{ blockers, warnings, record, meta, binding }`.
 */
export function preflight(dataRoot, { id, trustedTree, channel = 'signed', trust, measureDisk = true, now = Date.now(), confirmInsecure } = {}) {
  const blockers = [];
  const warnings = [];
  const L = layout(dataRoot);
  const ptr = readPointer(dataRoot);
  if (!ptr?.current) blockers.push({ code: 'no-release', message: 'this install does not run from a release (no pointer)' });
  if (ptr?.current === id) blockers.push({ code: 'already-current', message: `release ${id} is already current` });
  const lk = lockStatus(L.lock, { now });
  if (lk.held && !lk.stale) blockers.push({ code: 'activation-busy', message: `another release job holds the activation lock (${lk.holder?.by ?? 'job'} ${lk.holder?.jobId ?? ''})` });
  const held = readWritesHeld(dataRoot);
  if (held) blockers.push({ code: 'writes-held', message: `the last activation (${held.jobId ?? 'unknown job'}) never accepted writes: roll back or accept it first` });
  let record = null;
  let meta = null;
  let security = null;
  try {
    ({ record, meta } = verifyRelease(dataRoot, id, { trustedTree, trust }));
  } catch (e) {
    if (!(e instanceof ActivateError)) throw e;
    blockers.push({ code: e.code, message: e.message });
  }
  if (record) {
    if (channel === 'signed' && record.channel !== 'signed') {
      blockers.push({ code: 'channel-downgrade', message: `release ${id} is from the unsigned main channel; this install follows signed releases (switching the channel is its own decision, D64 update-channel)` });
    }
    if (record.channel === 'signed' && !record.meta?.signed) blockers.push({ code: 'unsigned', message: `release ${id} claims the signed channel but carries no signature` });
    const cur = ptr?.current ? readRelease(dataRoot, ptr.current) : null;
    // The supported upgrade floor (owner D9 D #2): the signed meta's and the verified tree's, one check (floor.mjs).
    // A rollback to an older release is not an upgrade: the floor guards only forward moves.
    const forward = !cur?.version || !record.version || compareSemver(record.version, cur.version) >= 0;
    if (forward) {
      try {
        const floor = floorRefusal({ from: cur?.version ?? null, to: record.version, minFrom: effectiveFloor(meta?.minFrom ?? null, treeFloor(layout(dataRoot).release(id))) });
        if (floor) blockers.push({ code: floor.code, message: floor.message, from: floor.from, minFrom: floor.minFrom });
      } catch (e) {
        if (!(e instanceof FloorError)) throw e;
        blockers.push({ code: e.code, message: `release ${id}: ${e.message}` });
      }
    }
    // D94 infraDigest (option (a)): the release was built with the config that is stored now.
    const infra = infraCheck(dataRoot, record);
    if (infra) blockers.push(infra);
    // D71 on every activation path (8.SR M-B): an older release is a rollback for the security rule.
    security = activationSecurity(dataRoot, { to: id, confirmInsecure });
    if (security.critical) blockers.push({ code: 'downgrade-past-critical-fix', message: security.reason, advisories: security.advisories });
    else if (!security.allowed) blockers.push({ code: 'downgrade-insecure', message: security.reason, advisories: security.advisories });
    if (cur && record.composition !== cur.composition) warnings.push({ code: 'composition', message: `the composition changes: ${cur.composition} → ${record.composition}` });
    if (measureDisk && cur) {
      const short = diskShortfall(dataRoot, cur.id);
      if (short) blockers.push(short);
    }
  }
  return { blockers, warnings, record, meta, security, binding: record ? bindingOf(record) : null };
}

/**
 * D94 infraDigest (owner decision 2026-12-08, option (a)): a release activates only when the
 * infraDigest it was built with (release.json, and so its approval binding) is THE digest of the
 * stored infrastructure config (os/infra/config.mjs configDigest via propagate.mjs infraDigest;
 * null = no config on both sides). Anything else refuses, fail closed: `infra-config-changed`
 * (the config changed since the build, or the release predates it) or `infra-config-unreadable`.
 * Returns the blocker, or null. Release verification (treeDigest, signature) is separate (verify).
 */
export function infraCheck(dataRoot, record) {
  let stored;
  if (!infraDigest) return { code: 'infra-config-unreadable', message: `the infrastructure config can't be checked against release ${record?.id}: this copy of activate.mjs has no os/infra` };
  try { stored = infraDigest(dataRoot); } catch (e) {
    return { code: 'infra-config-unreadable', message: `the stored infrastructure config can't be checked against release ${record?.id}: ${e.message}` };
  }
  const built = record?.infraDigest ?? null;
  if (built === stored) return null;
  return {
    code: 'infra-config-changed',
    message: `release ${record?.id} was built with infrastructure config ${built ?? '(none)'}, but the stored config is ${stored ?? '(none)'}: build the release again with the current config`,
  };
}

/** The payload of the approval `system.release.activate` (core release/types.ts ReleaseActivationBinding). */
export function bindingOf(rec) {
  return {
    releaseId: rec.id,
    commit: rec.commit,
    treeDigest: rec.treeDigest,
    metaDigest: rec.meta?.metaDigest ?? null,
    provenance: rec.provenance,
    composition: rec.composition,
    series: { digest: rec.series?.digest ?? null, base: rec.series?.base ?? null, order: rec.series?.order ?? [] },
    infraDigest: rec.infraDigest ?? null,
  };
}

/** True when two bindings are the same release (the approved one is the one switched to). */
export const sameBinding = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ── the rollback rules (5b owner answer 1, D95 §14) ─────────────────────────

/**
 * Whether a manual rollback from the current release to the previous one
 * would bring back a vulnerability a newer signed security update fixed.
 * The current release (or any signed release on disk newer than the target)
 * that is a signed `securityUpdate` supersedes the target. `critical`: never
 * (refused whatever the owner says); otherwise only with the owner's explicit
 * confirmation naming the advisories. Automatic rollbacks before accepting
 * writes are not checked (the system never left the old release's exposure).
 * Returns `{ allowed, needsConfirmation, critical, advisories, reason }`.
 */
export function rollbackSecurity(dataRoot, { from, to, confirmInsecure } = {}) {
  const target = readRelease(dataRoot, to);
  const fixes = [];
  const candidates = new Set([from, ...(existsSync(layout(dataRoot).releases) ? readdirSync(layout(dataRoot).releases).filter((n) => !n.startsWith('.')) : [])]);
  for (const id of candidates) {
    const r = id ? readRelease(dataRoot, id) : null;
    if (!r || r.id === to || r.meta?.signed !== true || r.meta?.securityUpdate !== true) continue;
    // Newer than the target: by version when both are versioned, else the release being left.
    const newer = target?.version && r.version ? compareSemver(r.version, target.version) > 0 : r.id === from;
    if (newer) fixes.push(r);
  }
  if (!fixes.length) return { allowed: true, needsConfirmation: false, critical: false, advisories: [], reason: null };
  const critical = fixes.some((r) => r.meta?.severity === UNROLLBACKABLE_SEVERITY);
  const advisories = [...new Set(fixes.flatMap((r) => r.meta?.advisories ?? [`security update ${r.version ?? r.id}`]))];
  const names = fixes.map((r) => r.version ?? r.id).join(', ');
  if (critical) {
    return { allowed: false, needsConfirmation: false, critical: true, advisories, reason: `the signed critical security update ${names} fixed a vulnerability that ${target?.version ?? to} still has: a rollback past a resolved critical fix is never allowed` };
  }
  const confirmed = typeof confirmInsecure === 'string' && advisories.every((a) => confirmInsecure.split(',').map((s) => s.trim()).includes(a));
  return {
    allowed: confirmed, needsConfirmation: !confirmed, critical: false, advisories,
    reason: confirmed ? null : `the signed security update ${names} fixed ${advisories.join(', ')}; rolling back to ${target?.version ?? to} brings it back: confirm explicitly naming the advisories`,
  };
}

/**
 * The rollback security rule for an ACTIVATION (D71, 8.SR M-B): activating a
 * release that is not provably newer than the current one (an older version, or
 * an unversioned side) is a rollback for the rule, whatever path started it
 * (a build from an older tag, a release left on disk): `rollbackSecurity` from
 * the current release to the target. Critical: never; otherwise only with the
 * advisories named (the owner's approval binds them, the audit records them).
 * The same version (a system-patch release of the running base) or a newer one
 * is not checked. Returns rollbackSecurity's result plus `downgrade`.
 */
export function activationSecurity(dataRoot, { to, confirmInsecure } = {}) {
  const ptr = readPointer(dataRoot);
  const cur = ptr?.current ? readRelease(dataRoot, ptr.current) : null;
  const target = readRelease(dataRoot, to);
  const forward = Boolean(cur?.version && target?.version && compareSemver(target.version, cur.version) >= 0);
  if (!cur || !target || forward) return { allowed: true, needsConfirmation: false, critical: false, advisories: [], reason: null, downgrade: false };
  const s = rollbackSecurity(dataRoot, { from: cur.id, to, confirmInsecure });
  const reason = s.reason && `activating ${target.version ?? to} goes back from ${cur.version ?? cur.id}, so the rollback rule applies: ${s.reason}`;
  return { ...s, reason, downgrade: true };
}

/** The pointer rule for a manual rollback: there must be a complete previous release. */
export function rollbackTarget(dataRoot) {
  const ptr = readPointer(dataRoot);
  if (!ptr?.current) refuse('no-release', 'this install does not run from a release (no pointer)');
  if (!ptr.previous) refuse('no-previous', 'there is no previous release to roll back to (a rollback clears it; update to roll forward)');
  if (!readRelease(dataRoot, ptr.previous)) refuse('previous-missing', `the previous release ${ptr.previous} is not on disk or incomplete`);
  return { from: ptr.current, to: ptr.previous };
}

// ── snapshot and restore (Q35) ──────────────────────────────────────────────

function cpTree(src, dst) {
  mkdirSync(dirname(dst), { recursive: true });
  const r = spawnSync('cp', ['-a', '--reflink=auto', src, dst], { encoding: 'utf8' });
  if (r.status !== 0) throw new ActivateError('copy-failed', `cp ${src} ${dst}: ${(r.stderr || r.error?.message || '').trim()}`, { exit: 1 });
}

const sha256File = (f) => createHash('sha256').update(readFileSync(f)).digest('hex');

function filesUnder(top, base) {
  const out = [];
  const walk = (p) => {
    const st = lstatSync(p);
    if (st.isDirectory()) for (const n of readdirSync(p).sort()) walk(join(p, n));
    else if (st.isFile()) out.push({ path: relative(base, p).split(sep).join('/'), sha256: sha256File(p) });
  };
  if (existsSync(top)) walk(top);
  return out;
}

const listDigest = (files) => createHash('sha256').update(JSON.stringify([...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)))).digest('hex');

function assertDataPath(rel) {
  if (typeof rel !== 'string' || !rel || rel.startsWith('/') || rel.split('/').some((s) => s === '..' || s === '')) refuse('bad-path', `a snapshot path must be a relative path under the data root: ${JSON.stringify(rel)}`);
  if (rel === 'releases' || rel.startsWith('releases/') || rel === 'aura/release' || rel.startsWith('aura/release/')) refuse('bad-path', `the release layout is never snapshotted: ${rel}`);
}

/**
 * The data snapshot before the switch (the kernel is stopped: Valkey wrote
 * its dump/AOF on shutdown). `kv/`, the sealed-record generation marks
 * (SEALED_MARKS_DIR), the mode file on Developer -> Normal, plus every
 * path the target's declared migrations touch. Written into `<fromId>-<ts>.tmp`, then renamed: a
 * snapshot is complete or absent.
 */
export function snapshot(dataRoot, { from, to, jobId, paths, now = new Date() }) {
  assertJobId(jobId);
  assertReleaseId(from);
  assertReleaseId(to);
  const L = layout(dataRoot);
  const target = readRelease(dataRoot, to);
  const roots = [...new Set([KV_DIR, SEALED_MARKS_DIR, ...(from === 'developer' ? [SYSTEM_MODE_FILE] : []), ...(paths ?? (target?.migrations ?? []).flatMap((m) => m.paths ?? []))])];
  roots.forEach(assertDataPath);
  const id = `${from}-${compactTs(now)}`;
  const dir = join(L.snapshots, id);
  const tmp = `${dir}.tmp`;
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(join(tmp, 'data'), { recursive: true });
  const present = [];
  for (const rel of roots) {
    const src = join(dataRoot, rel);
    if (!existsSync(src)) continue;
    cpTree(src, join(tmp, 'data', rel));
    present.push(rel);
  }
  const files = filesUnder(join(tmp, 'data'), join(tmp, 'data'));
  const st = readJson(join(dataRoot, BOOT_STATUS));
  const record = {
    v: 1, id, fromRelease: from, toRelease: to, jobId, createdAt: nowIso(now),
    valkeyVersion: st?.kv?.version ?? null, files, sha256: listDigest(files),
  };
  // roots.json: which top paths were taken (and which did not exist yet: restoring removes those).
  writeJsonDurable(join(tmp, 'roots.json'), { roots, present });
  writeJsonDurable(join(tmp, 'snapshot.json'), record);
  renameSync(tmp, dir);
  return record;
}

/** A snapshot's files hash to its record (nothing was changed or lost). */
export function checkSnapshot(dataRoot, snapId) {
  const dir = join(layout(dataRoot).snapshots, snapId);
  const rec = readJson(join(dir, 'snapshot.json'));
  if (!rec || rec.id !== snapId) refuse('no-snapshot', `snapshot ${snapId} not found`);
  const files = filesUnder(join(dir, 'data'), join(dir, 'data'));
  if (listDigest(files) !== rec.sha256) refuse('snapshot-corrupt', `snapshot ${snapId} does not match its record`);
  return rec;
}

/**
 * Put a snapshot back (the kernel must be stopped). What it replaces moves
 * to `<snapshot>/replaced-<ts>/` (recoverable, never deleted here); then
 * the snapshot's copy goes into place and is checked again. A file is replaced
 * in one step: killed at any point, it is the old one or the snapshot's (a
 * missing mode file reads as Developer Mode at the next start of a checkout).
 */
export function restore(dataRoot, { snapshot: snapId, now = new Date() }) {
  if (typeof snapId !== 'string' || !/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,140}$/.test(snapId)) refuse('bad-snapshot', `bad snapshot id ${JSON.stringify(snapId)}`);
  const rec = checkSnapshot(dataRoot, snapId);
  const dir = join(layout(dataRoot).snapshots, snapId);
  const { roots = [KV_DIR], present = roots } = readJson(join(dir, 'roots.json')) ?? {};
  const aside = join(dir, `replaced-${compactTs(now)}`);
  for (const rel of roots) {
    assertDataPath(rel);
    const live = join(dataRoot, rel);
    if (present.includes(rel) && lstatSync(live, { throwIfNoEntry: false })?.isFile() && lstatSync(join(dir, 'data', rel)).isFile()) {
      cpTree(live, join(aside, rel));
      cpTree(join(dir, 'data', rel), `${live}.restoring`);
      renameSync(`${live}.restoring`, live);
      continue;
    }
    if (existsSync(live)) {
      mkdirSync(dirname(join(aside, rel)), { recursive: true });
      renameSync(live, join(aside, rel));
    }
    if (present.includes(rel)) cpTree(join(dir, 'data', rel), live);
  }
  const back = roots.filter((r) => present.includes(r)).flatMap((rel) => filesUnder(join(dataRoot, rel), dataRoot));
  if (listDigest(back) !== rec.sha256) refuse('restore-mismatch', `the restored data does not match snapshot ${snapId}`);
  return { snapshot: snapId, restored: present, replacedKeptAt: relative(dataRoot, aside) };
}

// ── the switch and the hold ─────────────────────────────────────────────────

/** pointer.json → `{current: to, previous: <current>}` (temp + fsync + rename), then writes-held. */
export function switchTo(dataRoot, { to, jobId, snapshot: snapId = null, line, now = new Date() }) {
  assertJobId(jobId);
  if (line !== undefined) assertLine(line);
  const L = layout(dataRoot);
  const ptr = readPointer(dataRoot);
  if (!ptr?.current) refuse('no-release', 'no current release to switch from');
  if (!readRelease(dataRoot, to)) refuse('incomplete', `release ${to} is not complete`);
  if (ptr.current === to) refuse('already-current', `release ${to} is already current`);
  // The hold first: a crash between the two leaves the OLD release held, which the owner sees and accepts.
  holdWrites(dataRoot, { jobId, from: ptr.current, to, snapshot: snapId, now });
  return writePointer(dataRoot, { current: to, previous: ptr.current, jobId, line, now });
}

function assertLine(line) {
  if (typeof line !== 'string' || !LINE_NAME_RE.test(line)) refuse('bad-line', `not a release line: ${JSON.stringify(line)}`);
}

/**
 * The line that belongs to `current` when the caller names none (a rollback, host recovery, an exact version): the
 * kept one of the release it goes back to, else the present one while the version stays in its major.minor, else
 * none (the running version then names its line).
 */
function lineOf(dataRoot, ptr, current) {
  const known = (l) => (typeof l === 'string' && LINE_NAME_RE.test(l) ? l : undefined);
  if (current === ptr?.current) return known(ptr.line);
  if (current === ptr?.previous) return known(ptr.previousLine);
  const series = (id) => seriesOf(readRelease(dataRoot, id)?.version ?? '');
  return ptr?.line && series(current) !== null && series(current) === series(ptr.current) ? known(ptr.line) : undefined;
}

/**
 * The ONE pointer writer (temp + fsync + rename, durable.mjs): the updater's switch and revert and the host
 * recovery (os/release-ctl.sh use|rollback) all write pointer.json through it. The caller holds the lock.
 */
export function writePointer(dataRoot, { current, previous = null, jobId, line, now = new Date() }) {
  assertReleaseId(current);
  if (previous !== null) assertReleaseId(previous);
  // The line and the line of `previous` are in the same file: a release and its line change in one step.
  const ptr = readPointer(dataRoot);
  const next = {
    v: 1, current, previous, switchedAt: nowIso(now), jobId,
    line: line ?? lineOf(dataRoot, ptr, current), previousLine: previous === null ? undefined : lineOf(dataRoot, ptr, previous),
  };
  if (next.line === undefined) delete next.line;
  if (next.previousLine === undefined) delete next.previousLine;
  writeJsonDurable(layout(dataRoot).pointer, next);
  return next;
}

/**
 * Developer → Normal (the mode-switch recreate): the first release becomes current with writes held. Refused
 * when a pointer exists (switching releases is `switchTo`). The caller holds the lock and stopped the kernel.
 */
export function adoptFirst(dataRoot, { to, jobId, snapshot: snapId = null, now = new Date() }) {
  assertJobId(jobId);
  if (readPointer(dataRoot)) refuse('pointer-exists', 'a release is already current: this install runs the Normal layout');
  if (!readRelease(dataRoot, to)) refuse('incomplete', `release ${to} is not complete`);
  holdWrites(dataRoot, { jobId, from: 'developer', to, snapshot: snapId, now });
  return writePointer(dataRoot, { current: to, previous: null, jobId, now });
}

/** The Developer → Normal fallback: the first pointer goes aside (kept, never deleted), the install is Developer again. */
export function abandonFirst(dataRoot, { jobId, now = new Date() }) {
  assertJobId(jobId);
  const ptr = readPointer(dataRoot);
  if (!ptr) return { removed: false };
  if (ptr.previous) refuse('not-first', 'the pointer has a previous release: this is not a first release to abandon');
  const aside = `${layout(dataRoot).pointer}.abandoned-${compactTs(now)}`;
  renameSync(layout(dataRoot).pointer, aside);
  return { removed: true, keptAt: relative(dataRoot, aside) };
}

/** Roll the pointer back: `{current: previous, previous: null}` (a second rollback has no target). */
export function revert(dataRoot, { jobId, now = new Date() }) {
  assertJobId(jobId);
  const ptr = readPointer(dataRoot);
  if (!ptr?.current) refuse('no-release', 'no pointer');
  if (!ptr.previous) refuse('no-previous', 'there is no previous release to go back to');
  if (!readRelease(dataRoot, ptr.previous)) refuse('previous-missing', `the previous release ${ptr.previous} is not complete`);
  return writePointer(dataRoot, { current: ptr.previous, previous: null, jobId, now });
}

export function holdWrites(dataRoot, { jobId, from = null, to = null, snapshot: snapId = null, now = new Date() }) {
  const f = layout(dataRoot).writesHeld;
  mkdirSync(dirname(f), { recursive: true });
  const m = { v: WRITES_HELD_VERSION, jobId, from, to, snapshot: snapId, at: nowIso(now) };
  writeJsonDurable(f, m);
  return m;
}

/** Remove the hold marker (the accept-writes route, or the updater's fallback). */
export function releaseHold(dataRoot) {
  const f = layout(dataRoot).writesHeld;
  try { unlinkSync(f); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}

// ── health (step 9) ─────────────────────────────────────────────────────────

/**
 * The new kernel's verdict from status.json: a boot that started after
 * `since`, `kernelReadyAt` set, no boot error, and every service app
 * `resumed` with a `readyAt`. `{ ok, waiting: [...], failed?: reason }`.
 */
export function health(dataRoot, { since }) {
  return healthFromStatus(readJson(join(dataRoot, BOOT_STATUS)), { since });
}

/** The verdict from the kernel's boot status (aura/boot/status.json) itself: also for a caller that reads it another way. */
export function healthFromStatus(st, { since } = {}) {
  if (!st) return { ok: false, waiting: ['status.json'] };
  if (since && (!st.startedAt || st.startedAt < since)) return { ok: false, waiting: ['a boot after the switch'] };
  if (st.error) return { ok: false, waiting: [], failed: `the kernel boot failed: ${String(st.error).slice(0, 300)}` };
  if (st.stoppedAt && st.stoppedAt >= st.startedAt) return { ok: false, waiting: ['kernel (stopped)'] };
  if (!st.kernelReadyAt) return { ok: false, waiting: ['kernel'] };
  const waiting = Object.entries(st.services ?? {}).filter(([, s]) => s.state !== 'resumed' || !s.readyAt).map(([app, s]) => `${app} (${s.state})`);
  return { ok: waiting.length === 0, waiting, acceptingWrites: st.acceptingWrites === true, systemId: st.systemId ?? null };
}

// ── accept writes (step 10) ─────────────────────────────────────────────────

/**
 * The updater's accept-writes call: a one-time operator ticket for exactly
 * this request (core setupTickets, from the trusted tree's built core), then
 * the POST. If the API cannot be reached after a healthy probe, the marker is
 * removed directly (the shell re-reads it) and the result says so.
 */
export async function accept(dataRoot, { jobId, trustedTree, url = 'http://aura-shell:3000', fetchImpl = globalThis.fetch, ticket } = {}) {
  assertJobId(jobId);
  const held = readWritesHeld(dataRoot);
  if (!held) return { ok: true, via: 'none', note: 'writes were already accepted' };
  if (held.jobId && held.jobId !== jobId) refuse('not-this-job', `the hold belongs to job ${held.jobId}, not ${jobId}`);
  let code = null;
  try {
    code = ticket ? await ticket() : await operatorTicket(dataRoot, trustedTree, 'POST', ACCEPT_WRITES_PATH);
  } catch (e) {
    code = null;
    process.stderr.write(`[activate] no operator ticket (${e.message}); falling back to the marker\n`);
  }
  if (code) {
    try {
      const res = await fetchImpl(`${url}${ACCEPT_WRITES_PATH}`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-aura-operator': code }, body: JSON.stringify({ jobId }),
      });
      if (res.ok) return { ok: true, via: 'api' };
      const body = await res.text().catch(() => '');
      // A refusal is an answer: never override it with the marker.
      if (res.status !== 503 && res.status < 500) refuse('accept-refused', `accept-writes answered ${res.status}: ${body.slice(0, 300)}`);
    } catch (e) {
      if (e instanceof ActivateError) throw e;
    }
  }
  releaseHold(dataRoot);
  return { ok: true, via: 'marker', note: 'the accept-writes API was unreachable after a healthy probe: the marker was removed (the shell re-reads it)' };
}

async function operatorTicket(dataRoot, trustedTree, method, path) {
  if (!trustedTree) throw new Error('no trusted tree');
  const mod = await import(pathToFileURL(join(trustedTree, 'packages/core/dist/auth/setupTickets.js')).href);
  return mod.createSetupTicket(dataRoot, { purpose: 'operator', subject: mod.operatorRequestSubject(method, path) }).code;
}

// ── system apps that changed (step 11) ──────────────────────────────────────

/** App components whose source tree differs between two release records (or that are new). */
export function changedApps(fromRec, toRec) {
  const trees = (r) => new Map((r?.components?.source ?? []).filter((c) => c.kind === 'app').map((c) => [c.name, c.tree]));
  const a = trees(fromRec);
  return [...trees(toRec)].filter(([name, tree]) => a.get(name) !== tree).map(([name]) => name);
}

// ── the lock for a whole job ────────────────────────────────────────────────

/** Takes the system lock for `jobId` (lock.mjs: heartbeat every 30 s while this process lives). */
export function takeLock(dataRoot, { jobId, by = 'system.release.activate' }) {
  assertJobId(jobId);
  try { return acquireLock(layout(dataRoot).lock, { jobId, by }); } catch (e) {
    if (e instanceof LockError) throw new ActivateError(e.code, e.message, { detail: e.holder });
    throw e;
  }
}

// ── after accepting writes: the crash-loop guard (owner approval 2026-12-14; Q35, D7, D80) ──
//
// Before writes are accepted the detached updater rolls back release AND data. After that point nothing watched a
// release that crash-loops: release-entry.sh (every boot of the Normal layout, before node starts) asks `boot-guard`.
// A boot of the current release counts until it stays up STABLE_AFTER_S (release-entry.sh then calls `boot-stable`)
// or ends with a clean kernel stop (status.json stoppedAt, D77); CRASH_LOOP_BOOTS such boots in a row are a crash
// loop. Then, and only for an activation that accepted writes (no writes-held marker, no release job running), the
// SOFTWARE release goes back to the previous one with the data kept, when the persisted state is provably readable by
// it (afterWritesCompat); otherwise the boot holds (fail closed: neither release runs on the data) until the owner
// recovers through the host path (release-ctl.sh rollback | use | retry). Either way one job in aura/update records it
// (the boot report audits and notifies it) and offers the activation's snapshot as the owner's data-restore choice
// (`aura release rollback --restore-data`, Q35). Idempotent: the record is keyed by the pointer, so a decision is
// taken once per activation and a held decision is repeated, never re-taken.

/** The boot record of the current release (release-entry.sh's guard): `{ v, key, release, jobId, boots[], held }`. */
export const BOOT_RECORD = 'aura/boot/release-boots.json';
/** Unstable boots in a row of an accepted release before the guard acts. */
export const CRASH_LOOP_BOOTS = 3;
/** A boot that stays up this long is stable (release-entry.sh's timer). */
export const STABLE_AFTER_S = 120;
/** The updater's job directory (core SelfUpdater jobsDir): the guard's decision is a job there. */
export const UPDATE_JOBS_DIR = 'aura/update';

/** The source file a revision declares its persisted data format in (the builder copies it into release.json). */
export const PERSISTED_FORMAT_FILE = 'os/release/persisted-format.json';

/**
 * The persisted-format declaration `{ persistedFormat, migrations }` of a release record or of the source file:
 * `persistedFormat` a positive integer (bumped by every change to what AuraOS persists: KV keys/values, files under
 * the data root), `migrations` an explicit array (`[]` = this revision declares no data migration). Null when either
 * is missing or malformed: absent is not "none".
 */
export function persistedFormatOf(x) {
  const v = x?.persistedFormat;
  if (!Number.isSafeInteger(v) || v < 1 || !Array.isArray(x?.migrations)) return null;
  if (!x.migrations.every((m) => typeof m?.id === 'string' && m.id && Array.isArray(m.paths))) return null;
  return { persistedFormat: v, migrations: x.migrations.map((m) => ({ id: m.id, paths: [...m.paths] })) };
}

/**
 * Can release `to` (the previous one) run on the data release `from` wrote after it accepted writes? Only on positive
 * evidence (owner 2026-12-14: verify backward compatibility, else fail closed): both records declare their persisted
 * format explicitly (persistedFormat + migrations[], persistedFormatOf) and the format is the same, `from` declares no
 * data migration `to` lacks, the same shell image (Valkey, Node and the base), the app contract and ARI recorded in
 * both and not newer in `from`, and the Valkey version recorded at the switch snapshot equal to the one that runs now.
 * A missing, unknown or unrecorded marker is not proof: `{ compatible: false }` with the reasons.
 */
export function afterWritesCompat(dataRoot, { from, to, snapshotRecord = null }) {
  const reasons = [];
  const b = readRelease(dataRoot, from);
  const a = readRelease(dataRoot, to);
  if (!a) return { compatible: false, reasons: [`the previous release ${to} is not on disk or incomplete`] };
  if (!b) return { compatible: false, reasons: [`the release ${from} has no record: what it wrote cannot be judged`] };
  if (!a.images?.shell || a.images.shell !== b.images?.shell) reasons.push(`the shell image changes (${b.images?.shell ?? '?'} → ${a.images?.shell ?? '?'}): its Valkey and runtime are not proven to read data ${from} wrote`);
  const fb = persistedFormatOf(b), fa = persistedFormatOf(a);
  if (!fb) reasons.push(`${from} does not declare its persisted format (persistedFormat, migrations[]): what it wrote is unknown`);
  if (!fa) reasons.push(`${to} does not declare its persisted format (persistedFormat, migrations[]): what it reads is unknown`);
  if (fb && fa) {
    if (fb.persistedFormat !== fa.persistedFormat) reasons.push(`${from} persists format ${fb.persistedFormat}, ${to} format ${fa.persistedFormat}`);
    const known = new Set(fa.migrations.map((m) => m.id));
    const newer = fb.migrations.map((m) => m.id).filter((id) => !known.has(id));
    if (newer.length) reasons.push(`${from} declares data migrations ${newer.join(', ')} that ${to} does not know`);
  }
  for (const k of ['auraContract', 'ari']) {
    const x = b[k], y = a[k];
    if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) reasons.push(`${k} is not recorded in both releases (${from} ${x ?? 'none'}, ${to} ${y ?? 'none'})`);
    else if (x > y) reasons.push(`${from} implements ${k} ${x}, ${to} ${y}: records written under it may not be readable`);
  }
  const st = readJson(join(dataRoot, BOOT_STATUS));
  const vNow = st?.kv?.version ?? null, vThen = snapshotRecord?.valkeyVersion ?? null;
  if (!vNow || !vThen) reasons.push(`the Valkey version is not recorded ${!snapshotRecord ? `(no snapshot of the switch to ${from})` : !vThen ? 'at the switch snapshot' : 'in the boot status'}`);
  else if (vNow !== vThen) reasons.push(`Valkey ${vNow} wrote the data; ${to} ran Valkey ${vThen}`);
  return { compatible: reasons.length === 0, reasons };
}

/** The activation snapshot of the switch INTO `current` (taken from `previous`, by the pointer's job): the restore offer. */
function switchSnapshot(dataRoot, { current, previous, jobId }) {
  return listSnapshots(dataRoot).find((s) => s.toRelease === current && s.fromRelease === previous && (!jobId || s.jobId === jobId)) ?? null;
}

function writeGuardJob(dataRoot, job) {
  mkdirSync(join(dataRoot, UPDATE_JOBS_DIR), { recursive: true });
  writeJsonDurable(join(dataRoot, UPDATE_JOBS_DIR, `${job.id}.json`), job);
  return job;
}

/** The release-script checklist keys a guard job fills (core RELEASE_STEPS order; the rest is skipped). */
const GUARD_STEPS = ['action', 'drain', 'build', 'mounts', 'verify', 'stop', 'snapshot', 'switch', 'restore', 'start', 'health', 'accept', 'rollback', 'complete'];

function guardJob({ id, from, to, snap, now, rolledBack, reason, compat }) {
  const at = nowIso(now);
  const offer = snap ? { snapshot: snap.id, createdAt: snap.createdAt, command: 'aura release rollback --restore-data', note: `restoring the data snapshot from ${snap.createdAt} loses every change since then (Q35): the owner's choice` } : null;
  const steps = GUARD_STEPS.map((key) => ({ key, status: 'skipped', at }));
  const set = (key, status, detail) => Object.assign(steps.find((s) => s.key === key), { status, detail });
  set('action', 'done', `automatic rollback after a crash loop: ${from} → ${to}, data kept`);
  set('verify', rolledBack ? 'done' : 'failed', rolledBack ? `${to} re-verified; the data is readable by it` : reason);
  set('switch', rolledBack ? 'done' : 'skipped', rolledBack ? `${from} → ${to}` : 'held: nothing switched');
  set('restore', 'skipped', offer ? `data kept; the owner may restore snapshot ${offer.snapshot}` : 'data kept; no snapshot of the switch to restore');
  set('rollback', rolledBack ? 'done' : 'failed', rolledBack ? `${to} runs with the data ${from} wrote` : 'held for the owner');
  set('complete', 'failed', rolledBack ? `rolled back — ${from} crash-looped after accepting writes; ${to} runs, the data was kept` : `held — ${from} crash-loops and ${to} cannot safely run on its data`);
  return {
    id, phase: rolledBack ? 'rolled-back' : 'failed', startedAt: at, finishedAt: at, mode: 'rollback', branch: '', dryRun: false,
    automatic: true, afterWrites: true, held: !rolledBack, fromRelease: from, toRelease: to,
    snapshot: snap?.id ?? null, restoreData: false, dataRestoreOffer: offer, compatibility: compat,
    error: rolledBack ? `${from} crash-looped after accepting writes` : reason,
    steps,
    log: [rolledBack
      ? `rolled-back: ${from} crash-looped after accepting writes; ${to} runs with the data kept${offer ? ` (data restore offered: snapshot ${offer.snapshot}, ${offer.command})` : ''}`
      : `held: ${from} crash-loops after accepting writes; not rolled back: ${reason}. Owner recovery: release-ctl.sh rollback | use <id> | retry (host), then ${offer ? `optionally ${offer.command}` : 'no data restore is possible'}`],
  };
}

/**
 * release-entry.sh's guard, once per boot attempt of the current release (before node). Returns
 * `{ action: 'boot' | 'rolled-back' | 'hold', release, ... }`: `boot` the current release, `rolled-back` boot the
 * pointer's new current (the previous release), `hold` start nothing.
 */
export function bootGuard(dataRoot, { now = new Date(), threshold = CRASH_LOOP_BOOTS } = {}) {
  const L = layout(dataRoot);
  const ptr = readPointer(dataRoot);
  if (!ptr?.current) return { action: 'boot', release: null };
  const file = join(dataRoot, BOOT_RECORD);
  const key = `${ptr.current}@${ptr.jobId ?? ''}`;
  let r = readJson(file);
  if (!r || r.v !== 1 || r.key !== key) r = { v: 1, key, release: ptr.current, jobId: ptr.jobId ?? null, boots: [], held: null };
  if (r.held) return { action: 'hold', release: ptr.current, jobId: r.held.jobId, reason: r.held.reason };
  // A clean kernel stop after the last counted boot (D77: docker stop, a planned restart) is no crash.
  const st = readJson(join(dataRoot, BOOT_STATUS));
  const last = r.boots[r.boots.length - 1];
  if (last && st?.stoppedAt && st.stoppedAt >= last) r.boots = [];
  r.boots = [...r.boots, nowIso(now)].slice(-(threshold + 1));
  mkdirSync(dirname(file), { recursive: true });
  writeJsonDurable(file, r);
  const crashes = r.boots.length - 1;
  if (crashes < threshold) return { action: 'boot', release: ptr.current, crashes };
  // Not this guard's: an activation that never accepted writes (the updater, or the owner's held choice), a running job.
  if (readWritesHeld(dataRoot)) return { action: 'boot', release: ptr.current, crashes, note: 'writes are held: the activation decides' };
  const lk = lockStatus(L.lock, { now: now.getTime() });
  if (lk.held && !lk.stale) return { action: 'boot', release: ptr.current, crashes, note: 'a release job holds the lock' };
  if (!ptr.previous) return { action: 'boot', release: ptr.current, crashes, note: 'no previous release to go back to' };
  const from = ptr.current, to = ptr.previous;
  const id = newJobId(now);
  const snap = switchSnapshot(dataRoot, { current: from, previous: to, jobId: ptr.jobId });
  const hold = (reason, compat = null) => {
    const job = writeGuardJob(dataRoot, guardJob({ id, from, to, snap, now, rolledBack: false, reason, compat }));
    r.held = { jobId: job.id, reason, at: nowIso(now) };
    writeJsonDurable(file, r);
    return { action: 'hold', release: from, jobId: job.id, reason, crashes };
  };
  try { verifyRelease(dataRoot, to, { trustedTree: L.release(from) }); } catch (e) {
    if (!(e instanceof ActivateError) && !(e instanceof ReleaseVerifyError)) throw e;
    return hold(`the previous release ${to} cannot be run: ${e.message}`);
  }
  // An automatic rollback never confirms a security advisory (5b answer 1): going back past one is the owner's.
  const sec = rollbackSecurity(dataRoot, { from, to });
  if (!sec.allowed) return hold(`going back to ${to} needs the owner: ${sec.reason}`);
  const compat = afterWritesCompat(dataRoot, { from, to, snapshotRecord: snap });
  if (!compat.compatible) return hold(`the data ${from} wrote is not proven readable by ${to}: ${compat.reasons.join('; ')}`, compat);
  let lock;
  try { lock = acquireLock(L.lock, { jobId: id, by: 'system.release.after-writes-rollback', autoHeartbeat: false }); } catch (e) {
    if (e instanceof LockError) return { action: 'boot', release: from, crashes, note: `the lock is busy: ${e.message}` };
    throw e;
  }
  try {
    writeGuardJob(dataRoot, guardJob({ id, from, to, snap, now, rolledBack: true, compat }));
    writePointer(dataRoot, { current: to, previous: null, jobId: id, now });
  } finally { lock.release(); }
  return { action: 'rolled-back', release: to, from, jobId: id, snapshot: snap?.id ?? null, crashes };
}

/** release-entry.sh's timer: this boot stayed up, so the release is not crash-looping (the count starts again). */
export function bootStable(dataRoot) {
  const file = join(dataRoot, BOOT_RECORD);
  const r = readJson(file);
  if (!r || r.held || !r.boots?.length) return false;
  writeJsonDurable(file, { ...r, boots: [] });
  return true;
}

/**
 * The owner's data restore after an after-writes rollback (Q35): when the newest release job is such a rollback (or
 * its held decision the owner then resolved by going back on the host) INTO the current release, its activation
 * snapshot, restored in place without a release switch. Null otherwise (never a snapshot across two updates).
 */
export function afterWritesRestore(dataRoot) {
  const ptr = readPointer(dataRoot);
  const dir = join(dataRoot, UPDATE_JOBS_DIR);
  if (!ptr?.current || !existsSync(dir)) return null;
  const last = readdirSync(dir).filter((n) => n.endsWith('.json')).sort().pop();
  const job = last ? readJson(join(dir, last)) : null;
  if (!job?.afterWrites || job.toRelease !== ptr.current || !job.snapshot) return null;
  if (ptr.previous) return null;
  const snap = listSnapshots(dataRoot).find((s) => s.id === job.snapshot);
  if (!snap || snap.fromRelease !== ptr.current) return null;
  return { from: ptr.current, to: ptr.current, snapshot: snap.id, createdAt: snap.createdAt, jobId: job.id, restoreOnly: true };
}

// ── CLI ─────────────────────────────────────────────────────────────────────

const out = (o) => process.stdout.write(`${JSON.stringify(o, null, 2)}\n`);
const str = (v) => (typeof v === 'string' ? v : undefined);

export async function main(argv = process.argv.slice(2)) {
  const a = parseArgs(argv, []);
  const [cmd] = a._;
  const data = str(a.data);
  const usage = () => { process.stderr.write('usage: activate.mjs status|hold-lock|verify|preflight|rollback-check|snapshot|switch|health|accept|revert|restore|release-hold … (see the file header)\n'); return 64; };
  if (!data) return usage();
  try {
    switch (cmd) {
      case 'status': out({ ok: true, ...status(data) }); return 0;
      case 'hold-lock': {
        const lock = takeLock(data, { jobId: str(a.job), by: str(a.by) ?? 'system.release.activate' });
        out({ ok: true, jobId: lock.jobId, brokeStale: lock.brokeStale?.jobId ?? null });
        await new Promise((resolve) => {
          const stop = () => { lock.release(); resolve(); };
          process.once('SIGTERM', stop);
          process.once('SIGINT', stop);
          // Hold while the job runs; a lost lock (stale takeover) ends the holder.
          const t = setInterval(() => { if (!lock.owned()) { clearInterval(t); resolve(); } }, 5_000);
        });
        return 0;
      }
      case 'verify': {
        const r = verifyRelease(data, str(a.id), { trustedTree: str(a.trusted) });
        out({ ok: true, id: r.record.id, provenance: r.record.provenance, signed: Boolean(r.meta), binding: bindingOf(r.record) });
        return 0;
      }
      case 'preflight': {
        const r = preflight(data, { id: str(a.id), trustedTree: str(a.trusted), channel: str(a.channel) ?? 'signed', confirmInsecure: str(a['confirm-insecure']) });
        out({ ok: r.blockers.length === 0, blockers: r.blockers, warnings: r.warnings, binding: r.binding, securityUpdate: r.record?.meta?.securityUpdate === true });
        return r.blockers.length ? 3 : 0;
      }
      case 'activation-check': {
        // The detached updater's release mode re-checks D71 on the trusted side (8.SR M-B).
        const s = activationSecurity(data, { to: str(a.to), confirmInsecure: str(a['confirm-insecure']) });
        if (!s.allowed) { out({ ok: false, to: str(a.to), ...s }); return 3; }
        // D94 infraDigest, re-checked on the trusted side too (the config may change between the approval and the switch).
        const infra = infraCheck(data, readRelease(data, str(a.to)) ?? { id: str(a.to), infraDigest: null });
        if (infra) { out({ ok: false, to: str(a.to), ...s, allowed: false, code: infra.code, reason: infra.message }); return 3; }
        out({ ok: true, to: str(a.to), ...s });
        return 0;
      }
      case 'rollback-check': {
        const t = rollbackTarget(data);
        const s = rollbackSecurity(data, { ...t, confirmInsecure: str(a['confirm-insecure']) });
        out({ ok: s.allowed, ...t, ...s });
        return s.allowed ? 0 : 3;
      }
      case 'snapshot': {
        const ptr = readPointer(data);
        out({ ok: true, ...snapshot(data, { from: str(a.from) ?? ptr?.current, to: str(a.to), jobId: str(a.job) }) });
        return 0;
      }
      case 'switch': out({ ok: true, pointer: switchTo(data, { to: str(a.to), jobId: str(a.job), snapshot: str(a.snapshot) ?? null, line: str(a.line) }) }); return 0;
      case 'health': { const h = health(data, { since: str(a.since) }); out(h); return h.ok ? 0 : (h.failed ? 1 : 2); }
      case 'accept': out(await accept(data, { jobId: str(a.job), trustedTree: str(a.trusted), url: str(a.url) })); return 0;
      case 'adopt-first': out({ ok: true, pointer: adoptFirst(data, { to: str(a.to), jobId: str(a.job), snapshot: str(a.snapshot) ?? null }) }); return 0;
      case 'abandon-first': out({ ok: true, ...abandonFirst(data, { jobId: str(a.job) }) }); return 0;
      case 'revert': out({ ok: true, pointer: revert(data, { jobId: str(a.job) }) }); return 0;
      case 'restore': out({ ok: true, ...restore(data, { snapshot: str(a.snapshot) }) }); return 0;
      case 'release-hold': out({ ok: true, removed: releaseHold(data) }); return 0;
      case 'boot-guard': out({ ok: true, ...bootGuard(data, { ...(a.threshold ? { threshold: Number(a.threshold) } : {}) }) }); return 0;
      case 'boot-stable': out({ ok: true, cleared: bootStable(data) }); return 0;
      default: return usage();
    }
  } catch (e) {
    if (e instanceof ActivateError) { out({ ok: false, code: e.code, error: e.message, ...(e.detail ? { detail: e.detail } : {}) }); return e.exit; }
    if (e instanceof ReleaseVerifyError) { out({ ok: false, code: `verify-${e.code}`, error: e.message }); return 3; }
    if (/^bad (job|release) id/.test(e.message)) { out({ ok: false, code: 'usage', error: e.message }); return 64; }
    throw e;
  }
}

if (isMainModule(import.meta.url)) process.exitCode = await main();
