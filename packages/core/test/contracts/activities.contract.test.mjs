// The activities contract suite (Phase 8 D1; core/src/activities/types.ts) against
// the built-in implementation (`createActivityService`, the activities region that
// was AppManager's) over fake ports: no AppManager, no runner, no Valkey. The cases
// replace the 12 known `intent-dispatch` failures (a stale fake of AppManager's
// private members). The cases are registered here, so the runner attributes them
// to this file.
// Run via: node tools/run-tests.mjs --only=core

import { test } from 'node:test';
import { isolationGuard } from './harness.mjs';
import { activitiesContractCases } from './activities/suite.mjs';
import { createActivityService } from '../../dist/activities/index.js';

const guard = isolationGuard('activities');
for (const { title, fn } of activitiesContractCases((ports) => createActivityService(ports))) test(title, fn);
guard.finish();
