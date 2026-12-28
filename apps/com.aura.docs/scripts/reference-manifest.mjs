// The manifest half of the generated reference (DOCS-1 W4): reference/manifest.mdx, every field of
// app.manifest.json with its type, default and kind. The fields and their types come from the zod schema
// (core types/manifest.ts `AppManifestSchema`, read as text); what each field does comes from the classification
// table on app-contract.mdx ("Manifest fields by kind"), which test/docs-manifest-classification.test.mjs keeps
// complete. So the page has no words of its own to drift: a new field fails the classification test until it has
// its row, and this page until it is regenerated.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { blank, bracketAfter, closing, nestedObjectKeys, objectEntries, objectKeys, read } from './source-scan.mjs';
import { stripLabels } from './public-hygiene.mjs';

export const MANIFEST_SRC = 'packages/core/src/types/manifest.ts';
const CONTRACT_PAGE = fileURLToPath(new URL('../fumadocs-site/content/docs/app-contract.mdx', import.meta.url));

/** The table rows between the page's classification markers: [{ field, kind, what }]. */
export function classificationRows(text = readFileSync(CONTRACT_PAGE, 'utf8')) {
  const m = /\{\/\* manifest-classification:start \*\/\}([\s\S]*?)\{\/\* manifest-classification:end \*\/\}/.exec(text);
  if (!m) throw new Error('app-contract.mdx: no manifest-classification markers');
  return m[1].split('\n').filter((l) => /^\|\s*`/.test(l)).map((l) => {
    const cells = l.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim());
    return { field: cells[0].replace(/^`|`$/g, ''), kind: cells[1], what: cells[2] ?? '' };
  });
}

const schemaText = () => bracketAfter(read(MANIFEST_SRC), 'export const AppManifestSchema', '{').text;

/** The schema's fields: the top-level keys and `services[].<key>`. */
export function schemaFields() {
  const text = schemaText();
  return [...objectKeys(text), ...nestedObjectKeys(text, 'services').map((k) => `services[].${k}`)];
}

/** The entries of the services[] template object. */
function serviceEntries(text) {
  const at = text.search(/\n\s*services\s*:\s*z\./);
  if (at < 0) throw new Error("property 'services' not found");
  return objectEntries(bracketAfter(text, 'z.object(', '{', at).text);
}

/**
 * A zod expression as a reader's type: `string`, `integer`, `'a' | 'b'`, `boolean`, `list`, `object`, `map`, or
 * the named schema; plus `optional` / the default. Only the outer call and its top-level chain are read.
 */
export function zodType(expr) {
  let src = expr.trim();
  // z.preprocess(fn, X): a reader sees X (the preprocess only accepts older spellings).
  const pre = /^z\.preprocess\(\s*\w+\s*,\s*/.exec(src);
  if (pre) { const end = closing(blank(src), 'z.preprocess'.length); src = src.slice(pre[0].length, end - 1) + src.slice(end); }
  const b = blank(src);
  const head = /^(z\.([A-Za-z]+)|([A-Z][A-Za-z]*Schema))/.exec(src);
  if (!head) return { type: 'see the schema', presence: '' };
  let chainFrom = head[0].length;
  let type;
  if (head[3]) type = `object (${head[3].replace(/Schema$/, '')})`;
  else {
    const fn = head[2];
    const open = b.indexOf('(', head[0].length - 1);
    const end = open >= 0 && open === head[0].length ? closing(b, open) : head[0].length;
    chainFrom = end;
    const arg = src.slice(open + 1, end - 1);
    if (fn === 'enum') {
      // z.enum(['a', 'b']) or z.enum(NAME) with `const NAME = ['a', 'b'] as const` in the schema files.
      const list = /^[A-Z_][A-Z0-9_]*$/.test(arg.trim())
        ? ([MANIFEST_SRC, 'packages/core/src/types/setupManifest.ts'].map((f) => new RegExp(`const ${arg.trim()}\\b[^=]*=\\s*\\[([^\\]]*)\\]`).exec(read(f))?.[1]).find(Boolean) ?? '') : arg;
      type = [...list.matchAll(/'([^']*)'/g)].map((m) => code(`'${m[1]}'`)).join(' \\| ') || `see ${code(arg.trim())}`;
    }
    else if (fn === 'literal') type = code(arg.split(',')[0].trim());
    else if (fn === 'string') type = 'string';
    else if (fn === 'number') type = /^\.int\(\)/.test(src.slice(end)) ? 'integer' : 'number';
    else if (fn === 'boolean') type = 'boolean';
    else if (fn === 'array') type = 'list';
    else if (fn === 'object' || fn === 'strictObject') type = 'object';
    else if (fn === 'record') type = 'map';
    else if (fn === 'union' || fn === 'discriminatedUnion') type = 'one of several shapes';
    else type = fn;
  }
  // The top-level chain after the outer call: `.optional()`, `.default(x)`, `.min(1)`.
  const chain = [];
  let i = chainFrom;
  while (i < src.length && b[i] === '.') {
    const m = /^\.([A-Za-z]+)\(/.exec(src.slice(i));
    if (!m) break;
    const open = i + m[0].length - 1;
    const end = closing(b, open);
    chain.push({ name: m[1], arg: src.slice(open + 1, end - 1).trim() });
    i = end;
  }
  const def = chain.find((c) => c.name === 'default');
  const presence = def ? `default ${code(def.arg.replace(/\s+/g, ' '))}` : chain.some((c) => c.name === 'optional') ? 'optional' : 'required';
  return { type, presence };
}
const code = (s) => `\`${s}\``;
const cell = (text) => stripLabels(text).replace(/\s*\n\s*/g, ' ').replace(/(?<!\\)\|/g, '\\|');

export function manifestPage() {
  const text = schemaText();
  const rows = new Map(classificationRows().map((r) => [r.field, r]));
  const fields = [
    ...objectEntries(text).map((e) => ({ field: e.key, ...zodType(e.value) })),
    ...serviceEntries(text).map((e) => ({ field: `services[].${e.key}`, ...zodType(e.value) })),
  ];
  const missing = fields.filter((f) => !rows.has(f.field)).map((f) => f.field);
  if (missing.length) throw new Error(`no classification row on app-contract.mdx for ${missing.join(', ')}`);

  const L = [];
  L.push('---', 'title: Manifest reference', 'description: "Every field of app.manifest.json: its type, its default and what AuraOS does with it. Generated from the manifest schema."', 'status: alpha', '---', '');
  L.push(`{/* GENERATED by apps/com.aura.docs/scripts/gen-reference.mjs from ${MANIFEST_SRC} (AppManifestSchema) and the
   "Manifest fields by kind" table of app-contract.mdx. Do not edit: run \`node scripts/gen-reference.mjs\`. */}`, '');
  L.push('Every app has an `app.manifest.json` at its root. `aura dev validate` checks it against the schema below and');
  L.push('prints a portability note for each environment-bound field; `aura dev new` writes a valid one.', '');
  L.push('- **Type**: what the field holds. A list or object field has its own shape; the schema');
  L.push(`  (${code(MANIFEST_SRC)}) and the linked pages describe it.`);
  L.push('- **Default**: what AuraOS uses when the field is absent; `required` fields have to be there, `optional` ones have no default.');
  L.push('- **Kind**: what the field ties your app to ([Manifest fields by kind](/docs/app-contract#manifest-fields-by-kind)).');
  L.push('- The permissions an app can declare in `permissions[]` are on the [Permissions reference](/docs/reference/permissions).', '');

  const table = (list) => {
    const out = ['| Field | Type | Default | Kind | What AuraOS does with it |', '|---|---|---|---|---|'];
    for (const f of list) {
      const r = rows.get(f.field);
      out.push(`| ${code(f.field)} | ${f.type} | ${f.presence} | ${r.kind} | ${cell(r.what)} |`);
    }
    return out;
  };
  L.push('## Top-level fields', '', ...table(fields.filter((f) => !f.field.startsWith('services[].'))), '');
  L.push('## Sidecar templates: `services[]`', '');
  L.push('Each entry of `services[]` declares a sidecar container next to an instance ([Sidecars](/docs/sidecars)).', '');
  L.push(...table(fields.filter((f) => f.field.startsWith('services[].'))), '');

  const parts = [...rows.values()].filter((r) => !fields.some((f) => f.field === r.field));
  if (parts.length) {
    L.push('## Parts of fields', '', 'Rows of the classification for one part of a field above.', '');
    L.push('| Part | Kind | What AuraOS does with it |', '|---|---|---|');
    for (const r of parts) L.push(`| ${code(r.field)} | ${r.kind} | ${cell(r.what)} |`);
    L.push('');
  }
  return L.join('\n');
}
