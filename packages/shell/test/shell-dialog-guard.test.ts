// @security-test inv.approval-integrity
/**
 * D17 hotfix (sendKey self-approval): while an approval or password dialog is
 * open, no UI command that moves focus or injects input runs (lib/uiCommands.ts
 * via lib/shellDialog.ts); the read-only ones still do. The refusal is a D105
 * body that the broker and `/api/os/ui/command` hand back as a 409.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dom, resetDom } from './dom.ts';

// The OS event socket, faked: the test plays the server's `ui:command` emit.
let emit: ((ev: Record<string, unknown>) => void) | null = null;
(dom as unknown as Record<string, unknown>)['__auraOsEvents'] = {
  subscribe: (_p: unknown, handler: (ev: Record<string, unknown>) => void) => { emit = handler; return () => undefined; },
};
// The claim and result routes, in memory.
const results: Array<Record<string, unknown>> = [];
globalThis.fetch = (async (input: unknown, init?: { body?: string }) => {
  const path = new URL(String(input), 'https://aura-shell.test').pathname;
  const body = JSON.parse(init?.body ?? '{}') as Record<string, unknown>;
  if (path === '/api/os/ui/claim') return new Response(JSON.stringify({ ok: true }), { status: 200 });
  if (path === '/api/os/ui/result') { results.push(body); return new Response('{"ok":true}', { status: 200 }); }
  return new Response('{}', { status: 404 });
}) as typeof fetch;

const { registerUiCommand, startUiCommandListener, invokeLocal } = await import('../src/lib/uiCommands.ts');
const { openShellDialog, shellDialogRefusal, SHELL_DIALOG_OPEN } = await import('../src/lib/shellDialog.ts');

const ran: string[] = [];
for (const action of ['sendKey', 'openLauncher', 'focusWindow', 'openKeyboard', 'getViewportInfo', 'openProcessManager']) {
  registerUiCommand(action, () => { ran.push(action); return { done: action }; });
}
startUiCommandListener();

let seq = 0;
async function command(action: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const id = `cmd-${++seq}`;
  emit!({ type: 'ui:command', id, action, params });
  const end = Date.now() + 2000;
  while (!results.some((r) => r['id'] === id)) {
    if (Date.now() > end) throw new Error(`no answer for ${action}`);
    await new Promise((r) => setTimeout(r, 5));
  }
  return results.find((r) => r['id'] === id)!;
}

function withDialog(open: boolean, extra = ''): HTMLDialogElement {
  resetDom(`<dialog id="aura-owner-password"${extra}></dialog>`);
  const dlg = dom.document.getElementById('aura-owner-password') as unknown as HTMLDialogElement;
  if (open) dlg.setAttribute('open', '');
  return dlg;
}

test('openShellDialog: the owner dialog or a keyboard-host dialog, only while open', () => {
  withDialog(false);
  assert.equal(openShellDialog() === null, true);
  const dlg = withDialog(true);
  assert.equal(openShellDialog() === dlg, true, 'the owner dialog');
  resetDom('<dialog data-aura-keyboard-host open></dialog><dialog id="other" open></dialog>');
  assert.equal(openShellDialog() !== null, true, 'a dialog-vkbd host dialog counts too');
  resetDom('<dialog id="other" open></dialog>');
  assert.equal(openShellDialog() === null, true, 'another shell dialog does not');
});

test('sendKey is refused while the approval/password dialog is open, with the D105 body', async () => {
  withDialog(true);
  ran.length = 0;
  const r = await command('sendKey', { key: 'Tab' });
  assert.equal(r['ok'], false);
  assert.deepEqual(ran, [], 'the handler never ran');
  const refusal = r['refusal'] as Record<string, unknown>;
  assert.equal(refusal['error'], SHELL_DIALOG_OPEN);
  assert.equal(refusal['category'], 'conflict');
  assert.match(String(r['error']), /approval or password dialog is open/);
});

test('no UI command that moves focus or injects input runs while the dialog is open', async () => {
  withDialog(true);
  ran.length = 0;
  for (const action of ['openLauncher', 'focusWindow', 'openKeyboard', 'sendKey']) {
    const r = await command(action, { query: 'x', text: 'agent' });
    assert.equal(r['ok'], false, `${action} refused`);
    assert.equal((r['refusal'] as Record<string, unknown>)['error'], SHELL_DIALOG_OPEN);
  }
  assert.deepEqual(ran, []);
  // the app-facing second door (aura.system.* → invokeLocal) refuses too
  await assert.rejects(() => Promise.resolve(invokeLocal('openProcessManager')), /approval or password dialog is open/);
  assert.deepEqual(ran, []);
});

test('read-only commands still answer while the dialog is open', async () => {
  withDialog(true);
  ran.length = 0;
  assert.equal((await command('snapshot'))['ok'], true);
  assert.equal((await command('getViewportInfo'))['ok'], true);
  assert.deepEqual(ran, ['getViewportInfo']);
});

test('with no dialog open sendKey and the rest run as before', async () => {
  withDialog(false);
  ran.length = 0;
  const r = await command('sendKey', { key: 'Enter' });
  assert.equal(r['ok'], true);
  assert.equal(r['refusal'], undefined);
  assert.equal((await command('openLauncher'))['ok'], true);
  assert.equal(await invokeLocal('openProcessManager').then((x) => (x as { done: string }).done), 'openProcessManager');
  assert.deepEqual(ran, ['sendKey', 'openLauncher', 'openProcessManager']);
});

test('the refusal body names the action and the fix, never anything secret', () => {
  const b = shellDialogRefusal('sendKey');
  assert.equal(b.error, 'shell-dialog-open');
  assert.match(b.message, /^"sendKey" refused:/);
  assert.match(b.hint ?? '', /owner has answered/);
});
