// The window-flight contract suite (Phase 8 D2, D97; core/src/flight/types.ts
// `FlightTracker & FlightRules`), run over fakes only.
//
//   runFlightContract(factory, fakes, { gaps })
//     fakes()           fresh ports per case: { activities: Map activityId → AppActivity
//                         (the activity table), writes: [activityId, flight|null] (every
//                         setFlight), manifests: Map appId → AppManifest, ports }
//     factory(ports)    the tracker under test (FlightTracker & FlightRules)
//
// Errors: a coded throw (`code` from FLIGHT_ERROR_CODES) for invalid input, a
// missing permission or the flight cap; `null`/`false` for an activity that is
// unknown or not a flight. State: none of its own; the activity's `flight`
// field is written only through ActivityFlightPort.setFlight. Events:
// `activity:flightChanged` (update | notice | land | takeoff).

import assert from 'node:assert/strict';
import { assertPlain, caseFactory, failure, isolationGuard } from '../harness.mjs';
import { OsEventBus } from '../../../dist/ipc/OsEventBus.js';

const APP = 'com.example.flyer';
const RECT = { x: 10, y: 20, w: 300, h: 200 };

function events() {
  const seen = [];
  const fn = (ev) => seen.push(ev);
  OsEventBus.on('activity:flightChanged', fn);
  return { seen, off: () => OsEventBus.off('activity:flightChanged', fn) };
}

export function runFlightContract(factory, fakes, { gaps = {} } = {}) {
  const guard = isolationGuard('flight');
  const contractCase = caseFactory('flight', gaps);

  function setup({ permissions = ['system.overlay'], flight } = {}) {
    const f = fakes();
    f.manifests.set(APP, { id: APP, name: 'Flyer', permissions, ...(flight ? { flight } : {}) });
    const open = (n, extra = {}) => {
      const activityId = `${APP}#a${n}`;
      f.activities.set(activityId, { activityId, appId: APP, parentInstanceId: APP, path: '/', presentation: 'window', taskId: APP, ...extra });
      return activityId;
    };
    return { ...f, open, tracker: factory(f.ports) };
  }

  contractCase('takeoff', 'takeoff: a window becomes a free flight at its rect, through setFlight, with one event', () => {
    const s = setup();
    const id = s.open(1);
    const ev = events();
    const state = s.tracker.takeOffActivity(id, { rect: RECT }, 'user');
    ev.off();
    assert.equal(state.mode, 'free');
    assert.deepEqual(state.rect, RECT);
    assertPlain(state, 'the flight state');
    assert.deepEqual(s.writes.map(([a, fl]) => [a, fl === null]), [[id, false]], 'one setFlight write');
    assert.equal(s.activities.get(id).presentation, 'flight');
    assert.equal(ev.seen.length, 1);
    assert.equal(ev.seen[0].change, 'takeoff');
    assert.equal(ev.seen[0].presentation, 'flight');
    assert.equal(ev.seen[0].by, 'user');
    assert.deepEqual(s.tracker.getFlights().map((a) => a.activityId), [id]);
  });

  contractCase('rules', 'rules: no system.overlay is flight-not-permitted; the cap is flight-limit', async () => {
    const denied = setup({ permissions: [] });
    const a = denied.open(1);
    assert.equal((await failure(() => denied.tracker.takeOffActivity(a))).code, 'flight-not-permitted');
    assert.equal((await failure(() => denied.tracker.assertMayFly(APP, denied.manifests.get(APP)))).code, 'flight-not-permitted');
    const capped = setup();
    capped.tracker.takeOffActivity(capped.open(1));
    const err = await failure(() => capped.tracker.takeOffActivity(capped.open(2)));
    assert.equal(err.code, 'flight-limit');
    assert.match(err.message, /flight\.maxPerApp=1/);
    assert.equal((await failure(() => capped.tracker.takeOffActivity('nope#a1'))).code, 'activity-not-found');
  });

  contractCase('update', 'update: a valid patch is applied and returned; an invalid one is flight-invalid', async () => {
    const s = setup();
    const id = s.open(1);
    s.tracker.takeOffActivity(id, { rect: RECT });
    const next = s.tracker.updateFlight(id, { perch: { edge: 'left', pos: 2 }, badge: { label: 'hello world, long', count: 3 }, title: 'T' });
    assert.equal(next.folded, true);
    assert.deepEqual(next.anchor, { edge: 'left', pos: 1 }, 'pos clamps');
    assert.equal(next.badge.label, 'hello world,', 'label clamps to 12');
    assert.equal(s.activities.get(id).title, 'T');
    for (const bad of [{ rect: { x: 'a', y: 0, w: 1, h: 1 } }, { mode: 'orbit' }, { anchor: { edge: 'middle', pos: 0 } }, { actions: 'x' }]) {
      assert.equal((await failure(() => s.tracker.updateFlight(id, bad))).code, 'flight-invalid', JSON.stringify(bad));
    }
    assert.equal(s.tracker.updateFlight(`${APP}#a9`, { folded: true }), null, 'unknown activity: null');
  });

  contractCase('notice', 'notice: set, stamped and cleared; an unfolding patch clears it', () => {
    const s = setup();
    const id = s.open(1);
    s.tracker.takeOffActivity(id);
    const n = s.tracker.notifyFlight(id, { level: 'attention', text: 'new' });
    assert.equal(n.notice.level, 'attention');
    assert.equal(typeof n.notice.at, 'number');
    assert.equal(s.tracker.updateFlight(id, { folded: false }).notice, undefined, 'opening acknowledges it');
    s.tracker.notifyFlight(id, { level: 'info' });
    assert.equal(s.tracker.notifyFlight(id, null).notice, undefined);
  });

  contractCase('land', 'land: the flight becomes a window; the event carries the state it left', () => {
    const s = setup();
    const id = s.open(1);
    s.tracker.takeOffActivity(id, { rect: RECT });
    const ev = events();
    assert.equal(s.tracker.landFlight(id), true);
    ev.off();
    assert.equal(s.activities.get(id).presentation, 'window');
    assert.equal(s.activities.get(id).flight, undefined);
    assert.equal(s.writes.at(-1)[1], null, 'landing writes null');
    assert.equal(ev.seen[0].change, 'land');
    assert.equal(ev.seen[0].presentation, 'window');
    assert.deepEqual(ev.seen[0].flight.rect, RECT);
    assert.equal(s.tracker.landFlight(id), false, 'a window does not land');
    assert.deepEqual(s.tracker.getFlights(), []);
  });

  contractCase('normalize', 'normalize: manifest defaults fill a request; a bad mode is flight-invalid', async () => {
    const s = setup();
    const f = s.tracker.normalize({}, { maxPerApp: 1, defaultMode: 'edge', modes: ['edge'], defaultSize: { w: 400, h: 300 } });
    assert.equal(f.mode, 'edge');
    assert.deepEqual(f.modes, ['edge']);
    assert.deepEqual(f.size, { w: 400, h: 300 });
    assert.deepEqual(f.edgeAnchor, f.anchor);
    assertPlain(f, 'a normalized flight');
    assert.equal((await failure(() => s.tracker.normalize({ mode: 'orbit' }))).code, 'flight-invalid');
  });

  guard.finish();
}
