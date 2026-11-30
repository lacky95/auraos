/**
 * D121 D-8, owner decision 2026-11-30 (option B of OFFLINE-REIDENTIFY.md): the
 * authorized OFFLINE reidentify of an isolated copy, before its first runtime
 * start. Runtime-independent and file-only (Foundation): whether a runtime is
 * reachable is asked of the runtime (the caller hands `runtimeReachable` in;
 * the container runtime answers it in `runtimes/container/ownership.ts`), and
 * the identity change itself is `reidentifyData`, handed in as well.
 *
 *   <data>/aura/copy/scrubbed.json        the copy-provenance marker, written by the copy tooling OUTSIDE
 *                                         AuraOS (auraos-e2e copy-scrub): v2 = { v: 2, purpose: 'isolated-copy',
 *                                         exportId, at, source: { systemId, publicKey } }
 *   <data>/aura/copy/reidentify.journal   the offline reidentify in progress (atomic; survives interruption)
 *   <data>/aura/copy/reidentified.json    its result: { v: 1, mode, exportId, previous, current, at, auditedAt }
 *
 * Rules:
 *   - a pending copy (marker v2, no result, or a journal) never starts its kernel (`pendingCopyGate`, checked
 *     by the boot entry scripts and the kernel's first boot step);
 *   - the offline reidentify runs only when the marker names this exact export and source systemId, the
 *     current system.json still holds the source id, NO runtime is reachable from here, and the copy was never
 *     started (no runtime owner record; status.json, if any, is the source's and not newer than the marker);
 *   - it is single use, journaled (an interrupted run resumes, never repeats a completed one), and audited at
 *     the copy's first boot (`takeOfflineCopyAudit`);
 *   - it never inspects, modifies, adopts or deletes any runtime resource (it has no runtime access at all);
 *   - a /data without the v2 marker (an ordinary installation, a backup restore) is untouched by all of this.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EXPORT_ID = /^[0-9]{8}T[0-9]{6}Z-[a-z0-9]{6}$/;

export const COPY_MARKER = 'aura/copy/scrubbed.json';
export const COPY_JOURNAL = 'aura/copy/reidentify.journal';
export const COPY_RESULT = 'aura/copy/reidentified.json';
const OWNER_RECORD = 'aura/runtime/owner.json';
const BOOT_STATUS = 'aura/boot/status.json';
const SYSTEM_JSON = 'aura/system.json';

export interface CopyMarker { v: number; purpose?: string; exportId: string; at: string; source: { systemId: string } }
export interface CopyJournal { v: 1; exportId: string; sourceSystemId: string; startedAt: string }
export interface CopyResult { v: 1; mode: 'offline-copy'; exportId: string; previous: string; current: string; at: string; auditedAt: string | null }

export type OfflineCopyRefusal =
  | 'no-marker' | 'marker-not-isolated-copy' | 'export-mismatch' | 'source-mismatch' | 'identity-not-source'
  | 'runtime-reachable' | 'copy-started' | 'already-reidentified' | 'journal-mismatch';

/** A refusal of the offline path, by code (D105 shape: callers read `code`). */
export class OfflineCopyError extends Error {
  constructor(readonly code: OfflineCopyRefusal, message: string) { super(message); this.name = 'OfflineCopyError'; }
}

const readJson = <T>(file: string): T | null => { try { return JSON.parse(readFileSync(file, 'utf-8')) as T; } catch { return null; } };

/** Write a JSON file durably: temp file, fsync, rename, fsync the directory. */
function writeJsonDurable(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = openSync(tmp, 'w', 0o600);
  try { writeSync(fd, `${JSON.stringify(value, null, 2)}\n`); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, file);
  try { const d = openSync(dirname(file), 'r'); try { fsyncSync(d); } finally { closeSync(d); } } catch { /* best effort */ }
}

/** The marker, when it is a v2 isolated-copy marker; null otherwise (no marker, v1, unreadable). */
export function readCopyMarker(dataDir: string): CopyMarker | null {
  const m = readJson<CopyMarker>(join(dataDir, COPY_MARKER));
  if (!m || typeof m !== 'object' || (m.v ?? 0) < 2 || m.purpose !== 'isolated-copy') return null;
  if (typeof m.exportId !== 'string' || !EXPORT_ID.test(m.exportId) || typeof m.at !== 'string' || Number.isNaN(Date.parse(m.at))) return null;
  if (!m.source || typeof m.source.systemId !== 'string' || !UUID.test(m.source.systemId)) return null;
  return m;
}

export const readCopyResult = (dataDir: string): CopyResult | null => readJson<CopyResult>(join(dataDir, COPY_RESULT));

/**
 * Why this /data must not start a kernel or runtime, or null. A pending isolated copy (a v2 marker without a
 * completed offline reidentify, or with an interrupted one) never starts: it would come up under its source's
 * identity on whatever runtime it sees. An unreadable marker with a v2/purpose is treated as pending (fail closed).
 */
export function pendingCopyGate(dataDir: string): string | null {
  const markerFile = join(dataDir, COPY_MARKER);
  if (!existsSync(markerFile)) return null;
  const raw = readJson<Partial<CopyMarker>>(markerFile);
  if (raw && (raw.v ?? 0) < 2 && raw.purpose === undefined) return null; // a v1 marker (copies made before option B)
  if (raw && raw.purpose !== undefined && raw.purpose !== 'isolated-copy') return null;
  if (existsSync(join(dataDir, COPY_JOURNAL))) return 'an offline reidentify of this isolated copy was interrupted: run `aura system reidentify --offline-copy <exportId> --source-system-id <id>` again before starting it';
  const result = readCopyResult(dataDir);
  if (!result || result.mode !== 'offline-copy' || result.exportId !== raw?.exportId) {
    return 'this /data is an isolated copy that was not reidentified yet: run `aura system reidentify --offline-copy <exportId> --source-system-id <id>` (no runtime reachable) before its first start';
  }
  return null;
}

interface Checks { exportId: string; sourceSystemId: string; runtimeReachable: () => boolean }

/** The preconditions of the offline path, or the first refusal (pure over the files and the probe). */
export function offlineCopyPreconditions(dataDir: string, o: Checks): { ok: true; marker: CopyMarker; resume: boolean } | { ok: false; code: OfflineCopyRefusal; message: string } {
  const refuse = (code: OfflineCopyRefusal, message: string) => ({ ok: false as const, code, message });
  const marker = readCopyMarker(dataDir);
  if (!marker) {
    return existsSync(join(dataDir, COPY_MARKER))
      ? refuse('marker-not-isolated-copy', `${COPY_MARKER} is no isolated-copy marker (v2, purpose isolated-copy): the offline path is only for copies made by the copy tooling`)
      : refuse('no-marker', `no ${COPY_MARKER}: this /data is no isolated copy; use the ordinary reidentify (it inspects the runtime)`);
  }
  if (marker.exportId !== o.exportId) return refuse('export-mismatch', `the marker names export ${marker.exportId}, not ${o.exportId}`);
  if (marker.source.systemId !== o.sourceSystemId) return refuse('source-mismatch', `the marker names source systemId ${marker.source.systemId}, not ${o.sourceSystemId}`);
  const done = readCopyResult(dataDir);
  if (done && done.exportId === marker.exportId) return refuse('already-reidentified', `this copy was already reidentified offline (${done.previous} -> ${done.current} at ${done.at}): never repeated`);
  if (o.runtimeReachable()) return refuse('runtime-reachable', 'a container runtime is reachable from here: use the ordinary reidentify, which inspects it (the offline path never replaces an inspection that is possible)');
  if (existsSync(join(dataDir, OWNER_RECORD))) return refuse('copy-started', `${OWNER_RECORD} exists: this copy was started on a runtime`);
  const journal = readJson<CopyJournal>(join(dataDir, COPY_JOURNAL));
  if (journal && (journal.exportId !== marker.exportId || journal.sourceSystemId !== marker.source.systemId)) {
    return refuse('journal-mismatch', `${COPY_JOURNAL} belongs to another export or source: inspect it, nothing was changed`);
  }
  const status = readJson<{ systemId?: unknown; kernelReadyAt?: unknown }>(join(dataDir, BOOT_STATUS));
  if (status) {
    if (status.systemId !== undefined && status.systemId !== null && status.systemId !== marker.source.systemId) {
      return refuse('copy-started', `${BOOT_STATUS} names systemId ${String(status.systemId)}: this copy was started`);
    }
    const ready = typeof status.kernelReadyAt === 'string' ? Date.parse(status.kernelReadyAt) : NaN;
    if (!Number.isNaN(ready) && ready > Date.parse(marker.at)) return refuse('copy-started', `${BOOT_STATUS} shows a kernel start after the copy was made`);
  }
  // An interrupted run may already have replaced system.json: the journal (same export and source) resumes it.
  if (!journal) {
    const sys = readJson<{ systemId?: unknown }>(join(dataDir, SYSTEM_JSON));
    if (!sys || sys.systemId !== marker.source.systemId) return refuse('identity-not-source', `${SYSTEM_JSON} does not hold the source systemId ${marker.source.systemId}: not the copy the marker describes`);
  }
  return { ok: true, marker, resume: Boolean(journal) };
}

/**
 * The offline reidentify. Journal first (atomic), then the identity change (`reidentify`: reidentifyData, which
 * stages and commits its own keys), then the result (atomic) and the journal removed. An interruption leaves the
 * journal: the copy stays gated and the same command resumes; a completed run is never repeated.
 */
export async function offlineCopyReidentify<R extends { systemId: { previous: string | null; current: string } }>(
  dataDir: string, o: Checks & { reidentify: () => Promise<R>; now?: () => Date },
): Promise<{ report: R; result: CopyResult; resumed: boolean }> {
  const pre = offlineCopyPreconditions(dataDir, o);
  if (!pre.ok) throw new OfflineCopyError(pre.code, pre.message);
  const now = o.now ?? (() => new Date());
  if (!pre.resume) writeJsonDurable(join(dataDir, COPY_JOURNAL), { v: 1, exportId: pre.marker.exportId, sourceSystemId: pre.marker.source.systemId, startedAt: now().toISOString() } satisfies CopyJournal);
  const report = await o.reidentify();
  const result: CopyResult = {
    v: 1, mode: 'offline-copy', exportId: pre.marker.exportId, previous: pre.marker.source.systemId, current: report.systemId.current,
    at: now().toISOString(), auditedAt: null,
  };
  writeJsonDurable(join(dataDir, COPY_RESULT), result);
  rmSync(join(dataDir, COPY_JOURNAL), { force: true });
  return { report, result, resumed: pre.resume };
}

/** At the copy's first boot: the result still to be audited (null when there is none or it was audited). */
export function pendingOfflineCopyAudit(dataDir: string): CopyResult | null {
  const r = readCopyResult(dataDir);
  return r && r.mode === 'offline-copy' && !r.auditedAt ? r : null;
}

/** Marks the result audited (after the audit row was written; at-least-once: a crash in between writes it again). */
export function markOfflineCopyAudited(dataDir: string, at: Date = new Date()): void {
  const r = readCopyResult(dataDir);
  if (r && !r.auditedAt) writeJsonDurable(join(dataDir, COPY_RESULT), { ...r, auditedAt: at.toISOString() });
}
