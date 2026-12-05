// D96 T1: the dep-check self-test. A synthetic repo (git, so the distribution
// scope is `git ls-files`) proves that the D96 rules of tools/dep-check.mjs
// find product knowledge by word and by behaviour, ignore tests, docs and
// non-distribution apps, grant no directory exemption, and hold the baseline
// to its review discipline (finding ID, UNREVIEWED from --update).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEP_CHECK = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'tools', 'dep-check.mjs');

function repo(files) {
  const root = mkdtempSync(join(tmpdir(), 'dep-check-d96-'));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  execFileSync('git', ['-C', root, 'init', '-q']);
  execFileSync('git', ['-C', root, 'add', '-A']);
  return root;
}
function run(root, ...args) {
  const r = spawnSync(process.execPath, [DEP_CHECK, `--root=${root}`, '--json', ...args], { encoding: 'utf8' });
  if (args.includes('--update')) return { status: r.status };
  const out = JSON.parse(r.stdout);
  return { status: r.status, keys: out.new.map((v) => v.key), counts: out.counts };
}
const d96 = (keys) => keys.filter((k) => /^(agent-agnostic|agent-agnostic-comment|vendor-package|product-home-path|home-via-resolver|baseline-review):/.test(k)).sort();

const FIXTURE = {
  'packages/core/src/homes/types.ts': "export const GENERIC_HOME_ENTRIES = [\n  '.aura', '.config/aura',\n] as const;\n",
  'packages/core/src/hooks.ts': 'export const claudeHooks = 1;\nexport const key = process.env.GEMINI_API_KEY;\n',
  'packages/core/src/adapters/thing.ts': "export const x = 'openhands';\n",
  'packages/core/src/notes.ts': '// works like codex does\nexport const y = 1;\n',
  'packages/core/src/home.ts': "import { join } from 'node:path';\nexport const a = (homeDir: string) => join(homeDir, '.acme-tool', 'auth.json');\nexport const b = (homeDir: string) => join(homeDir, '.aura', 'x');\nexport const c = '~/.config/vendorx/settings.toml';\n",
  'packages/core/src/where.ts': "import { homedir } from 'node:os';\nexport const h = homedir();\n",
  'packages/core/package.json': JSON.stringify({ name: '@aura/core', dependencies: { '@anthropic-ai/sdk': '1', zod: '3' } }),
  'Dockerfile': 'FROM x\n# claude is installed below\nRUN npm install -g @openai/codex\n',
  'apps/com.aura.foo/src/a.ts': "export const tool = 'copilot';\n",
  'apps/com.aura.foo/test/a.test.ts': "export const t = 'claude';\n",
  'apps/com.aura.foo/AGENTS.md': 'Use Claude Code or Codex.\n',
  'apps/io.other.app/src/b.ts': "export const tool = 'claude';\n",
};

test('D96 rules: products by word (identifiers, env names), comments separately, no directory exemption; tests, docs and other apps are out of scope', () => {
  const { status, keys } = run(repo(FIXTURE));
  assert.equal(status, 1);
  const got = d96(keys);
  for (const k of [
    'agent-agnostic: core/src/hooks.ts -> claude',
    'agent-agnostic: core/src/hooks.ts -> gemini',
    'agent-agnostic: core/src/adapters/thing.ts -> openhands',
    'agent-agnostic: apps/com.aura.foo/src/a.ts -> copilot',
    'agent-agnostic-comment: core/src/notes.ts -> codex',
    'agent-agnostic-comment: Dockerfile -> claude',
    'vendor-package: core/package.json -> @anthropic-ai/sdk',
    'vendor-package: Dockerfile -> @openai/codex',
  ]) assert.ok(got.includes(k), `${k} in ${JSON.stringify(got)}`);
  for (const k of got) assert.doesNotMatch(k, /test\/a\.test\.ts|AGENTS\.md|io\.other\.app/, k);
  assert.ok(!got.includes('agent-agnostic: core/src/notes.ts -> codex'), 'a comment is not code');
});

test('D96 rules (name-free): an unknown tool\'s home path and a home computed without the Home Resolver', () => {
  const got = d96(run(repo(FIXTURE)).keys);
  assert.ok(got.includes('product-home-path: core/src/home.ts -> ~/.acme-tool'), JSON.stringify(got));
  assert.ok(got.includes('product-home-path: core/src/home.ts -> ~/.config/vendorx'), JSON.stringify(got));
  assert.ok(!got.some((k) => /~\/\.aura/.test(k)), 'a generic home entry is fine');
  assert.ok(got.includes('home-via-resolver: core/src/where.ts -> homedir()'));
  assert.ok(!got.some((k) => k.startsWith('home-via-resolver: core/src/homes/')), 'the resolver owns its own layout');
});

test('D96 P8: --update writes UNREVIEWED, which fails a D96 rule until a reason with a finding ID replaces it', () => {
  const root = repo(FIXTURE);
  assert.equal(run(root, '--update').status, 0);
  const base = JSON.parse(readFileSync(join(root, 'tools', 'dep-baseline.json'), 'utf8'));
  const k = 'agent-agnostic: core/src/hooks.ts -> claude';
  assert.match(base.entries[k], /^UNREVIEWED/);
  let r = run(root);
  assert.equal(r.status, 1);
  assert.ok(r.keys.includes(`baseline-review: ${k} (unreviewed)`));
  for (const key of Object.keys(base.entries)) base.entries[key] = 'reviewed, but cites nothing';
  writeFileSync(join(root, 'tools', 'dep-baseline.json'), JSON.stringify(base));
  r = run(root);
  assert.ok(r.keys.includes(`baseline-review: ${k} (no D96 finding ID in its reason)`));
  for (const key of Object.keys(base.entries)) base.entries[key] = 'D96-7-01: test fixture, owner approved';
  writeFileSync(join(root, 'tools', 'dep-baseline.json'), JSON.stringify(base));
  r = run(root);
  assert.deepEqual(d96(r.keys), [], 'reviewed D96 entries pass');
});

// Owner D9: the declared data exemptions (DATA_EXEMPTIONS) are narrow: one file, one rule, the exact terms.
const DATA_FIXTURE = {
  'packages/core/src/homes/types.ts': FIXTURE['packages/core/src/homes/types.ts'],
  '.aura/capabilities.yaml': [
    'capabilities:',
    '  claude: { source: npm, package: "@anthropic-ai/claude-code", binary: claude, home: { state: ["~/.claude.json", "~/.claude"] } }',
    '  codex: { source: npm, package: "@openai/codex", binary: codex, home: { state: ["~/.codex"] } }',
    '  copilot: { source: npm, package: "@github/copilot", binary: copilot }',
    '  ssh: { source: apt, package: openssh-client, home: { state: ["~/.ssh"] } }',
    '  gh: { source: apt, package: gh, home: { state: ["~/.config/gh"] } }',
    '  glab: { source: apt, package: glab, home: { state: ["~/.config/glab-cli"] } }',
    '  odd: { source: apt, package: aider, home: { state: ["~/.vendorx"] } }',
  ].join('\n') + '\n',
  'os/infra/tools.json': JSON.stringify({ tools: { git: { userConfig: '~/.gitconfig' }, npm: { userConfig: '~/.npmrc' }, uv: { userConfig: '~/.config/uv/uv.toml' }, corepack: { cache: '~/.cache/node/corepack' } } }),
  'os/other.json': JSON.stringify({ a: '~/.npmrc', b: 'claude' }),
};

test('D9 data exemptions: only the declared terms in the declared file; anything else there or elsewhere still counts', () => {
  const got = d96(run(repo(DATA_FIXTURE)).keys);
  assert.ok(!got.some((k) => /: \.aura\/capabilities\.yaml -> (anthropic|claude|codex|copilot|openai|~\/\.claude|~\/\.claude\.json|~\/\.codex|~\/\.ssh|~\/\.config\/gh|~\/\.config\/glab-cli)$/.test(k)), JSON.stringify(got));
  assert.ok(!got.some((k) => k.startsWith('product-home-path: os/infra/tools.json')), JSON.stringify(got));
  for (const k of [
    'agent-agnostic: .aura/capabilities.yaml -> aider',
    'product-home-path: .aura/capabilities.yaml -> ~/.vendorx',
    'product-home-path: os/other.json -> ~/.npmrc',
    'agent-agnostic: os/other.json -> claude',
  ]) assert.ok(got.includes(k), `${k} in ${JSON.stringify(got)}`);
});

test('D9 data exemptions: a declared term the file no longer has is stale and fails (never baselined)', () => {
  const root = repo({ ...DATA_FIXTURE, 'os/infra/tools.json': JSON.stringify({ tools: { git: { userConfig: '~/.gitconfig' } } }) });
  const r = run(root);
  assert.equal(r.status, 1);
  for (const t of ['~/.npmrc', '~/.config/uv', '~/.cache/node']) {
    assert.ok(r.keys.includes(`baseline-review: stale data exemption product-home-path: os/infra/tools.json -> ${t}`), JSON.stringify(r.keys));
  }
  assert.equal(run(root, '--update').status, 0);
  const base = JSON.parse(readFileSync(join(root, 'tools', 'dep-baseline.json'), 'utf8'));
  assert.ok(!Object.keys(base.entries).some((k) => k.startsWith('baseline-review:')), '--update never baselines it');
  assert.ok(run(root).keys.some((k) => k.startsWith('baseline-review: stale data exemption')));
});
