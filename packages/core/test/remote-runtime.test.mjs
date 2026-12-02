// The remote runtime module (runtimes/remote; ADR 0053/0058 of the native host):
// enrollment with a host-operator code, signed challenge on reconnect,
// disconnect (unavailable, instances unknown), reconciliation on reconnect,
// kernel restart (adoption from the persisted mirror, no double start),
// replacement, namespace and wire validation. The ARI rows run in
// ari-conformance.test.mjs. Run via: node tools/run-tests.mjs --only=core
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enrollSubject, parseProviderMessage, RuntimeRegistry, builtInRuntimeRecord } from '../dist/index.js';
import { RemoteRuntimeHub, verifySignature } from '../dist/runtimes/remote/index.js';
import {
  connectionPair, enrolledHub, mockRemoteProvider, providerKey, MOCK_RUNTIME,
} from './ari-conformance/remote-mock.mjs';

const tick = () => new Promise((r) => setTimeout(r, 5));
const token = (n) => ({ appDir: '', instanceDataDir: '', instanceToken: { token: `tok-${n}`, nonce: `n-${n}` }, owner: 'default' });
const codes = (valid) => {
  const spent = [];
  return { spent, claimOperatorCode: async (code, subject) => { spent.push([code, subject]); return code === valid && subject === enrollSubject(MOCK_RUNTIME); } };
};
const connect = (hub, key, opts = {}, acceptOpts = codes('NONE')) => {
  const { kernel, provider } = connectionPair();
  hub.accept(kernel, acceptOpts);
  const mock = mockRemoteProvider(provider, key, opts);
  return mock;
};

test('[remote] enrollment: a valid operator code for runtime.enroll:<runtime> enrolls the key (0600) and registers the runtime', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aura-remote-'));
  const reg = new RuntimeRegistry();
  const hub = new RemoteRuntimeHub({ dir, register: (m) => reg.register(m), log: () => {} });
  assert.equal(hub.get(MOCK_RUNTIME), undefined);
  const key = providerKey();
  const c = codes('GOOD');
  const mock = connect(hub, key, { enrollCode: 'GOOD' }, c);
  await tick();
  assert.equal(mock.log.ready, true);
  assert.deepEqual(c.spent, [['GOOD', 'runtime.enroll:mockremote']]);
  const m = reg.get(MOCK_RUNTIME);
  assert.ok(m, 'registered with the kernel registry');
  assert.equal(m.descriptor.alwaysEnabled, true, 'the operator\'s enrollment is the decision to run it');
  assert.equal(m.health({}).status, 'ok');
  const file = join(dir, MOCK_RUNTIME, 'provider.json');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const rec = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(rec.key, key.key);
  assert.equal(rec.namespace, 'org');
  // An app naming it resolves (always enabled), on its declared capabilities.
  const r = reg.resolve({ manifest: { id: 'org.k.app', sandbox: MOCK_RUNTIME }, installationId: 'i', sourceMode: 'open', record: builtInRuntimeRecord(reg) });
  assert.equal(r.runtime, MOCK_RUNTIME);
  assert.equal(r.capabilities.hostFilesystem, false);
  assert.equal(r.capabilities.survivesShellRestart, true);
});

test('[remote] enrollment refused: wrong code, a code for another subject, no code, a bad signature', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aura-remote-'));
  const hub = new RemoteRuntimeHub({ dir, register: () => {}, log: () => {} });
  const key = providerKey();
  let mock = connect(hub, key, { enrollCode: 'WRONG' }, codes('GOOD'));
  await tick();
  assert.deepEqual(mock.log.errors, ['enrollment-refused']);
  // A code minted for another subject is refused by the ticket check (subject mismatch).
  mock = connect(hub, key, { enrollCode: 'GOOD' }, { claimOperatorCode: async (_c, subject) => subject === 'approve:x' });
  await tick();
  assert.deepEqual(mock.log.errors, ['enrollment-refused']);
  mock = connect(hub, key, {}, codes('GOOD'));
  await tick();
  assert.deepEqual(mock.log.errors, ['unauthorized']);
  // The right code, but the challenge is signed by another key: no proof of possession.
  const other = providerKey();
  mock = connect(hub, { key: key.key, sign: other.sign }, { enrollCode: 'GOOD' }, codes('GOOD'));
  await tick();
  assert.deepEqual(mock.log.errors, ['unauthorized']);
  assert.equal(hub.get(MOCK_RUNTIME), undefined, 'nothing enrolled');
});

test('[remote] reconnect: an enrolled key answers the challenge without a code; another key is refused', async () => {
  const key = providerKey();
  const { hub } = enrolledHub(key);
  const c = codes('GOOD');
  const ok = connect(hub, key, {}, c);
  assert.equal(ok.log.ready, true);
  assert.deepEqual(c.spent, [], 'no code spent on a reconnect');
  const stranger = connect(hub, providerKey(), {}, c);
  await tick();
  assert.deepEqual(stranger.log.errors, ['unauthorized']);
  assert.equal(hub.get(MOCK_RUNTIME).connected, true, 'the enrolled provider stays connected');
});

test('[remote] disconnect: health unavailable, instances unknown (still running), calls refused, kills queued; reconnect reconciles', async () => {
  const key = providerKey();
  const { hub } = enrolledHub(key);
  const instances = new Map();
  const mock = connect(hub, key, { instances });
  const rt = hub.get(MOCK_RUNTIME);
  const m = rt.module;
  const exits = [];
  for (const n of [1, 2, 3]) {
    await m.runner.spawn(`org.k.app-${n}`, 'org.k.app', 0, { id: 'org.k.app' }, token(n));
    m.runner.onExit(`org.k.app-${n}`, (code) => exits.push([n, code]));
  }
  mock.conn.close();
  assert.equal(rt.connected, false);
  assert.equal(m.health({}).status, 'unavailable');
  assert.match(m.health({}).checks[0].detail, /not connected/);
  assert.equal(m.runner.isRunning('org.k.app-1'), true, 'unknown, not exited');
  assert.deepEqual(exits, []);
  await assert.rejects(m.runner.spawn('org.k.app-9', 'org.k.app', 0, { id: 'org.k.app' }, token(9)), (e) => e.code === 'unavailable');
  assert.equal(m.runner.forceKill('org.k.app-3'), true, 'a kill while away is queued');
  assert.equal(m.runner.isRunning('org.k.app-3'), false);
  assert.deepEqual(exits, [], 'an intended kill is no exit report');

  // The provider lost app-2 meanwhile (it ended); it still runs app-1 and app-3, plus one this kernel never started.
  instances.delete('org.k.app-2');
  instances.set('org.k.stray-1', { appId: 'org.k.stray', ref: 'urn:x', tokenNonce: 'nx', env: {}, hooks: [] });
  const back = connect(hub, key, { instances });
  await tick();
  assert.equal(m.health({}).status, 'ok');
  assert.deepEqual(exits, [[2, null]], 'a lost instance exits (code null), once');
  assert.equal(m.runner.isRunning('org.k.app-1'), true, 'a listed one is kept');
  assert.ok(back.log.calls.some((c) => c.method === 'stop' && c.params.instanceId === 'org.k.stray-1'), 'an instance the kernel did not start is stopped, never adopted');
  assert.ok(back.log.calls.some((c) => c.method === 'forceKill' && c.params.instanceId === 'org.k.app-3'), 'the queued kill is sent');
  assert.equal(instances.has('org.k.app-3'), false);
});

test('[remote] a listed instance with another token nonce is not the kernel\'s (D89): it exits', async () => {
  const key = providerKey();
  const { hub } = enrolledHub(key);
  const instances = new Map();
  const mock = connect(hub, key, { instances });
  const m = hub.get(MOCK_RUNTIME).module;
  await m.runner.spawn('org.k.app-1', 'org.k.app', 0, { id: 'org.k.app' }, token(1));
  const exits = [];
  m.runner.onExit('org.k.app-1', (c) => exits.push(c));
  mock.conn.close();
  instances.get('org.k.app-1').tokenNonce = 'other';
  connect(hub, key, { instances });
  await tick();
  assert.deepEqual(exits, [null]);
});

test('[remote] kernel restart: a new hub on the same state adopts the mirrored instances before the provider is back; no double start', async () => {
  const key = providerKey();
  const first = enrolledHub(key);
  const instances = new Map();
  connect(first.hub, key, { instances });
  const m1 = first.hub.get(MOCK_RUNTIME).module;
  await m1.runner.spawn('org.k.app-1', 'org.k.app', 0, { id: 'org.k.app' }, token(1));
  assert.equal(statSync(join(first.dir, MOCK_RUNTIME, 'instances.json')).mode & 0o777, 0o600);

  // The kernel restarts: same directory, provider not connected yet.
  const reg = new RuntimeRegistry();
  const hub2 = new RemoteRuntimeHub({ dir: first.dir, register: (m) => reg.register(m), log: () => {} });
  const m2 = reg.get(MOCK_RUNTIME);
  assert.ok(m2, 'registered at boot from the enrollment');
  assert.equal(m2.health({}).status, 'unavailable');
  const survivors = await m2.adoption.list();
  assert.deepEqual(survivors.map((s) => [s.instanceId, s.tokenNonce, s.port]), [['org.k.app-1', 'n-1', 0]], 'never null: the mirror is the record');
  assert.deepEqual(m2.adoption.adopt('org.k.app-1'), { pid: null });
  assert.equal(m2.runner.isRunning('org.k.app-1'), true);
  // The provider reconnects with the same instance: kept, nothing started again.
  const back = connect(hub2, key, { instances });
  await tick();
  assert.equal(m2.runner.isRunning('org.k.app-1'), true);
  assert.equal(back.log.calls.filter((c) => c.method === 'spawn').length, 0, 'no double start');
  assert.equal(instances.size, 1);
});

test('[remote] calls: lifecycle hooks are forwarded as data (onActivityCreate answers its result); stop ends the instance quietly', async () => {
  const key = providerKey();
  const { hub } = enrolledHub(key);
  const instances = new Map();
  const mock = connect(hub, key, { instances });
  const m = hub.get(MOCK_RUNTIME).module;
  await m.runner.spawn('org.k.app-1', 'org.k.app', 0, { id: 'org.k.app' }, { ...token(1), env: { A: '1' } });
  const spawn = mock.log.calls.find((c) => c.method === 'spawn').params;
  assert.equal(spawn.instanceToken.token, 'tok-1');
  assert.equal(spawn.env.A, '1');
  assert.equal(spawn.manifest.id, 'org.k.app', 'the manifest as plain data (the provider reads its opaque entry reference)');
  assert.ok(!('port' in spawn) && !('appDir' in spawn), 'no port and no host path');
  const r = await m.runner.callOptionalLifecycle('org.k.app-1', 'onActivityCreate', { activityId: 'org.k.app-1#a1' });
  assert.deepEqual(r, { title: 'window of org.k.app-1#a1' });
  await m.runner.callLifecycle('org.k.app-1', 'onStart');
  assert.equal(await m.runner.callOptionalLifecycle('org.k.nope', 'onActivityCreate', {}), null, 'a failed optional hook is null, never a throw');
  const exits = [];
  m.runner.onExit('org.k.app-1', (c) => exits.push(c));
  await m.runner.kill('org.k.app-1');
  await tick();
  assert.deepEqual(exits, [], 'an intended stop is no exit report (the provider\'s own exit frame is ignored)');
  assert.ok(mock.log.calls.some((c) => c.method === 'stop'));
  assert.equal(m.runner.isRunning('org.k.app-1'), false);
});

test('[remote] an exit the provider reports (the instance ended on its own) reaches onExit once', async () => {
  const key = providerKey();
  const { hub } = enrolledHub(key);
  const mock = connect(hub, key);
  const m = hub.get(MOCK_RUNTIME).module;
  await m.runner.spawn('org.k.app-1', 'org.k.app', 0, { id: 'org.k.app' }, token(1));
  const exits = [];
  m.runner.onExit('org.k.app-1', (c) => exits.push(c));
  mock.exit('org.k.app-1', 3);
  mock.conn.send(JSON.stringify({ op: 'exit', instanceId: 'org.k.app-1', code: 3 }));
  assert.deepEqual(exits, [3]);
  assert.equal(m.runner.isRunning('org.k.app-1'), false);
});

test('[remote] namespace: an app outside the provider\'s namespace is refused before any call', async () => {
  const key = providerKey();
  const { hub } = enrolledHub(key);
  const mock = connect(hub, key);
  const m = hub.get(MOCK_RUNTIME).module;
  await assert.rejects(m.runner.spawn('com.other.app-1', 'com.other.app', 0, { id: 'com.other.app' }, token(1)), (e) => e.code === 'namespace');
  assert.equal(mock.log.calls.length, 0);
});

test('[remote] a newer connection replaces the older; an unanswered call times out', async () => {
  const key = providerKey();
  const { hub } = enrolledHub(key, { callTimeoutMs: 30 });
  const a = connect(hub, key);
  const b = connect(hub, key);
  assert.deepEqual(a.log.errors, ['replaced']);
  assert.equal(a.conn.closed, true);
  assert.equal(hub.get(MOCK_RUNTIME).connected, true);
  assert.equal(b.log.ready, true);
  // A provider that never answers: the call fails with `timeout`.
  const { kernel, provider } = connectionPair();
  provider.onMessage((t) => {
    const m = JSON.parse(t);
    if (m.op === 'challenge') provider.send(JSON.stringify({ op: 'auth', sig: key.sign(`aura-ari-remote-v1\nmockremote\n${m.nonce}`) }));
    if (m.op === 'ready') provider.send(JSON.stringify({ op: 'state', instances: [], health: { status: 'ok', checks: [] } }));
  });
  hub.accept(kernel, codes('x'));
  provider.send(JSON.stringify({ op: 'hello', v: 1, runtime: MOCK_RUNTIME, namespace: 'org', key: key.key,
    descriptor: { title: 't', description: 'd', version: '0.1.0' }, capabilities: { isolation: 'none', identity: 'none', readOnlyBinds: false } }));
  const m = hub.get(MOCK_RUNTIME).module;
  await assert.rejects(m.runner.spawn('org.k.app-1', 'org.k.app', 0, { id: 'org.k.app' }, token(1)), (e) => e.code === 'timeout');
  assert.equal(m.runner.isRunning('org.k.app-1'), false, 'a failed start is not mirrored');
});

test('[remote] wire: malformed frames are refused; the first frame after ready must be state; pids and paths never pass', () => {
  assert.equal(parseProviderMessage('not json'), null);
  assert.equal(parseProviderMessage(JSON.stringify({ op: 'hello', v: 1, runtime: 'Bad', namespace: 'x', key: 'AA==', descriptor: {}, capabilities: {} })), null);
  assert.equal(parseProviderMessage(JSON.stringify({ op: 'state', instances: [{ instanceId: 'a', appId: 'b', ref: 'r' }], health: { status: 'ok', checks: [] } })), null, 'no nonce, no instance');
  const s = parseProviderMessage(JSON.stringify({ op: 'state', instances: [{ instanceId: 'a', appId: 'b', ref: 'r', tokenNonce: 'n', pid: 42, hostPath: '/x' }], health: { status: 'ok', checks: [] } }));
  assert.deepEqual(s.instances[0], { instanceId: 'a', appId: 'b', ref: 'r', tokenNonce: 'n' }, 'unknown fields are dropped');
  assert.equal(verifySignature('AAAA', 'm', 'AAAA'), false);

  const key = providerKey();
  const { hub } = enrolledHub(key);
  const { kernel, provider } = connectionPair();
  const errors = [];
  provider.onMessage((t) => {
    const m = JSON.parse(t);
    if (m.op === 'challenge') provider.send(JSON.stringify({ op: 'auth', sig: key.sign(`aura-ari-remote-v1\nmockremote\n${m.nonce}`) }));
    if (m.op === 'ready') provider.send(JSON.stringify({ op: 'health', health: { status: 'ok', checks: [] } }));
    if (m.op === 'error') errors.push(m.code);
  });
  hub.accept(kernel, codes('x'));
  provider.send(JSON.stringify({ op: 'hello', v: 1, runtime: MOCK_RUNTIME, namespace: 'org', key: key.key,
    descriptor: { title: 't', description: 'd', version: '0.1.0' }, capabilities: { isolation: 'none', identity: 'none', readOnlyBinds: false } }));
  assert.deepEqual(errors, ['bad-request']);
  assert.equal(hub.get(MOCK_RUNTIME).connected, false);
});
