/**
 * Env values off the docker command line (L5, Sentinel snapshot): a granted
 * Context value, the instance token or a sidecar's env never travels as
 * `-e KEY=VALUE`, where the host's process table (`ps`, /proc/<pid>/cmdline)
 * and every log of the argv would show it. The container module writes it to
 * an env file instead (0600, in a private 0700 temp dir), hands docker
 * `--env-file <file>` and removes file and dir as soon as the docker call
 * returns, failed or not.
 *
 * Docker's own model is unchanged: the values still land in the container's
 * `Config.Env` (`docker inspect`), as they did with `-e`. Docker reads every
 * env file before the `-e` flags, so a file's keys come first in Config.Env
 * and an `-e` of the same name still wins, as it did when the moved pairs
 * stood before it on the command line.
 *
 * Docker's env-file format has no quoting: one `KEY=VALUE` per line, read
 * line by line (64 KiB at most, a trailing CR dropped). A value it can't
 * carry (a line break, a NUL, an over-long line) is refused by name, never
 * put back on the command line.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Below docker's line limit (bufio.Scanner's 64 KiB token). */
const MAX_LINE_BYTES = 60 * 1024;

/** A value docker's env-file format can't carry. Names the key, never the value. */
export class EnvFileError extends Error {
  constructor(readonly key: string, reason: string) {
    super(`env ${key}: ${reason}, which docker's --env-file can't carry (it is never passed on the command line)`);
    this.name = 'EnvFileError';
  }
}

/** `env`'s entries as env-file lines, in order (duplicates kept: docker sees them as before). */
export function envFileLines(env: Record<string, string> | ReadonlyArray<readonly [string, string]> | undefined): string[] {
  const entries: ReadonlyArray<readonly [string, string]> = Array.isArray(env)
    ? env as ReadonlyArray<readonly [string, string]>
    : Object.entries((env ?? {}) as Record<string, string>);
  return entries.map(([k, v]) => {
    if (!k || /[\s=]/.test(k) || k.startsWith('#')) throw new EnvFileError(k, 'the name is not a plain variable name');
    if (/[\n\r\0]/.test(v)) throw new EnvFileError(k, 'the value has a line break or NUL');
    const line = `${k}=${v}`;
    if (Buffer.byteLength(line, 'utf-8') > MAX_LINE_BYTES) throw new EnvFileError(k, `the value is longer than ${MAX_LINE_BYTES} bytes`);
    return line;
  });
}

/** `argv` (`run|create|exec …`) with `--env-file <file>` right after its subcommand. */
export function withEnvFileArg(argv: readonly string[], file: string): string[] {
  return [argv[0]!, '--env-file', file, ...argv.slice(1)];
}

/** Write `lines` to a fresh 0600 file in a private 0700 dir; the caller removes the dir. */
function writeEnvFile(lines: readonly string[]): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'aura-env-'));
  const file = join(dir, 'env');
  try {
    writeFileSync(file, `${lines.join('\n')}\n`, { mode: 0o600, flag: 'wx' });
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  return { dir, file };
}

/** Run a docker call whose env is `lines` (none: `argv` unchanged, no file); the file is gone when it returns. */
export function withEnvFileSync<T>(argv: readonly string[], lines: readonly string[], run: (argv: string[]) => T): T {
  if (!lines.length) return run([...argv]);
  const { dir, file } = writeEnvFile(lines);
  try {
    return run(withEnvFileArg(argv, file));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The async form: the file is removed when `run` settles. */
// @security-control inv.secrets-not-exported (env values off argv)
export async function withEnvFile<T>(argv: readonly string[], lines: readonly string[], run: (argv: string[]) => Promise<T>): Promise<T> {
  if (!lines.length) return run([...argv]);
  const { dir, file } = writeEnvFile(lines);
  try {
    return await run(withEnvFileArg(argv, file));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
