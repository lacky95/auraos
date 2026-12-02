// The content cache (src/lib/content-store.ts) in a temporary data dir.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContentError, MAX_BYTES, listContent, putContent, readContent, removeContent, statContent } from '../src/lib/content-store.ts';

const base = () => mkdtempSync(join(tmpdir(), 'wv-store-'));

test('put, stat, read, list, remove', async () => {
  const b = base();
  const m = await putContent({ content: '# Hi', contentType: 'text/markdown; charset=utf-8', path: 'notes/a.md' }, b);
  assert.deepEqual([m.path, m.contentType, m.kind, m.size], ['notes/a.md', 'text/markdown', 'markdown', 4]);
  assert.equal((await readContent('notes/a.md', b)).bytes.toString(), '# Hi');
  await putContent({ content: '{"a":1}', contentType: 'application/json', path: 'b.json' }, b);
  assert.deepEqual((await listContent('', b)).map((f) => f.path).sort(), ['b.json', 'notes/a.md']);
  assert.deepEqual((await listContent('notes', b)).map((f) => f.path), ['notes/a.md']);
  assert.equal(await removeContent('notes/a.md', b), true);
  assert.equal(await statContent('notes/a.md', b), null);
  assert.equal(await removeContent('notes/a.md', b), false);
});

test('the stored type wins over the extension; without a record the extension decides', async () => {
  const b = base();
  await putContent({ content: 'a: 1', contentType: 'application/yaml', path: 'conf.txt' }, b);
  assert.equal((await statContent('conf.txt', b)).kind, 'yaml');
  assert.equal(await statContent('missing.yml', b), null);
});

test('no path: mcp/<id>.<ext>; base64 content', async () => {
  const b = base();
  const m = await putContent({ content: Buffer.from('<a/>').toString('base64'), contentType: 'application/xml', encoding: 'base64' }, b);
  assert.match(m.path, /^mcp\/[0-9a-f-]{12}\.xml$/);
  assert.equal((await readContent(m.path, b)).bytes.toString(), '<a/>');
});

test('refusals: path, type, size, base64', async () => {
  const b = base();
  const code = async (input) => { try { await putContent(input, b); return 'ok'; } catch (e) { assert.ok(e instanceof ContentError); return e.code; } };
  assert.equal(await code({ content: 'x', contentType: 'text/plain', path: '../x.txt' }), 'invalid-path');
  assert.equal(await code({ content: 'x', contentType: 'text/plain', path: '.meta/x' }), 'invalid-path');
  assert.equal(await code({ content: 'x', contentType: 'plain' }), 'invalid-type');
  assert.equal(await code({ content: 'x'.repeat(MAX_BYTES + 1), contentType: 'text/plain' }), 'too-large');
  assert.equal(await code({ content: '%%%', contentType: 'image/png', encoding: 'base64' }), 'invalid-content');
  assert.equal(existsSync(join(b, 'files')) ? readdirSync(join(b, 'files')).length : 0, 0, 'nothing written');
  await assert.rejects(readContent('nope.md', b), (e) => e.code === 'not-found');
});
