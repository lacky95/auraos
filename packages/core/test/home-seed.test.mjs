// The user home seed (app-manager/homeSeed.ts): missing files are copied,
// new marked AGENTS.md sections reach homes seeded before they existed, user
// edits are never overwritten, nothing in a home is ever deleted, and the
// shipped seed is the generic AGENTS.md only (owner D96: no product files).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { seedHome, seedSections } from '../dist/app-manager/homeSeed.js';

/** A file an older AuraOS seeded at ~/CLAUDE.md: the copy-only seeder never touches it (audit #2). */
const OLD_HOME_POINTER = '# AuraOS\n\n@AGENTS.md\n';

const REAL_SEED = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'os', 'home-seed');
const put = (p, text) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); };
const SECTION = '<!-- aura:section working-on-aura-apps -->\n## Working on Aura apps\n\nRun `aura dev status <app>`.\n<!-- /aura:section working-on-aura-apps -->\n';

function world() {
  const root = mkdtempSync(join(tmpdir(), 'aura-home-seed-'));
  const seed = join(root, 'seed');
  const home = join(root, 'home');
  put(join(seed, 'AGENTS.md'), `# AuraOS\n\nIntro.\n\n${SECTION}\n## Your notes\n`);
  put(join(seed, '.config', 'aura', 'notes.md'), '# notes\n');   // any second seed file (mechanics only)
  mkdirSync(home, { recursive: true });
  return { seed, home };
}

test('a fresh home gets every seed file, and nothing is appended twice', () => {
  const { seed, home } = world();
  const r = seedHome(seed, home);
  assert.deepEqual(r.copied.sort(), ['.config/aura/notes.md', 'AGENTS.md']);
  assert.deepEqual(r.appended, []);
  const again = seedHome(seed, home);
  assert.deepEqual([again.copied, again.appended], [[], []]);
  assert.equal(readFileSync(join(home, 'AGENTS.md'), 'utf-8'), readFileSync(join(seed, 'AGENTS.md'), 'utf-8'));
});

test('an existing home: the section is appended once after the user\'s text; missing files are copied; nothing else is touched', () => {
  const { seed, home } = world();
  const mine = '# AuraOS — agent primer\n\nOld text.\n\n## Your notes\n\n- my convention\n';
  put(join(home, 'AGENTS.md'), mine);
  put(join(home, 'CLAUDE.md'), OLD_HOME_POINTER);
  const r = seedHome(seed, home);
  assert.deepEqual(r.copied, ['.config/aura/notes.md']);
  assert.deepEqual(r.appended, ['working-on-aura-apps']);
  assert.deepEqual(Object.keys(r).sort(), ['appended', 'copied'], 'the seeder copies only (audit #2)');
  assert.equal(readFileSync(join(home, 'CLAUDE.md'), 'utf-8'), OLD_HOME_POINTER, 'a file the seed does not ship is never removed');
  const after = readFileSync(join(home, 'AGENTS.md'), 'utf-8');
  assert.ok(after.startsWith(mine), 'the user\'s text is untouched');
  assert.equal(after, `${mine}\n${SECTION}`);

  // Idempotent, and the user's later edits inside the section stay.
  writeFileSync(join(home, 'AGENTS.md'), after.replace('Run `aura dev status <app>`.', 'My own wording.'));
  const again = seedHome(seed, home);
  assert.deepEqual([again.copied, again.appended], [[], []]);
  assert.match(readFileSync(join(home, 'AGENTS.md'), 'utf-8'), /My own wording\./);
});

test('user edits are never overwritten: an own file at a seed path is not replaced', () => {
  const { seed, home } = world();
  put(join(home, 'AGENTS.md'), 'mine, no trailing newline');
  put(join(home, '.config', 'aura', 'notes.md'), '# my global rules\n');
  const r = seedHome(seed, home);
  assert.deepEqual(r.copied, []);
  assert.equal(readFileSync(join(home, '.config', 'aura', 'notes.md'), 'utf-8'), '# my global rules\n');
  assert.equal(readFileSync(join(home, 'AGENTS.md'), 'utf-8'), `mine, no trailing newline\n\n${SECTION}`);
});

test('the shipped seed is the generic AGENTS.md only: marked sections, no product file (owner D96 RC2)', () => {
  const sections = seedSections(readFileSync(join(REAL_SEED, 'AGENTS.md'), 'utf-8'));
  // "Working on Aura apps" (Track P) and the MCP token by reference (D89 B5, phase5/d28-b457).
  assert.deepEqual(sections.map((s) => s.name), ['working-on-aura-apps', 'mcp-token-by-reference']);
  assert.match(sections[1].text, /^<!-- aura:section mcp-token-by-reference -->\n[\s\S]*AURA_INSTANCE_TOKEN/);
  assert.match(sections[0].text, /^<!-- aura:section working-on-aura-apps -->\n## Working on Aura apps\n/);
  assert.match(sections[0].text, /aura dev status <app>/);
  const files = readdirSync(REAL_SEED, { recursive: true, withFileTypes: true }).filter((d) => d.isFile())
    .map((d) => join(d.parentPath ?? d.path, d.name).slice(REAL_SEED.length + 1)).sort();
  assert.deepEqual(files, ['AGENTS.md'], 'no agent-product config, pointer or adapter is seeded (and so none is re-created)');
});

test('product files already in a home are never touched or deleted by the seeder (owner D96: user-owned files stay)', () => {
  const { seed, home } = world();
  const kept = { '.claude.json': '{"mine":true}\n', '.codex/config.toml': '# mine\n', '.claude/CLAUDE.md': '# my rules\n' };
  for (const [f, text] of Object.entries(kept)) put(join(home, f), text);
  seedHome(seed, home);
  for (const [f, text] of Object.entries(kept)) assert.equal(readFileSync(join(home, f), 'utf-8'), text, f);
});
