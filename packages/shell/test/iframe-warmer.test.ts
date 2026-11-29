// Lazy activity loading: who may load when (lib/iframeWarmer.ts).
//
//   cd packages/shell && npx tsx --test test/iframe-warmer.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createIframeWarmer, parsePolicy, warmOrder, rememberRecentWorkspace, recentWorkspaces,
  type WarmerDeps,
} from '../src/lib/iframeWarmer.ts';

/**
 * Deterministic deps: idle callbacks are queued and run by `flush()`; the
 * load cap (`delay`) only fires through `expire()`, so a frame counts as
 * loading until the test says `loaded(id)`.
 */
function harness(over: Partial<WarmerDeps> = {}) {
  const loaded: Array<[string, string]> = [];
  const marks: string[] = [];
  const tasks: Array<() => void> = [];
  const caps: Array<() => void> = [];
  let hidden = false;
  const visibleWaiters: Array<() => void> = [];
  const deps: WarmerDeps = {
    load: (id, reason) => { loaded.push([id, reason]); return true; },
    idle: (fn) => { tasks.push(fn); },
    delay: (fn) => { caps.push(fn); },
    isHidden: () => hidden,
    onVisible: (fn) => { visibleWaiters.push(fn); },
    mark: (name) => { marks.push(name); },
    ...over,
  };
  const warmer = createIframeWarmer(deps);
  const flush = (max = 100) => { let n = 0; while (tasks.length && n++ < max) tasks.shift()!(); };
  /** Every frame that was given a src fires `load`, then idle time runs. */
  const settle = (max = 50) => {
    for (let i = 0; i < max; i++) {
      flush();
      const before = loaded.length;
      for (const [id] of loaded) warmer.loaded(id);
      flush();
      if (loaded.length === before && tasks.length === 0) return;
    }
  };
  return {
    warmer, loaded, marks, flush, settle,
    ids: () => loaded.map(([id]) => id),
    expire: () => { caps.splice(0).forEach((f) => f()); },
    setHidden(h: boolean) { hidden = h; if (!h) visibleWaiters.splice(0).forEach((f) => f()); },
  };
}

test('parsePolicy accepts the three policies and maps off → eager', () => {
  assert.equal(parsePolicy('warm-idle'), 'warm-idle');
  assert.equal(parsePolicy('on-demand'), 'on-demand');
  assert.equal(parsePolicy('eager'), 'eager');
  assert.equal(parsePolicy('off'), 'eager');
  assert.equal(parsePolicy('bogus'), null);
  assert.equal(parsePolicy(null), null);
});

test('cold views are not warm until allowed', () => {
  const { warmer } = harness();
  assert.equal(warmer.isWarm('a'), false);
  assert.deepEqual(warmer.allow(['a', 'b']), ['a', 'b']);
  assert.equal(warmer.isWarm('a'), true);
  // Allowing again reports nothing new.
  assert.deepEqual(warmer.allow(['a', 'c']), ['c']);
});

test('stage: the first window may load at once, the others one after another, each after the previous load', () => {
  const h = harness();
  assert.deepEqual(h.warmer.stage(['focused', 'b', 'c']), ['focused'], 'the caller loads the first one now');
  assert.equal(h.warmer.isWarm('focused'), true);
  assert.equal(h.warmer.isWarm('b'), false);
  h.flush();
  assert.deepEqual(h.ids(), [], 'b waits while the focused window is still loading');
  h.warmer.loaded('focused');
  h.flush();
  assert.deepEqual(h.loaded, [['b', 'stage']]);
  h.flush();
  assert.deepEqual(h.ids(), ['b'], 'c waits for b');
  h.warmer.loaded('b');
  h.flush();
  assert.deepEqual(h.ids(), ['b', 'c']);
  assert.deepEqual(h.warmer.pending(), []);
});

test('stage: a frame that never fires load holds the next one only until the cap', () => {
  const h = harness();
  h.warmer.stage(['a', 'b', 'c']);
  h.flush();
  assert.deepEqual(h.ids(), []);
  h.expire();
  h.flush();
  assert.deepEqual(h.ids(), ['b']);
  h.expire();
  h.flush();
  assert.deepEqual(h.ids(), ['b', 'c']);
});

test('stage: a cold window that becomes the first one (focus, restore) loads at once', () => {
  const h = harness();
  h.warmer.stage(['a', 'b', 'c', 'd']);
  // The user clicks d while a is still loading: d jumps, b and c keep waiting.
  assert.deepEqual(h.warmer.stage(['d', 'a', 'b', 'c']), ['d']);
  h.flush();
  assert.deepEqual(h.ids(), []);
  h.warmer.loaded('a');
  h.flush();
  assert.deepEqual(h.ids(), ['b']);
  // Rendering again with the same order changes nothing.
  assert.deepEqual(h.warmer.stage(['d', 'a', 'b', 'c']), []);
  h.settle();
  assert.deepEqual(h.ids(), ['b', 'c']);
});

test('stage runs under every lazy policy; eager does not stage', () => {
  const h = harness();
  h.warmer.setPolicy('on-demand');
  h.warmer.stage(['a', 'b']);
  h.warmer.loaded('a');
  h.settle();
  assert.deepEqual(h.ids(), ['b'], 'visible windows load under on-demand too (a by the caller)');
  const e = harness();
  e.warmer.setPolicy('eager');
  assert.deepEqual(e.warmer.stage(['a', 'b']), ['a', 'b']);
  assert.equal(e.warmer.isWarm('b'), true);
});

test('warm-idle: the background loads one at a time after the shown workspace, ends with warm:end', () => {
  const h = harness();
  h.warmer.stage(['active1', 'active2']);
  h.warmer.start(['active1', 'x1', 'x2', 'x3']);
  h.flush();
  assert.deepEqual(h.ids(), [], 'nothing while the first window loads');
  h.warmer.loaded('active1');
  h.settle();
  assert.deepEqual(h.ids(), ['active2', 'x1', 'x2', 'x3'], 'shown windows before the background');
  assert.deepEqual(h.loaded.slice(1).map(([, r]) => r), ['warm', 'warm', 'warm']);
  assert.equal(h.marks.filter((m) => m === 'warm:batch').length, 3);
  assert.equal(h.marks.at(-1), 'warm:end');
  assert.deepEqual(h.warmer.pending(), []);
});

test('warm-idle never has two frames loading at once', () => {
  const h = harness();
  h.warmer.start(['x1', 'x2', 'x3']);
  h.flush();
  assert.deepEqual(h.ids(), ['x1']);
  h.flush();
  assert.deepEqual(h.ids(), ['x1']);
  h.warmer.loaded('x1');
  h.flush();
  assert.deepEqual(h.ids(), ['x1', 'x2']);
});

test('a switch onto a cold workspace stages it ahead of the background and is not loaded twice', () => {
  const h = harness();
  h.warmer.start(['x1', 'x2', 'x3', 'x4']);
  h.flush();
  assert.deepEqual(h.ids(), ['x1']);
  // The user switches to the workspace of x3 + x4 while x1 loads.
  assert.deepEqual(h.warmer.stage(['x3', 'x4']), ['x3']);
  h.settle();
  assert.deepEqual(h.ids(), ['x1', 'x4', 'x2']);
});

test('on-demand never warms in the background', () => {
  const h = harness();
  h.warmer.setPolicy('on-demand');
  h.warmer.start(['x1', 'x2']);
  h.settle();
  assert.deepEqual(h.loaded, []);
  assert.equal(h.warmer.isWarm('x1'), false);
});

test('eager loads everything queued at once and treats every view as warm', () => {
  const h = harness();
  h.warmer.setPolicy('eager');
  assert.equal(h.warmer.isWarm('anything'), true);
  h.warmer.start(['x1', 'x2']);
  assert.deepEqual(h.loaded, [['x1', 'eager'], ['x2', 'eager']]);
});

test('switching on-demand → warm-idle after start resumes warming', () => {
  const h = harness();
  h.warmer.setPolicy('on-demand');
  h.warmer.start(['x1', 'x2']);
  h.settle();
  assert.equal(h.loaded.length, 0);
  h.warmer.setPolicy('warm-idle');
  h.settle();
  assert.deepEqual(h.ids(), ['x1', 'x2']);
});

test('background warming pauses while the page is hidden and resumes when visible', () => {
  const h = harness();
  h.setHidden(true);
  h.warmer.start(['x1', 'x2', 'x3']);
  h.settle();
  assert.equal(h.loaded.length, 0);
  h.setHidden(false);
  h.settle();
  assert.deepEqual(h.ids(), ['x1', 'x2', 'x3']);
});

test('forget drops a closed view and stops waiting for it', () => {
  const h = harness();
  h.warmer.start(['x1', 'x2', 'x3']);
  h.flush();
  assert.deepEqual(h.ids(), ['x1']);
  h.warmer.forget('x1');  // closed while loading: the next one starts
  h.warmer.forget('x2');
  h.flush();
  assert.deepEqual(h.ids(), ['x1', 'x3']);
});

test('a view with nothing to load does not hold the queue', () => {
  const h = harness({ load: (id, reason) => { h.loaded.push([id, reason]); return id !== 'gone'; } });
  h.warmer.start(['gone', 'x2']);
  h.flush();
  assert.deepEqual(h.ids(), ['gone', 'x2']);
});

test('switch off (staged: false): the shown workspace loads at once, the background two per batch without waiting', () => {
  const h = harness({ staged: false });
  assert.deepEqual(h.warmer.stage(['a', 'b', 'c']), ['a', 'b', 'c']);
  h.warmer.start(['a', 'x1', 'x2', 'x3']);
  h.flush();
  assert.deepEqual(h.ids(), ['x1', 'x2'], 'one batch of two, no load wait');
  h.expire();                    // the 150 ms gap
  h.flush();
  assert.deepEqual(h.ids(), ['x1', 'x2', 'x3']);
  h.expire();
  h.flush();
  assert.equal(h.marks.at(-1), 'warm:end');
});

test('warmOrder: parked first, then recent workspaces, then by distance (right before left)', () => {
  const workspaces = [
    { id: 'w1', members: ['a'] },
    { id: 'w2', members: ['b'] },
    { id: 'w3', members: ['c1', 'c2'] }, // active
    { id: 'w4', members: ['d'] },
    { id: 'w5', members: ['e'] },
  ];
  assert.deepEqual(
    warmOrder({ workspaces, activeWorkspaceId: 'w3', parked: ['p'] }),
    ['p', 'd', 'b', 'e', 'a'],
  );
  assert.deepEqual(
    warmOrder({ workspaces, activeWorkspaceId: 'w3', recent: ['w3', 'w1', 'gone'] }),
    ['a', 'd', 'b', 'e'],
  );
});

test('recent workspaces: most recent first, deduped, capped', () => {
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } };
  rememberRecentWorkspace('w1', storage);
  rememberRecentWorkspace('w2', storage);
  rememberRecentWorkspace('w1', storage);
  assert.deepEqual(recentWorkspaces(storage), ['w1', 'w2']);
  for (let i = 0; i < 20; i++) rememberRecentWorkspace(`x${i}`, storage);
  assert.equal(recentWorkspaces(storage).length, 12);
});
