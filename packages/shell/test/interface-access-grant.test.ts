// D113 (owner 2026-12-02 "Simple MCP Gateway" and "SMG track 2"): any app can
// mark an interface `access: grant`; the Terminal's and the Console's MCP are
// grantable (decision B); a forwarder gets the intersection of both grants
// (F8); the relay claim is mandatory (Q13); a grant holder's runtime
// interfaces are `grant`. Dedicated regression tests for every refusal, and a
// golden for ordinary `open` interfaces (exactly as before). The real route
// manifest, access gate, relay claims and principal resolver.
// @security-test inv.interface-access-grant
// @security-test inv.interface-relay-mandatory
// @security-test inv.interface-delegation-chain
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { RELAY_CLAIM_HEADER, signRelayClaim, type AccessPrincipal, type GrantRecord } from '@aura/core';
import { accessGate } from '../src/lib/access/enforce.ts';
import { resolvePrincipal, type PrincipalDeps } from '../src/lib/access/identify.ts';
import {
  grantInterfaceAt, holdsInterfaceGrant, interfaceGrantCheck, isGrantInterface, openInterfaceAt, protectedApps, protectedProvider,
  providerQualifies, recheckInterfaceGrant,
} from '../src/lib/access/interfaceGrants.ts';
import { checkMcpRequest, McpSessionTable } from '../src/lib/access/mcpDelegation.ts';
import { relayClaimFor, relayGrantNoteFor, type RelaySigner } from '../src/lib/access/relay.ts';
import { ROUTE_ACCESS_MANIFEST } from '../src/lib/access/routeManifest.ts';
import type { AccessVia, InterfaceGrantRef } from '../src/lib/access/types.ts';
import { CONSUMER, SHELL, ctx, gateDeps, instancePrincipal, world, type World } from './interface-grant-fixtures.ts';

const GW = 'io.ex.gw';
const GW_1 = `${GW}-1`;
const AGG = '/mcp/agg';
const CFG = '/mcp/cfg';
const GW_PERMISSION = `interface.use:${GW}/agg`;
const TERM = 'com.aura.terminal';
const CONSOLE = 'com.aura.console';
const PROXY = '/api/proxy/[id]/[...path]';

/** The fixture world plus a user-scope gateway app: `agg` (access: grant), `cfg` (open), and the shipped Terminal/Console MCPs. */
function withGateway(): World {
  const w = world();
  w.manifests[GW] = {
    id: GW,
    provides: [{ name: 'agg', kind: 'http/mcp', address: AGG, access: 'grant' }, { name: 'cfg', kind: 'http/mcp', address: CFG }],
    consumes: [{ name: 'shell', kind: 'http/mcp', appId: SHELL }],
  };
  w.scopes[GW] = 'user';
  w.installations[GW] = 'inst-g1';
  w.instances[GW_1] = { appId: GW, instanceId: GW_1, owner: 'default', sandbox: 'container' };
  // As shipped (D113): the Terminal's and the Console's MCP are access: grant; their other routes are not interfaces to grant.
  w.manifests[TERM] = {
    id: TERM,
    provides: [
      { name: 'terminal', kind: 'http/mcp', address: '/mcp/terminal', access: 'grant' },
      { name: 'sessions', kind: 'http/rest', address: '/api/sessions' },
    ],
    consumes: [],
  };
  w.manifests[CONSOLE] = { id: CONSOLE, provides: [{ name: 'logs', kind: 'http/mcp', address: '/mcp/logs', access: 'grant' }], consumes: [] };
  w.instances[`${CONSOLE}-1`] = { appId: CONSOLE, instanceId: `${CONSOLE}-1`, owner: 'default', sandbox: 'container' };
  w.instances[`${TERM}-2`] = { appId: TERM, instanceId: `${TERM}-2`, owner: 'member1', sandbox: 'container' };
  const consumes = w.manifests[CONSUMER]!['consumes'] as unknown[];
  w.manifests[CONSUMER]!['consumes'] = [...consumes,
    { name: 'agg', kind: 'http/mcp', appId: GW }, { name: 'logs', kind: 'http/mcp', appId: CONSOLE }];
  return w;
}

const grantFor = (w: World, provider: string, name: string, providerInstallationId: string, tools: string[], subject = CONSUMER, over: Partial<GrantRecord> = {}) =>
  w.grant({
    permission: `interface.use:${provider}/${name}`,
    interface: { provider, name, kind: 'http/mcp', providerInstallationId },
    tools,
    ...over,
  } as unknown as Partial<GrantRecord>, subject);

const proxyCtx = (id: string, rest: string, method = 'POST') => ctx(`/api/proxy/${id}/${rest}`, PROXY, { id, path: rest.split('?')[0]! }, method);
const consumer = () => instancePrincipal(CONSUMER, `${CONSUMER}-1`);
async function status(w: World, principal: AccessPrincipal, c: ReturnType<typeof ctx>, via: AccessVia = 'instance-token') {
  // D69: the instance owners (a session host is its user's), as the live shell reads them.
  const deps = { ...gateDeps(w, { principal, via }), instanceOwner: (id: string) => w.instances[id]?.owner ?? null };
  const r = await accessGate(c, deps, ROUTE_ACCESS_MANIFEST);
  return { refused: r.refused?.status ?? null, grant: r.identity?.grant };
}

// ── 1. any app can protect an interface ────────────────────────────────────

test('classification: access: grant makes any app a protected provider and the entry grantable; delegation alone only on a trusted copy', () => {
  const w = withGateway();
  assert.equal(protectedProvider(GW, w.mgr), true);
  assert.equal(providerQualifies(GW, w.mgr), true);
  assert.equal(isGrantInterface({ name: 'agg', kind: 'http/mcp', address: AGG, access: 'grant' }, GW, w.mgr), true);
  assert.equal(isGrantInterface({ name: 'cfg', kind: 'http/mcp', address: CFG }, GW, w.mgr), false, 'open by default');
  assert.equal(isGrantInterface({ name: 'x', kind: 'http/mcp', address: '/x', delegation: { never: [] } }, GW, w.mgr), false, 'delegation on a user app: ignored, as before');
  assert.equal(isGrantInterface({ name: 'shell', kind: 'http/mcp', address: '/api/mcp/shell', delegation: { never: [] } }, SHELL, w.mgr), true, 'a trusted deputy: grant');
  assert.equal(isGrantInterface({ name: 'x', kind: 'http/rest', address: '/x', access: 'grant' }, GW, w.mgr), false, 'MCP only');
  assert.equal(protectedApps(w.mgr as never)!.has(GW), true, 'its windows are protected from delegated callers too');
  // Golden: an ordinary app (no grant interface) is untouched.
  assert.equal(protectedProvider(CONSUMER, w.mgr), false);
  assert.equal(providerQualifies(CONSUMER, w.mgr), false);
});

test('no grant: another app is refused on the grant address and every other path, except the exact address of an open interface', async () => {
  const w = withGateway();
  assert.equal((await status(w, consumer(), proxyCtx(GW, 'mcp/agg'))).refused, 403, 'no grant');
  assert.equal((await status(w, consumer(), proxyCtx(GW_1, 'mcp/agg'))).refused, 403, 'by instance id');
  for (const rest of ['files/x', 'api/state', '', 'mcp/cfg/x', 'mcp/cfgx', 'mcp/agg/x', 'MCP/cfg']) {
    assert.equal((await status(w, consumer(), proxyCtx(GW, rest, 'GET'))).refused, 403, `/${rest}`);
  }
  const open = await status(w, consumer(), proxyCtx(GW, 'mcp/cfg'));
  assert.equal(open.refused, null, 'the open interface keeps its exact address open');
  assert.equal(open.grant, undefined);
  assert.equal(openInterfaceAt(GW, CFG, w.mgr), true);
  assert.equal(openInterfaceAt(GW, AGG, w.mgr), false);
  // The owner agents, the Console and trusted deputies keep their whole upstream protected (no open exception).
  for (const id of [SHELL, TERM, CONSOLE]) assert.equal(openInterfaceAt(id, '/anything', w.mgr), false, id);
  // The owner and the provider's own instance still reach it all.
  assert.equal((await status(w, instancePrincipal(GW, GW_1), proxyCtx(GW, 'files/x', 'GET'))).refused, null, 'own instance');
});

test('with a grant: exactly the grant address, the granted tools; the MCP filter refuses an ungranted tool', async () => {
  const w = withGateway();
  grantFor(w, GW, 'agg', 'inst-g1', ['search']);
  const r = await status(w, consumer(), proxyCtx(GW, 'mcp/agg'));
  assert.equal(r.refused, null);
  assert.equal(r.grant?.provider, GW);
  assert.deepEqual([...(r.grant?.tools ?? [])], ['search']);
  assert.equal((await status(w, consumer(), proxyCtx(GW, 'files/x', 'GET'))).refused, 403, 'nothing else');
  assert.equal((await status(w, consumer(), proxyCtx(GW, 'mcp/agg', 'PUT'))).refused, 403);
  assert.equal((await status(w, instancePrincipal(CONSUMER, `${CONSUMER}-1`, { sidecar: 's' }), proxyCtx(GW, 'mcp/agg'))).refused, 403, 'a sidecar never');
  assert.equal((await status(w, instancePrincipal('com.other.app', 'com.other.app-1'), proxyCtx(GW, 'mcp/agg'))).refused, 403, 'another app never');
  const call = (name: string) => new Request('http://shell/api/proxy/io.ex.gw/mcp/agg', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } }),
  });
  const ok = await checkMcpRequest(call('search'), r.grant!, new McpSessionTable());
  assert.equal(ok.ok, true);
  const no = await checkMcpRequest(call('delete_everything'), r.grant!, new McpSessionTable());
  assert.equal(no.ok, false, 'tool not allowed');
  assert.equal(no.ok ? null : no.reason, 'tool-not-granted');
});

test('refusals: expired, revoked, switched off, consumer undeclared, provider reinstalled, protection dropped', async () => {
  const w = withGateway();
  const ok = async () => (await status(w, consumer(), proxyCtx(GW, 'mcp/agg'))).refused === null;
  grantFor(w, GW, 'agg', 'inst-g1', ['search'], CONSUMER, { expiresAt: w.state.now + 1 } as Partial<GrantRecord>);
  assert.equal(await ok(), true);
  w.state.now += 2;
  assert.equal(await ok(), false, 'expired');
  assert.equal((await interfaceGrantCheck(consumer(), 'instance-token', GW, AGG, w.grantDeps)).ref, null);
  assert.deepEqual(await interfaceGrantCheck(consumer(), 'instance-token', GW, AGG, w.grantDeps), { ref: null, state: 'expired' });
  grantFor(w, GW, 'agg', 'inst-g1', ['search']);
  assert.equal(await ok(), true);
  w.records.clear();
  assert.equal(await ok(), false, 'revoked');
  grantFor(w, GW, 'agg', 'inst-g1', ['search']);
  w.state.enabled = false;
  assert.equal(await ok(), false, 'interface-grants switch off');
  w.state.enabled = true;
  w.installations[GW] = 'inst-g2';
  assert.equal(await ok(), false, 'provider reinstalled');
  w.installations[GW] = 'inst-g1';
  const consumes = w.manifests[CONSUMER]!['consumes'] as Array<{ name: string }>;
  w.manifests[CONSUMER]!['consumes'] = consumes.filter((c) => c.name !== 'agg');
  assert.equal(await ok(), false, 'undeclared');
  w.manifests[CONSUMER]!['consumes'] = consumes;
  assert.equal(await ok(), true);
  // The provider drops access: grant: the interface is ordinary again (open to every app, no grant involved).
  w.manifests[GW]!['provides'] = [{ name: 'agg', kind: 'http/mcp', address: AGG }];
  const r = await status(w, consumer(), proxyCtx(GW, 'mcp/agg'));
  assert.equal(r.refused, null);
  assert.equal(r.grant, undefined, 'no MCP filter: plain open interface');
});

// ── runtime registrations ────────────────────────────────────────────────────

test('runtime: a runtime access: grant interface protects the app and is grantable; a grant holder registers grant', async () => {
  const w = world();
  w.manifests[GW] = { id: GW, provides: [], consumes: [] };
  w.scopes[GW] = 'user';
  w.installations[GW] = 'inst-g1';
  w.instances[GW_1] = { appId: GW, instanceId: GW_1, owner: 'default', sandbox: 'container' };
  (w.manifests[CONSUMER]!['consumes'] as unknown[]).push({ name: 'rt', kind: 'http/mcp', appId: GW });
  assert.equal(protectedProvider(GW, w.mgr), false, 'nothing registered: ordinary');
  assert.equal((await status(w, consumer(), proxyCtx(GW, 'mcp/rt'))).refused, null, 'golden: open as before');
  w.runtime.push({ appId: GW, name: 'rt', kind: 'http/mcp', address: '/mcp/rt', access: 'grant', source: 'runtime' });
  assert.equal(protectedProvider(GW, w.mgr), true);
  assert.equal((await status(w, consumer(), proxyCtx(GW, 'mcp/rt'))).refused, 403, 'no grant');
  grantFor(w, GW, 'rt', 'inst-g1', ['a']);
  assert.equal((await status(w, consumer(), proxyCtx(GW, 'mcp/rt'))).refused, null, 'granted');
  // Unreadable registrations fail closed: protected, nothing open, no grant.
  const broken = { ...w.mgr, interfaces: { list: () => { throw new Error('down'); } } };
  assert.equal(protectedProvider(GW, broken), true);
  assert.equal(openInterfaceAt(GW, '/mcp/rt', broken), false);
  assert.equal(grantInterfaceAt(GW, '/mcp/rt', broken), true);
  // The aggregator rule: an app holding any interface grant registers its runtime interfaces as grant.
  assert.equal(await holdsInterfaceGrant(GW, { listFor: async () => [] }), false);
  assert.equal(await holdsInterfaceGrant(GW, { listFor: async () => [{ permission: 'app.use:x' }] }), false);
  assert.equal(await holdsInterfaceGrant(GW, { listFor: async () => [{ permission: `interface.use:${SHELL}/shell` }] }), true);
  assert.equal(await holdsInterfaceGrant(GW, { listFor: async () => { throw new Error('down'); } }), true, 'unreadable: fail closed');
  assert.equal(await holdsInterfaceGrant(GW, null), true);
  const route = readFileSync(new URL('../src/pages/api/interfaces/index.ts', import.meta.url), 'utf-8');
  assert.match(route, /if \(iface\.access !== 'grant' && await holdsInterfaceGrant\(instance\.appId\)\)/);
  assert.match(route, /error: 'interface-access-grant-required'/);
  assert.match(route, /error: 'delegation-runtime-refused'/);
});

// ── 3. the Terminal and the Console (decision B) ───────────────────────────

test('Terminal MCP: grantable with a grant, for its user\'s instances only; PTY, sessions and every other route stay refused', async () => {
  const w = withGateway();
  assert.equal(providerQualifies(TERM, w.mgr), true, 'decision B');
  assert.equal((await status(w, consumer(), proxyCtx(TERM, 'mcp/terminal'))).refused, 403, 'no grant');
  grantFor(w, TERM, 'terminal', 'inst-t1', ['list_sessions', 'read_screen']);
  const r = await status(w, consumer(), proxyCtx(TERM, 'mcp/terminal'));
  assert.equal(r.refused, null);
  assert.deepEqual([...(r.grant?.tools ?? [])], ['list_sessions', 'read_screen']);
  assert.equal((await status(w, consumer(), proxyCtx(`${TERM}-1`, 'mcp/terminal'))).refused, null, 'the owner\'s own Terminal by id');
  assert.equal((await status(w, consumer(), proxyCtx(`${TERM}-2`, 'mcp/terminal'))).refused, 403, 'another user\'s Terminal: not-session-owner');
  for (const [rest, method] of [['api/sessions', 'GET'], ['api/sessions', 'POST'], ['api/sessions/input', 'POST'], ['pty', 'GET'], ['', 'GET'], ['mcp/terminal/x', 'POST']] as const) {
    assert.equal((await status(w, consumer(), proxyCtx(TERM, rest, method))).refused, 403, `${method} /${rest}`);
  }
  // A user copy shadowing the Terminal is never grantable.
  w.scopes[TERM] = 'user';
  assert.equal(providerQualifies(TERM, w.mgr), false);
  assert.equal((await status(w, consumer(), proxyCtx(TERM, 'mcp/terminal'))).refused, 403);
});

test('Console logs MCP: grantable with a grant; its other routes refused; without access: grant never', async () => {
  const w = withGateway();
  assert.equal((await status(w, consumer(), proxyCtx(CONSOLE, 'mcp/logs'))).refused, 403, 'no grant');
  grantFor(w, CONSOLE, 'logs', 'inst-k1', ['tail']);
  assert.equal((await status(w, consumer(), proxyCtx(CONSOLE, 'mcp/logs'))).refused, null);
  for (const rest of ['ws', 'api/logs', '']) assert.equal((await status(w, consumer(), proxyCtx(CONSOLE, rest, 'GET'))).refused, 403, `/${rest}`);
  w.manifests[CONSOLE]!['provides'] = [{ name: 'logs', kind: 'http/mcp', address: '/mcp/logs' }];
  assert.equal((await status(w, consumer(), proxyCtx(CONSOLE, 'mcp/logs'))).refused, 403, 'owner-only again');
});

test('the shipped manifests: Terminal and Console MCPs are access: grant; Aura Shell and Webviewer state it explicitly', () => {
  const m = (id: string) => JSON.parse(readFileSync(new URL(`../../../apps/${id}/app.manifest.json`, import.meta.url), 'utf-8')) as { provides: Array<{ name: string; access?: string; delegation?: unknown }> };
  assert.equal(m(TERM).provides.find((p) => p.name === 'terminal')?.access, 'grant');
  assert.equal(m(TERM).provides.find((p) => p.name === 'sessions')?.access, undefined, 'the session API is no grant interface');
  assert.equal(m(TERM).provides.find((p) => p.name === 'terminal')?.delegation, undefined, 'the Terminal is no deputy (its token keeps the owner-agent level)');
  assert.equal(m(CONSOLE).provides.find((p) => p.name === 'logs')?.access, 'grant');
  assert.equal(m('com.aura.aurashelld').provides[0]?.access, 'grant');
  assert.equal(m('com.aura.webviewer').provides.find((p) => p.name === 'mcp')?.access, 'grant');
});

// ── 2. relay claim mandatory, carrying the consumer and the grant ──────────

function signerOf(w: World) {
  return {
    ...w.mgr,
    relayClaim: (instanceId: string, call: { method: string; path: string; userId?: string; caller?: string; grant?: never }) => {
      const key = w.state.relayKeys[instanceId];
      return key ? signRelayClaim(key, { i: instanceId, m: call.method, p: call.path, u: call.userId, c: call.caller, g: call.grant }) : null;
    },
  } as unknown as RelaySigner;
}
const payloadOf = (note: string) => JSON.parse(Buffer.from(note.split('.')[1]!, 'base64url').toString('utf-8')) as Record<string, any>;

test('relay: every grant provider gets the note naming the consumer and the grant; no key, no note (the proxy refuses the call)', async () => {
  const w = withGateway();
  w.state.now = Date.now();
  for (const id of [GW_1, `${CONSOLE}-1`, `${TERM}-1`]) w.state.relayKeys[id] = randomBytes(32);
  const signer = signerOf(w);
  grantFor(w, GW, 'agg', 'inst-g1', ['search']);
  grantFor(w, CONSOLE, 'logs', 'inst-k1', ['tail']);
  for (const [provider, instanceId, address] of [[GW, GW_1, AGG], [CONSOLE, `${CONSOLE}-1`, '/mcp/logs']] as const) {
    const ref = (await interfaceGrantCheck(consumer(), 'instance-token', provider, address, w.grantDeps)).ref;
    assert.ok(ref, provider);
    const note = relayGrantNoteFor(signer, { appId: provider, instanceId, method: 'POST', path: address }, ref, 'tools/call:x');
    assert.ok(note, `${provider}: the claim is issued`);
    const g = payloadOf(note.header)['g'];
    assert.equal(g.a, CONSUMER, 'the consumer app');
    assert.equal(g.ci, `${CONSUMER}-1`, 'its instance');
    assert.equal(g.p, ref.permission, 'the grant');
    note.release();
    delete w.state.relayKeys[instanceId];
    assert.equal(relayGrantNoteFor(signer, { appId: provider, instanceId, method: 'POST', path: address }, ref, 'tools/call:x'), null, 'missing relay claim: refused');
  }
  // Owner-level and system callers of a grant provider get a claim too (the provider refuses calls without one).
  w.state.relayKeys[GW_1] = randomBytes(32);
  assert.ok(relayClaimFor(signer, { appId: GW, instanceId: GW_1, method: 'POST', path: AGG }, { caller: 'system' }));
  assert.equal(grantInterfaceAt(GW, AGG, w.mgr), true);
  assert.equal(grantInterfaceAt(GW, `${AGG}?x=1`, w.mgr), true, 'query ignored');
  assert.equal(grantInterfaceAt(GW, CFG, w.mgr), false);
  // Golden: an ordinary app still gets no claim.
  assert.equal(relayClaimFor(signer, { appId: 'com.other.app', instanceId: 'com.other.app-1', method: 'POST', path: '/x' }, { caller: 'system' }), null);
  const route = readFileSync(new URL('../src/pages/api/proxy/[id]/[...path].ts', import.meta.url), 'utf-8');
  assert.match(route, /if \(!grant && !relay && liveGrantInterfaceAt\(instance\.appId, /, 'no claim, no forward');
});

// ── 4. delegation chain (F8, confused deputy) ───────────────────────────────

const TOKENS: Record<string, { instanceId: string }> = { 'aura1.gw.mac': { instanceId: GW_1 }, 'aura1.consumer.mac': { instanceId: `${CONSUMER}-1` } };

function chainEnv() {
  const w = withGateway();
  w.state.now = Date.now();
  w.state.relayKeys[GW_1] = randomBytes(32);
  w.state.relayKeys[`${SHELL}-1`] = randomBytes(32);
  const principalDeps: PrincipalDeps = {
    mgr: { ...w.mgr, tokens: { verify: (t: string) => TOKENS[t] ?? null } } as unknown as PrincipalDeps['mgr'],
    apiKeys: null,
    login: { cookieToken: () => null, userSession: async () => ({ sessionId: 's', userId: 'default', role: 'owner' }) },
    relayNotes: w.grantDeps,
  };
  return { w, signer: signerOf(w), principalDeps };
}

/** C calls the gateway's grant interface (`op`); the gateway forwards to aurashelld's shell MCP with the note. */
async function forwarded(env: ReturnType<typeof chainEnv>, op = 'tools/call:search', target = { id: SHELL, rest: 'api/mcp/shell' }) {
  const { w, signer } = env;
  const refC = (await interfaceGrantCheck(consumer(), 'instance-token', GW, AGG, w.grantDeps)).ref;
  const note = refC ? relayGrantNoteFor(signer, { appId: GW, instanceId: GW_1, method: 'POST', path: AGG }, refC, op) : null;
  const headers = new Headers({ authorization: 'Bearer aura1.gw.mac' });
  if (note) headers.set(RELAY_CLAIM_HEADER, note.header);
  const who = await resolvePrincipal(new Request(`http://shell/api/proxy/${target.id}/${target.rest}`, { method: 'POST', headers }), env.principalDeps);
  const r = who.rejected ? { refused: 401, grant: undefined } : await status(w, who.principal as AccessPrincipal, proxyCtx(target.id, target.rest), who.via as AccessVia);
  return { who, ...r, note };
}

test('chain: the caller holds a grant to the gateway and the gateway one to the target: allowed, bounded by the gateway\'s tools, naming both', async () => {
  const env = chainEnv();
  grantFor(env.w, GW, 'agg', 'inst-g1', ['search']);
  grantFor(env.w, SHELL, 'shell', 'inst-p1', ['list_windows'], GW);
  const r = await forwarded(env);
  assert.equal(r.who.via, 'relay-delegation', 'judged as the original caller');
  assert.equal(r.refused, null);
  assert.equal(r.grant?.consumer, GW, 'the forwarder\'s own grant to the target');
  assert.deepEqual([...(r.grant?.tools ?? [])], ['list_windows'], 'its tools bound what passes');
  assert.deepEqual(r.grant?.onBehalfOf, { app: CONSUMER, instanceId: `${CONSUMER}-1`, permission: GW_PERMISSION });
  // The target's note names the original caller (o, oi).
  const note = relayGrantNoteFor(env.signer, { appId: SHELL, instanceId: `${SHELL}-1`, method: 'POST', path: '/api/mcp/shell' }, r.grant as InterfaceGrantRef, 'tools/call:list_windows');
  assert.ok(note);
  assert.equal(payloadOf(note.header)['g'].o, CONSUMER);
  assert.equal(payloadOf(note.header)['g'].oi, `${CONSUMER}-1`);
  note.release();
  r.note?.release();
  // Revoking the caller's grant ends the chain for open connections too (recheck).
  assert.ok(await recheckInterfaceGrant(r.grant as InterfaceGrantRef, env.w.grantDeps));
  env.w.records.delete(`${CONSUMER}|${GW_PERMISSION}|default`);
  assert.equal(await recheckInterfaceGrant(r.grant as InterfaceGrantRef, env.w.grantDeps), null, 'the caller\'s grant is gone');
});

test('chain refusals: no caller grant, no forwarder grant, a non-call operation, a note on an open upstream, an ungranted caller\'s claim', async () => {
  // The forwarder holds no grant to the target.
  let env = chainEnv();
  grantFor(env.w, GW, 'agg', 'inst-g1', ['search']);
  let r = await forwarded(env);
  assert.equal(r.refused, 403, 'no forwarder grant');
  r.note?.release();
  // The original caller holds no grant to the gateway: no note at all, and a claim of an ungranted call fails closed.
  env = chainEnv();
  grantFor(env.w, SHELL, 'shell', 'inst-p1', ['list_windows'], GW);
  r = await forwarded(env);
  assert.equal(r.note, null);
  assert.equal(r.who.via, 'instance-token', 'without a note the gateway is itself');
  const plain = relayClaimFor(env.signer, { appId: GW, instanceId: GW_1, method: 'POST', path: AGG }, { caller: `instance:${CONSUMER}-1` });
  assert.ok(plain, 'a claim of an ungranted call');
  const echoed = await resolvePrincipal(new Request('http://shell/api/proxy/com.aura.aurashelld/api/mcp/shell', {
    method: 'POST', headers: { authorization: 'Bearer aura1.gw.mac', [RELAY_CLAIM_HEADER]: plain },
  }), env.principalDeps);
  assert.equal((echoed.rejected as { reason?: string } | undefined)?.reason, 'delegation-invalid', 'chain without caller grant: refused (never the forwarder\'s own rights)');
  // A note for tools/list (not a call) can't act onward.
  env = chainEnv();
  grantFor(env.w, GW, 'agg', 'inst-g1', ['search']);
  grantFor(env.w, SHELL, 'shell', 'inst-p1', ['list_windows'], GW);
  r = await forwarded(env, 'tools/list');
  assert.equal((r.who.rejected as { reason?: string } | undefined)?.reason, 'delegation-invalid', 'not a tools/call');
  r.note?.release();
  // A note never reaches an open upstream (an ordinary app's), and never the gateway itself.
  env = chainEnv();
  grantFor(env.w, GW, 'agg', 'inst-g1', ['search']);
  r = await forwarded(env, 'tools/call:search', { id: 'com.other.app', rest: 'mcp' });
  assert.equal(r.who.via, 'relay-delegation');
  assert.equal(r.refused, 403, 'relay note on an open upstream');
  r.note?.release();
  // Golden: the same gateway without the note reaches that open upstream as itself, as before.
  assert.equal((await status(env.w, instancePrincipal(GW, GW_1), proxyCtx('com.other.app', 'mcp'))).refused, null);
});

// ── golden: ordinary open interfaces behave exactly as before ──────────────

test('golden: an ordinary app\'s interfaces (no access field) are open to any app by its token, unfiltered, as before', async () => {
  const w = world();
  w.manifests['io.ex.notes'] = { id: 'io.ex.notes', provides: [{ name: 'notes', kind: 'http/mcp', address: '/mcp' }], consumes: [] };
  w.scopes['io.ex.notes'] = 'user';
  w.installations['io.ex.notes'] = 'inst-n1';
  w.instances['io.ex.notes-1'] = { appId: 'io.ex.notes', instanceId: 'io.ex.notes-1', owner: 'default', sandbox: 'container' };
  for (const [rest, method] of [['mcp', 'POST'], ['mcp', 'GET'], ['files/x', 'GET'], ['', 'GET']] as const) {
    const r = await status(w, consumer(), proxyCtx('io.ex.notes', rest, method));
    assert.equal(r.refused, null, `${method} /${rest}`);
    assert.equal(r.grant, undefined, 'no grant, no MCP filter');
  }
  assert.equal(protectedProvider('io.ex.notes', w.mgr), false);
  assert.equal(openInterfaceAt('io.ex.notes', '/mcp', w.mgr), true, 'harmless: it is not protected at all');
  assert.equal((await status(w, { kind: 'anonymous', verification: 'unverified' } as AccessPrincipal, proxyCtx('io.ex.notes', 'mcp'), undefined as never)).refused, 401, 'anonymous still refused');
});
