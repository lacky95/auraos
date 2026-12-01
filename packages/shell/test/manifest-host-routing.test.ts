// Manifest `hosts[]` (D11) through the App Host router, against real sockets:
// a fake app server, a fake sidecar, and a fake registry. Routing per slot
// (D19), the host-only sign-in, and the security regressions: no gateway, no
// app cookie or token, no replay on another host or instance.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { createAppHostRouter } from '../server/app-hosts.mjs';
import { createAppHostAuth } from '../server/app-host-auth.mjs';
import { MANIFEST_HOST_SIGN_IN_ROLES, manifestHostLabel, manifestHostReadings, manifestHostSignInAllowed, resolveManifestHost } from '../server/manifest-hosts.mjs';
import { setAccessPolicy } from './helpers/accessPolicy.ts';

// App Host routing and its own checks, not the access policy (that is access-enforce.test.ts): these ran in
// `report`, the default before the fail-closed hotfix (2026-11-30), and keep running there explicitly.
setAccessPolicy('report');


const listen = (s: http.Server) =>
  new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));

const BASE = 'desk.example';
const APP_LABEL = 'board1234';
const APP_HOST = `${APP_LABEL}--${BASE}`;
const SIDE_HOST = `board--${BASE}`;
const SIDE_ORIGIN = `http://${SIDE_HOST}`;
const SLOT2_HOST = `boardx2--${BASE}`;
const API_HOST = `boardapi--${BASE}`;
const INSTALL = '22222222-2222-4222-8222-222222222222';
const APP_ID = 'io.acme.board';

type Seen = { who: string; url: string; headers: http.IncomingHttpHeaders };
const seen: Seen[] = [];
function fake(who: string) {
  const s = http.createServer((req, res) => {
    seen.push({ who, url: req.url ?? '', headers: req.headers });
    res.setHeader('set-cookie', [
      'own=1; Path=/', 'aura_host=forged; Path=/', 'aura_app=forged; Path=/', 'wide=1; Path=/; Domain=desk.example',
      // The HTTPS names, in the spelling Aura uses and in another one.
      '__Host-aura_host=forged; Path=/; Secure', '__Host-aura_app=forged; Path=/; Secure', '__HOST-AURA_APP=forged; Path=/; Secure',
    ]);
    res.setHeader('x-aura-app-id', 'io.other.app');
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(who);
  });
  s.on('upgrade', (req, socket) => {
    seen.push({ who, url: req.url ?? '', headers: req.headers });
    socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
  });
  return s;
}
const appServer = fake('app');
const sidecar = fake('sidecar');
const appPort = await listen(appServer);
const sidecarPort = await listen(sidecar);

const scope = { kind: 'user', userId: 'default' } as const;
const slotOf = (slot: number, label: string, instanceId: string | null) => ({ slot, label, instanceId, assignedAt: instanceId ? 1 : null });
let slots: any[];
const record = () => ({
  installationId: INSTALL, appId: APP_ID, instanceScope: scope, baseName: APP_LABEL, state: 'active', slots, createdAt: 1,
});
const live = (instanceId: string) => ({ instanceId, port: appPort, state: 'resumed', inPool: false, upstreamHost: '127.0.0.1', upstreamNetwork: 'shell-netns' });
const manifest = (hosts: any[]) => ({
  id: APP_ID, name: 'Board', componentType: 'activity', hosts,
  services: [{ name: 'worker', port: 8787 }],
});

let apps: any[];
let liveSessions: Set<string>;
/** The session record's role per sid (default the owner): what the real sessionLive answers. */
let roles: Record<string, string>;
const registry = {
  resolveLabel: async (label: string) => {
    const slot = slots.find((s) => s.label === label);
    return slot ? { status: 'active', record: record(), slot } : { status: 'unknown' };
  },
  listForApp: async (appId: string) => (appId === APP_ID ? [record()] : []),
};
const svc = { registry, sessionLive: async (sid: string) => (liveSessions.has(sid) ? { role: roles[sid] ?? 'owner' } : false) };

const auth = createAppHostAuth({ secret: Buffer.alloc(32, 9) });
const env = { AURA_DESKTOP_HOSTS: BASE };
const sidecarCalls: string[] = [];
const router = createAppHostRouter({
  appsList: async () => apps, services: async () => svc, auth, env,
  sidecarHost: (instanceId, service) => { sidecarCalls.push(`${instanceId}/${service}`); return '127.0.0.1'; },
});
const front = http.createServer((_req, res) => res.end('desktop'));
front.on('upgrade', (_req, socket) => socket.end('HTTP/1.1 418 Desktop\r\n\r\n'));
router.attach(front);
const port = await listen(front);

after(() => { for (const s of [appServer, sidecar, front]) { s.closeAllConnections?.(); s.close(); } });

beforeEach(() => {
  slots = [slotOf(1, APP_LABEL, 'io.acme.board'), slotOf(2, `${APP_LABEL}x2`, 'io.acme.board-2')];
  apps = [{
    manifest: manifest([{ name: 'board', service: 'worker', port: sidecarPort }, { name: 'boardapi', port: appPort }]),
    instances: [live('io.acme.board'), live('io.acme.board-2')],
  }];
  liveSessions = new Set(['sess-1']);
  roles = {};
  seen.length = 0;
  sidecarCalls.length = 0;
});

type Reply = { status: number; body: string; headers: http.IncomingHttpHeaders };
function get(host: string, path = '/', headers: Record<string, string> = {}, method = 'GET') {
  return new Promise<Reply>((resolve, reject) => {
    const req = http.request({ port, path, method, agent: false, headers: { host, ...headers } }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

function upgrade(host: string, path: string, headers: Record<string, string>) {
  return new Promise<string>((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    let buf = '';
    sock.on('data', (d) => { buf += d; });
    sock.on('close', () => resolve(buf));
    sock.on('error', reject);
    const extra = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('');
    sock.write(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n${extra}\r\n`);
    setTimeout(() => sock.destroy(), 300);
  });
}

const hostCode = (over: Record<string, unknown> = {}) => auth.issueCode({
  aud: SIDE_ORIGIN, label: 'board', installationId: INSTALL, appId: APP_ID, slot: 1,
  userId: 'default', sid: 'sess-1', returnPath: '/s/room1', host: { name: 'board', instanceId: 'io.acme.board' }, ...over,
} as never).code;

const cookieOf = (r: Reply) => String(r.headers['set-cookie']![0]).split(';')[0]!;

async function signIn(host = SIDE_HOST, over: Record<string, unknown> = {}): Promise<string> {
  const r = await get(host, `/_aura/handoff?code=${hostCode(over)}`);
  assert.equal(r.status, 303);
  return cookieOf(r);
}

// ── readings ────────────────────────────────────────────────────────────────

test('a label reads as slot 1 by its name and slot N by nameXN, never x1, x0 or x01', () => {
  const list = [{ manifest: { id: 'a', hosts: [{ name: 'board' }] } }];
  assert.equal(resolveManifestHost(list, 'board')?.slot, 1);
  assert.equal(resolveManifestHost(list, 'boardx2')?.slot, 2);
  assert.equal(resolveManifestHost(list, 'boardx999')?.slot, 999);
  for (const l of ['boardx1', 'boardx0', 'boardx02', 'boardx1000', 'boardy2', 'boar']) assert.equal(resolveManifestHost(list, l), null, l);
  assert.equal(manifestHostLabel('board', 1), 'board');
  assert.equal(manifestHostLabel('board', 3), 'boardx3');
  assert.equal(manifestHostLabel('board', 0), null);
});

test('a label two manifests could mean resolves to neither (fail closed)', () => {
  const list = [
    { manifest: { id: 'a', hosts: [{ name: 'fox2' }] } },
    { manifest: { id: 'b', hosts: [{ name: 'fo' }] } },
  ];
  assert.equal(manifestHostReadings(list, 'fox2').length, 2);
  assert.equal(resolveManifestHost(list, 'fox2'), null);
});

// ── routing ─────────────────────────────────────────────────────────────────

test('a declared sidecar host routes to the sidecar of the instance holding slot 1', async () => {
  const cookie = await signIn();
  const r = await get(SIDE_HOST, '/s/room1', { cookie });
  assert.equal(r.status, 200);
  assert.equal(r.body, 'sidecar');
  assert.deepEqual(sidecarCalls, ['io.acme.board/worker']);
  assert.equal(seen.at(-1)!.url, '/s/room1');
});

test('slot 2 has its own label and reaches the second instance only', async () => {
  const cookie = await signIn(SLOT2_HOST, {
    aud: `http://${SLOT2_HOST}`, label: 'boardx2', slot: 2, host: { name: 'board', instanceId: 'io.acme.board-2' },
  });
  const r = await get(SLOT2_HOST, '/', { cookie });
  assert.equal(r.status, 200);
  assert.deepEqual(sidecarCalls, ['io.acme.board-2/worker']);
  // That cookie is for slot 2's host: slot 1's is another origin.
  assert.equal((await get(SIDE_HOST, '/', { cookie })).status, 401);
});

test('a host without a service reaches the app server, with its identity but no owner claim', async () => {
  const cookie = await signIn(API_HOST, {
    aud: `http://${API_HOST}`, label: 'boardapi', host: { name: 'boardapi', instanceId: 'io.acme.board' },
  });
  const r = await get(API_HOST, '/x', { cookie });
  // The app server answered with another app's id: a stale port, never served.
  assert.equal(r.status, 502);
  assert.equal(seen.at(-1)!.who, 'app');
  assert.equal(seen.at(-1)!.headers['x-aura-instance-id'], 'io.acme.board');
  assert.equal(seen.at(-1)!.headers['x-aura-owner-ssr'], undefined);
});

test('an undeclared label is not served, and a declared one without a running instance says so', async () => {
  assert.equal((await get(`nothing--${BASE}`, '/')).status, 404);
  slots = [slotOf(1, APP_LABEL, null)];
  const r = await get(SIDE_HOST, '/');
  assert.equal(r.status, 503);
  assert.match(r.body, /not running/);
});

test('a manifest host frames only in the shell and its own app page', async () => {
  const cookie = await signIn();
  const r = await get(SIDE_HOST, '/', { cookie });
  assert.equal(r.headers['x-frame-options'], undefined);
  const csp = ([] as string[]).concat(r.headers['content-security-policy'] ?? []).at(-1);
  assert.equal(csp, `frame-ancestors 'self' http://${BASE} http://${APP_HOST}`);
});

// ── sign-in ─────────────────────────────────────────────────────────────────

test('the handoff sets the host-only manifest cookie, not the app cookie', async () => {
  const r = await get(SIDE_HOST, `/_aura/handoff?code=${hostCode()}`);
  assert.equal(r.status, 303);
  assert.equal(r.headers.location, '/s/room1');
  assert.match(String(r.headers['set-cookie']![0]), /^aura_host=[^;]+; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Lax$/);
});

test('no sign-in, no access: an unauthenticated request never reaches the sidecar', async () => {
  for (const path of ['/', '/s/room1', '/api/x', '/mcp']) {
    assert.equal((await get(SIDE_HOST, path)).status, 401, path);
  }
  assert.match(await upgrade(SIDE_HOST, '/ws', { origin: SIDE_ORIGIN }), /^HTTP\/1\.1 401/);
  assert.equal(seen.length, 0);
});

test('a host code works once; a replay is refused', async () => {
  const code = hostCode();
  assert.equal((await get(SIDE_HOST, `/_aura/handoff?code=${code}`)).status, 303);
  assert.equal((await get(SIDE_HOST, `/_aura/handoff?code=${code}`)).status, 403);
});

test('a host code is refused on another host, slot or instance', async () => {
  // Another manifest host of the same app, and the slot-2 host.
  assert.equal((await get(API_HOST, `/_aura/handoff?code=${hostCode()}`)).status, 403);
  assert.equal((await get(SLOT2_HOST, `/_aura/handoff?code=${hostCode()}`)).status, 403);
  // The app's own App Host.
  assert.equal((await get(APP_HOST, `/_aura/handoff?code=${hostCode({ aud: `http://${APP_HOST}`, label: APP_LABEL })}`)).status, 403);
  // Bound to an instance that no longer holds the slot.
  slots = [slotOf(1, APP_LABEL, 'io.acme.board-7')];
  apps[0].instances = [live('io.acme.board-7')];
  assert.equal((await get(SIDE_HOST, `/_aura/handoff?code=${hostCode()}`)).status, 403);
});

test('an app code never signs in to a manifest host', async () => {
  const code = auth.issueCode({
    aud: SIDE_ORIGIN, label: 'board', installationId: INSTALL, appId: APP_ID, slot: 1,
    userId: 'default', sid: 'sess-1', returnPath: '/',
  } as never).code;
  assert.equal((await get(SIDE_HOST, `/_aura/handoff?code=${code}`)).status, 403);
});

test('the cookie follows the instance and the owner session', async () => {
  const cookie = await signIn();
  assert.equal((await get(SIDE_HOST, '/', { cookie })).status, 200);
  liveSessions.clear();
  assert.equal((await get(SIDE_HOST, '/', { cookie })).status, 401);
  liveSessions.add('sess-1');
  slots = [slotOf(1, APP_LABEL, 'io.acme.board-7')];
  apps[0].instances = [live('io.acme.board-7')];
  assert.equal((await get(SIDE_HOST, '/', { cookie })).status, 401);
});

test('a manifest host cookie is never an app cookie, under any name, nor the reverse', async () => {
  const value = (await signIn()).split('=').slice(1).join('=');
  // On the app's own host: as the app cookie.
  assert.equal((await get(APP_HOST, '/', { cookie: `aura_app=${value}` })).status, 401);
  // On the manifest host: an app cookie under the host cookie's name.
  const appCookie = auth.sealCookie({
    claim: { v: 1, jti: 'x', aud: SIDE_ORIGIN, label: 'board', installationId: INSTALL, appId: APP_ID, slot: 1,
      userId: 'default', sid: 'sess-1', returnPath: '/', iat: 0, exp: Infinity } as never,
    sessionExpiresAt: null,
  }).value;
  assert.equal((await get(SIDE_HOST, '/', { cookie: `aura_host=${appCookie}` })).status, 401);
  assert.equal((await get(SIDE_HOST, '/', { cookie: `aura_app=${appCookie}` })).status, 401);
});

// ── security regressions ────────────────────────────────────────────────────

test('a manifest host has no gateway, runtime or other /_aura path, even signed in', async () => {
  const cookie = await signIn();
  for (const path of [
    '/_aura/os/api/os/theme.css', '/_aura/os/api/apps', '/_aura/os/_csrf', '/_aura/runtime.js',
    '/_aura/os/sse-mux', '/_AURA/os/api/apps', '/%5Faura/os/api/apps', '/_aura', '/api/lifecycle/start',
  ]) {
    const r = await get(SIDE_HOST, path, { cookie, origin: SIDE_ORIGIN });
    assert.equal(r.status, 404, path);
  }
  assert.match(await upgrade(SIDE_HOST, '/_aura/os/sse-mux', { cookie, origin: SIDE_ORIGIN }), /^HTTP\/1\.1 404/);
  assert.equal(seen.length, 0);
});

test('the sidecar never sees an Aura cookie, token, identity or forwarded claim', async () => {
  const cookie = await signIn();
  await get(SIDE_HOST, '/', {
    cookie: `${cookie}; aura_app=a; aura_session=s; aura_app_embed=e; mine=1`,
    authorization: 'Bearer aura1.instance-token',
    'x-aura-instance-id': 'io.evil', 'x-aura-gateway-identity': 'forged', 'x-aura-owner-ssr': 'forged',
    'x-aura-frame-route': 'host',
  });
  const h = seen.at(-1)!.headers;
  assert.equal(h.cookie, 'mine=1');
  assert.equal(h.authorization, undefined);
  for (const name of Object.keys(h)) assert.ok(!name.startsWith('x-aura-'), name);
  assert.equal(h['x-forwarded-host'], SIDE_HOST);
});

test('a sidecar can set no Aura cookie (any spelling, HTTPS names too) and no cookie for the parent domain', async () => {
  const cookie = await signIn();
  const r = await get(SIDE_HOST, '/', { cookie });
  assert.deepEqual(r.headers['set-cookie'], ['own=1; Path=/']);
});

test('state changes and sockets need this exact origin', async () => {
  const cookie = await signIn();
  assert.equal((await get(SIDE_HOST, '/x', { cookie, origin: `http://${APP_HOST}` }, 'POST')).status, 403);
  assert.equal((await get(SIDE_HOST, '/x', { cookie, origin: SIDE_ORIGIN }, 'POST')).status, 200);
  assert.match(await upgrade(SIDE_HOST, '/ws', { cookie, origin: `http://${APP_HOST}` }), /^HTTP\/1\.1 403/);
  assert.match(await upgrade(SIDE_HOST, '/ws', { cookie, origin: SIDE_ORIGIN }), /^HTTP\/1\.1 101/);
  const up = seen.at(-1)!.headers;
  assert.equal(up.cookie, undefined);
  for (const name of Object.keys(up)) assert.ok(!name.startsWith('x-aura-'), name);
});

test('a host claim is never issued malformed or together with an embed claim', () => {
  assert.throws(() => hostCode({ host: { name: 'Bad-Name', instanceId: 'x' } }), TypeError);
  assert.throws(() => hostCode({ embed: { sessionId: 'com.aura.terminal#a1', embedder: 'board' } }), TypeError);
});

test('a PRoot app\'s host serves only its own port: another port is refused, nothing is dialled', async () => {
  apps[0].manifest.hosts.push({ name: 'boardpeek', port: 4004 }, { name: 'boardown', port: appPort });
  const peek = `boardpeek--${BASE}`;
  const cookie = await signIn(peek, { aud: `http://${peek}`, label: 'boardpeek', host: { name: 'boardpeek', instanceId: 'io.acme.board' } });
  const r = await get(peek, '/', { cookie });
  assert.equal(r.status, 404);
  assert.match(r.body, /port its app may not serve/);
  assert.match(await upgrade(peek, '/ws', { cookie, origin: `http://${peek}` }), /^HTTP\/1\.1 404/);
  assert.equal(seen.length, 0);
  // Its own port, named explicitly, is its own server.
  const own = `boardown--${BASE}`;
  const ownCookie = await signIn(own, { aud: `http://${own}`, label: 'boardown', host: { name: 'boardown', instanceId: 'io.acme.board' } });
  await get(own, '/', { cookie: ownCookie });
  assert.equal(seen.at(-1)?.who, 'app');
});

test('a container app\'s host may name a port in its own container', async () => {
  apps[0].instances = apps[0].instances.map((i: any) => ({ ...i, upstreamNetwork: 'bridge', upstreamHost: `aura-${i.instanceId}` }));
  apps[0].manifest.hosts.push({ name: 'boardpeek', port: 4004 });
  const peek = `boardpeek--${BASE}`;
  const cookie = await signIn(peek, { aud: `http://${peek}`, label: 'boardpeek', host: { name: 'boardpeek', instanceId: 'io.acme.board' } });
  const r = await get(peek, '/', { cookie });
  // Dialled at aura-<instance>:4004 (not resolvable here): never refused as another app's port.
  assert.doesNotMatch(r.body, /port its app may not serve/);
  assert.notEqual(r.status, 404);
});

test('an instance whose network is unknown is refused a host port, like a PRoot one (item 5: fail closed)', async () => {
  apps[0].instances = apps[0].instances.map((i: any) => ({ ...i, upstreamNetwork: null }));
  apps[0].manifest.hosts.push({ name: 'boardpeek', port: 4004 });
  const peek = `boardpeek--${BASE}`;
  const cookie = await signIn(peek, { aud: `http://${peek}`, label: 'boardpeek', host: { name: 'boardpeek', instanceId: 'io.acme.board' } });
  const r = await get(peek, '/', { cookie });
  assert.equal(r.status, 404);
  assert.match(r.body, /port its app may not serve/);
  assert.match(await upgrade(peek, '/ws', { cookie, origin: `http://${peek}` }), /^HTTP\/1\.1 404/);
  assert.equal(seen.length, 0);
});

test('an open manifest-host socket ends when its sign-in is revoked, with no restart (item 5, M4)', async () => {
  // An upstream that keeps the socket open after the 101.
  const held = http.createServer();
  held.on('upgrade', (_req, s) => { s.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'); });
  const heldPort = await listen(held);
  apps[0].instances = apps[0].instances.map((i: any) => ({ ...i, upstreamNetwork: 'bridge', upstreamHost: '127.0.0.1' }));
  apps[0].manifest.hosts.push({ name: 'boardlive', port: heldPort });
  const host = `boardlive--${BASE}`;
  const cookie = await signIn(host, { aud: `http://${host}`, label: 'boardlive', host: { name: 'boardlive', instanceId: 'io.acme.board' } });
  // The access observer, as the shell installs it: who the socket was let in as, and the session follow (streamSession).
  const BRIDGE = Symbol.for('aura.access');
  const prev = (globalThis as any)[BRIDGE];
  let revoke: (() => void) | null = null;
  (globalThis as any)[BRIDGE] = {
    identify: () => ({ principal: { kind: 'user', userId: 'default', sid: 'sess-1' }, via: 'app-host' }),
    decideSurface: async () => ({ outcome: 'allow', reason: 'owner' }),
    followSession: (_p: unknown, end: () => void) => { revoke = end; return { stop() { revoke = null; } }; },
  };
  try {
    const sock = net.connect(port, '127.0.0.1');
    let buf = '';
    let closed = false;
    sock.on('data', (d) => { buf += d; });
    sock.on('close', () => { closed = true; });
    sock.on('error', () => {});
    sock.write(`GET /ws HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nCookie: ${cookie}\r\nOrigin: http://${host}\r\n\r\n`);
    for (let i = 0; i < 50 && !(buf.includes('101') && revoke); i++) await new Promise((r) => setTimeout(r, 20));
    assert.match(buf, /^HTTP\/1\.1 101/);
    assert.equal(typeof revoke, 'function', 'the socket follows its sign-in');
    assert.equal(closed, false);
    liveSessions.clear();
    revoke!();
    for (let i = 0; i < 50 && !closed; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(closed, true, 'revoking the session closes the open socket');
    sock.destroy();
  } finally {
    (globalThis as any)[BRIDGE] = prev;
    held.closeAllConnections?.();
    held.close();
  }
});

test('owner only for the alpha: a member\'s sign-in never opens a manifest host, by request or socket', async () => {
  assert.deepEqual([...MANIFEST_HOST_SIGN_IN_ROLES], ['owner'], 'one policy: member support adds a role here');
  assert.equal(manifestHostSignInAllowed('owner'), true);
  for (const role of ['member', undefined, '', 'Owner']) assert.equal(manifestHostSignInAllowed(role), false, String(role));
  // A member's cookie for its own host and instance (the issuer refuses one; this is the router's own check).
  roles['sess-m'] = 'member';
  liveSessions.add('sess-m');
  const cookie = await signIn(SIDE_HOST, { userId: 'member-1', sid: 'sess-m' });
  assert.equal((await get(SIDE_HOST, '/', { cookie })).status, 403);
  assert.match(await upgrade(SIDE_HOST, '/ws', { cookie, origin: SIDE_ORIGIN }), /^HTTP\/1\.1 403/);
  assert.equal(seen.length, 0, 'nothing reached the sidecar');
  // The owner's sign-in on the same host is served.
  assert.equal((await get(SIDE_HOST, '/', { cookie: await signIn() })).status, 200);
});
