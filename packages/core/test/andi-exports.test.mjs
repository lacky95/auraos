// The public surface of `@aura/core/andi` (slice 2 of the interface-modularity
// plan: `andi.ts` split into per-module files). `andi-exports.snapshot.json` is
// the runtime surface taken from the single-file `andi.ts` before the split:
// every exported name, and for each value its JSON (key order included) and
// whether it is frozen; for each function its arity. The split must keep it.
// Intentional contract changes since the snapshot are listed in CHANGES, each
// with its reason; nothing else may differ. The interface was named ADI when the
// snapshot was taken; ADR 0080 renamed it ANDI (names in the snapshot renamed
// with it, no value changed).
// Run via: node tools/run-tests.mjs --only=core

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as andi from '../dist/andi/andi.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SNAPSHOT = JSON.parse(readFileSync(join(HERE, 'andi-exports.snapshot.json'), 'utf8'));

/** name -> (snapshot value) -> expected value. */
const CHANGES = {
  // ANDI 3 capability the native host already declares (Aura Native ADR 0067);
  // additive: an older provider's describe reads it as `unsupported`.
  // ANDI 4 capability `presentation.hierarchy` (Aura Native ADR 0076, M5 H4):
  // additive like clip, the provider's `child-surfaces` event and the
  // optional `opener` of `window-opened`.
  ANDI_CAPABILITY_KEYS: (keys) => [...keys.slice(0, 3), 'presentation.clip', 'presentation.hierarchy', ...keys.slice(3)],
};

test('andi exports: the same names as before the split', () => {
  assert.deepEqual(Object.keys(andi).sort(), Object.keys(SNAPSHOT).sort());
});

for (const [name, snap] of Object.entries(SNAPSHOT)) {
  test(`andi exports: ${name} is unchanged${CHANGES[name] ? ' (except a documented change)' : ''}`, () => {
    const v = andi[name];
    if (snap.kind === 'function') {
      assert.equal(typeof v, 'function');
      assert.equal(v.length, snap.length, 'arity');
      return;
    }
    assert.equal(typeof v, snap.kind);
    assert.equal(Object.isFrozen(v), snap.frozen, 'frozen');
    const expected = CHANGES[name] ? CHANGES[name](snap.value) : snap.value;
    assert.equal(JSON.stringify(v), JSON.stringify(expected), 'value and key order');
  });
}
