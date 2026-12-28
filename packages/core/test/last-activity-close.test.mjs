// D101: what AppManager.closeActivity reports, from which the shell asks the
// user about a background process left without a window. Only the last
// activity of THAT instance counts (every window and flight of it); an app
// without a background process still stops with its last window, and a
// flight takeoff or landing is no close at all. The activities module (D1)
// runs over fake lifecycle ports, the flight module (D2) over its flight port.
//
//   node tools/run-tests.mjs --only=core
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { composeAppManager } from '../dist/system/compose.js';
import { createActivityService } from '../dist/activities/index.js';
import { OsEventBus } from '../dist/ipc/OsEventBus.js';
import { createFlightTracker } from '../dist/flight/index.js';

const BG = { id: 'io.bg.app', name: 'Bg', componentType: 'activity', activityMode: 'multi', backgroundService: true, permissions: ['shell.flight'], flight: { maxPerApp: 2 } };
const FG = { id: 'io.fg.app', name: 'Fg', componentType: 'activity', activityMode: 'multi', backgroundService: false };

function fakeManager() {
  const running = new Set();
  const manifests = (id) => [BG, FG].find((m) => m.id === id);
  const stops = [];
  // The activities module (D1) over fake lifecycle ports, and the flight module (D2) over its flight port, as the AppManager wires them.
  const activities = createActivityService({
    lifecycle: {
      // Instance `<appId>-<n>` of the app; a plain user-owned instance.
      getInstance: (id) => ({ instanceId: id, appId: id.replace(/-\d+$/, ''), state: 'resumed', inPool: false }),
      getInstancesByApp: () => [],
      callOptionalLifecycle: async () => undefined,
      isRunning: (id) => running.has(id),
      async stop(id) { stops.push(id); running.delete(id); },
    },
    catalog: { getManifest: manifests },
    services: {}, previews: {}, flight: null,
  });
  const flight = createFlightTracker({ activities: activities.flightPort, catalog: { getManifest: manifests }, grants: { mayFly: async () => true } });
  return {
    stops,
    run(id) { running.add(id); },
    // A window opened as the shell does (its id is the instance's next one).
    async open(activityId, appId, instanceId) {
      const a = await activities.openActivity(instanceId);
      assert.deepEqual([a.activityId, a.appId], [activityId, appId]);
    },
    closeActivity: (id) => activities.closeActivity(id),
    getActivitiesByInstance: (id) => activities.getActivitiesByInstance(id),
    takeOffActivity: (id, init) => flight.takeOffActivity(id, init),
    landFlight: (id) => flight.landFlight(id),
  };
}

function closedEvents() {
  const seen = [];
  const fn = (ev) => seen.push(ev);
  OsEventBus.on('activity:closed', fn);
  return { seen, off: () => OsEventBus.off('activity:closed', fn) };
}

test('the last window of a background app: last of its instance, the instance keeps running', async () => {
  const m = fakeManager();
  m.run('io.bg.app-1');
  await m.open('io.bg.app-1#a1', BG.id, 'io.bg.app-1');
  const ev = closedEvents();
  const r = await m.closeActivity('io.bg.app-1#a1');
  ev.off();
  assert.deepEqual(r, {
    closed: true, activityId: 'io.bg.app-1#a1', parentInstanceId: 'io.bg.app-1', appId: BG.id,
    lastOfInstance: true, instanceStopped: false, instanceRunning: true,
  });
  assert.deepEqual(m.stops, [], 'a background process is never stopped by the close itself');
  assert.equal(ev.seen.length, 1, 'activity:closed is emitted as before (unchanged payload)');
  assert.deepEqual(Object.keys(ev.seen[0]).sort(), ['activityId', 'appId', 'parentInstanceId']);
});

test('an app without a background process still stops with its last window (unchanged)', async () => {
  const m = fakeManager();
  m.run('io.fg.app-1');
  await m.open('io.fg.app-1#a1', FG.id, 'io.fg.app-1');
  const r = await m.closeActivity('io.fg.app-1#a1');
  assert.equal(r.lastOfInstance, true);
  assert.equal(r.instanceStopped, true);
  assert.equal(r.instanceRunning, false);
  assert.deepEqual(m.stops, ['io.fg.app-1']);
});

test('not the last: another window of the same instance remains; windows of another instance do not count', async () => {
  const m = fakeManager();
  m.run('io.bg.app-1'); m.run('io.bg.app-2');
  await m.open('io.bg.app-1#a1', BG.id, 'io.bg.app-1');
  await m.open('io.bg.app-1#a2', BG.id, 'io.bg.app-1');
  await m.open('io.bg.app-2#a1', BG.id, 'io.bg.app-2');
  const first = await m.closeActivity('io.bg.app-1#a1');
  assert.equal(first.lastOfInstance, false);
  const second = await m.closeActivity('io.bg.app-1#a2');
  assert.equal(second.lastOfInstance, true, 'the other instance\'s window does not keep instance 1 "open"');
  assert.equal(second.instanceRunning, true);
});

test('a flight is a window of its instance: takeoff and landing are no close, and a flight keeps the instance open', async () => {
  const m = fakeManager();
  m.run('io.bg.app-1');
  await m.open('io.bg.app-1#a1', BG.id, 'io.bg.app-1');
  await m.open('io.bg.app-1#a2', BG.id, 'io.bg.app-1');
  const ev = closedEvents();
  await m.takeOffActivity('io.bg.app-1#a2', { rect: { x: 0, y: 0, w: 300, h: 200 } });
  assert.equal(m.getActivitiesByInstance('io.bg.app-1').length, 2, 'takeoff keeps the activity');
  const r = await m.closeActivity('io.bg.app-1#a1');
  assert.equal(r.lastOfInstance, false, 'the flight still holds the instance');
  assert.equal(m.landFlight('io.bg.app-1#a2'), true);
  assert.equal(m.getActivitiesByInstance('io.bg.app-1').length, 1, 'landing keeps the activity');
  ev.off();
  assert.deepEqual(ev.seen.map((e) => e.activityId), ['io.bg.app-1#a1'], 'only the real close emitted activity:closed');
});

test('closing an activity that is already gone reports nothing closed', async () => {
  const m = fakeManager();
  const r = await m.closeActivity('io.bg.app-9#a1');
  assert.equal(r.closed, false);
  assert.equal(r.lastOfInstance, false);
  assert.deepEqual(m.stops, []);
});

// D2: an AppManager built directly gets flights only when a tracker is handed
// in (bootSystem() does so in `desktop`); without one every flight member
// answers `presentation-unavailable`.
test('the facade delegates flights to the handed-in tracker; without one they are presentation-unavailable', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'aura-flight-facade-'));
  try {
    const dirs = { appsDir: join(dataDir, 'apps'), dataDir, baseRootfs: join(dataDir, 'rootfs'), toolchainDir: join(dataDir, 'tc') };
    const desktop = composeAppManager({ ...dirs, flight: createFlightTracker });
    assert.deepEqual(desktop.getFlights(), []);
    assert.equal(desktop.landFlight('io.bg.app-1#a1'), false, 'an unknown activity does not land');
    assert.equal(desktop.updateFlight('io.bg.app-1#a1', { folded: true }), null);
    await assert.rejects(desktop.takeOffActivity('io.bg.app-1#a1'), (e) => e.code === 'activity-not-found');
    const server = composeAppManager(dirs);
    for (const call of [() => server.getFlights(), () => server.landFlight('x#a1'), () => server.takeOffActivity('x#a1'), () => server.notifyFlight('x#a1', null)]) {
      assert.throws(call, (e) => e.code === 'presentation-unavailable');
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
