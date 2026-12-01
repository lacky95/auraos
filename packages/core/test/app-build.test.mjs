// Apps from a production build, dev fallback (builds/appBuild.ts):
// the source fingerprint, the prod-capability rules and the serve decision.
//
//   pnpm --filter @aura/core test
import { test, after } from 'node:test';
import { statSync } from 'node:fs';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  appFingerprint, prodCapability, serveState, writeBuildStamp, serveLabel, sdkFingerprint, readBuildStamp,
  prepareBuildStaging, discardBuildStaging, installBuild, buildFailureReason, BUILD_STAGING_DIR,
  prepareServe, snapshotBuild, buildSnapshotDir, clearBuildSnapshot, buildSnapshotTarget, sweepBuildSnapshots,
} from '../dist/builds/appBuild.js';
import { ContainerRunner } from '../dist/app-manager/ContainerRunner.js';
import { prootBinds } from '../dist/app-manager/ProotRunner.js';

const roots = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

function app(files) {
  const dir = mkdtempSync(join(tmpdir(), 'aura-app-'));
  roots.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  return dir;
}
const manifest = (extra = {}) => ({ id: 'com.test.app', entrypoint: 'entrypoint.sh', runtime: 'astro', ...extra });
const PLAIN = "import node from '@astrojs/node';\nexport default { output: 'server', adapter: node({ mode: 'standalone' }) };\n";

test('the fingerprint covers sources only', () => {
  const dir = app({ 'astro.config.mjs': PLAIN, 'package.json': '{}', 'src/pages/index.astro': 'a' });
  const base = appFingerprint(dir);
  // Not sources: builds, deps, instance data, backups, logs.
  writeFileSync(join(dir, 'x.log'), 'log');
  mkdirSync(join(dir, 'dist', 'server'), { recursive: true }); writeFileSync(join(dir, 'dist', 'server', 'entry.mjs'), '');
  mkdirSync(join(dir, 'node_modules', 'p'), { recursive: true }); writeFileSync(join(dir, 'node_modules', 'p', 'i.js'), '');
  mkdirSync(join(dir, 'com.test.app-3'), { recursive: true }); writeFileSync(join(dir, 'com.test.app-3', 'db.sqlite'), 'data');
  writeFileSync(join(dir, 'src', 'pages', 'index.astro.bak-1'), 'old');
  assert.equal(appFingerprint(dir), base);
  // Sources: a change anywhere under src/ or a root config file.
  writeFileSync(join(dir, 'src', 'pages', 'index.astro'), 'b');
  assert.notEqual(appFingerprint(dir), base);
  const b = appFingerprint(dir);
  writeFileSync(join(dir, 'server.mjs'), '// prod server');
  assert.notEqual(appFingerprint(dir), b);
});

test('manifest build.ignore excludes paths', () => {
  const dir = app({ 'astro.config.mjs': PLAIN, 'public/engine.worker.js': '1' });
  const base = appFingerprint(dir, ['public/engine.worker.js']);
  writeFileSync(join(dir, 'public', 'engine.worker.js'), '2');
  assert.equal(appFingerprint(dir, ['public/engine.worker.js']), base);
  assert.notEqual(appFingerprint(dir), appFingerprint(dir, ['public/engine.worker.js']));
});

test('prod capability: plain apps yes; dev-server hooks only with serve: auto; serve: dev never', () => {
  assert.equal(prodCapability(app({ 'astro.config.mjs': PLAIN }), manifest()).capable, true);
  const hooks = app({ 'astro.config.mjs': PLAIN + "const i = { hooks: { 'astro:server:setup': () => {} } };\n" });
  assert.equal(prodCapability(hooks, manifest()).capable, false);
  assert.equal(prodCapability(hooks, manifest({ serve: 'auto' })).capable, true);
  const proxy = app({ 'astro.config.mjs': PLAIN + "const v = { server: { proxy: { '/x': 'http://y' } } };\n" });
  assert.equal(prodCapability(proxy, manifest()).capable, false);
  assert.equal(prodCapability(app({ 'astro.config.mjs': PLAIN }), manifest({ serve: 'dev' })).capable, false);
  const own = app({ 'astro.config.mjs': PLAIN, 'entrypoint.sh': '#!/bin/sh' });
  assert.equal(prodCapability(own, manifest()).reason, 'own-entrypoint');
  assert.equal(prodCapability(app({ 'astro.config.mjs': PLAIN }), manifest({ runtime: 'raw' })).reason, 'own-entrypoint');
});

test('serve state: no build → dev; matching build → prod; edit → dev again', () => {
  const dir = app({ 'astro.config.mjs': PLAIN, 'src/pages/index.astro': 'a' });
  assert.deepEqual(serveState(dir, manifest()), { mode: 'dev', reason: 'no-build' });
  mkdirSync(join(dir, 'dist', 'server'), { recursive: true });
  writeFileSync(join(dir, 'dist', 'server', 'entry.mjs'), '');
  assert.equal(serveState(dir, manifest()).reason, 'changed');           // built, but no stamp
  writeBuildStamp(dir, appFingerprint(dir));
  assert.deepEqual(serveState(dir, manifest()), { mode: 'prod', reason: 'built' });
  writeFileSync(join(dir, 'src', 'pages', 'index.astro'), 'edited');
  assert.deepEqual(serveState(dir, manifest()), { mode: 'dev', reason: 'changed' });
  assert.equal(serveLabel({ mode: 'dev', reason: 'no-build' }), 'dev: no build');
  assert.equal(serveLabel({ mode: 'prod', reason: 'built' }), 'prod');
});

// ── SDK content in the fingerprint ───────────────────────────────────────────

function sdkPackage(root, name, files, pkg = {}) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `@aura/${name}`, version: '0.0.1', ...pkg }));
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  return dir;
}

test('a change in a workspace SDK marks the app stale; types and source maps do not', () => {
  const root = mkdtempSync(join(tmpdir(), 'aura-ws-')); roots.push(root);
  const sdk = sdkPackage(root, 'app-sdk', { 'dist/index.js': 'export const a = 1;\n', 'dist/index.d.ts': 'x', 'dist/index.js.map': 'x' });
  const dir = app({ 'astro.config.mjs': PLAIN, 'package.json': JSON.stringify({ dependencies: { '@aura/app-sdk': 'workspace:*' } }), 'src/pages/index.astro': 'a' });
  mkdirSync(join(dir, 'node_modules', '@aura'), { recursive: true });
  symlinkSync(sdk, join(dir, 'node_modules', '@aura', 'app-sdk'));
  mkdirSync(join(dir, 'dist', 'server'), { recursive: true });
  writeFileSync(join(dir, 'dist', 'server', 'entry.mjs'), '');
  writeBuildStamp(dir, appFingerprint(dir));
  assert.equal(serveState(dir, manifest({ entrypoint: 'none.sh' })).reason, 'built');

  writeFileSync(join(sdk, 'dist', 'index.d.ts'), 'changed');
  writeFileSync(join(sdk, 'dist', 'index.js.map'), 'changed');
  assert.equal(serveState(dir, manifest({ entrypoint: 'none.sh' })).reason, 'built');

  writeFileSync(join(sdk, 'dist', 'index.js'), 'export const a = 2;\n');
  assert.equal(serveState(dir, manifest({ entrypoint: 'none.sh' })).reason, 'changed');
});

test('the SDK fingerprint follows runtime imports, and ignores packages nothing imports', () => {
  const root = mkdtempSync(join(tmpdir(), 'aura-ws-')); roots.push(root);
  const core = sdkPackage(root, 'core', { 'dist/index.js': 'export const c = 1;\n' });
  const unused = sdkPackage(root, 'kv-store', { 'dist/index.js': 'export const k = 1;\n' });
  const sdk = sdkPackage(root, 'app-sdk', { 'dist/index.js': "import { c } from '@aura/core';\nexport { c };\n" }, { dependencies: { '@aura/core': 'workspace:*', '@aura/kv-store': 'workspace:*' } });
  mkdirSync(join(sdk, 'node_modules', '@aura'), { recursive: true });
  symlinkSync(core, join(sdk, 'node_modules', '@aura', 'core'));
  symlinkSync(unused, join(sdk, 'node_modules', '@aura', 'kv-store'));
  const dir = app({ 'package.json': JSON.stringify({ auraDependencies: { '@aura/app-sdk': '^0.0.1' } }) });
  mkdirSync(join(dir, 'node_modules', '@aura'), { recursive: true });
  symlinkSync(sdk, join(dir, 'node_modules', '@aura', 'app-sdk'));

  const base = sdkFingerprint(dir);
  writeFileSync(join(unused, 'dist', 'index.js'), 'export const k = 2;\n');
  assert.equal(sdkFingerprint(dir), base);
  writeFileSync(join(core, 'dist', 'index.js'), 'export const c = 2;\n');
  assert.notEqual(sdkFingerprint(dir), base);
});

test('an app without @aura packages keeps its fingerprint shape', () => {
  const dir = app({ 'package.json': '{"dependencies":{"left-pad":"1.0.0"}}', 'src/a.ts': 'a' });
  assert.equal(sdkFingerprint(dir), '');
});

// ── Installing a build under a running instance ──────────────────────────────

function builtApp(files) {
  const dir = app({ 'package.json': '{}' });
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(dir, 'dist', rel, '..'), { recursive: true });
    writeFileSync(join(dir, 'dist', rel), content);
  }
  return dir;
}
function stage(dir, files) {
  const next = prepareBuildStaging(dir);
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(next, rel, '..'), { recursive: true });
    writeFileSync(join(next, rel), content);
  }
}

test('a running server can still lazy-load its old chunks after a build is installed', async () => {
  const dir = builtApp({
    'server/entry.mjs': "export const load = () => import('./chunks/page_OLD.mjs');\n",
    'server/chunks/page_OLD.mjs': "export { v } from './dep_OLD.mjs';\n",
    'server/chunks/dep_OLD.mjs': "export const v = 'old';\n",
    'client/_astro/app.OLD.js': 'old',
  });
  writeBuildStamp(dir, 'old');
  // "Started" before the build: the entry is loaded, its chunks are not.
  const running = await import(pathToFileURL(join(dir, 'dist', 'server', 'entry.mjs')).href);

  stage(dir, {
    'server/entry.mjs': "export const load = () => import('./chunks/page_NEW.mjs');\n",
    'server/chunks/page_NEW.mjs': "export const v = 'new';\n",
    'client/_astro/app.NEW.js': 'new',
  });
  installBuild(dir, { prune: false });

  assert.equal((await running.load()).v, 'old');
  assert.ok(existsSync(join(dir, 'dist', 'client', '_astro', 'app.OLD.js')), 'pages already open keep their assets');
  assert.ok(existsSync(join(dir, 'dist', 'client', '_astro', 'app.NEW.js')));
  assert.ok(!existsSync(join(dir, 'dist', BUILD_STAGING_DIR)));
  const fresh = await import(`${pathToFileURL(join(dir, 'dist', 'server', 'entry.mjs')).href}?new`);
  assert.equal((await fresh.load()).v, 'new');
});

test('with nothing running, an install removes files of older builds', () => {
  const dir = builtApp({ 'server/entry.mjs': 'old', 'server/chunks/gone_OLD.mjs': 'old', 'client/only-old/a.js': 'old' });
  stage(dir, { 'server/entry.mjs': 'new', 'server/chunks/kept_NEW.mjs': 'new' });
  installBuild(dir, { prune: true });
  assert.ok(!existsSync(join(dir, 'dist', 'server', 'chunks', 'gone_OLD.mjs')));
  assert.ok(!existsSync(join(dir, 'dist', 'client')), 'emptied directories go too');
  assert.equal(readFileSync(join(dir, 'dist', 'server', 'entry.mjs'), 'utf-8'), 'new');
});

test('a build without a server entry is refused and leaves the running build alone', () => {
  const dir = builtApp({ 'server/entry.mjs': 'old' });
  writeBuildStamp(dir, 'stamp');
  stage(dir, { 'client/a.js': 'partial' });
  assert.throws(() => installBuild(dir, { prune: true }), /no server\/entry\.mjs/);
  assert.equal(readFileSync(join(dir, 'dist', 'server', 'entry.mjs'), 'utf-8'), 'old');
  assert.equal(readBuildStamp(dir), 'stamp');
  discardBuildStaging(dir);
  assert.ok(!existsSync(join(dir, 'dist', BUILD_STAGING_DIR)));
});

test('an install handles a path that changed between file and directory', () => {
  const dir = builtApp({ 'server/entry.mjs': 'old', 'client/thing': 'file', 'client/dir/a.js': 'old' });
  stage(dir, { 'server/entry.mjs': 'new', 'client/thing/b.js': 'now a dir', 'client/dir': 'now a file' });
  installBuild(dir, { prune: false });
  assert.equal(readFileSync(join(dir, 'dist', 'client', 'thing', 'b.js'), 'utf-8'), 'now a dir');
  assert.equal(readFileSync(join(dir, 'dist', 'client', 'dir'), 'utf-8'), 'now a file');
});

// ── An install never follows a symlink the app planted ─────────────────────

/** A directory outside the app, standing in for the shell's own files. */
function outside(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'aura-outside-'));
  roots.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  return dir;
}
const listing = (dir) => readdirSync(dir, { recursive: true }).map(String).sort();

test('a dist/ that is a symlink is refused: nothing is written, read or removed through it', () => {
  const secret = outside({ 'server/entry.mjs': 'shell file', 'keep.txt': 'shell file' });
  const dir = app({ 'package.json': '{}' });
  symlinkSync(secret, join(dir, 'dist'));
  const before = listing(secret);
  assert.throws(() => prepareBuildStaging(dir), /symlink/);
  assert.throws(() => installBuild(dir, { prune: true }), /symlink/);
  assert.throws(() => writeBuildStamp(dir, 'x'), /symlink/);
  assert.throws(() => discardBuildStaging(dir), /symlink/);
  assert.deepEqual(listing(secret), before);
  assert.equal(readFileSync(join(secret, 'keep.txt'), 'utf-8'), 'shell file');
});

test('a staging tree that points elsewhere is never read into dist/', () => {
  const secret = outside({ 'server/entry.mjs': 'SECRET', 'credentials.json': 'SECRET' });
  const dir = builtApp({ 'server/entry.mjs': 'old' });
  symlinkSync(secret, join(dir, 'dist', BUILD_STAGING_DIR));
  assert.throws(() => installBuild(dir, { prune: true }), /symlink/);
  assert.equal(readFileSync(join(dir, 'dist', 'server', 'entry.mjs'), 'utf-8'), 'old');
  assert.ok(!existsSync(join(dir, 'dist', 'credentials.json')));
  // A symlinked file inside the build lands as a symlink, never as the file's bytes.
  const dir2 = builtApp({ 'server/entry.mjs': 'old' });
  stage(dir2, { 'server/entry.mjs': 'new' });
  symlinkSync(join(secret, 'credentials.json'), join(dir2, 'dist', BUILD_STAGING_DIR, 'leak.json'));
  installBuild(dir2, { prune: false });
  assert.ok(lstatSync(join(dir2, 'dist', 'leak.json')).isSymbolicLink());
});

test('symlinked directories in dist/ are replaced or removed as links, never written or pruned through', () => {
  const victim = outside({ 'chunks/x.mjs': 'shell file', 'old.js': 'shell file' });
  const dir = builtApp({ 'server/entry.mjs': 'old' });
  symlinkSync(victim, join(dir, 'dist', 'client'));
  mkdirSync(join(dir, 'dist', 'server', 'chunks'), { recursive: true });
  rmSync(join(dir, 'dist', 'server', 'chunks'), { recursive: true });
  symlinkSync(join(victim, 'chunks'), join(dir, 'dist', 'server', 'chunks'));
  stage(dir, { 'server/entry.mjs': 'new', 'server/chunks/page.mjs': 'new' });
  const before = listing(victim);
  assert.throws(() => installBuild(dir, { prune: true }), /symlink/);
  assert.deepEqual(listing(victim), before, 'the build did not land in the link target');
  // With the planted links gone the install goes through, and a prune never follows one.
  rmSync(join(dir, 'dist', 'server', 'chunks'));
  installBuild(dir, { prune: true });
  assert.equal(readFileSync(join(dir, 'dist', 'server', 'chunks', 'page.mjs'), 'utf-8'), 'new');
  assert.ok(!existsSync(join(dir, 'dist', 'client')), 'the stale link itself was pruned');
  assert.deepEqual(listing(victim), before);
});

test('the stamp replaces a planted symlink instead of writing through it', () => {
  const victim = outside({ 'target.txt': 'shell file' });
  const dir = builtApp({ 'server/entry.mjs': 'x' });
  symlinkSync(join(victim, 'target.txt'), join(dir, 'dist', '.aura-build'));
  writeBuildStamp(dir, 'fp');
  assert.equal(readFileSync(join(victim, 'target.txt'), 'utf-8'), 'shell file');
  assert.equal(readBuildStamp(dir), 'fp');
});

// ── A production start runs from its own copy of the build ─────────────────

/** A prod-capable app whose current build is `files` (stamped with its sources' fingerprint). */
function prodApp(files) {
  const dir = builtApp(files);
  writeFileSync(join(dir, 'astro.config.mjs'), PLAIN);
  writeBuildStamp(dir, appFingerprint(dir));
  assert.equal(serveState(dir, manifest()).mode, 'prod');
  return dir;
}
const OLD_BUILD = {
  'server/entry.mjs': "export const load = () => import('./chunks/sessions_OLD.mjs');\n",
  'server/chunks/sessions_OLD.mjs': "export { v } from './events_OLD.mjs';\n",
  'server/chunks/events_OLD.mjs': "export const v = 'old';\n",
  'client/_astro/index.OLD.js': 'old',
};

test('a running server keeps its lazy routes when dist/ is emptied and rebuilt in place (an `astro build` by hand)', async () => {
  const dir = prodApp(OLD_BUILD);
  const snap = join(outside(), 'runtime', 'com.test.app-1', 'dist');
  const serve = prepareServe(dir, manifest(), snap);
  assert.equal(serve.mode, 'prod');
  assert.equal(serve.snapshot, snap);
  // The sandbox sees the copy at dist/: the server starts from it, nothing lazy-loaded yet.
  const running = await import(pathToFileURL(join(snap, 'server', 'entry.mjs')).href);

  // What `astro build` does in the app dir: empty dist/, write the new build.
  rmSync(join(dir, 'dist'), { recursive: true });
  mkdirSync(join(dir, 'dist', 'server', 'chunks'), { recursive: true });
  writeFileSync(join(dir, 'dist', 'server', 'entry.mjs'), "export const load = () => import('./chunks/sessions_NEW.mjs');\n");
  writeFileSync(join(dir, 'dist', 'server', 'chunks', 'sessions_NEW.mjs'), "export const v = 'new';\n");

  assert.equal((await running.load()).v, 'old', 'the route chunk still loads');
  assert.ok(existsSync(join(snap, 'client', '_astro', 'index.OLD.js')), 'pages already open keep their client assets');
});

test('a running server keeps its chunks across a pruning install too', async () => {
  const dir = prodApp(OLD_BUILD);
  const snap = join(outside(), 'rt', 'dist');
  assert.equal(prepareServe(dir, manifest(), snap).snapshot, snap);
  const running = await import(pathToFileURL(join(snap, 'server', 'entry.mjs')).href);
  stage(dir, { 'server/entry.mjs': 'export const load = () => null;\n' });
  installBuild(dir, { prune: true });
  assert.ok(!existsSync(join(dir, 'dist', 'server', 'chunks', 'events_OLD.mjs')));
  assert.equal((await running.load()).v, 'old');
});

test('the copy holds the build without the staging tree, and a new start replaces the old copy', () => {
  const dir = prodApp({ 'server/entry.mjs': 'one', 'server/chunks/a_ONE.mjs': 'one' });
  const snap = join(outside(), 'rt', 'dist');
  assert.ok(prepareServe(dir, manifest(), snap).snapshot);
  prepareBuildStaging(dir);
  writeFileSync(join(dir, 'dist', BUILD_STAGING_DIR, 'half.mjs'), 'half');
  writeFileSync(join(snap, 'left-over.mjs'), 'x');
  assert.ok(prepareServe(dir, manifest(), snap).snapshot);
  assert.deepEqual(listing(snap), ['.aura-build', 'server', 'server/chunks', 'server/chunks/a_ONE.mjs', 'server/entry.mjs']);
});

test('no copy without a matching build: dev, or no copy where the runner cannot mount one', () => {
  const dir = prodApp({ 'server/entry.mjs': 'x' });
  assert.deepEqual(prepareServe(dir, manifest(), null), serveState(dir, manifest()));
  const snap = join(outside(), 'rt', 'dist');
  writeFileSync(join(dir, 'src.mjs'), 'edited');   // a root source file changed → dev
  const serve = prepareServe(dir, manifest(), snap);
  assert.equal(serve.mode, 'dev');
  assert.equal(serve.snapshot, undefined);
  assert.ok(!existsSync(snap));
});

test('a copy whose stamp is not the expected one is refused (an install ran while it was copied)', () => {
  const dir = prodApp({ 'server/entry.mjs': 'x' });
  const snap = join(outside(), 'rt', 'dist');
  assert.equal(snapshotBuild(dir, snap, readBuildStamp(dir)), true);
  assert.equal(snapshotBuild(dir, snap, 'another-build'), false);
  rmSync(join(dir, 'dist', '.aura-build'));          // an install in progress removed it
  assert.equal(snapshotBuild(dir, snap, 'x'), false);
});

test('the copy never reads through a symlink in dist/, and replaces a symlink planted at its own path', () => {
  const secret = outside({ 'credentials.json': 'SECRET', 'keep.txt': 'shell file' });
  const dir = prodApp({ 'server/entry.mjs': 'x' });
  symlinkSync(join(secret, 'credentials.json'), join(dir, 'dist', 'leak.json'));
  symlinkSync(secret, join(dir, 'dist', 'linked-dir'));
  const rt = outside();
  const snap = join(rt, 'dist');
  symlinkSync(secret, snap);                          // a prooted app swapped its dist/ bind for a link
  const before = listing(secret);
  assert.ok(prepareServe(dir, manifest(), snap).snapshot);
  assert.ok(!lstatSync(snap).isSymbolicLink(), 'the copy is a real directory');
  assert.ok(lstatSync(join(snap, 'leak.json')).isSymbolicLink(), 'a link is copied as a link, not as its bytes');
  assert.ok(lstatSync(join(snap, 'linked-dir')).isSymbolicLink());
  assert.deepEqual(listing(secret), before);
  assert.equal(readFileSync(join(secret, 'keep.txt'), 'utf-8'), 'shell file');
});

test('clearBuildSnapshot removes an instance\'s copy', () => {
  const data = outside();
  const dir = prodApp({ 'server/entry.mjs': 'x' });
  const snap = buildSnapshotDir(data, 'com.test.app-2');
  assert.equal(snap, join(data, 'aura', 'runtime', 'com.test.app-2', 'dist'));
  assert.ok(prepareServe(dir, manifest(), snap).snapshot);
  clearBuildSnapshot(data, 'com.test.app-2');
  assert.ok(!existsSync(snap));
});

test('a production container mounts its copy read-only over dist/; a dev one does not', () => {
  const data = outside();
  const appDir = join(data, 'scopes', 'users', 'default', 'apps', 'com.test.app');
  const instDir = join(appDir, 'com.test.app-1');
  mkdirSync(join(appDir, 'dist', 'server'), { recursive: true });
  writeFileSync(join(appDir, 'package.json'), '{}');
  writeFileSync(join(appDir, 'astro.config.mjs'), PLAIN);
  writeFileSync(join(appDir, 'dist', 'server', 'entry.mjs'), 'x');
  writeBuildStamp(appDir, appFingerprint(appDir));
  mkdirSync(instDir, { recursive: true });
  const runner = new ContainerRunner({ baseRootfs: data, toolchainDir: join(data, 'tc'), appsDir: join(data, 'apps'), dataDir: data, osApiBase: 'http://aura-shell:3000' });
  // D121 O3: the shared network and the shell's name come from the ownership identity (its scope).
  runner.ownedBy = { systemId: () => '11111111-2222-4333-8444-555555555555', scope: () => '6cd3d3e7' };
  Object.assign(runner, { appDataVolume: 'vol', nodeModulesVolume: 'nm' });
  const home = { kind: 'app-global', hostPath: join(data, 'aura/apphomes/i1/global'), volumeSubpath: 'aura/apphomes/i1/global', logicalPath: '/home/aura', uid: 0, gid: 0, mode: 0o700 };
  const args = () => runner.buildDockerArgs('com.test.app-1', 'com.test.app', 4000, manifest(), 'aura-com.test.app-1', { appDir, instanceDataDir: instDir, home }, [], null);
  const mount = 'type=volume,source=vol,target=/workspace/apps/com.test.app/dist,volume-subpath=aura/runtime/com.test.app-1/dist,readonly';
  const prod = args();
  assert.ok(prod.includes('AURA_SERVE=prod'));
  assert.ok(prod.includes(mount));
  assert.ok(prod.indexOf(mount) > prod.findIndex((a) => a.includes('target=/workspace/apps/com.test.app,')), 'mounted over the app dir');
  assert.ok(existsSync(join(data, 'aura', 'runtime', 'com.test.app-1', 'dist', 'server', 'entry.mjs')));
  writeFileSync(join(appDir, 'src.mjs'), 'edited');
  const dev = args();
  assert.ok(dev.includes('AURA_SERVE=dev'));
  assert.ok(!dev.some((a) => a.includes('/dist,volume-subpath=')));
});

test('a prooted production start binds its copy over dist/, after the app dir', () => {
  const appDir = '/workspace/apps/com.test.app';
  const spec = { rootfs: '/rootfs', instanceDataDir: '/data/inst', appDir, homeBind: '--bind=/h:/home/aura', tmpDir: '/t', identityBinds: [], contextBinds: [], tools: null };
  const withCopy = prootBinds({ ...spec, buildSnapshot: '/snap/dist' });
  assert.ok(withCopy.includes(`--bind=/snap/dist:${appDir}/dist`));
  assert.ok(withCopy.indexOf(`--bind=/snap/dist:${appDir}/dist`) > withCopy.indexOf(`--bind=${appDir}:${appDir}`));
  const without = prootBinds(spec);
  assert.ok(!without.some((a) => a.endsWith(`${appDir}/dist`)));
  assert.deepEqual(withCopy.filter((a) => !a.endsWith(`${appDir}/dist`)), without, 'nothing else changes');
});

// ── Build isolation (owner decision 2A, R2): release tree, concurrency, restart, rollback, cleanup, storage ──

test('an app inside a release tree (Normal layout) gets no copy: it serves the release\'s dist/, nothing is written there', () => {
  const data = outside();
  const rel = join(data, 'releases', '20261129-000000-abcdef0', 'apps', 'com.test.app');
  mkdirSync(join(rel, 'dist', 'server'), { recursive: true });
  writeFileSync(join(rel, 'package.json'), '{}');
  writeFileSync(join(rel, 'astro.config.mjs'), PLAIN);
  writeFileSync(join(rel, 'dist', 'server', 'entry.mjs'), 'x');
  writeBuildStamp(rel, appFingerprint(rel));
  const before = listing(join(data, 'releases'));
  assert.equal(buildSnapshotTarget(rel, data, 'com.test.app-1'), null);
  const serve = prepareServe(rel, manifest(), buildSnapshotTarget(rel, data, 'com.test.app-1'));
  assert.equal(serve.mode, 'prod');
  assert.equal(serve.snapshot, undefined);
  assert.deepEqual(listing(join(data, 'releases')), before, 'the release tree is untouched');
  assert.ok(!existsSync(join(data, 'aura', 'runtime')), 'no copy at all');
  // A user/global app (writable, under the data dir but not in releases/) does get one.
  const user = join(data, 'scopes', 'users', 'default', 'apps', 'com.test.app');
  mkdirSync(user, { recursive: true });
  assert.equal(buildSnapshotTarget(user, data, 'com.test.app-1'), buildSnapshotDir(data, 'com.test.app-1'));
});

/** A source edit + a build of it, installed the way AppManager.buildApp does (staged, merged, stamped). */
function buildAndInstall(dir, source, files, { prune = false } = {}) {
  writeFileSync(join(dir, 'src.mjs'), source);
  stage(dir, files);
  installBuild(dir, { prune });
  writeBuildStamp(dir, appFingerprint(dir));
  assert.equal(serveState(dir, manifest()).mode, 'prod');
}
const buildOf = (tag) => ({
  'server/entry.mjs': `export const load = () => import('./chunks/page_${tag}.mjs');\n`,
  [`server/chunks/page_${tag}.mjs`]: `export const v = '${tag}';\n`,
  [`client/_astro/app.${tag}.js`]: tag,
});
let importN = 0;
const startFrom = async (snap) => (await import(`${pathToFileURL(join(snap, 'server', 'entry.mjs')).href}?i${importN++}`)).load();

test('concurrent instances of one app each serve their own build; a rebuild swaps neither; a restart serves the current build', async () => {
  const data = outside();
  const dir = app({ 'package.json': '{}', 'astro.config.mjs': PLAIN });
  buildAndInstall(dir, 'A', buildOf('A'));
  const snap1 = buildSnapshotTarget(dir, data, 'com.test.app-1');
  const snap2 = buildSnapshotTarget(dir, data, 'com.test.app-2');
  assert.notEqual(snap1, snap2);
  assert.ok(prepareServe(dir, manifest(), snap1).snapshot);
  const one = await import(pathToFileURL(join(snap1, 'server', 'entry.mjs')).href);     // instance 1 on A

  buildAndInstall(dir, 'B', buildOf('B'));                                          // a rebuild while 1 runs
  assert.ok(prepareServe(dir, manifest(), snap2).snapshot);
  const two = await import(pathToFileURL(join(snap2, 'server', 'entry.mjs')).href);     // instance 2 starts on B

  buildAndInstall(dir, 'C', buildOf('C'), { prune: true });                         // a pruning build, then a hand rebuild
  rmSync(join(dir, 'dist'), { recursive: true });
  mkdirSync(join(dir, 'dist'));

  assert.equal((await one.load()).v, 'A', 'instance 1 still serves A');
  assert.equal((await two.load()).v, 'B', 'instance 2 still serves B');
  assert.ok(existsSync(join(snap1, 'client', '_astro', 'app.A.js')) && !existsSync(join(snap1, 'client', '_astro', 'app.B.js')));
  assert.ok(existsSync(join(snap2, 'client', '_astro', 'app.B.js')), 'instance 2 has B (plus what the merge kept of A)');

  // A restart of instance 1 (same id, a new start) serves the build that is current then.
  buildAndInstall(dir, 'D', buildOf('D'));
  assert.ok(prepareServe(dir, manifest(), snap1).snapshot);
  assert.equal((await startFrom(snap1)).v, 'D');
  assert.ok(!existsSync(join(snap1, 'client', '_astro', 'app.A.js')), 'the old copy was replaced, not merged');
  assert.equal((await two.load()).v, 'B', 'restarting 1 does not touch 2');
});

test('a failed build leaves a running instance on its previous build; a rollback to the previous build serves it again', async () => {
  const data = outside();
  const dir = app({ 'package.json': '{}', 'astro.config.mjs': PLAIN });
  buildAndInstall(dir, 'A', buildOf('A'));
  buildAndInstall(dir, 'B', buildOf('B'));
  const snap = buildSnapshotTarget(dir, data, 'com.test.app-1');
  assert.ok(prepareServe(dir, manifest(), snap).snapshot);
  const running = await import(pathToFileURL(join(snap, 'server', 'entry.mjs')).href);

  // A failed build of new sources: refused (no server entry), the installed build stays B.
  writeFileSync(join(dir, 'src.mjs'), 'broken');
  stage(dir, { 'client/a.js': 'partial' });
  assert.throws(() => installBuild(dir, { prune: false }), /no server\/entry\.mjs/);
  discardBuildStaging(dir);
  assert.equal((await running.load()).v, 'B', 'the running instance keeps B');
  assert.equal(serveState(dir, manifest()).mode, 'dev', 'the edited sources have no build: a new start would be dev, never a half build');

  // Rollback: back to A's sources and A's build; a new start serves A, the running one still B.
  buildAndInstall(dir, 'A', buildOf('A'));
  const snap2 = buildSnapshotTarget(dir, data, 'com.test.app-2');
  assert.ok(prepareServe(dir, manifest(), snap2).snapshot);
  assert.equal((await startFrom(snap2)).v, 'A');
  assert.equal((await running.load()).v, 'B');
});

test('cleanup: the sweep drops the copies of instances that are gone and keeps live ones and everything else', () => {
  const data = outside();
  const dir = app({ 'package.json': '{}', 'astro.config.mjs': PLAIN });
  buildAndInstall(dir, 'A', buildOf('A'));
  for (const id of ['com.test.app-1', 'com.test.app-2', 'com.test.app-3']) {
    assert.ok(prepareServe(dir, manifest(), buildSnapshotTarget(dir, data, id)).snapshot);
    mkdirSync(join(data, 'aura', 'runtime', id, 'tools'), { recursive: true });
  }
  mkdirSync(join(data, 'aura', 'runtime', 'com.test.app-4', 'tools'), { recursive: true });  // never had a copy
  const swept = sweepBuildSnapshots(data, new Set(['com.test.app-2']));
  assert.deepEqual(swept.sort(), ['com.test.app-1', 'com.test.app-3']);
  assert.ok(existsSync(buildSnapshotDir(data, 'com.test.app-2')), 'a live instance keeps its copy');
  for (const id of ['com.test.app-1', 'com.test.app-3']) {
    assert.ok(!existsSync(buildSnapshotDir(data, id)));
    assert.ok(existsSync(join(data, 'aura', 'runtime', id, 'tools')), 'only the copy goes');
  }
  assert.deepEqual(sweepBuildSnapshots(data, new Set()), ['com.test.app-2']);
  assert.deepEqual(sweepBuildSnapshots(outside(), new Set()), [], 'no runtime dir: nothing to do');
});

/** Bytes of the regular files under `dir` (what a copy costs; links count as nothing). */
function bytes(dir) {
  let n = 0;
  for (const rel of readdirSync(dir, { recursive: true }).map(String)) {
    const st = lstatSync(join(dir, rel));
    if (st.isFile()) n += st.size;
  }
  return n;
}

test('storage: a copy costs one build (dist/ without the staging tree), per running production instance', (t) => {
  const data = outside();
  const big = { ...buildOf('A') };
  for (let i = 0; i < 50; i++) big[`server/chunks/c${i}_A.mjs`] = `export const x = '${'x'.repeat(2000)}';\n`;
  const dir = app({ 'package.json': '{}', 'astro.config.mjs': PLAIN });
  buildAndInstall(dir, 'A', big);
  stage(dir, { 'server/entry.mjs': 'in progress' });   // a build in progress is not copied
  const build = bytes(join(dir, 'dist')) - bytes(join(dir, 'dist', BUILD_STAGING_DIR));
  const copies = ['com.test.app-1', 'com.test.app-2', 'com.test.app-3'].map((id) => {
    const snap = buildSnapshotTarget(dir, data, id);
    assert.ok(prepareServe(dir, manifest(), snap).snapshot);
    return bytes(snap);
  });
  for (const c of copies) assert.equal(c, build, 'one copy = one build, nothing more');
  const total = bytes(join(data, 'aura', 'runtime'));
  assert.equal(total, build * 3);
  t.diagnostic(`storage: build ${build} B; per instance ${copies[0]} B; 3 instances ${total} B (= instances x build; bound: one build per running prod instance, dropped on destroy/sweep)`);
  for (const id of ['com.test.app-1', 'com.test.app-2', 'com.test.app-3']) clearBuildSnapshot(data, id);
  assert.equal(bytes(join(data, 'aura', 'runtime')), 0);
  assert.ok(statSync(join(data, 'aura', 'runtime')).isDirectory());
});

test('the logged failure reason names the error and carries no credentials', () => {
  assert.equal(buildFailureReason({ skipped: 'dependencies not installed yet — start the app once' }), 'dependencies not installed yet — start the app once');
  const reason = buildFailureReason({ output: [
    'building…',
    '\u001b[31mError: fetch https://bob:hunter2@example.test/x failed API_TOKEN=abc123 Authorization: Bearer zzz\u001b[0m',
    'done',
  ].join('\n') });
  assert.match(reason, /^Error: fetch/);
  for (const secret of ['hunter2', 'abc123', 'zzz']) assert.ok(!reason.includes(secret), secret);
});
