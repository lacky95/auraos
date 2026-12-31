// D164: the readable system name: random from the Aura lists, changeable, releasable, never the identity.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isSystemName, pickSystemName, randomSystemName, releaseSystemName, setSystemName, systemName, systemNameFile } from '../dist/system/systemName.js';
import { SYSTEM_NAME_ADJECTIVES, SYSTEM_NAME_NOUNS } from '../dist/system/systemNameWords.js';
import { ensureSystemIdentity } from '../dist/system/systemIdentity.js';

const fresh = () => mkdtempSync(join(tmpdir(), 'aura-name-'));

test('the lists: 256 distinct words each, 3 to 7 lowercase letters, none in both', () => {
  for (const l of [SYSTEM_NAME_ADJECTIVES, SYSTEM_NAME_NOUNS]) {
    assert.equal(l.length, 256);
    assert.equal(new Set(l).size, 256);
    for (const w of l) assert.match(w, /^[a-z]{3,7}$/);
  }
  assert.deepEqual(SYSTEM_NAME_ADJECTIVES.filter((w) => SYSTEM_NAME_NOUNS.includes(w)), []);
});

test('picked on first use and kept; the identity is untouched by every change', () => {
  const dir = fresh();
  const id = ensureSystemIdentity(dir);
  const name = systemName(dir);
  assert.ok(isSystemName(name));
  assert.equal(systemName(dir), name);
  assert.notEqual(pickSystemName(dir), name);
  assert.equal(setSystemName('lunar-rover', dir), true);
  assert.equal(systemName(dir), 'lunar-rover');
  releaseSystemName(dir);
  assert.deepEqual(ensureSystemIdentity(dir), id);
});

test('a released name stays released until one is picked', () => {
  const dir = fresh();
  systemName(dir);
  releaseSystemName(dir);
  assert.equal(systemName(dir), null);
  assert.equal(systemName(dir), null);
  assert.ok(isSystemName(pickSystemName(dir)));
});

test('only names of the lists are set; a refused one changes nothing', () => {
  const dir = fresh();
  const before = systemName(dir);
  for (const bad of ['rover-lunar', 'lunar', 'lunar-rover-x', 'Lunar-rover', 'blue-lake', '', null, 7, ['lunar-rover'], '-', '../x-y']) {
    assert.equal(setSystemName(bad, dir), false, String(bad));
  }
  assert.equal(systemName(dir), before);
});

test('a broken file reads as no name and is not replaced by reading', () => {
  const dir = fresh();
  systemName(dir);
  writeFileSync(systemNameFile(dir), '{ broken');
  assert.equal(systemName(dir), null);
  assert.equal(readFileSync(systemNameFile(dir), 'utf-8'), '{ broken');
  assert.ok(isSystemName(pickSystemName(dir)));
  assert.ok(existsSync(systemNameFile(dir)));
});

test('a new name is never the one it replaces', () => {
  for (let i = 0; i < 200; i++) assert.notEqual(randomSystemName('lunar-rover'), 'lunar-rover');
});

test('a first name that cannot be saved is no name, not an error', () => {
  const dir = fresh();
  writeFileSync(join(dir, 'aura'), 'a file where the state directory should be');
  assert.equal(systemName(dir), null);
  assert.throws(() => pickSystemName(dir));
});
