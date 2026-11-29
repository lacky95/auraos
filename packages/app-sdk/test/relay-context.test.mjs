// D112 (P2): a provider echoes the shell's relay note on its onward OS calls,
// inside withRelayContext only, to the shell only, and never into a page bundle.
//
//   node tools/run-tests.mjs --only=app-sdk
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { osAuthHeaders } from '../dist/os-auth.js';
import { currentRelayNote, relayCallerKey, relayNoteOf, withRelayContext } from '../dist/relay-context.js';

const KEYS = ['OS_API_BASE', 'AURA_OS_URL', 'AURA_INSTANCE_TOKEN'];
let saved;
beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  process.env.OS_API_BASE = 'http://os:3000';
  process.env.AURA_INSTANCE_TOKEN = 'provider-token';
});
afterEach(() => {
  delete globalThis.window;
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const note = (payload) => `agr1.${b64(payload)}.${Buffer.from('mac-bytes').toString('base64url')}`;
const req = (value) => new Request('http://provider/api/mcp/shell', { method: 'POST', headers: value === undefined ? {} : { 'x-aura-relay': value } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('inside a context the bearer goes with the inbound note; outside, the bearer alone', async () => {
  const n = note({ v: 1, i: 'p-1', c: 'instance:c-1', g: { a: 'com.example.c', ci: 'c-1' } });
  assert.deepEqual(osAuthHeaders('http://os:3000/api/apps'), { Authorization: 'Bearer provider-token' });
  await withRelayContext(req(n), async () => {
    await sleep(1);
    assert.equal(currentRelayNote(), n);
    assert.deepEqual(osAuthHeaders('http://os:3000/api/os/ui/command'), { Authorization: 'Bearer provider-token', 'x-aura-relay': n });
    assert.deepEqual(osAuthHeaders('/api/apps'), { Authorization: 'Bearer provider-token', 'x-aura-relay': n });
  });
  assert.equal(currentRelayNote(), undefined);
  assert.deepEqual(osAuthHeaders('http://os:3000/api/apps'), { Authorization: 'Bearer provider-token' });
});

test('the note goes nowhere the bearer does not: a proxied path, another origin, a page, no token', async () => {
  const n = note({ v: 1, i: 'p-1', c: 'user' });
  await withRelayContext(req(n), () => {
    assert.deepEqual(osAuthHeaders('http://os:3000/api/proxy/com.example.x/mcp'), {});
    assert.deepEqual(osAuthHeaders('https://evil.example/api/apps'), {});
    delete process.env.AURA_INSTANCE_TOKEN;
    assert.deepEqual(osAuthHeaders('http://os:3000/api/apps'), {});
    process.env.AURA_INSTANCE_TOKEN = 'provider-token';
    globalThis.window = { location: { origin: 'https://desk.test' }, addEventListener() {}, removeEventListener() {} };
    assert.deepEqual(osAuthHeaders('/api/apps', { token: 'x' }), {});
  });
});

test('overlapping contexts never see each other; a request without a note clears an outer one', async () => {
  const a = note({ v: 1, i: 'p-1', c: 'instance:a-1', g: { a: 'com.example.a', ci: 'a-1' } });
  const b = note({ v: 1, i: 'p-1', c: 'instance:b-1', g: { a: 'com.example.b', ci: 'b-1' } });
  const seen = [];
  const run = (value, tag, wait) => withRelayContext(req(value), async () => {
    await sleep(wait);
    seen.push([tag, osAuthHeaders('http://os:3000/api/apps')['x-aura-relay'] ?? null]);
    await sleep(wait);
    seen.push([tag, currentRelayNote() ?? null]);
  });
  await Promise.all([run(a, 'a', 5), run(b, 'b', 2), run(undefined, 'none', 3)]);
  for (const [tag, v] of seen) assert.equal(v, tag === 'a' ? a : tag === 'b' ? b : null, tag);
  await withRelayContext(req(a), () => withRelayContext(req(undefined), () => {
    assert.equal(osAuthHeaders('http://os:3000/api/apps')['x-aura-relay'], undefined, 'an inner request without a note sends none');
  }));
});

test('only a well-formed note is echoed (no header injection, no other values)', () => {
  for (const bad of ['', 'Bearer x', 'agr1.', 'agr1.a.b.c', 'agw1.abc.def', `agr1.${'a'.repeat(9000)}.b`, 'agr1.a b.c']) {
    assert.equal(relayNoteOf(req(bad)), undefined, bad);
  }
  assert.equal(relayNoteOf(req(' agr1.abc.def ')), 'agr1.abc.def');
});

test('relayCallerKey keys state per caller and consumer instance, never authorizes', async () => {
  assert.equal(relayCallerKey(), 'none');
  await withRelayContext(req(note({ v: 1, c: 'instance:c-1', u: 'default', g: { a: 'com.example.c', ci: 'c-1' } })), () => {
    assert.equal(relayCallerKey(), 'instance:c-1|default|com.example.c|c-1');
  });
  await withRelayContext(req(note({ v: 1, c: 'user', u: 'default' })), () => assert.equal(relayCallerKey(), 'user|default||'));
  await withRelayContext(req('agr1.bm90LWpzb24.bWFj'), () => assert.equal(relayCallerKey(), 'invalid'));
});

test('a page bundle never loads node:async_hooks: the package root does not reach relay-context', () => {
  const dist = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
  const seen = new Set();
  const walk = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = readFileSync(file, 'utf-8');
    assert.ok(!/node:async_hooks|['"]async_hooks['"]/.test(text), `${file} imports async_hooks`);
    for (const m of text.matchAll(/(?:import|export)\s[^'"]*?from\s+['"](\.[^'"]+)['"]|import\(\s*['"](\.[^'"]+)['"]\s*\)/g)) {
      const next = join(dirname(file), m[1] ?? m[2]);
      if (existsSync(next)) walk(next);
    }
  };
  walk(join(dist, 'index.js'));
  assert.ok(!seen.has(join(dist, 'relay-context.js')), 'index.js reaches relay-context.js');
  assert.ok(seen.has(join(dist, 'os-auth.js')));
});
