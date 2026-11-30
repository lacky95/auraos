// Regression tests for ContainerRunner.clearMountRoot (clearMountRootDir). Run via:
//   node tools/run-tests.mjs --only=core
//
// Background: clearMountRoot did a RECURSIVE rm of an instance's cross-app mount
// root (`/data/aura/mounts/<instanceId>`) on stop and force-kill. The root holds
// binds of other apps' sources and data, patch workspaces, patch repositories and
// the AuraOS checkout. When their detach failed (the privileged helper timing out
// on a busy daemon), the rm went THROUGH the live bind and deleted the mounted
// source's files. Now nothing is deleted across a mount: a root that still holds a
// mount point is left whole, and otherwise only empty directories are removed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { clearMountRootDir, readMountPoints } from '../dist/app-manager/ContainerRunner.js';

const DIST = pathToFileURL(resolve(fileURLToPath(import.meta.url), '../../dist/app-manager/ContainerRunner.js')).href;

function scratch(t) {
  const base = mkdtempSync(join(tmpdir(), 'mount-root-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'aura', 'mounts', 'com.aura.terminal-6');
  // The "source" a bind would expose: an app's files, outside the root.
  const source = join(base, 'scopes', 'users', 'default', 'apps', 'io.example.notes');
  mkdirSync(join(source, 'src'), { recursive: true });
  writeFileSync(join(source, 'src', 'index.ts'), 'export {};\n');
  writeFileSync(join(source, 'app.manifest.json'), '{}\n');
  return { base, root, source };
}

const noMounts = () => [];

test('an empty mount root (mount point dirs, work/ and patches/) is removed completely', (t) => {
  const { root } = scratch(t);
  for (const d of ['io.example.notes', 'work/io.example.notes', 'patches/io.example.notes', 'workspace']) {
    mkdirSync(join(root, d), { recursive: true });
  }
  const r = clearMountRootDir(root, noMounts);
  assert.deepEqual(r, { removed: true, mounted: [], left: [] });
  assert.equal(existsSync(root), false);
});

test('a still-mounted entry (detach failed) leaves the whole root in place and deletes nothing', (t) => {
  const { root } = scratch(t);
  // What a live bind looks like through the shell's namespace: the mount point dir shows the source's files.
  const bind = join(root, 'io.example.notes');
  mkdirSync(join(bind, 'src'), { recursive: true });
  writeFileSync(join(bind, 'src', 'index.ts'), 'export {};\n');
  mkdirSync(join(root, 'patches', 'io.example.other'), { recursive: true });
  const r = clearMountRootDir(root, () => ['/', '/data', bind]);
  assert.equal(r.removed, false);
  assert.deepEqual(r.mounted, [bind]);
  assert.equal(existsSync(join(bind, 'src', 'index.ts')), true, 'the mounted source files survive');
  assert.equal(existsSync(join(root, 'patches', 'io.example.other')), true, 'nothing at all is removed while a mount remains');
});

test('the root itself being a mount point leaves it in place', (t) => {
  const { root } = scratch(t);
  mkdirSync(join(root, 'x'), { recursive: true });
  writeFileSync(join(root, 'x', 'f'), 'keep');
  const r = clearMountRootDir(root, () => [root]);
  assert.equal(r.removed, false);
  assert.deepEqual(r.mounted, [root]);
  assert.equal(existsSync(join(root, 'x', 'f')), true);
});

test('a mount point that only shares a name prefix with the root does not block it', (t) => {
  const { root } = scratch(t);
  mkdirSync(join(root, 'a'), { recursive: true });
  const r = clearMountRootDir(root, () => [`${root}0/a`, `${root}--sidecar/b`]);
  assert.equal(r.removed, true);
  assert.equal(existsSync(root), false);
});

test('a bind mountinfo does not show (raced in) still loses no file: only empty dirs are removed', (t) => {
  const { root } = scratch(t);
  const hidden = join(root, 'io.example.notes');
  mkdirSync(join(hidden, 'src'), { recursive: true });
  writeFileSync(join(hidden, 'src', 'index.ts'), 'export {};\n');
  writeFileSync(join(hidden, 'app.manifest.json'), '{}\n');
  mkdirSync(join(root, 'work', 'io.example.gone'), { recursive: true });
  const r = clearMountRootDir(root, noMounts);
  assert.equal(r.removed, false);
  assert.equal(existsSync(join(hidden, 'src', 'index.ts')), true);
  assert.equal(existsSync(join(hidden, 'app.manifest.json')), true);
  assert.equal(existsSync(join(root, 'work')), false, 'the empty work/ tree is pruned');
  assert.ok(r.left.includes(join(hidden, 'src', 'index.ts')), `left reports the files: ${JSON.stringify(r.left)}`);
});

test('a symlink in the root is never followed: its target keeps its files', (t) => {
  const { root, source } = scratch(t);
  mkdirSync(root, { recursive: true });
  symlinkSync(source, join(root, 'io.example.notes'));
  const r = clearMountRootDir(root, noMounts);
  assert.equal(r.removed, false);
  assert.deepEqual(readdirSync(source).sort(), ['app.manifest.json', 'src']);
  assert.equal(existsSync(join(source, 'src', 'index.ts')), true);
});

test('an unreadable mountinfo fails safe: nothing is removed', (t) => {
  const { root } = scratch(t);
  mkdirSync(join(root, 'empty'), { recursive: true });
  const r = clearMountRootDir(root, () => null);
  assert.equal(r.removed, false);
  assert.equal(existsSync(join(root, 'empty')), true);
});

test('an absent root is a no-op', (t) => {
  const { root } = scratch(t);
  assert.deepEqual(clearMountRootDir(root, noMounts), { removed: false, mounted: [], left: [] });
});

test('readMountPoints reads this process\'s mountinfo', () => {
  const points = readMountPoints();
  assert.ok(Array.isArray(points) && points.includes('/'), 'the root mount is listed');
});

// The real thing: a bind of a temp dir with files into the root, left mounted (a failed
// detach), and the default (real mountinfo) clear. Needs a user+mount namespace; skipped
// where they are not allowed (the capped check container). The VM check
// hardening/mount-root-survives-failed-detach covers it end to end.
test('a REAL bind left mounted under the root: the source files survive', (t) => {
  const probe = spawnSync('unshare', ['-rm', '--propagation', 'private', 'true'], { encoding: 'utf-8' });
  if (probe.error || probe.status !== 0) { t.skip(`no user+mount namespace here (${(probe.stderr || probe.error?.message || '').trim()})`); return; }
  const { root, source } = scratch(t);
  const dst = join(root, 'io.example.notes');
  mkdirSync(dst, { recursive: true });
  mkdirSync(join(root, 'patches', 'io.example.other'), { recursive: true });
  const js = `import(${JSON.stringify(DIST)}).then((m) => process.stdout.write(JSON.stringify(m.clearMountRootDir(process.argv[1]))))`;
  const r = spawnSync('unshare', ['-rm', '--propagation', 'private', 'sh', '-euc',
    'mount --bind "$1" "$2" && node -e "$3" "$4"', '_', source, dst, js, root], { encoding: 'utf-8' });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.removed, false);
  assert.deepEqual(out.mounted, [dst]);
  assert.deepEqual(readdirSync(source).sort(), ['app.manifest.json', 'src']);
  assert.equal(existsSync(join(source, 'src', 'index.ts')), true);
});
