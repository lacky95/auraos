// D94 infraDigest, owner decision 2026-12-08 option (a): ONE canonical digest of the
// infrastructure CONFIGURATION on every path (install.sh's staging and build inputs, the stored
// config, the release builder, the updater's build inputs, release.json, the
// `system.release.activate` binding and activation's comparison with the stored config).
//   - `bootstrap:<name>` ≡ `system:INFRA_<NAME>` (what the first-boot import rewrites), nothing else;
//   - genuinely distinct configs (endpoints, CAs, credential refs, policies) stay distinct;
//   - independent of the rendered CA bundle (system roots), while the render's own integrity
//     (generated/<digest>, verifyRendered) and the CA checks at staging still fire;
//   - a config change refuses activation of a release built with the old one (fail closed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, V, tmp, write } from './release-fixtures.mjs';
import { EXAMPLE, exampleFixture } from './infra-fixtures.mjs';
import { importBootstrapCredentials, systemKeyFor } from '../dist/infra/credentials.js';
import { releaseBuildInfra } from '../dist/infra/build.js';

const C = await import(join(ROOT, 'os/infra/config.mjs'));
const STORE = await import(join(ROOT, 'os/infra/store.mjs'));
const R = await import(join(ROOT, 'os/infra/render.mjs'));
const P = await import(join(ROOT, 'os/infra/propagate.mjs'));
const INST = await import(join(ROOT, 'os/install/installer.mjs'));
const A = await import(join(ROOT, 'os/release/activate.mjs'));
const B = await import(join(ROOT, 'os/release/builder.mjs'));
const LAYOUT = await import(join(ROOT, 'os/release/layout.mjs'));

const JOB = '2026-12-08T10-00-00-000Z';
const SYSTEM_A = '-----BEGIN CERTIFICATE-----\nU1lTVEVNLUE=\n-----END CERTIFICATE-----\n';
const SYSTEM_B = '-----BEGIN CERTIFICATE-----\nU1lTVEVNLUI=\n-----END CERTIFICATE-----\n';

/** The EXAMPLE config staged, stored and rendered into a fresh data dir. */
function stored(config = EXAMPLE, { systemBundle = SYSTEM_A } = {}) {
  const f = exampleFixture(config);
  const data = tmp('aura-idg-data-');
  const dir = STORE.infraDir(data);
  const staged = STORE.stageConfig(f.file);
  STORE.writeStore(dir, staged);
  const r = R.applyGenerated(dir, { systemBundle });
  return { ...f, data, dir, staged, render: r.digest };
}
const digestOf = (yaml, files) => C.configDigest(C.parseInfraConfig(yaml).config, files);
const swap = (text, a, b) => { assert.ok(text.includes(a), `fixture has ${a}`); return text.split(a).join(b); };

/** A finished release written by hand with the given infraDigest, and a pointer to another one. */
function withReleases(data, infraDigest) {
  const put = (id, rec) => {
    const dir = LAYOUT.layout(data).release(id);
    mkdirSync(dir, { recursive: true });
    write(dir, 'package.json', '{"name":"aura"}\n');
    const r = {
      v: 1, id, version: null, commit: 'c'.repeat(40), gitTree: 't'.repeat(40), channel: 'main', maturity: null,
      meta: { signed: false, metaDigest: null, securityUpdate: false }, provenance: 'upstream-unsigned',
      series: { digest: 'sha256:0', base: null, order: [] }, composition: 'desktop',
      components: { source: [], built: [], deployed: [], skipped: [] }, images: { shell: `aura-shell:${id}`, base: 'aura-base:x', target: 'release' },
      node: { required: null, base: 'v22', shell: 'v22' }, lockfileHash: null, infraDigest: null, auraContract: 1, ari: 1,
      builtAt: '2026-12-08T00:00:00.000Z', builderJob: JOB,
      treeDigest: `sha256:${V.gitTreeOfDir(dir, { algo: 'sha256', skip: ['release.json', '.complete'] })}`, ...rec,
    };
    writeFileSync(join(dir, 'release.json'), JSON.stringify(r, null, 2));
    writeFileSync(join(dir, '.complete'), `${JOB}\n`);
    return r;
  };
  const a = put('main-aaaaaaaaaaaa-11111111', {});
  const b = put('main-bbbbbbbbbbbb-22222222', { infraDigest });
  mkdirSync(join(data, 'aura/release'), { recursive: true });
  writeFileSync(LAYOUT.layout(data).pointer, JSON.stringify({ v: 1, current: a.id, previous: null, switchedAt: '2026-12-08T00:00:00.000Z', jobId: JOB }));
  return { a, b };
}
const pre = (data, id) => A.preflight(data, { id, channel: 'main', measureDisk: false });
const activationCheck = (data, to) => {
  const r = spawnSync(process.execPath, [join(ROOT, 'os/release/activate.mjs'), 'activation-check', '--data', data, '--to', to], { encoding: 'utf8' });
  return { status: r.status, out: JSON.parse(r.stdout) };
};

test('one function: the dependency-free systemKeyFor is the first-boot import\'s', () => {
  for (const n of ['proxy', 'artifactory', 'artifactory-mtls-key', 'git', 'a.b', 'A_b-c', 'x9', 'npm.corp-2']) assert.equal(C.systemKeyFor(n), systemKeyFor(n), n);
});

test('equivalence: bootstrap:X and system:INFRA_X give the same infraDigest, before and after the real first-boot import', async () => {
  const s = stored();
  // The same (stored) config written with the imported refs.
  const staged = STORE.readStore(s.dir);
  let sys = staged.text;
  for (const n of ['artifactory-mtls-key', 'artifactory', 'proxy', 'git']) sys = sys.split(`bootstrap:${n}`).join(`system:${systemKeyFor(n)}`);
  assert.doesNotMatch(sys, /bootstrap:/);
  assert.equal(digestOf(sys, staged.files), s.staged.digest, 'bootstrap refs ≡ system refs');
  // Mixed forms are the same config too.
  assert.equal(digestOf(swap(staged.text, 'bootstrap:git', 'system:INFRA_GIT'), staged.files), s.staged.digest);
  // install.sh's build inputs (the first release's infraDigest) = the stored config's digest.
  const state = tmp('aura-idg-state-');
  assert.equal(INST.buildInputs({ stateDir: state, config: s.file }).digest, s.staged.digest);
  assert.equal(P.infraDigest(s.data), s.staged.digest);
  // The first boot: credentials sealed, refs rewritten in config.yaml; the digest does not move.
  INST.writeData({ data: s.data, credentials: s.creds });
  const r = await importBootstrapCredentials({ dataDir: s.data, context: { set: async () => undefined } });
  assert.equal(r.rewritten, true);
  const after = STORE.readStore(s.dir);
  assert.doesNotMatch(after.text, /bootstrap:/);
  assert.notEqual(after.text, staged.text, 'the stored text did change');
  assert.equal(after.digest, s.staged.digest, 'the infraDigest did not');
  assert.equal(P.infraDigest(s.data), s.staged.digest);
});

test("install.sh's build inputs name the base images through the docker.io mirror, never docker.io itself", async () => {
  const { registryBases } = await import(join(ROOT, 'os/release/images.mjs'));
  const s = stored();
  const dockerfile = readFileSync(join(ROOT, 'Dockerfile'), 'utf8');
  const { buildArgs } = INST.buildInputs({ stateDir: tmp('aura-idg-state-'), config: s.file });
  for (const target of ['development', 'release']) {
    const bases = registryBases(dockerfile, ['aura-base', target], buildArgs);
    assert.ok(bases.length > 0);
    assert.deepEqual(bases.filter((b) => !b.startsWith('artifactory.corp.example/docker-remote/')), []);
  }
  // Without a config: the public default, as before.
  assert.deepEqual(INST.buildInputs({ stateDir: tmp('aura-idg-state-') }).buildArgs, {});
});

test('distinct configs stay distinct: one negative per field class', () => {
  const s = stored();
  const files = STORE.readStore(s.dir).files;
  const base = s.staged.digest;
  const stagedYaml = s.staged.text;
  const cases = {
    'proxy endpoint': swap(stagedYaml, 'http://proxy.corp.example:3128', 'http://proxy2.corp.example:3128'),
    'registry endpoint': swap(stagedYaml, 'https://artifactory.corp.example/api/npm/npm-remote/', 'https://artifactory.corp.example/api/npm/other/'),
    'oci mirror': swap(stagedYaml, 'artifactory.corp.example/docker-remote', 'artifactory.corp.example/docker-other'),
    'no-proxy list': swap(stagedYaml, '10.0.0.0/8', '10.1.0.0/16'),
    'credential ref (bootstrap name)': swap(stagedYaml, 'bootstrap:git', 'bootstrap:git2'),
    'credential ref (system key)': swap(stagedYaml, 'bootstrap:git', 'system:INFRA_GIT_OTHER'),
    'credential ref (which ref serves which use)': swap(stagedYaml, 'bootstrap:git', 'bootstrap:artifactory'),
    'policy': swap(stagedYaml, 'publicFallback: deny', 'publicFallback: allow'),
  };
  const seen = new Set([base]);
  for (const [what, yaml] of Object.entries(cases)) {
    const d = digestOf(yaml, files);
    assert.notEqual(d, base, what);
    assert.ok(!seen.has(d), `${what} collides with another case`);
    seen.add(d);
  }
  // CA and client-certificate material: other bytes (or another file path) → another digest.
  const ca = Object.keys(files).find((k) => k.endsWith('corp-root.pem'));
  const client = Object.keys(files).find((k) => k.includes('client-'));
  const other = files[client];
  assert.notEqual(C.configDigest(C.parseInfraConfig(stagedYaml).config, { ...files, [ca]: other }), base, 'a different CA');
  assert.notEqual(C.configDigest(C.parseInfraConfig(stagedYaml).config, { ...files, [client]: files[ca] }), base, 'a different client certificate');
  // Two different bootstrap credentials that would import as one system key are refused, never merged.
  const clash = swap(stagedYaml, 'bootstrap:git', 'bootstrap:artifactory.mtls-key');
  assert.throws(() => digestOf(clash, files), (e) => e.code === 'invalid-config' && /both import as system:INFRA_ARTIFACTORY_MTLS_KEY/.test(e.message));
});

test('independent of the rendered CA bundle; the render digest and its integrity check still see it', () => {
  const s = stored(EXAMPLE, { systemBundle: SYSTEM_A });
  const d2 = R.applyGenerated(s.dir, { systemBundle: SYSTEM_B });
  assert.equal(d2.changed, true);
  assert.notEqual(d2.digest, s.render, 'other system roots → another render');
  assert.match(readFileSync(join(d2.dir, 'ca-bundle.pem'), 'utf8'), /U1lTVEVNLUI=/);
  assert.equal(P.infraDigest(s.data), s.staged.digest, 'the infraDigest did not move');
  assert.equal(P.renderDigest(s.data), d2.digest);
  // The render's integrity (D117 OD3) is unchanged: a tampered CA bundle is caught.
  assert.equal(R.verifyRendered(d2.dir).ok, true);
  writeFileSync(join(d2.dir, 'ca-bundle.pem'), SYSTEM_A);
  assert.deepEqual(R.verifyRendered(d2.dir), { ok: false, problem: 'tampered' });
  // The CA checks at staging are unchanged: a private key or no certificate in a CA file is refused.
  const f = exampleFixture();
  writeFileSync(join(f.dir, 'certs/corp-root.pem'), '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n');
  assert.throws(() => STORE.stageConfig(f.file), (e) => e.code === 'invalid-config' && /private key/.test(e.message));
  writeFileSync(join(f.dir, 'certs/corp-root.pem'), 'not a pem\n');
  assert.throws(() => STORE.stageConfig(f.file), (e) => e.code === 'invalid-config' && /no PEM certificate/.test(e.message));
});

test('a config change: a new digest, the old release\'s binding no longer matches, activation is refused (and allowed again by a rebuild)', () => {
  const s = stored();
  const { b } = withReleases(s.data, s.staged.digest);
  let p = pre(s.data, b.id);
  assert.deepEqual(p.blockers, [], 'built with the stored config: activates');
  assert.equal(p.binding.infraDigest, s.staged.digest);
  assert.equal(activationCheck(s.data, b.id).status, 0);
  // The owner changes the config (another proxy): a new digest.
  const f2 = join(s.dir, 'changed.yaml');
  writeFileSync(f2, swap(s.staged.text, 'http://proxy.corp.example:3128', 'http://proxy2.corp.example:3128'));
  const staged2 = STORE.stageConfig(f2);
  assert.notEqual(staged2.digest, s.staged.digest);
  STORE.writeStore(s.dir, staged2);
  R.applyGenerated(s.dir, { systemBundle: SYSTEM_A });
  assert.equal(P.infraDigest(s.data), staged2.digest);
  // The release built with the old config: refused before and after an approval, and on the trusted side.
  p = pre(s.data, b.id);
  assert.deepEqual(p.blockers.map((x) => x.code), ['infra-config-changed']);
  assert.match(p.blockers[0].message, new RegExp(staged2.digest.slice(7, 20)));
  const ac = activationCheck(s.data, b.id);
  assert.equal(ac.status, 3);
  assert.equal(ac.out.code, 'infra-config-changed');
  // A rebuild with the new config is another binding: the old approval does not cover it.
  const rebuilt = { ...b, infraDigest: staged2.digest };
  assert.equal(A.sameBinding(A.bindingOf(rebuilt), A.bindingOf(b)), false);
  assert.notEqual(B.releaseIdOf({ version: null, commit: b.commit, seriesDigest: 'sha256:0', composition: 'desktop', infraDigest: staged2.digest }),
    B.releaseIdOf({ version: null, commit: b.commit, seriesDigest: 'sha256:0', composition: 'desktop', infraDigest: s.staged.digest }));
  const { b: b2 } = withReleases(tmp('aura-idg-x-'), staged2.digest);
  assert.equal(b2.infraDigest, P.infraDigest(s.data));
});

test('a mismatch is refused fail-closed: none vs a config, a render digest, an unreadable or unrendered config', () => {
  // A release built without a config, on a configured install.
  const s = stored();
  const { b } = withReleases(s.data, null);
  assert.deepEqual(pre(s.data, b.id).blockers.map((x) => x.code), ['infra-config-changed']);
  // A release whose infraDigest is the render digest (the pre-(a) meaning) is not this config.
  const s2 = stored();
  const { b: b2 } = withReleases(s2.data, s2.render);
  assert.deepEqual(pre(s2.data, b2.id).blockers.map((x) => x.code), ['infra-config-changed']);
  // A release built with a config, on an install without one.
  const none = tmp('aura-idg-none-');
  const { b: b3 } = withReleases(none, s.staged.digest);
  assert.deepEqual(pre(none, b3.id).blockers.map((x) => x.code), ['infra-config-changed']);
  // No config on both sides: today's behaviour.
  const none2 = tmp('aura-idg-none2-');
  const { b: b4 } = withReleases(none2, null);
  assert.deepEqual(pre(none2, b4.id).blockers, []);
  // An unreadable stored config: refused, never treated as "no config".
  const s3 = stored();
  const { b: b5 } = withReleases(s3.data, s3.staged.digest);
  writeFileSync(join(s3.dir, 'config.yaml'), 'version: 1\nnetwork: { proxy: { http: "http://u:p@x:1" } }\n');
  assert.deepEqual(pre(s3.data, b5.id).blockers.map((x) => x.code), ['infra-config-unreadable']);
  assert.equal(activationCheck(s3.data, b5.id).status, 3);
  // A stored config that renders something but was never rendered (the IC-5 failure): no digest is claimed.
  const s4 = stored();
  const { b: b6 } = withReleases(s4.data, s4.staged.digest);
  rmSync(join(s4.dir, 'generated/current'));
  assert.throws(() => P.infraDigest(s4.data), (e) => e.code === 'infra-not-propagated');
  assert.deepEqual(pre(s4.data, b6.id).blockers.map((x) => x.code), ['infra-config-unreadable']);
});

test('the build paths record THE infraDigest: the updater\'s inputs and the builder\'s propagated inputs, not the render digest', async () => {
  // A config without credentials (no resolver needed), stored and rendered.
  const yaml = 'version: 1\nnetwork:\n  proxy:\n    http: http://proxy.corp.example:3128\n    https: http://proxy.corp.example:3128\nregistries:\n  npm: { url: https://npm.corp.example/ }\n';
  const s = stored(yaml);
  assert.notEqual(s.render, s.staged.digest);
  const u = await releaseBuildInfra({ runId: 'idg-1', dataDir: s.data, restricted: false });
  assert.equal(u.inputs.digest, s.staged.digest, 'updater (core infra/build.ts)');
  const job = tmp('aura-idg-job-');
  const b = await B.propagatedInfra({ dataRoot: s.data, jobDir: job });
  assert.equal(b.inputs.digest, s.staged.digest, 'builder (propagation API)');
  assert.equal(b.inputs.publicContext, join(s.data, 'aura/infra/generated', s.render.slice(7)), 'the render still locates the rendered dir');
  await b.dispose();
  // No config: null on both paths (today).
  const none = tmp('aura-idg-none3-');
  assert.equal(await releaseBuildInfra({ runId: 'idg-2', dataDir: none }), null);
  assert.equal((await B.propagatedInfra({ dataRoot: none, jobDir: tmp('aura-idg-job-') })).inputs.digest, null);
});

test('the image\'s host-recovery copy of activate.mjs (Dockerfile: /os/release/ without os/infra) still loads; its infraCheck refuses', async () => {
  const files = /^COPY (os\/release\/\S+(?: os\/release\/\S+)*) \/os\/release\/$/m.exec(readFileSync(join(ROOT, 'Dockerfile'), 'utf8'))[1].split(' ');
  const root = tmp('aura-idg-img-');
  mkdirSync(join(root, 'os/release'), { recursive: true });
  for (const f of files) writeFileSync(join(root, f), readFileSync(join(ROOT, f)));
  // the Dockerfile's `COPY os/release-verify.mjs os/main-module.mjs /os/` (activate.mjs and release-verify.mjs import main-module.mjs)
  for (const f of ['os/release-verify.mjs', 'os/main-module.mjs']) writeFileSync(join(root, f), readFileSync(join(ROOT, f)));
  const m = await import(join(root, 'os/release/activate.mjs'));
  assert.equal(typeof m.activationSecurity, 'function');
  assert.equal(m.infraCheck(tmp('aura-idg-img-d-'), { id: 'x', infraDigest: null }).code, 'infra-config-unreadable');
});
