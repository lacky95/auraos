// The window-flight contract suite against the built-in tracker
// (`createFlightTracker`), over a fake activity table and manifest map: no
// AppManager, no shell, no Valkey.
// Run via: node tools/run-tests.mjs --only=core

import { runFlightContract } from './flight/suite.mjs';
import { createFlightTracker } from '../../dist/flight/index.js';

/** Known product gaps (cases run as todo): none open. */
const gaps = {};

function fakes() {
  const activities = new Map();
  const manifests = new Map();
  const writes = [];
  const ports = {
    activities: {
      getActivity: (id) => activities.get(id),
      getAllActivities: () => [...activities.values()],
      setFlight: (id, flight) => {
        const a = activities.get(id);
        if (!a) return false;
        writes.push([id, flight]);
        if (flight) { a.presentation = 'flight'; a.flight = flight; } else { a.presentation = 'window'; delete a.flight; }
        return true;
      },
    },
    catalog: { getManifest: (id) => manifests.get(id) },
  };
  return { activities, manifests, writes, ports };
}

runFlightContract((ports) => createFlightTracker(ports), fakes, { gaps });
