/**
 * The virtual keyboard in the owner dialog (owner requirement 2026-11-29):
 * components/shell/OwnerPasswordDialog.astro + lib/approvals/ownerDialog.ts
 * with lib/keyboard/dialogHost.ts, AuraInputManager and the synthetic-key
 * receiver, in happy-dom. Every dialog kind has the ⌨ button bottom-right; it
 * moves the one keyboard into the dialog (the top layer), keys type into the
 * dialog's focused field and nowhere else (never an app frame), the guards
 * hold the deciding virtual keys for 3 s, never the button or typing, a human-initiated
 * Settings dialog takes keys at once, a password field shows no pressed key,
 * and nothing is logged. Real time, the production guard lengths.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dom } from './dom.ts';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const astro = read('../src/components/shell/OwnerPasswordDialog.astro');
const overlay = read('../src/components/shell/keyboard/KeyboardOverlay.astro');
const markup = astro.match(/<dialog[\s\S]*?<\/dialog>/)![0];

dom.happyDOM.setURL('https://aura-shell.test/');
Object.defineProperty(globalThis, 'location', { get: () => dom.location, configurable: true });
dom.document.body.innerHTML = `<div id="virtual-keyboard" class="aura-vkb" aria-hidden="true"><div class="aura-kb"><button type="button" class="hg-button" data-skbtn="a">a</button></div></div>
<div class="app-slot" data-view-id="v1"></div>${markup}`;

// ── the server, in memory ──────────────────────────────────────────────────

type View = Record<string, unknown> & { id: string; state: string };
const views = new Map<string, View>();
const decisions: Array<{ id: string; decision: string; body: Record<string, unknown> }> = [];
const authPosts: Array<{ url: string; body: Record<string, unknown> }> = [];
let release: ((list: View[]) => void) | null = null;
let version = 1;
const json = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status, headers: { 'Content-Type': 'application/json' } });

globalThis.fetch = (async (input: unknown, init?: { method?: string; body?: string }) => {
  const url = new URL(String(input), 'https://aura-shell.test');
  const path = url.pathname;
  if (path === '/api/auth/password-policy' && init?.method !== 'PUT') return json({ policy: { minLength: 8, requiredClasses: 0, differFromUsername: false } });
  if (path.startsWith('/api/auth/')) { authPosts.push({ url: path, body: JSON.parse(init?.body ?? '{}') }); return json({ ok: true }); }
  if (path === '/api/approvals') {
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
      view.state = m[2] === 'approve' ? 'approved' : 'denied';
      return json({ ok: true });
    }
    return json(view);
  }
  return json({ error: 'not-found' }, 404);
}) as typeof fetch;

// Nothing on the console while keys are typed (checked at the end).
const logged: string[] = [];
for (const k of ['log', 'info', 'debug', 'warn', 'error', 'trace'] as const) {
  const orig = console[k].bind(console);
  console[k] = (...a: unknown[]) => { logged.push(a.map(String).join(' ')); orig(...a); };
}

// The receiver the shell page runs (KeyboardOverlay), in this document.
const { SYNTHETIC_RECEIVER_JS } = await import('../src/lib/keyboard/receiverScript.ts');
new Function(SYNTHETIC_RECEIVER_JS)();

// An app window: a frame the keyboard would type into outside dialogs.
const APP_ORIGIN = 'https://notes1a2b3c4d--aura-shell.test';
const framePosts: unknown[] = [];
const appWindow = { postMessage: (m: unknown) => framePosts.push(m), parent: dom, closed: false };
const frame = dom.document.createElement('iframe');
Object.assign(frame.dataset, { auraHostFrame: '1', auraAppId: 'com.example.notes', auraFrameOrigin: APP_ORIGIN });
Object.defineProperty(frame, 'contentWindow', { value: appWindow });
dom.document.querySelector('.app-slot')!.appendChild(frame);

const { initOwnerDialog } = await import('../src/lib/approvals/ownerDialog.ts');
const { KEYBOARD_GUARD_MS } = await import('../src/lib/approvals/dialogClient.ts');
const { inputManager } = await import('../src/lib/keyboard/AuraInputManager.ts');
const { initDialogHost, HOST_SELECTOR, TOGGLE_SELECTOR } = await import('../src/lib/keyboard/dialogHost.ts');
const { keyForChar, KEYS } = await import('../src/components/shell/keyboard/layouts.ts');
initOwnerDialog();

// The keyboard's open flag, as kbState's atom (KeyboardOverlay wires the real one the same way).
let kbOpen = false;
const openSubs = new Set<() => void>();
const setOpen = (v: boolean) => { if (kbOpen === v) return; kbOpen = v; for (const f of openSubs) f(); };
const kb = dom.document.getElementById('virtual-keyboard') as unknown as HTMLElement;
const im = inputManager();
initDialogHost({ el: kb, im, isOpen: () => kbOpen, setOpen, onOpenChange: (fn) => { openSubs.add(fn); } });

const $ = <T extends HTMLElement = HTMLElement>(id: string) => dom.document.getElementById(id) as unknown as T;
const dlg = $<HTMLDialogElement>('aura-owner-password');
const current = $<HTMLInputElement>('aura-owner-password-current');
const secret = $<HTMLInputElement>('aura-owner-password-secret');
const feedback = $<HTMLTextAreaElement>('aura-owner-password-feedback');
const next = $<HTMLInputElement>('aura-owner-password-next');
const toggle = $<HTMLButtonElement>('aura-owner-password-keyboard');
const focused = () => dom.document.activeElement as unknown as HTMLElement | null;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const settle = () => sleep(10);

async function until(cond: () => boolean, what: string, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(5);
  }
}

/** A pointer tap: a pointerdown, then a click with `detail` 1. */
function tap(el: HTMLElement): void {
  el.dispatchEvent(new dom.PointerEvent('pointerdown', { bubbles: true, isPrimary: true, pointerId: 1 }) as unknown as Event);
  el.dispatchEvent(new dom.MouseEvent('click', { bubbles: true, cancelable: true, composed: true, detail: 1 }) as unknown as Event);
}

/** Type on the virtual keyboard, as AuraKeyboard does: a keydown and a keyup per key. */
/**
 * A tap on a virtual key: in a browser it gives the page a live user activation (what the dialog's own key path,
 * lib/keyboard/dialogKeys.ts, requires); happy-dom has none, so the tap sets it for its own duration.
 */
async function tapping<T>(fn: () => Promise<T>): Promise<T> {
  const nav = dom.navigator as unknown as Record<string, unknown>;
  const had = Object.getOwnPropertyDescriptor(nav, 'userActivation');
  Object.defineProperty(nav, 'userActivation', { value: { isActive: true, hasBeenActive: true }, configurable: true });
  try { return await fn(); } finally {
    if (had) Object.defineProperty(nav, 'userActivation', had); else delete nav['userActivation'];
  }
}

async function vtype(text: string): Promise<boolean[]> {
  const sent: boolean[] = [];
  for (const ch of text) {
    const spec = keyForChar(ch);
    sent.push(await tapping(() => im.send({ action: 'keydown', ...spec })));
    await tapping(() => im.send({ action: 'keyup', ...spec }));
    await settle();
  }
  return sent;
}
async function vkey(token: string): Promise<boolean> {
  const ok = await tapping(() => im.press(KEYS[token]!));
  await settle();
  return ok;
}

let n = 0;
function approval(over: Record<string, unknown> = {}): View {
  const id = `apr_${String(++n).padStart(22, 'K')}`;
  const view: View = {
    id, action: 'apps.install', level: 'session', state: 'pending', expiresAt: Date.now() + 60_000,
    display: { title: 'INSTALL AN APP', details: ['com.example.notes'], requestedBy: 'Terminal agent' },
    appId: null, blockable: null, ...over,
  };
  views.set(id, view);
  return view;
}
async function serve(...list: View[]): Promise<number> {
  await until(() => !!release, 'poll waiting');
  const r = release!;
  release = null;
  r(list);
  await until(() => dlg.open, 'dialog open');
  return Date.now();
}
const guardsOver = (since: number) => sleep(Math.max(0, since + KEYBOARD_GUARD_MS + 60 - Date.now()));
/** Deny with a tap (repeated until the guards let it through). */
async function deny(): Promise<void> {
  const end = Date.now() + KEYBOARD_GUARD_MS + 1000;
  while (dlg.open && Date.now() < end) { tap($('aura-owner-password-cancel')); await sleep(50); }
  await until(() => !dlg.open, 'dialog closed');
  await settle();
}

const SETTINGS_ORIGIN = 'https://settings0a1b2c3d--aura-shell.test';
const settingsPosts: unknown[] = [];
const settingsWindow = { postMessage: (m: unknown) => settingsPosts.push(m), parent: dom, closed: false };
{
  const slot = dom.document.createElement('div');
  slot.className = 'app-slot';
  const f = dom.document.createElement('iframe');
  Object.assign(f.dataset, { auraHostFrame: '1', auraAppId: 'com.aura.settings', auraFrameOrigin: SETTINGS_ORIGIN, auraSystemApp: '1' });
  Object.defineProperty(f, 'contentWindow', { value: settingsWindow });
  slot.appendChild(f);
  dom.document.body.appendChild(slot);
}
function gesture(active: boolean | undefined): void {
  if (active === undefined) { delete (dom.navigator as unknown as Record<string, unknown>)['userActivation']; return; }
  Object.defineProperty(dom.navigator, 'userActivation', { value: { isActive: active, hasBeenActive: active }, configurable: true });
}
function fromSettings(data: Record<string, unknown>): void {
  dom.dispatchEvent(new dom.MessageEvent('message', { data, origin: SETTINGS_ORIGIN, source: settingsWindow as never }));
}

// ── tests ────────────────────────────────────────────────────────────────

test('markup: the dialog is a keyboard host; the ⌨ button is the Dock\'s, at its place (viewport bottom-right), in the dialog, not a Tab stop', () => {
  assert.equal(dlg.matches(HOST_SELECTOR), true);
  assert.equal(toggle.matches(TOGGLE_SELECTOR), true);
  assert.equal(toggle.parentElement, dlg, 'a child of the dialog (top layer, under its guards), outside the form');
  assert.equal(toggle.classList.contains('dock-kb-btn'), true, 'the Dock button\'s own style');
  assert.match(astro, /#aura-owner-password-keyboard \{[^}]*position: fixed;[^}]*right: 16px;[^}]*bottom: calc\(\(var\(--aura-dock-height\) - 44px\) \/ 2\)/, 'where the Dock has it');
  assert.equal(toggle.getAttribute('type'), 'button', 'never a submit');
  assert.equal(toggle.getAttribute('aria-label'), 'On-screen keyboard');
  assert.match(astro, /#aura-owner-password \{[^}]*inset: 0 0 var\(--aura-dock-height\)/, 'the dialog leaves the button\'s strip free');
  assert.match(astro, /#aura-owner-password\[data-keyboard-open\] \{[^}]*bottom: calc\(var\(--aura-vkb-height, 0px\) \+ var\(--aura-dock-height\)/, 'the dialog makes room above the keyboard');
  assert.match(overlay, /\.aura-vkb\[data-host="dialog"\] \{[^}]*bottom: calc\(var\(--aura-dock-height\)/, 'the hosted keyboard sits above the strip');
});

test('every approval kind and the password dialogs show the button', async () => {
  const kinds = [
    approval(),
    approval({ level: 'fresh', freshVia: 'password' }),
    approval({ action: 'credential.store', display: { title: 'STORE A SECRET', details: [], requestedBy: 'Notes' } }),
    approval({ action: 'interface.grant', class: 'deferrable', display: { title: 'GRANT AN INTERFACE', details: [], requestedBy: 'ChatGPT', choices: { items: [{ id: 'search', label: 'search' }], expiry: { options: ['1h', 'never'], default: '1h' } } } }),
    approval({ class: 'forced' }),
    approval({ class: 'deferrable' }),
  ];
  for (const v of kinds) {
    await serve(v);
    assert.equal(toggle.closest('[hidden]'), null, `${String(v['action'])}/${String(v['level'])}/${String(v['class'])}: the button shows`);
    await deny();
  }
  for (const [type, extra] of [['aura.account.password.request', {}], ['aura.account.policy.request', { policy: { minLength: 12, requiredClasses: 0, differFromUsername: false } }]] as const) {
    gesture(true);
    fromSettings({ type, requestId: `k-${type}`, ...extra });
    await until(() => dlg.open, 'dialog open');
    assert.equal(toggle.closest('[hidden]'), null, `${type}: the button shows`);
    $('aura-owner-password-cancel').click();
    await until(() => !dlg.open, 'closed');
    gesture(undefined);
  }
});

test('the button works at once, inside the guards (owner, 2026-12-28): the keyboard opens INSIDE the dialog, on its field, confined to it', async () => {
  const at = await serve(approval({ level: 'fresh', freshVia: 'password' }));
  assert.equal(dlg.hasAttribute('data-guarded'), true);
  tap(toggle);
  await settle();
  assert.equal(kbOpen, true);
  assert.equal(kb.parentElement, dlg, 'the keyboard is inside the modal dialog (the top layer)');
  assert.equal(kb.dataset['host'], 'dialog');
  assert.equal(dlg.hasAttribute('data-keyboard-open'), true);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(im.getScope(), dlg, 'input is scoped to the dialog');
  assert.equal(focused()?.id, current.id, 'the dialog\'s field has the focus');
  // The keyboard's own buttons are no Tab stops of the dialog.
  for (let i = 0; i < 10; i++) dom.document.activeElement!.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
  await sleep(Math.max(0, at + KEYBOARD_GUARD_MS + 60 - Date.now()));
  for (let i = 0; i < 12; i++) {
    dom.document.activeElement!.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    assert.equal(!!focused()?.closest('#virtual-keyboard'), false, 'Tab never lands on a key');
    assert.notEqual(focused(), toggle, 'nor on the ⌨ button');
  }
  current.focus();
  tap(toggle);
  await settle();
  assert.equal(kbOpen, false, 'the button closes it again');
  assert.notEqual(kb.parentElement, dlg, 'back in its place');
  assert.equal(im.getScope(), null);
  await deny();
});

test('virtual keys count as keyboard input: for 3 s no deciding key (Enter, Esc), typing works at once (owner, 2026-12-23), into the focused field only', async () => {
  framePosts.splice(0);
  decisions.splice(0);
  const v = approval({ level: 'fresh', freshVia: 'password' });
  const at = await serve(v);
  tap(toggle);
  await settle();
  assert.equal(dlg.hasAttribute('data-guarded'), true, 'inside the keyboard guard');
  assert.deepEqual(await vtype('ab'), [true, true], 'typed at once');
  assert.equal(current.value, 'ab');
  for (const k of ['{enter}', '{escape}']) assert.equal(await vkey(k), false, `${k} dropped`);
  assert.equal(dlg.open, true, 'nothing answered the request');
  assert.equal(decisions.length, 0);
  current.value = '';
  await guardsOver(at);
  assert.deepEqual(await vtype('s3cr3t'), [true, true, true, true, true, true]);
  assert.equal(current.value, 's3cr3t', 'typed into the password field');
  await vkey('{bksp}');
  assert.equal(current.value, 's3cr3', 'Backspace edits it');
  // An app frame the user used last, and a window the keyboard was pinned to: never a target here.
  frame.dispatchEvent(new dom.FocusEvent('focusin', { bubbles: true }));
  im.setTargetActivity('v1');
  current.focus();
  assert.equal(im.resolveTarget()?.kind, 'shell');
  await vtype('t');
  assert.equal(current.value, 's3cr3t');
  im.setTargetActivity(null);
  assert.deepEqual(framePosts.filter((m) => (m as { type?: string })?.type === 'aura.key.synthetic'), [], 'no key went to an app frame');
  // Enter after the guard is the dialog's primary action, as a real key: Approve with the password typed.
  await vkey('{enter}');
  await until(() => !dlg.open, 'approved');
  assert.equal(decisions[0]?.decision, 'approve');
  assert.equal(decisions[0]?.body['password'], 's3cr3t');
  await settle();
  assert.equal(kbOpen, false, 'the keyboard opened for the dialog closes with it');
  assert.equal(kb.parentElement, dom.document.body, 'and goes back to the page');
  assert.equal(im.getScope(), null);
});

test('a secret (credential.store) and the feedback box: focus moves between the dialog\'s fields; no key echo on a password field', async () => {
  decisions.splice(0);
  const v = approval({ action: 'credential.store', display: { title: 'STORE A SECRET', details: [], requestedBy: 'Notes' } });
  const at = await serve(v);
  secret.focus();
  tap(toggle);
  await settle();
  assert.equal(focused()?.id, secret.id, 'the focused field stays the target');
  assert.equal(kb.hasAttribute('data-secret'), true, 'a password field: no pressed-key highlight');
  assert.match(overlay, /\.aura-vkb\[data-secret\][^{]*hg-activeButton[\s\S]*?\{[^}]*box-shadow: none/, 'the highlight is neutral there');
  await guardsOver(at);
  await vtype('tok');
  assert.equal(secret.value, 'tok');
  feedback.focus();
  await settle();
  assert.equal(kb.hasAttribute('data-secret'), false, 'the feedback box is not secret');
  await vtype('no');
  assert.equal(feedback.value, 'no');
  assert.equal(secret.value, 'tok');
  await deny();
  assert.equal(decisions[0]?.decision, 'deny');
  assert.equal(decisions[0]?.body['secret'], undefined, 'a deny carries no secret');
});

test('D17: in a dialog the virtual keyboard types only through the dialog\'s own path, and only on a live tap', async () => {
  decisions.splice(0);
  const selfPosts: unknown[] = [];
  const spy = (ev: MessageEvent) => { if ((ev.data as { type?: string })?.type === 'aura.key.synthetic') selfPosts.push(ev.data); };
  dom.addEventListener('message', spy as never);
  try {
    const at = await serve(approval({ level: 'fresh', freshVia: 'password' }));
      tap(toggle);
    await settle();
    await guardsOver(at);
    current.focus();
    // No live user activation: a scripted send is not a tap, the dialog takes nothing.
    const spec = keyForChar('z');
    assert.equal(await im.send({ action: 'keydown', ...spec }), false, 'no gesture, no key');
    await im.send({ action: 'keyup', ...spec });
    assert.equal(current.value, '');
    await vtype('ok');
    assert.equal(current.value, 'ok', 'a tap types');
    assert.deepEqual(selfPosts, [], 'never through the aura.key.synthetic receiver');
    await deny();
  } finally {
    dom.removeEventListener('message', spy as never);
  }
});

test('a guarded password dialog (no gesture): the same guards for virtual keys', async () => {
  gesture(undefined);
  settingsPosts.splice(0);
  fromSettings({ type: 'aura.account.password.request', requestId: 'kg1' });
  await until(() => dlg.open, 'dialog open');
  const at = Date.now();
  assert.equal(dlg.hasAttribute('data-guarded'), true);
  tap(toggle);
  await settle();
  assert.equal(kbOpen, true, 'opens at once');
  assert.equal(await vkey('{escape}'), false);
  assert.equal(await vkey('{enter}'), false);
  await vtype('x');
  assert.equal(current.value, 'x', 'typing works at once (owner, 2026-12-23)');
  assert.equal(dlg.open, true);
  current.value = '';
  await guardsOver(at);
  await vtype('old');
  assert.equal(current.value, 'old');
  $('aura-owner-password-cancel').click();
  await until(() => !dlg.open, 'closed');
  await settle();
  assert.equal(kbOpen, false);
});

test('human-initiated Settings dialog: unguarded, the button and the keys work at once', async () => {
  gesture(true);
  authPosts.splice(0);
  try {
    fromSettings({ type: 'aura.account.password.request', requestId: 'kh1' });
    await until(() => dlg.open, 'dialog open');
    assert.equal(dlg.hasAttribute('data-guarded'), false);
    tap(toggle);
    await settle();
    assert.equal(kbOpen, true, 'opens right away');
    assert.equal(focused()?.id, current.id);
    await vtype('oldpass1');
    assert.equal(current.value, 'oldpass1', 'types right away');
    next.focus();
    await vtype('newpass12');
    $<HTMLInputElement>('aura-owner-password-confirm').focus();
    await vtype('newpass12');
    await vkey('{enter}');
    await until(() => !dlg.open, 'changed');
    assert.deepEqual(authPosts[0], { url: '/api/auth/password', body: { current: 'oldpass1', next: 'newpass12' } });
    await settle();
    assert.equal(kbOpen, false);
  } finally { gesture(undefined); }
});

test('a keyboard open before the dialog moves in while it is up, then back out still open; keys never leave the dialog meanwhile', async () => {
  framePosts.splice(0);
  setOpen(true);
  assert.equal(kb.parentElement, dom.document.body);
  im.setTargetActivity('v1');
  assert.equal(im.resolveTarget()?.kind, 'iframe', 'outside dialogs it types into the (pinned) app, as before');
  const at = await serve(approval());
  await settle();
  assert.equal(kb.parentElement, dlg, 'moved into the open dialog');
  assert.equal(im.resolveTarget(), null, 'no field focused: nothing, never the app');
  await guardsOver(at);
  assert.equal(await vkey('{enter}'), false, 'dropped, not sent to the app');
  assert.deepEqual(framePosts, []);
  await deny();
  assert.equal(kbOpen, true, 'it was not opened for the dialog: still open');
  assert.equal(kb.parentElement, dom.document.body);
  assert.equal(im.getScope(), null);
  assert.equal(im.resolveTarget()?.kind, 'iframe', 'and types into the app again');
  im.setTargetActivity(null);
  setOpen(false);
});

test('a keyboard open for an app: a key tapped as the dialog comes up lands in none of its fields, though showModal() focused one', async () => {
  // A browser's showModal() focuses the first field before the dialog takes the focus; happy-dom's does not.
  const real = dlg.showModal.bind(dlg);
  dlg.showModal = () => { real(); current.focus(); };
  try {
    setOpen(true);
    decisions.splice(0);
    const at = await serve(approval({ level: 'fresh', freshVia: 'password' }));
    await settle();
    assert.equal(focused()?.id, dlg.id);
    assert.equal(im.resolveTarget() === null, true, 'no field the owner chose');
    assert.deepEqual(await vtype('q'), [false]);
    assert.equal(current.value, '');
    assert.equal(focused()?.id, dlg.id, 'and the focus stays');
    // The owner taps the field: it types at once.
    current.focus();
    await vtype('ok');
    assert.equal(current.value, 'ok');
    // Enter and Esc held on it across the guards' end decide nothing.
    const held = (token: string) => tapping(() => im.send({ action: 'keydown', ...KEYS[token]!, repeat: true }));
    assert.equal(await held('{enter}'), false);
    await guardsOver(at);
    assert.equal(await held('{enter}'), false);
    assert.equal(await held('{escape}'), false);
    await settle();
    assert.equal(decisions.length, 0);
    assert.equal(dlg.open, true);
    await vkey('{enter}');
    await until(() => !dlg.open, 'a fresh Enter approves');
    assert.equal(decisions[0]?.decision, 'approve');
  } finally {
    dlg.showModal = real;
    setOpen(false);
  }
});

test('KeyboardOverlay: hosted in dialogs; agents\' sendKey and apps\' keyboard.open are refused while one is open', () => {
  assert.match(overlay, /initDialogHost\(/);
  // One guard: lib/shellDialog.ts (the L5 sendKey hotfix), never a second check of the keyboard's own.
  assert.match(overlay, /registerUiCommand\('sendKey'[^]*?refuseDuringShellDialog\('sendKey'\)/, 'sendKey refused');
  for (const cmd of ['openKeyboard', 'closeKeyboard']) assert.match(overlay, new RegExp(`refuseDuringShellDialog\\('${cmd}'\\)`), `${cmd} refused`);
  assert.match(overlay, /aura\.keyboard\.close'\]?[^]*?if \(openShellDialog\(\)\) return;/, 'an app cannot open or close it over a dialog');
  assert.doesNotMatch(overlay, /dialogs\.openDialog\(\)/, 'no second dialog guard');
  assert.match(overlay, /\.aura-vkb\[data-host="dialog"\] \{/, 'its own place in the dialog');
});

test('nothing typed was logged', () => {
  for (const s of ['s3cr3t', 'tok', 'oldpass1', 'newpass12']) assert.equal(logged.some((l) => l.includes(s)), false, `${s} not logged`);
});
