// A mock remote ARI provider (ADR 0053 of the native host; runtimes/remote):
// it speaks the remote wire (protocol.ts) to the kernel's RemoteRuntimeHub over
// an in-memory connection pair, with an Ed25519 key, and runs its instances in
// memory (no processes, no host paths, opaque refs). The conformance kit runs
// the kernel's remote module against it (ari-conformance.test.mjs), and
// remote-runtime.test.mjs drives enrollment, disconnects and reconciliation.
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { signedMessage } from '../../dist/index.js';
import { RemoteRuntimeHub } from '../../dist/runtimes/remote/index.js';

export const MOCK_RUNTIME = 'mockremote';
export const MOCK_NAMESPACE = 'org';

/** A connection pair: what one side sends, the other receives (synchronously unless `async`). */
export function connectionPair({ async = false } = {}) {
  const side = () => ({ listeners: [], closers: [], closed: false });
  const a = side(), b = side();
  const deliver = (to, text) => {
    if (to.closed) return;
    const run = () => { if (!to.closed) for (const l of [...to.listeners]) l(text); };
    if (async) queueMicrotask(run); else run();
  };
  const close = (x, y) => {
    for (const s of [x, y]) {
      if (s.closed) continue;
      s.closed = true;
      for (const c of s.closers) c();
    }
  };
  const end = (me, other) => ({
    send: (text) => { if (me.closed) throw new Error('closed'); deliver(other, text); },
    close: () => close(me, other),
    onMessage: (cb) => { me.listeners.push(cb); },
    onClose: (cb) => { me.closers.push(cb); },
    get closed() { return me.closed; },
  });
  return { kernel: end(a, b), provider: end(b, a) };
}

/** A key pair in the wire's form: raw public key base64 plus a signer. */
export function providerKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  return { key: raw.toString('base64'), sign: (msg) => sign(null, Buffer.from(msg, 'utf-8'), privateKey).toString('base64') };
}

/**
 * The mock provider (the kernel side must already be listening: it says hello at once): answers the handshake, keeps instances in memory and
 * answers calls. `opts.enrollCode` is sent when the kernel says it is not
 * enrolled. `state.instances` is what it reports on connect.
 */
export function mockRemoteProvider(conn, key, opts = {}) {
  const runtime = opts.runtime ?? MOCK_RUNTIME;
  const instances = opts.instances ?? new Map();   // instanceId → { appId, ref, tokenNonce, owner, env, hooks: [], started?: activity ids a window was started for }
  const log = { calls: [], errors: [], ready: false, features: null };
  let seq = 0;
  let gen = 0;
  /** Publishes a catalog snapshot (feature `catalog`), split into `parts` frames. */
  const publish = (entries, { parts = 1 } = {}) => {
    gen++;
    const size = Math.max(1, Math.ceil(entries.length / parts));
    for (let p = 0; p < parts; p++) {
      send({ op: 'catalog', gen, part: p, last: p === parts - 1, entries: entries.slice(p * size, (p + 1) * size) });
    }
  };
  const send = (m) => conn.send(JSON.stringify(m));
  const health = opts.health ?? { status: 'ok', checks: [{ id: 'mock', ok: true }] };
  const survivors = () => [...instances].map(([instanceId, i]) => ({
    instanceId, appId: i.appId, ref: i.ref, tokenNonce: i.tokenNonce, ...(i.owner ? { owner: i.owner } : {}),
  }));
  const exit = (instanceId, code) => { if (instances.delete(instanceId)) send({ op: 'exit', instanceId, code }); };
  const methods = {
    spawn: (p) => {
      if (!p.instanceToken?.token) throw Object.assign(new Error('no token'), { code: 'bad-request' });
      if (p.manifest?.id !== p.appId) throw Object.assign(new Error('manifest mismatch'), { code: 'bad-request' });
      instances.set(p.instanceId, { appId: p.appId, ref: `urn:mockremote:${++seq}`, tokenNonce: p.instanceToken.nonce, owner: p.owner,
        env: { ...(p.env ?? {}), AURA_INSTANCE_TOKEN: p.instanceToken.token }, hooks: [] });
      return { pid: null };
    },
    lifecycle: (p) => {
      const i = instances.get(p.instanceId);
      if (!i) throw Object.assign(new Error(`no instance ${p.instanceId}`), { code: 'not-found' });
      i.hooks.push(p.hook);
      if (p.hook !== 'onActivityCreate') return {};
      // The reference behaviour: one window started per activity, none for an
      // activity that presents a window the instance already has.
      if (p.body?.presents === 'existing-window') return {};
      (i.started ??= []).push(p.body?.activityId);
      return { title: `window of ${p.body?.activityId}` };
    },
    stop: (p) => { exit(p.instanceId, 0); return null; },
    forceKill: (p) => { const had = instances.has(p.instanceId); exit(p.instanceId, 137); return { killed: had }; },
    removeAllOf: (p) => { for (const [id, i] of [...instances]) if (i.appId === p.appId) exit(id, 137); return null; },
  };
  conn.onMessage((text) => {
    const m = JSON.parse(text);
    if (m.op === 'challenge') {
      send({ op: 'auth', sig: key.sign(signedMessage(runtime, m.nonce)), ...(!m.enrolled && opts.enrollCode ? { enrollCode: opts.enrollCode } : {}) });
    } else if (m.op === 'ready') {
      log.ready = true;
      log.features = m.features ?? null;
      send({ op: 'state', instances: survivors(), health });
      // A provider with a catalog publishes it only to a kernel that lists the feature.
      if (opts.catalog && (m.features ?? []).includes('catalog')) publish(opts.catalog);
    } else if (m.op === 'error') {
      log.errors.push(m.code);
    } else if (m.op === 'call') {
      log.calls.push({ method: m.method, params: m.params });
      try {
        if (!methods[m.method]) throw Object.assign(new Error(`unsupported ${m.method}`), { code: 'unsupported' });
        send({ op: 'result', id: m.id, ok: true, value: methods[m.method](m.params) });
      } catch (err) {
        send({ op: 'result', id: m.id, ok: false, error: { code: err.code ?? 'failed', message: err.message } });
      }
    }
  });
  send({
    op: 'hello', v: 1, runtime, namespace: opts.namespace ?? MOCK_NAMESPACE, key: key.key,
    descriptor: { title: 'Mock remote', description: 'reference remote provider (tests only)', version: '0.1.0' },
    capabilities: { isolation: 'remote', identity: 'none', readOnlyBinds: true },
  });
  return { instances, log, exit, conn, publish };
}

/** A hub in a fresh directory with `key` enrolled for the mock runtime (no operator code needed). */
export function enrolledHub(key, { dir = mkdtempSync(join(tmpdir(), 'aura-remote-')), register = () => {}, callTimeoutMs, catalog, catalogGraceMs } = {}) {
  mkdirSync(join(dir, MOCK_RUNTIME), { recursive: true });
  writeFileSync(join(dir, MOCK_RUNTIME, 'provider.json'), JSON.stringify({
    runtime: MOCK_RUNTIME, key: key.key, namespace: MOCK_NAMESPACE, enrolledAt: 'now',
    descriptor: { title: 'Mock remote', description: 'reference remote provider (tests only)', version: '0.1.0' },
    capabilities: { isolation: 'remote', identity: 'none', readOnlyBinds: true },
  }), { mode: 0o600 });
  const hub = new RemoteRuntimeHub({
    dir, register, log: () => {}, ...(callTimeoutMs ? { callTimeoutMs } : {}), ...(catalog ? { catalog } : {}), ...(catalogGraceMs ? { catalogGraceMs } : {}),
  });
  return { hub, dir };
}

const NO_CODES = { claimOperatorCode: async () => false };

/** The kernel's remote module for the mock runtime, connected (synchronously) to a fresh mock provider. */
export function connectedRemoteModule() {
  const key = providerKey();
  const { hub } = enrolledHub(key);
  const { kernel, provider } = connectionPair();
  hub.accept(kernel, NO_CODES);
  const mock = mockRemoteProvider(provider, key);
  const m = hub.get(MOCK_RUNTIME).module;
  m._mock = mock;
  m._workloadEnv = (id) => ({ ...(mock.instances.get(id)?.env ?? {}) });
  return m;
}
