// Phase 6 stream I (+ D94 IC-2): install.sh, driven with a fake `docker` and
// `curl` (they record their argv) and real git and node. Checks the preflight,
// the refusal paths (nothing is fetched, built or started when something is
// wrong), release verification before anything runs, and that no credential
// reaches argv, stdout or the install log.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ROOT, V, commitAll, git, makeRepo, release, throwawayKey, tmp, write } from './release-fixtures.mjs';
import { CANARY, EXAMPLE, exampleFixture } from './infra-fixtures.mjs';
import { auraSource, fakeDocker } from './release-builder-fixtures.mjs';
import { lineSource } from './release-lines-fixtures.mjs';

function fakeBin({ dockerVersion = '27.3.1', composeVersion = '2.29.7' } = {}) {
  // docker: the release builder tests' fake (records argv, simulates images and build containers).
  const bin = tmp('aura-fakebin-');
  const log = join(bin, 'calls.log');
  const data = tmp('aura-fakedata-');
  const docker = fakeDocker(data, { bin });
  writeFileSync(join(bin, 'curl'), `#!/bin/sh
printf 'curl %s\\n' "$*" >> '${log}'
for a in "$@"; do case "$a" in -K) k=1 ;; *) [ -n "\${k:-}" ] && { cat "$a" >> '${log}.curlrc'; k=; } ;; esac; done
printf 200
`);
  chmodSync(join(bin, 'curl'), 0o755);
  return {
    bin, log, data,
    env: { ...docker.env, FAKE_DOCKER_STATE: bin, FAKE_DOCKER_VERSION: dockerVersion, FAKE_COMPOSE_VERSION: composeVersion },
    calls: () => (existsSync(log) ? readFileSync(log, 'utf8') : ''),
  };
}

function install(args, { fake = fakeBin(), env = {}, root = ROOT } = {}) {
  const state = env.STATE ?? join(tmp('aura-inst-'), 'state');
  const r = spawnSync('sh', [join(root, 'install.sh'), '--state-dir', state, ...args], {
    encoding: 'utf8', input: '',
    env: { ...process.env, ...fake.env, HOME: tmp(), GIT_CONFIG_NOSYSTEM: '1', AURA_INSTALL_MIN_DISK_GB: '0', AURA_INSTALL_READY_TIMEOUT: '30', ...env },
  });
  const logs = existsSync(join(state, 'logs')) ? readdirSync(join(state, 'logs')).map((f) => readFileSync(join(state, 'logs', f), 'utf8')).join('') : '';
  return { ...r, out: r.stdout + r.stderr, state, calls: fake.calls(), log: logs };
}

/** A copy of this installer that ships exactly the given release key, or none. */
function installerCopy(key = null) {
  const root = tmp('aura-inst-copy-');
  mkdirSync(join(root, 'os/release-keys'), { recursive: true });
  spawnSync('cp', ['-a', join(ROOT, 'install.sh'), root]);
  for (const d of ['install', 'infra', 'release-verify.mjs', 'main-module.mjs', 'release', 'rename-exchange']) spawnSync('cp', ['-a', join(ROOT, 'os', d), join(root, 'os')]);
  if (key) writeFileSync(join(root, 'os/release-keys/maintainer.pub'), key.pem);
  return root;
}

/** A source repo with a signed release; returns { url, key, keyFile }. */
function signedSource({ tamper = false, version = '0.1.0', preD1176 = false } = {}) {
  const key = throwawayKey();
  const dir = makeRepo();
  // D117.6/D117.7: a checkout's compose names the deployment settings (preD1176: one from before, which ignores them).
  write(dir, 'docker-compose.yml', preD1176 ? 'services: {}\n' : '# ports: ${AURA_BIND:?}:3000:3000, AURA_USE_PROOT: ${AURA_PROOT_HOST:?}\nservices: {}\n');
  if (!preD1176) write(dir, 'docker-compose.no-proot.yml', 'services: {}\n');
  commitAll(dir);
  const r = release(dir, version, key);
  if (tamper) {
    // Re-point the release tag at a commit with other contents, same signed message.
    write(dir, 'evil.sh', 'x\n');
    commitAll(dir, 'evil');
    const msg = git(dir, 'cat-file', 'tag', `v${version}`).split('\n\n').slice(1).join('\n\n');
    git(dir, 'tag', '-d', `v${version}`);
    const f = join(tmp(), 'm');
    writeFileSync(f, `${msg}\n`);
    git(dir, 'tag', '-a', '--cleanup=verbatim', '-F', f, `v${version}`, 'HEAD');
  }
  const keyFile = join(tmp(), 'release.pub');
  writeFileSync(keyFile, key.pem);
  return { url: `file://${dir}`, dir, key, keyFile, commit: r.commit };
}

/** A system patch series directory (saved form) on `commit` of `srcDir`: one edit per [subject, path, text]. */
function seriesOn(srcDir, commit, edits) {
  const work = tmp('aura-inst-series-work-');
  git(work, 'clone', '-q', srcDir, '.');
  git(work, 'checkout', '-q', commit);
  for (const [subject, path, text] of edits) { write(work, path, text); git(work, 'add', '-A'); git(work, '-c', 'user.name=t', '-c', 'user.email=t@x.invalid', 'commit', '-qm', subject); }
  const out = tmp('aura-inst-series-out-');
  git(work, 'format-patch', '-q', '--zero-commit', '--no-signature', '--no-numbered', '-o', out, `${commit}..HEAD`);
  const dir = tmp('aura-inst-series-');
  mkdirSync(join(dir, 'patches'));
  const patches = readdirSync(out).sort().map((f, i) => {
    const content = readFileSync(join(out, f), 'utf8');
    writeFileSync(join(dir, 'patches', f), content);
    return { file: `patches/${f}`, subject: edits[i][0], sha256: createHash('sha256').update(content).digest('hex'), enabled: true };
  });
  writeFileSync(join(dir, 'aura-patches.json'), `${JSON.stringify({ v: 2, target: { kind: 'system' }, base: { commit }, patches }, null, 2)}\n`);
  return dir;
}

test('--patches: argument rules (Normal Mode only, a pinned commit for git URLs)', () => {
  assert.equal(install(['--developer', '--patches', tmp()]).status, 64);
  assert.match(install(['--patches', 'https://example.invalid/p.git']).out, /needs --patches-ref <commit>/);
  assert.match(install(['--patches', 'https://example.invalid/p.git', '--patches-ref', 'main']).out, /full commit hash/);
  assert.equal(install(['--patches-ref', 'a'.repeat(40)]).status, 64);
  assert.equal(install(['--patches', '/nonexistent-dir']).status, 64);
});

test('--patches: validated and authorized before any build; the patched first release and the store with history', () => {
  const key = throwawayKey();
  const src = auraSource(key, { extra: (d) => write(d, 'packages/core/src/probe/probe.ts', 'export const PROBE = "upstream";\n') });
  const keyFile = join(tmp(), 'release.pub');
  writeFileSync(keyFile, key.pem);
  const series = seriesOn(src.dir, src.commit, [['probe: patched', 'packages/core/src/probe/probe.ts', 'export const PROBE = "patched";\n']]);
  const base = ['--source', `file://${src.dir}`, '--trusted-key', keyFile, '--patches', series];
  // Unattended without the digest: refused, nothing built.
  const f1 = fakeBin();
  const r1 = install(base, { fake: f1 });
  assert.equal(r1.status, 3, r1.out);
  const digest = /unattended: authorize the series with --accept-patches (sha256:[0-9a-f]{64})/.exec(r1.out)?.[1];
  assert.ok(digest, r1.out);
  assert.match(r1.out, /patch +probe: patched/);
  assert.match(r1.out, /images +unchanged \(the series touches no Dockerfile or os\/ file\)/);
  assert.doesNotMatch(r1.calls, /builder\.mjs build /, 'nothing built before the authorization');
  // A wrong digest: refused before any build.
  const r2 = install([...base, '--accept-patches', `sha256:${'0'.repeat(64)}`]);
  assert.equal(r2.status, 3);
  assert.match(r2.out, /does not match the series digest/);
  assert.doesNotMatch(r2.calls, /builder\.mjs build /);
  // Authorized: the first release is patched, locally-modified, and the store keeps the series as approved + active.
  const f3 = fakeBin();
  const r3 = install([...base, '--accept-patches', digest], { fake: f3 });
  // 6B.SI: the install goes on to start the release (release-ctl up) and completes.
  assert.equal(r3.status, 0, r3.out);
  assert.match(r3.out, /patch series authorized \(sha256:[0-9a-f]{64}\) and stored as revision [0-9a-f]{40}/);
  assert.match(r3.out, /release \S+ built \(read-only, current\)/);
  const ptr = JSON.parse(readFileSync(join(f3.data, 'aura/release/pointer.json'), 'utf8'));
  const rec = JSON.parse(readFileSync(join(f3.data, 'releases', ptr.current, 'release.json'), 'utf8'));
  assert.equal(rec.provenance, 'locally-modified');
  assert.equal(rec.series.digest, digest);
  assert.equal(rec.basedOn.signed, true);
  assert.match(readFileSync(join(f3.data, 'releases', ptr.current, 'packages/core/src/probe/probe.ts'), 'utf8'), /patched/);
  const store = join(f3.data, 'patches/system');
  const rev = git(store, 'rev-parse', 'HEAD');
  assert.equal(git(store, 'rev-parse', 'refs/aura/active'), rev);
  assert.equal(git(store, 'rev-parse', 'refs/aura/approved/1'), rev);
  assert.match(git(store, 'log', '-1', '--format=%s'), /install: imported from .* by the operator/);
  const hand = JSON.parse(readFileSync(join(f3.data, 'aura/install/patches-authorization.json'), 'utf8'));
  assert.equal(hand.digest, digest);
  assert.equal(hand.rev, rev);
});

test('--patches: a series on another base aborts; a refused or failing series leaves no active release', () => {
  const key = throwawayKey();
  const src = auraSource(key);
  const keyFile = join(tmp(), 'release.pub');
  writeFileSync(keyFile, key.pem);
  const other = seriesOn(src.dir, git(src.dir, 'rev-parse', 'HEAD~1'), [['x', 'README.md', 'other\n']]);
  const r = install(['--source', `file://${src.dir}`, '--trusted-key', keyFile, '--patches', other, '--accept-patches', 'sha256:00']);
  assert.equal(r.status, 3, r.out);
  assert.match(r.out, /is based on [0-9a-f]{40}, not on the selected release/);
  // No series file in the saved form: the operator is told how to produce it.
  const empty = tmp('aura-inst-noseries-');
  const r0 = install(['--source', `file://${src.dir}`, '--trusted-key', keyFile, '--patches', empty, '--accept-patches', 'sha256:00']);
  assert.equal(r0.status, 3, r0.out);
  assert.match(r0.out, /has no aura-patches\.json: save the series once with 'aura system patch save'/);
  // An image-changing series is named as such in the authorization prompt.
  const img = seriesOn(src.dir, src.commit, [['image', 'os/base/x', 'patched base\n']]);
  const ri = install(['--source', `file://${src.dir}`, '--trusted-key', keyFile, '--patches', img]);
  assert.match(ri.out, /IMAGES +the series changes what the AuraOS images are built from[\s\S]*os\/base\/x/);
  const anchor = seriesOn(src.dir, src.commit, [['key', 'os/release-keys/evil.pub', 'x\n']]);
  const r2 = install(['--source', `file://${src.dir}`, '--trusted-key', keyFile, '--patches', anchor, '--accept-patches', 'sha256:00']);
  assert.equal(r2.status, 3, r2.out);
  assert.match(r2.out, /patch series was refused/);
  assert.match(r2.out, /trust anchor/);
  const ok = seriesOn(src.dir, src.commit, [['p', 'README.md', 'patched\n']]);
  const f = fakeBin();
  const plan = install(['--source', `file://${src.dir}`, '--trusted-key', keyFile, '--patches', ok], { fake: f });
  const digest = /--accept-patches (sha256:[0-9a-f]{64})/.exec(plan.out)[1];
  const f2 = fakeBin();
  const r3 = install(['--source', `file://${src.dir}`, '--trusted-key', keyFile, '--patches', ok, '--accept-patches', digest], { fake: f2, env: { FAKE_FAIL_BUILD: '1' } });
  assert.equal(r3.status, 1, r3.out);
  assert.match(r3.out, /store is kept for inspection/);
  assert.equal(existsSync(join(f2.data, 'aura/release/pointer.json')), false, 'no active release');
  assert.ok(existsSync(join(f2.data, 'patches/system/aura-patches.json')));
});

test('--check-only: a green preflight writes nothing', () => {
  const src = signedSource();
  const r = install(['--check-only', '--source', src.url]);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /ok +Docker Engine 27\.3\.1/);
  assert.match(r.out, /git source reachable/);
  assert.match(r.out, /Preflight passed/);
  assert.equal(existsSync(r.state), false, 'check-only writes no state');
  assert.doesNotMatch(r.calls, /docker (compose .* up|build |buildx build|run )/);
});

test('preflight failures name the category, the endpoint and the fix', () => {
  const src = signedSource();
  const r = install(['--check-only', '--source', src.url], { fake: fakeBin({ dockerVersion: '24.0.7', composeVersion: '2.20.0' }) });
  assert.equal(r.status, 2, r.out);
  assert.match(r.out, /FAIL +\[docker\] Docker Engine 24\.0\.7\n +fix: upgrade to Docker Engine >= 26/);
  assert.match(r.out, /FAIL +\[docker\] Docker Compose 2\.20\.0/);
  const r2 = install(['--check-only', '--source', 'file:///nonexistent/repo.git']);
  assert.equal(r2.status, 2);
  assert.match(r2.out, /FAIL +\[git\] file:\/\/\/nonexistent/);
});

/** A `node` the installer finds too old for its helpers (everything else runs the real one). */
function oldHostNode(fake) {
  writeFileSync(join(fake.bin, 'node'), `#!/bin/sh\ncase "$*" in *process.versions.node.split*) exit 1 ;; esac\nexec '${process.execPath}' "$@"\n`);
  chmodSync(join(fake.bin, 'node'), 0o755);
  return Object.assign(fake, { oldNode: true });
}

test('the Node image can not be pulled: the failure names --node-image on a mirror and the daemon mirror', () => {
  const src = signedSource();
  for (const fake of [fakeBin(), oldHostNode(fakeBin())]) {
    const r = install(['--check-only', '--source', src.url], { fake, env: { FAKE_FAIL_PULL: '1' } });
    assert.equal(r.status, 2, r.out);
    assert.match(r.out, /FAIL +\[registry\] docker pull node:22\.23\.5-bookworm\n +fix: .*--node-image <your mirror>\/library\/node:22\.23\.5-bookworm .*registries\.oci\.mirrors does not reach it, a registry mirror of the Docker daemon does/);
  }
});

test('--node-image on a mirror: the whole Normal install (helpers, runner, write-data, base images) names nothing on Docker Hub', () => {
  const key = throwawayKey();
  const src = auraSource(key, { extra: (d) => write(d, 'Dockerfile', readFileSync(join(ROOT, 'Dockerfile'), 'utf8')) });
  const keyFile = join(tmp(), 'release.pub');
  writeFileSync(keyFile, key.pem);
  const f = exampleFixture(EXAMPLE.replace('publicFallback: deny', 'publicFallback: allow'));
  const mirror = 'artifactory.corp.example/docker-remote';
  const image = `${mirror}/library/node:22.23.5-bookworm`;
  for (const fake of [fakeBin(), oldHostNode(fakeBin())]) {
    const r = install(['--config', f.file, '--credentials-dir', f.creds, '--source', `file://${src.dir}`, '--trusted-key', keyFile, '--node-image', image], { fake });
    assert.equal(r.status, 0, r.out);
    const lines = r.calls.split('\n');
    assert.ok(lines.includes(`docker pull ${image}`), r.calls);
    assert.ok(lines.some((l) => l.startsWith('docker run ') && l.includes(` ${image} node `) && l.includes(' write-data ')), 'write-data');
    assert.ok(lines.some((l) => l.includes(` --build-arg NODE_IMAGE=${image} --build-arg DOCKER_CLI_IMAGE=${mirror}/library/docker:`)), 'the runner');
    assert.equal(lines.some((l) => l.startsWith('docker run --rm -i ') && l.includes(` ${image} node `)), fake.oldNode === true, 'the helpers');
    const pulls = lines.filter((l) => l.startsWith('docker pull '));
    assert.ok(pulls.length > 3 && pulls.every((l) => l.split(' ').pop().startsWith(`${mirror}/`)), pulls.join('\n'));
    assert.doesNotMatch(r.calls, /[ =](docker\.io\/\S+|node:22\S*|docker:\d\S*)/);
  }
});

test('an invalid config stops before any download, build or fetch', () => {
  const src = signedSource();
  const f = exampleFixture(EXAMPLE.replace('http://proxy.corp.example:3128        #', 'http://u:p@proxy.corp.example:3128 #'));
  const r = install(['--config', f.file, '--credentials-dir', f.creds, '--source', src.url, '--trusted-key', src.keyFile, '--developer', '--dir', join(tmp(), 'aura')]);
  assert.equal(r.status, 2, r.out);
  assert.match(r.out, /no user:password in URLs/);
  assert.match(r.out, /FAIL +\[config\]/);
  assert.doesNotMatch(r.calls, /docker (compose .* up|build |buildx build|run )|curl /);
  assert.equal(existsSync(join(r.state, 'source.git')), false);
});

/** A git shim in front of the real one: records the env and proxy git sees for ls-remote; FAKE_GIT_FAIL makes it fail. */
function gitShim(fake) {
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  writeFileSync(join(fake.bin, 'git'), `#!/bin/sh
case " $* " in *" ls-remote "*)
  printf 'gitenv NO_PROXY=%s no_proxy=%s http.proxy=%s\\n' "\${NO_PROXY-<unset>}" "\${no_proxy-<unset>}" "$('${real}' config --global http.proxy 2>/dev/null)" >> '${fake.log}'
  if [ -n "\${FAKE_GIT_FAIL:-}" ]; then
    echo "fatal: unable to access 'https://${CANARY.git}@git.corp.example/aura.git/': Failed to connect to proxy.corp.example port 3128" >&2
    exit 128
  fi ;;
esac
exec '${real}' "$@"
`);
  chmodSync(join(fake.bin, 'git'), 0o755);
  return fake;
}

test('D94: git honours network.proxy.noProxy exactly as the curl probes do; the proxy stays for the rest', () => {
  const src = signedSource();
  const f = exampleFixture();
  const fake = gitShim(fakeBin());
  const r = install(['--check-only', '--config', f.file, '--credentials-dir', f.creds, '--source', src.url], { fake });
  const rc = readFileSync(`${fake.log}.curlrc`, 'utf8');
  const curlNo = /^noproxy = "([^"]*)"$/m.exec(rc)?.[1];
  assert.ok(curlNo && curlNo.includes('.corp.example') && curlNo.includes('artifactory.corp.example'), rc);
  const seen = /^gitenv NO_PROXY=(\S*) no_proxy=(\S*) http\.proxy=(\S*)$/m.exec(r.calls);
  assert.ok(seen, `git ls-remote ran through git_net: ${r.out}`);
  assert.equal(seen[1], curlNo, 'git gets exactly the probes\' noProxy list');
  assert.equal(seen[2], curlNo);
  assert.match(seen[3], /^http:\/\/.*proxy\.corp\.example:3128/, 'every other host still goes through the proxy');
  for (const v of Object.values(CANARY)) assert.ok(!seen[1].includes(v.split(':')[1]), 'no credential in NO_PROXY');
});

test('a failing git source check names what git said, redacted', () => {
  const src = signedSource();
  const f = exampleFixture();
  const fake = gitShim(fakeBin());
  const r = install(['--check-only', '--config', f.file, '--credentials-dir', f.creds, '--source', src.url], { fake, env: { FAKE_GIT_FAIL: '1' } });
  assert.equal(r.status, 2, r.out);
  assert.match(r.out, /FAIL +\[network\] .*\n +fix: no route: .*\(git: fatal: unable to access 'https:\/\/\*\*\*@git\.corp\.example\/aura\.git\/': Failed to connect to proxy\.corp\.example port 3128\)/);
  for (const v of Object.values(CANARY)) assert.ok(!r.out.includes(v.split(':')[1]) && !r.log.includes(v.split(':')[1]), 'no credential on stdout or in the log');
});

test('the log filter hides whatever stands before the host of an address', () => {
  const src = readFileSync(join(ROOT, 'install.sh'), 'utf8');
  const redact = /^redact\(\) \{\n[\s\S]*?\n\}\n/m.exec(src)[0];
  const run = (input) => spawnSync('sh', ['-c', `${redact}redact`], { input, encoding: 'utf8' }).stdout;
  for (const user of ['CANARY', 'u:CANARY', 'u:a@CANARY', 'CANARY:']) {
    assert.equal(run(`Fetching https://${user}@h.invalid/x.git now, see https://h.invalid/a@b\n`), 'Fetching https://***@h.invalid/x.git now, see https://h.invalid/a@b\n');
  }
});

test('a group-readable credential file is refused, naming the file but no value', () => {
  const src = signedSource();
  const f = exampleFixture();
  chmodSync(join(f.creds, 'proxy'), 0o644);
  const r = install(['--check-only', '--config', f.file, '--credentials-dir', f.creds, '--source', src.url]);
  assert.equal(r.status, 2, r.out);
  assert.match(r.out, /bootstrap:proxy: .*must be mode 0600/);
  assert.doesNotMatch(r.out, /CANARY/);
});

test('with a config: endpoints probed through the proxy and CA; no credential in argv, output or log', () => {
  const src = signedSource();
  const f = exampleFixture(EXAMPLE.replace('publicFallback: deny', 'publicFallback: allow'));
  const fake = fakeBin();
  const r = install(['--config', f.file, '--credentials-dir', f.creds, '--source', src.url, '--trusted-key', src.keyFile], { fake });
  // Not an AuraOS tree: the release builder refuses it (after the preflight and staging this test is about).
  assert.equal(r.status, 3, r.out);
  assert.match(r.out, /ok +npm reachable: https:\/\/artifactory\.corp\.example\/api\/npm\/npm-remote\/ \(HTTP 200\)/);
  assert.match(r.calls, /curl -K \S+curlrc .*--cert \S+client-artifactory-mtls\.crt --key \S+client-artifactory-mtls\.key https:\/\/artifactory\.corp\.example/);
  const rc = readFileSync(`${fake.log}.curlrc`, 'utf8');
  assert.match(rc, /^proxy = "http:\/\/proxy\.corp\.example:3128"$/m);
  assert.match(rc, /^proxy-user = /m, 'the proxy credential reaches curl only through its 0600 config file');
  assert.match(rc, /^cacert = /m);
  for (const v of Object.values(CANARY)) {
    const secret = v.split(':')[1];
    assert.ok(!r.calls.includes(secret), 'not in argv');
    assert.ok(!r.out.includes(secret), 'not on stdout/stderr');
    assert.ok(!r.log.includes(secret), 'not in the install log');
  }
  assert.ok(r.log.length > 0, 'the install log exists');
  // Staged for the build: the seed and the non-secret override; per-build secrets are gone after the run.
  assert.ok(existsSync(join(r.state, 'seed/config.yaml')));
  assert.ok(existsSync(join(r.state, 'compose.infra.yml')));
  assert.equal(existsSync(join(r.state, 'rendered/secrets')), false);
  assert.equal(existsSync(join(r.state, 'compose.secrets.yml')), false);
});

test('the signed channel without a trust anchor is refused when unattended', () => {
  const src = signedSource();
  // This installer ships the owner's key: it lists it, and shipping it is no confirmation.
  const r = install(['--source', src.url]);
  assert.equal(r.status, 3, r.out);
  assert.match(r.out, /Release keys shipped with this installer .*:\n +key id +[0-9a-f]{16}\n +fingerprint +[0-9a-f]{64}/);
  assert.match(r.out, /unattended install: confirm the trust anchor explicitly with --accept-shipped-key/);
  assert.doesNotMatch(r.calls, /docker (compose .* up|run )/);
  // One that ships none has nothing to accept.
  const none = install(['--source', src.url], { root: installerCopy() });
  assert.equal(none.status, 3, none.out);
  assert.match(none.out, /ships no release key yet: pass --trusted-key/);
  assert.doesNotMatch(none.calls, /docker (compose .* up|run )/);
});

test('a tampered release is refused before anything from it runs', () => {
  const src = signedSource({ tamper: true });
  const r = install(['--source', src.url, '--trusted-key', src.keyFile, '--developer', '--dir', join(tmp(), 'aura')]);
  assert.equal(r.status, 3, r.out);
  assert.match(r.out, /release verification refused \(commit-mismatch\)/);
  assert.doesNotMatch(r.calls, /docker (compose .* up|run )/);
});

test('a wrong pinned key is refused', () => {
  const src = signedSource();
  const r = install(['--source', src.url, '--trusted-key', throwawayKey().keyId]);
  assert.equal(r.status, 3, r.out);
  assert.match(r.out, /refused \(untrusted-key\)/);
});

test('Normal Mode (default): the release builder builds the verified release, then os/release-ctl.sh up starts it (6B.SI)', () => {
  const key = throwawayKey();
  const src = auraSource(key);
  const keyFile = join(tmp(), 'release.pub');
  writeFileSync(keyFile, key.pem);
  const fake = fakeBin();
  const r = install(['--source', `file://${src.dir}`, '--trusted-key', keyFile], { fake });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /Verified stable release 0\.1\.0 \(v0\.1\.0\): commit [0-9a-f]{40}/);
  assert.match(r.out, new RegExp(`signed by key ${key.keyId} \\(fingerprint [0-9a-f]{64}\\)`), 'the signing key with its fingerprint');
  assert.match(r.out, new RegExp(`Pinned release key from \\S+release\\.pub \\(--trusted-key\\):\\n +key id +${key.keyId}\\n +fingerprint +[0-9a-f]{64}`));
  assert.match(r.out, /ok +release builder runner aura-release-runner:[0-9a-f]{16} built/);
  assert.match(r.calls, /docker buildx build --load -t aura-release-runner:[0-9a-f]{16} --build-arg NODE_IMAGE=node:22\.23\.5-bookworm --build-arg DOCKER_CLI_IMAGE=docker:29\.3\.1-cli -f \S+os\/release\/runner\/Dockerfile \S+\/os$/m);
  const runner = r.calls.split('\n').find((l) => / aura-release-runner:\S+ node \S+os\/release\/builder\.mjs build /.test(l));
  // Every key file the builder is told to read is one of its own binds or lies under one (the operator's --trusted-key
  // path is visible in there only through its own file bind, BKEYMOUNTS).
  const binds = [...runner.matchAll(/ -v ([^:\s]+):/g)].map((m) => m[1]);
  const keys = [...runner.matchAll(/ --key (\S+)/g)].map((m) => m[1]);
  assert.ok(keys.length > 0, runner);
  for (const k of keys) assert.ok(binds.some((b) => b.startsWith('/') && (k === b || k.startsWith(`${b}/`))), `${k} not under ${binds.join(' ')}`);
  // D121 O3: the identity exists before any resource; every installation-owned name is aura-<scope>-<logical>.
  const id = readFileSync(join(r.state, 'identity.env'), 'utf8');
  const sid = /^AURA_SYSTEM_ID=([0-9a-f-]{36})$/m.exec(id)?.[1];
  const sc = /^AURA_SCOPE=([0-9a-f]{8})$/m.exec(id)?.[1];
  assert.ok(sid && sc, id);
  assert.equal(sc, createHash('sha256').update(`aura-scope/1:${sid}`).digest('hex').slice(0, 8), 'OQ-3 scope');
  assert.match(id, new RegExp(`^COMPOSE_PROJECT_NAME=aura-${sc}$`, 'm'));
  assert.match(runner, new RegExp(`^docker run --rm --network none --security-opt label=disable --name aura-${sc}-release-builder --label aura\\.system-id=${sid} .*-v \\S+:/var/run/docker\\.sock -v aura-${sc}-app-data:/data `));
  assert.match(runner, new RegExp(`--data-root /data --data-volume aura-${sc}-app-data .*--expect-commit [0-9a-f]{40} .*--first-install`));
  // A pinned key file outside the installer, state and temp dirs reaches the builder container: exactly that
  // file, read-only, never its directory (rehearsal 20261205-095637-vm5: ENOENT, the install failed closed).
  const keyArgs = [...runner.matchAll(/ --key (\S+)/g)].map((m) => m[1]);
  assert.deepEqual(keyArgs, [keyFile], runner);
  for (const k of keyArgs) assert.ok(runner.includes(` -v ${k}:${k}:ro `), `the builder mounts ${k} read-only: ${runner}`);
  assert.ok(!runner.includes(` -v ${dirname(keyFile)}:`), `not the key's directory: ${runner}`);
  assert.match(r.calls, new RegExp(`^docker volume create --label aura\\.system-id=${sid} --label aura\\.managed-by=auraos --label aura\\.kind=volume --label aura\\.logical=app-data --label aura\\.contract=1 --label com\\.docker\\.compose\\.project=aura-${sc} --label com\\.docker\\.compose\\.volume=aura-app-data aura-${sc}-app-data$`, 'm'));
  assert.match(r.calls, new RegExp(`^docker network create --driver bridge --label aura\\.system-id=${sid} .*--label aura\\.kind=network --label aura\\.logical=net .*aura-${sc}-net$`, 'm'));
  assert.match(r.out, /stage: staged tree = verified tree/);
  assert.match(r.out, /release (0\.1\.0-[0-9a-f]{12}-[0-9a-f]{8}) built \(read-only, current\)/);
  const lines = r.calls.split('\n');
  const handoff = lines.findIndex((l) => / write-data --data \/data .*--system-mode normal --source-json \S+ --system-id [0-9a-f-]{36}$/.test(l));
  const firstBuild = lines.findIndex((l) => /^docker (buildx build --load --target|run .*os\/release\/build\.sh)/.test(l));
  assert.ok(handoff >= 0 && firstBuild > handoff, r.calls);
  // SELinux (F7): only the installer's own handoff dir is relabelled (`z`), never the state dir, the source or the volume,
  // and (review L2) never the rest of its scratch dir (net/ client keys and curlrc, keys/, the log).
  assert.match(lines[handoff], / -v (\S+auraos-install\.\w+\/handoff):\1:ro,z /, lines[handoff]);
  assert.match(lines[handoff], / --source-json \S+auraos-install\.\w+\/handoff\/source\.json /, lines[handoff]);
  assert.doesNotMatch(r.calls, / -v (\S+auraos-install\.\w+):\1:\S*z /, 'the scratch dir itself is never relabelled');
  assert.equal(lines[handoff].match(/:z\b|,z\b|:Z\b|,Z\b/g)?.length, 1, lines[handoff]);
  // The start: the release's own release-ctl.sh up, in its own shell image, with only the volume and the socket.
  // D117.6/D117.7: unattended = this host only and no PRoot, handed to release-ctl.sh (compose.env's one writer).
  const up = lines.findIndex((l) => new RegExp(`^docker run --rm --security-opt label=disable --name aura-${sc}-release-ctl --label aura\\.system-id=${sid} .*--label aura\\.kind=updater .* -e COMPOSE_PROJECT_NAME=aura-${sc} -e AURA_APP_DATA_VOLUME=aura-${sc}-app-data -e AURA_SYSTEM_ID=${sid} -e AURA_SCOPE=${sc} -e AURA_BIND=127\\.0\\.0\\.1 -e AURA_PROOT_HOST=false -v aura-${sc}-app-data:/data -v \\S+:/var/run/docker\\.sock aura-shell:\\S+ /os/release-ctl\\.sh up$`).test(l));
  assert.ok(up > firstBuild, r.calls);
  assert.doesNotMatch(r.calls, /docker compose .* up/, 'no compose from the host: release-ctl.sh starts it');
  assert.match(r.out, /AuraOS is ready\./);
  assert.match(r.out, new RegExp(`running \\(Normal Mode, release 0\\.1\\.0-[0-9a-f]{12}-[0-9a-f]{8}, channel signed, stable, signed by key ${key.keyId} \\(pinned with --trusted-key\\)\\)`));
  assert.match(r.out, /Port binding: this host only \(127\.0\.0\.1; unattended default\)/);
  assert.match(r.out, /at http:\/\/127\.0\.0\.1:3000/);
  assert.match(r.out, /PRoot on this host: off/);
  assert.match(r.out, new RegExp(`Host recovery \\(no shell needed\\): docker run --rm --security-opt label=disable -v aura-${sc}-app-data:/data .*/os/release-ctl\\.sh status`));
  assert.match(r.out, new RegExp(`Owner setup code: docker exec aura-${sc}-shell aura setup-code`));
  // A retry reuses the journaled identity: never a second systemId (D-9).
  const again = install(['--source', `file://${src.dir}`, '--trusted-key', keyFile], { fake, env: { STATE: r.state } });
  assert.match(again.out, new RegExp(`Reusing this install's systemId ${sid}`));
  // The release and the first pointer are on the data volume; no staging copy on the host.
  const ptr = JSON.parse(readFileSync(join(fake.data, 'aura/release/pointer.json'), 'utf8'));
  assert.equal(ptr.previous, null);
  assert.ok(existsSync(join(fake.data, 'releases', ptr.current, '.complete')));
  assert.equal(JSON.parse(readFileSync(join(fake.data, 'releases', ptr.current, 'release.json'), 'utf8')).provenance, 'upstream-signed');
  assert.deepEqual(readdirSync(r.state).filter((n) => n.startsWith('staging-')), []);
});

test('D117.6/D117.7: --bind and --proot are validated before anything runs (both layouts)', () => {
  for (const [args, re] of [[['--bind', '1.2.3'], /--bind must be loopback, all or an IPv4 address/], [['--bind', '256.0.0.1'], /--bind must be/],
    [['--developer', '--bind', 'everywhere'], /--bind must be/]]) {
    const r = install(args);
    assert.equal(r.status, 64, r.out);
    assert.match(r.out, re);
    assert.doesNotMatch(r.calls, /docker (run|buildx|compose)/, 'nothing ran');
  }
});

test('an existing aura-shell: the preflight warns, an install refuses before it writes anything', () => {
  const src = signedSource();
  const fake = fakeBin();
  fake.env.FAKE_SHELL_EXISTS = '1';
  const pre = install(['--check-only', '--source', src.url], { fake });
  assert.equal(pre.status, 0, pre.out);
  assert.match(pre.out, /warn +an AuraOS shell \(container aura-shell\) already exists/);
  const r = install(['--source', src.url, '--trusted-key', src.keyFile], { fake });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /already exists on this host: nothing was changed/);
  // The truth for a 0.0.x installation, in both places; never the advice to remove it.
  for (const out of [pre.out, r.out]) {
    assert.match(out, /Removing the container is not an upgrade: a new installation starts without your apps and data/);
    assert.match(out, /from 0\.0\.x is done with the migration tool \(os\/release\/migrate-d121\.mjs\) and is not a self-service step yet/);
    assert.doesNotMatch(out, /docker rm|[Rr]emove it first|until it is removed|from Settings/);
  }
  assert.equal(existsSync(join(r.state, 'source.git')), false);
  assert.doesNotMatch(r.calls, /docker (compose .* up|run |volume create)/);
});

test('a newer installation on the daemon: an install refuses and names how that one is updated, never its removal', () => {
  const src = signedSource();
  const fake = fakeBin();
  fake.env.FAKE_OTHER_SHELL = 'aura-1ed9012b-shell';
  const r = install(['--source', src.url, '--trusted-key', src.keyFile], { fake });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /\(shell aura-1ed9012b-shell\): nothing was changed\. .*Update that one instead: Settings > About, or aura update where its version has that command\. Removing it is not an update/);
  assert.doesNotMatch(r.out, /aura release\b|remove it first/);
});

test('the trust anchor: the shipped keys are listed with their fingerprints and need an explicit --accept-shipped-key unattended', () => {
  const key = throwawayKey();
  const root = installerCopy(key);
  const src = signedSource();
  const run = (args) => {
    const state = join(tmp('aura-inst-'), 'state');
    const fake = fakeBin();
    const r = spawnSync('sh', [join(root, 'install.sh'), '--state-dir', state, ...args], {
      encoding: 'utf8', input: '', env: { ...process.env, ...fake.env, HOME: tmp(), GIT_CONFIG_NOSYSTEM: '1', AURA_INSTALL_MIN_DISK_GB: '0' },
    });
    return { ...r, out: r.stdout + r.stderr };
  };
  const r = run(['--source', src.url]);
  assert.equal(r.status, 3, r.out);
  assert.match(r.out, new RegExp(`Release keys shipped with this installer .*:\\n +key id +${key.keyId}\\n +fingerprint +[0-9a-f]{64}`));
  assert.match(r.out, /unattended install: confirm the trust anchor explicitly with --accept-shipped-key/);
  const ok = run(['--source', src.url, '--accept-shipped-key']);
  assert.match(ok.out, /Trusting the shipped release keys \(--accept-shipped-key\)/);
  // The source's release is signed by another key: accepting the shipped one does not make it trusted.
  assert.match(ok.out, /refused \(untrusted-key\)/);
  assert.equal(ok.status, 3);
  const bad = run(['--source', src.url, '--trusted-key', 'not-a-key']);
  assert.equal(bad.status, 64, bad.out);
  assert.match(bad.out, /neither a public key file nor a key id/);
});

test('maturity floor: an alpha-only source is refused for --maturity stable, installed by default', () => {
  const src = signedSource({ version: '0.1.0-alpha.1' });
  const r = install(['--source', src.url, '--trusted-key', src.keyFile, '--maturity', 'stable']);
  assert.equal(r.status, 3, r.out);
  assert.match(r.out, /no release at maturity stable or later \(newest: v0\.1\.0-alpha\.1\)/);
  assert.equal(install(['--maturity', 'nightly']).status, 64);
  assert.equal(install(['--channel', 'stable']).status, 64, 'stable is a maturity, not a channel');
});

test('Developer layout: verified checkout, first-boot handoff, then compose up', () => {
  const src = signedSource({ version: '0.1.0-alpha.1' });
  const dir = join(tmp(), 'aura-dev');
  const f = exampleFixture(EXAMPLE.replace('publicFallback: deny', 'publicFallback: allow'));
  const r = install(['--source', src.url, '--trusted-key', src.keyFile, '--developer', '--dir', dir, '--config', f.file, '--credentials-dir', f.creds]);
  assert.equal(r.status, 0, r.out);
  assert.equal(git(dir, 'rev-parse', 'HEAD'), src.commit);
  assert.equal(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  assert.equal(git(dir, 'remote', 'get-url', 'origin'), src.url);
  const lines = r.calls.split('\n');
  const handoff = lines.findIndex((l) => / write-data --data \/data --seed .* --system-mode developer --source-json /.test(l));
  // D117.7: PRoot off (the default) adds the overlay that drops its privileges.
  const id = readFileSync(join(r.state, 'identity.env'), 'utf8');
  const sid = /^AURA_SYSTEM_ID=([0-9a-f-]{36})$/m.exec(id)?.[1];
  const sc = /^AURA_SCOPE=([0-9a-f]{8})$/m.exec(id)?.[1];
  assert.ok(readFileSync(join(dir, '.env'), 'utf8').startsWith(id), 'the checkout\'s compose reads the identity from its .env');
  const compose = (rest) => lines.findIndex((l) => new RegExp(`^docker compose -p aura-${sc} --project-directory \\S+ -f \\S+/docker-compose\\.yml -f \\S+/docker-compose\\.no-proot\\.yml -f \\S+compose\\.infra\\.yml ${rest}$`).test(l));
  // The build alone reads the per-build secrets file: the `up` would record it on the shell, and it is deleted.
  const build = compose('-f \\S+compose\\.secrets\\.yml build');
  const up = compose('up -d --no-build');
  assert.ok(handoff >= 0 && build > handoff && up > build, r.calls);
  // D117.6/D117.7 (owner option 1): the unattended choice is in the checkout's gitignored .env, before the compose up.
  const env = readFileSync(join(dir, '.env'), 'utf8');
  assert.match(env, /^AURA_BIND=127\.0\.0\.1$/m);
  assert.match(env, /^AURA_PROOT_HOST=false$/m);
  assert.match(env, /^COMPOSE_FILE=docker-compose\.yml:docker-compose\.no-proot\.yml$/m);
  assert.match(env, /^# \S+ install: port 127\.0\.0\.1, PRoot off/m);
  assert.match(r.out, /Port binding: this host only \(127\.0\.0\.1; unattended default\)/);
  assert.match(r.out, /at http:\/\/127\.0\.0\.1:3000/);
  assert.match(r.out, /PRoot on this host: off/);
  assert.match(lines[handoff], /--network none/);
  assert.match(r.calls, new RegExp(`docker volume create --label aura\\.system-id=${sid} .* --label com\\.docker\\.compose\\.project=aura-${sc} --label com\\.docker\\.compose\\.volume=aura-app-data aura-${sc}-app-data`));
  assert.match(r.out, /Verified alpha release 0\.1\.0-alpha\.1/);
  assert.match(r.out, /AuraOS 0\.1\.0-alpha\.1 is running \(Developer Mode, locally-modified\)/);
  assert.match(r.out, /kept in .*credentials: AuraOS has not reported importing them/);
  for (const v of Object.values(CANARY)) assert.ok(!r.calls.includes(v.split(':')[1]) && !r.log.includes(v.split(':')[1]));
  assert.equal(existsSync(join(r.state, 'rendered/secrets')), false, 'build secrets removed after the build');
});

test('D117.6/D117.7 Developer layout: --bind all --proot are recorded; a checkout from before them is refused', () => {
  const src = signedSource();
  const dir = join(tmp(), 'aura-dev-open');
  const r = install(['--source', src.url, '--trusted-key', src.keyFile, '--developer', '--dir', dir, '--bind', 'all', '--proot']);
  assert.equal(r.status, 0, r.out);
  assert.match(readFileSync(join(dir, '.env'), 'utf8'), /^AURA_BIND=0\.0\.0\.0\nAURA_PROOT_HOST=true\n$/m);
  assert.doesNotMatch(readFileSync(join(dir, '.env'), 'utf8'), /COMPOSE_FILE/);
  assert.doesNotMatch(r.calls, /no-proot/);
  assert.match(r.out, /PRoot on this host: on \(--proot\)/);
  const old = signedSource({ preD1176: true });
  const r2 = install(['--source', old.url, '--trusted-key', old.keyFile, '--developer', '--dir', join(tmp(), 'aura-old')]);
  assert.equal(r2.status, 3, r2.out);
  assert.match(r2.out, /predates the port binding and PRoot settings/);
  assert.doesNotMatch(r2.calls, /docker compose .* up/);
});

test('--line: the line is verified, saved with the first pointer and used without --line through main; a contradiction is refused', () => {
  const key = throwawayKey();
  const src = auraSource(key, { version: '0.1.0-alpha.rc.10' });
  const s = lineSource(key, src.dir);
  const keyFile = join(tmp(), 'release.pub');
  writeFileSync(keyFile, key.pem);
  const go = (args, fake = fakeBin()) => ({ fake, ...install(['--source', `file://${src.dir}`, '--trusted-key', keyFile, ...args], { fake }) });
  const before = go(['--line', 'rc10']);
  assert.equal(before.status, 3, before.out);
  assert.match(before.out, /refused \(line-unknown\)/);
  s.line('rc10', { latest: '0.1.0-alpha.rc.10' });
  s.main('0.1.0-alpha.rc.10');
  for (const args of [['--line', 'rc10'], []]) {
    const r = go(args);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /release line rc10: updates stay in it/);
    assert.match(r.calls, /builder\.mjs build .*--ref v0\.1\.0-alpha\.rc\.10 .*--line rc10 .*--first-install/);
    assert.equal(JSON.parse(readFileSync(join(r.fake.data, 'aura/release/pointer.json'), 'utf8')).line, 'rc10');
    assert.equal(JSON.parse(readFileSync(join(r.fake.data, 'aura/release/lines.json'), 'utf8')).lines.rc10.serial, 1);
  }
  const wrong = go(['--line', 'rc10', '--ref', 'v0.2.0-alpha.rc.11']);
  assert.equal(wrong.status, 3, wrong.out);
  assert.match(wrong.out, /refused \(line-mismatch\)/);
  assert.equal(go(['--line', 'rc10', '--channel', 'main']).status, 64);
  s.line('rc10', { latest: '0.1.0-alpha.rc.10', state: 'eol' });
  const eol = go([]);
  assert.equal(eol.status, 3, eol.out);
  assert.match(eol.out, /refused \(line-eol\)/);
});

test('main channel: unsigned revisions only on explicit opt-in, shown as such', () => {
  const src = signedSource();
  const dir = join(tmp(), 'aura-main');
  const r = install(['--source', src.url, '--channel', 'main', '--developer', '--dir', dir]);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /UNSIGNED revision, the head of the branch main/);
  assert.equal(git(dir, 'rev-parse', 'HEAD'), git(src.dir, 'rev-parse', 'main'));
});

test('the verifier the installer runs is its own copy, and the shipped key dir holds no private key', () => {
  const keysDir = join(ROOT, 'os/release-keys');
  for (const f of readdirSync(keysDir)) assert.doesNotMatch(readFileSync(join(keysDir, f), 'utf8'), /PRIVATE KEY/);
  const sh = readFileSync(join(ROOT, 'install.sh'), 'utf8');
  assert.match(sh, /HELPER="\$INSTALLER_ROOT\/os\/install\/installer\.mjs"/);
  assert.doesNotMatch(sh, /\$(STAGING|DIR)\/os\/(install|release-verify)/, 'never runs helpers from the candidate');
  assert.ok(V.isReleaseTagName('v1.2.3') && !V.isReleaseTagName('--upload-pack=x'));
});
