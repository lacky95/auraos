/**
 * The caller's AuraOS credential and the called app's own credential travel
 * apart (shell-credentials.mjs, identify.ts `bearerToken`):
 *
 *   X-Aura-Authorization   the caller's AuraOS credential (canonical); never forwarded
 *   Authorization          beside it: the app's own, forwarded unchanged;
 *                          alone (legacy): the AuraOS credential, never forwarded
 *
 * Ambiguous pairs and repeated headers are refused, never guessed, and the
 * identity headers the shell owns come from verified facts only. Proven on
 * the resolver, the stripper in every header form, the shell edge, and end to
 * end through the machine proxy (plain, POST body, streamed), the data route
 * and the WS proxy, with an upstream that records what it got.
 *
 *   cd packages/shell && npx tsx --test test/proxy-auth-isolation.test.ts
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error ws has no type declarations in this workspace
import { WebSocket, WebSocketServer } from 'ws';
import { InstanceTokens } from '@aura/core';
import { AURA_AUTHORIZATION_HEADER, bearerToken, resolvePrincipal } from '../src/lib/access/identify.ts';
import { authenticate, type AuthDeps } from '../src/lib/auth.ts';
import { duplicateCredentialHeaders, stripShellCredentials } from '../server/shell-credentials.mjs';
import { attachWsProxy } from '../server/attach.mjs';
import { createAppHostRouter } from '../server/app-hosts.mjs';
import { getAccessPolicy, setAccessPolicy } from './helpers/accessPolicy.ts';

const tokens = new InstanceTokens(join(mkdtempSync(join(tmpdir(), 'aura-proxy-auth-')), 'secrets', 'k.key'));
const APP = 'com.acme.notes';
const INSTANCE = `${APP}-1`;
const instances: Record<string, { appId: string; instanceId: string; owner?: string; inPool?: boolean; port?: number; state?: string }> = {
  [INSTANCE]: { appId: APP, instanceId: INSTANCE, owner: 'default', inPool: false, state: 'running' },
};
const resolverMgr = {
  tokens,
  getInstance: (id: string) => instances[id],
  getInstancesByApp: (appId: string) => Object.values(instances).filter((i) => i.appId === appId),
  getManifest: () => ({ scopeId: 'user', provides: [] }),
  isTrustedSystemCopy: () => false,
};
const deps: AuthDeps = { mgr: resolverMgr as never, apiKeys: { verify: async () => null } };
const TOKEN = tokens.mint(INSTANCE, undefined, 'default').token;
const APP_SECRET = 'Bearer app-own-secret.42';

const req = (headers: Headers | Record<string, string>, path = '/api/proxy/com.acme.notes/api/x') =>
  new Request(`http://127.0.0.1:3000${path}`, { headers });
const kindOf = async (r: Request) => {
  const p = await authenticate(r, deps);
  return p instanceof Response ? p.status : p.kind;
};

// ── the resolver ────────────────────────────────────────────────────────────

test('legacy: Authorization alone is the AuraOS credential, as before', async () => {
  assert.equal(await kindOf(req({ authorization: `Bearer ${TOKEN}` })), 'instance');
  assert.equal(bearerToken(req({ authorization: `Bearer ${TOKEN}` })), TOKEN);
  assert.equal(await kindOf(req({ authorization: APP_SECRET })), 401, 'an app credential alone is no AuraOS caller');
});

test('namespaced: X-Aura-Authorization authenticates; Authorization beside it is never read as the caller', async () => {
  for (const name of [AURA_AUTHORIZATION_HEADER, 'X-Aura-Authorization', 'X-AURA-AUTHORIZATION']) {
    assert.equal(await kindOf(req({ [name]: `Bearer ${TOKEN}`, authorization: APP_SECRET })), 'instance', name);
    assert.equal(await kindOf(req({ [name]: `bearer   ${TOKEN}` })), 'instance', `${name} without an app token`);
  }
  assert.equal(bearerToken(req({ [AURA_AUTHORIZATION_HEADER]: `Bearer ${TOKEN}`, authorization: APP_SECRET })), TOKEN);
  // Whatever the app's credential looks like, it is not judged: a foreign or malformed one is fine.
  for (const app of ['Basic Zm9vOmJhcg==', 'Bearer aura1x', 'Token whatever', '']) {
    assert.equal(await kindOf(req({ [AURA_AUTHORIZATION_HEADER]: `Bearer ${TOKEN}`, authorization: app })), 'instance', app);
  }
});

test('missing or invalid AuraOS credentials: anonymous without one, 401 with a bad one, never downgraded', async () => {
  assert.equal(await kindOf(req({})), 'anonymous');
  for (const bad of ['', '   ', 'Bearer', 'Basic Zm9v', 'Bearer aura1.forged.mac', `Bearer ${TOKEN} extra`, 'Bearer aura_k1_unknown']) {
    assert.equal(await kindOf(req({ [AURA_AUTHORIZATION_HEADER]: bad })), 401, JSON.stringify(bad));
    assert.equal(await kindOf(req({ [AURA_AUTHORIZATION_HEADER]: bad, authorization: APP_SECRET })), 401, `${JSON.stringify(bad)} + app`);
  }
  const r = await resolvePrincipal(req({ [AURA_AUTHORIZATION_HEADER]: 'Bearer aura1.forged.mac' }), { ...deps, mgr: resolverMgr as never, login: null });
  assert.equal(r.principal.kind, 'anonymous');
  assert.equal(r.rejected?.reason, 'credential-invalid');
});

test('duplicate or conflicting AuraOS credentials are refused, never guessed', async () => {
  // Both slots naming an AuraOS credential, the same one included.
  for (const other of [`Bearer ${TOKEN}`, 'Bearer aura_k1_x', 'bearer aura-sess1.a.b', 'Bearer aura-admin1.a.b', `Token ${TOKEN}`, `Basic x, Bearer ${TOKEN}`, `Token token=${TOKEN}`, `Bearer "${TOKEN}"`]) {
    const r = await resolvePrincipal(req({ [AURA_AUTHORIZATION_HEADER]: `Bearer ${TOKEN}`, authorization: other }), { ...deps, mgr: resolverMgr as never, login: null });
    assert.equal(r.rejected?.reason, 'credential-ambiguous', other);
    assert.equal(r.principal.kind, 'anonymous', other);
    const refused = await authenticate(req({ [AURA_AUTHORIZATION_HEADER]: `Bearer ${TOKEN}`, authorization: other }), deps);
    assert.ok(refused instanceof Response && refused.status === 401, other);
    assert.match(await (refused as Response).text(), /ambiguous/);
  }
  // A repeated header arrives joined: no bearer of either.
  for (const name of [AURA_AUTHORIZATION_HEADER, 'authorization']) {
    const h = new Headers();
    h.append(name, `Bearer ${TOKEN}`);
    h.append(name, `Bearer ${TOKEN}`);
    assert.equal(await kindOf(req(h)), 401, name);
  }
  // At the edge, in the raw headers Node would otherwise collapse (it keeps the first Authorization only).
  assert.equal(duplicateCredentialHeaders(['Authorization', 'Bearer a', 'authorization', 'Bearer b']), true);
  assert.equal(duplicateCredentialHeaders(['X-Aura-Authorization', 'Bearer a', 'X-AURA-AUTHORIZATION', 'Bearer b']), true);
  assert.equal(duplicateCredentialHeaders(['X-Aura-Authorization', 'Bearer a', 'Authorization', 'Bearer b', 'Accept', '*/*']), false);
  assert.equal(duplicateCredentialHeaders([]), false);
  assert.equal(duplicateCredentialHeaders(undefined), false);
});

// ── the stripper, every header form ─────────────────────────────────────────

const SPOOFED = {
  'X-Aura-App-Id': 'com.evil.app', 'X-Aura-Instance-Id': 'com.evil.app-1', 'X-Aura-Activity-Id': `${INSTANCE}#evil`,
  'X-Aura-Source-App-Id': 'com.evil.app', 'X-Aura-Source-Permission-Mode': 'granted',
};
const KEPT = { 'x-aura-hook-token': 'hook', 'x-aura-agent': 'agent', accept: '*/*' };
const CALLER_SURFACES = ['proxy-http', 'data', 'ws-proxy'];
const APP_HOST_SURFACES = ['app-hosts-http', 'app-hosts-upgrade'];

/** The three forms the surfaces hold headers in, cleaned, as one lower-cased map. */
function cleaned(given: Record<string, string>, surface: string): Array<Record<string, string>> {
  const web = stripShellCredentials(new Headers(given), surface) as Headers;
  const node: Record<string, string> = { ...given };
  stripShellCredentials(node, surface);
  const raw = stripShellCredentials(Object.entries(given).flat(), surface) as string[];
  const lower = (pairs: Array<[string, string]>) => Object.fromEntries(pairs.map(([k, v]) => [k.toLowerCase(), v]));
  const rawPairs: Array<[string, string]> = [];
  for (let i = 0; i + 1 < raw.length; i += 2) rawPairs.push([raw[i]!, raw[i + 1]!]);
  return [lower([...web.entries()]), lower(Object.entries(node)), lower(rawPairs)];
}

test('the stripper: X-Aura-Authorization never leaves; the app Authorization rides along only beside it on a caller surface', () => {
  for (const surface of [...CALLER_SURFACES, ...APP_HOST_SURFACES]) {
    for (const form of cleaned({ 'X-Aura-Authorization': `Bearer ${TOKEN}`, Authorization: APP_SECRET, ...KEPT }, surface)) {
      assert.equal(form[AURA_AUTHORIZATION_HEADER], undefined, surface);
      assert.equal(form['authorization'], APP_SECRET, surface);
      assert.equal(form['x-aura-hook-token'], 'hook', surface);
    }
    for (const form of cleaned({ 'x-aura-authorization': `Bearer ${TOKEN}`, ...KEPT }, surface)) {
      assert.equal(form[AURA_AUTHORIZATION_HEADER], undefined, `${surface} without an app token`);
      assert.equal(form['authorization'], undefined, surface);
    }
  }
});

test('the stripper: a legacy Authorization never reaches an app from a caller surface; an App Host keeps the app\'s own', () => {
  for (const surface of CALLER_SURFACES) {
    for (const value of [`Bearer ${TOKEN}`, APP_SECRET, 'Basic Zm9v']) {
      for (const form of cleaned({ Authorization: value, ...KEPT }, surface)) assert.equal(form['authorization'], undefined, `${surface} ${value}`);
    }
  }
  for (const surface of APP_HOST_SURFACES) {
    for (const form of cleaned({ Authorization: `Bearer ${TOKEN}` }, surface)) assert.equal(form['authorization'], undefined, surface);
    for (const form of cleaned({ Authorization: APP_SECRET }, surface)) assert.equal(form['authorization'], APP_SECRET, `${surface}: app-owned auth on its own origin`);
  }
});

test('the stripper: a readable AuraOS credential in either header never reaches an app, in any scheme', () => {
  for (const surface of [...CALLER_SURFACES, ...APP_HOST_SURFACES]) {
    for (const value of [`Bearer ${TOKEN}`, `Token ${TOKEN}`, `${TOKEN}`, `Token token=${TOKEN}`, `Bearer "${TOKEN}"`, 'Bearer aura_k1_x', 'Basic a, Bearer aura-sess1.x', 'bearer AURA-ADMIN1.x']) {
      for (const form of cleaned({ 'X-Aura-Authorization': `Bearer ${TOKEN}`, Authorization: value }, surface)) {
        assert.equal(form['authorization'], undefined, `${surface} ${value}`);
        assert.ok(!JSON.stringify(form).includes(TOKEN), `${surface} ${value}: the token is gone`);
      }
    }
  }
});

test('the stripper: client-sent shell identity headers are dropped in any case; app x-aura-* headers pass', () => {
  for (const surface of [...CALLER_SURFACES, ...APP_HOST_SURFACES]) {
    const upper = Object.fromEntries(Object.entries(SPOOFED).map(([k, v]) => [k.toUpperCase(), v]));
    for (const given of [SPOOFED, upper]) {
      for (const form of cleaned({ ...given, ...KEPT }, surface)) {
        for (const name of Object.keys(SPOOFED)) assert.equal(form[name.toLowerCase()], undefined, `${surface} ${name}`);
        assert.equal(form['x-aura-hook-token'], 'hook');
        assert.equal(form['x-aura-agent'], 'agent');
      }
    }
  }
});

test('the stripper counts what it removes, never a value', () => {
  const BRIDGE = Symbol.for('aura.access');
  const g = globalThis as unknown as Record<symbol, unknown>;
  const prev = g[BRIDGE];
  const counted: string[] = [];
  g[BRIDGE] = { countCredential: (k: string, s: string) => counted.push(`${k}|${s}`) };
  try {
    stripShellCredentials(new Headers({ 'x-aura-authorization': `Bearer ${TOKEN}`, authorization: APP_SECRET }), 'proxy-http');
    stripShellCredentials(new Headers({ authorization: APP_SECRET }), 'data');
    stripShellCredentials(new Headers({ 'x-aura-app-id': 'x' }), 'ws-proxy');
    assert.deepEqual(counted, ['stripped-aura-authorization|proxy-http', 'stripped-caller-authorization|data', 'stripped-identity-header|ws-proxy']);
    assert.ok(!counted.join().includes(TOKEN) && !counted.join().includes('app-own-secret'));
  } finally {
    if (prev) g[BRIDGE] = prev; else delete g[BRIDGE];
  }
});

// ── the shell edge ──────────────────────────────────────────────────────────

const listen = (s: http.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));
const closeAll = (...servers: http.Server[]) => { for (const s of servers) { s.closeAllConnections?.(); s.close(); } };

test('the shell edge refuses a repeated Authorization or X-Aura-Authorization before the shell sees it', async () => {
  const BASE = 'desk.example';
  const router = createAppHostRouter({ appsList: async () => [], services: async () => null, env: { AURA_DESKTOP_HOSTS: BASE } });
  const front = http.createServer((_q, s) => s.end('desktop'));
  router.attach(front);
  const port = await listen(front);
  const get = (headers: http.OutgoingHttpHeaders) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const r = http.request({ port, path: '/api/proxy/com.acme.notes/api/x', agent: false, headers: { host: BASE, ...headers } }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    r.on('error', reject);
    r.end();
  });
  try {
    for (const name of ['authorization', 'x-aura-authorization']) {
      const twice = await get({ [name]: ['Bearer a', 'Bearer b'] });
      assert.equal(twice.status, 400, name);
      assert.notEqual(twice.body, 'desktop', name);
      assert.ok(!twice.body.includes('Bearer'), 'no credential echoed');
    }
    assert.equal((await get({ authorization: APP_SECRET, 'x-aura-authorization': 'Bearer a' })).body, 'desktop', 'one of each is fine');
    assert.equal((await get({ authorization: 'Bearer a' })).body, 'desktop');
  } finally {
    closeAll(front);
  }
});

// ── end to end: the machine proxy, the data route, the WS proxy ─────────────

const G = globalThis as unknown as Record<string, unknown>;
const MANAGER = '__aura_app_manager__';

/** An upstream that records each request's headers and body; `stream` answers in chunks (SSE). */
async function recorder(run: (port: number, seen: Array<{ headers: http.IncomingHttpHeaders; body: string; url: string }>) => Promise<void>) {
  const seen: Array<{ headers: http.IncomingHttpHeaders; body: string; url: string }> = [];
  const server = http.createServer((q, s) => {
    let body = '';
    q.on('data', (c) => { body += c; });
    q.on('end', () => {
      seen.push({ headers: q.headers, body, url: q.url ?? '' });
      if (q.url?.includes('stream')) {
        s.writeHead(200, { 'content-type': 'text/event-stream' });
        s.write('data: one\n\n');
        setTimeout(() => s.end('data: two\n\n'), 10);
      } else {
        s.writeHead(200, { 'content-type': 'application/json', 'x-aura-app-id': APP });
        s.end('{"ok":true}');
      }
    });
  });
  const port = await listen(server);
  try { await run(port, seen); } finally { closeAll(server); }
}

/** The upstream got no AuraOS token, no X-Aura-Authorization and none of the caller's identity headers. */
function assertIsolated(h: http.IncomingHttpHeaders, label: string) {
  assert.ok(!JSON.stringify(h).includes(TOKEN), `${label}: the AuraOS token is never forwarded`);
  assert.equal(h[AURA_AUTHORIZATION_HEADER], undefined, label);
  for (const [name, spoof] of Object.entries(SPOOFED)) assert.notEqual(h[name.toLowerCase()], spoof, `${label}: ${name} spoofed`);
}

test('the machine proxy, end to end: plain, with a body and streamed', async () => {
  const { ALL } = await import('../src/pages/api/proxy/[id]/[...path].ts');
  await recorder(async (port, seen) => {
    const saved = G[MANAGER];
    Object.assign(instances[INSTANCE]!, { port, state: 'running' });
    G[MANAGER] = {
      ...resolverMgr,
      getManifest: () => ({ id: APP, componentType: 'app', provides: [], scopeId: 'user' }),
      getUpstreamUrl: () => ({ host: '127.0.0.1', port }),
    };
    const access = { principal: { kind: 'instance', appId: 'com.acme.caller', instanceId: 'com.acme.caller-1', verification: 'verified' }, via: 'instance-token' };
    const call = (path: string, headers: Record<string, string>, method = 'GET', body?: string) => ALL({
      params: { id: APP, path }, locals: { access },
      request: new Request(`http://127.0.0.1:3000/api/proxy/${APP}/${path}`, { method, headers, ...(body ? { body } : {}) }),
    } as unknown as Parameters<typeof ALL>[0]) as Promise<Response>;
    try {
      const cases: Array<{ label: string; headers: Record<string, string>; auth: string | undefined }> = [
        { label: 'legacy', headers: { Authorization: `Bearer ${TOKEN}` }, auth: undefined },
        { label: 'namespaced + app token', headers: { 'X-Aura-Authorization': `Bearer ${TOKEN}`, Authorization: APP_SECRET }, auth: APP_SECRET },
        { label: 'namespaced, upper case', headers: { 'X-AURA-AUTHORIZATION': `Bearer ${TOKEN}`, AUTHORIZATION: APP_SECRET }, auth: APP_SECRET },
        { label: 'namespaced, no app token', headers: { 'x-aura-authorization': `Bearer ${TOKEN}` }, auth: undefined },
      ];
      for (const c of cases) {
        for (const [path, method, body] of [['api/x?q=1', 'GET', undefined], ['api/x', 'POST', '{"a":1}'], ['api/stream', 'GET', undefined]] as const) {
          const n = seen.length;
          const res = await call(path, { ...c.headers, ...SPOOFED, ...KEPT }, method, body);
          assert.equal(res.status, 200, `${c.label} ${method} ${path}`);
          const text = await res.text();
          if (path === 'api/stream') assert.equal(text, 'data: one\n\ndata: two\n\n');
          assert.equal(seen.length, n + 1);
          const got = seen.at(-1)!;
          const label = `${c.label} ${method} ${path}`;
          assertIsolated(got.headers, label);
          assert.equal(got.headers['authorization'], c.auth, `${label}: the app token only in the namespaced case`);
          assert.equal(got.headers['x-aura-app-id'], APP, label);
          assert.equal(got.headers['x-aura-instance-id'], INSTANCE, label);
          assert.equal(got.headers['x-aura-activity-id'], undefined, `${label}: a machine call names no activity`);
          assert.equal(got.headers['x-aura-hook-token'], 'hook', label);
          if (body) assert.equal(got.body, body);
        }
      }
    } finally {
      G[MANAGER] = saved;
    }
  });
});

test('the data route, end to end', async () => {
  const { ALL } = await import('../src/pages/api/data/[authority]/[...path].ts');
  await recorder(async (port, seen) => {
    const saved = G[MANAGER];
    G[MANAGER] = {
      ...resolverMgr,
      providers: { resolveProvider: () => ({ instance: { instanceId: INSTANCE, port } }) },
      getUpstreamUrl: () => ({ host: '127.0.0.1', port }),
    };
    const access = { principal: { kind: 'instance', appId: 'com.acme.caller', instanceId: 'com.acme.caller-1', verification: 'verified' }, via: 'instance-token' };
    try {
      for (const [headers, auth] of [
        [{ Authorization: `Bearer ${TOKEN}` }, undefined],
        [{ 'X-Aura-Authorization': `Bearer ${TOKEN}`, Authorization: APP_SECRET }, APP_SECRET],
        [{ 'X-Aura-Authorization': `Bearer ${TOKEN}` }, undefined],
      ] as const) {
        const res = await ALL({
          params: { authority: 'notes', path: 'items' }, locals: { access },
          request: new Request('http://127.0.0.1:3000/api/data/notes/items', { headers: { ...headers, ...SPOOFED, ...KEPT } }),
        } as unknown as Parameters<typeof ALL>[0]) as Response;
        assert.equal(res.status, 200);
        const got = seen.at(-1)!.headers;
        assertIsolated(got, JSON.stringify(Object.keys(headers)));
        assert.equal(got['authorization'], auth);
        assert.equal(got['x-aura-source-app-id'], 'com.acme.caller', 'from the verified caller');
        assert.equal(got['x-aura-app-id'], undefined);
        assert.equal(got['x-aura-instance-id'], undefined);
      }
    } finally {
      G[MANAGER] = saved;
    }
  });
});

test('the WS proxy, end to end: the same contract on an upgrade, and only the chosen instance\'s activity', { timeout: 15_000 }, async () => {
  const prevPolicy = getAccessPolicy();
  setAccessPolicy('report');
  let seen: http.IncomingHttpHeaders = {};
  const upstream = http.createServer();
  const wss = new WebSocketServer({ server: upstream });
  wss.on('connection', (ws: { close(): void }, q: http.IncomingMessage) => { seen = q.headers; ws.close(); });
  const port = await listen(upstream);
  const shell = http.createServer((_q, s) => {
    s.setHeader('content-type', 'application/json');
    s.end(JSON.stringify([{
      manifest: { id: APP },
      instances: [{ instanceId: INSTANCE, appId: APP, port, state: 'resumed', sandbox: 'proot', inPool: false, upstreamHost: '127.0.0.1' }],
    }]));
  });
  attachWsProxy(shell);
  const shellPort = await listen(shell);
  const prev = process.env['SHELL_PORT'];
  process.env['SHELL_PORT'] = String(shellPort);
  const dial = (headers: Record<string, string>, query = '') => new Promise<http.IncomingHttpHeaders>((resolve, reject) => {
    seen = {};
    const c = new WebSocket(`ws://127.0.0.1:${shellPort}/api/proxy/${INSTANCE}/ws${query}`, { headers });
    c.on('close', () => resolve(seen));
    c.on('error', reject);
  });
  try {
    const legacy = await dial({ authorization: `Bearer ${TOKEN}`, ...SPOOFED });
    assertIsolated(legacy, 'ws legacy');
    assert.equal(legacy['authorization'], undefined);

    const both = await dial({ 'x-aura-authorization': `Bearer ${TOKEN}`, authorization: APP_SECRET, ...SPOOFED });
    assertIsolated(both, 'ws namespaced');
    assert.equal(both['authorization'], APP_SECRET);

    const alone = await dial({ 'x-aura-authorization': `Bearer ${TOKEN}` });
    assert.equal(alone['authorization'], undefined);
    assert.equal(alone[AURA_AUTHORIZATION_HEADER], undefined);

    assert.equal((await dial({}, `?_aura_activity=${encodeURIComponent(`${INSTANCE}#a1`)}`))['x-aura-activity-id'], `${INSTANCE}#a1`);
    assert.equal((await dial({}, `?_aura_activity=${encodeURIComponent('com.evil.app-1#a1')}`))['x-aura-activity-id'], undefined, 'another instance\'s activity');
  } finally {
    setAccessPolicy(prevPolicy);
    if (prev === undefined) delete process.env['SHELL_PORT']; else process.env['SHELL_PORT'] = prev;
    wss.close();
    closeAll(shell, upstream);
  }
});

after(() => { delete instances[INSTANCE]!.port; });
