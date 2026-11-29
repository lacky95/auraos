// The paste / review-before-insert dialog (src/pages/index.astro): Insert by
// the human hands focus to the terminal, also where a tapped button never
// took focus (iOS); Close and the server's hides don't steal it.
//
// The dialog code is inline page script, so this test runs that section of
// the page with stub elements: from the "Review-before-insert dialog" banner
// to copyDialogText (the clipboard part is not under test).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import vm from 'node:vm';

const page = readFileSync(new URL('../src/pages/index.astro', import.meta.url), 'utf8');
const start = page.indexOf('// ─── Review-before-insert dialog');
const end = page.indexOf('async function copyDialogText');
assert.ok(start > 0 && end > start, 'dialog section not found in index.astro');
const section = stripTypeScriptTypes(page.slice(start, end));

function setup() {
  const els = {};
  const doc = {
    activeElement: null,
    getElementById(id) { return els[id]; },
  };
  const el = (id) => (els[id] = {
    id, value: '', textContent: '', style: { display: '' },
    focus() { doc.activeElement = this; },
    contains(other) { return other === this || (id === 'input-dialog' && other?.id?.startsWith('input-dialog-')); },
    setSelectionRange() {},
  });
  for (const id of ['input-dialog', 'input-dialog-text', 'input-dialog-note', 'input-dialog-insert',
    'input-dialog-copy', 'input-dialog-close', 'input-dialog-clear', 'input-dialog-title']) el(id);
  els['input-dialog'].style.display = 'none';
  const term = { id: 'terminal', pasted: [], paste(t) { this.pasted.push(t); }, focus() { doc.activeElement = this; } };
  const sent = [];
  const ctx = vm.createContext({
    document: doc, term, setTimeout, clearTimeout,
    activeWs: { readyState: 1, send: (m) => sent.push(JSON.parse(m)) },
  });
  vm.runInContext(`${section}
    globalThis.api = { openPasteDialog, showInputDialog, hideInputDialog, dialogAct };`, ctx);
  return { api: ctx.api, doc, els, term, sent };
}

const focusedId = (doc) => doc.activeElement?.id ?? null;

test('paste dialog: Insert pastes and focuses the terminal, even when the tap left focus on the body', () => {
  const { api, doc, els, term } = setup();
  api.openPasteDialog();
  assert.equal(focusedId(doc), 'input-dialog-text');
  els['input-dialog-text'].value = 'echo hi';
  doc.activeElement = null;           // iOS: the tapped Insert button took no focus
  api.dialogAct('insert');
  assert.deepEqual(term.pasted, ['echo hi']);
  assert.equal(els['input-dialog'].style.display, 'none');
  assert.equal(focusedId(doc), 'terminal');
});

test('paste dialog: Insert with an empty box still returns focus to the terminal', () => {
  const { api, doc, term } = setup();
  api.openPasteDialog();
  doc.activeElement = null;
  api.dialogAct('insert');
  assert.deepEqual(term.pasted, []);
  assert.equal(focusedId(doc), 'terminal');
});

test('agent dialog: the human\'s Insert sends the action and focuses the terminal', () => {
  const { api, doc, sent } = setup();
  api.showInputDialog({ id: 'd1', status: 'open', text: 'ls', by: 'agent' });
  doc.activeElement = null;
  api.dialogAct('insert');
  assert.deepEqual(sent.map((m) => [m.type, m.action]), [['dialog-action', 'insert']]);
  assert.equal(focusedId(doc), 'terminal');
});

test('Close keeps the old rule: focus returns only if the dialog held it', () => {
  const { api, doc } = setup();
  api.openPasteDialog();
  doc.activeElement = null;
  api.dialogAct('close');
  assert.equal(focusedId(doc), null);
});

test('a server-side hide (agent insert, reconnect) does not focus the terminal', () => {
  const { api, doc } = setup();
  api.showInputDialog({ id: 'd2', status: 'open', text: 'x', by: 'agent' });
  doc.activeElement = null;
  api.hideInputDialog();
  assert.equal(focusedId(doc), null);
});
