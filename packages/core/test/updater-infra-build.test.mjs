// D94, Developer layout: what a desktop/CLI update or rebuild builds with (updater/developerBuild.ts): the release
// build's own inputs as one per-job compose override; refused when they can't be prepared; the run dir of a killed
// updater swept (infra/build.ts). The generated script itself: updater-script.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { ROOT, tmp } from './release-fixtures.mjs';
import { CANARY, EXAMPLE, exampleFixture } from './infra-fixtures.mjs';
import { INFRA_RUN_DIR, holdInfraRun, releaseBuildInfra, sweepHeldInfraRuns } from '../dist/infra/build.js';
import { loadOsInfra } from '../dist/infra/osInfra.js';
import { developerBuildInfra } from '../dist/updater/developerBuild.js';
import { SelfUpdater } from '../dist/updater/SelfUpdater.js';

const YAML = createRequire(import.meta.url)('yaml');

/** An updater that can never launch anything from a test, wherever it runs. */
const updater = (data) => Object.assign(new SelfUpdater(data), { probe: () => ({ ok: false, reason: 'no probe in this test' }) });

const STORE = await import(join(ROOT, 'os/infra/store.mjs'));
const R = await import(join(ROOT, 'os/infra/render.mjs'));
const SEC = await import(join(ROOT, 'os/infra/secrets.mjs'));
const INST = await import(join(ROOT, 'os/install/installer.mjs'));

const HOSTS = EXAMPLE.replace('  dns: host\n', '  dns: host\n  hosts: { git.corp.example: 10.0.0.5 }\n');
function stored(config = EXAMPLE, { render = true } = {}) {
  const f = exampleFixture(config);
  const data = tmp('aura-devbuild-');
  const dir = STORE.infraDir(data);
  STORE.writeStore(dir, STORE.stageConfig(f.file));
  if (render) R.applyGenerated(dir);
  return { ...f, data, dir };
}
/** The kernel's preparation (baseImageBuildInfra) with the bootstrap files as credentials and no policy store. */
const prepareFrom = (creds, restricted = false) => async (o) => {
  const r = await releaseBuildInfra({ ...o, restricted, resolve: SEC.bootstrapResolver(creds) });
  return r && { dir: r.dir, inputs: r.inputs, checkResolver: (await loadOsInfra()).config.checkResolver };
};
const runs = (data) => { try { return readdirSync(join(data, INFRA_RUN_DIR)); } catch { return []; } };
const noProbe = async () => { throw new Error('the resolver must not be read'); };

test('no config: null, nothing written; start() does not ask for inputs', async () => {
  const data = tmp('aura-devbuild-none-');
  assert.equal(await developerBuildInfra({ dataDir: data, probeImage: 'x', resolvConf: noProbe }), null);
  assert.equal(await updater(data).prepareBuild(), null);
  assert.equal(existsSync(join(data, 'aura')), false);
  const r = updater(data).start({ mode: 'rebuild' });
  assert.notEqual(r.code, 'infra-inputs');
});

test('a config: the release build\'s inputs as a build-only override; secrets 0400 files in a 0700 dir, named by path', async () => {
  const d = stored(HOSTS);
  const r = await developerBuildInfra({ dataDir: d.data, probeImage: 'shell', resolvConf: noProbe, runId: 'update-1', prepare: prepareFrom(d.creds) });
  assert.equal(r.dir, join(d.data, INFRA_RUN_DIR, 'update-1'));
  assert.equal(statSync(r.dir).mode & 0o777, 0o700);
  const text = readFileSync(r.file, 'utf8');
  const o = YAML.parse(text);
  const inputs = JSON.parse(readFileSync(join(r.dir, 'inputs.json'), 'utf8'));
  const ids = Object.keys(inputs.secrets).sort();
  assert.ok(ids.includes('infra_proxy') && ids.includes('infra_npmrc'));
  assert.deepEqual(Object.keys(o.services), ['aura-base', 'aura-os']);
  for (const s of Object.values(o.services)) {
    assert.deepEqual(Object.keys(s), ['build'], 'no runtime key');
    assert.deepEqual(s.build, {
      args: inputs.buildArgs, additional_contexts: { 'aura-infra-public': inputs.publicContext },
      extra_hosts: ['git.corp.example:10.0.0.5'], secrets: ids,
    });
  }
  assert.deepEqual(o.secrets, Object.fromEntries(ids.map((id) => [id, { file: inputs.secrets[id] }])));
  for (const id of ids) assert.equal(statSync(inputs.secrets[id]).mode & 0o777, 0o400);
  for (const v of Object.values(CANARY)) assert.ok(!text.includes(v.split(':').pop()));
  // The same build keys install.sh renders for its own build.
  const cfg = STORE.readStore(d.dir).config;
  const inst = YAML.parse(INST.renderInfraOverride(cfg, { publicDir: inputs.publicContext, hasCorporateCa: true })).services['aura-base'].build;
  assert.deepEqual({ ...inst, secrets: ids }, o.services['aura-base'].build);
});

test('inputs that can\'t be prepared refuse and leave no run dir: a credential, a broken render, a config never rendered', async () => {
  const d = stored();
  rmSync(join(d.creds, 'proxy'));
  await assert.rejects(developerBuildInfra({ dataDir: d.data, probeImage: 'x', resolvConf: noProbe, prepare: prepareFrom(d.creds) }));
  assert.deepEqual(runs(d.data), []);
  const b = stored();
  writeFileSync(join(b.dir, 'generated/current/manifest.json'), '{');
  await assert.rejects(developerBuildInfra({ dataDir: b.data, probeImage: 'x', resolvConf: noProbe, prepare: prepareFrom(b.creds) }), (e) => e.code === 'infra-not-propagated');
  const n = stored(EXAMPLE, { render: false });
  await assert.rejects(developerBuildInfra({ dataDir: n.data, probeImage: 'x', resolvConf: noProbe, prepare: prepareFrom(n.creds) }), (e) => e.code === 'infra-not-propagated' && /not rendered/.test(e.message));
});

test('D94-DNS-1: a daemon resolver that does not carry the config refuses and removes the run dir', async () => {
  const d = stored(EXAMPLE.replace('dns: host', 'dns: { servers: [10.0.0.53] }'));
  const probes = [];
  const go = (conf) => developerBuildInfra({ dataDir: d.data, probeImage: 'shell:dev', prepare: prepareFrom(d.creds, true), resolvConf: async (ref) => { probes.push(ref); return conf; } });
  await assert.rejects(go({ ok: true, out: 'nameserver 8.8.8.8\n' }), (e) => /^infra-/.test(e.code));
  await assert.rejects(go({ ok: false, out: 'no bridge' }), (e) => e.code === 'infra-dns-unverifiable');
  assert.deepEqual(runs(d.data), []);
  assert.ok((await go({ ok: true, out: 'nameserver 10.0.0.53\n' })).file);
  assert.deepEqual(new Set(probes), new Set(['shell:dev']));
});

test('start(): a config without prepared inputs is refused for update and rebuild, before anything is written', () => {
  const d = stored();
  const u = updater(d.data);
  for (const mode of ['update', 'rebuild']) for (const infra of [undefined, null]) {
    const r = u.start({ mode, infra });
    assert.deepEqual([r.ok, r.code], [false, 'infra-inputs'], `${mode} ${infra}`);
    assert.match(r.reason, /refused rather than building without them/);
  }
  assert.equal(existsSync(u.jobsDir()), false);
  // Stored, not rendered: only a caller that did not prepare is refused here (prepareBuild refuses the rest).
  assert.equal(updater(stored(EXAMPLE, { render: false }).data).start({ mode: 'rebuild' }).code, 'infra-inputs');
  // A restart and a dry run build nothing.
  assert.notEqual(u.start({ mode: 'restart' }).code, 'infra-inputs');
  assert.notEqual(u.start({ mode: 'rebuild', dryRun: true }).code, 'infra-inputs');
});

test('a killed updater\'s run dir goes once its container is gone; never on an engine error, in the grace time, or without a holder', async () => {
  const data = tmp('aura-devbuild-sweep-');
  const mk = (n, holder, ageS = 600) => {
    const dir = join(data, INFRA_RUN_DIR, n);
    mkdirSync(dir, { recursive: true });
    if (holder) { holdInfraRun(dir, holder); const t = Date.now() / 1000 - ageS; utimesSync(join(dir, 'holder'), t, t); }
  };
  mk('dead', 'aura-updater-dead'); mk('alive', 'aura-updater-alive'); mk('young', 'aura-updater-young', 5); mk('build-1', null);
  assert.equal(await sweepHeldInfraRuns(data, async () => false), 3);
  assert.deepEqual(runs(data).sort(), ['alive', 'build-1', 'dead', 'young']);
  assert.equal(await sweepHeldInfraRuns(data, async (n) => n !== 'aura-updater-alive'), 2);
  assert.deepEqual(runs(data).sort(), ['alive', 'build-1', 'young']);
});
