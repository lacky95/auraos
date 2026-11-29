// Agent instruction files (D51, D97): AGENTS.md holds the guidance, CLAUDE.md
// is exactly `@AGENTS.md`. Keep primers short (28 KiB guideline): the shipped
// template must fit it; a repo chain over it is a warning (D96 RC3: no gate
// tracks one tool's limit).
// Covers the app template `aura dev new` copies and every system app in apps/.
// (`tools/dep-check.mjs` rule `agents-docs` checks the repo's own chains.)
//
//   pnpm --filter @aura/cli test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

const BUDGET = 28 * 1024;
const POINTER = '@AGENTS.md\n';
const TEMPLATE_REL = join('packages', 'aura-cli', 'src', 'templates', 'app');

function repoRoot(): string {
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    if (existsSync(join(dir, TEMPLATE_REL))) return dir;
    if (dirname(dir) === dir) throw new Error(`no ${TEMPLATE_REL} above ${process.cwd()}`);
  }
}
const ROOT = repoRoot();

/** The app dirs of the repo: tracked manifests (an untracked folder in a checkout is not an app of the release). */
function systemApps(): string[] {
  let manifests: string[];
  try {
    manifests = execFileSync('git', ['-C', ROOT, 'ls-files', '--', 'apps/*/app.manifest.json'], { encoding: 'utf8' })
      .split('\n').filter(Boolean);
  } catch {
    manifests = readdirSync(join(ROOT, 'apps')).map((d) => join('apps', d, 'app.manifest.json'))
      .filter((f) => existsSync(join(ROOT, f)));
  }
  return manifests.map((f) => dirname(f)).sort();
}

test('the app template has AGENTS.md, CLAUDE.md is exactly @AGENTS.md, and AGENTS.md fits the budget', () => {
  const dir = join(ROOT, TEMPLATE_REL);
  assert.ok(existsSync(join(dir, 'AGENTS.md')), 'template AGENTS.md');
  assert.equal(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), POINTER);
  const size = statSync(join(dir, 'AGENTS.md')).size;
  assert.ok(size <= BUDGET, `template AGENTS.md is ${size} bytes (budget ${BUDGET}): move reference material to the Aura Docs`);
  const placeholders = new Set(readFileSync(join(dir, 'AGENTS.md'), 'utf8').match(/\{\{[A-Z_]+\}\}/g) ?? []);
  assert.deepEqual([...placeholders].sort(), ['{{APP_ID}}', '{{APP_NAME}}'], 'only the placeholders dev new fills in for AGENTS.md');
});

test('every system app has AGENTS.md and a CLAUDE.md that is exactly @AGENTS.md (chain length: a warning)', (t) => {
  const apps = systemApps();
  assert.ok(apps.length > 0, 'found the system apps');
  const rootDoc = join(ROOT, 'AGENTS.md');
  const rootBytes = existsSync(rootDoc) ? statSync(rootDoc).size : 0;
  for (const app of apps) {
    const doc = join(ROOT, app, 'AGENTS.md');
    assert.ok(existsSync(doc), `${app}/AGENTS.md exists`);
    assert.equal(readFileSync(join(ROOT, app, 'CLAUDE.md'), 'utf8'), POINTER, `${app}/CLAUDE.md is exactly @AGENTS.md`);
    const chain = rootBytes + statSync(doc).size;
    if (chain > BUDGET) t.diagnostic(`WARN keep primers short: ${app} chain (root + app AGENTS.md) is ${chain} bytes (guideline ${BUDGET})`);
  }
});
