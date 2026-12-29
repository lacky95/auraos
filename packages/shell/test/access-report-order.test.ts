// The access report decides on what `enforce` decides on: the state before the route runs, and only requests that
// reached the decision. Run through the real middleware (src/middleware.ts), with the kernel's live objects faked.
//
//   cd packages/shell && npx tsx --test test/access-report-order.test.ts
// @security-test access-enforce
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path, { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as core from '@aura/core';
import { GATEWAY_IDENTITY_HEADER } from '@aura/core/host-rules';
import type { AccessPrincipal } from '@aura/core';
import { accessGate, type GateDeps } from '../src/lib/access/enforce.ts';
import * as guard from '../src/lib/access/guard.ts';
import { createObserver, type ObserverManager } from '../src/lib/access/observer.ts';
import { AccessReport } from '../src/lib/access/report.ts';
import { ROUTE_ACCESS_MANIFEST as M } from '../src/lib/access/routeManifest.ts';
import { dispatchedMethods, handlersOf } from '../src/lib/access/resolve.ts';
import type { AccessEvent, AccessVia, RequestSnapshot } from '../src/lib/access/types.ts';
import { refreshAccessPolicy } from '../src/lib/access/policyMode.ts';
import { resetWriteGate } from '../src/lib/release/writeGate.ts';
import { enumerateRoutes } from './helpers/enumerateRoutes.ts';
import { getAccessPolicy, setAccessPolicy } from './helpers/accessPolicy.ts';

const root = path.resolve(dirname(fileURLToPath(import.meta.url)), '..');
const g = globalThis as unknown as Record<string | symbol, unknown>;
const APP = '__aura_app_manager__';
const AUTH = '__auraAuthServices';
const SYSTEM = Symbol.for('aura.system');

// ── the kernel's live objects ───────────────────────────────────────────────

const OWN = 'com.acme.notes-1';
const OTHER = 'com.other.app-1';
const token = (id: string) => `aura1.${Buffer.from(JSON.stringify({ i: id, n: 'n' })).toString('base64url')}.sig`;
const appOf = (id: string) => id.replace(/-\d+$/, '');
const running = new Set<string>();
const activities = new Map<string, { appId: string; parentInstanceId: string }>();
let started = 0;

const mgr = {
  tokens: {
    hasNonce: (id: string) => running.has(id),
    verify: (t: string) => { const id = [OWN, OTHER].find((i) => token(i) === t); return id && running.has(id) ? { instanceId: id } : null; },
  },
  getInstance: (id: string) => (running.has(id) ? { appId: appOf(id), instanceId: id } : undefined),
  getInstancesByApp: (appId: string) => [...running].filter((i) => appOf(i) === appId).map((instanceId) => ({ appId, instanceId })),
  getAllInstances: () => [...running].map((instanceId) => ({ appId: appOf(instanceId), instanceId })),
  getActivity: (id: string) => activities.get(id),
  getManifest: (id: string) => (['com.acme.notes', 'com.other.app'].includes(id) ? {} : undefined),
  isTrustedSystemCopy: () => false,
  registry: { getById: (id: string) => (['com.acme.notes', 'com.other.app'].includes(id) ? {} : undefined) },
  start: () => { started += 1; },
};
const authorizer = new core.Authorizer({
  grants: { get: async () => null } as never,
  declared: () => [],
  appBinding: async () => ({ scope: 'user', installationId: 'inst-1' }),
});
let mode = 'report';
let accepting = true;
let ready = true;
const handle = {
  isReady: () => ready, ready: Promise.resolve(), noteFirstRequest: () => undefined,
  status: () => ({ acceptingWrites: accepting }), acceptWrites: () => { accepting = true; },
};

// ── the middleware, and what the report counts ──────────────────────────────

type Next = () => Promise<Response>;
let onRequest: (ctx: unknown, next: Next) => Promise<Response>;
const events: AccessEvent[] = [];
const notes: string[] = [];
const saved = { add: AccessReport.prototype.add, note: AccessReport.prototype.note, env: { ...process.env }, g: [APP, AUTH, SYSTEM].map((k) => g[k]) };
let data: string;

before(async () => {
  data = mkdtempSync(join(tmpdir(), 'aura-report-order-'));
  process.env['AURA_DATA_DIR'] = data;
  process.env['AURA_COMPOSITION'] = 'server';   // no flight service
  AccessReport.prototype.add = function add(e) { events.push(e); };
  AccessReport.prototype.note = function note(n) { notes.push(n); };
  registerHooks({
    resolve: (specifier, context, next) => (specifier === 'astro:middleware'
      ? { url: 'data:text/javascript,export const defineMiddleware = (f) => f;', shortCircuit: true } : next(specifier, context)),
  });
  ({ onRequest } = await import('../src/middleware.ts') as unknown as { onRequest: typeof onRequest });
});
after(() => {
  AccessReport.prototype.add = saved.add;
  AccessReport.prototype.note = saved.note;
  process.env = saved.env;
  [APP, AUTH, SYSTEM].forEach((k, i) => { if (saved.g[i] === undefined) delete g[k]; else g[k] = saved.g[i]; });
  rmSync(data, { recursive: true, force: true });
});
beforeEach(() => {
  g[APP] = mgr;
  g[AUTH] = {
    version: Number.MAX_SAFE_INTEGER, authorizer, apiKeys: null,
    securityPolicy: { get: async () => ({ 'access-enforce': mode }), state: async () => ({ state: 'ok', policy: { 'access-enforce': mode } }) },
  };
  g[SYSTEM] = { handle };
  ready = true; accepting = true; started = 0;
  running.clear(); running.add(OWN); running.add(OTHER);
  activities.clear();
  activities.set(`${OWN}#a1`, { appId: 'com.acme.notes', parentInstanceId: OWN });
  activities.set(`${OTHER}#a1`, { appId: 'com.other.app', parentInstanceId: OTHER });
  events.length = 0; notes.length = 0;
  resetWriteGate();
});

interface Sent { status: number; body: string; ran: boolean; event: AccessEvent | undefined; notes: string[] }
async function send(call: { method: string; route: string; path: string; params?: Record<string, string>; auth?: string; headers?: Record<string, string> }, handler: () => unknown = () => undefined): Promise<Sent> {
  await refreshAccessPolicy({ force: true });
  events.length = 0; notes.length = 0;
  let ran = false;
  const url = new URL(call.path, 'http://shell');
  const request = new Request(url, { method: call.method, headers: { ...(call.auth ? { authorization: `Bearer ${call.auth}` } : {}), ...call.headers } });
  const r = await onRequest(
    { request, url, routePattern: call.route, params: call.params ?? {}, locals: {}, clientAddress: '127.0.0.1' },
    async () => { ran = true; const own = await handler(); return own instanceof Response ? own : new Response('{"done":true}', { status: 200 }); },
  );
  const body = await r.text();
  await new Promise((res) => setTimeout(res, 20));
  return { status: r.status, body, ran, event: events[0], notes: [...notes] };
}
/** The window's close route, whose handler removes the window and stops its instance. */
const close = (target: string, by: string) => send({
  method: 'POST', route: '/api/activities/[activityId]/close', path: `/api/activities/${encodeURIComponent(`${target}#a1`)}/close`,
  params: { activityId: encodeURIComponent(`${target}#a1`) }, auth: token(by),
}, () => { activities.delete(`${target}#a1`); running.delete(target); });

// ── 1. the state before the route ran ───────────────────────────────────────

test('an app closes its own window: enforce allows it, and report counts it as allowed, though the window is gone after it', async () => {
  for (mode of ['report', 'enforce']) {
    running.add(OWN); activities.set(`${OWN}#a1`, { appId: 'com.acme.notes', parentInstanceId: OWN });
    const r = await close(OWN, OWN);
    assert.deepEqual([r.status, r.ran, r.body], [200, true, '{"done":true}'], mode);
    assert.deepEqual([r.event?.decision, r.event?.reason, r.event?.wouldEnforce, r.event?.status, r.event?.appId], ['allow', 'own-instance', false, '2xx', 'com.acme.notes'], mode);
  }
});

test('an app closes another app\'s window: enforce refuses it, and report says so', async () => {
  mode = 'enforce';
  const refused = await close(OTHER, OWN);
  assert.deepEqual([refused.status, refused.ran, refused.event?.decision, refused.event?.reason, refused.event?.wouldEnforce], [403, false, 'deny', 'wrong-target', false]);
  mode = 'report';
  const served = await close(OTHER, OWN);
  assert.deepEqual([served.status, served.ran, served.event?.decision, served.event?.reason, served.event?.wouldEnforce], [200, true, 'deny', 'wrong-target', true]);
  assert.ok(!served.body.includes(OTHER), 'the answer is the route\'s own');
});

test('a window that was never there is still a wrong target', async () => {
  mode = 'report';
  activities.clear();
  const r = await close(OWN, OWN);
  assert.deepEqual([r.event?.decision, r.event?.reason, r.event?.wouldEnforce], ['deny', 'wrong-target', true]);
});

test('RP35-T1: a sidecar call names its instance in the path: another instance is a wrong target before and after, one that stops itself is not', async () => {
  mode = 'report';
  const sidecars = (target: string) => send({
    method: 'GET', route: '/api/instances/[instanceId]/sidecars', path: `/api/instances/${target}/sidecars`, params: { instanceId: target }, auth: token(OWN),
  }, () => { running.delete(target); });
  assert.equal((await sidecars(OTHER)).event?.reason, 'wrong-target');
  assert.notEqual((await sidecars(OWN)).event?.reason, 'wrong-target');
});

// ── 2. answered before anyone was identified ────────────────────────────────

const LIST = { method: 'POST', route: '/api/apps', path: '/api/apps', auth: token(OWN) };

test('503 before the caller is known (starting, writes held, the check failed): no would-deny, its own counter', async () => {
  for (mode of ['report', 'enforce']) {
    ready = false; (handle as { ready: Promise<unknown> }).ready = Promise.reject(new Error('no')); (handle.ready as Promise<unknown>).catch(() => undefined);
    const starting = await send(LIST);
    assert.deepEqual([starting.status, starting.ran, starting.event, starting.notes], [503, false, undefined, ['undecided|starting|/api/apps|POST']], mode);
    ready = true;

    accepting = false;
    const marker = core.releasePaths.dataLayout().writesHeld;
    mkdirSync(dirname(marker), { recursive: true }); writeFileSync(marker, '{}');
    resetWriteGate();
    const held = await send(LIST);
    assert.deepEqual([held.status, held.ran, held.event, held.notes], [503, false, undefined, ['undecided|writes-held|/api/apps|POST']], mode);
    rmSync(marker); accepting = true;

    delete g[APP];   // the caller can't be checked
    const failed = await send(LIST);
    assert.deepEqual([failed.status, failed.ran, failed.event, failed.notes], [503, false, undefined, ['undecided|check-failed|/api/apps|POST']], mode);
    assert.equal(JSON.parse(failed.body).error, 'access-unavailable');
    g[APP] = mgr;
  }
});

test('the counter holds closed labels only: no path, query or method of the request', async () => {
  mode = 'report';
  ready = false; (handle as { ready: Promise<unknown> }).ready = Promise.resolve();
  const kv = await send({ method: 'BREW', route: '/api/kv/[...path]', path: '/api/kv/os/private-key?token=query-secret', params: { path: 'os/private-key' } });
  assert.deepEqual([kv.status, kv.event, kv.notes], [503, undefined, ['undecided|starting|/api/kv/[...path]|OTHER']]);
  const page = await send({ method: 'GET', route: '/404', path: '/private-page?token=query-secret' });
  assert.deepEqual([page.status, page.event, page.notes], [503, undefined, ['undecided|starting|unmatched|GET']]);
});

test('a route that ran and answered 503 itself keeps its row: a served would-deny is never a counter', async () => {
  mode = 'report';
  const r = await send({
    method: 'POST', route: '/api/activities/[activityId]/close', path: `/api/activities/${encodeURIComponent(`${OTHER}#a1`)}/close`,
    params: { activityId: encodeURIComponent(`${OTHER}#a1`) }, auth: token(OWN),
  }, () => new Response('{}', { status: 503 }));
  assert.deepEqual([r.status, r.ran, r.event?.reason, r.event?.status, r.event?.wouldEnforce, r.notes], [503, true, 'wrong-target', '5xx', true, []]);
});

test('App Host gateway: a refusal keeps its row; a check that fails is the counter', async () => {
  for (mode of ['report', 'enforce']) {
    const call = { ...LIST, auth: undefined, headers: { [GATEWAY_IDENTITY_HEADER]: 'agw1.not.valid' } };
    const refused = await send(call);
    assert.deepEqual([refused.status, refused.ran, JSON.parse(refused.body).error], [401, false, 'gateway-identity-invalid'], mode);
    assert.deepEqual([refused.event?.decision, refused.event?.status, refused.notes], ['deny', '4xx', []], mode);

    delete g[APP];   // the gateway's check can't run
    const failed = await send(call);
    assert.deepEqual([failed.status, failed.ran, JSON.parse(failed.body).error], [503, false, 'access-unavailable'], mode);
    assert.deepEqual([failed.event, failed.notes], [undefined, ['undecided|check-failed|/api/apps|POST']], mode);
    g[APP] = mgr;
  }
});

test('an early refusal for access reasons still counts: 401 without a caller, in both modes', async () => {
  for (mode of ['report', 'enforce']) {
    const r = await send({ ...LIST, auth: undefined });
    assert.deepEqual([r.status, r.ran, r.event?.decision, r.event?.reason, r.event?.wouldEnforce], [401, false, 'deny', 'unauthenticated', mode === 'report'], mode);
    assert.deepEqual(r.notes.filter((n) => n.startsWith('undecided')), []);
  }
});

// ── fail-open ───────────────────────────────────────────────────────────────

test('an early decision that throws or hangs never reaches the response', async () => {
  const snap = {} as RequestSnapshot;
  assert.doesNotThrow(() => guard.decideBefore(snap, { observeRequest: () => undefined, decideBefore() { throw new Error('boom'); } }));
  assert.doesNotThrow(() => guard.decideBefore(snap, { observeRequest: () => undefined }), 'an older observer');
  assert.doesNotThrow(() => { guard.decideBefore(snap, null); guard.decideBefore(null, null); });
  mode = 'report';
  const { getActivity } = mgr;
  let unhandled = 0;
  const count = () => { unhandled += 1; };
  process.on('unhandledRejection', count);
  try {
    // Only the report's own lookup fails: the gate decides no rule here in report mode.
    mgr.getActivity = () => { throw new Error('boom'); };
    const r = await close(OWN, OWN);
    assert.deepEqual([r.status, r.ran, r.event, r.notes], [200, true, undefined, ['errors']]);
    // A slow route: the failed decision is there long before anyone asks for it.
    const slow = await send({
      method: 'POST', route: '/api/activities/[activityId]/close', path: '/api/activities/x/close', params: { activityId: 'x' }, auth: token(OTHER),
    }, () => new Promise((res) => setTimeout(res, 30)));
    assert.deepEqual([slow.status, slow.ran, slow.event, slow.notes], [200, true, undefined, ['errors']]);
  } finally { mgr.getActivity = getActivity; process.off('unhandledRejection', count); }
  assert.equal(unhandled, 0);

  running.add(OWN);
  const authorize = authorizer.authorize.bind(authorizer);
  authorizer.authorize = () => new Promise(() => undefined);
  try {
    const r = await send({ method: 'GET', route: '/api/apps', path: '/api/apps', auth: token(OWN) });
    assert.deepEqual([r.status, r.ran], [200, true], 'the route does not wait for the report');
  } finally { authorizer.authorize = authorize; }
});

// ── enforce, over the whole manifest ────────────────────────────────────────

test('every route: enforce decides the same with and without the early decision, which agrees with it and starts nothing', async () => {
  const prev = getAccessPolicy();
  const who: Array<[AccessPrincipal, AccessVia]> = [
    [{ kind: 'anonymous', verification: 'unverified' }, 'none'],
    [{ kind: 'instance', appId: 'com.acme.notes', instanceId: OWN, verification: 'verified' }, 'instance-token'],
    [{ kind: 'user', userId: 'default', role: 'owner', sessionId: 's', verification: 'verified' }, 'login-session'],
    [{ kind: 'operator', verification: 'verified' } as AccessPrincipal, 'operator-ticket'],
  ];
  let n = 0;
  try {
    for (const { route } of enumerateRoutes(path.join(root, 'src/pages')).routes) {
      if (!route.startsWith('/api/')) continue;
      for (const method of dispatchedMethods(handlersOf(M, route))) {
        if (method === 'OTHER') continue;
        for (const target of [OWN, OTHER]) {
          const params = Object.fromEntries([...route.matchAll(/\[(?:\.\.\.)?(\w+)\]/g)].map(([, p]) => [p!, p === 'activityId' ? `${target}#a1` : p === 'instanceId' || p === 'id' ? target : 'x']));
          const url = new URL(route.replace(/\[(?:\.\.\.)?(\w+)\]/g, (_, p: string) => encodeURIComponent(params[p]!)), 'http://shell');
          for (const [principal, via] of who) {
            const live: GateDeps = {
              authorizer, mgr: () => mgr as unknown as ObserverManager, services: () => null, redisReady: () => false, internalSecret: () => null,
              instanceOwner: () => null, principal: async () => ({ principal: principal as never, via }), mode: () => 'enforce',
            };
            const ctx = () => ({ request: new Request(url, { method }), url, routePattern: route, params });
            const decide = async () => {
              const r = await accessGate(ctx(), live);
              return { status: r.refused?.status ?? null, body: await r.refused?.text() ?? null, identity: r.identity, bodyVariant: r.bodyVariant };
            };
            const first = await decide();
            const { observeRequest, decideBefore: early } = createObserver({ deps: live, report: new AccessReport({ redis: () => null }) });
            const snap = { ...guard.snapshotOf(ctx()), ...(first.bodyVariant !== undefined ? { bodyVariant: first.bodyVariant } : {}) };
            snap.identity.verified = first.identity;
            early(snap);
            assert.deepEqual(await decide(), first, `${method} ${route}`);
            events.length = 0;
            // The route ran and left nothing behind.
            running.clear(); activities.clear();
            await observeRequest(Object.assign(snap, { status: 200 }));
            running.add(OWN); running.add(OTHER);
            for (const i of [OWN, OTHER]) activities.set(`${i}#a1`, { appId: appOf(i), parentInstanceId: i });
            assert.equal(events[0]?.decision === 'allow', first.status === null, `${method} ${route} for ${principal.kind} on ${target}: report ${events[0]?.decision}/${events[0]?.reason}, enforce ${first.status}`);
            n += 1;
          }
        }
      }
    }
  } finally { setAccessPolicy(prev); }
  assert.ok(n > 1000, `${n} decisions`);
  assert.equal(started, 0, 'no app was started');
});
