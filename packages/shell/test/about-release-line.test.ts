// Settings > About on an ended release line: what it says, and that it says how old that is.
//
//   node tools/run-tests.mjs --only=shell
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { endedLineText } from '../../../apps/com.aura.settings/src/scripts/releaseLine.ts';

const FINAL = '0.1.0-alpha.release';
const view = (o = {}, line: string | null = 'rc10') => ({ installed: { line }, lines: [
  { line: 'main', type: 'default', state: 'eol', latest: FINAL, successor: null, update: 'none', installedVersion: null },
  { line: 'rc10', type: 'release', state: 'eol', latest: FINAL, successor: 'rc11', update: 'none', installedVersion: FINAL, ...o },
] });

test('an ended line: its final version, the age of the answer, the explicit way on', () => {
  assert.equal(endedLineText(view()), `Release line rc10: ended (as of the last build). Final version: ${FINAL}. Successor: aura update --line rc11`);
  assert.equal(endedLineText(view({ update: 'available', installedVersion: '0.1.0-alpha.rc.10', successor: null })), `Release line rc10: ended (as of the last build). Final version: ${FINAL}.`);
  assert.match(endedLineText(view({ installedVersion: '0.1.0-alpha.release.1' }))!, /You run 0\.1\.0-alpha\.release\.1, not the final version\./);
});

test('nothing is said of a line that has not ended, is not known, or is not this installation\'s', () => {
  for (const v of [view({ state: 'maintenance' }), view({ state: null }), view({}, 'rc11'), view({}, null), { installed: { line: 'rc10' } }]) assert.equal(endedLineText(v), null);
});
