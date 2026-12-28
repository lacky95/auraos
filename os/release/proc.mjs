// Process and file helpers of the release builder (Phase 6 stream B): the one
// async command runner (the lock heartbeat keeps ticking while it waits) and
// the tree removal for read-only release trees. Shared by builder.mjs and
// gc.mjs. Dependency-free.
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Runs a command asynchronously; resolves { code, out }. timeoutMs: a hard ceiling; idleTimeoutMs: a progress
 * watchdog (no output for that long ends it). Either one removes the container `name` (a killed docker client
 * leaves its container running) and kills the command.
 */
export function run(cmd, args, { env, cwd, input, timeoutMs = 0, idleTimeoutMs = 0, onLine, name, uid, gid } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let idle = null;
    const keep = (d) => {
      const s = d.toString();
      out = (out + s).slice(-64_000);
      if (onLine) for (const l of s.split('\n')) if (l) onLine(l);
      if (idle) idle.refresh();
    };
    // uid/gid: a root caller runs the command as that user (the D121 switch job's git on the owner's checkout).
    const child = spawn(cmd, args, { env: env ?? process.env, cwd, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'], ...(uid !== undefined ? { uid, gid } : {}) });
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    if (input) input(child.stdin);
    let timer = null;
    const stop = (why) => {
      if (idle) { clearTimeout(idle); idle = null; }
      keep(`\n[builder] ${why}\n`);
      if (name) spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore', timeout: 20_000 });
      child.kill('SIGKILL');
    };
    if (timeoutMs) timer = setTimeout(() => stop(`timed out after ${Math.round(timeoutMs / 1000)} s`), timeoutMs);
    if (idleTimeoutMs) idle = setTimeout(() => stop(`no progress for ${Math.round(idleTimeoutMs / 1000)} s`), idleTimeoutMs);
    const done = () => { if (timer) clearTimeout(timer); if (idle) clearTimeout(idle); idle = null; };
    child.on('error', (e) => { done(); resolve({ code: 127, out: `${out}\n${e.message}` }); });
    child.on('close', (code) => { done(); resolve({ code: code ?? 1, out }); });
  });
}

export const readJson = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };

/** Makes a tree writable again (u+w on dirs and files; symlinks untouched) so it can be removed. */
function makeWritable(p) {
  let st;
  try { st = lstatSync(p); } catch { return; }
  if (st.isSymbolicLink()) return;
  try { chmodSync(p, st.mode | 0o200); } catch { /* best effort */ }
  if (st.isDirectory()) for (const n of readdirSync(p)) makeWritable(join(p, n));
}
export function removeTree(p) {
  if (!existsSync(p)) return;
  makeWritable(p);
  rmSync(p, { recursive: true, force: true });
}

/**
 * A local source (a path, D80 to-normal: the host checkout mounted into the updater) usually belongs to another uid
 * than the builder (root in the updater container): git's upload-pack then refuses it as dubious ownership (run
 * 20261208-123031-vm3). A `-c` on the fetch does not reach the local upload-pack (git clears the config environment
 * for the other repository), so the exception goes on upload-pack's own command line, for this one path (worktree
 * and its .git) only, never `*`. An URL source gets nothing.
 */
export function localUploadPack(fetchFrom) {
  if (typeof fetchFrom !== 'string' || !fetchFrom.startsWith('/')) return [];
  const dir = fetchFrom.replace(/\/+$/, '') || '/';
  const q = (v) => `'${v.replace(/'/g, `'\\''`)}'`;
  return [`--upload-pack=git -c safe.directory=${q(dir)} -c safe.directory=${q(`${dir}/.git`)} upload-pack`];
}

/**
 * Text that another machine may have written (a git server's `remote:` lines, metadata nobody verified), as plain text
 * for a terminal, a log or a page: no escape sequence, control, direction or invisible character. Line breaks stay.
 */
export function plainText(s) {
  return String(s ?? '')
    .replace(/(?:\x1b\]|\x9d)[^\x07\x1b\x9c\n]*(?:\x07|\x1b\\|\x9c)?/g, '')
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]?/g, '')
    .replace(/\r\n?|[\u2028\u2029]/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '');
}

/** An address (or a text with some) without what may be secret in it: user name, password (also with an `@` or a `/`) and query. */
export const shownUrl = (u) => String(u).replace(/:\/\/[^/\s]*@/g, '://').replace(/:\/\/[^\s'"?]*@/g, '://').replace(/(:\/\/[^\s'"?]*)\?[^\s'"]*/g, '$1');

/** A failed fetch in one line: git's first `fatal:` (the cause) and its last lines (the advice), as plain text. */
export function fetchFailure(out) {
  const lines = shownUrl(plainText(out)).trim().split('\n').map((l) => l.trim()).filter(Boolean);
  const fatal = lines.find((l) => l.startsWith('fatal:'));
  const tail = lines.slice(-2);
  return [...(fatal && !tail.includes(fatal) ? [fatal] : []), ...tail].join(' / ');
}
