// The generated reference pages (D105 Pass C: errors by code, permissions) equal what
// scripts/gen-reference.mjs makes from the sources now. A new or renamed error code, permission, grant
// family or CLI exit code fails here until the pages are regenerated (`node scripts/gen-reference.mjs` in
// apps/com.aura.docs), and a code without words in scripts/reference-data.mjs fails the generator itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blank, objectKeys, stringArray } from '../scripts/source-scan.mjs';
import { drift, generate, mdx } from '../scripts/gen-reference.mjs';
import { cliTree, sourceCommandNames } from '../scripts/reference-cli.mjs';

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

test('every command the CLI sources register is in the CLI tree snapshot, and the reverse', () => {
  // scripts/cli-tree.json is written by packages/aura-cli/test/docs-cli-tree.test.ts (AURA_WRITE_CLI_TREE=1); the
  // CLI suite compares it with the full tree. This text-level check makes the docs suite notice a new or removed
  // command too.
  const inTree = new Set(cliTree().commands.map((c) => c.path.split(' ').at(-1)));
  const inSource = sourceCommandNames();
  const missing = [...inSource].filter((n) => !inTree.has(n));
  // Names built at run time (`${verb} <resource>`, root.ts `${name}`, whereami.ts `name`) are in the tree but not spelled in the sources.
  const dynamic = new Set(['kill', 'pause', 'resume', 'enable', 'disable', 'master', 'root', 'info', 'whereami']);
  const gone = [...inTree].filter((n) => !inSource.has(n) && !dynamic.has(n));
  assert.deepEqual({ missing, gone }, { missing: [], gone: [] }, 'regenerate the snapshot: AURA_WRITE_CLI_TREE=1 pnpm --filter @aura/cli test');
});
