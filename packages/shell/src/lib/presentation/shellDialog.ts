/**
 * The generic shell dialog (owner, 2026-12-23: every dialog that comes from
 * the shell goes through one mechanism; the designs stay as they are).
 *
 * It wraps a native `<dialog>` that keeps its own markup and CSS, and adds
 * what the shell's dialogs used to repeat each on its own
 * (lib/approvals/ownerDialog.ts, lib/lastWindowDialog.ts):
 *   - `showModal` with centring (`data-aura-shell-dialog`: the global reset's
 *     `margin: 0` would pin a dialog to the top left; styles/global.css), a
 *     proper `role` and `aria-modal`;
 *   - a queue (one question at a time) that waits for the presentation
 *     arbiter (lib/presentation/arbiter.ts): behind the lock screen, a
 *     higher class and another shell dialog of its own class;
 *   - stepping aside while the screen is locked and coming back on unlock,
 *     with the question kept (the arbiter's lock, nudged by
 *     `clientSession.onChange` too);
 *   - only the owner's own keys (`isTrusted`, D17): a synthetic answer key is
 *     swallowed;
 *   - one Tab trap, arrows over the answer buttons (no wrap), Enter on the
 *     focused control (a held Enter answers nothing), Esc and the browser's
 *     close request as the dialog's cancel answer;
 *   - the `closedByUs` pattern: any close that is not ours is the cancel too;
 *   - `mayCancel` (owner, 2026-12-24): asked before any of those cancels, so
 *     a dialog can hold its question (a wizard's "discard?") without its own
 *     key and close listeners;
 *   - focus restore on close.
 * Optional:
 *   - `guards`: the KBD-GUARD timing of lib/approvals/dialogClient.ts, as the
 *     owner dialog has it (owner, 2026-12-28): until both `keyboardMs` and
 *     `pointerMs` are over nothing decides, by key, click, tap, close request
 *     or a close the browser does on its own, nor does a press begun before
 *     the end; the answers carry `aria-disabled` meanwhile. Only deciding keys
 *     are held (`decisiveKey`, owner, 2026-12-23), and only the `answers`;
 *   - `keyboardHost`: `data-aura-keyboard-host`, and the shell's virtual
 *     keyboard reaches the dialog through lib/keyboard/dialogKeys.ts.
 *
 * The owner dialog keeps its own flow (approval queue, modes, every security
 * behaviour) and uses the helpers below, not the controller.
 */
import { lockActive, onPresentationChange, register, type SurfaceClass, type SurfaceHandle } from './arbiter.ts';
import { pushDialogKeyHandler } from '../keyboard/dialogKeys.ts';
import type { AuraKeyboardInput } from '../keyboard/AuraInputManager.ts';

// ── keys ───────────────────────────────────────────────────────────────────

/** The keys a shell dialog acts on; a synthetic one is swallowed (D17). */
export const ANSWER_KEYS: ReadonlySet<string> = new Set(['Tab', 'Enter', ' ', 'Spacebar', 'Escape', 'Esc', 'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown']);

/** Arrow keys between the answer buttons: back or forward, no wrap. */
export const ARROW_STEP: Readonly<Record<string, number>> = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 };

/**
 * What the keyboard guard holds (owner, 2026-12-23): only a key that decides
 * the request. Enter (in a text box a new line), Esc, and Space on a button;
 * typing into a field, Tab and the arrows are never held.
 */
export function decisiveKey(key: string, at: Element | null): boolean {
  if (key === 'Escape' || key === 'Esc') return true;
  if (key === 'Enter') return at?.tagName !== 'TEXTAREA';
  return (key === ' ' || key === 'Spacebar') && at?.tagName === 'BUTTON';
}

/**
 * Not the owner's hand (`isTrusted` false: a script, an agent's sendKey):
 * true, and an answer key's default is cancelled too, so nothing moves and
 * nothing is answered. The caller then ignores the event.
 */
export function swallowUntrusted(e: KeyboardEvent): boolean {
  if (e.isTrusted) return false;
  if (ANSWER_KEYS.has(e.key)) { e.preventDefault(); e.stopPropagation(); }
  return true;
}

type Focusable = HTMLElement & { disabled?: boolean };

/** Shown, enabled controls of `root`, in order. `usable` narrows further. */
export function focusables(root: ParentNode, usable?: (el: Focusable) => boolean): Focusable[] {
  return [...root.querySelectorAll<Focusable>('input, select, textarea, button, a[href], [tabindex]:not([tabindex="-1"])')]
    .filter((el) => !el.disabled && !el.closest('[hidden], [inert]') && (!usable || usable(el)));
}

/** The Tab trap: the next (or with `shift` the previous) of `list`, wrapping; from outside, the first (or last). */
export function cycleFocus(list: readonly HTMLElement[], at: Element | null, shift: boolean): void {
  if (!list.length) return;
  const i = at ? list.indexOf(at as HTMLElement) : -1;
  const step = shift ? -1 : 1;
  list[i < 0 ? (step > 0 ? 0 : list.length - 1) : (i + step + list.length) % list.length]!.focus();
}

/** A Tab inside `root` cycles through its controls only. True when it was a Tab (its default is then cancelled). */
export function trapTab(root: HTMLElement, e: KeyboardEvent, usable?: (el: Focusable) => boolean): boolean {
  if (e.key !== 'Tab' || e.defaultPrevented || e.isComposing || e.altKey || e.ctrlKey || e.metaKey) return false;
  e.preventDefault();
  const at = document.activeElement;
  cycleFocus(focusables(root, usable), at && root.contains(at) ? at : null, e.shiftKey);
  return true;
}

/** An arrow on one of `answers`: the neighbour, no wrap. False when `at` is not one of them. */
export function stepAnswer(answers: readonly HTMLElement[], at: Element | null, key: string): boolean {
  const step = ARROW_STEP[key];
  if (!step || !at) return false;
  const i = answers.indexOf(at as HTMLElement);
  if (i < 0) return false;
  answers[Math.min(answers.length - 1, Math.max(0, i + step))]!.focus();
  return true;
}

// ── closing ────────────────────────────────────────────────────────────────

/**
 * The `closedByUs` pattern: `close()` closes the dialog quietly; any other
 * close (the browser's own) calls `onForeignClose`.
 */
export function watchClose(dlg: HTMLDialogElement, onForeignClose: () => void): { close(): void } {
  let closedByUs = false;
  dlg.addEventListener('close', () => {
    if (closedByUs) { closedByUs = false; return; }
    onForeignClose();
  });
  return {
    close() {
      if (!dlg.open) return;
      closedByUs = true;
      dlg.close();
    },
  };
}

// ── guards ─────────────────────────────────────────────────────────────────

export interface DialogGuards {
  /** Start both guards now (a new request starts them again). */
  arm(): void;
  /** No guards (an unguarded dialog, a hidden one). */
  clear(): void;
  /** The keyboard guard runs: no deciding key. */
  keys(): boolean;
  /** The pointer guard runs: no click or tap on a button. */
  pointer(): boolean;
  /** Milliseconds of the keyboard guard left (0: none). */
  keysLeft(): number;
  /** A press that began at `since` (on `guardNow`) began before the guards' end: its release (a keyup, a click) must not decide later. */
  beganInside(since: number): boolean;
}

/**
 * The guards' clock: monotonic, so a step of the wall clock (NTP, by hand,
 * after a sleep) neither ends a guard early nor prolongs it. It may stand
 * still while the device sleeps, which only lengthens a guard. Never compare
 * it with `Date.now()` (a request's expiry, held-at).
 */
export const guardNow = (): number => performance.now();

/**
 * The KBD-GUARD timing (lib/approvals/dialogClient.ts, owner 2026-11-29).
 * `data-guarded` is on the dialog while either guard runs (styling, and
 * what tests and e2e wait on); `onMark` runs each time it is set or removed.
 */
export function createGuards(dlg: HTMLElement, lengths: { keyboardMs: number; pointerMs: number }, onMark?: () => void): DialogGuards {
  let guard: { keysUntil: number; pointerUntil: number } | null = null;
  let guardEnd: ReturnType<typeof setTimeout> | null = null;
  const mark = (on: boolean) => { dlg.toggleAttribute('data-guarded', on); onMark?.(); };
  return {
    arm() {
      const at = guardNow();
      guard = { keysUntil: at + lengths.keyboardMs, pointerUntil: at + lengths.pointerMs };
      mark(true);
      if (guardEnd) clearTimeout(guardEnd);
      const mine = guard;
      // A timer may fire a moment early: the mark goes only once the clock says so.
      const end = () => {
        if (guard !== mine) return;
        const left = Math.max(mine.keysUntil, mine.pointerUntil) - guardNow();
        if (left > 0) guardEnd = setTimeout(end, left); else mark(false);
      };
      guardEnd = setTimeout(end, Math.max(lengths.keyboardMs, lengths.pointerMs));
    },
    clear() { guard = null; mark(false); },
    keys: () => !!guard && guardNow() < guard.keysUntil,
    pointer: () => !!guard && guardNow() < guard.pointerUntil,
    keysLeft: () => (guard ? guard.keysUntil - guardNow() : 0),
    beganInside: (since) => !!guard && since < Math.max(guard.keysUntil, guard.pointerUntil),
  };
}

// ── the controller ─────────────────────────────────────────────────────────

interface ClientSession { lock?: string; onChange?: (fn: () => void) => unknown }
const clientSession = (): ClientSession | undefined => (window as unknown as { __auraClientSession?: ClientSession }).__auraClientSession;

export interface ShellDialogOptions<Q, A> {
  /** The arbiter id (`last-window`, `terminal-share`). */
  id: string;
  /** Default `system`. */
  cls?: Exclude<SurfaceClass, 'lock' | 'app'>;
  dialog: () => HTMLDialogElement | null;
  /** Fill the dialog for this question (its text, a reset checkbox), once: it keeps them behind a lock. */
  present: (q: Q) => void;
  /** Arrow keys move between these, no wrap. */
  answers: () => HTMLElement[];
  /** What Tab cycles through. Default: the dialog's shown, enabled controls. */
  controls?: () => HTMLElement[];
  /** The focus when shown. Default: the dialog itself. */
  initialFocus?: () => HTMLElement | null;
  /** Esc, the browser's close request and a close it does on its own. Read when it happens. */
  cancel: () => A;
  /**
   * Asked before Esc, the browser's close request or a close the dialog did
   * on its own answers `cancel()` (owner, 2026-12-24): false keeps the
   * question, and a close is undone. A failing hook keeps it too. Default:
   * always may.
   */
  mayCancel?: () => boolean | Promise<boolean>;
  /** Without the dialog in this document. Default: `cancel()`. */
  absent?: () => A;
  /** Enter in a text field. */
  primary?: () => void;
  /** Only the owner's own keys (D17). Default true. */
  trustedKeysOnly?: boolean;
  guards?: { keyboardMs: number; pointerMs: number };
  keyboardHost?: boolean;
}

export interface ShellDialogController<Q, A> {
  /** Ask (queued: one question at a time). */
  ask(q: Q): Promise<A>;
  /** Answer the current question (its buttons call this). */
  answer(a: A): void;
  /** The question being answered (shown, or waiting behind the lock), or null. */
  current(): Q | null;
  /** Questions not answered yet, the current one included. */
  pending(): number;
  /** Is the dialog on screen for the current question? */
  shown(): boolean;
  /** A guard runs: nothing decides now. What an answer's own handler asks before it acts, whatever called it. */
  guarded(): boolean;
  /** The guards, when the options asked for them. */
  readonly guards: DialogGuards | null;
}

export function createShellDialog<Q, A>(o: ShellDialogOptions<Q, A>): ShellDialogController<Q, A> {
  const cls = o.cls ?? 'system';
  const trusted = o.trustedKeysOnly ?? true;
  interface Asked { q: Q; resolve: (a: A) => void }
  const queue: Asked[] = [];
  let current: Asked | null = null;
  let isShown = false;
  let before: HTMLElement | null = null;
  let wired: { dlg: HTMLDialogElement; surface: SurfaceHandle; closer: { close(): void } } | null = null;
  let guards: DialogGuards | null = null;
  let popKeys: (() => void) | null = null;
  const guarded = (): boolean => !!guards && (guards.keys() || guards.pointer());
  /** With guards: when the last pointer press and the last Space press began (`guardNow`). One begun during the guards decides nothing when it ends. */
  let pressedAt = -Infinity;
  let spaceAt = -Infinity;
  const isSpace = (key: string) => key === ' ' || key === 'Spacebar';
  /** The guards hold this key: a deciding one while they run, and its repeat afterwards (a key held since before their end). */
  const heldKey = (key: string, repeat: boolean, at: Element | null): boolean => !!guards && (guarded() || repeat) && decisiveKey(key, at);

  const controlsOf = (dlg: HTMLDialogElement) => o.controls?.() ?? focusables(dlg, (el) => !el.closest('#virtual-keyboard, [data-aura-keyboard-toggle]'));

  function wire(): typeof wired {
    if (wired) return wired;
    const dlg = o.dialog();
    if (!dlg) return null;
    dlg.setAttribute('data-aura-shell-dialog', '');
    if (!dlg.hasAttribute('role')) dlg.setAttribute('role', 'dialog');
    if (!dlg.hasAttribute('aria-modal')) dlg.setAttribute('aria-modal', 'true');
    if (o.keyboardHost) dlg.setAttribute('data-aura-keyboard-host', '');
    const surface = register({ id: o.id, cls, element: () => dlg, modal: true, exclusive: true, ownerOnly: cls === 'security' });
    const closer = watchClose(dlg, () => {
      if (!current || !isShown || dlg.open) return;
      // During the guards the question stays up, undecided.
      if (guarded()) { dlg.showModal(); dlg.focus(); return; }
      requestCancel();
    });
    // The browser's close request (Android back, a CloseWatcher) is Esc: the cancel, never during the guards.
    dlg.addEventListener('cancel', (ev) => { ev.preventDefault(); if (current && !guarded()) requestCancel(); });
    if (o.guards) {
      const g = guards = createGuards(dlg, o.guards, () => {
        for (const b of o.answers()) if (guarded()) b.setAttribute('aria-disabled', 'true'); else b.removeAttribute('aria-disabled');
      });
      // A click on an answer does nothing during the guards, nor after them when its press (a pointer
      // click: `detail` above 0) began before their end or was never seen.
      window.addEventListener('pointerdown', (e) => { if (e.isPrimary) pressedAt = guardNow(); }, { capture: true });
      dlg.addEventListener('click', (e) => {
        const button = (e.target as Element | null)?.closest?.('button');
        if (!button || !o.answers().includes(button)) return;
        if (guarded() || (e.detail > 0 && g.beganInside(pressedAt))) { e.preventDefault(); e.stopImmediatePropagation(); }
      }, { capture: true });
      // A deciding key's keyup (a button's Space acts on it) and keypress too, and the keyup of a Space pressed before the end.
      const swallow = (e: KeyboardEvent) => {
        const held = guarded() || (e.type === 'keyup' && isSpace(e.key) && g.beganInside(spaceAt));
        if (dlg.open && held && !e.isComposing && decisiveKey(e.key, document.activeElement)) { e.preventDefault(); e.stopPropagation(); }
      };
      window.addEventListener('keyup', swallow, { capture: true });
      window.addEventListener('keypress', swallow, { capture: true });
    }
    // Before the shell's own shortcuts; the open modal makes everything else inert.
    window.addEventListener('keydown', onKey, { capture: true });
    onPresentationChange(reconcile);
    clientSession()?.onChange?.(reconcile);
    wired = { dlg, surface, closer };
    return wired;
  }

  /** What one key does in the dialog: true when it acted (the key's default is then cancelled). */
  function dialogKey(dlg: HTMLDialogElement, key: string, m: { shift?: boolean; repeat?: boolean; alt?: boolean; ctrl?: boolean; meta?: boolean }, at: HTMLElement | null): boolean {
    const inside = !!at && dlg.contains(at);
    if (key === 'Escape' || key === 'Esc') { requestCancel(); return true; }
    if (key === 'Tab') { cycleFocus(controlsOf(dlg), inside ? at : null, !!m.shift); return true; }
    if (ARROW_STEP[key] && stepAnswer(o.answers(), at, key)) return true;
    if (key === 'Enter' && at && inside && at.tagName !== 'TEXTAREA' && !m.alt && !m.ctrl && !m.meta) {
      // A held Enter from before the dialog opened answers nothing.
      if (m.repeat) return true;
      if (at.tagName === 'BUTTON') { if (!(at as HTMLButtonElement).disabled) at.click(); }
      else if (at instanceof HTMLInputElement && at.type === 'checkbox') at.checked = !at.checked;
      else if (at.tagName === 'INPUT') o.primary?.();
      return true;
    }
    return false;
  }

  function onKey(e: KeyboardEvent): void {
    const dlg = wired?.dlg;
    if (!dlg?.open || !current || !isShown) return;
    const at = document.activeElement as HTMLElement | null;
    if (e.isTrusted && !e.repeat && isSpace(e.key)) spaceAt = guardNow();
    if (!e.isComposing && heldKey(e.key, e.repeat, at)) { e.preventDefault(); e.stopPropagation(); return; }
    if (e.isComposing) return;
    if (trusted && swallowUntrusted(e)) return;
    if (dialogKey(dlg, e.key, { shift: e.shiftKey, repeat: e.repeat, alt: e.altKey, ctrl: e.ctrlKey, meta: e.metaKey }, at)) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  /** The shell's virtual keyboard while this dialog hosts it: the same guards and keys as a key of the owner's hand. */
  function virtualKey(input: AuraKeyboardInput): boolean {
    const dlg = wired?.dlg;
    if (!dlg?.open || !isShown) return false;
    const at = document.activeElement as HTMLElement | null;
    if (!at || !dlg.contains(at)) return false;
    if (input.action !== 'text' && heldKey(input.key ?? '', !!input.repeat, at)) return false;
    if (input.action === 'keyup') return true;
    const m = input.modifiers ?? {};
    if (input.action === 'keydown' && dialogKey(dlg, input.key ?? '', { shift: m.shift, repeat: input.repeat, alt: m.alt, ctrl: m.ctrl, meta: m.meta }, at)) return true;
    if (input.action === 'keydown' && (input.key === ' ' || input.key === 'Spacebar') && at.tagName === 'BUTTON') {
      if (!(at as HTMLButtonElement).disabled) at.click();
      return true;
    }
    return false;
  }

  function show(): void {
    const w = wired;
    if (!w || !current || isShown || w.surface.blocked()) return;
    const at = document.activeElement;
    before = at instanceof HTMLElement && at !== document.body && !w.dlg.contains(at) ? at : null;
    if (!w.dlg.open) w.dlg.showModal();
    isShown = true;
    w.surface.setActive(true);
    guards?.arm();
    if (o.keyboardHost && !popKeys) popKeys = pushDialogKeyHandler(virtualKey);
    if (w.surface.mayTakeFocus()) (o.initialFocus?.() ?? w.dlg).focus();
  }

  /** Off the screen, the question kept (the lock) or answered. */
  function hide(): void {
    const w = wired;
    if (!w || !isShown) return;
    isShown = false;
    guards?.clear();
    popKeys?.();
    popKeys = null;
    w.closer.close();
    w.surface.setActive(false);
    const back = before;
    before = null;
    const at = document.activeElement;
    if (back?.isConnected && (!at || at === document.body || w.dlg.contains(at)) && w.surface.mayTakeFocus()) back.focus();
  }

  /** The lock screen came up or went, or another surface did. */
  function reconcile(): void {
    if (isShown && lockActive()) { hide(); return; }
    if (!isShown && current) show();
    else if (!current) pump();
  }

  /** Esc, the close request or a foreign close: the cancel answer, unless `mayCancel` keeps the question. */
  function requestCancel(): void {
    const asked = current;
    if (!asked) return;
    if (!o.mayCancel) { answer(o.cancel()); return; }
    void Promise.resolve().then(() => o.mayCancel!()).catch(() => false).then((may) => {
      if (current !== asked) return;
      if (may) { answer(o.cancel()); return; }
      const w = wired;
      if (w && isShown && !w.dlg.open) w.dlg.showModal();
    });
  }

  function answer(a: A): void {
    const asked = current;
    if (!asked) return;
    current = null;
    hide();
    asked.resolve(a);
    pump();
  }

  function pump(): void {
    if (current) return;
    const next = queue.shift();
    if (!next) return;
    if (!wire()) { next.resolve((o.absent ?? o.cancel)()); pump(); return; }
    current = next;
    o.present(next.q);
    show();
  }

  return {
    ask(q) {
      return new Promise<A>((resolve) => {
        queue.push({ q, resolve });
        pump();
      });
    },
    answer,
    current: () => current?.q ?? null,
    pending: () => queue.length + (current ? 1 : 0),
    shown: () => isShown,
    guarded,
    get guards() { return guards; },
  };
}
