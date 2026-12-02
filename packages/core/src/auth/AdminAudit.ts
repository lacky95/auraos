/**
 * The audit trail — the `audit:admin` Valkey stream (MAXLEN ~ 10000).
 *
 * One entry per owner change (grant / revoke, API key create / revoke,
 * manifest edits, approvals) and per identity event (setup, login, logout,
 * password reset or change, policy change, ticket creation; the host CLI's
 * plain read requests are folded per minute with a count, see setupTickets.ts). The actor is the
 * owner `user:<id>` (also when the owner approved an app's request; the
 * detail names the requester), the host `operator`, `system` or `anonymous`.
 * Entries from before D50 may name `admin (shared credential)`.
 *
 * Users are named by id, never by username (C6, D83): `user:<userId>` as
 * actor or target, the username at most in `detail`. Build the actor with
 * `actorOf` from an attribution; never parse `user:` back.
 *
 * D85 A3b: `actor` and `target` are local to the entry's `sys`. A foreign
 * principal would be written qualified (`user:<id>@<systemId>`), never bare;
 * no alpha path writes one.
 *
 * Passwords, codes, tokens and hashes never go in here: `detail` fields with
 * such names are dropped on write, at any depth.
 */
import type { Redis } from '@aura/kv-store';
import type { OperatorAttribution, UserAttribution, UserPrincipal } from './types.js';
import { localSystemId } from '../system/systemIdentity.js';

export type { OperatorAttribution, UserAttribution } from './types.js';

export const AUDIT_ADMIN_KEY = 'audit:admin';
export const AUDIT_MAXLEN = 10_000;

/**
 * D112 (owner decision 9 A): the execution trail of delegated interface
 * calls (`interface.call`, `interface.refused`), a stream of its own so its
 * volume never pushes owner changes (approvals, grants, revokes, expiry,
 * first use: `audit:admin`) out. Kept to exactly INTERFACE_AUDIT_MAXLEN
 * entries; every entry ever written is counted, so a trim is visible as
 * `retention().trimmed`, never a silent loss.
 */
export const INTERFACE_AUDIT_KEY = 'audit:interface';
export const INTERFACE_AUDIT_MAXLEN = 50_000;

/**
 * D112 (owner, F6): refused delegated requests, aggregated (one entry per
 * caller, target, reason and tool per window, with a count and the first and
 * last occurrence) in a retention of their own, so a consumer sending refused
 * requests can never push `interface.call` executions out of `audit:interface`.
 * Counted like it.
 */
export const INTERFACE_REFUSAL_AUDIT_KEY = 'audit:interface:refused';
export const INTERFACE_REFUSAL_AUDIT_MAXLEN = 20_000;

/** Which stream an `AdminAudit` writes, and how it is kept. */
export interface AuditStreamOptions {
  /** Default `audit:admin`. */
  key?: string;
  /** Default AUDIT_MAXLEN. */
  maxlen?: number;
  /** Trim to exactly `maxlen` (`=`) instead of approximately (`~`, the default). */
  exactTrim?: boolean;
  /** Count every entry written (`<key>:written`), so `retention()` can say how many were trimmed. */
  counted?: boolean;
}

/** How a counted stream is kept: its cap, how many entries were ever written, how many it holds, and how many were trimmed. */
export interface AuditRetention {
  key: string;
  cap: number;
  written: number;
  retained: number;
  trimmed: number;
  /** The oldest entry it still holds (stream id), if any. */
  oldest: string | null;
}

export const IDENTITY_AUDIT_ACTIONS = {
  setup: 'auth.setup',
  login: 'auth.login',
  logout: 'auth.logout',
  ticketCreated: 'auth.ticket-created',
  recordTampered: 'auth.record-tampered',
  identityKeyError: 'auth.identity-key-error',
  ownerRecovered: 'auth.owner-recovered',
  passwordChanged: 'auth.password-changed',
  passwordPolicyChanged: 'auth.password-policy-changed',
  passwordPolicyTampered: 'auth.password-policy-tampered',
  sessionsRevoked: 'auth.sessions-revoked',
  // I.2 (D82): member accounts. Created and disabled only by the host operator (5-main).
  userCreated: 'auth.user-created',
  /** D116 Q4: a username changed (by id; `detail` names the old and new name). */
  userRenamed: 'auth.user-renamed',
  userDisabled: 'auth.user-disabled',
  userEnabled: 'auth.user-enabled',
  /** D82 disable: the user's Terminal instances and jump sessions ended (kernel `endUserSessions`). */
  userSessionsEnded: 'auth.user-sessions-ended',
  /** A member's `app.use` / `app.jump` grant given or revoked by the host operator. */
  userGrant: 'auth.user-grant',
  /** A member's enrolment or reset with a one-time code (the owner's is `ownerRecovered`). */
  passwordReset: 'auth.password-reset',
} as const;

export function userAttribution(p: Pick<UserPrincipal, 'userId'> & { sessionId?: string }): UserAttribution {
  return { kind: 'user', userId: p.userId, ...(p.sessionId ? { session: p.sessionId.slice(0, 8) } : {}) };
}
export const operatorAttribution = (): OperatorAttribution => ({ kind: 'operator' });

export interface AuditEntry {
  /** Stream id `<ms>-<seq>`. */
  id: string;
  at: number;
  /** `user:<id>`, `operator`, `system` or `anonymous` (`admin (shared credential)` before D50). */
  actor: string;
  session?: string;
  action: string;
  target?: string;
  /** ok | denied | failed */
  outcome: string;
  detail?: Record<string, unknown>;
  /** The Aura the entry was written on (D47); absent on entries from before 3b. */
  systemId?: string;
}

export interface AuditInput {
  by: UserAttribution | OperatorAttribution | { kind: 'system' } | { kind: 'anonymous' };
  action: string;
  target?: string;
  outcome?: 'ok' | 'denied' | 'failed';
  detail?: Record<string, unknown>;
}

const SECRET_FIELD = /pass(word|wd|phrase)|secret|token|hash|credential|^(setup|reset|ticket)?_?code$/i;

function scrub(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[truncated]';
  if (Array.isArray(value)) return value.map((v) => scrub(v, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value)
      .filter(([k]) => !SECRET_FIELD.test(k))
      .map(([k, v]) => [k, scrub(v, depth + 1)]));
  }
  return value;
}

function actorOf(by: AuditInput['by']): string {
  if (by.kind === 'user') return `user:${by.userId}`;
  return by.kind;
}

const STREAM_ID = /^\d{1,20}-\d{1,20}$/;
/** Entries read per round trip while a filtered `list` searches the stream. */
const LIST_SCAN_PAGE = 1000;

/** What `AdminAudit.list` returns: paging, and the server-side filters. */
export interface AuditListFilter {
  /** Page back from just before this entry id. */
  before?: string;
  /** Only entries with one of these actions (exact names). */
  actions?: readonly string[];
  /** Only entries of this actor (`user:<id>`, `operator`, `system`, `anonymous`). */
  actor?: string;
}

function toEntry([id, f]: [string, string[]]): AuditEntry {
  const m: Record<string, string> = {};
  for (let i = 0; i + 1 < f.length; i += 2) m[f[i]!] = f[i + 1]!;
  let detail: Record<string, unknown> | undefined;
  try { detail = m['detail'] ? JSON.parse(m['detail']) as Record<string, unknown> : undefined; } catch { detail = undefined; }
  return {
    id, at: Number(m['at'] ?? 0), actor: m['actor'] ?? '', action: m['action'] ?? '',
    outcome: m['outcome'] ?? 'ok',
    ...(m['session'] ? { session: m['session'] } : {}),
    ...(m['target'] ? { target: m['target'] } : {}),
    ...(detail ? { detail } : {}),
    ...(m['sys'] ? { systemId: m['sys'] } : {}),
  };
}

export class AdminAudit {
  private readonly key: string;
  private readonly maxlen: number;

  constructor(
    private readonly redis: () => Redis,
    private readonly now: () => number = Date.now,
    private readonly systemId: () => string = () => localSystemId(),
    private readonly stream: AuditStreamOptions = {},
  ) {
    this.key = stream.key ?? AUDIT_ADMIN_KEY;
    this.maxlen = stream.maxlen ?? AUDIT_MAXLEN;
  }

  async record(e: AuditInput): Promise<string> {
    const fields: string[] = ['at', String(this.now()), 'actor', actorOf(e.by), 'action', e.action, 'outcome', e.outcome ?? 'ok'];
    if (e.by.kind === 'user' && e.by.session) fields.push('session', e.by.session);
    try { fields.push('sys', this.systemId()); } catch { /* an unreadable identity must not lose the entry */ }
    if (e.target) fields.push('target', e.target);
    if (e.detail) fields.push('detail', JSON.stringify(scrub(e.detail)));
    const trim = this.stream.exactTrim ? '=' : '~';
    if (!this.stream.counted) {
      const id = await this.redis().xadd(this.key, 'MAXLEN', trim, String(this.maxlen), '*', ...fields);
      return id ?? '';
    }
    // The entry and its count together: the count never says more or less than was written.
    const res = await this.redis().multi()
      .xadd(this.key, 'MAXLEN', trim, String(this.maxlen), '*', ...fields)
      .incr(`${this.key}:written`)
      .exec();
    const [err, id] = res?.[0] ?? [new Error('audit write failed'), null];
    if (err || res?.[1]?.[0]) throw err ?? res![1]![0];
    return typeof id === 'string' ? id : '';
  }

  /**
   * How a counted stream is kept (D112 9 A). `trimmed` = written − retained:
   * entries the cap removed, never silently.
   */
  async retention(): Promise<AuditRetention> {
    const r = this.redis();
    const [written, retained, first] = await Promise.all([
      r.get(`${this.key}:written`), r.xlen(this.key), r.xrange(this.key, '-', '+', 'COUNT', 1),
    ]);
    const w = Math.max(Number(written ?? 0) || 0, retained);
    return { key: this.key, cap: this.maxlen, written: w, retained, trimmed: w - retained, oldest: first[0]?.[0] ?? null };
  }

  /**
   * Newest first; `before` (a stream id) pages back from just before that entry.
   * `actions` / `actor` filter on the server: up to `limit` matching entries,
   * searched through everything the stream still holds (its cap bounds the
   * scan), so a reader looking for one kind of entry does not depend on the
   * newest `limit` rows.
   */
  async list(limit = 100, opts: AuditListFilter = {}): Promise<AuditEntry[]> {
    const n = Math.max(1, Math.min(1000, Math.floor(limit) || 100));
    let end = opts.before && STREAM_ID.test(opts.before) ? `(${opts.before}` : '+';
    const actions = opts.actions?.length ? new Set(opts.actions) : null;
    const actor = opts.actor || null;
    if (!actions && !actor) return (await this.redis().xrevrange(this.key, end, '-', 'COUNT', n)).map(toEntry);
    const out: AuditEntry[] = [];
    for (let scanned = 0; out.length < n && scanned < this.maxlen + LIST_SCAN_PAGE;) {
      const rows = await this.redis().xrevrange(this.key, end, '-', 'COUNT', LIST_SCAN_PAGE);
      for (const row of rows) {
        const e = toEntry(row);
        if ((!actions || actions.has(e.action)) && (!actor || e.actor === actor)) out.push(e);
        if (out.length >= n) break;
      }
      if (rows.length < LIST_SCAN_PAGE) break;
      scanned += rows.length;
      end = `(${rows[rows.length - 1]![0]}`;
    }
    return out;
  }
}
