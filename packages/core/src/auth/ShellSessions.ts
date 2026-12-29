/**
 * ShellSessionStore (D163): the kernel's shell session records, one KV
 * namespace per user.
 *
 *   user/<userId>/shells : <shellSessionId>   JSON ShellSessionRecord
 *
 * Ownership is the namespace: every method takes the VERIFIED user id (the
 * caller's principal, never a request field) and looks only in that user's
 * namespace. Another user's id therefore reads as unknown (null), exactly
 * like an id that never existed; routes answer 404 for both.
 *
 * The default shell (`default`) is synthesized: it exists for every user,
 * cannot be deleted, and is stored only to hold a name. Its content (the
 * workspaces document) is the shell's, not the kernel's
 * (`users/userData.ts` `readShellWorkspaces`).
 *
 * Attachment is not stored here: a tab's ClientSessions record names its
 * `shellSessionId` (`ClientSessions.ts`). `attach` and `touch` only stamp
 * `lastAttachedAt`, which a later expiry (D163 phase 3) reads through
 * `listExpired`.
 */
import { randomBytes } from 'node:crypto';
import { defaultKv, type KvNamespace } from '@aura/kv-store';
import {
  DEFAULT_OS_SESSION_ID, DEFAULT_SHELL_SESSION_ID, MAX_SHELL_SESSIONS_PER_USER, SHELL_SESSION_ERROR_CODES,
  SHELL_SESSION_ID_PATTERN, isShellSessionId, normalizeShellSessionName,
  type ShellSessionErrorCode, type ShellSessionRecord,
} from './shellSessionContracts.js';

/** The KV calls the store needs (`KvClient` has them). Structural, so tests can fake it. */
export interface ShellSessionKv {
  get(ns: KvNamespace | string, key: string): Promise<{ value: unknown; updatedAt?: number } | null>;
  set(ns: KvNamespace | string, key: string, value: unknown): Promise<unknown>;
  del(ns: KvNamespace | string, key: string): Promise<boolean>;
  list(ns: KvNamespace | string, opts?: { limit?: number }): Promise<string[]>;
  close?(): Promise<unknown>;
}

export interface ShellSessionStoreOptions {
  /** A KV client per operation (closed after it); default `defaultKv()`. */
  kv?: () => ShellSessionKv;
  now?: () => number;
}

export class ShellSessionError extends Error {
  constructor(public readonly code: ShellSessionErrorCode, public readonly status: number, message: string) {
    super(message);
    this.name = 'ShellSessionError';
  }
}

/** Same shape as the KV namespace regex (kv-store `KV_USER_NAMESPACE_PATTERN`). */
const USER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const shellSessionsNamespace = (userId: string): `user/${string}` => `user/${userId}/shells`;

function parse(raw: unknown, userId: string, id: string): ShellSessionRecord | null {
  const r = raw as Partial<ShellSessionRecord> | null;
  if (!r || typeof r !== 'object') return null;
  // A record names its own id and user; a copy under another key or user is not trusted.
  if (r.id !== id || r.userId !== userId) return null;
  return {
    id, userId,
    osSessionId: typeof r.osSessionId === 'string' ? r.osSessionId : DEFAULT_OS_SESSION_ID,
    ...(typeof r.name === 'string' && r.name ? { name: r.name } : {}),
    createdAt: Number(r.createdAt) || 0,
    lastAttachedAt: Number(r.lastAttachedAt) || 0,
  };
}

const synthesizedDefault = (userId: string): ShellSessionRecord => ({
  id: DEFAULT_SHELL_SESSION_ID, userId, osSessionId: DEFAULT_OS_SESSION_ID, createdAt: 0, lastAttachedAt: 0,
});

export class ShellSessionStore {
  private readonly kv: () => ShellSessionKv;
  private readonly now: () => number;
  /** Per user: create, rename and delete one after another (the limit and read-modify-write). */
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(opts: ShellSessionStoreOptions = {}) {
    this.kv = opts.kv ?? (() => defaultKv() as unknown as ShellSessionKv);
    this.now = opts.now ?? Date.now;
  }

  private async with<T>(fn: (kv: ShellSessionKv) => Promise<T>): Promise<T> {
    const kv = this.kv();
    try {
      return await fn(kv);
    } finally {
      await kv.close?.().catch(() => undefined);
    }
  }

  private serialized<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(userId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => undefined);
    this.queues.set(userId, tail);
    void tail.then(() => { if (this.queues.get(userId) === tail) this.queues.delete(userId); });
    return run;
  }

  private async load(kv: ShellSessionKv, userId: string, id: string): Promise<ShellSessionRecord | null> {
    const stored = parse((await kv.get(shellSessionsNamespace(userId), id))?.value, userId, id);
    if (id === DEFAULT_SHELL_SESSION_ID) return stored ?? synthesizedDefault(userId);
    return stored;
  }

  /** Every shell of the user: the default one first, then by creation. */
  async list(userId: string): Promise<ShellSessionRecord[]> {
    if (!USER_ID_RE.test(userId)) return [];
    return this.with(async (kv) => {
      const ids = (await kv.list(shellSessionsNamespace(userId), { limit: 1000 })).filter((k) => SHELL_SESSION_ID_PATTERN.test(k));
      const created: ShellSessionRecord[] = [];
      for (const id of ids) {
        const rec = await this.load(kv, userId, id);
        if (rec) created.push(rec);
      }
      created.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
      return [(await this.load(kv, userId, DEFAULT_SHELL_SESSION_ID))!, ...created];
    });
  }

  /** The user's shell `id`, or null (unknown, malformed, or another user's). */
  async get(userId: string, id: string): Promise<ShellSessionRecord | null> {
    if (!USER_ID_RE.test(userId) || !isShellSessionId(id)) return null;
    return this.with((kv) => this.load(kv, userId, id));
  }

  /**
   * A new independent shell. Refuses any AuraOS session but the default one
   * (`OS_SESSION_UNSUPPORTED`, until New Session exists) and the
   * `MAX_SHELL_SESSIONS_PER_USER`-th shell (`SHELL_SESSION_LIMIT`).
   */
  async create(userId: string, opts: { name?: string | null; osSessionId?: string } = {}): Promise<ShellSessionRecord> {
    if (!USER_ID_RE.test(userId)) throw new ShellSessionError(SHELL_SESSION_ERROR_CODES.notFound, 404, 'unknown user');
    if (opts.osSessionId !== undefined && opts.osSessionId !== DEFAULT_OS_SESSION_ID) {
      throw new ShellSessionError(SHELL_SESSION_ERROR_CODES.osSessionUnsupported, 400, 'only the default AuraOS session exists');
    }
    const name = opts.name === undefined ? null : normalizeShellSessionName(opts.name);
    if (name === undefined) throw new ShellSessionError(SHELL_SESSION_ERROR_CODES.invalidName, 400, 'invalid shell name');
    return this.serialized(userId, () => this.with(async (kv) => {
      const existing = (await kv.list(shellSessionsNamespace(userId), { limit: 1000 })).filter((k) => SHELL_SESSION_ID_PATTERN.test(k));
      if (existing.length + 1 >= MAX_SHELL_SESSIONS_PER_USER) {
        throw new ShellSessionError(SHELL_SESSION_ERROR_CODES.limit, 409, `at most ${MAX_SHELL_SESSIONS_PER_USER} shells per user`);
      }
      const at = this.now();
      const rec: ShellSessionRecord = {
        id: `sh-${randomBytes(12).toString('base64url')}`, userId, osSessionId: DEFAULT_OS_SESSION_ID,
        ...(name ? { name } : {}), createdAt: at, lastAttachedAt: at,
      };
      await kv.set(shellSessionsNamespace(userId), rec.id, rec);
      return rec;
    }));
  }

  /** Set or clear (`null`, empty) the name. Null for an unknown shell. The default shell is stored only while it has a name. */
  async rename(userId: string, id: string, name: string | null): Promise<ShellSessionRecord | null> {
    const next = normalizeShellSessionName(name);
    if (next === undefined) throw new ShellSessionError(SHELL_SESSION_ERROR_CODES.invalidName, 400, 'invalid shell name');
    if (!USER_ID_RE.test(userId) || !isShellSessionId(id)) return null;
    return this.serialized(userId, () => this.with(async (kv) => {
      const rec = await this.load(kv, userId, id);
      if (!rec) return null;
      const { name: _old, ...rest } = rec;
      const renamed: ShellSessionRecord = { ...rest, ...(next ? { name: next } : {}) };
      if (id === DEFAULT_SHELL_SESSION_ID && !next) await kv.del(shellSessionsNamespace(userId), id);
      else await kv.set(shellSessionsNamespace(userId), id, renamed);
      return renamed;
    }));
  }

  /**
   * Remove the record. False for an unknown shell; the default shell refuses
   * (`SHELL_SESSION_DEFAULT_PROTECTED`). The shell's workspaces document and
   * its windows are the caller's to handle (the shell's delete route).
   */
  async delete(userId: string, id: string): Promise<boolean> {
    if (id === DEFAULT_SHELL_SESSION_ID) {
      throw new ShellSessionError(SHELL_SESSION_ERROR_CODES.defaultProtected, 409, 'the default shell cannot be deleted');
    }
    if (!USER_ID_RE.test(userId) || !SHELL_SESSION_ID_PATTERN.test(id)) return false;
    return this.serialized(userId, () => this.with(async (kv) => {
      if (!(await this.load(kv, userId, id))) return false;
      return kv.del(shellSessionsNamespace(userId), id);
    }));
  }

  /** Stamp `lastAttachedAt`. False for an unknown shell. Never writes the default shell (nothing to expire). */
  async touch(userId: string, id: string, at: number = this.now()): Promise<boolean> {
    return (await this.stamp(userId, id, at)) !== null;
  }

  /**
   * The ownership check before a client attaches: the user's record, stamped,
   * or null (unknown or another user's).
   */
  attach(userId: string, id: string): Promise<ShellSessionRecord | null> {
    return this.stamp(userId, id, this.now());
  }

  private async stamp(userId: string, id: string, at: number): Promise<ShellSessionRecord | null> {
    if (!USER_ID_RE.test(userId) || !isShellSessionId(id)) return null;
    if (id === DEFAULT_SHELL_SESSION_ID) return this.get(userId, id);
    return this.serialized(userId, () => this.with(async (kv) => {
      const rec = await this.load(kv, userId, id);
      if (!rec) return null;
      const next = { ...rec, lastAttachedAt: Math.max(rec.lastAttachedAt, at) };
      if (next.lastAttachedAt !== rec.lastAttachedAt) await kv.set(shellSessionsNamespace(userId), id, next);
      return next;
    }));
  }

  /** The user's created shells no client attached to for `maxAgeMs` (never the default one). */
  async listExpired(userId: string, maxAgeMs: number, now: number = this.now()): Promise<ShellSessionRecord[]> {
    return (await this.list(userId)).filter((r) => r.id !== DEFAULT_SHELL_SESSION_ID && now - r.lastAttachedAt > maxAgeMs);
  }
}
