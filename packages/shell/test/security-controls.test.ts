// D117: the security gate's `controls` check (tools/security-check.mjs). Every
// `@security-control <id>` and `@security-test <id>` names a registry id; every
// non-reserved control, deployment and invariant entry has both; gaps are
// baselined debt; --controls-out writes the id -> files join. Runs the gate's
// own main() against a throwaway root with a tiny registry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { main } from '../../../tools/security-check.mjs';

const REGISTRY = `export const SECURITY_OPTIONS = [
  { id: 'alpha-switch', class: 'control', source: 'policy', aliases: ['old-alpha'] },
  { id: 'inv.always', class: 'invariant', source: 'fixed' },
  { id: 'later', class: 'control', source: 'reserved' },
  { id: 'grants.thing', class: 'domain-policy', source: 'record' },
];
`;

function fixture(files: Record<string, string>, entries: unknown[] = []): string {
  const root = mkdtempSync(join(tmpdir(), 'aura-sec-controls-'));
  const all = { 'packages/core/src/security/options.ts': REGISTRY, 'tools/security-expected.json': '{}',
    'tools/security-baseline.json': JSON.stringify({ entries }), ...files };
  for (const [name, body] of Object.entries(all)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), body);
  }
  return root;
}

async function run(root: string, extra: string[] = []) {
  const lines: string[] = [];
  const code = await main([`--root=${root}`, '--only=controls', '--json', ...extra], (s: string) => { lines.push(s); return true; });
  return { code, r: JSON.parse(lines[0]!) };
}

// The annotations are built at run time, so the gate never reads this file's fixtures as annotations.
const C = '@security-' + 'control';
const T = '@security-' + 'test';

const LINKED = {
  'src/enforce.ts': `export function f() {\n  // ${C} alpha-switch\n  return 1;\n}\n// ${C} inv.always\n`,
  'test/enforce.test.ts': `// ${T} old-alpha\n// ${T} inv.always\n`,
};

test('linked entries pass; a reserved or domain-policy entry needs no link; an alias counts', async () => {
  const root = fixture(LINKED);
  try {
    const { code, r } = await run(root);
    assert.equal(code, 0, JSON.stringify(r.findings));
    assert.equal(r.findings.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a missing enforcement point or test is a finding; an unknown id and a misplaced annotation too', async () => {
  const root = fixture({
    'src/enforce.ts': `// ${C} alpha-switch\n// ${C} no-such-id\n`,
    'test/enforce.test.ts': `// ${C} alpha-switch\n// ${T} alpha-switch\n`,
    'src/other.ts': `// ${T} inv.always\n`,
  });
  try {
    const { code, r } = await run(root);
    assert.equal(code, 1);
    const got = r.findings.map((f: { check: string; id?: string; file: string }) => `${f.check} ${f.id ?? f.file}`).sort();
    assert.deepEqual(got, [
      'controls/misplaced src/other.ts',
      'controls/misplaced test/enforce.test.ts',
      'controls/no-enforcement inv.always',
      'controls/no-test inv.always',
      'controls/unknown-id src/enforce.ts',
    ]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a gap in the baseline is debt (the ratchet), and --controls-out writes the join', async () => {
  const owed = (check: string) => ({ check, file: 'packages/core/src/security/options.ts', id: 'inv.always',
    reason: 'A fixture gap for the controls ratchet test.', owner: 'test' });
  const root = fixture({ 'src/enforce.ts': `// ${C} alpha-switch\n`, 'test/a.test.ts': `// ${T} alpha-switch\n` },
    [owed('controls/no-enforcement'), owed('controls/no-test')]);
  try {
    const out = join(root, 'security-controls.json');
    const { code, r } = await run(root, [`--controls-out=${out}`]);
    assert.equal(code, 0);
    assert.equal(r.baseline.length, 2);
    const join_ = JSON.parse(readFileSync(out, 'utf8')).controls;
    assert.deepEqual(join_['alpha-switch'].enforcement, ['src/enforce.ts']);
    assert.deepEqual(join_['alpha-switch'].tests, ['test/a.test.ts']);
    assert.deepEqual(join_['inv.always'].enforcement, []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
