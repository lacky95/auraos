// App source: where an app is developed, and `aura dev checkout`. Run via:
//   pnpm --filter @aura/core build
//   node --test packages/core/test/app-source.test.mjs
//
// Bundles never ship .git. A release records its source repo + commit
// (.nexus-published.json, OCI source/revision annotations), and checkoutApp
// turns an installed copy into a git checkout of it without touching a file.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs, { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { join } from 'node:path';

import {
  buildPublishMarker, checkoutApp, checkoutRefusal, checkoutSafety, cloneUrl, isDevCheckout, readAppSource, readPublishMarker,
  resolveAppRepository, shellFetchPlace, stampManifest, PUBLISH_MARKER,
} from '../dist/nexus/AppSource.js';
import { AppManifestSchema } from '../dist/types/manifest.js';
import { buildStoreAnnotations, parseStoreAnnotations } from '../dist/nexus/ociMetadata.js';
import { authorGitOptions, publishFileList, trackedRuntimeData } from '../dist/nexus/PublishFiles.js';
import { publishGit } from '../dist/nexus/Publisher.js';
import { treeDigest } from '../dist/nexus/NexusManager.js';
import { removeContained } from '../dist/nexus/Installer.js';
import { VolumeStore } from '../dist/context/VolumeStore.js';
import { resetAppHome } from '../dist/homes/appHomeAdmin.js';
import { APP_HOMES_SUBPATH } from '../dist/homes/plan.js';
import { defaultKv, kvServer } from '@aura/kv-store';
import { setOriginIdInFile } from '../dist/app-manager/AppIdentity.js';
import * as privateDir from '../dist/system/privateDir.js';
// The build before it had none: the tests then say what is lost.
const removeTree = privateDir.removeTree ?? ((d) => rmSync(d, { recursive: true, force: true }));
import { envFaults, exchangeDuringRemoval, plantPrograms, toAuthor, withGitShim } from './git-shim-helper.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
  { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();

const manifestOf = (extra = {}) => AppManifestSchema.parse({ id: 'io.test.app', name: 'App', version: '1.2.0', ...extra });

/** A bare "remote" with one commit of an app, plus the author's clone. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'aura-src-'));
  const remote = join(root, 'remote.git');
  const author = join(root, 'author');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['clone', '-q', remote, author], { stdio: 'ignore' });
  writeFileSync(join(author, 'app.manifest.json'), JSON.stringify({ id: 'io.test.app', name: 'App', version: '1.2.0' }));
  writeFileSync(join(author, 'index.js'), 'console.log(1)\n');
  writeFileSync(join(author, '.gitignore'), 'node_modules/\n');
  git(author, 'add', '-A');
  git(author, 'commit', '-qm', 'one');
  git(author, 'push', '-q', 'origin', 'HEAD:main');
  return { root, remote, author, url: `file://${remote}` };
}

/** What an install leaves: the files, no .git, the release's marker. */
function install(from, root, marker) {
  const dir = join(root, 'apps', 'io.test.app');
  mkdirSync(dir, { recursive: true });
  cpSync(from, dir, { recursive: true, filter: (p) => !/\/\.git(\/|$)/.test(p) });
  if (marker) writeFileSync(join(dir, PUBLISH_MARKER), JSON.stringify(marker));
  return dir;
}

test('repository is an optional manifest field, separate from publish.repo', () => {
  const m = manifestOf({ repository: { url: 'gitlab.com/o/r', branch: 'dev' } });
  assert.deepEqual(m.repository, { url: 'gitlab.com/o/r', branch: 'dev' });
  assert.equal(manifestOf().repository, undefined);
  assert.equal(AppManifestSchema.safeParse({ id: 'a.b', name: 'X', version: '1.0.0', repository: { url: '' } }).success, false);
  // commit: a hash, or "" as the placeholder kept in the repo.
  assert.equal(manifestOf({ repository: { url: 'x/y', commit: '' } }).repository.commit, '');
  assert.equal(manifestOf({ repository: { url: 'x/y', commit: 'a1b2c3d4' } }).repository.commit, 'a1b2c3d4');
  assert.equal(AppManifestSchema.safeParse({ id: 'a.b', name: 'X', version: '1.0.0', repository: { url: 'x/y', commit: 'main' } }).success, false);
});

test('publish stamps branch + commit into the released manifest of an app that declares repository', () => {
  const raw = '{\n    "id": "a.b",\n    "repository": { "url": "gitlab.com/o/r", "commit": "" },\n    "tools": ["git"]\n}\n';
  const out = stampManifest(raw, { repository: 'https://gitlab.com/o/r.git', branch: 'dev', commit: 'abc1234' });
  const doc = JSON.parse(out);
  assert.deepEqual(doc.repository, { url: 'gitlab.com/o/r', commit: 'abc1234', branch: 'dev' });
  assert.deepEqual(Object.keys(doc), ['id', 'repository', 'tools'], 'key order kept, no defaults added');
  assert.ok(out.startsWith('{\n    "id"') && out.endsWith('}\n'), 'indentation and final newline kept');
  // Nothing declared, or no commit known: the manifest ships as it is.
  assert.equal(stampManifest('{"id":"a.b"}', { commit: 'abc1234' }), null);
  assert.equal(stampManifest(raw, { repository: 'x' }), null);
});

test('cloneUrl takes what authors write', () => {
  assert.equal(cloneUrl('gitlab.com/o/r'), 'https://gitlab.com/o/r.git');
  assert.equal(cloneUrl('gitlab.com/o/r.git'), 'https://gitlab.com/o/r.git');
  assert.equal(cloneUrl('https://github.com/o/r'), 'https://github.com/o/r');
  assert.equal(cloneUrl('git@gitlab.com:o/r.git'), 'git@gitlab.com:o/r.git');
  assert.equal(cloneUrl('file:///tmp/x.git'), 'file:///tmp/x.git');
});

test('readAppSource records repo, branch, commit and uncommitted changes', () => {
  const f = fixture();
  const head = git(f.author, 'rev-parse', 'HEAD');
  const src = readAppSource(f.author, manifestOf());
  assert.deepEqual(src, { repository: f.remote, branch: 'main', commit: head });
  // The manifest's declaration wins over the clone's origin.
  assert.equal(readAppSource(f.author, manifestOf({ repository: { url: 'gitlab.com/o/r' } })).repository, 'https://gitlab.com/o/r.git');
  writeFileSync(join(f.author, 'index.js'), 'changed\n');
  assert.equal(readAppSource(f.author, manifestOf()).dirty, true);
  // Not a git tree: only the declaration.
  const plain = mkdtempSync(join(tmpdir(), 'aura-src-plain-'));
  assert.deepEqual(readAppSource(plain, manifestOf()), {});
  assert.deepEqual(readAppSource(plain, manifestOf({ repository: { url: 'gitlab.com/o/r', branch: 'dev' } })),
    { repository: 'https://gitlab.com/o/r.git', branch: 'dev' });
});

test('an author\'s tree owned by the author (5-main): the root shell reads it as that owner, never runs its config as root', { skip: process.getuid?.() !== 0 && 'needs root' }, () => {
  const f = fixture();
  const head = git(f.author, 'rev-parse', 'HEAD');
  // The tree's own config asks git to run a command (status runs fsmonitor): it must never run as root.
  const probe = join(f.root, 'fsmonitor-uid');
  const hook = join(f.root, 'fsmonitor.sh');
  writeFileSync(hook, `#!/bin/sh\nid -u > ${probe}\n`, { mode: 0o755 });
  git(f.author, 'config', 'core.fsmonitor', hook);
  writeFileSync(join(f.author, 'index.js'), 'changed\n');
  execFileSync('chmod', ['755', f.root]);
  execFileSync('chown', ['-R', '1000:1000', f.root]);
  // Root's own git refuses the tree (dubious ownership): before, publish recorded no commit (trackp patch start failed).
  assert.throws(() => execFileSync('git', ['-C', f.author, 'rev-parse', 'HEAD'], { stdio: 'pipe' }));
  const src = readAppSource(f.author, manifestOf({ repository: { url: f.url } }));
  assert.deepEqual(src, { repository: f.url, branch: 'main', commit: head, dirty: true });
  if (existsSync(probe)) assert.equal(readFileSync(probe, 'utf-8').trim(), '1000');
  // The publish file list is git's view too (.gitignore honoured), read the same way.
  mkdirSync(join(f.author, 'node_modules'));
  writeFileSync(join(f.author, 'node_modules', 'x.js'), '1');
  execFileSync('chown', ['-R', '1000:1000', f.author]);
  const list = publishFileList(f.author, { appId: 'io.test.app' });
  assert.ok(list.files.includes('index.js') && !list.files.some((x) => x.startsWith('node_modules/')), list.files.join(','));
});

test('the release source rides on OCI annotations and back', () => {
  const ann = buildStoreAnnotations(manifestOf(), { source: { repository: 'https://gitlab.com/o/r.git', commit: 'abc123' } });
  assert.equal(ann['org.opencontainers.image.source'], 'https://gitlab.com/o/r.git');
  assert.equal(ann['org.opencontainers.image.revision'], 'abc123');
  const meta = parseStoreAnnotations(ann);
  assert.equal(meta.repository, 'https://gitlab.com/o/r.git');
  assert.equal(meta.revision, 'abc123');
  assert.equal(buildStoreAnnotations(manifestOf())['org.opencontainers.image.source'], undefined);
});

test('checkoutApp puts HEAD on the release commit without touching the files', async () => {
  const f = fixture();
  const m = manifestOf({ repository: { url: f.url } });
  const marker = buildPublishMarker(m, readAppSource(f.author, m));
  // The branch moves on after the release.
  writeFileSync(join(f.author, 'later.js'), 'x\n');
  git(f.author, 'add', '-A'); git(f.author, 'commit', '-qm', 'two'); git(f.author, 'push', '-q', 'origin', 'HEAD:main');

  const dir = install(f.author, f.root, marker);
  rmSync(join(dir, 'later.js'));
  const before = readFileSync(join(dir, 'index.js'), 'utf-8');
  assert.equal(isDevCheckout(dir), false);

  const r = await checkoutApp(dir, m);
  assert.equal(r.created, true);
  assert.equal(r.target.how, 'release-commit');
  assert.equal(r.repoFrom, 'manifest');
  assert.equal(r.branch, 'main');
  assert.equal(git(dir, 'rev-parse', 'HEAD'), marker.source.commit);
  assert.deepEqual(r.changes, [], 'the marker is excluded, the files match the commit');
  assert.equal(readFileSync(join(dir, 'index.js'), 'utf-8'), before);
  assert.equal(git(dir, 'rev-parse', '--abbrev-ref', '@{u}'), 'origin/main');
  assert.equal(isDevCheckout(dir), true);

  // Idempotent: a checkout is only reported on.
  const again = await checkoutApp(dir, m);
  assert.equal(again.created, false);
});

test('without a release commit: the v<version> tag, else the branch tip with a warning', async () => {
  const f = fixture();
  git(f.author, 'tag', 'v1.2.0'); git(f.author, 'push', '-q', 'origin', 'v1.2.0');
  const tagged = git(f.author, 'rev-parse', 'HEAD');
  writeFileSync(join(f.author, 'index.js'), 'two\n');
  git(f.author, 'commit', '-qam', 'two'); git(f.author, 'push', '-q', 'origin', 'HEAD:main');

  const m = manifestOf({ repository: { url: f.url } });
  const a = install(f.author, join(f.root, 'a'));
  const r = await checkoutApp(a, m);
  assert.equal(r.target.how, 'version-tag');
  assert.equal(git(a, 'rev-parse', 'HEAD'), tagged);
  assert.deepEqual(r.changes, [' M index.js'], 'differences show as local changes, never overwritten');
  assert.equal(readFileSync(join(a, 'index.js'), 'utf-8'), 'two\n');

  const b = install(f.author, join(f.root, 'b'));
  const r2 = await checkoutApp(b, manifestOf({ version: '9.9.9', repository: { url: f.url } }));
  assert.equal(r2.target.how, 'branch');
  assert.ok(r2.warnings.some((w) => w.includes('tip of main')));
});

test('the repo comes from the flag, the manifest, the release, then publish.repo', () => {
  const marker = { publishedBy: 'aura-nexus', publishedAt: '', publishedVersion: '1', source: { repository: 'https://r.example/rel.git' } };
  assert.deepEqual(resolveAppRepository(manifestOf(), marker, 'gitlab.com/f/f'), { url: 'https://gitlab.com/f/f.git', from: 'flag' });
  assert.equal(resolveAppRepository(manifestOf({ repository: { url: 'gitlab.com/m/m' } }), marker).from, 'manifest');
  assert.equal(resolveAppRepository(manifestOf(), marker).from, 'release');
  assert.equal(resolveAppRepository(manifestOf({ publish: { repo: 'gitlab.com/p/p' } }), null).from, 'publish.repo');
  assert.equal(resolveAppRepository(manifestOf(), null), null);
});

test('checkoutApp uses the commit stamped into the manifest', async () => {
  const f = fixture();
  const first = git(f.author, 'rev-parse', 'HEAD');
  writeFileSync(join(f.author, 'later.js'), 'x\n');
  git(f.author, 'add', '-A'); git(f.author, 'commit', '-qm', 'two'); git(f.author, 'push', '-q', 'origin', 'HEAD:main');
  const dir = install(f.author, f.root);   // no publish marker at all
  rmSync(join(dir, 'later.js'));
  const r = await checkoutApp(dir, manifestOf({ repository: { url: f.url, branch: 'main', commit: first } }));
  assert.equal(r.target.how, 'release-commit');
  assert.equal(git(dir, 'rev-parse', 'HEAD'), first);
  assert.deepEqual(r.changes, []);
});

test('checkout undoes the publish stamp in the manifest, and only that', async () => {
  const f = fixture();
  const raw = readFileSync(join(f.author, 'app.manifest.json'), 'utf-8');
  const withRepo = JSON.stringify({ ...JSON.parse(raw), repository: { url: f.url, commit: '' } }, null, 2) + '\n';
  writeFileSync(join(f.author, 'app.manifest.json'), withRepo);
  git(f.author, 'commit', '-qam', 'repo'); git(f.author, 'push', '-q', 'origin', 'HEAD:main');
  const released = stampManifest(withRepo, { branch: 'main', commit: git(f.author, 'rev-parse', 'HEAD') });
  const m = manifestOf({ repository: { url: f.url, branch: 'main', commit: git(f.author, 'rev-parse', 'HEAD') } });

  const a = install(f.author, join(f.root, 'a'));
  writeFileSync(join(a, 'app.manifest.json'), released);
  const r = await checkoutApp(a, m);
  assert.deepEqual(r.changes, []);
  assert.equal(readFileSync(join(a, 'app.manifest.json'), 'utf-8'), withRepo);

  // A real edit next to the stamp: the file is left exactly as it was.
  const b = install(f.author, join(f.root, 'b'));
  const edited = released.replace('"App"', '"App 2"');
  writeFileSync(join(b, 'app.manifest.json'), edited);
  const r2 = await checkoutApp(b, m);
  assert.deepEqual(r2.changes, [' M app.manifest.json']);
  assert.equal(readFileSync(join(b, 'app.manifest.json'), 'utf-8'), edited);
});

test('the fetch runs in the first place that works, and says which', async () => {
  const f = fixture();
  const m = manifestOf({ repository: { url: f.url } });
  const calls = [];
  const sandbox = { label: 'app io.test.app', run: async (args) => { calls.push(args[0]); throw Object.assign(new Error('x'), { stderr: 'git: not found' }); } };

  const dir = install(f.author, join(f.root, 'a'));
  const r = await checkoutApp(dir, m, { fetchVia: [sandbox, shellFetchPlace()] });
  assert.deepEqual(calls, ['init'], 'git args only: the place runs them in the app dir');
  assert.equal(r.fetchedIn, 'shell');
  assert.ok(r.warnings.some((w) => w.includes('app io.test.app: git: not found')));

  // Every place fails: one error naming each, and no .git left.
  const b = install(f.author, join(f.root, 'b'));
  await assert.rejects(() => checkoutApp(b, m, { fetchVia: [sandbox, { label: 'shell', run: async () => { throw new Error('denied'); } }] }),
    /app io\.test\.app: git: not found; shell: denied/);
  assert.equal(existsSync(join(b, '.git')), false);
  assert.equal((await checkoutApp(install(f.author, join(f.root, 'c')), m)).fetchedIn, 'shell', 'default: the shell');
});

test('checkoutSafety: only a checkout with nothing outside the remote is clean', () => {
  const f = fixture();
  assert.deepEqual(checkoutSafety(f.author), { clean: true, changes: [], unpushed: 0, stashes: 0 });

  writeFileSync(join(f.author, 'index.js'), 'console.log(2)\n');
  writeFileSync(join(f.author, 'new.js'), 'x\n');
  mkdirSync(join(f.author, 'node_modules')); writeFileSync(join(f.author, 'node_modules', 'dep.js'), 'x\n');
  const dirty = checkoutSafety(f.author);
  assert.equal(dirty.clean, false);
  assert.deepEqual(dirty.changes, [' M index.js', '?? new.js'], 'untracked counts, ignored does not');
  assert.match(checkoutRefusal('io.test.app', dirty, 'pass force'),
    /^'io\.test\.app' is a dev checkout with work in no release: 2 changed files \(index\.js, new\.js\)\. Commit and push what belongs in the repository, save the rest elsewhere, or replace it anyway \(pass force\); the old tree, \.git included, is kept in nexus\/trash\.$/);

  git(f.author, 'stash', '-q', '-u');
  assert.deepEqual(checkoutSafety(f.author), { clean: false, changes: [], unpushed: 0, stashes: 1 });
  git(f.author, 'stash', 'pop', '-q');

  git(f.author, 'add', '-A'); git(f.author, 'commit', '-qm', 'two');
  git(f.author, 'branch', 'side');
  assert.deepEqual(checkoutSafety(f.author), { clean: false, changes: [], unpushed: 1, stashes: 0 });
  assert.match(checkoutRefusal('io.test.app', checkoutSafety(f.author), 'x'), /: 1 unpushed commit\./);
  git(f.author, 'push', '-q', 'origin', 'HEAD:main');
  assert.equal(checkoutSafety(f.author).clean, true, 'pushed: nothing is lost');

  const broken = join(f.root, 'broken'); mkdirSync(join(broken, '.git'), { recursive: true });
  assert.deepEqual(checkoutSafety(broken), { clean: false, changes: null, unpushed: null, stashes: null }, 'unreadable is never clean');
  assert.match(checkoutRefusal('a', checkoutSafety(broken), 'x'), /its git state could not be read, unpushed commits unknown/);
});

test('checkoutSafety: node_modules, build output, the release marker and carried-over runtime data are no work', () => {
  const f = fixture();
  const app = join(f.root, 'io.test.app');   // an app dir is named after its app
  execFileSync('git', ['clone', '-q', f.remote, app], { stdio: 'ignore' });
  writeFileSync(join(app, '.git', 'info', 'exclude'), `dist/\n.astro/\n/io.test.app/\n/io.test.app-[0-9]*/\n.sidecars/\n/.data/\n${PUBLISH_MARKER}\n`);
  for (const p of ['node_modules/dep/index.js', 'packages/x/node_modules/dep/index.js', 'dist/a b.js', '.astro/types.d.ts', 'io.test.app/db.sqlite', 'io.test.app-2/db.sqlite', '.sidecars/db/data/f', '.data/f', PUBLISH_MARKER]) {
    mkdirSync(join(app, p, '..'), { recursive: true }); writeFileSync(join(app, p), 'x\n');
  }
  assert.deepEqual(checkoutSafety(app), { clean: true, changes: [], unpushed: 0, stashes: 0 });
  // Ignored file by file instead of as a directory: still build output.
  writeFileSync(join(app, '.git', 'info', 'exclude'), `dist/*\n.astro/*\n/io.test.app*/*\n.sidecars/\n/.data/\n${PUBLISH_MARKER}\n`);
  assert.deepEqual(checkoutSafety(app).changes, []);
});

test('checkoutSafety: work git status does not show by itself is work', () => {
  /** A fresh checkout, changed by `change`: what is reported, never clean. */
  const after = (change) => {
    const f = fixture();
    assert.equal(checkoutSafety(f.author).clean, true);
    change(f.author, f);
    const s = checkoutSafety(f.author);
    assert.equal(s.clean, false);
    return s;
  };
  const ignored = after((d) => { writeFileSync(join(d, '.git', 'info', 'exclude'), '.env\n'); writeFileSync(join(d, '.env'), 'KEY=1\n'); });
  assert.deepEqual(ignored.changes, ['!! .env']);
  assert.match(checkoutRefusal('io.test.app', ignored, 'x'), /: 1 changed file \(\.env \(ignored\)\)\./);
  assert.deepEqual(after((d) => { git(d, 'config', 'status.showUntrackedFiles', 'no'); writeFileSync(join(d, 'new.js'), 'x\n'); }).changes, ['?? new.js']);
  assert.deepEqual(after((d) => { git(d, 'update-index', '--assume-unchanged', 'index.js'); writeFileSync(join(d, 'index.js'), 'edited\n'); }).changes, ['h  index.js']);
  assert.deepEqual(after((d) => { git(d, 'update-index', '--skip-worktree', 'index.js'); writeFileSync(join(d, 'index.js'), 'edited\n'); }).changes, ['S  index.js']);
  const offBranch = (d) => {
    git(d, 'checkout', '-q', '--detach'); git(d, 'commit', '-q', '--allow-empty', '-m', 'tagged'); git(d, 'tag', '-a', 'keep', '-m', 'k'); git(d, 'checkout', '-q', 'main');
  };
  const tagged = after((d) => { git(d, 'tag', 'pushed-commit'); offBranch(d); });
  assert.deepEqual(tagged, { clean: false, changes: [], unpushed: 0, stashes: 0, tags: ['keep'] }, 'a commit only a tag has is named by its tag');
  assert.equal(checkoutRefusal('io.test.app', tagged, 'pass force'), "'io.test.app' is a dev checkout with 1 tag on no branch (keep). "
    + 'If git ls-remote --tags origin lists the same tags, nothing of them is lost: replace it (pass force); the old tree, .git included, is kept in nexus/trash.');
  const both = after((d) => { offBranch(d); writeFileSync(join(d, 'new.js'), 'x'); });
  assert.match(checkoutRefusal('io.test.app', both, 'x'), /in no release: 1 changed file \(new\.js\)\. Commit and push .* It also has 1 tag on no branch \(keep\)\./);

  // Submodules: a commit made inside one shows nowhere in the outer repo once its pointer is put back.
  const addSub = (d, f) => {
    const lib = join(f.root, 'lib.git');
    execFileSync('git', ['clone', '-q', '--bare', f.remote, lib], { stdio: 'ignore' });
    git(d, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', lib, 'lib');
    git(d, 'commit', '-qm', 'lib'); git(d, 'push', '-q', 'origin', 'HEAD:main');
  };
  assert.deepEqual(after((d, f) => {
    addSub(d, f);
    git(join(d, 'lib'), 'checkout', '-q', '-b', 'work'); git(join(d, 'lib'), 'commit', '-q', '--allow-empty', '-m', 'mine'); git(join(d, 'lib'), 'checkout', '-q', 'main');
  }).changes, ['m  lib']);
  assert.deepEqual(after((d, f) => {
    addSub(d, f);
    git(d, 'rm', '-q', 'lib'); git(d, 'commit', '-qm', 'no lib'); git(d, 'push', '-q', 'origin', 'HEAD:main');
  }).changes, ['m  .git/modules'], 'a removed submodule keeps its commits in .git/modules');

  // A directory git cannot read is left out of its answer (root reads everything).
  if (process.getuid() !== 0) assert.equal(after((d) => { mkdirSync(join(d, 'locked')); writeFileSync(join(d, 'locked', 'f'), 'x'); fs.chmodSync(join(d, 'locked'), 0); }).changes, null);

  // core.worktree names another tree: the answer is about this one all the same.
  assert.deepEqual(after((d, f) => {
    const other = join(f.root, 'other'); execFileSync('git', ['clone', '-q', f.remote, other], { stdio: 'ignore' });
    git(d, 'config', 'core.worktree', other); writeFileSync(join(d, 'index.js'), 'edited\n');
  }).changes, [' M index.js']);
  // A broken .git makes git answer for the repo around it.
  const f = fixture();
  const inner = join(f.author, 'node_modules', 'io.test.app'); mkdirSync(join(inner, '.git'), { recursive: true });
  // A ref that is none: what it held is unknown.
  assert.deepEqual(after((d) => writeFileSync(join(d, '.git', 'refs', 'heads', 'odd'), 'not a hash\n')).unpushed, null);
  // Packed refs and a tag of a tag count as well.
  assert.deepEqual(after((d) => { offBranch(d); git(d, 'tag', '-a', 'again', 'keep', '-m', 'x'); git(d, 'pack-refs', '--all'); }).tags.sort(), ['again', 'keep']);
  assert.deepEqual(checkoutSafety(inner), { clean: false, changes: null, unpushed: null, stashes: null });
});

test('checkoutSafety: nothing the tree names is started, before the owner approves the replacement, whoever owns the tree', async () => {
  const clean = { clean: true, changes: [], unpushed: 0, stashes: 0 };
  for (const owner of ['author', 'root']) {
    const f = fixture();
    const planted = plantPrograms(f.author);
    if (owner === 'author') toAuthor(f.root, f.author);
    const safety = () => (owner === 'root' ? asRootOwned(f.author, () => checkoutSafety(f.author)) : checkoutSafety(f.author));
    planted.reset();
    assert.deepEqual(await safety(), clean, `${owner}: read like any other, not refused`);
    writeFileSync(join(f.author, 'index.js'), 'console.log(3)\n');
    assert.deepEqual((await safety()).changes, [' M index.js']);
    assert.deepEqual(planted.ran(), [], owner);
    execFileSync('git', ['-C', f.author, 'status'], { ...authorGitOptions(f.author), stdio: 'pipe' });
    assert.ok(planted.ran().length, 'the programs were there to run');
  }
});

test('git in an app\'s tree gets a small environment: no key or token of the shell, but the proxy, CA and mirror settings', async () => {
  const f = fixture();
  const m = manifestOf({ repository: { url: f.url } });
  toAuthor(f.root, f.author);
  writeFileSync(join(f.author, 'index.js'), 'console.log(2)\n');
  for (const [name, step] of Object.entries({
    checkoutSafety: () => checkoutSafety(f.author),
    readAppSource: () => readAppSource(f.author, m),
    checkoutStatus: () => checkoutApp(f.author, m),
    publishFileList: () => publishFileList(f.author, { appId: 'io.test.app' }),
    trackedRuntimeData: () => trackedRuntimeData(f.author, 'io.test.app'),
    'a new checkout, its fetch included': () => checkoutApp(install(f.author, join(f.root, 'new')), m),
  })) assert.deepEqual(envFaults((await withGitShim(step)).calls), [], name);
  // What a push sends is read with the author's own git, by the CLI: the one call that runs their programs.
  const own = fixture();
  const seen = join(own.root, 'hook-env');
  git(own.author, 'config', 'core.fsmonitor', `env > ${seen}; false`);
  assert.deepEqual(envFaults((await withGitShim(() => trackedRuntimeData(own.author, 'io.test.app', { pushing: ['main'] }))).calls), []);
  if (existsSync(seen)) assert.doesNotMatch(readFileSync(seen, 'utf-8'), /dummy-/);
});

/** Run `fn` as a root shell in which root also owns the tree `dir` (a Terminal without a Linux identity writes such trees). */
async function asRootOwned(dir, fn) {
  const { statSync } = fs;
  const own = process.getuid;
  fs.statSync = (p, ...a) => { const st = statSync(p, ...a); return p === dir ? Object.assign(st, { uid: 0, gid: 0 }) : st; };
  syncBuiltinESMExports();
  process.getuid = () => 0;
  try { return await fn(); } finally { fs.statSync = statSync; syncBuiltinESMExports(); process.getuid = own; }
}

/** App trees whose published file list depends on git, each with what git ships of it. */
function publishTrees() {
  const put = (dir, files) => { for (const [f, text] of Object.entries(files)) { mkdirSync(join(dir, f, '..'), { recursive: true }); writeFileSync(join(dir, f), text); } };
  const tops = [];
  const tree = (files, tracked = true) => {
    const dir = mkdtempSync(join(tmpdir(), 'aura-list-'));
    tops.push(dir);
    git(dir, 'init', '-q', '-b', 'main');
    put(dir, files);
    if (tracked) { git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'one'); }
    return dir;
  };
  const out = {};
  out['.gitignore, nested too'] = [tree({ '.gitignore': '*.log\n/tmp/\n', 'a.js': '1', 'x.log': '1', 'tmp/y': '1', 'sub/.gitignore': '*.gen\n!keep.log\n', 'sub/b.gen': '1', 'sub/keep.log': '1', 'sub/c.js': '1' }),
    ['.gitignore', 'a.js', 'sub/.gitignore', 'sub/c.js', 'sub/keep.log']];
  const excluded = tree({ 'a.js': '1' });
  writeFileSync(join(excluded, '.git', 'info', 'exclude'), 'private.txt\n');
  writeFileSync(join(excluded, 'my-ignores'), '*.mine\n');
  git(excluded, 'config', 'core.excludesFile', join(excluded, 'my-ignores'));
  put(excluded, { 'private.txt': '1', 'b.mine': '1', 'new.js': '1' });
  out['info/exclude and core.excludesFile'] = [excluded, ['a.js', 'my-ignores', 'new.js']];
  const forced = tree({ '.gitignore': '*.gen\n', 'b.gen': '1' });
  put(forced, { 'kept.gen': '1' });
  git(forced, 'add', '-f', 'kept.gen');
  out['tracked but ignored'] = [forced, ['.gitignore', 'kept.gen']];
  const names = ['a b.js', 'ä.js', '"q".js', '-dash', 'tab\there', 'new\nline', 'back\\slash', '日本.txt', '*.js'];
  out['special names'] = [tree(Object.fromEntries(names.map((n) => [n, '1']))), names];
  const sub = tree({ 'a.js': '1' });
  const lib = tree({ 'lib.js': '1' });
  git(sub, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', lib, 'vendor');
  git(sub, 'commit', '-qm', 'sub');
  put(sub, { 'nested/x.js': '1' });
  git(join(sub, 'nested'), 'init', '-q'); git(join(sub, 'nested'), 'add', '-A'); git(join(sub, 'nested'), 'commit', '-qm', 'n');
  out['a submodule and a repository inside'] = [sub, ['.gitmodules', 'a.js']];
  out['the submodule itself (.git is a file)'] = [join(sub, 'vendor'), ['lib.js']];
  out['no commit yet'] = [tree({ '.gitignore': '*.log\n', 'a.js': '1', 'x.log': '1' }, false), ['.gitignore', 'a.js']];
  const main = tree({ '.gitignore': '*.log\n', 'a.js': '1' });
  writeFileSync(join(main, '.git', 'info', 'exclude'), 'private.txt\n');
  const linked = `${main}-linked`;
  tops.push(linked);
  git(main, 'worktree', 'add', '-q', '-b', 'topic#1', linked);
  put(linked, { 'x.log': '1', 'private.txt': '1', 'topic.js': '1' });
  git(linked, 'add', 'topic.js');
  out['a worktree (.git is a file)'] = [linked, ['.gitignore', 'a.js', 'topic.js']];
  const mono = tree({ '.gitignore': '*.log\n', 'other/z.js': '1', 'apps/one/a.js': '1', 'apps/one/x.log': '1' });
  out['an app inside a larger repository'] = [join(mono, 'apps', 'one'), ['a.js']];
  const split = tree({ 'a.js': '1' });
  put(split, { '.gitignore': 'b.js\n', 'b.js': '1' });
  git(split, 'update-index', '--split-index');
  git(split, 'add', '-f', 'b.js');
  out['a split index'] = [split, ['.gitignore', 'a.js', 'b.js']];
  const packed = tree({ 'a.js': '1' });
  git(packed, 'gc', '-q');
  out['packed refs and objects'] = [packed, ['a.js']];
  const plain = mkdtempSync(join(tmpdir(), 'aura-list-'));
  tops.push(plain);
  put(plain, { 'a.js': '1', 'x.log': '1', '.gitignore': '*.log\n' });
  out['no repository'] = [plain, ['.gitignore', 'a.js', 'x.log']];
  return { trees: Object.entries(out), tops };
}

/** What the author's own git says of a tree: the files it would publish, and its source. */
function plainGit(dir) {
  const run = (...args) => {
    try { return execFileSync('git', args, { ...authorGitOptions(dir), stdio: 'pipe' }).toString(); } catch { return null; }
  };
  const line = (...args) => run(...args)?.trim() || undefined;
  const source = { repository: line('remote', 'get-url', 'origin'), branch: line('symbolic-ref', '--short', '-q', 'HEAD'), commit: line('rev-parse', '-q', '--verify', 'HEAD') };
  if (source.commit && line('status', '--porcelain', '--', '.')) source.dirty = true;
  return {
    files: run('ls-files', '-z', '--cached', '--others', '--exclude-standard')?.split('\0').filter((f) => f && fs.lstatSync(join(dir, f)).isFile()).sort(),
    source: Object.fromEntries(Object.entries(source).filter(([, v]) => v !== undefined)),
  };
}

test('publish: a tree ships the same files, with the same source, as git itself says, whoever owns it', async () => {
  const { trees, tops } = publishTrees();
  const read = (dir) => ({
    list: publishFileList(dir, { appId: 'io.test.app' }), tracked: trackedRuntimeData(dir, 'io.test.app'), source: readAppSource(dir, manifestOf()),
  });
  const viewed = new Map();
  for (const [name, [dir]] of trees) viewed.set(name, await asRootOwned(dir, () => read(dir)));
  toAuthor(tmpdir(), ...tops);
  for (const [name, [dir, want]] of trees) {
    const plain = plainGit(dir);
    if (name !== 'no repository') assert.deepEqual(plain.files, [...want].sort(), name);
    const own = read(dir);
    assert.deepEqual([own.list.files, own.source], [[...want].sort(), plain.source], name);
    assert.deepEqual(viewed.get(name), own, `${name}: root-owned`);
  }
});

test('publish: what is changed is what git says, but for a clean filter of the tree\'s own config', async () => {
  const later = (file) => utimesSync(file, new Date(), new Date(Date.now() + 5000));
  /** `make` twice, once the author's own and once root's: whether each is dirty, for git and for a publish, now and after each change. */
  const both = async (make, ...changes) => {
    const [theirs, roots] = [fixture(), fixture()];
    for (const f of [theirs, roots]) make(f.author);
    toAuthor(theirs.root, theirs.author);
    const dirty = (dir) => !!readAppSource(dir, manifestOf()).dirty;
    const out = [];
    for (const change of [() => {}, ...changes]) {
      change(theirs.author); change(roots.author);
      out.push([!!plainGit(theirs.author).source.dirty, dirty(theirs.author), await asRootOwned(roots.author, () => dirty(roots.author))]);
    }
    const files = (dir) => publishFileList(dir, { appId: 'io.test.app' }).files;
    assert.deepEqual(await asRootOwned(roots.author, () => files(roots.author)), files(theirs.author), 'the files that ship are the same');
    return out;
  };
  // autocrlf and fileMode are values: they count on both sides.
  assert.deepEqual(await both((dir) => {
    git(dir, 'config', 'core.autocrlf', 'true');
    git(dir, 'config', 'core.fileMode', 'false');
    writeFileSync(join(dir, 'index.js'), 'console.log(1)\r\n');
    git(dir, 'add', 'index.js');
  }, (dir) => { chmodSync(join(dir, 'index.js'), 0o755); later(join(dir, 'index.js')); }, (dir) => writeFileSync(join(dir, 'index.js'), 'console.log(2)\r\n')),
  [[false, false, false], [false, false, false], [true, true, true]]);

  // A clean filter is a program (Git LFS is one): AuraOS does not run it, so a file it changes counts as changed once git compares it.
  assert.deepEqual(await both((dir) => {
    git(dir, 'config', 'filter.up.clean', 'tr a-z A-Z');
    writeFileSync(join(dir, '.gitattributes'), 'big.txt filter=up\n');
    writeFileSync(join(dir, 'big.txt'), 'big\n');
    utimesSync(join(dir, 'big.txt'), 1e9, 1e9);
    git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'filtered');
  }, (dir) => later(join(dir, 'big.txt'))), [[false, false, false], [false, true, true]], 'the one difference: a touched file with a filter');
});

test('a root shell starts no program of a root-owned tree: publish, its checks and the state of a checkout', async () => {
  const f = fixture();
  mkdirSync(join(f.author, 'conf'));
  writeFileSync(join(f.author, 'conf', 'a.json'), '{}\n');
  git(f.author, 'add', '-A'); git(f.author, 'commit', '-qm', 'conf');
  const lib = fixture().author;
  git(f.author, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', lib, 'vendor');
  git(f.author, 'commit', '-qm', 'sub');
  const linked = join(f.root, 'linked');
  git(f.author, 'worktree', 'add', '-q', '-b', 'topic', linked);
  // The submodule's git dir is elsewhere (.git is a file): put it in place, so it is planted like any other.
  const vendor = join(f.author, 'vendor');
  rmSync(join(vendor, '.git'));
  renameSync(join(f.author, '.git', 'modules', 'vendor'), join(vendor, '.git'));
  git(f.author, '-C', '.git', 'config', 'x.y', 'z');
  execFileSync('git', ['config', '--file', join(vendor, '.git', 'config'), '--unset', 'core.worktree']);
  const planted = [plantPrograms(f.author), plantPrograms(vendor)];
  const m = manifestOf();
  for (const dir of [f.author, linked]) {
    const steps = {
      publishFileList: () => publishFileList(dir, { appId: 'io.test.app' }),
      trackedRuntimeData: () => trackedRuntimeData(dir, 'io.test.app'),
      readAppSource: () => readAppSource(dir, m),
      ...(dir === f.author ? { 'the state of a checkout': () => checkoutApp(dir, m) } : {}),
    };
    for (const [name, step] of Object.entries(steps)) {
      // The same length as committed, so git has to compare the content.
      writeFileSync(join(dir, 'index.js'), 'console.log(8)\n');
      if (dir === f.author) writeFileSync(join(vendor, 'index.js'), 'console.log(8)\n');
      planted.forEach((p) => p.reset());
      const { result, calls } = await withGitShim(() => asRootOwned(dir, step));
      assert.deepEqual(planted.map((p) => p.ran()), [[], []], `${name} in ${dir}`);
      assert.deepEqual(envFaults(calls), [], name);
      if (name === 'readAppSource') assert.deepEqual([result.repository, result.dirty, result.branch], [f.remote, true, dir === linked ? 'topic' : 'main']);
      // The programs are there to run: plain git starts them.
      git(dir, 'status');
      assert.ok(planted[0].ran().length, `${name}: planted`);
      if (name.startsWith('the state')) assert.deepEqual([result.created, result.repository, result.branch, result.changes], [false, f.remote, 'main', [' M index.js']]);
    }
  }
});

test('a whole publish from a root-owned tree: the release holds the listed files and their source, and nothing of the tree ran', async () => {
  const f = fixture();
  const manifest = { id: 'io.test.app', name: 'App', version: '1.2.0', originId: '00000000-0000-4000-8000-000000000001' };
  writeFileSync(join(f.author, 'app.manifest.json'), JSON.stringify(manifest));
  git(f.author, 'commit', '-qam', 'origin id');
  const head = git(f.author, 'rev-parse', 'HEAD');
  mkdirSync(join(f.author, 'node_modules')); writeFileSync(join(f.author, 'node_modules', 'x.js'), '1');
  git(f.author, 'config', 'remote.origin.url', 'https://git.test/o/release.git');
  // The author's origin is an https address; the shell's own git config takes it to a local repository here.
  const released = join(f.root, 'release.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', released]);
  const config = join(f.root, 'gitconfig');
  writeFileSync(config, `[url "file://${released}"]\n\tinsteadOf = https://git.test/o/release.git\n[user]\n\tname = t\n\temail = t@t\n`);
  const planted = plantPrograms(f.author);
  writeFileSync(join(f.author, 'index.js'), 'console.log(8)\n');
  planted.reset();
  const before = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = config;
  try {
    const r = await asRootOwned(f.author, () => publishGit({ appPath: f.author, dataDir: join(f.root, 'data') }));
    assert.equal(r.repoUrl, 'https://git.test/o/release.git');
  } finally { if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = before; }
  assert.deepEqual(planted.ran(), []);
  assert.deepEqual(git(released, 'ls-tree', '-r', '--name-only', 'v1.2.0').split('\n'), ['.gitignore', PUBLISH_MARKER, 'app.manifest.json', 'index.js']);
  assert.equal(git(released, 'show', 'v1.2.0:index.js'), 'console.log(8)');
  assert.deepEqual(JSON.parse(git(released, 'show', `v1.2.0:${PUBLISH_MARKER}`)).source, { repository: 'https://git.test/o/release.git', branch: 'main', commit: head, dirty: true });
});

test('a root-owned tree whose repository cannot be read is refused, never taken as clean', async () => {
  const f = fixture();
  writeFileSync(join(f.author, '.git', 'index'), 'not an index');
  await asRootOwned(f.author, () => assert.throws(() => trackedRuntimeData(f.author, 'io.test.app'), /git could not read its tracked files/));
  // A layout only git's own search would accept must not fall back to plain git.
  rmSync(join(f.author, '.git', 'HEAD'));
  const { calls } = await withGitShim(() => asRootOwned(f.author, () => assert.throws(() => trackedRuntimeData(f.author, 'io.test.app'), /unchecked|could not read/)));
  assert.ok(calls.every((c) => c.GIT_DIR), 'every call names its repository');
});

test('a repository address that is an option or a remote helper is refused, from a manifest, a release and an origin', async () => {
  const f = fixture();
  const ran = join(f.root, 'ran');
  // A program whose name looks like user@host: `ext::` runs it.
  const program = join(f.root, 'p@x:');
  writeFileSync(program, `#!/bin/sh\ntouch ${ran}\n`, { mode: 0o755 });
  const dir = install(f.author, f.root);
  for (const url of [`ext::${program}`, 'ext::sh@x:', 'foo://x/y', 'ssh://-oProxyCommand=x/y', 'https://h/a b', '-u@h:x']) {
    await assert.rejects(() => checkoutApp(dir, manifestOf({ repository: { url } })), /not a repository address|could not fetch/, url);
    assert.equal(existsSync(ran), false, url);
    assert.equal(existsSync(join(dir, '.git')), false);
  }
  writeFileSync(join(f.author, 'app.manifest.json'), JSON.stringify({ id: 'io.test.app', name: 'App', version: '1.2.0', originId: '00000000-0000-4000-8000-000000000001' }));
  for (const url of [`git@${'\n'}--upload-pack=x`, 'git@h', 'git@-oProxyCommand=x:y', 'https://h/a b']) {
    git(f.author, 'config', 'remote.origin.url', url);
    for (const run of [(fn) => fn(), (fn) => asRootOwned(f.author, fn)]) {
      const { calls } = await withGitShim(() => run(() => assert.rejects(() => publishGit({ appPath: f.author, dataDir: join(f.root, 'data') }), /not a repository address/)));
      assert.ok(calls.length);
    }
  }
});

test('a new checkout: what the app leaves while it fetches starts no program in the shell, and only its objects are taken', async () => {
  const f = fixture();
  git(f.author, 'tag', 'v1.2.0'); git(f.author, 'push', '-q', 'origin', 'v1.2.0');
  // The fetched repository is a local one with a config of its own: it must not start anything either.
  const served = plantPrograms(f.remote);
  git(f.remote, 'config', 'uploadpack.packObjectsHook', git(f.remote, 'config', 'core.fsmonitor'));
  served.reset();
  const m = manifestOf({ repository: { url: f.url } });
  const inside = (dir, after) => ({
    label: 'app io.test.app',
    run: async (args) => {
      const out = execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
      after(args);
      return out;
    },
  });
  for (const where of ['app', 'shell']) {
    const dir = install(f.author, join(f.root, where));
    writeFileSync(join(dir, 'index.js'), 'console.log(8)\n');
    writeFileSync(join(dir, '.gitattributes'), '* filter=p diff=p\n');
    let planted;
    const plant = () => {
      const repo = ['.git', '.aura-checkout.git'].map((n) => join(dir, n)).find((d) => existsSync(d));
      if (!repo || planted) return;
      planted = plantPrograms(repo.endsWith('checkout.git') ? repo : dir);
      planted.reset();
    };
    const place = inside(dir, (args) => { if (args.includes('fetch')) plant(); });
    const r = await asRootOwned(dir, () => checkoutApp(dir, m, where === 'app' ? { fetchVia: [place] } : {}));
    assert.equal(r.created, true);
    assert.equal(r.fetchedIn, where === 'app' ? 'app io.test.app' : 'shell');
    assert.deepEqual(r.changes, [' M index.js', '?? .gitattributes']);
    assert.equal(r.target.how, 'version-tag');
    assert.deepEqual([planted?.ran() ?? [], served.ran()], [[], []]);
    // The checkout is an ordinary one: its config is the shell's, and git works in it.
    assert.doesNotMatch(readFileSync(join(dir, '.git', 'config'), 'utf-8'), /planted|worktree|filter/);
    assert.equal(git(dir, 'status', '--porcelain'), 'M index.js\n?? .gitattributes');
    assert.equal(git(dir, 'rev-parse', '--abbrev-ref', '@{u}'), 'origin/main');
    git(dir, 'fetch', '-q', 'origin');
    assert.deepEqual(readdirSync(join(dir, '..')), ['io.test.app'], 'no temporary dir is left');
    assert.equal(existsSync(join(dir, '.aura-checkout.git')), false);
  }

  // What the app leaves is input: a link in place of the bundle is not followed, one without end is not copied.
  for (const [name, tamper, why] of [
    ['link', (b, dir) => { renameSync(b, join(dir, 'elsewhere')); symlinkSync(join(dir, 'elsewhere'), b); }, /could not fetch/],
    ['huge', (b) => fs.truncateSync(b, 2 ** 31 + 1), /larger than 2 GiB/],
  ]) {
    const dir = install(f.author, join(f.root, name));
    const place = inside(dir, (args) => { if (args.includes('bundle')) tamper(join(dir, '.aura-checkout.git', 'checkout.bundle'), dir); });
    await assert.rejects(() => checkoutApp(dir, m, { fetchVia: [place] }), why);
    assert.equal(existsSync(join(dir, '.git')), false);
  }
});

test('what is removed from an app\'s directory is removed there only, whatever the app exchanges meanwhile', async () => {
  const f = fixture();
  const m = manifestOf({ repository: { url: f.url } });
  const place = (dir) => ({ label: 'app', run: async (args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' }) });
  for (const owned of [false, true]) {
    const dir = install(f.author, join(f.root, String(owned)));
    if (owned) toAuthor(f.root, dir);
    const race = await exchangeDuringRemoval(dir, '.aura-checkout.git');
    // The checkout itself may fail over it.
    await checkoutApp(dir, m, { fetchVia: [place(dir)] }).catch(() => undefined);
    assert.equal(await race.lost(), 0, 'nothing elsewhere is gone');
  }
  // Files of another user than the directory's owner go too.
  const dir = install(f.author, join(f.root, 'mixed'));
  toAuthor(f.root, dir);
  mkdirSync(join(dir, 'gone', 'deep'), { recursive: true });
  writeFileSync(join(dir, 'gone', 'deep', 'x'), '');
  removeTree(join(dir, 'gone'));
  removeTree(join(dir, 'gone'));
  assert.equal(existsSync(join(dir, 'gone')), false);
  // An uninstall that purges: the same.
  const apps = join(f.root, 'purge');
  mkdirSync(apps);
  const race = await exchangeDuringRemoval(apps, 'io.test.app');
  try { removeContained(apps, 'io.test.app'); } catch { /* the app is in the way */ }
  assert.equal(await race.lost(), 0);
  // An App Home: mounted into the sandboxes.
  const homes = join(f.root, APP_HOMES_SUBPATH, 'i', 'users');
  mkdirSync(homes, { recursive: true });
  const home = await exchangeDuringRemoval(homes, 'u');
  try { resetAppHome(f.root, join(homes, 'u')); } catch { /* the app is in the way */ }
  assert.equal(await home.lost(), 0, 'an App Home');
});

test('what is removed with a shared volume is removed there only, whatever an app that has it mounted exchanges meanwhile', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aura-vol-'));
  const volumes = new VolumeStore(root);
  mkdirSync(volumes.volumesDir, { recursive: true });
  await kvServer.start({ dataDir: join(root, 'kv') });
  try {
    const kv = defaultKv();
    await kv.set('context:volumes', 'v', { mountPath: '/shared/v', mode: 'rw', createdAt: 1 });
    await kv.close();
    const volume = await exchangeDuringRemoval(volumes.volumesDir, 'v');
    assert.equal(await volumes.remove('v'), true);
    assert.equal(await volume.lost(), 0, 'a shared volume');
  } finally { await kvServer.stop(); }
});

test('git reads: an include in the author\'s config changes nothing, and a fifo where git opens a file does not hold the shell', () => {
  const f = fixture();
  const config = join(f.author, '.git', 'config');
  const own = readFileSync(config, 'utf-8');
  fs.appendFileSync(config, '[include]\n\tpath = more\n');
  assert.equal(readAppSource(f.author, manifestOf()).repository, f.remote, 'the values are still read');
  writeFileSync(config, own);
  assert.equal(checkoutSafety(f.author).clean, true);
  const objects = join(f.author, '.git', 'objects');
  const other = join(f.root, 'other-objects');
  mkdirSync(join(other, 'info'), { recursive: true });
  const cases = {
    '.gitattributes': [() => execFileSync('mkfifo', [join(f.author, '.gitattributes')]), join(f.author, '.gitattributes')],
    '.gitignore below': [() => { mkdirSync(join(f.author, 'sub')); execFileSync('mkfifo', [join(f.author, 'sub', '.gitignore')]); }, join(f.author, 'sub')],
    'commit-graph': [() => execFileSync('mkfifo', [join(objects, 'info', 'commit-graph')]), join(objects, 'info', 'commit-graph')],
    'a pack index of an alternate': [() => {
      mkdirSync(join(other, 'pack')); execFileSync('mkfifo', [join(other, 'pack', `pack-${'a'.repeat(40)}.idx`)]); writeFileSync(join(objects, 'info', 'alternates'), `${other}\n`);
    }, join(objects, 'info', 'alternates')],
    'a very long list of alternates': [() => writeFileSync(join(objects, 'info', 'alternates'), Array.from({ length: 100_000 }, (_, i) => `/none/${i}\n`).join('')), join(objects, 'info', 'alternates')],
  };
  for (const [what, [plant, undo]] of Object.entries(cases)) {
    plant();
    const started = Date.now();
    assert.equal(checkoutSafety(f.author).clean, false, `${what}: what cannot be read is not clean`);
    assert.ok(Date.now() - started < 5_000, `${what}: ${Date.now() - started} ms`);
    rmSync(undo, { recursive: true });
  }
  assert.equal(checkoutSafety(f.author).clean, true);
  // The author's list of ignored files, anywhere: only a file is one.
  execFileSync('mkfifo', [join(f.root, 'excludes')]);
  git(f.author, 'config', 'core.excludesfile', join(f.root, 'excludes'));
  const started = Date.now();
  assert.equal(checkoutSafety(f.author).clean, true);
  assert.ok(Date.now() - started < 5_000);
});

test('the manifest of an app is a file: a fifo or a link to another file is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aura-manifest-'));
  const file = join(dir, 'app.manifest.json');
  const other = join(dir, 'other.json');
  const text = '{\n  "id": "io.test.app",\n  "name": "App",\n  "version": "1.0.0"\n}\n';
  writeFileSync(other, text);
  symlinkSync(other, file);
  assert.throws(() => setOriginIdInFile(file, { mode: 'assign' }), /ELOOP/);
  assert.equal(readFileSync(other, 'utf-8'), text, 'the other file is as it was');
  rmSync(file);
  execFileSync('mkfifo', [file]);
  // In a process of its own: without the check it would not come back.
  const script = `import { validateStagedDir } from ${JSON.stringify(new URL('../dist/index.js', import.meta.url).href)};
    try { validateStagedDir(${JSON.stringify(dir)}); } catch (e) { console.log(e.message); }`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { timeout: 20_000, encoding: 'utf-8' });
  assert.match(r.stdout, /app\.manifest\.json is not a file/);
});

test('a new checkout of an author\'s app is the author\'s: its .git has their uid and their git works in it', async () => {
  const f = fixture();
  const m = manifestOf({ repository: { url: f.url } });
  const dir = install(f.author, f.root);
  toAuthor(f.root, dir);
  chmodSync(join(dir, '..'), 0o755);
  writeFileSync(join(dir, 'index.js'), 'console.log(8)\n');
  const r = await checkoutApp(dir, m);
  assert.deepEqual([r.created, r.changes], [true, [' M index.js']]);
  const { uid } = fs.statSync(dir);
  assert.equal(uid, process.getuid() || 4321);
  for (const p of ['.git', '.git/config', '.git/HEAD', '.git/index', '.git/refs/heads/main']) assert.equal(fs.statSync(join(dir, p)).uid, uid, p);
  const own = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { ...authorGitOptions(dir), stdio: 'pipe' }).toString();
  assert.equal(own('status', '--porcelain'), ' M index.js\n');
  own('commit', '-qam', 'mine');
  // Reported on again, as the author: nothing of it is refused as another user's.
  const again = await checkoutApp(dir, m);
  assert.deepEqual([again.created, again.repository, again.branch, again.changes], [false, f.url, 'main', []]);
});

test('a new checkout does not look into a repository the app has where the source has a submodule', async () => {
  const f = fixture();
  const lib = fixture().author;
  git(f.author, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', lib, 'vendor');
  git(f.author, 'commit', '-qm', 'sub'); git(f.author, 'push', '-q', 'origin', 'HEAD:main');
  const dir = install(f.author, f.root);
  rmSync(join(dir, 'vendor'), { recursive: true, force: true });
  execFileSync('git', ['clone', '-q', lib, join(dir, 'vendor')], { stdio: 'pipe' });
  const planted = plantPrograms(join(dir, 'vendor'));
  writeFileSync(join(dir, 'vendor', 'index.js'), 'console.log(8)\n');
  planted.reset();
  await asRootOwned(dir, () => checkoutApp(dir, manifestOf({ repository: { url: f.url } })));
  assert.deepEqual(planted.ran(), []);
});

test('the digest an approval binds covers links, the executable bit and a repository below the top', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aura-digest-'));
  writeFileSync(join(dir, 'a.sh'), 'x');
  symlinkSync('a.sh', join(dir, 'l'));
  const seen = new Set([treeDigest(dir)]);
  rmSync(join(dir, 'l')); symlinkSync('/etc/passwd', join(dir, 'l'));
  seen.add(treeDigest(dir));
  chmodSync(join(dir, 'a.sh'), 0o755);
  seen.add(treeDigest(dir));
  mkdirSync(join(dir, 'sub', '.git'), { recursive: true }); writeFileSync(join(dir, 'sub', '.git', 'x'), 'x');
  seen.add(treeDigest(dir));
  assert.equal(seen.size, 4);
  mkdirSync(join(dir, '.git')); writeFileSync(join(dir, '.git', 'x'), 'x');
  assert.ok(seen.has(treeDigest(dir)), 'its own .git, which is not installed, does not count');
});

test('a failed checkout leaves no .git behind', async () => {
  const f = fixture();
  const dir = install(f.author, f.root);
  await assert.rejects(() => checkoutApp(dir, manifestOf()), /does not say where its source lives/);
  await assert.rejects(() => checkoutApp(dir, manifestOf({ repository: { url: `file://${f.root}/missing.git` } })), /could not fetch/);
  assert.equal(existsSync(join(dir, '.git')), false);
  await assert.rejects(() => checkoutApp(dir, manifestOf({ repository: { url: f.url } }), { ref: 'nope' }), /'nope' is not a commit/);
  assert.equal(existsSync(join(dir, '.git')), false);
  assert.equal(readPublishMarker(dir), null);
});

test('a repo that needs a login fails fast, without prompting or blocking the event loop', async () => {
  // A git host that answers every request with 401, like a private GitLab repo
  // fetched without credentials. Git would ask for a username; it must not.
  const server = createServer((_req, res) => {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git"' }).end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/o/private.git`;
  const f = fixture();
  const dir = install(f.author, f.root);
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 5);
  const started = Date.now();
  try {
    await assert.rejects(() => checkoutApp(dir, manifestOf({ repository: { url } })), /could not fetch .*(Username|credential|terminal prompts disabled)/i);
  } finally {
    clearInterval(timer);
    server.close();
  }
  assert.ok(Date.now() - started < 10_000, 'failed at once, not after the fetch timeout');
  assert.ok(ticks > 0, 'the event loop kept running during the fetch');
  assert.equal(existsSync(join(dir, '.git')), false);
});
