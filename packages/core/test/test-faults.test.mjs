// @security-test test-fault-points
// Release fault points (release/faults.ts) arm only in a test run or from a root-owned, not group/world-writable file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { armedFaults, TEST_FAULTS_FILE } = await import('../dist/release/faults.js');
const isRoot = process.getuid?.() === 0;

test('test-fault-points: AURA_TEST_FAULT arms only under NODE_ENV=test', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aura-faults-'));
  assert.deepEqual([...armedFaults(dir, { NODE_ENV: 'test', AURA_TEST_FAULT: 'a, b' })].sort(), ['a', 'b']);
  assert.equal(armedFaults(dir, { NODE_ENV: 'production', AURA_TEST_FAULT: 'a' }).size, 0);
  assert.equal(armedFaults(dir, {}).size, 0, 'nothing armed by default');
});

test('test-fault-points: the file arms only when root-owned and not group/world-writable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aura-faults-'));
  mkdirSync(join(dir, 'aura'), { recursive: true });
  const file = join(dir, TEST_FAULTS_FILE);
  writeFileSync(file, '# comment\nx\n', { mode: 0o644 });
  chmodSync(file, 0o644);
  assert.deepEqual([...armedFaults(dir, {})], isRoot ? ['x'] : [], 'a non-root owner never arms a point');
  chmodSync(file, 0o666);
  assert.equal(armedFaults(dir, {}).size, 0, 'a world-writable file never arms a point');
});
