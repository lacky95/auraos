// App source: where an app is developed, and `aura dev checkout`. Run via:
//   pnpm --filter @aura/core build
//   node --test packages/core/test/app-source.test.mjs
//
// Bundles never ship .git. A release records its source repo + commit
// (.nexus-published.json, OCI source/revision annotations), and checkoutApp
// turns an installed copy into a git checkout of it without touching a file.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { join } from 'node:path';

import {
  buildPublishMarker, checkoutApp, checkoutRefusal, checkoutSafety as rawCheckoutSafety, cloneUrl, isDevCheckout, readAppSource, readPublishMarker,
  resolveAppRepository, shellFetchPlace, stampManifest, PUBLISH_MARKER,
} from '../dist/nexus/AppSource.js';
import { AppManifestSchema } from '../dist/types/manifest.js';
import { buildStoreAnnotations, parseStoreAnnotations } from '../dist/nexus/ociMetadata.js';
import { authorGitOptions, publishFileList, trackedRuntimeData } from '../dist/nexus/PublishFiles.js';
import { envFaults, withGitShim } from './git-shim-helper.mjs';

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
  const sandbox = { label: 'app io.test.app', run: async (args) => { calls.push(args); throw Object.assign(new Error('x'), { stderr: 'git: not found' }); } };

  const dir = install(f.author, join(f.root, 'a'));
  const r = await checkoutApp(dir, m, { fetchVia: [sandbox, shellFetchPlace(dir)] });
  assert.deepEqual(calls, [['fetch', '--tags', 'origin']], 'git args only — the place runs them in the app dir');
  assert.equal(r.fetchedIn, 'shell');
  assert.ok(r.warnings.some((w) => w.includes('app io.test.app: git: not found')));

  // Every place fails: one error naming each, and no .git left.
  const b = install(f.author, join(f.root, 'b'));
  await assert.rejects(() => checkoutApp(b, m, { fetchVia: [sandbox, { label: 'shell', run: async () => { throw new Error('denied'); } }] }),
    /app io\.test\.app: git: not found; shell: denied/);
  assert.equal(existsSync(join(b, '.git')), false);
  assert.equal((await checkoutApp(install(f.author, join(f.root, 'c')), m)).fetchedIn, 'shell', 'default: the shell');
});

/** Run `fn` with the shell's uid as given (the suite itself may run as root, over trees root owns). */
function asUid(uid, fn) {
  const own = process.getuid;
  process.getuid = () => uid;
  try { return fn(); } finally { process.getuid = own; }
}
/** checkoutSafety for a shell that is not root: git runs as this process. */
const checkoutSafety = (dir) => asUid(1000, () => rawCheckoutSafety(dir));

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

  // Not this tree's state: core.worktree names another one, or a broken .git makes git answer for the repo around it.
  assert.equal(after((d, f) => {
    const other = join(f.root, 'other'); execFileSync('git', ['clone', '-q', f.remote, other], { stdio: 'ignore' });
    git(d, 'config', 'core.worktree', other); writeFileSync(join(d, 'index.js'), 'edited\n');
  }).changes, null);
  const f = fixture();
  const inner = join(f.author, 'node_modules', 'io.test.app'); mkdirSync(join(inner, '.git'), { recursive: true });
  assert.deepEqual(checkoutSafety(inner), { clean: false, changes: null, unpushed: null, stashes: null });
});

test('checkoutSafety: a root shell runs no git on a root-owned tree, and says why; another owner\'s tree is read as that owner', () => {
  const f = fixture();
  // A command in the tree's own config: git runs it to compare a changed file.
  const probe = join(f.root, 'ran');
  const filter = join(f.root, 'clean.sh');
  writeFileSync(filter, `#!/bin/sh\ntouch ${probe}\ncat\n`, { mode: 0o755 });
  git(f.author, 'config', 'filter.p.clean', filter);
  writeFileSync(join(f.author, '.git', 'info', 'attributes'), '*.js filter=p\n');
  writeFileSync(join(f.author, 'index.js'), 'console.log(3)\n');
  assert.equal(checkoutSafety(f.author).clean, false);
  assert.equal(existsSync(probe), true, 'the probe works');
  rmSync(probe);

  const { statSync } = fs;
  const owned = (uid, fn) => {
    fs.statSync = (p, ...a) => (p === f.author ? { uid, gid: uid } : statSync(p, ...a));
    syncBuiltinESMExports();
    try { return asUid(0, fn); } finally { fs.statSync = statSync; syncBuiltinESMExports(); }
  };
  const s = owned(0, () => rawCheckoutSafety(f.author));
  assert.deepEqual([s.clean, s.changes, s.unpushed, s.stashes], [false, null, null, null]);
  assert.equal(existsSync(probe), false, 'nothing of the tree ran as root');
  assert.match(checkoutRefusal('io.test.app', s, 'pass force'), /work in no release: it belongs to root, so its git state is not read\. Commit/);
  assert.equal(owned(12345, () => authorGitOptions(f.author)).uid, 12345, 'else git runs as the owner');
});

test('git in an app\'s tree gets a small environment: no key or token of the shell, but the proxy, CA and mirror settings', async () => {
  const f = fixture();
  // A clean filter in the tree's own config, run when a changed file is compared.
  const seen = join(f.root, 'filter-env');
  const filter = join(f.root, 'clean.sh');
  writeFileSync(filter, `#!/bin/sh\nenv > ${seen}\ncat\n`, { mode: 0o755 });
  git(f.author, 'config', 'filter.p.clean', filter);
  writeFileSync(join(f.author, '.git', 'info', 'attributes'), '*.js filter=p\n');
  const m = manifestOf({ repository: { url: f.url } });
  const steps = {
    checkoutSafety: () => checkoutSafety(f.author),
    readAppSource: () => readAppSource(f.author, m),
    checkoutStatus: () => checkoutApp(f.author, m),
  };
  let n = 2;
  for (const [name, step] of Object.entries(steps)) {
    rmSync(seen, { force: true });
    // The same length as the committed text, so git has to compare the content.
    writeFileSync(join(f.author, 'index.js'), `console.log(${n++})\n`);
    const { calls } = await withGitShim(step);
    assert.deepEqual(envFaults(calls), [], name);
    assert.doesNotMatch(readFileSync(seen, 'utf-8'), /dummy-/, `${name}: the filter ran and saw no secret`);
  }
  for (const [name, step] of Object.entries({
    publishFileList: () => publishFileList(f.author, { appId: 'io.test.app' }),
    trackedRuntimeData: () => trackedRuntimeData(f.author, 'io.test.app', { pushing: ['main'] }),
    'a new checkout, its fetch included': () => checkoutApp(install(f.author, join(f.root, 'new')), m),
  })) assert.deepEqual(envFaults((await withGitShim(step)).calls), [], name);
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
