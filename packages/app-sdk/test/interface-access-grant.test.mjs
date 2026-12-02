// D113 (owner 2026-12-02 SMG): the provider side of an `access: grant`
// interface. Q13 mandatory relay claim: `grantedRelayServes` answers a granted
// call (claim with `g`), an owner-level call, the app's own instances, the
// container itself and the kernel only; `grantedCallerOf` names the consumer
// and, on a chain, the original caller. F8: `onBehalfOfHeaders` forwards the
// inbound note, inside a request context only.
// @security-test inv.interface-relay-mandatory
// @security-test inv.interface-delegation-chain
//
//   node tools/run-tests.mjs --only=app-sdk
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createShellRelay, grantedCallerOf, grantedRelayServes } from '../dist/shell-peer.js';
import { relayKey, signRelayClaim } from '../dist/relayClaim.js';
import { onBehalfOfHeaders, withRelayContext } from '../dist/relay-context.js';

const TOKEN = 'lifecycle-token-of-this-start';
const OWN = 'io.example.gw';
const INSTANCE = `${OWN}-1`;
const PATH = '/mcp/agg';

function relay(peer = 'shell') {
  return createShellRelay({
    peerKind: async () => peer,
    lifecycleToken: () => TOKEN,
    instanceId: () => INSTANCE,
    mode: () => undefined,
  });
}
const sign = (claim) => signRelayClaim(relayKey(TOKEN), { i: INSTANCE, m: 'POST', p: PATH, ...claim });
const G = { p: `interface.use:${OWN}/agg`, a: 'io.example.client', ci: 'io.example.client-1', ins: 'i1', pins: 'i2', op: 'tools/call:search', n: 'n-1' };

async function serves(header, peer) {
  const r = await relay(peer)({ peer: '10.0.0.9', header, method: 'POST', path: PATH });
  return grantedRelayServes(r, OWN);
}

test('a granted call (claim with g) is served, and names its caller', async () => {
  const header = sign({ c: 'instance:io.example.client-1', u: 'default', g: G });
  assert.equal(await serves(header), true);
  const r = await relay()({ peer: '10.0.0.9', header, method: 'POST', path: PATH });
  assert.deepEqual(grantedCallerOf(r.claim), {
    consumer: 'io.example.client', consumerInstance: 'io.example.client-1', permission: G.p, operation: 'tools/call:search',
  });
});

test('a chain names the original caller (o, oi)', async () => {
  const header = sign({ c: 'instance:io.example.client-1', g: { ...G, o: 'io.example.origin', oi: 'io.example.origin-1' } });
  const r = await relay()({ peer: '10.0.0.9', header, method: 'POST', path: PATH });
  assert.deepEqual(grantedCallerOf(r.claim)?.onBehalfOf, { app: 'io.example.origin', instance: 'io.example.origin-1' });
});

test('refused: no claim, an invalid one, another app without a grant, a direct call on the app network', async () => {
  assert.equal(await serves(undefined), false, 'missing relay claim');
  assert.equal(await serves('agr1.e30.AAAA'), false, 'invalid claim');
  assert.equal(await serves(sign({ c: 'instance:io.example.other-1' })), false, 'another app, no grant');
  assert.equal(await serves(sign({ c: 'api-key' })), false);
  assert.equal(await serves(sign({ c: 'anonymous' })), false);
  assert.equal(await serves(sign({ c: 'instance:io.example.gwx-1' })), false, 'a look-alike app id');
  assert.equal(await serves(sign({ c: 'instance:io.example.client-1', g: G }), null), false, 'not from the shell');
  // A claim for another path or instance is no claim.
  const other = signRelayClaim(relayKey(TOKEN), { i: INSTANCE, m: 'POST', p: '/elsewhere', c: 'instance:io.example.client-1', g: G });
  assert.equal(await serves(other), false);
});

test('served: owner-level callers, the shell itself, own instances, the container, the kernel', async () => {
  for (const c of ['user', 'operator', 'system', 'owner-through:com.aura.settings', `instance:${INSTANCE}`, `instance:${OWN}-2`]) {
    assert.equal(await serves(sign({ c })), true, c);
  }
  assert.equal(await serves(undefined, 'self'), true, 'the container itself');
  const kernel = await relay()({ peer: '10.0.0.9', header: null, method: 'POST', path: PATH, lifecycle: TOKEN });
  assert.equal(grantedRelayServes(kernel, OWN), true, 'the kernel lifecycle call');
});

test('warn mode never serves a missing claim on a grant interface', async () => {
  const warn = createShellRelay({ peerKind: async () => 'shell', lifecycleToken: () => TOKEN, instanceId: () => INSTANCE, mode: () => 'warn' });
  const r = await warn({ peer: '10.0.0.9', header: null, method: 'POST', path: PATH });
  assert.equal(r.ok, true, 'warn serves ordinary routes');
  assert.equal(grantedRelayServes(r, OWN), false, 'but never a grant interface');
});

test('onBehalfOfHeaders: the inbound note inside a request context only', async () => {
  const n = sign({ c: 'instance:io.example.client-1', g: G });
  assert.deepEqual(onBehalfOfHeaders(), {});
  await withRelayContext(new Request('http://gw/mcp/agg', { method: 'POST', headers: { 'x-aura-relay': n } }), async () => {
    assert.deepEqual(onBehalfOfHeaders(), { 'x-aura-relay': n });
  });
  await withRelayContext(new Request('http://gw/mcp/agg', { method: 'POST' }), async () => {
    assert.deepEqual(onBehalfOfHeaders(), {}, 'no note: the call is the app\'s own');
  });
});
