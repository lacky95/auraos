// The public shell anchor ids (src/anchors.ts, owner 2026-12-23): unique,
// `shell.`-named, each with a one-line description, exported from the barrel.
// The shell's own test (packages/shell/test/presentation-anchors.test.ts)
// checks that it registers each one.
//
//   pnpm --filter @aura/app-sdk test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SHELL_ANCHORS, isShellAnchorId } from '../dist/anchors.js';

test('SHELL_ANCHORS: unique shell.* ids with a one-line description', () => {
  const ids = SHELL_ANCHORS.map((a) => a.id);
  assert.ok(ids.length > 0);
  assert.equal(new Set(ids).size, ids.length);
  for (const a of SHELL_ANCHORS) {
    assert.match(a.id, /^shell(\.[a-z][a-z0-9-]*)+$/, a.id);
    assert.ok(a.description.length > 0 && !a.description.includes('\n'), a.id);
    assert.doesNotMatch(a.description, /[–—]/, a.id);
  }
});

test('isShellAnchorId', () => {
  assert.equal(isShellAnchorId('shell.clock'), true);
  assert.equal(isShellAnchorId('notifications'), false);
  assert.equal(isShellAnchorId('shell.nope'), false);
  assert.equal(isShellAnchorId(42), false);
});

test('the barrel exports the anchors', async () => {
  const src = (await import('node:fs')).readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  assert.match(src, /export \{ SHELL_ANCHORS, isShellAnchorId \} from '\.\/anchors\.js'/);
});
