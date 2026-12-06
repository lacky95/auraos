/**
 * The shell's owner dialog (browser): the behaviour of
 * components/shell/OwnerPasswordDialog.astro, which holds the markup, the
 * styles and what each mode is for. A module so DOM tests can run it.
 *
 * Keyboard (the same in every mode):
 *   - an approval opens with the focus on the dialog itself, never on a
 *     button or a field; the password dialog on its first field;
 *   - the guards (dialogClient.ts, owner 2026-11-29), for every approval
 *     (forced and deferrable, credential requests, interface grants), from
 *     the moment it is shown and again for each new request: for
 *     KEYBOARD_GUARD_MS every key is ignored (Enter, Space, typing into a
 *     field, Tab, Esc), and for POINTER_GUARD_MS clicks and taps on its
 *     buttons. Approve takes a click or tap after the pointer guard; by
 *     keyboard only after the keyboard guard, which its label counts down;
 *   - a password or policy dialog is unguarded only when the shell itself
 *     sees it as human-initiated: the verified Settings window sent it AND
 *     the page has a live user gesture (navigator.userActivation, which an
 *     activation in the Settings frame propagates to the desktop). Any other
 *     request gets the same guards; a message never claims it;
 *   - Tab and Shift+Tab cycle through the dialog's own controls only;
 *   - ←/→ and ↑/↓ move between the answer buttons;
 *   - Enter activates the focused button; in a field it is the mode's primary
 *     action, which for an approval still needs an enabled Approve;
 *   - Esc (and the browser's own close request) is Deny or Cancel, never
 *     Approve (D102: for forced and deferrable requests alike); during the
 *     keyboard guard it does nothing.
 *
 * D102: a `deferrable` request also shows Later, which puts it on hold
 * (`POST /api/approvals/<id>/hold`): the dialog closes, the request stays
 * pending and never pops up again by itself, and AuraOS posts one important
 * notification. Its Review calls `window.auraOpenApproval(id)`, which reads
 * the request again from the server and shows it here, with the guards
 * re-armed and the password and secret fields empty. Deny may carry
 * the owner's optional feedback for the requester.
 *
 * D112: a view with `display.choices` (an `interface.grant`) shows one
 * checkbox per requested tool, all ticked, and the expiry dropdown (Custom
 * shows a local date and time). Unticking narrows; nothing can be added.
 * Approve stays disabled while no box is ticked, and sends `choice`. The
 * choices are rebuilt from the server's view each time the request is shown
 * and cleared on Deny, Later, settle and every hide: nothing is cached.
 *   - only the owner's own keys count (D17): a synthetic key (`isTrusted`
 *     false: a script, an agent's sendKey) is swallowed and does none of the
 *     above, so a requester can never Tab to Approve and press Enter.
 */
import { approvalBelongsToSender, isSettingsSender, onAuraChannel, replyTo, type AuraChannelEvent } from '../auraChannelShell.ts';
import { setDialogKeyHandler } from '../keyboard/dialogKeys.ts';
import {
  APPROVAL_ID_RE, EXPIRY_LABELS, KEYBOARD_GUARD_MS, POINTER_GUARD_MS, approvalReply, approveLabel, choiceOf, decisionErrorText, operatorRequiredText, outcomeOf, parseApprovalView,
  passwordTransportNote, secretTransportNotice,
  type ApprovalDialogView, type ApprovalOutcome, type ApprovalWaiterKind,
} from './dialogClient.ts';
import { renderMarkdown } from '../../components/shell/notifications/MarkdownField.ts';
import { visibleText } from './visibleText.ts';

interface Policy { minLength: number; requiredClasses: number; differFromUsername: boolean }
type Mode = 'password' | 'policy' | 'username';
interface Waiter { ev: AuraChannelEvent; kind: ApprovalWaiterKind }
interface ClientSession { lock?: string; headers?: () => Record<string, string>; onChange?: (fn: () => void) => unknown }

const RESULT: Record<Mode, string> = {
  password: 'aura.account.password.result',
  policy: 'aura.account.policy.result',
  username: 'aura.account.username.result',
};

/** The keys the dialog acts on; a synthetic one is swallowed (D17). */
const ANSWER_KEYS = new Set(['Tab', 'Enter', ' ', 'Spacebar', 'Escape', 'Esc', 'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown']);

/** Arrow keys between the answer buttons: back or forward, no wrap. */
const ARROW_STEP: Record<string, number> = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 };

/** Same ranges as core's parsePasswordPolicy; the server checks again. */
function parsePolicy(x: unknown): Policy | null {
  if (!x || typeof x !== 'object') return null;
  const { minLength, requiredClasses, differFromUsername } = x as Record<string, unknown>;
  const int = (n: unknown, min: number, max: number): n is number => Number.isInteger(n) && (n as number) >= min && (n as number) <= max;
  if (!int(minLength, 4, 128) || !int(requiredClasses, 0, 4) || typeof differFromUsername !== 'boolean') return null;
  return { minLength, requiredClasses, differFromUsername };
}

async function readPolicy(): Promise<Policy | null> {
  const r = await fetch('/api/auth/password-policy', { credentials: 'same-origin' }).catch(() => null);
  const data = (r?.ok ? await r.json().catch(() => null) : null) as { policy?: unknown } | null;
  return parsePolicy(data?.policy);
}

const types = (n: number) => `${n} character type${n === 1 ? '' : 's'}`;
const onOff = (b: boolean) => (b ? 'on' : 'off');

function describeRules(p: Policy): string {
  const parts = [`At least ${p.minLength} characters`];
  if (p.requiredClasses > 0) parts.push(`${types(p.requiredClasses)} of lowercase, uppercase, digits and other`);
  if (p.differFromUsername) parts.push('different from the username');
  return `${parts.join(', ')}.`;
}

/** The exact change, as the shell computes it. */
function diff(from: Policy, to: Policy): string[] {
  const lines: string[] = [];
  if (from.minLength !== to.minLength) lines.push(`Minimum length ${from.minLength} → ${to.minLength}`);
  if (from.requiredClasses !== to.requiredClasses) lines.push(`Character types ${from.requiredClasses} → ${to.requiredClasses}`);
  if (from.differFromUsername !== to.differFromUsername) {
    lines.push(`Must differ from the username ${onOff(from.differFromUsername)} → ${onOff(to.differFromUsername)}`);
  }
  return lines;
}

function errorText(data: { error?: string; rule?: string; message?: string }, rules: Policy | null): string {
  switch (data.error) {
    case 'invalid-credentials': return 'The current password is wrong.';
    case 'rate-limited': return 'Too many attempts. Wait a minute and try again.';
    case 'login-required': return 'Your login session has ended. Sign in again.';
    case 'conflict': return 'The account changed meanwhile. Try again.';
    case 'invalid-policy': return 'Those rules are out of range.';
    case 'invalid-username': case 'username-taken': case 'home-path-taken':
      return typeof data.message === 'string' ? `${data.message.charAt(0).toUpperCase()}${data.message.slice(1)}.` : 'Choose another username.';
    case 'invalid-password':
      if (data.rule === 'length') return `The new password needs at least ${rules?.minLength ?? 'more'} characters.`;
      if (data.rule === 'classes') return `The new password needs ${rules ? types(rules.requiredClasses) : 'more character types'}.`;
      if (data.rule === 'username') return 'The new password must differ from the username.';
      return 'The new password is too long.';
    default: return 'That did not work. Try again.';
  }
}

/** Wire the dialog in this document. Call once. */
export function initOwnerDialog(): void {
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;
  const dlg = $<HTMLDialogElement>('aura-owner-password');
  const form = $<HTMLFormElement>('aura-owner-password-form');
  const title = $('aura-owner-password-title');
  const intro = $('aura-owner-password-intro');
  const changes = $<HTMLUListElement>('aura-owner-password-changes');
  const riskBox = $('aura-owner-password-risk');
  const riskList = $<HTMLUListElement>('aura-owner-password-risk-list');
  const reasonBox = $('aura-owner-password-reason');
  const reasonText = $('aura-owner-password-reason-text');
  const explanationBox = $('aura-owner-password-explanation');
  const explanationBody = $('aura-owner-password-explanation-body');
  const diffBox = $<HTMLDetailsElement>('aura-owner-password-diff');
  const diffText = $('aura-owner-password-diff-text');
  const currentLabel = $('aura-owner-password-current-label');
  const currentCaption = $('aura-owner-password-current-caption');
  const currentNote = $('aura-owner-password-current-note');
  const current = $<HTMLInputElement>('aura-owner-password-current');
  const newFields = $('aura-owner-password-new-fields');
  const next = $<HTMLInputElement>('aura-owner-password-next');
  const confirm = $<HTMLInputElement>('aura-owner-password-confirm');
  const secretLabel = $('aura-owner-password-secret-label');
  const secretCaption = $('aura-owner-password-secret-caption');
  const secret = $<HTMLInputElement>('aura-owner-password-secret');
  const secretNotice = $('aura-owner-password-secret-notice');
  const hint = $('aura-owner-password-hint');
  const error = $('aura-owner-password-error');
  const cancel = $<HTMLButtonElement>('aura-owner-password-cancel');
  const blockBtn = $<HTMLButtonElement>('aura-owner-password-block');
  const laterBtn = $<HTMLButtonElement>('aura-owner-password-later');
  const feedbackLabel = $('aura-owner-password-feedback-label');
  const feedback = $<HTMLTextAreaElement>('aura-owner-password-feedback');
  const submit = $<HTMLButtonElement>('aura-owner-password-submit');
  const choicesBox = $('aura-owner-password-choices');
  const itemsBox = $('aura-owner-password-items');
  const expiryLabel = $('aura-owner-password-expiry-label');
  const expiry = $<HTMLSelectElement>('aura-owner-password-expiry');
  const customLabel = $('aura-owner-password-custom-label');
  const custom = $<HTMLInputElement>('aura-owner-password-custom');
  if (!dlg || !form || !current || !next || !confirm || !cancel || !submit) return;

  let pending: { ev: AuraChannelEvent; mode: Mode; policy?: Policy; username?: string } | null = null;
  /** The shell's own read of the rules, for the hint and the error text. */
  let rules: Policy | null = null;

  /** Whether the last close was ours; any other close is the browser's and ends the request as a no. */
  let closedByUs = false;
  function hide(): void {
    guard = null;
    markGuarded(false);
    if (!dlg?.open) return;
    closedByUs = true;
    dlg.close();
  }

  function clearFields(): void {
    for (const input of [current, next, confirm, secret, feedback]) if (input) input.value = '';
    clearChoices();
  }

  // ── D112 choices ───────────────────────────────────────────────────────

  /** Empty the tools and the expiry: shown again only from the server's view. */
  function clearChoices(): void {
    itemsBox?.replaceChildren();
    expiry?.replaceChildren();
    if (custom) custom.value = '';
    if (customLabel) customLabel.hidden = true;
    if (choicesBox) choicesBox.hidden = true;
  }

  const tickedItems = (): string[] =>
    [...(itemsBox?.querySelectorAll<HTMLInputElement>('input[type="checkbox"]') ?? [])].filter((b) => b.checked).map((b) => b.value);

  function renderChoices(view: ApprovalDialogView): void {
    const c = view.display.choices;
    if (!c || !choicesBox || !itemsBox) return;
    itemsBox.replaceChildren(...(c.items ?? []).map((item) => {
      const label = document.createElement('label');
      label.className = 'aura-owner-password-item';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.value = item.id;
      box.checked = true;
      box.addEventListener('change', updateApprove);
      const text = document.createElement('span');
      text.textContent = item.label;
      label.append(box, text);
      if (item.hint) {
        const hint = document.createElement('span');
        hint.className = 'aura-owner-password-item-hint';
        hint.textContent = item.hint;
        label.append(hint);
      }
      return label;
    }));
    itemsBox.hidden = !c.items?.length;
    if (expiry && expiryLabel) {
      expiry.replaceChildren(...(c.expiry?.options ?? []).map((o) => {
        const opt = document.createElement('option');
        opt.value = o;
        opt.textContent = EXPIRY_LABELS[o] ?? o;
        return opt;
      }));
      if (c.expiry) expiry.value = c.expiry.default;
      expiryLabel.hidden = !c.expiry;
    }
    if (customLabel) customLabel.hidden = expiry?.value !== 'custom';
    choicesBox.hidden = false;
  }

  /**
   * Approve: clickable after the pointer guard, not host-only, with a tool ticked when tools are offered.
   * Its label counts the keyboard guard down: until then no key reaches it.
   */
  function updateApprove(): void {
    if (!shown || !submit) return;
    const view = queue.get(shown.id)?.view;
    const needsItem = !!view?.display.choices?.items;
    submit.textContent = approveLabel(guard ? guard.keysUntil - Date.now() : 0);
    submit.disabled = !shown.ready || shown.hostOnly || (needsItem && tickedItems().length === 0);
  }

  /**
   * The guards of what the dialog shows now (an approval always; a password
   * or policy dialog unless the shell saw it as human-initiated). Null: none.
   */
  let guard: { armedAt: number; keysUntil: number; pointerUntil: number } | null = null;
  let guardEnd: ReturnType<typeof setTimeout> | null = null;
  /** `data-guarded` on the dialog while the keyboard guard runs (styling, and what tests and e2e wait on). */
  const markGuarded = (on: boolean) => { dlg?.toggleAttribute('data-guarded', on); };
  const armGuards = (at: number) => {
    guard = { armedAt: at, keysUntil: at + KEYBOARD_GUARD_MS, pointerUntil: at + POINTER_GUARD_MS };
    markGuarded(true);
    if (guardEnd) clearTimeout(guardEnd);
    const mine = guard;
    guardEnd = setTimeout(() => { if (guard === mine) markGuarded(false); }, KEYBOARD_GUARD_MS);
  };
  /**
   * When an input event was MADE, on the guards' clock (ms since the epoch): its own timestamp, so a click or key the
   * user made inside a guard but the page handles after it (a busy main thread: WebKit, R4 RC10 run
   * 20261206-182650-vm4, a click made 862 ms after the dialog opened reached the toggle) still counts inside it.
   * Never later than now. Falls back to now when there is no event, the timestamp is 0, or it is implausible (in the
   * future, or before the guards were armed).
   */
  const eventTime = (e?: Event): number => {
    const now = Date.now();
    const ts = e?.timeStamp;
    const origin = typeof performance !== 'undefined' ? performance.timeOrigin : NaN;
    if (!guard || typeof ts !== 'number' || !(ts > 0) || !Number.isFinite(origin)) return now;
    const made = origin + ts;
    return made > now || made < guard.armedAt ? now : made;
  };
  const keysGuarded = (e?: Event): boolean => !!guard && eventTime(e) < guard.keysUntil;
  const pointerGuarded = (e?: Event): boolean => !!guard && eventTime(e) < guard.pointerUntil;
  /** A pointer click or tap on the submit button after the pointer guard: its form submit may answer during the keyboard guard. */
  let pointerSubmit = false;
  /** Human initiation, as the shell sees it (never as a message claims it): the verified Settings window plus a live user gesture. */
  const humanInitiated = (ev: AuraChannelEvent): boolean => {
    try {
      return isSettingsSender(ev.sender) && (window.navigator as Navigator & { userActivation?: { isActive?: boolean } }).userActivation?.isActive === true;
    } catch { return false; }
  };

  function finish(result: { ok: true } | { ok: false; error?: string }): void {
    const req = pending;
    pending = null;
    clearFields();
    hide();
    if (req) replyTo(req.ev, { type: RESULT[req.mode], requestId: req.ev.data['requestId'], ...result });
    pump();
  }

  /** The password and policy modes' own layout (the approval mode changes it). */
  function setPasswordMode(): void {
    if (reasonBox) reasonBox.hidden = true;
    if (explanationBox) explanationBox.hidden = true;
    explanationBody?.replaceChildren();
    if (riskBox) riskBox.hidden = true;
    if (diffBox) diffBox.hidden = true;
    if (blockBtn) blockBtn.hidden = true;
    if (laterBtn) laterBtn.hidden = true;
    if (feedbackLabel) feedbackLabel.hidden = true;
    if (secretLabel) secretLabel.hidden = true;
    if (secretNotice) secretNotice.hidden = true;
    if (currentLabel) currentLabel.hidden = false;
    if (currentCaption) currentCaption.textContent = 'Current password';
    if (currentNote) currentNote.hidden = true;
    if (cancel) cancel.textContent = 'CANCEL';
    if (submit) submit.disabled = false;
  }

  // ── approvals (5.10, D49) ──────────────────────────────────────────────

  /** Open approvals by id, oldest first, with the app windows waiting on each. */
  const queue = new Map<string, { view: ApprovalDialogView; waiters: Waiter[] }>();
  /** The approval in the dialog now. */
  let shown: {
    id: string;
    /** The pointer guard is over: Approve takes a click (a key only once the keyboard guard is over too). */
    ready: boolean; hostOnly: boolean;
    expiry: ReturnType<typeof setTimeout>; wake: ReturnType<typeof setTimeout>; tick: ReturnType<typeof setInterval>;
  } | null = null;
  let busy = false;
  /** D102: the held request the owner asked to review (Review in its notification); shown next. */
  let reopenId: string | null = null;

  const clientSession = (): ClientSession | undefined => (window as unknown as { __auraClientSession?: ClientSession }).__auraClientSession;
  const locked = () => clientSession()?.lock === 'locked';

  async function readApproval(id: string): Promise<ApprovalDialogView | null> {
    const r = await fetch(`/api/approvals/${encodeURIComponent(id)}`, { credentials: 'same-origin' }).catch(() => null);
    return r?.ok ? parseApprovalView(await r.json().catch(() => null), location.protocol) : null;
  }

  /** Close the dialog on `id` without answering anyone (a hold, a lock). */
  function stepAside(id: string): void {
    if (shown?.id !== id) return;
    clearTimeout(shown.expiry);
    clearTimeout(shown.wake);
    clearInterval(shown.tick);
    shown = null;
    clearFields();
    hide();
  }

  function settle(id: string, outcome: ApprovalOutcome, words?: string): void {
    const entry = queue.get(id);
    queue.delete(id);
    if (reopenId === id) reopenId = null;
    stepAside(id);
    for (const w of entry?.waiters ?? []) replyTo(w.ev, approvalReply(w.kind, w.ev.data['requestId'], id, outcome, words));
    pump();
  }

  /** An App Host window asks about an approval its app created. */
  async function onAppRequest(ev: AuraChannelEvent, kind: ApprovalWaiterKind): Promise<void> {
    const id = ev.data['approvalId'];
    const refuse = (outcome: ApprovalOutcome) =>
      replyTo(ev, approvalReply(kind, ev.data['requestId'], typeof id === 'string' ? id : '', outcome));
    if (typeof id !== 'string' || !APPROVAL_ID_RE.test(id)) return refuse('unavailable');
    const known = queue.get(id);
    const view = known?.view ?? await readApproval(id);
    // Only the app's own request, and a confirmation only as one.
    if (!view || !approvalBelongsToSender(ev.sender, view.appId) || (kind === 'confirm' && view.action !== 'user.confirm')) {
      return refuse('unavailable');
    }
    const outcome = outcomeOf(view.state);
    if (outcome) return refuse(outcome);
    const entry = queue.get(id) ?? { view, waiters: [] };
    entry.waiters.push({ ev, kind });
    queue.set(id, entry);
    pump();
  }

  /**
   * Show the request the owner asked to review, else the oldest open one
   * that is not on hold, unless another dialog is up or the screen is locked.
   */
  function pump(): void {
    if (shown || pending || busy || !dlg || dlg.open || locked()) return;
    const now = Date.now();
    const asked = reopenId ? queue.get(reopenId) : undefined;
    for (const [id, entry] of asked && reopenId ? [[reopenId, asked] as const, ...queue] : queue) {
      if (entry.view.expiresAt <= now) { settle(id, 'expired'); return; }
      // D102: a held request comes back only through its Review.
      if (entry.view.heldAt !== undefined && id !== reopenId) continue;
      showApproval(entry.view);
      return;
    }
  }

  /** D102 Review: show this request again (a held one too), read fresh from the server. */
  async function openApproval(id: unknown): Promise<'opened' | ApprovalOutcome> {
    if (typeof id !== 'string' || !APPROVAL_ID_RE.test(id)) return 'unavailable';
    const view = await readApproval(id);
    if (!view) { settle(id, 'unavailable'); return 'unavailable'; }
    const outcome = outcomeOf(view.state);
    if (outcome) { settle(id, outcome); return outcome; }
    const entry = queue.get(id);
    if (entry) entry.view = view;
    else queue.set(id, { view, waiters: [] });
    reopenId = id;
    pump();
    return 'opened';
  }

  function showApproval(view: ApprovalDialogView): void {
    if (!dlg || !title || !intro || !changes || !newFields || !error || !submit || !cancel || !reasonBox || !reasonText || !currentLabel) return;
    clearFields();
    error.hidden = true;
    title.textContent = view.display.title;
    intro.textContent = `Requested by ${view.display.requestedBy}`;
    changes.replaceChildren(...view.display.details.map((line) => {
      const li = document.createElement('li');
      li.textContent = line;
      return li;
    }));
    changes.hidden = view.display.details.length === 0;
    // The high-risk review first (5-main item 3): server-built item and why, `NEW` when this request adds it.
    const risks = view.display.highRisk ?? [];
    if (riskList) {
      riskList.replaceChildren(...risks.map((r) => {
        const li = document.createElement('li');
        const item = document.createElement('span');
        item.className = 'aura-owner-password-risk-item';
        item.textContent = r.added ? `NEW: ${r.item}` : r.item;
        const why = document.createElement('span');
        why.className = 'aura-owner-password-risk-why';
        why.textContent = r.why;
        li.append(item, why);
        return li;
      }));
    }
    if (riskBox) riskBox.hidden = risks.length === 0;
    reasonText.textContent = view.display.reason ?? '';
    reasonBox.hidden = !view.display.reason;
    // D109 AF2: the requester's summary as safe Markdown (no HTML node, links and images as text, nothing
    // loaded), cleaned of invisible and bidi characters again here, in its own scroll box below the facts.
    const explanation = view.display.explanation?.text;
    explanationBody?.replaceChildren(...(explanation ? [renderMarkdown(visibleText(explanation), { links: 'text' })] : []));
    if (explanationBody) explanationBody.scrollTop = 0;
    if (explanationBox) explanationBox.hidden = !explanation;
    if (diffBox && diffText) {
      diffText.textContent = view.display.diff ?? '';
      diffBox.open = false;
      diffBox.hidden = !view.display.diff;
    }
    newFields.hidden = true;
    // D18, D63: the server says how a fresh approval is given here. `operator`: the
    // owner requires HTTPS and this is HTTP, so the password is never sent.
    const hostOnly = view.level === 'fresh' && view.freshVia === 'operator';
    currentLabel.hidden = view.level !== 'fresh' || hostOnly;
    if (hostOnly) {
      error.textContent = operatorRequiredText(view.id);
      error.hidden = false;
    }
    if (currentCaption) currentCaption.textContent = 'Your password (this needs a fresh confirmation)';
    // D63: over HTTP the password is taken, and the dialog says so.
    const note = passwordTransportNote(view, location.protocol);
    if (currentNote) { currentNote.textContent = note ?? ''; currentNote.hidden = !note; }
    // D56: the secret an app asked for, typed only here. Its name comes from the server's title.
    const asksSecret = view.action === 'credential.store';
    if (secretLabel) secretLabel.hidden = !asksSecret;
    if (secretCaption) secretCaption.textContent = 'The secret (sent only to your AuraOS vault, never to the app)';
    // D56: allowed over HTTP, but said plainly; nothing on HTTPS.
    const notice = secretTransportNotice(view.action, location.protocol);
    if (secretNotice) { secretNotice.textContent = notice ?? ''; secretNotice.hidden = !notice; }
    // D112: the tools and the expiry, from the server's view only.
    renderChoices(view);
    if (blockBtn) blockBtn.hidden = !view.blockable;
    // D102: Later only for a deferrable request; feedback goes with a Deny.
    if (laterBtn) { laterBtn.hidden = view.class !== 'deferrable'; laterBtn.disabled = false; }
    if (feedbackLabel) feedbackLabel.hidden = false;
    cancel.textContent = 'DENY';
    submit.textContent = 'APPROVE';
    // The guards (5.10): nothing under a keystroke or a click can answer it. A new request starts them again.
    submit.disabled = true;
    const at = Date.now();
    const id = view.id;
    armGuards(at);
    shown = {
      id, ready: false, hostOnly,
      wake: setTimeout(() => { if (shown?.id === id) { shown.ready = true; updateApprove(); } }, POINTER_GUARD_MS),
      tick: setInterval(() => {
        if (shown?.id !== id) return;
        updateApprove();
        if (!keysGuarded()) clearInterval(shown.tick);
      }, 250),
      expiry: setTimeout(() => settle(id, 'expired'), Math.max(0, view.expiresAt - at)),
    };
    updateApprove();
    dlg.showModal();
    // The dialog itself, never a button (nor a field typing could reach once the guard ends).
    dlg.focus();
  }

  /** Step aside while the screen locks; come back on unlock. */
  function hideForLock(): void {
    if (shown) stepAside(shown.id);
  }

  /** D102 Later: hold the shown deferrable request. Answers no app: its waiters keep waiting. */
  async function later(): Promise<void> {
    const now = shown;
    if (!now || busy || !error || !laterBtn || laterBtn.hidden) return;
    const entry = queue.get(now.id);
    if (!entry || entry.view.class !== 'deferrable') return;
    busy = true;
    laterBtn.disabled = true;
    const r = await fetch(`/api/approvals/${encodeURIComponent(now.id)}/hold`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', ...(clientSession()?.headers?.() ?? {}) },
      body: '{}',
    }).catch(() => null);
    busy = false;
    laterBtn.disabled = false;
    if (shown?.id !== now.id) return;
    const data = (r ? await r.json().catch(() => ({})) : {}) as { error?: string; heldAt?: unknown; expiresAt?: unknown };
    if (r?.ok) {
      entry.view = {
        ...entry.view,
        heldAt: typeof data.heldAt === 'number' ? data.heldAt : Date.now(),
        ...(typeof data.expiresAt === 'number' ? { expiresAt: data.expiresAt } : {}),
      };
      if (reopenId === now.id) reopenId = null;
      stepAside(now.id);
      pump();
      return;
    }
    if (data.error === 'expired' || data.error === 'wrong-state' || data.error === 'not-found') {
      settle(now.id, outcomeOf((await readApproval(now.id))?.state) ?? 'unavailable');
      return;
    }
    error.textContent = r ? decisionErrorText(data.error, now.id) : 'Could not reach AuraOS.';
    error.hidden = false;
  }

  async function decide(decision: 'approve' | 'deny', block = false, viaPointer = false): Promise<void> {
    const now = shown;
    if (!now || busy || !error || !submit) return;
    // A click or tap after the pointer guard; a key only after the keyboard guard.
    if (decision === 'approve' && (submit.disabled || !now.ready || (!viaPointer && keysGuarded()))) return;
    const view = queue.get(now.id)?.view;
    if (!view) return;
    const body: Record<string, unknown> = {};
    if (decision === 'approve' && view.level === 'fresh') {
      if (!current?.value) { error.textContent = 'Enter your password to approve this.'; error.hidden = false; current?.focus(); return; }
      body['password'] = current.value;
    }
    if (decision === 'approve' && view.action === 'credential.store') {
      if (!secret?.value) { error.textContent = 'Enter the secret to approve this.'; error.hidden = false; secret?.focus(); return; }
      body['secret'] = secret.value;
    }
    const choices = view.display.choices;
    if (decision === 'approve' && choices) {
      const picked = choiceOf(choices, tickedItems(), expiry?.value ?? '', custom?.value ?? '');
      if ('error' in picked) { error.textContent = picked.error; error.hidden = false; return; }
      body['choice'] = picked.choice;
    }
    if (block) body['block'] = true;
    const words = decision === 'deny' ? feedback?.value.trim() || undefined : undefined;
    if (words) body['feedback'] = words;
    busy = true;
    submit.disabled = true;
    const r = await fetch(`/api/approvals/${encodeURIComponent(now.id)}/${decision}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', ...(clientSession()?.headers?.() ?? {}) },
      body: JSON.stringify(body),
    }).catch(() => null);
    delete body['password'];
    delete body['secret'];
    if (current) current.value = '';
    busy = false;
    if (shown?.id !== now.id) return;
    if (r?.ok) { settle(now.id, decision === 'approve' ? 'approved' : 'denied', words); return; }
    delete body['choice'];
    const data = (r ? await r.json().catch(() => ({})) : {}) as { error?: string };
    if (data.error === 'expired' || data.error === 'wrong-state' || data.error === 'not-found') {
      settle(now.id, outcomeOf((await readApproval(now.id))?.state) ?? 'unavailable');
      return;
    }
    updateApprove();
    error.textContent = r ? decisionErrorText(data.error, now.id) : 'Could not reach AuraOS.';
    error.hidden = false;
    if (dlg && !dlg.open) dlg.showModal();
    (view.level === 'fresh' && data.error === 'invalid-credentials' ? current : cancel)?.focus();
  }

  /** The server's pending list: requests from Terminal agents and the CLI, and decisions made in other tabs. */
  async function pollApprovals(): Promise<void> {
    let seen: number | null = null;
    for (;;) {
      const r = await fetch(`/api/approvals${seen === null ? '' : `?seen=${seen}`}`, { credentials: 'same-origin' }).catch(() => null);
      if (!r || !r.ok) {
        await new Promise((res) => setTimeout(res, r?.status === 401 ? 60_000 : 5_000));
        seen = null;
        continue;
      }
      const data = await r.json().catch(() => null) as { version?: unknown; pending?: unknown[] } | null;
      seen = typeof data?.version === 'number' ? data.version : null;
      const open = new Set<string>();
      for (const raw of data?.pending ?? []) {
        const view = parseApprovalView(raw, location.protocol);
        if (!view || view.state !== 'pending') continue;
        open.add(view.id);
        const entry = queue.get(view.id);
        if (!entry) { queue.set(view.id, { view, waiters: [] }); continue; }
        entry.view = view;
        // D102: put on hold in another tab: step aside here too (its waiters keep waiting).
        if (view.heldAt !== undefined && shown?.id === view.id && reopenId !== view.id && !busy) stepAside(view.id);
      }
      // Decided elsewhere (another tab, `aura approve`) or gone: settle what waits here.
      for (const id of [...queue.keys()]) {
        if (open.has(id) || (shown?.id === id && busy)) continue;
        const state = (await readApproval(id))?.state;
        const outcome = outcomeOf(state);
        if (outcome) settle(id, outcome);
      }
      pump();
    }
  }

  function showError(text: string): void {
    if (!error) return;
    error.textContent = text;
    error.hidden = false;
  }

  async function open(ev: AuraChannelEvent, mode: Mode): Promise<void> {
    const refuse = (err: string) => replyTo(ev, { type: RESULT[mode], requestId: ev.data['requestId'], ok: false, error: err });
    if (pending || shown || !dlg || !title || !intro || !changes || !newFields || !hint || !error || !submit) return refuse('busy');

    let requested: Policy | undefined;
    if (mode === 'policy') {
      const parsed = parsePolicy(ev.data['policy']);
      if (!parsed) return refuse('invalid-policy');
      requested = parsed;
    }
    // D116 Q4: the new username Settings asks for (the server's one policy decides; this only bounds it).
    const username = mode === 'username' ? ev.data['username'] : undefined;
    if (mode === 'username' && (typeof username !== 'string' || !username.trim() || username.length > 64)) return refuse('invalid-username');
    pending = { ev, mode, ...(requested ? { policy: requested } : {}), ...(typeof username === 'string' ? { username: username.trim().toLowerCase() } : {}) };
    rules = await readPolicy();
    if (pending?.ev !== ev) return;
    if (!rules) {
      pending = null;
      return refuse('unavailable');
    }

    clearFields();
    error.hidden = true;
    changes.replaceChildren();
    setPasswordMode();
    if (mode === 'username' && pending?.username) {
      title.textContent = 'CHANGE USERNAME';
      intro.textContent = 'Settings asks to change your username. Your id, home folder, files and permissions stay the same; new sessions use the new name. Enter your password to confirm:';
      const li = document.createElement('li');
      li.textContent = `New username: ${pending?.username}`;
      changes.append(li);
      changes.hidden = false;
      newFields.hidden = true;
      submit.textContent = 'CHANGE';
    } else if (mode === 'policy' && requested) {
      const lines = diff(rules, requested);
      if (lines.length === 0) {
        pending = null;
        return refuse('unchanged');
      }
      title.textContent = 'CONFIRM PASSWORD RULES';
      intro.textContent = 'Settings asks to change the rules for new passwords. Existing passwords stay valid. Enter your password to confirm:';
      for (const line of lines) {
        const li = document.createElement('li');
        li.textContent = line;
        changes.append(li);
      }
      changes.hidden = false;
      newFields.hidden = true;
      submit.textContent = 'CONFIRM';
    } else {
      title.textContent = 'CHANGE PASSWORD';
      intro.textContent = 'AuraOS is asking on behalf of Settings. Your other sessions are signed out; this one stays.';
      changes.hidden = true;
      newFields.hidden = false;
      hint.textContent = describeRules(rules);
      submit.textContent = 'CHANGE';
    }
    // Unguarded only when the shell saw a human start it (verified Settings + a live gesture).
    if (humanInitiated(ev)) {
      guard = null;
      markGuarded(false);
      dlg.showModal();
      current?.focus();
    } else {
      armGuards(Date.now());
      dlg.showModal();
      dlg.focus();
    }
  }

  /** The mode's primary action: Approve (only once it is enabled), or the password and policy change. */
  async function primary(viaPointer = false): Promise<void> {
    if (shown) { void decide('approve', false, viaPointer); return; }
    const req = pending;
    if (!req || !current || !next || !confirm || !submit || submit.disabled) return;
    if (!current.value) { showError('Enter your current password.'); current.focus(); return; }
    let url: string;
    let method: string;
    let body: Record<string, unknown>;
    if (req.mode === 'password') {
      if (next.value !== confirm.value) { showError('The new passwords do not match.'); next.focus(); return; }
      [url, method, body] = ['/api/auth/password', 'POST', { current: current.value, next: next.value }];
    } else if (req.mode === 'username') {
      [url, method, body] = ['/api/auth/username', 'POST', { current: current.value, username: req.username }];
    } else {
      [url, method, body] = ['/api/auth/password-policy', 'PUT', { current: current.value, policy: req.policy }];
    }
    submit.disabled = true;
    const r = await fetch(url, {
      method,
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(() => null);
    body = {};
    submit.disabled = false;
    if (pending !== req) return;
    if (r?.ok) { finish({ ok: true }); return; }
    const data = (r ? await r.json().catch(() => ({})) : {}) as { error?: string; rule?: string; message?: string };
    current.value = '';
    showError(r ? errorText(data, rules) : 'Could not reach AuraOS.');
    (data.error === 'invalid-password' ? next : current).focus();
  }

  // ── keyboard ───────────────────────────────────────────────────────────

  type Control = HTMLInputElement | HTMLButtonElement | HTMLSelectElement;
  // The virtual keyboard (its button and, open in here, its keys: lib/keyboard/dialogHost.ts) is for taps, not a Tab stop.
  const usable = (el: Control) => !el.disabled && !el.closest('[hidden]') && !el.closest('#virtual-keyboard, [data-aura-keyboard-toggle]');
  /** What Tab cycles through: the shown, enabled fields and buttons, in order. */
  const controls = () => [...dlg.querySelectorAll<Control>('input, select, textarea, button')].filter(usable);
  /** What the arrows move between. */
  const answers = () => [blockBtn, cancel, laterBtn, submit].filter((b): b is HTMLButtonElement => !!b && usable(b));
  expiry?.addEventListener('change', () => { if (customLabel) customLabel.hidden = expiry.value !== 'custom'; });

  /** Esc or a close request: Deny an approval, cancel a password dialog. Never Approve. */
  function dismiss(): void {
    if (shown) void decide('deny');
    else if (pending) finish({ ok: false, error: 'cancelled' });
  }

  function onKey(e: KeyboardEvent): void {
    if (!dlg?.open) return;
    // The keyboard guard: every key, Esc and composition included, does nothing.
    if (keysGuarded(e)) { e.preventDefault(); e.stopPropagation(); return; }
    if (e.isComposing) return;
    const at = document.activeElement as HTMLElement | null;
    const inside = !!at && dlg.contains(at);
    const handled = () => { e.preventDefault(); e.stopPropagation(); };
    // Not the owner's hand: nothing moves, nothing is answered, and the default
    // (a receiver's Enter → form submit) is cancelled too.
    if (!e.isTrusted) { if (ANSWER_KEYS.has(e.key)) handled(); return; }
    if (ownerKey(e.key, { shift: e.shiftKey, repeat: e.repeat, alt: e.altKey, ctrl: e.ctrlKey, meta: e.metaKey }, at, inside)) handled();
  }

  /**
   * What one key of the owner does in the dialog (the real key's onKey, and the
   * virtual keyboard's taps through lib/keyboard/dialogKeys.ts): true when the
   * dialog acted on it (the key's default is then cancelled).
   */
  function ownerKey(
    key: string, m: { shift?: boolean; repeat?: boolean; alt?: boolean; ctrl?: boolean; meta?: boolean },
    at: HTMLElement | null, inside: boolean,
  ): boolean {
    if (key === 'Escape') { dismiss(); return true; }
    if (key === 'Tab') {
      const list = controls();
      if (!list.length) return true;
      const i = inside ? list.indexOf(at as HTMLButtonElement) : -1;
      const step = m.shift ? -1 : 1;
      list[i < 0 ? (step > 0 ? 0 : list.length - 1) : (i + step + list.length) % list.length]!.focus();
      return true;
    }
    const step = ARROW_STEP[key];
    if (step && at?.tagName === 'BUTTON') {
      const list = answers();
      const i = list.indexOf(at as HTMLButtonElement);
      if (i < 0) return false;
      list[Math.min(list.length - 1, Math.max(0, i + step))]!.focus();
      return true;
    }
    // The feedback box takes Enter as a new line.
    if (key === 'Enter' && at && inside && at.tagName !== 'TEXTAREA' && !m.alt && !m.ctrl && !m.meta) {
      // A held Enter from before the dialog opened answers nothing.
      if (m.repeat) return true;
      if (at.tagName === 'BUTTON') { if (!(at as HTMLButtonElement).disabled) at.click(); }
      else if (at.tagName === 'INPUT') void primary();
      return true;
    }
    return false;
  }

  /** A virtual key edits the focused field of the dialog as the owner's typing would (its text, Backspace, Delete). */
  function editField(el: HTMLInputElement | HTMLTextAreaElement, input: { text?: string; key?: string }): boolean {
    const s = el.selectionStart ?? el.value.length;
    const e = el.selectionEnd ?? s;
    let text = input.text ?? '';
    let from = s;
    let to = e;
    if (!text) {
      const k = input.key ?? '';
      if (k === 'Backspace') { if (s === e) { if (s === 0) return true; from = s - 1; } }
      else if (k === 'Delete') { if (s === e) { if (e >= el.value.length) return true; to = e + 1; } }
      else if (k === 'Enter' && el.tagName === 'TEXTAREA') text = '\n';
      else if (k.length === 1) text = k;
      else return false;
    }
    el.setRangeText(text, from, to, 'end');
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: text ? 'insertText' : 'deleteContentBackward', data: text || null }));
    return true;
  }

  // The shell's virtual keyboard, while it lives in this dialog: the same guards
  // and the same key logic as a key of the owner's hand (lib/keyboard/dialogKeys.ts).
  setDialogKeyHandler((input) => {
    if (!dlg.open || keysGuarded()) return false;
    const at = document.activeElement as HTMLElement | null;
    const inside = !!at && dlg.contains(at);
    if (!inside) return false;
    if (input.action === 'keyup') return true;
    const m = input.modifiers ?? {};
    if (input.action === 'keydown' && ownerKey(input.key ?? '', { shift: m.shift, repeat: input.repeat, alt: m.alt, ctrl: m.ctrl, meta: m.meta }, at, inside)) return true;
    if (m.ctrl || m.alt || m.meta) return false;
    if ((at.tagName === 'INPUT' && (at as HTMLInputElement).type !== 'checkbox') || at.tagName === 'TEXTAREA') {
      return editField(at as HTMLInputElement | HTMLTextAreaElement, { text: input.action === 'text' ? input.text : undefined, key: input.key });
    }
    if (input.action === 'keydown' && (input.key === ' ' || input.key === 'Spacebar') && at.tagName === 'BUTTON') {
      if (!(at as HTMLButtonElement).disabled) at.click();
      return true;
    }
    return false;
  });

  onAuraChannel('aura.account.password.request', (ev) => { void open(ev, 'password'); });
  onAuraChannel('aura.account.policy.request', (ev) => { void open(ev, 'policy'); });
  onAuraChannel('aura.account.username.request', (ev) => { void open(ev, 'username'); });
  onAuraChannel('aura.approval.request', (ev) => { void onAppRequest(ev, 'approval'); });
  onAuraChannel('aura.user.confirm.request', (ev) => { void onAppRequest(ev, 'confirm'); });
  cancel.addEventListener('click', dismiss);
  blockBtn?.addEventListener('click', () => { void decide('deny', true); });
  laterBtn?.addEventListener('click', () => { void later(); });
  // D102: a hold notification's Review (lib/notifications/context.ts `goToContext`).
  (window as unknown as { auraOpenApproval?: (id: unknown) => Promise<string> }).auraOpenApproval = openApproval;
  // Before the shell's own shortcuts; the open modal makes everything else inert.
  window.addEventListener('keydown', onKey, { capture: true });
  // The keyboard guard also holds keyup (a button's Space acts on it) and keypress.
  const swallowKey = (e: KeyboardEvent) => { if (dlg.open && keysGuarded(e)) { e.preventDefault(); e.stopPropagation(); } };
  window.addEventListener('keyup', swallowKey, { capture: true });
  window.addEventListener('keypress', swallowKey, { capture: true });
  // No text reaches a field during it (an IME, a paste, a drop, a virtual keyboard)…
  for (const type of ['beforeinput', 'paste', 'drop', 'compositionstart']) {
    dlg.addEventListener(type, (e) => { if (keysGuarded(e)) { e.preventDefault(); e.stopPropagation(); } }, { capture: true });
  }
  // …and should any get through, it is wiped (the fields are empty when a request is shown).
  dlg.addEventListener('input', (e) => {
    if (!keysGuarded(e)) return;
    const el = e.target as HTMLInputElement | HTMLTextAreaElement | null;
    if (el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && el.type !== 'checkbox'))) el.value = '';
  }, { capture: true });
  // The pointer guard: a click or tap on a button does nothing; during the keyboard
  // guard neither does a keyboard-made one (no pointer: `detail` 0).
  dlg.addEventListener('click', (e) => {
    const button = (e.target as Element | null)?.closest?.('button');
    if (!button) return;
    if (pointerGuarded(e) || (keysGuarded(e) && e.detail === 0)) { e.preventDefault(); e.stopImmediatePropagation(); return; }
    // A real click or tap on Approve during the keyboard guard: its submit may answer.
    pointerSubmit = button === submit && e.detail > 0;
  }, { capture: true });
  // The browser's close request (Android back, a CloseWatcher) is Esc too, so not
  // during the keyboard guard. If it closes the dialog without asking, the open
  // request still ends as a no.
  dlg.addEventListener('cancel', (e) => { e.preventDefault(); if (!keysGuarded(e)) dismiss(); });
  dlg.addEventListener('close', () => {
    if (closedByUs) { closedByUs = false; return; }
    if (!dlg.open) dismiss();
  });
  clientSession()?.onChange?.(() => { if (locked()) hideForLock(); else pump(); });
  window.addEventListener('focus', () => pump());
  void pollApprovals();
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const viaPointer = pointerSubmit;
    pointerSubmit = false;
    if (keysGuarded(e) && !viaPointer) return;
    void primary(viaPointer);
  });
}
