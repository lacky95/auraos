// The security gate's baseline mode (tools/security-check.mjs): known debt in
// tools/security-baseline.json does not fail the gate, a new finding does, the
// summary prints the debt, and a fixed entry is reported for removal. Runs the
// gate's own main() against a throwaway root, patterns check only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
    writeFileSync(join(root, 'tools/security-allowlist.yaml'), "- check: patterns/container-privilege\n  file: r.ts\n  match: \"'--cap-add', c\"\n  reason: A fixture entry for the container-privilege test.\n");
    const { code, lines } = await run(root);
    const r = JSON.parse(lines[0]!);
    assert.equal(code, 1);
    assert.deepEqual(r.findings.filter((f: { check: string }) => f.check === 'patterns/container-privilege')
      .map((f: { file: string; line: number }) => `${f.file}:${f.line}`).sort(),
    ['docker-compose.x.yml:7', 'docker-compose.x.yml:9', 'i.sh:1', 'i.sh:1', 'r.ts:1']);
    assert.equal(r.allowlisted.length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
