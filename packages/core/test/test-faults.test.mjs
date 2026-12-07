// @security-test test-fault-points
// Release fault points (release/faults.ts) arm only in a test run or from a root-owned, not group/world-writable file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { armedFaults, injectFault, TEST_FAULTS_FILE, TEST_FAULTS_ENV } = await import('../dist/release/faults.js');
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
  const testInstall = { [TEST_FAULTS_ENV]: '1' };
  assert.deepEqual([...armedFaults(dir, testInstall)], isRoot ? ['x'] : [], 'a non-root owner never arms a point');
  chmodSync(file, 0o666);
  assert.equal(armedFaults(dir, testInstall).size, 0, 'a world-writable file never arms a point');
});

/** A data dir whose fault file arms `point` (as root: root-owned 0644; else armedFaults sees no file it trusts). */
function armedDir(point) {
  const dir = mkdtempSync(join(tmpdir(), 'aura-faults-'));
  mkdirSync(join(dir, 'aura'), { recursive: true });
  writeFileSync(join(dir, TEST_FAULTS_FILE), `${point}\n`, { mode: 0o644 });
  chmodSync(join(dir, TEST_FAULTS_FILE), 0o644);
  return dir;
}

test('test-fault-points: the file is never honoured without the test-installation flag (a production shell never crashes on it)', () => {
  assert.equal(TEST_FAULTS_ENV, 'AURA_TEST_FAULTS');
  const dir = armedDir('installer:after-carry');
  for (const env of [{}, { NODE_ENV: 'production' }, { NODE_ENV: 'development' }, { [TEST_FAULTS_ENV]: '0' }, { [TEST_FAULTS_ENV]: 'true' }]) {
    assert.equal(armedFaults(dir, env).size, 0, `not armed with ${JSON.stringify(env)}`);
    const calls = [];
    injectFault(dir, 'installer:after-carry', { env, pid: 1, exit: (c) => calls.push(['exit', c]), kill: (p, s) => calls.push(['kill', p, s]) });
    injectFault(dir, 'installer:after-carry', { env, pid: 4242, exit: (c) => calls.push(['exit', c]), kill: (p, s) => calls.push(['kill', p, s]) });
    assert.deepEqual(calls, [], `nothing ends the process with ${JSON.stringify(env)}`);
  }
});

test('test-fault-points: an armed point ends the process: SIGKILL, or as PID 1 (a container init ignores its own SIGKILL) an exit 137', () => {
  // The env path (NODE_ENV=test) arms without a root-owned file, so this runs as any user.
  const dir = mkdtempSync(join(tmpdir(), 'aura-faults-'));
  const env = { NODE_ENV: 'test', AURA_TEST_FAULT: 'installer:after-exchange' };
  const run = (pid, point) => {
    const calls = [];
    injectFault(dir, point, { env, pid, exit: (c) => calls.push(['exit', c]), kill: (p, s) => calls.push(['kill', p, s]) });
    return calls;
  };
  assert.deepEqual(run(1, 'installer:after-exchange'), [['exit', 137]], 'PID 1: exit 137, never a kill it would ignore');
  assert.deepEqual(run(4242, 'installer:after-exchange'), [['kill', 4242, 'SIGKILL']], 'any other PID: SIGKILL itself');
  assert.deepEqual(run(1, 'installer:after-carry'), [], 'an unarmed point does nothing (PID 1)');
  assert.deepEqual(run(4242, 'installer:after-carry'), [], 'an unarmed point does nothing');
  if (isRoot) {
    const fileDir = armedDir('installer:after-carry');
    const calls = [];
    injectFault(fileDir, 'installer:after-carry', { env: { [TEST_FAULTS_ENV]: '1' }, pid: 1, exit: (c) => calls.push(['exit', c]), kill: () => calls.push(['kill']) });
    assert.deepEqual(calls, [['exit', 137]], 'the root-owned file on a test installation arms it');
  }
});
