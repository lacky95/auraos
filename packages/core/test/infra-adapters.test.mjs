// D94 IC-3 + IC-4: the alpha adapters (goldens, idempotent re-apply, never a
// TLS bypass, no canary secret in a public output), the real tools reading the
// rendered system layer with user and project files still winning, the image
// build helper (os/infra/build-env.sh), and the Dockerfile/compose rules.
//
// Golden: test/golden/infra-adapters.json. An intended change to an adapter's
// output updates it in the same commit; a missing file is written from the
// current code and the test fails (like golden-spawn-args).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT, tmp } from './release-fixtures.mjs';
import { CANARY, EXAMPLE, exampleFixture } from './infra-fixtures.mjs';

const C = await import(join(ROOT, 'os/infra/config.mjs'));
const A = await import(join(ROOT, 'os/infra/adapters/index.mjs'));
const R = await import(join(ROOT, 'os/infra/render.mjs'));
const SEC = await import(join(ROOT, 'os/infra/secrets.mjs'));
const STORE = await import(join(ROOT, 'os/infra/store.mjs'));
const INST = await import(join(ROOT, 'os/install/installer.mjs'));
const YAML = createRequire(import.meta.url)('yaml');
const GOLDEN = join(dirname(fileURLToPath(import.meta.url)), 'golden', 'infra-adapters.json');

// The example as the store keeps it (file paths rewritten), with fixed stand-in PEMs: goldens stay byte-stable.
const storeForm = (text) => text.replace('./certs/corp-root.pem', 'trust/corp-root.pem').replace('./certs/aura-system.crt', 'trust/client-artifactory-mtls.crt');
const FILES = { 'trust/corp-root.pem': '-----BEGIN CERTIFICATE-----\nCORP-ROOT\n-----END CERTIFICATE-----\n', 'trust/client-artifactory-mtls.crt': '-----BEGIN CERTIFICATE-----\nCLIENT\n-----END CERTIFICATE-----\n' };
const SYSTEM = '-----BEGIN CERTIFICATE-----\nPUBLIC-ROOTS\n-----END CERTIFICATE-----\n';
const cfgOf = (text) => C.parseInfraConfig(text).config;
const VIEW = { files: FILES, systemBundle: SYSTEM };
const CASES = {
  example: storeForm(EXAMPLE),
  'proxy-only': 'version: 1\nnetwork:\n  proxy:\n    https: http://proxy.corp.example:3128\n',
  'ca-replace': 'version: 1\ntrust:\n  caCertificates:\n    - { name: corp-root, file: trust/corp-root.pem }\n  publicRoots: replace\n',
  'http-index': 'version: 1\nregistries:\n  python: { index: "http://pypi.internal/simple" }\n  npm: { url: "http://npm.internal/" }\n',
};
const walk = (d) => readdirSync(d, { withFileTypes: true, recursive: true }).filter((e) => e.isFile()).map((e) => relative(d, join(e.parentPath ?? e.path, e.name))).sort();

test('goldens: each case renders byte-stable files, env and system paths', () => {
  const got = Object.fromEntries(Object.entries(CASES).map(([k, t]) => [k, A.renderInfra(cfgOf(t), VIEW)]));
  if (!existsSync(GOLDEN)) {
    mkdirSync(dirname(GOLDEN), { recursive: true });
    writeFileSync(GOLDEN, `${JSON.stringify(got, null, 2)}\n`);
    assert.fail(`wrote ${GOLDEN}: review and commit it`);
  }
  assert.deepEqual(got, JSON.parse(readFileSync(GOLDEN, 'utf8')));
});

test('no config, or one without network/trust/registries, renders nothing (today\'s behaviour)', () => {
  for (const c of [null, cfgOf('version: 1\n'), cfgOf('version: 1\nnetwork:\n  dns: host\n'), cfgOf('version: 1\npolicy:\n  publicFallback: allow\n')]) {
    const r = A.renderInfra(c, VIEW);
    assert.ok(A.isEmptyRender(r), JSON.stringify(r));
    assert.deepEqual(r.systemPaths, {});
    assert.deepEqual(A.renderSecrets(c, () => null), {});
  }
  // The proxy alone touches only what reads a proxy; no CA env, no registry pointer.
  const p = A.renderInfra(cfgOf(CASES['proxy-only']), VIEW);
  assert.deepEqual(Object.keys(p.env).filter((k) => /CA|CERT|REGISTRY|GLOBALCONFIG|GIT_CONFIG/.test(k)), ['NPM_CONFIG_GLOBALCONFIG']);
  assert.equal(p.env.NODE_USE_ENV_PROXY, '1');
});

test('NO_PROXY: AuraOS internals always, both cases, runtime extras appended', () => {
  const r = A.renderInfra(cfgOf(CASES.example), { ...VIEW, noProxyExtra: ['172.30.0.0/16', 'box.corp.example'] });
  assert.equal(r.env.NO_PROXY, r.env.no_proxy);
  const np = r.env.NO_PROXY.split(',');
  for (const n of [...C.INTERNAL_NO_PROXY, '.corp.example', '172.30.0.0/16', 'box.corp.example']) assert.ok(np.includes(n), n);
  assert.equal(new Set(np).size, np.length, 'no duplicates');
  assert.ok(A.proxy.bypassesProxy('artifactory.corp.example', r.env.NO_PROXY));
  assert.ok(!A.proxy.bypassesProxy('deb.debian.org', r.env.NO_PROXY));
});

test('trust: keep needs the public roots; replace trusts only the corporate CAs (Node via the OpenSSL store)', () => {
  assert.throws(() => A.renderInfra(cfgOf(CASES.example), { files: FILES }), (e) => e.code === 'no-system-bundle');
  const keep = A.renderInfra(cfgOf(CASES.example), VIEW);
  assert.ok(keep.files['ca-bundle.pem'].includes('PUBLIC-ROOTS') && keep.files['ca-bundle.pem'].includes('CORP-ROOT'));
  assert.equal(keep.env.NODE_EXTRA_CA_CERTS, `${A.INFRA_ROOT}/corporate-ca.pem`);
  assert.equal(keep.env.NODE_OPTIONS, '--disable-warning=UNDICI-EHPA', 'keep: no --use-openssl-ca (the example has a proxy)');
  const rep = A.renderInfra(cfgOf(CASES['ca-replace']), { files: FILES });
  assert.ok(!rep.files['ca-bundle.pem'].includes('PUBLIC-ROOTS'));
  assert.equal(rep.env.NODE_OPTIONS, '--use-openssl-ca');
});

test('never a TLS bypass; trusted-host only for an explicit http:// index', () => {
  for (const [k, t] of Object.entries(CASES)) {
    const r = A.renderInfra(cfgOf(t), k === 'ca-replace' ? { files: FILES } : VIEW);
    const all = [...Object.values(r.files), ...Object.entries(r.env).map(([a, b]) => `${a}=${b}`)].join('\n');
    for (const re of A.TLS_BYPASS) assert.doesNotMatch(all, re, `${k}: ${re}`);
    const pip = r.files['xdg/pip/pip.conf'] ?? '';
    if (k === 'http-index') assert.match(pip, /^trusted-host = pypi\.internal$/m);
    else assert.doesNotMatch(pip, /trusted-host/);
  }
  assert.doesNotMatch(readFileSync(join(ROOT, 'os/infra/build-env.sh'), 'utf8').replace(/^#.*$/gm, ''), /--insecure|-k\b|NODE_TLS_REJECT|Verify-Peer|AllowInsecure|allow-unauthenticated/);
});

test('canary secrets: in the per-operation secret files only, never in the public render or the generated dir', () => {
  const f = exampleFixture();
  const cfg = C.parseInfraConfig(EXAMPLE).config;
  const resolve = SEC.bootstrapResolver(f.creds);
  const secrets = A.renderSecrets(cfg, resolve);
  assert.deepEqual(Object.keys(secrets), ['infra_apt_auth', 'infra_docker_config', 'infra_git', 'infra_mtls', 'infra_npm_basic', 'infra_npmrc', 'infra_pip', 'infra_proxy']);
  assert.match(secrets.infra_npm_basic, /ART-CANARY/);
  assert.match(Buffer.from(JSON.parse(secrets.infra_docker_config).auths['artifactory.corp.example'].auth, 'base64').toString(), /ART-CANARY/);
  const staged = STORE.stageConfig(f.file);
  const pub = A.renderInfra(staged.config, { files: staged.files, systemBundle: SYSTEM });
  const { tree } = R.renderTree(pub);
  const text = Object.values(tree).join('\n');
  for (const v of Object.values(CANARY)) for (const part of [v, v.split(':')[1]]) assert.ok(!text.includes(part), `leaked ${part}`);
  assert.doesNotMatch(text, /PRIVATE KEY|_auth|password/i);
  // The redactor knows every secret form the adapters produce.
  const red = SEC.redactSecrets(Object.values(secrets).join('\n'), SEC.knownSecretValues(cfg, f.creds));
  for (const v of Object.values(CANARY)) assert.ok(!red.includes(v.split(':')[1]), 'redacted');
  assert.doesNotMatch(SEC.redactSecrets(secrets.infra_docker_config), /"auth": "[^*]/);
});

test('generated dir: atomic current link, re-apply idempotent, previous kept, no config removes it', () => {
  const f = exampleFixture();
  const data = tmp('aura-data-');
  const dir = STORE.infraDir(data);
  assert.deepEqual(R.applyGenerated(dir, { systemBundle: SYSTEM }), { digest: null, dir: null, changed: false });
  STORE.writeStore(dir, STORE.stageConfig(f.file));
  const a = R.applyGenerated(dir, { systemBundle: SYSTEM });
  assert.equal(a.changed, true);
  const cur = join(dir, 'generated', 'current');
  assert.ok(lstatSync(cur).isSymbolicLink());
  assert.equal(readlinkSync(cur), a.digest.slice(7));
  const m1 = statSync(join(cur, 'npmrc')).mtimeMs;
  const b = R.applyGenerated(dir, { systemBundle: SYSTEM });
  assert.deepEqual(b, { ...a, changed: false }, 're-apply: same digest, nothing written');
  assert.equal(statSync(join(cur, 'npmrc')).mtimeMs, m1);
  const manifest = JSON.parse(readFileSync(join(cur, 'manifest.json'), 'utf8'));
  assert.equal(manifest.digest, a.digest);
  assert.match(readFileSync(join(cur, 'env.sh'), 'utf8'), /^export NPM_CONFIG_GLOBALCONFIG='\/etc\/aura\/infra\/npmrc'$/m);
  for (const p of walk(cur)) assert.equal(statSync(join(cur, p)).mode & 0o022, 0, `${p} not group/other writable`);
  // A changed config renders a new digest; the previous dir stays for rollback, older ones go.
  STORE.writeStore(dir, STORE.stageConfig(writeCfg(f, EXAMPLE.replace('proxy.corp.example:3128', 'proxy2.corp.example:3128'))));
  const c = R.applyGenerated(dir, { systemBundle: SYSTEM });
  assert.notEqual(c.digest, a.digest);
  assert.deepEqual(readdirSync(join(dir, 'generated')).sort(), [a.digest.slice(7), c.digest.slice(7), 'current'].sort());
  // CLI: what os/boot.sh runs.
  const out = execFileSync(process.execPath, [join(ROOT, 'os/infra/render.mjs'), 'apply', '--data', data, '--system-bundle', writeSys()]).toString();
  assert.match(out, /^infra: sha256:[0-9a-f]{64} \((rendered|unchanged)\)$/m);
});

const writeCfg = (f, text) => { const p = join(f.dir, 'infra2.yaml'); writeFileSync(p, text); return p; };
const writeSys = () => { const p = join(tmp(), 'sys.pem'); writeFileSync(p, SYSTEM); return p; };

// C13: a running workload keeps the digest it was started with (6B.IC) mounted, so the prune
// keeps every digest still in use, and keeps all of them when that can't be told.
const proxyCfg = (f, n) => writeCfg(f, EXAMPLE.replace('proxy.corp.example:3128', `proxy${n}.corp.example:3128`));
const genDirs = (dir) => readdirSync(join(dir, 'generated')).filter((e) => e !== 'current').sort();

test('generated dir prune: an in-use digest survives re-applies, unused old ones go, an unknown scan keeps all', () => {
  const f = exampleFixture();
  const dir = STORE.infraDir(tmp('aura-data-'));
  STORE.writeStore(dir, STORE.stageConfig(f.file));
  const used = R.applyGenerated(dir, { systemBundle: SYSTEM, inUse: new Set(), graceMs: 0 }).digest.slice(7);
  const inUse = new Set([used]);
  const seen = [used];
  for (const n of [1, 2, 3]) {
    STORE.writeStore(dir, STORE.stageConfig(proxyCfg(f, n)));
    seen.push(R.applyGenerated(dir, { systemBundle: SYSTEM, inUse, graceMs: 0 }).digest.slice(7));
  }
  // kept: the in-use start digest, the previous and the current; the unused intermediate one is pruned
  assert.deepEqual(genDirs(dir), [used, seen[2], seen[3]].sort());
  assert.ok(existsSync(join(dir, 'generated', used, 'ca-bundle.pem')), 'the mounted render is intact');
  // unknown (scan failed): nothing beyond the new and previous is pruned
  for (const n of [4, 5]) {
    STORE.writeStore(dir, STORE.stageConfig(proxyCfg(f, n)));
    seen.push(R.applyGenerated(dir, { systemBundle: SYSTEM, inUse: null, graceMs: 0 }).digest.slice(7));
  }
  assert.deepEqual(genDirs(dir), [used, seen[2], seen[3], seen[4], seen[5]].sort());
  // no longer in use: the old ones go again (current and previous stay)
  STORE.writeStore(dir, STORE.stageConfig(proxyCfg(f, 6)));
  const last = R.applyGenerated(dir, { systemBundle: SYSTEM, inUse: new Set(), graceMs: 0 }).digest.slice(7);
  assert.deepEqual(genDirs(dir), [seen[5], last].sort());
  assert.equal(readlinkSync(join(dir, 'generated', 'current')), last, 'the current link is unchanged in kind');
});

test('generated dir prune: docker inspect and /proc cmdline parsers find the mounted digests', () => {
  const h = (c) => c.repeat(64);
  const inspect = [
    { Id: 'a', HostConfig: { Mounts: [{ Type: 'volume', Source: 'aura-app-data', Target: '/etc/aura/infra', ReadOnly: true, VolumeOptions: { Subpath: `aura/infra/generated/${h('a')}` } }, { Type: 'volume', Source: 'home', Target: '/home/aura' }] }, Mounts: [{ Type: 'volume', Name: 'aura-app-data', Source: '/var/lib/docker/volumes/aura-app-data/_data', Destination: '/etc/aura/infra' }] },
    { Id: 'b', HostConfig: { Binds: [`/data/aura/infra/generated/${h('b')}:/etc/aura/infra:ro`], Mounts: null } },
    { Id: 'c', HostConfig: { Mounts: [{ Type: 'volume', VolumeOptions: { Subpath: 'aura/infra/generated/current' } }] } },
    { Id: 'd', HostConfig: {} },
  ];
  assert.deepEqual([...R.digestsInDockerInspect(inspect)].sort(), [h('a'), h('b')]);
  assert.deepEqual([...R.digestsInDockerInspect(null)], []);
  const cmd = ['proot', '-r', '/rootfs', `--bind=/data/aura/infra/generated/${h('c')}:/etc/aura/infra`, '--bind=/etc/hosts:/etc/hosts', 'sh', ''].join('\0');
  assert.deepEqual([...R.digestsInCmdline(cmd)], [h('c')]);
  assert.deepEqual([...R.digestsInCmdline(['node', 'x', `aura/infra/generated/${h('d')}0`].join('\0'))], [], 'not a digest name');
  assert.deepEqual([...R.digestsInCmdline('bash\0-l\0')], []);
});

const fakeBin = () => { const bin = tmp('aura-fakedocker-'); return (name, body) => { const p = join(bin, name); writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 }); return p; }; };
const fakeProc = (digest) => {
  const proc = tmp('aura-proc-');
  mkdirSync(join(proc, '42'));
  writeFileSync(join(proc, '42', 'cmdline'), `proot\0--bind=/data/aura/infra/generated/${digest}:/etc/aura/infra\0`);
  mkdirSync(join(proc, '43')); // exited meanwhile: no cmdline (ENOENT)
  mkdirSync(join(proc, 'self'));
  return proc;
};

test('generated dir prune: the scan says unknown when docker fails or answers incompletely, and reads /proc otherwise', () => {
  const fake = fakeBin();
  const bin = tmp('aura-nodocker-');
  const proc = fakeProc('e'.repeat(64));
  assert.equal(R.digestsInUse({ docker: join(bin, 'missing'), proc }), null, 'no docker: unknown');
  assert.equal(R.digestsInUse({ docker: fake('down', 'echo "Cannot connect" >&2; exit 1'), proc }), null, 'daemon error: unknown');
  const inspect = JSON.stringify([{ HostConfig: { Mounts: [{ VolumeOptions: { Subpath: `aura/infra/generated/${'f'.repeat(64)}` } }] } }]);
  const ok = fake('ok', `if [ "$1" = ps ]; then echo c111111111111111111111111111111111111111111111111111111111111111; echo c222222222222222222222222222222222222222222222222222222222222222; else echo '${inspect}'; echo 'Error: No such container: c222222222222222222222222222222222222222222222222222222222222222' >&2; exit 1; fi`);
  assert.deepEqual([...R.digestsInUse({ docker: ok, proc })].sort(), ['e'.repeat(64), 'f'.repeat(64)]);
  assert.equal(R.digestsInUse({ docker: fake('bad', 'if [ "$1" = ps ]; then echo c111111111111111111111111111111111111111111111111111111111111111; else echo "[]"; echo "permission denied" >&2; exit 1; fi'), proc }), null, 'other inspect error: unknown');
  assert.deepEqual([...R.digestsInUse({ docker: fake('none', 'exit 0'), proc })], ['e'.repeat(64)], 'no containers: /proc only');
  assert.equal(R.digestsInUse({ docker: fake('nostderr', 'if [ "$1" = ps ]; then echo c111111111111111111111111111111111111111111111111111111111111111; else echo "[]"; exit 1; fi'), proc }), null, 'failed inspect, empty stderr: unknown');
  assert.equal(R.digestsInUse({ docker: fake('short', `if [ "$1" = ps ]; then echo c111111111111111111111111111111111111111111111111111111111111111; echo c222222222222222222222222222222222222222222222222222222222222222; else echo '${inspect}'; fi`), proc }), null, 'exit 0 but a container missing from the answer: unknown');
  assert.equal(R.digestsInUse({ docker: fake('notids', 'if [ "$1" = ps ]; then echo "WARNING: something"; else echo "[]"; fi'), proc }), null, 'ps output that is not a container id list: unknown');
  assert.equal(R.digestsInUse({ docker: fake('empty', 'if [ "$1" = ps ]; then echo c111111111111111111111111111111111111111111111111111111111111111; fi'), proc }), null, 'exit 0, empty stdout: unknown');
  assert.equal(R.digestsInUse({ docker: fake('short2', `if [ "$1" = ps ]; then echo c111111111111111111111111111111111111111111111111111111111111111; echo c222222222222222222222222222222222222222222222222222222222222222; echo c333333333333333333333333333333333333333333333333333333333333333; else echo '${inspect}'; echo 'Error: No such container: c222222222222222222222222222222222222222222222222222222222222222' >&2; exit 1; fi`), proc }), null, 'answer + missing != ids: unknown');
  assert.equal(R.digestsInUse({ docker: fake('slow', 'exec sleep 5'), proc, budgetMs: 200 }), null, 'over the budget: unknown');
  const noProc = tmp('aura-proc-empty-');
  assert.equal(R.digestsInUse({ docker: fake('none2', 'exit 0'), proc: noProc }), null, 'no /proc entries: unknown');
  if (process.getuid?.() !== 0) {
    const locked = fakeProc('e'.repeat(64));
    writeFileSync(join(locked, '43', 'cmdline'), 'x'); chmodSync(join(locked, '43', 'cmdline'), 0);
    assert.equal(R.digestsInUse({ docker: fake('none3', 'exit 0'), proc: locked }), null, 'an unreadable cmdline: unknown');
  }
});

test('generated dir prune: the default scan path (fakes) keeps mounted digests; young dirs get a grace period', () => {
  const f = exampleFixture();
  const dir = STORE.infraDir(tmp('aura-data-'));
  const fake = fakeBin();
  const nodocker = { docker: fake('none', 'exit 0') };
  STORE.writeStore(dir, STORE.stageConfig(f.file));
  const first = R.applyGenerated(dir, { systemBundle: SYSTEM, scan: { ...nodocker, proc: fakeProc('0'.repeat(64)) }, graceMs: 0 }).digest.slice(7);
  const inspect = JSON.stringify([{ HostConfig: { Mounts: [{ VolumeOptions: { Subpath: `aura/infra/generated/${first}` } }] } }]);
  const scan = { docker: fake('ok', `if [ "$1" = ps ]; then echo c111111111111111111111111111111111111111111111111111111111111111; else echo '${inspect}'; fi`), proc: fakeProc('0'.repeat(64)) };
  const seen = [first];
  for (const n of [1, 2, 3]) {
    STORE.writeStore(dir, STORE.stageConfig(proxyCfg(f, n)));
    seen.push(R.applyGenerated(dir, { systemBundle: SYSTEM, scan, graceMs: 0 }).digest.slice(7));
  }
  assert.deepEqual(genDirs(dir), [first, seen[2], seen[3]].sort(), 'the container-mounted digest stays, the unused one goes');
  // A broken docker on the default path: nothing is pruned, the apply still succeeds.
  STORE.writeStore(dir, STORE.stageConfig(proxyCfg(f, 4)));
  const r = R.applyGenerated(dir, { systemBundle: SYSTEM, scan: { docker: fake('down', 'exit 1'), proc: scan.proc }, graceMs: 0 });
  assert.equal(r.changed, true);
  assert.deepEqual(genDirs(dir), [first, seen[2], seen[3], r.digest.slice(7)].sort());
  // Grace: with the default 10 minutes every dir here is young, so nothing is pruned even though unused.
  STORE.writeStore(dir, STORE.stageConfig(proxyCfg(f, 5)));
  const g = R.applyGenerated(dir, { systemBundle: SYSTEM, inUse: new Set() }).digest.slice(7);
  assert.deepEqual(genDirs(dir), [first, seen[2], seen[3], r.digest.slice(7), g].sort(), 'young dirs are kept');
  // Once old enough they go.
  const old = new Date(Date.now() - 11 * 60_000);
  for (const e of genDirs(dir)) utimesSync(join(dir, 'generated', e), old, old);
  STORE.writeStore(dir, STORE.stageConfig(proxyCfg(f, 6)));
  const h = R.applyGenerated(dir, { systemBundle: SYSTEM, inUse: new Set() }).digest.slice(7);
  assert.deepEqual(genDirs(dir), [g, h].sort());
});

test('apt: mirrors keep the path; the managed block replaces only itself', () => {
  const m = { 'deb.debian.org': 'https://m.corp/debian-remote/', 'security.debian.org': 'https://m.corp/sec' };
  const deb822 = 'Types: deb\nURIs: http://deb.debian.org/debian\nSuites: bookworm bookworm-updates\n\nTypes: deb\nURIs: http://deb.debian.org/debian-security\n';
  assert.equal(A.apt.rewriteAptSources(deb822, m), deb822.replaceAll('http://deb.debian.org', 'https://m.corp/debian-remote'));
  assert.equal(A.apt.rewriteAptSources('deb http://security.debian.org/debian-security bookworm-security main\ndeb http://deb.debian.org.evil/x y\n', m),
    'deb https://m.corp/sec/debian-security bookworm-security main\ndeb http://deb.debian.org.evil/x y\n');
  const orig = '# keep\nfoo\n';
  const once = A.apt.withManagedBlock(orig, 'a\nb');
  assert.ok(once.startsWith(orig));
  assert.equal(A.apt.withManagedBlock(once, 'a\nb'), once, 'idempotent');
  assert.equal(A.apt.withManagedBlock(A.apt.withManagedBlock(once, 'c'), null), orig, 'removal restores the text byte-identically');
});

// ── the image build helper ──────────────────────────────────────────────────

function runHelper({ files = {}, secrets = {}, sources = {}, script = 'env' } = {}) {
  const d = tmp('aura-buildenv-');
  const ai = join(d, 'infra'), as = join(d, 'secrets'), aw = join(d, 'build'), ae = join(d, 'apt');
  for (const [dir, map] of [[ai, files], [as, secrets], [ae, sources]]) {
    mkdirSync(dir, { recursive: true });
    for (const [k, v] of Object.entries(map)) { mkdirSync(dirname(join(dir, k)), { recursive: true }); writeFileSync(join(dir, k), v); }
  }
  mkdirSync(join(ae, 'sources.list.d'), { recursive: true });
  const env = { PATH: process.env.PATH, AURA_INFRA_DIR: ai, AURA_SECRETS_DIR: as, AURA_BUILD_TMP: aw, AURA_APT_ETC: ae };
  const r = spawnSync('sh', ['-c', `. "$0" || exit 9; ${script}`, join(ROOT, 'os/infra/build-env.sh')], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return { out: r.stdout, aw, d };
}

test('build-env.sh without a config (the empty context): no env, URLs unchanged, nothing written', () => {
  const { out, aw } = runHelper({ script: 'env | grep -v "^AURA_\\|^PATH=\\|^PWD=\\|^SHLVL=\\|^_=" ; aura_url https://github.com/x/y' });
  assert.equal(out, 'https://github.com/x/y\n');
  assert.equal(existsSync(aw), false);
});

test('build-env.sh with the rendered config and secrets: env, rewrites, apt mirror parity, auth only in the tmpfs', () => {
  const cfg = cfgOf(CASES.example);
  const { tree } = R.renderTree(A.renderInfra(cfg, VIEW));
  const f = exampleFixture();
  const secrets = SEC.renderBuildSecrets(C.parseInfraConfig(EXAMPLE).config, f.creds);
  const deb822 = 'Types: deb\nURIs: http://deb.debian.org/debian\nSuites: bookworm\n\nTypes: deb\nURIs: http://deb.debian.org/debian-security\nSuites: bookworm-security\n';
  const { out, aw } = runHelper({
    files: tree, secrets, sources: { 'sources.list.d/debian.sources': deb822 },
    script: 'echo "P=$HTTPS_PROXY"; echo "N=$NO_PROXY"; echo "U=$NPM_CONFIG_USERCONFIG"; echo "A=$APT_CONFIG"; echo "G=$GIT_CONFIG_VALUE_2"; echo "K=$GIT_CONFIG_KEY_0"; echo "C=$COREPACK_NPM_USERNAME"; aura_url https://github.com/project-zot/zot/releases/download/v1/zot; aura_url https://example.org/x',
  });
  const v = Object.fromEntries(out.trim().split('\n').filter((l) => /^[A-Z]=/.test(l)).map((l) => [l[0], l.slice(2)]));
  assert.equal(v.P, `http://${CANARY.proxy}@proxy.corp.example:3128/`, 'the secret proxy URL, for this step only');
  assert.match(v.N, /aura-shell/);
  assert.equal(v.U, join(aw, 'npmrc'));
  assert.match(readFileSync(v.U, 'utf8'), /registry=https:\/\/artifactory[\s\S]*_auth=/, 'public npmrc + auth (pnpm reads no global npmrc)');
  assert.equal(v.C, 'art');
  assert.match(v.G, /^store --file=.*infra_git$/, 'after the two mTLS entries (IC-8)');
  assert.equal(v.K, 'http.https://artifactory.corp.example/.sslCert');
  assert.match(out, /^https:\/\/artifactory\.corp\.example\/github-releases\/project-zot\/zot\/releases\/download\/v1\/zot$/m);
  assert.match(out, /^https:\/\/example\.org\/x$/m);
  const aptConf = readFileSync(v.A, 'utf8');
  assert.match(aptConf, /Acquire::https::CAInfo "\/etc\/aura\/infra\/ca-bundle\.pem";/);
  assert.match(aptConf, /Dir::Etc::netrc ".*infra_apt_auth";/);
  assert.doesNotMatch(aptConf, /CANARY/);
  const mirrored = readFileSync(join(aw, 'apt/sources.list.d/debian.sources'), 'utf8');
  assert.equal(mirrored, A.apt.rewriteAptSources(deb822, cfg.registries.apt.mirrors), 'sh and JS rewrite the same way');
});

// ── the real tools read the rendered system layer; user and project files win ──

function toolEnv(dir, extra = {}) {
  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  // COREPACK_HOME: the image's pinned corepack cache (Dockerfile); without it corepack fetches pnpm from the registry.
  const corepack = process.env.COREPACK_HOME ? { COREPACK_HOME: process.env.COREPACK_HOME } : {};
  return { PATH: process.env.PATH, HOME: home, COREPACK_ENABLE_DOWNLOAD_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '', ...corepack, ...extra };
}
const have = (bin) => spawnSync('sh', ['-c', `command -v ${bin}`]).status === 0;

test('npm: the rendered npmrc is the global layer; ~/.npmrc and a project .npmrc win', { skip: !have('npm') && 'no npm' }, () => {
  const d = tmp('aura-tools-');
  const { tree } = R.renderTree(A.renderInfra(cfgOf(CASES.example), VIEW));
  writeFileSync(join(d, 'npmrc'), tree.npmrc);
  const env = toolEnv(d, { NPM_CONFIG_GLOBALCONFIG: join(d, 'npmrc') });
  const proj = join(d, 'proj'); mkdirSync(proj); writeFileSync(join(proj, 'package.json'), '{}');
  const get = () => execFileSync('npm', ['config', 'get', 'registry'], { cwd: proj, env }).toString().trim();
  assert.equal(get(), 'https://artifactory.corp.example/api/npm/npm-remote/');
  writeFileSync(join(env.HOME, '.npmrc'), 'registry=https://user.example/\n');
  assert.equal(get(), 'https://user.example/');
  writeFileSync(join(proj, '.npmrc'), 'registry=https://proj.example/\n');
  assert.equal(get(), 'https://proj.example/');
});

test('pnpm: the rendered npmrc as a system operation\'s user config; a project .npmrc still wins', { skip: !have('pnpm') && 'no pnpm' }, (t) => {
  const d = tmp('aura-tools-');
  const { tree } = R.renderTree(A.renderInfra(cfgOf(CASES.example), VIEW));
  writeFileSync(join(d, 'npmrc'), tree.npmrc);
  const proj = join(d, 'proj'); mkdirSync(proj); writeFileSync(join(proj, 'package.json'), '{}');
  const env = toolEnv(d, { NPM_CONFIG_USERCONFIG: join(d, 'npmrc') });
  const get = () => { const r = spawnSync('pnpm', ['config', 'get', 'registry'], { cwd: proj, env, encoding: 'utf8' }); return `${r.stdout}${r.stderr}`.trim(); };
  const first = get();
  if (/Could not download/.test(first)) {
    // pnpm 12's launcher wants a native binary this host has not cached: that download itself must
    // already go to the rendered registry (it reads the same user config).
    assert.match(first, /artifactory\.corp\.example\/api\/npm\/npm-remote/, first);
    return t.skip('pnpm native binary not cached here: only its download path was checked');
  }
  assert.equal(first.split('\n').pop(), 'https://artifactory.corp.example/api/npm/npm-remote/');
  writeFileSync(join(proj, '.npmrc'), 'registry=https://proj.example/\n');
  assert.equal(get().split('\n').pop(), 'https://proj.example/');
});

test('npm adapter (owner C14 C2): pnpm_config_registry = registries.npm.url for workloads and sessions; absent without a registry', () => {
  const ex = A.renderInfra(cfgOf(CASES.example), VIEW);
  assert.equal(ex.env.pnpm_config_registry, 'https://artifactory.corp.example/api/npm/npm-remote/');
  assert.match(ex.files.npmrc, /^registry=https:\/\/artifactory\.corp\.example\/api\/npm\/npm-remote\/$/m, 'the same registry as npm\'s global layer');
  assert.equal(A.renderInfra(cfgOf(CASES['proxy-only']), VIEW).env.pnpm_config_registry, undefined);
  assert.equal(A.renderInfra(cfgOf(CASES['ca-replace']), { files: FILES }).env.pnpm_config_registry, undefined);
});

test('pnpm: in a session with no user configuration the render\'s env gives the registry; a shell export or --registry overrides', { skip: !have('pnpm') && 'no pnpm' }, (t) => {
  const d = tmp('aura-tools-');
  const r = A.renderInfra(cfgOf(CASES.example), VIEW);
  const proj = join(d, 'proj'); mkdirSync(proj); writeFileSync(join(proj, 'package.json'), '{}');
  const env = toolEnv(d, { pnpm_config_registry: r.env.pnpm_config_registry, NPM_CONFIG_GLOBALCONFIG: join(d, 'npmrc') });
  const get = (e = env, args = []) => { const x = spawnSync('pnpm', ['config', 'get', 'registry', ...args], { cwd: proj, env: e, encoding: 'utf8' }); return `${x.stdout}${x.stderr}`.trim(); };
  const first = get();
  if (/Could not download/.test(first)) return t.skip('pnpm native binary not cached here');
  assert.equal(first.split('\n').pop(), 'https://artifactory.corp.example/api/npm/npm-remote/');
  assert.equal(get({ ...env, pnpm_config_registry: 'https://mine.example/' }).split('\n').pop(), 'https://mine.example/');
  assert.equal(get(env, ['--registry', 'https://flag.example/']).split('\n').pop(), 'https://flag.example/');
});

test('pip: the rendered pip.conf is the XDG system layer; ~/.config/pip/pip.conf wins', { skip: !have('pip3') && 'no pip3' }, () => {
  const d = tmp('aura-tools-');
  const { tree } = R.renderTree(A.renderInfra(cfgOf(CASES.example), VIEW));
  mkdirSync(join(d, 'xdg/pip'), { recursive: true });
  writeFileSync(join(d, 'xdg/pip/pip.conf'), tree['xdg/pip/pip.conf']);
  const env = toolEnv(d, { XDG_CONFIG_DIRS: join(d, 'xdg'), PIP_DISABLE_PIP_VERSION_CHECK: '1' });
  const get = () => execFileSync('pip3', ['config', 'list'], { env }).toString();
  assert.match(get(), /^global\.index-url='https:\/\/artifactory\.corp\.example\/api\/pypi\/pypi-remote\/simple'$/m);
  mkdirSync(join(env.HOME, '.config/pip'), { recursive: true });
  writeFileSync(join(env.HOME, '.config/pip/pip.conf'), '[global]\nindex-url = https://user.example/simple\n');
  assert.match(get(), /^global\.index-url='https:\/\/user\.example\/simple'$/m);
});

test('uv.toml: python-downloads = "manual" only with an internal index; never an insecure host', () => {
  const uv = (c, v = VIEW) => A.renderInfra(cfgOf(c), v).files['xdg/uv/uv.toml'] ?? '';
  assert.match(uv(CASES.example), /^python-downloads = "manual"$/m);
  assert.match(uv(CASES['http-index']), /^python-downloads = "manual"$/m);
  assert.doesNotMatch(uv(CASES['ca-replace'], { files: FILES }), /python-downloads/, 'a CA alone changes no uv behaviour');
  for (const c of Object.keys(CASES)) assert.doesNotMatch(uv(CASES[c], c === 'ca-replace' ? { files: FILES } : VIEW), /allow-insecure-host|extra-index-url/);
});

test('git: GIT_CONFIG_SYSTEM carries the CA and mirror rewrites; ~/.gitconfig wins', { skip: !have('git') && 'no git' }, () => {
  const d = tmp('aura-tools-');
  const { tree } = R.renderTree(A.renderInfra(cfgOf(CASES.example), VIEW));
  writeFileSync(join(d, 'gitconfig'), tree.gitconfig);
  const env = toolEnv(d, { GIT_CONFIG_SYSTEM: join(d, 'gitconfig') });
  delete env.GIT_CONFIG_NOSYSTEM;
  const get = (k) => execFileSync('git', ['config', '--get', k], { env }).toString().trim();
  assert.equal(get('http.sslCAInfo'), '/etc/aura/infra/ca-bundle.pem');
  assert.equal(get('url.https://git.corp.example/mirror/github/.insteadOf'), 'https://github.com/');
  writeFileSync(join(env.HOME, '.gitconfig'), '[http]\n\tsslCAInfo = /home/me/ca.pem\n');
  assert.equal(get('http.sslCAInfo'), '/home/me/ca.pem');
});

test('apt: the drop-in parses (apt-config), proxy, DIRECT and CA as rendered', { skip: !have('apt-config') && 'no apt-config' }, () => {
  const d = tmp('aura-tools-');
  const { tree } = R.renderTree(A.renderInfra(cfgOf(CASES.example), VIEW));
  const f = join(d, '90aura-infra');
  writeFileSync(f, tree['apt/apt.conf.d/90aura-infra']);
  const dump = execFileSync('apt-config', ['-c', f, 'dump', 'Acquire'], { env: { PATH: process.env.PATH } }).toString();
  assert.match(dump, /Acquire::https::Proxy "http:\/\/proxy\.corp\.example:3128";/);
  assert.match(dump, /Acquire::https::Proxy::artifactory\.corp\.example "DIRECT";/);
  assert.match(dump, /Acquire::https::CAInfo "\/etc\/aura\/infra\/ca-bundle\.pem";/);
});

test('node: the flags the env enables exist in this Node', () => {
  const help = execFileSync(process.execPath, ['--help']).toString();
  for (const f of ['--use-env-proxy', '--use-openssl-ca']) assert.ok(help.includes(f), f);
  // The rendered Node env (env proxy, extra CAs, --use-openssl-ca, the experimental-proxy warning off) starts a process cleanly.
  const d = tmp('aura-node-');
  writeFileSync(join(d, 'ca.pem'), execFileSync('openssl', ['req', '-x509', '-newkey', 'ed25519', '-nodes', '-keyout', join(d, 'k'), '-days', '2', '-subj', '/CN=t']));
  const r = spawnSync(process.execPath, ['-e', 'process.stdout.write("ok")'], {
    env: { PATH: process.env.PATH, ...A.renderInfra(cfgOf(CASES['ca-replace'].replace('version: 1\n', 'version: 1\nnetwork:\n  proxy:\n    https: http://127.0.0.1:9\n')), { files: FILES }).env, NODE_EXTRA_CA_CERTS: join(d, 'ca.pem') }, encoding: 'utf8',
  });
  assert.equal(r.stdout, 'ok', r.stderr);
  assert.doesNotMatch(r.stderr, /Warning|Ignoring/);
});

// ── Dockerfile and compose (IC-3) ───────────────────────────────────────────

const DOCKERFILE = readFileSync(join(ROOT, 'Dockerfile'), 'utf8');
const runs = () => DOCKERFILE.replace(/\\\n/g, ' ').split('\n').filter((l) => /^RUN /.test(l));

test('Dockerfile: every network step reads the infrastructure inputs; nothing secret in ARG/ENV', () => {
  const net = runs().filter((l) => /curl -|apt-get |git clone|pnpm install|corepack prepare|npm (i|install|ci) |aura-pnpm\/install\.mjs/.test(l));
  assert.ok(net.length >= 10, `${net.length} network steps`);
  for (const l of net) {
    for (const need of ['source=os/infra/build-env.sh', 'from=aura-infra-public,target=/etc/aura/infra', 'id=infra_proxy ', 'id=infra_mtls ', 'type=tmpfs,target=/run/aura-build', '. /run/aura-infra/build-env.sh']) {
      assert.ok(l.includes(need), `${need} missing in: ${l.slice(0, 120)}`);
    }
    if (/apt-get /.test(l)) assert.ok(l.includes('id=infra_apt_auth'), l.slice(0, 120));
    for (const u of l.match(/curl[^&]*?https?:\/\/\S+/g) ?? []) assert.match(u, /aura_url "https?:/, `download not mirror-aware: ${u}`);
  }
  assert.match(DOCKERFILE, /^FROM scratch AS aura-infra-public$/m, 'the empty default context');
  for (const m of DOCKERFILE.matchAll(/^(ARG|ENV)\s+(\S+)/gm)) assert.doesNotMatch(m[2], /proxy|secret|token|auth|password|infra_/i, m[0]);
  assert.doesNotMatch(DOCKERFILE.replace(/^#.*$/gm, ''), /\/run\/secrets\/[^\s"]*\s*>/, 'a secret is never copied into a file of a layer');
  for (const m of DOCKERFILE.matchAll(/^FROM\s+(\S+)/gm)) assert.ok(m[1] === 'scratch' || m[1].startsWith('${DOCKER_IO_REGISTRY}/') || /^[a-z-]+$/.test(m[1]), `base image not mirror-aware: ${m[1]}`);
  assert.doesNotMatch(DOCKERFILE, /--from=[a-z0-9.-]+\/[^\s]+/, 'COPY --from an image goes through a stage (mirror-aware)');
});

test('Dockerfile: pnpm pinned, no agent CLI baked in, no silent install, buildx in the image', () => {
  const code = DOCKERFILE.replace(/^#.*$/gm, '');
  assert.doesNotMatch(code, /@latest/);
  assert.doesNotMatch(code, /claude-code|@anthropic-ai|@openai\/codex/);
  assert.doesNotMatch(code, /npm (i|install) -g[^\n]*\|\| true/);
  assert.match(code, /^ARG PNPM_VERSION=\d+\.\d+\.\d+$/m);
  assert.match(code, /^ARG PNPM_INTEGRITY=sha512-[A-Za-z0-9+/]{86}==$/m);
  assert.match(code, /node \/run\/aura-pnpm\/install\.mjs "pnpm@\$\{PNPM_VERSION\}" "\$\{PNPM_INTEGRITY\}"/);
  // Once per image: the shell (base) and the app/Terminal image (aura-base, owner C14 C2); never per build stage.
  const stageOf = (i) => [...code.slice(0, i).matchAll(/^FROM\s+\S+\s+AS\s+(\S+)$/gm)].pop()?.[1];
  assert.deepEqual([...code.matchAll(/aura-pnpm\/install\.mjs/g)].map((m) => stageOf(m.index)), ['aura-base', 'base'], 'pnpm is installed in base and aura-base only');
  assert.doesNotMatch(code, /corepack prepare|corepack enable(?! yarn)/, 'D94-PNPM: corepack provides no pnpm');
  assert.match(code, /cli-plugins\/docker-buildx/);
});

test('Dockerfile (owner C14 C2): the Terminal image ships pnpm, pip and uv, pinned; npm/npx are Node\'s own', () => {
  const code = DOCKERFILE.replace(/^#.*$/gm, '');
  const stage = (n) => { const i = code.search(new RegExp(`^FROM\\s+\\S+\\s+AS\\s+${n}$`, 'm')); const j = code.slice(i + 1).search(/^FROM\s/m); return code.slice(i, j < 0 ? undefined : i + 1 + j); };
  const base = stage('aura-base');
  assert.match(code, /^ARG PIP_DEB_VERSION=\d[\w.+~-]*$/m);
  assert.match(base, /python3-pip=\$\{PIP_DEB_VERSION\}/, 'pip: Debian\'s package at a pinned version');
  assert.match(code, /^ARG UV_VERSION=\d+\.\d+\.\d+$/m);
  for (const a of ['AMD64', 'ARM64']) assert.match(code, new RegExp(`^ARG UV_SHA256_${a}=[0-9a-f]{64}$`, 'm'));
  assert.match(base, /aura_url "https:\/\/github\.com\/astral-sh\/uv\/releases\/download\/\$\{UV_VERSION\}\//, 'uv through registries.artifacts');
  assert.match(base, /sha256sum -c -/, 'uv: the digest is checked before anything is installed');
  assert.match(base, /\[ "\$\(uv --version \| cut -d' ' -f2\)" = "\$\{UV_VERSION\}" \]/);
  assert.match(base, /\[ "\$\(pnpm --version\)" = "\$\{PNPM_VERSION\}" \]/);
  assert.doesNotMatch(code, /\bnpm\b[^\n]*\bpnpm\b[^\n]*\b(ln|alias)\b|alias npm=|ln -s[^\n]*pnpm[^\n]*\/npm\b/, 'no npm alias or shim to pnpm');
  assert.doesNotMatch(base, /npm (i|install) -g npm|corepack enable(?! yarn)/, 'npm/npx stay the Node image\'s own');
});

// ── D94-PNPM: pnpm through npm, pinned by version and sha512 ────────────────

const PNPM = await import(join(ROOT, 'os/pnpm/install.mjs'));
const PNPM_LOCK = JSON.parse(readFileSync(join(ROOT, 'os/pnpm/package-lock.json'), 'utf8'));
const dfArg = (n) => new RegExp(`^ARG ${n}=(\\S+)$`, 'm').exec(DOCKERFILE)[1];

test('D94-PNPM: one pnpm version and integrity: Dockerfile ARGs = os/pnpm lock = root packageManager', () => {
  const version = dfArg('PNPM_VERSION');
  assert.equal(JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).packageManager, `pnpm@${version}`);
  assert.equal(JSON.parse(readFileSync(join(ROOT, 'os/pnpm/package.json'), 'utf8')).dependencies.pnpm, version);
  const pin = PNPM.pinFromLock(PNPM_LOCK, version, dfArg('PNPM_INTEGRITY'), '@pnpm/exe.linux-x64');
  assert.deepEqual(pin.packages.map(([n]) => n), ['pnpm', '@pnpm/exe.linux-x64']);
  for (const a of ['x64', 'arm64']) assert.match(PNPM.lockedIntegrity(PNPM_LOCK, `@pnpm/exe.linux-${a}`, version), /^sha512-/);
  for (const [k, e] of Object.entries(PNPM_LOCK.packages)) if (k) assert.match(e.resolved, /^https:\/\/registry\.npmjs\.org\//, `${k}: npm rewrites only the default registry host (replace-registry-host)`);
  assert.equal(PNPM.hostExe('linux', 'x64', 'glibc'), '@pnpm/exe.linux-x64');
  assert.equal(PNPM.hostExe('linux', 'arm64', 'musl'), '@pnpm/exe.linux-arm64-musl');
});

test('D94-PNPM: a mismatched pin fails closed (Dockerfile integrity, lock version, missing native package)', () => {
  const version = dfArg('PNPM_VERSION');
  const other = PNPM_LOCK.packages['node_modules/@pnpm/exe.linux-arm64'].integrity;
  assert.throws(() => PNPM.pinFromLock(PNPM_LOCK, version, other, '@pnpm/exe.linux-x64'), /the Dockerfile records/);
  assert.throws(() => PNPM.pinFromLock(PNPM_LOCK, version, 'sha1-abc', '@pnpm/exe.linux-x64'), /not a sha512 SRI/);
  assert.throws(() => PNPM.pinFromLock(PNPM_LOCK, '12.18.1', dfArg('PNPM_INTEGRITY'), '@pnpm/exe.linux-x64'), /build asks for 12\.18\.1/);
  assert.throws(() => PNPM.pinFromLock(PNPM_LOCK, 'latest', dfArg('PNPM_INTEGRITY')), /not an exact pnpm version/);
  assert.throws(() => PNPM.pinFromLock(PNPM_LOCK, version, dfArg('PNPM_INTEGRITY'), '@pnpm/exe.sunos-x64'), /no @pnpm\/exe\.sunos-x64/);
});

/** A fake npm: `view` answers from `registry`, `ci` lays out what npm would install (or fails like EINTEGRITY). */
function fakeNpm(version, registry, { ciFails = false } = {}) {
  const calls = [];
  const npm = (args, { cwd } = {}) => {
    calls.push(args[0] === 'ci' ? args.slice(0, 2) : args.slice(0, 3));
    if (args[0] === 'view') return `${registry[args[1].replace(/@[^@]+$/, '')] ?? ''}\n`;
    if (ciFails) throw new PNPM.PinError('npm ci failed (exit 1)');
    for (const n of ['pnpm', '@pnpm/exe.linux-x64', '@pnpm/exe.linux-x64-musl']) {
      mkdirSync(join(cwd, 'node_modules', n), { recursive: true });
      writeFileSync(join(cwd, 'node_modules', n, 'package.json'), JSON.stringify({ name: n, version }));
    }
    for (const b of PNPM.BINS) writeFileSync(join(cwd, 'node_modules', 'pnpm', b), '#!/bin/sh\n# launcher placeholder\n');
    writeFileSync(join(cwd, 'node_modules', '@pnpm/exe.linux-x64', 'pnpm'), 'NATIVE', { mode: 0o755 });
    return '';
  };
  return { npm, calls };
}

test('D94-PNPM install: packument = lock = Dockerfile, then npm ci --ignore-scripts; native binary over the bins, links on PATH', () => {
  const version = dfArg('PNPM_VERSION');
  const want = dfArg('PNPM_INTEGRITY');
  const exe = '@pnpm/exe.linux-x64';
  const d = tmp('aura-pnpm-');
  const { npm, calls } = fakeNpm(version, { pnpm: want, [exe]: PNPM.lockedIntegrity(PNPM_LOCK, exe, version) });
  const r = PNPM.install({ spec: `pnpm@${version}`, expected: want, dest: join(d, 'lib/aura-pnpm'), bin: join(d, 'bin'), npm, exe });
  assert.deepEqual(calls, [['view', `pnpm@${version}`, 'dist.integrity'], ['view', `${exe}@${version}`, 'dist.integrity'], ['ci', '--ignore-scripts']]);
  assert.equal(r.version, version);
  const pkg = join(d, 'lib/aura-pnpm/node_modules/pnpm');
  for (const b of PNPM.BINS) {
    assert.equal(readFileSync(join(pkg, b), 'utf8'), 'NATIVE', `${b} is the native binary (what pnpm's install.js would place)`);
    assert.equal(readlinkSync(join(d, 'bin', b)), relative(join(d, 'bin'), join(pkg, b)));
  }
  assert.deepEqual(readdirSync(join(d, 'lib/aura-pnpm/node_modules/@pnpm')), ['exe.linux-x64'], 'only the host binary stays');
  assert.equal(existsSync(join(d, 'lib/aura-pnpm.aura-tmp')), false);
});

test('D94-PNPM install fails closed: a packument integrity that differs from the repo stops it before npm ci', () => {
  const version = dfArg('PNPM_VERSION');
  const want = dfArg('PNPM_INTEGRITY');
  const exe = '@pnpm/exe.linux-x64';
  const other = PNPM_LOCK.packages['node_modules/@pnpm/exe.linux-arm64'].integrity;
  for (const registry of [{ pnpm: other, [exe]: PNPM.lockedIntegrity(PNPM_LOCK, exe, version) }, { pnpm: want, [exe]: other }, { pnpm: '', [exe]: '' }]) {
    const d = tmp('aura-pnpm-neg-');
    const { npm, calls } = fakeNpm(version, registry);
    assert.throws(() => PNPM.install({ spec: `pnpm@${version}`, expected: want, dest: join(d, 'lib/aura-pnpm'), bin: join(d, 'bin'), npm, exe }), /dist\.integrity: the registry says .*, the repo pins sha512-/);
    assert.equal(calls.some((c) => c[0] === 'ci'), false, 'nothing downloaded');
    assert.equal(existsSync(join(d, 'lib/aura-pnpm')), false);
    assert.equal(existsSync(join(d, 'bin')), false);
  }
  // npm ci's own check (a tarball that differs from the lock: EINTEGRITY) fails it too, leaving nothing.
  const d = tmp('aura-pnpm-ci-');
  const { npm } = fakeNpm(version, { pnpm: want, [exe]: PNPM.lockedIntegrity(PNPM_LOCK, exe, version) }, { ciFails: true });
  assert.throws(() => PNPM.install({ spec: `pnpm@${version}`, expected: want, dest: join(d, 'lib/aura-pnpm'), bin: join(d, 'bin'), npm, exe }), /npm ci failed/);
  assert.equal(existsSync(join(d, 'lib/aura-pnpm')), false);
  assert.equal(existsSync(join(d, 'lib/aura-pnpm.aura-tmp')), false);
});

test('Dockerfile defaults: the same base images and downloads as before (no config = today)', () => {
  const r = INST.requirements(ROOT, null);
  assert.deepEqual(r.images.map((i) => i.image), ['debian:bookworm-slim', 'docker:29.3.1-cli', 'node:22.23.5-bookworm', 'node:22.23.5-bookworm-slim', 'valkey/valkey:8.1.3-bookworm@sha256:fea8b3e67b15729d4bb70589eb03367bab9ad1ee89c876f54327fc7c6e618571']); // + the builder runner (B), Valkey pinned (G)
  for (const i of r.images) assert.equal(i.via, i.image);
  const hosts = [...new Set(r.downloads.map((d) => new URL(d.url).host))].sort();
  assert.deepEqual(hosts, ['download.docker.com', 'github.com']);
  assert.ok(r.downloads.every((d) => !/\$\{[A-Z]+_VERSION\}/.test(d.url)), 'ARG defaults are expanded');
  assert.deepEqual(r.clones.map((c) => c.url), ['https://github.com/proot-me/proot']);
});

test('compose: no hard-coded DNS (O11: the host resolver unless configured)', () => {
  const compose = YAML.parse(readFileSync(join(ROOT, 'docker-compose.yml'), 'utf8'));
  for (const [name, svc] of Object.entries(compose.services)) assert.equal(svc.dns, undefined, name);
  assert.doesNotMatch(readFileSync(join(ROOT, 'docker-compose.yml'), 'utf8'), /8\.8\.8\.8|1\.1\.1\.1/);
});

test('boot.sh (IC-5): the rendered env is exported for the install and the shell only when a config exists', () => {
  const boot = readFileSync(join(ROOT, 'os/boot.sh'), 'utf8');
  assert.match(boot, /if \[ -f \/data\/aura\/infra\/config\.yaml \]; then\n\s+if run node \/workspace\/os\/infra\/render\.mjs apply --data \/data/);
  assert.match(boot, /\n {4}\. \/etc\/aura\/infra\/env\.sh\n/, 'exported into the boot shell itself (the server inherits it)');
  assert.match(boot, /exec pnpm install' boot-install "\$INFRA_NPMRC"/);
  assert.ok(boot.indexOf('render.mjs apply') < boot.indexOf('exec pnpm install'), 'rendered before the install');
  assert.ok(boot.indexOf('. /etc/aura/infra/env.sh') < boot.indexOf('exec node server.mjs'), 'before the shell starts');
  // Without a config: no env, and links of an earlier config go.
  assert.match(boot, /else\n\s+infra_links off\n\s+rm -f \/etc\/aura\/infra\nfi/);
});
