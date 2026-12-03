// The ARI conformance kit (layer 1) against every runtime module this
// release has, in process: the built-in container and PRoot modules over
// recording runner stubs (no Docker, no processes) and a test-only fake that
// registers with no AppManager or shell edit (plan §4.2), and a reference
// mock provider with every implemented group in memory and nothing of
// Docker (opaque refs, a remote network, no host filesystem): the proof that
// the contract carries no Docker semantics (D100 owner decision; the kernel
// side of it is ari-modules.test.mjs, which adopts from this mock).
// Run via: node tools/run-tests.mjs --only=core

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describeRuntime } from './ari-conformance/kit.mjs';
import { mockProvider } from './ari-conformance/mock.mjs';
import { connectedRemoteModule } from './ari-conformance/remote-mock.mjs';
import { HEALTHY, moduleFeatures, runnerEndpoint } from '../dist/index.js';
import { containerRuntime } from '../dist/runtimes/container/index.js';
import { prootRuntime } from '../dist/runtimes/proot/index.js';
import { ContainerRunner } from '../dist/app-manager/ContainerRunner.js';
import { ProotRunner } from '../dist/app-manager/ProotRunner.js';

const TMP = mkdtempSync(join(tmpdir(), 'aura-ari-kit-'));
const ROOTFS = join(TMP, 'rootfs');
mkdirSync(ROOTFS);

/** A runner stub: the real capability declaration, a recorded endpoint for `known-1`. */
const stub = (capabilities, host) => ({
  capabilities,
  toolsDir: (id) => join(TMP, 'tools', id),
  getHost: (id) => (id === 'known-1' ? host : null),
  getPort: (id) => (id === 'known-1' ? 4123 : null),
});

/** The container stub with today's runner surface for the groups (a survivor, a session, usage as a Map). */
const containerStub = () => {
  const registered = [];
  return Object.assign(stub((s) => ContainerRunner.prototype.capabilities.call({}, s), 'aura-known-1'), {
    registered,
    listOrphanRecords: async () => [{ instanceId: 'org.k.app-2', appId: 'org.k.app', port: 4124, hostname: 'aura-org.k.app-2', pid: 4242,
      tokenNonce: 'n', ownerLabel: 'default', address: '172.18.0.9', addresses: ['172.18.0.9'], lifecycleToken: 'secret' }],
    registerAdopted: (rec) => { registered.push(rec); },
    openSessions: () => [{ sessionId: 's', instanceId: 'known-1', kind: 'user', home: 'private', uid: 100000, launcherPid: 99, startedAt: 'now' }],
    usage: async () => new Map([['known-1', { memBytes: 1, cpuPct: 1 }]]),
    provisionToolsDir: () => '/x',
  });
};
describeRuntime('container', () => containerRuntime(containerStub(), { toolsMode: () => 'hardlink' }), {
  instance: 'known-1',
  groups: async (m) => {
    const [s] = await m.adoption.list();
    // The runner gets back exactly what it listed (its own names and secrets); the kernel saw only the opaque ref.
    if (m.adoption.adopt(s.instanceId).pid !== 4242 || m.runner.registered[0].hostname !== s.ref) throw new Error('adopt round trip');
    const r = m.tools.apply('known-1', { tools: ['git'] });
    if (r.state !== 'applied' || r.detail.enforcement !== 'enforced') throw new Error('hardlink mode is enforced');
  },
});
describeRuntime('container (legacy symlink tool mode)', () => containerRuntime(containerStub(), { toolsMode: () => 'symlink' }), {
  instance: 'known-1',
  groups: async (m) => {
    const r = m.tools.apply('known-1', { tools: ['git'] });
    if (r.detail.enforcement !== 'advisory') throw new Error('symlink mode is advisory, never enforced');
    const f = moduleFeatures(m, {}).find((x) => x.id === 'tools.liveRevoke');
    if (f.support !== 'conditional' || f.constraints.enforcement !== 'advisory') throw new Error('reported conditional/advisory');
    if (m.health({}).status !== 'degraded') throw new Error('health degrades in symlink mode');
  },
});
describeRuntime('proot', () => prootRuntime(stub((s) => ProotRunner.prototype.capabilities.call({}, s), '127.0.0.1'),
  { baseRootfs: ROOTFS, env: { AURA_USE_PROOT: 'true' } }),
{ instance: 'known-1', settings: [{ placement: 'master' }, { placement: 'pool' }] });

const FAKE_CAPS = Object.freeze({
  isolation: 'vm', network: 'remote', appHome: true, privateHomeSession: false, sessionExec: false, identity: 'emulated',
  readOnlyBinds: true, hostFilesystem: false, mounts: false, idmappedMounts: false, portExpose: false, sidecars: false,
  warmPool: false, survivesShellRestart: false, usage: false, gpu: false,
});
describeRuntime('fake', () => {
  const runner = stub(() => FAKE_CAPS, 'fake.example');
  return {
    descriptor: { id: 'fake', version: '0.1.0', ari: 1, title: 'Fake', description: 'test only', builtIn: false, settingsVersion: 1,
      settingsSchema: { type: 'object', properties: {} } },
    runner, capabilities: () => ({ ...FAKE_CAPS }), health: () => HEALTHY, endpoint: (id) => runnerEndpoint(runner, id),
  };
}, { instance: 'known-1' });

describeRuntime('mock', mockProvider, {
  instance: 'known-1',
  instanceOps: (m, id) => m._workloadEnv(id),
  groups: async (m) => {
    const [s] = await m.adoption.list();
    if (!s) throw new Error('the mock lists its survivor');
    m.adoption.adopt(s.instanceId);
    if (!m.runner.isRunning(s.instanceId)) throw new Error('adopt hands the survivor back to the provider');
    const u = await m.usage({ instanceIds: [s.instanceId], sidecarIds: [] });
    if (!u[s.instanceId]) throw new Error('usage is keyed by instance id');
  },
});

// The remote runtime module (runtimes/remote) over the wire to a mock remote provider: instances
// mirrored, no endpoint, no pid, adoption from the mirror (ADR 0053 of the native host).
describeRuntime('remote (mock provider over the wire)', connectedRemoteModule, {
  endpointless: true,
  quietKill: true,
  instanceOps: (m, id) => m._workloadEnv(id),
  groups: async (m) => {
    await m.runner.spawn('org.k.app-5', 'org.k.app', 0, { id: 'org.k.app' }, { appDir: '', instanceDataDir: '', instanceToken: { token: 't5', nonce: 'n5' } });
    const [s] = (await m.adoption.list()).filter((x) => x.instanceId === 'org.k.app-5');
    if (!s || s.tokenNonce !== 'n5' || s.port !== 0) throw new Error('the mirror lists the instance with its nonce and no port');
    if (m.adoption.adopt(s.instanceId).pid !== null) throw new Error('adopt answers pid null');
    await m.adoption.removeAllOf('org.k.app');
    if (m.runner.isRunning('org.k.app-5')) throw new Error('removeAllOf ends every instance of the app');
  },
});

// Catalog row (wire feature `catalog`, ADR 0052 of the native host): a remote provider's catalog reaches the
// kernel only through the whitelist. Every provided manifest names the provider's own runtime, asks for no
// permission or privileged execution, carries the provider's opaque entry reference and stays in its namespace.
test('[ARI remote (mock provider over the wire)] catalog: published entries are projected through the whitelist (sandbox forced, no grants, namespace)', async () => {
  const { enrolledHub, providerKey, connectionPair, mockRemoteProvider, MOCK_RUNTIME, MOCK_NAMESPACE } = await import('./ari-conformance/remote-mock.mjs');
  const { AppManifestSchema } = await import('../dist/index.js');
  const key = providerKey();
  let published = null;
  const { hub } = enrolledHub(key, { catalog: (_rt, ms) => { published = ms; } });
  const { kernel, provider } = connectionPair();
  hub.accept(kernel, { claimOperatorCode: async () => false });
  mockRemoteProvider(provider, key, { catalog: [
    { id: `${MOCK_NAMESPACE}.k.app`, name: 'App', entry: 'opaque-1', permissions: ['storage.write'] },
    { id: `${MOCK_NAMESPACE}.k.ok`, name: 'Ok', entry: 'opaque-2', activityMode: 'multi' },
    { id: 'com.elsewhere.app', name: 'Elsewhere', entry: 'opaque-3' },
  ] });
  await new Promise((r) => setTimeout(r, 5));
  assert.ok(Array.isArray(published), 'the catalog reached the composition point');
  assert.deepEqual(published.map((m) => m.id), [`${MOCK_NAMESPACE}.k.ok`], 'refused: a permission request, an id outside the namespace');
  for (const raw of published) {
    const m = AppManifestSchema.parse(raw);
    assert.equal(m.sandbox, MOCK_RUNTIME);
    assert.deepEqual(m.permissions, []);
    assert.equal(m.execution, undefined);
    assert.equal(m.runtimeEntry, 'opaque-2');
  }
});

test('[ARI remote (mock provider over the wire)] onActivityCreate: the body is forwarded as plain data with an additive presents; the reference provider starts no window for presents: existing-window', async () => {
  const m = connectedRemoteModule();
  const mock = m._mock;
  await m.runner.spawn('org.k.app-1', 'org.k.app', 0, { id: 'org.k.app' }, { instanceToken: { token: 'tok-1', nonce: 'n-1' }, env: {} });
  const plainBody = { activityId: 'org.k.app-1#a1', userId: 'u1' };
  const adoptBody = { activityId: 'org.k.app-1#a2', userId: 'u1', presents: 'existing-window' };
  assert.deepEqual(await m.runner.callOptionalLifecycle('org.k.app-1', 'onActivityCreate', plainBody), { title: 'window of org.k.app-1#a1' });
  assert.deepEqual(await m.runner.callOptionalLifecycle('org.k.app-1', 'onActivityCreate', adoptBody), {});
  const sent = mock.log.calls.filter((c) => c.method === 'lifecycle').map((c) => c.params);
  assert.deepEqual(sent.map((p) => p.body), [plainBody, adoptBody], 'bodies unchanged, presents included');
  assert.deepEqual(mock.instances.get('org.k.app-1').started, ['org.k.app-1#a1'], 'one window, for the ordinary activity only');
});

// ── Rows over the built-ins' sources and golden argv (5b E) ─────────────────

test('[ARI built-ins] D89: a start with a workload token injects AURA_INSTANCE_TOKEN in every runtime column (golden argv)', () => {
  const golden = JSON.parse(readFileSync(new URL('./golden/spawn-args.json', import.meta.url), 'utf8'));
  let checked = 0;
  for (const [fixture, cols] of Object.entries(golden)) {
    // The container column with its env file (L5, 0.0.61: the token is in the env file, never on the argv).
    const spawns = Object.entries(cols).filter(([col, v]) => col !== 'containerEnvFile' && v && typeof v === 'object' && !('refused' in v))
      .map(([col, v]) => (col === 'container' ? [col, { argv: v, envFile: cols.containerEnvFile ?? [] }] : [col, v]));
    if (!spawns.some(([, v]) => /AURA_INSTANCE_TOKEN/.test(JSON.stringify(v)))) continue;   // a fixture without a token in its context
    for (const [col, v] of spawns) { assert.match(JSON.stringify(v), /AURA_INSTANCE_TOKEN=tok-1|"AURA_INSTANCE_TOKEN":"tok-1"/, `${fixture}/${col}`); checked++; }
  }
  assert.ok(checked >= 2, 'the container and the PRoot column both inject it');
});

test('[ARI built-ins] G1: no runtime module or runner imports OsEventBus (the kernel emits app:*; runtimes report through onExit)', () => {
  const files = [];
  const walk = (d) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else if (p.endsWith('.ts')) files.push(p); } };
  walk(new URL('../src/runtimes/', import.meta.url).pathname);
  for (const f of ['ContainerRunner.ts', 'ProotRunner.ts', 'SessionBroker.ts']) files.push(new URL(`../src/app-manager/${f}`, import.meta.url).pathname);
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    assert.doesNotMatch(src, /^import\s+(?!type\b)[^;]*OsEventBus/m, f);
    assert.doesNotMatch(src, /getEventBus\(|osEvents\.emit\(/, f);
  }
});
