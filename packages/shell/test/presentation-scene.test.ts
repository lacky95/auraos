// lib/presentation: the ANDI scene as a projection of the rendered Shell.
// scene.ts (pure): z ranks, clipping, focus, change detection.
// occlusion.ts (DOM): Shell elements painted above a native slot body are
// found generically by hit testing (an overlay nobody registered still
// becomes a patch), dimming backdrops never do, and the registry adds
// overlays hit testing cannot see. happy-dom has no layout, so geometry and
// hit testing come from a fake environment.
//
//   cd packages/shell && npx tsx --test test/presentation-scene.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { andiSceneProblem } from '@aura/core/andi';
import { dom, resetDom } from './dom.ts';

const { buildScene, clipAll, insetForOwnChrome, roundOut, roundNear, sameScene, subtractRects } = await import('../src/lib/presentation/scene.ts');
const { elementsAbove, isBackdrop, alphaOf, compareStacking, sampleStep, discoverAboveRects } = await import('../src/lib/presentation/occlusion.ts');
type Env = import('../src/lib/presentation/occlusion.ts').OcclusionEnv;
type R = { x: number; y: number; width: number; height: number };

test('buildScene: z interleaves natives and their patches bottom to top; hidden natives are invisible', () => {
  const s = buildScene([
    { id: 'a#1', body: { x: 0, y: 28, width: 400, height: 300 }, above: [{ x: 300, y: 0, width: 400, height: 200 }] },
    { id: 'b#1', body: { x: 300, y: 128, width: 400, height: 300 }, above: [] },
    { id: 'c#1', body: null, above: [{ x: 0, y: 0, width: 10, height: 10 }] },
  ], 'b#1', 7, 1);
  assert.deepEqual(s.surfaces.map((x) => [x.id, x.z, x.visible]), [['a#1', 2, true], ['b#1', 4, true], ['c#1', 0, false]]);
  assert.deepEqual(s.patches, [{ rect: { x: 300, y: 28, width: 100, height: 172 }, z: 3 }], 'clipped to the body, between a and b');
  assert.equal(s.focus, 'b#1');
  assert.equal(s.serial, 7);
  assert.equal(andiSceneProblem(s), null, 'a valid ANDI scene');
});

test('buildScene: a clipped native keeps its full rect plus `clip` only with the ANDI 3 option; patches stay inside the clip', () => {
  const natives = [{
    id: 'a#1', body: { x: 0, y: 28, width: 300, height: 300 }, full: { x: -100, y: 28, width: 400, height: 300 },
    above: [{ x: -100, y: 40, width: 200, height: 20 }],
  }];
  const v3 = buildScene(natives, null, 1, 1, { clip: true });
  assert.deepEqual(v3.surfaces, [{ id: 'a#1', rect: { x: -100, y: 28, width: 400, height: 300 }, clip: { x: 0, y: 28, width: 300, height: 300 }, z: 2, visible: true }]);
  assert.deepEqual(v3.patches, [{ rect: { x: 0, y: 40, width: 100, height: 20 }, z: 3 }]);
  assert.equal(andiSceneProblem(v3, 3), null);
  assert.notEqual(andiSceneProblem(v3, 2), null, 'an ANDI 2 provider must not get it');
  const v2 = buildScene(natives, null, 1, 1);
  assert.deepEqual(v2.surfaces, [{ id: 'a#1', rect: { x: 0, y: 28, width: 300, height: 300 }, z: 2, visible: true }], 'ANDI 2: the shown part only');
  assert.equal(andiSceneProblem(v2, 2), null);
  const unclipped = buildScene([{ id: 'b', body: { x: 0, y: 0, width: 10, height: 10 }, above: [] }], null, 1, 1, { clip: true });
  assert.equal('clip' in unclipped.surfaces[0]!, false, 'no clip when nothing is clipped');
});

test('buildScene: focus on a hidden or unknown native is null', () => {
  const natives = [{ id: 'a', body: null, above: [] }];
  assert.equal(buildScene(natives, 'a', 1, 1).focus, null);
  assert.equal(buildScene(natives, 'x', 1, 1).focus, null);
});

test('clipAll drops empty, outside and contained pieces; rounding never leaves slivers', () => {
  const body = { x: 0, y: 0, width: 100, height: 100 };
  assert.deepEqual(clipAll([
    { x: 200, y: 0, width: 10, height: 10 },        // outside
    { x: 10, y: 10, width: 50, height: 50 },
    { x: 20, y: 20, width: 5, height: 5 },          // inside the previous one
  ], body), [{ x: 10, y: 10, width: 50, height: 50 }]);
  assert.deepEqual(roundOut({ x: 1.6, y: 2.2, width: 10.1, height: 3 }), { x: 1, y: 2, width: 11, height: 4 });
  assert.deepEqual(roundNear({ x: 1.6, y: 2.2, width: 10.1, height: 3 }), { x: 2, y: 2, width: 10, height: 3 });
});

test('sameScene ignores the serial only', () => {
  const a = buildScene([{ id: 'a', body: { x: 0, y: 0, width: 10, height: 10 }, above: [] }], null, 1, 1);
  assert.equal(sameScene(a, { ...a, serial: 2 }), true);
  assert.equal(sameScene(a, { ...a, serial: 2, focus: 'a' }), false);
  assert.equal(sameScene(null, a), false);
});

/** Elements by selector (`#id` or any selector), typed as a tuple of the same length. */
function pick<T extends string[]>(...sels: T): { [K in keyof T]: Element } {
  return sels.map((x) => dom.document.querySelector(x.startsWith('.') || x.startsWith('#') ? x : `#${x}`) as unknown as Element) as never;
}

/** Fake layout: rects and styles per element, hit testing by rect in reverse paint order (last = top). */
function fakeEnv(paintOrder: Element[], rects: Map<Element, R>, styles: Map<Element, Partial<CSSStyleDeclaration>> = new Map(), registry: string[] = []): Env {
  const base = { backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none', borderTopWidth: '0px', display: 'block', visibility: 'visible', opacity: '1', zIndex: 'auto' };
  return {
    hitTest: (x, y) => [...paintOrder].reverse().filter((el) => {
      const r = rects.get(el);
      return !!r && x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height;
    }),
    rectOf: (el) => rects.get(el) ?? { x: 0, y: 0, width: 0, height: 0 },
    styleOf: (el) => ({ ...base, ...(styles.get(el) ?? {}) }) as never,
    viewport: () => ({ width: 1280, height: 800 }),
    query: (sel) => registry.includes(sel) ? [...dom.document.querySelectorAll(sel)] as unknown as Element[] : [],
  };
}

test('an unregistered overlay above a native slot body becomes a patch (hit testing, no registry)', () => {
  resetDom(`<div id="layout"><div id="slot"><div id="chrome"></div><div id="body"></div></div></div>
    <div id="someone-elses-popup"><span id="label">hi</span></div>`);
  const [layout, slot, chrome, body, popup, label] = pick('layout', 'slot', 'chrome', 'body', 'someone-elses-popup', 'label');
  const rects = new Map<Element, R>([
    [layout, { x: 0, y: 0, width: 1280, height: 800 }],
    [slot, { x: 100, y: 100, width: 600, height: 400 }], [chrome, { x: 100, y: 100, width: 600, height: 28 }],
    [body, { x: 100, y: 128, width: 600, height: 372 }],
    [popup, { x: 600, y: 400, width: 300, height: 200 }], [label, { x: 610, y: 410, width: 20, height: 10 }],
  ]);
  const styles = new Map([[popup, { backgroundColor: 'rgb(20, 20, 20)' }]]);
  const env = fakeEnv([layout, slot, chrome, body, popup, label], rects, styles);
  const above = elementsAbove(slot, body, rects.get(body)!, env, () => false).others;
  assert.deepEqual(above, [{ x: 600, y: 400, width: 300, height: 200 }], 'widened from the label to the painted popup box');
  const scene = buildScene([{ id: 'n#1', body: rects.get(body)!, above }], null, 1, 1);
  assert.deepEqual(scene.patches, [{ rect: { x: 600, y: 400, width: 100, height: 100 }, z: 3 }]);
});

test('a dimming backdrop is not a patch; the dialog box above it is', () => {
  resetDom(`<div id="slot"><div id="body"></div></div><div id="backdrop"></div><div id="dialog"></div>`);
  const [slot, body, backdrop, dialog] = pick('slot', 'body', 'backdrop', 'dialog');
  const rects = new Map<Element, R>([
    [slot, { x: 0, y: 0, width: 800, height: 600 }], [body, { x: 0, y: 28, width: 800, height: 572 }],
    [backdrop, { x: 0, y: 0, width: 1280, height: 800 }], [dialog, { x: 300, y: 200, width: 400, height: 200 }],
  ]);
  const styles = new Map([[backdrop, { backgroundColor: 'rgba(0, 0, 0, 0.8)' }], [dialog, { backgroundColor: 'rgb(30, 30, 30)' }]]);
  const env = fakeEnv([slot, body, backdrop, dialog], rects, styles);
  assert.equal(isBackdrop(backdrop, env), true);
  assert.equal(isBackdrop(dialog, env), false);
  assert.deepEqual(elementsAbove(slot, body, rects.get(body)!, env, () => false).others, [{ x: 300, y: 200, width: 400, height: 200 }]);
});

test('an opaque full-viewport element above (full-size window, lock screen) is a patch', () => {
  resetDom(`<div id="slot"><div id="body"></div></div><div id="cover"></div>`);
  const [slot, body, cover] = pick('slot', 'body', 'cover');
  const rects = new Map<Element, R>([[slot, { x: 0, y: 0, width: 800, height: 600 }], [body, { x: 0, y: 28, width: 800, height: 572 }], [cover, { x: 0, y: 0, width: 1280, height: 800 }]]);
  const env = fakeEnv([slot, body, cover], rects, new Map([[cover, { backgroundColor: 'rgb(0, 0, 0)' }]]));
  assert.deepEqual(elementsAbove(slot, body, rects.get(body)!, env, () => false).others, [{ x: 0, y: 0, width: 1280, height: 800 }]);
});

test('registry overlays hit testing cannot see count only when stacked above', () => {
  resetDom(`<div id="slot"><div id="body"></div></div><div class="aura-vkb"></div>`);
  const [slot, body, kb] = pick('#slot', '#body', '.aura-vkb');
  const rects = new Map<Element, R>([[slot, { x: 0, y: 0, width: 800, height: 600 }], [body, { x: 0, y: 28, width: 800, height: 572 }], [kb, { x: 0, y: 500, width: 800, height: 300 }]]);
  // Not in the paint order: pointer-events: none, invisible to hit testing.
  const env = fakeEnv([slot, body], rects, new Map(), ['.aura-vkb']);
  assert.deepEqual(elementsAbove(slot, body, rects.get(body)!, env, () => true).others, [{ x: 0, y: 500, width: 800, height: 300 }]);
  assert.deepEqual(elementsAbove(slot, body, rects.get(body)!, env, () => false).others, []);
});

test('stacking: z-index chain first, then document order', () => {
  resetDom(`<div id="a"></div><div id="b"></div><div id="c"></div>`);
  const [a, b, c] = pick('a', 'b', 'c');
  const env = fakeEnv([], new Map(), new Map([[a, { zIndex: '20' }], [b, { zIndex: '10' }], [c, { zIndex: '10' }]]));
  assert.ok(compareStacking(a, b, env) > 0);
  assert.ok(compareStacking(c, b, env) > 0, 'same z: later in the document paints above');
  assert.equal(alphaOf('transparent'), 0);
  assert.equal(alphaOf('rgba(0, 0, 0, 0.5)'), 0.5);
  assert.equal(alphaOf('rgb(1, 2, 3)'), 1);
});

test('the native slot\'s own edge zones inset the surface; its corner grip stays a patch; other windows stay patches', () => {
  resetDom(`<div id="slot"><div id="chrome"></div><div id="body"></div><div id="rs"></div><div id="re"></div><div id="rw"></div><div id="rse"></div></div><div id="other"></div>`);
  const [slot, chrome, body, rs, re, rw, rse, other] = pick('slot', 'chrome', 'body', 'rs', 're', 'rw', 'rse', 'other');
  // Body 201,199 558x370 (as observed live); free-window handles over it.
  const rects = new Map<Element, R>([
    [slot, { x: 200, y: 170, width: 560, height: 400 }], [chrome, { x: 201, y: 171, width: 558, height: 28 }],
    [body, { x: 201, y: 199, width: 558, height: 370 }],
    [rs, { x: 210, y: 563, width: 540, height: 7 }], [re, { x: 754, y: 180, width: 6, height: 380 }],
    [rw, { x: 200, y: 180, width: 6, height: 380 }], [rse, { x: 746, y: 555, width: 14, height: 15 }],
    [other, { x: 600, y: 300, width: 300, height: 100 }],
  ]);
  const env = fakeEnv([slot, chrome, body, rs, re, rw, rse, other], rects, new Map([[other, { backgroundColor: 'rgb(9, 9, 9)' }]]));
  const found = elementsAbove(slot, body, rects.get(body)!, env, () => false);
  assert.equal(found.own.length, 4, 'all four handles are found, thin edges included');
  assert.deepEqual(found.others, [{ x: 600, y: 300, width: 300, height: 100 }]);
  const own = insetForOwnChrome(rects.get(body)!, found.own);
  assert.deepEqual(own.body, { x: 206, y: 199, width: 548, height: 364 }, 'left 5, right 5, bottom 6 px of chrome excluded');
  assert.deepEqual(own.patches, [{ x: 746, y: 555, width: 13, height: 14 }], 'the corner grip stays above the surface');
  const scene = buildScene([{ id: 'n#1', body: own.body, above: [...found.others, ...own.patches] }], null, 1, 1);
  assert.deepEqual(scene.surfaces[0]!.rect, own.body);
  assert.deepEqual(scene.patches.map((p) => p.z), [3, 3]);
  assert.ok(scene.patches.every((p) => p.rect.x >= 206 && p.rect.x + p.rect.width <= 754), 'patches clipped to the inset surface');
});

test('limitation: an unregistered element smaller than the grid step, between sample points, is missed', () => {
  resetDom(`<div id="slot"><div id="body"></div></div><div id="dot"></div>`);
  const [slot, body, dot] = pick('slot', 'body', 'dot');
  const bodyRect = { x: 0, y: 0, width: 600, height: 400 };
  const step = sampleStep(bodyRect.width, bodyRect.height);
  // 4x4 px in the middle of a grid cell's corner gap: no sample point lands on it.
  const rects = new Map<Element, R>([[slot, bodyRect], [body, bodyRect], [dot, { x: step * 3 + 1, y: step * 3 + 1, width: 4, height: 4 }]]);
  const env = fakeEnv([slot, body, dot], rects, new Map([[dot, { backgroundColor: 'rgb(1, 1, 1)' }]]));
  assert.deepEqual(elementsAbove(slot, body, bodyRect, env, () => true).others, [], 'documented limitation (occlusion.ts)');
  // The same element on a sample point is found.
  rects.set(dot, { x: step * 3 + step / 2 - 2, y: step * 3 + step / 2 - 2, width: 4, height: 4 });
  assert.equal(elementsAbove(slot, body, bodyRect, env, () => true).others.length, 1);
});

// ---- ANDI 4 window hierarchy: child extents in the scene ----

const area = (rs: R[]) => rs.reduce((s, r) => s + r.width * r.height, 0);
const covered = (patches: { rect: R }[], x: number, y: number) =>
  patches.some(({ rect: r }) => x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height);

test('subtractRects: disjoint pieces of a rect minus holes', () => {
  const r = { x: 0, y: 0, width: 100, height: 100 };
  assert.deepEqual(subtractRects(r, []), [r]);
  assert.deepEqual(subtractRects(r, [{ x: -10, y: -10, width: 200, height: 200 }]), []);
  const pieces = subtractRects(r, [{ x: 20, y: 20, width: 10, height: 10 }]);
  assert.equal(area(pieces), 100 * 100 - 100);
  assert.deepEqual(subtractRects(r, [{ x: 200, y: 0, width: 5, height: 5 }]), [r]);
});

test('hierarchy: Shell UI above an activity is patched over its dialog beyond the body (slot above and overlay)', () => {
  const body = { x: 100, y: 100, width: 600, height: 400 };
  const dialog = { x: 400, y: 50, width: 500, height: 600 };      // extends right, above and below the body
  const slotAbove = { x: 800, y: 100, width: 400, height: 300 };  // a window stacked above the activity
  const dock = { x: 0, y: 620, width: 1280, height: 60 };          // overlay
  const scene = buildScene([{ id: 'a', body, above: [dock], slotsAbove: [slotAbove], ownAbove: [], dialogs: [dialog], popups: [] }], null, 1, 1);
  assert.ok(covered(scene.patches, 850, 200), 'the slot above covers the dialog outside the body');
  assert.ok(covered(scene.patches, 500, 630), 'the dock covers the dialog');
  assert.ok(!covered(scene.patches, 50, 630), 'nothing patched outside the native area');
  assert.ok(scene.patches.every((p) => p.z === 3));
  // Without hierarchy data (older provider): only the body counts.
  const old = buildScene([{ id: 'a', body, above: [dock, slotAbove] }], null, 1, 1);
  assert.ok(!covered(old.patches, 850, 200) && !covered(old.patches, 500, 630));
});

test('hierarchy: popups are not holed by window slots or own grips, but overlays stay above them', () => {
  const a = { x: 0, y: 0, width: 640, height: 700 };
  const b = { x: 640, y: 0, width: 640, height: 700 };
  const menu = { x: 560, y: 40, width: 200, height: 300 };        // a's menu crossing into b
  const bFrame = { x: 620, y: 0, width: 680, height: 30 };        // b's slot (title bar) over a's area
  const toast = { x: 700, y: 300, width: 200, height: 80 };       // overlay over the menu
  const grip = { x: 620, y: 300, width: 20, height: 20 };         // a's own corner grip, under the menu
  const scene = buildScene([
    { id: 'a', body: a, above: [], slotsAbove: [bFrame], ownAbove: [grip], dialogs: [], popups: [menu] },
    { id: 'b', body: b, above: [toast], slotsAbove: [], ownAbove: [], dialogs: [], popups: [] },
  ], null, 1, 1);
  const forA = scene.patches.filter((p) => p.z === 3);
  assert.ok(!covered(forA, 600, 41), 'b\'s frame is not patched over a\'s menu');
  assert.ok(covered(forA, 630, 10), 'b\'s frame still covers a where there is no menu');
  assert.ok(!covered(forA, 630, 310), 'a\'s own grip is not patched over its menu');
  assert.ok(covered(scene.patches.filter((p) => p.z === 5), 750, 320), 'the toast (overlay) stays above the menu');
});

test('hierarchy: own chrome is never patched over the activity\'s own dialog', () => {
  const body = { x: 100, y: 100, width: 600, height: 400 };
  const dialog = { x: 300, y: 200, width: 200, height: 150 };
  const grip = { x: 680, y: 480, width: 20, height: 20 };
  const inside = { x: 350, y: 250, width: 20, height: 20 };      // an own element over the dialog
  const scene = buildScene([{ id: 'a', body, above: [], slotsAbove: [], ownAbove: [grip, inside], dialogs: [dialog], popups: [] }], null, 1, 1);
  assert.ok(covered(scene.patches, 690, 490), 'grip outside the dialog stays');
  assert.ok(!covered(scene.patches, 355, 255), 'nothing of its own over the dialog');
});

test('hierarchy discovery: elements stacked above the slot where a child lies outside the body', () => {
  resetDom(`<div id="wall"></div><div id="layout"><div id="slot" style="z-index:10"><div id="body"></div></div><div id="other" style="z-index:11"></div></div>
    <div id="dock" style="z-index:50"><span id="icon"></span></div>`);
  const [wall, layout, slot, body, other, dock, icon] = pick('wall', 'layout', 'slot', 'body', 'other', 'dock', 'icon');
  const rects = new Map<Element, R>([
    [wall, { x: 0, y: 0, width: 1280, height: 800 }], [layout, { x: 0, y: 0, width: 1280, height: 740 }],
    [slot, { x: 100, y: 100, width: 600, height: 400 }], [body, { x: 100, y: 128, width: 600, height: 372 }],
    [other, { x: 650, y: 300, width: 300, height: 300 }],
    [dock, { x: 0, y: 740, width: 1280, height: 60 }], [icon, { x: 300, y: 750, width: 40, height: 40 }],
  ]);
  const styles = new Map<Element, Partial<CSSStyleDeclaration>>([
    [wall, { backgroundColor: 'rgb(1, 1, 1)' }], [dock, { backgroundColor: 'rgb(9, 9, 9)', zIndex: '50' }],
    [slot, { zIndex: '10' }], [other, { zIndex: '11', backgroundColor: 'rgb(2, 2, 2)' }],
  ]);
  const env = fakeEnv([wall, layout, slot, body, other, dock, icon], rects, styles);
  const isAbove = (el: Element) => compareStacking(el, slot, env) > 0;
  const dialog = { x: 250, y: 450, width: 500, height: 330 };   // reaches over the dock and the other slot
  const found = discoverAboveRects(slot, [dialog], env, isAbove, [slot, other]);
  assert.deepEqual(found, [dock], 'the dock (widened from its icon); not the wallpaper, the layout or another slot');
});
