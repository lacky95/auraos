// The SDK reference covers the SDK's surface (DOCS-1 W4): every namespace OsClient mounts (`osClient.<ns>`) and
// every entry point of @aura/app-sdk's package.json `exports` is named on sdk-reference.mdx, or is listed below
// with the reason it is not. A new namespace or entry point fails here until it is documented or listed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { bracketAfter, read } from '../scripts/source-scan.mjs';

const PAGE = readFileSync(fileURLToPath(new URL('../fumadocs-site/content/docs/sdk-reference.mdx', import.meta.url)), 'utf8');

/** Not documented on purpose: name → reason. Shrink-only (a stale entry fails). */
const UNDOCUMENTED = {
  'osClient.surface': 'paints a native view over the window; needs a native host around the desktop, no supported client in the alpha',
};

/** The `readonly <ns>: <Type>;` members of the OsClient class. */
export function osClientNamespaces() {
  const src = read('packages/app-sdk/src/OsClient.ts');
  const { text } = bracketAfter(src, 'export class OsClient', '{');
  const out = [...text.matchAll(/^\s+readonly\s+([a-z][A-Za-z]*)\s*:\s*[A-Z]\w*Api\s*;/gm)].map((m) => m[1]);
  if (out.length < 10) throw new Error(`OsClient.ts: only ${out.length} namespaces found`);
  return out;
}

/** The subpaths of the package's `exports` (without '.'). */
export function entryPoints() {
  return Object.keys(JSON.parse(read('packages/app-sdk/package.json')).exports).filter((k) => k !== '.').map((k) => k.replace(/^\.\//, ''));
}

const documentedNs = (ns) => new RegExp(`\\b(?:osClient|os)\\.${ns}\\b|\`${ns}\\.[a-zA-Z*]`).test(PAGE);
const documentedEntry = (sub) => PAGE.includes(`@aura/app-sdk/${sub}\``);

test('every OsClient namespace is documented on sdk-reference.mdx, or listed with a reason', () => {
  const ns = osClientNamespaces();
  const missing = ns.filter((n) => !documentedNs(n) && !UNDOCUMENTED[`osClient.${n}`]).map((n) => `osClient.${n}`);
  const stale = Object.keys(UNDOCUMENTED).filter((k) => k.startsWith('osClient.') && (!ns.includes(k.slice(9)) || documentedNs(k.slice(9))));
  assert.deepEqual({ missing, stale }, { missing: [], stale: [] });
});

test('every package entry point (package.json exports) is documented on sdk-reference.mdx, or listed with a reason', () => {
  const subs = entryPoints();
  assert.ok(subs.includes('runtime/next'), 'sanity');
  const missing = subs.filter((s) => !documentedEntry(s) && !UNDOCUMENTED[`@aura/app-sdk/${s}`]);
  assert.deepEqual(missing, []);
});
