// The activities contract suite against the in-memory alternative
// (test/contracts/alt/memory-activities.mjs; plan §3.5 "replaceable by contract"):
// a second, independent implementation of the activity model passes the same
// cases, so the suite tests the contract, not AppManager's moved code.
// Run via: node tools/run-tests.mjs --only=core

import { test } from 'node:test';
import { isolationGuard } from './harness.mjs';
import { activitiesContractCases } from './activities/suite.mjs';
import { MemoryActivities } from './alt/memory-activities.mjs';

const guard = isolationGuard('activities (in-memory alternative)');
for (const { title, fn } of activitiesContractCases((ports) => new MemoryActivities(ports))) test(`${title} (alt)`, fn);
guard.finish();
