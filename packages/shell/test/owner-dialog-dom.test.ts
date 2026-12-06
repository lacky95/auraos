/**
 * The owner dialog (components/shell/OwnerPasswordDialog.astro +
 * lib/approvals/ownerDialog.ts) in happy-dom: centred styles, focus on open
 * (the dialog itself, never a button), the Tab trap, arrows between the
 * answers, Enter, Esc = Deny/Cancel, and the guards (owner, 2026-11-29): for
 * KEYBOARD_GUARD_MS every key is ignored, for POINTER_GUARD_MS clicks and taps
 * on the buttons, Approve counts down until the keyboard guard ends, and a new
 * request starts both again. Real time, the production lengths.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dom } from './dom.ts';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const astro = read('../src/components/shell/OwnerPasswordDialog.astro');
const markup = astro.match(/<dialog[\s\S]*?<\/dialog>/)![0];
const styles = astro.match(/<style is:global>([\s\S]*?)<\/style>/)![1]!;
// The shell's global reset (`* { margin: 0 }`) is what once pinned the dialog to the top left.
const reset = read('../src/styles/global.css').replace(/@import[^;]+;/g, '');

dom.happyDOM.setURL('https://aura-shell.test/');
Object.defineProperty(globalThis, 'location', { get: () => dom.location, configurable: true });
dom.document.head.innerHTML = `<style>${reset}</style><style>${styles}</style>`;
dom.document.body.innerHTML = markup;

// ── the server, in memory ──────────────────────────────────────────────────

type View = Record<string, unknown> & { id: string; state: string };
const views = new Map<string, View>();
const decisions: Array<{ id: string; decision: string; body: Record<string, unknown> }> = [];
let release: ((list: View[]) => void) | null = null;
let version = 1;
const json = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status, headers: { 'Content-Type': 'application/json' } });

globalThis.fetch = (async (input: unknown, init?: { method?: string; body?: string }) => {
  const url = new URL(String(input), 'https://aura-shell.test');
  const path = url.pathname;
  if (path === '/api/auth/password-policy') return json({ policy: { minLength: 8, requiredClasses: 0, differFromUsername: false } });
  if (path === '/api/approvals') {
    // The long poll: the first answer is the empty list, the next waits for the test.
    if (!url.searchParams.has('seen')) return json({ version, pending: [] });
    const list = await new Promise<View[]>((r) => { release = r; });
    return json({ version: ++version, pending: list });
  }
  const m = path.match(/^\/api\/approvals\/([^/]+)(?:\/(approve|deny|hold))?$/);
  if (m) {
    const view = views.get(decodeURIComponent(m[1]!));
    if (!view) return json({ error: 'not-found' }, 404);
    if (init?.method === 'POST') {
      decisions.push({ id: view.id, decision: m[2]!, body: JSON.parse(init.body ?? '{}') });
      if (m[2] === 'hold') {
        if (view['class'] !== 'deferrable') return json({ error: 'not-deferrable' }, 409);
        view['heldAt'] = Date.now();
        view['expiresAt'] = Date.now() + 86_400_000;
        return json({ ok: true, state: 'pending', heldAt: view['heldAt'], expiresAt: view['expiresAt'] });
      }
      view.state = m[2] === 'approve' ? 'approved' : 'denied';
      return json({ ok: true });
    }
    return json(view);
  }
  return json({ error: 'not-found' }, 404);
}) as typeof fetch;

const { initOwnerDialog } = await import('../src/lib/approvals/ownerDialog.ts');
const { KEYBOARD_GUARD_MS, POINTER_GUARD_MS } = await import('../src/lib/approvals/dialogClient.ts');
initOwnerDialog();

const $ = <T extends HTMLElement = HTMLElement>(id: string) => dom.document.getElementById(id) as unknown as T;
const dlg = $<HTMLDialogElement>('aura-owner-password');
const current = $<HTMLInputElement>('aura-owner-password-current');
const cancel = $<HTMLButtonElement>('aura-owner-password-cancel');
const block = $<HTMLButtonElement>('aura-owner-password-block');
const approve = $<HTMLButtonElement>('aura-owner-password-submit');
const later = $<HTMLButtonElement>('aura-owner-password-later');
const feedback = $<HTMLTextAreaElement>('aura-owner-password-feedback');
const focused = () => dom.document.activeElement as unknown as HTMLElement | null;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean, what: string, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(5);
  }
}

/**
 * A key on the focused element; true when the dialog took it (default prevented).
 * The owner's own key by default (`isTrusted`, which happy-dom never sets);
 * `trusted: false` is a script's or an agent's synthetic key.
 */
function key(k: string, opts: { shiftKey?: boolean; repeat?: boolean; type?: 'keydown' | 'keyup' | 'keypress'; trusted?: boolean } = {}): boolean {
  const { type = 'keydown', trusted = true, ...rest } = opts;
  const target = (dom.document.activeElement ?? dom.document.body) as unknown as EventTarget;
  const ev = new dom.KeyboardEvent(type, { key: k, bubbles: true, cancelable: true, ...rest });
  if (trusted) Object.defineProperty(ev, 'isTrusted', { value: true });
  target.dispatchEvent(ev as unknown as Event);
  return ev.defaultPrevented;
}

/** A pointer click or tap (`detail` 1), as a mouse or a finger makes it; `el.click()` is a keyboard-made one (`detail` 0). */
function tap(el: HTMLElement): boolean {
  const ev = new dom.MouseEvent('click', { bubbles: true, cancelable: true, composed: true, detail: 1 });
  el.dispatchEvent(ev as unknown as Event);
  return ev.defaultPrevented;
}

/** Wait until both guards of the request shown at `since` are over. */
const guardsOver = (since: number) => sleep(Math.max(0, since + KEYBOARD_GUARD_MS + 60 - Date.now()));

/** Tab until `el` has the focus (the dialog opens focused on itself). */
function tabTo(el: HTMLElement): void {
  for (let i = 0; i < 12 && focused() !== el; i++) key('Tab');
  assert.equal(focused()?.id, el.id, `Tab reaches ${el.id}`);
}

let n = 0;
function approval(over: Record<string, unknown> = {}): View {
  const id = `apr_${String(++n).padStart(22, 'A')}`;
  const view: View = {
    id, action: 'apps.install', level: 'session', state: 'pending', expiresAt: Date.now() + 60_000,
    display: { title: 'INSTALL AN APP', details: ['com.example.notes'], requestedBy: 'Terminal agent' },
    appId: null, blockable: null, ...over,
  };
  views.set(id, view);
  return view;
}

/** Hand the poll a pending list and wait until the dialog shows the first. → when it was shown. */
async function serve(...list: View[]): Promise<number> {
  await until(() => !!release, 'poll waiting');
  const r = release!;
  release = null;
  r(list);
  await until(() => dlg.open, 'dialog open');
  return Date.now();
}

async function closed(): Promise<void> {
  await until(() => !dlg.open, 'dialog closed');
}

// ── an app window, as the shell knows it (lib/appFrame.ts data attributes) ──

const APP_ORIGIN = 'https://notes1a2b3c4d--aura-shell.test';
const posts: unknown[] = [];
const appWindow = { postMessage: (m: unknown) => posts.push(m), parent: dom, closed: false };
{
  const slot = dom.document.createElement('div');
  slot.className = 'app-slot';
  const f = dom.document.createElement('iframe');
  Object.assign(f.dataset, { auraHostFrame: '1', auraAppId: 'com.example.notes', auraFrameOrigin: APP_ORIGIN });
  Object.defineProperty(f, 'contentWindow', { value: appWindow });
  slot.appendChild(f);
  dom.document.body.appendChild(slot);
}
function fromApp(data: Record<string, unknown>): void {
  dom.dispatchEvent(new dom.MessageEvent('message', { data, origin: APP_ORIGIN, source: appWindow as never }));
}

// ── tests ────────────────────────────────────────────────────────────────

test('the dialog is centred over the global reset, scrolls inside when short, and is a labelled modal', () => {
  const cs = dom.getComputedStyle(dlg as never);
  assert.equal(cs.position, 'fixed');
  for (const side of ['top', 'right', 'bottom', 'left'] as const) {
    assert.equal(cs.getPropertyValue(`margin-${side}`), 'auto', `margin-${side} wins over the reset`);
  }
  assert.equal(cs.overflowY, 'auto');
  assert.match(styles, /#aura-owner-password \{[^}]*\binset:\s*0;/);
  assert.match(styles, /max-height:\s*calc\(100dvh - 32px\)/);
  assert.match(styles, /width:\s*min\(460px, calc\(100vw - 32px\)\)/);
  assert.match(styles, /:is\(button, input, textarea, select\):focus\s*\{\s*outline:\s*2px solid/);
  assert.equal(dlg.getAttribute('role'), 'dialog');
  assert.equal(dlg.getAttribute('aria-modal'), 'true');
  assert.equal(dlg.getAttribute('aria-labelledby'), 'aura-owner-password-title');
});

test('an approval opens focused on the dialog itself, with Approve inert; Esc denies once the keyboard guard is over', async () => {
  const view = approval();
  const at = await serve(view);
  assert.equal(focused()?.id, dlg.id, 'the dialog has the first focus, no button');
  assert.equal(approve.disabled, true);
  // During the guards: neither Enter nor a click on Approve nor an arrow to it approves.
  approve.click();
  tap(approve);
  assert.equal(key('ArrowRight'), true);
  assert.equal(focused()?.id, dlg.id, 'keys move nothing');
  approve.focus();
  assert.notEqual(focused()?.id, approve.id, 'a disabled Approve cannot take focus');
  assert.equal(key('Escape'), true, 'Esc is taken, not left to the browser');
  await sleep(20);
  assert.equal(dlg.open, true, 'Esc does nothing during the keyboard guard');
  assert.equal(decisions.length, 0, 'nothing decided');
  await guardsOver(at);
  assert.equal(key('Escape'), true);
  await closed();
  assert.deepEqual(decisions.splice(0).map((d) => [d.id, d.decision]), [[view.id, 'deny']]);
});

test('Tab and Shift+Tab cycle inside the dialog; arrows move between the answers', async () => {
  const view = approval({ blockable: 'com.example.notes' });
  const at = await serve(view);
  assert.equal(focused()?.id, dlg.id);
  assert.equal(key('Tab'), true);
  assert.equal(focused()?.id, dlg.id, 'Tab does nothing during the keyboard guard');
  await guardsOver(at);
  assert.equal(approve.disabled, false);
  assert.equal(focused()?.id, dlg.id, 'waking does not move the focus');
  key('Tab');
  assert.equal(focused()?.id, feedback.id, 'from the dialog to its first control (the feedback box)');
  key('Tab');
  assert.equal(focused()?.id, block.id);
  key('Tab');
  assert.equal(focused()?.id, cancel.id);
  key('Tab');
  assert.equal(focused()?.id, approve.id);
  key('Tab');
  assert.equal(focused()?.id, feedback.id, 'from the last control back to the first');
  key('Tab', { shiftKey: true });
  assert.equal(focused()?.id, approve.id, 'and backwards');
  key('ArrowLeft');
  assert.equal(focused()?.id, cancel.id);
  key('ArrowUp');
  assert.equal(focused()?.id, block.id);
  key('ArrowLeft');
  assert.equal(focused()?.id, block.id, 'no wrap');
  key('ArrowDown');
  key('ArrowRight');
  assert.equal(focused()?.id, approve.id);
  key('Escape');
  await closed();
  assert.deepEqual(decisions.splice(0).map((d) => d.decision), ['deny'], 'Esc denies even with Approve focused');
});

test('Approve only by an explicit move to it plus Enter after the guard', async () => {
  const view = approval();
  const at = await serve(view);
  await guardsOver(at);
  key('Enter');
  key(' ');
  await sleep(20);
  assert.equal(dlg.open, true, 'Enter or Space on the dialog itself answers nothing');
  tabTo(cancel);
  key('Enter', { repeat: true });
  await sleep(20);
  assert.equal(dlg.open, true, 'a held Enter answers nothing');
  key('ArrowRight');
  assert.equal(focused()?.id, approve.id);
  key('Enter');
  await closed();
  assert.deepEqual(decisions.splice(0).map((d) => [d.id, d.decision]), [[view.id, 'approve']]);
});

test('Enter on the focused Deny denies', async () => {
  const view = approval();
  const at = await serve(view);
  await guardsOver(at);
  tabTo(cancel);
  assert.equal(key('Enter'), true);
  await closed();
  assert.deepEqual(decisions.splice(0).map((d) => [d.id, d.decision]), [[view.id, 'deny']]);
});

test('a fresh approval does not focus the password; Enter in it waits for the guard; Esc denies', async () => {
  const view = approval({ level: 'fresh' });
  const at = await serve(view);
  assert.equal(focused()?.id, dlg.id, 'not the password either: typing elsewhere must not land in it');
  current.focus();
  current.value = 'pw';
  key('Enter');
  await sleep(20);
  assert.equal(decisions.length, 0, 'Enter in the field cannot approve during the guard');
  await guardsOver(at);
  current.focus();
  key('Escape');
  await closed();
  assert.deepEqual(decisions.splice(0).map((d) => [d.decision, d.body['password']]), [['deny', undefined]], 'Esc denies, no password sent');
});

test('an app\'s confirm answered with Esc gets back {confirmed: false} only', async () => {
  const view = approval({ action: 'user.confirm', appId: 'com.example.notes', display: { title: 'CONFIRM', details: [], requestedBy: 'Notes' } });
  fromApp({ type: 'aura.user.confirm.request', requestId: 'r1', approvalId: view.id });
  await until(() => dlg.open, 'dialog open');
  const at = Date.now();
  assert.equal(focused()?.id, dlg.id);
  await guardsOver(at);
  key('Escape');
  await closed();
  assert.deepEqual(posts.splice(0), [{ type: 'aura.user.confirm.result', requestId: 'r1', confirmed: false }]);
  assert.deepEqual(decisions.splice(0).map((d) => d.decision), ['deny']);
});

test('the browser\'s own close request denies too (after the keyboard guard), never approves', async () => {
  const view = approval();
  const at = await serve(view);
  const early = new dom.Event('cancel', { cancelable: true });
  dlg.dispatchEvent(early as unknown as Event);
  assert.equal(early.defaultPrevented, true);
  await sleep(20);
  assert.equal(dlg.open, true, 'like Esc: nothing during the keyboard guard');
  assert.equal(decisions.length, 0);
  await guardsOver(at);
  dlg.dispatchEvent(new dom.Event('cancel', { cancelable: true }) as unknown as Event);
  await closed();
  assert.deepEqual(decisions.splice(0).map((d) => [d.id, d.decision]), [[view.id, 'deny']]);
});

test('a close the browser does on its own (no cancel event) ends the approval as a deny', async () => {
  const view = approval();
  await serve(view);
  dlg.close();
  await until(() => decisions.length > 0, 'decided');
  assert.deepEqual(decisions.splice(0).map((d) => [d.id, d.decision]), [[view.id, 'deny']]);
});

/** What `navigator.userActivation` says (the shell's own read of a user gesture); undefined = none. */
function gesture(active: boolean | undefined): void {
  if (active === undefined) { delete (dom.navigator as unknown as Record<string, unknown>)['userActivation']; return; }
  Object.defineProperty(dom.navigator, 'userActivation', { value: { isActive: active, hasBeenActive: active }, configurable: true });
}

const settingsOrigin = 'https://settings1a2b3c4d--aura-shell.test';
const settingsPosts: unknown[] = [];
const settingsWindow = { postMessage: (m: unknown) => settingsPosts.push(m), parent: dom, closed: false };
{
  const settings = dom.document.createElement('iframe');
  Object.assign(settings.dataset, { auraHostFrame: '1', auraAppId: 'com.aura.settings', auraFrameOrigin: settingsOrigin, auraSystemApp: '1' });
  Object.defineProperty(settings, 'contentWindow', { value: settingsWindow });
  dom.document.querySelector('.app-slot')!.appendChild(settings);
}
const fromSettings = (data: Record<string, unknown>) =>
  dom.dispatchEvent(new dom.MessageEvent('message', { data, origin: settingsOrigin, source: settingsWindow as never }));

test('the password dialog: focus on the field, Enter submits there, Esc cancels', async () => {
  gesture(true);
  settingsPosts.splice(0);
  try {
    fromSettings({ type: 'aura.account.password.request', requestId: 'p1' });
    await until(() => dlg.open, 'dialog open');
    assert.equal(focused()?.id, current.id, 'human-initiated: the field, unguarded');
    assert.equal(dlg.hasAttribute('data-guarded'), false);
    key('Enter');
    assert.equal($('aura-owner-password-error').textContent, 'Enter your current password.', 'Enter in a field is the primary action');
    key('Tab', { shiftKey: true });
    assert.equal(focused()?.id, approve.id, 'Shift+Tab from the first field wraps to the last button');
    key('Escape');
    await closed();
    assert.deepEqual(settingsPosts, [{ type: 'aura.account.password.result', requestId: 'p1', ok: false, error: 'cancelled' }]);
  } finally { gesture(undefined); }
});

test('owner: a password or policy dialog without a user gesture the shell saw gets the guards (a message never claims initiation)', async () => {
  for (const [type, extra] of [['aura.account.password.request', {}], ['aura.account.policy.request', { policy: { minLength: 12, requiredClasses: 0, differFromUsername: false } }]] as const) {
    for (const g of [undefined, false]) {
      gesture(g);
      settingsPosts.splice(0);
      // The message's own claims count for nothing.
      fromSettings({ type, requestId: `g-${type}-${g}`, userInitiated: true, gesture: true, ...extra });
      await until(() => dlg.open, 'dialog open');
      const at = Date.now();
      assert.equal(focused()?.id, dlg.id, `${type} ${g}: guarded, focus on the dialog`);
      assert.equal(dlg.hasAttribute('data-guarded'), true);
      typeInto(current, 'x');
      assert.equal(current.value, '', `${type} ${g}: no typing in the first 3 s`);
      assert.equal(key('Enter'), true);
      assert.equal(key('Escape'), true);
      assert.equal(tap(cancel), true, `${type} ${g}: no tap in the first second`);
      await sleep(20);
      assert.equal(dlg.open, true);
      assert.deepEqual(settingsPosts, []);
      await guardsOver(at);
      key('Escape');
      await closed();
      assert.equal((settingsPosts[0] as { error?: string } | undefined)?.error, 'cancelled');
    }
  }
  gesture(undefined);
});

test('owner: an app (not Settings) can\'t open the password or policy dialog at all, with or without a gesture', async () => {
  for (const g of [undefined, true]) {
    gesture(g);
    posts.splice(0);
    fromApp({ type: 'aura.account.password.request', requestId: 'evil1', userInitiated: true });
    fromApp({ type: 'aura.account.policy.request', requestId: 'evil2', policy: { minLength: 4, requiredClasses: 0, differFromUsername: false } });
    await sleep(50);
    assert.equal(dlg.open, false, 'refused before the dialog');
  }
  gesture(undefined);
});

// ── the guards (owner, 2026-11-29): 3 s keyboard, 1 s pointer ─────────────

/** A keyboard-typed character into a field: keydown, beforeinput, then the input a browser would make. */
function typeInto(el: HTMLInputElement | HTMLTextAreaElement, text: string): { keydown: boolean; beforeinput: boolean } {
  el.focus();
  const keydown = key(text);
  const bi = new dom.InputEvent('beforeinput', { data: text, inputType: 'insertText', bubbles: true, cancelable: true });
  el.dispatchEvent(bi as unknown as Event);
  el.value += text;
  el.dispatchEvent(new dom.InputEvent('input', { data: text, inputType: 'insertText', bubbles: true }) as unknown as Event);
  return { keydown, beforeinput: bi.defaultPrevented };
}

test('guards: the lengths are the owner\'s (3000 ms keys, 1000 ms pointer)', () => {
  assert.equal(KEYBOARD_GUARD_MS, 3000);
  assert.equal(POINTER_GUARD_MS, 1000);
});

test('guards: for 3 s every key does nothing (Enter, Space, typing, Tab, Esc); for 1 s every tap; Approve counts down; both work afterwards', async () => {
  const view = approval({ level: 'fresh', class: 'deferrable', action: 'app.source.open', blockable: 'com.example.notes' });
  const at = await serve(view);
  assert.equal(focused()?.id, dlg.id, 'no default-focused button');
  assert.equal(approve.disabled, true);
  assert.equal(approve.textContent, 'APPROVE (3)', 'visibly disabled, counting down');
  assert.equal(dlg.hasAttribute('data-guarded'), true, 'marked while the keyboard guard runs');
  // Keys, from the dialog and from a field.
  for (const k of ['Enter', ' ', 'Spacebar', 'a', 'Tab', 'ArrowRight', 'Escape']) assert.equal(key(k), true, `keydown ${k} taken`);
  assert.equal(key(' ', { type: 'keyup' }), true, 'keyup Space too (a button acts on it)');
  assert.equal(key('Enter', { type: 'keypress' }), true);
  assert.equal(focused()?.id, dlg.id, 'no key moved the focus');
  const typed = typeInto(current, 'x');
  assert.deepEqual(typed, { keydown: true, beforeinput: true });
  assert.equal(current.value, '', 'nothing typed reaches the password field');
  typeInto(feedback, 'y');
  assert.equal(feedback.value, '', 'nor the feedback box');
  const paste = new dom.Event('paste', { bubbles: true, cancelable: true });
  current.dispatchEvent(paste as unknown as Event);
  assert.equal(paste.defaultPrevented, true, 'nor a paste');
  current.focus();
  key('Enter');
  // Taps and clicks on every button during the pointer guard.
  tap(approve); // disabled: the browser drops the click before any listener
  for (const b of [cancel, later, block]) assert.equal(tap(b), true, `tap on ${b.id} swallowed`);
  await sleep(30);
  assert.ok(Date.now() - at < POINTER_GUARD_MS, 'still inside the pointer guard');
  assert.equal(dlg.open, true);
  assert.equal(decisions.length, 0, 'nothing answered');
  // After the pointer guard, still inside the keyboard guard: Approve takes a click, never a key.
  await sleep(Math.max(0, at + POINTER_GUARD_MS + 50 - Date.now()));
  assert.ok(Date.now() - at < KEYBOARD_GUARD_MS - 500);
  assert.equal(approve.disabled, false, 'Approve is clickable after the pointer guard');
  assert.match(approve.textContent ?? '', /^APPROVE \([12]\)$/, 'its label still counts the keyboard guard down');
  approve.focus();
  assert.equal(focused()?.id, approve.id);
  assert.equal(key('Enter'), true);
  assert.equal(key(' '), true);
  assert.equal(key(' ', { type: 'keyup' }), true);
  assert.equal(key('Escape'), true);
  approve.click();
  cancel.click();
  await sleep(20);
  assert.equal(dlg.open, true, 'Enter, Space, Esc and keyboard-made clicks still do nothing');
  assert.equal(decisions.length, 0);
  // Both guards over.
  await guardsOver(at);
  assert.equal(approve.textContent, 'APPROVE');
  assert.equal(approve.disabled, false);
  assert.equal(dlg.hasAttribute('data-guarded'), false, 'unmarked once it ends');
  assert.equal(focused()?.id, approve.id, 'the end of the guard moves no focus (Approve, where the test put it)');
  typeInto(current, 'p');
  assert.equal(current.value, 'p', 'typing works now');
  current.value = PW;
  key('Enter');
  await closed();
  assert.deepEqual(decisions.splice(0).map((d) => [d.id, d.decision, d.body['password']]), [[view.id, 'approve', PW]]);
});

test('guards: a tap on Approve counts after 1 s, inside the keyboard guard (owner: clickable after the pointer guard)', async () => {
  const view = approval();
  const at = await serve(view);
  assert.equal(approve.disabled, true, 'not during the pointer guard');
  tap(approve);
  await sleep(Math.max(0, at + POINTER_GUARD_MS + 50 - Date.now()));
  assert.ok(Date.now() - at < KEYBOARD_GUARD_MS - 500);
  assert.equal(approve.textContent, 'APPROVE (2)');
  assert.equal(tap(approve), false, 'a real tap is not swallowed');
  await closed();
  assert.deepEqual(decisions.splice(0).map((d) => [d.id, d.decision]), [[view.id, 'approve']]);
});

test('guards: a tap on Deny counts after 1 s, inside the keyboard guard', async () => {
  const view = approval();
  const at = await serve(view);
  assert.equal(tap(cancel), true);
  await sleep(Math.max(0, at + POINTER_GUARD_MS + 50 - Date.now()));
  assert.equal(tap(cancel), false);
  await closed();
  assert.deepEqual(decisions.splice(0).map((d) => [d.id, d.decision]), [[view.id, 'deny']]);
});

// The guards judge an event by when it was MADE (its own timeStamp on the page clock), not when a busy page gets
// round to it: R4 RC10 run 20261206-182650-vm4 (WebKit), a click made 862 ms after the dialog opened reached the
// keyboard toggle after the pointer guard had run out on the handling clock.
/** An event's own timeStamp for a moment `epochMs` on the guards' clock (performance.timeOrigin + timeStamp). */
const stampAt = (epochMs: number) => epochMs - performance.timeOrigin;
function tapMade(el: HTMLElement, timeStamp: number): boolean {
  const ev = new dom.MouseEvent('click', { bubbles: true, cancelable: true, composed: true, detail: 1 });
  Object.defineProperty(ev, 'timeStamp', { value: timeStamp });
  el.dispatchEvent(ev as unknown as Event);
  return ev.defaultPrevented;
}
function keyMade(k: string, timeStamp: number): boolean {
  const target = (dom.document.activeElement ?? dom.document.body) as unknown as EventTarget;
  const ev = new dom.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'isTrusted', { value: true });
  Object.defineProperty(ev, 'timeStamp', { value: timeStamp });
  target.dispatchEvent(ev as unknown as Event);
  return ev.defaultPrevented;
}

test('guards: a tap made inside the pointer guard but handled after it is swallowed; one made after it counts', async () => {
  const view = approval();
  const at = await serve(view);
  await sleep(Math.max(0, at + POINTER_GUARD_MS + 80 - Date.now()));
  assert.ok(Date.now() - at >= POINTER_GUARD_MS, 'handled after the pointer guard');
  assert.equal(tapMade(cancel, stampAt(at + 400)), true, 'made at +400 ms: swallowed although handled later');
  assert.equal(tapMade(cancel, stampAt(at + 200)), true, 'made at +200 ms: swallowed');
  await sleep(20);
  assert.equal(dlg.open, true);
  assert.equal(decisions.length, 0, 'nothing answered');
  // An implausible stamp (in the future) is never trusted: the handling time counts, which is after the guard.
  assert.equal(tapMade(cancel, stampAt(Date.now() + 60_000)), false, 'a future stamp falls back to now (after the guard)');
  await closed();
  assert.deepEqual(decisions.splice(0).map((d) => [d.id, d.decision]), [[view.id, 'deny']]);
});

test('guards: a tap made after the pointer guard counts; a timeStamp of 0 falls back to the handling time', async () => {
  const view = approval();
  const at = await serve(view);
  // Inside the guard with no usable stamp: the handling time decides, and it is inside: swallowed.
  assert.equal(tapMade(cancel, 0), true, 'timeStamp 0 inside the guard: swallowed (now)');
  await sleep(Math.max(0, at + POINTER_GUARD_MS + 80 - Date.now()));
  assert.equal(tapMade(cancel, stampAt(Date.now() - 5)), false, 'made after the guard: counts');
  await closed();
  assert.deepEqual(decisions.splice(0).map((d) => [d.id, d.decision]), [[view.id, 'deny']]);
});

test('guards: a key made inside the keyboard guard but handled after it does nothing; timeStamp 0 falls back', async () => {
  const view = approval();
  const at = await serve(view);
  await guardsOver(at);
  assert.equal(dlg.hasAttribute('data-guarded'), false, 'handled after the keyboard guard');
  assert.equal(keyMade('Escape', stampAt(at + 1500)), true, 'Esc made at +1.5 s: taken, no deny');
  await sleep(20);
  assert.equal(dlg.open, true);
  assert.equal(decisions.length, 0);
  assert.equal(keyMade('Escape', 0), true, 'Esc with timeStamp 0 after the guard: handled (denies)');
  await closed();
  assert.deepEqual(decisions.splice(0).map((d) => [d.id, d.decision]), [[view.id, 'deny']]);
});

test('guards: a new request starts both again (the next in the queue, and a Review)', async () => {
  const first = approval();
  const second = approval({ action: 'credential.store', display: { title: 'STORE TOKEN', details: [], requestedBy: 'Terminal' } });
  const at = await serve(first, second);
  await sleep(Math.max(0, at + POINTER_GUARD_MS + 50 - Date.now()));
  tap(cancel);
  await until(() => decisions.length === 1 && dlg.open && approve.textContent === 'APPROVE (3)', 'the next request shown');
  const next = Date.now();
  assert.ok(next - at < KEYBOARD_GUARD_MS, 'shown while the first one\'s keyboard guard would still run');
  assert.equal(focused()?.id, dlg.id);
  assert.equal(tap(cancel), true, 'its pointer guard is fresh');
  assert.equal(key('Escape'), true);
  await sleep(Math.max(0, at + KEYBOARD_GUARD_MS + 100 - Date.now()));
  assert.equal(dlg.open, true, 'the first request\'s guard ending does not end the new one\'s');
  assert.match(approve.textContent ?? '', /^APPROVE \(\d\)$/, 'the new request\'s keyboard guard still runs');
  key('Escape');
  await sleep(20);
  assert.equal(dlg.open, true);
  await guardsOver(next);
  key('Escape');
  await closed();
  assert.deepEqual(decisions.splice(0).map((d) => [d.id, d.decision]), [[first.id, 'deny'], [second.id, 'deny']]);
});

test('guards: the same for forced and deferrable approvals, credential requests and interface grants', async () => {
  const kinds: Array<[string, View]> = [
    ['forced', approval({ class: 'forced' })],
    ['deferrable', approval({ action: 'app.source.open', class: 'deferrable' })],
    ['credential.store', approval({ action: 'credential.store', class: 'deferrable', display: { title: 'STORE TOKEN', details: [], requestedBy: 'Terminal' } })],
    ['credential.read', approval({ action: 'credential.read', level: 'fresh', display: { title: 'READ TOKEN', details: [], requestedBy: 'Notes' } })],
    ['interface.grant', grantView()],
  ];
  for (const [kind, view] of kinds) {
    const at = await serve(view);
    assert.equal(focused()?.id, dlg.id, `${kind}: no default focus`);
    assert.equal(approve.disabled, true, kind);
    assert.equal(key('Enter'), true, kind);
    assert.equal(key(' '), true, kind);
    assert.equal(key('Escape'), true, kind);
    for (const b of [approve, cancel, later]) tap(b);
    await sleep(20);
    assert.equal(dlg.open, true, `${kind}: nothing answered it`);
    assert.equal(decisions.length, 0, kind);
    await guardsOver(at);
    key('Escape');
    await closed();
    assert.deepEqual(decisions.splice(0).map((d) => d.decision), ['deny'], kind);
  }
});

// ── D102: Later, Review, feedback ──────────────────────────────────────────

const openApproval = (id: string) => (dom as unknown as { auraOpenApproval: (id: string) => Promise<string> }).auraOpenApproval(id);

test('D102: a forced request has no Later; a deferrable one does', async () => {
  const forced = approval();
  let at = await serve(forced);
  assert.equal(later.closest('[hidden]') !== null || later.hidden, true, 'forced: no Later');
  await guardsOver(at);
  key('Escape');
  await closed();
  decisions.splice(0);
  const deferrable = approval({ action: 'app.source.open', class: 'deferrable' });
  at = await serve(deferrable);
  assert.equal(later.hidden, false);
  assert.notEqual(focused()?.id, later.id, 'Later never has the first focus');
  await guardsOver(at);
  key('Escape');
  await closed();
  assert.deepEqual(decisions.splice(0).map((d) => d.decision), ['deny'], 'Esc is Deny for deferrable requests too');
});

test('D102: Later holds it, answers no app, and it does not pop up again; Review reopens it with Approve inert again', async () => {
  const view = approval({ action: 'app.source.open', class: 'deferrable', appId: 'com.example.notes' });
  fromApp({ type: 'aura.approval.request', requestId: 'r-hold', approvalId: view.id });
  await until(() => dlg.open, 'dialog open');
  await guardsOver(Date.now());
  tap(later);
  await closed();
  assert.deepEqual(decisions.splice(0).map((d) => d.decision), ['hold']);
  assert.deepEqual(posts.splice(0), [], 'the waiting app gets no answer: still pending');
  // The poll lists it again, held: it stays closed.
  await until(() => !!release, 'poll waiting');
  const r = release!;
  release = null;
  r([view]);
  await sleep(50);
  assert.equal(dlg.open, false, 'a held request comes back only through Review');
  // Review.
  assert.equal(await openApproval(view.id), 'opened');
  await until(() => dlg.open, 'reopened');
  const again = Date.now();
  assert.equal(approve.disabled, true, 'the guards start again');
  assert.equal(focused()?.id, dlg.id);
  assert.equal(tap(cancel), true, 'a tap right after the Review does nothing');
  await guardsOver(again);
  tabTo(cancel);
  key('ArrowRight');
  key('ArrowRight');
  assert.equal(focused()?.id, approve.id);
  key('Enter');
  await closed();
  assert.deepEqual(decisions.splice(0).map((d) => d.decision), ['approve']);
  assert.deepEqual(posts.splice(0), [{ type: 'aura.approval.result', requestId: 'r-hold', approvalId: view.id, ok: true }], 'the app gets its one answer now');
});

test('D102: Review of a request decided meanwhile opens nothing', async () => {
  const view = approval({ class: 'deferrable', state: 'denied' });
  assert.equal(await openApproval(view.id), 'denied');
  await sleep(20);
  assert.equal(dlg.open, false);
  assert.equal(await openApproval('apr_not-a-real-id'), 'unavailable');
});

test('D102: Deny carries the owner\'s feedback to the server and the waiting app', async () => {
  const view = approval({ action: 'user.confirm', appId: 'com.example.notes', class: 'forced', display: { title: 'CONFIRM', details: [], requestedBy: 'Notes' } });
  fromApp({ type: 'aura.user.confirm.request', requestId: 'r-fb', approvalId: view.id });
  await until(() => dlg.open, 'dialog open');
  await guardsOver(Date.now());
  feedback.value = '  Not the production board.  ';
  tap(cancel);
  await closed();
  assert.deepEqual(decisions.splice(0).map((d) => [d.decision, d.body['feedback']]), [['deny', 'Not the production board.']]);
  assert.deepEqual(posts.splice(0), [{ type: 'aura.user.confirm.result', requestId: 'r-fb', confirmed: false, feedback: 'Not the production board.' }]);
  assert.equal(feedback.value, '', 'cleared');
});

test('D102: Later on a credential request clears the typed secret; Review starts empty', async () => {
  const secret = $<HTMLInputElement>('aura-owner-password-secret');
  const view = approval({ action: 'credential.store', class: 'deferrable', display: { title: 'STORE GITHUB_TOKEN', details: [], requestedBy: 'Terminal' } });
  await guardsOver(await serve(view));
  secret.value = 'CANARY-secret';
  tap(later);
  await closed();
  const sent = decisions.splice(0);
  assert.deepEqual(sent.map((d) => d.decision), ['hold']);
  assert.ok(!JSON.stringify(sent).includes('CANARY'), 'Later never sends the secret');
  assert.equal(secret.value, '');
  await openApproval(view.id);
  await until(() => dlg.open, 'reopened');
  assert.equal(secret.value, '', 'nothing cached between hold and resume');
  await guardsOver(Date.now());
  key('Escape');
  await closed();
  decisions.splice(0);
});

test('D109 AF2: the requester\'s summary is safe Markdown in its own box below the facts; nothing in it runs, links or loads', async () => {
  const corpus = [
    '# Plan', 'A **notes** app with `astro` and [docs](https://docs.example/x).',
    '<script>window.__pwned = 1</script>', '<img src=x onerror="window.__pwned=2">',
    '[click](javascript:window.__pwned=3)', '![beacon](https://evil.example/t.png)',
    '<iframe src="https://evil.example"></iframe>', 'safe\u202eexe.txt and zero\u200bwidth',
    '- one', '- two', '', '```', 'rm -rf /', '```',
    ...Array.from({ length: 200 }, (_, i) => `line ${i} of a very long summary`),
  ].join('\n\n');
  const view = approval({
    action: 'app.create', class: 'forced',
    display: { title: 'CREATE THE APP NOTES', details: ['App: com.example.notes'], requestedBy: 'Terminal', explanation: { format: 'markdown', text: corpus } },
  });
  const at = await serve(view);
  const box = $('aura-owner-password-explanation');
  const body = $('aura-owner-password-explanation-body');
  assert.equal(box.hidden, false);
  assert.match($('aura-owner-password-explanation-label').textContent ?? '', /Not checked by AuraOS/);
  // Nothing executable, followable or loadable was created.
  for (const sel of ['script', 'img', 'iframe', 'a', 'style', 'object', 'embed', 'link', '[onerror]', '[href]', '[src]']) {
    assert.equal(body.querySelectorAll(sel).length, 0, sel);
  }
  assert.equal((globalThis as Record<string, unknown>)['__pwned'], undefined);
  const text = body.textContent ?? '';
  assert.match(text, /<script>window.__pwned = 1<\/script>/, 'raw HTML is shown as text');
  assert.match(text, /docs <https:\/\/docs\.example\/x>/, 'a link is text with its address visible');
  assert.match(text, /beacon, not loaded\] <https:\/\/evil\.example\/t\.png>/);
  assert.doesNotMatch(text, /[\u202e\u200b]/, 'bidi and zero-width characters are gone');
  assert.ok(body.querySelector('h1') && body.querySelector('strong') && body.querySelector('ul') && body.querySelector('pre'), 'the Markdown is rendered');
  // Apart from the facts: after the details list, never containing the answers; bounded and scrolling inside.
  const changes = $('aura-owner-password-changes');
  assert.ok(changes.compareDocumentPosition(box as never) & 4, 'below the facts');
  assert.equal(box.contains(approve as never) || box.contains(cancel as never), false);
  assert.match(styles, /#aura-owner-password-explanation-body \{[^}]*max-height: 12em; overflow: auto;/);
  // D112: keys answer only after the keyboard guard (3 s).
  await guardsOver(at);
  key('Escape');
  await closed();
  decisions.splice(0);
  // The next request without one hides the box and clears it.
  const plain = approval();
  const at2 = await serve(plain);
  assert.equal(box.hidden, true);
  assert.equal(body.childNodes.length, 0);
  await guardsOver(at2);
  key('Escape');
  await closed();
  decisions.splice(0);
});

// ── D112: tool checkboxes and the expiry of an interface grant ─────────────

const choicesBox = $('aura-owner-password-choices');
const items = () => [...dom.document.querySelectorAll('#aura-owner-password-items input[type="checkbox"]')] as unknown as HTMLInputElement[];
const expirySelect = $<HTMLSelectElement>('aura-owner-password-expiry');
const customLabel = $('aura-owner-password-custom-label');
const customInput = $<HTMLInputElement>('aura-owner-password-custom');
const change = (el: HTMLElement) => el.dispatchEvent(new dom.Event('change', { bubbles: true }) as unknown as Event);

function grantView(over: Record<string, unknown> = {}): View {
  return approval({
    action: 'interface.grant', level: 'fresh', class: 'deferrable', appId: 'com.example.notes', freshVia: 'password',
    display: {
      title: 'Allow Notes to use Aura Shell (shell)', details: ['App: Notes'], requestedBy: 'Notes',
      highRisk: [{ item: 'This app can control your desktop as you', why: 'Limited to the tools you tick.', added: true }],
      choices: {
        items: [{ id: 'list_windows', label: 'List windows', hint: 'read-only' }, { id: 'close_window', label: 'Close a window', hint: 'destructive' }],
        expiry: { options: ['15m', '1h', '24h', '7d', '30d', '90d', 'never', 'custom'], default: '24h' },
      },
    },
    ...over,
  });
}

test('D112: every requested tool is a ticked checkbox; none ticked keeps Approve disabled; Approve sends the subset and the expiry', async () => {
  const view = grantView();
  const at = await serve(view);
  assert.equal(choicesBox.hidden, false);
  assert.deepEqual(items().map((b) => [b.value, b.checked]), [['list_windows', true], ['close_window', true]], 'all ticked');
  assert.equal(expirySelect.value, '24h', 'the server\'s default');
  assert.deepEqual([...expirySelect.options].map((o) => o.textContent), ['15 minutes', '1 hour', '24 hours', '7 days', '30 days', '90 days', 'Never', 'Custom (date and time)']);
  assert.equal(customLabel.hidden, true);
  await guardsOver(at);
  for (const b of items()) { b.checked = false; change(b); }
  assert.equal(approve.disabled, true, 'no tool left: no approve');
  items()[0]!.checked = true;
  change(items()[0]!);
  assert.equal(approve.disabled, false);
  expirySelect.value = '7d';
  change(expirySelect);
  current.value = PW;
  tap(approve);
  await closed();
  const [d] = decisions.splice(0);
  assert.equal(d!.decision, 'approve');
  assert.deepEqual(d!.body['choice'], { items: ['list_windows'], expiry: { option: '7d' } });
  assert.equal(d!.body['password'], PW);
  assert.equal(items().length, 0, 'the choices are cleared on settle');
  assert.equal(choicesBox.hidden, true);
});
const PW = 'pw-for-the-grant';

test('D112: Custom shows a local date and time; a time in the past is refused in the dialog too', async () => {
  const view = grantView();
  await guardsOver(await serve(view));
  expirySelect.value = 'custom';
  change(expirySelect);
  assert.equal(customLabel.hidden, false);
  assert.equal(customInput.type, 'datetime-local');
  current.value = PW;
  customInput.value = '2001-01-01T10:00';
  tap(approve);
  await sleep(20);
  assert.equal(decisions.length, 0, 'nothing sent');
  assert.equal($('aura-owner-password-error').textContent, 'That date and time is in the past.');
  customInput.value = '2999-06-01T08:30';
  tap(approve);
  await closed();
  const [d] = decisions.splice(0);
  assert.deepEqual(d!.body['choice'], { items: ['list_windows', 'close_window'], expiry: { option: 'custom', at: new Date('2999-06-01T08:30').getTime() } });
});

test('D112: Esc denies an interface grant and sends neither a choice nor a password', async () => {
  const view = grantView();
  const at = await serve(view);
  assert.equal(focused()?.id, dlg.id, 'fresh: not even the password has the first focus');
  await guardsOver(at);
  key('Escape');
  await closed();
  const [d] = decisions.splice(0);
  assert.equal(d!.decision, 'deny');
  assert.equal(d!.body['choice'], undefined);
  assert.equal(d!.body['password'], undefined);
});

test('D112: Later clears the choices; Review rebuilds them from the server, all ticked again', async () => {
  const view = grantView();
  await guardsOver(await serve(view));
  items()[1]!.checked = false;
  change(items()[1]!);
  expirySelect.value = 'never';
  tap(later);
  await closed();
  assert.deepEqual(decisions.splice(0).map((x) => [x.decision, x.body['choice']]), [['hold', undefined]], 'Later sends no choice');
  assert.equal(items().length, 0);
  await openApproval(view.id);
  await until(() => dlg.open, 'reopened');
  assert.deepEqual(items().map((b) => b.checked), [true, true], 'nothing cached between hold and resume');
  assert.equal(expirySelect.value, '24h');
  await guardsOver(Date.now());
  key('Escape');
  await closed();
  decisions.splice(0);
});

test('D112: an approval without choices shows none (a credential request looks as before)', async () => {
  const view = approval({ action: 'credential.store', class: 'deferrable', display: { title: 'STORE X', details: [], requestedBy: 'Terminal' } });
  const at = await serve(view);
  assert.equal(choicesBox.hidden, true);
  assert.equal(items().length, 0);
  await guardsOver(at);
  key('Escape');
  await closed();
  assert.equal(decisions.splice(0)[0]!.body['choice'], undefined);
});

// ── D17: only the owner's own keys answer (sendKey self-approval hotfix) ─────

test('synthetic keys (isTrusted false) neither move the focus nor answer: no Tab to Approve, no Enter, no Esc', async () => {
  const view = approval();
  await guardsOver(await serve(view));
  tabTo(cancel); // the owner's own Tabs
  for (const k of ['Tab', 'ArrowRight', 'ArrowDown']) {
    assert.equal(key(k, { trusted: false }), true, `a synthetic ${k} is swallowed`);
    assert.equal(focused()?.id, cancel.id, `a synthetic ${k} does not move the focus`);
  }
  key('Tab'); // the owner moves to Approve
  assert.equal(focused()?.id, approve.id);
  assert.equal(key('Enter', { trusted: false }), true, 'a synthetic Enter is swallowed');
  assert.equal(key(' ', { trusted: false }), true, 'a synthetic Space is swallowed');
  assert.equal(key('Escape', { trusted: false }), true, 'a synthetic Esc is swallowed');
  await sleep(20);
  assert.equal(dlg.open, true, 'nothing was answered');
  assert.equal(decisions.length, 0);
  key('Escape');
  await closed();
  assert.deepEqual(decisions.splice(0).map((d) => d.decision), ['deny']);
});

const { SYNTHETIC_RECEIVER_JS } = await import('../src/lib/keyboard/receiverScript.ts');
(0, eval)(SYNTHETIC_RECEIVER_JS);
/** What the shell's input manager posts to itself for one key (AuraInputManager.deliver). */
function synthetic(action: 'keydown' | 'keyup' | 'text', k: { key?: string; text?: string } = {}): void {
  dom.dispatchEvent(new dom.MessageEvent('message', {
    data: { type: 'aura.key.synthetic', action, key: k.key, code: k.key, keyCode: 0, text: k.text, repeat: false, ctrl: false, alt: false, shift: false, meta: false },
    origin: 'https://aura-shell.test', source: dom as never,
  }));
}
const press = (k: string) => { synthetic('keydown', { key: k }); synthetic('keyup', { key: k }); };

test('the self-approval sequence through the shell receiver (wait, Tab, Enter) approves nothing', async () => {
  const view = approval();
  await guardsOver(await serve(view));
  tabTo(cancel);
  press('Tab');
  assert.equal(focused()?.id, cancel.id, 'Tab did not reach the dialog');
  key('Tab'); // even with Approve focused by the owner
  assert.equal(focused()?.id, approve.id);
  press('Enter');
  await sleep(20);
  assert.equal(dlg.open, true);
  assert.equal(decisions.length, 0, 'the requester cannot approve (D17)');
  key('Escape');
  await closed();
  decisions.splice(0);
});

test('a credential.store: agent-typed text never lands in the secret field and cannot submit it', async () => {
  const view = approval({ action: 'credential.store', display: { title: 'STORE A SECRET', details: ['GITHUB_TOKEN'], requestedBy: 'Terminal agent' } });
  const at = await serve(view);
  const secret = $<HTMLInputElement>('aura-owner-password-secret');
  assert.equal(focused()?.id, dlg.id, 'no field has the first focus (the guards)');
  await guardsOver(at);
  secret.focus(); // the owner put the caret there
  synthetic('text', { text: 'agent-chosen' });
  for (const ch of 'xyz') press(ch);
  assert.equal(secret.value, '', 'no synthetic text in the secret field');
  press('Enter');
  press('Tab'); press('Tab'); press('Enter');
  await sleep(20);
  assert.equal(dlg.open, true);
  assert.equal(decisions.length, 0);
  key('Escape');
  await closed();
  assert.deepEqual(decisions.splice(0).map((d) => [d.decision, d.body['secret']]), [['deny', undefined]]);
});

test('with no dialog open the shell receiver still types into a shell field', () => {
  assert.equal(dlg.open, false);
  const field = dom.document.createElement('input');
  dom.document.body.appendChild(field);
  field.focus();
  synthetic('text', { text: 'hi' });
  press('!');
  assert.equal(field.value, 'hi!');
  field.remove();
});
