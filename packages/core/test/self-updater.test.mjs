// SelfUpdater reads (the Settings → About status, `GET /api/admin/self-update`)
// never write, a job id is never a path, and a branch is never a git option.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SelfUpdater, UPDATE_BRANCH_RE, UPDATE_JOB_ID_RE } from '../dist/updater/SelfUpdater.js';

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
