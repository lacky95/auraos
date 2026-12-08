// Reads the tables the generated docs pages are built from straight out of the TypeScript sources: no build,
// no dependency, so the docs tests run without a built core. Each reader throws when its table is not where it
// expects it (a rename in the source fails the docs check loudly instead of generating an empty page).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The repository root (this file is apps/com.aura.docs/scripts/). */
export const REPO = fileURLToPath(new URL('../../../', import.meta.url));

export const read = (rel) => readFileSync(join(REPO, rel), 'utf8');

/**
 * The text with comments, string, template and regex literals blanked out (same length, newlines kept), so
 * brackets can be counted. A `/` starts a regex after an operator or an opening bracket, else it divides.
 */
export function blank(text) {
  const out = text.split('');
  const fill = (from, to) => { for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' '; };
  let i = 0;
  let prev = '';
  while (i < text.length) {
    const c = text[i];
    const d = text[i + 1];
    if (c === '/' && d === '/') { const e = text.indexOf('\n', i); const end = e < 0 ? text.length : e; fill(i, end); i = end; continue; }
    if (c === '/' && d === '*') { const e = text.indexOf('*/', i + 2); const end = e < 0 ? text.length : e + 2; fill(i, end); i = end; continue; }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < text.length && text[j] !== c) { if (text[j] === '\\') j++; j++; }
      fill(i + 1, j); i = j + 1; prev = c; continue;
    }
    if (c === '/' && (prev === '' || '(,=:[!&|?{};+-*%<>~^'.includes(prev))) {
      let j = i + 1;
      let cls = false;
      while (j < text.length && text[j] !== '\n') {
        if (text[j] === '\\') { j += 2; continue; }
        if (text[j] === '[') cls = true; else if (text[j] === ']') cls = false; else if (text[j] === '/' && !cls) break;
        j++;
      }
      fill(i + 1, j); i = j + 1; prev = '/'; continue;
    }
    if (!/\s/.test(c)) prev = c;
    i++;
  }
  return out.join('');
}

const OPEN = { '(': ')', '[': ']', '{': '}' };

/** The index just past the bracket that closes the one at `at` (in blanked text). */
export function closing(blanked, at) {
  const stack = [];
  for (let i = at; i < blanked.length; i++) {
    const c = blanked[i];
    if (OPEN[c]) stack.push(OPEN[c]);
    else if (c === ')' || c === ']' || c === '}') {
      if (stack.pop() !== c) throw new Error(`unbalanced '${c}' at ${i}`);
      if (!stack.length) return i + 1;
    }
  }
  throw new Error(`no closing bracket for ${at}`);
}

/** The raw text of the first `open` bracket after `marker` (inclusive of both brackets). */
export function bracketAfter(text, marker, open, from = 0) {
  const m = blank(text).indexOf(marker, from);
  if (m < 0) throw new Error(`'${marker}' not found`);
  const blanked = blank(text);
  const at = blanked.indexOf(open, m + marker.length);
  if (at < 0) throw new Error(`no '${open}' after '${marker}'`);
  return { start: at, end: closing(blanked, at), text: text.slice(at, closing(blanked, at)) };
}

/** The keys directly inside an object literal's braces (`{ a: …, b: … }`), in source order. */
export function objectKeys(objText) {
  const blanked = blank(objText);
  const keys = [];
  let depth = 0;
  for (let i = 0; i < blanked.length; i++) {
    const c = blanked[i];
    if (OPEN[c]) { depth++; continue; }
    if (c === ')' || c === ']' || c === '}') { depth--; continue; }
    if (depth !== 1) continue;
    const before = blanked.slice(0, i).replace(/[ \t]+$/, '');
    if (!(before.endsWith('{') || before.endsWith(',') || before.endsWith('\n'))) continue;
    const m = /^[ \t\n]*([A-Za-z_$][\w$]*)[ \t]*:/.exec(blanked.slice(i));
    if (m && (m.index === 0)) { keys.push(m[1]); i += m[0].length - 1; }
  }
  return [...new Set(keys)];
}

/** The keys of the `z.object({…})` that a property `name:` (at any depth) holds, e.g. `services: z.array(z.object({`. */
export function nestedObjectKeys(objText, name) {
  const at = objText.search(new RegExp(`\\n\\s*${name}\\s*:\\s*z\\.`));
  if (at < 0) throw new Error(`property '${name}' not found`);
  const inner = bracketAfter(objText, 'z.object(', '{', at);
  return objectKeys(inner.text);
}

/**
 * The string literals of `export const NAME … = [ … ]`, each with the doc comment (`/** … *\/`) right before
 * it, flattened to one line (or '' without one).
 */
export function stringArray(text, name) {
  const at = text.indexOf(`export const ${name}`);
  if (at < 0) throw new Error(`const ${name} not found`);
  // The value's bracket, after the `=` (not a `string[]` in the type).
  const { text: arr } = bracketAfter(text, '=', '[', at);
  const out = [];
  let doc = '';
  const re = /\/\*\*([\s\S]*?)\*\/|\/\/[^\n]*|'([^']*)'|"([^"]*)"/g;
  for (const m of arr.matchAll(re)) {
    if (m[1] !== undefined) { doc = m[1].split('\n').map((l) => l.replace(/^\s*\*\s?/, '').trim()).filter(Boolean).join(' '); continue; }
    if (m[0].startsWith('//')) continue;
    out.push({ value: m[2] ?? m[3], doc });
    doc = '';
  }
  if (!out.length) throw new Error(`${name}: no strings`);
  return out;
}

/** The `'key': 'value'` pairs of `export const NAME … = …({ … })`. */
export function stringRecord(text, name) {
  const { text: obj } = bracketAfter(text, `export const ${name}`, '{');
  const out = {};
  for (const m of obj.matchAll(/'([^']+)'\s*:\s*'([^']+)'/g)) out[m[1]] = m[2];
  if (!Object.keys(out).length) throw new Error(`${name}: no pairs`);
  return out;
}

/** The string literals of `export type NAME = 'a' | 'b' …;` (comments ignored; referenced types are not followed). */
export function unionLiterals(text, name) {
  const m = text.indexOf(`export type ${name} =`);
  if (m < 0) throw new Error(`type ${name} not found`);
  const blanked = blank(text);
  const end = blanked.indexOf(';', m);
  const body = text.slice(m, end).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const out = [...body.matchAll(/'([^']+)'/g)].map((x) => x[1]);
  if (!out.length) throw new Error(`type ${name}: no literals`);
  return out;
}

/** `export const NAME = <number>` (also inside an object: `NAME: <number>`). */
export function numberConst(text, name) {
  const m = new RegExp(`export const ${name}\\s*=\\s*(\\d+)`).exec(text);
  if (!m) throw new Error(`const ${name} not found`);
  return Number(m[1]);
}

/** `export const NAME = { a: 1, b: 2 }` → { a: 1, b: 2 }. */
export function numberRecord(text, name) {
  const { text: obj } = bracketAfter(text, `export const ${name}`, '{');
  const out = {};
  for (const m of obj.matchAll(/([A-Za-z_$][\w$]*)\s*:\s*(\d+)/g)) out[m[1]] = Number(m[2]);
  if (!Object.keys(out).length) throw new Error(`${name}: no numbers`);
  return out;
}

/** The doc comment right before `export const NAME` (flattened), or ''. */
export function docBefore(text, name) {
  const at = text.indexOf(`export const ${name}`);
  if (at < 0) throw new Error(`const ${name} not found`);
  const head = text.slice(0, at).trimEnd();
  if (!head.endsWith('*/')) return '';
  const start = head.lastIndexOf('/**');
  return head.slice(start + 3, -2).split('\n').map((l) => l.replace(/^\s*\*\s?/, '').trim()).filter(Boolean).join(' ');
}

/** The members of `export interface NAME { … }`: name, optional, and the doc comment before each. */
export function interfaceFields(text, name) {
  const { text: body } = bracketAfter(text, `export interface ${name}`, '{');
  const out = [];
  let doc = '';
  let depth = 0;
  for (const line of body.slice(1, -1).split('\n')) {
    const t = line.trim();
    const c = /^\/\*\*(.*?)\*\/$/.exec(t);
    if (depth === 0 && c) { doc = c[1].trim(); continue; }
    if (depth === 0 && t.startsWith('/**')) { doc = t.slice(3).trim(); depth = -1; continue; }
    if (depth === -1) { if (t.endsWith('*/')) { doc += ` ${t.slice(0, -2).replace(/^\*\s?/, '')}`; depth = 0; } else doc += ` ${t.replace(/^\*\s?/, '')}`; continue; }
    if (t.startsWith('//')) continue;
    const m = /^([A-Za-z_$][\w$]*)(\??):/.exec(t);
    if (m && depth === 0) { out.push({ name: m[1], optional: m[2] === '?', doc: doc.trim() }); doc = ''; }
    depth += (t.match(/[{([]/g) ?? []).length - (t.match(/[})\]]/g) ?? []).length;
    if (depth < 0) depth = 0;
  }
  if (!out.length) throw new Error(`interface ${name}: no members`);
  return out;
}

/** The source of a regex constant `export const NAME = /…/;` (as written). */
export function regexConst(text, name) {
  const m = new RegExp(`export const ${name}\\s*=\\s*(/.*/)[a-z]*;`).exec(text);
  if (!m) throw new Error(`regex ${name} not found`);
  return m[1];
}

/**
 * The entries directly inside an object literal's braces, in source order: `{ key, value, doc }` with the raw
 * value text (up to the entry's top-level comma) and the doc comment (`/** … *\/`) right before the key.
 */
export function objectEntries(objText) {
  const blanked = blank(objText);
  const keys = objectKeys(objText);
  const out = [];
  let from = 1;
  for (const key of keys) {
    const m = new RegExp(`(^|[{,\\n])[ \\t]*${key.replace(/\$/g, '\\$')}[ \\t]*:`, 'g');
    m.lastIndex = from;
    let hit;
    // The key at depth 1 (a nested object may use the same name).
    while ((hit = m.exec(blanked))) {
      let depth = 0;
      for (let i = 0; i < hit.index + hit[1].length; i++) {
        const c = blanked[i];
        if (OPEN[c]) depth++; else if (c === ')' || c === ']' || c === '}') depth--;
      }
      if (depth === 1) break;
    }
    if (!hit) throw new Error(`key '${key}' not found`);
    const valueStart = hit.index + hit[0].length;
    let depth = 0;
    let end = valueStart;
    for (; end < blanked.length; end++) {
      const c = blanked[end];
      if (OPEN[c]) depth++;
      else if (c === ')' || c === ']' || c === '}') { if (depth === 0) break; depth--; }
      else if (c === ',' && depth === 0) break;
    }
    const head = objText.slice(from, hit.index + hit[1].length);
    const d = /\/\*\*((?:(?!\*\/)[\s\S])*)\*\/\s*(?:\/\/[^\n]*\s*)*$/.exec(head);
    const doc = d ? d[1].split('\n').map((l) => l.replace(/^\s*\*\s?/, '').trim()).filter(Boolean).join(' ') : '';
    out.push({ key, value: objText.slice(valueStart, end).trim(), doc });
    from = end;
  }
  return out;
}
