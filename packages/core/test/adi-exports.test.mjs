// The public surface of `@aura/core/adi` (slice 2 of the interface-modularity
// plan: `adi.ts` split into per-module files). `adi-exports.snapshot.json` is
// the runtime surface taken from the single-file `adi.ts` before the split:
// every exported name, and for each value its JSON (key order included) and
// whether it is frozen; for each function its arity. The split must keep it.
// Intentional contract changes since the snapshot are listed in CHANGES, each
// with its reason; nothing else may differ.
// Run via: node tools/run-tests.mjs --only=core

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as adi from '../dist/adi/adi.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SNAPSHOT = JSON.parse(readFileSync(join(HERE, 'adi-exports.snapshot.json'), 'utf8'));

/** name -> (snapshot value) -> expected value. */
const CHANGES = {
  // ADI 3 capability the native host already declares (Aura Native ADR 0067);
  // additive: an older provider's describe reads it as `unsupported`.
  // ADI 4 capability `presentation.hierarchy` (Aura Native ADR 0076, M5 H4):
  // additive like clip, the provider's `child-surfaces` event and the
  // optional `opener` of `window-opened`.
  ADI_CAPABILITY_KEYS: (keys) => [...keys.slice(0, 3), 'presentation.clip', 'presentation.hierarchy', ...keys.slice(3)],
};

test('adi exports: the same names as before the split', () => {
  assert.deepEqual(Object.keys(adi).sort(), Object.keys(SNAPSHOT).sort());
});

for (const [name, snap] of Object.entries(SNAPSHOT)) {
  test(`adi exports: ${name} is unchanged${CHANGES[name] ? ' (except a documented change)' : ''}`, () => {
    const v = adi[name];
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
