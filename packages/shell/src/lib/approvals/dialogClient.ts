/**
 * The browser half of the owner's approval dialog (components/shell/
 * OwnerPasswordDialog.astro): what an approval looks like to it, and the only
 * answers it may send back to an app. Pure, so tests pin both.
 *
 * An app learns only the outcome. `aura.user.confirm.result` carries
 * `{confirmed, approvalId?}` (D49): no password, no reason for a no, so a
 * wrong password and a cancel look the same. The one exception is the
 * owner's own words typed with a Deny (D102 denial feedback) or an Approve
 * (owner, 2026-12-23): they are the owner's deliberate message to the
 * requester and grant nothing.
 *
 * D112: an approval whose display has `choices` (an `interface.grant`) shows
 * one checkbox per requested item, all ticked (untick only, never add), and
 * an expiry dropdown; Approve needs one item left, and the approve request
 * carries `choice` (`choiceOf`). The server validates it against the record
 * again: this is a convenience, never the check.
 */

/** The owner's view of a pending approval (lib/approvals/service.ts `ownerView`). */
export interface ApprovalDialogView {
  id: string;
  action: string;
  level: 'session' | 'fresh';
  state: 'pending' | 'approved' | 'denied' | 'consumed' | 'expired' | 'cancelled';
  expiresAt: number;
  /** D102: `deferrable` offers Later; older servers send none (forced). */
  class: 'forced' | 'deferrable';
  /** D102: when the owner put it on hold; a held request never pops up by itself. */
  heldAt?: number;
  display: {
    title: string; details: string[]; requestedBy: string; reason?: string;
    /** The server's high-risk review, shown first (lib/approvals/display.ts `installRisks`). */
    highRisk?: Array<{ item: string; why: string; added: boolean }>;
    /** D109 AF2: the requester's summary (Markdown), rendered apart from the facts. */
    explanation?: { format: 'markdown'; text: string };
    /** The exact change (a patch activation), shown collapsed. */
    diff?: string;
    /** D112: the owner's choices (server-built; core `ApprovalChoices`). */
    choices?: DialogChoices;
  };
  appId: string | null;
  /** The app "Deny and block" would block (L4), or null: no block offered. */
  blockable: string | null;
  /** How a `fresh` approval is given on this connection, as the server decided it (D18, D63). */
  freshVia: 'password' | 'operator';
}

/** The expiry options the dialog knows (core `EXPIRY_OPTIONS`), with their labels in the owner's wording. */
export const EXPIRY_LABELS: Readonly<Record<string, string>> = Object.freeze({
  '15m': '15 minutes', '1h': '1 hour', '24h': '24 hours', '7d': '7 days', '30d': '30 days', '90d': '90 days',
  never: 'Never', custom: 'Custom (date and time)',
});

export interface DialogChoices {
  items?: Array<{ id: string; label: string; hint?: string }>;
  expiry?: { options: string[]; default: string };
}

export type ApprovalWaiterKind = 'approval' | 'confirm';
export type ApprovalOutcome = 'approved' | 'denied' | 'expired' | 'cancelled' | 'unavailable';

/**
 * The dialog guards (5.10 "No accidental approval"; owner, 2026-11-29), from
 * the moment a request is shown and again for every new request: for
 * KEYBOARD_GUARD_MS no key decides it (Enter, Esc, Space on a button; typing
 * into its fields works at once, owner 2026-12-23), and for POINTER_GUARD_MS
 * no click or tap on its answer buttons does. Both are 3 s (owner,
 * 2026-12-28: Approve and Deny are guarded for 3 seconds across mouse, touch
 * and keyboard; the fields are usable at once). Approve's label counts it
 * down. Someone still typing or tapping elsewhere can't answer a dialog that
 * pops up under their hands.
 */
export const KEYBOARD_GUARD_MS = 3000;
export const POINTER_GUARD_MS = 3000;

/** Approve's label: `APPROVE (3)` … `APPROVE (1)` while the guards run (nothing decides), then `APPROVE`. */
export function approveLabel(leftMs: number): string {
  return leftMs > 0 ? `APPROVE (${Math.ceil(leftMs / 1000)})` : 'APPROVE';
}

export const APPROVAL_ID_RE = /^apr_[A-Za-z0-9_-]{22}$/;

/** A server answer as a view the dialog can show, or null. `protocol`: the page's (`location.protocol`). */
export function parseApprovalView(x: unknown, protocol = 'https:'): ApprovalDialogView | null {
  if (!x || typeof x !== 'object') return null;
  const v = x as Record<string, unknown>;
  const d = v['display'] as Record<string, unknown> | undefined;
  if (typeof v['id'] !== 'string' || !APPROVAL_ID_RE.test(v['id'])) return null;
  if (v['level'] !== 'session' && v['level'] !== 'fresh') return null;
  if (typeof v['state'] !== 'string' || typeof v['expiresAt'] !== 'number' || typeof v['action'] !== 'string') return null;
  if (!d || typeof d['title'] !== 'string' || typeof d['requestedBy'] !== 'string' || !Array.isArray(d['details'])) return null;
  const choices = parseChoices(d['choices']);
  return {
    id: v['id'], action: v['action'], level: v['level'], state: v['state'] as ApprovalDialogView['state'], expiresAt: v['expiresAt'],
    class: v['class'] === 'deferrable' ? 'deferrable' : 'forced',
    ...(typeof v['heldAt'] === 'number' ? { heldAt: v['heldAt'] } : {}),
    display: {
      title: d['title'], requestedBy: d['requestedBy'],
      details: (d['details'] as unknown[]).filter((l): l is string => typeof l === 'string'),
      ...(typeof d['reason'] === 'string' ? { reason: d['reason'] } : {}),
      ...(Array.isArray(d['highRisk']) ? { highRisk: parseRisks(d['highRisk']) } : {}),
      ...(explanationOf(d['explanation']) ? { explanation: explanationOf(d['explanation'])! } : {}),
      ...(typeof d['diff'] === 'string' && d['diff'] ? { diff: d['diff'] } : {}),
      ...(choices ? { choices } : {}),
    },
    appId: typeof v['appId'] === 'string' ? v['appId'] : null,
    blockable: typeof v['blockable'] === 'string' ? v['blockable'] : null,
    freshVia: freshViaOf(v['freshVia'], protocol),
  };
}

/** D109 AF2: a well-formed requester summary (Markdown text), else none. */
function explanationOf(x: unknown): { format: 'markdown'; text: string } | null {
  const o = x as Record<string, unknown> | null;
  return o && typeof o === 'object' && o['format'] === 'markdown' && typeof o['text'] === 'string' && o['text'] ? { format: 'markdown', text: o['text'] } : null;
}

/** The well-formed high-risk lines of a view; anything else is dropped. */
function parseRisks(x: unknown[]): Array<{ item: string; why: string; added: boolean }> {
  return x.flatMap((r) => {
    const o = r as Record<string, unknown> | null;
    return o && typeof o['item'] === 'string' && typeof o['why'] === 'string' ? [{ item: o['item'], why: o['why'], added: o['added'] === true }] : [];
  });
}

/**
 * The well-formed choices of a view, or undefined. Items need an id and a
 * label; the expiry only options the dialog knows, with a default among them.
 */
export function parseChoices(x: unknown): DialogChoices | undefined {
  if (!x || typeof x !== 'object') return undefined;
  const c = x as Record<string, unknown>;
  const out: DialogChoices = {};
  if (Array.isArray(c['items'])) {
    const items = c['items'].flatMap((i) => {
      const o = i as Record<string, unknown> | null;
      if (!o || typeof o['id'] !== 'string' || !o['id'] || typeof o['label'] !== 'string') return [];
      return [{ id: o['id'], label: o['label'], ...(typeof o['hint'] === 'string' ? { hint: o['hint'] } : {}) }];
    });
    out.items = [...new Map(items.map((i) => [i.id, i])).values()];
  }
  const e = c['expiry'] as Record<string, unknown> | undefined;
  if (e && Array.isArray(e['options'])) {
    const options = e['options'].filter((o): o is string => typeof o === 'string' && o in EXPIRY_LABELS);
    const def = typeof e['default'] === 'string' && options.includes(e['default']) ? e['default'] : options[0];
    if (options.length && def) out.expiry = { options, default: def };
  }
  return out.items || out.expiry ? out : undefined;
}

/** A `datetime-local` value (the owner's local time) as ms since the epoch, or null. */
export function customExpiryAt(value: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(value)) return null;
  const at = new Date(value).getTime();
  return Number.isFinite(at) ? at : null;
}

/**
 * The approve request's `choice` from what the owner ticked and picked, or
 * an error text for the dialog. Only ids the view offered are sent.
 */
export function choiceOf(
  choices: DialogChoices, ticked: readonly string[], option: string, custom: string,
): { choice: { items?: string[]; expiry?: { option: string; at?: number } } } | { error: string } {
  const choice: { items?: string[]; expiry?: { option: string; at?: number } } = {};
  if (choices.items) {
    const offered = new Set(choices.items.map((i) => i.id));
    const items = ticked.filter((t) => offered.has(t));
    if (items.length === 0) return { error: 'Tick at least one tool to approve this.' };
    choice.items = items;
  }
  if (choices.expiry) {
    if (!choices.expiry.options.includes(option)) return { error: 'Choose when this ends.' };
    if (option === 'custom') {
      const at = customExpiryAt(custom);
      if (at === null) return { error: 'Enter the date and time it ends.' };
      if (at <= Date.now()) return { error: 'That date and time is in the past.' };
      choice.expiry = { option, at };
    } else choice.expiry = { option };
  }
  return { choice };
}

/**
 * The server's `freshVia`; an older server sends none, and then only HTTPS
 * takes the password, as it did (D18).
 */
export function freshViaOf(x: unknown, protocol: string): 'password' | 'operator' {
  if (x === 'password' || x === 'operator') return x;
  return protocol === 'https:' ? 'password' : 'operator';
}

/** The outcome a record's state means for whoever waits on it. Null while it is still open. */
export function outcomeOf(state: string | undefined): ApprovalOutcome | null {
  switch (state) {
    case 'pending': return null;
    case 'approved': case 'consumed': return 'approved';
    case 'denied': return 'denied';
    case 'expired': return 'expired';
    case 'cancelled': return 'cancelled';
    default: return 'unavailable';
  }
}

/** The one answer to an app's `aura.approval.request` or `aura.user.confirm.request`. */
export function approvalReply(kind: ApprovalWaiterKind, requestId: unknown, approvalId: string, outcome: ApprovalOutcome, feedback?: string) {
  const rid = typeof requestId === 'string' ? requestId : '';
  const words = (outcome === 'denied' || outcome === 'approved') && feedback ? { feedback } : {};
  if (kind === 'confirm') {
    return outcome === 'approved'
      ? { type: 'aura.user.confirm.result' as const, requestId: rid, confirmed: true, approvalId, ...words }
      : { type: 'aura.user.confirm.result' as const, requestId: rid, confirmed: false, ...words };
  }
  return outcome === 'approved'
    ? { type: 'aura.approval.result' as const, requestId: rid, approvalId, ok: true, ...words }
    : { type: 'aura.approval.result' as const, requestId: rid, approvalId, ok: false, error: outcome, ...words };
}

/** D18: a `fresh` approval on HTTP with HTTPS required (D63). The server refuses the password there (`operator-required`). */
export function operatorRequiredText(approvalId: string): string {
  return `This needs HTTPS, or approve on the host with \`aura approve ${approvalId}\`.`;
}

/** D63: a `fresh` approval whose password goes over plain HTTP. Informational only. */
export const PASSWORD_OVER_HTTP_NOTE = '(HTTP: password sent unencrypted)';

export function passwordTransportNote(view: Pick<ApprovalDialogView, 'level' | 'freshVia'>, protocol: string): string | null {
  return view.level === 'fresh' && view.freshVia === 'password' && protocol !== 'https:' ? PASSWORD_OVER_HTTP_NOTE : null;
}

/**
 * D56 (owner decision): a secret may be stored over plain HTTP, with this
 * notice under the secret field. None on HTTPS, none for other approvals.
 */
export const SECRET_OVER_HTTP_NOTICE = 'This connection is not encrypted — use HTTPS for sensitive secrets.';

export function secretTransportNotice(action: string, protocol: string): string | null {
  return action === 'credential.store' && protocol !== 'https:' ? SECRET_OVER_HTTP_NOTICE : null;
}

/** The dialog's text for a refused decision. */
export function decisionErrorText(error: string | undefined, approvalId: string): string {
  switch (error) {
    case 'invalid-credentials': return 'The password is wrong.';
    case 'password-required': return 'Enter your password to approve this.';
    case 'rate-limited': return 'Too many attempts. Wait a minute and try again.';
    case 'operator-required': return operatorRequiredText(approvalId);
    case 'locked': return 'Unlock the screen first.';
    case 'login-required': return 'Your login session has ended. Sign in again.';
    case 'forbidden-origin': return 'This page may not decide approvals.';
    case 'secret-required': return 'Enter the secret to approve this.';
    case 'secret-too-long': return 'That secret is too long (4 KiB at most).';
    case 'other-user': return 'This request acts for another user.';
    case 'store-failed': return 'AuraOS could not keep the secret. Try again.';
    case 'not-deferrable': return 'This request must be decided now.';
    case 'stale': return 'This request is no longer valid and was cancelled.';
    // D112: the server's check of the tools and the expiry.
    case 'items-required': return 'Tick at least one tool to approve this.';
    case 'item-not-requested': case 'invalid-items': return 'Only the requested tools can be approved; adding one needs a new request.';
    case 'invalid-expiry': return 'Choose when this ends.';
    case 'expiry-in-past': return 'The end must be at least a minute from now.';
    case 'binding-changed': return 'An app was reinstalled since it asked. It has to ask again.';
    case 'tool-not-offered': return 'A ticked tool is no longer offered. The app has to ask again.';
    case 'interface-undeclared': return 'The app no longer declares this interface.';
    case 'not-delegable': return 'This interface can no longer be granted.';
    case 'interface-grants-disabled': return 'Interface grants are switched off in the security options.';
    case 'provider-tools-unavailable': return 'AuraOS could not read the provider\'s tools. Try again.';
    case 'grant-failed': case 'grants-unavailable': return 'AuraOS could not store the grant. Try again.';
    default: return 'That did not work. Try again.';
  }
}
