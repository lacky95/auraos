// D94 IC-5..IC-8 and philosophy audit #7: the propagation API with a real rendered config, the
// workload argv (no config = today), boot step 0 (internal traffic direct, the kernel's own fetch
// through the proxy), the bootstrap credential import and host binding, the O2 policy seed, the
// D64 entries and refusals, AuraOS's own endpoints, the doctor (categories, never a value) and
// install-time mTLS (adapter + the image build helper).
// @security-test infra-public-fallback
// @security-test infra-proxy
// @security-test infra-inherit
// @security-test infra-public-roots
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, tmp } from './release-fixtures.mjs';
import { CANARY, EXAMPLE, exampleFixture } from './infra-fixtures.mjs';
import { BUILD_SECRET_IDS, INFRA_ROOT } from '../dist/infra/types.js';
import { InfraCredentialError, InfraPropagationError, buildSecrets, infraExecEnv, readInfraManifest, renderDigest } from '../dist/infra/propagate.js';
import { importBootstrapCredentials, credentialResolver, systemKeyFor } from '../dist/infra/credentials.js';
import { artifactUrl, infraPolicyOf, infraSpawnView, readInfraPolicy, refusePublic, seedInfraPolicy } from '../dist/infra/policy.js';
import { DEFAULT_ENDPOINTS, infraEndpoints } from '../dist/infra/endpoints.js';
import { infraImageRef } from '../dist/infra/images.js';
import { isInternalHost, noProxyMatches } from '../dist/infra/kernel.js';
import { runInfraDoctor } from '../dist/infra/doctor.js';
import { derivedInfraProxy, infraValidatedRecord, noteValidatedInfra } from '../dist/infra/validated.js';
import { containerInfraArgs, prootInfraBinds, sidecarInfraEnv } from '../dist/runtimes/spawn/infraArgs.js';
import { failClosedPolicy } from '../dist/security/SecurityPolicyStore.js';
import { SECURITY_OPTIONS, failClosedValue, securityOption, POLICY_OPTION_IDS, INFRA_PUBLIC_FALLBACK, INFRA_PROXY, INFRA_INHERIT, INFRA_PUBLIC_ROOTS, INFRA_CREDENTIAL_GRANTS } from '../dist/security/options.js';

const C = await import(join(ROOT, 'os/infra/config.mjs'));
const STORE = await import(join(ROOT, 'os/infra/store.mjs'));
const R = await import(join(ROOT, 'os/infra/render.mjs'));
const MTLS = await import(join(ROOT, 'os/infra/adapters/mtls.mjs'));
const A = await import(join(ROOT, 'os/infra/adapters/index.mjs'));
const INST = await import(join(ROOT, 'os/install/installer.mjs'));

const ENDPOINTS = `endpoints:
  nexusIndex: https://store.corp.example/index.yaml
  nexusStoreRepo: corp/auraos-store
  github: https://ghe.corp.example/
  githubApi: https://ghe.corp.example/api/v3
`;

/** A data dir with the example config stored and rendered (the shell's own system bundle). */
function renderedData(config = EXAMPLE) {
  const f = exampleFixture(config);
  const data = tmp('aura-infra-data-');
  const dir = STORE.infraDir(data);
  STORE.writeStore(dir, STORE.stageConfig(f.file));
  const r = R.applyGenerated(dir);
  return { ...f, data, dir, digest: r.digest };
}
const noCanary = (text, what) => {
  for (const v of [...Object.values(CANARY), 'PRIVATE KEY']) assert.ok(!String(text).includes(v.split(':').pop()), `${what} carries a secret`);
};

test('no config = today: no env, no spawn view, empty workload argv, no secrets, default endpoints', async () => {
  const data = tmp('aura-infra-none-');
  assert.equal(renderDigest(data), null);
  assert.equal(readInfraManifest(data), null);
  for (const c of ['kernel', 'app', 'sidecar', 'terminal', 'cap-installer', 'nexus', 'release-build']) assert.deepEqual(infraExecEnv(c, { dataDir: data }), {});
  assert.equal(await infraSpawnView(data, { inherit: 'defaults' }), null);
  assert.deepEqual(containerInfraArgs({ infra: undefined, appDataVolume: 'v' }), []);
  assert.deepEqual(prootInfraBinds({ infra: undefined, dataDir: data }), []);
  assert.deepEqual(sidecarInfraEnv(null), {});
  const s = await buildSecrets({ jobDir: join(data, 'job'), dataDir: data });
  assert.deepEqual(s.secrets, {});
  assert.deepEqual({ ...infraEndpoints(data), configured: [] }, { ...DEFAULT_ENDPOINTS, configured: [] });
  assert.equal(infraImageRef('postgres:16', data), 'postgres:16');
  assert.deepEqual(artifactUrl('https://github.com/x/y', data), { url: 'https://github.com/x/y', rewritten: false });
});

test('a rendered config: the non-secret env per consumer, NO_PROXY extras, infra-inherit none, never a credential', async () => {
  const d = renderedData();
  assert.match(renderDigest(d.data), /^sha256:[0-9a-f]{64}$/);
  const env = infraExecEnv('cap-installer', { dataDir: d.data });
  assert.equal(env.HTTPS_PROXY, 'http://proxy.corp.example:3128');
  assert.equal(env.SSL_CERT_FILE, `${INFRA_ROOT}/ca-bundle.pem`);
  assert.equal(env.NPM_CONFIG_GLOBALCONFIG, `${INFRA_ROOT}/npmrc`);
  const app = infraExecEnv('app', { dataDir: d.data, noProxyExtra: ['aura-com.example.x', 'aura-com.example.x--db'] });
  for (const k of ['NO_PROXY', 'no_proxy']) assert.match(app[k], /aura-shell.*aura-com\.example\.x,aura-com\.example\.x--db$/);
  assert.deepEqual(infraExecEnv('app', { dataDir: d.data, inherit: 'none' }), {});
  assert.deepEqual(infraExecEnv('sidecar', { dataDir: d.data, inherit: 'none' }), {});
  assert.notDeepEqual(infraExecEnv('terminal', { dataDir: d.data, inherit: 'none' }), {}, 'infra-inherit is about apps');
  noCanary(JSON.stringify(env), 'the exec env');
  // The workload view and argv.
  const view = await infraSpawnView(d.data, { inherit: 'defaults' });
  assert.equal(view.subpath, `aura/infra/generated/${d.digest.slice(7)}`);
  assert.equal(await infraSpawnView(d.data, { inherit: 'none' }), null);
  const argv = containerInfraArgs({ infra: view, appDataVolume: 'aura_aura-app-data', noProxyExtra: ['aura-x'] });
  assert.deepEqual(argv.slice(0, 2), ['--mount', `type=volume,source=aura_aura-app-data,target=/etc/aura/infra,volume-subpath=${view.subpath},readonly`]);
  assert.ok(argv.includes('HTTPS_PROXY=http://proxy.corp.example:3128'));
  assert.ok(argv.some((a) => /^NO_PROXY=.*,aura-x$/.test(a)));
  assert.deepEqual(prootInfraBinds({ infra: view, dataDir: d.data }), [`--bind=${join(d.data, view.subpath)}:/etc/aura/infra`]);
  assert.deepEqual(Object.keys(sidecarInfraEnv(view)).sort(), ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'], 'a foreign image gets no file pointer');
  noCanary(argv.join(' '), 'the container argv');
  // Mirrors: images and downloads.
  assert.equal(infraImageRef('postgres:16', d.data), 'artifactory.corp.example/docker-remote/library/postgres:16');
  assert.equal(infraImageRef('ghcr.io/o/i:1', d.data), 'artifactory.corp.example/ghcr-remote/o/i:1');
  assert.equal(infraImageRef('quay.io/o/i:1', d.data), 'quay.io/o/i:1');
  assert.deepEqual(artifactUrl('https://github.com/docker/compose/releases/download/v2/docker-compose-linux-', d.data),
    { url: 'https://artifactory.corp.example/github-releases/docker/compose/releases/download/v2/docker-compose-linux-', rewritten: true });
});

test('buildSecrets: every ref resolves or the build is refused; 0400 files of BUILD_SECRET_IDS, removed by dispose', async () => {
  const d = renderedData();
  const job = tmp('aura-job-');
  await assert.rejects(buildSecrets({ jobDir: job, dataDir: d.data, resolve: () => null }), (e) => e instanceof InfraCredentialError && e.code === 'infra-credential-unresolved' && !/CANARY/.test(e.message));
  const resolve = (await import(join(ROOT, 'os/infra/secrets.mjs'))).bootstrapResolver(d.creds);
  const s = await buildSecrets({ jobDir: job, dataDir: d.data, resolve });
  assert.deepEqual(Object.keys(s.secrets).sort(), ['infra_apt_auth', 'infra_git', 'infra_mtls', 'infra_npm_basic', 'infra_npmrc', 'infra_proxy']);
  for (const [id, f] of Object.entries(s.secrets)) {
    assert.ok(BUILD_SECRET_IDS.includes(id));
    assert.equal(statSync(f).mode & 0o777, 0o400);
  }
  assert.equal(statSync(join(job, 'infra-secrets')).mode & 0o777, 0o700);
  assert.match(readFileSync(s.secrets.infra_mtls, 'utf8'), /^# aura-mtls artifactory-mtls\n-----BEGIN PRIVATE KEY-----/);
  await s.dispose();
  assert.equal(existsSync(join(job, 'infra-secrets')), false);
});

test('a broken render fails closed: infraExecEnv and the spawn view refuse (infra-not-propagated)', async () => {
  const d = renderedData();
  writeFileSync(join(d.data, 'aura/infra/generated/current/manifest.json'), '{');
  assert.throws(() => infraExecEnv('app', { dataDir: d.data }), (e) => e instanceof InfraPropagationError);
  await assert.rejects(infraSpawnView(d.data, { inherit: 'defaults' }), (e) => e.code === 'infra-not-propagated');
});

test('first-boot import: bootstrap files sealed into the System Context (host-bound), refs rewritten, files deleted', async () => {
  const d = renderedData();
  const before = R.applyGenerated(d.dir).digest;
  INST.writeData({ data: d.data, credentials: d.creds });
  const imp = join(d.dir, 'import');
  assert.equal(statSync(imp).mode & 0o777, 0o700);
  for (const f of readdirSync(imp)) assert.equal(statSync(join(imp, f)).mode & 0o777, 0o600);
  const sealed = new Map();
  const r = await importBootstrapCredentials({ dataDir: d.data, context: { set: async (k, v, kind, inject) => { assert.equal(kind, 'secret'); assert.deepEqual(inject, []); sealed.set(k, v); } } });
  assert.deepEqual(r.imported.sort(), ['artifactory', 'artifactory-mtls-key', 'git', 'proxy']);
  assert.equal(r.bootstrapRefsLeft, 0);
  assert.equal(existsSync(imp), false, 'the import dir is gone');
  const text = readFileSync(join(d.dir, 'config.yaml'), 'utf8');
  assert.doesNotMatch(text, /bootstrap:/);
  assert.match(text, /system:INFRA_ARTIFACTORY_MTLS_KEY/);
  noCanary(text, 'the rewritten config');
  assert.ok(existsSync(join(d.dir, 'config.yaml.prev')));
  assert.equal(R.applyGenerated(d.dir).digest, before, 'the render does not change (refs are not rendered)');
  assert.deepEqual(JSON.parse(sealed.get(systemKeyFor('proxy'))).hosts, ['proxy.corp.example']);
  // The resolver reads them back for builds; a ref pointed at another host is refused.
  const cfg = STORE.readStore(d.dir).config;
  const ctx = { get: async (k) => sealed.get(k) ?? null };
  const res = await credentialResolver({ dataDir: d.data, refs: C.refsOf(cfg), context: ctx });
  assert.equal(res('system:INFRA_PROXY').password, CANARY.proxy.split(':')[1]);
  const moved = structuredClone(cfg);
  moved.network.proxy.https = 'http://evil.example:3128';
  await assert.rejects(credentialResolver({ dataDir: d.data, refs: C.refsOf(moved), context: ctx }), (e) => e.code === 'infra-credential-binding' && !/CANARY/.test(e.message));
  // Idempotent: nothing left to import.
  assert.deepEqual((await importBootstrapCredentials({ dataDir: d.data, context: { set: async () => assert.fail('no second import') } })).imported, []);
});

test('O2 seed: the policy block becomes the D64 values once (operator, audited) and leaves the config', async () => {
  const d = renderedData();
  const set = [], audit = [];
  const written = await seedInfraPolicy(d.data, { securityPolicy: { set: async (id, v) => { set.push([id, v]); } }, audit: { record: async (e) => { audit.push(e); } } });
  assert.deepEqual(written, [INFRA_PUBLIC_FALLBACK, INFRA_PROXY]);
  assert.deepEqual(set, [[INFRA_PUBLIC_FALLBACK, 'deny'], [INFRA_PROXY, 'configured']]);
  assert.equal(audit[0].action, 'infra.policy-seeded');
  assert.equal(audit[0].by.kind, 'operator');
  assert.equal(STORE.readStore(d.dir).config.policy, undefined);
  assert.deepEqual(await seedInfraPolicy(d.data, { securityPolicy: { set: async () => assert.fail('seeded twice') }, audit: { record: async () => undefined } }), []);
});

test('D64 infra-* entries (IC-6): registered with defaults = today, fresh, documented; deny refuses public endpoints', () => {
  const want = { [INFRA_PUBLIC_FALLBACK]: ['allow', ['allow', 'deny']], [INFRA_PROXY]: ['off', ['off', 'configured']], [INFRA_INHERIT]: ['defaults', ['defaults', 'none']], [INFRA_PUBLIC_ROOTS]: ['keep', ['keep', 'replace']] };
  for (const [id, [def, values]] of Object.entries(want)) {
    const o = securityOption(id);
    assert.deepEqual([o.default, [...o.values], o.source, o.change], [def, values, 'policy', 'fresh'], id);
    assert.ok(POLICY_OPTION_IDS.includes(id));
  }
  assert.equal(securityOption(INFRA_CREDENTIAL_GRANTS).source, 'reserved');
  assert.deepEqual(infraPolicyOf({}), { publicFallback: 'allow', proxy: 'off', inherit: 'defaults', publicRoots: 'keep' });
  assert.equal(infraPolicyOf({ [INFRA_PUBLIC_FALLBACK]: 'deny', [INFRA_INHERIT]: 'none' }).publicFallback, 'deny');
  assert.doesNotThrow(() => refusePublic({ publicFallback: 'allow' }, 'x', 'https://github.com/a', 'fix'));
  assert.throws(() => refusePublic({ publicFallback: 'deny' }, 'capability download', 'https://github.com/a/b', 'add a mirror'),
    (e) => e.code === 'infra-public-fallback-denied' && /capability download: github\.com .*deny; add a mirror/.test(e.message));
  assert.ok(SECURITY_OPTIONS.findIndex((o) => o.id === INFRA_PUBLIC_FALLBACK) > 0);
});

test('audit #7: endpoints in the config schema; the render carries them; the kernel reads them over the defaults', () => {
  const ok = C.parseInfraConfig(`version: 1\n${ENDPOINTS}`).config;
  assert.equal(ok.endpoints.nexusStoreRepo, 'corp/auraos-store');
  for (const [bad, path] of [['nexusIndex: https://x.example/catalog', 'endpoints.nexusIndex'], ['nexusStoreRepo: nope', 'endpoints.nexusStoreRepo'], ['github: https://u:p@ghe.example', 'endpoints.github'], ['gitlab: https://x', 'endpoints.gitlab']]) {
    assert.throws(() => C.parseInfraConfig(`version: 1\nendpoints:\n  ${bad}\n`), (e) => e.errors.some((x) => x.path === path), bad);
  }
  const d = renderedData(`version: 1\n${ENDPOINTS}`);
  const e = infraEndpoints(d.data);
  assert.deepEqual([e.nexusIndex, e.nexusStoreRepo, e.github, e.githubApi], ['https://store.corp.example/index.yaml', 'corp/auraos-store', 'https://ghe.corp.example', 'https://ghe.corp.example/api/v3']);
  assert.deepEqual([...e.configured].sort(), ['github', 'githubApi', 'nexusIndex', 'nexusStoreRepo']);
  assert.deepEqual(infraExecEnv('kernel', { dataDir: d.data }), {}, 'endpoints alone set no env');
  assert.ok(C.endpointsOf(ok).some((x) => x.kind === 'nexus'));
});

test('boot step 0 helpers: internal destinations stay direct; NO_PROXY matching like the tools', () => {
  for (const h of ['localhost', 'aura-shell', 'aura-com.aura.counter', 'aura-com.x--db', 'app.localhost', '127.0.0.1', '10.1.2.3', '172.20.0.5', '192.168.1.1', '::1', 'fd00::1', 'valkey']) assert.ok(isInternalHost(h), h);
  for (const h of ['registry.npmjs.org', '8.8.8.8', '172.32.0.1', 'github.com', '2001:db8::1']) assert.ok(!isInternalHost(h), h);
  assert.ok(noProxyMatches('a.corp.example', '.corp.example,10.0.0.0/8'));
  assert.ok(noProxyMatches('corp.example', '.corp.example'));
  assert.ok(noProxyMatches('x.y', '*'));
  assert.ok(!noProxyMatches('github.com', '.corp.example,localhost'));
});

const STEP0 = `
import http from 'node:http';
const { loadInfrastructure } = await import(process.argv[1]);
const D = Symbol.for('undici.globalDispatcher.1');
const before = globalThis[D]?.constructor?.name ?? null;
const agent = http.globalAgent;
const st = loadInfrastructure({ dataDir: process.argv[2] });
const srv = http.createServer((q, s) => s.end('direct')).listen(0, '127.0.0.2');
await new Promise((r) => srv.once('listening', r));
const port = srv.address().port;
const viaHttp = await new Promise((r) => http.get({ host: '127.0.0.2', port }, (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => r(b)); }).on('error', (e) => r('err ' + e.code)));
const viaFetch = await fetch('http://127.0.0.2:' + port + '/').then((r) => r.text(), (e) => 'err ' + (e.cause?.code ?? e.message));
const external = await fetch('http://registry.example.test/x').then(() => 'answered', (e) => String(e.cause?.port ?? e.cause?.code ?? e.message));
srv.close();
console.log(JSON.stringify({ st, before, after: globalThis[D]?.constructor?.name ?? null, agentReplaced: http.globalAgent !== agent, viaHttp, viaFetch, external }));
`;

function step0(data, env) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', STEP0, join(ROOT, 'packages/core/dist/infra/kernel.js'), data], {
    env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', timeout: 30_000,
  });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

test('boot step 0 without a config: the process is left exactly as it is (status none)', () => {
  const out = step0(tmp('aura-step0-none-'), {});
  assert.equal(out.st.state, 'none');
  assert.equal(out.st.configured, false);
  assert.equal(out.before, out.after);
  assert.equal(out.agentReplaced, false);
  assert.equal(out.viaHttp, 'direct');
});

test('boot step 0 with a proxy (as os/boot.sh starts the shell): internal traffic direct, the kernel\'s own fetch through the proxy', () => {
  const d = renderedData('version: 1\nnetwork:\n  proxy:\n    http: http://127.0.0.1:9\n    https: http://127.0.0.1:9\n');
  const env = Object.fromEntries(readFileSync(join(d.data, 'aura/infra/generated/current/env'), 'utf8').trim().split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  assert.equal(env.NODE_USE_ENV_PROXY, '1');
  const out = step0(d.data, env);
  assert.equal(out.st.state, 'ok');
  assert.equal(out.st.proxy, 'configured');
  assert.equal(out.st.kernelProxy, true);
  assert.equal(out.before, 'EnvHttpProxyAgent');
  assert.equal(out.after, 'RoutingDispatcher');
  assert.equal(out.agentReplaced, true);
  assert.equal(out.viaHttp, 'direct', 'http to an internal host is not sent to the proxy');
  assert.equal(out.viaFetch, 'direct', 'fetch to an internal host is not sent to the proxy');
  assert.equal(out.external, '9', 'an external fetch goes to the configured proxy (127.0.0.1:9)');
});

const STEP0_CHILD = `
import { spawnSync } from 'node:child_process';
const { loadInfrastructure, infraNoProxyExtra } = await import(process.argv[1]);
const before = infraNoProxyExtra();
const st = loadInfrastructure({ dataDir: process.argv[2], noProxyExtra: ['aura-com.aura.registry'] });
const extra = { before, after: infraNoProxyExtra() };
const child = spawnSync(process.execPath, ['-e', 'console.log(JSON.stringify([process.env.NO_PROXY, process.env.no_proxy]))'], { encoding: 'utf8' }).stdout.trim();
console.log(JSON.stringify({ st, extra, own: [process.env.NO_PROXY, process.env.no_proxy], child: JSON.parse(child) }));
`;

test('boot step 0 noProxyExtra (IC-5, D94 §5.4): the kernel-known internal names reach its own env and every child\'s NO_PROXY', () => {
  const d = renderedData('version: 1\nnetwork:\n  proxy:\n    http: http://127.0.0.1:9\n    https: http://127.0.0.1:9\n');
  const env = Object.fromEntries(readFileSync(join(d.data, 'aura/infra/generated/current/env'), 'utf8').trim().split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  assert.doesNotMatch(env.NO_PROXY, /aura-com\.aura\.registry/, 'the render itself cannot list a Docker name');
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', STEP0_CHILD, join(ROOT, 'packages/core/dist/infra/kernel.js'), d.data], {
    env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', timeout: 30_000,
  });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(out.st.state, 'ok');
  assert.deepEqual(out.extra, { before: [], after: ['aura-com.aura.registry'] }, 'the spawn view reads the names step 0 was given');
  for (const v of [...out.own, ...out.child]) {
    assert.ok(v.split(',').includes('aura-com.aura.registry'), `NO_PROXY carries the local registry: ${v}`);
    assert.ok(v.startsWith(env.NO_PROXY), 'the rendered list is kept, the extra appended');
  }
  // No config: nothing is added (the process stays as it is).
  const none = spawnSync(process.execPath, ['--input-type=module', '-e', STEP0_CHILD, join(ROOT, 'packages/core/dist/infra/kernel.js'), tmp('aura-step0-x-')], { env: { PATH: process.env.PATH }, encoding: 'utf8', timeout: 30_000 });
  assert.equal(none.status, 0, none.stderr);
  const n = JSON.parse(none.stdout.trim().split('\n').pop());
  assert.equal(n.st.state, 'none');
  assert.deepEqual([...n.own, ...n.child], [null, null, null, null], 'no NO_PROXY anywhere');
});

test('infraSpawnView noProxyExtra: every workload view (app, PRoot, session, sidecar) carries the local registry; none without a config', async () => {
  const d = renderedData();
  const view = await infraSpawnView(d.data, { inherit: 'defaults' }, { noProxyExtra: ['aura-com.aura.registry'] });
  for (const k of ['NO_PROXY', 'no_proxy']) assert.match(view.env[k], /aura-shell.*,aura-com\.aura\.registry$/);
  const plain = await infraSpawnView(d.data, { inherit: 'defaults' });
  assert.doesNotMatch(plain.env.NO_PROXY, /aura-com\.aura\.registry/);
  assert.equal(await infraSpawnView(d.data, { inherit: 'none' }, { noProxyExtra: ['aura-com.aura.registry'] }), null, 'infra-inherit none: still nothing');
  assert.equal(await infraSpawnView(tmp('aura-view-none-'), { inherit: 'defaults' }, { noProxyExtra: ['aura-com.aura.registry'] }), null, 'no config: still nothing');
  assert.equal(view.env.HTTPS_PROXY, plain.env.HTTPS_PROXY, 'the proxy itself is unchanged');
  // The defaults the kernel wires: LifecycleEngine's view and bootSystem's step 0 name the local registry.
  const src = (f) => readFileSync(join(ROOT, 'packages/core/src', f), 'utf8');
  assert.match(src('app-manager/LifecycleEngine.ts'), /infraSpawnView\(this\.dataDir, undefined, \{ noProxyExtra: infraNoProxyExtra\(\) \}\)/);
  assert.match(src('system/bootstrap.ts'), /loadInfrastructure\(\{[\s\S]{0,300}noProxyExtra: \[LOCAL_REGISTRY_HOST\]/);
});

test('boot step 0: a proxy configured after the shell started is reported (restart required), never half-applied', () => {
  const d = renderedData('version: 1\nnetwork:\n  proxy:\n    https: http://127.0.0.1:9\n');
  const out = step0(d.data, {});
  assert.equal(out.st.state, 'degraded');
  assert.equal(out.st.restartRequired, true);
  assert.match(out.st.issues.join(), /aura restart os/);
  assert.equal(out.viaHttp, 'direct');
});

test('doctor (IC-7) offline: config, render, certificates, policy consistency, credential refs; never a value', async () => {
  const none = await runInfraDoctor({ dataDir: tmp('aura-doc-none-'), network: false, policy: infraPolicyOf({}) });
  assert.deepEqual([none.configured, none.ok], [false, true]);
  const d = renderedData();
  const r = await runInfraDoctor({ dataDir: d.data, network: false, policy: infraPolicyOf({}) });
  assert.equal(r.configured, true);
  const by = (id) => r.checks.filter((c) => c.id === id);
  assert.equal(by('render')[0].status, 'ok');
  assert.ok(by('certificate').every((c) => c.status === 'ok'));
  assert.ok(by('policy').some((c) => /infra-proxy is off/.test(c.message)), 'proxy configured but the switch is off');
  assert.ok(by('credential').every((c) => c.status === 'fail'), 'bootstrap refs not imported');
  assert.equal(r.ok, false);
  noCanary(JSON.stringify(r), 'the doctor report');
  // Network probes with a fake fetch: categories, never a value.
  const net = await runInfraDoctor({
    dataDir: d.data, policy: infraPolicyOf({ [INFRA_PROXY]: 'configured' }), tcp: async () => true,
    fetch: async (url) => { if (String(url).includes('pypi')) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' } }); return new Response('', { status: 200 }); },
  });
  assert.ok(net.checks.some((c) => c.id === 'proxy' && c.status === 'ok'));
  assert.ok(net.checks.some((c) => c.id === 'registry:python' && c.status === 'fail' && /TLS verification failed/.test(c.message)));
  assert.ok(net.checks.some((c) => c.id === 'registry:npm' && c.status === 'ok'));
  noCanary(JSON.stringify(net), 'the doctor report');
});

test('D117 (owner decision 2026-12-01 A): infra-inherit and infra-public-roots are controls; no data migration', async () => {
  for (const [id, order, secure] of [[INFRA_INHERIT, ['none', 'defaults'], 'defaults'], [INFRA_PUBLIC_ROOTS, ['replace', 'keep'], 'keep']]) {
    const o = securityOption(id);
    assert.deepEqual([o.class, o.source, [...o.order], o.secure, failClosedValue(o)], ['control', 'policy', order, secure, secure], id);
    // Failed closed = the default each already had: a damaged record changes nothing that runs and never means replace or none.
    assert.equal(failClosedPolicy()[id], o.default, id);
  }
  // Stored values stay valid as they are (no migration): the same ids, values and reading.
  assert.deepEqual(infraPolicyOf({ [INFRA_INHERIT]: 'none', [INFRA_PUBLIC_ROOTS]: 'replace' }), { publicFallback: 'allow', proxy: 'off', inherit: 'none', publicRoots: 'replace' });
  const d = renderedData();
  assert.equal(await infraSpawnView(d.data, { inherit: 'none' }), null, 'none: an app start gets no infrastructure view');
  // The two-key rule: the owner's switch alone (config keep) is a doctor failure, and so is the config alone.
  const mismatch = (r) => r.checks.some((c) => c.id === 'policy' && c.status === 'fail' && /both must say replace/.test(c.message));
  assert.ok(mismatch(await runInfraDoctor({ dataDir: d.data, network: false, policy: infraPolicyOf({ [INFRA_PUBLIC_ROOTS]: 'replace' }) })), 'switch replace, config keep');
  const both = renderedData(EXAMPLE.replace('publicRoots: keep', 'publicRoots: replace'));
  assert.ok(mismatch(await runInfraDoctor({ dataDir: both.data, network: false, policy: infraPolicyOf({}) })), 'config replace, switch keep');
  assert.ok(!mismatch(await runInfraDoctor({ dataDir: both.data, network: false, policy: infraPolicyOf({ [INFRA_PUBLIC_ROOTS]: 'replace' }) })), 'both replace');
});

test('IC-8 mTLS: public certificates and the host table render; keys only in infra_mtls; one rule per tool', () => {
  const f = exampleFixture();
  const staged = STORE.stageConfig(f.file);
  const r = A.renderInfra(staged.config, { files: staged.files, systemBundle: '-----BEGIN CERTIFICATE-----\nX\n-----END CERTIFICATE-----\n' });
  assert.equal(r.files['mtls/clients'], 'artifactory-mtls\tartifactory.corp.example\n');
  assert.match(r.files['mtls/artifactory-mtls.crt'], /BEGIN CERTIFICATE/);
  noCanary(JSON.stringify(r), 'the public render');
  const resolve = (ref) => (ref === 'bootstrap:artifactory-mtls-key' ? { kind: 'private-key', pem: '-----BEGIN PRIVATE KEY-----\nK\n-----END PRIVATE KEY-----\n' } : null);
  const sec = MTLS.secretFiles(staged.config, {}, resolve);
  assert.deepEqual(MTLS.splitKeys(sec.infra_mtls), { 'artifactory-mtls': '-----BEGIN PRIVATE KEY-----\nK\n-----END PRIVATE KEY-----\n' });
  const t = MTLS.toolConfig(staged.config, (n) => ({ cert: `/c/${n}.crt`, key: `/k/${n}.key` }));
  assert.deepEqual(t.gitconfig, ['[http "https://artifactory.corp.example/"]', '\tsslCert = /c/artifactory-mtls.crt', '\tsslKey = /k/artifactory-mtls.key']);
  assert.deepEqual(t.npmrc, ['//artifactory.corp.example/:certfile=/c/artifactory-mtls.crt', '//artifactory.corp.example/:keyfile=/k/artifactory-mtls.key']);
  assert.match(t.aptconf.join('\n'), /Acquire::https::artifactory\.corp\.example::SslKey "\/k\/artifactory-mtls\.key";/);
  assert.deepEqual(t.pip, { cert: '/c/artifactory-mtls.crt', key: '/k/artifactory-mtls.key' });
});

test('IC-8 build-env.sh: the infra_mtls bundle is split into the step\'s tmpfs (0600); git, npm, apt and pip use it', () => {
  const f = exampleFixture();
  const staged = STORE.stageConfig(f.file);
  const ai = tmp('aura-ai-'), as = tmp('aura-as-'), aw = join(tmp('aura-aw-'), 'w'), ae = tmp('aura-ae-');
  R.writeTree(ai, R.renderTree(A.renderInfra(staged.config, { files: staged.files, systemBundle: '-----BEGIN CERTIFICATE-----\nX\n-----END CERTIFICATE-----\n' })).tree);
  const key = readFileSync(join(f.creds, 'artifactory-mtls-key'), 'utf8');
  writeFileSync(join(as, 'infra_mtls'), `# aura-mtls artifactory-mtls\n${key}`);
  writeFileSync(join(as, 'infra_git'), 'https://u:p@git.corp.example\n');
  mkdirSync(join(ae, 'sources.list.d'));
  writeFileSync(join(ae, 'sources.list'), 'deb http://deb.debian.org/debian bookworm main\n');
  const script = `. ${join(ROOT, 'os/infra/build-env.sh')}; env | grep -E '^(GIT_CONFIG|PIP_CLIENT_CERT|APT_CONFIG)' | sort; cat "$NPM_CONFIG_USERCONFIG"; cat "$APT_CONFIG"; stat -c %a ${aw}/mtls/artifactory-mtls.key`;
  const r = spawnSync('sh', ['-c', script], { env: { PATH: process.env.PATH, AURA_INFRA_DIR: ai, AURA_SECRETS_DIR: as, AURA_BUILD_TMP: aw, AURA_APT_ETC: ae }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = r.stdout;
  assert.match(out, /^GIT_CONFIG_COUNT=3$/m);
  assert.match(out, /^GIT_CONFIG_KEY_0=http\.https:\/\/artifactory\.corp\.example\/\.sslCert$/m);
  assert.match(out, new RegExp(`^GIT_CONFIG_VALUE_1=${aw}/mtls/artifactory-mtls\\.key$`, 'm'));
  assert.match(out, /^GIT_CONFIG_KEY_2=credential\.helper$/m);
  assert.match(out, /^\/\/artifactory\.corp\.example\/:keyfile=.*artifactory-mtls\.key$/m);
  assert.match(out, /Acquire::https::artifactory\.corp\.example::SslCert ".*\/mtls\/artifactory-mtls\.crt";/);
  assert.match(out, /^PIP_CLIENT_CERT=.*artifactory-mtls\.pip\.pem$/m);
  assert.match(out, /^600$/m);
  assert.equal(readFileSync(join(aw, 'mtls/artifactory-mtls.key'), 'utf8'), key);
  assert.doesNotMatch(readFileSync(join(ai, 'mtls/clients'), 'utf8') + readdirSync(ai, { recursive: true }).join(' '), /PRIVATE|\.key/);
});

test('twin: os/infra/propagate.mjs (builder, installer) answers exactly like core infra/propagate.ts on the same data roots', async () => {
  const OS = await import(join(ROOT, 'os/infra/propagate.mjs'));
  const none = tmp('aura-twin-none-');
  const d = renderedData();
  for (const data of [none, d.data]) {
    assert.equal(OS.renderDigest(data), renderDigest(data));
    for (const c of ['kernel', 'app', 'release-build']) {
      for (const o of [{}, { inherit: 'none' }, { noProxyExtra: ['aura-x'] }]) assert.deepEqual(OS.infraExecEnv(c, { dataDir: data, ...o }), infraExecEnv(c, { dataDir: data, ...o }));
    }
  }
  const SEC = await import(join(ROOT, 'os/infra/secrets.mjs'));
  const resolve = SEC.bootstrapResolver(d.creds);
  const [a, b] = [await OS.buildSecrets({ jobDir: tmp('aura-tw-a-'), dataDir: d.data, resolve }), await buildSecrets({ jobDir: tmp('aura-tw-b-'), dataDir: d.data, resolve })];
  assert.deepEqual(Object.keys(a.secrets).sort(), Object.keys(b.secrets).sort());
  for (const id of Object.keys(a.secrets)) assert.equal(readFileSync(a.secrets[id], 'utf8'), readFileSync(b.secrets[id], 'utf8'), id);
  await assert.rejects(OS.buildSecrets({ jobDir: tmp('aura-tw-c-'), dataDir: d.data, resolve: () => null }), (e) => e.code === 'infra-credential-unresolved');
  await a.dispose(); await b.dispose();
  writeFileSync(join(d.data, 'aura/infra/generated/current/manifest.json'), '{');
  assert.throws(() => OS.infraExecEnv('app', { dataDir: d.data }), (e) => e.code === 'infra-not-propagated');
});

test('builder call site (IC-5): propagatedInfra = core releaseBuildInfra field for field; git env and mTLS keys per build; the render mounted for the build containers', async () => {
  const B = await import(join(ROOT, 'os/release/builder.mjs'));
  const { releaseBuildInfra } = await import('../dist/infra/build.js');
  const SEC = await import(join(ROOT, 'os/infra/secrets.mjs'));
  const d = renderedData();
  const resolve = SEC.bootstrapResolver(d.creds);
  const viaKernel = await releaseBuildInfra({ runId: 'twin', dataDir: d.data, resolve, restricted: false });
  const job = tmp('aura-bjob-');
  const viaBuilder = await B.propagatedInfra({ dataRoot: d.data, jobDir: job, resolve });
  const k = viaKernel.inputs, b = viaBuilder.inputs;
  for (const f of ['digest', 'buildArgs', 'env', 'publicContext', 'caBundle', 'gitConfig']) assert.deepEqual(b[f], k[f], f);
  assert.deepEqual(Object.keys(b.secrets).sort(), Object.keys(k.secrets).sort());
  for (const id of Object.keys(b.secrets)) assert.equal(readFileSync(b.secrets[id], 'utf8'), readFileSync(k.secrets[id], 'utf8'), id);
  // Without a resolver a config with credentials is refused, never built without them.
  await assert.rejects(B.propagatedInfra({ dataRoot: d.data, jobDir: tmp('aura-bjob-') }), (e) => e.code === 'infra-credential-unresolved');
  // git: the proxy with its credential, the credential store, the client certificate: env only.
  const gdir = tmp('aura-bgit-');
  const env = B.infraGitEnv(b, gdir, { PATH: '/bin' });
  assert.equal(env.HTTPS_PROXY, `http://${CANARY.proxy}@proxy.corp.example:3128/`);
  assert.equal(env.GIT_CONFIG_GLOBAL, b.gitConfig);
  const cfg = Object.fromEntries(Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]));
  assert.match(cfg['credential.helper'], /^store --file=.*infra_git$/);
  assert.equal(cfg['http.https://artifactory.corp.example/.sslKey'], join(gdir, 'mtls', 'artifactory-mtls.key'));
  assert.equal(statSync(join(gdir, 'mtls', 'artifactory-mtls.key')).mode & 0o777, 0o600);
  assert.match(cfg['http.https://artifactory.corp.example/.sslCert'], /mtls\/artifactory-mtls\.crt$/);
  const args = B.buildContainerArgs({ name: 'n', image: 'i', dataVolume: 'v', stagingSub: 's', storeSub: 'p', renderSub: 'j/infra-public', env: { A: '1' }, network: 'none' });
  assert.ok(args.join(' ').includes('target=/etc/aura/infra') && args.join(' ').includes('j/infra-public'), 'the render, read-only, where its env points');
  noCanary(JSON.stringify(args), 'the build container argv');
  await viaBuilder.dispose();
});

test('D117 OD6: an unreadable or unavailable policy store means deny, never allow, and says why', async () => {
  const none = async () => ({ proxy: 'off' });
  const down = await readInfraPolicy(() => ({ state: async () => { throw new Error('Valkey unreachable'); } }), none);
  assert.deepEqual([down.publicFallback, down.unavailable], ['deny', 'Valkey unreachable']);
  const noKernel = await readInfraPolicy(() => { throw new Error('auth services not up'); }, none);
  assert.deepEqual([noKernel.publicFallback, noKernel.unavailable], ['deny', 'auth services not up']);
  const ok = await readInfraPolicy(() => ({ state: async () => ({ state: 'ok', policy: {}, initialized: true }) }), none);
  assert.deepEqual([ok.publicFallback, ok.unavailable], ['allow', undefined], 'a readable store: the owner\'s values (no config = today)');
});

function memoryRedis() {
  const data = new Map();
  return {
    data,
    redis: {
      get: async (k) => data.get(k) ?? null,
      set: async (k, v, nx) => { if (nx === 'NX' && data.has(k)) return null; data.set(k, v); return 'OK'; },
      eval: async (_s, _n, k, expected, next) => { if (data.get(k) !== expected) return 0; data.set(k, next); return 1; },
    },
  };
}
const NO_PROXY_CONFIG = 'version: 1\ntrust:\n  publicRoots: keep\nregistries:\n  npm: { url: https://npm.corp.example/ }\n';
const sealedRecord = () => {
  const kv = memoryRedis();
  return { kv, record: infraValidatedRecord({ identityKeyFile: join(tmp('aura-od3-key-'), 'identity.key'), redis: () => kv.redis }) };
};
const currentDir = (d) => join(d.dir, 'generated', readlinkSync(join(d.dir, 'generated', 'current')));

test('D117 OD3: no valid D94 config ever: infra-proxy is off', async () => {
  const d = await derivedInfraProxy({ dataDir: tmp('aura-od3-none-'), record: sealedRecord().record });
  assert.deepEqual([d.proxy, d.source, d.integrity, d.record], ['off', 'none', 'none', 'missing']);
});

test('D117 OD3: an intact current render decides, and is sealed as the last valid config', async () => {
  const d = renderedData();
  const { record } = sealedRecord();
  assert.equal(R.verifyRendered(currentDir(d)).ok, true);
  assert.deepEqual(await noteValidatedInfra(record, d.data), { digest: d.digest, proxy: true });
  const r = await derivedInfraProxy({ dataDir: d.data, record });
  assert.deepEqual([r.proxy, r.source, r.integrity, r.record], ['configured', 'current', 'ok', 'ok']);
  const plain = renderedData(NO_PROXY_CONFIG);
  assert.deepEqual([(await derivedInfraProxy({ dataDir: plain.data })).proxy], ['off'], 'a valid config without a proxy: off');
});

test('D117 OD3: a tampered current render is detected, never sealed, and the last valid config decides (never weaker)', async () => {
  const d = renderedData();
  const { kv, record } = sealedRecord();
  await noteValidatedInfra(record, d.data);
  const sealed = [...kv.data.values()][0];
  // Someone strips the proxy from the rendered env (the digest no longer matches).
  const env = join(currentDir(d), 'manifest.json');
  const m = JSON.parse(readFileSync(env, 'utf8'));
  delete m.env.HTTP_PROXY; delete m.env.HTTPS_PROXY; delete m.env.http_proxy; delete m.env.https_proxy;
  writeFileSync(env, JSON.stringify(m));
  assert.equal(R.verifyRendered(currentDir(d)).problem, 'tampered');
  assert.equal(await noteValidatedInfra(record, d.data), null, 'a damaged render is never sealed');
  assert.equal([...kv.data.values()][0], sealed);
  const r = await derivedInfraProxy({ dataDir: d.data, record });
  assert.deepEqual([r.proxy, r.source, r.integrity], ['configured', 'last-validated', 'tampered']);
  const doc = await runInfraDoctor({ dataDir: d.data, network: false, policy: infraPolicyOf({}), validatedRecord: record });
  assert.ok(doc.checks.some((c) => c.id === 'integrity' && c.status === 'fail' && /tampered/.test(c.message)), 'reported');
  assert.equal(doc.ok, false);
});

test('D117 OD3: a corrupted or missing current render falls back to the previous intact render', async () => {
  const d = renderedData();
  const withProxy = d.digest;
  const f = exampleFixture(NO_PROXY_CONFIG);
  STORE.writeStore(d.dir, STORE.stageConfig(f.file));
  R.applyGenerated(d.dir); // current: no proxy; the previous (with the proxy) is kept for rollback
  writeFileSync(join(currentDir(d), 'manifest.json'), '{ not json');
  let r = await derivedInfraProxy({ dataDir: d.data, record: null });
  assert.deepEqual([r.proxy, r.source, r.integrity], ['configured', 'previous', 'invalid'], 'never weaker than a previous valid config');
  rmSync(join(d.dir, 'generated', 'current'));
  r = await derivedInfraProxy({ dataDir: d.data, record: null });
  assert.deepEqual([r.proxy, r.source, r.integrity], ['configured', 'previous', 'missing']);
  assert.ok(existsSync(join(d.dir, 'generated', withProxy.slice(7))));
});

test('D117 OD3: a tampered sealed record is reported and gives no value; the renders decide', async () => {
  const d = renderedData(NO_PROXY_CONFIG);
  const { kv, record } = sealedRecord();
  await noteValidatedInfra(record, d.data);
  const [k, v] = [...kv.data.entries()][0];
  const o = JSON.parse(v); o.values.proxy = true; kv.data.set(k, JSON.stringify(o));
  const r = await derivedInfraProxy({ dataDir: d.data, record });
  assert.deepEqual([r.proxy, r.source, r.record], ['off', 'current', 'tampered']);
});

test('D117 OD3: a failed-closed security policy takes infra-proxy from D94; a valid one keeps the owner\'s value', async () => {
  const configured = async () => ({ proxy: 'configured' });
  const tampered = await readInfraPolicy(() => ({ state: async () => ({ state: 'tampered', policy: { 'infra-public-fallback': 'deny' }, initialized: true }) }), configured);
  assert.deepEqual([tampered.proxy, tampered.publicFallback], ['configured', 'deny']);
  const down = await readInfraPolicy(() => ({ state: async () => { throw new Error('Valkey unreachable'); } }), configured);
  assert.deepEqual([down.proxy, down.publicFallback], ['configured', 'deny']);
  const ok = await readInfraPolicy(() => ({ state: async () => ({ state: 'ok', policy: { 'infra-proxy': 'off' }, initialized: true }) }), configured);
  assert.equal(ok.proxy, 'off', 'a valid record: the owner\'s choice');
});

// ── IC-5: the app dependency builder (ContainerRunner.provisionApp) gets the same non-secret view ──
import { ContainerRunner } from '../dist/app-manager/ContainerRunner.js';
import { deriveScope } from '../dist/runtimes/container/ownership.js';
import { BASE_IMAGE } from '../dist/builds/BaseImage.js';
const IC5_SYSTEM = '11111111-2222-4333-8444-555555555555';
const builderRunner = (dataDir) => {
  const runner = new ContainerRunner({ baseRootfs: '/nonexistent', toolchainDir: '/nonexistent', appsDir: '/nonexistent', dataDir, osApiBase: 'http://127.0.0.1:3000' });
  Object.assign(runner, { appDataVolume: 'aura_aura-app-data', nodeModulesVolume: 'nm' });
  runner.ownedBy = { systemId: () => IC5_SYSTEM, scope: () => deriveScope(IC5_SYSTEM) };
  runner.baseImage = { whenReady: async () => {} };
  return runner;
};

test('IC-5 builder: provisionAppArgs carries the render mount and the proxy env when configured, nothing without, never a credential', async () => {
  const d = renderedData();
  const runner = builderRunner(d.data);
  const view = await infraSpawnView(d.data, { inherit: 'defaults' });
  const plain = runner.provisionAppArgs('io.x.app', '/nonexistent', 'astro');
  assert.deepEqual(runner.provisionAppArgs('io.x.app', '/nonexistent', 'astro', undefined, [], null), plain, 'no infra: today\'s argv');
  assert.ok(!plain.some((a) => /\/etc\/aura\/infra|_PROXY=|_proxy=/.test(a)));
  const argv = runner.provisionAppArgs('io.x.app', '/nonexistent', 'astro', undefined, [], view);
  assert.ok(argv.includes(`type=volume,source=aura_aura-app-data,target=/etc/aura/infra,volume-subpath=${view.subpath},readonly`));
  for (const k of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'NO_PROXY', 'no_proxy']) assert.ok(argv.some((a) => a.startsWith(`${k}=`)), k);
  assert.ok(argv.includes('HTTPS_PROXY=http://proxy.corp.example:3128'), 'the proxy without its credential');
  assert.ok(argv.includes('NPM_CONFIG_USERCONFIG=/etc/aura/infra/npmrc'), 'pnpm 11+ reads the render npmrc only as its user config');
  assert.ok(!argv.some((a) => a.startsWith('NPM_CONFIG_GLOBALCONFIG=')), 'npm refuses one file in both layers (lane 20261207-180709-vm6)');
  assert.ok(view.env.NPM_CONFIG_GLOBALCONFIG, 'the apps\' view is unchanged');
  assert.ok(view.env.pnpm_config_registry, 'the apps\' view carries pnpm\'s registry');
  assert.ok(!argv.some((a) => a.startsWith('pnpm_config_registry=')), 'C14 C2: the builder drops pnpm\'s session registry (the app\'s own .npmrc wins)');
  assert.ok(!plain.some((a) => a.startsWith('NPM_CONFIG_')));
  noCanary(argv.join(' '), 'the builder argv');
  assert.ok(!argv.some((a) => /@proxy|\/run\/aura-infra-secret|_authToken|_auth=/.test(a)), 'no secret mount or credential env (O4)');
  // The builder's own HOME and caches win over the render's env (later -e).
  const at = (k) => argv.findLastIndex((a) => a.startsWith(`${k}=`));
  assert.ok(at('HOME') > at('HTTPS_PROXY'));
  assert.equal(argv.slice(argv.indexOf(BASE_IMAGE)).join(' '), plain.slice(plain.indexOf(BASE_IMAGE)).join(' '), 'same image and shell');
});

test('IC-5 builder: an unreadable render fails closed before anything runs (infra-not-propagated)', async () => {
  const d = renderedData();
  writeFileSync(join(d.data, 'aura/infra/generated/current/manifest.json'), '{');
  await assert.rejects(builderRunner(d.data).provisionApp('io.x.app', '/nonexistent', 'astro'), (e) => e.code === 'infra-not-propagated');
});
