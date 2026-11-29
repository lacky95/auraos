// A hidden window's presentation signal: the Shell posts
// `aura.window.visibility` (lib/viewportBroadcaster.ts) and the App Host
// runtime maps it onto the page's Page Visibility API and holds its animation
// frames (lib/appDocumentScripts.ts `windowVisibilityJs`).
//
//   node tools/run-tests.mjs --only=shell
import './dom.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

const { windowVisibilityJs } = await import('../src/lib/appDocumentScripts.ts');
const { APP_HOST_CHANNEL, buildAppRuntimeJs } = await import('../src/lib/appRuntime.ts');
const { broadcastIfChanged, postViewportMount, setWindowVisibilitySignal, unobserveIframe } = await import('../src/lib/viewportBroadcaster.ts');

const SHELL = 'http://desk.example:3000';
const APP = 'http://notes1a2b3c4d--desk.example:3000';

/** The runtime script in a realm with a Document whose own state is `native`. */
function bootPage() {
  const listeners: Array<(ev: unknown) => void> = [];
  const events: string[] = [];
  const frames: Array<(t: number) => void> = [];
  const top = {};
  const sandbox: Record<string, unknown> = {
    SHELL, top, Map, Array, setTimeout,
    native: 'visible',
    addEventListener: (type: string, fn: (ev: unknown) => void) => { if (type === 'message') listeners.push(fn); },
  };
  sandbox.window = sandbox;
  sandbox.requestAnimationFrame = (cb: (t: number) => void) => { frames.push(cb); return frames.length; };
  sandbox.cancelAnimationFrame = (id: number) => { frames[id - 1] = () => undefined; };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(`
    class Document {
      get visibilityState() { return native; }
      get hidden() { return native === 'hidden'; }
      dispatchEvent(e) { __events.push(e.type); return true; }
    }
    var document = new Document();
    class Event { constructor(type) { this.type = type; } }
  `, Object.assign(ctx, { __events: events }));
  vm.runInContext(windowVisibilityJs(APP_HOST_CHANNEL), ctx);
  const send = (data: unknown, source: unknown = top, origin = SHELL) => { for (const l of listeners) l({ data, source, origin }); };
  const run = (js: string) => vm.runInContext(js, ctx);
  const tick = () => { const cbs = frames.splice(0); cbs.forEach((cb) => cb(1)); return cbs.length; };
  return { send, run, events, tick, frames };
}

test('a hidden window reads as a hidden page and gets visibilitychange, once per change', () => {
  const p = bootPage();
  assert.equal(p.run('document.visibilityState'), 'visible');
  p.send({ type: 'aura.window.visibility', visible: false });
  assert.equal(p.run('document.visibilityState'), 'hidden');
  assert.equal(p.run('document.hidden'), true);
  assert.deepEqual(p.events, ['visibilitychange']);
  p.send({ type: 'aura.window.visibility', visible: false });
  assert.deepEqual(p.events, ['visibilitychange'], 'no event without a change');
  p.send({ type: 'aura.window.visibility', visible: true });
  assert.equal(p.run('document.hidden'), false);
  assert.deepEqual(p.events, ['visibilitychange', 'visibilitychange']);
});

test('a shown window in a background tab still reads hidden (the browser\'s own state wins)', () => {
  const p = bootPage();
  p.run('native = "hidden"');
  p.send({ type: 'aura.window.visibility', visible: true });
  assert.equal(p.run('document.visibilityState'), 'hidden');
  assert.deepEqual(p.events, []);
});

test('only the verified Shell can hide a window', () => {
  const p = bootPage();
  p.send({ type: 'aura.window.visibility', visible: false }, {}, SHELL);           // wrong window
  p.send({ type: 'aura.window.visibility', visible: false }, undefined, APP);      // wrong origin
  p.send({ type: 'aura.window.visibility', visible: 'no' });                       // malformed
  assert.equal(p.run('document.visibilityState'), 'visible');
  assert.deepEqual(p.events, []);
});

test('a hidden window gets no animation frames; held callbacks run in the first frame after it shows', () => {
  const p = bootPage();
  // A rAF loop, as an app's render or scheduler loop would run.
  p.run('var n = 0; function loop() { n++; requestAnimationFrame(loop); } requestAnimationFrame(loop);');
  p.tick(); p.tick();
  assert.equal(p.run('n'), 2);
  p.send({ type: 'aura.window.visibility', visible: false });
  p.tick();                         // the frame requested before hiding still runs
  assert.equal(p.run('n'), 3);
  assert.equal(p.tick(), 0, 'nothing is scheduled while hidden');
  assert.equal(p.run('n'), 3);
  // A held callback can be cancelled like any other.
  p.run('var c = 0; var id = requestAnimationFrame(function () { c++; }); cancelAnimationFrame(id);');
  p.send({ type: 'aura.window.visibility', visible: true });
  p.tick();
  assert.equal(p.run('n'), 4, 'the loop resumes');
  assert.equal(p.run('c'), 0, 'the cancelled callback never runs');
  p.tick();
  assert.equal(p.run('n'), 5);
});

// ── the Shell side ──────────────────────────────────────────────────────────

function fakeFrame(w: number, h: number) {
  const posts: unknown[] = [];
  const frame = {
    clientWidth: w, clientHeight: h,
    dataset: { auraHostFrame: '1', auraFrameReady: '1', auraFrameOrigin: APP } as Record<string, string>,
    contentWindow: { postMessage: (m: unknown) => { posts.push(m); } },
    id: '', closest: () => null,
  };
  const vis = () => posts.filter((m) => (m as { type: string }).type === 'aura.window.visibility');
  return { frame: frame as unknown as HTMLIFrameElement, raw: frame, vis };
}

test('the Shell tells a frame when its box goes 0×0 and back, once per change', () => {
  const f = fakeFrame(800, 600);
  postViewportMount(f.frame);
  assert.deepEqual(f.vis(), [], 'a new document starts shown');
  f.raw.clientWidth = 0; f.raw.clientHeight = 0;
  broadcastIfChanged(f.frame, 'layout');
  broadcastIfChanged(f.frame, 'layout');
  assert.deepEqual(f.vis(), [{ type: 'aura.window.visibility', visible: false }]);
  f.raw.clientWidth = 800; f.raw.clientHeight = 600;
  broadcastIfChanged(f.frame, 'layout');
  assert.deepEqual(f.vis(), [{ type: 'aura.window.visibility', visible: false }, { type: 'aura.window.visibility', visible: true }]);
  unobserveIframe(f.frame);
});

test('a frame that loads while hidden (warmed in the background) is told at once', () => {
  const f = fakeFrame(0, 0);
  delete f.raw.dataset['auraFrameReady'];
  broadcastIfChanged(f.frame, 'layout');  // observed before its load: cannot receive yet
  f.raw.dataset['auraFrameReady'] = '1';
  postViewportMount(f.frame);             // its document loaded, hidden
  assert.deepEqual(f.vis(), [{ type: 'aura.window.visibility', visible: false }]);
  unobserveIframe(f.frame);
});

// ── the switch (hidden-window-quiet) ────────────────────────────────────────

test('switch off: the runtime has no visibility script and the Shell posts nothing', () => {
  const runtime = (quietHidden?: boolean) => buildAppRuntimeJs({
    appId: 'com.x.notes', instanceId: 'i1', label: 'notes1a2b3c4d', slot: 1,
    cfg: {} as never, themeStrategy: 'inherit', framework: { id: 'f', version: '1' },
    theme: { themeId: 't', themeIdDark: 'd', themeIdLight: 'l', colorMode: 'dark', resolvedMode: 'dark' },
    keymap: { bindings: {} }, histories: {}, ...(quietHidden === undefined ? {} : { quietHidden }),
  });
  assert.ok(runtime(true).includes('__auraWindowVisibility'));
  assert.ok(!runtime(false).includes('__auraWindowVisibility'));
  assert.ok(!runtime().includes('__auraWindowVisibility'), 'absent unless the route says on');
  setWindowVisibilitySignal(false);
  try {
    const f = fakeFrame(800, 600);
    postViewportMount(f.frame);
    f.raw.clientWidth = 0; f.raw.clientHeight = 0;
    broadcastIfChanged(f.frame, 'layout');
    assert.deepEqual(f.vis(), []);
    unobserveIframe(f.frame);
  } finally { setWindowVisibilitySignal(true); }
});
