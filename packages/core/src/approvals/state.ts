/**
 * Pure helpers for approvals: the payload hash, ids, and the one
 * state-transition function every `ApprovalStore` applies.
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  APPROVAL_TTL_MS, FINAL_APPROVAL_STATES, HOLD_TTL_MS, MAX_DENIAL_FEEDBACK,
  type ApprovalCanceller, type ApprovalClaim, type ApprovalDecider, type ApprovalRecord, type ApprovalRefusal,
  type ApprovalDisplay, type ApprovalRequest, type ApprovalRequester, type ApprovalState,
} from './types.js';

// ── payload hash ────────────────────────────────────────────────────────────

/**
 * A stable JSON serialization: object keys sorted (by UTF-16 code unit),
 * no whitespace, `undefined` object members left out as JSON.stringify does.
 * Throws on anything JSON can't carry unchanged: non-finite numbers, bigint,
 * functions, symbols, `undefined` in an array or at the top, objects that are
 * not plain (Date, Map, class instances) and cycles. Two payloads that would
 * parse back equal serialize equal.
 */
export function canonicalJson(value: unknown): string {
  const seen = new Set<object>();
  const walk = (v: unknown, path: string): string => {
    if (v === null) return 'null';
    switch (typeof v) {
      case 'string': return JSON.stringify(v);
      case 'boolean': return v ? 'true' : 'false';
      case 'number':
        if (!Number.isFinite(v)) throw new TypeError(`canonicalJson: non-finite number at ${path}`);
        return JSON.stringify(v);
      case 'object': break;
      default: throw new TypeError(`canonicalJson: ${typeof v} at ${path}`);
    }
    const obj = v as object;
    if (seen.has(obj)) throw new TypeError(`canonicalJson: cycle at ${path}`);
    seen.add(obj);
    let out: string;
    if (Array.isArray(obj)) {
      out = `[${obj.map((item, i) => {
        if (item === undefined) throw new TypeError(`canonicalJson: undefined at ${path}[${i}]`);
        return walk(item, `${path}[${i}]`);
      }).join(',')}]`;
    } else {
      const proto = Object.getPrototypeOf(obj);
      if (proto !== Object.prototype && proto !== null) throw new TypeError(`canonicalJson: not a plain object at ${path}`);
      const rec = obj as Record<string, unknown>;
      const keys = Object.keys(rec).filter((k) => rec[k] !== undefined).sort();
      out = `{${keys.map((k) => `${JSON.stringify(k)}:${walk(rec[k], `${path}.${k}`)}`).join(',')}}`;
    }
    seen.delete(obj);
    return out;
  };
  if (value === undefined) throw new TypeError('canonicalJson: undefined');
  return walk(value, '$');
}

/** SHA-256 (lowercase hex) of `canonicalJson(payload)`. Throws like it. */
export function payloadHash(payload: unknown): string {
  return createHash('sha256').update(canonicalJson(payload), 'utf8').digest('hex');
}

export const PAYLOAD_HASH_RE = /^[0-9a-f]{64}$/;

// ── ids ─────────────────────────────────────────────────────────────────────

export const APPROVAL_ID_PREFIX = 'apr_';
/** `apr_` + 22 base64url characters (128 random bits). */
export const APPROVAL_ID_RE = /^apr_[A-Za-z0-9_-]{22}$/;

export function newApprovalId(): string {
  return APPROVAL_ID_PREFIX + randomBytes(16).toString('base64url');
}

export const isApprovalId = (v: unknown): v is string => typeof v === 'string' && APPROVAL_ID_RE.test(v);

// ── requester identity ──────────────────────────────────────────────────────

/** A stable key for a requester: per-requester limits and the consume check. */
export const requesterKey = (r: ApprovalRequester): string => canonicalJson(r);

export const sameRequester = (a: ApprovalRequester, b: ApprovalRequester): boolean =>
  requesterKey(a) === requesterKey(b);

// ── states ──────────────────────────────────────────────────────────────────

/**
 * Characters a reader does not see as what they are: controls, bidi controls,
 * zero width, tags, line separators, spaces other than the plain one. Not
 * the selector that makes a symbol an emoji.
 */
const UNSEEN = /(?![\n\t ])(?!(?<=\p{Extended_Pictographic})\ufe0f)[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/gu;

/** `raw` with each of them written out (`\\r`, `<U+202E>`), never removed: the owner must see that it is there. */
export const shownText = (raw: string): string =>
  raw.replace(UNSEEN, (c) => (c === '\r' ? '\\r' : `<U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}>`));

/** The same for a text that is one line: a line break in it would print as a fact of its own (aura-cli `approvalLines`). */
const shownLine = (raw: string): string => shownText(raw).replaceAll('\n', '\\n');

/** What the dialog shows, from whatever manifest, series or repository it came. (An `explanation` is cleaned where it is taken.) */
function shownDisplay(d: ApprovalDisplay): ApprovalDisplay {
  return {
    ...d, title: shownLine(d.title), details: d.details.map(shownLine), requestedBy: shownLine(d.requestedBy),
    ...(d.reason !== undefined ? { reason: shownLine(d.reason) } : {}),
    ...(d.highRisk ? { highRisk: d.highRisk.map((r) => ({ ...r, item: shownLine(r.item), why: shownLine(r.why) })) } : {}),
    ...(d.diff !== undefined ? { diff: shownText(d.diff) } : {}),
    ...(d.choices?.items ? { choices: { ...d.choices, items: d.choices.items.map((x) => ({ ...x, label: shownLine(x.label) })) } } : {}),
  };
}

/** A patch as an approval shows it: its file, and `change` in place of the diff in `content` when the real one is known. */
export interface ShownPatch { file: string; content: string; change?: string }

/** The diff an approval shows is clipped to this many characters. */
export const DIALOG_DIFF_LIMIT = 256 * 1024;
const MESSAGE_LINES = 40;
const MESSAGE_CHARS = 4000;
const LINE_WIDTH = 400;

/**
 * The diff of an approval: each patch's message (short, every line behind
 * `# `, so none passes for a part of the diff), then its change. A line too
 * wide for the box goes on behind `~ `. `notes`: what the facts of the
 * approval must say about it, when it is not complete.
 */
export function approvalDiff(patches: ShownPatch[], where: string): { diff: string; notes: string[] } {
  const parts: string[] = [];
  let length = -1;
  // Only what can be shown is worked on: writing a character out never makes the text shorter.
  for (let i = 0; i < patches.length && length <= DIALOG_DIFF_LIMIT; i++) {
    const { file, content, change } = patches[i]!;
    const at = content.startsWith('diff --git ') ? 0 : content.indexOf('\ndiff --git ') + 1 || content.length;
    const message = shownText(content.slice(0, Math.min(at, MESSAGE_CHARS))).trimEnd();
    const short = message.slice(0, MESSAGE_CHARS).split('\n').slice(0, MESSAGE_LINES);
    const cut = at > MESSAGE_CHARS || short.join('\n').length < message.length;
    const part = [
      `# Patch ${i + 1} of ${patches.length}: ${shownText(file)}`, ...short.map((l) => `# ${l}`),
      ...(cut ? [`# (the message is cut here: ${at} characters in all)`] : []), '',
      shownText((change ?? content.slice(at)).slice(0, DIALOG_DIFF_LIMIT + 1)),
    ].join('\n').split('\n').map(folded).join('\n');
    parts.push(part);
    length += part.length + 1;
  }
  const diff = parts.join('\n');
  if (length <= DIALOG_DIFF_LIMIT) return { diff, notes: [] };
  const last = parts.length;
  const missing = last < patches.length ? `, and patch ${last + 1}${last + 1 < patches.length ? ` to ${patches.length}` : ''} not at all` : '';
  const note = `NOT COMPLETE: the diff below ends after ${DIALOG_DIFF_LIMIT} characters: it shows patch ${last} only in part${missing}. ${where}`;
  return { diff: `${diff.slice(0, DIALOG_DIFF_LIMIT)}\n# ${note}`, notes: [note] };
}

function folded(line: string): string {
  if (line.length * 8 <= LINE_WIDTH) return line;
  let out = '', width = 0;
  for (const c of line) {
    width += c === '\t' ? 8 : 1;
    if (width > LINE_WIDTH) { out += '\n~ '; width = 1; }
    out += c;
  }
  return out;
}

/** A new pending record. The store supplies the id and the clock. */
export function newApprovalRecord(request: ApprovalRequest, id: string, now: number): ApprovalRecord {
  return { id, ...request, display: shownDisplay(request.display), class: request.class ?? 'forced', state: 'pending', createdAt: now, expiresAt: now + APPROVAL_TTL_MS };
}

/** The state as of `now`: an open record past its deadline reads `expired`. */
export function effectiveApprovalState(record: Pick<ApprovalRecord, 'state' | 'expiresAt'>, now: number): ApprovalState {
  if (FINAL_APPROVAL_STATES.has(record.state)) return record.state;
  return now >= record.expiresAt ? 'expired' : record.state;
}

/**
 * D102: the owner's feedback as stored, with a Deny and (owner, 2026-12-23)
 * an Approve: plain text (control characters other than newline and tab
 * removed), trimmed, at most MAX_DENIAL_FEEDBACK characters. Undefined when
 * there is nothing left.
 */
export function denialFeedback(x: unknown): string | undefined {
  if (typeof x !== 'string') return undefined;
  // eslint-disable-next-line no-control-regex
  const clean = x.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, '').trim();
  return clean ? [...clean].slice(0, MAX_DENIAL_FEEDBACK).join('') : undefined;
}

export type ApprovalEvent =
  | { type: 'approve'; by: ApprovalDecider; feedback?: string }
  | { type: 'deny'; by: ApprovalDecider; feedback?: string }
  /** D102 Later: a deferrable pending record stays pending, with a longer deadline. */
  | { type: 'hold'; by: ApprovalDecider }
  /** D102: the requester withdraws, or the system cancels a stale request. */
  | { type: 'cancel'; by: ApprovalCanceller }
  /** The hold notification's id (null clears it). Not a state change. */
  | { type: 'notice'; notice: string | null }
  | { type: 'consume'; claim: ApprovalClaim }
  /** Mark an open record that is past its deadline. */
  | { type: 'expire' };

export type ApprovalTransition =
  | { ok: true; record: ApprovalRecord }
  | { ok: false; reason: ApprovalRefusal };

/** Whether `by` satisfies the record's level. An operator is always fresh (D18). */
function satisfiesLevel(record: ApprovalRecord, by: ApprovalDecider): boolean {
  return record.level === 'session' || by.kind === 'operator' || by.fresh;
}

/**
 * The one transition function. Pure: it returns a new record or a refusal,
 * and never changes `record`.
 *
 *   pending  + approve  → approved   (before expiresAt, level satisfied;
 *                                     expiresAt = now + APPROVAL_TTL_MS, D102)
 *   pending  + deny     → denied     (before expiresAt; optional feedback)
 *   pending  + hold     → pending    (deferrable, not held yet: heldAt,
 *                                     expiresAt = createdAt + HOLD_TTL_MS)
 *   pending | approved + cancel → cancelled  (the requester itself, or the system)
 *   pending | approved + notice → same state, notice set or cleared
 *   approved + consume  → consumed   (before expiresAt, claim matches exactly)
 *   pending | approved + expire → expired   (at or after expiresAt)
 *
 * Everything else is refused, including any event on a final state. Holding
 * never approves and can't be repeated, so it can't push the deadline.
 */
// @security-control inv.approval-integrity (bound, single use, expiring; hold never approves)
export function transitionApproval(record: ApprovalRecord, event: ApprovalEvent, now: number): ApprovalTransition {
  const state = effectiveApprovalState(record, now);

  if (event.type === 'expire') {
    if (FINAL_APPROVAL_STATES.has(record.state) || state !== 'expired') return { ok: false, reason: 'wrong-state' };
    return { ok: true, record: { ...record, state: 'expired' } };
  }

  if (state === 'expired') return { ok: false, reason: 'expired' };

  switch (event.type) {
    case 'approve': {
      if (state !== 'pending') return { ok: false, reason: 'wrong-state' };
      if (!satisfiesLevel(record, event.by)) return { ok: false, reason: 'needs-fresh-auth' };
      // D102: the use window starts at the explicit approve, held or not.
      const feedback = denialFeedback(event.feedback);
      return { ok: true, record: { ...record, state: 'approved', decidedBy: event.by, approvedAt: now, expiresAt: now + APPROVAL_TTL_MS, ...(feedback ? { feedback } : {}) } };
    }
    case 'deny': {
      if (state !== 'pending') return { ok: false, reason: 'wrong-state' };
      const feedback = denialFeedback(event.feedback);
      return { ok: true, record: { ...record, state: 'denied', decidedBy: event.by, ...(feedback ? { feedback } : {}) } };
    }
    case 'hold': {
      if (state !== 'pending' || record.heldAt !== undefined) return { ok: false, reason: 'wrong-state' };
      if (record.class !== 'deferrable') return { ok: false, reason: 'not-deferrable' };
      return {
        ok: true,
        record: { ...record, heldAt: now, heldBy: event.by, expiresAt: Math.max(record.expiresAt, record.createdAt + HOLD_TTL_MS) },
      };
    }
    case 'cancel': {
      if (state !== 'pending' && state !== 'approved') return { ok: false, reason: 'wrong-state' };
      const by = event.by;
      if (by.kind === 'requester' && !sameRequester(by.requester, record.requester)) return { ok: false, reason: 'mismatch' };
      const cancelledBy = by.kind === 'requester' ? 'requester' as const : `system:${by.reason}` as const;
      return { ok: true, record: { ...record, state: 'cancelled', cancelledBy } };
    }
    case 'notice': {
      if (state !== 'pending' && state !== 'approved') return { ok: false, reason: 'wrong-state' };
      const { notice: _old, ...rest } = record;
      return { ok: true, record: event.notice ? { ...rest, notice: event.notice } : rest };
    }
    case 'consume': {
      if (state !== 'approved') return { ok: false, reason: 'wrong-state' };
      const c = event.claim;
      if (c.action !== record.action || c.payloadHash !== record.payloadHash || !sameRequester(c.requester, record.requester)) {
        return { ok: false, reason: 'mismatch' };
      }
      return { ok: true, record: { ...record, state: 'consumed' } };
    }
    default:
      return { ok: false, reason: 'wrong-state' };
  }
}
