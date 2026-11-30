// D121 OQ-7: `aura jump master` / `aura exec master` resolve the master by its full systemId and verified
// ownership labels, from the docker host only (no kernel). A fake docker read; process.exit throws.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { resolveMaster } from '../src/commands/jump.ts';

const A = '11111111-2222-4333-8444-555555555555';
const B = '99999999-8888-4777-8666-555555555555';
const shell = (sid: string, extra: Record<string, string> = {}) => ({ 'aura.system-id': sid, 'aura.managed-by': 'auraos', 'aura.kind': 'shell', 'aura.logical': 'shell', 'aura.contract': '1', ...extra });

function docker(running: Array<{ id: string; name: string; labels: Record<string, string> }>, legacy: 'running' | 'stopped' | 'none' = 'none') {
  return (args: string[]): string => {
    if (args[0] === 'ps') return running.map((c) => c.id).join('\n');
    const target = args[args.length - 1];
    if (target === 'aura-shell') return legacy === 'none' ? '' : `legacyid\t${legacy === 'running'}`;
    const c = running.find((x) => x.id === target);
    return c ? `${JSON.stringify(c.id)}\t${JSON.stringify(`/${c.name}`)}\t${JSON.stringify(c.labels)}` : '';
  };
}

const originalExit = process.exit;
const originalError = console.error;
beforeEach(() => {
  process.exit = ((code?: number) => { throw new Error(`exit ${code}`); }) as typeof process.exit;
  console.error = () => {};
});
afterEach(() => { process.exit = originalExit; console.error = originalError; });

test('master: the one verified labelled shell; by systemId when several', () => {
  const two = [{ id: 'a1', name: 'aura-6cd3d3e7-shell', labels: shell(A) }, { id: 'b1', name: 'aura-06cc0b3e-shell', labels: shell(B) }];
  assert.deepEqual(resolveMaster(undefined, docker([two[0]!])), { container: 'a1', name: 'aura-6cd3d3e7-shell', via: 'label', systemId: A });
  assert.equal(resolveMaster(B, docker(two)).container, 'b1');
  assert.throws(() => resolveMaster(undefined, docker(two)), /exit 1/, 'several installations: --system-id needed');
});

test('master: duplicate identity, unverifiable labels and unknown systemIds fail closed; never by name', () => {
  assert.throws(() => resolveMaster(A, docker([{ id: 'a1', name: 'x', labels: shell(A) }, { id: 'a2', name: 'y', labels: shell(A) }])), /exit 1/);
  assert.throws(() => resolveMaster(undefined, docker([{ id: 'a1', name: 'aura-shell', labels: { 'aura.kind': 'shell' } }], 'running')), /exit 1/,
    'a labelled but unverifiable shell is never replaced by the legacy name');
  assert.throws(() => resolveMaster(B, docker([{ id: 'a1', name: 'x', labels: shell(A) }])), /exit 1/);
  assert.throws(() => resolveMaster('not-a-uuid', docker([])), /exit 1/);
});

test('master: the legacy aura-shell only while no shell on the daemon is labelled', () => {
  assert.deepEqual(resolveMaster(undefined, docker([], 'running')), { container: 'legacyid', name: 'aura-shell', via: 'legacy' });
  assert.throws(() => resolveMaster(undefined, docker([], 'stopped')), /exit 1/);
  assert.throws(() => resolveMaster(undefined, docker([], 'none')), /exit 1/);
});
