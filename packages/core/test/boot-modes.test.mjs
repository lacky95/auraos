// os/boot.sh reads two registry entries itself (D117.9 controls): `shell-mode` and `composition`
// (packages/core/src/security/options.ts). This runs the boot's own selection lines, cut from the
// script, with the switch files in a temporary data dir: the env wins over the file; shell-mode
// fails closed to prod on an unknown, empty or unreadable value (dev only from a valid value or
// with neither); a composition outside its values is the default, and it is exported.
//   node tools/run-tests.mjs --only=core
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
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

/** `files` values are written as switch files; `unreadable` names files created with mode 000. */
function run({ env = {}, files = {}, unreadable = [] } = {}) {
  const data = mkdtempSync(join(tmpdir(), 'aura-boot-modes-'));
  try {
    execFileSync('mkdir', ['-p', join(data, 'aura')]);
    for (const [name, value] of Object.entries(files)) writeFileSync(join(data, 'aura', name), value);
    for (const name of unreadable) writeFileSync(join(data, 'aura', name), 'dev\n', { mode: 0o000 });
    const script = `set -u\n${selection(data)}\nprintf '%s %s %s' "$SHELL_MODE" "$COMPOSITION" "$(printenv AURA_COMPOSITION)"`;
    const r = spawnSync('sh', ['-c', script], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const [mode, composition, exported] = r.stdout.split(' ');
    // Only the shell-mode lines: the composition read of a missing file has its own `sh: cannot open` noise.
    const log = r.stderr.split('\n').filter((l) => l.startsWith('[boot] shell mode')).join('\n');
    return { mode, composition, exported, log };
  } finally { rmSync(data, { recursive: true, force: true }); }
}

const entry = (id) => SECURITY_OPTIONS.find((o) => o.id === id);

// @security-test shell-mode
test('shell-mode: AURA_SHELL_MODE wins over aura/shell-mode; dev only from a valid value or with neither; anything else fails closed to prod', () => {
  const o = entry('shell-mode');
  assert.equal(o.env, 'AURA_SHELL_MODE');
  assert.equal(o.file, 'aura/shell-mode');
  assert.equal(o.failClosed, 'prod');
  // Neither env nor switch file: the registry default, nothing logged.
  const none = run();
  assert.equal(none.mode, o.default);
  assert.equal(none.log, '');
  // Valid values, from the file or the env; the env wins.
  for (const v of o.values) {
    assert.equal(run({ files: { 'shell-mode': `${v}\n` } }).mode, v);
    assert.equal(run({ env: { AURA_SHELL_MODE: v } }).mode, v);
  }
  assert.equal(run({ env: { AURA_SHELL_MODE: 'dev' }, files: { 'shell-mode': 'prod' } }).mode, 'dev');
  assert.equal(run({ env: { AURA_SHELL_MODE: 'prod' }, files: { 'shell-mode': 'dev' } }).mode, 'prod');
  // Fail-closed: each case selects prod and says so on stderr.
  const failed = [
    ['unknown file value', { files: { 'shell-mode': 'production' } }],
    ['empty switch file', { files: { 'shell-mode': '' } }],
    ['whitespace-only switch file', { files: { 'shell-mode': ' \n' } }],
    ['AURA_SHELL_MODE=development', { env: { AURA_SHELL_MODE: 'development' } }],
    ['invalid env over a dev file', { env: { AURA_SHELL_MODE: 'Dev' }, files: { 'shell-mode': 'dev' } }],
  ];
  if (process.getuid?.() !== 0) failed.push(['unreadable switch file', { unreadable: ['shell-mode'] }]);
  for (const [name, opts] of failed) {
    const r = run(opts);
    assert.equal(r.mode, o.failClosed, name);
    assert.match(r.log, /failing closed to prod/, name);
  }
});

// @security-test composition
test('composition: AURA_COMPOSITION wins over aura/composition; anything else is the default; exported for the build and the shell', () => {
  const o = entry('composition');
  assert.equal(o.env, 'AURA_COMPOSITION');
  assert.equal(o.file, 'aura/composition');
  assert.deepEqual(run(), { mode: 'dev', composition: o.default, exported: o.default, log: '' });
  assert.equal(run({ files: { composition: 'server\n' } }).exported, 'server');
  assert.equal(run({ env: { AURA_COMPOSITION: 'desktop' }, files: { composition: 'server' } }).exported, 'desktop');
  assert.equal(run({ files: { composition: 'headless' } }).exported, o.default);
  for (const v of o.values) assert.equal(run({ env: { AURA_COMPOSITION: v } }).composition, v);
});
