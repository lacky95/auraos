// D144: the dep-check rule ani-leaf (the ANI contract, core/src/runtimes/ani.ts, imports nothing but contract/types.ts), on a synthetic repo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEP_CHECK = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'tools', 'dep-check.mjs');

function run(files) {
  const root = mkdtempSync(join(tmpdir(), 'dep-check-d144-'));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  execFileSync('git', ['-C', root, 'init', '-q']);
  execFileSync('git', ['-C', root, 'add', '-A']);
  const r = spawnSync(process.execPath, [DEP_CHECK, `--root=${root}`, '--json'], { encoding: 'utf8' });
  return JSON.parse(r.stdout).new.map((v) => v.key).filter((k) => /^ani-leaf:/.test(k)).sort();
}

const BASE = {
  'packages/core/package.json': JSON.stringify({ name: '@aura/core' }),
  'packages/core/src/contract/types.ts': 'export const refuseUnknownMajor = 1;\n',
  'packages/core/src/runtimes/ari.ts': "export const ARI_VERSION = 1;\n",
};

test('ani-leaf: no import, or contract/types.ts only, passes', () => {
  assert.deepEqual(run({ ...BASE, 'packages/core/src/runtimes/ani.ts': 'export const ANI_VERSION = 1;\n' }), []);
  assert.deepEqual(run({ ...BASE, 'packages/core/src/runtimes/ani.ts': "import { refuseUnknownMajor } from '../contract/types.js';\nexport const ANI_VERSION = refuseUnknownMajor;\n" }), []);
});

test('ani-leaf: a type-only import of another core file fails; other files are not judged', () => {
  const keys = run({ ...BASE,
    'packages/core/src/runtimes/ani.ts': "import type { RuntimeFeatureId } from './ari.js';\nexport type F = RuntimeFeatureId;\n",
    'packages/core/src/runtimes/other.ts': "import { ARI_VERSION } from './ari.js';\nexport const o = ARI_VERSION;\n",
  });
  assert.ok(keys.includes('ani-leaf: core/src/runtimes/ani.ts -> core/src/runtimes/ari.ts'), keys.join('\n'));
  assert.equal(keys.length, 1, keys.join('\n'));
});
