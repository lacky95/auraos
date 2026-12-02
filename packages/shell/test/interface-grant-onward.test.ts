// D112 WP2: onward calls (P2, fail-closed deputy mode) and the delegated
// principal (P3/P4). A provider's onward OS call carrying the note of the call
// it serves is judged as the consumer (or, for an owner-level caller, as the
// provider with the owner-agent level); anything else fails closed, never back
// to the provider's own rights. The real relay claims (core) and the real
// route manifest and access gate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { OsEventBus, RELAY_CLAIM_HEADER, signRelayClaim, type AccessPrincipal, type GrantRecord, type InstancePrincipal } from '@aura/core';
import { accessGate } from '../src/lib/access/enforce.ts';
import { resolvePrincipal, type PrincipalDeps, type ResolvedPrincipal } from '../src/lib/access/identify.ts';
import {
  DELEGABLE_UI_ACTIONS, MAX_GRANT_IN_FLIGHT, MAX_IN_FLIGHT_PER_GRANT, delegatedAppsListing, delegatedSnapshot, delegatedUiCommand, dropGrantNotes,
  interfaceGrantCheck, isDelegated, protectedApps, registerRelayNote, relayNotesInFlight,
} from '../src/lib/access/interfaceGrants.ts';
import { installRelaySigner, relayClaimFor, relayGrantNoteFor, releaseRelayNote, type RelaySigner } from '../src/lib/access/relay.ts';
import { relayClaimOf, releaseRelayOf } from '../server/access-bridge.mjs';
import { ROUTE_ACCESS_MANIFEST } from '../src/lib/access/routeManifest.ts';
import type { InterfaceGrantRef } from '../src/lib/access/types.ts';
import { uiCommandBroker } from '../src/lib/uiCommandBroker.ts';
import { ADDRESS, CONSUMER, PERMISSION, SHELL, ctx, gateDeps, instancePrincipal, world, type World } from './interface-grant-fixtures.ts';

/** The protected set of the fixture world (the owner agents; no other protected provider there). */
const PROT = protectedApps(world().mgr as never);

const SHELL_1 = `${SHELL}-1`;
const SHELL_2 = `${SHELL}-2`;
const TOKENS: Record<string, { instanceId: string; sidecar?: string }> = {
  'aura1.shell1.mac': { instanceId: SHELL_1 },
  'aura1.shell2.mac': { instanceId: SHELL_2 },
  'aura1.shellside.mac': { instanceId: SHELL_1, sidecar: 'helper' },
  'aura1.consumer.mac': { instanceId: `${CONSUMER}-1` },
};

/** The fixture world with live relay keys, a second aurashelld instance and the real signer. */
function live() {
  const w = world();
  w.state.now = Date.now();
  w.instances[SHELL_2] = { appId: SHELL, instanceId: SHELL_2, owner: 'default', sandbox: 'container' };
  w.state.relayKeys[SHELL_1] = randomBytes(32);
  w.state.relayKeys[SHELL_2] = randomBytes(32);
  const signer = {
    ...w.mgr,
    relayClaim: (instanceId: string, call: { method: string; path: string; userId?: string; sid?: string; caller?: string; grant?: never }) => {
      const key = w.state.relayKeys[instanceId];
      return key ? signRelayClaim(key, { i: instanceId, m: call.method, p: call.path, u: call.userId, c: call.caller, g: call.grant }) : null;
    },
  } as unknown as RelaySigner;
  const principalDeps: PrincipalDeps = {
    mgr: { ...w.mgr, tokens: { verify: (t: string) => TOKENS[t] ?? null } } as unknown as PrincipalDeps['mgr'],
    apiKeys: null,
    login: { cookieToken: () => null, userSession: async () => ({ sessionId: 's', userId: 'default', role: 'owner' }) },
    relayNotes: w.grantDeps,
  };
  return { w, signer, principalDeps };
}

const call = { appId: SHELL, instanceId: SHELL_1, method: 'POST', path: ADDRESS };
const consumer = () => instancePrincipal(CONSUMER, `${CONSUMER}-1`);

async function grantRef(w: World): Promise<InterfaceGrantRef> {
  const c = await interfaceGrantCheck(consumer(), 'instance-token', SHELL, ADDRESS, w.grantDeps);
  assert.ok(c.ref, 'the fixture grant counts');
  return c.ref;
}

function onward(note: string | null, token: string | null = 'aura1.shell1.mac', path = '/api/os/ui/command'): Request {
  const headers = new Headers();
  if (token) headers.set('authorization', `Bearer ${token}`);
  if (note !== null) headers.set(RELAY_CLAIM_HEADER, note);
  return new Request(new URL(path, 'http://shell'), { method: 'POST', headers });
}

const resolve = (env: ReturnType<typeof live>, req: Request) => resolvePrincipal(req, env.principalDeps);

async function refusedAs(w: World, who: ResolvedPrincipal, path: string, route: string, params: Record<string, string> = {}, method = 'POST') {
  const r = await accessGate(ctx(path, route, params, method),
    gateDeps(w, { principal: who.principal as AccessPrincipal, via: who.via, ...(who.relayedFor ? { relayedFor: who.relayedFor } : {}) }),
    ROUTE_ACCESS_MANIFEST);
  return r.refused ? r.refused.status : null;
}

// ── owner-level notes and the deputy rule (P2) ─────────────────────────────

test('P2: a deputy\'s bare token has no owner-agent level; an owner-level note restores it for that call only', async () => {
  const env = live();
  const bare = await resolve(env, onward(null));
  assert.equal(bare.principal.kind, 'instance');
  assert.equal(bare.relayedFor, undefined);
  assert.equal(await refusedAs(env.w, bare, '/api/os/ui/command', '/api/os/ui/command'), 403, 'bare token on an owner rule');
  // Its own service calls still work as an ordinary app (it declares system.notifications).
  assert.equal(await refusedAs(env.w, bare, '/api/notifications', '/api/notifications'), null);

  // The owner's System Terminal called aurashelld's MCP: that claim is the note.
  const note = relayClaimFor(env.signer, call, { userId: 'default', caller: 'instance:com.aura.terminal-1' });
  assert.ok(note);
  const noted = await resolve(env, onward(note));
  assert.equal(noted.via, 'instance-token');
  assert.equal(noted.relayedFor, 'owner');
  assert.equal((noted.principal as InstancePrincipal).instanceId, SHELL_1);
  assert.equal(await refusedAs(env.w, noted, '/api/os/ui/command', '/api/os/ui/command'), null);
  // Over: released, the note is dead (no replay).
  releaseRelayNote(note);
  const after = await resolve(env, onward(note));
  assert.equal(after.rejected?.reason, 'delegation-invalid');
});

test('P2: only owner-level callers\' claims become notes; a member\'s, an app\'s or a deputy\'s own are refused', async () => {
  const env = live();
  for (const who of [
    { userId: 'member1', caller: 'user' },
    { caller: 'instance:io.lakner.chatgpt-1', userId: 'default' },
    { caller: `instance:${SHELL_2}`, userId: 'default' },
    { caller: 'api-key' },
    { caller: 'anonymous' },
  ]) {
    const note = relayClaimFor(env.signer, call, who);
    assert.ok(note, 'the claim is still signed for the provider');
    assert.equal((await resolve(env, onward(note))).rejected?.reason, 'delegation-invalid', who.caller);
  }
  for (const who of [{ caller: 'system' }, { caller: 'operator', userId: 'default' }, { caller: 'user', userId: 'default' }, { caller: 'owner-through:com.aura.settings', userId: 'default' }]) {
    const note = relayClaimFor(env.signer, call, who)!;
    assert.equal((await resolve(env, onward(note))).relayedFor, 'owner', who.caller);
    releaseRelayNote(note);
  }
});

test('P2: an owner-level note is bound to its provider instance and to a delegated interface\'s call', async () => {
  const env = live();
  const note = relayClaimFor(env.signer, call, { caller: 'system' })!;
  assert.equal((await resolve(env, onward(note, 'aura1.shell2.mac'))).rejected?.reason, 'delegation-invalid', 'another instance of the provider');
  assert.equal((await resolve(env, onward(note, 'aura1.shellside.mac'))).rejected?.reason, 'delegation-invalid', 'a sidecar of the provider');
  assert.equal((await resolve(env, onward(note, 'aura1.consumer.mac'))).rejected?.reason, 'delegation-invalid', 'another app');
  const other = relayClaimFor(env.signer, { ...call, path: '/api/other' }, { caller: 'system' })!;
  assert.equal((await resolve(env, onward(other))).rejected?.reason, 'delegation-invalid', 'not a delegated interface\'s call');
  releaseRelayNote(note);
  releaseRelayNote(other);
});

// ── grant notes → the consumer ──────────────────────────────────────────────

test('a grant note resolves to the consumer, with delegation, via relay-delegation', async () => {
  const env = live();
  env.w.grant();
  const ref = await grantRef(env.w);
  const note = relayGrantNoteFor(env.signer, call, ref, 'tools/call:focus_window');
  assert.ok(note);
  const r = await resolve(env, onward(note.header));
  assert.equal(r.via, 'relay-delegation');
  const p = r.principal as InstancePrincipal;
  assert.equal(p.appId, CONSUMER);
  assert.equal(p.instanceId, `${CONSUMER}-1`);
  assert.equal(p.userId, 'default');
  assert.deepEqual(p.delegation, { provider: SHELL, providerInstanceId: SHELL_1, permission: PERMISSION, operation: 'tools/call:focus_window' });
  note.release();
  assert.equal((await resolve(env, onward(note.header))).rejected?.reason, 'delegation-invalid', 'replay after the call ended');
});

test('a grant note fails closed: forged, expired, wrong instance, sidecar, no or other credential, wrong path, other op', async () => {
  const env = live();
  env.w.grant();
  const ref = await grantRef(env.w);
  const note = relayGrantNoteFor(env.signer, call, ref, 'tools/call:focus_window')!;
  const bad = async (req: Request, what: string) => assert.equal((await resolve(env, req)).rejected?.reason, 'delegation-invalid', what);
  const [a, b] = note.header.split('.');
  await bad(onward(`${a}.${b}.${Buffer.from('x'.repeat(32)).toString('base64url')}`), 'forged MAC');
  await bad(onward(note.header, 'aura1.shell2.mac'), 'another provider instance (its own key)');
  await bad(onward(note.header, 'aura1.shellside.mac'), 'the provider\'s sidecar');
  await bad(onward(note.header, 'aura1.consumer.mac'), 'the consumer\'s own token');
  await bad(onward(note.header, null), 'no token');
  await bad(onward(note.header, 'aura-sess1.x'), 'a login session');
  await bad(onward('agr1.junk'), 'malformed');
  // A note the provider got for another path of its server, or for an op that is no tool call.
  for (const [over, op] of [[{ path: '/api/other' }, 'tools/call:focus_window'], [{}, 'tools/list'], [{}, 'initialize'],
    [{}, 'tools/call:stop_process'], [{}, 'tools/call:not_granted'], [{}, 'tools/call:focus_window#stop_process']] as const) {
    const n = relayGrantNoteFor(env.signer, { ...call, ...over }, ref, op)!;
    await bad(onward(n.header), `${JSON.stringify(over)} ${op}`);
    n.release();
  }
  // A batch of granted tools is one op.
  const batch = relayGrantNoteFor(env.signer, call, ref, 'tools/call:focus_window#list_windows')!;
  assert.equal((await resolve(env, onward(batch.header))).via, 'relay-delegation');
  batch.release();
  // Expired: past the onward window.
  env.w.state.now += 121_000;
  await bad(onward(note.header), 'expired');
  note.release();
});

test('a grant note dies with its grant: revoke, expiry, switch off, reinstall, consumer gone, dropped by the follower', async () => {
  const env = live();
  const fresh = async () => { env.w.grant(); return relayGrantNoteFor(env.signer, call, await grantRef(env.w), 'tools/call:focus_window')!; };
  const dead = async (n: { header: string; release(): void }, what: string) => {
    assert.equal((await resolve(env, onward(n.header))).rejected?.reason, 'delegation-invalid', what);
    n.release();
  };
  let n = await fresh(); env.w.records.clear(); await dead(n, 'revoked');
  n = await fresh(); env.w.grant({ expiresAt: env.w.state.now + 5 } as Partial<GrantRecord>); env.w.state.now += 10; await dead(n, 'expired');
  env.w.state.now = Date.now();
  n = await fresh(); env.w.state.enabled = false; await dead(n, 'switch off (P5)'); env.w.state.enabled = true;
  n = await fresh(); env.w.installations[CONSUMER] = 'inst-c9'; await dead(n, 'consumer reinstalled'); env.w.installations[CONSUMER] = 'inst-c1';
  n = await fresh(); env.w.installations[SHELL] = 'inst-p9'; await dead(n, 'provider reinstalled'); env.w.installations[SHELL] = 'inst-p1';
  n = await fresh(); env.w.grant({ tools: ['list_windows'] } as Partial<GrantRecord>); await dead(n, 're-approved without the tool');
  n = await fresh(); const inst = env.w.instances[`${CONSUMER}-1`]!; delete env.w.instances[`${CONSUMER}-1`]; await dead(n, 'consumer instance gone');
  env.w.instances[`${CONSUMER}-1`] = inst;
  n = await fresh(); dropGrantNotes((await grantRef(env.w)).key); await dead(n, 'dropped by the follower');
  n = await fresh(); dropGrantNotes(); await dead(n, 'all dropped (switch off)');
  assert.equal(relayNotesInFlight(), 0);
});

test('a relay note on a request that is not a deputy\'s own instance token is refused, never ignored', async () => {
  const env = live();
  const r = await resolve(env, onward('agr1.x.y', 'aura1.consumer.mac'));
  assert.equal(r.rejected?.reason, 'delegation-invalid', 'an ordinary app (no delegation offered)');
  const cookie = new Request('http://shell/api/apps', { headers: { [RELAY_CLAIM_HEADER]: 'agr1.x.y' } });
  assert.equal((await resolve(env, cookie)).rejected?.reason, 'delegation-invalid', 'no bearer at all');
});

// ── the delegated principal on the route manifest (decide (b)) ─────────────

async function delegated(env: ReturnType<typeof live>): Promise<ResolvedPrincipal> {
  env.w.grant();
  const n = relayGrantNoteFor(env.signer, call, await grantRef(env.w), 'tools/call:focus_window')!;
  const r = await resolve(env, onward(n.header));
  assert.equal(r.via, 'relay-delegation');
  return r;
}

test('delegable rules: allowed for the consumer on targets that are not protected', async () => {
  const env = live();
  const who = await delegated(env);
  const ok = async (path: string, route: string, params: Record<string, string> = {}, method = 'POST') =>
    assert.equal(await refusedAs(env.w, who, path, route, params, method), null, `${method} ${path}`);
  await ok('/api/apps', '/api/apps', {}, 'GET');
  await ok('/api/os/layouts', '/api/os/layouts', {}, 'GET');
  await ok('/api/os/ui/command', '/api/os/ui/command');
  await ok('/api/os/lock', '/api/os/lock');
  await ok('/api/kv/os/theme', '/api/kv/[...path]', { path: 'os/theme' }, 'GET');
  await ok('/api/apps/com.other.app/start', '/api/apps/[id]/start', { id: 'com.other.app' });
  await ok('/api/activities/act-other/close', '/api/activities/[activityId]/close', { activityId: 'act-other' });
  // app-permission as the consumer (it declares system.notifications): a notification as ChatGPT.
  await ok('/api/notifications', '/api/notifications');
});

test('protected targets and non-delegable rules: refused for the consumer, whatever the provider may do', async () => {
  const env = live();
  const who = await delegated(env);
  const no = async (path: string, route: string, params: Record<string, string> = {}, method = 'POST') =>
    assert.equal(await refusedAs(env.w, who, path, route, params, method), 403, `${method} ${path}`);
  // Protected apps, by the kernel's records (P3/P4).
  await no('/api/apps/com.aura.terminal/start', '/api/apps/[id]/start', { id: 'com.aura.terminal' });
  await no(`/api/apps/${SHELL}/start`, '/api/apps/[id]/start', { id: SHELL });
  // IR-3: the Console (the owner's collected logs) is protected like the owner agents.
  await no('/api/apps/com.aura.console/start', '/api/apps/[id]/start', { id: 'com.aura.console' });
  await no('/api/activities/act-term/close', '/api/activities/[activityId]/close', { activityId: 'act-term' });
  await no('/api/activities/act-unknown/close', '/api/activities/[activityId]/close', { activityId: 'act-unknown' }, 'POST');
  // Not delegable.
  await no('/api/os/unlock', '/api/os/unlock');
  await no('/api/instances/com.other.app-1/stop', '/api/instances/[instanceId]/stop', { instanceId: 'com.other.app-1' });
  await no('/api/instances/com.other.app-1/kill', '/api/instances/[instanceId]/kill', { instanceId: 'com.other.app-1' });
  await no('/api/kv/os/theme', '/api/kv/[...path]', { path: 'os/theme' }, 'PUT');
  await no('/api/intents/start', '/api/intents/start');
  await no('/api/terminal/share', '/api/terminal/share');
  await no('/api/admin/apps/mru', '/api/admin/apps/mru', {}, 'GET');
  // Never an upstream, not even an ordinary app's (the consumer calls those itself).
  await no('/api/proxy/com.other.app/api/mcp', '/api/proxy/[id]/[...path]', { id: 'com.other.app', path: 'api/mcp' });
  await no(`/api/proxy/${SHELL}/api/mcp/shell`, '/api/proxy/[id]/[...path]', { id: SHELL, path: 'api/mcp/shell' });
});

test('a protected provider (the Webviewer, manifest-derived) is a protected target too; a user-scope copy is not', async () => {
  const env = live();
  const WV = 'com.aura.webviewer';
  env.w.manifests[WV] = { id: WV, provides: [{ name: 'mcp', kind: 'http/mcp', address: '/api/mcp', delegation: { never: [] } }], consumes: [] };
  env.w.scopes[WV] = 'system';
  env.w.instances[`${WV}-1`] = { appId: WV, instanceId: `${WV}-1`, owner: 'default', sandbox: 'container' };
  const base = env.w.mgr.getActivity;
  env.w.mgr.getActivity = (id: string) => (id === 'act-wv' ? { appId: WV, parentInstanceId: `${WV}-1` } : base(id));
  const who = await delegated(env);
  const status = (path: string, route: string, params: Record<string, string>) => refusedAs(env.w, who, path, route, params);
  assert.equal(await status(`/api/apps/${WV}/start`, '/api/apps/[id]/start', { id: WV }), 403, 'start the Webviewer');
  assert.equal(await status('/api/activities/act-wv/close', '/api/activities/[activityId]/close', { activityId: 'act-wv' }), 403, 'close its window');
  assert.equal(await status('/api/activities/act-other/close', '/api/activities/[activityId]/close', { activityId: 'act-other' }), null, 'an ordinary window still');
  env.w.scopes[WV] = 'user';
  assert.equal(await status(`/api/apps/${WV}/start`, '/api/apps/[id]/start', { id: WV }), null, 'a user copy is an ordinary app');
});

test('the delegable set is exactly the reviewed list (adding one is a reviewed change)', () => {
  const found: string[] = [];
  for (const [route, entry] of Object.entries(ROUTE_ACCESS_MANIFEST.routes)) {
    for (const [method, rule] of Object.entries(entry.methods ?? {})) if (rule?.delegable) found.push(`${method} ${route}`);
    for (const v of entry.variants ?? []) if (v.rule.delegable) found.push(`${v.methods.join(',')} ${route}#${v.id}`);
  }
  for (const [g, rule] of Object.entries(ROUTE_ACCESS_MANIFEST.groups)) if (rule.delegable) found.push(`group ${g}`);
  assert.deepEqual(found.sort(), [
    'GET /api/apps',
    'GET /api/os/layouts',
    'GET,HEAD /api/kv/[...path]#os-read',
    'POST /api/activities/[activityId]/close',
    'POST /api/apps/[id]/start',
    'POST /api/os/lock',
    'POST /api/os/ui/command',
  ].sort());
});

// ── the UI command channel (P3/P4) ──────────────────────────────────────────

test('ui/command: the action allowlist; lockScreen off, input and keyboard refused; nested commands refused', () => {
  for (const a of ['launchApp', 'focusWindow', 'closeWindow', 'snapshot', 'clock', 'switchWorkspace']) {
    assert.equal(delegatedUiCommand(a, a === 'launchApp' ? { appId: 'com.other.app' } : {}, PROT), null, a);
  }
  for (const a of ['sendKey', 'openKeyboard', 'closeKeyboard', 'setKeyboardPolicy', 'toggleProcessManager', 'someFutureAction']) {
    assert.ok(delegatedUiCommand(a, {}, PROT), a);
    assert.equal(DELEGABLE_UI_ACTIONS.has(a), false, a);
  }
  assert.ok(delegatedUiCommand('lockScreen', { mode: 'off' }, PROT));
  assert.ok(delegatedUiCommand('lockScreen', {}, PROT));
  assert.equal(delegatedUiCommand('lockScreen', { mode: 'on' }, PROT), null);
  assert.ok(delegatedUiCommand('launchApp', { appId: 'com.aura.terminal' }, PROT));
  assert.ok(delegatedUiCommand('launchApp', { appId: SHELL }, PROT));
  assert.ok(delegatedUiCommand('launchApp', {}, PROT));
  assert.ok(delegatedUiCommand('focusWindow', { viewId: 'v', action: 'sendKey' }, PROT));
  assert.ok(delegatedUiCommand('snapshot', { commands: [] }, PROT));
});

test('the broker: only the server sets a constraint; a caller-sent one is dropped', async () => {
  const seen: Array<Record<string, unknown> | undefined> = [];
  const on = (ev: unknown) => {
    const e = ev as { id: string; params?: Record<string, unknown> };
    seen.push(e.params);
    uiCommandBroker.claim(e.id);
    uiCommandBroker.resolve(e.id, { ok: true, result: null });
  };
  (OsEventBus as unknown as { on(t: string, f: (e: unknown) => void): void }).on('ui:command', on);
  try {
    await uiCommandBroker.dispatch('focusWindow', { viewId: 'v1', constraint: { protectedApps: [] } });
    await uiCommandBroker.dispatch('focusWindow', { viewId: 'v1', constraint: { protectedApps: [] } }, { constraint: { protectedApps: ['com.aura.terminal'] } });
    await uiCommandBroker.dispatch('clock');
  } finally {
    (OsEventBus as unknown as { off(t: string, f: (e: unknown) => void): void }).off('ui:command', on);
  }
  assert.deepEqual(seen[0], { viewId: 'v1' }, 'a caller-sent constraint never reaches the desktop');
  assert.deepEqual(seen[1], { viewId: 'v1', constraint: { protectedApps: ['com.aura.terminal'] } });
  assert.equal(seen[2], undefined);
});

// Owner amendment to P3/P4 (2026-11-29): discovery is not authorization. Names and titles of every window,
// protected ones included, stay visible; every control and content path on a protected window stays refused.

test('snapshot for a delegated caller: names and titles visible, protected entries marked, unknown parts left out', () => {
  const raw = {
    desktop: {
      activeWorkspaceId: 'ws-1', focusedViewId: 'term-view', maximizedViewId: 'term-view',
      windows: [
        { viewId: 'term-view', appId: 'com.aura.terminal', instanceId: 'com.aura.terminal-1', activityId: 'term-view', title: 'ssh prod', name: 'mine', sessionLabel: 'deploy', state: 'normal', workspaceId: 'ws-1' },
        { viewId: 'notes-view', appId: 'com.other.app', instanceId: 'com.other.app-1', title: 'Notes', state: 'normal', workspaceId: 'ws-1' },
        { viewId: 'x', instanceId: 'com.aura.aurashelld-1', title: 'daemon' },
      ],
    },
    keyboard: { target: { kind: 'window', label: 'ssh prod' } },
    lockScreen: { active: false },
    futurePart: { anything: 'x' },
  };
  const out = delegatedSnapshot(raw, PROT) as typeof raw;
  assert.deepEqual(out.desktop.windows[0], { ...raw.desktop.windows[0], protected: true }, 'every field visible, marked protected');
  assert.equal(out.desktop.windows[2]!.title, 'daemon');
  assert.equal((out.desktop.windows[2] as { protected?: boolean }).protected, true);
  assert.equal((out.desktop.windows[1] as { protected?: boolean }).protected, undefined, 'an ordinary window is not marked');
  assert.equal(out.desktop.focusedViewId, 'term-view', 'references stay');
  assert.equal('keyboard' in out, false, 'only the known snapshot parts');
  assert.equal('futurePart' in out, false);
  assert.deepEqual(out.lockScreen, { active: false });
});

test('GET /api/apps for a delegated caller: names and titles visible, protected marked; no shell wiring', () => {
  const apps = [
    {
      manifest: { id: 'com.aura.terminal' }, enabled: true,
      instances: [{ instanceId: 'com.aura.terminal-1', appId: 'com.aura.terminal', state: 'running', sessionLabel: 'deploy', upstreamHost: 'aura-x', sidecarHosts: {} }],
      activities: [{ activityId: 'a1', appId: 'com.aura.terminal', parentInstanceId: 'com.aura.terminal-1', title: 'ssh prod' }],
    },
    {
      manifest: { id: 'com.other.app' }, enabled: true,
      instances: [{ instanceId: 'com.other.app-1', appId: 'com.other.app', state: 'running', upstreamHost: 'aura-y', upstreamNetwork: 'aura-net-app-7', sidecarHosts: { a: 'b' } }],
      activities: [{ activityId: 'a2', appId: 'com.other.app', title: 'Notes' }],
    },
  ];
  const out = delegatedAppsListing(apps, PROT);
  const text = JSON.stringify(out);
  for (const wiring of ['aura-x', 'aura-y', 'sidecarHosts', 'upstreamHost', 'upstreamNetwork', 'aura-net-app-7']) assert.ok(!text.includes(wiring), wiring);
  assert.deepEqual(out[0]!.instances[0], { instanceId: 'com.aura.terminal-1', appId: 'com.aura.terminal', state: 'running', sessionLabel: 'deploy', protected: true });
  assert.deepEqual(out[0]!.activities[0], { activityId: 'a1', appId: 'com.aura.terminal', parentInstanceId: 'com.aura.terminal-1', title: 'ssh prod', protected: true });
  assert.equal((out[1]!.activities[0] as { title: string }).title, 'Notes');
  assert.equal(apps[0]!.instances[0]!.upstreamHost, 'aura-x', 'the input is not changed');
});

test('os KV workspaces and session: names and titles read unchanged by a delegated caller and an ordinary app (no redaction)', async () => {
  const route = readFileSync(new URL('../src/pages/api/kv/[...path].ts', import.meta.url), 'utf-8');
  assert.doesNotMatch(route, /redact|interfaceGrants/, 'the os KV read hands every allowed caller the stored value');
  const env = live();
  const who = await delegated(env);
  assert.equal(isDelegated(who.principal as AccessPrincipal), true);
  for (const key of ['workspaces', 'session']) {
    assert.equal(await refusedAs(env.w, who, `/api/kv/os/${key}`, '/api/kv/[...path]', { path: `os/${key}` }, 'GET'), null, `delegated read of os/${key}`);
    assert.equal(await refusedAs(env.w, { principal: consumer(), via: 'instance-token' } as ResolvedPrincipal, `/api/kv/os/${key}`, '/api/kv/[...path]', { path: `os/${key}` }, 'GET'), null, `the consumer's own read of os/${key}`);
  }
});

test('visible, never controllable: every control and content path on a protected window stays refused for a delegated caller', async () => {
  const env = live();
  const who = await delegated(env);
  const no = async (path: string, route: string, params: Record<string, string> = {}, method = 'POST') =>
    assert.equal(await refusedAs(env.w, who, path, route, params, method), 403, `${method} ${path}`);
  // Writing the workspace store (a rename, a layout change), input, the Terminal's sessions and transcripts.
  await no('/api/kv/os/workspaces', '/api/kv/[...path]', { path: 'os/workspaces' }, 'PUT');
  await no('/api/kv/os/session', '/api/kv/[...path]', { path: 'os/session' }, 'PUT');
  await no('/api/terminal/share', '/api/terminal/share');
  await no('/api/os/unlock', '/api/os/unlock');
  await no('/api/activities/act-term/close', '/api/activities/[activityId]/close', { activityId: 'act-term' });
  await no('/api/instances/com.aura.terminal-1/stop', '/api/instances/[instanceId]/stop', { instanceId: 'com.aura.terminal-1' });
  // ui/command: focus, close, reload and rename of a protected window go out constrained (the desktop refuses them),
  // input and keys and lockScreen off are refused before they go out.
  for (const action of ['focusWindow', 'closeWindow', 'reloadWindow', 'renameWindow']) {
    assert.equal(delegatedUiCommand(action, { viewId: 'term-view' }, PROT), null, `${action}: allowed only under the server constraint`);
  }
  for (const [action, params] of [['sendKey', { key: 'Enter' }], ['typeText', { text: 'rm -rf' }], ['lockScreen', { mode: 'off' }]] as const) {
    assert.notEqual(delegatedUiCommand(action, params, PROT), null, `${action} refused`);
  }
});

test('the audit trails (both streams) refuse a delegated principal at the gate', async () => {
  const env = live();
  const who = await delegated(env);
  for (const q of ['', '?stream=interface', '?stream=admin']) {
    assert.equal(await refusedAs(env.w, who, `/api/admin/audit${q}`, '/api/admin/audit', {}, 'GET'), 403, `GET /api/admin/audit${q}`);
  }
});

test('a preview instance of the consumer never holds the installed app\'s grant', async () => {
  const env = live();
  env.w.grant();
  env.w.instances[`${CONSUMER}-1`] = { ...env.w.instances[`${CONSUMER}-1`]!, preview: { workspace: 'w1', startedAt: 'now' } } as never;
  assert.equal((await interfaceGrantCheck(consumer(), 'instance-token', SHELL, ADDRESS, env.w.grantDeps)).ref, null);
});

test('in-flight budgets: one grant holds at most its share; granted callers never crowd out owner-level notes', () => {
  dropGrantNotes();
  const g = (a: string, n: string) => ({ p: PERMISSION, a, ci: `${a}-1`, ins: 'i', pins: 'p', op: 'tools/call:x', n });
  const c = { instanceId: SHELL_1, method: 'POST', path: ADDRESS };
  for (let i = 0; i < MAX_IN_FLIGHT_PER_GRANT; i++) assert.equal(registerRelayNote(`h${i}`, c, { grant: g(CONSUMER, `a${i}`), userId: 'default' }), true);
  assert.equal(registerRelayNote('hx', c, { grant: g(CONSUMER, 'ax'), userId: 'default' }), false, 'one grant: no more than its share');
  assert.equal(registerRelayNote('hy', c, { grant: g('com.other.app', 'b0'), userId: 'default' }), true, 'another grant still can');
  // Fill the grant budget with many grants: an owner-level note still gets its place.
  let k = 0;
  for (let a = 0; registerRelayNote(`f${k}`, c, { grant: g(`io.flood${a}.app`, `f${k}`), userId: 'default' }); k++) if ((k + 1) % MAX_IN_FLIGHT_PER_GRANT === 0) a++;
  assert.ok(relayNotesInFlight() >= MAX_GRANT_IN_FLIGHT, 'the grant budget is full');
  assert.equal(registerRelayNote('agr1.owner.note', c), true, 'the owner\'s own call to the deputy is not refused');
  dropGrantNotes();
  releaseRelayNote('agr1.owner.note');
  assert.equal(relayNotesInFlight(), 0);
});

test('F4: App Host and WS relays: a note is single-use for its call, bound to caller, provider and operation, and dead once the socket or response ends', async () => {
  const env = live();
  installRelaySigner(() => env.signer);
  // The App Host router (an owner session) and the WS proxy (a verified principal) sign through the bridge.
  const host = relayClaimOf({ ...call, session: { userId: 'default', sid: 's-1' } });
  const ws = relayClaimOf({ ...call, method: 'POST', principal: { kind: 'user', userId: 'default', role: 'owner', sessionId: 's-2', verification: 'verified' } });
  assert.ok(host && ws);
  for (const note of [host, ws]) {
    assert.equal((await resolve(env, onward(note))).relayedFor, 'owner', 'while its call runs');
    assert.equal((await resolve(env, onward(note, 'aura1.shell2.mac'))).rejected?.reason, 'delegation-invalid', 'another provider instance');
    assert.equal((await resolve(env, onward(note, 'aura1.consumer.mac'))).rejected?.reason, 'delegation-invalid', 'another caller');
  }
  // An App Host session of a member, or an app's principal, never makes an owner-level note.
  const member = relayClaimOf({ ...call, session: { userId: 'member1' } });
  assert.equal((await resolve(env, onward(member))).rejected?.reason, 'delegation-invalid');
  // Another operation (not the delegated interface's call): no owner authority.
  const other = relayClaimOf({ ...call, path: '/', session: { userId: 'default' } });
  assert.equal((await resolve(env, onward(other))).rejected?.reason, 'delegation-invalid');
  // The socket closed / the response finished: dead at once, no reuse.
  releaseRelayOf(host);
  releaseRelayOf(ws);
  assert.equal((await resolve(env, onward(host))).rejected?.reason, 'delegation-invalid', 'App Host note after its response');
  assert.equal((await resolve(env, onward(ws))).rejected?.reason, 'delegation-invalid', 'WS note after its socket');
  releaseRelayOf(null);
  releaseRelayOf('not-a-note');
  for (const n of [member, other]) releaseRelayNote(n);
});

test('F4: both relay servers end the note with their call (source pin), and no interface grant ever rides them', () => {
  const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf-8');
  const hosts = read('../server/app-hosts.mjs');
  assert.match(hosts, /headers\.push\(RELAY_CLAIM_HEADER, relay\);\s*\/\/[^\n]*\n\s*res\.once\('close', \(\) => releaseRelayOf\(relay\)\);/, 'App Host HTTP: on the response close');
  assert.match(hosts, /extra\[RELAY_CLAIM_HEADER\] = relay;\s*\/\/[^\n]*\n\s*socket\.once\('close', \(\) => releaseRelayOf\(relay\)\);/, 'App Host upgrade: on the socket close');
  assert.match(read('../server/attach.mjs'), /upstreamHeaders\[RELAY_CLAIM_HEADER\] = relay;\s*\/\/[^\n]*\n\s*socket\.once\('close', \(\) => releaseRelayOf\(relay\)\);/, 'WS proxy: on the socket close');
  // A grant note is signed only by the proxy route (relayGrantNoteFor); the App Host and WS servers sign owner-level
  // claims only, so a revoke, an expiry or the switch going off has no open App Host / WS session to end there.
  for (const src of [hosts, read('../server/attach.mjs')]) assert.doesNotMatch(src, /relayGrantNoteFor|grant:/);
});
