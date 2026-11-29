/**
 * D17 hotfix: a UI command the shell tab refused because an approval or
 * password dialog is open comes back from `/api/os/ui/command` as a 409 with
 * the D105 body `shell-dialog-open`. The body is built here from the command's
 * own action; the tab only names the code.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OsEventBus } from '@aura/core';
import { uiCommandBroker } from '../src/lib/uiCommandBroker.ts';
import { POST as commandRoute } from '../src/pages/api/os/ui/command.ts';
import { POST as resultRoute } from '../src/pages/api/os/ui/result.ts';

const post = (body: unknown) => new Request('http://shell.test/', { method: 'POST', body: JSON.stringify(body) });
type Route = (ctx: { request: Request }) => Promise<Response>;

/** Run one command; `answer` plays the browser tab: it claims and posts this result. */
async function run(action: string, answer: Record<string, unknown>): Promise<Response> {
  const onCommand = (ev: { id: string }) => {
    assert.equal(uiCommandBroker.claim(ev.id), 'claimed');
    void (resultRoute as unknown as Route)({ request: post({ id: ev.id, ...answer }) });
  };
  OsEventBus.once('ui:command', onCommand as never);
  return (commandRoute as unknown as Route)({ request: post({ action, params: { key: 'Tab' } }) });
}

test('a refusal while a shell dialog is open is a 409 with the D105 body for that action', async () => {
  const res = await run('sendKey', { ok: false, error: 'anything the tab says', refusal: { error: 'shell-dialog-open', message: 'ignored' } });
  assert.equal(res.status, 409);
  const body = await res.json() as Record<string, unknown>;
  assert.equal(body['error'], 'shell-dialog-open');
  assert.equal(body['category'], 'conflict');
  assert.match(String(body['message']), /^"sendKey" refused: an approval or password dialog is open/);
  assert.equal(typeof body['hint'], 'string');
});

test('another failure stays a ui-error 500; an unknown refusal code is not trusted', async () => {
  const a = await run('fullscreen', { ok: false, error: 'the browser refused fullscreen' });
  assert.equal(a.status, 500);
  assert.deepEqual(await a.json(), { error: 'ui-error', message: 'the browser refused fullscreen' });
  const b = await run('sendKey', { ok: false, error: 'x', refusal: { error: 'something-else' } });
  assert.equal(b.status, 500);
});

test('a success is unchanged', async () => {
  const res = await run('sendKey', { ok: true, result: { ok: true } });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, result: { ok: true } });
});
