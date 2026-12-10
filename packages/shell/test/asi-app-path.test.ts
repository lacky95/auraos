// ASI for apps (ADR 0043): the ticket route at the edge and in the kernel,
// the desktop's redeem, the Shell's AuraChannel handler (ticket misuse: other
// app, reuse, expiry, other operation) and that nothing but the ASI
// operations of the contract leaf is reachable (no ANDI presentation, no
// development launcher).
//
//   cd packages/shell && npx tsx --test test/asi-app-path.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dom } from './dom.ts';
import { Authorizer, DecisionTickets, DECISION_TICKET_TTL_MS, type InstancePrincipal } from '@aura/core';
import type { GatewayIdentityClaim } from '@aura/core';
import { GATEWAY_IDENTITY_HEADER } from '@aura/core/host-rules';
import { signGatewayClaim } from '../server/gateway-identity.mjs';
import { createDecide } from '../src/lib/access/decide.ts';
import { enforceGateway } from '../src/lib/access/gatewayCaller.ts';
import { concreteRule, type ObserverManager } from '../src/lib/access/observer.ts';
import { ROUTE_ACCESS_MANIFEST } from '../src/lib/access/routeManifest.ts';
import { authorizeShellMessage, type ChannelSender } from '../src/lib/auraChannelShell.ts';
import { issueAsiTicket, redeemAsiTicket, isTicketableOperation, type AsiTicketDeps } from '../src/lib/asiTickets.ts';
import {
  answerAsiRequest, liveRedeem, ASI_CHAIN_BUDGET_MS, ASI_REDEEM_TIMEOUT_MS, MAX_ASI_TARGET_LENGTH, type AsiChannelDeps,
} from '../src/lib/asiChannel.ts';

const nc = await import('../src/lib/nativeConnectors.ts');
const w = dom as unknown as Record<string, unknown>;

const APPS: Record<string, string[]> = {
  'com.ex.monitor': ['asi.os.read'],
  'com.ex.plain': [],
  'com.aura.settings': ['asi.os.read'],
};
const authorizer = new Authorizer({
  grants: { get: async () => null } as never,
  declared: (id) => APPS[id],
  appBinding: async () => ({ scope: 'system', installationId: 'inst-1' }),
});
const inst = (appId: string, userId = 'default'): InstancePrincipal => ({ kind: 'instance', appId, instanceId: `${appId}-1`, userId, verification: 'verified' });

function setup(clock = { t: 1_000 }) {
  const tickets = new DecisionTickets({ authorize: (p, a) => authorizer.authorize(p, a), now: () => clock.t });
  let caller: InstancePrincipal | null = inst('com.ex.monitor');
  let owner: { userId: string } | null = { userId: 'default' };
  const deps: AsiTicketDeps = {
    gatewayInstance: () => caller,
    tickets,
    ownerSession: async () => owner,
  };
  return {
    clock, deps,
    as: (p: InstancePrincipal | null) => { caller = p; },
    owner: (o: { userId: string } | null) => { owner = o; },
    ticket: async (op: string) => {
      const r = await issueAsiTicket(new Request('http://s/x', { method: 'POST' }), op, deps);
      return { status: r.status, body: await r.json() as Record<string, unknown> };
    },
    /** The desktop's redeem, naming the sending window's app and instance (default: the monitor's own) and the operation. */
    redeem: async (ticket: unknown, expected: Record<string, unknown> = {}) => {
      const body = { ticket, appId: 'com.ex.monitor', instanceId: 'com.ex.monitor-1', operation: 'describe', ...expected };
      const r = await redeemAsiTicket(new Request('http://s/api/os/asi/redeem', { method: 'POST', body: JSON.stringify(body) }), deps);
      return { status: r.status, body: await r.json() as Record<string, unknown> };
    },
  };
}

// ── the leaf table is the only list ────────────────────────────────────────

test('ticketable operations are exactly the contract leaf\'s permission table', () => {
  assert.equal(isTicketableOperation('describe'), true);
  assert.equal(isTicketableOperation('os.info'), true);
  for (const op of ['presentation.apply', 'presentation.subscribe', 'session.info', 'launch', 'aura-native-dev', 'toString', '__proto__', '', 7]) {
    assert.equal(isTicketableOperation(op), false, String(op));
  }
});

// ── the edge: the route access manifest through the App Host gateway ───────

const ORIGIN = 'http://monitorabcd--desk.example:3000';
const live: Record<string, { appId: string; instanceId: string }> = {
  'com.ex.monitor-1': { appId: 'com.ex.monitor', instanceId: 'com.ex.monitor-1' },
  'com.ex.plain-1': { appId: 'com.ex.plain', instanceId: 'com.ex.plain-1' },
};
const mgr = {
  tokens: { hasNonce: () => false, verify: () => null },
  getInstance: (id: string) => live[id],
  getInstancesByApp: () => [],
  getManifest: (id: string) => (APPS[id] ? { permissions: APPS[id] } : undefined),
} as unknown as ObserverManager;
const decide = createDecide({ authorizer });

function gatewayCtx(appId: string, op: string) {
  const path = `/api/os/asi/ticket/${op}`;
  const iat = Math.floor(Date.now() / 1000);
  const claim: GatewayIdentityClaim = {
    v: 1, appId, installationId: 'inst-1', instanceId: `${appId}-1`, label: 'monitorabcd', slot: 1,
    origin: ORIGIN, userId: 'default', method: 'POST', path, iat, exp: iat + 30,
  } as GatewayIdentityClaim;
  const url = new URL(path, 'http://127.0.0.1:3000');
  const request = new Request(url, { method: 'POST', headers: { [GATEWAY_IDENTITY_HEADER]: signGatewayClaim(claim), 'content-type': 'application/json' }, body: '{}' });
  return { request, url, routePattern: '/api/os/asi/ticket/[operation]', params: { operation: op } };
}

test('edge: the ticket route needs the operation\'s ASI permission, declared; unknown operations are refused', async () => {
  assert.equal(await enforceGateway(gatewayCtx('com.ex.monitor', 'os.info'), { mgr, decide }), null);
  assert.equal(await enforceGateway(gatewayCtx('com.ex.monitor', 'describe'), { mgr, decide }), null);
  assert.equal((await enforceGateway(gatewayCtx('com.ex.plain', 'os.info'), { mgr, decide }))?.status, 403, 'undeclared: never auto-granted');
  for (const op of ['presentation.apply', 'aura-native-dev', 'os.reboot']) {
    assert.equal((await enforceGateway(gatewayCtx('com.ex.monitor', op), { mgr, decide }))?.status, 403, op);
  }
});

test('manifest rows: the ticket is the gateway\'s app permission (every mode); the redeem is the desktop login only', () => {
  const r = ROUTE_ACCESS_MANIFEST.routes;
  const t = r['/api/os/asi/ticket/[operation]']?.methods?.POST;
  assert.deepEqual(t?.allow, ['app-permission'], 'never the owner through a trusted UI');
  assert.deepEqual(t?.credentials, ['gateway']);
  assert.equal(t?.guard, 'rule');
  const snap = (op: string) => ({ params: { operation: op } }) as never;
  assert.deepEqual(concreteRule(t!, snap('os.info'), inst('com.ex.monitor'), null).permissions, ['asi.os.read']);
  assert.deepEqual(concreteRule(t!, snap('presentation.apply'), inst('com.ex.monitor'), null).permissions, ['asi.<operation>'], 'unresolved: refused');
  const red = r['/api/os/asi/redeem']?.methods?.POST;
  assert.deepEqual(red?.allow, ['owner']);
  assert.deepEqual(red?.credentials, ['login-session']);
  assert.equal(red?.guard, 'rule');
});

// ── the kernel route and the redeem ─────────────────────────────────────────

test('ticket: issued to an instance holding asi.os.read; refused without it, without the gateway, for unknown operations', async () => {
  const s = setup();
  const ok = await s.ticket('os.info');
  assert.equal(ok.status, 201);
  assert.match(String(ok.body.ticket), /^dt1\./);
  s.as(inst('com.ex.plain'));
  const no = await s.ticket('os.info');
  assert.deepEqual([no.status, no.body.error, no.body.permission], [403, 'permission-denied', 'asi.os.read']);
  s.as(null);
  assert.equal((await s.ticket('os.info')).status, 403, 'only through the App Host gateway');
  s.as(inst('com.ex.monitor'));
  assert.equal((await s.ticket('presentation.apply')).status, 404);
  assert.equal((await s.ticket('aura-native-dev')).status, 404);
});

test('redeem: the desktop owner only, once, for the user the instance acts for', async () => {
  const s = setup();
  const t = String((await s.ticket('describe')).body.ticket);
  s.owner(null);
  assert.equal((await s.redeem(t)).status, 401, 'no login session (an app, also through a trusted UI)');
  s.owner({ userId: 'default' });
  assert.deepEqual(await s.redeem(t), { status: 200, body: { appId: 'com.ex.monitor', instanceId: 'com.ex.monitor-1', operation: 'describe' } });
  assert.equal((await s.redeem(t)).status, 404, 'spent');
  const other = String((await s.ticket('describe')).body.ticket);
  s.owner({ userId: 'someone-else' });
  assert.equal((await s.redeem(other)).status, 404, 'another user\'s instance');
  s.owner({ userId: 'default' });
  assert.equal((await s.redeem(other)).status, 200, 'that attempt did not spend it: its own desktop still can');
});

test('redeem: a ticket is spent only for its own app, instance and operation; the request must name them', async () => {
  const s = setup();
  const t = String((await s.ticket('os.info')).body.ticket);
  assert.equal((await s.redeem(t, { appId: 'com.ex.plain', operation: 'os.info' })).status, 404, 'another app');
  assert.equal((await s.redeem(t, { instanceId: 'com.ex.monitor-2', operation: 'os.info' })).status, 404, 'another instance');
  assert.equal((await s.redeem(t, { operation: 'describe' })).status, 404, 'another operation');
  for (const bad of [{ appId: '' }, { instanceId: 7 }, { operation: 'presentation.apply' }, { appId: 'x'.repeat(300) }]) {
    assert.equal((await s.redeem(t, { operation: 'os.info', ...bad })).status, 400, JSON.stringify(bad).slice(0, 40));
  }
  assert.equal((await s.redeem(t, { operation: 'os.info' })).status, 200, 'none of those spent it');
});

// ── the Shell's AuraChannel handler ─────────────────────────────────────────

const frame = (appId: string, instanceId: string | null = `${appId}-1`) =>
  ({ window: {}, origin: `http://${appId}.test`, appId, instanceId, system: false, element: {} });
const sender = (appId: string, direct = true, instanceId?: string | null): ChannelSender<unknown> =>
  ({ endpoint: 'app', frame: frame(appId, instanceId === undefined ? `${appId}-1` : instanceId), direct });

type Refusal = { ok: false; refusal: { code: string; category: string; message: string } };
/**
 * A Shell bound to the kernel of `s` and a fake provider serving `host.target`
 * (`host.refuse` answers every call with that refusal instead).
 */
function shell(s: ReturnType<typeof setup>, host: { target: string; refuse?: Refusal | null } = { target: 'os-1' }) {
  const sent: Array<{ operation: string; target: string | undefined; timeoutMs: number }> = [];
  const redeemed: Array<{ expected: Record<string, unknown>; timeoutMs: number }> = [];
  const deps: AsiChannelDeps = {
    redeem: async (ticket, expected, timeoutMs) => {
      redeemed.push({ expected: { ...expected }, timeoutMs });
      const r = await s.redeem(ticket, { ...expected });
      return r.status === 200 ? r.body as never : null;
    },
    call: async (operation, target, timeoutMs) => {
      sent.push({ operation, target, timeoutMs });
      if (host.refuse) return host.refuse as never;
      if (operation === 'describe') return { ok: true, value: { target: { id: host.target, kind: 'os-instance', label: 'h' } } as never };
      if (target !== host.target) return { ok: false, refusal: { code: 'unknown-target', category: 'not-found', message: 'no such target' } } as never;
      return { ok: true, value: { target: { id: target, kind: 'os-instance', label: 'h' }, prettyName: 'Fedora' } as never };
    },
    targetCache: { id: null },
  };
  return { deps, sent, redeemed, host };
}

test('handler: only an App Host window itself may send aura.asi.request', () => {
  const ctx = { nativeRuntime: true };
  assert.equal(authorizeShellMessage('aura.asi.request', sender('com.ex.monitor'), {}, ctx), true);
  assert.equal(authorizeShellMessage('aura.asi.request', sender('com.ex.monitor', false), {}, ctx), false, 'nested frame');
  assert.equal(authorizeShellMessage('aura.asi.request', { endpoint: 'embedded-app', frame: frame('com.host'), direct: false }, {}, ctx), false);
  assert.equal(authorizeShellMessage('aura.asi.request', { endpoint: 'shell', frame: null, direct: true }, {}, ctx), false);
  assert.equal(authorizeShellMessage('aura.asi.result', sender('com.ex.monitor'), {}, ctx), false, 'results go to apps only');
});

test('handler: the app\'s own ticket for this operation reaches the host, with the described target', async () => {
  const s = setup();
  const sh = shell(s);
  const ticket = String((await s.ticket('os.info')).body.ticket);
  const a = await answerAsiRequest({ operation: 'os.info', ticket, params: {} }, sender('com.ex.monitor'), sh.deps);
  assert.equal(a.ok, true);
  assert.deepEqual(sh.sent.map(({ operation, target }) => ({ operation, target })), [{ operation: 'describe', target: undefined }, { operation: 'os.info', target: 'os-1' }]);
  assert.deepEqual(sh.redeemed[0]?.expected, { appId: 'com.ex.monitor', instanceId: 'com.ex.monitor-1', operation: 'os.info' }, 'the frame\'s app and instance');
});

test('handler: the described target is kept for the page; a new provider (unknown-target) or no answer drops it', async () => {
  const s = setup();
  const sh = shell(s);
  const ask = async () => {
    const ticket = String((await s.ticket('os.info')).body.ticket);
    return answerAsiRequest({ operation: 'os.info', ticket }, sender('com.ex.monitor'), sh.deps);
  };
  assert.equal((await ask()).ok, true);
  assert.equal((await ask()).ok, true);
  assert.deepEqual(sh.sent.map((x) => x.operation), ['describe', 'os.info', 'os.info'], 'described once');
  // The provider was replaced: its target is new. Described again, once, and the call succeeds.
  sh.host.target = 'os-2';
  sh.sent.length = 0;
  const a = await ask();
  assert.equal(a.ok, true);
  assert.deepEqual(sh.sent.map((x) => `${x.operation}:${x.target ?? ''}`), ['os.info:os-1', 'describe:', 'os.info:os-2']);
  assert.equal(sh.deps.targetCache.id, 'os-2');
  // No answer from the host: the cache is dropped, the next call describes again.
  sh.host.refuse = { ok: false, refusal: { code: 'provider-unavailable', category: 'unavailable', message: 'no answer' } };
  assert.equal((await ask()).ok, false);
  assert.equal(sh.deps.targetCache.id, null);
  sh.host.refuse = null;
  sh.sent.length = 0;
  assert.equal((await ask()).ok, true);
  assert.deepEqual(sh.sent.map((x) => x.operation), ['describe', 'os.info']);
  // An app's own describe refreshes it too.
  sh.host.target = 'os-3';
  const d = String((await s.ticket('describe')).body.ticket);
  assert.equal((await answerAsiRequest({ operation: 'describe', ticket: d }, sender('com.ex.monitor'), sh.deps)).ok, true);
  assert.equal(sh.deps.targetCache.id, 'os-3');
});

test('handler: an explicit params.target goes to the provider as is; a foreign one is the provider\'s unknown-target, and never poisons the cache', async () => {
  const s = setup();
  const sh = shell(s);
  const ask = async (target: unknown) => {
    const ticket = String((await s.ticket('os.info')).body.ticket);
    return answerAsiRequest({ operation: 'os.info', ticket, params: { target } }, sender('com.ex.monitor'), sh.deps);
  };
  assert.equal((await ask('os-1')).ok, true);
  assert.deepEqual(sh.sent.map((x) => `${x.operation}:${x.target}`), ['os.info:os-1'], 'no describe when the app names the target');
  const foreign = await ask('someone-elses-machine');
  assert.equal(foreign.ok ? 'ok' : foreign.refusal.code, 'unknown-target');
  assert.equal(sh.deps.targetCache.id, null, 'an app-named target is never cached');
  // Malformed targets are refused before the ticket is redeemed (it stays usable).
  const ticket = String((await s.ticket('os.info')).body.ticket);
  for (const target of [7, '', 'x'.repeat(MAX_ASI_TARGET_LENGTH + 1), null]) {
    const a = await answerAsiRequest({ operation: 'os.info', ticket, params: { target } }, sender('com.ex.monitor'), sh.deps);
    assert.equal(a.ok ? 'ok' : a.refusal.code, 'invalid-request', String(target).slice(0, 20));
  }
  const max = await answerAsiRequest({ operation: 'os.info', ticket, params: { target: 'x'.repeat(MAX_ASI_TARGET_LENGTH) } }, sender('com.ex.monitor'), sh.deps);
  assert.equal(max.ok ? 'ok' : max.refusal.code, 'unknown-target', 'the longest allowed target reaches the provider, with the unspent ticket');
});

test('handler: the whole chain stays inside its budget (well under the SDK deadline)', async () => {
  assert.ok(ASI_CHAIN_BUDGET_MS <= 6_000 && ASI_CHAIN_BUDGET_MS < 8_000);
  const clock = { t: 1_000 };
  const s = setup(clock);
  const sh = shell(s);
  const slow = { ...sh.deps, now: () => clock.t };
  // A slow redeem eats into the budget: the provider gets only what is left.
  slow.redeem = async (ticket, expected, timeoutMs) => {
    const r = await sh.deps.redeem(ticket, expected, timeoutMs);
    clock.t += 1_500;
    return r;
  };
  slow.call = async (operation, target, timeoutMs) => {
    const r = await sh.deps.call(operation, target, timeoutMs);
    clock.t += 1_000;
    return r;
  };
  let ticket = String((await s.ticket('os.info')).body.ticket);
  assert.equal((await answerAsiRequest({ operation: 'os.info', ticket }, sender('com.ex.monitor'), slow)).ok, true);
  assert.ok(sh.redeemed[0]!.timeoutMs <= ASI_REDEEM_TIMEOUT_MS);
  assert.deepEqual(sh.sent.map((x) => x.timeoutMs), [ASI_CHAIN_BUDGET_MS - 1_500, ASI_CHAIN_BUDGET_MS - 2_500]);
  // A redeem that used the whole budget: nothing reaches the host.
  slow.redeem = async (t2, expected, timeoutMs) => {
    const r = await sh.deps.redeem(t2, expected, timeoutMs);
    clock.t += ASI_CHAIN_BUDGET_MS;
    return r;
  };
  sh.sent.length = 0;
  sh.deps.targetCache.id = null;
  ticket = String((await s.ticket('os.info')).body.ticket);
  const late = await answerAsiRequest({ operation: 'os.info', ticket }, sender('com.ex.monitor'), slow);
  assert.equal(late.ok ? 'ok' : late.refusal.code, 'provider-unavailable');
  assert.equal(sh.sent.length, 0);
});

test('liveRedeem: a redeem that never answers is aborted at its timeout', async () => {
  const realFetch = globalThis.fetch;
  let body: Record<string, unknown> | null = null;
  globalThis.fetch = ((_url: unknown, init: RequestInit = {}) => new Promise((_resolve, reject) => {
    body = JSON.parse(String(init.body));
    init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
  })) as typeof fetch;
  try {
    const t0 = Date.now();
    assert.equal(await liveRedeem('dt1.x', { appId: 'a', instanceId: 'a-1', operation: 'os.info' }, 50), null);
    assert.ok(Date.now() - t0 < 1_000);
    assert.deepEqual(body, { ticket: 'dt1.x', appId: 'a', instanceId: 'a-1', operation: 'os.info' });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('handler: ticket misuse is permission-denied and never reaches the host', async () => {
  const clock = { t: 1_000 };
  const s = setup(clock);
  const sh = shell(s);
  const code = async (data: Record<string, unknown>, from = 'com.ex.monitor') => {
    const a = await answerAsiRequest(data, sender(from), sh.deps);
    return a.ok ? 'ok' : a.refusal.code;
  };
  // Another app's window, or another window (instance) of the same app, sends app A's ticket.
  let t = String((await s.ticket('os.info')).body.ticket);
  assert.equal(await code({ operation: 'os.info', ticket: t }, 'com.ex.plain'), 'permission-denied', 'other app');
  assert.equal((await answerAsiRequest({ operation: 'os.info', ticket: t }, sender('com.ex.monitor', true, 'com.ex.monitor-2'), sh.deps)).ok, false, 'other instance');
  assert.equal((await answerAsiRequest({ operation: 'os.info', ticket: t }, sender('com.ex.monitor', true, null), sh.deps)).ok, false, 'a frame without a known instance');
  assert.equal((await answerAsiRequest({ operation: 'os.info', ticket: t }, sender('com.ex.monitor', false), sh.deps)).ok, false, 'nested in the window');
  assert.equal(await code({ operation: 'os.info', ticket: t }), 'ok', 'none of those burnt it: its own window still can');
  // Spent twice.
  t = String((await s.ticket('os.info')).body.ticket);
  assert.equal(await code({ operation: 'os.info', ticket: t }), 'ok');
  assert.equal(await code({ operation: 'os.info', ticket: t }), 'permission-denied', 'reuse');
  // Expired.
  t = String((await s.ticket('os.info')).body.ticket);
  clock.t += DECISION_TICKET_TTL_MS;
  assert.equal(await code({ operation: 'os.info', ticket: t }), 'permission-denied', 'expired');
  // Another operation.
  t = String((await s.ticket('describe')).body.ticket);
  assert.equal(await code({ operation: 'os.info', ticket: t }), 'permission-denied', 'other operation');
  // No ticket, a made-up one.
  assert.equal(await code({ operation: 'os.info' }), 'permission-denied');
  assert.equal(await code({ operation: 'os.info', ticket: 'dt1.' + 'A'.repeat(32) }), 'permission-denied');
  assert.deepEqual(sh.sent.filter((x) => x.operation === 'os.info').length, 2, 'only the two valid calls reached the host');
});

test('handler: ANDI presentation and the development launcher are unreachable', async () => {
  const s = setup();
  const sh = shell(s);
  const t = String((await s.ticket('describe')).body.ticket);
  for (const operation of ['presentation.apply', 'presentation.close', 'presentation.subscribe', 'launch', 'aura-native-dev']) {
    const a = await answerAsiRequest({ operation, ticket: t, interface: 'andi', params: { scene: {} } }, sender('com.ex.monitor'), sh.deps);
    assert.equal(a.ok ? 'ok' : a.refusal.code, 'unsupported-operation', operation);
  }
  assert.equal(sh.sent.length, 0);
  // The ticket was not spent by those: it still works for its own operation.
  assert.equal((await answerAsiRequest({ operation: 'describe', ticket: t }, sender('com.ex.monitor'), sh.deps)).ok, true);
});

test('asiCall: the request on the host bridge is always interface asi, at version 2, falling back to the operation\'s version', async () => {
  const seen: Array<Record<string, unknown>> = [];
  type Args = { request: string; onSuccess: (r: string) => void; onFailure: (c: number, m: string) => void };
  w.auraNativeQuery = (a: Args) => {
    const req = JSON.parse(a.request);
    seen.push(req);
    if (req.version === 2) a.onFailure(400, JSON.stringify({ code: 'unsupported-version', message: 'v1 host' }));
    else a.onSuccess(JSON.stringify({ interface: 'asi', version: 1, provider: { id: 'p', version: '1', title: 'P' }, target: { id: 'os-1', kind: 'os-instance', label: 'h' }, capabilities: { 'os.info': 'supported' } }));
    return seen.length;
  };
  const r = await nc.asiCall('describe', undefined);
  assert.equal(r.ok, true);
  assert.deepEqual(r.ok && 'modules' in r.value ? r.value.modules : null, ['os'], 'read into the ASI 2 view');
  assert.deepEqual(seen.map((q) => `${q.interface}:${q.version}:${q.operation}`), ['asi:2:describe', 'asi:1:describe']);
  delete w.auraNativeQuery;
  const none = await nc.asiCall('os.info', 'os-1');
  assert.deepEqual(none.ok ? null : none.refusal.code, 'provider-unavailable');
});

test('asiCall: a host failure that is not an ASI refusal reaches the app as a fixed message, never the host\'s text', async () => {
  type Args = { request: string; onSuccess: (r: string) => void; onFailure: (c: number, m: string) => void };
  w.auraNativeQuery = (a: Args) => { a.onFailure(500, 'CefQuery: internal /home/user/secret path'); return 1; };
  try {
    const r = await nc.asiCall('describe', undefined);
    assert.equal(r.ok, false);
    assert.deepEqual(r.ok ? null : [r.refusal.code, r.refusal.message], ['provider-unavailable', 'no ASI answer from the native host']);
  } finally {
    delete w.auraNativeQuery;
  }
});

test('asiCall: the timeout bounds the whole call, version fallback included', async () => {
  type Args = { request: string; onSuccess: (r: string) => void; onFailure: (c: number, m: string) => void };
  let n = 0;
  w.auraNativeQuery = (a: Args) => {
    n++;
    // Version 2 is refused only after a while; version 1 never answers.
    if (JSON.parse(a.request).version === 2) setTimeout(() => a.onFailure(400, JSON.stringify({ code: 'unsupported-version', message: 'v1' })), 40);
    return n;
  };
  try {
    const t0 = Date.now();
    const r = await nc.asiCall('os.info', 'os-1', 100);
    const took = Date.now() - t0;
    assert.equal(r.ok ? 'ok' : r.refusal.code, 'provider-unavailable');
    assert.equal(n, 2, 'it did fall back');
    assert.ok(took < 300, `one budget for both requests (${took} ms)`);
  } finally {
    delete w.auraNativeQuery;
  }
});

test('the Shell About dialog stays at version 1 against a version-2 host', async () => {
  type Args = { request: string; onSuccess: (r: string) => void; onFailure: (c: number, m: string) => void };
  const seen: string[] = [];
  const TARGET = { id: 'os-1', kind: 'os-instance', label: 'h' };
  w.auraNativeQuery = (a: Args) => {
    const q = JSON.parse(a.request);
    seen.push(`${q.interface}:${q.version}:${q.operation}`);
    if (q.interface !== 'asi') { a.onFailure(400, JSON.stringify({ code: 'unsupported-interface', message: '' })); return 1; }
    // A version-2 host: answers both versions, with the shapes of the version asked.
    if (q.operation === 'describe') {
      a.onSuccess(JSON.stringify(q.version === 1
        ? { interface: 'asi', version: 1, provider: { id: 'p', version: '2', title: 'P' }, target: TARGET, capabilities: { 'os.info': 'supported' } }
        : { interface: 'asi', version: 2, provider: { id: 'p', version: '2', title: 'P' }, target: TARGET, modules: ['os'], operations: { 'os.info': 'available' } }));
    } else {
      a.onSuccess(JSON.stringify({ target: TARGET, prettyName: 'Fedora Linux 45', kernelName: 'Linux', kernelRelease: '7.2', hostname: 'h', chassis: 'vm',
        ...(q.version === 2 ? { architecture: 'x86_64', uptimeSeconds: 5 } : {}) }));
    }
    return 1;
  };
  try {
    // Exactly what AboutDialog.loadNativeHost asks.
    const c = await nc.discover();
    assert.equal(c.asi.status, 'available');
    const info = await nc.asiOsInfo(c.asi.status === 'available' ? c.asi.describe.target.id : '');
    assert.equal(info?.prettyName, 'Fedora Linux 45');
    assert.deepEqual(seen.filter((x) => x.startsWith('asi:')), ['asi:1:describe', 'asi:1:os.info'], 'ASI 1 requests only');
  } finally {
    delete w.auraNativeQuery;
  }
});
