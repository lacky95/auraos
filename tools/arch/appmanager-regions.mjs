#!/usr/bin/env node
// The AppManager region map and re-measure (Phase 8 Stage 0, D97). Dependency-free.
//
//   node tools/arch/appmanager-regions.mjs [--root=<dir>] [--json] [--write] [--check] [--members]
//
// Parses packages/core/src/app-manager/AppManager.ts (tools/arch/class-surface.mjs),
// joins every member with its planned module from tools/arch/appmanager-plan.json
// (phase8-plan.md §3.2, A4 setup, §5 R1) and re-measures what Stage 0 measured:
// file lines, public/private members, shell callers of getAppManager(), the
// dep-check baseline size.
//
//   (default)  a summary per module, then the unassigned, unplanned and stale members
//   --members  also every member with its line range
//   --json     the full map as JSON on stdout
//   --write    rewrite tools/arch/appmanager-regions.json (commit it; diff it after each train merge)
//   --check    exit 1 when a member is missing from the plan (unplanned) or the plan names a member
//              that is gone (stale). Unassigned members never fail: they are listed for the lead.
//
// Exit: 0 ok, 1 --check found unplanned/stale members, 2 tool error.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { blankCode, parseClassSurface } from './class-surface.mjs';
import { isMainModule } from '../../os/main-module.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const APP_MANAGER = 'packages/core/src/app-manager/AppManager.ts';
export const PLAN = 'tools/arch/appmanager-plan.json';
export const OUTPUT = 'tools/arch/appmanager-regions.json';

/** The public surface of the facade: what facade-surface.test.mjs keeps stable (no type text, no lines). */
export function facadeSurface(root) {
  const parsed = parseClassSurface(readFileSync(join(root, APP_MANAGER), 'utf8'), 'AppManager');
  const members = parsed.members
    .filter((m) => m.visibility === 'public' && m.kind !== 'constructor')
    .map(({ name, kind, static: isStatic, async, readonly, params, required, rest, length }) => ({ name, kind, static: isStatic, async, readonly, params, required, rest, length }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.kind.localeCompare(b.kind));
  const exports = parsed.declarations.filter((d) => d.exported)
    .map(({ name, kind, async, params, required, rest, length }) => ({ name, kind, async, ...(params !== undefined ? { params, required, rest, length } : {}) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { file: APP_MANAGER, class: 'AppManager', members, exports };
}

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', 'dist', '.astro', 'test'].includes(e.name)) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|mts|mjs|js|astro)$/.test(e.name) && !/\.d\.m?ts$/.test(e.name) && !/\.test\./.test(e.name)) out.push(p);
  }
  return out;
}

export function regionMap(root) {
  const src = readFileSync(join(root, APP_MANAGER), 'utf8');
  const parsed = parseClassSurface(src, 'AppManager');
  const plan = JSON.parse(readFileSync(join(root, PLAN), 'utf8'));
  const members = [], unplanned = [];
  const seen = { public: new Set(), private: new Set(), declarations: new Set() };
  for (const m of parsed.members) {
    if (m.kind === 'constructor') continue;
    const side = m.visibility === 'public' ? 'public' : 'private';
    const p = plan[side]?.[m.name];
    seen[side].add(m.name);
    if (!p) unplanned.push({ side, name: m.name, kind: m.kind, line: m.line });
    members.push({
      name: m.name, visibility: m.visibility, kind: m.kind, async: m.async, static: m.static, readonly: m.readonly,
      params: m.params, required: m.required, rest: m.rest, length: m.length, lines: [m.line, m.endLine],
      module: p ? p.module : null, basis: p ? p.basis ?? (p.module ? 'inferred' : 'unassigned') : 'unplanned',
      ...(p?.via ? { via: p.via } : {}), ...(p?.proposal ? { proposal: p.proposal } : {}), ...(p?.note ? { note: p.note } : {}),
      ...(m.visibility === 'public' ? { signature: m.signature } : {}),
    });
  }
  const declarations = parsed.declarations.map((d) => {
    const p = plan.declarations?.[d.name];
    seen.declarations.add(d.name);
    if (!p) unplanned.push({ side: 'declarations', name: d.name, kind: d.kind, line: d.line });
    return { ...d, module: p ? p.module : null, basis: p ? (p.module ? 'plan-file' : 'unassigned') : 'unplanned', ...(p?.proposal ? { proposal: p.proposal } : {}), ...(p?.note ? { note: p.note } : {}) };
  });
  const stale = [];
  for (const side of ['public', 'private', 'declarations']) for (const name of Object.keys(plan[side] ?? {})) if (!seen[side].has(name)) stale.push({ side, name });

  // the measure
  const shellFiles = [...walk(join(root, 'packages/shell/src')), ...walk(join(root, 'packages/shell/server'))];
  let callFiles = 0, callSites = 0;
  for (const f of shellFiles) {
    const n = (blankCode(readFileSync(f, 'utf8')).match(/\bgetAppManager\s*\(/g) ?? []).length;
    if (n) { callFiles++; callSites += n; }
  }
  const baselineFile = join(root, 'tools/dep-baseline.json');
  const baseline = existsSync(baselineFile) ? Object.keys(JSON.parse(readFileSync(baselineFile, 'utf8')).entries ?? {}).length : null;
  const ctor = parsed.members.find((m) => m.kind === 'constructor');
  const pub = members.filter((m) => m.visibility === 'public');
  const measure = {
    lines: src.split('\n').length - (src.endsWith('\n') ? 1 : 0),
    class: [parsed.class.line, parsed.class.endLine],
    constructor: ctor ? [ctor.line, ctor.endLine] : null,
    publicMembers: pub.length,
    publicMethods: pub.filter((m) => m.kind === 'method').length,
    publicFields: pub.filter((m) => m.kind === 'field').length,
    publicAccessors: pub.filter((m) => m.kind === 'getter' || m.kind === 'setter').length,
    privateMembers: members.length - pub.length,
    shellCallerFiles: callFiles,
    shellGetAppManagerSites: callSites,
    depBaselineEntries: baseline,
  };
  const modules = {};
  for (const m of members) {
    const k = m.module ?? (m.basis === 'unplanned' ? '(unplanned)' : '(unassigned)');
    modules[k] ??= { public: 0, private: 0, lines: 0, plan: 0, inferred: 0 };
    modules[k][m.visibility === 'public' ? 'public' : 'private']++;
    modules[k].lines += m.lines[1] - m.lines[0] + 1;
    if (m.visibility === 'public' && m.basis === 'plan') modules[k].plan++;
    if (m.visibility === 'public' && m.basis === 'inferred') modules[k].inferred++;
  }
  const unassigned = members.filter((m) => m.basis === 'unassigned').map((m) => ({ name: m.name, visibility: m.visibility, lines: m.lines, proposal: m.proposal ?? null, note: m.note ?? null }))
    .concat(declarations.filter((d) => d.basis === 'unassigned').map((d) => ({ name: d.name, visibility: 'declaration', lines: [d.line, d.line], proposal: d.proposal ?? null, note: d.note ?? null })));
  return { about: 'Generated by tools/arch/appmanager-regions.mjs --write from AppManager.ts and tools/arch/appmanager-plan.json. Do not edit; edit the plan and regenerate.', measure, modules, unassigned, unplanned, stale, members, declarations };
}

/** One line per list item (a member, a module), so a train merge diffs member by member. */
export function stableJson(map) {
  const lines = ['{'];
  const keys = Object.keys(map);
  keys.forEach((k, i) => {
    const v = map[k], comma = i < keys.length - 1 ? ',' : '';
    if (Array.isArray(v)) lines.push(`  ${JSON.stringify(k)}: [`, ...v.map((x, j) => `    ${JSON.stringify(x)}${j < v.length - 1 ? ',' : ''}`), `  ]${comma}`);
    else if (v && typeof v === 'object') { const e = Object.entries(v); lines.push(`  ${JSON.stringify(k)}: {`, ...e.map(([a, b], j) => `    ${JSON.stringify(a)}: ${JSON.stringify(b)}${j < e.length - 1 ? ',' : ''}`), `  }${comma}`); }
    else lines.push(`  ${JSON.stringify(k)}: ${JSON.stringify(v)}${comma}`);
  });
  return lines.join('\n') + '\n}\n';
}

function main() {
  const args = process.argv.slice(2).filter((a) => a !== '--');
  const opt = (n) => args.find((a) => a.startsWith(`--${n}=`))?.split('=').slice(1).join('=');
  const flag = (n) => args.includes(`--${n}`);
  const root = resolve(opt('root') ?? join(HERE, '..', '..'));
  let map;
  try { map = regionMap(root); } catch (err) { console.error(`appmanager-regions: ${err.message}`); process.exit(2); }
  if (flag('write')) writeFileSync(join(root, OUTPUT), stableJson(map));
  if (flag('json')) console.log(JSON.stringify(map, null, 2));
  else {
    const m = map.measure;
    console.log(`AppManager.ts ${m.lines} lines (class ${m.class[0]}-${m.class[1]}, constructor ${m.constructor?.join('-')}); public ${m.publicMembers} (${m.publicMethods} methods, ${m.publicFields} fields, ${m.publicAccessors} accessors), private ${m.privateMembers}`);
    console.log(`shell: ${m.shellCallerFiles} files, ${m.shellGetAppManagerSites} getAppManager() sites; dep-baseline ${m.depBaselineEntries} entries`);
    console.log('\nmodule              public (plan/inferred)  private  member lines');
    for (const [k, v] of Object.entries(map.modules).sort((a, b) => b[1].lines - a[1].lines)) console.log(`${k.padEnd(20)}${String(v.public).padStart(6)} (${v.plan}/${v.inferred})${''.padEnd(10 - String(v.plan).length - String(v.inferred).length)}${String(v.private).padStart(7)}${String(v.lines).padStart(14)}`);
    console.log(`\nunassigned (${map.unassigned.length}, the lead decides):`);
    for (const u of map.unassigned) console.log(`  ${u.visibility.padEnd(11)} ${u.name.padEnd(26)} ${u.lines.join('-').padEnd(11)} proposal ${u.proposal ?? '-'}${u.note ? `: ${u.note}` : ''}`);
    if (map.unplanned.length) { console.log(`\nUNPLANNED (${map.unplanned.length}: new since the plan; add them to ${PLAN}):`); for (const u of map.unplanned) console.log(`  ${u.side} ${u.kind} ${u.name} :${u.line}`); }
    if (map.stale.length) { console.log(`\nSTALE (${map.stale.length}: in the plan, gone from AppManager.ts):`); for (const s of map.stale) console.log(`  ${s.side} ${s.name}`); }
    if (flag('members')) {
      console.log('\nmembers:');
      for (const x of map.members) console.log(`  ${x.visibility.padEnd(9)} ${x.kind.padEnd(7)} ${(x.async ? 'async ' : '') + x.name}${x.kind === 'method' ? `/${x.params}` : ''}  ${x.lines.join('-')}  -> ${x.module ?? x.basis}${x.basis === 'inferred' ? ' (inferred)' : ''}`);
    }
    if (flag('write')) console.log(`\nwrote ${OUTPUT}`);
  }
  process.exit(flag('check') && (map.unplanned.length || map.stale.length) ? 1 : 0);
}

if (isMainModule(import.meta.url)) main();
