// D121 O7a: the release tooling's image ownership helpers (os/release/ownership.mjs): the same versioned scope as
// the container runtime's resolver, scoped image names and rollback tags, the owned image record, and an image GC
// plan that never touches another installation's, a used or a retained image.
// Run via: node tools/run-tests.mjs --only=core
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deriveScope } from '../dist/runtimes/container/ownership.js';
import { classifyOwnership } from '../dist/index.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const R = await import(join(ROOT, 'os/release/ownership.mjs'));
const A = '11111111-2222-4333-8444-555555555555';
const B = '99999999-8888-4777-8666-555555555555';
const id = (c) => `sha256:${c.repeat(64)}`;

test('D121 release scope: the test vectors, and the same as the runtime resolver for any systemId', () => {
  assert.equal(R.scopeOf(A), '6cd3d3e7');
  assert.equal(R.scopeOf(B), '06cc0b3e');
  for (let i = 0; i < 50; i++) { const s = randomUUID(); assert.equal(R.scopeOf(s), deriveScope(s)); }
  assert.throws(() => R.scopeOf('aura'), (e) => e.code === 'invalid-system-id');
});

test('D121 release image names: scoped repositories, rollback tags, labels that classify as owned', () => {
  assert.equal(R.scopedImageRef(A, 'shell', 'r1'), 'aura-6cd3d3e7-shell:r1');
  assert.equal(R.rollbackRef(A, 'hotfix-2026-11-30'), 'aura-6cd3d3e7-shell:pre-hotfix-2026-11-30');
  assert.equal(R.scopedRepository(A, 'app-IO.Lakner.X'), 'aura-6cd3d3e7-app-io.lakner.x');
  assert.throws(() => R.scopedImageRef(A, 'shell', 'bad tag'), (e) => e.code === 'invalid-name');
  assert.equal(classifyOwnership(R.imageOwnershipLabels(A, 'shell'), A).class, 'owned');
  assert.deepEqual(R.imageLabelArgs(A, 'shell').slice(0, 2), ['--label', `aura.system-id=${A}`]);
});

test('D121 image record: full systemId, scoped ref, immutable id, provenance (built or retagged)', () => {
  const rec = R.imageRecord({ systemId: A, ref: 'aura-6cd3d3e7-shell:r1', imageId: id('a'), provenance: { how: 'retagged', from: id('a') }, now: new Date(0) });
  assert.equal(rec.systemId, A);
  assert.equal(rec.recordedAt, '1970-01-01T00:00:00.000Z');
  assert.throws(() => R.imageRecord({ systemId: A, ref: 'aura-shell:r1', imageId: id('a'), provenance: { how: 'built' } }), (e) => e.code === 'unscoped-ref');
  assert.throws(() => R.imageRecord({ systemId: A, ref: 'aura-6cd3d3e7-shell:r1', imageId: 'latest', provenance: { how: 'built' } }), (e) => e.code === 'invalid-image-id');
  assert.throws(() => R.imageRecord({ systemId: A, ref: 'aura-6cd3d3e7-shell:r1', imageId: id('a'), provenance: { how: 'retagged' } }), (e) => e.code === 'invalid-provenance');
});

test('D121 image GC plan: only own recorded, unused, unretained tags; never another installation\'s image', () => {
  const rec = (ref, c, sid = A) => ({ systemId: sid, ref, imageId: id(c) });
  const records = [rec('aura-6cd3d3e7-shell:r1', 'a'), rec('aura-6cd3d3e7-shell:r2', 'b'), rec('aura-6cd3d3e7-shell:r3', 'c'),
    rec('aura-6cd3d3e7-shell:pre-x', 'd'), rec('aura-6cd3d3e7-shell:r4', 'e'), rec('aura-06cc0b3e-shell:r1', 'f', B), rec('aura-6cd3d3e7-shell:r5', 'g')];
  const images = [
    { id: id('a'), tags: ['aura-6cd3d3e7-shell:r1'], labels: { 'aura.system-id': A } },
    { id: id('b'), tags: ['aura-6cd3d3e7-shell:r2'], labels: { 'aura.system-id': A } },
    { id: id('c'), tags: ['aura-6cd3d3e7-shell:r3'], labels: { 'aura.system-id': B } },
    { id: id('d'), tags: ['aura-6cd3d3e7-shell:pre-x'], labels: { 'aura.system-id': A } },
    { id: id('9'), tags: ['aura-6cd3d3e7-shell:r4'], labels: { 'aura.system-id': A } },
    { id: id('f'), tags: ['aura-06cc0b3e-shell:r1'], labels: { 'aura.system-id': B } },
    { id: id('0'), tags: ['aura-base:x'], labels: {} },
  ];
  const plan = R.imageGcPlan({ systemId: A, records, images, containerImageIds: [id('b')], retain: ['aura-6cd3d3e7-shell:pre-x'] });
  assert.deepEqual(plan.remove, ['aura-6cd3d3e7-shell:r1']);
  assert.deepEqual(Object.fromEntries(plan.kept.map((k) => [k.ref, k.reason])), {
    'aura-6cd3d3e7-shell:r2': 'in-use', 'aura-6cd3d3e7-shell:r3': 'other-installation', 'aura-6cd3d3e7-shell:pre-x': 'retained',
    'aura-6cd3d3e7-shell:r4': 'changed-since-recorded', 'aura-06cc0b3e-shell:r1': 'not-this-installation', 'aura-6cd3d3e7-shell:r5': 'gone',
  });
});

// ── D121 O3 (D-9): the installer decides the systemId before any infrastructure, and never mints it twice ──

const I = await import(join(ROOT, 'os/install/installer.mjs'));
const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
const { tmpdir } = await import('node:os');
const vol = (files = {}) => {
  const d = mkdtempSync(join(tmpdir(), 'aura-d121-vol-'));
  for (const [p, c] of Object.entries(files)) { mkdirSync(dirname(join(d, p)), { recursive: true }); writeFileSync(join(d, p), c); }
  return d;
};

test('D121 install identity: an existing volume keeps its id (system.json, compose.env, label); a new one is minted once', () => {
  assert.deepEqual(I.installIdentity({ data: vol() }), { systemId: null, source: 'none' });
  const minted = I.installIdentity({ data: vol(), mint: true });
  assert.equal(minted.source, 'minted');
  assert.match(minted.systemId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(I.installIdentity({ data: vol({ 'aura/system.json': JSON.stringify({ v: 1, systemId: A, publicKey: 'k' }) }), mint: true }), { systemId: A, source: 'system.json' });
  assert.deepEqual(I.installIdentity({ data: vol({ 'aura/release/compose.env': `COMPOSE_PROJECT_NAME=x\nAURA_SYSTEM_ID=${A}\n` }), mint: true }), { systemId: A, source: 'compose.env' });
  assert.deepEqual(I.installIdentity({ data: vol(), volumeLabel: A, mint: true }), { systemId: A, source: 'volume-label' }, 'a retry after a failed first install');
});

test('D121 install identity: sources that disagree, or an invalid one, fail closed', () => {
  assert.throws(() => I.installIdentity({ data: vol({ 'aura/system.json': JSON.stringify({ v: 1, systemId: A }) }), volumeLabel: B }), (e) => e.code === 'identity-mismatch');
  assert.throws(() => I.installIdentity({ data: vol({ 'aura/system.json': '{"systemId":"x"}' }) }), (e) => e.code === 'identity-invalid');
  assert.throws(() => I.installIdentity({ data: vol({ 'aura/release/compose.env': 'AURA_SYSTEM_ID=nope\n' }) }), (e) => e.code === 'identity-invalid');
  const out = []; const orig = process.stdout.write; process.stdout.write = (s) => { out.push(String(s)); return true; };
  try { assert.equal(I.main(['identity', '--data', vol(), '--volume-label', A]), 0); } finally { process.stdout.write = orig; }
  assert.deepEqual(out.join('').trim().split('\n'), [`SYSTEM_ID=${A}`, 'SYSTEM_ID_SOURCE=volume-label']);
});
