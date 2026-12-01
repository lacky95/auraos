// The viewer's view per kind and the fallback when content does not parse (src/lib/view-choice.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse as parseYaml } from 'yaml';
import { chooseView, viewsFor } from '../src/lib/view-choice.ts';

const parsers = {
  json: (t) => JSON.parse(t),
  yaml: (t) => parseYaml(t),
  // Stand-in for DOMParser: an opened tag that is never closed is not well-formed.
  xml: (t) => { if (/<(\w+)>(?![\s\S]*<\/\1>)/.test(t)) throw new Error('mismatched tag at line 1'); },
};

test('every text kind has RAW; richest view first', () => {
  assert.deepEqual(viewsFor('markdown'), ['rendered', 'code', 'raw']);
  assert.deepEqual(viewsFor('json'), ['tree', 'code', 'raw']);
  assert.deepEqual(viewsFor('yaml'), ['tree', 'code', 'raw']);
  assert.deepEqual(viewsFor('xml'), ['code', 'raw']);
  assert.deepEqual(viewsFor('html'), ['page', 'code', 'raw']);
  assert.deepEqual(viewsFor('text'), ['code', 'raw']);
  assert.deepEqual(viewsFor('image'), ['image']);
});

test('valid JSON and YAML open as a tree with the parsed value', () => {
  assert.deepEqual(chooseView('json', '{"a":[1,2]}', parsers), { view: 'tree', value: { a: [1, 2] } });
  assert.deepEqual(chooseView('yaml', 'a:\n  - 1\n  - 2\n', parsers), { view: 'tree', value: { a: [1, 2] } });
});

test('content that does not parse falls back one step, with a hint', () => {
  const j = chooseView('json', '{"a":', parsers);
  assert.equal(j.view, 'code');
  assert.match(j.hint, /^Invalid JSON: .+\. Showing it as code\.$/);
  const y = chooseView('yaml', 'a: [1, 2\nb: : :', parsers);
  assert.equal(y.view, 'code');
  assert.match(y.hint, /^Invalid YAML: /);
  const x = chooseView('xml', '<a><b></a>', parsers);
  assert.deepEqual([x.view, /^Invalid XML: mismatched tag/.test(x.hint)], ['raw', true]);
  assert.deepEqual(chooseView('xml', '<a><b/></a>', parsers), { view: 'code' });
});

test('a wanted view is kept when it fits, ignored when it does not', () => {
  assert.deepEqual(chooseView('json', '{"a":', parsers, 'raw'), { view: 'raw' });
  assert.deepEqual(chooseView('markdown', '# x', parsers, 'code'), { view: 'code' });
  assert.deepEqual(chooseView('markdown', '# x', parsers, 'tree'), { view: 'rendered' });
});
