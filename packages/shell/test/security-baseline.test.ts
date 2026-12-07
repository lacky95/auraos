// The security gate's baseline mode (tools/security-check.mjs): known debt in
// tools/security-baseline.json does not fail the gate, a new finding does, the
// summary prints the debt, and a fixed entry is reported for removal. Runs the
// gate's own main() against a throwaway root, patterns check only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from '../../../tools/security-check.mjs';

const STAR = "window.parent.postMessage({ type: 'x' }, '*');";

function fixture(files: Record<string, string>, entries: unknown[]): string {
  const root = mkdtempSync(join(tmpdir(), 'aura-sec-baseline-'));
  mkdirSync(join(root, 'tools'));
  writeFileSync(join(root, 'tools/security-expected.json'), '{}');
  writeFileSync(join(root, 'tools/security-baseline.json'), JSON.stringify({ entries }));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(root, name), body);
  return root;
}

const entry = (source: string, file = 'a.js') => ({
  check: 'patterns/postmessage-star', file, source,
  reason: 'A fixture entry for the baseline test.', owner: 'test',
});

async function run(root: string, json = true): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const out = (s: string): boolean => { lines.push(s); return true; };
  const code = await main([`--root=${root}`, '--only=patterns', ...(json ? ['--json'] : [])], out);
  return { code, lines };
}

test('a baselined finding passes and counts as debt, even after its line moves', async () => {
  const root = fixture({ 'a.js': `// moved down\n\n${STAR}\n` }, [entry(STAR)]);
  try {
    const { code, lines } = await run(root);
    const r = JSON.parse(lines[0]!);
    assert.equal(code, 0);
    assert.equal(r.findings.length, 0);
    assert.equal(r.baseline.length, 1);
    assert.equal(r.baseline[0].line, 3);
    const text = await run(root, false);
    assert.match(text.lines[0]!, /^SECURITY PASS 0 findings .* debt 1 baselined/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a new finding fails the gate; one entry covers one occurrence', async () => {
  const root = fixture({ 'a.js': `${STAR}\n${STAR}\n`, 'b.js': `${STAR}\n` }, [entry(STAR)]);
  try {
    const { code, lines } = await run(root);
    const r = JSON.parse(lines[0]!);
    assert.equal(code, 1);
    assert.equal(r.baseline.length, 1);
    assert.deepEqual(r.findings.map((f: { file: string; line: number }) => `${f.file}:${f.line}`).sort(), ['a.js:2', 'b.js:1']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an edited line is a new finding, and its stale entry asks to be removed', async () => {
  const edited = "window.parent.postMessage({ type: 'y' }, '*');";
  const root = fixture({ 'a.js': `${edited}\n` }, [entry(STAR)]);
  try {
    const { code, lines } = await run(root);
    const r = JSON.parse(lines[0]!);
    assert.equal(code, 1);
    assert.equal(r.findings.length, 1);
    assert.ok(r.warnings.some((w: string) => /^baseline: fixed, remove the entry/.test(w)));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an entry without a reason or owner is a tool error', async () => {
  const root = fixture({ 'a.js': `${STAR}\n` }, [{ check: 'patterns/postmessage-star', file: 'a.js', source: STAR, reason: 'A fixture entry for the baseline test.' }]);
  try {
    const { code, lines } = await run(root, false);
    assert.equal(code, 2);
    assert.ok(lines.some((l) => /needs an "owner"/.test(l)));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Exceptions audit F6: a container privilege beyond Docker's default fails the gate until an
// allowlist entry (with its reason) covers it; comments, empty compose lists and tests never match.
test('patterns/container-privilege flags privilege flags in scope; an allowlist entry covers one', async () => {
  const root = fixture({
    'r.ts': "const a = ['run', '--privileged', '--network', 'none'];\nconst b = ['--cap-add', c];\n// '--privileged' in a comment\n",
    'ok.ts': "const a = ['run', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges'];\n",
    'docker-compose.x.yml': '# cap_add:\n#   - SYS_ADMIN\nservices:\n  s:\n    cap_add: !reset []\n    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n    security_opt:\n      - seccomp:unconfined\n',
    'i.sh': 'docker run -v "$SOCK:/var/run/docker.sock" --pid=host img\n',
    'out.ts': "const a = ['--privileged'];\n",
  }, []);
  try {
    writeFileSync(join(root, 'tools/security-expected.json'), JSON.stringify({ containerPrivilegeScope: ['r.ts', 'ok.ts', 'docker-compose*.yml', 'i.sh'] }));
    writeFileSync(join(root, 'tools/security-allowlist.yaml'), "- check: patterns/container-privilege\n  file: r.ts\n  match: \"'--cap-add', c\"\n  privilege: cap-add\n  reason: A fixture entry for the container-privilege test.\n");
    const { code, lines } = await run(root);
    const r = JSON.parse(lines[0]!);
    assert.equal(code, 1);
    assert.deepEqual(r.findings.filter((f: { check: string }) => f.check === 'patterns/container-privilege')
      .map((f: { file: string; line: number }) => `${f.file}:${f.line}`).sort(),
    ['docker-compose.x.yml:7', 'docker-compose.x.yml:9', 'i.sh:1', 'i.sh:1', 'r.ts:1']);
    assert.equal(r.allowlisted.length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// D-R4-F6 (owner 2026-12-02, option A): the repository's allowlist covers exactly the master session's
// `--network host` refusal line in ExecutionContexts.ts. Real spawn arguments in that same file (host network,
// --privileged, --cap-add), and the same refusal text with a spawn argument appended, still fail the gate.
test('D-R4-F6: the ExecutionContexts refusal-text entry covers that line only, never a spawn argument', async () => {
  const repo = join(dirname(fileURLToPath(import.meta.url)), '../../..');
  const file = 'packages/core/src/sessions/ExecutionContexts.ts';
  const refusal = readFileSync(join(repo, file), 'utf8').split('\n')
    .find((l) => l.includes("'Cannot create the session with --network host."));
  assert.ok(refusal, 'the refusal line exists in ExecutionContexts.ts');
  const body = [
    'export function spawnArgs(c: string): string[] {',
    refusal,
    "  const a = ['run', '--network', 'host', c];",
    "  const b = ['run', '--privileged', c];",
    "  const d = ['run', '--cap-add', 'SYS_ADMIN', c];",
    "  const e = ['run', '--network=host', c];",
    `  ${refusal.trim().replace(/\);$/, '')}, ['--privileged']);`,
    '  return [...a, ...b, ...d, ...e];',
    '}',
    '',
  ].join('\n');
  const root = fixture({}, []);
  try {
    mkdirSync(join(root, 'packages/core/src/sessions'), { recursive: true });
    writeFileSync(join(root, file), body);
    writeFileSync(join(root, 'tools/security-expected.json'), JSON.stringify({ containerPrivilegeScope: ['packages/core/src/**'] }));
    writeFileSync(join(root, 'tools/security-allowlist.yaml'), readFileSync(join(repo, 'tools/security-allowlist.yaml'), 'utf8'));
    const { code, lines } = await run(root);
    const r = JSON.parse(lines[0]!);
    assert.equal(code, 1);
    const at = (fs: { check: string; file: string; line: number }[]) => fs
      .filter((f) => f.check === 'patterns/container-privilege').map((f) => `${f.file}:${f.line}`).sort();
    assert.deepEqual(at(r.allowlisted), [`${file}:2`]);
    assert.deepEqual(at(r.findings), [3, 4, 5, 6, 7, 7].map((n) => `${file}:${n}`).sort());
  } finally { rmSync(root, { recursive: true, force: true }); }
});
