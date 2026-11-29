// D112: osClient.interfaces.request / grantStatus, the SDK side of per-app
// interface grants (shell lib/interfaceGrants.ts answers). Same shape and
// waiting as credentials.request; the result is never a token.
//
//   node tools/run-tests.mjs --only=app-sdk
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { InterfacesApi } from '../dist/interfaces.js';
import { OsError } from '../dist/errors.js';

const KEYS = ['OS_API_BASE', 'AURA_OS_URL', 'AURA_INSTANCE_TOKEN'];
let saved, realFetch, calls, answers;
beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  process.env.OS_API_BASE = 'http://os:3000';
  process.env.AURA_INSTANCE_TOKEN = 'consumer-token';
  realFetch = globalThis.fetch;
  calls = [];
  answers = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body ? JSON.parse(init.body) : undefined });
    const next = answers.shift();
    if (!next) throw new Error(`unexpected fetch ${url}`);
    return new Response(JSON.stringify(next.body), { status: next.status ?? 200, headers: { 'content-type': 'application/json' } });
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

const api = () => new InterfacesApi({});
const ID = 'apr_0123456789abcdefghijkl';

test('request: ask, wait for the owner, collect the approved subset and expiry', async () => {
  answers.push(
    { status: 201, body: { id: ID, state: 'pending' } },
    { body: { id: ID, action: 'interface.grant', level: 'fresh', state: 'pending', expiresAt: Date.now() + 60_000 } },
    { body: { id: ID, action: 'interface.grant', level: 'fresh', state: 'approved', expiresAt: Date.now() + 60_000 } },
    { body: { ok: true, tools: ['focus_window', 'start_app'], expiresAt: 1_900_000_000_000 } },
  );
  const r = await api().request({ appId: 'com.aura.aurashelld', name: 'shell', tools: ['start_app', 'focus_window', 'close_window'], purpose: 'Drive the desktop' }, { pollMs: 1 });
  assert.deepEqual(r, { ok: true, tools: ['focus_window', 'start_app'], expiresAt: 1_900_000_000_000 });
  assert.equal(calls[0].url, 'http://os:3000/api/interfaces/grants/requests');
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(calls[0].body, { appId: 'com.aura.aurashelld', name: 'shell', tools: ['start_app', 'focus_window', 'close_window'], purpose: 'Drive the desktop' });
  assert.equal(calls[0].headers.Authorization, 'Bearer consumer-token');
  assert.equal(calls[1].url, `http://os:3000/api/approvals/${ID}`);
  assert.equal(calls[3].url, `http://os:3000/api/interfaces/grants/requests/${ID}`);
  assert.deepEqual(calls[3].body, { appId: 'com.aura.aurashelld', name: 'shell' });
  assert.ok(!JSON.stringify(r).includes('token'), 'never a token in the result');
});

test('request: no tools named asks for all; a Never grant is expiresAt null; a 202 approvalId works too', async () => {
  answers.push(
    { status: 202, body: { needsApproval: true, approvalId: ID } },
    { body: { id: ID, state: 'consumed', expiresAt: Date.now() + 60_000 } },
    { body: { ok: true, tools: ['snapshot'], expiresAt: null } },
  );
  const r = await api().request({ appId: 'com.aura.aurashelld', name: 'shell' }, { pollMs: 1 });
  assert.deepEqual(r, { ok: true, tools: ['snapshot'], expiresAt: null });
  assert.deepEqual(calls[0].body, { appId: 'com.aura.aurashelld', name: 'shell' });
});

test('request: every "no" resolves, with the approval id and the owner\'s feedback', async () => {
  answers.push(
    { status: 201, body: { id: ID } },
    { body: { id: ID, state: 'denied', feedback: 'not today', expiresAt: Date.now() + 60_000 } },
  );
  assert.deepEqual(await api().request({ appId: 'com.aura.aurashelld', name: 'shell' }, { pollMs: 1 }),
    { ok: false, outcome: 'denied', approvalId: ID, feedback: 'not today' });
  answers.push({ status: 403, body: { error: 'blocked' } });
  assert.deepEqual(await api().request({ appId: 'com.aura.aurashelld', name: 'shell' }), { ok: false, outcome: 'blocked' });
  answers.push({ status: 429, body: { error: 'busy' } });
  assert.deepEqual(await api().request({ appId: 'com.aura.aurashelld', name: 'shell' }), { ok: false, outcome: 'busy' });
});

test('request: a refusal is an OsError with the kernel\'s code (undeclared, unknown tool)', async () => {
  answers.push({ status: 403, body: { error: 'interface-undeclared', message: 'declare it in consumes[]', reason: 'interface-undeclared' } });
  await assert.rejects(api().request({ appId: 'com.aura.aurashelld', name: 'shell' }),
    (e) => e instanceof OsError && e.status === 403 && e.code === 'interface-undeclared');
  answers.push({ status: 400, body: { error: 'unknown-tool', message: 'stop_process is never delegable' } });
  await assert.rejects(api().request({ appId: 'com.aura.aurashelld', name: 'shell', tools: ['stop_process'] }),
    (e) => e instanceof OsError && e.code === 'unknown-tool');
});

test('request and grantStatus refuse a malformed reference before any call', async () => {
  for (const [appId, name] of [['Com.Bad', 'shell'], ['com.aura.aurashelld', 'Shell'], ['com.aura.aurashelld', '../x'], ['x', 'shell']]) {
    await assert.rejects(api().request({ appId, name }), (e) => e instanceof OsError && e.code === 'invalid-interface');
    await assert.rejects(api().grantStatus({ appId, name }), (e) => e instanceof OsError && e.code === 'invalid-interface');
  }
  assert.equal(calls.length, 0);
});

test('grantStatus: the kernel\'s state, tools only while active', async () => {
  answers.push({ body: { state: 'active', tools: ['focus_window'], expiresAt: 1_900_000_000_000 } });
  assert.deepEqual(await api().grantStatus({ appId: 'com.aura.aurashelld', name: 'shell' }), { state: 'active', tools: ['focus_window'], expiresAt: 1_900_000_000_000 });
  assert.equal(calls[0].url, 'http://os:3000/api/interfaces/grants?provider=com.aura.aurashelld&name=shell');
  assert.equal(calls[0].headers.Authorization, 'Bearer consumer-token');
  answers.push({ body: { state: 'suspended', tools: ['focus_window'], expiresAt: null, reason: 'interface grants are off' } });
  assert.deepEqual(await api().grantStatus({ appId: 'com.aura.aurashelld', name: 'shell' }), { state: 'suspended', tools: [], expiresAt: null, reason: 'interface grants are off' });
  answers.push({ body: { state: 'none', tools: [] } });
  assert.deepEqual(await api().grantStatus({ appId: 'com.aura.aurashelld', name: 'shell' }), { state: 'none', tools: [] });
  answers.push({ status: 401, body: { error: 'invalid-credential' } });
  await assert.rejects(api().grantStatus({ appId: 'com.aura.aurashelld', name: 'shell' }), (e) => e instanceof OsError && e.status === 401);
});
