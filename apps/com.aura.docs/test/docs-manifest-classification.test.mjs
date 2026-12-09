// docs-manifest-classification (D85 A6, phase8-plan §12): the "Manifest fields by kind" table of the app
// contract page classifies EVERY field of the zod manifest schema (core types/manifest.ts `AppManifestSchema`,
// and the keys of a `services[]` template) exactly once, as requirement, presentation, environment-bound or
// informational; and every field core's requirementsOf() gives a portability note for (runtimes/requirements.ts,
// what `aura dev validate` prints) is environment-bound there. A new manifest field fails this test until it
// has its row.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { read } from '../scripts/source-scan.mjs';
import { classificationRows, schemaFields } from '../scripts/reference-manifest.mjs';

const PAGE = fileURLToPath(new URL('../fumadocs-site/content/docs/app-contract.mdx', import.meta.url));
const KINDS = new Set(['requirement', 'presentation', 'environment-bound', 'informational']);

// The readers are shared with the generated manifest reference (scripts/reference-manifest.mjs).
export { classificationRows, schemaFields };

/** The fields requirementsOf() notes as environment-bound, in the table's spelling. */
export function notedFields() {
  const src = read('packages/core/src/runtimes/requirements.ts');
  const out = new Set();
  for (const m of src.matchAll(/field:\s*`([^`]+)`/g)) {
    out.add(m[1].replace(/\$\{at\}/g, 'services[]').replace(/\[\$\{i\}\]/g, '[]'));
  }
  if (!out.size) throw new Error('requirements.ts: no portability notes found');
  return [...out];
}

test('the source readers find the schema (sanity)', () => {
  const fields = schemaFields();
  for (const f of ['id', 'permissions', 'services', 'setup', 'profiles', 'services[].publish', 'services[].home']) assert.ok(fields.includes(f), f);
  assert.ok(fields.length > 70, `${fields.length} fields`);
  assert.ok(notedFields().includes('services[].dns'));
});

test('every manifest field has exactly one row, with one of the four kinds', () => {
  const rows = classificationRows(readFileSync(PAGE, 'utf8'));
  const count = new Map();
  for (const r of rows) count.set(r.field, (count.get(r.field) ?? 0) + 1);
  const fields = schemaFields();
  const missing = fields.filter((f) => !count.has(f));
  const twice = [...count].filter(([, n]) => n > 1).map(([f]) => f);
  const badKind = rows.filter((r) => !KINDS.has(r.kind)).map((r) => `${r.field}: ${r.kind}`);
  // A row that is not a schema field must name a part of one (`ports.hostPublish[].hostPort`).
  const unknown = rows.map((r) => r.field).filter((f) => !fields.includes(f)
    && !fields.some((top) => f.startsWith(`${top}.`) || f.startsWith(`${top}[]`)));
  assert.deepEqual({ missing, twice, badKind, unknown }, { missing: [], twice: [], badKind: [], unknown: [] });
});

test('every field aura dev validate notes for portability is environment-bound in the table', () => {
  const kind = new Map(classificationRows(readFileSync(PAGE, 'utf8')).map((r) => [r.field, r.kind]));
  const wrong = notedFields().filter((f) => kind.get(f) !== 'environment-bound').map((f) => `${f}: ${kind.get(f) ?? 'no row'}`);
  assert.deepEqual(wrong, []);
});
