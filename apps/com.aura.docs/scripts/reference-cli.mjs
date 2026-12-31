// The CLI half of the generated reference (DOCS-1 W4): reference/cli.mdx, every `aura` command with its arguments
// and flags, from scripts/cli-tree.json, the snapshot of the command tree that packages/aura-cli's test
// docs-cli-tree.test.ts compares with buildProgram() (so a new command fails the CLI suite until the snapshot is
// regenerated, and this page fails the docs suite until it is regenerated from the snapshot).
//
// Also the resolver the prose check uses (test/prose-commands.test.mjs): does `aura <words>` name a command?
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { read, REPO } from './source-scan.mjs';
import { stripLabels } from './public-hygiene.mjs';
import { CLI_NOTES } from './reference-data.mjs';

export const CLI_TREE = fileURLToPath(new URL('./cli-tree.json', import.meta.url));
export const cliTree = () => JSON.parse(readFileSync(CLI_TREE, 'utf8'));

/** Text from a command description, safe in MDX prose (labels removed, JSX characters escaped outside code). */
// Beyond stripLabels: a description led by its labels (`D121: …`, `D117 R4: …`), a label opening a parenthesis
// (`(D75 migration …)`) and a "lands with <plan>" note.
const clean = (text) => stripLabels(text)
  .replace(/^(?:D\d{1,3}(?: R\d)?:\s*)(\w)/, (_, c) => c.toUpperCase())
  .replace(/\(D\d{1,3} /g, '(')
  .replace(/\(lands with [^)]*\)/g, '(refused in this release)');
const mdx = (text) => clean(text).split(/(`[^`]*`)/).map((part, i) => (i % 2 ? part
  : part.replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\{/g, '&#123;').replace(/\}/g, '&#125;'))).join('');
const cell = (text) => mdx(text).replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|');
const code = (s) => `\`${s}\``;

/**
 * Targets a resource verb takes that are not resources: `aura restart os` (AuraOS itself) and `aura exec master`
 * (the master container). Checked against commands/verbs.ts, so a removed target fails the docs suite.
 */
export const PSEUDO_TARGETS = { restart: ['os', 'shell', 'aurashell', 'aura-shell'], exec: ['master'] };
export function checkPseudoTargets() {
  const verbs = read('packages/aura-cli/src/commands/verbs.ts');
  if (!verbs.includes(`[${PSEUDO_TARGETS.restart.map((x) => `'${x}'`).join(', ')}].includes(resource)`)) throw new Error('verbs.ts: restart no longer takes os/shell/aurashell/aura-shell');
  if (!verbs.includes("resource === 'master'")) throw new Error("verbs.ts: exec no longer takes 'master'");
}

/** The tree as nodes: { cmd, children } keyed by name and alias. */
export function commandIndex(tree = cliTree()) {
  const root = { cmd: null, children: new Map(), hidden: false };
  for (const c of tree.commands) {
    const parts = c.path.split(' ');
    let node = root;
    for (const p of parts.slice(0, -1)) node = node.children.get(p);
    const child = { cmd: c, children: new Map() };
    node.children.set(parts.at(-1), child);
    for (const a of c.aliases) node.children.set(a, child);
  }
  return root;
}

/**
 * Whether the words after `aura` name a command: the first word is a command, each further lowercase word is a
 * subcommand while the command has subcommands, and a resource verb's first word is one of its resources. Words
 * after a placeholder, a flag or a value stop the walk. Returns null when it resolves, else the reason.
 */
export function resolveCommand(words, tree = cliTree(), index = commandIndex(tree)) {
  const resources = new Map(tree.resources.flatMap((r) => [r.name, ...r.aliases].map((n) => [n, r])));
  const verbs = new Set(tree.resources.flatMap((r) => r.verbs));
  let node = index;
  for (const [i, w] of words.entries()) {
    if (!/^[a-z][a-z0-9-]*(\|[a-z][a-z0-9-]*)*$/.test(w)) return null;
    const alts = w.split('|');
    if (i === 0 || node.children.size) {
      const hits = alts.map((a) => node.children.get(a));
      if (hits.some((h) => !h)) {
        if (i === 0) return `no command 'aura ${alts.find((a, k) => !hits[k])}'`;
        // A command with subcommands may also take an argument (an id, a name): only report words that look
        // like a subcommand of a group whose own arguments are none.
        if (node.cmd && node.cmd.args === '') return `no command 'aura ${node.cmd.path} ${alts.find((a, k) => !hits[k])}'`;
        return null;
      }
      node = hits[0];
      continue;
    }
    // A resource verb: its first word is a resource (or `sdk` for install).
    if (i === 1 && verbs.has(node.cmd.path)) {
      for (const a of alts) {
        if (node.cmd.path === 'install' && a === 'sdk') continue;
        if (PSEUDO_TARGETS[node.cmd.path]?.includes(a)) continue;
        const r = resources.get(a);
        if (!r) return `'aura ${node.cmd.path}': no resource '${a}'`;
        if (!r.verbs.includes(node.cmd.path)) return `'aura ${node.cmd.path}' does not take '${a}'`;
      }
    }
    return null;
  }
  return null;
}

// ── reference/cli.mdx ───────────────────────────────────────────────────────

function optionLines(options) {
  if (!options.length) return [];
  return ['', '| Flag | Meaning |', '|---|---|', ...options.map((o) => `| ${code(o.flags.replace(/\|/g, '\\|'))} | ${cell(o.description)} |`)];
}

export function cliPage() {
  const t = cliTree();
  // The snapshot must still be the CLI's: its producer exists and reads the tree (no stale file from a removed test).
  if (!read(t.generatedBy).includes('buildProgram()')) throw new Error(`${t.generatedBy} no longer builds the tree`);
  const legacy = new Set(t.legacyGroups);
  const top = t.commands.filter((c) => !c.path.includes(' '));
  const under = (p) => t.commands.filter((c) => c.path.startsWith(`${p} `));
  const usage = (c) => `aura ${c.path}${c.args ? ` ${c.args}` : ''}`;

  const L = [];
  L.push('---', 'title: Every aura command', 'description: "Every command of the aura CLI with its arguments and flags, generated from the command tree. The task-oriented guide is the CLI reference."', 'status: alpha', '---', '');
  L.push(`{/* GENERATED by apps/com.aura.docs/scripts/gen-reference.mjs from scripts/cli-tree.json (the snapshot ${t.generatedBy} checks
   against the CLI's command tree). Do not edit: regenerate the snapshot, then run \`node scripts/gen-reference.mjs\`. */}`, '');
  L.push('Every command `aura` has, with its arguments and flags, as `aura <command> --help` shows them. The');
  L.push('[CLI reference](/docs/cli-reference) explains the grammar and the everyday tasks; this page is the full list.');
  L.push('`<x>` is a required argument, `[x]` an optional one, `x...` one or more.', '');
  L.push('Owner actions (grants, installs, approvals, releases) wait for the owner\'s approval in the desktop when they');
  L.push('run in a Terminal, and run directly for the host operator. A refusal names its reason and the fix');
  L.push('([Errors by code](/docs/reference/errors)).', '');

  L.push('## Global flags', '', '| Flag | Meaning |', '|---|---|');
  for (const o of t.globalOptions) L.push(`| ${code(o.flags)} | ${cell(o.description)} |`);
  L.push('| `-V, --version` | Print the version (only as the first argument) |', '| `-h, --help` | Help for any command |', '');

  L.push('## Resource types', '', 'The kubectl-style verbs (`get`, `describe`, `start`, …) take one of these resources. Any name in the Names column works.', '');
  L.push('| Resource | Names | Verbs | What it is |', '|---|---|---|---|');
  for (const r of t.resources) L.push(`| ${code(r.name)} | ${[r.name, ...r.aliases].map(code).join(', ')} | ${r.verbs.join(', ')} | ${cell(r.description)} |`);
  L.push('');

  L.push('## Commands', '');
  for (const c of top) {
    if (c.hidden) continue;
    const subs = under(c.path);
    L.push(`### ${code(usage(c))}`, '', mdx(c.description));
    if (c.aliases.length) L.push('', `Also: ${c.aliases.map((a) => code(`aura ${a}`)).join(', ')}.`);
    L.push(...optionLines(c.options), '');
    for (const s of subs) {
      if (s.hidden) continue;
      L.push(`#### ${code(usage(s))}`, '', mdx(s.description));
      if (CLI_NOTES[s.path]) L.push('', CLI_NOTES[s.path]);
      if (s.aliases.length) L.push('', `Also: ${s.aliases.map((a) => code(`${s.path.split(' ').slice(0, -1).join(' ')} ${a}`)).join(', ')}.`);
      L.push(...optionLines(s.options), '');
    }
  }

  // Current subcommands of a hidden group (`aura app setup|config|profile`).
  for (const [group, names] of Object.entries(t.currentSubcommands)) {
    L.push(`### ${code(`aura ${group} ${names.join('|')}`)}`, '');
    for (const n of names) {
      for (const s of t.commands.filter((c) => c.path === `${group} ${n}` || c.path.startsWith(`${group} ${n} `))) {
        if (s.hidden) continue;
        L.push(`#### ${code(usage(s))}`, '', mdx(s.description), ...optionLines(s.options), '');
      }
    }
  }

  L.push('## Older command forms', '');
  L.push('The command groups from before the kubectl grammar still work but are not in the help. Each prints the new form');
  L.push('when a person runs it in a terminal. Use the new form in scripts and docs.', '');
  L.push('| Older form | Use instead |', '|---|---|');
  // A hint is keyed by the last two words of a nested group's command (`perm grant` is `aura app perm grant`).
  const fullPath = (key) => t.commands.find((c) => c.path === key)?.path ?? t.commands.find((c) => c.path.endsWith(` ${key}`))?.path ?? key;
  for (const [old, now] of Object.entries(t.legacyHints)) L.push(`| ${code(`aura ${fullPath(old)}`)} | ${code(now.replace(/\s+\(or: .*\)$/, '').replace(/\|/g, '\\|'))} |`);
  const hiddenGroups = top.filter((c) => c.hidden && legacy.has(c.path)).map((c) => code(`aura ${c.path}`));
  L.push('', `Hidden groups: ${hiddenGroups.join(', ')}.`, '');
  return L.join('\n');
}

/**
 * The command names the CLI sources register (`.command('name …')` in program.ts and commands/*.ts), read as text:
 * a cross-check of the snapshot that needs no installed workspace, so the docs suite alone notices a command the
 * snapshot lacks (the CLI suite compares the full tree).
 */
export function sourceCommandNames() {
  const dir = 'packages/aura-cli/src/commands';
  const files = ['packages/aura-cli/src/program.ts', ...readdirSync(join(REPO, dir)).filter((f) => f.endsWith('.ts')).map((f) => `${dir}/${f}`)];
  const names = new Set();
  for (const f of files) for (const m of read(f).matchAll(/\.command\(\s*'([a-z_][a-z0-9_-]*)/g)) names.add(m[1]);
  names.delete('__complete');
  return names;
}
