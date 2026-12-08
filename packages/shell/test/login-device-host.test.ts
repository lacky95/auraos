// login.astro: in a device host session (a native desktop host's bridge,
// `window.auraNativeQuery`, in the main frame) the sign-in hides "Stay signed
// in for 30 days" before the first paint and always asks for an ordinary
// session; in an ordinary browser nothing changes. The page's own markup and
// inline scripts run in happy-dom, once with and once without a fake bridge.
//
//   cd packages/shell && npx tsx --test test/login-device-host.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = fs.readFileSync(path.join(root, 'src/pages/login.astro'), 'utf8');
const markup = src
  .slice(src.indexOf('>', src.indexOf('<AuthLayout')) + 1, src.indexOf('</AuthLayout>'))
  .replace(/<LoginKeyboard[^>]*\/>/, '')
  .replaceAll('{gate.nonce}', '"n"')
  .replace('data-next={next}', 'data-next="/"');

async function signIn(bridge: boolean, tick: boolean): Promise<{ hidden: boolean; body: Record<string, unknown> }> {
  const w = new Window({ url: 'http://aura-shell.test/login', settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } as never });
  const win = w as unknown as Record<string, unknown>;
  if (bridge) win.auraNativeQuery = () => 1;
  let body: Record<string, unknown> = {};
  win.fetch = async (_u: string, init: { body: string }) => { body = JSON.parse(init.body); return { ok: false, json: async () => ({ error: 'invalid-credentials' }) }; };
  w.document.write(`<!doctype html><html><body><main>${markup}</main></body></html>`);
  const doc = w.document;
  const label = doc.querySelector('[data-stay]') as unknown as { hidden: boolean };
  const form = doc.getElementById('login') as unknown as { elements: Record<string, { value: string; checked: boolean }>; requestSubmit(): void };
  form.elements.username!.value = 'owner';
  form.elements.password!.value = 'pw';
  form.elements.stay!.checked = tick;
  form.requestSubmit();
  await new Promise((r) => setTimeout(r, 20));
  const hidden = label.hidden;
  await w.happyDOM.close();
  return { hidden, body };
}

test('ordinary browser: the option shows and its choice is sent', async () => {
  const on = await signIn(false, true);
  assert.equal(on.hidden, false);
  assert.equal(on.body.staySignedIn, true);
  const off = await signIn(false, false);
  assert.equal(off.body.staySignedIn, false);
});

test('device host session: the option is hidden and the session is ordinary', async () => {
  const r = await signIn(true, true);
  assert.equal(r.hidden, true);
  assert.equal(r.body.staySignedIn, false);
  assert.equal(r.body.username, 'owner');
});

test('the option is hidden by a script right after it, before the rest of the page', () => {
  const at = src.indexOf('data-stay>');
  const script = src.indexOf('<script is:inline', at);
  assert.ok(at > 0 && script > at && script < src.indexOf('<button', at));
  assert.ok(!/aura native/i.test(src), 'generic wording');
});
