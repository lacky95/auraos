/**
 * `aura exec master -- <cmd>` (D121 OQ-7): a command in this installation's master (shell) container, as the host
 * operator. The master is found by the ONE resolver (`@aura/core/runtime-master`, core
 * runtimes/container/master.ts): full systemId + verified ownership labels, exactly one; never the name
 * `aura-shell`. Kernel-independent (docker reads only). Host-level authorization stays the Docker socket: an app
 * or user without it gets nothing here. The `aura jump master` session (D116) uses the same resolver.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { stdin, stdout } from 'node:process';
import { resolveMasterTarget, type MasterTarget, type ResolveMasterOptions } from '@aura/core/runtime-master';
import { fail, warn } from './format.js';

/** Signal numbers for the exit code of a command killed by a signal (128 + n, as a shell reports it). */
const SIGNAL_NUMBER: Readonly<Record<string, number>> = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15 };

/** The exit code `aura exec master` ends with: the command's own, or 128 + the signal that ended it. */
export function masterExitCode(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code;
  return 128 + (signal ? (SIGNAL_NUMBER[signal] ?? 1) : 1);
}

/** The `docker exec` argv: argv as given (no shell), `-t` only when ours is a TTY, the exact container id. */
export function masterExecArgs(target: Pick<MasterTarget, 'containerId'>, argv: readonly string[], tty: boolean, env: Readonly<Record<string, string>> = {}): string[] {
  return ['exec', '-i', ...(tty ? ['-t'] : []), ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), target.containerId, ...argv];
}

/** The master or a fail() with the D105 code and its hint (the resolver's error, never a guess). */
export function resolveMasterOrFail(opts: ResolveMasterOptions): MasterTarget {
  try { return resolveMasterTarget(opts); }
  catch (err) {
    const e = err as { code?: string; message?: string; hint?: string };
    fail(`${e.code ?? 'runtime-master-unresolved'}: ${e.message ?? String(err)}${e.hint ? `\n  ${e.hint}` : ''}`);
  }
}

/**
 * Runs argv in the master; exits with the command's code (128 + signal when it was killed). SIGTERM, SIGHUP,
 * SIGWINCH (and SIGINT without a TTY: with one, the terminal delivers it through docker's TTY) are forwarded.
 */
export function execInMaster(argv: readonly string[], opts: { systemId?: string; legacy?: boolean } = {}): void {
  if (!existsSync('/var/run/docker.sock') && !process.env['DOCKER_HOST']) {
    fail('aura exec master runs on the host or where the Docker socket is (host-level authorization)');
  }
  const target = resolveMasterOrFail({ ...(opts.systemId ? { systemId: opts.systemId } : {}), legacy: opts.legacy ?? true });
  if (target.via === 'legacy') warn(`master ${target.name}: no shell on this daemon is labelled yet (a release before the D121 migration); using its legacy name`);
  const tty = Boolean(stdin.isTTY && stdout.isTTY);
  const child = spawn('docker', masterExecArgs(target, argv.length ? argv : ['bash', '-i'], tty), { stdio: 'inherit' });
  const forward = (sig: NodeJS.Signals) => () => { try { child.kill(sig); } catch { /* exited */ } };
  const handlers = (['SIGWINCH', 'SIGTERM', 'SIGHUP', ...(tty ? [] : ['SIGINT'])] as NodeJS.Signals[]).map((s) => [s, forward(s)] as const);
  for (const [s, h] of handlers) process.on(s, h);
  child.on('exit', (code, signal) => {
    for (const [s, h] of handlers) process.removeListener(s, h);
    process.exit(masterExitCode(code, signal));
  });
  child.on('error', (err) => fail(`docker exec failed: ${err.message}`));
}
