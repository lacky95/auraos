// D121 OQ-7: `aura exec master` resolves the master through the one core resolver (full systemId + verified
// ownership labels, never the name), keeps argv as given, a TTY only when ours is one, and the command's exit code.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { masterExecArgs, masterExitCode, resolveMasterOrFail } from '../src/lib/master-exec.ts';

const A = '11111111-2222-4333-8444-555555555555';
const shell = (sid: string) => ({ 'aura.system-id': sid, 'aura.managed-by': 'auraos', 'aura.kind': 'shell', 'aura.logical': 'shell', 'aura.contract': '1' });
const ID = 'a'.repeat(64);
const daemon = (labels: Record<string, string>) => (args: string[]): string => {
  if (args[0] === 'ps') return `${ID}\n`;
  if (args.includes('--format')) return '77\n';
  if (args[0] === 'inspect') return JSON.stringify([{ Id: ID, Name: '/aura-6cd3d3e7-shell', Config: { Labels: labels }, State: { Status: 'running' }, Mounts: [], NetworkSettings: { Networks: {} } }]);
  throw new Error(`unexpected docker ${args.join(' ')}`);
};

const originalExit = process.exit;
const originalError = console.error;
beforeEach(() => { process.exit = ((code?: number) => { throw new Error(`exit ${code}`); }) as typeof process.exit; console.error = () => {}; });
afterEach(() => { process.exit = originalExit; console.error = originalError; });

test('exec master: the exact verified container id; argv as given; -t only with a TTY', () => {
  const m = resolveMasterOrFail({ systemId: A, docker: daemon(shell(A)) });
  assert.equal(m.containerId, ID);
  assert.equal(m.systemId, A);
  assert.deepEqual(masterExecArgs(m, ['sh', '-c', 'echo "$HOME"; exit 3'], false), ['exec', '-i', ID, 'sh', '-c', 'echo "$HOME"; exit 3']);
  assert.deepEqual(masterExecArgs(m, ['bash', '-i'], true, { TERM: 'xterm' }), ['exec', '-i', '-t', '-e', 'TERM=xterm', ID, 'bash', '-i']);
});

test('exec master: unverifiable or other-installation shells fail closed (D105 code, exit 1)', () => {
  assert.throws(() => resolveMasterOrFail({ systemId: A, docker: daemon({ 'aura.kind': 'shell' }) }), /exit 1/);
  assert.throws(() => resolveMasterOrFail({ systemId: '99999999-8888-4777-8666-555555555555', docker: daemon(shell(A)) }), /exit 1/);
});

test('exec master: the command\'s exit code, 128 + signal when killed', () => {
  assert.equal(masterExitCode(0, null), 0);
  assert.equal(masterExitCode(3, null), 3);
  assert.equal(masterExitCode(null, 'SIGTERM'), 143);
  assert.equal(masterExitCode(null, 'SIGINT'), 130);
});
