/**
 * `GET /api/terminal/sessions/transcript?id=<session>&offset=<n>&max=<n>`: the
 * raw Claude Code transcript (JSONL) of a Terminal session's agent, for an
 * app holding `terminal.sessions.list` AND `terminal.agent.transcript.read`.
 *
 * The shell finds the file itself; the caller never names a path. From the
 * session's row in its Terminal instance's list (`agent`, which the agent's
 * hooks report): `source` must be `claude` and `agentSessionId` a plain id.
 * The file is, in this order:
 *   1. `agent.transcriptPath` (Claude's own `transcript_path`), mapped from the
 *      Terminal's home onto that home, when it names
 *      `.claude/projects/<dir>/<agentSessionId>.jsonl`;
 *   2. `.claude/projects/<cwd, every non-alphanumeric char as '-'>/<agentSessionId>.jsonl`;
 *   3. `<agentSessionId>.jsonl` in any directory of `.claude/projects` (one level).
 * Every candidate is opened without following a final symlink, its directory
 * must not be a symlink, and the opened file itself (/proc/self/fd) must be a
 * regular file inside the real projects directory: the home is shared with
 * every app, so a planted link must never lead out of it.
 *
 * No parsing: `text` is the raw bytes [offset, nextOffset), cut after the last
 * '\n' (whole lines, so whole UTF-8 characters). A line longer than `max` is
 * skipped (`skipped`: its bytes) so a reader never stalls on it. A file
 * shorter than `offset` was rewritten: the read starts again at 0 (`reset`).
 *
 *   200 { agentSessionId, source: 'claude', size, offset, nextOffset, text, reset?, skipped? }
 *   400 bad-session-id | bad-range   401 caller-invalid   403 not-granted
 *   404 instance-not-running | unknown-session | no-transcript
 *   429 rate-limited   502 instance-unreachable
 *
 * Reads are audited (caller, session, bytes; never content), coalesced per
 * caller and agent session to one entry a minute, so a polling reader does
 * not flood the audit stream.
 */
import { constants } from 'node:fs';
import { lstat, open, readdir, readlink, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { perCallerLimit } from './terminalScreen.ts';

export const TRANSCRIPT_MAX_BYTES = 1024 * 1024;
export const TRANSCRIPT_READS_PER_MINUTE = 120;
/** How far past `max` a skipped long line is searched for its end. */
const SKIP_SCAN_MAX_BYTES = 64 * 1024 * 1024;
const AUDIT_EVERY_MS = 60_000;
export const AGENT_SESSION_ID_RE = /^[A-Za-z0-9-]{8,64}$/;

export const TRANSCRIPT_GRANT_HINT = (appId: string) =>
  `The owner grants it: aura grant notif-perms ${appId} terminal.sessions.list terminal.agent.transcript.read`;

export interface SessionAgent {
  source?: unknown;
  agentSessionId?: unknown;
  cwd?: unknown;
  transcriptPath?: unknown;
}

export interface TranscriptAudit {
  caller: string;
  app: string | null;
  session: string;
  agentSessionId: string;
  reads: number;
  bytes: number;
}

export interface TranscriptRouteDeps {
  caller(request: Request): Promise<{ app: { appId: string } | null; key: string } | 'invalid'>;
  isSystemTerminal(appId: string): Promise<boolean>;
  /** Both grants: `terminal.sessions.list` and `terminal.agent.transcript.read`. */
  mayReadTranscripts(appId: string): Promise<boolean>;
  sessionInstance(sessionId: string | null): string | null;
  /** The rows its instance lists now ({id, agent}), or null when that instance is not running. */
  sessions(instanceId: string): Promise<Array<{ id: string; agent: SessionAgent | null }> | null>;
  /**
   * The home that Terminal instance runs with, as the shell sees it (the dir it mounts at `terminalHome`): R1, the
   * session user's own Private Home (kernel `appHomeOf`); null when it can't be resolved (fail closed).
   */
  homeOf(instanceId: string): Promise<string | null>;
  /** D69 (R1): whether the caller acts for the instance's user (terminalCaller `callerOwnsTerminal`); another's is not running. */
  owns?(request: Request, instanceId: string): Promise<boolean>;
  /** Where the Terminal sees that home (`/home/aura`). */
  terminalHome: string;
  audit(entry: TranscriptAudit): Promise<unknown>;
  now?: () => number;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store', ...headers } });

const NO_TRANSCRIPT = () => json({ error: 'no-transcript' }, 404);

/** Claude Code's project dir name for a cwd. */
export const projectDirName = (cwd: string) => cwd.replace(/[^A-Za-z0-9]/g, '-');

/** A non-negative integer query value, `fallback` when absent, null when bad. */
function intParam(v: string | null, fallback: number): number | null {
  if (v === null || v === '') return fallback;
  if (!/^\d{1,15}$/.test(v)) return null;
  return Number(v);
}

/** The project dir names to try for this agent, in order (see the file header). */
export function candidateDirs(agent: SessionAgent, agentSessionId: string, terminalHome: string): string[] {
  const out: string[] = [];
  const tp = agent.transcriptPath;
  const root = `${terminalHome.replace(/\/+$/, '')}/.claude/projects/`;
  if (typeof tp === 'string' && tp.startsWith(root)) {
    const parts = tp.slice(root.length).split('/');
    if (parts.length === 2 && parts[1] === `${agentSessionId}.jsonl` && /^[A-Za-z0-9._-]{1,255}$/.test(parts[0]!) && parts[0] !== '.' && parts[0] !== '..') {
      out.push(parts[0]!);
    }
  }
  if (typeof agent.cwd === 'string' && agent.cwd) {
    const d = projectDirName(agent.cwd);
    if (d.length <= 255 && !out.includes(d)) out.push(d);
  }
  return out;
}

interface Opened { fd: import('node:fs/promises').FileHandle; size: number }

/** Open `<projects>/<dir>/<file>` only if it is a regular file really inside `realProjects`; else null. */
async function openInside(projects: string, realProjects: string, dir: string, file: string): Promise<Opened | null> {
  const dirPath = join(projects, dir);
  try {
    const d = await lstat(dirPath);
    if (!d.isDirectory() || d.isSymbolicLink()) return null;
  } catch { return null; }
  let fh: import('node:fs/promises').FileHandle | null = null;
  try {
    fh = await open(join(dirPath, file), constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0));
    const st = await fh.stat();
    if (!st.isFile()) { await fh.close(); return null; }
    // What was opened, not what the path names now (no race with a swapped dir).
    let real: string;
    try { real = await readlink(`/proc/self/fd/${fh.fd}`); } catch { real = await realpath(join(dirPath, file)); }
    if (!real.startsWith(realProjects + sep)) { await fh.close(); return null; }
    return { fd: fh, size: st.size };
  } catch {
    if (fh) await fh.close().catch(() => {});
    return null;
  }
}

/** The transcript file of this agent session, opened, or null. */
export async function openTranscript(home: string, terminalHome: string, agent: SessionAgent, agentSessionId: string): Promise<Opened | null> {
  const projects = join(home, '.claude', 'projects');
  let realProjects: string;
  try {
    // Neither `.claude` nor `projects` may be a link: a link made in an app's
    // view of the shared home would resolve in the shell's filesystem.
    for (const p of [join(home, '.claude'), projects]) {
      const st = await lstat(p);
      if (!st.isDirectory() || st.isSymbolicLink()) return null;
    }
    realProjects = await realpath(projects);
    if (realProjects !== join(await realpath(home), '.claude', 'projects')) return null;
  } catch { return null; }
  const file = `${agentSessionId}.jsonl`;
  const tried = new Set<string>();
  for (const dir of candidateDirs(agent, agentSessionId, terminalHome)) {
    tried.add(dir);
    const f = await openInside(projects, realProjects, dir, file);
    if (f) return f;
  }
  let dirs: string[];
  try {
    dirs = (await readdir(projects, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  } catch { return null; }
  for (const dir of dirs) {
    if (tried.has(dir)) continue;
    const f = await openInside(projects, realProjects, dir, file);
    if (f) return f;
  }
  return null;
}

/** The whole-line slice of an opened file from `offset` (see the file header). */
export async function readLines(f: Opened, offset: number, max: number) {
  const size = f.size;
  let reset = false;
  if (offset > size) { offset = 0; reset = true; }
  const want = Math.min(max, size - offset);
  const buf = Buffer.alloc(want);
  const { bytesRead } = want > 0 ? await f.fd.read(buf, 0, want, offset) : { bytesRead: 0 };
  const chunk = buf.subarray(0, bytesRead);
  const nl = chunk.lastIndexOf(0x0a);
  if (nl >= 0) {
    return { size, offset, nextOffset: offset + nl + 1, text: chunk.subarray(0, nl + 1).toString('utf8'), reset, skipped: 0 };
  }
  // No line end: either the last line is still being written (wait for it),
  // or one line is longer than `max`: skip it whole.
  let skipped = 0;
  if (bytesRead === max && max > 0) {
    const step = Buffer.alloc(Math.min(max, 1024 * 1024));
    for (let pos = offset + bytesRead; pos < size && pos - offset < SKIP_SCAN_MAX_BYTES;) {
      const { bytesRead: n } = await f.fd.read(step, 0, step.length, pos);
      if (n <= 0) break;
      const i = step.subarray(0, n).indexOf(0x0a);
      if (i >= 0) { skipped = pos + i + 1 - offset; break; }
      pos += n;
    }
  }
  return { size, offset, nextOffset: offset + skipped, text: '', reset, skipped };
}

export function createTranscriptRoute(deps: TranscriptRouteDeps): (request: Request) => Promise<Response> {
  const now = deps.now ?? Date.now;
  const take = perCallerLimit(TRANSCRIPT_READS_PER_MINUTE, now);
  const pending = new Map<string, TranscriptAudit & { last: number }>();

  /** One audit entry per caller and agent session a minute, with what was read since the last one. */
  async function audited(e: Omit<TranscriptAudit, 'reads'>): Promise<void> {
    const key = `${e.caller}\n${e.session}\n${e.agentSessionId}`;
    const t = now();
    const p = pending.get(key);
    if (p) { p.reads++; p.bytes += e.bytes; }
    const entry = p ?? { ...e, reads: 1, last: -Infinity };
    if (!p) pending.set(key, entry);
    if (t - entry.last < AUDIT_EVERY_MS) return;
    const { last: _last, ...out } = entry;
    entry.last = t; entry.reads = 0; entry.bytes = 0;
    for (const [k, v] of pending) if (k !== key && t - v.last >= AUDIT_EVERY_MS && v.reads === 0) pending.delete(k);
    await deps.audit(out).catch(() => { /* KV down: the read itself was decided */ });
  }

  return async (request) => {
    const who = await deps.caller(request);
    if (who === 'invalid') return json({ error: 'caller-invalid' }, 401);
    let caller = who.app;
    if (caller && await deps.isSystemTerminal(caller.appId)) caller = null;
    if (caller && !(await deps.mayReadTranscripts(caller.appId))) {
      return json({
        error: 'not-granted',
        message: `${caller.appId} was not granted terminal.sessions.list and terminal.agent.transcript.read`,
        hint: TRANSCRIPT_GRANT_HINT(caller.appId),
      }, 403);
    }
    const params = new URL(request.url).searchParams;
    const id = params.get('id');
    const instanceId = deps.sessionInstance(id);
    if (!id || !instanceId) return json({ error: 'bad-session-id' }, 400);
    const offset = intParam(params.get('offset'), 0);
    const max = intParam(params.get('max'), TRANSCRIPT_MAX_BYTES);
    if (offset === null || max === null || max < 1 || max > TRANSCRIPT_MAX_BYTES) {
      return json({ error: 'bad-range', message: `offset is a byte offset; max is 1-${TRANSCRIPT_MAX_BYTES}` }, 400);
    }
    if (!take(who.key)) {
      return json({ error: 'rate-limited', message: `at most ${TRANSCRIPT_READS_PER_MINUTE} transcript reads a minute` }, 429, { 'retry-after': '60' });
    }
    if (deps.owns && !(await deps.owns(request, instanceId))) {
      return json({ error: 'instance-not-running', message: `${instanceId} is not a running Terminal instance` }, 404);
    }
    let rows: Awaited<ReturnType<TranscriptRouteDeps['sessions']>>;
    try {
      rows = await deps.sessions(instanceId);
    } catch (err) {
      // D105: the answer never carries the raw error text (only its name is logged).
      console.warn(`[terminal] ${instanceId} unreachable: ${(err as Error)?.name ?? 'error'}`);
      return json({ error: 'instance-unreachable', message: `${instanceId} did not answer` }, 502);
    }
    if (!rows) return json({ error: 'instance-not-running', message: `${instanceId} is not a running Terminal instance` }, 404);
    const row = rows.find((r) => r.id === id);
    if (!row) return json({ error: 'unknown-session', message: `${id} is not a session of ${instanceId}` }, 404);
    const agent = row.agent;
    if (!agent || agent.source !== 'claude') return NO_TRANSCRIPT();
    const agentSessionId = agent.agentSessionId;
    if (typeof agentSessionId !== 'string' || !AGENT_SESSION_ID_RE.test(agentSessionId)) return NO_TRANSCRIPT();

    const home = await deps.homeOf(instanceId).catch(() => null);
    if (!home) return NO_TRANSCRIPT();
    const f = await openTranscript(home, deps.terminalHome, agent, agentSessionId);
    if (!f) return NO_TRANSCRIPT();
    try {
      const r = await readLines(f, offset, max);
      await audited({ caller: who.key, app: caller?.appId ?? null, session: id, agentSessionId, bytes: r.nextOffset - r.offset });
      return json({
        agentSessionId, source: 'claude', size: r.size, offset: r.offset, nextOffset: r.nextOffset, text: r.text,
        ...(r.reset ? { reset: true } : {}), ...(r.skipped ? { skipped: r.skipped } : {}),
      });
    } finally {
      await f.fd.close().catch(() => {});
    }
  };
}
