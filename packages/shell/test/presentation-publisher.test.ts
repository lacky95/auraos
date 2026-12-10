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

const { startNativePresentation, applyModalHint, REPLAY_SETTLE_MS } = await import('../src/lib/presentation/nativePresentation.ts');
type Env = import('../src/lib/presentation/occlusion.ts').OcclusionEnv;
type R = { x: number; y: number; width: number; height: number };
type Scene = { surfaces: Array<{ id: string; rect: R; clip?: R; z: number; visible: boolean }>; patches: Array<{ rect: R; z: number }> };
const w = dom as unknown as Record<string, unknown>;

type Req = Record<string, unknown>;
/** Fake host bridge: answers apply with its serial, keeps the subscription open, records scenes and requests. */
function fakeHost(answer: (req: Req) => string | null = () => '{}'): Scene[] & { requests: Req[]; emit: (ev: unknown) => void } {
  const scenes = [] as unknown as Scene[] & { requests: Req[]; emit: (ev: unknown) => void };
  scenes.requests = [];
  let stream: ((r: string) => void) | null = null;
  scenes.emit = (ev) => stream!(JSON.stringify(ev));
  let id = 0;
  w.auraNativeQuery = (a: { request: string; onSuccess: (r: string) => void; onFailure: (c: number, m: string) => void }) => {
    const req = JSON.parse(a.request);
    scenes.requests.push(req);
    if (req.operation === 'presentation.apply') { scenes.push(req.scene); a.onSuccess(JSON.stringify({ serial: req.scene.serial })); }
    else if (req.operation === 'presentation.subscribe') stream = a.onSuccess;
    else {
      const out = answer(req);
      if (out === null) a.onFailure(400, JSON.stringify({ code: 'invalid-request', message: 'no' }));
      else a.onSuccess(out);
    }
    return ++id;
  };
  return scenes;
}
const settle = async () => {
  await new Promise((r) => setTimeout(r, REPLAY_SETTLE_MS + 50));
  await new Promise((r) => dom.requestAnimationFrame(() => r(undefined)));
};
const frame = () => new Promise((r) => dom.requestAnimationFrame(() => r(undefined)));
const tick = () => new Promise((r) => setTimeout(r, 0));

const contains = (r: R, x: number, y: number) => x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height;

async function hangingWindow(windows: boolean): Promise<Scene> {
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
  }, null, env, { windows });
  await settle();
  assert.ok(scenes.length >= 1, 'a scene was published');
  const applies = scenes.requests.filter((r) => r.operation === 'presentation.apply');
  assert.ok(applies.every((r) => r.version === (windows ? 3 : 2)), 'apply version follows the scene shape');
  delete w.auraNativeQuery;
  return scenes.at(-1)!;
}

test('live layout (ANDI 2 provider): a native window hanging below the desktop area is clipped to it (not drawn over the dock); its edge zone insets it; an unregistered popup is a patch', async () => {
  const s = await hangingWindow(false);
  assert.deepEqual(s.surfaces, [{ id: 'n#1', rect: { x: 440, y: 372, width: 652, height: 365 }, z: 2, visible: true }],
    'clipped to the desktop area (bottom 737, not 787), right edge zone inset');
  assert.deepEqual(s.patches, [{ rect: { x: 440, y: 600, width: 160, height: 100 }, z: 3 }], 'the popup; the dock is outside the visible window');
});

test('live layout (ANDI 3 provider): the hanging window keeps its full rect and is clipped by `clip`; patches stay inside the clip', async () => {
  const s = await hangingWindow(true);
  assert.deepEqual(s.surfaces, [{
    id: 'n#1', rect: { x: 440, y: 372, width: 652, height: 415 }, clip: { x: 440, y: 372, width: 652, height: 365 }, z: 2, visible: true,
  }], 'full body (bottom 787) moves out with the window; shown only down to 737');
  assert.deepEqual(s.patches, [{ rect: { x: 440, y: 600, width: 160, height: 100 }, z: 3 }]);
});

// ---- ANDI 3: native window events ----------------------------------------------------------

type Launch = import('../src/lib/presentation/devLauncher.ts').DevLaunch;
function windowsFixture(opts: { windows: boolean; hierarchy?: boolean; answer?: (req: Req) => string | null; existing?: string[]; launch?: Launch; startedBy?: 'runtime' }) {
  resetDom(`<div id="dynamic-layout"><div id="slot" class="app-slot" data-view-id="v1" style="z-index: 11">
    <div id="chrome"></div><div id="body" class="slot-body" data-native-body="1"></div></div></div>`);
  const slot = dom.document.getElementById('slot') as unknown as HTMLElement;
  const body = dom.document.getElementById('body') as unknown as Element;
  const rects = new Map<Element, R>([[slot as unknown as Element, { x: 100, y: 100, width: 402, height: 331 }], [body, { x: 101, y: 129, width: 400, height: 301 }]]);
  const env: Env = {
    hitTest: () => [], rectOf: (el) => rects.get(el) ?? { x: 0, y: 0, width: 0, height: 0 },
    styleOf: () => ({ backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none', borderTopWidth: '0px', display: 'block', visibility: 'visible', opacity: '1', zIndex: 'auto' }) as never,
    viewport: () => ({ width: 1280, height: 800 }), query: () => [],
  };
  const host = fakeHost(opts.answer);
  const log: unknown[][] = [];
  const views: Array<{ id: string; app: string; slot: HTMLElement; startedBy?: 'runtime' }> = [{ id: 'a#1', app: 'calc', slot, ...(opts.startedBy ? { startedBy: opts.startedBy } : {}) }];
  const existing = new Set(['a#1', ...(opts.existing ?? [])]);
  const state = new Map<string, { maximized: boolean; fullscreen: boolean }>();
  let nextId = 2;
  const launches: string[] = [];
  const p = startNativePresentation('sess-1', {
    nativeViews: () => views,
    activityExists: (id) => existing.has(id),
    mapped: (id) => log.push(['mapped', id]), title: () => undefined, focusRequested: (id) => log.push(['focus', id]),
    ended: (id, reason) => { log.push(['ended', id, reason]); existing.delete(id); const i = views.findIndex((v) => v.id === id); if (i >= 0) views.splice(i, 1); },
    notRunning: (id, message) => log.push(['notRunning', id, message]),
    sizeHints: (id, h) => log.push(['sizeHints', id, h]),
    windowRequest: (id, r) => log.push(['request', id, r.type]),
    windowState: (id) => state.get(id) ?? { maximized: false, fullscreen: false },
    openWindowActivity: async (owner, title, opener) => {
      log.push(opener === undefined ? ['open', owner, title] : ['open', owner, title, opener]);
      await tick();
      const id = `a#${nextId++}`;
      existing.add(id);
      views.push({ id, app: 'calc', slot });
      document.dispatchEvent(new (dom as unknown as { Event: typeof Event }).Event('aura:views.changed'));
      return id;
    },
    modalChanged: (id, modal) => log.push(['modal', id, modal]),
  }, async (id, app) => { launches.push(id); return opts.launch ? opts.launch(id, app) : null; }, env, { windows: opts.windows, hierarchy: opts.hierarchy });
  return { host, log, state, launches, p, views };
}

test('ANDI 3: an independent window becomes a new activity of the same app and is bound to it; never started by the launcher', async () => {
  const f = windowsFixture({ windows: true });
  f.host.emit({ type: 'mapped', id: 'a#1', title: 'Calc', width: 400, height: 300 });
  // Replayed before the stream settled: handled once it settles.
  f.host.emit({ type: 'window-opened', id: 'a#1', window: 'w1', title: 'Prefs', appHint: '' });
  await settle();
  await tick(); await tick();
  assert.deepEqual(f.log.filter((e) => e[0] === 'open'), [['open', 'a#1', 'Prefs']]);
  const binds = f.host.requests.filter((r) => r.operation === 'presentation.bindWindow');
  assert.deepEqual(binds.map((r) => [r.version, r.window, r.id, r.target]), [[3, 'w1', 'a#2', 'sess-1']]);
  assert.deepEqual(f.launches, [], 'the bound activity is not started');
  // Its mapped follows; no close is sent for it.
  f.host.emit({ type: 'mapped', id: 'a#2', title: 'Prefs', width: 300, height: 200 });
  await frame();
  assert.equal(f.host.requests.filter((r) => r.operation === 'presentation.close').length, 0);
  delete w.auraNativeQuery;
});

test('ANDI 3: a window closed before it is bound closes the new activity; a refused bind closes it too; window-closed forgets', async () => {
  const f = windowsFixture({ windows: true, answer: (req) => (req.operation === 'presentation.bindWindow' ? null : '{}') });
  await settle();
  f.host.emit({ type: 'window-opened', id: 'a#1', window: 'w1', title: 'A', appHint: 'x' });
  f.host.emit({ type: 'window-closed', window: 'w1' });
  await tick(); await tick();
  assert.deepEqual(f.log.filter((e) => e[0] === 'ended'), [['ended', 'a#2', 'closed-unbound']]);
  f.host.emit({ type: 'window-opened', id: 'a#1', window: 'w2', title: 'B', appHint: '' });
  await tick(); await tick(); await tick();
  assert.deepEqual(f.log.filter((e) => e[0] === 'ended').at(-1), ['ended', 'a#3', 'closed-unbound'], 'bind refused');
  assert.equal(f.host.requests.filter((r) => r.operation === 'presentation.bindWindow').length, 1);
  assert.deepEqual(f.launches.filter((id) => id !== 'a#1'), [], 'only the owner (never mapped here) is started');
  delete w.auraNativeQuery;
});

test('ANDI 3: size hints and window requests go to the host; window state is reported on map and on change', async () => {
  const f = windowsFixture({ windows: true });
  await settle();
  f.host.emit({ type: 'mapped', id: 'a#1', title: 'Calc', width: 400, height: 300 });
  f.host.emit({ type: 'size-hints', id: 'a#1', minWidth: 360, minHeight: 616, maxWidth: 0, maxHeight: 0 });
  for (const ev of [
    { type: 'move-requested', id: 'a#1', x: 5, y: 6 }, { type: 'resize-requested', id: 'a#1', edges: 'bottom-right', x: 5, y: 6 },
    { type: 'pointer-drag-ended', id: 'a#1' }, { type: 'minimize-requested', id: 'a#1' },
    { type: 'window-menu-requested', id: 'a#1', x: 1, y: 2 },
  ]) f.host.emit(ev);
  assert.deepEqual(f.log.filter((e) => e[0] === 'sizeHints'), [['sizeHints', 'a#1', { minWidth: 360, minHeight: 616, maxWidth: 0, maxHeight: 0 }]]);
  assert.deepEqual(f.log.filter((e) => e[0] === 'request').map((e) => e[2]),
    ['move-requested', 'resize-requested', 'pointer-drag-ended', 'minimize-requested'], 'the window menu is ignored for now');
  await frame(); await tick();
  const states = () => f.host.requests.filter((r) => r.operation === 'presentation.windowState').map((r) => [r.id, r.maximized, r.fullscreen, r.version]);
  assert.deepEqual(states(), [['a#1', false, false, 3]], 'reported once the window is mapped');
  f.state.set('a#1', { maximized: true, fullscreen: false });
  f.host.emit({ type: 'maximize-requested', id: 'a#1', maximized: true });
  await frame(); await tick();
  assert.deepEqual(states().at(-1), ['a#1', true, false, 3]);
  // A request the Layout Manager does not follow is still confirmed.
  f.host.emit({ type: 'fullscreen-requested', id: 'a#1', fullscreen: true });
  await frame(); await tick();
  assert.deepEqual(states().at(-1), ['a#1', true, false, 3]);
  assert.equal(states().length, 3);
  // chrome around the surface, for the size limits
  assert.deepEqual(f.p.chromeOf('a#1'), { w: 2, h: 30 });
  delete w.auraNativeQuery;
});

test('ANDI 2 provider: window events are ignored, nothing ANDI 3 is sent', async () => {
  const f = windowsFixture({ windows: false });
  await settle();
  f.host.emit({ type: 'mapped', id: 'a#1', title: 'Calc', width: 400, height: 300 });
  f.host.emit({ type: 'window-opened', id: 'a#1', window: 'w1', title: 'Prefs', appHint: '' });
  f.host.emit({ type: 'size-hints', id: 'a#1', minWidth: 360, minHeight: 616, maxWidth: 0, maxHeight: 0 });
  f.host.emit({ type: 'maximize-requested', id: 'a#1', maximized: true });
  await frame(); await tick(); await tick();
  assert.deepEqual(f.log.filter((e) => e[0] !== 'mapped'), []);
  assert.ok(f.host.requests.every((r) => r.version !== 3));
  delete w.auraNativeQuery;
});

// ---- development launcher: a launch answered by the running activity -------------------------

test('dev launcher: a launch answered by an existing activity closes the new activity without an error, focuses the existing one and is not retried', async () => {
  const f = windowsFixture({ windows: true, existing: ['a#0'], launch: async (id) => (id === 'a#1' ? { existing: 'a#0' } : null) });
  // The running instance's activity, already on screen (adopted, never started).
  f.views.unshift({ id: 'a#0', app: 'calc', slot: f.views[0]!.slot });
  f.host.emit({ type: 'mapped', id: 'a#0', title: 'Calc', width: 400, height: 300 });
  await settle();
  await tick(); await tick();
  assert.deepEqual(f.launches, ['a#1'], 'started once');
  assert.deepEqual(f.log.filter((e) => e[0] === 'ended'), [['ended', 'a#1', 'activated-existing']], 'the empty activity is closed');
  assert.deepEqual(f.log.filter((e) => e[0] === 'notRunning'), [], 'no error shown');
  assert.deepEqual(f.log.filter((e) => e[0] === 'focus'), [['focus', 'a#0']], 'the existing activity is focused');
  await frame();
  const last = f.host.requests.filter((r) => r.operation === 'presentation.apply').at(-1) as { scene: { focus: string } } | undefined;
  assert.equal(last?.scene.focus, 'a#0', 'the scene gives it the keyboard');
  f.p.sync();
  assert.deepEqual(f.launches, ['a#1'], 'not started again');
  assert.equal(f.host.requests.filter((r) => r.operation === 'presentation.close').length, 0, 'nothing to close: it never had a window');
  delete w.auraNativeQuery;
});

test('dev launcher: a failed launch still shows its error', async () => {
  const f = windowsFixture({ windows: true, launch: async () => ({ error: 'no such app' }) });
  await settle();
  await tick(); await tick();
  assert.deepEqual(f.log.filter((e) => e[0] === 'notRunning'), [['notRunning', 'a#1', 'no such app']]);
  assert.deepEqual(f.log.filter((e) => e[0] === 'ended'), []);
  delete w.auraNativeQuery;
});

// ---- remote ARI runtime: the kernel started the window ---------------------------------

test('runtime-started activity (remote ARI runtime): never dev-launched; its window is taken when it maps', async () => {
  const f = windowsFixture({ windows: true, startedBy: 'runtime' });
  await settle();
  await tick(); await tick();
  assert.deepEqual(f.launches, [], 'the kernel started it: no development launch');
  assert.deepEqual(f.log.filter((e) => e[0] === 'notRunning'), [], 'no error while it starts');
  f.host.emit({ type: 'mapped', id: 'a#1', title: 'Calc', width: 400, height: 300 });
  await tick();
  assert.ok(f.log.some((e) => e[0] === 'mapped' && e[1] === 'a#1'));
  assert.deepEqual(f.launches, []);
  delete w.auraNativeQuery;
});

test('ANDI 4 hierarchy: child-surfaces drive the modal hint and the native area; close asks the app; the opener reaches the host', async () => {
  const f = windowsFixture({ windows: true, hierarchy: true });
  await settle();
  f.host.emit({ type: 'mapped', id: 'a#1', title: 'Calc', width: 400, height: 300 });
  const dialog = { ref: 'w2', kind: 'dialog', modal: true, rect: { x: 300, y: 80, width: 500, height: 400 } };
  f.host.emit({ type: 'child-surfaces', id: 'a#1', modal: true, surfaces: [dialog] });
  f.host.emit({ type: 'child-surfaces', id: 'a#1', modal: true, surfaces: [dialog] });   // unchanged: no second hint
  assert.deepEqual(f.log.filter((e) => e[0] === 'modal'), [['modal', 'a#1', true]]);
  assert.equal(f.p.isModal('a#1'), true);
  // The frame hint follows isModal (the only modal state).
  const slot = dom.document.createElement('div') as unknown as HTMLElement;
  slot.innerHTML = '<button class="slot-close-btn" title="Close"></button>';
  const closeBtn = slot.querySelector('button')!;
  applyModalHint(slot, f.p.isModal('a#1'));
  assert.equal(slot.hasAttribute('data-native-modal'), true);
  assert.match(closeBtn.title, /asks the application/);
  applyModalHint(slot, f.p.isModal('a#1'));   // re-render: the original title is kept
  // A user close asks the app and keeps the activity (no `ended` until unmapped).
  assert.equal(f.p.requestClose('a#1'), true);
  await tick();
  assert.deepEqual(f.host.requests.filter((r) => r.operation === 'presentation.close').map((r) => r.id), ['a#1']);
  assert.equal(f.p.closeRequested('a#1'), true);
  assert.deepEqual(f.log.filter((e) => e[0] === 'ended'), []);
  // The user cancelled the confirmation: modal ends, the request is answered.
  f.host.emit({ type: 'child-surfaces', id: 'a#1', modal: false, surfaces: [] });
  assert.deepEqual(f.log.filter((e) => e[0] === 'modal').at(-1), ['modal', 'a#1', false]);
  assert.equal(f.p.closeRequested('a#1'), false);
  applyModalHint(slot, f.p.isModal('a#1'));
  assert.equal(slot.hasAttribute('data-native-modal'), false);
  assert.equal(closeBtn.title, 'Close', 'the title before the modal state is restored');
  assert.equal(f.p.requestClose('a#9'), false, 'not mapped: the caller closes it itself');
  // opener on window-opened
  f.host.emit({ type: 'window-opened', id: 'a#1', window: 'w5', title: 'New', appHint: '', opener: 'a#1' });
  await tick(); await tick();
  assert.deepEqual(f.log.filter((e) => e[0] === 'open'), [['open', 'a#1', 'New', 'a#1']]);
  // unmapped clears the state
  f.host.emit({ type: 'child-surfaces', id: 'a#1', modal: true, surfaces: [dialog] });
  f.host.emit({ type: 'unmapped', id: 'a#1', reason: 'closed' });
  assert.equal(f.p.isModal('a#1'), false);
  delete w.auraNativeQuery;
});

test('ANDI 3 provider without hierarchy: child-surfaces and opener are ignored', async () => {
  const f = windowsFixture({ windows: true });
  await settle();
  f.host.emit({ type: 'mapped', id: 'a#1', title: 'Calc', width: 400, height: 300 });
  f.host.emit({ type: 'child-surfaces', id: 'a#1', modal: true, surfaces: [] });
  f.host.emit({ type: 'window-opened', id: 'a#1', window: 'w5', title: 'New', appHint: '', opener: 'a#1' });
  await tick(); await tick();
  assert.deepEqual(f.log.filter((e) => e[0] === 'modal'), []);
  assert.deepEqual(f.log.filter((e) => e[0] === 'open'), [['open', 'a#1', 'New']]);
  assert.equal(f.p.isModal('a#1'), false);
  delete w.auraNativeQuery;
});
