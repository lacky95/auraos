// os/boot.sh reads two registry entries itself (D117.9 controls): `shell-mode` and `composition`
// (packages/core/src/security/options.ts). This runs the boot's own selection lines, cut from the
// script, with the switch files in a temporary data dir: the env wins over the file, a value
// outside the entry's values falls back to its default, and the composition is exported.
//   node tools/run-tests.mjs --only=core
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SECURITY_OPTIONS } from '../dist/index.js';

const BOOT = fileURLToPath(new URL('../../../os/boot.sh', import.meta.url));

/** The boot's mode selection: from the shell-mode switch through the exported composition. */
function selection(dataDir) {
  const boot = readFileSync(BOOT, 'utf8');
  const start = boot.indexOf('SHELL_MODE_FILE=/data/aura/shell-mode');
  const end = boot.indexOf('export AURA_COMPOSITION="$COMPOSITION"');
  assert.ok(start > 0 && end > start, 'os/boot.sh still selects the shell mode, then exports the composition');
  return boot.slice(start, end + 'export AURA_COMPOSITION="$COMPOSITION"'.length).replaceAll('/data/aura/', `${dataDir}/aura/`);
}

function run({ env = {}, files = {} } = {}) {
  const data = mkdtempSync(join(tmpdir(), 'aura-boot-modes-'));
  try {
    execFileSync('mkdir', ['-p', join(data, 'aura')]);
    for (const [name, value] of Object.entries(files)) writeFileSync(join(data, 'aura', name), value);
    const script = `set -u\n${selection(data)}\nprintf '%s %s %s' "$SHELL_MODE" "$COMPOSITION" "$(printenv AURA_COMPOSITION)"`;
    const out = execFileSync('sh', ['-c', script], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
    const [mode, composition, exported] = out.split(' ');
    return { mode, composition, exported };
  } finally { rmSync(data, { recursive: true, force: true }); }
}

const entry = (id) => SECURITY_OPTIONS.find((o) => o.id === id);

// @security-test shell-mode
test('shell-mode: AURA_SHELL_MODE wins over aura/shell-mode; the file alone counts; anything else is the default', () => {
  const o = entry('shell-mode');
  assert.equal(o.env, 'AURA_SHELL_MODE');
  assert.equal(o.file, 'aura/shell-mode');
  assert.equal(run().mode, o.default);
  assert.equal(run({ files: { 'shell-mode': 'prod\n' } }).mode, 'prod');
  assert.equal(run({ env: { AURA_SHELL_MODE: 'dev' }, files: { 'shell-mode': 'prod' } }).mode, 'dev');
  assert.equal(run({ env: { AURA_SHELL_MODE: 'prod' }, files: { 'shell-mode': 'dev' } }).mode, 'prod');
  assert.equal(run({ files: { 'shell-mode': 'production' } }).mode, o.default);
  for (const v of o.values) assert.equal(run({ files: { 'shell-mode': v } }).mode, v);
});

// @security-test composition
test('composition: AURA_COMPOSITION wins over aura/composition; anything else is the default; exported for the build and the shell', () => {
  const o = entry('composition');
  assert.equal(o.env, 'AURA_COMPOSITION');
  assert.equal(o.file, 'aura/composition');
  assert.deepEqual(run(), { mode: 'dev', composition: o.default, exported: o.default });
  assert.equal(run({ files: { composition: 'server\n' } }).exported, 'server');
  assert.equal(run({ env: { AURA_COMPOSITION: 'desktop' }, files: { composition: 'server' } }).exported, 'desktop');
  assert.equal(run({ files: { composition: 'headless' } }).exported, o.default);
  for (const v of o.values) assert.equal(run({ env: { AURA_COMPOSITION: v } }).composition, v);
});
