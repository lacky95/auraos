/**
 * The UI Anchor Registry (lib/presentation/anchors.ts, owner 2026-12-23) in
 * happy-dom: rect and isVisible resolution (display: contents, hidden, inert,
 * aria-hidden, visibility, detached, plain objects), watchAnchor's layout mode,
 * listAnchors, the re-export from the old notifications path, and the
 * contract: the shell's id list equals the SDK's SHELL_ANCHORS, and every id
 * is registered by the component that renders its element.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dom, flush, resetDom, setRect } from './dom.ts';

const A = await import('../src/lib/presentation/anchors.ts');
const old = await import('../src/lib/notifications/anchor.ts');
const { SHELL_ANCHORS } = await import('../../app-sdk/src/anchors.ts');
const doc = dom.document;
const $ = (id: string) => doc.getElementById(id) as unknown as HTMLElement;

test('the old notifications path re-exports the same registry', () => {
  assert.equal(old.registerAnchor, A.registerAnchor);
  assert.equal(old.watchAnchor, A.watchAnchor);
  assert.equal(old.NOTIFICATIONS_ANCHOR, 'notifications');
});

test('rect: the viewport box, or null when there is none', () => {
  resetDom('<div id="a"></div><div id="none" style="display:none"></div><div id="zero"></div>');
  const offs = [A.registerAnchorById('t.a', 'a'), A.registerAnchorById('t.none', 'none'), A.registerAnchorById('t.zero', 'zero')];
  setRect($('a'), { left: 10, top: 20, width: 30, height: 40 });
  assert.deepEqual(A.rect('t.a'), { left: 10, top: 20, width: 30, height: 40, right: 40, bottom: 60 });
  assert.equal(A.rect('t.zero'), null);
  assert.equal(A.rect('t.unknown'), null);
  A.registerAnchor('t.plain', { n: 1 });
  assert.equal(A.rect('t.plain'), null);
  // Detached: no rect, not visible.
  const el = $('a');
  el.remove();
  assert.equal(A.rect('t.a'), null);
  assert.equal(A.isVisible('t.a'), false);
  for (const off of offs) off();
});

test('rect: display: contents is the union of its children', () => {
  resetDom('<div id="bundle" style="display:contents"><span id="c1"></span><span id="c2"></span><span id="c3" style="display:none"></span></div>');
  setRect($('c1'), { left: 100, top: 0, width: 50, height: 30 });
  setRect($('c2'), { left: 160, top: 2, width: 40, height: 20 });
  const off = A.registerAnchorById('t.bundle', 'bundle');
  assert.deepEqual(A.rect('t.bundle'), { left: 100, top: 0, right: 200, bottom: 30, width: 100, height: 30 });
  assert.equal(A.isVisible('t.bundle'), true);
  off();
});

test('isVisible: displayed, sized, not hidden, inert or aria-hidden', () => {
  resetDom('<div id="wrap"><button id="b"></button></div><aside id="panel" aria-hidden="true"><input id="s"></aside>');
  setRect($('b'), { left: 0, top: 0, width: 20, height: 20 });
  setRect($('s'), { left: 0, top: 0, width: 20, height: 20 });
  const offs = [A.registerAnchorById('t.b', 'b'), A.registerAnchorById('t.s', 's')];
  assert.equal(A.isVisible('t.b'), true);
  assert.equal(A.isVisible('t.s'), false, 'inside a closed (aria-hidden) panel');
  $('panel').setAttribute('aria-hidden', 'false');
  assert.equal(A.isVisible('t.s'), true);
  $('wrap').setAttribute('inert', '');
  assert.equal(A.isVisible('t.b'), false, 'inert ancestor');
  $('wrap').removeAttribute('inert');
  $('wrap').hidden = true;
  assert.equal(A.isVisible('t.b'), false, 'hidden ancestor');
  $('wrap').hidden = false;
  $('b').style.visibility = 'hidden';
  assert.equal(A.isVisible('t.b'), false, 'visibility: hidden');
  $('b').style.visibility = '';
  setRect($('b'), { left: 0, top: 0, width: 0, height: 20 });
  assert.equal(A.isVisible('t.b'), false, 'zero width');
  assert.equal(A.isVisible('t.unknown'), false);
  for (const off of offs) off();
});

test('watchAnchor: element changes as before; with layout also box and visibility', async () => {
  resetDom('<div id="wrap"><button id="b"></button></div><button id="b2"></button>');
  setRect($('b'), { left: 0, top: 0, width: 20, height: 20 });
  const plain: unknown[] = [];
  const laid: unknown[] = [];
  const offPlain = A.watchAnchor('t.w', (el) => plain.push(el));
  const offLaid = A.watchAnchor('t.w', (el) => laid.push(el), { layout: true });
  const un = A.registerAnchorById('t.w', 'b');
  assert.deepEqual(plain, [null, $('b')]);
  assert.deepEqual(laid, [null, $('b')]);

  // Hiding an ancestor changes visibility: only the layout watcher hears it.
  $('wrap').hidden = true;
  await flush(); await flush();
  assert.equal(laid.length, 3);
  // A change that leaves box and visibility alone is not reported.
  $('wrap').setAttribute('data-x', '1');
  dom.dispatchEvent(new dom.Event('resize'));
  await flush(); await flush();
  assert.equal(laid.length, 3);
  // A new box, after a window resize.
  $('wrap').hidden = false;
  setRect($('b'), { left: 5, top: 0, width: 20, height: 20 });
  dom.dispatchEvent(new dom.Event('resize'));
  await flush(); await flush();
  assert.equal(laid.length, 4);
  assert.equal(plain.length, 2);

  // Re-pointed to a new element: both hear it; the old one is let go.
  setRect($('b2'), { left: 0, top: 0, width: 10, height: 10 });
  A.registerAnchorById('t.w', 'b2');
  assert.equal(plain.at(-1), $('b2'));
  assert.equal(laid.at(-1), $('b2'));
  const n = laid.length;
  $('wrap').hidden = true;
  await flush(); await flush();
  assert.equal(laid.length, n, 'no longer watching the old element');
  offPlain(); offLaid(); un();
  // Disposed: nothing more.
  A.registerAnchor('t.w', null);
  assert.equal(laid.length, n);
});

test('listAnchors: every registration with its resolution', () => {
  resetDom('<div id="l"></div>');
  setRect($('l'), { left: 1, top: 2, width: 3, height: 4 });
  const off = A.registerAnchorById('t.list', 'l');
  const row = A.listAnchors().find((r) => r.id === 't.list');
  assert.equal(row?.visible, true);
  assert.deepEqual(row?.rect, { left: 1, top: 2, width: 3, height: 4, right: 4, bottom: 6 });
  off();
  assert.equal(A.listAnchors().some((r) => r.id === 't.list'), false);
  // A page without the element registers nothing.
  A.registerAnchorById('t.missing', 'no-such-element')();
  assert.equal(A.getAnchor('t.missing'), null);
});

// ── the contract ───────────────────────────────────────────────────────────

const SOURCES = [
  'components/shell/StatusBar.astro',
  'components/shell/Dock.astro',
  'components/shell/LauncherOverlay.astro',
  'components/shell/ProcessManager.astro',
  'components/shell/notifications/NotificationButton.astro',
  'components/shell/notifications/NotificationCenter.astro',
  'components/shell/keyboard/KeyboardButton.astro',
  'desktop-pages/index.astro',
].map((rel) => ({ rel, src: readFileSync(new URL(`../src/${rel}`, import.meta.url), 'latin1') }));

test('the shell id list equals the SDK SHELL_ANCHORS', () => {
  assert.deepEqual([...A.SHELL_ANCHOR_IDS], SHELL_ANCHORS.map((a) => a.id));
});

test('every public id is registered by the component that renders its element', () => {
  const seen = new Map<string, string>();
  for (const { rel, src } of SOURCES) {
    // registerAnchorById('<id>', '<element id>'): the element is in the same file.
    for (const m of src.matchAll(/registerAnchorById\('([^']+)', '([^']+)'\)/g)) {
      const [, id, elementId] = m as unknown as [string, string, string];
      assert.ok(src.includes(`id="${elementId}"`), `${rel}: #${elementId} for ${id}`);
      assert.ok(!seen.has(id), `${id} registered twice (${seen.get(id)}, ${rel})`);
      seen.set(id, rel);
    }
    // registerAnchor('<id>', el): the element is the component's own.
    for (const m of src.matchAll(/registerAnchor\('(shell\.[^']+)'/g)) {
      const id = m[1]!;
      assert.ok(!seen.has(id), `${id} registered twice (${seen.get(id)}, ${rel})`);
      seen.set(id, rel);
    }
  }
  for (const id of A.SHELL_ANCHOR_IDS) assert.ok(seen.has(id), `${id} is not registered by any component`);
  for (const id of seen.keys()) {
    assert.ok((A.SHELL_ANCHOR_IDS as readonly string[]).includes(id), `${id} is registered but not in SHELL_ANCHORS`);
  }
  // The internal aliases stay registered next to their public ids.
  const button = SOURCES.find((s) => s.rel.endsWith('NotificationButton.astro'))!.src;
  const kb = SOURCES.find((s) => s.rel.endsWith('KeyboardButton.astro'))!.src;
  assert.match(button, /registerAnchor\(NOTIFICATIONS_ANCHOR, btn\)/);
  assert.match(kb, /registerAnchor\('keyboard', btn\)/);
});

test('the by-id registrations resolve once the layout has mounted', () => {
  // The layout's elements (by id, as the components render them), then the
  // components' registrations as written in their scripts.
  const calls = SOURCES.flatMap(({ src }) => [...src.matchAll(/registerAnchorById\('([^']+)', '([^']+)'\)/g)].map((m) => [m[1]!, m[2]!] as const));
  resetDom(calls.map(([, elementId]) => `<div id="${elementId}"></div>`).join(''));
  const offs = calls.map(([id, elementId]) => A.registerAnchorById(id, elementId));
  for (const [id, elementId] of calls) assert.equal(A.getAnchor(id), $(elementId), id);
  for (const off of offs) off();
});
