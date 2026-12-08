// D94-DNS-1 (owner decision 2026-12-08, option A): ONE typed, runtime-neutral name-resolution contract
// (network.dns servers/search, network.hosts) from the stored infrastructure config, shared by the
// release builder (image build, dependency step), the app dependency builder and the runtime
// providers (apps, sidecars, PRoot), the shell and the updater:
//   - per-consumer scope (apply / daemon / inherit / none) decides who takes what;
//   - Docker flags are rendered only in the adapters (`--dns`, `--dns-search`, `--add-host`, compose keys);
//   - no config = unchanged argv and inputs; an unsupported required setting refuses (D105 code + fix);
//   - restricted (infra-public-fallback=deny): never Docker's public fallback resolver, never "no resolver";
//   - the DNS fields are covered by the canonical config digest (infraDigest) and the render digest.
// @security-test infra-public-fallback
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, tmp } from './release-fixtures.mjs';
import { InfraPropagationError, resolveInfraNetwork } from '../dist/infra/propagate.js';
import { infraSpawnView } from '../dist/infra/policy.js';
import { releaseBuildInfra } from '../dist/infra/build.js';
import { containerInfraArgs, containerDnsArgs, InfraNetworkRefusedError, networkShare, prootInfraBinds } from '../dist/runtimes/spawn/infraArgs.js';

const C = await import(join(ROOT, 'os/infra/config.mjs'));
const STORE = await import(join(ROOT, 'os/infra/store.mjs'));
const R = await import(join(ROOT, 'os/infra/render.mjs'));
const P = await import(join(ROOT, 'os/infra/propagate.mjs'));
const INST = await import(join(ROOT, 'os/install/installer.mjs'));
const B = await import(join(ROOT, 'os/release/builder.mjs'));
const CT = await import(join(ROOT, 'os/release/container.mjs'));
const { DEFAULT_BUILD_LIMITS: LIMITS } = await import(join(ROOT, 'os/release/limits.mjs'));

const NET = `version: 1
network:
  dns: { servers: ["10.20.0.2"], search: ["corp.test"] }
  hosts: { "nexus.corp.test": "10.20.0.5", "git.corp.test": "10.20.0.6" }
`;
const PROXY_ONLY = `version: 1
network:
  proxy: { http: "http://proxy.corp.test:3128", https: "http://proxy.corp.test:3128" }
`;
const SYS = '-----BEGIN CERTIFICATE-----\nU1lTVEVN\n-----END CERTIFICATE-----\n';
const ALL = ['shell', 'updater', 'release-image', 'release-deps', 'app-builder', 'app', 'sidecar', 'proot'];

const cfgOf = (yaml) => C.parseInfraConfig(yaml).config;
function stored(yaml) {
  const d = tmp('aura-dns-');
  writeFileSync(join(d, 'infra.yaml'), yaml);
  const data = tmp('aura-dns-data-');
  const dir = STORE.infraDir(data);
  STORE.writeStore(dir, STORE.stageConfig(join(d, 'infra.yaml')));
  const r = R.applyGenerated(dir, { systemBundle: SYS });
  return { data, dir, digest: r.digest, rendered: r.dir };
}
function fakeDocker(resolvConf, { code = 0 } = {}) {
  const d = tmp('aura-dns-docker-');
  const f = join(d, 'docker');
  writeFileSync(join(d, 'out'), resolvConf);
  writeFileSync(f, `#!/bin/sh\necho "$@" >> "${d}/calls"\ncat "${d}/out"\nexit ${code}\n`);
  chmodSync(f, 0o755);
  return { docker: f, calls: () => { try { return readFileSync(join(d, 'calls'), 'utf8'); } catch { return ''; } } };
}

test('schema: network.hosts maps names to IPs; internal/loopback names and non-IPs are refused', () => {
  assert.equal(C.validateInfraConfig(cfgOf(NET)).ok, true);
  for (const [hosts, path] of [[{ 'aura-shell': '10.0.0.1' }, 'network.hosts["aura-shell"]'], [{ localhost: '10.0.0.1' }, 'network.hosts["localhost"]'],
    [{ 'x.corp.test': 'nexus' }, 'network.hosts["x.corp.test"]'], [{ 'bad_name!': '10.0.0.1' }, 'network.hosts["bad_name!"]']]) {
    const r = C.validateInfraConfig({ version: 1, network: { hosts } });
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => e.path === path), JSON.stringify(r.errors));
  }
  assert.equal(C.validateInfraConfig({ version: 1, network: { hosts: ['a'] } }).ok, false);
  assert.equal(C.validateInfraConfig({ version: 1, network: { resolvers: [] } }).ok, false);
});

test('the view: typed, sorted, runtime-neutral; every dns form; nothing configured = nothing', () => {
  assert.deepEqual(C.networkView(cfgOf(NET)), { v: 1, servers: ['10.20.0.2'], search: ['corp.test'], hosts: [{ name: 'git.corp.test', ip: '10.20.0.6' }, { name: 'nexus.corp.test', ip: '10.20.0.5' }] });
  assert.deepEqual(C.networkView({ network: { dns: ['10.1.1.1'] } }).servers, ['10.1.1.1']);
  for (const cfg of [null, {}, { network: { dns: 'host' } }, { network: { dns: 'default' } }, cfgOf(PROXY_ONLY)]) {
    const v = C.networkView(cfg);
    assert.equal(C.networkConfigured(v), false);
    assert.equal(C.resolveNetwork(v, ALL), undefined, 'not restricted, nothing configured: no resolution at all');
  }
});

test('per-consumer scope: who applies, who verifies (daemon / shell), and fail closed on an unsupported setting', () => {
  const v = C.networkView(cfgOf(NET));
  for (const c of ['shell', 'updater', 'release-deps', 'app-builder', 'app', 'sidecar']) {
    const s = C.networkFor(v, c);
    assert.deepEqual(s.apply, { servers: v.servers, search: v.search, hosts: v.hosts }, c);
    assert.deepEqual(s.verify, { servers: [], search: [], hosts: [] }, c);
  }
  const img = C.networkFor(v, 'release-image');
  assert.deepEqual(img.apply, { servers: [], search: [], hosts: v.hosts }, 'BuildKit takes host mappings (--add-host) only');
  assert.deepEqual(img.verify, { servers: v.servers, search: v.search, hosts: [] }, 'servers/search are the daemon\'s: checked, never set');
  const pr = C.networkFor(v, 'proot');
  assert.deepEqual(pr.apply, { servers: [], search: [], hosts: [] });
  assert.deepEqual(pr.verify, { servers: v.servers, search: v.search, hosts: v.hosts });
  // A runtime that reports it can not take host mappings: refused (D105 code + fix), never dropped.
  assert.throws(() => C.networkFor(v, 'app', { servers: 'apply', search: 'apply', hosts: 'none' }),
    (e) => e.code === 'infra-network-unsupported' && /network\.hosts/.test(e.message) && /remove network\.hosts/.test(e.fix));
  assert.doesNotThrow(() => C.networkFor(C.networkView({ network: { dns: ['10.0.0.1'] } }), 'app', { servers: 'apply', search: 'apply', hosts: 'none' }), 'unconfigured: no refusal');
  assert.throws(() => C.networkFor(v, 'nope'), /unknown consumer/);
});

test('resolver checks: mismatch, restricted public fallback, no resolver, explicit public, Docker notes', () => {
  const v = C.networkView(cfgOf(NET));
  const img = C.networkFor(v, 'release-image');
  const ok = 'nameserver 10.20.0.2\nsearch corp.test\n';
  assert.deepEqual(C.checkResolver(img, { consumer: 'release-image', resolvConf: ok, restricted: true, configuredServers: v.servers }), []);
  const miss = C.checkResolver(img, { consumer: 'release-image', resolvConf: 'nameserver 192.168.1.1\n', restricted: false, configuredServers: v.servers });
  assert.deepEqual(miss.map((p) => p.code), ['infra-dns-not-applied', 'infra-dns-not-applied']);
  assert.match(miss[0].fix, /daemon\.json/);
  // Restricted, nothing configured: Docker's public fallback and "no resolver" are refused, a corporate one is fine.
  const empty = C.networkFor(C.networkView(null), 'release-image');
  const fb = C.checkResolver(empty, { consumer: 'release-image', resolvConf: 'nameserver 8.8.8.8\nnameserver 8.8.4.4\n', restricted: true });
  assert.deepEqual(fb.map((p) => p.code), ['infra-dns-public-fallback']);
  assert.deepEqual(C.checkResolver(empty, { consumer: 'release-image', resolvConf: '# nothing\n', restricted: true }).map((p) => p.code), ['infra-dns-no-resolver']);
  assert.deepEqual(C.checkResolver(empty, { consumer: 'release-image', resolvConf: 'nameserver 10.9.9.9\n', restricted: true }), []);
  assert.deepEqual(C.checkResolver(empty, { consumer: 'release-image', resolvConf: 'nameserver 8.8.8.8\n', restricted: false }), [], 'not restricted: unchanged (O11)');
  // A config that NAMES public DNS gets it (explicit, never silent).
  const pub = C.networkFor(C.networkView({ network: { dns: ['8.8.8.8'] } }), 'release-image');
  assert.deepEqual(C.checkResolver(pub, { consumer: 'release-image', resolvConf: 'nameserver 8.8.8.8\n', restricted: true, configuredServers: ['8.8.8.8'] }), []);
  // Docker's embedded resolver: the ExtServers note counts; without it the forward target is not visible (no false refusal).
  assert.deepEqual(C.parseResolvConf('nameserver 127.0.0.11\n# ExtServers: [host(10.20.0.2) 10.20.0.3]\nsearch corp.test\n'),
    { nameservers: ['127.0.0.11', '10.20.0.2', '10.20.0.3'], search: ['corp.test'], embedded: false });
  assert.equal(C.parseResolvConf('nameserver 127.0.0.11\n').embedded, true);
  const pr = C.networkFor(v, 'proot');
  assert.deepEqual(C.checkResolver(pr, { consumer: 'proot', resolvConf: 'nameserver 127.0.0.11\nsearch corp.test\n', hostsFile: '10.20.0.5 nexus.corp.test\n10.20.0.6\tgit.corp.test # x\n', restricted: true, configuredServers: v.servers }), []);
  const lack = C.checkResolver(pr, { consumer: 'proot', resolvConf: 'nameserver 127.0.0.11\nsearch corp.test\n', hostsFile: '10.20.0.5 nexus.corp.test\n', restricted: false, configuredServers: v.servers });
  assert.deepEqual(lack.map((p) => p.code), ['infra-hosts-not-applied']);
  assert.match(lack[0].fix, /aura restart os/);
});

test('render + digests: network.json is rendered, verified and digested; DNS fields change the canonical infraDigest', () => {
  const s = stored(NET);
  assert.ok(s.rendered, 'a DNS-only config renders (network.json)');
  assert.deepEqual(JSON.parse(readFileSync(join(s.rendered, 'network.json'), 'utf8')), C.networkView(cfgOf(NET)));
  assert.equal(R.verifyRendered(s.rendered).ok, true);
  writeFileSync(join(s.rendered, 'network.json'), JSON.stringify({ v: 1, servers: ['8.8.8.8'], search: [], hosts: [] }));
  assert.equal(R.verifyRendered(s.rendered).problem, 'tampered', 'a changed view no longer matches its digest');
  const base = C.configDigest(cfgOf(NET));
  assert.equal(C.configDigest(cfgOf(NET)), base, 'stable');
  for (const [a, b] of [['10.20.0.2', '10.20.0.3'], ['search: ["corp.test"]', 'search: ["corp2.test"]'], ['"10.20.0.5"', '"10.20.0.7"'], ['"git.corp.test"', '"git2.corp.test"']]) {
    assert.notEqual(C.configDigest(cfgOf(NET.replace(a, b))), base, `${a} → ${b} changes the infraDigest`);
  }
  assert.notEqual(C.configDigest(cfgOf(NET.replace(/  hosts:.*\n/, ''))), base, 'dropping the host mappings changes the infraDigest');
  // The stored config's digest (what release.json records) is the canonical one and covers the DNS fields.
  assert.equal(P.infraDigest(s.data), C.configDigest(cfgOf(NET)));
  // No network config: no network.json, nothing in the render about DNS.
  const p = stored(PROXY_ONLY);
  assert.ok(!JSON.parse(readFileSync(join(p.rendered, 'manifest.json'), 'utf8')).files.includes('network.json'));
});

test('defaults unchanged: no config, or one without DNS, gives byte-identical argv, inputs and overrides', async () => {
  const none = tmp('aura-dns-none-');
  assert.equal(await infraSpawnView(none, { inherit: 'defaults' }), null);
  const p = stored(PROXY_ONLY);
  const view = await infraSpawnView(p.data, { inherit: 'defaults', publicFallback: 'allow' });
  assert.equal(view.network, undefined);
  assert.deepEqual(containerDnsArgs(view, 'app'), []);
  assert.deepEqual(containerInfraArgs({ infra: view, appDataVolume: 'v', network: 'app-builder' }), containerInfraArgs({ infra: view, appDataVolume: 'v' }));
  assert.deepEqual(prootInfraBinds({ infra: view, dataDir: '/data' }), [`--bind=/data/${view.subpath}:/etc/aura/infra`]);
  assert.equal(INST.renderReleaseOverride(cfgOf(PROXY_ONLY)), null);
  assert.doesNotMatch(INST.renderInfraOverride(cfgOf(PROXY_ONLY), { publicDir: '/x', hasCorporateCa: false }), /extra_hosts|dns/);
  assert.deepEqual(B.dockerNetworkFlags(B.buildNetworkShare(B.infraInputs(null), 'release-deps')), []);
  assert.equal(await B.checkBuildResolver({ docker: '/nonexistent', share: null, restricted: false, configuredServers: [], image: 'x' }), null);
  const d = fakeDocker('nameserver 8.8.8.8\n');
  const empty = C.networkFor(C.networkView(null), 'release-image');
  assert.equal(await B.checkBuildResolver({ ...d, share: empty, restricted: false, configuredServers: [], image: 'node:22' }), null);
  assert.equal(d.calls(), '', 'not restricted, nothing configured: the daemon is not even asked');
  assert.deepEqual(CT.throwawayArgs({ name: 'n', image: 'i', network: 'bridge', limits: LIMITS, workdir: '/w', entrypoint: 'sh' }).slice(0, 6), ['run', '--rm', '--name', 'n', '--network', 'bridge']);
});

test('runtime adapters render the shares: --dns/--dns-search/--add-host for containers, the hosts bind for PRoot', async () => {
  const s = stored(NET);
  const view = await infraSpawnView(s.data, { inherit: 'defaults', publicFallback: 'allow' });
  assert.deepEqual(Object.keys(view.network.shares).sort(), ['app', 'app-builder', 'proot', 'sidecar']);
  const flags = ['--dns', '10.20.0.2', '--dns-search', 'corp.test', '--add-host', 'git.corp.test:10.20.0.6', '--add-host', 'nexus.corp.test:10.20.0.5'];
  assert.deepEqual(containerDnsArgs(view, 'app'), flags);
  assert.deepEqual(containerInfraArgs({ infra: view, appDataVolume: 'v', network: 'app-builder' }).slice(0, flags.length), flags);
  // PRoot: verified against the shell's own files (here: the test host's, which lack the server, the
  // search domain and the mappings; which one is named first depends on the host) → refused.
  assert.throws(() => prootInfraBinds({ infra: view, dataDir: '/data' }), (e) => e instanceof InfraNetworkRefusedError
    && ['infra-dns-not-applied', 'infra-hosts-not-applied'].includes(e.code) && /nexus\.corp\.test/.test(e.message) && /aura restart os/.test(e.fix));
  const lacking = resolveInfraNetwork({ config: C }, s.rendered, ['proot'], { restricted: false, shellFiles: { resolvConf: 'nameserver 10.20.0.2\nsearch corp.test\n', hostsFile: '127.0.0.1 localhost\n' } });
  assert.throws(() => prootInfraBinds({ infra: { ...view, network: lacking }, dataDir: '/data' }), (e) => e.code === 'infra-hosts-not-applied');
  const ok = resolveInfraNetwork({ config: C }, s.rendered, ['proot'], { restricted: false, shellFiles: { resolvConf: 'nameserver 127.0.0.11\nsearch corp.test\n', hostsFile: '10.20.0.5 nexus.corp.test\n10.20.0.6 git.corp.test\n' } });
  assert.deepEqual(prootInfraBinds({ infra: { ...view, network: ok }, dataDir: '/data' }).slice(1), ['--bind=/etc/hosts:/etc/hosts']);
  // A consumer the resolution was not made for is refused, never silently unresolved.
  assert.throws(() => networkShare(view, 'updater'), (e) => e.code === 'infra-not-propagated');
  // An unreadable view fails closed.
  writeFileSync(join(s.rendered, 'network.json'), '{ broken');
  assert.throws(() => resolveInfraNetwork({ config: C }, s.rendered, ['app'], { restricted: false }), InfraPropagationError);
  assert.throws(() => P.resolveInfraNetwork(s.rendered, ['app']), (e) => e.code === 'infra-not-propagated');
});

test('restricted profile without DNS config: shares exist, argv unchanged, the image build refuses Docker\'s public fallback', async () => {
  const p = stored(PROXY_ONLY);
  const view = await infraSpawnView(p.data, { inherit: 'defaults', publicFallback: 'deny' });
  assert.equal(view.network.restricted, true);
  assert.deepEqual(containerDnsArgs(view, 'app'), []);
  const net = C.resolveNetwork(null, ['release-image', 'release-deps'], { restricted: true });
  const share = B.buildNetworkShare({ network: net }, 'release-image');
  const fallback = fakeDocker('nameserver 8.8.8.8\nnameserver 8.8.4.4\n');
  await assert.rejects(B.checkBuildResolver({ ...fallback, share, restricted: true, configuredServers: [], image: 'node:22' }), (e) => e.code === 'infra-dns-public-fallback' && /network\.dns/.test(e.message));
  assert.match(fallback.calls(), /^run --rm --network bridge --entrypoint cat node:22 \/etc\/resolv\.conf/);
  const none = fakeDocker('');
  await assert.rejects(B.checkBuildResolver({ ...none, share, restricted: true, configuredServers: [], image: 'node:22' }), (e) => e.code === 'infra-dns-no-resolver');
  const broken = fakeDocker('boom', { code: 1 });
  await assert.rejects(B.checkBuildResolver({ ...broken, share, restricted: true, configuredServers: [], image: 'node:22' }), (e) => e.code === 'infra-dns-unverifiable');
  const corp = fakeDocker('nameserver 10.20.0.2\n');
  assert.ok(await B.checkBuildResolver({ ...corp, share, restricted: true, configuredServers: [], image: 'node:22' }));
});

test('release builder: configured DNS is checked on the daemon, hosts reach BuildKit, the deps container takes the share', async () => {
  const net = C.resolveNetwork(C.networkView(cfgOf(NET)), ['release-image', 'release-deps'], { restricted: true });
  const infra = B.infraInputs({ network: net });
  const img = B.buildNetworkShare(infra, 'release-image');
  await assert.rejects(B.checkBuildResolver({ ...fakeDocker('nameserver 192.168.1.1\n'), share: img, restricted: true, configuredServers: net.view.servers, image: 'node:22' }),
    (e) => e.code === 'infra-dns-not-applied' && /daemon\.json/.test(e.message));
  assert.ok(await B.checkBuildResolver({ ...fakeDocker('nameserver 10.20.0.2\nsearch corp.test\n'), share: img, restricted: true, configuredServers: net.view.servers, image: 'node:22' }));
  const flags = B.dockerNetworkFlags(B.buildNetworkShare(infra, 'release-deps'));
  assert.deepEqual(flags, ['--dns', '10.20.0.2', '--dns-search', 'corp.test', '--add-host', 'git.corp.test:10.20.0.6', '--add-host', 'nexus.corp.test:10.20.0.5']);
  const a = B.buildContainerArgs({ name: 'd', image: 'i', dataVolume: 'v', stagingSub: 's', storeSub: 'p', network: 'bridge', networkFlags: flags });
  assert.deepEqual(a.slice(4, 6 + flags.length), ['--network', 'bridge', ...flags]);
  assert.throws(() => CT.throwawayArgs({ name: 'n', image: 'i', network: 'none', networkFlags: flags, limits: LIMITS, workdir: '/w', entrypoint: 'sh' }), /--network none/);
  // A refused share stops the build with its D105 code (never another resolver).
  const refused = { network: { view: net.view, restricted: true, shares: { 'release-image': { ...img, refused: { code: 'infra-network-unsupported', message: 'm', fix: 'f' } } } } };
  assert.throws(() => B.buildNetworkShare(refused, 'release-image'), (e) => e.code === 'infra-network-unsupported' && e.message === 'm: f');
  assert.throws(() => B.buildNetworkShare({ network: net }, 'updater'), (e) => e.code === 'infra-not-propagated');
});

test('every build-input path carries the same resolution: install.sh, the updater (kernel), the builder\'s own propagation', async () => {
  const d = tmp('aura-dns-inst-');
  writeFileSync(join(d, 'infra.yaml'), `${NET}policy: { publicFallback: deny }\n`);
  const fromInstall = INST.buildInputs({ stateDir: tmp('aura-dns-state-'), config: join(d, 'infra.yaml') }).network;
  assert.equal(fromInstall.restricted, true);
  assert.deepEqual(Object.keys(fromInstall.shares).sort(), ['release-deps', 'release-image']);
  assert.equal(INST.buildInputs({ stateDir: tmp('aura-dns-state-'), config: null }).network, undefined, 'no config: inputs unchanged');
  const s = stored(NET);
  const kernel = await releaseBuildInfra({ runId: 'dns1', dataDir: s.data, restricted: true });
  assert.deepEqual(kernel.inputs.network.view, fromInstall.view);
  assert.deepEqual(kernel.inputs.network.shares['release-image'], fromInstall.shares['release-image']);
  assert.deepEqual(Object.keys(kernel.inputs.network.shares).sort(), ['release-deps', 'release-image', 'updater']);
  assert.deepEqual(JSON.parse(readFileSync(kernel.file, 'utf8')).network, kernel.inputs.network, 'the --infra file carries it to the builder');
  const own = await B.propagatedInfra({ dataRoot: s.data, jobDir: tmp('aura-dns-job-') });
  assert.deepEqual(own.inputs.network.shares['release-deps'], fromInstall.shares['release-deps']);
  await own.dispose();
  // The shell's compose keys (Developer and Normal layouts) and the compose image builds' host mappings.
  const ov = INST.renderReleaseOverride(cfgOf(NET));
  assert.match(ov, /dns:\n\s+- 10\.20\.0\.2/);
  assert.match(ov, /dns_search:\n\s+- corp\.test/);
  assert.match(ov, /extra_hosts:\n\s+- "git\.corp\.test:10\.20\.0\.6"\n\s+- "nexus\.corp\.test:10\.20\.0\.5"/);
  const dev = INST.renderInfraOverride(cfgOf(NET), { publicDir: '/x', hasCorporateCa: false });
  assert.match(dev, /aura-base:\n\s+build:[\s\S]*extra_hosts:/);
});

test('release build inputs: no DNS and not restricted = no network key; an unreadable D64 policy refuses with its D105 code', async () => {
  const p = stored(PROXY_ONLY);
  const allow = await releaseBuildInfra({ runId: 'dns-allow', dataDir: p.data, restricted: false });
  assert.equal('network' in allow.inputs, false, 'the inputs are what they were before D94-DNS-1');
  assert.equal('network' in JSON.parse(readFileSync(allow.file, 'utf8')), false);
  const deny = await releaseBuildInfra({ runId: 'dns-deny', dataDir: p.data, restricted: true });
  assert.equal(deny.inputs.network.restricted, true);
  // Here no auth services exist: the policy store is unavailable. Never a guess (allow or a silent deny): an error.
  await assert.rejects(releaseBuildInfra({ runId: 'dns-unknown', dataDir: p.data }),
    (e) => e.code === 'infra-policy-unavailable' && /infra-public-fallback/.test(e.message) && /aura status/.test(e.fix));
  assert.equal(existsSync(join(p.data, 'aura/infra/run/dns-unknown')), false, 'a refused build leaves nothing');
  // No config: still null, the policy is not even read.
  assert.equal(await releaseBuildInfra({ runId: 'dns-none', dataDir: tmp('aura-dns-none2-') }), null);
});

test('image build steps check network.hosts themselves (os/infra/build-env.sh): evidence when mapped, refusal when not', async () => {
  const { spawnSync } = await import('node:child_process');
  const { mkdirSync } = await import('node:fs');
  const s = stored(NET);
  assert.equal(readFileSync(join(s.rendered, 'network.hosts'), 'utf8'), 'git.corp.test\t10.20.0.6\nnexus.corp.test\t10.20.0.5\n', 'the render carries the mappings for POSIX sh');
  assert.equal(existsSync(join(stored(PROXY_ONLY).rendered, 'network.hosts')), false, 'no mappings: no file');
  const step = (getentOut, { hosts = true } = {}) => {
    const d = tmp('aura-dns-step-');
    const ai = join(d, 'infra');
    mkdirSync(ai, { recursive: true });
    if (hosts) writeFileSync(join(ai, 'network.hosts'), readFileSync(join(s.rendered, 'network.hosts')));
    writeFileSync(join(d, 'resolv.conf'), 'nameserver 10.20.0.2\nsearch corp.test\n');
    writeFileSync(join(d, 'getent'), `#!/bin/sh\ncase "$2" in ${Object.entries(getentOut).map(([n, ip]) => `${n}) echo "${ip}       ${n}" ;;`).join(' ')} esac\n`);
    chmodSync(join(d, 'getent'), 0o755);
    const env = { PATH: process.env.PATH, AURA_INFRA_DIR: ai, AURA_SECRETS_DIR: join(d, 's'), AURA_BUILD_TMP: join(d, 'b'), AURA_APT_ETC: join(d, 'apt'), AURA_GETENT: join(d, 'getent'), AURA_RESOLV_CONF: join(d, 'resolv.conf') };
    return spawnSync('sh', ['-c', '. "$0" || exit 9; echo STEP-RAN', join(ROOT, 'os/infra/build-env.sh')], { env, encoding: 'utf8' });
  };
  const ok = step({ 'nexus.corp.test': '10.20.0.5', 'git.corp.test': '10.20.0.6' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^aura-infra: D94-DNS-1 in-build hosts ok: git\.corp\.test=10\.20\.0\.6 nexus\.corp\.test=10\.20\.0\.5; nameservers: 10\.20\.0\.2 ; search: corp\.test \nSTEP-RAN\n$/);
  // The builder keeps that line in its job log (same regex as builder.mjs).
  assert.equal(/aura-infra: (D94-DNS-1 in-build .*)$/m.exec(`#9 0.31 ${ok.stdout.split('\n')[0]}`)?.[1].startsWith('D94-DNS-1 in-build hosts ok:'), true);
  const wrong = step({ 'nexus.corp.test': '192.0.2.9', 'git.corp.test': '10.20.0.6' });
  assert.notEqual(wrong.status, 0);
  assert.doesNotMatch(wrong.stdout, /STEP-RAN/, 'the step stops before its download');
  assert.match(wrong.stderr, /D94-DNS-1 infra-hosts-not-applied: nexus\.corp\.test does not resolve to 10\.20\.0\.5 in this build step \(got: 192\.0\.2\.9 \)/);
  const missing = step({ 'git.corp.test': '10.20.0.6' });
  assert.match(missing.stderr, /infra-hosts-not-applied: nexus\.corp\.test[\s\S]*got: nothing/);
  const none = step({}, { hosts: false });
  assert.equal(none.status, 0);
  assert.equal(none.stdout, 'STEP-RAN\n', 'no mappings configured: the step is exactly as before');
});
