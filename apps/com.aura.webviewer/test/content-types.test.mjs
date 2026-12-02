// Content types → views, stored extensions and the file-path rule (src/lib/content-types.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  extFor, fileAddress, kindOf, normalizePath, pathFromAddress, typeForPath, validContentType,
} from '../src/lib/content-types.ts';

test('kinds for the special views', () => {
  assert.equal(kindOf('text/markdown').kind, 'markdown');
  assert.equal(kindOf('application/json; charset=utf-8').kind, 'json');
  assert.equal(kindOf('application/ld+json').kind, 'json');
  assert.equal(kindOf('text/yaml').kind, 'yaml');
  assert.equal(kindOf('application/x-yaml').kind, 'yaml');
  assert.equal(kindOf('application/xml').kind, 'xml');
  assert.equal(kindOf('application/atom+xml').kind, 'xml');
  assert.equal(kindOf('text/html').kind, 'html');
  assert.deepEqual(kindOf('text/javascript'), { kind: 'code', lang: 'javascript' });
  assert.equal(kindOf('text/plain').kind, 'text');
  assert.equal(kindOf('text/x-unknown').kind, 'text');
  assert.equal(kindOf('image/png').kind, 'image');
  assert.equal(kindOf('application/pdf').kind, 'other');
});

test('content types are validated, extensions follow them', () => {
  assert.equal(validContentType('Text/Markdown; charset=utf-8'), 'text/markdown');
  for (const bad of ['', 'markdown', 'text/', '/json', 'text/html<script>', 42, null]) assert.equal(validContentType(bad), null, String(bad));
  assert.equal(extFor('text/markdown'), 'md');
  assert.equal(extFor('application/json'), 'json');
  assert.equal(extFor('application/vnd.x+yaml'), 'yaml');
  assert.equal(extFor('text/x-unknown'), 'txt');
  assert.equal(extFor('application/x-thing'), 'bin');
  assert.equal(typeForPath('a/b.YML'), 'application/yaml');
  assert.equal(typeForPath('noext'), 'application/octet-stream');
});

test('paths stay inside the store', () => {
  assert.equal(normalizePath('notes/a.md'), 'notes/a.md');
  assert.equal(normalizePath('/notes//./a.md'), 'notes/a.md');
  assert.equal(normalizePath('notes\\a.md'), 'notes/a.md');
  for (const bad of ['', '/', '..', 'a/../b', '.meta/x', 'a/.hidden', 'a/b?.md', 'x'.repeat(201), 'a/b /c', 42]) {
    assert.equal(normalizePath(bad), null, String(bad));
  }
  assert.equal(normalizePath(Array(13).fill('a').join('/')), null, 'at most 12 levels');
});

test('file addresses round-trip', () => {
  assert.equal(fileAddress('notes/a b.md'), 'file:///notes/a%20b.md');
  assert.equal(pathFromAddress('file:///notes/a%20b.md'), 'notes/a b.md');
  assert.equal(pathFromAddress('file:/x.json?y=1#z'), 'x.json');
  assert.equal(pathFromAddress('/x.json'), 'x.json');
  assert.equal(pathFromAddress('file://host/x.json'), null);
  assert.equal(pathFromAddress('https://example.com/x.json'), null);
  assert.equal(pathFromAddress('file:///%E0%A4%A'), null, 'bad escapes');
});
