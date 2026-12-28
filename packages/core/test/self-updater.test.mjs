// SelfUpdater reads (the Settings → About status, `GET /api/admin/self-update`)
// never write, a job id is never a path, and a branch is never a git option.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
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
    // Where updates come from afterwards is settled here too: no remote, or one a release can't use, is refused with the way out.
    assert.match(toNormalSource(ws).reason, /has no git remote\. .*would get no updates.*git remote add origin https/);
    git('remote', 'add', 'origin', 'http://git.example.invalid/x.git');
    assert.match(toNormalSource(ws).reason, /is not encrypted \(http:\/\/git\.example\.invalid\/x\.git\)/);
    git('remote', 'set-url', 'origin', 'https://owner:tok@git.example.invalid:8443/x.git');
    assert.deepEqual(toNormalSource(ws), { ok: true, head, sourceUrl: 'https://git.example.invalid:8443/x.git' });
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

// Owner D9 D #2 = C (option A): the Developer-mode update path enforces the supported upgrade floor with the shared
// check (os/release/floor.mjs, the same code as the Normal activation and the D121 switch); D105 code min-from.
const REPO = new URL('../../../', import.meta.url).pathname;
const pkg = (v) => JSON.stringify({ name: 'aura', ...(v ? { version: v } : {}) });
const FLOOR70 = JSON.stringify({ minFrom: '0.0.70' });

test('upgrade floor (Developer mode): below the fetched revision\'s floor refuses; at and above pass; no floor, nothing to enforce', async () => {
  const { upgradeFloorCheck } = await import('../dist/updater/SelfUpdater.js');
  for (const [from, ok] of [['0.0.69', false], ['0.0.66', false], ['0.0.70-alpha.1', false], ['0.0.70', true], ['0.0.72', true], ['0.1.0-alpha.1', true]]) {
    const r = upgradeFloorCheck(REPO, { FROM_PKG: pkg(from), TO_PKG: pkg('0.1.0-alpha.2'), TO_FLOOR: FLOOR70 });
    assert.equal(r === null, ok, `${from}: ${JSON.stringify(r)}`);
    if (r) {
      assert.equal(r.code, 'min-from');
      assert.deepEqual([r.from, r.minFrom], [from, '0.0.70']);
      assert.match(r.message, new RegExp(`runs AuraOS ${from.replace(/\./g, '\\.')}; AuraOS 0\\.1\\.0-alpha\\.2 updates only from AuraOS 0\\.0\\.70 or later`));
    }
  }
  assert.equal(upgradeFloorCheck(REPO, { FROM_PKG: pkg('0.0.1'), TO_PKG: pkg('0.0.2'), TO_FLOOR: '' }), null);
});

test('upgrade floor (Developer mode): fail closed: unreadable source, invalid floor, a checkout without the check', async () => {
  const { upgradeFloorCheck } = await import('../dist/updater/SelfUpdater.js');
  let r = upgradeFloorCheck(REPO, { FROM_PKG: pkg(null), TO_PKG: pkg('0.1.0'), TO_FLOOR: FLOOR70 });
  assert.ok(r && r.code === 'min-from' && /cannot be read/.test(r.message));
  r = upgradeFloorCheck(REPO, { FROM_PKG: pkg('0.0.72'), TO_PKG: pkg('0.1.0'), TO_FLOOR: '{"minFrom":' });
  assert.ok(r && r.code === 'invalid-floor' && /Refused/.test(r.message));
  const empty = mkdtempSync(join(tmpdir(), 'aura-no-floor-'));
  r = upgradeFloorCheck(empty, { FROM_PKG: pkg('0.0.72'), TO_PKG: pkg('0.1.0'), TO_FLOOR: FLOOR70 });
  assert.ok(r && r.code === 'min-from' && /not in this checkout/.test(r.message));
});

test('upgrade floor (Developer mode): the updater script checks what it fetched, before the fast-forward; the preflight too', () => {
  const src = readFileSync(new URL('../dist/updater/SelfUpdater.js', import.meta.url), 'utf8');
  const fetch = src.indexOf('g fetch "$FETCH_URL" "$BRANCH"');
  const check = src.indexOf('check-env 2>/dev/null)');
  const merge = src.indexOf('g merge --ff-only FETCH_HEAD');
  assert.ok(fetch > 0 && check > fetch && merge > check, 'fetch → floor check → merge');
  assert.match(src.slice(check, merge), /fail "min-from: \$FLOOR_MSG"/);
  assert.ok(/if \(pre\.floor\)\s*return \{\s*ok: false,\s*reason: pre\.floor\.message,\s*code: pre\.floor\.code\s*\}/.test(src), 'start() refuses with the floor code');
});

test('upgrade floor CLI (check-env): exit 0 ok, 3 refused with one JSON line', () => {
  const run1 = (env) => spawnSync(process.execPath, [join(REPO, 'os/release/floor.mjs'), 'check-env'], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
  let r = run1({ FROM_PKG: pkg('0.0.66'), TO_PKG: pkg('0.1.0'), TO_FLOOR: FLOOR70 });
  assert.equal(r.status, 3);
  assert.equal(JSON.parse(r.stdout).code, 'min-from');
  r = run1({ FROM_PKG: pkg('0.0.70'), TO_PKG: pkg('0.1.0'), TO_FLOOR: FLOOR70 });
  assert.equal(r.status, 0);
  r = run1({ FROM_PKG: pkg('0.0.75'), TO_PKG: pkg('0.1.0'), TO_FLOOR: FLOOR70, TO_MIN_FROM: '0.0.80' });
  assert.equal(r.status, 3, 'the higher of meta and tree applies');
  assert.equal(spawnSync(process.execPath, [join(REPO, 'os/release/floor.mjs')], { encoding: 'utf8' }).status, 64);
});

test('releaseSourceUrl: the right address without user and token, or a refusal that shows neither', async () => {
  const { releaseSourceUrl, anonymousFetchUrl } = await import('../dist/updater/releaseSource.js');
  for (const [remote, url] of [
    ['https://git.example.invalid/x.git', 'https://git.example.invalid/x.git'],
    ['https://u:CANARY@git.example.invalid/x.git', 'https://git.example.invalid/x.git'],
    ['https://CANARY@git.example.invalid:8443/a/x.git', 'https://git.example.invalid:8443/a/x.git'],
    ['https://u:CAN@ARY@git.example.invalid/x.git', 'https://git.example.invalid/x.git'],
    ['git@git.example.invalid:a/x.git', 'https://git.example.invalid/a/x.git'],
    ['git@git.example.invalid:/a/x.git', 'https://git.example.invalid/a/x.git'],
    ['ssh://git@git.example.invalid/a/x.git', 'https://git.example.invalid/a/x.git'],
    ['ssh://git.example.invalid:22/a/x.git', 'https://git.example.invalid/a/x.git'],
    ['/data/aura/src.git', '/data/aura/src.git'], ['file:///data/aura/src.git', '/data/aura/src.git'],
  ]) assert.deepEqual(releaseSourceUrl(remote), { ok: true, url }, remote);
  for (const [remote, why] of [
    ['', /no git remote/], [null, /no git remote/], ['http://u:CANARY@h.invalid/x.git', /not encrypted \(http:\/\/h\.invalid\/x\.git\)/],
    ['file:///home/o/x.git', /directory of this host/], ['/home/o/x.git', /directory of this host/], ['/data/../etc/x', /not an address/],
    ['ssh://git:CANARY@h.invalid:2222/x.git', /ssh on its own port \(ssh:\/\/h\.invalid:2222\/x\.git\)/],
    ['https://h.invalid/x.git?token=CANARY', /parameters/], ['https://h.invalid', /names no repository/], ['git://h.invalid/x', /no https address/],
    ['ext::sh -c CANARY', /./], ['https://h.invalid/$(id)', /not an address/], ['nonsense', /not an address/],
  ]) {
    const r = releaseSourceUrl(remote);
    assert.equal(r.ok, false, remote); assert.match(r.reason, why); assert.match(r.reason, /then switch again\.$/); assert.doesNotMatch(r.reason, /CANARY/);
  }
  // The Developer layout's own fetch: an https address with user and port was turned into https://host/8443/x.git.
  assert.equal(anonymousFetchUrl('https://u:t@h.invalid:8443/x.git'), 'https://u:t@h.invalid:8443/x.git');
  assert.equal(anonymousFetchUrl('git@h.invalid:a/x.git'), 'https://h.invalid/a/x.git');
});

test('releaseSourceUrl: no form of an address lets a token through, neither recorded nor in the refusal, the update check or a status', async () => {
  const { releaseSourceUrl, anonymousFetchUrl, shownRemote, unreachable } = await import('../dist/updater/releaseSource.js');
  const S = 'SECRET', H = 'h.invalid';
  const NO = null;
  // [remote, what is recorded; null: refused]
  const cases = [
    ['https://github.com/o/r.git', 'https://github.com/o/r.git'], ['https://github.com/o/r', 'https://github.com/o/r'],
    ['git@github.com:o/r.git', 'https://github.com/o/r.git'], ['ssh://git@github.com/o/r.git', 'https://github.com/o/r.git'],
    ['github.com:o/r.git', NO], ['git@github-work:o/r.git', 'https://github-work/o/r.git'],
    [`https://u:${S}@${H}/x`, `https://${H}/x`], [`https://${S}@${H}/x`, `https://${H}/x`], [`https://u:a@${S}@${H}/x`, `https://${H}/x`],
    [`https://u:a/${S}@${H}/x`, NO], [`https://u:12/${S}@${H}/x`, NO], [`https://u:/${S}@${H}/x`, NO], [`https://${S}/b@${H}/x`, NO], [`https://u:12/${S}/@${H}/x`, NO],
    [`http://u:12/${S}@${H}/x`, NO], [`ssh://u:12/${S}@${H}/x`, NO], [`https://u:12/${S}@${H}/x?y=1`, NO],
    [`https://u%40c:p%2F${S}@${H}/x`, `https://${H}/x`], [`https://u:${S}?z@${H}/x`, NO], [`https://u:${S}#z@${H}/x`, NO], [`https://u:12?${S}@${H}/x`, NO],
    [`https://${H}/x#${S}`, NO], [`https://${H}/x?a=${S}`, NO], [`https://${H}/x\n?${S}`, NO], [`https://u:${S}\n@${H}/x`, `https://${H}/x`], [`http://u:${S}\n@${H}/x`, NO], [`http://u:\n${S}/@${H}/x`, NO],
    [`user@corp.invalid@${H}:o/r`, `https://${H}/o/r`], [`u:${S}@${H}:o/r`, `https://${H}/o/r`], [`u:p@${S}@${H}:o/r`, `https://${H}/o/r`], ['git@[::1]:o/r', NO], [`git@${H}:22/o/r`, `https://${H}/22/o/r`],
    ['https://[2001:db8::1]:8443/x.git', 'https://[2001:db8::1]:8443/x.git'], [`https://u:${S}@[2001:db8::1]/x.git`, 'https://[2001:db8::1]/x.git'], ['ssh://git@[::1]/x', 'https://[::1]/x'], [`ssh://git@${H}:443/x`, NO],
    [`HTTPS://u:${S}@${H}/x`, `https://${H}/x`], [`https:\\\\u:${S}@${H}\\x`, NO], [`http:\\\\u:${S}@${H}\\x`, NO], [`http:u:${S}@${H}/x`, NO], [`git+ssh://u:${S}@${H}/x`, NO], [`ftp://u:${S}@${H}/x`, NO],
    [`file://u:${S}@h/data/x`, NO], ['file://localhost/data/x', '/data/x'], ['/data/a b', NO], ['/data/x@y', '/data/x@y'], ['/srv/x', NO], ['../x', NO], ['C:\\x', NO],
    [`https://${H}/~u/x.git`, `https://${H}/~u/x.git`], [`https://${H}/a+b/x%20y`, `https://${H}/a+b/x%20y`], [`https://${H}/a(b)/x`, NO], [`https://${H}/a/../b`, `https://${H}/b`],
    ['https://dev.azure.invalid/o/p/_git/r', 'https://dev.azure.invalid/o/p/_git/r'], [`https://${H}/x.git/`, `https://${H}/x.git/`],
    // Without a scheme the token would read as one.
    [`${S}:x@${H}/o/r`, NO],
  ];
  for (const [remote, url] of cases) {
    const r = releaseSourceUrl(remote);
    assert.doesNotMatch(JSON.stringify(r), /secret/i, JSON.stringify(remote));
    assert.deepEqual(r.ok ? r.url : null, url, JSON.stringify(remote));
    assert.doesNotMatch(shownRemote(remote), /secret/i, JSON.stringify(remote));
    const fetchUrl = anonymousFetchUrl(remote);
    const line = unreachable(fetchUrl, 'main', `Command failed: git fetch --quiet ${fetchUrl} main\nfatal: no route`);
    assert.doesNotMatch(line, /secret/i, JSON.stringify(remote));
    assert.match(line, /^Could not reach .+ \(main\): Command failed: git fetch --quiet .+ main$/s);
  }
});

test('shownRemote: what an address needs to be recognised stays', async () => {
  const { shownRemote } = await import('../dist/updater/releaseSource.js');
  for (const [url, shown] of [
    ['https://user:tok@github.com/a/b.git', 'https://github.com/a/b.git'], ['https://h.invalid:8443/a/b.git', 'https://h.invalid:8443/a/b.git'],
    ['git@github.com:o/r.git', 'git@github.com:o/r.git'], ['u:p@x@h.invalid:/o/r', 'h.invalid:/o/r'], ['ssh://git@h.invalid:2222/x', 'ssh://h.invalid:2222/x'],
    ['/srv/a@b', '/srv/a@b'], ['https://u:12/p@h.invalid/x', 'an address that is not shown (it may hold a password)'],
  ]) assert.equal(shownRemote(url), shown);
});

test('checkoutRemote: the tracked remote only when git lists it; the way out names the remote it is about', async () => {
  const { checkoutRemote, releaseSourceUrl } = await import('../dist/updater/releaseSource.js');
  const ws = mkdtempSync(join(tmpdir(), 'aura-remote-'));
  const git = (...a) => { const r = spawnSync('git', ['-C', ws, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
  const refusal = () => { const from = checkoutRemote('main', ws); const r = releaseSourceUrl(from?.url, from?.remote); assert.equal(r.ok, false); return r.reason; };
  git('init', '-q', '-b', 'main');
  assert.equal(checkoutRemote('main', ws), null);
  assert.match(refusal(), /git remote add origin https/);
  git('remote', 'add', 'github', 'http://h.invalid/x.git');
  assert.equal(checkoutRemote('main', ws).remote, 'github');
  assert.match(refusal(), /git remote set-url github https/);
  git('remote', 'add', 'origin', 'https://h.invalid/o.git');
  git('config', 'branch.main.remote', 'github');
  assert.match(refusal(), /git remote set-url github https/, 'the tracked one counts, so the text names it');
  for (const gone of ['.', 'https://h.invalid/direct', 'removed']) {
    git('config', 'branch.main.remote', gone);
    assert.deepEqual(checkoutRemote('main', ws), { remote: 'origin', url: 'https://h.invalid/o.git' }, gone);
  }
});
