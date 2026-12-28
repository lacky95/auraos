// The window-flight contract suite (Phase 8 D2, D97; core/src/flight/types.ts
// `FlightTracker & FlightRules`) against the built-in tracker
// (`createFlightTracker`), over a fake activity table and manifest map: no
// AppManager, no shell, no Valkey. The cases call `test()` here (not through
// `caseFactory`), so the runner attributes them to this file.
//
// Errors: a coded throw (`code` from FLIGHT_ERROR_CODES) for invalid input, a
// missing permission or the flight cap; `null`/`false` for an activity that is
// unknown or not a flight. State: none of its own; the activity's `flight` and
// `title` are written only through ActivityFlightPort (`setFlight`, `setTitle`).
// Events: `activity:flightChanged` (update | notice | land | takeoff).
// Run via: node tools/run-tests.mjs --only=core

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertPlain, failure, isolationGuard } from './harness.mjs';
import { createFlightTracker } from '../../dist/flight/index.js';
import { OsEventBus } from '../../dist/ipc/OsEventBus.js';

const APP = 'com.example.flyer';
const RECT = { x: 10, y: 20, w: 300, h: 200 };
const guard = isolationGuard('flight');
const label = '[flight contract]';

function setup({ permissions = ['shell.flight'], flight } = {}) {
  const activities = new Map();
  const manifests = new Map([[APP, { id: APP, name: 'Flyer', permissions, ...(flight ? { flight } : {}) }]]);
  const writes = [];
  const ports = {
    activities: {
      getActivity: (id) => activities.get(id),
      getAllActivities: () => [...activities.values()],
      setFlight: (id, fl) => {
        const a = activities.get(id);
        if (!a) return false;
        writes.push([id, 'flight', fl]);
        if (fl) { a.presentation = 'flight'; a.flight = fl; } else { a.presentation = 'window'; delete a.flight; }
        return true;
      },
      setTitle: (id, title) => {
        const a = activities.get(id);
        if (!a) return false;
        writes.push([id, 'title', title]);
        a.title = title;
        return true;
      },
    },
    catalog: { getManifest: (id) => manifests.get(id) },
    // The composition root's port: here an app that requests shell.flight holds it.
    grants: { mayFly: async (id) => manifests.get(id)?.permissions.includes('shell.flight') === true },
  };
  const open = (n) => {
    const activityId = `${APP}#a${n}`;
    activities.set(activityId, { activityId, appId: APP, parentInstanceId: APP, path: '/', presentation: 'window', taskId: APP });
    return activityId;
  };
  return { activities, manifests, writes, open, tracker: createFlightTracker(ports) };
}

function events() {
  const seen = [];
  const fn = (ev) => seen.push(ev);
  OsEventBus.on('activity:flightChanged', fn);
  return { seen, off: () => OsEventBus.off('activity:flightChanged', fn) };
}

test(`${label} takeoff: a window becomes a free flight at its rect, through setFlight, with one event`, async () => {
  const s = setup();
  const id = s.open(1);
  const ev = events();
  const state = await s.tracker.takeOffActivity(id, { rect: RECT }, 'user');
  ev.off();
  assert.equal(state.mode, 'free');
  assert.deepEqual(state.rect, RECT);
  assertPlain(state, 'the flight state');
  assert.deepEqual(s.writes.map(([a, k, v]) => [a, k, v === null]), [[id, 'flight', false]], 'one setFlight write');
  assert.equal(s.activities.get(id).presentation, 'flight');
  assert.deepEqual(ev.seen.map((e) => [e.change, e.presentation, e.by]), [['takeoff', 'flight', 'user']]);
  assert.deepEqual(s.tracker.getFlights().map((a) => a.activityId), [id]);
});

test(`${label} rules: no shell.flight is flight-not-permitted; the cap is flight-limit; unknown is activity-not-found`, async () => {
  const denied = setup({ permissions: [] });
  const a = denied.open(1);
  assert.equal((await failure(() => denied.tracker.takeOffActivity(a))).code, 'flight-not-permitted');
  assert.equal((await failure(() => denied.tracker.assertMayFly(APP, denied.manifests.get(APP)))).code, 'flight-not-permitted');
  const capped = setup();
  await capped.tracker.takeOffActivity(capped.open(1));
  const err = await failure(() => capped.tracker.takeOffActivity(capped.open(2)));
  assert.equal(err.code, 'flight-limit');
  assert.match(err.message, /flight\.maxPerApp=1/);
  assert.equal((await failure(() => capped.tracker.takeOffActivity('nope#a1'))).code, 'activity-not-found');
});

test(`${label} update: a valid patch is applied and returned (title through setTitle); an invalid one is flight-invalid and changes nothing`, async () => {
  const s = setup();
  const id = s.open(1);
  await s.tracker.takeOffActivity(id, { rect: RECT });
  const next = s.tracker.updateFlight(id, { perch: { edge: 'left', pos: 2 }, badge: { label: 'hello world, long', count: 3 }, title: 'T' });
  assert.equal(next.folded, true);
  assert.deepEqual(next.anchor, { edge: 'left', pos: 1 }, 'pos clamps');
  assert.equal(next.badge.label, 'hello world,', 'label clamps to 12');
  assert.equal(s.activities.get(id).title, 'T');
  assert.ok(s.writes.some(([a, k, v]) => a === id && k === 'title' && v === 'T'), 'the title goes through setTitle');
  const before = JSON.stringify(s.activities.get(id).flight);
  for (const bad of [{ rect: { x: 'a', y: 0, w: 1, h: 1 } }, { folded: false, mode: 'orbit' }, { anchor: { edge: 'middle', pos: 0 } }, { actions: 'x' }]) {
    assert.equal((await failure(() => s.tracker.updateFlight(id, bad))).code, 'flight-invalid', JSON.stringify(bad));
  }
  assert.equal(JSON.stringify(s.activities.get(id).flight), before, 'a refused patch leaves the flight as it was');
  assert.equal(s.tracker.updateFlight(`${APP}#a9`, { folded: true }), null, 'unknown activity: null');
});

test(`${label} notice: set, stamped and cleared; an unfolding patch clears it`, async () => {
  const s = setup();
  const id = s.open(1);
  await s.tracker.takeOffActivity(id);
  const n = s.tracker.notifyFlight(id, { level: 'attention', text: 'new' });
  assert.equal(n.notice.level, 'attention');
  assert.equal(typeof n.notice.at, 'number');
  assert.equal(s.tracker.updateFlight(id, { folded: false }).notice, undefined, 'opening acknowledges it');
  s.tracker.notifyFlight(id, { level: 'info' });
  assert.equal(s.tracker.notifyFlight(id, null).notice, undefined);
  assert.equal(s.tracker.notifyFlight(`${APP}#a9`, { level: 'info' }), null);
});

test(`${label} land: the flight becomes a window; the event carries the state it left`, async () => {
  const s = setup();
  const id = s.open(1);
  await s.tracker.takeOffActivity(id, { rect: RECT });
  const ev = events();
  assert.equal(s.tracker.landFlight(id), true);
  ev.off();
  assert.equal(s.activities.get(id).presentation, 'window');
  assert.equal(s.activities.get(id).flight, undefined);
  assert.equal(s.writes.at(-1)[2], null, 'landing writes null');
  assert.deepEqual(ev.seen.map((e) => [e.change, e.presentation]), [['land', 'window']]);
  assert.deepEqual(ev.seen[0].flight.rect, RECT);
  assert.equal(s.tracker.landFlight(id), false, 'a window does not land');
  assert.deepEqual(s.tracker.getFlights(), []);
});

test(`${label} normalize and clone: manifest defaults fill a request; a bad mode is flight-invalid; clone is a deep copy`, async () => {
  const s = setup();
  const f = s.tracker.normalize({}, { maxPerApp: 1, defaultMode: 'edge', modes: ['edge'], defaultSize: { w: 400, h: 300 } });
  assert.equal(f.mode, 'edge');
  assert.deepEqual(f.modes, ['edge']);
  assert.deepEqual(f.size, { w: 400, h: 300 });
  assert.deepEqual(f.edgeAnchor, f.anchor);
  assertPlain(f, 'a normalized flight');
  assert.equal((await failure(() => s.tracker.normalize({ mode: 'orbit' }))).code, 'flight-invalid');
  const c = s.tracker.clone(f);
  assert.deepEqual(c, f);
  c.anchor.pos = 0;
  assert.notEqual(f.anchor.pos, 0, 'the copy shares nothing');
});

guard.finish();
