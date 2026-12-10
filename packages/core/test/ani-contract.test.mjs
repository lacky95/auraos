// D144 (ANI v1, type-only): the contract leaf's constants, that its feature ids are runtime feature ids, and that it
// carries no runtime import. Type identity of the re-exported names is checked by `tsc` (src/runtimes/ani.identity.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ANI_VERSION, ANI_FEATURE_IDS, ARI_VERSION, RUNTIME_FEATURE_IDS } from '../dist/index.js';
import * as ani from '../dist/runtimes/ani.js';

test('ANI v1: the version and the existing network feature ids, nothing else', () => {
  assert.equal(ANI_VERSION, 1);
  assert.equal(ARI_VERSION, 1, 'ARI_VERSION is unchanged by the ANI extraction');
  assert.deepEqual([...ANI_FEATURE_IDS], ['network.isolation', 'network.endpointExposure']);
  for (const id of ANI_FEATURE_IDS) assert.ok(RUNTIME_FEATURE_IDS.includes(id), id);
  assert.deepEqual(Object.keys(ani).sort(), ['ANI_FEATURE_IDS', 'ANI_VERSION']);
});

test('ANI v1: the compiled leaf imports nothing', () => {
  const js = readFileSync(new URL('../dist/runtimes/ani.js', import.meta.url), 'utf8');
  assert.doesNotMatch(js, /^\s*import\s/m);
});
