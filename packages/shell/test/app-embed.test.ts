// D104 `apps.embed`: the restricted app-embed cookie on the App Host router
// (real sockets, a fake target app and registry, the decisions injected): the
// target's opt-in, the frame-ancestors seam, the grant and login session
// re-checked per request, a revoke closing the frame's sockets; and the embed
// handoff route (lib/appView.ts requestAppEmbed) with fakes.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import * as core from '@aura/core';
import { RELAY_CLAIM_HEADER } from '@aura/core/relay-claim';
import { createAppHostRouter } from '../server/app-hosts.mjs';
import { createAppHostAuth } from '../server/app-host-auth.mjs';
import { createAppView, createGrantFollower } from '../server/app-view.mjs';
import { requestAppEmbed, requestAppView, type AppViewRouteDeps } from '../src/lib/appView.ts';
import { setAccessPolicy } from './helpers/accessPolicy.ts';

// App Host routing and its own checks, not the access policy (that is access-enforce.test.ts): these ran in
// `report`, the default before the fail-closed hotfix (2026-11-30), and keep running there explicitly.
setAccessPolicy('report');

const listen = (s: http.Server) =>
  new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));

const BASE = 'desk.example';
process.env.AURA_DESKTOP_HOSTS = BASE;
const HOST = `board1--${BASE}`;
const ORIGIN = `http://${HOST}`;
const DASH_ORIGIN = `http://dash1--${BASE}`;
const DASH_ORIGIN2 = `http://dash2--${BASE}`;
const T_INSTALL = '22222222-2222-4222-8222-222222222222';
const C_INSTALL = '44444444-4444-4444-8444-444444444444';
const CONSUMER = 'com.example.dash';
const TARGET = 'com.example.board';
const SID = 'sess-1';

const seen: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders }> = [];
const upstream = http.createServer((req, res) => {
  seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers });
  if (req.url === '/events') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: 1\n\n'); return; }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('board');
});
// The target's socket stays open until either side ends it.
upstream.on('upgrade', (req, socket) => {
  seen.push({ method: 'UPGRADE', url: req.url ?? '', headers: req.headers });
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
  socket.on('error', () => {});
});
const appPort = await listen(upstream);

const scope = { kind: 'user', userId: 'default' } as const;
const slotOf = (slot: number, label: string, instanceId: string | null) => ({ slot, label, instanceId, assignedAt: instanceId ? 1 : null });
const rec = (appId: string, installationId: string, ls: string[]) => ({
  installationId, appId, instanceScope: scope, baseName: ls[0], state: 'active', slots: ls.map((l, i) => slotOf(i + 1, l, appId)), createdAt: 1,
});
const live = (instanceId: string) => ({ instanceId, port: appPort, state: 'resumed', inPool: false, sandbox: 'proot', upstreamHost: '127.0.0.1' });

const labels: Record<string, any> = {
  board1: { status: 'active', record: rec(TARGET, T_INSTALL, ['board1']), slot: slotOf(1, 'board1', TARGET) },
};
const records: Record<string, any> = { [TARGET]: labels.board1.record, [CONSUMER]: rec(CONSUMER, C_INSTALL, ['dash1', 'dash2']) };
const apps = [{ manifest: { id: TARGET, name: 'Board', componentType: 'activity', hosts: [] }, instances: [live(TARGET)] }];
let sessionOk: boolean;
const svc = {
  registry: { resolveLabel: async (l: string) => labels[l] ?? { status: 'unknown' } },
  sessionLive: async (sid: string, userId: string) => (sessionOk && sid === SID && userId === 'default' ? { role: 'owner' } : false),
};

let manifests: Record<string, any>;
let installations: Record<string, string | null>;
let grants: Record<string, any>;   // permission → the consumer's record for TARGET
let ownerOk: boolean;
const view = createAppView({
  access: { appAccessTargetRefusal: core.appAccessTargetRefusal, appAccessCounts: core.appAccessCounts },
  manifest: (id) => manifests[id],
  scope: (id) => (manifests[id] ? (manifests[id].scopeId ?? 'user') : undefined),
  trustedSystemCopy: (id) => manifests[id]?.scopeId === 'system',
  installation: async (id) => installations[id] ?? null,
  grant: async (_c, _t, permission = 'apps.view') => grants[permission] ?? null,
  ownerLive: async (u) => ownerOk && u === 'default',
  listGrants: async () => Object.values(grants).filter(Boolean),
  labels: async (appId, installationId) => (records[appId]?.installationId === installationId ? records[appId].slots.map((s: any) => s.label) : []),
});

// The follower on a fake bus: `changed()` stands in for core's permissions:changed.
const listeners = new Set<(ev: any) => void>();
const follower = createGrantFollower((fn) => { listeners.add(fn); return () => listeners.delete(fn); });
const changed = (ev: any) => { for (const fn of [...listeners]) fn(ev); };

let nowMs = 1_000_000;
const auth = createAppHostAuth({ secret: Buffer.alloc(32, 7), now: () => nowMs });
const env = { AURA_DESKTOP_HOSTS: BASE };
const router = createAppHostRouter({ appsList: async () => apps, services: async () => svc, auth, env, appView: view, grantFollower: follower });
const front = http.createServer((_req, res) => res.end('desktop'));
// Without an 'upgrade' listener Node hands an Upgrade request to 'request': the router must see it as an upgrade.
front.on('upgrade', (_req, socket) => socket.end('HTTP/1.1 418 Desktop\r\n\r\n'));
router.attach(front);
const port = await listen(front);
after(() => { for (const s of [upstream, front]) { s.closeAllConnections?.(); s.close(); } });

const GRANTED_AT = 1_700_000_000_000;
const embedGrant = (over: Record<string, unknown> = {}) => ({
  subject: { kind: 'app', id: CONSUMER }, permission: 'apps.embed', scope: core.appTargetScope(TARGET, T_INSTALL),
  installationId: C_INSTALL, appScope: 'user', grantedAt: GRANTED_AT, ...over,
});
beforeEach(() => {
  manifests = {
    [CONSUMER]: { id: CONSUMER, name: 'Dash', permissions: ['apps.embed'], scopeId: 'user' },
    [TARGET]: { id: TARGET, name: 'Board', permissions: [], scopeId: 'user', composition: { embed: 'allow' } },
  };
  installations = { [CONSUMER]: C_INSTALL, [TARGET]: T_INSTALL };
  grants = { 'apps.embed': embedGrant() };
  ownerOk = true;
  sessionOk = true;
  seen.length = 0;
});

type Reply = { status: number; body: string; headers: http.IncomingHttpHeaders };
function req(host: string, path = '/', headers: Record<string, string> = {}, method = 'GET', body?: string, abortAfterMs = 0) {
  return new Promise<Reply>((resolve, reject) => {
    const r = http.request({ port, path, method, agent: false, headers: { host, ...headers } }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b, headers: res.headers }));
      res.on('error', () => resolve({ status: res.statusCode ?? 0, body: b, headers: res.headers }));
      res.on('close', () => resolve({ status: res.statusCode ?? 0, body: b, headers: res.headers }));
    });
    r.on('error', reject);
    if (abortAfterMs) setTimeout(() => r.destroy(), abortAfterMs);
    r.end(body);
  });
}
/** A WebSocket handshake that stays open: resolves with what came back and whether the router closed it. */
function openSocket(path: string, headers: Record<string, string>) {
  const sock = net.connect(port, '127.0.0.1');
  let buf = '';
  let closed = false;
  sock.on('data', (d) => { buf += d; });
  sock.on('close', () => { closed = true; });
  sock.on('error', () => {});
  const extra = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('');
  sock.write(`GET ${path} HTTP/1.1\r\nHost: ${HOST}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n${extra}\r\n`);
  return { sock, text: () => buf, closed: () => closed };
}
const until = async (cond: () => boolean, ms = 1500) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  return cond();
};

const issueEmbed = (over: Record<string, unknown> = {}) => auth.issueCode({
  aud: ORIGIN, label: 'board1', installationId: T_INSTALL, appId: TARGET, slot: 1, userId: 'default', sid: SID,
  returnPath: '/b/1', sessionExpiresAt: nowMs + core.APP_EMBED_CREDENTIAL_TTL_MS,
  appEmbed: { by: CONSUMER, byInstallation: C_INSTALL, grantedAt: GRANTED_AT }, ...over,
} as never).code;

async function embedCookie(): Promise<string> {
  // A browser redeems it in the frame (Fetch Metadata and all).
  const r = await req(HOST, `/_aura/handoff?code=${issueEmbed()}&next=%2Fb%2F1`, { 'sec-fetch-site': 'same-site', 'sec-fetch-dest': 'iframe' });
  assert.equal(r.status, 303);
  assert.equal(r.headers.location, '/b/1');
  const c = String(r.headers['set-cookie']![0]);
  assert.match(c, /^aura_app_appembed=[^;]+; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Lax$/);
  return c.split(';')[0]!;
}
const fullCookie = () => {
  const entry = { claim: { v: 1, jti: 'x', aud: ORIGIN, label: 'board1', installationId: T_INSTALL, appId: TARGET, slot: 1, userId: 'default', sid: SID, returnPath: '/', iat: nowMs, exp: nowMs + 60_000 }, sessionExpiresAt: null };
  return `aura_app=${auth.sealCookie(entry as never).value}`;
};
const ancestors = (r: Reply) => String(r.headers['content-security-policy'] ?? '');

// ── the router ─────────────────────────────────────────────────────────────

test('an embed code redeems in the browser to a restricted cookie; the frame works as the user, marked for the target', async () => {
  const cookie = await embedCookie();
  const r = await req(HOST, '/b/1', { cookie, 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'same-site' });
  assert.equal(r.status, 200);
  assert.equal(r.body, 'board');
  const h = seen.at(-1)!.headers;
  assert.equal(h['x-aura-access'], 'embed');
  assert.equal(h['x-aura-access-by'], CONSUMER);
  assert.equal(h.cookie, undefined, 'the app-embed cookie never reaches the target');
  assert.equal(h['x-aura-owner-ssr'], undefined);
  // Unlike a view: the user works in it (its own same-origin writes pass the usual browser boundary).
  const w = await req(HOST, '/api/cards', { cookie, origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'content-length': '2' }, 'POST', '{}');
  assert.equal(w.status, 200);
  assert.equal(seen.at(-1)!.method, 'POST');
});

test('frame-ancestors: exactly the shell, self and the granted consumer\'s App Host origins, never the target\'s own policy', async () => {
  const cookie = await embedCookie();
  const r = await req(HOST, '/', { cookie, 'sec-fetch-dest': 'iframe' });
  assert.equal(ancestors(r), `frame-ancestors 'self' http://${BASE} ${DASH_ORIGIN} ${DASH_ORIGIN2}`);
  // A sub-resource never renders as a framed document: no grant lookup needed, no consumer listed.
  const js = await req(HOST, '/app.js', { cookie, 'sec-fetch-dest': 'script' });
  assert.equal(ancestors(js), `frame-ancestors 'self' http://${BASE}`);
});

test('frame-ancestors follow the grant on any sign-in: the user\'s own window of the target is embeddable only while granted', async () => {
  const cookie = fullCookie();
  assert.match(ancestors(await req(HOST, '/', { cookie, 'sec-fetch-dest': 'iframe' })), new RegExp(DASH_ORIGIN.replace(/\./g, '\\.')));
  grants = {};
  assert.equal(ancestors(await req(HOST, '/', { cookie, 'sec-fetch-dest': 'iframe' })), `frame-ancestors 'self' http://${BASE}`);
});

test('no opt-in, no embed: the target\'s frame-ancestors never list a consumer and the app-embed cookie stops', async () => {
  const cookie = await embedCookie();
  manifests[TARGET] = { ...manifests[TARGET], composition: { view: 'allow' } };
  const r = await req(HOST, '/', { cookie, 'sec-fetch-dest': 'iframe' });
  assert.equal(r.status, 403);
  assert.match(r.body, /No longer shown here/);
  assert.equal(ancestors(r), `frame-ancestors http://${BASE}`);
  // Without the app-embed cookie, the user's own sign-in opens it, but no other app may frame it.
  const own = await req(HOST, '/', { cookie: fullCookie(), 'sec-fetch-dest': 'iframe' });
  assert.equal(own.status, 200);
  assert.equal(ancestors(own), `frame-ancestors 'self' http://${BASE}`);
  assert.equal(seen.at(-1)!.headers['x-aura-access'], undefined, 'the own sign-in is no embed');
});

test('owner decision 2: a stale app-embed cookie never falls back to the full sign-in (HTTP, stream, WebSocket, gateway mux)', async () => {
  const cookie = await embedCookie();
  const both = `${cookie}; ${fullCookie()}`;
  // While it stands, the app-embed authorization decides even with the full cookie beside it.
  assert.equal((await req(HOST, '/', { cookie: both })).status, 200);
  assert.equal(seen.at(-1)!.headers['x-aura-access'], 'embed');
  grants = {};   // revoked
  seen.length = 0;
  const page = await req(HOST, '/', { cookie: both });
  assert.equal(page.status, 403);
  assert.match(page.body, /No longer shown here/);
  const xhr = await req(HOST, '/api/cards', { cookie: both, origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'content-length': '2' }, 'POST', '{}');
  assert.equal(xhr.status, 403);
  const sse = await req(HOST, '/events', { cookie: both, accept: 'text/event-stream' });
  assert.equal(sse.status, 403);
  const gw = await req(HOST, '/_aura/os/api/apps', { cookie: both });
  assert.equal(gw.status, 403);
  for (const path of ['/ws', '/_aura/os/sse-mux']) {
    const s = openSocket(path, { Cookie: both, Origin: ORIGIN });
    assert.ok(await until(() => s.closed()), path);
    assert.match(s.text(), /^HTTP\/1\.1 401/, path);
  }
  assert.equal(seen.length, 0, 'nothing reached the target on the full sign-in');
});

test('the cookie stands on the grant AND the login session, re-checked per request', async () => {
  const cookie = await embedCookie();
  const cases: Array<[string, () => void]> = [
    ['revoked', () => { grants = {}; }],
    ['re-granted', () => { grants = { 'apps.embed': embedGrant({ grantedAt: GRANTED_AT + 1 }) }; }],
    ['consumer reinstalled', () => { installations[CONSUMER] = 'another'; }],
    ['target reinstalled', () => { grants = { 'apps.embed': embedGrant({ scope: core.appTargetScope(TARGET, 'old') }) }; }],
    ['permission dropped', () => { manifests[CONSUMER] = { ...manifests[CONSUMER], permissions: [] }; }],
    ['opt-in withdrawn', () => { manifests[TARGET] = { ...manifests[TARGET], composition: { embed: 'deny' } }; }],
    ['signed out', () => { sessionOk = false; }],
    ['not the owner', () => { ownerOk = false; }],
    ['only a view grant', () => { grants = { 'apps.view': { ...embedGrant(), permission: 'apps.view' } }; }],
  ];
  for (const [name, change] of cases) {
    change();
    const r = await req(HOST, '/', { cookie });
    assert.equal(r.status, 403, name);
    assert.match(r.body, /No longer shown here/, name);
    // restore
    grants = { 'apps.embed': embedGrant() };
    installations[CONSUMER] = C_INSTALL;
    manifests[CONSUMER] = { ...manifests[CONSUMER], permissions: ['apps.embed'] };
    manifests[TARGET] = { ...manifests[TARGET], composition: { embed: 'allow' } };
    sessionOk = true;
    ownerOk = true;
    assert.equal((await req(HOST, '/', { cookie })).status, 200, `${name}: restored`);
  }
});

test('a revoked grant redeems no embed code; a view or full code is no embed code', async () => {
  const code = issueEmbed();
  grants = {};
  const r = await req(HOST, `/_aura/handoff?code=${code}`);
  assert.equal(r.status, 403);
  assert.equal(r.headers['set-cookie'], undefined);
  assert.throws(() => auth.issueCode({
    aud: ORIGIN, label: 'board1', installationId: T_INSTALL, appId: TARGET, slot: 1, userId: 'default', sid: SID, returnPath: '/',
    view: { by: CONSUMER, byInstallation: C_INSTALL, grantedAt: 1 }, appEmbed: { by: CONSUMER, byInstallation: C_INSTALL, grantedAt: 1 },
  } as never), /malformed app-embed claim/);
});

test('an app-embed cookie never reads as a full, embed or view sign-in, nor under another name', async () => {
  const cookie = await embedCookie();
  const value = cookie.split('=').slice(1).join('=');
  for (const name of ['aura_app', 'aura_app_embed', 'aura_app_view']) {
    const r = await req(HOST, '/', { cookie: `${name}=${value}` });
    assert.equal(r.status, 401, name);
  }
  assert.equal(seen.length, 0);
});

test('revoke closes the embedded frame\'s WebSocket (and only on a change that ends it)', async () => {
  const cookie = await embedCookie();
  const s = openSocket('/ws', { Cookie: cookie, Origin: ORIGIN });
  assert.ok(await until(() => /101 Switching/.test(s.text())), 'socket open');
  assert.equal(follower.size(), 1);
  // Another app's change, or one that leaves the grant standing, keeps it open.
  changed({ subjectKind: 'app', subjectId: 'com.example.other', permission: 'apps.embed', change: 'revoked' });
  changed({ subjectKind: 'app', subjectId: CONSUMER, permission: 'notifications.popup', change: 'revoked' });
  changed({ subjectKind: 'app', subjectId: CONSUMER, permission: 'apps.view', change: 'granted' });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(s.closed(), false);
  grants = {};
  changed({ subjectKind: 'app', subjectId: CONSUMER, permission: 'apps.embed', change: 'revoked' });
  assert.ok(await until(() => s.closed()), 'the router closed the socket on revoke');
  assert.ok(await until(() => follower.size() === 0), 'unfollowed');
  // A reconnect on the same cookie is refused.
  const again = openSocket('/ws', { Cookie: cookie, Origin: ORIGIN });
  assert.ok(await until(() => again.closed()));
  assert.match(again.text(), /^HTTP\/1\.1 401/);
});

test('revoke ends an embedded frame\'s event stream too', async () => {
  const cookie = await embedCookie();
  let ended = false;
  const r = http.request({ port, path: '/events', agent: false, headers: { host: HOST, cookie, accept: 'text/event-stream' } }, (res) => {
    res.on('data', () => {});
    res.on('close', () => { ended = true; });
    res.on('error', () => { ended = true; });
  });
  r.on('error', () => { ended = true; });
  r.end();
  assert.ok(await until(() => seen.some((x) => x.url === '/events')));
  assert.ok(await until(() => follower.size() === 1));
  grants = {};
  changed({ subjectKind: 'app', subjectId: CONSUMER, permission: 'apps.embed', change: 'revoked' });
  assert.ok(await until(() => ended), 'the stream ended');
});

test('an embedded frame\'s socket needs the target\'s own Origin (a consumer page can\'t open it)', async () => {
  const cookie = await embedCookie();
  const s = openSocket('/ws', { Cookie: cookie, Origin: DASH_ORIGIN });
  assert.ok(await until(() => s.closed()));
  assert.match(s.text(), /^HTTP\/1\.1 403/);
  assert.equal(seen.length, 0);
});

test('a write from the consuming page into the target is refused (browser boundary)', async () => {
  const cookie = await embedCookie();
  const r = await req(HOST, '/api/cards', { cookie, origin: DASH_ORIGIN, 'sec-fetch-site': 'same-site', 'content-type': 'application/json', 'content-length': '2' }, 'POST', '{}');
  assert.equal(r.status, 403);
  assert.equal(seen.length, 0);
});

// ── review M1 + M3: gateway streams follow the grant; no owner relay claim on a delegated socket ──

test('M1: a gateway stream opened from an embedded frame ends on revoke', async () => {
  let shellSaw = false;
  const fakeShell = http.createServer((req, res) => {
    shellSaw = true;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: 1\n\n');
  });
  const shellPortNow = await listen(fakeShell);
  const prevPort = process.env['SHELL_PORT'];
  process.env['SHELL_PORT'] = String(shellPortNow);
  try {
    const cookie = await embedCookie();
    let ended = false;
    const r = http.request({ port, path: '/_aura/os/api/apps/events', agent: false, headers: { host: HOST, cookie, accept: 'text/event-stream' } }, (res) => {
      res.on('data', () => {});
      res.on('close', () => { ended = true; });
      res.on('error', () => { ended = true; });
    });
    r.on('error', () => { ended = true; });
    r.end();
    assert.ok(await until(() => shellSaw, 3000), 'the gateway stream reached the shell');
    await new Promise((x) => setTimeout(x, 50));
    assert.equal(ended, false, 'open while granted');
    grants = {};
    changed({ subjectKind: 'app', subjectId: CONSUMER, permission: 'apps.embed', change: 'revoked' });
    assert.ok(await until(() => ended), 'the revoke ended the gateway stream');
  } finally {
    if (prevPort === undefined) delete process.env['SHELL_PORT']; else process.env['SHELL_PORT'] = prevPort;
    fakeShell.closeAllConnections?.();
    fakeShell.close();
  }
});

test('M3: an embedded frame\'s WebSocket (and request) carries no owner relay claim; the owner\'s own still does', async () => {
  const g = globalThis as Record<symbol, unknown>;
  const KEY = Symbol.for('aura.relay.sign');
  const prev = g[KEY];
  g[KEY] = (call: { method: string }) => `test-claim-${call.method}`;
  try {
    const cookie = await embedCookie();
    const s = openSocket('/ws', { Cookie: cookie, Origin: ORIGIN });
    assert.ok(await until(() => /101 Switching/.test(s.text())));
    assert.equal(seen.at(-1)!.method, 'UPGRADE');
    assert.equal(seen.at(-1)!.headers[RELAY_CLAIM_HEADER], undefined, 'no relay claim behind an embed');
    s.sock.destroy();
    await req(HOST, '/', { cookie });
    assert.equal(seen.at(-1)!.headers[RELAY_CLAIM_HEADER], undefined);
    const own = openSocket('/ws', { Cookie: fullCookie(), Origin: ORIGIN });
    assert.ok(await until(() => /101 Switching/.test(own.text())));
    assert.equal(seen.at(-1)!.headers[RELAY_CLAIM_HEADER], 'test-claim-GET', 'the owner\'s own socket keeps it');
    own.sock.destroy();
  } finally {
    if (prev === undefined) delete g[KEY]; else g[KEY] = prev;
  }
});

// ── the handoff route ──────────────────────────────────────────────────────

const PAGE = { kind: 'instance', appId: CONSUMER, instanceId: CONSUMER, userId: 'default', verification: 'verified' } as const;
const CLAIM = { origin: DASH_ORIGIN, label: 'dash1', sid: SID, userId: 'default' };
function routeDeps(over: Partial<AppViewRouteDeps> = {}, principal: any = PAGE, via = 'gateway') {
  const created: any[] = [];
  const granted: any[] = [];
  const issued: any[] = [];
  let approved = false;
  const deps: AppViewRouteDeps = {
    store: {
      create: async (input: any) => { created.push(input); return { ok: true, record: { id: 'appr_1', expiresAt: 1, display: input.display, ...input } }; },
      consume: async () => (approved ? { ok: true, record: { id: 'appr_1', decidedBy: { kind: 'user', userId: 'default', sessionId: 's', fresh: false } } } : { ok: false, reason: 'wrong-state' }),
    } as any,
    appName: (id) => manifests[id]?.name ?? null,
    audit: async () => undefined,
    tickets: { peek: async () => null, claim: async () => null },
    resolve: async () => ({ principal, via } as any),
    view,
    grants: {
      get: async (_s, permission) => grants[permission] ?? null,
      grant: async (subject, permission, opts) => {
        granted.push({ subject, permission, opts });
        grants[permission] = { subject, permission, scope: opts.scope, installationId: opts.installationId, appScope: opts.appScope, grantedAt: 5 };
        return { record: grants[permission] };
      },
    },
    registry: {
      listForApp: async (id) => (records[id] ? [records[id]] : []),
      resolveLabel: async (l) => labels[l] ?? { status: 'unknown' },
    },
    issueCode: (input) => { issued.push(input); return { code: 'c'.repeat(43), expiresAt: 2 }; },
    now: () => 1000,
    gatewayClaim: () => CLAIM,
    sessionLive: async (sid, userId) => sessionOk && sid === SID && userId === 'default',
    ...over,
  };
  return { deps, created, granted, issued, approve: () => { approved = true; } };
}
const post = (body: unknown, headers: Record<string, string> = {}) => new Request(`${DASH_ORIGIN}/_aura/os/api/app-hosts/embed`, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
});

test('route: granted → a one-time handoff into the target\'s App Host for this browser, bound to the grant and the login session', async () => {
  const t = routeDeps();
  const r = await requestAppEmbed(post({ appId: TARGET, path: '/b/1' }), t.deps);
  assert.equal(r.status, 200);
  const b = await r.json() as any;
  assert.equal(b.host, HOST);
  assert.equal(b.origin, ORIGIN);
  assert.equal(b.url, `${ORIGIN}/_aura/handoff?code=${'c'.repeat(43)}&next=%2Fb%2F1`);
  assert.deepEqual(t.issued[0].appEmbed, { by: CONSUMER, byInstallation: C_INSTALL, grantedAt: GRANTED_AT });
  assert.equal(t.issued[0].sid, SID);
  assert.equal(t.issued[0].view, undefined);
  assert.equal(t.issued[0].returnPath, '/b/1');
  assert.equal(t.issued[0].sessionExpiresAt, 1000 + core.APP_EMBED_CREDENTIAL_TTL_MS);
});

test('route: ungranted → 202 needs-approval (click, apps.embed); approving grants it pinned to both installations', async () => {
  grants = {};
  const t = routeDeps();
  const r = await requestAppEmbed(post({ appId: TARGET }), t.deps);
  assert.equal(r.status, 202);
  const b = await r.json() as any;
  assert.equal(b.action, 'apps.embed');
  assert.equal(b.level, 'session');
  assert.equal(b.permission, 'apps.embed');
  assert.match(b.hint, /aura grant perms com\.example\.dash apps\.embed --target com\.example\.board/);
  assert.match(t.created[0].display.title, /Let Dash show Board inside it/);
  assert.ok(t.created[0].display.details.some((d: string) => /can't read or change what the frame shows/.test(d)));
  assert.equal(core.APPROVAL_CLASS['apps.embed'], 'deferrable');
  t.approve();
  const again = await requestAppEmbed(post({ appId: TARGET }, { 'x-aura-approval': `apr_${'a'.repeat(22)}` }), t.deps);
  assert.equal(again.status, 200);
  assert.equal(t.granted[0].permission, 'apps.embed');
  assert.deepEqual(t.granted[0].opts.scope, { kind: 'app', id: TARGET, installationId: T_INSTALL });
  assert.equal(t.granted[0].opts.installationId, C_INSTALL);
  assert.equal(t.issued[0].appEmbed.grantedAt, 5);
});

test('route: a target that does not opt in is refused before anything is asked, naming composition.embed', async () => {
  for (const composition of [undefined, { view: 'allow' }, { embed: 'deny' }]) {
    manifests[TARGET] = { ...manifests[TARGET], composition };
    grants = {};
    const t = routeDeps();
    const r = await requestAppEmbed(post({ appId: TARGET }), t.deps);
    assert.equal(r.status, 403, JSON.stringify(composition));
    const b = await r.json() as any;
    assert.equal(b.details.refusal, 'target-not-opted-in');
    assert.equal(b.manifestField, 'composition.embed');
    assert.equal(b.holder, 'target');
    assert.doesNotMatch(b.hint, /aura grant/);
    assert.equal(t.created.length, 0, 'no approval is asked');
  }
});

test('route: only a page through its gateway, with a live login session; never a server token, the owner or a sidecar', async () => {
  for (const [principal, via] of [
    [PAGE, 'instance-token'],
    [{ kind: 'user', userId: 'default', verification: 'verified' }, 'login-session'],
  ] as const) {
    const r = await requestAppEmbed(post({ appId: TARGET }), routeDeps({}, principal, via).deps);
    assert.equal(r.status, 403, via);
    assert.equal((await r.json() as any).details.refusal, 'page-only');
  }
  const noClaim = await requestAppEmbed(post({ appId: TARGET }), routeDeps({ gatewayClaim: () => null }).deps);
  assert.equal((await noClaim.json() as any).details.refusal, 'page-only');
  sessionOk = false;
  assert.equal((await requestAppEmbed(post({ appId: TARGET }), routeDeps().deps)).status, 401);
  // The view route points an embed request to the page.
  const v = await requestAppView(new Request('http://aura-shell:3000/api/app-hosts/view', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ appId: TARGET, desktop: BASE, level: 'embed' }),
  }), routeDeps({}, PAGE, 'instance-token').deps);
  assert.equal((await v.json() as any).details.refusal, 'page-only');
});

test('route: owner decision 3: embed is the owner\'s in the alpha; a member\'s consumer page is refused before anything is asked', async () => {
  ownerOk = false;   // the page's user is a member, not the enabled owner
  grants = {};
  const t = routeDeps();
  const r = await requestAppEmbed(post({ appId: TARGET }), t.deps);
  assert.equal(r.status, 403);
  const b = await r.json() as any;
  assert.equal(b.details.refusal, 'owner-only');
  assert.equal(b.category, 'not-grantable');
  assert.doesNotMatch(b.hint, /aura grant/);
  assert.equal(t.created.length, 0, 'no approval is asked');
  assert.equal(t.issued.length, 0);
  // And a member holding a code (never issued to one) redeems nothing: accessLive admits only the live owner.
  grants = { 'apps.embed': embedGrant() };
  const code = issueEmbed();
  const red = await req(HOST, `/_aura/handoff?code=${code}`);
  assert.equal(red.status, 403);
  assert.equal(red.headers['set-cookie'], undefined);
});

test('route: not declared, owner targets, self, bad paths', async () => {
  manifests[CONSUMER] = { ...manifests[CONSUMER], permissions: ['apps.view'] };
  let b = await (await requestAppEmbed(post({ appId: TARGET }), routeDeps().deps)).json() as any;
  assert.equal(b.details.refusal, 'not-declared');
  assert.match(b.hint, /"apps\.embed" to permissions\[\]/);
  manifests[CONSUMER] = { ...manifests[CONSUMER], permissions: ['apps.embed'] };
  manifests['com.aura.settings'] = { id: 'com.aura.settings', name: 'Settings', permissions: [], scopeId: 'system', composition: { embed: 'allow' } };
  b = await (await requestAppEmbed(post({ appId: 'com.aura.settings' }), routeDeps().deps)).json() as any;
  assert.equal(b.details.refusal, 'target-not-allowed');
  b = await (await requestAppEmbed(post({ appId: CONSUMER }), routeDeps().deps)).json() as any;
  assert.equal(b.details.refusal, 'target-self');
  for (const path of ['//evil.example/', 'https://evil.example/', '/_aura/handoff', 42]) {
    const r = await requestAppEmbed(post({ appId: TARGET, path }), routeDeps().deps);
    assert.equal(r.status, 400, String(path));
  }
});
