import { EventEmitter } from 'node:events';
// D104 `apps.embed` with one embed origin per consumer × target installation (owner decision 12): the App
// Host router over real sockets with a fake registry (two consumers, each with its own embed label resolving
// to the target's slot-1 instance), the app-embed cookie bound to exactly its consumer, never a full sign-in on
// an embed origin, frame-ancestors per consumer, top-level navigation refused, revoke ending only that
// consumer's frame and sockets while the other consumer and the owner's own window keep working; the label
// sweep on revoke; and the embed handoff route (lib/appView.ts requestAppEmbed) with fakes.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import * as core from '@aura/core';
import { RELAY_CLAIM_HEADER } from '@aura/core/relay-claim';
import { createAppHostRouter } from '../server/app-hosts.mjs';
import { createAppHostAuth } from '../server/app-host-auth.mjs';
import { createAppView, createGrantFollower, sweepEmbedLabels, watchEmbedLabels } from '../server/app-view.mjs';
import { requestAppEmbed, requestAppView, type AppViewRouteDeps } from '../src/lib/appView.ts';
import { setAccessPolicy } from './helpers/accessPolicy.ts';

// App Host routing and its own checks, not the access policy (that is access-enforce.test.ts): these ran in
// `report`, the default before the fail-closed hotfix (2026-11-30), and keep running there explicitly.
setAccessPolicy('report');

const listen = (s: http.Server) =>
  new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));

const BASE = 'desk.example';
process.env.AURA_DESKTOP_HOSTS = BASE;
const T_LABEL = 'board1';
const HOST = `${T_LABEL}--${BASE}`;            // the target's own origin (the owner's window)
const ORIGIN = `http://${HOST}`;
const T_INSTALL = '22222222-2222-4222-8222-222222222222';
const A = 'com.example.dash';
const A_INSTALL = '44444444-4444-4444-8444-444444444444';
const B = 'com.example.wall';
const B_INSTALL = '55555555-5555-4555-8555-555555555555';
const TARGET = 'com.example.board';
const SID = 'sess-1';
const A_ORIGIN = `http://dash1--${BASE}`;
const A_ORIGIN2 = `http://dash2--${BASE}`;
const B_ORIGIN = `http://wall1--${BASE}`;
const A_LABEL = 'ea0000000000000000001';
const B_LABEL = 'eb0000000000000000001';
const A_HOST = `${A_LABEL}--${BASE}`;
const B_HOST = `${B_LABEL}--${BASE}`;
const A_EMBED = `http://${A_HOST}`;
const B_EMBED = `http://${B_HOST}`;

const seen: Array<{ method: string; url: string; host: string; headers: http.IncomingHttpHeaders }> = [];
const upstream = http.createServer((req, res) => {
  seen.push({ method: req.method ?? '', url: req.url ?? '', host: String(req.headers['x-forwarded-host'] ?? ''), headers: req.headers });
  if (req.url === '/events') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: 1\n\n'); return; }
  if (req.url === '/spill') {
    res.writeHead(200, { 'content-type': 'text/html', 'referrer-policy': 'no-referrer', 'set-cookie': ['wide=1; Path=/; Domain=desk.example', 'own=1; Path=/'] });
    return res.end('spill');
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('board');
});
upstream.on('upgrade', (req, socket) => {
  seen.push({ method: 'UPGRADE', url: req.url ?? '', host: String(req.headers['x-forwarded-host'] ?? ''), headers: req.headers });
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
const records: Record<string, any> = {
  [TARGET]: rec(TARGET, T_INSTALL, [T_LABEL]), [A]: rec(A, A_INSTALL, ['dash1', 'dash2']), [B]: rec(B, B_INSTALL, ['wall1']),
};
const bindingOf = (consumer: string, inst: string) => ({ targetAppId: TARGET, targetInstallationId: T_INSTALL, consumerAppId: consumer, consumerInstallationId: inst });
// The registry as the router sees it: the target's label, and one embed label per consumer (retirable).
let retiredLabels: Set<string>;
const resolveLabel = async (l: string) => {
  if (retiredLabels.has(l)) return { status: 'retired', tombstone: { label: l } };
  if (l === T_LABEL) return { status: 'active', record: records[TARGET], slot: records[TARGET].slots[0] };
  if (l === A_LABEL) return { status: 'active', record: records[TARGET], slot: records[TARGET].slots[0], embed: bindingOf(A, A_INSTALL) };
  if (l === B_LABEL) return { status: 'active', record: records[TARGET], slot: records[TARGET].slots[0], embed: bindingOf(B, B_INSTALL) };
  return { status: 'unknown' };
};
const apps = [{ manifest: { id: TARGET, name: 'Board', componentType: 'activity', hosts: [] }, instances: [live(TARGET)] }];
let sessionOk: boolean;
const svc = {
  registry: { resolveLabel },
  sessionLive: async (sid: string, userId: string) => (sessionOk && sid === SID && userId === 'default' ? { role: 'owner' } : false),
};

let manifests: Record<string, any>;
let installations: Record<string, string | null>;
let grants: Record<string, Record<string, any>>;   // consumer → permission → its record for TARGET
let ownerOk: boolean;
const view = createAppView({
  access: { appAccessTargetRefusal: core.appAccessTargetRefusal, appAccessCounts: core.appAccessCounts },
  manifest: (id) => manifests[id],
  scope: (id) => (manifests[id] ? (manifests[id].scopeId ?? 'user') : undefined),
  trustedSystemCopy: (id) => manifests[id]?.scopeId === 'system',
  installation: async (id) => installations[id] ?? null,
  grant: async (c, _t, permission = 'apps.view') => grants[c]?.[permission] ?? null,
  ownerLive: async (u) => ownerOk && u === 'default',
  labels: async (appId, installationId) => (records[appId]?.installationId === installationId ? records[appId].slots.map((s: any) => s.label) : []),
});

const listeners = new Set<(ev: any) => void>();
const follower = createGrantFollower((fn) => { listeners.add(fn); return () => listeners.delete(fn); });
const changed = (ev: any) => { for (const fn of [...listeners]) fn(ev); };

const nowMs = 1_000_000;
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
const embedGrant = (consumer: string, inst: string, over: Record<string, unknown> = {}) => ({
  subject: { kind: 'app', id: consumer }, permission: 'apps.embed', scope: core.appTargetScope(TARGET, T_INSTALL),
  installationId: inst, appScope: 'user', grantedAt: GRANTED_AT, ...over,
});
const grantAll = () => ({ [A]: { 'apps.embed': embedGrant(A, A_INSTALL) }, [B]: { 'apps.embed': embedGrant(B, B_INSTALL) } });
beforeEach(() => {
  manifests = {
    [A]: { id: A, name: 'Dash', permissions: ['apps.embed'], scopeId: 'user' },
    [B]: { id: B, name: 'Wall', permissions: ['apps.embed'], scopeId: 'user' },
    [TARGET]: { id: TARGET, name: 'Board', permissions: [], scopeId: 'user', composition: { embed: 'allow' } },
  };
  installations = { [A]: A_INSTALL, [B]: B_INSTALL, [TARGET]: T_INSTALL };
  grants = grantAll();
  retiredLabels = new Set();
  ownerOk = true;
  sessionOk = true;
  seen.length = 0;
});

type Reply = { status: number; body: string; headers: http.IncomingHttpHeaders };
function req(host: string, path = '/', headers: Record<string, string> = {}, method = 'GET', body?: string) {
  return new Promise<Reply>((resolve, reject) => {
    const r = http.request({ port, path, method, agent: false, headers: { host, ...headers } }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b, headers: res.headers }));
      res.on('error', () => resolve({ status: res.statusCode ?? 0, body: b, headers: res.headers }));
      res.on('close', () => resolve({ status: res.statusCode ?? 0, body: b, headers: res.headers }));
    });
    r.on('error', reject);
    r.end(body);
  });
}
function openSocket(host: string, path: string, headers: Record<string, string>) {
  const sock = net.connect(port, '127.0.0.1');
  let buf = '';
  let closed = false;
  sock.on('data', (d) => { buf += d; });
  sock.on('close', () => { closed = true; });
  sock.on('error', () => {});
  const extra = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('');
  sock.write(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n${extra}\r\n`);
  return { sock, text: () => buf, closed: () => closed };
}
const until = async (cond: () => boolean, ms = 1500) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  return cond();
};

const issueEmbed = (consumer: string, inst: string, label: string, over: Record<string, unknown> = {}) => auth.issueCode({
  aud: `http://${label}--${BASE}`, label, installationId: T_INSTALL, appId: TARGET, slot: 1, userId: 'default', sid: SID,
  returnPath: '/b/1', sessionExpiresAt: nowMs + core.APP_EMBED_CREDENTIAL_TTL_MS,
  appEmbed: { by: consumer, byInstallation: inst, grantedAt: GRANTED_AT }, ...over,
} as never).code;

async function embedCookie(consumer = A, inst = A_INSTALL, label = A_LABEL): Promise<string> {
  const r = await req(`${label}--${BASE}`, `/_aura/handoff?code=${issueEmbed(consumer, inst, label)}&next=%2Fb%2F1`, { 'sec-fetch-site': 'same-site', 'sec-fetch-dest': 'iframe' });
  assert.equal(r.status, 303);
  assert.equal(r.headers.location, '/b/1');
  const c = String(r.headers['set-cookie']![0]);
  // Host-only (no Domain: never on the target's own label or a sibling), HttpOnly, Strict.
  assert.match(c, /^aura_app_appembed=[^;]+; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Strict$/);
  assert.doesNotMatch(c, /domain=/i);
  return c.split(';')[0]!;
}
/** The owner's full sign-in, sealed for `label` (the target's own origin unless said otherwise). */
const fullCookie = (label = T_LABEL) => {
  const entry = { claim: { v: 1, jti: 'x', aud: `http://${label}--${BASE}`, label, installationId: T_INSTALL, appId: TARGET, slot: 1, userId: 'default', sid: SID, returnPath: '/', iat: nowMs, exp: nowMs + 60_000 }, sessionExpiresAt: null };
  return `aura_app=${auth.sealCookie(entry as never).value}`;
};
const ancestors = (r: Reply) => String(r.headers['content-security-policy'] ?? '');
const revoke = (consumer: string) => {
  delete grants[consumer];
  changed({ subjectKind: 'app', subjectId: consumer, permission: 'apps.embed', change: 'revoked' });
};

// ── the router: one embed origin per consumer × target ─────────────────────

test('an embed code redeems in the frame to a host-only cookie of its embed origin; the frame works as the user, marked for the target', async () => {
  const cookie = await embedCookie();
  const r = await req(A_HOST, '/b/1', { cookie, 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'same-site' });
  assert.equal(r.status, 200);
  assert.equal(r.body, 'board');
  const h = seen.at(-1)!.headers;
  assert.equal(h['x-aura-access'], 'embed');
  assert.equal(h['x-aura-access-by'], A);
  assert.equal(h['x-aura-instance-id'], TARGET, 'the target\'s existing slot-1 instance, no new one');
  assert.equal(h.cookie, undefined, 'the app-embed cookie never reaches the target');
  assert.equal(h['x-aura-owner-ssr'], undefined);
  const w = await req(A_HOST, '/api/cards', { cookie, origin: A_EMBED, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'content-length': '2' }, 'POST', '{}');
  assert.equal(w.status, 200);
});

test('frame-ancestors per consumer: an embed origin lists only its own consumer; the target\'s own origin lists none', async () => {
  const a = await embedCookie();
  const b = await embedCookie(B, B_INSTALL, B_LABEL);
  assert.equal(ancestors(await req(A_HOST, '/', { cookie: a, 'sec-fetch-dest': 'iframe' })), `frame-ancestors 'self' http://${BASE} ${A_ORIGIN} ${A_ORIGIN2}`);
  assert.equal(ancestors(await req(B_HOST, '/', { cookie: b, 'sec-fetch-dest': 'iframe' })), `frame-ancestors 'self' http://${BASE} ${B_ORIGIN}`);
  assert.equal(ancestors(await req(HOST, '/', { cookie: fullCookie(), 'sec-fetch-dest': 'iframe' })), `frame-ancestors 'self' http://${BASE}`);
  assert.equal(ancestors(await req(A_HOST, '/app.js', { cookie: a, 'sec-fetch-dest': 'script' })), `frame-ancestors 'self' http://${BASE}`);
});

test('a full owner sign-in (or any other cookie) never counts on an embed origin, even sealed for that very label', async () => {
  for (const cookie of [fullCookie(), fullCookie(A_LABEL)]) {
    const r = await req(A_HOST, '/', { cookie });
    assert.equal(r.status, 401);
    const s = openSocket(A_HOST, '/ws', { Cookie: cookie, Origin: A_EMBED });
    assert.ok(await until(() => s.closed()));
    assert.match(s.text(), /^HTTP\/1\.1 401/);
  }
  // Another consumer's app-embed cookie is no sign-in here either.
  const b = await embedCookie(B, B_INSTALL, B_LABEL);
  assert.equal((await req(A_HOST, '/', { cookie: b })).status, 401);
  // A code of another consumer, or a full code, does not redeem on this embed origin.
  const bCode = issueEmbed(B, B_INSTALL, A_LABEL);
  assert.equal((await req(A_HOST, `/_aura/handoff?code=${bCode}`)).status, 403);
  const full = auth.issueCode({ aud: A_EMBED, label: A_LABEL, installationId: T_INSTALL, appId: TARGET, slot: 1, userId: 'default', sid: SID, returnPath: '/' } as never).code;
  assert.equal((await req(A_HOST, `/_aura/handoff?code=${full}`)).status, 403);
  // An app-embed code never redeems on the target's own origin.
  assert.equal((await req(HOST, `/_aura/handoff?code=${issueEmbed(A, A_INSTALL, T_LABEL)}`)).status, 403);
  assert.equal(seen.length, 0);
});

test('a top-level navigation to an embed origin gets a safe page, never the target with the frame\'s authority', async () => {
  const cookie = await embedCookie();
  const r = await req(A_HOST, '/b/1', { cookie, 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'cross-site' });
  assert.equal(r.status, 403);
  assert.match(r.body, /Shown only inside another app/);
  assert.equal(seen.length, 0);
});

test('plain HTTP (no Fetch Metadata), fail-closed: a document is served only with the frame\'s own or its consumer\'s Referer', async () => {
  const cookie = await embedCookie();
  const nav = { cookie, 'upgrade-insecure-requests': '1', accept: 'text/html,application/xhtml+xml' };
  const typed = await req(A_HOST, '/b/1', nav);
  assert.equal(typed.status, 403, 'no Referer: a typed URL or a bookmark');
  assert.match(typed.body, /Shown only inside another app/);
  assert.equal((await req(A_HOST, '/b/1', { ...nav, referer: 'http://evil.example/x' })).status, 403, 'a foreign link');
  assert.equal((await req(A_HOST, '/b/1', { ...nav, referer: `${B_ORIGIN}/` })).status, 403, 'another consumer is no referer for A');
  assert.equal((await req(A_HOST, '/b/1', { ...nav, referer: `${ORIGIN}/` })).status, 403, 'nor the target\'s own window');
  assert.equal(seen.length, 0);
  const fromConsumer = await req(A_HOST, '/b/1', { ...nav, referer: `${A_ORIGIN2}/page` });
  assert.equal(fromConsumer.status, 200, 'the consumer loading the frame');
  assert.equal(fromConsumer.headers['referrer-policy'], 'strict-origin-when-cross-origin');
  assert.equal((await req(A_HOST, '/b/2', { ...nav, referer: `${A_EMBED}/b/1` })).status, 200, 'the frame\'s own navigation');
  // A sub-resource or an API call needs no Referer (it is no document).
  assert.equal((await req(A_HOST, '/api/cards', { cookie, accept: 'application/json' })).status, 200);
  // The handoff redirect keeps the consumer's origin as the next request's Referer.
  const r = await req(A_HOST, `/_aura/handoff?code=${issueEmbed(A, A_INSTALL, A_LABEL)}&next=%2Fb%2F1`, { referer: `${A_ORIGIN}/` });
  assert.equal(r.headers['referrer-policy'], 'strict-origin-when-cross-origin');
});

test('an app\'s Domain cookie or Referrer-Policy never leaves its embed origin unchanged', async () => {
  const cookie = await embedCookie();
  const r = await req(A_HOST, '/spill', { cookie });
  assert.equal(r.status, 200);
  assert.equal(r.headers['referrer-policy'], 'strict-origin-when-cross-origin', 'the app\'s no-referrer is replaced');
  assert.deepEqual(r.headers['set-cookie'], ['own=1; Path=/'], 'a Domain cookie would reach the target\'s label and siblings');
});

test('two consumers: revoking one ends only its frame, sockets and streams; the other and the owner\'s own window keep working', async () => {
  const a = await embedCookie();
  const b = await embedCookie(B, B_INSTALL, B_LABEL);
  const own = fullCookie();
  const sa = openSocket(A_HOST, '/ws', { Cookie: a, Origin: A_EMBED });
  const sb = openSocket(B_HOST, '/ws', { Cookie: b, Origin: B_EMBED });
  const so = openSocket(HOST, '/ws', { Cookie: own, Origin: ORIGIN });
  for (const s of [sa, sb, so]) assert.ok(await until(() => /101 Switching/.test(s.text())), 'socket open');
  let aStreamEnded = false;
  const st = http.request({ port, path: '/events', agent: false, headers: { host: A_HOST, cookie: a, accept: 'text/event-stream' } }, (res) => {
    res.on('data', () => {}); res.on('close', () => { aStreamEnded = true; });
  });
  st.on('error', () => { aStreamEnded = true; });
  st.end();
  assert.ok(await until(() => seen.some((x) => x.url === '/events')));
  // A's change that leaves its grant standing, and B's unrelated change, close nothing.
  changed({ subjectKind: 'app', subjectId: A, permission: 'apps.view', change: 'granted' });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(sa.closed(), false);

  revoke(A);
  assert.ok(await until(() => sa.closed()), 'A\'s socket closed on revoke');
  assert.ok(await until(() => aStreamEnded), 'A\'s event stream ended');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(sb.closed(), false, 'B\'s socket stays');
  assert.equal(so.closed(), false, 'the owner\'s own window socket stays');
  assert.equal((await req(A_HOST, '/', { cookie: a })).status, 403);
  assert.equal((await req(B_HOST, '/', { cookie: b })).status, 200, 'B\'s frame keeps working');
  assert.equal((await req(HOST, '/', { cookie: own })).status, 200, 'the owner\'s window keeps working');
  // Nothing on A's embed origin falls back to anything: a reconnect is refused.
  const again = openSocket(A_HOST, '/ws', { Cookie: `${a}; ${own}`, Origin: A_EMBED });
  assert.ok(await until(() => again.closed()));
  assert.match(again.text(), /^HTTP\/1\.1 401/);
  for (const s of [sb, so]) s.sock.destroy();
});

test('owner decision 2 on an embed origin: a stale cookie never falls back (HTTP, stream, WebSocket, gateway mux)', async () => {
  const cookie = await embedCookie();
  const both = `${cookie}; ${fullCookie(A_LABEL)}`;
  delete grants[A];
  seen.length = 0;
  const page = await req(A_HOST, '/', { cookie: both });
  assert.equal(page.status, 403);
  assert.match(page.body, /No longer shown here/);
  assert.equal((await req(A_HOST, '/api/cards', { cookie: both, origin: A_EMBED, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'content-length': '2' }, 'POST', '{}')).status, 403);
  assert.equal((await req(A_HOST, '/events', { cookie: both, accept: 'text/event-stream' })).status, 403);
  assert.equal((await req(A_HOST, '/_aura/os/api/apps', { cookie: both })).status, 403);
  for (const path of ['/ws', '/_aura/os/sse-mux']) {
    const s = openSocket(A_HOST, path, { Cookie: both, Origin: A_EMBED });
    assert.ok(await until(() => s.closed()), path);
    assert.match(s.text(), /^HTTP\/1\.1 401/, path);
  }
  assert.equal(seen.length, 0);
});

test('the cookie stands on its consumer\'s grant AND the login session, re-checked per request', async () => {
  const cookie = await embedCookie();
  const cases: Array<[string, () => void]> = [
    ['revoked', () => { delete grants[A]; }],
    ['re-granted', () => { grants[A] = { 'apps.embed': embedGrant(A, A_INSTALL, { grantedAt: GRANTED_AT + 1 }) }; }],
    ['consumer reinstalled', () => { installations[A] = 'another'; }],
    ['target reinstalled', () => { grants[A] = { 'apps.embed': embedGrant(A, A_INSTALL, { scope: core.appTargetScope(TARGET, 'old') }) }; }],
    ['permission dropped', () => { manifests[A] = { ...manifests[A], permissions: [] }; }],
    ['opt-in withdrawn', () => { manifests[TARGET] = { ...manifests[TARGET], composition: { embed: 'deny' } }; }],
    ['signed out', () => { sessionOk = false; }],
    ['not the owner', () => { ownerOk = false; }],
    ['only a view grant', () => { grants[A] = { 'apps.view': { ...embedGrant(A, A_INSTALL), permission: 'apps.view' } }; }],
    ['label retired', () => { retiredLabels.add(A_LABEL); }],
  ];
  for (const [name, change] of cases) {
    change();
    const r = await req(A_HOST, '/', { cookie });
    assert.ok(r.status === 403 || r.status === 410, `${name}: ${r.status}`);
    grants = grantAll();
    installations[A] = A_INSTALL;
    manifests[A] = { ...manifests[A], permissions: ['apps.embed'] };
    manifests[TARGET] = { ...manifests[TARGET], composition: { embed: 'allow' } };
    sessionOk = true;
    ownerOk = true;
    retiredLabels = new Set();
    assert.equal((await req(A_HOST, '/', { cookie })).status, 200, `${name}: restored`);
  }
});

test('an embedded frame\'s socket needs its embed origin\'s own Origin; a write from the consumer page is refused', async () => {
  const cookie = await embedCookie();
  for (const origin of [A_ORIGIN, ORIGIN]) {
    const s = openSocket(A_HOST, '/ws', { Cookie: cookie, Origin: origin });
    assert.ok(await until(() => s.closed()));
    assert.match(s.text(), /^HTTP\/1\.1 403/);
  }
  const r = await req(A_HOST, '/api/cards', { cookie, origin: A_ORIGIN, 'sec-fetch-site': 'same-site', 'content-type': 'application/json', 'content-length': '2' }, 'POST', '{}');
  assert.equal(r.status, 403);
  assert.equal(seen.length, 0);
});

test('an app-embed cookie never reads as a full, embed or view sign-in, nor under another name', async () => {
  const cookie = await embedCookie();
  const value = cookie.split('=').slice(1).join('=');
  for (const name of ['aura_app', 'aura_app_embed', 'aura_app_view']) {
    assert.equal((await req(A_HOST, '/', { cookie: `${name}=${value}` })).status, 401, name);
    assert.equal((await req(HOST, '/', { cookie: `${name}=${value}` })).status, 401, `${name} on the target's own origin`);
  }
});

// ── the label sweep (a shell subscription, never AppManager) ───────────────

test('sweep: a revoke retires exactly that consumer\'s embed labels whose grant no longer stands', async () => {
  const listed: Record<string, Array<{ label: string; binding: any }>> = {
    [A_INSTALL]: [{ label: A_LABEL, binding: bindingOf(A, A_INSTALL) }],
    [B_INSTALL]: [{ label: B_LABEL, binding: bindingOf(B, B_INSTALL) }],
  };
  const retired: string[] = [];
  const deps = { view, listEmbedLabels: async (id: string) => listed[id] ?? [], retireEmbedLabel: async (l: string) => { retired.push(l); return true; } };
  assert.deepEqual(await sweepEmbedLabels(A, deps), [], 'standing grant: kept');
  delete grants[A];
  assert.deepEqual(await sweepEmbedLabels(A, deps), [A_LABEL]);
  assert.deepEqual(retired, [A_LABEL], 'B\'s label untouched');
  manifests[TARGET] = { ...manifests[TARGET], composition: {} };
  assert.deepEqual(await sweepEmbedLabels(B, deps), [B_LABEL], 'the target withdrew its opt-in');
});

test('uninstall: the consumer\'s grants revoked on uninstall (permissions:changed) retire its embed origin through the shell subscription', async () => {
  // GrantStore.revokeAppScope (the uninstall path, core app-host-registry tests) emits exactly this event per revoked
  // grant on core's OsEventBus; the shell's subscription sweeps, never an AppManager hook.
  const listed: Record<string, Array<{ label: string; binding: any }>> = {
    [A_INSTALL]: [{ label: A_LABEL, binding: bindingOf(A, A_INSTALL) }],
    [B_INSTALL]: [{ label: B_LABEL, binding: bindingOf(B, B_INSTALL) }],
  };
  const retired: string[] = [];
  const sweeps: Array<Promise<string[]>> = [];
  const off = await watchEmbedLabels({
    bus: core.OsEventBus as never, view,
    registry: () => ({ listEmbedLabels: async (id) => listed[id] ?? [], retireEmbedLabel: async (l) => { retired.push(l); return true; } }),
    swept: (d) => sweeps.push(d),
  });
  try {
    delete grants[A];   // revokeAppScope dropped A's grants
    (core.OsEventBus as unknown as { emit(e: string, p: unknown): void }).emit('permissions:changed', { subjectKind: 'app', subjectId: A, permission: 'apps.embed', change: 'revoked' });
    (core.OsEventBus as unknown as { emit(e: string, p: unknown): void }).emit('permissions:changed', { subjectKind: 'app', subjectId: A, permission: 'notifications.popup', change: 'revoked' });
    await Promise.all(sweeps);
    assert.equal(sweeps.length, 1, 'only an apps.embed change sweeps');
    assert.deepEqual(retired, [A_LABEL], 'A\'s origin retired; B\'s untouched');
  } finally { off(); }
});

test('review recheck: a sweep whose label listing fails is retried later (fail closed meanwhile)', async () => {
  const listed: Record<string, Array<{ label: string; binding: any }>> = { [A_INSTALL]: [{ label: A_LABEL, binding: bindingOf(A, A_INSTALL) }] };
  const retired: string[] = [];
  const sweeps: Array<Promise<string[]>> = [];
  let fail = true;
  const bus = new EventEmitter();
  const off = await watchEmbedLabels({
    bus: bus as never, view, retryMs: 20,
    registry: () => ({
      listEmbedLabels: async (id: string) => { if (fail) throw new Error('registry down'); return listed[id] ?? []; },
      retireEmbedLabel: async (l: string) => { retired.push(l); return true; },
    }),
    swept: (d: Promise<string[]>) => sweeps.push(d),
  } as never);
  try {
    delete grants[A];
    bus.emit('permissions:changed', { subjectKind: 'app', subjectId: A, permission: 'apps.embed', change: 'revoked' });
    await Promise.all(sweeps);
    assert.equal(retired.length, 0, 'nothing retired while the listing fails');
    fail = false;
    for (let i = 0; i < 50 && sweeps.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(sweeps.length, 2, 'the failed sweep ran again by itself');
    await Promise.all(sweeps);
    assert.equal(retired.join(','), A_LABEL, 'the retry retires the lapsed label');
  } finally { off(); }
});

// ── review M1 + M3: gateway streams follow the grant; no owner relay claim on a delegated socket ──

test('M1: a gateway stream opened from an embedded frame (on its embed origin) ends on revoke', async () => {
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
    const r = http.request({ port, path: '/_aura/os/api/apps/events', agent: false, headers: { host: A_HOST, cookie, accept: 'text/event-stream' } }, (res) => {
      res.on('data', () => {});
      res.on('close', () => { ended = true; });
      res.on('error', () => { ended = true; });
    });
    r.on('error', () => { ended = true; });
    r.end();
    assert.ok(await until(() => shellSaw, 3000), 'the gateway stream reached the shell');
    await new Promise((x) => setTimeout(x, 50));
    assert.equal(ended, false, 'open while granted');
    revoke(A);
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
    const s = openSocket(A_HOST, '/ws', { Cookie: cookie, Origin: A_EMBED });
    assert.ok(await until(() => /101 Switching/.test(s.text())));
    assert.equal(seen.at(-1)!.method, 'UPGRADE');
    assert.equal(seen.at(-1)!.headers[RELAY_CLAIM_HEADER], undefined, 'no relay claim behind an embed origin');
    s.sock.destroy();
    await req(A_HOST, '/', { cookie });
    assert.equal(seen.at(-1)!.headers[RELAY_CLAIM_HEADER], undefined);
    const own = openSocket(HOST, '/ws', { Cookie: fullCookie(), Origin: ORIGIN });
    assert.ok(await until(() => /101 Switching/.test(own.text())));
    assert.equal(seen.at(-1)!.headers[RELAY_CLAIM_HEADER], 'test-claim-GET', 'the owner\'s own socket keeps it');
    own.sock.destroy();
  } finally {
    if (prev === undefined) delete g[KEY]; else g[KEY] = prev;
  }
});

test('review L2: a failed grant lookup never retires a label; it is kept and retried', async () => {
  const listed = { [A_INSTALL]: [{ label: A_LABEL, binding: bindingOf(A, A_INSTALL) }] } as Record<string, Array<{ label: string; binding: any }>>;
  const retired: string[] = [];
  const retries: string[] = [];
  let fail = true;
  const flaky = { ...view, embedStands: async (e: any, t: any) => { if (fail) throw new Error('kv down'); return view.embedStands(e, t); } };
  const deps = {
    view: flaky as typeof view, listEmbedLabels: async (id: string) => listed[id] ?? [],
    retireEmbedLabel: async (l: string) => { retired.push(l); return true; }, retryLater: (c: string) => retries.push(c),
  };
  delete grants[A];
  assert.deepEqual(await sweepEmbedLabels(A, deps), []);
  assert.deepEqual(retired, [], 'kept on a failed lookup');
  assert.deepEqual(retries, [A], 'retried later');
  // The router stays fail-closed meanwhile: the lapsed grant serves nothing.
  fail = false;
  assert.deepEqual(await sweepEmbedLabels(A, deps), [A_LABEL], 'the retry retires it');
});

// ── the handoff route ──────────────────────────────────────────────────────

const PAGE = { kind: 'instance', appId: A, instanceId: A, userId: 'default', verification: 'verified' } as const;
const CLAIM = { origin: A_ORIGIN, label: 'dash1', sid: SID, userId: 'default' };
function routeDeps(over: Partial<AppViewRouteDeps> = {}, principal: any = PAGE, via = 'gateway') {
  const created: any[] = [];
  const granted: any[] = [];
  const issued: any[] = [];
  const minted: any[] = [];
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
      get: async (s, permission) => grants[s.id]?.[permission] ?? null,
      grant: async (subject, permission, opts) => {
        granted.push({ subject, permission, opts });
        grants[subject.id] = { ...(grants[subject.id] ?? {}), [permission]: { subject, permission, scope: opts.scope, installationId: opts.installationId, appScope: opts.appScope, grantedAt: 5 } };
        return { record: grants[subject.id]![permission] };
      },
    },
    registry: {
      listForApp: async (id) => (records[id] ? [records[id]] : []),
      resolveLabel: async (l) => (await resolveLabel(l)) as never,
      mintEmbedLabel: async (input) => { minted.push(input); return input.binding.consumerAppId === A ? A_LABEL : B_LABEL; },
    },
    issueCode: (input) => { issued.push(input); return { code: 'c'.repeat(43), expiresAt: 2 }; },
    now: () => 1000,
    gatewayClaim: () => CLAIM,
    sessionLive: async (sid, userId) => sessionOk && sid === SID && userId === 'default',
    ...over,
  };
  return { deps, created, granted, issued, minted, approve: () => { approved = true; } };
}
const post = (body: unknown, headers: Record<string, string> = {}) => new Request(`${A_ORIGIN}/_aura/os/api/app-hosts/embed`, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
});

test('route: granted → a one-time handoff on the pair\'s own embed origin, bound to the grant, the consumer and the login session', async () => {
  const t = routeDeps();
  const r = await requestAppEmbed(post({ appId: TARGET, path: '/b/1' }), t.deps);
  assert.equal(r.status, 200);
  const b = await r.json() as any;
  assert.equal(b.host, A_HOST);
  assert.equal(b.origin, A_EMBED);
  assert.equal(b.url, `${A_EMBED}/_aura/handoff?code=${'c'.repeat(43)}&next=%2Fb%2F1`);
  assert.deepEqual(t.minted[0], { binding: bindingOf(A, A_INSTALL), instanceScope: scope });
  assert.equal(t.issued[0].label, A_LABEL);
  assert.equal(t.issued[0].aud, A_EMBED);
  assert.equal(t.issued[0].installationId, T_INSTALL);
  assert.equal(t.issued[0].slot, 1);
  assert.deepEqual(t.issued[0].appEmbed, { by: A, byInstallation: A_INSTALL, grantedAt: GRANTED_AT });
  assert.equal(t.issued[0].sid, SID);
  assert.equal(t.issued[0].sessionExpiresAt, 1000 + core.APP_EMBED_CREDENTIAL_TTL_MS);
});

test('route: ungranted → 202 needs-approval (click, apps.embed); approving grants it and mints only then', async () => {
  grants = {};
  const t = routeDeps();
  const r = await requestAppEmbed(post({ appId: TARGET }), t.deps);
  assert.equal(r.status, 202);
  const b = await r.json() as any;
  assert.equal(b.action, 'apps.embed');
  assert.equal(b.level, 'session');
  assert.match(b.hint, /aura grant perms com\.example\.dash apps\.embed --target com\.example\.board/);
  assert.match(t.created[0].display.title, /Let Dash show Board inside it/);
  assert.equal(core.APPROVAL_CLASS['apps.embed'], 'deferrable');
  assert.equal(t.minted.length, 0, 'no origin before the grant');
  t.approve();
  const again = await requestAppEmbed(post({ appId: TARGET }, { 'x-aura-approval': `apr_${'a'.repeat(22)}` }), t.deps);
  assert.equal(again.status, 200);
  assert.deepEqual(t.granted[0].opts.scope, { kind: 'app', id: TARGET, installationId: T_INSTALL });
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
    assert.doesNotMatch(b.hint, /aura grant/);
    assert.equal(t.created.length + t.minted.length, 0);
  }
});

test('route: only a page through its gateway, with a live login session; never a server token, the owner\'s login or the view route', async () => {
  for (const [principal, via] of [
    [PAGE, 'instance-token'],
    [{ kind: 'user', userId: 'default', verification: 'verified' }, 'login-session'],
  ] as const) {
    const r = await requestAppEmbed(post({ appId: TARGET }), routeDeps({}, principal, via).deps);
    assert.equal((await r.json() as any).details.refusal, 'page-only', via);
  }
  assert.equal((await (await requestAppEmbed(post({ appId: TARGET }), routeDeps({ gatewayClaim: () => null }).deps)).json() as any).details.refusal, 'page-only');
  sessionOk = false;
  assert.equal((await requestAppEmbed(post({ appId: TARGET }), routeDeps().deps)).status, 401);
  const v = await requestAppView(new Request('http://aura-shell:3000/api/app-hosts/view', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ appId: TARGET, desktop: BASE, level: 'embed' }),
  }), routeDeps({}, PAGE, 'instance-token').deps);
  assert.equal((await v.json() as any).details.refusal, 'page-only');
});

test('route: owner decision 3: a member\'s consumer page is refused before anything is asked', async () => {
  ownerOk = false;
  grants = {};
  const t = routeDeps();
  const r = await requestAppEmbed(post({ appId: TARGET }), t.deps);
  assert.equal(r.status, 403);
  const b = await r.json() as any;
  assert.equal(b.details.refusal, 'owner-only');
  assert.doesNotMatch(b.hint, /aura grant/);
  assert.equal(t.created.length + t.issued.length + t.minted.length, 0);
  grants = grantAll();
  assert.equal((await req(A_HOST, `/_aura/handoff?code=${issueEmbed(A, A_INSTALL, A_LABEL)}`)).status, 403, 'a member redeems nothing');
});

test('route: not declared, owner targets, self, bad paths', async () => {
  manifests[A] = { ...manifests[A], permissions: ['apps.view'] };
  let b = await (await requestAppEmbed(post({ appId: TARGET }), routeDeps().deps)).json() as any;
  assert.equal(b.details.refusal, 'not-declared');
  manifests[A] = { ...manifests[A], permissions: ['apps.embed'] };
  manifests['com.aura.settings'] = { id: 'com.aura.settings', name: 'Settings', permissions: [], scopeId: 'system', composition: { embed: 'allow' } };
  b = await (await requestAppEmbed(post({ appId: 'com.aura.settings' }), routeDeps().deps)).json() as any;
  assert.equal(b.details.refusal, 'target-not-allowed');
  b = await (await requestAppEmbed(post({ appId: A }), routeDeps().deps)).json() as any;
  assert.equal(b.details.refusal, 'target-self');
  for (const path of ['//evil.example/', 'https://evil.example/', '/_aura/handoff', 42]) {
    assert.equal((await requestAppEmbed(post({ appId: TARGET, path }), routeDeps().deps)).status, 400, String(path));
  }
});
