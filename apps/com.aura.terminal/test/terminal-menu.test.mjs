// Right-click opens the Terminal's own menu instead of the browser's, so Paste
// no longer depends on xterm's textarea trick (which full-screen TUIs with
// mouse tracking break). Shift + right-click and an already-cancelled
// contextmenu (the touch long-press drop) are left to the browser.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attachTerminalMenu } from '../src/terminal-menu.ts';

function fakeItem(action) {
  const el = new EventTarget();
  el.style = { display: '' };
  el.closest = (sel) => (sel === '[data-menu]' ? { getAttribute: () => action } : null);
  return el;
}

function setup({ selection = false, mouse = false, termSelection = false } = {}) {
  const host = new EventTarget();
  const doc = new EventTarget();
  const win = Object.assign(new EventTarget(), { innerWidth: 400, innerHeight: 300 });
  const items = { copy: fakeItem('copy'), paste: fakeItem('paste'), all: fakeItem('all'), dialog: fakeItem('dialog') };
  const menu = Object.assign(new EventTarget(), {
    style: { display: 'none', left: '', top: '' },
    offsetWidth: 150, offsetHeight: 90,
    contains: (n) => n === menu || Object.values(items).includes(n),
    querySelector: (sel) => (sel === '[data-menu="copy"]' ? items.copy : null),
  });
  const ran = [];
  const m = attachTerminalMenu(host, menu, {
    hasSelection: () => selection, programMouse: () => mouse, keepSelection: () => termSelection, run: (a) => ran.push(a), doc, win,
  });
  return { host, doc, win, menu, items, ran, m };
}

function contextmenu(target, init = {}) {
  const e = new Event('contextmenu', { bubbles: true, cancelable: true });
  Object.assign(e, { clientX: 10, clientY: 20, shiftKey: false }, init);
  if (init.preCancelled) e.preventDefault();
  target.dispatchEvent(e);
  return e;
}

function click(item) {
  const e = new Event('click', { bubbles: true });
  Object.defineProperty(e, 'target', { value: item });
  return e;
}

test('right-click opens the menu at the pointer and cancels the native menu', () => {
  const { host, menu, m } = setup();
  const e = contextmenu(host);
  assert.equal(e.defaultPrevented, true);
  assert.equal(m.isOpen(), true);
  assert.equal(menu.style.display, 'flex');
  assert.equal(menu.style.left, '10px');
  assert.equal(menu.style.top, '20px');
});

test('the menu stays inside the viewport', () => {
  const { host, menu } = setup();
  contextmenu(host, { clientX: 390, clientY: 290 });
  assert.equal(menu.style.left, `${400 - 150 - 4}px`);
  assert.equal(menu.style.top, `${300 - 90 - 4}px`);
});

test('Shift + right-click keeps the browser menu', () => {
  const { host, m } = setup();
  const e = contextmenu(host, { shiftKey: true });
  assert.equal(e.defaultPrevented, false);
  assert.equal(m.isOpen(), false);
});

test('a contextmenu already cancelled (touch long-press) opens nothing', () => {
  const { host, m } = setup();
  contextmenu(host, { preCancelled: true });
  assert.equal(m.isOpen(), false);
});

test('Copy shows only with a selection', () => {
  const a = setup({ selection: false });
  contextmenu(a.host);
  assert.equal(a.items.copy.style.display, 'none');
  const b = setup({ selection: true });
  contextmenu(b.host);
  assert.equal(b.items.copy.style.display, '');
});

test('clicking an item closes the menu and runs it', () => {
  const { host, menu, items, ran, m } = setup();
  contextmenu(host);
  menu.dispatchEvent(click(items.paste));
  assert.deepEqual(ran, ['paste']);
  assert.equal(m.isOpen(), false);
  assert.equal(menu.style.display, 'none');
  contextmenu(host);
  menu.dispatchEvent(click(items.all));
  contextmenu(host);
  menu.dispatchEvent(click(items.dialog));
  assert.deepEqual(ran, ['paste', 'all', 'dialog']);
});

test('a click on the menu but off an item does nothing', () => {
  const { host, menu, ran, m } = setup();
  contextmenu(host);
  menu.dispatchEvent(click({}));
  assert.deepEqual(ran, []);
  assert.equal(m.isOpen(), true);
});

test('Esc, an outside pointerdown, blur and resize close it', () => {
  const { host, doc, win, menu, items, m } = setup();
  const pointerdown = (target) => {
    const e = new Event('pointerdown');
    Object.defineProperty(e, 'target', { value: target });
    doc.dispatchEvent(e);
  };
  contextmenu(host);
  pointerdown(items.paste);              // inside: stays open
  assert.equal(m.isOpen(), true);
  pointerdown({});                       // outside
  assert.equal(m.isOpen(), false);

  contextmenu(host);
  const esc = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' });
  doc.dispatchEvent(esc);
  assert.equal(m.isOpen(), false);
  assert.equal(esc.defaultPrevented, true);

  contextmenu(host); win.dispatchEvent(new Event('blur'));   assert.equal(m.isOpen(), false);
  contextmenu(host); win.dispatchEvent(new Event('resize')); assert.equal(m.isOpen(), false);
  assert.equal(menu.style.display, 'none');
});

test('Esc while closed is left to the program', () => {
  const { doc } = setup();
  const esc = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' });
  doc.dispatchEvent(esc);
  assert.equal(esc.defaultPrevented, false);
});

function mouseEvent(type, host, init) {
  // A listener below the host (xterm's) sees the event only if it propagates.
  let reached = false;
  const e = Object.assign(new Event(type, { bubbles: true, cancelable: true }), { shiftKey: false, buttons: 0 }, init);
  host.addEventListener(type, () => { reached = !e.cancelBubble; });
  host.dispatchEvent(e);
  return reached;
}

const mousedown = (host, init) => mouseEvent('mousedown', host, init);
const mousemove = (host, init) => mouseEvent('mousemove', host, init);

test('with mouse tracking on, the right press never reaches the program', () => {
  const { host } = setup({ mouse: true });
  assert.equal(mousedown(host, { button: 2 }), false);
});

test('left presses, Shift + right and right presses without mouse tracking pass through', () => {
  assert.equal(mousedown(setup({ mouse: true }).host, { button: 0 }), true);
  assert.equal(mousedown(setup({ mouse: true }).host, { button: 2, shiftKey: true }), true);
  assert.equal(mousedown(setup({ mouse: false }).host, { button: 2 }), true);
});

test('with a terminal selection and mouse tracking, plain motion is held back (it would clear the selection)', () => {
  assert.equal(mousemove(setup({ mouse: true, termSelection: true }).host, {}), false);
});

test('motion passes without a selection, without mouse tracking, or while a button is held', () => {
  assert.equal(mousemove(setup({ mouse: true, termSelection: false }).host, {}), true);
  assert.equal(mousemove(setup({ mouse: false, termSelection: true }).host, {}), true);
  assert.equal(mousemove(setup({ mouse: true, termSelection: true }).host, { buttons: 1 }), true);
});
