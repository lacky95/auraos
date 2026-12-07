/**
 * Crash points for tests (Phase 7a, D64 option `test-fault-points`): an
 * activation step names its point, and when that point is armed the process
 * dies on the spot (SIGKILL), as a power cut or an OOM kill would. Used by
 * the e2e crash-recovery checks on a test VM; never a hidden switch.
 *
 * Armed only by `AURA_TEST_FAULT=<point>[,<point>]` under `NODE_ENV=test`, or
 * by `<dataDir>/aura/test-faults` (one point per line) when that file is owned
 * by root and not writable by others AND the shell's own environment says this
 * is a test installation (`AURA_TEST_FAULTS=1`, passed by the Developer compose
 * from the checkout's .env; the e2e tool sets it on a test VM, the release
 * compose never passes it): a writer of the file alone can never crash a
 * production shell. A leaf.
 *
 * The shell is PID 1 of its container (os/boot.sh, os/release-entry.sh `exec
 * node`): the kernel ignores a SIGKILL that a PID-namespace init sends itself,
 * so there the fault ends the process with an immediate exit instead (no
 * further step runs; the container stops and its restart policy brings the
 * shell back, as after a power cut).
 */
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const TEST_FAULTS_FILE = 'aura/test-faults';

export type FaultPoint =
  | 'installer:after-stage' | 'installer:after-carry' | 'installer:after-exchange' | 'installer:after-record';

export const FAULT_POINTS: readonly FaultPoint[] = ['installer:after-stage', 'installer:after-carry', 'installer:after-exchange', 'installer:after-record'];

/** The environment flag of a test installation without which the fault file is never read. */
export const TEST_FAULTS_ENV = 'AURA_TEST_FAULTS';

/** The armed points (empty almost always). */
// @security-control test-fault-points
export function armedFaults(dataDir: string, env: NodeJS.ProcessEnv = process.env): Set<string> {
  // @security-control test-fault-points
  const out = new Set<string>();
  if (env['NODE_ENV'] === 'test') for (const p of (env['AURA_TEST_FAULT'] ?? '').split(',')) if (p.trim()) out.add(p.trim());
  // The file counts only on a test installation (its own environment says so): never on a production shell.
  if (env[TEST_FAULTS_ENV] !== '1') return out;
  const file = join(dataDir, TEST_FAULTS_FILE);
  try {
    const st = statSync(file);
    if (st.uid === 0 && (st.mode & 0o022) === 0) {
      for (const l of readFileSync(file, 'utf8').split('\n')) if (l.trim() && !l.startsWith('#')) out.add(l.trim());
    }
  } catch { /* not armed */ }
  return out;
}

/** How a fault ends the process (tests inject their own). */
export interface FaultDeps {
  env?: NodeJS.ProcessEnv;
  pid?: number;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  exit?: (code: number) => never | void;
}

/**
 * At step `point`: when it is armed for `dataDir`, end this process now. A SIGKILL, except as PID 1 (a container's
 * init ignores a SIGKILL it sends itself): an immediate exit (137, as a SIGKILL would report).
 */
export function injectFault(dataDir: string, point: FaultPoint, deps: FaultDeps = {}): void {
  if (!armedFaults(dataDir, deps.env ?? process.env).has(point)) return;
  const pid = deps.pid ?? process.pid;
  console.error(`[faults] ${point}: killing this process (test fault${pid === 1 ? ', PID 1: exit' : ''})`);
  if (pid === 1) (deps.exit ?? ((c: number) => process.exit(c)))(137);
  else (deps.kill ?? ((p: number, s: NodeJS.Signals) => { process.kill(p, s); }))(pid, 'SIGKILL');
}
