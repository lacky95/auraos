/**
 * The presentation arbiter (lib/presentation/arbiter.ts, owner 2026-12-23):
 * the classes and their order (lock > security > system > app), waiting,
 * pausing, the focus rule, the surfaces it watches in the page itself (the
 * lock screen, the owner dialog), the D17 query of lib/shellDialog.ts and the
 * occlusion of native surfaces. Plus the layer table against tokens.css.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dom, resetDom } from './dom.ts';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const {
  register, isBlocked, mayTakeFocus, activeSurfaces, registeredSurfaces, occluderOf, onPresentationChange,
  lockActive, resetPresentationForTests, OWNER_ONLY_ATTR,
} = await import('../src/lib/presentation/arbiter.ts');
const { LAYERS, layerToken, layerVar } = await import('../src/lib/presentation/layers.ts');
const { openShellDialog, SHELL_DIALOG_SELECTOR } = await import('../src/lib/shellDialog.ts');
const nativeSurface = await import('../src/lib/nativeSurface.ts');

const doc = dom.document;
const tick = () => new Promise((r) => setTimeout(r, 0));
const LOCK = '<div id="lockscreen" aria-hidden="true"></div>';
const OWNER = '<dialog id="aura-owner-password" data-aura-keyboard-host></dialog>';
const setLock = async (on: boolean) => {
  doc.getElementById('lockscreen')!.setAttribute('aria-hidden', on ? 'false' : 'true');
  await tick();
};

beforeEach(() => {
  resetPresentationForTests();
  resetDom(LOCK + OWNER);
});

test('layers: one table, the same values as the tokens in styles/tokens.css', () => {
  const css = read('../src/styles/tokens.css');
  for (const [name, z] of Object.entries(LAYERS)) {
    const token = layerToken(name as keyof typeof LAYERS);
    const m = css.match(new RegExp(`${token}:\\s*(\\d+);`));
    assert.ok(m, `${token} is in tokens.css`);
    assert.equal(Number(m![1]), z, `${token} is ${z}`);
  }
  assert.equal(layerToken('floatDialog'), '--aura-z-float-dialog');
  assert.equal(layerVar('lock'), 'var(--aura-z-lock, 2000)');
  const order = Object.values(LAYERS);
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'listed bottom to top');
  assert.equal(LAYERS.appOverlay, 1300);
  assert.ok(LAYERS.appOverlay < LAYERS.systemModal && LAYERS.systemModal < LAYERS.lock);
  // The surfaces the presentation work touched use them.
  assert.match(read('../src/components/shell/nativeDialog.tsx'), /zIndex: layerVar\('shellDialog'\)/);
});

test('priority: a surface waits while a higher class is active; an exclusive one also behind its own class', () => {
  const app = register({ id: 'app-1', cls: 'app' });
  const sys = register({ id: 'sys-1', cls: 'system', exclusive: true, modal: true });
  const sys2 = register({ id: 'sys-2', cls: 'system', exclusive: true, modal: true });
  const native = register({ id: 'native', cls: 'system' });
  assert.equal(isBlocked('app'), false);
  assert.equal(isBlocked('system'), false);
  sys.setActive(true);
  assert.equal(isBlocked('app'), true, 'app waits behind a system dialog');
  assert.equal(sys.blocked(), false, 'never behind itself');
  assert.equal(sys2.blocked(), true, 'one exclusive shell dialog of a class at a time');
  assert.equal(native.blocked(), false, 'a non-exclusive one of the same class does not wait');
  assert.equal(isBlocked('security'), false, 'the owner dialog never waits for a system one');
  sys.setActive(false);
  assert.equal(sys2.blocked(), false);
  assert.equal(app.blocked(), false);
  doc.getElementById('aura-owner-password')!.setAttribute('open', '');
  assert.equal(sys2.blocked(), true, 'everything below security waits behind the owner dialog');
  assert.deepEqual(activeSurfaces().map((s) => s.id), ['owner-dialog']);
});

test('pausing: a higher class pauses app surfaces (onPause), lock pauses everything; the order of activeSurfaces', async () => {
  const heard: Array<[string, boolean]> = [];
  const app = register({ id: 'overlay:io.x:1', cls: 'app', onPause: (p) => heard.push(['app', p]) });
  const sys = register({ id: 'sys', cls: 'system', onPause: (p) => heard.push(['sys', p]) });
  app.setActive(true);
  assert.equal(app.paused, false);
  sys.setActive(true);
  assert.equal(app.paused, true, 'an overlay hides and goes inert while a dialog is up');
  assert.equal(sys.paused, false, 'a system surface is not paused by its own class');
  sys.setActive(false);
  assert.equal(app.paused, false);
  sys.setActive(true);
  await setLock(true);
  assert.equal(lockActive(), true);
  assert.equal(sys.paused, true, 'the lock pauses everything else');
  assert.equal(app.paused, true);
  assert.deepEqual(activeSurfaces().map((s) => s.id), ['lockscreen', 'sys', 'overlay:io.x:1'], 'highest class first');
  for (const c of ['app', 'system', 'security'] as const) assert.equal(isBlocked(c), true, `${c} waits behind the lock`);
  assert.equal(isBlocked('lock'), false);
  await setLock(false);
  assert.equal(sys.paused, false);
  assert.equal(app.paused, true, 'still behind the system surface');
  assert.deepEqual(heard, [['app', true], ['app', false], ['app', true], ['sys', true], ['sys', false]]);
});

test('focus: nothing below security takes the focus while the owner dialog is open; nothing under the lock', async () => {
  const owner = doc.getElementById('aura-owner-password') as unknown as HTMLDialogElement;
  assert.equal(mayTakeFocus('system'), true);
  owner.showModal();
  assert.equal(mayTakeFocus('system'), false);
  assert.equal(mayTakeFocus('app'), false);
  assert.equal(mayTakeFocus('security'), true);
  owner.close();
  assert.equal(mayTakeFocus('system'), true);
  await setLock(true);
  assert.equal(mayTakeFocus('security'), false);
  assert.equal(mayTakeFocus('lock'), true);
});

test('the owner dialog counts from the page itself, whatever order modules load in; close is reported at once', () => {
  const owner = doc.getElementById('aura-owner-password') as unknown as HTMLDialogElement;
  let changes = 0;
  const off = onPresentationChange(() => { changes++; });
  assert.ok(registeredSurfaces({ above: 'system' }).some((s) => s.id === 'owner-dialog'), 'registered while in the page');
  owner.showModal();
  assert.equal(activeSurfaces({ cls: 'security' })[0]?.spec.element?.(), owner);
  const before = changes;
  owner.close();
  assert.equal(changes, before + 1, 'the close event reports synchronously');
  off();
  resetDom(LOCK);
  assert.equal(registeredSurfaces({ above: 'system' }).some((s) => s.id === 'owner-dialog'), false, 'gone with its element');
});

test('D17: openShellDialog asks the arbiter; any owner-only surface counts, and the page mark serves the inline receiver', async () => {
  assert.equal(openShellDialog(), null);
  const owner = doc.getElementById('aura-owner-password') as unknown as HTMLDialogElement;
  owner.showModal();
  assert.equal(openShellDialog(), owner);
  owner.close();
  assert.equal(openShellDialog(), null);
  resetDom(LOCK + '<div id="future"></div>');
  const future = doc.getElementById('future') as unknown as Element;
  const s = register({ id: 'future-secure', cls: 'security', element: () => future });
  s.setActive(true);
  assert.equal(openShellDialog() as unknown, future, 'a future security surface counts too');
  assert.equal(doc.documentElement.hasAttribute(OWNER_ONLY_ATTR), true);
  assert.ok(doc.querySelector(SHELL_DIALOG_SELECTOR), 'the receiver selector matches the page mark');
  s.setActive(false);
  assert.equal(doc.documentElement.hasAttribute(OWNER_ONLY_ATTR), false);
  const sys = register({ id: 'sys', cls: 'system', element: () => future });
  sys.setActive(true);
  assert.equal(openShellDialog(), null, 'a system dialog is not an owner-only one');
});

test('occlusion: a modal surface covers any rect, another only where its box is; paused ones cover nothing', async () => {
  resetDom(LOCK + '<div id="ov" style="position:fixed;left:0;top:0;width:100px;height:100px"></div>');
  const ov = doc.getElementById('ov') as unknown as HTMLElement;
  const rect = { x: 500, y: 500, width: 100, height: 100 };
  const overlay = register({ id: 'overlay:io.x:1', cls: 'app', label: 'appOverlay', element: () => ov });
  overlay.setActive(true);
  ov.getBoundingClientRect = () => ({ left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100, x: 0, y: 0 }) as unknown as DOMRect;
  assert.equal(occluderOf(rect), null, 'elsewhere');
  assert.equal(occluderOf({ x: 50, y: 50, width: 10, height: 10 }), 'appOverlay');
  const dlg = register({ id: 'last-window', cls: 'system', modal: true });
  dlg.setActive(true);
  assert.equal(occluderOf(rect), 'last-window', 'a modal dialog covers everything');
  dlg.setActive(false);
  const sys = register({ id: 'sys2', cls: 'system' });
  sys.setActive(true);
  assert.equal(occluderOf({ x: 50, y: 50, width: 10, height: 10 }), null, 'a paused overlay covers nothing');
  sys.setActive(false);
  // lib/nativeSurface.ts asks the arbiter first: the native dialogs its selectors missed.
  dlg.setActive(true);
  assert.equal(nativeSurface.occluderOf(rect), 'last-window');
  dlg.setActive(false);
  await setLock(true);
  assert.equal(nativeSurface.occluderOf(rect), 'lockscreen');
});

test('register: the same id again replaces the old entry; unregister of a replaced handle does nothing', () => {
  const a = register({ id: 'native-dialog:about', cls: 'system' });
  a.setActive(true);
  const b = register({ id: 'native-dialog:about', cls: 'system' });
  assert.equal(activeSurfaces({ cls: 'system' }).length, 0, 'the new one starts hidden');
  b.setActive(true);
  a.unregister();
  a.setActive(false);
  assert.equal(activeSurfaces({ cls: 'system' })[0]?.id, 'native-dialog:about');
  b.unregister();
  assert.equal(activeSurfaces().length, 0);
});

test('a listener that changes a surface does not nest the round', () => {
  const a = register({ id: 'a', cls: 'system' });
  const b = register({ id: 'b', cls: 'app' });
  let calls = 0;
  onPresentationChange(() => { calls++; if (a.active && !b.active) b.setActive(true); });
  a.setActive(true);
  assert.equal(b.active, true);
  assert.equal(b.paused, true);
  assert.equal(calls, 2, 'one round per change, re-run once');
});
