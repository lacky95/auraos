// lib/nativeConnectors: optional discovery of the ANDI and ASI providers a
// native host (Aura Native) offers through `window.auraNativeQuery`. Absent
// in ordinary browsers (no request); both interfaces discovered
// independently; refusals read by code; timeouts become
// `provider-unavailable`; target-bound info calls.
//
//   cd packages/shell && npx tsx --test test/native-connectors.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dom } from './dom.ts';

const nc = await import('../src/lib/nativeConnectors.ts');

type Args = { request: string; onSuccess: (r: string) => void; onFailure: (c: number, m: string) => void };
const w = dom as unknown as Record<string, unknown>;

const DESCRIBE = {
  andi: {
    interface: 'andi', version: 1, provider: { id: 'aura-native.linux-desktop', version: '0.1.0', title: 'Linux Desktop Connector' },
    capabilities: { 'session.info': 'supported' }, target: { id: 'sess-1', kind: 'desktop-session', label: 'seat0' },
  },
  asi: {
    interface: 'asi', version: 1, provider: { id: 'aura-native.linux-system', version: '0.1.0', title: 'Linux System Connector' },
    capabilities: { 'os.info': 'supported' }, target: { id: 'os-1', kind: 'os-instance', label: 'aura-fedora45' },
  },
};

/** Installs a fake host bridge; `answer` decides per request. Returns the requests seen. */
function fakeHost(answer: (req: Record<string, unknown>, a: Args) => void): Array<Record<string, unknown>> {
  const seen: Array<Record<string, unknown>> = [];
  let id = 0;
  w.auraNativeQuery = (a: Args) => { const req = JSON.parse(a.request); seen.push(req); answer(req, a); return ++id; };
  return seen;
}
const refuse = (a: Args, code: string, message = 'no') => a.onFailure(403, JSON.stringify({ code, category: 'ignored', message }));

test('absent in an ordinary browser: no request, both absent', async () => {
  delete w.auraNativeQuery;
  assert.equal(nc.isSupported(), false);
  assert.deepEqual(await nc.discover(), { andi: { status: 'absent' }, asi: { status: 'absent' } });
});

test('both providers discovered with one describe each, independently', async () => {
  const seen = fakeHost((req, a) => a.onSuccess(JSON.stringify(DESCRIBE[req.interface as 'andi' | 'asi'])));
  assert.equal(nc.isSupported(), true);
  const r = await nc.discover();
  assert.equal(r.andi.status, 'available');
  assert.equal(r.asi.status, 'available');
  assert.deepEqual(seen.map((s) => `${s.interface}:${s.version}:${s.operation}`).sort(), ['andi:1:describe', 'asi:1:describe']);
  assert.ok(seen.every((s) => s.target === undefined), 'describe names no target');
});

test('one interface refused, the other still available', async () => {
  fakeHost((req, a) => (req.interface === 'asi' ? refuse(a, 'unauthorized-caller') : a.onSuccess(JSON.stringify(DESCRIBE.andi))));
  const r = await nc.discover();
  assert.equal(r.andi.status, 'available');
  assert.deepEqual(r.asi, { status: 'refused', refusal: { code: 'unauthorized-caller', category: 'permission-denied', message: 'no' } });
});

test('unknown failures and malformed answers fail closed', async () => {
  fakeHost((req, a) => (req.interface === 'andi' ? a.onFailure(-1, 'gibberish') : a.onSuccess('{"interface":"asi"}')));
  const r = await nc.discover();
  assert.equal(r.andi.status, 'refused');
  assert.equal(r.andi.status === 'refused' && r.andi.refusal.code, 'provider-unavailable');
  assert.equal(r.asi.status === 'refused' && r.asi.refusal.code, 'invalid-request');
});

test('no answer within the timeout counts as provider-unavailable and is cancelled', async () => {
  const cancelled: number[] = [];
  w.auraNativeQueryCancel = (id: number) => { cancelled.push(id); };
  fakeHost(() => { /* never answers */ });
  const r = await nc.discover(20);
  assert.equal(r.andi.status === 'refused' && r.andi.refusal.code, 'provider-unavailable');
  assert.equal(r.asi.status === 'refused' && r.asi.refusal.code, 'provider-unavailable');
  assert.equal(cancelled.length, 2);
  delete w.auraNativeQueryCancel;
});

test('presentation: support read from describe; a version-1 provider has none', async () => {
  fakeHost((req, a) => a.onSuccess(JSON.stringify(DESCRIBE[req.interface as 'andi' | 'asi'])));
  const r = await nc.discover();
  assert.deepEqual(nc.presentationSupport(r.andi), { scene: false, windows: false, hierarchy: false });
  fakeHost((req, a) => a.onSuccess(JSON.stringify(req.interface === 'andi'
    ? { ...DESCRIBE.andi, version: 2, capabilities: { 'session.info': 'supported', 'presentation.scene': 'supported' } }
    : DESCRIBE.asi)));
  assert.deepEqual(nc.presentationSupport((await nc.discover()).andi), { scene: true, windows: false, hierarchy: false });
  assert.deepEqual(nc.presentationSupport({ status: 'absent' }), { scene: false, windows: false, hierarchy: false });
  fakeHost((req, a) => a.onSuccess(JSON.stringify(req.interface === 'andi'
    ? { ...DESCRIBE.andi, version: 3, capabilities: { 'session.info': 'supported', 'presentation.scene': 'supported', 'presentation.windows': 'supported' } }
    : DESCRIBE.asi)));
  assert.deepEqual(nc.presentationSupport((await nc.discover()).andi), { scene: true, windows: true, hierarchy: false });
  // ANDI 4 hierarchy (additive): only with windows and the capability.
  const v4 = { 'session.info': 'supported', 'presentation.scene': 'supported', 'presentation.windows': 'supported', 'presentation.hierarchy': 'supported' };
  fakeHost((req, a) => a.onSuccess(JSON.stringify(req.interface === 'andi' ? { ...DESCRIBE.andi, version: 4, capabilities: v4 } : DESCRIBE.asi)));
  assert.deepEqual(nc.presentationSupport((await nc.discover()).andi), { scene: true, windows: true, hierarchy: true });
  fakeHost((req, a) => a.onSuccess(JSON.stringify(req.interface === 'andi'
    ? { ...DESCRIBE.andi, version: 4, capabilities: { ...v4, 'presentation.windows': 'unsupported' } } : DESCRIBE.asi)));
  assert.deepEqual(nc.presentationSupport((await nc.discover()).andi), { scene: true, windows: false, hierarchy: false });
});

test('presentation (ANDI 3): bindWindow and windowState send version 3; a scene with clip is applied at version 3', async () => {
  const seen = fakeHost((req, a) => {
    if (req.operation === 'presentation.apply') a.onSuccess(JSON.stringify({ serial: (req.scene as { serial: number }).serial }));
    else a.onSuccess('{}');
  });
  assert.deepEqual(await nc.presentationBindWindow('sess-1', 'w7', 'app#a2'), { ok: true, value: {} });
  assert.deepEqual(await nc.presentationWindowState('sess-1', 'app#a2', { maximized: true, fullscreen: false }), { ok: true, value: {} });
  const rect = { x: -100, y: 0, width: 300, height: 200 };
  const clipped = { serial: 4, scale: 1, surfaces: [{ id: 'app#a2', rect, clip: { x: 0, y: 0, width: 200, height: 200 }, z: 2, visible: true }], patches: [], focus: null };
  await nc.presentationApply('sess-1', clipped);
  await nc.presentationApply('sess-1', { ...clipped, surfaces: [{ id: 'app#a2', rect, z: 2, visible: true }] });
  assert.deepEqual(seen.map((s) => [s.operation, s.version]), [
    ['presentation.bindWindow', 3], ['presentation.windowState', 3], ['presentation.apply', 3], ['presentation.apply', 2],
  ]);
  assert.deepEqual([seen[0]!.window, seen[0]!.id], ['w7', 'app#a2']);
  assert.deepEqual([seen[1]!.id, seen[1]!.maximized, seen[1]!.fullscreen], ['app#a2', true, false]);
  // A refusal comes back as data.
  fakeHost((_req, a) => refuse(a, 'invalid-request'));
  const r = await nc.presentationBindWindow('sess-1', 'gone', 'app#a3');
  assert.equal(!r.ok && r.refusal.code, 'invalid-request');
});

test('presentation: apply and close send version 2 with their fields; version-1 operations keep version 1', async () => {
  const seen = fakeHost((req, a) => {
    if (req.operation === 'presentation.apply') a.onSuccess(JSON.stringify({ serial: (req.scene as { serial: number }).serial }));
    else a.onSuccess('{}');
  });
  const scene = { serial: 3, scale: 1, surfaces: [], patches: [], focus: null };
  assert.deepEqual(await nc.presentationApply('sess-1', scene), { ok: true, value: { serial: 3 } });
  assert.deepEqual(await nc.presentationClose('sess-1', 'app#a1'), { ok: true, value: {} });
  assert.deepEqual(seen.map((s) => [s.operation, s.version, s.target]), [
    ['presentation.apply', 2, 'sess-1'], ['presentation.close', 2, 'sess-1'],
  ]);
  assert.equal(seen[1]!.id, 'app#a1');
  await nc.discover();
  assert.ok(seen.slice(2).every((s) => s.version === 1), 'describe stays version 1');
});

test('presentation: subscribe is one persistent query; events are shape-checked; cancel ends it', async () => {
  let args: (Args & { persistent?: boolean }) | null = null;
  const cancelled: number[] = [];
  w.auraNativeQueryCancel = (id: number) => { cancelled.push(id); };
  fakeHost((_req, a) => { args = a; });
  const events: unknown[] = [];
  const ends: unknown[] = [];
  const cancel = nc.presentationSubscribe('sess-1', (e) => events.push(e), (r) => ends.push(r));
  assert.equal(args!.persistent, true);
  assert.equal(JSON.parse(args!.request).operation, 'presentation.subscribe');
  args!.onSuccess(JSON.stringify({ type: 'mapped', id: 'a#1', title: 'foot', width: 640, height: 400 }));
  args!.onSuccess('not json');
  args!.onSuccess(JSON.stringify({ type: 'focus-requested', id: 'a#1' }));
  assert.deepEqual(events, [{ type: 'mapped', id: 'a#1', title: 'foot', width: 640, height: 400 }, { type: 'focus-requested', id: 'a#1' }]);
  cancel();
  assert.equal(cancelled.length, 1);
  args!.onSuccess(JSON.stringify({ type: 'focus-requested', id: 'a#1' }));
  assert.equal(events.length, 2, 'nothing after cancel');
  assert.equal(ends.length, 0);
  // A refusal ends the stream once.
  fakeHost((_req, a) => { args = a; });
  nc.presentationSubscribe('sess-1', () => undefined, (r) => ends.push(r));
  refuse(args!, 'unauthorized-caller');
  assert.equal((ends[0] as { code: string }).code, 'unauthorized-caller');
  delete w.auraNativeQueryCancel;
});

test('presentation: without a host, subscribe ends at once and sends nothing', () => {
  delete w.auraNativeQuery;
  const ends: Array<{ code: string }> = [];
  nc.presentationSubscribe('sess-1', () => undefined, (r) => ends.push(r));
  assert.equal(ends[0]?.code, 'provider-unavailable');
});

test('dev launcher (temporary, not ANDI): describe then launch over its own interface; absent or unsupported → null', async () => {
  const { devLauncher } = await import('../src/lib/presentation/devLauncher.ts');
  const seen = fakeHost((req, a) => {
    if (req.operation === 'describe') a.onSuccess(JSON.stringify({ capabilities: { launch: 'supported' } }));
    else if (req.app === 'single') a.onSuccess(JSON.stringify({ existing: 'app#a0' }));
    else if (req.app === 'foot') a.onSuccess('{}');
    else a.onFailure(404, JSON.stringify({ code: 'unknown-app', message: 'no such app' }));
  });
  const launch = await devLauncher();
  assert.ok(launch);
  assert.deepEqual(await launch!('app#a1', 'nope'), { error: 'no such app' });
  assert.equal(await launch!('app#a2', 'foot'), null, 'started: its window maps');
  assert.deepEqual(await launch!('app#a3', 'single'), { existing: 'app#a0' }, 'answered by the running activity');
  assert.deepEqual(seen, [
    { interface: 'aura-native-dev', version: 1, operation: 'describe' },
    { interface: 'aura-native-dev', version: 1, operation: 'launch', id: 'app#a1', app: 'nope' },
    { interface: 'aura-native-dev', version: 1, operation: 'launch', id: 'app#a2', app: 'foot' },
    { interface: 'aura-native-dev', version: 1, operation: 'launch', id: 'app#a3', app: 'single' },
  ]);
  fakeHost((_req, a) => a.onSuccess(JSON.stringify({ capabilities: { launch: 'unsupported' } })));
  assert.equal(await devLauncher(), null);
  fakeHost((_req, a) => a.onFailure(400, 'unknown interface'));
  assert.equal(await devLauncher(), null);
});

test('info calls name the target and reject answers for another target', async () => {
  const seen = fakeHost((req, a) => {
    if (req.operation === 'session.info') a.onSuccess(JSON.stringify({ target: DESCRIBE.andi.target, sessionType: 'wayland', seat: 'seat0', sessionId: '3', outputs: [] }));
    else a.onSuccess(JSON.stringify({ target: { ...DESCRIBE.asi.target, id: 'someone-else' }, prettyName: 'Fedora', kernelName: 'Linux', kernelRelease: '7', hostname: 'h', chassis: 'vm' }));
  });
  assert.equal((await nc.andiSessionInfo('sess-1'))?.sessionType, 'wayland');
  assert.equal(await nc.asiOsInfo('os-1'), null, 'a different target is not accepted');
  assert.deepEqual(seen.map((s) => s.target), ['sess-1', 'os-1']);
  delete w.auraNativeQuery;
});
