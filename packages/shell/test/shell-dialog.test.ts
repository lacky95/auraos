/**
 * The generic shell dialog (lib/presentation/shellDialog.ts, owner
 * 2026-12-23) in happy-dom: centring over the global reset, role and
 * aria-modal, the queue, waiting behind the owner dialog and the lock screen,
 * stepping aside on lock and coming back on unlock, the Tab trap, the arrows,
 * Enter, Esc, only the owner's own keys, the closedByUs pattern, focus
 * restore and the optional guards. Then its dialogs: the terminal share
 * (hidden while locked, back after unlock, synthetic keys answer nothing,
 * centred) and the last window (waits behind the lock).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dom } from './dom.ts';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const share = read('../src/components/shell/TerminalShareDialog.astro');
const last = read('../src/components/shell/LastWindowDialog.astro');
const markupOf = (astro: string) => astro.match(/<dialog[\s\S]*?<\/dialog>/)![0];
const stylesOf = (astro: string) => astro.match(/<style is:global>([\s\S]*?)<\/style>/)![1]!;
const reset = read('../src/styles/global.css').replace(/@import[^;]+;/g, '');

dom.happyDOM.setURL('https://aura-shell.test/');
Object.defineProperty(globalThis, 'location', { get: () => dom.location, configurable: true });
const doc = dom.document;
doc.head.innerHTML = `<style>${reset}</style><style>${stylesOf(share)}</style><style>${stylesOf(last)}</style>`;
doc.body.innerHTML = '<button id="outside">outside</button>'
  + '<div id="lockscreen" aria-hidden="true"></div>'
  + '<dialog id="aura-owner-password"><button id="owner-deny">DENY</button></dialog>'
  + '<dialog id="generic" aria-labelledby="generic-title"><div id="generic-title">GENERIC</div>'
  + '<input id="g-field"><input id="g-check" type="checkbox"><button id="g-no" type="button">NO</button><button id="g-yes" type="button">YES</button></dialog>'
  + markupOf(share) + markupOf(last);

// ── the server, in memory ──────────────────────────────────────────────────

const shares: Array<Record<string, unknown>> = [];
const json = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status, headers: { 'Content-Type': 'application/json' } });
globalThis.fetch = (async (input: unknown, init?: { method?: string; body?: string }) => {
  const url = new URL(String(input), 'https://aura-shell.test');
  if (url.pathname === '/api/terminal/share') {
    const body = JSON.parse(init?.body ?? '{}') as Record<string, unknown>;
    if (body['check']) return json({ eligible: true });
    shares.push(body);
    return json({ ok: true });
  }
  if (url.pathname === '/api/kv/os/lastWindow') return json({ error: 'No value' }, 404);
  return json({ error: 'not-found' }, 404);
}) as typeof fetch;

const { createShellDialog, decisiveKey, focusables, cycleFocus } = await import('../src/lib/presentation/shellDialog.ts');
const { isBlocked } = await import('../src/lib/presentation/arbiter.ts');
const { initTerminalShareDialog } = await import('../src/lib/terminalShareDialog.ts');
const { afterUserClose } = await import('../src/lib/lastWindowDialog.ts');
initTerminalShareDialog();

const $ = <T extends HTMLElement = HTMLElement>(id: string) => doc.getElementById(id) as unknown as T;
const focused = () => doc.activeElement as unknown as HTMLElement | null;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Wait until the guards of `dlg` are over (its `data-guarded` goes). */
const guardsOver = (dlg: HTMLElement) => until(() => !dlg.hasAttribute('data-guarded'), 'the guards end', 4000);
async function until(cond: () => boolean, what: string, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(5);
  }
}
const setLock = async (on: boolean) => { $('lockscreen').setAttribute('aria-hidden', on ? 'false' : 'true'); await sleep(0); };

/** A key on the focused element; the owner's own (`isTrusted`) unless `trusted: false`. True when the dialog took it. */
function key(k: string, opts: { shiftKey?: boolean; repeat?: boolean; trusted?: boolean; type?: string } = {}): boolean {
  const { trusted = true, type = 'keydown', ...rest } = opts;
  const target = (doc.activeElement ?? doc.body) as unknown as EventTarget;
  const ev = new dom.KeyboardEvent(type, { key: k, bubbles: true, cancelable: true, ...rest });
  if (trusted) Object.defineProperty(ev, 'isTrusted', { value: true });
  target.dispatchEvent(ev as unknown as Event);
  return ev.defaultPrevented;
}
/** A press of the primary pointer, and its release (the click alone). */
function pointerDown(el: HTMLElement): void {
  el.dispatchEvent(new dom.PointerEvent('pointerdown', { bubbles: true, isPrimary: true, pointerId: 1 }) as unknown as Event);
}
function tap(el: HTMLElement): boolean { pointerDown(el); return letGo(el); }
function letGo(el: HTMLElement): boolean {
  const ev = new dom.MouseEvent('click', { bubbles: true, cancelable: true, composed: true, detail: 1 });
  el.dispatchEvent(ev as unknown as Event);
  return ev.defaultPrevented;
}

// ── the generic controller ────────────────────────────────────────────────

const gdlg = $<HTMLDialogElement>('generic');
const field = $<HTMLInputElement>('g-field');
const check = $<HTMLInputElement>('g-check');
const no = $<HTMLButtonElement>('g-no');
const yes = $<HTMLButtonElement>('g-yes');
const presented: string[] = [];
let primaries = 0;
const generic = createShellDialog<string, string>({
  id: 'generic',
  dialog: () => gdlg,
  present: (q) => { presented.push(q); },
  answers: () => [no, yes],
  initialFocus: () => no,
  cancel: () => 'cancel',
  primary: () => { primaries++; },
});
no.addEventListener('click', () => generic.answer('no'));
yes.addEventListener('click', () => generic.answer('yes'));

test('helpers: decisiveKey holds only deciding keys; the trap cycles and wraps; focusables skips hidden and disabled', () => {
  assert.equal(decisiveKey('Enter', yes), true);
  assert.equal(decisiveKey('Enter', doc.createElement('textarea') as unknown as Element), false, 'a new line in a text box');
  assert.equal(decisiveKey(' ', yes), true);
  assert.equal(decisiveKey(' ', field), false, 'typing a space');
  assert.equal(decisiveKey('Escape', field), true);
  assert.equal(decisiveKey('Tab', yes), false);
  assert.equal(decisiveKey('ArrowLeft', yes), false);
  yes.disabled = true;
  assert.deepEqual(focusables(gdlg).map((e) => e.id), ['g-field', 'g-check', 'g-no']);
  yes.disabled = false;
  const list = focusables(gdlg);
  cycleFocus(list, null, true);
  assert.equal(focused(), yes, 'from outside, Shift+Tab goes to the last');
  cycleFocus(list, yes, false);
  assert.equal(focused(), field, 'wraps');
});

test('generic: shown centred over the reset as a labelled modal, focus on the safe answer; Esc is the cancel; focus comes back', async () => {
  $('outside').focus();
  const a = generic.ask('q1');
  assert.equal(gdlg.open, true);
  assert.deepEqual(presented, ['q1']);
  assert.equal(gdlg.getAttribute('role'), 'dialog');
  assert.equal(gdlg.getAttribute('aria-modal'), 'true');
  assert.equal(gdlg.hasAttribute('data-aura-shell-dialog'), true);
  const cs = dom.getComputedStyle(gdlg as never);
  assert.equal(cs.position, 'fixed');
  for (const side of ['top', 'right', 'bottom', 'left'] as const) assert.equal(cs.getPropertyValue(`margin-${side}`), 'auto', `margin-${side} wins over the reset`);
  assert.equal(focused(), no);
  assert.equal(isBlocked('app'), true, 'an open shell dialog is a system surface in the arbiter');
  assert.equal(key('Escape'), true);
  assert.equal(await a, 'cancel');
  assert.equal(gdlg.open, false);
  assert.equal(focused()?.id, 'outside', 'focus back where it was');
});

test('generic: Tab cycles inside only; arrows move between the answers, no wrap; Enter clicks, toggles, or is the primary in a field', async () => {
  const a = generic.ask('q2');
  assert.equal(key('Tab'), true); assert.equal(focused(), yes);
  assert.equal(key('Tab'), true); assert.equal(focused(), field, 'wraps around');
  assert.equal(key('Tab', { shiftKey: true }), true); assert.equal(focused(), yes);
  assert.equal(key('ArrowLeft'), true); assert.equal(focused(), no);
  assert.equal(key('ArrowLeft'), true); assert.equal(focused(), no, 'no wrap');
  field.focus();
  assert.equal(key('ArrowLeft'), false, 'arrows in a field are the field\'s');
  assert.equal(key('Enter'), true);
  assert.equal(primaries, 1);
  check.focus();
  assert.equal(key('Enter'), true);
  assert.equal(check.checked, true);
  yes.focus();
  assert.equal(key('Enter', { repeat: true }), true);
  assert.equal(gdlg.open, true, 'a held Enter answers nothing');
  assert.equal(key('Enter'), true);
  assert.equal(await a, 'yes');
});

test('generic: synthetic keys (isTrusted false) neither move the focus nor answer', async () => {
  const a = generic.ask('q3');
  assert.equal(key('Tab', { trusted: false }), true, 'swallowed');
  assert.equal(focused(), no, 'the focus did not move');
  yes.focus();
  assert.equal(key('Enter', { trusted: false }), true);
  assert.equal(key('Escape', { trusted: false }), true);
  assert.equal(gdlg.open, true, 'nothing answered');
  assert.equal(key('Escape'), true);
  assert.equal(await a, 'cancel');
});

test('generic: one question at a time, in order; a close the browser does on its own is the cancel', async () => {
  const a = generic.ask('q4');
  const b = generic.ask('q5');
  assert.equal(generic.pending(), 2);
  assert.equal(generic.current(), 'q4');
  gdlg.close();
  assert.equal(await a, 'cancel');
  assert.equal(generic.current(), 'q5');
  assert.equal(gdlg.open, true, 'the next one shows');
  yes.click();
  assert.equal(await b, 'yes');
  assert.equal(generic.pending(), 0);
});

test('mayCancel (owner, 2026-12-24): false holds the question on Esc, the close request and a foreign close; true lets the cancel through', async () => {
  doc.body.insertAdjacentHTML('beforeend', '<dialog id="held"><button id="h-no" type="button">NO</button><button id="h-yes" type="button">YES</button></dialog>');
  const hdlg = $<HTMLDialogElement>('held');
  let may: boolean | Promise<boolean> = false;
  let asked = 0;
  const held = createShellDialog<string, string>({
    id: 'held',
    dialog: () => hdlg,
    present: () => {},
    answers: () => [$('h-no'), $('h-yes')],
    cancel: () => 'cancel',
    mayCancel: () => { asked++; return may; },
  });
  let settled = false;
  const a = held.ask('wizard').then((v) => { settled = true; return v; });
  assert.equal(key('Escape'), true, 'Esc is still taken');
  await sleep(5);
  assert.equal(asked, 1);
  assert.equal(settled, false, 'kept on Esc');
  assert.equal(hdlg.open, true);
  hdlg.dispatchEvent(new dom.Event('cancel', { cancelable: true }) as unknown as Event);
  await sleep(5);
  assert.equal(asked, 2);
  assert.equal(settled, false, 'kept on the close request');
  hdlg.close();
  await until(() => asked === 3, 'asked on a foreign close');
  await until(() => hdlg.open, 'a foreign close is undone');
  assert.equal(settled, false);
  may = Promise.resolve(true);
  key('Escape');
  assert.equal(await a, 'cancel', 'a later yes lets the cancel through');
  assert.equal(hdlg.open, false);
  const b = held.ask('again');
  may = Promise.reject(new Error('boom'));
  key('Escape');
  await sleep(5);
  assert.equal(hdlg.open, true, 'a failing hook keeps the question');
  held.answer('yes');
  assert.equal(await b, 'yes');
});

test('generic: waits behind the owner dialog (security) and shows when it closes', async () => {
  const owner = $<HTMLDialogElement>('aura-owner-password');
  owner.showModal();
  $('owner-deny').focus();
  const a = generic.ask('q6');
  assert.equal(gdlg.open, false, 'never over the owner dialog');
  assert.equal(focused()?.id, 'owner-deny', 'and never takes its focus');
  owner.close();
  assert.equal(gdlg.open, true);
  assert.equal(focused(), no);
  no.click();
  assert.equal(await a, 'no');
});

test('generic: steps aside while locked with the question kept, and comes back on unlock; asked while locked it waits', async () => {
  const a = generic.ask('q7');
  await setLock(true);
  assert.equal(gdlg.open, false, 'not above the lock screen');
  assert.equal(generic.current(), 'q7', 'the question is kept');
  assert.equal(key('Escape'), false, 'a hidden dialog takes no keys');
  await setLock(false);
  assert.equal(gdlg.open, true, 'back after unlock');
  assert.equal(focused(), no);
  assert.equal(presented.filter((q) => q === 'q7').length, 1, 'presented once');
  no.click();
  assert.equal(await a, 'no');
  await setLock(true);
  const b = generic.ask('q8');
  assert.equal(gdlg.open, false);
  await setLock(false);
  assert.equal(gdlg.open, true);
  yes.click();
  assert.equal(await b, 'yes');
});

test('generic guards: no deciding key for keyboardMs (typing, Tab and arrows work), no tap for pointerMs', async () => {
  doc.body.insertAdjacentHTML('beforeend', '<dialog id="guarded"><input id="gd-field"><button id="gd-no" type="button">NO</button><button id="gd-yes" type="button">YES</button></dialog>');
  const dlg = $<HTMLDialogElement>('guarded');
  const gno = $<HTMLButtonElement>('gd-no');
  const gyes = $<HTMLButtonElement>('gd-yes');
  const g = createShellDialog<string, string>({
    id: 'guarded', dialog: () => dlg, present: () => {}, answers: () => [gno, gyes], cancel: () => 'cancel',
    guards: { keyboardMs: 400, pointerMs: 150 },
  });
  gyes.addEventListener('click', () => g.answer('yes'));
  const shownAt = Date.now();
  const a = g.ask('q');
  assert.equal(dlg.hasAttribute('data-guarded'), true);
  assert.equal(focused(), dlg, 'focus on the dialog itself by default');
  assert.equal(key('Escape'), true);
  assert.equal(dlg.open, true, 'Esc is held');
  assert.equal(key('Tab'), true);
  assert.equal(key('Tab'), true);
  assert.equal(focused(), gno, 'Tab works at once');
  assert.equal(key('ArrowRight'), true);
  assert.equal(focused(), gyes, 'the arrows too');
  assert.equal(key('Enter'), true);
  assert.equal(key(' ', { type: 'keyup' }), true, 'a button\'s Space keyup is held too');
  assert.equal(tap(gyes), true, 'a tap is held for pointerMs');
  assert.equal(dlg.open, true);
  await sleep(Math.max(0, shownAt + 200 - Date.now()));
  assert.equal(g.guards!.pointer(), false);
  assert.equal(g.guards!.keys(), true);
  gyes.click();
  assert.equal(dlg.open, true, 'a keyboard-made click (detail 0) waits for the keyboard guard');
  await sleep(Math.max(0, shownAt + 460 - Date.now()));
  assert.equal(dlg.hasAttribute('data-guarded'), false);
  assert.equal(key('Enter'), true);
  assert.equal(await a, 'yes');
});

test('generic guards, as the owner dialog has them: a close request or a foreign close inside them, a press begun before their end and a wall clock step decide nothing', async () => {
  doc.body.insertAdjacentHTML('beforeend', '<dialog id="guarded2" tabindex="-1"><button id="g2-help" type="button">HELP</button><button id="g2-no" type="button">NO</button><button id="g2-yes" type="button">YES</button></dialog>');
  const dlg = $<HTMLDialogElement>('guarded2');
  const [gno, gyes] = [$<HTMLButtonElement>('g2-no'), $<HTMLButtonElement>('g2-yes')];
  let helped = 0;
  $('g2-help').addEventListener('click', () => { helped++; });
  const g = createShellDialog<string, string>({
    id: 'guarded2', dialog: () => dlg, present: () => {}, answers: () => [gno, gyes], cancel: () => 'cancel',
    guards: { keyboardMs: 300, pointerMs: 300 },
  });
  gno.addEventListener('click', () => g.answer('no'));
  gyes.addEventListener('click', () => g.answer('yes'));
  const answers: string[] = [];
  const ask = () => { void g.ask('q').then((a) => answers.push(a)); };
  const undecided = async (what: string) => { await sleep(10); assert.deepEqual(answers, [], what); assert.equal(dlg.open, true, what); };
  const wall = Date.now.bind(Date);
  try {
    ask();
    Date.now = () => wall() + 5000;
    assert.equal(g.guarded(), true);
    for (const b of [gno, gyes]) assert.equal(b.getAttribute('aria-disabled'), 'true');
    assert.equal(tap($('g2-help')), false, 'a button that decides nothing works at once');
    assert.equal(helped, 1);
    dlg.dispatchEvent(new dom.Event('cancel', { cancelable: true }) as unknown as Event);
    await undecided('the close request');
    dlg.close();
    await undecided('a close the browser does on its own');
    assert.equal(focused(), dlg);
    assert.equal(tap(gyes), true);
    gyes.click();
    gyes.focus();
    key(' ');
    pointerDown(gyes);
    await undecided('tap, click and Space');
    Date.now = () => wall() - 3_600_000;
    await sleep(340);
  } finally { Date.now = wall; }
  assert.equal(dlg.hasAttribute('data-guarded'), false, 'over in time, whatever the wall clock did');
  assert.equal(g.guarded(), false);
  for (const b of [gno, gyes]) assert.equal(b.hasAttribute('aria-disabled'), false);
  assert.equal(key(' ', { type: 'keyup' }), true, 'the Space pressed before: its keyup makes no click');
  assert.equal(letGo(gyes), true, 'nor does the pointer pressed before');
  for (const k of ['Escape', 'Enter', ' ']) assert.equal(key(k, { repeat: true }), true, `a held ${k}`);
  await undecided('presses begun before the end');
  assert.equal(key(' '), false);
  assert.equal(key(' ', { type: 'keyup' }), false, 'a fresh Space is the browser\'s click');
  assert.equal(tap(gyes), false);
  await until(() => answers.length === 1, 'a fresh tap answers');
  ask();
  await guardsOver(dlg);
  dlg.close();
  await until(() => answers.length === 2, 'a foreign close after the guards is the cancel');
  assert.deepEqual(answers, ['yes', 'cancel']);
});

// ── terminal share (D25) ──────────────────────────────────────────────────

const APP_ORIGIN = 'https://notes1a2b3c4d--aura-shell.test';
const posts: Array<Record<string, unknown>> = [];
const appWindow = { postMessage: (m: Record<string, unknown>) => posts.push(m), parent: dom, closed: false };
{
  const slot = doc.createElement('div');
  slot.className = 'app-slot';
  const f = doc.createElement('iframe');
  Object.assign(f.dataset, { auraHostFrame: '1', auraAppId: 'com.example.notes', auraFrameOrigin: APP_ORIGIN });
  Object.defineProperty(f, 'contentWindow', { value: appWindow });
  slot.appendChild(f);
  doc.body.appendChild(slot);
}
let req = 0;
function askShare(): string {
  const requestId = `r${++req}`;
  dom.dispatchEvent(new dom.MessageEvent('message', {
    data: { type: 'aura.terminal.share.request', requestId, sessionId: 'sess-1' }, origin: APP_ORIGIN, source: appWindow as never,
  }));
  return requestId;
}
const resultOf = (id: string) => posts.find((p) => p['requestId'] === id);
const sdlg = $<HTMLDialogElement>('aura-terminal-share');
const allow = $<HTMLButtonElement>('aura-terminal-share-allow');
const cancelBtn = $<HTMLButtonElement>('aura-terminal-share-cancel');

test('terminal share: centred labelled modal, the app from its frame; synthetic keys answer nothing; Esc declines', async () => {
  const id = askShare();
  await until(() => sdlg.open, 'share dialog open');
  assert.equal($('aura-terminal-share-app').textContent, 'com.example.notes');
  assert.equal(sdlg.getAttribute('role'), 'dialog');
  assert.equal(sdlg.getAttribute('aria-modal'), 'true');
  const cs = dom.getComputedStyle(sdlg as never);
  assert.equal(cs.position, 'fixed', 'no longer pinned to the top left');
  for (const side of ['top', 'right', 'bottom', 'left'] as const) assert.equal(cs.getPropertyValue(`margin-${side}`), 'auto');
  assert.equal(focused(), sdlg, 'the dialog itself, no button');
  await guardsOver(sdlg);
  assert.equal(focused(), sdlg, 'the end of the guards moves no focus');
  allow.focus();
  assert.equal(key('Enter', { trusted: false }), true, 'an agent\'s Enter is swallowed');
  assert.equal(key('ArrowLeft', { trusted: false }), true);
  assert.equal(focused(), allow);
  assert.equal(sdlg.open, true);
  assert.deepEqual(shares, []);
  assert.equal(key('ArrowLeft'), true);
  assert.equal(focused(), cancelBtn);
  assert.equal(key('Escape'), true);
  await until(() => !!resultOf(id), 'answered');
  assert.deepEqual({ ok: resultOf(id)!['ok'], reason: resultOf(id)!['reason'] }, { ok: false, reason: 'declined' });
  assert.equal(sdlg.open, false);
});

test('terminal share: for 3 s nothing answers it, by key, tap, submit or close; then a fresh press does (owner, 2026-12-28)', async () => {
  const id = askShare();
  await until(() => sdlg.open, 'share dialog open');
  const at = performance.now();
  key('Enter'); // a key in flight as it opens
  key(' ');
  for (const ms of [0, 1050, 2700]) {
    await sleep(Math.max(0, at + ms - performance.now()));
    for (const b of [allow, cancelBtn]) {
      assert.equal(b.getAttribute('aria-disabled'), 'true', `${b.id} looks inactive at ${ms} ms`);
      tap(b);
      b.click();
      b.focus();
      assert.equal(focused(), b, 'the focus moves at once');
      for (const k of ['Enter', ' ', 'Escape']) { assert.equal(key(k), true); key(k, { type: 'keyup' }); }
    }
    $('aura-terminal-share-form').dispatchEvent(new dom.Event('submit', { bubbles: true, cancelable: true }) as unknown as Event);
    sdlg.dispatchEvent(new dom.Event('cancel', { cancelable: true }) as unknown as Event);
    sdlg.close();
    await sleep(20);
    assert.equal(sdlg.open, true, `still asked at ${ms} ms`);
    assert.equal(resultOf(id), undefined);
    assert.deepEqual(shares, []);
  }
  await guardsOver(sdlg);
  assert.ok(performance.now() - at >= 2980, 'not early');
  for (const b of [allow, cancelBtn]) assert.equal(b.hasAttribute('aria-disabled'), false);
  tap(allow);
  await until(() => !!resultOf(id), 'granted');
  assert.equal(resultOf(id)!['ok'], true);
  assert.equal(shares.splice(0).length, 1);
});

test('terminal share: hidden while the screen is locked, back after unlock with the same request; SHOW IT grants', async () => {
  const id = askShare();
  await until(() => sdlg.open, 'share dialog open');
  await setLock(true);
  assert.equal(sdlg.open, false, 'never above the lock screen');
  assert.equal(resultOf(id), undefined, 'the request is still open');
  const busy = askShare();
  await until(() => !!resultOf(busy), 'second answered');
  assert.equal(resultOf(busy)!['reason'], 'busy', 'one at a time, as before');
  await setLock(false);
  assert.equal(sdlg.open, true, 'back after unlock');
  assert.equal($('aura-terminal-share-session').textContent, 'sess-1');
  allow.focus();
  assert.equal(key('Enter'), true);
  await sleep(10);
  assert.deepEqual(shares, [], 'the guards start again after the unlock');
  await guardsOver(sdlg);
  assert.equal(key('Enter'), true);
  await until(() => !!resultOf(id), 'granted');
  assert.equal(resultOf(id)!['ok'], true);
  assert.deepEqual(shares, [{ appId: 'com.example.notes', sessionId: 'sess-1' }]);
});

test('terminal share asked while locked waits for the unlock', async () => {
  await setLock(true);
  const id = askShare();
  await sleep(20);
  assert.equal(sdlg.open, false);
  await setLock(false);
  await until(() => sdlg.open, 'shown after unlock');
  await guardsOver(sdlg);
  cancelBtn.click();
  await until(() => !!resultOf(id), 'declined');
  assert.equal(resultOf(id)!['ok'], false);
});

// ── last window (D101) ────────────────────────────────────────────────────

test('last window waits behind the lock screen and asks after unlock', async () => {
  const ldlg = $<HTMLDialogElement>('aura-last-window');
  await setLock(true);
  const done = afterUserClose({
    close: { closed: true, activityId: 'io.bg.app-1#a1', parentInstanceId: 'io.bg.app-1', appId: 'io.bg.app', lastOfInstance: true, instanceStopped: false, instanceRunning: true } as never,
    manifest: { name: 'Background App', componentType: 'activity', backgroundService: true } as never,
  });
  await sleep(30);
  assert.equal(ldlg.open, false, 'not over the lock screen');
  await setLock(false);
  await until(() => ldlg.open, 'asked after unlock');
  assert.equal(focused()?.id, 'aura-last-window-keep');
  assert.equal(key('Escape'), true);
  assert.equal(await done, 'kept');
});
