// Free Window `beginPointerGesture`: a move or resize the user started inside
// an activity's content (a native window's own title bar or border, ANDI 3
// move-requested / resize-requested). There is no pointerdown in the Shell
// document: document-level motion drives it, the first release or the
// returned function ends it. The activity's own size limits are honoured,
// and the desktop edge never stops or shrinks it.
//
//   cd packages/shell && npx tsx --test test/layout-free-window-external.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dom, resetDom } from './dom.ts';

const { createFreeWindow } = await import('../src/lib/layout/strategies/freeWindow/index.ts');
type Types = typeof import('../src/lib/layout/types.ts');
type LayoutHost = import('../src/lib/layout/types.ts').LayoutHost;
type LayoutViewInfo = import('../src/lib/layout/types.ts').LayoutViewInfo;
void (0 as unknown as Types);

const frame = () => new Promise((r) => dom.requestAnimationFrame(() => r(undefined)));

function setup(limits?: LayoutViewInfo['sizeLimits']) {
  resetDom(`<div id="dynamic-layout"><div class="app-slot" data-view-id="v1"><div class="slot-chrome"></div><div class="slot-body"></div></div></div><div id="overlay"></div>`);
  const container = dom.document.getElementById('dynamic-layout') as unknown as HTMLElement;
  Object.defineProperty(container, 'clientWidth', { value: 1000 });
  Object.defineProperty(container, 'clientHeight', { value: 700 });
  const slot = container.querySelector('.app-slot') as HTMLElement;
  let state: Record<string, unknown> = { rects: { v1: { x: 100, y: 100, w: 400, h: 300, z: 10 } } };
  const view: LayoutViewInfo = { viewId: 'v1', appId: 'a', title: 'A', minimized: false, isFocused: true, sizeLimits: limits };
  const host: LayoutHost = {
    container, overlay: () => dom.document.getElementById('overlay') as unknown as HTMLElement,
    views: () => [view], slotOf: (id) => (id === 'v1' ? slot : null), maximizedViewId: () => null,
    layoutState: () => state, patchLayoutState: (p) => { state = { ...state, ...p }; },
    focus: () => undefined, minimize: () => undefined, restore: () => undefined, close: () => undefined, toggleMaximize: () => undefined,
    requestRender: () => undefined, broadcastViewport: () => undefined, setGestureActive: () => undefined,
    toLocal: (x, y) => ({ x, y, scale: 1 }), isOverShellBar: () => false, handOffActivityDrag: () => false,
  };
  const fw = createFreeWindow();
  fw.activate?.(host);
  fw.place(slot, view, 0, { visible: [view], baseRow: 1, stripShown: false, layoutState: state }, host);
  const rect = () => ({ x: parseFloat(slot.style.left), y: parseFloat(slot.style.top), w: parseFloat(slot.style.width), h: parseFloat(slot.style.height) });
  const saved = () => (state['rects'] as Record<string, { x: number; y: number; w: number; h: number }>)['v1'];
  const move = (x: number, y: number) => dom.dispatchEvent(new dom.MouseEvent('mousemove', { clientX: x, clientY: y }) as never);
  const up = () => dom.dispatchEvent(new dom.MouseEvent('mouseup', {}) as never);
  return { fw, host, slot, rect, saved, move, up };
}

test('move: follows document motion like a title-bar drag and ends on the first release; may leave the desktop', async () => {
  const t = setup();
  const end = t.fw.beginPointerGesture!('v1', 'move', 300, 110, t.host);
  assert.ok(end);
  assert.ok(dom.document.body.classList.contains('aura-stack-dragging'));
  t.move(100, 160);
  await frame();
  assert.deepEqual(t.rect(), { x: -100, y: 150, w: 400, h: 300 }, 'partly out of the desktop, same size');
  t.up();
  assert.deepEqual(t.saved(), { x: -100, y: 150, w: 400, h: 300, z: 11 }, 'raised like a title-bar press');
  assert.ok(!dom.document.body.classList.contains('aura-stack-dragging'));
  t.move(500, 500);
  await frame();
  assert.equal(t.rect().x, -100, 'nothing after the release');
  end!();   // idempotent (pointer-drag-ended after the release)
});

test('resize from an edge: like the resize grip; the returned function ends it; limits honoured, area never limits', async () => {
  const t = setup({ minW: 380, minH: 350, maxW: 0, maxH: 0 });
  assert.deepEqual(t.rect(), { x: 100, y: 100, w: 400, h: 350 }, 'enlarged to the minimum on placement');
  const end = t.fw.beginPointerGesture!('v1', 'se', 500, 450, t.host)!;
  t.move(300, 300);
  await frame();
  assert.deepEqual(t.rect(), { x: 100, y: 100, w: 380, h: 350 }, 'min wins over the pointer');
  t.move(1600, 1200);
  await frame();
  assert.deepEqual(t.rect(), { x: 100, y: 100, w: 1500, h: 1100 }, 'beyond the desktop edge');
  end();
  assert.deepEqual(t.saved(), { x: 100, y: 100, w: 1500, h: 1100, z: 11 });
});

test('edges without a Shell grip: top-only is ignored, top corners resize sideways', () => {
  const t = setup();
  assert.equal(t.fw.beginPointerGesture!('v1', 'n', 300, 100, t.host), null);
  const end = t.fw.beginPointerGesture!('v1', 'ne', 500, 100, t.host);
  assert.ok(end);
  end!();
  assert.equal(t.fw.beginPointerGesture!('nope', 'move', 0, 0, t.host), null, 'unknown activity');
});
