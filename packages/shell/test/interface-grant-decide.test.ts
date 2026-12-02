// D112 WP2: the proxy-upstream exception (decide.ts (a)) and the one resolver
// (lib/access/interfaceGrants.ts `interfaceGrantCheck`), through the real
// route manifest and access gate. A grant reaches exactly one protected
// interface's address, by the consumer's own instance token, and nothing else.
// @security-test inv.consumes-declaration-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AccessPrincipal, GrantRecord } from '@aura/core';
import { accessGate } from '../src/lib/access/enforce.ts';
import { interfaceGrantCheck, recheckInterfaceGrant, type InterfaceGrantDeps } from '../src/lib/access/interfaceGrants.ts';
import { ROUTE_ACCESS_MANIFEST } from '../src/lib/access/routeManifest.ts';
import type { AccessVia } from '../src/lib/access/types.ts';
import { ADDRESS, CONSUMER, PERMISSION, SHELL, ctx, gateDeps, instancePrincipal, world, type World } from './interface-grant-fixtures.ts';

const PROXY = '/api/proxy/[id]/[...path]';
const proxyCtx = (id: string, rest: string, method = 'POST', search = '') =>
  ctx(`/api/proxy/${id}/${rest}${search}`, PROXY, { id, path: rest }, method);

async function gate(w: World, principal: AccessPrincipal, c: ReturnType<typeof ctx>, via: AccessVia = 'instance-token') {
  return accessGate(c, gateDeps(w, { principal, via }), ROUTE_ACCESS_MANIFEST);
}

const consumer = () => instancePrincipal(CONSUMER, `${CONSUMER}-1`);

test('without a grant: 403 on the protected MCP (today\'s behaviour, the regression guard)', async () => {
  const w = world();
  const r = await gate(w, consumer(), proxyCtx(SHELL, 'api/mcp/shell'));
  assert.equal(r.refused?.status, 403);
  assert.equal(r.identity?.grant, undefined);
});

test('with a grant and its own token: allowed on the exact address, the grant on locals.access', async () => {
  const w = world();
  w.grant();
  for (const method of ['POST', 'GET', 'DELETE']) {
    const r = await gate(w, consumer(), proxyCtx(SHELL, 'api/mcp/shell', method));
    assert.equal(r.refused, null, method);
    const g = r.identity?.grant;
    assert.ok(g, method);
    assert.equal(g.permission, PERMISSION);
    assert.equal(g.consumerInstanceId, `${CONSUMER}-1`);
    assert.equal(g.providerInstallationId, 'inst-p1');
    assert.equal(g.consumerInstallationId, 'inst-c1');
    assert.deepEqual([...g.tools], ['focus_window', 'list_windows'], 'never-delegable tools are not effective');
    assert.equal(g.address, ADDRESS);
  }
  // By the provider's exact instance id too.
  assert.equal((await gate(w, consumer(), proxyCtx(`${SHELL}-1`, 'api/mcp/shell'))).refused, null);
});

test('with a grant: every other path, a query, other methods, a prefix and the lifecycle path stay refused', async () => {
  const w = world();
  w.grant();
  for (const [rest, search, method] of [
    ['api/mcp/shell/x', '', 'POST'], ['api/mcp', '', 'POST'], ['api/mcp/shell', '?x=1', 'POST'], ['api/other', '', 'GET'],
    ['', '', 'GET'], ['api/lifecycle/stop', '', 'POST'], ['api/mcp/shell', '', 'PUT'], ['api/mcp/shell', '', 'PATCH'], ['api/mcp/shell', '', 'OPTIONS'],
  ] as const) {
    const r = await gate(w, consumer(), proxyCtx(SHELL, rest, method, search));
    assert.equal(r.refused?.status, 403, `${method} ${rest}${search}`);
  }
});

test('with a grant: never for a sidecar token, a network caller, a gateway call, an App Host session or another credential', async () => {
  const w = world();
  w.grant();
  const c = () => proxyCtx(SHELL, 'api/mcp/shell');
  assert.ok((await gate(w, instancePrincipal(CONSUMER, `${CONSUMER}-1`, { sidecar: 'electron' }), c())).refused, 'sidecar');
  assert.ok((await gate(w, { kind: 'anonymous', verification: 'unverified' }, c(), 'none')).refused, 'network address, no token');
  assert.ok((await gate(w, consumer(), c(), 'gateway')).refused, 'gateway');
  assert.ok((await gate(w, consumer(), c(), 'app-host')).refused, 'app host');
  assert.ok((await gate(w, consumer(), c(), 'relay-delegation')).refused, 'a delegated principal');
  assert.ok((await gate(w, instancePrincipal('com.other.app', 'com.other.app-1'), c())).refused, 'another app\'s token');
  assert.ok((await gate(w, { kind: 'apiKey', keyId: 'k', name: 'k', scopes: [], verification: 'verified' } as AccessPrincipal, c(), 'api-key')).refused, 'api key');
});

test('the resolver, state by state: expired, revoked, undeclared, reinstalled, switch off, not delegable, session host, users', async () => {
  const w = world();
  const check = (p: AccessPrincipal = consumer(), provider = SHELL, path = ADDRESS, via: AccessVia = 'instance-token') =>
    interfaceGrantCheck(p, via, provider, path, w.grantDeps);
  assert.deepEqual(await check(), { ref: null, state: 'none' }, 'missing grant');
  w.grant();
  assert.ok((await check()).ref);
  // Expiry: enforced on read, with the injected clock.
  w.grant({ expiresAt: w.state.now + 1 } as Partial<GrantRecord>);
  assert.ok((await check()).ref);
  w.state.now += 2;
  assert.deepEqual(await check(), { ref: null, state: 'expired' });
  w.grant();
  // Revoked.
  w.records.clear();
  assert.deepEqual(await check(), { ref: null, state: 'none' });
  w.grant();
  // Switch off (P5): suspended, kept; on again: counts again.
  w.state.enabled = false;
  assert.deepEqual(await check(), { ref: null, state: 'suspended' });
  w.state.enabled = true;
  assert.ok((await check()).ref);
  // The consumer reinstalled (same id, new installation).
  w.installations[CONSUMER] = 'inst-c2';
  assert.deepEqual(await check(), { ref: null, state: 'consumer-changed' });
  w.installations[CONSUMER] = 'inst-c1';
  // The provider reinstalled.
  w.installations[SHELL] = 'inst-p2';
  assert.deepEqual(await check(), { ref: null, state: 'provider-changed' });
  w.installations[SHELL] = 'inst-p1';
  // Undeclared: the consumer's manifest dropped its consumes[] entry.
  const consumes = w.manifests[CONSUMER]!['consumes'];
  w.manifests[CONSUMER]!['consumes'] = [];
  assert.deepEqual(await check(), { ref: null, state: 'undeclared' });
  w.manifests[CONSUMER]!['consumes'] = consumes;
  // Every approved tool became never-delegable.
  w.grant({ tools: ['stop_process'] } as Partial<GrantRecord>);
  assert.deepEqual(await check(), { ref: null, state: 'no-tools' });
  w.grant();
  // The provider stops offering it for delegation.
  const provides = w.manifests[SHELL]!['provides'];
  w.manifests[SHELL]!['provides'] = [{ name: 'shell', kind: 'http/mcp', address: ADDRESS }];
  assert.deepEqual(await check(), { ref: null, state: 'not-delegable' });
  w.manifests[SHELL]!['provides'] = provides;
  // A user copy of the provider shadowing the system one.
  w.scopes[SHELL] = 'user';
  assert.deepEqual(await check(), { ref: null, state: 'not-applicable' });
  w.scopes[SHELL] = 'system';
  // The Terminal (a session host): owner 2026-12-02 decision B (D113): its MCP is grantable only as `access: grant`.
  w.grant({ permission: 'interface.use:com.aura.terminal/terminal', interface: { provider: 'com.aura.terminal', name: 'terminal', kind: 'http/mcp', providerInstallationId: 'inst-t1' } } as Partial<GrantRecord>);
  assert.deepEqual(await check(consumer(), 'com.aura.terminal', '/mcp/terminal'), { ref: null, state: 'not-delegable' }, 'an open entry: not grantable');
  w.manifests['com.aura.terminal']!['provides'] = [{ name: 'terminal', kind: 'http/mcp', address: '/mcp/terminal', access: 'grant' }];
  assert.equal((await check(consumer(), 'com.aura.terminal', '/mcp/terminal')).ref?.provider, 'com.aura.terminal', 'access: grant (decision B)');
  assert.deepEqual(await check(consumer(), 'com.aura.terminal', '/api/sessions'), { ref: null, state: 'not-applicable' }, 'never its other routes');
  w.scopes['com.aura.terminal'] = 'user';
  assert.deepEqual(await check(consumer(), 'com.aura.terminal', '/mcp/terminal'), { ref: null, state: 'not-applicable' }, 'never a user copy');
  w.scopes['com.aura.terminal'] = 'system';
  // Another via, a sidecar, an owner agent as consumer, no user.
  assert.equal((await check(consumer(), SHELL, ADDRESS, 'gateway')).ref, null);
  assert.equal((await check(instancePrincipal(CONSUMER, `${CONSUMER}-1`, { sidecar: 's' }))).ref, null);
  assert.equal((await check(instancePrincipal('com.aura.terminal', 'com.aura.terminal-1'))).ref, null);
  assert.equal((await check(instancePrincipal(CONSUMER, `${CONSUMER}-1`, { userId: undefined }))).ref, null);
  // A second user's instance of the consumer doesn't see the owner's grant (D82).
  assert.deepEqual(await check(instancePrincipal(CONSUMER, `${CONSUMER}-2`, { userId: 'member1' })), { ref: null, state: 'none' });
  // An instance id that isn't running as that app.
  assert.deepEqual(await check(instancePrincipal(CONSUMER, 'com.other.app-1')), { ref: null, state: 'none' });
  // A store that can't be read fails closed.
  const broken: InterfaceGrantDeps = { ...w.grantDeps, grants: { get: async () => { throw new Error('down'); } } };
  assert.deepEqual(await interfaceGrantCheck(consumer(), 'instance-token', SHELL, ADDRESS, broken), { ref: null, state: 'unavailable' });
  assert.deepEqual(await interfaceGrantCheck(consumer(), 'instance-token', SHELL, ADDRESS, { ...w.grantDeps, mgr: null }), { ref: null, state: 'unavailable' });
});

test('recheck: a revoke, an expiry, the switch or a re-approval with other tools ends what rode on the grant', async () => {
  const w = world();
  w.grant();
  const ref = (await interfaceGrantCheck(consumer(), 'instance-token', SHELL, ADDRESS, w.grantDeps)).ref!;
  assert.ok(await recheckInterfaceGrant(ref, w.grantDeps));
  w.grant({ tools: ['focus_window'] } as Partial<GrantRecord>);
  assert.equal(await recheckInterfaceGrant(ref, w.grantDeps), null, 'narrowed by a new approval');
  w.grant();
  w.grant({ approval: 'ap-2' } as Partial<GrantRecord>);
  assert.equal(await recheckInterfaceGrant(ref, w.grantDeps), null, 'renewed: a new approval is a new grant');
  w.grant();
  w.state.enabled = false;
  assert.equal(await recheckInterfaceGrant(ref, w.grantDeps), null);
  w.state.enabled = true;
  delete w.instances[`${CONSUMER}-1`];
  assert.equal(await recheckInterfaceGrant(ref, w.grantDeps), null, 'the consumer instance is gone');
});

test('a WS upgrade never carries an interface grant (surface ws-proxy, decided by the surface gate)', async () => {
  const w = world();
  w.grant();
  const { createDecide } = await import('../src/lib/access/decide.ts');
  const decideFn = createDecide(gateDeps(w, { principal: consumer(), via: 'instance-token' }));
  const rule = ROUTE_ACCESS_MANIFEST.routes['/api/proxy/[id]/[...path]']!.methods!.POST!;
  const base = {
    principal: consumer(), resource: { target: 'proxy-upstream' as const, appId: SHELL, path: ADDRESS },
    transport: 'http' as const, auth: { fresh: false, via: 'instance-token' as const }, strict: true,
    accessProfile: 'open' as const, systemMode: 'normal' as const, deployment: 'private' as const,
  };
  const api = await decideFn({ ...base, action: { surface: 'api', subject: 'x' as never, method: 'POST', variant: null, rule } });
  assert.equal(api.reason, 'interface-grant');
  const ws = await decideFn({ ...base, action: { surface: 'websocket', subject: 'ws-proxy' as never, method: 'UPGRADE', variant: null, rule } });
  assert.equal(ws.outcome, 'deny');
  const host = await decideFn({ ...base, action: { surface: 'host-router', subject: 'x' as never, method: 'POST', variant: null, rule } });
  assert.equal(host.outcome, 'deny');
  // Without the dependency no grant counts (fail closed).
  const bare = createDecide({ authorizer: w.authorizer });
  assert.equal((await bare({ ...base, action: { surface: 'api', subject: 'x' as never, method: 'POST', variant: null, rule } })).outcome, 'deny');
});

test('report mode never hands the proxy a grant (it would have none to filter by)', async () => {
  const w = world();
  w.grant();
  const deps = { ...gateDeps(w, { principal: consumer(), via: 'instance-token' }), mode: () => 'report' };
  const r = await accessGate(proxyCtx(SHELL, 'api/mcp/shell'), deps, ROUTE_ACCESS_MANIFEST);
  assert.equal(r.identity?.grant, undefined);
});

// ── consumes ["*"] (owner 2026-12-02): declaration, never authorization ─────
// The gate's answer for a wildcard consumer equals its answer for the same app
// declaring the exact entries: "*" changes only the declaration precondition.

const TERM = 'com.aura.terminal';
const termGrant = { permission: 'interface.use:com.aura.terminal/terminal', interface: { provider: TERM, name: 'terminal', kind: 'http/mcp', providerInstallationId: 'inst-t1' } } as Partial<GrantRecord>;
const PROBES: Array<[string, string, string]> = [
  [SHELL, 'api/mcp/shell', 'POST'], [SHELL, 'api/mcp/shell/x', 'POST'], [SHELL, 'api/other', 'GET'], [SHELL, 'api/lifecycle/stop', 'POST'],
  [TERM, 'mcp/terminal', 'POST'], [TERM, 'api/sessions', 'GET'], [TERM, 'api/sessions/input', 'POST'], [TERM, 'pty', 'GET'], [TERM, '', 'GET'],
  ['com.aura.console', 'mcp/logs', 'POST'],
];
async function answers(w: World) {
  const out: Record<string, number | null> = {};
  for (const [id, rest, method] of PROBES) out[`${method} ${id}/${rest}`] = (await gate(w, consumer(), proxyCtx(id, rest, method))).refused?.status ?? null;
  return out;
}
function wildcardWorld(): World {
  const w = world();
  w.manifests['com.aura.terminal']!['provides'] = [{ name: 'terminal', kind: 'http/mcp', address: '/mcp/terminal', access: 'grant' }];
  w.manifests[CONSUMER]!['consumes'] = ['*'];
  return w;
}

test('consumes ["*"] without a grant: every protected call refused, exactly as a selective consumer without one', async () => {
  const wild = wildcardWorld();
  const sel = wildcardWorld();
  sel.manifests[CONSUMER]!['consumes'] = [{ name: 'shell', kind: 'http/mcp', appId: SHELL }, { name: 'terminal', kind: 'http/mcp', appId: TERM }];
  const a = await answers(wild);
  assert.deepEqual(a, await answers(sel));
  for (const k of ['POST com.aura.aurashelld/api/mcp/shell', 'POST com.aura.terminal/mcp/terminal', 'GET com.aura.terminal/api/sessions', 'GET com.aura.terminal/pty']) {
    assert.equal(a[k], 403, k);
  }
  assert.deepEqual(await interfaceGrantCheck(consumer(), 'instance-token', SHELL, ADDRESS, wild.grantDeps), { ref: null, state: 'none' });
});

test('consumes ["*"]: a grant for one provider authorizes only that provider\'s exact address and tools, never another', async () => {
  const w = wildcardWorld();
  w.grant();
  const a = await answers(w);
  assert.equal(a['POST com.aura.aurashelld/api/mcp/shell'], null, 'the granted address');
  const g = (await gate(w, consumer(), proxyCtx(SHELL, 'api/mcp/shell'))).identity?.grant;
  assert.deepEqual([...(g?.tools ?? [])], ['focus_window', 'list_windows'], 'the approved tools minus delegation.never (stop_process)');
  for (const [k, v] of Object.entries(a)) if (k !== 'POST com.aura.aurashelld/api/mcp/shell') assert.notEqual(v, null, `${k}: no grant for it`);
  // The same with the selective declaration (compatibility: identical answers).
  const sel = wildcardWorld();
  sel.manifests[CONSUMER]!['consumes'] = [{ name: 'shell', kind: 'http/mcp', appId: SHELL }];
  sel.grant();
  assert.deepEqual(a, await answers(sel));
});

test('consumes ["*"]: expired and revoked grants are refused; dropping "*" suspends them', async () => {
  const w = wildcardWorld();
  const check = () => interfaceGrantCheck(consumer(), 'instance-token', SHELL, ADDRESS, w.grantDeps);
  w.grant({ expiresAt: w.state.now + 1 } as Partial<GrantRecord>);
  assert.ok((await check()).ref);
  w.state.now += 2;
  assert.deepEqual(await check(), { ref: null, state: 'expired' });
  assert.equal((await gate(w, consumer(), proxyCtx(SHELL, 'api/mcp/shell'))).refused?.status, 403);
  w.grant();
  w.records.clear();
  assert.deepEqual(await check(), { ref: null, state: 'none' }, 'revoked');
  w.grant();
  w.manifests[CONSUMER]!['consumes'] = [];
  assert.deepEqual(await check(), { ref: null, state: 'undeclared' });
});

test('consumes ["*"]: the Terminal keeps its protections: only its access: grant MCP with a grant, never sessions, PTY or a user copy', async () => {
  const w = wildcardWorld();
  w.grant(termGrant);
  const check = (path: string) => interfaceGrantCheck(consumer(), 'instance-token', TERM, path, w.grantDeps);
  assert.equal((await check('/mcp/terminal')).ref?.provider, TERM);
  assert.deepEqual(await check('/api/sessions'), { ref: null, state: 'not-applicable' });
  for (const [rest, method] of [['api/sessions', 'GET'], ['api/sessions/input', 'POST'], ['pty', 'GET'], ['', 'GET']] as const) {
    assert.equal((await gate(w, consumer(), proxyCtx(TERM, rest, method))).refused?.status, 403, `${method} ${rest}`);
  }
  w.scopes[TERM] = 'user';
  assert.deepEqual(await check('/mcp/terminal'), { ref: null, state: 'not-applicable' }, 'never a user copy');
  w.scopes[TERM] = 'system';
  // Without access: grant on the Terminal's entry, "*" makes nothing grantable.
  w.manifests[TERM]!['provides'] = [{ name: 'terminal', kind: 'http/mcp', address: '/mcp/terminal' }];
  assert.deepEqual(await check('/mcp/terminal'), { ref: null, state: 'not-delegable' });
});
