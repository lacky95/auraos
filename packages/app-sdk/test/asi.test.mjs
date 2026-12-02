// osClient.asi (ADR 0043): ticket through the gateway, AuraChannel to the
// Shell, stable refusal codes, and never hanging (no bridge, no answering
// Shell).
//
//   pnpm --filter @aura/app-sdk test
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { AsiApi, AsiError } from '../dist/asi.js';
import { OsError } from '../dist/errors.js';

const SHELL = 'https://desk.test';
const DESCRIBE = {
  interface: 'asi', version: 2, provider: { id: 'aura-native.linux-system', version: '0.2.0', title: 'Linux System Connector' },
  target: { id: 'os-1', kind: 'os-instance', label: 'h' }, modules: ['os'], operations: { 'os.info': 'available' },
};
const INFO = {
  target: { id: 'os-1', kind: 'os-instance', label: 'h' }, prettyName: 'Fedora Linux 45', kernelName: 'Linux', kernelRelease: '7.2',
  hostname: 'h', chassis: 'vm', architecture: 'x86_64', osId: 'fedora', osVersion: '45', hardwareVendor: 'QEMU', hardwareModel: 'Q35', uptimeSeconds: 9,
};

let realFetch;
let calls;
let posted;
let listeners;
let shellWin;

/** A page on an App Host; `shell(msg)` answers what the page posts to the Shell (or nothing). */
function page({ shell } = {}) {
  posted = [];
  listeners = new Set();
  shellWin = {
    postMessage(msg, origin) {
      posted.push({ msg, origin });
      const reply = shell?.(msg);
      if (reply) queueMicrotask(() => { for (const fn of [...listeners]) fn({ origin: SHELL, source: shellWin, data: reply }); });
    },
  };
  globalThis.window = {
    location: { origin: 'https://monitor.app.test' },
    AuraRuntimeBootstrap: { channelVersion: 1, gatewayBase: '/_aura/os/', appOrigin: 'https://monitor.app.test', shellOrigin: SHELL, appId: 'com.ex.monitor', instanceId: 'com.ex.monitor-1' },
    top: shellWin,
    addEventListener: (t, fn) => { if (t === 'message') listeners.add(fn); },
    removeEventListener: (t, fn) => { if (t === 'message') listeners.delete(fn); },
  };
}
function serve(handler) {
  calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET' });
    const [status, body] = handler(String(url));
    return new Response(JSON.stringify(body), { status });
  };
}
const answer = (value) => (msg) => ({ type: 'aura.asi.result', requestId: msg.requestId, ok: true, value });

beforeEach(() => { realFetch = globalThis.fetch; });
afterEach(() => { globalThis.fetch = realFetch; delete globalThis.window; });

test('outside an App Host page: describe resolves unavailable, osInfo rejects provider-unavailable; nothing is sent', async () => {
  serve(() => [500, {}]);
  assert.deepEqual(await new AsiApi().describe(), { available: false, code: 'provider-unavailable' });
  await assert.rejects(new AsiApi().osInfo(), (e) => e instanceof AsiError && e instanceof OsError && e.code === 'provider-unavailable');
  assert.equal(calls.length, 0);
});

test('describe: ticket through the gateway for exactly this operation, then the Shell answers', async () => {
  page({ shell: answer(DESCRIBE) });
  serve(() => [201, { ticket: 'dt1.x', operation: 'describe' }]);
  const d = await new AsiApi().describe();
  assert.equal(d.available, true);
  assert.deepEqual(d.modules, ['os']);
  assert.deepEqual(d.operations, { 'os.info': 'available' });
  assert.equal(calls[0].url, '/_aura/os/api/os/asi/ticket/describe');
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(posted[0].msg, { type: 'aura.asi.request', requestId: posted[0].msg.requestId, operation: 'describe', params: {}, ticket: 'dt1.x' });
  assert.equal(posted[0].origin, SHELL, 'only to the Shell\'s exact origin');
});

test('osInfo: the host facts, ASI 2 fields included', async () => {
  page({ shell: answer(INFO) });
  serve(() => [201, { ticket: 'dt1.y' }]);
  assert.deepEqual(await new AsiApi().osInfo(), INFO);
  assert.equal(calls[0].url, '/_aura/os/api/os/asi/ticket/os.info');
});

test('without asi.os.read: permission-denied (edge or kernel), and the Shell is never asked', async () => {
  page({ shell: answer(INFO) });
  serve(() => [403, { error: 'gateway-denied' }]);
  assert.deepEqual(await new AsiApi().describe(), { available: false, code: 'permission-denied' });
  await assert.rejects(new AsiApi().osInfo(), (e) => e.code === 'permission-denied' && e.asiCategory === 'permission-denied');
  assert.equal(posted.length, 0);
});

test('a Shell refusal keeps its code; the category comes from the contract', async () => {
  page({ shell: (m) => ({ type: 'aura.asi.result', requestId: m.requestId, ok: false, refusal: { code: 'backend-unavailable', category: 'x', message: 'no hostnamed' } }) });
  serve(() => [201, { ticket: 'dt1.z' }]);
  await assert.rejects(new AsiApi().osInfo(), (e) => e.code === 'backend-unavailable' && e.asiCategory === 'unavailable');
});

test('a Shell that never answers (older Shell): unavailable after the timeout, no hang', async () => {
  page({});
  serve(() => [201, { ticket: 'dt1.t' }]);
  const t0 = Date.now();
  assert.deepEqual(await new AsiApi().describe({ timeoutMs: 50 }), { available: false, code: 'provider-unavailable' });
  await assert.rejects(new AsiApi().osInfo({ timeoutMs: 50 }), (e) => e.code === 'provider-unavailable');
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(listeners.size, 0, 'the listener is removed');
});

test('answers from anyone but the Shell, or for another request, are ignored', async () => {
  page({});
  serve(() => [201, { ticket: 'dt1.f' }]);
  const p = new AsiApi().osInfo({ timeoutMs: 100 });
  await new Promise((r) => setTimeout(r, 10));
  const id = posted[0].msg.requestId;
  for (const fn of [...listeners]) {
    fn({ origin: 'https://evil.test', source: shellWin, data: { type: 'aura.asi.result', requestId: id, ok: true, value: INFO } });
    fn({ origin: SHELL, source: {}, data: { type: 'aura.asi.result', requestId: id, ok: true, value: INFO } });
    fn({ origin: SHELL, source: shellWin, data: { type: 'aura.asi.result', requestId: 'other', ok: true, value: INFO } });
  }
  await assert.rejects(p, (e) => e.code === 'provider-unavailable');
});

test('a ticket request that never answers: one deadline for the whole call, the fetch is aborted, no hang', async () => {
  page({ shell: answer(INFO) });
  let aborted = 0;
  globalThis.fetch = (_url, init = {}) => new Promise((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => { aborted++; reject(init.signal.reason ?? new Error('aborted')); });
  });
  const t0 = Date.now();
  assert.deepEqual(await new AsiApi().describe({ timeoutMs: 80 }), { available: false, code: 'provider-unavailable' });
  await assert.rejects(new AsiApi().osInfo({ timeoutMs: 80 }), (e) => e.code === 'provider-unavailable');
  assert.ok(Date.now() - t0 < 2000, 'bounded by the deadline');
  assert.equal(aborted, 2, 'each hanging ticket fetch was aborted');
  assert.equal(posted.length, 0, 'the Shell is never asked without a ticket');
});

test('a slow ticket leaves the Shell only the rest of the deadline', async () => {
  page({});
  globalThis.fetch = async () => {
    await new Promise((r) => setTimeout(r, 60));
    return new Response(JSON.stringify({ ticket: 'dt1.s' }), { status: 201 });
  };
  const t0 = Date.now();
  assert.deepEqual(await new AsiApi().describe({ timeoutMs: 120 }), { available: false, code: 'provider-unavailable' });
  const took = Date.now() - t0;
  assert.ok(took < 400, `one deadline, not ticket + full Shell timeout (${took} ms)`);
  assert.equal(posted.length, 1);
});

test('404: unsupported-operation only when the ticket route says so; any other 404 is an AuraOS without ASI', async () => {
  page({ shell: answer(INFO) });
  serve(() => [404, { error: 'unsupported-operation' }]);
  assert.deepEqual(await new AsiApi().describe(), { available: false, code: 'unsupported-operation' });
  serve(() => [404, { error: 'not-found' }]);
  assert.deepEqual(await new AsiApi().describe(), { available: false, code: 'provider-unavailable' });
  serve(() => [404, 'Not Found']);
  await assert.rejects(new AsiApi().osInfo(), (e) => e.code === 'provider-unavailable');
  assert.equal(posted.length, 0);
});
