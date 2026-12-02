/**
 * The Terminal filesystem API (D115 Stage A): the contract.
 *
 *   caller ──HTTP──▶ shell POST /api/terminal/sessions/fs?id=<session>   the ONE gate (G1)
 *                      │  caller, grants, D69, session, context (resolveFsContext),
 *                      │  destructive classes, plan → bind → approval → revalidate, audit
 *                      ▼
 *     context terminal ──▶ the Terminal's /api/sessions/fs ──aura-term-launch run──▶ aura-fs
 *     context jump     ──▶ (Stage B: aura-session-enter fs) — refused in Stage A
 *
 * Ops run as the session's own user in the session's own environment
 * (`os/fs-op/aura-fs.c`, unprivileged, G2): the kernel's DAC, read-only
 * binds and the namespace decide what they reach. The shell only gates; it
 * never opens a path (plan §2 C1).
 *
 * This file is a contract leaf (D97): data, types and pure functions, no
 * runtime import of another core module. The op names, intents, limits,
 * error codes, permissions, the approval payload and its binding, the
 * direct-human-initiation predicate (§3.10) and the context-resolution rule
 * (§3.11) live here once; the shell gate, the Terminal and the tests read
 * them. Nothing here is product-specific (D96).
 *
 * Not a filesystem boundary (§3.8): an app that also holds
 * `terminal.sessions.input`, or any program in the session, can do the same
 * through the shell. The boundary is the session's user and environment.
 */

// ── ops, intents, permissions ───────────────────────────────────────────────

export const FS_OPS = ['list', 'stat', 'read', 'write', 'mkdir', 'move', 'delete'] as const;
export type FsOp = (typeof FS_OPS)[number];

/** `fs.write` intents (§3.2). The destructive ones are explicit in the request. */
export const FS_WRITE_INTENTS = ['create', 'edit', 'replace', 'truncate'] as const;
export type FsWriteIntent = (typeof FS_WRITE_INTENTS)[number];

export const TERMINAL_FS_READ = 'terminal.fs.read';
export const TERMINAL_FS_WRITE = 'terminal.fs.write';
export const TERMINAL_FS_MOVE = 'terminal.fs.move';
export const TERMINAL_FS_DELETE = 'terminal.fs.delete';
/**
 * The four filesystem permissions (§3.6). Each is privileged (the owner
 * grants it) and each also requires `terminal.sessions.list`. None implies
 * `terminal.sessions.input`, `terminal.screen.read` or `terminal.embed`, and
 * none of those implies one of these.
 */
export const TERMINAL_FS_PERMISSIONS = [TERMINAL_FS_READ, TERMINAL_FS_WRITE, TERMINAL_FS_MOVE, TERMINAL_FS_DELETE] as const;
export type TerminalFsPermission = (typeof TERMINAL_FS_PERMISSIONS)[number];
/** Every fs op also needs the session list grant (§3.6). */
export const TERMINAL_FS_PREREQUISITE = 'terminal.sessions.list';

/** The D102 approval action of every destructive class (§3.5). Deferrable. */
export const TERMINAL_FS_APPROVAL_ACTION = 'terminal.fs.change';

/**
 * The destructive classes (§3.2, owner Q2): always approved, even with a
 * matching revision. A revision is a concurrency guarantee, never
 * authorization.
 */
export const FS_DESTRUCTIVE_CLASSES = ['delete', 'delete-recursive', 'replace', 'truncate', 'move-replace'] as const;
export type FsDestructiveClass = (typeof FS_DESTRUCTIVE_CLASSES)[number];

// ── limits (§3.2, §3.7, §3.8) ──────────────────────────────────────────────

export const FS_LIMITS = Object.freeze({
  /** A path, in UTF-8 bytes. */
  pathMaxBytes: 4096,
  /** Entries in one `fs.list` answer. */
  listMax: 1000,
  /** Bytes in one `fs.read` answer. */
  readMaxBytes: 4 * 1024 * 1024,
  /** Decoded bytes in one `fs.write`. */
  writeMaxBytes: 4 * 1024 * 1024,
  /** The JSON request body the gate accepts (base64 of 4 MiB plus the envelope). */
  bodyMaxBytes: 6 * 1024 * 1024,
  /** Regular files up to this size get a content revision (sha256); bigger ones a metadata revision. */
  revContentMaxBytes: 64 * 1024 * 1024,
  /** Entries a recursive delete may remove (and its plan may count). */
  deleteMaxEntries: 100_000,
  /** One op, end to end at the helper. */
  opTimeoutMs: 10_000,
  /** A recursive delete or its plan. */
  recursiveTimeoutMs: 60_000,
});

/** Per caller (owner Q5, §3.8). */
export const FS_RATES = Object.freeze({ readsPerMinute: 600, mutationsPerMinute: 60 });

/** `list`/`stat` are audited once per (caller, session) in this window (§3.8, C8). */
export const FS_SAMPLED_AUDIT_WINDOW_MS = 60 * 60 * 1000;
/**
 * Denied requests are folded per (caller, error) and window (security review M-A): the first denial of a window is
 * audited as it happens, the rest of that window as one entry with a count and the first and last time (the pattern of
 * the host CLI's read-request tickets, setupTickets `drainCreatedEvents` fold), so no caller can flush the owner's
 * audit trail (`audit:admin`, MAXLEN ~10 000) with refused calls.
 */
export const FS_DENIED_AUDIT_FOLD_MS = 60_000;

// ── errors (D105, §3.7) ─────────────────────────────────────────────────────

/** The D105 category names this contract uses (errors/contracts.ts `ErrorCategory`, spelled out: this is a leaf). */
export type FsErrorCategory =
  | 'missing-permission' | 'needs-approval' | 'conflict' | 'invalid-request' | 'not-found' | 'unsupported-feature'
  | 'missing-input' | 'permission-denied' | 'invalid-input' | 'unsupported-operation' | 'resource-exhausted'
  | 'operation-timeout' | 'unavailable' | 'not-authenticated';

/**
 * Every closed error code of the API, with its D105 category and HTTP status.
 * The helper's codes are a subset; the gate adds the access and context ones.
 */
export const FS_ERRORS = Object.freeze({
  // gate
  'caller-invalid': { category: 'not-authenticated', status: 401 },
  'not-granted': { category: 'missing-permission', status: 403 },
  'needs-approval': { category: 'needs-approval', status: 202 },
  'bad-session-id': { category: 'invalid-request', status: 400 },
  'bad-request': { category: 'invalid-request', status: 400 },
  'unknown-session': { category: 'not-found', status: 404 },
  'instance-not-running': { category: 'not-found', status: 404 },
  'instance-unreachable': { category: 'unavailable', status: 502 },
  'rate-limited': { category: 'resource-exhausted', status: 429 },
  'context-unsupported': { category: 'unsupported-feature', status: 409 },
  'context-unknown': { category: 'conflict', status: 409 },
  'context-changed': { category: 'conflict', status: 409 },
  mismatch: { category: 'conflict', status: 409 },
  stale: { category: 'conflict', status: 409 },
  'missing-input': { category: 'missing-input', status: 400 },
  // helper (errno and checks)
  'invalid-input': { category: 'invalid-input', status: 400 },
  'invalid-path': { category: 'invalid-input', status: 400 },
  'not-found': { category: 'not-found', status: 404 },
  'permission-denied': { category: 'permission-denied', status: 403 },
  // a kernel pseudo-filesystem (procfs, sysfs, …): never reached through this API (another process's environ holds tokens)
  'pseudo-filesystem': { category: 'permission-denied', status: 403 },
  'read-only': { category: 'permission-denied', status: 409 },
  exists: { category: 'conflict', status: 409 },
  'not-empty': { category: 'conflict', status: 409 },
  'rev-mismatch': { category: 'conflict', status: 409 },
  'not-atomic': { category: 'conflict', status: 409 },
  'mount-point': { category: 'conflict', status: 409 },
  'is-directory': { category: 'invalid-input', status: 400 },
  'not-directory': { category: 'invalid-input', status: 400 },
  'is-symlink': { category: 'invalid-input', status: 400 },
  'not-regular': { category: 'invalid-input', status: 400 },
  'cross-device': { category: 'unsupported-operation', status: 409 },
  'too-large': { category: 'resource-exhausted', status: 413 },
  'no-space': { category: 'resource-exhausted', status: 507 },
  'quota-exceeded': { category: 'resource-exhausted', status: 507 },
  'too-many-entries': { category: 'resource-exhausted', status: 413 },
  'kernel-feature': { category: 'unsupported-feature', status: 409 },
  timeout: { category: 'operation-timeout', status: 504 },
  'helper-failed': { category: 'unavailable', status: 502 },
} satisfies Record<string, { category: FsErrorCategory; status: number }>);
export type FsErrorCode = keyof typeof FS_ERRORS;

/** The codes `aura-fs` may answer. Anything else from it is `helper-failed`. */
export const FS_HELPER_ERRORS: ReadonlySet<string> = new Set<FsErrorCode>([
  'invalid-input', 'invalid-path', 'not-found', 'permission-denied', 'read-only', 'exists', 'not-empty', 'rev-mismatch',
  'not-atomic', 'mount-point', 'is-directory', 'not-directory', 'is-symlink', 'not-regular', 'cross-device', 'too-large',
  'no-space', 'quota-exceeded', 'too-many-entries', 'kernel-feature', 'stale', 'missing-input', 'pseudo-filesystem',
]);

export const isFsErrorCode = (code: unknown): code is FsErrorCode =>
  typeof code === 'string' && Object.prototype.hasOwnProperty.call(FS_ERRORS, code);

// ── requests ────────────────────────────────────────────────────────────────

export type FsEncoding = 'utf8' | 'base64';
export type FsContextName = 'terminal' | 'jump';

interface FsBase {
  /** The caller pins the context it expects; any other refuses (`context-changed`). */
  expectContext?: FsContextName;
}
export type FsRequest = FsBase & (
  | { op: 'list'; path: string; limit?: number; cursor?: string }
  | { op: 'stat'; path: string; follow?: boolean }
  | { op: 'read'; path: string; offset?: number; length?: number; encoding?: FsEncoding }
  | { op: 'write'; intent: 'create'; path: string; data: string; encoding?: FsEncoding; fileMode?: number }
  | { op: 'write'; intent: 'edit'; path: string; data: string; encoding?: FsEncoding; expectedRev: string; mode?: 'atomic' | 'in-place' }
  | { op: 'write'; intent: 'replace'; path: string; data: string; encoding?: FsEncoding; expectedRev?: string; mode?: 'atomic' | 'in-place' }
  | { op: 'write'; intent: 'truncate'; path: string; length: number; expectedRev?: string }
  | { op: 'mkdir'; path: string; parents?: boolean; fileMode?: number }
  | { op: 'move'; from: string; to: string; replace?: boolean; expectedRev?: string }
  | { op: 'delete'; path: string; recursive?: boolean }
);

export type FsParseError = { error: 'bad-request' | 'missing-input' | 'invalid-path' | 'too-large' | 'pseudo-filesystem'; message: string; missing?: string[] };

/**
 * The kernel pseudo-filesystems' usual mount points. An early refusal only: aura-fs refuses by the filesystem type of
 * what it opened (fstatfs), whatever path or symlink led there; this keeps the obvious cases from reaching it at all.
 */
const PSEUDO_FS_ROOTS = ['/proc', '/sys', '/dev'];
export const isPseudoFsPath = (p: string): boolean => PSEUDO_FS_ROOTS.some((r) => p === r || p.startsWith(`${r}/`));

const REV_RE = /^(sha256:[0-9a-f]{64}|meta:\d{1,20}:\d{1,20}:\d{1,20})$/;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const nat = (v: unknown, max = Number.MAX_SAFE_INTEGER): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= max;

/**
 * A path as the API accepts it (§3.2): absolute in the session's view, or
 * `~` / `~/…` (the session's HOME, expanded by the helper as the session
 * user). No NUL, no `..` component, at most FS_LIMITS.pathMaxBytes. Returns
 * the lexically normalised path or null. `.` and repeated slashes are
 * dropped; `..` is refused, never resolved (SR-FS-2).
 */
export function normalizeFsPath(p: unknown): string | null {
  if (typeof p !== 'string' || p.length === 0 || p.includes('\0')) return null;
  if (new TextEncoder().encode(p).length > FS_LIMITS.pathMaxBytes) return null;
  let head = '';
  let rest = p;
  if (p === '~' || p.startsWith('~/')) { head = '~'; rest = p.slice(1); }
  else if (!p.startsWith('/')) return null;
  const parts: string[] = [];
  for (const seg of rest.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') return null;
    parts.push(seg);
  }
  return head ? (parts.length ? `~/${parts.join('/')}` : '~') : `/${parts.join('/')}`;
}

const KNOWN_FIELDS: Readonly<Record<string, readonly string[]>> = {
  list: ['path', 'limit', 'cursor'],
  stat: ['path', 'follow'],
  read: ['path', 'offset', 'length', 'encoding'],
  write: ['intent', 'path', 'data', 'encoding', 'fileMode', 'expectedRev', 'mode', 'length'],
  mkdir: ['path', 'parents', 'fileMode'],
  move: ['from', 'to', 'replace', 'expectedRev'],
  delete: ['path', 'recursive'],
};

/** Decoded byte length of `data` in `encoding`, or null when it is not valid base64. */
export function fsDataBytes(data: string, encoding: FsEncoding = 'utf8'): number | null {
  if (encoding === 'utf8') return new TextEncoder().encode(data).length;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data) || data.length % 4 !== 0) return null;
  return (data.length / 4) * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
}

/**
 * Validate one request body (shape, sizes, paths) and normalise it. An
 * `edit` whose result is empty becomes a `truncate` to 0 (§3.2: a derived
 * case fails toward destructive); an `edit` without `expectedRev` is
 * refused (`missing-input`), never treated as `replace`.
 */
export function parseFsRequest(raw: unknown): FsRequest | FsParseError {
  if (!isObj(raw)) return { error: 'bad-request', message: 'a JSON object is required' };
  const op = raw['op'];
  if (typeof op !== 'string' || !(FS_OPS as readonly string[]).includes(op)) {
    return { error: 'bad-request', message: `op must be one of ${FS_OPS.join(', ')}` };
  }
  for (const k of Object.keys(raw)) {
    if (k !== 'op' && k !== 'expectContext' && !KNOWN_FIELDS[op]!.includes(k)) return { error: 'bad-request', message: `unknown field "${k}" for ${op}` };
  }
  const base: FsBase = {};
  if (raw['expectContext'] !== undefined) {
    if (raw['expectContext'] !== 'terminal' && raw['expectContext'] !== 'jump') return { error: 'bad-request', message: 'expectContext must be terminal or jump' };
    base.expectContext = raw['expectContext'];
  }
  const path = (key: string): string | FsParseError => {
    if (raw[key] === undefined) return { error: 'missing-input', message: `${key} is required`, missing: [key] };
    const n = normalizeFsPath(raw[key]);
    if (n && isPseudoFsPath(n)) return { error: 'pseudo-filesystem', message: `${key}: /proc, /sys and /dev are not reached through the filesystem API` };
    return n ?? { error: 'invalid-path', message: `${key} must be an absolute path or ~/…, without "..", NUL, at most ${FS_LIMITS.pathMaxBytes} bytes` };
  };
  const bool = (key: string): boolean | undefined | FsParseError => {
    const v = raw[key];
    if (v === undefined) return undefined;
    return typeof v === 'boolean' ? v : { error: 'bad-request', message: `${key} must be a boolean` };
  };
  const rev = (key: string): string | undefined | FsParseError => {
    const v = raw[key];
    if (v === undefined) return undefined;
    return typeof v === 'string' && REV_RE.test(v) ? v : { error: 'bad-request', message: `${key} must be a revision as fs.stat/fs.read return it` };
  };
  const mode = (key: string): number | undefined | FsParseError => {
    const v = raw[key];
    if (v === undefined) return undefined;
    return nat(v, 0o777) ? v : { error: 'bad-request', message: `${key} must be a permission mode 0-0o777 (no setuid, setgid or sticky bit)` };
  };
  const fail = (v: unknown): v is FsParseError => isObj(v) && typeof v['error'] === 'string';

  switch (op) {
    case 'list': {
      const p = path('path'); if (fail(p)) return p;
      const limit = raw['limit'];
      if (limit !== undefined && !(nat(limit, FS_LIMITS.listMax) && limit > 0)) return { error: 'bad-request', message: `limit must be 1-${FS_LIMITS.listMax}` };
      const cursor = raw['cursor'];
      if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length === 0 || cursor.length > 255 || cursor.includes('/') || cursor.includes('\0'))) {
        return { error: 'bad-request', message: 'cursor must be the name fs.list returned' };
      }
      return { ...base, op, path: p, ...(limit !== undefined ? { limit: limit as number } : {}), ...(cursor !== undefined ? { cursor: cursor as string } : {}) };
    }
    case 'stat': {
      const p = path('path'); if (fail(p)) return p;
      const follow = bool('follow'); if (fail(follow)) return follow;
      return { ...base, op, path: p, ...(follow !== undefined ? { follow } : {}) };
    }
    case 'read': {
      const p = path('path'); if (fail(p)) return p;
      const offset = raw['offset'];
      const length = raw['length'];
      if (offset !== undefined && !nat(offset)) return { error: 'bad-request', message: 'offset must be a byte offset' };
      if (length !== undefined && !nat(length, FS_LIMITS.readMaxBytes)) return { error: 'too-large', message: `length is at most ${FS_LIMITS.readMaxBytes} bytes` };
      const encoding = raw['encoding'];
      if (encoding !== undefined && encoding !== 'utf8' && encoding !== 'base64') return { error: 'bad-request', message: 'encoding must be utf8 or base64' };
      return {
        ...base, op, path: p,
        ...(offset !== undefined ? { offset: offset as number } : {}), ...(length !== undefined ? { length: length as number } : {}),
        ...(encoding !== undefined ? { encoding: encoding as FsEncoding } : {}),
      };
    }
    case 'write': {
      const intent = raw['intent'];
      if (typeof intent !== 'string' || !(FS_WRITE_INTENTS as readonly string[]).includes(intent)) {
        return { error: 'missing-input', message: `intent is required: one of ${FS_WRITE_INTENTS.join(', ')}`, missing: ['intent'] };
      }
      const p = path('path'); if (fail(p)) return p;
      const expectedRev = rev('expectedRev'); if (fail(expectedRev)) return expectedRev;
      if (intent === 'truncate') {
        for (const k of ['data', 'encoding', 'fileMode', 'mode']) if (raw[k] !== undefined) return { error: 'bad-request', message: `${k} is not a truncate field` };
        if (!nat(raw['length'])) return { error: 'missing-input', message: 'length (bytes to keep) is required', missing: ['length'] };
        return { ...base, op, intent, path: p, length: raw['length'] as number, ...(expectedRev ? { expectedRev } : {}) };
      }
      if (raw['length'] !== undefined) return { error: 'bad-request', message: 'length is a truncate field' };
      if (typeof raw['data'] !== 'string') return { error: 'missing-input', message: 'data is required', missing: ['data'] };
      const encoding = raw['encoding'] ?? 'utf8';
      if (encoding !== 'utf8' && encoding !== 'base64') return { error: 'bad-request', message: 'encoding must be utf8 or base64' };
      const bytes = fsDataBytes(raw['data'], encoding);
      if (bytes === null) return { error: 'bad-request', message: 'data is not valid base64' };
      if (bytes > FS_LIMITS.writeMaxBytes) return { error: 'too-large', message: `data is at most ${FS_LIMITS.writeMaxBytes} bytes` };
      const data = raw['data'];
      const enc = raw['encoding'] !== undefined ? { encoding: encoding as FsEncoding } : {};
      if (intent === 'create') {
        if (raw['mode'] !== undefined || expectedRev) return { error: 'bad-request', message: 'create takes no mode or expectedRev' };
        const fileMode = mode('fileMode'); if (fail(fileMode)) return fileMode;
        return { ...base, op, intent, path: p, data, ...enc, ...(fileMode !== undefined ? { fileMode } : {}) };
      }
      if (raw['fileMode'] !== undefined) return { error: 'bad-request', message: 'fileMode applies to create only (an existing file keeps its mode)' };
      if (intent === 'edit') {
        if (!expectedRev) return { error: 'missing-input', message: 'an edit needs expectedRev (the revision it edits); use intent "replace" to overwrite', missing: ['expectedRev'] };
        const m = raw['mode'];
        if (m !== undefined && m !== 'atomic' && m !== 'in-place') return { error: 'bad-request', message: 'mode must be atomic or in-place' };
        // §3.2: an edit whose result is empty is executed only as a truncate.
        if (bytes === 0) return { ...base, op, intent: 'truncate', path: p, length: 0, expectedRev };
        return { ...base, op, intent, path: p, data, ...enc, expectedRev, ...(m !== undefined ? { mode: m as 'atomic' | 'in-place' } : {}) };
      }
      const m = raw['mode'];
      if (m !== undefined && m !== 'atomic' && m !== 'in-place') return { error: 'bad-request', message: 'mode must be atomic or in-place' };
      return { ...base, op, intent: 'replace', path: p, data, ...enc, ...(expectedRev ? { expectedRev } : {}), ...(m !== undefined ? { mode: m as 'atomic' | 'in-place' } : {}) };
    }
    case 'mkdir': {
      const p = path('path'); if (fail(p)) return p;
      const parents = bool('parents'); if (fail(parents)) return parents;
      const fileMode = mode('fileMode'); if (fail(fileMode)) return fileMode;
      return { ...base, op, path: p, ...(parents !== undefined ? { parents } : {}), ...(fileMode !== undefined ? { fileMode } : {}) };
    }
    case 'move': {
      const from = path('from'); if (fail(from)) return from;
      const to = path('to'); if (fail(to)) return to;
      const replace = bool('replace'); if (fail(replace)) return replace;
      const expectedRev = rev('expectedRev'); if (fail(expectedRev)) return expectedRev;
      return { ...base, op, from, to, ...(replace !== undefined ? { replace } : {}), ...(expectedRev ? { expectedRev } : {}) };
    }
    case 'delete': {
      const p = path('path'); if (fail(p)) return p;
      const recursive = bool('recursive'); if (fail(recursive)) return recursive;
      return { ...base, op, path: p, ...(recursive !== undefined ? { recursive } : {}) };
    }
  }
  return { error: 'bad-request', message: 'unknown op' };
}

export const isFsParseError = (v: FsRequest | FsParseError): v is FsParseError => 'error' in v;

/** Whether `req` changes something (the mutation rate and audit, §3.8). */
export const isFsMutation = (req: FsRequest): boolean => req.op !== 'list' && req.op !== 'stat' && req.op !== 'read';

/**
 * `list`: audited sampled, not per call (§3.8). `stat` answers the content's revision (a sha256 of a small
 * file), so it is audited per call like a read (review F9).
 */
export const isFsSampled = (req: FsRequest): boolean => req.op === 'list';

/**
 * The destructive class of a request, or null (§3.2, owner Q2). Explicit in
 * the request; never inferred from a revision. `parseFsRequest` already made
 * an empty edit a truncate. Owner R-Q1 (open): a non-empty `edit` with its
 * required `expectedRev` is an ordinary modification here.
 */
export function destructiveClassOf(req: FsRequest): FsDestructiveClass | null {
  switch (req.op) {
    case 'delete': return req.recursive ? 'delete-recursive' : 'delete';
    case 'move': return req.replace ? 'move-replace' : null;
    case 'write': return req.intent === 'replace' ? 'replace' : req.intent === 'truncate' ? 'truncate' : null;
    default: return null;
  }
}

/** Every permission one request needs, besides TERMINAL_FS_PREREQUISITE (§3.2 table). */
export function fsPermissionsFor(req: FsRequest): TerminalFsPermission[] {
  const destructive = destructiveClassOf(req) !== null;
  switch (req.op) {
    case 'list': case 'stat': case 'read': return [TERMINAL_FS_READ];
    case 'mkdir': return [TERMINAL_FS_WRITE];
    case 'write': return destructive ? [TERMINAL_FS_WRITE, TERMINAL_FS_DELETE] : [TERMINAL_FS_WRITE];
    case 'move': return destructive ? [TERMINAL_FS_MOVE, TERMINAL_FS_DELETE] : [TERMINAL_FS_MOVE];
    case 'delete': return [TERMINAL_FS_DELETE];
  }
}

/** The audit action of one request (§3.8). */
export function fsAuditAction(req: FsRequest): FsAuditAction {
  switch (req.op) {
    case 'list': case 'stat': return 'terminal.fs.list';
    case 'read': return 'terminal.fs.read';
    case 'write': return 'terminal.fs.write';
    case 'mkdir': return 'terminal.fs.mkdir';
    case 'move': return 'terminal.fs.move';
    case 'delete': return 'terminal.fs.delete';
  }
}
export const FS_AUDIT_ACTIONS = ['terminal.fs.list', 'terminal.fs.read', 'terminal.fs.write', 'terminal.fs.mkdir', 'terminal.fs.move', 'terminal.fs.delete'] as const;
export type FsAuditAction = (typeof FS_AUDIT_ACTIONS)[number];

/** The paths one request names (for the audit: paths, never contents). */
export const fsPathsOf = (req: FsRequest): string[] => (req.op === 'move' ? [req.from, req.to] : [req.path]);

// ── the helper protocol (os/fs-op/aura-fs.c) ────────────────────────────────

/**
 * The identity of one object as the helper resolved it (`plan`): what an
 * approval binds and what the executing helper re-checks under the held
 * parent dirfd (§3.5 step 4d). `rev` for a regular file; `treeDigest`,
 * `entries` and `bytes` for a directory (a recursive delete's whole tree).
 */
export interface FsObjectFacts {
  /** The canonical path (normalised, `~` expanded, no symlink in it). */
  path: string;
  type: 'file' | 'dir' | 'symlink' | 'other';
  dev: string;
  ino: string;
  parentDev: string;
  parentIno: string;
  rev?: string;
  treeDigest?: string;
  entries?: number;
  bytes?: number;
}

/** What `aura-fs plan` answers for one destructive request. */
export interface FsPlan {
  class: FsDestructiveClass;
  /** delete / replace / truncate: the target; move-replace: the source. */
  target: FsObjectFacts;
  /** move-replace: the object being replaced (absent: nothing there now). */
  replaced?: FsObjectFacts;
  /** truncate: bytes kept. */
  length?: number;
}

/**
 * What `aura-fs` executes: the request, plus for a destructive one the
 * facts the approval bound (`expect`), which it re-checks itself before it
 * acts (`stale` on any drift). `plan: true` asks for the facts only.
 */
export type FsHelperRequest = FsRequest & { plan?: boolean; expect?: FsPlan };

export type FsHelperAnswer =
  | { ok: true; value: unknown }
  | { ok: false; error: string; message?: string };

// ── the approval (D102, §3.5) ───────────────────────────────────────────────

/** Who asked, as the approval binds it (§3.5 "caller"). */
export interface FsCallerBinding {
  /** `app:<appId>/<instanceId>`, `system-terminal:<instanceId>`, `user:<id>`, `api-key:<id>`. */
  principal: string;
  /** The user the op acts for (the Terminal instance's user, D69). */
  userId: string | null;
}

/** Where the op runs, as the approval binds it (§3.5 "session"). */
export interface FsSessionBinding {
  terminalInstance: string;
  terminalSession: string;
  context: FsContextName;
  /** jump (Stage B): the bound record. */
  jump?: { sessionId: string; instanceId: string; uid: number; home: string };
}

/**
 * The exact payload a `terminal.fs.change` approval binds; its
 * `payloadHash()` is the D102 binding (op, target with file identity and
 * revision, caller, session). Built only from verified facts: the gate's
 * caller and session, the helper's plan. Never contents.
 */
export interface FsApprovalPayload {
  v: 1;
  op: FsDestructiveClass;
  plan: FsPlan;
  caller: FsCallerBinding;
  session: FsSessionBinding;
  /** replace: the new content's size and sha256 (review F3: swapped content on the retry is a `mismatch`). Never the content. */
  content?: FsContentBinding;
  /** move-replace: the destination as requested (review F7: bound even when nothing is there to replace). */
  to?: string;
}

/** What a replace approval binds of the new content (the gate hashes the request's decoded data). */
export interface FsContentBinding { bytes: number; sha256: string }

/** The request facts the gate adds to the plan's: the new content of a replace, the destination of a move. */
export interface FsRequestBinding { content?: FsContentBinding; to?: string }

/** The payload, with a fixed key order so equal facts hash equally. */
export function fsApprovalPayload(plan: FsPlan, caller: FsCallerBinding, session: FsSessionBinding, request: FsRequestBinding = {}): FsApprovalPayload {
  const facts = (f: FsObjectFacts): FsObjectFacts => ({
    path: f.path, type: f.type, dev: f.dev, ino: f.ino, parentDev: f.parentDev, parentIno: f.parentIno,
    ...(f.rev !== undefined ? { rev: f.rev } : {}),
    ...(f.treeDigest !== undefined ? { treeDigest: f.treeDigest } : {}),
    ...(f.entries !== undefined ? { entries: f.entries } : {}),
    ...(f.bytes !== undefined ? { bytes: f.bytes } : {}),
  });
  return {
    v: 1,
    op: plan.class,
    plan: {
      class: plan.class, target: facts(plan.target),
      ...(plan.replaced ? { replaced: facts(plan.replaced) } : {}),
      ...(plan.length !== undefined ? { length: plan.length } : {}),
    },
    caller: { principal: caller.principal, userId: caller.userId },
    session: {
      terminalInstance: session.terminalInstance, terminalSession: session.terminalSession, context: session.context,
      ...(session.jump ? { jump: { sessionId: session.jump.sessionId, instanceId: session.jump.instanceId, uid: session.jump.uid, home: session.jump.home } } : {}),
    },
    ...(request.content ? { content: { bytes: request.content.bytes, sha256: request.content.sha256 } } : {}),
    ...(request.to !== undefined ? { to: request.to } : {}),
  };
}

const fmtBytes = (n: number): string =>
  n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(1)} GB`;

/** The dialog's title and facts, server-built from the payload (§3.5 "Display"). No content preview. */
export function fsApprovalSummary(p: FsApprovalPayload): { title: string; details: string[] } {
  const t = p.plan.target;
  const deleteFile = `Delete ${t.path}${t.bytes !== undefined ? ` (${fmtBytes(t.bytes)})` : ''}`;
  const what = (() => {
    switch (p.op) {
      case 'delete': return t.type === 'dir' ? `Delete the empty folder ${t.path}` : deleteFile;
      // Review F4: only a folder is a tree; anything else is shown as the one object it is.
      case 'delete-recursive': return t.type === 'dir' ? `Delete ${t.entries ?? 0} files and folders (${fmtBytes(t.bytes ?? 0)}) under ${t.path}` : deleteFile;
      case 'replace': return `Replace the contents of ${t.path}${t.bytes !== undefined ? ` (${fmtBytes(t.bytes)})` : ''}`
        + (p.content ? ` with ${fmtBytes(p.content.bytes)} of new content` : '');
      case 'truncate': return p.plan.length === 0 ? `Empty ${t.path}` : `Cut ${t.path}${t.bytes !== undefined ? ` from ${fmtBytes(t.bytes)}` : ''} to ${fmtBytes(p.plan.length ?? 0)}`;
      case 'move-replace': return `Move ${t.path} over ${p.plan.replaced?.path ?? p.to ?? 'its target'}`;
    }
  })();
  const where = p.session.context === 'jump' && p.session.jump
    ? `inside ${p.session.jump.instanceId} as uid ${p.session.jump.uid} (home: ${p.session.jump.home})`
    : 'in the Terminal\'s own environment';
  return {
    title: what,
    details: [
      `Terminal session ${p.session.terminalSession} of ${p.session.terminalInstance}, ${where}`,
      // Review F8: whose files (D82 members).
      `Files of user ${p.caller.userId ?? 'unknown'}`,
      // Review F3: the size is shown; the digest is bound (payload hash), never displayed.
      ...(p.content ? [`New content: ${p.content.bytes} bytes (this exact content only)`] : []),
      ...(p.plan.replaced ? [`The existing ${p.plan.replaced.type === 'dir' ? 'folder' : 'file'} ${p.plan.replaced.path} is lost`] : []),
      'One operation, once: a later change asks again',
    ],
  };
}

// ── direct human initiation (owner Q4, §3.10) ───────────────────────────────

/** The facts the gate verified about one request, for `directHumanInitiation`. */
export interface FsInitiationFacts {
  /** The verified principal's kind; `user` = a human's login session by cookie. */
  principalKind: 'user' | 'instance' | 'apiKey' | 'operator' | 'anonymous' | 'system';
  /** The principal arrived by the shell's login cookie (not a bearer, not a relay claim). */
  viaLoginCookie: boolean;
  /** Any app identity on the request: an App Host page, a proxied call, an instance or sidecar, the System Terminal. */
  appIdentity: boolean;
  /** `Sec-Fetch-Site: same-origin` on the shell's own host and the shell's CSRF check passed. */
  shellSameOrigin: boolean;
  /** A single-use `user-action` nonce minted by the shell's own confirm dialog for exactly this op and target, and consumed now. */
  userActionNonceBindsThisOp: boolean;
}

/**
 * Whether a destructive op skips the approval (owner Q4): ONLY a human's
 * login session, with no app identity, from the shell's own origin, through
 * the shell's own UI with a nonce bound to exactly this op. When unsure:
 * false (approval required, G4). Never MCP, apps, agents, automation, the
 * System Terminal, the CLI (a TTY proves nothing), scripts or API keys.
 * In alpha no shell file UI mints the nonce, so no caller qualifies.
 */
export function directHumanInitiation(f: FsInitiationFacts): boolean {
  return f.principalKind === 'user'
    && f.viaLoginCookie === true
    && f.appIdentity === false
    && f.shellSameOrigin === true
    && f.userActionNonceBindsThisOp === true;
}

// ── the session context (§3.11, owner Q6 (b)) ───────────────────────────────

/** One open interactive session a Terminal instance opened through the exec bridge (sessions/ExecBridge.ts). */
export interface FsJumpSessionView {
  sessionId: string;
  /** The instance it entered. */
  instanceId: string;
  /** `user`/`app`: a jump; `root`: a root tab; `sidecar`: a sidecar jump. */
  kind: 'user' | 'app' | 'root' | 'sidecar';
  home: string | null;
  uid: number | null;
  /** The Terminal instance that opened it (the bridge caller's verified identity). */
  callerInstance: string;
  /** The attested link to the Terminal session that hosts it, if any. */
  binding?: { terminalInstance: string; terminalSession: string; boundAt: number };
}

export type FsContextResolution =
  | { context: 'terminal' }
  | { context: 'jump'; session: FsJumpSessionView }
  | { refused: 'context-unsupported' | 'context-unknown'; message: string };

/**
 * Which environment an fs call on Terminal session `terminalSession` of
 * instance `terminalInstance` runs in (§3.11): a pure function over the open
 * interactive sessions that instance opened (one-shot `aura exec` is not
 * counted). Fail closed (G4):
 *   (a) more than one session bound to it (nested, second jump) → unsupported
 *   (b) exactly one bound: user/app → `jump` (Stage A: unsupported unless
 *       `jumpSupported`); root or sidecar → unsupported
 *   (c) none bound to it, but some session of the instance is unbound →
 *       `context-unknown` (any of its sessions might host it; never a guess)
 *   (d) none at all → `terminal`
 */
export function resolveFsContext(
  terminalInstance: string, terminalSession: string, sessions: readonly FsJumpSessionView[],
  opts: { jumpSupported?: boolean } = {},
): FsContextResolution {
  const mine = sessions.filter((s) => s.callerInstance === terminalInstance);
  const bound = mine.filter((s) => s.binding && s.binding.terminalInstance === terminalInstance && s.binding.terminalSession === terminalSession);
  if (bound.length > 1) return { refused: 'context-unsupported', message: 'this Terminal session hosts more than one session (a nested or second jump); the filesystem API does not support that' };
  if (bound.length === 1) {
    const s = bound[0]!;
    if (s.kind === 'root') return { refused: 'context-unsupported', message: 'this Terminal session is a root tab; the filesystem API does not act as root' };
    if (s.kind === 'sidecar') return { refused: 'context-unsupported', message: 'this Terminal session is in a sidecar; the filesystem API does not support sidecars' };
    if (!opts.jumpSupported) return { refused: 'context-unsupported', message: `this Terminal session is inside ${s.instanceId} (aura jump); the filesystem API does not reach jump sessions yet` };
    return { context: 'jump', session: s };
  }
  // A binding that names another instance binds nothing: such a session counts as unbound.
  if (mine.some((s) => !s.binding || s.binding.terminalInstance !== terminalInstance)) {
    return { refused: 'context-unknown', message: 'a session this Terminal opened (aura jump) is not linked to a Terminal session, so the environment of this one is unknown; end that session or open it again from an up-to-date aura CLI' };
  }
  return { context: 'terminal' };
}
