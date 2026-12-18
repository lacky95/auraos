// A release switch of a system app that changed version goes through updateInstance (onUpdate), which drains every
// instance and starts one per owner without re-opening windows. An owner with several live instances (a multi-instance
// app such as the counter) takes the plain restart instead, which re-opens that owner's windows on its one instance.
//
//   node tools/run-tests.mjs --only=shell
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ownerRunsSeveral } from '../src/lib/appBuilds.ts';

test('one instance per owner: the versioned update path (onUpdate) applies', () => {
  assert.equal(ownerRunsSeveral([]), false);
  assert.equal(ownerRunsSeveral([{ owner: 'a' }]), false);
  assert.equal(ownerRunsSeveral([{ owner: 'a' }, { owner: 'b' }]), false);
});

test('several instances of one owner (also owner-less = the local owner): plain restart keeps their windows', () => {
  assert.equal(ownerRunsSeveral([{ owner: 'a' }, { owner: 'b' }, { owner: 'a' }]), true);
  assert.equal(ownerRunsSeveral([{}, {}]), true);
});
