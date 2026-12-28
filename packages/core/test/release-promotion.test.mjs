// Promotion (release lines, owner 2026-12-28): one commit signed as a candidate and later as the release. The tool
// (tools/release/cut.mjs promote, tag) and the installation, which reuses the build it has only when nothing differs.
// Throwaway repositories and keys; docker is a fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { CUT, ROOT, SIGN, V, commitAll, git, release, throwawayKey, tmp, trustOf, write } from './release-fixtures.mjs';
import { auraSource, fakeDocker } from './release-builder-fixtures.mjs';
import { TOOL, lineSource } from './release-lines-fixtures.mjs';

const B = await import(join(ROOT, 'os/release/builder.mjs'));
const LAYOUT = await import(join(ROOT, 'os/release/layout.mjs'));
const CAND = '0.1.0-alpha.rc.10', REL = '0.1.0-alpha.release';
const code = (f) => { try { f(); } catch (e) { return e.code; } return null; };

function keysOf(key) { const d = tmp('aura-prom-keys-'); writeFileSync(join(d, 'k.pub'), key.pem); return [d]; }
function sign(dir, r, key) {
  const sig = join(tmp('aura-prom-sig-'), 'release-meta.sig');
  writeFileSync(sig, SIGN.signMetaBytes(readFileSync(r.metaFile), key.privateKey));
  return CUT.tag({ repo: dir, meta: r.metaFile, sig, keys: keysOf(key) });
}
function promote(dir, key, version = REL, from = `v${CAND}`) {
  return sign(dir, CUT.promote({ repo: dir, version, from, keyId: key.keyId, out: tmp('aura-prom-out-'), keys: keysOf(key) }), key);
}

test('the tool: the same commit and tree get a second signature, without a commit; the security fields are the candidate\'s', () => {
  const key = throwawayKey();
  const s = lineSource(key);
  const c = s.publish('rc10', CAND, { securityUpdate: true, severity: 'high', advisories: ['AURA-T-1'], minFrom: '0.0.40' });
  const head = git(s.dir, 'rev-parse', 'HEAD');
  const r = promote(s.dir, key);
  assert.equal(git(s.dir, 'rev-parse', 'HEAD'), head);
  assert.equal(git(s.dir, 'status', '--porcelain'), '');
  assert.deepEqual([r.commit, r.push], [c.commit, [`v${REL}`]], 'only the tag is new, and never main by habit');
  const v = V.verifyTag(s.dir, `v${REL}`, trustOf(key));
  assert.deepEqual([v.meta.commit, v.meta.gitTree, v.meta.securityUpdate, v.meta.severity, v.meta.advisories, v.meta.minFrom],
    [c.meta.commit, c.meta.gitTree, true, 'high', ['AURA-T-1'], '0.0.40']);
  // The line announces it as a release.
  s.line('rc10', { latest: REL, state: 'maintenance' });
  assert.deepEqual([s.row('rc10').version ?? s.row('rc10').latest?.version, TOOL.latestOf(s.dir, `v${REL}`).qualification], [REL, 'release']);
});

test('the tool refuses: no signed candidate, another key, another series, not newer, candidate to candidate, changed security fields, a hand-made second version', () => {
  const key = throwawayKey(), other = throwawayKey();
  const s = lineSource(key);
  s.publish('rc10', CAND);
  const p = (version, from = `v${CAND}`) => code(() => CUT.promote({ repo: s.dir, version, from, keyId: key.keyId, out: tmp('aura-prom-out-') }));
  assert.equal(p(REL, 'v0.1.0-alpha.rc.99'), 'candidate');
  assert.equal(p('0.2.0-alpha.release'), 'promotion');
  assert.equal(p('0.1.0-alpha.rc.11'), 'promotion');
  assert.equal(p('0.1.0-alpha.1'), 'promotion');
  assert.equal(CUT.main(['promote', REL, '--from', `v${CAND}`, '--key-id', key.keyId, '--repo', s.dir, '--security']), 1);
  // A candidate whose tag was signed by a key nobody here trusts.
  const forged = { ...V.verifyTag(s.dir, `v${CAND}`, trustOf(key)).meta, version: '0.1.0-alpha.rc.12', keyId: other.keyId };
  const bytes = Buffer.from(JSON.stringify(forged));
  const f = join(tmp(), 'm'); writeFileSync(f, V.tagMessage(bytes, SIGN.signMetaBytes(bytes, other.privateKey)));
  git(s.dir, 'tag', '-a', '--cleanup=verbatim', '-F', f, 'v0.1.0-alpha.rc.12', forged.commit);
  assert.ok(p(REL, 'v0.1.0-alpha.rc.12'));
  git(s.dir, 'tag', '-d', 'v0.1.0-alpha.rc.12');
  // Metadata made by hand for a commit that carries a version already.
  const { meta } = V.verifyTag(s.dir, `v${CAND}`, trustOf(key));
  const file = join(tmp('aura-prom-hand-'), 'release-meta.json');
  writeFileSync(file, JSON.stringify(CUT.buildMeta({ version: '0.1.0-alpha.rc.11', commit: meta.commit, gitTree: meta.gitTree, keyId: key.keyId })));
  assert.equal(code(() => sign(s.dir, { metaFile: file }, key)), 'promotion');
  assert.equal(git(s.dir, 'tag', '-l', 'v*'), `v${CAND}`, 'no refused version left a tag');
});

test('cut on a line\'s branch: its own RC number only', () => {
  const key = throwawayKey();
  const s = lineSource(key);
  git(s.dir, 'checkout', '-qb', 'release/rc10');
  const cut = (version) => CUT.cut({ repo: s.dir, version, keyId: key.keyId, out: tmp('aura-prom-out-') });
  assert.equal(code(() => cut('0.2.0-alpha.rc.11')), 'branch');
  const r = cut(CAND);
  assert.deepEqual(sign(s.dir, r, key).push, ['release/rc10', `v${CAND}`]);
  git(s.dir, 'checkout', '-qb', 'feature/x');
  assert.equal(code(() => cut('0.1.0-alpha.rc.10.1')), 'branch');
});

/** An installation that built and runs the candidate; `go` builds ref with the fake docker. */
async function installed() {
  const key = throwawayKey();
  const src = auraSource(key, { version: '0.0.2' });
  git(src.dir, 'checkout', '-qb', 'release/rc10');
  write(src.dir, 'CODE', 'candidate\n'); commitAll(src.dir, 'code');
  release(src.dir, CAND, key, { allowBranch: true });
  const data = tmp('aura-prom-data-');
  const fake = fakeDocker(data);
  const lines = [];
  const go = async (o = {}, env = {}) => {
    const all = { ...fake.env, ...env }, saved = {};
    for (const k of Object.keys(all)) { saved[k] = process.env[k]; process.env[k] = all[k]; }
    try { return await B.build({ dataRoot: data, dataVolume: 'v', fetchFrom: src.dir, trust: trustOf(key), log: (l) => lines.push(l), ...o }); }
    finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
  };
  const first = await go({ ref: `v${CAND}`, firstInstall: true });
  const L = LAYOUT.layout(data);
  return { key, src, data, go, first, L, lines, builds: () => fake.calls().split('\n').filter((l) => /build\.sh/.test(l)).length };
}
const treeOf = (d) => `sha256:${V.gitTreeOfDir(d, { algo: 'sha256', skip: ['release.json', '.complete'] })}`;

test('the installation: identical inputs reuse the build; the record names both versions and both signatures', async () => {
  const s = await installed();
  promote(s.src.dir, s.key);
  const before = s.builds();
  const r = await s.go({ ref: `v${REL}` });
  assert.equal(s.builds(), before, 'nothing was built');
  assert.notEqual(r.id, s.first.id);
  const dir = s.L.release(r.id), rec = JSON.parse(readFileSync(join(dir, 'release.json'), 'utf8'));
  assert.deepEqual([rec.version, rec.commit, rec.provenance, rec.treeDigest], [REL, s.first.release.commit, 'upstream-signed', s.first.release.treeDigest]);
  assert.deepEqual(rec.builtFrom, { id: s.first.id, version: CAND, metaDigest: s.first.release.meta.metaDigest, builtAt: s.first.release.builtAt, builderJob: s.first.job });
  assert.notEqual(rec.meta.metaDigest, rec.builtFrom.metaDigest);
  assert.equal(treeOf(dir), rec.treeDigest);
  assert.deepEqual(rec.components, JSON.parse(readFileSync(s.L.release(s.first.id) + '/release.json', 'utf8')).components);
  assert.ok(existsSync(join(dir, '.complete')));
  assert.equal((statSync(dir).mode | statSync(join(dir, 'package.json')).mode) & 0o222, 0, 'read-only');
  assert.equal(treeOf(s.L.release(s.first.id)), s.first.release.treeDigest, 'the candidate is untouched');
  assert.equal(JSON.parse(readFileSync(s.L.release(s.first.id) + '/release.json', 'utf8')).version, CAND);
  const job = JSON.parse(readFileSync(s.L.job(r.job), 'utf8'));
  assert.deepEqual(['deps', 'build', 'check', 'manifest'].map((k) => job.steps.find((x) => x.key === k).status), ['skipped', 'skipped', 'skipped', 'done']);
});

test('the installation: another composition or changed files are built as usual, and it says so; another commit is just built', async () => {
  const s = await installed();
  promote(s.src.dir, s.key);
  let n = s.builds();
  const server = await s.go({ ref: `v${REL}`, composition: 'server' });
  assert.ok(s.builds() > n);
  assert.equal('builtFrom' in server.release, false);
  assert.match(s.lines.join('\n'), /built before, but not from the same inputs.*composition desktop → server/);
  // The candidate's files changed on disk.
  const f = join(s.L.release(s.first.id), 'README.md');
  execFileSync('chmod', ['-R', 'u+w', s.L.release(s.first.id)]);
  writeFileSync(f, 'changed\n');
  n = s.builds();
  const desk = await s.go({ ref: `v${REL}` });
  assert.ok(s.builds() > n);
  assert.equal('builtFrom' in desk.release, false);
  assert.match(s.lines.join('\n'), /its files are not the recorded ones/);
  s.lines.length = 0;
  write(s.src.dir, 'CODE', 'next\n'); commitAll(s.src.dir, 'next');
  release(s.src.dir, '0.1.1-alpha.release', s.key, { allowBranch: true });
  const next = await s.go({ ref: 'v0.1.1-alpha.release' });
  assert.equal('builtFrom' in next.release, false);
  assert.doesNotMatch(s.lines.join('\n'), /built before/);
});

test('a build is reused only when everything it was made from is the same: each input alone makes it another build', async () => {
  const s = await installed();
  const file = join(s.L.release(s.first.id), 'release.json');
  const rec = JSON.parse(readFileSync(file, 'utf8'));
  const same = { id: 'the-new-one', commit: rec.commit, gitTree: rec.gitTree, seriesDigest: rec.series.digest, composition: rec.composition, infraDigest: rec.infraDigest, images: rec.images, inputs: rec.inputs };
  assert.equal(B.promotableBuild(s.data, same).from?.id, s.first.id);
  const refused = (o, why) => {
    const r = B.promotableBuild(s.data, { ...same, ...o });
    assert.equal(r.from, null, String(why));
    assert.match(r.differs.join('\n'), why);
  };
  refused({ gitTree: '0'.repeat(40) }, /tree /);
  refused({ seriesDigest: `sha256:${'1'.repeat(64)}` }, /patch series .* → sha256:1/);
  refused({ infraDigest: `sha256:${'2'.repeat(64)}` }, /infrastructure none → sha256:2/);
  for (const k of ['base', 'shell', 'target']) refused({ images: { ...rec.images, [k]: 'aura-other:1' } }, new RegExp(`image ${k} .* → aura-other:1`));
  const i = rec.inputs;
  refused({ inputs: { ...i, lockfileHash: 'other' } }, /lockfile .* → other/);
  refused({ inputs: { ...i, packageManager: 'pnpm@0' } }, /packageManager .* → pnpm@0/);
  for (const k of ['base', 'shell']) {
    refused({ inputs: { ...i, node: { ...i.node, [k]: 'v0.0.1' } } }, new RegExp(`node\\(${k}\\) .* → v0\\.0\\.1`));
    refused({ inputs: { ...i, images: { ...i.images, [k]: 'sha256:other' } } }, new RegExp(`image\\(${k}\\) .* → sha256:other`));
  }
  refused({ inputs: { ...i, from: { ...i.from, 'node:other': 'sha256:other' } } }, /base image node:other none → sha256:other/);
  // An unsigned build of the same commit is never the build of a signed release.
  execFileSync('chmod', ['-R', 'u+w', s.L.release(s.first.id)]);
  writeFileSync(file, JSON.stringify({ ...rec, meta: { ...rec.meta, signed: false } }));
  assert.deepEqual(B.promotableBuild(s.data, same), { from: null, differs: [] });
});

test('what a build step prints reaches the failure of the job as plain text only', async () => {
  const s = await installed();
  const e = await s.go({ ref: `v${CAND}`, composition: 'server' }, { FAKE_FAIL_BUILD: '1 \x1b[31mred\x1b]0;evil\x07\x9b8m end' }).then(() => null, (x) => x);
  assert.equal(e?.code, 'build');
  assert.match(e.message, /compile error red end/);
  assert.doesNotMatch(e.message, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
  const jobs = join(s.data, 'aura/release/jobs');
  const job = readdirSync(jobs).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(jobs, f), 'utf8'))).find((j) => j.phase === 'failed');
  assert.equal(job.error, e.message);
});
