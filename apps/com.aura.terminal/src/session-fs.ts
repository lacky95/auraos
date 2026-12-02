/**
 * One filesystem operation as the session user (D115 Stage A, the Terminal
 * context): `aura-fs` (os/fs-op/aura-fs.c) through the session launcher,
 * `aura-term-launch run -- aura-fs` (stream T2). This server is the service
 * uid and never opens a session path itself; the helper resolves and acts as
 * the user, in this container's namespace, with the Private Home.
 *
 * Protocol: the request as JSON on stdin, one JSON line out
 * (`{ok, value}` / `{ok:false, error, message}`), exit 0. Anything else
 * (no answer, a malformed line, a non-zero exit, a timeout) is a
 * `helper-failed` / `timeout` answer; the helper's raw text is never passed
 * on (D105). Its answer is data, never trusted beyond that.
 *
 * Callers: `/api/sessions/fs` (the shell's gate only, middleware.ts) and the
 * quick commands (their own store file). Without the launcher (a server
 * started by hand as the user) `aura-fs` runs directly as that user; it
 * refuses to run as root. A session host (`AURA_SESSION_HOST=1`) without a
 * launcher refuses (`kernel-feature`). The helper gets a minimal environment
 * (`fsHelperEnv`) and at most `FS_MAX_IN_FLIGHT` run at a time.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { asSessionUser, sessionEnv, sessionLauncher } from './tmux-control.ts';

/** Where the image puts the helper (Dockerfile, aura-base). */
export const AURA_FS_BIN = '/usr/local/libexec/aura-fs';
const OP_TIMEOUT_MS = 10_000;
const RECURSIVE_TIMEOUT_MS = 60_000;
/** A 4 MiB read is ~5.6 MB of base64 plus the envelope. */
const MAX_ANSWER = 8 * 1024 * 1024;

export type FsAnswer = { ok: true; value: unknown } | { ok: false; error: string; message?: string };

const helperBin = (): string => process.env['AURA_FS_BIN'] || AURA_FS_BIN;

/** Whether a request may take the long timeout: a recursive delete or its plan. */
const isRecursive = (req: Record<string, unknown>): boolean => req['op'] === 'delete' && req['recursive'] === true;

/** Helper runs at a time in this instance (review F5): each holds up to 8 MiB of answer here and in the shell. */
export const FS_MAX_IN_FLIGHT = 4;
let inFlight = 0;

/** The variables the helper gets (review F6): no AURA_INSTANCE_TOKEN, no context keys, nothing in its /proc environ. */
const FS_ENV_KEYS = ['HOME', 'USER', 'LOGNAME', 'PATH', 'AURA_TERM_LAUNCH_NAME'] as const;
export function fsHelperEnv(base: Record<string, string> = sessionEnv()): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of FS_ENV_KEYS) if (typeof base[k] === 'string') env[k] = base[k];
  return env;
}

export async function runFs(req: Record<string, unknown>, opts: { timeoutMs?: number } = {}): Promise<FsAnswer> {
  const bin = helperBin();
  if (!existsSync(bin)) return { ok: false, error: 'kernel-feature', message: 'this Terminal image has no aura-fs helper' };
  // Review F10: a session host whose server is not the session user runs the helper only through the launcher,
  // never as this server's uid (its files and /proc: the lifecycle token).
  if (process.env['AURA_SESSION_HOST'] === '1' && !sessionLauncher()) {
    return { ok: false, error: 'kernel-feature', message: 'this session host has no session launcher' };
  }
  if (inFlight >= FS_MAX_IN_FLIGHT) return { ok: false, error: 'rate-limited', message: `at most ${FS_MAX_IN_FLIGHT} filesystem operations run at a time in this Terminal` };
  inFlight++;
  try { return await spawnFs(bin, req, opts); } finally { inFlight--; }
}

function spawnFs(bin: string, req: Record<string, unknown>, opts: { timeoutMs?: number }): Promise<FsAnswer> {
  const timeoutMs = opts.timeoutMs ?? (isRecursive(req) ? RECURSIVE_TIMEOUT_MS : OP_TIMEOUT_MS);
  const c = asSessionUser(bin, []);
  return new Promise<FsAnswer>((resolve) => {
    let done = false;
    const finish = (a: FsAnswer) => { if (!done) { done = true; resolve(a); } };
    const child = spawn(c.file, c.args, { env: fsHelperEnv(), stdio: ['pipe', 'pipe', 'ignore'] });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* gone */ }
      finish({ ok: false, error: 'timeout', message: `the operation did not finish in ${timeoutMs / 1000} s` });
    }, timeoutMs);
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    child.stdout.on('data', (d: Buffer) => {
      if (over) return;
      size += d.length;
      if (size > MAX_ANSWER) { over = true; try { child.kill('SIGKILL'); } catch { /* gone */ } return; }
      chunks.push(d);
    });
    child.stdin.on('error', () => { /* it exited first: the exit reports it */ });
    child.stdin.end(JSON.stringify(req));
    child.on('error', (err) => {
      clearTimeout(timer);
      console.warn(`[terminal] aura-fs did not start: ${err.name}`);
      finish({ ok: false, error: 'helper-failed', message: 'the filesystem helper could not be started' });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (over) return finish({ ok: false, error: 'too-large', message: 'the answer is larger than 8 MiB' });
      let msg: FsAnswer | null = null;
      try {
        const line = Buffer.concat(chunks).toString('utf-8').trim();
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (parsed && parsed['ok'] === true && 'value' in parsed) msg = { ok: true, value: parsed['value'] };
        else if (parsed && parsed['ok'] === false && typeof parsed['error'] === 'string') {
          msg = { ok: false, error: parsed['error'], ...(typeof parsed['message'] === 'string' ? { message: parsed['message'] } : {}) };
        }
      } catch { msg = null; }
      if (code === 0 && msg) return finish(msg);
      console.warn(`[terminal] aura-fs answered no result (exit ${code})`);
      finish({ ok: false, error: 'helper-failed', message: 'the filesystem helper gave no valid answer' });
    });
  });
}
