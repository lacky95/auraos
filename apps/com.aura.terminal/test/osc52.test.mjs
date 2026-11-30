// A program's OSC 52 copy (full-screen TUIs own the selection) becomes
// clipboard text; queries, clears and junk never do.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { osc52Text, OSC52_MAX } from '../src/osc52.ts';

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');

test('decodes the text for any selection parameter, including the empty one tmux sends', () => {
  assert.equal(osc52Text(`c;${b64('Hello')}`), 'Hello');
  assert.equal(osc52Text(`;${b64('Hello')}`), 'Hello');
  assert.equal(osc52Text(`pc;${b64('two\nlines')}`), 'two\nlines');
});

test('keeps UTF-8 text intact', () => {
  assert.equal(osc52Text(`c;${b64('grüße ✓ 中')}`), 'grüße ✓ 中');
});

test('a clipboard query is never answered', () => {
  assert.equal(osc52Text('c;?'), null);
});

test('clears, malformed and oversized payloads set nothing', () => {
  assert.equal(osc52Text('c;'), null);
  assert.equal(osc52Text('no-separator'), null);
  assert.equal(osc52Text('c;not*base64'), null);
  assert.equal(osc52Text(`c;${Buffer.from([0xff, 0xfe]).toString('base64')}`), null);  // not UTF-8
  assert.equal(osc52Text(`c;${'A'.repeat(OSC52_MAX + 4)}`), null);
});
