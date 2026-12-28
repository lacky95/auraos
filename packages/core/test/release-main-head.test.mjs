// @security-test inv.release-line-authentic
// The new head of main (tools/release/main-head.mjs), and what it means for a Developer checkout: its update
// (os/release/lines.mjs developer) and its switch to the Normal layout. Throwaway repositories and keys.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, SIGN, V, commitAll, git, makeRepo, throwawayKey, tmp, write } from './release-fixtures.mjs';
import { LINES, TOOL, lineSource, putManifest } from './release-lines-fixtures.mjs';
import { developerLineCheck, toNormalSource } from '../dist/updater/SelfUpdater.js';

const MH = await import(join(ROOT, 'tools/release/main-head.mjs'));
const RC10 = '0.1.0-alpha.rc.10', REL = '0.1.0-alpha.release', RC11 = '0.2.0-alpha.rc.11';
const code = (f) => { try { f(); } catch (e) { return e.code; } return null; };

/** main at 0.0.1 without a manifest, rc10 published on its branch. */
function source() {
  const key = throwawayKey();
  const s = lineSource(key);
  s.publish('rc10', RC10);
  s.line('rc10', { latest: RC10 });
  return s;
}
function sign(s, bytes) {
  const keys = tmp('aura-mh-keys-'); writeFileSync(join(keys, 'k.pub'), s.key.pem);
  return TOOL.tag({ repo: s.dir, docBytes: bytes, sigBytes: SIGN.signLineBytes(bytes, s.key.privateKey), keys: [keys] });
}
const build = (s, version) => MH.buildMainHead({ repo: s.dir, version, keyId: s.key.keyId });
/** Build, sign, check, and move the throwaway main (the owner's push). */
function moveMain(s, version) {
  const r = build(s, version);
  sign(s, r.bytes);
  MH.checkMainHead({ repo: s.dir, commit: r.commit });
  git(s.dir, 'checkout', '-q', '--detach');
  git(s.dir, 'update-ref', 'refs/heads/main', r.commit);
  return r;
}

test('the new head: the version\'s tree but for release.yaml, old main then the version as parents, no ref and no hook; installations accept it', () => {
  const s = source();
  const old = git(s.dir, 'rev-parse', 'main');
  mkdirSync(join(s.dir, '.git/hooks'), { recursive: true });
  for (const h of ['pre-commit', 'commit-msg', 'post-commit']) writeFileSync(join(s.dir, '.git/hooks', h), '#!/bin/sh\ntouch "$(git rev-parse --git-dir)/hook-ran"; exit 1\n', { mode: 0o755 });
  const r = build(s, RC10);
  assert.equal(git(s.dir, 'rev-parse', 'main'), old, 'main did not move');
  assert.throws(() => readFileSync(join(s.dir, '.git/hook-ran')));
  assert.equal(git(s.dir, 'status', '--porcelain'), '');
  rmSync(join(s.dir, '.git/hooks'), { recursive: true });
  assert.deepEqual(git(s.dir, 'rev-list', '--parents', '-n1', r.commit).split(' ').slice(1), [old, git(s.dir, 'rev-parse', `v${RC10}^{commit}`)]);
  assert.equal(git(s.dir, 'diff', '--name-only', `v${RC10}`, r.commit), 'release.yaml');
  assert.equal(code(() => MH.checkMainHead({ repo: s.dir, commit: r.commit })), 'manifest-unsigned');
  assert.equal(sign(s, r.bytes).tag, 'line/main/1');
  assert.equal(MH.checkMainHead({ repo: s.dir, commit: r.commit }).version, RC10);
  git(s.dir, 'checkout', '-q', '--detach'); git(s.dir, 'update-ref', 'refs/heads/main', r.commit);
  assert.equal(s.row('main').error, null);
  assert.deepEqual([s.row('main').latest.version, s.row('main').originLine], [RC10, 'rc10']);
  // The next one: a rising serial on top of this one.
  s.publish('rc10', '0.1.0-alpha.rc.10.1'); s.line('rc10', { latest: '0.1.0-alpha.rc.10.1' });
  const n = moveMain(s, '0.1.0-alpha.rc.10.1');
  assert.deepEqual([n.serial, n.old], [2, r.commit]);
  assert.equal(s.row('main').error, null);
  assert.equal(code(() => build(s, RC10)), 'downgrade');
});

test('refused: an extra changed file, a missing or swapped parent, another tree in the manifest, an older serial, an unsigned version, an untrusted key', () => {
  const s = source();
  const old = git(s.dir, 'rev-parse', 'main');
  const p = git(s.dir, 'rev-parse', `v${RC10}^{commit}`);
  const good = build(s, RC10);
  const yaml = git(s.dir, 'show', `${good.commit}:release.yaml`);
  const check = (commit) => code(() => MH.checkMainHead({ repo: s.dir, commit, old, signed: false }));
  /** A commit made by hand: P's tree with the given files over it. */
  const make = (files, parents) => {
    const env = { ...process.env, GIT_INDEX_FILE: join(tmp('aura-mh-idx-'), 'i') };
    const g = (args, input) => execFileSync('git', ['-C', s.dir, ...args], { env, input, stdio: ['pipe', 'pipe', 'pipe'] }).toString().trim();
    g(['read-tree', p]);
    for (const [f, text] of Object.entries(files)) g(['update-index', '--add', '--cacheinfo', `100644,${g(['hash-object', '-w', '--stdin'], text)},${f}`]);
    return g(['commit-tree', g(['write-tree']), ...parents.flatMap((x) => ['-p', x]), '-m', 'x']);
  };
  assert.equal(check(make({ 'release.yaml': `${yaml}\n` }, [old, p])), null);
  assert.equal(check(make({ 'release.yaml': `${yaml}\n`, CODE: 'other\n' }, [old, p])), 'main-tree');
  assert.equal(check(make({ 'release.yaml': `${yaml}\n`, extra: 'x\n' }, [old, p])), 'main-tree');
  for (const parents of [[old], [p], [p, old], [old, p, git(s.dir, 'rev-parse', 'release/rc10')]]) assert.equal(check(make({ 'release.yaml': `${yaml}\n` }, parents)), 'main-parents');
  const tree = git(s.dir, 'rev-parse', `${p}^{tree}`);
  assert.equal(check(make({ 'release.yaml': `${yaml.replace(`tree: ${tree}`, `tree: ${git(s.dir, 'rev-parse', `${old}^{tree}`)}`)}\n` }, [old, p])), 'latest-mismatch');
  assert.ok(check(make({}, [old, p])));
  // Serial 1 is used by the signed one; signing it again is refused too.
  sign(s, good.bytes);
  assert.equal(check(make({ 'release.yaml': `${yaml}\n` }, [old, p])), 'serial');
  assert.ok(code(() => sign(s, good.bytes)));
  git(s.dir, 'tag', 'v0.1.0-alpha.rc.10.5', p);
  assert.ok(code(() => build(s, '0.1.0-alpha.rc.10.5')));
  const other = throwawayKey();
  s.publish('rc10', '0.1.0-alpha.rc.10.6', { key: other });
  assert.ok(code(() => build(s, '0.1.0-alpha.rc.10.6')), 'a key the old main does not trust');
});

/** A Developer checkout of the source's main; `update` is the check the preflight and the updater script run. */
function developer(s) {
  const ws = join(tmp('aura-mh-ws-'), 'ws');
  execFileSync('git', ['clone', '-q', '-b', 'main', s.dir, ws], { stdio: 'pipe' });
  // The rules run from the checkout, as in the product.
  const data = tmp('aura-mh-data-');
  return () => {
    const show = (f) => { try { return git(ws, 'show', `HEAD:${f}`); } catch { return ''; } };
    git(ws, 'fetch', '-q', s.dir, 'main');
    const to = git(ws, 'rev-parse', 'FETCH_HEAD');
    let stdout;
    try {
      stdout = execFileSync(process.execPath, [join(ROOT, 'os/release/lines.mjs'), 'developer', '--data', data, '--workspace', ws, '--url', s.dir, '--to', to],
        { env: { ...process.env, FROM_PKG: show('package.json'), FROM_MANIFEST: show('release.yaml') }, stdio: 'pipe' }).toString();
    } catch (e) { stdout = String(e.stdout); }
    const r = JSON.parse(stdout);
    if (r.ok) git(ws, 'merge', '-q', '--ff-only', to);
    return r;
  };
}

test('Developer update: goes on within its line, stops when main recommends the next line or an older version; no manifest at all: as today, with a notice', () => {
  const s = lineSource(throwawayKey());
  git(s.dir, 'checkout', '-q', 'main');
  write(s.dir, 'package.json', '{ "version": "0.1.0-alpha.1" }\n'); commitAll(s.dir, 'alpha.1');
  const update = developer(s);
  write(s.dir, 'x', '1\n'); commitAll(s.dir, 'development');
  const before = update();
  assert.deepEqual([before.ok, /no release line manifest/.test(before.notice)], [true, true]);
  s.publish('rc10', RC10); s.line('rc10', { latest: RC10 });
  assert.equal(update().code, 'no-manifest', 'a line has one, main does not: fail closed');
  moveMain(s, RC10);
  assert.deepEqual(update(), { ok: true, notice: null });
  s.publish('rc10', REL); s.line('rc10', { latest: REL, state: 'maintenance', successor: 'rc11' });
  moveMain(s, REL);
  assert.equal(update().ok, true);
  s.publish('rc11', RC11); s.line('rc11', { latest: RC11, switchFrom: ['rc10'] });
  moveMain(s, RC11);
  const next = update();
  assert.equal(next.code, 'switch-not-allowed');
  assert.match(next.message, /on release line rc10, and main now recommends 0\.2\.0-alpha\.rc\.11 of rc11/);
});

test('Developer update: main at a version older than the checkout is refused; a moved source too', () => {
  const s = source();
  moveMain(s, RC10);
  git(s.dir, 'checkout', '-q', '--detach');
  const to = git(s.dir, 'rev-parse', 'main');
  const run = (o) => { try { return JSON.parse(execFileSync(process.execPath, [join(ROOT, 'os/release/lines.mjs'), 'developer', '--data', tmp(), '--workspace', s.dir, '--url', s.dir, '--to', o.to ?? to], { env: { ...process.env, FROM_PKG: JSON.stringify({ version: o.from }), FROM_MANIFEST: '' }, stdio: 'pipe' })); } catch (e) { return JSON.parse(String(e.stdout)); } };
  assert.equal(run({ from: '0.1.0-alpha.1' }).ok, true);
  assert.equal(run({ from: '0.1.0-alpha.rc.10.4' }).code, 'downgrade');
  assert.equal(run({ from: '0.0.99' }).code, 'no-line');
  assert.equal(run({ from: '0.1.0-alpha.1', to: 'a'.repeat(40) }).code, 'latest-mismatch');
  assert.equal(developerLineCheck(tmp(), tmp(), { url: s.dir, to, fromPkg: '', fromManifest: '' }).ok, false, 'a checkout without the rules refuses');
});

test('Developer → Normal: older code than the running one is refused, by version and by data format; the same or newer goes on', () => {
  const ws = makeRepo();
  // The switch needs an update source: a checkout without a remote is refused before any version is compared.
  git(ws, 'remote', 'add', 'origin', 'https://github.com/example/auraos.git');
  const put = (version, persistedFormat) => {
    write(ws, 'package.json', JSON.stringify({ version }));
    write(ws, 'os/release/persisted-format.json', JSON.stringify({ persistedFormat, migrations: [] }));
    for (const f of ['os/release/floor.mjs', 'os/release-verify.mjs', 'os/main-module.mjs']) write(ws, f, readFileSync(join(ROOT, f), 'utf8'));
    commitAll(ws, `${version} ${persistedFormat}`);
  };
  put(REL, 1);
  const at = (version, persistedFormat = 1) => toNormalSource(ws, 15_000, { version, persistedFormat });
  assert.equal(at(REL).ok, true);
  assert.equal(at(RC10).ok, true, 'newer code than the running one');
  assert.match(at(RC11).reason, /checkout is 0\.1\.0-alpha\.release, but AuraOS runs 0\.2\.0-alpha\.rc\.11 .*never started on newer data/);
  assert.match(at(REL, 2).reason, /data format 1, but AuraOS runs with format 2/);
  assert.equal(toNormalSource(ws, 15_000, { version: null, persistedFormat: null }).ok, true, 'nothing to compare with');
});

test('Developer update: only the commit main\'s manifest was signed for; an unsigned one on top, whatever its tree, is refused', () => {
  const s = lineSource(throwawayKey());
  git(s.dir, 'checkout', '-q', 'main');
  write(s.dir, 'package.json', '{ "version": "0.1.0-alpha.1" }\n'); commitAll(s.dir, 'alpha.1');
  const older = git(s.dir, 'rev-parse', 'main');
  const update = developer(s);
  s.publish('rc10', RC10); s.line('rc10', { latest: RC10, state: 'frozen' });
  s.publish('rc11', RC11); s.line('rc11', { latest: RC11 });
  const { commit: signed } = moveMain(s, RC10);
  /** The tree of `rev` with main's signed release.yaml, as an unsigned commit on top of the signed head. */
  const onTop = (rev) => {
    const env = { ...process.env, GIT_INDEX_FILE: join(tmp('aura-mh-idx-'), 'i') };
    const g = (...args) => execFileSync('git', ['-C', s.dir, ...args], { env, stdio: 'pipe' }).toString().trim();
    g('read-tree', rev);
    g('update-index', '--add', '--cacheinfo', `100644,${g('rev-parse', `${signed}:release.yaml`)},release.yaml`);
    return g('commit-tree', g('write-tree'), '-p', signed, '-m', 'unsigned');
  };
  for (const [what, rev] of [['another line', `v${RC11}`], ['older', older], ['the same', signed]]) {
    const commit = onTop(rev);
    git(s.dir, 'update-ref', 'refs/heads/main', commit);
    assert.equal(s.row('main').error, null, `${what}: the manifest itself still counts`);
    const r = update();
    assert.deepEqual([r.ok, r.code], [false, 'manifest-unsigned'], what);
    assert.match(r.message, new RegExp(`head of main ${commit.slice(0, 12)} is not signed`));
    // The maintainer's tool says the same of such a head.
    assert.equal(code(() => MH.checkMainHead({ repo: s.dir, commit, old: signed })), 'main-parents', what);
  }
  git(s.dir, 'update-ref', 'refs/heads/main', signed);
  assert.equal(update().ok, true);
});

test('main-head.mjs check: a head with every other condition right, but signed for another commit, is refused', () => {
  const s = source();
  const r = build(s, RC10);
  sign(s, r.bytes);
  const [old, p] = git(s.dir, 'rev-list', '--parents', '-n1', r.commit).split(' ').slice(1);
  const twin = git(s.dir, 'commit-tree', `${r.commit}^{tree}`, '-p', old, '-p', p, '-m', 'the same tree and parents');
  assert.equal(code(() => MH.checkMainHead({ repo: s.dir, commit: twin })), 'manifest-mismatch');
  assert.equal(code(() => MH.checkMainHead({ repo: s.dir, commit: r.commit })), null);
});

/** `lines.mjs developer` from a checkout, with the address its fetch used. Async: a test's own server may answer it. */
const developerCli = (ws, url, to, env = {}) => new Promise((res) => {
  const c = spawn(process.execPath, [join(ROOT, 'os/release/lines.mjs'), 'developer', '--data', tmp(), '--workspace', ws, '--url', url, '--to', to],
    { env: { ...process.env, FROM_PKG: git(ws, 'show', 'HEAD:package.json'), FROM_MANIFEST: '', ...env } });
  let out = ''; c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { out += d; });
  c.on('close', () => res({ out, ...JSON.parse(out) }));
});
/** The source at rc10 with a signed main, and a checkout (made by `clone`) one version behind that has fetched it. */
function behind(clone = []) {
  const s = lineSource(throwawayKey());
  git(s.dir, 'checkout', '-q', 'main');
  write(s.dir, 'package.json', '{ "version": "0.1.0-alpha.1" }\n'); commitAll(s.dir, 'alpha.1');
  const ws = join(tmp('aura-mh-own-'), 'ws');
  execFileSync('git', ['clone', '-q', '-b', 'main', ...clone, clone.length ? `file://${s.dir}` : s.dir, ws], { stdio: 'pipe' });
  s.publish('rc10', RC10); s.line('rc10', { latest: RC10 });
  const { commit: to } = moveMain(s, RC10);
  git(ws, 'fetch', '-q', s.dir, 'main');
  return { s, ws, to };
}

test('Developer update: judged is the commit the checkout fetched, whatever main is by now; the checkout stays as it is', async () => {
  const { s, ws, to } = behind();
  const seen = () => [readFileSync(join(ws, '.git/FETCH_HEAD'), 'utf8'), git(ws, 'for-each-ref'), git(ws, 'config', '--list')];
  const before = seen();
  const onTop = git(s.dir, 'commit-tree', `${to}^{tree}`, '-p', to, '-m', 'unsigned');
  git(s.dir, 'update-ref', 'refs/heads/main', onTop);
  assert.equal((await developerCli(ws, s.dir, to)).ok, true, 'main moved to an unsigned commit after the fetch');
  assert.deepEqual(seen(), before);
  assert.equal((await developerCli(ws, s.dir, onTop)).code, 'latest-mismatch', 'a commit the checkout never fetched');
  git(ws, 'fetch', '-q', s.dir, 'main');
  assert.equal((await developerCli(ws, s.dir, onTop)).code, 'manifest-unsigned');
  git(s.dir, 'update-ref', 'refs/heads/main', to);
  s.publish('rc10', '0.1.0-alpha.rc.10.1'); s.line('rc10', { latest: '0.1.0-alpha.rc.10.1' });
  moveMain(s, '0.1.0-alpha.rc.10.1');
  assert.equal((await developerCli(ws, s.dir, to)).code, 'manifest-replayed', 'a newer signed main exists: check again');
  const shallow = behind(['--depth', '1']);
  assert.ok(existsSync(join(shallow.ws, '.git/shallow')));
  assert.equal((await developerCli(shallow.ws, shallow.s.dir, shallow.to)).ok, true, 'a shallow checkout');
});

test('Developer update: the lines are read with the checkout\'s own git config (insteadOf, headers, credential helper, proxy), over http too; nothing of it is shown', async () => {
  const { s, ws, to } = behind();
  const url = 'http://source.example/aura.git';
  git(ws, 'config', `url.${s.dir}.insteadOf`, url);
  assert.deepEqual([(await developerCli(ws, url, to)).ok, (await developerCli(ws, 'https://elsewhere.example.invalid/x', to)).code], [true, 'source-unreachable']);
  git(ws, 'config', '--unset', `url.${s.dir}.insteadOf`);

  const seen = [];
  const server = createServer((q, r) => { seen.push(q); r.writeHead(q.headers.authorization ? 403 : 401, { 'www-authenticate': 'Basic realm="x"' }); r.end(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const at = `127.0.0.1:${server.address().port}`;
    const global = join(tmp('aura-mh-global-'), 'gitconfig');
    writeFileSync(global, '[http]\n\textraHeader = X-Global: G-CANARY\n');
    git(ws, 'config', 'http.extraHeader', 'X-Own: H-CANARY');
    git(ws, 'config', 'credential.helper', '!f() { echo username=u; echo password=P-CANARY; }; f');
    const noProxy = { GIT_CONFIG_GLOBAL: global, http_proxy: '', HTTP_PROXY: '', all_proxy: '', no_proxy: '', NO_PROXY: '' };
    const r = await developerCli(ws, `http://${at}/aura.git`, to, noProxy);
    assert.equal(r.code, 'source-unreachable');
    assert.ok(seen.some((q) => q.headers.authorization === `Basic ${Buffer.from('u:P-CANARY').toString('base64')}`), 'the credential helper');
    for (const h of ['X-Own: H-CANARY', 'X-Global: G-CANARY']) {
      const [k, v] = h.split(': ');
      assert.ok(seen.length && seen.every((q) => q.rawHeaders.filter((x, i) => i % 2 === 0 && x === k).length === 1 && q.headers[k.toLowerCase()] === v), `${h}: once in every request`);
    }
    git(ws, 'config', 'http.proxy', `http://${at}/`);
    seen.length = 0;
    const p = await developerCli(ws, url, to, noProxy);
    assert.ok(seen.some((q) => q.url.startsWith(url)), 'through the proxy of the checkout');
    assert.doesNotMatch(r.out + p.out, /CANARY/);
  } finally { server.close(); }
});

test('Developer update on an ended line: to its final version only, from main\'s signed head only; never into the next line by itself', () => {
  const s = lineSource(throwawayKey());
  git(s.dir, 'checkout', '-q', 'main');
  write(s.dir, 'package.json', '{ "version": "0.1.0-alpha.1" }\n'); commitAll(s.dir, 'alpha.1');
  const update = developer(s), late = developer(s);
  s.publish('rc10', RC10); s.publish('rc10', REL);
  const ended = (o = {}) => s.line('rc10', { latest: REL, state: 'eol', successor: 'rc11', ...o });
  ended();
  moveMain(s, RC10);
  assert.equal(update().code, 'line-eol', 'main recommends another version than the final one');
  const { commit: signed } = moveMain(s, REL);
  const onTop = git(s.dir, 'commit-tree', `${signed}^{tree}`, '-p', signed, '-m', 'unsigned');
  git(s.dir, 'update-ref', 'refs/heads/main', onTop);
  assert.equal(update().code, 'manifest-unsigned');
  git(s.dir, 'update-ref', 'refs/heads/main', signed);
  assert.deepEqual(update(), { ok: true, notice: null });
  // The ended line's manifest is altered, then gone: main's recommendation has nothing to stand on.
  const good = git(s.dir, 'rev-parse', 'release/rc10');
  putManifest(s.dir, 'rc10', s.manifest('rc10', { latest: REL, state: 'maintenance' }));
  assert.equal(late().ok, false);
  git(s.dir, 'rm', '-q', 'release.yaml'); commitAll(s.dir, 'gone');
  assert.equal(late().ok, false);
  git(s.dir, 'reset', '-q', '--hard', good);
  s.publish('rc11', RC11); s.line('rc11', { latest: RC11, switchFrom: ['rc10'] });
  moveMain(s, RC11);
  for (const u of [update, late]) assert.equal(u().code, 'switch-not-allowed');
});
