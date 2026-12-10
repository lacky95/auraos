// D141 WP4: the dep-check rules andi-optional, andi-contract-leaf (owner ANDI-Q2) (core and headless never import ANDI: decided on the import graph,
// never on a name) and contract-os-neutral (no OS-specific term in the canonical ASI/ANDI contract files), on a
// synthetic repo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEP_CHECK = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'tools', 'dep-check.mjs');

function run(files) {
  const root = mkdtempSync(join(tmpdir(), 'dep-check-d141-'));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  execFileSync('git', ['-C', root, 'init', '-q']);
  execFileSync('git', ['-C', root, 'add', '-A']);
  const r = spawnSync(process.execPath, [DEP_CHECK, `--root=${root}`, '--json'], { encoding: 'utf8' });
  return JSON.parse(r.stdout).new.map((v) => v.key).filter((k) => /^(andi-optional|andi-contract-leaf|contract-os-neutral):/.test(k)).sort();
}

const BASE = {
  'packages/core/package.json': JSON.stringify({ name: '@aura/core' }),
  'packages/shell/package.json': JSON.stringify({ name: '@aura/shell' }),
  'packages/aura-cli/package.json': JSON.stringify({ name: '@aura/cli' }),
  'packages/shell/src/lib/andi/contract.ts': "export const ANDI_VERSION = 1;\n",
  'packages/core/src/asi/contract.ts': "export const ASI_VERSION = 1;\n",
};

test('andi-optional: a name is not an import; core naming the andi contract kind passes', () => {
  assert.deepEqual(run({ ...BASE,
    'packages/core/src/contract/types.ts': "export type ContractKind = 'ari' | 'asi' | 'andi';\nexport const k = { andi: { code: 'andi-unsupported-version' } };\n",
  }), []);
});

test('andi-optional: an import of ANDI from core, the CLI or a core andi module fails; the Web Shell may use it', () => {
  const keys = run({ ...BASE,
    'packages/core/src/x.ts': "import { ANDI_VERSION } from '../../shell/src/lib/andi/contract.ts';\nexport const v = ANDI_VERSION;\n",
    'packages/core/src/y.ts': "import type { X } from '@aura/shell/andi';\nexport type Y = X;\n",
    'packages/core/src/andi/contract.ts': 'export const a = 1;\n',
    'packages/aura-cli/src/z.ts': "import { ANDI_VERSION } from '../../shell/src/lib/andi/contract.ts';\nexport const z = ANDI_VERSION;\n",
    'packages/shell/src/components/Desk.tsx': "import { ANDI_VERSION } from '../lib/andi/contract.ts';\nexport const d = ANDI_VERSION;\n",
  });
  assert.ok(keys.includes('andi-optional: core/src/x.ts -> shell/src/lib/andi/contract.ts'), keys.join('\n'));
  assert.ok(keys.some((k) => k.startsWith('andi-optional: core/src/y.ts ->')), keys.join('\n'));
  assert.ok(keys.includes('andi-optional: core/src/andi/contract.ts: ANDI in core'), keys.join('\n'));
  assert.ok(keys.includes('andi-optional: aura-cli/src/z.ts -> shell/src/lib/andi/contract.ts'), keys.join('\n'));
  assert.ok(!keys.some((k) => k.includes('components/Desk.tsx')), 'the Web Shell is ANDI\'s client');
});

test('contract-os-neutral: OS-specific terms in the canonical contract files fail, in code and comments; elsewhere they do not count', () => {
  const keys = run({ ...BASE,
    'packages/core/src/asi/contract.ts': "/** maps os-release ID and the D-Bus name */\nexport const ASI_VERSION = 1;\n",
    'packages/shell/src/lib/andi/contract.ts': "export const app = 'foot';\nexport const s = 'wayland';\n",
    'packages/core/src/runtimes/other.ts': "// linux and systemd are fine outside the ASI/ANDI contracts\nexport const o = 1;\n",
  });
  assert.deepEqual(keys, [
    'contract-os-neutral: core/src/asi/contract.ts -> d-bus',
    'contract-os-neutral: core/src/asi/contract.ts -> os-release',
    "contract-os-neutral: shell/src/lib/andi/contract.ts -> 'foot'",
    'contract-os-neutral: shell/src/lib/andi/contract.ts -> wayland',
  ]);
});

test('andi-contract-leaf: the ANDI contract imports only types, only from @aura/core or lib/andi', () => {
  assert.deepEqual(run({ ...BASE,
    'packages/shell/src/lib/andi/contract.ts': "import type { AuraErrorBody } from '@aura/core';\nexport const ANDI_VERSION = 1;\nexport type E = AuraErrorBody;\n",
  }), []);
  const keys = run({ ...BASE,
    'packages/shell/src/lib/access/x.ts': 'export type X = 1;\n',
    'packages/shell/src/lib/andi/contract.ts': "import { AuraError } from '@aura/core';\nimport type { X } from '../access/x.ts';\nexport const ANDI_VERSION = 1;\nexport const e = AuraError;\nexport type Y = X;\n",
  });
  assert.ok(keys.some((k) => k.startsWith('andi-contract-leaf: shell/src/lib/andi/contract.ts -> ') && k.includes('@aura/core')), keys.join('\n'));
  assert.ok(keys.includes('andi-contract-leaf: shell/src/lib/andi/contract.ts -> shell/src/lib/access/x.ts'), keys.join('\n'));
});
