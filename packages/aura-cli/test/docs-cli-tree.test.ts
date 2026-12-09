// The CLI reference of the docs (apps/com.aura.docs, reference/cli.mdx) is generated from a snapshot of the
// command tree: apps/com.aura.docs/scripts/cli-tree.json. This test builds the tree the CLI really has
// (buildProgram(), the resource registry, the legacy hints) and fails when the snapshot differs, so a new,
// renamed or removed command, argument or flag fails here until the snapshot and the page are regenerated:
//
//   AURA_WRITE_CLI_TREE=1 pnpm --filter @aura/cli test     write the snapshot (needs the workspace installed)
//   node scripts/gen-reference.mjs                          in apps/com.aura.docs: regenerate the page
//
// Without an installed workspace (the docs suite runs on plain node), the failing test prints the new
// snapshot between CLI-TREE-BEGIN / CLI-TREE-END lines, so a build-host run of this suite gives it too.
// A log redactor may mask token- or password-like text in that output (`Bearer …`, `password: …`): diff it
// against the source descriptions before committing it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Command, Option } from 'commander';
import { buildProgram } from '../src/program.js';
import { CURRENT_SUBCOMMANDS, LEGACY_GROUPS, LEGACY_HINTS } from '../src/lib/deprecate.js';
import { RESOURCES, shortName } from '../src/lib/resources.js';

const hidden = (c: Command | Option) => Boolean((c as unknown as { _hidden?: boolean; hidden?: boolean })._hidden ?? (c as Option).hidden);

interface Arg { name(): string; required: boolean; variadic: boolean }
type Node = {
  path: string;
  args: string;
  description: string;
  aliases: string[];
  hidden: boolean;
  options: Array<{ flags: string; description: string }>;
};

function argText(c: Command): string {
  const args = (c as unknown as { registeredArguments: Arg[] }).registeredArguments ?? [];
  return args.map((a) => {
    const n = `${a.name()}${a.variadic ? '...' : ''}`;
    return a.required ? `<${n}>` : `[${n}]`;
  }).join(' ');
}

function walk(c: Command, prefix: string[], out: Node[]): void {
  for (const sub of c.commands) {
    if (sub.name() === '__complete') continue;
    const path = [...prefix, sub.name()];
    out.push({
      path: path.join(' '),
      args: argText(sub),
      description: sub.description(),
      aliases: sub.aliases(),
      hidden: hidden(sub),
      options: sub.options.filter((o) => !o.hidden).map((o) => ({ flags: o.flags, description: o.description ?? '' })),
    });
    walk(sub, path, out);
  }
}

export function cliTree() {
  const program = buildProgram();
  const commands: Node[] = [];
  walk(program, [], commands);
  return {
    generatedBy: 'packages/aura-cli/test/docs-cli-tree.test.ts',
    globalOptions: program.options.map((o) => ({ flags: o.flags, description: o.description ?? '' })),
    commands,
    resources: RESOURCES.map((r) => ({ name: r.name, short: shortName(r), aliases: r.aliases, verbs: r.verbs, description: r.description })),
    legacyGroups: [...LEGACY_GROUPS],
    currentSubcommands: CURRENT_SUBCOMMANDS,
    legacyHints: LEGACY_HINTS,
  };
}

/** The repository root: the first directory up from here that has apps/com.aura.docs. */
function repoRoot(): string {
  for (let d = process.cwd(); ; d = dirname(d)) {
    if (existsSync(join(d, 'apps', 'com.aura.docs', 'scripts'))) return d;
    if (dirname(d) === d) throw new Error('no apps/com.aura.docs above the working directory');
  }
}

test('the docs CLI tree snapshot (apps/com.aura.docs/scripts/cli-tree.json) is the command tree', () => {
  const file = join(repoRoot(), 'apps', 'com.aura.docs', 'scripts', 'cli-tree.json');
  const want = `${JSON.stringify(cliTree(), null, 2)}\n`;
  if (process.env['AURA_WRITE_CLI_TREE'] === '1') writeFileSync(file, want);
  const have = existsSync(file) ? readFileSync(file, 'utf8') : '';
  if (have !== want) process.stdout.write(`CLI-TREE-BEGIN\n${want}CLI-TREE-END\n`);
  assert.ok(have === want, 'out of date: AURA_WRITE_CLI_TREE=1 pnpm --filter @aura/cli test, then node scripts/gen-reference.mjs in apps/com.aura.docs');
});

test('every visible command has a description (the reference has words for it)', () => {
  const none = cliTree().commands.filter((c) => !c.hidden && !c.description.trim()).map((c) => c.path);
  assert.deepEqual(none, []);
});
