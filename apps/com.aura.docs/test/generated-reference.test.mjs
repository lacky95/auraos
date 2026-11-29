// The generated reference pages (D105 Pass C: errors by code, permissions) equal what
// scripts/gen-reference.mjs makes from the sources now. A new or renamed error code, permission, grant
// family or CLI exit code fails here until the pages are regenerated (`node scripts/gen-reference.mjs` in
// apps/com.aura.docs), and a code without words in scripts/reference-data.mjs fails the generator itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blank, objectKeys, stringArray } from '../scripts/source-scan.mjs';
import { drift, generate, mdx } from '../scripts/gen-reference.mjs';

test('the generated reference pages are up to date (no drift from the sources)', () => {
  assert.deepEqual(drift(), [], 'run: node scripts/gen-reference.mjs (in apps/com.aura.docs) and commit the pages');
});

test('every error code has its own section, so /docs/reference/errors#<code> resolves', () => {
  const page = Object.entries(generate()).find(([p]) => p.endsWith('errors.mdx'))[1];
  for (const c of ['missing-permission', 'missing-target-permission', 'capability-missing', 'setup-required', 'csrf-required', 'contract-unsupported']) {
    assert.match(page, new RegExp(`^#{3,4} \`${c}\`$`, 'm'), c);
  }
});

test('mdx() escapes JSX and expression characters outside code spans only', () => {
  assert.equal(mdx('a <app> {x} `<app> {x}`'), 'a &lt;app&gt; &#123;x&#125; `<app> {x}`');
});

test('the source scanner skips strings, comments and regex literals when counting brackets', () => {
  const src = "const X = z.object({\n  a: z.string().regex(/^[a-z]{1,3}(\\.x)$/), // { not a key: here\n  b: '{ c: 1 }',\n  d: z.object({ e: 1 }),\n});";
  const at = blank(src).indexOf('{');
  const end = src.lastIndexOf('}') + 1;
  assert.deepEqual(objectKeys(src.slice(at, end)), ['a', 'b', 'd']);
  assert.deepEqual(stringArray("/** doc */\nexport const L: readonly string[] = ['x', /** y doc */ 'y'];", 'L'), [{ value: 'x', doc: '' }, { value: 'y', doc: 'y doc' }]);
});
