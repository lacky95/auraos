// D121 D-8 option B (owner, 2026-11-30): the offline reidentify of an isolated copy (system/copyProvenance.ts):
// its preconditions one by one, the journal (resume after interruption, never a repeat), the boot gate, the
// first-boot audit, and that an ordinary /data (no marker; a backup restore) is untouched.
// Run via: node tools/run-tests.mjs --only=core
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  offlineCopyPreconditions, offlineCopyReidentify, OfflineCopyError, pendingCopyGate, pendingOfflineCopyAudit, markOfflineCopyAudited,
  readCopyMarker, ensureSystemIdentity, COPY_JOURNAL, COPY_RESULT,
} from '../dist/index.js';
import { containerRuntimeReachable } from '../dist/runtimes/container/ownership.js';

const SRC = '11111111-2222-4333-8444-555555555555';
const NEW = '99999999-8888-4777-8666-555555555555';
const EXPORT = '20261130T120000Z-abc123';
const MARKER_AT = '2026-11-30T12:00:00.000Z';
const marker = (over = {}) => ({ v: 2, purpose: 'isolated-copy', exportId: EXPORT, at: MARKER_AT, source: { systemId: SRC, publicKey: 'pk' }, canaried: [], ...over });

function copy({ files = {}, mk = marker(), sys = SRC } = {}) {
  const d = mkdtempSync(join(tmpdir(), 'aura-copy-'));
  const put = (p, c) => { mkdirSync(dirname(join(d, p)), { recursive: true }); writeFileSync(join(d, p), typeof c === 'string' ? c : JSON.stringify(c)); };
  if (mk) put('aura/copy/scrubbed.json', mk);
  if (sys) put('aura/system.json', { v: 1, systemId: sys, publicKey: 'pk', createdAt: 1 });
  for (const [p, c] of Object.entries(files)) put(p, c);
  return d;
}
const checks = (over = {}) => ({ exportId: EXPORT, sourceSystemId: SRC, runtimeReachable: () => false, ...over });
/** A stand-in for reidentifyData: replaces system.json like the real one does. */
const fakeReidentify = (d, { fail = false } = {}) => async () => {
  writeFileSync(join(d, 'aura/system.json'), JSON.stringify({ v: 1, systemId: NEW, publicKey: 'pk2', createdAt: 2 }));
  if (fail) throw new Error('interrupted');
  return { systemId: { previous: SRC, current: NEW } };
};

test('offline copy: allowed only with the v2 marker, the matching export and source, no runtime, never started', () => {
  assert.equal(offlineCopyPreconditions(copy(), checks()).ok, true);
  assert.equal(offlineCopyPreconditions(copy({ files: { 'aura/boot/status.json': { systemId: SRC, kernelReadyAt: '2026-11-29T00:00:00.000Z' } } }), checks()).ok, true, 'the source\'s own status travels with the copy');
  const code = (d, c = checks()) => { const r = offlineCopyPreconditions(d, c); return r.ok ? 'ok' : r.code; };
  assert.equal(code(copy({ mk: null })), 'no-marker');
  assert.equal(code(copy({ mk: { v: 1, exportId: EXPORT, at: MARKER_AT, source: { systemId: SRC } } })), 'marker-not-isolated-copy');
  assert.equal(code(copy(), checks({ exportId: '20261130T120000Z-zzzzzz' })), 'export-mismatch');
  assert.equal(code(copy(), checks({ sourceSystemId: NEW })), 'source-mismatch');
  assert.equal(code(copy({ sys: NEW })), 'identity-not-source');
  assert.equal(code(copy(), checks({ runtimeReachable: () => true })), 'runtime-reachable');
  assert.equal(code(copy({ files: { 'aura/runtime/owner.json': { v: 1 } } })), 'copy-started');
  assert.equal(code(copy({ files: { 'aura/boot/status.json': { systemId: NEW } } })), 'copy-started');
  assert.equal(code(copy({ files: { 'aura/boot/status.json': { systemId: SRC, kernelReadyAt: '2026-11-30T13:00:00.000Z' } } })), 'copy-started');
  assert.equal(code(copy({ files: { 'aura/copy/reidentified.json': { v: 1, mode: 'offline-copy', exportId: EXPORT, previous: SRC, current: NEW, at: 'x' } } })), 'already-reidentified');
  assert.equal(code(copy({ files: { [COPY_JOURNAL]: { v: 1, exportId: '20261130T120000Z-zzzzzz', sourceSystemId: SRC } } })), 'journal-mismatch');
});

test('offline copy: journaled, the result written atomically, never repeated; the identity changes only through reidentify', async () => {
  const d = copy();
  const out = await offlineCopyReidentify(d, { ...checks(), reidentify: fakeReidentify(d), now: () => new Date(MARKER_AT) });
  assert.deepEqual([out.result.previous, out.result.current, out.result.auditedAt, out.resumed], [SRC, NEW, null, false]);
  assert.equal(existsSync(join(d, COPY_JOURNAL)), false);
  await assert.rejects(offlineCopyReidentify(d, { ...checks(), reidentify: fakeReidentify(d) }), (e) => e instanceof OfflineCopyError && e.code === 'already-reidentified');
  let called = false;
  await assert.rejects(offlineCopyReidentify(copy(), { ...checks({ runtimeReachable: () => true }), reidentify: async () => { called = true; return {}; } }), (e) => e.code === 'runtime-reachable');
  assert.equal(called, false, 'a refusal changes nothing');
});

test('offline copy: an interruption leaves the journal, keeps the copy gated, and the same command resumes', async () => {
  const d = copy();
  await assert.rejects(offlineCopyReidentify(d, { ...checks(), reidentify: fakeReidentify(d, { fail: true }) }), /interrupted/);
  assert.equal(existsSync(join(d, COPY_JOURNAL)), true);
  assert.match(pendingCopyGate(d), /interrupted/);
  // system.json may already hold a new id: the journal (same export and source) resumes.
  const out = await offlineCopyReidentify(d, { ...checks(), reidentify: fakeReidentify(d) });
  assert.equal(out.resumed, true);
  assert.equal(pendingCopyGate(d), null);
});

test('boot gate: a pending isolated copy never starts; v1 markers, ordinary installations and restores are untouched', () => {
  assert.match(pendingCopyGate(copy()), /not reidentified yet/);
  assert.match(pendingCopyGate(copy({ files: { [COPY_RESULT]: { v: 1, mode: 'offline-copy', exportId: '20261130T120000Z-zzzzzz' } } })), /not reidentified/, 'a result of another export does not open it');
  assert.equal(pendingCopyGate(copy({ mk: null })), null, 'an ordinary /data');
  assert.equal(pendingCopyGate(copy({ mk: { v: 1, exportId: EXPORT, at: MARKER_AT, source: { systemId: SRC } } })), null, 'copies made before option B');
  assert.match(pendingCopyGate(copy({ mk: '{not json' })), /not reidentified/, 'an unreadable marker fails closed');
  // An ordinary backup restore (no marker) keeps its identity.
  const restored = copy({ mk: null });
  assert.equal(ensureSystemIdentity(restored, Date.now, null).systemId, SRC);
  assert.equal(readCopyMarker(restored), null);
});

test('first-boot audit: pending once, then marked (at least once)', async () => {
  const d = copy();
  await offlineCopyReidentify(d, { ...checks(), reidentify: fakeReidentify(d) });
  assert.equal(pendingOfflineCopyAudit(d).current, NEW);
  markOfflineCopyAudited(d, new Date(0));
  assert.equal(pendingOfflineCopyAudit(d), null);
  assert.equal(JSON.parse(readFileSync(join(d, COPY_RESULT), 'utf8')).auditedAt, '1970-01-01T00:00:00.000Z');
});

test('the kernel boot checks the gate before anything else, and writes the audit row', () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../src/system/bootstrap.ts'), 'utf8');
  const gate = src.indexOf('pendingCopyGate(dataDir)');
  assert.ok(gate > 0 && gate < src.indexOf('ensureSystemIdentity(dataDir)') && gate < src.indexOf('kvServer.start('), 'the gate comes before identity and Valkey');
  assert.match(src, /action: 'system\.reidentify\.offline-copy'/);
});

test('runtime reachability (behind the container provider): DOCKER_HOST, a real socket, or a working docker CLI', () => {
  const no = { env: {}, isSocket: () => false, docker: () => { throw new Error('no docker'); } };
  assert.equal(containerRuntimeReachable(no), false);
  assert.equal(containerRuntimeReachable({ ...no, env: { DOCKER_HOST: 'tcp://x:2375' } }), true);
  assert.equal(containerRuntimeReachable({ ...no, isSocket: () => true }), true);
  assert.equal(containerRuntimeReachable({ ...no, docker: () => '27.3.1' }), true);
});
