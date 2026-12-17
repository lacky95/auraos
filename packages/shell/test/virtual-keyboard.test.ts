/**
 * Virtual keyboard: the synthetic-key receiver (lib/keyboard/receiverScript.ts)
 * and the layout helpers. Runs the receiver in happy-dom and drives it with
 * `aura.key.synthetic` messages, the way the shell does.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';
import { SYNTHETIC_RECEIVER_JS } from '../src/lib/keyboard/receiverScript.ts';
import { NATIVE_KEYBOARD_JS } from '../src/lib/keyboard/nativeKeyboardScript.ts';
import { shellFieldFocused } from '../src/lib/keyboard/shellField.ts';
import { readFileSync } from 'node:fs';
import { parseCombo, keyForChar, layoutById, displayFor, LAYOUTS } from '../src/components/shell/keyboard/layouts.ts';

function setup(html: string) {
  const win = new Window({ url: 'http://localhost/' });
  win.document.body.innerHTML = html;
  win.eval(SYNTHETIC_RECEIVER_JS);
  // happy-dom: the page's own `window` (what the receiver compares against) is
  // not the host-side Window object, so post with the in-page one.
  const self = win.eval('window') as unknown;
  const send = async (msg: Record<string, unknown>, source: unknown = self) => {
    const ev = new win.MessageEvent('message', { data: { type: 'aura.key.synthetic', ...msg }, source: source as never });
    win.dispatchEvent(ev);
    await new Promise((r) => setTimeout(r, 0));
  };
  const tap = async (key: string, code = '', extra: Record<string, unknown> = {}) => {
    await send({ action: 'keydown', key, code, ...extra });
    await send({ action: 'keyup', key, code, ...extra });
  };
  return { win, doc: win.document, send, tap };
}

test('types printable characters into a focused input', async () => {
  const { doc, tap } = setup('<input id="i" type="text">');
  const i = doc.getElementById('i') as unknown as HTMLInputElement;
  i.focus();
  let inputs = 0;
  i.addEventListener('input', () => inputs++);
  await tap('h', 'KeyH');
  await tap('i', 'KeyI');
  assert.equal(i.value, 'hi');
  assert.equal(inputs, 2);
});

test('Backspace, arrows and Home/End edit the field', async () => {
  const { doc, tap } = setup('<input id="i" type="text" value="abcd">');
  const i = doc.getElementById('i') as unknown as HTMLInputElement;
  i.focus();
  i.setSelectionRange(4, 4);
  await tap('Backspace', 'Backspace');
  assert.equal(i.value, 'abc');
  await tap('ArrowLeft', 'ArrowLeft');
  assert.equal(i.selectionStart, 2);
  await tap('Home', 'Home');
  await tap('X', 'KeyX', { shift: true });
  assert.equal(i.value, 'Xabc');
  await tap('End', 'End');
  await tap('Delete', 'Delete');           // nothing after the caret
  assert.equal(i.value, 'Xabc');
});

test('an app that handles the key itself (preventDefault) is not edited twice', async () => {
  const { doc, tap } = setup('<input id="i" type="text">');
  const i = doc.getElementById('i') as unknown as HTMLInputElement;
  i.focus();
  i.addEventListener('keydown', (e) => e.preventDefault());
  await tap('a', 'KeyA');
  assert.equal(i.value, '');
});

test('Ctrl combos reach listeners but do not insert text', async () => {
  const { doc, tap } = setup('<input id="i" type="text">');
  const i = doc.getElementById('i') as unknown as HTMLInputElement;
  i.focus();
  const seen: string[] = [];
  i.addEventListener('keydown', (e) => seen.push(`${e.ctrlKey ? 'Ctrl+' : ''}${e.key}`));
  await tap('s', 'KeyS', { ctrl: true });
  assert.deepEqual(seen, ['Ctrl+s']);
  assert.equal(i.value, '');
});

test('Enter adds a newline in a textarea; text action inserts a string', async () => {
  const { doc, tap, send } = setup('<textarea id="t"></textarea>');
  const t = doc.getElementById('t') as unknown as HTMLTextAreaElement;
  t.focus();
  await tap('a', 'KeyA');
  await tap('Enter', 'Enter');
  await send({ action: 'text', text: 'xyz' });
  assert.equal(t.value, 'a\nxyz');
});

test('only messages from window.parent are accepted', async () => {
  const { doc, send } = setup('<input id="i" type="text">');
  const i = doc.getElementById('i') as unknown as HTMLInputElement;
  i.focus();
  await send({ action: 'keydown', key: 'z', code: 'KeyZ' }, {} /* some other window */);
  assert.equal(i.value, '');
});

test('xterm helper textarea gets key events only (xterm turns them into data)', async () => {
  const { doc, tap } = setup('<textarea id="x" class="xterm-helper-textarea"></textarea>');
  const x = doc.getElementById('x') as unknown as HTMLTextAreaElement;
  x.focus();
  const events: string[] = [];
  for (const type of ['keydown', 'keypress', 'keyup']) x.addEventListener(type, (e) => events.push(`${type}:${(e as KeyboardEvent).key}`));
  await tap('l', 'KeyL');
  await tap('Enter', 'Enter');
  assert.equal(x.value, '');
  assert.deepEqual(events, ['keydown:l', 'keypress:l', 'keyup:l', 'keydown:Enter', 'keypress:Enter', 'keyup:Enter']);
});

test('layout helpers: combos, chars, labels', () => {
  assert.deepEqual(parseCombo('{ctrl+alt+delete}'), { key: { key: 'Delete', code: 'Delete', keyCode: 46 }, mods: { ctrl: true, alt: true } });
  assert.deepEqual(parseCombo('{ctrl+c}')?.key, { key: 'c', code: 'KeyC', keyCode: 67 });
  assert.equal(parseCombo('{bksp}'), null);
  assert.equal(parseCombo('{foo+c}'), null);
  assert.deepEqual(keyForChar('7'), { key: '7', code: 'Digit7', keyCode: 55 });
  assert.equal(keyForChar('ü').code, '');
  for (const l of LAYOUTS) assert.ok(layoutById(l.id)['default']!.length > 0, l.id);
  assert.equal(displayFor(layoutById('shortcuts'))['{ctrl+shift+t}'], 'Ctrl+Shift+T');
  assert.equal(layoutById('custom', null), layoutById('full'));
});

// ── Floating keyboard geometry (lib/keyboard/floatGesture.ts) ───────────
import { moveRect, resizeRect, clampRect, MIN_SIZE } from '../src/lib/keyboard/floatGesture.ts';

const VP = { width: 1000, height: 800 };
const R = { left: 100, top: 100, width: 400, height: 300 };

test('moveRect follows the pointer and keeps part of the keyboard on screen', () => {
  assert.deepEqual(moveRect(R, 50, -20, VP), { left: 150, top: 80, width: 400, height: 300 });
  const far = moveRect(R, 5000, 5000, VP);
  assert.equal(far.left, VP.width - 80);
  assert.equal(far.top, VP.height - 40);
  const up = moveRect(R, 0, -5000, VP);
  assert.equal(up.top, 0);                       // header never goes above the screen
  const left = moveRect(R, -5000, 0, VP);
  assert.equal(left.left, 80 - R.width);         // 80 px stays visible
});

test('resizeRect: east/south grow the far edges, capped at the screen', () => {
  assert.deepEqual(resizeRect(R, 'se', 60, 40, VP), { left: 100, top: 100, width: 460, height: 340 });
  const big = resizeRect(R, 'se', 5000, 5000, VP);
  assert.equal(big.left + big.width, VP.width);
  assert.equal(big.top + big.height, VP.height);
  assert.deepEqual(resizeRect(R, 'e', 10, 99, VP), { left: 100, top: 100, width: 410, height: 300 });
  assert.deepEqual(resizeRect(R, 's', 99, 10, VP), { left: 100, top: 100, width: 400, height: 310 });
});

test('resizeRect: west/north keep the opposite edge fixed', () => {
  const w = resizeRect(R, 'w', -50, 0, VP);
  assert.equal(w.left, 50);
  assert.equal(w.left + w.width, R.left + R.width);
  const n = resizeRect(R, 'n', 0, 30, VP);
  assert.equal(n.top, 130);
  assert.equal(n.top + n.height, R.top + R.height);
  const nw = resizeRect(R, 'nw', -500, -500, VP);   // can't pass the screen edge
  assert.deepEqual([nw.left, nw.top], [0, 0]);
  assert.equal(nw.left + nw.width, R.left + R.width);
});

test('resizeRect never goes below the minimum size, from any edge', () => {
  for (const edge of ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'] as const) {
    const r = resizeRect(R, edge, edge.includes('w') ? 5000 : -5000, edge.includes('n') ? 5000 : -5000, VP);
    assert.ok(r.width >= MIN_SIZE.width && r.height >= MIN_SIZE.height, edge);
    if (edge.includes('w')) assert.equal(r.left + r.width, R.left + R.width, `${edge} right edge`);
    if (edge.includes('n')) assert.equal(r.top + r.height, R.top + R.height, `${edge} bottom edge`);
  }
});

test('clampRect fits stored rects to a smaller screen', () => {
  const r = clampRect({ left: 1500, top: 900, width: 2000, height: 50 }, VP);
  assert.deepEqual(r, { left: VP.width - 80, top: VP.height - 40, width: VP.width, height: MIN_SIZE.height });
});

// ── Focus recovery: keys must not get lost on <body> ────────────────────

test('nothing focused: keys go to the terminal input (xterm helper textarea)', async () => {
  const { doc, tap } = setup('<div class="xterm"><textarea class="xterm-helper-textarea"></textarea></div>');
  const x = doc.querySelector('.xterm-helper-textarea') as unknown as HTMLTextAreaElement;
  (doc.activeElement as unknown as HTMLElement | null)?.blur?.();
  const keys: string[] = [];
  x.addEventListener('keydown', (e) => keys.push((e as KeyboardEvent).key));
  await tap('l', 'KeyL');
  assert.deepEqual(keys, ['l']);
  assert.equal(doc.activeElement, x);
});

test('nothing focused: keys go back to the field that had focus last', async () => {
  const { doc, tap } = setup('<input id="a" type="text"><input id="b" type="text">');
  const b = doc.getElementById('b') as unknown as HTMLInputElement;
  b.focus();
  b.blur();                                   // e.g. a tap that left only <body> focused
  await tap('k', 'KeyK');
  assert.equal(b.value, 'k');
});

// A WebKit-style execCommand: fires its own beforeinput (cancelable) before editing.
const WEBKIT_EXEC = `document.execCommand = function (cmd, ui, arg) {
  var types = { insertText: 'insertText', insertParagraph: 'insertParagraph', delete: 'deleteContentBackward', forwardDelete: 'deleteContentForward' };
  var ok = document.getElementById('e').dispatchEvent(new InputEvent('beforeinput', { inputType: types[cmd], data: cmd === 'insertText' ? arg : null, bubbles: true, cancelable: true }));
  if (ok) window.__exec = (window.__exec || []).concat(cmd);
  return ok;
};`;

test('contenteditable on WebKit: the engine\'s own beforeinput is the only one the editor sees', async () => {
  const { win, doc, tap } = setup('<div id="e" contenteditable="true">x</div>');
  const e = doc.getElementById('e') as unknown as HTMLElement;
  e.focus();
  win.eval(WEBKIT_EXEC);
  const seen: string[] = [];
  e.addEventListener('beforeinput', (ev) => seen.push((ev as InputEvent).inputType));
  for (let n = 0; n < 2; n++) await tap('a', 'KeyA');   // 1st key learns the engine, 2nd uses it
  await tap('Enter', 'Enter');
  await tap('Backspace', 'Backspace');
  assert.deepEqual(seen, ['insertText', 'insertText', 'insertParagraph', 'deleteContentBackward']);
  assert.equal(win.eval('window.__exec.join()'), 'insertText,insertText,insertParagraph,delete');
});

test('contenteditable on Chromium (execCommand fires no beforeinput): ours is sent, once per edit', async () => {
  const { win, doc, tap } = setup('<div id="e" contenteditable="true">x</div>');
  const e = doc.getElementById('e') as unknown as HTMLElement;
  e.focus();
  win.eval('document.execCommand = function (cmd) { window.__exec = (window.__exec || []).concat(cmd); return true; };');
  const seen: string[] = [];
  e.addEventListener('beforeinput', (ev) => seen.push((ev as InputEvent).inputType));
  await tap('a', 'KeyA');
  await tap('a', 'KeyA');
  await tap('Backspace', 'Backspace');
  assert.deepEqual(seen, ['insertText', 'insertText', 'deleteContentBackward']);
  assert.equal(win.eval('window.__exec.join()'), 'insertText,insertText,delete');
});

test('contenteditable: an editor that cancels beforeinput does the edit itself, execCommand is skipped', async () => {
  const { win, doc, tap } = setup('<div id="e" contenteditable="true">x</div>');
  const e = doc.getElementById('e') as unknown as HTMLElement;
  e.focus();
  win.eval('document.execCommand = function (cmd) { window.__exec = (window.__exec || []).concat(cmd); return true; };');
  e.addEventListener('beforeinput', (ev) => ev.preventDefault());
  await tap('a', 'KeyA');
  await tap('Backspace', 'Backspace');
  assert.equal(win.eval('window.__exec'), undefined);
});

// ── Device-keyboard policy (lib/keyboard/nativeKeyboardScript.ts) ──────────

function setupNative(html: string, coarse = true) {
  const win = new Window({ url: 'http://localhost/' });
  win.document.body.innerHTML = html;
  if (coarse) win.eval('window.matchMedia = function () { return { matches: true }; }');
  const sent: Array<{ type?: string; focused?: boolean }> = [];
  win.addEventListener('message', (ev) => sent.push((ev as unknown as MessageEvent).data as never));
  win.eval(NATIVE_KEYBOARD_JS);
  const self = win.eval('window') as unknown;
  const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
  const policy = async (suppressNative: boolean, source: unknown = self) => {
    win.dispatchEvent(new win.MessageEvent('message', { data: { type: 'aura.keyboard.policy', suppressNative }, source: source as never }));
    await tick();
  };
  const fields = () => sent.filter((m) => m.type === 'aura.keyboard.field');
  return { win, doc: win.document, sent, policy, tick, fields };
}

test('device keyboard: fields get inputmode="none" only while the policy is on; originals come back', async () => {
  const { doc, policy } = setupNative('<input id="i" type="text" inputmode="numeric"><textarea id="t"></textarea>');
  const i = doc.getElementById('i') as unknown as HTMLInputElement;
  const t = doc.getElementById('t') as unknown as HTMLTextAreaElement;
  i.focus();
  assert.equal(i.getAttribute('inputmode'), 'numeric');   // no policy yet
  await policy(true);
  assert.equal(i.getAttribute('inputmode'), 'none');      // the already-focused field, at once
  t.focus();
  assert.equal(t.getAttribute('inputmode'), 'none');
  await policy(false);
  assert.equal(i.getAttribute('inputmode'), 'numeric');
  assert.equal(t.hasAttribute('inputmode'), false);
  assert.equal(i.hasAttribute('data-aura-inputmode'), false);
});

test('device keyboard: pointerdown mutes the field before focus lands (iOS picks the keyboard on focus)', async () => {
  const { doc, win, policy } = setupNative('<input id="i" type="text"><button id="b">x</button>');
  await policy(true);
  const i = doc.getElementById('i') as unknown as HTMLInputElement;
  i.dispatchEvent(new win.Event('pointerdown', { bubbles: true, composed: true }) as unknown as Event);
  assert.equal(i.getAttribute('inputmode'), 'none');
  const b = doc.getElementById('b')!;
  b.dispatchEvent(new win.Event('pointerdown', { bubbles: true, composed: true }));
  assert.equal(b.hasAttribute('inputmode'), false);       // only text fields
});

test('device keyboard: a tap inside a rich-text editor mutes the editing host, not the paragraph', async () => {
  const { doc, win, policy } = setupNative('<div id="ed" contenteditable="true"><p id="p">hi <b id="w">there</b></p></div>');
  await policy(true);
  const ed = doc.getElementById('ed')!;
  doc.getElementById('w')!.dispatchEvent(new win.Event('pointerdown', { bubbles: true, composed: true }));
  assert.equal(ed.getAttribute('inputmode'), 'none');
  assert.equal(doc.getElementById('p')!.hasAttribute('inputmode'), false);   // the editor's own nodes stay untouched
  assert.equal(doc.getElementById('w')!.hasAttribute('inputmode'), false);
  await policy(false);
  assert.equal(ed.hasAttribute('inputmode'), false);
});

test('device keyboard: hello on load, field focus/blur reports on touch screens, other senders ignored', async () => {
  const { doc, sent, policy, tick, fields } = setupNative('<input id="i" type="text">');
  await tick();
  assert.ok(sent.some((m) => m.type === 'aura.keyboard.hello'));
  await policy(true, {});                                   // not window.parent → ignored
  const i = doc.getElementById('i') as unknown as HTMLInputElement;
  i.focus();
  assert.equal(i.hasAttribute('inputmode'), false);
  await tick();
  assert.equal(fields().pop()?.focused, true);
  i.blur();
  await tick(260);
  assert.equal(fields().pop()?.focused, false);
});

test('device keyboard: a tap with a field still focused reports it again (xterm keeps its input focused)', async () => {
  const { doc, win, tick, fields } = setupNative('<div id="screen">terminal</div><textarea id="t"></textarea><button id="b">x</button>');
  win.eval('document.hasFocus = function () { return true; }');
  const t = doc.getElementById('t') as unknown as HTMLTextAreaElement;
  t.focus();
  await tick(20);
  const before = fields().length;
  doc.getElementById('screen')!.dispatchEvent(new win.Event('pointerup', { bubbles: true, composed: true }));
  await tick(20);
  assert.equal(fields().length, before + 1);
  assert.equal(fields().pop()?.focused, true);
  doc.getElementById('b')!.dispatchEvent(new win.Event('pointerup', { bubbles: true, composed: true }));
  await tick(20);
  assert.equal(fields().length, before + 1);                // a button tap is not a field tap
  t.blur();
  doc.getElementById('screen')!.dispatchEvent(new win.Event('pointerup', { bubbles: true, composed: true }));
  await tick(260);
  assert.equal(fields().pop()?.focused, false);             // nothing focused: only the blur report
});

test('device keyboard: no field reports on a mouse (fine-pointer) screen', async () => {
  const { doc, tick, fields } = setupNative('<input id="i" type="text">', false);
  (doc.getElementById('i') as unknown as HTMLInputElement).focus();
  await tick();
  assert.equal(fields().length, 0);
});

// ── Auto and the shell's own stale field report (C15, packet B) ─────────────

test('shellFieldFocused: a text field of the document has the focus now (the script\'s own editable rule)', () => {
  const win = new Window({ url: 'http://localhost/' });
  const doc = win.document;
  doc.body.innerHTML = '<input id="t" type="text"><input id="p" type="password"><input id="c" type="checkbox"><input id="r" type="text" readonly>'
    + '<textarea id="a"></textarea><div id="e" contenteditable="true">x</div><dialog id="d" tabindex="-1"><button id="b">b</button></dialog>';
  const at = (id: string) => { (doc.getElementById(id) as unknown as HTMLElement).focus(); return shellFieldFocused(doc as unknown as Document); };
  assert.equal(at('t'), true);
  assert.equal(at('p'), true);
  assert.equal(at('a'), true);
  assert.equal(at('e'), true);
  assert.equal(at('c'), false, 'a checkbox is no text field');
  assert.equal(at('r'), false, 'read-only');
  assert.equal(at('b'), false, 'a button');
  assert.equal(at('d'), false, 'the dialog itself');
  (doc.activeElement as unknown as HTMLElement | null)?.blur();
  assert.equal(shellFieldFocused(doc as unknown as Document), false, 'nothing focused (body)');
});

test('shellFieldFocused keeps parity with the injected script\'s editable(focused()) rule', async () => {
  const html = '<input id="t" type="text"><input id="n" type="number"><input id="m" type="email"><input id="u"><input id="p" type="password">'
    + '<input id="c" type="checkbox"><input id="rd" type="radio"><input id="r" type="text" readonly><input id="x" type="text" disabled>'
    + '<textarea id="a"></textarea><textarea id="ar" readonly></textarea><div id="e" contenteditable="true">x</div><button id="b">b</button><div id="d" tabindex="-1">d</div>';
  const ids = ['t', 'n', 'm', 'u', 'p', 'c', 'rd', 'r', 'x', 'a', 'ar', 'e', 'b', 'd'];
  for (const id of ids) {
    const { doc, tick, fields } = setupNative(html);
    await tick();
    (doc.getElementById(id) as unknown as HTMLElement).focus();
    const now = shellFieldFocused(doc as unknown as Document);
    await tick();
    assert.equal(fields().some((m) => m.focused === true), now, `#${id}: the script's report and the TS rule agree`);
  }
});

test('Auto: the owner dialog\'s instant focus on its first field (showModal, then the dialog) is stale by the time its report arrives', async () => {
  // ownerDialog.ts: showModal() focuses the first field, then dlg.focus() takes the focus, in one task. The script
  // reports "focused" at that instant and "left" 200 ms later; the shell sees the first report only after both moves.
  const { win, doc, tick, fields } = setupNative('<dialog id="d" tabindex="-1"><input id="s" type="password"><button id="b">x</button></dialog>');
  const atDispatch: boolean[] = [];
  win.addEventListener('message', (ev) => {
    const d = (ev as unknown as MessageEvent).data as { type?: string; focused?: boolean };
    if (d?.type === 'aura.keyboard.field' && d.focused) atDispatch.push(shellFieldFocused(doc as unknown as Document));
  });
  (doc.getElementById('s') as unknown as HTMLElement).focus();
  (doc.getElementById('d') as unknown as HTMLElement).focus();
  await tick(260);
  assert.deepEqual(fields().map((m) => m.focused), [true, false], 'the script reports the instant and the leave');
  assert.deepEqual(atDispatch, [false], 'at dispatch no field has the focus: Auto must not open (and so has nothing to close in the guard)');
  // A field that keeps the focus (an unguarded password dialog focuses its field; the owner taps one) still counts.
  (doc.getElementById('s') as unknown as HTMLElement).focus();
  await tick();
  assert.deepEqual(atDispatch, [false, true]);
});

test('KeyboardOverlay: Auto opens on the shell\'s own field report only while its field still has the focus', () => {
  const overlay = readFileSync(new URL('../src/components/shell/keyboard/KeyboardOverlay.astro', import.meta.url), 'utf8');
  assert.match(overlay, /import \{ shellFieldFocused \} from '..\/..\/..\/lib\/keyboard\/shellField\.ts'/);
  // Inside the `focused` branch, before anything (fieldOwner, the open) is touched; frames' reports are unchanged.
  assert.match(overlay, /if \(d\.focused\) \{\s*(?:\/\/[^\n]*\n\s*)*if \(ev\.source === window && !shellFieldFocused\(document\)\) return;\s*fieldOwner = ev\.source;/);
});
