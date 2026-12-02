// lib/presentation/nativePresentation: the publisher end to end, through the
// same code path the desktop uses (startNativePresentation → discovery →
// per-frame pass → presentation.apply over a fake host bridge). happy-dom
// has no layout, so geometry and hit testing come from a fake environment
// that behaves like the browser: an element's bounding rect ignores
// clipping ancestors, hit testing does not.
//
//   cd packages/shell && npx tsx --test test/presentation-publisher.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dom, resetDom } from './dom.ts';

const { startNativePresentation, REPLAY_SETTLE_MS } = await import('../src/lib/presentation/nativePresentation.ts');
type Env = import('../src/lib/presentation/occlusion.ts').OcclusionEnv;
type R = { x: number; y: number; width: number; height: number };
type Scene = { surfaces: Array<{ id: string; rect: R; z: number; visible: boolean }>; patches: Array<{ rect: R; z: number }> };
const w = dom as unknown as Record<string, unknown>;

/** Fake host bridge: answers apply with its serial, keeps the subscription open, records scenes. */
function fakeHost(): Scene[] {
  const scenes: Scene[] = [];
  let id = 0;
  w.auraNativeQuery = (a: { request: string; onSuccess: (r: string) => void }) => {
    const req = JSON.parse(a.request);
    if (req.operation === 'presentation.apply') { scenes.push(req.scene); a.onSuccess(JSON.stringify({ serial: req.scene.serial })); }
    return ++id;
  };
  return scenes;
}

const contains = (r: R, x: number, y: number) => x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height;

test('live layout: a native window hanging below the desktop area is clipped to it (not drawn over the dock); its edge zone insets it; an unregistered popup is a patch', async () => {
  resetDom(`<div id="desktop"><div id="dynamic-layout">
      <div id="slot" class="app-slot" data-view-id="n#1" style="z-index: 11">
        <div id="chrome"></div><div id="body" class="slot-body" data-native-body="1"></div>
        <div id="re" class="fw-resize"></div><div id="rse" class="fw-resize"></div>
      </div></div></div>
    <nav id="dock"><button id="dock-btn"></button></nav><div id="popup"></div>`);
  const $ = (id: string) => dom.document.getElementById(id) as unknown as Element;
  const [desktop, slot, body, re, rse, dock, dockBtn, popup] = ['desktop', 'slot', 'body', 're', 'rse', 'dock', 'dock-btn', 'popup'].map($) as Element[];
  // Desktop area 0..737 clips its windows (overflow hidden); the dock is below it.
  // The window (body 440,372 657x415, bottom 787) hangs 50 px below the desktop.
  const rects = new Map<Element, R>([
    [desktop!, { x: 0, y: 0, width: 1280, height: 737 }],
    [slot!, { x: 439, y: 343, width: 659, height: 445 }], [body!, { x: 440, y: 372, width: 657, height: 415 }],
    [re!, { x: 1092, y: 353, width: 6, height: 425 }], [rse!, { x: 1084, y: 774, width: 14, height: 14 }],
    [dock!, { x: 0, y: 737, width: 1280, height: 63 }], [dockBtn!, { x: 1200, y: 745, width: 40, height: 40 }],
    [popup!, { x: 300, y: 600, width: 300, height: 100 }],   // an unregistered popup over the window's lower left
  ]);
  const paint = [desktop!, slot!, body!, re!, rse!, dock!, dockBtn!, popup!];   // bottom to top
  const clipOf = (el: Element) => (desktop!.contains(el) && el !== desktop ? rects.get(desktop!)! : null);
  const env: Env = {
    hitTest: (x, y) => [...paint].reverse().filter((el) => {
      const r = rects.get(el);
      const clip = clipOf(el);
      return !!r && contains(r, x, y) && (!clip || contains(clip, x, y));
    }),
    rectOf: (el) => rects.get(el) ?? { x: 0, y: 0, width: 0, height: 0 },
    styleOf: (el) => ({
      backgroundColor: el === popup || el === dock ? 'rgb(9, 9, 9)' : 'rgba(0, 0, 0, 0)', backgroundImage: 'none', borderTopWidth: '0px',
      display: 'block', visibility: 'visible', opacity: '1', zIndex: 'auto',
      overflowX: el === desktop ? 'hidden' : 'visible', overflowY: el === desktop ? 'hidden' : 'visible',
    }) as never,
    viewport: () => ({ width: 1280, height: 800 }),
    query: () => [],
  };
  const scenes = fakeHost();
  startNativePresentation('sess-1', {
    nativeViews: () => [{ id: 'n#1', app: 'foot', slot: slot as HTMLElement }],
    activityExists: () => true,
    mapped: () => undefined, title: () => undefined, focusRequested: () => undefined, ended: () => undefined, notRunning: () => undefined,
  }, null, env);
  await new Promise((r) => setTimeout(r, REPLAY_SETTLE_MS + 50));
  await new Promise((r) => dom.requestAnimationFrame(() => r(undefined)));
  assert.ok(scenes.length >= 1, 'a scene was published');
  const s = scenes.at(-1)!;
  assert.deepEqual(s.surfaces, [{ id: 'n#1', rect: { x: 440, y: 372, width: 652, height: 365 }, z: 2, visible: true }],
    'clipped to the desktop area (bottom 737, not 787), right edge zone inset');
  assert.deepEqual(s.patches, [{ rect: { x: 440, y: 600, width: 160, height: 100 }, z: 3 }], 'the popup; the dock is outside the visible window');
  delete w.auraNativeQuery;
});
