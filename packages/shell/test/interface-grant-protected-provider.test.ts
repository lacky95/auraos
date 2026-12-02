// Owner decision 2026-12-02 §2 (Option A): the Webviewer as a protected D112
// interface provider, derived from its manifest (Q1: `delegation` on an
// `http/mcp` entry of a trusted system copy; no app id in the shell). Another
// app's own instance token never reaches its upstream on any path; an
// interface grant reaches exactly the declared MCP address, until revoked or
// expired; the owner, the user's own use and the provider's own instance keep
// working; a member's Terminal agent reaches it only as far as its user (Q2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Authorizer, GrantStore, signRelayClaim, type AccessPrincipal, type GrantRecord, type InstancePrincipal, type UserPrincipal } from '@aura/core';
import { createDecide, type DecideDeps } from '../src/lib/access/decide.ts';
import { accessGate } from '../src/lib/access/enforce.ts';
import {
  delegatedAppsListing, delegatedSnapshot, delegatedUiCommand, interfaceGrantCheck, isProtectedApp, protectedApps, protectedProvider, providerQualifies, uiConstraint,
} from '../src/lib/access/interfaceGrants.ts';
import { relayClaimFor, relayGrantNoteFor, releaseRelayNote, type RelaySigner } from '../src/lib/access/relay.ts';
import { ROUTE_ACCESS_MANIFEST } from '../src/lib/access/routeManifest.ts';
import { SURFACE_MANIFEST } from '../src/lib/access/surfaceManifest.ts';
import type { AccessLabel, AccessRule, AccessVia, DecideInput, PolicyResource } from '../src/lib/access/types.ts';
import { CONSUMER, ctx, gateDeps, instancePrincipal, world, type World } from './interface-grant-fixtures.ts';

const WV = 'com.aura.webviewer';
const WV_1 = `${WV}-1`;
const MCP = '/api/mcp';
const WV_PERMISSION = `interface.use:${WV}/mcp`;
const PROXY = '/api/proxy/[id]/[...path]';

/** The fixture world plus the Webviewer (system, offers `mcp` for delegation) and a user-scope app offering delegation. */
function withWebviewer(): World {
  const w = world();
  w.manifests[WV] = { id: WV, provides: [{ name: 'mcp', kind: 'http/mcp', address: MCP, delegation: { never: [] } }], consumes: [] };
  w.scopes[WV] = 'system';
  w.installations[WV] = 'inst-w1';
  w.instances[WV_1] = { appId: WV, instanceId: WV_1, owner: 'default', sandbox: 'container' };
  w.manifests['io.ex.viewer'] = { id: 'io.ex.viewer', provides: [{ name: 'mcp', kind: 'http/mcp', address: MCP, delegation: { never: [] } }], consumes: [] };
  w.scopes['io.ex.viewer'] = 'user';
  w.installations['io.ex.viewer'] = 'inst-v1';
  w.instances['io.ex.viewer-1'] = { appId: 'io.ex.viewer', instanceId: 'io.ex.viewer-1', owner: 'default', sandbox: 'container' };
  const consumes = w.manifests[CONSUMER]!['consumes'] as unknown[];
  w.manifests[CONSUMER]!['consumes'] = [...consumes, { name: 'mcp', kind: 'http/mcp', appId: WV }, { name: 'mcp', kind: 'http/mcp', appId: 'io.ex.viewer' }];
  return w;
}

const grantWebviewer = (w: World, over: Partial<GrantRecord> = {}) => w.grant({
  permission: WV_PERMISSION,
  interface: { provider: WV, name: 'mcp', kind: 'http/mcp', providerInstallationId: 'inst-w1' },
  tools: ['open', 'list_windows'],
  ...over,
} as unknown as Partial<GrantRecord>);

const proxyCtx = (id: string, rest: string, method = 'POST') => ctx(`/api/proxy/${id}/${rest}`, PROXY, { id, path: rest }, method);
const consumer = () => instancePrincipal(CONSUMER, `${CONSUMER}-1`);
async function status(w: World, principal: AccessPrincipal, c: ReturnType<typeof ctx>, via: AccessVia = 'instance-token') {
  const r = await accessGate(c, gateDeps(w, { principal, via }), ROUTE_ACCESS_MANIFEST);
  return { refused: r.refused?.status ?? null, grant: r.identity?.grant };
}

// ── the classification (Q1: manifest-derived) ───────────────────────────────

test('protected provider = a trusted system copy offering an http/mcp interface for delegation; nothing else', async () => {
  const w = withWebviewer();
  assert.equal(protectedProvider(WV, w.mgr), true);
  assert.equal(providerQualifies(WV, w.mgr), true, 'grantable');
  assert.equal(protectedProvider('io.ex.viewer', w.mgr), false, 'a user-scope app declaring delegation');
  assert.equal(providerQualifies('io.ex.viewer', w.mgr), false);
  assert.equal(protectedProvider(CONSUMER, w.mgr), false, 'no delegation');
  assert.equal(protectedProvider('com.aura.terminal', w.mgr), false, 'a session host never is one (its upstream is an owner upstream)');
  // Owner 2026-12-02 decision B (D113): the trusted Terminal may be named by a grant; only an `access: grant` entry (its MCP) is grantable.
  assert.equal(providerQualifies('com.aura.terminal', w.mgr), true);
  assert.equal((await interfaceGrantCheck(consumer(), 'instance-token', 'com.aura.terminal', '/mcp/terminal', w.grantDeps)).ref, null,
    'without access: grant on its MCP entry: not grantable');
  assert.equal(providerQualifies('com.aura.aurashelld', w.mgr), true, 'owner-agent providers unchanged');
  // A user copy shadowing the system Webviewer is not a trusted system copy.
  w.scopes[WV] = 'user';
  assert.equal(protectedProvider(WV, w.mgr), false);
  assert.equal(providerQualifies(WV, w.mgr), false);
  // Without `delegation` the system Webviewer is an ordinary app again.
  w.scopes[WV] = 'system';
  w.manifests[WV]!['provides'] = [{ name: 'mcp', kind: 'http/mcp', address: MCP }];
  assert.equal(protectedProvider(WV, w.mgr), false);
});

// ── grant enforcement, through the real route manifest and access gate ─────

test('another app\'s own token: refused on the MCP and on every other path (files, history, bookmarks)', async () => {
  const w = withWebviewer();
  for (const rest of ['api/mcp', 'files/x', 'api/history', 'api/bookmarks', '']) {
    for (const method of ['GET', 'POST']) {
      const r = await status(w, consumer(), proxyCtx(WV, rest, method));
      assert.equal(r.refused, 403, `${method} /${rest}`);
    }
  }
  assert.equal((await status(w, consumer(), proxyCtx(WV_1, 'api/mcp'))).refused, 403, 'by its instance id');
});

test('with a grant: exactly the declared MCP address (filtered tools); every other path stays refused', async () => {
  const w = withWebviewer();
  grantWebviewer(w);
  for (const method of ['POST', 'GET', 'DELETE']) {
    const r = await status(w, consumer(), proxyCtx(WV, 'api/mcp', method));
    assert.equal(r.refused, null, method);
    assert.equal(r.grant?.provider, WV);
    assert.equal(r.grant?.permission, WV_PERMISSION);
    assert.deepEqual([...(r.grant?.tools ?? [])], ['open', 'list_windows']);
  }
  for (const [rest, method] of [['files/x', 'GET'], ['api/history', 'GET'], ['api/mcp/x', 'POST'], ['api/mcp', 'PUT'], ['', 'GET']] as const) {
    assert.equal((await status(w, consumer(), proxyCtx(WV, rest, method))).refused, 403, `${method} /${rest}`);
  }
  // Only the grant holder: another app, a sidecar, a gateway or App Host call, a delegated principal get nothing.
  assert.equal((await status(w, instancePrincipal('com.other.app', 'com.other.app-1'), proxyCtx(WV, 'api/mcp'))).refused, 403);
  assert.equal((await status(w, instancePrincipal(CONSUMER, `${CONSUMER}-1`, { sidecar: 'helper' }), proxyCtx(WV, 'api/mcp'))).refused, 403);
  for (const via of ['gateway', 'app-host', 'relay-delegation'] as const) {
    assert.equal((await status(w, consumer(), proxyCtx(WV, 'api/mcp'), via)).refused, 403, via);
  }
});

test('revocation, expiry, the switch and a reinstall end the grant on the next request', async () => {
  const w = withWebviewer();
  grantWebviewer(w);
  const ok = async () => (await status(w, consumer(), proxyCtx(WV, 'api/mcp'))).refused === null;
  assert.equal(await ok(), true);
  w.records.clear();                                   // aura revoke iface
  assert.equal(await ok(), false, 'revoked');
  grantWebviewer(w, { expiresAt: w.state.now + 1 } as Partial<GrantRecord>);
  assert.equal(await ok(), true);
  w.state.now += 2;
  assert.equal(await ok(), false, 'expired');
  grantWebviewer(w);
  w.state.enabled = false;
  assert.equal(await ok(), false, 'interface-grants switch off');
  w.state.enabled = true;
  w.installations[WV] = 'inst-w2';
  assert.equal(await ok(), false, 'provider reinstalled');
  w.installations[WV] = 'inst-w1';
  assert.equal(await ok(), true);
  // The provider stops offering delegation: not protected, not grantable (the plain rule again).
  w.manifests[WV]!['provides'] = [{ name: 'mcp', kind: 'http/mcp', address: MCP }];
  const c = await interfaceGrantCheck(consumer(), 'instance-token', WV, MCP, w.grantDeps);
  assert.equal(c.ref, null);
});

test('negative generality: a user-scope app declaring delegation keeps the plain rule and is never grantable', async () => {
  const w = withWebviewer();
  w.grant({
    permission: 'interface.use:io.ex.viewer/mcp',
    interface: { provider: 'io.ex.viewer', name: 'mcp', kind: 'http/mcp', providerInstallationId: 'inst-v1' },
    tools: ['open'],
  } as unknown as Partial<GrantRecord>);
  assert.deepEqual(await interfaceGrantCheck(consumer(), 'instance-token', 'io.ex.viewer', MCP, w.grantDeps), { ref: null, state: 'not-applicable' });
  const r = await status(w, consumer(), proxyCtx('io.ex.viewer', 'files/x', 'GET'));
  assert.equal(r.refused, null, 'any app by its own token, as before (D89 B6)');
  assert.equal(r.grant, undefined);
});

// ── who still reaches it directly: owner, the user, its own instance (decide) ──

const MEMBER = 'uaaaaaaaaaaaaaaa';
const OWNERS: Record<string, string | null> = { [WV_1]: 'default', [`${WV}-2`]: MEMBER, 'io.ex.notes-1': 'default' };
const owner: UserPrincipal = { kind: 'user', userId: 'default', role: 'owner', sessionId: 's1', verification: 'verified' };
const member: UserPrincipal = { kind: 'user', userId: MEMBER, role: 'member', sessionId: 's2', verification: 'verified' };
const inst = (appId: string, instanceId = `${appId}-1`, extra: Partial<InstancePrincipal> = {}): InstancePrincipal =>
  ({ kind: 'instance', appId, instanceId, verification: 'verified', userId: 'default', ...extra });

function decider() {
  const held = new Set<string>();
  const grants = { get: async (s: { kind: string; id: string }, p: string) => (held.has(`${s.kind}:${s.id}|${p}`) ? { permission: p } : null) } as unknown as GrantStore;
  const deps: DecideDeps = {
    authorizer: new Authorizer({ grants, declared: () => [], appBinding: async () => ({ scope: 'user', installationId: 'inst-x' }) }),
    ownerAgent: (p) => p.appId === 'com.aura.terminal' && p.userId === 'default',
    protectedProvider: (appId) => appId === WV,
    interfaceGrant: async () => null,
    instanceOwner: (id) => OWNERS[id] ?? null,
    installationOf: async (appId) => (appId === WV ? 'inst-w1' : appId === 'io.ex.notes' ? 'inst-n1' : null),
  };
  return { d: createDecide(deps), grantUser: (userId: string, p: string) => held.add(`user:${userId}|${p}`) };
}
const route = ROUTE_ACCESS_MANIFEST.routes[PROXY]!.methods!.GET as AccessRule;
const surface = (id: string) => SURFACE_MANIFEST.find((s) => s.id === id)!.rule as AccessRule;
const input = (principal: AccessPrincipal, rule: AccessRule, resource: Partial<PolicyResource>, via: AccessVia): DecideInput => ({
  principal,
  action: { surface: 'api', subject: '/api/x' as AccessLabel, method: 'GET', variant: null, rule },
  resource: { target: rule.target, path: '/files/x', ...resource },
  transport: 'http', auth: { fresh: false, via }, accessProfile: 'open', systemMode: 'normal', deployment: 'private',
});

test('owner and the owner\'s System Terminal: allowed; any other app\'s token: refused; ordinary apps unchanged', async () => {
  const { d } = decider();
  assert.deepEqual(await d(input(owner, route, { appId: WV }, 'login-session')), { outcome: 'allow', reason: 'owner' });
  assert.deepEqual(await d(input(inst('com.aura.terminal'), route, { appId: WV }, 'instance-token')), { outcome: 'allow', reason: 'owner' });
  assert.equal((await d(input(inst('io.ex.other'), route, { appId: WV }, 'instance-token'))).outcome, 'deny');
  assert.equal((await d(input(inst('io.ex.other'), route, { appId: WV, instanceId: WV_1 }, 'instance-token'))).outcome, 'deny');
  assert.equal((await d(input(inst('io.ex.other'), surface('ws-proxy'), { appId: WV }, 'instance-token'))).outcome, 'deny', 'WS upgrade');
  assert.equal((await d(input(inst('io.ex.other'), surface('app-mcp'), { appId: WV }, 'instance-token'))).outcome, 'deny', 'app-mcp');
  assert.equal((await d(input(inst('io.ex.other'), route, { appId: 'io.ex.notes', instanceId: 'io.ex.notes-1' }, 'instance-token'))).outcome, 'allow', 'unchanged for apps');
});

test('its own instance: allowed; its sidecar, another instance\'s token or a delegated principal: refused', async () => {
  const { d } = decider();
  assert.deepEqual(await d(input(inst(WV), route, { appId: WV }, 'instance-token')), { outcome: 'allow', reason: 'own-instance' });
  assert.deepEqual(await d(input(inst(WV), route, { appId: WV, instanceId: WV_1 }, 'instance-token')), { outcome: 'allow', reason: 'own-instance' });
  assert.equal((await d(input(inst(WV), route, { appId: WV, instanceId: `${WV}-2` }, 'instance-token'))).outcome, 'deny', 'another instance');
  assert.equal((await d(input(inst(WV, WV_1, { sidecar: 'helper' }), route, { appId: WV }, 'instance-token'))).outcome, 'deny', 'sidecar');
});

test('the user\'s own use (I.2) and Q2: a member\'s Terminal agent only as far as its user', async () => {
  const { d, grantUser } = decider();
  const own = { appId: WV, instanceId: `${WV}-2` };
  const memberTerm = inst('com.aura.terminal', 'com.aura.terminal-2', { userId: MEMBER });
  assert.equal((await d(input(member, route, own, 'login-session'))).outcome, 'deny', 'no app.use yet');
  assert.equal((await d(input(memberTerm, route, own, 'instance-token'))).outcome, 'deny', 'its Terminal agent: not more than its user');
  grantUser(MEMBER, 'app.use:inst-w1');
  assert.deepEqual(await d(input(member, route, own, 'login-session')), { outcome: 'allow', reason: 'app-permission' });
  assert.deepEqual(await d(input(memberTerm, route, own, 'instance-token')), { outcome: 'allow', reason: 'app-permission' });
  assert.equal((await d(input(member, route, { appId: WV, instanceId: WV_1 }, 'login-session'))).outcome, 'deny', 'the owner\'s instance');
  assert.equal((await d(input(memberTerm, route, { appId: WV, instanceId: WV_1 }, 'instance-token'))).outcome, 'deny', 'the owner\'s instance, by its agent');
});

// ── relay: a granted call gets its note; the provider's other callers a claim ──

test('relay: a protected provider gets the grant note (else the proxy refuses the call) and owner claims; a user-scope app gets neither', async () => {
  const w = withWebviewer();
  w.state.now = Date.now();
  grantWebviewer(w);
  const key = randomBytes(32);
  const signer = {
    ...w.mgr,
    relayClaim: (instanceId: string, call: { method: string; path: string; userId?: string; caller?: string; grant?: never }) =>
      signRelayClaim(key, { i: instanceId, m: call.method, p: call.path, u: call.userId, c: call.caller, g: call.grant }),
  } as unknown as RelaySigner;
  const ref = (await interfaceGrantCheck(consumer(), 'instance-token', WV, MCP, w.grantDeps)).ref;
  assert.ok(ref);
  const note = relayGrantNoteFor(signer, { appId: WV, instanceId: WV_1, method: 'POST', path: MCP }, ref, 'tools/call:open');
  assert.ok(note, 'grant note issued');
  note.release();
  assert.equal(relayGrantNoteFor(signer, { appId: 'io.ex.viewer', instanceId: 'io.ex.viewer-1', method: 'POST', path: MCP }, { ...ref, provider: 'io.ex.viewer' }, 'tools/call:open'), null);
  const claim = relayClaimFor(signer, { appId: WV, instanceId: WV_1, method: 'POST', path: MCP }, { caller: 'system' });
  assert.ok(claim, 'the approval side lists its tools with a system claim');
  releaseRelayNote(claim);
  assert.equal(relayClaimFor(signer, { appId: 'io.ex.viewer', instanceId: 'io.ex.viewer-1', method: 'POST', path: MCP }, { caller: 'system' }), null);
  assert.equal(relayClaimFor(signer, { appId: CONSUMER, instanceId: `${CONSUMER}-1`, method: 'POST', path: '/x' }, { caller: 'system' }), null, 'an ordinary app: unchanged');
});

// ── delegated UI commands (P3/P4): a protected provider's windows are protected like an owner agent's ──

test('the delegated-UI protected set = owner agents + protected providers, by the same manifest rule', () => {
  const w = withWebviewer();
  const prot = protectedApps(w.mgr as never)!;
  for (const id of ['com.aura.terminal', 'com.aura.aurashelld', WV]) assert.equal(prot.has(id), true, id);
  for (const id of ['io.ex.viewer', CONSUMER, 'com.other.app']) assert.equal(prot.has(id), false, id);
  w.scopes[WV] = 'user';
  assert.equal(protectedApps(w.mgr as never)!.has(WV), false, 'a user copy shadowing the Webviewer is not protected');
});

test('a consumer acting through aurashelld neither starts nor controls a Webviewer window; it still sees it, marked', () => {
  const w = withWebviewer();
  const prot = protectedApps(w.mgr as never);
  assert.ok(delegatedUiCommand('launchApp', { appId: WV }, prot), 'launchApp of the Webviewer refused');
  assert.equal(delegatedUiCommand('launchApp', { appId: 'io.ex.viewer' }, prot), null, 'an ordinary app still starts');
  assert.ok(uiConstraint(prot)!.protectedApps.includes(WV), 'the desktop refuses focus/close/reload/rename of its windows (needView)');
  const snap = delegatedSnapshot({ desktop: { windows: [
    { viewId: 'wv', appId: WV, instanceId: WV_1, title: 'Bank' },
    { viewId: 'wv2', instanceId: `${WV}-2`, title: 'by instance only' },
    { viewId: 'v', appId: 'io.ex.viewer', instanceId: 'io.ex.viewer-1', title: 'Other' },
  ] } }, prot) as { desktop: { windows: Array<{ title: string; protected?: boolean }> } };
  assert.deepEqual(snap.desktop.windows.map((x) => [x.title, x.protected ?? false]), [['Bank', true], ['by instance only', true], ['Other', false]]);
  const listing = delegatedAppsListing([{ manifest: { id: WV }, instances: [{ instanceId: WV_1 }], activities: [{ activityId: 'a', title: 'Bank' }] }], prot);
  assert.equal((listing[0]!.activities[0] as { protected?: boolean }).protected, true);
});

test('fails closed: without the app manager every app is protected and the UI route refuses a delegated command', () => {
  assert.equal(protectedApps(null), null);
  assert.equal(protectedApps({ isTrustedSystemCopy: () => true, getManifests: () => { throw new Error('down'); } } as never), null);
  assert.equal(uiConstraint(null), null);
  assert.equal(isProtectedApp('io.ex.viewer', null), true);
  assert.ok(delegatedUiCommand('launchApp', { appId: 'io.ex.viewer' }, null));
  const route = readFileSync(new URL('../src/pages/api/os/ui/command.ts', import.meta.url), 'utf-8');
  assert.match(route, /if \(!constraint\) return jsonResponse\(\{ error: 'unavailable'/);
  assert.match(route, /delegatedUiCommand\(action, [^)]*, prot\)/);
});
