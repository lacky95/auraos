// D9 R: the self-test of the D121 rules `runtime-ownership-boundary` and `kernel-no-ownership-labels`, ENFORCED since
// D9 R. A synthetic repo proves: Docker ps/rm and physical-name literals outside runtimes/container fail, inside it
// pass; every match in a file counts (an exempted literal never hides a second one); an exemption
// (NOT_RUNTIME_NAMES) holds only on its own line in its own file, and a stale one fails; an ownership key literal
// outside runtimes/** fails.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEP_CHECK = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'tools', 'dep-check.mjs');

function repo(files) {
  const root = mkdtempSync(join(tmpdir(), 'dep-check-own-'));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  execFileSync('git', ['-C', root, 'init', '-q']);
  execFileSync('git', ['-C', root, 'add', '-A']);
  return root;
}
function keys(files) {
  const r = spawnSync(process.execPath, [DEP_CHECK, `--root=${repo(files)}`, '--json'], { encoding: 'utf8' });
  return JSON.parse(r.stdout).new.map((v) => v.key).filter((k) => /^(runtime-ownership-boundary|kernel-no-ownership-labels):/.test(k)).sort();
}

const IDENTITY = 'packages/core/src/runtimes/spawn/identityArgs.ts';
const MCP = 'packages/shell/src/lib/access/mcpDelegation.ts';
const EXEMPT_FILES = {
  [IDENTITY]: 'export const a = (identity: { range: string; uid: number }) => {\n  return `aura-${identity.range}-${identity.uid}`;\n};\n',
  [MCP]: "export const init = { clientInfo: { name: 'aura-shell', version: '1' } };\n",
};

test('outside the container runtime: Docker ps/rm, a physical name and an ownership key fail; inside: pass', () => {
  const got = keys({
    ...EXEMPT_FILES,
    'packages/core/src/app-manager/Runner.ts': "import { execFileSync } from 'node:child_process';\nexport const f = (id: string) => execFileSync('docker', ['rm', '-f', id]);\n",
    'packages/core/src/updater/Up.ts': 'export const script = `docker rm -f "$X"`;\n',
    'packages/core/src/builds/Img.ts': "export const IMG = 'aura-base';\n",
    'packages/aura-cli/src/x.ts': "export const M = 'aura-shell';\n",
    'packages/core/src/sessions/B.ts': 'export const f = `{{index .Config.Labels "aura.system-id"}}`;\n',
    'packages/core/src/runtimes/container/ok.ts': "import { execFileSync } from 'node:child_process';\nexport const n = 'aura-shell';\nexport const f = (id: string) => execFileSync('docker', ['rm', '-f', id]);\n",
    'packages/core/src/runtimes/ownership.ts': "export const K = { systemId: 'aura.system-id' };\n",
  });
  assert.deepEqual(got, [
    'kernel-no-ownership-labels: core/src/sessions/B.ts -> aura.system-id',
    'runtime-ownership-boundary: aura-cli/src/x.ts -> aura- name literal',
    'runtime-ownership-boundary: core/src/app-manager/Runner.ts -> docker command',
    'runtime-ownership-boundary: core/src/builds/Img.ts -> aura- name literal',
    'runtime-ownership-boundary: core/src/updater/Up.ts -> docker command',
  ]);
});

test('the declared non-resource literals pass on their own line only; a second literal in the same file still fails', () => {
  assert.deepEqual(keys(EXEMPT_FILES), [], 'the Linux account name and the MCP clientInfo name are no runtime resources');
  const got = keys({
    ...EXEMPT_FILES,
    [IDENTITY]: `${EXEMPT_FILES[IDENTITY]}export const net = \`aura-\${'x'}-net\`;\n`,
    [MCP]: `${EXEMPT_FILES[MCP]}export const host = 'aura-shell';\n`,
  });
  assert.deepEqual(got, [
    'runtime-ownership-boundary: core/src/runtimes/spawn/identityArgs.ts -> aura- name literal',
    'runtime-ownership-boundary: shell/src/lib/access/mcpDelegation.ts -> aura- name literal',
  ]);
  // The same literal in another file is not exempt.
  assert.deepEqual(keys({ ...EXEMPT_FILES, 'packages/shell/src/lib/other.ts': "export const init = { clientInfo: { name: 'aura-shell', version: '1' } };\n" }),
    ['runtime-ownership-boundary: shell/src/lib/other.ts -> aura- name literal']);
});

test('a declaration whose literal is gone fails (the exemption list cannot rot)', () => {
  const got = keys({ [IDENTITY]: EXEMPT_FILES[IDENTITY] });
  assert.deepEqual(got, [`runtime-ownership-boundary: NOT_RUNTIME_NAMES ${MCP.replace('packages/', '')}: stale`]);
});
