// Phase 8 (D97 §3.3): the AppManager facade keeps every public member of the Stage 0
// snapshot, with the same name, kind and arity, while the decomposition moves the
// bodies into modules. The golden is generated from the source by the parser the
// region map uses (tools/arch/class-surface.mjs):
//
//   AURA_UPDATE_GOLDEN=1 node --test packages/core/test/facade-surface.test.mjs
//
// rewrites test/golden/facade-surface.json. Do that only for an intended surface
// change (a train adding a member before the freeze, or an owner-approved change),
// and say so in the commit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { facadeSurface, stableJson } from '../../../tools/arch/appmanager-regions.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..');
const GOLDEN = join(HERE, 'golden', 'facade-surface.json');

const surface = facadeSurface(ROOT);

test('facade surface: AppManager keeps every public member with its kind and arity (golden)', () => {
  if (process.env.AURA_UPDATE_GOLDEN === '1' || !existsSync(GOLDEN)) {
    const missing = !existsSync(GOLDEN);
    mkdirSync(dirname(GOLDEN), { recursive: true });
    writeFileSync(GOLDEN, stableJson(surface));
    if (missing) assert.fail(`golden was missing; recorded ${GOLDEN} from the current source (run again to compare)`);
    return;
  }
  const golden = JSON.parse(readFileSync(GOLDEN, 'utf8'));
  const key = (m) => `${m.kind} ${m.name}`;
  const have = new Map(surface.members.map((m) => [key(m), m]));
  const want = new Map(golden.members.map((m) => [key(m), m]));
  const lost = [...want.keys()].filter((k) => !have.has(k));
  const added = [...have.keys()].filter((k) => !want.has(k));
  assert.deepEqual(lost, [], `public members lost from the facade (callers break): ${lost.join(', ')}`);
  assert.deepEqual(added, [], `public members added to the facade (new code uses the module handles, §3.3; else AURA_UPDATE_GOLDEN=1): ${added.join(', ')}`);
  for (const [k, m] of want) assert.deepEqual(have.get(k), m, `${k}: kind, async, arity unchanged`);
  assert.deepEqual(surface.exports, golden.exports, 'the file\'s exports (getAppManager, initAppManager, helpers) unchanged');
});

test('facade surface: the parser agrees with the compiled class (Function.length, accessors)', async (t) => {
  const dist = join(HERE, '..', 'dist', 'app-manager', 'AppManager.js');
  if (!existsSync(dist)) { t.skip('no dist (run tsc first; `pnpm --filter @aura/core test` does)'); return; }
  const { AppManager } = await import('../dist/app-manager/AppManager.js');
  const proto = AppManager.prototype;
  for (const m of surface.members) {
    if (m.kind === 'field') continue; // instance properties: set in the constructor
    const d = Object.getOwnPropertyDescriptor(proto, m.name);
    assert.ok(d, `${m.name} is on AppManager.prototype`);
    if (m.kind === 'getter') assert.equal(typeof d.get, 'function', `${m.name} is a getter`);
    else {
      assert.equal(typeof d.value, 'function', `${m.name} is a method`);
      assert.equal(d.value.length, m.length, `${m.name}.length`);
    }
  }
});
