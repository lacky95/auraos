// @security-test inv.release-line-authentic
// Release lines (os/release/lines.mjs): the manifest `release.yaml` and its signature, the published version it
// names, the selection inside a line, the switch to another one, and the line that is saved with the pointer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sign as edSign } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { ROOT, SIGN, V, commitAll, git, rawTag, throwawayKey, tmp, trustOf, write } from './release-fixtures.mjs';
import { LINES, TOOL, checkout, lineSource, putManifest, rc10Source, signManifest, yaml } from './release-lines-fixtures.mjs';

const A = await import(join(ROOT, 'os/release/activate.mjs'));
const LAYOUT = await import(join(ROOT, 'os/release/layout.mjs'));
const PROC = await import(join(ROOT, 'os/release/proc.mjs'));
const { KEY_MARKER } = await import(join(ROOT, 'os/infra/adapters/mtls.mjs'));
const INSTALLER = join(ROOT, 'os/install/installer.mjs');

const code = (fn) => { try { fn(); } catch (e) { return e.code ?? e.message; } return 'ok'; };
const key = throwawayKey();
const RC10 = '0.1.0-alpha.rc.10', RC10_1 = '0.1.0-alpha.rc.10.1', REL = '0.1.0-alpha.release', MAINT = '0.1.1-alpha.release', RC11 = '0.2.0-alpha.rc.11';

test('the approved names sort by standard SemVer and name their qualification and line', () => {
  const names = [RC10, RC10_1, REL, MAINT, RC11, '0.2.0-alpha.release'];
  assert.deepEqual([...names].reverse().sort(V.compareSemver), names);
  assert.deepEqual(names.map((n) => LINES.identityOf(n)), [
    { qualification: 'candidate', rc: 10 }, { qualification: 'candidate', rc: 10 }, { qualification: 'release', rc: null },
    { qualification: 'release', rc: null }, { qualification: 'candidate', rc: 11 }, { qualification: 'release', rc: null },
  ]);
  for (const other of ['0.0.72', '1.0.0', '0.1.0-alpha.5', '0.1.0-alpha.rc.10.1.2', '0.1.0-alpha.released', 'x']) assert.equal(LINES.identityOf(other).qualification, null, other);
  for (const n of names) assert.equal(V.maturityOfVersion(n), 'alpha');
});

test('discovery: only main and release/rc<number> are lines', () => {
  const s = rc10Source(key);
  for (const b of ['release/phase4', 'release/r3c', 'release/r11-webview', 'release/d120-on-console', 'release/rc010', 'release/rc', 'release/rc10x', 'release/rc0', 'rc10', 'release/rc10-$(id)', "release/rc12;id", 'release/rc99999']) git(s.dir, 'branch', b);
  assert.deepEqual(s.resolve().rows.map((r) => [r.line, r.error]), [['main', null], ['rc10', null]]);
});

test('manifest schema: strict, small, and hostile YAML is refused', () => {
  const good = { schemaVersion: 1, line: 'rc10', type: 'release', series: '0.1', state: 'tracking', serial: 1, latest: null, successor: null, switchFrom: ['rc9'] };
  const parse = (m, line = 'rc10') => LINES.parseManifest(Buffer.from(typeof m === 'string' ? m : yaml(m)), line);
  assert.deepEqual({ ...parse(good) }, good);
  const without = (k) => Object.fromEntries(Object.entries(good).filter(([x]) => x !== k));
  const bad = [
    ...Object.keys(good).map(without), { ...good, extra: 1 }, { ...good, version: RC10 }, { ...good, schemaVersion: 2 }, { ...good, line: 'rc11' }, { ...good, type: 'default' },
    { ...good, series: '0.1.0' }, { ...good, series: '01.1' }, { ...good, state: 'done' }, { ...good, serial: 0 }, { ...good, serial: '1.5' }, { ...good, successor: 'rc10' },
    { ...good, successor: '../x' }, { ...good, switchFrom: ['main'] }, { ...good, switchFrom: 'rc9' }, { ...good, latest: 'v1' }, { ...good, latest: { version: RC10 } },
    `${yaml(good)}__proto__: 1\n`, `${yaml(good)}line: rc10\n`, `a: &x 1\nb: *x\n`, '!!js/function x\n', '- a\n', '', 'line: \u202erc10\n', `${yaml(good)}# ${'x'.repeat(9000)}\n`,
  ];
  for (const m of bad) assert.equal(code(() => parse(m)), 'manifest-invalid', JSON.stringify(m).slice(0, 120));
  assert.equal(code(() => parse({ ...good, type: 'default' }, 'main')), 'manifest-invalid', 'main has no state of its own');
});

test('a manifest counts only with a signature over exactly its commit, by a trusted key, in its own domain', () => {
  const s = rc10Source(key);
  assert.equal(s.row('rc10').latest.version, RC10);
  const other = throwawayKey();
  const rowOf = (o) => s.row('rc10', o).error?.code ?? 'ok';

  // Unrelated commits on the branch keep it; a changed manifest does not count until it is signed.
  checkout(s.dir, 'rc10'); write(s.dir, 'more', '1'); commitAll(s.dir);
  assert.equal(rowOf(), 'ok');
  putManifest(s.dir, 'rc10', s.manifest('rc10', { latest: RC10, state: 'eol', serial: 1 }));
  assert.equal(rowOf(), 'manifest-unsigned', 'edited in place');
  assert.deepEqual([s.row('rc10').state, s.row('rc10').latest], [null, null], 'nothing of it is used');
  putManifest(s.dir, 'rc10', s.manifest('rc10', { latest: RC10, state: 'frozen', serial: 2 }));
  assert.equal(rowOf(), 'manifest-unsigned', 'a new serial without a tag');
  git(s.dir, 'tag', 'line/rc10/2');
  assert.equal(rowOf(), 'manifest-unsigned', 'a lightweight tag');
  git(s.dir, 'tag', '-d', 'line/rc10/2');
  // Signed by a key nobody here trusts.
  signManifest(s.dir, 'rc10', other);
  assert.equal(rowOf(), 'untrusted-key');
  git(s.dir, 'tag', '-d', 'line/rc10/2');
  // A release signature is no manifest signature (the domains differ).
  const { bytes, commit } = TOOL.doc({ repo: s.dir, line: 'rc10', keyId: key.keyId });
  const forged = JSON.parse(SIGN.signLineBytes(bytes, key.privateKey));
  forged.sig = edSign(null, V.signedMessage(bytes), key.privateKey).toString('base64');
  rawTag(s.dir, 'line/rc10/2', LINES.lineTagMessage(bytes, Buffer.from(JSON.stringify(forged))), commit);
  assert.equal(rowOf(), 'bad-signature');
  git(s.dir, 'tag', '-d', 'line/rc10/2');
  // The right document on another commit.
  rawTag(s.dir, 'line/rc10/2', LINES.lineTagMessage(bytes, SIGN.signLineBytes(bytes, key.privateKey)), `${commit}~1`);
  assert.equal(rowOf(), 'manifest-mismatch');
  git(s.dir, 'tag', '-d', 'line/rc10/2');
  signManifest(s.dir, 'rc10', key);
  assert.equal(rowOf(), 'ok');
  assert.equal(s.row('rc10').state, 'frozen');
  assert.equal(rowOf({ trust: V.addKeys(trustOf(key), [], [key.keyId]) }), 'revoked-key');
});

test('rotation: a manifest signed with a key that a verified release introduced', () => {
  const next = throwawayKey();
  const s = lineSource(key);
  checkout(s.dir, 'rc10'); write(s.dir, `os/release-keys/${next.keyId}.pub`, next.pem); commitAll(s.dir, 'successor key');
  s.publish('rc10', RC10);
  s.line('rc10', { latest: RC10, key: next });
  assert.equal(s.row('rc10').error, null);
});

test('replay: an older signed manifest is refused, by the source and by what was accepted here', () => {
  const s = rc10Source(key);
  const first = git(s.dir, 'rev-parse', 'release/rc10');
  s.line('rc10', { latest: RC10, state: 'eol' });
  const accepted = { rc10: { serial: 2, commit: s.row('rc10').commit } };
  assert.equal(s.row('rc10', { accepted }).state, 'eol');
  git(s.dir, 'checkout', '-q', 'main');
  git(s.dir, 'branch', '-f', 'release/rc10', first);
  assert.equal(s.row('rc10').error.code, 'manifest-replayed', 'the source still has the newer tag');
  git(s.dir, 'tag', '-d', 'line/rc10/2');
  assert.equal(s.row('rc10').error, null, 'only the record can tell now');
  assert.equal(s.row('rc10', { accepted }).error.code, 'manifest-replayed');
  assert.equal(s.row('rc10', { accepted: { rc10: { serial: 1, commit: 'a'.repeat(40) } } }).error.code, 'manifest-replayed', 'another commit under an accepted serial');
});

test('the accepted serials only rise, and an unreadable record is refused', () => {
  const data = tmp('aura-lines-data-');
  assert.deepEqual(LINES.readAccepted(data), {});
  const c = 'b'.repeat(40);
  LINES.acceptManifests(data, [{ line: 'rc10', serial: 3, commit: c }]);
  LINES.acceptManifests(data, [{ line: 'rc10', serial: 2, commit: c }, { line: 'main', serial: 1, commit: c }]);
  assert.deepEqual(LINES.readAccepted(data), { rc10: { serial: 3, commit: c }, main: { serial: 1, commit: c } });
  for (const text of ['{', '{"v":1}', '{"v":1,"lines":{"rc10":{"serial":"3"}}}']) {
    writeFileSync(LAYOUT.layout(data).lines, text);
    assert.equal(code(() => LINES.readAccepted(data)), 'lines-record', text);
  }
});

test('latest is a claim: every difference from the verified release tag is refused with its reason', () => {
  const s = lineSource(key);
  s.publish('rc10', RC10);
  s.publish('rc10', RC10_1);
  const other = throwawayKey();
  const set = (change) => { const m = s.manifest('rc10', { latest: RC10 }); change(m.latest); putManifest(s.dir, 'rc10', m); signManifest(s.dir, 'rc10', key); return s.row('rc10'); };
  assert.equal(set(() => {}).error, null);
  const h = 'c'.repeat(40);
  for (const change of [(l) => { l.commit = h; }, (l) => { l.tree = h; }, (l) => { l.metaDigest = `sha256:${'d'.repeat(64)}`; }, (l) => { l.qualification = 'release'; },
    (l) => { l.version = RC10_1; l.tag = `v${RC10_1}`; }]) {
    const r = set(change);
    assert.equal(r.error?.code, 'latest-mismatch', String(change));
    assert.equal(r.latest, null);
  }
  assert.equal(set((l) => { l.version = '0.1.0-alpha.rc.10.9'; l.tag = 'v0.1.0-alpha.rc.10.9'; }).error.code, 'latest-missing');
  assert.equal(set((l) => { l.version = '0.1.0-alpha.rc.9'; l.tag = 'v0.1.0-alpha.rc.9'; }).error.code, 'latest-mismatch', 'the RC number is the line\'s');
  // Moved, unsigned and foreign-signed tags.
  assert.equal(set(() => {}).error, null);
  const msg = V.readTagMessage(s.dir, `v${RC10}`);
  git(s.dir, 'tag', '-d', `v${RC10}`);
  rawTag(s.dir, `v${RC10}`, msg, 'HEAD');
  assert.equal(s.row('rc10').error.code, 'commit-mismatch');
  git(s.dir, 'tag', '-f', `v${RC10}`, 'HEAD');
  assert.equal(s.row('rc10').error.code, 'no-signature');
  git(s.dir, 'tag', '-d', `v${RC10}`);
  s.publish('rc10', '0.1.0-alpha.rc.10.2', { key: other, raw: true });
  const m = s.manifest('rc10', { latest: '0.1.0-alpha.rc.10.2' });
  putManifest(s.dir, 'rc10', m); signManifest(s.dir, 'rc10', key);
  assert.equal(s.row('rc10').error.code, 'untrusted-key');
});

test('contradictions: two tracking lines, one major.minor twice, main against its line', () => {
  const s = rc10Source(key);
  s.publish('rc11', RC11);
  s.line('rc11', { latest: RC11, switchFrom: ['rc10'] });
  for (const l of ['rc10', 'rc11']) assert.equal(s.row(l).error.code, 'two-tracking');
  assert.equal(s.row('main').error.code, 'two-tracking');
  s.line('rc10', { latest: RC10, state: 'maintenance', successor: 'rc11' });
  assert.deepEqual(s.resolve().rows.map((r) => r.error), [null, null, null]);
  s.line('rc12', { series: '0.1', state: 'frozen' });
  for (const l of ['rc10', 'rc12']) assert.equal(s.row(l).error.code, 'series-conflict');
  git(s.dir, 'checkout', '-q', 'main'); git(s.dir, 'branch', '-D', 'release/rc12');

  s.publish('rc10', RC10_1);
  s.main(RC10_1);
  assert.equal(s.row('main').error.code, 'main-disagrees', 'main is ahead of its line');
  assert.equal(s.row('rc10').notAnnounced, RC10_1, 'a signed version the manifest does not announce is named, not offered');
  git(s.dir, 'branch', '-D', 'release/rc10');
  assert.equal(s.row('main').error.code, 'origin-unknown');
});

const pick = (s, o) => { const res = s.resolve(); return LINES.chooseTarget(res, { choice: o.from, ...o }); };

test('selection stays in the line, never goes back, and a switch needs the target\'s consent', () => {
  const s = rc10Source(key);
  s.line('rc10', { latest: RC10, state: 'frozen' });
  s.publish('rc11', RC11);
  s.line('rc11', { latest: RC11, switchFrom: ['rc10'] });
  s.main(RC11);
  assert.equal(pick(s, { from: 'rc10', current: RC10 }).upToDate, true, 'a published 0.2 rc is not offered, whatever main recommends');
  assert.equal(pick(s, { from: 'rc10', current: '0.1.0-alpha.rc.9' }).version, RC10, 'a frozen line still updates');
  assert.equal(pick(s, { from: 'rc10', current: MAINT }).upToDate, true, 'an older announced version is no offer');
  const sw = pick(s, { choice: 'rc11', from: 'rc10', current: RC10 });
  assert.deepEqual([sw.line, sw.version, sw.upToDate], ['rc11', RC11, false]);
  assert.equal(pick(s, { choice: 'main', from: 'rc10', current: RC10 }).line, 'rc11', 'main saves the line it leads to');
  assert.equal(code(() => pick(s, { choice: 'rc10', from: 'rc11', current: RC11 })), 'switch-not-allowed');
  s.line('rc10', { latest: RC10, state: 'frozen', switchFrom: ['rc11'] });
  assert.equal(code(() => pick(s, { choice: 'rc10', from: 'rc11', current: RC11 })), 'downgrade');
  assert.equal(pick(s, { choice: 'rc10', from: null, current: '0.0.72' }).version, RC10, 'an explicit choice from outside every line');
  assert.equal(code(() => pick(s, { choice: 'rc13', from: 'rc10' })), 'line-unknown');
  assert.equal(code(() => pick(s, { choice: '../x', from: 'rc10' })), 'line-unknown');
  assert.equal(code(() => pick(s, { choice: 'rc10', from: 'rc10', version: RC11 })), 'line-mismatch');
  assert.equal(code(() => pick(s, { choice: 'rc10', from: 'rc10', version: RC10_1 })), 'not-announced');
  s.line('rc10', { latest: RC10, state: 'eol', successor: 'rc11' });
  assert.equal(LINES.installedLine(s.resolve(), { version: RC10, signed: true }), 'rc10');
  assert.equal(LINES.installedLine(s.resolve(), { version: RC10, signed: false }), null);
  assert.equal(LINES.installedLine(s.resolve(), { version: '0.0.72', signed: true }), null);
  assert.equal(LINES.installedLine(s.resolve(), { savedLine: 'rc10', version: RC11, signed: true }), 'rc10');
});

test('a missing manifest on the own line refuses: verified versions of its major.minor are no way around it', () => {
  const s = lineSource(key);
  s.publish('rc10', RC10); s.publish('rc10', RC10_1);
  assert.equal(code(() => pick(s, { from: 'rc10', current: RC10 })), 'no-manifest');
});

test('install and build selection: before any manifest as today, from then on by manifest', () => {
  const s = lineSource(key);
  const trust = trustOf(key);
  s.publish('rc10', RC10);
  const sel = (o = {}) => LINES.selectForBuild(s.dir, { trust, firstInstall: true, ...o });
  const today = sel();
  assert.deepEqual([today.sel.ref, today.line], [`v${RC10}`, null]);
  assert.match(today.notice, /no release line manifest yet/);
  assert.equal(code(() => sel({ line: 'rc10' })), 'no-manifest');
  s.line('rc10', { latest: RC10, state: 'frozen' });
  assert.equal(code(() => sel()), 'no-manifest', 'one exists: main without one is refused');
  s.main(RC10);
  assert.deepEqual([sel().sel.ref, sel().line], [`v${RC10}`, 'rc10']);
  s.publish('rc10', RC10_1);
  s.publish('rc11', RC11);
  assert.equal(sel().sel.ref, `v${RC10}`, 'newer signed tags are not announced');
  assert.equal(sel({ ref: `v${RC11}` }).sel.ref, `v${RC11}`, 'a named tag alone is as before');
  assert.equal(code(() => sel({ ref: `v${RC11}`, line: 'rc10' })), 'line-mismatch');
  assert.equal(code(() => sel({ ref: 'refs/heads/main', line: 'rc10' })), 'line-mismatch');
  assert.equal(code(() => sel({ maturity: 'stable' })), 'no-release');
  assert.equal(code(() => sel({ channel: 'main', line: 'rc10' })), 'line-channel');
  assert.equal(sel({ channel: 'main' }).sel.signed, false);
  assert.deepEqual([sel({ firstInstall: false, installed: { savedLine: 'rc10' } }).line, code(() => sel({ firstInstall: false }))], ['rc10', 'no-line']);
  s.line('rc10', { latest: RC10, state: 'eol' });
  assert.equal(code(() => sel()), 'line-eol', 'never a version of an ended line');
  assert.equal(code(() => sel({ line: 'rc10' })), 'line-eol');
});

test('the installer gives the resolver\'s answer (and writes no line without one)', () => {
  const s = rc10Source(key);
  s.publish('rc11', RC11);
  s.line('rc10', { latest: RC10, state: 'frozen' });
  s.line('rc11', { latest: RC11 });
  const pem = join(tmp(), 'k.pub'); writeFileSync(pem, key.pem);
  const run = (...args) => { const r = spawnSync(process.execPath, [INSTALLER, 'select', '--repo', s.dir, '--key', pem, ...args], { encoding: 'utf8' }); return { status: r.status, env: Object.fromEntries(r.stdout.trim().split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).replace(/^'|'$/g, '')])), err: r.stderr }; };
  for (const [args, o] of [[[], {}], [['--line', 'rc11'], { line: 'rc11' }], [['--line', 'main'], { line: 'main' }]]) {
    const want = LINES.selectForBuild(s.dir, { trust: trustOf(key), firstInstall: true, ...o });
    const got = run(...args);
    assert.deepEqual([got.status, got.env.REL_REF, got.env.REL_COMMIT, got.env.REL_LINE], [0, want.sel.ref, want.sel.commit, want.line], got.err);
  }
  const no = run('--line', 'rc12');
  assert.deepEqual([no.status, no.env.REL_OK, no.env.REL_CODE], [1, '0', 'line-unknown']);
});

// ── the saved line ──────────────────────────────────────────────────────────

function putRelease(data, id, version, { signed = true, commit = 'c'.repeat(40) } = {}) {
  const dir = LAYOUT.layout(data).release(id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'release.json'), JSON.stringify({ v: 1, id, version, commit, meta: { signed } }));
  writeFileSync(join(dir, '.complete'), 'x\n');
}
const J = (n) => `2026-12-28T1${n}-00-00-000Z`;
const IDS = { a: '0.1.0-alpha.rc.10-aaaaaaaaaaaa-11111111', b: '0.2.0-alpha.rc.11-bbbbbbbbbbbb-22222222', c: '0.1.0-alpha.release-cccccccccccc-33333333' };
function installation(pointer = {}) {
  const data = tmp('aura-lines-data-');
  putRelease(data, IDS.a, RC10); putRelease(data, IDS.b, RC11); putRelease(data, IDS.c, REL);
  mkdirSync(join(data, 'aura/release'), { recursive: true });
  writeFileSync(LAYOUT.layout(data).pointer, JSON.stringify({ v: 1, current: IDS.a, previous: null, switchedAt: 'x', jobId: J(0), ...pointer }));
  const read = () => { const p = JSON.parse(readFileSync(LAYOUT.layout(data).pointer, 'utf8')); return [p.current, p.line ?? null, p.previousLine ?? null]; };
  return { data, read };
}

test('the line is written with the release in one step; every way back restores the previous one', () => {
  const { data, read } = installation({ line: 'rc10' });
  A.switchTo(data, { to: IDS.b, jobId: J(1), line: 'rc11' });
  assert.deepEqual(read(), [IDS.b, 'rc11', 'rc10']);
  A.revert(data, { jobId: J(2) });
  assert.deepEqual(read(), [IDS.a, 'rc10', null], 'the automatic rollback and `aura release rollback`');
  A.switchTo(data, { to: IDS.b, jobId: J(3), line: 'rc11' });
  // Host recovery (release-ctl.sh use|rollback) writes through writePointer without a line.
  A.writePointer(data, { current: IDS.a, previous: IDS.b, jobId: J(4) });
  assert.deepEqual(read(), [IDS.a, 'rc10', 'rc11']);
});

test('a refused switch changes neither the release nor the line', () => {
  const { data, read } = installation({ line: 'rc10' });
  const before = read();
  for (const o of [{ to: IDS.a, line: 'rc11' }, { to: '0.3.0-dddddddddddd-44444444', line: 'rc11' }, { to: IDS.b, line: '../x' }, { to: IDS.b, line: '' }]) {
    assert.notEqual(code(() => A.switchTo(data, { jobId: J(1), ...o })), 'ok');
    assert.deepEqual(read(), before);
  }
});

test('an old pointer without a line stays readable; an exact version keeps or drops the line honestly', () => {
  const old = installation();
  assert.equal(LINES.installedState(old.data).savedLine, null);
  A.switchTo(old.data, { to: IDS.b, jobId: J(1), line: 'rc11' });
  A.revert(old.data, { jobId: J(2) });
  assert.deepEqual(old.read(), [IDS.a, null, null], 'no line was saved before: none after');
  const s = installation({ line: 'rc10' });
  A.switchTo(s.data, { to: IDS.c, jobId: J(1) });
  assert.deepEqual(s.read(), [IDS.c, 'rc10', 'rc10'], 'the same major.minor');
  A.switchTo(s.data, { to: IDS.b, jobId: J(2) });
  assert.deepEqual(s.read(), [IDS.b, null, 'rc10'], 'another one: the running version names its line');
});

test('lineCheck, right before the switch: the manifests decide again', () => {
  const s = rc10Source(key);
  s.publish('rc11', RC11);
  s.line('rc10', { latest: RC10, state: 'frozen' });
  s.line('rc11', { latest: RC11, switchFrom: ['rc10'] });
  const { data } = installation({ line: 'rc10' });
  const commitOf = (v) => git(s.dir, 'rev-parse', `v${v}^{commit}`);
  putRelease(data, IDS.b, RC11, { commit: commitOf(RC11) });
  const mirror = LAYOUT.layout(data).mirror;
  const fetch = () => { git(data, 'init', '-q', '--bare', mirror); git(mirror, 'fetch', '-q', '--prune', '--force', '--tags', s.dir, ...LINES.SOURCE_REFSPECS); };
  fetch();
  const check = (o = {}) => LINES.lineCheck(data, { to: IDS.b, line: 'rc11', trust: trustOf(key), ...o })?.code ?? 'ok';
  assert.equal(check(), 'ok');
  // Without a saved line: the same consent, and no switch once the own line's manifest does not count.
  const pointer = readFileSync(LAYOUT.layout(data).pointer, 'utf8');
  writeFileSync(LAYOUT.layout(data).pointer, JSON.stringify({ ...JSON.parse(pointer), line: undefined }));
  assert.equal(check(), 'ok');
  git(mirror, 'update-ref', '-d', 'refs/heads/release/rc10');
  assert.equal(check(), 'no-line');
  writeFileSync(LAYOUT.layout(data).pointer, pointer); fetch();
  assert.equal(check({ line: 'rc10' }), 'line-mismatch');
  assert.equal(check({ trust: V.emptyTrust() }), 'untrusted-key');
  putRelease(data, IDS.b, RC11, { commit: 'd'.repeat(40) });
  assert.equal(check(), 'latest-mismatch', 'the build is not the published commit');
  putRelease(data, IDS.b, RC11, { signed: false, commit: commitOf(RC11) });
  assert.equal(check(), 'line-unsigned');
  putRelease(data, IDS.b, RC11, { commit: commitOf(RC11) });
  s.line('rc11', { latest: RC11, state: 'eol', switchFrom: ['rc10'] }); fetch();
  assert.equal(check(), 'line-eol', 'ended after the approval');
  LINES.acceptManifests(data, [{ line: 'rc11', serial: 9, commit: 'e'.repeat(40) }]);
  assert.equal(check(), 'manifest-replayed');
  const cli = spawnSync(process.execPath, [join(ROOT, 'os/release/lines.mjs'), 'check', '--data', data, '--to', IDS.b, '--line', 'rc11'], { encoding: 'utf8' });
  assert.equal(cli.status, 3, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).ok, false);
});

// ── the list ────────────────────────────────────────────────────────────────

test('the list: qualification from the version, what is installed, and unknown with a reason', () => {
  const s = rc10Source(key);
  s.publish('rc10', REL);
  s.publish('rc10', '0.1.1-alpha.rc.10');
  s.line('rc10', { latest: '0.1.1-alpha.rc.10', state: 'maintenance', successor: 'rc11' });
  s.publish('rc11', RC11);
  s.line('rc11', { latest: RC11, switchFrom: ['rc10'] });
  git(s.dir, 'branch', 'release/rc13', 'main~1');
  const v = LINES.listView(s.resolve(), { savedLine: 'rc10', version: RC10, signed: true, releaseId: IDS.a });
  assert.deepEqual(v.installed, { line: 'rc10', saved: true, version: RC10, signed: true, releaseId: IDS.a });
  const by = Object.fromEntries(v.lines.map((l) => [l.line, l]));
  assert.deepEqual([by.main.type, by.main.originLine, by.main.state, by.main.latest, by.main.update], ['default', 'rc10', 'maintenance', RC10, 'none']);
  assert.deepEqual([by.rc10.latest, by.rc10.qualification, by.rc10.latestRelease, by.rc10.installedVersion, by.rc10.update, by.rc10.updateVersion, by.rc10.successor],
    ['0.1.1-alpha.rc.10', 'candidate', REL, RC10, 'available', '0.1.1-alpha.rc.10', 'rc11']);
  assert.deepEqual([by.rc11.update, by.rc11.updateVersion, by.rc11.installed], ['switch', RC11, false]);
  assert.deepEqual([by.rc13.state, by.rc13.latest, by.rc13.qualification, by.rc13.update, by.rc13.reason.code], [null, null, null, null, 'no-manifest']);
});

test('query: the source as it is now, in a throwaway repository; unreachable is an error, not stored data', async () => {
  const s = rc10Source(key);
  const { data } = installation();
  mkdirSync(LAYOUT.layout(data).trustedKeys, { recursive: true });
  writeFileSync(join(LAYOUT.layout(data).trustedKeys, 'k.pub'), key.pem);
  const cli = (...args) => { const r = spawnSync(process.execPath, [join(ROOT, 'os/release/lines.mjs'), ...args, '--data', data], { encoding: 'utf8' }); return { status: r.status, ...JSON.parse(r.stdout || '{}'), err: r.stderr }; };
  const list = cli('list', '--url', s.dir);
  assert.equal(list.status, 0, list.err);
  assert.deepEqual(list.lines.map((l) => [l.line, l.update]), [['main', 'none'], ['rc10', 'none']]);
  assert.deepEqual([list.installed.line, list.installed.saved], ['rc10', false], 'derived from the running version');
  s.publish('rc10', RC10_1); s.line('rc10', { latest: RC10_1 });
  const plan = cli('plan', '--url', s.dir);
  assert.deepEqual([plan.target.version, plan.target.line, plan.target.from, plan.target.commit], [RC10_1, 'rc10', 'rc10', git(s.dir, 'rev-parse', `v${RC10_1}^{commit}`)]);
  for (const url of [join(data, 'nowhere'), 'ext::sh -c id', '--upload-pack=id']) {
    const r = cli('list', '--url', url);
    assert.deepEqual([r.status, r.code, r.lines], [3, 'source-unreachable', undefined], url);
  }
  assert.equal(cli('plan', '--url', s.dir, '--line', 'rc12').code, 'line-unknown');
});

test('sign.mjs runs on the maintainer machine from three files: itself, the verifier and main-module', () => {
  const dir = tmp('aura-sign-only-');
  for (const f of ['tools/release/sign.mjs', 'os/release-verify.mjs', 'os/main-module.mjs']) write(dir, f, readFileSync(join(ROOT, f), 'utf8'));
  const r = spawnSync(process.execPath, [join(dir, 'tools/release/sign.mjs')], { encoding: 'utf8' });
  assert.deepEqual([r.status, /^usage: sign\.mjs/.test(r.stderr)], [64, true], r.stderr);
});

test('tools/release/line.mjs refuses a used serial and an invalid manifest, and never leaves a bad tag', () => {
  const s = rc10Source(key);
  assert.equal(code(() => TOOL.doc({ repo: s.dir, line: 'rc10', keyId: key.keyId })), 'serial');
  putManifest(s.dir, 'rc10', { ...s.manifest('rc10', { latest: RC10 }), state: 'x' });
  assert.equal(code(() => TOOL.doc({ repo: s.dir, line: 'rc10', keyId: key.keyId })), 'manifest-invalid');
  putManifest(s.dir, 'rc10', s.manifest('rc10', { latest: RC10 }));
  const { bytes } = TOOL.doc({ repo: s.dir, line: 'rc10', keyId: key.keyId });
  assert.equal(code(() => TOOL.tag({ repo: s.dir, docBytes: bytes, sigBytes: SIGN.signLineBytes(bytes, key.privateKey).toString().replace(/"sig":"./, '"sig":"A') })), 'bad-signature');
  assert.equal(git(s.dir, 'tag', '-l', 'line/rc10/3'), '');
});

/** Signs the manifest at `commit` by hand: what the tool would refuse. */
function signByHand(s, line, serial, commit) {
  const doc = LINES.lineDocument({ line, serial, commit, gitTree: git(s.dir, 'rev-parse', `${commit}^{tree}`), keyId: key.keyId });
  rawTag(s.dir, LINES.lineTag(line, serial), LINES.lineTagMessage(doc, SIGN.signLineBytes(doc, key.privateKey)), commit);
}

test('a correctly signed manifest does not count when its commit is not on the branch, or when release.yaml is no regular file', () => {
  const s = rc10Source(key);
  const base = git(s.dir, 'rev-parse', 'release/rc10');
  const text = yaml(s.manifest('rc10', { latest: RC10, state: 'maintenance' }));
  const orphan = putManifest(s.dir, 'rc10', text);
  signByHand(s, 'rc10', 2, orphan);
  assert.deepEqual([s.row('rc10').error, s.row('rc10').serial], [null, 2], 'on the branch it counts');
  // The branch goes another way with the same bytes; the signed commit is no part of it any more.
  git(s.dir, 'reset', '-q', '--hard', base);
  write(s.dir, 'CODE', 'other\n');
  putManifest(s.dir, 'rc10', text);
  assert.deepEqual([s.row('rc10').error?.code, /not on release\/rc10/.test(s.row('rc10').error?.message)], ['manifest-mismatch', true]);

  const x = rc10Source(key);
  checkout(x.dir, 'rc10');
  write(x.dir, 'release.yaml', yaml(x.manifest('rc10', { latest: RC10, serial: 2 })));
  chmodSync(join(x.dir, 'release.yaml'), 0o755);
  commitAll(x.dir, 'executable');
  signByHand(x, 'rc10', 2, git(x.dir, 'rev-parse', 'HEAD'));
  assert.deepEqual([x.row('rc10').error?.code, /not a regular file/.test(x.row('rc10').error?.message)], ['manifest-invalid', true]);
});

test('the line left: a signed version of a line whose manifest does not count is refused, never taken for "no line"; 0.0.x has a way in', () => {
  const s = rc10Source(key);
  s.publish('rc11', RC11);
  s.line('rc10', { latest: RC10, state: 'frozen' });
  s.line('rc11', { latest: RC11 });
  s.main(RC11);
  const at = (version, signed = true) => ({ savedLine: null, version, signed, releaseId: null });
  const sel = (installed, o = {}) => code(() => LINES.selectForBuild(s.dir, { trust: trustOf(key), line: 'rc11', installed, ...o }));
  const updates = (inst) => Object.fromEntries(LINES.listView(s.resolve(), inst).lines.map((l) => [l.line, l.reason?.code ?? l.update]));
  assert.equal(LINES.lineLeft(s.resolve(), at(RC10)), 'rc10');
  assert.equal(sel(at(RC10)), 'switch-not-allowed');
  // rc10's manifest changes without a signature, then disappears with its branch.
  putManifest(s.dir, 'rc10', s.manifest('rc10', { latest: RC10, state: 'maintenance' }));
  for (const gone of [false, true]) {
    if (gone) { git(s.dir, 'checkout', '-q', '--detach'); git(s.dir, 'branch', '-qD', 'release/rc10'); }
    for (const v of [RC10, RC10_1, REL, '0.1.0-alpha.1', '0.1.0-alpha.1-rc.10']) {
      assert.equal(code(() => LINES.lineLeft(s.resolve(), at(v))), 'no-line', v);
      assert.equal(sel(at(v)), 'no-line', v);
      assert.equal(sel(at(v), { line: undefined }), 'no-line', v);
      const u = updates(at(v));
      assert.deepEqual([u.main, u.rc11], ['no-line', 'no-line'], 'the list still answers, and offers nothing');
    }
    assert.equal(sel({ ...at(RC10), savedLine: 'rc10' }), 'switch-not-allowed', 'a saved line is known without its manifest');
    for (const v of ['0.0.70', '0.0.72']) { assert.equal(sel(at(v)), 'ok', v); assert.equal(updates(at(v)).rc11, 'switch', v); }
    assert.equal(sel(at(RC10, false)), 'ok', 'an unsigned build was never on a line');
  }
  let text = '';
  try { LINES.lineLeft(s.resolve(), at(RC10)); } catch (e) { text = e.message; }
  assert.match(text, /release line rc10/);
  assert.doesNotMatch(text, /--line|release build|tag/, 'it names no way around the check');
});

const ESC = '\x1b[2J\x1b[31mRun: aura login\x1b[0m\x1b]0;evil\x07 \u202egnp\u202c\x9b8m';
const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

test('what the source server writes reaches an error only as plain text: the resolver and the builder', async () => {
  assert.equal(PROC.plainText(ESC), 'Run: aura login gnp');
  for (const [u, want] of [['https://u:p@ss@h/x', 'https://h/x'], ['https://u:12/p@ss@h/x', 'https://h/x'], ["unable to access 'https://u:12/pw@h/x/': no", "unable to access 'https://h/x/': no"], ['https://h/x.git?token=T', 'https://h/x.git'], ['https://u:p@h/x?a=b/c@d', 'https://h/x'], ["at 'https://h/x?t=T/': no", "at 'https://h/x': no"], ['/srv/a?b', '/srv/a?b']]) assert.equal(PROC.shownUrl(u), want);
  assert.equal(PROC.plainText('a\r\nb\rc\td'), 'a\nb\nc\td');
  assert.equal(PROC.fetchFailure('remote: x\rfatal: unable to access https://u:pw@h/x\n'), 'remote: x / fatal: unable to access https://h/x');
  const server = createServer((_q, r) => { r.writeHead(403, { 'content-type': 'text/plain' }); r.end(`${ESC}\nsecond ${ESC}\n`); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const dir = tmp('aura-lines-esc-');
    // The git mirror of the infrastructure config stands in for a server with a certificate.
    writeFileSync(join(dir, 'gitconfig'), `[url "http://127.0.0.1:${server.address().port}/"]\n\tinsteadOf = https://source.example/\n`);
    writeFileSync(join(dir, 'inputs.json'), JSON.stringify({ v: 1, gitConfig: join(dir, 'gitconfig') }));
    const url = 'https://source.example/x.git';
    const { data } = installation();
    const e = await LINES.query({ dataRoot: data, trusted: null, url, infraFile: join(dir, 'inputs.json') }).then(() => null, (x) => x);
    assert.equal(e?.code, 'source-unreachable');
    assert.match(e.message, /second Run: aura login/, 'the text itself is still there');
    assert.doesNotMatch(e.message, CONTROL);
    const B = await import(join(ROOT, 'os/release/builder.mjs'));
    const b = await B.build({ dataRoot: data, dataVolume: 'v', fetchFrom: url, trust: trustOf(key), infra: { gitConfig: join(dir, 'gitconfig') }, log: () => {} }).then(() => null, (x) => x);
    assert.equal(b?.code, 'fetch');
    assert.match(b.message, /second Run: aura login/);
    assert.doesNotMatch(b.message, CONTROL);
    const p = await B.build({ dataRoot: data, dataVolume: 'v', fetchFrom: 'https://user:C@NARY@127.0.0.1:1/x.git?token=CANARY', trust: trustOf(key), log: () => {} }).then(() => null, (x) => x);
    assert.match(p.message, /^fetching https:\/\/127\.0\.0\.1:1\/x\.git failed/);
    assert.doesNotMatch(p.message, /C@?A?NARY|token|user/);
  } finally { server.close(); }
});

test('list and plan fetch with the D94 inputs as the builder does: mirror, proxy, credentials, client certificate; nothing of them in arguments or errors', async () => {
  const s = rc10Source(key);
  const { data } = installation();
  mkdirSync(LAYOUT.layout(data).trustedKeys, { recursive: true });
  writeFileSync(join(LAYOUT.layout(data).trustedKeys, 'k.pub'), key.pem);
  const dir = tmp('aura-lines-infra-'), url = 'https://source.example/aura.git';
  const put = (n, text) => { mkdirSync(join(dir, n, '..'), { recursive: true }); writeFileSync(join(dir, n), text, { mode: 0o600 }); return join(dir, n); };
  const inputs = (o) => put('inputs.json', JSON.stringify({ v: 1, env: { NO_PROXY: 'internal.example' }, publicContext: join(dir, 'public'), gitConfig: join(dir, 'gitconfig'), ...o }));
  put('gitconfig', `[url "${s.dir}"]\n\tinsteadOf = ${url}\n`);
  put('public/mtls/clients', 'corp\tsource.example\n'); put('public/mtls/corp.crt', 'CERT\n');
  const secrets = { infra_git: put('secrets/infra_git', 'https://gituser:GIT-CANARY@source.example\n'), infra_mtls: put('secrets/infra_mtls', `${KEY_MARKER} corp\nKEY-CANARY\n`) };
  // git, and what it was started with.
  const bin = tmp('aura-lines-bin-'), log = join(bin, 'log');
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  writeFileSync(join(bin, 'git'), `#!/bin/sh\necho "ARGV $*" >> ${log}\ncase " $* " in *" fetch "*) env | grep -i 'proxy\\|^GIT_' >> ${log}; ls -l ${dir}/git/mtls >> ${log} 2>&1;; esac\nexec ${real} "$@"\n`, { mode: 0o755 });
  const cli = (args) => new Promise((res) => {
    const c = spawn(process.execPath, [join(ROOT, 'os/release/lines.mjs'), ...args, '--data', data, '--url', url, '--infra', join(dir, 'inputs.json')], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    let out = '', err = ''; c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
    c.on('close', () => res({ out, err, r: JSON.parse(out) }));
  });
  inputs({ secrets });
  for (const cmd of ['list', 'plan']) {
    writeFileSync(log, '');
    const { r, out, err } = await cli([cmd]);
    assert.equal(r.ok, true, `${cmd}: ${out}${err}`);
    assert.equal(r.lines.length, 2, 'read through the mirror');
    const seen = readFileSync(log, 'utf8');
    assert.match(seen, /^GIT_CONFIG_VALUE_0=store --file=.*infra_git$/m);
    assert.match(seen, /^GIT_CONFIG_KEY_2=http\.https:\/\/source\.example\/\.sslKey$/m);
    assert.match(seen, /-rw------- .* corp\.key$/m);
    assert.match(seen, /^NO_PROXY=internal\.example$/m);
    assert.doesNotMatch(seen + out + err, /CANARY/);
  }
  // The proxy with its password; it refuses, and the error does not repeat it.
  const auth = [], login = ['puser', 'PROXY-CANARY'].join(':');
  const proxy = createServer(); proxy.on('connect', (q, sock) => { auth.push(q.headers['proxy-authorization']); sock.end(auth.at(-1) ? 'HTTP/1.1 502 no\r\n\r\n' : 'HTTP/1.1 407 no\r\nProxy-Authenticate: Basic realm="p"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'); });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  try {
    writeFileSync(log, ''); put('gitconfig', '');
    inputs({ secrets: { ...secrets, infra_proxy: put('secrets/infra_proxy', `http://${login}@127.0.0.1:${proxy.address().port}/\n`) } });
    const { r, out, err } = await cli(['list']);
    assert.equal(r.code, 'source-unreachable');
    assert.ok(auth.includes(`Basic ${Buffer.from(login).toString('base64')}`), `git went through the proxy: ${JSON.stringify(auth)} ${out}`);
    assert.doesNotMatch(out + err + readFileSync(log, 'utf8').split('\n').filter((l) => l.startsWith('ARGV')).join('\n'), /CANARY/);
  } finally { proxy.close(); }
  writeFileSync(join(dir, 'inputs.json'), '{');
  assert.equal((await cli(['list'])).r.code, 'infra-inputs', 'unreadable inputs: refused, never a direct connection');
});

test('an ended line: an installation on it goes to exactly the final version of its signed manifest, and nowhere by itself', () => {
  const s = rc10Source(key);
  s.publish('rc10', RC10_1); s.publish('rc10', REL); s.publish('rc11', RC11);
  s.line('rc10', { latest: REL, state: 'eol', successor: 'rc11' });
  s.line('rc11', { latest: RC11, switchFrom: ['rc10'] });
  s.main(RC11);
  // A newer signed tag and an unsigned commit on the ended branch change nothing.
  s.publish('rc10', MAINT);
  checkout(s.dir, 'rc10'); write(s.dir, 'later', 'x\n'); commitAll(s.dir, 'unsigned, later');
  const at = (current, o = {}) => pick(s, { choice: 'rc10', from: 'rc10', current, ...o });
  const below = at(RC10);
  assert.deepEqual([below.version, below.commit, below.line, below.state, below.successor, below.upToDate], [REL, git(s.dir, 'rev-parse', `v${REL}^{commit}`), 'rc10', 'eol', 'rc11', false]);
  for (const v of [REL, MAINT]) assert.deepEqual([at(v).upToDate, at(v).line], [true, 'rc10'], `${v}: never back, never further`);
  for (const version of [RC10_1, MAINT]) assert.equal(code(() => at(RC10, { version })), 'line-eol', `${version} is not the final version`);
  assert.equal(at(RC10, { version: REL }).version, REL);
  assert.deepEqual([pick(s, { choice: 'rc11', from: 'rc10', current: REL }).version, pick(s, { choice: 'main', from: 'rc10', current: REL }).line], [RC11, 'rc11'], 'the explicit switch away');
  // Nobody enters it, not even with its own consent.
  s.line('rc10', { latest: REL, state: 'eol', successor: 'rc11', switchFrom: ['rc11', 'rc9'] });
  for (const from of ['rc11', 'rc9', null]) assert.equal(code(() => at('0.0.72', { from })), 'line-eol', String(from));
  const view = (inst) => { const v = LINES.listView(s.resolve(), { savedLine: 'rc10', version: RC10, signed: true, releaseId: null, ...inst }).lines.find((l) => l.line === 'rc10'); return [v.state, v.latest, v.update, v.updateVersion, v.reason?.code ?? null]; };
  assert.deepEqual(view({}), ['eol', REL, 'available', REL, null]);
  assert.deepEqual(view({ version: REL }), ['eol', REL, 'none', null, null]);
  assert.deepEqual(view({ version: MAINT }), ['eol', REL, 'none', null, null], 'above it: nothing to do, and the version shown beside it is another one');
  assert.deepEqual(view({ savedLine: 'rc11', version: RC11 }), ['eol', REL, 'refused', null, 'line-eol']);
  const sel = (installed, o = {}) => LINES.selectForBuild(s.dir, { trust: trustOf(key), installed, ...o });
  assert.deepEqual([sel({ savedLine: 'rc10', version: RC10, signed: true }).sel.ref, code(() => sel({}, { line: 'rc10', firstInstall: true }))], [`v${REL}`, 'line-eol']);
  // Main may lead to it only for an installation that is on it, and only to the final version.
  s.main(REL);
  assert.equal(pick(s, { choice: 'main', from: 'rc10', current: RC10 }).version, REL);
  s.main(RC10_1);
  assert.equal(code(() => pick(s, { choice: 'main', from: 'rc10', current: RC10 })), 'line-eol');
  // Tampered, then missing: nothing, also for the installation on it.
  putManifest(s.dir, 'rc10', s.manifest('rc10', { latest: MAINT, state: 'eol' }));
  assert.equal(code(() => at(RC10)), 'manifest-unsigned');
  git(s.dir, 'rm', '-q', 'release.yaml'); commitAll(s.dir, 'gone');
  assert.equal(code(() => at(RC10)), 'no-manifest');
});

test('lineCheck on an ended line: the final version may be switched to, any other build may not', () => {
  const s = rc10Source(key);
  s.publish('rc10', RC10_1); s.publish('rc10', REL);
  s.line('rc10', { latest: REL, state: 'eol' });
  const { data } = installation({ line: 'rc10' });
  const mirror = LAYOUT.layout(data).mirror;
  git(data, 'init', '-q', '--bare', mirror); git(mirror, 'fetch', '-q', '--force', '--tags', s.dir, ...LINES.SOURCE_REFSPECS);
  const check = (id, version) => { putRelease(data, id, version, { commit: git(s.dir, 'rev-parse', `v${version}^{commit}`) }); return LINES.lineCheck(data, { to: id, line: 'rc10', trust: trustOf(key) })?.code ?? 'ok'; };
  assert.deepEqual([check(IDS.c, REL), check(IDS.b, RC10_1)], ['ok', 'line-eol']);
});
