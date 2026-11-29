// The class-surface parser behind the AppManager region map and the facade-surface
// golden (Phase 8 Stage 0, D97). Dependency-free, like tools/dep-check.mjs: it
// reads a TypeScript file as text, blanks comments, strings and regex literals
// (keeping line numbers and delimiters), and lists the members of one class and
// the file's top-level exports. It assumes the repo's formatting (members at one
// indent level inside the class body), which `pnpm arch` keeps stable.
//
//   parseClassSurface(src, className) -> { class: {line, endLine}, members[], declarations[] }
//
// A member: { name, visibility: public|private|protected, kind: method|getter|setter|field|constructor,
//             static, async, readonly, line, endLine, params, required, rest, length, signature }
//   params    number of declared parameters
//   required  parameters without `?`, a default or `...`
//   length    the JS Function.length (parameters before the first default or rest)
//   signature the header text up to the body, whitespace collapsed (type text: not part of the golden)

/** Blank comments, string/template/regex contents (delimiters kept), preserving offsets and newlines. */
export function blankCode(src) {
  const out = src.split('');
  const n = src.length;
  const blank = (from, to) => { for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' '; };
  let i = 0, prev = '';
  const tmpl = []; // brace depth per open template `${`
  const scanTemplate = (j) => { // j: index after ` or after the } closing a ${...}
    const start = j;
    while (j < n && src[j] !== '`') {
      if (src[j] === '\\') { j += 2; continue; }
      if (src[j] === '$' && src[j + 1] === '{') { blank(start, j); tmpl.push(0); return j + 2; }
      j++;
    }
    blank(start, j);
    return j + 1;
  };
  while (i < n) {
    const c = src[i], d = src[i + 1];
    if (c === '/' && d === '/') { const e = src.indexOf('\n', i); const stop = e < 0 ? n : e; blank(i, stop); i = stop; continue; }
    if (c === '/' && d === '*') { const e = src.indexOf('*/', i + 2); const stop = e < 0 ? n : e + 2; blank(i, stop); i = stop; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1; while (j < n && src[j] !== c && src[j] !== '\n') { if (src[j] === '\\') j++; j++; }
      blank(i + 1, j); i = j + 1; prev = 'x'; continue;
    }
    if (c === '`') { i = scanTemplate(i + 1); prev = 'x'; continue; }
    if (c === '{' && tmpl.length) tmpl[tmpl.length - 1]++;
    if (c === '}' && tmpl.length) {
      if (tmpl[tmpl.length - 1] === 0) { tmpl.pop(); i = scanTemplate(i + 1); prev = 'x'; continue; }
      tmpl[tmpl.length - 1]--;
    }
    if (c === '/' && (prev === '' || /[(,=:[!&|?{};+\-*%<>~^]/.test(prev))) {
      let j = i + 1, cls = false;
      while (j < n && src[j] !== '\n') { if (src[j] === '\\') { j += 2; continue; } if (src[j] === '[') cls = true; else if (src[j] === ']') cls = false; else if (src[j] === '/' && !cls) break; j++; }
      if (src[j] === '/') { blank(i + 1, j); i = j + 1; prev = 'x'; continue; }
    }
    if (!/\s/.test(c)) prev = /[\w$)\]]/.test(c) ? 'x' : c;
    i++;
  }
  return out.join('');
}

const lineOf = (code, idx) => { let l = 1; for (let k = 0; k < idx; k++) if (code[k] === '\n') l++; return l; };

/** Index of the bracket closing the one at `open` (counts () [] {} and, when `angles`, <> except `=>`). */
function matching(code, open, angles = false) {
  const pairs = { '(': ')', '[': ']', '{': '}', '<': '>' };
  const stack = [];
  for (let k = open; k < code.length; k++) {
    const c = code[k];
    if (c === '(' || c === '[' || c === '{' || (angles && c === '<')) stack.push(pairs[c]);
    else if (c === ')' || c === ']' || c === '}' || (angles && c === '>' && code[k - 1] !== '=')) {
      if (stack.pop() !== c) return -1;
      if (!stack.length) return k;
    }
  }
  return -1;
}

/** Split a parameter list at top-level commas. */
function splitTop(text) {
  const parts = []; let depth = 0, cur = '';
  for (let k = 0; k < text.length; k++) {
    const c = text[k];
    if ('([{<'.includes(c)) depth++;
    else if (')]}'.includes(c) || (c === '>' && text[k - 1] !== '=')) depth--;
    if (c === ',' && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim()) parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean);
}

function paramInfo(list) {
  const ps = splitTop(list).map((p) => {
    const rest = p.startsWith('...');
    const head = p.replace(/^\.\.\./, '');
    // the binding name (or pattern) ends at the first top-level ':' or '='
    let depth = 0, cut = head.length, def = false;
    for (let k = 0; k < head.length; k++) {
      const c = head[k];
      if ('([{<'.includes(c)) depth++; else if (')]}>'.includes(c)) depth--;
      if (depth === 0 && (c === ':' || c === '=')) { cut = k; break; }
    }
    // a default is a top-level '=' that is not part of '=>' (after the type, or straight after the name)
    depth = 0;
    for (let k = 0; k < head.length; k++) {
      const c = head[k];
      if ('([{<'.includes(c)) depth++; else if (')]}'.includes(c) || (c === '>' && head[k - 1] !== '=')) depth--;
      if (depth === 0 && c === '=' && head[k + 1] !== '>' && head[k - 1] !== '=' && head[k - 1] !== '!' && head[k + 1] !== '=') { def = true; break; }
    }
    const optional = head.slice(0, cut).trim().endsWith('?');
    return { rest, def, optional };
  });
  let length = 0;
  for (const p of ps) { if (p.rest || p.def) break; length++; }
  return { params: ps.length, required: ps.filter((p) => !p.rest && !p.def && !p.optional).length, rest: ps.some((p) => p.rest), length };
}

const MODIFIERS = new Set(['public', 'private', 'protected', 'readonly', 'static', 'async', 'override', 'declare', 'abstract']);

/** Parse one member header starting at `at` (blanked code); `bodyEnd` is the member's last index. */
function parseMember(code, src, at, bodyEnd) {
  const re = /[#A-Za-z_$][\w$]*/y;
  let k = at; const mods = new Set(); let accessor = null, name = null;
  for (;;) {
    while (/\s/.test(code[k])) k++;
    re.lastIndex = k; const m = re.exec(code); if (!m) return null;
    const word = m[0]; let after = re.lastIndex; while (/[ \t]/.test(code[after])) after++;
    const next = code[after];
    const isName = next === '(' || next === '<' || next === ':' || next === '=' || next === ';' || next === '?' || next === '!' || next === '\n' || next === undefined;
    if (!isName && MODIFIERS.has(word)) { mods.add(word); k = re.lastIndex; continue; }
    if (!isName && (word === 'get' || word === 'set')) { accessor = word; k = re.lastIndex; continue; }
    name = word; k = re.lastIndex; break;
  }
  while (code[k] === ' ' || code[k] === '?' || code[k] === '!') k++;
  let kind, info = { params: 0, required: 0, rest: false, length: 0 };
  let generic = '';
  if (code[k] === '<') { const e = matching(code, k, true); generic = src.slice(k, e + 1); k = e + 1; }
  if (code[k] === '(') {
    const e = matching(code, k);
    info = paramInfo(code.slice(k + 1, e));
    kind = name === 'constructor' ? 'constructor' : accessor === 'get' ? 'getter' : accessor === 'set' ? 'setter' : 'method';
    // the signature: up to the body, the top-level '{' whose match is the member's last character
    // (a return type may itself be an object literal type); an overload ends at ';'
    let s = bodyEnd + 1;
    for (let q = e + 1, depth = 0; q <= bodyEnd; q++) {
      const c = code[q];
      if (c === '{' && depth === 0 && matching(code, q) === bodyEnd) { s = q; break; }
      if ('(<[{'.includes(c)) depth++; else if (')]}'.includes(c) || (c === '>' && code[q - 1] !== '=')) depth--;
    }
    const header = src.slice(at, Math.min(s, bodyEnd + 1));
    return { name, mods, kind, info, generic, signature: header.replace(/\s+/g, ' ').trim() };
  }
  kind = 'field';
  const header = src.slice(at, bodyEnd + 1);
  return { name, mods, kind, info, generic, signature: header.replace(/\s+/g, ' ').replace(/\s*=\s*[\s\S]*$/, '').replace(/;$/, '').trim() };
}

export function parseClassSurface(src, className) {
  const code = blankCode(src);
  const head = new RegExp(`(^|\\n)export\\s+class\\s+${className}\\b[^{]*\\{`).exec(code);
  if (!head) throw new Error(`class ${className} not found`);
  const open = head.index + head[0].length - 1;
  const close = matching(code, open);
  if (close < 0) throw new Error(`class ${className}: unbalanced body`);
  // member starts: a line inside the body, at depth 0 of the body, indented by exactly the body's member
  // indent and starting with an identifier (comments are blanked; continuation lines are deeper or close a bracket)
  const starts = [];
  let depth = 0;
  const indent = /\n([ \t]+)\S/.exec(code.slice(open))?.[1] ?? '  ';
  for (let k = open + 1; k < close; k++) {
    const c = code[k];
    if (c === '\n' && depth === 0 && code.startsWith(indent, k + 1) && /[#A-Za-z_$]/.test(code[k + 1 + indent.length])) starts.push(k + 1 + indent.length);
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
  }
  const members = [];
  for (let idx = 0; idx < starts.length; idx++) {
    const at = starts[idx];
    const nextAt = idx + 1 < starts.length ? starts[idx + 1] : close;
    let end = nextAt - 1; while (end > at && /\s/.test(code[end])) end--;
    const m = parseMember(code, src, at, end);
    if (!m) continue;
    members.push({
      name: m.name,
      visibility: m.name.startsWith('#') || m.mods.has('private') ? 'private' : m.mods.has('protected') ? 'protected' : 'public',
      kind: m.kind, static: m.mods.has('static'), async: m.mods.has('async'), readonly: m.mods.has('readonly'),
      line: lineOf(code, at), endLine: lineOf(code, end),
      params: m.info.params, required: m.info.required, rest: m.info.rest, length: m.info.length,
      signature: m.signature,
    });
  }
  // top-level declarations of the file (functions, classes, consts, types); `exported` marks the module surface
  const exports = [];
  for (const x of code.matchAll(/(^|\n)(export\s+)?(?:declare\s+)?(async\s+)?(function\*?|class|const|let|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g)) {
    const at = x.index + x[1].length;
    const kw = x[4];
    let params = null;
    if (kw.startsWith('function')) {
      let k = at + x[0].length - x[1].length; while (/\s/.test(code[k])) k++;
      if (code[k] === '<') k = matching(code, k, true) + 1;
      if (code[k] === '(') { const e = matching(code, k); params = paramInfo(code.slice(k + 1, e)); }
    }
    exports.push({ name: x[5], exported: Boolean(x[2]), kind: kw === 'let' ? 'const' : kw.replace('*', ''), async: Boolean(x[3]), line: lineOf(code, at), ...(params ? { params: params.params, required: params.required, rest: params.rest, length: params.length } : {}) });
  }
  return { class: { name: className, line: lineOf(code, open), endLine: lineOf(code, close) }, members, declarations: exports };
}
