// SelfUpdater reads (the Settings → About status, `GET /api/admin/self-update`)
// never write, a job id is never a path, and a branch is never a git option.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SelfUpdater, UPDATE_BRANCH_RE, UPDATE_JOB_ID_RE, toNormalSource } from '../dist/updater/SelfUpdater.js';
import { execFileSync } from 'node:child_process';

const DATA_DIR = mkdtempSync(join(tmpdir(), 'aura-self-updater-'));
after(() => rmSync(DATA_DIR, { recursive: true, force: true }));

const u = new SelfUpdater(DATA_DIR);
const ID = '2020-01-01T10-00-00-000Z';

test('a job id is a timestamp, never a path; a branch never an option', () => {
  assert.ok(UPDATE_JOB_ID_RE.test(ID));
  for (const bad of ['../../secrets/admin', '..', '', 'x.json', `${ID}/../x`]) assert.equal(UPDATE_JOB_ID_RE.test(bad), false, bad);
  assert.ok(UPDATE_BRANCH_RE.test('main') && UPDATE_BRANCH_RE.test('phase3/C'));
  for (const bad of ['--upload-pack=touch /tmp/x', '-u', 'a b', '']) assert.equal(UPDATE_BRANCH_RE.test(bad), false, bad);
});

test('readJob and readLog refuse an id that is not a job id', () => {
  mkdirSync(join(DATA_DIR, 'aura'), { recursive: true });
  writeFileSync(join(DATA_DIR, 'aura', 'outside.json'), JSON.stringify({ id: 'x', phase: 'done', steps: [], log: [] }));
  writeFileSync(join(DATA_DIR, 'aura', 'outside.log'), 'not a transcript');
  assert.equal(u.readJob('../outside'), null);
  assert.equal(u.readLog('../outside'), null);
});

test('reading an abandoned job shows it closed without writing the file', () => {
  const dir = u.jobsDir();
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${ID}.json`);
  const stored = JSON.stringify({
    id: ID, phase: 'building', startedAt: '2020-01-01T10:00:00.000Z', mode: 'update', branch: 'main', dryRun: false,
    steps: [{ key: 'complete', status: 'pending' }], log: [],
  }, null, 2);
  writeFileSync(file, stored);
  // The updater container is gone (docker is unreachable in tests): the read says failed...
  assert.equal(u.readJob(ID)?.phase, 'failed');
  assert.equal(u.readJob()?.phase, 'failed');
  assert.equal(u.isRunning(), false);
  // ...and the file is untouched.
  assert.equal(readFileSync(file, 'utf-8'), stored);
});

test('preflight and start refuse a branch that could be a git option, before running git', () => {
  const pre = u.preflight('--upload-pack=touch /tmp/x');
  assert.deepEqual(pre.blockers, ['Invalid branch name: --upload-pack=touch /tmp/x']);
  const res = u.start({ branch: '-u', dryRun: true });
  assert.equal(res.ok, false);
  assert.match(res.reason, /Invalid branch name/);
});

// D121 (C11): the updater and the release builder carry this installation's ownership labels; no identity, no labels.
test('C11: updater and release-builder containers are labelled with the D-11 ownership metadata', async () => {
  const { updaterLabelArgs } = await import('../dist/updater/SelfUpdater.js');
  const sid = '11111111-2222-4333-8444-555555555555';
  const args = updaterLabelArgs(sid, { kind: 'updater', logical: 'update/abc' });
  for (const l of [`aura.system-id=${sid}`, 'aura.managed-by=auraos', 'aura.kind=updater', 'aura.logical=update/abc', 'aura.contract=1']) assert.ok(args.includes(l), l);
  assert.ok(updaterLabelArgs(sid, { kind: 'builder', logical: 'release-build/j1' }).includes('aura.kind=builder'));
  assert.throws(() => updaterLabelArgs('not-a-system-id', { kind: 'updater', logical: 'update/abc' }));
});

test('toNormalSource (D80): one check for the convert route and startToNormal; each refusal names its condition', () => {
  const ws = mkdtempSync(join(tmpdir(), 'aura-to-normal-'));
  try {
    const git = (...a) => execFileSync('git', ['-C', ws, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { stdio: 'pipe', encoding: 'utf-8' }).trim();
    assert.match(toNormalSource(ws).reason, /is not a git checkout/);
    git('init', '-q', '-b', 'e2e/x');
    writeFileSync(join(ws, 'a'), '1');
    git('add', 'a'); git('commit', '-q', '-m', 'one');
    const head = git('rev-parse', 'HEAD');
    // run 20261208-063314-vm3: no main at all was "not a git checkout"
    const noMain = toNormalSource(ws);
    assert.equal(noMain.ok, false);
    assert.match(noMain.reason, new RegExp(`has no branch main: .*HEAD is branch e2e/x at ${head.slice(0, 12)}`));
    git('branch', 'main');
    assert.deepEqual(toNormalSource(ws), { ok: true, head });
    writeFileSync(join(ws, 'a'), '2');
    assert.match(toNormalSource(ws).reason, /uncommitted changes/);
    git('commit', '-q', '-am', 'two');
    const stale = toNormalSource(ws);
    assert.match(stale.reason, new RegExp(`HEAD is not main: the first release is built from main \\(${head.slice(0, 12)}\\), and HEAD is branch e2e/x`));
    git('update-ref', 'refs/heads/main', 'HEAD');
    assert.equal(toNormalSource(ws).ok, true);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

// SELinux (vm7): the updater / release-builder hold the Docker socket and run unlabelled; nothing else changes.
test('SELinux: the socket-holding updater and release builder run with label=disable, through the one launch path', async () => {
  const { SOCKET_HOLDER_ARGS } = await import('../dist/updater/SelfUpdater.js');
  assert.deepEqual([...SOCKET_HOLDER_ARGS], ['--security-opt', 'label=disable', '-v', '/var/run/docker.sock:/var/run/docker.sock']);
  const src = readFileSync(new URL('../src/updater/SelfUpdater.ts', import.meta.url), 'utf8');
  assert.equal((src.match(/\.\.\.SOCKET_HOLDER_ARGS/g) ?? []).length, 1, 'launch() uses it once');
  assert.doesNotMatch(src.replace(/SOCKET_HOLDER_ARGS[^\n]*\n/, ''), /'-v', '\/var\/run\/docker\.sock:\/var\/run\/docker\.sock'/, 'no other socket bind without it');
  // The release script's Developer -> Normal release-ctl (a throwaway socket holder) is unlabelled too (F9); every
  // `docker run` in the source that binds the socket carries label=disable.
  const runs = src.split('\n').filter((l) => /docker run /.test(l) && /docker\.sock:\/var\/run\/docker\.sock/.test(l));
  assert.ok(runs.length >= 1, 'the Developer -> Normal release-ctl run');
  for (const line of runs) {
    assert.match(line, /docker run --rm --security-opt label=disable /, line);
  }
});
