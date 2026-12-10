// lib/presentation/frame.ts: the per-frame geometry pass of the scene
// publisher. It must never hit test (that is discovery's job, run only on
// structural changes) and must stay far below the 2 ms frame budget.
//
//   cd packages/shell && npx tsx --test test/presentation-frame.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dom, resetDom } from './dom.ts';

const { measureFrame, compareSlots } = await import('../src/lib/presentation/frame.ts');
const { discoverAbove } = await import('../src/lib/presentation/occlusion.ts');
const { buildScene } = await import('../src/lib/presentation/scene.ts');
type R = { x: number; y: number; width: number; height: number };

function layout(): { slots: Element[]; native: Element; body: Element; web: Element; grip: Element; edge: Element; overlay: Element } {
  resetDom(`<div id="dynamic-layout">
      <div id="native" class="app-slot" data-view-id="n" style="z-index: 11"><div id="body"></div><div id="edge"></div><div id="grip"></div></div>
      <div id="web" class="app-slot" data-view-id="w" style="z-index: 12"><iframe></iframe></div>
      <div id="low" class="app-slot" data-view-id="l" style="z-index: 10"></div>
    </div><div id="overlay"></div>`);
  const q = (id: string) => dom.document.getElementById(id) as unknown as Element;
  return {
    slots: ['native', 'web', 'low'].map(q), native: q('native'), body: q('body'), web: q('web'),
    grip: q('grip'), edge: q('edge'), overlay: q('overlay'),
  };
}

test('per frame: slots above, cached overlays and own chrome, with no hit testing at all', () => {
  const l = layout();
  const rects = new Map<Element, R>([
    [l.native, { x: 200, y: 170, width: 560, height: 400 }], [l.body, { x: 201, y: 199, width: 558, height: 370 }],
    [l.edge, { x: 754, y: 180, width: 6, height: 380 }], [l.grip, { x: 746, y: 555, width: 14, height: 15 }],
    [l.web, { x: 600, y: 100, width: 400, height: 200 }], [l.slots[2]!, { x: 0, y: 0, width: 800, height: 600 }],
    [l.overlay, { x: 0, y: 500, width: 300, height: 100 }],
  ]);
  const rectOf = (el: Element) => rects.get(el) ?? { x: 0, y: 0, width: 0, height: 0 };
  const m = measureFrame([{ id: 'n#1', slot: l.native, body: l.body, others: [l.overlay], own: [l.edge, l.grip] }], l.slots, rectOf);
  assert.deepEqual(m[0]!.body, { x: 201, y: 199, width: 553, height: 370 }, 'right edge zone inset');
  assert.deepEqual(m[0]!.above, [
    { x: 600, y: 100, width: 400, height: 200 },   // the web window above (z 12); the lower one (z 10) is not
    { x: 0, y: 500, width: 300, height: 100 },     // cached overlay
    { x: 746, y: 555, width: 13, height: 14 },     // corner grip (buildScene clips it to the inset body)
  ]);
  const scene = buildScene(m, null, 1, 1);
  assert.equal(scene.patches.length, 3);
  assert.ok(scene.patches.every((p) => p.rect.x + p.rect.width <= 754));
});

test('per frame: a body partly outside its clipping ancestor reports the shown part and the full (inset) body', () => {
  const l = layout();
  const clip = dom.document.getElementById('dynamic-layout') as unknown as Element;
  const rects = new Map<Element, R>([
    [clip, { x: 0, y: 0, width: 800, height: 600 }], [l.native, { x: -151, y: 100, width: 402, height: 331 }],
    [l.body, { x: -150, y: 129, width: 400, height: 301 }], [l.edge, { x: 244, y: 139, width: 6, height: 281 }],
  ]);
  const rectOf = (el: Element) => rects.get(el) ?? { x: 0, y: 0, width: 0, height: 0 };
  const m = measureFrame([{ id: 'n', slot: l.native, body: l.body, others: [], own: [l.edge], clips: [clip] }], l.slots, rectOf)[0]!;
  assert.deepEqual(m.full, { x: -150, y: 129, width: 394, height: 301 }, 'whole body, right edge zone inset');
  assert.deepEqual(m.body, { x: 0, y: 129, width: 244, height: 301 }, 'what the desktop area shows of it');
  rects.set(l.body, { x: 10, y: 129, width: 400, height: 301 });
  rects.set(l.edge, { x: 404, y: 139, width: 6, height: 281 });
  const inside = measureFrame([{ id: 'n', slot: l.native, body: l.body, others: [], own: [l.edge], clips: [clip] }], l.slots, rectOf)[0]!;
  assert.equal(inside.full, undefined, 'not clipped: no separate full rect');
  rects.set(l.body, { x: -900, y: 129, width: 400, height: 301 });
  assert.equal(measureFrame([{ id: 'n', slot: l.native, body: l.body, others: [], own: [], clips: [clip] }], l.slots, rectOf)[0]!.body, null, 'fully clipped: not shown');
});

test('per frame: raising a window (inline z-index) reorders at once, without rediscovery', () => {
  const l = layout();
  assert.ok(compareSlots(l.web, l.native) > 0);
  (l.native as HTMLElement).style.zIndex = '13';
  assert.ok(compareSlots(l.web, l.native) < 0);
  const rectOf = (el: Element) => (el === l.body || el === l.web ? { x: 0, y: 0, width: 100, height: 100 } : { x: 0, y: 0, width: 0, height: 0 });
  assert.deepEqual(measureFrame([{ id: 'n', slot: l.native, body: l.body, others: [], own: [] }], l.slots, rectOf)[0]!.above, []);
});

test('discovery skips parts of other windows (slots are tracked whole per frame)', () => {
  const l = layout();
  const iframe = l.web.querySelector('iframe')!;
  const rects = new Map<Element, R>([[l.native, { x: 0, y: 0, width: 400, height: 300 }], [l.body, { x: 0, y: 28, width: 400, height: 272 }], [iframe, { x: 100, y: 100, width: 200, height: 100 }]]);
  const env = {
    hitTest: (x: number, y: number) => {
      const r = rects.get(iframe)!;
      const onIframe = x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height;
      return onIframe ? [iframe, l.web, l.body, l.native] : [l.body, l.native];
    },
    rectOf: (el: Element) => rects.get(el) ?? { x: 0, y: 0, width: 0, height: 0 },
    styleOf: () => ({ backgroundColor: 'rgb(0, 0, 0)', backgroundImage: 'none', borderTopWidth: '0px', display: 'block', visibility: 'visible', opacity: '1', zIndex: 'auto' }) as never,
    viewport: () => ({ width: 1280, height: 800 }),
    query: () => [],
  };
  assert.deepEqual(discoverAbove(l.native, l.body, rects.get(l.body)!, env, () => true, l.slots), { others: [], own: [] });
  assert.ok(discoverAbove(l.native, l.body, rects.get(l.body)!, env, () => true).others.includes(iframe), 'without the slot list it would be found');
});

test('budget: one per-frame pass with 10 windows and 5 overlays costs far below 2 ms', () => {
  const l = layout();
  const slots = [...l.slots];
  for (let i = 0; i < 10; i++) { const d = dom.document.createElement('div'); d.style.zIndex = String(20 + i); dom.document.getElementById('dynamic-layout')!.appendChild(d); slots.push(d as unknown as Element); }
  const overlays = Array.from({ length: 5 }, () => dom.document.createElement('div') as unknown as Element);
  let calls = 0;
  const rectOf = (el: Element) => { calls++; return el === l.body ? { x: 201, y: 199, width: 657, height: 425 } : { x: 300, y: 300, width: 50, height: 50 }; };
  const input = [{ id: 'n', slot: l.native, body: l.body, others: overlays, own: [l.edge, l.grip] }];
  const N = 500;
  const t0 = performance.now();
  for (let i = 0; i < N; i++) measureFrame(input, slots, rectOf);
  const per = (performance.now() - t0) / N;
  assert.ok(per < 0.5, `per frame ${per.toFixed(3)} ms (fake rects; real getBoundingClientRect adds ~µs each)`);
  // Rect reads only: the body, the slots above the native (10 + web), 5 overlays, 2 own elements.
  assert.equal(calls / N, 1 + 11 + 5 + 2);
});

test('budget: a resize gesture (body and own chrome change every frame) stays rect-only and far below 2 ms', () => {
  const l = layout();
  let w = 558;
  let calls = 0;
  const rectOf = (el: Element) => {
    calls++;
    if (el === l.body) return { x: 201, y: 199, width: w, height: 370 + (w - 558) / 2 };
    if (el === l.edge) return { x: 201 + w - 5, y: 180, width: 6, height: 380 };
    if (el === l.grip) return { x: 201 + w - 13, y: 555, width: 14, height: 15 };
    return { x: 0, y: 0, width: 0, height: 0 };
  };
  const input = [{ id: 'n', slot: l.native, body: l.body, others: [], own: [l.edge, l.grip] }];
  const t0 = performance.now();
  const N = 500;
  let lastBody = null as null | R;
  for (let i = 0; i < N; i++, w++) lastBody = measureFrame(input, l.slots, rectOf)[0]!.body;
  const per = (performance.now() - t0) / N;
  assert.ok(per < 0.5, `per frame ${per.toFixed(3)} ms`);
  assert.equal(lastBody!.width, 558 + N - 1 - 5, 'body and edge inset follow the size of this very frame');
  assert.equal(calls / N, 1 + 1 + 2, 'body, the web window above, 2 own elements: rect reads only');
});

test('per frame with hierarchy (ANDI 4): slots, overlays and own grips stay apart; children pass through', () => {
  const l = layout();
  const rects = new Map<Element, R>([
    [l.native, { x: 200, y: 170, width: 560, height: 400 }], [l.body, { x: 201, y: 199, width: 558, height: 370 }],
    [l.edge, { x: 754, y: 180, width: 6, height: 380 }], [l.grip, { x: 746, y: 555, width: 14, height: 15 }],
    [l.web, { x: 600, y: 100, width: 400, height: 200 }], [l.slots[2]!, { x: 0, y: 0, width: 800, height: 600 }],
    [l.overlay, { x: 0, y: 500, width: 300, height: 100 }],
  ]);
  const rectOf = (el: Element) => rects.get(el) ?? { x: 0, y: 0, width: 0, height: 0 };
  const dialog = { x: 300, y: 100, width: 500, height: 600 };
  const m = measureFrame([{ id: 'n#1', slot: l.native, body: l.body, others: [l.overlay], own: [l.edge, l.grip],
    children: { dialogs: [dialog], popups: [] } }], l.slots, rectOf);
  assert.deepEqual(m[0]!.above, [{ x: 0, y: 500, width: 300, height: 100 }]);
  assert.deepEqual(m[0]!.slotsAbove, [{ x: 600, y: 100, width: 400, height: 200 }]);
  assert.deepEqual(m[0]!.ownAbove, [{ x: 746, y: 555, width: 13, height: 14 }]);
  assert.deepEqual(m[0]!.dialogs, [dialog]);
  const scene = buildScene(m, null, 1, 1);
  // the web window above also covers the dialog above the body
  assert.ok(scene.patches.some((p) => p.rect.y < 199 && p.rect.x >= 600));
});
