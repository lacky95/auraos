// H4 stopgap: the Terminal's server answers only the shell and its own
// container. Every legitimate path (the shell's proxy, its App Host, the
// Terminal's own tools on loopback) keeps working; another container on
// aura-net is refused, on HTTP (MCP, session API) and on the PTY upgrade.
// D89 B4: a call from the shell's address carries the shell's relay claim;
// strict (the default since 5-main) refuses one without it, warn serves it.
// Stream T (D69): the claim must name this instance's user (AURA_SESSION_USER).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

process.env.OS_API_BASE = 'http://10.9.9.2:3000';
process.env.APP_INSTANCE_ID = 'com.aura.terminal-7';
process.env.AURA_LIFECYCLE_TOKEN = 'test-lifecycle-token';
process.env.AURA_RELAY_STRICT = 'warn';
process.env.AURA_SESSION_USER = 'owner-1';
const { onRequest } = await import('../src/middleware.ts');
const { relayKey, signRelayClaim, RELAY_CLAIM_HEADER } = await import('@aura/app-sdk/relay-claim');

const ctx = (clientAddress, path = '/mcp/terminal', headers = {}, method = 'GET') => ({
  clientAddress, url: new URL(`http://t${path}`), request: new Request(`http://t${path}`, { method, headers }),
});
const next = async () => new Response('ok');
const claim = (path, { method = 'GET', instance = 'com.aura.terminal-7', token = 'test-lifecycle-token', u = 'owner-1', c = 'user' } = {}) =>
  ({ [RELAY_CLAIM_HEADER]: signRelayClaim(relayKey(token), { i: instance, m: method, p: path, ...(u ? { u } : {}), c }) });

test('HTTP: the shell and loopback pass, another container is refused 403', async () => {
  assert.equal(await (await onRequest(ctx('10.9.9.2'), next)).text(), 'ok', 'the shell (proxy, App Host), warn mode');
  assert.equal(await (await onRequest(ctx('127.0.0.1', '/api/pty-ready'), next)).text(), 'ok', 'the Terminal itself');
  const other = await onRequest(ctx('10.9.9.7', '/api/sessions/input'), next);
  assert.equal(other.status, 403);
  assert.equal((await other.json()).error, 'shell-only');
  const forged = await onRequest(ctx('10.9.9.7', '/mcp/terminal', claim('/mcp/terminal')), next);
  assert.equal(forged.status, 403, 'a claim never makes another address the shell');
  const none = await onRequest({ get clientAddress() { throw new Error('no adapter'); }, url: new URL('http://t/mcp'), request: new Request('http://t/mcp') }, next);
  assert.equal(none.status, 403);
});

test('D89 B4 strict: the shell\'s address needs a valid relay claim for this instance, call and start', async () => {
  process.env.AURA_RELAY_STRICT = 'strict';
  try {
    assert.equal((await onRequest(ctx('10.9.9.2', '/mcp/terminal'), next)).status, 403, 'no claim');
    assert.equal(await (await onRequest(ctx('10.9.9.2', '/mcp/terminal?x=1', claim('/mcp/terminal?x=1', { method: 'POST' }), 'POST'), next)).text(), 'ok', 'a valid claim');
    assert.equal((await onRequest(ctx('10.9.9.2', '/api/sessions/input', claim('/mcp/terminal')), next)).status, 403, 'another path');
    assert.equal((await onRequest(ctx('10.9.9.2', '/mcp/terminal', claim('/mcp/terminal', { method: 'POST' })), next)).status, 403, 'another method');
    assert.equal((await onRequest(ctx('10.9.9.2', '/mcp/terminal', claim('/mcp/terminal', { instance: 'com.aura.terminal-8' })), next)).status, 403, 'another instance');
    assert.equal((await onRequest(ctx('10.9.9.2', '/mcp/terminal', claim('/mcp/terminal', { token: 'an-earlier-start' })), next)).status, 403, 'another start');
    assert.equal(await (await onRequest(ctx('127.0.0.1', '/api/pty-ready'), next)).text(), 'ok', 'the Terminal itself needs none');
  } finally {
    process.env.AURA_RELAY_STRICT = 'warn';
  }
});

test('D89 B4: unset AURA_RELAY_STRICT is strict; the kernel\'s lifecycle call passes on its lifecycle token', async () => {
  delete process.env.AURA_RELAY_STRICT;
  try {
    assert.equal((await onRequest(ctx('10.9.9.2', '/mcp/terminal'), next)).status, 403, 'no claim: refused');
    const kernel = ctx('10.9.9.2', '/api/lifecycle/onStart', { 'x-aura-lifecycle': 'test-lifecycle-token' }, 'POST');
    assert.equal(await (await onRequest(kernel, next)).text(), 'ok', 'the runner\'s lifecycle call');
    const wrong = ctx('10.9.9.2', '/api/lifecycle/onStart', { 'x-aura-lifecycle': 'not-it' }, 'POST');
    assert.equal((await onRequest(wrong, next)).status, 403);
    assert.equal((await onRequest(ctx('10.9.9.7', '/api/lifecycle/onStart', { 'x-aura-lifecycle': 'test-lifecycle-token' }, 'POST'), next)).status, 403,
      'the token never makes another address the shell');
  } finally {
    process.env.AURA_RELAY_STRICT = 'warn';
  }
});

test('D69: this instance serves only its user: a claim for another user, or naming none, is refused even from the shell', async () => {
  process.env.AURA_RELAY_STRICT = 'strict';
  try {
    assert.equal(await (await onRequest(ctx('10.9.9.2', '/api/sessions', claim('/api/sessions')), next)).text(), 'ok', 'its user');
    assert.equal((await onRequest(ctx('10.9.9.2', '/api/sessions', claim('/api/sessions', { u: 'member-2' })), next)).status, 403, 'another user');
    assert.equal((await onRequest(ctx('10.9.9.2', '/api/sessions', claim('/api/sessions', { u: null, c: 'api-key' })), next)).status, 403, 'nobody named');
    assert.equal(await (await onRequest(ctx('10.9.9.2', '/api/sessions', claim('/api/sessions', { u: null, c: 'system' })), next)).text(), 'ok', 'the shell\'s own call');
  } finally {
    process.env.AURA_RELAY_STRICT = 'warn';
  }
});

test('PTY: both upgrade paths (production server.mjs, dev astro.config.mjs) check the relay before the upgrade', () => {
  for (const f of ['../server.mjs', '../astro.config.mjs']) {
    const src = readFileSync(new URL(f, import.meta.url), 'utf8');
    const check = src.indexOf('await shellRelayed(req)');
    const upgrade = src.search(/handleUpgrade\(req, socket, head/);
    assert.ok(check > 0 && upgrade > check, `${f}: shellRelayed before handleUpgrade`);
    assert.ok(src.includes('checkShellRelay({'), `${f}: shellRelayed uses app-sdk checkShellRelay`);
    assert.ok(src.includes('relayServesSessionUser(await checkShellRelay({'), `${f}: for this instance's user only (D69)`);
  }
});

test('D115: the fs executor and the session attestation answer only the shell\'s own call (c: system)', async () => {
  process.env.AURA_RELAY_STRICT = 'strict';
  try {
    for (const path of ['/api/sessions/fs?id=s1', '/api/sessions/attest']) {
      const p = path;
      const own = await onRequest(ctx('10.9.9.2', p, claim(p, { method: 'POST', u: null, c: 'system' }), 'POST'), next);
      assert.equal(await own.text(), 'ok', `${p}: the shell's own call`);
      for (const c of ['user', 'instance:com.example.a-1', 'owner-through:com.example.a']) {
        const relayed = await onRequest(ctx('10.9.9.2', p, claim(p, { method: 'POST', c }), 'POST'), next);
        assert.equal(relayed.status, 403, `${p}: a call the shell relayed for ${c} (its proxy, an App Host)`);
      }
      const self = await onRequest(ctx('127.0.0.1', p, {}, 'POST'), next);
      assert.equal(self.status, 403, `${p}: not even the Terminal's own container`);
    }
    const input = await onRequest(ctx('10.9.9.2', '/api/sessions/input', claim('/api/sessions/input', { method: 'POST' }), 'POST'), next);
    assert.equal(await input.text(), 'ok', 'other routes keep their rule');
  } finally { process.env.AURA_RELAY_STRICT = 'warn'; }
});

test('D115 review F1: path variants the router maps to fs/attest (trailing slash, %-encoded, //, case) are refused for a relayed call; the handlers re-check locals', async () => {
  const { shellGateRefusal, SHELL_ITSELF, routedPath } = await import('../src/shell-gate.ts');
  process.env.AURA_RELAY_STRICT = 'strict';
  try {
    for (const p of ['/api/sessions/fs/?id=s1', '/api/sessions/f%73?id=s1', '/api/sessions/%66s', '//api/sessions//fs', '/api/sessions/FS',
      '/api/sessions/attest/', '/api/sessions/att%65st', '/api/sessions/%zz']) {
      const relayed = await onRequest({ ...ctx('10.9.9.2', p, claim(p, { method: 'POST', c: 'user' }), 'POST'), locals: {} }, next);
      assert.equal(relayed.status, 403, `${p}: refused for a relayed call`);
    }
    const p = '/api/sessions/fs?id=s1';
    const locals = {};
    const own = await onRequest({ ...ctx('10.9.9.2', p, claim(p, { method: 'POST', u: null, c: 'system' }), 'POST'), locals }, next);
    assert.equal(await own.text(), 'ok');
    assert.equal(locals[SHELL_ITSELF], true, 'the middleware records the shell\'s own call');
    const userLocals = {};
    await onRequest({ ...ctx('10.9.9.2', '/api/sessions/input', claim('/api/sessions/input', { method: 'POST' }), 'POST'), locals: userLocals }, next);
    assert.equal(userLocals[SHELL_ITSELF], false);
  } finally { process.env.AURA_RELAY_STRICT = 'warn'; }
  assert.equal(shellGateRefusal({}, '/api/sessions/fs').status, 403, 'a handler reached without the middleware\'s verdict refuses');
  assert.equal(shellGateRefusal(undefined, '/api/sessions/fs').status, 403);
  assert.equal(shellGateRefusal({ [SHELL_ITSELF]: 'true' }, '/api/sessions/fs').status, 403, 'only a boolean true');
  assert.equal(shellGateRefusal({ [SHELL_ITSELF]: true }, '/api/sessions/fs'), null);
  assert.equal(routedPath('/api/sessions/f%73/'), '/api/sessions/fs');
  for (const f of ['../src/pages/api/sessions/fs.ts', '../src/pages/api/sessions/attest.ts']) {
    const src = readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.match(src, /const refused = shellGateRefusal\(locals, /, `${f}: refuses in the handler`);
  }
});
