// lib/presentation/reattach: the re-attach decision after a Shell reload
// (native windows outlive the page; the provider replays `mapped` on
// subscribe). Pure.
//
//   cd packages/shell && npx tsx --test test/presentation-reattach.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planSync, type ReattachState } from '../src/lib/presentation/reattach.ts';

const state = (p: Partial<Record<keyof ReattachState, string[]>> = {}): ReattachState => ({
  launched: new Set(p.launched ?? []), failed: new Set(p.failed ?? []),
  mapped: new Set(p.mapped ?? []), closing: new Set(p.closing ?? []),
});
const exists = (ids: string[]) => (id: string) => ids.includes(id);

test('first load: native activities without a mapped window are launched', () => {
  assert.deepEqual(planSync(['a#1', 'a#2'], exists(['a#1', 'a#2']), state()), { launch: ['a#1', 'a#2'], adopt: [], close: [] });
});

test('after a reload: a replayed mapped id is adopted, not launched again', () => {
  assert.deepEqual(planSync(['a#1', 'a#2'], exists(['a#1', 'a#2']), state({ mapped: ['a#1'] })), { launch: ['a#2'], adopt: ['a#1'], close: [] });
});

test('after a reload: a mapped window whose activity is gone is closed (not left hidden)', () => {
  assert.deepEqual(planSync(['a#1'], exists(['a#1']), state({ mapped: ['a#1', 'gone#3'] })), { launch: [], adopt: ['a#1'], close: ['gone#3'] });
});

test('a mapped id whose activity exists but is not known as native yet is left alone', () => {
  assert.deepEqual(planSync([], exists(['pending#1']), state({ mapped: ['pending#1'] })), { launch: [], adopt: [], close: [] });
});

test('a launched or adopted window whose view is gone is closed once', () => {
  assert.deepEqual(planSync([], exists([]), state({ launched: ['a#1'], mapped: ['a#1'] })), { launch: [], adopt: [], close: ['a#1'] });
  assert.deepEqual(planSync([], exists([]), state({ mapped: ['a#1'], closing: ['a#1'] })), { launch: [], adopt: [], close: [] }, 'not again while closing');
});

test('already launched, failed or closing ids are not launched again', () => {
  assert.deepEqual(planSync(['a#1', 'b#1', 'c#1'], exists(['a#1', 'b#1', 'c#1']), state({ launched: ['a#1'], failed: ['b#1'], closing: ['c#1'] })), { launch: [], adopt: [], close: [] });
});

test('a window that appears for an activity whose start failed or was impossible is adopted', () => {
  assert.deepEqual(planSync(['a#1'], exists(['a#1']), state({ failed: ['a#1'], mapped: ['a#1'] })), { launch: [], adopt: ['a#1'], close: [] });
});
