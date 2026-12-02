// ASI for apps (ADR 0043): the ticket route at the edge and in the kernel,
// the desktop's redeem, the Shell's AuraChannel handler (ticket misuse: other
// app, reuse, expiry, other operation) and that nothing but the ASI
// operations of the contract leaf is reachable (no ADI presentation, no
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
import { answerAsiRequest, type AsiChannelDeps } from '../src/lib/asiChannel.ts';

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
    redeem: async (ticket: unknown) => {
      const r = await redeemAsiTicket(new Request('http://s/api/os/asi/redeem', { method: 'POST', body: JSON.stringify({ ticket }) }), deps);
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
  assert.equal((await s.redeem(other)).status, 404, 'and it was spent by that attempt');
});

// ── the Shell's AuraChannel handler ─────────────────────────────────────────

const frame = (appId: string) => ({ window: {}, origin: `http://${appId}.test`, appId, system: false, element: {} });
const sender = (appId: string, direct = true): ChannelSender<unknown> => ({ endpoint: 'app', frame: frame(appId), direct });

function shell(s: ReturnType<typeof setup>) {
  const sent: Array<{ operation: string; target: string | undefined }> = [];
  const deps: AsiChannelDeps = {
    redeem: async (ticket) => { const r = await s.redeem(ticket); return r.status === 200 ? r.body as never : null; },
    call: async (operation, target) => {
      sent.push({ operation, target });
      return operation === 'describe'
        ? { ok: true, value: { target: { id: 'os-1', kind: 'os-instance', label: 'h' } } as never }
        : { ok: true, value: { target: { id: target, kind: 'os-instance', label: 'h' }, prettyName: 'Fedora' } as never };
    },
  };
  return { deps, sent };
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
  assert.deepEqual(sh.sent, [{ operation: 'describe', target: undefined }, { operation: 'os.info', target: 'os-1' }]);
});

test('handler: ticket misuse is permission-denied and never reaches the host', async () => {
  const clock = { t: 1_000 };
  const s = setup(clock);
  const sh = shell(s);
  const code = async (data: Record<string, unknown>, from = 'com.ex.monitor') => {
    const a = await answerAsiRequest(data, sender(from), sh.deps);
    return a.ok ? 'ok' : a.refusal.code;
  };
  // Another app's window sends app A's ticket.
  let t = String((await s.ticket('os.info')).body.ticket);
  assert.equal(await code({ operation: 'os.info', ticket: t }, 'com.ex.plain'), 'permission-denied', 'other app');
  assert.equal(await code({ operation: 'os.info', ticket: t }), 'permission-denied', 'and that attempt spent it');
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
  assert.deepEqual(sh.sent.filter((x) => x.operation === 'os.info').length, 1, 'only the one valid call reached the host');
});

test('handler: ADI presentation and the development launcher are unreachable', async () => {
  const s = setup();
  const sh = shell(s);
  const t = String((await s.ticket('describe')).body.ticket);
  for (const operation of ['presentation.apply', 'presentation.close', 'presentation.subscribe', 'launch', 'aura-native-dev']) {
    const a = await answerAsiRequest({ operation, ticket: t, interface: 'adi', params: { scene: {} } }, sender('com.ex.monitor'), sh.deps);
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
