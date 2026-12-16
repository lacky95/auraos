// K-4: the Shell's relay from app windows to the native AuraBrowser surface
// plugin (lib/nativeSurfaceRelay.ts + lib/nativeSurface.ts), on happy-dom with
// a recording fake of the host bridge (window.Capacitor).
//
//   cd packages/shell && npx tsx --test test/native-surface-relay.test.ts
//
// @security-test native-surface-relay
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dom, resetDom, setRect } from './dom.ts';

const surface = await import('../src/lib/nativeSurface.ts');
const { createSurfaceRelay, permitsNativeSurface, NATIVE_SURFACE_PERMISSION } = await import('../src/lib/nativeSurfaceRelay.ts');
const core = await import('@aura/core');

type Call = [string, Record<string, unknown>];
let calls: Call[] = [];
const METHODS = ['open', 'close', 'setBounds', 'navigate', 'goBack', 'goForward', 'reload', 'setZoom', 'getState', 'setVisible'];
(dom as unknown as { Capacitor: unknown }).Capacitor = {
  Plugins: { AuraBrowser: Object.fromEntries(METHODS.map((m) => [m, async (o: Record<string, unknown>) => { calls.push([m, o]); return {}; }])) },
};
const native = (m: string) => calls.filter((c) => c[0] === m).map((c) => c[1]);

const WEBVIEWER = JSON.parse(readFileSync(new URL('../../../apps/com.aura.webviewer/app.manifest.json', import.meta.url), 'utf8')) as { id: string; permissions: string[] };
const MANIFESTS: Record<string, { permissions: string[] }> = {
  [WEBVIEWER.id]: WEBVIEWER,
  'com.example.other': { permissions: [NATIVE_SURFACE_PERMISSION] },
  'com.example.plain': { permissions: ['system.overlay'] },
};

/** One app window: an `.app-slot` iframe with a layout box. */
function windowFor(viewId: string): HTMLIFrameElement {
  const slot = dom.document.createElement('div');
  slot.className = 'app-slot';
  slot.dataset['viewId'] = viewId;
  const frame = dom.document.createElement('iframe') as unknown as HTMLIFrameElement;
  slot.appendChild(frame as never);
  dom.document.body.appendChild(slot);
  setRect(frame, { left: 100, top: 50, width: 800, height: 600 });
  Object.defineProperty(frame, 'clientWidth', { value: 800, configurable: true });
  Object.defineProperty(frame, 'clientHeight', { value: 600, configurable: true });
  return frame;
}

let senders: Map<HTMLIFrameElement, { owner: string; appId: string }>;
const relay = createSurfaceRelay({
  senderOf: (frame) => senders.get(frame) ?? null,
  mayAttach: async (appId) => permitsNativeSurface(MANIFESTS[appId]?.permissions),
});
const RECT = { x: 0, y: 40, width: 800, height: 560 };
const attach = (frame: HTMLIFrameElement, surfaceId: unknown, url: unknown = 'https://duck.ai/', extra: Record<string, unknown> = {}) =>
  relay.handle('aura.surface.attach', { type: 'aura.surface.attach', surfaceId, url, rect: RECT, ...extra }, frame);
const command = (frame: HTMLIFrameElement, surfaceId: unknown, action: string, payload?: unknown) =>
  relay.handle('aura.surface.command', { type: 'aura.surface.command', surfaceId, action, payload }, frame);

let A: HTMLIFrameElement; // Webviewer window
let B: HTMLIFrameElement; // another permitted app's window
let C: HTMLIFrameElement; // an app without native.surface
beforeEach(() => {
  for (const f of [A, B, C]) if (f) surface.detach(f);
  resetDom();
  calls = [];
  A = windowFor('view-a'); B = windowFor('view-b'); C = windowFor('view-c');
  senders = new Map([[A, { owner: 'view-a', appId: WEBVIEWER.id }], [B, { owner: 'view-b', appId: 'com.example.other' }], [C, { owner: 'view-c', appId: 'com.example.plain' }]]);
});

test('the Webviewer (system app) declares native.surface and may attach; the host gets the shell-namespaced id', async () => {
  assert.ok(WEBVIEWER.permissions.includes('native.surface'));
  assert.ok(core.BUILTIN_PERMISSIONS.includes('native.surface' as never));
  assert.ok(core.ENFORCED_PERMISSIONS.includes('native.surface'), 'never auto-granted');
  assert.equal(await attach(A, 's1', 'https://duck.ai', { chrome: false }), 'ok');
  const [open] = native('open');
  assert.equal(open!['surfaceId'], 'view-a/s1');
  assert.equal(open!['url'], 'https://duck.ai/');
  assert.equal(open!['chrome'], false);
  assert.deepEqual(Object.keys(open!).sort(), ['bounds', 'chrome', 'surfaceId', 'url']);
});

test('an app without native.surface is refused before any native call', async () => {
  assert.equal(await attach(C, 's1'), 'not-permitted');
  assert.equal(calls.length, 0);
  // Without a surface of its own, it can command nothing either.
  assert.equal(await command(C, 's1', 'navigate', { url: 'https://example.com/' }), 'refused');
  assert.equal(calls.length, 0);
});

test('cross-window takeover is refused: the same local id in two windows is two surfaces', async () => {
  assert.equal(await attach(A, 's1'), 'ok');
  assert.equal(await attach(B, 's1', 'https://example.com/'), 'ok');
  assert.deepEqual(native('open').map((o) => o['surfaceId']), ['view-a/s1', 'view-b/s1']);
  assert.equal(native('close').length, 0, 'B attaching did not close or replace A\'s surface');
  calls = [];
  assert.equal(await command(B, 's1', 'navigate', { url: 'https://evil.example/' }), 'ok');
  assert.deepEqual(native('navigate'), [{ surfaceId: 'view-b/s1', url: 'https://evil.example/' }], 'only B\'s own view');
  await relay.handle('aura.surface.detach', { surfaceId: 's1' }, B);
  assert.deepEqual(native('close'), [{ surfaceId: 'view-b/s1' }]);
  // Naming A's native id directly is not a valid local id.
  calls = [];
  for (const t of ['aura.surface.command', 'aura.surface.detach', 'aura.surface.setRect', 'aura.surface.attach']) {
    assert.equal(await relay.handle(t, { surfaceId: 'view-a/s1', action: 'reload', rect: RECT, url: 'https://x.example/' }, B), 'bad-surface-id', t);
  }
  assert.equal(calls.length, 0);
  // A frame that is not a known app window gets nothing.
  const stray = windowFor('view-x');
  assert.equal(await attach(stray, 's9'), 'no-sender');
});

test('payload.surfaceId can never override the ownership', async () => {
  await attach(A, 's1');
  await attach(B, 's2');
  calls = [];
  assert.equal(await command(A, 's1', 'navigate', { surfaceId: 'view-b/s2', url: 'https://example.com/a' }), 'ok');
  assert.equal(await command(A, 's1', 'setVisible', { surfaceId: 's2', visible: false }), 'ok');
  assert.equal(await command(A, 's1', 'getState', { surfaceId: 'view-b/s2' }), 'ok');
  assert.ok(calls.length >= 3);
  for (const [m, o] of calls) assert.equal(o['surfaceId'], 'view-a/s1', `${m} stays on A's surface`);
});

test('a non-http(s) navigate or attach is refused', async () => {
  await attach(A, 's1');
  calls = [];
  for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'intent://x#Intent;end', 'content://x/y', 'data:text/html,hi', 'about:blank', ' ', 42, undefined, 'https://']) {
    assert.equal(await command(A, 's1', 'navigate', { url }), 'bad-url', String(url));
    // Straight to the relay: attach()'s default URL would replace an undefined one.
    assert.equal(await relay.handle('aura.surface.attach', { surfaceId: 's2', url, rect: RECT }, A), 'bad-url', String(url));
  }
  assert.equal(calls.length, 0);
  assert.equal(await command(A, 's1', 'navigate', { url: 'HTTP://Example.com/p?q=1' }), 'ok');
  assert.deepEqual(native('navigate'), [{ surfaceId: 'view-a/s1', url: 'http://example.com/p?q=1' }]);
});

test('payload extras are dropped: each method gets its allowlisted fields only', async () => {
  await attach(A, 's1');
  calls = [];
  const extra = { evil: 'x', __proto__x: 1, allowFileAccess: true, js: 'alert(1)' };
  await command(A, 's1', 'setZoom', { factor: 1.5, ...extra });
  await command(A, 's1', 'getState', extra);
  await command(A, 's1', 'goBack', extra);
  await command(A, 's1', 'goForward', extra);
  await command(A, 's1', 'reload', extra);
  await command(A, 's1', 'navigate', { url: 'https://example.com/', ...extra });
  await command(A, 's1', 'setVisible', { visible: false, ...extra });
  assert.deepEqual(calls, [
    ['setZoom', { surfaceId: 'view-a/s1', factor: 1.5 }],
    ['getState', { surfaceId: 'view-a/s1' }],
    ['goBack', { surfaceId: 'view-a/s1' }],
    ['goForward', { surfaceId: 'view-a/s1' }],
    ['reload', { surfaceId: 'view-a/s1' }],
    ['navigate', { surfaceId: 'view-a/s1', url: 'https://example.com/' }],
    ['setVisible', { surfaceId: 'view-a/s1', visible: false }],
  ]);
  calls = [];
  assert.equal(await command(A, 's1', 'setZoom', { factor: 'big' }), 'refused');
  assert.equal(await command(A, 's1', 'setZoom', { factor: 1e9 }), 'refused');
  assert.equal(await command(A, 's1', 'open', { url: 'https://example.com/' }), 'bad-action');
  assert.equal(await command(A, 's1', 'evaluateJavascript', {}), 'bad-action');
  assert.equal(calls.length, 0);
});

test('the native id grammar: local ids are short and never carry the separator', () => {
  assert.equal(surface.nativeSurfaceId('view-a', 's1'), 'view-a/s1');
  assert.equal(surface.nativeSurfaceId('view-a', 'smk3x-ab12cd'), 'view-a/smk3x-ab12cd', 'the Webviewer\'s id form');
  for (const bad of ['', 'a/b', 'x'.repeat(65), 'a b', 7, null]) assert.equal(surface.nativeSurfaceId('view-a', bad), null, String(bad));
  assert.equal(surface.nativeSurfaceId('', 's1'), null, 'no owner, no id');
  assert.equal(surface.safeHttpUrl('https://a.example/x'), 'https://a.example/x');
  assert.equal(surface.safeHttpUrl('javascript://a.example/%0aalert(1)'), null);
});

test('registry: native-surface-relay is listed with its secure baseline; native-host-bridge names the exception', () => {
  const relayEntry = core.securityOption('native-surface-relay')!;
  assert.ok(relayEntry, 'the entry exists');
  assert.deepEqual([relayEntry.class, relayEntry.secure, relayEntry.default, relayEntry.source], ['control', 'permission', 'permission', 'reserved']);
  assert.match(relayEntry.description, /native\.surface/);
  const door = core.securityOption('native-host-bridge')!;
  assert.match(door.description, /native-surface-relay/);
  assert.doesNotMatch(door.description, /never reaches host functions/, 'the old, untrue statement is gone');
});
